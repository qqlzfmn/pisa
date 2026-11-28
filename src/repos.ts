import { dirname, isAbsolute, resolve } from "node:path";
import {
  backupPath,
  editableConfig,
  saveConfigPatch,
  validateConfigPatch,
  type EditableRepo,
  type EditableSchedule,
  type RepoView,
} from "./config-edit";
import { sh } from "./git";

/** 页面用的仓库视图：与配置中心同源，另带 gitRepo 校验结果 */
export interface RepoSummary {
  path: string;
  repos: RepoView[];
  activeRepo: { alias: string; path: string; baseBranch: string; gitRepo: boolean } | null;
}

export interface RepoOperation {
  ok: boolean;
  errors: string[];
  repo?: RepoView;
  alias?: string;
  removedSchedules?: string[];
  backup?: string;
}

export function listRepos(configFile: string): RepoSummary {
  const view = editableConfig(configFile);
  return { path: view.path, repos: view.repos, activeRepo: view.activeRepo };
}

/** 仓库条目只取配置字段，去掉页面派生字段 */
function bare(repo: RepoView | EditableRepo): EditableRepo {
  const out: EditableRepo = { alias: repo.alias.trim(), path: repo.path.trim() };
  const remote = repo.remote?.trim();
  if (remote) out.remote = remote;
  const baseBranch = repo.baseBranch?.trim();
  if (baseBranch) out.baseBranch = baseBranch;
  return out;
}

/** remote 必须是这个仓库能解析的地址；填了就先 ls-remote，避免第一次派活才发现 */
function remoteError(repoPath: string, remote: string, baseDir: string): string | null {
  const abs = isAbsolute(repoPath) ? repoPath : resolve(baseDir, repoPath);
  const res = sh(["git", "-C", abs, "ls-remote", "--quiet", remote], undefined, { timeoutMs: 10_000 });
  if (res.timedOut) return `remote 校验超时：${remote}`;
  if (res.code !== 0) return `remote 不可达：${remote}（${(res.err || res.out || `退出码 ${res.code}`).slice(0, 300)}）`;
  return null;
}

/** 加仓库：别名唯一、路径是 git 仓库、remote 填了必须可达；只改配置 */
export function addRepo(
  configFile: string,
  input: { alias?: unknown; path?: unknown; baseBranch?: unknown; remote?: unknown },
): RepoOperation {
  const view = editableConfig(configFile);
  const alias = typeof input.alias === "string" ? input.alias.trim() : "";
  const path = typeof input.path === "string" ? input.path.trim() : "";
  const remote = typeof input.remote === "string" ? input.remote.trim() : "";
  const baseBranch = typeof input.baseBranch === "string" ? input.baseBranch.trim() : "";
  if (!alias) return { ok: false, errors: ["仓库别名不能为空"] };
  if (!path) return { ok: false, errors: ["仓库路径不能为空"] };
  if (view.repos.some((repo) => repo.alias === alias)) {
    return { ok: false, errors: [`仓库别名已存在：${alias}`] };
  }

  const repo: EditableRepo = { alias, path };
  if (remote) repo.remote = remote;
  if (baseBranch) repo.baseBranch = baseBranch;
  const repos = [...view.repos.map(bare), repo];
  const allowed = new Set(view.whitelist.repos);
  allowed.add(alias);
  const baseDir = dirname(resolve(configFile));
  const checked = validateConfigPatch(
    { repos, whitelist: { users: view.whitelist.users, repos: [...allowed] } },
    { baseDir },
  );
  if (!checked.ok) return { ok: false, errors: checked.errors };

  const reach = remote ? remoteError(path, remote, baseDir) : null;
  if (reach) return { ok: false, errors: [reach] };

  saveConfigPatch(configFile, checked.patch);
  const after = editableConfig(configFile);
  return {
    ok: true,
    errors: [],
    repo: after.repos.find((item) => item.alias === alias),
    backup: backupPath(configFile),
  };
}

/**
 * 移除仓库：只从 repos 与 whitelist.repos 删掉这项，磁盘文件、工作副本、分支都不动。
 * 引用它的定时任务一并停用（否则会定时投递一个不存在的仓库），别的配置保持原样。
 */
export function removeRepo(configFile: string, alias: string): RepoOperation {
  const view = editableConfig(configFile);
  const target = view.repos.find((repo) => repo.alias === alias);
  if (!target) return { ok: false, errors: [`仓库不存在：${alias}`] };

  const repos = view.repos.filter((repo) => repo.alias !== alias).map(bare);
  const whitelist = { users: view.whitelist.users, repos: view.whitelist.repos.filter((name) => name !== alias) };
  const removedSchedules: string[] = [];
  const schedules: EditableSchedule[] = [];
  for (const job of view.schedules) {
    if (job.repo === alias) removedSchedules.push(job.id);
    else schedules.push(job);
  }
  const patch: Record<string, unknown> = { repos, whitelist };
  if (removedSchedules.length > 0) {
    // schedules 必须和 repos 一起提交；scheduler 已有值就带上，避免误报「缺少 scheduler」
    patch.schedules = schedules;
    if (view.scheduler.chatId || view.scheduler.userId) patch.scheduler = view.scheduler;
  }
  const checked = validateConfigPatch(patch, { baseDir: dirname(resolve(configFile)) });
  if (!checked.ok) return { ok: false, errors: checked.errors };
  saveConfigPatch(configFile, checked.patch);
  return { ok: true, errors: [], alias, removedSchedules, backup: backupPath(configFile) };
}
