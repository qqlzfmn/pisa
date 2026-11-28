import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * 实例锁：同一个 stateDir 只允许一个守护进程。
 *
 * 数据库、outbox 的进程内 inFlight、recoverInterrupted 的分流都建立在「单实例」前提上；
 * 第二个实例启动会把第一个实例正在跑的 running 行判成 paused/failed。所以启动时先抢锁，
 * 抢不到直接退出，不碰数据库。
 *
 * 锁文件内容是持锁进程 pid。进程被 kill -9 时来不及删文件，靠 pid 是否存活判陈旧：
 * pid 不存在即接管；pid 属于别的活进程（含 pid 复用）视为仍在运行。
 */

export function instanceLockPath(stateDir: string): string {
  return join(stateDir, "pisa.lock");
}

/** 锁文件里的 pid；文件不存在或内容不是正整数时返回 null */
export function instanceLockPid(stateDir: string): number | null {
  try {
    const raw = readFileSync(instanceLockPath(stateDir), "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** pid 是否存活：ESRCH 才算退出；EPERM 说明进程在，只是不归当前用户 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 抢实例锁：成功返回 true 并把当前 pid 写进锁文件；已被活进程持有时返回 false。
 * 陈旧锁（pid 不存在、文件内容坏掉）会被接管。多个进程同时接管陈旧锁时，
 * 只有 wx 创建成功的那一个拿到锁，其余读到新 pid 后返回 false。
 */
export function acquireInstanceLock(stateDir: string): boolean {
  mkdirSync(stateDir, { recursive: true });
  const file = instanceLockPath(stateDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = instanceLockPid(stateDir);
      if (pid !== null && alive(pid)) return false;
      // 陈旧锁：删掉后重试一次；删不掉（并发删除）继续走下一轮判定
      try {
        unlinkSync(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  }
  return false;
}

/** 释放实例锁：只删自己持有的那份，避免把接任进程的锁删掉 */
export function releaseInstanceLock(stateDir: string): void {
  if (instanceLockPid(stateDir) !== process.pid) return;
  try {
    unlinkSync(instanceLockPath(stateDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
