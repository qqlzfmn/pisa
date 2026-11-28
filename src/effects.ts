import type { EffectRow, Store } from "./store";

/** 需要「先落库再执行」的外部动作 */
export type OutboxKind = "push" | "pr" | "comment" | "notify";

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

/** 生命周期回执：key 为 `<taskId>:<milestone>:<代次>`，同一任务同一代次的同一里程碑只发一次 */
export interface NotifyPayload {
  taskId: string;
  chatId: string;
  text: string;
}

export interface OutboxPayloads {
  push: PushPayload;
  pr: PrPayload;
  comment: CommentPayload;
  notify: NotifyPayload;
}

/** 各类动作返回什么：push 无结果，pr 返回链接，comment 返回是否真的发出 */
export interface OutboxResults {
  push: null;
  pr: { url: string | null };
  comment: "posted" | "skipped";
  notify: { messageId: string | null };
}

export type EffectHandler<K extends OutboxKind> = (payload: OutboxPayloads[K]) => Promise<OutboxResults[K]>;

/** 退避基数与上限：2s 起，逐次翻倍，60s 封顶 */
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** 连续失败达到该次数后终止，不再重试 */
const MAX_ATTEMPTS = 10;
/** 单轮最多执行的行数，避免一次 flush 长时间占用 */
const FLUSH_BATCH = 20;
/**
 * 单个处理器的执行上限：网络半开时处理器可能永不 settle。
 * 挂住的行必须按失败收口，否则 inFlight 与 flush 锁会把整个队列和任务槽位一起拖死。
 */
export const EFFECT_HANDLER_TIMEOUT_MS = 30_000;

/** 到点放弃等待：挂住的 Promise 取消不了，行按失败记一次，退避后重试（动作需自身幂等） */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 第 n 次失败后的等待时间：2s、4s、8s、16s、32s、60s、60s… */
export function effectBackoff(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (Math.max(1, attempts) - 1), BACKOFF_MAX_MS);
}

export interface EffectQueueDeps {
  now?: () => number;
  /** 后台重试失败回调；默认打一行日志 */
  onError?: (row: EffectRow, err: unknown) => void;
  /** 单个处理器的执行上限，默认 EFFECT_HANDLER_TIMEOUT_MS */
  handlerTimeoutMs?: number;
}

/** 行已终止（重试次数耗尽）：调用方据此把「交付未完成」落到任务记录上 */
export type TerminalHandler = (row: EffectRow, err: unknown) => void;

/** 重试次数耗尽：再 exec 同一动作也不会执行 */
export class EffectTerminalError extends Error {}

/**
 * 外部动作的 outbox：动作先写 effects 行再执行，同一 (kind, key) 只执行一次；
 * 失败按指数退避留在库里，进程重启后由 flush 继续。
 * 外部动作本身仍需幂等：崩溃在「动作成功、标记完成」之间、或处理器超时之后行会重试，同一动作可能做第二次。
 */
export class EffectQueue {
  private readonly handlers = new Map<OutboxKind, (payload: unknown) => Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  /** 正在执行的行：exec 与 flush 撞上同一行时共用一个结果，不重复动作 */
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly terminalHandlers: TerminalHandler[] = [];
  private readonly handlerTimeoutMs: number;

  constructor(
    private readonly store: Store,
    private readonly deps: EffectQueueDeps = {},
  ) {
    this.handlerTimeoutMs = deps.handlerTimeoutMs ?? EFFECT_HANDLER_TIMEOUT_MS;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  register<K extends OutboxKind>(kind: K, handler: EffectHandler<K>): this {
    this.handlers.set(kind, handler as (payload: unknown) => Promise<unknown>);
    return this;
  }

  /** 订阅「行终止」：每条行最多触发一次，用于把失败写回任务并提醒一次 */
  onTerminal(handler: TerminalHandler): this {
    this.terminalHandlers.push(handler);
    return this;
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
  ): Promise<OutboxResults[K]> {
    const row = this.store.enqueueEffect({ kind, key, taskId, payload: JSON.stringify(payload), at: this.now() });
    if (row.status === "done") return (row.result === null ? null : JSON.parse(row.result)) as OutboxResults[K];
    if (row.status === "failed") throw new EffectTerminalError(`effect ${kind}:${key} 已终止：${row.lastError ?? ""}`);
    return (await this.dispatch(kind, row)) as OutboxResults[K];
  }

  /**
   * 执行所有到期且已注册处理器的未完成行。
   * 单个处理器超过 handlerTimeoutMs 就算这一行失败（退避后重试），不阻塞其它行与后续 flush。
   */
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
          await this.dispatch(row.kind as OutboxKind, row);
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
  private dispatch(kind: OutboxKind, row: EffectRow): Promise<unknown> {
    const id = `${kind}:${row.key}`;
    const running = this.inFlight.get(id);
    if (running) return running;
    const task = this.run(kind, row).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  private async run(kind: OutboxKind, row: EffectRow): Promise<unknown> {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`没有注册 ${kind} 处理器`);
    try {
      const result = await withDeadline(
        handler(JSON.parse(row.payload)),
        this.handlerTimeoutMs,
        `动作 ${kind}:${row.key} ${this.handlerTimeoutMs}ms 内没有返回`,
      );
      this.store.completeEffect(kind, row.key, JSON.stringify(result ?? null), this.now());
      return result;
    } catch (err) {
      const attempts = row.attempts + 1;
      const failed = this.store.failEffect(
        kind,
        row.key,
        (err instanceof Error ? err.message : String(err)).slice(0, 500),
        { nextAt: this.now() + effectBackoff(attempts), terminal: attempts >= MAX_ATTEMPTS },
        this.now(),
      );
      if (failed?.status === "failed") {
        for (const handler of this.terminalHandlers) handler(failed, err);
      }
      throw err;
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
