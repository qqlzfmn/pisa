import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstanceLockPid } from "../src/instance-lock";

/** 真实拉起 `src/index.ts`：第二个实例必须退出码 1，kill -9 后的陈旧锁必须能接管。 */

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): { cfgPath: string; stateDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pisa-instance-"));
  dirs.push(dir);
  const stateDir = join(dir, "state");
  const cfgPath = join(dir, "pisa.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      whitelist: { users: ["local"], repos: ["r"] },
      repos: [{ alias: "r", path: join(dir, "repo"), baseBranch: "main" }],
      channels: { cli: true },
      stateDir,
    }),
  );
  return { cfgPath, stateDir };
}

function spawnDaemon(cfgPath: string) {
  const proc = Bun.spawn([process.execPath, "src/index.ts"], {
    cwd: ROOT,
    env: { ...process.env, PISA_CONFIG: cfgPath },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { proc, out: watch(proc.stdout) };
}

/** 边读边攒 stdout，等到某段文字出现；不等时钟，读到就返回 */
function watch(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  const waiters: Array<{ needle: string; resolve: () => void }> = [];
  const iterate = (async () => {
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
      for (const waiter of [...waiters]) {
        if (!text.includes(waiter.needle)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  })().catch(() => {});
  return {
    text: () => text,
    until: (needle: string) => {
      if (text.includes(needle)) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ needle, resolve });
      void iterate;
      return promise;
    },
  };
}

/** 模拟第一个实例正在执行任务：running 行 + 会话 id + 工作副本 */
function insertRunningTask(stateDir: string, id: string): void {
  const db = new Database(join(stateDir, "pisa.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run(
      `INSERT INTO tasks (id, source, channel, chat_id, requester, repo, prompt, status, created_at, session_id, started_at)
       VALUES (?, 'cli', 'cli', 'local', 'local', 'r', 'live task', 'running', ?, 'sess-1', ?)`,
      [id, Date.now(), Date.now() - 60_000],
    );
  } finally {
    db.close();
  }
  mkdirSync(join(stateDir, "worktrees", id), { recursive: true });
}

function taskStatus(stateDir: string, id: string): string | null {
  const db = new Database(join(stateDir, "pisa.db"));
  try {
    const row = db.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string } | null;
    return row?.status ?? null;
  } finally {
    db.close();
  }
}

describe("守护进程实例锁", () => {
  test(
    "第二实例退出码 1 且不动库；kill -9 后的陈旧锁被接管",
    async () => {
      const { cfgPath, stateDir } = workspace();
      const first = spawnDaemon(cfgPath);
      await first.out.until("[pisa] ready");
      expect(readInstanceLockPid(stateDir)).toBe(first.proc.pid);
      insertRunningTask(stateDir, "t_live");

      // 第二实例：同一 stateDir，必须拒绝启动
      const second = spawnDaemon(cfgPath);
      const secondErr = await new Response(second.proc.stderr).text();
      expect(await second.proc.exited).toBe(1);
      expect(secondErr).toContain(`已有实例运行中 pid=${first.proc.pid}`);
      // 不执行 recoverInterrupted：第一实例正在跑的任务仍是 running
      expect(taskStatus(stateDir, "t_live")).toBe("running");

      // kill -9 不留释放机会：残留锁按 pid 已死判陈旧，新实例正常启动并照常分流
      first.proc.kill("SIGKILL");
      await first.proc.exited;
      const third = spawnDaemon(cfgPath);
      await third.out.until("[pisa] ready");
      expect(readInstanceLockPid(stateDir)).toBe(third.proc.pid);
      expect(taskStatus(stateDir, "t_live")).toBe("paused");
      third.proc.kill("SIGKILL");
      await third.proc.exited;
    },
    120_000,
  );
});
