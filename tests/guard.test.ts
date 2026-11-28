import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { blockBash, blockToolCall, outsideWorkdir, type GuardPolicy } from "../extensions/guard";

const WORKDIR = "/work/repo";

const blocked = (cmd: string): string | null => blockBash(cmd, WORKDIR);

describe("blockBash · git push", () => {
  test("裸 push 拦截", () => {
    expect(blocked("git push")).toContain("push");
  });

  test("git 全局选项在子命令前也拦截", () => {
    expect(blocked("git -c user.name=x -c user.email=y push origin main")).toContain("push");
    expect(blocked("git --no-pager push origin main")).toContain("push");
    expect(blocked("git --paginate push")).toContain("push");
  });

  test("-C 指向 workdir 之外拦截", () => {
    expect(blocked("git -C /work/other push")).not.toBeNull();
    expect(blocked("git -C ../../main push")).not.toBeNull();
    expect(blocked("git --git-dir=/work/other/.git push")).not.toBeNull();
  });

  test("-C 指向 workdir 之内但仍是 push，拦截", () => {
    expect(blocked("git -C sub push")).toContain("push");
  });

  test("复合命令与包装命令不能绕过", () => {
    expect(blocked("cd sub && git push origin main")).toContain("push");
    expect(blocked("bun test; git push")).toContain("push");
    expect(blocked('bash -c "git push origin main"')).toContain("push");
    expect(blocked("echo $(git push)")).toContain("push");
  });
});

describe("blockBash · 仓库路径越界", () => {
  test("-C 指向 workdir 之外，非 push 也拦截", () => {
    expect(blocked("git -C /work/other status")).not.toBeNull();
    expect(blocked("git --work-tree=/work/other status")).not.toBeNull();
    expect(blocked("git -C .. status")).not.toBeNull();
    expect(blocked("git -C/work/other status")).not.toBeNull();
  });

  test("-C 在 workdir 之内放行", () => {
    expect(blocked("git -C sub status")).toBeNull();
    expect(blocked("git -C /work/repo status")).toBeNull();
  });
});

describe("blockBash · 分支与历史", () => {
  test("checkout / switch 分支拦截", () => {
    expect(blocked("git checkout main")).not.toBeNull();
    expect(blocked("git checkout -b feat")).not.toBeNull();
    expect(blocked("git switch main")).not.toBeNull();
    expect(blocked("git -c core.quotepath=false checkout main")).not.toBeNull();
  });

  test("checkout -- <path> 只恢复文件，放行", () => {
    expect(blocked("git checkout -- src/a.ts")).toBeNull();
  });

  test("worktree remove/prune 拦截，list 放行", () => {
    expect(blocked("git worktree remove .pisa/wt")).not.toBeNull();
    expect(blocked("git worktree prune")).not.toBeNull();
    expect(blocked("git worktree list")).toBeNull();
  });

  test("branch 删除拦截，列举放行", () => {
    expect(blocked("git branch -D feat")).not.toBeNull();
    expect(blocked("git branch -d feat")).not.toBeNull();
    expect(blocked("git branch")).toBeNull();
  });

  test("rebase 与 commit --amend 拦截", () => {
    expect(blocked("git rebase main")).not.toBeNull();
    expect(blocked("git -c user.name=p rebase --onto main")).not.toBeNull();
    expect(blocked("git commit --amend -m x")).not.toBeNull();
    expect(blocked("git commit -m 'feat: x'")).toBeNull();
  });

  test("reset --hard 与 clean -f 拦截，其它形态放行", () => {
    expect(blocked("git reset --hard HEAD")).not.toBeNull();
    expect(blocked("git -C sub reset --hard")).not.toBeNull();
    expect(blocked("git reset HEAD")).toBeNull();
    expect(blocked("git clean -fd")).not.toBeNull();
    expect(blocked("git clean --force")).not.toBeNull();
    expect(blocked("git clean -n")).toBeNull();
  });
});

describe("blockBash · 破坏性命令", () => {
  test("sudo 与根目录删除拦截", () => {
    expect(blocked("sudo rm -rf /tmp/x")).toContain("sudo");
    expect(blocked("rm -rf /")).not.toBeNull();
    expect(blocked("rm -rf /tmp/x")).toBeNull();
  });

  test("chmod/chown 作用于 /etc 拦截", () => {
    expect(blocked("chmod 777 /etc/passwd")).not.toBeNull();
    expect(blocked("chown -R me /etc/ssh")).not.toBeNull();
    expect(blocked("chmod +x scripts/a.sh")).toBeNull();
  });

  test("普通只读命令放行", () => {
    expect(blocked("ls -la")).toBeNull();
    expect(blocked("git status")).toBeNull();
    expect(blocked("git log --oneline -5")).toBeNull();
    expect(blocked("bun test")).toBeNull();
  });
});

describe("outsideWorkdir", () => {
  test("workdir 内放行", () => {
    expect(outsideWorkdir("/work/repo/a.ts", WORKDIR)).toBeNull();
    expect(outsideWorkdir("src/deep/b.ts", WORKDIR)).toBeNull();
    expect(outsideWorkdir("/work/repo", WORKDIR)).toBeNull();
  });

  test("workdir 外拦截", () => {
    expect(outsideWorkdir("/work/other/a.ts", WORKDIR)).not.toBeNull();
    expect(outsideWorkdir("../other/a.ts", WORKDIR)).not.toBeNull();
    expect(outsideWorkdir("/work/repo/../other", WORKDIR)).not.toBeNull();
    expect(outsideWorkdir("/etc/passwd", WORKDIR)).not.toBeNull();
    expect(outsideWorkdir("/work/repository/a.ts", WORKDIR)).not.toBeNull();
  });

  test("workdir 为空时拒绝并说明原因", () => {
    expect(outsideWorkdir("a.ts", "")).toContain("工作目录");
  });
});

describe("blockBash · 能力清单", () => {
  const policy = (patch: Partial<GuardPolicy> = {}): GuardPolicy => ({
    readDirs: [],
    writeDirs: [],
    domains: [],
    gui: false,
    blockedCommands: [],
    ...patch,
  });
  const withPolicy = (cmd: string, patch: Partial<GuardPolicy> = {}) => blockBash(cmd, WORKDIR, policy(patch));

  test("重定向写到工作副本或临时目录之外拦截", () => {
    expect(withPolicy("echo x > /etc/passwd")).toContain("写入目录");
    expect(withPolicy("echo x >> /var/log/a")).toContain("写入目录");
    expect(withPolicy("echo x 2>/work/other/e")).toContain("写入目录");
    expect(withPolicy("echo x > out.txt")).toBeNull();
    expect(withPolicy("echo x > /dev/null")).toBeNull();
    expect(withPolicy("echo x > /work/repo/out.txt")).toBeNull();
  });

  test("writeDirs 放行，其他绝对路径仍拦截", () => {
    expect(withPolicy("echo x > /var/cache/pisa/a", { writeDirs: ["/var/cache/pisa"] })).toBeNull();
    expect(withPolicy("echo x > /var/cache/other/a", { writeDirs: ["/var/cache/pisa"] })).toContain("写入目录");
  });

  test("写类命令的绝对路径参数同样校验", () => {
    expect(withPolicy("rm -rf /var/data")).toContain("写入目录");
    expect(withPolicy("rm -rf node_modules")).toBeNull();
    expect(withPolicy("touch /opt/x")).toContain("写入目录");
    expect(withPolicy("cp a.ts /opt/x")).toContain("写入目录");
    expect(withPolicy("cp /opt/src a.ts")).toBeNull();
  });

  test("就地写入与解包类命令的目标同样校验", () => {
    expect(withPolicy("sed -i s/a/b/ /etc/hosts")).toContain("写入目录");
    expect(withPolicy("sed -i.bak 's/a/b/' /etc/hosts")).toContain("写入目录");
    expect(withPolicy("sed -e s/a/b/ --in-place /etc/hosts")).toContain("写入目录");
    expect(withPolicy("dd if=/dev/zero of=/etc/x")).toContain("写入目录");
    expect(withPolicy("rsync -a src/ /etc/")).toContain("写入目录");
    expect(withPolicy("unzip x.zip -d /etc")).toContain("写入目录");
    expect(withPolicy("tar -xf x.tar -C /etc")).toContain("写入目录");
    expect(withPolicy("tar xf x.tar --directory=/etc")).toContain("写入目录");

    expect(withPolicy("sed -i s/a/b/ src/a.ts")).toBeNull();
    expect(withPolicy("sed s/a/b/ /etc/hosts")).toBeNull();
    expect(withPolicy("sed -i '/etc/passwd/d' src/a.ts")).toBeNull();
    expect(withPolicy("dd of=build/out.bin")).toBeNull();
    expect(withPolicy("rsync -a src/ build/")).toBeNull();
    expect(withPolicy("unzip x.zip -d src/")).toBeNull();
    expect(withPolicy("tar -xf x.tar -C .")).toBeNull();
  });

  test("域名默认全部拒绝，清单内与子域放行", () => {
    expect(withPolicy("curl https://evil.example/x")).toContain("访问域名");
    expect(withPolicy("curl https://api.github.com/repos", { domains: ["github.com"] })).toBeNull();
    expect(withPolicy("git clone git@github.com:o/r.git", { domains: ["github.com"] })).toBeNull();
    expect(withPolicy("curl https://evil.example/x", { domains: ["*"] })).toBeNull();
    expect(withPolicy("curl https://other.example/x", { domains: ["github.com"] })).toContain("访问域名");
  });

  test("额外禁止的命令不能通过包装或复合命令绕过", () => {
    expect(withPolicy("ssh host", { blockedCommands: ["ssh"] })).toContain("ssh");
    expect(withPolicy("env A=1 ssh host", { blockedCommands: ["ssh"] })).toContain("ssh");
    expect(withPolicy("/usr/bin/ssh host", { blockedCommands: ["ssh"] })).toContain("ssh");
    expect(withPolicy("cd sub && ssh host", { blockedCommands: ["ssh"] })).toContain("ssh");
    expect(withPolicy('bash -c "ssh host"', { blockedCommands: ["ssh"] })).toContain("ssh");
    expect(withPolicy("curl https://x.example", { blockedCommands: ["ssh"], domains: ["x.example"] })).toBeNull();
  });

  test("凭据目录按路径拒绝", () => {
    expect(withPolicy("cat ~/.ssh/id_rsa")).toContain("凭据");
    expect(withPolicy("grep -r key ~/.aws")).toContain("凭据");
    expect(withPolicy("cp ~/.netrc .")).toContain("凭据");
    expect(withPolicy("tar czf x.tgz ~/.ssh")).toContain("凭据");
    expect(withPolicy("cat $HOME/.ssh/id_rsa")).toContain("凭据");
    expect(withPolicy("cat ${HOME}/.aws/credentials")).toContain("凭据");
    expect(withPolicy("cat ~/.ssh/../.aws/credentials")).toContain("凭据");
    expect(withPolicy("grep --file=~/.netrc src/a.ts")).toContain("凭据");
    expect(withPolicy("cat ~/.docker/config.json")).toContain("凭据");
    expect(withPolicy("cat ~/.config/gh/hosts.yml")).toContain("凭据");
    expect(withPolicy("cat ~/.git-credentials")).toContain("凭据");
    expect(withPolicy("cat ~/.npmrc")).toContain("凭据");
    expect(withPolicy("cat ~/.kube/config")).toContain("凭据");
    expect(withPolicy("cat ~/.gnupg/private-keys-v1.d/a.key")).toContain("凭据");
    expect(withPolicy("cat /etc/shadow")).toContain("凭据");
    expect(withPolicy("base64 ~/.netrc")).toContain("凭据");
    expect(withPolicy('bash -c "cat ~/.ssh/id_rsa"')).toContain("凭据");
    expect(withPolicy("cd sub && cat ~/.ssh/id_rsa")).toContain("凭据");
  });

  test("readDirs 是凭据路径唯一逃生门", () => {
    const ssh = resolve(homedir(), ".ssh");
    expect(withPolicy("cat ~/.ssh/id_rsa", { readDirs: [ssh] })).toBeNull();
    expect(withPolicy("cat ~/.ssh/id_rsa", { readDirs: ["$HOME/.ssh"] })).toBeNull();
    expect(withPolicy("cat ~/.aws/credentials", { readDirs: [ssh] })).toContain("凭据");
    expect(withPolicy("cat ~/.ssh/id_rsa", { readDirs: ["/w/docs"] })).toContain("凭据");
  });

  test("非凭据路径仍放行", () => {
    expect(withPolicy("cat /etc/hosts")).toBeNull();
    expect(withPolicy("cat README.md")).toBeNull();
    expect(withPolicy("cat ./src/a.ts")).toBeNull();
    expect(withPolicy("ls ~")).toBeNull();
  });

  test("不带 policy 时保持旧行为", () => {
    expect(blockBash("echo x > /etc/passwd", WORKDIR)).toBeNull();
    expect(blockBash("curl https://evil.example", WORKDIR)).toBeNull();
  });
});

describe("blockToolCall", () => {
  const policy = (patch: Partial<GuardPolicy> = {}): GuardPolicy => ({
    readDirs: [],
    writeDirs: [],
    domains: [],
    gui: false,
    blockedCommands: [],
    ...patch,
  });
  const call = (name: string, input: Record<string, unknown>, patch: Partial<GuardPolicy> = {}) =>
    blockToolCall(name, input, { workdir: WORKDIR, policy: policy(patch) });

  test("GUI 工具默认拒绝，gui=true 放行", () => {
    expect(call("browser", { url: "https://x" })).toContain("GUI");
    expect(call("mcp__magpie_browser_browser", {})).toContain("GUI");
    expect(call("chrome_devtools_click", {})).toContain("GUI");
    expect(call("playwright_browser_click", {})).toContain("GUI");
    expect(call("browser", {}, { gui: true })).toBeNull();
    expect(call("bash", {})).toBeNull();
  });

  test("读类工具只能落在可读目录", () => {
    expect(call("read", { path: "/etc/passwd" })).toContain("工作目录");
    expect(call("read", { path: "/w/docs/a.md" }, { readDirs: ["/w/docs"] })).toBeNull();
    expect(call("read", { path: "/w/cache/a.log" }, { writeDirs: ["/w/cache"] })).toBeNull();
    expect(call("read", { path: "src/a.ts" })).toBeNull();
  });

  test("写类工具只能落在可写目录", () => {
    expect(call("write", { path: "/w/docs/a.md" }, { readDirs: ["/w/docs"] })).toContain("工作目录");
    expect(call("write", { path: "/w/cache/a.log" }, { writeDirs: ["/w/cache"] })).toBeNull();
    expect(call("write", { path: "src/a.ts" })).toBeNull();
    expect(call("edit", { file_path: "/etc/hosts" })).toContain("工作目录");
  });

  test("凭据路径同样拒绝文件工具", () => {
    const ssh = resolve(homedir(), ".ssh");
    expect(call("read", { path: "~/.ssh/id_rsa" })).toContain("凭据");
    expect(call("read", { path: "/etc/shadow" })).toContain("凭据");
    expect(call("write", { path: "~/.aws/credentials" })).toContain("凭据");
    expect(call("read", { path: "~/.ssh/id_rsa" }, { readDirs: [ssh] })).toBeNull();
    expect(call("read", { path: "~/.ssh/id_rsa" }, { readDirs: ["/w/docs"] })).toContain("凭据");
  });
});
