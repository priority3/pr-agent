# pr-agent 重构记录：pi 唯一 loop + dsh 风格 Event Plane（一期 / 二期）

> 完成日期：2026-11-25；**2026-11-26 把 pi 从 0.75.5 升到 1.6.1 并接入原生 provider 事件**；
> 2026-11-27 校正 dsh 身份与「唯一真相源」措辞。
> 事件契约详见 `docs/events.md`；本次是**实现**，不是方案；验收命令见文末。

## 0. 前提变更（决定了方案形态）

用户明确两点，推翻了此前几版方案：

1. **「双 for 明显不能作为基线，一个核心 loop 即可，以 pi 为基座我觉得没问题，很轻量」**
   —— 不接受「先拿手写双 for 跑一份 eval 分数当基线、pi 排到 P2」。
2. **「后续大概率做成 agent-server 形式，多用户分发，用户可配置自己的数据」**
   —— 事件层从「加分项」升级成「地基」，且事件表 schema 现在就要按多租户定死。

于是顺序反过来：**pi 唯一 loop 与事件层同期落地**，不分先后。

## 1. 一期：唯一核心 loop

### 做了什么

- 依赖：`@earendil-works/pi-coding-agent / pi-ai / pi-agent-core` 锁 **1.6.1**（pi 当前最新 stable）。
  **不对齐其它项目的版本**：用户明确「pi 的版本可以锁最新的，没必要完全按照现在的 agent-server」。
  初版锁 0.75.5 只是为了复用 `moka-agent-server` ADR-0027 的踩坑记录，该理由已不成立。
- **新增 `server/lib/pr/pi-runner.ts`**：唯一 loop。
  `createAgentSession` + `customTools` + `DefaultResourceLoader`，每次 run 一个内存态 session。
  `noTools:'builtin'` 关掉 pi 内建 read/bash/edit/write；`cwd/agentDir` 指中性空临时目录、
  `noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles` 全开、
  `skillsOverride` 恒空（`.pi/skills` 自动执行是 RCE 面）；headless 不传 `uiContext`。
- **`server/lib/pr/model.ts` 从 555 行重写为薄委托层（现 179 行）**：对外契约
  （`callPrModel` / `PrModelResult` / `PrStreamEvent` / `PrModelCallOptions`）完全不变，
  全站调用方零改动；内部删掉 Anthropic(:287) 与 OpenAI(:470) **两份手写 for**，
  只保留 runtime_settings → `resolveGateway` → `runPiLoop` + 400 去工具降级链。
- 保留的行为：流式 delta（thinking/text/tool/text_reset）、图片多模态、
  `onToolCall`、空响应兜底文案、动态 `runtime_settings`（改模型/网关免重启）、
  `PR_REVIEW_PROVIDER` 优先通道（新增 `preferProvider`）、自定义网关
  `anthropic-beta: context-1m` header（塞进 pi `Model.headers`）。
- 工具轮上限：pi 自身没有 maxTurns，宿主侧 `loopState.toolRound` 计数，
  超限后工具结果改为「请直接回答」的正常文本，再超两轮 `terminate:true` 硬熔断防死循环。

### 关键决策

- **不 fork pi**：适配代码只在 `pi-runner.ts` 一处，升级只需跟版本。
- **租户上下文不进 pi**：pi 的 session 是内存态、进程级、没有租户概念；
  `sessionId/runId/tenantId/principalId` 由宿主 `eventContext` 按轮注入。
- **业务规则不进 pi**：条件注入 / 硬校验留在宿主 waterfall 钩子链，依赖方向单向。
- **SDK 适配收敛在一处**：1.x 把 `authStorage` / `modelRegistry` 合并成异步
  `ModelRuntime.create()` + `await setRuntimeApiKey()`；`Type` / `TSchema` 改从 `typebox`
  导入。全仓只有 `pi-runner.ts` 与评测脚本需要跟着改，业务调用方零改动。

## 2. 一期：Event Plane（借 dsh 的机制契约）

**带的是机制契约，不是 dsh 的代码或包**。此处 dsh = **DeepSeek Harness**：DeepSeek
开源的 Agent 运行时（`github.com/deepseek-ai/deepseek-harness`，MIT，基于 vendored 的
Cordis 插件内核），截至 2026-11 为 0.2.x 开发者预览期。注意与本机 `dsh-lazy-pack-v5`
（dotfiles 配置包 + shield 注入协议）和 `docs/reports/.../dsh-review.md`（审核者代号）
区分：同名，但不是同一物。

| 契约 | 落地 |
|---|---|
| append-only 事件流 + 会话内单调 seq | `session_events` 表、`emit()`、`getEventsAfter()` |
| `deriveMessages`（LLM 上下文 = 事件流纯函数派生） | `store.ts` 纯函数，`model.visible` → user / `model.completed` → assistant |
| 三态 surface（压缩只标记不删除） | `current / shadowed / log_only`，admin 视图可回放被遮蔽原文 |
| 血缘 `parent_seq + depth` | 事件 envelope + `completed.parentSeq` 因果链 |
| waterfall 钩子（cordis 三参数、每轮重算） | `hooks.ts`，挂在 `providers/registry.ts` 的装配点 |
| `model-visible means logged` | `emitModelVisible` + `assertInjection` sha256 硬校验 |
| `clientProject` 白名单 | 客户端视图拿不到健康数据/记忆/图片/模型原文 |
| 多租户字段现在定死 | `tenant_id / principal_id`，运行时填 `default/owner` |

> **定位校正（2026-11-27）**：上表是就位的**机制契约**，不是已启用的事件溯源架构。
> dsh 原样是「Session Log 即唯一真相源、每次请求现算模型输入」；本项目 `deriveMessages`
> 运行时零调用（只在 smoke / 序列 diff / 复盘消费），`session_events` 是旁路审计层。
> 完整状态模型对比见 `docs/events.md` 第 10 节。要提升为真相源需 fork pi，与轻量前提冲突。

- 5 份重复 `writeSnapshot` 收敛成 `chat-background.ts` 一份：写旧表兼容 `state.ts` +
  `emit()`；未显式给 sessionId 时从 `agent_runs.subjectType/subjectId` 自动推导会话，
  旁路三参数调用零改动也落到正确事件流。
- `chat.ts`：所有 step / 装配 / 模型 / 工具事件落到 `threadId` 会话；
  `tool_use` 不再截断 600 字；新增 `context.assembled` 摘要事件（带 hash）。
- `GET /api/pr/events?threadId=&after=&view=`：投影出口 + `Last-Event-ID` 补差
  （三期多实例 SSE 恢复的现成出口，本期不动原 `/chat` ReadableStream）。
- 验收基线：`scripts/eval/event-sequence.ts` 冻结 `CHAT_RUN_SEQUENCE` +
  `diffEventSequences()`。事件流与实现无关，换核前后逐 case diff 即基线，
  不需要先拿双 for 跑分数。

## 3. 二期：旁路接入同一 loop / 事件流 + 配置事件化

- **`review.ts` 的两处自建 SDK 客户端（`new Anthropic` / `new OpenAI`）删除**，
  改走 `callPrModel` 并保留 `PR_REVIEW_PROVIDER` 双通道降级；
  事件落到 `activity:<id>` 会话。主链路 / 旁路里自建的**聊天** SDK 客户端归零；
  `embeddings.ts` 的 `new OpenAI` 是 embedding 专用（3s 超时、不重试、走 `/embeddings`），
  不属于 loop，保留。
- `daily / diary / persona / chat-background` 的 `callPrModel` 传 `eventContext`，
  模型可见内容自动被注入审计闸覆盖。
- **配置变更事件化**：`runtime-overrides.ts` 的 `setOverride` emit `config.changed`，
  只记 key / source / 16 位指纹，**密钥明文绝不入事件流**。
  这是「用户自己配数据源/模型」可审计、可回放、可回滚的第一步。
- **定时任务幂等**：`events/jobs.ts` 用 `dedupe_key` 唯一索引做原子占位，
  `scheduler.withRunRecording` 先 claim 再跑 + 写 `job.completed`。
  两个实例共库时只有一个抢到，替代「必须靠 `PR_SCHEDULER=off` 人工约定」那层语义
  （`PR_SCHEDULER=off` 暂留作部署级硬开关，三期去掉）。
- **sync-watch 观察落事件**：`observation.registered/completed` 进会话流，
  `recoverSyncWatches()` 在 `index.ts` 启动时从事件流重建未过期观察 —— 不再重启必丢。
- waterfall 硬校验 bug：下游 `onError:'throw'` 曾被上游 isolate 吞掉，
  引入 `HardHookError` 穿透整条链（集成 smoke 抓到并修）。

## 4. pi 1.6 升级：内联扩展桥接原生 provider 事件（2026-11-26）

用户追加两点：**版本锁最新，不要跟着 agent-server**；**「基于最新版本的 pi 应该可以做些额外的东西」**。
0.75.5 → 1.6.1 跨十几个 minor，是本次升级的主因。

### 4.1 breaking changes 与适配

| 变化 | 适配 |
|---|---|
| `AuthStorage` / `ModelRegistry.inMemory()` 移除，合并成异步 `ModelRuntime` | `ModelRuntime.create({ authPath, modelsPath:null, allowModelNetwork:false, refreshOnCreate:false })` + `await setRuntimeApiKey()`；`createAgentSession` 改传 `modelRuntime` |
| `Type` / `TSchema` 不再从 `@earendil-works/pi-ai` 导出 | 改从 `typebox` 导入（`ToolDefinition.parameters` 仍要 TypeBox TSchema） |
| `registerFauxProvider()` 的 compat 全局 api-registry 不再被 loop 读取 | 见 4.3 |
| `engines.node >= 22.19.0` | 本机 Node 22.22.2 / Bun 1.3.1 满足；Docker 基础镜像需复核 |

未变的 API：`Model<string>`、`ToolDefinition`、`DefaultResourceLoader`、`bindExtensions`、
`session.subscribe/prompt/dispose`、`SettingsManager.inMemory`、`SessionManager.inMemory`、
`noTools:'builtin'`、`customTools`。所以业务调用方零改动。

### 4.2 额外能力：pi 原生生命周期事件 → Event Plane

0.75.5 只有 `session.subscribe`（agent 层事件），看不到「实际发给网关的请求」和
「HTTP 响应/重试」。1.6.1 的 extension 事件系统补上了这一层，且
**`noExtensions: true` 只禁磁盘/配置扩展，内联 `extensionFactories` 独立装载** ——
所以可以在不放松 RCE 边界的前提下接原生事件。

`pi-runner.ts` 的 `DefaultResourceLoader` 注册一个内联工厂，桥出三个事件：

| pi 原生事件 | Event Plane 类型 | 载荷 | 触发条件 |
|---|---|---|---|
| `before_provider_request` | `provider.request` | 实际请求 payload 的 **sha256 + 字节数 + 顶层 keys** | 真实 HTTP 网关组装 payload 时 |
| `after_provider_response` | `provider.response` | `status` + 白名单 request-id | 每次 HTTP 响应，1.6.1 起**含 4xx/5xx 与每次重试** |
| `agent_settled` | `run.settled` | `aborted` | run 完全收敛（区分取消与完成） |

三者一律 `surface='log_only'`（不进 `deriveMessages`）+ `visibility='admin'`（不进客户端投影），
`parentSeq` 指向 `model.visible`，形成「宿主登记 → 实际请求」的因果链。
**请求原文绝不入事件流**：只落不可逆指纹，admin 侧可拿它与 `model.visible` 的文本指纹比对，
回答「我以为给模型的内容，和 pi 实际发出去的是不是同一份」—— 这是换 pi 后原本最大的审计黑洞。

### 4.3 测试基建的连带改造

1.x 的 loop 走 `modelRuntime.streamSimple()`，不再读 compat 的全局 api-registry，
旧 `registerFauxProvider()` 会「认证过了但假响应没被消费」。新增
`scripts/eval/pi-faux.ts`：`fauxProvider()` + `ModelRuntime.registerProvider()` 把
`streamSimple` 注入 runtime（config 必须带 `api` / `baseUrl` / `models` 定义）。
`spike-pi.ts` 与 `event-plane-smoke.ts` 共用这个夹具；`runPiLoop` 增加**可选的**第 4 个参数
`runtimeOverride?: ModelRuntime` 供评测注入，生产调用仍是三参数，行为不变。

smoke 新增第 10 节：断言 `provider.response` / `run.settled` 落流、log_only + admin、
parentSeq 因果链、客户端投影拒绝、不污染 `deriveMessages`。

### 4.4 已评估但本期不动的 1.6 能力

- `compat.promptCacheKeyMode` / `requiresNonNullAssistantContent` / `supportsStrictMode`
  （`models.json`）—— 能缓解第 6 节列的第三方网关风险，但属于**改真实请求语义**，
  必须等真实网关 E2E 跑过再逐项开，不擅自改。
- 内置 MCP（`pi-mcp`）、`createAgentSessionRuntime()` 会话切换/恢复 —— 三期 agent-server
  化再引，本期不膨胀。
- `before_agent_start` / `before_provider_headers` 钩子 —— 目前宿主 waterfall 已够，
  依赖方向保持单向，不把业务规则搬进 pi。

## 5. 验证结果

| 命令 | 结果 |
|---|---|
| `bun run typecheck` | ✅ 全仓 0 错误 |
| `bun run build` | ✅ 1.7s（仅既有的 markstream-react 注释 / chunk 大小警告） |
| `bun run eval:pi`（spike-pi） | ✅ headless session + customTools 工具往返 + subscribe 事件桥 + 历史预填 |
| `bun run eval:events` | ✅ 10 节全绿：审计闸 / 投影白名单 / deriveMessages / 三态 / 补差 / waterfall / 序列契约 / job 幂等 / **pi 原生事件桥** |

smoke 全部**不联网**（pi 自带 faux provider）、用临时 SQLite 库，不污染正式数据。

## 6. 尚未验证 / 行为变化（上线前必须知道）

⚠️ **真实 AI 网关的端到端调用没有跑过**。spike 与 smoke 用的是 faux provider，
验证的是「pi loop + 事件层集成」；`resolveGateway` 拼出的真实请求没发出去过。
上线前需要用一个稳定网关跑一轮真实对话 + 一条带工具的 case。

具体的行为差异（都是 pi 接管 loop 带来的，需实测确认）：

1. **流式协议**：pi 的 openai-completions 通道固定 `stream: true`（SSE），
   而原 `model.ts` 显式 `stream: false` 防第三方网关默认回 SSE。
   若网关对 SSE 支持不佳，会在这一层暴露。
2. **prompt cache**：原 Anthropic 路径给 system 挂 `cache_control: ephemeral`
   断点（命中按 0.1 倍计费）；pi 的缓存策略由它自己决定，宿主不再控制，
   成本需观察。
3. **工具轮耗尽**：原用 `tool_choice:'none'` 硬禁工具再跑一轮逼出正文；
   pi 无此开关，改为工具结果里给收口提示 + 两轮后 terminate 熔断。
4. **1M beta header / 自定义 baseURL**：已塞进 `Model.headers` / `baseUrl`，
   但网关是否按预期接受，需真实请求确认。
5. `runtime_settings` 8 键白名单、`ANTHROPIC_VISION_MODEL` 图片切换、
   thinking 模型 `PR_CHAT_MAX_TOKENS` 过小只出 thinking —— 这三个老坑仍需按真实模型组合复测。
6. **`provider.request` 事件**：faux provider 直接返回 stream、不走 payload transform，
   所以 `before_provider_request` 在 smoke 里不触发；只有真实 HTTP 网关才会桥出。
   契约与投影已注册并断言，但**真实触发需随网关 E2E 一起验**。
7. **Docker 镜像的 Node 版本**：1.6.1 要求 `node >= 22.19.0`，部署前核对基础镜像。

## 7. 明确不做（本期）

- 不引 MQ / Redis / 新数据库（README 硬约束：一个 SQLite 文件、一个目录）。
- 不引 `cordis` / `dsh-lazy-pack-v5` 任何代码与协议载荷。
- 不重写 prompt（项目长期原则「不要膨胀」）；evaluator 硬校验三期再逐步挪到钩子层。
- 不实现多租户调度 / 租约 / 配额 / 计费；事件表只预留字段。
- 不改现有 `/chat` SSE 为多实例可恢复流（三期）。
- 不动数字分身 3D 那条独立债务线。
- 不加载任何磁盘扩展 / skills（安全边界，内联工厂是唯一例外且代码在仓内）。

## 8. 三期（agent-server 化，独立一期）

启用租户维度 → 拆 `friend_profile` / `persona_state` / `runtime_settings` 为 tenant-scoped
（29 张表现在没有一张有 tenant/user 列）→ SSE `Last-Event-ID` 补差 + 事件重放恢复 →
`clientProject` 白名单成为安全边界 → 定时任务按租户幂等（已打底）→ 这时才引租约 / 队列 /
配额，且只加在事件消费侧。pi 那边基本不用动，改的是钩子层配置解析与事件投影。

## 9. 验收命令

```bash
bun run typecheck
bun run build
bun run eval:pi         # scripts/spike-pi.ts
bun run eval:events     # scripts/eval/event-plane-smoke.ts
```
