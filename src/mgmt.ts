import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import type { Store } from "./store";
import type { IncomingMessage, Task } from "./types";
import { ALLOWED } from "./types";
import type { RewindExecution, RewindPlan, RewindPreviewResult } from "./rewind";
import { formatRewindPlan } from "./rewind";
import type { AuditAction } from "./audit";
import { HttpError, readJson, safeEqual } from "./http";
import { assessHealth, type Health } from "./health";
import { readTail, tailLines } from "./log";
import { windowMetrics } from "./metrics";
import { queueReason, slotState } from "./slots";
import { daemonState, formatDuration, formatStatusBoard, statusSnapshot, taskJson } from "./status";

const TICKET_ROUTE = /^\/tickets\/([\w-]+)(?:\/(retry|stop|merge|rewind|logs))?$/;
const LOG_TAIL_MAX = 10_000;

/** 管理接口只依赖 Router 的这几项能力，便于直接测试 */
export interface MgmtRouter {
  handle(msg: IncomingMessage): Promise<void>;
  retryTask(id: string): { ok: boolean; status: number; error: string; task?: Task };
  stopTask(id: string): { ok: boolean; status: number; error: string; task?: Task };
  executorPaused(): boolean;
  setExecutorPaused(paused: boolean): void;
  rewindPreview(id: string): RewindPreviewResult;
  rewindExecute(plan: RewindPlan): RewindExecution;
}

export interface MgmtDeps {
  cfg: Config;
  store: Store;
  router: MgmtRouter;
  /** 请求头里的 token；查询参数与 cookie 在管理接口一律不认 */
  token: string;
  /** token 是否来自配置的环境变量；一次性 token 意味着 CLI 无法使用接口 */
  tokenConfigured: boolean;
  configPath: string;
  /** 进程启动时间，用于判断配置文件是否已过期 */
  startedAt: number;
  now?: () => number;
  /** 交给 Router 并收集回执；Web 层注入串行化与 ReplyBus */
  dispatch(msg: IncomingMessage): Promise<{ message: string; ok: boolean }>;
  audit?(action: AuditAction, target: string, ok: boolean, detail?: string | null): void;
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** 管理接口只认请求头：Bearer 或 x-pisa-token；URL 里的 token 属于浏览器控制台 */
function headerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return req.headers.get("x-pisa-token");
}

function tailOf(cfg: Config, id: string, count: number): string[] {
  const path = join(cfg.stateDir, "logs", `${id}.log`);
  if (!existsSync(path)) return [];
  return tailLines(readTail(path), count);
}

/**
 * 本机管理接口：/state、/tickets、/executor/pause。
 * 与 Web 控制台共用端口与 token，但鉴权只收请求头；返回纯函数，测试无需真实端口。
 */
export function createMgmtApp(deps: MgmtDeps): (req: Request) => Promise<Response> {
  const { cfg, store, router, token } = deps;
  const now = deps.now ?? Date.now;
  const web = cfg.web;

  function health(): Health {
    return assessHealth({
      cfg,
      store,
      configPath: deps.configPath,
      startedAt: deps.startedAt,
      tokenConfigured: deps.tokenConfigured,
      now,
    });
  }

  function state(): Record<string, unknown> {
    const at = now();
    const daemon = daemonState(store, at);
    const slots = slotState(Math.max(1, cfg.worker.concurrency ?? 1), store.runningTasks());
    const snapshot = statusSnapshot(store);
    const healthValue = health();
    const board = formatStatusBoard(store, slots, at);
    const beat = daemon.ageMs === null ? "无心跳记录" : `最后心跳 ${formatDuration(daemon.ageMs)} 前`;
    const text = [
      board,
      `守护进程：${daemon.alive ? "运行中" : "未运行"}（${beat}）`,
      `执行器：${router.executorPaused() ? "已暂停" : "运行中"}`,
      `健康：${healthValue.label}（${healthValue.code}）${healthValue.reasons.length > 0 ? ` · ${healthValue.reasons.join("；")}` : ""}`,
    ].join("\n");
    return {
      ok: healthValue.code === 0,
      health: healthValue,
      daemon,
      slots,
      executor: { paused: router.executorPaused() },
      counts: snapshot.counts,
      total: snapshot.total,
      repos: cfg.repos.map((r) => r.alias),
      running: snapshot.running.map((t) => taskJson(t, at)),
      queued: snapshot.queued.map((t) => ({ ...taskJson(t, at), queueReason: queueReason(slots, t.priority ?? "normal") })),
      finished: snapshot.finished.map((t) => taskJson(t, at)),
      last24h: windowMetrics(store, at),
      text,
    };
  }

  function detail(task: Task): Record<string, unknown> {
    return {
      ok: true,
      ticket: taskJson(task, now()),
      effects: store.effectsOf(task.id).map((e) => ({
        kind: e.kind,
        target: e.target,
        detail: e.detail,
        createdAt: e.createdAt,
      })),
      logTail: tailOf(cfg, task.id, 200),
    };
  }

  async function submit(req: Request): Promise<Response> {
    const body = await readJson(req);
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) throw new HttpError(400, "任务内容不能为空");
    const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : undefined;
    const rawEvent = typeof body.eventId === "string" ? body.eventId.trim() : "";
    if (rawEvent && !/^[\w:.-]{1,120}$/.test(rawEvent)) throw new HttpError(400, "eventId 只能包含字母、数字与 : . _ -");
    // 事件键带入口前缀：管理面的 eventId 不能抢占 webhook / GitHub 的同名去重记录
    const eventId = `mgmt:${rawEvent || randomUUID()}`;
    const threadKey = eventId;
    const actor = web?.userId ?? "mgmt";
    const msg: IncomingMessage & { threadKey: string } = {
      eventId,
      channel: "web",
      chatId: web?.chatId ?? "web",
      userId: actor,
      text: `${cfg.trigger} ${prompt}`,
      repo,
      isDirect: true,
      admin: true,
      receivedAt: now(),
      threadKey,
    };
    const result = await deps.dispatch(msg);
    const bound = store.triggerByMessage(threadKey, eventId);
    const task = bound?.taskId ? store.get(bound.taskId) : null;
    deps.audit?.("dispatch", task?.id ?? "-", Boolean(task), prompt.slice(0, 120));
    // 重复 eventId 时 Router 不再回执，但触发器已经绑定原任务：按幂等成功返回
    if (!task) {
      return json({ ok: false, error: result.message || "派活失败", message: result.message }, 400);
    }
    const created = result.message.includes("已接单");
    return json({ ok: true, created, ticket: taskJson(task, now()), message: result.message || `已存在 · ${task.id}`, text: result.message });
  }

  async function route(req: Request, url: URL): Promise<Response> {
    const credential = headerToken(req);
    if (!credential || !safeEqual(credential, token)) {
      return json({ ok: false, error: "未授权" }, 401, { "www-authenticate": "Bearer" });
    }

    // 同时接受 /state 与 /api/state：前者是验收契约，后者与现有 /api/* 保持一致
    const path = url.pathname.replace(/^\/api(?=\/)/, "");

    if (path === "/state") {
      if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET" });
      return json(state());
    }

    if (path === "/executor/pause") {
      if (req.method !== "POST") return json({ ok: false, error: "方法不支持" }, 405, { allow: "POST" });
      const body = await readJson(req);
      const paused = body.paused === undefined ? true : body.paused;
      if (typeof paused !== "boolean") throw new HttpError(400, "paused 必须是布尔值");
      router.setExecutorPaused(paused);
      deps.audit?.("executor.pause", "executor", true, paused ? "paused" : "running");
      return json({ ok: true, executor: { paused: router.executorPaused() }, message: paused ? "执行器已暂停" : "执行器已恢复" });
    }

    if (path === "/tickets") {
      if (req.method === "POST") return submit(req);
      if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET, POST" });
      const rawLimit = Number(url.searchParams.get("limit") ?? 50);
      if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 200) throw new HttpError(400, "limit 需要在 1-200 之间");
      const status = url.searchParams.get("status") || undefined;
      if (status && !(status in ALLOWED)) throw new HttpError(400, `未知任务状态：${status}`);
      const repo = url.searchParams.get("repo") || undefined;
      const tickets = store
        .listTasks({ repo, status: status as Task["status"] | undefined, limit: Math.floor(rawLimit) })
        .map((t) => taskJson(t, now()));
      return json({ ok: true, tickets });
    }

    const match = TICKET_ROUTE.exec(path);
    if (match) {
      const [, id, action] = match;
      const task = store.get(id as string);
      if (!task) return json({ ok: false, error: `找不到任务 ${id}` }, 404);

      if (!action) {
        if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET" });
        return json(detail(task));
      }

      if (action === "logs") {
        if (req.method !== "GET") return json({ ok: false, error: "方法不支持" }, 405, { allow: "GET" });
        const rawTail = Number(url.searchParams.get("tail") ?? 200);
        if (!Number.isFinite(rawTail) || rawTail < 1 || rawTail > LOG_TAIL_MAX) {
          throw new HttpError(400, `tail 需要在 1-${LOG_TAIL_MAX} 之间`);
        }
        return json({ ok: true, id: task.id, entries: tailOf(cfg, task.id, Math.floor(rawTail)) });
      }

      if (action === "rewind" && req.method === "GET") {
        const preview = router.rewindPreview(task.id);
        if (!preview.ok) return json({ ok: false, error: preview.error }, 409);
        return json({
          ok: true,
          merge: preview.plan.merge,
          actions: preview.plan.actions.map((a) => ({ kind: a.kind, label: a.label })),
          irreversible: preview.plan.irreversible,
          notes: preview.plan.notes,
          text: formatRewindPlan(preview.plan, cfg.trigger),
        });
      }

      if (req.method !== "POST") return json({ ok: false, error: "方法不支持" }, 405, { allow: "POST" });

      if (action === "retry") {
        const result = router.retryTask(task.id);
        deps.audit?.("retry", task.id, result.ok, result.error || null);
        if (!result.ok) return json({ ok: false, error: result.error }, result.status);
        return json({ ok: true, ticket: taskJson(result.task!, now()), message: `已重新入队 · ${task.id}` });
      }

      if (action === "stop") {
        const result = router.stopTask(task.id);
        deps.audit?.("stop", task.id, result.ok, result.error || null);
        if (!result.ok) return json({ ok: false, error: result.error }, result.status);
        const after = result.task!;
        const message = after.status === "running" ? `取消中 · ${task.id}` : `已取消 · ${task.id}`;
        return json({ ok: true, ticket: taskJson(after, now()), message });
      }

      if (action === "merge") {
        const already = store.effectsOf(task.id).some((e) => e.kind === "merge");
        if (already) {
          deps.audit?.("merge", task.id, true, "already merged");
          return json({
            ok: true,
            ticket: taskJson(store.get(task.id)!, now()),
            status: store.get(task.id)?.status ?? null,
            needsRestart: false,
            restarting: false,
            message: `已合并过 · ${task.id}`,
            text: `已合并过 · ${task.id}`,
          });
        }
        const body = await readJson(req);
        const force = body.force === true ? " --force" : "";
        const result = await deps.dispatch({
          eventId: `mgmt:merge:${task.id}:${randomUUID()}`,
          channel: "web",
          chatId: web?.chatId ?? "web",
          userId: web?.userId ?? "web",
          text: `${cfg.trigger} merge ${task.id}${force}`,
          isDirect: true,
          admin: true,
          receivedAt: now(),
          threadKey: `mgmt:merge:${task.id}`,
        } as IncomingMessage & { threadKey: string });
        const merged = result.message.startsWith("已合并 ·");
        deps.audit?.("merge", task.id, merged, result.message.slice(0, 200));
        const needsRestart = process.env.PISA_SUPERVISED !== "1";
        return json(
          {
            ok: merged,
            error: merged ? null : result.message,
            ticket: taskJson(store.get(task.id)!, now()),
            status: store.get(task.id)?.status ?? null,
            needsRestart,
            restarting: !needsRestart,
            message: result.message,
            text: result.message,
          },
          merged ? 200 : 409,
        );
      }

      if (action === "rewind") {
        const body = await readJson(req);
        if (body.confirm !== true) throw new HttpError(400, "撤销需要二次确认（confirm: true）");
        const preview = router.rewindPreview(task.id);
        if (!preview.ok) return json({ ok: false, error: preview.error }, 409);
        const exec = router.rewindExecute(preview.plan);
        deps.audit?.("rewind", task.id, exec.rewound, `actions=${exec.results.length}`);
        return json(
          {
            ok: exec.rewound,
            status: store.get(task.id)?.status ?? null,
            results: exec.results.map((r) => ({ label: r.label, ok: r.ok, error: r.error ?? null })),
            message: exec.rewound ? `已撤销 · ${task.id}` : `未完成撤销 · ${task.id}`,
          },
          exec.rewound ? 200 : 409,
        );
      }
    }

    return json({ ok: false, error: "未找到" }, 404);
  }

  return async (req: Request): Promise<Response> => {
    try {
      return await route(req, new URL(req.url));
    } catch (err) {
      if (err instanceof HttpError) return json({ ok: false, error: err.message }, err.status);
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };
}
