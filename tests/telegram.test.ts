import { afterEach, describe, expect, test } from "bun:test";
import { BOT_COMMANDS } from "../src/config";
import { TelegramChannel } from "../src/channels/telegram";
import { isRetryableSendError } from "../src/types";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("TelegramChannel.setCommands", () => {
  test("调用 setMyCommands 注册菜单命令", async () => {
    const calls: Array<{ url: string; body: { commands: Array<{ command: string; description: string }> } }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as typeof fetch;

    await new TelegramChannel("tok").setCommands(BOT_COMMANDS);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bottok/setMyCommands");
    const names = calls[0]!.body.commands.map((c) => c.command).sort();
    expect(names).toEqual(["cancel", "continue", "examples", "gc", "help", "merge", "policy", "prompts", "reconcile", "resume", "rewind", "schedules", "status", "verbose"]);
    expect(calls[0]!.body.commands.every((c) => c.description.length > 0)).toBe(true);
  });
});

describe("TelegramChannel.send 限流", () => {
  test("冷却期内抛可重试错误，不再静默丢弃", async () => {
    let calls = 0;
    globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => {
      calls += 1;
      return new Response(
        JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 30 } }),
        { status: 429 },
      );
    }) as typeof fetch;

    const tg = new TelegramChannel("tok");
    await expect(tg.send("1", "第一条")).rejects.toThrow("Too Many Requests");

    // 冷却期内不再请求 Telegram，而是把剩余时间交给调用方重试
    let caught: unknown;
    try {
      await tg.send("1", "接单回执");
    } catch (err) {
      caught = err;
    }
    if (!isRetryableSendError(caught)) throw new Error("冷却期内应抛出可重试错误");
    expect(caught.retryAfterMs).toBeGreaterThan(0);
    expect(calls).toBe(1);
  });
});
