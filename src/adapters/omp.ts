import { BUILTIN_PROMPTS, composeWorkerPrompt, type Prompts } from "../prompts";
import { formatCapabilityBrief, type Capabilities } from "../capabilities";
import type { AdapterInput, ParsedLine, WorkerAdapter } from "./types";
import type { Task } from "../types";

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

interface JsonEvent {
  type?: string;
  message?: { role?: string; content?: unknown };
}

/** 只取 assistant 的完整消息，避免把用户提示词与 delta 混进摘要 */
function assistantText(obj: JsonEvent): string {
  if (obj.type !== "message_end") return "";
  const msg = obj.message;
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return "";
  return msg.content
    .map((c) =>
      typeof c === "string"
        ? c
        : typeof (c as { text?: string }).text === "string"
          ? (c as { text: string }).text
          : "",
    )
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function buildPrompt(
  task: Task,
  opts: { resume?: boolean; prompts?: Prompts; capabilities?: Capabilities } = {},
): string {
  return composeWorkerPrompt(opts.prompts ?? BUILTIN_PROMPTS, {
    taskId: task.id,
    prompt: task.prompt,
    context: task.context,
    resume: opts.resume,
    capabilities: opts.capabilities ? formatCapabilityBrief(opts.capabilities) : null,
  });
}

/** omp（Oh My Pi）适配器 */
export class OmpAdapter implements WorkerAdapter {
  name = "omp";

  buildArgs(input: AdapterInput): string[] {
    return [
      input.cfg.command,
      ...input.cfg.extraArgs,
      "-e",
      input.extensionPath,
      ...(input.resumeSessionId ? ["-r", input.resumeSessionId] : []),
      "--mode=json",
      "-p",
      buildPrompt(input.task, {
        resume: Boolean(input.resume),
        prompts: input.prompts,
        capabilities: input.capabilities,
      }),
      "--cwd",
      input.workdir,
    ];
  }

  buildEnv(input: AdapterInput): Record<string, string> {
    return {
      PISA_WORKDIR: input.workdir,
      PISA_PROGRESS_FILE: input.progressFile,
    };
  }

  parseLine(line: string): ParsedLine {
    const clean = line.replace(ANSI, "").trim();
    if (!clean) return {};
    try {
      const obj = JSON.parse(clean) as JsonEvent;
      const text = assistantText(obj);
      return text ? { text } : {};
    } catch {
      return { raw: clean };
    }
  }
}
