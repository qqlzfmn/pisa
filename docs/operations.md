# 配置与运维

README 只放 30 秒上手；这份文档是完整的手册：配置项、命令细节、事件入口、撤销、常驻与自维护。

## 目录

- [安装与配置](#安装与配置)
- [命令](#命令)
- [撤销与账本](#撤销与账本)
- [Webhook 事件入口](#webhook-事件入口)
- [通用触发适配层](#通用触发适配层)
- [Agent CLI 与 skill](#agent-cli-与-skill)
- [Web 控制台](#web-控制台)
- [多仓库](#多仓库)
- [主动发现](#主动发现)
- [定时任务](#定时任务)
- [数据保留](#数据保留)
- [GitHub 评论（PR / Issue）](#github-评论pr--issue)
- [自举](#自举)
- [常驻（launchd）](#常驻launchd)
- [完整配置项](#完整配置项)

## 安装与配置

安装、升级与回滚见 [deployment.md](./deployment.md)。这里只说配置怎么定位、怎么生效。

配置文件按以下顺序定位：`--config <路径>` → 环境变量 `PISA_CONFIG` → 从当前目录向上找 `pisa.config.json`。相对 `stateDir` 与仓库路径以配置文件所在目录为基准，从子目录调用也指向同一份状态。

`stateDir` 默认 `.pisa`，里面是数据库、工作副本与任务日志。

Telegram 通道：

```bash
export PISA_TELEGRAM_TOKEN="<bot token>"
# pisa.config.json: "channels": { "telegram": { "enabled": true } }
```

代理走 `channels.telegram.proxy` 或环境变量 `PISA_TELEGRAM_PROXY`。

## 命令

```
/pisa <需求>            接一个任务
/pisa examples          可直接照抄的场景（触发方式 + 预期产出）
/pisa cancel [任务号]   取消
/pisa help              按用途分组的命令帮助

私聊里可以直接说需求，不用加 /pisa；群聊仍需触发词。
/status、/cancel、/help 在私聊可直接用。

/pisa continue <任务号> <新要求>   从上一轮的分支和上下文继续做
/pisa resume <任务号>             恢复被进程重启中断的任务（私聊可用 /resume）
/pisa rewind <任务号>             预览并撤销任务的副作用（私聊可用 /rewind）
/pisa status                     任务看板（私聊可用 /status）
/pisa policy                     查看来源准入规则与策略版本（私聊可用 /policy）
/pisa prompts                    查看提示词版本、覆盖段落与来源（私聊可用 /prompts）
/pisa prompts diff [键]          查看覆盖段落与内置正文的行级差异
```

场景说明、最佳实践与能力边界（无沙箱、回滚范围、单机、并发、鉴权面）见 [usage.md](./usage.md)。

### 误触保护

- 只有一个 token 且与命令编辑距离 ≤ 2（如 `/pisa stats`）不会建任务，直接回复建议命令
- 其余单英文词（如 `/pisa refactor`）先要求确认，回复 `/pisa confirm` 才建任务，10 分钟内有效
- 中文正文与多词正文照常直接建任务

Telegram 启动时用 `setMyCommands` 注册命令菜单（私聊可直接点选）。

### 看板

`/pisa status` 分三段：

- **运行中**：每行 `任务号 · 阶段（中文） · 仓库 · 已运行 3m12s · 需求前 40 字`
- **排队**：数量 + 最多 5 条 `任务号 · 阶段（中文） · 仓库 · 需求前 40 字`
- **最近完成**：最多 5 条 `状态 · 阶段（中文） · 耗时 · 仓库 · 需求前 30 字 · PR 链接`

阶段由 `status`、分支、PR 派生，回答「在等谁、需要什么」：`person/answer`（等你处理）、`person/review`（等你评审）、`working/queued`（等空闲槽位）、`working`（执行中）、`idle`（无待办）；规则见 [017 任务阶段投影](./specs/017-task-stages/spec.md)。暂停任务不在三段里，用 `pisa show <任务号>` 看阶段。

末尾一行汇总 `总数 / 成功 / 失败 / 暂停`，再接一行最近 24h 指标 `完成 / 成功 / 失败 / 成功率 / P50 / P95`（窗口内没有完成任务时显示 `最近 24h：无完成`）；某段为空时显示 `(无)`。`pisa status --json` 的 `last24h` 字段是同一份数据。

### 崩溃恢复

进程重启后，工作副本与会话都还在的 `running` 任务进入 `paused`，可用 `resume` 拉回执行；缺任一条的标记 `failed`。

### 续跑

**回复机器人的任意一条任务消息，等于继续那个任务**，不用记任务号：消息 → 任务映射落库，续跑复用上一轮分支与上下文。

### 进度回传

执行时会实时回传进度（`🛠 命令` / `✏️ 文件`），破坏性命令会在 agent 内部被拦下。

## 来源准入

谁能派活由「来源 + 名单 + 是否 @」决定，规则带版本：

```json
{
  "policy": {
    "sources": {
      "github": {
        "allowed": ["alice", "bob"],
        "accept": "auto",
        "admit": {
          "listed":   { "mentioned": "allow", "unmentioned": "deny" },
          "unlisted": { "mentioned": "deny",  "unmentioned": "deny" }
        }
      },
      "feishu": { "accept": "observe" }
    }
  }
}
```

- 来源：`cli`、`telegram`、`web`、`webhook`、`github`、`github-actions`、`feishu`、`wecom`、`file-watch`、`cron`、`proactive`；配置里写别的名字也计入
- `allowed`：允许派活的真实发起人（`actor ?? userId`；GitHub 是评论 login）。留空表示不额外限制名单
- `admit`：名单内/外 × 是否 @ 四格。缺省见上例：名单内 @ 放行，名单内未 @ 与名单外一律拒绝
- `accept`：`auto` 按四格执行；`observe` 只记录不拦（任务的 mandate 里留下本会拒绝的原因）；`off` 开关闭该来源
- 「是否 @」缺省按私聊或正文带触发词推断；飞书群消息按正文里的 `@_user_N` / `@_all` 判断
- 策略版本是 `whitelist` 与各来源策略的摘要（8 位十六进制）；任务落库时记下 mandate 与版本，策略改版不追溯
- `/pisa resume` 会按任务记录的原来源与原发起人、用当前策略重判，并重跑白名单与仓库检查；失败则拒绝并回 `旧版本 → 当前版本`
- 改完配置要重启才生效；`/pisa policy` 同时列出未结束任务按版本的分布，方便看清哪些单是旧规则开的

## 提示词分层

Worker 与评审的提示词分成八段：内置正文在代码里，团队覆盖放在配置文件同级的 `prompts/prompts.json`：

```json
{
  "version": "1",
  "segments": {
    "worker.constraints": "## 约束\n- 先跑 `bun run lint`，再跑 `bun test`",
    "review.rules": "## 要求\n- 按团队规范评审：先看接口兼容性，再看测试"
  }
}
```

- 段落键：`worker.base`（抬头）、`worker.resume`（恢复执行）、`worker.context`（上一轮上下文）、`worker.task`（任务正文）、`worker.capabilities`（运行能力，正文由任务清单生成）、`worker.constraints`（约束）、`review.base`（评审抬头）、`review.rules`（评审标准）
- 只写要覆盖的键，其余回退内置正文；`version` 必填，生效版本显示为 `version@摘要`，改版本号或任一段正文都会换摘要
- 占位符：`{taskId}`、`{task}`、`{context}`、`{capabilities}`、`{repo}`、`{number}`、`{title}`、`{base}`、`{head}`、`{headSha}`、`{url}`；不认识的占位符原样保留
- 未知键、空正文、缺版本号、JSON 损坏都会在启动时报错；改完要重启
- `/pisa prompts` 看版本、覆盖段数与每段来源（私聊可用 `/prompts`）；`/pisa prompts diff [键]` 看覆盖与内置的行级差异
- 组合顺序固定：Worker 是 抬头 → 恢复 → 上下文 → 任务 → 运行能力 → 约束，评审是 抬头 → 标准 → Diff；覆盖只换正文，不改顺序

## 撤销与账本

- `/pisa rewind <任务号>` 只读预览：将关闭的 PR、将删除的本地/远程分支、是否已合并、哪些动作不可撤销
- `/pisa rewind <任务号> --yes` 执行；已合并的任务用 `revert` 提交回退，不改写历史
- `gh` 查不到 PR 状态时保留分支、不标记完成，修好后重发
- 任务执行期间的其它外部调用（API、消息、数据库）不在账本内，无法撤销

## Webhook 事件入口

CI、监控、脚本都可以把任务推进来：

```bash
curl -X POST http://127.0.0.1:8799/event \
  -H "x-pisa-token: $PISA_WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"跑测试并修掉失败","eventId":"webhook:ci:12345"}'
```

执行链路：消息 → 鉴权 → 建任务 → 独立工作副本 → `omp` 执行 → 提交到 `pisa/<任务号>` → 回执。

`eventId` 必须带 `webhook:` 前缀：`events` 表按 `event_id` 共享给 `cron:`、`github:comment:`、`telegram:` 等入口，命名空间就是权限边界，别的前缀返回 400；省略时自动生成 `webhook:<ts>:<rand>`。token 常量时间比较（缺失或长度不等 403），正文上限 64 KiB（超限 413），鉴权与正文校验都在占事件号之前，被拒的投递不会占住 `eventId`。

同一 `eventId` 的重复投递只建一个任务。要让不同入口（CI、监控、聊天）里的同一件事落到同一个任务，带同一个 `threadKey`（业务单号即可）：

```bash
-d '{"prompt":"修掉 CI 失败","eventId":"webhook:ci:12345","threadKey":"pull/1287","version":"3"}'
```

同 `threadKey` + `eventId` 再投一次、内容不同视为编辑（任务还在排队就更新需求）；`version` 没有编辑语义时可以不传。

## 通用触发适配层

`triggers` 把外部事件直接接进同一套任务流：GitHub Actions、飞书、企业微信走 HTTP，文件监听走 `fs.watch`。适配器只做「验签 → 归一化 → 去重键」，任务仍由 Router 建，回执投到 `triggers.chatId`。

```jsonc
"triggers": {
  "chatId": "<telegram chat id>",     // 回执会话
  "userId": "<telegram user id>",     // 任务请求者，必须在 whitelist.users
  "repo": "pisa",                     // 缺省用第一个仓库
  "http": { "enabled": true, "port": 8790 },
  "githubActions": { "enabled": true, "secretEnv": "PISA_GH_ACTIONS_SECRET", "repos": ["owner/pisa"] },
  "feishu": { "enabled": true, "secretEnv": "PISA_FEISHU_ENCRYPT_KEY", "chats": ["oc_xxx"], "users": ["ou_xxx"] },
  "wecom": { "enabled": true, "tokenEnv": "PISA_WECOM_TOKEN", "aesKeyEnv": "PISA_WECOM_AES_KEY", "users": ["zhangsan"] },
  "fileWatch": { "enabled": true, "debounceMs": 500, "paths": [{ "path": "build/last.log", "prompt": "构建日志变化，检查失败原因：{path}" }] }
}
```

密钥只从环境变量取：GitHub 侧 webhook secret 与 `secretEnv` 指向的值一致；飞书填应用的 Encrypt Key；企业微信填应用的 Token 与 EncodingAESKey。缺任何一个，对应入口回 503，不会退化成免签。

| 入口 | 路径 | 验签 | 白名单 |
| --- | --- | --- | --- |
| GitHub Actions | `POST /github/actions` | `X-Hub-Signature-256`（HMAC-SHA256，正文原文） | `repos`；只接 `workflow_run` 的 `failure`/`timed_out`，`conclusions` 可改 |
| 飞书 | `POST /feishu/event` | `X-Lark-Signature`（`sha256(timestamp + nonce + EncryptKey + body)`），时间戳偏差超 300s 拒绝 | `chats`（群）、`users`（open_id） |
| 企业微信 | `GET|POST /wecom/event` | `msg_signature`（sha1 排序拼接）+ AES-256-CBC 解密 | `users`（userid） |
| 文件监听 | 无 | 进程内事件，无外部投递 | `paths` |

行为约定：

- 同一事件重复投递只建一个任务：GitHub 用 run id（换 `X-GitHub-Delivery` 重发也命中），飞书用 `message_id`，企业微信用 `MsgId`，文件监听用「路径 + 事件时刻」。
- 白名单外一律 403 且不建任务；`eventId` 沿用各入口的命名空间（`github-actions:` / `feishu:` / `wecom:` / `file-watch:`）。
- 飞书的 `url_verification` 与 `challenge` 原样回显；企业微信 GET 校验回解密后的 `echostr`，POST 一律回 `success`。
- 文件监听不递归子目录，`{path}` 在 `prompt` 里替换成变化的文件；停机期间的变化不补发，重启后按当下状态计。
- 端口只监听 127.0.0.1，公网或内网转发由反向代理负责；正文上限 64 KiB（超限 413）。

## Agent CLI 与 skill

不想接聊天或 webhook 时，coding agent 可以直接调用一次性 CLI。CLI 只读写 `pisa.config.json` 与同一个 `pisa.db`，执行仍由守护进程负责。

```bash
bun link                 # 把 pisa 命令链到 PATH；也可直接用 bun run src/cli.ts
pisa task "修 CI：test 失败日志见 ci.log" --repo demo --json
pisa wait <任务号> --timeout 900 --json
pisa status --json
pisa show <任务号>
pisa logs <任务号> --tail 100
pisa cancel <任务号>
pisa continue <任务号> "按 PR 评论再改"
```

管理命令通过本机管理 API 执行，需要 `web.enabled=true` 且 token 环境变量已设置：

```bash
pisa run <任务号> --json                 # 重试中断任务
pisa stop <任务号> --json                # 停止排队/执行中的任务
pisa merge <任务号> --json               # 合并并提示重启
pisa rewind <任务号> --json              # 撤销预览
pisa rewind <任务号> --yes --json        # 执行撤销
pisa settings --json                     # 读取可编辑配置
pisa settings --set patch.json --json    # 保存配置，退出码 1 表示需重启
```

- `--config` 指定配置文件；缺省读 `PISA_CONFIG`，再缺省从当前目录向上找 `pisa.config.json`
- 相对 `stateDir` 与仓库路径以配置文件目录为基准，从子目录调用也指向同一份状态
- 退出码：旧命令 0–5，管理命令 0 正常 / 1 需重启 / 2 部件错误 / 3 待配置，完整表见 [deployment.md](./deployment.md#5-退出码)。
- 提交时若 10 秒内没有守护进程心跳，stderr 会警告；任务仍入队，不会丢

给 agent 的可复用说明在 [`skills/pisa/`](../skills/pisa/)：`SKILL.md` 是入口，`references/` 放命令表、brief 模板、失败模式、能力边界与 3 个可复制场景。把整个目录放进 agent 的 skills 目录即可，不依赖 pisa 专有工具。

## Web 控制台

任务多起来后，看板、日志、派活不必再翻聊天记录。控制台是一个单页 HTML，内联样式与原生脚本，没有前端构建步骤：

```bash
PISA_WEB_TOKEN=<自定义 token> bun run web
# Web 控制台：http://127.0.0.1:8787/ui?token=<token>
```

- 只监听 `127.0.0.1`；`/ui` 与 `/api/*` 都要 token（`Authorization: Bearer`、`x-pisa-token`、cookie 任一），缺失或错误一律 401
- `?token=` 只用于换 cookie：用带 token 的 `/ui` 或 `/` 打开，服务端下发 `HttpOnly` cookie 并 302 到 `/ui`，地址栏、历史与书签里不留 token；之后同源请求只靠 cookie，`?token=` 不再是 API 凭证
- 主视图顺序：概览统计 → 派活 → 持续改进 → 运行中 / 排队 / 最近完成；派活框与改进循环控件直接在主页面，设置弹框只放服务与仓库
- 看板三段：运行中 / 排队 / 最近完成（最多 20 条），可按仓库筛选，5 秒自动刷新；运行中与排队两段支持拖拽，行内也有「开始 / 回队列 / 停止」按钮
- 队列优先级：每个任务可设 `high/normal/low`，排队按优先级 → 手动顺序 → 创建时间领取；拖到另一任务前会同步目标优先级并写入手动顺序，拖入运行区会置顶并尝试补槽位。人类任务默认 `normal`，自动改进提案默认 `low`
- 服务区（设置弹框）：显示 Web（本进程）与守护进程心跳、执行器暂停状态；停止退出 0，重启退出 75（看护模式），启动只在守护进程心跳失效时可用。launchd 的 KeepAlive 会在任何退出后拉起，彻底停止需 `launchctl bootout gui/$(id -u)/ai.pisa.supervisor`
- 持续改进区：填写方向与间隔（60–86400 秒），开始 / 暂停 / 停止循环；每轮派一个只读评审提案（`source=improve`、`mode=review`、优先级 low），上一轮未结束不派；停止只停之后派新活，不碰运行中的任务
- 单任务：运行中可停止/取消，也可「回队列」——先请求停止，Worker 退出后保留工作副本、分支、会话与上下文回到 `queued`；排队任务可「开始」，中断任务复用 retry
- 历史区：按状态（中断/失败/取消/成功/已撤销/排队/运行中）、仓库、时间范围、关键词筛选并分页；显示成功率与 P50/P95/样本，点任务号看日志尾部、分支与 PR
- 仓库区：新增本地仓库时校验别名唯一、路径是 git 仓库、remote 填了必须 `git ls-remote` 可达；移除只删配置与白名单（引用它的定时任务一并停用），不删除任何磁盘文件
- 任务详情：prompt、状态、耗时、分支、PR、副作用与最后 200 行日志
- 支持派活、取消、合并、撤销与复制任务号；每个写操作都在浏览器里二次确认
- 撤销先拉预览（合并状态、待执行动作、不可撤销项、保留项），确认后才执行；预览与执行复用 IM 的同一套计划逻辑
- 趋势三段：成功率、耗时、队列深度与运行数，按小时分桶（默认 24 小时，`?hours=` 可调 1–168）；耗时是堆叠柱：底段 P50、顶段 P95−P50，tooltip 同时给 P50/P95/样本数，另有一张按仓库的堆叠图
- 配置中心：页面直接编辑 `trigger`、`whitelist`、`repos`（新增/删除/启用/别名/路径/主干/remote）、`worker`（adapter/command/并发/任务与验证超时/envAllow）、`delivery`、`channels`、`web`、`webhook`、`github`、`scheduler`、`schedules`、`proactive`、`retentionDays`；`triggers`、`policy`、`stateDir`、`worker.capabilities`、`worker.extraArgs`、`worker.idleTimeoutSec` 继续在文件里维护，保存时原样保留
- 仓库的「启用」就是 `whitelist.repos` 成员关系：只有启用的仓库能接新任务，页面单独显示当前迭代仓库（第一个启用仓库）
- 保存前校验：未知键、别名格式与唯一、路径存在且是 git 仓库、`whitelist.repos` 必须引用已配置仓库、端口 1–65535、并发 1–64、超时 1–86400、保留天数 0–3650、有定时任务必须有 `scheduler.chatId/userId`；失败逐条列出原因且不写文件
- 保存先写同目录临时文件再 rename，原文件复制为 `pisa.config.json.bak`；任何一步失败都不覆盖原文件。保存后返回 `restartRequired`、`backup` 与重启命令
- 重启：页面「重启 pisa」或 `POST /api/restart`（要求 `confirm: true`）。只有 `PISA_SUPERVISED=1`（launchd plist 注入）时进程退出 75 交给看护拉起；否则 409 并给出手动命令
- token/secret：配置文件里只存环境变量名，页面也只显示名字，不读取也不回显值
- 审计：每次写操作追加一行 JSON 到 `<stateDir>/audit.log`（时间、操作者、动作、对象、结果、详情），页面可查最近记录，文件超 1 MiB 轮转为 `audit.log.1`
- 没配 `${web.tokenEnv}` 时启动生成一次性 token，只打印到日志，不落盘
- 写操作走同一个 `Router`：白名单、状态机、合并前的验证与快进逻辑与 IM 完全一致

### 管理 API

脚本与 agent 不需要直连 SQLite：同一个 `127.0.0.1` 服务上有管理路由，鉴权与 Web 控制台共用 token（`x-pisa-token` 或 `Authorization: Bearer`）：

```bash
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/state
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/tickets/t_20261128_ab12cd
curl -s -X POST -H "x-pisa-token: $PISA_WEB_TOKEN" -d '{"confirm":true}' http://127.0.0.1:8787/tickets/t_20261128_ab12cd/retry
curl -s -X POST -H "x-pisa-token: $PISA_WEB_TOKEN" -d '{"confirm":true}' http://127.0.0.1:8787/tickets/t_20261128_ab12cd/stop
curl -s -X POST -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/executor/pause
curl -s -X POST -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/executor/resume
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/settings
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/service
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/improve
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" "http://127.0.0.1:8787/api/history?status=failed&repo=demo&page=1&pageSize=20"
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/repos
curl -s -X POST -H "x-pisa-token: $PISA_WEB_TOKEN" -d '{"confirm":true,"id":"t_x","zone":"running"}' http://127.0.0.1:8787/api/queue
```

- `ticket` 就是 pisa 的任务；`/state` 与 `pisa status --json` 同一份投影，额外给出 `executor.paused`
- `retry` 只对 `paused` 任务生效；`stop` 对 queued/paused 直接取消、running 登记取消请求；终态返回 409
- `/api/tasks/:id/<动作>` 与 `/tickets/:id/<动作>` 共用同一张动作表：`cancel` 与 `stop` 同义，`retry`、`merge`、`rewind`、`priority`、`requeue`、`start` 两处行为一致；所有动作都要求 `confirm: true`（`rewind` 的 GET 预览除外），未知动作返回 405 与 `actions` 允许列表
- `executor/pause` 只停止领取新任务，执行中的任务照常收尾；状态落库，重启后仍生效
- `/settings`（等价 `/api/config`）返回配置中心同一份投影；保存要求 `confirm: true`，补丁可按段提交（省略的段保持原值），成功返回 `restartRequired`、`backup` 与重启命令
- `POST /restart`（等价 `/api/restart`）要求 `confirm: true`；看护模式（`PISA_SUPERVISED=1`）下退出 75 由看护拉起，否则 409
- `GET /api/service` 返回 Web/守护进程/执行器状态与启动/停止/重启命令；`POST /api/service/stop` 只接受本机 Host、要求 `confirm: true`，响应后退出 0；`POST /api/service/start` 仅在守护进程心跳失效且看护模式可用时退出 75
- `POST /api/queue` 要求 `confirm: true`：`zone=running` 把排队任务置顶并补槽位，`zone=queued` 把运行中任务先停止再保留分支/工作副本/会话回队，或按 `before` 重排排队顺序
- `POST /api/tasks/:id/priority`（`high|normal|low`）、`POST /api/tasks/:id/requeue`、`POST /api/tasks/:id/start`；管理 API 的 `/tickets/:id/...` 同义，确认策略与响应字段完全相同（见 036）
- `GET /api/history` 支持 `status`（逗号分隔）、`repo`、`from`、`to`、`q`、`page`、`pageSize`，返回 `items`、`total`、`counts` 与 `summary`（成功率/P50/P95/样本）
- `GET/POST /api/repos` 与 `DELETE /api/repos/:alias`：新增校验别名唯一、路径是 git 仓库、remote 可达；移除只改配置与白名单，不删除文件
- `GET /api/improve`、`POST /api/improve/start|pause|stop|direction`：循环状态、方向与间隔，写操作要求 `confirm: true`
- 所有管理路由只监听 `127.0.0.1`；缺失或错误 token 返回 401

### 健康采集

健康检查分两层，都挂在控制台的 HTTP 服务上：

- `GET /health`：不鉴权，只看「活着/没活着」，给本机监控与进程守护用。

```bash
curl -s http://127.0.0.1:8787/health
```

```json
{ "ok": true, "uptimeSec": 8123 }
```

- `GET /api/health`：与管理 API 同一套 token 鉴权，返回完整快照，给需要队列、成功率与每仓库口径的采集脚本。

```bash
curl -s -H "x-pisa-token: $PISA_WEB_TOKEN" http://127.0.0.1:8787/api/health
```

```json
{
  "ok": true,
  "uptimeSec": 8123,
  "queue": 2,
  "running": 1,
  "last24h": { "finished": 12, "succeeded": 11, "failed": 1, "successRate": 0.9166, "durationSamples": 12, "p50Ms": 184000, "p95Ms": 712000 },
  "repos": [{ "repo": "pisa", "running": 1, "queued": 2, "finished24h": 12 }],
  "daemon": { "alive": true, "ageMs": 300, "lastBeat": 1732000000000 }
}
```

- 两个端点的 `ok` 都取守护进程心跳：10 秒内有心跳为 `true` 并返回 200，否则 `false` 并返回 503——HTTP 还活着但调度停了，也算不健康
- `/health` 只回 `ok` 与 `uptimeSec`：仓库清单与任务节奏对监控没有增量价值，不放进不鉴权的读面
- `last24h` 只统计 `succeeded` / `failed`，取消与撤销不算样本；耗时分位用最近邻法，缺 `startedAt` 或 `endedAt` 的任务不进耗时样本
- `repos` 列出配置里的仓库与库里出现过的仓库，任务数全为 0 也保留，便于确认「是没派活还是没跑」
- 响应只有计数与时间，没有需求正文、分支或日志；服务本身只监听 `127.0.0.1`

```json
{
  "web": { "enabled": true, "port": 8787, "tokenEnv": "PISA_WEB_TOKEN", "userId": "<telegram user id>" }
}
```

`userId` 是页面派出任务的请求者，必须在 `whitelist.users` 里；不配时取 `PISA_CLI_USER` 或 `$USER`。`chatId` 默认 `"web"`，只用于内部记账。也可以 `bun run src/index.ts --web` 临时开启，`--web` 会忽略 `web.enabled`。

## 多仓库

`repos` 可以写多个仓库，入口用 `@别名` 指定这次任务落在哪个仓库；不带别名时走第一个（默认仓库）。

```json
{
  "trigger": "/pisa",
  "whitelist": { "users": ["<telegram user id>"], "repos": ["pisa", "family"] },
  "repos": [
    { "alias": "pisa", "path": "/absolute/path/to/pisa", "baseBranch": "main" },
    { "alias": "family", "path": "/absolute/path/to/family", "baseBranch": "main" }
  ]
}
```

```
/pisa @family 改一下首页     群聊或带触发词
@family 改一下首页           私聊可以直接说
```

- 别名在 `repos` 里精确匹配；写错时不会被吞掉，任务仍进默认仓库，正文保留原文
- 别名可以放在触发词前：`@family /pisa 改一下首页` 与 `/pisa @family 改一下首页` 等价
- 接单回执写明 `仓库：<别名>`，不用回忆默认仓库是哪个
- 续跑固定在父任务所在仓库，别名不会把续跑带到别的仓库

## 主动发现

两种触发方式，都不需要人 @：

```json
{
  "proactive": {
    "keywords": {
      "enabled": true,
      "words": ["挂了", "报错", "失败"],
      "cooldownSec": 600
    },
    "probe": {
      "enabled": true,
      "command": "gh run list --limit 1 --json conclusion -q '.[0].conclusion' | grep -q success",
      "intervalSec": 300,
      "chatId": "<telegram chat id>",
      "userId": "<telegram user id>",
      "prompt": "CI 有失败，定位并修复"
    }
  }
}
```

- **关键词**：群里出现这些词且没人带触发词，自动开单（同一群有冷却）
- **探针**：定时跑一条命令，退出码非 0 就开单；命令写法自由，CI、探活、磁盘检查都能接。同一故障（退出码 + 输出）在 `cooldownSec` 窗口内只开一单，状态落库，进程重启后继续生效

## 定时任务

cron 到点自动开单，链路与 IM 消息相同：排队、独立工作副本、执行、回执。

```json
{
  "scheduler": { "chatId": "<telegram chat id>", "userId": "<telegram user id>" },
  "schedules": [
    { "id": "morning", "cron": "0 9 * * 1-5", "prompt": "检查昨天以来的 CI 失败并修复", "repo": "pisa" },
    { "id": "monthly", "cron": "0 0 1 * *", "prompt": "升级依赖并跑测试", "enabled": false }
  ]
}
```

- cron 为 5 段 `分 时 日 月 周`，按进程本地时区；支持 `*`、`*/n`、逗号列表、区间 `a-b`、区间步长 `a-b/n`，周 `7` 等同周日
- `scheduler` 决定任务挂在谁的会话下，缺省时 `schedules` 不生效
- `enabled: false` 保留配置但不触发；`repo` 省略时走默认仓库
- 每 30 秒检查一次；同一分钟只投一次，进程重启也不会重投
- 投递抛错时 pending 行留在库里，之后每一轮 tick 都重试（不看当前分钟是否还命中 cron），进程重启后继续；成功后写 `cron-claim` 占位，Router 按 `eventId` 去重，最终只建一个任务
- 重启或长暂停跨过触发点时补跑该 job 最近一次错过的触发：事件键用被错过那一分钟的原键，往回最多找 366 天，只补最近一次；新增 job 或首次启动没有历史时不补
- `id` 重复或 cron 非法的 job 在启动日志告警后跳过，不影响其他 job
- `/pisa schedules`（私聊 `/schedules`）查看 id、cron、仓库与启用状态

## 数据保留

事件去重记录、进度文件、任务日志都会随运行时间增长，按下面的规则回收：

```json
{ "retentionDays": 30 }
```

- `retentionDays` 默认 30；≤ 0 关闭每日清理，回收照常
- 每小时检查一次，启动时立即跑一次；同一本地日期只清理一次，重启不重复
- 清理对象：结束时间早于 `now - retentionDays` 的终态任务（成功 / 失败 / 取消 / 撤销）的 `events` 行与 `.pisa/progress/<任务号>.jsonl`；任务行与账本保留，看板与撤销照常可用
- 不属于任何任务的占位行（cron 每分钟占位等）按写入时间过期；不这样清它们没有任务行可依附，永远涨
- 单个任务日志超过 10 MiB 时轮转为 `<任务号>.log.1`，只保留一代，主文件继续写
- 每周 VACUUM 一次并 checkpoint，数据库文件实际缩小；同一 ISO 周只执行一次

## GitHub 评论（PR / Issue）

评审人和维护者可以直接在 PR / Issue 评论里派活，不用绕回 IM：

```json
{
  "github": {
    "enabled": true,
    "intervalSec": 120,
    "tokenEnv": "GH_TOKEN",
    "repos": [
      { "repo": "owner/pisa", "chatId": "<telegram chat id>", "userId": "<telegram user id>" },
      { "repo": "owner/site", "chatId": "<telegram chat id>", "userId": "<telegram user id>" }
    ]
  }
}
```

- `repos` 里的每个仓库独立轮询、独立增量下界；`intervalSec` 与 `tokenEnv` 仍是全局配置
- 旧的单仓库写法 `repo` + `chatId` + `userId` 继续可用；`repos` 非空时优先，旧字段被忽略
- 某个仓库拉取或类型判定失败只影响它自己：本轮不推进它的下界，其它仓库照常
- 轮询仓库的 Issue 评论（PR 评论走同一个 API），默认 120 秒一轮
- 只认正文（去首尾空白）以 `/pisa ` 开头的评论，其余一律忽略
- 启动时刻作为下界，不回放历史评论；拉取失败不推进下界，下一轮继续
- 同一条评论按「仓库 + 评论 id」去重（事件 id `github:comment:<repo>:<id>`），重启、轮询重叠都只建一个任务
- 编号先判定类型（`gh api repos/<repo>/issues/<n>` 看有没有 `pull_request`）：失败就不投递，该仓库本轮也不推进下界
- PR 上已有成功任务时直接在该任务的分支上继续并更新原 PR（不新开分支、不新建 PR）；任务按仓库匹配，`o/a#7` 与 `o/b#7` 互不干扰。上下文带 PR 号与原评论；没有就按普通任务处理，正文是去掉触发词的部分
- Issue 评论产生的任务从主干开新分支，不继承任何父分支；完成后把摘要回帖到该 Issue
- Issue 来源的任务新建 PR 时，正文追加一行 `Closes #<n>`，合并 PR 后自动关闭 Issue
- 复用分支的任务失败或取消时保留共享分支；任务自己新建的 `pisa/<任务号>` 才会被清理
- 任务成功后把摘要（限 3000 字）回帖到评论所在的仓库；旧任务或没有仓库记录时回退到配置里的单仓库；回帖失败进 outbox 按 2s→60s 退避重试，任务状态不变
- GitHub 评论产生的任务仍落在本地默认仓库：配置里没有 GitHub 仓库到本地别名的映射

`gh` 需要认证：`tokenEnv` 指定的环境变量（默认 `GH_TOKEN`）会被读进 `process.env.GH_TOKEN`，`gh` 只认 `GH_TOKEN` / `GITHUB_TOKEN`。任务归属由各仓库条目的 `chatId` / `userId` 决定（旧写法为顶层字段）；评论者本身默认不鉴权，要限制就把 login 写进 `policy.sources.github.allowed`，名单外的评论直接拒绝。

### PR 自动评审

打开 `github.review.enabled` 后，轮询会额外检查每个监听仓库的 open PR，对没评审过的 head SHA 建一个只读评审任务：

```json
{
  "github": {
    "enabled": true,
    "repos": [{ "repo": "owner/pisa", "chatId": "...", "userId": "..." }],
    "review": { "enabled": true }
  }
}
```

- 评审只读：不检出仓库、不建 worktree 或分支、不交付、不推送；Worker 在空的临时目录里只看 `gh pr diff` 的结果
- diff 在创建任务时拉取，超过 60000 字符截断并在正文注明；拉取失败不建任务，下一轮重试
- 去重键是 `(github:<repo>:pull:<n>:review, head SHA)`，落在 `triggers` 表，重启后仍有效；同一 PR 推了新提交会重新评审
- 结论以评论回帖到 PR，标题是「评审完成」；失败或取消不回帖
- 评审任务沿用对应仓库条目的 `chatId` / `userId`，开始、完成、失败都会回到该会话
- 开关关闭（缺省）时完全不调用 `gh pr list`，评论派活不受影响

## 自举

pisa 可以改自己：

1. 给机器人发需求（或从 webhook 投递），Worker 在 `pisa/<任务号>` 分支上改代码
2. `/pisa merge <任务号>`：在临时副本按 `worker.envAllow` 白名单环境跑 `bun test`（超时 `worker.verifyTimeoutSec`，默认 600 秒，超时杀掉进程并拒绝合并），通过后 `--ff-only` 合入 `main`
3. 看护模式（`PISA_SUPERVISED=1`）下进程退出，`scripts/supervise.sh` 拉起新代码

这条链路已经实测：任务改 README → merge → 进程 PID 变化 → 新内容生效。

## 常驻（launchd）

安装、日志、升级重启与卸载见 [deployment.md 的「首次安装」与「停止与卸载」](./deployment.md#2-首次安装)。多份 worktree 同时安装会互相覆盖，只保留一份。

## 完整配置项

[`pisa.config.example.json`](../pisa.config.example.json) 是全量示例，含 `worker`、`delivery`、`channels`、`web`、`webhook`、`triggers`、`github`、`scheduler`、`proactive` 与 `retentionDays`。

解析是浅合并：只写要覆盖的键，其余取 `src/config.ts` 里 `DEFAULT_CONFIG` 的默认值。`webhook`、`github`、`scheduler`、`proactive` 没有默认值，缺省即关闭。
