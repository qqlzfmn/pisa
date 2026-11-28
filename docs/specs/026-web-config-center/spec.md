# 026 · Web 配置中心

- 状态：implemented
- 改进项：`seed:web-config-center`
- 关联：021（Web 控制台 Phase 2，配置编辑雏形）
- 依赖：无

## 1. 问题

021 只开放了 `repos`、`worker` 的四个字段与 `schedules`，其余日常配置仍要手改 `pisa.config.json`：

- 新增迭代仓库、调整主干或 remote、停用一个仓库，都得改文件再重启；路径写错要等 Worker 开工才暴露
- `trigger`、白名单、交付、通道、Webhook、GitHub 评论、Web 控制台、定时任务、主动发现、保留天数散落在多个段，改错没有校验
- 保存直接覆盖原文件，上一版没有留档
- 页面只提示「重启后生效」，没有给出重启命令，也没有安全的触发入口
- 新配置项一多，页面与接口容易把 token 值当普通字段回显

## 2. 目标

- 配置页覆盖核心非敏感配置：`trigger`、`dmWithoutTrigger`、`whitelist`、`repos`、`worker`、`delivery`、`channels`、`web`、`webhook`、`github`、`scheduler`、`schedules`、`proactive`、`retentionDays`
- 仓库支持新增、删除、启用/停用、逐个校验路径；启用仓库必须是 git 仓库；别名唯一
- 保存前逐段校验类型与范围；写入原子替换，上一版保留为 `.bak`；任何校验或写入失败都不覆盖原文件
- 重启入口：受看护部署下页面可直接重启；其它部署显示可复制的重启命令
- token/secret 只展示环境变量名，页面不读取、不回显真实值
- 沿用现有 token + cookie 鉴权与 8787 端口，不新增监听端口
- 看板与配置页分离，看板不再携带配置表单

## 3. 配置与行为

### 3.1 停用仓库

`repos[].enabled: false` 表示保留配置，但默认仓库选择、`@别名` 派活、看板与健康视图都跳过它；显式 `@别名` 指向停用仓库时回复「仓库已停用」，不会静默落到默认仓库。已有任务的合并、撤销与清理仍按别名精确解析，避免误操作到别的仓库；重启后仍在排队的停用仓库任务直接失败并注明原因。写回时 `enabled: true` 省略，保持常见配置干净。

### 3.2 校验规则

- `trigger` 非空、无空白、≤ 32 字符
- `whitelist.users` / `whitelist.repos` 为去重字符串数组；仓库别名必须存在于提交的 `repos`
- `repos[].alias` 匹配 `^[A-Za-z0-9_-]+$` 且唯一；`path` 非空；**启用**仓库的路径必须是 git 仓库（相对路径以配置文件目录为基准）
- `worker.adapter/command` 非空；`concurrency` 1..64；`timeoutSec` / `verifyTimeoutSec` 1..86400；`envAllow` 为环境变量名且必须包含 `PATH`
- `delivery.commitName` 非空；`commitEmail` 形如邮箱
- `channels.telegram.tokenEnv`、`web.tokenEnv`、`webhook.tokenEnv`、`github.tokenEnv` 必须是环境变量名
- `web.port` / `webhook.port` 1..65535，两者同时启用时不能相同
- `github.repos[].repo` 形如 `owner/name` 且唯一；`intervalSec` 10..86400
- `schedules[].id` 与 `repos[].alias` 同规则且唯一；`cron` 必须能被调度器解析；`repo` 必须属于提交的启用仓库；有定时任务时 `scheduler.chatId/userId` 都不能为空
- `proactive.keywords.words` 去重；关键词开启时不能为空；`cooldownSec` 0..604800
- `proactive.probe.command` 在开启时非空；`intervalSec` 5..86400；`cooldownSec` 1..604800；`repo` 必须属于提交的启用仓库
- `retentionDays` 0..3650

### 3.3 接口

- `GET /api/config`：返回全部可编辑段的投影，另附 `activeRepo`（当前生效的第一个仓库）、`restart {available, command}`、`runningTasks`、`schedulerConfigured`
- `POST /api/config`：`{ confirm: true, patch }`；校验失败 400 + `errors`，不写文件；成功返回 `saved`、`backup`、`restartRequired` 与重启命令
- `GET /api/config/check-repo?path=`：返回解析后的绝对路径、是否 git 仓库与当前分支；不写文件
- `POST /api/config/restart`：`{ confirm: true }`；只有注入重启入口（`PISA_SUPERVISED=1`）时执行，否则 409 并返回手动重启命令

### 3.4 写入

`saveConfigPatch` 只覆盖页面负责的键，`worker.extraArgs`、`worker.capabilities` 与其它未知键原样保留。写入流程：写 `${path}.tmp` → 把原文件复制为 `${path}.bak` → `rename` 覆盖；失败清理临时文件，原文件不动。GitHub 旧单仓库字段 `repo/chatId/userId` 在保存 `repos` 后移除，避免空 `repos` 回落到旧写法。

## 4. 页面

- `/ui/config` 为独立页面，看板顶部提供入口；两页共用 token/cookie
- 分区：当前迭代仓库与重启、基础、白名单、仓库、Worker、交付、通道、Web 控制台、Webhook、GitHub 评论、定时任务、主动发现、保存
- 仓库表：启用勾选、别名/路径/主干/remote、逐个「校验」按钮、删除；启用仓库在保存时由服务端再次执行 git 校验
- token 字段只编辑环境变量名
- 保存前本地检查别名重复与数值整数，服务端返回的错误逐条展示
- 表单始终提交完整段；`channels`、`web`、`webhook`、`github`、`proactive` 等段保留原有未知子键

## 5. 非目标

- 配置热加载：保存后仍需重启
- 编辑 `worker.extraArgs`、`worker.capabilities`、`triggers`（GitHub Actions/飞书/企业微信/文件监听）、`policy` 等进阶段
- 读取或写入 token/secret 真实值
- 新端口、新认证体系

## 6. 验收

1. `bun test` 通过；`bunx tsc --noEmit` 无错误
2. 单测覆盖：完整补丁通过、非法别名/重复别名、数值范围、非 git 路径拒绝、停用仓库跳过路径探测、cron 与仓库引用、各段 token 环境变量名、UI smoke
3. 接口测试覆盖：默认投影含全部段、`check-repo` 的 git 状态与分支、保存写入 `.bak` 且原文件内容不变、非 git 仓库 400 不落盘、完整补丁落盘与回读、重启入口在看护/非看护下的行为
4. 页面 `/ui/config` 可访问且包含各分区文案；看板含入口链接
