import type { Store } from "./store";

/** 调度器状态：暂停后不再领取新的排队任务，执行中的任务照常收尾 */
export interface ExecutorState {
  paused: boolean;
  /** 暂停时刻；未暂停时为 null */
  pausedAt: number | null;
  /** 发起暂停的主体 */
  pausedBy: string | null;
}

const PAUSED = "executor.paused";
const PAUSED_AT = "executor.pausedAt";
const PAUSED_BY = "executor.pausedBy";

/** 管理 API、CLI 与 Router 共用同一个 meta 键，重启后仍生效 */
export function executorState(store: Store): ExecutorState {
  const paused = store.getMeta(PAUSED) === "1";
  const at = Number(store.getMeta(PAUSED_AT) ?? "");
  return {
    paused,
    pausedAt: paused && Number.isFinite(at) && at > 0 ? at : null,
    pausedBy: paused ? store.getMeta(PAUSED_BY) : null,
  };
}

export function setExecutorPaused(store: Store, paused: boolean, by: string, at = Date.now()): ExecutorState {
  store.setMeta(PAUSED, paused ? "1" : "0");
  store.setMeta(PAUSED_AT, paused ? String(at) : "");
  store.setMeta(PAUSED_BY, paused ? by : "");
  return executorState(store);
}
