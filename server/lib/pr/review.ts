import { and, desc, eq, gte, inArray, or } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import {
  activities,
  activityReviews,
  agentRuns,
  reviewAnnotations,
} from '@/lib/db/schema'
import { getRuntimeSettings } from '@/lib/config'
import { generateId } from '@/lib/utils'
import { writeSnapshot } from './chat-background'
import { generateBackgroundText } from './generate-text'

import { buildPrContext, PR_CONTEXT_BUILDER_VERSION, type PrContext } from './context'
import { evaluateActivityReview } from './evaluator'
import { recordPrMetricEvent } from './feedback-loop'
import { applyMemoryPatch, buildMemoryPatchesFromHabitSignals } from './memory'
import {
  buildPrActivityReviewSystemPrompt,
  buildPrActivityReviewUserPrompt,
  buildRuleBasedPrReview,
  PR_REVIEW_PROMPT_VERSION,
} from './prompts'

export interface PrReviewSummary {
  id: string
  kind: string
  subjectId: string
  activityId: string | null
  content: string
  model: string
  provider: string | null
  inputHash: string
  createdAt: string
}

/** PR review 类型:活动复盘 / 每日晨间反思 / 周总结。 */
export const PR_REVIEW_KINDS = ['pr_activity_review', 'pr_recovery_review', 'pr_weekly_review'] as const

export interface GeneratePrReviewOptions {
  force?: boolean
  trigger?: 'activity_synced' | 'manual_review'
}

interface AiTextResult {
  content: string
  model: string
  provider: string
  /** 用了规则模板时的原因;模型正常产出则没有。 */
  fallbackReason?: string
}

function toIsoDate(value: Date | string | number) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function toReviewSummary(row: typeof activityReviews.$inferSelect): PrReviewSummary {
  return {
    id: row.id,
    kind: row.kind,
    subjectId: row.subjectId,
    activityId: row.activityId,
    content: row.content,
    model: row.model,
    provider: row.provider,
    inputHash: row.inputHash,
    createdAt: toIsoDate(row.createdAt),
  }
}

function serialize(value: unknown) {
  return JSON.stringify(value)
}

/**
 * 复盘文本生成：与对话共用 callPrModel（pi 唯一 loop），不再自建 Anthropic / OpenAI 客户端。
 * PR_REVIEW_PROVIDER 指定优先通道，失败才换另一个；重试后仍不可用才回落规则模板，
 * 并把失败原因随结果带出去落库（fallbackReason）。
 * eventContext 让这次模型调用落到 `activity:<id>` 会话的 append-only 事件流。
 */
async function generateReviewText(
  context: PrContext,
  eventContext: { sessionId: string; runId: string },
): Promise<AiTextResult> {
  const settings = await getRuntimeSettings({ force: true })
  try {
    return await generateBackgroundText({
      system: buildPrActivityReviewSystemPrompt(),
      user: buildPrActivityReviewUserPrompt(context),
      providers:
        settings.PR_REVIEW_PROVIDER === 'openai'
          ? ['openai-compatible', 'claude']
          : ['claude', 'openai-compatible'],
      eventContext,
      // 评审不过按一次失败处理,让模型重写;几次都不过才用模板
      validate: content => {
        const { passed, warnings } = evaluateActivityReview(content, context)
        if (!passed) throw new Error(`评审未通过：${warnings.join('、')}`)
      },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn('[PR] AI generation unavailable, using rule-based review:', reason)
    return ruleBasedReview(context, reason)
  }
}

function ruleBasedReview(context: PrContext, fallbackReason: string): AiTextResult {
  return {
    content: buildRuleBasedPrReview(context),
    model: 'rule-based-v1',
    provider: 'local-rule',
    fallbackReason,
  }
}

/** 规则模板写的复盘(模型不可用时的占位),之后应由模型补写。 */
export function isTemplateReview(review: { model: string }): boolean {
  return review.model.startsWith('rule-based')
}

export async function getCurrentPrReview(activityId: string): Promise<PrReviewSummary | null> {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(activityReviews)
    .where(
      and(
        eq(activityReviews.kind, 'pr_activity_review'),
        eq(activityReviews.subjectType, 'activity'),
        eq(activityReviews.subjectId, activityId),
        eq(activityReviews.isCurrent, true),
      ),
    )
    .orderBy(desc(activityReviews.createdAt))
    .limit(1)

  return rows[0] ? toReviewSummary(rows[0]) : null
}

export async function listCurrentPrReviews(
  limit = 20,
  kinds: readonly string[] = PR_REVIEW_KINDS,
): Promise<PrReviewSummary[]> {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(activityReviews)
    .where(and(inArray(activityReviews.kind, [...kinds]), eq(activityReviews.isCurrent, true)))
    .orderBy(desc(activityReviews.createdAt))
    .limit(limit)

  return rows.map(toReviewSummary)
}

export async function generatePrReviewForActivity(
  activityId: string,
  options: GeneratePrReviewOptions = {},
): Promise<PrReviewSummary | null> {
  const db = await getActivitiesDb()
  const context = await buildPrContext(activityId)
  if (!context) return null

  const baseInputHash = context.stateSnapshot.inputHash
  const currentRows = await db
    .select()
    .from(activityReviews)
    .where(
      and(
        eq(activityReviews.kind, 'pr_activity_review'),
        eq(activityReviews.subjectType, 'activity'),
        eq(activityReviews.subjectId, activityId),
        eq(activityReviews.isCurrent, true),
      ),
    )
    .limit(1)

  if (
    currentRows[0] &&
    !options.force &&
    // 模板只是占位:数据没变也值得再试一次模型
    !isTemplateReview(currentRows[0]) &&
    (currentRows[0].inputHash === baseInputHash ||
      currentRows[0].inputHash.startsWith(`${baseInputHash}:regenerated:`))
  ) {
    return toReviewSummary(currentRows[0])
  }

  const runId = generateId('run')
  // Reason: 补写模板时输入没变,而复盘表和运行表都对输入哈希有唯一约束,必须像手动重生成一样带后缀。
  const isRetry = Boolean(currentRows[0] && isTemplateReview(currentRows[0]))
  const inputHash = options.force || isRetry
    ? `${baseInputHash}:regenerated:${Date.now().toString(36)}`
    : baseInputHash
  const idempotencyKey = `${options.trigger ?? 'manual_review'}:activity:${activityId}:${inputHash}`
  await db
    .insert(agentRuns)
    .values({
      id: runId,
      idempotencyKey,
      trigger: options.trigger ?? 'manual_review',
      subjectType: 'activity',
      subjectId: activityId,
      status: 'running',
      inputHash: baseInputHash,
      builderVersion: PR_CONTEXT_BUILDER_VERSION,
      attempts: 1,
      lastStep: 'build_context',
      startedAt: new Date(),
    })
    .onConflictDoNothing()

  await writeSnapshot(runId, 'build_context', {
    context: {
      activity: context.activity.summary,
      recentTraining: context.recentTraining,
      moments: context.activity.moments,
      companionProfile: {
        activeGoals: context.companionProfile.activeGoals,
        trainingPreferences: context.companionProfile.trainingPreferences,
        doNotAssume: context.companionProfile.doNotAssume,
        projectionVersion: context.companionProfile.projectionVersion,
      },
      trainingHabitSignals: context.trainingHabitSignals.map(signal => ({
        type: signal.type,
        label: signal.label,
        confidence: signal.confidence,
      })),
      discardedContext: context.discardedContext,
    },
    inputHash,
  })

  try {
    const generated = await generateReviewText(context, { sessionId: `activity:${activityId}`, runId })
    const evaluation = evaluateActivityReview(generated.content, context)
    await writeSnapshot(runId, 'evaluate_response', {
      passed: evaluation.passed,
      warnings: evaluation.warnings,
      fallback: generated.fallbackReason ? 'rule-based-v1' : null,
    })
    await writeSnapshot(runId, 'draft_response', {
      provider: generated.provider,
      model: generated.model,
      contentLength: generated.content.length,
      fallbackReason: generated.fallbackReason ?? null,
    })

    // Reason: 模型不可用时保留已有版本 —— 不能拿模板顶掉写好的复盘,也没必要用新模板换旧模板。
    const existing = currentRows[0]
    if (generated.fallbackReason && existing) {
      await db
        .update(agentRuns)
        .set({
          status: 'failed',
          errorCode: 'review_model_unavailable',
          errorMessage: generated.fallbackReason,
          lastStep: 'draft_response',
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(agentRuns.id, runId))
      return toReviewSummary(existing)
    }

    const memoryPatches = buildMemoryPatchesFromHabitSignals({
      runId,
      activityId,
      activityType: context.activity.summary.type,
      signals: context.trainingHabitSignals,
    })
    const memoryIds: string[] = []
    for (const [index, patch] of memoryPatches.entries()) {
      memoryIds.push(
        await applyMemoryPatch(patch, {
          actor: 'agent',
          idempotencyKey: `review:${runId}:habit-memory:${index}`,
          runId,
        }),
      )
    }
    await writeSnapshot(runId, 'update_memory', {
      candidatePatches: memoryPatches.length,
      memoryIds,
      signalTypes: context.trainingHabitSignals.map(signal => signal.type),
    })

    const reviewId = generateId('review')
    if (currentRows.length > 0) {
      for (const row of currentRows) {
        await db
          .update(activityReviews)
          .set({ isCurrent: false, supersededBy: reviewId, updatedAt: new Date() })
          .where(eq(activityReviews.id, row.id))
      }
    }

    await db.insert(activityReviews).values({
      id: reviewId,
      runId,
      subjectType: 'activity',
      subjectId: activityId,
      activityId,
      kind: 'pr_activity_review',
      status: 'generated',
      featuresJson: serialize(context.activity),
      contextJson: serialize(context),
      content: generated.content,
      model: generated.model,
      provider: generated.provider,
      inputHash,
      builderVersion: PR_CONTEXT_BUILDER_VERSION,
      promptVersion: PR_REVIEW_PROMPT_VERSION,
      isCurrent: true,
    })

    const annotationRows = context.activity.moments.map(moment => ({
      id: generateId('anno'),
      reviewId,
      activityId,
      type: moment.type,
      kilometer: moment.kilometer ?? null,
      label: moment.label,
      content: moment.content,
    }))
    if (annotationRows.length > 0) {
      await db.insert(reviewAnnotations).values(annotationRows)
    }

    await recordPrMetricEvent({
      runId,
      metricName: 'pr_review_quality_warnings',
      metricValue: evaluation.warnings.length,
      dimensions: {
        provider: generated.provider,
        model: generated.model,
        fallbackUsed: Boolean(generated.fallbackReason),
        warningTypes: evaluation.warnings,
        habitSignalCount: context.trainingHabitSignals.length,
        memoryPatchCount: memoryPatches.length,
      },
    })

    await db
      .update(agentRuns)
      .set({
        status: 'succeeded',
        model: generated.model,
        // 成功落库但用的是模板:原因留在运行记录里,不用再去翻容器日志
        errorCode: generated.fallbackReason ? 'rule_based_fallback' : null,
        errorMessage: generated.fallbackReason ?? null,
        lastStep: 'persist_output',
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId))

    await writeSnapshot(runId, 'persist_output', { reviewId, annotationCount: annotationRows.length })

    const reviewRows = await db.select().from(activityReviews).where(eq(activityReviews.id, reviewId)).limit(1)
    return reviewRows[0] ? toReviewSummary(reviewRows[0]) : null
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    await db
      .update(agentRuns)
      .set({
        status: 'failed',
        errorCode: 'review_generation_failed',
        errorMessage,
        lastStep: 'draft_response',
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId))
    await writeSnapshot(runId, 'failed', { errorMessage })
    throw error
  }
}

export async function generatePrReviewsForActivities(
  activityIds: string[],
): Promise<{ generated: number; skipped: number; failed: number }> {
  let generated = 0
  let skipped = 0
  let failed = 0

  for (const activityId of Array.from(new Set(activityIds))) {
    try {
      const before = await getCurrentPrReview(activityId)
      const review = await generatePrReviewForActivity(activityId, {
        trigger: 'activity_synced',
      })
      if (!review) {
        skipped++
      } else if (!before || before.id !== review.id) {
        generated++
      } else {
        skipped++
      }
    } catch (error) {
      failed++
      console.warn(`[PR] Failed to generate review for ${activityId}:`, (error as Error).message)
    }
  }

  return { generated, skipped, failed }
}

/**
 * 补写最近活动缺失的、或因模型不可用而停在模板的复盘。
 *
 * Reason: 同步接口只尝试几秒就得返回,网关故障稍长就会留下模板;宿主也一直假定
 * 「漏掉的由 pr-agent 定时兜底」,但此前并没有这个任务。只看近几天、每次限量,
 * 避免模型恢复后一次性重写大量历史复盘。
 */
export async function catchUpPrReviews(options: { days?: number; limit?: number } = {}) {
  const db = await getActivitiesDb()
  const since = new Date(Date.now() - (options.days ?? 7) * 86_400_000)
  const rows = await db
    .select({ id: activities.id, model: activityReviews.model })
    .from(activities)
    .leftJoin(
      activityReviews,
      and(
        eq(activityReviews.subjectId, activities.id),
        eq(activityReviews.kind, 'pr_activity_review'),
        eq(activityReviews.isCurrent, true),
      ),
    )
    // 手表常隔几天才同步,按入库时间也算「最近」
    .where(or(gte(activities.startTime, since), gte(activities.createdAt, since)))
    .orderBy(desc(activities.startTime))
  const pending = rows.filter(row => !row.model || isTemplateReview({ model: row.model }))
  const ids = Array.from(new Set(pending.map(row => row.id)))
  const result = await generatePrReviewsForActivities(ids.slice(0, options.limit ?? 3))
  return { pending: ids.length, ...result }
}
