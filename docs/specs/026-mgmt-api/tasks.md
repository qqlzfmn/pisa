# 026 · 任务

- [x] T001 执行器暂停状态模块（`src/executor.ts`，FR-006/NFR-003）
      验证: `bunx tsc --noEmit`
- [x] T002 Router 增加 retry/stop/executor 控制并让 `fill()` 尊重暂停（FR-004/005/006）
      验证: `bun test tests/router.test.ts`
- [x] T003 管理路由与鉴权（FR-001/002/003/007）
      验证: `bun test tests/mgmt.test.ts`
- [x] T004 CLI 管理命令、JSON 输出与四档退出码（FR-008/009）
      验证: `bun test tests/mgmt.test.ts`
- [x] T005 审计动作与文档（FR-001/009）
      验证: `bun test tests/docs-cookbook.test.ts`
- [x] T006 全量回归与类型检查
      验证: `bun test && bunx tsc --noEmit`
