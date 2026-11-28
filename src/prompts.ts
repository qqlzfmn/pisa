import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PromptOverrides } from "./config";

/**
 * 提示词分层：内置段落随代码发布，配置里的覆盖不改代码即可生效。
 * 段落（block）是可命名的文字；模板（template）是段落的组合顺序。
 * 版本号只在覆盖时递增：`/pisa prompts` 用它和内置版本一起标识当前这层覆盖。
 */

export type PromptVars = Record<string, string | number | boolean | undefined>;

export interface PromptBlock {
  title: string;
  text: string;
  /** 渲染前检查的变量名：变量为假时整段省略（resume / context） */
  when?: string;
}

interface PromptModel {
  version: number;
  vars: Record<string, string[]>;
  blocks: Record<string, PromptBlock>;
  templates: Record<string, string[]>;
}

export class PromptConfigError extends Error {}

/** 内置提示词的位置：与代码同仓库，安装布局保持 `src/` 与 `prompts/` 平级 */
export const PROMPTS_FILE = join(import.meta.dir, "..", "prompts", "prompts.json");

const MODEL_KEYS: Record<string, true> = { version: true, vars: true, blocks: true, templates: true };
const BLOCK_KEYS: Record<string, true> = { title: true, text: true, when: true };
const OVERRIDE_KEYS: Record<string, true> = { version: true, blocks: true, templates: true };
const PLACEHOLDER = /\{\{(\w+)\}\}/g;
const DIFF_LINES_MAX = 400;
const DIFF_SHOW_MAX = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(value: Record<string, unknown>, allowed: Record<string, true>, where: string): string[] {
  return Object.keys(value)
    .filter((k) => !allowed[k])
    .map((k) => `${where}.${k}`);
}

function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
}

/** 段落被多个模板引用时，变量必须同时属于所有模板的变量表 */
function allowedVars(model: PromptModel, blockKey: string): Set<string> | null {
  const owners = Object.keys(model.templates).filter((t) => model.templates[t]!.includes(blockKey));
  if (owners.length === 0) return null;
  let allowed = new Set(model.vars[owners[0]!] ?? []);
  for (const owner of owners.slice(1)) {
    const vars = new Set(model.vars[owner] ?? []);
    allowed = new Set([...allowed].filter((v) => vars.has(v)));
  }
  return allowed;
}

/**
 * 结构校验分两步：先查形状与未知键，再查引用与变量。
 * 内置文件与「内置 + 覆盖」的合并结果走同一个校验器，覆盖引入的非法组合无法漏网。
 */
function validateModel(model: PromptModel, origin: string, scope: PromptModel = model): void {
  const problems: string[] = [];
  const fail = (message: string) => problems.push(`${origin}：${message}`);

  for (const key of Object.keys(model.templates)) {
    if (!model.vars[key]) fail(`模板 "${key}" 缺少 vars 声明`);
  }
  for (const [template, vars] of Object.entries(model.vars)) {
    if (!model.templates[template]) fail(`vars."${template}" 没有对应模板`);
    if (vars.length === 0) fail(`模板 "${template}" 的变量表为空`);
    if (new Set(vars).size !== vars.length) fail(`模板 "${template}" 的变量表有重复项`);
  }
  for (const [template, blocks] of Object.entries(model.templates)) {
    if (blocks.length === 0) fail(`模板 "${template}" 没有任何段落`);
    if (new Set(blocks).size !== blocks.length) fail(`模板 "${template}" 的段落有重复`);
    for (const block of blocks) {
      if (!model.blocks[block]) fail(`模板 "${template}" 引用了不存在的段落 "${block}"`);
    }
  }
  for (const [key, block] of Object.entries(model.blocks)) {
    if (!block.text.trim()) fail(`段落 "${key}" 的正文为空`);
    // 变量范围按引用关系最全的一份模型算：覆盖可以删掉某段的引用，但段落本身仍要能用
    const allowed = allowedVars(scope, key);
    const names = [...placeholders(block.text), ...(block.when ? [block.when] : [])];
    if (allowed === null) {
      if (names.length > 0) fail(`段落 "${key}" 没有被任何模板引用，不能使用变量：${names.join(", ")}`);
      continue;
    }
    const bad = names.filter((n) => !allowed.has(n));
    if (bad.length > 0) fail(`段落 "${key}" 使用了未声明的变量：${bad.join(", ")}`);
  }
  if (problems.length > 0) throw new PromptConfigError(problems.join("\n"));
}

function parseBuiltin(raw: unknown): PromptModel {
  if (!isRecord(raw)) throw new PromptConfigError(`${PROMPTS_FILE}：顶层必须是对象`);
  const unknown = unknownKeys(raw, MODEL_KEYS, "prompts");
  if (unknown.length > 0) throw new PromptConfigError(`${PROMPTS_FILE}：未知键 ${unknown.join(", ")}`);

  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new PromptConfigError(`${PROMPTS_FILE}：version 必须是 ≥ 1 的整数`);
  }

  if (!isRecord(raw.vars)) throw new PromptConfigError(`${PROMPTS_FILE}：vars 必须是对象`);
  const vars: Record<string, string[]> = {};
  for (const [template, list] of Object.entries(raw.vars)) {
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !v)) {
      throw new PromptConfigError(`${PROMPTS_FILE}：vars."${template}" 必须是变量名数组`);
    }
    vars[template] = list as string[];
  }

  if (!isRecord(raw.blocks)) throw new PromptConfigError(`${PROMPTS_FILE}：blocks 必须是对象`);
  const blocks: Record<string, PromptBlock> = {};
  for (const [key, spec] of Object.entries(raw.blocks)) {
    if (!isRecord(spec)) throw new PromptConfigError(`${PROMPTS_FILE}：blocks."${key}" 必须是对象`);
    const extra = unknownKeys(spec, BLOCK_KEYS, `blocks.${key}`);
    if (extra.length > 0) throw new PromptConfigError(`${PROMPTS_FILE}：未知键 ${extra.join(", ")}`);
    if (typeof spec.title !== "string" || !spec.title || typeof spec.text !== "string") {
      throw new PromptConfigError(`${PROMPTS_FILE}：blocks."${key}" 需要 title 与 text`);
    }
    if (spec.when !== undefined && (typeof spec.when !== "string" || !spec.when)) {
      throw new PromptConfigError(`${PROMPTS_FILE}：blocks."${key}".when 必须是变量名`);
    }
    blocks[key] = {
      title: spec.title,
      text: spec.text,
      ...(typeof spec.when === "string" ? { when: spec.when } : {}),
    };
  }

  if (!isRecord(raw.templates)) throw new PromptConfigError(`${PROMPTS_FILE}：templates 必须是对象`);
  const templates: Record<string, string[]> = {};
  for (const [template, list] of Object.entries(raw.templates)) {
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !v)) {
      throw new PromptConfigError(`${PROMPTS_FILE}：templates."${template}" 必须是段落键数组`);
    }
    templates[template] = list as string[];
  }

  const model: PromptModel = { version, vars, blocks, templates };
  validateModel(model, `提示词 ${PROMPTS_FILE}`);
  return model;
}

function cloneModel(model: PromptModel): PromptModel {
  return {
    version: model.version,
    vars: model.vars,
    blocks: { ...model.blocks },
    templates: { ...model.templates },
  };
}

/** 覆盖层：只允许替换已有段落的正文与已有模板的顺序，禁止新增键 */
function applyOverrides(base: PromptModel, raw: unknown, origin: string): {
  model: PromptModel;
  overrideVersion: number | null;
  blocks: string[];
  templates: string[];
} {
  if (raw === undefined || raw === null) {
    return { model: cloneModel(base), overrideVersion: null, blocks: [], templates: [] };
  }
  if (!isRecord(raw)) throw new PromptConfigError(`${origin}：prompts 必须是对象`);
  const unknown = unknownKeys(raw, OVERRIDE_KEYS, "prompts");
  if (unknown.length > 0) throw new PromptConfigError(`${origin}：未知键 ${unknown.join(", ")}`);

  const hasBlocks = raw.blocks !== undefined;
  const hasTemplates = raw.templates !== undefined;
  if (!hasBlocks && !hasTemplates && raw.version === undefined) {
    throw new PromptConfigError(`${origin}：prompts 为空；要覆盖就写 blocks/templates 并声明 version`);
  }
  const version = raw.version;
  if (version !== undefined && (typeof version !== "number" || !Number.isInteger(version) || version < 1)) {
    throw new PromptConfigError(`${origin}：prompts.version 必须是 ≥ 1 的整数`);
  }
  if ((hasBlocks || hasTemplates) && version === undefined) {
    throw new PromptConfigError(`${origin}：覆盖提示词必须声明 prompts.version`);
  }

  const model = cloneModel(base);
  const overriddenBlocks: string[] = [];
  const overriddenTemplates: string[] = [];

  if (hasBlocks) {
    if (!isRecord(raw.blocks)) throw new PromptConfigError(`${origin}：prompts.blocks 必须是对象`);
    for (const [key, text] of Object.entries(raw.blocks)) {
      if (!base.blocks[key]) throw new PromptConfigError(`${origin}：未知提示词段落 "${key}"`);
      if (typeof text !== "string" || !text.trim()) {
        throw new PromptConfigError(`${origin}：prompts.blocks."${key}" 必须是非空字符串`);
      }
      model.blocks[key] = { ...base.blocks[key]!, text };
      overriddenBlocks.push(key);
    }
  }

  if (hasTemplates) {
    if (!isRecord(raw.templates)) throw new PromptConfigError(`${origin}：prompts.templates 必须是对象`);
    for (const [key, list] of Object.entries(raw.templates)) {
      if (!base.templates[key]) throw new PromptConfigError(`${origin}：未知提示词模板 "${key}"`);
      if (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !v)) {
        throw new PromptConfigError(`${origin}：prompts.templates."${key}" 必须是段落键数组`);
      }
      model.templates[key] = list as string[];
      overriddenTemplates.push(key);
    }
  }

  validateModel(model, `提示词覆盖 ${origin}`, base);
  return {
    model,
    overrideVersion: typeof version === "number" ? version : null,
    blocks: overriddenBlocks,
    templates: overriddenTemplates,
  };
}

/** 逐行 diff：输出 `- ` / `+ ` / `  ` 前缀，够看懂覆盖改了什么即可 */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n").slice(0, DIFF_LINES_MAX);
  const b = after.split("\n").slice(0, DIFF_LINES_MAX);
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push(`- ${a[i++]}`);
    } else {
      out.push(`+ ${b[j++]}`);
    }
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out;
}

function cappedDiff(before: string, after: string): string[] {
  const lines = lineDiff(before, after);
  if (lines.length <= DIFF_SHOW_MAX) return lines;
  return [...lines.slice(0, DIFF_SHOW_MAX), `…（diff 截断，共 ${lines.length} 行）`];
}

/** 启动时加载一次：内置段落 + 配置覆盖，校验失败直接抛错阻断启动 */
export class PromptSet {
  readonly version: number;
  readonly builtinVersion: number;
  readonly overrideVersion: number | null;
  readonly overriddenBlocks: readonly string[];
  readonly overriddenTemplates: readonly string[];

  constructor(
    private readonly builtin: PromptModel,
    private readonly model: PromptModel,
    overrideVersion: number | null,
    overriddenBlocks: string[],
    overriddenTemplates: string[],
  ) {
    this.builtinVersion = builtin.version;
    this.overrideVersion = overrideVersion;
    this.version = overrideVersion ?? builtin.version;
    this.overriddenBlocks = overriddenBlocks;
    this.overriddenTemplates = overriddenTemplates;
  }

  get templateKeys(): string[] {
    return Object.keys(this.model.templates);
  }

  get blockKeys(): string[] {
    return Object.keys(this.model.blocks);
  }

  /** 段落正文；未覆盖时就是内置段落 */
  block(key: string): string {
    const block = this.model.blocks[key];
    if (!block) throw new Error(`未知提示词段落：${key}`);
    return block.text;
  }

  /**
   * 按模板顺序拼接段落，空段落（when 变量为假）跳过，段间空一行。
   * 变量缺失直接抛错：参数由调用方固定，缺了说明代码走了不该走的分支。
   */
  render(template: string, vars: PromptVars): string {
    const order = this.model.templates[template];
    if (!order) throw new Error(`未知提示词模板：${template}`);
    const parts: string[] = [];
    for (const key of order) {
      const block = this.model.blocks[key]!;
      if (block.when && !vars[block.when]) continue;
      parts.push(
        block.text.replace(PLACEHOLDER, (_, name: string) => {
          if (!(name in vars)) throw new Error(`模板 ${template} 缺少变量：${name}`);
          return String(vars[name] ?? "");
        }),
      );
    }
    return parts.join("\n\n");
  }

  /** `/pisa prompts`：无参数看总览与全部覆盖 diff，带键看单个段落或模板 */
  format(key?: string): string {
    const version = this.header();
    if (key) return this.formatKey(key, version);

    const lines = [version, "", "模板"];
    for (const template of this.templateKeys) {
      const order = this.model.templates[template]!.map((block) => {
        const when = this.model.blocks[block]!.when;
        return when ? `${block}(${when})` : block;
      });
      const mark = this.overriddenTemplates.includes(template) ? "（覆盖）" : "";
      lines.push(`  ${template}${mark}：${order.join(" → ")}`);
    }

    lines.push("", "段落");
    for (const key of this.blockKeys) {
      const block = this.model.blocks[key]!;
      const mark = this.overriddenBlocks.includes(key) ? " · 覆盖" : "";
      lines.push(`  ${key} · ${block.title}${mark}`);
    }

    if (this.overriddenBlocks.length > 0) {
      lines.push("", "覆盖 diff");
      for (const key of this.overriddenBlocks) {
        lines.push(key);
        for (const line of cappedDiff(this.builtin.blocks[key]!.text, this.model.blocks[key]!.text)) {
          lines.push(`  ${line}`);
        }
      }
    }
    if (this.overriddenTemplates.length > 0) {
      lines.push("", "模板顺序 diff");
      for (const template of this.overriddenTemplates) {
        lines.push(template);
        for (const line of cappedDiff(
          this.builtin.templates[template]!.join(" → "),
          this.model.templates[template]!.join(" → "),
        )) {
          lines.push(`  ${line}`);
        }
      }
    }
    if (this.overriddenBlocks.length === 0 && this.overriddenTemplates.length === 0) {
      lines.push("", "没有覆盖，使用内置提示词。");
    }
    return lines.join("\n");
  }

  private header(): string {
    const override = this.overrideVersion === null ? "" : ` · 覆盖 v${this.overrideVersion}`;
    const changed =
      this.overrideVersion === null
        ? "（无覆盖）"
        : `${this.overriddenBlocks.length} 段 / ${this.overriddenTemplates.length} 个模板`;
    return `提示词 · 内置 v${this.builtinVersion}${override} · ${changed}`;
  }

  private formatKey(key: string, version: string): string {
    const template = this.model.templates[key];
    if (template) {
      const overridden = this.overriddenTemplates.includes(key);
      const lines = [version, "", `模板 ${key}${overridden ? "（覆盖）" : ""}`];
      if (overridden) {
        lines.push(...cappedDiff(this.builtin.templates[key]!.join(" → "), template.join(" → ")).map((l) => `  ${l}`));
      }
      for (const blockKey of template) {
        const block = this.model.blocks[blockKey]!;
        const mark = this.overriddenBlocks.includes(blockKey) ? " · 覆盖" : "";
        const when = block.when ? ` · when=${block.when}` : "";
        lines.push("", `## ${blockKey} · ${block.title}${when}${mark}`);
        lines.push(...block.text.split("\n").map((line) => `  ${line}`));
        if (this.overriddenBlocks.includes(blockKey)) {
          lines.push("", `  内置 → 覆盖 v${this.overrideVersion}`);
          lines.push(...cappedDiff(this.builtin.blocks[blockKey]!.text, block.text).map((l) => `  ${l}`));
        }
      }
      return lines.join("\n");
    }

    const block = this.model.blocks[key];
    if (!block) {
      return `没有提示词键「${key}」。可用：${[...this.templateKeys, ...this.blockKeys].join(", ")}`;
    }
    const overridden = this.overriddenBlocks.includes(key);
    const when = block.when ? ` · when=${block.when}` : "";
    const lines = [`${version}`, "", `段落 ${key} · ${block.title}${when}${overridden ? " · 覆盖" : ""}`, block.text];
    if (overridden) {
      lines.push("", `内置 → 覆盖 v${this.overrideVersion}`);
      lines.push(...cappedDiff(this.builtin.blocks[key]!.text, block.text));
    }
    return lines.join("\n");
  }
}

let memo: PromptSet | null = null;

/** 无覆盖的默认实例：适配器与测试直接调用时不必显式传 PromptSet */
export function builtinPrompts(): PromptSet {
  if (!memo) memo = loadPrompts();
  return memo;
}

export function loadPrompts(overrides?: PromptOverrides, opts: { file?: string } = {}): PromptSet {
  const file = opts.file ?? PROMPTS_FILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new PromptConfigError(`读取内置提示词失败（${file}）：${(err as Error).message}`);
  }
  const builtin = parseBuiltin(raw);
  const applied = applyOverrides(builtin, overrides, "pisa.config.json");
  return new PromptSet(builtin, applied.model, applied.overrideVersion, applied.blocks, applied.templates);
}
