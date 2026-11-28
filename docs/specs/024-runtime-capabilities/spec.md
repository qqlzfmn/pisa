# 024 · Runtime 能力清单

- 状态：implemented
- 关联：014-worker-guard（命令与路径拦截）、014-worker-env-allowlist（环境变量白名单）、022-policy-admission（派活准入）
- 改进项：`seed:runtime-capabilities`

## 1. 问题

Worker 以 pisa 进程的用户身份裸跑：环境变量只有一份全局白名单，文件边界只有「工作目录内」，命令只有一份固定 denylist。出了事只能回答「拦过哪些命令」，答不上「这个任务本来被允许碰什么」：

- 权限没有按仓库或任务类型区分：同一份白名单下，只读评审任务与改代码任务能拿到的密钥、目录完全一样。
- 没有「网络域名」与「GUI」维度：`curl`、`open` 这类命令既不在放行清单里，也没有被明确拒绝，实际处于灰色地带。
- 拦截只出现在对话过程消息里，`notifications.progress=false` 时连这条也没有；任务记录（`<stateDir>/logs/<taskId>.log`）里查不到越界尝试。
- 默认值不可见：启动日志只有环境变量名，没有可写目录、可访问域名与 blocked 命令。

## 2. 目标

- 每个任务在创建时解析出一份能力清单：可读目录、可写目录、可继承的密钥变量、可访问域名、是否允许 GUI、额外 blocked 命令。
- 配置按仓库与任务类型覆盖，未声明的维度默认拒绝。
- 任务启动时把清单物化成子进程环境（env 与 `PISA_CAPABILITIES`）、可写目录与 blocked 命令；启动日志按仓库打印默认清单。
- 越界命令由 guard 拒绝，并写入该任务的日志（任务记录），不依赖过程消息开关。
- GUI 是独立开关：默认关闭，显式打开后不再拦截 `open` 等 GUI 命令。
- 默认与放行两条路径都有测试。

## 3. 用户故事

### US-1 默认拒绝

作为维护者，未配置能力时，Worker 执行 `curl https://example.com`、`open foo`、`echo x > /tmp/a`、`write /etc/passwd` 都被拒绝，并在这条任务的日志里留下记录。

### US-2 按仓库放行

作为维护者，我在 `capabilities.repos.demo` 里声明 `domains: ["example.com"]`、`gui: true`、`env: ["GH_TOKEN"]`，demo 仓库的任务可以访问 `example.com` 与 `api.example.com`，可以调用 GUI 命令，子进程能拿到 `GH_TOKEN`；访问其它域名仍被拒绝。

### US-3 按任务类型收窄

作为维护者，我在 `capabilities.modes.review` 里只给工作目录与只读目录，评审任务既不能写工作目录之外，也拿不到修改类任务多出来的密钥。

### US-4 可追溯

作为维护者，任务结束后我打开 `<stateDir>/logs/<taskId>.log`，能看到该任务解析出的能力清单与每一次越界命令的工具、参数与拒绝原因。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `capabilities` 配置：`default`、`repos.<别名>`、`modes.<work\|review>`、`tasks.<任务号>` 四层，后者覆盖前者；未配置时等价默认清单 |
| FR-002 | 能力维度：`read`、`write`（相对路径以工作副本为根）、`env`（额外放行的环境变量键）、`domains`（精确域名或子域后缀）、`gui`（布尔）、`blocked`（额外命令名） |
| FR-003 | 默认清单：`read=["."]`、`write=["."]`、`env=worker.envAllow`、`domains=[]`、`gui=false`、`blocked=[]`；默认拒绝网络与 GUI |
| FR-004 | 数组维度替换、环境变量与额外 blocked 追加（`worker.envAllow` 与应用运行必需变量不可被移除） |
| FR-005 | 任务创建时把解析后的清单写入任务记录；旧库补列，旧任务按默认清单运行 |
| FR-006 | `Worker.run` 用清单的 `env` 构造子进程环境，并注入 `PISA_CAPABILITIES`（read/write/domains/gui/blocked） |
| FR-007 | 启动时按仓库打印默认清单与生成的 blocked 命令；生成规则：`domains` 为空时加入网络命令，`gui=false` 时加入 GUI 命令，再并入 `blocked` |
| FR-008 | guard 拒绝：未放行命令名、未声明域名、GUI 关闭时的 GUI 命令、写目录之外的重定向与文件修改类命令、读目录之外的文件工具路径 |
| FR-009 | 文件工具按工具名区分读写：写类工具必须落在 `write`，读类工具落在 `read` 或 `write` |
| FR-010 | 拦截事件写入任务日志（`blocked` 阶段），过程消息开关只控制是否推送到对话，不影响留痕 |
| FR-011 | 能力清单在任务开始时整体写入任务日志（`capabilities` 阶段） |
| FR-012 | `domains` 非空时只放行清单内主机（含子域）；`git fetch/pull/clone` 在 `domains` 为空时拒绝，声明后放行 |

## 5. 验收

1. 默认配置下 `blockBash("curl https://example.com", workdir)`、`blockBash("open foo", workdir)`、`blockBash("echo x > /tmp/a", workdir)` 返回原因；`blockBash("ls -la", workdir)` 放行。
2. 声明 `domains ["example.com"]` 与 `gui true` 后，`curl https://api.example.com`、`open foo`、`echo > <声明的可写目录>/a` 放行；`curl https://evil.com`、写未声明目录仍拒绝。
3. `resolveCapabilities` 三层覆盖正确；默认 `domains` 为空、`gui` 为 false、`write` 为 `["."]`。
4. 任务记录落库后读回的能力清单与创建时一致。
5. 扩展收到越界 bash 调用时返回 `block: true`，并在进度文件写入 `type=blocked`；Router 把它写进任务日志，即使 `notifications.progress=false`。
6. 子进程环境只含能力清单里的键，`PISA_CAPABILITIES` 可见。
7. `bun test` 与 `bunx tsc --noEmit` 通过。

## 6. 非目标

- OS 级沙箱（namespaces、seccomp、容器）：本项只做声明式清单与可拦截面的收窄。
- bash 的读边界：任意命令读取文件系统仍不受限；读目录只约束文件工具的 `path` 参数。
- 包管理器与任意程序的网络访问：域名清单只约束显式网络命令（`curl`、`wget`、`ssh` 等）与 `git fetch/pull/clone`，不拦截 `bun install`。
- 域名解析与 IP 直连：按命令文本里的主机名匹配，不做 DNS 结果校验。
