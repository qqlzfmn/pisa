# 035 · 出站消息统一脱敏

- 状态：implemented
- 关联：001（Router–Worker 闭环）、020（验证输出脱敏）、034（outbox 回执）
- 依赖：无

## 1. 问题

`redact` 是唯一的凭据替换入口，但只覆盖 4 类形态（bot token、`token=`/`password=` 赋值、`ghp_` 类、`sk-`），且只有任务日志与 Worker 摘要用了它。

Worker 跑 `export API_KEY=…` 或 `curl -H "Authorization: Bearer …"` 时：

- `Router.progressLine` 把 bash `detail` 原样转发到 IM，密钥进聊天窗口，可能已被转发到群里；
- `AuditLog.append` 原样落 `detail`，`audit.log` 留下明文；
- Bearer、JWT、`AKIA`、`xox[baprs]-`、`github_pat_`、URL 里的 `?token=`、`-----BEGIN … PRIVATE KEY-----` 在以上出口都匹配不到。

## 2. 目标

- 每一个出站面（任务日志、审计、过程消息）共用同一份替换规则。
- 新增形态一次泄露就要轮换密钥的，都在规则里。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `SECRET_PATTERNS` 增补 Bearer、JWT（`eyJ` 三段）、`AKIA`、`xox[baprs]-`、`github_pat_`、私钥块（到 `-----END … PRIVATE KEY-----` 或行尾）、URL 查询里的 `token=`/`key=`/`secret=`/`password=` |
| FR-002 | 赋值类规则的值只吃到空白或 `&`，URL 后面的其它参数保留 |
| FR-003 | `Router.progressLine` 转发 `tool`、`blocked` 文本前过 `redact`（先脱敏再截断） |
| FR-004 | `AuditLog.append` 落盘前对 `detail` 过 `redact`，`recent()` 读回已是脱敏值 |

## 4. 验收

1. `tests/log.test.ts`：8 类形态（bot、Bearer、JWT、AKIA、Slack、PAT、私钥块、URL 凭据）被替换；同一行多处都替换；普通命令文本不变；`AuditLog` 落盘与读回的 `detail` 已脱敏。
2. `tests/router.test.ts`：进度文件写入含 `API_KEY=<真实值>` 的 `tool` 行与含 Bearer 的 `blocked` 行，channel 收到的文本含 `<redacted>` 且不含原文。
3. `bun test tests/router.test.ts tests/log.test.ts`、`bun test`、`bunx tsc --noEmit` 通过。

## 5. 非目标

- 不新增通知、不改配置项；脱敏是纯函数替换，不判断上下文真伪。
- 不改交付阶段的敏感文件扫描（`src/deliver.ts` 已有自己的清单）。
