# 开发指南

## 环境与构建

需要 Node.js 24.22.3（范围见 package.json）、npm、Rust 1.95.0（由 `rust-toolchain.toml` 固定）。
Windows 还需 MSVC C++ 构建工具。安装依赖并生成包含原生 Worker 的安装包：

```powershell
npm ci
npm run bundle
```

产物位于 `dist/`。`target/`、`native/`、`lib/`、`dist/` 为本地构建产物，不提交到源码分支。

## DSH 兼容性

目标为 [DSH 0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc)。旧的 0.3.0-rc.2 快照保留来源，升级时复核同名契约。构建及验包不依赖相邻仓库。

- `npm run check:compat` 用 DSH 官方判断函数核对版本、负例、平台、Node 和锁文件。
- `npm run typecheck` 对照发布的 DSH 类型。`npm run test:harness` 运行官方组件，测试中使用内存数据和模拟模型。
- `npm run check:harness -- ../deepseek-harness` 核对指定源码的提交、契约差异、Slot、React 和 Subprocess 快照。升级时逐一检查上游变更，再更新脚本、CI 提交、依赖锁和 README 表格。
- `npm run verify:package` 检查归档、Worker 和隔离执行。替换本机安装前另执行 `npm run check:compat -- --package --host ../deepseek-harness`，传入已构建的目标 checkout。CLI、组件或包不匹配时保留原安装。
- 目标库和测试技能准备好后运行 `node scripts/check-delegation.mjs` 和 `node scripts/check-trace.mjs`。在独立 profile 复验 Web 启用、目录读写、任务取消及重载，单独记录模型与外部服务是否使用真实环境。

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `src/client/` | 界面、编辑器与草稿 |
| `src/host/` | 宿主接入、权限校验与 Worker 管理 |
| `src/shared/` | TypeScript 协议与运行时校验 |
| `crates/core/` | 领域规则与存储 |
| `crates/protocol/` | 跨进程协议 |
| `crates/runtime/` | Worker 入口与执行器 |

Rust 依赖为 `runtime → core`、`runtime → protocol`；`core` 与 `protocol` 彼此独立。

## 代码检查

先运行 `npm run bundle` 或 `npm run build:native` 准备测试使用的原生 Worker，再执行：

```powershell
npm run check:format
npm run typecheck
npm test
```

Rust 改动还需运行：

```powershell
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

## 界面改动

复用 `src/client/` 的 Button、ActionBar、Select、Modal 等共享组件，使用 DSH 语义主题。
控件字体在挂载边界明确设置，避免继承外层异常字号；弹层需要支持键盘操作、焦点返回和资源清理。
表单错误就地展示，短暂成功反馈使用 Notification；文档切换、刷新及保存需保护未保存的草稿。

新增文件编辑入口应调用 `useNavigationLock()`，登记功能名、工作区、文件路径与
`dirty` / `saving` / `loading` 状态。保存成功或放弃后报告 `null`，保存失败保留锁。
每个入口独立持有登记凭据，卸载时自动释放；多个入口并存时，释放一个不会解除其他锁。
`NavigationLocks` 统一提供切换限制与状态列表，提示由工作区前的图标汇总展示。
此状态仅保护当前面板的导航，文件写入冲突仍由原有保存校验处理。

具体尺寸和状态断言维护在组件样式与 [浏览器检查](scripts/check-ui.mjs) 中，修改时同步更新相应测试。
验证深浅主题、宽窄窗口、字体继承、空态、错误态及键盘交互：

```powershell
npx playwright install chromium
npm run test:ui
npm run test:mermaid
```

浏览器测试使用模拟 API 和固定 DSH 主题快照，来源见 [测试资源说明](tests/fixtures/README.md)。
截图保存在 `.cache/ui/`；修改 Slot、主题或插件生命周期时，还需在真实 DSH 中验证。

### 接入后台任务

底栏使用 [AgentTaskTray](src/client/AgentTaskTray.tsx)。新增功能可参考
[WorkspaceTasks](src/client/WorkspaceTasks.tsx) 中的 `useWritingTasks`，用一个适配函数订阅功能已有的任务快照，将结果作为 `AgentTask[]` 合并到面板。

- 用功能名和任务键生成稳定的 `id`。按当前会话的工作区 ID 和根路径核对可见范围。传入本地化的 `feature`、`title`、`location`、`label` 和当前目录标记 `current`。
- 运行中的任务提供 `progress`，包含实际进度、阶段文案和单项停止回调。排队中的任务只提供取消操作。待审阅的结果保留在原功能中。已结束的记录可提供说明与清除回调。
- 任务的启动、并发限制、取消和清理由原功能负责。面板只展示状态，不保存正文，不在展开、收起或切换目录时改变任务。
- 用 `npm run test:ui` 验证多目录并发、独立取消、工作区隔离和窄屏布局。

## 发布检查

```powershell
cargo test --workspace --locked
npm run bundle
npm run check:protocol -- --versions-only
npm run verify:package
```

与 CI 一样，`bundle` 负责类型检查、原生编译和打包。`--versions-only` 只核对协议版本与 Worker 清单，双端样本由 Rust 工作区测试和验包时的完整 TypeScript 测试分别执行。单独调试协议时仍可用 `npm run check:protocol` 运行双端测试。

封包检查验证发布入口和隔离 Host / Worker，不代替真实宿主的安装、启停与升级验证。

### 自动发布到 release

推送到 `main` 或在 [Windows verification](https://github.com/Golness/dev-doc/actions/workflows/ci.yml) 选择 `main` 手动运行时，Windows 验证通过后才会发布。PR 和其他分支只做验证。仓库需允许发布任务的 `GITHUB_TOKEN` 写入 `release`。

发布任务核对本次构建的 SHA-256，将 `.tgz` 内的 `package/` 内容作为独立分支的根目录。首次自动创建 `release`，后续保留提交历史，跳过内容相同的包和已经落后于 `main` 的构建。请勿直接编辑该分支。发布失败时排查工作流日志，修复后重新运行最新的 `main`。从 DSH 安装 `github:Golness/dev-doc#release` 后，核对插件启用状态并在工作区打开 DevDoc。


## OpenViking 边界

Host 保存连接信息和托管服务密钥，模型配置读写 OpenViking 的 `ov.conf`，通用模型通过宿主 LLM 服务适配，不向 Worker 提供供应商密钥。
Rust Worker 在本地冻结重试输入、保存回执，并监管自行启动的 Python 服务；数据和 `ov.conf`
位于 profile 的 `dev-doc/openviking`，环境密钥不写入该配置文件。停止只作用于本实例的进程树，
端口被占用时拒绝启动。关闭设置页只释放界面请求；插件退出等待托管服务和后台任务清理。
已有配置继续连接原服务，选择本地托管后才获得服务启停入口；运行环境由用户自行准备。
文件推送仅覆盖 `dev-doc/current/projects/工作区/分支日期/文档目录/文件相对路径`，
关闭远端快照，不创建历史目录；写入前校验远端内容，避免覆盖推送期间的并发修改。

### 导入恢复与删除确认

内部协议 v13 要求状态读取和去重复核远端文件。Host 在状态响应中附加本次连接的
`revision`，Client 将其与 URI 一并保存在确认框内。删除请求必须带回 `expectedRevision`
和 `expectedUri`。Host 拒绝过期版本并冻结本次连接，Worker 按工作区和分支重新计算 URI。
旧 Client 缺少版本时须重新加载。连接版本留在 Host 与 Client 之间。

```mermaid
sequenceDiagram
    participant W as Worker
    participant S as SQLite
    participant O as OpenViking
    W->>O: 读取目标文件
    W->>S: 按任务和执行次数复核上传权，保存原文摘要或缺失状态
    alt 首次写入或已确认可以重试
        W->>O: 使用 expected_sha256 或 if_absent 提交
        O-->>W: 同步完成或返回索引任务编号
        W->>S: 保存写入回执
    else 已确认写入且摘要一致
        S-->>W: 恢复原任务编号或同步完成记录
    else 远端已变或写入结果存疑
        W->>S: 保留原记录并登记冲突
    end
    opt 已确认写入
        W->>O: 校验正文并等待索引完成
        W->>S: 同事务提交终态和事件
    end
```

首次打开数据库时按需创建 `ov_publications`。远端条件写成功后正文生效，索引成功后导入才完成。
Worker 退出时等待所属任务和存储线程，重启仅标记中断。用户重试才触发对账。
旧版缺少写入记录且已进入上传阶段时，现存远端文件按冲突处理。远端已删除时仅允许条件创建。
回归入口为 `crates/core/tests/openviking.rs`、`tests/openviking.test.ts` 和 `npm run test:ui`。
