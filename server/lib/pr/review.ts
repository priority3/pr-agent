import { and, desc, eq, inArray } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import {
  activityReviews,
  agentRuns,
  reviewAnnotations,
} from '@/lib/db/schema'
import { getRuntimeSettings } from '@/lib/config'
import { generateId } from '@/lib/utils'
import { writeSnapshot } from './chat-background'
import { callPrModel } from './model'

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
 * PR_REVIEW_PROVIDER 指定优先通道，失败才换另一个；两者都不可用才回落规则模板。
 * eventContext 让这次模型调用落到 `activity:<id>` 会话的 append-only 事件流。
 */
async function generateReviewText(
  context: PrContext,
  eventContext: { sessionId: string; runId: string },
): Promise<AiTextResult> {
  const settings = await getRuntimeSettings({ force: true })
  const preferred: Array<'claude' | 'openai-compatible'> =
    settings.PR_REVIEW_PROVIDER === 'openai'
      ? ['openai-compatible', 'claude']
      : ['claude', 'openai-compatible']
  const system = buildPrActivityReviewSystemPrompt()
  const user = buildPrActivityReviewUserPrompt(context)

  let lastError: Error | null = null
  for (const preferProvider of preferred) {
    try {
      const result = await callPrModel(system, user, {
        maxTokens: 900,
        preferProvider,
        eventContext,
      })
      return { content: result.content, model: result.model, provider: result.provider }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }

  console.warn('[PR] AI generation unavailable, using rule-based review:', lastError?.message)
  return {
    content: buildRuleBasedPrReview(context),
    model: 'rule-based-v1',
    provider: 'local-rule',
  }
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
    (currentRows[0].inputHash === baseInputHash ||
      currentRows[0].inputHash.startsWith(`${baseInputHash}:regenerated:`))
  ) {
    return toReviewSummary(currentRows[0])
  }

  const runId = generateId('run')
  const inputHash = options.force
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
    let generated = await generateReviewText(context, { sessionId: `activity:${activityId}`, runId })
    const evaluation = evaluateActivityReview(generated.content, context)
    if (!evaluation.passed) {
      await writeSnapshot(runId, 'evaluate_response', {
        passed: false,
        warnings: evaluation.warnings,
        fallback: 'rule-based-v1',
      })
      generated = {
        content: buildRuleBasedPrReview(context),
        model: 'rule-based-v1',
        provider: 'local-rule',
      }
    } else {
      await writeSnapshot(runId, 'evaluate_response', { passed: true, warnings: [] })
    }
    await writeSnapshot(runId, 'draft_response', {
      provider: generated.provider,
      model: generated.model,
      contentLength: generated.content.length,
    })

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
        fallbackUsed: !evaluation.passed,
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
