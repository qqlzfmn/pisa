# 035 · 任务

- [x] T001 `src/log.ts`：`SECRET_PATTERNS` 增补 Bearer、JWT、`AKIA`、`xox[baprs]-`、`github_pat_`、私钥块、URL 查询凭据；赋值规则在 `&` 截断 (FR-001/FR-002/FR-003)
- [x] T002 `Router.progressLine`：`tool` 与 `blocked` 的 `detail` 先脱敏再截断 (FR-004)
- [x] T003 `AuditLog.append`：唯一写出口统一脱敏 `detail` (FR-005)
- [x] T004 `tests/log.test.ts`（新增）与 `tests/router.test.ts`（进度转发用例）覆盖验收 1/2
- [x] T005 同步 `docs/architecture.md` 的进度回传与 `audit.ts` 描述、`docs/usage.md` 的过程消息说明
