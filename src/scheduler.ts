import type { Config, ScheduleJob } from "./config";
import type { Store } from "./store";
import type { IncomingMessage } from "./types";

type Enqueue = (m: IncomingMessage) => Promise<void> | void;

export type CronMatcher = (date: Date) => boolean;

/** 5 段 cron 的字段定义，顺序即表达式顺序 */
const FIELDS = [
  { min: 0, max: 59 }, // 分
  { min: 0, max: 23 }, // 时
  { min: 1, max: 31 }, // 日
  { min: 1, max: 12 }, // 月
  { min: 0, max: 7 }, // 周，7 等同 0
] as const;

const TICK_MS = 30_000;
const MINUTE_MS = 60_000;

/** 最近一次完整跑完的 tick（该分钟的起点，epoch ms）；`misfire: "latest"` 据此划定停机窗口 */
export const LAST_TICK_KEY = "scheduler:lastTick";

const pad = (n: number): string => String(n).padStart(2, "0");

/** 本地时间这一分钟的起点 */
const minuteStart = (date: Date): Date =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes());

/** 本地时间的分钟标识，用于 eventId */
export function minuteKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 解析单个字段；支持 `*`、`*`/n、单值、逗号列表、`a-b`、`a-b/n` */
function parseField(raw: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    if (!part) return null;
    const pieces = part.split("/");
    if (pieces.length > 2) return null;
    const [range, stepRaw] = pieces;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (step < 1) return null;
    }

    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range!.includes("-")) {
      const bounds = range!.split("-");
      if (bounds.length !== 2) return null;
      if (!/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) return null;
      lo = Number(bounds[0]);
      hi = Number(bounds[1]);
    } else {
      if (stepRaw !== undefined) return null; // `5/2` 不是标准写法
      if (!/^\d+$/.test(range!)) return null;
      lo = Number(range);
      hi = lo;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values.size > 0 ? values : null;
}

/** 非法表达式返回 null */
export function parseCron(expr: string): CronMatcher | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!.min, FIELDS[i]!.max));
  const [minute, hour, dom, month, dow] = sets;
  if (!minute || !hour || !dom || !month || !dow) return null;
  if (dow.has(7)) dow.add(0);

  // 日与周都被限定时按标准 cron 取「或」；任一为 `*` 时取「与」
  const domAny = parts[2] === "*";
  const dowAny = parts[4] === "*";

  return (date: Date): boolean => {
    if (!minute.has(date.getMinutes())) return false;
    if (!hour.has(date.getHours())) return false;
    if (!month.has(date.getMonth() + 1)) return false;
    const domHit = dom.has(date.getDate());
    const dowHit = dow.has(date.getDay());
    return domAny || dowAny ? domHit && dowHit : domHit || dowHit;
  };
}

/** 非法表达式一律不命中 */
export function matches(expr: string, date: Date): boolean {
  return parseCron(expr)?.(date) ?? false;
}

export interface SchedulerDeps {
  cfg: Config;
  store: Store;
  enqueue: Enqueue;
  now?: () => number;
}

/** 投递失败、占位已释放的那一条，等下一次 tick 用同一 eventId 重投 */
interface PendingDelivery {
  job: ScheduleJob;
  claimKey: string;
  stamp: string;
}

/**
 * 定时任务：每 30 秒 tick，命中 cron 的 job 投递一条消息，走 Router 的正常链路。
 * 同一分钟的重复触发靠 store.claimEvent 持久化占位挡住，进程重启也不会重投；
 * 投递失败同 tick 释放占位、下一次 tick 重投，不让失败的那一分钟被占位吞掉。
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly jobs: Array<{ job: ScheduleJob; match: CronMatcher }> = [];
  private readonly pending: PendingDelivery[] = [];
  private readonly now: () => number;

  constructor(private deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.compile();
  }

  /** 启动时编译一次：非法 cron、重复 id 告警并跳过，不影响其他 job */
  private compile(): void {
    const seen = new Set<string>();
    for (const job of this.deps.cfg.schedules ?? []) {
      if (seen.has(job.id)) {
        console.warn(`[pisa] 定时任务 id 重复：${job.id}，已跳过`);
        continue;
      }
      seen.add(job.id);
      const match = parseCron(job.cron);
      if (!match) {
        console.warn(`[pisa] 定时任务 ${job.id} 的 cron 非法：${job.cron}，已跳过`);
        continue;
      }
      this.jobs.push({ job, match });
    }
  }

  start(): void {
    if (this.timer || this.jobs.length === 0) return;
    const sched = this.deps.cfg.scheduler;
    if (!sched?.chatId || !sched?.userId) {
      console.warn("[pisa] 配置了 schedules 但缺少 scheduler.chatId/userId，定时任务未启用");
      return;
    }
    void this.startup().catch((e) => console.warn(`[pisa] 定时任务 tick 失败：${String(e).slice(0, 300)}`));
    this.timer = setInterval(
      () => void this.tick().catch((e) => console.warn(`[pisa] 定时任务 tick 失败：${String(e).slice(0, 300)}`)),
      TICK_MS,
    );
  }

  /** 进程启动：先按 misfire 补跑，再走当轮 tick；start 与测试共用 */
  async startup(): Promise<void> {
    const at = new Date(this.now());
    await this.catchUp(at);
    await this.tick(at);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 检查当前分钟并投递；测试直接调用 */
  async tick(at = new Date(this.now())): Promise<void> {
    const sched = this.deps.cfg.scheduler;
    if (!sched) return;
    const stamp = minuteKey(at);
    let settled = await this.flushPending();
    for (const { job, match } of this.jobs) {
      if (job.enabled === false || !match(at)) continue;
      // 占位 key 与消息 eventId 分开：eventId 会被 Router 再占位一次
      const claimKey = `cron-claim:${job.id}:${stamp}`;
      if (!this.deps.store.claimEvent(claimKey, `cron:${job.id}`)) continue;
      if (!(await this.deliver(job, claimKey, stamp))) settled = false;
    }
    // 只有这一轮全部送达才推进水位；失败的那一分钟留给后续 tick 或下次启动补偿
    if (settled) this.deps.store.setMeta(LAST_TICK_KEY, String(minuteStart(at).getTime()));
  }

  /**
   * `misfire: "latest"`：补跑上次完整 tick 之后、当前分钟之前错过的最近一次触发。
   * 每个 job 最多补一次，eventId 仍用原分钟键，与正常触发、重复启动共享同一个占位。
   */
  private async catchUp(at: Date): Promise<void> {
    const sched = this.deps.cfg.scheduler;
    if (!sched || sched.misfire !== "latest") return;
    const watermark = this.deps.store.getMeta(LAST_TICK_KEY);
    const last = watermark === null ? Number.NaN : Number(watermark);
    // 首次启动没有可参照的水位：之前没有运行记录，谈不上「错过」
    if (!Number.isFinite(last)) return;
    const open = new Map(this.jobs.filter((entry) => entry.job.enabled !== false).map((entry) => [entry.job.id, entry]));
    for (let ms = minuteStart(at).getTime() - MINUTE_MS; open.size > 0 && ms > last; ms -= MINUTE_MS) {
      const candidate = new Date(ms);
      for (const [id, entry] of open) {
        if (!entry.match(candidate)) continue;
        open.delete(id);
        const stamp = minuteKey(candidate);
        const claimKey = `cron-claim:${id}:${stamp}`;
        // 那一分钟正常投过，或已被上一轮补偿投过，都不再补
        if (!this.deps.store.claimEvent(claimKey, `cron:${id}`)) continue;
        await this.deliver(entry.job, claimKey, stamp);
      }
    }
  }

  /** 重投上一轮失败的投递：先重新占位，避免并发 tick 重复投递 */
  private async flushPending(): Promise<boolean> {
    if (this.pending.length === 0) return true;
    const retry = this.pending.splice(0);
    for (const item of retry) {
      if (!this.deps.store.claimEvent(item.claimKey, `cron:${item.job.id}`)) continue;
      await this.deliver(item.job, item.claimKey, item.stamp);
    }
    return this.pending.length === 0;
  }

  /** 投递一条；失败时立即释放占位并入队，下一次 tick 用同一 eventId 重投 */
  private async deliver(job: ScheduleJob, claimKey: string, stamp: string): Promise<boolean> {
    const sched = this.deps.cfg.scheduler;
    if (!sched) return false;
    try {
      await this.deps.enqueue({
        eventId: `cron:${job.id}:${stamp}`,
        channel: "cron",
        chatId: sched.chatId,
        userId: sched.userId,
        text: job.prompt,
        repo: job.repo,
        isDirect: true,
      });
      return true;
    } catch (e) {
      this.deps.store.releaseEvent(claimKey);
      this.pending.push({ job, claimKey, stamp });
      console.warn(`[pisa] 定时任务 ${job.id} 投递失败：${String(e).slice(0, 300)}`);
      return false;
    }
  }
}
