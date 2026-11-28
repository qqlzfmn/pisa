# 024 · 方案

## 1. 结构

```
pisa CLI ──HTTP(x-pisa-token)──> 127.0.0.1:<web.port>
                                   ├─ /state
                                   ├─ /tickets/:id
                                   ├─ /tickets/:id/{retry,stop}
                                   ├─ /executor/pause
                                   └─ /api/*（既有 Web 控制台）
                                        │
                                        └─ Router / Store（唯一状态机）
```

管理 API 挂在既有 Web 服务器上，不新开端口。CLI 只在管理命令里发 HTTP；`task` / `continue` / `cancel` 等既有命令继续读写 SQLite，保持兼容。

## 2. 模块

| 文件 | 职责 |
| --- | --- |
| `src/mgmt.ts` | 管理 API 共享类型、执行器暂停状态、CLI HTTP 客户端 |
| `src/web.ts` | 管理路由、请求头鉴权、`restartRequired` 计算 |
| `src/router.ts` | `fill` / `drainOnce` 读取执行器暂停状态 |
| `src/cli.ts` | 管理命令与退出码映射 |
| `src/audit.ts` | 新增 `retry`、`executor.pause` 动作 |
| `tests/mgmt-api.test.ts` | 路由、鉴权、重试/停止/暂停 |
| `tests/mgmt-cli.test.ts` | CLI JSON 输出与 0/1/2/3 退出码 |

## 3. 关键决策

### 管理路由与 Web 控制台同一进程

复用 `createWebApp`，只新增路由。好处是 token、127.0.0.1 绑定、审计、Router 装配都只有一份；坏处是管理 API 依赖 `web.enabled`，因此未配置时 CLI 退 3（待配置），而不是偷偷读库。

### 新路由只认请求头

`/api/*` 保留查询参数、Bearer、专用头、cookie 四种方式，页面才能用 cookie。`/state`、`/tickets/*`、`/executor/*` 只接受 `x-pisa-token` 或 Bearer，避免 token 出现在 URL 与日志里。

### 执行器暂停写入 meta

暂停是操作者的设置，不是进程内存状态。`meta.executor.paused=1` 后 Router 的 `fill` 不再认领排队任务；进程重启后仍暂停。显式 `resume` / `retry` 仍可拉起单个任务。

### 重试分两类

- `paused`：工作副本与上下文都还在，就地恢复。
- `failed` / `cancelled`：有分支时按 `continue` 新建任务，继承分支与上下文；没有分支时按原需求新建任务。
- `queued` / `running` / `succeeded` / `rewound`：409，避免重复执行。

### CLI 退出码两套并存

既有 `task` / `wait` 等命令的 0–5 是 agent 契约，不改。管理命令使用 0 正常、1 需重启、2 部件错误、3 待配置。两套语义在帮助与部署文档里分节说明。

## 4. 风险

- **双入口**：管理 API 与 SQLite 都能改状态。管理写操作全部经 Router/Store，状态机仍是 `Store.transition`，没有第二套跃迁。
- **CLI 依赖 Web 开启**：未配置时退 3 并给出启用方法，不静默降级到读库。
- **重启判定**：`restartRequired` 用配置文件 mtime 与 Web 应用启动时间比较；保存后到重启前为 true，重启后自动为 false。

## 5. 验证

- `tests/mgmt-api.test.ts`：鉴权、`/state`、`/tickets`、retry/stop、executor pause。
- `tests/mgmt-cli.test.ts`：真实 HTTP 服务 + CLI，覆盖 0/1/2/3。
- `bun test`、`bunx tsc --noEmit`。
