# Event Plane：事件契约与钩子规范

> 一期落地（2026-11-25）；2026-11-26 补 pi 1.6 原生 provider 事件；
> 2026-11-27 校正「唯一真相源」措辞并补第 10 节状态模型边界。配套方案见 `docs/refactor-event-plane.md`。
> 代码：`server/lib/events/{types,store,hooks,jobs,index}.ts`、`server/lib/db/schema.ts` 的 `session_events`、
> `server/lib/db/client.ts` 的 DDL、`server/lib/pr/pi-runner.ts`（唯一 loop）、`server/lib/pr/providers/registry.ts`（钩子宿主）。

## 1. 为什么存在

`pr-agent` 原先没有事件层：`writeSnapshot` 有 5 份重复定义、step 是裸字符串、无序号无因果；
`build_context` 快照只存 `memoryIds` / `knowledgeCount` 这类计数，**真正给模型看的 `<context>` 文本没落库**；
`tool_use` 快照 fire-and-forget 且截断 600 字。线上「73km 算成 95km」「虚假承诺」这类事故
只能看最终 answer + 裁判理由，答不出「当时到底看到了哪几行数据」。

换成 pi SDK 唯一 loop 后，上下文构建权从 `chat.ts` 转到 pi 的 session/message 模型，
这个黑洞只会更大。所以事件层与 pi 同期落地，不是事后补的装饰。

## 2. 审计与回放契约：`session_events`

```sql
CREATE TABLE session_events (
  id            text PRIMARY KEY,
  tenant_id     text NOT NULL DEFAULT 'default',
  principal_id  text NOT NULL DEFAULT 'owner',
  session_id    text NOT NULL,
  run_id        text NOT NULL,
  seq           integer NOT NULL,
  type          text NOT NULL,
  surface       text NOT NULL DEFAULT 'current',   -- current | shadowed | log_only
  visibility    text NOT NULL DEFAULT 'client',   -- model | client | admin
  parent_seq    integer,
  depth         integer NOT NULL DEFAULT 0,
  dedupe_key    text,                            -- 原子幂等占位
  payload_json  text NOT NULL DEFAULT '{}',
  created_at    integer NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX idx_session_events_session_seq ON session_events(session_id, seq);
CREATE UNIQUE INDEX idx_session_events_dedupe ON session_events(dedupe_key) WHERE dedupe_key IS NOT NULL;
```

**append-only**：只有 `emit()` 一个写入口，没有 UPDATE / DELETE 的事件改写接口。
压缩、截断、重写都通过后续事件的 `surface` 标记，不回头改行 —— 审计侧永远能回答
「模型当时看到了什么」。

**定位边界**：这张表是**旁路审计层**，不是运行时唯一真相源。当前 `chat.ts` 仍自己拼
`turns` 交给 `callPrModel`，pi 的 loop 读 `Agent.state.messages` 数组；`deriveMessages`
运行时零调用，只由评测、事件序列 diff 与事故复盘消费。完整对比见[第 10 节](#10-与-pi--dsh-状态模型的边界)。

**多租户字段现在定死、运行时先单租户**：`tenant_id` / `principal_id` / `parent_seq` / `depth`
现在填常量占位几乎零成本；等真要做 agent-server 多用户分发时再补，就是全表回填 +
所有查询改写 + 历史数据归属不明。不是现在实现多租户，是现在别让事件表挡住多租户。

**seq**：会话内单调递增，`MAX(seq)+1` 分配，单进程内按 session 排队，跨实例由
`unique(session_id, seq)` + 冲突重试兜底。`getEventsAfter(sessionId, afterSeq)` 是
三期 SSE `Last-Event-ID` 补差的现成出口。

## 3. 统一生命周期事件表

`PR_EVENT_TYPES`（`types.ts`），pi 的 loop 切点只是它的子集：

| 类型 | 写入方 | 语义 |
|---|---|---|
| `session.started` | 预留 | 会话建立 |
| `context.assembled` | `chat.ts` | 装配摘要（blockKeys / providerOutcomes / hash），原文不在这里 |
| `model.visible` | `pi-runner.ts` | **真正发给模型的 system + 全部 turns 文本** |
| `tool.called` / `tool.completed` | `pi-runner.ts` | 工具调用声明与完整结果（不再截断 600 字） |
| `model.completed` | `pi-runner.ts` | 模型回复（含 text / model / provider / 用量） |
| `evaluation.completed` | `writeSnapshot` | 评审结果 |
| `rewrite.requested` | 预留 | 重写请求 |
| `output.persisted` | `writeSnapshot` | 回复落库 |
| `run.failed` / `hook.failed` | `writeSnapshot` / 钩子宿主 | 失败，后者是 log_only + admin |
| `config.changed` | `runtime-overrides.ts` | 用户改自己的数据源/模型（密钥只记指纹） |
| `job.scheduled` / `job.completed` | `events/jobs.ts` | 定时任务占位与结果 |
| `observation.registered` / `observation.completed` | `sync-watch.ts` | 同步观察（重启可恢复） |
| `provider.request` | `pi-runner.ts` 内联扩展 | pi 实际发给网关的请求指纹（sha256 / 字节数 / keys），**原文不入流** |
| `provider.response` | `pi-runner.ts` 内联扩展 | HTTP status + 白名单 request-id；1.6.1 起含 4xx/5xx 与每次重试 |
| `run.settled` | `pi-runner.ts` 内联扩展 | run 完全收敛，带 `aborted` 区分取消与完成 |

`writeSnapshot(runId, step, state)` 现在是全站唯一 step 入口：写旧 `agent_state_snapshots` 表
（兼容 `state.ts` 的读路径）+ `emit()`。未显式给 `sessionId` 时，从 `agent_runs` 的
`subjectType/subjectId` 自动推导会话（`conversation` → threadId，其余 → `type:id`），
旁路链路三参数调用无需改动也落到正确会话。

### 3.1 pi 1.6 原生 provider 生命周期事件（2026-11-26）

0.75.5 的 `session.subscribe` 只能看到 agent 层事件；换 pi 之后，「宿主组装的文本」与
「pi 实际发给网关的请求」之间会出现一段看不见的转换，这是 `model-visible means logged`
的最后一块黑洞。1.6.1 的 extension 事件系统提供 `before_provider_request` /
`after_provider_response` / `agent_settled`，`pi-runner.ts` 用一个**内联**扩展工厂桥进事件流：

- `noExtensions: true` 只禁「磁盘/配置里发现的扩展」，`extensionFactories` 独立装载，
  所以既能拿原生事件，又不放松 RCE 边界（仓外代码仍然一行都不会执行）。
- 三个事件一律 `surface='log_only'` + `visibility='admin'`，`parentSeq` 指向 `model.visible`。
  `deriveMessages` 跳过它们，`clientProject` 白名单不含它们 —— 客户端永远拿不到。
- `before_provider_request` 的 payload 只落 **sha256 + byteLength + 顶层 keys**，
  不落原文（可能含密钥 / 健康数据 / 图片）；admin 侧可拿指纹与 `model.visible` 文本比对。
- `after_provider_response` 的 headers 只取 `x-request-id` / `request-id`，
  不落 `set-cookie` / `authorization`；1.6.1 起该事件对 4xx/5xx 和每次重试都会触发。
- `before_provider_request` 只有真实 HTTP 网关组装 payload 时才触发；faux provider 直接
  返回 stream，所以 smoke 里只断言契约注册与投影白名单，**真实触发随网关 E2E 一起验**。

评测侧相应改造见 `scripts/eval/pi-faux.ts`（faux provider 改为注入 `ModelRuntime`）。

## 4. `model-visible means logged`

```ts
const receipt = await emitModelVisible({ sessionId, runId, text: visibleText, blockKeys })
assertInjection(receipt, visibleText)   // hash 不一致直接抛，拒绝注入
```

- 进 pi 之前的**全部**内容（system + 所有 turns）先登记为 `model.visible`，原文进
  `payload_json`、`visibility='admin'`。
- `assertInjection` 用 sha256 校验：任何绕过事件流的内容都拒绝注入。
- `assertNoBinary` 在落库前扫 payload：base64 图片字节、疑似二进制字段一律拒绝
  —— `docs/test-cases.md` 的「图片绝不入 span」隐私边界落到了存储层。
- `deriveMessages(events, {view})` 是**纯函数**：同一串事件永远得到同一串消息。
  这是换核前后做事件流 diff 的依据，不用 LLM 裁判、不烧 token。
  **当前运行时未接入**（`chat.ts` 直接拼 turns 交给 pi），只在评测 / 回放 / 复盘消费。

## 5. 三态 surface 与投影白名单

| surface | 进模型上下文 | admin 回放 | 客户端 |
|---|---|---|---|
| `current` | ✅ | ✅ | 按白名单 |
| `shadowed` | ❌ | ✅ | 按白名单 |
| `log_only` | ❌ | ✅ | ❌ |

`clientProject(event, view)` 是**唯一**投影函数：客户端只能看到
`CLIENT_VISIBLE_TYPES` 里的类型 × `CLIENT_PAYLOAD_FIELDS` 里的字段。
`model.visible` 不在白名单里；`visibility='admin'` 的载荷一律不进客户端视图。
多租户下这是**安全边界**不是便利功能：健康数据、记忆、模型原文、图片只给 admin 视图。

查询出口：`GET /api/pr/events?threadId=...&after=0&view=client|admin`
（默认 client；`after` 或 `Last-Event-ID` 做增量补差）。

## 6. waterfall 钩子宿主

`server/lib/events/hooks.ts`。分发语义借鉴 DeepSeek Harness（dsh）所用的 Cordis
waterfall（环绕中间件、可调 `next()` 也可短路拒绝）；`(assembly, context, next)`
三参数与 `assembly` 命名是本项目自定，不是 dsh 的 API。零外部依赖：

```ts
interface WaterfallHook<A> {
  name: string
  order: number
  timeoutMs?: number                 // 缺省 3000ms，硬超时
  onError?: 'isolate' | 'throw'
  apply(assembly: A, context: HookContext, next: () => Promise<A>): Promise<A> | A
}
```

- **按 order 注册**，`next()` 可拦截改写；不调 next 即短路。
- **每轮重算**：`createHookHost(factory)` 每次 `assemble()` 重新生成钩子，
  tenant/principal 从 `HookContext` 按轮注入，绝不吃上一轮残留（多租户隔离保证）。
- **硬超时 + 熔断隔离**：单钩子挂住/抛错只记 `hook.failed`（log_only + admin）后继续，
  不会拖垮整轮。`onError:'throw'` 抛 `HardHookError`，会穿透上游的 isolate，
  保证硬校验不被吞掉（集成 smoke 抓到并修过这个 bug）。
- 宿主侧装配点在 `providers/registry.ts`：已有的 `relevant` 条件注入升格成
  `provider-relevance-guard` 钩子；`registerContextHook()` 供业务注册规则。
  **业务规则不进 pi**，pi 只跑 loop —— 依赖方向保持单向。

## 7. 定时任务幂等

`events/jobs.ts` + `session_events.dedupe_key`：

```
claimJobRun(job, period, runId)
  → emit(job.scheduled, dedupeKey=`job:<id>:<period>`, payload.claimant=INSTANCE_ID)
  → 返回既有事件时 payload.claimant !== 自己 ⇒ claimed=false ⇒ 跳过
completeJobRun(...) → emit(job.completed, parentSeq=占位 seq)
```

两个实例共库时只有一个能抢到占位，替代「必须靠 `PR_SCHEDULER=off` 人工约定」的那层语义。
`PR_SCHEDULER=off` 暂留作部署级硬开关；三期 agent-server 化后可去掉，只留事件消费。
`scheduler.ts` 的 `withRunRecording` 已接入；事件层不可用时退化为直接执行，不阻断调度。

## 8. 事件序列契约（验收基线）

`scripts/eval/event-sequence.ts` 冻结 `CHAT_RUN_SEQUENCE`：
`context.assembled → model.visible → tool.* → model.completed → evaluation.completed
→ [重写轮] → output.persisted`。

`assertEventSequence()` 校验类型合法、seq 单调、必需步骤按序出现；
`diffEventSequences(before, after)` 精确到「第 N 步少了 `query_weather`」。
换 pi 前后逐 case 比对事件流 diff —— **事件流是与实现无关的行为契约**，
这正是「双 for 不能当基线」的答案。

## 9. 验收命令

```bash
bun run typecheck
bun run build
bun run eval:pi         # scripts/spike-pi.ts：pi SDK headless + 工具循环（不联网）
bun run eval:events     # scripts/eval/event-plane-smoke.ts：10 节集成断言（不联网、临时库）
```

## 10. 与 pi / dsh 状态模型的边界

**dsh = DeepSeek Harness**：DeepSeek 开源的 Agent 运行时
（`github.com/deepseek-ai/deepseek-harness`，MIT，基于 vendored 的 Cordis 插件内核），
截至 2026-11 处于 0.2.x 开发者预览期、接口仍在演进。它的 Session Log 是**唯一真相源**：
每次请求前 `deriveMessages(session)` 现算模型输入，`model-visible ⟺ logged` 是运行时断言，
插件不许就地改消息，只能注册纯投影 `ctx.sessionProjections`。压缩靠追加遮蔽事件 + 插摘要，
日志不删；fork 复制精确前缀 + synthetic closers。

**pi 1.6.1 是两层状态，方向相反**：

| 层 | 结构 | 谁是真相源 |
|---|---|---|
| `pi-agent-core` 运行时 | `Agent.state.messages: AgentMessage[]` | **数组**。`runAgentLoop` 每轮读 `createContextSnapshot().slice()`，`message_end` 事件 push 进去 |
| `pi-coding-agent` 持久化 | `SessionManager` 的 append-only JSONL **树**（`id/parentId` + leaf + compaction + branch） | 日志只在 `createAgentSession()` 创建／恢复时经 `buildSessionContext()` 投影回数组一次，之后是同步写入的副本 |

所以 pi 也有 append-only 日志与投影，但**数组为主、日志为副本**；dsh 是**日志为主、
数组是每次请求算出的投影**。这就是「pi 把地基砌薄、dsh 把地基也拆成砖」的差别。
另外 pi 的日志是树（可 branch、可切 leaf），dsh 是线性序列 + fork 复制前缀。

**本项目的实际形态**：`pi-runner.ts` 用 `SessionManager.inMemory()`（`persist: false`），
每次 run 新建 session、把 `chat.ts` 从数据库拼好的历史 `appendMessage` 预填进去，跑完丢弃。
pi 的 JSONL 树 / branch / compaction 在 pr-agent 里**一次都没启用**，实际拿到的是
「一个被 Agent 拥有的数组 + 一个内置 loop」。循环所有权从业务代码搬进 Agent，
数组形状与发给网关的 `{role, content}` 都没变 —— 这正是「换 pi 删掉的是双 for，不是数组」。

因此自建 `session_events` 不是重复造轮子：

- pi 的树是单会话文件、按 cwd 落盘，跨实例 / 多租户 / 多链路（review、daily、diary、
  scheduler、sync-watch）不在这棵树上；
- pi 的树只记模型消息，不记「装配了哪些 context block」「runtime_settings 改了什么」
  「定时任务哪个实例抢到」这类宿主事实；
- 我们把持久化关掉了，宿主事实无处可落。

**结论**：本期借的是 dsh 的**契约**（append-only、注入审计、三态 surface、投影白名单、
waterfall、事件序列 diff），不是它的**事件溯源架构**。`deriveMessages` 是就位的机制、
不是已启用的策略。要把它提升为真相源，需让其输出成为 `session.prompt()` 的唯一输入
并在 pi 内部每步挂点，等于 fork pi，与「一个核心 loop、轻量」的前提冲突；
留到三期 agent-server 化、需要跨实例恢复会话时再决定。

参考：官方仓库 `github.com/deepseek-ai/deepseek-harness`、Jimmy Song《插件化智能体运行时剖析》
（`jimmysong.io/zh/book/ai-handbook/runtime/deepseek-harness`）。版本数字以官方仓库为准。
