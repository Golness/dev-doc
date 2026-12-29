# 部署与运行配置

连接信息由已确认部署提供，不从项目名称推断。读取和同步使用同一部署，MCP 的服务与身份须与部署配置一致。规范范围按项目实际语言、技术栈和任务内容匹配，见 [读取与应用](apply.md)。

## 配置来源

1. 命令行 `--config <文件>` 选择配置文件；未提供时使用 `AI_DEVELOPMENT_STANDARDS_CONFIG`。
2. 环境变量优先取使用方当前工作目录 `.env`，缺失项再从系统环境取。只读取本 Skill 使用的两个 `AI_` 变量，空值覆盖系统值；不修改进程环境。
3. 参数值优先级为显式命令行 > 已选择 JSON 配置 > `scripts/settings.py` 默认值。repo、account、user 没有默认值，必须提供；不自动搜索其他部署文件。

从 [配置示例](../assets/config.example.json) 复制到使用方的 `config.local.json` 或用户私有目录，替换占位值；不要写进已安装 Skill。JSON 内相对 repo、record 路径相对于配置文件；命令行路径及环境变量中的配置文件路径相对于调用时工作目录。

| JSON 字段 | 命令行 | 默认值 |
| --- | --- | --- |
| repo | --repo | 必填 |
| url | --url | http://localhost:1933 |
| account | --account | 必填 |
| user | --user | 必填 |
| record | --record | 用户目录下按服务及身份隔离的 current.json |
| request_timeout | --request-timeout | 50 秒 |
| task_timeout | --task-timeout | 900 秒 |
| poll_interval | --poll-interval | 2 秒 |
| read_workers | --read-workers | 4 |

时间参数为正有限数，数量参数为正整数。配置拒绝未知字段，不允许以配置取消身份校验、同步锁、传输核对或删除授权。

## 环境变量与认证

```dotenv
AI_DEVELOPMENT_STANDARDS_CONFIG=./config.local.json
AI_OPENVIKING_API_KEY=<SECRET_VALUE>
```

`.env` 支持 KEY=value、export 前缀、单/双引号及尾部注释；值按字面读取，不展开变量、不执行命令，不支持多行或转义。未知变量忽略。认证只来自 `AI_OPENVIKING_API_KEY`，不放入 JSON、URL、命令行或日志。

运行参数默认值集中在 `scripts/settings.py`。固定资源 URI、登记文件名和导出清单集中在 `scripts/protocol.py`，属于读写协议，不开放为任意部署目标；说明见 [资源协议](resource-protocol.md) 和 [内容格式](sync-tool.md)。
