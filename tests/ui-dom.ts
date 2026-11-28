/**
 * 测试用最小 DOM：实现弹框宿主与主页脚本用到的接口（子树查询、事件、焦点、文本、下拉选项）。
 * 不引入新依赖，页面脚本的 smoke 测试直接在它上面跑。
 */
export interface UiNode {
  tag: string;
  attrs: Record<string, string>;
  classes: Set<string>;
  children: UiNode[];
  parent: UiNode | null;
  hidden: boolean;
  disabled: boolean;
  type: string;
  style: Record<string, string>;
  listeners: Record<string, Array<(event?: unknown) => void>>;
  textContent: string;
  className: string;
  value: string;
  placeholder: string;
  title: string;
  draggable: boolean;
  colSpan: number;
  dataset: Record<string, string>;
  readonly options: UiNode[];
  focus(): void;
  appendChild(child: UiNode): UiNode;
  addEventListener(type: string, fn: (event?: unknown) => void): void;
  dispatch(type: string, event?: unknown): void;
  contains(node: UiNode | null): boolean;
  closest(selector: string): UiNode | null;
  querySelector(selector: string): UiNode | null;
  querySelectorAll(selector: string): UiNode[];
  remove(index?: number): void;
  scrollIntoView(): void;
}

export interface UiDocument {
  body: UiNode;
  activeElement: UiNode | null;
  hidden: boolean;
  listeners: Record<string, Array<(event?: unknown) => void>>;
  createElement(tag: string): UiNode;
  getElementById(id: string): UiNode | null;
  addEventListener(type: string, fn: (event?: unknown) => void): void;
  dispatch(type: string, event?: unknown): void;
}

function matches(node: UiNode, selector: string): boolean {
  return selector.split(",").some((raw) => {
    const part = raw.trim();
    if (!part) return false;
    if (part.startsWith(".")) return node.classes.has(part.slice(1));
    if (part.startsWith("[")) {
      const name = part.slice(1, part.endsWith("]") ? -1 : undefined).split("=")[0]!.trim();
      return Object.prototype.hasOwnProperty.call(node.attrs, name);
    }
    return node.tag === part;
  });
}

export function createUiDocument(): UiDocument {
  const doc: UiDocument = {
    body: undefined as unknown as UiNode,
    activeElement: null,
    hidden: false,
    listeners: {},
    createElement: (tag) => makeNode(doc, tag),
    getElementById(id) {
      const walk = (node: UiNode): UiNode | null => {
        if (node.attrs.id === id) return node;
        for (const child of node.children) {
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      return walk(doc.body);
    },
    addEventListener(type, fn) {
      (doc.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event) {
      for (const fn of doc.listeners[type] || []) fn(event);
    },
  };
  doc.body = makeNode(doc, "body");
  return doc;
}

function makeNode(doc: UiDocument, tag: string): UiNode {
  let text = "";
  const node = {
    tag,
    attrs: {},
    classes: new Set<string>(),
    children: [] as UiNode[],
    parent: null as UiNode | null,
    hidden: false,
    disabled: false,
    type: "",
    style: {},
    listeners: {},
    value: "",
    placeholder: "",
    title: "",
    draggable: false,
    colSpan: 0,
    dataset: {},
    focus() {
      doc.activeElement = node;
    },
    appendChild(child: UiNode) {
      child.parent = node;
      node.children.push(child);
      return child;
    },
    addEventListener(type: string, fn: (event?: unknown) => void) {
      (node.listeners[type] ||= []).push(fn);
    },
    dispatch(type: string, event?: unknown) {
      const payload = event ?? { target: node };
      for (const fn of node.listeners[type] || []) fn(payload);
    },
    contains(candidate: UiNode | null) {
      let cur = candidate;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent;
      }
      return false;
    },
    closest(selector: string) {
      let cur: UiNode | null = node;
      while (cur) {
        if (matches(cur, selector)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    querySelector(selector: string) {
      return node.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const found: UiNode[] = [];
      const walk = (parent: UiNode): void => {
        for (const child of parent.children) {
          if (matches(child, selector)) found.push(child);
          walk(child);
        }
      };
      walk(node);
      return found;
    },
    remove(index?: number) {
      // DOM 的 select.remove(n) 按序号删选项；无参 remove() 从父节点摘除自身。
      const target = typeof index === "number"
        ? node.children.filter((child) => child.tag === "option")[index] ?? null
        : node;
      if (!target || !target.parent) return;
      const at = target.parent.children.indexOf(target);
      if (at !== -1) target.parent.children.splice(at, 1);
      target.parent = null;
    },
    scrollIntoView() {},
  } as unknown as UiNode;
  Object.defineProperty(node, "textContent", {
    enumerable: true,
    get() {
      return text + node.children.map((child) => child.textContent).join("");
    },
    set(next: string | null | undefined) {
      text = next === null || next === undefined ? "" : String(next);
      node.children.length = 0;
    },
  });
  Object.defineProperty(node, "className", {
    enumerable: true,
    get() {
      return [...node.classes].join(" ");
    },
    set(next: string | null | undefined) {
      node.classes = new Set(String(next ?? "").split(/\s+/).filter(Boolean));
    },
  });
  Object.defineProperty(node, "options", {
    enumerable: true,
    get() {
      return node.children.filter((child) => child.tag === "option");
    },
  });
  return node;
}
