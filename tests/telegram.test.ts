import { afterEach, describe, expect, test } from "bun:test";
import { BOT_COMMANDS } from "../src/config";
import { TelegramChannel } from "../src/channels/telegram";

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
    expect(names).toEqual(["cancel", "continue", "examples", "gc", "help", "merge", "policy", "prompts", "reconcile", "resume", "retry", "rewind", "schedules", "status", "verbose"]);
    expect(calls[0]!.body.commands.every((c) => c.description.length > 0)).toBe(true);
  });
});

describe("TelegramChannel 请求截止", () => {
  test("单次调用带 AbortSignal：网络半开时连接不会一直挂着", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as typeof fetch;

    expect(await new TelegramChannel("tok").send("1", "hi")).toEqual({ messageId: "1" });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]!.aborted).toBe(false);
  });
});

describe("TelegramChannel.send 限流", () => {
  test("429 冷却期内抛错而不是静默丢弃，冷却结束后照常发出", async () => {
    let now = 1_000_000;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 5 } }),
          { status: 429 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
    }) as unknown as typeof fetch;

    const channel = new TelegramChannel("tok", undefined, () => now);
    await expect(channel.send("1", "hi")).rejects.toThrow("Too Many Requests");
    // 冷却期内：不调接口，也不返回「已发送」的空回执
    await expect(channel.send("1", "hi")).rejects.toThrow("限流中");
    expect(calls).toBe(1);

    now += 5000;
    expect(await channel.send("1", "hi")).toEqual({ messageId: "42" });
    expect(calls).toBe(2);
  });
});
