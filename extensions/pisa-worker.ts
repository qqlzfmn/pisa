// pisa Worker 扩展：把 pi 生命周期事件写给 Router，并在 agent 内部执行策略。
// 判定逻辑在 guard.ts（纯函数、可单测），这里只做事件接线。
// 由 Router 通过 `omp -e extensions/pisa-worker.ts` 挂载。

import { appendFileSync } from "node:fs";
import { blockBash, blockToolCall, parseGuardPolicy } from "./guard";

const FILE = process.env.PISA_PROGRESS_FILE;
const WORKDIR = process.env.PISA_WORKDIR ?? "";
// 能力清单由 core 解析后通过环境变量交过来；缺失时 guard 按最紧的清单处理
const POLICY = parseGuardPolicy(process.env.PISA_CAPABILITIES);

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
  emit({ type: "blocked", tool, detail: detail.slice(0, 200), reason });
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
    emit({ type: "session", sessionId: sid, cwd: ctx?.cwd ?? WORKDIR });
  });

  pi.on("tool_call", (event) => {
    const name = String(event?.toolName ?? "");
    const input = event?.input ?? {};

    if (name === "bash") {
      const cmd = String(input.command ?? "");
      const reason = blockBash(cmd, WORKDIR, POLICY);
      if (reason) return denied(name, bashDetail(cmd), reason);
      emit({ type: "tool", tool: "bash", detail: bashDetail(cmd) });
      return;
    }

    const reason = blockToolCall(name, input, { workdir: WORKDIR, policy: POLICY });
    if (reason) {
      const p = input.path ?? input.file_path ?? input.filePath ?? input.target;
      return denied(name, typeof p === "string" ? p : "", reason);
    }

    const detail = input.path ?? input.file_path ?? input.filePath ?? input.target;
    emit({ type: "tool", tool: name, detail: typeof detail === "string" ? detail.slice(0, 160) : "" });
  });

  pi.on("tool_result", (event) => {
    const name = String(event?.toolName ?? "");
    if (name === "bash") return; // bash 已在 tool_call 上报，避免重复
    emit({ type: "tool_done", tool: name });
  });

  pi.on("agent_end", () => emit({ type: "done" }));
}
