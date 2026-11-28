import { join, resolve, sep } from "node:path";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { CommandKind, Config, RepoConfig } from "./config";
import {
  DEFAULT_ENV_ALLOW,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  githubRepos,
  parseCommand,
  repoByAlias,
  splitRepoAlias,
  taskGuard,
} from "./config";
import type { ChannelAdapter, IncomingMessage, Task, TaskPriority, TaskQueuePriority, TaskStatus, WorkerResult } from "./types";
import { executorState as readExecutorState, setExecutorPaused as writeExecutorPaused, type ExecutorState } from "./executor";
import type { EffectRow, Store } from "./store";
import { workerEnv, type WorkerRunner } from "./worker";
import { resolveCapabilities } from "./capabilities";
import type { Deliverer } from "./deliver";
import { EffectQueue, type CommentPayload, type NotifyPayload, type PrPayload, type PushPayload } from "./effects";
import { createWorktree, currentBranch, deleteBranch, isGitRepo, listWorktrees, localBranches, remoteBranches, remoteUrl, removeWorktree, sh } from "./git";
import {
  defaultRunner,
  formatReply,
  githubRepoSlug,
  listOpenPrs,
  postComment,
  postIssueComment,
  postReplyOnce,
  prNumberFromIssueUrl,
  prStatus,
  type Runner,
} from "./github";
import {
  applyRewind,
  formatRewindPlan,
  formatRewindResult,
  planRewind,
  type RewindExecution,
  type RewindPlan,
  type RewindPreviewResult,
  type RewindProbes,
} from "./rewind";
import {
  applyReconcile,
  formatReconcile,
  planReconcile,
  realPath,
  type RepoReality,
  type WorktreeReality,
} from "./reconcile";
import { formatExamples, formatHelp } from "./usage";
import { redact, TaskLogger } from "./log";
import { newTaskId } from "./ids";
import { makeTrigger, threadKeyOf } from "./trigger";
import { continuationContext } from "./task-context";
import { formatStatusBoard } from "./status";
import { canLaunch, slotState, type SlotState } from "./slots";
import { decide, formatPolicy, resolvePolicy, type Policy } from "./policy";
import { BUILTIN_PROMPTS, formatPrompts } from "./prompts";

export { formatDuration } from "./status";

export interface RouterDeps {
  cfg: Config;
  store: Store;
  worker: WorkerRunner;
  deliverer: Deliverer;
  channel: ChannelAdapter;
  /** 回帖用的 gh 执行器；默认走真实命令，测试注入假实现 */
  ghRunner?: Runner;
  /** 外部动作的 outbox；默认由 Router 按 store 创建，测试可注入以观察队列 */
  effects?: EffectQueue;
  /** 注入以便测试 */
  now?: () => number;
  /** 各后台轮询周期；测试注入短周期，避免按真实时间窗口等待 */
  intervals?: RouterIntervals;
}

/** 后台轮询周期（毫秒）：调度、进度文件、外部动作各自独立 */
export interface RouterIntervals {
  /** 调度轮询，默认 800 */
  fillMs?: number;
  /** 进度文件轮询，默认 2000 */
  progressMs?: number;
  /** 外部动作重放，默认 1000 */
  effectsMs?: number;
}

/** 单英文词任务的待确认正文，10 分钟过期 */
const PENDING_TTL_MS = 10 * 60 * 1000;

interface PendingTask {
  prompt: string;
  repo?: string;
  at: number;
}

/** 扩展写出的进度行：字段按需读取，未知类型一律忽略 */
interface ProgressLine {
  type?: unknown;
  sessionId?: unknown;
  tool?: unknown;
  detail?: unknown;
}

/** 执行中的任务：槽位按任务通道显式计数，promise 用于关停时等待收尾 */
interface ActiveRun {
  task: Task;
  done: Promise<void>;
}

/** 必须送达的四类生命周期回执：键为 `<taskId>:<milestone>:<代次>`，同一任务同一代次的同一里程碑只发一次 */
type Milestone = "accepted" | "failed" | "done" | "cancelled";

/** 可收尾的终态：成功、失败、取消 */
type SettleStatus = Extract<TaskStatus, "succeeded" | "failed" | "cancelled">;

/** 终态收尾的输入：状态、原因/摘要与要保留的资源，其余一律由 settle 统一回收 */
interface SettleOptions {
  status: SettleStatus;
  error?: string;
  summary?: string;
  /** 保留工作副本与分支（回队列继续用），只落状态 */
  keepWorktree?: boolean;
  /** 工作目录：评审任务的临时目录由此传入，默认 `<stateDir>/worktrees/<任务号>` */
  workdir?: string;
  /** 完成时随状态落库的交付结果 */
  delivery?: { branch?: string | null; prUrl?: string | null; deliveryError?: string | null };
  /** 完成回执正文；缺省按状态与摘要生成 */
  receipt?: string;
}

/** 管理 API 复用恢复/取消逻辑时使用的管理员消息，不回执到真实通道 */
function mgmtMessage(task: Task, at: number): IncomingMessage {
  return {
    eventId: `mgmt:${task.id}:${at}`,
    channel: "mgmt",
    chatId: "mgmt",
    userId: task.requester,
    text: `mgmt ${task.id}`,
    admin: true,
    isDirect: true,
    receivedAt: at,
  };
}

export class Router {
  private active = new Map<string, ActiveRun>();
  /** 关停中：不再调度新任务；执行中的任务完成后保持 running，交由下次启动的 recoverInterrupted 分流 */
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 上次孤儿任务巡检时间 */
  private lastReconcile = 0;
  /** 过程消息开关：默认关，只发生命周期消息 */
  private progressOn: boolean;
  private readonly now: () => number;
  /** 拒绝提示节流：同一用户 24h 只提示一次 */
  private deniedAt = new Map<string, number>();
  /** 交付失败提醒：同一任务只提醒一次，重试后重新允许 */
  private readonly deliveryWarned = new Set<string>();
  /** 被拦下的单英文词任务：键 `${chatId}:${userId}`，每人只保留一条 */
  private pending = new Map<string, PendingTask>();
  /** 外部动作的 outbox：推送、建 PR、回帖都先落库再执行 */
  private readonly effects: EffectQueue;
  /** 启动时解析一次的准入策略：改配置要重启，重启后旧任务按新版本重校验 */
  private readonly policy: Policy;
  private readonly intervals: Required<RouterIntervals>;

  constructor(private deps: RouterDeps) {
    this.now = deps.now ?? Date.now;
    this.progressOn = deps.cfg.notifications?.progress ?? false;
    this.effects = deps.effects ?? new EffectQueue(deps.store, { now: this.now });
    this.policy = resolvePolicy(deps.cfg);
    this.intervals = { fillMs: 800, progressMs: 2000, effectsMs: 1000, ...deps.intervals };
    this.registerEffects(deps.deliverer);
    this.effects.onTerminal((row, err) => this.deliveryFailed(row, err));
  }

  /** 注册外部动作；成功时顺手记账本，重启后的重放走同一条路径 */
  private registerEffects(deliverer: Deliverer): void {
    const handlers = deliverer.effectHandlers();
    this.effects
      .register("push", async (p) => {
        await handlers.push(p);
        this.deps.store.effect(p.taskId, "push", "origin", p.branch);
        this.deps.store.setDeliveryError(p.taskId, null);
        return null;
      })
      .register("pr", async (p) => {
        const res = await handlers.pr(p);
        this.bookPr(p.taskId, p.repo, res.url);
        this.deps.store.setDeliveryError(p.taskId, null);
        return res;
      })
      .register("comment", (p) => this.commentEffect(p))
      .register("notify", (p) => this.notifyEffect(p));
  }

  /**
   * 四类生命周期回执经 outbox 发送：先落 `<taskId>:<milestone>:<代次>` 行再发，
   * 发送失败留在队列按退避重试，重启后补发；同一键不会重复投递。
   * 代次是任务的第几轮：放回队列后再次接单/再次取消都会拿到新键，不会被上一轮已 done 的行吞掉。
   */
  private async lifecycle(taskId: string, chatId: string, milestone: Milestone, text: string): Promise<void> {
    const generation = this.deps.store.get(taskId)?.generation ?? 0;
    const key = `${taskId}:${milestone}:${generation}`;
    try {
      await this.effects.exec("notify", key, taskId, { taskId, chatId, text });
    } catch (err) {
      // 任务状态已经落定：回执失败只记日志，outbox 会按退避继续补发
      console.error(`[pisa] 回执 ${key} 未送达，已入队重试：${(err as Error).message.slice(0, 200)}`);
    }
  }

  /** 回执 effect：发送并记住消息 id（回复该消息可续跑） */
  private async notifyEffect(p: NotifyPayload): Promise<{ messageId: string | null }> {
    const receipt = await this.deps.channel.send(p.chatId, p.text);
    const messageId = receipt && "messageId" in receipt ? (receipt.messageId ?? null) : null;
    if (messageId) this.deps.store.linkMessage(p.chatId, messageId, p.taskId);
    return { messageId };
  }

  /**
   * 交付动作重试耗尽：把「交付未完成」写回任务，并只提醒一次。
   * 任务本身仍是 succeeded（工作已提交到本地分支），但分支/PR/回帖没有落地。
   */
  private deliveryFailed(row: EffectRow, err: unknown): void {
    const taskId = row.taskId;
    if (!taskId) return;
    const task = this.deps.store.get(taskId);
    if (!task) return;
    const what = row.kind === "push" ? "推送" : row.kind === "pr" ? "建 PR" : "回帖";
    const reason = err instanceof Error ? err.message : String(err);
    this.deps.store.setDeliveryError(taskId, `${what}失败，已停止重试`);
    if (this.deliveryWarned.has(taskId)) return;
    this.deliveryWarned.add(taskId);
    void this.reply(
      task.chatId,
      [
        `⚠️ ${taskId} 交付未完成`,
        `${what}失败，已停止重试：${reason.slice(0, 500)}`,
        `重试：${this.deps.cfg.trigger} retry ${taskId}`,
      ].join("\n"),
      taskId,
    );
  }

  /** 交付拿到 PR 链接：账本记 PR 并回填 pr_url；effect 与无改动时认领的路径共用 */
  private bookPr(taskId: string, repoAlias: string, url: string | null): void {
    const n = url ? prNumberFromIssueUrl(url) : null;
    if (!url || !n) return;
    this.deps.store.effect(taskId, "pr", String(n), repoAlias);
    this.deps.store.setPrUrl(taskId, url);
  }

  /**
   * 回帖 effect：线程里已有同标记就是发过了，重试不会重复。
   * skipped 同样是事实——评论已经在讨论串里（上一轮发出后崩溃）——必须记账，
   * 否则 rewind 与对账都看不到这条副作用，撤销时漏删、对账时不报。
   */
  private commentEffect(p: CommentPayload): Promise<"posted" | "skipped"> {
    const res = postReplyOnce(this.deps.ghRunner ?? defaultRunner, p.repo, p.number, p.purpose, p.taskId, p.body);
    if (!res.ok) return Promise.reject(new Error(res.error));
    const kind = p.purpose === "pr" ? "PR" : "Issue";
    this.deps.store.effect(p.taskId, "comment", `${p.repo}#${p.number}`, `${kind} 回帖`);
    return Promise.resolve(res.value);
  }

  start(): void {
    if (this.timer) return;
    this.deps.store.beat();
    this.effects.start(this.intervals.effectsMs);
    this.timer = setInterval(() => {
      this.deps.store.beat();
      if (this.now() - this.lastReconcile > 5000) {
        this.lastReconcile = this.now();
        this.reconcileOrphans();
      }
      void this.fill();
    }, this.intervals.fillMs);
  }

  /**
   * 关停：只停止调度与等待，不改写任务状态、不清理工作副本。
   * 执行中的任务由 runTask 在 Worker 返回后看到 stopping 直接退出，任务留在 running，
   * 下次启动由 recoverInterrupted 转成 paused 等待请求者恢复。
   */
  async stop(timeoutMs = 3000): Promise<void> {
    this.stopping = true;
    this.effects.stop();
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    const cap = Promise.withResolvers<void>();
    const capTimer = setTimeout(cap.resolve, timeoutMs);
    await Promise.race([Promise.all([...this.active.values()].map((r) => r.done)), cap.promise]);
    clearTimeout(capTimer);
  }

  /**
   * 进程重启后的分流：已请求放回队列的 running 任务直接回到 queued（意图已落库，
   * 与取消同样是状态，不得因重启变成 cancelled）；已请求取消的转 cancelled（取消是对
   * 写操作的否决，不得因重启变成可 resume 的 paused）；工作副本仍在且有会话 id 的转
   * paused；其余标 failed。工作副本一律保留。
   */
  recoverInterrupted(): { requeued: number; paused: number; failed: number; cancelled: number } {
    const { cfg, store } = this.deps;
    const result = { requeued: 0, paused: 0, failed: 0, cancelled: 0 };
    for (const task of store.runningTasks()) {
      if (task.requeueRequested && store.requeue(task.id)) {
        result.requeued += 1;
        continue;
      }
      if (task.cancelRequested) {
        if (store.transition(task.id, "cancelled", { endedAt: this.now() })) {
          this.endDelivery(task.id);
          result.cancelled += 1;
        }
        continue;
      }
      const workdir = resolve(cfg.stateDir, "worktrees", task.id);
      if (task.sessionId && existsSync(workdir)) {
        if (store.transition(task.id, "paused")) result.paused += 1;
      } else if (store.transition(task.id, "failed", { error: "进程重启，任务中断", endedAt: this.now() })) {
        this.endDelivery(task.id);
        result.failed += 1;
      }
    }
    return result;
  }

  /**
   * 运行期兜底：DB 里是 running 但本进程没有执行器的行（上一次进程崩溃/被 kill 的遗留），
   * 按 worktree + sessionId 分流为 paused / failed，避免永久卡在 running。
   * 只处理启动超过 30 秒的任务，避开 claimQueued 到 launch 之间的瞬间。
   */
  reconcileOrphans(): number {
    const { cfg, store } = this.deps;
    const cutoff = this.now() - 30_000;
    let n = 0;
    for (const task of store.runningTasks()) {
      if (this.active.has(task.id)) continue;
      if (task.startedAt !== null && task.startedAt > cutoff) continue;
      const workdir = resolve(cfg.stateDir, "worktrees", task.id);
      if (task.sessionId && existsSync(workdir)) {
        if (store.transition(task.id, "paused", { error: "执行器丢失，任务暂停" })) n += 1;
      } else if (store.transition(task.id, "failed", { error: "执行器丢失，任务中断", endedAt: this.now() })) {
        this.endDelivery(task.id);
        n += 1;
      }
    }
    return n;
  }

  /** 当前槽位视图：按任务通道显式计数，fill 与状态看板共用 */
  slots(): SlotState {
    return slotState(Math.max(1, this.deps.cfg.worker.concurrency ?? 1), [...this.active.values()].map((r) => r.task));
  }

  /** 调度器是否暂停：暂停只影响领取新任务，执行中的任务照常收尾 */
  executorState(): ExecutorState {
    return readExecutorState(this.deps.store);
  }

  /** 管理 API 的暂停/恢复；状态落在 meta，进程重启后仍生效 */
  setExecutorPaused(paused: boolean, actor: string): ExecutorState {
    return writeExecutorPaused(this.deps.store, paused, actor, this.now());
  }

  /**
   * 管理 API 的重试：只对中断任务生效，复用恢复的准入、白名单、工作副本与槽位校验。
   * 返回结构化结果，不向通道回执。
   */
  async retryTask(id: string): Promise<{ ok: boolean; status: TaskStatus | null; message: string }> {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, status: null, message: `找不到任务 ${id}` };
    if (task.status === "queued") return { ok: true, status: "queued", message: `任务 ${id} 已在排队` };
    if (task.status === "running") return { ok: false, status: "running", message: `任务 ${id} 正在执行` };
    if (task.status !== "paused") {
      return { ok: false, status: task.status, message: `任务 ${id} 处于 ${task.status}，只有中断的任务可以重试` };
    }
    if (this.executorState().paused) {
      return { ok: false, status: task.status, message: "执行器已暂停，先恢复执行器再重试" };
    }
    const res = await this.resumeTask(mgmtMessage(task, this.now()), id, false);
    const after = store.get(id);
    return { ok: after?.status === "running", status: after?.status ?? null, message: res.text };
  }

  /**
   * 管理 API 的停止：排队/中断任务直接取消；执行中的任务登记取消请求；
   * 已结束任务返回冲突，不重复改写状态。
   */
  async stopTask(id: string): Promise<{ ok: boolean; status: TaskStatus | null; message: string }> {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, status: null, message: `找不到任务 ${id}` };
    const res = await this.cancelTask(mgmtMessage(task, this.now()), id);
    const after = store.get(id) ?? null;
    const ok = Boolean(after && (after.status === "cancelled" || store.isCancelRequested(id)));
    return { ok, status: after?.status ?? null, message: res.text };
  }

  /**
   * 放回队列：queued 原样；paused/cancelled 直接入队；running 请求停止，
   * Worker 在下一个检查点退出后保留工作副本、分支、会话与上下文回到 queued。
   * 终态 succeeded/failed/rewound 不允许，避免把完成结果改写成未完成。
   */
  async requeueTask(
    id: string,
  ): Promise<{ ok: boolean; status: TaskStatus | null; message: string; pending?: boolean }> {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, status: null, message: `找不到任务 ${id}` };
    if (task.status === "queued") return { ok: true, status: "queued", message: `任务 ${id} 已在排队` };
    if (task.status === "paused" || task.status === "cancelled") {
      if (!store.requeue(id)) return { ok: false, status: task.status, message: `任务 ${id} 无法放回队列（${task.status}）` };
      new TaskLogger(this.deps.cfg.stateDir, id).write("requeue", "管理页把任务放回队列");
      return { ok: true, status: "queued", message: `已放回队列 · ${id}` };
    }
    if (task.status !== "running") {
      return { ok: false, status: task.status, message: `任务 ${id} 已结束（${task.status}），只有排队/中断/运行中的任务可以放回队列` };
    }
    if (!this.active.has(id)) {
      // 进程重启后遗留的 running 行没有执行器：直接入队，不再等一个不存在的 Worker
      if (!store.requeue(id)) return { ok: false, status: "running", message: `任务 ${id} 放回队列失败` };
      new TaskLogger(this.deps.cfg.stateDir, id).write("requeue", "无可执行器，直接放回队列");
      return { ok: true, status: "queued", message: `已放回队列 · ${id}` };
    }
    if (!store.requestRequeue(id)) {
      // 竞态：检查到 running 后任务刚好收尾，意图写不进去就不再承诺回队
      const now = store.get(id);
      return { ok: false, status: now?.status ?? null, message: `任务 ${id} 已结束（${now?.status}），无法放回队列` };
    }
    new TaskLogger(this.deps.cfg.stateDir, id).write("requeue", "请求停止，Worker 退出后回到队列");
    return {
      ok: true,
      status: "running",
      pending: true,
      message: `已请求停止 · ${id}，Worker 退出后回到队列（保留分支与上下文）`,
    };
  }

  /** 设置排队优先级；运行中的任务不受影响，只作用于之后领取 */
  setTaskPriority(id: string, priority: TaskQueuePriority): { ok: boolean; status: TaskStatus | null; message: string } {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, status: null, message: `找不到任务 ${id}` };
    if (!store.setQueuePriority(id, priority)) return { ok: false, status: task.status, message: `设置优先级失败 · ${id}` };
    return { ok: true, status: task.status, message: `优先级已改为 ${priority} · ${id}` };
  }

  /** 启动一个排队/中断任务：排队任务提到队首，中断任务走 retry 的准入与工作副本校验 */
  async startTask(id: string): Promise<{ ok: boolean; status: TaskStatus | null; message: string }> {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, status: null, message: `找不到任务 ${id}` };
    if (task.status === "paused") return this.retryTask(id);
    if (task.status !== "queued") {
      return { ok: false, status: task.status, message: `任务 ${id} 处于 ${task.status}，只有排队或中断的任务可以启动` };
    }
    const { min } = store.queueRankBounds("high");
    store.setQueueOrder(id, "high", (min ?? 0) - 1);
    await this.pump();
    const after = store.get(id);
    return { ok: true, status: after?.status ?? null, message: `已提到队首 · ${id}` };
  }

  /** 补一次槽位：管理页的拖拽/启动后立即尝试领取，不必等下一轮 tick */
  async pump(): Promise<void> {
    await this.fill();
  }

  /** 立即执行一个已进入 running 的任务；不等待完成 */
  private launch(task: Task): void {
    const done = this.runTask(task)
      .catch(() => {})
      .finally(() => this.active.delete(task.id));
    this.active.set(task.id, { task, done });
  }

  /**
   * 两个通道各取队首：普通任务只能用到普通上限，人类追问可用保留槽位。
   * 两边都能进时按创建时间取早的，保持整体先进先出；普通任务永远不能插队到保留槽位。
   */
  private nextLaunchable(slots: SlotState): Task | null {
    const normal = canLaunch(slots, "normal") ? this.deps.store.nextQueued("normal") : null;
    const human = canLaunch(slots, "human") ? this.deps.store.nextQueued("human") : null;
    if (normal && human) return normal.createdAt <= human.createdAt ? normal : human;
    return normal ?? human;
  }

  /** 按槽位补空缺；不等待任务完成 */
  private async fill(): Promise<void> {
    if (this.stopping || this.executorState().paused) return;
    while (true) {
      const slots = this.slots();
      if (slots.free <= 0) break;
      const task = this.nextLaunchable(slots);
      if (!task) break;
      // 评审任务不建分支：branch 保持 null，执行路径也不会碰 git
      const branch = task.branch ?? (task.mode === "review" ? null : `pisa/${task.id}`);
      if (!this.deps.store.claimQueued(task.id, this.now(), branch)) break;
      this.launch({ ...task, branch, status: "running" });
    }
  }

  /**
   * `@别名 正文` 指定仓库；触发词形式先剥触发词再识别，命中后重组回触发词文本。
   * 别名不存在或没有正文时原样返回，仍走默认仓库。
   */
  private routeByAlias(msg: IncomingMessage): IncomingMessage {
    const { cfg } = this.deps;
    const lead = splitRepoAlias(msg.text, cfg.repos);
    if (lead) return { ...msg, repo: lead.alias, text: lead.body };

    const text = msg.text.trim();
    if (!text.startsWith(cfg.trigger)) return msg;
    const inner = splitRepoAlias(text.slice(cfg.trigger.length), cfg.repos);
    if (!inner) return msg;
    return { ...msg, repo: inner.alias, text: `${cfg.trigger} ${inner.body}` };
  }

  /** 处理一条入口消息；幂等、鉴权、建任务都在这里 */
  async handle(msg: IncomingMessage): Promise<void> {
    const { cfg, store, channel } = this.deps;

    msg = this.routeByAlias(msg);

    // 回复某条任务消息 = 对该任务续跑
    const replyTaskId = msg.replyToMessageId ? store.taskByMessage(msg.chatId, String(msg.replyToMessageId)) : null;
    if (replyTaskId) {
      const text = msg.text.trim();
      if (!text.startsWith(cfg.trigger) && !text.startsWith("/")) {
        const parent = store.get(replyTaskId);
        msg = { ...msg, repo: parent?.repo ?? msg.repo, text: `${cfg.trigger} continue ${replyTaskId} ${text}` };
      }
    }
    // 线程解析前置：后续建任务与去重都按这条线程算
    const threadKey = threadKeyOf(msg, replyTaskId);
    msg = { ...msg, threadKey };

    let cmd = parseCommand(msg.text, cfg.trigger);

    // 专用 bot 的私聊：不需要触发词，直接说话就是任务
    if (!cmd && msg.isDirect && cfg.dmWithoutTrigger) {
      const t = msg.text.trim();
      if (t === "/start" || t === "/help" || t === "帮助") cmd = { kind: "help", body: "" };
      else if (t === "/status" || t === "状态") cmd = { kind: "status", body: "" };
      else if (t === "/schedules" || t === "定时") cmd = { kind: "schedules", body: "" };
      else if (t === "/examples" || t === "示例") cmd = { kind: "examples", body: "" };
      else if (t === "/policy" || t === "策略") cmd = { kind: "policy", body: "" };
      else if (t === "/prompts" || t.startsWith("/prompts ")) cmd = { kind: "prompts", body: t.slice(8).trim() };
      else if (t === "/confirm") cmd = { kind: "confirm", body: "" };
      else if (t === "/cancel" || t.startsWith("/cancel ")) cmd = { kind: "cancel", body: t.slice(7).trim() };
      else if (t === "/resume" || t.startsWith("/resume ")) cmd = { kind: "resume", body: t.slice(7).trim() };
      else if (t === "/rewind" || t.startsWith("/rewind ")) cmd = { kind: "rewind", body: t.slice(7).trim() };
      else if (t === "/reconcile" || t.startsWith("/reconcile "))
        cmd = { kind: "reconcile", body: t.slice(10).trim() };
      else if (t === "/retry" || t.startsWith("/retry ")) cmd = { kind: "retry", body: t.slice(6).trim() };
      else if (t && !t.startsWith("/")) cmd = { kind: "task", body: t };
      else if (t.startsWith("/")) {
        // 未知斜杠命令：只对可能是命令错拼的单词给提示，其余保持忽略
        const guard = taskGuard(t.slice(1));
        if (guard?.kind === "suggest") {
          await this.reply(msg.chatId, this.suggestText(msg, guard.command, t.slice(1)));
          return;
        }
      }
    }
    if (!cmd) {
      // 同线程的后续消息（没有命令）：并进该线程未结束任务的上下文，不新建任务
      const open = store.openTaskByThread(threadKey);
      const text = msg.text.trim();
      if (open && text) {
        const trigger = makeTrigger({
          source: msg.channel,
          threadKey,
          messageKey: msg.messageKey ?? msg.eventId,
          actor: msg.actor ?? msg.userId,
          at: msg.receivedAt ?? this.now(),
          text,
          version: msg.version,
        });
        const accepted = store.attachThreadNote(trigger, open.id, `补充说明：${text}`);
        // 执行中的任务本轮已读过上下文，说一句免得用户以为这条已经生效
        if (accepted === "running") {
          await this.reply(msg.chatId, `已记下补充说明，${open.id} 这一轮看不到；中断后恢复（resume）时会带上。`);
        }
      }
      return;
    }

    // 除确认以外的下一条命令视为放弃待确认；避免旧单词被迟到的 confirm 建单
    if (cmd.kind !== "confirm") this.pending.delete(this.pendingKey(msg));

    // 待确认的单英文词任务：确认后跳过防护，直接建任务
    let fromConfirm = false;
    if (cmd.kind === "confirm") {
      const pending = this.takePending(msg);
      if (!pending) {
        await this.reply(msg.chatId, `没有待确认的任务。直接发 ${cfg.trigger} <需求> 接单。`);
        return;
      }
      cmd = { kind: "task", body: pending.prompt };
      if (pending.repo) msg = { ...msg, repo: pending.repo };
      fromConfirm = true;
    }

    // 命令误触防护：打错命令只给建议；其余单英文词先要求确认，不落库
    // admin 入口（web）是明确的表单提交，没有可回 confirm 的聊天，直接放行
    if (cmd.kind === "task" && !fromConfirm && !msg.admin) {
      const guard = taskGuard(cmd.body);
      if (guard?.kind === "suggest") {
        await this.reply(msg.chatId, this.suggestText(msg, guard.command, cmd.body.trim()));
        return;
      }
      if (guard?.kind === "confirm") {
        this.pending.set(this.pendingKey(msg), { prompt: cmd.body.trim(), repo: msg.repo, at: this.now() });
        await this.reply(
          msg.chatId,
          `「${cmd.body.trim()}」只有一个英文单词，确认要把它当成任务吗？\n回复 ${cfg.trigger} confirm 确认（10 分钟内有效，其它命令视为放弃）。`,
        );
        return;
      }
    }

    if (cmd.kind === "help") {
      await this.reply(msg.chatId, formatHelp(cfg.trigger));
      return;
    }

    if (cmd.kind === "examples") {
      await this.reply(msg.chatId, formatExamples(cfg.trigger));
      return;
    }

    if (cmd.kind === "cancel") {
      await this.handleCancel(msg, cmd.body);
      return;
    }

    if (cmd.kind === "resume") {
      await this.handleResume(msg, cmd.body);
      return;
    }

    if (cmd.kind === "merge") {
      await this.handleMerge(msg, cmd.body);
      return;
    }

    if (cmd.kind === "rewind") {
      await this.handleRewind(msg, cmd.body);
      return;
    }

    if (cmd.kind === "verbose") {
      const v = cmd.body.trim().toLowerCase();
      if (v === "on" || v === "开") this.progressOn = true;
      else if (v === "off" || v === "关") this.progressOn = false;
      await this.reply(
        msg.chatId,
        `过程消息：${this.progressOn ? "开（执行细节会逐条推送）" : "关（只发接单/执行/完成）"}`,
      );
      return;
    }

    if (cmd.kind === "gc") {
      await this.handleGc(msg, cmd.body);
      return;
    }

    if (cmd.kind === "reconcile") {
      await this.handleReconcile(msg, cmd.body);
      return;
    }

    if (cmd.kind === "retry") {
      await this.handleRetry(msg, cmd.body);
      return;
    }

    if (cmd.kind === "schedules") {
      const jobs = cfg.schedules ?? [];
      if (jobs.length === 0) {
        await this.reply(
          msg.chatId,
          [
            "没有配置定时任务。",
            "在 pisa.config.json 里加 scheduler（发送方身份）与 schedules，重启后生效：",
            '{"scheduler":{"chatId":"<chat id>","userId":"<user id>"},"schedules":[{"id":"morning","cron":"0 9 * * 1-5","prompt":"检查 CI 失败并修复","repo":"pisa"}]}',
          ].join("\n"),
        );
        return;
      }
      const lines = jobs.map(
        (j) => `${j.id} · ${j.cron} · ${j.repo ?? "默认仓库"} · ${j.enabled === false ? "停用" : "启用"}`,
      );
      await this.reply(msg.chatId, `定时任务（${jobs.length}）\n${lines.join("\n")}`);
      return;
    }

    if (cmd.kind === "status") {
      await this.reply(msg.chatId, formatStatusBoard(this.deps.store, this.slots(), this.now()));
      return;
    }

    if (cmd.kind === "policy") {
      await this.reply(msg.chatId, formatPolicy(this.policy, store.countActiveByPolicyVersion()));
      return;
    }

    if (cmd.kind === "prompts") {
      await this.reply(msg.chatId, formatPrompts(cfg.prompts ?? BUILTIN_PROMPTS, cmd.body));
      return;
    }

    let prompt = cmd.body;
    let baseRef: string | null = null;
    let context: string | null = null;
    /** 续跑是人类追问：并发满时可用保留槽位 */
    let priority: TaskPriority = "normal";
    /** PR 评论续跑：直接落在父任务的分支与原 PR 上 */
    let branch: string | null = null;
    let prUrl: string | null = null;

    // 续跑：命令式 `/pisa continue <任务号> <新要求>`，或 PR 评论直接指定父任务
    if (cmd.kind === "continue" || msg.continueFrom) {
      // 续跑属于人类追问：并发满时进入保留槽位，新派活不能占用
      priority = "human";
      const words = cmd.kind === "continue" ? prompt.split(/\s+/) : [];
      const parentId = cmd.kind === "continue" ? (words[0] ?? "") : msg.continueFrom!;
      const parent = store.get(parentId);
      if (!parent) {
        await this.reply(msg.chatId, `找不到任务 ${parentId}`);
        return;
      }
      // IM 续跑只允许原请求者；PR 评论以配置身份投递，评论作者与 IM 用户无从对应
      if (!msg.admin && cmd.kind === "continue" && parent.requester !== msg.userId) {
        await this.reply(msg.chatId, "只有原请求者可以续跑。");
        return;
      }
      // PR 评论续跑复用父任务分支：父任务没结束时另建任务，要么从 base 新开一条工作线、
      // 完成后多出一个 PR，要么在共享分支上撞工作副本。事件先占位并提示一次，重复投递静默。
      if (
        msg.replyPr &&
        (parent.status === "queued" || parent.status === "running" || parent.status === "paused")
      ) {
        if (store.claimEvent(msg.eventId, parent.id)) {
          await this.reply(
            msg.chatId,
            `PR #${msg.replyPr} 的任务 ${parent.id} 正在进行（${parent.status}），结束后再发评论。`,
          );
        }
        return;
      }
      if (!parent.branch) {
        await this.reply(msg.chatId, `任务 ${parent.id} 没有可续跑的分支。`);
        return;
      }
      baseRef = parent.branch;
      // 续跑必须落在父任务所在仓库：分支是仓库本地的
      msg = { ...msg, repo: parent.repo };
      if (msg.replyPr) {
        // 评论续跑必须更新原 PR：复用父任务分支，不留空让 fill() 新开 pisa/<新任务号>
        branch = parent.branch;
        prUrl = parent.prUrl;
      }
      context = continuationContext(parent, msg.replyPr ? { number: msg.replyPr, text: msg.text.trim() } : undefined);
      prompt = (cmd.kind === "continue" ? words.slice(1).join(" ") : cmd.body).trim();
      if (!prompt) {
        await this.reply(msg.chatId, `用法：${cfg.trigger} continue <任务号> <新要求>`);
        return;
      }
    }

    const repo = repoByAlias(cfg, msg.repo);

    const denied = this.checkAccess(msg, repo);
    if (denied) {
      const last = this.deniedAt.get(msg.userId) ?? 0;
      if (this.now() - last > 24 * 3600 * 1000) {
        this.deniedAt.set(msg.userId, this.now());
        await this.reply(msg.chatId, denied);
      }
      return;
    }
    if (!repo) {
      await this.reply(msg.chatId, `仓库未配置：${msg.repo ?? "(默认)"}`);
      return;
    }

    // 准入：按来源、真实发起人与是否 @ 判定；私聊与带触发词的消息视为已 @
    const admission = decide(this.policy, {
      source: msg.channel,
      actor: msg.actor ?? msg.userId,
      mentioned: msg.mentioned ?? (msg.isDirect === true || msg.text.trim().startsWith(cfg.trigger)),
    });
    if (!admission.admitted) {
      const last = this.deniedAt.get(msg.userId) ?? 0;
      if (this.now() - last > 24 * 3600 * 1000) {
        this.deniedAt.set(msg.userId, this.now());
        await this.reply(msg.chatId, `拒绝派活：${admission.mandate.reason}\n准入策略 ${admission.policyVersion}`);
      }
      return;
    }

    if (!prompt) {
      await this.reply(msg.chatId, `用法：${cfg.trigger} <需求描述>`);
      return;
    }

    // 触发身份只看「线程 + 消息 + 版本 + 载荷」：重复投递与编辑都命中同一条
    const at = msg.receivedAt ?? this.now();
    const trigger = makeTrigger({
      source: msg.channel,
      threadKey,
      messageKey: msg.messageKey ?? msg.eventId,
      actor: msg.actor ?? msg.userId,
      at,
      text: prompt,
      version: msg.version,
    });
    const task: Task = {
      id: newTaskId(this.now()),
      source: msg.eventId,
      channel: msg.channel,
      chatId: msg.chatId,
      requester: msg.userId,
      repo: repo.alias,
      prompt,
      status: "queued",
      branch,
      prUrl,
      sessionId: null,
      baseRef,
      context,
      replyPr: msg.replyPr ?? null,
      replyIssue: msg.replyIssue ?? null,
      replyRepo: msg.replyRepo ?? null,
      mode: msg.mode ?? "work",
      priority,
      queuePriority: msg.queuePriority ?? "normal",
      mandate: admission.mandate,
      policyVersion: admission.policyVersion,
      summary: null,
      error: null,
      createdAt: this.now(),
      startedAt: null,
      endedAt: null,
      cancelRequested: false,
    };
    // 事件账本：占位排在鉴权与正文校验之后、任务落库之前，被拒的投递不能占住 eventId。
    // 去重由 triggers 决定，这里不按返回值拦截：同一 eventId 的编辑要能继续进入触发器路径。
    store.claimEvent(msg.eventId, task.id);
    const claim = store.createTaskFromTrigger(trigger, task);
    if (!claim.created) {
      if (claim.promptUpdated) await this.reply(msg.chatId, `任务 ${claim.taskId} 还没开跑，已按最新版本更新需求。`);
      else if (claim.edited) await this.reply(msg.chatId, `任务 ${claim.taskId} 已在执行，这次修改只做了留痕。`);
      return;
    }
    await this.lifecycle(task.id, msg.chatId, "accepted", `已接单 · ${task.id}\n仓库：${repo.alias}\n排队中。`);
  }

  /** 待确认任务按人与会话隔离，避免群里互相确认别人的任务 */
  private pendingKey(msg: IncomingMessage): string {
    return `${msg.chatId}:${msg.userId}`;
  }

  /** 取走待确认正文；过期的直接丢弃 */
  private takePending(msg: IncomingMessage): PendingTask | null {
    const key = this.pendingKey(msg);
    const pending = this.pending.get(key);
    if (!pending) return null;
    this.pending.delete(key);
    return this.now() - pending.at <= PENDING_TTL_MS ? pending : null;
  }

  /** 建议命令的写法：私聊用裸斜杠命令，群聊必须带触发词 */
  private commandHint(msg: IncomingMessage, command: CommandKind): string {
    const { cfg } = this.deps;
    return msg.isDirect && cfg.dmWithoutTrigger ? `/${command}` : `${cfg.trigger} ${command}`;
  }

  private suggestText(msg: IncomingMessage, command: CommandKind, word: string): string {
    return (
      `${word} 不是已知命令。\n` +
      `你要用的是：${this.commandHint(msg, command)}\n` +
      `如果确实要接任务，把需求写完整（例如 ${this.deps.cfg.trigger} 修复登录超时）。`
    );
  }

  /** 统一发送；带 taskId 时记住消息 id，之后用户回复这条消息即可续跑 */
  private async reply(chatId: string, text: string, taskId?: string): Promise<void> {
    // 通知失败不能影响任务本身：Telegram 429/网络抖动时只记日志
    let receipt: { messageId?: string } | void;
    try {
      receipt = await this.deps.channel.send(chatId, text);
    } catch (err) {
      console.error(`[pisa] 回复失败：${String(err).slice(0, 200)}`);
      return;
    }
    if (taskId && receipt && "messageId" in receipt && receipt.messageId) {
      this.deps.store.linkMessage(chatId, receipt.messageId, taskId);
    }
  }

  /** 合并后清理：工作副本、本地分支、远端分支都不再需要；代码已在主干，回退走 rewind 账本 */
  private cleanupMerged(repo: RepoConfig, task: Task): void {
    try {
      removeWorktree(repo.path, resolve(this.deps.cfg.stateDir, "worktrees", task.id));
      if (!task.branch) return;
      deleteBranch(repo.path, task.branch);
      if (repo.remote) sh(["git", "-C", repo.path, "push", "origin", "--delete", task.branch]);
    } catch (err) {
      console.error(`[pisa] 清理合并分支失败：${String(err).slice(0, 200)}`);
    }
  }

  /**
   * 清理已结束任务的残留：工作副本、本地/远端分支、未关闭的 PR。
   * 只处理结束时间早于 cutoff 的任务；dry-run 只统计不动手。
   */
  private async handleGc(msg: IncomingMessage, body: string): Promise<void> {
    const dry = /--dry|预览/.test(body);
    const days = Math.max(0, Number(body.replace(/--dry|预览/g, "").trim() || 7));
    const r = await this.gc(days, dry);
    await this.reply(
      msg.chatId,
      [
        `${dry ? "可清理" : "已清理"}（结束超过 ${days} 天的任务 ${r.tasks} 个）`,
        `工作副本 ${r.worktrees} · 本地分支 ${r.localBranches} · 远端分支 ${r.remoteBranches} · PR ${r.prs}`,
      ].join("\n"),
    );
  }

  /** 供命令与定时任务共用的清理入口 */
  async gc(days = 7, dry = false): Promise<{ tasks: number; worktrees: number; localBranches: number; remoteBranches: number; prs: number }> {
    const { cfg, store } = this.deps;
    const cutoff = this.now() - days * 86_400_000;
    const tasks = store.terminalTasksBefore(cutoff, 300);
    const out = { tasks: tasks.length, worktrees: 0, localBranches: 0, remoteBranches: 0, prs: 0 };
    for (const t of tasks) {
      // A successful task with a PR is waiting for review/merge, not garbage.
      // Never auto-close or delete its branch; an explicit gc/manual decision
      // can still handle it later.  This also keeps startup GC from blocking
      // the event loop on hundreds of dead remote-branch deletes.
      if (t.status === "succeeded" && t.prUrl) continue;
      const repo = repoByAlias(cfg, t.repo);
      if (!repo) continue;
      const dir = resolve(cfg.stateDir, "worktrees", t.id);
      if (existsSync(dir)) {
        if (!dry) removeWorktree(repo.path, dir);
        out.worktrees += 1;
      }
      if (t.branch && t.branch !== "main") {
        const exists = sh(["git", "-C", repo.path, "rev-parse", "--verify", t.branch]).code === 0;
        if (exists) {
          if (!dry) deleteBranch(repo.path, t.branch);
          out.localBranches += 1;
          // Only ask the remote to delete a branch that still exists locally;
          // otherwise every already-cleaned task costs a network round trip.
          if (repo.remote) {
            if (!dry) sh(["git", "-C", repo.path, "push", "origin", "--delete", t.branch], undefined, { timeoutMs: 15_000 });
            out.remoteBranches += 1;
          }
        }
      }
      if (t.prUrl) {
        const n = prNumberFromIssueUrl(t.prUrl);
        if (n) {
          if (!dry) sh(["gh", "pr", "close", String(n)], undefined, { timeoutMs: 15_000 });
          out.prs += 1;
        }
      }
    }
    if (!dry && cfg.repos[0]) sh(["git", "-C", cfg.repos[0].path, "worktree", "prune"]);
    return out;
  }

  /**
   * `/pisa reconcile [任务号] [--fix]`：任务记录与实际资源逐项比对并列出差异。
   * 只清理已结束任务的残留和没有任务记录的资源；运行中、成功待合并的一律保留。
   */
  private async handleReconcile(msg: IncomingMessage, body: string): Promise<void> {
    const { cfg, store } = this.deps;
    const fix = /--fix/.test(body);
    const scope = body.replace(/--fix/g, "").trim().split(/\s+/).filter(Boolean)[0] ?? null;
    const worktreeRoot = resolve(cfg.stateDir, "worktrees");
    const { repos, worktrees } = this.reconcileRealities(worktreeRoot);
    const tasks = store.allTasks();
    const findings = planReconcile({ tasks, repos, worktrees, worktreeRoot, scope });

    const outcomes = fix
      ? applyReconcile(findings, { runner: this.deps.ghRunner ?? defaultRunner, worktreeRoot })
      : null;

    const report = {
      scope,
      scopeRecorded: scope ? tasks.some((t) => t.id === scope) : false,
      findings,
      outcomes,
      tasks: tasks.length,
      repos: repos.length,
    };
    await this.reply(msg.chatId, formatReconcile(report, cfg.trigger));
  }

  /** `/pisa retry <任务号>`：把重试耗尽的交付动作放回队列并立即补做一次 */
  private async handleRetry(msg: IncomingMessage, body: string): Promise<void> {
    const { store, cfg } = this.deps;
    const id = body.trim().split(/\s+/).filter(Boolean)[0];
    if (!id) {
      await this.reply(msg.chatId, `用法：${cfg.trigger} retry <任务号>`);
      return;
    }
    if (!store.get(id)) {
      await this.reply(msg.chatId, `找不到任务 ${id}`);
      return;
    }
    const revived = store.reviveEffects(id, this.now());
    if (revived === 0) {
      await this.reply(msg.chatId, `任务 ${id} 没有待重试的交付动作。`);
      return;
    }
    this.deliveryWarned.delete(id);
    store.setDeliveryError(id, null);
    await this.effects.flush();
    // 结果以库为准：终止的消息由 onTerminal 写回，未到期的仍是重试中
    const after = store.get(id);
    const message = after?.deliveryError ?? (store.unfinishedEffects(id) > 0 ? "交付重试中，等待下次重试" : null);
    store.setDeliveryError(id, message);
    await this.reply(
      msg.chatId,
      message ? `⏳ ${id} 交付未完成：${message}` : `✅ ${id} 交付已补做`,
    );
  }

  /** 实际状态探测：只读分支、工作副本、PR，不做任何修改 */
  private reconcileRealities(worktreeRoot: string): { repos: RepoReality[]; worktrees: WorktreeReality[] } {
    const { cfg } = this.deps;
    const runner = this.deps.ghRunner ?? defaultRunner;
    const repos: RepoReality[] = [];
    const worktrees: WorktreeReality[] = [];
    const registered = new Set<string>();
    const root = realPath(worktreeRoot);

    for (const repo of cfg.repos) {
      const slug = githubRepoSlug(repo.remote ?? remoteUrl(repo.path));
      for (const w of listWorktrees(repo.path)) {
        const path = resolve(w.path);
        if (!realPath(path).startsWith(`${root}${sep}`)) continue;
        registered.add(realPath(path));
        worktrees.push({ path, repo: repo.alias, repoPath: repo.path, branch: w.branch, present: existsSync(path) });
      }
      repos.push({
        alias: repo.alias,
        repoPath: repo.path,
        slug,
        baseBranch: repo.baseBranch ?? "main",
        localBranches: localBranches(repo.path),
        remoteBranches: remoteBranches(repo.path),
        openPrs: slug ? listOpenPrs(runner, slug) : null,
      });
    }

    // 工作副本根目录下 git 没登记的目录：手工删过、prune 过之后留下的空壳
    if (existsSync(worktreeRoot)) {
      for (const entry of readdirSync(worktreeRoot, { withFileTypes: true })) {
        const path = resolve(worktreeRoot, entry.name);
        if (!entry.isDirectory() || registered.has(realPath(path))) continue;
        worktrees.push({ path, repo: null, repoPath: null, branch: null });
      }
    }
    return { repos, worktrees };
  }

  private checkAccess(msg: IncomingMessage, repo: RepoConfig | undefined): string | null {
    const { cfg } = this.deps;
    if (!cfg.whitelist.users.includes(msg.userId)) return "无权限：该用户不在白名单。";
    if (!repo) return `仓库未配置：${msg.repo ?? "(默认)"}`;
    if (!cfg.whitelist.repos.includes(repo.alias)) return `无权限：仓库 ${repo.alias} 不在白名单。`;
    if (!isGitRepo(repo.path)) return `仓库路径不是 git 仓库：${repo.path}`;
    return null;
  }

  /** 自举：把已完成任务的分支验证后合入主干 */
  private async handleMerge(msg: IncomingMessage, body: string): Promise<void> {
    const { cfg, store, channel } = this.deps;
    const force = /(^|\s)--force\s*$/.test(body);
    const id = body.replace(/(^|\s)--force\s*$/, "").trim();
    const task = id ? store.get(id) : null;
    if (!task) {
      await this.reply(msg.chatId, `找不到任务 ${id || ""}`);
      return;
    }
    if (!msg.admin && task.requester !== msg.userId) {
      await this.reply(msg.chatId, "只有原请求者可以合并。");
      return;
    }
    // 合并会重启服务；有任务在跑时先拒绝，避免把 worker 打断成 paused
    if (!force && this.active.size > 0) {
      await this.reply(
        msg.chatId,
        `还有 ${this.active.size} 个任务在执行，合并会重启服务并打断它们。等结束后再合并，或加 --force。`,
      );
      return;
    }
    if (task.status !== "succeeded" || !task.branch) {
      await this.reply(msg.chatId, `任务 ${task.id} 没有可合并的分支（${task.status}）。`);
      return;
    }
    const repo = repoByAlias(cfg, task.repo);
    if (!repo) {
      await this.reply(msg.chatId, `仓库未配置：${task.repo}`);
      return;
    }

    const verifyBranch = `verify/${task.id}`;
    const verifyDir = resolve(cfg.stateDir, "verify", task.id);
    const base = repo.baseBranch ?? "main";
    const wt = createWorktree(repo.path, verifyDir, verifyBranch, task.branch);
    if (wt.code !== 0) {
      await this.reply(msg.chatId, `验证副本创建失败：${wt.err.slice(0, 300)}`);
      return;
    }

    try {
      // 主干在任务执行期间可能已前进；先 rebase 到最新主干，否则 --ff-only 必然失败
      // CI 上没有全局 git 身份，rebase 必须显式带上提交者
      const rebase = sh([
        "git",
        "-C",
        verifyDir,
        "-c",
        `user.name=${this.deps.cfg.delivery.commitName}`,
        "-c",
        `user.email=${this.deps.cfg.delivery.commitEmail}`,
        "rebase",
        base,
      ]);
      if (rebase.code !== 0) {
        sh(["git", "-C", verifyDir, "rebase", "--abort"]);
        await this.reply(
          msg.chatId,
          `未合并 · ${task.id}\n分支与 ${base} 冲突，需要在最新主干重做：\n${(rebase.err || rebase.out).slice(0, 500)}`,
        );
        return;
      }

      let ok = true;
      let detail = "没有测试目录，跳过测试";
      const hasTests = existsSync(join(verifyDir, "tests")) || existsSync(join(verifyDir, "test"));
      if (hasTests) {
        // 验证副本里是 agent 写的代码：只给它 worker 白名单里的变量，并设上限，
        // 否则一条 sleep/while(true) 就能把合并闸门永久挂住
        const verifyTimeoutSec = Math.max(1, cfg.worker.verifyTimeoutSec ?? DEFAULT_VERIFY_TIMEOUT_SEC);
        const test = sh(["bun", "test"], verifyDir, {
          env: workerEnv(cfg.worker.envAllow ?? DEFAULT_ENV_ALLOW, process.env),
          timeoutMs: verifyTimeoutSec * 1000,
        });
        if (test.timedOut) {
          await this.reply(
            msg.chatId,
            `未合并 · ${task.id}\n验证超时（${verifyTimeoutSec}s），进程已杀掉，${base} 未改动`,
          );
          return;
        }
        ok = test.code === 0;
        detail = ok ? "测试通过" : `测试失败：\n${redact((test.err || test.out).slice(-600))}`;
      }
      if (!ok) {
        await this.reply(msg.chatId, `未合并 · ${task.id}\n${detail}`);
        return;
      }

      if (currentBranch(repo.path) !== base) {
        await this.reply(msg.chatId, `主工作区当前不在 ${base}，请先切回再合并。`);
        return;
      }
      const before = sh(["git", "-C", repo.path, "rev-parse", base]).out;
      // rebase 后 verify 分支已包含最新主干，可以安全快进
      const merge = sh(["git", "-C", repo.path, "merge", "--ff-only", verifyBranch]);
      if (merge.code !== 0) {
        await this.reply(msg.chatId, `合并失败：${(merge.err || merge.out).slice(0, 600)}`);
        return;
      }
      const after = sh(["git", "-C", repo.path, "rev-parse", base]).out;
      store.effect(task.id, "merge", base, JSON.stringify({ base, from: before, to: after }));

      // 本地合并必须回到远端，否则 GitHub 上看不到任何进展
      if (repo.remote) {
        const push = sh(["git", "-C", repo.path, "push", "origin", base]);
        if (push.code !== 0) {
          await this.reply(msg.chatId, `已本地合并，但推送 ${base} 失败：${(push.err || push.out).slice(0, 400)}`);
        }
      }

      // PR 不再承担合并入口：代码已在主干，关闭对应 PR 并说明
      if (task.prUrl) {
        const pr = prNumberFromIssueUrl(task.prUrl);
        if (pr) {
          sh(
            ["gh", "pr", "close", String(pr), "--comment", `已合并到 ${base}（pisa 本地 rebase 合并，分支保留备查）`],
            repo.path,
          );
        }
      }

      await this.reply(msg.chatId, `已合并 · ${task.id}\n${detail}\n分支 ${task.branch} → ${base}（分支与工作副本已清理）`);
      this.cleanupMerged(repo, task);
    } finally {
      removeWorktree(repo.path, verifyDir);
      deleteBranch(repo.path, verifyBranch);
    }

    // 自举：由看护进程拉起新代码
    if (process.env.PISA_SUPERVISED === "1") {
      setTimeout(() => process.exit(1), 800);
    } else {
      await this.reply(msg.chatId, "当前不是看护模式，改动在重启后生效。");
    }
  }

  /** 探测点：预览与执行都只读这些状态 */
  private rewindProbes(runner: Runner): RewindProbes {
    return {
      branchExists: (repoPath, branch) =>
        sh(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0,
      worktreeExists: (path) => existsSync(path),
      prState: (repo, n) => prStatus(runner, repo, n),
    };
  }

  /** 撤销预览：只读判定，IM 与 Web 共用 */
  rewindPreview(id: string): RewindPreviewResult {
    const { cfg, store } = this.deps;
    const task = store.get(id);
    if (!task) return { ok: false, error: `找不到任务 ${id}` };
    if (task.status === "rewound") return { ok: false, error: `任务 ${id} 已撤销。` };
    if (task.status === "queued" || task.status === "running" || task.status === "paused") {
      return { ok: false, error: `任务 ${id} 还没结束（${task.status}），先 ${cfg.trigger} cancel ${id}。` };
    }
    const repo = repoByAlias(cfg, task.repo);
    if (!repo) return { ok: false, error: `仓库未配置：${task.repo}` };
    const plan = planRewind(task, store.effectsOf(id), {
      repoPath: repo.path,
      baseBranch: repo.baseBranch ?? "main",
      probes: this.rewindProbes(this.deps.ghRunner ?? defaultRunner),
    });
    return { ok: true, plan };
  }

  /** 执行撤销计划：成功的副作用从账本删掉，全部成功才标记任务已撤销 */
  rewindExecute(plan: RewindPlan): RewindExecution {
    const { cfg, store } = this.deps;
    const id = plan.task.id;
    if (plan.actions.length === 0) {
      const rewound = plan.merge !== "unknown";
      if (rewound) store.transition(id, "rewound");
      return { results: [], rewound };
    }
    const results = applyRewind(plan, {
      taskId: id,
      runner: this.deps.ghRunner ?? defaultRunner,
      commitName: cfg.delivery.commitName,
      commitEmail: cfg.delivery.commitEmail,
    });
    // 成功的副作用已不存在，从账本删掉；失败的保留以便重试
    for (const r of results) {
      if (r.ok && r.effect) store.removeEffect(id, r.effect.kind, r.effect.target);
    }
    const rewound = plan.merge !== "unknown" && results.every((r) => r.ok);
    if (rewound) store.transition(id, "rewound");
    return { results, rewound };
  }

  /**
   * `/pisa rewind <任务号> [--yes]`：先给预览，带 --yes 才执行。
   * 已合并的任务用 revert 提交回退；无法确认 PR 状态时不动分支，避免误删已合并成果。
   */
  private async handleRewind(msg: IncomingMessage, body: string): Promise<void> {
    const { cfg, store } = this.deps;
    const words = body.split(/\s+/).filter(Boolean);
    const yes = words.includes("--yes");
    const id = words.find((w) => !w.startsWith("--")) ?? "";
    if (!id) {
      await this.reply(msg.chatId, `用法：${cfg.trigger} rewind <任务号> [--yes]`);
      return;
    }
    const task = store.get(id);
    if (!task) {
      await this.reply(msg.chatId, `找不到任务 ${id}`);
      return;
    }
    if (!msg.admin && task.requester !== msg.userId) {
      await this.reply(msg.chatId, "只有原请求者可以撤销。");
      return;
    }
    const preview = this.rewindPreview(id);
    if (!preview.ok) {
      await this.reply(msg.chatId, preview.error);
      return;
    }
    const plan = preview.plan;
    if (!yes) {
      await this.reply(msg.chatId, formatRewindPlan(plan, cfg.trigger));
      return;
    }

    if (plan.actions.length === 0) {
      const { rewound } = this.rewindExecute(plan);
      const lines = [rewound ? `已标记撤销 · ${id}` : `未完成撤销 · ${id}`, "没有需要执行的撤销动作。"];
      if (plan.irreversible.length > 0) lines.push("", "不可撤销", ...plan.irreversible.map((s) => `- ${s}`));
      if (plan.notes.length > 0) lines.push("", "保留", ...plan.notes.map((s) => `- ${s}`));
      await this.reply(msg.chatId, lines.join("\n"));
      return;
    }

    const { results } = this.rewindExecute(plan);
    await this.reply(msg.chatId, formatRewindResult(plan, results));
  }

  /** 取消核心：IM 与管理 API 共用，返回回执文本而不直接发送 */
  private async cancelTask(msg: IncomingMessage, id: string): Promise<{ text: string; cancelled?: boolean }> {
    const { store } = this.deps;
    const task = store.get(id);
    if (!task) return { text: `找不到任务 ${id}` };
    if (!msg.admin && task.requester !== msg.userId) return { text: "只有原请求者可以取消。" };
    if (task.status === "queued" || task.status === "paused") {
      this.endDelivery(id);
      store.transition(id, "cancelled", { endedAt: this.now() });
      return { text: `已取消 · ${id}`, cancelled: true };
    }
    if (task.status !== "running") return { text: `任务 ${id} 已结束（${task.status}）` };
    if (!this.active.has(id)) {
      // 进程重启后遗留的 running 行没有执行器，requestCancel 对它无效
      this.endDelivery(id);
      store.transition(id, "cancelled", { endedAt: this.now() });
      return { text: `已取消（无活跃执行器）· ${id}`, cancelled: true };
    }
    store.requestCancel(id);
    return { text: `取消中 · ${id}` };
  }

  private async handleCancel(msg: IncomingMessage, body: string): Promise<void> {
    const { store } = this.deps;
    let id = body.trim();
    if (!id) {
      const mine = store.recentTasks(20).find(
        (t) =>
          t.chatId === msg.chatId && (t.status === "running" || t.status === "queued" || t.status === "paused"),
      );
      if (!mine) {
        await this.reply(msg.chatId, "没有可取消的任务。");
        return;
      }
      id = mine.id;
    }
    const res = await this.cancelTask(msg, id);
    // 已取消是生命周期回执，走 outbox；取消中与拒绝原因仍按普通回执发
    if (res.cancelled) await this.lifecycle(id, msg.chatId, "cancelled", res.text);
    else await this.reply(msg.chatId, res.text);
  }

  /** 恢复核心：IM 与管理 API 共用；notify=false 时不向真实通道回执 */
  private async resumeTask(
    msg: IncomingMessage,
    id: string,
    notify = true,
  ): Promise<{ text: string; taskId?: string; replied: boolean }> {
    const { cfg, store } = this.deps;
    const fail = async (text: string) => {
      if (notify) await this.reply(msg.chatId, text);
      return { text, replied: notify };
    };
    const task = id ? store.get(id) : null;
    if (!task) return fail(`找不到任务 ${id || ""}`);
    if (!msg.admin && task.requester !== msg.userId) return fail("只有原请求者可以恢复。");
    if (task.status !== "paused") {
      return fail(`任务 ${id} 不是中断状态（${task.status}），只有中断的任务可以恢复。`);
    }

    // 策略不追溯已建任务，但恢复是一次新的放行：原发起人、原来源按当前规则重校验
    const admission = decide(this.policy, {
      source: task.channel,
      actor: task.mandate?.actor ?? task.requester,
      mentioned: task.mandate?.mentioned ?? true,
    });
    if (!admission.admitted) {
      return fail(
        `拒绝恢复 · ${id}\n原因：${admission.mandate.reason}\n准入策略 ${task.policyVersion ?? "未记录"} → 当前 ${admission.policyVersion}，恢复前重校验未通过。`,
      );
    }
    const denied = this.checkAccess({ ...msg, userId: task.requester, repo: task.repo }, repoByAlias(cfg, task.repo));
    if (denied) return fail(`拒绝恢复 · ${id}\n原因：${denied}`);
    if (!existsSync(resolve(cfg.stateDir, "worktrees", id))) {
      return fail(`任务 ${id} 的工作副本已不存在，无法恢复。`);
    }
    // 恢复是人类追问：普通槽位已满时仍可进入保留槽位
    const slots = this.slots();
    if (!canLaunch(slots, "human")) {
      return fail(`当前槽位已满（${slots.used}/${slots.capacity}），稍后再恢复 ${id}。`);
    }

    const startedAt = this.now();
    const running: Task = { ...task, status: "running", startedAt, priority: "human" };
    if (!store.transition(id, "running", { startedAt, error: null, priority: "human" })) {
      return fail(`恢复失败 · ${id}`);
    }
    const text = `恢复执行 · ${id}\n分支 ${task.branch ?? `pisa/${id}`}`;
    // 先回执再启动：与旧实现保持同一顺序，避免测试在 launch 后抢跑
    if (notify) await this.reply(msg.chatId, text, id);
    this.launch(running);
    return { text, taskId: id, replied: notify };
  }

  private async handleResume(msg: IncomingMessage, body: string): Promise<void> {
    const res = await this.resumeTask(msg, body.trim(), true);
    if (!res.replied) await this.reply(msg.chatId, res.text, res.taskId);
  }

  /** 取一个排队任务执行；返回是否真的执行了 */
  async drainOnce(): Promise<boolean> {
    if (this.stopping) return false;
    let started = false;
    while (true) {
      await this.fill();
      if (this.active.size === 0) break;
      started = true;
      await Promise.all([...this.active.values()].map((r) => r.done));
      if (!this.deps.store.nextQueued()) break;
    }
    return started;
  }

  /**
   * 恢复任务时进度文件已转发到的位置：停在最后一个换行之后。
   * 上一轮写了一半的行留给下一轮补全后整行解析，避免半行被当成完整行丢弃。
   */
  private progressSeen(id: string): number {
    let buf = "";
    try {
      buf = readFileSync(this.progressFile(id), "utf8");
    } catch {
      return 0;
    }
    return buf.lastIndexOf("\n") + 1;
  }

  /** 进度文件路径：轮询、续跑跳过与收尾补读共用一处 */
  private progressFile(id: string): string {
    return join(resolve(this.deps.cfg.stateDir), "progress", `${id}.jsonl`);
  }

  /**
   * 读进度文件 [from, EOF) 的完整行，逐行交给 onLine，返回新的读取位置。
   * 末尾没有换行的半行不消费，等下一轮写完整再解析。
   */
  private readProgress(id: string, from: number, onLine: (o: ProgressLine) => void): number {
    let buf: string;
    try {
      buf = readFileSync(this.progressFile(id), "utf8");
    } catch {
      return from;
    }
    if (buf.length <= from) return from;
    const chunk = buf.slice(from);
    const end = chunk.lastIndexOf("\n");
    if (end < 0) return from;
    for (const line of chunk.slice(0, end).split("\n")) {
      if (!line.trim()) continue;
      try {
        onLine(JSON.parse(line) as ProgressLine);
      } catch {
        // 坏行跳过，不影响后续行
      }
    }
    return from + end + 1;
  }

  /** 单行进度的分流：会话 id 永远落库；其余消息只在给了 push（开启过程消息）时转发 */
  private progressLine(task: Task, o: ProgressLine, push?: (text: string) => void): void {
    if (o.type === "session" && o.sessionId) this.deps.store.setSessionId(task.id, String(o.sessionId));
    if (!push) return;
    // 出站前先脱敏再截断：先截断会把凭据切成半截，任何规则都认不出来
    if (o.type === "blocked") push(`⛔ 拦下一条命令：${redact(String(o.detail ?? "")).slice(0, 120)}`);
    if (o.type !== "tool") return;
    const tool = String(o.tool ?? "");
    const detail = redact(String(o.detail ?? "")).slice(0, 120);
    if (tool === "bash") push(`🛠 ${detail}`);
    else if (/edit|write|patch|create/i.test(tool)) push(`✏️ ${tool}${detail ? " " + detail : ""}`);
  }

  /**
   * 轮询 pi 扩展写出的进度文件。会话 id 是崩溃恢复的前提，与过程消息开关无关，始终落库；
   * 工具调用与拦截提示只在 forward（progressOn）时节流转发。start 为已读到的位置。
   */
  private watchProgress(task: Task, start: number, forward: boolean): () => void {
    let size = start;
    let lastSentAt = 0;
    let lastMsg = "";

    const push = forward
      ? (text: string) => {
          const now = Date.now();
          if (text === lastMsg || now - lastSentAt < 6000) return;
          lastMsg = text;
          lastSentAt = now;
          void this.reply(task.chatId, text, task.id);
        }
      : undefined;

    const timer = setInterval(() => {
      size = this.readProgress(task.id, size, (o) => this.progressLine(task, o, push));
    }, this.intervals.progressMs);

    return () => clearInterval(timer);
  }

  /** 收尾补读：Worker 最后一行可能赶在最后一次轮询之后，只能补会话 id，不补转发 */
  private captureSession(task: Task): void {
    this.readProgress(task.id, 0, (o) => this.progressLine(task, o));
  }

  /** 回帖到来源 PR / Issue：入队执行，失败留在队列重试，不改任务状态 */
  private async replyToSource(task: Task, summary: string, log: TaskLogger): Promise<void> {
    const gh = this.deps.cfg.github;
    // 多仓库：任务记住评论所在仓库；旧任务与 IM 触发的回帖退回配置里的单仓库
    const repo = task.replyRepo ?? githubRepos(gh)[0]?.repo;
    if (!gh?.enabled || !repo) return;
    const body = formatReply(summary, task.mode === "review" ? "评审完成" : "任务完成");
    if (task.replyPr) await this.postReply(repo, task.replyPr, "pr", task, body, log);
    if (task.replyIssue) await this.postReply(repo, task.replyIssue, "issue", task, body, log);
  }

  /** 入队并尝试回帖一次：失败只记日志，effect 会按退避继续重试 */
  private async postReply(
    repo: string,
    n: number,
    purpose: "pr" | "issue",
    task: Task,
    body: string,
    log: TaskLogger,
  ): Promise<void> {
    const kind = purpose === "pr" ? "PR" : "Issue";
    let detail: string;
    try {
      const value = await this.effects.exec("comment", `${purpose}:${repo}#${n}:${task.id}`, task.id, {
        taskId: task.id,
        repo,
        number: n,
        purpose,
        body,
      });
      detail = value === "skipped" ? "已存在同标记回帖，跳过" : "已回帖";
    } catch (err) {
      detail = `回帖失败（已入队重试）：${(err as Error).message.slice(0, 500)}`;
    }
    log.write(`reply-${purpose}`, `${kind} #${n} ${detail}`);
  }

  /**
   * 任务终止：未完成的交付动作不再重试，避免对着已删除的工作副本重试。
   * 生命周期回执不依赖工作副本，由 outbox 保留补发。
   */
  private endDelivery(taskId: string): void {
    this.effects.cancelTask(taskId);
  }

  /**
   * 终态收尾的唯一路径：回收工作副本与自建分支、同步账本、落任务状态、发一条生命周期回执。
   * 任何新的终态（交付回帖超时等）都走这里，避免少写一步留下孤儿 worktree/分支或未清 effect。
   */
  private async settle(task: Task, opts: SettleOptions): Promise<void> {
    const { cfg, store } = this.deps;
    const repo = repoByAlias(cfg, task.repo);
    const workdir = opts.workdir ?? resolve(cfg.stateDir, "worktrees", task.id);
    if (!opts.keepWorktree) {
      if (task.mode === "review") {
        // 评审任务的工作目录是临时目录，不在 git 账本里
        rmSync(workdir, { recursive: true, force: true });
      } else if (repo) {
        removeWorktree(repo.path, workdir);
        store.removeEffect(task.id, "worktree", workdir);
      }
    }
    if (opts.status !== "succeeded" && !opts.keepWorktree) {
      // 只删任务自建的分支；续跑复用父任务分支时它是共享资产，删掉会毁掉上一轮成果与原 PR
      const branch = task.branch ?? `pisa/${task.id}`;
      if (repo && branch === `pisa/${task.id}`) {
        deleteBranch(repo.path, branch);
        store.removeEffect(task.id, "branch", branch);
      }
      this.endDelivery(task.id);
    }

    const patch: Partial<Omit<Task, "id" | "status">> = { endedAt: this.now() };
    if (opts.status === "failed") patch.error = opts.error ?? "未知错误";
    if (opts.status === "succeeded") {
      patch.summary = opts.summary ?? "";
      if (opts.delivery) Object.assign(patch, opts.delivery);
    }
    store.transition(task.id, opts.status, patch);

    const milestone: Milestone =
      opts.status === "succeeded" ? "done" : opts.status === "failed" ? "failed" : "cancelled";
    await this.lifecycle(task.id, task.chatId, milestone, opts.receipt ?? this.receiptOf(task, opts));
  }

  /** 缺省回执：成功带摘要，失败带原因，取消只报任务号 */
  private receiptOf(task: Task, opts: SettleOptions): string {
    if (opts.status === "succeeded") {
      const what = task.mode === "review" ? "评审完成" : "完成";
      return `✅ ${task.id} ${what}\n\n${(opts.summary ?? "").slice(0, 1200)}`;
    }
    if (opts.status === "failed") return `失败 · ${task.id}\n${(opts.error ?? "未知错误").slice(0, 800)}`;
    return `已取消 · ${task.id}`;
  }

  /**
   * 评审任务：在空的临时目录里执行，只靠提示词里的 diff 评审。
   * 不建 worktree / 分支，不交付；成功后才把摘要回帖到 PR。
   */
  private async runReviewTask(task: Task): Promise<void> {
    const { cfg, store, worker } = this.deps;
    const workdir = mkdtempSync(join(tmpdir(), "pisa-review-"));
    const log = new TaskLogger(cfg.stateDir, task.id);
    const target = `${task.replyRepo ?? ""}#${task.replyPr ?? ""}`;
    log.write("start", `review ${target}`);

    await this.reply(task.chatId, `开始评审 · ${task.id}\nPR ${target}`, task.id);

    let result: WorkerResult;
    try {
      result = await worker.run(task, workdir, (line) => log.write("worker", line), () =>
        store.isCancelRequested(task.id),
      );
    } catch (err) {
      result = { ok: false, summary: "", error: (err as Error).message, exitCode: -1 };
    }

    // 关停中：不写终态、不清理临时目录，任务留在 running 等下次启动分流
    if (this.stopping) {
      log.write("stopping", "进程关停，任务保持 running");
      return;
    }

    if (store.isCancelRequested(task.id) || result.error === "任务已取消") {
      await this.settle(task, { status: "cancelled", workdir });
      return;
    }

    if (!result.ok) {
      log.write("failed", result.error ?? "");
      await this.settle(task, { status: "failed", error: result.error ?? "未知错误", workdir });
      return;
    }

    log.write("done", "review");
    await this.replyToSource(task, result.summary, log);
    await this.settle(task, { status: "succeeded", summary: result.summary, workdir });
  }

  private async runTask(task: Task): Promise<void> {
    if (task.mode === "review") {
      await this.runReviewTask(task);
      return;
    }
    const { cfg, store, channel, worker, deliverer } = this.deps;
    const branch = task.branch ?? `pisa/${task.id}`;
    const repo = repoByAlias(cfg, task.repo);
    if (!repo) {
      await this.settle(task, { status: "failed", error: `仓库未配置：${task.repo}` });
      return;
    }

    // 占位已在 fill() 完成；这里只做执行
    // 必须是绝对路径：omp 的 --cwd 按相对路径解析会二次拼接
    const workdir = resolve(cfg.stateDir, "worktrees", task.id);
    const log = new TaskLogger(cfg.stateDir, task.id);
    // 恢复中断任务：工作副本已存在，直接在其上继续，不重建也不重置分支
    const resuming = existsSync(workdir);
    log.write("start", `${repo.alias} ${branch}`);

    if (resuming) {
      log.write("resume", "复用已有工作副本");
    } else {
      const wt = createWorktree(repo.path, workdir, branch, task.baseRef ?? repo.baseBranch ?? "HEAD");
      if (wt.code !== 0) {
        // 分支被占：git 拒绝把同一分支挂到两个工作副本；绝不另建同名分支顶替
        const occupied = /already checked out|already used by worktree/i.test(wt.err);
        const reason = occupied ? `分支 ${branch} 已被其它工作副本占用` : `创建工作副本失败（分支 ${branch}）`;
        const error = `${reason}：${wt.err || wt.out}`;
        log.write("worktree", error);
        await this.settle(task, { status: "failed", error });
        return;
      }
    }

    // 账本：工作副本与分支已落地；共享分支标明，撤销时不删
    store.effect(task.id, "worktree", workdir);
    store.effect(task.id, "branch", branch, branch === `pisa/${task.id}` ? null : "shared");

    // 能力清单：开工前解析并落库；guard、提示词与任务记录共用这一份快照
    task.capabilities = resolveCapabilities(cfg.worker, workdir, task.repo);
    store.setCapabilities(task.id, task.capabilities);

    await this.reply(task.chatId, `开始执行 · ${task.id}\n分支 ${branch}`, task.id);

    // 会话 id 与过程消息开关解耦：轮询始终跑，转发由 watchProgress 内部按 progressOn 决定
    const stopWatch = this.watchProgress(task, resuming ? this.progressSeen(task.id) : 0, this.progressOn);
    let result: WorkerResult;
    try {
      result = await worker.run(
        task,
        workdir,
        (line) => log.write("worker", line),
        () => store.isCancelRequested(task.id),
        resuming,
      );
    } catch (err) {
      result = { ok: false, summary: "", error: (err as Error).message, exitCode: -1 };
    } finally {
      stopWatch();
      this.captureSession(task);
    }

    // 越界调用无论成败都写进任务记录；进度文件是累计的，store 里整体替换
    if (result.violations?.length) store.recordViolations(task.id, result.violations);

    // 关停中：不写终态、不删工作副本与分支，任务留在 running 等下次启动分流为 paused
    if (this.stopping) {
      log.write("stopping", "进程关停，任务保持 running");
      return;
    }

    // 回队列意图只在「确实被取消」时兑现；任务如果先成功/失败，按正常结果收尾
    const requeueRequested = store.isRequeueRequested(task.id);
    if (store.isCancelRequested(task.id) || result.error === "任务已取消") {
      if (requeueRequested) {
        // 保留工作副本、分支、会话与上下文：只把任务放回队列，供下次领取继续
        if (store.requeue(task.id)) {
          log.write("requeue", "按用户要求回到队列，保留工作副本与分支");
          await this.lifecycle(task.id, task.chatId, "accepted", `已停止并放回队列 · ${task.id}`);
          return;
        }
      }
      await this.settle(task, { status: "cancelled" });
      return;
    }

    if (!result.ok) {
      log.write("failed", result.error ?? "");
      await this.settle(task, { status: "failed", error: result.error ?? "未知错误" });
      return;
    }

    let delivery;
    try {
      delivery = await deliverer.deliver({ ...task, branch }, workdir, repo, this.effects, {
        // 交付阶段也要看取消标志：用户点取消后不许再 push / 建 PR
        isCancelled: () => store.isCancelRequested(task.id),
      });
    } catch (err) {
      log.write("deliver", (err as Error).message);
      await this.settle(task, { status: "failed", error: (err as Error).message });
      return;
    }

    // 交付途中取消：已发生的动作收不回来，没发生的不再做；按取消收尾
    if (delivery.cancelled) {
      log.write("cancelled", "交付阶段发现取消，停止外推");
      await this.settle(task, { status: "cancelled" });
      return;
    }

    // 账本：推送与 PR 由 outbox 在动作成功后记（含重启后的重放）；
    // 无改动时按分支认领到的 PR 不经过 effect，这里补记
    if (!task.prUrl) this.bookPr(task.id, repo.alias, delivery.prUrl ?? null);

    log.write("done", `files=${delivery.files.length} pushed=${delivery.pushed}${delivery.deliveryError ? ` deliveryError=${delivery.deliveryError}` : ""}`);
    await this.replyToSource(task, result.summary, log);

    const fresh = store.get(task.id);
    const lines = [`✅ ${task.id} 完成`, result.summary.slice(0, 1200)];
    if (delivery.files.length) lines.push(`改动 ${delivery.files.length} 个文件：${delivery.files.slice(0, 8).join(", ")}`);
    else lines.push("没有代码改动。");
    if (delivery.blocked.length) lines.push(`⚠️ 未提交的敏感路径：${delivery.blocked.slice(0, 8).join(", ")}`);
    if (result.violations?.length) lines.push(`⛔ 能力越界 ${result.violations.length} 次（已写进任务记录）`);
    if (delivery.deliveryError) lines.push(`⚠️ ${delivery.deliveryError}（${cfg.trigger} retry ${task.id} 立即重试）`);
    if (delivery.branch) lines.push(`分支：${delivery.branch}`);
    if (delivery.prUrl) lines.push(`链接：${delivery.prUrl}`);
    if (fresh?.sessionId) lines.push(`会话：${fresh.sessionId.slice(0, 8)}`);
    await this.settle(task, {
      status: "succeeded",
      summary: result.summary,
      delivery: {
        branch: delivery.branch ?? branch,
        prUrl: delivery.prUrl ?? null,
        deliveryError: delivery.deliveryError ?? null,
      },
      receipt: lines.join("\n\n"),
    });
  }
}
