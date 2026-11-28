# 028 · 生命周期回执的投递保证

- 状态：implemented
- 关联：013（副作用账本）、017（外部动作 outbox）

## 1. 问题

「接单 / 失败 / 完成 / 取消」这四句话是请求者唯一能确认任务走向的信号，但它们走的是同步 `channel.send`：

- `Router.reply`（`src/router.ts`）发送失败时只 `console.error` 就 `return`，没有任何地方记下「这句话还没送到」。
- `TelegramChannel.send` 在 429 冷却期内直接 `return {}`，调用方拿到的是空回执，被当成送达。

结果：任务状态已经落库，回执可能一句都没到。请求者只能自己刷 `/pisa status`，也分不清「没完成」和「完成了但没通知」。

复现：

- 假通道第一次 `send` 抛 429：`已接单 · t_x` 只出现在日志里，`effects` 表没有任何行，进程重启也不会补发。
- `TelegramChannel` 先收到一次 429（`retry_after: 30`），冷却期内的第二次 `send` 返回 `{}` 且没有发出任何 HTTP 请求。

## 2. 目标

- 四类生命周期回执必须送到，且同一任务同一里程碑只送一次
- 发送前进程崩溃，重启后补发；重复投递被键挡住
- 过程消息（`notifications.progress`）不进队列，消息条数与改动前一致

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `effects` 新增 `notify` 类型，key 为 `<taskId>:<milestone>`，milestone ∈ `accepted`/`failed`/`done`/`cancelled`，落库后再发送 |
| FR-002 | 里程碑按序送达：终态回执（`failed`/`done`/`cancelled`）不越过仍待补送的 `accepted` |
| FR-003 | 只有 `Router.reply` 的四类生命周期回执改走队列；命令回执、进度消息保持同步发送 |
| FR-004 | 送达回执带 `messageId` 且需要绑定时写 `task_messages`，「回复这条消息即续跑」不变 |
| FR-005 | `TelegramChannel` 在 429 冷却期内发送必须抛错，不能返回空回执冒充送达 |
| FR-006 | 任务失败或取消时丢弃未完成 effect，但保留 `notify` 行：它不依赖工作副本，仍要补送 |
| FR-007 | 里程碑等待前序送达时不消耗重试次数（`EffectDeferred`），不计失败、不写 `last_error` |

## 4. 非目标

- 不给命令回执（`/pisa status`、`/pisa help` 等）做投递保证：它们是即时问答，丢了下一次命令即可重问
- 不做多段长消息的原子送达：分段发送中途失败会整条重试，可能重复已送出的前几段；生命周期回执都在 3800 字以内，单段发出

## 5. 验收

1. 假通道首轮抛 429、次轮成功：接单与完成各恰好一条，两条 `effects` 行 `done`
2. 状态落库后、发送前进程退出：重启后补发一次，重复 `flush` 不再发送
3. `notifications.progress=true`：过程消息不进队列，总消息条数与改动前相同
4. `bun test` 与 `bunx tsc --noEmit` 通过
