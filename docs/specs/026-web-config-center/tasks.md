# 026 · 实施清单

- [x] `src/config.ts`：`RepoConfig.enabled`；`loadConfig` 过滤停用仓库
- [x] `src/config-edit.ts`：可编辑投影覆盖全部核心段；`ConfigPatch` 新段可选；`.bak` + tmp→rename 原子写；GitHub 旧字段迁移
- [x] `src/config-validation.ts`：逐段类型/范围/引用校验；启用仓库 git 路径探测（可注入 `repoProbe`）
- [x] `src/web.ts`：`/api/config` 扩段与 `activeRepo/restart`；`/api/config/check-repo`；`/api/config/restart`；`/ui/config`
- [x] `src/web-config-ui.ts`：独立配置页，看板移除配置表单并加入入口
- [x] `src/index.ts`：看护模式注入重启入口；`PISA_RESTART_COMMAND` 覆盖展示命令
- [x] `src/audit.ts`：新增 `restart` 审计动作
- [x] 测试：`tests/config-edit.test.ts`、`tests/web.test.ts`
- [x] 文档：`docs/specs/026-web-config-center/`、`docs/operations.md`、`CHANGELOG.md`
