# 032 · 任务清单

## 测试先行

- [x] T001 `tests/effects.test.ts`：永挂 handler 的用例（红相） (FR-001, FR-002, FR-003)
      验证：改动前 `bun test tests/effects.test.ts` 该用例超时失败
- [x] T002 `tests/router.test.ts`：回执永挂的用例（红相） (FR-003, FR-006)
      验证：改动前 `bun test tests/router.test.ts` 该用例超时失败

## 实现

- [x] T003 `src/effects.ts`：`EFFECT_TIMEOUT_MS` 与 `EffectQueueDeps.timeoutMs`；`run()` 用 `Promise.race` 加截止时间，超时走既有失败路径 (FR-001, FR-002, FR-003, FR-004)
- [x] T004 `src/channels/telegram.ts`：`api()` 带 `AbortSignal.timeout()`，`getUpdates` 用 45 秒长轮询预算 (FR-005)

## 文档与回归

- [x] T005 `docs/architecture.md`（`effects.ts` 模块行、outbox 说明）、`CHANGELOG.md` 修复条目
- [x] T006 `bun test` + `bunx tsc --noEmit`；重点 `bun test tests/effects.test.ts tests/router.test.ts tests/telegram.test.ts`
