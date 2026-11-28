# 028 · 实施计划

## D1 复用 `effects` 表，不新建通知表

`notify` 只是第四种 outbox 类型：`(kind, key)` 去重、指数退避、重启重放都已经在 `EffectQueue` 里。key 取 `<taskId>:<milestone>`，与 `push:<taskId>:<branch>`、`comment:<purpose>:…` 同一命名空间。

payload 带 `{taskId, milestone, chatId, text, link}`：`text` 在入队时定型，重试不会再读任务状态，避免补发的消息说的是旧结论。

## D2 里程碑顺序用「推迟」表达，不用重试次数

终态回执发送前查一下同任务的 `accepted` 行：仍是 `pending` 就抛 `EffectDeferred`。`EffectQueue` 对它的处理是「行留在库里、不计 attempts、不写 `last_error`、下一轮再看」，因此：

- 接单还没送到时，终态回执不会抢在前面被看到
- 接单最终转 `failed`（超过重试上限）后，终态回执照常发出，不会被永久卡住

`accepted` 是第一个里程碑，不做检查。

## D3 只有四类回执改道

`Router.notify(task, milestone, text, link?)` 是唯一入口，调 `effects.exec("notify", …)`；失败只记日志，行留在队列。命令回执、`开始执行`、进度转发仍走 `reply`，与改动前逐字一致（FR-003）。

`link` 保持既有差异：`已完成`/`评审完成`/`评审失败`/执行失败（含 worker 报错）把消息 id 绑回任务，其余不绑。

## D4 `cancelTask` 保留 notify 行

`dropPendingEffects` 增加 `keep` 参数，`EffectQueue.cancelTask` 传入 `["notify"]`：终止路径删工作副本、分支，但回执不依赖它们。否则「接单暂时没送到 → 任务随后被取消」会把接单回执一起删掉。

## D5 Telegram 冷却期明确失败

`send` 在 `sendAfter` 未到期时抛错并带上剩余秒数。`reply` 本来就有 try/catch（只记日志），行为不变；`notify` 的 handler 因此拿到 reject，进入退避重试。

## D6 验收怎么测

- `tests/router.test.ts`：首轮 429 后补发（含「终态被推迟到接单之后」）、重启补发且不重复、`progress=true` 时消息条数不变
- `tests/telegram.test.ts`：429 记录 `retry_after`、冷却期内抛错且不发请求、冷却结束后恢复
- `tests/effects.test.ts`：`EffectDeferred` 不计失败、`cancelTask` 保留 `notify`
