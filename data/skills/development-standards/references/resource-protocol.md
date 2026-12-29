# 资源协议与读取

## 资源协议与连接

- 当前规范根：viking://resources/development-standards/current
- 同步状态：viking://resources/development-standards/sync-state.json
- 完整映射：从状态的 source_map_uri 读取。
- 规则登记摘要：registry_sha256；登记信息变化也会更新映射摘要，用于刷新派生索引。
- 服务、身份与本地仓库来自已确认部署，参数来源见 [配置](configuration.md)。MCP 连接须与该部署一致，不自动改写 MCP 配置，不读取或输出凭证。

这些 URI 是本套 Skill 的同步约定，不是 OpenViking 内建协议。历史目录和记忆命中不自动成为当前规则。

## 项目索引与原文

只使用同一批次的就绪状态、映射和正文。先检查 `status=ready`、规范根和映射地址，核对映射与状态的 `registry_sha256`。按 `source_map_sha256` 刷新映射，校验字节摘要时需要原始内容。摘要变化时重新加载受影响条款，不能沿用旧批次的适用判断。

- 映射内的 `project_index.schema` 必须为整数 2。根据[项目识别](apply.md)精确选择 `project_index.projects[标识]`。只读取目标记录，未授权的其他项目不能作为当前检索范围。
- `scopes` 是已展开的逻辑目录，应包含 `projects/<标识>` 及采用的公共目录。通过 `verification.uri_map` 读取各目录的 REQUIRED.md。不能用项目标识直接拼接远端 URI。拒绝越界、缺失映射、其他项目目录和不合法的路径。
- `required` 列出必读。每个阶段的 `eligible` 包含该阶段全部非必读有效编号，`scenes` 是 `{when,ids}` 数组。按 `readAlso` 联读，循环只读一次。按 `verification.rule_uri_map` 读取专题原文。
- 条目目录为 viking://resources/development-standards/items。用 `verification.items[编号]` 中的 uri 和 sha256 校验条目内容，按项目 scopes 确认归属。只向对应条目父目录发起检索。命中 URI 必须唯一映射到本批有效编号，条目与专题冲突即停止。
- 索引缺失、未登记、格式不符、资源冲突或读取失败要分别说明。禁止用旧索引、其他项目或上一批结果替代。
- 不能用业务 AGENTS.md 中的目录、路径或散落的规则编号替代项目索引。没有项目记录不表示没有适用规范，关键依据缺失时说明未验证项。

## MCP 调用与映射

日常读取使用当前环境实际提供的 MCP read、find、list/tree 工具，无需本机同步记录；工具命名可能带 mcp__openviking_memory 前缀。viking:// 是虚拟 URI，不传给文件系统读取工具。

1. read 同步状态，取得 status、target_uri、content_sha256、source_map_sha256 和 source_map_uri。
2. 首次定位或映射摘要变化时 read source-map；已确认未变的映射可复用。files 登记本地逻辑路径对应的源文件摘要；verification.uri_map 将逻辑路径映射为正文 URI 列表；verification.rule_uri_map 将规则编号映射为对应源文件的正文 URI 列表；读取列表中全部分块。值为单个 URI 时按单元素列表处理。若工具分页或截断，读完剩余部分。
3. 所有专题原文 URI 必须落在 target_uri 下，适用范围按逻辑路径核对。原文可能拆为多个正文块，读取映射中全部所需块；规则可以跨块，按映射读取完整源文件后定位适用条款。
4. 相对链接先对逻辑源文件路径解析，再查映射；不要直接在解析后的 URI 上拼接 ../。来源快照和外部参考不自动作为当前规则载入。
5. 语义检索使用 find 的 target_uri 限定到已核验的条目目录，使用 level 2。单次窗口 24，仅影响语义召回。去重取并集；排除摘要、概览和无关命中后再读取完整正文。某范围无命中时改查目录/映射，不推断规则不存在。
6. 有并发更新迹象或需确保同批次读取时，核对读取前后 ready 且状态摘要一致。若需要独立完整性核验，使用内容读取的原始文本而非渲染结果；服务可能改写链接及换行，源文件 SHA 不能直接当作解析块的字节 SHA。

不要将未找到 URI、无工具、网络失败或权限错误解释为“不存在规范”。不要自行进入更新流程、重导资源或覆盖远端内容来修复读取失败。

## 本地回退

线上 unavailable、failed 或 updating 时先说明状态。可使用配置或项目说明中已有的本地规范仓库：读取适用范围的 REQUIRED 和全部必读原文，按本地相对链接定位专题。

本地文档是当前编辑来源，可能存在尚未同步的修改，因此明确标注“采用本地正文，未确认线上一致”，不声称 OpenViking 已同步。需要核实时比较本地文件摘要与成功同步记录；不能仅检查文件名或修改时间。

本地索引规则元数据以 rules-index.json 为准。线上条款失效状态可从对应正文和规则目录核对；发现状态不明或冲突则核实，不静默继承旧状态。规则的 active/superseded/retired 及替代关系见规范治理文档。

## 诊断边界

读取故障先通过当前 MCP read、find、list/tree 核对状态、映射和正文，或明确采用本地原文。
同步与索引诊断脚本位于本 Skill 的 scripts/openviking.py，正常读取不依赖脚本。需要修复资源时须进入用户授权的 [更新流程](update.md)。
