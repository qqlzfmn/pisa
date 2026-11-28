# 028 · 交付超时与失败语义

- 状态：implemented
- 关联：017（outbox）、019（对账）、005（崩溃恢复）

## 1. 问题

交付在 Worker 退出后执行，此时 `worker.timeoutSec` / `idleTimeoutSec` 的计时已经停止。`commitAll`、`pushBranch`、`createPr`、`findPr` 都走 `sh()` 且未传超时，网络半挂时 `deliver` 永不返回：任务永远 `running`、槽位不释放，`/pisa cancel` 只置 `cancel_requested` 而落不下来。

失败语义的两头也不一致：

- 首轮推送抛错被 `runTask` 的 catch 判 `failed`，紧接着 `effects.cancelTask` → `dropPendingEffects` 删掉刚入队的推送行，outbox 重试作废；
- 建 PR、回帖失败只走后台退避，10 次后 `status=failed` 仅 `console.error`；任务早已 `succeeded` 并回过「✅ 完成」，实际分支没推、PR 没建，`/status` 显示成功，账本里也看不到 push。

复现（临时测试，已删）：把仓库 origin 指向不存在的远端，开 `delivery.push`：任务落 `failed`，`effects` 表为空，回执是「失败」而不是「交付未完成」。

## 2. 目标

- 交付阶段单次外部动作有超时上限，网络半挂不会占死槽位
- 推送/建 PR 失败不把成功的任务判失败，动作留在 outbox 退避重试
- 任务记录能回答「交付完成没有」：回执、`/status`、`/show`、`/pisa reconcile` 都从同一份记录读
- 超过重试上限只提醒一次，并给出可执行的重试命令

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `delivery.timeoutSec`（默认 300，≤0 表示不限）：`commitAll`、`pushBranch`、`createPr`、`findPr` 都以它作为子进程超时（SIGKILL），`EffectQueue` 的同名超时兜住注入的异步处理器；超时按失败处理，行留在 `effects` 等退避重试 |
| FR-002 | `DelivererDeps` 增加 `push` 钩子，测试可注入挂起或抛错的实现 |
| FR-003 | 推送失败或超时不抛给 `runTask`：任务照常 `succeeded`，`deliveryError` 写「推送未完成，已入队重试」，effect 行保持 `pending` |
| FR-004 | 建 PR 失败同理：`deliveryError` 写「PR 未创建，已入队重试」，本轮退回 `compare` 链接 |
| FR-005 | `tasks.delivery_error` 是唯一提醒字段；`/status` 最近完成行带「交付未完成」，`/show` 显示原因与重试命令 |
| FR-006 | 推送/建 PR 补齐（含重启后的重放）后清空 `delivery_error`；仍有未完成交付动作时保留 |
| FR-007 | 连续失败到 10 次终止，任务记录更新一次并在原对话提醒一次；重复失败不重复打扰 |
| FR-008 | `/pisa reconcile [任务号] --retry` 把未完成的 push/pr 改回立即到期的 `pending` 并跑一轮 flush；不碰分支、工作副本、PR |

## 4. 非目标

- 不重试本地提交失败：`commitAll` 抛错仍判任务 `failed`，因为它不依赖网络且无幂等键
- 不改回帖的超时语义：`comment` 失败只退避，不进入「交付未完成」
- 不做人工死信队列：终止行由 `--retry` 重新入队

## 5. 验收

1. 注入永不返回的 push 钩子、`delivery.timeoutSec=0.2`：任务在 2s 内结束，`succeeded`，`deliveryError=推送未完成，已入队重试`，`slots().used=0`，effects 行 `pending`、`attempts=1`
2. push 首轮抛错：任务不判 `failed`，`deliveryError` + 行 `pending`；下一轮 flush 成功，`task_effects` 出现 `push/origin` 与 `branch`
3. 连续失败到 `MAX_ATTEMPTS`：任务记录只有一条提醒，`/status` 带「交付未完成」，`/pisa reconcile <任务号>` 列出该任务并提示 `--retry`，`dueEffects` 不再选中该行
4. `bun test` 与 `bunx tsc --noEmit` 通过
