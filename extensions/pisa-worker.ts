// pisa Worker 扩展：把 pi 生命周期事件写给 Router，并在 agent 内部执行策略。
// 判定逻辑在 guard.ts（纯函数、可单测），这里只做事件接线。
// 由 Router 通过 `omp -e extensions/pisa-worker.ts` 挂载。

import { appendFileSync } from "node:fs";
import { blockBash } from "./guard";
import { pathViolation, type RuntimeManifest } from "../src/capabilities";

const FILE = process.env.PISA_PROGRESS_FILE;
const WORKDIR = process.env.PISA_WORKDIR ?? "";

/** Router 在启动 Worker 时下发的能力清单；缺失时按默认清单（只有工作副本）校验文件路径 */
const CAPS: RuntimeManifest | null = (() => {
  try {
    const raw = JSON.parse(process.env.PISA_CAPABILITIES ?? "null") as RuntimeManifest | null;
    return raw && Array.isArray(raw.read) && Array.isArray(raw.write) ? raw : null;
  } catch {
    return null;
  }
})();

/** 文件工具的路径参数名，四者同等对待 */
const PATH_KEYS = ["path", "file_path", "filePath", "target"];
/** 写类工具：路径必须落在可写目录；其余工具落在可读或可写目录即可 */
const WRITE_TOOL = /write|edit|patch|create|delete|move|copy|rename|mkdir|rm/i;

/** pi 扩展 API 的最小形状（上游没有发布类型） */
interface WorkerEvent {
  toolName?: unknown;
  input?: Record<string, unknown>;
  sessionId?: unknown;
}

interface WorkerContext {
  sessionManager?: { getSessionId?: () => unknown };
  cwd?: unknown;
}

type Block = { block: true; reason: string };
type Handler = (event: WorkerEvent, ctx: WorkerContext) => void | Block;

interface Pi {
  on(name: string, handler: Handler): void;
}

function emit(obj: Record<string, unknown>): void {
  if (!FILE) return;
  try {
    appendFileSync(FILE, JSON.stringify({ ts: Date.now(), ...obj }) + "\n");
  } catch {
    // 进度上报失败不影响任务
  }
}

function bashDetail(cmd: string): string {
  return cmd.replace(/\s+/g, " ").trim().slice(0, 160);
}

function denied(tool: string, detail: string, reason: string): Block {
  emit({ type: "blocked", tool, detail: detail.slice(0, 200), reason: reason.slice(0, 300) });
  return { block: true, reason: `pisa guard：${reason}` };
}

export default async function (pi: Pi) {
  pi.on("session_start", (event, ctx) => {
    let sid = "";
    try {
      sid = String(ctx?.sessionManager?.getSessionId?.() ?? event?.sessionId ?? "");
    } catch {
      sid = "";
    }
    emit({ type: "session", sessionId: sid, cwd: ctx?.cwd ?? WORKDIR, capabilities: CAPS });
  });

  pi.on("tool_call", (event) => {
    const name = String(event?.toolName ?? "");
    const input = event?.input ?? {};

    if (name === "bash") {
      const cmd = String(input.command ?? "");
      const reason = blockBash(cmd, WORKDIR, CAPS ?? undefined);
      if (reason) return denied(name, bashDetail(cmd), reason);
      emit({ type: "tool", tool: "bash", detail: bashDetail(cmd) });
      return;
    }

    const kind: "read" | "write" = WRITE_TOOL.test(name) ? "write" : "read";
    for (const key of PATH_KEYS) {
      const value = input[key];
      if (typeof value !== "string") continue;
      const reason = pathViolation(
        value,
        kind,
        CAPS ?? { read: ["."], write: ["."] },
        WORKDIR,
      );
      if (reason) return denied(name, value, reason);
    }

    const p = input.path ?? input.file_path ?? input.filePath ?? input.target;
    emit({ type: "tool", tool: name, detail: typeof p === "string" ? p.slice(0, 160) : "" });
  });

  pi.on("tool_result", (event) => {
    const name = String(event?.toolName ?? "");
    if (name === "bash") return; // bash 已在 tool_call 上报，避免重复
    emit({ type: "tool_done", tool: name });
  });

  pi.on("agent_end", () => emit({ type: "done" }));
}
