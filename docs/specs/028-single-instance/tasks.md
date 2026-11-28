# 028 · 任务

- [x] T001 实例锁模块（`src/instance-lock.ts`，FR-001/003/005）
      验证: `bun test tests/instance-lock.test.ts`
- [x] T002 启动顺序接入：先取锁再建库（`src/index.ts`，FR-001/002/004）
      验证: `bun test tests/instance-lock-daemon.test.ts`
- [x] T003 真实双实例与 `kill -9` 接管（`tests/instance-lock-daemon.test.ts`，FR-002/003）
      验证: `bun test tests/instance-lock-daemon.test.ts`
- [x] T004 文档与变更记录（`docs/specs/028-single-instance/`、`docs/architecture.md`、`CHANGELOG.md`）
      验证: `bun test tests/architecture-doc.test.ts`
- [x] T005 全量回归与类型检查
      验证: `bun test && bunx tsc --noEmit`
