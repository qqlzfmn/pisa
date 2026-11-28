import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock, currentInstancePid, releaseInstanceLock } from "../src/instance";
import { Store } from "../src/store";
import type { Task } from "../src/types";

const ROOT = join(import.meta.dir, "..");
const LOCK = "pisa.lock";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pisa-instance-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function lockFile(): string {
  return join(dir, LOCK);
}

/** 真的另一个进程持有锁：用子进程的 pid 冒充在跑的实例 */
async function holder(stateDir: string) {
  const script = join(dir, "holder.ts");
  writeFileSync(
    script,
    `import { acquireInstanceLock } from ${JSON.stringify(join(ROOT, "src/instance.ts"))};
const dir = process.argv[2]!;
if (!acquireInstanceLock(dir)) process.exit(9);
console.log("locked");
setTimeout(() => {}, 60_000);
`,
  );
  const proc = Bun.spawn(["bun", "run", script, stateDir], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("locked")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { proc, pid: proc.pid };
}

describe("acquireInstanceLock", () => {
  test("首次接管成功，第二次被拒绝", () => {
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
    expect(acquireInstanceLock(dir)).toBe(false);
    expect(currentInstancePid(dir)).toBe(process.pid);
    releaseInstanceLock(dir);
  });

  test("锁文件里的 pid 不存在时判为陈旧并接管", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockFile(), "99999999\n");
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(currentInstancePid(dir)).toBe(process.pid);
    releaseInstanceLock(dir);
  });

  test("锁文件内容损坏时判为陈旧并接管", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockFile(), "not-a-pid\n");
    expect(acquireInstanceLock(dir)).toBe(true);
    releaseInstanceLock(dir);
  });

  test("活着的实例持有锁时拒绝；kill -9 后可接管", async () => {
    const { proc, pid } = await holder(dir);
    try {
      expect(acquireInstanceLock(dir)).toBe(false);
      expect(currentInstancePid(dir)).toBe(pid);
    } finally {
      proc.kill(9);
      await proc.exited;
    }
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(currentInstancePid(dir)).toBe(process.pid);
    releaseInstanceLock(dir);
  });

  test("释放后可以再次接管，且不误删别人的锁", () => {
    expect(acquireInstanceLock(dir)).toBe(true);
    releaseInstanceLock(dir);
    expect(existsSync(lockFile())).toBe(false);

    mkdirSync(dir, { recursive: true });
    writeFileSync(lockFile(), "99999999\n");
    releaseInstanceLock(dir);
    expect(existsSync(lockFile())).toBe(true);
  });
});

describe("第二个实例在启动阶段退出", () => {
  /** 当前目录放一份配置，index.ts 从 cwd 向上找不到别的配置 */
  function configIn(cwd: string, stateDir: string): void {
    writeFileSync(join(cwd, "pisa.config.json"), JSON.stringify({ stateDir, channels: { cli: true } }));
  }

  function seedRunning(stateDir: string): void {
    const store = new Store(join(stateDir, "pisa.db"));
    const task: Task = {
      id: "t_running",
      source: "seed",
      channel: "cli",
      chatId: "c1",
      requester: "u1",
      repo: "demo",
      prompt: "还在跑",
      status: "running",
      branch: "pisa/t_running",
      prUrl: null,
      sessionId: "sess",
      baseRef: null,
      context: null,
      replyPr: null,
      replyIssue: null,
      replyRepo: null,
      summary: null,
      error: null,
      createdAt: 1,
      startedAt: 2,
      endedAt: null,
      cancelRequested: false,
    };
    store.insertTask(task);
    store.close();
  }

  function run(cwd: string) {
    return Bun.spawn(["bun", "run", join(ROOT, "src/index.ts")], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("已有实例时退出码 1，不写库、不执行恢复", async () => {
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    seedRunning(stateDir);
    configIn(dir, stateDir);

    const { proc, pid } = await holder(stateDir);
    let code: number;
    let stderr: string;
    try {
      const second = run(dir);
      [code, stderr] = await Promise.all([second.exited, new Response(second.stderr).text()]);
    } finally {
      proc.kill(9);
      await proc.exited;
    }

    expect(code).toBe(1);
    expect(stderr).toContain(`已有实例运行中 pid=${pid}`);

    const store = new Store(join(stateDir, "pisa.db"));
    expect(store.get("t_running")?.status).toBe("running");
    store.close();
  });

  test("首实例被 kill -9 后新实例接管并输出 ready", async () => {
    const stateDir = join(dir, "state");
    configIn(dir, stateDir);

    const { proc } = await holder(stateDir);
    proc.kill(9);
    await proc.exited;
    expect(currentInstancePid(stateDir)).not.toBe(null);

    const next = run(dir);
    const reader = next.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    while (!stdout.includes("ready")) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value);
    }
    // 新实例已在跑：kill -9 留下陈旧锁，由下一次启动按 pid 判陈旧
    next.kill(9);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value);
    }
    expect(stdout).toContain("ready");
    await next.exited;
    expect(currentInstancePid(stateDir)).toBe(next.pid);
    expect(acquireInstanceLock(stateDir)).toBe(true);
  });
});
