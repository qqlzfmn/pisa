# 032 · outbox 单行执行截止时间

- 状态：implemented
- 关联：017（outbox）、028（交付超时）、029（生命周期回执）
- 改进项：`idempotency-r33:idempotency-1`
- 依赖：无

## 1. 问题

outbox 的每一行都是外部动作，但执行本身没有上限，只有交付的 push/pr 包了 `within()` 预算，回帖与生命周期回执完全没有。

1. `EffectQueue.run()`（`src/effects.ts`）直接 `await handler`；`flush()` 串行逐行 await。网络半开时 handler 永不 settle：`inFlight` 里那条 Promise 永不落地，`flush()` 的 `flushing` 锁一直为 `true`，此后所有到期行都不再重试——回帖、回执全部静默停摆。
2. `Router.lifecycle()` 在 `runTask` 把任务写进终态之后 `await effects.exec()`。回执挂住时 `runTask` 不返回，`active` 里那条记录不删，槽位被占死到进程重启：任务已 `succeeded`，人既收到不完成回执，队列也不再领新任务。
3. `TelegramChannel.api()`（`src/channels/telegram.ts`）用裸 `fetch`，没有 signal；挂住的连接不会自己结束，每次重试都再挂一条。

复现（改动前，`bun run` 临时脚本）：

- 注册一个 `push` handler，其中一个 key 永挂：第一次 `flush()` 3 秒不返回；第二次 `flush()` 立刻返回 `{done:0, failed:0}`（`flushing` 锁卡死）；同批另一条到期行一直是 `pending`，从不执行。
- 通道 `send` 对「完成」回执永挂：任务状态 `succeeded`，`drain` 5 秒不返回，`router.slots().used` 停在 1。

根因：单行执行没有截止时间，超时不是一个状态；锁与槽位都跟着那个永不落地的 Promise 走。

## 2. 目标

- 单行外部动作有截止时间，到点按一次失败收尾（`attempts+1`、退避、到次数上限转 `failed`），不改变退避与终止策略。
- 一条挂住的行不拖住队列：`flush()` 在截止时间内返回，同批其它到期行照常执行，之后那时行仍能重试。
- 回执挂住不占槽位：`runTask` 在截止时间内收尾，`active` 清空，下一轮 `fill` 仍能领取任务。
- 通道调用有请求上限，挂住的连接不会无限堆积。

## 3. 用户故事

### US-1 求助者 / 运维

Telegram 或网络半开时，一条发不出去的回执最多让队列停摆一个截止时间，不会让整台 pisa 静默停止派活；完成回执没送达仍然可以在恢复后补发。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `EffectQueue` 每行执行有截止时间（默认 30 秒），可由 `EffectQueueDeps.timeoutMs` 注入（测试用更小的值） |
| FR-002 | 到点未返回按一次失败处理：`attempts+1`、`next_at = now + effectBackoff(attempts)`、`last_error` 记超时；达到 `MAX_ATTEMPTS` 时与普通失败一样转 `failed` 并触发 `onTerminal` |
| FR-003 | 超时后释放该行的 `inFlight` 条目与 `flushing` 锁；该行到期后仍会被 `flush` 重新执行，同批其它行不受影响 |
| FR-004 | `flush` 保持到期顺序串行执行与单轮 20 条上限；单轮总时长上界为 `FLUSH_BATCH × 截止时间` |
| FR-005 | `TelegramChannel` 的每次 API 调用带请求超时（默认 30 秒；`getUpdates` 长轮询 45 秒，覆盖服务端 30 秒等待）；超时按调用失败抛错，交给 outbox 退避重试和轮询退避 |
| FR-006 | 任务终态与回执解耦不变：回执失败（含超时）只记日志，任务状态不因此改变 |

## 5. 非目标

- 不做 exactly-once：超时按失败重试，动作本身仍需幂等（沿用 017 的 at-least-once 约定）；挂住的 handler 超时之后才成功时，其结果被丢弃，行按失败留在库里。
- 不改 `flush` 的串行模型与 20 条上限。
- 不给 `Router.reply` 的即时消息（过程消息、帮助、状态）加超时：它们不进队列，通道侧的请求上限（FR-005）已经覆盖 Telegram 连接挂死。

## 6. 验收

1. `tests/effects.test.ts`：注册永挂的 handler，`flush()` 在 2 倍截止时间内返回 `{done:0, failed:1}`；该行 `attempts=1`、`next_at` 前移；同批另一条到期行 `done`；到期后同一行能再次执行。
2. `tests/router.test.ts`：回执 handler 永挂时 `runTask` 在截止时间内结束，`router.slots().used` 回到 0，下一轮 `fill` 仍能领取新任务。
3. `bun test tests/effects.test.ts tests/router.test.ts tests/telegram.test.ts`、`bunx tsc --noEmit` 通过。
