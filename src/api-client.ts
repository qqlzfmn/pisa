import type { Config } from "./config";

/** 管理命令的退出码：0 正常 · 1 需重启 · 2 部件错误 · 3 待配置 */
export const MGMT_EXIT = { ok: 0, restart: 1, component: 2, setup: 3 } as const;

export interface MgmtSettings {
  url: string;
  token: string;
}

export class MgmtError extends Error {
  constructor(
    readonly exit: number,
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/**
 * CLI 连接本机管理接口：默认用 web.port，PISA_MGMT_URL 可覆盖（`--web` 启动、端口不同）。
 * 未启用或缺少 token 都属于「待配置」，不发起请求。
 */
export function resolveMgmt(cfg: Config): { settings: MgmtSettings; error?: never } | { settings?: never; error: string } {
  const web = cfg.web;
  const tokenEnv = web?.tokenEnv ?? "PISA_WEB_TOKEN";
  const token = process.env[tokenEnv]?.trim();
  // 有 token 就直连回环端口：守护进程可能用 `--web` 启动而配置里 web.enabled 仍为 false
  if (!token) return { error: `缺少环境变量 ${tokenEnv}，CLI 无法向管理接口鉴权` };
  const override = process.env.PISA_MGMT_URL?.trim();
  const url = (override || `http://127.0.0.1:${web?.port ?? 8787}`).replace(/\/+$/, "");
  return { settings: { url, token } };
}

export interface MgmtRequestInit {
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
}

function exitOfStatus(status: number): number {
  if (status === 401 || status === 403) return MGMT_EXIT.setup;
  return MGMT_EXIT.component;
}

/** 调用管理接口；网络错误、非 JSON、HTTP 错误都收敛成带退出码的 MgmtError */
export async function mgmtRequest<T>(cfg: Config, path: string, init: MgmtRequestInit = {}): Promise<T> {
  const resolved = resolveMgmt(cfg);
  if (!resolved.settings) throw new MgmtError(MGMT_EXIT.setup, resolved.error);
  const { url, token } = resolved.settings;
  const headers: Record<string, string> = { "x-pisa-token": token };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new MgmtError(MGMT_EXIT.component, `无法连接管理接口 ${url}：${reason}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new MgmtError(MGMT_EXIT.component, `管理接口返回的不是 JSON（HTTP ${res.status}）`, res.status);
  }
  if (!res.ok) {
    const body = payload as { error?: string } | null;
    throw new MgmtError(exitOfStatus(res.status), body?.error ?? `管理接口返回 HTTP ${res.status}`, res.status, payload);
  }
  return payload as T;
}
