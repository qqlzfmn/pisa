import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupPath, editableConfig, saveConfigPatch, validateConfigPatch, type ConfigPatch } from "../src/config-edit";
import { sh } from "../src/git";

interface RawConfig {
  trigger?: string;
  repos?: unknown;
  worker?: Record<string, unknown>;
  schedules?: unknown;
  whitelist?: { users: string[]; repos: string[] };
  scheduler?: unknown;
  delivery?: unknown;
  channels?: unknown;
  github?: unknown;
  proactive?: unknown;
  retentionDays?: number;
  stateDir?: string;
  triggers?: unknown;
  [key: string]: unknown;
}

function readRaw(path: string): RawConfig {
  return JSON.parse(readFileSync(path, "utf8")) as RawConfig;
}

/** 真实 git 仓库：路径校验不允许伪造 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pisa-edit-repo-"));
  sh(["git", "init", "-q", "-b", "main"], dir);
  return dir;
}

const worker = {
  adapter: "omp",
  command: "omp",
  concurrency: 3,
  timeoutSec: 1800,
  verifyTimeoutSec: 600,
  envAllow: ["PATH"],
};

describe("配置编辑校验", () => {
  let dir: string;
  let repo: string;
  let repos: ConfigPatch["repos"];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pisa-config-"));
    repo = makeRepo();
    repos = [{ alias: "demo", path: repo, baseBranch: "main" }];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  test("合法补丁通过并去掉空字段", () => {
    const result = validateConfigPatch({
      repos: [{ alias: "demo", path: repo, remote: "  ", baseBranch: "" }],
      whitelist: { users: ["u1"], repos: ["demo"] },
      worker,
      scheduler: { chatId: "c1", userId: "u1" },
      schedules: [{ id: "n", cron: "*/5 * * * *", prompt: " 做事 ", repo: "", enabled: false }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch.repos).toEqual([{ alias: "demo", path: repo }]);
    expect(result.patch.whitelist).toEqual({ users: ["u1"], repos: ["demo"] });
    expect(result.patch.worker).toEqual(worker);
    expect(result.patch.schedules).toEqual([{ id: "n", cron: "*/5 * * * *", prompt: "做事", enabled: false }]);
  });

  test("省略 worker 字段时回落默认值", () => {
    const result = validateConfigPatch({ worker: { adapter: "omp", command: "omp" } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch.worker).toMatchObject({ concurrency: 2, timeoutSec: 3600, verifyTimeoutSec: 600 });
    expect(result.patch.worker?.envAllow?.length).toBeGreaterThan(0);
  });

  test("别名非法与重复都报错", () => {
    const result = validateConfigPatch({
      repos: [
        { alias: "bad alias", path: repo },
        { alias: "dup", path: repo },
        { alias: "dup", path: repo },
        { alias: "", path: "" },
      ],
      whitelist: { users: [], repos: ["dup"] },
      worker,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("repos[0].alias 只能用字母、数字、下划线和短横线");
    expect(text).toContain("repos[2].alias 重复：dup");
    expect(text).toContain("repos[3].alias 不能为空");
    expect(text).toContain("repos[3].path 不能为空");
  });

  test("仓库路径必须存在且是 git 仓库", () => {
    const plain = mkdtempSync(join(tmpdir(), "pisa-not-git-"));
    try {
      const missing = validateConfigPatch({ repos: [{ alias: "x", path: join(dir, "nope") }], worker });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.errors.join("\n")).toContain("路径不存在");

      const notGit = validateConfigPatch({ repos: [{ alias: "x", path: plain }], worker });
      expect(notGit.ok).toBe(false);
      if (!notGit.ok) expect(notGit.errors.join("\n")).toContain("不是 git 仓库");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("相对路径按配置文件目录解析", () => {
    const nested = join(dir, "repo");
    mkdirSync(nested);
    sh(["git", "init", "-q", "-b", "main"], nested);
    const result = validateConfigPatch({ repos: [{ alias: "x", path: "repo" }], worker }, { baseDir: dir });
    expect(result.ok).toBe(true);
  });

  test("并发、任务超时与验证超时必须是范围内的整数", () => {
    const bad = (patch: Partial<NonNullable<ConfigPatch["worker"]>>) =>
      validateConfigPatch({ worker: { ...worker, ...patch } });
    for (const concurrency of [0, 65, 1.5, "2"]) {
      const result = bad({ concurrency: concurrency as number });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("worker.concurrency");
    }
    for (const timeoutSec of [0, 86_401, -1]) {
      const result = bad({ timeoutSec });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("worker.timeoutSec");
    }
    for (const verifyTimeoutSec of [0, 86_401]) {
      const result = bad({ verifyTimeoutSec });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("worker.verifyTimeoutSec");
    }
    expect(bad({ concurrency: 64, timeoutSec: 86_400, verifyTimeoutSec: 86_400 }).ok).toBe(true);
    expect(bad({ concurrency: 1, timeoutSec: 1, verifyTimeoutSec: 1 }).ok).toBe(true);
  });

  test("envAllow 只收环境变量名", () => {
    const result = validateConfigPatch({ worker: { ...worker, envAllow: ["PATH", "BAD NAME", ""] } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("worker.envAllow[1] 格式不对");
    expect(text).toContain("worker.envAllow[2] 不能为空");
  });

  test("adapter 与 command 不能为空", () => {
    const result = validateConfigPatch({ worker: { ...worker, adapter: " ", command: "" } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("worker.adapter 不能为空");
    expect(result.errors.join("\n")).toContain("worker.command 不能为空");
  });

  test("cron 必须能解析，仓库引用必须在列表里", () => {
    const result = validateConfigPatch({
      repos,
      scheduler: { chatId: "c1", userId: "u1" },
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

  test("有定时任务必须有 scheduler 身份", () => {
    const result = validateConfigPatch({
      repos,
      scheduler: { chatId: "", userId: "" },
      schedules: [{ id: "nightly", cron: "0 3 * * *", prompt: "跑回归", enabled: true }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("scheduler.chatId 与 scheduler.userId");
  });

  test("白名单引用不存在的仓库与空启用列表都报错", () => {
    const missing = validateConfigPatch({ repos, whitelist: { users: [], repos: ["nope"] } });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors.join("\n")).toContain("whitelist.repos 里的仓库不在 repos 列表：nope");

    const empty = validateConfigPatch({ repos, whitelist: { users: [], repos: [] } });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors.join("\n")).toContain("至少要启用一个仓库");
  });

  test("whitelist 与 schedules 需要和 repos 一起提交", () => {
    const whitelist = validateConfigPatch({ whitelist: { users: ["u1"], repos: [] }, worker });
    expect(whitelist.ok).toBe(false);
    if (!whitelist.ok) expect(whitelist.errors.join("\n")).toContain("whitelist 需要和 repos 一起提交");

    const schedules = validateConfigPatch({ schedules: [], worker });
    expect(schedules.ok).toBe(false);
    if (!schedules.ok) expect(schedules.errors.join("\n")).toContain("schedules 需要和 repos 一起提交");
  });

  test("未知键报错，拼错的字段不会被静默忽略", () => {
    const result = validateConfigPatch({
      worker: { ...worker, timeout: 10 },
      repos,
      web: { enabled: true, port: 9000, tokenEnv: "T", userId: "u", chatId: "c", wrong: 1 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("worker.timeout 不是可编辑字段");
    expect(text).toContain("web.wrong 不是可编辑字段");
  });

  test("端口、保留天数与 GitHub 轮询间隔有范围", () => {
    const result = validateConfigPatch({
      web: { enabled: true, port: 0, tokenEnv: "T", userId: "u", chatId: "c" },
      webhook: { enabled: false, port: 70_000, tokenEnv: "W", chatId: "c", userId: "u" },
      github: { enabled: true, intervalSec: 5, tokenEnv: "GH_TOKEN", review: { enabled: false }, repos: [] },
      retentionDays: 4000,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("web.port 必须是 1..65535");
    expect(text).toContain("webhook.port 必须是 1..65535");
    expect(text).toContain("github.intervalSec 必须是 10..86400");
    expect(text).toContain("retentionDays 必须是 0..3650");
  });

  test("渠道与凭据字段只接受环境变量名", () => {
    const result = validateConfigPatch({
      channels: { cli: true, telegram: { enabled: true, tokenEnv: "bad name", proxy: "" } },
      github: {
        enabled: false,
        intervalSec: 120,
        tokenEnv: "GH TOKEN",
        review: { enabled: false },
        repos: [{ repo: "owner/repo", chatId: "c", userId: "u" }],
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("channels.telegram.tokenEnv");
    expect(text).toContain("github.tokenEnv");
  });

  test("GitHub 仓库必须是 owner/repo 且有归属身份", () => {
    const result = validateConfigPatch({
      github: {
        enabled: true,
        intervalSec: 120,
        tokenEnv: "GH_TOKEN",
        review: { enabled: true },
        repos: [{ repo: "nope", chatId: "", userId: "" }],
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("github.repos[0].repo 必须形如 owner/repo");
    expect(text).toContain("github.repos[0].chatId 不能为空");
    expect(text).toContain("github.repos[0].userId 不能为空");
  });

  test("主动发现：启用关键词与探针时检查必要字段", () => {
    const result = validateConfigPatch({
      proactive: {
        keywords: { enabled: true, words: [], cooldownSec: 600 },
        probe: { enabled: true, command: "", intervalSec: 300, cooldownSec: 1800, chatId: "", userId: "" },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = result.errors.join("\n");
    expect(text).toContain("proactive.keywords.words 启用时至少要有一个关键词");
    expect(text).toContain("proactive.probe.command 启用时不能为空");
    expect(text).toContain("proactive.probe.chatId 启用时不能为空");
    expect(text).toContain("proactive.probe.userId 启用时不能为空");
  });

  test("非对象补丁与结构缺失都报错", () => {
    expect(validateConfigPatch([]).ok).toBe(false);
    expect(validateConfigPatch(null).ok).toBe(false);
    const result = validateConfigPatch({ repos: "x", schedules: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain("repos 必须是数组");
      expect(result.errors).toContain("schedules 必须是数组");
    }
  });

  test("空仓库与空定时任务合法", () => {
    const result = validateConfigPatch({ repos: [], whitelist: { users: [], repos: [] }, worker, schedules: [] });
    expect(result.ok).toBe(true);
  });
});

describe("配置投影与保存", () => {
  let dir: string;
  let file: string;
  let repo: string;
  let patch: ConfigPatch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pisa-config-"));
    file = join(dir, "pisa.config.json");
    repo = makeRepo();
    patch = {
      repos: [{ alias: "demo", path: repo, baseBranch: "main" }],
      whitelist: { users: ["u1"], repos: ["demo"] },
      worker: { adapter: "omp", command: "omp", concurrency: 3, timeoutSec: 1800, verifyTimeoutSec: 600, envAllow: ["PATH"] },
      schedules: [],
    };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  test("文件不存在时投影回落默认值", () => {
    const view = editableConfig(file);
    expect(view.path).toBe(file);
    expect(view.trigger).toBe("/pisa");
    expect(view.repos).toEqual([]);
    expect(view.schedules).toEqual([]);
    expect(view.activeRepo).toBeNull();
    expect(view.worker.adapter).toBe("omp");
    expect(view.worker.concurrency).toBe(2);
    expect(view.worker.verifyTimeoutSec).toBe(600);
    expect(view.worker.envAllow.length).toBeGreaterThan(0);
    expect(view.delivery.commitName).toBe("pisa");
    expect(view.delivery.timeoutSec).toBe(300);
    expect(view.channels.cli).toBe(true);
    expect(view.web.port).toBe(8787);
    expect(view.webhook.port).toBe(8799);
    expect(view.github.intervalSec).toBe(120);
    expect(view.retentionDays).toBe(30);
    expect(view.schedulerConfigured).toBe(false);
  });

  test("投影读原始值，不锚定相对路径，并标出启用仓库", () => {
    writeFileSync(
      file,
      JSON.stringify({
        trigger: "!do",
        whitelist: { users: ["u1"], repos: ["demo"] },
        repos: [{ alias: "demo", path: "../demo", remote: "upstream", baseBranch: "main" }],
        worker: { adapter: "codex", command: "codex", concurrency: 4, timeoutSec: 900, verifyTimeoutSec: 300, extraArgs: ["--yolo"], envAllow: ["PATH"] },
        schedules: [{ id: "n", cron: "0 3 * * *", prompt: "做事", repo: "demo", enabled: false }],
        scheduler: { chatId: "c1", userId: "u1" },
        delivery: { push: true, pr: true, commitName: "bot", commitEmail: "bot@example.com" },
        retentionDays: 7,
      }),
    );
    const view = editableConfig(file);
    expect(view.trigger).toBe("!do");
    expect(view.repos[0]!.path).toBe("../demo");
    expect(view.repos[0]!.enabled).toBe(true);
    expect(view.repos[0]!.gitRepo).toBe(false);
    expect(view.activeRepo).toMatchObject({ alias: "demo", path: "../demo", baseBranch: "main", gitRepo: false });
    expect(view.worker).toEqual({
      adapter: "codex",
      command: "codex",
      concurrency: 4,
      timeoutSec: 900,
      verifyTimeoutSec: 300,
      envAllow: ["PATH"],
      extraArgs: ["--yolo"],
    });
    expect(view.schedules).toEqual([{ id: "n", cron: "0 3 * * *", prompt: "做事", repo: "demo", enabled: false }]);
    expect(view.schedulerConfigured).toBe(true);
    expect(view.delivery).toEqual({ push: true, pr: true, commitName: "bot", commitEmail: "bot@example.com", timeoutSec: 300 });
    expect(view.retentionDays).toBe(7);
  });

  test("保存只覆盖补丁段，保留其余配置与 worker 扩展字段", () => {
    const original = {
      stateDir: "/var/pisa",
      repos: [{ alias: "old", path: "/old" }],
      whitelist: { users: ["u1"], repos: ["old"] },
      worker: {
        adapter: "omp",
        command: "omp",
        concurrency: 1,
        timeoutSec: 60,
        extraArgs: ["--x"],
        envAllow: ["PATH"],
        idleTimeoutSec: 900,
        capabilities: { default: { readDirs: ["/tmp"] } },
      },
      triggers: { http: { enabled: true, port: 8790 } },
      policy: { sources: { telegram: { accept: "auto" } } },
      web: { enabled: true, port: 8787 },
    };
    writeFileSync(file, JSON.stringify(original));

    saveConfigPatch(file, { ...patch, trigger: "!go", delivery: { push: true, pr: false, commitName: "p", commitEmail: "p@localhost", timeoutSec: 600 } });

    const saved = readRaw(file);
    expect(saved.trigger).toBe("!go");
    expect(saved.repos).toEqual([{ alias: "demo", path: repo, baseBranch: "main" }]);
    expect(saved.whitelist).toEqual({ users: ["u1"], repos: ["demo"] });
    expect(saved.worker).toEqual({
      adapter: "omp",
      command: "omp",
      concurrency: 3,
      timeoutSec: 1800,
      verifyTimeoutSec: 600,
      extraArgs: ["--x"],
      envAllow: ["PATH"],
      idleTimeoutSec: 900,
      capabilities: { default: { readDirs: ["/tmp"] } },
    });
    expect(saved.delivery).toEqual({ push: true, pr: false, commitName: "p", commitEmail: "p@localhost", timeoutSec: 600 });
    expect(saved.triggers).toEqual(original.triggers);
    expect(saved.policy).toEqual(original.policy);
    expect(saved.stateDir).toBe("/var/pisa");
    expect(saved.web).toEqual({ enabled: true, port: 8787 });
  });

  test("旧补丁没有 whitelist 时，非空名单跟着新别名走", () => {
    writeFileSync(file, JSON.stringify({ whitelist: { users: ["u1"], repos: ["old"] } }));
    saveConfigPatch(file, patch);
    expect(readRaw(file).whitelist).toEqual({ users: ["u1"], repos: ["demo"] });
  });

  test("空白名单保持原样，保存配置不顺手放行仓库", () => {
    writeFileSync(file, JSON.stringify({ whitelist: { users: [], repos: [] } }));
    const legacy = { repos: patch.repos, worker: patch.worker, schedules: patch.schedules };
    saveConfigPatch(file, legacy);
    expect(readRaw(file).whitelist).toEqual({ users: [], repos: [] });
  });

  test("保存前把原文件备份为 .bak", () => {
    writeFileSync(file, JSON.stringify({ trigger: "/old", stateDir: "/var/pisa" }));
    const before = readFileSync(file, "utf8");
    saveConfigPatch(file, patch);
    expect(readFileSync(backupPath(file), "utf8")).toBe(before);
    expect(readRaw(file).trigger).toBe("/old");
  });

  test("保存后不留临时文件，且能再次读回同一份", () => {
    saveConfigPatch(file, patch);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const view = editableConfig(file);
    expect(view.repos.map((r) => r.alias)).toEqual(["demo"]);
    expect(view.repos[0]!.enabled).toBe(true);
    expect(view.repos[0]!.gitRepo).toBe(true);
    expect(view.worker.concurrency).toBe(3);
    expect(view.schedules).toEqual([]);
  });

  test("写失败不覆盖原文件", () => {
    writeFileSync(file, JSON.stringify({ trigger: "/old" }));
    const before = readFileSync(file, "utf8");
    // 让临时文件路径被目录占住：写临时文件就会失败
    mkdirSync(`${file}.tmp`);
    expect(() => saveConfigPatch(file, patch)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(backupPath(file))).toBe(false);
  });

  test("配置文件不是合法 JSON 时拒绝读取与保存", () => {
    writeFileSync(file, "{ broken");
    expect(() => editableConfig(file)).toThrow("不是合法 JSON");
    expect(() => saveConfigPatch(file, patch)).toThrow("不是合法 JSON");
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });

  test.skipIf(process.getuid?.() === 0)("备份写不进时不改原文件", () => {
    writeFileSync(file, JSON.stringify({ trigger: "/old" }));
    const before = readFileSync(file, "utf8");
    chmodSync(dir, 0o500);
    try {
      expect(() => saveConfigPatch(file, patch)).toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
