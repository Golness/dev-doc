# 外部 Agent 委托

Host 在 [Supervisor](../execution/supervisor.ts) 中装配 `delegations`。「设置 → 基础 → 测试后端」发送固定探测文本。「需求 → 技术方案」由 [Solutions](../solution.ts) 在用户授权后发起 `solution.v1`，只向支持受控会话的已选后端开放本轮文档、规范、文件定位和源码片段读取。已选择却不支持这些能力时阻止生成。未配置委托后端时，确认页明确显示内置 DSH 子代理。写作、规范解析和原有模型测试继续使用本地 `spawn`。

## 设置和手动测试

只有已认证的 owner 可以访问这两个接口。打开设置或点击「刷新后端」调用 `readDelegationProviders`。列表只返回注册名、显示名称、兼容状态和后端声明的可选启动参数。全局 Host 配置 `delegationProvider` 可省略，默认留空。保存新选择时复核注册状态和配置版本。后端停用后，原值仍可查看、清空或保留，不阻止其他设置保存。

点击「测试后端」调用 `testDelegation`，仅接受工作区 ID 和当前所选的注册名。Host 解析工作区并发送[固定提示词](../execution/probeText.ts)。测试无需保存，不创建持久任务，不自动重试。它与 `testSubagent` 共用一个测试名额，清理完成后释放。Client 插件实例按测试类型各保留最近一次快照，面板关闭后测试继续。停止、断开连接或插件停用会请求取消。

## 添加自定义注册名

例如，已在 DSH 以 `acp-team` 注册 ACP 提供方时，在 DevDoc 的 Host 插件配置中加入以下字段。

```json
{
  "delegationBackends": [
    { "provider": "acp-team", "label": "团队 ACP" }
  ]
}
```

默认只查询 `codex`、`claude-code`、`acp`。可额外配置最多 32 个互不重复的注册名。名称由 1 至 64 个英文字母、数字、点、短横线或下划线组成，首字符为字母或数字。保留 `spawn`、`fork` 和三个默认注册名。显示名称最多 80 个字符。更新配置后刷新列表即可。浏览器不能增删注册名或传入命令、路径、凭据。扩展项由部署方注册。Codex 使用 [DSH 官方插件](../../../CONFIGURATION.md#通过-dsh-官方插件委托给-codex)，不需要新增注册项。

[目录](providers.ts) 通过 DSH 公开的 `getProvider` 按名查询。[能力检查](capabilities.ts) 只接受不继承父上下文、支持单次启动且没有声明 `continuable: true`的提供方。后端声明的 `agentOptions`、`agentPreset`、`depthLimit` 仅供展示，测试不会发送这些参数。

## Host 接口

| [Delegations](delegations.ts) 方法 | 用途 | 结果 |
| --- | --- | --- |
| `providers()` | 检查[默认注册名](../../shared/delegation.ts)和部署允许的扩展项 | 每项返回 `available`、`missing` 或 `incompatible`。只检查注册与执行方式，不启动进程或验证凭据 |
| `runPrompt(workspace, provider, template, values, context)` | 用 Host 定义的模板声明能力和可外发字段，可选的第六个参数提供受限绑定 | 字段或能力不符合策略时在申请父会话前拒绝。通过后单次渲染并调用对应执行器 |
| `probe(workspace, provider, context)` | 显式发送固定测试文本，使用 `agents.probeMs` 和调用期限中较早的时间 | 返回耗时和最多 512 个字符的回复预览，或失败原因。可能产生费用。不会保存配置 |
| `runOnce(workspace, call, context)` | 授权后提交 `provider`、`label`、`prompt`，按需开启 `captureErrors` | 返回候选文本、失败或取消，以及清理状态。失败时可附已知停止原因和脱敏诊断 |

调用方从宿主注册表取得已授权工作区，传入 `signal`、绝对毫秒时间戳 `deadlineMs` 和可选的 `onActivity`。[测试接口](../execution/probe.ts) 通过 [streamAgent](../execution/stream.ts) 返回 NDJSON，进度只有 `starting`、`executing` 和 `cleaning`。普通文本委托只报告上述阶段。兼容的受限适配器可以补充进度、用量和 Skill 回执。

## 受限委托与普通文本委托

DSH 的单次委托接口没有逐次注入 DevDoc 工具的参数。对 `codex`，[目录](providers.ts)还会从当前 Loader 查找唯一启用的官方插件条目，绑定模块、配置和实例。无法确认来源的提供方只保留原有能力。任务能力不足时拒绝启动，禁止拼接敏感正文、切换后端或用连通性测试代替授权。

### 官方 Codex 实例

[启动逻辑](officialCodex.ts)为任务生成临时注册名，在独立的 `subprocess` 作用域中加载同一个官方模块，沿用官方配置并关闭交互审批。DSH 负责注册、启动、协议及结果处理。原有 `codex` 注册保持不变。准备完成、启动和验收时检查绑定，插件被替换或停用后不接纳结果。

受管技能以完整副本交付。仅本次启动可以使用一次子进程服务，按任务清除旧变量并注入执行环境、凭据及工具管道参数。凭据不进入提示、命令行和插件配置。[进程配置](codexConfig.ts)按名称关闭本机配置中的其他 MCP 服务。任务结束或取消时等待进程退出，释放临时注册、作用域服务和工具连接，清理副本。该路径不支持旧式指令回执、逐次模型覆盖或要求强隔离的任务。

[桥接工厂](bridge.ts) 以 Host 命名导出 `createScopedDelegationProvider` 提供，部署方调用 `ctx.subagents.registerProvider` 注册。适配器接收当次 `session.access`，省略时继承后端已有能力。自定义适配器应实现 `supportsAccess` 检查可用开关，部署方负责原生操作的实际隔离。

1. 在提供方的 Cordis 作用域中注册工厂返回的实例。启动回调接收 DSH 请求和可选的 `session`。未授予会话时仅允许普通文本处理或拒绝。适配器负责外部进程启动、取消、异常回收和可等待的 `dispose()`。
2. Host 通过 `delegations.supports(provider, requirements)` 检查能力。使用 `delegations.scoped(provider, grant)` 取得与本地相同的 [CallExecutor](../execution/runner.ts)。`grant.readers`、`grant.tools` 分别允许指定资源读取器、通用工具，`grant.skill` 只授权一个命名 Skill。调用方只能传 Host 已批准外发的文本。显式模型选择同时要求 `allowModelSelection` 和提供方的 `agentOptions` 能力。
3. [会话](session.ts) 在该提供方实例的异步调用链内一次性交接。核对父 Agent、工作目录、标签、输入和返回的子 ID。工具定义及 Skill 会计入预算，调用凭据和回调不进入 Prompt。提供方仅向子进程提供声明过的工具，并用 `session.invoke(name, input)` 处理实际调用。不要序列化整个会话。
4. 受管技能通过 `session.task.name` 确认名称，调用一次 `session.task.launch` 取得本次启动目录、指令和环境。适配器只把环境传给对应子进程，继续遵守任务原有的工具限制。跳过启动准备会使本次结果失效。Host 等待准备及进程退出后清理临时目录、环境和本机绑定。`session.skill` 与 `confirmSkill` 仅用于旧式指令调用。任务取消、结束或工作区授权失效后应停止接单并等待清理。

## 三种外部后端的适配

Host 命名导出 [createDelegationBackend](backends/provider.ts) 实现上述约定。部署示例见[配置说明](../../../CONFIGURATION.md#受限委托后端)。它要求独立注册名和可信的本地隔离启动器。即使没有工具，启动也必须来自 DevDoc 的一次性交接。DSH 原装注册名、原装插件和其他插件的调用方式不变。

| 后端 | 工具与读取器 | Skill 交付依据 | 验收 |
| --- | --- | --- | --- |
| [Claude Code](backends/claude.ts) | 默认保留内置工具和已有 MCP，追加任务 MCP | 旧接口核对同会话、同 UUID、内容一致的回放 | 校验会话和成功终态 |
| [ACP](backends/acp.ts) | 会话 MCP，按部署服务开放文件、终端和单次审批 | 旧接口核对 session/prompt 的 end_turn | 合并回复文本并拒绝异常终态 |

表中的 Skill 回执仅用于原有指令交付。受管技能由执行端自行打开目录、读取引用和执行脚本，无需提交回执。后端权限与任务授予的工具独立管理，见[配置说明](../../../CONFIGURATION.md#按任务控制原生能力)。

官方 Codex 临时实例、Claude Code 和 ACP 使用随包发布的 [stdio 转接器](backends/relay.ts)，经每任务独立的[本地管道](backends/mcp.ts)接入，禁止复用凭据或建立第二条连接。没有工具时不启动管道。任务结束即中止授权，等待工具、连接及 DSH 管理的进程树退出。单帧在解码前限制字节数，子进程 stderr、异常原文及工具内部错误均不进入候选。

模型默认由外部后端决定。显式选择需经 Host 目录校验、任务授权和部署 `routes` 三重匹配。例如 `[{ provider: 'team', model: 'fast', reasoningEffort: 'low', target: 'model-x', effort: 'low' }]`。输入三项必须精确匹配，带推理强度的路由必须指定目标强度。ACP 还需支持 `session/set_config_option` 并确认选择。未映射时启动前拒绝，不自动换模型。

外部程序必须由部署方落实所需隔离，事件校验无法阻止已经发生的操作。

## 执行和清理

1. [AgentRunner](../execution/runner.ts) 在启动前占用当前 DSH 服务的共享名额，按 `agents` 配置限制并发、启动和执行时间。容量不足立即返回 `BUSY`。启动前绑定提供方实例，拒绝继承父上下文或支持本地续接的提供方。
2. [WorkspaceParents](../execution/parents.ts) 在名额内取得工作区专属父会话。启动前复核工作区、父 Agent 实例和提供方。提供方变更时拒绝本次调用，不切换后端。
3. 通过 `ctx.subagents.startActivation` 发送工作区目录和文本，使用 `delivery: 'caller'`。外部后端分配子 ID，结果只交给 Host。DSH 管理子进程和释放，DevDoc 不向父会话发通知，也不尝试续发消息。
4. 以该句柄的 `result` 为准。只有 `completed` 且非空的文本可以成为候选。[最终启动请求](../execution/activation.ts) 除父 Agent 和取消信号两个运行时句柄外，全部数据按 UTF-8 JSON 计量。请求和完整结果各限 256 KiB。失败时丢弃部分输出。诊断独立于候选，默认关闭。
5. 取消、超时、父会话失效或插件停用时中止启动，等待迟到的句柄并调用 `dispose()`，再注销监听、释放父会话引用。清理期间失去授权也会丢弃候选。清理失败将隔离名额，停用时报告错误。

后端中止、拒答、令牌耗尽分别报告 `BACKEND_ABORTED`、`BACKEND_REFUSED`、`MAX_TOKENS`。调用方取消或服务停用返回 `cancelled`。提供方被替换、工作区授权失效、外发授权撤销分别报告 `PROVIDER_CHANGED`、`AGENT_SCOPE`、`POLICY_DENIED`。清理未确认时优先报告 `AGENT_CLEANUP`，测试接口映射为 `AGENT_TEST_CLEANUP`。

## 权限和后续接入

[测试模板](prompt.ts) 仅声明单轮文本和工作区目录，外发字段列表为空。[外发策略](policy.ts) 要求模板引用的变量、声明可外发的字段和实际输入键完全一致。变量值按文本替换一次，不递归展开。低层 `runOnce` 仅接收 Host 已授权的文本，不能直接转发浏览器数据。逐条执行偏好由[通用执行入口](../execution/promptExecutor.ts)读取，生产业务尚未切换到该入口。

普通文本委托在工作区目录启动，受管技能在任务目录启动。该目录只是初始工作目录，实际读写权限、工具、模型、凭据、审批策略与进程参数由 DSH 提供方及其运行时控制。固定探测文本中的工具限制也只是一条提示。普通文本委托没有本地 `tools.guard`、草稿读取器或 Skill 注入能力。不得把依赖这些授权的本地任务直接改投外部，也不得把读取失败的正文改为拼入提示词。

将来接入业务时，应先确定可外发的输入、允许的副作用与结果验收规则。持久任务可由版本化 `Recipe` 固定 `delegate` 和 `maxRuns: 1`，由 `prepare` 产生标签与文本，`accept` 校验候选。每个步骤都启动一次独立委托。沿用 Rust Worker 的领取、续租、取消、事件和终态机制，不自动重试外部执行。人工重试前仍需业务确认副作用与幂等性。委托成功不授予文档写入或发布权限。

## 验证

- 在已构建相邻 DSH 仓库且 `web` 已启用官方 Codex 插件 的 Windows 开发机，执行 `node scripts/check-web-skill.mjs` 可验证固定探测、任务脚本和凭据。加 `--bundled` 则用原版诊断技能和默认模板查询本机模拟 ES，校验认证、索引、调查单和报告证据。两种模式都会使用本机已登录的 Codex 账号，可能计费。测试从 CLI 读取实际配置，在临时工作区使用独立凭据库、合成调查单和一次性账号。默认读取已安装的 DevDoc，加 `--source` 使用工作区构建。测试父会话由 DSH 测试工具创建，通过真实 Loader 加载已安装的官方插件及其配置，不改用户的 Prompt 选择或业务库。
- `npm test` 包含[生命周期测试](../../../tests/delegation.test.ts)。测试进程独占的示例任务使用真实 Worker 和 SQLite，DSH 由测试替身提供。
- [后端测试](../../../tests/delegation-backends.test.ts)在工作区和解包目录中运行，覆盖工具授权、回执、会话串用拒绝、模型路由、超长帧及取消清理。
- 先执行 `npm run build`，再运行 `node scripts/check-delegation.mjs`。该[离线检查](../../../scripts/check-delegation.mjs)默认使用相邻的已构建 DSH，检查原装注册、ACP 取消及Claude Code 与 ACP 的独立协议子进程。发布包不依赖相邻仓库。
- 本机具备 Claude Code CLI 时，可执行 `node scripts/check-delegation.mjs ../deepseek-harness <Claude可执行文件>`。该模式额外使用临时配置和[本机模拟模型](../../../scripts/fixtures/delegation-model.mjs)检查真实 CLI 工具往返、Skill 回执、进度和用量。无需线上模型和真实凭据。
