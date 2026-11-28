import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, type WebDeps } from "../src/web";
import type { ChannelAdapter, DeliveryReceipt, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { sh } from "../src/git";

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

const okWorker: WorkerRunner = {
  async run(_task, workdir): Promise<WorkerResult> {
    writeFileSync(join(workdir, "out.txt"), "hi\n");
    return { ok: true, summary: "改了 out.txt", exitCode: 0 };
  },
};

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-web-repo-"));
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

const TOKEN = "abc123";

interface BoardResponse {
  ok: boolean;
  daemon: { alive: boolean; ageMs: number | null };
  slots: { concurrency: number; humanReserve: number; capacity: number; used: number; normalUsed: number; humanUsed: number; free: number };
  counts: Record<string, number>;
  repos: string[];
  repo: string | null;
  running: Array<{ id: string; prompt: string; statusLabel: string; stage: string; stageLabel: string }>;
  queued: Array<{ id: string; prompt: string; stage: string; queueReason: string }>;
  finished: Array<{ id: string; statusLabel: string; stage: string }>;
}

interface LivenessResponse {
  ok: boolean;
  uptimeSec: number;
}

interface HealthResponse {
  ok: boolean;
  uptimeSec: number;
  queue: number;
  running: number;
  last24h: {
    finished: number;
    succeeded: number;
    failed: number;
    successRate: number | null;
    durationSamples: number;
    p50Ms: number | null;
    p95Ms: number | null;
  };
  repos: Array<{ repo: string; running: number; queued: number; finished24h: number }>;
  daemon: { alive: boolean; ageMs: number | null };
}

interface DetailResponse {
  ok: boolean;
  task: { id: string; prompt: string; duration: string; branch: string | null; stage: string; stageLabel: string };
  effects: Array<{ kind: string; target: string }>;
  logTail: string[];
}

interface DispatchResponse {
  ok: boolean;
  taskId: string | null;
  message: string;
  error?: string;
}

interface ActionResponse {
  ok: boolean;
  status: string | null;
  message: string;
}

interface MetricsResponse {
  ok: boolean;
  hours: number;
  from: number;
  to: number;
  summary: { finished: number; successRate: number | null; p50Ms: number | null };
  buckets: Array<{ start: number; finished: number; successRate: number | null; p50Ms: number | null; queueDepth: number; running: number }>;
}

interface RestartInfo {
  supervised: boolean;
  endpoint: string;
  command: string;
}

interface ConfigResponse {
  ok: boolean;
  path: string;
  trigger: string;
  whitelist: { users: string[]; repos: string[] };
  repos: Array<{ alias: string; path: string; baseBranch?: string; enabled: boolean; gitRepo: boolean }>;
  worker: {
    adapter: string;
    command: string;
    concurrency: number;
    timeoutSec: number;
    verifyTimeoutSec: number;
    envAllow: string[];
    extraArgs: string[];
  };
  delivery: { push: boolean; pr: boolean; commitName: string; commitEmail: string };
  channels: { cli: boolean; telegram: { enabled: boolean; tokenEnv: string; proxy: string } };
  web: { enabled: boolean; port: number; tokenEnv: string; userId: string; chatId: string };
  webhook: { enabled: boolean; port: number; tokenEnv: string; chatId: string; userId: string };
  github: { enabled: boolean; intervalSec: number; tokenEnv: string; review: { enabled: boolean }; repos: unknown[] };
  scheduler: { chatId: string; userId: string };
  schedules: Array<{ id: string; cron: string; prompt: string; repo?: string; enabled?: boolean }>;
  proactive: { keywords: { enabled: boolean }; probe: { enabled: boolean } };
  retentionDays: number;
  activeRepo: { alias: string; path: string; baseBranch: string; gitRepo: boolean } | null;
  schedulerConfigured: boolean;
  restart: RestartInfo;
}

interface AuditResponse {
  ok: boolean;
  file: string;
  entries: Array<{ ts: number; actor: string; action: string; target: string; ok: boolean; detail: string | null }>;
}

interface RewindPreviewResponse {
  ok: boolean;
  merge: string;
  actions: Array<{ kind: string; label: string }>;
  irreversible: string[];
  notes: string[];
  text: string;
  error?: string;
}

interface RewindExecResponse {
  ok: boolean;
  status: string | null;
  results: Array<{ label: string; ok: boolean; error: string | null }>;
  message: string;
}

describe("web 控制台", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let down: FakeChannel;
  let bus: ReplyBus;
  let cfg: Config;
  let router: Router;
  let app: (req: Request) => Promise<Response>;
  let configFile: string;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-web-state-"));
    store = new Store(":memory:");
    down = new FakeChannel();
    bus = new ReplyBus("web", down);
    cfg = makeCfg(repo, stateDir);
    router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: bus });
    configFile = join(stateDir, "pisa.config.json");
    const deps: WebDeps = { cfg, store, router, bus, token: TOKEN, configPath: configFile };
    app = createWebApp(deps);
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** 直接落一条任务，构造看板与非法状态场景 */
  function seedTask(over: Partial<Task> & { id: string }): Task {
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

  const auth = { authorization: `Bearer ${TOKEN}` };

  function call(path: string, init: RequestInit = {}): Promise<Response> {
    return app(new Request(`http://127.0.0.1:8787${path}`, init));
  }

  function post(path: string, body?: unknown): Promise<Response> {
    return call(path, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  describe("鉴权", () => {
    test("无凭证 401", async () => {
      for (const [path, method] of [
        ["/ui", "GET"],
        ["/api/tasks", "GET"],
        ["/api/tasks", "POST"],
      ] as const) {
        const res = await call(path, { method, body: method === "POST" ? "{}" : undefined });
        expect(res.status).toBe(401);
      }
      expect(store.recentTasks()).toHaveLength(0);
    });

    test("错误 token 401", async () => {
      const res = await call("/api/tasks", { headers: { authorization: "Bearer wrong" } });
      expect(res.status).toBe(401);
    });

    test("Bearer、专用头、cookie 三种凭证都放行", async () => {
      const variants: Array<Record<string, string>> = [auth, { "x-pisa-token": TOKEN }, { cookie: `pisa_web=${TOKEN}` }];
      for (const headers of variants) {
        const res = await call("/api/tasks", { headers });
        expect(res.status).toBe(200);
      }
    });

    test("/ui?token= 只做一次交换：下发 cookie 后跳转到无参数地址", async () => {
      const res = await call(`/ui?token=${TOKEN}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/ui");
      const cookie = res.headers.get("set-cookie");
      expect(cookie).toContain(`pisa_web=${TOKEN}`);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      const page = await call("/ui", { headers: { cookie: `pisa_web=${TOKEN}` } });
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toContain("pisa 控制台");
    });

    test("query token 不是 API 凭证", async () => {
      for (const path of ["/api/tasks", "/state", "/api/config"]) {
        const res = await call(`${path}?token=${TOKEN}`);
        expect(res.status).toBe(401);
      }
      const viaHeader = await call("/api/tasks", { headers: { "x-pisa-token": TOKEN } });
      expect(viaHeader.status).toBe(200);
    });

    test("无效的 query token 不能换 cookie", async () => {
      const res = await call("/ui?token=wrong");
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    test("/ 跳转到 /ui，地址里不带 token", async () => {
      const res = await call(`/?token=${TOKEN}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/ui");
      expect(res.headers.get("set-cookie")).toContain(`pisa_web=${TOKEN}`);
    });

    test("不支持的方法 405", async () => {
      const res = await call("/api/tasks", { method: "PUT", headers: auth });
      expect(res.status).toBe(405);
    });
  });

  describe("看板", () => {
    test("三组任务、计数与仓库筛选", async () => {
      seedTask({ id: "t_queue", status: "queued", prompt: "排队中" });
      seedTask({ id: "t_run", status: "running", startedAt: 1000, prompt: "跑着" });
      seedTask({ id: "t_ok", status: "succeeded", endedAt: 2000, prompt: "完成" });
      seedTask({ id: "t_other", status: "queued", repo: "other", prompt: "别的仓库" });
      store.beat();

      const res = await call("/api/tasks", { headers: auth });
      const body = (await res.json()) as BoardResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.repos).toEqual(["demo"]);
      expect(body.daemon.alive).toBe(true);
      expect(body.counts.running).toBe(1);
      expect(body.counts.queued).toBe(2);
      expect(body.slots).toEqual({
        concurrency: 1,
        humanReserve: 1,
        capacity: 2,
        normalUsed: 1,
        humanUsed: 0,
        used: 1,
        free: 1,
      });
      expect(body.queued.every((t) => t.queueReason === "等待普通槽位（普通 1/1 已用，人工保留 1 个）")).toBe(true);
      expect(body.running.map((t) => t.id)).toEqual(["t_run"]);
      expect(body.running[0]!.statusLabel).toBe("运行中");
      expect(body.running[0]!.stage).toBe("working");
      expect(body.running[0]!.stageLabel).toBe("执行中");
      expect(body.queued.map((t) => t.id).sort()).toEqual(["t_other", "t_queue"]);
      expect(body.queued.every((t) => t.stage === "working/queued")).toBe(true);
      expect(body.finished.map((t) => t.id)).toEqual(["t_ok"]);
      expect(body.finished[0]!.stage).toBe("idle");

      const filtered = (await (await call("/api/tasks?repo=demo", { headers: auth })).json()) as BoardResponse;
      expect(filtered.repo).toBe("demo");
      expect(filtered.queued.map((t) => t.id)).toEqual(["t_queue"]);
    });

    test("详情带 prompt、字段与日志尾部", async () => {
      const task = seedTask({ id: "t_detail", status: "queued", prompt: "看日志" });
      // insertTask 不写 started_at，时间戳只能经状态跃迁设置
      store.transition(task.id, "running", { startedAt: Date.now() - 5000 });
      mkdirSync(join(stateDir, "logs"), { recursive: true });
      writeFileSync(
        join(stateDir, "logs", `${task.id}.log`),
        [
          JSON.stringify({ ts: 1_700_000_000_000, stage: "worker", msg: "开始执行" }),
          JSON.stringify({ ts: 1_700_000_001_000, stage: "deliver", msg: "推送完成" }),
          "不是 JSON 的行",
        ].join("\n") + "\n",
      );

      const res = await call(`/api/tasks/${task.id}`, { headers: auth });
      const body = (await res.json()) as DetailResponse;
      expect(res.status).toBe(200);
      expect(body.task.prompt).toBe("看日志");
      expect(body.task.stage).toBe("working");
      expect(body.task.stageLabel).toBe("执行中");
      expect(body.task.duration).toMatch(/^\d+s$/);
      expect(body.logTail).toHaveLength(3);
      expect(body.logTail[0]).toMatch(/^\d{2}:\d{2}:\d{2} worker 开始执行$/);
      expect(body.logTail[1]).toContain("deliver 推送完成");
      expect(body.logTail[2]).toBe("不是 JSON 的行");

      const missing = await call("/api/tasks/t_missing", { headers: auth });
      expect(missing.status).toBe(404);
    });
  });

  describe("健康检查", () => {
    /** insertTask 不写时间戳：这里直接把结束时间落库，构造 24h 窗口内的样本 */
    function seedFinished(id: string, status: "succeeded" | "failed", startedAt: number, endedAt: number): void {
      seedTask({ id, status, repo: "demo", createdAt: startedAt });
      store.db.query("UPDATE tasks SET started_at = ?, ended_at = ? WHERE id = ?").run(startedAt, endedAt, id);
    }

    test("无 token 只拿到存活信息", async () => {
      const now = Date.now();
      seedTask({ id: "t_queue", status: "queued" });
      seedTask({ id: "t_run", status: "running", startedAt: now - 10_000 });
      store.beat();

      const res = await call("/health");
      const body = (await res.json()) as LivenessResponse;
      expect(res.status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(["ok", "uptimeSec"]);
      expect(body.ok).toBe(true);
      expect(body.uptimeSec).toBeGreaterThanOrEqual(0);
    });

    test("完整快照带 token 才可读取", async () => {
      const now = Date.now();
      seedTask({ id: "t_queue", status: "queued" });
      seedTask({ id: "t_run", status: "running", startedAt: now - 10_000 });
      seedFinished("t_ok", "succeeded", now - 60_000, now - 30_000);
      seedFinished("t_bad", "failed", now - 45_000, now - 35_000);
      seedTask({ id: "t_other", status: "running", repo: "other", startedAt: now - 5_000 });
      store.beat();

      const res = await call("/api/health", { headers: { "x-pisa-token": TOKEN } });
      const body = (await res.json()) as HealthResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.uptimeSec).toBeGreaterThanOrEqual(0);
      expect(body.queue).toBe(1);
      expect(body.running).toBe(2);
      expect(body.daemon.alive).toBe(true);
      expect(body.last24h.finished).toBe(2);
      expect(body.last24h.succeeded).toBe(1);
      expect(body.last24h.failed).toBe(1);
      expect(body.last24h.successRate).toBe(0.5);
      expect(body.last24h.durationSamples).toBe(2);
      // 耗时 30s 与 10s：最近邻分位 p50 取第 1 个，p95 取第 2 个
      expect(body.last24h.p50Ms).toBe(10_000);
      expect(body.last24h.p95Ms).toBe(30_000);
      expect(body.repos).toEqual([
        { repo: "demo", running: 1, queued: 1, finished24h: 2 },
        { repo: "other", running: 1, queued: 0, finished24h: 0 },
      ]);
    });

    test("完整快照缺少 token 返回 401", async () => {
      const res = await call("/api/health");
      expect(res.status).toBe(401);
      const body = (await res.json()) as LivenessResponse;
      expect(body.ok).toBe(false);
    });

    test("配置内没有任务的仓库也出现在视图里", async () => {
      store.beat();
      const body = (await (await call("/api/health", { headers: { "x-pisa-token": TOKEN } })).json()) as HealthResponse;
      expect(body.repos).toEqual([{ repo: "demo", running: 0, queued: 0, finished24h: 0 }]);
      expect(body.last24h.finished).toBe(0);
      expect(body.last24h.successRate).toBeNull();
      expect(body.last24h.p50Ms).toBeNull();
    });

    test("心跳过期时 ok 为 false 且返回 503", async () => {
      const live = await call("/health");
      expect(live.status).toBe(503);
      const liveness = (await live.json()) as LivenessResponse;
      expect(liveness.ok).toBe(false);

      const full = await call("/api/health", { headers: { "x-pisa-token": TOKEN } });
      const body = (await full.json()) as HealthResponse;
      expect(full.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.daemon.ageMs).toBeNull();
    });

    test("只接受 GET", async () => {
      const res = await call("/health", { method: "POST", body: "{}" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");

      const full = await call("/api/health", {
        method: "POST",
        headers: { "x-pisa-token": TOKEN },
        body: "{}",
      });
      expect(full.status).toBe(405);
      expect(full.headers.get("allow")).toBe("GET");
    });
  });

  describe("派活", () => {
    test("落库为排队任务并返回任务号", async () => {
      const res = await post("/api/tasks", { prompt: "修复登录跳转", confirm: true });
      const body = (await res.json()) as DispatchResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.taskId).toBeTruthy();

      const task = store.get(body.taskId!)!;
      expect(task.status).toBe("queued");
      expect(task.prompt).toBe("修复登录跳转");
      expect(task.requester).toBe("u1");
      expect(task.channel).toBe("web");
      expect(task.repo).toBe("demo");
      // 回执被总线收走，没有漏到真实通道
      expect(down.sent).toHaveLength(0);
    });

    test("空 prompt 400，不落库", async () => {
      const res = await post("/api/tasks", { prompt: "   ", confirm: true });
      expect(res.status).toBe(400);
      expect(store.recentTasks()).toHaveLength(0);
    });

    test("指定仓库", async () => {
      const res = await post("/api/tasks", { prompt: "换个仓库", repo: "demo", confirm: true });
      const body = (await res.json()) as DispatchResponse;
      expect(body.taskId).toBeTruthy();
      expect(store.get(body.taskId!)!.repo).toBe("demo");
    });

    test("单英文词不被误触防护拦下", async () => {
      const res = await post("/api/tasks", { prompt: "refactor", confirm: true });
      const body = (await res.json()) as DispatchResponse;
      expect(res.status).toBe(200);
      expect(body.taskId).toBeTruthy();
      expect(store.get(body.taskId!)!.status).toBe("queued");
    });
  });

  describe("取消", () => {
    test("排队任务直接取消", async () => {
      seedTask({ id: "t_cancel", status: "queued" });
      const res = await post("/api/tasks/t_cancel/cancel", { confirm: true });
      const body = (await res.json()) as ActionResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.status).toBe("cancelled");
      expect(store.get("t_cancel")!.status).toBe("cancelled");
    });

    test("他人任务也能取消（web 用 token 认证，不再校验原请求者）", async () => {
      seedTask({ id: "t_other_user", status: "queued", requester: "someone-else" });
      const res = await post("/api/tasks/t_other_user/cancel", { confirm: true });
      expect(res.status).toBe(200);
      expect(store.get("t_other_user")!.status).toBe("cancelled");
    });

    test("任务不存在返回 404", async () => {
      const res = await post("/api/tasks/t_missing/cancel", { confirm: true });
      const body = (await res.json()) as ActionResponse;
      expect(res.status).toBe(404);
      expect(body.ok).toBe(false);
      expect(body.message).toContain("找不到任务");
    });
  });

  describe("合并", () => {
    async function finishedTask(): Promise<string> {
      const body = (await (await post("/api/tasks", { prompt: "新建 out.txt", confirm: true })).json()) as DispatchResponse;
      await router.drainOnce();
      return body.taskId!;
    }

    test("缺少 confirm 时 400，且不动主干", async () => {
      const id = await finishedTask();
      const res = await post(`/api/tasks/${id}/merge`, {});
      expect(res.status).toBe(400);
      expect(sh(["git", "-C", repo, "cat-file", "-e", "main:out.txt"]).code).not.toBe(0);
    });

    test("二次确认后快进合并并记副作用", async () => {
      const supervised = process.env.PISA_SUPERVISED;
      delete process.env.PISA_SUPERVISED;
      try {
        const id = await finishedTask();
        const res = await post(`/api/tasks/${id}/merge`, { confirm: true });
        const body = (await res.json()) as ActionResponse;
        expect(res.status).toBe(200);
        expect(body.ok).toBe(true);
        expect(store.effectsOf(id).some((e) => e.kind === "merge")).toBe(true);
        expect(sh(["git", "-C", repo, "cat-file", "-e", "main:out.txt"]).code).toBe(0);
        const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
        expect(audit.entries.at(-1)).toMatchObject({ action: "merge", target: id, ok: true });
      } finally {
        if (supervised !== undefined) process.env.PISA_SUPERVISED = supervised;
      }
    });

    test("未成功的任务合并失败", async () => {
      seedTask({ id: "t_queued_merge", status: "queued" });
      const res = await post("/api/tasks/t_queued_merge/merge", { confirm: true });
      expect(res.status).toBe(409);
      expect(store.effectsOf("t_queued_merge")).toHaveLength(0);
    });
  });
  describe("写操作确认与审计", () => {
    test("派活缺少 confirm 时 400 且不落库", async () => {
      const res = await post("/api/tasks", { prompt: "没确认" });
      expect(res.status).toBe(400);
      expect(store.recentTasks()).toHaveLength(0);
    });

    test("取消缺少 confirm 时 400 且不动任务", async () => {
      seedTask({ id: "t_no_confirm", status: "queued" });
      const res = await post("/api/tasks/t_no_confirm/cancel", {});
      expect(res.status).toBe(400);
      expect(store.get("t_no_confirm")!.status).toBe("queued");
    });

    test("派活与取消都写审计，带操作者与结果", async () => {
      const dispatched = (await (await post("/api/tasks", { prompt: "修个 bug", confirm: true })).json()) as DispatchResponse;
      await post(`/api/tasks/${dispatched.taskId}/cancel`, { confirm: true });

      const body = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(body.ok).toBe(true);
      expect(body.file).toBe(join(stateDir, "audit.log"));
      expect(body.entries.map((e) => e.action)).toEqual(["dispatch", "cancel"]);
      expect(body.entries[0]).toMatchObject({ actor: "u1", target: dispatched.taskId, ok: true, detail: "修个 bug" });
      expect(body.entries[1]).toMatchObject({ action: "cancel", target: dispatched.taskId, ok: true });

      const lines = readFileSync(join(stateDir, "audit.log"), "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect((JSON.parse(lines[1]!) as { action: string }).action).toBe("cancel");
    });

    test("审计条数按 limit 截取最近几条", async () => {
      for (const prompt of ["一", "二", "三"]) await post("/api/tasks", { prompt, confirm: true });
      const body = (await (await call("/api/audit?limit=2", { headers: auth })).json()) as AuditResponse;
      expect(body.entries).toHaveLength(2);
      expect(body.entries.map((e) => e.detail)).toEqual(["二", "三"]);
    });
  });

  describe("指标", () => {
    test("按小时出桶，并给出成功率、耗时与队列深度", async () => {
      const HOUR = 3_600_000;
      const hourStart = Math.floor(Date.now() / HOUR) * HOUR;
      // 两条已完成落在上一小时，一排队一运行在末桶起点可见
      seedTask({ id: "t_m_done", status: "queued" });
      store.transition("t_m_done", "running", { startedAt: hourStart - 40_000 });
      store.transition("t_m_done", "succeeded", { endedAt: hourStart - 30_000 });
      seedTask({ id: "t_m_fail", status: "queued" });
      store.transition("t_m_fail", "running", { startedAt: hourStart - 120_000 });
      store.transition("t_m_fail", "failed", { endedAt: hourStart - 100_000 });
      seedTask({ id: "t_m_queue", status: "queued" });
      seedTask({ id: "t_m_run", status: "queued" });
      store.transition("t_m_run", "running", { startedAt: hourStart - 5_000 });

      const body = (await (await call("/api/metrics?hours=2", { headers: auth })).json()) as MetricsResponse;
      expect(body.ok).toBe(true);
      expect(body.hours).toBe(2);
      expect(body.buckets).toHaveLength(2);
      expect(body.buckets[0]!.start).toBe(hourStart - HOUR);
      expect(body.buckets[1]!.start).toBe(hourStart);
      expect(body.summary.finished).toBe(2);
      expect(body.summary.successRate).toBe(0.5);
      expect(body.summary.p50Ms).toBe(10_000);
      expect(body.buckets[0]!.finished).toBe(2);
      expect(body.buckets[0]!.successRate).toBe(0.5);
      expect(body.buckets[1]!.finished).toBe(0);
      // 末桶起点：一个在排队，一个已在跑；已结束的都不算
      expect(body.buckets[1]!.queueDepth).toBe(1);
      expect(body.buckets[1]!.running).toBe(1);
    });

    test("hours 越界被夹到 1 到 168，非法值回落 24", async () => {
      const read = async (query: string) => ((await (await call(`/api/metrics${query}`, { headers: auth })).json()) as MetricsResponse).hours;
      expect(await read("?hours=0")).toBe(1);
      expect(await read("?hours=999")).toBe(168);
      expect(await read("?hours=abc")).toBe(24);
      expect((await call("/api/metrics", { method: "POST", body: "{}", headers: auth })).status).toBe(405);
    });
  });

  describe("配置", () => {
    function fullPatch() {
      return {
        trigger: "!do",
        whitelist: { users: ["u1"], repos: ["demo"] },
        repos: [{ alias: "demo", path: repo, baseBranch: "main", remote: "origin" }],
        worker: {
          adapter: "omp",
          command: "omp",
          concurrency: 3,
          timeoutSec: 900,
          verifyTimeoutSec: 300,
          envAllow: ["PATH", "HOME"],
        },
        delivery: { push: true, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
        channels: { cli: true, telegram: { enabled: false, tokenEnv: "PISA_TELEGRAM_TOKEN", proxy: "" } },
        web: { enabled: true, port: 8787, tokenEnv: "PISA_WEB_TOKEN", userId: "u1", chatId: "web" },
        webhook: { enabled: false, port: 8799, tokenEnv: "PISA_WEBHOOK_TOKEN", chatId: "c1", userId: "u1" },
        github: { enabled: false, intervalSec: 120, tokenEnv: "GH_TOKEN", review: { enabled: true }, repos: [] },
        scheduler: { chatId: "c1", userId: "u1" },
        schedules: [{ id: "nightly", cron: "0 3 * * *", prompt: "夜间回归", repo: "demo", enabled: true }],
        proactive: {
          keywords: { enabled: false, words: ["挂了"], cooldownSec: 600, chatId: "", userId: "", prompt: "" },
          probe: { enabled: false, command: "", intervalSec: 300, cooldownSec: 1800, chatId: "", userId: "", repo: "", prompt: "" },
        },
        retentionDays: 14,
      };
    }

    test("没有配置文件时返回默认投影", async () => {
      const body = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
      expect(body.ok).toBe(true);
      expect(body.path).toBe(configFile);
      expect(body.trigger).toBe("/pisa");
      expect(body.repos).toEqual([]);
      expect(body.activeRepo).toBeNull();
      expect(body.schedules).toEqual([]);
      expect(body.worker.concurrency).toBe(2);
      expect(body.worker.verifyTimeoutSec).toBe(600);
      expect(body.delivery.commitName).toBe("pisa");
      expect(body.channels.cli).toBe(true);
      expect(body.web.port).toBe(8787);
      expect(body.webhook.port).toBe(8799);
      expect(body.github.intervalSec).toBe(120);
      expect(body.retentionDays).toBe(30);
      expect(body.schedulerConfigured).toBe(false);
      expect(body.restart.supervised).toBe(false);
      expect(body.restart.endpoint).toBe("/api/restart");
      expect(body.restart.command).toContain("x-pisa-token");
    });

    test("仓库投影标出启用状态与当前迭代仓库", async () => {
      const other = makeRepo();
      try {
        writeFileSync(
          configFile,
          JSON.stringify({
            repos: [
              { alias: "demo", path: repo },
              { alias: "other", path: other },
            ],
            whitelist: { users: ["u1"], repos: ["other"] },
          }),
        );
        const body = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
        expect(body.repos.map((r) => [r.alias, r.enabled, r.gitRepo])).toEqual([
          ["demo", false, true],
          ["other", true, true],
        ]);
        expect(body.activeRepo).toMatchObject({ alias: "other", path: other, baseBranch: "main" });
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    test("保存缺少 confirm 时 400 且不写文件", async () => {
      const res = await call("/api/config", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ patch: fullPatch() }),
      });
      expect(res.status).toBe(400);
      expect(existsSync(configFile)).toBe(false);
    });

    test("校验失败 400，返回全部错误且不动文件", async () => {
      writeFileSync(configFile, JSON.stringify({ whitelist: { users: ["u1"], repos: ["demo"] } }));
      const before = readFileSync(configFile, "utf8");
      const patch = fullPatch();
      const res = await post("/api/config", {
        confirm: true,
        patch: {
          ...patch,
          repos: [{ alias: "demo", path: stateDir }],
          whitelist: { users: ["u1"], repos: ["demo"] },
          worker: { ...patch.worker, concurrency: 0 },
          schedules: [{ id: "x", cron: "bad", prompt: "" }],
        },
      });
      const body = (await res.json()) as { ok: boolean; errors: string[] };
      expect(res.status).toBe(400);
      expect(body.ok).toBe(false);
      const text = body.errors.join("\n");
      expect(text).toContain("repos[0].path 不是 git 仓库");
      expect(text).toContain("worker.concurrency");
      expect(text).toContain("schedules[0].cron");
      expect(readFileSync(configFile, "utf8")).toBe(before);
      expect(existsSync(`${configFile}.bak`)).toBe(false);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "config.save", ok: false });
    });

    test("保存全部配置段、备份上一版并按新值回读", async () => {
      writeFileSync(
        configFile,
        JSON.stringify({
          worker: { extraArgs: ["--yolo"], envAllow: ["PATH"] },
          whitelist: { users: ["u1"], repos: ["demo"] },
          stateDir: "/var/pisa",
        }),
      );
      const before = readFileSync(configFile, "utf8");
      const res = await post("/api/config", { confirm: true, patch: fullPatch() });
      const body = (await res.json()) as {
        ok: boolean;
        saved: boolean;
        restartRequired: boolean;
        message: string;
        path: string;
        backup: string;
        changed: string[];
        restart: RestartInfo;
      };
      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        ok: true,
        saved: true,
        restartRequired: true,
        path: configFile,
        backup: `${configFile}.bak`,
      });
      expect(body.message).toContain("重启 pisa 后生效");
      expect(body.changed).toContain("repos");
      expect(body.changed).toContain("proactive");
      expect(readFileSync(`${configFile}.bak`, "utf8")).toBe(before);

      const saved = JSON.parse(readFileSync(configFile, "utf8")) as {
        trigger: string;
        worker: Record<string, unknown>;
        whitelist: { repos: string[] };
        delivery: unknown;
        channels: unknown;
        web: unknown;
        webhook: unknown;
        github: unknown;
        scheduler: unknown;
        proactive: unknown;
        retentionDays: number;
        stateDir: string;
      };
      expect(saved.trigger).toBe("!do");
      expect(saved.worker).toMatchObject({
        adapter: "omp",
        command: "omp",
        concurrency: 3,
        timeoutSec: 900,
        verifyTimeoutSec: 300,
        envAllow: ["PATH", "HOME"],
        extraArgs: ["--yolo"],
      });
      expect(saved.whitelist.repos).toEqual(["demo"]);
      expect(saved.delivery).toEqual({ push: true, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" });
      expect(saved.scheduler).toEqual({ chatId: "c1", userId: "u1" });
      expect(saved.retentionDays).toBe(14);
      expect(saved.stateDir).toBe("/var/pisa");

      const view = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
      expect(view.repos[0]).toMatchObject({ alias: "demo", path: repo, enabled: true, gitRepo: true });
      expect(view.activeRepo).toMatchObject({ alias: "demo", path: repo });
      expect(view.schedules).toEqual(fullPatch().schedules);
      expect(view.worker.concurrency).toBe(3);
      expect(view.trigger).toBe("!do");
      expect(view.retentionDays).toBe(14);
      expect(view.schedulerConfigured).toBe(true);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "config.save", ok: true, target: configFile });
    });

    test("仓库停用后不再出现在派活仓库列表", async () => {
      writeFileSync(
        configFile,
        JSON.stringify({
          whitelist: { users: ["u1"], repos: ["demo"] },
          repos: [{ alias: "demo", path: repo }],
        }),
      );
      const body = (await (await call("/api/tasks", { headers: auth })).json()) as BoardResponse;
      expect(body.repos).toEqual(["demo"]);

      const patch = fullPatch();
      patch.whitelist = { users: ["u1"], repos: [] };
      const res = await post("/api/config", { confirm: true, patch });
      expect(res.status).toBe(400);
      const problem = (await res.json()) as { errors: string[] };
      expect(problem.errors.join("\n")).toContain("至少要启用一个仓库");
    });
  });

  describe("重启入口", () => {
    test("未在看护模式下拒绝重启并留痕", async () => {
      const res = await post("/api/restart", { confirm: true });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { ok: boolean; error: string; restart: RestartInfo };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("PISA_SUPERVISED");
      expect(body.restart.supervised).toBe(false);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "restart", ok: false });
    });

    test("缺少 confirm 时 400", async () => {
      expect((await post("/api/restart", {})).status).toBe(400);
    });

    test("看护模式下调用重启回调", async () => {
      vi.useFakeTimers();
      try {
        let called = false;
        const app2 = createWebApp({
          cfg,
          store,
          router,
          bus,
          token: TOKEN,
          configPath: configFile,
          supervised: true,
          restartPisa: () => {
            called = true;
          },
        });
        const res = await app2(
          new Request("http://127.0.0.1:8787/api/restart", {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify({ confirm: true }),
          }),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; restarting: boolean; restart: RestartInfo };
        expect(body).toMatchObject({ ok: true, restarting: true });
        expect(body.restart.supervised).toBe(true);
        expect(called).toBe(false);
        vi.advanceTimersByTime(150);
        expect(called).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("页面", () => {
    test("配置中心与重启入口在页面上，脚本可解析，且不回显 token", async () => {
      const res = await call("/ui", { headers: auth });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      for (const marker of ["配置中心", "当前迭代仓库", "重启 pisa", "envAllow", "GitHub", "主动发现"]) {
        expect(html).toContain(marker);
      }
      expect(html).not.toContain(TOKEN);
      const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
      expect(script).toContain("loadConfigForm()");
      expect(() => new Function(script)).not.toThrow();
      // 脚本引用的每个 id 都必须在页面里存在：漏一个就是运行时 null
      const ids = new Set([...html.matchAll(/id="([\w-]+)"/g)].map((match) => match[1] as string));
      const used = new Set(
        [...script.matchAll(/(?:getElementById|field)\('([\w-]+)'\)/g)].map((match) => match[1] as string),
      );
      expect(used.size).toBeGreaterThan(20);
      expect([...used].filter((id) => !ids.has(id))).toEqual([]);
    });
  });


  describe("撤销", () => {
    test("没有副作用时预览为空并可直接标记撤销", async () => {
      seedTask({ id: "t_rew_plain", status: "succeeded", endedAt: 1000 });

      const preview = (await (await call("/api/tasks/t_rew_plain/rewind", { headers: auth })).json()) as RewindPreviewResponse;
      expect(preview.ok).toBe(true);
      expect(preview.merge).toBe("none");
      expect(preview.actions).toEqual([]);
      expect(preview.text).toContain("没有可撤销的副作用");

      const res = await post("/api/tasks/t_rew_plain/rewind", { confirm: true });
      const body = (await res.json()) as RewindExecResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.status).toBe("rewound");
      expect(body.message).toContain("没有需要执行的撤销动作");

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "rewind", target: "t_rew_plain", ok: true });

      const again = await call("/api/tasks/t_rew_plain/rewind", { headers: auth });
      expect(again.status).toBe(409);
      expect(((await again.json()) as RewindPreviewResponse).error).toContain("已撤销");
    });

    test("执行缺少 confirm 时 400，任务状态不变", async () => {
      seedTask({ id: "t_rew_confirm", status: "succeeded", endedAt: 1000 });
      const res = await post("/api/tasks/t_rew_confirm/rewind", {});
      expect(res.status).toBe(400);
      expect(store.get("t_rew_confirm")!.status).toBe("succeeded");
    });

    test("预览列出待执行动作，确认后真的删掉本地分支", async () => {
      sh(["git", "-C", repo, "branch", "pisa/t_rew_branch"]);
      seedTask({ id: "t_rew_branch", status: "succeeded", branch: "pisa/t_rew_branch", endedAt: 1000 });
      store.effect("t_rew_branch", "branch", "pisa/t_rew_branch");

      const preview = (await (await call("/api/tasks/t_rew_branch/rewind", { headers: auth })).json()) as RewindPreviewResponse;
      expect(preview.actions.map((a) => a.kind)).toEqual(["delete-local-branch"]);
      expect(preview.actions[0]!.label).toContain("pisa/t_rew_branch");

      const res = await post("/api/tasks/t_rew_branch/rewind", { confirm: true });
      const body = (await res.json()) as RewindExecResponse;
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.results).toHaveLength(1);
      expect(body.results[0]!.ok).toBe(true);
      expect(sh(["git", "-C", repo, "branch", "--list", "pisa/t_rew_branch"]).out.trim()).toBe("");
      expect(store.get("t_rew_branch")!.status).toBe("rewound");
      expect(store.effectsOf("t_rew_branch")).toHaveLength(0);
    });

    test("未结束的任务预览返回冲突", async () => {
      seedTask({ id: "t_rew_running", status: "running", startedAt: 1000 });
      const res = await call("/api/tasks/t_rew_running/rewind", { headers: auth });
      expect(res.status).toBe(409);
      expect(((await res.json()) as RewindPreviewResponse).error).toContain("还没结束");
    });
  });

  describe("任务动作：两个前缀同一张表", () => {
    interface Probe {
      status: number;
      keys: string[];
    }

    async function probe(prefix: string, action: string, id: string, method: "GET" | "POST", body: unknown): Promise<Probe> {
      const res =
        method === "GET" ? await call(`${prefix}/${id}/${action}`, { headers: auth }) : await post(`${prefix}/${id}/${action}`, body);
      const payload = (await res.json()) as Record<string, unknown>;
      return { status: res.status, keys: Object.keys(payload).sort() };
    }

    const cases: Array<{
      action: string;
      status: number;
      method: "GET" | "POST";
      body: unknown;
      seed: (id: string) => Partial<Task> & { id: string };
    }> = [
      { action: "cancel", status: 200, method: "POST", body: { confirm: true }, seed: (id) => ({ id, status: "queued" }) },
      { action: "stop", status: 200, method: "POST", body: { confirm: true }, seed: (id) => ({ id, status: "queued" }) },
      {
        action: "retry",
        status: 409,
        method: "POST",
        body: { confirm: true },
        seed: (id) => ({ id, status: "succeeded", endedAt: 1000 }),
      },
      { action: "merge", status: 409, method: "POST", body: { confirm: true }, seed: (id) => ({ id, status: "queued" }) },
      {
        action: "rewind",
        status: 200,
        method: "GET",
        body: undefined,
        seed: (id) => ({ id, status: "succeeded", endedAt: 1000 }),
      },
      {
        action: "rewind",
        status: 400,
        method: "POST",
        body: {},
        seed: (id) => ({ id, status: "succeeded", endedAt: 1000 }),
      },
      {
        action: "priority",
        status: 200,
        method: "POST",
        body: { confirm: true, priority: "high" },
        seed: (id) => ({ id, status: "queued" }),
      },
      { action: "requeue", status: 200, method: "POST", body: { confirm: true }, seed: (id) => ({ id, status: "paused" }) },
      {
        action: "start",
        status: 409,
        method: "POST",
        body: { confirm: true },
        seed: (id) => ({ id, status: "succeeded", endedAt: 1000 }),
      },
    ];

    for (const item of cases) {
      test(`${item.method} ${item.action} → ${item.status}：两个前缀同码同字段`, async () => {
        const suffix = item.method.toLowerCase();
        const apiId = `t_api_${item.action}_${suffix}`;
        const ticketId = `t_ticket_${item.action}_${suffix}`;
        seedTask(item.seed(apiId));
        seedTask(item.seed(ticketId));

        const api = await probe("/api/tasks", item.action, apiId, item.method, item.body);
        const ticket = await probe("/tickets", item.action, ticketId, item.method, item.body);
        expect(api.status).toBe(item.status);
        expect(ticket.status).toBe(item.status);
        expect(ticket.keys).toEqual(api.keys);
      });
    }

    test("未知动作 405、给出允许列表且不动任务", async () => {
      seedTask({ id: "t_unknown", status: "queued" });
      for (const prefix of ["/api/tasks", "/tickets"]) {
        const res = await post(`${prefix}/t_unknown/bogus`, { confirm: true });
        expect(res.status).toBe(405);
        const body = (await res.json()) as { ok: boolean; actions: string[] };
        expect(body.ok).toBe(false);
        expect([...body.actions].sort()).toEqual(["cancel", "merge", "priority", "requeue", "retry", "rewind", "start", "stop"]);
        expect(store.get("t_unknown")!.status).toBe("queued");
      }
    });

    test("缺少 confirm 时两个前缀都 400", async () => {
      for (const prefix of ["/api/tasks", "/tickets"]) {
        seedTask({ id: `t_no_confirm_${prefix.split("/")[1]}`, status: "queued" });
        const id = `t_no_confirm_${prefix.split("/")[1]}`;
        expect((await post(`${prefix}/${id}/stop`, {})).status).toBe(400);
        expect(store.get(id)!.status).toBe("queued");
      }
    });
  });
});
