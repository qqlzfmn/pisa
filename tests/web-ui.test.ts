import { describe, expect, test } from "bun:test";
import { STAGE_LABEL, stageText, taskStage } from "../src/stage";
import { taskJson } from "../src/status";
import { QUEUE_PRIORITIES, type Task, type TaskStatus } from "../src/types";
import { WEB_UI } from "../src/web-ui";
import { createUiDocument, UiNode, type UiDocument } from "./ui-dom";

/** 恶意串：若被当 HTML 插入，就会变成带 onerror 的 img 节点 */
const PAYLOAD = '<img src=x onerror=alert(1)>';
const REPOS = ["demo", "ops"];
const NOW = 1_700_000_000_000;

/** 与 web.ts 的 STATUS_LABEL 同值的夹具数据；页面只把它当文本，不参与断言 */
const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "排队",
  running: "运行中",
  paused: "已中断",
  succeeded: "成功",
  failed: "失败",
  cancelled: "已取消",
  rewound: "已撤销",
};

const PAGE_SCRIPT = WEB_UI.slice(WEB_UI.indexOf("<script>") + "<script>".length, WEB_UI.lastIndexOf("</script>"));

function makeTask(patch: Partial<Task> & Pick<Task, "id" | "status" | "prompt">): Task {
  return {
    source: "web",
    channel: "web",
    chatId: "web",
    requester: "u1",
    repo: "demo",
    branch: null,
    prUrl: null,
    sessionId: null,
    baseRef: "main",
    context: null,
    replyPr: null,
    replyIssue: null,
    replyRepo: null,
    mode: "work",
    priority: "normal",
    queuePriority: "normal",
    summary: null,
    error: null,
    createdAt: NOW,
    startedAt: NOW,
    endedAt: null,
    cancelRequested: false,
    ...patch,
  };
}

/** 与 web.ts 的 boardTask 同构：taskJson 投影 + 状态中文标签 */
function boardTask(task: Task) {
  return { ...taskJson(task, NOW), statusLabel: STATUS_LABEL[task.status] };
}

interface Fixture {
  running: Task;
  logTail: string[];
  board: unknown;
  detail: unknown;
  metrics: unknown;
  service: unknown;
  improve: unknown;
  repos: unknown;
}

function makeFixture(): Fixture {
  const running = makeTask({ id: "t_running", status: "running", prompt: PAYLOAD });
  const queued = makeTask({ id: "t_queued", status: "queued", prompt: "整理文档" });
  const logTail = ["[web] 收到任务", `[worker] 输出 ${PAYLOAD}`];
  return {
    running,
    logTail,
    board: {
      ok: true,
      daemon: { alive: true, ageMs: 1200 },
      counts: { queued: 1, running: 1, paused: 0, succeeded: 0, failed: 0, cancelled: 0, rewound: 0 },
      total: 2,
      repos: REPOS,
      running: [boardTask(running)],
      queued: [{ ...boardTask(queued), queueReason: "等空闲槽位" }],
      finished: [],
    },
    detail: {
      ok: true,
      task: { ...boardTask(running), queuePriority: "high" },
      effects: [],
      logTail,
    },
    metrics: {
      ok: true,
      hours: 24,
      summary: { finished: 0, succeeded: 0, failed: 0, successRate: null, p50Ms: null, p95Ms: null, durationSamples: 0 },
      buckets: [],
      repos: [],
    },
    service: {
      ok: true,
      service: {
        web: { port: 8787, uptimeSec: 90, pid: 42 },
        daemon: { alive: true, ageMs: 1200 },
        executor: { paused: false },
        supervised: false,
        commands: { start: "pisa start", stop: "pisa stop", restart: "pisa restart" },
        note: "",
      },
    },
    improve: {
      ok: true,
      improve: {
        state: "stopped",
        rounds: 0,
        intervalSec: 3600,
        direction: "",
        lastRunAt: null,
        nextRunAt: null,
        lastTaskId: null,
        lastError: null,
      },
    },
    repos: {
      ok: true,
      repos: REPOS.map((alias) => ({
        alias,
        path: `/tmp/${alias}`,
        baseBranch: "main",
        remote: "",
        enabled: true,
        gitRepo: true,
      })),
    },
  };
}

function apiPayload(data: Fixture, path: string): unknown {
  if (path.startsWith("/api/tasks/")) return data.detail;
  if (path.startsWith("/api/tasks")) return data.board;
  if (path.startsWith("/api/metrics")) return data.metrics;
  if (path.startsWith("/api/service")) return data.service;
  if (path.startsWith("/api/improve")) return data.improve;
  if (path.startsWith("/api/repos")) return data.repos;
  throw new Error(`未预置的接口：${path}`);
}

/** 让脚本里未 await 的加载链（fetch → json → 渲染）跑完；只有微任务，没有定时器 */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** 在最小 DOM 上跑主页脚本；fetch 返回夹具，setInterval 不启动（避免测试挂住） */
async function openPage(): Promise<{ doc: UiDocument; data: Fixture }> {
  const doc = createUiDocument();
  const data = makeFixture();
  const fetchStub = async (path: string) => ({
    ok: true,
    status: 200,
    json: async () => apiPayload(data, path),
  });
  const run = new Function("document", "Node", "fetch", "setInterval", PAGE_SCRIPT);
  run(doc, UiNode, fetchStub, () => 0);
  await settled();
  return { doc, data };
}

function runningRow(doc: UiDocument): UiNode {
  return doc.getElementById("rows-running")!.children[0]!;
}

function clickTaskId(doc: UiDocument): void {
  const button = runningRow(doc).children[0]!.children[0]!;
  button.dispatch("click", { target: button });
}

describe("控制台主页渲染", () => {
  test("恶意 prompt 与日志按文本渲染，不产生 img/script 节点", async () => {
    const { doc, data } = await openPage();
    expect(doc.htmlWrites).toEqual([]);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.querySelector("script")).toBeNull();

    // 第 6 列是内容列：文本逐字保留
    expect(runningRow(doc).children[5]!.textContent).toBe(PAYLOAD);
    expect(doc.body.textContent).toContain(PAYLOAD);

    clickTaskId(doc);
    await settled();
    expect(doc.htmlWrites).toEqual([]);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.querySelector("script")).toBeNull();

    // 详情：Prompt 与日志尾巴各一个 pre，内容与接口给的字符串逐字相同
    const detail = doc.getElementById("detail")!;
    const pres = detail.querySelectorAll("pre");
    expect(pres[0]!.textContent).toBe(PAYLOAD);
    expect(pres[1]!.textContent).toBe(data.logTail.join("\n"));
  });

  test("阶段标签与 src/stage.ts 同源，仓库/优先级下拉取值来自同一份清单", async () => {
    const { doc, data } = await openPage();
    const stageCell = runningRow(doc).children[3]!;
    const stage = taskStage({ status: "running", branch: null, prUrl: null });
    expect(stageCell.textContent).toBe(`${stage}（${STAGE_LABEL[stage]}）`);
    expect(stageCell.textContent).toBe(
      stageText({ status: data.running.status, branch: data.running.branch, prUrl: data.running.prUrl }),
    );

    // 仓库下拉来自看板下发的仓库清单（配置里的仓库），不是页面硬编码
    expect(doc.getElementById("repo")!.options.map((option) => option.value)).toEqual(REPOS);

    // 优先级下拉来自 QUEUE_PRIORITIES，选中值来自任务本身
    clickTaskId(doc);
    await settled();
    const selects = doc.getElementById("detail")!.querySelectorAll("select");
    expect(selects).toHaveLength(1);
    expect(selects[0]!.options.map((option) => option.value)).toEqual([...QUEUE_PRIORITIES]);
    expect(selects[0]!.value).toBe("high");
  });

  test("耗时堆叠柱按各自数值缩放：段高来自 P50/P95，且不能带会撑满整格的 .bar", async () => {
    const { doc, data } = await openPage();
    const metrics = data.metrics as {
      buckets: Array<Record<string, number>>;
      repos: Array<Record<string, number | string>>;
    };
    const common = { queueDepth: 0, running: 0, finished: 1, succeeded: 1, failed: 0, successRate: 1, durationSamples: 1 };
    metrics.buckets = [
      { start: NOW, ...common, p50Ms: 1000, p95Ms: 2000 },
      { start: NOW + 3_600_000, ...common, p50Ms: 10000, p95Ms: 12000 },
    ];
    metrics.repos = [{ repo: "demo", ...common, p50Ms: 3000, p95Ms: 9000 }];
    const trend = doc.getElementById("open-trend")!;
    trend.dispatch("click", { target: trend });
    await settled();

    // 图表顺序：成功率、耗时（每小时）、耗时（按仓库）、队列；每图 h3 → 图例 → 柱 → 轴
    const charts = doc.getElementById("charts")!;
    const hourly = charts.children[1]!.children[2]!.children
      .map((col) => col.children.map((seg) => ({ classes: [...seg.classes], height: seg.style.height })));
    const byRepo = charts.children[2]!.children[2]!.children
      .map((col) => col.children.map((seg) => ({ classes: [...seg.classes], height: seg.style.height })));

    // 峰值 12000ms：上段 = P95−P50，下段 = P50；两根柱高度不同，不是每根都占满
    expect(hourly).toEqual([
      [{ classes: ["seg", "p95"], height: "8%" }, { classes: ["seg"], height: "8%" }],
      [{ classes: ["seg", "p95"], height: "17%" }, { classes: ["seg"], height: "83%" }],
    ]);
    // 按仓库图以自身峰值为 100%
    expect(byRepo).toEqual([
      [{ classes: ["seg", "p95"], height: "67%" }, { classes: ["seg"], height: "33%" }],
    ]);
    // .bar 是 flex:1，列方向上会把分段高度盖掉、每格撑满到顶
    expect(charts.querySelector(".seg.bar")).toBeNull();
  });

  test("夹具会把 innerHTML 插入暴露成节点（上面的断言因此有牙）", () => {
    const doc = createUiDocument();
    const box = doc.createElement("div");
    doc.body.appendChild(box);
    box.innerHTML = PAYLOAD;
    expect(doc.htmlWrites).toHaveLength(1);
    expect(doc.querySelector("img")).not.toBeNull();
  });
});
