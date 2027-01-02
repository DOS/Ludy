// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for renderWebChatWidgetScript() (#12425):
// - short landscape viewport (375px height) adaptive scrolling layout keeps the header and composer
//   with its 44px send button reachable when contact fields are required;
// - unread outbound message cursor is preserved while widget is closed or tab is hidden and flushed
//   via POST /api/web-chat/read once visible, with bounded retry on transient failures and reset on 404/401.
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { renderWebChatWidgetScript } from '../src/web-chat-http.ts';

const WIDGET_KEY = `wc_${'a'.repeat(32)}`;

type Listener = (ev?: Record<string, unknown>) => void;

class MockElement {
  tagName: string;
  id = '';
  className = '';
  src = '';
  type = '';
  rows = 1;
  maxLength = 0;
  placeholder = '';
  value = '';
  textContent = '';
  checked = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 100;
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: MockElement[] = [];
  listeners: Record<string, Listener[]> = {};
  shadowRoot: MockShadow | null = null;
  parent: MockElement | MockShadow | null = null;
  focused = false;
  scrolledIntoView = false;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get firstChild(): MockElement | null {
    return this.children[0] ?? null;
  }

  appendChild(child: MockElement): MockElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MockElement): MockElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parent = null;
    return child;
  }

  setAttribute(name: string, val: string): void {
    this.attrs[name] = String(val);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  addEventListener(type: string, fn: Listener): void {
    (this.listeners[type] ??= []).push(fn);
  }

  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {}, ...ev });
  }

  attachShadow(): MockShadow {
    this.shadowRoot = new MockShadow();
    return this.shadowRoot;
  }

  focus(): void {
    this.focused = true;
  }

  scrollIntoView(): void {
    this.scrolledIntoView = true;
  }

  findByClass(cls: string): MockElement | null {
    const classes = this.className.split(/\s+/);
    if (classes.includes(cls)) return this;
    for (const child of this.children) {
      const hit = child.findByClass(cls);
      if (hit) return hit;
    }
    return null;
  }
}

class MockShadow {
  children: MockElement[] = [];

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    return child;
  }

  findByClass(cls: string): MockElement | null {
    for (const child of this.children) {
      const hit = child.findByClass(cls);
      if (hit) return hit;
    }
    return null;
  }

  findStyle(): string {
    for (const child of this.children) {
      if (child.tagName === 'STYLE') return child.textContent;
    }
    return '';
  }
}

interface TimerEntry {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
}

interface FetchCall {
  url: string;
  method: string;
  body: string | null;
}

function createResponse(status: number, body: unknown = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new Blob([]),
  };
}

function mountWidget(options: {
  requireContactInfo?: boolean;
  initialSession?: { sessionId: string; token: string; expiresAt: string; hasSent: boolean } | null;
  onFetch: (call: FetchCall) => Promise<ReturnType<typeof createResponse>>;
}) {
  const storage = new Map<string, string>();
  if (options.initialSession) {
    storage.set(`ludy_wc_v1:${WIDGET_KEY}`, JSON.stringify(options.initialSession));
  }

  const docListeners: Record<string, Listener[]> = {};
  const body = new MockElement('body');
  const scriptEl = new MockElement('script');
  scriptEl.src = 'https://app.ludy.test/api/web-chat/widget.js';
  scriptEl.setAttribute('data-widget', WIDGET_KEY);

  const timers: TimerEntry[] = [];
  let nextTimerId = 1;
  const fetchCalls: FetchCall[] = [];

  const mockDocument = {
    hidden: false,
    currentScript: scriptEl,
    body,
    createElement: (tag: string) => new MockElement(tag),
    addEventListener: (type: string, fn: Listener) => {
      (docListeners[type] ??= []).push(fn);
    },
    dispatch: (type: string) => {
      for (const fn of docListeners[type] ?? []) fn({});
    },
  };

  const mockWindow = {
    __ludyWebChatLoaded: false,
    location: { href: 'https://shop.ludy.test/checkout', origin: 'https://shop.ludy.test', search: '', hostname: 'shop.ludy.test' },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    setTimeout: (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id: number) => {
      const t = timers.find((entry) => entry.id === id);
      if (t) t.cleared = true;
    },
  };

  const fetchImpl = (url: string, init?: { method?: string; body?: string }) => {
    const call: FetchCall = {
      url,
      method: init?.method ?? 'GET',
      body: init?.body ?? null,
    };
    fetchCalls.push(call);
    if (url.includes('/api/web-chat/config')) {
      return Promise.resolve(
        createResponse(200, {
          title: 'Hỗ trợ Ludy',
          locale: 'vi',
          accent: 'blue',
          online: false,
          offlineMessage: 'Ngoài giờ làm việc',
          greeting: 'Xin chào!',
          requireContactInfo: options.requireContactInfo ?? true,
          consentLine: 'Tôi đồng ý chia sẻ thông tin',
          consentVersion: 'v1',
        }),
      );
    }
    return options.onFetch(call);
  };

  const ctx = vm.createContext({
    window: mockWindow,
    document: mockDocument,
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    encodeURIComponent,
    Event: class {
      type: string;
      cancelable: boolean | undefined;
      constructor(type: string, init?: { cancelable?: boolean }) {
        this.type = type;
        this.cancelable = init?.cancelable;
      }
    },
  });

  vm.runInContext(renderWebChatWidgetScript(), ctx);

  async function flushMicrotasks() {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  }

  function runNextTimer(match?: (t: TimerEntry) => boolean) {
    const entry = timers.find((t) => !t.cleared && (!match || match(t)));
    if (!entry) return false;
    entry.cleared = true;
    entry.fn();
    return true;
  }

  return {
    body,
    mockDocument,
    storage,
    timers,
    fetchCalls,
    flushMicrotasks,
    runNextTimer,
    get root(): MockElement {
      return body.children[0]!;
    },
    get shadow(): MockShadow {
      return body.children[0]!.shadowRoot!;
    },
    readCalls: () =>
      fetchCalls
        .filter((c) => c.url.includes('/api/web-chat/read'))
        .map((c) => JSON.parse(c.body ?? '{}') as { readSeq: number }),
  };
}

describe('web-chat widget layout & unread read-cursor polish (#12425)', () => {
  it('wraps scrollable middle content in .body and adapts layout for short landscape viewports (375px height)', async () => {
    const w = mountWidget({
      requireContactInfo: true,
      onFetch: async () => createResponse(200, { messages: [], visitorReadSeq: 0 }),
    });
    await w.flushMicrotasks();

    const css = w.shadow.findStyle();
    expect(css).toContain('100dvh');
    expect(css).toContain('@media (max-height: 520px)');
    expect(css).toContain('.body { overflow-y: auto; overscroll-behavior: contain; }');
    expect(css).toContain('.contact { max-height: none; overflow-y: visible; }');
    expect(css).toMatch(/\.send\s*\{[^}]*min-height:\s*44px/);

    const panel = w.shadow.findByClass('panel')!;
    expect(panel.children.map((c) => c.className)).toEqual(['header', 'body', 'composer']);
    const bodyEl = panel.children[1]!;
    expect(bodyEl.children.map((c) => c.className)).toEqual(['offline', 'messages', 'contact', 'error']);
    expect(panel.findByClass('send')).not.toBeNull();
    expect(w.shadow.findByClass('error')!.scrolledIntoView).toBe(false);

    // Submitting without required contact fields surfaces the alert and scrolls it into view.
    const composer = panel.findByClass('composer')!;
    const textarea = composer.children[0]!;
    textarea.value = 'Xin chào';
    composer.dispatch('submit');
    expect(w.shadow.findByClass('error')!.style.display).toBe('block');
    expect(w.shadow.findByClass('error')!.scrolledIntoView).toBe(true);
  });

  it('preserves unread outbound message cursor when closed mid-poll and flushes markRead on reopen', async () => {
    let resolvePoll!: (res: ReturnType<typeof createResponse>) => void;
    let pollCount = 0;

    const w = mountWidget({
      initialSession: { sessionId: 's1', token: 'tok-1', expiresAt: '2099-01-01T00:00:00.000Z', hasSent: true },
      onFetch: async (call) => {
        if (call.url.includes('/api/web-chat/messages')) {
          pollCount += 1;
          if (pollCount === 1) {
            return new Promise((resolve) => {
              resolvePoll = resolve;
            });
          }
          return createResponse(200, { messages: [], visitorReadSeq: 0 });
        }
        if (call.url.includes('/api/web-chat/read')) {
          return createResponse(200, { visitorReadSeq: 5 });
        }
        return createResponse(200, {});
      },
    });
    await w.flushMicrotasks();

    const launcher = w.shadow.findByClass('launcher')!;
    const closeBtn = w.shadow.findByClass('close')!;

    // Open triggers poll #1, then close BEFORE poll #1 responds.
    launcher.dispatch('click');
    await w.flushMicrotasks();
    closeBtn.dispatch('click');

    resolvePoll(
      createResponse(200, {
        visitorReadSeq: 0,
        messages: [{ seq: 5, direction: 'out', body: 'Shop đã nhận đơn ạ', deliveryState: 'sent' }],
      }),
    );
    await w.flushMicrotasks();

    expect(w.readCalls()).toEqual([]);

    // Re-opening flushes preserved cursor 5 immediately even though poll #2 returns [].
    launcher.dispatch('click');
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 5 }]);
  });

  it('defers markRead while tab is hidden and retries transient failures with backoff', async () => {
    let readAttempts = 0;
    let pollCount = 0;
    let resolvePoll!: (res: ReturnType<typeof createResponse>) => void;

    const w = mountWidget({
      initialSession: { sessionId: 's1', token: 'tok-1', expiresAt: '2099-01-01T00:00:00.000Z', hasSent: true },
      onFetch: async (call) => {
        if (call.url.includes('/api/web-chat/messages')) {
          pollCount += 1;
          if (pollCount === 1) {
            return new Promise((resolve) => {
              resolvePoll = resolve;
            });
          }
          return createResponse(200, { messages: [], visitorReadSeq: 0 });
        }
        if (call.url.includes('/api/web-chat/read')) {
          readAttempts += 1;
          if (readAttempts === 1) throw new Error('network down');
          if (readAttempts === 2) return createResponse(503, {});
          return createResponse(200, { visitorReadSeq: 8 });
        }
        return createResponse(200, {});
      },
    });
    await w.flushMicrotasks();

    const launcher = w.shadow.findByClass('launcher')!;
    launcher.dispatch('click');
    await w.flushMicrotasks();

    // Tab becomes hidden before outbound seq 8 arrives.
    w.mockDocument.hidden = true;
    w.mockDocument.dispatch('visibilitychange');
    resolvePoll(
      createResponse(200, {
        visitorReadSeq: 2,
        messages: [{ seq: 8, direction: 'out', body: 'Tin mới', deliveryState: 'sent' }],
      }),
    );
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([]);

    // Tab becomes visible -> attempt 1 rejects (network down), schedules 2000ms retry.
    w.mockDocument.hidden = false;
    w.mockDocument.dispatch('visibilitychange');
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 8 }]);

    // Retry #1 (2s) returns 503 -> schedules 4000ms retry.
    expect(w.runNextTimer((t) => t.delay === 2000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 8 }, { readSeq: 8 }]);

    // Retry #2 (4s) succeeds with visitorReadSeq 8.
    expect(w.runNextTimer((t) => t.delay === 4000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 8 }, { readSeq: 8 }, { readSeq: 8 }]);

    // No extra markRead retry scheduled once acknowledged.
    expect(w.timers.some((t) => !t.cleared && (t.delay === 8000 || t.delay === 16000))).toBe(false);
  });

  it('flushes a newer cursor arriving mid-flight and resets cleanly on 404', async () => {
    let resolveFirstRead!: (res: ReturnType<typeof createResponse>) => void;
    let pollCount = 0;
    let readCount = 0;

    const w = mountWidget({
      initialSession: { sessionId: 's1', token: 'tok-1', expiresAt: '2099-01-01T00:00:00.000Z', hasSent: true },
      onFetch: async (call) => {
        if (call.url.includes('/api/web-chat/messages')) {
          pollCount += 1;
          if (pollCount === 1) {
            return createResponse(200, {
              visitorReadSeq: 0,
              messages: [{ seq: 3, direction: 'out', body: 'Tin 1', deliveryState: 'sent' }],
            });
          }
          if (pollCount === 2) {
            return createResponse(200, {
              visitorReadSeq: 0,
              messages: [{ seq: 6, direction: 'out', body: 'Tin 2', deliveryState: 'sent' }],
            });
          }
          return createResponse(200, { messages: [], visitorReadSeq: 6 });
        }
        if (call.url.includes('/api/web-chat/read')) {
          readCount += 1;
          if (readCount === 1) {
            return new Promise((resolve) => {
              resolveFirstRead = resolve;
            });
          }
          return createResponse(404, {});
        }
        return createResponse(200, {});
      },
    });
    await w.flushMicrotasks();

    const launcher = w.shadow.findByClass('launcher')!;
    launcher.dispatch('click');
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 3 }]);

    // Trigger poll #2 while read(3) is still in flight -> seq 6 arrives.
    w.mockDocument.dispatch('visibilitychange');
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 3 }]);

    // Complete read(3) -> immediately flushes read(6), which returns 404 and clears the session.
    resolveFirstRead(createResponse(200, { visitorReadSeq: 3 }));
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 3 }, { readSeq: 6 }]);
    expect(w.storage.get(`ludy_wc_v1:${WIDGET_KEY}`)).toBeUndefined();
  });

  it('does not retry non-transient 400 errors across subsequent polls until a newer unread message arrives', async () => {
    let pollCount = 0;
    const w = mountWidget({
      initialSession: { sessionId: 's1', token: 'tok-1', expiresAt: '2099-01-01T00:00:00.000Z', hasSent: true },
      onFetch: async (call) => {
        if (call.url.includes('/api/web-chat/messages')) {
          pollCount += 1;
          if (pollCount === 1) {
            return createResponse(200, {
              visitorReadSeq: 0,
              messages: [{ seq: 4, direction: 'out', body: 'Tin', deliveryState: 'sent' }],
            });
          }
          if (pollCount === 3) {
            return createResponse(200, {
              visitorReadSeq: 0,
              messages: [{ seq: 5, direction: 'out', body: 'Tin moi', deliveryState: 'sent' }],
            });
          }
          return createResponse(200, { messages: [], visitorReadSeq: 0 });
        }
        if (call.url.includes('/api/web-chat/read')) {
          const parsed = JSON.parse(call.body ?? '{}') as { readSeq: number };
          return parsed.readSeq === 4 ? createResponse(400, {}) : createResponse(200, { visitorReadSeq: parsed.readSeq });
        }
        return createResponse(200, {});
      },
    });
    await w.flushMicrotasks();

    w.shadow.findByClass('launcher')!.dispatch('click');
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 4 }]);
    expect(w.timers.some((t) => !t.cleared && t.delay === 2000)).toBe(false);

    // Poll #2 returns no new messages: 400-rejected seq 4 must NOT be re-sent.
    expect(w.runNextTimer((t) => t.delay === 5000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 4 }]);

    // Poll #3 delivers a newer unread seq 5: cursor advances and flushes once.
    expect(w.runNextTimer((t) => t.delay === 5000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toEqual([{ readSeq: 4 }, { readSeq: 5 }]);
  });

  it('caps transient markRead retries at MAX_MARK_READ_RETRIES even across periodic polls', async () => {
    const w = mountWidget({
      initialSession: { sessionId: 's1', token: 'tok-1', expiresAt: '2099-01-01T00:00:00.000Z', hasSent: true },
      onFetch: async (call) => {
        if (call.url.includes('/api/web-chat/messages')) {
          return createResponse(200, {
            visitorReadSeq: 0,
            messages: [{ seq: 9, direction: 'out', body: 'Tin', deliveryState: 'sent' }],
          });
        }
        if (call.url.includes('/api/web-chat/read')) {
          return createResponse(503, {});
        }
        return createResponse(200, {});
      },
    });
    await w.flushMicrotasks();

    w.shadow.findByClass('launcher')!.dispatch('click');
    await w.flushMicrotasks();
    expect(w.readCalls()).toHaveLength(1);

    // Periodic poll with no new unread message must NOT bypass backoff timer.
    expect(w.runNextTimer((t) => t.delay === 5000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toHaveLength(1);

    // Exhaust the 4 exponential retries (2s, 4s, 8s, 16s).
    for (const delay of [2000, 4000, 8000, 16000]) {
      expect(w.runNextTimer((t) => t.delay === delay)).toBe(true);
      await w.flushMicrotasks();
    }
    expect(w.readCalls()).toHaveLength(5);

    // Further periodic polls without new unread messages must NOT exceed MAX_MARK_READ_RETRIES.
    expect(w.runNextTimer((t) => t.delay === 5000)).toBe(true);
    await w.flushMicrotasks();
    expect(w.readCalls()).toHaveLength(5);
  });
});
