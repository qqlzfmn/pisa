import { isAbsolute, resolve } from "node:path";
import { DEFAULT_CONFIG } from "./config";
import { isGitRepo } from "./git";
import { parseCron } from "./scheduler";
import {
  CONCURRENCY_MAX,
  ENV_NAME_RE,
  GITHUB_REPO_RE,
  NAME_RE,
  PORT_MAX,
  PORT_MIN,
  RETENTION_DAYS_MAX,
  TIMEOUT_SEC_MAX,
  asNumber,
  asObject,
  asString,
  type ChannelsPatch,
  type ConfigPatch,
  type DeliveryPatch,
  type EditableRepo,
  type EditableSchedule,
  type GithubPatch,
  type GithubRepoPatch,
  type Json,
  type ProactivePatch,
  type SchedulerPatch,
  type Validation,
  type WebPatch,
  type WebhookPatch,
  type WorkerPatch,
} from "./config-edit";

export interface ValidationOptions {
  /** 相对仓库路径的基准；Web 保存时传配置文件所在目录 */
  baseDir?: string;
  /** 路径探测；测试可注入，默认真正执行 git rev-parse */
  repoProbe?: (path: string) => boolean;
}

const has = (raw: Json, key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);

function text(value: unknown): string {
  return (asString(value) ?? "").trim();
}

function readBool(raw: Json, key: string, label: string, errors: string[], fallback: boolean): boolean {
  if (!has(raw, key)) return fallback;
  if (typeof raw[key] !== "boolean") {
    errors.push(`${label} 必须是布尔值`);
    return fallback;
  }
  return raw[key] as boolean;
}

function readText(raw: Json, key: string, label: string, errors: string[], required: boolean): string {
  const value = text(raw[key]);
  if (required && !value) errors.push(`${label} 不能为空`);
  return value;
}

function readEnvName(raw: Json, key: string, label: string, errors: string[], required = true): string {
  const value = readText(raw, key, label, errors, required);
  if (value && !ENV_NAME_RE.test(value)) errors.push(`${label} 必须是环境变量名：${value}`);
  return value;
}

function readPort(raw: Json, key: string, label: string, errors: string[], fallback: number): number {
  const value = asNumber(raw[key]);
  if (value === undefined || !Number.isInteger(value) || value < PORT_MIN || value > PORT_MAX) {
    errors.push(`${label} 必须是 ${PORT_MIN}..${PORT_MAX} 的整数`);
    return fallback;
  }
  return value;
}

function readInt(
  raw: Json,
  key: string,
  label: string,
  min: number,
  max: number,
  errors: string[],
  fallback: number,
): number {
  const value = asNumber(raw[key]);
  if (value === undefined || !Number.isInteger(value) || value < min || value > max) {
    errors.push(`${label} 必须是 ${min}..${max} 的整数`);
    return fallback;
  }
  return value;
}

function readStringList(value: unknown, label: string, errors: string[]): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${label} 必须是字符串数组`);
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const entry = typeof item === "string" ? item.trim() : "";
    if (!entry) {
      errors.push(`${label}[${index}] 不能为空`);
      return;
    }
    if (seen.has(entry)) {
      errors.push(`${label}[${index}] 重复：${entry}`);
      return;
    }
    seen.add(entry);
    out.push(entry);
  });
  return out;
}

function validateRepos(input: unknown, errors: string[], opts: ValidationOptions): EditableRepo[] {
  if (!Array.isArray(input)) {
    errors.push("repos 必须是数组");
    return [];
  }
  const baseDir = opts.baseDir ?? process.cwd();
  const probe = opts.repoProbe ?? isGitRepo;
  const out: EditableRepo[] = [];
  const seen = new Set<string>();
  input.forEach((item, index) => {
    const raw = asObject(item);
    const alias = text(raw.alias);
    const path = text(raw.path);
    const label = `repos[${index}]`;
    if (!alias) errors.push(`${label}.alias 不能为空`);
    else if (!NAME_RE.test(alias)) errors.push(`${label}.alias 只能用字母、数字、下划线和短横线：${alias}`);
    else if (seen.has(alias)) errors.push(`${label}.alias 重复：${alias}`);
    if (!path) errors.push(`${label}.path 不能为空`);
    if (has(raw, "enabled") && typeof raw.enabled !== "boolean") errors.push(`${label}.enabled 必须是布尔值`);
    const enabled = raw.enabled !== false;
    if (path && enabled) {
      const probePath = isAbsolute(path) ? path : resolve(baseDir, path);
      if (!probe(probePath)) errors.push(`${label}.path 不是 git 仓库：${path}`);
    }
    const remote = text(raw.remote);
    if (remote && /\s/.test(remote)) errors.push(`${label}.remote 不能含空白：${remote}`);
    const baseBranch = text(raw.baseBranch);
    if (baseBranch && /\s/.test(baseBranch)) errors.push(`${label}.baseBranch 不能含空白：${baseBranch}`);
    if (!alias || seen.has(alias)) return;
    seen.add(alias);
    const repo: EditableRepo = { alias, path, enabled };
    if (remote) repo.remote = remote;
    if (baseBranch) repo.baseBranch = baseBranch;
    out.push(repo);
  });
  return out;
}

function validateWorker(input: unknown, errors: string[]): WorkerPatch {
  const raw = asObject(input);
  const adapter = readText(raw, "adapter", "worker.adapter", errors, true);
  const command = readText(raw, "command", "worker.command", errors, true);
  const concurrency = readInt(raw, "concurrency", "worker.concurrency", 1, CONCURRENCY_MAX, errors, DEFAULT_CONFIG.worker.concurrency);
  const timeoutSec = readInt(raw, "timeoutSec", "worker.timeoutSec", 1, TIMEOUT_SEC_MAX, errors, DEFAULT_CONFIG.worker.timeoutSec);
  const patch: WorkerPatch = { adapter, command, concurrency, timeoutSec };
  if (has(raw, "verifyTimeoutSec")) {
    patch.verifyTimeoutSec = readInt(
      raw,
      "verifyTimeoutSec",
      "worker.verifyTimeoutSec",
      1,
      TIMEOUT_SEC_MAX,
      errors,
      DEFAULT_CONFIG.worker.verifyTimeoutSec ?? 600,
    );
  }
  if (has(raw, "envAllow")) {
    patch.envAllow = validateEnvAllow(raw.envAllow, errors);
    if (!patch.envAllow.includes("PATH")) errors.push("worker.envAllow 必须包含 PATH，否则 worker 找不到可执行文件");
  }
  return patch;
}

function validateEnvAllow(input: unknown, errors: string[]): string[] {
  if (!Array.isArray(input)) {
    errors.push("worker.envAllow 必须是字符串数组");
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  input.forEach((item, index) => {
    const name = text(item);
    if (!name) errors.push(`worker.envAllow[${index}] 不能为空`);
    else if (!ENV_NAME_RE.test(name)) errors.push(`worker.envAllow[${index}] 不是环境变量名：${name}`);
    else if (seen.has(name)) errors.push(`worker.envAllow[${index}] 重复：${name}`);
    else {
      seen.add(name);
      out.push(name);
    }
  });
  return out;
}

function validateSchedules(
  input: unknown,
  aliases: ReadonlySet<string>,
  activeAliases: ReadonlySet<string>,
  errors: string[],
): EditableSchedule[] {
  if (!Array.isArray(input)) {
    errors.push("schedules 必须是数组");
    return [];
  }
  const out: EditableSchedule[] = [];
  const seen = new Set<string>();
  input.forEach((item, index) => {
    const raw = asObject(item);
    const id = text(raw.id);
    const cron = text(raw.cron);
    const prompt = text(raw.prompt);
    const label = `schedules[${index}]`;
    if (!id) errors.push(`${label}.id 不能为空`);
    else if (!NAME_RE.test(id)) errors.push(`${label}.id 只能用字母、数字、下划线和短横线：${id}`);
    else if (seen.has(id)) errors.push(`${label}.id 重复：${id}`);
    if (seen.has(id)) return;
    if (!cron) errors.push(`${label}.cron 不能为空`);
    else if (!parseCron(cron)) errors.push(`${label}.cron 无法解析：${cron}`);
    if (!prompt) errors.push(`${label}.prompt 不能为空`);
    const repo = text(raw.repo);
    if (repo && !aliases.has(repo)) errors.push(`${label}.repo 不在仓库列表里：${repo}`);
    else if (repo && !activeAliases.has(repo)) errors.push(`${label}.repo 已停用：${repo}`);
    seen.add(id);
    const job: EditableSchedule = { id, cron, prompt, enabled: raw.enabled !== false };
    if (repo) job.repo = repo;
    out.push(job);
  });
  return out;
}

function validateWhitelist(input: unknown, aliases: ReadonlySet<string>, errors: string[]): { users: string[]; repos: string[] } {
  const raw = asObject(input);
  const users = readStringList(raw.users, "whitelist.users", errors);
  const repos = readStringList(raw.repos, "whitelist.repos", errors);
  for (const alias of repos) {
    if (!NAME_RE.test(alias)) errors.push(`whitelist.repos 含非法别名：${alias}`);
    else if (!aliases.has(alias)) errors.push(`whitelist.repos 引用了不存在的仓库：${alias}`);
  }
  return { users, repos };
}

function validateDelivery(input: unknown, errors: string[]): DeliveryPatch {
  const raw = asObject(input);
  const commitName = readText(raw, "commitName", "delivery.commitName", errors, true);
  if (/\n/.test(commitName)) errors.push("delivery.commitName 不能换行");
  const commitEmail = readText(raw, "commitEmail", "delivery.commitEmail", errors, true);
  if (commitEmail && !/^[^\s@]+@[^\s@]+$/.test(commitEmail)) errors.push(`delivery.commitEmail 不是邮箱：${commitEmail}`);
  return {
    push: readBool(raw, "push", "delivery.push", errors, false),
    pr: readBool(raw, "pr", "delivery.pr", errors, false),
    commitName,
    commitEmail,
  };
}

function validateChannels(input: unknown, errors: string[]): ChannelsPatch {
  const raw = asObject(input);
  const telegram = asObject(raw.telegram);
  const proxy = text(telegram.proxy);
  return {
    cli: readBool(raw, "cli", "channels.cli", errors, DEFAULT_CONFIG.channels.cli === true),
    telegram: {
      enabled: readBool(telegram, "enabled", "channels.telegram.enabled", errors, false),
      tokenEnv: readEnvName(
        telegram,
        "tokenEnv",
        "channels.telegram.tokenEnv",
        errors,
        false,
      ) || (DEFAULT_CONFIG.channels.telegram?.tokenEnv ?? ""),
      proxy,
    },
  };
}

function validateWeb(input: unknown, errors: string[]): WebPatch {
  const raw = asObject(input);
  const enabled = readBool(raw, "enabled", "web.enabled", errors, false);
  const chatId = readText(raw, "chatId", "web.chatId", errors, enabled);
  return {
    enabled,
    port: readPort(raw, "port", "web.port", errors, 8787),
    tokenEnv: readEnvName(raw, "tokenEnv", "web.tokenEnv", errors, true),
    userId: readText(raw, "userId", "web.userId", errors, enabled),
    chatId,
  };
}

function validateWebhook(input: unknown, errors: string[]): WebhookPatch {
  const raw = asObject(input);
  const enabled = readBool(raw, "enabled", "webhook.enabled", errors, false);
  return {
    enabled,
    port: readPort(raw, "port", "webhook.port", errors, 8799),
    tokenEnv: readEnvName(raw, "tokenEnv", "webhook.tokenEnv", errors, true),
    chatId: readText(raw, "chatId", "webhook.chatId", errors, enabled),
    userId: readText(raw, "userId", "webhook.userId", errors, enabled),
  };
}

function validateGithub(input: unknown, errors: string[]): GithubPatch {
  const raw = asObject(input);
  const enabled = readBool(raw, "enabled", "github.enabled", errors, false);
  const repos: GithubRepoPatch[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw.repos)) errors.push("github.repos 必须是数组");
  else {
    raw.repos.forEach((item, index) => {
      const row = asObject(item);
      const repo = text(row.repo);
      const label = `github.repos[${index}]`;
      if (!repo) errors.push(`${label}.repo 不能为空`);
      else if (!GITHUB_REPO_RE.test(repo)) errors.push(`${label}.repo 必须是 owner/name：${repo}`);
      else if (seen.has(repo)) errors.push(`${label}.repo 重复：${repo}`);
      const chatId = text(row.chatId);
      const userId = text(row.userId);
      if (!chatId) errors.push(`${label}.chatId 不能为空`);
      if (!userId) errors.push(`${label}.userId 不能为空`);
      if (!repo || seen.has(repo)) return;
      seen.add(repo);
      repos.push({ repo, chatId, userId });
    });
  }
  if (enabled && repos.length === 0) errors.push("github.enabled 为 true 时至少配置一个仓库");
  return {
    enabled,
    intervalSec: readInt(raw, "intervalSec", "github.intervalSec", 10, TIMEOUT_SEC_MAX, errors, 120),
    tokenEnv: readEnvName(raw, "tokenEnv", "github.tokenEnv", errors, true),
    // 页面投影是扁平 reviewEnabled；兼容手工提交的嵌套 review.enabled
    reviewEnabled: readBool(raw, "reviewEnabled", "github.reviewEnabled", errors, asObject(raw.review).enabled === true),
    repos,
  };
}

function validateScheduler(input: unknown, errors: string[]): SchedulerPatch {
  const raw = asObject(input);
  return {
    chatId: readText(raw, "chatId", "scheduler.chatId", errors, false),
    userId: readText(raw, "userId", "scheduler.userId", errors, false),
  };
}

function validateProactive(
  input: unknown,
  aliases: ReadonlySet<string>,
  activeAliases: ReadonlySet<string>,
  errors: string[],
): ProactivePatch {
  const raw = asObject(input);
  const keywordsRaw = asObject(raw.keywords);
  const probeRaw = asObject(raw.probe);

  const words = readStringList(keywordsRaw.words, "proactive.keywords.words", errors);
  const keywordsEnabled = readBool(keywordsRaw, "enabled", "proactive.keywords.enabled", errors, false);
  if (keywordsEnabled && words.length === 0) errors.push("proactive.keywords.words 不能为空（enabled 为 true）");

  const probeEnabled = readBool(probeRaw, "enabled", "proactive.probe.enabled", errors, false);
  const command = readText(probeRaw, "command", "proactive.probe.command", errors, probeEnabled);
  const repo = text(probeRaw.repo);
  if (repo && !aliases.has(repo)) errors.push(`proactive.probe.repo 不在仓库列表里：${repo}`);
  else if (repo && !activeAliases.has(repo)) errors.push(`proactive.probe.repo 已停用：${repo}`);

  return {
    keywords: {
      enabled: keywordsEnabled,
      words,
      cooldownSec: readInt(keywordsRaw, "cooldownSec", "proactive.keywords.cooldownSec", 0, 604_800, errors, 600),
      chatId: text(keywordsRaw.chatId),
      userId: text(keywordsRaw.userId),
      prompt: text(keywordsRaw.prompt),
    },
    probe: {
      enabled: probeEnabled,
      command,
      intervalSec: readInt(probeRaw, "intervalSec", "proactive.probe.intervalSec", 5, TIMEOUT_SEC_MAX, errors, 300),
      cooldownSec: readInt(probeRaw, "cooldownSec", "proactive.probe.cooldownSec", 1, 604_800, errors, 1800),
      chatId: readText(probeRaw, "chatId", "proactive.probe.chatId", errors, probeEnabled),
      userId: readText(probeRaw, "userId", "proactive.probe.userId", errors, probeEnabled),
      repo,
      prompt: text(probeRaw.prompt),
    },
  };
}

/** 校验整份可编辑配置；错误面向使用者，逐条可读 */
export function validateConfigPatch(input: unknown, opts: ValidationOptions = {}): Validation {
  const errors: string[] = [];
  const patchRaw = asObject(input);
  const repos = validateRepos(patchRaw.repos, errors, opts);
  const worker = validateWorker(patchRaw.worker, errors);
  const aliases = new Set(repos.map((repo) => repo.alias));
  const activeAliases = new Set(repos.filter((repo) => repo.enabled !== false).map((repo) => repo.alias));
  const schedules = validateSchedules(patchRaw.schedules, aliases, activeAliases, errors);

  const patch: ConfigPatch = { repos, worker, schedules };
  if (has(patchRaw, "trigger")) {
    const trigger = text(patchRaw.trigger);
    if (!trigger) errors.push("trigger 不能为空");
    else if (/\s/.test(trigger)) errors.push("trigger 不能含空白");
    else if (trigger.length > 32) errors.push("trigger 不能超过 32 个字符");
    patch.trigger = trigger;
  }
  if (has(patchRaw, "dmWithoutTrigger")) {
    patch.dmWithoutTrigger = readBool(patchRaw, "dmWithoutTrigger", "dmWithoutTrigger", errors, true);
  }
  if (has(patchRaw, "whitelist")) patch.whitelist = validateWhitelist(patchRaw.whitelist, aliases, errors);
  if (has(patchRaw, "delivery")) patch.delivery = validateDelivery(patchRaw.delivery, errors);
  if (has(patchRaw, "channels")) patch.channels = validateChannels(patchRaw.channels, errors);
  if (has(patchRaw, "web")) patch.web = validateWeb(patchRaw.web, errors);
  if (has(patchRaw, "webhook")) patch.webhook = validateWebhook(patchRaw.webhook, errors);
  if (has(patchRaw, "github")) patch.github = validateGithub(patchRaw.github, errors);
  if (has(patchRaw, "scheduler")) patch.scheduler = validateScheduler(patchRaw.scheduler, errors);
  if (has(patchRaw, "proactive")) patch.proactive = validateProactive(patchRaw.proactive, aliases, activeAliases, errors);
  if (has(patchRaw, "retentionDays")) {
    patch.retentionDays = readInt(
      patchRaw,
      "retentionDays",
      "retentionDays",
      0,
      RETENTION_DAYS_MAX,
      errors,
      0,
    );
  }

  // 定时任务要有归属身份；只在提交了 scheduler 段时才能校验
  if (patch.scheduler && schedules.length > 0 && (!patch.scheduler.chatId || !patch.scheduler.userId)) {
    errors.push("有定时任务时 scheduler.chatId 与 scheduler.userId 都不能为空");
  }
  if (patch.web?.enabled && patch.webhook?.enabled && patch.web.port === patch.webhook.port) {
    errors.push("web.port 与 webhook.port 不能相同");
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, patch };
}
