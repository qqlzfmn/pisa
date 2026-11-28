import type { Config } from "./config";
import { activeRepos } from "./config";
import { executorState } from "./executor";
import type { Store } from "./store";
import type { IncomingMessage } from "./types";

/** 循环状态落 meta：与进程同库，重启后仍按上次状态继续 */
export const IMPROVE_META = "improve.state";
export const IMPROVE_DEFAULT_INTERVAL_SEC = 3600;
export const IMPROVE_MIN_INTERVAL_SEC = 60;
export const IMPROVE_MAX_INTERVAL_SEC = 86400;
/** 方向留空时使用的默认提示：仍然聚焦「先找改进项，不改代码」 */
export const IMPROVE_DEFAULT_DIRECTION =
  "巡检当前仓库的测试、日志与失败任务，按收益/成本排序列出下一批改进项；只读评审，不改代码。";

const TICK_MS = 5000;

export type ImproveState = "running" | "paused" | "stopped";

export interface ImproveStatus {
  state: ImproveState;
  /** 用户填写的持续改进方向；空串表示使用默认方向 */
  direction: string;
  intervalSec: number;
  /** 已派出的轮数 */
  rounds: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  lastError: string | null;
  /** 下一轮最早可派活的时间；未运行时为 null */
  nextRunAt: number | null;
  updatedAt: number;
}

type Enqueue = (m: IncomingMessage) => Promise<void> | void;

export interface ImproveDeps {
  store: Store;
  cfg: Config;
  enqueue: Enqueue;
  now?: () => number;
  /** 定时器周期；测试传小值 */
  tickMs?: number;
}

interface ImproveRecord {
  state: ImproveState;
  direction: string;
  intervalSec: number;
  rounds: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  lastError: string | null;
  updatedAt: number;
}

function initialState(): ImproveRecord {
  return {
    state: "stopped",
    direction: "",
    intervalSec: IMPROVE_DEFAULT_INTERVAL_SEC,
    rounds: 0,
    lastRunAt: null,
    lastTaskId: null,
    lastError: null,
    updatedAt: 0,
  };
}

function finiteOrNull(value: unknown, min = 0): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? value : null;
}

/** 坏数据按默认值处理：一个坏字段不能卡住页面与循环 */
function parseRecord(raw: string | null): ImproveRecord {
  const base = initialState();
  if (!raw) return base;
  try {
    const value = JSON.parse(raw) as Partial<ImproveRecord> | null;
    if (!value || typeof value !== "object") return base;
    const state: ImproveState =
      value.state === "running" || value.state === "paused" || value.state === "stopped" ? value.state : base.state;
    const intervalSec =
      typeof value.intervalSec === "number" && Number.isFinite(value.intervalSec)
        ? Math.min(IMPROVE_MAX_INTERVAL_SEC, Math.max(IMPROVE_MIN_INTERVAL_SEC, Math.floor(value.intervalSec)))
        : base.intervalSec;
    return {
      state,
      direction: typeof value.direction === "string" ? value.direction.slice(0, 2000) : "",
      intervalSec,
      rounds: typeof value.rounds === "number" && Number.isFinite(value.rounds) ? Math.max(0, Math.floor(value.rounds)) : 0,
      lastRunAt: finiteOrNull(value.lastRunAt),
      lastTaskId: typeof value.lastTaskId === "string" && value.lastTaskId ? value.lastTaskId : null,
      lastError: typeof value.lastError === "string" && value.lastError ? value.lastError : null,
      updatedAt: finiteOrNull(value.updatedAt) ?? 0,
    };
  } catch {
    return base;
  }
}

/**
 * 持续改进循环：按间隔派只读评审任务，提示词由用户填写的方向驱动。
 * 暂停/停止只影响之后是否派活，不碰任何运行中的单步任务。
 */
export class ImprovementLoop {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private readonly now: () => number;
  private readonly tickMs: number;

  constructor(private readonly deps: ImproveDeps) {
    this.now = deps.now ?? Date.now;
    this.tickMs = deps.tickMs ?? TICK_MS;
  }

  private read(): ImproveRecord {
    return parseRecord(this.deps.store.getMeta(IMPROVE_META));
  }

  private write(record: ImproveRecord): ImproveStatus {
    this.deps.store.setMeta(IMPROVE_META, JSON.stringify({ ...record, updatedAt: this.now() }));
    return this.status();
  }

  status(): ImproveStatus {
    const record = this.read();
    return {
      ...record,
      nextRunAt:
        record.state === "running"
          ? (record.lastRunAt === null ? this.now() : record.lastRunAt + record.intervalSec * 1000)
          : null,
    };
  }

  start(input: { direction?: string; intervalSec?: number } = {}): ImproveStatus {
    const record = this.read();
    const direction = input.direction === undefined ? record.direction : input.direction.trim().slice(0, 2000);
    const intervalSec =
      input.intervalSec === undefined
        ? record.intervalSec
        : Math.min(IMPROVE_MAX_INTERVAL_SEC, Math.max(IMPROVE_MIN_INTERVAL_SEC, Math.floor(input.intervalSec)));
    return this.write({ ...record, state: "running", direction, intervalSec, lastError: null });
  }

  pause(): ImproveStatus {
    return this.write({ ...this.read(), state: "paused" });
  }

  stop(): ImproveStatus {
    return this.write({ ...this.read(), state: "stopped" });
  }

  setDirection(direction: string): ImproveStatus {
    return this.write({ ...this.read(), direction: direction.trim().slice(0, 2000) });
  }

  setInterval(intervalSec: number): ImproveStatus {
    const value = Math.min(IMPROVE_MAX_INTERVAL_SEC, Math.max(IMPROVE_MIN_INTERVAL_SEC, Math.floor(intervalSec)));
    return this.write({ ...this.read(), intervalSec: value });
  }

  /** 进程启动时挂定时器；stopped 状态也挂着，页面 start 后下一次 tick 生效 */
  begin(): void {
    if (this.timer) return;
    const timer = setInterval(() => void this.tick().catch(() => {}), this.tickMs);
    timer.unref?.();
    this.timer = timer;
  }

  halt(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 一轮检查：运行中、上一轮已结束、执行器未暂停、间隔已到、有启用仓库时才派活。
   * 返回结构化结果，页面与测试都用它判断这一轮做了什么。
   */
  async tick(at = this.now()): Promise<{ dispatched: boolean; reason?: string; taskId?: string }> {
    if (this.busy) return { dispatched: false, reason: "上一轮检查还在进行" };
    this.busy = true;
    try {
      const record = this.read();
      if (record.state !== "running") return { dispatched: false, reason: `循环${record.state === "paused" ? "已暂停" : "未启动"}` };
      if (executorState(this.deps.store).paused) return { dispatched: false, reason: "执行器已暂停" };
      if (record.lastTaskId) {
        const previous = this.deps.store.get(record.lastTaskId);
        if (previous && (previous.status === "queued" || previous.status === "running" || previous.status === "paused")) {
          return { dispatched: false, reason: "上一轮提案还没结束" };
        }
      }
      if (record.lastRunAt !== null && at - record.lastRunAt < record.intervalSec * 1000) {
        return { dispatched: false, reason: "未到间隔" };
      }
      const repo = activeRepos(this.deps.cfg)[0];
      if (!repo) return this.fail("没有启用的仓库，无法派发改进提案", at);
      const userId = this.deps.cfg.web?.userId ?? this.deps.cfg.whitelist.users[0];
      if (!userId || !this.deps.cfg.whitelist.users.includes(userId)) {
        return this.fail("改进循环的操作者不在 whitelist.users，无法派活", at);
      }

      const round = record.rounds + 1;
      const direction = record.direction.trim() || IMPROVE_DEFAULT_DIRECTION;
      const eventId = `improve:${round}:${at}`;
      const threadKey = `improve:${round}`;
      const msg: IncomingMessage = {
        eventId,
        channel: "improve",
        chatId: this.deps.cfg.web?.chatId ?? userId,
        userId,
        repo: repo.alias,
        mode: "review",
        queuePriority: "low",
        isDirect: true,
        admin: true,
        receivedAt: at,
        threadKey,
        text: [
          `[持续改进 第 ${round} 轮]`,
          `仓库：${repo.alias}`,
          `方向：${direction}`,
          "",
          "请先巡检当前仓库（测试结果、日志与最近失败/中断的任务），列出 3–5 个可执行的改进项，按收益/成本排序；只读评审，不改代码。",
        ].join("\n"),
      };
      await this.deps.enqueue(msg);
      const bound = this.deps.store.triggerByMessage(threadKey, eventId);
      const taskId = bound?.taskId ?? null;
      this.write({
        ...record,
        rounds: round,
        lastRunAt: at,
        lastTaskId: taskId,
        lastError: taskId ? null : "派活被拒绝（检查白名单与准入策略）",
      });
      return taskId ? { dispatched: true, taskId } : { dispatched: false, reason: "派活被拒绝" };
    } catch (err) {
      return this.fail(err instanceof Error ? err.message : String(err), at);
    } finally {
      this.busy = false;
    }
  }

  /** 失败也推进 lastRunAt：配置错了不能每 5 秒重试一次、把审计与日志刷满 */
  private fail(reason: string, at: number): { dispatched: false; reason: string } {
    this.write({ ...this.read(), lastRunAt: at, lastError: reason.slice(0, 500) });
    return { dispatched: false, reason };
  }
}
