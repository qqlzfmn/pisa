# 028 · 方案

## 1. 结构

```
src/index.ts
  ├─ loadConfig
  ├─ acquireInstanceLock(stateDir)   ← 先于一切 DB 与分流
  │    ├─ 成功：process.once("exit", release)
  │    └─ 失败：stderr「已有实例运行中 pid=N」→ exit 1
  ├─ new Store(stateDir/pisa.db)
  └─ recoverInterrupted …
```

| 文件 | 职责 |
| --- | --- |
| `src/instance-lock.ts` | `acquireInstanceLock` / `releaseInstanceLock` / `readInstanceLockPid` / `instanceLockPath` |
| `src/index.ts` | 读取配置后立刻取锁；持有者存在时不建库直接退出 |
| `tests/instance-lock.test.ts` | 单元：重复获取、陈旧 pid、非法内容、释放归属 |
| `tests/instance-lock-daemon.test.ts` | 集成：真实双实例、`kill -9` 接管 |

## 2. 锁文件

- 路径：`<stateDir>/pisa.pid`，内容是持有者 pid 的十进制文本。
- 排他创建用 `open(..., "wx")`：创建与写入原子，避免 `exists + write` 的竞态。
- 陈旧判定：读 pid → `process.kill(pid, 0)`。成功或 `EPERM` 视为存活；`ESRCH`、非法内容、文件不存在视为陈旧。
- 接管：删除陈旧文件后回到排他创建；删除前重读内容与判定时一致才删，降低误删刚被他人重建的锁。
- 循环上限 5 次：他人持续抢占或无法删除时返回失败，由调用方报错退出。

## 3. 释放

`process.once("exit")` 中调用 `releaseInstanceLock`：覆盖 `process.exit(1)`、`process.exit(75)`（看护重启）与异常退出。`kill -9` 不触发，靠陈旧判定。释放前校验文件内容仍是本进程 pid，不删接管者的锁。

## 4. 测试策略

- 单元测试直接调用 `acquireInstanceLock`：同一进程第二次返回 `false`；用 `Bun.spawnSync` 拿到一个已退出进程的 pid，写入锁文件后应接管。
- 集成测试写临时 `pisa.config.json`，真实 `bun src/index.ts`：
  - 第一个实例 ready 后插入一条 `running` 任务（模拟正在执行）；
  - 第二个实例退出码 1，stderr 带第一个的 pid，任务仍 `running`；
  - `kill -9` 第一个后第三个实例 ready，并把这行分流为 `paused`（证明接管后正常走 `recoverInterrupted`）。
- 不做时钟等待：按 stdout 出现 `ready` 推进。
