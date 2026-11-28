# 032 · 取消即否决交付

- 状态：implemented
- 关联：017（outbox）、028（交付超时与「未完成」如实上报）
- 依赖：无

## 1. 问题

用户在任务执行阶段说 `cancel`，期望的是「别再往外推了」。当前实现只在 Worker 返回后检查一次 `cancel_requested`：

1. 检查通过后进入 `GitDeliverer.deliver`，取消标志不再被读取；用户在交付阶段（提交、推送、建 PR）取消，push 与建 PR 照做，任务最终 `succeeded`。
2. 用户先看到「取消中」，随后收到「✅ 完成」，只能再花一次 `rewind` 收拾。取消语义与「授权范围尽量窄」冲突：被拒绝的写操作仍然执行了。

复现：push 实现挂起期间 `requestCancel`，解析成功后 `createPr` 仍被调用，任务判 `succeeded`。

## 2. 目标

- 取消在交付阶段同样生效：进入交付时已请求取消，不提交、不推送、不建 PR。
- 推送等待期间取消：已发生的推送收不回来，但不再建 PR。
- 任务按取消收尾：`cancelled`，清工作副本与自建分支，清掉未完成的 outbox 行。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `Deliverer.deliver` 接受实时取消查询；进入交付先问一次，为真直接返回 `cancelled`，不提交、不入队也不执行 `push` / `pr` |
| FR-002 | 推送返回后、建 PR 之前再问一次：为真返回 `cancelled`，`pr` 行不入队，`createPr` 调用次数为 0 |
| FR-003 | `DeliveryResult.cancelled` 为真时 `runTask` 不写 `succeeded`：删工作副本、删自建分支、丢弃未完成 effect、任务转 `cancelled` 并回执「已取消」 |

## 4. 验收

1. `tests/deliver.test.ts`：`isCancelled` 恒真时 `deliver` 返回 `cancelled`，`effects` 表无 push/pr 行，工作副本没有新提交，远端无新分支。
2. `tests/deliver.test.ts`：push 挂起期间置取消，解析成功后 `createPr` 调用次数为 0，`pr` 行不存在。
3. `tests/router.test.ts`：进入交付前取消，任务 `cancelled`、`effects` 表无 push/pr 行、远端无新分支。
4. `tests/router.test.ts`：push 挂起期间 `/pisa cancel`，解析后 `createPr` 调用次数为 0，任务 `cancelled`。
5. `bun test tests/deliver.test.ts tests/router.test.ts`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不回滚已发生的推送：远端分支与 PR 的清理仍由 `rewind` 负责。
- 不中断正在执行的 push 进程：取消只在动作之间生效。
- 不改 Worker 的取消语义与 outbox 的 at-least-once 重放。
