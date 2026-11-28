# 036 · 任务清单

- [x] T001 复现：跨前缀一致性测试先行（retry/cancel 404、rewind 确认不一致、merge 字段不一致、未知动作 404、缺 confirm 不拦）
- [x] T002 `src/web.ts` 建 `ACTIONS` 表与 `actionResponse` 分派；删除 `taskAction` 与两段重复分支（FR-001~004）
- [x] T003 `rewindResponse`/`mergeResponse` 去掉按前缀传参的确认开关，方法校验放进 handler（FR-003）
- [x] T004 任务详情共用 `detailResponse`，两个前缀只差外层键名（FR-006）
- [x] T005 `src/cli.ts` 的 `run`/`stop`/`merge`/`rewind` 统一带 `confirm`（FR-007）
- [x] T006 测试：`tests/web.test.ts` 动作矩阵、未知动作、缺 confirm；`tests/mgmt.test.ts` 管理 API 确认策略
- [x] T007 文档：`docs/operations.md` 管理 API 示例与说明同步
