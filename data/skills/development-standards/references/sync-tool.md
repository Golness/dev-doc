# 规范同步工具

scripts/openviking.py 负责导出差异、传输、任务等待、资源映射和派生索引。日常读取与检索使用 MCP，见 [资源读取](resource-protocol.md)。规范内容和适用判断由 Skill 结合规范原文处理。

| 命令 | 作用 |
| --- | --- |
| plan | 对照本机记录预览正文及规则登记变化，不连接服务 |
| sync | 导入变化文件、等待任务、增量核对传输、更新映射与索引 |
| status | 查看本机同步记录 |
| verify | 独立全量核对远端正文，更新本机映射 |
| index | 修复派生索引；--failed-only 恢复失败目录 |

调用方式见 [维护与同步](update.md)，连接与运行参数见 [配置](configuration.md)。

## 项目索引发布协议

包含项目入口或已登记项目的仓库，使用下列参数显式选择受信任的仓库校验脚本，避免仅凭项目环境配置执行另一个仓库中的程序。路径必须指向已确认内容仓库内的 `scripts/validate.py`。不要向不受信任的脚本传递执行权。

```text
python <Skill目录>/scripts/openviking.py plan --config <配置文件> --project-validator <规范仓库>/scripts/validate.py
python <Skill目录>/scripts/openviking.py sync --config <配置文件> --project-validator <规范仓库>/scripts/validate.py
python <Skill目录>/scripts/openviking.py verify --config <配置文件> --project-validator <规范仓库>/scripts/validate.py
```

只有内容仓库已支持 `validate.py --export-items <新目录>` 才能生成项目索引。工具在该仓库根目录调用校验脚本。约定成功时退出码为 0，stdout 只输出一个 UTF-8 JSON 对象，诊断写 stderr。失败返回非零并报告入口、编号或引用链。校验器负责校验所有已迁移入口并展开公共范围，公共编号归并去重。导出包同时包含 files、registry_sha256、items 和 project_index。后者示例如下。

```json
{
  "schema": 2,
  "projects": {
    "example": {
      "scopes": ["projects/example", "java"],
      "required": ["EXAMPLE-DEV-001"],
      "stages": {
        "coding": {"eligible":["EXAMPLE-DEV-002"],"scenes":[{"when":"刷新派生字段","ids":["EXAMPLE-DEV-002"]}]},
        "design":{"eligible":[],"scenes":[]},
        "review":{"eligible":["EXAMPLE-DEV-002"],"scenes":[]}
      },
      "readAlso": {}
    }
  }
}
```

| 命令 | 核对内容 |
| --- | --- |
| `plan` | 只比较本机记录，`project_changes` 逐项目显示范围及必读项增删、阶段和联读差异，scene_changes 列出新增、消失、关联编号变化与近似措辞。近似提示仅用于本地维护。item_changes 列出新增、变化和删除的检索条目。校验缺失或失败时停止 |
| `sync` | 写入前核对结构、范围和登记，发布前复查输入。结果放入 `source-map.json` 的 `project_index`，与映射一起计算摘要。只改索引也须更新发布记录 |
| `verify` | 读就绪状态与映射，核对摘要、同批登记、项目展开结果、远端文件及分块和编号映射。项目索引缺失或不一致时核验失败 |
| `status` | 显示本机最近状态、失败原因或待处理任务、项目数量、格式号和上次变更，不代表实时远端状态 |
| `index` | 只维护目录语义索引，不能代替项目索引发布 |

所有项目入口都要出现在校验结果中。缺少校验器、输出异常或遗漏项目时，停止发布并报告原因。仅含公共条款且没有项目登记时，使用同一格式的空项目表。发布完成后，分别报告实际发布、远端核验和当前会话原文重读结果。

## 导出与映射

从 rules-index.json 的 rules 列表取得 id、path、title、scope 等登记信息。导出登记的 Markdown 文件、其祖先目录内存在的 REQUIRED.md，以及存在的 README.md、RULES.md、GOVERNANCE.md、CHANGELOG.md；文件名集中在 scripts/protocol.py。附加文档通过登记纳入发布，避免将业务数据和其他邻近文件一起上传。

按源文件相对路径定位服务生成的正文分块，完整读取目录分页。每条规则映射到对应源文件的全部分块，允许标题和正文跨块；脚本不解析固定格式的规则标题，也不判断规则语义。目录索引只维护标题和正文链接，完整规则以原文为准。

专题按 current 保留导航。每个有效编号按 items/<所属范围>/<编号>.md 形成一条可精确回读的资源，包含前言和完整义务，略去召回元数据。导出目录由工具随调用清理。只提交变更的条目，采用 vectors_only。按资源原始字节和目录集合逐项验证，条目变更后按每个范围用规范标题实测检索。校验失败不发布 ready。映射内 verification.items 只存 URI 与摘要。

目录摘要由服务创建，工具只允许更新已存在的摘要。缺失数量记入 unavailable_summary_count，不影响独立条目原文和检索核对。

## 核对与恢复

sync 对变化文件及映射发生变化的文件核对传输正文，其余复用已核对的文件摘要和映射。首次同步或缺少核对记录时读取全部正文；需要检查未变文件的远端漂移时使用 verify。仅登记变化时更新规则映射和派生索引，复用未变正文。

索引任务终态和失败详情保存在 source_index.task。重试会显式重建失败目录的向量，即使摘要正文未变；逐目录保存剩余任务，已完成目录不重复提交。

脚本检查服务及身份、同步锁、后台任务错误和同步期间的源文件变化。远端删除使用 --prune，限定于已登记的资源子树。ready 表示传输、映射和索引已完成，内容诊断及检索质量检查按实际变化选择。

运行记录和锁位于 ~/.openviking/development-standards/<服务及身份摘要>/，依赖 Python 标准库和可用的 OpenViking 服务。
