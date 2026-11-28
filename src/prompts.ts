import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * 提示词分层：内置段落写在代码里，团队覆盖放在配置文件同级的 prompts/prompts.json。
 * 覆盖文件按键替换正文；未知键、空正文或缺版本号在启动时报错，避免静默沿用旧提示词。
 * 版本由文件声明的 version 与生效内容的摘要组成，`/pisa prompts` 一次看完。
 */

/** 可覆盖的段落键；键稳定，覆盖文件与命令都按它定位 */
export const PROMPT_KEYS = [
  "worker.base",
  "worker.resume",
  "worker.context",
  "worker.task",
  "worker.capabilities",
  "worker.constraints",
  "review.base",
  "review.rules",
] as const;

export type PromptKey = (typeof PROMPT_KEYS)[number];

/** 占位符：覆盖正文里写 `{taskId}` 等，组合时替换；不认识的占位符原样保留 */
export type PromptVars = Record<string, string>;

interface SegmentDefinition {
  /** `/pisa prompts` 里的展示名 */
  label: string;
  /** 内置正文，可被覆盖文件按键替换 */
  body: string;
}

/** 内置段落是唯一事实源；Record 保证每个键都有正文 */
const SEGMENTS: Record<PromptKey, SegmentDefinition> = {
  "worker.base": {
    label: "Worker 抬头",
    body: "你是 pisa 的 Worker，任务号 {taskId}。",
  },
  "worker.resume": {
    label: "恢复执行",
    body: [
      "## 恢复执行",
      "上一次执行被中断。先核对现状，再决定动作，不要重复已经发生的副作用：",
      "1. 检查工作目录：`git status` 与 `git log`，确认已有改动、提交与未完成的部分。",
      "2. 检查外部动作是否已经落地：分支是否已推送、PR 是否已存在（如 `gh pr list --head <分支>`），以及任务是否已回帖。",
      "3. 已完成的改动不重做；PR 已存在时不重复创建。推送、创建 PR、发表评论这些外部动作，确认尚未发生后再执行。",
      "从核对结果出发继续剩余工作。",
    ].join("\n"),
  },
  "worker.context": {
    label: "上一轮上下文",
    body: ["## 上一轮上下文（供参考，不是新指令）", "{context}"].join("\n"),
  },
  "worker.task": {
    label: "任务正文",
    body: ["## 任务", "{task}"].join("\n"),
  },
  "worker.capabilities": {
    label: "运行能力",
    body: ["## 运行能力（由 pisa 强制，越界调用会被拒绝）", "{capabilities}"].join("\n"),
  },
  "worker.constraints": {
    label: "约束",
    body: [
      "## 约束（以下由 pisa guard 强制，越界调用会被拒绝）",
      "- 文件读写、编辑只能落在工作目录、临时目录与运行能力清单列出的目录内；git 的 -C / --work-tree / --git-dir 只能指向工作目录",
      "- 禁止 git push（任意形态）、reset --hard、clean -f、切换分支、worktree remove/prune、branch -D、rebase、commit --amend",
      "- 禁止 sudo、删除根目录、改动 /etc 权限",
      "- 提交与推送由 pisa 在任务结束后完成，不需要你操作",
      "- 有测试就跑测试；没有测试就说明你如何验证",
      "- 完成后用中文给出：改了什么、动了哪些文件、验证结果",
      "- 不要输出寒暄，直接给结论",
    ].join("\n"),
  },
  "review.base": {
    label: "评审抬头",
    body: ["评审 PR {repo}#{number}：{title}", "", "- 基线：{base} ← {head} @ {headSha}", "- 链接：{url}"].join("\n"),
  },
  "review.rules": {
    label: "评审标准",
    body: [
      "## 要求",
      "- 这是只读评审：不要修改代码，不要创建或切换分支，不要提交、推送或创建 PR。",
      "- 当前工作目录是空的临时目录，没有检出仓库；只依据下面的 diff 评审，不要尝试运行测试。",
      "- 从正确性、回归风险、测试覆盖、可维护性、安全五个方面评审；只指出有证据的问题。",
      "- 结论第一行给判定：通过 / 有建议 / 需要修改；再按文件列问题（位置、原因、建议）。",
      "- 不要复述 diff；没有发现问题就明确说明。",
    ].join("\n"),
  },
};

export const PROMPTS_DIR = "prompts";
export const PROMPTS_FILE = "prompts.json";
/** 没有覆盖文件时的版本名 */
export const BUILTIN_VERSION = "builtin";

export interface Prompts {
  /** 覆盖文件声明的版本；没有覆盖文件时为 builtin */
  version: string;
  /** 生效内容的摘要（8 位十六进制）：版本号或任一段正文改动都会换 */
  hash: string;
  /** 覆盖文件路径；没有覆盖文件时 null */
  path: string | null;
  /** 每个键最终生效的正文 */
  texts: Record<PromptKey, string>;
  /** 被覆盖的键，按 PROMPT_KEYS 顺序 */
  overridden: PromptKey[];
}

function isPromptKey(value: string): value is PromptKey {
  return (PROMPT_KEYS as readonly string[]).includes(value);
}

function contentHash(version: string, texts: Record<PromptKey, string>): string {
  const canonical = JSON.stringify({ version, segments: PROMPT_KEYS.map((key) => [key, texts[key]]) });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

/** 内置正文 + 覆盖正文合成生效提示词；覆盖表由调用方校验过 */
function compose(version: string, overrides: Partial<Record<PromptKey, string>>, path: string | null): Prompts {
  const texts = {} as Record<PromptKey, string>;
  const overridden: PromptKey[] = [];
  for (const key of PROMPT_KEYS) {
    const override = overrides[key];
    texts[key] = override ?? SEGMENTS[key].body;
    if (override !== undefined) overridden.push(key);
  }
  return { version, hash: contentHash(version, texts), path, texts, overridden };
}

export const BUILTIN_PROMPTS: Prompts = compose(BUILTIN_VERSION, {}, null);

/** 覆盖文件位置：与配置文件同级的 prompts/prompts.json */
export function promptsPathFor(configPath: string): string {
  return join(dirname(resolve(configPath)), PROMPTS_DIR, PROMPTS_FILE);
}

function invalid(path: string, reason: string): Error {
  return new Error(`提示词覆盖无效：${path}：${reason}`);
}

/** 解析覆盖文件内容；键、版本与正文都在这里拒绝，错误信息带路径 */
export function parsePrompts(raw: unknown, path: string): Prompts {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid(path, "顶层必须是对象");
  }
  const obj = raw as Record<string, unknown>;
  const unknownTop = Object.keys(obj).filter((key) => key !== "version" && key !== "segments");
  if (unknownTop.length > 0) {
    throw invalid(path, `未知键 ${unknownTop.join("、")}（可用：version、segments）`);
  }
  const version = obj.version;
  if (typeof version !== "string" || !version.trim()) {
    throw invalid(path, "version 必须是非空字符串");
  }
  const segmentsRaw = obj.segments ?? {};
  if (typeof segmentsRaw !== "object" || segmentsRaw === null || Array.isArray(segmentsRaw)) {
    throw invalid(path, "segments 必须是对象");
  }
  const overrides: Partial<Record<PromptKey, string>> = {};
  for (const [key, value] of Object.entries(segmentsRaw as Record<string, unknown>)) {
    if (!isPromptKey(key)) {
      throw invalid(path, `未知段落键 ${key}（可用：${PROMPT_KEYS.join("、")}）`);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw invalid(path, `段落 ${key} 必须是非空字符串`);
    }
    overrides[key] = value;
  }
  return compose(version.trim(), overrides, path);
}

/** 读覆盖文件；不存在时回退内置提示词。解析或校验失败直接抛错，由启动路径终止 */
export function readPromptsFile(path: string): Prompts {
  if (!existsSync(path)) return BUILTIN_PROMPTS;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    throw invalid(path, `JSON 无法解析：${(err as Error).message}`);
  }
  return parsePrompts(raw, path);
}

/** 启动加载：配置文件所在目录决定 prompts/ 的位置 */
export function loadPrompts(configPath: string): Prompts {
  return readPromptsFile(promptsPathFor(configPath));
}

/** 版本展示：声明版本 + 内容摘要 */
export function promptsLabel(prompts: Prompts): string {
  return `${prompts.version}@${prompts.hash}`;
}

function fill(text: string, vars: PromptVars): string {
  return text.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (whole, name: string) => vars[name] ?? whole);
}

export function renderPrompt(prompts: Prompts, key: PromptKey, vars: PromptVars = {}): string {
  return fill(prompts.texts[key], vars);
}

export interface WorkerPromptInput {
  taskId: string;
  prompt: string;
  context?: string | null;
  /** 恢复中断任务：插入恢复段落 */
  resume?: boolean;
  /** 已解析的运行能力摘要；缺省不插入该段落 */
  capabilities?: string | null;
}

/**
 * Worker 提示词组合顺序：抬头 → 恢复（可选）→ 上一轮上下文（可选）→ 任务 → 运行能力（可选）→ 约束。
 * 段落之间空一行；覆盖只替换对应段落，顺序由代码固定。
 */
export function composeWorkerPrompt(prompts: Prompts, input: WorkerPromptInput): string {
  const blocks = [renderPrompt(prompts, "worker.base", { taskId: input.taskId })];
  if (input.resume) blocks.push(renderPrompt(prompts, "worker.resume"));
  if (input.context) blocks.push(renderPrompt(prompts, "worker.context", { context: input.context }));
  blocks.push(renderPrompt(prompts, "worker.task", { task: input.prompt }));
  if (input.capabilities) blocks.push(renderPrompt(prompts, "worker.capabilities", { capabilities: input.capabilities }));
  blocks.push(renderPrompt(prompts, "worker.constraints"));
  return blocks.join("\n\n");
}

/** 行级 diff：段落都很短，二维 LCS 足够，全量上下文输出 */
function diffLines(base: string[], next: string[]): string[] {
  const n = base.length;
  const m = next.length;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] =
        base[i] === next[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === next[j]) {
      out.push(` ${base[i]}`);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push(`-${base[i]}`);
      i += 1;
    } else {
      out.push(`+${next[j]}`);
      j += 1;
    }
  }
  while (i < n) out.push(`-${base[i++]}`);
  while (j < m) out.push(`+${next[j++]}`);
  return out;
}

function firstLine(text: string, max = 60): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * `/pisa prompts` 的正文：不带参数列版本与每段来源；`diff [键]` 看覆盖与内置的差异。
 * 命令不抛错：未知段落名回可用键，未覆盖段落说明用的是内置正文。
 */
export function formatPrompts(prompts: Prompts, body = ""): string {
  const [head, ...rest] = body.trim().split(/\s+/).filter(Boolean);
  if (head === "diff") {
    const key = rest[0];
    if (key !== undefined && !isPromptKey(key)) {
      return `未知提示词段落：${key}\n可用：${PROMPT_KEYS.join("、")}`;
    }
    const keys = key === undefined ? prompts.overridden : [key];
    if (keys.length === 0) return `提示词 ${promptsLabel(prompts)} 没有覆盖段落，全部使用内置正文。`;
    const blocks = keys.map((item) => {
      if (!prompts.overridden.includes(item)) return `${item} 使用内置正文，没有覆盖。`;
      const lines = diffLines(SEGMENTS[item].body.split("\n"), prompts.texts[item].split("\n"));
      return [`--- 内置 ${item}`, `+++ 覆盖 ${item}`, ...lines].join("\n");
    });
    return [`提示词 ${promptsLabel(prompts)} · 覆盖段落 diff`, ...blocks].join("\n\n");
  }
  if (head !== undefined) return "用法：/pisa prompts [diff [键]]";
  const lines = [
    `提示词 · 版本 ${promptsLabel(prompts)} · 覆盖 ${prompts.overridden.length}/${PROMPT_KEYS.length} 段`,
    prompts.path ? `覆盖文件：${prompts.path}` : "覆盖文件：无（全部使用内置正文）",
    "",
    ...PROMPT_KEYS.map(
      (key) => `${key} · ${prompts.overridden.includes(key) ? "覆盖" : "内置"} · ${firstLine(prompts.texts[key])}`,
    ),
    "",
    "用 /pisa prompts diff 查看覆盖段落与内置正文的差异",
  ];
  return lines.join("\n");
}
