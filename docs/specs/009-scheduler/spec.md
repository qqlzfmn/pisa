# 009 · 定时任务

- 状态：implemented
- 关联：README「定时任务」；`Config.proactive.probe` 只能跑命令、失败才开单，覆盖不了「每天 9 点做固定的事」
- 依赖：无

## 1. 问题

现有入口都是「有事发生才触发」：IM 消息、PR 评论、webhook、探针失败。周期性维护动作——每周一检查依赖更新、每天早上看 CI 和未合并 PR——只能靠人记得发消息。探针可复用，但它绑定在「命令退出码非 0」上，不是排程器。

## 2. 目标

- 配置里写 cron 表达式与提示词，到点由 pisa 自己开单，走和 IM 消息完全相同的链路
- 同一分钟只投一次，进程重启、tick 重叠都不会重复开单
- 单个 job 配置写错只影响自己，其他 job 照常跑
- 能查到当前配了哪些定时任务，不用翻配置文件
- 投递失败不吞掉那一分钟；需要时停机跨过的触发点能在启动时补上最近一次

## 3. 用户故事

### US-1 工作日早会前巡检

作为维护者，我配 `0 9 * * 1-5` + 「检查昨天以来的 CI 失败并修掉」，工作日 9:00（本地时区）自动开一个任务，回执发到配置的会话。

### US-2 每月 1 号清理

作为维护者，我配 `0 0 1 * *`，每月 1 号零点开单做例行清理。

### US-3 配置写错不拖累其他 job

作为维护者，我把某个 cron 写成 4 段，启动日志告警并跳过它；其余 job 照常触发。

### US-4 临时停用

作为维护者，我把某个 job 的 `enabled` 设为 `false`，它不再触发，但配置保留。

### US-5 查当前定时任务

作为维护者，我发 `/pisa schedules`（私聊 `/schedules`），看到每个 job 的 id、cron、仓库和启用状态；没配置时看到怎么配。

### US-6 机器升级漏了一天的巡检

作为维护者，我把 `scheduler.misfire` 设为 `latest`：工作日 9:00 的巡检在机器升级那天没跑，进程起来后补跑当天错过的最近一次，eventId 还是 9:00 那一分钟，事后看得到任务记录，不会以为一直在巡检。

## 4. 需求

配置（`pisa.config.json`）：

```json
{
  "scheduler": { "chatId": "<chat id>", "userId": "<user id>", "misfire": "skip" },
  "schedules": [
    { "id": "morning", "cron": "0 9 * * 1-5", "prompt": "检查 CI 失败并修复", "repo": "pisa", "enabled": true }
  ]
}
```

| ID | 需求 |
| --- | --- |
| FR-001 | `Config.scheduler` 可选，提供定时任务的发送方 `chatId` / `userId`；缺省时定时任务不启用（`schedules` 存在也一样） |
| FR-002 | `Config.schedules` 可选，每项为 `{ id, cron, prompt, repo?, enabled? }`；`enabled` 省略视为启用 |
| FR-003 | cron 为标准 5 段：分 时 日 月 周，取本地时区。每个字段支持 `*`、`*/n`、单值、逗号列表、区间 `a-b`、区间步长 `a-b/n` |
| FR-004 | 字段取值域：分 0-59、时 0-23、日 1-31、月 1-12、周 0-7；周 `7` 等同 `0`（周日）。越界、`a>b`、`*/0`、段数不对都视为非法 |
| FR-005 | 日与周同时被限定时按标准 cron 语义取「或」，任一为 `*` 时取「与」 |
| FR-006 | 每 30 秒 tick 一次；命中的 job 以 `channel="cron"`、配置的 `chatId`/`userId`、`text=prompt`、`repo=job.repo` 投递一条消息 |
| FR-007 | 幂等：投递前用 `store.claimEvent` 占位。占位 key 为 `cron-claim:<id>:<YYYY-MM-DDTHH:mm>`，投递消息的 `eventId` 为 `cron:<id>:<YYYY-MM-DDTHH:mm>`（本地时间）。两个 key 必须分开：消息的 `eventId` 会被 Router 再占位一次，用同一个 key 会把任务当成重复投递丢掉 |
| FR-008 | job 的 `id` 重复时保留第一个，后续跳过并告警；cron 非法时跳过该 job 并告警，不影响其他 job |
| FR-009 | `/pisa schedules`（中文别名 `定时`，私聊 `/schedules`）列出每个 job 的 id、cron、仓库（未配置显示「默认仓库」）、启用状态；`schedules` 为空时说明配置方式并给出示例 |
| FR-010 | 帮助文本包含 `schedules` 一行 |
| FR-011 | 定时任务纳入 shutdown：进程退出时停止 tick |
| FR-012 | 投递失败不吞那一分钟：`enqueue` 抛错时同 tick 释放占位（`store.releaseEvent` 删掉对应 `events` 行），把这条消息留在内存队列里，下一次 tick 用同一 `eventId` 重新占位并重投；重投仍失败就继续留在队列、继续告警，直到成功。Router 侧的触发身份去重保证重投不会建出第二个任务 |
| FR-013 | `Config.scheduler.misfire` 可选，取值 `skip`（默认）或 `latest`。`skip` 不补跑；`latest` 在进程启动时补跑每个 job 错过的最近一次触发：窗口是「最近一次完整 tick 的分钟」到「当前分钟的前一分钟」，每个 job 最多补一次，`eventId` 仍用原分钟键，与正常触发、重复启动共享同一个占位。水位存在 `meta` 的 `scheduler:lastTick`（该分钟起点，epoch ms），只有一轮 tick 全部送达才推进；没有水位（首次启动）时不补 |

## 5. 验收

1. `parseCron`：`* * * * *` 对任意时刻命中；`0 9 * * 1-5` 周一 09:00 命中、09:01 不命中、周日 09:00 不命中；`*/15 * * * *` 在第 0/15/30/45 分命中、第 7 分不命中；`0 0 1 * *` 在 1 号 00:00 命中、2 号不命中
2. 非法表达式（段数不对、越界、`*/0`、区间倒置、非数字）返回 `null`；`matches` 对非法表达式返回 `false`
3. 周字段写 `7` 时周日命中
4. 同一分钟 tick 两次只投递一条；下一分钟再投递
5. `enabled: false` 的 job 不投递
6. `repo` 透传到投递消息
7. 一个 job cron 非法时，另一个合法 job 仍然投递
8. `id` 重复时只投递一次（第一个生效）
9. `enqueue` 抛错时该分钟的占位被释放；下一次 tick 用同一 `eventId` 重投，整段只产生一条消息；再下一次 tick 不再重复
10. `misfire` 缺省 `skip`：注入 `now` 跨过两个触发点，启动后 0 条投递；`latest` 只补最近一次，重复启动仍然 1 条；正常触发过的分钟不会被补偿再投一次
11. `bun test` 与 `tsc --noEmit` 通过

## 6. 非目标

- 秒级 cron、`@daily` 之类的别名、`L`/`W`/`#` 等扩展语法
- 补跑整个停机窗口：`latest` 只补每个 job 最近一次，更早的错过不逐个补
- 补偿的持久队列：失败重投的待发消息只在进程内存里，进程重启时靠 `misfire` 与占位重新判断
- 单个 job 的时区配置，统一用进程本地时区
- 通过 IM 增删改定时任务（只读展示）
- 定时任务与探针、webhook 共享配置结构
