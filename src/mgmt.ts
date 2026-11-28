import type { Config } from "./config";
import type { DaemonState, TaskJson } from "./status";
import type { SlotState } from "./slots";
import type { WindowMetrics } from "./metrics";
import type { Store } from "./store";
import type { TaskStatus } from "./types";

/** 执行器暂停状态落在 meta 表，重启后仍然有效 */
const EXECUTOR_PAUSED_META = "executor.paused";

/** 管理接口的连接超时；本机请求不该等太久 */
export const MGMT_TIMEOUT_MS = 15_000;

export function executorPaused(store: Store): boolean {
  return store.getMeta(EXECUTOR_PAUSED_META) === "1";
}

export function setExecutorPaused(store: Store, paused: boolean): boolean {
  store.setMeta(EXECUTOR_PAUSED_META, paused ? "1" : "0");
  return paused;
}

/** 任务投影的最小形状：Web 看板在 TaskJson 上加了中文状态标签 */
export type MgmtTicket = TaskJson & { statusLabel: string };

export interface MgmtExecutorState {
  paused: boolean;
}

export interface MgmtState {
  ok: boolean;
  daemon: DaemonState;
  slots: SlotState;
  counts: Record<TaskStatus, number>;
  total: number;
  running: MgmtTicket[];
  queued: Array<MgmtTicket & { queueReason: string }>;
  finished: MgmtTicket[];
  last24h: WindowMetrics;
  repos: string[];
  executor: MgmtExecutorState;
  restartRequired: boolean;
  uptimeSec: number;
  configPath: string;
}

export interface MgmtEffect {
  kind: string;
  target: string;
  detail: string | null;
  createdAt: number;
}

export interface MgmtTicketDetail {
  ok: boolean;
  ticket: MgmtTicket;
  effects: MgmtEffect[];
  logTail: string[];
}

export interface ManagementTarget {
  baseUrl: string;
  token: string;
}

/** 管理接口没有配置：CLI 据此退 3，而不是静默读库 */
export class MgmtUnconfiguredError extends Error {}

/** 管理接口不可达、返回错误或坏 JSON：CLI 据此退 2 */
export class MgmtComponentError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * 从配置解析管理接口地址与 token。
 * token 只从环境变量取，避免写进配置或命令行历史。
 */
export function managementTarget(cfg: Config): ManagementTarget {
  const web = cfg.web;
  if (!web?.enabled) {
    throw new MgmtUnconfiguredError("管理接口未启用：在配置里设置 web.enabled=true 后重启 pisa");
  }
  const token = process.env[web.tokenEnv]?.trim();
  if (!token) {
    throw new MgmtUnconfiguredError(`管理接口 token 未配置：设置环境变量 ${web.tokenEnv}`);
  }
  return { baseUrl: `http://127.0.0.1:${web.port}`, token };
}

function errorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    for (const key of ["error", "message"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return `管理接口返回 HTTP ${status}`;
}

/** 调管理接口；非 2xx 抛 MgmtComponentError，调用方按统一退出码处理 */
export async function mgmtRequest(
  target: ManagementTarget,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${target.baseUrl}${path}`, {
      method,
      headers: {
        "x-pisa-token": target.token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(MGMT_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new MgmtComponentError(`管理接口不可达：${reason}`);
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new MgmtComponentError(`管理接口返回非 JSON（HTTP ${res.status}）`, res.status);
  }
  if (!res.ok) throw new MgmtComponentError(errorMessage(parsed, res.status), res.status);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MgmtComponentError("管理接口返回的不是 JSON 对象", res.status);
  }
  return parsed as Record<string, unknown>;
}
