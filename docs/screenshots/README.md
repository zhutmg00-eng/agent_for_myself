# 界面证据（AgentFusion）

0.3.0 演示界面由实际运行的工作台截取，包括[发起任务和项目历史](workbench-v030.png)、[任务详情及交付物](task-v030.png)。

[`workspace-v020.jpg`](workspace-v020.jpg) 展示 0.2.0 工作台的实际运行画面。三个演示群聊来自隔离的试用项目。

## 历史截图

| 文件 | 内容 |
|---|---|
| `01_packaged_window.png` | 打包产物 `AgentFusion.exe` 真机窗口（1320×860，冒烟脚本自动截图） |
| `02_group_chat.png` | 群聊主视图：成员 chips（👑群主/工程师/文件管家/审查员）、共享上下文、消息流 |
| `03_cards_fileid_subgroup.png` | 三张关键卡片：任务分派 / 群文件（`#file_id` + 路径可变提示）/ 小群结论 |
| `04_settings_engine.png` | 设置 → 通用 → 引擎区：pi 1.3.0、网关状态、数据目录、模型目录（来自 `/api/models`） |
| `05_group_info_permissions.png` | 群信息面板：上下文策略（共享全文/仅摘要/各自独立）、成员权限与发言开关 |
| `06_chief_chat.png` | 单聊 Chief（总控）真实对话 |

这些截图来自真实运行（真实 pi 内核 + 真实 Magpie 网关 + 真实 SQLite 落库），不是静态稿。
