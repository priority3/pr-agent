import { and, eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { activityReviews, agentRuns } from '@/lib/db/schema'
import { generateId } from '@/lib/utils'
import { writeSnapshot } from './chat-background'

import { buildDailyContext, PR_DAILY_BUILDER_VERSION } from './context'
import { generateBackgroundText } from './generate-text'
import {
  PR_DAILY_PROMPT_VERSION,
  buildDailyReviewSystemPrompt,
  buildDailyReviewUserPrompt,
  buildRuleBasedDailyReview,
} from './prompts'
import { shanghaiDate } from './shanghai-time'

function serialize(value: unknown) {
  return JSON.stringify(value)
}

/**
 * 每日晨间反思(健康数据驱动)。重新生成会取代当天的旧版本,历史保留。
 *
 * 那天没有任何身体数据就不写。Reason: 反思聊的就是「昨晚睡得怎样、今天什么状态」,
 * 没有数据还硬写只能拿旧数据顶替 —— 健康上报断了之后,线上连续三个月的反思都绑在
 * 9 月 2 日那条空记录上。
 */
interface DailyReviewOptions {
  /** 健康上报触发时传那条记录的日期;定时兜底 / 手动不传,就是今天。 */
  date?: string
  force?: boolean
}

/** 每天正在写的反思,键是日期。 */
const inFlight = new Map<string, Promise<unknown>>()

/**
 * 生成某一天的反思;同一天的多次请求排队执行。
 * Reason: 一天可以分几次上报,写一份要等模型几十秒。并行写会撞唯一约束,后到的数据进不了反思;
 * 排队后,后一次能看到最新数据再决定要不要重写(数据没变会直接跳过)。
 */
export function generateDailyReview(options: DailyReviewOptions = {}) {
  const date = options.date ?? shanghaiDate()
  const previous = inFlight.get(date) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(() => writeDailyReview(date, options.force))
  inFlight.set(date, run)
  const release = () => {
    if (inFlight.get(date) === run) inFlight.delete(date)
  }
  run.then(release, release)
  return run
}

async function writeDailyReview(subjectId: string, force = false) {
  const db = await getActivitiesDb()
  const context = await buildDailyContext(subjectId)
  const inputHash = context.stateSnapshot.inputHash

  const currentRows = await db
    .select()
    .from(activityReviews)
    .where(
      and(
        eq(activityReviews.kind, 'pr_recovery_review'),
        eq(activityReviews.subjectType, 'recovery_day'),
        eq(activityReviews.subjectId, subjectId),
        eq(activityReviews.isCurrent, true),
      ),
    )
    .limit(1)

  if (!context.todayHealth) {
    return { reviewId: currentRows[0]?.id ?? null, generated: false, subjectId, skipped: 'no_health_data' as const }
  }

  const existing = currentRows[0]
  // 模板只是模型不可用时的占位:数据没变也再试一次(上报时失败,正午兜底补写)。
  const isTemplate = existing?.model.startsWith('rule-based') ?? false
  const sameInput = existing?.inputHash === inputHash || existing?.inputHash.startsWith(`${inputHash}:regenerated:`)
  if (existing && !force && !isTemplate && sameInput) {
    return { reviewId: existing.id, generated: false, subjectId }
  }

  const runId = generateId('run')
  // 复盘表和运行表都对输入哈希有唯一约束,补写时输入没变,必须带后缀
  const runInputHash = force || isTemplate ? `${inputHash}:regenerated:${Date.now().toString(36)}` : inputHash
  await db
    .insert(agentRuns)
    .values({
      id: runId,
      idempotencyKey: `daily_review:recovery_day:${subjectId}:${runInputHash}`,
      trigger: 'daily_review',
      subjectType: 'recovery_day',
      subjectId,
      status: 'running',
      inputHash,
      builderVersion: PR_DAILY_BUILDER_VERSION,
      attempts: 1,
      lastStep: 'build_context',
      startedAt: new Date(),
    })
    .onConflictDoNothing()

  await writeSnapshot(runId, 'build_context', { context, inputHash: runInputHash })

  try {
    let content: string
    let model = 'rule-based-daily-v1'
    let provider = 'local-rule'
    let fallbackReason: string | null = null
    try {
      const generated = await generateBackgroundText({
        system: buildDailyReviewSystemPrompt(),
        user: buildDailyReviewUserPrompt(context),
        eventContext: { sessionId: `recovery_day:${subjectId}`, runId },
        // 门槛刻意放低:朋友随口一句「睡够了，今天可以放开跑」就是合格的反思,只拦近乎空白的。
        validate: text => {
          if (text.length < 12) throw new Error(`正文过短(${text.length} 字)`)
        },
      })
      content = generated.content
      model = generated.model
      provider = generated.provider
    } catch (aiError) {
      fallbackReason = (aiError as Error).message
      console.warn('[daily-review] AI 生成失败，回退规则模板:', fallbackReason)
      content = buildRuleBasedDailyReview(context)
    }

    await writeSnapshot(runId, 'draft_response', { provider, model, contentLength: content.length, fallbackReason })

    // 模型不可用且当天已有一版:保留原来的,不拿模板去顶。
    if (fallbackReason && existing) {
      await db
        .update(agentRuns)
        .set({
          status: 'failed',
          errorCode: 'review_model_unavailable',
          errorMessage: fallbackReason,
          lastStep: 'draft_response',
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(agentRuns.id, runId))
      return { reviewId: existing.id, generated: false, subjectId }
    }

    const reviewId = generateId('review')
    for (const row of currentRows) {
      await db
        .update(activityReviews)
        .set({ isCurrent: false, supersededBy: reviewId, updatedAt: new Date() })
        .where(eq(activityReviews.id, row.id))
    }

    await db.insert(activityReviews).values({
      id: reviewId,
      runId,
      subjectType: 'recovery_day',
      subjectId,
      kind: 'pr_recovery_review',
      status: 'generated',
      featuresJson: serialize(context.todayHealth ?? {}),
      contextJson: serialize(context),
      content,
      model,
      provider,
      inputHash: runInputHash,
      builderVersion: PR_DAILY_BUILDER_VERSION,
      promptVersion: PR_DAILY_PROMPT_VERSION,
      isCurrent: true,
    })

    await db
      .update(agentRuns)
      .set({
        status: 'succeeded',
        model,
        errorCode: fallbackReason ? 'rule_based_fallback' : null,
        errorMessage: fallbackReason,
        lastStep: 'persist_output',
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId))

    await writeSnapshot(runId, 'persist_output', { reviewId, provider, model })
    return { reviewId, generated: true, subjectId, provider, model }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    await db
      .update(agentRuns)
      .set({
        status: 'failed',
        errorCode: 'daily_review_failed',
        errorMessage,
        lastStep: 'persist_output',
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId))
    await writeSnapshot(runId, 'failed', { errorMessage })
    throw error
  }
}
