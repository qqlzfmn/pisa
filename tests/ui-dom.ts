/**
 * 测试用最小 DOM：只实现弹框宿主用到的接口（子树查询、事件、焦点、contains）。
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
  focus(): void;
  appendChild(child: UiNode): UiNode;
  addEventListener(type: string, fn: (event?: unknown) => void): void;
  dispatch(type: string, event?: unknown): void;
  contains(node: UiNode | null): boolean;
  querySelector(selector: string): UiNode | null;
  querySelectorAll(selector: string): UiNode[];
  scrollIntoView(): void;
}

export interface UiDocument {
  body: UiNode;
  activeElement: UiNode | null;
  listeners: Record<string, Array<(event?: unknown) => void>>;
  createElement(tag: string): UiNode;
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
    listeners: {},
    createElement: (tag) => makeNode(doc, tag),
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
  const node: UiNode = {
    tag,
    attrs: {},
    classes: new Set(),
    children: [],
    parent: null,
    hidden: false,
    disabled: false,
    type: "",
    style: {},
    listeners: {},
    focus() {
      doc.activeElement = node;
    },
    appendChild(child) {
      child.parent = node;
      node.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      (node.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event) {
      const payload = event ?? { target: node };
      for (const fn of node.listeners[type] || []) fn(payload);
    },
    contains(candidate) {
      let cur = candidate;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent;
      }
      return false;
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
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
    scrollIntoView() {},
  };
  return node;
}
