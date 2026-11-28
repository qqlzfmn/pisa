# 025 任务

- [x] T001 规格与计划（US-1..3、FR-001..015）
- [x] T002 `ALLOWED` 登记 `failed|cancelled → queued`，`store.requeue` 走 `transition`（FR-004）
  - 验证：`bun test tests/mgmt.test.ts -t retry`
- [x] T003 `Router.retryTask/stopTask/executorPaused/setExecutorPaused`，`fill()` 尊重暂停（FR-004..006）
  - 验证：暂停后队列保持 `queued`，恢复后被认领
- [x] T004 `src/health.ts` 健康码 0/1/2/3（FR-010）
- [x] T005 `src/mgmt.ts`：`/state`、`/tickets`、`/tickets/:id`、`retry|stop|merge|rewind|logs`、`/executor/pause`（FR-001..006, 011..012）
- [x] T006 Web 路由分流，请求头鉴权（FR-009）
- [x] T007 `src/api-client.ts` 与 CLI 命令、`--json`、退出码（FR-007..008, 013..014）
- [x] T008 测试各退出码与越权（FR-008..009）
- [x] T009 文档：跃迁表、退出码表、operations CLI（FR-008, 010）
- [x] T010 全量测试与类型检查
  - 验证：`bun test` 448 pass / 0 fail；`bunx tsc --noEmit` 无报错
