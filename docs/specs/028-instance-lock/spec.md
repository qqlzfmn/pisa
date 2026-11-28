# 028 · 单实例锁

- 状态：implemented
- 关联：005-crash-resume（中断恢复）、017-outbox-effects（外部动作幂等）
- 改进项：idempotency-r53 / idempotency-4

## 1. 问题

启动没有实例锁：两个进程可以指向同一个 `stateDir`、共用同一份 `pisa.db`。

- 后启动的进程执行 `recoverInterrupted()`，看到前者正在 `running` 的任务、而自己的 `active` 表里没有，于是判成 `paused`（或 `failed`）；
- 前者收尾时 `running → succeeded` 被状态机拒绝，任务停在 `paused`，而分支已推、PR 已建；
- 两个进程同时领取事件与执行外部动作：`claimEvent` 只能兜住一部分，`inFlight` 只在本进程内，幂等键在双进程下会并发；
- `reconcileOrphans` 也会把对方正在执行的任务当成孤儿。

根因不是某条 SQL，而是「同一 stateDir 只有一个进程」这个隐含前提被打破，且用户看不出哪一层坏了。

## 2. 目标

- 第二个实例在同一 `stateDir`/数据库上启动时，明确失败，不写库、不执行恢复
- 崩溃（`kill -9`）留下的锁按 pid 判陈旧，新实例自动接管
- 失败信息直接说清「已有实例运行中 pid=N」，不需要翻日志推断

## 3. 方案

- `src/instance.ts` 提供 `acquireInstanceLock(stateDir)` / `currentInstancePid(stateDir)` / `releaseInstanceLock(stateDir)`，锁文件 `<stateDir>/pisa.lock`，内容是持有者 pid。
- 抢占用 `open(..., "wx")`：创建即持有，原子。
- 遇到已存在的锁：读 pid，`process.kill(pid, 0)` 判活（`EPERM` 也算活）。活着就返回 false；不存在或内容损坏视为陈旧。
- 接管陈旧锁用「移开并核对内容」：`rename` 到临时名后比对内容与读到的旧锁一致才删除，否则说明挪走的是并发启动者刚建的新锁，放回原位并让位。避免两个进程同时判陈旧时互删。
- `src/index.ts` 在读配置之后、`new Store()` 之前抢占；失败打印 `[pisa] 已有实例运行中 pid=N` 并以退出码 1 退出。
- 关停（`shutdown`，退出码 75）释放锁；`kill -9`、未捕获异常等直接消失的路径不释放，由下一次启动按 pid 陈旧接管。

## 4. 需求

| 编号 | 需求 |
| --- | --- |
| FR-1 | 同一 `stateDir` 的第二个实例退出码 1，输出含 `已有实例运行中 pid=N` |
| FR-2 | 第二个实例不打开数据库、不执行 `recoverInterrupted`、不修改任何任务状态 |
| FR-3 | 首实例被 `kill -9` 后，残留锁按「pid 不存在」判陈旧，新实例接管并正常输出 `ready` |
| FR-4 | 正常关停释放锁；锁不属于自己时不删除 |
| FR-5 | 并发启动时最多一个进程拿到锁；陈旧接管不误删他人刚建立的锁 |
| FR-6 | `stateDir` 不存在时先创建再落锁，行为与原来的建库一致 |

## 5. 验收

- 直接调用 `acquireInstanceLock(stateDir)`：第一次 true，第二次 false；把锁文件里的 pid 改成不存在的 pid 后返回 true。
- 活着的子进程持锁：`acquireInstanceLock` 返回 false，`currentInstancePid` 等于子进程 pid；`kill -9` 后返回 true。
- 端到端：同一个 `stateDir` 已有实例时启动 `src/index.ts`，退出码 1、stderr 含「已有实例运行中 pid=N」、库中 `running` 任务保持 `running`。
- 端到端：首实例被 `kill -9` 后启动新实例，stdout 出现 `[pisa] ready`。
- `bun test` 全绿，`bunx tsc --noEmit` 无输出。

## 6. 非目标

- 不做跨主机/网络文件系统的锁（pid 只在同一台机器上有意义）。
- 不给 `cli.ts` 的查询与管理命令加锁：它们不是长期实例。
- 不处理 pid 复用导致的「陈旧锁看起来还活着」：概率低，且误拒启动比双实例安全。
