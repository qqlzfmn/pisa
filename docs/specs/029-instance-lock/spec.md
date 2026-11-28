# 029 · 单实例守护进程锁

- 状态：implemented
- 关联：005（中断可续）、017（outbox 幂等）、019（资源对账）

## 1. 问题

守护进程的启动路径没有任何实例互斥。同一个 `stateDir` 起第二个进程时：

1. 第二个进程正常打开同一份 `pisa.db`（WAL，无 `busy_timeout`），并执行 `recoverInterrupted()`；
2. 它看到第一个进程正在执行的 `running` 行，但自己 `active` 里没有这些任务，按 worktree + sessionId 判成 `paused` 或 `failed`；
3. 第一个进程收尾时 `transition(running → succeeded)` 被状态机拒绝，任务停在 `paused`，而分支已推、PR 已建；
4. outbox 的进程内 `inFlight` 只防本进程重复执行，两个进程会同时执行同一 `(kind,key)`；`reconcileOrphans` 也会把对方任务当孤儿。

「发送幂等」「先落库再执行」都建立在单实例前提上，第二个实例打破前提时用户看不出哪一层坏了。

复现：同一 `stateDir` 先后启动两个 `bun run src/index.ts`，预置一条 `running` 任务；第二个实例日志输出「中断任务：… 1 个标记 failed」，任务状态被改写，而第一个实例仍在运行。

## 2. 目标

- 同一 `stateDir` 同一时刻只允许一个守护进程；第二个实例立即失败退出，不写数据库、不执行恢复分流。
- 进程被 `kill -9` 时残留的锁能被下一个实例识别为陈旧并接管，不需要手工删文件。
- 锁只约束守护进程；`pisa status` / `pisa task` 等 CLI 仍可与守护进程共用数据库。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | 新增 `src/lock.ts`，导出 `acquireInstanceLock(stateDir): boolean`、`releaseInstanceLock(stateDir): void`、`instanceLockPid(stateDir): number \| null` |
| FR-002 | 锁文件为 `<stateDir>/pisa.lock`，内容为持锁进程 pid；用 `open(..., "wx")` 原子创建，避免两个进程同时写同一把锁 |
| FR-003 | 锁文件已存在时按 pid 判活：`kill(pid, 0)` 成功或 `EPERM` 视为在运行，返回 `false`；`ESRCH`、pid 解析失败视为陈旧，删除后重试一次 |
| FR-004 | `src/index.ts` 在加载配置之后、`new Store(...)` 之前取锁；取不到时输出 `[pisa] 已有实例运行中 pid=N` 并以退出码 1 结束 |
| FR-005 | 正常关停（SIGINT/SIGTERM/看护重启）在 `store.close()` 之后、`process.exit(75)` 之前释放锁；释放只删自己持有的锁，不误删接任进程的锁 |
| FR-006 | 不改变 CLI 的行为：`pisa` 子命令不与锁文件交互 |

## 4. 验收

1. `acquireInstanceLock(stateDir)` 第一次返回 `true`，同一进程第二次返回 `false`。
2. 把锁文件里的 pid 改成不存在的 pid 后，`acquireInstanceLock(stateDir)` 返回 `true`，锁文件内容换成当前 pid。
3. 锁被活进程持有时启动守护进程：退出码 1，stderr 含 `已有实例运行中 pid=N`，`<stateDir>/pisa.db` 不被创建。
4. `kill -9` 首实例后启动新实例：残留锁判陈旧并接管，输出 `ready`。
5. `releaseInstanceLock` 后可再次取锁；锁文件属于别的 pid 时不删除。
6. `bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 跨机器互斥：`stateDir` 仍在本机，锁是本地文件。
- pid 复用防御：pid 被复用给另一个活进程时按「仍在运行」处理，需要人工确认后删锁；正常关停与 `kill -9` 都不会产生该场景。
- 在数据库层加 `busy_timeout` 或迁移：单实例锁之后并发写不再发生。
