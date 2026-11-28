import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 出站文本的凭据形态。顺序有讲究：URL 查询参数先于通用 `key=value`，
 * 前者在 `&` 处截断，后者会把同一行剩下的参数一起吃成占位符。
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(bot\d+:[A-Za-z0-9_-]{20,})/g, "bot<redacted>"],
  [/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\s\S]*?(?=-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "$1<redacted>"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<redacted>"],
  [/(\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, "<redacted>"],
  [/(\bAKIA[0-9A-Z]{16}\b)/g, "<redacted>"],
  [/(\bxox[baprs]-[A-Za-z0-9-]{10,})/g, "<redacted>"],
  [/(\bgithub_pat_[A-Za-z0-9_]{20,})/g, "<redacted>"],
  [/([?&](?:token|key|secret|password)=)[^&\s"']+/gi, "$1<redacted>"],
  [/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s&"']+/gi, "$1<redacted>"],
  [/(gh[pousr]_[A-Za-z0-9]{20,})/g, "<redacted>"],
  [/(sk-[A-Za-z0-9]{16,})/g, "<redacted>"],
];

/** 单个任务日志的上限：超过即轮转出一代 .1 备份 */
export const LOG_MAX_BYTES = 10 * 1024 * 1024;

export function redact(line: string): string {
  let out = line;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

export class TaskLogger {
  private file: string;

  constructor(stateDir: string, taskId: string, private maxBytes = LOG_MAX_BYTES) {
    const dir = join(stateDir, "logs");
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${taskId}.log`);
  }

  write(stage: string, message: string): void {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      stage,
      msg: redact(message),
    });
    // 超限先轮转：改名覆盖上一代 .1，只保留一代，主文件继续写
    const size = existsSync(this.file) ? statSync(this.file).size : 0;
    if (size > 0 && size + Buffer.byteLength(line) + 1 > this.maxBytes) {
      renameSync(this.file, `${this.file}.1`);
    }
    appendFileSync(this.file, line + "\n");
  }

  path(): string {
    return this.file;
  }
}

export function ensureDir(p: string): void {
  mkdirSync(dirname(p), { recursive: true });
}

/** 读文件尾部；日志可能很大，只取最后 maxBytes */
export function readTail(path: string, maxBytes = 64 * 1024): string {
  const size = statSync(path).size;
  const start = Math.max(0, size - maxBytes);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

/** 非空行里的最后 count 行；尾部可能从半行开始，调用方按解析失败原样处理 */
export function tailLines(text: string, count: number): string[] {
  return text.split("\n").filter((line) => line.length > 0).slice(-count);
}
