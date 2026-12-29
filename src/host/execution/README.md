# 通用执行组件

[CallExecutor](runner.ts) 提供统一的 `runOnce(workspace, call, context)` 接口。调用方传入经过授权的任务、信号和绝对期限，取得相同的 `Receipt`。本地适配器由 `Supervisor` 提供，可信外部适配器通过 `delegations.scoped(provider, grant)` 绑定。业务验收仍归原调用方。

| 能力 | 公共实现 | 本地适配 | 委托适配 |
| --- | --- | --- | --- |
| 结构化结果 | 完成后校验业务字段、证据、版本及产物 | 仅接收正常完成的最终回答文本，按场景解析 JSON | 沿用文本输出和严格校验 |
| 任务工具 | [defineTool、TaskTools](tools.ts) 统一参数校验、授权、限流和释放 | 在子 Agent 上注册，检查实际工具实例 | 仅通过当前任务的 `session.invoke` 调用许可清单内的工具 |
| 资源访问 | [Reader](resources.ts) 适配为任务工具，保留读取记录 | 只读引用 | 同一读取器和资源范围 |
| Skill | [PromptSkills](skills.ts) 按工作区解析并准备指令 | DSH 原生注入，核对当前子会话的事件 | 执行端读取同摘要的已装目录、共享目录或临时完整副本 |
| 模型 | [AgentModels](models.ts) 校验路由和推理强度 | 显式选择或 DSH 默认 | 默认由提供方管理，显式覆盖须提供方支持且 Host 授权 |
| 进度与用量 | [AgentRunner](runner.ts) 统一阶段、字符数和 Token 回调 | 观察子会话事件 | 提供方按实回报，缺失时保留未知 |
| 生命周期 | [父会话](parents.ts)、[启动校验](activation.ts)、[执行器](runner.ts) | 校验本地子会话 | 校验单次交接和返回的子 ID |

### 按 Prompt 选择执行方式

[PromptExecutor](promptExecutor.ts) 由 Host 通过 `supervisor.promptExecutor(skills, permissions)` 创建。调用方统一使用 `run(id, inputs, request)`，返回 `{ content, missingSkill }`。新旧入口共用 [executePrompt](prompt.ts) 的进度、取消、清理和错误处理。[自动编码](../coding.ts) 在预检时解析执行偏好，绑定任务、文件清单和后端。执行使用核对后的配置快照，逐步读取已接纳的候选。模型只提议文本变更，Host 校验已读行范围，Worker 在执行租约内复核原值和前序版本后保存检查点。

- [引用绑定](promptReferences.ts) 只填充模板实际使用的变量。省略 `request.documents` 时，调用方可在 `inputs` 传 `path`、路径数组 `documents`、`index` 或 `references`。资源由后端原生能力或调用方提供的读取器读取。模板没有引用变量时可省略这些字段。模板要求的变量缺失会在启动前报错。
- 提供 `request.documents` 时，快照独占一次调用，`path` 和 `documents` 由快照生成。模板需要索引时，`inputs.index` 或 `inputs.references` 可指定快照中的键。仅有一个 URI 时可省略索引选择。允许哪些 OpenViking URI、对应哪个版本由业务方决定。
- 默认无需文档读取回执。指定 `request.requireDocumentRead: true` 需要非空快照，且所有键都须经本次 `devdoc_read` 读取，否则丢弃候选。后端原生读取不计入回执。`requireSkill` 独立生效，无文档时也能通过同一工具读取 Skill。
- 每次调用读取该模板的执行配置，缺省为子代理。默认只把 Host 为本次任务提供的资源、工具和选择的 Skill 暴露给所选执行器。可选的 permissions 进一步限定后端、字段、读取器、工具和 Skill。显式空数组表示不允许。能力不足或超出范围时拒绝执行。
- [TaskAccess](access.ts) 控制原生工具，默认继承。参见[按任务控制原生能力](../../../CONFIGURATION.md#按任务控制原生能力)。
- [PromptSkills](skills.ts) 和 [SkillManager](../skills/manager.ts) 共用来源解析、目录摘要和配置作用域。AgentRunner 在准入后准备独立目录和变量，任务结束时等待进程和资源回收。DSH 子会话按已固定的入口注入原生消息。委托后端直接加载技能目录。业务文档的读取范围与验收条件独立生效。
- Trace 接收报告与生成修复需求分别判断。[证据校验](../skills/traceEvidence.ts)读取当前目标的故障事件，Worker 核对源码基线、报告和需求归属。仅有命令成功或模型自述时保留报告。

### 工具与 Skill 的授权范围

用 `defineTool(definition, parse, execute)` 定义任务工具。描述和参数 schema 用于向模型说明用法，`parse` 在实际执行前校验输入。每次调用绑定自己的授权对象，调用前后都检查归属，单个任务同时最多 16 个工具调用。工具输入和输出分别按 UTF-8 JSON 计量，含工具名各限 2 MiB。取消时撤销权限，等待未完成调用退出后释放父会话和名额。DSH 全局工具名仅在本地使用，禁止按名称把任意系统工具透传给外部进程。

受管目录不向外部执行端索取 Skill 回执。原生 DSH 仍核对当前子会话的注入事件。共同契约测试见 [execution.test.ts](../../../tests/execution.test.ts)。


组件已由 Host 的可选 DSH 注入作用域装配。写作优化使用单次调用，见[写作入口](../writing.ts)。基础设置中的手动测试与逐条 Prompt 执行配置相互独立。

两种方式在申请共享父会话前绑定提供方。[启动检查](activation.ts) 在异步准备后复核提供方实例、父会话与工作区归属，按最终请求的 UTF-8 JSON 数据执行 256 KiB 上限。父会话和取消信号属于运行时句柄。收到结果和释放父会话前都会复核归属。授权失效或清理未确认时丢弃候选，后者还会隔离并发名额。见[两种方式共用的生命周期测试](../../../tests/delegation.test.ts)。

## 写作优化的调用流程

| 阶段 | 入口与数据归属 | 结束条件 |
| --- | --- | --- |
| 读取草稿 | [WritingEditor](../../client/WritingEditor.tsx) 从当前编辑器取最新正文。[WritingDrafts](../../client/writingDrafts.ts) 按文档和预期分支保留原文、草稿、优化要点 | 同一份草稿运行中或仍有待审阅结果时，拒绝重复启动 |
| 发起请求 | [agentRequests](../../client/agentRequests.ts) 发送 `optimizeWriting`。[Host](../index.ts) 校验调用者、命令和工作区，绑定请求中断、停用信号与超时 | 浏览器只能指定工作区、文档类型、正文和要点，不能指定父会话、工具或任意模板 |
| 准备调用 | [optimizeWriting](../writing.ts) 选定模板并提供变量。[runPrompt](prompt.ts) 解析配置并调用 [PromptSkills](skills.ts) | 只在当前工作区解析 Skill，模板只替换一次，仅授权本次草稿路径 |
| 执行和清理 | [Supervisor.runOnce](supervisor.ts) 使用工作区父会话和模型配置。[AgentRunner](runner.ts) 控制并发、启动、执行与释放 | 取消、失败或未确认清理时不返回可审阅的候选 |
| 接收结果 | Host 通过 [streamProposal](stream.ts) 发进度与终帧，Client 用 [requestProposal](../../client/agentStream.ts) 读取。[写作契约](../../shared/writing.ts) 在两端校验正文 | 只有完整且合法的成功终帧能进入审阅。进度不修改草稿 |
| 审阅和保存 | [textReview](../../client/textReview.ts) 计算差异与选择结果，[TextDiff](../../client/TextDiff.tsx) 提供逐块审阅。写作页检查草稿、原文和文件存在状态 | 接受变更只合并到草稿，等受控正文更新后再退出审阅。用户点击保存才由 [DocumentPreview](../../client/DocumentPreview.tsx) 调用 `writeFile`，由 Rust 校验并写入 |

## 复用边界

这次接入暴露了三处会增加下一个用例成本的依赖。

- 执行器和诊断工具曾从模型测试契约取阶段与长度限制，Prompt 校验又依赖持久任务模块。通用执行事件和基础校验已分别移到 [agentRun](../../shared/agentRun.ts) 和 [agentValues](../../shared/agentValues.ts)，各业务只定义自己的输入与结果。
- 写作处理函数同时组装 Prompt、统计响应、处理清理回执、写入 HTTP 流。现在业务函数只接收执行上下文和已校验的输入。执行函数可以独立测试，流写入器也能服务于模型测试。
- 客户端读流器曾逐个列出业务命令，进度栏依赖写作草稿和文件页样式。现在命令和解析器由请求入口配对，进度栏只接收运行快照、文案与停止回调。

| 接入场景 | 可直接复用 | 调用方保留的职责 |
| --- | --- | --- |
| 业务 Prompt 返回候选 | `runPrompt`、`streamProposal`、`requestProposal`、[parseProposalEvent](../../shared/agentRun.ts) | 定义受限命令、目录项和变量，校验候选，决定如何使用结果 |
| 模型测试 | `Supervisor.runOnce`、`streamAgent`、`readAgentStream` | 固定测试消息、临时模型选择、耗时与脱敏诊断。测试无需访问业务 Prompt |
| 多步持久任务 | `Supervisor.runOnce`、父会话、模型路由和执行容量 | Rust 负责领取、租约、重试、结果验收与终态。界面按事件游标订阅，连接断开不撤销任务 |
| 客户端展示 | [RunSnapshot](../../client/runSnapshot.ts) 管理订阅，[AgentRunStatus](../../client/AgentRunStatus.tsx) 展示阶段、计数、耗时和可选说明 | 插件持有请求。模型测试限单次，写作按文档隔离。面板卸载只退订，停止动作由各自的调用方处理 |
| 文本审阅 | `compareText`、`TextDiff`、`mergeText` | 调用方提供两份文本，可选传入审阅回调，自行处理版本冲突和保存 |

### 资源读取边界（DEVDOC-ARCH-008）

Host 为每次激活构造 [Reader](resources.ts)，在 [本地适配器](../subagents/scope.ts) 核验子会话后注册。全局工具保持禁用。调用前后检查实际 Agent 和取消信号，作用域清理时注销。模板只传任务说明、元数据和引用。草稿路径对应内存快照，已保存文档使用工作区相对路径，OpenViking URI 来自已核验的发布映射。业务层检查已读记录、输出与版本。禁止读取失败时改用正文拼接。同一文档路径或条款编号在一次调用中只返回一次正文，工具结果会进入模型上下文。规范解析由 [Host](../ruleResolver.ts) 检查文档和条款读取记录、场景短号、原文行号和完整候选集合。发现和终判各用独立会话。第二轮仅开放本次文档与条款投影，devdoc_submit 在内存校验全量决定，至多补交一次。正式清单由 Rust 写入。按子会话的 assistant/message 统计模型调用次数和 Token。缺失用量时显示未知。

### 接入另一个业务 Prompt

1. 在 [promptCatalog](../../shared/prompts.ts) 声明名称、输入变量、输出格式、帮助文案、模板和默认 Skill，补充对应语言文案。设置页和运行时都用 `resolvePromptSkill`。省略绑定沿用目录默认值，显式 `null` 解除绑定。Skill 不可用时仍执行 Prompt，未确认加载时将名称交给业务界面提示。
2. 在 [工作区命令](../../shared/workspace.ts) 中定义具体输入和校验，在 Host 已鉴权的分支构造 `PromptContext`。参照 [写作入口](../writing.ts)，只传所选模板的变量，并在返回前校验候选。保持命令白名单，避免把 `ApprovedCall` 暴露给浏览器。
3. 需要进度时，给 `streamProposal` 提供业务执行函数，给 `requestProposal` 提供终帧解析器。普通 JSON 请求可以直接调用同一个业务函数。无需复制模型监听、计数、分帧和清理逻辑。
4. 按输出类型选择展示组件。仅文本对比需要接入差异审阅，文件保存和持久任务必须走各自的业务入口。测试可分别注入 `runOnce`、`prepare` 和客户端请求函数，边界用例见 [subagents.test.ts](../../../tests/subagents.test.ts)。

## 模型和推理强度

在「设置 → 基础」中选择 Subagent 模型。默认跟随 DSH 的部署默认模型和推理强度。选择具体模型后，Host 配置 subagentModel 只保存 provider、model 和可选 reasoningEffort，不保存凭据。该配置跨工作区共享，按每次实际启动时的选择生效，包括新的分块和重试。

工作区按注册 ID 和默认环境的主目录共同校验。归档或删除触发 `workspace/session-stop` 时，Host 按父子会话 ID 撤销对应执行，等待本插件持有的租约清理。借用的父会话由宿主释放。后台任务在交付前复核目录与取消信号。

候选项来自 DSH `modelController.catalog()`。选择模型时重置为该模型的默认强度，未声明强度时使用适配器默认行为。短调用与后台任务在 startActivation 前重新验证目录，使用 agentOptions 传入模型路由和强度。目录服务不可用或已选项失效时停止本次启动，不自动换用其他模型。

## 工作区父会话

浏览器只指定工作区和业务参数。`optimizeWriting`、`testSubagent`、`testDelegation` 与 `startAgentJob` 不接受客户端指定的 `sessionId`。Host 从注册表取工作区 ID 和路径，按 owner、工作区 ID 和路径派生稳定的 DSH 会话 ID。Rust 任务使用原有 session 字段冻结此 ID，领取时 Host 复核，不接管旧的前台会话授权。生产注册表仍为空。

Runner 准入后才加载父会话。Host 检查根会话的工作目录和来源，仅在 DSH 明确查无记录时新建，已持久化的会话按需恢复。会话挂到原工作区后重新检查成员关系。不调用客户端的会话切换接口。并发调用共享一次加载，最后一个调用完成子代理清理后释放自己创建或恢复的句柄，DSH 继续持有日志。加载或挂载失败时释放句柄，存储异常不会触发新建。已由宿主加载的 Agent 仍由原所有者管理。

## 测试当前选择

在「设置 → 基础」点击「测试」即可使用所选工作区的专属父会话。每次点击仅用当前选项调用一次 `Supervisor.runOnce`，可能产生模型费用。无需保存，不修改配置，不创建后台任务，不重试。Host 重新校验目录并用固定提示请求回复 `DEV_DOC_OK`，禁用工具。清理完成后，页面核对去除首尾空白后的回复。仅完全匹配时显示通过，其他非空回复显示与预期不符。预览最多 512 个字符。

`testSubagent` 经已认证的工作区接口返回 NDJSON，按启动、等待模型和清理阶段推送进度。运行中使用浏览器计时，完成后显示 Host 从启动到清理的实测耗时。一次只允许一个测试，启动上限 30 秒，启动和执行共用 120 秒期限。Client 插件实例持有连接和最近一次测试快照，面板卸载只移除订阅。停止测试、连接断开或插件停用会请求取消，资源释放完成前仍占用测试名额。

失败事件保留稳定的 `code`。开启 `captureErrors` 后，Host 在本次子会话的作用域内监听 `turn/end`，以 `agent/error` 和启动或执行异常作为后备。可选的 `detail` 包含上游错误码、HTTP 状态（如有）和脱敏后的原始消息，最长 1024 个 UTF-16 代码单元。只在测试面板显示，不写入后台任务或配置。没有可用详情时仍显示原有提示。

## 短调用

写作页面调用 `optimizeWriting`，通过工作区注册信息和当前 Host 配置解析模板与 Skill。设置列表、预览及执行使用同一工作区路径。子会话只接收用户可调用的 Skill，仅允许通过 devdoc_read 读取当次草稿。通过该子会话的 `user/message` 确认原生 Skill 注入，未确认时在差异页提示。返回内容只作为临时草稿，用户选择保存后沿用 `writeFile` 和 Rust 的分支、原文校验。

写作 Client 通过 Accept 请求 application/x-ndjson，原有 JSON 调用仍可用。Host 在已验证的子代理作用域内监听 agent/assistant-stream，按当前 Agent 实例过滤，累计 text-delta 和 reasoning-delta 的字符数。监听器随子代理作用域释放。启动、清理使用 Runner 的实际阶段，进度帧仅含阶段与计数，不携带文本、凭据或会话身份。首次进入各阶段立即推送，其他更新每 400ms 合并，连接背压时跳过进度。额外进度预算为 2 MiB，完整终帧使用独立 JSON 响应预算。只有收到 completed 并校验正文后才进入审阅。断流、取消、清理失败都不会提交草稿。

短调用不写任务表，不自动重试。容量不足返回 BUSY。默认并发 3，启动 30 秒，单次执行 20 分钟。可通过 `agents` 配置调整这三个值。父会话销毁、调用方取消和停用会中止执行。没有可信的父会话时会拒绝调用。清理未确认的容量会隔离。

## 后台任务

1. 先在 Rust 用例中准备不可变的、已授权的输入引用，每个引用绑定内容版本。需要文件、证据或发布时由该用例校验并持有。通用组件只保存引用和候选文本，不会读取业务文件或发布结果。
2. 在 Host 的 index.ts 中于创建 Supervisor 之前注册版本化 Recipe。plan 将 inputRef 转换为 1 至 8 个引用。多个引用必须开启 reduce。prepare 按步骤生成 ApprovedCall，汇总步骤的 inputs 是按原顺序排列的已验收候选。accept 做同步格式校验。maxRuns 取 1 至 3，仅对明确的暂时性启动失败重试。有外部副作用时保持 1，并独立实现幂等与恢复。
3. Client 调用 agentRequest 或由后续工具经同一 agentOperation 门面操作。调用参数见 ../../shared/agentJobs.ts。启动、取消、人工重试各自使用唯一 key。传输重发复用原 key，收到原回执后再读取当前快照。取消和人工重试还需要当前 attempt。
4. 按 Client 作用域复用一个 AgentProgress。subscribe(workspaceId, id, listener) 返回取消订阅函数。终态后停止拉取，人工重试后释放原订阅再订阅。关面板不会取消任务。listAgentJobs 首次传 before=0，后续传上页 cursor，空页结束。getAgentJob 首次传 after=0，每页最多 64 个事件，按最后一个事件的 seq 续读，追到 revision 为止。

每个工作区最多 256 个活动任务，每轮截止时间为 1 小时，最多 10 轮。工作区归属由 owner 权限、注册 ID 和路径共同限定。每次领取使用独立的随机令牌，数据库按摘要关联运行。每 10 秒续租，45 秒失效。期间丢失所有者的任务在查询或领取时转为 interrupted，禁止自动复活。只接受 JSON 编码后不超过 16 KiB 的非空文本候选。进度按已验收步骤计数，包含汇总步骤。

当前没有通用的业务快照校验、发布、历史清理或模型费用结算。接入真实用例前须明确数据留存、重试授权和最终验收。测试入口为 tests/subagents.test.ts 和 crates/core/src/jobs/agents/tests.rs，覆盖真实 Worker、SQLite 与模拟 DSH。
