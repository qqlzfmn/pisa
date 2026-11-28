# 029 · 生命周期回执的可靠投递

- 状态：implemented
- 关联：017（outbox）、028（交付可靠性）、005（崩溃恢复）
- 依赖：无

## 1. 问题

四条必须说的消息——接单、失败、完成、取消——都走 `Router.reply`（`src/router.ts`），发送失败只 `console.error` 后返回；`TelegramChannel.send`（`src/channels/telegram.ts`）在 429 冷却期内直接 `return {}`，把「没发出去」伪装成「已发送」。任务状态已落库，但人可能一条回执都没收到，也无法区分「没完成」和「完成了但没通知」。

复现（stub 通道 `send` 恒返回 `{}`）：

- `/pisa 新建 out.txt` → 任务 `succeeded`，通道被调用 3 次（接单、开始执行、完成），`effects` 表为空。
- 重启后不会补发：库里没有任何「这条回执该发」的记录。

根因两条：

1. 回执只存在于调用栈里，没有先落库，失败就无法重试。
2. 通道把「限流未发出」当成成功返回，调用方无法感知。

## 2. 目标

- 四类生命周期回执先落 outbox 行再发送；发送失败按退避重试，进程重启后补发。
- 同一任务同一里程碑同一代次只送一次：键为 `<taskId>:<milestone>:<generation>`，`generation` 落在 `tasks.generation`，每领取执行或放回队列 +1。
- 任务被放回队列后重跑/再取消是新的状态跃迁：第二次「已放回队列」与「已取消」各有自己的键，不会被上一代已 done 的行静默吞掉。
- 429 冷却期不再静默丢消息：抛错交给 outbox 重试。
- 过程消息与其它回执保持原样，不进队列；总消息条数不变，不增加注意力负担。

## 3. 用户故事

### US-1 请求者

派活后 Telegram 限流几分钟，恢复后仍然收到「已接单」和「完成」，而不是只能自己刷 `/pisa status`。

### US-2 运维

进程在回执发出前被 kill，重启后回执补发一次；不会因为重放而把同一条生命周期消息发两遍。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `OutboxKind` 增加 `notify`；payload `{taskId, chatId, text}`，结果 `{messageId}`；发送成功时按 `chatId+messageId → taskId` 落 `task_messages`，回复该消息仍可续跑 |
| FR-002 | Router 新增 `lifecycle(taskId, chatId, milestone, text)`，只服务四类里程碑：`accepted`（接单）、`failed`（失败）、`done`（完成/评审完成）、`cancelled`（取消）；键为 `<taskId>:<milestone>:<tasks.generation>`，代次在 `Store.claimQueued` 与 `Store.requeue` 各 +1，表达「同一次状态跃迁」而不是「同一类消息」 |
| FR-003 | 回执失败留在 outbox 按既有退避重试（2s 起、60s 封顶、10 次终止）；`EffectQueue.start` / `flush` 在重启后补发；同一 `(kind,key)` 已 `done` 时不再发送 |
| FR-004 | 回执发送失败不改变任务终态：失败只记日志，行留在队列 |
| FR-005 | `TelegramChannel.send` 在 429 冷却期内抛错而不是返回空回执；`retry_after` 仍记录在适配器内部；时钟可注入以便测试 |
| FR-006 | 任务失败或取消时 `dropPendingEffects` 只删交付类（`push`/`pr`/`comment`）未完成行，`notify` 行保留补发；`unfinishedEffects` 不计 `notify` |
| FR-007 | 过程消息（`watchProgress`）、`开始执行`、`取消中`、`交付未完成` 提醒、帮助/状态等回执继续走 `Router.reply`，不进队列 |

## 5. 非目标

- 不做事务性 exactly-once：崩溃在「通道已发出、effect 未标 done」之间时同一条会再发一次（at-least-once + 键去重）。
- 不改 webhook/触发适配层的协议级回执。
- 不给 `telegram` 之外的通道增加限流语义；其它通道 `send` 抛错同样由 outbox 重试。

## 6. 验收

1. stub 通道首轮抛 429、次轮成功：最终恰好一条回执，`effects` 行 `done`。
2. 状态落库后、发送前 kill 进程：重启 `flush` 补发一次，同一键挡住重复投递。
3. `notifications.progress=true` 时过程消息不进队列；总消息条数与改动前相同。
4. 失败与取消也落 `<taskId>:failed:<代次>` / `<taskId>:cancelled:<代次>` 行。
5. queued → 运行 → requeue → 运行 → cancel：两条 `accepted` 行（接单、已放回队列）键不同，第二次取消也落自己的 `cancelled` 行，`channel.send` 收到两次对应文本；同一代次内重复 `exec` 同一键仍只发送一次。
6. `bun test tests/router.test.ts tests/telegram.test.ts tests/effects.test.ts`、`bunx tsc --noEmit` 通过。

## 7. 修订 · 幂等键加代次

原键 `<taskId>:<milestone>` 只表达「同一类消息」，不区分「同一次状态跃迁」：

- queued → 运行 → requeue：Worker 退出后任务回到队列，回执「已停止并放回队列」仍是 `accepted`，命中开头的已 done 行，`exec()` 直接返回旧结果，人收不到确认。
- 放回队列后再次取消：`cancelled` 命中上一轮的已 done 行，同样被静默吞掉。

修正：`tasks.generation` 记状态代次，`Store.claimQueued`（领取执行）与 `Store.requeue`（放回队列）各 +1；`lifecycle()` 的键改为 `<taskId>:<milestone>:<generation>`。同一代次内重复调用仍只发送一次（outbox 的 `(kind,key)` 去重不变），跨代次的同类回执是不同的行。
