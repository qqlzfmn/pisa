# 025 · 实施清单

- [x] `src/config.ts`：`CapabilityProfile` / `CapabilitiesConfig` 与 `worker.capabilities`
- [x] `src/capabilities.ts`：`resolveCapabilities`、`capabilityEnv`、`formatCapabilityBrief`、启动日志格式化
- [x] `src/types.ts`：`Task.capabilities`、`WorkerResult.violations`
- [x] `extensions/guard.ts`：`parseGuardPolicy`、`outsideAllowed`、`blockToolCall`、`blockBash` 能力判定
- [x] `extensions/guard.ts`：就地写入/解包类命令的写入目标（`sed -i`、`dd of=`、`rsync` 目标、`unzip -d`、`tar -C`）
- [x] `extensions/pisa-worker.ts`：读 `PISA_CAPABILITIES`，路径与 GUI 判定改用 `blockToolCall`
- [x] `src/worker.ts`：按能力清单构造继承环境、注入 `PISA_CAPABILITIES`、提取越界记录
- [x] `src/router.ts`：执行前快照能力清单，执行后写越界记录，回执提示
- [x] `src/store.ts`：`tasks.capabilities` 列与 `task_violations` 表
- [x] `src/prompts.ts`、`src/adapters/omp.ts`：提示词带运行能力段落
- [x] `src/index.ts`：启动日志列出每个仓库的能力
- [x] `pisa.config.example.json`、`docs/usage.md`、`docs/architecture.md`
- [x] 测试：`tests/capabilities.test.ts`、`tests/guard.test.ts`、`tests/worker.test.ts`
