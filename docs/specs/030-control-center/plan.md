# 030 · 实现计划

## 数据与调度

| 位置 | 变更 |
| --- | --- |
| `src/types.ts` | `TaskQueuePriority`；`Task.queuePriority/queueRank`；`IncomingMessage.queuePriority` |
| `src/store.ts` | 新列 `queue_priority`/`queue_rank`（迁移带默认值）；`nextQueued`/`queuedTasks` 按优先级→手动顺序→创建时间；`setQueuePriority`/`setQueueOrder`/`queueRankBounds`/`requeue`/`history`；`insertTask` 补齐 `session_id`、`started_at`、`ended_at`、`cancel_requested` |
| `src/router.ts` | `requeueTask`（运行中先请求停止，Worker 退出后保留工作副本/分支/会话回队）、`setTaskPriority`、`startTask`、`pump`；取消优先于回队意图 |
| `src/improve.ts` | `ImprovementLoop`：状态/方向/间隔落 `meta.improve.state`；按轮派 `source=improve`、`mode=review`、`queuePriority=low` 的提案；失败也推进 `lastRunAt` 节流 |
| `src/metrics.ts` | `MetricHistory.repos`：窗口内按仓库聚合分位 |

## 接口

| 路由 | 说明 |
| --- | --- |
| `GET /api/service` | Web/守护进程/执行器状态与命令 |
| `POST /api/service/start|stop` | 本机 Host + `confirm`；stop 退出 0，start 退出 75 |
| `POST /api/service/restart` | 复用 `/api/restart` |
| `GET/POST /api/improve`、`POST /api/improve/start|pause|stop|direction` | 循环控制与方向 |
| `GET /api/history` | 状态/仓库/时间/关键词 + 分页 + 成功率/分位 |
| `GET/POST /api/repos`、`DELETE /api/repos/:alias` | 仓库增删；只写配置 |
| `POST /api/queue` | 拖拽：运行区置顶补槽位；排队区改顺序或回队 |
| `POST /api/tasks/:id/priority|requeue|start`（管理 API `/tickets/:id/...` 同义） | 单任务动作 |

## 页面

- `src/web-ui.ts`：服务、持续改进、运行中/排队（优先级下拉 + 拖拽 + 操作按钮）、历史、仓库五个新区块；耗时图改为堆叠柱（底 P50、顶 P95−P50，tooltip 带样本数），另给按仓库图。
- 配置中心（`web-ui-config.ts`）保持原样，仓库区是更严格的快捷入口。

## 验证

- `tests/control-center.test.ts`：服务确认/本机/回调、循环状态机与方向、历史筛选分页、优先级与重排、放回队列/启动、仓库增删与 remote 校验、按仓库分位、页面脚本可解析且 ID 齐全。
- `bun test` 全量；`bunx tsc --noEmit`。
