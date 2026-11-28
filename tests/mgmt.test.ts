import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp } from "../src/web";
import type { ChannelAdapter, DeliveryReceipt, Task } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { sh } from "../src/git";
import { runCli } from "../src/cli";
import { setExecutorPaused } from "../src/executor";

const TOKEN = "mgmt-token";
const TOKEN_ENV = "PISA_MGMT_TEST_TOKEN";

class FakeChannel implements ChannelAdapter {
  readonly name = "fake";
  readonly sent: Array<{ chatId: string; text: string }> = [];
  async start(): Promise<void> {}
  async send(chatId: string, text: string): Promise<DeliveryReceipt> {
    this.sent.push({ chatId, text });
    return { messageId: String(this.sent.length) };
  }
  async stop(): Promise<void> {}
}

const okWorker: WorkerRunner = {
  async run(_task, workdir) {
    writeFileSync(join(workdir, "out.txt"), "hi\n");
    return { ok: true, summary: "完成", exitCode: 0 };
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
    web: { ...DEFAULT_WEB, enabled: true, userId: "u1", chatId: "web", tokenEnv: TOKEN_ENV },
    stateDir,
  };
}

function seedTask(store: Store, over: Partial<Task> & { id: string }): Task {
  const { id, ...rest } = over;
  const task: Task = {
    id,
    source: "seed",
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

describe("管理 API", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let cfg: Config;
  let router: Router;
  let app: (req: Request) => Promise<Response>;
  let configFile: string;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-mgmt-state-"));
    store = new Store(":memory:");
    cfg = makeCfg(repo, stateDir);
    const bus = new ReplyBus("web", new FakeChannel());
    router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: bus });
    configFile = join(stateDir, "pisa.config.json");
    app = createWebApp({ cfg, store, router, bus, token: TOKEN, configPath: configFile });
  });

  afterEach(() => {
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function call(path: string, init: RequestInit = {}, token: string | null = TOKEN): Promise<Response> {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
    if (token !== null) headers["x-pisa-token"] = token;
    return app(new Request(`http://127.0.0.1:8787${path}`, { ...init, headers }));
  }

  function post(path: string, body?: unknown): Promise<Response> {
    return call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  test("只接受带 token 的请求", async () => {
    expect((await call("/state", {}, null)).status).toBe(401);
    expect((await call("/state", {}, "wrong")).status).toBe(401);
    expect((await call("/tickets/t_missing", {}, null)).status).toBe(401);

    const res = await call("/state");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; executor: { paused: boolean } };
    expect(body.ok).toBe(true);
    expect(body.executor.paused).toBe(false);
    expect((await call("/tickets/t_missing")).status).toBe(404);
  });

  test("state 与 tickets 读同一份任务投影", async () => {
    seedTask(store, { id: "t_state", prompt: "排队中的任务" });

    const state = (await (await call("/state")).json()) as {
      ok: boolean;
      counts: Record<string, number>;
      queued: Array<{ id: string; prompt: string; queueReason: string }>;
    };
    expect(state.ok).toBe(true);
    expect(state.counts.queued).toBe(1);
    expect(state.queued[0]).toMatchObject({ id: "t_state", prompt: "排队中的任务" });

    const detail = (await (await call("/tickets/t_state")).json()) as {
      ok: boolean;
      ticket: { id: string; prompt: string };
      effects: unknown[];
      logTail: string[];
    };
    expect(detail.ok).toBe(true);
    expect(detail.ticket.id).toBe("t_state");
    expect(detail.ticket.prompt).toBe("排队中的任务");
    expect(detail.effects).toEqual([]);
    expect(detail.logTail).toEqual([]);
  });

  test("暂停执行器后不再领取排队任务，恢复后继续", async () => {
    seedTask(store, { id: "t_pause", mode: "review" });

    const paused = (await (await post("/executor/pause")).json()) as { ok: boolean; executor: { paused: boolean } };
    expect(paused.ok).toBe(true);
    expect(paused.executor.paused).toBe(true);
    expect((await router.drainOnce())).toBe(false);
    expect(store.get("t_pause")!.status).toBe("queued");

    const resumed = (await (await post("/executor/resume")).json()) as { executor: { paused: boolean } };
    expect(resumed.executor.paused).toBe(false);
    expect((await router.drainOnce())).toBe(true);
    expect(store.get("t_pause")!.status).toBe("succeeded");
  });

  test("重试只对中断任务生效，并复用工作副本", async () => {
    mkdirSync(join(stateDir, "worktrees", "t_retry"), { recursive: true });
    seedTask(store, { id: "t_retry", mode: "review", status: "paused", sessionId: "s1" });

    const res = await post("/tickets/t_retry/retry", { confirm: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string; message: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("running");
    expect(["running", "succeeded"]).toContain(store.get("t_retry")!.status);

    const again = await post("/tickets/t_retry/retry", { confirm: true });
    expect(again.status).toBe(409);
    expect((await post("/tickets/t_missing/retry", { confirm: true })).status).toBe(404);

    seedTask(store, { id: "t_no_wt", status: "paused", sessionId: "s2" });
    const noWorktree = await post("/tickets/t_no_wt/retry", { confirm: true });
    expect(noWorktree.status).toBe(409);
    expect(((await noWorktree.json()) as { message: string }).message).toContain("工作副本");
  });

  test("停止排队任务，终态任务返回冲突", async () => {
    seedTask(store, { id: "t_stop" });
    const res = await post("/tickets/t_stop/stop", { confirm: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("cancelled");
    expect(store.get("t_stop")!.status).toBe("cancelled");

    seedTask(store, { id: "t_done", status: "succeeded" });
    expect((await post("/tickets/t_done/stop", { confirm: true })).status).toBe(409);
    expect((await post("/tickets/t_missing/stop", { confirm: true })).status).toBe(404);
  });

  test("单任务动作与 Web 同一套确认策略", async () => {
    // 管理 API 与 /api/tasks 是同一条链路：retry/stop/merge/rewind 都要求 confirm
    seedTask(store, { id: "t_gate" });
    for (const action of ["retry", "stop", "merge", "rewind"]) {
      const res = await post(`/tickets/t_gate/${action}`);
      expect(res.status).toBe(400);
    }
    expect(store.get("t_gate")!.status).toBe("queued");
    expect((await post("/tickets/t_gate/stop", { confirm: true })).status).toBe(200);
  });

  test("settings 读取与保存走同一鉴权", async () => {
    writeFileSync(configFile, JSON.stringify({ whitelist: { users: ["u1"], repos: ["demo"] } }));
    const view = (await (await call("/settings")).json()) as { ok: boolean; path: string };
    expect(view.ok).toBe(true);
    expect(view.path).toBe(configFile);

    expect((await post("/settings", {})).status).toBe(400);
    const patch = {
      repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
      worker: { adapter: "omp", command: "omp", concurrency: 3, timeoutSec: 900 },
      schedules: [],
    };
    const saved = (await (await post("/settings", { confirm: true, patch })).json()) as {
      ok: boolean;
      restartRequired: boolean;
    };
    expect(saved).toMatchObject({ ok: true, restartRequired: true });
    expect(existsSync(configFile)).toBe(true);
    const savedFile = JSON.parse(readFileSync(configFile, "utf8")) as { worker: { concurrency: number } };
    expect(savedFile.worker.concurrency).toBe(3);
  });
});

describe("管理 CLI 退出码", () => {
  let root: string;
  let repo: string;
  let stateDir: string;
  let cfgPath: string;
  let realFetch: typeof fetch;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pisa-mgmt-cli-"));
    repo = makeRepo();
    stateDir = join(root, ".pisa");
    cfgPath = join(root, "pisa.config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
        whitelist: { users: ["u1"], repos: ["demo"] },
        stateDir,
        worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
        web: { enabled: true, port: 8787, tokenEnv: TOKEN_ENV, userId: "u1", chatId: "web" },
      }),
    );
    process.env[TOKEN_ENV] = TOKEN;
    realFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli([...argv, "--config", cfgPath], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  test("0 正常、2 部件错误、3 待配置", async () => {
    globalThis.fetch = (async () => jsonResponse({ ok: true, status: "queued", message: "已在排队" })) as unknown as typeof fetch;
    expect((await cli("run", "t_1")).code).toBe(0);

    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect((await cli("run", "t_1")).code).toBe(2);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: "未授权" }), { status: 401 })) as unknown as typeof fetch;
    expect((await cli("run", "t_1")).code).toBe(3);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
        whitelist: { users: ["u1"], repos: ["demo"] },
        stateDir,
        web: { enabled: false, port: 8787, tokenEnv: TOKEN_ENV, userId: "u1", chatId: "web" },
      }),
    );
    expect((await cli("run", "t_1")).code).toBe(3);

    delete process.env[TOKEN_ENV];
    expect((await cli("run", "t_1")).code).toBe(3);
  });

  test("1 需重启：保存配置成功", async () => {
    const patchFile = join(root, "patch.json");
    writeFileSync(
      patchFile,
      JSON.stringify({
        repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
        worker: { adapter: "omp", command: "omp", concurrency: 2, timeoutSec: 900 },
        schedules: [],
      }),
    );
    globalThis.fetch = (async () =>
      jsonResponse({ ok: true, saved: true, restartRequired: true, message: "已保存，重启后生效" })) as unknown as typeof fetch;
    const r = await cli("settings", "--set", patchFile);
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain("重启");
  });

  test("status 与 logs 输出 JSON", async () => {
    const store = new Store(join(stateDir, "pisa.db"));
    setExecutorPaused(store, true, "tester");
    store.close();
    mkdirSync(join(stateDir, "logs"), { recursive: true });
    writeFileSync(join(stateDir, "logs", "t_log.log"), "a\nb\n");

    const status = await cli("status", "--json");
    expect(status.code).toBe(0);
    const statusBody = JSON.parse(status.out) as { executor: { paused: boolean }; counts: Record<string, number> };
    expect(statusBody.executor.paused).toBe(true);

    const logs = await cli("logs", "t_log", "--json");
    expect(logs.code).toBe(0);
    const logsBody = JSON.parse(logs.out) as { id: string; lines: string[] };
    expect(logsBody.id).toBe("t_log");
    expect(logsBody.lines).toEqual(["a", "b"]);
  });
});
