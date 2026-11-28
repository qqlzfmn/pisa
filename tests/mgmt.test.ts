import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, resolveToken, type WebDeps } from "../src/web";
import { configFingerprint } from "../src/mgmt";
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
const auth = { "x-pisa-token": TOKEN };

let repo: string;
let stateDir: string;
let store: Store;
let cfg: Config;
let router: Router;
let app: (req: Request) => Promise<Response>;
let configFile: string;

interface StateBody {
  ok: boolean;
  state: string;
  exitCode: number;
  problems: string[];
  restartRequired: boolean;
  daemon: { alive: boolean; ageMs: number | null };
  executor: { paused: boolean; concurrency: number; running: number; queued: number };
  counts: Record<string, number>;
  total: number;
  queued: Array<{ id: string; prompt: string; status: string }>;
  repos: Array<{ alias: string; path: string; remote: string | null; baseBranch: string | null; allowed: boolean }>;
  last24h: { finished: number };
}

interface TicketBody {
  ok: boolean;
  task: { id: string; status: string; prompt: string; baseRef: string | null };
  message: string;
  daemon: { alive: boolean };
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app(new Request(`http://127.0.0.1:8787${path}`, init));
}

function post(path: string, body: unknown = {}, headers: Record<string, string> = auth): Promise<Response> {
  return call(path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
}

function seedTask(over: Partial<Task> & { id: string }): Task {
  const task: Task = {
    source: "fake",
    channel: "fake",
    chatId: "web",
    requester: "u1",
    repo: "demo",
    prompt: "种子任务",
    status: "queued",
    branch: null,
    baseRef: null,
    context: null,
    prUrl: null,
    sessionId: null,
    replyPr: null,
    replyIssue: null,
    replyRepo: null,
    summary: null,
    error: null,
    createdAt: 1000,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
    ...over,
  } as Task;
  store.insertTask(task);
  return task;
}

beforeEach(() => {
  repo = makeRepo();
  stateDir = mkdtempSync(join(tmpdir(), "pisa-mgmt-state-"));
  store = new Store(":memory:");
  cfg = makeCfg(repo, stateDir);
  configFile = join(stateDir, "pisa.config.json");
  writeFileSync(configFile, JSON.stringify({ version: 1 }));
  const bus = new ReplyBus("web", new FakeChannel());
  router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: bus });
  const deps: WebDeps = {
    cfg,
    store,
    router,
    bus,
    token: TOKEN,
    configPath: configFile,
    configFingerprint: configFingerprint(configFile),
  };
  app = createWebApp(deps);
});

afterEach(() => {
  store.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("管理接口 token", () => {
  test("未配置环境变量时落盘 0600 并复用", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-mgmt-token-"));
    const web = { ...DEFAULT_WEB, tokenEnv: "PISA_MGMT_TEST_TOKEN" };
    const saved = process.env.PISA_MGMT_TEST_TOKEN;
    delete process.env.PISA_MGMT_TEST_TOKEN;
    try {
      const first = resolveToken(web, dir);
      expect(first.generated).toBe(true);
      expect(statSync(join(dir, "mgmt.token")).mode & 0o777).toBe(0o600);
      const second = resolveToken(web, dir);
      expect(second).toEqual({ token: first.token, generated: false });
      process.env.PISA_MGMT_TEST_TOKEN = "from-env";
      expect(resolveToken(web, dir)).toEqual({ token: "from-env", generated: false });
    } finally {
      if (saved === undefined) delete process.env.PISA_MGMT_TEST_TOKEN;
      else process.env.PISA_MGMT_TEST_TOKEN = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("管理接口鉴权", () => {
  test("无凭证、查询参数与 cookie 都不放行", async () => {
    expect((await call("/state")).status).toBe(401);
    expect((await call("/tickets/t_x")).status).toBe(401);
    expect((await call(`/state?token=${TOKEN}`)).status).toBe(401);
    expect((await call("/state", { headers: { cookie: `pisa_web=${TOKEN}` } })).status).toBe(401);
    expect((await call("/state", { headers: { "x-pisa-token": "wrong" } })).status).toBe(401);
  });

  test("请求头凭证放行", async () => {
    expect((await call("/state", { headers: auth })).status).toBe(200);
    expect((await call("/state", { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
  });

  test("未鉴权的写操作不落库", async () => {
    const res = await post("/tickets", { prompt: "越权派活" }, {});
    expect(res.status).toBe(401);
    expect(store.recentTasks()).toHaveLength(0);
    expect((await post("/executor/pause", {}, {})).status).toBe(401);
    expect((await post("/tickets/t_x/stop", {}, {})).status).toBe(401);
    expect((await post("/tickets/t_x/retry", {}, {})).status).toBe(401);
    expect((await post("/tickets/t_x/merge", { confirm: true }, {})).status).toBe(401);
  });
});

describe("GET /state", () => {
  test("正常：心跳在、配置未变", async () => {
    store.beat();
    seedTask({ id: "t_queue", prompt: "排队中" });
    const res = await call("/state", { headers: auth });
    const body = (await res.json()) as StateBody;
    expect(res.status).toBe(200);
    expect(body.state).toBe("ok");
    expect(body.exitCode).toBe(0);
    expect(body.restartRequired).toBe(false);
    expect(body.daemon.alive).toBe(true);
    expect(body.executor).toMatchObject({ paused: false, concurrency: 1, queued: 1, running: 0 });
    expect(body.total).toBe(1);
    expect(body.queued[0]!.prompt).toBe("排队中");
    expect(body.repos).toEqual([{ alias: "demo", path: repo, remote: null, baseBranch: "main", allowed: true }]);
  });

  test("心跳过期：部件错误，退出码 2", async () => {
    const body = (await (await call("/state", { headers: auth })).json()) as StateBody;
    expect(body.state).toBe("component-error");
    expect(body.exitCode).toBe(2);
    expect(body.problems).toContain("守护进程心跳已过期");
  });

  test("没有仓库：待配置，退出码 3", async () => {
    store.beat();
    cfg.repos = [];
    const body = (await (await call("/state", { headers: auth })).json()) as StateBody;
    expect(body.state).toBe("config-required");
    expect(body.exitCode).toBe(3);
  });

  test("配置文件在启动后变化：需重启，退出码 1", async () => {
    store.beat();
    writeFileSync(configFile, JSON.stringify({ version: 2 }));
    const body = (await (await call("/state", { headers: auth })).json()) as StateBody;
    expect(body.state).toBe("restart-required");
    expect(body.exitCode).toBe(1);
    expect(body.restartRequired).toBe(true);
  });

  test("仅 GET", async () => {
    const res = await post("/state", {});
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });
});

describe("任务查询", () => {
  test("详情带账本与日志尾部", async () => {
    seedTask({ id: "t_detail" });
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    writeFileSync(join(stateDir, "logs", "t_detail.log"), "a\nb\nc\n");
    const body = (await (await call("/tickets/t_detail?tail=2", { headers: auth })).json()) as {
      task: { id: string };
      effects: unknown[];
      logTail: string[];
    };
    expect(body.task.id).toBe("t_detail");
    expect(body.effects).toEqual([]);
    expect(body.logTail).toEqual(["b", "c"]);
  });

  test("未知任务 404，列表按状态过滤", async () => {
    expect((await call("/tickets/t_missing", { headers: auth })).status).toBe(404);
    seedTask({ id: "t_q", status: "queued" });
    seedTask({ id: "t_ok", status: "succeeded" });
    const body = (await (await call("/tickets?status=succeeded", { headers: auth })).json()) as {
      tasks: Array<{ id: string }>;
    };
    expect(body.tasks.map((t) => t.id)).toEqual(["t_ok"]);
    expect((await call("/tickets?status=nope", { headers: auth })).status).toBe(400);
  });
});

describe("派活与续跑", () => {
  test("POST /tickets 建任务，eventId 去重", async () => {
    const first = (await (await post("/tickets", { prompt: "修 CI", eventId: "e1", requester: "u1" })).json()) as TicketBody;
    expect(first.ok).toBe(true);
    expect(first.task.status).toBe("queued");
    expect(store.get(first.task.id)!).toMatchObject({ channel: "cli", requester: "u1" });

    const second = (await (await post("/tickets", { prompt: "修 CI", eventId: "e1", requester: "u1" })).json()) as TicketBody;
    expect(second.task.id).toBe(first.task.id);
    expect(store.recentTasks().length).toBe(1);
  });

  test("parent 续跑继承分支与上下文", async () => {
    const parent = seedTask({ id: "t_parent", status: "succeeded", branch: "pisa/parent" });
    const body = (await (await post("/tickets", { prompt: "按评论再改", parent: parent.id, requester: "u1" })).json()) as TicketBody;
    expect(body.ok).toBe(true);
    expect(body.task.baseRef).toBe("pisa/parent");
    const child = store.get(body.task.id)!;
    expect(child.context).toContain("t_parent");
  });

  test("空需求 400", async () => {
    expect((await post("/tickets", { prompt: "   " })).status).toBe(400);
    const denied = await post("/tickets", { prompt: "名单外派活", requester: "mallory" });
    expect(denied.status).toBe(409);
  });
});

describe("重试与停止", () => {
  test("retry 恢复 paused，failed 拒绝", async () => {
    seedTask({ id: "t_paused", status: "paused" });
    mkdirSync(join(stateDir, "worktrees", "t_paused"), { recursive: true });
    const res = await post("/tickets/t_paused/retry", {});
    const body = (await res.json()) as { ok: boolean; status: string };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.status).toBe("running");

    seedTask({ id: "t_failed", status: "failed" });
    const refused = await post("/tickets/t_failed/retry", {});
    expect(refused.status).toBe(409);
    expect((await post("/tickets/t_missing/retry", {})).status).toBe(404);
  });

  test("stop 取消排队任务，终态拒绝", async () => {
    seedTask({ id: "t_stop" });
    const body = (await (await post("/tickets/t_stop/stop", {})).json()) as { ok: boolean; status: string };
    expect(body).toMatchObject({ ok: true, status: "cancelled" });
    expect(store.get("t_stop")!.status).toBe("cancelled");

    seedTask({ id: "t_done", status: "succeeded" });
    expect((await post("/tickets/t_done/stop", {})).status).toBe(409);
    expect((await post("/tickets/t_missing/stop", {})).status).toBe(404);
  });
});

describe("调度暂停", () => {
  test("暂停后不再领取排队任务，状态落库", async () => {
    seedTask({ id: "t_waiting" });
    const body = (await (await post("/executor/pause", {})).json()) as { executor: { paused: boolean } };
    expect(body.executor.paused).toBe(true);
    expect(store.getMeta("executorPaused")).toBe("1");

    expect(await router.drainOnce()).toBe(false);
    expect(store.get("t_waiting")!.status).toBe("queued");

    const state = (await (await call("/state", { headers: auth })).json()) as StateBody;
    expect(state.executor.paused).toBe(true);
    const audit = readFileSync(join(stateDir, "audit.log"), "utf8");
    expect(audit).toContain('"action":"executor.pause"');

    await post("/executor/pause", { paused: false });
    expect(await router.drainOnce()).toBe(true);
    expect(store.get("t_waiting")!.status).toBe("succeeded");

    // 新进程沿用同一份状态
    const again = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: new FakeChannel() });
    expect(again.executorIsPaused()).toBe(false);
    again.pauseExecutor(true);
    const revived = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: new FakeChannel() });
    expect(revived.executorIsPaused()).toBe(true);
  });
});

describe("合并与撤销", () => {
  test("合并需要二次确认；未完成的任务拒绝", async () => {
    expect((await post("/tickets/t_x/merge", {})).status).toBe(400);
    seedTask({ id: "t_queued_merge" });
    const res = await post("/tickets/t_queued_merge/merge", { confirm: true });
    expect(res.status).toBe(409);
    expect(store.effectsOf("t_queued_merge")).toHaveLength(0);
  });

  test("撤销预览与执行", async () => {
    seedTask({ id: "t_rew", status: "succeeded", branch: "pisa/rew" });
    const preview = (await (await call("/tickets/t_rew/rewind", { headers: auth })).json()) as {
      ok: boolean;
      merge: string;
      text: string;
    };
    expect(preview.ok).toBe(true);
    expect(preview.merge).toBe("none");
    expect(preview.text).toContain("t_rew");

    expect((await post("/tickets/t_rew/rewind", {})).status).toBe(400);
    const done = (await (await post("/tickets/t_rew/rewind", { confirm: true })).json()) as { ok: boolean; status: string };
    expect(done.ok).toBe(true);
    expect(done.status).toBe("rewound");
  });
});
