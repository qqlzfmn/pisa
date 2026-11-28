# 030 · 管理页 UI/UX 控制中心

- 状态：implemented
- 关联：026（管理 API）、027（配置中心）、021（Web 控制台 Phase 2）、023（槽位优先级）、010（状态板）
- 迭代：031（管理页信息分层：主视图只留概览与任务列表，细节进页内弹框）
- 改进项：`seed:uiux-control-center`
- 依赖：Bun、SQLite、`src/web.ts` 的 `127.0.0.1` 服务与 token

## 1. 问题

管理页只能看运行中 / 排队 / 最近完成和有限的配置，很多操作仍要命令行或改配置文件：

- 看不到 Web 与守护进程各自的状态，重启只能靠命令；
- 运行中的任务不能一键“停下放回队列”，只能取消后重新派活，分支与上下文丢失；
- 排队任务按创建时间先进先出，不能按优先级排序，也不能拖拽调整；
- 没有持续改进循环，也没有地方保存改进方向；
- 增删仓库要么改 JSON，要么在配置中心里逐字段编辑；remote 写错直到第一次派活才发现；
- 失败 / 中断 / 取消的历史只能在数据库里翻，不能按状态、仓库、时间、关键词筛选；
- 耗时图把 P50 与 P95 画成两根并排柱，读不出分布与样本量。

复现（改动前）：

```bash
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/service      # 404
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/improve      # 404
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/repos        # 404
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" "http://127.0.0.1:8787/api/history?status=failed"  # 404
```

队列排序在 `store.nextQueued()` 里写死 `ORDER BY created_at`；任务行没有用户可设的优先级；
页面耗时图把 `p50Ms` 与 `p95Ms` 作为两个独立 series 并排渲染。

## 2. 目标

- 一个页面完成服务、单步任务、循环任务、队列、仓库、改进方向的全部操作。
- 队列可按优先级排序、可拖拽；拖拽只影响排队顺序，不打断运行中的任务。
- 所有写操作要求 `confirm: true`、返回结构化错误、写审计。
- 历史可筛选、可分页，详情复用任务抽屉（日志尾部、分支、PR）。
- 耗时图改为堆叠柱：底段 P50，顶段 P95−P50，tooltip 同时给 P50、P95、样本数。
- 不新增端口，沿用现有管理接口鉴权。

## 3. 用户故事

### US-1 看服务、停服务

作为维护者，我打开管理页看到 Web（本进程）与守护进程（心跳）的状态；点“重启”二次确认后进程退出 75 交给看护；点“停止”二次确认后进程退出 0，看护不再拉起。

### US-2 把运行中的任务放回队列

作为维护者，我发现任务方向不对，把它拖回排队区：pisa 请求停止当前执行，Worker 退出后保留分支、工作副本、会话与上下文，任务状态回到 `queued`，有空闲槽位时再执行。

### US-3 调整排队顺序与优先级

作为维护者，我给任务设 `high / normal / low`，或直接把任务拖到另一个任务前面；排队列表按优先级、手动顺序、创建时间排序。人类任务默认 `normal`，自动改进提案默认 `low`，因此人派的任务先于自动提案。

### US-4 启动 / 暂停改进循环

作为维护者，我在页面填写“持续改进方向”，启动循环；每轮用这段方向生成一个只读评审提案任务。暂停或停止只影响下一轮是否派活，运行中的单步任务不受影响。

### US-5 增删仓库

作为维护者，我填别名、路径、主干、可选 remote：路径必须是 git 仓库、别名唯一、填了 remote 就必须可达。移除仓库只删配置，磁盘文件与工作副本不动。

### US-6 翻历史

作为维护者，我按状态（失败/中断/取消/成功/已撤销）、仓库、时间范围和关键词筛选历史，翻页，点开看日志尾部和分支 / PR。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `GET /api/service` 返回 Web 与守护进程状态、执行器状态、启动/停止/重启命令 |
| FR-002 | `POST /api/service/stop` 要求 `confirm: true` 且只接受本机 Host；响应后调用停止回调（退出 0）；无回调返回 409 |
| FR-003 | `POST /api/service/start` 在守护进程心跳失效时调用重启回调（退出 75 交给看护）；心跳正常返回 409“已在运行”；无回调返回 409 并给命令 |
| FR-004 | `POST /api/service/restart` 与 `/api/restart` 同义，行为不变 |
| FR-005 | 任务新增队列优先级 `high/normal/low` 与手动顺序 `queueRank`；排队按优先级降序、`queueRank` 升序、创建时间升序取队首 |
| FR-006 | `POST /api/tasks/:id/priority` 设置优先级；所有状态可改，只影响之后领取顺序 |
| FR-007 | `POST /api/queue` 支持：排队任务拖到运行区=提升为 high 并立即补槽位；排队任务拖到另一个排队任务之前=同步该任务的优先级并写入 `queueRank`；运行中任务拖回排队=请求停止，结束后保留分支/工作副本/会话/上下文回到 `queued` |
| FR-008 | `POST /api/tasks/:id/requeue` 是 FR-007 拖回排队的显式入口：queued 原样返回；paused/cancelled 直接入队；running 记录待回队标记并请求取消，Worker 结束后回到 `queued`；终态（succeeded/failed/rewound）返回 409 |
| FR-009 | `POST /api/tasks/:id/start`：queued 提升为 high 并补槽位；paused 复用 `retry`；其它状态 409 |
| FR-010 | 改进循环状态落在 `meta.improve.state`：`state`（running/paused/stopped）、`direction`、`intervalSec`、`rounds`、`lastRunAt`、`lastTaskId`、`lastError`；默认 stopped |
| FR-011 | `GET /api/improve` 返回循环状态与 `nextRunAt`；`POST /api/improve/start|pause|stop` 与 `POST /api/improve/direction` 要求 `confirm: true`；start 可同时给方向与间隔（60–86400 秒） |
| FR-012 | 循环每轮派一个 `source=improve`、`mode=review`、`queuePriority=low` 的任务，提示词带改进方向；上一轮任务未结束、执行器暂停或未到间隔时不派活；暂停/停止不改变运行中的任务 |
| FR-013 | `GET /api/repos` 返回仓库列表与当前迭代仓库；`POST /api/repos` 新增本地仓库（路径必须是 git 仓库、别名唯一且合法、remote 填了就必须 `git ls-remote` 可达）；`DELETE /api/repos/:alias` 只从配置与 `whitelist` 移除，绝不删除磁盘文件 |
| FR-014 | 仓库增删与配置中心共用 `validateConfigPatch`/`saveConfigPatch`：原子写、保留 `.bak`、失败不写文件 |
| FR-015 | `GET /api/history` 支持 `status`（多个用逗号）、`repo`、`from`、`to`、`q`、`page`、`pageSize`（1–100）；返回 `items`、`total`、`page`、`pageSize`、`counts`、`summary`（成功率、P50、P95、样本数） |
| FR-016 | 历史词法过滤用 `instr()`，不把用户输入拼进 LIKE 通配符 |
| FR-017 | `/api/metrics` 增加按仓库的窗口指标 `repos: [{repo, ...WindowMetrics}]` |
| FR-018 | 页面：服务区（状态 + 启动/停止/重启）、改进循环区（状态 + 方向 + 间隔 + 开始/暂停/停止）、排队区（优先级下拉 + 拖拽 + 开始）、运行中区（回队列/停止）、历史区（筛选 + 分页 + 成功率）、仓库区（列表 + 新增 + 移除） |
| FR-019 | 耗时图每个时间桶一根堆叠柱：底段 P50，顶段 `max(0, P95−P50)`；tooltip 同列 P50、P95、样本数；另给按仓库的堆叠柱 |
| FR-020 | 所有新写操作走现有 token 鉴权、要求 `confirm: true`、追加审计；错误返回 `{ok:false,error}` 与 4xx |

## 5. 非功能需求

| ID | 需求 |
| --- | --- |
| NFR-001 | 不新增监听地址或端口；复用 `web` 配置 |
| NFR-002 | 页面脚本保持 `createElement` + `textContent`，prompt/方向/日志不经过 `innerHTML` |
| NFR-003 | 迁移旧库：新列带默认值，旧任务默认 `normal`/`0`，历史排序不变 |
| NFR-004 | 页面每 5 秒刷新看板，历史与仓库只在操作后或点击“刷新”时重载，避免打断输入 |

## 6. 限制（如实说明）

- Web 与守护进程在同一个进程里：服务停止后页面不可达，“启动”只能在本进程 Web 存活、守护进程心跳失效时通过退出 75 交给看护；页面同时给出命令行启动方式。
- `launchd` 的 `KeepAlive` 会在任何退出后重启看护；要彻底停止需 `launchctl bootout gui/<uid>/ai.pisa.supervisor`，页面展示该命令但不代为执行。
- 运行中任务拖回队列是“请求停止 + 停止后回队”，不是瞬间抢占；Worker 在下一个检查点退出。
- 远程仓库以“本地克隆 + remote 名称/地址”登记，校验 remote 可达；不代为克隆，也不删除任何文件。

## 7. 验收

1. 带 token `GET /api/service` 200，缺 token 401；`stop` 缺 confirm 400，非本机 Host 403；注入回调时响应后调用。
2. `GET /api/history?status=failed&repo=demo&q=xxx` 只返回匹配项，分页与总数正确；`summary.successRate` 与样本一致。
3. 排队任务设置 `high` 后排到 `normal` 前面；拖到另一任务前时 `queuePriority` 同步且顺序正确。
4. 运行中任务 `requeue` 后先返回“停止中”，Worker 结束后状态为 `queued`，`branch/sessionId/context` 保留。
5. 改进循环：启动并到期后派一个 `source=improve` 的 review 任务，提示词包含方向；上一轮未结束时不再派；pause/stop 后不再派，运行中的任务状态不变。
6. `POST /api/repos` 非 git 路径、重复别名、不可达 remote 返回 400 且配置文件字节不变；移除后文件里不再有该仓库与白名单项，磁盘目录仍存在。
7. `/api/metrics` 响应含 `repos`；页面脚本包含堆叠柱与 p50/p95/样本 tooltip，`new Function(script)` 可解析。
8. `bun test` 与 `bunx tsc --noEmit` 通过。
9. `tests/web-ui.test.ts` 在最小 DOM 上跑主页脚本：prompt 与日志里的 `<img src=x onerror=...>` 不产生 `img`/`script` 节点、不写 `innerHTML`，文本逐字保留；阶段列与 `src/stage.ts` 的 `stageText` 一致，仓库/优先级下拉分别取自看板下发的仓库清单与 `QUEUE_PRIORITIES`。

## 8. 非目标

- 不做跨机器接管、远程鉴权或新端口。
- 不实现自动合并、自动派发人类任务或抢占式调度（拖到运行区只提升优先级，不杀正在跑的任务）。
- 不代为管理 launchd 的加载/卸载，不删除仓库文件与工作副本。
- 不自动重试失败任务；失败仍由人决定重试或撤销。
