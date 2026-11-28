import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, type WebDeps } from "../src/web";
import { createWorktree, sh } from "../src/git";
import type { ChannelAdapter, DeliveryReceipt, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";

class FakeChannel implements ChannelAdapter {
  name = "fake";
  sent: Array<{ chatId: string; text: string }> = [];
  async start(): Promise<void> {}
  async send(chatId: string, text: string): Promise<DeliveryReceipt> {
    this.sent.push({ chatId, text });
    return { messageId: String(this.sent.length) };
  }
  async stop(): Promise<void> {}
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-mgmt-repo-"));
  sh(["git", "init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(["git", "-C", dir, "add", "-A"]);
  sh(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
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
    web: { ...DEFAULT_WEB, enabled: true, userId: "u1", chatId: "web" },
    stateDir,
  };
}

const TOKEN = "mgmt-token";

interface StateBody {
  ok: boolean;
  daemon: { alive: boolean };
  slots: { concurrency: number; capacity: number; free: number };
  counts: Record<string, number>;
  total: number;
  queued: Array<{ id: string; queueReason: string }>;
  executor: { paused: boolean };
  restartRequired: boolean;
  uptimeSec: number;
  configPath: string;
}

interface TicketBody {
  ok: boolean;
  ticket: { id: string; status: string; stage: string; statusLabel: string };
  effects: Array<{ kind: string }>;
  logTail: string[];
}

interface RetryBody {
  ok: boolean;
  ticket: { id: string; status: string } | null;
  retriedFrom: string;
  resumed: boolean;
  message: string;
}

interface ActionBody {
  ok: boolean;
  status: string | null;
  message?: string;
  error?: string;
}

describe("管理 API", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let cfg: Config;
  let router: Router;
  let app: (req: Request) => Promise<Response>;
  let workerCalls: string[];

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-mgmt-state-"));
    store = new Store(":memory:");
    cfg = makeCfg(repo, stateDir);
    workerCalls = [];
    const worker: WorkerRunner = {
      async run(task, workdir): Promise<WorkerResult> {
        workerCalls.push(task.id);
        writeFileSync(join(workdir, "out.txt"), "hi\n");
        return { ok: true, summary: "改了 out.txt", exitCode: 0 };
      },
    };
    const bus = new ReplyBus("web", new FakeChannel());
    router = new Router({
      cfg,
      store,
      worker,
      deliverer: new GitDeliverer(cfg),
      channel: bus,
    });
    const deps: WebDeps = { cfg, store, router, bus, token: TOKEN, configPath: join(stateDir, "pisa.config.json") };
    app = createWebApp(deps);
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function seed(over: Partial<Task> & { id: string }): Task {
    const { id, ...rest } = over;
    const task: Task = {
      id,
      source: `seed:${id}`,
      channel: "fake",
      chatId: "web",
      requester: "u1",
      repo: "demo",
      prompt: "既有任务",
      status: "queued",
      branch: null,
      prUrl: null,
      sessionId: null,
      baseRef: null,
      context: null,
      replyPr: null,
      replyIssue: null,
      replyRepo: null,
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

  const header = { "x-pisa-token": TOKEN };

  function call(path: string, init: RequestInit = {}): Promise<Response> {
    return app(new Request(`http://127.0.0.1:8787${path}`, init));
  }

  function get(path: string, headers: Record<string, string> = header): Promise<Response> {
    return call(path, { headers });
  }

  function post(path: string, body?: unknown): Promise<Response> {
    return call(path, {
      method: "POST",
      headers: { ...header, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  describe("鉴权", () => {
    test("无 token、查询参数与 cookie 都不能访问管理路由", async () => {
      const variants: Array<Record<string, string>> = [{}, { cookie: `pisa_web=${TOKEN}` }];
      for (const headers of variants) {
        const res = await call("/state", { headers });
        expect(res.status).toBe(401);
      }
      const query = await call(`/state?token=${TOKEN}`);
      expect(query.status).toBe(401);
      expect(store.recentTasks()).toHaveLength(0);
    });

    test("请求头 token 与 Bearer 放行，查询参数在 /api 仍可用", async () => {
      expect((await get("/state")).status).toBe(200);
      expect((await get("/state", { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
      expect((await call(`/api/tasks?token=${TOKEN}`)).status).toBe(200);
    });

    test("管理路由不支持的方法返回 405", async () => {
      const res = await call("/state", { method: "PUT", headers: header });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    });
  });

  describe("状态与票据", () => {
    test("GET /state 汇总守护进程、槽位、执行器与重启标记", async () => {
      seed({ id: "t_q", status: "queued", prompt: "排队" });
      seed({ id: "t_run", status: "running", startedAt: 1000 });
      store.beat();

      const res = await get("/state");
      const body = (await res.json()) as StateBody;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.daemon.alive).toBe(true);
      expect(body.executor.paused).toBe(false);
      expect(body.restartRequired).toBe(false);
      expect(body.counts.queued).toBe(1);
      expect(body.counts.running).toBe(1);
      expect(body.total).toBe(2);
      expect(body.queued.map((t) => t.id)).toEqual(["t_q"]);
      expect(body.queued[0]!.queueReason).toBe("等待普通槽位（普通 1/1 已用，人工保留 1 个）");
      expect(body.configPath).toBe(join(stateDir, "pisa.config.json"));
    });

    test("GET /tickets/:id 返回投影、副作用与日志尾部", async () => {
      seed({ id: "t_detail", status: "queued", prompt: "看详情" });
      mkdirSync(join(stateDir, "logs"), { recursive: true });
      writeFileSync(
        join(stateDir, "logs", "t_detail.log"),
        `${JSON.stringify({ ts: 1_700_000_000_000, stage: "worker", msg: "开始执行" })}\n不是 JSON 的行\n`,
      );

      const res = await get("/tickets/t_detail");
      const body = (await res.json()) as TicketBody;
      expect(res.status).toBe(200);
      expect(body.ticket.id).toBe("t_detail");
      expect(body.ticket.status).toBe("queued");
      expect(body.ticket.statusLabel).toBe("排队");
      expect(body.effects).toEqual([]);
      expect(body.logTail).toHaveLength(2);
      expect(body.logTail[0]).toContain("worker 开始执行");
      expect(body.logTail[1]).toBe("不是 JSON 的行");

      expect((await get("/tickets/t_missing")).status).toBe(404);
    });

    test("配置文件晚于进程启动时 restartRequired=true", async () => {
      const configFile = join(stateDir, "pisa.config.json");
      writeFileSync(configFile, "{}");
      const future = Date.now() + 60_000;
      utimesSync(configFile, future / 1000, future / 1000);
      const res = await get("/state");
      const body = (await res.json()) as StateBody;
      expect(body.restartRequired).toBe(true);
    });
  });

  describe("执行器暂停", () => {
    test("暂停后不认领排队任务，恢复后继续", async () => {
      seed({ id: "t_run_me", status: "queued", prompt: "跑我" });

      const paused = await post("/executor/pause", { paused: true });
      expect(paused.status).toBe(200);
      expect(await paused.json()).toEqual({ ok: true, executor: { paused: true } });
      expect(store.getMeta("executor.paused")).toBe("1");

      expect(await router.drainOnce()).toBe(false);
      expect(store.get("t_run_me")!.status).toBe("queued");
      expect(workerCalls).toEqual([]);

      const state = (await (await get("/state")).json()) as StateBody;
      expect(state.executor.paused).toBe(true);

      expect((await (await post("/executor/pause", { paused: false })).json())).toEqual({
        ok: true,
        executor: { paused: false },
      });
      expect(await router.drainOnce()).toBe(true);
      expect(store.get("t_run_me")!.status).toBe("succeeded");
      expect(workerCalls).toEqual(["t_run_me"]);
    });

    test("省略 paused 时切换状态", async () => {
      expect(await (await post("/executor/pause", {})).json()).toEqual({ ok: true, executor: { paused: true } });
      expect(await (await post("/executor/pause", {})).json()).toEqual({ ok: true, executor: { paused: false } });
    });
  });

  describe("停止与重试", () => {
    test("POST /tickets/:id/stop 取消排队任务，终态拒绝", async () => {
      seed({ id: "t_stop", status: "queued" });
      const res = await post("/tickets/t_stop/stop");
      const body = (await res.json()) as ActionBody;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.status).toBe("cancelled");
      expect(store.get("t_stop")!.status).toBe("cancelled");

      seed({ id: "t_done", status: "succeeded" });
      const refused = await post("/tickets/t_done/stop");
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as ActionBody).ok).toBe(false);
    });

    test("POST /tickets/:id/retry 对 failed 任务新建排队任务", async () => {
      seed({ id: "t_fail", status: "failed", prompt: "重试我", error: "编译失败", endedAt: 1 });
      const res = await post("/tickets/t_fail/retry");
      const body = (await res.json()) as RetryBody;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.retriedFrom).toBe("t_fail");
      expect(body.resumed).toBe(false);
      expect(body.ticket?.id).not.toBe("t_fail");
      expect(body.ticket?.status).toBe("queued");

      const tasks = store.listTasks();
      expect(tasks).toHaveLength(2);
      expect(tasks.find((t) => t.id === body.ticket?.id)?.prompt).toBe("重试我");
    });

    test("POST /tickets/:id/retry 恢复 paused 任务", async () => {
      const task = seed({ id: "t_pause", status: "queued", prompt: "恢复我" });
      const branch = `pisa/${task.id}`;
      expect(store.claimQueued(task.id, Date.now(), branch)).toBe(true);
      expect(createWorktree(repo, join(stateDir, "worktrees", task.id), branch).code).toBe(0);
      store.setSessionId(task.id, "sess-1");
      expect(store.transition(task.id, "paused")).toBe(true);

      const res = await post("/tickets/t_pause/retry");
      const body = (await res.json()) as RetryBody;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.resumed).toBe(true);

      // resume 是异步启动，等执行器收尾
      await router.drainOnce();
      expect(store.get("t_pause")!.status).toBe("succeeded");
    });

    test("排队与不存在的任务不能重试", async () => {
      seed({ id: "t_queued", status: "queued" });
      expect((await post("/tickets/t_queued/retry")).status).toBe(409);
      expect((await post("/tickets/t_missing/retry")).status).toBe(404);
    });
  });

  describe("审计", () => {
    test("重试、停止与暂停都留痕", async () => {
      seed({ id: "t_audit", status: "queued" });
      await post("/tickets/t_audit/stop");
      await post("/executor/pause", { paused: true });
      seed({ id: "t_fail", status: "failed", endedAt: 1 });
      await post("/tickets/t_fail/retry");

      const res = await get("/api/audit?limit=20");
      const body = (await res.json()) as { entries: Array<{ action: string; target: string; ok: boolean }> };
      expect(body.entries.map((e) => e.action)).toEqual(expect.arrayContaining(["cancel", "executor.pause", "retry"]));
      expect(body.entries.find((e) => e.action === "retry")?.target).toBe("t_fail");
    });
  });
});
