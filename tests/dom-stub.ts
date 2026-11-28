/**
 * 弹框控制器测试用最小 DOM：只实现 createModal 用到的 API。
 * 不引入 jsdom/happy-dom，避免为几行交互加运行时依赖。
 */

export interface StubEvent {
  type: string;
  target: StubElement | null;
  key?: string;
  shiftKey?: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

type Listener = (event: StubEvent) => void;

export class StubClassList {
  private readonly names = new Set<string>();
  add(...names: string[]): void {
    names.forEach((name) => this.names.add(name));
  }
  remove(...names: string[]): void {
    names.forEach((name) => this.names.delete(name));
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
}

export class StubElement {
  readonly children: StubElement[] = [];
  textContent = "";
  className = "";
  hidden = false;
  disabled = false;
  open = false;
  style: Record<string, string> = {};
  readonly classList = new StubClassList();
  readonly listeners = new Map<string, Listener[]>();
  queryAll: StubElement[] = [];
  readonly ownerDocument: StubDocument;

  constructor(ownerDocument: StubDocument) {
    this.ownerDocument = ownerDocument;
  }

  appendChild(child: StubElement): StubElement {
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  querySelectorAll(_selector: string): StubElement[] {
    return this.queryAll;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }

  dispatch(type: string, props: Partial<StubEvent> = {}): StubEvent {
    const event: StubEvent = {
      type,
      target: this,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      ...props,
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }
}

export class StubDocument {
  readonly body = new StubElement(this);
  activeElement: StubElement | null = null;
  createElement(_tag: string): StubElement {
    return new StubElement(this);
  }
}

export class StubWindow {
  private readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  pressKey(key: string, shiftKey = false): void {
    const event: StubEvent = {
      type: "keydown",
      target: null,
      key,
      shiftKey,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    for (const listener of this.listeners.get("keydown") ?? []) listener(event);
  }
}
