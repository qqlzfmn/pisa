import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { runCli } from "../src/cli";

interface Result {
  code: number;
  out: string;
  err: string;
}

interface Captured {
  method: string;
  path: string;
  token: string | null;
  body: unknown;
}

const TOKEN = "mgmt-cli-token";
const TOKEN_ENV = "PISA_MGMT_TEST_TOKEN";

let root: string;
let cfgPath: string;
let requests: Captured[];

function writeConfig(port: number, over: Record<string, unknown> = {}): void {
  writeFileSync(
    cfgPath,
    JSON.stringify({
      stateDir: ".pisa",
      web: { enabled: true, port, tokenEnv: TOKEN_ENV, userId: "u1", chatId: "web" },
      ...over,
    }),
  );
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 启动一个本机假管理服务；handler 收到请求后返回 Response */
async function serve(
  handler: (req: Request, url: URL, body: unknown) => Response | Promise<Response>,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      const body = text ? (JSON.parse(text) as unknown) : undefined;
      requests.push({ method: req.method, path: url.pathname, token: req.headers.get("x-pisa-token"), body });
      return handler(req, url, body);
    },
  });
  try {
    await run(server.port ?? 0);
  } finally {
    await server.stop(true);
  }
}

async function cli(...argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const state = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true,
  daemon: { alive: true, ageMs: 100, lastBeat: Date.now() },
  slots: { concurrency: 1, humanReserve: 1, capacity: 2, normalUsed: 0, humanUsed: 0, used: 0, free: 2 },
  counts: { queued: 0, running: 0, paused: 0, succeeded: 0, failed: 0, cancelled: 0, rewound: 0 },
  total: 0,
  running: [],
  queued: [],
  finished: [],
  last24h: { finished: 0, succeeded: 0, failed: 0, successRate: null, durationSamples: 0, p50Ms: null, p95Ms: null },
  repos: ["demo"],
  executor: { paused: false },
  restartRequired: false,
  uptimeSec: 5,
  configPath: "pisa.config.json",
  ...over,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pisa-mgmt-cli-"));
  cfgPath = join(root, "pisa.config.json");
  requests = [];
  process.env[TOKEN_ENV] = TOKEN;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env[TOKEN_ENV];
});

describe("管理 CLI 退出码", () => {
  test("status --json：正常 0", async () => {
    await serve(
      () => json(state()),
      async (port) => {
        writeConfig(port);
        const r = await cli("status", "--json", "--config", cfgPath);
        expect(r.code, r.err).toBe(0);
        expect(JSON.parse(r.out)).toMatchObject({ ok: true, daemon: { alive: true }, executor: { paused: false } });
        expect(requests[0]).toMatchObject({ method: "GET", path: "/state", token: TOKEN });
      },
    );
  });

  test("status --json：需重启 1", async () => {
    await serve(
      () => json(state({ restartRequired: true })),
      async (port) => {
        writeConfig(port);
        const r = await cli("status", "--json", "--config", cfgPath);
        expect(r.code).toBe(1);
        expect(JSON.parse(r.out).restartRequired).toBe(true);
      },
    );
  });

  test("status --json：心跳停止 2", async () => {
    await serve(
      () => json(state({ daemon: { alive: false, ageMs: null, lastBeat: null } })),
      async (port) => {
        writeConfig(port);
        expect((await cli("status", "--json", "--config", cfgPath)).code).toBe(2);
      },
    );
  });

  test("status --json：接口 5xx 2", async () => {
    await serve(
      () => json({ ok: false, error: "部件挂了" }, 500),
      async (port) => {
        writeConfig(port);
        const r = await cli("status", "--json", "--config", cfgPath);
        expect(r.code).toBe(2);
        expect(r.err).toContain("部件挂了");
      },
    );
  });

  test("status --json：没有配置文件 3", async () => {
    const missing = join(root, "missing.json");
    const r = await cli("status", "--json", "--config", missing);
    expect(r.code).toBe(3);
    expect(r.err).toContain("找不到配置文件");
  });

  test("run：未启用 Web 3", async () => {
    writeConfig(0, { web: { enabled: false } });
    const r = await cli("run", "修 CI", "--json", "--config", cfgPath);
    expect(r.code).toBe(3);
    expect(r.err).toContain("管理接口未启用");
  });

  test("run：缺 token 3", async () => {
    delete process.env[TOKEN_ENV];
    writeConfig(8787);
    const r = await cli("run", "修 CI", "--json", "--config", cfgPath);
    expect(r.code).toBe(3);
    expect(r.err).toContain(TOKEN_ENV);
  });
});

describe("管理 CLI 动作", () => {
  test("run --json 走 POST /api/tasks 并输出任务号", async () => {
    await serve(
      () => json({ ok: true, taskId: "t_new", message: "已接单" }),
      async (port) => {
        writeConfig(port);
        const r = await cli("run", "修 CI", "--repo", "demo", "--json", "--config", cfgPath);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.out).taskId).toBe("t_new");
        expect(requests[0]).toMatchObject({ method: "POST", path: "/api/tasks", token: TOKEN });
        expect(requests[0]!.body).toEqual({ prompt: "修 CI", repo: "demo", confirm: true });
      },
    );
  });

  test("retry/stop --json 走管理路由", async () => {
    await serve(
      (_req, url) =>
        url.pathname.endsWith("/retry")
          ? json({ ok: true, retriedFrom: "t_1", ticket: { id: "t_2" }, resumed: false, message: "已重试" })
          : json({ ok: true, status: "cancelled", message: "已取消" }),
      async (port) => {
        writeConfig(port);
        const retry = await cli("retry", "t_1", "--json", "--config", cfgPath);
        expect(retry.code).toBe(0);
        expect(JSON.parse(retry.out).ticket.id).toBe("t_2");

        const stop = await cli("stop", "t_1", "--json", "--config", cfgPath);
        expect(stop.code).toBe(0);
        expect(JSON.parse(stop.out).status).toBe("cancelled");
        expect(requests.map((r) => r.path)).toEqual(["/tickets/t_1/retry", "/tickets/t_1/stop"]);
      },
    );
  });

  test("merge --json：成功需重启 1，失败 2", async () => {
    let fail = false;
    await serve(
      () =>
        fail
          ? json({ ok: false, status: "failed", message: "还有任务在执行" }, 409)
          : json({ ok: true, status: "succeeded", message: "已合并" }),
      async (port) => {
        writeConfig(port);
        const ok = await cli("merge", "t_1", "--json", "--config", cfgPath);
        expect(ok.code).toBe(1);
        expect(JSON.parse(ok.out).message).toBe("已合并");

        fail = true;
        const bad = await cli("merge", "t_1", "--json", "--config", cfgPath);
        expect(bad.code).toBe(2);
        expect(bad.err).toContain("还有任务在执行");
      },
    );
  });

  test("rewind 默认预览，--yes 执行", async () => {
    await serve(
      (req) =>
        req.method === "POST"
          ? json({ ok: true, status: "rewound", results: [], message: "已撤销" })
          : json({ ok: true, merge: "none", actions: [], irreversible: [], notes: [], text: "将删除分支" }),
      async (port) => {
        writeConfig(port);
        const preview = await cli("rewind", "t_1", "--json", "--config", cfgPath);
        expect(preview.code).toBe(0);
        expect(JSON.parse(preview.out).text).toBe("将删除分支");

        const exec = await cli("rewind", "t_1", "--yes", "--json", "--config", cfgPath);
        expect(exec.code).toBe(0);
        expect(JSON.parse(exec.out).message).toBe("已撤销");
        expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
        expect(requests[1]!.body).toEqual({ confirm: true });
      },
    );
  });

  test("logs --json 通过票据详情取日志尾部", async () => {
    await serve(
      (_req, url) =>
        url.pathname === "/tickets/t_1"
          ? json({ ok: true, ticket: { id: "t_1" }, effects: [], logTail: ["a", "b", "c"] })
          : json({ ok: false, error: "找不到任务" }, 404),
      async (port) => {
        writeConfig(port);
        const r = await cli("logs", "t_1", "--tail", "2", "--json", "--config", cfgPath);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.out)).toEqual({ id: "t_1", lines: ["b", "c"] });

        const missing = await cli("logs", "t_missing", "--json", "--config", cfgPath);
        expect(missing.code).toBe(2);
        expect(missing.err).toContain("找不到任务");
      },
    );
  });

  test("401 与不支持的动作都按部件错误返回 2", async () => {
    await serve(
      () => json({ ok: false, error: "未授权" }, 401),
      async (port) => {
        writeConfig(port);
        expect((await cli("retry", "t_1", "--json", "--config", cfgPath)).code).toBe(2);
      },
    );
  });

  test("缺任务号是用法错误 2", async () => {
    writeConfig(8787);
    expect((await cli("retry", "--json", "--config", cfgPath)).code).toBe(2);
  });
});
