// SPDX-License-Identifier: AGPL-3.0-only
// Shared lightweight scoped fake DOM harness for mounted React 19 / Base UI / TanStack Query component tests.
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act } from 'react';
import type { Root } from 'react-dom/client';

function splitTopLevelCommas(selector: string): string[] {
  const out: string[] = [];
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === quote && selector[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      paren += 1;
    } else if (ch === ')' && paren > 0) {
      paren -= 1;
    } else if (ch === '[') {
      bracket += 1;
    } else if (ch === ']' && bracket > 0) {
      bracket -= 1;
    } else if (ch === ',' && paren === 0 && bracket === 0) {
      const part = selector.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function readParenGroup(text: string, openIndex: number): { inner: string; nextIndex: number } | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { inner: text.slice(openIndex + 1, i), nextIndex: i + 1 };
    }
  }
  return null;
}

export class FakeDomNode {
  static DOCUMENT_POSITION_DISCONNECTED = 1;
  static DOCUMENT_POSITION_PRECEDING = 2;
  static DOCUMENT_POSITION_FOLLOWING = 4;
  static DOCUMENT_POSITION_CONTAINS = 8;
  static DOCUMENT_POSITION_CONTAINED_BY = 16;
  static DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC = 32;

  nodeType: number;
  tagName: string;
  nodeName: string;
  childNodes: FakeDomNode[] = [];
  parentNode: FakeDomNode | null = null;
  attrs = new Map<string, string>();
  nodeValue = '';
  private _value = '';
  private _listeners = new Map<string, Set<{ fn: (e: unknown) => void; capture: boolean }>>();
  className = '';
  disabled = false;
  checked = false;
  private _selected = false;
  defaultSelected = false;
  multiple = false;
  tabIndex = 0;
  type = '';
  name = '';
  offsetLeft = 0;
  offsetTop = 0;
  offsetWidth = 100;
  offsetHeight = 40;
  clientWidth = 100;
  clientHeight = 40;
  scrollWidth = 100;
  scrollLeft = 0;
  scrollTop = 0;
  scrollHeight = 40;
  style: Record<string, unknown> & {
    setProperty: (name: string, val: string) => void;
    removeProperty: (name: string) => string;
    getPropertyValue: (name: string) => string;
  } = (() => {
    const bag = Object.create(null) as Record<string, unknown>;
    return Object.assign(bag, {
      setProperty: (name: string, val: string) => {
        bag[name] = String(val ?? '');
      },
      removeProperty: (name: string) => {
        const prev = typeof bag[name] === 'string' ? (bag[name] as string) : '';
        delete bag[name];
        return prev;
      },
      getPropertyValue: (name: string) => (typeof bag[name] === 'string' ? (bag[name] as string) : ''),
    });
  })();
  classList = {
    add: (...tokens: string[]) => {
      const next = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const tok of tokens) next.add(tok);
      this.className = [...next].join(' ');
    },
    remove: (...tokens: string[]) => {
      const next = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const tok of tokens) next.delete(tok);
      this.className = [...next].join(' ');
    },
    contains: (token: string) => this.className.split(/\s+/).includes(token),
  };

  constructor(nodeType: number, tag = '') {
    this.nodeType = nodeType;
    this.tagName = tag.toUpperCase();
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : this.tagName;
  }

  get value(): string {
    if (this.tagName === 'OPTION' && !this.attrs.has('value') && !this._value) {
      return this.textContent;
    }
    if (this.tagName === 'SELECT' && this._value === '') {
      const sel = this.options.find((o) => o.selected) ?? this.options[0];
      return sel ? sel.value : '';
    }
    return this._value;
  }
  set value(v: string) {
    const s = String(v ?? '');
    this._value = s;
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt.selected = opt.value === s;
      }
    }
  }
  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    const next = Boolean(v);
    this._selected = next;
    if (!next || this.tagName !== 'OPTION') return;
    let cur = this.parentNode;
    while (cur && cur.tagName !== 'SELECT') {
      cur = cur.parentNode;
    }
    if (cur && !cur.multiple) {
      for (const opt of cur.options) {
        if (opt !== this) opt._selected = false;
      }
    }
  }
  get text(): string {
    return this.textContent;
  }
  get data(): string {
    return this.nodeValue;
  }
  set data(v: string) {
    this.nodeValue = String(v ?? '');
  }
  get options(): FakeDomNode[] {
    return this.querySelectorAll('option');
  }
  get selectedIndex(): number {
    return this.options.findIndex((o) => o.selected);
  }
  set selectedIndex(idx: number) {
    this.options.forEach((o, i) => {
      o.selected = i === idx;
    });
  }
  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    this.attrs.set('id', String(v ?? ''));
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get children(): FakeDomNode[] {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get previousSibling(): FakeDomNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get parentElement(): FakeDomNode | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get ownerDocument() {
    return globalThis.document;
  }
  get isConnected(): boolean {
    const docBody = (globalThis.document as unknown as { body: FakeDomNode }).body;
    if (this === docBody) return true;
    let cur = this.parentNode;
    while (cur) {
      if (cur === docBody) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    const s = String(v ?? '');
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = s;
      return;
    }
    for (const child of this.childNodes) {
      const doc = globalThis.document as unknown as { activeElement?: unknown; body?: FakeDomNode } | undefined;
      if (doc && doc.activeElement instanceof FakeDomNode && child.contains(doc.activeElement)) {
        doc.activeElement = doc.body ?? null;
      }
      if (child.parentNode === this) child.parentNode = null;
    }
    this.childNodes = [];
    if (s !== '') {
      const textNode = new FakeDomNode(3);
      textNode.nodeValue = s;
      this.appendChild(textNode);
    }
  }
  appendChild(child: FakeDomNode): FakeDomNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      const doc = globalThis.document as unknown as { activeElement?: unknown; body?: FakeDomNode } | undefined;
      if (doc && doc.activeElement instanceof FakeDomNode && child.contains(doc.activeElement)) {
        doc.activeElement = doc.body ?? null;
      }
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  setAttribute(name: string, val: string): void {
    const s = String(val);
    this.attrs.set(name, s);
    if (name === 'class') this.className = s;
    else if (name === 'value') this._value = s;
    else if (name === 'type') this.type = s;
    else if (name === 'name') this.name = s;
    else if (name === 'disabled') this.disabled = s !== 'false';
    else if (name === 'checked') this.checked = true;
    else if (name === 'selected') this.selected = s !== 'false';
    else if (name === 'tabindex') this.tabIndex = Number(s);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'type') this.type = '';
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'checked') this.checked = false;
    else if (name === 'selected') this.selected = false;
  }
  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || this.attrs.get('class') || null;
    if (name === 'disabled') return this.disabled ? (this.attrs.get('disabled') ?? '') : null;
    if (name === 'type') return this.attrs.get('type') ?? (this.type || null);
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    if (name === 'disabled') return this.disabled;
    if (name === 'type') return this.attrs.has('type') || this.type !== '';
    return this.attrs.has(name) || (name === 'class' && this.className !== '');
  }
  getAttributeNames(): string[] {
    const names = new Set(this.attrs.keys());
    if (this.className !== '') names.add('class');
    if (this.disabled) names.add('disabled');
    if (this.type !== '') names.add('type');
    return [...names];
  }
  get attributes(): Array<{ name: string; value: string }> {
    return this.getAttributeNames().map((name) => ({ name, value: this.getAttribute(name) ?? '' }));
  }
  addEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add({ fn, capture });
  }
  removeEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const set = this._listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.fn === fn && entry.capture === capture) set.delete(entry);
    }
  }
  dispatchEvent(rawEvent: Record<string, unknown>): boolean {
    const path: Array<{
      node: FakeDomNode | Record<string, unknown>;
      listeners?: Map<string, Set<{ fn: (e: unknown) => void; capture: boolean }>> | undefined;
    }> = [{ node: this, listeners: this._listeners }];
    let cur = this.parentNode;
    while (cur) {
      path.push({ node: cur, listeners: cur._listeners });
      cur = cur.parentNode;
    }
    const doc = globalThis.document as unknown as {
      _listeners?: Map<string, Set<{ fn: (e: unknown) => void; capture: boolean }>>;
    };
    path.push({
      node: doc as unknown as Record<string, unknown>,
      ...(doc._listeners ? { listeners: doc._listeners } : {}),
    });

    const eventType = String(rawEvent.type);
    const bubbles = rawEvent.bubbles !== false;
    const cancelable = rawEvent.cancelable !== false;
    let defaultPrevented = false;
    let propagationStopped = false;
    let immediateStopped = false;
    const event: Record<string, unknown> = {
      ...rawEvent,
      type: eventType,
      bubbles,
      cancelable,
      target: this,
      currentTarget: null,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        if (cancelable) defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      stopImmediatePropagation() {
        propagationStopped = true;
        immediateStopped = true;
      },
    };
    const invoke = (entry: (typeof path)[number], capturePhase: boolean) => {
      const set = entry.listeners?.get(eventType);
      if (!set) return;
      event.currentTarget = entry.node;
      for (const listener of Array.from(set)) {
        if (listener.capture !== capturePhase) continue;
        listener.fn(event);
        if (immediateStopped) break;
      }
    };
    for (let i = path.length - 1; i > 0 && !propagationStopped; i -= 1) {
      invoke(path[i]!, true);
    }
    if (!propagationStopped) {
      invoke(path[0]!, true);
      if (!immediateStopped) invoke(path[0]!, false);
    }
    if (bubbles) {
      for (let i = 1; i < path.length && !propagationStopped; i += 1) {
        invoke(path[i]!, false);
      }
    }
    return !defaultPrevented;
  }
  focus(): void {
    if (this.disabled || this.getAttribute('aria-disabled') === 'true' || !this.isConnected) return;
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = this;
  }
  blur(): void {
    const doc = globalThis.document as unknown as { activeElement: unknown };
    if (doc.activeElement === this) doc.activeElement = null;
  }
  checkValidity(): boolean {
    return true;
  }
  reportValidity(): boolean {
    return true;
  }
  // No custom message is ever kept here, so the field is never invalid on its own (a real one reports a half-typed date this way).
  readonly validity = { customError: false };
  setCustomValidity(_message: string): void {}
  contains(node: FakeDomNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  compareDocumentPosition(other: FakeDomNode): number {
    if (this === other) return 0;
    if (this.contains(other)) {
      return FakeDomNode.DOCUMENT_POSITION_CONTAINED_BY | FakeDomNode.DOCUMENT_POSITION_FOLLOWING;
    }
    if (other.contains(this)) {
      return FakeDomNode.DOCUMENT_POSITION_CONTAINS | FakeDomNode.DOCUMENT_POSITION_PRECEDING;
    }
    const pathToRoot = (start: FakeDomNode | null): FakeDomNode[] => {
      const chain: FakeDomNode[] = [];
      let cur = start;
      while (cur) {
        chain.push(cur);
        cur = cur.parentNode;
      }
      return chain.reverse();
    };
    const aPath = pathToRoot(this);
    const bPath = pathToRoot(other);
    if (aPath[0] !== bPath[0]) return FakeDomNode.DOCUMENT_POSITION_DISCONNECTED;
    let i = 0;
    while (i < aPath.length && i < bPath.length && aPath[i] === bPath[i]) i += 1;
    const lca = aPath[i - 1]!;
    const idxA = lca.childNodes.indexOf(aPath[i]!);
    const idxB = lca.childNodes.indexOf(bPath[i]!);
    return idxA < idxB ? FakeDomNode.DOCUMENT_POSITION_FOLLOWING : FakeDomNode.DOCUMENT_POSITION_PRECEDING;
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: 0 };
  }
  matches(selector: string): boolean {
    if (this.nodeType !== 1) return false;
    const parts = splitTopLevelCommas(selector);
    if (parts.length === 0) return false;
    return parts.some((part) => {
      let rest = part;
      const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
      if (tagMatch) {
        if (this.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith('[')) {
          const attrMatch = /^\[([^=\]]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
          if (!attrMatch) return false;
          const attrName = attrMatch[1]!.trim();
          const expected = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
          if (expected === undefined ? !this.hasAttribute(attrName) : this.getAttribute(attrName) !== expected) {
            return false;
          }
          rest = rest.slice(attrMatch[0].length);
        } else if (rest.startsWith('#')) {
          const idMatch = /^#([a-zA-Z0-9_-]+)/.exec(rest);
          if (!idMatch || this.id !== idMatch[1]) return false;
          rest = rest.slice(idMatch[0].length);
        } else if (rest.startsWith('.')) {
          const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
          if (!clsMatch || !this.classList.contains(clsMatch[1]!)) return false;
          rest = rest.slice(clsMatch[0].length);
        } else if (rest.startsWith(':disabled')) {
          if (!this.disabled) return false;
          rest = rest.slice(':disabled'.length);
        } else if (rest.startsWith(':is(') || rest.startsWith(':not(')) {
          const isNeg = rest.startsWith(':not(');
          const group = readParenGroup(rest, isNeg ? 4 : 3);
          if (!group) return false;
          const ok = this.matches(group.inner);
          if (isNeg ? ok : !ok) return false;
          rest = rest.slice(group.nextIndex);
        } else {
          return false;
        }
      }
      return true;
    });
  }
  closest(selector: string): FakeDomNode | null {
    if (this.matches(selector)) return this;
    let cur = this.parentNode;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    const walk = (node: FakeDomNode) => {
      for (const child of node.childNodes) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/**
 * Sets the scheduler of TanStack Query's notification batch: a microtask while the scoped DOM exists, the library's own setTimeout(0) otherwise (#8937). A test that mocks '@tanstack/react-query' with a factory
 * of its own, with no notifyManager in it, makes vitest throw on the access: such a test has no real notifier to schedule, so there is nothing to set.
 */
function setQueryScheduler(scoped: boolean): void {
  try {
    notifyManager.setScheduler(scoped ? queueMicrotask : defaultScheduler);
  } catch {
    // The module is mocked without a notifyManager.
  }
}

export function createScopedDomHarness(onTeardown?: () => void) {
  const savedGlobals = new Map<string, { had: boolean; value: unknown }>();
  let mountedRoot: Root | null = null;
  let scheduledTimers: ReturnType<typeof setTimeout>[] = [];

  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) {
      savedGlobals.set(key, { had: key in globalThis, value: (globalThis as Record<string, unknown>)[key] });
    }
    (globalThis as Record<string, unknown>)[key] = value;
  };

  const installScopedDom = () => {
    // TanStack Query batches subscriber notifications in a setTimeout(0). One queued by the last settle of a test fires after the scoped DOM is gone, and react-dom's dev build reads window.event
    // there: "window is not defined" as an unhandled error that fails the unit shard with every test passing (#8937). Run the batch in a microtask instead: it is done before the next macrotask, so
    // before the act() that awaits one returns. The default scheduler is put back when the DOM is torn down.
    setQueryScheduler(true);
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const winListeners = new Map<string, Set<{ fn: (e: unknown) => void; capture: boolean }>>();
    setGlobal(
      'addEventListener',
      (type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add({ fn, capture });
      },
    );
    setGlobal(
      'removeEventListener',
      (type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const set = winListeners.get(type);
        if (!set) return;
        for (const entry of set) {
          if (entry.fn === fn && entry.capture === capture) set.delete(entry);
        }
      },
    );
    const prevDispatchEvent =
      typeof (globalThis as Record<string, unknown>).dispatchEvent === 'function'
        ? ((globalThis as Record<string, unknown>).dispatchEvent as (e: unknown) => boolean)
        : null;
    setGlobal('dispatchEvent', (event: { type?: string } & Record<string, unknown>) => {
      const type = event?.type;
      if (type) {
        const set = winListeners.get(type);
        if (set) {
          if (!event.preventDefault) event.preventDefault = () => undefined;
          if (!event.stopPropagation) event.stopPropagation = () => undefined;
          for (const entry of Array.from(set)) {
            entry.fn(event);
          }
        }
      }
      if (prevDispatchEvent) {
        try {
          prevDispatchEvent.call(globalThis, event);
        } catch {
          // Ignore if a pre-existing native dispatchEvent rejects a plain fake event object.
        }
      }
      return true;
    });
    setGlobal('window', globalThis);
    setGlobal('HTMLElement', FakeDomNode);
    setGlobal('HTMLButtonElement', FakeDomNode);
    setGlobal('HTMLDivElement', FakeDomNode);
    setGlobal('HTMLInputElement', FakeDomNode);
    setGlobal('HTMLTextAreaElement', FakeDomNode);
    setGlobal('HTMLSelectElement', FakeDomNode);
    setGlobal('HTMLOptionElement', FakeDomNode);
    setGlobal('HTMLFormElement', FakeDomNode);
    setGlobal('HTMLIFrameElement', FakeDomNode);
    setGlobal('SVGElement', FakeDomNode);
    setGlobal('Element', FakeDomNode);
    setGlobal('Node', FakeDomNode);
    setGlobal('getComputedStyle', () => ({
      overflowY: 'visible',
      direction: 'ltr',
      animationName: 'none',
      animationDuration: '0s',
      transitionDuration: '0s',
      getPropertyValue: (prop: string) =>
        prop === 'animation-name'
          ? 'none'
          : prop === 'animation-duration' || prop === 'transition-duration'
            ? '0s'
            : '',
    }));
    setGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
      const id = setTimeout(() => cb(0), 0);
      scheduledTimers.push(id);
      return id;
    });
    setGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    setGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    setGlobal('MutationObserver', class { observe() {} disconnect() {} takeRecords() { return []; } });
    setGlobal('CompositionEvent', class CompositionEvent {});
    const body = new FakeDomNode(1, 'body');
    const docListeners = new Map<string, Set<{ fn: (e: unknown) => void; capture: boolean }>>();
    const docObj = {
      nodeType: 9,
      defaultView: globalThis,
      body,
      head: new FakeDomNode(1, 'head'),
      documentElement: body,
      activeElement: null as unknown,
      _listeners: docListeners,
      createElement: (tag: string) => new FakeDomNode(1, tag),
      createElementNS: (_ns: string, tag: string) => new FakeDomNode(1, tag),
      createTextNode: (text: string) => {
        const n = new FakeDomNode(3);
        n.textContent = text;
        return n;
      },
      createComment: (text: string) => {
        const n = new FakeDomNode(8);
        n.nodeValue = String(text ?? '');
        return n;
      },
      createRange: () => ({
        setStart: () => undefined,
        setEnd: () => undefined,
        commonAncestorContainer: body,
        getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
      }),
      getElementById: (id: string) => body.querySelector(`[id="${id}"]`),
      querySelector: (selector: string) => body.querySelector(selector),
      querySelectorAll: (selector: string) => body.querySelectorAll(selector),
      addEventListener: (type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add({ fn, capture });
      },
      removeEventListener: (type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const set = docListeners.get(type);
        if (!set) return;
        for (const entry of set) {
          if (entry.fn === fn && entry.capture === capture) set.delete(entry);
        }
      },
    };
    setGlobal('document', docObj);
    return body;
  };

  const teardownScopedDom = async () => {
    try {
      if (mountedRoot) {
        // Let a notification batch still pending run while the scoped DOM exists (microtasks only, so a test under fake timers does not hang here), then unmount inside act().
        await act(async () => {
          for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        });
        await act(async () => {
          mountedRoot?.unmount();
        });
      }
    } finally {
      mountedRoot = null;
      for (const t of scheduledTimers) clearTimeout(t);
      scheduledTimers = [];
      for (const [key, entry] of savedGlobals) {
        if (entry.had) (globalThis as Record<string, unknown>)[key] = entry.value;
        else delete (globalThis as Record<string, unknown>)[key];
      }
      savedGlobals.clear();
      setQueryScheduler(false);
      onTeardown?.();
    }
  };

  return {
    installScopedDom,
    teardownScopedDom,
    setMountedRoot: (root: Root | null) => {
      mountedRoot = root;
    },
  };
}
