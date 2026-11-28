import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type Config } from "../src/config";
import {
  capabilityEnv,
  defaultTaskCapability,
  deniedFor,
  resolveCapability,
  runtimeCapability,
} from "../src/capability";
import {
  blockBash,
  checkFilePath,
  defaultCapability,
  parseCapabilityEnv,
  type GuardCapability,
} from "../extensions/guard";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { sh } from "../src/git";
import { taskJson } from "../src/status";
import type { ChannelAdapter, IncomingMessage, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";

const WORKDIR = "/work/repo";
const REPO = { alias: "demo", path: "/work/demo", baseBranch: "main" };

function config(capabilities: Config["capabilities"]): Config {
  return { ...DEFAULT_CONFIG, capabilities };
}

function task(over: Partial<Task> & { id: string }): Task {
  return {
    source: `seed:${over.id}`,
    channel: "cli",
    chatId: "c1",
    requester: "u1",
    repo: "demo",
    prompt: "做事",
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
    ...over,
  };
}

describe("resolveCapability", () => {
  test("默认拒绝：没有额外目录、密钥、域名与 GUI", () => {
    const cap = resolveCapability(config(undefined), REPO, "t_1");
    expect(cap.read).toEqual([]);
    expect(cap.write).toEqual([]);
    expect(cap.secrets).toEqual([]);
    expect(cap.domains).toEqual([]);
    expect(cap.gui).toBe(false);
    expect(cap.denied).toContain("网络访问");
    expect(cap.denied).toContain("GUI");
    expect(cap.denied).toContain("git push");
  });

  test("default → 仓库 → 任务 合并，数组取并集，gui 后层覆盖", () => {
    const cfg = config({
      default: { domains: ["base.example.com"], secrets: ["BASE_TOKEN"], gui: true },
      repos: {
        demo: { domains: ["example.com"], secrets: ["GH_TOKEN"], read: ["../shared"], gui: true },
      },
      tasks: {
        t_1: { write: ["cache"], secrets: ["NPM_TOKEN"], gui: false },
      },
    });
    const cap = resolveCapability(cfg, REPO, "t_1");
    expect(cap.domains).toEqual(["base.example.com", "example.com"]);
    expect(cap.secrets).toEqual(["BASE_TOKEN", "GH_TOKEN", "NPM_TOKEN"]);
    expect(cap.read).toEqual(["/work/shared"]);
    expect(cap.write).toEqual(["/work/demo/cache"]);
    expect(cap.gui).toBe(false);
    expect(cap.denied).not.toContain("网络访问");
    expect(cap.denied).toContain("GUI");
  });

  test("任务号不同不继承任务层能力", () => {
    const cfg = config({ tasks: { t_1: { write: ["cache"] } } });
    expect(resolveCapability(cfg, REPO, "t_2").write).toEqual([]);
  });

  test("运行时快照并入工作目录，写目录同时可读", () => {
    const cap = resolveCapability(
      config({ repos: { demo: { read: ["/data/shared"], write: ["/data/cache"] } } }),
      REPO,
    );
    const runtime = runtimeCapability(cap, WORKDIR);
    expect(runtime.write).toEqual([WORKDIR, "/data/cache"]);
    expect(runtime.read).toEqual([WORKDIR, "/data/shared", "/data/cache"]);
    const env = capabilityEnv({ ...cap, gui: true }, WORKDIR);
    expect(env.PISA_GUI).toBe("1");
    const parsed = JSON.parse(env.PISA_CAPABILITY!) as { read: string[]; write: string[]; gui: boolean };
    expect(parsed.write).toContain(WORKDIR);
    expect(parsed.gui).toBe(true);
  });

  test("默认能力与 deniedFor 可独立使用", () => {
    expect(defaultTaskCapability().denied).toEqual(deniedFor([], false));
    expect(deniedFor(["example.com"], true)).not.toContain("网络访问");
  });
});

describe("guard · 默认拒绝", () => {
  test("网络命令与未知域名被拒", () => {
    expect(blockBash("curl https://example.com", WORKDIR)).toContain("域名");
    expect(blockBash("git clone https://github.com/x/y", WORKDIR)).toContain("域名");
    expect(blockBash("bun install", WORKDIR)).toContain("域名");
  });

  test("GUI 命令被拒", () => {
    expect(blockBash("open .", WORKDIR)).toContain("GUI");
    expect(blockBash("osascript -e 'return 1'", WORKDIR)).toContain("GUI");
  });

  test("越界读路径与写路径被拒", () => {
    expect(blockBash("cat /etc/passwd", WORKDIR)).toContain("路径");
    expect(blockBash("echo x > /etc/passwd", WORKDIR)).toContain("路径");
    expect(blockBash("touch /data/cache/x", WORKDIR)).toContain("写路径");
  });

  test("工作目录与临时目录内的普通命令放行", () => {
    expect(blockBash("ls -la", WORKDIR)).toBeNull();
    expect(blockBash("cat src/a.ts", WORKDIR)).toBeNull();
    expect(blockBash("echo hi > /tmp/pisa-x", WORKDIR)).toBeNull();
    expect(blockBash("bun test", WORKDIR)).toBeNull();
  });
});

describe("guard · 显式放行", () => {
  const cap: GuardCapability = parseCapabilityEnv(
    JSON.stringify({
      read: ["/data/shared"],
      write: ["/data/cache"],
      domains: ["example.com", "*.api.example.com"],
      gui: true,
    }),
    WORKDIR,
  );

  test("域名白名单与通配符", () => {
    expect(blockBash("curl https://example.com/x", WORKDIR, cap)).toBeNull();
    expect(blockBash("curl https://v1.api.example.com/x", WORKDIR, cap)).toBeNull();
    expect(blockBash("curl https://other.example.com/x", WORKDIR, cap)).toContain("域名");
    expect(blockBash("curl https://example.net/x", WORKDIR, cap)).toContain("域名");
  });

  test("可读目录只读、可写目录可写", () => {
    expect(blockBash("cat /data/shared/a", WORKDIR, cap)).toBeNull();
    expect(blockBash("touch /data/cache/a", WORKDIR, cap)).toBeNull();
    expect(blockBash("touch /data/shared/a", WORKDIR, cap)).toContain("写路径");
  });

  test("GUI 单独开关", () => {
    expect(blockBash("open .", WORKDIR, cap)).toBeNull();
    expect(blockBash("open .", WORKDIR, { ...cap, gui: false })).toContain("GUI");
  });

  test("文件工具按读/写判定", () => {
    expect(checkFilePath("/data/shared/a", cap, false, WORKDIR)).toBeNull();
    expect(checkFilePath("/data/shared/a", cap, true, WORKDIR)).toContain("写路径");
    expect(checkFilePath("/data/cache/a", cap, true, WORKDIR)).toBeNull();
    expect(checkFilePath("/etc/passwd", cap, false, WORKDIR)).toContain("读路径");
  });

  test("坏 JSON 回落到默认拒绝", () => {
    const broken = parseCapabilityEnv("{oops", WORKDIR);
    expect(broken.domains).toEqual([]);
    expect(broken.gui).toBe(false);
    expect(broken.write).toEqual(defaultCapability(WORKDIR).write);
  });
});

describe("任务记录审计", () => {
  test("能力快照与被拒事件写入任务记录并投影到 TaskJson", () => {
    const store = new Store(":memory:");
    try {
      const cap = resolveCapability(config({ repos: { demo: { domains: ["example.com"] } } }), REPO, "t_1");
      store.insertTask(task({ id: "t_1", capability: cap }));
      expect(store.get("t_1")?.capability?.domains).toEqual(["example.com"]);

      store.appendBlocked("t_1", [
        { ts: 1, tool: "bash", detail: "curl https://other.com", reason: "域名不在白名单：other.com" },
      ]);
      store.appendBlocked("t_1", [
        { ts: 2, tool: "write", detail: "/etc/passwd", reason: "写路径不在可写目录：/etc/passwd" },
      ]);

      const saved = store.get("t_1")!;
      expect(saved.blocked).toHaveLength(2);
      expect(saved.blocked?.[0]?.reason).toContain("other.com");
      const json = taskJson(saved);
      expect(json.capability?.domains).toEqual(["example.com"]);
      expect(json.blocked).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("Router 派活时写入能力快照，Worker 返回后追加被拒事件", async () => {
    const repo = mkdtempSync(join(tmpdir(), "pisa-cap-repo-"));
    const stateDir = mkdtempSync(join(tmpdir(), "pisa-cap-state-"));
    sh(["git", "init", "-q", "-b", "main"], repo);
    writeFileSync(join(repo, "README.md"), "hello\n");
    sh(["git", "-C", repo, "add", "-A"]);
    sh(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);

    class FakeChannel implements ChannelAdapter {
      name = "fake";
      async start(): Promise<void> {}
      async send(): Promise<void> {}
      async stop(): Promise<void> {}
    }

    const cfg: Config = {
      ...DEFAULT_CONFIG,
      trigger: "/pisa",
      whitelist: { users: ["u1"], repos: ["demo"] },
      repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
      worker: { ...DEFAULT_CONFIG.worker, command: "noop", concurrency: 1 },
      delivery: { ...DEFAULT_CONFIG.delivery, push: false, pr: false },
      channels: { cli: true },
      stateDir,
      capabilities: {
        repos: { demo: { read: ["../shared"], secrets: ["GH_TOKEN"], domains: ["example.com"], gui: true } },
      },
    };
    const store = new Store(":memory:");
    const worker: WorkerRunner = {
      async run(task, workdir): Promise<WorkerResult> {
        expect(task.capability?.domains).toEqual(["example.com"]);
        expect(task.capability?.secrets).toEqual(["GH_TOKEN"]);
        expect(task.capability?.gui).toBe(true);
        expect(task.capability?.read).toEqual([join(repo, "..", "shared")]);
        expect(workdir.endsWith(task.id)).toBe(true);
        return {
          ok: true,
          summary: "完成",
          exitCode: 0,
          blocked: [{ ts: 1, tool: "bash", detail: "curl https://other.com", reason: "域名不在白名单：other.com" }],
        };
      },
    };
    const router = new Router({ cfg, store, worker, deliverer: new GitDeliverer(cfg), channel: new FakeChannel() });
    try {
      const message: IncomingMessage = {
        eventId: "evt-1",
        channel: "cli",
        chatId: "c1",
        userId: "u1",
        text: "/pisa 做事",
      };
      await router.handle(message);
      const queued = store.recentTasks()[0]!;
      expect(queued.capability).not.toBeNull();
      await router.drainOnce();
      const done = store.get(queued.id)!;
      expect(done.capability?.write).toEqual([]);
      expect(done.capability?.domains).toEqual(["example.com"]);
      expect(done.blocked).toHaveLength(1);
      expect(done.blocked?.[0]?.reason).toContain("other.com");
    } finally {
      router.stop(10);
      store.close();
      rmSync(repo, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
