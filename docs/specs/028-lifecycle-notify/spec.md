# 028 · 生命周期回执进 outbox

- 状态：implemented
- 关联：017（外部动作 outbox）、005（崩溃恢复）、001（状态机）

## 1. 问题

「接单 / 失败 / 完成 / 取消」四句话是必须说的：任务状态已落库，但说这句话的那一步不在 outbox 里。

- `Router.reply`（`src/router.ts` 的 `reply`）失败只打一行日志就 `return`，消息没了。
- `TelegramChannel.send` 在 429 冷却期内直接 `return {}`，调用方拿到空回执，以为发过了；冷却期由同一文件 `api()` 里的 `retry_after` 设置。

复现（首轮 429、次轮不发请求）：

```
first send threw: Telegram sendMessage: Too Many Requests
second send result: {} fetch calls: 1
```

结果：任务可能已经完成，但人一条回执都没收到，只能自己刷 `/pisa status`，而且没法区分「没完成」与「完成了但没通知」。

## 2. 目标

- 四类生命周期回执先落 outbox 再发，同一 `(任务, 节点)` 只发一次
- 发送失败（网络抖动）与通道冷却（429）都不丢：留在队列里等，重启后继续
- 顺序确定：同一任务里接单必须先于终态
- 过程消息（`notifications.progress=true`）行为不变，不进队列

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `effects` 新增 `notify` 类型，key=`<taskId>:<milestone>`，`milestone ∈ accepted/failed/done/cancelled` |
| FR-002 | 行按 `seq` 排序：accepted=1、终态=2；更大的行在更小的行未完成前推迟，不抢先 |
| FR-003 | 只有四类生命周期回执走 outbox；`开始执行`、进度推送、命令回执仍直接发送 |
| FR-004 | 通道 429 冷却期内抛可重试错误（带 `retryAfterMs`），不再静默返回空回执 |
| FR-005 | 可重试错误与顺序等待都按「推迟」处理：不增 `attempts`，只挪 `next_at`；真正的发送错误仍按 2s 起的指数退避重试 |
| FR-006 | 任务失败或取消时只丢弃依赖工作副本的 effect（push/pr/comment），`notify` 留在队列 |
| FR-007 | 发送成功且该节点需要绑定（失败/完成/取消）时，把消息 id 写进 `task_messages`，回复它仍可续跑 |
| FR-008 | `Router.flushEffects()` 暴露一轮重放，启动时 `EffectQueue.start()` 立即重放 |

## 4. 非目标

- 不为过程消息、命令回执建 outbox：它们不是「必须说」的那一句，失败只记日志
- 不做跨通道的送达保证（Web `ReplyBus` 只在内存里，没有外部失败面）
- 不改命令语法与看板

## 5. 验收

1. 通道首轮 429、次轮成功：最终恰好一条回执，`effects` 行 `done`，`attempts` 为 0
2. 状态落库后进程中断：重启后 `flushEffects()` 补发一次，同 key 重复投递被挡住；接单先于完成
3. `notifications.progress=true` 时过程消息照常发，但队列里只有接单与终态两行
4. `bun test`、`bunx tsc --noEmit` 通过
