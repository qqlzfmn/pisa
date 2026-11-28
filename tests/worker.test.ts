import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  test("能力清单生成环境：放行 secrets、注入 PISA_CAPABILITY、GUI 默认关闭", async () => {
    const dir = tempDir();
    const printEnv = join(dir, "printenv.sh");
    writeFileSync(printEnv, "#!/bin/sh\nexec env\n");
    chmodSync(printEnv, 0o755);

    const saved = {
      gh: process.env.GH_TOKEN,
      npm: process.env.NPM_TOKEN,
      display: process.env.DISPLAY,
    };
    process.env.GH_TOKEN = "CAP_GH";
    process.env.NPM_TOKEN = "CAP_NPM";
    process.env.DISPLAY = ":99";
    try {
      const lines: string[] = [];
      const worker = new Worker(
        { adapter: "omp", command: printEnv, timeoutSec: 30, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );
      const capTask: Task = {
        ...task,
        id: "t_cap",
        capability: {
          read: ["/data/shared"],
          write: ["/data/cache"],
          secrets: ["GH_TOKEN"],
          domains: ["example.com"],
          gui: false,
          denied: ["网络访问", "GUI"],
        },
      };
      const result = await worker.run(capTask, dir, (line) => lines.push(line), () => false);
      const out = lines.join("\n");

      expect(result.ok).toBe(true);
      expect(out).toMatch(/^GH_TOKEN=CAP_GH$/m);
      expect(out).not.toMatch(/^NPM_TOKEN=/m);
      expect(out).not.toMatch(/^DISPLAY=/m);
      expect(out).toMatch(/^PISA_GUI=0$/m);
      expect(out).toMatch(/^PISA_CAPABILITY=/m);
      const capabilityLine = out.split("\n").find((line) => line.startsWith("PISA_CAPABILITY="))!;
      const parsed = JSON.parse(capabilityLine.slice("PISA_CAPABILITY=".length)) as {
        read: string[];
        write: string[];
      };
      expect(parsed.read).toContain("/data/shared");
      expect(parsed.write).toContain("/data/cache");
      expect(out).toContain("[pisa] capability · env=");
      expect(out).toContain("[pisa] capability · write=");
      expect(out).toContain("[pisa] capability · blocked=");
    } finally {
      if (saved.gh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = saved.gh;
      if (saved.npm === undefined) delete process.env.NPM_TOKEN;
      else process.env.NPM_TOKEN = saved.npm;
      if (saved.display === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = saved.display;
    }
  });

  test("gui=true 透传图形环境变量，PISA_GUI=1", async () => {
    const dir = tempDir();
    const printEnv = join(dir, "printenv.sh");
    writeFileSync(printEnv, "#!/bin/sh\nexec env\n");
    chmodSync(printEnv, 0o755);

    const saved = process.env.DISPLAY;
    process.env.DISPLAY = ":98";
    try {
      const lines: string[] = [];
      const worker = new Worker(
        { adapter: "omp", command: printEnv, timeoutSec: 30, extraArgs: [], concurrency: 1 },
        join(dir, "state"),
      );
      const capTask: Task = {
        ...task,
        id: "t_gui",
        capability: {
          read: [],
          write: [],
          secrets: [],
          domains: [],
          gui: true,
          denied: ["网络访问"],
        },
      };
      const result = await worker.run(capTask, dir, (line) => lines.push(line), () => false);
      const out = lines.join("\n");
      expect(result.ok).toBe(true);
      expect(out).toMatch(/^DISPLAY=:98$/m);
      expect(out).toMatch(/^PISA_GUI=1$/m);
    } finally {
      if (saved === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = saved;
    }
  });
});
