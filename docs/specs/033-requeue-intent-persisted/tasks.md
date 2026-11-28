# 033 · 任务清单

| ID | 任务 | 依赖 | 验证 |
| --- | --- | --- | --- |
| T-001 | 写重启分流的失败测试：requeue 后重启应为 queued，cancel 后重启仍为 cancelled | 无 | `bun test tests/router.test.ts -t "放回队列意图落库"` 红相（requeued 字段缺失 / 任务变 cancelled） |
| T-002 | `tasks.requeue_requested` 列、迁移与 `Store.requestRequeue` / `isRequeueRequested`（FR-001/002/004） | T-001 | 上述测试通过 |
| T-003 | `recoverInterrupted` 按意图分流并返回 `requeued`，启动日志同步（FR-005/006） | T-002 | router 测试断言 `{ requeued: 1, ... }` 与 `queued` |
| T-004 | 删除进程内 `pendingRequeue`，取消覆盖回队意图，关停不丢意图（FR-003/007） | T-002 | 现有回执测试与关停测试通过 |
| T-005 | 全量回归 | T-004 | `bun test`、`bunx tsc --noEmit` |
