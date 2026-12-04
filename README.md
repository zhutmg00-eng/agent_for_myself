# AgentFusion

一个自用的多 Agent 群聊协作桌面应用原型，基于 `@earendil-works/pi-coding-agent` 与 Electron 打包。代码借助 AI 编程工具（Vibe Coding）辅助完成。

## 背景

同时用多个 AI 助手处理不同任务时，上下文和文件经常分散在不同窗口里。这个项目把多个角色放进同一个群聊工作台，方便集中派活和同步文件。

## 主要功能

- **群主分派与权限控制**：由群主角色拆分任务、指定成员发言，并控制成员之间的上下文共享策略（共享 / 摘要 / 隔离）。
- **群文件空间**：专门的文件管家角色管理房间文件，统一使用 `file_id` 引用；文件移动后自动向全房间发送通知。
- **角色分工**：内置 8 种角色预设，各自有独立标识与可用工具范围。
- **拉小群讨论**：成员可针对子任务拉临时小群讨论，结束后自动把结论写回父群。
- **安全与审批**：对高危操作做审批拦截和熔断记录；默认将数据与缓存放在 `D:\AgentFusion`，限制写入 C 盘。

## 界面预览

![群聊主界面](docs/screenshots/02_group_chat.png)

![群信息与权限设置](docs/screenshots/05_group_info_permissions.png)

## 快速运行

前提：本机需有可用的 OpenAI 兼容网关（默认 `http://127.0.0.1:3425/v1`）；数据目录默认 `D:\AgentFusion`（可通过 `FUSION_DATA_ROOT` 指定，不允许指向 C 盘）。

```powershell
# 安装依赖
npm install

# 浏览器开发模式（http://127.0.0.1:8720）
npm start

# 打包 Windows 便携版（输出至 dist\AgentFusion-win64\AgentFusion.exe）
node scripts/build_portable.mjs

# 运行离线单元测试（294 项，无需网关）
node --test
```

## 说明

- `src/`：服务、房间编排、文件管理、权限审批与记忆模块
- `web/`、`desktop/`：前端页面与 Electron 桌面壳
- `docs/`：设计说明与截图（开发交接记录已归档至 `docs/archive/`）
- `tests/`：单元测试与端到端群聊验收脚本
