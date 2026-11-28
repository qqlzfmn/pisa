# 027 · 管理页面配置中心

- 状态：implemented
- 关联：021（Web 控制台 Phase 2：配置编辑雏形）、026（管理 API）
- 依赖：`src/web.ts` 的本地 HTTP 服务与 token、`src/config-edit.ts`

## 1. 问题

控制台的配置编辑只覆盖 `repos`、`worker` 的四个字段和 `schedules`。其余关键配置仍要手改 `pisa.config.json`：

- 新增仓库后忘记把别名加进 `whitelist.repos`，派活全部「无权限」；
- 仓库路径写错，直到第一次派活才在回执里看到「不是 git 仓库」；
- 改 `channels`、`web`、`webhook`、`github`、`proactive` 只能靠记忆字段名，写错键名不会有任何提示；
- 保存直接覆盖原文件，改错没有上一版可退；
- 保存后只提示「重启生效」，没有重启入口。

复现（改动前）：`GET /api/config` 的响应里没有 `trigger`、`whitelist`、`delivery`、`channels`、`web`、`webhook`、`github`、`scheduler`、`proactive`、`retentionDays`；`POST /api/config` 提交这些键会被静默丢掉；`POST /api/restart` 返回 404。

## 2. 目标

- 把 `pisa.config.json` 的核心非敏感配置全部搬到 Web UI，保存前做 schema 与范围校验。
- 仓库支持新增、删除、启用/停用，路径必须是 git 仓库，别名唯一，页面直接显示当前迭代仓库。
- 写入原子替换并保留上一版备份；校验或写入失败不覆盖原配置。
- 需要重启的配置明确提示，并提供重启入口与等价命令。
- 凭据只显示环境变量名，不回显值。

## 3. 用户故事

### US-1 加一个仓库

作为维护者，我在配置页添加仓库，填别名、路径、主干，勾选「启用」，保存。路径不是 git 仓库或别名重复时，页面逐条列出原因，文件不变。

### US-2 改并发与超时

作为维护者，我改 `worker.concurrency`、`worker.timeoutSec`、`worker.envAllow`，页面提示需要重启，我点「重启 pisa」，看护进程拉起新进程。

### US-3 接管运维配置

作为维护者，我在页面上开关 `channels.telegram`、`webhook`、`github`，改端口与 token 的环境变量名；真实 token 从不显示。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `GET /api/config` 返回可编辑投影：`trigger`、`whitelist`、`repos`（含 `enabled`/`gitRepo`）、`worker`（adapter/command/concurrency/timeoutSec/verifyTimeoutSec/envAllow，只读 `extraArgs`）、`delivery`、`channels`、`web`、`webhook`、`github`、`scheduler`、`schedules`、`proactive`、`retentionDays`、`activeRepo`、`schedulerConfigured`、`path`、`restart` |
| FR-002 | `activeRepo` 是第一个同时出现在 `repos` 与 `whitelist.repos` 里的仓库；没有启用仓库时为 `null`；带 `gitRepo` 表示路径当前是否是 git 仓库 |
| FR-003 | `POST /api/config` 接受 `{ confirm: true, patch }`；补丁段可省略，省略的段保持文件原值（兼容 `pisa settings --set` 的旧补丁） |
| FR-004 | 校验：未知键、类型错误、范围错误、重复别名、别名非法、路径不存在/不是 git 仓库、`whitelist.repos` 引用不存在的别名、`whitelist` 与 `repos` 未同时提交、`schedules` 与 `repos` 未同时提交、有定时任务但 `scheduler.chatId/userId` 为空、端口 1..65535、并发 1..64、超时 1..86400、保留天数 0..3650、`retentionDays` 等逐条报错；校验失败返回 400，不写文件 |
| FR-005 | 保存使用同目录临时文件 + rename 原子替换；写入前把原文件复制为 `<path>.bak`；任何一步失败都保留原文件与备份，临时文件清理 |
| FR-006 | 保存成功返回 `restartRequired: true`、`backup` 路径、`restart` 信息；`POST /api/restart`（管理 API 为 `/restart`）要求 `confirm: true`，仅在 `PISA_SUPERVISED=1` 时退出 75 交给看护重启，否则 409 并给出手动重启命令 |
| FR-007 | token/secret 只以环境变量名出现；投影与补丁都不读取、不回显环境变量的值 |
| FR-008 | 路由沿用 Web 控制台的 `127.0.0.1` 服务与 token，不新增端口；`/settings` 与 `/api/config` 行为一致 |
| FR-009 | 页面新增配置中心：基础（trigger/保留天数）、白名单、仓库表（启用/别名/路径/主干/remote）、Worker、交付、通道、Web、Webhook、GitHub、定时任务身份与列表、主动发现；当前迭代仓库单独显示；保存失败逐条显示；保存成功显示备份路径与重启按钮 |
| FR-010 | 文件存在但不是合法 JSON 时，读取与保存都失败并说明路径，不把默认值写回 |

## 5. 非功能需求

| ID | 需求 |
| --- | --- |
| NFR-001 | 不新增监听地址或端口，复用 `web` 配置 |
| NFR-002 | 保存前校验不写文件；写失败（权限、磁盘满）保留原文件 |
| NFR-003 | 页面脚本保持 `createElement` + `textContent`，配置值不经过 `innerHTML` |

## 6. 验收

1. `GET /api/config` 包含 FR-001 的全部字段，`activeRepo` 指向第一个启用仓库。
2. 提交非 git 路径、重复别名、越界端口/并发、空 `scheduler` 配 `schedules` 均返回 400 且文件字节不变。
3. 合法补丁保存后文件包含新段，旧段（`triggers`、`policy`、`worker.capabilities`、`stateDir`）原样保留；`<path>.bak` 是保存前内容。
4. `POST /api/restart` 在未看护时 409，在看护且注入回调时 200 并调用回调。
5. 页面返回的 HTML 包含配置中心与重启按钮，脚本可被 `new Function` 解析通过。
