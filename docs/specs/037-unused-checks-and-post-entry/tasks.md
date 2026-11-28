# 037 · 任务

- [x] T001 `src/github.ts`：`postComment` / `postIssueComment` 去掉 `export` 并注明只给 `postReplyOnce` 用 (FR-001)
- [x] T002 `src/router.ts`：删掉两个裸发帖函数的 import、未用的 `PrPayload`/`PushPayload` 与三处 `channel` 解构 (FR-001/FR-003)
- [x] T003 `src/worker.ts` 删 `OmpWorker`；`src/cli.ts` 删 `boolField`；`src/channels/cli.ts` 删 `stopped` 字段 (FR-002/FR-003)
- [x] T004 测试清理：`tests/capabilities.test.ts`、`tests/github-comments.test.ts`、`tests/rewind.test.ts` 的未用绑定；直接调裸发帖的用例改为经 `postReplyOnce` 断言失败原样返回 (FR-003, 验收 3)
- [x] T005 `tsconfig.json` 打开两个开关；`package.json` 的 `typecheck` 显式带开关；CI 类型检查步骤改跑 `bun run typecheck`，同步 `tests/repo-ops.test.ts` 的步骤断言 (FR-004, 验收 1/4)
- [x] T006 验证：`bunx tsc --noEmit`、`bun run typecheck`、`bun test` 全绿
