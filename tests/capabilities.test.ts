import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  capabilityEnv,
  describeCapabilities,
  formatCapabilityBrief,
  resolveCapabilities,
  type Capabilities,
} from "../src/capabilities";
import { DEFAULT_ENV_ALLOW, type Config } from "../src/config";
import { DEFAULT_GUARD_POLICY, parseGuardPolicy } from "../extensions/guard";
import { Store } from "../src/store";
import type { Task } from "../src/types";
import { readViolations } from "../src/worker";

const WORKDIR = "/work/repo";
const TEMP = tmpdir();

const worker = (patch: Partial<Config["worker"]> = {}): Config["worker"] => ({
  adapter: "omp",
  command: "omp",
  timeoutSec: 60,
  extraArgs: [],
  concurrency: 1,
  ...patch,
});

const base = (): Task => ({
  id: "t_cap",
  source: "test",
  channel: "cli",
  chatId: "c1",
  requester: "u1",
  repo: "pisa",
  prompt: "x",
  status: "queued",
  branch: null,
  prUrl: null,
  sessionId: null,
  baseRef: null,
  context: null,
  replyPr: null,
  replyIssue: null,
  replyRepo: null,
  mode: "work",
  priority: "normal",
  queuePriority: "normal",
  summary: null,
  error: null,
  createdAt: 0,
  startedAt: null,
  endedAt: null,
  cancelRequested: false,
});

describe("resolveCapabilities", () => {
  test("未配置时就是最紧的清单：只有工作副本与临时目录", () => {
    const caps = resolveCapabilities(worker(), WORKDIR, "pisa");
    expect(caps.envAllow).toEqual([...DEFAULT_ENV_ALLOW]);
    expect(caps.domains).toEqual([]);
    expect(caps.gui).toBe(false);
    expect(caps.blockedCommands).toEqual([]);
    expect(caps.writeDirs).toEqual([TEMP]);
    expect(caps.readDirs).toEqual([TEMP]);
  });

  test("readDirs 支持 ~ 与 $HOME：凭据目录的逃生门写得出来", () => {
    const caps = resolveCapabilities(
      worker({ capabilities: { default: { readDirs: ["~/.ssh", "$HOME/.aws"] } } }),
      WORKDIR,
      "pisa",
    );
    expect(caps.readDirs).toContain(resolve(homedir(), ".ssh"));
    expect(caps.readDirs).toContain(resolve(homedir(), ".aws"));
    expect(caps.readDirs).not.toContain(resolve(WORKDIR, "~/.ssh"));
  });

  test("default 与仓库配置取并集，相对目录按工作副本解析，gui 仓库优先", () => {
    const caps = resolveCapabilities(
      worker({
        capabilities: {
          default: {
            readDirs: ["../docs"],
            writeDirs: ["/var/cache/pisa"],
            envAllow: ["NPM_TOKEN"],
            domains: ["github.com"],
            gui: false,
            blockedCommands: ["ssh"],
          },
          repos: {
            pisa: { writeDirs: ["dist"], envAllow: ["GH_TOKEN"], domains: ["*.github.com"], gui: true, blockedCommands: ["scp"] },
            other: { domains: ["*"] },
          },
        },
      }),
      WORKDIR,
      "pisa",
    );
    expect(caps.readDirs).toContain("/work/docs");
    expect(caps.writeDirs).toContain("/var/cache/pisa");
    expect(caps.writeDirs).toContain("/work/repo/dist");
    expect(caps.envAllow).toEqual([...DEFAULT_ENV_ALLOW, "NPM_TOKEN", "GH_TOKEN"]);
    expect(caps.domains).toEqual(["github.com", "*.github.com"]);
    expect(caps.gui).toBe(true);
    expect(caps.blockedCommands).toEqual(["ssh", "scp"]);

    // 没有仓库配置的仓库继承 default
    const other = resolveCapabilities(worker({ capabilities: { default: { gui: true } } }), WORKDIR, "pisa");
    expect(other.gui).toBe(true);
    expect(other.domains).toEqual([]);
  });

  test("domains 里的 * 归一成不限制", () => {
    const caps = resolveCapabilities(worker({ capabilities: { default: { domains: ["*", "x.com"] } } }), WORKDIR);
    expect(caps.domains).toEqual(["*"]);
  });

  test("编码后的清单能被 guard 解析成同一份限制", () => {
    const caps = resolveCapabilities(
      worker({
        capabilities: {
          default: { writeDirs: ["/w/cache"], readDirs: ["/w/docs"], domains: ["api.github.com"], gui: true, blockedCommands: ["nc"] },
        },
      }),
      WORKDIR,
    );
    const policy = parseGuardPolicy(capabilityEnv(caps).PISA_CAPABILITIES);
    expect(policy.readDirs).toEqual(caps.readDirs);
    expect(policy.writeDirs).toEqual(caps.writeDirs);
    expect(policy.domains).toEqual(caps.domains);
    expect(policy.gui).toBe(caps.gui);
    expect(policy.blockedCommands).toEqual(caps.blockedCommands);

    // 缺失或损坏时按最紧策略回退
    expect(parseGuardPolicy(undefined).domains).toEqual([]);
    expect(parseGuardPolicy(undefined).gui).toBe(false);
    expect(parseGuardPolicy("{not json").blockedCommands).toEqual([]);
    expect(parseGuardPolicy(undefined).writeDirs).toEqual([resolve(tmpdir())]);
  });
});

describe("能力清单展示", () => {
  const caps = (patch: Partial<Capabilities> = {}): Capabilities => ({
    readDirs: [TEMP],
    writeDirs: [TEMP],
    envAllow: ["PATH"],
    domains: [],
    gui: false,
    blockedCommands: [],
    ...patch,
  });

  test("提示词段落不重复列出临时目录", () => {
    expect(formatCapabilityBrief(caps())).toContain("- 可读：工作副本、临时目录\n");
    const extra = formatCapabilityBrief(caps({ readDirs: [TEMP, "/w/docs"], writeDirs: [TEMP, "/w/out"] }));
    expect(extra).toContain("、/w/docs");
    expect(extra).toContain("、/w/out");
    expect(extra).not.toContain(TEMP);
    expect(extra).toContain("- 可访问域名：全部拒绝");
    expect(extra).toContain("- GUI：禁止");
  });

  test("启动日志按仓库列出清单，继承默认的标明", () => {
    const cfg = {
      worker: worker({
        capabilities: { default: { envAllow: ["NPM_TOKEN"], domains: ["github.com"], gui: true }, repos: { site: { domains: ["*.vercel.app"] } } },
      }),
      repos: [
        { alias: "pisa", path: "/w/pisa" },
        { alias: "site", path: "/w/site" },
      ],
    };
    const lines = describeCapabilities(cfg);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("默认");
    expect(lines[0]).toContain("环境=");
    expect(lines[0]).toContain("NPM_TOKEN");
    expect(lines[0]).toContain("域名=github.com");
    expect(lines[0]).toContain("GUI=开");
    expect(lines[1]).toContain("仓库 pisa（继承默认）");
    expect(lines[2]).toContain("域名=github.com、*.vercel.app");
  });
});

describe("任务记录里的能力与越界", () => {
  const root = mkdtempSync(join(tmpdir(), "pisa-cap-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("能力快照与越界记录都能按任务读回", () => {
    const store = new Store(join(root, "pisa.db"));
    store.insertTask(base());
    const caps = resolveCapabilities(worker(), WORKDIR, "pisa");
    store.setCapabilities("t_cap", caps);
    expect(store.get("t_cap")?.capabilities).toEqual(caps);

    store.recordViolations("t_cap", [
      { ts: 2, tool: "bash", detail: "curl x", reason: "访问域名不在能力清单内：x" },
      { ts: 1, tool: "write", detail: "/etc/a", reason: "路径在工作目录之外：/etc/a" },
    ]);
    expect(store.violations("t_cap")).toEqual([
      { ts: 1, tool: "write", detail: "/etc/a", reason: "路径在工作目录之外：/etc/a" },
      { ts: 2, tool: "bash", detail: "curl x", reason: "访问域名不在能力清单内：x" },
    ]);

    // 续跑时进度文件是累计的：整体替换不会重复累加
    store.recordViolations("t_cap", [{ ts: 3, tool: "bash", detail: "ssh", reason: "命令 ssh 不在能力清单内" }]);
    expect(store.violations("t_cap")).toHaveLength(1);
    store.db.close();
  });
});

describe("readViolations", () => {
  const root = mkdtempSync(join(tmpdir(), "pisa-viol-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("只取 blocked 行，坏行跳过", () => {
    const file = join(root, "p.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ ts: 1, type: "tool", tool: "bash", detail: "ls" }),
        "not json",
        JSON.stringify({ ts: 2, type: "blocked", tool: "bash", detail: "curl x", reason: "域名" }),
        JSON.stringify({ ts: 3, type: "blocked", tool: "write", detail: "/etc/a", reason: "路径" }),
      ].join("\n"),
    );
    expect(readViolations(file)).toEqual([
      { ts: 2, tool: "bash", detail: "curl x", reason: "域名" },
      { ts: 3, tool: "write", detail: "/etc/a", reason: "路径" },
    ]);
    expect(readViolations(join(root, "missing.jsonl"))).toEqual([]);
  });
});
