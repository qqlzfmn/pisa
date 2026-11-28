# 025 · Runtime 能力清单

- 状态：implemented
- 改进项：`seed:runtime-capabilities`
- 关联：014（Worker 边界 guard）、014（Worker 环境白名单）
- 依赖：无

## 1. 问题

Worker 以 pisa 的身份裸跑，边界只有一份硬编码的 git/破坏性命令 denylist：

- 环境变量只按全局 `worker.envAllow` 挑选，无法按仓库给某个任务放行一个 key
- 文件工具只能落在工作副本内；需要读共享资料或写缓存目录时只能改代码
- bash 里的写操作完全不受限：`echo x > /etc/passwd`、`rm -rf ~/data` 都放行
- 命令里访问哪个域名无人约束：`curl https://evil.example` 放行
- GUI/浏览器类工具没有开关，默认就能用
- 被拦下的调用只出现在进度流里，任务记录里查不到「这个任务撞过什么边界」

复现（改动前）：

```
blockBash("echo x > /etc/passwd", "/w")  → null
blockBash("curl https://evil.example/x", "/w") → null
DEFAULT_CONFIG.worker 没有 capabilities 字段
```

出了事无法回答「这个任务能碰什么、实际碰了什么」。

## 2. 目标

- 能力配置按仓库给，任务开始执行时解析成一份清单并落到任务记录
- 清单包含：可读目录、可写目录、可用环境变量（密钥）、可访问域名、GUI 开关、额外禁止命令
- 默认拒绝：未列出的目录、域名、命令、GUI 一律不可用；显式写进配置才放行
- 越界调用由 guard 拒绝并写明原因，原因与调用一起写进任务记录
- 启动日志一屏列出每个仓库实际生效的能力

## 3. 配置

```json
{
  "worker": {
    "capabilities": {
      "default": {
        "readDirs": ["../docs"],
        "writeDirs": ["/tmp/pisa-cache"],
        "envAllow": ["NPM_TOKEN"],
        "domains": ["registry.npmjs.org", "*.github.com"],
        "gui": false,
        "blockedCommands": ["ssh", "scp"]
      },
      "repos": {
        "site": { "domains": ["*.vercel.app"], "gui": true }
      }
    }
  }
}
```

| 字段 | 含义 | 缺省 |
| --- | --- | --- |
| `readDirs` | 工作副本之外额外可读的目录；相对路径以任务工作副本为基准，`~` / `$HOME` / `${HOME}` 展开为 home | `[]`（只有工作副本与临时目录） |
| `writeDirs` | 工作副本之外额外可写的目录；同上 | `[]`（只有工作副本与临时目录） |
| `envAllow` | 在 `worker.envAllow` 基础上额外放行的环境变量名（密钥就在环境变量里） | `[]` |
| `domains` | 命令里允许出现的域名；`github.com` 同时匹配子域，`*.x` 等价，`["*"]` 关闭域名校验 | `[]`（全部拒绝） |
| `gui` | 是否允许 GUI/浏览器类工具 | `false` |
| `blockedCommands` | 额外禁止的命令名（在基础 denylist 之上） | `[]` |

`default` 与 `repos.<别名>` 同时生效：数组字段取并集，`gui` 以仓库配置优先。任务本身不能声明能力——任务正文来自外部输入，允许它提权等于没有边界。

## 4. 需求

| ID | 需求 |
| --- | --- |
| FR-001 | `worker.capabilities?: { default?, repos? }`；`src/capabilities.ts` 的纯函数 `resolveCapabilities(worker, workdir, repo)` 返回完整清单（目录解析成绝对路径、去重、工作副本与临时目录始终可写） |
| FR-002 | 解析结果写进任务对象 `Task.capabilities` 并落到 `tasks.capabilities`（JSON 快照）；启动日志按仓库列出生效清单 |
| FR-003 | Worker 子进程按清单的 `envAllow` 构造继承环境，并通过 `PISA_CAPABILITIES` 把清单 JSON 交给 guard；提示词带一段由清单生成的「运行能力」 |
| FR-004 | `extensions/guard.ts` 新增 `parseGuardPolicy`、`blockToolCall`、`outsideAllowed`；`blockBash(cmd, workdir, policy?)` 增加能力判定：额外禁止命令、域名、重定向/`tee`/破坏性命令的写入目标，以及就地写入与解包类命令的写入目标（`sed -i` 的文件、`dd` 的 `of=`、`rsync` 的目标、`unzip -d`、`tar -C`） |
| FR-005 | 文件工具：路径必须落在可读目录（读类工具）或可写目录（写类工具，按工具名判定）内；GUI 类工具在 `gui=false` 时拒绝 |
| FR-006 | 每次拒绝 emit `type=blocked`（含 tool、detail、reason）；`Worker.run` 结束时从进度文件提取越界记录放进 `WorkerResult.violations`，Router 写入 `task_violations` |
| FR-007 | 未配置 `capabilities` 时行为是「只有工作副本、只有基础环境变量、只有基础 denylist、无域名、无 GUI」，即新的默认就是最紧的清单 |
| FR-008 | 域名只对命令文本里出现的 URL / `git@host:` 生效；`gh`、`git` 的远端别名不在检查范围（无沙箱，见非目标） |
| FR-009 | 凭据路径默认拒绝：bash 参数与文件工具路径解析后命中 `~/.ssh/**`、`~/.aws/**`、`~/.gnupg/**`、`~/.kube/**`、`~/.docker/config.json`、`~/.config/gh/**`、`~/.netrc`、`~/.npmrc`、`~/.git-credentials`、`/etc/shadow` 即拒绝；只有 `readDirs`/`writeDirs` 能放行，用来挡住「先把密钥写进工作副本再随分支交付」 |

## 5. 验收

1. 默认清单：`resolveCapabilities` 返回 `readDirs=[]`、`writeDirs=[临时目录]`、`domains=[]`、`gui=false`、`envAllow` 等于 `worker.envAllow`
2. 仓库覆盖：`repos.pisa.domains` 与 `default.domains` 并集；`repos.pisa.gui=true` 覆盖默认
3. `blockBash` 带清单时：`echo x > /etc/passwd`、`curl https://evil.example`、`ssh host`（配置禁止）拒绝；`curl https://api.github.com` 在域名清单内放行；不带清单时保持旧行为
4. `blockToolCall`：默认拒绝 GUI 工具与工作副本外的路径；`gui=true` 放行 GUI；`writeDirs` 内的写放行
5. 凭据路径：`cat ~/.ssh/id_rsa`、`cp ~/.netrc .`、`read` 工具带 `~/.ssh/id_rsa` 均拒绝；`readDirs` 写 `~/.ssh` 或 `$HOME/.ssh` 后同一路径放行；`cat /etc/hosts` 不受影响
6. 真实 `Worker.run`：声明的密钥进子进程，未声明的不进；进度文件里的 blocked 变成 `WorkerResult.violations`
7. 任务记录：`tasks.capabilities` 有快照，`task_violations` 有每条越界（任务 id、工具、原因）
8. 启动日志列出每个仓库的能力清单
9. `bun test` 与 `bunx tsc --noEmit` 通过

## 6. 非目标

- 文件系统沙箱：bash 的读越界无法完整拦截（只按路径黑名单挡凭据目录，`cat /etc/passwd` 这类普通文件仍放行）、解释器内写文件、网络连接本身都无法可靠拦截；`domains` 只检查命令文本，不是防火墙
- 任务级自定义能力（只有配置文件的 `default` 与 `repos` 两层）
- 对能力清单做签名或远程下发
- 把 GUI 工具按具体应用再细分
