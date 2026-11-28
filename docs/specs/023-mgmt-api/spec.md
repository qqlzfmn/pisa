# 023 · 管理 API 与 pisa CLI

- 状态：implemented
- 关联：015（Web 控制台与 token）、021（控制台 Phase 2）、014（Agent CLI）、017（任务阶段投影）
- 改进项：`seed:mgmt-api`

## 1. 问题

`pisa` CLI 自称是守护进程的入口，实际从不与守护进程通信：它打开同一份 SQLite，直接读写内部表。

```bash
# src/cli.ts
function openState(configPath: string): { cfg: Config; store: Store } {
  const cfg = loadConfig(configPath);
  return { cfg, store: new Store(join(cfg.stateDir, "pisa.db")) };
}
```

复现（2026-11-28，临时配置指向空状态目录）：

```bash
bun run src/cli.ts status --config /tmp/pisa-repro/pisa.config.json --json; echo "exit=$?"
```

守护进程没有运行时 `daemon.alive` 仍是 `false`，但退出码是 `0`，脚本无法据此判断「该重启 / 该排查 / 该补配置」。同日 `grep -n "url.pathname ===" src/web.ts` 只有 `/health`、`/api/tasks`、`/api/tasks/:id`、`cancel|merge|rewind`、`/api/config`、`/api/audit`、`/api/metrics`：没有统一的系统状态快照，没有重试与停止任务，也没有暂停调度器的手段；合并、撤销只能从 IM 或 Web 页面触发。

后果：

- CLI 与守护进程各开一条连接，读到的状态可能属于另一份库（`--config` 指错时静默成功）。
- 脚本与 agent 要重试/停止/合并，只能拼 webhook 或在 IM 里发命令。
- 表结构一改，CLI 跟着坏；状态投影在 CLI、Web、看板三处各写一遍。
- 退出码只有「成功 / 任务失败 / 用法错」，没有「需重启、部件错误、待配置」这类运维决策。

## 2. 需求

FR-001 新增本机管理接口 `src/mgmt.ts`，与 Web 控制台共用同一个只监听 `127.0.0.1` 的服务与 token；只接受请求头凭证（`authorization: Bearer` 或 `x-pisa-token`），查询参数与 cookie 一律 401。

FR-002 `GET /state`：一份系统快照，包含 `state` 与 `exitCode`、守护进程心跳、调度器暂停状态、任务计数与看板、仓库列表、配置文件路径与是否需要重启。`state` 按优先级判定：

| 值 | exitCode | 判据 |
| --- | --- | --- |
| `config-required` | 3 | 没有仓库、白名单用户为空，或仓库路径不存在 |
| `component-error` | 2 | 心跳过期（HTTP 还能应答，但调度循环停了） |
| `restart-required` | 1 | 配置文件自启动后内容变化，或合并后需要重启 |
| `ok` | 0 | 以上都不成立 |

FR-003 `GET /tickets/:id`：任务投影 `taskJson` + 账本副作用 + 日志尾部（`?tail=`，上限 500）；未知任务 404。

FR-004 `GET /tickets?repo=&status=&pr=&limit=`：任务列表，与 CLI `list` 同口径。

FR-005 `POST /tickets`：派活与续跑，`{prompt, repo?, parent?, eventId?, requester?}`。走 `Router.handle`，复用白名单、来源准入、事件去重；续跑从父任务的分支与上下文出发。返回任务、回执与守护进程状态。

FR-006 `POST /tickets/:id/retry`：`paused` 任务复用工作副本与会话恢复执行；其它状态 409 并指向 `pisa run`（终态任务按新任务重新派活）。

FR-007 `POST /tickets/:id/stop`：等价取消。`queued`/`paused` 直接置 `cancelled`，`running` 记取消请求，无执行器的 `running` 直接收口；终态 409。

FR-008 `POST /executor/pause`：`{paused?: boolean}`，缺省 `true`。暂停后调度器不再领取排队任务，运行中的任务继续；状态写入 `meta.executorPaused`，重启后保留；`/state.executor.paused` 反映。

FR-009 `POST /tickets/:id/merge`、`GET|POST /tickets/:id/rewind`：复用 `Router` 的合并与撤销，需 `confirm: true`；合并成功且非看护模式时把 `restartRequired` 写进 `meta`，`/state` 随即报 `restart-required`。

FR-010 CLI 只通过这些接口读写，不再打开 SQLite：`run|task`、`continue`、`wait`、`status`、`list`、`show`、`logs`、`stop|cancel`、`retry`、`merge`、`rewind`、`repos`、`executor pause|resume`，全部支持 `--json`。

FR-011 token：`web.tokenEnv` 指向的环境变量优先；否则守护进程在 `<stateDir>/mgmt.token` 生成 0600 的一次性文件，CLI 同源读取。文件与配置都缺时 CLI 退出 3。

FR-012 管理接口不依赖 `web.enabled`：守护进程始终启动本机监听；`web.enabled=false` 时只关掉页面路由。

FR-013 退出码（决策导向，全部命令共用）：

| 码 | 含义 |
| --- | --- |
| 0 | 正常 |
| 1 | 需重启（合并完成或配置变化，重启后生效） |
| 2 | 部件错误（守护进程不可达、心跳过期、任务失败或操作执行失败） |
| 3 | 待配置（缺配置、无仓库、token 缺失或不匹配） |
| 4 | 找不到任务 |
| 5 | 操作被拒（状态不允许、越权、用法错误） |
| 6 | 等待超时 |

`pisa status` 直接返回 `/state.exitCode`，因此 0/1/2/3 即系统状态。

FR-014 审计：管理写操作（派活、停止、重试、合并、撤销、调度器暂停）追加到 `audit.log`，`action` 新增 `retry`、`stop`、`executor.pause`。

## 3. 非目标

- 不把管理接口暴露到 `127.0.0.1` 之外，也不做多用户权限；持有 token 即视为本机管理员。
- 不改变 `/api/*` 控制台路由、页面与既有 IM 命令的行为。
- 不给任务增加 `failed → queued` 的状态迁移；重试只恢复 `paused`，终态任务用新任务重来。
- 不做管理接口的版本协商。

## 4. 验收

1. 未带凭证、错误 token、把 token 放查询参数或 cookie 请求 `/state` 与各写接口，均 401 且不落库。
2. `/state` 四种状态各有用例，`exitCode` 与表一致；`pisa status` 的退出码等于 `/state.exitCode`。
3. `GET /tickets/:id` 返回投影与日志尾部；未知 id 404。
4. `POST /tickets` 派活、`parent` 续跑与 `eventId` 去重各有用例。
5. `retry` 恢复 `paused`、拒绝 `failed`；`stop` 取消 `queued`、拒绝终态；`executor/pause` 后排队任务不再被领取，`/state` 反映暂停。
6. CLI 在守护进程不可达时 `status` 退出 2；配置文件在启动后变化时退出 1；无仓库配置时退出 3；正常时 0。
7. `bun test`、`bunx tsc --noEmit` 通过。
