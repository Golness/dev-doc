<h1 align="center"><img src="dev-doc-logo.svg" width="40" alt=""> DevDoc</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 的需求工作台<br>
按 Git 分支找到需求，从编码任务回查需求原文、技术方案和源码。
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#写第一份需求">快速上手</a> ·
  <a href="#交付到本地分支">分支交付</a> ·
  <a href="GUIDE.md">使用指南</a> ·
  <a href="CONTRIBUTING.md">参与开发</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/solution-dark.png">
  <img src=".github/readme/solution-light.png" alt="图书标签的技术方案审阅页。顶部是六个需求阶段，左侧可查大纲和规范，右侧可编辑方案并查看生成依据。" width="100%">
</picture>

<p align="center"><sub>图书标签示例 · 界面使用模拟数据 · <a href="https://github.com/Golness/dev-doc/tree/main#readme">在源码仓库查看图文版</a></sub></p>

## 安装

| 宿主 | 客户端 | 平台 |
| --- | --- | --- |
| [DSH 0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc) | Web | Windows x64 |

用 `dsh --version` 核对版本。安装包已包含 Rust Worker。

```powershell
dsh plugin --profile web add "github:Golness/dev-doc#release"
```

也可以在 **插件 → 添加插件** 输入 `github:Golness/dev-doc#release` 或[本地安装包](GUIDE.md#从源码构建)的绝对路径。

启用 `@local/dev-doc` 后，以 DSH 配置所有者身份打开侧栏 **DevDoc**，选择已有提交的 Git 仓库根目录。

## 写第一份需求

**只写 Markdown 无需配置模型、云效或 OpenViking。** 已有需求分支和目录时，选中对应的聊天会话，点 **定位** 即可打开。

| 新建 → 本地需求 | 新建 → Bug 修复 → 从 Trace ID 诊断 |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/create-dark.png"><img src=".github/readme/create-light.png" alt="创建图书标签需求，预览文档目录和即将切换的 feature 分支" width="100%"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/trace-dark.png"><img src=".github/readme/trace-light.png" alt="填写 Trace ID，选择 TEST 日志环境，核对只读调查授权和修复分支" width="100%"></picture> |
| 填写开发者、日期和简述。选 **新建并切换分支**，核对预览后点 **创建目录 → 确认创建**。 | 先[配置诊断技能和日志权限](GUIDE.md#从-trace-id-创建修复需求)，再选环境并授权调查。证据不足时只保存报告。 |

以本地需求「图书标签」为例，点 **写作**，输入「每本书可以添加标签」。展开 **保存并解析规范** 右侧的菜单，选 **保存**。默认路径如下。

```text
docs/alice/2026-12-14-图书标签/图书标签-需求文档.md
```

已有[云效工作项](GUIDE.md#接入云效)？在 **新建 → 云效需求** 按编号拉取。更新前请备份本地修改，云效版本会覆盖已保存的正文。

## 把需求写成验收条件

一本书能选几个标签？清空后能否保存？在[配置模型](GUIDE.md#模型和执行后端)后，把这些问题填入 **优化要点**，点 **优化**。模型会读取当前草稿，包括未保存的修改。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/diff-dark.png">
  <img src=".github/readme/diff-light.png" alt="差异审阅。第一条建议明确可多选或留空，已采用。第二条建议按选择顺序显示标签，等待确认。" width="100%">
</picture>

逐项选 **采用此项** 或 **保留原文**。**完成审阅** 只更新草稿，点 **保存** 才写入文件。

## 把技术方案拆成编码任务

[接入项目规范](GUIDE.md#接入项目规范)后，在 **适用规范** 解析并复核清单。手写或[生成技术方案](GUIDE.md#生成方案并拆分任务)，保存后进入 **编码任务**，点 **拆分编码任务**。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/tasks-dark.png">
  <img src=".github/readme/tasks-light.png" alt="任务 T01 记录图书标签，T02 在详情页展示标签。右侧列出验收条件、前后依赖、原文、方案章节和 BookForm.java 行号。" width="100%">
</picture>

先看 **T01** 是否允许清空标签，再看 **T02** 能否按原顺序展示。核对需求覆盖和任务依赖后，点 **确认清单**。[分批编码](GUIDE.md#分批编码和评审)前，确认允许修改的文件和执行后端。

## 交付到本地分支

生成的代码先留在本机，工作树和暂存区保持原状。每版候选经过五轮只读评审，返修后从第一轮重新评审。

```mermaid
flowchart LR
    A[预检交付] --> B[生成候选提交]
    B --> C["在独立工作树<br/>运行项目测试"]
    C --> D{确认交付到本地}
    D -->|普通需求| E["快进当前分支<br/>feature/…<br/>更新工作树"]
    D -->|Trace 修复| F["新建修复分支<br/>hotfix/…<br/>工作树不变"]
```

即使开启 **自动推进**，也需要你[核对差异、运行项目测试](GUIDE.md#验证并交付本地分支)，再点 **确认交付到本地**。**DevDoc 不会推送到远端。**

---

[使用指南](GUIDE.md) · [设置与数据](GUIDE.md#设置与数据) · [常见问题](GUIDE.md#常见问题) · [源码仓库](https://github.com/Golness/dev-doc) · [报告问题](https://github.com/Golness/dev-doc/issues) · [MIT](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
