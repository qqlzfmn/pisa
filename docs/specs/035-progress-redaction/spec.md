# 035 · 过程消息与审计出口脱敏

- 状态：implemented
- 关联：001（router/worker 分层）、012（命令拦截）、021（web 控制台审计）
- 依赖：无

## 1. 问题

`Router.progressLine`（`src/router.ts`）把进度文件的 `detail` 原样拼进 `🛠`/`✏️`/`⛔` 消息发给原对话。Worker 跑 `export API_KEY=…`、`curl -H "Authorization: Bearer …"` 时，凭据会出现在聊天窗口，可能在群里被继续转发；泄露一次就要轮换密钥。

`src/log.ts` 的 `SECRET_PATTERNS` 当时只有四类：Telegram bot token、`token=/password=/secret=/api_key=` 赋值、`ghp_` 类、`sk-`。Bearer、JWT、`AKIA`、`xox[baprs]-`、`github_pat_`、私钥块、URL 里的 `?key=`/`?token=` 都原样落进日志、审计与聊天。

## 2. 目标

- 出站文本统一经 `redact`：一个函数、一份规则表，不新增通知、不新增配置。
- 规则覆盖实际会遇到的凭据形态，且不误伤普通命令与文件路径。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `SECRET_PATTERNS` 增补 Bearer、JWT（`a.b.c`）、`AKIA…`、`xox[baprs]-…`、`github_pat_…`、PEM 私钥块，以及 URL 查询里的 `?token=` / `?key=` / `?secret=` / `?password=` |
| FR-002 | URL 查询参数与键值赋值规则在 `&` 处截断值，只替换凭据本身，保留后续参数 |
| FR-003 | 私钥块无 END 行时也失败关闭：从 BEGIN 抹到文本末尾 |
| FR-004 | `progressLine` 对 `tool` 与 `blocked` 的 `detail` 先 `redact` 再 `slice(0, 120)`，避免截断把密钥切成规则认不出的半截 |
| FR-005 | `AuditLog.append` 在唯一写出口对 `detail` 过 `redact`，调用方不必各自记得 |

## 4. 验收

1. `tests/log.test.ts`：七类形态（赋值、Bearer、JWT、AKIA、Slack、GitHub PAT、私钥块、URL 查询凭据）被替换成 `<redacted>`，普通文本原样；`AuditLog.append` 的 `detail` 脱敏。
2. `tests/router.test.ts`：Worker 写 `{"type":"tool","tool":"bash","detail":"export API_KEY=…"}`，IM 收到的文本含 `<redacted>` 且不含原文；`{"type":"blocked",…}` 同样断言。去掉 `progressLine` 的 `redact` 后两条用例失败。
3. `bun test tests/router.test.ts tests/log.test.ts`、`bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不在进度文件落盘前脱敏：文件只在 `.pisa/progress` 本地，脱敏点在出站处，规则调整不必重跑历史。
- 不拦截 Worker 自身使用凭据：这是执行环境的事，见 012/014-worker-env-allowlist。
