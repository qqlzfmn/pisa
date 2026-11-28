# 029 · 任务清单

## 回执入队

- [x] T001 `src/effects.ts`：`notify` kind、`NotifyPayload`、结果 `{messageId}` (FR-001)
- [x] T002 `src/router.ts`：注册 `notify` handler（发送 + 记消息映射）、`lifecycle()` 帮助函数 (FR-001, FR-002)
      验证：`tests/router.test.ts`「生命周期回执：经 outbox 送达且只送一次」
- [x] T003 `src/router.ts`：接单、失败（评审/仓库未配置/工作副本/Worker/交付）、完成（任务/评审）、取消（评审与 `cancelTask`）改为 `lifecycle()` (FR-002, FR-004)
      验证：`tests/router.test.ts` 既有失败/取消/完成用例保持通过

## 通道与队列

- [x] T004 `src/channels/telegram.ts`：冷却期抛错、`retry_after` 用注入时钟 (FR-005)
      验证：`tests/telegram.test.ts`「429 冷却期内抛错」
- [x] T005 `src/store.ts`：`dropPendingEffects` 保留 `notify`、`unfinishedEffects` 不计 `notify` (FR-006)
      验证：`tests/effects.test.ts`「生命周期回执与交付动作的生命周期不同」

## 噪声与文档

- [x] T006 过程消息与其它回执不进队列；新增测试断言 outbox 只有两条生命周期行、总消息数不变 (FR-007)
- [x] T007 `docs/architecture.md`、`docs/domain.md`、`CHANGELOG.md` 同步
- [x] T008 `bun test` + `bunx tsc --noEmit`

## 幂等键加代次

- [x] T009 `src/store.ts`、`src/types.ts`、`src/router.ts`：`tasks.generation`（`claimQueued`/`requeue` 各 +1），`lifecycle()` 键改为 `<taskId>:<milestone>:<generation>` (FR-002)
      验证：`tests/router.test.ts`「放回队列后重跑再取消：新一代回执各有独立键，不被上一代吞掉」
