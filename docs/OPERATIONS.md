# 操作与部署手册

## 工作台使用流程

1. **选择项目。** 在左侧当前项目处选择已有目录，或新建一个绑定。未指定项目时使用当前工作区。各任务保有自己的会话，绑定同一目录的任务共享该目录。
2. **发起任务。** 协作执行适合混合任务。文档交付会安排文案、文件管家和审查员。资料审阅适合用项目或附件材料产出审阅报告。深度调研由侦察员梳理证据、审查员核对、文件管家交付报告；有授权的只读工具时可查公开来源，否则明确限定为附件或项目材料。附加资料用于读取和引用，并在详情的输入资料区单独显示。
3. **跟踪任务。** 工作台按当前项目列出任务，支持搜索和按执行、验收状态筛选。任务页的执行进度显示本轮分派及回复。如果需要中止，点击输入框旁的停止按钮并等待回合结束。在原任务输入框补充要求可以继续。
4. **处理审批。** 工作台展示全局待审批数量。进审批面板查看工具、输入、来源、决策范围和历史记录。新配置采用 `smart`，已有显式策略随数据库保留。回合到达执行时限时，仍在等待人工审批的成员可以继续等待，额外时间最多十分钟。
5. **验收结果。** 在任务页打开交付物，预览文本与 Markdown，或下载原文件。核对无误后点击**标记已验收**。服务重启时，未结束的任务标记为中断，已保存的消息、资料和交付物可继续查看。

需要手动选择角色和上下文策略时，可以在侧栏展开**协作群聊**并创建群聊。原有群聊、Chief 和智能体私聊也可独立使用。

浏览器和桌面模式支持 `Ctrl+K` 搜索、`Ctrl+N` 发起任务、`Ctrl+Enter` 提交任务、`Ctrl+B` 折叠或展开导航、`Ctrl+,` 打开设置。窄屏通过标题栏菜单打开导航。

## 安装、启动与升级

### Windows x64 安装版

1. 退出正在运行的 AgentFusion，双击 `AgentFusion-<版本>-win-x64-setup.exe`。安装包未作代码签名，转发时附上同目录的 `.sha256`；收件人可用 `Get-FileHash -Algorithm SHA256 .\AgentFusion-<版本>-win-x64-setup.exe` 核对来自可信渠道的摘要。
2. 选择程序安装目录和独立的**非 C 盘**数据目录。只有 C 盘的电脑需要先连接可写的非 C 盘。已有便携应用可将安装程序指向原有数据根，不必迁移资料。
3. 安装完成后从开始菜单打开 AgentFusion。程序运行时已随附，不必安装 Node.js。API 密钥不随安装包分发；生成回复前按下文配置自己的模型服务。用户任务、会话和授权不会随安装包分发。
4. 可在 Windows「已安装的应用」卸载。卸载只移除安装程序管理的应用文件和快捷方式，保留单独的数据目录。升级前备份数据并退出应用。

临时覆盖已安装实例的数据路径可用 `FUSION_DATA_ROOT`，其优先于安装记录。选错数据路径时不要把程序复制进数据目录；重装时选择正确数据根。

### 浏览器和桌面操控

从设置的自动化操控引擎面板检查驱动状态。Browser Use 在 Windows 优先使用已安装的 Edge，其次是 Chrome；随新版程序打包的 Playwright 无需全局安装 npm 或 CLI。Computer Use 需要已登录、未锁定的 Windows 桌面。二者默认关闭，需对使用它的智能体单独授权；桌面点击和输入仍受审批模式与急停控制。日常测试应使用自建测试页和空窗口。

### 软件更新

在 **设置 → 通用 → 软件更新** 查看当前版本、上次检查结果或手动检查。工作台打开时及运行期间定期检查 GitHub Releases，可关闭自动检查；关闭应用后不会在后台检查。提醒只针对 GitHub 标为 Latest 且已备齐 Windows 安装包和校验文件的公开正式发布，不包括草稿或预发布。点击通知只打开 GitHub 发布页；升级前请退出应用。首次从 0.3.4 升级需手动下载安装一次。

### 从源码启动

| 项目 | 取值 |
| --- | --- |
| Node.js | 源码运行需 ≥ 22.19，CI 同时运行 22 和 24；安装版用户不需要另装 |
| 监听地址 | 默认 `127.0.0.1`，也接受 `localhost` 或 `::1` |
| 端口 | 默认 8720，被占用时向后尝试，终端会打印实际端口 |
| Windows 数据根 | 默认 `D:\AgentFusion`，可指定任意非 C 盘目录 |
| 其他系统的 CLI 数据根 | 默认 `~/.agent-fusion`，以实际启动输出为准 |
| 模型服务 | 在**设置 → 通用**选择官方 API 预设或自定义兼容端点 |

```powershell
npm ci
npm start -- --data-root D:\AgentFusion --port 8720
```

稳定使用时请记录实际数据根。升级前退出旧应用，备份整个数据根，再启动新版本并检查项目、房间列表和审批模式。源码升级后重新执行 `npm ci`。便携目录可与旧版并排存放，使用独立数据根时可同时试用。

### 连接模型

在**设置 → 通用**选择供应商预设，填入该服务签发且有模型权限的 API 密钥。使用服务商给出的其他地区或产品地址时，请选自定义兼容 API。百炼新工作空间可按官方文档将专属域名填入自定义。Ollama 和 LM Studio 需要启动本地服务器并准备模型；仅当本地服务器启用认证时才需要密钥。网页聊天登录凭据或网页订阅不能代替 API 密钥；调用额度、权限和收费以供应商为准。

| 选项 | 默认 API 基础地址 | 官方说明 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | [OpenAI API 认证](https://platform.openai.com/docs/api-reference/authentication) |
| DeepSeek | `https://api.deepseek.com/v1` | [DeepSeek API 快速开始](https://api-docs.deepseek.com/) |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | [智谱 AI 快速开始](https://docs.bigmodel.cn/cn/guide/start/quick-start) |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | [Gemini 的 OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai) |
| OpenCode Models | `https://opencode.ai/inference/openai/v1` | [OpenCode Inference API](https://opencode.ai/docs/console/api/inference) |
| OpenCode Go | `https://opencode.ai/inference/go/openai/v1` | [OpenCode Go](https://opencode.ai/docs/console/go) |
| OpenRouter | `https://openrouter.ai/api/v1` | [OpenRouter API](https://openrouter.ai/docs/api/reference/overview) |
| Groq | `https://api.groq.com/openai/v1` | [Groq OpenAI 兼容接口](https://console.groq.com/docs/openai) |
| Mistral | `https://api.mistral.ai/v1` | [Mistral 模型目录](https://docs.mistral.ai/api/endpoint/models) |
| Kimi（Moonshot） | `https://api.moonshot.cn/v1` | [Kimi Chat API](https://platform.moonshot.cn/docs/api/chat) |
| 通义千问（阿里云百炼） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | [百炼 OpenAI 兼容接口](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope.md) |
| 硅基流动 | `https://api.siliconflow.cn/v1` | [硅基流动模型列表](https://docs.siliconflow.cn/cn/api-reference/models/list-models) |
| xAI（Grok） | `https://api.x.ai/v1` | [xAI API](https://docs.x.ai/docs/api-reference) |
| Z.ai（国际 GLM） | `https://api.z.ai/api/paas/v4` | [Z.ai Chat Completions](https://docs.z.ai/api-reference/llm/chat-completion) |
| Ollama（本地） | `http://127.0.0.1:11434/v1` | [Ollama OpenAI 兼容接口](https://docs.ollama.com/api/openai-compatibility) |
| LM Studio（本地） | `http://127.0.0.1:1234/v1` | [LM Studio OpenAI 兼容接口](https://lmstudio.ai/docs/developer/openai-compat) |
| 自定义兼容 API | 按服务文档填写 | 需要支持 OpenAI 形态的 `POST <基础地址>/chat/completions`；不要把完整调用路径填入基础地址 |

AgentFusion 一次使用一个端点，不会在供应商之间自动切换。设置页优先读取供应商的模型目录；通常是 `GET <基础地址>/models`，OpenCode 和 Gemini 等使用各自的目录路径。部分服务返回公开目录，不表示当前账户可以调用所有列出的模型。若取不到目录或没有目标模型，可手动输入准确的模型 ID 并点击「测试推理」。

OpenCode 预设接入的是 [OpenCode Console 的推理 API](https://opencode.ai/docs/console/api/inference)，不是 OpenCode CLI，也不读取 CLI 登录凭据。OpenCode 列表只展示工作台支持协议的模型，不等于全部商品目录。Anthropic Claude 可从 OpenRouter 或提供 Claude 的其他兼容服务接入；不要将 Anthropic 原生 Messages 地址填入自定义 Chat Completions 选项。

**列表读取成功不等于实测生成成功。** 首次接入请验证该模型能正常生成；使用多智能体任务时，再检查其流式响应和函数工具调用是否符合任务要求。各供应商和模型的能力不完全相同。

### Windows 便携版

在非 C 盘的源码目录安装依赖。准备 Windows x64 Electron 分发目录，将路径指向包含 `electron.exe` 和 `resources` 的那一级。

```powershell
$env:FUSION_ELECTRON_DIST = 'D:\Tools\electron-win32-x64'
npm run build
npm run smoke -- --isolated --data-root D:\AgentFusion-smoke
```

交付时保留整个 `dist\AgentFusion-win64` 目录并双击 `AgentFusion.exe`。需要在同一 Electron 版本上只更新应用文件时，可运行 `npm run build -- --app-only`。

### 维护者：构建安装版

将 `AF_MAKENSIS` 设为可信的 NSIS 3.11 `makensis.exe` 绝对路径后运行 `npm run build:installer`。安装构建会校验便携包版本，产物是 `dist\AgentFusion-<版本>-win-x64-setup.exe` 与相应的 SHA-256 校验文件。先完成安装、启动、退出、升级／卸载保留数据及模型链路验收，再考虑公开分发。只分发安装程序和校验文件，勿附加本机工作区、模型服务配置或凭据。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `FUSION_DATA_ROOT` | 应用数据根。CLI 参数 `--data-root` 优先 |
| `FUSION_HOST` / `FUSION_PORT` | 监听地址和默认端口。CLI 参数优先 |
| `FUSION_GATEWAY` | 初始模型 API 基础地址，保留原环境变量名。也可在设置中保存 |
| `FUSION_MODEL` | 启动时的预设模型 |
| `FUSION_ELECTRON_DIST` | 桌面开发和打包所用的 Electron 目录 |
| `FUSION_TEST_ROOT` | 测试数据的父目录。Windows 上须位于非 C 盘 |
| `FUSION_VERBOSE` | 设为 `1` 开启详细日志 |

## 数据、备份与恢复

- `data/fusion.db` 保存房间、成员、项目绑定、消息索引、审批、事件和用量。运行时 SQLite 可能同时使用 WAL 文件。
- `rooms/`、`workspace/` 和 `sessions/` 含产出、Agent 工作文件和会话。绑定的外部项目需要各自备份。
- `.fusion/`、`agents/`、`mcp.json` 和 `plugins/` 可能包含配置、授权信息、技能和本地扩展。备份需要相应的访问权限。
- 退出应用后复制整个数据根。恢复时将备份复制到独立目录，指定 `--data-root` 启动并核对房间、文件、项目路径和审批策略。

## 故障排查

| 现象 | 排查方式 |
| --- | --- |
| 页面打不开 | 检查终端打印的实际端口和数据根。Windows 上数据根必须在非 C 盘 |
| 模型列表未加载 | 在设置中确认 API 基础地址和密钥；服务可能不支持列表，仍可手动填模型 ID |
| 能列出模型但无法生成 | 检查选定模型的调用权限、额度和 ID，确认端点提供兼容的 Chat Completions 接口。自定义本地网关还需确认其进程已启动 |
| 群聊长时间执行 | 先查全局审批队列，再看群内工具事件和 `logs/app.log` |
| 桌面包启动失败 | 用隔离数据目录执行 `npm run smoke -- --isolated`，查看诊断输出 |
| 安装结果与 CI 不一致 | 使用仓库的 `package-lock.json` 运行 `npm ci`，确认 Node 版本 |
