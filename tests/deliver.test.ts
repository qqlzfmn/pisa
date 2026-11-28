import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitDeliverer } from "../src/deliver";
import { EffectQueue } from "../src/effects";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { commitAll, createWorktree, hasCredential, isSensitivePath, pushBranch, sh, type ExecResult } from "../src/git";
import type { Config } from "../src/config";
import type { ChannelAdapter, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";

const baseTask: Task = {
  id: "t_seed",
  source: "s",
  channel: "fake",
  chatId: "c1",
  requester: "u1",
  repo: "demo",
  prompt: "敏感路径",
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

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-deliver-repo-"));
  sh(["git", "init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "a.txt"), "base\n");
  sh(["git", "-C", dir, "add", "-A"]);
  sh(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

function makeCfg(repo: string, stateDir: string, push = false): Config {
  return {
    trigger: "/pisa",
    dmWithoutTrigger: true,
    whitelist: { users: ["u1"], repos: ["demo"] },
    repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
    worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
    delivery: { push, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
    channels: { cli: true },
    stateDir,
  };
}

/** 工作副本里同时写入普通改动与敏感文件 */
function writeSecrets(workdir: string): void {
  writeFileSync(join(workdir, ".env"), "TOKEN=1\n");
  mkdirSync(join(workdir, ".github/workflows"), { recursive: true });
  writeFileSync(join(workdir, ".github/workflows/ci.yml"), "on: push\n");
}

class FakeChannel implements ChannelAdapter {
  name = "fake";
  sent: Array<{ chatId: string; text: string }> = [];
  async start(): Promise<void> {}
  async send(chatId: string, text: string): Promise<{ messageId: string }> {
    this.sent.push({ chatId, text });
    return { messageId: String(this.sent.length) };
  }
  async stop(): Promise<void> {}
}

describe("isSensitivePath", () => {
  test("凭据、私钥与 CI 工作流命中", () => {
    const hits = [
      ".github/workflows/ci.yml",
      ".github/actions/setup/action.yml",
      ".env",
      ".env.local",
      "config/.env.production",
      "deploy/server.pem",
      "certs/a.key",
      "keys/id_rsa",
      "keys/id_ed25519",
      ".npmrc",
      "service/.netrc",
      "config/secrets.json",
    ];
    expect(hits.filter((path) => !isSensitivePath(path))).toEqual([]);
  });

  test("普通源码与文档不误伤", () => {
    const misses = ["a.txt", "src/env.ts", "src/key.ts", "docs/workflows.md", ".github/ISSUE_TEMPLATE/bug.md", "keyboard.keymap"];
    expect(misses.filter(isSensitivePath)).toEqual([]);
  });
});

/** 拼出来的特征串：源码里不留完整样例，避免这份测试文件自己命中内容扫描 */
const privateKey = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");

describe("hasCredential", () => {
  test("私钥块、平台 token 与 JWT 命中", () => {
    const hits = [
      privateKey,
      "AKIA" + "ABCDEFGHIJKLMNOP",
      "ghp_" + "A".repeat(36),
      "github_pat_" + "B".repeat(24),
      "sk-" + "C".repeat(32),
      "sk-proj-" + "E".repeat(30),
      "xoxb-" + "123456789012",
      ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0In0", "c2lnbmF0dXJl"].join("."),
    ];
    expect(hits.filter((line) => !hasCredential(line))).toEqual([]);
  });

  test("普通文本与等长随机串不误伤", () => {
    const misses = [
      "abcdefghijklmnopqrstuvwxyz012345",
      "sk-learn is a library",
      "task-sk-abcdefghij",
      "sk-proj-short",
      "AKIA is a word in prose",
      "docs example: ghp_ short",
    ];
    expect(misses.filter(hasCredential)).toEqual([]);
  });
});

describe("交付提交按内容拦截凭据", () => {
  let repo: string;

  beforeEach(() => {
    repo = makeRepo();
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("改名或内联的凭据整份剔出索引，等长普通串照常提交", () => {
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "notes.txt"), `${privateKey}\nMIIEowIBAAKCAQEA\n`);
    writeFileSync(join(repo, "README.md"), `# 文档\n${"ghp_" + "A".repeat(30)}\n`);
    writeFileSync(join(repo, "凭据.txt"), `${privateKey}\n`);
    writeFileSync(join(repo, "plain.txt"), "abcdefghijklmnopqrstuvwxyz012345\n");

    const res = commitAll(repo, "content", "t", "t@t");

    expect(res.code).toBe(0);
    expect(res.blocked).toEqual(["README.md", "notes.txt", "凭据.txt"]);
    expect(res.files).toEqual(["a.txt", "plain.txt"]);
    const shown = sh(["git", "-C", repo, "show", "--name-only", "--format=", "HEAD"]).out.split("\n").filter(Boolean);
    expect(shown).toEqual(["a.txt", "plain.txt"]);
  });

  test("只扫本次新增行：已提交的样例文本不误伤", () => {
    writeFileSync(join(repo, "sample.txt"), `${privateKey}\n`);
    sh(["git", "-C", repo, "add", "-A"]);
    expect(sh(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "sample"]).code).toBe(0);
    writeFileSync(join(repo, "sample.txt"), `${privateKey}\nordinary line\n`);

    const res = commitAll(repo, "append", "t", "t@t");

    expect(res.code).toBe(0);
    expect(res.files).toEqual(["sample.txt"]);
    expect(res.blocked).toEqual([]);
  });
});

describe("GitDeliverer 敏感路径分拣", () => {
  let repo: string;
  let stateDir: string;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-deliver-state-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** 父分支上挂一个工作副本 */
  function setup(): string {
    expect(sh(["git", "-C", repo, "branch", "pisa/parent", "main"]).code).toBe(0);
    const workdir = join(stateDir, "wt");
    expect(createWorktree(repo, workdir, "pisa/parent").code).toBe(0);
    return workdir;
  }

  function outbox(deliverer: GitDeliverer): EffectQueue {
    const handlers = deliverer.effectHandlers();
    return new EffectQueue(new Store(":memory:")).register("push", handlers.push).register("pr", handlers.pr);
  }

  test("敏感文件不进入提交，回执给出 blocked 清单", async () => {
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    writeSecrets(workdir);
    const cfg = makeCfg(repo, stateDir);
    const deliverer = new GitDeliverer(cfg);

    const res = await deliverer.deliver({ ...baseTask, id: "t_mixed", branch: "pisa/parent" }, workdir, cfg.repos[0]!, outbox(deliverer));

    expect(res.files).toEqual(["a.txt"]);
    expect(res.blocked).toEqual([".env", ".github/workflows/ci.yml"]);
    expect(res.pushed).toBe(false);
    const shown = sh(["git", "-C", workdir, "show", "--name-only", "--format=", "HEAD"]).out.split("\n").filter(Boolean);
    expect(shown).toEqual(["a.txt"]);
  });

  test("改动全被拦下时不产生空提交", async () => {
    const workdir = setup();
    writeSecrets(workdir);
    const cfg = makeCfg(repo, stateDir);
    const deliverer = new GitDeliverer(cfg);

    const res = await deliverer.deliver({ ...baseTask, id: "t_blocked", branch: "pisa/parent" }, workdir, cfg.repos[0]!, outbox(deliverer));

    expect(res.files).toEqual([]);
    expect(res.blocked).toEqual([".env", ".github/workflows/ci.yml"]);
    expect(res.pushed).toBe(false);
    expect(sh(["git", "-C", workdir, "rev-list", "--count", "HEAD"]).out).toBe("1");
    expect(sh(["git", "-C", workdir, "diff", "--cached", "--name-only"]).out).toBe("");
  });

  test("推送打开时只推送非敏感文件", async () => {
    const bare = mkdtempSync(join(tmpdir(), "pisa-deliver-bare-"));
    sh(["git", "init", "--bare", "-q", bare]);
    sh(["git", "-C", repo, "remote", "add", "origin", bare]);
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    writeSecrets(workdir);
    const cfg = makeCfg(repo, stateDir, true);
    const deliverer = new GitDeliverer(cfg);

    try {
      const res = await deliverer.deliver({ ...baseTask, id: "t_push", branch: "pisa/parent" }, workdir, cfg.repos[0]!, outbox(deliverer));

      expect(res.pushed).toBe(true);
      expect(res.files).toEqual(["a.txt"]);
      expect(res.blocked).toEqual([".env", ".github/workflows/ci.yml"]);
      const shown = sh(["git", "--git-dir", bare, "show", "--name-only", "--format=", "pisa/parent"]).out.split("\n").filter(Boolean);
      expect(shown).toEqual(["a.txt"]);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("交付回执列出被拦下的敏感路径", () => {
  let repo: string;
  let stateDir: string;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-deliver-receipt-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("任务照常成功，回执追加一行", async () => {
    const cfg = makeCfg(repo, stateDir);
    const channel = new FakeChannel();
    const worker: WorkerRunner = {
      async run(_task, workdir): Promise<WorkerResult> {
        writeFileSync(join(workdir, "a.txt"), "changed\n");
        writeSecrets(workdir);
        return { ok: true, summary: "改完了", exitCode: 0 };
      },
    };
    const router = new Router({ cfg, store: new Store(":memory:"), worker, deliverer: new GitDeliverer(cfg), channel });

    await router.handle({ eventId: "e1", channel: "fake", chatId: "c1", userId: "u1", text: "/pisa 改一下" });
    await router.drainOnce();

    const text = channel.sent.at(-1)!.text;
    expect(text).toContain("完成");
    expect(text).toContain("改动 1 个文件：a.txt");
    expect(text).toContain("⚠️ 未提交的敏感路径：.env, .github/workflows/ci.yml");
  });
});

describe("交付超时与入队重试", () => {
  let repo: string;
  let stateDir: string;

  beforeEach(() => {
    repo = makeRepo();
    stateDir = mkdtempSync(join(tmpdir(), "pisa-deliver-reliability-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function setup(): string {
    expect(sh(["git", "-C", repo, "branch", "pisa/parent", "main"]).code).toBe(0);
    const workdir = join(stateDir, "wt");
    expect(createWorktree(repo, workdir, "pisa/parent").code).toBe(0);
    return workdir;
  }

  function bareRemote(): string {
    const bare = mkdtempSync(join(tmpdir(), "pisa-deliver-bare-"));
    sh(["git", "init", "--bare", "-q", bare]);
    sh(["git", "-C", repo, "remote", "add", "origin", bare]);
    return bare;
  }

  test("git 调用到点被 SIGKILL：半挂的推送与提交不会永远占住进程", () => {
    const local = makeRepo();
    const slow = join(local, "slow.sh");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    // ext:: 传输由一个永不回话的进程充当远端：git push 会一直等它
    expect(sh(["git", "-C", local, "config", "protocol.ext.allow", "always"]).code).toBe(0);
    expect(sh(["git", "-C", local, "remote", "add", "origin", `ext::${slow}`]).code).toBe(0);
    try {
      const t0 = Date.now();
      const pushed = pushBranch(local, "main", 300);
      expect(pushed.timedOut).toBe(true);
      expect(pushed.code).not.toBe(0);
      expect(Date.now() - t0).toBeLessThan(10_000);

      // pre-commit 钩子挂住：提交同样必须有上限
      writeFileSync(join(local, ".git/hooks/pre-commit"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
      writeFileSync(join(local, "b.txt"), "b\n");
      const committed = commitAll(local, "m", "n", "e", 300);
      expect(committed.timedOut).toBe(true);
      expect(committed.code).not.toBe(0);
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });

  test("推送永不返回：在 delivery.timeoutSec 内返回，行留在队列", async () => {
    bareRemote();
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    const cfg = makeCfg(repo, stateDir, true);
    cfg.delivery.timeoutSec = 0.2;
    const store = new Store(":memory:");
    const hang = Promise.withResolvers<ExecResult>();
    const deliverer = new GitDeliverer(cfg, { push: () => hang.promise });
    const handlers = deliverer.effectHandlers();
    const queue = new EffectQueue(store).register("push", handlers.push).register("pr", handlers.pr);

    try {
      const t0 = Date.now();
      const res = await deliverer.deliver(
        { ...baseTask, id: "t_hang", branch: "pisa/parent" },
        workdir,
        cfg.repos[0]!,
        queue,
      );

      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(res.pushed).toBe(false);
      expect(res.deliveryError).toBe("推送未完成，已入队重试");
      expect(res.prUrl).toBeUndefined();
      const row = store.effectRow("push", "t_hang:pisa/parent")!;
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(0);
    } finally {
      store.close();
    }
  });

  test("进入交付前取消：不提交、不入队 push/pr，远端无新分支", async () => {
    const bare = bareRemote();
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    const cfg = makeCfg(repo, stateDir, true);
    const store = new Store(":memory:");
    const deliverer = new GitDeliverer(cfg);
    const handlers = deliverer.effectHandlers();
    const queue = new EffectQueue(store).register("push", handlers.push).register("pr", handlers.pr);

    try {
      const res = await deliverer.deliver(
        { ...baseTask, id: "t_cancel", branch: "pisa/parent" },
        workdir,
        cfg.repos[0]!,
        queue,
        { isCancelled: () => true },
      );

      expect(res.cancelled).toBe(true);
      expect(res.pushed).toBe(false);
      expect(res.files).toEqual([]);
      expect(store.effectRow("push", "t_cancel:pisa/parent")).toBeNull();
      expect(store.effectRow("pr", "t_cancel:pisa/parent")).toBeNull();
      expect(sh(["git", "-C", workdir, "rev-list", "--count", "HEAD"]).out).toBe("1");
      expect(sh(["git", "--git-dir", bare, "rev-parse", "--verify", "pisa/parent"]).code).not.toBe(0);
    } finally {
      store.close();
    }
  });

  test("推送挂起期间取消：解析成功后不建 PR", async () => {
    bareRemote();
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    const cfg = makeCfg(repo, stateDir, true);
    cfg.delivery.pr = true;
    cfg.delivery.timeoutSec = 5;
    cfg.repos[0]!.remote = "git@github.com:o/r.git";
    let cancelled = false;
    let prCalls = 0;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ExecResult>();
    const deliverer = new GitDeliverer(cfg, {
      push: () => {
        started.resolve();
        return release.promise;
      },
      findPr: () => ({ code: 1, out: "", err: "" }),
      hasGh: () => true,
      createPr: () => {
        prCalls += 1;
        return { code: 0, out: "https://github.com/o/r/pull/9", err: "" };
      },
    });
    const store = new Store(":memory:");
    const handlers = deliverer.effectHandlers();
    const queue = new EffectQueue(store, { onError: () => {} })
      .register("push", handlers.push)
      .register("pr", handlers.pr);

    try {
      const run = deliverer.deliver({ ...baseTask, id: "t_mid", branch: "pisa/parent" }, workdir, cfg.repos[0]!, queue, {
        isCancelled: () => cancelled,
      });
      await started.promise;
      cancelled = true;
      release.resolve({ code: 0, out: "", err: "" });

      const res = await run;
      expect(res.cancelled).toBe(true);
      expect(res.pushed).toBe(true);
      expect(prCalls).toBe(0);
      expect(res.prUrl).toBeUndefined();
      expect(store.effectRow("pr", "t_mid:pisa/parent")).toBeNull();
    } finally {
      store.close();
    }
  });

  test("推送首轮抛错：不向上抛，行留在队列等重试", async () => {
    bareRemote();
    const workdir = setup();
    writeFileSync(join(workdir, "a.txt"), "changed\n");
    const cfg = makeCfg(repo, stateDir, true);
    cfg.delivery.timeoutSec = 5;
    const store = new Store(":memory:");
    const deliverer = new GitDeliverer(cfg, {
      push: () => {
        throw new Error("网络断开");
      },
    });
    const handlers = deliverer.effectHandlers();
    const queue = new EffectQueue(store, { now: () => 1_000, onError: () => {} })
      .register("push", handlers.push)
      .register("pr", handlers.pr);

    try {
      const res = await deliverer.deliver(
        { ...baseTask, id: "t_fail", branch: "pisa/parent" },
        workdir,
        cfg.repos[0]!,
        queue,
      );
      expect(res.pushed).toBe(false);
      expect(res.deliveryError).toBe("推送未完成，已入队重试");
      expect(store.effectRow("push", "t_fail:pisa/parent")?.status).toBe("pending");
    } finally {
      store.close();
    }
  });
});
