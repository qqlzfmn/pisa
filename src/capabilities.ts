import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { DEFAULT_ENV_ALLOW, type CapabilityProfile, type Config } from "./config";

/**
 * 运行能力清单：任务开始执行时由配置解析成一份具体清单，
 * 同一份清单同时用于构造子进程环境、guard 判定、提示词与任务记录（SSOT）。
 * 解析结果是纯数据，可 JSON 序列化后交给扩展进程内运行。
 */

/** 一个任务实际可用的能力；目录都是绝对路径，工作副本与临时目录不在这些额外目录里 */
export interface Capabilities {
  /** 工作副本之外额外可读的目录 */
  readDirs: string[];
  /** 工作副本之外额外可写的目录（含平台临时目录） */
  writeDirs: string[];
  /** 子进程可继承的环境变量（已含基础项与配置放行项） */
  envAllow: string[];
  /** 命令里允许出现的域名；`*` 表示不限制，空数组表示全部拒绝 */
  domains: string[];
  /** 是否允许 GUI/浏览器类工具 */
  gui: boolean;
  /** 在基础 denylist 之上额外禁止的命令名 */
  blockedCommands: string[];
}

/** 一次越界调用；由 guard 写进进度文件，Worker 收集后由 Router 落到任务记录 */
export interface CapabilityViolation {
  ts: number;
  tool: string;
  detail: string;
  reason: string;
}

type WorkerCapabilityConfig = Pick<Config["worker"], "envAllow" | "capabilities">;

function union(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list ?? []) {
      const value = item.trim();
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

/** `~`、`$HOME`、`${HOME}` 写成绝对路径：readDirs 里的凭据目录逃生门才写得出来 */
function expandHome(dir: string): string {
  const home = homedir();
  for (const prefix of ["~", "$HOME", "${HOME}"]) {
    if (dir === prefix) return home;
    if (dir.startsWith(`${prefix}/`)) return resolve(home, dir.slice(prefix.length + 1));
  }
  return dir;
}

/** 相对目录以任务工作副本为基准；绝对目录原样使用 */
function resolveDirs(dirs: readonly string[] | undefined, workdir: string): string[] {
  const root = resolve(workdir);
  return union(
    (dirs ?? []).map((dir) => {
      const expanded = expandHome(dir.trim());
      return isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
    }),
  );
}

function profileOf(worker: WorkerCapabilityConfig, repo?: string): Required<CapabilityProfile> {
  const caps = worker.capabilities;
  const base = caps?.default ?? {};
  const own = (repo ? caps?.repos?.[repo] : undefined) ?? {};
  return {
    readDirs: union(base.readDirs, own.readDirs),
    writeDirs: union(base.writeDirs, own.writeDirs),
    envAllow: union(base.envAllow, own.envAllow),
    domains: union(base.domains, own.domains),
    gui: own.gui ?? base.gui ?? false,
    blockedCommands: union(base.blockedCommands, own.blockedCommands),
  };
}

/**
 * 解析任务的完整能力清单：default 与仓库配置取并集，目录转绝对路径。
 * 平台临时目录始终可写（编译、测试都要用），其余一律默认拒绝。
 */
export function resolveCapabilities(worker: WorkerCapabilityConfig, workdir: string, repo?: string): Capabilities {
  const profile = profileOf(worker, repo);
  const temp = resolve(tmpdir());
  const writeDirs = union([temp], resolveDirs(profile.writeDirs, workdir));
  return {
    readDirs: union(resolveDirs(profile.readDirs, workdir), writeDirs),
    writeDirs,
    envAllow: union(worker.envAllow ?? DEFAULT_ENV_ALLOW, profile.envAllow),
    domains: profile.domains.includes("*") ? ["*"] : profile.domains,
    gui: profile.gui,
    blockedCommands: profile.blockedCommands,
  };
}

/** 交给 guard 与提示词的环境变量：清单只有一份 JSON，子进程里不重复声明 */
export function capabilityEnv(caps: Capabilities): Record<string, string> {
  return { PISA_CAPABILITIES: JSON.stringify(caps) };
}

const join = (items: readonly string[]): string => (items.length ? items.join("、") : "无");

/** 提示词里的「运行能力」段落：只陈述会被强制的边界 */
export function formatCapabilityBrief(caps: Capabilities): string {
  const temp = resolve(tmpdir());
  const extra = (dirs: readonly string[]) => dirs.filter((dir) => dir !== temp);
  const domains = caps.domains.includes("*") ? "不限制" : caps.domains.length ? join(caps.domains) : "全部拒绝";
  const readExtra = extra(caps.readDirs);
  const writeExtra = extra(caps.writeDirs);
  return [
    `- 可读：工作副本、临时目录${readExtra.length ? `、${join(readExtra)}` : ""}`,
    `- 可写：工作副本、临时目录${writeExtra.length ? `、${join(writeExtra)}` : ""}`,
    `- 环境变量：${join(caps.envAllow)}`,
    `- 可访问域名：${domains}`,
    `- GUI：${caps.gui ? "允许" : "禁止"}`,
    `- 额外禁止命令：${join(caps.blockedCommands)}`,
  ].join("\n");
}

function describeDirs(dirs: readonly string[] | undefined): string {
  return dirs && dirs.length ? dirs.join("、") : "无";
}

function describeDomains(domains: readonly string[] | undefined): string {
  if (!domains || domains.length === 0) return "全部拒绝";
  return domains.includes("*") ? "不限制" : domains.join("、");
}

function describeProfile(worker: WorkerCapabilityConfig, profile: CapabilityProfile, suffix: string): string {
  const env = union(worker.envAllow ?? DEFAULT_ENV_ALLOW, profile.envAllow);
  return [
    `[pisa] 运行能力 · ${suffix}`,
    `环境=${join(env)}`,
    `额外可读=${describeDirs(profile.readDirs)}（临时目录始终可读）`,
    `额外可写=${describeDirs(profile.writeDirs)}（临时目录始终可写）`,
    `域名=${describeDomains(profile.domains)}`,
    `GUI=${profile.gui ? "开" : "关"}`,
    `额外禁止=${describeDirs(profile.blockedCommands)}`,
  ].join(" · ");
}

/** 启动日志：默认清单给一行，每个配置过的仓库再给一行（继承默认的标明） */
export function describeCapabilities(cfg: Pick<Config, "worker" | "repos">): string[] {
  const lines = [describeProfile(cfg.worker, profileOf(cfg.worker), "默认")];
  const aliases = cfg.repos.map((repo) => repo.alias);
  for (const alias of aliases) {
    const own = cfg.worker.capabilities?.repos?.[alias];
    lines.push(describeProfile(cfg.worker, profileOf(cfg.worker, alias), `仓库 ${alias}${own ? "" : "（继承默认）"}`));
  }
  return lines;
}
