// Worker 边界判定：纯函数，不执行 git、不读文件系统、不注册扩展。
// pisa-worker.ts 只负责事件接线；测试直接 import 本模块。

import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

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

/**
 * 能力清单：任务开始执行时由 core 解析后通过 PISA_CAPABILITIES 交过来。
 * 缺失或损坏时按最紧的清单处理（默认拒绝），不因为读不到配置而放宽。
 */
export interface GuardPolicy {
  /** 工作副本之外额外可读的目录 */
  readDirs: string[];
  /** 工作副本之外额外可写的目录；平台临时目录始终在内 */
  writeDirs: string[];
  /** 允许出现的域名；`*` 不限制，空数组全部拒绝 */
  domains: string[];
  /** 是否允许 GUI/浏览器类工具 */
  gui: boolean;
  /** 在基础 denylist 之上额外禁止的命令名 */
  blockedCommands: string[];
}

export interface GuardContext {
  workdir: string;
  policy: GuardPolicy;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

export const DEFAULT_GUARD_POLICY: GuardPolicy = {
  readDirs: [],
  writeDirs: [],
  domains: [],
  gui: false,
  blockedCommands: [],
};

/** 平台临时目录始终可写：编译与测试都要用，不算额外能力 */
function withTemp(dirs: readonly string[]): string[] {
  const temp = resolve(tmpdir());
  return dirs.includes(temp) ? [...dirs] : [...dirs, temp];
}

export function parseGuardPolicy(raw?: string | null): GuardPolicy {
  if (!raw) return { ...DEFAULT_GUARD_POLICY, writeDirs: withTemp([]) };
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return {
      readDirs: stringList(obj.readDirs),
      writeDirs: withTemp(stringList(obj.writeDirs)),
      domains: stringList(obj.domains),
      gui: obj.gui === true,
      blockedCommands: stringList(obj.blockedCommands),
    };
  } catch {
    return { ...DEFAULT_GUARD_POLICY, writeDirs: withTemp([]) };
  }
}

/** 落在 workdir 或任一额外目录内放行；否则返回原因（沿用 outsideWorkdir 的说法） */
export function outsideAllowed(p: string, workdir: string, extraDirs: readonly string[]): string | null {
  const base = outsideWorkdir(p, workdir);
  if (!base) return null;
  if (!workdir) return base;
  const abs = isAbsolute(p) ? resolve(p) : resolve(resolve(workdir), p);
  for (const dir of extraDirs) {
    const rel = relative(resolve(dir), abs);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) return null;
  }
  return base;
}

/** MCP 工具名可能带 server 前缀；只看最后一段 */
function toolBase(name: string): string {
  return name.split("__").pop() ?? name;
}

const GUI_TOOL = /(^|_)(browser|chrome|chromium|playwright|puppeteer|selenium|computer)(_|$)/i;
const WRITE_TOOL = /(^|_)(write|edit|ast_edit|apply_patch|multi_edit|patch|delete|remove|move|rename|mkdir|touch|create)$/i;
const PATH_KEYS = ["path", "file_path", "filePath", "target"];

export function isGuiTool(name: string): boolean {
  return GUI_TOOL.test(toolBase(name));
}

/**
 * 工具调用的能力判定：GUI 开关 + 路径是否落在可读/可写清单内。
 * 写类工具按名字判定，未知工具按读处理（默认更紧）。
 */
export function blockToolCall(name: string, input: Record<string, unknown>, ctx: GuardContext): string | null {
  if (!ctx.policy.gui && isGuiTool(name)) return `GUI 能力未开启：${name}`;
  const write = WRITE_TOOL.test(toolBase(name));
  const dirs = write ? ctx.policy.writeDirs : [...ctx.policy.readDirs, ...ctx.policy.writeDirs];
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value !== "string" || value === "") continue;
    const abs = expandPath(value, ctx.workdir);
    const credential = credentialPathReason(value, ctx.workdir, ctx.policy);
    if (credential) return credential;
    const reason = outsideAllowed(abs, ctx.workdir, dirs);
    if (reason) return reason;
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
function parseGit(args: string[], workdir: string): GitCommand {
  let reason: string | null = null;
  const outside = (opt: string, value: string) => {
    const hit = outsideWorkdir(value, workdir);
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

function checkGit(args: string[], workdir: string): string | null {
  const { sub, args: rest, reason } = parseGit(args, workdir);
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

const WRAPPERS: Record<string, true> = {
  command: true,
  exec: true,
  env: true,
  nohup: true,
  nice: true,
  time: true,
};

/** 这些命令的参数是写入目标；`cp`/`mv` 只看最后一个参数 */
const WRITE_PATH_HEADS: Record<string, true> = {
  rm: true,
  rmdir: true,
  mkdir: true,
  touch: true,
  truncate: true,
  tee: true,
  chmod: true,
  chown: true,
  ln: true,
};
const DEST_ONLY_HEADS: Record<string, true> = { cp: true, mv: true, install: true, rsync: true };

/** `-C v`、`-Cv`、`--directory v`、`--directory=v` 的取值；只用于具体命令，不猜其它参数 */
function optionValues(args: readonly string[], short: string, long?: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === `-${short}` || (long !== undefined && tok === long)) {
      const value = args[i + 1];
      if (value !== undefined) {
        out.push(value);
        i++;
      }
      continue;
    }
    if (long !== undefined && tok.startsWith(`${long}=`)) {
      out.push(tok.slice(long.length + 1));
      continue;
    }
    const cluster = tok.length > 1 && tok.startsWith("-") && !tok.startsWith("--") ? tok : null;
    const at = cluster ? cluster.indexOf(short, 1) : -1;
    if (!cluster || at < 0) continue;
    const glued = cluster.slice(at + 1);
    if (glued) {
      out.push(glued);
      continue;
    }
    const value = args[i + 1];
    if (value !== undefined) {
      out.push(value);
      i++;
    }
  }
  return out;
}

/** sed 的文件参数：有 -e/-f/--expression/--file 时非选项词都是文件，否则第一个是脚本 */
function sedFileOperands(args: readonly string[]): string[] {
  const takesScript = args.some(
    (t) =>
      t === "-e" ||
      t === "-f" ||
      t === "--expression" ||
      t === "--file" ||
      t.startsWith("--expression=") ||
      t.startsWith("--file=") ||
      /^-[ef].+/.test(t),
  );
  const withValue: Record<string, true> = {
    "-e": true,
    "-f": true,
    "--expression": true,
    "--file": true,
    "-l": true,
    "--line-length": true,
  };
  const files: string[] = [];
  let scripted = takesScript;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (withValue[tok]) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    if (!scripted) {
      scripted = true;
      continue;
    }
    files.push(tok);
  }
  return files;
}

/**
 * 就地写入/解包类命令的写入目标：sed -i 的文件、dd 的 of=、unzip 的 -d、tar 的 -C。
 * 其它命令的写入目标由 WRITE_PATH_HEADS / DEST_ONLY_HEADS 处理。
 */
function implicitWriteTargets(head: string, args: readonly string[]): string[] {
  switch (head) {
    case "sed": {
      const inPlace = args.some(
        (t) =>
          t === "--in-place" ||
          t.startsWith("--in-place=") ||
          (t.length > 1 && t.startsWith("-") && !t.startsWith("--") && t.includes("i")),
      );
      return inPlace ? sedFileOperands(args) : [];
    }
    case "dd":
      return args.filter((t) => t.startsWith("of=")).map((t) => t.slice(3));
    case "unzip":
      return optionValues(args, "d");
    case "tar":
      return optionValues(args, "C", "--directory");
    default:
      return [];
  }
}

const URL_HOST = /\b(?:https?|wss?|ftp):\/\/([^\s/'"<>`?#]+)/gi;
const SCP_HOST = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}):/g;

function normalizeHost(raw: string): string {
  const afterUser = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
  return afterUser.replace(/:\d+$/, "").toLowerCase().replace(/\.$/, "");
}

function normalizeDomain(entry: string): string {
  return entry
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^[^@/]*@/, "")
    .replace(/^\.?\*\.?/, "")
    .split("/")[0]!
    .split(":")[0]!
    .replace(/\.$/, "");
}

function hostAllowed(host: string, domains: readonly string[]): boolean {
  if (domains.includes("*")) return true;
  return domains.some((entry) => {
    const domain = normalizeDomain(entry);
    return domain !== "" && (host === domain || host.endsWith(`.${domain}`));
  });
}

/** 命令词里出现的 URL / `git@host:` 都算访问；未列出的域名拒绝 */
function domainReason(token: string, domains: readonly string[]): string | null {
  if (domains.includes("*")) return null;
  const hosts = new Set<string>();
  for (const match of token.matchAll(URL_HOST)) hosts.add(normalizeHost(match[1]!));
  for (const match of token.matchAll(SCP_HOST)) hosts.add(normalizeHost(match[1]!));
  for (const host of hosts) {
    if (host && !hostAllowed(host, domains)) return `访问域名不在能力清单内：${host}`;
  }
  return null;
}

/** `> /x`、`2>>x`、`x>/y` 都取重定向目标 */
function redirectTargets(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.includes("://")) continue;
    if (/^(?:&|\d)?>>?\|?$/.test(token) || token === "<>") {
      const next = tokens[i + 1];
      if (next) out.push(next);
      continue;
    }
    const glued = /^[^>]*>>?(.+)$/.exec(token);
    if (glued) out.push(glued[1]!);
  }
  return out;
}

/** 凭据文件与目录（相对 home）：命中即拒绝，例外只有 policy 的额外目录与工作副本 */
const HOME_CREDENTIAL_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".netrc",
  ".npmrc",
  ".git-credentials",
  ".docker/config.json",
  ".config/gh",
];
const SYSTEM_CREDENTIAL_PATHS = ["/etc/shadow"];

/** `~`、`$HOME`、`${HOME}` 展开；其余相对路径以 workdir 为基准 */
function expandPath(raw: string, workdir: string): string {
  const home = homedir();
  let p = raw;
  for (const prefix of ["~", "$HOME", "${HOME}"]) {
    if (p === prefix) {
      p = home;
      break;
    }
    if (p.startsWith(`${prefix}/`)) {
      p = resolve(home, p.slice(prefix.length + 1));
      break;
    }
  }
  return isAbsolute(p) ? resolve(p) : resolve(workdir, p);
}

/**
 * 凭据路径判定：bash 的参数与文件工具路径都过这里。
 * 读能力默认不含 home 下的密钥；确实要读时把目录写进 readDirs，逃生门只有配置。
 */
function credentialPathReason(token: string, workdir: string, policy: GuardPolicy): string | null {
  let raw = token.replace(/^['"]|['"]$/g, "");
  if (raw.startsWith("-") && raw.includes("=")) raw = raw.slice(raw.indexOf("=") + 1);
  if (!raw || raw.startsWith("-") || raw.startsWith("&")) return null;
  const abs = expandPath(raw, workdir);
  const home = resolve(homedir());
  const hit =
    HOME_CREDENTIAL_PATHS.some((entry) => outsideAllowed(abs, resolve(home, entry), []) === null) ||
    SYSTEM_CREDENTIAL_PATHS.includes(abs);
  if (!hit) return null;
  const dirs = [...policy.readDirs, ...policy.writeDirs].map((dir) => expandPath(dir, workdir));
  if (outsideAllowed(abs, workdir, dirs) === null) return null;
  return `凭据路径不在能力清单内：${raw}`;
}

/** 绝对路径与 `~` 路径才校验；相对路径仍视为工作副本内的写入 */
function writeTargetReason(token: string, workdir: string, policy: GuardPolicy): string | null {
  const raw = token.replace(/^['"]|['"]$/g, "");
  if (!raw || raw.startsWith("&") || raw.startsWith("/dev/")) return null;
  const path = /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/.test(raw) ? expandPath(raw, workdir) : raw;
  if (!isAbsolute(path)) return null;
  const reason = outsideAllowed(path, workdir, policy.writeDirs);
  return reason ? `写入目录不在能力清单内：${raw}` : null;
}

function checkSegment(tokens: string[], workdir: string, depth: number, policy?: GuardPolicy): string | null {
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
    const hit = checkGit(args, workdir);
    if (hit) return hit;
  }

  if (policy) {
    const blocked = policy.blockedCommands;
    if (blocked.length > 0 && (blocked.includes(head) || blocked.includes(basename(head)))) {
      return `命令 ${head} 不在能力清单内`;
    }
    for (const token of tokens) {
      const reason = domainReason(token, policy.domains);
      if (reason) return reason;
      const credential = credentialPathReason(token, workdir, policy);
      if (credential) return credential;
    }
    for (const target of redirectTargets(tokens)) {
      const reason = writeTargetReason(target, workdir, policy);
      if (reason) return reason;
    }
    if (WRITE_PATH_HEADS[head]) {
      for (const arg of args) {
        const reason = writeTargetReason(arg, workdir, policy);
        if (reason) return reason;
      }
    } else if (DEST_ONLY_HEADS[head] && args.length >= 2) {
      const reason = writeTargetReason(args[args.length - 1]!, workdir, policy);
      if (reason) return reason;
    }
    for (const target of implicitWriteTargets(head, args)) {
      const reason = writeTargetReason(target, workdir, policy);
      if (reason) return reason;
    }
  }

  // `bash -c "git push"`、`$(...)`、反引号：含空格的词当命令再判一次
  if (depth < 2) {
    for (const tok of tokens) {
      if (!/\s/.test(tok)) continue;
      const hit = scan(tok, workdir, depth + 1, policy);
      if (hit) return hit;
    }
  }
  return null;
}

function scan(cmd: string, workdir: string, depth: number, policy?: GuardPolicy): string | null {
  for (const seg of segments(cmd)) {
    const hit = checkSegment(seg, workdir, depth, policy);
    if (hit) return hit;
  }
  return null;
}

/** 命中返回原因，放行返回 null。workdir 用于判定 `-C` / `--work-tree` / `--git-dir` 越界；policy 缺失时不做能力判定 */
export function blockBash(cmd: string, workdir: string, policy?: GuardPolicy): string | null {
  return scan(cmd, workdir, 0, policy);
}
