import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeRepos, loadConfig, repoByAlias } from "../src/config";
import { editableConfig, saveConfigPatch, type ConfigPatch } from "../src/config-edit";
import { validateConfigPatch, type ValidationOptions } from "../src/config-validation";
import type { Validation } from "../src/config-edit";
import { sh } from "../src/git";

interface RawConfig {
  trigger?: string;
  repos?: unknown;
  worker?: unknown;
  schedules?: unknown;
  whitelist?: { users: string[]; repos: string[] };
  channels?: unknown;
  stateDir?: string;
  web?: unknown;
  retentionDays?: number;
  delivery?: unknown;
}

function readRaw(path: string): RawConfig {
  return JSON.parse(readFileSync(path, "utf8")) as RawConfig;
}

/** 纯 schema 校验：不探测真实路径，路径校验另有专门用例 */
function schema(input: unknown, opts: ValidationOptions = {}): Validation {
  return validateConfigPatch(input, { repoProbe: () => true, ...opts });
}

const valid: ConfigPatch = {
  repos: [{ alias: "demo", path: "/srv/demo", baseBranch: "main", enabled: true }],
  worker: { adapter: "omp", command: "omp", concurrency: 3, timeoutSec: 1800 },
  schedules: [{ id: "nightly", cron: "0 3 * * *", prompt: "跑夜间回归", repo: "demo", enabled: true }],
};

const fullPatch: ConfigPatch = {
  ...valid,
  trigger: "/go",
  dmWithoutTrigger: false,
  whitelist: { users: ["u1", "u2"], repos: ["demo"] },
  worker: {
    adapter: "omp",
    command: "omp",
    concurrency: 4,
    timeoutSec: 3600,
    verifyTimeoutSec: 900,
    envAllow: ["PATH", "HOME"],
  },
  delivery: { push: true, pr: true, commitName: "pisa", commitEmail: "pisa@localhost" },
  channels: { cli: false, telegram: { enabled: true, tokenEnv: "PISA_TELEGRAM_TOKEN", proxy: "" } },
  web: { enabled: true, port: 8787, tokenEnv: "PISA_WEB_TOKEN", userId: "u1", chatId: "web" },
  webhook: { enabled: true, port: 8799, tokenEnv: "PISA_WEBHOOK_TOKEN", chatId: "c1", userId: "u1" },
  github: {
    enabled: true,
    intervalSec: 120,
    tokenEnv: "GH_TOKEN",
    reviewEnabled: true,
    repos: [{ repo: "owner/pisa", chatId: "c1", userId: "u1" }],
  },
  scheduler: { chatId: "c1", userId: "u1" },
  proactive: {
    keywords: { enabled: true, words: ["挂了"], cooldownSec: 600, chatId: "c1", userId: "u1", prompt: "处理" },
    probe: {
      enabled: true,
      command: "true",
      intervalSec: 300,
      cooldownSec: 1800,
      chatId: "c1",
      userId: "u1",
      repo: "demo",
      prompt: "修复",
    },
  },
  retentionDays: 14,
};

describe("配置编辑校验", () => {
  test("合法补丁通过并去掉空字段", () => {
    const result = schema({
      repos: [{ alias: "demo", path: "/srv/demo", remote: "  ", baseBranch: "" }],
      worker: { adapter: " omp ", command: "omp", concurrency: 2, timeoutSec: 600 },
      schedules: [{ id: "n", cron: "*/5 * * * *", prompt: " 做事 ", repo: "", enabled: false }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch.repos).toEqual([{ alias: "demo", path: "/srv/demo", enabled: true }]);
    expect(result.patch.worker).toEqual({ adapter: "omp", command: "omp", concurrency: 2, timeoutSec: 600 });
    expect(result.patch.schedules).toEqual([{ id: "n", cron: "*/5 * * * *", prompt: "做事", enabled: false }]);
  });

  test("完整配置通过并保留新段", () => {
    const result = schema(fullPatch);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch.trigger).toBe("/go");
    expect(result.patch.dmWithoutTrigger).toBe(false);
    expect(result.patch.whitelist).toEqual({ users: ["u1", "u2"], repos: ["demo"] });
    expect(result.patch.worker.verifyTimeoutSec).toBe(900);
    expect(result.patch.worker.envAllow).toEqual(["PATH", "HOME"]);
    expect(result.patch.delivery).toEqual(fullPatch.delivery!);
    expect(result.patch.channels).toEqual(fullPatch.channels!);
    expect(result.patch.web).toEqual(fullPatch.web!);
    expect(result.patch.webhook).toEqual(fullPatch.webhook!);
    expect(result.patch.github).toEqual(fullPatch.github!);
    expect(result.patch.scheduler).toEqual(fullPatch.scheduler!);
    expect(result.patch.proactive).toEqual(fullPatch.proactive!);
    expect(result.patch.retentionDays).toBe(14);
  });

  test("别名非法与重复都报错", () => {
    const result = schema({
      ...valid,
      repos: [
        { alias: "bad alias", path: "/a", enabled: true },
        { alias: "dup", path: "/b", enabled: true },
        { alias: "dup", path: "/c", enabled: true },
        { alias: "", path: "", enabled: true },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("repos[0].alias 只能用字母、数字、下划线和短横线");
    expect(result.errors.join("\n")).toContain("repos[2].alias 重复：dup");
    expect(result.errors.join("\n")).toContain("repos[3].alias 不能为空");
    expect(result.errors.join("\n")).toContain("repos[3].path 不能为空");
  });

  test("并发与超时必须是范围内的整数", () => {
    const bad = (concurrency: unknown, timeoutSec: unknown) =>
      schema({ ...valid, worker: { ...valid.worker, concurrency, timeoutSec } });
    for (const value of [0, 65, 1.5, "2"]) {
      const result = bad(value, 600);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("worker.concurrency");
    }
    for (const value of [0, 86_401, -1]) {
      const result = bad(2, value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("worker.timeoutSec");
    }
    expect(bad(64, 86_400).ok).toBe(true);
    expect(bad(1, 1).ok).toBe(true);
  });

  test("adapter 与 command 不能为空", () => {
    const result = schema({ ...valid, worker: { ...valid.worker, adapter: " ", command: "" } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("worker.adapter 不能为空");
    expect(result.errors.join("\n")).toContain("worker.command 不能为空");
  });

  test("cron 必须能解析，仓库引用必须在列表里", () => {
    const result = schema({
      ...valid,
      schedules: [
        { id: "a", cron: "not a cron", prompt: "x", enabled: true },
        { id: "b", cron: "0 3 * * *", prompt: "y", repo: "missing", enabled: true },
        { id: "b", cron: "0 3 * * *", prompt: "z", enabled: true },
        { id: "", cron: "", prompt: "", enabled: true },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("schedules[0].cron 无法解析：not a cron");
    expect(text).toContain("schedules[1].repo 不在仓库列表里：missing");
    expect(text).toContain("schedules[2].id 重复：b");
    expect(text).toContain("schedules[3].id 不能为空");
    expect(text).toContain("schedules[3].cron 不能为空");
    expect(text).toContain("schedules[3].prompt 不能为空");
  });

  test("结构缺失按空数组处理并报错", () => {
    const result = schema({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toContain("repos 必须是数组");
    expect(result.errors).toContain("schedules 必须是数组");
  });

  test("空仓库与空定时任务合法", () => {
    const result = schema({ repos: [], worker: valid.worker, schedules: [] });
    expect(result.ok).toBe(true);
  });

  test("触发词、保留天数、白名单与聚合冲突", () => {
    const result = schema({
      ...valid,
      trigger: "pi sa",
      retentionDays: 4000,
      whitelist: { users: ["u1", "u1", ""], repos: ["missing", "bad alias"] },
      web: { ...fullPatch.web!, port: 9000 },
      webhook: { ...fullPatch.webhook!, port: 9000 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("trigger 不能含空白");
    expect(text).toContain("retentionDays 必须是 0..3650 的整数");
    expect(text).toContain("whitelist.users[1] 重复：u1");
    expect(text).toContain("whitelist.users[2] 不能为空");
    expect(text).toContain("whitelist.repos 引用了不存在的仓库：missing");
    expect(text).toContain("whitelist.repos 含非法别名：bad alias");
    expect(text).toContain("web.port 与 webhook.port 不能相同");
  });

  test("交付、通道、Web、GitHub 与主动发现的字段校验", () => {
    const result = schema({
      ...valid,
      delivery: { push: "yes", pr: false, commitName: "", commitEmail: "not-mail" },
      channels: { cli: true, telegram: { enabled: true, tokenEnv: "1BAD", proxy: "" } },
      web: { enabled: true, port: 0, tokenEnv: "bad-name", userId: "", chatId: "" },
      webhook: { enabled: true, port: 70_000, tokenEnv: "BAD-NAME", chatId: "", userId: "" },
      github: {
        enabled: true,
        intervalSec: 2,
        tokenEnv: "bad name",
        reviewEnabled: false,
        repos: [
          { repo: "no-slash", chatId: "", userId: "" },
          { repo: "owner/pisa", chatId: "c", userId: "u" },
          { repo: "owner/pisa", chatId: "c", userId: "u" },
        ],
      },
      scheduler: { chatId: "", userId: "" },
      proactive: {
        keywords: { enabled: true, words: [], cooldownSec: -1, chatId: "", userId: "", prompt: "" },
        probe: {
          enabled: true,
          command: "",
          intervalSec: 1,
          cooldownSec: 0,
          chatId: "",
          userId: "",
          repo: "missing",
          prompt: "",
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("delivery.push 必须是布尔值");
    expect(text).toContain("delivery.commitName 不能为空");
    expect(text).toContain("delivery.commitEmail 不是邮箱");
    expect(text).toContain("channels.telegram.tokenEnv 必须是环境变量名");
    expect(text).toContain("web.port 必须是 1..65535 的整数");
    expect(text).toContain("web.userId 不能为空");
    expect(text).toContain("webhook.port 必须是 1..65535 的整数");
    expect(text).toContain("github.repos[0].repo 必须是 owner/name");
    expect(text).toContain("github.repos[2].repo 重复");
    expect(text).toContain("github.intervalSec 必须是 10..86400 的整数");
    expect(text).toContain("有定时任务时 scheduler.chatId 与 scheduler.userId 都不能为空");
    expect(text).toContain("proactive.keywords.words");
    expect(text).toContain("proactive.keywords.cooldownSec 必须是 0..604800 的整数");
    expect(text).toContain("proactive.probe.command 不能为空");
    expect(text).toContain("proactive.probe.intervalSec 必须是 5..86400 的整数");
    expect(text).toContain("proactive.probe.repo 不在仓库列表里");
  });

  test("启用仓库的路径必须是 git 仓库，停用的仓库不探测", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-config-git-"));
    try {
      const missing = validateConfigPatch({ repos: [{ alias: "demo", path: dir, enabled: true }], worker: valid.worker, schedules: [] });
      expect(missing.ok).toBe(false);
      sh(["git", "init", "-q", "-b", "main"], dir);
      const ok = validateConfigPatch({ repos: [{ alias: "demo", path: dir, enabled: true }], worker: valid.worker, schedules: [] });
      expect(ok.ok).toBe(true);
      const disabled = validateConfigPatch({
        repos: [{ alias: "gone", path: join(dir, "missing"), enabled: false }],
        worker: valid.worker,
        schedules: [],
      });
      expect(disabled.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("配置投影与保存", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pisa-config-"));
    file = join(dir, "pisa.config.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("文件不存在时投影回落默认值", () => {
    const view = editableConfig(file);
    expect(view.path).toBe(file);
    expect(view.trigger).toBe("/pisa");
    expect(view.dmWithoutTrigger).toBe(true);
    expect(view.repos).toEqual([]);
    expect(view.schedules).toEqual([]);
    expect(view.worker.adapter).toBe("omp");
    expect(view.worker.concurrency).toBe(2);
    expect(view.worker.verifyTimeoutSec).toBe(600);
    expect(view.worker.envAllow.length).toBeGreaterThan(0);
    expect(view.web.port).toBe(8787);
    expect(view.webhook.port).toBe(8799);
    expect(view.github.tokenEnv).toBe("GH_TOKEN");
    expect(view.retentionDays).toBe(30);
    expect(view.schedulerConfigured).toBe(false);
  });

  test("投影读原始值，不锚定相对路径", () => {
    writeFileSync(
      file,
      JSON.stringify({
        repos: [{ alias: "demo", path: "../demo", remote: "upstream", baseBranch: "main", enabled: false }],
        worker: { adapter: "codex", command: "codex", concurrency: 4, timeoutSec: 900, extraArgs: ["--yolo"], envAllow: ["PATH"] },
        schedules: [{ id: "n", cron: "0 3 * * *", prompt: "做事", repo: "demo", enabled: false }],
        scheduler: { chatId: "c1", userId: "u1" },
      }),
    );
    const view = editableConfig(file);
    expect(view.repos[0]!.path).toBe("../demo");
    expect(view.repos[0]!.enabled).toBe(false);
    expect(view.worker).toEqual({
      adapter: "codex",
      command: "codex",
      concurrency: 4,
      timeoutSec: 900,
      verifyTimeoutSec: 600,
      extraArgs: ["--yolo"],
      envAllow: ["PATH"],
    });
    expect(view.schedules).toEqual([{ id: "n", cron: "0 3 * * *", prompt: "做事", repo: "demo", enabled: false }]);
    expect(view.schedulerConfigured).toBe(true);
  });

  test("旧 GitHub 单仓库写法投影成一行", () => {
    writeFileSync(
      file,
      JSON.stringify({ github: { enabled: true, repo: "owner/pisa", chatId: "c1", userId: "u1", tokenEnv: "GH_TOKEN" } }),
    );
    const view = editableConfig(file);
    expect(view.github.repos).toEqual([{ repo: "owner/pisa", chatId: "c1", userId: "u1" }]);
  });

  test("保存只覆盖可编辑键，保留其余配置与 worker 扩展字段", () => {
    const original = {
      stateDir: "/var/pisa",
      repos: [{ alias: "old", path: "/old" }],
      worker: { adapter: "omp", command: "omp", concurrency: 1, timeoutSec: 60, extraArgs: ["--x"], envAllow: ["PATH", "HOME"] },
      schedules: [],
      whitelist: { users: ["u1"], repos: ["old"] },
      web: { enabled: true, port: 8787 },
    };
    writeFileSync(file, JSON.stringify(original));

    saveConfigPatch(file, valid);

    const saved = readRaw(file);
    expect(saved.repos).toEqual([{ alias: "demo", path: "/srv/demo", baseBranch: "main" }]);
    expect(saved.worker).toEqual({
      adapter: "omp",
      command: "omp",
      concurrency: 3,
      timeoutSec: 1800,
      extraArgs: ["--x"],
      envAllow: ["PATH", "HOME"],
    });
    expect(saved.schedules).toEqual(valid.schedules);
    // 白名单原本非空：跟着新别名走，避免保存后仓库全部失联
    expect(saved.whitelist).toEqual({ users: ["u1"], repos: ["demo"] });
    expect(saved.stateDir).toBe("/var/pisa");
    expect(saved.web).toEqual({ enabled: true, port: 8787 });
    // 上一版留档，且不是临时文件
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(JSON.stringify(original));
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  test("完整补丁写入所有段，停用仓库保留 enabled=false", () => {
    writeFileSync(
      file,
      JSON.stringify({ worker: { extraArgs: ["--yolo"] }, github: { review: { enabled: true } } }),
    );
    saveConfigPatch(file, {
      ...fullPatch,
      repos: [
        { alias: "demo", path: "/srv/demo", baseBranch: "main", enabled: true },
        { alias: "old", path: "/srv/old", enabled: false },
      ],
      whitelist: { users: ["u1"], repos: ["demo", "old"] },
    });
    const saved = readRaw(file);
    expect(saved.trigger).toBe("/go");
    expect(saved.retentionDays).toBe(14);
    expect(saved.repos).toEqual([
      { alias: "demo", path: "/srv/demo", baseBranch: "main" },
      { alias: "old", path: "/srv/old", enabled: false },
    ]);
    expect(saved.whitelist).toEqual({ users: ["u1"], repos: ["demo", "old"] });
    expect((saved.worker as Record<string, unknown>).extraArgs).toEqual(["--yolo"]);
    expect((saved.worker as Record<string, unknown>).verifyTimeoutSec).toBe(900);
    expect((saved.worker as Record<string, unknown>).envAllow).toEqual(["PATH", "HOME"]);
    const view = editableConfig(file);
    expect(view.delivery.push).toBe(true);
    expect(view.channels.telegram.tokenEnv).toBe("PISA_TELEGRAM_TOKEN");
    // 空代理不落盘，仍可由 PISA_TELEGRAM_PROXY 回退
    expect((saved.channels as { telegram: Record<string, unknown> }).telegram.proxy).toBeUndefined();
    expect(view.webhook.port).toBe(8799);
    expect(view.github.repos).toEqual([{ repo: "owner/pisa", chatId: "c1", userId: "u1" }]);
    expect(view.scheduler).toEqual({ chatId: "c1", userId: "u1" });
    expect(view.proactive.probe.cooldownSec).toBe(1800);
    expect(JSON.stringify(view)).not.toContain("secret-value");
  });

  test("停用仓库保留配置，默认与启用列表跳过它", () => {
    writeFileSync(
      file,
      JSON.stringify({
        repos: [
          { alias: "live", path: dir },
          { alias: "off", path: dir, enabled: false },
        ],
      }),
    );
    const cfg = loadConfig(file);
    expect(cfg.repos.map((repo) => repo.alias)).toEqual(["live", "off"]);
    expect(activeRepos(cfg).map((repo) => repo.alias)).toEqual(["live"]);
    expect(repoByAlias(cfg)?.alias).toBe("live");
    // 已有任务的合并/撤销仍能按别名找到停用仓库
    expect(repoByAlias(cfg, "off")?.alias).toBe("off");
  });

  test("定时任务与探针不能指向停用仓库", () => {
    const result = schema({
      repos: [
        { alias: "live", path: "/a", enabled: true },
        { alias: "off", path: "/b", enabled: false },
      ],
      worker: valid.worker,
      schedules: [{ id: "n", cron: "0 3 * * *", prompt: "做事", repo: "off", enabled: true }],
      proactive: {
        keywords: { enabled: false, words: [], cooldownSec: 600, chatId: "", userId: "", prompt: "" },
        probe: {
          enabled: false,
          command: "",
          intervalSec: 300,
          cooldownSec: 1800,
          chatId: "",
          userId: "",
          repo: "off",
          prompt: "",
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("schedules[0].repo 已停用：off");
    expect(result.errors.join("\n")).toContain("proactive.probe.repo 已停用：off");
  });

  test("写入失败时不动原文件", () => {
    const before = JSON.stringify({ trigger: "/keep", repos: [] });
    writeFileSync(file, before);
    // 用同名目录占住临时文件，writeFileSync 会失败
    mkdirSync(`${file}.tmp`);
    expect(() => saveConfigPatch(file, valid)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(`${file}.tmp`)).toBe(true);
  });
});
