# 025 实现计划

## 架构

管理接口并入现有 Web 服务，不新增进程或端口：

- `src/mgmt.ts`：纯 Request→Response 路由，依赖 `Store`、`Router` 与一个 `dispatch` 回调。
- `src/web.ts`：在浏览器鉴权之前分流 `/state`、`/tickets*`、`/executor/pause`，复用 `ReplyBus` 与串行化。
- `src/api-client.ts`：CLI 的 HTTP 客户端与退出码映射。
- `src/health.ts`：健康码，纯函数，便于单测。
- `src/cli.ts`：管理命令；旧命令保持本地读写。

## 决策

### D1 复用 Web 服务的端口与 token

新增 `mgmt.enabled` 会制造第二套开关与 token，且 `--web` 启动时配置里仍是 `web.enabled=false`，判断容易分叉。管理接口直接复用 `web.port` 与 `web.tokenEnv`；`PISA_MGMT_URL` 只作为 CLI 侧覆盖，不改变服务监听位置。

### D2 鉴权只读请求头

浏览器控制台需要 query/cookie 才能打开页面；管理接口面向脚本，只认 `Authorization: Bearer` 与 `x-pisa-token`。两套规则在同一路由内按路径分流，比较使用 `safeEqual`。

### D3 retry 复用原任务，并把跃迁写回状态机

新建副本会留下两条审计线，还会让同一分支被并发 `worktree add`。retry 走 `store.requeue` → `transition`，并在 `ALLOWED` 登记 `failed|cancelled → queued`；`createdAt` 刷新，`sessionId/startedAt/endedAt/error/summary` 清空，`branch` 保留以便复用已有提交。

### D4 executor 暂停持久化到 meta

内存标志重启即丢，等于假接口。`Router` 构造时读 `meta["executor.paused"]`，`setExecutorPaused` 写回；`fill()` 在暂停时直接返回。暂停不终止执行中的任务。

### D5 健康码与退出码

管理命令的 `exit` 直接取健康码：`3` 配置 → `2` 部件 → `1` 需重启 → `0`。旧命令继续用 `EXIT` 常量，避免破坏既有脚本与测试。CLI 无法连接时归 `2`，缺 token/接口未启用归 `3`。

### D6 merge 的重启语义

`handleMerge` 只在 `PISA_SUPERVISED=1` 时自行退出重启。API 返回 `needsRestart` 与 `restarting`，CLI 在非看护模式以 `1` 退出，提醒调用方重启；不复制 IM 分支的 `process.exit`。

### D7 写操作统一走 Router

retry/stop 通过 `Router` 的公开方法执行，与 IM、Web 共用状态判定；create/merge 通过 `dispatch` 复用准入、幂等与回执收集。管理面不直接写表。

## 测试策略

- `tests/mgmt.test.ts`：鉴权矩阵、state/detail/logs、create 幂等、retry/stop 状态、暂停持久化与调度、四种健康码、CLI JSON 与退出码。
- 既有 `tests/web.test.ts`、`tests/cli.test.ts` 保持通过；新端点不改变旧路由。
- `tests/architecture-doc.test.ts` 强制跃迁表与 `ALLOWED` 一致。
