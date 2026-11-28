# 024 · 提示词分层与版本

- 状态：implemented
- 关联：020（PR 自动评审）、022（策略版本的做法）、001（Router/Worker）、014（WorkerAdapter）

## 1. 问题

Worker 提示词（抬头、恢复段、约束）写死在 `src/adapters/omp.ts`，评审标准写死在 `src/pr-review.ts`。调整一段措辞要改代码、跑测试、发版；团队想加自己的规范（例如「先跑 `bun run lint`」「评审必须给文件级结论」）没有入口，评审标准也不能按团队定制。改完之后也看不出哪版提示词在跑、改了什么。

## 2. 需求

FR-001 目录与格式：配置文件同级的 `prompts/prompts.json`，形如 `{ "version": "1", "segments": { "<键>": "<正文>" } }`。`version` 必须是非空字符串；`segments` 可缺省（等价空对象）；其它顶层键拒绝。

FR-002 可覆盖段落：`worker.base`、`worker.resume`、`worker.context`、`worker.task`、`worker.constraints`、`review.base`、`review.rules` 七段。覆盖按键替换正文，未覆盖的键回退内置正文；覆盖文件不存在时全部用内置正文。

FR-003 启动加载与校验：`loadConfig` 读配置时同步加载覆盖文件。JSON 损坏、未知顶层键、未知段落键、空/非字符串正文都抛错，启动即失败，不静默沿用旧提示词。缺省 `version` 报错。

FR-004 版本：生效版本是「声明版本@内容摘要」，摘要为版本号与七段最终正文的稳定序列化取 sha256 前 8 位；改版本号或任一段正文都会换摘要。`/pisa prompts` 展示版本、覆盖文件路径、每段来源（覆盖/内置）与首行。

FR-005 diff：`/pisa prompts diff [键]` 输出覆盖段与内置正文的行级差异（全量上下文，`-` 内置/`+` 覆盖）；不带键时看全部覆盖段；未覆盖、未知键、无覆盖都有明确说明。中文别名 `/pisa 提示词`；私聊可用 `/prompts`。

FR-006 组合顺序：Worker 提示词固定为 抬头 → 恢复（仅恢复时）→ 上一轮上下文（有才插）→ 任务 → 约束，段落之间空一行；评审提示词固定为 抬头 → 评审标准 → Diff（diff 围栏与截断逻辑仍在代码里）。覆盖只替换段落正文，不改顺序。

FR-007 占位符：覆盖正文可写 `{taskId}`、`{task}`、`{context}`、`{repo}`、`{number}`、`{title}`、`{base}`、`{head}`、`{headSha}`、`{url}`，组合时替换；不认识的占位符原样保留。

FR-008 接线：`Config.prompts` 是启动时解析的只读字段，不来自配置文件；`Worker` 把它传给 `AdapterInput.prompts`，`GithubWatcher` 用它组装评审任务正文。二者缺省都回退内置提示词，不改变既有测试的构造方式。

## 3. 非目标

- 不做热加载：改覆盖文件要重启，与配置文件一致。
- 不做按仓库的提示词矩阵：覆盖是全团队一份。
- 不追溯已建任务：评审正文在投递时生成，Worker 提示词在启动任务时组合，都取当时进程的版本。
- 不把 Router 的回复文案（状态看板、错误提示）纳入提示词，它们是界面文案，不是 agent 提示词。

## 4. 验收

1. 部分覆盖：只改 `worker.base` 时其余段落与内置完全一致，`overridden` 只含该键。
2. 组合顺序：恢复+上下文时五段顺序正确；新任务不含恢复段与空上下文段。
3. 回退默认：无 `prompts/prompts.json` 时 `loadConfig` 得到 `builtin` 版本、零覆盖；`WorkerAdapter` 不传 `prompts` 时输出与改造前一致。
4. 非法配置：未知顶层键、未知段落键、缺/空版本、空正文、非对象、坏 JSON 均在 `loadConfig` 抛错。
5. 版本与 diff：改正文或版本号都换摘要；`formatPrompts` 的 diff 含 `-`/`+` 行，Router 的 `/pisa prompts` 与 `/pisa prompts diff` 都能回出内容。
6. 评审覆盖：覆盖 `review.rules` 后抬头与 `## Diff` 保持内置组合，超长 diff 仍截断。
7. `bun test`、`bunx tsc --noEmit` 通过。
