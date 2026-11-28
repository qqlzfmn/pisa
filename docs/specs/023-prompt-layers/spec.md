# 023 · 提示词分层与版本

- 状态：implemented
- 关联：020（PR 自动评审）、005（恢复执行）
- 依赖：无新增依赖

## 1. 问题

Worker 提示词、PR 评审标准与主动接单提示词都写死在 TypeScript 里：

- 改一句约束或评审标准就要改代码、跑类型检查、发版、重启进程。
- 评审标准无法按仓库定制；同一份代码被多个团队使用时，只能各改各的分叉。
- 改了哪一句、相对内置版本差多少，只能靠读 diff，运行时没有地方可查。

## 2. 目标

- 内置提示词移出代码，放在仓库的 `prompts/` 目录，带版本号。
- 团队段落通过 `pisa.config.json` 覆盖，不需要改代码。
- 覆盖有独立版本号；`/pisa prompts` 查看当前版本、段落清单与逐行 diff。
- 启动时加载并校验；未知键、形状错误、覆盖缺少版本号都拒绝启动，不带着半套提示词跑。

## 3. 分层模型

| 层 | 位置 | 改法 |
| --- | --- | --- |
| 段落 `blocks` | `prompts/prompts.json` | 跟随代码发布，是默认文案 |
| 模板 `templates` | 同上 | 段落键的有序列表，决定拼接顺序与段间空行 |
| 覆盖 `blocks` | `pisa.config.json` 的 `prompts.blocks` | 只替换已有段落的正文 |
| 覆盖 `templates` | `pisa.config.json` 的 `prompts.templates` | 只重排已有段落 |
| 版本 | 内置 `version` + 覆盖 `prompts.version` | 覆盖存在时必须声明版本；两者都不改时不产生「覆盖」 |

覆盖不能新增段落或模板：键必须已存在，避免配置里长出代码不认识的提示词。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `prompts/prompts.json` 存 `version`、`vars`、`blocks`、`templates`；启动时只读一次 |
| FR-002 | 段落可声明 `when` 变量（`resume`、`context`），渲染时变量为假则整段省略 |
| FR-003 | 渲染按模板顺序拼接，段间空一行；模板引用的段落必须存在且不重复 |
| FR-004 | 段落里的 `{{变量}}` 必须属于引用它的模板的变量表（多模板引用取交集） |
| FR-005 | `pisa.config.json` 的 `prompts` 只接受 `version`、`blocks`、`templates`；非法键、未知段落/模板、空正文、缺版本号均抛错，进程以退出码 1 退出 |
| FR-006 | `Worker`、`PR 评审`、`Proactive` 的默认提示词都取自同一份 `PromptSet`；`src/index.ts` 装配时加载一次 |
| FR-007 | `/pisa prompts` 输出内置版本、覆盖版本、模板顺序、段落清单与全部覆盖 diff；`/pisa prompts <键>` 输出该段落正文与 diff，或模板顺序与各段正文 |
| FR-008 | `WorkerAdapter` 从 `AdapterInput.prompts` 取提示词；未注入时回退内置段落，旧调用点行为不变 |

## 5. 验收

1. 不配置 `prompts` 时，Worker 提示词的段落顺序为 角色 → 恢复执行（仅 resume） → 上一轮上下文（仅有 context） → 任务 → 约束；评审提示词保留围栏与评审标准
2. `prompts.blocks` 覆盖某段后，该段替换、其它段回退内置；`prompts.templates` 覆盖后拼接顺序随之变化
3. 覆盖未知段落、未知模板、未知顶层键、空正文、缺版本号、模板引用不存在的段落，全部在加载时抛 `PromptConfigError`
4. `/pisa prompts` 回执含 `内置 vN · 覆盖 vM`、覆盖段落标记与 `-`/`+` diff 行；没有覆盖时写明使用内置
5. 现有测试保持通过；新增 `tests/prompts.test.ts` 覆盖组合顺序、回退默认与非法配置

## 6. 非目标

- 运行时热更新：覆盖改动仍需重启进程（与其它配置一致）
- 在提示词里执行逻辑或条件表达式；只有 `when` 变量与占位符替换
- 新增段落/模板的插件机制；需要新段落时改内置文件并升 `version`
