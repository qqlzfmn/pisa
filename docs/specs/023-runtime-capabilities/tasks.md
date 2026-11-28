# 023 · 任务

## 规格

- [x] T001 `docs/specs/023-runtime-capabilities/spec.md`、`plan.md`：问题、需求与取舍（FR-001…FR-011）

## 实现

- [x] T002 `src/config.ts`：`CapabilitySpec`、`CapabilitiesConfig`、`Config.capabilities`（FR-001）
- [x] T003 `src/capability.ts`：三层合并、路径解析、`denied` 派生、`runtimeCapability`、`capabilityEnv`、`defaultTaskCapability`（FR-001/FR-002/FR-004/FR-005）
- [x] T004 `extensions/guard.ts`：`GuardCapability`、读/写目录、网络域名、GUI 命令、`parseCapabilityEnv`（FR-006/FR-007/FR-008）
- [x] T005 `extensions/pisa-worker.ts`：文件工具按读/写判定，`blocked` 事件带原因（FR-009）
- [x] T006 `src/worker.ts`：生成环境与日志、GUI 变量、读取 `blocked` 事件（FR-004/FR-005/FR-009/FR-011）
- [x] T007 `src/types.ts`、`src/store.ts`：`TaskCapability`、`BlockedCommandEvent`、`capability`/`blocked` 列与迁移、`appendBlocked`（FR-003/FR-009/FR-010）
- [x] T008 `src/router.ts`：派活时解析能力、Worker 返回后追加被拒事件（FR-003/FR-009）
- [x] T009 `src/status.ts`：`TaskJson` 暴露能力快照与被拒事件（FR-010）
- [x] T010 `pisa.config.example.json`：示例写出 `capabilities`（FR-001）

## 测试

- [x] T011 `tests/capability.test.ts`：默认拒绝、仓库/任务放行、GUI 覆盖、guard 两条路径、审计记录、`TaskJson`
- [x] T012 `tests/worker.test.ts`：`PISA_CAPABILITY`、密钥、GUI 环境变量与启动日志
- [x] T013 既有用例回归：`bun test`、`bunx tsc --noEmit`

## 文档

- [x] T014 `README.md`、`docs/architecture.md`、`docs/operations.md`、`CHANGELOG.md`
