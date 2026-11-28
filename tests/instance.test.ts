import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock, instanceLockHolder, instanceLockPath, releaseInstanceLock } from "../src/instance";

describe("单实例锁", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "pisa-instance-"));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** 取一个刚退出的子进程 pid：进程已不存在，且不会被瞬间复用 */
  async function deadPid(): Promise<number> {
    const child = Bun.spawn(["sh", "-c", "exit 0"]);
    await child.exited;
    return child.pid;
  }

  test("首个实例拿到锁并写入自己的 pid", () => {
    expect(acquireInstanceLock(stateDir)).toBe(true);
    expect(instanceLockHolder(stateDir)).toBe(process.pid);
    expect(readFileSync(instanceLockPath(stateDir), "utf8").trim()).toBe(String(process.pid));
  });

  test("同一 stateDir 的第二个实例被拒绝", () => {
    expect(acquireInstanceLock(stateDir)).toBe(true);
    expect(acquireInstanceLock(stateDir)).toBe(false);
    expect(instanceLockHolder(stateDir)).toBe(process.pid);
  });

  test("stateDir 不存在时创建后拿锁", () => {
    const nested = join(stateDir, "nested", "state");
    expect(acquireInstanceLock(nested)).toBe(true);
    expect(existsSync(instanceLockPath(nested))).toBe(true);
  });

  test("持有者 pid 已不存在时锁判陈旧并接管", async () => {
    expect(acquireInstanceLock(stateDir)).toBe(true);
    writeFileSync(instanceLockPath(stateDir), `${await deadPid()}\n`);
    expect(acquireInstanceLock(stateDir)).toBe(true);
    expect(instanceLockHolder(stateDir)).toBe(process.pid);
  });

  test("损坏的锁文件按陈旧处理", () => {
    writeFileSync(instanceLockPath(stateDir), "not-a-pid");
    expect(instanceLockHolder(stateDir)).toBeNull();
    expect(acquireInstanceLock(stateDir)).toBe(true);
    expect(instanceLockHolder(stateDir)).toBe(process.pid);
  });

  test("活着的其它 pid 持有锁时拒绝", () => {
    const parent = process.ppid;
    let parentAlive = true;
    try {
      process.kill(parent, 0);
    } catch (err) {
      parentAlive = (err as NodeJS.ErrnoException).code === "EPERM";
    }
    if (!parentAlive) return;
    writeFileSync(instanceLockPath(stateDir), `${parent}\n`);
    expect(acquireInstanceLock(stateDir)).toBe(false);
  });

  test("释放只删除自己的锁", () => {
    expect(acquireInstanceLock(stateDir)).toBe(true);
    writeFileSync(instanceLockPath(stateDir), `${process.pid + 1}\n`);
    releaseInstanceLock(stateDir);
    expect(existsSync(instanceLockPath(stateDir))).toBe(true);

    writeFileSync(instanceLockPath(stateDir), `${process.pid}\n`);
    releaseInstanceLock(stateDir);
    expect(existsSync(instanceLockPath(stateDir))).toBe(false);
  });

  test("释放后可以再次拿锁", () => {
    expect(acquireInstanceLock(stateDir)).toBe(true);
    releaseInstanceLock(stateDir);
    expect(acquireInstanceLock(stateDir)).toBe(true);
  });
});
