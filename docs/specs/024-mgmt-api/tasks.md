# 024 · 任务

- [ ] `src/mgmt.ts`：执行器暂停状态、管理状态/票据类型、CLI HTTP 客户端
- [ ] `src/web.ts`：`GET /state`、`GET /tickets/:id`、`POST /tickets/:id/retry|stop`、`POST /executor/pause`
- [ ] `src/web.ts`：管理路由只接受请求头 token；`restartRequired` 按配置文件 mtime 计算
- [ ] `src/router.ts`：`fill` 与 `drainOnce` 尊重执行器暂停
- [ ] `src/cli.ts`：`run`、`merge`、`rewind`、`retry`、`stop`，`logs --json`，`status --json` 管理模式
- [ ] `src/cli.ts`：管理退出码 0/1/2/3
- [ ] `src/audit.ts`：新增 `retry`、`executor.pause`
- [ ] `tests/mgmt-api.test.ts`：接口与越权
- [ ] `tests/mgmt-cli.test.ts`：JSON 与退出码
- [ ] `docs/operations.md`、`docs/deployment.md`、`CHANGELOG.md` 更新
- [ ] 验证：`bun test`、`bunx tsc --noEmit`
