# 028 单实例锁任务

- [x] T001 `src/instance.ts`：`acquireInstanceLock` / `currentInstancePid` / `releaseInstanceLock`，锁文件 `<stateDir>/pisa.lock`，`open("wx")` 抢占、pid 判活、移开核对后接管陈旧锁 (FR-1/3/4/5/6)
  - 验证：`tests/instance.test.ts` 覆盖二次拒绝、陈旧 pid、损坏内容、活进程、`kill -9` 接管、释放不误删
- [x] T002 `src/index.ts`：读配置后、建库前抢占；失败打印 `已有实例运行中 pid=N` 并退出 1；`shutdown` 释放 (FR-1/2/4)
  - 验证：端到端启动第二个实例断言退出码 1、库中 `running` 任务不变
- [x] T003 `tests/instance.test.ts`：单元 + 两个端到端场景（已有实例拒绝、`kill -9` 后接管输出 `ready`） (FR-1/2/3)
  - 验证：`bun test tests/instance.test.ts` 全绿
- [x] T004 文档：`docs/specs/028-instance-lock/`、`docs/operations.md`、`docs/deployment.md`、`docs/architecture.md`、`CHANGELOG.md`
  - 验证：`tests/docs-links.test.ts`、`tests/architecture-doc.test.ts` 通过
- [x] T005 `bun test` 与 `bunx tsc --noEmit` 无错误
