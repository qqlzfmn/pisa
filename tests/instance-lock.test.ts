import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock, instanceLockPath, instanceLockPid, releaseInstanceLock } from "../src/lock";

const ROOT = join(import.meta.dir, "..");

/** 跑一个立即退出的子进程，拿一个确定已不存在的 pid */
async function deadPid(): Promise<number> {
  const proc = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  return proc.pid;
}

describe("实例锁", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pisa-lock-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("第一次取锁成功，同一 stateDir 第二次失败", () => {
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(instanceLockPid(dir)).toBe(process.pid);
    expect(acquireInstanceLock(dir)).toBe(false);
  });

  test("锁文件 pid 不存在时判陈旧并接管", async () => {
    writeFileSync(instanceLockPath(dir), `${await deadPid()}\n`);
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(readFileSync(instanceLockPath(dir), "utf8").trim()).toBe(String(process.pid));
  });

  test("锁文件内容坏掉时同样判陈旧并接管", () => {
    writeFileSync(instanceLockPath(dir), "不是 pid\n");
    expect(acquireInstanceLock(dir)).toBe(true);
    expect(instanceLockPid(dir)).toBe(process.pid);
  });

  test("释放后可以再取锁；不是自己持有的锁不删", () => {
    expect(acquireInstanceLock(dir)).toBe(true);
    releaseInstanceLock(dir);
    expect(existsSync(instanceLockPath(dir))).toBe(false);
    expect(acquireInstanceLock(dir)).toBe(true);

    // 换成别的活进程的 pid：release 不能动它
    writeFileSync(instanceLockPath(dir), `${process.ppid}\n`);
    releaseInstanceLock(dir);
    expect(instanceLockPid(dir)).toBe(process.ppid);
  });

  test("锁被活进程持有时守护进程退出码 1、报出 pid、不建库", async () => {
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(dir, "pisa.config.json"), JSON.stringify({ stateDir }));
    writeFileSync(instanceLockPath(stateDir), `${process.pid}\n`);

    const proc = Bun.spawn([process.execPath, "run", join(ROOT, "src/index.ts")], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "", PISA_CONFIG: join(dir, "pisa.config.json") },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

    expect(code).toBe(1);
    expect(stderr).toContain(`已有实例运行中 pid=${process.pid}`);
    expect(existsSync(join(stateDir, "pisa.db"))).toBe(false);
  });
});
