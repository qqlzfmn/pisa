import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireInstanceLock,
  instanceLockPath,
  readInstanceLockPid,
  releaseInstanceLock,
} from "../src/instance-lock";

const dirs: string[] = [];

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-lock-"));
  dirs.push(dir);
  return join(dir, "state");
}

/** 一个确定已退出的进程 pid：spawn 后立即结束 */
function deadPid(): number {
  const child = Bun.spawnSync(["bun", "-e", ""]);
  expect(() => process.kill(child.pid, 0)).toThrow();
  return child.pid;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("acquireInstanceLock", () => {
  test("首次获取写入本进程 pid；同进程第二次返回 false", () => {
    const dir = stateDir();
    expect(acquireInstanceLock(dir)).toBe(process.pid);
    expect(readFileSync(instanceLockPath(dir), "utf8").trim()).toBe(String(process.pid));
    expect(acquireInstanceLock(dir)).toBe(false);
  });

  test("释放后可以再次获取", () => {
    const dir = stateDir();
    expect(acquireInstanceLock(dir)).toBe(process.pid);
    releaseInstanceLock(dir);
    expect(existsSync(instanceLockPath(dir))).toBe(false);
    expect(acquireInstanceLock(dir)).toBe(process.pid);
  });

  test("持锁 pid 已不存在时按陈旧锁接管", () => {
    const dir = stateDir();
    expect(acquireInstanceLock(dir)).toBe(process.pid);
    releaseInstanceLock(dir);
    writeFileSync(instanceLockPath(dir), `${deadPid()}\n`);
    expect(acquireInstanceLock(dir)).toBe(process.pid);
    expect(readInstanceLockPid(dir)).toBe(process.pid);
  });

  test("锁文件内容不是 pid 时按陈旧锁接管", () => {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(instanceLockPath(dir), "garbage\n");
    expect(acquireInstanceLock(dir)).toBe(process.pid);
  });

  test("stateDir 不存在时自动创建", () => {
    const dir = stateDir();
    expect(existsSync(dir)).toBe(false);
    expect(acquireInstanceLock(dir)).toBe(process.pid);
    expect(existsSync(instanceLockPath(dir))).toBe(true);
  });

  test("releaseInstanceLock 不动别人的锁", () => {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(instanceLockPath(dir), `${deadPid()}\n`);
    releaseInstanceLock(dir);
    expect(existsSync(instanceLockPath(dir))).toBe(true);
  });
});
