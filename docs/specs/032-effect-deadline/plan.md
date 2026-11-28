# 032 · 实施计划

## D1 截止时间放在 `EffectQueue`，不散落到调用方

`deliver.ts` 已经有 `within()`，但那是「调用方等不了」的预算：超时后动作继续在 outbox 里跑。这次要解决的是「动作本身挂住」，只有队列知道一行在跑、跑多久、失败怎么记，所以截止时间必须在 `run()` 里。

放在调用方（Router/通道）会重复三份，还会漏掉 comment/notify；放在队列里所有 kind 一次覆盖。

## D2 超时复用既有失败路径

`run()` 用 `Promise.race([handler(payload), 截止 Promise])`，超时的 Promise 以 `Error("<kind>:<key> 超过 <ms>ms 未返回")` 拒绝，进入已有的 `catch`：

- `failEffect(attempts+1, nextAt = now + effectBackoff(attempts), terminal = attempts >= MAX_ATTEMPTS)`
- 转 `failed` 时照旧触发 `onTerminal`（任务记录写「交付未完成/已停止重试」）

不新增状态、不新增字段：超时就是一次失败，退避与终止策略与 017/028 完全一致。

## D3 超时后不再写库

`run()` 在超时分支就抛出了，`completeEffect` 不会被 late success 调用；`Promise.race` 已订阅 handler，late reject 不会变成未处理拒绝。handler 超时之后才成功时其结果被丢弃，行按失败等退避重试——与 017「at-least-once + 动作幂等」的约定一致。

`inFlight` 的清理挂在 `dispatch()` 的 `.finally`，`run()` 在截止时间落地，所以条目按预期释放；`flushing` 锁在 `flush()` 的 `finally` 释放。

## D4 `flush` 保持串行

同一任务的多条回执（如重启后一次性补发）需要按到期顺序发出，串行是现状也是语义。代价是单轮最坏 `20 × 30s`，但已经是有界停摆，不再需要并发化补偿；并发还会让两条回执乱序。

## D5 通道请求超时

`TelegramChannel.api(method, body, timeoutMs)` 用 `AbortSignal.timeout()` 挂到 `fetch` 的 `signal`。默认 30 秒，`getUpdates` 传 45 秒（服务端长轮询 30 秒 + 余量），否则长轮询会被自己掐断。超时即抛错，交给 outbox 退避与轮询退避，连接不会无限堆积。

## D6 测试

- `tests/effects.test.ts`：永挂 handler + 同批正常行；断言 `flush` 在 2 倍截止时间内返回、计数、`attempts/next_at`、`inFlight` 释放（到期后重试能成功）。
- `tests/router.test.ts`：通道对「完成」回执永挂，队列注入小截止时间；断言 `drain` 在预算内返回、任务 `succeeded`、`slots().used === 0`、第二次派活仍能领取并收尾。
- `tests/telegram.test.ts`：既有桩不受影响（`signal` 不参与断言）；`bunx tsc --noEmit` 保证 `AbortSignal.timeout` 类型可用。
