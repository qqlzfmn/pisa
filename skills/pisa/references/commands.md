# 命令表

所有命令都是一次性进程：执行完即退出，不占终端。默认读 `PISA_CONFIG`，否则从当前目录向上找 `pisa.config.json`；也可用 `--config <path>`。

## 提交类

| 命令 | 作用 | 关键选项 |
| --- | --- | --- |
| `pisa task <需求>` | 新建 queued 任务 | `--repo <别名>`、`--event-id <幂等键>`、`--requester <名字>`、`--wait`、`--timeout <秒>`、`--interval <毫秒>`、`--json` |
| `pisa continue <任务号> <新要求>` | 在原分支上续跑 | 同上（`--repo` 被忽略，继承父任务仓库） |
| `pisa wait <任务号>` | 阻塞到终态 | `--timeout <秒>`（默认 1800）、`--interval <毫秒>`（默认 1000）、`--json` |
| `pisa cancel <任务号>` | 取消任务 | 无 |

`task` / `continue` 的正文是位置参数，含空格时整体加引号。`--` 之后的内容一律当正文。

## 查询类

| 命令 | 作用 | 关键选项 |
| --- | --- | --- |
| `pisa status` | 看板 + 守护进程心跳 | `--json` |
| `pisa list` | 任务列表 | `--repo`、`--status`、`--limit`（默认 20）、`--pr <编号>`、`--github-repo <owner/repo>`、`--json` |
| `pisa show <任务号>` | 单个任务详情 | `--json` |
| `pisa logs <任务号>` | 任务日志尾部 | `--tail <行数>`（默认 80）、`--json` |
| `pisa repos` | 配置的仓库与授权状态 | `--json` |
| `pisa help` | 用法与退出码 | 无 |

`--status` 可选：`queued`、`running`、`paused`、`succeeded`、`failed`、`cancelled`、`rewound`。

## 管理类（需要 web.enabled 与 token）

| 命令 | 作用 | 关键选项 |
| --- | --- | --- |
| `pisa run <需求>` | 通过管理 API 派活 | `--repo <别名>`、`--json` |
| `pisa retry <任务号>` | paused 恢复，failed/cancelled 新建任务 | `--json` |
| `pisa stop <任务号>` | 取消排队/暂停任务，执行中登记取消请求 | `--json` |
| `pisa merge <任务号>` | 合并已完成任务；成功退出 1（需重启） | `--json` |
| `pisa rewind <任务号>` | 预览撤销；`--yes` 执行 | `--yes`、`--json` |
| `pisa status --json` | Web 启用时读 `GET /state` | `--json` |
| `pisa logs <任务号> --json` | Web 启用时读 `GET /tickets/:id` | `--tail`、`--json` |

## JSON 形状

`task` / `continue`：

```json
{
  "id": "t_20261118_ab12cd",
  "status": "queued",
  "stage": "working/queued",
  "stageLabel": "等空闲槽位",
  "repo": "demo",
  "branch": null,
  "prUrl": null,
  "baseRef": null,
  "prompt": "修 CI：...",
  "summary": null,
  "error": null,
  "createdAt": 1763424000000,
  "startedAt": null,
  "endedAt": null,
  "message": "已入队"
}
```

`--wait --json` 只输出最终任务对象（不再有入队时的第二个 JSON）。`wait --json` 输出同样字段；超时时输出 `{"id","status","timeout":true}`。

`status --json`：

```json
{
  "daemon": { "alive": true, "ageMs": 412, "lastBeat": 1763424000000 },
  "counts": { "queued": 1, "running": 1, "paused": 0, "succeeded": 3, "failed": 0, "cancelled": 0, "rewound": 0 },
  "total": 5,
  "running": [Task],
  "queued": [Task],
  "finished": [Task]
}
```

`list --json`、`show --json`、`repos --json` 都是数组或对象，字段与上面一致。每个任务都带只读的 `stage` / `stageLabel`（由 `status`、分支、PR 派生，回答在等谁），`status` 保持不变。

## 退出码

任务命令（`task` / `wait` / `show` 等）：

| 码 | 语义 |
| --- | --- |
| 0 | 成功 |
| 1 | 任务失败（`failed`），或命令因业务规则被拒 |
| 2 | 用法、配置、仓库鉴权错误 |
| 3 | 任务号不存在 |
| 4 | 任务不可运行（paused / cancelled / rewound） |
| 5 | `wait` 超时 |

管理命令（`run` / `retry` / `stop` / `merge` / `rewind` 与 `status --json` / `logs --json`）：

| 码 | 语义 |
| --- | --- |
| 0 | 正常 |
| 1 | 需重启（合并成功或 `/state` 报 `restartRequired`） |
| 2 | 部件错误（接口不可达、5xx、心跳停止、任务不存在或状态不可操作） |
| 3 | 待配置（缺配置、`web.enabled=false`、缺 token 环境变量） |

## 配置要点

- `repos[].alias` 是 `--repo` 的取值；不传时用第一个仓库。
- `whitelist.repos` 非空时，只有列出的别名可提交；`pisa repos` 会标出 `allowed`。
- 相对 `stateDir` 与 `repos[].path` 以配置文件目录为基准。
- CLI 与守护进程共用 `<stateDir>/pisa.db`；不要在 CLI 运行时手动改库。
- 日志在 `<stateDir>/logs/<任务号>.log`。
