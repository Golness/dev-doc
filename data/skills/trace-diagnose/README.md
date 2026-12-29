# Trace Diagnose

输入环境和 traceId，结合 ES 日志、相关源码和按需使用的 DMS 只读证据定位问题。问题现象可选，支持在同一环境按新线索多轮取证。

## 安装

将本目录通过团队安装工具安装到 Agent 的技能目录，或创建目录软链接。例如在 Windows PowerShell 中，替换占位路径后运行：

```powershell
New-Item -ItemType SymbolicLink -Path '<GLOBAL_SKILLS_DIR>/trace-diagnose' -Target '<REPO_DIR>/skills/trace-diagnose'
```

## 依赖

- Harness 可使用的 ES 只读检索工具；也可复用 `trace-insight` 的日志脚本，此方式需要 Python 3。
- 源码分析需要相关项目可读；通过 `AI_PROJECTS_DIR` 指定源码根目录。
- 仅在查库时需要安装 `alibabacloud-dms-skill`，以及该技能要求的 Aliyun CLI、Bash、jq 和已配置身份。登录与凭据管理遵守 DMS 技能，不在本技能配置文件内存放阿里云密钥。

## 配置

由 Harness 解析并应用以下约定，无需安装配置加载器或常驻执行脚本。Skill 使用的配置环境变量均以 `AI_` 开头。

### 配置读取规则

1. 以调用方**当前工作目录**为项目配置根目录；读取该目录的 `.env`，不因技能软链接位置而改读技能目录或自动搜其他项目的 `.env`。
2. 对每个变量，`.env` 中存在该键则使用其值，缺失该键才读取同名系统环境变量；两处都缺失时使用下表默认来源。显式空值不作为缺失项，必需连接信息为空时停止相关查询。
3. 环境专属键优先于共享键：先按上述规则解析环境专属键，缺失才解析共享键。ES 用户名和密码必须来自同一已选前缀，不能混用不同环境的凭据。
4. 相对路径以当前工作目录解析；只读所需键，不向终端打印整份 `.env`、环境变量或认证头。支持普通 `KEY=value`、注释和包裹值的单/双引号；不把 `.env` 作为 shell 脚本执行，不求值命令或变量替换。
5. 配置读取不等于目标核验。实际访问前检查环境、地址/索引、库 ID 和区域是否一致；冲突时停止相关查询，不能用配置绕过只读或生产禁主库约束。

### 配置项

`<ENV>` 为 `DEV`、`TEST`、`PRE`、`PROD` 之一，只读取当前任务环境对应的键。

| 变量 | 用途 | 缺失时 |
| --- | --- | --- |
| `AI_<ENV>_ES_URL` | 当前环境 ES 地址，无用户名或密码的 URL | 停止查询并报告缺口 |
| `AI_<ENV>_ES_INDEX` | 当前环境日志索引或模式 | 使用同一 ES 默认映射 |
| `AI_<ENV>_ES_USERNAME` / `AI_<ENV>_ES_PASSWORD` | 环境专属 ES 凭据，成对配置 | 非生产可使用下行共享前缀；生产缺失则停止需认证的查询 |
| `AI_NONPROD_ES_USERNAME` / `AI_NONPROD_ES_PASSWORD` | dev/test/pre 共享认证配置 | 无凭据时停止需认证的查询 |
| `AI_<ENV>_DMS_REGION` | 当前环境 DMS 区域 | 使用数据库映射中已确认的区域；无配置或可靠依据时澄清 |
| `AI_PROJECTS_DIR` | 相关源码项目所在根目录 | 使用当前工作区可核验的相关源码；不可得时注明缺口 |
| `AI_TRACE_DIAGNOSE_OUTPUT_DIR` | `.md` 报告及必要脱敏证据的输出目录，用户显式指定路径优先 | 对应业务项目根目录下 `docs/{date}/{issue}/`，详见 [输出位置](references/investigation.md#输出位置) |

按已核实的环境映射选择只读库。生产主库禁止使用。没有可验证的部署映射时停止查库并报告缺口，不猜测库名、区域或编号。

### `.env` 示例

只填写本项目需要的配置。以下值均为占位符，使用前替换；实际 `.env` 不提交仓库。密码、Token、带认证信息的连接串不得写入代码、文档、命令示例或日志。

```dotenv
AI_PROD_ES_URL=<ES_URL>
AI_PROD_ES_INDEX=<PROD_LOG_INDEX>
AI_PROD_ES_USERNAME=<SECRET_VALUE>
AI_PROD_ES_PASSWORD=<SECRET_VALUE>
AI_PROD_DMS_REGION=<DMS_REGION>
AI_PROJECTS_DIR=<PROJECTS_DIR>
AI_TRACE_DIAGNOSE_OUTPUT_DIR=<REPORT_DIR>
```

### 工具适配

Harness 将解析后的有效配置传给当前检索工具或任务临时适配代码，不仅是读取后记录。复用 `trace-insight` 的旧脚本时，先核对其加载行为：旧脚本可能让系统环境覆盖 `.env`，且 ES 地址/索引来自代码常量，不能假定它支持本页所有变量。使用子进程时将选定配置限定到该子进程；复用模块时显式传入选定地址、索引和凭据。不能把敏感值放到命令行，也不永久更改系统环境或安装脚本。

## 使用与输出

```text
使用 $trace-diagnose，排查生产环境 traceId：<TRACE_ID>
```

回复给出结论、简要解释及报告链接。详细报告为 `.md` 文件，内容围绕问题原因、证据和建议；必要时使用 Mermaid 绘图。工具重试和技能执行流水不进入问题报告。所有环境仅允许只读查询，生产只访问指定读库。

## 流程验证

[SKILL.md](SKILL.md#阶段完成条件) 定义每个阶段需要的证据和失败处理，Harness 在继续前核对这些条件；查询工具、条件和轮次保持自主选择。[场景验收](evals/scenarios.md) 用于维护时检查实际调用及报告行为，不能仅靠 Markdown 校验或自我声明认定流程已通过。

本技能没有安装运行时拦截器。数据库只读权限、主库访问限制和环境隔离需由实际账号及工具权限落实；文本中的阶段要求用于指导 Harness，不宣称强制状态机或全场景保证。
