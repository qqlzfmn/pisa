/**
 * 测试用最小 DOM：只实现控制台页面用到的接口（按需建的静态骨架、子树查询、事件、焦点、文本）。
 * 不引入新依赖，页面脚本的 smoke 测试直接在它上面跑。
 * 不解析 HTML：`getElementById` 按需建节点并挂到 body；`innerHTML` 登记写入并按标签建节点，
 * 好让「页面把内容当 HTML 插进来」的写法在测试里暴露成真实的 img/script 节点。
 */
export interface UiDocument {
  body: UiNode;
  activeElement: UiNode | null;
  hidden: boolean;
  listeners: Record<string, Array<(event?: unknown) => void>>;
  /** 页面脚本写过的 innerHTML；页面断言应为空 */
  htmlWrites: Array<{ tag: string; html: string }>;
  createElement(tag: string): UiNode;
  getElementById(id: string): UiNode | null;
  querySelector(selector: string): UiNode | null;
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

export class UiNode {
  readonly doc: UiDocument;
  readonly tag: string;
  attrs: Record<string, string> = {};
  classes = new Set<string>();
  children: UiNode[] = [];
  parent: UiNode | null = null;
  hidden = false;
  disabled = false;
  checked = false;
  draggable = false;
  colSpan = 1;
  type = "";
  value = "";
  title = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners: Record<string, Array<(event?: unknown) => void>> = {};
  private text = "";

  constructor(doc: UiDocument, tag: string) {
    this.doc = doc;
    this.tag = tag;
  }

  get className(): string {
    return [...this.classes].join(" ");
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.text = value;
    for (const child of this.children) child.parent = null;
    this.children = [];
  }

  get innerHTML(): string {
    return "";
  }

  set innerHTML(value: string) {
    this.doc.htmlWrites.push({ tag: this.tag, html: value });
    this.text = "";
    for (const child of this.children) child.parent = null;
    this.children = [];
    const tagPattern = /<([a-zA-Z][\w-]*)/g;
    for (let match = tagPattern.exec(value); match; match = tagPattern.exec(value)) {
      this.appendChild(new UiNode(this.doc, match[1]!.toLowerCase()));
    }
  }

  get options(): UiNode[] {
    return this.children.filter((child) => child.tag === "option");
  }

  focus(): void {
    this.doc.activeElement = this;
  }

  appendChild(child: UiNode): UiNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove(index?: number): void {
    if (index === undefined) {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
      }
      return;
    }
    const [child] = this.children.splice(index, 1);
    if (child) child.parent = null;
  }

  addEventListener(type: string, fn: (event?: unknown) => void): void {
    (this.listeners[type] ||= []).push(fn);
  }

  dispatch(type: string, event?: unknown): void {
    const payload = event ?? { target: this };
    for (const fn of this.listeners[type] || []) fn(payload);
  }

  contains(candidate: UiNode | null): boolean {
    let cur = candidate;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }

  querySelector(selector: string): UiNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): UiNode[] {
    const found: UiNode[] = [];
    const walk = (parent: UiNode): void => {
      for (const child of parent.children) {
        if (matches(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  scrollIntoView(): void {}
}

export function createUiDocument(): UiDocument {
  const byId = new Map<string, UiNode>();
  const doc: UiDocument = {
    body: undefined as unknown as UiNode,
    activeElement: null,
    hidden: false,
    listeners: {},
    htmlWrites: [],
    createElement: (tag) => new UiNode(doc, tag),
    getElementById(id) {
      const known = byId.get(id);
      if (known) return known;
      const node = new UiNode(doc, "div");
      node.attrs.id = id;
      byId.set(id, node);
      doc.body.appendChild(node);
      return node;
    },
    querySelector: (selector) => doc.body.querySelector(selector),
    addEventListener(type, fn) {
      (doc.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event) {
      for (const fn of doc.listeners[type] || []) fn(event);
    },
  };
  doc.body = new UiNode(doc, "body");
  return doc;
}
