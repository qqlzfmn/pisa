// Worker 边界判定：纯函数，不执行 git、不读文件系统、不注册扩展。
// pisa-worker.ts 只负责事件接线；测试直接 import 本模块。

import { isAbsolute, relative, resolve, sep } from "node:path";
import { blockedCommands, domainAllowed, hostsIn, NETWORK_COMMANDS, pathViolation, type RuntimeManifest } from "../src/capabilities";

/** path 解析后落在 workdir 之外时返回原因，否则 null */
export function outsideWorkdir(p: string, workdir: string): string | null {
  if (!workdir) return `工作目录未知，无法校验路径：${p}`;
  const root = resolve(workdir);
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".") return null;
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return `路径在工作目录之外：${p}`;
  }
  return null;
}

/** 空白只断词；这些字符断段。引号内的字符不参与 */
const SEGMENT_SEPARATORS = "\n\r;|&()`";
const WORD_SEPARATORS = " \t";

/** 按分隔符切段并切词，引号内容保留为一个词（`bash -c "git push"` 会得到一个含空格的词） */
function segments(cmd: string): string[][] {
  const out: string[][] = [];
  let seg: string[] = [];
  let word = "";
  let quote: string | null = null;

  const endWord = () => {
    if (word) seg.push(word);
    word = "";
  };
  const endSeg = () => {
    endWord();
    if (seg.length) out.push(seg);
    seg = [];
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < cmd.length) word += cmd[++i]!;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      word += cmd[++i]!;
      continue;
    }
    if (SEGMENT_SEPARATORS.includes(ch)) {
      endSeg();
      continue;
    }
    if (WORD_SEPARATORS.includes(ch)) {
      endWord();
      continue;
    }
    word += ch;
  }
  endSeg();
  return out;
}

/** git 全局选项中带值的项；`-C` 还能把仓库指到 workdir 之外 */
const GIT_VALUE_OPTS: Record<string, true> = {
  "-c": true,
  "-C": true,
  "--git-dir": true,
  "--work-tree": true,
  "--namespace": true,
  "--super-prefix": true,
  "--exec-path": true,
  "--config-env": true,
  "--attr-source": true,
};

const GIT_PATH_OPTS = ["-C", "--work-tree", "--git-dir"];

interface GitCommand {
  sub: string;
  args: string[];
  reason: string | null;
}

/** 剥离全局选项，返回子命令与剩余参数；路径型全局选项越界时 reason 非空 */
function parseGit(args: string[], workdir: string, caps: RuntimeManifest): GitCommand {
  let reason: string | null = null;
  const outside = (opt: string, value: string) => {
    const hit = pathViolation(value, "write", caps, workdir);
    if (hit && !reason) reason = `${opt} ${hit}`;
  };

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") {
      return { sub: args[i + 1] ?? "", args: args.slice(i + 2), reason };
    }
    if (!tok.startsWith("-")) {
      return { sub: tok, args: args.slice(i + 1), reason };
    }
    if (GIT_VALUE_OPTS[tok]) {
      const value = args[i + 1];
      if (value !== undefined) {
        if (GIT_PATH_OPTS.includes(tok)) outside(tok, value);
        i++;
      }
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      outside("-C", tok.slice(2)); // git 支持 -C<path> 紧贴写法
      continue;
    }
    const eq = tok.indexOf("=");
    if (eq > 0) {
      const opt = tok.slice(0, eq);
      if (GIT_PATH_OPTS.includes(opt)) outside(opt, tok.slice(eq + 1));
    }
  }
  return { sub: "", args: [], reason };
}

function checkGit(args: string[], workdir: string, caps: RuntimeManifest): string | null {
  const { sub, args: rest, reason } = parseGit(args, workdir, caps);
  if (reason) return reason;
  const has = (pred: (t: string) => boolean) => rest.some(pred);
  const flagWithF = (t: string) =>
    t === "--force" || (t.startsWith("-") && !t.startsWith("--") && t.includes("f"));

  if (sub === "fetch" || sub === "pull" || sub === "clone") {
    if (caps.domains.length === 0) return `未声明可访问域名，禁止 git ${sub}`;
    for (const host of hostsIn(rest)) {
      if (!domainAllowed(host, caps.domains)) return `未声明的可访问域名：${host}`;
    }
  }

  switch (sub) {
    case "push":
      return "禁止 git push";
    case "rebase":
      return "禁止 git rebase";
    case "reset":
      return has((t) => t.startsWith("--hard")) ? "禁止 git reset --hard" : null;
    case "clean":
      return has(flagWithF) ? "禁止 git clean -f" : null;
    case "checkout":
      return rest.length === 0 || rest[0] === "--" ? null : "禁止切换分支；只允许 git checkout -- <path> 恢复文件";
    case "switch":
      return rest.length === 0 ? null : "禁止切换分支";
    case "worktree":
      return rest[0] === "remove" || rest[0] === "prune" ? "禁止 git worktree remove/prune" : null;
    case "branch":
      return has((t) => t === "-D" || t === "-d" || t === "--delete") ? "禁止删除分支" : null;
    case "commit":
      return has((t) => t.startsWith("--amend")) ? "禁止 git commit --amend" : null;
    default:
      return null;
  }
}

const WRAPPERS: Record<string, true> = {
  command: true,
  exec: true,
  env: true,
  nohup: true,
  nice: true,
  time: true,
};

const WRITE_ALL: Record<string, true> = {
  rm: true,
  rmdir: true,
  unlink: true,
  mkdir: true,
  touch: true,
  tee: true,
  truncate: true,
  shred: true,
};
const WRITE_LAST: Record<string, true> = { cp: true, mv: true, ln: true, install: true };
const DEV_SINKS = /^\/dev\/(?:null|stdout|stderr|tty)$|^\/proc\/self\/fd\/\d+$/;

/** 默认清单：只限工作副本，域名与 GUI 都拒绝；与 src/capabilities.ts 的默认值一致 */
const DEFAULT_CAPS: RuntimeManifest = {
  read: ["."],
  write: ["."],
  domains: [],
  gui: false,
  blocked: blockedCommands({ domains: [], gui: false, blocked: [] }),
};

function isPathArg(t: string): boolean {
  return t !== "-" && !t.startsWith("-") && !t.startsWith("&") && !/^\d+$/.test(t) && !t.includes("://");
}

/** 文件修改类命令的写目标校验；重定向单独处理 */
function mutationViolation(
  head: string,
  args: string[],
  workdir: string,
  caps: RuntimeManifest,
): string | null {
  const write = (p: string) => pathViolation(p, "write", caps, workdir);

  if (head === "dd") {
    for (const arg of args) {
      if (!arg.startsWith("of=")) continue;
      const hit = write(arg.slice(3));
      if (hit) return hit;
    }
    return null;
  }
  if (WRITE_ALL[head]) {
    for (const arg of args) {
      if (!isPathArg(arg)) continue;
      const hit = write(arg);
      if (hit) return hit;
    }
    return null;
  }
  if (WRITE_LAST[head]) {
    const paths = args.filter(isPathArg);
    const target = paths[paths.length - 1];
    return target ? write(target) : null;
  }
  if (head === "sed" && args.some((t) => t.startsWith("--in-place") || /^-[A-Za-z]*i/.test(t))) {
    const paths = args.filter(isPathArg);
    const files = args.some((t) => t === "-e" || t.startsWith("--expression=")) ? paths : paths.slice(1);
    for (const file of files) {
      const hit = write(file);
      if (hit) return hit;
    }
  }
  return null;
}

/** `>` / `>>` / `2>` 的写目标必须落在可写目录；`/dev/null` 这类 sink 放行 */
function redirectionViolation(tokens: string[], workdir: string, caps: RuntimeManifest): string | null {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const inline = /^(?:\d*|&)>>?\|?(.+)$/.exec(tok);
    if (inline) {
      const target = inline[1]!;
      if (!target.startsWith("&") && !DEV_SINKS.test(target)) {
        const hit = pathViolation(target, "write", caps, workdir);
        if (hit) return hit;
      }
      continue;
    }
    if (!/^(?:\d*|&)>>?\|?$/.test(tok)) continue;
    const target = tokens[i + 1];
    if (!target || target.startsWith("&") || DEV_SINKS.test(target)) continue;
    const hit = pathViolation(target, "write", caps, workdir);
    if (hit) return hit;
  }
  return null;
}

function checkSegment(
  tokens: string[],
  workdir: string,
  caps: RuntimeManifest,
  depth: number,
): string | null {
  let at = 0;
  while (
    at < tokens.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[at]!) || WRAPPERS[tokens[at]!])
  ) {
    at++;
  }
  const rest = tokens.slice(at);
  const rawHead = rest[0] ?? "";
  const head = rawHead.includes("/") ? rawHead.slice(rawHead.lastIndexOf("/") + 1) : rawHead;
  const args = rest.slice(1);

  if (head === "sudo") return "禁止 sudo";
  if (head === "rm" && rest.some((t) => t === "/" || t.startsWith("/*"))) {
    return "禁止删除根目录";
  }
  if (
    (head === "chmod" || head === "chown") &&
    rest.some((t) => t === "/etc" || t.startsWith("/etc/"))
  ) {
    return `禁止 ${head} /etc`;
  }
  if (caps.blocked.includes(head)) return `未在能力清单放行：${head}`;
  if (head === "git") {
    const hit = checkGit(args, workdir, caps);
    if (hit) return hit;
  }
  if (caps.domains.length > 0 && NETWORK_COMMANDS.includes(head)) {
    for (const host of hostsIn(args)) {
      if (!domainAllowed(host, caps.domains)) return `未声明的可访问域名：${host}`;
    }
  }
  const mutation = mutationViolation(head, args, workdir, caps);
  if (mutation) return mutation;
  const redirect = redirectionViolation(tokens, workdir, caps);
  if (redirect) return redirect;

  // `bash -c "git push"`、`$(...)`、反引号：含空格的词当命令再判一次
  if (depth < 2) {
    for (const tok of tokens) {
      if (!/\s/.test(tok)) continue;
      const hit = scan(tok, workdir, caps, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function scan(cmd: string, workdir: string, caps: RuntimeManifest, depth: number): string | null {
  for (const seg of segments(cmd)) {
    const hit = checkSegment(seg, workdir, caps, depth);
    if (hit) return hit;
  }
  return null;
}

/**
 * 命中返回原因，放行返回 null。
 * 不传 caps 时按默认清单判定：只有工作副本可读写，域名与 GUI 一律拒绝。
 */
export function blockBash(cmd: string, workdir: string, caps: RuntimeManifest = DEFAULT_CAPS): string | null {
  return scan(cmd, workdir, caps, 0);
}
