import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store";
import { Router } from "../src/router";
import { GitDeliverer } from "../src/deliver";
import { parseCommand, type Config } from "../src/config";
import type { ChannelAdapter, IncomingMessage, Task, WorkerResult } from "../src/types";
import type { WorkerRunner } from "../src/worker";
import { buildPrompt } from "../src/adapters";
import { buildReviewPrompt } from "../src/pr-review";
import { builtinPrompts, lineDiff, loadPrompts, PromptConfigError } from "../src/prompts";
import type { OpenPr } from "../src/github";

const task: Task = {
  id: "t_1",
  source: "test",
  channel: "cli",
  chatId: "c1",
  requester: "u1",
  repo: "demo",
  prompt: "修一下登录",
  status: "queued",
  branch: null,
  prUrl: null,
  sessionId: null,
  baseRef: null,
  context: null,
  replyPr: null,
  replyIssue: null,
  replyRepo: null,
  summary: null,
  error: null,
  createdAt: 0,
  startedAt: null,
  endedAt: null,
  cancelRequested: false,
};

const PR: OpenPr = {
  number: 7,
  head: "feat",
  headSha: "abc123",
  title: "加登录",
  baseRefName: "main",
  url: "https://github.com/o/r/pull/7",
};

describe("内置提示词", () => {
  test("加载 prompts/ 并带版本号", () => {
    const prompts = loadPrompts();
    expect(prompts.builtinVersion).toBeGreaterThanOrEqual(1);
    expect(prompts.version).toBe(prompts.builtinVersion);
    expect(prompts.overrideVersion).toBeNull();
    expect(prompts.templateKeys).toEqual(["worker", "review"]);
  });

  test("Worker 提示词按模板顺序拼接，段落之间空一行", () => {
    const prompt = buildPrompt(task);
    const role = prompt.indexOf("你是 pisa 的 Worker");
    const taskAt = prompt.indexOf("## 任务");
    const constraintsAt = prompt.indexOf("## 约束");
    expect(role).toBeGreaterThanOrEqual(0);
    expect(taskAt).toBeGreaterThan(role);
    expect(constraintsAt).toBeGreaterThan(taskAt);
    expect(prompt).toContain("修一下登录");
    expect(prompt).not.toContain("## 恢复执行");
    expect(prompt).not.toContain("## 上一轮上下文");
    expect(prompt).toContain("。\n\n## 任务");
  });

  test("恢复与上下文段落按 when 变量出现", () => {
    const prompt = buildPrompt({ ...task, context: "上一轮改了登录页" }, { resume: true });
    expect(prompt).toContain("## 恢复执行");
    expect(prompt).toContain("## 上一轮上下文");
    expect(prompt.indexOf("## 恢复执行")).toBeLessThan(prompt.indexOf("## 上一轮上下文"));
    expect(prompt.indexOf("## 上一轮上下文")).toBeLessThan(prompt.indexOf("## 任务"));
  });

  test("评审提示词保留围栏与评审标准", () => {
    const prompt = buildReviewPrompt("o/r", PR, "diff --git a/a.ts b/a.ts\n+const x = 1;\n");
    expect(prompt).toContain("评审 PR o/r#7：加登录");
    expect(prompt).toContain("## 要求");
    expect(prompt).toContain("abc123");
    expect(prompt).toContain("\n```diff\n");
    expect(prompt.endsWith("\n```")).toBe(true);
  });
});

describe("配置覆盖", () => {
  test("替换段落正文，未覆盖的段落回退内置", () => {
    const prompts = loadPrompts({
      version: 3,
      blocks: { "worker.constraints": "## 约束\n- 团队规则：先写测试" },
    });
    const prompt = buildPrompt(task, { prompts });
    expect(prompt).toContain("团队规则：先写测试");
    expect(prompt).not.toContain("禁止 sudo");
    // 其它段落仍是内置
    expect(prompt).toContain("你是 pisa 的 Worker");
    expect(prompt).toContain("## 任务");
    expect(prompts.version).toBe(3);
    expect(prompts.overrideVersion).toBe(3);
    expect(prompts.overriddenBlocks).toEqual(["worker.constraints"]);
  });

  test("按仓库定制评审标准", () => {
    const prompts = loadPrompts({
      version: 2,
      blocks: { "review.requirements": "## 要求\n- 只评审 src/ 下的改动，必须指出缺失的测试。" },
    });
    const prompt = buildReviewPrompt("o/r", PR, "diff\n", prompts);
    expect(prompt).toContain("只评审 src/ 下的改动");
    expect(prompt).not.toContain("从正确性、回归风险");
  });

  test("模板顺序可覆盖，组合顺序随之改变", () => {
    const prompts = loadPrompts({
      version: 4,
      templates: { worker: ["worker.task", "worker.role"] },
    });
    const prompt = prompts.render("worker", { taskId: "t_1", prompt: "修登录", resume: false, context: "" });
    expect(prompt.startsWith("## 任务")).toBe(true);
    expect(prompt.indexOf("## 任务")).toBeLessThan(prompt.indexOf("你是 pisa 的 Worker"));
    expect(prompts.overriddenTemplates).toEqual(["worker"]);
  });
});

describe("非法覆盖被拒绝", () => {
  test("未知段落键", () => {
    expect(() => loadPrompts({ version: 1, blocks: { "worker.nope": "x" } })).toThrow(PromptConfigError);
    expect(() => loadPrompts({ version: 1, blocks: { "worker.nope": "x" } })).toThrow(/未知提示词段落 "worker.nope"/);
  });

  test("未知模板键", () => {
    expect(() => loadPrompts({ version: 1, templates: { nope: ["worker.role"] } })).toThrow(/未知提示词模板 "nope"/);
  });

  test("覆盖里的未知顶层键", () => {
    expect(() => loadPrompts({ version: 1, extra: true } as never)).toThrow(/未知键 prompts.extra/);
  });

  test("覆盖缺少版本号", () => {
    expect(() => loadPrompts({ blocks: { "worker.role": "你好" } })).toThrow(/必须声明 prompts.version/);
  });

  test("模板引用不存在的段落", () => {
    expect(() => loadPrompts({ version: 1, templates: { worker: ["worker.role", "worker.nope"] } })).toThrow(
      /引用了不存在的段落 "worker.nope"/,
    );
  });

  test("模板为空或重复段落", () => {
    expect(() => loadPrompts({ version: 1, templates: { worker: [] } })).toThrow(/没有任何段落/);
    expect(() => loadPrompts({ version: 1, templates: { worker: ["worker.role", "worker.role"] } })).toThrow(
      /段落有重复/,
    );
  });

  test("段落正文为空或类型不对", () => {
    expect(() => loadPrompts({ version: 1, blocks: { "worker.role": "  " } })).toThrow(/必须是非空字符串/);
    expect(() => loadPrompts({ version: 1, blocks: { "worker.role": 1 } } as never)).toThrow(/必须是非空字符串/);
  });

  test("版本号必须是正整数", () => {
    expect(() => loadPrompts({ version: 0 })).toThrow(/prompts.version/);
    expect(() => loadPrompts({ version: 1.5 })).toThrow(/prompts.version/);
  });

  test("内置文件形状不对时拒绝启动", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-prompts-"));
    try {
      const bad = join(dir, "prompts.json");
      writeFileSync(bad, JSON.stringify({ version: 1, vars: {}, blocks: {}, templates: {}, extra: 1 }));
      expect(() => loadPrompts(undefined, { file: bad })).toThrow(/未知键 prompts.extra/);

      const missing = join(dir, "nope.json");
      expect(() => loadPrompts(undefined, { file: missing })).toThrow(/读取内置提示词失败/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("查看与 diff", () => {
  test("总览带内置版本、覆盖版本与覆盖 diff", () => {
    const prompts = loadPrompts({
      version: 7,
      blocks: { "worker.constraints": "## 约束\n- 团队规则" },
    });
    const text = prompts.format();
    expect(text).toContain("内置 v1 · 覆盖 v7");
    expect(text).toContain("worker.constraints · 约束 · 覆盖");
    expect(text).toContain("- ## 约束");
    expect(text).toContain("+ ## 约束");
    expect(text).toContain("- 团队规则");
    expect(prompts.format("worker")).toContain("模板 worker");
    expect(prompts.format("worker.constraints")).toContain("团队规则");
    expect(prompts.format("nope")).toContain("没有提示词键「nope」");
  });

  test("没有覆盖时明确使用内置", () => {
    const text = loadPrompts().format();
    expect(text).toContain("内置 v1 · （无覆盖）");
    expect(text).toContain("没有覆盖，使用内置提示词。");
  });

  test("逐行 diff 标出删除与新增", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual(["  a", "- b", "+ B", "  c"]);
  });

  test("无覆盖的默认实例可重复获取", () => {
    expect(builtinPrompts()).toBe(builtinPrompts());
  });
});

describe("/pisa prompts 命令", () => {
  class FakeChannel implements ChannelAdapter {
    name = "fake";
    sent: Array<{ chatId: string; text: string }> = [];
    async start(): Promise<void> {}
    async send(chatId: string, text: string): Promise<{ messageId: string }> {
      this.sent.push({ chatId, text });
      return { messageId: String(this.sent.length) };
    }
    async stop(): Promise<void> {}
  }

  const okWorker: WorkerRunner = {
    async run(): Promise<WorkerResult> {
      return { ok: true, summary: "", exitCode: 0 };
    },
  };

  function makeCfg(): Config {
    return {
      trigger: "/pisa",
      dmWithoutTrigger: true,
      whitelist: { users: ["u1"], repos: ["demo"] },
      repos: [],
      worker: { adapter: "omp", command: "noop", timeoutSec: 5, extraArgs: [], concurrency: 1 },
      delivery: { push: false, pr: false, commitName: "pisa", commitEmail: "pisa@localhost" },
      channels: { cli: true },
      prompts: { version: 5, blocks: { "worker.constraints": "## 约束\n- 团队规则" } },
      stateDir: "/tmp/pisa-prompts-test",
    };
  }

  function msg(text: string): IncomingMessage {
    return { eventId: `evt-${Math.random()}`, channel: "fake", chatId: "c1", userId: "u1", text };
  }

  test("解析为 prompts 命令", () => {
    expect(parseCommand("/pisa prompts", "/pisa")).toEqual({ kind: "prompts", body: "" });
    expect(parseCommand("/pisa prompts worker.task", "/pisa")).toEqual({ kind: "prompts", body: "worker.task" });
  });

  test("回执包含版本与覆盖 diff", async () => {
    const cfg = makeCfg();
    const store = new Store(":memory:");
    const channel = new FakeChannel();
    try {
      const router = new Router({ cfg, store, worker: okWorker, deliverer: new GitDeliverer(cfg), channel });
      await router.handle(msg("/pisa prompts"));
      expect(channel.sent).toHaveLength(1);
      const text = channel.sent[0]!.text;
      expect(text).toContain("内置 v1 · 覆盖 v5");
      expect(text).toContain("+ ## 约束");
      expect(text).toContain("团队规则");
    } finally {
      store.close();
    }
  });
});
