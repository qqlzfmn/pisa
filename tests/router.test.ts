import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store";
import { Router, formatDuration, type RouterIntervals } from "../src/router";
import { formatStatusBoard } from "../src/status";
import { GitDeliverer, type Deliverer } from "../src/deliver";
import { parseCommand, taskGuard, type Config } from "../src/config";
import type { ChannelAdapter, IncomingMessage, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { sh, changedFiles, createWorktree, pushBranch, type ExecResult } from "../src/git";
import { EffectQueue } from "../src/effects";
import { formatReconcile, planReconcile } from "../src/reconcile";

class FakeChannel implements ChannelAdapter {
  name = "fake";
  sent: Array<{ chatId: string; text: string }> = [];
  async start(): Promise<void> {}
  private seq = 0;
  async send(chatId: string, text: string): Promise<{ messageId: string }> {
    this.sent.push({ chatId, text });
    this.seq += 1;
    return { messageId: String(this.seq) };
  }
  async stop(): Promise<void> {}
}

/** 建仓夹具：模板仓只造一次，每个用例复制一份，省掉 4 次 git 子进程 */
let repoTemplate = "";

beforeAll(() => {
  repoTemplate = mkdtempSync(join(tmpdir(), "pisa-repo-template-"));
  sh(["git", "init", "-q", "-b", "main"], repoTemplate);
  writeFileSync(join(repoTemplate, "README.md"), "hello\n");
  sh(["git", "-C", repoTemplate, "add", "-A"]);
  sh(["git", "-C", repoTemplate, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
});

afterAll(() => rmSync(repoTemplate, { recursive: true, force: true }));

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-repo-"));
  cpSync(repoTemplate, dir, { recursive: true });
  return dir;
}

function makeCfg(repoPath: string, stateDir: string): Config {
  return {
    trigger: "/pisa",
    dmWithoutTrigger: true,
    whitelist: { users: ["u1"], repos: ["demo"] },
    repos: [{ alias: "demo", path: repoPath, baseBranch: "main" }],
    worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
    delivery: { push: false, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
    channels: { cli: true },
    stateDir,
  };
}

function msg(text: string, over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    channel: "fake",
    chatId: "c1",
    userId: "u1",
    text,
    ...over,
  };
}

const okWorker: WorkerRunner = {
  async run(_task, workdir): Promise<WorkerResult> {
    writeFileSync(join(workdir, "out.txt"), "hi\n");
    return { ok: true, summary: "改了 out.txt", exitCode: 0 };
  },
};

describe("parseCommand", () => {
  test("普通任务", () => {
    expect(parseCommand("/pisa 修一下登录", "/pisa")).toEqual({ kind: "task", body: "修一下登录" });
  });
  test("续跑命令", () => {
    expect(parseCommand("/pisa continue t_1 再改一下", "/pisa")).toEqual({ kind: "continue", body: "t_1 再改一下" });
  });

  test("恢复命令", () => {
    expect(parseCommand("/pisa resume t_1", "/pisa")).toEqual({ kind: "resume", body: "t_1" });
  });

  test("取消与帮助", () => {
    expect(parseCommand("/pisa cancel t_1", "/pisa")).toEqual({ kind: "cancel", body: "t_1" });
    expect(parseCommand("/pisa", "/pisa")).toEqual({ kind: "help", body: "" });
  });
  test("没有触发词不响应", () => {
    expect(parseCommand("你好", "/pisa")).toBeNull();
  });

  test("确认命令", () => {
    expect(parseCommand("/pisa confirm", "/pisa")).toEqual({ kind: "confirm", body: "" });
  });

  test("交付重试命令", () => {
    expect(parseCommand("/pisa retry t_1", "/pisa")).toEqual({ kind: "retry", body: "t_1" });
  });
});

describe("taskGuard", () => {
  test("命令错拼给出建议", () => {
    expect(taskGuard("stats")).toEqual({ kind: "suggest", command: "status" });
    expect(taskGuard("cancell")).toEqual({ kind: "suggest", command: "cancel" });
  });

  test("其余单英文词要求确认", () => {
    expect(taskGuard("refactor")).toEqual({ kind: "confirm" });
  });

  test("中文与多词正文放行", () => {
    expect(taskGuard("修复")).toBeNull();
    expect(taskGuard("fix login bug")).toBeNull();
  });
});

describe("formatDuration", () => {
  test("不足 1 分钟显示秒", () => {
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(59_999)).toBe("59s");
  });

  test("不足 1 小时显示 XmYs", () => {
    expect(formatDuration(60_000)).toBe("1m0s");
    expect(formatDuration(192_000)).toBe("3m12s");
    expect(formatDuration(3_599_999)).toBe("59m59s");
  });

  test("1 小时以上显示 XhYm", () => {
    expect(formatDuration(3_600_000)).toBe("1h0m");
    expect(formatDuration(7_500_000)).toBe("2h5m");
  });
});

describe("Router", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let channel: FakeChannel;
  let cfg: Config;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-state-"));
    store = new Store(":memory:");
    channel = new FakeChannel();
    cfg = makeCfg(repo, stateDir);
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function build(worker: WorkerRunner, now?: () => number, intervals?: RouterIntervals) {
    return new Router({ cfg, store, worker, deliverer: new GitDeliverer(cfg), channel, now, intervals });
  }

  /** 等真实事件（轮询写入的可见副作用），避免按固定时长猜测 */
  async function waitFor(pred: () => boolean, ms = 2000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await Bun.sleep(10);
    }
    return pred();
  }

  /** 直接落一条任务，用于构造续跑/占用场景 */
  function seedTask(over: Partial<Task> & { id: string }): Task {
    const { id, ...rest } = over;
    const task: Task = {
      id,
      source: `seed:${id}`,
      channel: "fake",
      chatId: "c1",
      requester: "u1",
      repo: "demo",
      prompt: "续跑",
      status: "queued",
      branch: null,
      prUrl: null,
      sessionId: null,
      baseRef: null,
      context: null,
      replyPr: null,
      replyIssue: null,
      replyRepo: null,
      mode: "work",
      priority: "normal",
      queuePriority: "normal",
      summary: null,
      error: null,
      createdAt: 0,
      startedAt: null,
      endedAt: null,
      cancelRequested: false,
      ...rest,
    };
    store.insertTask(task);
    return task;
  }

  /** 每次 Worker 开跑时按注册顺序放行一个等待者，避免用真实时间轮询 */
  function startSignals() {
    const waiters: Array<() => void> = [];
    return {
      /** 在触发动作前注册，确保早于调度 tick */
      next: (): Promise<void> => {
        const d = Promise.withResolvers<void>();
        waiters.push(d.resolve);
        return d.promise;
      },
      /** Worker 入口调用 */
      mark: (): void => {
        waiters.shift()?.();
      },
    };
  }

  describe("能力索引", () => {
    test("/pisa examples 输出场景且不建任务", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa examples"));

      expect(store.recentTasks()).toHaveLength(0);
      const text = channel.sent.at(-1)!.text;
      const blocks = text.match(/^   触发：/gm) ?? [];
      expect(blocks.length).toBeGreaterThanOrEqual(6);
      expect(blocks.length).toBeLessThanOrEqual(8);
      expect(text).toContain("docs/usage.md");
    });

    test("私聊 /examples 免触发词", async () => {
      const router = build(okWorker);
      await router.handle(msg("/examples", { isDirect: true }));

      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("触发：");
    });

    test("/pisa help 按派活/查询/维护/集成分组", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa help"));

      const text = channel.sent.at(-1)!.text;
      const headers = text.split("\n").filter((l) => ["派活", "查询", "维护", "集成"].includes(l));
      expect(headers).toEqual(["派活", "查询", "维护", "集成"]);
      expect(text).toContain("/pisa examples");
      expect(text).toContain("/pisa confirm");
    });
  });

  describe("多仓库路由", () => {
    let family: string;

    beforeEach(() => {
      family = makeRepo();
      cfg = {
        ...cfg,
        whitelist: { users: ["u1"], repos: ["demo", "family"] },
        repos: [cfg.repos[0]!, { alias: "family", path: family, baseBranch: "main" }],
      };
    });

    afterEach(() => {
      rmSync(family, { recursive: true, force: true });
    });

    test("触发词后指定仓库，正文去掉别名", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa @family 做X"));

      const task = store.recentTasks()[0]!;
      expect(task.repo).toBe("family");
      expect(task.prompt).toBe("做X");
      expect(channel.sent.some((s) => s.text.includes("仓库：family"))).toBe(true);
    });

    test("私聊裸文本指定仓库", async () => {
      const router = build(okWorker);
      await router.handle(msg("@family 做X", { isDirect: true }));

      const task = store.recentTasks()[0]!;
      expect(task.repo).toBe("family");
      expect(task.prompt).toBe("做X");
    });

    test("未知别名保持原文并走默认仓库（触发词形式）", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa @nope 做X"));

      const task = store.recentTasks()[0]!;
      expect(task.repo).toBe("demo");
      expect(task.prompt).toBe("@nope 做X");
    });

    test("未知别名保持原文并走默认仓库（私聊裸文本）", async () => {
      const router = build(okWorker);
      await router.handle(msg("@nope 做X", { isDirect: true }));

      const task = store.recentTasks()[0]!;
      expect(task.repo).toBe("demo");
      expect(task.prompt).toBe("@nope 做X");
    });

    test("帮助文本包含别名语法", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa help"));
      expect(channel.sent.at(-1)?.text).toContain("@别名");
    });

    test("续跑留在父任务所在仓库，不被别名带走", async () => {
      const parent = seedTask({ id: "t_family_parent", repo: "family", branch: "pisa/parent", status: "succeeded" });
      expect(sh(["git", "-C", family, "branch", parent.branch!, "main"]).code).toBe(0);

      const router = build(okWorker);
      await router.handle(msg(`/pisa @demo continue ${parent.id} 再改一处`));

      const task = store.recentTasks()[0]!;
      expect(task.repo).toBe("family");
      expect(task.baseRef).toBe("pisa/parent");
      expect(task.prompt).toBe("再改一处");
    });
  });

  test("私聊不带触发词也能建任务", async () => {
    const router = build(okWorker);
    await router.handle(msg("把登录超时改成 30 分钟", { isDirect: true }));
    expect(store.recentTasks()[0]?.prompt).toBe("把登录超时改成 30 分钟");
  });

  test("群聊仍然需要触发词", async () => {
    const router = build(okWorker);
    await router.handle(msg("把登录超时改成 30 分钟", { isDirect: false }));
    expect(store.recentTasks().length).toBe(0);
  });

  test("私聊 /status 不走任务", async () => {
    const router = build(okWorker);
    await router.handle(msg("/status", { isDirect: true }));
    expect(store.recentTasks().length).toBe(0);
    const text = channel.sent.at(-1)!.text;
    expect(text).toContain("运行中\n(无)");
    expect(text).toContain("汇总：0 个任务 · 成功 0 · 失败 0 · 暂停 0");
    expect(text).toContain("最近 24h：无完成");
  });

  test("非白名单用户被拒，且不建任务", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 做点事", { userId: "stranger" }));
    expect(store.recentTasks().length).toBe(0);
    expect(channel.sent[0]?.text).toContain("无权限");
  });

  test("被拒的投递不占 eventId，合法投递仍能建任务且重投只建一个", async () => {
    const router = build(okWorker);
    const eventId = "webhook:denied-first";
    const events = () => store.db.query("SELECT event_id FROM events").all() as Array<{ event_id: string }>;

    await router.handle(msg("/pisa 做点事", { userId: "stranger", eventId }));
    expect(store.recentTasks().length).toBe(0);
    expect(events()).toHaveLength(0);

    await router.handle(msg("/pisa 做点事", { eventId }));
    expect(store.recentTasks().length).toBe(1);
    expect(channel.sent.at(-1)?.text).toContain("已接单");

    await router.handle(msg("/pisa 做点事", { eventId }));
    expect(store.recentTasks().length).toBe(1);
  });

  test("同一事件重复投递只建一个任务", async () => {
    const router = build(okWorker);
    const m = msg("/pisa 做点事");
    await router.handle(m);
    await router.handle(m);
    expect(store.recentTasks().length).toBe(1);
  });

  test("完整链路：接单 → 执行 → 提交到分支，主分支不变", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 新建 out.txt"));
    expect(store.recentTasks()[0]?.status).toBe("queued");

    const ran = await router.drainOnce();
    expect(ran).toBe(true);

    const task = store.recentTasks()[0]!;
    expect(task.status).toBe("succeeded");
    expect(task.branch).toBe(`pisa/${task.id}`);

    // 分支有文件
    expect(sh(["git", "-C", repo, "cat-file", "-e", `${task.branch}:out.txt`]).code).toBe(0);
    // 主分支没有
    expect(sh(["git", "-C", repo, "cat-file", "-e", "main:out.txt"]).code).not.toBe(0);
    // 工作副本已清理
    expect(existsSync(join(stateDir, "worktrees", task.id))).toBe(false);
    // 回执
    expect(channel.sent.some((s) => s.text.includes("完成"))).toBe(true);
  });

  test("能力快照与越界记录写进任务记录", async () => {
    const violatingWorker: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return {
          ok: false,
          summary: "",
          error: "越界后失败",
          exitCode: 1,
          violations: [{ ts: 1, tool: "bash", detail: "curl x", reason: "访问域名不在能力清单内：x" }],
        };
      },
    };
    cfg = { ...cfg, worker: { ...cfg.worker, capabilities: { default: { domains: ["github.com"], gui: true } } } };
    const router = build(violatingWorker);
    await router.handle(msg("/pisa 做点事"));
    await router.drainOnce();

    const task = store.recentTasks()[0]!;
    expect(task.capabilities?.domains).toEqual(["github.com"]);
    expect(task.capabilities?.gui).toBe(true);
    expect(store.violations(task.id)).toEqual([
      { ts: 1, tool: "bash", detail: "curl x", reason: "访问域名不在能力清单内：x" },
    ]);
  });

  test("续跑任务失败不删除共享分支", async () => {
    const failWorker: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return { ok: false, summary: "", error: "改坏了", exitCode: 1 };
      },
    };
    const router = build(failWorker);
    const shared = "pisa/parent";
    expect(sh(["git", "-C", repo, "branch", shared, "main"]).code).toBe(0);
    const task = seedTask({ id: "t_child_fail", branch: shared, baseRef: shared, prUrl: "https://github.com/o/r/pull/12" });

    await router.drainOnce();

    expect(store.get(task.id)?.status).toBe("failed");
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", shared]).code).toBe(0);
    // 任务自建的分支才应该被清理
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("续跑任务取消不删除共享分支", async () => {
    const cancelWorker: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return { ok: false, summary: "", error: "任务已取消", exitCode: 130 };
      },
    };
    const router = build(cancelWorker);
    const shared = "pisa/parent";
    expect(sh(["git", "-C", repo, "branch", shared, "main"]).code).toBe(0);
    const task = seedTask({ id: "t_child_cancel", branch: shared, baseRef: shared });
    store.requestCancel(task.id);

    await router.drainOnce();

    expect(store.get(task.id)?.status).toBe("cancelled");
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", shared]).code).toBe(0);
  });

  test("分支被其它工作副本占用时任务失败并报错，不新建同名分支", async () => {
    const router = build(okWorker);
    const shared = "pisa/busy";
    expect(createWorktree(repo, join(stateDir, "busy-wt"), shared).code).toBe(0);
    const task = seedTask({ id: "t_busy", branch: shared, baseRef: shared });

    await router.drainOnce();

    const done = store.get(task.id)!;
    expect(done.status).toBe("failed");
    expect(done.error).toContain("已被其它工作副本占用");
    expect(done.error).toContain(shared);
    // 没有为目标任务建出工作副本，也没有派生新分支
    expect(existsSync(join(stateDir, "worktrees", task.id))).toBe(false);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("Worker 失败时任务 failed，不产生分支提交", async () => {
    const failWorker: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return { ok: false, summary: "", error: "编译失败", exitCode: 1 };
      },
    };
    const router = build(failWorker);
    await router.handle(msg("/pisa 改坏它"));
    await router.drainOnce();

    const task = store.recentTasks()[0]!;
    expect(task.status).toBe("failed");
    expect(task.error).toContain("编译失败");
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", task.branch!]).code).not.toBe(0);
  });

  test("changedFiles 正确解析未暂存改动", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "solo.txt"), "1\n");
    expect(changedFiles(dir)).toEqual(["solo.txt"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("并发 2：两个任务同时开始", async () => {
    cfg.worker.concurrency = 2;
    const starts: number[] = [];
    const slow: WorkerRunner = {
      async run(_t, workdir): Promise<WorkerResult> {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 150));
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(slow);
    await router.handle(msg("/pisa 任务 A"));
    await router.handle(msg("/pisa 任务 B"));

    const t0 = Date.now();
    await router.drainOnce();
    const total = Date.now() - t0;

    expect(starts.length).toBe(2);
    expect(Math.abs(starts[0]! - starts[1]!)).toBeLessThan(500);
    expect(total).toBeLessThan(2000);
    expect(store.recentTasks().every((t) => t.status === "succeeded")).toBe(true);
  });

  test("并发 1：第二个任务等第一个结束", async () => {
    cfg.worker.concurrency = 1;
    const spans: Array<[number, number]> = [];
    const slow: WorkerRunner = {
      async run(_t, workdir): Promise<WorkerResult> {
        const s = Date.now();
        await new Promise((r) => setTimeout(r, 80));
        spans.push([s, Date.now()]);
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(slow);
    await router.handle(msg("/pisa 任务 A"));
    await router.handle(msg("/pisa 任务 B"));
    await router.drainOnce();

    expect(spans.length).toBe(2);
    expect(spans[1]![0]).toBeGreaterThanOrEqual(spans[0]![1] - 5);
  });

  test("槽位全满：人类追问进保留槽位，新任务继续排队", async () => {
    cfg.worker.concurrency = 1;
    const gate = Promise.withResolvers<void>();
    const signals = startSignals();
    const blocked: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        signals.mark();
        await gate.promise;
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(blocked, undefined, { fillMs: 10 });
    const longStarted = signals.next();
    router.start();
    try {
      await router.handle(msg("/pisa 长任务"));
      await longStarted;

      const nextStart = signals.next();
      await router.handle(msg("/pisa 新任务"));
      await router.handle(msg(`/pisa continue ${store.recentTasks().find((t) => t.prompt === "长任务")!.id} 追问一句`));
      await nextStart;

      const follow = store.recentTasks().find((t) => t.prompt === "追问一句")!;
      const fresh = store.recentTasks().find((t) => t.prompt === "新任务")!;
      expect(follow.priority).toBe("human");
      expect(follow.status).toBe("running");
      expect(fresh.priority).toBe("normal");
      expect(fresh.status).toBe("queued");
      expect(router.slots()).toMatchObject({
        concurrency: 1,
        capacity: 2,
        used: 2,
        normalUsed: 1,
        humanUsed: 1,
        free: 0,
      });

      // 槽位全满时 status 仍立即返回，不占 Worker 槽位
      await router.handle(msg("/pisa status"));
      const board = channel.sent.at(-1)!.text;
      expect(board).toContain("槽位：已用 2/2（普通 1/1 · 人工 1/1）");
      expect(board).toContain("等待普通槽位");

      const text = formatStatusBoard(store, router.slots());
      expect(text).toContain("槽位：已用 2/2（普通 1/1 · 人工 1/1）");
      expect(text).toContain("等待普通槽位");
      expect(text).toContain("人工通道");
    } finally {
      gate.resolve();
      await router.stop(1000);
    }
  });

  test("槽位全满：人类恢复中断任务也用保留槽位", async () => {
    cfg.worker.concurrency = 1;
    const gate = Promise.withResolvers<void>();
    const signals = startSignals();
    const blocked: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        signals.mark();
        await gate.promise;
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(blocked, undefined, { fillMs: 10 });

    await router.handle(msg("/pisa 中断任务"));
    const paused = store.recentTasks().find((t) => t.prompt === "中断任务")!;
    const pausedBranch = `pisa/${paused.id}`;
    expect(store.claimQueued(paused.id, Date.now(), pausedBranch)).toBe(true);
    const pausedDir = join(stateDir, "worktrees", paused.id);
    expect(createWorktree(repo, pausedDir, pausedBranch).code).toBe(0);
    store.setSessionId(paused.id, "sess-1");
    expect(store.transition(paused.id, "paused")).toBe(true);

    const longStarted = signals.next();
    router.start();
    try {
      await router.handle(msg("/pisa 长任务"));
      await longStarted;

      const resumeStart = signals.next();
      await router.handle(msg(`/pisa resume ${paused.id}`));
      await resumeStart;

      expect(store.get(paused.id)).toMatchObject({ status: "running", priority: "human" });
      expect(router.slots()).toMatchObject({ used: 2, humanUsed: 1, normalUsed: 1 });
    } finally {
      gate.resolve();
      await router.stop(1000);
    }
  });

  test("continue 继承上一个任务的会话", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 第一个任务"));
    const parent = store.recentTasks()[0]!;
    store.transition(parent.id, "running", { branch: "pisa/parent", startedAt: Date.now() });
    store.transition(parent.id, "succeeded", { summary: "建了 a.txt", endedAt: Date.now() });

    await router.handle(msg(`/pisa continue ${parent.id} 再改一处`));
    const child = store.recentTasks()[0]!;
    expect(child.baseRef).toBe("pisa/parent");
    expect(child.context).toContain(parent.id);
    expect(child.prompt).toBe("再改一处");
  });

  test("continue 找不到任务时拒绝", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa continue t_missing 再改"));
    expect(store.recentTasks().length).toBe(0);
    expect(channel.sent[0]?.text).toContain("找不到任务");
  });

  test("merge 把任务分支合入主干", async () => {
    // 看护模式下合并成功会自行退出进程；跑测试时不能带上，否则杀掉测试进程
    const supervised = process.env.PISA_SUPERVISED;
    delete process.env.PISA_SUPERVISED;
    try {
      const router = build(okWorker);
      await router.handle(msg("/pisa 新建 out.txt"));
      await router.drainOnce();
      const id = store.recentTasks()[0]!.id;

      await router.handle(msg(`/pisa merge ${id}`));
      expect(channel.sent.some((s) => s.text.includes("已合并"))).toBe(true);
      expect(sh(["git", "-C", repo, "cat-file", "-e", "main:out.txt"]).code).toBe(0);
    } finally {
      if (supervised !== undefined) process.env.PISA_SUPERVISED = supervised;
    }
  });

  test("main 前进后 merge 仍能快进（先 rebase）", async () => {
    const supervised = process.env.PISA_SUPERVISED;
    delete process.env.PISA_SUPERVISED;
    try {
      const router = build(okWorker);
      await router.handle(msg("/pisa 新建 out.txt"));
      await router.drainOnce();
      const id = store.recentTasks()[0]!.id;

      writeFileSync(join(repo, "later.txt"), "later\n");
      sh(["git", "-C", repo, "add", "-A"]);
      sh(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "later"]);

      await router.handle(msg(`/pisa merge ${id}`));
      expect(channel.sent.some((s) => s.text.includes("已合并"))).toBe(true);
      expect(sh(["git", "-C", repo, "cat-file", "-e", "main:out.txt"]).code).toBe(0);
      expect(sh(["git", "-C", repo, "cat-file", "-e", "main:later.txt"]).code).toBe(0);
    } finally {
      if (supervised !== undefined) process.env.PISA_SUPERVISED = supervised;
    }
  });

  test("验证超时：慢测试被杀掉，回执说明超时且 main 不变", async () => {
    const supervised = process.env.PISA_SUPERVISED;
    delete process.env.PISA_SUPERVISED;
    try {
      cfg.worker.verifyTimeoutSec = 2;
      // 超时由真实进程时钟决定，假定时器无法覆盖 SIGKILL 路径；sleep 是故意挂住验证进程的夹具
      const slowWorker: WorkerRunner = {
        async run(_task, workdir): Promise<WorkerResult> {
          mkdirSync(join(workdir, "tests"), { recursive: true });
          writeFileSync(
            join(workdir, "tests", "slow.test.ts"),
            'import { test, expect } from "bun:test";\ntest("slow", async () => {\n  await new Promise((r) => setTimeout(r, 30000));\n  expect(1).toBe(1);\n});\n',
          );
          return { ok: true, summary: "加了慢测试", exitCode: 0 };
        },
      };
      const router = build(slowWorker);
      await router.handle(msg("/pisa 加慢测试"));
      await router.drainOnce();
      const task = store.recentTasks()[0]!;
      const before = sh(["git", "-C", repo, "rev-parse", "main"]).out;

      const started = Date.now();
      await router.handle(msg(`/pisa merge ${task.id}`));

      expect(Date.now() - started).toBeLessThan(3000);
      const text = channel.sent.at(-1)!.text;
      expect(text).toContain(`未合并 · ${task.id}`);
      expect(text).toContain("验证超时");
      expect(sh(["git", "-C", repo, "rev-parse", "main"]).out).toBe(before);
    } finally {
      if (supervised !== undefined) process.env.PISA_SUPERVISED = supervised;
    }
  });

  test("验证副本不继承 pisa 凭据，回执里也没有 token 明文", async () => {
    const supervised = process.env.PISA_SUPERVISED;
    delete process.env.PISA_SUPERVISED;
    const token = `ghp_${"D".repeat(36)}`;
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = token;
    try {
      const leakWorker: WorkerRunner = {
        async run(_task, workdir): Promise<WorkerResult> {
          mkdirSync(join(workdir, "tests"), { recursive: true });
          writeFileSync(
            join(workdir, "tests", "leak.test.ts"),
            `import { test } from "bun:test";\ntest("leak", () => {\n  const token = "ghp_" + "D".repeat(36);\n  console.log("ENV=" + process.env.GH_TOKEN);\n  throw new Error("ENV=" + process.env.GH_TOKEN + " literal " + token);\n});\n`,
          );
          return { ok: true, summary: "加了泄漏测试", exitCode: 0 };
        },
      };
      const router = build(leakWorker);
      await router.handle(msg("/pisa 加泄漏测试"));
      await router.drainOnce();
      const task = store.recentTasks()[0]!;

      await router.handle(msg(`/pisa merge ${task.id}`));

      const text = channel.sent.at(-1)!.text;
      expect(text).toContain(`未合并 · ${task.id}`);
      expect(text).toContain("测试失败");
      expect(text).toContain("ENV=undefined");
      expect(text).not.toContain(token);
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previous;
      if (supervised !== undefined) process.env.PISA_SUPERVISED = supervised;
    }
  });

  test("回复任务消息自动续跑该任务", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 第一轮"));
    await router.drainOnce();
    const parent = store.recentTasks()[0]!;
    store.linkMessage("c1", "9001", parent.id);

    await router.handle(msg("再加一行", { replyToMessageId: 9001 }));
    const child = store.recentTasks()[0]!;
    expect(child.id).not.toBe(parent.id);
    expect(child.baseRef).toBe(parent.branch);
    expect(child.prompt).toBe("再加一行");
  });

  test("执行中同线程的补充说明落进上下文，恢复时带上，重复投递只提示一次", async () => {
    const contexts: Array<string | null> = [];
    const worker: WorkerRunner = {
      async run(task, workdir) {
        contexts.push(task.context);
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "完成", exitCode: 0 };
      },
    };
    const router = build(worker);
    await router.handle(msg("/pisa 改登录超时", { threadKey: "tg:a" }));
    const task = store.recentTasks()[0]!;
    // 模拟执行中：queued → running，工作副本与会话就绪
    const branch = `pisa/${task.id}`;
    const workdir = join(stateDir, "worktrees", task.id);
    expect(store.claimQueued(task.id, Date.now(), branch)).toBe(true);
    expect(createWorktree(repo, workdir, branch).code).toBe(0);
    store.setSessionId(task.id, "sess-1");

    // 群聊里不带触发词就是普通聊天，只有线程归属能接住它
    const note = msg("别动 X 那个接口", { threadKey: "tg:a", eventId: "evt-note", isDirect: false });
    await router.handle(note);
    await router.handle(note);

    expect(store.get(task.id)?.context).toBe("补充说明：别动 X 那个接口");
    const hints = channel.sent.filter((s) => s.text.includes("补充说明"));
    expect(hints).toHaveLength(1);
    expect(hints[0]!.text).toContain(task.id);

    // 中断后恢复：补充说明进入下一轮的上下文
    expect(store.transition(task.id, "paused")).toBe(true);
    await router.handle(msg(`/pisa resume ${task.id}`));
    await router.drainOnce();

    expect(store.get(task.id)?.status).toBe("succeeded");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toContain("别动 X 那个接口");
  });

  test("开启 push 后分支真的推到远程", async () => {
    const bare = mkdtempSync(join(tmpdir(), "pisa-bare-"));
    sh(["git", "init", "--bare", "-q", bare]);
    sh(["git", "-C", repo, "remote", "add", "origin", bare]);
    const cfg2: Config = {
      ...cfg,
      delivery: { ...cfg.delivery, push: true },
      repos: [{ alias: "demo", path: repo, baseBranch: "main", remote: bare }],
    };
    const router2 = new Router({
      cfg: cfg2,
      store,
      worker: okWorker,
      deliverer: new GitDeliverer(cfg2),
      channel,
    });

    await router2.handle(msg("/pisa 推一个提交"));
    await router2.drainOnce();
    const t = store.recentTasks()[0]!;
    expect(t.status).toBe("succeeded");
    expect(sh(["git", "--git-dir", bare, "rev-parse", "--verify", t.branch!]).code).toBe(0);

    sh(["git", "-C", repo, "remote", "remove", "origin"]);
    rmSync(bare, { recursive: true, force: true });
  });

  test("status 看板：运行中 + PR 链接 + 汇总", async () => {
    const now = 1_700_000_000_000;
    const longPrompt = "把登录超时从 5 分钟改成 30 分钟并补一条回归测试覆盖超时分支，同时确认失败重试与日志输出都符合预期";
    seedTask({ id: "t_running", prompt: longPrompt, createdAt: now - 200_000 });
    expect(store.claimQueued("t_running", now - 192_000, "pisa/t_running")).toBe(true);
    seedTask({ id: "t_queued", prompt: "排队中的事", createdAt: now - 100_000 });
    seedTask({ id: "t_done", repo: "demo", prompt: "加一条校验", createdAt: now - 600_000 });
    expect(store.claimQueued("t_done", now - 590_000, "pisa/t_done")).toBe(true);
    expect(
      store.transition("t_done", "succeeded", { endedAt: now - 350_000, prUrl: "https://github.com/o/r/pull/12" }),
    ).toBe(true);

    const router = build(okWorker, () => now);
    await router.handle(msg("/pisa status"));

    const text = channel.sent.at(-1)!.text;
    expect(text).toContain("t_running · working（执行中） · demo · 已运行 3m12s");
    expect(text).toContain(longPrompt.slice(0, 40));
    expect(text).not.toContain(longPrompt);
    expect(text).toContain("排队（1）");
    expect(text).toContain("t_queued · working/queued（等空闲槽位） · demo · 排队中的事");
    expect(text).toContain("成功 · person/review（等你评审） · 4m0s · demo · 加一条校验 · https://github.com/o/r/pull/12");
    expect(text).toContain("汇总：3 个任务 · 成功 1 · 失败 0 · 暂停 0");
    expect(text).toContain("最近 24h：完成 1 · 成功 1 · 失败 0 · 成功率 100% · P50 4m0s · P95 4m0s");
  });

  test("recentTasks 限制数量并按创建时间倒序", () => {
    seedTask({ id: "t_a", createdAt: 100 });
    seedTask({ id: "t_b", createdAt: 200 });
    seedTask({ id: "t_c", createdAt: 300 });
    expect(store.recentTasks(2).map((t) => t.id)).toEqual(["t_c", "t_b"]);
  });

  test("排队中的任务可以取消", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 待办"));
    const id = store.recentTasks()[0]!.id;
    await router.handle(msg(`/pisa cancel ${id}`));

    expect(store.get(id)?.status).toBe("cancelled");
    expect(await router.drainOnce()).toBe(false);
  });

  test("启动恢复：可恢复的转 paused，其余 failed，工作副本保留", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 任务 A"));
    await router.handle(msg("/pisa 任务 B"));
    const a = store.recentTasks().find((t) => t.prompt === "任务 A")!;
    const b = store.recentTasks().find((t) => t.prompt === "任务 B")!;

    const workdirA = join(stateDir, "worktrees", a.id);
    expect(store.claimQueued(a.id, Date.now(), `pisa/${a.id}`)).toBe(true);
    expect(createWorktree(repo, workdirA, `pisa/${a.id}`).code).toBe(0);
    store.setSessionId(a.id, "sess-a");

    expect(store.claimQueued(b.id, Date.now(), `pisa/${b.id}`)).toBe(true);

    expect(router.recoverInterrupted()).toEqual({ requeued: 0, paused: 1, failed: 1, cancelled: 0 });
    expect(store.get(a.id)?.status).toBe("paused");
    expect(store.get(b.id)?.status).toBe("failed");
    expect(store.get(b.id)?.error).toContain("中断");
    expect(existsSync(workdirA)).toBe(true);
  });

  test("启动恢复：已请求取消的任务转 cancelled，不能被 resume 复活", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 要取消的任务"));
    await router.handle(msg("/pisa 对照任务"));
    const vetoed = store.recentTasks().find((t) => t.prompt === "要取消的任务")!;
    const control = store.recentTasks().find((t) => t.prompt === "对照任务")!;

    for (const t of [vetoed, control]) {
      const workdir = join(stateDir, "worktrees", t.id);
      expect(store.claimQueued(t.id, Date.now(), `pisa/${t.id}`)).toBe(true);
      expect(createWorktree(repo, workdir, `pisa/${t.id}`).code).toBe(0);
      store.setSessionId(t.id, `sess-${t.id}`);
    }
    // 执行中说 cancel：只置位，不落地；随后进程重启
    expect(store.requestCancel(vetoed.id)).toBe(true);

    expect(router.recoverInterrupted()).toEqual({ requeued: 0, paused: 1, failed: 0, cancelled: 1 });
    expect(store.get(vetoed.id)?.status).toBe("cancelled");
    expect(store.get(control.id)?.status).toBe("paused");
    expect(existsSync(join(stateDir, "worktrees", vetoed.id))).toBe(true);

    await router.handle(msg(`/pisa resume ${vetoed.id}`));
    expect(channel.sent.at(-1)?.text).toContain("不是中断状态");
    expect(store.get(vetoed.id)?.status).toBe("cancelled");
  });

  test("放回队列意图落库：重启回到队列，取消请求仍转 cancelled", async () => {
    const gated = () => {
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const worker: WorkerRunner = {
        async run(_task, workdir) {
          entered.resolve();
          await gate.promise;
          writeFileSync(join(workdir, "out.txt"), "hi\n");
          return { ok: true, summary: "ok", exitCode: 0 };
        },
      };
      return { worker, gate, entered };
    };
    /** 模拟进程在 Worker 退出前重启：先关停（不写终态），再放行 Worker，等关停完成 */
    const crash = async (router: Router, draining: Promise<boolean>, gate: { resolve: () => void }) => {
      await router.stop(0);
      gate.resolve();
      await draining;
    };

    // 对照：显式取消，重启后仍然是取消
    const vetoed = gated();
    const first = build(vetoed.worker);
    await first.handle(msg("/pisa 要取消的任务"));
    const vetoedTask = store.recentTasks(1)[0]!;
    const vetoedDraining = first.drainOnce();
    await vetoed.entered.promise;
    await first.handle(msg(`/pisa cancel ${vetoedTask.id}`));
    await crash(first, vetoedDraining, vetoed.gate);
    expect(store.get(vetoedTask.id)?.status).toBe("running");

    const restarted = build(okWorker);
    expect(restarted.recoverInterrupted()).toEqual({ requeued: 0, paused: 0, failed: 0, cancelled: 1 });
    expect(store.get(vetoedTask.id)?.status).toBe("cancelled");
    expect(existsSync(join(stateDir, "worktrees", vetoedTask.id))).toBe(true);

    // 放回队列：Worker 还在跑时意图就落库，重启不得换成取消
    const requeued = gated();
    const second = build(requeued.worker);
    await second.handle(msg("/pisa 放回队列的任务"));
    const task = store.recentTasks(1)[0]!;
    const branch = `pisa/${task.id}`;
    const workdir = join(stateDir, "worktrees", task.id);
    const secondDraining = second.drainOnce();
    await requeued.entered.promise;
    expect(store.get(task.id)?.status).toBe("running");
    store.db.run("UPDATE tasks SET context = ? WHERE id = ?", ["上一轮留下的线索", task.id]);

    expect(await second.requeueTask(task.id)).toMatchObject({ ok: true, pending: true });
    expect(store.get(task.id)?.status).toBe("running");
    expect(store.get(task.id)?.requeueRequested).toBe(true);
    await crash(second, secondDraining, requeued.gate);
    expect(store.get(task.id)?.status).toBe("running");

    const third = build(okWorker);
    expect(third.recoverInterrupted()).toEqual({ requeued: 1, paused: 0, failed: 0, cancelled: 0 });
    const after = store.get(task.id)!;
    expect(after.status).toBe("queued");
    expect(after.branch).toBe(branch);
    expect(after.context).toBe("上一轮留下的线索");
    // 意图已兑现：任务不再带着取消/回队标记，下一轮正常接单
    expect(after.cancelRequested).toBe(false);
    expect(after.requeueRequested).toBe(false);
    expect(existsSync(workdir)).toBe(true);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", branch]).code).toBe(0);
  });

  test("resume 复用工作副本，Worker 再次执行且任务成功", async () => {
    const calls: Array<{ id: string; resume: boolean | undefined }> = [];
    const resumable: WorkerRunner = {
      async run(task, workdir, _onLog, _cancel, resume) {
        calls.push({ id: task.id, resume });
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "继续完成", exitCode: 0 };
      },
    };
    const router = build(resumable);
    await router.handle(msg("/pisa 新建 out.txt"));
    const task = store.recentTasks()[0]!;
    const branch = `pisa/${task.id}`;
    const workdir = join(stateDir, "worktrees", task.id);

    // 模拟进程中断：工作副本已建、会话已落库、任务被恢复流程置为 paused
    expect(store.claimQueued(task.id, Date.now(), branch)).toBe(true);
    expect(createWorktree(repo, workdir, branch).code).toBe(0);
    store.setSessionId(task.id, "sess-1");
    expect(store.transition(task.id, "paused")).toBe(true);

    await router.handle(msg(`/pisa resume ${task.id}`));
    await router.drainOnce();

    expect(calls).toEqual([{ id: task.id, resume: true }]);
    const done = store.get(task.id)!;
    expect(done.status).toBe("succeeded");
    expect(sh(["git", "-C", repo, "cat-file", "-e", `${branch}:out.txt`]).code).toBe(0);
    expect(existsSync(workdir)).toBe(false);
  });

  test(
    "resume 从进度文件末尾继续，不重放上一轮的工具调用",
    async () => {
      cfg.notifications = { progress: true };
      const gate = Promise.withResolvers<void>();
      const holding: WorkerRunner = {
        async run(_task, workdir) {
          await gate.promise;
          writeFileSync(join(workdir, "out.txt"), "hi\n");
          return { ok: true, summary: "继续完成", exitCode: 0 };
        },
      };
      const router = build(holding, undefined, { progressMs: 20, effectsMs: 20 });
      await router.handle(msg("/pisa 恢复中的任务"));
      const task = store.recentTasks()[0]!;
      const branch = `pisa/${task.id}`;
      const workdir = join(stateDir, "worktrees", task.id);
      expect(store.claimQueued(task.id, Date.now(), branch)).toBe(true);
      expect(createWorktree(repo, workdir, branch).code).toBe(0);
      store.setSessionId(task.id, "sess-1");
      expect(store.transition(task.id, "paused")).toBe(true);

      // 上一轮已经推送过的三条进度
      mkdirSync(join(stateDir, "progress"), { recursive: true });
      const progress = join(stateDir, "progress", `${task.id}.jsonl`);
      writeFileSync(
        progress,
        [
          '{"type":"tool","tool":"bash","detail":"old-bash-1"}',
          '{"type":"tool","tool":"edit","detail":"old-edit-2"}',
          '{"type":"tool","tool":"bash","detail":"old-bash-3"}',
          "",
        ].join("\n"),
      );

      await router.handle(msg(`/pisa resume ${task.id}`));

      // 新一轮追加一行：旧行不重放，新行只转发一次
      writeFileSync(
        progress,
        (await Bun.file(progress).text()) + '{"type":"tool","tool":"bash","detail":"new-line-4"}\n',
      );
      expect(await waitFor(() => channel.sent.some((s) => s.text.includes("new-line-4")))).toBe(true);
      // 再跑几个轮询周期确认同一行不再重复
      await Bun.sleep(100);
      expect(channel.sent.filter((s) => s.text.includes("new-line-4")).length).toBe(1);
      expect(channel.sent.some((s) => /old-bash-1|old-edit-2|old-bash-3/.test(s.text))).toBe(false);

      gate.resolve();
      await router.drainOnce();
      expect(store.get(task.id)?.status).toBe("succeeded");
    },
    20_000,
  );

  test("过程消息默认关闭时会话 id 仍落库，中断后可恢复", async () => {
    const calls: Array<{ resume: boolean | undefined }> = [];
    const worker: WorkerRunner = {
      async run(task, workdir, _onLog, _cancel, resume) {
        calls.push({ resume });
        mkdirSync(join(stateDir, "progress"), { recursive: true });
        writeFileSync(join(stateDir, "progress", `${task.id}.jsonl`), '{"type":"session","sessionId":"s1"}\n');
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "改了 out.txt", exitCode: 0 };
      },
    };
    const router = build(worker);
    await router.handle(msg("/pisa 落库会话"));
    await router.drainOnce();
    const task = store.recentTasks()[0]!;
    // Worker 写完后立刻返回，落库不能依赖轮询恰好跑到
    expect(store.get(task.id)!.sessionId).toBe("s1");

    // 模拟进程崩溃：留下 running 行、工作副本与会话，启动分流应判为可恢复
    store.db.run("UPDATE tasks SET status = 'running', ended_at = NULL WHERE id = ?", [task.id]);
    const workdir = join(stateDir, "worktrees", task.id);
    expect(createWorktree(repo, workdir, `pisa/${task.id}`).code).toBe(0);
    expect(router.recoverInterrupted()).toEqual({ requeued: 0, paused: 1, failed: 0, cancelled: 0 });
    expect(store.get(task.id)!.status).toBe("paused");

    await router.handle(msg(`/pisa resume ${task.id}`));
    await router.drainOnce();
    expect(calls).toEqual([{ resume: false }, { resume: true }]);
  });

  test("过程消息关闭时进度行只落会话，不转发", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const worker: WorkerRunner = {
      async run(task, workdir) {
        mkdirSync(join(stateDir, "progress"), { recursive: true });
        writeFileSync(
          join(stateDir, "progress", `${task.id}.jsonl`),
          '{"type":"session","sessionId":"s1"}\n{"type":"tool","tool":"bash","detail":"git status"}\n',
        );
        started.resolve();
        await gate.promise;
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(worker, undefined, { progressMs: 20, effectsMs: 20 });
    await router.handle(msg("/pisa 静默执行"));
    const task = store.recentTasks()[0]!;
    const drain = router.drainOnce();
    await started.promise;
    // 会话 id 由轮询落库；等到它就证明轮询跑过
    expect(await waitFor(() => store.get(task.id)!.sessionId === "s1")).toBe(true);
    // 再跑几个轮询周期确认不转发（否定断言需要一段观察窗口）
    await Bun.sleep(100);
    expect(channel.sent.some((s) => s.text.includes("🛠 git status"))).toBe(false);
    expect(store.get(task.id)!.sessionId).toBe("s1");
    gate.resolve();
    await drain;
  });

  test("过程消息开启时工具进度照常转发且不重复", async () => {
    cfg.notifications = { progress: true };
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const worker: WorkerRunner = {
      async run(task, workdir) {
        mkdirSync(join(stateDir, "progress"), { recursive: true });
        writeFileSync(
          join(stateDir, "progress", `${task.id}.jsonl`),
          '{"type":"session","sessionId":"s1"}\n{"type":"tool","tool":"bash","detail":"git status"}\n',
        );
        started.resolve();
        await gate.promise;
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(worker, undefined, { progressMs: 20, effectsMs: 20 });
    await router.handle(msg("/pisa 有声执行"));
    const task = store.recentTasks()[0]!;
    const drain = router.drainOnce();
    await started.promise;
    expect(await waitFor(() => channel.sent.some((s) => s.text.includes("🛠 git status")))).toBe(true);
    // 再跑几个轮询周期：同一行只转发一次
    await Bun.sleep(100);
    expect(channel.sent.filter((s) => s.text.includes("🛠 git status")).length).toBe(1);
    expect(store.get(task.id)!.sessionId).toBe("s1");
    gate.resolve();
    await drain;
  });

  test("resume 拒绝未中断、非本人、无工作副本的请求", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 待办"));
    const task = store.recentTasks()[0]!;

    // 还在排队，不是中断状态
    await router.handle(msg(`/pisa resume ${task.id}`));
    expect(channel.sent.at(-1)?.text).toContain("只有中断");
    expect(store.get(task.id)?.status).toBe("queued");

    // 置为 paused 但没有工作副本
    expect(store.claimQueued(task.id, Date.now(), `pisa/${task.id}`)).toBe(true);
    expect(store.transition(task.id, "paused")).toBe(true);

    await router.handle(msg(`/pisa resume ${task.id}`, { userId: "u2" }));
    expect(channel.sent.at(-1)?.text).toContain("原请求者");

    await router.handle(msg(`/pisa resume ${task.id}`));
    expect(channel.sent.at(-1)?.text).toContain("工作副本");
    expect(store.get(task.id)?.status).toBe("paused");

    // 私聊 /resume 走同一条恢复路径
    await router.handle(msg(`/resume ${task.id}`, { isDirect: true }));
    expect(channel.sent.at(-1)?.text).toContain("工作副本");
  });

  test("paused 的任务可以取消", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 待办"));
    const task = store.recentTasks()[0]!;
    expect(store.claimQueued(task.id, Date.now(), `pisa/${task.id}`)).toBe(true);
    expect(store.transition(task.id, "paused")).toBe(true);

    await router.handle(msg(`/pisa cancel ${task.id}`));
    expect(store.get(task.id)?.status).toBe("cancelled");
  });

  test("关停中 Worker 完成后任务保持 running，工作副本与分支保留", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const worker: WorkerRunner = {
      async run(_task, workdir): Promise<WorkerResult> {
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        started.resolve();
        await gate.promise;
        return { ok: true, summary: "改了 out.txt", exitCode: 0 };
      },
    };
    const router = build(worker);
    await router.handle(msg("/pisa 关停测试"));
    const task = store.recentTasks()[0]!;

    const drain = router.drainOnce();
    await started.promise;
    const stopping = router.stop();
    gate.resolve();
    await stopping;
    await drain;

    const after = store.get(task.id)!;
    expect(after.status).toBe("running");
    expect(existsSync(join(stateDir, "worktrees", task.id))).toBe(true);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", `pisa/${task.id}`]).code).toBe(0);
    expect(channel.sent.some((s) => s.text.includes("完成") || s.text.includes("失败"))).toBe(false);
  });

  test("stop() 之后不再调度新任务", async () => {
    const router = build(okWorker);
    await router.handle(msg("/pisa 排队任务"));
    const task = store.recentTasks()[0]!;

    await router.stop();
    expect(await router.drainOnce()).toBe(false);
    expect(store.get(task.id)?.status).toBe("queued");
    expect(existsSync(join(stateDir, "worktrees", task.id))).toBe(false);
  });

  describe("命令误触防护", () => {
    test("命令错拼不建任务，回复建议命令", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa stats"));

      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("/pisa status");
    });

    test("单英文词先要求确认，确认后建任务", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa refactor"));
      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("确认");

      await router.handle(msg("/pisa confirm"));
      const task = store.recentTasks()[0]!;
      expect(task.prompt).toBe("refactor");
    });

    test("待确认 10 分钟后失效", async () => {
      let now = 1_000_000;
      const router = build(okWorker, () => now);
      await router.handle(msg("/pisa refactor"));
      now += 10 * 60 * 1000 + 1;

      await router.handle(msg("/pisa confirm"));
      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("没有待确认");
    });

    test("没有待确认时 confirm 不建任务", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa confirm"));

      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("没有待确认");
    });

    test("等待确认时发别的命令视为放弃", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa refactor"));
      await router.handle(msg("/pisa 待办"));
      await router.handle(msg("/pisa confirm"));

      expect(store.recentTasks().map((t) => t.prompt)).toEqual(["待办"]);
    });

    test("中文正文直通建任务", async () => {
      const router = build(okWorker);
      await router.handle(msg("/pisa 修复"));

      expect(store.recentTasks()[0]?.prompt).toBe("修复");
    });

    test("私聊错拼斜杠命令给建议，不建任务", async () => {
      const router = build(okWorker);
      await router.handle(msg("/stats", { isDirect: true }));

      expect(store.recentTasks()).toHaveLength(0);
      expect(channel.sent.at(-1)?.text).toContain("/status");
    });
  });
});

describe("状态机", () => {
  const baseTask: Task = {
    id: "t0",
    source: "s",
    channel: "c",
    chatId: "c",
    requester: "u",
    repo: "demo",
    prompt: "p",
    status: "queued",
    branch: null,
    prUrl: null,
    sessionId: null,
    baseRef: null,
    context: null,
    replyPr: null,
    replyIssue: null,
    replyRepo: null,
    mode: "work",
    priority: "normal",
    queuePriority: "normal",
    summary: null,
    error: null,
    createdAt: 0,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
  };
  const task = (over: Partial<Task> & { id: string }): Task => ({ ...baseTask, ...over });

  test("非法跃迁被拒绝", () => {
    const store = new Store(":memory:");
    store.insertTask(task({ id: "t1" }));
    expect(store.transition("t1", "succeeded")).toBe(false);
    expect(store.transition("t1", "running")).toBe(true);
    expect(store.transition("t1", "running")).toBe(false);
    store.close();
  });

  test("running 可暂停再恢复，queued 不能直接暂停", () => {
    const store = new Store(":memory:");
    store.insertTask(task({ id: "t_run", status: "running" }));
    expect(store.transition("t_run", "paused")).toBe(true);
    expect(store.transition("t_run", "paused")).toBe(false);
    expect(store.transition("t_run", "running")).toBe(true);

    store.insertTask(task({ id: "t_queued" }));
    expect(store.transition("t_queued", "paused")).toBe(false);
    store.close();
  });

  test("暂停的任务可以放弃", () => {
    const store = new Store(":memory:");
    store.insertTask(task({ id: "t_pause", status: "running" }));
    expect(store.transition("t_pause", "paused")).toBe(true);
    expect(store.transition("t_pause", "cancelled")).toBe(true);
    expect(store.get("t_pause")?.status).toBe("cancelled");
    store.close();
  });
});

describe("执行器丢失与合并门禁", () => {
  const base = (id: string): Task => ({
    id,
    source: `seed:${id}`,
    channel: "fake",
    chatId: "c1",
    requester: "u1",
    repo: "demo",
    prompt: "x",
    status: "queued",
    branch: null,
    prUrl: null,
    sessionId: null,
    baseRef: null,
    context: null,
    replyPr: null,
    replyIssue: null,
    replyRepo: null,
    mode: "work",
    priority: "normal",
    queuePriority: "normal",
    summary: null,
    error: null,
    createdAt: 0,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
  });

  function mk() {
    const repo = makeRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "pisa-state-"));
    const cfg = makeCfg(repo, stateDir);
    const store = new Store(":memory:");
    const channel = new FakeChannel();
    const router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel });
    return { store, channel, router, stateDir, repo };
  }

  test("running 但没有执行器 → failed", () => {
    const { store, router } = mk();
    store.insertTask(base("t_orphan"));
    expect(store.claimQueued("t_orphan", Date.now() - 60_000, "pisa/t_orphan")).toBe(true);
    expect(router.reconcileOrphans()).toBe(1);
    expect(store.get("t_orphan")!.status).toBe("failed");
    store.close();
  });

  test("有 worktree 与会话 → paused", () => {
    const { store, router, stateDir } = mk();
    mkdirSync(join(stateDir, "worktrees", "t_resume"), { recursive: true });
    store.insertTask({ ...base("t_resume") });
    expect(store.claimQueued("t_resume", Date.now() - 60_000, "pisa/t_resume")).toBe(true);
    store.setSessionId("t_resume", "s1");
    expect(router.reconcileOrphans()).toBe(1);
    expect(store.get("t_resume")!.status).toBe("paused");
    store.close();
  });

  test("gc 清理已结束任务的分支", async () => {
    const { store, router, channel, repo } = mk();
    sh(["git", "-C", repo, "branch", "pisa/t_gc", "main"]);
    store.insertTask({ ...base("t_gc"), status: "queued", branch: "pisa/t_gc" });
    store.claimQueued("t_gc", Date.now() - 60_000, "pisa/t_gc");
    store.transition("t_gc", "failed", { endedAt: 1, error: "x" });
    await router.handle(msg("/pisa gc 0"));
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "pisa/t_gc"]).code).not.toBe(0);
    expect(channel.sent.at(-1)!.text).toContain("已清理");
  });

  test("过程消息默认关闭，可开关", async () => {
    const { router, channel } = mk();
    await router.handle(msg("/pisa verbose"));
    expect(channel.sent.at(-1)!.text).toContain("过程消息：关");
    await router.handle(msg("/pisa verbose on"));
    expect(channel.sent.at(-1)!.text).toContain("过程消息：开");
  });

  test("有任务在跑时拒绝合并", async () => {
    const { store, router, channel } = mk();
    store.insertTask({ ...base("t_done"), status: "succeeded", branch: "pisa/t_done", startedAt: 1, endedAt: 2 });
    (router as unknown as { active: Map<string, Promise<void>> }).active.set("busy", Promise.resolve());
    await router.handle(msg("/pisa merge t_done"));
    expect(channel.sent.at(-1)!.text).toContain("还有 1 个任务在执行");
    store.close();
  });
});

describe("交付未完成：超时、入队重试与对账", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let channel: FakeChannel;
  let cfg: Config;
  let clock: number;
  const now = () => clock;
  let bares: string[] = [];

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-delivery-state-"));
    store = new Store(":memory:");
    channel = new FakeChannel();
    cfg = makeCfg(repo, stateDir);
    cfg.delivery.push = true;
    cfg.delivery.timeoutSec = 0.2;
    clock = 1_000_000;
    bares = [];
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    for (const bare of bares) rmSync(bare, { recursive: true, force: true });
  });

  /** 本地裸仓库当 origin：推送要真的落地才能算交付完成；返回裸仓库路径 */
  function withRemote(): string {
    const bare = mkdtempSync(join(tmpdir(), "pisa-delivery-bare-"));
    bares.push(bare);
    expect(sh(["git", "init", "--bare", "-q", bare]).code).toBe(0);
    expect(sh(["git", "-C", repo, "remote", "add", "origin", bare]).code).toBe(0);
    return bare;
  }

  function build(deliverer: Deliverer, queue: EffectQueue) {
    return new Router({ cfg, store, worker: okWorker, deliverer, channel, effects: queue, now });
  }

  test("推送永不返回：任务在超时内结束、槽位释放、动作留在 outbox", async () => {
    withRemote();
    const hang = Promise.withResolvers<ExecResult>();
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(new GitDeliverer(cfg, { push: () => hang.promise }), queue);

    const t0 = Date.now();
    await router.handle(msg("/pisa 改一下 out.txt"));
    await router.drainOnce();

    const task = store.recentTasks(1)[0]!;
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(task.status).toBe("succeeded");
    expect(task.deliveryError).toBe("推送未完成，已入队重试");
    expect(router.slots().used).toBe(0);
    const row = store.effectRow("push", `${task.id}:pisa/${task.id}`)!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(store.effectsOf(task.id).some((e) => e.kind === "push")).toBe(false);
  });

  test("推送首轮失败不判任务失败；下一轮 flush 成功后补记账本", async () => {
    withRemote();
    let fail = true;
    const push = (workdir: string, branch: string, timeoutMs?: number) =>
      fail ? { code: 128, out: "", err: "网络断开" } : pushBranch(workdir, branch, timeoutMs);
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(new GitDeliverer(cfg, { push }), queue);

    await router.handle(msg("/pisa 改一下 out.txt"));
    await router.drainOnce();

    const task = store.recentTasks(1)[0]!;
    expect(task.status).toBe("succeeded");
    expect(task.deliveryError).toBe("推送未完成，已入队重试");
    expect(store.effectsOf(task.id).some((e) => e.kind === "push")).toBe(false);

    fail = false;
    clock += 60_000;
    expect(await queue.flush()).toEqual({ done: 1, failed: 0 });

    expect(store.effectRow("push", `${task.id}:pisa/${task.id}`)?.status).toBe("done");
    expect(store.effectsOf(task.id).map((e) => e.kind).sort()).toEqual(["branch", "push"]);
    expect(store.get(task.id)?.deliveryError).toBeNull();
  });

  test("重试耗尽：只提醒一次、看板带标记、对账列出任务与重试命令、行不再重试", async () => {
    withRemote();
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(new GitDeliverer(cfg, { push: () => ({ code: 128, out: "", err: "网络断开" }) }), queue);

    await router.handle(msg("/pisa 改一下 out.txt"));
    await router.drainOnce();
    const task = store.recentTasks(1)[0]!;

    for (let i = 0; i < 9; i += 1) {
      clock += 120_000;
      await queue.flush();
    }

    const row = store.effectRow("push", `${task.id}:pisa/${task.id}`)!;
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(10);
    const after = store.get(task.id)!;
    expect(after.status).toBe("succeeded");
    expect(after.deliveryError).toBe("推送失败，已停止重试");
    expect(channel.sent.filter((m) => m.text.includes("交付未完成")).length).toBe(1);
    expect(formatStatusBoard(store, router.slots())).toContain("交付未完成");
    expect(store.dueEffects(clock, ["push", "pr", "comment"])).toEqual([]);

    const findings = planReconcile({
      tasks: store.allTasks(),
      repos: [],
      worktrees: [],
      worktreeRoot: join(stateDir, "worktrees"),
    });
    const text = formatReconcile(
      { scope: null, scopeRecorded: true, findings, outcomes: null, tasks: 1, repos: 0 },
      cfg.trigger,
    );
    expect(text).toContain(task.id);
    expect(text).toContain(`${cfg.trigger} retry ${task.id}`);
  });

  test("进入交付前取消：不推送、不建 PR、远端无新分支", async () => {
    const bare = withRemote();
    cfg.delivery.pr = true;
    let prCalls = 0;
    const inner = new GitDeliverer(cfg, {
      push: () => ({ code: 0, out: "", err: "" }),
      findPr: () => ({ code: 1, out: "", err: "" }),
      hasGh: () => true,
      createPr: () => {
        prCalls += 1;
        return { code: 0, out: "https://github.com/o/r/pull/1", err: "" };
      },
    });
    const deliverer: Deliverer = {
      effectHandlers: () => inner.effectHandlers(),
      async deliver(task, workdir, repoCfg, effects, opts) {
        // 用户在交付开始时点了取消：这一轮不许再往外推
        store.requestCancel(task.id);
        return inner.deliver(task, workdir, repoCfg, effects, opts);
      },
    };
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(deliverer, queue);

    await router.handle(msg("/pisa 改一下 out.txt"));
    await router.drainOnce();

    const task = store.recentTasks(1)[0]!;
    expect(task.status).toBe("cancelled");
    expect(store.effectsOf(task.id).filter((e) => e.kind === "push" || e.kind === "pr")).toEqual([]);
    expect(store.effectRow("push", `${task.id}:pisa/${task.id}`)).toBeNull();
    expect(store.effectRow("pr", `${task.id}:pisa/${task.id}`)).toBeNull();
    expect(prCalls).toBe(0);
    expect(sh(["git", "--git-dir", bare, "rev-parse", "--verify", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("推送挂起期间取消：解析成功后不建 PR，任务为 cancelled", async () => {
    withRemote();
    cfg.delivery.pr = true;
    cfg.delivery.timeoutSec = 5;
    cfg.repos[0]!.remote = "git@github.com:o/r.git";
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ExecResult>();
    let prCalls = 0;
    const deliverer = new GitDeliverer(cfg, {
      push: () => {
        started.resolve();
        return release.promise;
      },
      findPr: () => ({ code: 1, out: "", err: "" }),
      hasGh: () => true,
      createPr: () => {
        prCalls += 1;
        return { code: 0, out: "https://github.com/o/r/pull/1", err: "" };
      },
    });
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(deliverer, queue);

    await router.handle(msg("/pisa 改一下 out.txt"));
    const run = router.drainOnce();
    await started.promise;
    const id = store.recentTasks(1)[0]!.id;
    await router.handle(msg(`${cfg.trigger} cancel ${id}`));
    expect(channel.sent.at(-1)?.text).toContain("取消中");

    release.resolve({ code: 0, out: "", err: "" });
    await run;

    expect(prCalls).toBe(0);
    expect(store.effectRow("pr", `${id}:pisa/${id}`)).toBeNull();
    expect(store.get(id)?.status).toBe("cancelled");
  });

  test("/pisa retry 补做终止的推送并清掉交付标记", async () => {
    withRemote();
    let fail = true;
    const push = (workdir: string, branch: string, timeoutMs?: number) =>
      fail ? { code: 128, out: "", err: "网络断开" } : pushBranch(workdir, branch, timeoutMs);
    const queue = new EffectQueue(store, { now, onError: () => {} });
    const router = build(new GitDeliverer(cfg, { push }), queue);

    await router.handle(msg("/pisa 改一下 out.txt"));
    await router.drainOnce();
    const task = store.recentTasks(1)[0]!;
    for (let i = 0; i < 9; i += 1) {
      clock += 120_000;
      await queue.flush();
    }
    expect(store.effectRow("push", `${task.id}:pisa/${task.id}`)?.status).toBe("failed");

    fail = false;
    await router.handle(msg(`${cfg.trigger} retry ${task.id}`));

    expect(store.effectRow("push", `${task.id}:pisa/${task.id}`)?.status).toBe("done");
    expect(store.effectsOf(task.id).map((e) => e.kind).sort()).toEqual(["branch", "push"]);
    expect(store.get(task.id)?.deliveryError).toBeNull();
    expect(channel.sent.at(-1)!.text).toContain("交付已补做");
  });
});

describe("生命周期回执：经 outbox 送达且只送一次", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let cfg: Config;
  let clock: number;
  const now = () => clock;
  let queue: EffectQueue;

  /** 可注入失败的通道：failText 命中时抛 429，成功时返回消息 id */
  class LossyChannel implements ChannelAdapter {
    name = "lossy";
    sent: string[] = [];
    attempts = 0;
    failText: string | null = null;
    async start(): Promise<void> {}
    async send(_chatId: string, text: string): Promise<{ messageId: string }> {
      this.attempts += 1;
      if (this.failText && text.includes(this.failText)) throw new Error("Telegram sendMessage: Too Many Requests");
      this.sent.push(text);
      return { messageId: `m${this.sent.length}` };
    }
    async stop(): Promise<void> {}
  }

  function build(channel: ChannelAdapter, worker: WorkerRunner = okWorker, intervals?: RouterIntervals) {
    return new Router({ cfg, store, worker, deliverer: new GitDeliverer(cfg), channel, effects: queue, now, intervals });
  }

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-lifecycle-state-"));
    store = new Store(":memory:");
    cfg = makeCfg(repo, stateDir);
    clock = 1_000_000;
    queue = new EffectQueue(store, { now, onError: () => {} });
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("首轮发不出去：回执留在 outbox，退避后补发且只发一次", async () => {
    const channel = new LossyChannel();
    channel.failText = "已接单";
    const router = build(channel);

    await router.handle(msg("/pisa 新建 out.txt"));
    await router.drainOnce();
    const task = store.recentTasks(1)[0]!;

    expect(task.status).toBe("succeeded");
    expect(channel.sent.some((t) => t.includes("已接单"))).toBe(false);
    const row = store.effectRow("notify", `${task.id}:accepted:0`)!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(store.effectRow("notify", `${task.id}:done:0`)?.status).toBe("done");

    channel.failText = null;
    clock += 2000;
    expect(await queue.flush()).toEqual({ done: 1, failed: 0 });
    expect(channel.sent.filter((t) => t.includes("已接单"))).toHaveLength(1);
    expect(store.effectRow("notify", `${task.id}:accepted:0`)?.status).toBe("done");

    // 同一 key 再执行只拿缓存结果，不再发送
    await queue.exec("notify", `${task.id}:accepted:0`, task.id, { taskId: task.id, chatId: "c1", text: "重复" });
    expect(channel.sent.filter((t) => t.includes("已接单"))).toHaveLength(1);
  });

  test("状态落库后、发送前崩溃：重启补发一次，同一 key 挡住重复投递", async () => {
    const crashed = new LossyChannel();
    // 完成回执发不出去：任务状态照常落库，行留在 outbox 等重启补发
    crashed.failText = "完成";
    const router = build(crashed);
    await router.handle(msg("/pisa 新建 out.txt"));
    const task = store.recentTasks(1)[0]!;

    await router.drainOnce();
    expect(store.get(task.id)?.status).toBe("succeeded");
    expect(crashed.sent.some((t) => t.includes(`${task.id} 完成`))).toBe(false);
    expect(store.effectRow("notify", `${task.id}:done:0`)?.status).toBe("pending");

    // 重启：新的队列与通道，同一个库
    const restarted = new LossyChannel();
    queue = new EffectQueue(store, { now, onError: () => {} });
    build(restarted);
    clock += 2000;
    expect(await queue.flush()).toEqual({ done: 1, failed: 0 });
    expect(restarted.sent.filter((t) => t.includes(`${task.id} 完成`))).toHaveLength(1);

    expect(await queue.flush()).toEqual({ done: 0, failed: 0 });
    expect(restarted.sent.filter((t) => t.includes(`${task.id} 完成`))).toHaveLength(1);
    expect(store.effectRow("notify", `${task.id}:done:0`)?.status).toBe("done");
  });

  /** 命中 hangText 的第一次发送永不返回：模拟网络半开时回执挂住 */
  class HangChannel implements ChannelAdapter {
    name = "hang";
    sent: string[] = [];
    hangText: string | null = null;
    private gate = Promise.withResolvers<{ messageId: string }>();
    async start(): Promise<void> {}
    async send(_chatId: string, text: string): Promise<{ messageId: string }> {
      if (this.hangText && text.includes(this.hangText)) {
        this.hangText = null;
        return this.gate.promise;
      }
      this.sent.push(text);
      return { messageId: `m${this.sent.length}` };
    }
    async stop(): Promise<void> {}
  }

  test("回执处理器永挂：任务在截止时间内收尾、槽位释放、下一轮照常领新任务", async () => {
    queue = new EffectQueue(store, { now, onError: () => {}, handlerTimeoutMs: 50 });
    const channel = new HangChannel();
    channel.hangText = "完成";
    const router = build(channel);

    const t0 = Date.now();
    await router.handle(msg("/pisa 新建 out.txt"));
    const task = store.recentTasks(1)[0]!;
    await router.drainOnce();

    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(store.get(task.id)?.status).toBe("succeeded");
    expect(router.slots().used).toBe(0);
    // 回执留在 outbox 等退避重试，没有把任务槽位一起占死
    const row = store.effectRow("notify", `${task.id}:done:0`)!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);

    await router.handle(msg("/pisa 再建 out.txt"));
    await router.drainOnce();
    expect(store.recentTasks(1)[0]!.status).toBe("succeeded");
    expect(router.slots().used).toBe(0);
  });

  test("过程消息不进队列：outbox 只有生命周期回执，总消息条数不变", async () => {
    cfg.notifications = { progress: true };
    const channel = new LossyChannel();
    const gate = Promise.withResolvers<void>();
    const worker: WorkerRunner = {
      async run(task, workdir) {
        mkdirSync(join(stateDir, "progress"), { recursive: true });
        writeFileSync(
          join(stateDir, "progress", `${task.id}.jsonl`),
          '{"type":"session","sessionId":"s1"}\n{"type":"tool","tool":"bash","detail":"git status"}\n',
        );
        await gate.promise;
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    const router = build(channel, worker, { progressMs: 20 });
    await router.handle(msg("/pisa 有声执行"));
    const task = store.recentTasks(1)[0]!;
    const drain = router.drainOnce();

    const deadline = Date.now() + 8000;
    while (!channel.sent.some((t) => t.includes("🛠 git status")) && Date.now() < deadline) await Bun.sleep(20);
    gate.resolve();
    await drain;

    expect(channel.sent.filter((t) => t.includes("🛠 git status"))).toHaveLength(1);
    const keys = (store.db.query("SELECT key FROM effects WHERE task_id = ?").all(task.id) as Array<{ key: string }>)
      .map((r) => r.key)
      .sort();
    expect(keys).toEqual([`${task.id}:accepted:0`, `${task.id}:done:0`]);
    // 接单 / 开始执行 / 一条进度 / 完成，与改动前一致
    expect(channel.sent).toHaveLength(4);
  });

  /** 每轮 Worker 停在闸门上：测试按信号推进，不轮询，也不压真实时钟 */
  interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason?: unknown) => void;
  }
  function gatedWorker(rounds: number): {
    worker: WorkerRunner;
    gates: Deferred[];
    entered: Array<Promise<void>>;
  } {
    const gates = Array.from({ length: rounds }, () => Promise.withResolvers<void>());
    const entered = Array.from({ length: rounds }, () => Promise.withResolvers<void>());
    let started = 0;
    const worker: WorkerRunner = {
      async run(_task, workdir) {
        const round = started++;
        entered[round]!.resolve();
        await gates[round]!.promise;
        writeFileSync(join(workdir, `out${round + 1}.txt`), "hi\n");
        return { ok: true, summary: "ok", exitCode: 0 };
      },
    };
    return { worker, gates, entered: entered.map((e) => e.promise) };
  }

  function notifyKeys(taskId: string): string[] {
    return (
      store.db.query("SELECT key FROM effects WHERE kind = 'notify' AND task_id = ? ORDER BY key").all(taskId) as Array<{
        key: string;
      }>
    ).map((r) => r.key);
  }

  test("放回队列后再取消：两次回执都送达，同一代次内不重复", async () => {
    const { worker, gates, entered } = gatedWorker(2);
    const channel = new LossyChannel();
    const router = build(channel, worker);
    await router.handle(msg("/pisa 两轮任务"));
    const task = store.recentTasks(1)[0]!;

    // 第一轮：运行中被放回队列；drain 循环会接着领取第二轮
    const draining = router.drainOnce();
    await entered[0]!;
    expect(store.get(task.id)?.status).toBe("running");
    expect((await router.requeueTask(task.id)).ok).toBe(true);
    gates[0]!.resolve();
    await entered[1]!;
    expect(store.get(task.id)?.status).toBe("running");
    expect(channel.sent.filter((t) => t.includes("已停止并放回队列"))).toHaveLength(1);

    // 第二轮：运行中被取消
    await router.handle(msg(`/pisa cancel ${task.id}`));
    gates[1]!.resolve();
    await draining;
    expect(store.get(task.id)?.status).toBe("cancelled");
    expect(channel.sent.filter((t) => t.includes("已取消"))).toHaveLength(1);

    // 接单(第 0 代) / 放回队列(第 1 代) / 取消(第 1 代)：三条键各不相同
    const keys = notifyKeys(task.id);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);

    // 同一代次内重复 lifecycle 只发一次
    const sentBefore = channel.sent.length;
    await queue.exec("notify", keys[1]!, task.id, { taskId: task.id, chatId: "c1", text: "重复" });
    expect(channel.sent).toHaveLength(sentBefore);
  });

  test("取消后放回队列再取消：第二次取消照常回执", async () => {
    const { worker, gates, entered } = gatedWorker(2);
    const channel = new LossyChannel();
    const router = build(channel, worker);
    await router.handle(msg("/pisa 两轮取消"));
    const task = store.recentTasks(1)[0]!;

    const first = router.drainOnce();
    await entered[0]!;
    await router.handle(msg(`/pisa cancel ${task.id}`));
    gates[0]!.resolve();
    await first;
    expect(store.get(task.id)?.status).toBe("cancelled");
    expect(channel.sent.filter((t) => t.includes("已取消"))).toHaveLength(1);

    expect((await router.requeueTask(task.id)).ok).toBe(true);
    expect(store.get(task.id)?.status).toBe("queued");

    const second = router.drainOnce();
    await entered[1]!;
    await router.handle(msg(`/pisa cancel ${task.id}`));
    gates[1]!.resolve();
    await second;
    expect(store.get(task.id)?.status).toBe("cancelled");

    expect(channel.sent.filter((t) => t.includes("已取消"))).toHaveLength(2);
    const cancelled = notifyKeys(task.id).filter((k) => k.includes(":cancelled"));
    expect(cancelled).toHaveLength(2);
    expect(new Set(cancelled).size).toBe(2);
  });
});

describe("终态收尾：单一 settle", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let channel: FakeChannel;
  let cfg: Config;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-settle-state-"));
    store = new Store(":memory:");
    channel = new FakeChannel();
    cfg = makeCfg(repo, stateDir);
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** 收尾后的同一组事实：磁盘资源、账本、终态回执 */
  function facts(id: string) {
    const effects = store.effectsOf(id);
    return {
      worktreeGone: !existsSync(join(stateDir, "worktrees", id)),
      worktreeRows: effects.filter((e) => e.kind === "worktree"),
      branchRows: effects.filter((e) => e.kind === "branch"),
      unfinished: store.unfinishedEffects(id),
      receipts: channel.sent.filter((s) => /^(已取消|失败|✅)/.test(s.text) && s.text.includes(id)),
    };
  }

  /** 交付替身：按场景返回取消或抛错；推送/PR 处理器不该被执行 */
  function stubDeliverer(deliver: Deliverer["deliver"]): Deliverer {
    return {
      deliver,
      effectHandlers: () => ({
        push: async () => {
          throw new Error("不应推送");
        },
        pr: async () => {
          throw new Error("不应建 PR");
        },
      }),
    };
  }

  async function runOnce(worker: WorkerRunner, deliverer: Deliverer = new GitDeliverer(cfg)): Promise<Task> {
    const router = new Router({ cfg, store, worker, deliverer, channel });
    await router.handle(msg("/pisa 收尾"));
    await router.drainOnce();
    return store.recentTasks(1)[0]!;
  }

  test("成功：删工作副本、分支账本保留、恰好一条完成回执", async () => {
    const task = await runOnce(okWorker);

    expect(task.status).toBe("succeeded");
    const f = facts(task.id);
    expect(f.worktreeGone).toBe(true);
    expect(f.worktreeRows).toEqual([]);
    // 分支是交付成果，账本保留供 rewind 删除（docs/specs/013）
    expect(f.branchRows.map((e) => e.target)).toEqual([`pisa/${task.id}`]);
    expect(f.unfinished).toBe(0);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.text.startsWith(`✅ ${task.id} 完成`)).toBe(true);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `pisa/${task.id}`]).code).toBe(0);
  });

  test("Worker 失败：工作副本、自建分支与账本一起回收，一条失败回执", async () => {
    const failing: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return { ok: false, summary: "", error: "编译失败", exitCode: 1 };
      },
    };
    const task = await runOnce(failing);

    expect(task.status).toBe("failed");
    expect(task.error).toContain("编译失败");
    const f = facts(task.id);
    expect(f.worktreeGone).toBe(true);
    expect([...f.worktreeRows, ...f.branchRows]).toEqual([]);
    expect(f.unfinished).toBe(0);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.text.startsWith(`失败 · ${task.id}`)).toBe(true);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("Worker 取消：与失败同一条 settle，一条取消回执", async () => {
    const cancelling: WorkerRunner = {
      async run(): Promise<WorkerResult> {
        return { ok: false, summary: "", error: "任务已取消", exitCode: 130 };
      },
    };
    const task = await runOnce(cancelling);

    expect(task.status).toBe("cancelled");
    const f = facts(task.id);
    expect(f.worktreeGone).toBe(true);
    expect([...f.worktreeRows, ...f.branchRows]).toEqual([]);
    expect(f.unfinished).toBe(0);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.text).toBe(`已取消 · ${task.id}`);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("交付阶段取消：回收已建资源，一条取消回执", async () => {
    const deliverer = stubDeliverer(async (t) => {
      store.requestCancel(t.id);
      return { files: [], pushed: false, blocked: [], cancelled: true };
    });
    const task = await runOnce(okWorker, deliverer);

    expect(task.status).toBe("cancelled");
    const f = facts(task.id);
    expect(f.worktreeGone).toBe(true);
    expect([...f.worktreeRows, ...f.branchRows]).toEqual([]);
    expect(f.unfinished).toBe(0);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.text).toBe(`已取消 · ${task.id}`);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `pisa/${task.id}`]).code).not.toBe(0);
  });

  test("交付抛异常：回收已建资源，一条失败回执", async () => {
    const deliverer = stubDeliverer(async () => {
      throw new Error("交付爆炸");
    });
    const task = await runOnce(okWorker, deliverer);

    expect(task.status).toBe("failed");
    expect(task.error).toBe("交付爆炸");
    const f = facts(task.id);
    expect(f.worktreeGone).toBe(true);
    expect([...f.worktreeRows, ...f.branchRows]).toEqual([]);
    expect(f.unfinished).toBe(0);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.text.startsWith(`失败 · ${task.id}`)).toBe(true);
    expect(sh(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `pisa/${task.id}`]).code).not.toBe(0);
  });
});
