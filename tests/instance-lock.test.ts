import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstanceLock, InstanceLockError } from "../src/instance-lock";

const dirs: string[] = [];

function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("InstanceLock", () => {
  test("第二个实例拿到占用错误，原锁内容不变", () => {
    const dir = setup();
    const first = new InstanceLock(dir);
    const owner = first.acquire();
    const path = join(dir, "pisa.lock");
    const raw = readFileSync(path, "utf8");

    expect(JSON.parse(raw)).toEqual(owner);
    expect(owner.pid).toBe(process.pid);

    const second = new InstanceLock(dir);
    let err: unknown;
    try {
      second.acquire();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InstanceLockError);
    expect((err as InstanceLockError).owner?.nonce).toBe(owner.nonce);
    expect((err as InstanceLockError).message).toContain(`pid ${process.pid}`);
    expect(readFileSync(path, "utf8")).toBe(raw);
    first.release();
  });

  test("释放后可以重新获取，且只删自己的锁", () => {
    const dir = setup();
    const first = new InstanceLock(dir);
    first.acquire();
    first.release();
    expect(existsSync(join(dir, "pisa.lock"))).toBe(false);

    const again = new InstanceLock(dir);
    again.acquire();
    // 模拟被别的进程接管：锁文件换成别人的内容
    const path = join(dir, "pisa.lock");
    const foreign = { pid: 424242, nonce: "foreign", startedAt: Date.now() };
    writeFileSync(path, JSON.stringify(foreign) + "\n");
    again.release();
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(foreign);
  });

  test("持有者进程已退出时陈旧锁可接管", () => {
    const dir = setup();
    const path = join(dir, "pisa.lock");
    writeFileSync(path, JSON.stringify({ pid: 424242, nonce: "stale", startedAt: 1 }) + "\n");

    const lock = new InstanceLock(dir, { isAlive: (pid) => pid !== 424242 });
    const owner = lock.acquire();
    expect(owner.pid).toBe(process.pid);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(owner);
    // 临时文件与接管凭据不残留
    expect(readdirSync(dir).filter((name) => name !== "pisa.lock")).toEqual([]);
    lock.release();
  });

  test("空锁在宽限期内视为创建中，过期后才能接管", () => {
    const dir = setup();
    const path = join(dir, "pisa.lock");
    writeFileSync(path, "");

    const lock = new InstanceLock(dir, { corruptGraceMs: 60_000 });
    expect(() => lock.acquire()).toThrow(InstanceLockError);

    const old = (Date.now() - 61_000) / 1000;
    utimesSync(path, old, old);
    const owner = lock.acquire();
    expect(owner.pid).toBe(process.pid);
    lock.release();
  });

  test("并发抢锁只有一个赢家", async () => {
    const dir = setup();
    const gate = join(dir, "go");
    const fixture = join(import.meta.dir, "fixtures", "instance-lock-child.ts");
    const children = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, fixture, dir, gate], { stdout: "pipe", stderr: "pipe" }),
    );
    // 跨进程同步只能等真实条件（子进程报到 / 赢家持锁），不是固定时长
    const waitFor = async (cond: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error("等待子进程超时");
        await Bun.sleep(10);
      }
    };
    await waitFor(() => readdirSync(dir).filter((name) => name.startsWith("ready-")).length >= children.length);
    writeFileSync(gate, "");
    // 赢家已持锁后再放行 release，其余进程此时必然看到活锁
    await waitFor(() => readdirSync(dir).filter((name) => name.startsWith("held-")).length >= 1 || children.some((child) => child.exitCode !== null));
    writeFileSync(join(dir, "release"), "");

    const outputs = await Promise.all(
      children.map(async (child) => {
        const out = await new Response(child.stdout).text();
        const code = await child.exited;
        if (code !== 0) throw new Error(`子进程退出码 ${code}：${out}${await new Response(child.stderr).text()}`);
        return out.trim();
      }),
    );
    expect(outputs.filter((line) => line === "acquired")).toHaveLength(1);
    expect(outputs.filter((line) => line === "busy")).toHaveLength(children.length - 1);
    // 赢家退出后释放，下一个实例能正常拿到
    const lock = new InstanceLock(dir);
    lock.acquire();
    lock.release();
  }, 30_000);
});
