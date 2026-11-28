import { describe, expect, test } from "bun:test";
import { MODAL_FACTORY } from "../src/web-ui-modal";
import { StubDocument, StubElement, StubWindow } from "./dom-stub";

interface ModalOptions {
  title?: string;
  render?: (body: StubElement) => void;
  onClose?: () => void;
}

interface ModalController {
  open(options?: ModalOptions): void;
  close(): void;
  isOpen(): boolean;
}

type CreateModal = (
  doc: StubDocument,
  win: StubWindow,
  parts: { dialog: StubElement; title: StubElement; body: StubElement; close: StubElement; dynamic?: boolean },
) => ModalController;

const createModal = new Function(`${MODAL_FACTORY}\nreturn createModal;`)() as CreateModal;

function setup(dynamic = true) {
  const doc = new StubDocument();
  const win = new StubWindow();
  const dialog = doc.createElement("dialog");
  const title = doc.createElement("h2");
  const body = doc.createElement("div");
  const close = doc.createElement("button");
  const modal = createModal(doc, win, { dialog, title, body, close, dynamic });
  const trigger = doc.createElement("button");
  return { doc, win, dialog, title, body, close, modal, trigger };
}

describe("弹框控制器", () => {
  test("打开：显示标题与内容、锁定滚动、焦点进入弹框", () => {
    const { doc, dialog, title, body, modal, trigger } = setup();
    trigger.focus();
    const first = doc.createElement("button");
    body.queryAll = [first];

    modal.open({ title: "任务 t1", render: (box) => box.appendChild(doc.createElement("p")) });

    expect(dialog.open).toBe(true);
    expect(title.textContent).toBe("任务 t1");
    expect(body.children).toHaveLength(1);
    expect(doc.body.classList.contains("modal-open")).toBe(true);
    expect(doc.activeElement).toBe(first);
  });

  test("X 按钮关闭并恢复焦点", () => {
    const { doc, dialog, close, modal, trigger } = setup();
    trigger.focus();
    modal.open({ title: "t1" });

    close.dispatch("click");

    expect(dialog.open).toBe(false);
    expect(doc.body.classList.contains("modal-open")).toBe(false);
    expect(doc.activeElement).toBe(trigger);
  });

  test("点击遮罩关闭，点击内容不关闭", () => {
    const { doc, dialog, body, modal, trigger } = setup();
    trigger.focus();
    modal.open({ title: "t1" });

    dialog.dispatch("click", { target: body });
    expect(dialog.open).toBe(true);

    dialog.dispatch("click");
    expect(dialog.open).toBe(false);
    expect(doc.activeElement).toBe(trigger);
  });

  test("Esc 关闭（window keydown 与 dialog cancel 两条路径）", () => {
    const first = setup();
    first.modal.open({ title: "t1" });
    first.win.pressKey("Escape");
    expect(first.dialog.open).toBe(false);

    const second = setup();
    second.modal.open({ title: "t2" });
    second.dialog.dispatch("cancel");
    expect(second.dialog.open).toBe(false);
  });

  test("关闭时回调被调用，且只调用一次", () => {
    const { close, modal } = setup();
    let calls = 0;
    modal.open({ title: "t1", onClose: () => calls++ });
    close.dispatch("click");
    close.dispatch("click");
    expect(calls).toBe(1);
  });

  test("Tab 在弹框内循环，Shift+Tab 回到末尾", () => {
    const { doc, body, modal, win } = setup();
    const first = doc.createElement("button");
    const last = doc.createElement("button");
    body.queryAll = [first, last];
    modal.open({ title: "t1" });

    last.focus();
    win.pressKey("Tab");
    expect(doc.activeElement).toBe(first);

    win.pressKey("Tab", true);
    expect(doc.activeElement).toBe(last);
  });

  test("静态弹框不清空既有内容", () => {
    const { doc, body, modal } = setup(false);
    const form = doc.createElement("form");
    body.appendChild(form);

    modal.open({ title: "配置" });

    expect(body.children).toEqual([form]);
  });
});
