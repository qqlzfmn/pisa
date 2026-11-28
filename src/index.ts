import { join } from "node:path";
import { BOT_COMMANDS, DEFAULT_WEB, githubRepos, loadConfig, resolveConfigPath, type WebConfig } from "./config";
import { describeCapabilities } from "./capabilities";
import { Store } from "./store";
import { BUILTIN_PROMPTS, promptsLabel } from "./prompts";
import { Router } from "./router";
import { Worker } from "./worker";
import { GitDeliverer } from "./deliver";
import { Proactive } from "./proactive";
import { GithubWatcher } from "./github-watcher";
import { Scheduler } from "./scheduler";
import { ImprovementLoop } from "./improve";
import { Retention } from "./retention";
import { CliChannel } from "./channels/cli";
import { TelegramChannel } from "./channels/telegram";
import { ReplyBus, startWebServer, type WebServer } from "./web";
import { AuditLog } from "./audit";
import { webhookHandler } from "./webhook";
import { startTriggers, type TriggersRuntime } from "./triggers";
import { InstanceLock, InstanceLockError } from "./instance-lock";
import type { ChannelAdapter } from "./types";

async function main(): Promise<void> {
  const configPath = resolveConfigPath();
  const cfg = loadConfig(configPath);
  // 同一 stateDir 只允许一个守护进程：先抢实例锁，再碰数据库与通道
  const instanceLock = new InstanceLock(cfg.stateDir);
  try {
    instanceLock.acquire();
  } catch (err) {
    if (err instanceof InstanceLockError) {
      console.error(`[pisa] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  // 正常关停与意外退出都释放；被 SIGKILL 时留下陈旧锁，由下一个实例按 pid 接管
  process.on("exit", () => instanceLock.release());
  console.log(`[pisa] 实例锁 · ${instanceLock.file} · pid ${process.pid}`);
  const prompts = cfg.prompts ?? BUILTIN_PROMPTS;
  console.log(
    `[pisa] 提示词 ${promptsLabel(prompts)} · 覆盖 ${prompts.overridden.length} 段${prompts.path ? ` · ${prompts.path}` : ""}`,
  );
  // 运行能力：默认 + 每个仓库各一行，启动时就能核对每个任务能碰什么
  for (const line of describeCapabilities(cfg)) console.log(line);
  const wantCli = process.argv.includes("--channel") && process.argv[process.argv.indexOf("--channel") + 1] === "cli";
  // `--web` 强制开启控制台；没有可用通道时回落到 CLI 通道，只当服务宿主
  const web: WebConfig = { ...(cfg.web ?? DEFAULT_WEB), enabled: cfg.web?.enabled === true || process.argv.includes("--web") };

  const store = new Store(join(cfg.stateDir, "pisa.db"));

  let channel: ChannelAdapter;
  if (wantCli) {
    channel = new CliChannel();
  } else if (cfg.channels.telegram?.enabled) {
    const token = process.env[cfg.channels.telegram.tokenEnv];
    if (!token) {
      console.error(`[pisa] 缺少环境变量 ${cfg.channels.telegram.tokenEnv}`);
      process.exit(1);
    }
    channel = new TelegramChannel(token, process.env.PISA_TELEGRAM_PROXY ?? cfg.channels.telegram.proxy);
  } else if (cfg.channels.cli || web.enabled) {
    channel = new CliChannel();
  } else {
    console.error("[pisa] 没有启用的通道");
    process.exit(1);
  }
  const activeChannel = channel;

  // Telegram 命令菜单：失败只告警，不阻断启动
  if (channel.setCommands) {
    try {
      await channel.setCommands(BOT_COMMANDS);
    } catch (err) {
      console.warn(`[pisa] 注册命令菜单失败：${(err as Error).message}`);
    }
  }

  // gh 只认 GH_TOKEN；token 仍来自环境变量，可从 tokenEnv 指定的变量名转交
  const gh = cfg.github;
  if (gh?.enabled && gh.tokenEnv) {
    const token = process.env[gh.tokenEnv];
    if (token) process.env.GH_TOKEN = token;
  }
  let router: Router;
  let webServer: WebServer | null = null;
  // 重启/停止入口要等所有部件装配完才有 shutdown：先放转发器，装配好后填入
  let restartPisa: (() => void) | null = null;
  let stopPisa: (() => void) | null = null;
  let improve: ImprovementLoop | null = null;
  if (web.enabled) {
    // 控制台的写操作共用 Router，回执由总线收集；其它 chatId 的回执转发给真实通道
    const bus = new ReplyBus(web.chatId, channel);
    router = new Router({
      cfg,
      store,
      worker: new Worker(cfg.worker, cfg.stateDir, cfg.prompts),
      deliverer: new GitDeliverer(cfg),
      channel: bus,
    });
    if (!cfg.whitelist.users.includes(web.userId)) {
      console.warn(`[pisa] web.userId=${web.userId} 不在 whitelist.users，页面派活会被拒绝`);
    }
    improve = new ImprovementLoop({ cfg, store, enqueue: (m) => router.handle(m) });
    webServer = startWebServer(
      {
        cfg,
        store,
        router,
        bus,
        configPath,
        audit: new AuditLog(cfg.stateDir),
        supervised: process.env.PISA_SUPERVISED === "1",
        restartPisa: () => restartPisa?.(),
        stopPisa: () => stopPisa?.(),
        improve,
      },
      web,
    );
  } else {
    router = new Router({
      cfg,
      store,
      worker: new Worker(cfg.worker, cfg.stateDir, cfg.prompts),
      deliverer: new GitDeliverer(cfg),
      channel,
    });
    improve = new ImprovementLoop({ cfg, store, enqueue: (m) => router.handle(m) });
  }

  const recovered = router.recoverInterrupted();
  if (recovered.requeued > 0 || recovered.paused > 0 || recovered.failed > 0 || recovered.cancelled > 0) {
    console.log(
      `[pisa] 中断任务：${recovered.requeued} 个按放回队列请求回 queued，${recovered.paused} 个可恢复（paused），${recovered.failed} 个标记 failed，${recovered.cancelled} 个按取消请求置 cancelled`,
    );
  }

  const proactive = new Proactive(cfg, (m) => router.handle(m), { store });
  const githubWatcher = new GithubWatcher({ cfg, store, enqueue: (m) => router.handle(m) });
  const scheduler = new Scheduler({ cfg, store, enqueue: (m) => router.handle(m) });
  const retention = new Retention({ cfg, store });
  router.start();
  improve?.begin();
  proactive.start();
  githubWatcher.start();
  scheduler.start();
  retention.start();

  // 定期清理已结束任务的残留分支/工作副本/PR：启动 2 分钟后一次，之后每 6 小时
  const gc = () => {
    router.gc(7, false).catch((err) => console.error(`[pisa] gc 失败：${String(err).slice(0, 200)}`));
  };
  setTimeout(gc, 120_000).unref?.();
  setInterval(gc, 6 * 3600_000).unref?.();
  if (gh?.enabled) {
    const watched = githubRepos(gh).map((r) => r.repo);
    console.log(`[pisa] GitHub 评论轮询已启用 · ${watched.join(", ") || "(无仓库)"}`);
  }

  // 事件入口：CI / 监控 / 脚本可以把任务推进来
  if (cfg.webhook?.enabled) {
    const token = process.env[cfg.webhook.tokenEnv];
    if (!token) {
      console.error(`[pisa] webhook 已启用但缺少 ${cfg.webhook.tokenEnv}`);
    } else {
      Bun.serve({
        port: cfg.webhook.port,
        hostname: "127.0.0.1",
        fetch: webhookHandler({
          token,
          chatId: cfg.webhook.chatId,
          userId: cfg.webhook.userId,
          handle: (m) => router.handle(m),
        }),
      });
      console.log(`[pisa] webhook listening on 127.0.0.1:${cfg.webhook.port}`);
    }
  }
  // 通用触发适配层：GitHub Actions、飞书、企业微信、文件监听，全部归一成同一条消息流
  let triggers: TriggersRuntime | null = null;
  try {
    triggers = startTriggers({ cfg, handle: (m) => router.handle(m) });
    if (triggers) {
      const names = [
        cfg.triggers?.githubActions?.enabled ? "github-actions" : "",
        cfg.triggers?.feishu?.enabled ? "feishu" : "",
        cfg.triggers?.wecom?.enabled ? "wecom" : "",
        cfg.triggers?.fileWatch?.enabled ? "file-watch" : "",
      ].filter(Boolean);
      console.log(`[pisa] 触发适配层 · ${names.join(",")}`);
    }
  } catch (err) {
    console.error(`[pisa] 触发适配层启动失败：${(err as Error).message}`);
  }
  console.log(`[pisa] ready · channel=${activeChannel.name} · repos=${cfg.repos.map((r) => r.alias).join(",")} · concurrency=${cfg.worker.concurrency}`);

  // 通道放在最后启动：CLI 通道会一直等 stdin 结束，放前面会堵住调度、HTTP 入口与 ready 日志
  await channel.start((m) => {
    proactive.observe(m);
    return router.handle(m);
  });

  // 关停：先停调度（最多等 3 秒让执行中的任务收尾），再停通道与数据库，
  // 最后用退出码 75 退出，由 supervisor 重启；遗留的 running 任务下次启动转 paused。
  let shuttingDown = false;
  const shutdown = async (exitCode = 75) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (webServer) await webServer.stop();
    await router.stop(3000);
    improve?.halt();
    proactive.stop();
    triggers?.stop();
    githubWatcher.stop();
    scheduler.stop();
    retention.stop();
    await activeChannel.stop();
    store.close();
    process.exit(exitCode);
  };
  restartPisa = () => void shutdown(75);
  stopPisa = () => void shutdown(0);
  process.on("SIGINT", () => void shutdown(75));
  process.on("SIGTERM", () => void shutdown(75));
}

void main();
