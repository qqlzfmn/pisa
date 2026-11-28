# 变更记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。本文件从 `0.1.0` 起记录；版本号以 `package.json` 为准。

## [Unreleased]

### 新增

- 管理页 UI/UX 控制中心：服务区显示 Web/守护进程状态并支持停止（退出 0）/重启（退出 75）/启动（心跳失效时），持续改进循环可填方向与间隔并开始/暂停/停止（每轮派 `source=improve`、`mode=review`、优先级 low 的提案，停止不影响运行中任务）；运行中/排队支持拖拽（运行区置顶补槽位、排队区重排或先停止再保留分支/工作副本/会话回队）与 per-task `high/normal/low` 优先级（排队按优先级→手动顺序→创建时间领取，人类任务默认 normal、自动提案默认 low）；新增历史区（状态/仓库/时间/关键词筛选、分页、成功率与 P50/P95/样本）；仓库区新增时校验别名唯一、路径是 git 仓库、remote 可达，移除只删配置与白名单、不删除文件；耗时图改为堆叠柱（底 P50、顶 P95−P50，tooltip 含样本数），另给按仓库图；新增 `/api/service`、`/api/improve`、`/api/history`、`/api/repos`、`/api/queue`、`/api/tasks/:id/priority|requeue|start`，全部要求 `confirm: true` 并写审计（`src/improve.ts`、`src/repos.ts`、`src/store.ts`、`src/router.ts`、`src/web.ts`、`src/web-ui.ts`、`tests/control-center.test.ts`、`docs/specs/030-control-center/`）
- 管理页面配置中心：控制台直接编辑 `trigger`、`whitelist`、`repos`（新增/删除/启用）、`worker`（含 `verifyTimeoutSec`/`envAllow`）、`delivery`、`channels`、`web`、`webhook`、`github`、`scheduler`、`schedules`、`proactive`、`retentionDays`，页面显示当前迭代仓库；保存前按段校验未知键、别名唯一、路径必须是 git 仓库、端口/并发/超时/保留天数范围、白名单与仓库引用、定时任务需要 `scheduler` 身份；写入使用临时文件 + rename，原文件保留为 `.bak`，失败不覆盖；`POST /api/restart`（管理 API `/restart`）在看护模式（`PISA_SUPERVISED=1`）下退出 75 交给看护重启；凭据只显示环境变量名（`src/config-edit.ts`、`src/config.ts`、`src/web.ts`、`src/web-ui.ts`、`src/web-ui-config.ts`、`src/index.ts`、`tests/config-edit.test.ts`、`tests/web.test.ts`、`docs/specs/027-config-center/`）
- 管理 API 与可脚本化 CLI：本机 Web 服务新增 `GET /state`、`GET /tickets/:id`、`POST /tickets/:id/retry|stop|merge`、`GET/POST /tickets/:id/rewind`、`POST /executor/pause|resume`、`GET/POST /settings`，与 Web 共用 `127.0.0.1` 与 token 请求头鉴权；CLI 新增 `run`/`stop`/`merge`/`rewind`/`settings`，`status`/`logs` 支持 `--json`，管理命令使用 0 正常 / 1 需重启 / 2 部件错误 / 3 待配置四档退出码，旧命令保持 0–5 不变；执行器暂停落 `meta`，暂停期间不再领取新任务（`src/executor.ts`、`src/router.ts`、`src/web.ts`、`src/cli.ts`、`tests/mgmt.test.ts`、`docs/specs/026-mgmt-api/`）
- Runtime 能力清单：`worker.capabilities.default` 与 `worker.capabilities.repos.<别名>` 按仓库声明可读/可写目录、可用环境变量（密钥）、可访问域名、GUI 开关与额外禁止命令，缺省一律拒绝；任务开工前解析成一份清单，落到任务记录 `tasks.capabilities`，通过 `PISA_CAPABILITIES` 交给 guard 并写进提示词；越界调用被拒绝且逐条写入 `task_violations`，回执提示次数；启动日志逐个仓库打印生效清单（`src/capabilities.ts`、`extensions/guard.ts`、`src/store.ts`、`tests/capabilities.test.ts`、`docs/specs/025-runtime-capabilities/`）
- 提示词分层与版本：Worker 与评审的八段提示词可被配置文件同级的 `prompts/prompts.json` 按键覆盖，未覆盖段落回退内置正文；未知键、空正文、缺版本号、坏 JSON 在启动时报错；生效版本为「声明版本@8 位内容摘要」，`/pisa prompts` 查看版本与每段来源，`/pisa prompts diff [键]` 看行级差异；评审标准可覆盖，diff 围栏与截断仍由代码组合（`src/prompts.ts`、`src/adapters/omp.ts`、`src/pr-review.ts`、`tests/prompts.test.ts`、`docs/specs/024-prompt-layers/`）
- Worker 槽位与人类优先通道：槽位按普通/人类两档显式计数，普通任务仍受 `worker.concurrency` 限制；人类追问（`continue`、回复任务消息、PR 评论续跑、`resume`）可额外占用 1 个保留槽位，普通槽位满时立即穿插，新派活不能占用保留槽位、也不会插队；`/pisa status` 首行显示槽位占用，排队行显示等待原因，CLI JSON 与 Web `/api/tasks` 同步给出 `slots` 与 `queueReason`（`src/slots.ts`、`src/router.ts`、`src/status.ts`、`tests/slots.test.ts`、`docs/specs/023-slot-priority/`）
- 来源准入与策略版本：`policy.sources.<来源>` 按「名单内/外 × 是否 @」四格与 `accept`（`auto`/`observe`/`off`）决定谁能派活，名单留空沿用不限制；任务落库记下 mandate 与 8 位策略版本，`/pisa policy` 查看规则、版本与未结束任务的版本分布；飞书群消息按 `@_user_N`/`@_all` 判定是否 @（`src/policy.ts`、`tests/policy.test.ts`、`docs/specs/022-policy-admission/`）
- Web 控制台 Phase 2：页面新增趋势图（成功率、耗时 P50/P95、队列深度与运行数，按小时分桶，`GET /api/metrics?hours=`）、配置编辑（`GET/POST /api/config`，保存前校验别名与 id、并发 1–64、超时 1–86400、cron 与仓库引用，原子写回并提示重启生效，未开放的 `worker.extraArgs`/`envAllow` 原样保留）、撤销预览与执行（`GET/POST /api/tasks/:id/rewind`，复用 `Router.rewindPreview/rewindExecute`）与审计视图（`GET /api/audit`，写操作追加到 `<stateDir>/audit.log`，超 1 MiB 轮转）；派活、取消也要求 `confirm: true`（`src/config-edit.ts`、`src/audit.ts`、`tests/config-edit.test.ts`）
- PR 自动评审：`github.review.enabled` 打开后，`GithubWatcher` 每轮列出 open PR，对未评审的 head SHA 拉取 diff 并投递只读评审任务（不建分支/worktree、不交付）；结论以评论回帖到 PR，同一 PR 同一 head SHA 只评审一次，新提交重新评审（`src/pr-review.ts`、`tests/github-review.test.ts`）
- 通用触发适配层：`src/triggers/` 下定义 `TriggerAdapter`（验证、归一化、去重键）与 `dispatch`，新增 GitHub Actions（`X-Hub-Signature-256`）、飞书（`X-Lark-Signature` + 时间窗口）、企业微信（`msg_signature` + AES-256-CBC）三个 HTTP 入口与 `fs.watch` 文件监听，四个入口分别按仓库、群/发送者、发送者、路径白名单过滤；`triggers` 配置项控制启用、端口与密钥环境变量，密钥缺失时入口回 503 而不是退化免签
- 健康与任务指标：健康检查分两层——不鉴权的 `GET /health` 只回 `ok` 与 `uptimeSec`，需 token 的 `GET /api/health` 返回队列深度、running 数与最近 24h 成功率/耗时分位/每仓库任务数；`ok` 取守护进程心跳，心跳停止时返回 503。看板与 `pisa status --json` 附带同一口径的 24h 汇总（`src/metrics.ts`）
- `triggers` 表：任务创建改为按触发身份（`source` + 线程 + 消息 + 版本 + 载荷指纹）落库，触发器与任务同一事务；旧库在 `Store` 构造时按任务自身信息补齐，重放旧事件不会重复建单
- 编辑与线程归属：同一消息的新版本按 `version` 留痕，任务仍在排队就更新需求正文；同线程不带命令的后续消息并进未结束任务的上下文
- 入口身份字段：`IncomingMessage` 新增 `threadKey` / `messageKey` / `version` / `actor`；Telegram 处理 `edited_message` 与论坛话题线程，GitHub 评论用 `updated_at` 作版本、评论作者作 actor，webhook 接受 `threadKey` / `version`
- 任务阶段投影：`TaskJson` 增加只读的 `stage` / `stageLabel`，由 `status`、`branch`、`prUrl` 派生，回答「在等谁」（`person/answer` 等你处理、`person/review` 等你评审、`working/queued` 等空闲槽位、`working` 执行中、`idle` 无待办）；`/pisa status`、`pisa show`、Web 控制台与 `/api/tasks` 共用同一张规则表，原有 `status` 不变（`src/stage.ts`）

### 修复

- 定时任务投递失败不再永久丢掉那一分钟：投递前先把触发分钟登记到 `schedule_pending`，失败保留、之后每一轮 tick 都重试（不再要求当前分钟仍命中 cron），进程重启后继续；成功才写 `cron-claim` 占位并删 pending，Router 按 `eventId` 去重，最终只建一个任务；重启或长暂停跨过触发点时按每个 job 的 `scheduler:last_tick:<id>` 补跑最近一次错过的触发（往回最多 366 天，新增 job 或首次启动不补）（`src/scheduler.ts`、`src/store.ts`、`src/config.ts`、`tests/scheduler.test.ts`、`docs/specs/009-scheduler/spec.md`、`docs/operations.md`）
- 同一 `stateDir` 只允许一个守护进程：启动时先获取 `<stateDir>/pisa.lock`，锁文件先写临时文件再 `link` 到目标路径，目标路径不会出现空文件窗口，第二个实例读到存活 pid 后打印占用者并以 1 退出；陈旧锁（持有者已退出，或空/坏内容超过 5 秒宽限期）用 `rename` 原子摘走、核对内容后接管，两个实例同时接管也只有一个能成功；正常退出（含 SIGINT/SIGTERM）与 `process.exit` 都只删自己那把锁（按随机 nonce 判定），不会误删接管者的锁，崩溃留下的锁由下一个实例按 pid 清理（`src/instance-lock.ts`、`src/index.ts`、`tests/instance-lock.test.ts`）
- 趋势页耗时堆叠柱不再根根撑满到顶：堆叠段原用 `.bar` 的 `flex: 1`，在列方向上 `flex-basis: 0` 会盖掉按 P50/P95 算出的分段高度，每格都被均分成两半、看起来和百分比堆叠一样；堆叠段改用独立的 `.seg`（不参与 flex 增长，段间不留缝），柱高回到按各桶/各仓库自身 P50 与 `P95−P50` 相对窗口峰值缩放（`src/web-ui.ts`、`tests/web-ui.test.ts`）
- 浏览器地址栏不再留 token：`?token=` 降级为一次性交换，`GET /ui?token=` 与 `GET /?token=` 校验通过后下发 `HttpOnly` cookie 并 302 到 `/ui`，token 不再进入历史、书签或被记录的 URL；`?token=` 不再是 API 凭证（`/api/*`、`/state`、`/settings` 等只认 `Authorization: Bearer`、`x-pisa-token` 与 cookie），页面也不再往请求里拼 `?token=`（`src/web.ts`、`src/web-ui.ts`、`tests/web.test.ts`、`docs/specs/015-web-console/`）
- guard 按路径拦凭据目录：bash 参数与 `read`/`write` 等文件工具的路径先展开 `~`、`$HOME`、`${HOME}` 并按 workdir 解析，命中 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker/config.json`、`~/.config/gh`、`~/.netrc`、`~/.npmrc`、`~/.git-credentials`、`/etc/shadow` 即拒绝，堵住「`cat ~/.ssh/id_rsa`、`cp ~/.netrc .` 把本机凭据写进工作副本再随分支与 PR 交付」；逃生门只有 `readDirs`/`writeDirs`，配置里的 `~`/`$HOME` 同样展开（`extensions/guard.ts`、`src/capabilities.ts`、`tests/guard.test.ts`、`tests/capabilities.test.ts`、`docs/specs/014-worker-guard/`、`docs/specs/025-runtime-capabilities/`）
- guard 能力清单补齐就地写入/解包类命令：`sed -i` 的文件（含 `-i.bak`、`--in-place`、`-e/-f` 脚本形态）、`dd` 的 `of=`、`rsync` 的目标、`unzip -d`、`tar -C`/`--directory` 都按可写目录校验，不再让一次提示词注入改写系统文件或部署目录；相对路径仍视为工作副本内，`sed` 无 `-i` 与 sed 脚本里的路径不误判（`extensions/guard.ts`、`tests/guard.test.ts`、`docs/specs/025-runtime-capabilities/`）
- 「放回队列」意图落库：管理页把运行中任务拖回排队区时，`cancel_requested` 与新增的 `tasks.requeue_requested` 一条语句写库，删掉只在进程内存在的 `pendingRequeue` 集合；进程在 Worker 退出前重启，`recoverInterrupted` 先兑现回队意图（任务回 `queued`，代次加一，保留工作副本、分支、会话与上下文），不再退化成 `cancelled` 要人工重派；显式取消会清掉未兑现的回队意图，回队兑现后两个标记一起清零，启动日志与恢复计数新增 `requeued`（`src/store.ts`、`src/router.ts`、`src/types.ts`、`src/index.ts`、`tests/router.test.ts`、`docs/specs/033-requeue-intent-persisted/`）
- 取消即否决交付：`cancel_requested` 在交付阶段同样生效。进入 `GitDeliverer.deliver` 先查一次，已取消则连提交都不做、不入队 push/pr；推送返回后、建 PR 之前再查一次，已取消则不再建 PR；`runTask` 按取消收尾（删工作副本与自建分支、清未完成 effect、任务转 `cancelled`），不再出现「取消中」后仍推送、建 PR 并判 `succeeded` 的情况（`src/deliver.ts`、`src/router.ts`、`src/types.ts`、`tests/deliver.test.ts`、`tests/router.test.ts`、`docs/specs/032-cancel-vetoes-delivery/`）
- 生命周期回执不再静默丢失：接单/失败/完成/取消四类必须说的消息改为经 outbox（`notify` 行，键 `<任务号>:<accepted|failed|done|cancelled>:<代次>`）先落库再发送，发不出去按退避重试、进程重启后补发、同一键只投递一次；代次是任务的第几轮，放回队列时加一，再次接单与再次取消拿到新键，不会被上一轮已 done 的行吞掉；`TelegramChannel.send` 在 429 冷却期内抛错交给 outbox 重试，不再返回空回执把「没发出」当成「已发送」；过程消息与其它回执不进队列，消息条数不变（`src/effects.ts`、`src/router.ts`、`src/channels/telegram.ts`、`src/store.ts`、`src/types.ts`、`tests/router.test.ts`、`tests/telegram.test.ts`、`docs/specs/029-lifecycle-receipts/`）
- 交付有上限、失败不再假成功：`commitAll`/`pushBranch`/`createPr`/`findPr` 支持 `delivery.timeoutSec`（默认 600 秒），到点 SIGKILL，`deliver` 的等待同样有预算，网络半挂不再占住槽位、取消请求也能被处理；推送失败或超时不再把任务判 `failed`（此前 `cancelTask` 会删掉刚入队的 push 行），改为任务 `succeeded` + `tasks.delivery_error`「推送未完成，已入队重试」，行留在 outbox 退避重试；重试耗尽时 `EffectQueue.onTerminal` 把「推送失败，已停止重试」写回任务且同一任务只提醒一次，`/pisa status` 标「交付未完成」，`/pisa reconcile` 列出该任务与 `/pisa retry <任务号>`（`src/git.ts`、`src/deliver.ts`、`src/effects.ts`、`src/router.ts`、`src/store.ts`、`src/status.ts`、`src/reconcile.ts`、`tests/deliver.test.ts`、`tests/effects.test.ts`、`tests/router.test.ts`、`docs/specs/028-delivery-reliability/`）
- 取消/超时不再只杀直接子进程：Worker 以独立进程组启动，取消、超时、卡死与正常退出后都对整组补 `SIGKILL`，`Worker.run` 等到组内进程全部退出才返回，之后 Router 才删工作副本、写终态；agent 派生的孙进程不会在已删除的目录里继续写，也不会再持有 stdout/stderr 让 `run()` 挂住（`src/worker.ts`、`tests/worker.test.ts`、`docs/specs/001-router-worker/spec.md`）
- 会话 id 不再依赖过程消息开关落库：`notifications.progress` 默认关闭时 Router 仍轮询进度文件写入 `session_id`，Worker 结束时再补读一次最后一行；默认配置下崩溃的中断任务现在能判为 `paused` 并用 `/pisa resume` 续跑，开关只控制转发（`src/router.ts`、`tests/router.test.ts`、`docs/specs/005-crash-resume/`）
- 恢复前重校验：`/pisa resume` 按任务记录的来源与原发起人用当前策略重判，并重跑白名单与仓库检查；降权、名单外或来源关闭时拒绝恢复并回 `旧版本 → 当前版本`（此前被降权的用户仍能拉起中断任务）
- 探针告警跨重启幂等：失败签名与触发时间写入 `meta` 的 `probe:<jobId>`，`eventId` 由签名与冷却窗口推导；崩溃循环重启不再为同一故障重复开单、重复提 PR
- webhook 事件号越界占用：`eventId` 必须以 `webhook:` 开头，`cron:` / `github:comment:` / `telegram:` 等通道命名空间返回 400，避免持有 webhook token 的一方先占定时任务与评论派活的键；token 改常量时间比较（长度不等 403），正文上限 64 KiB（413）
- 被拒的投递不再占事件号：事件占位排在鉴权与正文校验之后、任务落库之前，非白名单用户投递同一个 `eventId` 不会让随后的合法投递被静默丢弃
- 恢复中断任务不再重放旧过程消息：`resume` 从进度文件已写位置继续轮询，上一轮推送过的工具调用不会在重启后重复出现
- 重启恢复尊重 `cancel_requested`：执行中说 `cancel` 的任务遇进程重启直接落 `cancelled`，不会再变成 `paused` 被后续 `resume` 复活；启动日志与恢复表同步三类计数
- 同一 PR 只有一条工作线：PR 评论所属 PR 已有未结束的评论任务（`Store.activeTaskByPr`，`reply_pr` + `queued`/`running`/`paused`）时，Watcher 仍投递该任务号为 `continueFrom`，Router 占位 `eventId` 后回一条「PR #n 的任务 t_x 正在进行，结束后再发评论」，不再另开从 base 出发的任务；重复投递静默，父任务结束后同一条评论照常续跑
- 合并闸门按最小权限执行验证：`/pisa merge` 在验证副本跑 `bun test` 时只给 `worker.envAllow` 白名单里的环境变量（不再是 pisa 全量 env，`GH_TOKEN`、`PISA_TELEGRAM_TOKEN` 不进子进程），并加超时 `worker.verifyTimeoutSec`（默认 600 秒）；超时用 SIGKILL 杀掉进程、回执写明「验证超时」，`main` 保持不变。测试输出进回执前统一 `redact`

### 变更

- 管理页信息分层：主视图依次是概览统计（运行/排队/中断/最近完成/24h 成功率与分位）、派活、持续改进（方向与间隔，开始/暂停/停止）与运行中、排队、最近完成三张摘要表，派活与改进循环随看板每 5 秒刷新；服务、趋势、历史、仓库、配置中心、审计、任务详情改为页内大弹框（X、遮罩、Esc 关闭，焦点还原与 Tab 循环，打开时锁定滚动，≤720px 全屏），任务列表只留任务号/仓库/状态/阶段/耗时/内容/日志，优先级编辑与动作进任务弹框（`src/web-ui.ts`、`src/web-ui-dialog.ts`、`src/web-ui-config.ts`、`tests/web-ui-dialog.test.ts`、`tests/ui-dom.ts`、`docs/specs/031-layered-modals/`）
- `/pisa retry <任务号>`：把重试耗尽的交付动作放回队列立即补做，成功时补记 `task_effects` 并清掉 `delivery_error`（`src/router.ts`、`src/config.ts`）
- 交付提交按路径与内容拦截敏感文件与凭据：`.github/workflows/**`、`.github/actions/**`、`.env*`、`*.pem`、`*.key`、`id_*`、`.npmrc`、`.netrc`、`**/secrets*` 命中路径名单，或 `git diff --cached -U0` 的新增行命中私钥块、`AKIA`/`ghp_`/`github_pat_`/`sk-`/`xox*` token 与三段式 JWT，整份文件都用 `git reset` 剔出索引，回执列出未提交路径；只扫本次新增行，历史样例文本不误伤，读取索引内容失败时中止提交；全部被拦时不产生空提交（`src/git.ts`、`tests/deliver.test.ts`、`docs/specs/018-delivery-path-guard/`）
- 推送、建 PR、回帖改为经 outbox 执行：失败不再只记日志，退避到期后自动补发；建 PR 失败仍退回 `compare` 链接，任务终态不变
- README 从配置说明改为产品首页：一句话定位、三类读者路径、30 秒上手、架构图与分层表、三个带预期输出的场景、与 CNB NPC / Copilot cloud agent 的边界对比、FAQ、已知限制、演示 GIF（`docs/assets/demo.gif`）
- 配置与运维细节（全部配置项、IM/CLI 命令、webhook、多仓库、GitHub 评论、定时、保留）迁到 [docs/operations.md](./docs/operations.md)，安装、升级与 launchd 见 [docs/deployment.md](./docs/deployment.md)，README 只保留入口

### 新增

- 文档 cookbook：新增 [docs/domain.md](./docs/domain.md) 术语表、[docs/deployment.md](./docs/deployment.md) 安装/升级/回滚/退出码/排障表、[docs/extending.md](./docs/extending.md) 加 Source 与 WorkerAdapter 的完整步骤与测试；架构、README、CONTRIBUTING 与 operations 改为互链，operations 不再重复安装与 launchd 全文（`tests/docs-cookbook.test.ts`）
- Outbox（`src/effects.ts` + `effects` 表）：外部动作先落库再执行，同一 `(kind,key)` 只执行一次，失败按 2s→60s 指数退避（最多 10 次），进程重启后继续重放；推送与建 PR 在仓库根目录执行，工作副本删掉后重试仍可用
- `LICENSE`（MIT），徽章与 GitHub 仓库许可字段据此生效
- `tests/docs-links.test.ts`：所有 Markdown 的相对链接必须有落点，README 的页内锚点必须落在真实标题上

## [0.1.0] - 2026-11-18

### 新增

- Router + Worker：一个入口收消息，按仓库分派到隔离 worktree 执行，结果回到原会话
- 多 Worker 并行，`worker.concurrency` 控制上限（默认 2），任务级隔离
- 通道：Telegram（私聊直说、群聊需触发词）、本地 CLI、webhook `POST /event`（`127.0.0.1` + `x-pisa-token`）
- GitHub 评论派活：多仓库轮询，按仓库隔离增量下界与去重；PR 上已有任务则接续分支，Issue 来源的任务开新分支并回帖，PR 正文带 `Closes #<n>`
- 主动发现：群聊关键词触发 + 定时探针（命令退出码非 0 即开单）
- 定时任务：cron 到点开单，同一分钟只投一次，`/pisa schedules` 查看
- 崩溃恢复：`running` 任务在进程重启后转 `paused`，`/pisa resume` 拉回；孤儿任务收口、任务级超时
- `/pisa rewind`：只读预览并撤销任务副作用（PR、本地与远程分支、工作副本），已合并任务用 revert 提交回退
- `/pisa merge`：临时副本跑 `bun test`，通过后 `--ff-only` 合入 main，看护进程拉起新代码
- Agent CLI（`pisa task/wait/status/show/logs/cancel`）与 `skills/pisa/` 可复用 skill
- Worker 边界 guard：拦截 push、rebase、`reset --hard`、`clean -f`、分支切换与删除、`worktree remove`、`commit --amend`、sudo、`rm -rf /`、workdir 外的文件读写；规则见 `docs/specs/014-worker-guard/`
- 数据保留：`retentionDays` 定期清理事件与进度文件，日志按 10 MiB 轮转，每周 VACUUM
- 仓库工程化：GitHub Actions 跑 `bun test` 与 `bunx tsc --noEmit`；Issue 表单（bug / feature）；PR 模板含验证与回滚说明；新增 [CONTRIBUTING.md](./CONTRIBUTING.md)、[SECURITY.md](./SECURITY.md)、本文件
