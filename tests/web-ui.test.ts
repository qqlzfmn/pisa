import { describe, expect, test } from "bun:test";
import { stageText } from "../src/stage";
import { taskJson } from "../src/status";
import { QUEUE_PRIORITIES, type Task } from "../src/types";
import { WEB_UI } from "../src/web-ui";
import { createUiDocument, type UiDocument, type UiNode } from "./ui-dom";

const PAYLOAD = '<img src=x onerror=alert(1)>';
const NOW = Date.parse("2026-11-28T10:00:00Z");

/** 页面里的 `value instanceof Node` 只用来区分节点与文本，这里按结构判定 */
const FakeNode = class {
  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === "object" && value !== null && "tag" in value;
  }
};

/** 页面脚本的 fetch 桩全是立即 resolve 的 Promise，逐轮让出微任务直到渲染完成 */
async function settle(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 100 && !ready(); round += 1) await Promise.resolve();
  expect(ready()).toBe(true);
}

/** 按 WEB_UI 的 id 属性建出页面骨架：标签用原文，脚本只取 id 与少数属性 */
function bootstrap(doc: UiDocument): Map<string, UiNode> {
  const byId = new Map<string, UiNode>();
  for (const match of WEB_UI.matchAll(/<([a-z]+)[^>]*\sid="([^"]+)"/g)) {
    const tag = match[1]!;
    const id = match[2]!;
    if (byId.has(id)) continue;
    const node = doc.createElement(tag);
    node.attrs.id = id;
    doc.body.appendChild(node);
    byId.set(id, node);
  }
  return byId;
}

interface Harness {
  doc: UiDocument;
  byId: Map<string, UiNode>;
  task: Task;
  repos: string[];
}

function start(): Harness {
  const doc = createUiDocument();
  const byId = bootstrap(doc);

  const task: Task = {
    id: "t_smoke",
    source: "web",
    channel: "web",
    chatId: "web",
    requester: "tester",
    repo: "pisa",
    prompt: PAYLOAD,
    status: "running",
    branch: null,
    prUrl: null,
    sessionId: null,
    baseRef: "main",
    context: null,
    replyPr: null,
    replyIssue: null,
    replyRepo: null,
    summary: null,
    error: null,
    createdAt: NOW,
    startedAt: NOW,
    endedAt: null,
    cancelRequested: false,
    queuePriority: "normal",
  };
  const repos = ["pisa"];
  // 与 /api/tasks 相同的投影：阶段和标签由 status.ts 派生，页面只负责展示
  const projected = { ...taskJson(task, NOW), statusLabel: "运行中" };

  const board = {
    daemon: { alive: true, ageMs: null },
    counts: { running: 1, queued: 0, paused: 0 },
    running: [projected],
    queued: [],
    finished: [],
    repos,
  };
  const detail = { task: projected, effects: [], logTail: [PAYLOAD] };
  const metrics = {
    hours: 24,
    summary: { finished: 0, succeeded: 0, failed: 0, successRate: null, p50Ms: null, p95Ms: null },
    buckets: [],
    repos: [],
  };
  const service = {
    service: {
      web: { port: 8787, uptimeSec: 0, pid: 1 },
      daemon: { alive: true, ageMs: null },
      executor: { paused: false },
      supervised: false,
      commands: { start: "start", stop: "stop", restart: "restart" },
      note: "",
    },
  };
  const improve = { improve: { state: "paused", rounds: 0, intervalSec: 60 } };

  const fetchStub = async (path: string) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (path === "/api/tasks") return board;
      if (path.startsWith("/api/tasks/")) return detail;
      if (path.startsWith("/api/metrics")) return metrics;
      if (path === "/api/service") return service;
      if (path === "/api/improve") return improve;
      return { repos: [] };
    },
  });

  const script = WEB_UI.slice(WEB_UI.indexOf("<script>") + "<script>".length, WEB_UI.lastIndexOf("</script>"));
  const run = new Function("document", "fetch", "setInterval", "confirm", "Node", script) as (
    document: UiDocument,
    fetch: typeof fetchStub,
    setInterval: () => number,
    confirm: () => boolean,
    Node: typeof FakeNode,
  ) => void;
  run(doc, fetchStub, () => 0, () => false, FakeNode);
  return { doc, byId, task, repos };
}

async function openTaskLog(doc: UiDocument): Promise<void> {
  await settle(() => doc.getElementById("rows-running")!.querySelector("tr") !== null);
  const log = doc
    .getElementById("rows-running")!
    .querySelectorAll("button")
    .find((button) => button.textContent === "日志");
  expect(log).toBeDefined();
  log!.dispatch("click");
  await settle(() => doc.getElementById("detail")!.querySelector("pre") !== null);
}

describe("控制台主页渲染", () => {
  test("恶意 prompt 与日志按文本渲染，不产生节点", async () => {
    const { doc } = start();
    await openTaskLog(doc);

    expect(doc.body.querySelector("img")).toBeNull();
    expect(doc.body.querySelector("script")).toBeNull();
    expect(doc.body.querySelector("[onerror]")).toBeNull();

    // 列表 prompt 与详情 prompt/日志三处都逐字包含同一串
    expect(doc.body.querySelector(".prompt")?.textContent).toBe(PAYLOAD);
    const pres = doc.body.querySelectorAll("pre").map((node) => node.textContent);
    expect(pres.filter((text) => text === PAYLOAD)).toHaveLength(2);
  });

  test("阶段标签与 src/stage.ts 对同一任务一致，下拉取自共享常量", async () => {
    const { doc, byId, task, repos } = start();
    await openTaskLog(doc);

    const rendered = doc.body.querySelectorAll("span").map((node) => node.textContent);
    expect(rendered).toContain(stageText(task));

    expect(byId.get("repo")!.options.map((option) => option.value)).toEqual(repos);

    const priority = doc.body
      .querySelectorAll("select")
      .find((select) => select.options.some((option) => option.value === QUEUE_PRIORITIES[0]));
    expect(priority?.options.map((option) => option.value)).toEqual([...QUEUE_PRIORITIES]);
    expect(priority?.value).toBe("normal");
  });
});
