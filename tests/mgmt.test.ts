import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, startWebServer, type WebDeps } from "../src/web";
import { runCli } from "../src/cli";
import type { ChannelAdapter, DeliveryReceipt, Task } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { sh } from "../src/git";
import { newTaskId } from "../src/ids";

const TOKEN = "mgmt-token";

class FakeChannel implements ChannelAdapter {
  name = "fake";
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(_chatId: string, _text: string): Promise<DeliveryReceipt> {
    return { messageId: "1" };
  }
}

let root: string;
let repo: string;
let stateDir: string;
let configFile: string;
let store: Store;
let cfg: Config;
let router: Router;
let bus: ReplyBus;
let app: (req: Request) => Promise<Response>;
let runs: number;

function makeRepo(): string {
  const dir = join(root, "repo");
  mkdirSync(dir);
  sh(["git", "init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(["git", "-C", dir, "add", "-A"]);
  sh(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

function makeCfg(over: Partial<Config> = {}): Config {
  return {
    trigger: "/pisa",
    dmWithoutTrigger: true,
    whitelist: { users: ["u1"], repos: ["demo"] },
    repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
    worker: { adapter: "omp", command: "bun", timeoutSec: 5, extraArgs: [], concurrency: 1 },
    delivery: { push: false, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
    channels: { cli: true },
    web: { ...DEFAULT_WEB, enabled: true, port: 0, userId: "u1", chatId: "web" },
    stateDir,
    ...over,
  };
}

function makeApp(overrides: Partial<WebDeps> = {}): (req: Request) => Promise<Response> {
  const deps: WebDeps = { cfg, store, router, bus, token: TOKEN, configPath: configFile, ...overrides };
  return createWebApp(deps);
}

const header = { "x-pisa-token": TOKEN };

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app(new Request(`http://127.0.0.1:8787${path}`, init));
}

function post(path: string, body?: unknown, headers: Record<string, string> = header): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function seed(over: Partial<Task> = {}): Task {
  const task: Task = {
    id: newTaskId(),
    source: `seed:${newTaskId()}`,
    channel: "fake",
    chatId: "web",
    requester: "u1",
    repo: "demo",
    prompt: "种子任务",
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
    createdAt: 1_000,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
    ...over,
  };
  store.insertTask(task);
  return task;
}

const okWorker: WorkerRunner = {
  async run(_task: Task, workdir: string) {
    runs += 1;
    writeFileSync(join(workdir, "out.txt"), "hi\n");
    return { ok: true, summary: "改了 out.txt", exitCode: 0 };
  },
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pisa-mgmt-"));
  repo = makeRepo();
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  configFile = join(root, "pisa.config.json");
  cfg = makeCfg();
  writeFileSync(
    configFile,
    JSON.stringify({
      repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
      whitelist: { users: ["u1"], repos: ["demo"] },
      stateDir,
      worker: { adapter: "omp", command: "bun", timeoutSec: 5, extraArgs: [], concurrency: 1 },
      channels: { cli: true },
      web: { ...DEFAULT_WEB, enabled: true, port: 0, userId: "u1", chatId: "web" },
    }),
  );
  store = new Store(join(stateDir, "pisa.db"));
  store.beat();
  runs = 0;
  bus = new ReplyBus("web", new FakeChannel());
  router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: bus });
  app = makeApp();
});

afterEach(() => {
  router.setExecutorPaused(false);
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("管理接口鉴权", () => {
  test("只认请求头；查询参数与 cookie 都不放行", async () => {
    expect((await call("/state")).status).toBe(401);
    expect((await call(`/state?token=${TOKEN}`)).status).toBe(401);
    expect((await call("/state", { headers: { cookie: `pisa_web=${TOKEN}` } })).status).toBe(401);
    expect((await call("/state", { headers: { "x-pisa-token": "wrong" } })).status).toBe(401);
    expect((await call("/state", { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await call("/state", { headers: header })).status).toBe(200);
  });

  test("越权写操作不落库", async () => {
    const res = await post("/tickets", { prompt: "偷跑" }, {});
    expect(res.status).toBe(401);
    expect(store.recentTasks()).toHaveLength(0);
  });

  test("服务只监听 127.0.0.1", () => {
    const server = startWebServer(
      { cfg, store, router, bus: new ReplyBus("web", new FakeChannel()), configPath: configFile },
      { ...DEFAULT_WEB, enabled: true, port: 0 },
    );
    expect(server.server.hostname).toBe("127.0.0.1");
    server.server.stop(true);
  });
});

describe("GET /state 与 /tickets/:id", () => {
  test("state 带健康码、槽位、执行器与可读看板", async () => {
    const res = await call("/state", { headers: header });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; health: { code: number }; slots: { capacity: number }; executor: { paused: boolean }; text: string };
    expect(body.health.code).toBe(0);
    expect(body.ok).toBe(true);
    expect(body.slots.capacity).toBe(2);
    expect(body.executor.paused).toBe(false);
    expect(body.text).toContain("守护进程：运行中");
  });

  test("ticket 详情与 /api 别名", async () => {
    const task = seed({ prompt: "看详情" });
    for (const path of [`/tickets/${task.id}`, `/api/tickets/${task.id}`]) {
      const res = await call(path, { headers: header });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ticket: { id: string; prompt: string }; effects: unknown[]; logTail: string[] };
      expect(body.ticket.id).toBe(task.id);
      expect(body.ticket.prompt).toBe("看详情");
      expect(body.effects).toEqual([]);
    }
    expect((await call("/tickets/t_missing", { headers: header })).status).toBe(404);
  });

  test("logs 返回行数组并可限制尾部", async () => {
    const task = seed();
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    writeFileSync(join(stateDir, "logs", `${task.id}.log`), "a\nb\nc\n");
    const body = (await (await call(`/tickets/${task.id}/logs?tail=2`, { headers: header })).json()) as { entries: string[] };
    expect(body.entries).toEqual(["b", "c"]);
    expect((await call(`/tickets/${task.id}/logs?tail=0`, { headers: header })).status).toBe(400);
  });
});

describe("写操作", () => {
  test("POST /tickets 建任务，eventId 幂等", async () => {
    const first = await post("/tickets", { prompt: "修 CI", repo: "demo", eventId: "e1" });
    expect(first.status).toBe(200);
    const one = (await first.json()) as { ticket: { id: string; status: string }; message: string };
    expect(one.ticket.status).toBe("queued");
    expect(one.message).toContain("已接单");

    const again = (await (await post("/tickets", { prompt: "修 CI", repo: "demo", eventId: "e1" })).json()) as {
      ticket: { id: string };
    };
    expect(again.ticket.id).toBe(one.ticket.id);
    expect(store.recentTasks()).toHaveLength(1);
  });

  test("retry 让 failed 与 cancelled 回到队列，succeeded 拒绝", async () => {
    const failed = seed({ status: "failed", error: "炸了", startedAt: 2_000, endedAt: 3_000 });
    const res = await post(`/tickets/${failed.id}/retry`);
    expect(res.status).toBe(200);
    const after = store.get(failed.id)!;
    expect(after.status).toBe("queued");
    expect(after.error).toBeNull();
    expect(after.startedAt).toBeNull();

    const cancelled = seed({ status: "cancelled", endedAt: 3_000 });
    expect((await post(`/tickets/${cancelled.id}/retry`)).status).toBe(200);
    expect(store.get(cancelled.id)!.status).toBe("queued");

    const done = seed({ status: "succeeded" });
    expect((await post(`/tickets/${done.id}/retry`)).status).toBe(409);
    expect(store.get(done.id)!.status).toBe("succeeded");
  });

  test("stop 取消排队任务，终态拒绝", async () => {
    const queued = seed();
    const res = await post(`/tickets/${queued.id}/stop`);
    expect(res.status).toBe(200);
    expect(store.get(queued.id)!.status).toBe("cancelled");

    const done = seed({ status: "succeeded" });
    expect((await post(`/tickets/${done.id}/stop`)).status).toBe(409);
  });

  test("executor/pause 持久化并阻止调度", async () => {
    const paused = await post("/executor/pause", {});
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { executor: { paused: boolean } }).executor.paused).toBe(true);
    expect(router.executorPaused()).toBe(true);

    const task = seed();
    expect(await router.drainOnce()).toBe(false);
    expect(runs).toBe(0);
    expect(store.get(task.id)!.status).toBe("queued");

    // 新进程从 meta 恢复暂停状态
    const again = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: new FakeChannel() });
    expect(again.executorPaused()).toBe(true);
    again.setExecutorPaused(false);
    router.setExecutorPaused(false);

    expect(await router.drainOnce()).toBe(true);
    expect(runs).toBe(1);
    expect(store.get(task.id)!.status).toBe("succeeded");
  });
});

describe("健康码", () => {
  test("配置改动 → 1", async () => {
    const stale = makeApp({ startedAt: 1 });
    const body = (await (await stale(new Request("http://127.0.0.1:8787/state", { headers: header }))).json()) as {
      health: { code: number; reasons: string[] };
    };
    expect(body.health.code).toBe(1);
  });

  test("Worker 命令缺失 → 2", async () => {
    const broken = makeCfg({ worker: { ...cfg.worker, command: "definitely-missing-pisa-worker" } });
    const brokenApp = makeApp({ cfg: broken });
    const body = (await (await brokenApp(new Request("http://127.0.0.1:8787/state", { headers: header }))).json()) as {
      health: { code: number; reasons: string[] };
    };
    expect(body.health.code).toBe(2);
    expect(body.health.reasons.join()).toContain("Worker 命令不存在");
  });

  test("token 不是来自环境变量 → 3", async () => {
    const ephemeral = makeApp({ tokenConfigured: false });
    const body = (await (await ephemeral(new Request("http://127.0.0.1:8787/state", { headers: header }))).json()) as {
      health: { code: number };
    };
    expect(body.health.code).toBe(3);
  });
});

describe("CLI 走管理接口", () => {
  let server: ReturnType<typeof Bun.serve>;
  let savedUrl: string | undefined;
  let savedToken: string | undefined;
  let savedSupervised: string | undefined;

  beforeEach(() => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app });
    savedUrl = process.env.PISA_MGMT_URL;
    savedToken = process.env.PISA_WEB_TOKEN;
    savedSupervised = process.env.PISA_SUPERVISED;
    process.env.PISA_MGMT_URL = `http://127.0.0.1:${server.port}`;
    process.env.PISA_WEB_TOKEN = TOKEN;
    delete process.env.PISA_SUPERVISED;
  });

  afterEach(() => {
    server.stop(true);
    if (savedUrl === undefined) delete process.env.PISA_MGMT_URL;
    else process.env.PISA_MGMT_URL = savedUrl;
    if (savedToken === undefined) delete process.env.PISA_WEB_TOKEN;
    else process.env.PISA_WEB_TOKEN = savedToken;
    if (savedSupervised === undefined) delete process.env.PISA_SUPERVISED;
    else process.env.PISA_SUPERVISED = savedSupervised;
  });

  async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli([...argv, "--config", configFile], { out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  test("status --json 退出码取健康码", async () => {
    const r = await cli("status", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).health.code).toBe(0);
  });

  test("run/retry/stop/executor 与 --json", async () => {
    const run = await cli("run", "修 CI", "--json");
    expect(run.code).toBe(0);
    const body = JSON.parse(run.out) as { ticket: { id: string; status: string } };
    expect(body.ticket.status).toBe("queued");

    store.transition(body.ticket.id, "cancelled", { endedAt: Date.now() });
    const retry = await cli("retry", body.ticket.id, "--json");
    expect(retry.code).toBe(0);
    expect(JSON.parse(retry.out).ticket.status).toBe("queued");

    const stop = await cli("stop", body.ticket.id, "--json");
    expect(stop.code).toBe(0);
    expect(JSON.parse(stop.out).ticket.status).toBe("cancelled");

    const pause = await cli("executor", "pause", "--json");
    expect(pause.code).toBe(0);
    expect(JSON.parse(pause.out).executor.paused).toBe(true);
    const resume = await cli("executor", "resume", "--json");
    expect(resume.code).toBe(0);
    expect(JSON.parse(resume.out).executor.paused).toBe(false);
  });

  test("merge 失败也输出可解析的 --json，退出码 2", async () => {
    const task = seed({ status: "queued" });
    const r = await cli("merge", task.id, "--json");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).ok).toBe(false);
    expect(r.err).toContain("没有可合并的分支");
  });

  test("rewind --json 预览、执行与拒绝都可解析", async () => {
    const task = seed({ status: "failed", endedAt: 2_000 });
    const preview = await cli("rewind", task.id, "--json");
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.out).ok).toBe(true);

    const exec = await cli("rewind", task.id, "--yes", "--json");
    expect(exec.code).toBe(0);
    expect(JSON.parse(exec.out).ok).toBe(true);
    expect(store.get(task.id)!.status).toBe("rewound");

    const queued = seed();
    const refused = await cli("rewind", queued.id, "--yes", "--json");
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.out).ok).toBe(false);
  });

  test("logs --json 返回 entries", async () => {
    const task = seed();
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    writeFileSync(join(stateDir, "logs", `${task.id}.log`), "x\ny\n");
    const r = await cli("logs", task.id, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).entries).toEqual(["x", "y"]);
  });

  test("接口不可达 → 2；缺 token → 3", async () => {
    process.env.PISA_MGMT_URL = "http://127.0.0.1:1";
    expect((await cli("status")).code).toBe(2);

    delete process.env.PISA_WEB_TOKEN;
    expect((await cli("run", "x")).code).toBe(3);
  });
});
