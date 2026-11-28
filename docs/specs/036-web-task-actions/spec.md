# 036 · Web 任务动作单一分派表

- 状态：implemented
- 关联：015（Web 控制台）、021（Web Phase 2）、026（管理 API）、030（控制中心）
- 依赖：无

## 1. 问题

`src/web.ts` 为 `/api/tasks/:id/<action>` 与 `/tickets/:id/<action>` 各写了一份分派：两个正则各带动作白名单（`TASK_ROUTE`、`TICKET_ROUTE`），`route()` 里两段分支重复调用 `taskAction`、`rewindResponse`。同一份信息有两处来源，已经漂移：

- `/api/tasks` 分支里的 `action === "retry" ? router.retryTask : router.stopTask` 不可达（该正则不含 retry），是死分支。
- 同一语义两个名字：`cancel` 只在 `/api/tasks` 下可用，`stop` 只在 `/tickets` 下可用，脚本要按前缀猜名字。
- 撤销的确认策略两处不同：`/tickets` 路径不要求 `confirm`，`/api/tasks` 路径要求。
- 合并的响应字段不同：`/tickets` 带 `restartRequired`，`/api/tasks` 不带。
- 任务不存在时，`/api/tasks/:id/cancel` 返回 409，`/tickets/:id/stop` 返回 404。
- 未知动作落不到任何分支，返回 404 而不是「这里允许哪些动作」。

改一个动作要记得改两处（白名单 + 分派），漏一处就让页面与脚本行为不一致。

## 2. 目标

- `src/web.ts` 只剩一张 `ACTIONS` 表：一个动作一份实现、一套确认策略，两个前缀只解析 id。
- 排序、重排、启动这类只在 Web 页面用的动作也能被管理 API 调用，行为与 Web 完全一致。
- 未知动作显式返回 405 并列出允许的动作，不再静默落到停止。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | 只有一张 `ACTIONS: Record<string, { handler, confirm }>`：`/api/tasks/:id/<action>` 与 `/tickets/:id/<action>` 共用同一份分派 |
| FR-002 | `cancel` 与 `stop` 指向同一个 handler（`Router.stopTask`），`retry`、`merge`、`rewind`、`priority`、`requeue`、`start` 各一份实现 |
| FR-003 | 表里的 `confirm` 是唯一的确认策略：POST 要求 `body.confirm === true`，缺了在两处都返回 400；`rewind` 的 GET 预览不受影响 |
| FR-004 | 未知动作返回 405，响应体为 `{ ok: false, error, actions }`，`actions` 是允许列表 |
| FR-005 | 同一动作在两个前缀下返回相同状态码与相同字段集合：合并都带 `restartRequired`，任务不存在都返回 404 |
| FR-006 | 任务详情共用一份投影函数，两个前缀只差外层键名（`task` / `ticket`） |
| FR-007 | 任务动作的写请求被 Web 页面、管理 API 与 CLI 共用：CLI 的 `run`/`stop`/`merge`/`rewind` 都带 `confirm` |

## 4. 验收

1. `tests/web.test.ts` 表驱动遍历 `cancel|stop|retry|merge|rewind|priority|requeue|start` × `/api/tasks`、`/tickets`：同码同字段；`rewind` POST 缺 `confirm` 两处都 400；未知动作两处都 405 且带允许列表，任务状态不变。
2. `tests/mgmt.test.ts`：`/tickets/:id/{retry,stop,merge,rewind}` 缺 `confirm` 都 400，补上后行为不变。
3. `grep -c 'router.stopTask' src/web.ts` 为 1；`grep -c 'rewindResponse(' src/web.ts` 为 2（定义 + 表内一处）。
4. `bun test tests/web.test.ts tests/mgmt.test.ts`、`bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不改 `/api/queue` 的拖拽语义（`zone=running` 可以自定义优先级，与 `startTask` 固定 high 不同）。
- 不新增动作、不改 `Router` 的状态机。
