# 029 · 任务

- [x] `src/lock.ts`：`acquireInstanceLock` / `releaseInstanceLock` / `instanceLockPid`（FR-001–FR-003）
      验证：`tests/instance-lock.test.ts` 取锁、陈旧接管、释放用例通过
- [x] `src/index.ts`：启动取锁、占用退出 1、关停释放（FR-004、FR-005）
      验证：预置锁后 spawn 守护进程退出码 1 且不建库；`kill -9` 后新实例 `ready`
- [x] `tests/instance-lock.test.ts`（FR-002–FR-005 与验收 1–5）
- [x] 文档：`docs/specs/029-instance-lock/`、`docs/architecture.md`、`docs/operations.md`、`docs/deployment.md`、`CHANGELOG.md`（FR-006 与非目标一并说明）
