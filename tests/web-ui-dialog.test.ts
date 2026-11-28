import { describe, expect, test } from "bun:test";
import { DIALOG_SCRIPT } from "../src/web-ui-dialog";
import { WEB_UI } from "../src/web-ui";
import { createUiDocument, type UiDocument, type UiNode } from "./ui-dom";

interface DialogHost {
  open(backdrop: UiNode, onClose?: () => void): void;
  close(backdrop: UiNode): void;
  closeTop(): void;
  attach(backdrop: UiNode): void;
  isOpen(backdrop: UiNode): boolean;
  depth(): number;
}

const createDialogs = new Function(`${DIALOG_SCRIPT}\nreturn createDialogs;`)() as (
  doc: UiDocument,
) => DialogHost;

interface Fixture {
  backdrop: UiNode;
  close: UiNode;
  input: UiNode;
  submit: UiNode;
  trigger: UiNode;
}

function fixture(doc: UiDocument, id: string): Fixture {
  const trigger = doc.createElement("button");
  doc.body.appendChild(trigger);
  const backdrop = doc.createElement("div");
  backdrop.attrs.id = id;
  backdrop.classes.add("modal-backdrop");
  backdrop.hidden = true;
  doc.body.appendChild(backdrop);
  const panel = doc.createElement("div");
  panel.classes.add("modal");
  backdrop.appendChild(panel);
  const header = doc.createElement("div");
  panel.appendChild(header);
  const close = doc.createElement("button");
  close.attrs["data-close"] = "";
  header.appendChild(close);
  const input = doc.createElement("input");
  panel.appendChild(input);
  const submit = doc.createElement("button");
  panel.appendChild(submit);
  return { backdrop, close, input, submit, trigger };
}

describe("控制台弹框", () => {
  test("打开后聚焦第一个可交互元素、锁定滚动，X 关闭并还原焦点", () => {
    const doc = createUiDocument();
    const dialogs = createDialogs(doc);
    const { backdrop, close, trigger } = fixture(doc, "modal-a");
    dialogs.attach(backdrop);
    trigger.focus();

    dialogs.open(backdrop);
    expect(backdrop.hidden).toBe(false);
    expect(doc.body.style.overflow).toBe("hidden");
    expect(doc.activeElement).toBe(close);

    close.dispatch("click", { target: close });
    expect(backdrop.hidden).toBe(true);
    expect(doc.body.style.overflow).toBe("");
    expect(doc.activeElement).toBe(trigger);
  });

  test("点遮罩关闭，点弹框内部不关闭", () => {
    const doc = createUiDocument();
    const dialogs = createDialogs(doc);
    const { backdrop, submit } = fixture(doc, "modal-a");
    dialogs.attach(backdrop);

    dialogs.open(backdrop);
    backdrop.dispatch("mousedown", { target: submit });
    backdrop.dispatch("mouseup", { target: submit });
    expect(backdrop.hidden).toBe(false);

    backdrop.dispatch("mousedown", { target: backdrop });
    backdrop.dispatch("mouseup", { target: backdrop });
    expect(backdrop.hidden).toBe(true);
  });

  test("Esc 关闭最上层弹框，多个弹框叠开只关一个并恢复滚动锁", () => {
    const doc = createUiDocument();
    const dialogs = createDialogs(doc);
    const first = fixture(doc, "modal-a");
    const second = fixture(doc, "modal-b");
    dialogs.attach(first.backdrop);
    dialogs.attach(second.backdrop);

    dialogs.open(first.backdrop);
    dialogs.open(second.backdrop);
    expect(dialogs.depth()).toBe(2);
    expect(doc.activeElement).toBe(second.close);

    doc.dispatch("keydown", { key: "Escape" });
    expect(second.backdrop.hidden).toBe(true);
    expect(first.backdrop.hidden).toBe(false);
    expect(doc.activeElement).toBe(first.close);
    expect(doc.body.style.overflow).toBe("hidden");

    doc.dispatch("keydown", { key: "Escape" });
    expect(first.backdrop.hidden).toBe(true);
    expect(doc.body.style.overflow).toBe("");
    expect(dialogs.depth()).toBe(0);
  });

  test("Tab 在弹框内循环，关闭钩子每次关闭只执行一次", () => {
    const doc = createUiDocument();
    const dialogs = createDialogs(doc);
    const { backdrop, close, submit } = fixture(doc, "modal-a");
    dialogs.attach(backdrop);
    let closed = 0;

    dialogs.open(backdrop, () => { closed += 1; });
    submit.focus();
    doc.dispatch("keydown", { key: "Tab" });
    expect(doc.activeElement).toBe(close);
    doc.dispatch("keydown", { key: "Tab", shiftKey: true });
    expect(doc.activeElement).toBe(submit);

    doc.dispatch("keydown", { key: "Escape" });
    expect(closed).toBe(1);
  });

  test("页面把入口按钮接到弹框，主视图只放派活、改进与任务列表", () => {
    expect(() => new Function(DIALOG_SCRIPT)).not.toThrow();
    const script = WEB_UI.slice(WEB_UI.indexOf("<script>") + 8, WEB_UI.lastIndexOf("</script>"));
    for (const wire of [
      "openModal('settings')",
      "openModal('trend')",
      "openModal('history')",
      "openModal('audit')",
      "openModal('config')",
      "openModal('task'",
    ]) {
      expect(script).toContain(wire);
    }
    const main = WEB_UI.slice(WEB_UI.indexOf("<main>"), WEB_UI.indexOf("</main>"));
    for (const id of ["prompt", "send", "improve-status", "improve-start"]) {
      expect(main).toContain(`id="${id}"`);
    }
    for (const moved of ["配置中心", "rows-audit", "rows-history", "rows-repos", "service-start", "charts"]) {
      expect(main).not.toContain(moved);
    }
    expect(WEB_UI.match(/class="modal-backdrop"/g)?.length).toBe(6);
    expect(WEB_UI).toContain("@media (max-width: 720px)");
    expect(WEB_UI).toContain("body.style.overflow = 'hidden'");
  });
});
