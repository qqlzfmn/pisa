import { describe, expect, test } from "bun:test";
import { canLaunch, formatSlots, HUMAN_RESERVE, queueReason, slotState } from "../src/slots";

describe("slots", () => {
  test("槽位显式计数：普通上限 + 人类保留", () => {
    const slots = slotState(2, [{ priority: "normal" }, { priority: "normal" }]);
    expect(slots).toEqual({
      concurrency: 2,
      humanReserve: HUMAN_RESERVE,
      capacity: 2 + HUMAN_RESERVE,
      normalUsed: 2,
      humanUsed: 0,
      used: 2,
      free: HUMAN_RESERVE,
    });
    expect(formatSlots(slots)).toBe(`槽位：已用 2/${2 + HUMAN_RESERVE}（普通 2/2 · 人工 0/${HUMAN_RESERVE}）`);
  });

  test("普通槽位满了以后新任务不能进，人类追问可以进", () => {
    const full = slotState(1, [{ priority: "normal" }]);
    expect(canLaunch(full, "normal")).toBe(false);
    expect(canLaunch(full, "human")).toBe(true);
    expect(queueReason(full, "normal")).toContain("等待普通槽位");
    expect(queueReason(full, "human")).toBe("排队中");
  });

  test("保留槽位被人类占用时，新任务仍不能占用", () => {
    const slots = slotState(1, [{ priority: "human" }]);
    expect(slots.normalUsed).toBe(0);
    expect(slots.humanUsed).toBe(1);
    expect(canLaunch(slots, "normal")).toBe(false);
  });

  test("全部槽位用满后人类追问也排队", () => {
    const slots = slotState(1, [{ priority: "normal" }, { priority: "human" }]);
    expect(slots.free).toBe(0);
    expect(canLaunch(slots, "human")).toBe(false);
    expect(queueReason(slots, "human")).toBe(`等待槽位（2/${1 + HUMAN_RESERVE} 已用）`);
  });
});
