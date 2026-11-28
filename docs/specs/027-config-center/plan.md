# 027 · 方案

## 1. 结构

```
Web UI（web-ui-config.ts 片段）
   │ GET /api/config        ← editableConfig()：文件原始 JSON + 缺省值
   │ POST /api/config        → validateConfigPatch() → saveConfigPatch()
   │ POST /api/restart       → WebDeps.restartPisa（index.ts 的 shutdown，退出 75）
   ▼
pisa.config.json + pisa.config.json.bak
```

- 一个「可编辑段」= 一组固定键。补丁按段合并：提交了哪段就覆盖哪段，没提交的段保持原值。
- 「启用仓库」沿用唯一的事实源 `whitelist.repos`：仓库在列表里但不在白名单里就是停用；不新增 `enabled` 字段，避免两套开关。
- 默认仓库（不带别名时的落点）改为第一个启用仓库；`repoByAlias` 无别名时用它，全部停用时回落到 `repos[0]`，让原有「无权限」提示不变。
- 重启：`PISA_SUPERVISED=1` 由 launchd plist 注入；`POST /api/restart` 延迟 100ms 调用 `shutdown()`，退出码 75 交给看护。

## 2. 模块

| 文件 | 职责 |
| --- | --- |
| `src/config-edit.ts` | 可编辑投影、按段校验、按段合并保存、`.bak` 备份、原子替换 |
| `src/config.ts` | `activeRepos()`；`repoByAlias()` 无别名时取第一个启用仓库 |
| `src/web.ts` | `/api/config`、`/settings`、`/api/restart`、`/restart`；`restart` 信息投影 |
| `src/web-ui.ts` | 页面骨架；配置中心改为拼接 `web-ui-config.ts` 的 HTML/脚本片段 |
| `src/web-ui-config.ts` | 配置中心表单、当前迭代仓库、保存与重启交互 |
| `src/index.ts` | 注入 `restartPisa`（shutdown）与 `supervised` |
| `src/audit.ts` | 新增 `restart` 动作 |
| `tests/config-edit.test.ts` | 段校验、仓库 CRUD、非法配置拒绝、备份 |
| `tests/web.test.ts` | 配置接口、重启入口、页面 smoke |

## 3. 校验规则

| 段 | 规则 |
| --- | --- |
| `trigger` | 非空、不含空白、≤ 32 字符 |
| `whitelist` | `users` 非空字符串；`repos` 必须是 `repos` 的别名且唯一；有仓库时至少启用一个 |
| `repos[]` | alias `^[A-Za-z0-9_-]+$` 且唯一；path 非空、存在且 `git rev-parse --git-dir` 成功（相对路径按配置文件目录解析）；remote/baseBranch 可选 |
| `worker` | adapter/command 非空；concurrency 1..64；timeoutSec、verifyTimeoutSec 1..86400；envAllow 是环境变量名数组 |
| `delivery` | commitName 非空；commitEmail 含 `@`；push/pr 布尔 |
| `channels` | cli 布尔；telegram.tokenEnv 是环境变量名；proxy 可选 |
| `web` / `webhook` | port 1..65535；tokenEnv 是环境变量名；userId/chatId 非空 |
| `github` | intervalSec 10..86400；tokenEnv 是环境变量名；repos[] 形如 `owner/repo` 且 chatId/userId 非空 |
| `scheduler` | chatId/userId 字符串；有 `schedules` 时两者都非空 |
| `schedules[]` | id 合法且唯一；cron 可解析；prompt 非空；repo 属于提交的 repos |
| `proactive` | keywords.words 字符串数组，启用时非空；probe 启用时 command/chatId/userId 非空；intervalSec 5..86400、cooldownSec 0..86400 |
| `retentionDays` | 0..3650 的整数 |

未知键一律报错，避免手写补丁把拼错的键静默忽略。

## 4. 保存顺序

1. `readRawConfig()`：文件存在但不是合法 JSON → 抛错，不写。
2. `JSON.stringify` 到 `<path>.tmp`。
3. 原文件存在时复制为 `<path>.bak`。
4. `rename(tmp, path)`。
5. 任一步失败：删除 tmp 后抛出；原文件与备份保持第 2 步之前的状态。

## 5. 非目标

- 热加载：保存后仍要重启。
- 编辑 `triggers`（GitHub Actions/飞书/企业微信/文件监听）、`policy`、`stateDir`、`worker.capabilities`、`worker.extraArgs`、`worker.idleTimeoutSec`：继续走文件，保存时原样保留。
- 凭据管理：页面只写环境变量名。
