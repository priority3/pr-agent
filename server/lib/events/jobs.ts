/**
 * 定时任务的事件订阅 + 幂等消费（二期）。
 *
 * 现状痛点：`PR_SCHEDULER=off` 靠一个全局开关避免「共库部署两个进程把同一份数据
 * 复盘两遍」。开关是人工约定，改部署拓扑就得记得改 env。
 *
 * 这里把它变成共享事件流上的原子占位：两个实例都往同一张 `session_events` 表
 * 写 `job.scheduled`，dedupeKey = `job:<id>:<period>` 有唯一索引，只有一个能抢到。
 * 抢到的实例执行 handler 并写 `job.completed`，另一个看到 claimant 不是自己就跳过。
 * 事件订阅者（管理后台 / 将来的 agent-server 消费侧）也能从同一条流读执行结果。
 *
 * `PR_SCHEDULER=off` 暂时保留作部署级硬开关；幂等 claim 是第二层保护，
 * 三期 agent-server 化后即可去掉开关，只留事件消费。
 */
import { generateId } from '@/lib/utils'

import { emit } from './store'
import type { Seq } from './types'

// 进程级实例标识：判定「这次 claim 是不是我抢到的」；不缓存跨轮业务状态。
const INSTANCE_ID = generateId('inst')

export interface JobClaim {
  claimed: boolean
  seq: number | null
  dedupeKey: string
}

/**
 * 原子占位：同一 (job, period) 只有一个实例拿到 claimed=true。
 * claimant 缺省为进程级 INSTANCE_ID；测试可显式传不同值模拟多个实例共库。
 */
export async function claimJobRun(
  jobId: string,
  periodKey: string,
  runId: string,
  claimant: string = INSTANCE_ID,
): Promise<JobClaim> {
  const dedupeKey = `job:${jobId}:${periodKey}`
  const event = await emit({
    sessionId: `job:${jobId}`,
    runId,
    type: 'job.scheduled',
    dedupeKey,
    payload: {
      job: jobId,
      periodKey,
      claimant,
      scheduledFor: new Date().toISOString(),
    },
  })
  return {
    claimed: event.payload.claimant === claimant,
    seq: event.seq,
    dedupeKey,
  }
}

/** 执行结果写回同一条事件流，parentSeq 指向占位事件形成因果链。 */
export async function completeJobRun(input: {
  jobId: string
  periodKey: string
  runId: string
  parentSeq: Seq | null
  ok: boolean
  message?: string
  durationMs?: number
}): Promise<void> {
  await emit({
    sessionId: `job:${input.jobId}`,
    runId: input.runId,
    type: 'job.completed',
    parentSeq: input.parentSeq ?? null,
    payload: {
      job: input.jobId,
      periodKey: input.periodKey,
      ok: input.ok,
      ...(input.message ? { message: input.message.slice(0, 200) } : {}),
      ...(input.durationMs != null ? { durationMs: input.durationMs } : {}),
    },
  })
}
