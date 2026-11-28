import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, type WebDeps } from "../src/web";
import { WEB_UI } from "../src/web-ui";
import { WEB_CONFIG_UI } from "../src/web-config-ui";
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

interface ConfigResponse {
  ok: boolean;
  path: string;
  trigger: string;
  dmWithoutTrigger: boolean;
  whitelist: { users: string[]; repos: string[] };
  repos: Array<{ alias: string; path: string; baseBranch?: string; enabled: boolean }>;
  worker: {
    adapter: string;
    command: string;
    concurrency: number;
    timeoutSec: number;
    verifyTimeoutSec: number;
    extraArgs: string[];
    envAllow: string[];
  };
  schedules: Array<{ id: string; cron: string; prompt: string; repo?: string; enabled?: boolean }>;
  delivery: { push: boolean; pr: boolean; commitName: string; commitEmail: string };
  channels: { cli: boolean; telegram: { enabled: boolean; tokenEnv: string; proxy: string } };
  web: { enabled: boolean; port: number; tokenEnv: string; userId: string; chatId: string };
  webhook: { enabled: boolean; port: number; tokenEnv: string; chatId: string; userId: string };
  github: { enabled: boolean; intervalSec: number; tokenEnv: string; reviewEnabled: boolean; repos: Array<{ repo: string; chatId: string; userId: string }> };
  scheduler: { chatId: string; userId: string };
  proactive: Record<string, unknown>;
  retentionDays: number;
  activeRepo: { alias: string; path: string; baseBranch: string; remote: string | null } | null;
  restart: { available: boolean; command: string };
  runningTasks: number;
  schedulerConfigured: boolean;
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
    const deps: WebDeps = {
      cfg,
      store,
      router,
      bus,
      token: TOKEN,
      configPath: configFile,
      repoProbe: (path) => !path.includes("not-git"),
    };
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

    test("/ui?token= 下发 cookie 并返回页面", async () => {
      const res = await call(`/ui?token=${TOKEN}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("set-cookie")).toContain(`pisa_web=${TOKEN}`);
      expect(res.headers.get("set-cookie")).toContain("HttpOnly");
      expect(await res.text()).toContain("pisa 控制台");
    });

    test("/ 跳转到 /ui 并保留 token", async () => {
      const res = await call(`/?token=${TOKEN}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`/ui?token=${TOKEN}`);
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

    test("无需 token 即可读取健康快照", async () => {
      const now = Date.now();
      seedTask({ id: "t_queue", status: "queued" });
      seedTask({ id: "t_run", status: "running", startedAt: now - 10_000 });
      seedFinished("t_ok", "succeeded", now - 60_000, now - 30_000);
      seedFinished("t_bad", "failed", now - 45_000, now - 35_000);
      seedTask({ id: "t_other", status: "running", repo: "other", startedAt: now - 5_000 });
      store.beat();

      const res = await call("/health");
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

    test("配置内没有任务的仓库也出现在视图里", async () => {
      store.beat();
      const body = (await (await call("/health")).json()) as HealthResponse;
      expect(body.repos).toEqual([{ repo: "demo", running: 0, queued: 0, finished24h: 0 }]);
      expect(body.last24h.finished).toBe(0);
      expect(body.last24h.successRate).toBeNull();
      expect(body.last24h.p50Ms).toBeNull();
    });

    test("心跳过期时 ok 为 false 且返回 503", async () => {
      const body = (await (await call("/health")).json()) as HealthResponse;
      expect(body.ok).toBe(false);
      expect(body.daemon.ageMs).toBeNull();
      expect((await call("/health")).status).toBe(503);
    });

    test("只接受 GET", async () => {
      const res = await call("/health", { method: "POST", body: "{}" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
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

    test("任务不存在返回冲突", async () => {
      const res = await post("/api/tasks/t_missing/cancel", { confirm: true });
      const body = (await res.json()) as ActionResponse;
      expect(res.status).toBe(409);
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
    const patch = {
      repos: [{ alias: "demo", path: "/srv/demo", baseBranch: "main", enabled: true }],
      worker: { adapter: "omp", command: "omp", concurrency: 3, timeoutSec: 900 },
      schedules: [{ id: "nightly", cron: "0 3 * * *", prompt: "夜间回归", repo: "demo", enabled: true }],
    };

    test("没有配置文件时返回默认投影", async () => {
      const body = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
      expect(body.ok).toBe(true);
      expect(body.path).toBe(configFile);
      expect(body.repos).toEqual([]);
      expect(body.schedules).toEqual([]);
      expect(body.worker.concurrency).toBe(2);
      expect(body.worker.verifyTimeoutSec).toBe(600);
      expect(body.trigger).toBe("/pisa");
      expect(body.whitelist).toEqual({ users: [], repos: [] });
      expect(body.web.port).toBe(8787);
      expect(body.webhook.port).toBe(8799);
      expect(body.github.tokenEnv).toBe("GH_TOKEN");
      expect(body.retentionDays).toBe(30);
      expect(body.activeRepo).toMatchObject({ alias: "demo", path: repo, baseBranch: "main" });
      expect(body.restart).toEqual({ available: false, command: expect.any(String) });
      expect(body.schedulerConfigured).toBe(false);
    });

    test("仓库路径校验端点返回 git 状态与分支", async () => {
      const ok = (await (await call(`/api/config/check-repo?path=${encodeURIComponent(repo)}`, { headers: auth })).json()) as {
        ok: boolean;
        path: string;
        git: boolean;
        branch: string | null;
      };
      expect(ok).toMatchObject({ ok: true, path: repo, git: true, branch: "main" });

      const missing = (await (await call("/api/config/check-repo?path=/tmp/not-git", { headers: auth })).json()) as {
        ok: boolean;
        path: string;
        git: boolean;
        branch: string | null;
      };
      expect(missing).toEqual({ ok: true, path: "/tmp/not-git", git: false, branch: null });

      const blank = await call("/api/config/check-repo", { headers: auth });
      expect(blank.status).toBe(400);
    });

    test("保存缺少 confirm 时 400 且不写文件", async () => {
      const res = await call("/api/config", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ patch }),
      });
      expect(res.status).toBe(400);
      expect(existsSync(configFile)).toBe(false);
    });

    test("校验失败 400，返回全部错误且不动文件", async () => {
      writeFileSync(configFile, JSON.stringify({ whitelist: { users: ["u1"], repos: ["demo"] } }));
      const before = readFileSync(configFile, "utf8");
      const res = await post("/api/config", {
        confirm: true,
        patch: { ...patch, worker: { ...patch.worker, concurrency: 0 }, schedules: [{ id: "x", cron: "bad", prompt: "" }] },
      });
      const body = (await res.json()) as { ok: boolean; errors: string[] };
      expect(res.status).toBe(400);
      expect(body.ok).toBe(false);
      expect(body.errors.join("\n")).toContain("worker.concurrency");
      expect(body.errors.join("\n")).toContain("schedules[0].cron");
      expect(readFileSync(configFile, "utf8")).toBe(before);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "config.save", ok: false });
    });

    test("保存后落盘、提示重启并按新值回读", async () => {
      writeFileSync(
        configFile,
        JSON.stringify({ worker: { extraArgs: ["--yolo"], envAllow: ["PATH"] }, whitelist: { users: ["u1"], repos: ["demo"] } }),
      );
      const before = readFileSync(configFile, "utf8");
      const res = await post("/api/config", { confirm: true, patch });
      const body = (await res.json()) as { ok: boolean; saved: boolean; restartRequired: boolean; message: string; path: string };
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, saved: true, restartRequired: true, path: configFile });
      expect(body.message).toContain("重启 pisa 后生效");
      // 上一版完整留档
      expect(readFileSync(`${configFile}.bak`, "utf8")).toBe(before);

      const saved = JSON.parse(readFileSync(configFile, "utf8")) as {
        worker?: unknown;
        whitelist?: { repos: string[] };
      };
      expect(saved.worker).toEqual({
        adapter: "omp",
        command: "omp",
        concurrency: 3,
        timeoutSec: 900,
        extraArgs: ["--yolo"],
        envAllow: ["PATH"],
      });
      expect(saved.whitelist?.repos).toEqual(["demo"]);

      const view = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
      expect(view.repos).toEqual(patch.repos);
      expect(view.schedules).toEqual(patch.schedules);
      expect(view.worker.concurrency).toBe(3);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "config.save", ok: true, target: configFile });
    });

    test("非 git 仓库被拒绝，停用仓库不探测路径", async () => {
      const res = await post("/api/config", {
        confirm: true,
        patch: { ...patch, repos: [{ alias: "demo", path: "/srv/not-git", enabled: true }] },
      });
      const body = (await res.json()) as { ok: boolean; errors: string[] };
      expect(res.status).toBe(400);
      expect(body.errors.join("\n")).toContain("不是 git 仓库");
      expect(existsSync(configFile)).toBe(false);

      const disabled = await post("/api/config", {
        confirm: true,
        patch: { ...patch, repos: [{ alias: "off", path: "/srv/not-git", enabled: false }], schedules: [] },
      });
      expect(disabled.status).toBe(200);
      const saved = JSON.parse(readFileSync(configFile, "utf8")) as { repos: unknown };
      expect(saved.repos).toEqual([{ alias: "off", path: "/srv/not-git", enabled: false }]);
    });

    test("完整补丁写入所有配置段", async () => {
      const full = {
        repos: [
          { alias: "demo", path: repo, baseBranch: "main", enabled: true },
          { alias: "off", path: "/gone", enabled: false },
        ],
        worker: {
          adapter: "omp",
          command: "omp",
          concurrency: 4,
          timeoutSec: 3600,
          verifyTimeoutSec: 900,
          envAllow: ["PATH", "HOME"],
        },
        schedules: [{ id: "nightly", cron: "0 3 * * *", prompt: "夜间回归", repo: "demo", enabled: true }],
        trigger: "/go",
        dmWithoutTrigger: false,
        whitelist: { users: ["u1"], repos: ["demo", "off"] },
        delivery: { push: true, pr: true, commitName: "pisa", commitEmail: "pisa@localhost" },
        channels: { cli: true, telegram: { enabled: false, tokenEnv: "PISA_TELEGRAM_TOKEN", proxy: "" } },
        web: { enabled: false, port: 8787, tokenEnv: "PISA_WEB_TOKEN", userId: "u1", chatId: "web" },
        webhook: { enabled: false, port: 8799, tokenEnv: "PISA_WEBHOOK_TOKEN", chatId: "", userId: "" },
        github: {
          enabled: false,
          intervalSec: 120,
          tokenEnv: "GH_TOKEN",
          reviewEnabled: true,
          repos: [{ repo: "owner/pisa", chatId: "c1", userId: "u1" }],
        },
        scheduler: { chatId: "c1", userId: "u1" },
        proactive: {
          keywords: { enabled: false, words: [], cooldownSec: 600, chatId: "", userId: "", prompt: "" },
          probe: {
            enabled: false,
            command: "",
            intervalSec: 300,
            cooldownSec: 1800,
            chatId: "",
            userId: "",
            repo: "",
            prompt: "",
          },
        },
        retentionDays: 7,
      };
      const res = await post("/api/config", { confirm: true, patch: full });
      expect(res.status).toBe(200);
      const saved = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
      expect(saved.trigger).toBe("/go");
      expect(saved.retentionDays).toBe(7);
      expect(saved.repos).toEqual([
        { alias: "demo", path: repo, baseBranch: "main" },
        { alias: "off", path: "/gone", enabled: false },
      ]);
      expect(saved.whitelist).toEqual({ users: ["u1"], repos: ["demo", "off"] });
      expect(saved.delivery).toEqual(full.delivery);
      expect(saved.web).toEqual(full.web);
      expect(saved.webhook).toEqual(full.webhook);
      expect(saved.github).toEqual({
        enabled: false,
        intervalSec: 120,
        tokenEnv: "GH_TOKEN",
        repos: [{ repo: "owner/pisa", chatId: "c1", userId: "u1" }],
        review: { enabled: true },
      });
      expect(saved.scheduler).toEqual({ chatId: "c1", userId: "u1" });
      // 空字符串在落盘时省略，读回由投影补默认值
      expect(saved.proactive).toEqual({
        keywords: { enabled: false, words: [], cooldownSec: 600 },
        probe: { enabled: false, intervalSec: 300, cooldownSec: 1800 },
      });

      const view = (await (await call("/api/config", { headers: auth })).json()) as ConfigResponse;
      expect(view.worker.envAllow).toEqual(["PATH", "HOME"]);
      expect(view.worker.verifyTimeoutSec).toBe(900);
      expect(view.github.reviewEnabled).toBe(true);
      expect(view.repos.map((row) => row.enabled)).toEqual([true, false]);
    });

    test("未在看护模式时重启入口拒绝并给出命令", async () => {
      const res = await post("/api/config/restart", { confirm: true });
      const body = (await res.json()) as { ok: boolean; error: string; command: string };
      expect(res.status).toBe(409);
      expect(body.ok).toBe(false);
      expect(body.error).toContain("手动重启");
      expect(body.command.length).toBeGreaterThan(0);

      const audit = (await (await call("/api/audit", { headers: auth })).json()) as AuditResponse;
      expect(audit.entries.at(-1)).toMatchObject({ action: "restart", ok: false });
    });

    test("看护模式下的重启按钮调用注入的入口", async () => {
      let restarted = 0;
      const local = createWebApp({
        cfg,
        store,
        router,
        bus,
        token: TOKEN,
        configPath: configFile,
        repoProbe: () => true,
        restart: () => {
          restarted += 1;
        },
      });
      const origin = ["http:", "", "pisa"].join("/");
      const view = (await (await local(new Request(origin + "/api/config?token=" + TOKEN))).json()) as ConfigResponse;
      expect(view.restart.available).toBe(true);

      const res = await local(
        new Request(origin + "/api/config/restart?token=" + TOKEN, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(res.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(restarted).toBe(1);
    });

    test("两页内联脚本语法有效", () => {
      for (const html of [WEB_CONFIG_UI, WEB_UI]) {
        const open = html.indexOf("<script>");
        const close = html.indexOf("</script>");
        expect(open).toBeGreaterThanOrEqual(0);
        expect(close).toBeGreaterThan(open);
        expect(() => new Function(html.slice(open + 8, close))).not.toThrow();
      }
    });

    test("配置中心页面与看板入口可访问", async () => {
      const res = await call("/ui/config", { headers: auth });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      for (const text of [
        "配置中心",
        "当前迭代仓库",
        "白名单",
        "仓库",
        "Worker",
        "交付",
        "通道",
        "Web 控制台",
        "Webhook",
        "GitHub 评论",
        "定时任务",
        "主动发现",
        "保存配置",
      ]) {
        expect(html).toContain(text);
      }
      const board = await call("/ui", { headers: auth });
      expect(await board.text()).toContain("/ui/config");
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
});
