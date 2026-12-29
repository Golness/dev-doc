# 本地子代理适配器

[scope.ts](scope.ts) 负责 DSH 的 `spawn` 子会话接入。它核验子 Agent 身份，安装任务工具和 DSH 守卫，注入已准备的 Skill，监听交付、进度和用量事件，在停用时注销监听并等待工具退出。

工具定义、资源读取、Skill 解析、模型目录、Prompt、父会话和生命周期由[通用执行组件](../execution/README.md)维护。外部委托的接入约定见[委托说明](../delegation/README.md)。
