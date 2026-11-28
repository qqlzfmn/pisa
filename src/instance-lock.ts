import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/** 锁文件内容：谁在什么时候拿到的 */
export interface LockOwner {
  pid: number;
  /** 本次持有者的随机标识，释放时据此确认锁还是自己的 */
  nonce: string;
  startedAt: number;
}

export interface InstanceLockOptions {
  /** pid 是否存活；测试注入，默认 kill(pid, 0)（EPERM 视为存活） */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /** 空/坏锁文件存在多久后才允许接管，默认 5 秒：避开旧版本「先建空文件再写」的窗口 */
  corruptGraceMs?: number;
}

export class InstanceLockError extends Error {
  constructor(
    message: string,
    readonly owner: LockOwner | null,
  ) {
    super(message);
    this.name = "InstanceLockError";
  }
}

interface Snapshot {
  raw: string;
  owner: LockOwner | null;
  mtimeMs: number;
}

const LOCK_NAME = "pisa.lock";
const DEFAULT_CORRUPT_GRACE_MS = 5_000;
const ACQUIRE_ATTEMPTS = 5;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseOwner(raw: string): LockOwner | null {
  try {
    const v = JSON.parse(raw) as Partial<LockOwner>;
    if (!Number.isInteger(v.pid) || (v.pid as number) <= 0) return null;
    if (typeof v.nonce !== "string" || v.nonce.length === 0) return null;
    if (typeof v.startedAt !== "number") return null;
    return { pid: v.pid as number, nonce: v.nonce, startedAt: v.startedAt };
  } catch {
    return null;
  }
}

/**
 * 同一 stateDir 的单实例锁。锁文件通过「先写临时文件、再 link 到目标路径」原子创建，
 * 目标路径上不会出现半截内容；陈旧锁用 rename 原子摘走并核对内容后接管。
 */
export class InstanceLock {
  readonly file: string;
  private owner: LockOwner | null = null;
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly corruptGraceMs: number;
  /** 本次实例的随机标识，接管与释放都用它区分持有者 */
  private readonly nonce = randomUUID();

  constructor(
    private readonly stateDir: string,
    opts: InstanceLockOptions = {},
  ) {
    this.file = join(stateDir, LOCK_NAME);
    this.isAlive = opts.isAlive ?? processAlive;
    this.now = opts.now ?? Date.now;
    this.corruptGraceMs = opts.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS;
  }

  acquire(): LockOwner {
    mkdirSync(this.stateDir, { recursive: true });
    const owner: LockOwner = { pid: process.pid, nonce: this.nonce, startedAt: this.now() };
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
      if (this.create(owner)) {
        this.owner = owner;
        return owner;
      }
      const snap = this.read();
      if (!snap) continue; // 文件刚消失，直接重试创建
      if (this.isHeldLive(snap)) throw this.busyError(snap.owner);
      this.takeOver(snap, attempt);
    }
    throw this.busyError(this.read()?.owner ?? null);
  }

  /** 只删自己的锁：期间被别人接管时保持原样 */
  release(): void {
    if (!this.owner) return;
    const own = this.owner;
    this.owner = null;
    const snap = this.read();
    if (!snap || snap.owner?.nonce !== own.nonce) return;
    try {
      unlinkSync(this.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** 内容完整地写进临时文件，再 link 到锁路径；EEXIST 表示已有锁 */
  private create(owner: LockOwner): boolean {
    const tmp = join(this.stateDir, `.${LOCK_NAME}.${owner.pid}.${owner.nonce}.tmp`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      const payload = Buffer.from(JSON.stringify(owner) + "\n");
      let written = 0;
      while (written < payload.length) written += writeSync(fd, payload, written);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, this.file);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      throw err;
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }

  private read(): Snapshot | null {
    let raw: string;
    let mtimeMs: number;
    try {
      raw = readFileSync(this.file, "utf8");
      mtimeMs = statSync(this.file).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    return { raw, owner: parseOwner(raw), mtimeMs };
  }

  private isHeldLive(snap: Snapshot): boolean {
    if (snap.owner) return this.isAlive(snap.owner.pid);
    // 空/坏内容：可能是旧版本或创建中的锁，宽限期后才允许接管
    return this.now() - snap.mtimeMs < this.corruptGraceMs;
  }

  /** rename 摘走旧锁后再核对内容：内容变了说明期间已有新锁，放回原位 */
  private takeOver(snap: Snapshot, attempt: number): void {
    const claim = join(this.stateDir, `.${LOCK_NAME}.${this.nonce}.${attempt}.claim`);
    try {
      renameSync(this.file, claim);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    let claimed: string | null = null;
    try {
      claimed = readFileSync(claim, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (claimed === snap.raw) {
      if (existsSync(claim)) unlinkSync(claim);
      return;
    }
    // 摘到的不是刚才判定陈旧的那一份：恢复现场，交给下一轮重新判断
    if (!existsSync(this.file)) renameSync(claim, this.file);
    else if (existsSync(claim)) unlinkSync(claim);
  }

  private busyError(owner: LockOwner | null): InstanceLockError {
    const detail = owner
      ? `已有守护进程在运行（pid ${owner.pid}，启动于 ${new Date(owner.startedAt).toISOString()}）`
      : "实例锁正在创建或内容损坏，稍后仍无内容可接管";
    return new InstanceLockError(`${detail}：${this.file}`, owner);
  }
}
