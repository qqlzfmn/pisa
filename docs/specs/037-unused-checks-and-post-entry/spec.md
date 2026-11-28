# 037 · 未用检查与回帖出口收敛

- 状态：implemented
- 改进项：`quality-r37:quality-4`
- 关联：006（回帖隐藏标记）、017（outbox effects）、034（skipped 也记账）
- 依赖：无

## 1. 问题

`bunx tsc --noEmit --noUnusedLocals --noUnusedParameters` 改动前报 13 条：

```
src/channels/cli.ts(8,11): 'stopped' is declared but its value is never read.
src/cli.ts(118,10): 'boolField' is declared but its value is never read.
src/router.ts(20,69): 'PrPayload' is declared but its value is never read.
src/router.ts(20,85): 'PushPayload' is declared but its value is never read.
src/router.ts(27,3): 'postComment' is declared but its value is never read.
src/router.ts(28,3): 'postIssueComment' is declared but its value is never read.
src/router.ts(527,25): 'channel' is declared but its value is never read.   // 1091、1672 同
src/worker.ts(8,8): 'Capabilities' is declared but its value is never read.
tests/capabilities.test.ts(13,10): 'DEFAULT_GUARD_POLICY' ...
tests/github-comments.test.ts(1291,11): 'workdir' ...
tests/rewind.test.ts(2,22): 'mkdirSync' ...
```

两类问题：

- 死代码与孤儿绑定：`boolField`、`CliChannel.stopped`（只写不读）、三处解构出的 `channel`、测试里未用的导入与变量。
- 回帖有两个出口：`src/github.ts` 导出的 `postComment` / `postIssueComment` 直接发帖、不做幂等检查，`src/router.ts` 还 import 着它们；真正在用的只有 `postReplyOnce`（查隐藏标记后才发）。下一个人改回帖时很容易顺着 import 直接调裸函数，绕开标记造出重复评论。`src/worker.ts` 的 `export const OmpWorker = Worker` 是纯兼容别名，全仓无引用。

`tsconfig.json` 没打开 `noUnusedLocals` / `noUnusedParameters`，CI 与 `typecheck` 脚本因此看不见这些残留。

## 2. 目标

- 回帖只有一个对外出口：`postReplyOnce`；裸发帖函数留在 `github.ts` 内部，模块外不可见。
- 删掉无引用的兼容别名与死变量，不留孤儿导入。
- 未用检查成为默认闸门：类型检查命令即可拦住新增的死绑定。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `postComment` / `postIssueComment` 不再导出，只在 `postReplyOnce` 内调用；`src/router.ts` 不再 import 它们 |
| FR-002 | 删除 `src/worker.ts` 的 `OmpWorker` 别名 |
| FR-003 | 删除 `src/cli.ts` 的 `boolField`、`CliChannel` 的 `stopped` 字段、`router.ts` 三处未用的 `channel` 解构，以及测试里未用的绑定 |
| FR-004 | `tsconfig.json` 打开 `noUnusedLocals` 与 `noUnusedParameters`；`package.json` 的 `typecheck` 显式带这两个开关，CI 调 `bun run typecheck` |

## 4. 验收

1. `bunx tsc --noEmit` 零报错（含 `tests/` 与 `extensions/`）。
2. `grep -rn 'OmpWorker' src tests extensions` 为空；`grep -rn 'postComment\|postIssueComment' src` 只剩 `src/github.ts` 的三处（两个定义 + `postReplyOnce` 内调用），`src/router.ts` 为 0。
3. `bun test` 全绿；`postReplyOnce` 的失败路径仍把 `gh` 错误原样返回，PR 与 Issue 各只发一次。
4. CI 的「类型检查」步骤运行 `bun run typecheck`，与本地同一份命令。

## 5. 非目标

- 不引入 lint 或新增依赖：只打开 TypeScript 自带的两个开关。
- 不改回帖内容、标记格式与 outbox 记账。
