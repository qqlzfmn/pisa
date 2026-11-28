import { afterEach, describe, expect, test } from "bun:test";
import { BOT_COMMANDS } from "../src/config";
import { TelegramChannel } from "../src/channels/telegram";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("TelegramChannel.send", () => {
  test("429 后冷却期内发送抛错，冷却结束恢复", async () => {
    let calls = 0;
    globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ ok: false, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } }),
          { status: 429 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 });
    }) as typeof fetch;

    const channel = new TelegramChannel("tok");
    await expect(channel.send("1", "第一条")).rejects.toThrow("Too Many Requests");
    // 冷却期内既不发请求，也不能冒充送达：调用方要靠这个错误去重试
    await expect(channel.send("1", "第二条")).rejects.toThrow("冷却");
    expect(calls).toBe(1);

    await Bun.sleep(1100);
    expect(await channel.send("1", "第三条")).toEqual({ messageId: "7" });
    expect(calls).toBe(2);
  });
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
