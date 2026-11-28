import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blockedCommands,
  domainAllowed,
  pathViolation,
  resolveCapabilities,
  runtimeManifest,
  type CapabilityProfile,
} from "../src/capabilities";
import { DEFAULT_CONFIG, type Config } from "../src/config";
import { Store } from "../src/store";
import type { Task } from "../src/types";
import { blockBash } from "../extensions/guard";

const WORKDIR = "/work/repo";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-caps-"));
  roots.push(dir);
  return dir;
}

function configWith(patch: Partial<Config>): Config {
  return { ...DEFAULT_CONFIG, ...patch, worker: { ...DEFAULT_CONFIG.worker, ...(patch.worker ?? {}) } };
}

const PROFILE: CapabilityProfile = {
  read: ["."],
  write: [".", "/tmp/demo"],
  env: ["PATH"],
  domains: ["example.com"],
  gui: true,
  blocked: ["pytest"],
};

describe("resolveCapabilities", () => {
  test("默认清单只有工作副本，域名与 GUI 都拒绝", () => {
    const caps = resolveCapabilities(configWith({}), "demo");
    expect(caps.read).toEqual(["."]);
    expect(caps.write).toEqual(["."]);
    expect(caps.domains).toEqual([]);
    expect(caps.gui).toBe(false);
    expect(caps.env).toEqual([...DEFAULT_CONFIG.worker.envAllow!]);
    expect(blockedCommands(caps)).toContain("curl");
    expect(blockedCommands(caps)).toContain("open");
  });

  test("默认 < 仓库 < 任务类型三层覆盖，环境变量只增不减", () => {
    const cfg = configWith({
      capabilities: {
        default: { domains: ["base.example"], blocked: ["pytest"], env: ["PISA_TEST_A"] },
        repos: { demo: { domains: ["example.com"], gui: true, env: ["PISA_TEST_B"], write: ["."] } },
        modes: { review: { read: [".", "/srv/readonly"], write: [], gui: false } },
        tasks: { t_special: { domains: ["special.example"], gui: false } },
      },
    });
    const work = resolveCapabilities(cfg, "demo", "work");
    expect(work.domains).toEqual(["example.com"]);
    expect(work.gui).toBe(true);
    expect(work.write).toEqual(["."]);
    expect(work.env).toEqual([...DEFAULT_CONFIG.worker.envAllow!, "PISA_TEST_A", "PISA_TEST_B"]);
    expect(work.blocked).toEqual(["pytest"]);

    const review = resolveCapabilities(cfg, "demo", "review");
    expect(review.read).toEqual([".", "/srv/readonly"]);
    expect(review.write).toEqual([]);
    expect(review.gui).toBe(false);
    expect(review.domains).toEqual(["example.com"]);

    const special = resolveCapabilities(cfg, "demo", "work", "t_special");
    expect(special.domains).toEqual(["special.example"]);
    expect(special.gui).toBe(false);
    expect(special.env).toContain("PISA_TEST_B");
  });

  test("生成的 blocked 命令：域名声明后放行网络命令，GUI 打开后放行 GUI 命令", () => {
    const blocked = blockedCommands(PROFILE);
    expect(blocked).toContain("pytest");
    expect(blocked).not.toContain("curl");
    expect(blocked).not.toContain("open");
  });
});

describe("域名匹配", () => {
  test("精确与子域放行，其它域名拒绝", () => {
    expect(domainAllowed("example.com", ["example.com"])).toBe(true);
    expect(domainAllowed("api.example.com", ["example.com"])).toBe(true);
    expect(domainAllowed("evil-example.com", ["example.com"])).toBe(false);
    expect(domainAllowed("example.com.evil.com", ["example.com"])).toBe(false);
    expect(domainAllowed("example.com:8443", [".example.com"])).toBe(true);
  });
});

describe("blockBash · 默认拒绝", () => {
  test("网络、GUI、工作副本外的写入默认拦截", () => {
    expect(blockBash("curl https://example.com", WORKDIR)).not.toBeNull();
    expect(blockBash("open foo", WORKDIR)).not.toBeNull();
    expect(blockBash("echo hi > /tmp/a", WORKDIR)).not.toBeNull();
    expect(blockBash("git fetch origin", WORKDIR)).not.toBeNull();
  });

  test("工作目录内的读写与只读命令放行", () => {
    expect(blockBash("ls -la", WORKDIR)).toBeNull();
    expect(blockBash("echo hi > out.txt", WORKDIR)).toBeNull();
    expect(blockBash("mkdir -p build/nested", WORKDIR)).toBeNull();
    expect(blockBash("cp build/a.txt build/b.txt", WORKDIR)).toBeNull();
  });
});

describe("blockBash · 显式放行", () => {
  const caps = runtimeManifest(PROFILE, WORKDIR);
  const blocked = (cmd: string) => blockBash(cmd, WORKDIR, caps);

  test("声明的域名、GUI 与可写目录放行", () => {
    expect(blocked("curl https://api.example.com/x")).toBeNull();
    expect(blocked("open foo")).toBeNull();
    expect(blocked("echo hi > /tmp/demo/a")).toBeNull();
    expect(blocked("cp build/a.txt /tmp/demo/b")).toBeNull();
    expect(blocked("git fetch origin")).toBeNull();
  });

  test("未声明的域名、目录与命令仍拦截", () => {
    expect(blocked("curl https://evil.com")).not.toBeNull();
    expect(blocked("echo hi > /tmp/other/a")).not.toBeNull();
    expect(blocked("pytest -q")).not.toBeNull();
  });

  test("可写目录之外的相对路径也拒绝", () => {
    expect(blocked("mkdir ../escape")).not.toBeNull();
  });
});

describe("文件工具路径", () => {
  const caps = runtimeManifest(PROFILE, WORKDIR);

  test("写类工具必须落在可写目录，读类工具可读可写目录", () => {
    expect(pathViolation("/work/repo/a.ts", "write", caps, WORKDIR)).toBeNull();
    expect(pathViolation("/tmp/demo/a.ts", "write", caps, WORKDIR)).toBeNull();
    expect(pathViolation("/tmp/other/a.ts", "write", caps, WORKDIR)).not.toBeNull();
    expect(pathViolation("/work/repo/a.ts", "read", caps, WORKDIR)).toBeNull();
    expect(pathViolation("/etc/passwd", "read", caps, WORKDIR)).not.toBeNull();
  });

  test("工作目录为空时拒绝", () => {
    expect(pathViolation("a.ts", "read", caps, "")).toContain("工作目录");
  });
});

describe("任务记录保存能力清单", () => {
  test("insertTask 后读回同一份清单", () => {
    const task: Task = {
      id: "t_caps",
      source: "seed:caps",
      channel: "cli",
      chatId: "c1",
      requester: "u1",
      repo: "demo",
      prompt: "检查能力清单",
      status: "queued",
      branch: null,
      prUrl: null,
      sessionId: null,
      baseRef: null,
      context: null,
      replyPr: null,
      replyIssue: null,
      replyRepo: null,
      capabilities: PROFILE,
      summary: null,
      error: null,
      createdAt: 0,
      startedAt: null,
      endedAt: null,
      cancelRequested: false,
    };
    const store = new Store(":memory:");
    store.insertTask(task);
    expect(store.get("t_caps")?.capabilities).toEqual(PROFILE);
    store.close();
  });
});

describe("Worker 扩展记录越界事件", () => {
  test("越界 bash 返回 block 并写 progress jsonl", async () => {
    const dir = tempDir();
    const progress = join(dir, "progress.jsonl");
    const saved = {
      file: process.env.PISA_PROGRESS_FILE,
      workdir: process.env.PISA_WORKDIR,
      caps: process.env.PISA_CAPABILITIES,
    };
    process.env.PISA_PROGRESS_FILE = progress;
    process.env.PISA_WORKDIR = join(dir, "work");
    process.env.PISA_CAPABILITIES = JSON.stringify(runtimeManifest(PROFILE, join(dir, "work")));
    try {
      // 静态 import 不能替代：扩展在模块初始化时读取 PISA_*，必须先设环境再加载
      const mod = (await import("../extensions/pisa-worker")) as {
        default: (pi: { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => void }) => Promise<void>;
      };
      const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
      await mod.default({ on: (name, handler) => void (handlers[name] = handler) });
      const call = handlers.tool_call!;
      const block = call({ toolName: "bash", input: { command: "curl https://evil.com" } }, {});
      expect(block).toMatchObject({ block: true });
      const lines = readFileSync(progress, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; reason?: string });
      const last = lines.at(-1)!;
      expect(last.type).toBe("blocked");
      expect(last.reason).toContain("evil.com");
    } finally {
      if (saved.file === undefined) delete process.env.PISA_PROGRESS_FILE;
      else process.env.PISA_PROGRESS_FILE = saved.file;
      if (saved.workdir === undefined) delete process.env.PISA_WORKDIR;
      else process.env.PISA_WORKDIR = saved.workdir;
      if (saved.caps === undefined) delete process.env.PISA_CAPABILITIES;
      else process.env.PISA_CAPABILITIES = saved.caps;
    }
  });
});
