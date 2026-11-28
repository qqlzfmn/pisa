# 034 · 回帖 skipped 也记账本

- 状态：implemented
- 关联：006（回帖隐藏标记）、013（副作用账本）、017（outbox effects）
- 依赖：无

## 1. 问题

回帖 effect 由 `Router.commentEffect` 执行：`postReplyOnce` 先在讨论串里找隐藏标记，命中返回 `skipped`。原实现只把 `posted` 写进 `task_effects`，`skipped` 不写。

崩溃窗口正好落在「GitHub 已发出」与「记账」之间时：评论已经存在，账本却是空的。重试走同一 effect 键，拿到 `skipped`（标记命中），永远补不上这笔账。结果是：

- `rewind` 只按账本 `kind='comment'` 列不可撤销项（`src/rewind.ts`），看不到这条评论，预览与执行都漏掉它；
- `reconcile` 同样只能按账本对账，对不上。

## 2. 目标

- 「动作已经存在」与「动作刚执行」一样是事实，两者都落账本。
- 重试路径不再产生孤儿副作用：一次发帖无论经过几次重试，账本里恰好一条 `comment` 行。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `commentEffect` 在 `postReplyOnce` 返回 `posted` 或 `skipped` 时都写 `store.effect(taskId, "comment", "<repo>#<n>", "<PR\|Issue> 回帖")` |
| FR-002 | 写账本只在 `ok:true` 后发生；列表检查或发帖失败仍抛错，不写账本 |
| FR-003 | 幂等由 `task_effects` 的 `(task_id, kind, target)` 主键 `INSERT OR REPLACE` 保证：posted 后重试拿 skipped 也只留一行 |

## 4. 验收

1. `tests/github-comments.test.ts`：预置带本任务隐藏标记的机器人评论（走 `skipped`）→ 任务成功后 `store.effectsOf(task.id)` 含 `["comment", "o/r#12", "PR 回帖"]`。
2. 同一测试：`planRewind` 的 `irreversible` 列出 `已发 o/r#12 评论（PR 回帖），无法撤回`。
3. `bun test tests/github-comments.test.ts tests/rewind.test.ts`、`bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 回帖内容变更后重新记账（同一任务同一用途只会有一条评论，标记不变）。
- 撤销时删除评论：GitHub 评论无法撤回，账本只用于预告知。
