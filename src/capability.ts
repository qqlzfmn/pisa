import { isAbsolute, resolve } from "node:path";
import type { CapabilitySpec, Config, RepoConfig } from "./config";
import type { TaskCapability } from "./types";

/** 与 guard 保持一致的静态禁用类别：只用于启动日志与审计，执行由 guard 判定 */
export const STATIC_DENIED: readonly string[] = [
  "git push",
  "git rebase",
  "git reset --hard",
  "git clean -f",
  "切换分支",
  "git worktree remove/prune",
  "删除分支",
  "git commit --amend",
  "sudo",
  "删除根目录",
  "chmod/chown /etc",
  "文件读写越界",
];

/** 传给 guard 的最小运行时能力：工作目录已并入读/写集合 */
export interface RuntimeCapability {
  read: string[];
  write: string[];
  domains: string[];
  gui: boolean;
}

/** GUI 开启时才从父进程透传的变量 */
export const GUI_ENV_KEYS: readonly string[] = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_SESSION_TYPE",
];

interface FlatCapability {
  read: string[];
  write: string[];
  secrets: string[];
  domains: string[];
  gui: boolean;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : [];
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((value) => value !== ""))];
}

function resolvePath(p: string, repoPath: string): string {
  const home = process.env.HOME ?? "";
  const expanded = home && p.startsWith("~/") ? resolve(home, p.slice(2)) : home && p === "~" ? home : p;
  return isAbsolute(expanded) ? expanded : resolve(repoPath, expanded);
}

/** 域名统一成裸主机名：去掉协议、路径与端口；用于配置与任务快照 */
function normalizeDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .split("/")[0]!
    .replace(/:\d+$/, "");
}

function flatten(layers: Array<CapabilitySpec | undefined>): FlatCapability {
  const out: FlatCapability = { read: [], write: [], secrets: [], domains: [], gui: false };
  for (const layer of layers) {
    if (!layer || typeof layer !== "object") continue;
    out.read.push(...strings(layer.read));
    out.write.push(...strings(layer.write));
    out.secrets.push(...strings(layer.secrets));
    out.domains.push(...strings(layer.domains).map(normalizeDomain));
    if (typeof layer.gui === "boolean") out.gui = layer.gui;
  }
  return {
    read: dedupe(out.read),
    write: dedupe(out.write),
    secrets: dedupe(out.secrets),
    domains: dedupe(out.domains),
    gui: out.gui,
  };
}

/** 被禁类别：静态规则 + 未声明域名时的网络 + 关闭的 GUI */
export function deniedFor(domains: readonly string[], gui: boolean): string[] {
  const out = [...STATIC_DENIED];
  if (domains.length === 0) out.push("网络访问");
  if (!gui) out.push("GUI");
  return out;
}

/**
 * 解析一个任务的能力快照：default → 仓库 → 任务。
 * 相对目录以仓库根为基准，结果只含绝对路径；未配置的仓库得到默认拒绝。
 */
export function resolveCapability(
  cfg: Config,
  repo: Pick<RepoConfig, "alias" | "path">,
  taskId?: string,
): TaskCapability {
  const caps = cfg.capabilities;
  const flat = flatten([caps?.default, caps?.repos?.[repo.alias], taskId ? caps?.tasks?.[taskId] : undefined]);
  const read = dedupe(flat.read.map((p) => resolvePath(p, repo.path)));
  const write = dedupe(flat.write.map((p) => resolvePath(p, repo.path)));
  return {
    read,
    write,
    secrets: flat.secrets,
    domains: flat.domains,
    gui: flat.gui,
    denied: deniedFor(flat.domains, flat.gui),
  };
}

/** 旧任务或未解析的任务：默认拒绝，只保留运行时基线 */
export function defaultTaskCapability(): TaskCapability {
  return { read: [], write: [], secrets: [], domains: [], gui: false, denied: deniedFor([], false) };
}

/** 把工作目录并入读/写集合；写目录同时可读 */
export function runtimeCapability(cap: TaskCapability, workdir: string): RuntimeCapability {
  const write = dedupe([workdir, ...cap.write]);
  const read = dedupe([workdir, ...cap.read, ...cap.write]);
  return { read, write, domains: cap.domains, gui: cap.gui };
}

/** 子进程必须看到的能力描述；guard 从这里恢复判定依据 */
export function capabilityEnv(cap: TaskCapability, workdir: string): Record<string, string> {
  return {
    PISA_CAPABILITY: JSON.stringify(runtimeCapability(cap, workdir)),
    PISA_GUI: cap.gui ? "1" : "0",
  };
}
