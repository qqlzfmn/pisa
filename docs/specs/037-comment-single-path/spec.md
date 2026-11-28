# 037 · 单一回帖出口与 unused 门禁

- 状态：implemented
- 关联：006（回帖隐藏标记）、017（outbox effects）、034（skipped 记账）
- 依赖：无

## 1. 问题

回帖有两条路径：幂等的 `postReplyOnce`（先查标记再发）与直接发帖的 `postComment` / `postIssueComment`。后者非幂等，却被 `src/router.ts` 导入；下一次改回帖的人很容易顺手调用它，绕开标记，重试就产生重复评论。dsh 的发送幂等要求回帖只有一条路径。

同类残留：`src/worker.ts` 的 `export const OmpWorker = Worker` 是纯兼容别名，全仓无引用。另有 14 处未使用的声明，`bunx tsc --noEmit --noUnusedLocals --noUnusedParameters` 才报，默认编译不拦，于是残留长期留在仓库。

## 2. 目标

- 回帖只有 `postReplyOnce` 一个出口；`gh pr|issue comment` 只在这一处调用。
- 未使用符号在 CI 编译期失败，不依赖人工 grep。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `postComment` / `postIssueComment` 收窄为 `src/github.ts` 模块私有，只有 `postReplyOnce` 调用；`src/router.ts` 不再导入 |
| FR-002 | 删除 `OmpWorker` 别名、`src/web.ts` 的 `QUEUE_PRIORITIES`、`src/cli.ts` 的 `boolField`；`src/channels/cli.ts` 的 `stopped` 在 data 回调里生效（stop 后不再派发消息）；删除 `src/worker.ts` 多余的 `Capabilities` 类型导入与 `src/router.ts` 三处未用的 `channel` 解构 |
| FR-003 | tsconfig 打开 `noUnusedLocals` / `noUnusedParameters`；`package.json` 的 `typecheck` 显式带这两个开关；CI 类型检查跑 `bun run typecheck`，与本地同一份命令 |

## 4. 验收

1. `bunx tsc --noEmit` 零报错，include 覆盖 `src`、`extensions`、`tests`。
2. `grep -rn 'OmpWorker' src tests extensions` 为空；`grep -rn 'postComment\|postIssueComment' src` 只剩 `src/github.ts` 3 处（两个定义 + `postReplyOnce` 内调用）。
3. `bun test` 全绿；`postReplyOnce` 用例覆盖发帖失败返回错误的分支。

## 5. 非目标

- 不改回帖正文格式与隐藏标记，不动 006/034 的行为。
- 不引入 ESLint：unused 检查由 tsc 承担。
