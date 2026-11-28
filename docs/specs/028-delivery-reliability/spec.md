# 028 · 交付超时与「未完成」如实上报

- 状态：implemented
- 关联：017（outbox）、018（交付提交拦截）、019（对账）
- 依赖：无

## 1. 问题

交付阶段（`GitDeliverer.deliver`）既没有超时，也不把「交付没发生」当成事实。

1. `src/git.ts` 的 `commitAll`、`pushBranch`、`createPr`、`findPr` 都经 `sh()` 执行且不传 `timeoutMs`。`sh` 本身支持超时 + `SIGKILL`，但没人用。网络半挂时 `Bun.spawnSync` 永不返回，而 `deliver` 在 Worker 退出后执行，`worker.timeoutSec` / `idleTimeoutSec` 已停止计时：任务永远 `running`，槽位不释放，`/pisa cancel` 只置 `cancel_requested` 也落不下来。
2. 首轮推送抛错被 `runTask` 的 `catch` 当成交付失败：任务判 `failed`，紧接着 `effects.cancelTask → store.dropPendingEffects` 删掉刚入队的 push 行，outbox 重试被作废，`task_effects` 里永远没有 push。
3. 建 PR / 回帖失败只走后台退避；10 次后行转 `failed`，除了一行 `console.error` 没有任何出口。任务早已 `succeeded` 并回过「✅ 完成 · 分支 …」，`/status` 显示成功——实际分支没推、PR 没建、回帖没发。

复现（本地）：

- `pushBranch` 指向一个永不回话的 `ext::` 传输：进程卡住超过 5 秒（有超时后 300ms 内被杀）。
- `delivery.push: true` + 不可达 origin：首轮 push 失败后任务 `failed`，`effects` 表为空。
- 同一 push 行连续失败 10 次：任务字段无任何变化，`/status` 与 `/pisa reconcile` 都看不出交付没落地。

## 2. 目标

- 交付阶段的每个 git/gh 调用有上限；网络半挂不会占住槽位与执行器。
- 推送没落地不判任务失败，也不丢弃已入队的动作：任务成功、交付标记未完成、outbox 继续重试。
- 重试耗尽后如实上报：任务记录留原因，只提醒一次，看板与对账能看见，并提供一条重试命令。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `delivery.timeoutSec`（默认 600 秒）；`commitAll`、`pushBranch`、`createPr`、`findPr` 透传给 `sh()` 的 `timeoutMs`，到点 SIGKILL；`CommitResult` 继承 `ShResult`，可判定 `timedOut` |
| FR-002 | `deliver` 对 outbox 的 `exec` 等待同样受该预算约束；超时不抛错，返回 `deliveryError` |
| FR-003 | `DeliveryResult.deliveryError` 与 `tasks.delivery_error`：推送未落地记「推送未完成，已入队重试」，建 PR 未落地记「PR 未创建，已入队重试」；动作成功后清空 |
| FR-004 | 推送没落地时不建 PR、不给分支 compare 链接；任务终态仍是 `succeeded`，回执追加「⚠️ 推送未完成，已入队重试（/pisa retry <任务号> 立即重试）」 |
| FR-005 | `EffectQueue.onTerminal`：行转 `failed` 时回调一次；Router 把「<动作>失败，已停止重试」写回任务，并按任务去重只提醒一次 |
| FR-006 | `/pisa status` 的已完成行带「交付未完成」标记；`/pisa reconcile` 为这类任务列出 `delivery` 缺失项与 `/pisa retry <任务号>` |
| FR-007 | `/pisa retry <任务号>`：`Store.reviveEffects` 把 `failed` 行放回 `pending`（次数与退避归零）并立即 `flush`，成功时补记 `task_effects` 并清空交付标记 |

## 4. 验收

1. 注入永不返回的 push 实现（`delivery.timeoutSec = 0.2`）：任务在超时内结束，`status=succeeded`、`deliveryError="推送未完成，已入队重试"`，`router.slots().used` 回到 0，`effects` 行仍 `pending`。
2. push 首轮抛错：任务不判 `failed`；下一轮 `flush` 成功后 `task_effects` 出现 `push` 与 `branch`，`delivery_error` 清空。
3. 连续失败到 `MAX_ATTEMPTS`：只提醒一次；任务 `delivery_error="推送失败，已停止重试"`；`/pisa status` 带「交付未完成」；`/pisa reconcile` 列出任务与 `/pisa retry <任务号>`；`dueEffects` 不再返回该行。
4. 半挂的 `git push` / 带挂死钩子的 `git commit` 在预算内返回 `timedOut=true`。
5. `bun test tests/deliver.test.ts tests/effects.test.ts tests/router.test.ts`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不做交付事务化：outbox 仍是 at-least-once + 幂等动作。
- 不改 Worker 的超时/取消语义。
- 不在 outbox 内自动重试已终止的行：重试是显式动作（`/pisa retry`）。
