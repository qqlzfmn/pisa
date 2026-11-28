import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { DEFAULT_CONFIG, DEFAULT_RETENTION_DAYS, DEFAULT_WEB, type RepoConfig } from "./config";

/** Web 可编辑的仓库条目；字段与 RepoConfig 一致，enabled 缺省为 true */
export interface EditableRepo extends RepoConfig {
  enabled: boolean;
}

export interface EditableWorker {
  adapter: string;
  command: string;
  concurrency: number;
  timeoutSec: number;
  /** `/pisa merge` 验证副本跑测试的超时 */
  verifyTimeoutSec: number;
  /** Worker 子进程继承的环境变量名；只存名字，不存值 */
  envAllow: string[];
  /** 只读展示：Web 不编辑自定义参数，避免误改命令行 */
  extraArgs: string[];
}

/** 提交给 POST /api/config 的 worker 补丁；未提供的字段保持原文件值 */
export interface WorkerPatch {
  adapter: string;
  command: string;
  concurrency: number;
  timeoutSec: number;
  verifyTimeoutSec?: number;
  envAllow?: string[];
}

export interface EditableSchedule {
  id: string;
  cron: string;
  prompt: string;
  repo?: string;
  enabled: boolean;
}

export interface DeliveryPatch {
  push: boolean;
  pr: boolean;
  commitName: string;
  commitEmail: string;
}

export interface TelegramPatch {
  enabled: boolean;
  /** token 所在的环境变量名，页面只显示名字 */
  tokenEnv: string;
  proxy: string;
}

export interface ChannelsPatch {
  cli: boolean;
  telegram: TelegramPatch;
}

export interface WebPatch {
  enabled: boolean;
  port: number;
  tokenEnv: string;
  userId: string;
  chatId: string;
}

export interface WebhookPatch {
  enabled: boolean;
  port: number;
  tokenEnv: string;
  chatId: string;
  userId: string;
}

export interface GithubRepoPatch {
  repo: string;
  chatId: string;
  userId: string;
}

export interface GithubPatch {
  enabled: boolean;
  intervalSec: number;
  tokenEnv: string;
  reviewEnabled: boolean;
  repos: GithubRepoPatch[];
}

export interface SchedulerPatch {
  chatId: string;
  userId: string;
}

export interface ProactiveKeywordsPatch {
  enabled: boolean;
  words: string[];
  cooldownSec: number;
  chatId: string;
  userId: string;
  prompt: string;
}

export interface ProactiveProbePatch {
  enabled: boolean;
  command: string;
  intervalSec: number;
  cooldownSec: number;
  chatId: string;
  userId: string;
  repo: string;
  prompt: string;
}

export interface ProactivePatch {
  keywords: ProactiveKeywordsPatch;
  probe: ProactiveProbePatch;
}

export interface EditableConfig {
  path: string;
  trigger: string;
  dmWithoutTrigger: boolean;
  whitelist: { users: string[]; repos: string[] };
  repos: EditableRepo[];
  worker: EditableWorker;
  schedules: EditableSchedule[];
  delivery: DeliveryPatch;
  channels: ChannelsPatch;
  web: WebPatch;
  webhook: WebhookPatch;
  github: GithubPatch;
  scheduler: SchedulerPatch;
  proactive: ProactivePatch;
  retentionDays: number;
  /** schedules 需要 scheduler 身份才生效 */
  schedulerConfigured: boolean;
}

/** 提交给 POST /api/config 的补丁；未出现的段保持原文件值 */
export interface ConfigPatch {
  trigger?: string;
  dmWithoutTrigger?: boolean;
  whitelist?: { users: string[]; repos: string[] };
  repos: EditableRepo[];
  worker: WorkerPatch;
  schedules: EditableSchedule[];
  delivery?: DeliveryPatch;
  channels?: ChannelsPatch;
  web?: WebPatch;
  webhook?: WebhookPatch;
  github?: GithubPatch;
  scheduler?: SchedulerPatch;
  proactive?: ProactivePatch;
  retentionDays?: number;
}

export type Validation = { ok: true; patch: ConfigPatch } | { ok: false; errors: string[] };

export const CONCURRENCY_MAX = 64;
export const TIMEOUT_SEC_MAX = 86400;
export const PORT_MIN = 1;
export const PORT_MAX = 65535;
export const RETENTION_DAYS_MAX = 3650;

export const NAME_RE = /^[A-Za-z0-9_-]+$/;
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/** 读原始 JSON；缺失或损坏时当空配置，编辑界面从默认值起步 */
export function readRawConfig(path: string): Json {
  if (!existsSync(path)) return {};
  try {
    return asObject(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return {};
  }
}

function toEditableRepo(value: unknown): EditableRepo | null {
  const raw = asObject(value);
  const alias = asString(raw.alias);
  const p = asString(raw.path);
  if (!alias || !p) return null;
  const repo: EditableRepo = { alias, path: p, enabled: raw.enabled !== false };
  const remote = asString(raw.remote);
  if (remote) repo.remote = remote;
  const baseBranch = asString(raw.baseBranch);
  if (baseBranch) repo.baseBranch = baseBranch;
  return repo;
}

function toEditableSchedule(value: unknown): EditableSchedule | null {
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

const GITHUB_DEFAULTS: GithubPatch = {
  enabled: false,
  intervalSec: 120,
  tokenEnv: "GH_TOKEN",
  reviewEnabled: false,
  repos: [],
};

const WEBHOOK_DEFAULTS: WebhookPatch = {
  enabled: false,
  port: 8799,
  tokenEnv: "PISA_WEBHOOK_TOKEN",
  chatId: "",
  userId: "",
};

const PROACTIVE_DEFAULTS: ProactivePatch = {
  keywords: { enabled: false, words: [], cooldownSec: 600, chatId: "", userId: "", prompt: "" },
  probe: {
    enabled: false,
    command: "",
    intervalSec: 300,
    cooldownSec: 1800,
    chatId: "",
    userId: "",
    repo: "",
    prompt: "",
  },
};

/** 供编辑：读文件里的原始值，缺省字段回落 DEFAULT_CONFIG 或该段的默认值 */
export function editableConfig(path: string): EditableConfig {
  const raw = readRawConfig(path);
  const workerRaw = asObject(raw.worker);
  const defaults = DEFAULT_CONFIG.worker;
  const envAllow = asStringArray(workerRaw.envAllow);

  const repos = Array.isArray(raw.repos)
    ? raw.repos.map(toEditableRepo).filter((repo): repo is EditableRepo => repo !== null)
    : [];
  const schedules = Array.isArray(raw.schedules)
    ? raw.schedules.map(toEditableSchedule).filter((job): job is EditableSchedule => job !== null)
    : [];

  const whitelist = asObject(raw.whitelist);
  const deliveryRaw = asObject(raw.delivery);
  const channelsRaw = asObject(raw.channels);
  const telegramRaw = asObject(channelsRaw.telegram);
  const webRaw = asObject(raw.web);
  const webhookRaw = asObject(raw.webhook);
  const githubRaw = asObject(raw.github);
  const reviewRaw = asObject(githubRaw.review);
  const scheduler = asObject(raw.scheduler);
  const proactiveRaw = asObject(raw.proactive);
  const keywordsRaw = asObject(proactiveRaw.keywords);
  const probeRaw = asObject(proactiveRaw.probe);

  const githubRepos = Array.isArray(githubRaw.repos)
    ? githubRaw.repos.flatMap((item): GithubRepoPatch[] => {
        const row = asObject(item);
        const repo = asString(row.repo) ?? "";
        if (!repo) return [];
        return [{ repo, chatId: asString(row.chatId) ?? "", userId: asString(row.userId) ?? "" }];
      })
    : [];
  // 旧写法 repo + chatId + userId：投影成一行，保存时迁到 repos
  if (
    githubRepos.length === 0 &&
    asString(githubRaw.repo) &&
    asString(githubRaw.chatId) &&
    asString(githubRaw.userId)
  ) {
    githubRepos.push({
      repo: asString(githubRaw.repo)!,
      chatId: asString(githubRaw.chatId)!,
      userId: asString(githubRaw.userId)!,
    });
  }

  return {
    path,
    trigger: asString(raw.trigger) ?? DEFAULT_CONFIG.trigger,
    dmWithoutTrigger: raw.dmWithoutTrigger !== false,
    whitelist: {
      users: asStringArray(whitelist.users) ?? [...DEFAULT_CONFIG.whitelist.users],
      repos: asStringArray(whitelist.repos) ?? [...DEFAULT_CONFIG.whitelist.repos],
    },
    repos,
    worker: {
      adapter: asString(workerRaw.adapter) ?? defaults.adapter,
      command: asString(workerRaw.command) ?? defaults.command,
      concurrency: asNumber(workerRaw.concurrency) ?? defaults.concurrency,
      timeoutSec: asNumber(workerRaw.timeoutSec) ?? defaults.timeoutSec,
      verifyTimeoutSec: asNumber(workerRaw.verifyTimeoutSec) ?? defaults.verifyTimeoutSec ?? 600,
      extraArgs: asStringArray(workerRaw.extraArgs) ?? [...defaults.extraArgs],
      envAllow: envAllow ?? [...(defaults.envAllow ?? [])],
    },
    schedules,
    delivery: {
      push: deliveryRaw.push === true,
      pr: deliveryRaw.pr === true,
      commitName: asString(deliveryRaw.commitName) ?? DEFAULT_CONFIG.delivery.commitName,
      commitEmail: asString(deliveryRaw.commitEmail) ?? DEFAULT_CONFIG.delivery.commitEmail,
    },
    channels: {
      cli: channelsRaw.cli !== false && DEFAULT_CONFIG.channels.cli === true,
      telegram: {
        enabled: telegramRaw.enabled === true,
        tokenEnv:
          asString(telegramRaw.tokenEnv) ??
          DEFAULT_CONFIG.channels.telegram?.tokenEnv ??
          "PISA_TELEGRAM_TOKEN",
        proxy: asString(telegramRaw.proxy) ?? "",
      },
    },
    web: {
      enabled: webRaw.enabled === true,
      port: asNumber(webRaw.port) ?? DEFAULT_WEB.port,
      tokenEnv: asString(webRaw.tokenEnv) ?? DEFAULT_WEB.tokenEnv,
      userId: asString(webRaw.userId) ?? DEFAULT_WEB.userId,
      chatId: asString(webRaw.chatId) ?? DEFAULT_WEB.chatId,
    },
    webhook: {
      enabled: webhookRaw.enabled === true,
      port: asNumber(webhookRaw.port) ?? WEBHOOK_DEFAULTS.port,
      tokenEnv: asString(webhookRaw.tokenEnv) ?? WEBHOOK_DEFAULTS.tokenEnv,
      chatId: asString(webhookRaw.chatId) ?? "",
      userId: asString(webhookRaw.userId) ?? "",
    },
    github: {
      enabled: githubRaw.enabled === true,
      intervalSec: asNumber(githubRaw.intervalSec) ?? GITHUB_DEFAULTS.intervalSec,
      tokenEnv: asString(githubRaw.tokenEnv) ?? GITHUB_DEFAULTS.tokenEnv,
      reviewEnabled: reviewRaw.enabled === true,
      repos: githubRepos,
    },
    scheduler: {
      chatId: asString(scheduler.chatId) ?? "",
      userId: asString(scheduler.userId) ?? "",
    },
    proactive: {
      keywords: {
        enabled: keywordsRaw.enabled === true,
        words: asStringArray(keywordsRaw.words) ?? [],
        cooldownSec: asNumber(keywordsRaw.cooldownSec) ?? PROACTIVE_DEFAULTS.keywords.cooldownSec,
        chatId: asString(keywordsRaw.chatId) ?? "",
        userId: asString(keywordsRaw.userId) ?? "",
        prompt: asString(keywordsRaw.prompt) ?? "",
      },
      probe: {
        enabled: probeRaw.enabled === true,
        command: asString(probeRaw.command) ?? "",
        intervalSec: asNumber(probeRaw.intervalSec) ?? PROACTIVE_DEFAULTS.probe.intervalSec,
        cooldownSec: asNumber(probeRaw.cooldownSec) ?? PROACTIVE_DEFAULTS.probe.cooldownSec,
        chatId: asString(probeRaw.chatId) ?? "",
        userId: asString(probeRaw.userId) ?? "",
        repo: asString(probeRaw.repo) ?? "",
        prompt: asString(probeRaw.prompt) ?? "",
      },
    },
    retentionDays: asNumber(raw.retentionDays) ?? DEFAULT_RETENTION_DAYS,
    schedulerConfigured: Boolean(asString(scheduler.chatId) && asString(scheduler.userId)),
  };
}

/** 仓库落盘形状：enabled 只在 false 时写出，保持常见配置干净 */
function repoToRaw(repo: EditableRepo): Json {
  const out: Json = { alias: repo.alias, path: repo.path };
  if (repo.remote) out.remote = repo.remote;
  if (repo.baseBranch) out.baseBranch = repo.baseBranch;
  if (!repo.enabled) out.enabled = false;
  return out;
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as T;
}

/** 把补丁合并进原文件并原子写入；只覆盖 Web 负责的键，写入前留一份 .bak */
export function saveConfigPatch(path: string, patch: ConfigPatch): void {
  const raw = readRawConfig(path);

  if (patch.trigger !== undefined) raw.trigger = patch.trigger;
  if (patch.dmWithoutTrigger !== undefined) raw.dmWithoutTrigger = patch.dmWithoutTrigger;
  if (patch.retentionDays !== undefined) raw.retentionDays = patch.retentionDays;

  raw.repos = patch.repos.map(repoToRaw);
  raw.worker = {
    ...asObject(raw.worker),
    adapter: patch.worker.adapter,
    command: patch.worker.command,
    concurrency: patch.worker.concurrency,
    timeoutSec: patch.worker.timeoutSec,
  };
  const worker = raw.worker as Json;
  if (patch.worker.verifyTimeoutSec !== undefined) worker.verifyTimeoutSec = patch.worker.verifyTimeoutSec;
  if (patch.worker.envAllow !== undefined) worker.envAllow = patch.worker.envAllow;

  raw.schedules = patch.schedules;

  if (patch.whitelist) raw.whitelist = { users: patch.whitelist.users, repos: patch.whitelist.repos };
  else {
    const whitelist = asObject(raw.whitelist);
    const whitelistRepos = asStringArray(whitelist.repos);
    if (whitelistRepos && whitelistRepos.length > 0) {
      raw.whitelist = { ...whitelist, repos: patch.repos.map((repo) => repo.alias) };
    }
  }

  if (patch.delivery) raw.delivery = { ...asObject(raw.delivery), ...patch.delivery };
  if (patch.channels) {
    const telegram: Json = { ...asObject(asObject(raw.channels).telegram), ...patch.channels.telegram };
    // 空代理不落盘：保留 DEFAULT_CONFIG 从 PISA_TELEGRAM_PROXY 取值的回退
    if (!patch.channels.telegram.proxy) delete telegram.proxy;
    raw.channels = { ...asObject(raw.channels), cli: patch.channels.cli, telegram };
  }
  if (patch.web) raw.web = { ...asObject(raw.web), ...patch.web };
  if (patch.webhook) raw.webhook = { ...patch.webhook };
  if (patch.github) {
    // repos 是唯一事实源：旧单仓库字段必须移除，否则 repos 为空时会回落到旧字段
    const { repo: _repo, chatId: _chatId, userId: _userId, ...githubRest } = asObject(raw.github);
    raw.github = {
      ...githubRest,
      enabled: patch.github.enabled,
      intervalSec: patch.github.intervalSec,
      tokenEnv: patch.github.tokenEnv,
      repos: patch.github.repos.map((row) => compact({ ...row })),
      review: { ...asObject(githubRest.review), enabled: patch.github.reviewEnabled },
    };
  }
  if (patch.scheduler) raw.scheduler = { chatId: patch.scheduler.chatId, userId: patch.scheduler.userId };
  if (patch.proactive) {
    const prev = asObject(raw.proactive);
    raw.proactive = {
      ...prev,
      keywords: compact({ ...patch.proactive.keywords }),
      probe: compact({ ...patch.proactive.probe }),
    };
  }

  const tmp = `${path}.tmp`;
  const backup = `${path}.bak`;
  const mode = existsSync(path) ? statSync(path).mode : 0o644;
  try {
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode });
    if (existsSync(path)) copyFileSync(path, backup);
    renameSync(tmp, path);
  } finally {
    try {
      if (existsSync(tmp) && statSync(tmp).isFile()) unlinkSync(tmp);
    } catch {
      // 清理失败不覆盖写入阶段的错误；临时文件留待下次原子替换
    }
  }
}
