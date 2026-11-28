import { describe, expect, test } from "bun:test";
import { Store } from "../src/store";
import type { Task, TaskStatus } from "../src/types";

function seed(store: Store): Task {
  const task: Task = {
    id: "t_types",
    source: "seed",
    channel: "fake",
    chatId: "c1",
    requester: "u1",
    repo: "demo",
    prompt: "做点事",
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
    createdAt: 1,
    startedAt: null,
    endedAt: null,
    cancelRequested: false,
  };
  store.insertTask(task);
  return task;
}

describe("transition 的落库契约", () => {
  test("不在落库列里的字段编译不过", () => {
    const store = new Store(":memory:");
    const task = seed(store);

    // 运行时证据：绕过类型时未知键确实返回 true 却什么都没写，这正是类型要拦住的
    const loose = store.transition as unknown as (
      id: string,
      to: TaskStatus,
      patch: Record<string, unknown>,
    ) => boolean;
    expect(loose.call(store, task.id, "running", { generation: 7 })).toBe(true);
    expect(store.get(task.id)!.generation).toBe(0);

    // @ts-expect-error generation 不是落库列，写进去会被静默丢弃
    store.transition(task.id, "succeeded", { generation: 1 });
    // @ts-expect-error mode 不是落库列，任务模式建好后不可改
    store.transition(task.id, "succeeded", { mode: "review" });

    expect(store.get(task.id)!.generation).toBe(0);
    expect(store.get(task.id)!.mode).toBe("work");

    store.close();
  });

  test("落库列照常写入", () => {
    const store = new Store(":memory:");
    const task = seed(store);

    expect(store.transition(task.id, "running", { startedAt: 5, branch: "pisa/t_types" })).toBe(true);
    expect(store.transition(task.id, "succeeded", { summary: "改好了", prUrl: "https://x/pull/1", endedAt: 9 })).toBe(true);

    const after = store.get(task.id)!;
    expect(after.status).toBe("succeeded");
    expect(after.branch).toBe("pisa/t_types");
    expect(after.summary).toBe("改好了");
    expect(after.prUrl).toBe("https://x/pull/1");
    expect(after.startedAt).toBe(5);
    expect(after.endedAt).toBe(9);

    store.close();
  });
});
