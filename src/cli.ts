#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_WEB, loadConfig, resolveConfigPath, type Config } from "./config";
import type { TaskStatus } from "./types";
import { formatBoard, preview, type BoardData, type TaskJson } from "./status";
import type { WindowMetrics } from "./metrics";

/**
 * 退出码即决策：0 不用管、1 重启、2 排查、3 补配置，4/5/6 是单个命令的结果。
 * 与 docs/deployment.md 的 CLI 表一一对应，`pisa status` 直接返回 /state.exitCode。
 */
const EXIT = {
  ok: 0,
  restart: 1,
  component: 2,
  config: 3,
  notFound: 4,
  refused: 5,
  timeout: 6,
} as const;

const TERMINAL: readonly TaskStatus[] = ["succeeded", "failed", "cancelled", "rewound"];

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

/** 一条管理接口响应；测试注入自己的 transport，不需要真实端口 */
export interface CliResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface CliTransport {
  (path: string, init?: { method?: string; body?: unknown }): Promise<CliResponse>;
}

export interface CliOptions extends Partial<Io> {
  transport?: CliTransport;
}

/** 带退出码的错误：调用方只需要决定打印什么，不关心分类 */
class CliError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

const BOOL_FLAGS: Record<string, true> = { json: true, wait: true, help: true, yes: true, force: true };
const VALUE_FLAGS: Record<string, true> = {
  config: true,
  repo: true,
  "event-id": true,
  requester: true,
  timeout: true,
  interval: true,
  status: true,
  limit: true,
  pr: true,
  "github-repo": true,
  tail: true,
};

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (BOOL_FLAGS[name]) {
      if (eq !== -1) throw new CliError(EXIT.refused, `--${name} 不接受取值`);
      flags.set(name, true);
      continue;
    }
    if (!VALUE_FLAGS[name]) throw new CliError(EXIT.refused, `未知选项 --${name}`);
    const value = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || value.startsWith("--")) throw new CliError(EXIT.refused, `--${name} 缺少取值`);
    flags.set(name, value);
  }
  return { positional, flags };
}

function flagString(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function flagNumber(args: ParsedArgs, name: string): number | undefined {
  const raw = flagString(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new CliError(EXIT.refused, `--${name} 需要数字，收到 ${raw}`);
  return Math.floor(n);
}

function json(io: Io, value: unknown): void {
  io.out(JSON.stringify(value, null, 2));
}

function cliRequester(args: ParsedArgs): string {
  return flagString(args, "requester") ?? process.env.PISA_CLI_USER ?? process.env.USER ?? "local";
}

/** token 与管理接口同源：环境变量优先，其次守护进程落盘的 mgmt.token */
function resolveToken(cfg: Config): string {
  const envName = cfg.web?.tokenEnv ?? DEFAULT_WEB.tokenEnv;
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  const file = join(cfg.stateDir, "mgmt.token");
  if (existsSync(file)) {
    const saved = readFileSync(file, "utf8").trim();
    if (saved) return saved;
  }
  throw new CliError(EXIT.config, `缺少管理接口 token：设置 ${envName}，或启动守护进程生成 ${file}`);
}

/** 真实传输：只连 127.0.0.1，只带请求头凭证 */
function httpTransport(cfg: Config, token: string): CliTransport {
  const base = `http://127.0.0.1:${cfg.web?.port ?? DEFAULT_WEB.port}`;
  return async (path, init = {}) => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: {
          "x-pisa-token": token,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
    } catch {
      throw new CliError(EXIT.component, `守护进程不可达：${base}；先启动 pisa（bun run src/index.ts 或 launchd）`);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  };
}

/** HTTP 状态映射到退出码：鉴权失败算待配置，冲突算被拒 */
function ensure(res: CliResponse, path: string): Record<string, unknown> {
  const message = String(res.body.error ?? res.body.message ?? `请求失败：${path}`);
  if (res.status === 401 || res.status === 403) throw new CliError(EXIT.config, `管理接口拒绝：${message}`);
  if (res.status === 404 || message.startsWith("找不到任务")) throw new CliError(EXIT.notFound, message);
  if (res.status === 400 || res.status === 409) throw new CliError(EXIT.refused, message);
  if (res.status >= 500) throw new CliError(EXIT.component, message);
  if (res.status !== 200) throw new CliError(EXIT.component, message);
  return res.body;
}

function taskOf(body: Record<string, unknown>): TaskJson {
  const task = body.task as TaskJson | null | undefined;
  if (!task) throw new CliError(EXIT.refused, String(body.message ?? body.error ?? "派活失败"));
  return task;
}

function emitTask(io: Io, args: ParsedArgs, task: TaskJson, message: string): void {
  if (args.flags.get("json")) {
    json(io, { ...task, message });
    return;
  }
  io.out(`${task.id} · ${task.status} · ${task.repo}`);
  if (message) io.out(message);
}

async function waitTask(io: Io, transport: CliTransport, args: ParsedArgs, id: string): Promise<number> {
  const timeoutSec = flagNumber(args, "timeout") ?? 1800;
  const intervalMs = Math.max(10, flagNumber(args, "interval") ?? 1000);
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const body = ensure(await transport(`/tickets/${encodeURIComponent(id)}?tail=1`), `/tickets/${id}`);
    const task = taskOf(body);
    if (TERMINAL.includes(task.status)) {
      if (args.flags.get("json")) json(io, task);
      else {
        io.out(`${task.id} · ${task.status}`);
        if (task.summary) io.out(task.summary);
        if (task.error) io.err(task.error);
        if (task.prUrl) io.out(task.prUrl);
      }
      return task.status === "succeeded" ? EXIT.ok : task.status === "failed" ? EXIT.component : EXIT.refused;
    }
    if (task.status === "paused") {
      if (args.flags.get("json")) json(io, task);
      else io.err(`任务 ${task.id} 已暂停，用 pisa retry ${task.id} 恢复`);
      return EXIT.refused;
    }
    if (Date.now() >= deadline) {
      if (args.flags.get("json")) json(io, { id: task.id, status: task.status, timeout: true });
      else io.err(`等待超时，任务仍在 ${task.status}：${task.id}`);
      return EXIT.timeout;
    }
    await Bun.sleep(intervalMs);
  }
}

function taskHuman(io: Io, cfg: Config, task: TaskJson): void {
  const rows: Array<[string, string]> = [
    ["任务", task.id],
    ["状态", task.status],
    ["阶段", `${task.stage}（${task.stageLabel}）`],
    ["仓库", task.repo],
    ["需求", preview(task.prompt, 120)],
    ["分支", task.branch ?? "(未创建)"],
    ["PR", task.prUrl ?? "(无)"],
    ["创建", new Date(task.createdAt).toISOString()],
    ["耗时", task.duration],
    ["日志", join(cfg.stateDir, "logs", `${task.id}.log`)],
  ];
  if (task.summary) rows.push(["摘要", task.summary]);
  if (task.error) rows.push(["错误", task.error]);
  for (const [k, v] of rows) io.out(`${k}：${v}`);
}

function boardFrom(state: Record<string, unknown>): BoardData {
  return {
    running: (state.running ?? []) as TaskJson[],
    queued: (state.queued ?? []) as TaskJson[],
    finished: (state.finished ?? []) as TaskJson[],
    counts: (state.counts ?? {}) as BoardData["counts"],
    total: Number(state.total ?? 0),
    last24h: state.last24h as WindowMetrics,
  };
}

function daemonLine(state: Record<string, unknown>): string {
  const daemon = (state.daemon ?? {}) as { alive?: boolean; ageMs?: number | null };
  const beat = daemon.ageMs === null || daemon.ageMs === undefined ? "无心跳记录" : `最后心跳 ${Math.round(daemon.ageMs / 1000)}s 前`;
  return `守护进程：${daemon.alive ? "运行中" : "未运行"}（${beat}）`;
}

export function helpText(): string {
  return `pisa CLI：通过本机管理接口操作 pisa 守护进程

用法：
  pisa run <需求> [--repo 别名] [--wait] [--json]
  pisa continue <任务号> <新要求> [--wait] [--json]
  pisa wait <任务号> [--timeout 秒] [--json]
  pisa status [--json]
  pisa list [--repo 别名] [--status 状态] [--limit N] [--pr 编号] [--json]
  pisa show <任务号> [--json]
  pisa logs <任务号> [--tail N] [--json]
  pisa stop <任务号> [--json]        （cancel 是同一命令）
  pisa retry <任务号> [--json]
  pisa merge <任务号> [--force] [--json]
  pisa rewind <任务号> [--yes] [--json]
  pisa executor pause|resume [--json]
  pisa repos [--json]

全局选项：
  --config <path>   配置文件；默认 PISA_CONFIG，否则从当前目录向上找 pisa.config.json

退出码：
  0 正常    1 需重启    2 部件错误（含任务失败）    3 待配置
  4 找不到任务    5 操作被拒    6 等待超时
`;
}

async function dispatch(io: Io, argv: string[], injected?: CliTransport): Promise<number> {
  const args = parseArgs(argv);
  const command = args.positional[0] ?? (args.flags.get("help") ? "help" : undefined);
  if (!command || command === "help" || args.flags.get("help")) {
    io.out(helpText());
    return EXIT.ok;
  }

  const configPath = resolveConfigPath(flagString(args, "config"));
  if (!existsSync(configPath)) {
    throw new CliError(EXIT.config, `找不到配置文件：${configPath}；可用 --config 指定`);
  }
  const cfg = loadConfig(configPath);
  const transport = injected ?? httpTransport(cfg, resolveToken(cfg));

  switch (command) {
    case "run":
    case "task": {
      const brief = args.positional.slice(1).join(" ").trim();
      if (!brief) throw new CliError(EXIT.refused, "run 需要需求正文");
      const body = ensure(
        await transport("/tickets", {
          method: "POST",
          body: {
            prompt: brief,
            repo: flagString(args, "repo") ?? process.env.PISA_REPO,
            eventId: flagString(args, "event-id"),
            requester: cliRequester(args),
          },
        }),
        "/tickets",
      );
      const task = taskOf(body);
      const daemon = (body.daemon ?? {}) as { alive?: boolean };
      if (daemon.alive === false) io.err("警告：守护进程心跳已过期，任务会一直排队。");
      if (!(args.flags.get("wait") && args.flags.get("json"))) {
        emitTask(io, args, task, String(body.message ?? "已入队"));
      }
      return args.flags.get("wait") ? await waitTask(io, transport, args, task.id) : EXIT.ok;
    }

    case "continue": {
      const parentId = args.positional[1];
      const brief = args.positional.slice(2).join(" ").trim();
      if (!parentId || !brief) throw new CliError(EXIT.refused, "用法：pisa continue <任务号> <新要求>");
      const body = ensure(
        await transport("/tickets", {
          method: "POST",
          body: { prompt: brief, parent: parentId, eventId: flagString(args, "event-id"), requester: cliRequester(args) },
        }),
        "/tickets",
      );
      const task = taskOf(body);
      if (!(args.flags.get("wait") && args.flags.get("json"))) {
        emitTask(io, args, task, String(body.message ?? "已入队"));
      }
      return args.flags.get("wait") ? await waitTask(io, transport, args, task.id) : EXIT.ok;
    }

    case "wait": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa wait <任务号>");
      return await waitTask(io, transport, args, id);
    }

    case "status": {
      const state = ensure(await transport("/state"), "/state");
      const exitCode = Number(state.exitCode ?? EXIT.ok);
      if (args.flags.get("json")) {
        json(io, state);
        return exitCode;
      }
      io.out(formatBoard(boardFrom(state)));
      io.out(daemonLine(state));
      const executor = (state.executor ?? {}) as { paused?: boolean };
      const problems = (state.problems ?? []) as string[];
      io.out(`调度器：${executor.paused ? "已暂停" : "运行中"} · 状态 ${String(state.state)}`);
      for (const problem of problems) io.err(problem);
      if (state.restartRequired) io.err("需要重启：配置在启动后变化，或刚合并了新代码");
      return exitCode;
    }

    case "list": {
      const query = new URLSearchParams();
      for (const name of ["repo", "status", "limit", "pr", "github-repo"] as const) {
        const value = flagString(args, name);
        if (value !== undefined) query.set(name, value);
      }
      const body = ensure(await transport(`/tickets?${query.toString()}`), "/tickets");
      const tasks = (body.tasks ?? []) as TaskJson[];
      if (args.flags.get("json")) {
        json(io, tasks);
        return EXIT.ok;
      }
      if (tasks.length === 0) io.out("(无任务)");
      for (const t of tasks) {
        const extra = t.prUrl ? ` · ${t.prUrl}` : "";
        io.out(`${t.id} · ${t.status} · ${t.repo} · ${preview(t.prompt, 60)}${extra}`);
      }
      return EXIT.ok;
    }

    case "show": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa show <任务号>");
      const body = ensure(await transport(`/tickets/${encodeURIComponent(id)}?tail=1`), `/tickets/${id}`);
      const task = taskOf(body);
      if (args.flags.get("json")) json(io, task);
      else taskHuman(io, cfg, task);
      return EXIT.ok;
    }

    case "logs": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa logs <任务号> [--tail N]");
      const count = Math.max(1, flagNumber(args, "tail") ?? 80);
      const body = ensure(await transport(`/tickets/${encodeURIComponent(id)}?tail=${count}`), `/tickets/${id}`);
      const lines = (body.logTail ?? []) as string[];
      if (args.flags.get("json")) {
        json(io, { id, logTail: lines });
        return EXIT.ok;
      }
      io.out(lines.length > 0 ? lines.join("\n") : "(日志为空)");
      return EXIT.ok;
    }

    case "stop":
    case "cancel": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa stop <任务号>");
      const body = ensure(await transport(`/tickets/${encodeURIComponent(id)}/stop`, { method: "POST" }), `/tickets/${id}/stop`);
      if (args.flags.get("json")) json(io, body);
      else io.out(String(body.message ?? `已停止 ${id}`));
      return EXIT.ok;
    }

    case "retry": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa retry <任务号>");
      const body = ensure(await transport(`/tickets/${encodeURIComponent(id)}/retry`, { method: "POST" }), `/tickets/${id}/retry`);
      if (args.flags.get("json")) json(io, body);
      else io.out(String(body.message ?? `已恢复 ${id}`));
      return EXIT.ok;
    }

    case "merge": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa merge <任务号> [--force]");
      const body = ensure(
        await transport(`/tickets/${encodeURIComponent(id)}/merge`, {
          method: "POST",
          body: { confirm: true, force: args.flags.get("force") === true },
        }),
        `/tickets/${id}/merge`,
      );
      if (args.flags.get("json")) json(io, body);
      else io.out(String(body.message ?? `已合并 ${id}`));
      return body.restartRequired ? EXIT.restart : EXIT.ok;
    }

    case "rewind": {
      const id = args.positional[1];
      if (!id) throw new CliError(EXIT.refused, "用法：pisa rewind <任务号> [--yes]");
      const path = `/tickets/${encodeURIComponent(id)}/rewind`;
      if (!args.flags.get("yes")) {
        const body = ensure(await transport(path), path);
        if (args.flags.get("json")) json(io, body);
        else io.out(String(body.text ?? "没有可撤销的副作用"));
        return EXIT.ok;
      }
      const res = await transport(path, { method: "POST", body: { confirm: true } });
      if (res.status === 409) throw new CliError(EXIT.component, String(res.body.error ?? res.body.message ?? "撤销失败"));
      const body = ensure(res, path);
      if (args.flags.get("json")) json(io, body);
      else io.out(String(body.message ?? `已撤销 ${id}`));
      return EXIT.ok;
    }

    case "executor": {
      const action = args.positional[1];
      if (action !== "pause" && action !== "resume") {
        throw new CliError(EXIT.refused, "用法：pisa executor pause|resume");
      }
      const body = ensure(
        await transport("/executor/pause", { method: "POST", body: { paused: action === "pause" } }),
        "/executor/pause",
      );
      if (args.flags.get("json")) json(io, body);
      else io.out(`调度器：${(body.executor as { paused?: boolean } | undefined)?.paused ? "已暂停" : "运行中"}`);
      return EXIT.ok;
    }

    case "repos": {
      const body = ensure(await transport("/state"), "/state");
      const rows = (body.repos ?? []) as Array<Record<string, unknown>>;
      if (args.flags.get("json")) json(io, rows);
      else if (rows.length === 0) io.out("(配置里没有仓库)");
      else for (const r of rows) io.out(`${String(r.alias)} · ${r.allowed ? "可用" : "未授权"} · ${String(r.path)}`);
      return EXIT.ok;
    }

    default:
      throw new CliError(EXIT.refused, `未知命令：${command}；pisa help 查看用法`);
  }
}

export async function runCli(argv: string[], options: CliOptions = {}): Promise<number> {
  const io: Io = { out: options.out ?? defaultIo.out, err: options.err ?? defaultIo.err };
  try {
    return await dispatch(io, argv, options.transport);
  } catch (err) {
    if (err instanceof CliError) {
      io.err(err.message);
      return err.code;
    }
    io.err(err instanceof Error ? err.message : String(err));
    return EXIT.component;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
