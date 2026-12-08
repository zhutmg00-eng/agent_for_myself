# AgentFusion

![CI](https://github.com/zhutmg00-eng/agent_for_myself/actions/workflows/ci.yml/badge.svg)

AgentFusion 是面向本地项目的多智能体桌面工作台。描述要做的事、附上参考资料，由不同角色分派、执行和复核。完成后可以在原任务内预览文件、下载交付物并记录验收结果。

![AgentFusion 任务工作台](docs/screenshots/workbench-v030.png)

## Windows 安装版

在 [GitHub Releases](https://github.com/zhutmg00-eng/agent_for_myself/releases) 的 Assets 下载 `AgentFusion-<版本>-win-x64-setup.exe` 后双击运行。安装包已包含桌面运行时，不必另装 Node.js。按引导选安装位置和**非 C 盘数据目录**，安装后从开始菜单打开 AgentFusion。已有便携版用户可选择原数据根来继续使用已有任务。安装前请先退出旧窗口；卸载不会删除数据目录。

在 **设置 → 通用 → 软件更新** 可以手动检查 GitHub 最新正式发布。自动检查可关闭；默认在工作台打开时以及运行期间定期检查。发现新版时只显示发布页入口，不会自动下载或安装。

只剩 C 盘的电脑需要先连接可写的本地非 C 盘（例如外接盘）。安装包不附带模型、API 密钥或第三方网关。公开试用版目前未作代码签名，可用同页的 `.sha256` 校验文件核对下载。

## 从源码运行

1. 安装 Node.js 22.19 或更新版本。Windows 上准备一个非 C 盘的数据目录，默认使用 `D:\AgentFusion`。
2. 在仓库目录运行 `npm ci` 和 `npm start`，打开终端打印的本机地址。默认是 [http://127.0.0.1:8720](http://127.0.0.1:8720)。
3. 工作台无需连接模型即可打开。要生成回复，请在**设置 → 通用**配置模型服务。
4. 选择项目，在**发起任务**中选择协作执行、文档交付、资料审阅或深度调研。填写目标后点击**开始执行**。可添加最多三份文本资料，每份不超过 100 KB。
5. 从任务详情查看分派、回应、审批和交付物。完成后可预览、下载、标记已验收，也可在原任务里补充要求。重新打开工作台时，可以按项目查找历史任务。

| 入口 | 用途 |
| --- | --- |
| 工作台 | 新建任务，按项目搜索或筛选历史任务 |
| 任务详情 | 查看执行进度，停止当前回合，预览和下载交付物，记录验收 |
| Chief | 从一个目标开始，让 Chief 规划并分派任务 |
| 群聊 | 按角色协作，按需建立小群，用 `file_id` 引用交付物 |
| 私聊 | 与指定智能体讨论，查看历史或为私聊切换项目 |
| 设置 | 配置模型、成员、审批和可用扩展，检查性能、用量和上下文 |

在 Windows 上可使用下列命令启动独立工作区。浏览器和桌面版可使用相同的数据结构，建议为并行试用分别指定目录。

```powershell
npm ci
npm start -- --data-root D:\AgentFusion-dev
```

## 连接模型

在**设置 → 通用**选择模型服务：支持 OpenAI、DeepSeek、智谱 GLM、Google Gemini 等官方 API，也有 OpenCode Models／Go、OpenRouter 等聚合服务，以及 Ollama、LM Studio 本地接口。线上服务填写对应 API 密钥；本地服务需先启动。未列出的服务可填兼容 OpenAI Chat Completions 的自定义地址。AgentFusion 一次使用一个 API 端点。

能读取服务的模型目录时，从中选择模型；服务不提供列表或目标模型未列出时，可手动填模型 ID。能列出模型只说明目录可读，首次接入建议再验证实际调用。网页聊天账号或订阅不能代替 API 密钥。详见[模型连接与排错](docs/OPERATIONS.md#连接模型)。

## 验证与打包

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行离线回归测试 |
| `npm run test:live` | 维护者的可选在线验收，需相应测试环境，可能产生费用 |
| `npm run desktop -- --data-root D:\AgentFusion-dev` | 启动 Electron 开发版 |
| `npm run build` | 构建 Windows x64 便携版，入口为 `dist\AgentFusion-win64\AgentFusion.exe` |
| `npm run build:installer` | 使用 NSIS 3.11 构建自包含安装程序（通过 `AF_MAKENSIS` 指向编译器） |
| `npm run smoke -- --isolated` | 用独立数据目录验证已打包应用的启动、退出和 C 盘隔离 |

桌面命令需要可用的 Electron 运行目录。可通过 `FUSION_ELECTRON_DIST` 指定包含 `electron.exe` 和 `resources` 的目录。完整步骤、环境变量、备份及故障排查见[操作与部署手册](docs/OPERATIONS.md)。

## 深度调研

在**工作台 → 发起任务 → 深度调研**输入目标、时间范围和证据要求，也可附上资料。侦察员内置改编自 [Google Gemini Deep Research](https://github.com/google-gemini/demolab/tree/main/skills/deep-research) 的流程，按问题分线梳理证据，依照实际来源和不确定性整理报告。没有可用的只读搜索工具时，只依据现有附件和获准文件，不假称已经联网。需要外部检索时，需另行配置并授权相应的只读工具。该技能不是 Google 的托管调研服务，不需要 Google 账号。

## 数据与审批

任务历史和群文件保存在本机数据根目录。智能审批会在需要确认的工具调用前暂停当前成员，任务页与工作台都可进入审批面板。模型收到的任务上下文会发送到设置中选定的模型服务。[安全说明](SECURITY.md)

## 项目文档

- [操作与部署手册](docs/OPERATIONS.md)
- [HTTP 与事件接口](docs/API.md)
- [架构、开发和历史设计索引](docs/INDEX.md)
- [测试说明](tests/README.md)与 [0.3.4 试用版验证范围](docs/verification/WORKBENCH_034.md)
- [MIT 许可证](LICENSE)
