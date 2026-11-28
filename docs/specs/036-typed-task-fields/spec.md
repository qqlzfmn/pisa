# 036 · Task 字段与 transition 的落库契约

- 状态：implemented
- 关联：001（router/worker 分层）、033（回队意图落库）
- 依赖：无

## 1. 问题

`Task.mode` / `Task.priority` / `Task.queuePriority` 标成可选，但 `toTask`（`src/store.ts`）从 DB 读出的每一行都有具体值。可选带来的直接后果是读侧到处兜底：`?? "normal"`、`mode === "review"` 散在 `src/router.ts`、`src/web.ts`、`src/cli.ts`、`src/status.ts`。新增分支忘写兜底，review 任务就被当成 work 静默建分支、走交付——评审任务本不应建分支、不交付。

更硬的问题是 `Store.transition`：签名声明 `patch: Partial<Omit<Task,'id'|'status'>>`，实现只认 14 个真实列。传 `mode`、`queuePriority`、`generation`、`mandate`、`capabilities` 编译期放行，运行期被 `for` 循环过滤掉，却照样返回 `true`。类型说支持、实现不支持，调用方以为写进去了。

## 2. 目标

- `Task` 上「建任务时必须定死」的字段不再可选，读侧无兜底可写。
- `transition` 的 patch 只收真实落库的列；写错字段编译失败，而不是静默丢弃。

## 3. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `Task.mode` / `Task.priority` / `Task.queuePriority` 去掉 `?`；`toTask` 与 `insertTask` 保证总有具体值，入口缺省只在建任务处解析一次（`Router` 的 `msg.mode ?? "work"`、`msg.queuePriority ?? "normal"`，CLI 的 `priority: init.priority ?? "normal"`） |
| FR-002 | 新增 `SettlePatch`（`src/types.ts`）：只列 `transition` 真正会写的 14 列，三种状态值按列的真实可空性声明 |
| FR-003 | `Store.transition` 第三参改为 `SettlePatch`；列映射以 `Record<keyof SettlePatch, string>` 声明，漏写一列编译期报错 |
| FR-004 | 删除读侧兜底：`status.ts` 的 `taskJson`/状态板、`web.ts` 队列接口与快照、`cli.ts` 状态输出、`store.ts` 的 `insertTask` |
| FR-005 | `tests/types.test.ts` 用 `// @ts-expect-error` 断言 `transition(id,'succeeded',{generation:1})` 与 `{mode:'review'}` 编译失败，并用绕过类型的调用证明运行时确实什么都没写 |

## 4. 验收

1. `bunx tsc --noEmit`：两条 `@ts-expect-error` 均被消费（未命中会报 TS2578）。
2. `tests/types.test.ts`：未知键调用返回 `true` 但 `generation` 仍为 0、`mode` 仍为 `work`；落库列（`branch`/`summary`/`prUrl`/`startedAt`/`endedAt`）照常写入。
3. `bun test` 全绿；review 任务不建分支、不交付的既有断言（`tests/github-review.test.ts`）不变。

## 5. 非目标

- 不在 `transition` 里加运行期未知键校验：类型闸门在 CI 拦，运行期不再重复判断。
- 不改状态机：`ALLOWED` 与 `canTransition` 原样。
