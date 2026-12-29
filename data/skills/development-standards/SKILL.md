---
name: development-standards
description: 开发、修改、重构和测试时发现项目规范并对照实际变更复查，评审或查询时给出有效条款依据。按用户要求维护开发规范、发布到 OpenViking 并重读当前会话。
---

# 开发规范

以任务工作区根 AGENTS.md 的 `standards-project` 为唯一显式项目标识。只使用已核验的第二版项目索引获取范围。根据阶段汇合场景、条目语义检索和明确引用，读完必读与联读，按实际调用链判断。按需加载以下指引。普通开发、查询和评审只读规范库，不触发发布。新增或修订条款时主动维护场景、适用前提和排除条件，按维护指引检查数量与同义项。

| 任务 | 读取与执行 |
| --- | --- |
| 开发、修改、重构、测试 | [发现规范](references/apply.md)，[落实到修改对象](references/execution.md)，完成后[检查实际变更](references/review.md) |
| 纯评审 | [发现规范](references/apply.md)和[检查实际变更](references/review.md)，报告违规与证据，保持只读 |
| 查询条款 | [发现规范](references/apply.md)，回答编号、条件、例外和原文依据 |
| 新增、修订、废止规范 | [维护与同步](references/update.md)，按授权范围使用[发布工具](references/sync-tool.md) |
| 单独预览、发布、核验或恢复 | [发布工具](references/sync-tool.md)，只执行请求的阶段 |

首次读取、刷新和故障回退见[资源协议](references/resource-protocol.md)，涉及连接参数时查[配置](references/configuration.md)。脚本目录不改变任务所属项目。

从有效原文提取本次约束。定位实际改动后补查新能力，交付前核对实现。DevDoc 清单只提供补充线索，不能限制独立召回。区分已读条款、已验证行为和未验证项。小改动可合并步骤，默认不另起 Agent、不写任务清单文件。
