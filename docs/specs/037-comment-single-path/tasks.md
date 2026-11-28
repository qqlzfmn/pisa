# 037 · 任务

- [x] T001 `src/github.ts`：两个发帖函数去掉 `export`，唯一调用点是 `postReplyOnce` (FR-001)
- [x] T002 清理未用符号：`src/router.ts`、`src/web.ts`、`src/cli.ts`、`src/channels/cli.ts`、`src/worker.ts`、测试里的未用导入 (FR-002)
- [x] T003 `tsconfig.json` + `package.json` + `.github/workflows/ci.yml`：unused 门禁统一为同一命令 (FR-003)
- [x] T004 `tests/github-comments.test.ts`：删直接发帖用例，`postReplyOnce` 补发帖失败分支 (验收 3)
