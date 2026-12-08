# AgentFusion

![CI](https://github.com/zhutmg00-eng/agent_for_myself/actions/workflows/ci.yml/badge.svg)

面向本地项目的多智能体工作台。把任务交给 Chief 或协作群，在同一处跟踪执行进展、查阅群文件，并处理需要人工确认的工具调用。可以在浏览器中运行，也可以构建 Windows 便携版。

![AgentFusion 工作台](docs/screenshots/workspace-v020.jpg)

## 开始使用

1. 安装 Node.js 22.19 或更新版本。Windows 上准备一个非 C 盘的数据目录，默认使用 `D:\AgentFusion`。
2. 在仓库目录运行 `npm ci` 和 `npm start`，打开终端打印的本机地址。默认是 [http://127.0.0.1:8720](http://127.0.0.1:8720)。
3. 工作台可在网关离线时打开。需要生成回复时，在**设置 → 通用**填写可用的模型网关并选择模型。预设网关地址为 `http://127.0.0.1:3425/v1`。
4. 在侧栏绑定本地项目，点击**新建群聊**选择成员和上下文策略。发布任务后可在群聊查看进度、工具记录、文件和证据。待裁决的工具请求会出现在**工作台 → 审批队列**。

| 入口 | 用途 |
| --- | --- |
| 工作台 | 查看当前项目的最近群聊和实时回合、处理全局审批、检查运行环境 |
| Chief | 从一个目标开始，让 Chief 规划并分派任务 |
| 群聊 | 按角色协作，按需建立小群，用 `file_id` 引用交付物 |
| 私聊 | 与指定智能体讨论，查看历史或为私聊切换项目 |
| 设置 | 配置模型、成员、审批和可用扩展，检查性能、用量和上下文 |

在 Windows 上可使用下列命令启动独立工作区。浏览器和桌面版可使用相同的数据结构，建议为并行试用分别指定目录。

```powershell
npm ci
npm start -- --data-root D:\AgentFusion-dev
```

## 验证与打包

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行离线回归测试 |
| `npm run test:live` | 显式调用本机 Magpie 网关，验证 DeepSeek 模型链路 |
| `npm run desktop -- --data-root D:\AgentFusion-dev` | 启动 Electron 开发版 |
| `npm run build` | 构建 Windows x64 便携版，入口为 `dist\AgentFusion-win64\AgentFusion.exe` |
| `npm run smoke -- --isolated` | 用独立数据目录验证已打包应用的启动、退出和 C 盘隔离 |

桌面命令需要可用的 Electron 运行目录。可通过 `FUSION_ELECTRON_DIST` 指定包含 `electron.exe` 和 `resources` 的目录。完整步骤、环境变量、备份及故障排查见[操作与部署手册](docs/OPERATIONS.md)。

## 访问边界

AgentFusion 以**单用户、本机安装**为部署边界。HTTP 服务只绑定回环地址，浏览器 API 使用同源访问。尚未实现组织账户、SSO、跨用户访问控制和远程租户隔离。在可访问项目目录的专用系统账户下运行，模型数据流向由配置的网关决定。启用 MCP 或插件前应确认其来源、可访问目录及凭据范围。详见[安全说明](SECURITY.md)。

## 项目文档

- [操作与部署手册](docs/OPERATIONS.md)
- [HTTP 与事件接口](docs/API.md)
- [架构、开发和历史设计索引](docs/INDEX.md)
- [测试说明](tests/README.md)
- [MIT 许可证](LICENSE)
