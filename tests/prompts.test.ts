import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PROMPTS,
  PROMPT_KEYS,
  composeWorkerPrompt,
  formatPrompts,
  loadPrompts,
  parsePrompts,
  promptsLabel,
  type Prompts,
} from "../src/prompts";
import { getAdapter } from "../src/adapters";
import { buildReviewPrompt, REVIEW_DIFF_MAX } from "../src/pr-review";
import { loadConfig, type Config } from "../src/config";
import { Router } from "../src/router";
import { Store } from "../src/store";
import { GitDeliverer } from "../src/deliver";
import type { ChannelAdapter, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import type { OpenPr } from "../src/github";

const OVERRIDE = {
  version: "team-1",
  segments: {
    "worker.base": "你是 family 的 Worker，任务号 {taskId}。",
    "review.rules": "## 要求\n- 只按团队规范评审。",
  },
};

function promptsWith(segments: Record<string, string>, version = "team-1"): Prompts {
  return parsePrompts({ version, segments }, "/tmp/prompts.json");
}

describe("提示词加载", () => {
  test("没有覆盖文件：全部内置于，版本为 builtin", () => {
    expect(BUILTIN_PROMPTS.overridden).toEqual([]);
    expect(BUILTIN_PROMPTS.version).toBe("builtin");
    expect(BUILTIN_PROMPTS.path).toBeNull();
    expect(BUILTIN_PROMPTS.texts["worker.base"]).toContain("pisa 的 Worker");
    expect(PROMPT_KEYS.every((key) => BUILTIN_PROMPTS.texts[key].length > 0)).toBe(true);
  });

  test("部分覆盖：只替换指定段落，其余回退内置正文", () => {
    const prompts = promptsWith(OVERRIDE.segments);
    expect(prompts.version).toBe("team-1");
    expect(prompts.overridden).toEqual(["worker.base", "review.rules"]);
    expect(prompts.texts["worker.base"]).toContain("family");
    expect(prompts.texts["worker.task"]).toBe(BUILTIN_PROMPTS.texts["worker.task"]);
    expect(promptsLabel(prompts)).toMatch(/^team-1@[0-9a-f]{8}$/);
  });

  test("版本或正文任一变化都会换内容摘要", () => {
    const a = promptsWith({ "worker.base": "甲" }, "1");
    const b = promptsWith({ "worker.base": "甲" }, "2");
    const c = promptsWith({ "worker.base": "乙" }, "1");
    expect(a.hash).not.toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
  });

  test("空 segments 合法：保留文件版本号，正文仍用内置", () => {
    const prompts = parsePrompts({ version: "1", segments: {} }, "/tmp/p.json");
    expect(prompts.version).toBe("1");
    expect(prompts.overridden).toEqual([]);
    expect(prompts.texts).toEqual(BUILTIN_PROMPTS.texts);
  });

  test("配置文件同级的 prompts/prompts.json 在启动时加载", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-prompts-"));
    try {
      writeFileSync(join(dir, "pisa.config.json"), JSON.stringify({ trigger: "/pisa" }));
      mkdirSync(join(dir, "prompts"));
      writeFileSync(join(dir, "prompts", "prompts.json"), JSON.stringify(OVERRIDE));
      const cfg = loadConfig(join(dir, "pisa.config.json"));
      expect(cfg.prompts?.version).toBe("team-1");
      expect(cfg.prompts?.texts["worker.base"]).toContain("family");
      expect(loadPrompts(join(dir, "pisa.config.json")).path).toBe(join(dir, "prompts", "prompts.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("非法覆盖在启动时报错而不是静默回退", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-prompts-bad-"));
    try {
      const file = join(dir, "pisa.config.json");
      writeFileSync(file, "{}");
      mkdirSync(join(dir, "prompts"));
      const target = join(dir, "prompts", "prompts.json");
      const cases: Array<[unknown, RegExp]> = [
        [{ version: "1", segments: { "worker.nope": "x" } }, /未知段落键 worker\.nope/],
        [{ version: "1", extra: true }, /未知键 extra/],
        [{ segments: {} }, /version 必须是非空字符串/],
        [{ version: "  ", segments: {} }, /version 必须是非空字符串/],
        [{ version: "1", segments: { "worker.base": "" } }, /段落 worker\.base 必须是非空字符串/],
        [{ version: "1", segments: { "worker.base": 42 } }, /段落 worker\.base 必须是非空字符串/],
        [{ version: "1", segments: [] }, /segments 必须是对象/],
        [[], /顶层必须是对象/],
      ];
      for (const [raw, message] of cases) {
        writeFileSync(target, JSON.stringify(raw));
        expect(() => loadConfig(file)).toThrow(message);
      }
      writeFileSync(target, "{not json");
      expect(() => loadConfig(file)).toThrow(/JSON 无法解析/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Worker 提示词组合", () => {
  test("顺序固定：抬头 → 恢复 → 上下文 → 任务 → 约束", () => {
    const text = composeWorkerPrompt(BUILTIN_PROMPTS, {
      taskId: "t_1",
      prompt: "修登录",
      context: "上一轮改了鉴权",
      resume: true,
    });
    const at = (needle: string) => text.indexOf(needle);
    expect(at("你是 pisa 的 Worker")).toBe(0);
    expect(at("## 恢复执行")).toBeGreaterThan(at("你是 pisa 的 Worker"));
    expect(at("## 上一轮上下文")).toBeGreaterThan(at("## 恢复执行"));
    expect(at("## 任务")).toBeGreaterThan(at("## 上一轮上下文"));
    expect(at("## 约束")).toBeGreaterThan(at("## 任务"));
    expect(text.endsWith("直接给结论")).toBe(true);
  });

  test("新任务不带恢复段；没有上下文时不注入空段", () => {
    const text = composeWorkerPrompt(BUILTIN_PROMPTS, { taskId: "t_1", prompt: "修登录" });
    expect(text).not.toContain("## 恢复执行");
    expect(text).not.toContain("上一轮上下文");
    expect(text).toContain("## 任务\n修登录");
  });

  test("覆盖只作用于对应段落，占位符被替换", () => {
    const prompts = promptsWith({
      "worker.base": "团队 {taskId}\n第二行",
      "worker.constraints": "## 约束\n- 只做团队要求",
    });
    const text = composeWorkerPrompt(prompts, { taskId: "t_9", prompt: "改首页" });
    expect(text).toBe(
      [
        "团队 t_9\n第二行",
        BUILTIN_PROMPTS.texts["worker.task"].replace("{task}", "改首页"),
        "## 约束\n- 只做团队要求",
      ].join("\n\n"),
    );
  });

  test("WorkerAdapter 用传入的提示词组装 -p 参数", () => {
    const task = sampleTask();
    const prompts = promptsWith({ "worker.base": "自定义抬头 {taskId}" });
    const args = getAdapter("omp").buildArgs({
      task,
      workdir: "/tmp/wt",
      extensionPath: "/tmp/ext.ts",
      progressFile: "/tmp/p.jsonl",
      cfg: { adapter: "omp", command: "omp", timeoutSec: 60, extraArgs: [], concurrency: 1 },
      prompts,
    });
    expect(args[args.indexOf("-p") + 1]).toStartWith("自定义抬头 t_1");
  });
});

describe("评审提示词", () => {
  const pr: OpenPr = {
    number: 7,
    head: "feat",
    headSha: "abc123",
    title: "加登录",
    baseRefName: "main",
    url: "https://github.com/o/r/pull/7",
  };

  test("默认正文顺序：抬头 → 评审标准 → Diff", () => {
    const text = buildReviewPrompt("o/r", pr, "diff --git a/a b/a\n+1\n");
    expect(text).toStartWith("评审 PR o/r#7：加登录");
    expect(text).toContain("- 基线：main ← feat @ abc123");
    expect(text.indexOf("## 要求")).toBeLessThan(text.indexOf("## Diff"));
    expect(text).toContain("+1");
    expect(text.endsWith("```")).toBe(true);
  });

  test("覆盖评审标准：抬头与 diff 围栏保持内置组合", () => {
    const text = buildReviewPrompt("o/r", pr, "+1\n", promptsWith(OVERRIDE.segments));
    expect(text).toContain("只按团队规范评审");
    expect(text).not.toContain("五个方面评审");
    expect(text).toContain("评审 PR o/r#7：加登录");
    expect(text.endsWith("```")).toBe(true);
  });

  test("diff 超长仍按旧规则截断", () => {
    const long = "x".repeat(REVIEW_DIFF_MAX + 10);
    const text = buildReviewPrompt("o/r", pr, long);
    expect(text).toContain("diff 过长，已截断 10 字符");
  });
});

describe("/pisa prompts", () => {
  test("列出版本、覆盖来源与每段首行", () => {
    const prompts = promptsWith(OVERRIDE.segments);
    const text = formatPrompts(prompts);
    expect(text).toContain(`版本 ${promptsLabel(prompts)} · 覆盖 2/${PROMPT_KEYS.length} 段`);
    expect(text).toContain("/tmp/prompts.json");
    expect(text).toContain("worker.base · 覆盖 · 你是 family 的 Worker");
    expect(text).toContain("worker.task · 内置 · ## 任务");
    expect(text).toContain("用 /pisa prompts diff");
  });

  test("diff 输出覆盖段的行级差异", () => {
    const text = formatPrompts(promptsWith(OVERRIDE.segments), "diff worker.base");
    expect(text).toContain("--- 内置 worker.base");
    expect(text).toContain("+++ 覆盖 worker.base");
    expect(text).toContain("-你是 pisa 的 Worker，任务号 {taskId}。");
    expect(text).toContain("+你是 family 的 Worker，任务号 {taskId}。");
  });

  test("未覆盖、未知键与无覆盖都有明确说明", () => {
    expect(formatPrompts(BUILTIN_PROMPTS, "diff")).toContain("没有覆盖段落");
    expect(formatPrompts(BUILTIN_PROMPTS, "diff worker.base")).toContain("使用内置正文，没有覆盖");
    const unknown = formatPrompts(BUILTIN_PROMPTS, "diff nope.key");
    expect(unknown).toContain("未知提示词段落：nope.key");
    expect(unknown).toContain(PROMPT_KEYS.join("、"));
    expect(formatPrompts(BUILTIN_PROMPTS, "bogus")).toBe("用法：/pisa prompts [diff [键]]");
  });
});

const sampleTask = (): Task => ({
  id: "t_1",
  source: "test",
  channel: "cli",
  chatId: "c1",
  requester: "u1",
  repo: "demo",
  prompt: "修登录",
  status: "queued",
  branch: null,
  prUrl: null,
  sessionId: null,
  baseRef: null,
  context: null,
  replyPr: null,
  replyIssue: null,
  replyRepo: null,
  mode: "work",
  priority: "normal",
  queuePriority: "normal",
  summary: null,
  error: null,
  createdAt: 0,
  startedAt: null,
  endedAt: null,
  cancelRequested: false,
});

class FakeChannel implements ChannelAdapter {
  name = "fake";
  sent: string[] = [];
  async start(): Promise<void> {}
  async send(_chatId: string, text: string): Promise<{ messageId: string }> {
    this.sent.push(text);
    return { messageId: String(this.sent.length) };
  }
  async stop(): Promise<void> {}
}

const okWorker: WorkerRunner = {
  async run(): Promise<WorkerResult> {
    return { ok: true, summary: "ok", exitCode: 0 };
  },
};

describe("Router 提示词命令", () => {
  let store: Store;
  let channel: FakeChannel;

  beforeEach(() => {
    store = new Store(":memory:");
    channel = new FakeChannel();
  });

  afterEach(() => store.close());

  function build(prompts: Prompts): Router {
    const cfg: Config = {
      trigger: "/pisa",
      dmWithoutTrigger: true,
      whitelist: { users: ["u1"], repos: [] },
      repos: [],
      worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
      delivery: { push: false, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
      channels: { cli: true },
      prompts,
      stateDir: join(tmpdir(), "pisa-prompts-state"),
    };
    return new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel });
  }

  test("/pisa prompts 查看版本，/pisa prompts diff 查看差异", async () => {
    const router = build(promptsWith(OVERRIDE.segments));
    await router.handle({ eventId: "e1", channel: "cli", chatId: "c1", userId: "u1", text: "/pisa prompts" });
    expect(channel.sent[0]).toContain(`覆盖 2/${PROMPT_KEYS.length} 段`);
    expect(channel.sent[0]).toContain("worker.base · 覆盖");

    await router.handle({ eventId: "e2", channel: "cli", chatId: "c1", userId: "u1", text: "/pisa prompts diff" });
    expect(channel.sent[1]).toContain("-你是 pisa 的 Worker");
    expect(channel.sent[1]).toContain("+你是 family 的 Worker");
  });

  test("私聊直接发 /prompts 也能查看", async () => {
    const router = build(BUILTIN_PROMPTS);
    await router.handle({ eventId: "e3", channel: "cli", chatId: "c1", userId: "u1", text: "/prompts", isDirect: true });
    expect(channel.sent[0]).toContain("全部使用内置正文");
  });
});
