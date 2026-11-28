import type { Task, TaskPriority } from "./types";

/**
 * 人类追问专用额外槽位。
 *
 * 普通任务（新派活）只能用 `worker.concurrency` 个槽位；人类追问
 * （continue / resume / PR 评论续跑）可以在此基础上再占用这么多槽位。
 * 取 1：一条追问足够立即穿插；同时来两条追问时第二条排队，仍优先于新派活。
 */
export const HUMAN_RESERVE = 1;

/** 一次槽位快照：计数全部显式给出，队列选择与状态看板共用 */
export interface SlotState {
  /** 普通任务并发上限 */
  concurrency: number;
  /** 人类追问可用的额外槽位 */
  humanReserve: number;
  /** 总容量 = concurrency + humanReserve */
  capacity: number;
  /** 普通通道占用的槽位 */
  normalUsed: number;
  /** 人类通道占用的槽位 */
  humanUsed: number;
  /** 已占用槽位总数 */
  used: number;
  /** 剩余可用槽位（人类追问最多能用到这里） */
  free: number;
}

/** 按当前执行中的任务算出槽位视图；任务缺省通道按 normal 计 */
export function slotState(concurrency: number, running: readonly Pick<Task, "priority">[]): SlotState {
  const limit = Math.max(1, concurrency);
  let humanUsed = 0;
  for (const task of running) if (task.priority === "human") humanUsed += 1;
  const used = running.length;
  return {
    concurrency: limit,
    humanReserve: HUMAN_RESERVE,
    capacity: limit + HUMAN_RESERVE,
    normalUsed: used - humanUsed,
    humanUsed,
    used,
    free: Math.max(0, limit + HUMAN_RESERVE - used),
  };
}

/** 该通道的任务此刻能否开跑：普通任务不得越过普通上限，人类追问可用保留槽位 */
export function canLaunch(slots: SlotState, priority: TaskPriority): boolean {
  return priority === "human" ? slots.used < slots.capacity : slots.used < slots.concurrency;
}

/** 排队原因：满槽时看板直接展示，避免用户以为任务丢了 */
export function queueReason(slots: SlotState, priority: TaskPriority): string {
  if (canLaunch(slots, priority)) return "排队中";
  if (priority === "human") {
    return `等待槽位（${slots.used}/${slots.capacity} 已用）`;
  }
  return `等待普通槽位（普通 ${slots.normalUsed}/${slots.concurrency} 已用，人工保留 ${slots.humanReserve} 个）`;
}

/** 看板槽位单行 */
export function formatSlots(slots: SlotState): string {
  return `槽位：已用 ${slots.used}/${slots.capacity}（普通 ${slots.normalUsed}/${slots.concurrency} · 人工 ${slots.humanUsed}/${slots.humanReserve}）`;
}
