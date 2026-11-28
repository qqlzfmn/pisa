# 036 · 实施任务

- [x] T001 `src/types.ts`：`Task.mode`/`priority`/`queuePriority` 去可选；新增 `SettlePatch`（FR-001/FR-002）
  - 验证：`bunx tsc --noEmit` 列出所有缺失字段的 Task 构造点
- [x] T002 `src/store.ts`：`transition` 改用 `SettlePatch`，列映射 `Record<keyof SettlePatch, string>`；`insertTask` 去掉三个 `??` 兜底（FR-002/FR-003/FR-004）
  - 验证：`tests/types.test.ts` 两条 `@ts-expect-error` 被消费
- [x] T003 入口缺省收口：`Router.enqueue` 的 `msg.mode ?? "work"`、CLI `newCliTask` 补齐 `mode`/`queuePriority`（FR-001）
  - 验证：`tests/cli.test.ts`、`tests/router.test.ts` 通过
- [x] T004 删读侧兜底：`status.ts`、`web.ts`、`cli.ts` 的 `?? "normal"`（FR-004）
  - 验证：`tests/web.test.ts`、`tests/control-center.test.ts` 通过
- [x] T005 新增 `tests/types.test.ts`：编译期契约 + 运行时静默丢弃证据 + 落库列正常写入（FR-005）
  - 验证：`bun test tests/types.test.ts`
- [x] T006 测试夹具补齐必填字段（18 个测试文件的 Task 构造）
  - 验证：`bun test`、`bunx tsc --noEmit`
