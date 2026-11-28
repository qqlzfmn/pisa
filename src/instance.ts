import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * 单实例锁：同一 stateDir 只允许一个守护进程。
 *
 * 多进程共享 pisa.db 会悄悄打破「先落库再执行」与副作用幂等的前提：
 * 第二个进程的 recoverInterrupted 会把第一个进程正在执行的 running 任务判成 paused，
 * 第一个进程收尾时状态机拒绝 running→succeeded，任务停在 paused 而分支已推、PR 已建。
 * 锁在打开数据库之前获取，拿不到就直接退出，不写库、不跑恢复分流。
 *
 * 锁文件 `<stateDir>/pisa.lock` 内容是持有者 pid。持有者进程已不存在（如 kill -9 残留）
 * 时锁被视为陈旧并接管；进程崩溃不会留下永久锁。
 */

const LOCK_NAME = "pisa.lock";

/** 锁文件路径；与数据库、worktrees 同属一个 stateDir */
export function instanceLockPath(stateDir: string): string {
  return join(stateDir, LOCK_NAME);
}

/** 读一个锁文件的 pid；文件缺失、不可读或内容不是合法 pid 时返回 null */
function readPid(file: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  if (!/^\d+$/.test(raw)) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** 当前持有者 pid；缺失或损坏时返回 null */
export function instanceLockHolder(stateDir: string): number | null {
  return readPid(instanceLockPath(stateDir));
}

/** 进程是否仍在（EPERM 说明存在但属于别的用户，算活着） */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 获取实例锁：成功写入自己的 pid 返回 true；已有活着的持有者返回 false。
 * 新锁用 O_EXCL 原子创建；陈旧锁用 rename 抢走路径再判定，避免「读到陈旧 → 删除」
 * 之间把另一个进程刚建好的活锁删掉。
 */
export function acquireInstanceLock(stateDir: string): boolean {
  mkdirSync(stateDir, { recursive: true });
  const file = instanceLockPath(stateDir);
  // 只有并发接管同一把陈旧锁时才会重试，有限轮次足够
  for (let attempt = 0; attempt < 5; attempt += 1) {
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

    const holder = instanceLockHolder(stateDir);
    if (holder !== null && alive(holder)) return false;

    // 陈旧锁：原子地把路径挪到一边，谁挪到谁负责判定；挪到时已被别人换新则放回
    const aside = `${file}.stale-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      renameSync(file, aside);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue; // 持有者刚释放或另一个接管者已挪走，重试创建
      throw err;
    }
    const taken = readPid(aside);
    if (taken !== null && taken !== holder && alive(taken)) {
      // 抢到的是别人在判定间隙刚建好的活锁：放回原位，让道
      try {
        linkSync(aside, file);
      } catch {
        // 目标路径已被第三个进程占据：保留它，放弃本次接管
      }
      try {
        unlinkSync(aside);
      } catch {
        // 放回失败只会留下一个 .stale-* 文件，不影响锁语义
      }
      return false;
    }
    try {
      unlinkSync(aside);
    } catch {
      // 同上的残留旁路文件
    }
  }
  return false;
}

/** 释放实例锁：只删除自己持有的锁，关停路径尽力而为，失败留给下次启动的陈旧判定 */
export function releaseInstanceLock(stateDir: string): void {
  if (instanceLockHolder(stateDir) !== process.pid) return;
  try {
    unlinkSync(instanceLockPath(stateDir));
  } catch {
    // 锁已被清理或目录不可写：pid 校验与陈旧接管仍能保证下一个实例正常启动
  }
}
