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
- 同一任务同一代次的同一里程碑只送一次：键为 `<taskId>:<milestone>:<代次>`。
- 代次（`tasks.generation`）是任务的第几轮，放回队列时加一：requeue 后的「已放回队列」与再次取消各自拿到新键，不会被上一轮已 `done` 的行吞掉。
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
| FR-002 | Router 新增 `lifecycle(taskId, chatId, milestone, text)`，只服务四类里程碑：`accepted`（接单）、`failed`（失败）、`done`（完成/评审完成）、`cancelled`（取消）；键为 `<taskId>:<milestone>:<代次>`，代次取自任务记录，当前任务不存在时按 0 |
| FR-003 | 回执失败留在 outbox 按既有退避重试（2s 起、60s 封顶、10 次终止）；`EffectQueue.start` / `flush` 在重启后补发；同一 `(kind,key)` 已 `done` 时不再发送 |
| FR-004 | 回执发送失败不改变任务终态：失败只记日志，行留在队列 |
| FR-005 | `TelegramChannel.send` 在 429 冷却期内抛错而不是返回空回执；`retry_after` 仍记录在适配器内部；时钟可注入以便测试 |
| FR-006 | 任务失败或取消时 `dropPendingEffects` 只删交付类（`push`/`pr`/`comment`）未完成行，`notify` 行保留补发；`unfinishedEffects` 不计 `notify` |
| FR-007 | 过程消息（`watchProgress`）、`开始执行`、`取消中`、`交付未完成` 提醒、帮助/状态等回执继续走 `Router.reply`，不进队列 |
| FR-008 | `tasks` 增加 `generation`（默认 0），`Store.requeue` 每次放回队列加一；键要表达「同一次状态跃迁」，不能用同类消息的粗键 |

## 5. 非目标

- 不做事务性 exactly-once：崩溃在「通道已发出、effect 未标 done」之间时同一条会再发一次（at-least-once + 键去重）。
- 不改 webhook/触发适配层的协议级回执。
- 不给 `telegram` 之外的通道增加限流语义；其它通道 `send` 抛错同样由 outbox 重试。

## 6. 验收

1. stub 通道首轮抛 429、次轮成功：最终恰好一条回执，`effects` 行 `done`。
2. 状态落库后、发送前 kill 进程：重启 `flush` 补发一次，同一键挡住重复投递。
3. `notifications.progress=true` 时过程消息不进队列；总消息条数与改动前相同。
4. 失败与取消也落 `<taskId>:failed:<代次>` / `<taskId>:cancelled:<代次>` 行。
5. 运行中被放回队列、再运行中被取消：`已停止并放回队列` 与 `已取消` 各送达一次，`effects` 里两条键各不相同；同一代次内重复 lifecycle 只发送一次。
6. `bun test tests/router.test.ts tests/telegram.test.ts tests/effects.test.ts`、`bunx tsc --noEmit` 通过。
