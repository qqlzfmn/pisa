# 024 · 管理 API 与可脚本化 CLI

- 状态：已实现
- 关联：014（agent CLI）、015（Web 控制台）、021（Web 控制台 Phase 2）
- 改进项：`seed:mgmt-api`

## 1. 问题

脚本与 agent 需要读状态、重试、停止任务，但入口不一致：

- CLI 的 `status` / `show` 直接读 SQLite，依赖 `tasks`、`triggers`、`meta` 的内部结构；库表一变，外部脚本跟着坏。
- 重试与停止只在 Web 控制台或 IM 命令里，脚本没有稳定的 HTTP 契约。
- CLI 退出码只描述任务结果，无法表达「需要重启」或「管理接口没配置」，监控脚本无法区分故障类型。

复现：

```bash
pisa status --json          # 直接打开 pisa.db，不走 HTTP
curl 127.0.0.1:8787/state   # 404
```

## 2. 目标

- 管理动作只有一套本机 HTTP 接口：状态、任务详情、重试、停止、暂停执行器。
- CLI 的脚本化命令走同一套接口，不读内部表。
- 退出码可编程：0 正常、1 需重启、2 部件错误、3 待配置。
- 接口只监听 `127.0.0.1`，只接受请求头里的 token。

## 3. 用户故事

### US-1 监控脚本

作为运维脚本，我轮询 `GET /state`，看到 `daemon.alive=false` 或 HTTP 失败就知道部件故障；看到 `restartRequired=true` 就知道保存过配置、需要重启。

### US-2 agent 重试失败任务

作为 coding agent，`pisa retry <任务号> --json` 通过管理接口重试，不关心数据库 schema。

### US-3 暂停执行器

作为操作者，`POST /executor/pause {"paused":true}` 后不再启动排队任务；运行中的任务继续。恢复后队列接着跑。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `GET /state` 返回守护进程、槽位、计数、任务列表、24h 指标、执行器暂停状态、`restartRequired` 与 uptime |
| FR-002 | `GET /tickets/:id` 返回任务投影、副作用与日志尾部；不存在返回 404 |
| FR-003 | `POST /tickets/:id/retry`：paused 任务就地恢复；failed/cancelled 任务按原需求新建任务；其余状态返回 409 |
| FR-004 | `POST /tickets/:id/stop`：复用取消语义，queued/paused 立即取消，running 登记取消请求 |
| FR-005 | `POST /executor/pause` 接受 `{paused?: boolean}`，省略时切换；状态写入 `meta`，重启后保留 |
| FR-006 | 管理路由（`/state`、`/tickets/*`、`/executor/*`）只接受 `x-pisa-token` 或 `Authorization: Bearer`，查询参数与 cookie 返回 401 |
| FR-007 | 服务仍只监听 `127.0.0.1` |
| FR-008 | CLI 新增 `run`、`merge`、`rewind`、`retry`、`stop`，均支持 `--json`；`logs` 增加 `--json`；`status --json` 在 `web.enabled` 时走 `/state` |
| FR-009 | 管理命令退出码：0 正常、1 需重启、2 部件错误、3 待配置 |
| FR-010 | 管理接口的写操作写审计日志（retry、cancel、executor.pause） |

## 5. 验收

1. 无 token、查询参数 token、cookie token 访问 `/state` 均 401；请求头 token 200。
2. `GET /state` 含 `daemon`、`slots`、`counts`、`executor.paused`、`restartRequired`；心跳新鲜时 `daemon.alive=true`。
3. `GET /tickets/:id` 返回 `ticket`、`effects`、`logTail`；不存在 404。
4. `POST /executor/pause {"paused":true}` 后排队任务不启动；`drainOnce()` 返回 false；恢复后启动。
5. `POST /tickets/:id/stop` 把 queued 任务置 cancelled；终态任务 409。
6. `POST /tickets/:id/retry` 对 failed 任务新建 queued 任务；paused 任务恢复为 running；queued 任务 409。
7. `pisa status --json` 在管理接口正常时退出 0、需重启时 1、接口 5xx 或心跳停止时 2、配置或 token 缺失时 3。
8. `pisa run/merge/rewind/retry/stop --json` 输出 JSON，退出码符合 FR-009；未启用 Web 时退出 3。
9. 现有测试保持通过。

## 6. 非目标

- 不开放到局域网或公网；反向代理不属于本特性。
- 不替代 Web 控制台页面；页面继续用 `/api/*`。
- 不在管理接口里执行 Worker 或合并验证；重试只排队，合并仍走既有 Router。
