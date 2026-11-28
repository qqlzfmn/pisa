import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliResponse, type CliTransport } from "../src/cli";
import { loadConfig } from "../src/config";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { ReplyBus, createWebApp } from "../src/web";
import { configFingerprint } from "../src/mgmt";
import { sh } from "../src/git";
import type { ChannelAdapter, DeliveryReceipt, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";

/** CLI 测试不启动真实端口：transport 直接把请求喂给同一个 app */
const neverWorker: WorkerRunner = {
  async run(): Promise<WorkerResult> {
    throw new Error("测试里不应执行 Worker");
  },
};

class FakeChannel implements ChannelAdapter {
  name = "fake";
  async start(): Promise<void> {}
  async send(): Promise<DeliveryReceipt> {
    return { messageId: "1" };
  }
  async stop(): Promise<void> {}
}

const TOKEN = "cli-test-token";
const USER = process.env.PISA_CLI_USER ?? process.env.USER ?? "local";

let root: string;
let repo: string;
let stateDir: string;
let cfgPath: string;

function makeRepo(): string {
  const dir = join(root, "repo");
  mkdirSync(dir);
  sh(["git", "init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(["git", "-C", dir, "add", "-A"]);
  sh(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

function writeConfig(over: Record<string, unknown> = {}): void {
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
      whitelist: { users: [USER], repos: ["demo"] },
      stateDir: ".pisa",
      worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
      ...over,
    }),
  );
}

interface Result {
  code: number;
  out: string;
  err: string;
}

/** 每次调用按当前配置文件装一套 PCA（Store 落同一份 pisa.db），模拟真实守护进程 */
function transportFor(): { transport: CliTransport; close: () => void } {
  const cfg = loadConfig(cfgPath);
  const store = new Store(join(cfg.stateDir, "pisa.db"));
  const bus = new ReplyBus("web", new FakeChannel());
  const router = new Router({ cfg, store, worker: neverWorker, deliverer: new GitDeliverer(cfg), channel: bus });
  const app = createWebApp({
    cfg,
    store,
    router,
    bus,
    token: TOKEN,
    configPath: cfgPath,
    configFingerprint: configFingerprint(cfgPath),
  });
  const transport: CliTransport = async (path, init = {}) => {
    const res = await app(
      new Request(`http://127.0.0.1:8787${path}`, {
        method: init.method ?? "GET",
        headers: {
          "x-pisa-token": TOKEN,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body } satisfies CliResponse;
  };
  return { transport, close: () => store.close() };
}

async function cli(...argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const { transport, close } = transportFor();
  try {
    const code = await runCli([...argv, "--config", cfgPath], { out: (t) => out.push(t), err: (t) => err.push(t), transport });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    close();
  }
}

/** 用假响应验证退出码映射，不需要真实守护进程 */
/** 等 CLI 把任务写进库：dispatch 走 HTTP，不再是同步调用 */
async function queuedTask(): Promise<Task> {
  const store = new Store(join(stateDir, "pisa.db"));
  try {
    for (let i = 0; i < 200; i += 1) {
      const task = store.nextQueued();
      if (task) return task;
      await Bun.sleep(10);
    }
    throw new Error("没有排队任务");
  } finally {
    store.close();
  }
}

async function cliWith(transport: CliTransport, ...argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...argv, "--config", cfgPath], { out: (t) => out.push(t), err: (t) => err.push(t), transport });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

interface TaskJson {
  id: string;
  status: string;
  stage: string;
  stageLabel: string;
  repo: string;
  prompt: string;
  baseRef: string | null;
  prUrl: string | null;
  summary: string | null;
  error: string | null;
  duration: string;
}

interface BoardJson {
  daemon: { alive: boolean; ageMs: number | null };
  state: string;
  exitCode: number;
  executor: { paused: boolean };
  total: number;
  queued: TaskJson[];
  last24h: {
    finished: number;
    succeeded: number;
    failed: number;
    successRate: number | null;
    durationSamples: number;
    p50Ms: number | null;
    p95Ms: number | null;
  };
}

function parse<T>(result: Result): T {
  return JSON.parse(result.out) as T;
}

function seed(over: Partial<Task> = {}): Task {
  const store = new Store(join(stateDir, "pisa.db"));
  const task: Task = {
    id: over.id ?? "t_seed_000001",
    source: "fake",
    channel: "fake",
    chatId: "web",
    requester: USER,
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
    createdAt: Date.now(),
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
    ...over,
  } as Task;
  store.insertTask(task);
  store.close();
  return task;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pisa-cli-"));
  repo = makeRepo();
  cfgPath = join(root, "pisa.config.json");
  stateDir = join(root, ".pisa");
  writeConfig();
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "mgmt.token"), TOKEN + "\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("config 路径锚定", () => {
  test("stateDir 与仓库相对路径以配置文件目录为基准", () => {
    const cfg = loadConfig(cfgPath);
    expect(cfg.stateDir).toBe(stateDir);
    expect(cfg.repos[0]!.path).toBe(repo);
  });
});

describe("pisa run", () => {
  test("提交任务并返回任务号", async () => {
    const r = await cli("run", "修一下 CI", "--json");
    expect(r.code).toBe(0);
    const body = parse<TaskJson & { message: string }>(r);
    expect(body.status).toBe("queued");
    expect(body.repo).toBe("demo");
    expect(body.id).toMatch(/^t_\d{8}_[0-9a-f]{6}$/);

    const store = new Store(join(stateDir, "pisa.db"));
    const task = store.get(body.id)!;
    expect(task.prompt).toBe("修一下 CI");
    expect(task.channel).toBe("cli");
    expect(task.requester).toBe(USER);
    store.close();
  });

  test("task 是 run 的同义命令", async () => {
    const r = await cli("task", "修 CI", "--json");
    expect(r.code).toBe(0);
    expect(parse<TaskJson>(r).status).toBe("queued");
  });

  test("守护进程心跳过期时给警告但仍入队", async () => {
    const r = await cli("run", "修 CI");
    expect(r.code).toBe(0);
    expect(r.out).toContain("已接单");
    expect(r.err).toContain("心跳已过期");
  });

  test("--event-id 重试返回同一个任务", async () => {
    const first = parse<TaskJson>(await cli("run", "修 CI", "--event-id", "e1", "--json"));
    const second = parse<TaskJson & { message: string }>(await cli("run", "修 CI", "--event-id", "e1", "--json"));
    expect(second.id).toBe(first.id);
    expect(second.message).toContain("事件已存在");

    const store = new Store(join(stateDir, "pisa.db"));
    expect(store.listTasks().length).toBe(1);
    store.close();
  });

  test("--event-id 重投不同正文按编辑处理", async () => {
    const first = parse<TaskJson>(await cli("run", "修 CI", "--event-id", "e2", "--json"));
    const edited = parse<TaskJson & { message: string }>(await cli("run", "修 CI 并补测试", "--event-id", "e2", "--json"));
    expect(edited.id).toBe(first.id);
    expect(edited.message).toContain("已按最新版本更新");

    const store = new Store(join(stateDir, "pisa.db"));
    expect(store.listTasks()[0]!.prompt).toBe("修 CI 并补测试");
    store.close();
  });

  test("未知仓库、未授权仓库与非 git 目录都按被拒退出", async () => {
    const unknown = await cli("run", "x", "--repo", "nope");
    expect(unknown.code).toBe(5);
    expect(unknown.err).toContain("仓库未配置");

    writeConfig({ whitelist: { users: [USER], repos: ["other"] } });
    const denied = await cli("run", "x", "--repo", "demo");
    expect(denied.code).toBe(5);
    expect(denied.err).toContain("不在白名单");

    const plain = join(root, "plain");
    mkdirSync(plain);
    writeConfig({ repos: [{ alias: "demo", path: plain }] });
    const notGit = await cli("run", "x");
    expect(notGit.code).toBe(5);
    expect(notGit.err).toContain("不是 git 仓库");
  });

  test("缺少需求正文", async () => {
    expect((await cli("run")).code).toBe(5);
  });

  test("--wait 在任务成功后输出摘要", async () => {
    const pending = cli("run", "修 CI", "--wait", "--timeout", "3", "--interval", "20", "--json");
    const task = await queuedTask();
    const store = new Store(join(stateDir, "pisa.db"));
    store.claimQueued(task.id, Date.now(), "pisa/x");
    store.transition(task.id, "succeeded", { summary: "改好了", endedAt: Date.now() });
    store.close();
    const r = await pending;
    expect(r.code, r.err).toBe(0);
    expect(parse<TaskJson>(r).summary).toBe("改好了");
  });

  test("--wait 在任务失败时按部件错误退出", async () => {
    const pending = cli("run", "会失败", "--wait", "--timeout", "3", "--interval", "20", "--json");
    const task = await queuedTask();
    const store = new Store(join(stateDir, "pisa.db"));
    store.claimQueued(task.id, Date.now(), "pisa/y");
    store.transition(task.id, "failed", { error: "编译失败", endedAt: Date.now() });
    store.close();
    const r = await pending;
    expect(r.code).toBe(2);
    expect(parse<TaskJson>(r).error).toBe("编译失败");
  });

  test("--wait 超时返回 6，任务仍在排队", async () => {
    const r = await cli("run", "慢任务", "--wait", "--timeout", "0", "--interval", "20", "--json");
    expect(r.code).toBe(6);
    expect(parse<{ timeout: boolean; status: string }>(r)).toMatchObject({ timeout: true, status: "queued" });
  });
});

describe("pisa continue", () => {
  test("继承父任务分支与上下文", async () => {
    const parent = seed({
      status: "succeeded",
      branch: "pisa/parent",
      prUrl: "https://github.com/o/r/pull/7",
      summary: "第一轮完成",
    });
    const r = await cli("continue", parent.id, "按评论再改", "--json");
    expect(r.code).toBe(0);
    const body = parse<TaskJson>(r);
    expect(body.id).not.toBe(parent.id);

    const store = new Store(join(stateDir, "pisa.db"));
    const child = store.get(body.id)!;
    expect(child.repo).toBe("demo");
    expect(child.baseRef).toBe("pisa/parent");
    expect(child.prUrl).toBeNull();
    expect(child.context).toContain(parent.id);
    expect(child.context).toContain("上一轮请求：种子任务");
    store.close();
  });

  test("父任务不存在或没有分支时报错", async () => {
    expect((await cli("continue", "t_missing", "x")).code).toBe(4);
    const parent = seed();
    const r = await cli("continue", parent.id, "x");
    expect(r.code).toBe(5);
    expect(r.err).toContain("没有可续跑的分支");
  });
});

describe("查询与操作", () => {
  test("status 看板与守护进程状态", async () => {
    seed({ prompt: "排队中" });
    const stale = await cli("status");
    expect(stale.code).toBe(2);
    expect(stale.out).toContain("排队（1）");
    expect(stale.out).toContain("working/queued（等空闲槽位）");
    expect(stale.out).toContain("最近 24h：无完成");
    expect(stale.out).toContain("守护进程：未运行");

    const store = new Store(join(stateDir, "pisa.db"));
    store.beat();
    store.close();
    const body = parse<BoardJson>(await cli("status", "--json"));
    expect(body.exitCode).toBe(0);
    expect(body.state).toBe("ok");
    expect(body.daemon.alive).toBe(true);
    expect(body.executor.paused).toBe(false);
    expect(body.last24h).toEqual({
      finished: 0,
      succeeded: 0,
      failed: 0,
      successRate: null,
      durationSamples: 0,
      p50Ms: null,
      p95Ms: null,
    });
    expect(body.total).toBe(1);
    expect(body.queued[0]!.prompt).toBe("排队中");
    expect(body.queued[0]!.status).toBe("queued");
    expect(body.queued[0]!.stage).toBe("working/queued");
    expect(body.queued[0]!.stageLabel).toBe("等空闲槽位");
    expect((await cli("status")).code).toBe(0);
  });

  test("status 退出码跟着配置走", async () => {
    const store = new Store(join(stateDir, "pisa.db"));
    store.beat();
    store.close();

    writeConfig({ repos: [] });
    expect((await cli("status", "--json")).code).toBe(3);

    // 需重启：状态由 /state 判定，这里用假响应验证映射
    const restart = await cliWith(
      async () => ({ status: 200, body: { ok: false, state: "restart-required", exitCode: 1, problems: [], daemon: {}, executor: {} } }),
      "status",
      "--json",
    );
    expect(restart.code).toBe(1);
  });

  test("show 与 logs", async () => {
    const task = seed();
    const shown = await cli("show", task.id, "--json");
    expect(shown.code).toBe(0);
    expect(parse<TaskJson>(shown).id).toBe(task.id);
    expect(parse<TaskJson>(shown).stage).toBe("working/queued");

    const human = await cli("show", task.id);
    expect(human.out).toContain("阶段：working/queued（等空闲槽位）");

    expect((await cli("show", "t_missing")).code).toBe(4);

    mkdirSync(join(stateDir, "logs"), { recursive: true });
    writeFileSync(join(stateDir, "logs", `${task.id}.log`), "a\nb\nc\n");
    const logs = await cli("logs", task.id, "--tail", "2");
    expect(logs.code).toBe(0);
    expect(logs.out.trim().split("\n")).toEqual(["b", "c"]);
    expect(parse<{ logTail: string[] }>(await cli("logs", task.id, "--tail", "1", "--json")).logTail).toEqual(["c"]);
  });

  test("list 按状态与 PR 过滤", async () => {
    seed({ id: "t_list_q", prompt: "queued one" });
    seed({ id: "t_list_ok", prompt: "done", status: "succeeded", prUrl: "https://github.com/o/r/pull/42" });
    seed({ id: "t_list_other", prompt: "other pr", status: "succeeded", prUrl: "https://github.com/o/r/pull/43" });

    const queued = parse<TaskJson[]>(await cli("list", "--status", "queued", "--json"));
    expect(queued.map((t) => t.prompt)).toEqual(["queued one"]);

    const pr = parse<TaskJson[]>(await cli("list", "--pr", "42", "--json"));
    expect(pr.length).toBe(1);
    expect(pr[0]!.prompt).toBe("done");

    expect((await cli("list", "--status", "nope")).code).toBe(5);
  });

  test("stop 取消排队任务与拒绝终态任务", async () => {
    const queued = seed();
    expect((await cli("stop", queued.id)).code).toBe(0);
    let store = new Store(join(stateDir, "pisa.db"));
    expect(store.get(queued.id)!.status).toBe("cancelled");
    store.close();

    const done = seed({ id: "t_done_seed", status: "succeeded" });
    expect((await cli("stop", done.id)).code).toBe(5);
    expect((await cli("stop", "t_missing")).code).toBe(4);
    // cancel 是同一命令
    const again = seed({ id: "t_cancel_alias" });
    expect((await cli("cancel", again.id)).code).toBe(0);
  });

  test("retry 恢复中断任务，拒绝终态任务", async () => {
    const paused = seed({ id: "t_paused_seed", status: "paused" });
    mkdirSync(join(stateDir, "worktrees", paused.id), { recursive: true });
    const r = await cli("retry", paused.id);
    expect(r.code).toBe(0);
    expect(r.out).toContain("恢复执行");

    const failed = seed({ id: "t_failed_seed", status: "failed" });
    const refused = await cli("retry", failed.id);
    expect(refused.code).toBe(5);
    expect((await cli("retry", "t_missing")).code).toBe(4);
  });

  test("merge 的需重启映射为 1", async () => {
    const restart = await cliWith(
      async () => ({ status: 200, body: { ok: true, status: "merged", message: "已合并", restartRequired: true } }),
      "merge",
      "t_x",
    );
    expect(restart.code).toBe(1);
    const done = await cliWith(
      async () => ({ status: 200, body: { ok: true, status: "merged", message: "已合并", restartRequired: false } }),
      "merge",
      "t_x",
    );
    expect(done.code).toBe(0);
    const refused = await cliWith(async () => ({ status: 409, body: { ok: false, error: "任务还没成功" } }), "merge", "t_x");
    expect(refused.code).toBe(5);
  });

  test("rewind 先预览，--yes 才执行", async () => {
    const task = seed({ id: "t_rewind_seed", status: "succeeded", branch: "pisa/rew" });
    const preview = await cli("rewind", task.id);
    expect(preview.code).toBe(0);
    expect(preview.out).toContain(task.id);
    const done = await cli("rewind", task.id, "--yes");
    expect(done.code).toBe(0);
    const store = new Store(join(stateDir, "pisa.db"));
    expect(store.get(task.id)!.status).toBe("rewound");
    store.close();
    expect((await cli("rewind", "t_missing")).code).toBe(4);
  });

  test("executor pause 落库并在 status 里可见", async () => {
    const paused = await cli("executor", "pause", "--json");
    expect(paused.code).toBe(0);
    expect(parse<{ executor: { paused: boolean } }>(paused).executor.paused).toBe(true);
    const state = parse<BoardJson>(await cli("status", "--json"));
    expect(state.executor.paused).toBe(true);

    expect((await cli("executor", "resume")).out).toContain("运行中");
    expect((await cli("executor", "nope")).code).toBe(5);
  });

  test("repos 列出别名与授权状态", async () => {
    const body = parse<Array<Record<string, unknown>>>(await cli("repos", "--json"));
    expect(body).toEqual([{ alias: "demo", path: repo, remote: null, baseBranch: "main", allowed: true }]);
  });

  test("未知命令与未知选项", async () => {
    expect((await cli("nope")).code).toBe(5);
    expect((await cli("run", "x", "--bogus")).code).toBe(5);
  });

  test("缺少配置文件按待配置退出", async () => {
    rmSync(cfgPath, { force: true });
    const r = await cli("status");
    expect(r.code).toBe(3);
    expect(r.err).toContain("找不到配置文件");
  });

  test("守护进程不可达按部件错误退出", async () => {
    writeConfig({ web: { port: 9 } });
    const out: string[] = [];
    const err: string[] = [];
    // 不注入 transport：真实 fetch 连 127.0.0.1:8787，没有监听时立即失败
    const code = await runCli(["status", "--config", cfgPath], { out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("守护进程不可达");
  });
});
