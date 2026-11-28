# 028 · 任务清单

## 超时

- [x] T001 `src/git.ts`：`stagedFiles`/`commitAll`/`pushBranch`/`createPr`/`findPr` 接受 `timeoutMs`；`CommitResult` 继承 `ShResult` (FR-001)
      验证：`tests/deliver.test.ts` 的 ext:: 半挂推送与挂死 pre-commit 钩子用例
- [x] T002 `src/config.ts`：`delivery.timeoutSec`（默认 `DEFAULT_DELIVERY_TIMEOUT_SEC = 600`） (FR-001)
- [x] T003 `src/deliver.ts`：`within()` 给 outbox 等待加预算，`DelivererDeps.push` 可注入 (FR-002, FR-003)
      验证：`tests/deliver.test.ts`

## 失败语义

- [x] T004 `src/types.ts` + `src/store.ts`：`DeliveryResult.deliveryError`、`tasks.delivery_error` 列与迁移、`setDeliveryError` (FR-003)
- [x] T005 `src/deliver.ts`：推送失败/超时不再抛出，返回 `deliveryError`；未推送时不建 PR、不给 compare 链接 (FR-004)
- [x] T006 `src/effects.ts`：`EffectTerminalError`、`onTerminal` 订阅，行转 `failed` 时回调一次 (FR-005)
- [x] T007 `src/router.ts`：交付结果写 `succeeded.deliveryError`、回执追加警告；`onTerminal` 写回任务并去重提醒 (FR-004, FR-005)
      验证：`tests/router.test.ts` 的四个交付用例

## 可见性与重试

- [x] T008 `src/status.ts`：已完成行标「交付未完成」 (FR-006)
- [x] T009 `src/reconcile.ts`：`delivery` 类缺失项，`formatReconcile` 附 `/pisa retry <任务号>` (FR-006)
- [x] T010 `src/store.ts` + `src/router.ts` + `src/config.ts`：`reviveEffects`、`/pisa retry <任务号>` 命令 (FR-007)
      验证：`tests/effects.test.ts`、`tests/router.test.ts`

## 文档与回归

- [x] T011 `docs/architecture.md` 交付/收尾、`docs/usage.md` 命令表、`pisa.config.example.json`、`CHANGELOG.md`
- [x] T012 `bun test` + `bunx tsc --noEmit`
