import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { type Config } from "./config";
import type { Task, WorkerResult } from "./types";
import {
  capabilityEnv,
  resolveCapabilities,
  type Capabilities,
  type CapabilityViolation,
} from "./capabilities";
import { redact } from "./log";
import { BUILTIN_PROMPTS, type Prompts } from "./prompts";
import { getAdapter, type WorkerAdapter } from "./adapters";

/**
 * 按白名单从源环境里挑变量：只复制允许且实际存在的键，缺省键不生成空值。
 * 纯函数，Worker.run 与启动日志共用同一判断。
 */
export function workerEnv(
  allow: readonly string[],
  src: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of allow) {
    const value = src[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** 从进度文件里取 guard 写下的越界记录；坏行跳过，不因为一条坏数据丢掉审计 */
export function readViolations(file: string): CapabilityViolation[] {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: CapabilityViolation[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"blocked"')) continue;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      if (raw.type !== "blocked") continue;
      out.push({
        ts: typeof raw.ts === "number" ? raw.ts : 0,
        tool: String(raw.tool ?? ""),
        detail: String(raw.detail ?? ""),
        reason: String(raw.reason ?? ""),
      });
    } catch {
      continue;
    }
  }
  return out;
}

/** Windows 没有进程组语义，退回只终止直接子进程 */
const GROUP_SIGNALS = process.platform !== "win32";

/** 结束子进程所在的整个进程组；POSIX 下 detached 的子进程是组长，负 pid 覆盖它派生的孙进程 */
function terminate(pid: number, sig: NodeJS.Signals, child: { kill(signal: NodeJS.Signals): void }): void {
  if (!GROUP_SIGNALS) {
    child.kill(sig);
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch (err) {
    // 组里已经没有进程是正常收尾；其它错误退回只杀直接子进程
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(sig);
  }
}

/** 组里是否还有活进程；EPERM 表示存在但无权发信号，同样算活着 */
function treeAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitTreeGone(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (treeAlive(pid)) {
    if (Date.now() >= until) return false;
    await Bun.sleep(50);
  }
  return true;
}

/**
 * 子进程退出不等于任务结束：组里可能还有孙进程在写工作副本或跑工具。
 * 先 SIGTERM，1 秒不退就 SIGKILL，等组真正消失再返回，之后 Router 才清理工作副本。
 */
async function reapTree(pid: number): Promise<void> {
  if (!GROUP_SIGNALS || !treeAlive(pid)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    /* 组刚空 */
  }
  if (await waitTreeGone(pid, 1000)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* 组刚空 */
  }
  await waitTreeGone(pid, 2000);
}

export interface WorkerRunner {
  run(
    task: Task,
    workdir: string,
    onLog: (line: string) => void,
    isCancelled: () => boolean,
    /** 恢复中断任务：接着原会话执行 */
    resume?: boolean,
  ): Promise<WorkerResult>;
}

export class Worker implements WorkerRunner {
  private adapter: WorkerAdapter;

  constructor(
    private cfg: Config["worker"],
    private stateDir = ".pisa",
    private prompts: Prompts = BUILTIN_PROMPTS,
  ) {
    this.adapter = getAdapter(cfg.adapter ?? "omp");
  }

  async run(
    task: Task,
    workdir: string,
    onLog: (line: string) => void,
    isCancelled: () => boolean,
    resume = false,
  ): Promise<WorkerResult> {
    const extensionPath = join(import.meta.dir, "..", "extensions", "pisa-worker.ts");
    const progressDir = resolve(this.stateDir, "progress");
    mkdirSync(progressDir, { recursive: true });

    // Router 在开工前解析并落库；直接调用 Worker 时按当前配置现算，两者同一个纯函数
    const capabilities = task.capabilities ?? resolveCapabilities(this.cfg, workdir, task.repo);
    const input = {
      task,
      workdir,
      extensionPath,
      progressFile: join(progressDir, `${task.id}.jsonl`),
      cfg: this.cfg,
      prompts: this.prompts,
      resume,
      resumeSessionId: resume ? task.sessionId : null,
      capabilities,
    };
    const proc = Bun.spawn(this.adapter.buildArgs(input), {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
      // 自成进程组：取消/超时时用负 pid 结束孙进程，而不是只杀直接子进程
      detached: GROUP_SIGNALS,
      // 只继承能力清单里的变量；清单本身与适配器注入的 PISA_* 始终放行
      env: {
        ...workerEnv(capabilities.envAllow, process.env),
        ...capabilityEnv(capabilities),
        ...this.adapter.buildEnv(input),
      },
    });

    let timedOut = false;
    let idleTimedOut = false;
    let cancelled = false;
    let lastActivity = Date.now();
    // 停止请求只排一次 SIGKILL 升级；进程退出后清掉，避免杀掉已复用的 pid
    let escalating: Timer | undefined;
    const stop = (graceMs: number) => {
      terminate(proc.pid, "SIGTERM", proc);
      if (!escalating) escalating = setTimeout(() => terminate(proc.pid, "SIGKILL", proc), graceMs);
    };
    const idleMs = Math.max(60, this.cfg.idleTimeoutSec ?? 900) * 1000;
    const killTimer = setTimeout(() => {
      timedOut = true;
      stop(10_000);
    }, Math.max(1, this.cfg.timeoutSec) * 1000);

    // 卡死检测：进度文件与输出都长时间没变化就杀掉，避免任务永久 running
    const idleTimer = setInterval(() => {
      try {
        const m = statSync(input.progressFile).mtimeMs;
        if (m > lastActivity) lastActivity = m;
      } catch {
        /* 进度文件还没生成 */
      }
      if (Date.now() - lastActivity > idleMs) {
        idleTimedOut = true;
        stop(10_000);
        clearInterval(idleTimer);
      }
    }, 30_000);

    const cancelPoll = setInterval(() => {
      if (isCancelled() && !cancelled) {
        cancelled = true;
        stop(5_000);
      }
    }, 2000);

    const texts: string[] = [];
    const rawTail: string[] = [];

    const pump = async (stream: ReadableStream<Uint8Array>, kind: "out" | "err") => {
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          lastActivity = Date.now();
          if (kind === "err") {
            const clean = line.trim();
            rawTail.push(clean);
            onLog(`[stderr] ${clean}`);
            continue;
          }
          const parsed = this.adapter.parseLine(line);
          if (parsed.text && texts[texts.length - 1] !== parsed.text) texts.push(parsed.text);
          if (parsed.raw) rawTail.push(parsed.raw);
          onLog(line.slice(0, 2000));
        }
      }
      if (buf.trim()) rawTail.push(buf.trim());
    };

    const outPump = pump(proc.stdout as ReadableStream<Uint8Array>, "out");
    const errPump = pump(proc.stderr as ReadableStream<Uint8Array>, "err");
    const exitCode = await proc.exited;

    // 定时器到此为止，退出后只剩收尾
    clearTimeout(killTimer);
    clearInterval(idleTimer);
    clearInterval(cancelPoll);
    clearTimeout(escalating);

    // 直接子进程退出不代表任务结束：组里的孙进程可能还在写工作副本或跑工具。
    // 先清掉整个进程组，再等输出流关闭；之后 Router 才会删工作副本、删分支。
    await reapTree(proc.pid);
    await Promise.all([outPump, errPump]);

    // guard 把拒绝写进进度文件；不论成败都把越界记录带回给 Router 落库
    const violations = readViolations(input.progressFile);

    if (cancelled) return { ok: false, summary: "", error: "任务已取消", exitCode, violations, capabilities };
    if (idleTimedOut) {
      return {
        ok: false,
        summary: "",
        error: `卡死：超过 ${Math.round(idleMs / 1000)} 秒没有任何输出或进度`,
        exitCode,
        violations,
        capabilities,
      };
    }
    if (timedOut) {
      return { ok: false, summary: "", error: `执行超时（${this.cfg.timeoutSec}s）`, exitCode, violations, capabilities };
    }

    const summary = redact((texts.join("\n\n") || rawTail.slice(-40).join("\n")).trim()).slice(0, 4000);
    if (exitCode !== 0) {
      const err = rawTail.slice(-20).join("\n") || `Worker 退出码 ${exitCode}`;
      return { ok: false, summary, error: redact(err).slice(0, 2000), exitCode, violations, capabilities };
    }
    return { ok: true, summary: summary || "（Worker 未返回文字摘要）", exitCode, violations, capabilities };
  }
}

/** 兼容旧名字 */
export const OmpWorker = Worker;
