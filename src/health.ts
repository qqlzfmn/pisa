import { existsSync, statSync } from "node:fs";
import type { Config } from "./config";
import { isGitRepo } from "./git";
import type { Store } from "./store";
import { daemonState } from "./status";

/**
 * 管理面的健康码：CLI 直接把它当退出码，脚本不解析文案。
 * 0 正常 · 1 配置已变需重启 · 2 部件错误 · 3 待配置
 */
export type HealthCode = 0 | 1 | 2 | 3;

export interface Health {
  ok: boolean;
  code: HealthCode;
  label: string;
  reasons: string[];
}

export interface HealthInput {
  cfg: Config;
  store: Store;
  configPath: string;
  /** 进程启动时间；配置文件的 mtime 晚于它即需要重启 */
  startedAt: number;
  /** token 是否来自环境变量；一次性 token 无法被 CLI 读取，视为未配置 */
  tokenConfigured: boolean;
  now?: () => number;
}

const LABEL: Record<HealthCode, string> = {
  0: "正常",
  1: "需要重启",
  2: "部件错误",
  3: "待配置",
};

function workerFound(command: string): boolean {
  if (command.includes("/")) return existsSync(command);
  return Bun.which(command) !== null;
}

/**
 * 按「配置 → 部件 → 重启」的优先级算健康码：前一类不通过时，后面的检查没有意义。
 * 只读配置与文件系统，不在请求热路径里启动 git 子进程的调用方负责缓存。
 */
export function assessHealth(input: HealthInput): Health {
  const { cfg, store, configPath, startedAt, tokenConfigured } = input;
  const setup: string[] = [];
  if (!tokenConfigured) setup.push("管理接口 token 未配置（web.tokenEnv 指向的环境变量为空）");
  if (cfg.repos.length === 0) setup.push("配置里没有仓库");
  if (!existsSync(configPath)) setup.push(`找不到配置文件：${configPath}`);
  if (setup.length > 0) return { ok: false, code: 3, label: LABEL[3], reasons: setup };

  const component: string[] = [];
  for (const repo of cfg.repos) {
    if (!isGitRepo(repo.path)) component.push(`仓库 ${repo.alias} 不是 git 仓库：${repo.path}`);
  }
  if (!workerFound(cfg.worker.command)) component.push(`Worker 命令不存在：${cfg.worker.command}`);
  const daemon = daemonState(store, input.now?.() ?? Date.now());
  if (!daemon.alive) component.push("守护进程心跳已过期");
  if (component.length > 0) return { ok: false, code: 2, label: LABEL[2], reasons: component };

  try {
    if (statSync(configPath).mtimeMs > startedAt) {
      return { ok: false, code: 1, label: LABEL[1], reasons: ["配置文件在进程启动后修改过，需重启生效"] };
    }
  } catch {
    // 配置文件在检查窗口里消失：交给下一次检查，按当前进程仍可服务处理
  }
  return { ok: true, code: 0, label: LABEL[0], reasons: [] };
}
