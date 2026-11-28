# 023 · 任务清单

- 状态：implemented

- [x] 规格：`spec.md` 定义通道、槽位口径与验收
- [x] 槽位模型：`src/slots.ts`（`HUMAN_RESERVE`、`slotState`、`canLaunch`、`queueReason`、`formatSlots`）
- [x] 任务通道：`Task.priority`、`tasks.priority` 列与旧库迁移、`Store.nextQueued(priority)`
- [x] 调度：`Router.fill` 按两通道取队首，`Router.slots()` 暴露显式计数
- [x] 人类追问：`continue`（含回复与 PR 评论续跑）标记 `human`；`resume` 使用保留槽位
- [x] 看板：`formatStatusBoard` 槽位行与排队原因；CLI JSON 与 Web `/api/tasks`
- [x] 文档：`docs/architecture.md`、`docs/usage.md`、CHANGELOG
- [x] 测试：`tests/slots.test.ts`、`tests/router.test.ts` 满槽场景
- [x] 验证：`bun test`、`bunx tsc --noEmit`
