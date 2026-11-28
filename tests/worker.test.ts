import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, DEFAULT_ENV_ALLOW, loadConfig } from "../src/config";
import { Worker, workerEnv } from "../src/worker";
import type { Task } from "../src/types";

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

describe("Worker.run · 取消与超时清掉整个进程组", () => {
  async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await Bun.sleep(20);
    }
    return pred();
  }

  function markerLines(file: string): number {
    try {
      return readFileSync(file, "utf8").split("\n").length - 1;
    } catch {
      return 0;
    }
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** 父进程后台起一个每 100ms 追加 marker 的孙进程，再一直 wait；返回可观测的文件路径 */
  function spawnFamily(dir: string): { script: string; marker: string; pidFile: string } {
    const marker = join(dir, "marker.txt");
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "family.sh");
    writeFileSync(
      script,
      `#!/bin/sh\nsh -c 'while true; do echo marker >> "${marker}"; sleep 0.1; done' &\necho $! > "${pidFile}"\nwait\n`,
    );
    chmodSync(script, 0o755);
    return { script, marker, pidFile };
  }

  for (const kind of ["cancel", "timeout"] as const) {
    test(`${kind} 后孙进程停止写、run 返回时已不存在（dropWorktree 在其后）`, async () => {
      const dir = tempDir();
      const { script, marker, pidFile } = spawnFamily(dir);
      const started = Date.now();
      const worker = new Worker(
        { adapter: "omp", command: script, timeoutSec: kind === "timeout" ? 1 : 30, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );

      const running = worker.run(
        { ...task, id: `t_kill_${kind}` },
        dir,
        () => {},
        () => kind === "cancel" && Date.now() - started > 300,
      );
      // 先确认孙进程确实在写，否则后面的“停止”没有意义
      expect(await waitFor(() => markerLines(marker) >= 2, 3000)).toBe(true);
      const result = await running;

      // Router 在 run 返回后才 dropWorktree：此刻孙进程必须已经写不动了
      const gpid = Number(readFileSync(pidFile, "utf8").trim());
      const atDrop = { alive: alive(gpid), lines: markerLines(marker) };
      // 真实进程与信号，没有可控时钟可替代：观察 2 秒确认没有迟到写入
      await Bun.sleep(2000);

      expect(result.ok).toBe(false);
      if (kind === "cancel") expect(result.error).toBe("任务已取消");
      else expect(result.error).toMatch(/^执行超时/);
      expect(atDrop.alive).toBe(false);
      expect(markerLines(marker)).toBe(atDrop.lines);
      expect(() => process.kill(gpid, 0)).toThrow(/ESRCH/);
    }, 15_000);
  }
});
