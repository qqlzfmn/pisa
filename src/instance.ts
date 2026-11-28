import { mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * 实例锁：同一个 stateDir 只允许一个长期运行的 pisa 进程。
 *
 * 两个进程共享 pisa.db 时，后启动的那个会把前者正在跑的任务判成 paused，
 * 前者收尾又被状态机拒绝——问题不在某一条 SQL，而在「单实例」这个前提被悄悄打破。
 * 锁文件只是这个前提的显式表达：持有者不退出，第二个进程就不该启动。
 *
 * 进程被 kill -9 时锁文件留在磁盘上，按 pid 是否还活着判陈旧并接管。
 */

const LOCK_NAME = "pisa.lock";

function lockPath(stateDir: string): string {
  return join(stateDir, LOCK_NAME);
}

function readRaw(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** 锁文件里记录的 pid；文件不存在或内容不是正整数时返回 null */
export function currentInstancePid(stateDir: string): number | null {
  const raw = readRaw(lockPath(stateDir));
  if (raw === null) return null;
  const pid = Number(raw.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** 进程是否存在；EPERM 说明进程在、只是没权限给它发信号 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 抢占 stateDir 的实例锁：拿到返回 true，已有活着的实例返回 false。
 * 陈旧锁（pid 已不存在、内容损坏）会被接管。
 */
export function acquireInstanceLock(stateDir: string): boolean {
  mkdirSync(stateDir, { recursive: true });
  const file = lockPath(stateDir);
  // 抢占陈旧锁时用「挪开核对内容」而不是直接删：并发启动的两个进程都判陈旧时，
  // 只有一个能挪走真正的旧锁，另一个拿到的是新锁，放回去并退出。
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const pid = currentInstancePid(stateDir);
    if (pid !== null && alive(pid)) return false;

    const raw = readRaw(file);
    if (raw === null) continue;
    const aside = `${file}.stale-${process.pid}-${Date.now()}`;
    try {
      renameSync(file, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (readFileSync(aside, "utf8") !== raw) {
      // 挪走的是并发启动者刚建的新锁：放回原位，本次启动让位
      try {
        renameSync(aside, file);
      } catch {
        // 原位又被占了：同样让位，不启动第二个实例
      }
      return false;
    }
    rmSync(aside, { force: true });
  }
  return false;
}

/** 释放自己持有的锁；锁已被别人接管或不是自己写的时不动 */
export function releaseInstanceLock(stateDir: string): void {
  if (currentInstancePid(stateDir) !== process.pid) return;
  rmSync(lockPath(stateDir), { force: true });
}
