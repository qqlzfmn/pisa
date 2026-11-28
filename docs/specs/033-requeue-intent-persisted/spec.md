# 033 · 放回队列意图落库

- 状态：implemented
- 关联：005（中断可续）、030（控制中心「停下放回队列」）、032（取消即否决交付）
- 依赖：无

## 1. 问题

管理页把运行中的任务拖回排队区，只写了一个进程内 `Set`（`Router.pendingRequeue`）与 `cancel_requested`。Worker 退出后由 `runTask` 读到这个 `Set` 才把任务转 `cancelled` 再 `requeue`。

进程在 Worker 退出前重启时，`Set` 随进程消失，只剩 `cancel_requested`；`recoverInterrupted` 看到取消标志就把任务落成 `cancelled`。用户的「放回队列」变成「取消」：工作副本与分支还在，但状态是终态，只能人工重新派活、重新描述需求。

复现：`requeueTask(id)` 返回 `pending: true` 后不释放 Worker，新建 Router 调 `recoverInterrupted()`，任务变 `cancelled`（应为 `queued`）。

## 2. 目标

- 放回队列意图与取消意图一样先落库，进程崩溃/重启不改变它的语义。
- 重启后按意图分流：放回队列 → `queued`（保留工作副本、分支、会话与上下文）；取消 → `cancelled`。
- 一次意图只兑现一次：意图转成 `queued` 时同时清掉两个标记，下一轮接单不会再被当成取消。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `tasks` 新增 `requeue_requested`（0/1，缺省 0）；旧库在 `Store` 构造时补列 |
| FR-002 | `requeueTask` 对运行中任务调用 `Store.requestRequeue`：`cancel_requested = 1`、`requeue_requested = 1` 一条语句落库；不再使用进程内集合 |
| FR-003 | 显式取消调用 `Store.requestCancel` 时同时清掉 `requeue_requested`：取消覆盖未兑现的回队意图 |
| FR-004 | `Store.requeue` 兑现后同时清零 `cancel_requested` 与 `requeue_requested` |
| FR-005 | `recoverInterrupted` 先看 `requeue_requested`：转 `queued`（经 `Store.requeue`，代次加一）并计数；其次才看 `cancel_requested` 转 `cancelled`；其余仍按 paused / failed 分流 |
| FR-006 | `recoverInterrupted` 返回值增加 `requeued`，启动日志同步输出该计数 |
| FR-007 | 关停路径不再删除回队意图：`stop()` 后 Worker 返回时任务保持 `running`，下次启动按落库意图回队 |

## 4. 验收

1. `tests/router.test.ts`：运行中 `requeueTask`（Worker 未退出）→ 关停 → 新 Router `recoverInterrupted()` 返回 `requeued: 1`，任务 `queued`，`branch` 与 `context` 保留，工作副本与分支仍在，两个标记清零。
2. 同一测试：运行中 `/pisa cancel` → 关停 → 新 Router `recoverInterrupted()` 任务仍为 `cancelled`。
3. `bun test tests/router.test.ts`、`bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不改运行期 `reconcileOrphans` 的分流：它处理的是本进程没有执行器的 `running` 行，`requeueTask` 已对该情形直接回队。
- 不自动恢复 `paused` 任务：是否继续仍由请求者决定。
