/**
 * 调度器(单用户自部署版)。
 *
 * 从源仓 src/lib/scheduler.ts + scheduler-config.ts 移植,去 admin 耦合:
 * - job 配置改静态 DEFAULT_JOBS(不建 scheduler_jobs 表、不读 admin.db);cron 可被同名 env 覆盖。
 * - 去掉 recordJobRun(scheduler_jobs 表不在 standalone schema),改控制台日志记录。
 * - 只保留 PR-agent 相关 job;删掉 admin 专属的 insights(ai.ts 未移植)/daily_report(访问分析)。
 * - 不含运动数据同步:直采 Keep/Strava 的职责归 runPaceFlow-admin(它写 activities,本进程读同一个库)。
 *   活动进入本进程的通路是 POST /api/activities/import —— 谁来喂都行,不绑定具体数据源。
 * - 显式 startScheduler()(server 启动时调),替代源仓"首个 GET /api/health 懒启动"。
 * - 总开关 PR_SCHEDULER(默认开;off/false/0 = 一个 job 都不注册),供共库部署用,见下。
 */
import cron from 'node-cron'

import {
  loadOverrides,
  nextRunAt,
  recordJobRun,
  resolveCron,
  schedulerTimezone,
  type JobOverride,
} from './scheduler-store'

import { generateDailyReview } from './pr/daily'
import { generateFriendDiary } from './pr/diary'
import { reconcileMemories, runMemoryMaintenance } from './pr/memory'
import { projectPersona } from './pr/persona'
import { catchUpPrReviews } from './pr/review'
import { reclaimStaleRuns } from './pr/state'
import { generateWeeklyReview } from './pr/weekly'
import { getRuntimeSetting, getRuntimeSettings } from './config'
import { claimJobRun, completeJobRun } from './events/jobs'
import { cleanupOldData } from './retention'
import { generateId } from './utils'

let schedulerStarted = false
let scheduledTasks: cron.ScheduledTask[] = []

// ─── Jobs ─────────────────────────────────────────────────────────────────

async function jobPrDailyReview() {
  console.log('[Scheduler] Running PR daily reflection job...')
  const startTime = Date.now()
  try {
    const result = await generateDailyReview()
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] pr_daily_review ${result.generated ? 'generated' : `skipped${'skipped' in result ? ` (${result.skipped})` : ''}`}: ${result.subjectId} in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] pr_daily_review error: ${(err as Error).message}`)
  }
}

async function jobReviewCatchUp() {
  console.log('[Scheduler] Running PR review catch-up job...')
  const startTime = Date.now()
  try {
    const result = await catchUpPrReviews()
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] review_catch_up: pending ${result.pending}, generated ${result.generated}, kept ${result.skipped}, failed ${result.failed} in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] review_catch_up error: ${(err as Error).message}`)
  }
}

async function jobWeeklyReview() {
  console.log('[Scheduler] Running PR weekly review job...')
  const startTime = Date.now()
  try {
    const result = await generateWeeklyReview()
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] weekly_review ${result.generated ? 'generated' : 'skipped'}: ${result.subjectId} in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] weekly_review error: ${(err as Error).message}`)
  }
}

async function jobFriendDiary() {
  console.log('[Scheduler] Running PR friend diary job...')
  const startTime = Date.now()
  try {
    const result = await generateFriendDiary()
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] friend_diary ${result.generated ? 'generated' : 'skipped'}: ${result.learnedMemoryIds.length} memories in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] friend_diary error: ${(err as Error).message}`)
  }
}

async function jobMemoryMaintenance() {
  console.log('[Scheduler] Running PR memory maintenance job...')
  const startTime = Date.now()
  try {
    // 先确定性衰减陈旧条目,再让 LLM 语义调和冗余/矛盾(调和失败不影响衰减结果)。
    const decay = await runMemoryMaintenance()
    // 默认 dry-run:PR_MEMORY_RECONCILE_APPLY 未开时只把建议打进日志、不写库。
    const applyFlag = (await getRuntimeSetting('PR_MEMORY_RECONCILE_APPLY').catch(() => '')).toLowerCase()
    const applyReconcile = ['1', 'true', 'yes', 'on'].includes(applyFlag)
    const reconcile = await reconcileMemories({ apply: applyReconcile }).catch(err => {
      console.warn('[Scheduler] memory reconcile failed:', (err as Error).message)
      return { proposed: 0, applied: 0, dryRun: !applyReconcile }
    })
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] memory_maintenance: decay ${decay.decayed}/${decay.scanned}, reconcile ${reconcile.applied}/${reconcile.proposed}${reconcile.dryRun ? ' (dry-run)' : ''} in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] memory_maintenance error: ${(err as Error).message}`)
  }
}

async function jobRetentionCleanup() {
  console.log('[Scheduler] Running retention cleanup job...')
  const startTime = Date.now()
  try {
    const result = await cleanupOldData()
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
    console.log(
      `[Scheduler] retention_cleanup: deleted ${result.deleted} rows (retention ${result.retentionDays}d) in ${elapsed}s`,
    )
  } catch (err) {
    console.warn(`[Scheduler] retention_cleanup error: ${(err as Error).message}`)
  }
}

// 数字分身投影兜底:事件驱动为主(projectFriendProfile 尾部挂钩);此处日更一次,
// 让 daysUntilRace / 训练负荷这类"随日期自然变化"的 state.* 不依赖记忆变更也能刷新。
async function jobPersonaProjection() {
  console.log('[Scheduler] Running persona projection job...')
  try {
    const result = await projectPersona()
    console.log(`[Scheduler] persona_projection ${result.updated ? `updated (${result.events} trait events)` : 'skipped (input unchanged)'}`)
  } catch (err) {
    console.warn(`[Scheduler] persona_projection error: ${(err as Error).message}`)
  }
}

// ─── 静态 job 配置 ──────────────────────────────────────────────────────────

export interface JobDef {
  id: string
  name: string
  cron: string
  handler: () => Promise<void>
}

// job 清单以代码为准(id/显示名/默认 cron/handler)。用户改过的 cron 与开关存 scheduler_jobs 表,
// 优先级 DB > CRON_<ID> env > 这里的默认值;见 scheduler-store.ts。
export const DEFAULT_JOBS: JobDef[] = [
  // 事件驱动(健康上报触发)为主;此处是缺失时的正午幂等兜底。
  { id: 'pr_daily_review', name: 'PR 每日反思(兜底)', cron: '0 12 * * *', handler: jobPrDailyReview },
  // 复盘补写:同步时模型不可用而留下模板的,错开整点再试(只看近 7 天,每次最多 3 条)。
  { id: 'review_catch_up', name: 'PR 复盘补写', cron: '17 9,15,21 * * *', handler: jobReviewCatchUp },
  { id: 'weekly_review', name: 'PR 周总结', cron: '0 20 * * 0', handler: jobWeeklyReview },
  // 老友日记:每周日 21:31(周总结之后),把本周脉络蒸馏成日记 + 候选记忆 → 刷新画像。
  { id: 'friend_diary', name: 'PR 老友日记', cron: '31 21 * * 0', handler: jobFriendDiary },
  // 记忆维护:每天 3:33 衰减长期无新证据的弱候选/陈旧习惯。
  { id: 'memory_maintenance', name: 'PR 记忆维护(衰减/新鲜度)', cron: '33 3 * * *', handler: jobMemoryMaintenance },
  // 数字分身投影兜底:每天 3:47(记忆维护之后,顺带吸收其衰减结果)。
  { id: 'persona_projection', name: 'PR 数字分身投影(兜底)', cron: '47 3 * * *', handler: jobPersonaProjection },
  { id: 'retention_cleanup', name: '数据保留清理', cron: '0 3 * * 0', handler: jobRetentionCleanup },
]

/**
 * 调度总开关。默认开启(独立自部署时后台任务必须自己跑)。
 *
 * Reason: 与宿主(如 runPaceFlow-admin)共用同一个库部署时,宿主那边已经在跑同一批任务
 * (晨间反思/周总结/日记/记忆维护/通知派发/清理),两边都跑 = 同一份数据被复盘两遍、
 * 通知推两次。此时把 PR_SCHEDULER 设成 off,本进程只当 HTTP + agent 服务。
 */
function isSchedulerDisabled(): boolean {
  const flag = (process.env.PR_SCHEDULER ?? '').trim().toLowerCase()
  return ['off', 'false', '0'].includes(flag)
}

/**
 * 给 handler 包一层记账 + 事件幂等占位:
 * - 先在共享 session_events 流上按 (job, 当天) 原子占位，跨实例共库时只有一个进程
 *   真正执行，替代「必须靠 PR_SCHEDULER=off 人工约定」的那部分语义；
 * - 落一条执行历史(耗时 / 成败 / 简讯)供面板看「上次执行」；
 * - 把 job.scheduled / job.completed 写进同一条 append-only 事件流，
 *   供管理后台与将来的 agent-server 消费侧订阅。
 * handler 自身抛错不再逃逸到 node-cron，而是记成一条失败记录 + 失败事件。
 */
function withRunRecording(job: JobDef): () => Promise<void> {
  return async () => {
    const periodKey = new Intl.DateTimeFormat('en-CA', { timeZone: schedulerTimezone() }).format(new Date())
    const runId = generateId('job')
    let claim: { claimed: boolean; seq: number | null }
    try {
      claim = await claimJobRun(job.id, periodKey, runId)
    } catch (err) {
      // 事件层不可用时不能让整个调度器停摆：退化成本次直接执行，仍走原来的记账。
      console.warn(`[Scheduler] ${job.id} 事件占位失败，退化为直接执行:`, (err as Error).message)
      claim = { claimed: true, seq: null }
    }
    if (!claim.claimed) {
      console.log(`[Scheduler] ${job.id} 本周期(${periodKey})已由其他实例执行，跳过（事件幂等）`)
      return
    }

    const startedAt = Math.floor(Date.now() / 1000)
    const t0 = Date.now()
    try {
      await job.handler()
      const durationMs = Date.now() - t0
      await recordJobRun(job.id, { startedAt, durationMs, ok: true, message: 'ok' })
      await completeJobRun({ jobId: job.id, periodKey, runId, parentSeq: claim.seq, ok: true, durationMs }).catch(() => {})
    } catch (err) {
      const message = (err as Error).message || String(err)
      console.warn(`[Scheduler] ${job.id} failed: ${message}`)
      await recordJobRun(job.id, { startedAt, durationMs: Date.now() - t0, ok: false, message })
      await completeJobRun({
        jobId: job.id, periodKey, runId, parentSeq: claim.seq, ok: false, message, durationMs: Date.now() - t0,
      }).catch(() => {})
    }
  }
}

async function setupJobs() {
  for (const task of scheduledTasks) task.stop()
  scheduledTasks = []

  const overrides = await loadOverrides()
  const tz = schedulerTimezone()

  for (const job of DEFAULT_JOBS) {
    const override: JobOverride | undefined = overrides.get(job.id)
    if (override && !override.enabled) {
      console.log(`[Scheduler] Skipped "${job.name}" (已在面板关闭)`)
      continue
    }
    const { expression, source } = resolveCron(job.id, job.cron, override)
    // Reason: 显式传 timezone。不传的话 node-cron 用进程本地时区,而容器里 TZ 常常没设
    // (= UTC),于是「0 21 * * *」实际在北京时间凌晨 5 点触发。
    const task = cron.schedule(expression, withRunRecording(job), { timezone: tz })
    scheduledTasks.push(task)
    const next = nextRunAt(expression)
    console.log(
      `[Scheduler] Registered "${job.name}" cron: ${expression} (${source}, tz=${tz})` +
        (next ? ` next=${new Date(next * 1000).toISOString()}` : ''),
    )
  }
}


export async function startScheduler() {
  if (schedulerStarted) return
  schedulerStarted = true

  // 启动即收回上次进程崩溃遗留的孤儿 run(status='running' 太久),避免它们永久卡住。
  // Reason: 这是启动时的一次性修复,不是定时任务 —— 幂等、便宜,且对本进程自己崩溃遗留的
  // run 也该负责,所以**不受 PR_SCHEDULER 开关影响**(否则关了调度就没人清,即便是
  // 用外部 cron 驱动的独立部署)。共库时与宿主重复执行也无害(只是把超时的锁清掉)。
  try {
    const reclaimed = await reclaimStaleRuns()
    if (reclaimed > 0) console.log(`[Scheduler] Reclaimed ${reclaimed} stale running agent run(s)`)
  } catch (err) {
    console.warn('[Scheduler] reclaimStaleRuns failed:', (err as Error).message)
  }

  if (isSchedulerDisabled()) {
    console.log(
      `[Scheduler] Disabled by PR_SCHEDULER=${process.env.PR_SCHEDULER} - 不注册任何定时任务(共库部署时交由宿主调度)`,
    )
    return
  }

  await setupJobs()
  console.log(`[Scheduler] Started - ${DEFAULT_JOBS.length} jobs, tz=${schedulerTimezone()}`)
}

/** 重载调度。改完 cron/开关后调它即可生效,免重启。 */
export async function reloadScheduler() {
  if (isSchedulerDisabled()) {
    console.log('[Scheduler] PR_SCHEDULER=off - 跳过重载')
    return
  }

  await setupJobs()
  console.log('[Scheduler] Reloaded')
}
