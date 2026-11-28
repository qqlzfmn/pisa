import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import type { Store } from "./store";
import type { AuditAction, AuditLog } from "./audit";
import type { IncomingMessage, TaskStatus } from "./types";
import { daemonState, statusSnapshot, taskJson, type DaemonState } from "./status";
import { windowMetrics } from "./metrics";
import { readTail, redact, tailLines } from "./log";
import { HttpError, readJson, safeEqual } from "./http";
import { formatRewindPlan, formatRewindResult, type RewindExecution, type RewindPlan, type RewindPreviewResult } from "./rewind";

/**
 * 系统状态：脚本按它分支。判定优先级「待配置 → 部件错误 → 需重启 → 正常」，
 * 因为没配置什么都跑不起来，部件坏了要先修，配置变更只影响下一轮。
 */
export type HealthState = "ok" | "restart-required" | "component-error" | "config-required";

/** 与 `src/cli.ts` 的 EXIT 前四码同源：状态直接决定 CLI 退出码 */
export const HEALTH_EXIT = {
  ok: 0,
  "restart-required": 1,
  "component-error": 2,
  "config-required": 3,
} as const satisfies Record<HealthState, number>;

/** 合并后需要重启的落库标记；`/state` 据此报 restart-required */
export const RESTART_META = "restartRequired";

/** 管理接口的资源名沿用 seed 契约（tickets），数据模型仍是任务 */
const TICKET_ROUTE = /^\/tickets\/([\w-]+)(?:\/(retry|stop|merge|rewind))?$/;
const OWNED_PREFIXES = ["/state", "/tickets", "/executor"];
const STATUSES: readonly TaskStatus[] = ["queued", "running", "paused", "succeeded", "failed", "cancelled", "rewound"];
const LOG_TAIL_MAX = 500;

/** 配置文件内容指纹：启动时记一次，`/state` 每次比对，判断「改了配置但没重启」 */
export function configFingerprint(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "";
  }
}

/** 管理接口依赖 Router 的能力；Router 结构化满足它 */
export interface MgmtRouter {
  handle(msg: IncomingMessage): Promise<void>;
  resumeTask(id: string): { ok: boolean; message: string; status: TaskStatus | null; launch?: () => void };
  cancelTask(id: string): { ok: boolean; message: string; status: TaskStatus | null };
  pauseExecutor(paused: boolean): boolean;
  executorIsPaused(): boolean;
  rewindPreview(id: string): RewindPreviewResult;
  rewindExecute(plan: RewindPlan): RewindExecution;
}

export interface MgmtDeps {
  cfg: Config;
  store: Store;
  router: MgmtRouter;
  token: string;
  /** 把一条消息交给 Router 并收集回执；Web 外壳提供的串行执行器 */
  run: (msg: IncomingMessage) => Promise<{ message: string; ok: boolean }>;
  /** 写操作独占：合并、撤销与派活不能并发 */
  serialize: <T>(fn: () => Promise<T>) => Promise<T>;
  audit: AuditLog;
  configPath: string;
  /** 启动时的配置指纹，与当前文件比对判断是否需要重启 */
  configFingerprint: string;
  now?: () => number;
  startedAt: number;
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** 只认请求头：查询参数与 cookie 是浏览器便利，管理接口不给 */
function headerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return req.headers.get("x-pisa-token");
}

function rawTail(cfg: Config, id: string, count: number): string[] {
  const path = join(cfg.stateDir, "logs", `${id}.log`);
  if (!existsSync(path)) return [];
  return tailLines(readTail(path), count);
}

/** 配置层面的硬伤：只要有一条，系统就还没准备好接活 */
function configProblems(cfg: Config): string[] {
  const problems: string[] = [];
  if (cfg.repos.length === 0) problems.push("没有配置仓库（repos）");
  if (cfg.whitelist.users.length === 0) problems.push("白名单用户为空（whitelist.users）");
  for (const repo of cfg.repos) {
    if (!existsSync(repo.path)) problems.push(`仓库路径不存在：${repo.alias} → ${repo.path}`);
  }
  return problems;
}

/**
 * 本机管理接口：状态、任务、重试、停止、调度暂停、合并与撤销。
 * 与 Web 控制台同一个 127.0.0.1 监听与 token；返回 null 表示路径不归它管。
 */
export function createMgmtApp(deps: MgmtDeps): (req: Request, url: URL) => Promise<Response | null> {
  const { cfg, store, router, token, run, serialize, audit, configPath } = deps;
  const now = deps.now ?? Date.now;
  const user = cfg.web?.userId ?? "web";
  const chatId = cfg.web?.chatId ?? "web";

  function record(action: AuditAction, target: string, ok: boolean, detail?: string, actor = user): void {
    audit.append({ actor, action, target, ok, detail: detail ?? null });
  }

  function health(): { state: HealthState; problems: string[]; restartRequired: boolean; daemon: DaemonState } {
    const at = now();
    const daemon = daemonState(store, at);
    const problems = configProblems(cfg);
    const restartRequired =
      configFingerprint(configPath) !== deps.configFingerprint || store.getMeta(RESTART_META) === "1";
    const state: HealthState =
      problems.length > 0
        ? "config-required"
        : !daemon.alive
          ? "component-error"
          : restartRequired
            ? "restart-required"
            : "ok";
    if (state === "component-error") problems.push("守护进程心跳已过期");
    else if (state === "restart-required") problems.push("需要重启：配置在启动后变化，或合并了新代码");
    return { state, problems, restartRequired, daemon };
  }

  /** 派活/续跑：与 Web 派活同一条 Router 路径，白名单、准入与去重都在 Router 里 */
  function ticketMessage(body: Record<string, unknown>): IncomingMessage & { threadKey: string } {
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) throw new HttpError(400, "任务内容不能为空");
    const parent = typeof body.parent === "string" && body.parent.trim() ? body.parent.trim() : null;
    const eventId = typeof body.eventId === "string" && body.eventId.trim() ? body.eventId.trim() : `cli:${randomUUID()}`;
    const requester =
      typeof body.requester === "string" && body.requester.trim()
        ? body.requester.trim()
        : process.env.PISA_CLI_USER ?? process.env.USER ?? "local";
    const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : undefined;
    return {
      eventId,
      channel: "cli",
      chatId,
      userId: requester,
      text: parent ? `${cfg.trigger} continue ${parent} ${prompt}` : `${cfg.trigger} ${prompt}`,
      repo,
      isDirect: true,
      admin: true,
      receivedAt: now(),
      threadKey: `cli:${eventId}`,
    };
  }

  async function dispatch(body: Record<string, unknown>): Promise<Response> {
    const msg = ticketMessage(body);
    const result = await run(msg);
    const bound = store.triggerByMessage(msg.threadKey, msg.eventId);
    const task = bound?.taskId ? store.get(bound.taskId) : null;
    // 完全重复的投递 Router 不回话，此时任务已存在仍算成功
    const message = result.message || (task ? "事件已存在，返回原任务" : "派活被拒：无权限或仓库未授权");
    record("dispatch", task?.id ?? "-", Boolean(task), redact(String(body.prompt)).slice(0, 120), msg.userId);
    return json(
      {
        ok: Boolean(task),
        task: task ? taskJson(task, now()) : null,
        message,
        daemon: daemonState(store, now()),
      },
      task ? 200 : 409,
    );
  }

  function listTickets(url: URL): Response {
    const status = url.searchParams.get("status") || undefined;
    if (status && !STATUSES.includes(status as TaskStatus)) {
      return json({ ok: false, error: `未知状态：${status}；可选 ${STATUSES.join("/")}` }, 400);
    }
    const rawLimit = Number(url.searchParams.get("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 20;
    const pr = url.searchParams.get("pr");
    const tasks = pr
      ? store.tasksByPr(Number(pr), url.searchParams.get("githubRepo") ?? undefined, limit)
      : store.listTasks({
          repo: url.searchParams.get("repo") || undefined,
          status: status as TaskStatus | undefined,
          limit,
        });
    return json({ ok: true, tasks: tasks.map((t) => taskJson(t, now())) });
  }

  function ticketDetail(id: string, url: URL): Response {
    const task = store.get(id);
    if (!task) return json({ ok: false, error: `找不到任务 ${id}` }, 404);
    const rawTailCount = Number(url.searchParams.get("tail") ?? 200);
    const count = Number.isFinite(rawTailCount) ? Math.min(LOG_TAIL_MAX, Math.max(1, Math.floor(rawTailCount))) : 200;
    return json({
      ok: true,
      task: taskJson(task, now()),
      effects: store.effectsOf(id).map((e) => ({
        kind: e.kind,
        target: e.target,
        detail: e.detail,
        createdAt: e.createdAt,
      })),
      logTail: rawTail(cfg, id, count),
    });
  }

  async function retry(id: string): Promise<Response> {
    const result = router.resumeTask(id);
    result.launch?.();
    if (result.status === null) {
      record("retry", id, false, result.message);
      return json({ ok: false, error: result.message }, 404);
    }
    // 终态任务没有可恢复现场：重试用新任务重来，不伪造状态迁移
    const message = result.ok ? result.message : `${result.message}\n终态任务请用 pisa run 重新派活。`;
    record("retry", id, result.ok, message.slice(0, 200));
    return json({ ok: result.ok, status: result.status, message }, result.ok ? 200 : 409);
  }

  function stop(id: string): Response {
    const result = router.cancelTask(id);
    if (result.status === null) {
      record("stop", id, false, result.message);
      return json({ ok: false, error: result.message }, 404);
    }
    record("stop", id, result.ok, result.message.slice(0, 200));
    return json({ ok: result.ok, status: result.status, message: result.message }, result.ok ? 200 : 409);
  }

  function pause(body: Record<string, unknown>): Response {
    const paused = body.paused !== false;
    router.pauseExecutor(paused);
    record("executor.pause", paused ? "paused" : "running", true);
    return json({ ok: true, executor: { paused: router.executorIsPaused() } });
  }

  async function merge(id: string, body: Record<string, unknown>): Promise<Response> {
    if (body.confirm !== true) throw new HttpError(400, "合并需要二次确认（confirm: true）");
    const result = await run({
      eventId: `cli:${randomUUID()}`,
      channel: "cli",
      chatId,
      userId: user,
      text: `${cfg.trigger} merge ${id}`,
      isDirect: true,
      admin: true,
      receivedAt: now(),
      threadKey: `cli:${id}`,
    });
    const task = store.get(id);
    const merged = store.effectsOf(id).some((e) => e.kind === "merge");
    // 看护模式下进程会自己退出重启；否则改动要等下一次重启才生效
    const restartRequired = merged && process.env.PISA_SUPERVISED !== "1";
    if (restartRequired) store.setMeta(RESTART_META, "1");
    record("merge", id, merged, result.message.slice(0, 200));
    const missing = result.message.startsWith("找不到任务");
    return json(
      {
        ok: merged,
        status: task?.status ?? null,
        message: result.message,
        restartRequired,
      },
      merged ? 200 : missing ? 404 : 409,
    );
  }

  function rewindPreview(id: string, method: string): Response | null {
    const preview = router.rewindPreview(id);
    if (!preview.ok) {
      if (method === "POST") record("rewind", id, false, preview.error);
      return json({ ok: false, error: preview.error }, preview.error.startsWith("找不到任务") ? 404 : 409);
    }
    return json(
      {
        ok: true,
        merge: preview.plan.merge,
        actions: preview.plan.actions.map((a) => ({ kind: a.kind, label: a.label })),
        irreversible: preview.plan.irreversible,
        notes: preview.plan.notes,
        text: formatRewindPlan(preview.plan, cfg.trigger),
      },
      200,
    );
  }

  async function rewind(id: string, req: Request): Promise<Response> {
    if (req.method === "GET") return rewindPreview(id, "GET") as Response;
    const body = await readJson(req);
    if (body.confirm !== true) throw new HttpError(400, "撤销需要二次确认（confirm: true）");
    const preview = router.rewindPreview(id);
    if (!preview.ok) {
      record("rewind", id, false, preview.error);
      return json({ ok: false, error: preview.error }, 409);
    }
    const plan = preview.plan;
    const exec = await serialize(async () => router.rewindExecute(plan));
    const failed = exec.results.filter((r) => !r.ok).length;
    record(
      "rewind",
      id,
      exec.rewound,
      exec.results.length === 0 ? "没有需要执行的撤销动作" : `${exec.results.length - failed}/${exec.results.length} 成功`,
    );
    const message =
      exec.results.length === 0
        ? exec.rewound
          ? "已标记撤销，没有需要执行的撤销动作。"
          : "未完成撤销：PR 状态无法确认。"
        : formatRewindResult(plan, exec.results);
    return json(
      {
        ok: exec.rewound,
        status: store.get(id)?.status ?? null,
        results: exec.results.map((r) => ({ label: r.label, ok: r.ok, error: r.error ?? null })),
        message,
      },
      exec.rewound ? 200 : 409,
    );
  }

  return async (req: Request, url: URL): Promise<Response | null> => {
    if (!OWNED_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) return null;

    const presented = headerToken(req);
    if (!presented || !safeEqual(presented, token)) {
      return json({ ok: false, error: "未授权" }, 401, { "www-authenticate": "Bearer" });
    }

    try {
      if (url.pathname === "/state") {
        if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET" });
        const at = now();
        const { state, problems, restartRequired, daemon } = health();
        const snapshot = statusSnapshot(store);
        const counts = snapshot.counts;
        return json({
          ok: state === "ok",
          state,
          exitCode: HEALTH_EXIT[state],
          problems,
          restartRequired,
          pid: process.pid,
          startedAt: deps.startedAt,
          uptimeSec: Math.max(0, Math.floor((at - deps.startedAt) / 1000)),
          configPath,
          daemon,
          executor: {
            paused: router.executorIsPaused(),
            concurrency: cfg.worker.concurrency ?? 1,
            running: counts.running,
            queued: counts.queued,
          },
          counts,
          total: snapshot.total,
          running: snapshot.running.map((t) => taskJson(t, at)),
          queued: snapshot.queued.map((t) => taskJson(t, at)),
          finished: snapshot.finished.map((t) => taskJson(t, at)),
          last24h: windowMetrics(store, at),
          repos: cfg.repos.map((r) => ({
            alias: r.alias,
            path: r.path,
            remote: r.remote ?? null,
            baseBranch: r.baseBranch ?? null,
            allowed: cfg.whitelist.repos.length === 0 || cfg.whitelist.repos.includes(r.alias),
          })),
        });
      }

      if (url.pathname === "/executor/pause") {
        if (req.method !== "POST") return json({ ok: false, error: "方法不支持" }, 405, { allow: "POST" });
        return pause(await readJson(req));
      }

      if (url.pathname === "/tickets") {
        if (req.method === "GET") return listTickets(url);
        if (req.method === "POST") return await dispatch(await readJson(req));
        return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET, POST" });
      }

      const match = TICKET_ROUTE.exec(url.pathname);
      if (!match) return json({ ok: false, error: "未找到" }, 404);
      const id = match[1] as string;
      const action = match[2];

      if (!action) {
        if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET" });
        return ticketDetail(id, url);
      }
      if (action === "rewind") {
        if (req.method !== "GET" && req.method !== "POST") {
          return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET, POST" });
        }
        return await rewind(id, req);
      }
      if (req.method !== "POST") return json({ ok: false, error: "方法不支持" }, 405, { allow: "POST" });

      if (action === "retry") return await retry(id);
      if (action === "stop") return stop(id);
      return await merge(id, await readJson(req));
    } catch (err) {
      if (err instanceof HttpError) return json({ ok: false, error: err.message }, err.status);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };
}
