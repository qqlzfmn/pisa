// Worker 边界判定：纯函数，不执行 git、不读文件系统、不注册扩展。
// pisa-worker.ts 只负责事件接线；测试直接 import 本模块。

import { isAbsolute, relative, resolve, sep } from "node:path";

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

/** guard 从 PISA_CAPABILITY 恢复的能力：目录已含工作目录与运行时基线 */
export interface GuardCapability {
  read: string[];
  write: string[];
  domains: string[];
  gui: boolean;
}

/** 运行时基线：工具链与系统库只读；临时目录可写。它们不算配置放行的能力 */
const SYSTEM_READ = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt/homebrew",
  "/opt/local",
  "/System",
  "/Library/Frameworks",
  "/dev",
];

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value !== ""))];
}

function homeCaches(): string[] {
  const home = process.env.HOME;
  if (!home) return [];
  return [resolve(home, ".bun"), resolve(home, ".cache"), resolve(home, ".npm"), resolve(home, "Library/Caches")];
}

function tempWrites(): string[] {
  return unique([
    "/tmp",
    "/var/tmp",
    "/private/tmp",
    process.env.TMPDIR ?? "",
    process.env.TMP ?? "",
    process.env.TEMP ?? "",
  ].map((value) => (value ? resolve(value) : "")));
}

export function defaultCapability(workdir: string): GuardCapability {
  const read = unique([workdir, ...SYSTEM_READ, ...homeCaches()]);
  const write = unique([workdir, ...tempWrites()]);
  return { read, write, domains: [], gui: false };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 坏 JSON 或缺字段时回落到默认能力，避免环境缺失时静默放行 */
export function parseCapabilityEnv(raw: string | undefined, workdir: string): GuardCapability {
  const base = defaultCapability(workdir);
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      read: unique([...base.read, ...stringList(parsed.read)]),
      write: unique([...base.write, ...stringList(parsed.write)]),
      domains: stringList(parsed.domains).map((d) => d.toLowerCase()),
      gui: parsed.gui === true,
    };
  } catch {
    return base;
  }
}

function absolute(p: string, workdir: string): string {
  const home = process.env.HOME ?? "";
  const expanded = home && p === "~" ? home : home && p.startsWith("~/") ? resolve(home, p.slice(2)) : p;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(workdir, expanded);
}

function inside(abs: string, root: string): boolean {
  const rel = relative(resolve(root), abs);
  return rel === "" || rel === "." || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function outsideRoots(p: string, roots: readonly string[], label: string, workdir: string): string | null {
  const abs = absolute(p, workdir);
  return roots.some((root) => inside(abs, root)) ? null : `${label}：${p}`;
}

/** 文件工具按读/写判定；写目录同时可读 */
export function checkFilePath(p: string, cap: GuardCapability, write: boolean, workdir: string): string | null {
  return write
    ? outsideRoots(p, cap.write, "写路径不在可写目录", workdir)
    : outsideRoots(p, [...cap.read, ...cap.write], "读路径不在可读目录", workdir);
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
function parseGit(args: string[], cap: GuardCapability, workdir: string): GitCommand {
  let reason: string | null = null;
  const outside = (opt: string, value: string) => {
    const hit = outsideRoots(value, [...cap.read, ...cap.write], "路径不在可读目录", workdir);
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

function checkGit(args: string[], cap: GuardCapability, workdir: string): string | null {
  const { sub, args: rest, reason } = parseGit(args, cap, workdir);
  if (reason) return reason;
  const has = (pred: (t: string) => boolean) => rest.some(pred);
  const flagWithF = (t: string) =>
    t === "--force" || (t.startsWith("-") && !t.startsWith("--") && t.includes("f"));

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

const NETWORK_COMMANDS: Record<string, true> = {
  curl: true,
  wget: true,
  nc: true,
  ncat: true,
  netcat: true,
  ssh: true,
  scp: true,
  sftp: true,
  rsync: true,
  telnet: true,
  ftp: true,
  ping: true,
  dig: true,
  nslookup: true,
  host: true,
  gh: true,
};

const GIT_NETWORK_SUBS: Record<string, true> = {
  clone: true,
  fetch: true,
  pull: true,
  "ls-remote": true,
  submodule: true,
};

const PACKAGE_COMMANDS: Record<string, true> = {
  bun: true,
  npm: true,
  pnpm: true,
  yarn: true,
  pip: true,
  pip3: true,
  uv: true,
  cargo: true,
  go: true,
  gem: true,
  brew: true,
  apt: true,
  "apt-get": true,
  docker: true,
  podman: true,
};

const PACKAGE_ACTIONS: Record<string, true> = {
  install: true,
  i: true,
  add: true,
  update: true,
  upgrade: true,
  create: true,
  publish: true,
  require: true,
  sync: true,
  pull: true,
  login: true,
  get: true,
};

const DIRECT_HOST_COMMANDS: Record<string, true> = {
  curl: true,
  wget: true,
  ssh: true,
  scp: true,
  sftp: true,
  rsync: true,
  nc: true,
  ncat: true,
  netcat: true,
  telnet: true,
  ftp: true,
  ping: true,
  dig: true,
  nslookup: true,
  host: true,
};

const GUI_COMMANDS: Record<string, true> = {
  open: true,
  "xdg-open": true,
  "gnome-open": true,
  "kde-open": true,
  osascript: true,
  screencapture: true,
  xdotool: true,
  wtype: true,
  swaymsg: true,
  yabai: true,
  skhd: true,
};

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`]+/gi;

function hostFromUrl(url: string): string {
  const authority = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0] ?? "";
  const host = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  return (host.includes(":") ? host.slice(0, host.lastIndexOf(":")) : host).toLowerCase();
}

function hostFromToken(token: string): string {
  if (!token || token.startsWith("-")) return "";
  const afterAt = token.includes("@") ? token.slice(token.lastIndexOf("@") + 1) : token;
  const host = afterAt.split(":")[0]!.toLowerCase();
  return host === "localhost" || /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : "";
}

function domainAllowed(host: string, rules: readonly string[]): boolean {
  const h = host.toLowerCase();
  return rules.some((rule) => {
    const r = rule.toLowerCase();
    if (r.startsWith("*.")) return h === r.slice(2) || h.endsWith(r.slice(1));
    return h === r;
  });
}

/** 网络默认拒绝；声明 domains 后只允许名单内可识别的主机 */
function checkNetwork(head: string, args: string[], cap: GuardCapability): string | null {
  const urls = args.flatMap((arg) => arg.match(URL_RE) ?? []);
  const intentional =
    NETWORK_COMMANDS[head] === true ||
    (head === "git" && GIT_NETWORK_SUBS[args[0] ?? ""] === true) ||
    (PACKAGE_COMMANDS[head] === true && args.some((arg) => PACKAGE_ACTIONS[arg] === true));
  if (!intentional) return null;
  if (cap.domains.length === 0) return "未声明可访问域名，禁止网络访问";
  const hosts = urls.map(hostFromUrl).filter(Boolean);
  if (DIRECT_HOST_COMMANDS[head] === true) {
    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      const host = hostFromToken(arg);
      if (host) {
        hosts.push(host);
        break;
      }
    }
  }
  for (const host of hosts) {
    if (!domainAllowed(host, cap.domains)) return `域名不在白名单：${host}`;
  }
  return null;
}

function looksLikePath(token: string): boolean {
  if (!token || token.startsWith("-") || token.startsWith("$")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false;
  if (token.startsWith("~") || token.startsWith("/") || token.startsWith("./") || token.startsWith("../")) return true;
  return token.includes("/") && !token.includes("@") && !token.includes("://");
}

function splitPathList(value: string): string[] {
  if (!value.includes(":")) return [value];
  const parts = value.split(":");
  return parts.every((part) => part.startsWith("/") || part.startsWith("~")) ? parts : [value];
}

function pathCandidates(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(.+)$/.exec(token);
    if (assignment) {
      out.push(...splitPathList(assignment[1]!));
      continue;
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    if (eq > 0) {
      out.push(...splitPathList(token.slice(eq + 1)));
      continue;
    }
    if (looksLikePath(token)) out.push(token);
  }
  return out;
}

function checkPaths(tokens: readonly string[], cap: GuardCapability, workdir: string): string | null {
  for (const path of pathCandidates(tokens)) {
    const hit = outsideRoots(path, [...cap.read, ...cap.write], "路径不在可读目录", workdir);
    if (hit) return hit;
  }
  return null;
}

const WRITE_HEADS: Record<string, true> = {
  rm: true,
  rmdir: true,
  mkdir: true,
  touch: true,
  tee: true,
  truncate: true,
  chmod: true,
  chown: true,
};

/** cp/mv/ln/install 只把最后一个参数当写目标；其余写命令的全部路径参数都算目标 */
function writeTargets(head: string, args: readonly string[]): string[] {
  if (head === "cp" || head === "mv" || head === "ln" || head === "install") {
    return pathCandidates(args.slice(-1));
  }
  if (WRITE_HEADS[head] === true) return pathCandidates(args);
  if (head === "dd") return pathCandidates(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));
  return [];
}

function checkWriteTargets(head: string, args: readonly string[], tokens: readonly string[], cap: GuardCapability, workdir: string): string | null {
  for (const path of writeTargets(head, args)) {
    const hit = outsideRoots(path, cap.write, "写路径不在可写目录", workdir);
    if (hit) return hit;
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const redirect = /^[0-9]?>>?(.*)$/.exec(token);
    if (!redirect) continue;
    const target = redirect[1] || tokens[i + 1];
    if (!target || target === "&1" || target === "&2") continue;
    const hit = outsideRoots(target, cap.write, "写路径不在可写目录", workdir);
    if (hit) return hit;
  }
  return null;
}


const WRAPPERS: Record<string, true> = {
  command: true,
  exec: true,
  env: true,
  nohup: true,
  nice: true,
  time: true,
};

function checkSegment(tokens: string[], workdir: string, cap: GuardCapability, depth: number): string | null {
  let at = 0;
  while (
    at < tokens.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[at]!) || WRAPPERS[tokens[at]!])
  ) {
    at++;
  }
  const rest = tokens.slice(at);
  const head = rest[0] ?? "";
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
  if (head === "git") {
    const hit = checkGit(args, cap, workdir);
    if (hit) return hit;
  }

  const network = checkNetwork(head, args, cap);
  if (network) return network;
  if (!cap.gui && GUI_COMMANDS[head] === true) return "未声明 GUI 能力，禁止 GUI 命令";

  const writes = checkWriteTargets(head, args, tokens, cap, workdir);
  if (writes) return writes;
  const paths = checkPaths(tokens, cap, workdir);
  if (paths) return paths;

  // `bash -c "git push"`、`$(...)`、反引号：含空格的词当命令再判一次
  if (depth < 2) {
    for (const tok of tokens) {
      if (!/\s/.test(tok)) continue;
      const hit = scan(tok, workdir, cap, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function scan(cmd: string, workdir: string, cap: GuardCapability, depth: number): string | null {
  for (const seg of segments(cmd)) {
    const hit = checkSegment(seg, workdir, cap, depth);
    if (hit) return hit;
  }
  return null;
}

/** 命中返回原因，放行返回 null。cap 缺省为默认能力（工作目录 + 运行时基线） */
export function blockBash(cmd: string, workdir: string, cap = defaultCapability(workdir)): string | null {
  return scan(cmd, workdir, cap, 0);
}
