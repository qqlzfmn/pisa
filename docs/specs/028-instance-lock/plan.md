# 028 · 方案

## 1. 结构

```
src/index.ts  main()
   │ loadConfig() → stateDir
   │ acquireInstanceLock(stateDir) ──false──> 打印 pid · exit 1（不碰数据库）
   ▼
new Store(stateDir/pisa.db) → recoverInterrupted() → … → ready
   │
   ▼ shutdown()（退出码 75）→ releaseInstanceLock()
```

- 锁文件 `<stateDir>/pisa.lock`，内容 `<pid>\n`：人能直接 `cat`，日志能直接引用。
- 判活只看 pid：`process.kill(pid, 0)` 成功或 `EPERM` 即活；`ESRCH` 或内容非法即陈旧。
- 崩溃恢复不依赖释放：`kill -9` 后锁还在，下一次启动按 pid 判陈旧接管。

## 2. 并发安全

| 竞态 | 处理 |
| --- | --- |
| 两个进程同时创建锁 | `open("wx")` 只有一个成功，另一个走已存在分支 |
| 两个进程同时判旧锁陈旧 | 各自把旧锁 `rename` 到带自身 pid 的临时名；只有一个能挪走，另一个 `ENOENT` 重试。挪到的内容与读到的旧内容不一致时说明挪错了（拿到别人刚建的新锁），放回原位并退出 |
| 释放与接管交错 | `releaseInstanceLock` 只删内容 pid 等于自己的锁，别人接管后不会误删 |

## 3. 模块

| 文件 | 职责 |
| --- | --- |
| `src/instance.ts` | 锁文件路径、pid 读取、判活、抢占/接管/释放 |
| `src/index.ts` | 读配置后抢占；失败打印并退出 1；关停时释放 |
| `tests/instance.test.ts` | 单元：二次拒绝、陈旧 pid、损坏内容、活进程持锁、`kill -9` 接管、释放；端到端：第二个实例退出码与「不写库/不恢复」、`kill -9` 后输出 `ready` |

## 4. 测试策略

- 用真实子进程冒充「另一个实例」：子进程调用同一个 `acquireInstanceLock` 后挂起，父进程断言 false；`kill -9` 后断言 true。
- 端到端用临时目录放 `pisa.config.json`（`loadConfig` 从 cwd 向上查找），先种一条 `running` 任务，再启动第二个 `src/index.ts`，断言退出码 1、消息含 pid、任务仍是 `running`。
- 接管用例：`kill -9` 首实例后启动新实例，读到 stdout 的 `[pisa] ready` 为止。

## 5. 风险

- 启动失败路径（缺 token、无通道）在拿锁之后退出，留下自己的 pid；进程已死，下一次启动会判陈旧接管，不影响可用性。
- `shutdown` 的注册点在 `await channel.start()` 之后（既有行为），CLI 通道阻塞在 stdin 时 SIGTERM 走默认终止、不释放锁；陈旧接管覆盖这条路径。
