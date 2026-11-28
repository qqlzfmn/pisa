import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  DEFAULT_CONFIG,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_VERIFY_TIMEOUT_SEC,
  DEFAULT_WEB,
  type GithubRepoConfig,
  type RepoConfig,
  type WebConfig,
} from "./config";
import { isGitRepo } from "./git";
import { parseCron } from "./scheduler";

/** 补丁里的仓库条目；字段与 RepoConfig 一致，不含运行期派生字段 */
export type EditableRepo = RepoConfig;

/** 配置页展示的仓库：enabled 由 whitelist.repos 推出，gitRepo 是当前路径的校验结果 */
export interface RepoView extends EditableRepo {
  enabled: boolean;
  gitRepo: boolean;
}

export interface EditableWorker {
  adapter: string;
  command: string;
  concurrency: number;
  timeoutSec: number;
  verifyTimeoutSec: number;
  envAllow: string[];
  /** 只读展示：页面不编辑，保存时保持文件原值 */
  extraArgs: string[];
}

export interface EditableSchedule {
  id: string;
  cron: string;
  prompt: string;
  repo?: string;
  enabled: boolean;
}

export interface EditableDelivery {
  push: boolean;
  pr: boolean;
  commitName: string;
  commitEmail: string;
}

export interface EditableChannels {
  cli: boolean;
  telegram: { enabled: boolean; tokenEnv: string; proxy: string };
}

export interface EditableWebhook {
  enabled: boolean;
  port: number;
  tokenEnv: string;
  chatId: string;
  userId: string;
}

export interface EditableGithub {
  enabled: boolean;
  intervalSec: number;
  tokenEnv: string;
  review: { enabled: boolean };
  repos: GithubRepoConfig[];
}

export interface EditableScheduler {
  chatId: string;
  userId: string;
  misfire?: "skip" | "latest";
}

export interface EditableProactive {
  keywords: { enabled: boolean; words: string[]; cooldownSec: number; chatId: string; userId: string; prompt: string };
  probe: {
    enabled: boolean;
    command: string;
    intervalSec: number;
    cooldownSec: number;
    chatId: string;
    userId: string;
    repo: string;
    prompt: string;
  };
}

export interface EditableConfig {
  path: string;
  trigger: string;
  whitelist: { users: string[]; repos: string[] };
  repos: RepoView[];
  worker: EditableWorker;
  delivery: EditableDelivery;
  channels: EditableChannels;
  web: WebConfig;
  webhook: EditableWebhook;
  github: EditableGithub;
  scheduler: EditableScheduler;
  schedules: EditableSchedule[];
  proactive: EditableProactive;
  retentionDays: number;
  /** 第一个启用的仓库（不带别名时的默认落点）；没有启用仓库时为 null */
  activeRepo: { alias: string; path: string; baseBranch: string; gitRepo: boolean } | null;
  /** schedules 需要 scheduler 身份才生效 */
  schedulerConfigured: boolean;
}

/** 提交给 POST /api/config 的补丁；省略的段保持文件原值 */
export interface ConfigPatch {
  trigger?: string;
  whitelist?: { users: string[]; repos: string[] };
  repos?: EditableRepo[];
  worker?: Pick<EditableWorker, "adapter" | "command" | "concurrency" | "timeoutSec" | "verifyTimeoutSec" | "envAllow">;
  delivery?: EditableDelivery;
  channels?: EditableChannels;
  web?: WebConfig;
  webhook?: EditableWebhook;
  github?: EditableGithub;
  scheduler?: EditableScheduler;
  schedules?: EditableSchedule[];
  proactive?: EditableProactive;
  retentionDays?: number;
}

export type ConfigPatchSection = keyof ConfigPatch;

export const CONCURRENCY_MAX = 64;
export const TIMEOUT_SEC_MAX = 86400;
export const RETENTION_DAYS_MAX = 3650;
export const PORT_MAX = 65535;
/** GitHub 轮询太快会撞限流 */
export const GITHUB_INTERVAL_MIN = 10;
/** 探针循环的起点，与 Proactive 里的下限一致 */
export const PROBE_INTERVAL_MIN = 5;

export const NAME_RE = /^[A-Za-z0-9_-]+$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const PATCH_KEYS: readonly string[] = [
  "trigger",
  "whitelist",
  "repos",
  "worker",
  "delivery",
  "channels",
  "web",
  "webhook",
  "github",
  "scheduler",
  "schedules",
  "proactive",
  "retentionDays",
];

const DEFAULT_TELEGRAM: EditableChannels["telegram"] = { enabled: false, tokenEnv: "PISA_TELEGRAM_TOKEN", proxy: "" };
const DEFAULT_WEBHOOK: EditableWebhook = {
  enabled: false,
  port: 8799,
  tokenEnv: "PISA_WEBHOOK_TOKEN",
  chatId: "",
  userId: "",
};
const DEFAULT_GITHUB: EditableGithub = { enabled: false, intervalSec: 120, tokenEnv: "GH_TOKEN", review: { enabled: false }, repos: [] };
const DEFAULT_PROACTIVE: EditableProactive = {
  keywords: { enabled: false, words: [], cooldownSec: 600, chatId: "", userId: "", prompt: "" },
  probe: { enabled: false, command: "", intervalSec: 300, cooldownSec: 1800, chatId: "", userId: "", repo: "", prompt: "" },
};

export type Validation = { ok: true; patch: ConfigPatch } | { ok: false; errors: string[] };

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/** 备份文件名；保存时覆盖上一版 */
export function backupPath(path: string): string {
  return `${path}.bak`;
}

/**
 * 读原始 JSON；缺失返回空配置。
 * 文件存在但不是合法 JSON 时抛错：编辑界面不能用默认值盖掉一份看不懂的文件。
 */
export function readRawConfig(path: string): Json {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`配置文件不是合法 JSON：${path}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`配置文件顶层必须是 JSON 对象：${path}`);
  }
  return parsed as Json;
}

function toRepo(value: unknown): EditableRepo | null {
  const raw = asObject(value);
  const alias = asString(raw.alias);
  const p = asString(raw.path);
  if (!alias || !p) return null;
  const repo: EditableRepo = { alias, path: p };
  const remote = asString(raw.remote);
  if (remote) repo.remote = remote;
  const baseBranch = asString(raw.baseBranch);
  if (baseBranch) repo.baseBranch = baseBranch;
  return repo;
}

function toSchedule(value: unknown): EditableSchedule | null {
  const raw = asObject(value);
  const id = asString(raw.id);
  const cron = asString(raw.cron);
  const prompt = asString(raw.prompt);
  if (!id || !cron || !prompt) return null;
  const job: EditableSchedule = { id, cron, prompt, enabled: raw.enabled !== false };
  const repo = asString(raw.repo);
  if (repo) job.repo = repo;
  return job;
}

function toGithubRepo(value: unknown): GithubRepoConfig | null {
  const raw = asObject(value);
  const repo = asString(raw.repo);
  if (!repo) return null;
  return { repo, chatId: asString(raw.chatId) ?? "", userId: asString(raw.userId) ?? "" };
}

/** 供编辑：读文件里的原始值，缺省字段回落 DEFAULT_CONFIG */
export function editableConfig(path: string): EditableConfig {
  const raw = readRawConfig(path);
  const baseDir = dirname(resolve(path));
  const workerRaw = asObject(raw.worker);
  const workerDefaults = DEFAULT_CONFIG.worker;
  const envAllow = asStringArray(workerRaw.envAllow);
  const whitelist = asObject(raw.whitelist);

  const repos: EditableRepo[] = Array.isArray(raw.repos)
    ? raw.repos.map(toRepo).filter((repo): repo is EditableRepo => repo !== null)
    : [];
  const allowed = new Set(asStringArray(whitelist.repos) ?? []);
  const repoViews: RepoView[] = repos.map((repo) => ({
    ...repo,
    enabled: allowed.has(repo.alias),
    gitRepo: isGitRepo(isAbsolute(repo.path) ? repo.path : resolve(baseDir, repo.path)),
  }));
  const firstRepo = repoViews.find((repo) => repo.enabled) ?? null;

  const schedules: EditableSchedule[] = Array.isArray(raw.schedules)
    ? raw.schedules.map(toSchedule).filter((job): job is EditableSchedule => job !== null)
    : [];
  const schedulerRaw = asObject(raw.scheduler);
  const scheduler: EditableScheduler = {
    chatId: asString(schedulerRaw.chatId) ?? "",
    userId: asString(schedulerRaw.userId) ?? "",
    misfire: schedulerRaw.misfire === "latest" ? "latest" : "skip",
  };

  const deliveryRaw = asObject(raw.delivery);
  const channelsRaw = asObject(raw.channels);
  const telegramRaw = asObject(channelsRaw.telegram);
  const webRaw = asObject(raw.web);
  const webhookRaw = asObject(raw.webhook);
  const githubRaw = asObject(raw.github);
  const reviewRaw = asObject(githubRaw.review);
  const keywordsRaw = asObject(asObject(raw.proactive).keywords);
  const probeRaw = asObject(asObject(raw.proactive).probe);

  return {
    path,
    trigger: asString(raw.trigger) ?? DEFAULT_CONFIG.trigger,
    whitelist: {
      users: asStringArray(whitelist.users) ?? [],
      repos: [...allowed],
    },
    repos: repoViews,
    worker: {
      adapter: asString(workerRaw.adapter) ?? workerDefaults.adapter,
      command: asString(workerRaw.command) ?? workerDefaults.command,
      concurrency: asNumber(workerRaw.concurrency) ?? workerDefaults.concurrency,
      timeoutSec: asNumber(workerRaw.timeoutSec) ?? workerDefaults.timeoutSec,
      verifyTimeoutSec: asNumber(workerRaw.verifyTimeoutSec) ?? DEFAULT_VERIFY_TIMEOUT_SEC,
      envAllow: envAllow ?? [...(workerDefaults.envAllow ?? [])],
      extraArgs: asStringArray(workerRaw.extraArgs) ?? [...workerDefaults.extraArgs],
    },
    delivery: {
      push: asBoolean(deliveryRaw.push) ?? DEFAULT_CONFIG.delivery.push,
      pr: asBoolean(deliveryRaw.pr) ?? DEFAULT_CONFIG.delivery.pr,
      commitName: asString(deliveryRaw.commitName) ?? DEFAULT_CONFIG.delivery.commitName,
      commitEmail: asString(deliveryRaw.commitEmail) ?? DEFAULT_CONFIG.delivery.commitEmail,
    },
    channels: {
      cli: asBoolean(channelsRaw.cli) ?? DEFAULT_CONFIG.channels.cli ?? true,
      telegram: {
        enabled: asBoolean(telegramRaw.enabled) ?? DEFAULT_TELEGRAM.enabled,
        tokenEnv: asString(telegramRaw.tokenEnv) ?? DEFAULT_TELEGRAM.tokenEnv,
        proxy: asString(telegramRaw.proxy) ?? DEFAULT_TELEGRAM.proxy,
      },
    },
    web: {
      enabled: asBoolean(webRaw.enabled) ?? DEFAULT_WEB.enabled,
      port: asNumber(webRaw.port) ?? DEFAULT_WEB.port,
      tokenEnv: asString(webRaw.tokenEnv) ?? DEFAULT_WEB.tokenEnv,
      userId: asString(webRaw.userId) ?? DEFAULT_WEB.userId,
      chatId: asString(webRaw.chatId) ?? DEFAULT_WEB.chatId,
    },
    webhook: {
      enabled: asBoolean(webhookRaw.enabled) ?? DEFAULT_WEBHOOK.enabled,
      port: asNumber(webhookRaw.port) ?? DEFAULT_WEBHOOK.port,
      tokenEnv: asString(webhookRaw.tokenEnv) ?? DEFAULT_WEBHOOK.tokenEnv,
      chatId: asString(webhookRaw.chatId) ?? DEFAULT_WEBHOOK.chatId,
      userId: asString(webhookRaw.userId) ?? DEFAULT_WEBHOOK.userId,
    },
    github: {
      enabled: asBoolean(githubRaw.enabled) ?? DEFAULT_GITHUB.enabled,
      intervalSec: asNumber(githubRaw.intervalSec) ?? DEFAULT_GITHUB.intervalSec,
      tokenEnv: asString(githubRaw.tokenEnv) ?? DEFAULT_GITHUB.tokenEnv,
      review: { enabled: asBoolean(reviewRaw.enabled) ?? DEFAULT_GITHUB.review.enabled },
      repos: Array.isArray(githubRaw.repos)
        ? githubRaw.repos.map(toGithubRepo).filter((repo): repo is GithubRepoConfig => repo !== null)
        : [],
    },
    scheduler,
    schedules,
    proactive: {
      keywords: {
        enabled: asBoolean(keywordsRaw.enabled) ?? DEFAULT_PROACTIVE.keywords.enabled,
        words: asStringArray(keywordsRaw.words) ?? [...DEFAULT_PROACTIVE.keywords.words],
        cooldownSec: asNumber(keywordsRaw.cooldownSec) ?? DEFAULT_PROACTIVE.keywords.cooldownSec,
        chatId: asString(keywordsRaw.chatId) ?? DEFAULT_PROACTIVE.keywords.chatId,
        userId: asString(keywordsRaw.userId) ?? DEFAULT_PROACTIVE.keywords.userId,
        prompt: asString(keywordsRaw.prompt) ?? DEFAULT_PROACTIVE.keywords.prompt,
      },
      probe: {
        enabled: asBoolean(probeRaw.enabled) ?? DEFAULT_PROACTIVE.probe.enabled,
        command: asString(probeRaw.command) ?? DEFAULT_PROACTIVE.probe.command,
        intervalSec: asNumber(probeRaw.intervalSec) ?? DEFAULT_PROACTIVE.probe.intervalSec,
        cooldownSec: asNumber(probeRaw.cooldownSec) ?? DEFAULT_PROACTIVE.probe.cooldownSec,
        chatId: asString(probeRaw.chatId) ?? DEFAULT_PROACTIVE.probe.chatId,
        userId: asString(probeRaw.userId) ?? DEFAULT_PROACTIVE.probe.userId,
        repo: asString(probeRaw.repo) ?? DEFAULT_PROACTIVE.probe.repo,
        prompt: asString(probeRaw.prompt) ?? DEFAULT_PROACTIVE.probe.prompt,
      },
    },
    retentionDays: asNumber(raw.retentionDays) ?? DEFAULT_RETENTION_DAYS,
    activeRepo: firstRepo
      ? { alias: firstRepo.alias, path: firstRepo.path, baseBranch: firstRepo.baseBranch ?? "main", gitRepo: firstRepo.gitRepo }
      : null,
    schedulerConfigured: Boolean(scheduler.chatId && scheduler.userId),
  };
}

function rejectUnknown(raw: Json, allowed: readonly string[], label: string, errors: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} 不是可编辑字段`);
  }
}

/** 必填文本：trim 后不能为空 */
function requiredText(value: unknown, label: string, errors: string[], max = 200): string {
  const text = (asString(value) ?? "").trim();
  if (!text) {
    errors.push(`${label} 不能为空`);
    return "";
  }
  if (text.length > max) errors.push(`${label} 不能超过 ${max} 个字符`);
  return text;
}

/** 可选文本：缺省或空白都归一为空串 */
function optionalText(value: unknown, label: string, errors: string[], max = 200): string {
  const text = (asString(value) ?? "").trim();
  if (text.length > max) errors.push(`${label} 不能超过 ${max} 个字符`);
  return text;
}

function boolValue(value: unknown, label: string, errors: string[], fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const parsed = asBoolean(value);
  if (parsed === undefined) errors.push(`${label} 必须是布尔值`);
  return parsed ?? fallback;
}

function intValue(value: unknown, label: string, min: number, max: number, errors: string[], fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = asNumber(value);
  if (parsed === undefined || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    errors.push(`${label} 必须是 ${min}..${max} 的整数`);
    return fallback;
  }
  return parsed;
}

/** 环境变量名：页面只填名字，值永远从进程环境读取 */
function envName(value: unknown, label: string, errors: string[], fallback: string): string {
  const name = requiredText(value, label, errors, 128);
  if (name && !ENV_RE.test(name)) errors.push(`${label} 必须是环境变量名（字母、数字、下划线，且不以数字开头）：${name}`);
  return name || fallback;
}

function textList(value: unknown, label: string, errors: string[], pattern?: RegExp): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${label} 必须是字符串数组`);
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const text = (asString(item) ?? "").trim();
    if (!text) {
      errors.push(`${label}[${index}] 不能为空`);
      return;
    }
    if (pattern && !pattern.test(text)) errors.push(`${label}[${index}] 格式不对：${text}`);
    if (seen.has(text)) return;
    seen.add(text);
    out.push(text);
  });
  return out;
}

function validateTrigger(value: unknown, errors: string[]): string {
  const trigger = requiredText(value, "trigger", errors, 32);
  if (trigger && /\s/.test(trigger)) errors.push(`trigger 不能包含空白：${trigger}`);
  return trigger;
}

function validateRepos(input: unknown, baseDir: string, errors: string[]): EditableRepo[] {
  if (!Array.isArray(input)) {
    errors.push("repos 必须是数组");
    return [];
  }
  const out: EditableRepo[] = [];
  const seen = new Set<string>();
  input.forEach((item, index) => {
    const raw = asObject(item);
    const label = `repos[${index}]`;
    rejectUnknown(raw, ["alias", "path", "remote", "baseBranch"], label, errors);
    const alias = requiredText(raw.alias, `${label}.alias`, errors, 64);
    const path = requiredText(raw.path, `${label}.path`, errors, 4096);
    if (alias && !NAME_RE.test(alias)) errors.push(`${label}.alias 只能用字母、数字、下划线和短横线：${alias}`);
    else if (alias && seen.has(alias)) errors.push(`${label}.alias 重复：${alias}`);
    if (alias) seen.add(alias);
    if (path) {
      const abs = isAbsolute(path) ? path : resolve(baseDir, path);
      if (!existsSync(abs)) errors.push(`${label}.path 路径不存在：${path}`);
      else if (!isGitRepo(abs)) errors.push(`${label}.path 不是 git 仓库：${path}`);
    }
    const repo: EditableRepo = { alias, path };
    const remote = optionalText(raw.remote, `${label}.remote`, errors);
    if (remote) repo.remote = remote;
    const baseBranch = optionalText(raw.baseBranch, `${label}.baseBranch`, errors);
    if (baseBranch) repo.baseBranch = baseBranch;
    out.push(repo);
  });
  return out;
}

function validateWhitelist(
  input: unknown,
  repos: EditableRepo[],
  errors: string[],
): { users: string[]; repos: string[] } {
  const raw = asObject(input);
  rejectUnknown(raw, ["users", "repos"], "whitelist", errors);
  const users = textList(raw.users, "whitelist.users", errors);
  const aliases = new Set(repos.map((repo) => repo.alias));
  const allowed = textList(raw.repos, "whitelist.repos", errors).filter((alias) => {
    if (aliases.has(alias)) return true;
    errors.push(`whitelist.repos 里的仓库不在 repos 列表：${alias}`);
    return false;
  });
  if (repos.length > 0 && allowed.length === 0) {
    errors.push("whitelist.repos 至少要启用一个仓库，否则所有派活都会被拒绝");
  }
  return { users, repos: allowed };
}

function validateWorker(input: unknown, errors: string[]): NonNullable<ConfigPatch["worker"]> {
  const raw = asObject(input);
  rejectUnknown(raw, ["adapter", "command", "concurrency", "timeoutSec", "verifyTimeoutSec", "envAllow"], "worker", errors);
  const defaults = DEFAULT_CONFIG.worker;
  return {
    adapter: requiredText(raw.adapter, "worker.adapter", errors, 64),
    command: requiredText(raw.command, "worker.command", errors, 200),
    concurrency: intValue(raw.concurrency, "worker.concurrency", 1, CONCURRENCY_MAX, errors, defaults.concurrency),
    timeoutSec: intValue(raw.timeoutSec, "worker.timeoutSec", 1, TIMEOUT_SEC_MAX, errors, defaults.timeoutSec),
    verifyTimeoutSec: intValue(
      raw.verifyTimeoutSec,
      "worker.verifyTimeoutSec",
      1,
      TIMEOUT_SEC_MAX,
      errors,
      DEFAULT_VERIFY_TIMEOUT_SEC,
    ),
    envAllow: raw.envAllow === undefined ? [...(defaults.envAllow ?? [])] : textList(raw.envAllow, "worker.envAllow", errors, ENV_RE),
  };
}

function validateDelivery(input: unknown, errors: string[]): EditableDelivery {
  const raw = asObject(input);
  rejectUnknown(raw, ["push", "pr", "commitName", "commitEmail"], "delivery", errors);
  const defaults = DEFAULT_CONFIG.delivery;
  const commitEmail = requiredText(raw.commitEmail, "delivery.commitEmail", errors, 200);
  if (commitEmail && !commitEmail.includes("@")) errors.push(`delivery.commitEmail 不像邮箱：${commitEmail}`);
  return {
    push: boolValue(raw.push, "delivery.push", errors, defaults.push),
    pr: boolValue(raw.pr, "delivery.pr", errors, defaults.pr),
    commitName: requiredText(raw.commitName, "delivery.commitName", errors, 100),
    commitEmail,
  };
}

function validateChannels(input: unknown, errors: string[]): EditableChannels {
  const raw = asObject(input);
  rejectUnknown(raw, ["cli", "telegram"], "channels", errors);
  const telegramRaw = asObject(raw.telegram);
  rejectUnknown(telegramRaw, ["enabled", "tokenEnv", "proxy"], "channels.telegram", errors);
  return {
    cli: boolValue(raw.cli, "channels.cli", errors, DEFAULT_CONFIG.channels.cli ?? true),
    telegram: {
      enabled: boolValue(telegramRaw.enabled, "channels.telegram.enabled", errors, false),
      tokenEnv: envName(telegramRaw.tokenEnv, "channels.telegram.tokenEnv", errors, DEFAULT_TELEGRAM.tokenEnv),
      proxy: optionalText(telegramRaw.proxy, "channels.telegram.proxy", errors),
    },
  };
}

function validateWeb(input: unknown, errors: string[]): WebConfig {
  const raw = asObject(input);
  rejectUnknown(raw, ["enabled", "port", "tokenEnv", "userId", "chatId"], "web", errors);
  return {
    enabled: boolValue(raw.enabled, "web.enabled", errors, DEFAULT_WEB.enabled),
    port: intValue(raw.port, "web.port", 1, PORT_MAX, errors, DEFAULT_WEB.port),
    tokenEnv: envName(raw.tokenEnv, "web.tokenEnv", errors, DEFAULT_WEB.tokenEnv),
    userId: requiredText(raw.userId, "web.userId", errors, 128),
    chatId: requiredText(raw.chatId, "web.chatId", errors, 128),
  };
}

function validateWebhook(input: unknown, errors: string[]): EditableWebhook {
  const raw = asObject(input);
  rejectUnknown(raw, ["enabled", "port", "tokenEnv", "chatId", "userId"], "webhook", errors);
  return {
    enabled: boolValue(raw.enabled, "webhook.enabled", errors, false),
    port: intValue(raw.port, "webhook.port", 1, PORT_MAX, errors, DEFAULT_WEBHOOK.port),
    tokenEnv: envName(raw.tokenEnv, "webhook.tokenEnv", errors, DEFAULT_WEBHOOK.tokenEnv),
    chatId: requiredText(raw.chatId, "webhook.chatId", errors, 128),
    userId: requiredText(raw.userId, "webhook.userId", errors, 128),
  };
}

function validateGithub(input: unknown, errors: string[]): EditableGithub {
  const raw = asObject(input);
  rejectUnknown(raw, ["enabled", "intervalSec", "tokenEnv", "review", "repos"], "github", errors);
  const reviewRaw = asObject(raw.review);
  rejectUnknown(reviewRaw, ["enabled"], "github.review", errors);
  if (!Array.isArray(raw.repos)) errors.push("github.repos 必须是数组");
  const repos: GithubRepoConfig[] = [];
  if (Array.isArray(raw.repos)) {
    raw.repos.forEach((item, index) => {
      const entry = asObject(item);
      const label = `github.repos[${index}]`;
      rejectUnknown(entry, ["repo", "chatId", "userId"], label, errors);
      const repo = requiredText(entry.repo, `${label}.repo`, errors, 200);
      if (repo && !GITHUB_REPO_RE.test(repo)) errors.push(`${label}.repo 必须形如 owner/repo：${repo}`);
      repos.push({
        repo,
        chatId: requiredText(entry.chatId, `${label}.chatId`, errors, 128),
        userId: requiredText(entry.userId, `${label}.userId`, errors, 128),
      });
    });
  }
  return {
    enabled: boolValue(raw.enabled, "github.enabled", errors, false),
    intervalSec: intValue(raw.intervalSec, "github.intervalSec", GITHUB_INTERVAL_MIN, TIMEOUT_SEC_MAX, errors, DEFAULT_GITHUB.intervalSec),
    tokenEnv: envName(raw.tokenEnv, "github.tokenEnv", errors, DEFAULT_GITHUB.tokenEnv),
    review: { enabled: boolValue(reviewRaw.enabled, "github.review.enabled", errors, false) },
    repos,
  };
}

function validateScheduler(input: unknown, errors: string[]): EditableScheduler {
  const raw = asObject(input);
  rejectUnknown(raw, ["chatId", "userId", "misfire"], "scheduler", errors);
  const scheduler: EditableScheduler = {
    chatId: optionalText(raw.chatId, "scheduler.chatId", errors, 128),
    userId: optionalText(raw.userId, "scheduler.userId", errors, 128),
  };
  if (raw.misfire !== undefined) {
    if (raw.misfire === "skip" || raw.misfire === "latest") scheduler.misfire = raw.misfire;
    else errors.push("scheduler.misfire 只能是 skip 或 latest");
  }
  return scheduler;
}

function validateSchedules(input: unknown, repoNames: ReadonlySet<string>, errors: string[]): EditableSchedule[] {
  if (!Array.isArray(input)) {
    errors.push("schedules 必须是数组");
    return [];
  }
  const out: EditableSchedule[] = [];
  const seen = new Set<string>();
  input.forEach((item, index) => {
    const raw = asObject(item);
    const label = `schedules[${index}]`;
    rejectUnknown(raw, ["id", "cron", "prompt", "repo", "enabled"], label, errors);
    const id = requiredText(raw.id, `${label}.id`, errors, 64);
    if (id && !NAME_RE.test(id)) errors.push(`${label}.id 只能用字母、数字、下划线和短横线：${id}`);
    else if (id && seen.has(id)) errors.push(`${label}.id 重复：${id}`);
    if (id) seen.add(id);
    const cron = requiredText(raw.cron, `${label}.cron`, errors, 120);
    if (cron && !parseCron(cron)) errors.push(`${label}.cron 无法解析：${cron}`);
    const prompt = requiredText(raw.prompt, `${label}.prompt`, errors, 4000);
    const repo = optionalText(raw.repo, `${label}.repo`, errors, 64);
    if (repo && !repoNames.has(repo)) errors.push(`${label}.repo 不在仓库列表里：${repo}`);
    const job: EditableSchedule = { id, cron, prompt, enabled: boolValue(raw.enabled, `${label}.enabled`, errors, true) };
    if (repo) job.repo = repo;
    out.push(job);
  });
  return out;
}

function validateProactive(input: unknown, errors: string[]): EditableProactive {
  const raw = asObject(input);
  rejectUnknown(raw, ["keywords", "probe"], "proactive", errors);
  const keywordsRaw = asObject(raw.keywords);
  rejectUnknown(keywordsRaw, ["enabled", "words", "cooldownSec", "chatId", "userId", "prompt"], "proactive.keywords", errors);
  const probeRaw = asObject(raw.probe);
  rejectUnknown(
    probeRaw,
    ["enabled", "command", "intervalSec", "cooldownSec", "chatId", "userId", "repo", "prompt"],
    "proactive.probe",
    errors,
  );

  const keywordsEnabled = boolValue(keywordsRaw.enabled, "proactive.keywords.enabled", errors, false);
  const words = keywordsRaw.words === undefined ? [] : textList(keywordsRaw.words, "proactive.keywords.words", errors);
  if (keywordsEnabled && words.length === 0) errors.push("proactive.keywords.words 启用时至少要有一个关键词");

  const probeEnabled = boolValue(probeRaw.enabled, "proactive.probe.enabled", errors, false);
  const command = optionalText(probeRaw.command, "proactive.probe.command", errors, 4000);
  const probeChatId = optionalText(probeRaw.chatId, "proactive.probe.chatId", errors, 128);
  const probeUserId = optionalText(probeRaw.userId, "proactive.probe.userId", errors, 128);
  if (probeEnabled) {
    if (!command) errors.push("proactive.probe.command 启用时不能为空");
    if (!probeChatId) errors.push("proactive.probe.chatId 启用时不能为空");
    if (!probeUserId) errors.push("proactive.probe.userId 启用时不能为空");
  }

  return {
    keywords: {
      enabled: keywordsEnabled,
      words,
      cooldownSec: intValue(keywordsRaw.cooldownSec, "proactive.keywords.cooldownSec", 0, TIMEOUT_SEC_MAX, errors, DEFAULT_PROACTIVE.keywords.cooldownSec),
      chatId: optionalText(keywordsRaw.chatId, "proactive.keywords.chatId", errors, 128),
      userId: optionalText(keywordsRaw.userId, "proactive.keywords.userId", errors, 128),
      prompt: optionalText(keywordsRaw.prompt, "proactive.keywords.prompt", errors, 4000),
    },
    probe: {
      enabled: probeEnabled,
      command,
      intervalSec: intValue(probeRaw.intervalSec, "proactive.probe.intervalSec", PROBE_INTERVAL_MIN, TIMEOUT_SEC_MAX, errors, DEFAULT_PROACTIVE.probe.intervalSec),
      cooldownSec: intValue(probeRaw.cooldownSec, "proactive.probe.cooldownSec", 1, TIMEOUT_SEC_MAX, errors, DEFAULT_PROACTIVE.probe.cooldownSec),
      chatId: probeChatId,
      userId: probeUserId,
      repo: optionalText(probeRaw.repo, "proactive.probe.repo", errors, 64),
      prompt: optionalText(probeRaw.prompt, "proactive.probe.prompt", errors, 4000),
    },
  };
}

/**
 * 校验整份可编辑配置；错误面向使用者，逐条可读。
 * `baseDir` 用来解析仓库相对路径，与 loadConfig 一致（配置文件所在目录）。
 */
export function validateConfigPatch(input: unknown, options: { baseDir?: string } = {}): Validation {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: ["补丁必须是 JSON 对象"] };
  }
  const raw = input as Json;
  const errors: string[] = [];
  rejectUnknown(raw, PATCH_KEYS, "patch", errors);
  const baseDir = options.baseDir ?? process.cwd();
  const patch: ConfigPatch = {};

  const reposProvided = raw.repos !== undefined;
  const repos = reposProvided ? validateRepos(raw.repos, baseDir, errors) : undefined;
  if (repos) patch.repos = repos;

  if (raw.whitelist !== undefined) {
    if (!repos) errors.push("whitelist 需要和 repos 一起提交");
    else patch.whitelist = validateWhitelist(raw.whitelist, repos, errors);
  }

  if (raw.schedules !== undefined) {
    if (!repos) errors.push("schedules 需要和 repos 一起提交");
    patch.schedules = validateSchedules(raw.schedules, new Set((repos ?? []).map((repo) => repo.alias)), errors);
  }

  if (raw.scheduler !== undefined) patch.scheduler = validateScheduler(raw.scheduler, errors);
  if (patch.schedules && patch.schedules.length > 0) {
    const scheduler = patch.scheduler;
    if (!scheduler || !scheduler.chatId || !scheduler.userId) {
      errors.push("有定时任务时必须配置 scheduler.chatId 与 scheduler.userId");
    }
  }

  if (raw.trigger !== undefined) patch.trigger = validateTrigger(raw.trigger, errors);
  if (raw.worker !== undefined) patch.worker = validateWorker(raw.worker, errors);
  if (raw.delivery !== undefined) patch.delivery = validateDelivery(raw.delivery, errors);
  if (raw.channels !== undefined) patch.channels = validateChannels(raw.channels, errors);
  if (raw.web !== undefined) patch.web = validateWeb(raw.web, errors);
  if (raw.webhook !== undefined) patch.webhook = validateWebhook(raw.webhook, errors);
  if (raw.github !== undefined) patch.github = validateGithub(raw.github, errors);
  if (raw.proactive !== undefined) patch.proactive = validateProactive(raw.proactive, errors);
  if (raw.retentionDays !== undefined) {
    patch.retentionDays = intValue(raw.retentionDays, "retentionDays", 0, RETENTION_DAYS_MAX, errors, DEFAULT_RETENTION_DAYS);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, patch };
}

/**
 * 把补丁合并进原文件并原子写入；只覆盖补丁里出现的段。
 * 原文件先复制成 `<path>.bak`，写入失败时原文件与备份都不动。
 */
export function saveConfigPatch(path: string, patch: ConfigPatch): void {
  const raw = readRawConfig(path);

  if (patch.trigger !== undefined) raw.trigger = patch.trigger;

  if (patch.repos !== undefined) raw.repos = patch.repos;
  if (patch.whitelist !== undefined) {
    raw.whitelist = { ...asObject(raw.whitelist), users: patch.whitelist.users, repos: patch.whitelist.repos };
  } else if (patch.repos !== undefined) {
    // 旧补丁没有 whitelist：原先非空的名单跟着新别名走，空名单保持空（不顺手放行）
    const whitelist = asObject(raw.whitelist);
    const previous = asStringArray(whitelist.repos) ?? [];
    if (previous.length > 0) {
      raw.whitelist = { ...whitelist, repos: patch.repos.map((repo) => repo.alias) };
    }
  }

  if (patch.worker !== undefined) raw.worker = { ...asObject(raw.worker), ...patch.worker };
  if (patch.delivery !== undefined) raw.delivery = { ...asObject(raw.delivery), ...patch.delivery };

  if (patch.channels !== undefined) {
    const channels = asObject(raw.channels);
    raw.channels = {
      ...channels,
      cli: patch.channels.cli,
      telegram: { ...asObject(channels.telegram), ...patch.channels.telegram },
    };
  }
  if (patch.web !== undefined) raw.web = { ...asObject(raw.web), ...patch.web };
  if (patch.webhook !== undefined) raw.webhook = { ...asObject(raw.webhook), ...patch.webhook };

  if (patch.github !== undefined) {
    const github = asObject(raw.github);
    raw.github = {
      ...github,
      enabled: patch.github.enabled,
      intervalSec: patch.github.intervalSec,
      tokenEnv: patch.github.tokenEnv,
      review: { ...asObject(github.review), ...patch.github.review },
      repos: patch.github.repos,
    };
  }
  if (patch.scheduler !== undefined) raw.scheduler = { ...asObject(raw.scheduler), ...patch.scheduler };
  if (patch.schedules !== undefined) raw.schedules = patch.schedules;

  if (patch.proactive !== undefined) {
    const proactive = asObject(raw.proactive);
    raw.proactive = {
      ...proactive,
      keywords: { ...asObject(proactive.keywords), ...patch.proactive.keywords },
      probe: { ...asObject(proactive.probe), ...patch.proactive.probe },
    };
  }
  if (patch.retentionDays !== undefined) raw.retentionDays = patch.retentionDays;

  const body = `${JSON.stringify(raw, null, 2)}\n`;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body);
  try {
    if (existsSync(path)) copyFileSync(path, backupPath(path));
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件可能已经在 rename 中消失；原始错误更重要
    }
    throw err;
  }
}
