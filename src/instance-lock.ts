import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * 实例锁：同一 stateDir 只允许一个守护进程。
 * 锁文件内容是持锁进程的 pid；进程被 kill -9 后留下的锁按 pid 是否存活判为陈旧并可接管。
 */
const LOCK_NAME = "pisa.pid";

/** 锁文件路径：stateDir 下唯一事实源 */
export function instanceLockPath(stateDir: string): string {
  return join(stateDir, LOCK_NAME);
}

/** 持锁进程 pid；文件不存在、内容非法或进程已不存在时返回 null */
export function readInstanceLockPid(stateDir: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(instanceLockPath(stateDir), "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** pid 是否存活；没有发信号权限（EPERM）同样说明进程在 */
function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 获取实例锁：成功返回本进程 pid，已被存活进程占用时返回 false。
 * 排他创建（`wx`）与陈旧锁接管都在循环里完成：接管前重读内容，避免删掉别人刚建好的锁。
 */
export function acquireInstanceLock(stateDir: string): number | false {
  const path = instanceLockPath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return process.pid;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const holder = readInstanceLockPid(stateDir);
    if (holder !== null && processAlive(holder)) return false;
    try {
      if (readInstanceLockPid(stateDir) === holder) unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return false;
}

/** 释放实例锁：只有锁仍属于本进程时才删除，别人接管后不动 */
export function releaseInstanceLock(stateDir: string): void {
  if (readInstanceLockPid(stateDir) !== process.pid) return;
  try {
    unlinkSync(instanceLockPath(stateDir));
  } catch {
    // 退出路径上删不掉不影响正确性：下次启动按陈旧锁接管
  }
}
