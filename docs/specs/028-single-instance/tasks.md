# 028 单实例锁任务

- [x] T001 `src/instance.ts`：`instanceLockPath`/`instanceLockHolder`/`acquireInstanceLock`/`releaseInstanceLock`；`wx` 创建、陈旧判定与重试 (FR-001/003/004/006)
  - 验证：`tests/instance.test.ts`
- [x] T002 `src/index.ts`：`loadConfig` 后、`new Store` 前取锁，失败打印 `已有实例运行中 pid=N` 并退出 1；关停最后释放 (FR-002/005)
  - 验证：真实进程冒烟：第二实例退出 1、DB 不变；`kill -9` 后接管并 ready；SIGTERM 退出 75 且锁删除
- [x] T003 `tests/instance.test.ts`：首次成功、第二次 false、陈旧 pid 接管、损坏锁、活跃他人 pid、释放归属 (FR-001–FR-006)
  - 验证：`bun test tests/instance.test.ts` 8 通过
- [x] T004 文档：`docs/specs/028-single-instance/`、`docs/architecture.md`、`docs/deployment.md`、`docs/operations.md`、`CHANGELOG.md`
  - 验证：`tests/docs-links.test.ts`、`tests/docs-cookbook.test.ts`、`tests/architecture-doc.test.ts` 通过
- [x] T005 `bun test` 与 `bunx tsc --noEmit` 全绿
