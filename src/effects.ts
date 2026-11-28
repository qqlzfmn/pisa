import type { EffectRow, Store } from "./store";

/** 需要「先落库再执行」的外部动作 */
export type OutboxKind = "push" | "pr" | "comment";

export interface PushPayload {
  taskId: string;
  /** 主仓库路径：任务成功后工作副本会被删，重试不能依赖它 */
  repoPath: string;
  branch: string;
}

export interface PrPayload {
  taskId: string;
  repoPath: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  /** 仓库别名，回填账本用 */
  repo: string;
}

export interface CommentPayload {
  taskId: string;
  repo: string;
  number: number;
  purpose: "pr" | "issue";
  body: string;
}

export interface OutboxPayloads {
  push: PushPayload;
  pr: PrPayload;
  comment: CommentPayload;
}

/** 各类动作返回什么：push 无结果，pr 返回链接，comment 返回是否真的发出 */
export interface OutboxResults {
  push: null;
  pr: { url: string | null };
  comment: "posted" | "skipped";
}

export type EffectHandler<K extends OutboxKind> = (payload: OutboxPayloads[K]) => Promise<OutboxResults[K]>;

/** 退避基数与上限：2s 起，逐次翻倍，60s 封顶 */
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** 连续失败达到该次数后终止，不再重试 */
const MAX_ATTEMPTS = 10;
/** 单轮最多执行的行数，避免一次 flush 长时间占用 */
const FLUSH_BATCH = 20;

/** 第 n 次失败后的等待时间：2s、4s、8s、16s、32s、60s、60s… */
export function effectBackoff(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (Math.max(1, attempts) - 1), BACKOFF_MAX_MS);
}

/** 到点按超时失败返回；处理器之后才结束时结果丢弃，计时器立即清掉 */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  const gate = Promise.withResolvers<never>();
  const timer = setTimeout(() => gate.reject(new Error(`${label} 超时：${ms}ms 未完成`)), ms);
  return Promise.race([work, gate.promise]).finally(() => clearTimeout(timer));
}

export interface EffectQueueDeps {
  now?: () => number;
  /** 后台重试失败回调；默认打一行日志 */
  onError?: (row: EffectRow, err: unknown) => void;
  /** 单次动作超时（毫秒）：到点按失败处理，行留在队列里退避重试；≤0 或未设表示不限 */
  timeoutMs?: number;
}

/**
 * 外部动作的 outbox：动作先写 effects 行再执行，同一 (kind, key) 只执行一次；
 * 失败按指数退避留在库里，进程重启后由 flush 继续。
 * 外部动作本身仍需幂等：崩溃在「动作成功、标记完成」之间时同一行会再执行一次。
 */
export class EffectQueue {
  private readonly handlers = new Map<OutboxKind, (payload: unknown) => Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  /** 正在执行的行：exec 与 flush 撞上同一行时共用一个结果，不重复动作 */
  private readonly inFlight = new Map<string, Promise<unknown>>();
  /** 连续失败到达上限、行转为 failed 时的回调；由上层注册一次 */
  private terminalWatcher: ((row: EffectRow) => void) | null = null;
  /** 动作完成并落库后的回调；上层据此清理「交付未完成」提醒 */
  private doneWatcher: ((row: EffectRow) => void) | null = null;

  constructor(
    private readonly store: Store,
    private readonly deps: EffectQueueDeps = {},
  ) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  register<K extends OutboxKind>(kind: K, handler: EffectHandler<K>): this {
    this.handlers.set(kind, handler as (payload: unknown) => Promise<unknown>);
    return this;
  }

  /** 连续失败到上限时通知一次；重启后的新队列由上层重新注册 */
  watchTerminal(cb: (row: EffectRow) => void): this {
    this.terminalWatcher = cb;
    return this;
  }

  /** 动作完成（结果已落库）后通知；上层用它清理交付提醒 */
  watchDone(cb: (row: EffectRow) => void): this {
    this.doneWatcher = cb;
    return this;
  }

  /**
   * 手动重试：把未完成的交付动作改回立即到期，再跑一轮 flush。
   * 用于超过重试上限、已终止的行；taskId 为 null 时覆盖全部任务。
   */
  async retryNow(taskId: string | null = null): Promise<{ requeued: number; done: number; failed: number }> {
    const requeued = this.store.requeueEffects(taskId, this.now());
    const res = await this.flush();
    return { requeued, ...res };
  }

  /**
   * 确保一次外部动作最终发生：先落库，已完成直接返回上次结果，否则立刻执行一次。
   * 执行失败会抛出（调用方据此保留现有分支行为），行留在库里等后台重试。
   */
  async exec<K extends OutboxKind>(
    kind: K,
    key: string,
    taskId: string | null,
    payload: OutboxPayloads[K],
    opts: { timeoutMs?: number } = {},
  ): Promise<OutboxResults[K]> {
    const row = this.store.enqueueEffect({ kind, key, taskId, payload: JSON.stringify(payload), at: this.now() });
    if (row.status === "done") return (row.result === null ? null : JSON.parse(row.result)) as OutboxResults[K];
    if (row.status === "failed") throw new Error(`effect ${kind}:${key} 已终止：${row.lastError ?? ""}`);
    return (await this.dispatch(kind, row, opts.timeoutMs ?? this.deps.timeoutMs)) as OutboxResults[K];
  }

  /** 执行所有到期且已注册处理器的未完成行 */
  async flush(): Promise<{ done: number; failed: number }> {
    if (this.flushing) return { done: 0, failed: 0 };
    const kinds = [...this.handlers.keys()];
    if (kinds.length === 0) return { done: 0, failed: 0 };
    this.flushing = true;
    let done = 0;
    let failed = 0;
    try {
      for (const row of this.store.dueEffects(this.now(), kinds, FLUSH_BATCH)) {
        if (this.inFlight.has(`${row.kind}:${row.key}`)) continue;
        try {
          await this.dispatch(row.kind as OutboxKind, row, this.deps.timeoutMs);
          done += 1;
        } catch (err) {
          failed += 1;
          this.report(row.kind, row.key, err);
        }
      }
    } finally {
      this.flushing = false;
    }
    return { done, failed };
  }

  /** 启动时立即重放一轮未完成的行，之后按间隔继续 */
  start(intervalMs = 1000): void {
    this.stop();
    void this.flush();
    this.timer = setInterval(() => void this.flush(), intervalMs);
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  /** 任务失败或取消：丢弃它未完成的 effect，避免对着已删除的工作副本重试 */
  cancelTask(taskId: string): number {
    return this.store.dropPendingEffects(taskId);
  }

  /** 同一行只跑一份：已经在执行的直接复用它的结果 */
  private dispatch(kind: OutboxKind, row: EffectRow, timeoutMs?: number): Promise<unknown> {
    const id = `${kind}:${row.key}`;
    const running = this.inFlight.get(id);
    if (running) return running;
    const task = this.run(kind, row, timeoutMs).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  private async run(kind: OutboxKind, row: EffectRow, timeoutMs?: number): Promise<unknown> {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`没有注册 ${kind} 处理器`);
    try {
      const result =
        timeoutMs && timeoutMs > 0
          ? await withTimeout(handler(JSON.parse(row.payload)), timeoutMs, kind)
          : await handler(JSON.parse(row.payload));
      this.store.completeEffect(kind, row.key, JSON.stringify(result ?? null), this.now());
      const done = this.store.effectRow(kind, row.key);
      if (done) this.notifyDone(done);
      return result;
    } catch (err) {
      const attempts = row.attempts + 1;
      const terminal = attempts >= MAX_ATTEMPTS;
      const failed = this.store.failEffect(
        kind,
        row.key,
        (err instanceof Error ? err.message : String(err)).slice(0, 500),
        { nextAt: this.now() + effectBackoff(attempts), terminal },
        this.now(),
      );
      if (terminal && failed) this.notifyTerminal(failed);
      throw err;
    }
  }

  /** 终止通知只发出一次；回调自身的异常不得盖住原来的失败 */
  private notifyTerminal(row: EffectRow): void {
    try {
      this.terminalWatcher?.(row);
    } catch (err) {
      console.error(`[pisa] effect ${row.kind}:${row.key} 终止通知失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private notifyDone(row: EffectRow): void {
    try {
      this.doneWatcher?.(row);
    } catch (err) {
      console.error(`[pisa] effect ${row.kind}:${row.key} 完成通知失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private report(kind: string, key: string, err: unknown): void {
    const row = this.store.effectRow(kind, key);
    const message = err instanceof Error ? err.message : String(err);
    if (this.deps.onError && row) {
      this.deps.onError(row, err);
      return;
    }
    console.error(`[pisa] effect ${kind}:${key} 失败：${message}`);
  }
}
