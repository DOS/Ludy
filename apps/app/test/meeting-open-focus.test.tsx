// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab (#8899, #10639): one button that stays when AI is off, with a separate polite live status region and non-live controlled panel; SSR rendering, pure helper checks, and
// mounted DOM regressions for double-click metered Vy spend protection, cross-scope concurrency and dismiss resurrection guards, clipboard copy lock with auto-reset timer cleanup, date/count/key hardening, and a11y.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPEN_FOCUS_PICKS_MAX,
  OPEN_FOCUS_WHY,
  type OpenFocusAnswer,
  type OpenFocusAsk,
  type OpenFocusPick,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const focusMock = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  calls: [] as OpenFocusAsk[],
  handler: null as null | ((ask: OpenFocusAsk) => Promise<OpenFocusAnswer>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  focusMock.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call' && path.join('.') === 'meetings.openFocus.pick') {
          return (ask: OpenFocusAsk) => {
            focusMock.calls.push(ask);
            if (focusMock.handler) return focusMock.handler(ask);
            return Promise.reject(new Error('not fetched'));
          };
        }
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: focusMock.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});
vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `vnd:${v}`,
  }),
}));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  COPY_FEEDBACK_RESET_MS,
  MeetingOpenFocus,
  OpenFocusResult,
  isValidIsoDay,
  safeCount,
  safeFormatIsoDay,
} = await import('../src/components/meeting-open-focus.tsx');

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pick = (n: number, over: Partial<OpenFocusPick> = {}): OpenFocusPick => ({
  id: id(n),
  meetingId: id(900 + n),
  meetingTitle: `Họp số ${n}`,
  heldAt: '2026-12-01T02:00:00.000Z',
  title: `Việc số ${n}`,
  whenDate: null,
  overdue: false,
  assigned: true,
  reason: null,
  ...over,
});
const answer = (over: Partial<OpenFocusAnswer> = {}): OpenFocusAnswer => ({
  by: 'vy',
  why: null,
  picks: [
    pick(1, { whenDate: '2026-12-10', overdue: true, assigned: false, reason: 'Quá hạn, chưa giao cho ai.' }),
    pick(2, { whenDate: '2026-12-18', reason: 'Hạn trong tuần này.' }),
  ],
  rows: 12,
  offered: 12,
  more: false,
  dropped: 0,
  ...over,
});

function render(node: ReactNode, locale: 'en' | 'vi' = 'en') {
  focusMock.client.clear();
  return renderToStaticMarkup(
    <QueryClientProvider client={focusMock.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function hasNestedLiveRegion(root: FakeDomNode): boolean {
  const liveNodes = root.querySelectorAll('[aria-live], [role="status"], [role="alert"]');
  for (const outer of liveNodes) {
    for (const inner of liveNodes) {
      if (outer !== inner && outer.contains(inner)) return true;
    }
  }
  return false;
}

describe('MeetingOpenFocus', () => {
  it('has one labelled button, at least 44 px on a phone, exposing aria-expanded and controlling a non-live panel next to a separate polite live status node', () => {
    const html = render(<MeetingOpenFocus slug="acme" ask={{}} />);
    expect(html.match(/data-testid="open-focus-run"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).toContain('max-md:min-h-11');
    const buttonTag = (html.match(/<button[^>]*>/g) ?? []).find((tag) => tag.includes('data-testid="open-focus-run"'));
    expect(buttonTag).toContain('aria-expanded="false"');
    const controls = /aria-controls="([^"]+)"/.exec(buttonTag ?? '');
    const panelId = controls?.[1];
    expect(panelId).toBeTruthy();
    // Controlled panel container carries panelId without aria-live (no nested live region).
    const region = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${panelId as string}"`));
    expect(region).toBeTruthy();
    expect(region).not.toContain('aria-live');
    // Separate polite live status region is present from the start.
    const live = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes('data-testid="open-focus-live"'));
    expect(live).toContain('role="status"');
    expect(live).toContain('aria-live="polite"');
    expect(live).not.toContain(`id="${panelId as string}"`);
    // Nothing is shown before the click.
    expect(html).not.toContain('data-testid="open-focus-panel"');
    expect(text(html)).toContain(catalog('en').meetings.openFocus.submit);
    expect(text(render(<MeetingOpenFocus slug="acme" ask={{}} />, 'vi'))).toContain(catalog('vi').meetings.openFocus.submit);
  });

  it('names the coworker through the placeholder, never a literal name, and keeps the same keys in both languages', () => {
    expect(en.meetings.openFocus.submit).toContain('{gm}');
    expect(viMessages.meetings.openFocus.submit).toContain('{gm}');
    expect(Object.keys(viMessages.meetings.openFocus).sort()).toEqual(Object.keys(en.meetings.openFocus).sort());
    expect(Object.keys(viMessages.meetings.openFocus.why).sort()).toEqual(Object.keys(en.meetings.openFocus.why).sort());
    // A reason for every way the code order can stand in for Vy.
    expect(Object.keys(en.meetings.openFocus.why).sort()).toEqual([...OPEN_FOCUS_WHY].sort());
    expect(Object.keys(viMessages.commands.meetings.open_focus).sort()).toEqual(Object.keys(en.commands.meetings.open_focus).sort());
  });
});

describe('OpenFocus hardening helpers (#10639)', () => {
  it('validates real Gregorian YYYY-MM-DD calendar days and rejects impossible or malformed dates', () => {
    expect(isValidIsoDay('2026-12-10')).toBe(true);
    expect(isValidIsoDay('2024-02-29')).toBe(true);
    expect(isValidIsoDay('2000-02-29')).toBe(true);
    expect(isValidIsoDay('2026-02-31')).toBe(false);
    expect(isValidIsoDay('2026-02-29')).toBe(false);
    expect(isValidIsoDay('1900-02-29')).toBe(false);
    expect(isValidIsoDay('2026-04-31')).toBe(false);
    expect(isValidIsoDay('2026-13-01')).toBe(false);
    expect(isValidIsoDay('2026-00-10')).toBe(false);
    expect(isValidIsoDay('2026-01-00')).toBe(false);
    expect(isValidIsoDay('0000-01-01')).toBe(false);
    expect(isValidIsoDay('0026-05-01')).toBe(false);
    expect(isValidIsoDay('2026-12-10T00:00:00Z')).toBe(false);
    expect(isValidIsoDay('not-a-date')).toBe(false);
    expect(isValidIsoDay('')).toBe(false);
    expect(isValidIsoDay(null)).toBe(false);
    expect(isValidIsoDay(undefined)).toBe(false);

    const fmt = vi.fn((iso: string) => `ok:${iso}`);
    expect(safeFormatIsoDay('2026-02-31', fmt)).toBe('');
    expect(fmt).not.toHaveBeenCalled();
    expect(safeFormatIsoDay('2026-12-10', fmt)).toBe('ok:2026-12-10');
    expect(fmt).toHaveBeenCalledTimes(1);
    expect(
      safeFormatIsoDay('2026-12-10', () => {
        throw new Error('formatter failed');
      }),
    ).toBe('');
    expect(safeFormatIsoDay('2026-12-10', () => 'Invalid Date')).toBe('');
  });

  it('clamps non-finite and negative counts to finite non-negative integers', () => {
    expect(safeCount(12)).toBe(12);
    expect(safeCount(3.9)).toBe(3);
    expect(safeCount(0)).toBe(0);
    expect(safeCount(-5)).toBe(0);
    expect(safeCount(Number.NaN)).toBe(0);
    expect(safeCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeCount(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('OpenFocusResult', () => {
  const show = (a: OpenFocusAnswer, locale: 'en' | 'vi' = 'en') => render(<OpenFocusResult slug="acme" answer={a} />, locale);

  it('shows Vy\'s picks in order with the row\'s facts, the one-line reason and a link to the meeting, and says they are Vy\'s', () => {
    const html = show(answer());
    expect(html).toContain('data-testid="open-focus-panel"');
    expect(html).toContain('data-by="vy"');
    expect(html.match(/data-testid="open-focus-pick"/g)).toHaveLength(2);
    const t = text(html);
    expect(t).toContain(catalog('en').meetings.openFocus.byVy);
    expect(t).toContain('1. Việc số 1');
    expect(t).toContain('2. Việc số 2');
    expect(t.indexOf('Việc số 1')).toBeLessThan(t.indexOf('Việc số 2'));
    expect(t).toContain('Quá hạn, chưa giao cho ai.');
    expect(t).toContain('Hạn trong tuần này.');
    expect(t).toContain('Due: date:2026-12-10');
    expect(t).toContain('Open meeting: Họp số 1');
    expect(html).toContain(`href="/acme/meetings/${id(901)}"`);
    expect(html).toContain(`href="/acme/meetings/${id(902)}"`);
    // Overdue and unassigned are said on the row that is, and only there.
    expect(html.match(/data-testid="open-focus-overdue"/g)).toHaveLength(1);
    expect(html.match(/data-testid="open-focus-unassigned"/g)).toHaveLength(1);
    expect(html.match(/data-testid="open-focus-reason"/g)).toHaveLength(2);
    // Vy's own picks carry no note about the code order.
    expect(html).not.toContain('data-testid="open-focus-rules"');
    expect(text(html)).toContain(en.meetings.openFocus.private);
  });

  it('says the order is the code\'s, with the reason, and shows no reason line when Vy made no pick', () => {
    for (const why of OPEN_FOCUS_WHY) {
      const html = show(answer({ by: 'rules', why, picks: [pick(1, { whenDate: '2026-12-10', overdue: true }), pick(2)] }));
      expect(html).toContain('data-by="rules"');
      const t = text(html);
      expect(t).toContain(catalog('en').meetings.openFocus.byRules);
      expect(t).toContain(catalog('en').meetings.openFocus.rulesHint);
      expect(t).toContain(catalog('en').meetings.openFocus.why[why]);
      expect(html).not.toContain('data-testid="open-focus-reason"');
    }
    // A list with nothing to say about why (nothing was offered to Vy) still says it is the code's order.
    const plain = show(answer({ by: 'rules', why: null, picks: [pick(1)] }));
    expect(text(plain)).toContain(catalog('en').meetings.openFocus.rulesHint);
  });

  it('reads in Vietnamese too', () => {
    const t = text(show(answer({ by: 'rules', why: 'off', picks: [pick(1, { overdue: true, whenDate: '2026-12-10' })] }), 'vi'));
    expect(t).toContain(catalog('vi').meetings.openFocus.byRules);
    expect(t).toContain(catalog('vi').meetings.openFocus.why.off);
    expect(t).toContain('Quá hạn');
    expect(t).toContain('Hạn: date:2026-12-10');
  });

  it('says there is nothing to pick from when there is no pick', () => {
    const html = show(answer({ by: 'rules', why: null, picks: [], rows: 0, offered: 0 }));
    expect(html).toContain('data-testid="open-focus-none"');
    expect(html).not.toContain('data-testid="open-focus-pick"');
  });

  it('never shows more than the five picks the answer is bounded to', () => {
    expect(OPEN_FOCUS_PICKS_MAX).toBe(5);
    const html = show(answer({ picks: [1, 2, 3, 4, 5].map((n) => pick(n)) }));
    expect(html.match(/data-testid="open-focus-pick"/g)).toHaveLength(5);
  });

  it('says what was left out: rows past the first ones, rows with a contact detail, picks that failed the checks', () => {
    const quiet = show(answer());
    for (const testId of ['open-focus-more', 'open-focus-contact', 'open-focus-dropped']) expect(quiet).not.toContain(`data-testid="${testId}"`);
    const html = show(answer({ rows: 50, offered: 47, more: true, dropped: 2 }));
    expect(html).toContain('data-testid="open-focus-more"');
    expect(html).toContain('data-testid="open-focus-contact"');
    expect(html).toContain('data-testid="open-focus-dropped"');
    const t = text(html);
    expect(t).toContain('Only the first 50 items of the list were considered.');
    expect(t).toContain('3 items with contact details were not sent to');
    expect(t).toContain('2 suggestions from');
  });

  it('guards impossible calendar dates, non-finite or negative counts, and duplicate pick ids cleanly', () => {
    const html = show(
      answer({
        picks: [
          pick(1, { id: id(1), title: 'Impossible day', whenDate: '2026-02-31' }),
          pick(2, { id: id(1), title: 'Valid day', whenDate: '2026-12-15' }),
          pick(3, { id: id(1), title: 'Malformed day', whenDate: 'not-a-date' }),
        ],
        rows: Number.NaN,
        offered: Number.POSITIVE_INFINITY,
        more: true,
        dropped: -3,
      }),
    );
    expect(html.match(/data-testid="open-focus-pick"/g)).toHaveLength(3);
    expect(html.match(/data-testid="open-focus-due"/g)).toHaveLength(1);
    expect(html).toContain('date:2026-12-15');
    expect(html).not.toContain('2026-02-31');
    expect(html).not.toContain('Invalid Date');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(html).not.toContain('data-testid="open-focus-more"');
    expect(html).not.toContain('data-testid="open-focus-contact"');
    expect(html).not.toContain('data-testid="open-focus-dropped"');

    const invertedCounts = show(answer({ rows: 4, offered: 10, more: false, dropped: Number.NaN }));
    expect(invertedCounts).not.toContain('data-testid="open-focus-contact"');
    expect(invertedCounts).not.toContain('data-testid="open-focus-dropped"');
    expect(invertedCounts).not.toContain('NaN');
  });

  it('writes a title or a reason as text and never as markup', () => {
    const html = show(answer({ picks: [pick(1, { title: '<img src=x onerror=alert(1)>', reason: '<script>alert(1)</script>' })] }));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
  });
});

describe('MeetingOpenFocus & OpenFocusResult mounted DOM regressions (#10639)', () => {
  const domHarness = createScopedDomHarness(() => {
    focusMock.client.clear();
    focusMock.calls.length = 0;
    focusMock.handler = null;
  });
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (value: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={focusMock.client}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
        });
      },
    };
  }

  it('prevents rapid synchronous double-click from dispatching two metered Vy pick RPCs and updates aria-expanded cleanly', async () => {
    const req = createDeferred<OpenFocusAnswer>();
    focusMock.handler = () => req.promise;

    const view = mount(<MeetingOpenFocus slug="acme" ask={{}} />);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="open-focus-run"]')!;
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(focusMock.calls).toHaveLength(0);

    // Two clicks in the same act() tick before React re-renders: inFlightRef must block the second RPC.
    await act(async () => {
      clickNode(runBtn());
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(1);
    expect(runBtn().disabled).toBe(true);
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('[data-testid="open-focus-live"]')?.textContent).toContain(catalog('en').meetings.openFocus.running);

    await act(async () => {
      req.resolve(answer());
      await flushMicrotasks();
    });

    expect(runBtn().disabled).toBe(false);
    expect(runBtn().getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="open-focus-live"]')?.textContent).toBe(catalog('en').meetings.openFocus.byVy);
    expect(hasNestedLiveRegion(view.container)).toBe(false);
  });

  it('keeps the run button locked across scope changes while a metered pick is in flight and discards stale responses even if scope returns', async () => {
    const first = createDeferred<OpenFocusAnswer>();
    const second = createDeferred<OpenFocusAnswer>();
    let idx = 0;
    focusMock.handler = () => {
      idx += 1;
      return idx === 1 ? first.promise : second.promise;
    };

    const view = mount(<MeetingOpenFocus slug="acme" ask={{ overdueOnly: false }} />);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="open-focus-run"]')!;
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(1);
    expect(runBtn().disabled).toBe(true);

    // Switch scope while first request is still pending: run button stays disabled with running status and ignores clicks.
    await view.render(<MeetingOpenFocus slug="acme" ask={{ overdueOnly: true }} />);
    expect(runBtn().disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="open-focus-live"]')?.textContent).toContain(catalog('en').meetings.openFocus.running);
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(1);

    // Even if user switches back to the original scope (A -> B -> A) before request 1 finishes, runEpochRef rejects request 1.
    await view.render(<MeetingOpenFocus slug="acme" ask={{ overdueOnly: false }} />);
    expect(runBtn().disabled).toBe(true);

    await act(async () => {
      first.resolve(answer({ picks: [pick(1, { title: 'Stale A response' })] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(runBtn().disabled).toBe(false);

    // Now that request 1 settled, a new click runs cleanly.
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(2);
    await act(async () => {
      second.resolve(answer({ by: 'rules', why: 'off', picks: [pick(2, { title: 'Fresh AI-off pick' })] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Fresh AI-off pick');
    expect(view.container.textContent).not.toContain('Stale A response');
    expect(runBtn().getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the run button locked even when a parent key change remounts MeetingOpenFocus while a metered pick is in flight', async () => {
    const first = createDeferred<OpenFocusAnswer>();
    const second = createDeferred<OpenFocusAnswer>();
    let idx = 0;
    focusMock.handler = () => {
      idx += 1;
      return idx === 1 ? first.promise : second.promise;
    };

    const view = mount(<MeetingOpenFocus key="scope-a" slug="acme" ask={{ overdueOnly: false }} />);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="open-focus-run"]')!;
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(1);

    // Remount with a new React key (as MeetingOpenActions does on filter switch) while request 1 is still pending.
    await view.render(<MeetingOpenFocus key="scope-b" slug="acme" ask={{ overdueOnly: true }} />);
    expect(runBtn().disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="open-focus-live"]')?.textContent).toContain(catalog('en').meetings.openFocus.running);
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(1);

    // Settling the unmounted instance's request unlocks the remounted button without resurrecting stale data.
    await act(async () => {
      first.resolve(answer({ picks: [pick(1, { title: 'Unmounted stale pick' })] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
    expect(runBtn().disabled).toBe(false);

    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    expect(focusMock.calls).toHaveLength(2);
    await act(async () => {
      second.resolve(answer({ picks: [pick(2, { title: 'Post-remount fresh pick' })] }));
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('Post-remount fresh pick');
    expect(view.container.textContent).not.toContain('Unmounted stale pick');
  });

  it('restores focus to a connected run button on dismiss, keeps error alerts outside live status, and never resurrects on unmount', async () => {
    const failing = createDeferred<OpenFocusAnswer>();
    const succeeding = createDeferred<OpenFocusAnswer>();
    const unmounted = createDeferred<OpenFocusAnswer>();
    let idx = 0;
    focusMock.handler = () => {
      idx += 1;
      if (idx === 1) return failing.promise;
      if (idx === 2) return succeeding.promise;
      return unmounted.promise;
    };

    const view = mount(<MeetingOpenFocus slug="acme" ask={{}} />);
    await view.render();

    const runBtn = () => view.container.querySelector('[data-testid="open-focus-run"]')!;

    // Error state stays outside open-focus-live so there are zero nested live regions.
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    await act(async () => {
      failing.reject(new Error('Vy unavailable'));
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('Vy unavailable');
    expect(runBtn().disabled).toBe(false);
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect(hasNestedLiveRegion(view.container)).toBe(false);

    // Retry succeeds -> check mobile 44 px touch targets on every interactive button and dismiss restores focus.
    await act(async () => {
      clickNode(runBtn());
      await flushMicrotasks();
    });
    await act(async () => {
      succeeding.resolve(answer());
      await flushMicrotasks();
    });
    expect(runBtn().getAttribute('aria-expanded')).toBe('true');
    for (const button of view.container.querySelectorAll('button')) {
      expect(button.className).toContain('max-md:min-h-11');
    }
    expect(hasNestedLiveRegion(view.container)).toBe(false);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-focus-dismiss"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
    expect(runBtn().getAttribute('aria-expanded')).toBe('false');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(runBtn());

    // Start a third request and unmount before it settles: resolving after unmount must not throw or log errors.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await act(async () => {
        clickNode(runBtn());
        await flushMicrotasks();
      });
      expect(focusMock.calls).toHaveLength(3);
      await act(async () => {
        view.root.unmount();
      });
      await act(async () => {
        unmounted.resolve(answer());
        await flushMicrotasks();
      });
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('locks overlapping clipboard copies, clears stale feedback, auto-resets copied status after timeout, and cleans up timers on scope change and unmount', async () => {
    vi.useFakeTimers();
    const firstCopy = createDeferred<void>();
    const secondCopy = createDeferred<void>();
    const thirdCopy = createDeferred<void>();
    const copiedPayloads: string[] = [];
    let copyIdx = 0;
    const writeText = vi.fn((value: string) => {
      copiedPayloads.push(value);
      copyIdx += 1;
      if (copyIdx === 1) return firstCopy.promise;
      if (copyIdx === 2) return Promise.reject(new Error('clipboard blocked'));
      if (copyIdx === 3) return secondCopy.promise;
      return thirdCopy.promise;
    });
    stubClipboard(writeText);

    const sample = answer({
      picks: [
        pick(1, { title: 'Follow up quote', whenDate: '2026-02-31', overdue: true }),
        pick(2, { title: 'Confirm delivery', whenDate: '2026-12-18' }),
      ],
    });
    const view = mount(<OpenFocusResult slug="org-a" scopeKey="scope-a" answer={sample} />);
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="open-focus-copy"]')!;
    const statusText = () => view.container.querySelector('[data-testid="open-focus-copy-status"]')?.textContent ?? '';

    // Rapid double-click while first copy is still pending triggers strictly 1 clipboard write.
    await act(async () => {
      clickNode(copyBtn());
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copiedPayloads[0]).toContain('Follow up quote');
    expect(copiedPayloads[0]).toContain('date:2026-12-18');
    expect(copiedPayloads[0]).not.toContain('2026-02-31');
    expect(copiedPayloads[0]).not.toContain('Invalid Date');
    expect(copiedPayloads[0]).not.toContain('Due: )');

    // Resolve first copy -> copied status appears, then auto-resets after COPY_FEEDBACK_RESET_MS.
    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(statusText()).toBe(en.meetings.openFocus.workbench.copied);

    await act(async () => {
      vi.advanceTimersByTime(COPY_FEEDBACK_RESET_MS);
    });
    expect(statusText()).toBe('');

    // Failed copy sets failed feedback; starting a new copy immediately clears the stale failed message.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(statusText()).toBe(en.meetings.openFocus.workbench.copyFailed);

    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(statusText()).toBe('');

    // Resolve third copy -> schedules auto-reset timer; changing scopeKey clears the timer and resets feedback.
    const timersBeforeScope = vi.getTimerCount();
    await act(async () => {
      secondCopy.resolve();
      await flushMicrotasks();
    });
    expect(statusText()).toBe(en.meetings.openFocus.workbench.copied);
    expect(vi.getTimerCount()).toBe(timersBeforeScope + 1);

    await view.render(<OpenFocusResult slug="org-a" scopeKey="scope-b" answer={sample} />);
    expect(statusText()).toBe('');
    expect(vi.getTimerCount()).toBe(timersBeforeScope);

    // Start fourth copy, resolve it (timer scheduled), then unmount -> timer is cleaned up with zero warnings.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const timersBeforeUnmount = vi.getTimerCount();
      await act(async () => {
        clickNode(copyBtn());
        await flushMicrotasks();
      });
      await act(async () => {
        thirdCopy.resolve();
        await flushMicrotasks();
      });
      expect(vi.getTimerCount()).toBe(timersBeforeUnmount + 1);
      await act(async () => {
        view.root.unmount();
      });
      expect(vi.getTimerCount()).toBe(timersBeforeUnmount);
      await act(async () => {
        vi.advanceTimersByTime(COPY_FEEDBACK_RESET_MS * 2);
      });
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders duplicate pick.id rows in the mounted DOM without React duplicate-key warnings', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const dup = answer({
        picks: [
          pick(1, { id: id(7), title: 'Duplicate row A' }),
          pick(2, { id: id(7), title: 'Duplicate row B' }),
        ],
      });
      const view = mount(<OpenFocusResult slug="acme" answer={dup} />);
      await view.render();
      expect(view.container.querySelectorAll('[data-testid="open-focus-pick"]')).toHaveLength(2);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
