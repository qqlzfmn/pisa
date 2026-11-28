# 028 · 任务清单

- [x] `src/config.ts`：`delivery.timeoutSec`（默认 `DEFAULT_DELIVERY_TIMEOUT_SEC=300`）
- [x] `src/config-edit.ts`：配置投影、补丁校验与 `EditableDelivery.timeoutSec`
- [x] `src/effects.ts`：`timeoutMs`（构造与单次调用覆盖）、`watchTerminal`、`watchDone`、`retryNow`
- [x] `src/git.ts`：`commitAll`/`pushBranch`/`createPr`/`findPr` 接受 `timeoutMs`，同步子进程超时由 SIGKILL 生效
- [x] `src/deliver.ts`：`DelivererDeps.push` 钩子；push/pr 失败转 `DeliveryResult.deliveryError`，动作留在队列
- [x] `src/store.ts`：`tasks.delivery_error` 列与迁移、`markDeliveryError`、`clearDeliveryError`、`undeliveredEffects`、`requeueEffects`
- [x] `src/router.ts`：队列超时、终止提醒、完成清理、成功跃迁写 `deliveryError`、回执追加提醒、`reconcile --retry`
- [x] `src/status.ts`、`src/cli.ts`：`/status` 的「交付未完成」标记与 `/show` 的交付行
- [x] `src/reconcile.ts`：`delivery` 差异项与重试提示
- [x] `pisa.config.example.json`、`docs/architecture.md`、本规格
- [x] `tests/deliver.test.ts`、`tests/effects.test.ts` 覆盖三条验收
