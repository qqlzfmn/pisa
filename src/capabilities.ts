import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_ENV_ALLOW, type Config } from "./config";
import type { TaskMode } from "./types";

/**
 * 一个任务的 Runtime 能力清单。路径相对工作副本；`domains` 是主机名或子域后缀。
 * 未声明的维度按默认拒绝处理：域名空、GUI 关、目录只有工作副本。
 */
export interface CapabilityProfile {
  read: string[];
  write: string[];
  env: string[];
  domains: string[];
  gui: boolean;
  blocked: string[];
}

/** 配置文件里的能力声明：default < repos.<alias> < modes.<work|review> < tasks.<任务号> */
export interface CapabilityConfig {
  default?: Partial<CapabilityProfile>;
  repos?: Record<string, Partial<CapabilityProfile>>;
  modes?: Record<string, Partial<CapabilityProfile>>;
  tasks?: Record<string, Partial<CapabilityProfile>>;
}

/** 下发给 agent 进程内的 guard：目录已解析为绝对路径，blocked 已生成 */
export interface RuntimeManifest {
  read: string[];
  write: string[];
  domains: string[];
  gui: boolean;
  blocked: string[];
}

/** 显式网络命令：domains 为空时整条禁止，非空时逐个校验主机 */
export const NETWORK_COMMANDS: readonly string[] = [
  "curl",
  "wget",
  "http",
  "https",
  "nc",
  "ncat",
  "netcat",
  "telnet",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
];

/** GUI 命令：gui=false 时整条禁止 */
export const GUI_COMMANDS: readonly string[] = [
  "open",
  "xdg-open",
  "gnome-open",
  "kde-open",
  "osascript",
  "start",
  "explorer",
];

/** 未配置时的工作目录清单：只有工作副本，读写都允许 */
export function baseCapabilities(envAllow: readonly string[] = DEFAULT_ENV_ALLOW): CapabilityProfile {
  return {
    read: ["."],
    write: ["."],
    env: [...envAllow],
    domains: [],
    gui: false,
    blocked: [],
  };
}

function mergeProfile(base: CapabilityProfile, patch: Partial<CapabilityProfile>): CapabilityProfile {
  const append = (current: readonly string[], extra: readonly string[] | undefined) =>
    extra ? [...new Set([...current, ...extra.map((s) => s.trim()).filter(Boolean)])] : [...current];
  return {
    read: patch.read ? [...patch.read] : base.read,
    write: patch.write ? [...patch.write] : base.write,
    // 环境变量只增不减：PATH/HOME 这类进程必需项不能被仓库声明意外移除
    env: append(base.env, patch.env),
    domains: patch.domains ? patch.domains.map((d) => d.trim()).filter(Boolean) : base.domains,
    gui: typeof patch.gui === "boolean" ? patch.gui : base.gui,
    blocked: append(base.blocked, patch.blocked),
  };
}

/** 按 default → 仓库 → 任务类型 → 任务号合并；环境变量基线取 worker.envAllow */
export function resolveCapabilities(
  cfg: Pick<Config, "worker" | "capabilities">,
  repo: string,
  mode: TaskMode = "work",
  taskId?: string,
): CapabilityProfile {
  const caps = cfg.capabilities ?? {};
  let out = baseCapabilities(cfg.worker.envAllow ?? DEFAULT_ENV_ALLOW);
  for (const layer of [caps.default, caps.repos?.[repo], caps.modes?.[mode], caps.tasks?.[taskId ?? ""]]) {
    if (layer) out = mergeProfile(out, layer);
  }
  return out;
}

/**
 * 生成的 blocked 命令清单：域名未声明时拦网络命令，GUI 未开启时拦 GUI 命令，
 * 再并入用户显式追加的命令。guard 以命令名精确匹配。
 */
export function blockedCommands(profile: Pick<CapabilityProfile, "domains" | "gui" | "blocked">): string[] {
  const out = new Set(profile.blocked.map((s) => s.trim()).filter(Boolean));
  if (profile.domains.length === 0) for (const c of NETWORK_COMMANDS) out.add(c);
  if (!profile.gui) for (const c of GUI_COMMANDS) out.add(c);
  return [...out].sort();
}

/** 下发给扩展的清单：目录变为绝对路径，blocked 已生成 */
export function runtimeManifest(profile: CapabilityProfile, workdir: string): RuntimeManifest {
  const absolute = (dirs: readonly string[]) => dirs.map((d) => (isAbsolute(d) ? resolve(d) : resolve(workdir, d)));
  return {
    read: absolute(profile.read),
    write: absolute(profile.write),
    domains: [...profile.domains],
    gui: profile.gui,
    blocked: blockedCommands(profile),
  };
}

/** `~` 展开为当前用户 HOME；其它相对路径以 workdir 为根 */
export function absolutePath(p: string, workdir: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(workdir, p);
}

/** 路径是否落在任一目录内（含目录本身） */
export function insideDirs(p: string, dirs: readonly string[], workdir: string): boolean {
  const abs = absolutePath(p, workdir);
  for (const dir of dirs) {
    const root = absolutePath(dir, workdir);
    const rel = relative(root, abs);
    if (rel === "" || rel === ".") return true;
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) return true;
  }
  return false;
}

/** 按工具类型校验路径；返回中文原因或 null */
export function pathViolation(
  p: string,
  kind: "read" | "write",
  manifest: Pick<RuntimeManifest, "read" | "write">,
  workdir: string,
): string | null {
  if (!workdir) return `工作目录未知，无法校验路径：${p}`;
  if (kind === "write") {
    return insideDirs(p, manifest.write, workdir) ? null : `可写目录之外：${p}`;
  }
  const allowed = insideDirs(p, manifest.read, workdir) || insideDirs(p, manifest.write, workdir);
  return allowed ? null : `可读目录之外：${p}`;
}

/** 域名是否被放行：精确匹配或子域后缀 */
export function domainAllowed(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  return domains.some((d) => {
    const n = d.toLowerCase().replace(/^\./, "").replace(/\.$/, "");
    return h === n || h.endsWith(`.${n}`);
  });
}

const URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]+)/;
const SSH_TARGET_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost)(?::\S*)?$/;

/** 从参数里挑出可能是远程主机的值：URL、user@host:path、裸主机名 */
export function hostsIn(args: readonly string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    const url = URL_RE.exec(arg);
    if (url) {
      const authority = url[1]!;
      const hostport = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
      const host = hostport.startsWith("[") ? hostport.slice(1, hostport.indexOf("]")) : hostport.split(":")[0]!;
      if (host) out.push(host);
      continue;
    }
    const ssh = SSH_TARGET_RE.exec(arg);
    if (ssh) out.push(ssh[1]!);
  }
  return out;
}
