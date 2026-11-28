# 035 · 任务

- [x] `src/log.ts`：`SECRET_PATTERNS` 增补 Bearer、JWT、`AKIA`、`xox[baprs]-`、`github_pat_`、私钥块、URL 查询凭据；赋值类值域止于 `&`
- [x] `src/router.ts`：`progressLine` 的 `tool` 与 `blocked` 文本先 `redact` 再截断
- [x] `src/audit.ts`：`append` 落盘前对 `detail` 过 `redact`
- [x] `tests/log.test.ts`：8 类形态、多处、普通文本、审计落盘
- [x] `tests/router.test.ts`：`tool` 与 `blocked` 进度转发断言 `<redacted>` 且无原文
- [x] 文档：`docs/architecture.md` 出站面说明、`CHANGELOG.md` 修复条
