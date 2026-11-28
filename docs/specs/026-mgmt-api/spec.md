# 026 · 管理 API 与可脚本化 CLI

- 状态：implemented
- 关联：014（Agent CLI）、010（状态板）、013（rewind）、021（Web 控制台 Phase 2）
- 依赖：Bun、SQLite、`web` 配置（本地 HTTP 服务与 token）

## 1. 问题

pisa 的三种入口都面向人：聊天、webhook、Web 控制台。脚本与 agent 想读状态只能直接查 SQLite，想停下来只能拼 webhook 消息，表结构一变就坏；CLI 的查询与操作也各自直连数据库，和内部表耦合。

复现（改动前）：

```bash
curl -s http://127.0.0.1:8787/state
# 404，管理 API 没有 /state

pisa run t_xxx
# 未知命令
```

管理动作没有稳定的本地契约，退出码也只覆盖旧命令（任务失败、找不到、不可运行），不能表达「配置已保存需要重启」「管理 API 没开」「守护进程不可用」。

## 2. 目标

- 状态、设置、重试、停止通过同一套本地 HTTP 接口完成，脚本与 agent 不再直连数据库。
- CLI 提供 `status`、`run`、`logs`、`merge`、`rewind`、`settings` 的 JSON 输出，并给出可脚本化的四档退出码。
- 管理接口只监听 `127.0.0.1`，请求必须带 token 请求头。
- 现有命令与退出码保持不变，避免破坏已有脚本。

## 3. 用户故事

### US-1 脚本读状态

作为 CI 脚本，我请求 `GET /state` 拿到守护进程、执行器、槽位、排队与最近完成，不再解析 SQLite。

### US-2 agent 重试中断任务

作为 agent，我请求 `POST /tickets/<id>/retry` 让 paused 任务继续执行；`409` 表示任务状态不允许。

### US-3 运维暂停调度

作为运维，我请求 `POST /executor/pause` 停止领取新任务，已运行任务照常收尾；处理完再 `POST /executor/resume`。

### US-4 修改设置并知道要重启

作为运维，我用 `pisa settings --set patch.json` 保存配置，退出码 `1` 告诉我需要重启 pisa 才生效。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | 管理 API 复用 Web 控制台的本地 HTTP 服务：只监听 `127.0.0.1`，用 `x-pisa-token` 或 `Authorization: Bearer` 鉴权；缺失或错误返回 401 |
| FR-002 | `GET /state` 返回 `daemon`、`executor`、`slots`、`counts`、`total`、`running`、`queued`、`finished`、`last24h`、`repos` |
| FR-003 | `GET /tickets/:id` 返回单个任务投影、副作用与日志尾部；不存在返回 404 |
| FR-004 | `POST /tickets/:id/retry` 只对 `paused` 任务生效，复用工作副本、会话与恢复前的策略/白名单校验；状态不允许返回 409；请求体要求 `confirm: true`（与 `/api/tasks/:id/retry` 同一张动作表，见 036） |
| FR-005 | `POST /tickets/:id/stop`：queued/paused 直接取消，running 登记取消请求，终态返回 409；请求体要求 `confirm: true` |
| FR-006 | `POST /executor/pause` 与 `POST /executor/resume` 持久化调度开关；暂停时不再领取新的 queued 任务 |
| FR-007 | `GET /settings` 返回可编辑配置投影；`POST /settings` 校验并原子写回，返回 `restartRequired: true` |
| FR-008 | CLI 新增 `run`、`stop`、`merge`、`rewind`、`settings`；`status`、`logs` 支持 `--json`；管理命令通过本地管理 API 执行 |
| FR-009 | 管理命令退出码：0 正常、1 需重启、2 部件错误、3 待配置；旧命令保持 0–5 不变 |
| FR-010 | 测试覆盖四个退出码、未授权请求、暂停/恢复、重试与停止的状态分支 |

## 5. 非功能需求

| ID | 需求 |
| --- | --- |
| NFR-001 | 管理 API 不新增监听地址或端口；沿用 `web` 配置的 `127.0.0.1` 服务与 token |
| NFR-002 | 管理命令超时 5 秒，避免脚本被挂死 |
| NFR-003 | 暂停状态写入 `meta`，进程重启后仍生效 |

## 6. 验收

1. 带 token 请求 `GET /state` 返回 200；不带或带错 token 返回 401。
2. `GET /tickets/<id>` 返回任务；不存在返回 404。
3. 暂停执行器后，排队任务不会被领取；恢复后继续执行。
4. paused 任务 `POST /retry` 返回 200 并进入 running；succeeded 任务返回 409。
5. queued 任务 `POST /stop` 返回 200 且状态变为 cancelled；succeeded 返回 409。
6. `pisa run` 在管理 API 不可用时退出 2，在 web 未启用/token 缺失时退出 3；成功退出 0。
7. `pisa settings --set` 保存成功后退出 1。
8. `pisa status --json` 含 `executor.paused`；`pisa logs --json` 输出 `{id,path,lines}`。

## 7. 非目标

- 不把管理 API 暴露到非本机地址，不新增远程鉴权方式。
- 不改变旧命令的退出码与查询行为。
- 不在管理 API 里执行 Worker 或交付；执行仍由 Router 负责。
- 不替代 Web 控制台页面。
