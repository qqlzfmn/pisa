import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB, type Config } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp, type ImproveControl, type WebDeps } from "../src/web";
import { ImprovementLoop, IMPROVE_META, type ImproveStatus } from "../src/improve";
import { WEB_UI } from "../src/web-ui";
import { makeTrigger } from "../src/trigger";
import type { ChannelAdapter, DeliveryReceipt, Task } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { sh } from "../src/git";

const TOKEN = "control-token";
const TOKEN_ENV = "PISA_CONTROL_TEST_TOKEN";

class FakeChannel implements ChannelAdapter {
  readonly name = "fake";
  async start(): Promise<void> {}
  async send(_chatId: string, text: string): Promise<DeliveryReceipt> {
    void text;
    return { messageId: "1" };
  }
  async stop(): Promise<void> {}
}

const okWorker: WorkerRunner = {
  async run(_task, workdir) {
    writeFileSync(join(workdir, "out.txt"), "hi\n");
    return { ok: true, summary: "完成", exitCode: 0 };
  },
};

function makeRepo(prefix = "pisa-control-repo-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

let seq = 0;
function taskObj(over: Partial<Task> & { id: string }): Task {
  seq += 1;
  const { id, ...rest } = over;
  return {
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
    createdAt: seq,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
    ...rest,
  };
}

function seedTask(store: Store, over: Partial<Task> & { id: string }): Task {
  const task = taskObj(over);
  store.insertTask(task);
  return task;
}

function fakeImprove(over: Partial<ImproveControl> = {}): ImproveControl {
  let state: ImproveStatus = {
    state: "stopped",
    direction: "",
    intervalSec: 3600,
    rounds: 0,
    lastRunAt: null,
    lastTaskId: null,
    lastError: null,
    nextRunAt: null,
    updatedAt: 0,
  };
  const status = () => ({ ...state });
  return {
    status,
    start(input) {
      state = { ...state, state: "running" as const, direction: input?.direction ?? state.direction, intervalSec: input?.intervalSec ?? state.intervalSec };
      return status();
    },
    pause() {
      state = { ...state, state: "paused" as const };
      return status();
    },
    stop() {
      state = { ...state, state: "stopped" as const };
      return status();
    },
    setDirection(direction) {
      state = { ...state, direction };
      return status();
    },
    setInterval(intervalSec) {
      state = { ...state, intervalSec };
      return status();
    },
    ...over,
  };
}

describe("控制中心 API", () => {
  let repo: string;
  let stateDir: string;
  let store: Store;
  let cfg: Config;
  let router: Router;
  let app: (req: Request) => Promise<Response>;
  let configFile: string;
  let deps: WebDeps;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-control-state-"));
    store = new Store(":memory:");
    cfg = makeCfg(repo, stateDir);
    const bus = new ReplyBus("web", new FakeChannel());
    router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel: bus });
    configFile = join(stateDir, "pisa.config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        whitelist: { users: ["u1"], repos: ["demo"] },
        repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
        worker: { adapter: "omp", command: "noop", concurrency: 1, timeoutSec: 5 },
      }),
    );
    deps = {
      cfg,
      store,
      router,
      bus,
      token: TOKEN,
      configPath: configFile,
      improve: fakeImprove(),
    };
    app = createWebApp(deps);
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
  function del(path: string, body?: unknown): Promise<Response> {
    return call(path, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  test("服务状态与停止/启动的确认、本机与回调校验", async () => {
    const view = (await (await call("/api/service")).json()) as {
      ok: boolean;
      service: { web: { alive: boolean; port: number }; daemon: { alive: boolean }; supervised: boolean };
    };
    expect(view.ok).toBe(true);
    expect(view.service.web.alive).toBe(true);
    expect(view.service.supervised).toBe(false);

    expect((await post("/api/service/stop", {})).status).toBe(400);
    const foreign = await app(
      new Request("http://10.0.0.9:8787/api/service/stop", {
        method: "POST",
        headers: { "x-pisa-token": TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      }),
    );
    expect(foreign.status).toBe(403);

    vi.useFakeTimers();
    try {
      let stopped = false;
      const app2 = createWebApp({ ...deps, stopPisa: () => { stopped = true; } });
      const res = await app2(
        new Request("http://127.0.0.1:8787/api/service/stop", {
          method: "POST",
          headers: { "x-pisa-token": TOKEN, "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(res.status).toBe(200);
      expect(stopped).toBe(false);
      vi.advanceTimersByTime(150);
      expect(stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 心跳正常时不允许「启动」
    store.beat();
    expect((await post("/api/service/start", { confirm: true })).status).toBe(409);

    // 心跳失效 + 看护模式：调用重启回调
    store.setMeta("heartbeat", "0");
    let restarted = false;
    const app3 = createWebApp({ ...deps, supervised: true, restartPisa: () => { restarted = true; } });
    vi.useFakeTimers();
    try {
      const res = await app3(
        new Request("http://127.0.0.1:8787/api/service/start", {
          method: "POST",
          headers: { "x-pisa-token": TOKEN, "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        }),
      );
      expect(res.status).toBe(200);
      expect(restarted).toBe(false);
      vi.advanceTimersByTime(150);
      expect(restarted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("改进循环读状态、校验方向与间隔、审计", async () => {
    const view = (await (await call("/api/improve")).json()) as { ok: boolean; improve: { state: string } };
    expect(view.ok).toBe(true);
    expect(view.improve.state).toBe("stopped");

    expect((await post("/api/improve/start", {})).status).toBe(400);
    expect((await post("/api/improve/start", { confirm: true, intervalSec: 5 })).status).toBe(400);

    const started = (await (await post("/api/improve/start", {
      confirm: true,
      direction: "先补测试",
      intervalSec: 600,
    })).json()) as { ok: boolean; improve: { state: string; direction: string; intervalSec: number } };
    expect(started.improve).toMatchObject({ state: "running", direction: "先补测试", intervalSec: 600 });

    const saved = (await (await post("/api/improve/direction", {
      confirm: true,
      direction: "清理日志",
      intervalSec: 7200,
    })).json()) as { improve: { direction: string; intervalSec: number } };
    expect(saved.improve).toMatchObject({ direction: "清理日志", intervalSec: 7200 });

    expect(((await (await post("/api/improve/pause", { confirm: true })).json()) as { improve: { state: string } }).improve.state).toBe("paused");
    expect(((await (await post("/api/improve/stop", { confirm: true })).json()) as { improve: { state: string } }).improve.state).toBe("stopped");

    const audit = (await (await call("/api/audit")).json()) as { entries: Array<{ action: string }> };
    expect(audit.entries.some((entry) => entry.action === "improve")).toBe(true);
  });

  test("历史按状态、仓库、关键词与时间筛选并分页", async () => {
    seedTask(store, { id: "t_h1", status: "failed", repo: "demo", prompt: "修登录", createdAt: 1000, endedAt: 2000, startedAt: 500 });
    seedTask(store, { id: "t_h2", status: "paused", repo: "demo", prompt: "补文档", createdAt: 2000 });
    seedTask(store, { id: "t_h3", status: "failed", repo: "other", prompt: "修登录", createdAt: 3000, endedAt: 5000, startedAt: 3000 });
    seedTask(store, { id: "t_h4", status: "cancelled", repo: "demo", prompt: "其它", createdAt: 4000 });

    const all = (await (await call("/api/history?pageSize=2")).json()) as {
      total: number; page: number; items: Array<{ id: string }>; counts: Record<string, number>; summary: { finished: number };
    };
    expect(all.total).toBe(4);
    expect(all.items).toHaveLength(2);
    expect(all.counts.failed).toBe(2);

    const filtered = (await (await call("/api/history?status=failed&repo=demo&q=登录")).json()) as {
      total: number; items: Array<{ id: string }>; summary: { finished: number; successRate: number | null };
    };
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]!.id).toBe("t_h1");
    expect(filtered.summary.finished).toBe(1);
    expect(filtered.summary.successRate).toBe(0);

    const ranged = (await (await call("/api/history?from=2500&to=4500")).json()) as { items: Array<{ id: string }> };
    expect(ranged.items.map((item) => item.id).sort()).toEqual(["t_h3", "t_h4"]);

    expect((await call("/api/history?status=nope")).status).toBe(400);
  });

  test("任务优先级与排队重排", async () => {
    seedTask(store, { id: "t_q1", queuePriority: "normal", queueRank: 0, createdAt: 10 });
    seedTask(store, { id: "t_q2", queuePriority: "normal", queueRank: 0, createdAt: 20 });
    seedTask(store, { id: "t_q3", queuePriority: "low", queueRank: 0, createdAt: 30 });

    expect((await post("/api/tasks/t_q3/priority", { priority: "high" })).status).toBe(400);
    const changed = await post("/api/tasks/t_q3/priority", { confirm: true, priority: "high" });
    expect(changed.status).toBe(200);
    expect(store.get("t_q3")!.queuePriority).toBe("high");
    expect(store.queuedTasks()[0]!.id).toBe("t_q3");

    // 拖到 t_q1 前面：同步目标优先级并写入更小的 queueRank
    const moved = await post("/api/queue", { confirm: true, id: "t_q2", zone: "queued", before: "t_q1" });
    expect(moved.status).toBe(200);
    expect(store.get("t_q2")!.queuePriority).toBe("normal");
    const order = store.queuedTasks().map((task) => task.id);
    expect(order.indexOf("t_q2")).toBeLessThan(order.indexOf("t_q1"));

    expect((await post("/api/queue", { id: "t_q2", zone: "queued" })).status).toBe(400);
    expect((await post("/api/queue", { confirm: true, id: "t_missing", zone: "queued" })).status).toBe(404);

    const audit = (await (await call("/api/audit")).json()) as { entries: Array<{ action: string }> };
    expect(audit.entries.some((entry) => entry.action === "queue")).toBe(true);
    expect(audit.entries.some((entry) => entry.action === "priority")).toBe(true);
  });

  test("放回队列与启动：paused 直接入队，排队任务可置顶", async () => {
    seedTask(store, { id: "t_paused", status: "paused", branch: "pisa/t_paused", sessionId: "s1" });
    const requeued = (await (await post("/api/tasks/t_paused/requeue", { confirm: true })).json()) as {
      ok: boolean; status: string;
    };
    expect(requeued).toMatchObject({ ok: true, status: "queued" });
    expect(store.get("t_paused")).toMatchObject({ status: "queued", branch: "pisa/t_paused", sessionId: "s1" });

    const started = await post("/api/tasks/t_paused/start", { confirm: true });
    expect(started.status).toBe(200);
    expect(store.get("t_paused")!.queuePriority).toBe("high");

    seedTask(store, { id: "t_done", status: "succeeded", endedAt: 100 });
    expect((await post("/api/tasks/t_done/requeue", { confirm: true })).status).toBe(409);
    expect((await post("/api/tasks/t_missing/requeue", { confirm: true })).status).toBe(404);
  });

  test("仓库新增校验别名/路径/remote，移除只改配置", async () => {
    const list = (await (await call("/api/repos")).json()) as { repos: Array<{ alias: string }> };
    expect(list.repos.map((repo) => repo.alias)).toEqual(["demo"]);

    expect((await post("/api/repos", { confirm: true, alias: "demo", path: repo })).status).toBe(400);
    expect((await post("/api/repos", { confirm: true, alias: "bad", path: join(stateDir, "missing") })).status).toBe(400);
    const before = readFileSync(configFile, "utf8");

    const other = makeRepo("pisa-control-other-");
    try {
      // remote 不存在 → 400，配置字节不变
      const badRemote = await post("/api/repos", { confirm: true, alias: "other", path: other, remote: "origin" });
      expect(badRemote.status).toBe(400);
      expect(readFileSync(configFile, "utf8")).toBe(before);

      const bare = mkdtempSync(join(tmpdir(), "pisa-control-remote-"));
      try {
        sh(["git", "init", "--bare", "-q", bare]);
        sh(["git", "-C", other, "remote", "add", "origin", bare]);
        const added = await post("/api/repos", { confirm: true, alias: "other", path: other, remote: "origin" });
        expect(added.status, JSON.stringify(await added.json())).toBe(200);
        const saved = JSON.parse(readFileSync(configFile, "utf8")) as {
          repos: Array<{ alias: string }>;
          whitelist: { repos: string[] };
        };
        expect(saved.repos.map((item) => item.alias)).toEqual(["demo", "other"]);
        expect(saved.whitelist.repos).toContain("other");

        const removed = await del("/api/repos/other", { confirm: true });
        expect(removed.status).toBe(200);
        const after = JSON.parse(readFileSync(configFile, "utf8")) as { repos: Array<{ alias: string }>; whitelist: { repos: string[] } };
        expect(after.repos.map((item) => item.alias)).toEqual(["demo"]);
        expect(after.whitelist.repos).toEqual(["demo"]);
        // 磁盘目录仍然存在
        expect(readFileSync(join(other, "README.md"), "utf8")).toContain("hello");
        expect((await del("/api/repos/other", { confirm: true })).status).toBe(404);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("指标包含按仓库的堆叠分位，且 P95 ≥ P50", async () => {
    const now = Date.now();
    seedTask(store, { id: "m1", status: "succeeded", repo: "demo", startedAt: now - 1000, endedAt: now - 500, createdAt: now - 1000 });
    seedTask(store, { id: "m2", status: "failed", repo: "demo", startedAt: now - 9000, endedAt: now - 1000, createdAt: now - 9000 });
    seedTask(store, { id: "m3", status: "succeeded", repo: "other", startedAt: now - 3000, endedAt: now - 2000, createdAt: now - 3000 });

    const body = (await (await call("/api/metrics?hours=1")).json()) as {
      repos: Array<{ repo: string; p50Ms: number | null; p95Ms: number | null; durationSamples: number }>;
    };
    const demo = body.repos.find((item) => item.repo === "demo")!;
    expect(demo.durationSamples).toBe(2);
    expect(demo.p50Ms).not.toBeNull();
    expect(demo.p95Ms! >= demo.p50Ms!).toBe(true);
    expect(body.repos.some((item) => item.repo === "other")).toBe(true);
  });
});

describe("改进循环状态机", () => {
  test("方向进入提示词，上一轮未结束不派，暂停/停止不碰运行中任务", async () => {
    const store = new Store(":memory:");
    const stateDir = mkdtempSync(join(tmpdir(), "pisa-improve-"));
    const repo = makeRepo();
    const cfg = makeCfg(repo, stateDir);
    const sent: Array<{ text: string; eventId: string; threadKey?: string }> = [];
    let clock = 1000;
    const loop = new ImprovementLoop({
      store,
      cfg,
      now: () => clock,
      enqueue: (message) => {
        sent.push({ text: message.text, eventId: message.eventId, threadKey: message.threadKey });
        const trigger = makeTrigger({
          source: "improve",
          threadKey: message.threadKey ?? message.eventId,
          messageKey: message.eventId,
          actor: message.userId,
          at: clock,
          text: message.text,
        });
        const id = `t_improve_${sent.length}`;
        store.createTaskFromTrigger(
          trigger,
          taskObj({
            id,
            source: message.eventId,
            channel: "improve",
            mode: "review",
            repo: "demo",
            priority: "normal",
            queuePriority: "low",
            prompt: message.text,
            createdAt: clock,
          }),
        );
      },
    });

    try {
      expect(await loop.tick(clock)).toMatchObject({ dispatched: false, reason: "循环未启动" });
      loop.start({ direction: "先补测试", intervalSec: 600 });
      const first = await loop.tick(clock);
      expect(first.dispatched).toBe(true);
      const firstId = first.taskId!;
      expect(sent[0]!.text).toContain("先补测试");
      expect(store.get(firstId)!.queuePriority).toBe("low");

      const second = await loop.tick(clock);
      expect(second.dispatched).toBe(false);
      expect(second.reason).toContain("上一轮");

      // 上一轮结束后，未到间隔不派
      store.transition(firstId, "running", { startedAt: clock });
      store.transition(firstId, "succeeded", { endedAt: clock });
      expect((await loop.tick(clock + 100)).reason).toContain("未到间隔");

      // 到间隔后按新方向再派一轮
      loop.setDirection("清理日志");
      clock += 600000;
      const third = await loop.tick(clock);
      expect(third.dispatched).toBe(true);
      const thirdId = third.taskId!;
      expect(sent[1]!.text).toContain("清理日志");

      // 暂停后不再派，运行中的任务不受影响
      store.transition(thirdId, "running", { startedAt: clock });
      loop.pause();
      expect((await loop.tick(clock + 700000)).dispatched).toBe(false);
      expect(store.get(thirdId)!.status).toBe("running");

      loop.stop();
      expect((await loop.tick(clock + 800000)).reason).toContain("未启动");
      expect(JSON.parse(store.getMeta(IMPROVE_META)!) as { state: string }).toMatchObject({ state: "stopped" });
    } finally {
      store.close();
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("控制中心页面", () => {
  test("包含服务/循环/队列/历史/仓库区，堆叠耗时图，脚本可解析且不回显 token", () => {
    for (const marker of ["服务", "持续改进", "历史", "仓库", "P95−P50", "dragover"]) {
      expect(WEB_UI).toContain(marker);
    }
    expect(WEB_UI).not.toContain(TOKEN);
    const script = WEB_UI.slice(WEB_UI.indexOf("<script>") + 8, WEB_UI.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
    const ids = new Set([...WEB_UI.matchAll(/id="([\w-]+)"/g)].map((match) => match[1] as string));
    const used = new Set([...script.matchAll(/(?:getElementById|field)\('([\w-]+)'\)/g)].map((match) => match[1] as string));
    expect([...used].filter((id) => !ids.has(id))).toEqual([]);
  });

  test("主视图放派活、持续改进与任务列表，细节入口开页内弹框", () => {
    const main = WEB_UI.slice(WEB_UI.indexOf("<main>"), WEB_UI.indexOf("</main>"));
    for (const id of ["overview", "prompt", "send", "improve-status", "improve-start", "rows-running", "rows-queued", "rows-finished"]) {
      expect(main).toContain(`id="${id}"`);
    }
    for (const moved of ["配置中心", "rows-audit", "rows-history", "rows-repos", "service-start", "charts"]) {
      expect(main).not.toContain(moved);
    }
    const modal = WEB_UI.slice(WEB_UI.indexOf('<div class="modal-backdrop" id="modal-settings"'), WEB_UI.indexOf('<div class="modal-backdrop" id="modal-trend"'));
    for (const moved of ["id=\"prompt\"", "id=\"improve-start\"", "id=\"improve-status\""]) {
      expect(modal).not.toContain(moved);
    }
    for (const entry of ["open-trend", "open-settings", "open-config", "open-history", "open-audit"]) {
      expect(WEB_UI).toContain(`id="${entry}"`);
    }
    expect(WEB_UI.match(/class="modal-backdrop"/g)).toHaveLength(6);
    expect(WEB_UI).toContain("@media (max-width: 720px)");
  });
});
