import { describe, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store";
import { EffectQueue, EffectTerminalError, effectBackoff } from "../src/effects";

/** 推送类 payload 的最小样例 */
function pushPayload(taskId = "t1") {
  return { taskId, repoPath: "/repo", branch: `pisa/${taskId}` };
}

describe("effectBackoff", () => {
  test("2s 起逐次翻倍，60s 封顶", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(effectBackoff)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });
});

describe("EffectQueue", () => {
  test("同一 (kind, key) 只执行一次，第二次拿到首次结果", async () => {
    const store = new Store(":memory:");
    const queue = new EffectQueue(store, { now: () => 1000 });
    let runs = 0;
    queue.register("push", async () => {
      runs += 1;
      return null;
    });

    await queue.exec("push", "k", "t1", pushPayload());
    const again = await queue.exec("push", "k", "t1", pushPayload());

    expect(runs).toBe(1);
    expect(again).toBeNull();
    expect(store.effectRow("push", "k")?.status).toBe("done");
    store.close();
  });

  test("同一行执行中再遇到不跑第二遍", async () => {
    const store = new Store(":memory:");
    const queue = new EffectQueue(store, { now: () => 1_000 });
    let runs = 0;
    const gate = Promise.withResolvers<void>();
    queue.register("push", async () => {
      runs += 1;
      await gate.promise;
      return null;
    });
    store.enqueueEffect({ kind: "push", key: "k", taskId: "t1", payload: JSON.stringify(pushPayload()), at: 0 });

    const first = queue.exec("push", "k", "t1", pushPayload());
    // 执行中：后台 flush 跳过这一行，等不到第二个动作
    expect(await queue.flush()).toEqual({ done: 0, failed: 0 });
    gate.resolve();
    await first;

    expect(runs).toBe(1);
    expect(store.effectRow("push", "k")?.status).toBe("done");
    store.close();
  });

  test("失败后留在库里，2s 退避，到期才重试", async () => {
    const store = new Store(":memory:");
    let clock = 1_000;
    const queue = new EffectQueue(store, { now: () => clock, onError: () => {} });
    let fail = true;
    let runs = 0;
    queue.register("push", async () => {
      runs += 1;
      if (fail) throw new Error("网络断开");
      return null;
    });

    await expect(queue.exec("push", "k", "t1", pushPayload())).rejects.toThrow("网络断开");
    const row = store.effectRow("push", "k")!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.nextAt).toBe(clock + 2000);
    expect(row.lastError).toBe("网络断开");

    // 未到期不执行
    expect(await queue.flush()).toEqual({ done: 0, failed: 0 });
    expect(runs).toBe(1);

    fail = false;
    clock += 2000;
    expect(await queue.flush()).toEqual({ done: 1, failed: 0 });
    expect(runs).toBe(2);
    expect(store.effectRow("push", "k")?.status).toBe("done");
    store.close();
  });

  test("连续失败 10 次后终止，不再重试", async () => {
    const store = new Store(":memory:");
    let clock = 1_000;
    const queue = new EffectQueue(store, { now: () => clock, onError: () => {} });
    let runs = 0;
    queue.register("push", async () => {
      runs += 1;
      throw new Error("一直失败");
    });

    await expect(queue.exec("push", "k", "t1", pushPayload())).rejects.toThrow("一直失败");
    for (let i = 0; i < 20; i += 1) {
      clock += 60_000;
      await queue.flush();
    }

    const row = store.effectRow("push", "k")!;
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(10);
    expect(runs).toBe(10);
    await expect(queue.exec("push", "k", "t1", pushPayload())).rejects.toThrow("已终止");
    store.close();
  });

  test("重启后新队列继续执行未完成的行", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-effects-"));
    const dbPath = join(dir, "pisa.db");
    let clock = 1_000;
    try {
      const before = new Store(dbPath);
      const first = new EffectQueue(before, { now: () => clock, onError: () => {} });
      first.register("push", async () => {
        throw new Error("进程被杀前最后一次尝试");
      });
      await expect(first.exec("push", "k", "t1", pushPayload())).rejects.toThrow();
      before.close();

      const after = new Store(dbPath);
      let runs = 0;
      const second = new EffectQueue(after, { now: () => clock });
      second.register("push", async () => {
        runs += 1;
        return null;
      });
      clock += 2000;
      expect(await second.flush()).toEqual({ done: 1, failed: 0 });
      expect(runs).toBe(1);
      expect(after.effectRow("push", "k")?.status).toBe("done");
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("处理器永挂：flush 在截止时间内收口，行记一次失败等退避", async () => {
    const store = new Store(":memory:");
    let clock = 1_000;
    const queue = new EffectQueue(store, { now: () => clock, onError: () => {}, handlerTimeoutMs: 50 });
    queue.register("notify", () => Promise.withResolvers<{ messageId: string | null }>().promise);
    store.enqueueEffect({
      kind: "notify",
      key: "k",
      taskId: "t1",
      payload: JSON.stringify({ taskId: "t1", chatId: "c", text: "x" }),
      at: 0,
    });

    const t0 = Date.now();
    expect(await queue.flush()).toEqual({ done: 0, failed: 1 });
    expect(Date.now() - t0).toBeLessThan(100);

    const row = store.effectRow("notify", "k")!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.nextAt).toBe(clock + effectBackoff(1));
    expect(row.lastError).toContain("没有返回");
    store.close();
  });

  test("挂住的行不拖死队列：同批其它行照常执行，退避到期后仍会重试", async () => {
    const store = new Store(":memory:");
    let clock = 1_000;
    const queue = new EffectQueue(store, { now: () => clock, onError: () => {}, handlerTimeoutMs: 50 });
    const hang = Promise.withResolvers<{ messageId: string | null }>();
    queue.register("notify", (p) => (p.taskId === "hang" ? hang.promise : Promise.resolve({ messageId: "m1" })));
    for (const id of ["hang", "ok"]) {
      store.enqueueEffect({
        kind: "notify",
        key: id,
        taskId: id,
        payload: JSON.stringify({ taskId: id, chatId: "c", text: id }),
        at: 0,
      });
    }

    expect(await queue.flush()).toEqual({ done: 1, failed: 1 });
    expect(store.effectRow("notify", "ok")?.status).toBe("done");
    expect(store.effectRow("notify", "hang")?.attempts).toBe(1);

    // flush 锁已经放开：退避到期的那一行还能再跑一轮
    clock += effectBackoff(1);
    expect(await queue.flush()).toEqual({ done: 0, failed: 1 });
    expect(store.effectRow("notify", "hang")?.attempts).toBe(2);
    store.close();
  });

  test("cancelTask 丢弃未完成的行，已完成的行保留", async () => {
    const store = new Store(":memory:");
    const queue = new EffectQueue(store, { now: () => 1_000 });
    store.enqueueEffect({ kind: "push", key: "a", taskId: "t1", payload: "{}", at: 0 });
    store.enqueueEffect({ kind: "push", key: "b", taskId: "t1", payload: "{}", at: 0 });
    store.completeEffect("push", "b", null, 0);
    store.enqueueEffect({ kind: "push", key: "c", taskId: "t2", payload: "{}", at: 0 });

    expect(queue.cancelTask("t1")).toBe(1);
    expect(store.effectRow("push", "a")).toBeNull();
    expect(store.effectRow("push", "b")?.status).toBe("done");
    expect(store.effectRow("push", "c")?.status).toBe("pending");
    store.close();
  });

  test("start 立即重放未完成的行，stop 后定时器不再触发", async () => {
    vi.useFakeTimers();
    try {
      const store = new Store(":memory:");
      const queue = new EffectQueue(store, { now: () => 1_000 });
      let runs = 0;
      const { promise, resolve } = Promise.withResolvers<void>();
      queue.register("push", async () => {
        runs += 1;
        resolve();
        return null;
      });
      store.enqueueEffect({ kind: "push", key: "k", taskId: "t1", payload: JSON.stringify(pushPayload()), at: 0 });

      queue.start(10);
      await promise;
      // 处理器返回后 flush 还要落库：排空微任务再断言（有上限，坏掉时按断言失败而不是卡死）
      for (let i = 0; i < 10 && store.effectRow("push", "k")?.status === "pending"; i += 1) await Promise.resolve();
      queue.stop();
      expect(store.effectRow("push", "k")?.status).toBe("done");

      store.enqueueEffect({ kind: "push", key: "k2", taskId: "t1", payload: JSON.stringify(pushPayload()), at: 0 });
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      expect(runs).toBe(1);
      expect(store.effectRow("push", "k2")?.status).toBe("pending");
      store.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("终止与重试", () => {
  test("重试耗尽触发一次 onTerminal，revive 后重新入队", async () => {
    const store = new Store(":memory:");
    let clock = 1_000;
    const queue = new EffectQueue(store, { now: () => clock, onError: () => {} });
    const terminal: string[] = [];
    queue.onTerminal((row) => terminal.push(row.kind));
    let runs = 0;
    let fail = true;
    queue.register("push", async () => {
      runs += 1;
      if (fail) throw new Error("一直失败");
      return null;
    });

    await expect(queue.exec("push", "k", "t1", pushPayload())).rejects.toThrow("一直失败");
    for (let i = 0; i < 20; i += 1) {
      clock += 60_000;
      await queue.flush();
    }

    const row = store.effectRow("push", "k")!;
    expect(row.status).toBe("failed");
    expect(runs).toBe(10);
    // 终止只通知一次，后续 flush 不再选中该行
    expect(terminal).toEqual(["push"]);
    expect(store.dueEffects(clock, ["push"])).toEqual([]);
    await expect(queue.exec("push", "k", "t1", pushPayload())).rejects.toBeInstanceOf(EffectTerminalError);

    expect(store.reviveEffects("t1", clock)).toBe(1);
    expect(store.effectRow("push", "k")).toMatchObject({ status: "pending", attempts: 0 });
    fail = false;
    expect(await queue.flush()).toEqual({ done: 1, failed: 0 });
    expect(runs).toBe(11);
    expect(store.effectRow("push", "k")?.status).toBe("done");
    store.close();
  });
});

describe("生命周期回执与交付动作的生命周期不同", () => {
  test("任务终止丢弃未完成的交付动作，但保留回执；回执不计入未完成交付", () => {
    const store = new Store(":memory:");
    store.enqueueEffect({ kind: "notify", key: "t1:done", taskId: "t1", payload: "{}", at: 0 });
    store.enqueueEffect({ kind: "push", key: "t1:pisa/t1", taskId: "t1", payload: "{}", at: 0 });

    expect(store.unfinishedEffects("t1")).toBe(1);
    expect(store.dropPendingEffects("t1")).toBe(1);
    expect(store.effectRow("notify", "t1:done")?.status).toBe("pending");
    expect(store.effectRow("push", "t1:pisa/t1")).toBeNull();
    store.close();
  });
});
