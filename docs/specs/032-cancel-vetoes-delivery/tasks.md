# 032 · 任务清单

| ID | 任务 | 依赖 | 验证 |
| --- | --- | --- | --- |
| T-001 | 写取消否决交付的失败测试（deliver 与 router 各两条） | 无 | `bun test tests/deliver.test.ts tests/router.test.ts` 红相 |
| T-002 | `DeliveryResult.cancelled` 与 `DeliverOptions.isCancelled`（FR-001/FR-002） | T-001 | 上述测试通过 |
| T-003 | `runTask` 按取消收尾：清工作副本、自建分支与未完成 effect（FR-003） | T-002 | router 测试断言任务 `cancelled`、无 push/pr 行 |
| T-004 | 全量回归 | T-003 | `bun test`、`bunx tsc --noEmit` |
