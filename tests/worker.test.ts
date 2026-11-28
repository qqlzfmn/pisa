import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_ENV_ALLOW, loadConfig, type Config } from "../src/config";
import { GitDeliverer } from "../src/deliver";
import { sh } from "../src/git";
import { Router } from "../src/router";
import { Store } from "../src/store";
import type { ChannelAdapter, IncomingMessage, Task, WorkerResult } from "../src/types";
import { Worker, workerEnv } from "../src/worker";

const task: Task = {
  id: "t_env",
  source: "test",
  channel: "cli",
  chatId: "c1",
  requester: "u1",
  repo: "demo",
  prompt: "读一下环境变量",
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
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-env-"));
  roots.push(dir);
  return dir;
}

describe("workerEnv", () => {
  test("只保留白名单里的键，凭据不外泄", () => {
    const env = workerEnv(DEFAULT_ENV_ALLOW, {
      PATH: "/usr/bin",
      HOME: "/home/u",
      PISA_TELEGRAM_TOKEN: "SECRET",
      GH_TOKEN: "SECRET",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/u");
    expect(env.PISA_TELEGRAM_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
  });

  test("白名单外的键即使存在也不复制，缺省键不产生空值", () => {
    expect(workerEnv(["GH_TOKEN", "LANG"], { GH_TOKEN: "SECRET", LANG: "zh_CN.UTF-8" })).toEqual({
      GH_TOKEN: "SECRET",
      LANG: "zh_CN.UTF-8",
    });
    expect(workerEnv(["NOPE"], {})).toEqual({});
  });

  test("配置文件只改 worker.command 时 envAllow 仍取默认值", () => {
    const dir = tempDir();
    const path = join(dir, "pisa.config.json");
    writeFileSync(path, JSON.stringify({ worker: { command: "omp" } }));
    const cfg = loadConfig(path);
    expect(cfg.worker.envAllow).toEqual([...DEFAULT_ENV_ALLOW]);
    expect(DEFAULT_CONFIG.worker.envAllow).toEqual([...DEFAULT_ENV_ALLOW]);
    expect(cfg.worker.verifyTimeoutSec).toBe(600);
  });
});

describe("Worker.run", () => {
  test("子进程拿不到未放行的凭据，但保留白名单变量与适配器注入的 PISA_*", async () => {
    const dir = tempDir();
    // env 本身无法接收 omp 适配器追加的 -e/--mode 等参数，用包装脚本代替直接执行 env
    const printEnv = join(dir, "printenv.sh");
    writeFileSync(printEnv, "#!/bin/sh\nexec env\n");
    chmodSync(printEnv, 0o755);

    const saved = {
      token: process.env.PISA_TELEGRAM_TOKEN,
      gh: process.env.GH_TOKEN,
    };
    process.env.PISA_TELEGRAM_TOKEN = "SECRET";
    process.env.GH_TOKEN = "SECRET";
    try {
      const lines: string[] = [];
      const worker = new Worker(
        { adapter: "omp", command: printEnv, timeoutSec: 30, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );
      const result = await worker.run(task, dir, (line) => lines.push(line), () => false);
      const out = lines.join("\n");

      expect(result.ok).toBe(true);
      expect(out).not.toContain("SECRET");
      expect(out).not.toMatch(/^PISA_TELEGRAM_TOKEN=/m);
      expect(out).not.toMatch(/^GH_TOKEN=/m);
      expect(out).toMatch(/^PATH=/m);
      expect(out).toMatch(/^HOME=/m);
      expect(out).toMatch(/^PISA_WORKDIR=/m);
      expect(out).toMatch(/^PISA_PROGRESS_FILE=/m);
    } finally {
      if (saved.token === undefined) delete process.env.PISA_TELEGRAM_TOKEN;
      else process.env.PISA_TELEGRAM_TOKEN = saved.token;
      if (saved.gh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved.gh;
    }
  });
});

describe("Worker.run · 能力清单", () => {
  test("声明的密钥进子进程，清单随环境变量交给 guard", async () => {
    const dir = tempDir();
    const printEnv = join(dir, "printenv.sh");
    writeFileSync(printEnv, "#!/bin/sh\nexec env\n");
    chmodSync(printEnv, 0o755);

    const saved = { extra: process.env.PISA_EXTRA_TOKEN, gh: process.env.GH_TOKEN };
    process.env.PISA_EXTRA_TOKEN = "ALLOWED_SECRET";
    process.env.GH_TOKEN = "DENIED_SECRET";
    try {
      const read = async (envAllow: string[]) => {
        const lines: string[] = [];
        const worker = new Worker(
          {
            adapter: "omp",
            command: printEnv,
            timeoutSec: 30,
            extraArgs: [],
            concurrency: 1,
            capabilities: {
              default: { envAllow, domains: ["github.com"], writeDirs: [join(dir, "cache")] },
            },
          },
          join(dir, `state-${envAllow.join("-") || "plain"}`),
        );
        const result = await worker.run(
          { ...task, id: `t_cap_${envAllow.join("_") || "plain"}` },
          dir,
          (line) => lines.push(line),
          () => false,
        );
        return { out: lines.join("\n"), result };
      };

      const declared = await read(["PISA_EXTRA_TOKEN"]);
      expect(declared.result.ok).toBe(true);
      expect(declared.out).toMatch(/^PISA_EXTRA_TOKEN=ALLOWED_SECRET$/m);
      expect(declared.out).not.toMatch(/^GH_TOKEN=/m);
      expect(declared.out).toMatch(/^PATH=/m);
      expect(declared.out).toMatch(/^PISA_CAPABILITIES=/m);
      expect(declared.result.capabilities?.envAllow).toContain("PISA_EXTRA_TOKEN");
      expect(declared.result.capabilities?.domains).toEqual(["github.com"]);

      const plain = await read([]);
      expect(plain.out).not.toMatch(/^PISA_EXTRA_TOKEN=/m);
      expect(plain.out).not.toMatch(/^GH_TOKEN=/m);
    } finally {
      if (saved.extra === undefined) delete process.env.PISA_EXTRA_TOKEN;
      else process.env.PISA_EXTRA_TOKEN = saved.extra;
      if (saved.gh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved.gh;
    }
  });
});

/** 父进程再起一个每 100ms 追加 marker 的孙进程；两者都不会自己退出，只有整组被杀才停 */
function treeScript(dir: string, marker: string, pidFile: string): string {
  const script = join(dir, "parent.sh");
  writeFileSync(
    script,
    `#!/bin/sh\n( while :; do echo tick >> '${marker}'; sleep 0.1; done ) &\necho $! > '${pidFile}'\nsleep 300\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

function markerLines(file: string): number {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function waitFor(what: string, ok: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() >= until) throw new Error(`等不到：${what}`);
    await Bun.sleep(20);
  }
}

/** 0 号信号探活：还在返回 null，已经退出返回错误码（正常退出为 ESRCH） */
function probe(pid: number): string | null {
  try {
    process.kill(pid, 0);
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? "?";
  }
}

function readPid(file: string): number {
  return Number(readFileSync(file, "utf8").trim());
}

/** 断言失败时也别把孙进程留在机器上 */
function killGroup(file: string): void {
  if (!existsSync(file)) return;
  try {
    process.kill(-readPid(file), "SIGKILL");
  } catch {
    /* 已经没了 */
  }
}

describe("Worker.run · 取消与超时结束整个进程树", () => {
  test(
    "取消后孙进程停止写 marker 并退出进程表",
    async () => {
      const dir = tempDir();
      const marker = join(dir, "marker.txt");
      const pidFile = join(dir, "grandchild.pid");
      const worker = new Worker(
        { adapter: "omp", command: treeScript(dir, marker, pidFile), timeoutSec: 30, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );
      let cancelled = false;
      try {
        const run = worker.run(task, dir, () => {}, () => cancelled);
        await waitFor("marker 开始增长", () => markerLines(marker) >= 2);
        const pid = readPid(pidFile);
        cancelled = true;

        const result = await run;
        expect(result.error).toBe("任务已取消");

        const stopped = markerLines(marker);
        // 真实时钟：验收要看「进程死后 1.5s 内文件不再增长」，假的时钟推不动别的进程。
        await Bun.sleep(1500);
        expect(markerLines(marker)).toBe(stopped);
        expect(probe(pid)).toBe("ESRCH");
      } finally {
        cancelled = true;
        killGroup(pidFile);
      }
    },
    15_000,
  );

  test(
    "超时后孙进程停止写 marker 并退出进程表",
    async () => {
      const dir = tempDir();
      const marker = join(dir, "marker.txt");
      const pidFile = join(dir, "grandchild.pid");
      const worker = new Worker(
        { adapter: "omp", command: treeScript(dir, marker, pidFile), timeoutSec: 1, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );
      try {
        const run = worker.run(task, dir, () => {}, () => false);
        await waitFor("marker 开始增长", () => markerLines(marker) >= 1);
        const pid = readPid(pidFile);

        const result = await run;
        expect(result.error).toBe("执行超时（1s）");

        const stopped = markerLines(marker);
        // 真实时钟：验收要看「进程死后 1.5s 内文件不再增长」，假的时钟推不动别的进程。
        await Bun.sleep(1500);
        expect(markerLines(marker)).toBe(stopped);
        expect(probe(pid)).toBe("ESRCH");
      } finally {
        killGroup(pidFile);
      }
    },
    15_000,
  );
});

class RecordingChannel implements ChannelAdapter {
  name = "fake";
  sent: string[] = [];
  async start(): Promise<void> {}
  async send(_chatId: string, text: string): Promise<{ messageId: string }> {
    this.sent.push(text);
    return { messageId: String(this.sent.length) };
  }
  async stop(): Promise<void> {}
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-repo-"));
  sh(["git", "init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(["git", "-C", dir, "add", "-A"]);
  sh(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

describe("Worker.run · 收尾顺序", () => {
  test(
    "取消时先停写，再删工作副本",
    async () => {
      const repo = makeRepo();
      const stateDir = tempDir();
      const marker = join(tempDir(), "marker.txt");
      const pidFile = join(tempDir(), "grandchild.pid");
      const cfg: Config = {
        trigger: "/pisa",
        dmWithoutTrigger: true,
        whitelist: { users: ["u1"], repos: ["demo"] },
        repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
        worker: {
          adapter: "omp",
          command: treeScript(tempDir(), marker, pidFile),
          timeoutSec: 30,
          extraArgs: [],
          concurrency: 1,
        },
        delivery: { push: false, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
        channels: { cli: true },
        stateDir,
      };
      const store = new Store(":memory:");
      const channel = new RecordingChannel();
      const router = new Router({
        cfg,
        store,
        worker: new Worker(cfg.worker, stateDir),
        deliverer: new GitDeliverer(cfg),
        channel,
      });
      try {
        const message: IncomingMessage = {
          eventId: "evt-order",
          channel: "fake",
          chatId: "c1",
          userId: "u1",
          text: "/pisa 取消顺序",
        };
        await router.handle(message);
        const t = store.recentTasks()[0]!;
        const workdir = join(stateDir, "worktrees", t.id);
        const drain = router.drainOnce();

        await waitFor("marker 开始增长", () => markerLines(marker) >= 2);
        const pid = readPid(pidFile);
        store.requestCancel(t.id);

        // 同一循环里观察两件事：marker 何时最后一次增长，工作副本何时消失
        let lines = markerLines(marker);
        let grewAt = 0;
        let goneAt = 0;
        let atRemoval = 0;
        for (let tick = 1; goneAt === 0; tick += 1) {
          if (tick > 750) throw new Error("15 秒内工作副本没有消失");
          await Bun.sleep(20);
          const now = markerLines(marker);
          if (now > lines) {
            lines = now;
            grewAt = tick;
          }
          if (!existsSync(workdir)) {
            goneAt = tick;
            atRemoval = now;
          }
        }
        await drain;

        expect(store.get(t.id)?.status).toBe("cancelled");
        expect(grewAt).toBeGreaterThan(0);
        expect(goneAt).toBeGreaterThan(grewAt);
        // 真实时钟：删除工作副本后再看半秒，确认没有残留进程往 marker 里补写。
        await Bun.sleep(500);
        expect(markerLines(marker)).toBe(atRemoval);
        expect(probe(pid)).toBe("ESRCH");
      } finally {
        store.close();
        rmSync(repo, { recursive: true, force: true });
        killGroup(pidFile);
      }
    },
    20_000,
  );
});
