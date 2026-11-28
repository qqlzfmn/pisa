# 025 管理接口与 CLI 统一入口

## 背景

运维脚本与 coding agent 现在只能二选一：拼 webhook 派活，或直接打开 `stateDir/pisa.db` 读任务表。前者把内部事件格式暴露给调用方，后者把 SQLite 表结构变成事实上的公开协议；两者都无法回答「服务是否健康、要不要重启」。

## 用户故事

### US-1 运维脚本读写任务状态

作为维护 pisa 的人，我希望用固定的本地 HTTP 接口读取状态、重试或停止任务，不再依赖数据库表结构或聊天通道。

验收：

- `GET /state` 返回健康、守护进程心跳、执行器暂停、槽位、计数与任务列表。
- `GET /tickets/:id` 返回单条任务、外部动作与日志尾部。
- `POST /tickets/:id/retry` 让失败或取消的任务回到队列；`POST /tickets/:id/stop` 停止任务。
- `POST /executor/pause` 暂停接单，重启后仍保持暂停。

### US-2 agent 用 CLI 并依赖退出码

作为调用 pisa 的 agent，我希望 `pisa status|run|logs|merge|rewind` 都支持 `--json`，并用退出码区分「正常」「需重启」「部件错误」「待配置」。

验收：

- 四条管理路径的 `--json` 输出都能被 `JSON.parse`。
- 退出码：`0` 正常、`1` 需重启、`2` 部件错误或参数错误、`3` 待配置。
- `pisa status` 在管理接口可用时以健康码退出；不可用时保持旧的本地看板行为。

### US-3 管理面只对本机开放

作为安全负责人，我希望管理接口只监听回环地址，并且只接受请求头里的 token。

验收：

- 服务只绑定 `127.0.0.1`。
- 查询参数或 cookie 中的 token 不能通过管理接口鉴权，返回 `401` 且不产生副作用。
- 错误的请求头 token 同样返回 `401`。

## 功能需求

| ID | 需求 |
| --- | --- |
| FR-001 | `GET /state` 返回 `ok`、`health`、`daemon`、`slots`、`executor`、`counts`、`total`、`repos`、`running`、`queued`、`finished`、`last24h` 与人类可读的 `text` |
| FR-002 | `GET /tickets/:id` 返回 `ticket`、`effects`、`logTail`；任务不存在时 `404` |
| FR-003 | `POST /tickets` 接受 `prompt`、可选 `repo` 与 `eventId`；同一 `eventId` 重复提交只建一条任务；空正文 `400` |
| FR-004 | `POST /tickets/:id/retry` 只接受 `failed` 与 `cancelled`，复用原任务号回到 `queued`；其它状态 `409` |
| FR-005 | `POST /tickets/:id/stop` 对 `queued`/`paused` 立即置 `cancelled`；对 `running` 置取消标记；终态 `409` |
| FR-006 | `POST /executor/pause` 接受布尔 `paused`（缺省为 `true`），暂停期间调度器不再认领新任务；状态跨进程重启保留 |
| FR-007 | `pisa status|run|logs|merge|rewind` 与 `retry|stop|executor` 都支持 `--json`；JSON 输出不含任何人类提示前缀 |
| FR-008 | 管理命令退出码为 `0/1/2/3`；`task/continue/wait/show/logs/cancel` 等旧命令保持既有 `0–5` 语义 |
| FR-009 | 管理接口只监听 `127.0.0.1`，鉴权只读 `Authorization: Bearer` 或 `x-pisa-token` 请求头；查询参数与 cookie 一律不认 |
| FR-010 | 健康码优先级：`3` 待配置（缺 token、无仓库、配置文件不存在）→ `2` 部件错误（仓库不是 git、Worker 命令不存在、心跳过期）→ `1` 配置文件 mtime 晚于进程启动 → `0` 正常 |
| FR-011 | `pisa merge` 成功后，非看护模式返回 `1` 表示需人工重启；看护模式返回 `0`，由守护进程自行重启 |
| FR-012 | `pisa rewind` 无 `--yes` 只预览；有 `--yes` 才执行；执行失败返回 `2` |
| FR-013 | `pisa logs --json` 输出 `{ ok, id, entries }`；接口与本地回退同构 |
| FR-014 | CLI 通过 `web.port` 与 `web.tokenEnv` 连接；`PISA_MGMT_URL` 可覆盖地址。缺少 token 时不发请求，按 `3` 退出；有 token 但端口不可达按 `2` |
| FR-015 | 管理接口不新增配置项，不新增监听端口；与 Web 控制台共用服务与 token |

## 非目标

- 不做远程管理、TLS、用户体系或多副本一致性。
- 不改变任务状态机之外的调度语义；暂停只影响认领，不终止执行中的任务。
- 不把 `merge` 改造成异步任务；接口调用仍是同步等待，超时由客户端控制。

## 验收场景

1. 启动带 `--web` 的守护进程，设置 token；`curl -H "x-pisa-token: …" 127.0.0.1:8787/state` 返回 `health.code=0`。
2. 同一 `eventId` 连续 `POST /tickets` 两次，只产生一条任务。
3. `failed` 任务 `retry` 后状态为 `queued`，`createdAt` 更新；`succeeded` 任务 `retry` 返回 `409`。
4. `POST /executor/pause` 后队列不再被认领；重启进程后 `/state` 仍显示暂停。
5. `PISA_WEB_TOKEN` 未设置时 `pisa run` 退出 `3`；服务未启动时退出 `2`；配置文件在启动后改动时 `pisa status` 退出 `1`。
6. 不带请求头或把 token 放进查询参数访问 `/state`，均返回 `401`，且不产生任务。
