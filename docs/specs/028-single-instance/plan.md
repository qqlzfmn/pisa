# 028 单实例锁方案

1. `src/instance.ts`：锁文件路径、pid 解析、存活判定（`kill(pid, 0)`，`EPERM` 算活着）、`wx` 原子创建、陈旧删除重试、只删自己的释放。
2. `src/index.ts`：`loadConfig` 后立即拿锁，失败打印持有者并退出 1；`shutdown` 在 `store.close()` 后释放。
3. `tests/instance.test.ts`：首次/第二次、陈旧 pid、损坏文件、活跃他人 pid、释放归属、stateDir 自动创建。
4. 真实进程验证：两个守护进程同 `stateDir`；第二份退出 1 且 DB 不变；`kill -9` 后第三份接管并 ready；SIGTERM 后锁释放、退出 75。
5. 文档：本规格、`docs/architecture.md`（cli 职责、模块表、已知限制、索引）、`docs/deployment.md`（退出码、数据目录、排障）、`CHANGELOG.md`。

顺序：模块 → 入口接线 → 单测 → 真实进程冒烟 → 文档。
