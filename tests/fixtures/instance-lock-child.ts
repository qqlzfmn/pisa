import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InstanceLock, InstanceLockError } from "../../src/instance-lock";

/**
 * 并发抢占用子进程：先报到，等父进程放行，再同时抢锁。
 * 赢家拿到锁后等到 release 文件才放，保证其它进程一定在「锁被持有」时尝试。
 */
const [dir, gate] = process.argv.slice(2) as [string, string];
const release = join(dir, "release");
const deadline = Date.now() + 10_000;
writeFileSync(join(dir, `ready-${process.pid}`), "");
while (!existsSync(gate) && Date.now() < deadline) {
  // 等父进程放行
}

const lock = new InstanceLock(dir);
try {
  lock.acquire();
} catch (err) {
  console.log(err instanceof InstanceLockError ? "busy" : `error:${(err as Error).message}`);
  process.exit(0);
}
writeFileSync(join(dir, `held-${process.pid}`), "");
console.log("acquired");
while (!existsSync(release) && Date.now() < deadline) {
  // 等父进程确认只有一个赢家后释放
}
lock.release();
