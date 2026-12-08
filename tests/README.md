# AgentFusion 测试

在仓库根目录执行 `npm test` 运行离线回归。GitHub Actions 在 Node.js 22 与 24 上使用同一命令。

```powershell
$env:FUSION_TEST_ROOT = 'D:\AgentFusion-tests'
npm test
node --test tests/store.test.mjs tests/room.test.mjs
```

| 文件 | 覆盖范围 |
| --- | --- |
| `store.test.mjs`、`files.test.mjs` | SQLite 往返、群文件与稳定的 `file_id` |
| `room.test.mjs`、`manager.test.mjs` | 回合编排、成员权限、建群和恢复 |
| `local_http_boundary.test.mjs` | 回环服务边界、SSE 补发和当前群聊回合取消 |
| `workbench_tasks.test.mjs` | 任务预设、项目绑定、资料保存、防重复提交、下载、验收与重启恢复 |
| `approval.test.mjs` | 默认策略、作用域、裁决与审计、硬阻断规则 |
| `layout_shell.test.mjs`、`chat_feed_composer.test.mjs` | 前端布局、群聊及输入框交互 |

每个测试进程将数据、日志、会话和缓存重定向到单独的临时目录。通过 `FUSION_TEST_ROOT` 指定父目录。Windows 上该目录须位于非 C 盘。

## 在线验收与桌面

- `npm run test:live` 是针对维护者特定本地兼容端点和 DeepSeek 路由的可选集成场景，会发送真实请求；不要求最终用户安装本地网关，也不代表各官方端点均已实测。
- Windows 大型任务实测：先设置 `$env:FUSION_BENCH_OUT='D:\\AgentFusion-large-check'`，再运行 `node --test tests/live_magpie_large_workbench.mjs`。此场景只用合成素材，但会走本机 DeepSeek Flash 4.1 路由并消耗模型额度。它核对三份合计约 60 KB 的附件证据、三个可下载交付物、实际审查回读和工具统计；`result.json` 与交付物保留在指定的 D 盘输出目录。
- `node tests/e2e_room.mjs` 验证真实群聊、事件和文件链路。应先配置单独的 `FUSION_DATA_ROOT`，测试会创建群聊并发送任务。
- `npm run smoke -- --isolated` 验证已构建 Windows 应用的启动、退出、端口释放和路径隔离。
