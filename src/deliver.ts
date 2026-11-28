import { DEFAULT_DELIVERY_TIMEOUT_SEC, type Config, type RepoConfig } from "./config";
import type { DeliveryResult, Task } from "./types";
import { EffectTerminalError, type EffectHandler, type EffectQueue } from "./effects";
import {
  changedFiles,
  commitAll,
  compareUrl,
  createPr,
  findPr,
  hasGh,
  pushedBranch,
  pushBranch,
  remoteUrl,
  type ExecResult,
} from "./git";

/** 交付阶段注册进 outbox 的外部动作 */
export interface DeliveryHandlers {
  push: EffectHandler<"push">;
  pr: EffectHandler<"pr">;
}

export interface Deliverer {
  deliver(
    task: Task,
    workdir: string,
    repo: RepoConfig,
    effects: EffectQueue,
    opts?: DeliverOptions,
  ): Promise<DeliveryResult>;
  /** 推送与建 PR 的 outbox handler：先落库再由 EffectQueue 执行，失败退避重试 */
  effectHandlers(): DeliveryHandlers;
}

/** 交付阶段的实时上下文：取消意图只看调用方传进来的查询 */
export interface DeliverOptions {
  /** 每个外部动作之前都会问一次；为真则不再往外推 */
  isCancelled?: () => boolean;
}

/** 审核与交付：PR 正文带上任务号与需求；Issue 来源追加 Closes 关联 */
export function prBody(task: Pick<Task, "id" | "prompt" | "replyIssue">): string {
  const lines = [`任务号：${task.id}`, task.prompt.trim(), "---", "由 pisa 自动创建。"];
  if (task.replyIssue) lines.push(`Closes #${task.replyIssue}`);
  return lines.filter((line) => line !== "").join("\n\n");
}

/** 推送未落地、已留在 outbox 等重试 */
const PUSH_PENDING = "推送未完成，已入队重试";
/** 建 PR 未落地、已留在 outbox 等重试 */
const PR_PENDING = "PR 未创建，已入队重试";

const TIMED_OUT = Symbol("timed-out");

/** 交付调用超过预算就放手：动作留在 outbox 重试，槽位不能一直被占着 */
async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  const { promise: timeout, resolve } = Promise.withResolvers<typeof TIMED_OUT>();
  const timer = setTimeout(resolve, timeoutMs, TIMED_OUT);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 推送动作：真实实现同步返回，测试可以注入永不返回或首轮抛错的实现 */
export type PushAction = (workdir: string, branch: string, timeoutMs?: number) => ExecResult | Promise<ExecResult>;

/** gh 能力的注入点：测试用假实现验证「更新既有 PR 时不新建 PR」「按分支认领已有 PR」 */
export interface DelivererDeps {
  createPr?: typeof createPr;
  findPr?: typeof findPr;
  hasGh?: () => boolean;
  /** 推送实现；测试注入永不返回或首轮抛错的 handler */
  push?: PushAction;
}

export class GitDeliverer implements Deliverer {
  constructor(
    private cfg: Config,
    private deps: DelivererDeps = {},
  ) {}

  /** 单个交付调用的超时：网络半挂时 sh 到点 SIGKILL，JS 侧的等待同样有上限 */
  private timeoutMs(): number {
    return Math.max(1, this.cfg.delivery.timeoutSec ?? DEFAULT_DELIVERY_TIMEOUT_SEC) * 1000;
  }

  effectHandlers(): DeliveryHandlers {
    const timeoutMs = this.timeoutMs();
    const push = this.deps.push ?? pushBranch;
    return {
      push: async (p) => {
        const res = await push(p.repoPath, p.branch, timeoutMs);
        if (res.code !== 0) throw new Error(`推送失败: ${res.err || res.out}`);
        return null;
      },
      // 先认领同 head 的开放 PR：上次建好却没标记完成时，重试拿到同一个 PR 而不是再建一个
      pr: async (p) => {
        const claimed = this.claimPr(p.repoPath, p.branch);
        if (claimed) return { url: claimed };
        const pr = (this.deps.createPr ?? createPr)(
          p.repoPath,
          { title: p.title, body: p.body, base: p.base, head: p.branch },
          timeoutMs,
        );
        if (pr.code !== 0) throw new Error(`创建 PR 失败: ${pr.err || pr.out}`);
        return { url: pr.out.split("\n").pop()?.trim() || null };
      },
    };
  }

  async deliver(
    task: Task,
    workdir: string,
    repo: RepoConfig,
    effects: EffectQueue,
    opts: DeliverOptions = {},
  ): Promise<DeliveryResult> {
    const cancelled = () => opts.isCancelled?.() === true;
    // 取消即否决：进了交付阶段也不提交、不推送
    if (cancelled()) return { files: [], blocked: [], pushed: false, cancelled: true };

    const changes = changedFiles(workdir);
    const base = repo.baseBranch ?? "main";
    const branch = task.branch ?? `pisa/${task.id}`;
    const remote = repo.remote ?? remoteUrl(workdir);
    // 建/查 PR 的前提：配置开启、远端是 GitHub、本机有 gh
    const prReady = this.cfg.delivery.pr && remote.includes("github.com") && (this.deps.hasGh ?? hasGh)();

    const timeoutMs = this.timeoutMs();
    const title = `pisa: ${task.prompt.split("\n")[0]?.slice(0, 60) ?? task.id}`;
    // 有改动才 add + commit；commitAll 会先把敏感路径剔出索引，全被拦下时不产生空提交
    const commit =
      changes.length === 0
        ? null
        : commitAll(workdir, `${title}\n\n任务: ${task.id}`, this.cfg.delivery.commitName, this.cfg.delivery.commitEmail, timeoutMs);
    if (commit && commit.code !== 0) throw new Error(`提交失败: ${commit.err || commit.out}`);
    const { files, blocked } = commit ?? { files: [], blocked: [] };

    // 提交期间取消：本地提交随工作副本一起丢弃，不去认领 PR
    if (cancelled()) return { files, blocked, pushed: false, cancelled: true };

    // 没有可交付的改动：续跑既有 PR 时也要保住绑定；上次建好 PR 却没记账时按分支认领
    if (files.length === 0) {
      const claimed = !task.prUrl && prReady && pushedBranch(workdir, branch) ? this.claimPr(repo.path, branch) : undefined;
      return { files: [], blocked, pushed: false, prUrl: task.prUrl ?? claimed };
    }

    let pushed = false;
    let deliveryError: string | undefined;
    if (this.cfg.delivery.push && remote) {
      const exec = effects.exec("push", `${task.id}:${branch}`, task.id, { taskId: task.id, repoPath: repo.path, branch });
      // 超时后动作仍可能在后台完成或失败；挂一个空的 catch，避免未处理的拒绝
      exec.catch(() => {});
      try {
        pushed = (await within(exec, timeoutMs)) !== TIMED_OUT;
        if (!pushed) deliveryError = PUSH_PENDING;
      } catch (err) {
        // 首轮失败不判任务失败：行已入队，退避重试；任务照常成功但标注交付未完成
        deliveryError = err instanceof EffectTerminalError ? `推送失败，已停止重试：${err.message}` : PUSH_PENDING;
      }
    }

    // 推送没落地就不建 PR、也不给分支链接：链接必须指向真的存在的东西
    if (deliveryError) return { branch, files, pushed, blocked, deliveryError };

    // 推送等待期间用户取消：已发生的推送收不回来，但不再建 PR
    if (cancelled()) return { branch, files, pushed, blocked, cancelled: true };

    // 已有 PR：分支推送即更新 PR，不再新建；远端同 head 的 PR 说明上次建好没记账，认领它
    const existing = task.prUrl ?? (prReady && pushed ? this.claimPr(repo.path, branch) : undefined);
    if (existing) return { branch, prUrl: existing, files, pushed, blocked };

    let prUrl: string | undefined;
    if (prReady && pushed) {
      const exec = effects.exec("pr", `${task.id}:${branch}`, task.id, {
        taskId: task.id,
        repoPath: repo.path,
        branch,
        base,
        title,
        body: prBody(task),
        repo: repo.alias,
      });
      exec.catch(() => {});
      try {
        const res = await within(exec, timeoutMs);
        if (res === TIMED_OUT) deliveryError = PR_PENDING;
        else prUrl = res.url ?? undefined;
      } catch {
        // 建 PR 失败留在队列里退避重试；本轮退回 compare 链接，不改任务终态
        deliveryError = PR_PENDING;
      }
    }

    if (!prUrl && remote) {
      prUrl = compareUrl(remote, base, branch) ?? undefined;
    }

    return { branch, prUrl, files, pushed, blocked, deliveryError };
  }

  /** 分支上已有的开放 PR；查不到或 gh 失败按没有处理，交给 createPr */
  private claimPr(workdir: string, branch: string): string | undefined {
    const found = (this.deps.findPr ?? findPr)(workdir, branch, this.timeoutMs());
    return found.code === 0 ? found.out.trim() || undefined : undefined;
  }
}
