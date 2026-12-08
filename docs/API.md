# 本机 HTTP 与事件接口

默认基址为 `http://127.0.0.1:8720`。端口以启动输出为准，浏览器 UI 从同一地址加载。原生客户端可直接对回环地址发送请求。JSON 写请求使用 `Content-Type: application/json`。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/update/status`（可加 `?refresh=1`） | 读取 GitHub 公开正式发布的版本状态，返回官方发布页；不下载安装包 |
| `GET` / `PUT /api/update/preferences` | 查询或保存本机自动提醒和已关闭提醒的版本 |
| `GET /api/health` | 服务版本、网关、内核、模块就绪状态 |
| `POST /api/workbench/tasks` | 用 `prompt`、`preset`、32 位十六进制 `request_id` 及可选 `project_id`、`inputs` 创建并执行任务；同一请求 ID 重试返回同一任务 |
| `POST /api/workbench/tasks/:id/accept` | 将待验收任务标记为已验收 |
| `GET /api/workbench/tasks/:id/artifacts/:fileId/download` | 下载任务文件空间中与 `file_id` 对应的原始文件 |
| `GET /api/rooms`、`GET /api/rooms/:id` | 房间列表与快照，`round_running` 表示读取时是否正在执行回合 |
| `GET /api/rooms/:id/context` | 当前房间实测请求、缓存、成员上下文、压缩与工具统计；尚未收到数据时返回 `source: unavailable` |
| `POST /api/rooms` | 建群，支持 `title`、`members`、`owner_id`、`context_policy`、`project_id` |
| `POST /api/rooms/:id/say` | 发送 `{"content":"…"}`，接受后在后台运行房间回合 |
| `POST /api/rooms/:id/abort` | 取消活跃回合，可传 `round_id` 以避免停止随后开始的回合，`aborted` 表示请求是否生效 |
| `GET /api/projects` | 已绑定项目及活动项目 ID |
| `GET /api/approvals` | 当前审批模式、待审批请求及统计 |
| `GET /api/events` | SSE，接收实时消息、工具、房间和审批事件 |
| `GET /api/thread/:id/events?after_seq=0&limit=500` | 按线程读取事件记录，房间线程 ID 为 `room:<roomId>` |
| `GET /api/settings`、`PUT /api/settings` | 读取或修改设置；API 密钥仅可写，读取只返回状态 |
| `GET /api/models?refresh=1` | 重新探测当前模型端点并读取账户模型目录 |
| `POST /api/models/verify` | 用 `{"model":"模型 ID"}` 显式发起一次简短推理验证，可能消耗额度 |
| `GET /api/mcp/status`、`GET /api/plugins/status` | MCP 和插件状态 |
| `GET /api/system/cdrive-audit` | 路径和环境变量隔离审计结果 |

```powershell
Invoke-RestMethod 'http://127.0.0.1:8720/api/health'
Invoke-RestMethod 'http://127.0.0.1:8720/api/rooms'
```

`/api/health` 返回 200 表示 HTTP 服务可达。客户端根据 `gateway.ok`、`wiring` 和 `errors` 判断具体模块状态。实时事件通过 SSE 的 `id` 字段携带序号，JSON 保留 `topic`、`sender` 和 `payload`。重连时服务器依据 `Last-Event-ID` 补发最近 2,000 个序号内的事件，较早记录通过线程接口读取。

任务沿用房间、回合与事件模型。工作台通过房间的 `settings.workbench` 识别任务并读取状态。任务方式为 `collaborate`、`document`、`review` 或 `research`。`research` 使用侦察员、规划、复核和文件交付角色；不会因选择任务方式而自动开启联网权限。可选资料使用 `{name, content}` 结构，最多三份 UTF-8 文本，每份 100 KB。

服务商设置支持 `provider`（见 [连接模型](OPERATIONS.md#连接模型)）、`gateway_url` 和仅可写的 `api_key`。省略 `api_key` 不会覆盖已存的密钥，传空字符串可清除当前连接的密钥。远端地址必须使用 HTTPS。设置返回 `api_key_configured` 与 `credential_persistence`，不返回密钥。如果目录没有目标模型，先运行显式验证，再写入 `model`。

主要路由定义见 [Node 服务源码](../src/api/server.js)。[旧版兼容契约](CONTRACT_API.md)记录 Python 上游与移植关系，包含历史端口和访问策略。
