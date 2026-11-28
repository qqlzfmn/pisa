# 024 · 任务拆分

- [x] `src/prompts.ts`：七段内置正文、覆盖文件解析与校验、版本摘要、Worker/评审组合、行级 diff、`formatPrompts`
- [x] `src/config.ts`：`Config.prompts` 与 `loadConfig` 启动加载；命令表新增 `prompts`（别名 `提示词`，参数 `[diff [键]]`）
- [x] `src/adapters/types.ts` + `src/adapters/omp.ts`：`AdapterInput.prompts`，`buildPrompt` 改为按段落组合
- [x] `src/worker.ts`：构造参数接收提示词并注入适配器输入
- [x] `src/pr-review.ts` + `src/github-watcher.ts`：`buildReviewPrompt` 接收提示词，Watcher 传 `cfg.prompts`
- [x] `src/router.ts`：`/pisa prompts`、`/pisa prompts diff [键]`、私聊 `/prompts`
- [x] `src/index.ts`：启动日志打印版本与覆盖段数
- [x] `prompts/prompts.json`：默认版本 1、零覆盖
- [x] `tests/prompts.test.ts`：加载/回退/非法配置/组合顺序/评审覆盖/命令
- [x] 文档：operations 命令与配置说明、CHANGELOG
