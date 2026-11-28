# 028 · 单实例锁

- 状态：implemented
- 关联：005（中断可续）、017（Outbox）、019（资源对账）
- 依赖：`src/instance.ts`、`src/index.ts`

## 1. 问题

守护进程启动时没有实例锁，全仓没有 pid/lock 文件。两个进程可以指向同一个 `stateDir`，共享同一个 `pisa.db`（WAL，未设 `busy_timeout`）。

后果由「第二个进程启动」直接触发：

1. B 启动时 `recoverInterrupted()` 看到 A 正在执行的 `running` 行，而 B 的 `active` 表是空的，按 worktree + sessionId 把任务判成 `paused`（或 `failed`）。
2. A 收尾时 `transition(running → succeeded)` 被状态机拒绝（`src/types.ts` 的 `ALLOWED`），任务停在 `paused`，但分支已推、PR 已建。
3. scheduler 的 `claimEvent` 能兜住重复事件，但 effects 的 inFlight 只在进程内，comment/pr 的幂等键在双进程下会同时执行；`reconcileOrphans` 也会把对方进程的任务当孤儿处理。

单实例是「发送幂等」「先落库再执行」的前提。多实例悄悄打破该前提，而用户看不出是哪一层坏了。

改动前复现（直接驱动真实 `Store` / `Router`，脚本已删）：

```
A 入队并 claim 为 running，建 worktree、写 sessionId
B 用同一 DB 构造 Router，B recoverInterrupted() → { paused: 1 }
A 完成任务后 transition(running → succeeded) → false
最终状态：paused，而 A 的交付已经发生
```

## 2. 目标

- 同一 `stateDir` 只允许一个守护进程；第二个实例立刻失败，不碰数据库、不跑启动恢复。
- 失败信息能直接定位到持有者：`已有实例运行中 pid=N`，退出码 1。
- 进程被 `kill -9` 后留下的锁不阻塞下一次启动：持有者不存在时判陈旧并接管。
- 正常关停（退出码 75）释放锁，下一个实例无需等陈旧判定。

## 3. 语义

锁文件 `<stateDir>/pisa.lock`，内容是一行持有者 pid。

| 情况 | 行为 |
| --- | --- |
| 无锁 | `O_EXCL` 原子创建并写入自己的 pid，启动继续 |
| 锁存在且 pid 活着 | 获取失败，打印持有者 pid，退出码 1 |
| 锁存在但 pid 不存在（`ESRCH`） | 判陈旧，删除后重试创建 |
| 锁内容不是合法 pid（空文件、写坏） | 判陈旧，删除后重试创建 |
| pid 存在但属于其他用户（`EPERM`） | 视为活着，获取失败 |
| 关停 | `store.close()` 之后释放；只删除 pid 等于自己的锁 |

获取在 `new Store()` 之前完成，因此第二个实例不写库、不执行 `recoverInterrupted()`，也不占用端口。

同时启动的竞争由 `wx` 创建保证只有一个赢家；双方都看到陈旧锁时，有限重试（3 轮）后仍抢不到就按「已有实例」失败，交给调用方打印当前持有者。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | 新增 `src/instance.ts`：`acquireInstanceLock(stateDir)`、`instanceLockHolder(stateDir)`、`releaseInstanceLock(stateDir)`、`instanceLockPath(stateDir)` |
| FR-002 | `src/index.ts` 在 `loadConfig` 之后、`new Store` 之前获取锁；失败打印 `[pisa] 已有实例运行中 pid=N` 并 `process.exit(1)` |
| FR-003 | 陈旧判定：pid 非正整数、文件不可解析，或 `process.kill(pid, 0)` 抛 `ESRCH`；`EPERM` 视为活着 |
| FR-004 | 锁创建使用 `O_EXCL`（`wx`）；已存在且判陈旧时用 `rename` 把锁挪到旁路文件再判定，确认仍是陈旧锁后删除并重试创建，最多 5 轮；抢到的是别人刚建的活锁则放回并让道 |
| FR-005 | 关停路径 `store.close()` 之后调用 `releaseInstanceLock`；只删除内容等于当前进程 pid 的锁 |
| FR-006 | `stateDir` 不存在时先递归创建（与数据库、worktrees 的落点一致） |

## 5. 非目标

- 不支持多个守护进程共享同一 `stateDir`：需要并行就拆 `stateDir`（不同配置文件）。
- 不给 CLI 管理命令加锁：`pisa task/status/cancel/...` 是短命令，不跑启动恢复与调度，WAL 下可只读或短暂写入。
- 不解决 pid 复用：锁里只有 pid，被无关进程复用时视为占用；停掉该进程后锁可接管。
- 不改数据库连接参数（`busy_timeout` 等）。

## 6. 验收

1. 第二个实例以同一 `stateDir` 启动：退出码 1，输出含 `已有实例运行中 pid=N`；`pisa.db` 大小与 mtime 不变。
2. `kill -9` 首实例后，锁文件残留；新实例接管并正常打印 `[pisa] ready`。
3. 正常关停（SIGTERM，退出码 75）后锁文件被删除。
4. `tests/instance.test.ts`：首次获取成功；同进程第二次返回 false；把锁 pid 改成刚退出的子进程 pid 后返回 true；损坏锁按陈旧处理；活着的其它 pid 被拒绝；释放只删自己的锁。
5. `bun test` 与 `bunx tsc --noEmit` 通过。
