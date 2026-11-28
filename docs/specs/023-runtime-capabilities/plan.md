# 023 · 方案

## D1 配置与解析

`Config.capabilities`：

```jsonc
{
  "capabilities": {
    "default": { "domains": [], "gui": false },
    "repos": {
      "site": { "domains": ["registry.npmjs.org"], "secrets": ["NPM_TOKEN"] }
    },
    "tasks": {
      "t_20261128_x": { "write": ["/data/cache"], "gui": true }
    }
  }
}
```

- `CapabilitySpec` 的五个字段都可选。
- 合并顺序 `default → repos[alias] → tasks[taskId]`；数组取并集去重，`gui` 取最后一个显式值。
- `read` / `write` 的相对路径以仓库根为基准解析为绝对路径；任务快照只存绝对路径。
- `secrets` 只存变量名；Worker 从 `process.env` 取值，缺失即跳过，不生成空值。
- `denied` 在解析时派生：静态 guard 规则 + 网络（`domains` 为空时）+ GUI（`gui=false` 时）。它只用于日志与审计，执行仍由 guard 判断。

## D2 运行时快照

`src/capability.ts` 导出：

- `resolveCapability(cfg, repo, taskId)`：返回 `TaskCapability`（含 `denied`），供任务落库。
- `runtimeCapability(cap, workdir)`：把工作目录并入读/写集合，得到传给 guard 的最小 JSON。
- `capabilityEnv(cap, workdir)`：`PISA_CAPABILITY` 与 `PISA_GUI`。
- `defaultTaskCapability()`：旧任务回退。

`Task.capability` 是可选字段；旧库读出 `null`，Worker 用默认能力。

## D3 Worker 启动

`Worker.run`：

1. `cap = task.capability ?? defaultTaskCapability()`
2. `runtime = runtimeCapability(cap, workdir)`
3. `env = workerEnv([...envAllow, ...cap.secrets], process.env)`，再合并 `adapter.buildEnv` 与 `capabilityEnv`
4. `gui=false` 时删除 `DISPLAY`、`WAYLAND_DISPLAY`、`DBUS_SESSION_BUS_ADDRESS`；`gui=true` 时从父进程透传
5. 生成日志：环境变量名、可读目录、可写目录、域名、GUI 状态、被禁命令类别；不打印变量值
6. 子进程退出后读取 progress 文件的 `blocked` 事件，随 `WorkerResult.blocked` 返回

系统只读目录（`/usr`、`/bin`、`/sbin`、`/lib*`、`/opt/homebrew`、`/System`、`/Library/Frameworks`、`/dev` 与 HOME 下的缓存目录）和临时可写目录是运行时基线，不算「放行能力」；否则正常工具链无法启动。

## D4 guard

`extensions/guard.ts` 新增：

```ts
export interface GuardCapability { read: string[]; write: string[]; domains: string[]; gui: boolean }
export function parseCapabilityEnv(raw: string | undefined, workdir: string): GuardCapability
export function checkFilePath(p: string, cap: GuardCapability, write: boolean): string | null
export function blockBash(cmd: string, workdir: string, cap?: GuardCapability): string | null
```

- `parseCapabilityEnv` 在环境缺失或损坏时回落到默认能力；始终并入基线目录与工作目录。
- 文件工具：按工具名区分读/写（write/edit/patch/create/delete/move/rename 等算写），写路径必须在 `write`，读路径必须在 `read ∪ write`。
- bash：保留 014 的 git/破坏性规则；新增
  - 路径 token（绝对路径、`./`、`../`、`~/`、含 `/` 的相对路径、`--opt=路径`、`VAR=路径`）必须落在读集合
  - 网络命令（curl/wget/ssh/scp/rsync/gh、`git clone|fetch|pull|ls-remote`、包管理器 install/add/update 等）在 `domains` 为空时拒绝；非空时检查可识别 URL/主机是否匹配
  - GUI 命令（open/xdg-open/osascript/screencapture 等）在 `gui=false` 时拒绝
- 命中返回中文原因；`pisa-worker.ts` 把原因写进 `blocked` 事件。

静态判定有边界：脚本内部拼接的路径、动态主机、未经 shell 执行的工具调用无法识别，spec 的非目标已声明。

## D5 审计

- `tasks` 表新增 `capability TEXT`、`blocked TEXT`；构造时补列，坏 JSON 当空。
- `Store.appendBlocked` 追加去重前的事件，最多保留 100 条；`TaskJson` 增加只读字段。
- Router 在 Worker 返回后调用 `appendBlocked`；review 任务走同一条路径。
- 任务创建时写能力快照；`continue` 生成新任务号，按新任务重新解析。

## D6 测试

- `tests/capability.test.ts`：默认/仓库/任务三层合并、路径解析、GUI 覆盖、guard 默认与放行两条路径、文件读写目录、网络域名、`blocked` 事件。
- `tests/worker.test.ts`：扩展为验证 `PISA_CAPABILITY`、密钥白名单、GUI 环境变量与启动日志。
- `tests/capability.test.ts` 同时覆盖 `Store.appendBlocked` 与 `TaskJson` 投影。
