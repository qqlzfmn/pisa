# 028 · 任务清单

## 队列

- [x] T001 `src/effects.ts`：`notify` 类型、`NotifyPayload`、`EffectDeferred` (FR-001, FR-002, FR-007)
      验证：`bun test tests/effects.test.ts`
- [x] T002 `Store.dropPendingEffects(taskId, keep)` 与 `EffectQueue.cancelTask` 保留 `notify` 行 (FR-006)
      验证：`bun test tests/effects.test.ts`

## 接入

- [x] T003 `Router`：注册 `notify` 处理器、`notify()` 入口，四类生命周期回执改道 (FR-001~004)
      验证：`bun test tests/router.test.ts`
- [x] T004 `TelegramChannel.send`：冷却期抛错 (FR-005)
      验证：`bun test tests/telegram.test.ts`

## 文档与回归

- [x] T005 `docs/architecture.md`：outbox 类型、回执投递保证、数据库表说明
- [x] T006 `CHANGELOG.md` 修复条目
- [x] T007 `bun test` + `bunx tsc --noEmit` 全量通过
