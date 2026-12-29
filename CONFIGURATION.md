# DevDoc 配置与固定规则分类

改一个值之前，先看谁有权决定它，以及修改后会影响哪些已有数据。用户日常调整只用【设置】和
[运行配置](dev-doc.defaults.jsonc)。下表给出源码维护入口，避免把相同数字、不同用途的值合并在一起。

| 类别 | 当前例子 | 修改入口与边界 |
| --- | --- | --- |
| 用户选择与凭据 | 工作区路径、默认用户、模型选择、OpenViking 连接、云效令牌 | 沿用【设置】及原有存储，参见 [基础设置](src/shared/settings.ts)、[云效](src/host/yunxiao.ts)。凭据禁止进入默认值文件。 |
| 部署与界面默认值 | 下拉搜索阈值、树宽、新建分支类型、轮询、子代理并发、模型代理与索引超时 | 编辑 [JSONC 模板](dev-doc.defaults.jsonc)，[字段规则](src/shared/defaults.ts) 校验。生效点见每个字段上方的注释。 |
| 通信契约 | 同源 API 路径、响应上限、文档字节数、外层超时、工作区数量 | Client 与 Host 复用 [协议常量](src/shared/protocol.ts)。涉及 Worker 的规则同时核对 [Rust 协议](crates/protocol/src/) 与 [运行入口](crates/runtime/src/main.rs)。 |
| 文档与持久化规则 | 需求正文、技术方案、评论、附件清单、原始数据文件名和版本摘要顺序 | [文档命名](src/shared/documentNames.ts) 和 [云效文件](src/shared/yunxiao.ts) 负责预览、请求与回执，[Rust 文档入口](crates/core/src/documents.rs) 决定实际写入。更名需处理历史文件和并发更新。 |
| 对接服务的约束 | 云效固定 API 地址、搜索窗口、请求与下载预算、OpenViking 端口和维度范围、模型桥接请求和输出上限 | [云效适配器](src/host/yunxiao.ts)、[OpenViking 规则](src/shared/openvikingManagement.ts)与[模型桥接](src/host/openvikingGeneralModel.ts)。携带凭据的目标地址由可信代码或原有授权入口控制。 |
| 写作和提示词 | 文档类型、优化指令长度、模板字节预算、技能名与可选技能数量 | [文档类型](src/shared/documentNames.ts)、[写作校验](src/shared/writing.ts)和[提示词校验](src/shared/prompts.ts)。提示词本身和包含技能内容、元数据的完整请求分别计量。 |
| 任务与资源保护 | 租约、重试次数、任务期限、确认超时、分页及队列上限 | [Rust 任务状态](crates/core/src/jobs/agents.rs)、[Host 监管](src/host/execution/supervisor.ts)、[任务契约](src/shared/agentJobs.ts)。执行超时可调，但不能延长已持久化的任务期限。 |
| 文件安全与进程保护 | 文件遍历深度、路径总量、图片预算、取消与退出等待 | [文件适配器](crates/core/src/adapters/document_files.rs)、[图片契约](src/shared/images.ts) 与 [Worker 监管](src/host/worker.ts)。保留边界检查，独立核算编码前后的体积。 |
| 展示文本与样式 | 需求编号示例、校验提示、控件样式、图标路径 | 用户可见文本使用 [语言字典](src/client/locale.ts)，超时、端口、文件和图片大小提示从对应的校验常量取值。静态样式使用对应 CSS Modules 和主题变量。图标坐标、日期换算等局部实现值留在组件内。 |
| 验证和构建 | 契约样本、模拟数据、宽窄视口、测试截止时间、目标平台 | 留在 [tests](tests/) 和 [scripts](scripts/)。测试保留独立的预期值，避免实现和断言同时读到同一个错误值。 |

## 错误码和通信边界

- Rust 领域模块定义失败类型。[协议模块](crates/protocol/src/http.rs) 维护 HTTP 路由、传输限制和公开错误标识。[运行时映射](crates/runtime/src/errors.rs) 将领域错误转换为 HTTP 状态及协议标识。诊断原因只用于内部排查。
- TypeScript 在[所属模块](src/shared/errors/)声明标识，Host 与 Client 共用[响应校验](src/shared/errors/response.ts)。Worker 可返回的标识是其中一个子集。未知标识、无效响应和连接故障分开处理，界面按标识选择语言字典中的提示。
- 修改公开标识、路由或跨端限制时，核对[双端样本](tests/fixtures/worker-errors.json)、[协议测试](crates/protocol/tests/errors.rs)和[应用测试](tests/errors.test.ts)。持久化记录中的错误标识还需核对历史记录的含义。

## 怎样新增一个可调默认值

1. 在模板的对应分组增加字段，用独占一行的 `//` 中文注释标明用途、默认值、范围、单位、热加载和生效时机。
2. 在 `bounds` 添加类型和范围。组合约束放在同一份解析器中。缺失字段取内置值，非法字段整次拒绝。
3. 只向实际使用者传递所需分组。浏览器仅收到 `ui`、`documents`、`editor`、`polling`。启动项随所属资源创建时读取，执行中的调用继续使用已取得的参数。
4. 涉及 Worker 启动消息时同步 [Rust 类型与校验](crates/protocol/src/control.rs)、协议版本和[双端样本](tests/fixtures/worker-defaults.json)。涉及写入规则时用已有数据验证。
5. 运行 `npm run typecheck` 和 `npm run check:protocol`，并按变更补充 UI、Rust 和包验证。[配置测试](tests/defaults.test.ts) 逐项核对注释与校验范围，另测错误输入、恢复和链接目录。

## 仍应区分的相同数值

- OpenViking 密钥、服务地址和模型名按传输时的 UTF-8 字节数校验。界面输入框的字符上限仅作辅助，不能代替提交时的字节检查。
- 单篇文档和文件列表的路径总量都限制为 256 KiB。前者限制正文，后者限制扫描结果。两者独立维护。
- 云效单次操作的请求上限和搜索页大小都是 200。前者限制总外发量，后者必须与搜索窗口和结束条件保持一致。
- 子代理续租间隔与回执等待上限都是 10 秒。前者决定多久续租，后者决定一次调用最多等待多久。
- 任务进度的三个 `job*` 参数供创建 `AgentProgress` 时传入。目前没有业务页面创建该订阅，已有实例不会随窗口聚焦更新。

## 子会话资源引用

「设置 → Prompt」管理写作与规范解析。写作用 `{path}` 指向当前草稿。解析使用 `{documents}`、`{entries}`、`{references}`。规范解析模板使用 `devdoc_read`、`devdoc_find` 和 `devdoc_rules`。返回 `applicable`、`pending`、`rejected` 三组结果。前两组须附片段号和理由。旧模板需重写或恢复默认设置。切换模型或模板后，点击「重新解析」验证效果。读取工具仅在本次子会话内有效。工具返回的正文会进入模型上下文，请按项目数据要求选择模型。

## 技能与凭据

进入「设置 → 技能与凭据」。选择技能后可查看来源、版本、使用场景、文件和入口正文。内置目录随插件升级，清单与全部文件的摘要在构建、封包和启动前核对。本机来源取 DSH 当前可见的绝对目录。已有显式绑定优先保留可见的本机来源，其余随包项默认内置。确认切换后使用另一份配置，来源失效时不自动切换。提示词选择器也会排除失效的当前来源。目录混有私钥、个人配置或越界链接时请先整理可交付副本。

技能作者把可选的 `devdoc.json` 放在 `SKILL.md` 同目录，参考[诊断声明](data/skills/trace-diagnose/devdoc.json)和[规范声明](data/skills/development-standards/devdoc.json)。`kind: value` 声明普通值，支持字符串、工作区相对路径、URL、整数、布尔值和枚举。`kind: credential` 支持单个 API Key 或一组用户名和密码。凭据声明不能有默认值。没有声明的技能保留目录和预览能力。

- **保存**只提交当前技能与环境。Host 同时核对编辑时的工作区、目录、环境和规范库身份。若期间发生变化，请先刷新详情，已输入的替换凭据不会迁移到新目标。受管值按工作区和模板默认值解析。凭据由 DSH 当前配置的凭据服务管理。Worker 协议 42 保存来源、普通值和不可直接使用的引用，按修订检查并发修改。更换时先创建独立记录并回读，再一次提交。解除只移除当前引用。保留旧版本供已启动的任务使用。
- **检查配置**验证类型、引用和本机来源，不会保存草稿或连接 ES。生产环境单独确认检查和保存。启动直接注入任务进程，不探测执行端登录状态。请只配置可托付这些变量和凭据的执行端，任务进程及其脚本能读取它们。
- **开发规范**从工作区根 `AGENTS.md` 读取一条 `standards-project`。常规读取使用已保存的规范库身份。维护脚本可填工作区内的配置文件，或点「沿用 .env」从 `AI_DEVELOPMENT_STANDARDS_CONFIG` 定位。工作区外的绝对路径须与部署项 `standardsConfigFile` 精确匹配，且仅允许通过「沿用 .env」引用。`repo` 相对配置文件所在目录解析。地址、账号、用户须与保存的连接匹配。核对脚本配置时将 `localhost` 和 `127.0.0.1` 视为同一本机地址，仍校验协议、端口和路径，执行时使用已保存的服务地址。脚本单独读取 `AI_OPENVIKING_API_KEY`，连接自身的密钥不作为脚本密钥。任务配置文件只含非敏感字段。
- **最近一次准备**显示当前 Host 生命周期内实际准备的方法、位置、修订及运行终态。文件是否全部被使用由任务结果另行核实。临时目录在任务结束或取消后清理。

## Trace 诊断

在「新建 → Bug 修复 hotfix → 从 Trace ID 诊断」填写 Trace ID，并选择日志环境。每次新建都从未选择开始，`dev`、`test`、`pre`、`prod` 四选一。切换环境后需重新授权。故障时间和现象可选。

- 「设置 → Prompt」中的诊断场景固定使用 `trace-diagnose`。可选择 DSH 子代理或已配置任务环境和业务读取器的委托后端。执行端需要可用的命令工具、只读账号和日志网络。查询和模型会话继续受宿主与部署权限控制。Trace ID、现象和工具结果会进入模型会话。
- **受管配置**按环境填写 ES 服务根地址、日志索引及只读账号。使用 HTTPS，本机回环测试允许 HTTP。用户名和密码作为一组更换。DEV、TEST、PRE 可显式复用相同服务的已保存引用，PROD 只能使用独立账号。设置页环境不会替新任务选择环境。
- **本机兼容**在发起端读取工作区根 `.env`，缺失才查进程环境。显式空值不回退，用户名和密码必须来自同一来源。若账号来自进程环境，工作区 `.env` 中覆盖的服务地址必须与进程中的对应地址一致。TEST 对应 `AI_TEST_ES_URL`、`AI_TEST_ES_INDEX`、`AI_TEST_ES_USERNAME` 和 `AI_TEST_ES_PASSWORD`。非生产账号两项均缺失时可用 `AI_NONPROD_ES_USERNAME` 和 `AI_NONPROD_ES_PASSWORD`。执行端只收到当前环境的键。切回受管模式会恢复之前保存的受管值和账号。
- `AI_PROJECTS_DIR` 限工作区内，报告目录自动分配。安装包不包含私有数据库映射。查库需要本机 `alibabacloud-dms-skill`、可核实的映射及现有只读权限。
- 脱敏报告可独立保存。提出修复时，Host 在同一目标用只读 `_search` 复核 Trace ID、索引、环境、时间、服务、完整事件、部署提交、源码路径和原始故障信息，再核对提交中的契约原文。接受时间有界的起止事件或带完整性标志的事件。起止标记需来自提出修复的服务。结果截断、身份字段互相冲突、版本不同、建议缺字段或无法核实时仅保留有效报告。具体字段见[证据校验](src/host/skills/traceEvidence.ts)。
- 诊断时只取报告也可保留经核验的修复依据。之后点「生成修复需求」会再次核对所属工作区、项目路径、报告内容、来源分支及提交。同一报告只派生一份需求，缺少有效依据的旧报告不可转换。
- 诊断权限和需求实现权限分别授予。进入需求实现后按需读取当前项目源码（含本地未提交修改），选择自动推进终点，自动推进最多 1 小时。编码或评审的接收方与授权不符时停止，保留已有产物。交付仍需验证和确认。
- Host 诊断临时授权最多 15 分钟，进程退出后失效。任务引用使用摘要，报告与派生需求保存在当前 profile 的 `dev-doc/trace-cases/`，不随修复提交进入业务仓库。DSH 会话另按宿主策略留存。

开发联调可在已构建 DSH 和 Worker 的机器上执行 `node scripts/check-trace.mjs`。默认使用相邻的 `../deepseek-harness`，也可将宿主仓库根目录作为首个参数传入。脚本使用真实 DSH 子会话、PowerShell、临时 Git 仓库和 Worker，模型回复和回环 ES 服务使用测试数据，不访问业务日志。

## 逐条 Prompt 执行配置

「设置 → Prompt」按模板 ID 将执行偏好单独保存在 Host 的 `promptExecutions`。省略的项目默认使用子代理。配置可跨工作区共享，保留原有模板与 Skill。示例使用已启用的 DSH 官方 `codex`。

```json
{
  "promptExecutions": {
    "writing": { "mode": "subagent" },
    "applicableRules": { "mode": "delegation", "provider": "codex" }
  }
}
```

保存只更新配置，不发起任务或授予数据访问权。新增或更换后端时复核注册状态。已保存的后端下线后可保留原值、换后端或切回子代理。仅支持文本的后端可记录为偏好，不能执行依赖受限读取器的任务。自动编码和返修使用 `coding` 场景，独立只读评审使用 `review`。评审通过受限读取器取得授权文件的新旧内容和任务材料。每次评审或返修启动前均需用户确认。预检解析 DSH 的具体模型或委托后端，在启动与接纳候选前重新核对配置、项目规范版本及文件清单。后端、模板或授权内容变更须重新确认。

新中间层默认不要求文档快照和读取回执。Host 可按模板传入本地路径或 OpenViking URI，由业务方选择资源和读取方式。也可传入 `request.documents` 只读快照，通过 `devdoc_read` 按需读取。仅在设为 `request.requireDocumentRead: true` 时，才要求提供非空快照并读完全部条目。原生工具读取不会产生快照回执。详见[执行组件](src/host/execution/README.md#按-prompt-选择执行方式)。

受管 Skill 由执行端直接读取。DSH 子会话注入固定入口，前台命令使用任务独有的启动文件恢复变量并切换到干净目录。外部 Agent 通过后端启动环境获得变量，入口按同摘要的已装副本、共享目录、临时完整副本依次选择。任务材料仍走原有的只读快照。技能本身不依赖私有 URI、读取工具或额外的加载回执。

部署适配器可向 `createDelegationBackend` 提供 `installedSkill(name)` 返回实际胜出目录，`sharedSkillPaths: false` 会在未命中同版本时准备临时副本。分离文件系统时，启动器须先提供任务目录与必要仓库的受限挂载。`projection.path(local)` 返回执行端可见路径，`projection.service(url)` 只映射同一服务。启动器自行负责挂载、网络及权限隔离，缺少映射时应拒绝启动。普通用户无需填写挂载点。

### 按任务控制原生能力

子代理与委托共用 Host 参数 `request.access`。省略时继承宿主或后端已有的权限，`true` 不会越过宿主的拒绝或替用户批准操作。调用方只需指定要关闭的选项。例子中保留原有的 Skill、图片和 MCP 配置。

```ts
await executor.run(id, inputs, {
  ...request,
  access: { shell: false, edits: false, webSearch: false },
});
```

| 参数 | 设为 false 的作用 |
| --- | --- |
| `shell`、`reads`、`edits` | 分别关闭原生命令、文件读取和编辑入口 |
| `skills`、`sharedSkillPaths` | 分别关闭 Skill 绑定与原生技能入口，或只隐藏本机 Skill 路径 |
| `webSearch`、`images`、`multiAgent` | 关闭搜索、图片能力或多 Agent 工具 |
| `mcp`、`plugins`、`hooks`、`memory`、`projectInstructions` | 限制后端自动加载的服务和上下文。任务显式授予的 DevDoc 工具独立管理 |
| `approvals` | 停止转发审批请求，不自动同意 |
| `nativeTools` | 使用仅提供任务工具的受限模式。现有只读流程和插件自带的连通性诊断显式选用此模式 |

`denyTools` 可指定要禁用的原生工具名数组。以上开关控制对应入口，不能替代操作系统级隔离，例如保留 Shell 时仍可能通过命令修改文件。DSH 按原生工具名检查，宿主级开关不支持逐次修改时会拒绝该配置。对外部后端，协议没有对应开关的限制需要部署方通过 `configure(task)` 落实，否则拒绝启动。ACP 的文件和终端接口来自按次创建的 `openClient(task)`，结束时等待其 `close()`。

## 通过 DSH 官方插件委托给 Codex

在同一 DSH profile 安装并启用 `@deepseek-ai/dsh-subagent-codex`，保留默认注册名 `codex`。先确认本机 Codex 已登录。官方插件使用随包提供的 Codex，负责模型和启动环境。需要指定账号可用的模型时，在已有的官方插件条目上设置 `config.model`。示例适用于条目 ID 为 `subagent-codex` 的 `cordis.patch.yml`。

```yaml
- id: subagent-codex
  config:
    model: configured-model
```

DevDoc 无需额外注册 Codex。升级时先将旧专用后端的模型设置移到官方插件，删除 DevDoc 中对应的扩展注册项，把引用旧名称的 Prompt 改为 `codex`。其他扩展注册项及规范配置保持原值。在「设置 → 基础」测试 Codex 连通性，在「设置 → Prompt」按需选择 Codex。外部规范文件仍通过 DevDoc 的 `standardsConfigFile` 指定。

DevDoc 按任务创建官方插件的临时实例。受管 Skill 使用完整临时副本，脚本从进程环境直接读取声明的变量和凭据。任务工具通过独立 MCP 管道提供。DevDoc 读取本机 Codex 配置中的 MCP 名称，仅在任务进程关闭其他已配置的服务，不改用户配置或登录文件。固定连通性测试不携带任务材料、技能或凭据。只应使用可信的技能、脚本和本机环境。

官方插件必须可由当前 DSH Loader 唯一识别。无法识别时，不向普通文本委托传递任务能力。官方实例不声明系统级隔离。不能满足受限模式、禁用原生读取或禁用指定工具等要求时，任务会被拒绝。

## 受限委托后端

默认的 `codex`、`claude-code`、`acp` 仍使用 DSH 原装插件。受限适配器由部署方在独立 Cordis 作用域显式注册。以下示例假定部署已提供隔离启动器的绝对路径和专用环境，且已注入 `subagents` 与 `subprocess`。

```js
import { createDelegationBackend } from '@local/dev-doc';

const backend = createDelegationBackend('team-claude', ctx.subprocess, {
  kind: 'claude-code',
  argv: [isolatedLauncher],
  env: backendEnvironment,
  isolated: true,
});
ctx.subagents.registerProvider(backend);
```

将 `{"delegationBackends":[{"provider":"team-claude","label":"团队 Claude Code"}]}` 合入 DevDoc Host 配置，刷新「基础 → 委托后端」即可测试。每种后端单独注册，`kind` 可取 `claude-code` 或 `acp`。Claude Code 由适配器追加本机协议参数。ACP 的 `argv` 需完整启动一个支持 stdio 的本地 Agent。Claude Code 和 ACP 需能执行同一部署内的 Node 和随包提供的 `lib/delegation-mcp.js`。手动测试只发送固定文本，不授予工具或 Skill。原有全局后端及其业务用途保持不变。

部署方可提供 `approve(task, operation, details)` 对接审批服务，返回值只用于本次请求。回调应使用 `task.signal` 响应取消，拒绝未授权的命令、文件和权限扩展。没有审批服务时不能代用户批准。部署方通过 `configure(task)` 接收本次权限并配置启动器参数及环境，无法实现的限制应抛错。只给 `env` 传入必要凭据。默认继承配置目录，进程不会获得宿主的全部环境变量。

`isolated: true` 声明部署方已为受限任务落实外部隔离。该字段本身不会创建沙箱。受限模式要求此声明或相应的启动器配置。部署还须控制文件、网络和命令权限，防止其他入口绕过限制。
