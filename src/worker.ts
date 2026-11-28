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

/** 只有 POSIX 能靠负 pid 给整个进程组发信号；Windows 退回直接子进程 */
const POSIX = process.platform !== "win32";

/**
 * 向整个进程组发信号。Bun.spawn 的 detached 让子进程成为组长（pgid = pid），
 * agent 派生的孙进程留在同一组里；只 kill 直接子进程会把它们漏掉。
 */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (POSIX) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* 组已空：继续尝试直接子进程 */
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* 进程已退出 */
  }
}

/** 组里还有任一组员（包括孙进程）就返回 true */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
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
      // 独立进程组：取消/超时时按组清理，agent 派生的孙进程不会留在工作副本里继续写
      detached: POSIX,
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
    let killFallback: Timer | null = null;
    const terminate = (graceMs: number) => {
      signalGroup(proc.pid, "SIGTERM");
      killFallback = setTimeout(() => signalGroup(proc.pid, "SIGKILL"), graceMs);
    };
    const idleMs = Math.max(60, this.cfg.idleTimeoutSec ?? 900) * 1000;
    const killTimer = setTimeout(() => {
      timedOut = true;
      terminate(10_000);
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
        terminate(10_000);
        clearInterval(idleTimer);
      }
    }, 30_000);

    const cancelPoll = setInterval(() => {
      if (isCancelled() && !cancelled) {
        cancelled = true;
        terminate(5_000);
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

    const [exitCode] = await Promise.all([
      proc.exited,
      pump(proc.stdout as ReadableStream<Uint8Array>, "out"),
      pump(proc.stderr as ReadableStream<Uint8Array>, "err"),
    ]);

    clearTimeout(killTimer);
    clearInterval(idleTimer);
    clearInterval(cancelPoll);
    clearTimeout(killFallback ?? undefined);

    // 直接子进程退出不代表任务不再动机器：孙进程可能还在写。
    // 在返回给 Router（随后删工作副本、宣布终态）之前，把整组清掉并等到确实没人。
    if (POSIX && groupAlive(proc.pid)) {
      signalGroup(proc.pid, "SIGKILL");
      const deadline = Date.now() + 2000;
      while (groupAlive(proc.pid) && Date.now() < deadline) await Bun.sleep(20);
    }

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
