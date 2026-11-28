# 026 · 方案

## 1. 结构

```
脚本 / agent
   │  HTTP + x-pisa-token
   ▼
127.0.0.1:<web.port> ── /state /tickets /executor /settings
   │
   ├─ Router：retry / stop / executor pause（状态机唯一入口）
   └─ Store：任务、effects、meta

pisa CLI ── 旧命令：直连 config + SQLite（离线可用）
        └─ 管理命令：HTTP 调同一套 /tickets、/settings
```

- 管理 API 不新建服务：复用 `src/web.ts` 的 Web 控制台服务、端口与 token。
- 「ticket」是管理 API 的对外叫法，实体仍是 pisa 的 `task`；路由直接调用 `Store`/`Router` 的同一套逻辑。
- 执行器暂停写入 `meta`（`executor.paused`），`Router.fill()` 读取；重启后仍生效。

## 2. 模块

| 文件 | 职责 |
| --- | --- |
| `src/executor.ts` | 执行器暂停状态的读写（meta 键唯一事实源） |
| `src/router.ts` | `retryTask` / `stopTask` / `executorState` / `setExecutorPaused`；`fill()` 尊重暂停 |
| `src/web.ts` | 管理路由、鉴权、`/state`、`/tickets`、`/executor`、`/settings` 响应 |
| `src/audit.ts` | 新增 `retry`、`executor.pause`、`executor.resume` 审计动作 |
| `src/cli.ts` | 管理命令、HTTP 客户端、JSON 输出、四档退出码 |
| `tests/mgmt.test.ts` | API 鉴权/状态分支 + CLI 四个退出码 |

## 3. 路由

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/state` | 状态快照；可带 `?repo=` |
| GET | `/tickets/:id` | 任务投影 + effects + 日志尾部 |
| POST | `/tickets/:id/retry` | 复用 `resumeTask`；paused 之外返回 409 |
| POST | `/tickets/:id/stop` | 复用 `cancelTask`；终态返回 409 |
| POST | `/tickets/:id/merge` | 复用消息式合并，返回 `restartRequired` |
| GET/POST | `/tickets/:id/rewind` | GET 预览，POST 执行 |
| POST | `/executor/pause` | 暂停领取新任务 |
| POST | `/executor/resume` | 恢复领取 |
| GET/POST | `/settings` | 配置投影/保存；保存要求 `confirm: true` |

所有路由在 token 鉴权之后；`/health` 保持不鉴权（只回 `ok`/`uptimeSec`），完整健康快照在鉴权后的 `/api/health`。

## 4. 退出码

管理命令（`run`、`stop`、`merge`、`rewind`、`settings`）使用独立常量：

| 码 | 含义 | 触发 |
| --- | --- | --- |
| 0 | 正常 | API 2xx 且无需重启 |
| 1 | 需重启 | `settings` 保存成功、`merge` 完成 |
| 2 | 部件错误 | 连接失败、超时、API 4xx/5xx、任务状态冲突 |
| 3 | 待配置 | `web.enabled` 为 false、token 环境变量为空、401/403 |

旧命令继续使用 `EXIT` 的 0–5，文档与脚本不受影响。`status`/`logs` 属于查询类，保持旧语义，只新增 `--json` 字段。

## 5. 关键决策

### 复用 Web 服务而不是新起端口

管理 API 与 Web 控制台共享同一个 `127.0.0.1` 服务、同一个 token、同一套错误处理；少一个监听面，也不需要新的配置项。代价是必须开启 `web.enabled`，管理命令在未开启时以退出码 3 明确提示。

### retry = resume

pisa 的中断任务已经保留了工作副本与会话，`resume` 是唯一安全的「继续执行」路径。重试复用 `resumeTask` 的策略重判、白名单、工作副本与槽位检查，不新造一套状态机。

### 暂停只停调度

`fill()` 在暂停时直接返回；已运行任务继续收尾，避免把执行中的 Worker 打断成 paused。暂停状态落 `meta`，重启不丢。

### CLI 管理命令走 HTTP

`merge`/`rewind` 需要活跃的 Router、git 与合并闸门，只能在守护进程内执行；`run`/`stop`/`settings` 统一走同一接口，避免 CLI 与守护进程各自实现一套。查询类命令仍可离线直连 SQLite，保持原有可用性。

## 6. 风险

- 管理命令依赖 `web.enabled`：用退出码 3 与明确文案提示，不静默失败。
- 暂停后队列继续增长：`/state` 的 `executor.paused` 与队列深度可见；恢复后按原优先级领取。
- 轮询测试的不确定性：重试只断言受理后的状态属于 running/succeeded，不等待固定时长。

## 7. 验证

- `bun test tests/mgmt.test.ts`：鉴权、state/ticket、暂停/恢复、重试、停止、设置、CLI 0/1/2/3。
- `bun test`：现有 CLI/Web/Router 回归。
- `bunx tsc --noEmit`。
