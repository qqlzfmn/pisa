# 029 · 实施计划

## 1. 结构

新增 `src/lock.ts`（约 80 行），只依赖 `node:fs` 与 `node:path`：

- `instanceLockPath(stateDir)`：`<stateDir>/pisa.lock`。
- `instanceLockPid(stateDir)`：读文件解析正整数 pid，其余返回 `null`。
- `alive(pid)`：`process.kill(pid, 0)`；`EPERM` 算存活，`ESRCH` 算退出。
- `acquireInstanceLock(stateDir)`：`mkdir -p` 后 `openSync(file, "wx")` 写当前 pid；`EEXIST` 时读 pid，活进程返回 `false`，陈旧/坏内容删掉重试一次；重试仍冲突返回 `false`（并发接管时只有 wx 成功者拿到锁）。
- `releaseInstanceLock(stateDir)`：仅当文件 pid 等于当前进程时删除。

`src/index.ts` 接线：

- `loadConfig` 之后、`new Store(...)` 之前取锁；失败打印 `[pisa] 已有实例运行中 pid=N`，`process.exit(1)`。
- `shutdown()` 中 `store.close()` 之后释放锁，再 `process.exit(75)`，看护重启时不会因为残留锁互相等待。

## 2. 验证点

| 步骤 | 验证 |
| --- | --- |
| 取锁/重复取锁 | 单测：第一次 `true`、第二次 `false`、锁文件 pid 为当前进程 |
| 陈旧锁 | 单测：写入已退出子进程的 pid 后返回 `true`，内容换成当前 pid；坏内容同理 |
| 释放 | 单测：释放后可再取；锁属于别的 pid 时不删 |
| 守护进程拒绝 | 单测：预置活 pid 锁，spawn 守护进程，退出码 1、stderr 含 pid、`pisa.db` 不存在 |
| 端到端 | 手工：两个实例同 `stateDir`，第二个退出 1 且任务状态不变；`kill -9` 首实例后新实例 `ready` |

## 3. 文档

- `docs/architecture.md` 模块表补 `lock.ts`。
- `docs/operations.md` 的 `stateDir` 说明补锁文件与单实例约束。
- `docs/deployment.md` 故障表补「已有实例运行中」一行。
- `CHANGELOG.md` 记一条修复。
