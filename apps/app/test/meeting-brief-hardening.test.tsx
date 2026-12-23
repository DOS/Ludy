// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MeetingBrief, BriefBody, VyWords, AgendaBrief, and PrepCopyButton hardening (#11069):
// synchronous Vy write in-flight lock and sequence gating, per-instance useId+slug DOM ID scoping,
// prefers-reduced-motion scrollIntoView, invalid factNumber jump guard, AgendaBrief type="button" and
// org/agenda auto-collapse, emptyNote error+retry state, PrepCopyButton whitespace/throw/in-flight guards,
// and malformed server field resilience (unknown taskStatus/signStatus, invalid dates, throwing money, bidi/control chars).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  briefLines,
  factsKeyOf,
  type BriefAnswer,
  type BriefFacts,
  type BriefStatus,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const PREV_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const PARTY_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';
const DEAL_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f';
const ENV_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a60';

const ORG_MEMBERS = [{ userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }] as const;

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  writeCalls: [] as unknown[],
  writeImpl: null as ((input: unknown) => Promise<BriefAnswer>) | null,
  factsCalls: [] as unknown[],
  factsImpl: null as ((input: unknown) => Promise<BriefFacts>) | null,
  formatMoneyThrows: false,
  formatDateThrows: false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const hasInput = opts?.input !== undefined && Object.keys(opts.input).length > 0;
            return {
              queryKey: hasInput ? [...path, opts?.input] : path,
              queryFn: () => {
                if (route === 'meetings.brief.facts') {
                  state.factsCalls.push(opts?.input ?? null);
                  if (state.factsImpl) return state.factsImpl(opts?.input ?? null);
                }
                return new Promise(() => undefined);
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.brief.write') {
              state.writeCalls.push(input ?? null);
              if (state.writeImpl) return state.writeImpl(input ?? null);
              return Promise.resolve({
                state: 'none',
                errorCode: null,
                sentences: [],
                dropped: 0,
              } satisfies BriefAnswer);
            }
            return Promise.resolve({});
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (value: string) => {
      if (state.formatDateThrows) throw new RangeError('boom date');
      return `date:${value.slice(0, 10)}`;
    },
    aiAmount: (value: string) => `$${value}`,
    number: (value: number | bigint | string) => String(value),
    money: (value: string, currency?: string) => {
      if (state.formatMoneyThrows) throw new RangeError('boom money');
      return currency && currency !== 'VND' ? `${currency}:${value}` : `vnd:${value}`;
    },
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  AgendaBrief,
  BriefBody,
  MeetingBrief,
  PrepCopyButton,
  knownBriefTaskStatus,
  safeBriefFormatDate,
  safeBriefVnDate,
  sanitizeBriefInlineText,
} = await import('../src/components/meeting-brief.tsx');

const makeItem = (over: Partial<SeriesOpenItem> = {}): SeriesOpenItem => ({
  id: 'i1',
  title: 'Gửi báo giá cập nhật',
  who: 'Lan',
  whoUserId: USER_LAN,
  assigneeSeat: null,
  when: 'thứ sáu',
  whenDate: '2026-12-19',
  assigned: true,
  taskStatus: 'in_progress',
  due: '2026-12-20T00:00:00.000Z',
  ...over,
});

const makeBrief = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: { meetingId: PREV_MEETING_ID, title: 'Giao ban tuần trước', startedAt: '2026-12-11T02:00:00.000Z' },
  decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
  items: [makeItem()],
  customer: { partyId: PARTY_ID, name: 'Công ty Á Châu' },
  deals: [
    {
      id: DEAL_ID,
      title: 'Gói kế toán năm',
      stage: 'Báo giá',
      amount: '15000000',
      expectedClose: '2026-12-31',
    },
  ],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});

const makeStatus = (over: Partial<BriefStatus> = {}): BriefStatus => ({
  enabled: true,
  reason: null,
  estimate: null,
  ...over,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

describe('meeting-brief pure hardening helpers (#11069)', () => {
  it('validates taskStatus allowlist without throwing on unknown values', () => {
    expect(knownBriefTaskStatus('todo')).toBe('todo');
    expect(knownBriefTaskStatus('in_progress')).toBe('in_progress');
    expect(knownBriefTaskStatus('waiting')).toBe('waiting');
    expect(knownBriefTaskStatus('in_review')).toBe('in_review');
    expect(knownBriefTaskStatus('unknown_future')).toBeNull();
    expect(knownBriefTaskStatus('__proto__')).toBeNull();
    expect(knownBriefTaskStatus('')).toBeNull();
    expect(knownBriefTaskStatus(null)).toBeNull();
    expect(knownBriefTaskStatus(undefined)).toBeNull();
  });

  it('strips Unicode bidi overrides, format chars, and control chars while keeping Vietnamese text intact', () => {
    expect(sanitizeBriefInlineText('  Chốt\u202E giá\u0007\t\n  15.000.000\u2066 đồng\u2069  ')).toBe(
      'Chốt giá 15.000.000 đồng',
    );
    expect(sanitizeBriefInlineText('\u200F\uFEFF\u0000')).toBe('');
    expect(sanitizeBriefInlineText(null)).toBe('');
  });

  it('guards vnDateOf and locale date formatting against malformed, rollover, and throwing inputs', () => {
    expect(safeBriefVnDate('2026-11-09T23:30:00.000Z')).toBe('2026-11-10');
    expect(safeBriefVnDate('2026-02-30T10:00:00.000Z')).toBe('');
    expect(safeBriefVnDate('not-a-date')).toBe('');
    expect(safeBriefVnDate('')).toBe('');

    const fmt = (d: string) => `fmt:${d}`;
    expect(safeBriefFormatDate(fmt, '2026-12-31')).toBe('fmt:2026-12-31');
    expect(safeBriefFormatDate(fmt, '2026-12-20T09:00:00.000Z')).toBe('fmt:2026-12-20');
    expect(safeBriefFormatDate(fmt, '2026-02-30')).toBe('');
    expect(safeBriefFormatDate(fmt, 'garbage\u202E')).toBe('');
    expect(
      safeBriefFormatDate(() => {
        throw new Error('formatter crashed');
      }, '2026-12-31'),
    ).toBe('');
  });

  it('refuses a calendar day before year 100 and keeps year 100 and later, leap days included (#11123)', () => {
    const fmt = (d: string) => `fmt:${d}`;
    // Before year 100: refused outright, as the open-actions filters do, both as a bare day and as the day of a timestamp.
    expect(safeBriefFormatDate(fmt, '0001-01-01')).toBe('');
    expect(safeBriefFormatDate(fmt, '0099-12-31')).toBe('');
    expect(safeBriefFormatDate(fmt, '0099-12-31T10:00:00.000Z')).toBe('');
    expect(safeBriefVnDate('0099-12-31T10:00:00.000Z')).toBe('');
    // From year 100: read as written.
    expect(safeBriefFormatDate(fmt, '0100-01-01')).toBe('fmt:0100-01-01');
    expect(safeBriefFormatDate(fmt, '1999-12-31')).toBe('fmt:1999-12-31');
    // The leap day: 2000 is a leap year, 1900, 0100 and 2023 are not.
    expect(safeBriefFormatDate(fmt, '2000-02-29')).toBe('fmt:2000-02-29');
    expect(safeBriefFormatDate(fmt, '1900-02-29')).toBe('');
    expect(safeBriefFormatDate(fmt, '0100-02-29')).toBe('');
    expect(safeBriefFormatDate(fmt, '2023-02-29')).toBe('');
  });
});

describe('meeting-brief mounted hardening behavior (#11069)', () => {
  const domHarness = createScopedDomHarness();
  let body: FakeDomNode;
  let originalNavigatorDesc: PropertyDescriptor | undefined;
  let hadMatchMedia = false;
  let originalMatchMedia: unknown;

  beforeEach(() => {
    state.client.clear();
    state.writeCalls = [];
    state.writeImpl = null;
    state.factsCalls = [];
    state.factsImpl = null;
    state.formatMoneyThrows = false;
    state.formatDateThrows = false;
    originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    hadMatchMedia = 'matchMedia' in globalThis;
    originalMatchMedia = (globalThis as Record<string, unknown>).matchMedia;
    body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    if (hadMatchMedia) {
      (globalThis as Record<string, unknown>).matchMedia = originalMatchMedia;
    } else {
      delete (globalThis as Record<string, unknown>).matchMedia;
    }
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'en') {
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
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  function seedBaseQueries(opts: { status?: BriefStatus; meter?: { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number } } = {}) {
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['meetings', 'brief', 'status'], opts.status ?? makeStatus());
    state.client.setQueryData(
      ['ai', 'meter', { module: 'meetings' }],
      opts.meter ?? { aiOn: true, state: 'ok', percent: 10 },
    );
  }

  function mockClipboard(impl?: (text: string) => Promise<void> | void): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn((text: string) => {
            const res = impl?.(text);
            if (res && typeof (res as Promise<void>).then === 'function') {
              return (res as Promise<void>).then(() => {
                written.push(text);
              });
            }
            written.push(text);
            return Promise.resolve();
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    return written;
  }

  it('enforces synchronous double-click lock, blocked guard, and stale sequence drop in VyWords', async () => {
    seedBaseQueries();
    const brief1 = makeBrief();
    const key1 = factsKeyOf(briefLines(brief1).map((l) => l.text));
    const firstReq = createDeferred<BriefAnswer>();
    state.writeImpl = () => firstReq.promise;

    const target = { meetingId: 'm-lock-1', agendaId: null } as const;
    const { container, render } = mount(<BriefBody slug="acme" facts={brief1} target={target} />, 'en');
    await render();

    const writeBtn = container.querySelector('[data-testid="brief-write"]');
    expect(writeBtn).not.toBeNull();
    expect(writeBtn?.getAttribute('type')).toBe('button');

    // Synchronous double-click before React re-renders must issue only one metered write call.
    await act(async () => {
      clickNode(writeBtn);
      clickNode(writeBtn);
      clickNode(writeBtn);
    });
    expect(state.writeCalls).toHaveLength(1);

    // Refresh facts/pageKey while request #1 is still in flight -> stale response must be dropped.
    const brief2 = makeBrief({ decisions: ['Updated price 18.000.000 VND'] });
    const key2 = factsKeyOf(briefLines(brief2).map((l) => l.text));
    await render(<BriefBody slug="acme" facts={brief2} target={target} />);

    await act(async () => {
      firstReq.resolve({
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Stale answer from old facts.', facts: [1] }],
        dropped: 0,
        factsKey: key1,
      });
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="brief-answer"]')).toBeNull();

    // After the stale request settles, the lock is released and a fresh click succeeds for brief2.
    const secondReq = createDeferred<BriefAnswer>();
    state.writeImpl = () => secondReq.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-write"]'));
    });
    expect(state.writeCalls).toHaveLength(2);

    await act(async () => {
      secondReq.resolve({
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Fresh answer for updated facts.', facts: [1] }],
        dropped: 0,
        factsKey: key2,
      });
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="brief-answer"]')?.textContent).toContain(
      'Fresh answer for updated facts.',
    );

    // Blocked state (paused) must never trigger a metered write call.
    seedBaseQueries({ status: makeStatus({ enabled: false, reason: 'paused' }) });
    await render(<BriefBody slug="acme" facts={brief2} target={target} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-write"]'));
      await flushMicrotasks();
    });
    expect(state.writeCalls).toHaveLength(2);
  });

  it('drops late VyWords responses after unmount cleanly', async () => {
    seedBaseQueries();
    const brief = makeBrief();
    const pending = createDeferred<BriefAnswer>();
    state.writeImpl = () => pending.promise;

    const { container, root, render } = mount(
      <BriefBody slug="acme" facts={brief} target={{ meetingId: 'm-unmount', agendaId: null }} />,
      'en',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-write"]'));
    });
    expect(state.writeCalls).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    // Resolving after unmount must not throw.
    await act(async () => {
      pending.resolve({
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Late after unmount', facts: [1] }],
        dropped: 0,
      });
      await flushMicrotasks();
    });
  });

  it('scopes DOM IDs per mounted BriefBody instance, respects prefers-reduced-motion, ignores invalid fact jumps, and clears vyState on scopeKey change', async () => {
    const written = mockClipboard();
    seedBaseQueries();
    const brief = makeBrief();
    const key = factsKeyOf(briefLines(brief).map((l) => l.text));
    state.writeImpl = async () => ({
      state: 'written',
      errorCode: null,
      // Include valid fact 1, out-of-range fact 99, and non-integer 1.5 to verify jump guard.
      sentences: [{ text: 'Summary citing facts.', facts: [1, 99, 1.5 as unknown as number] }],
      dropped: 0,
      factsKey: key,
    });

    const target = { meetingId: 'm-same', agendaId: null } as const;
    const { container, render } = mount(
      <div>
        <div data-testid="inst-a">
          <BriefBody slug="acme" facts={brief} target={target} />
        </div>
        <div data-testid="inst-b">
          <BriefBody slug="acme" facts={brief} target={target} />
        </div>
      </div>,
      'en',
    );
    await render();

    const instA = container.querySelector('[data-testid="inst-a"]')!;
    const instB = container.querySelector('[data-testid="inst-b"]')!;
    const idsA = instA.querySelectorAll('[data-testid="brief-fact"]').map((n) => n.id);
    const idsB = instB.querySelectorAll('[data-testid="brief-fact"]').map((n) => n.id);

    expect(idsA.length).toBeGreaterThan(0);
    expect(idsB).toHaveLength(idsA.length);
    // Every DOM ID across both simultaneously mounted instances must be unique and include slug.
    for (let i = 0; i < idsA.length; i += 1) {
      expect(idsA[i]).not.toBe(idsB[i]);
      expect(idsA[i]).toContain('-acme-');
      expect(idsB[i]).toContain('-acme-');
    }

    // Trigger Vy answer in Instance B only.
    await act(async () => {
      clickNode(instB.querySelector('[data-testid="brief-write"]'));
      await flushMicrotasks();
    });

    const scrollCallsA: unknown[] = [];
    const scrollCallsB: unknown[] = [];
    const factA1 = instA.querySelectorAll('[data-testid="brief-fact"]')[0] as FakeDomNode & {
      scrollIntoView?: (opts: unknown) => void;
    };
    const factB1 = instB.querySelectorAll('[data-testid="brief-fact"]')[0] as FakeDomNode & {
      scrollIntoView?: (opts: unknown) => void;
    };
    factA1.scrollIntoView = (opts: unknown) => scrollCallsA.push(opts);
    factB1.scrollIntoView = (opts: unknown) => scrollCallsB.push(opts);

    // Out-of-range (99) and non-integer (1.5) jumps must be ignored completely.
    await act(async () => {
      clickNode(instB.querySelector('[data-testid="brief-cite-99"]'));
      clickNode(instB.querySelector('[data-testid="brief-cite-1.5"]'));
    });
    expect(scrollCallsA).toHaveLength(0);
    expect(scrollCallsB).toHaveLength(0);
    expect(factA1.getAttribute('data-highlighted')).toBeNull();
    expect(factB1.getAttribute('data-highlighted')).toBeNull();

    // prefers-reduced-motion: reduce -> behavior 'auto', scrolls ONLY Instance B's fact 1.
    (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: true });
    await act(async () => {
      clickNode(instB.querySelector('[data-testid="brief-cite-1"]'));
    });
    expect(scrollCallsA).toHaveLength(0);
    expect(scrollCallsB).toEqual([{ behavior: 'auto', block: 'center' }]);
    expect(factA1.getAttribute('data-highlighted')).toBeNull();
    expect(factB1.getAttribute('data-highlighted')).toBe('true');

    // Standard motion -> behavior 'smooth'.
    (globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false });
    await act(async () => {
      clickNode(instB.querySelector('[data-testid="brief-cite-1"]'));
    });
    expect(scrollCallsB).toEqual([
      { behavior: 'auto', block: 'center' },
      { behavior: 'smooth', block: 'center' },
    ]);

    // Copy in Instance B includes Vy summary before scopeKey switch.
    await act(async () => {
      clickNode(instB.querySelector('[data-testid="brief-copy-prep"]'));
      await flushMicrotasks();
    });
    expect(written[0]).toContain('Summary citing facts.');

    // Switch scopeKey (meetingId changes) -> vyState must be cleared and not leak into prep copy.
    await render(
      <div>
        <div data-testid="inst-a">
          <BriefBody slug="acme" facts={brief} target={target} />
        </div>
        <div data-testid="inst-b">
          <BriefBody slug="acme" facts={brief} target={{ meetingId: 'm-other', agendaId: null }} />
        </div>
      </div>,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="inst-b"]')?.querySelector('[data-testid="brief-copy-prep"]'));
      await flushMicrotasks();
    });
    expect(written[1]).not.toContain('Summary citing facts.');
  });

  it('hardens AgendaBrief toggle type, auto-collapses on slug/agendaId switch, and shows accessible error/retry on emptyNote failure', async () => {
    seedBaseQueries();
    let failFacts = true;
    let deferredRetry: Deferred<BriefFacts> | null = null;
    state.factsImpl = () => {
      if (deferredRetry) return deferredRetry.promise;
      if (failFacts) return Promise.reject(new Error('Brief read failed\u202E'));
      return Promise.resolve(makeBrief());
    };

    const { container, render } = mount(<AgendaBrief slug="acme" agendaId="ag-1" />, 'en');
    await render();

    const toggle = container.querySelector('[data-testid="agenda-brief"]')?.querySelector('button');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('type')).toBe('button');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.className).toContain('max-md:min-h-11');

    // Open agenda brief -> query fails -> renders accessible role="alert" error + Retry button.
    await act(async () => {
      clickNode(toggle);
      await flushMicrotasks();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const errorBox = container.querySelector('[data-testid="brief-error"]');
    expect(errorBox).not.toBeNull();
    expect(errorBox?.getAttribute('role')).toBe('alert');
    expect(errorBox?.textContent).toContain('Brief read failed');
    expect(errorBox?.textContent).not.toContain('\u202E');

    const retryBtn = container.querySelector('[data-testid="brief-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.getAttribute('type')).toBe('button');
    expect(retryBtn?.textContent).toBe(en.common.retry);

    // Rapid synchronous double-click on Retry triggers at most one refetch while pending.
    const callsBeforeRetry = state.factsCalls.length;
    deferredRetry = createDeferred<BriefFacts>();
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(state.factsCalls.length).toBe(callsBeforeRetry + 1);

    // Resolving retry loads the brief card.
    failFacts = false;
    await act(async () => {
      deferredRetry?.resolve(makeBrief());
      deferredRetry = null;
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-brief"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="brief-error"]')).toBeNull();

    // Switching agendaId automatically collapses open state without reading the new agenda.
    const callsBeforeSwitch = state.factsCalls.length;
    await render(<AgendaBrief slug="acme" agendaId="ag-2" />);
    expect(container.querySelector('[data-testid="meeting-brief"]')).toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(state.factsCalls.length).toBe(callsBeforeSwitch);

    // Open on ag-2, then switch org slug -> automatically collapses too.
    await act(async () => {
      clickNode(toggle);
      await flushMicrotasks();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    await render(<AgendaBrief slug="beta" agendaId="ag-2" />);
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="meeting-brief"]')).toBeNull();
  });

  it('preserves null render on MeetingBrief error when emptyNote is false and while pending', async () => {
    seedBaseQueries();
    state.factsImpl = () => Promise.reject(new Error('read error'));

    const { container, render } = mount(<MeetingBrief slug="acme" meetingId="m-err" />, 'en');
    await render();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-brief"]')).toBeNull();
    expect(container.querySelector('[data-testid="brief-error"]')).toBeNull();

    // Pending query with emptyNote={true} still renders null until settled.
    state.client.clear();
    seedBaseQueries();
    state.factsImpl = () => new Promise(() => undefined);
    await render(<MeetingBrief slug="acme" agendaId="ag-pending" emptyNote />);
    expect(container.querySelector('[data-testid="meeting-brief"]')).toBeNull();
    expect(container.querySelector('[data-testid="brief-error"]')).toBeNull();
  });

  it('hardens PrepCopyButton against whitespace-only text, double-clicks while pending, and throwing clipboard', async () => {
    const firstCopy = createDeferred<void>();
    let shouldThrowSync = false;
    const written = mockClipboard(() => {
      if (shouldThrowSync) throw new Error('sync clipboard boom');
      return firstCopy.promise;
    });

    const { container, render } = mount(
      <PrepCopyButton
        text={'   \t\n  '}
        label={en.meetings.brief.copyPrep}
        copiedLabel={en.meetings.brief.copiedPrep}
        copiedAnnouncement={en.meetings.brief.copiedPrepStatus}
        failedAnnouncement={en.meetings.brief.copyPrepFailed}
        testId="hardened-copy"
      />,
      'en',
    );
    await render();

    const btn = container.querySelector('[data-testid="hardened-copy"]');
    expect(btn?.disabled).toBe(true);
    await act(async () => {
      clickNode(btn);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(0);

    // Valid text: rapid double-click while pending invokes clipboard write once.
    await render(
      <PrepCopyButton
        text="Actual prep content"
        label={en.meetings.brief.copyPrep}
        copiedLabel={en.meetings.brief.copiedPrep}
        copiedAnnouncement={en.meetings.brief.copiedPrepStatus}
        failedAnnouncement={en.meetings.brief.copyPrepFailed}
        testId="hardened-copy"
      />,
    );
    const activeBtn = container.querySelector('[data-testid="hardened-copy"]');
    expect(activeBtn?.disabled).toBe(false);
    await act(async () => {
      clickNode(activeBtn);
      clickNode(activeBtn);
    });
    expect((globalThis.navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(written).toEqual(['Actual prep content']);

    // Synchronous throw from clipboard is caught cleanly, announces failure, and unlocks for retry.
    shouldThrowSync = true;
    await act(async () => {
      clickNode(activeBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="hardened-copy-status"]')?.textContent).toBe(
      en.meetings.brief.copyPrepFailed,
    );
  });

  it('never crashes on unknown taskStatus/signStatus, malformed or bidi-polluted dates, throwing formatters, or bidi/control chars', () => {
    seedBaseQueries();
    state.formatMoneyThrows = true;
    state.formatDateThrows = true;

    const malformed = makeBrief({
      previous: {
        meetingId: PREV_MEETING_ID,
        title: 'Họp \u202Etuần\u0007 trước',
        startedAt: 'not-a-timestamp',
      },
      decisions: ['Chốt \u202Egiá\u0000 mới'],
      items: [
        makeItem({
          title: 'Xử lý \u202Ecông việc',
          who: 'Anh \u202ENam',
          whoUserId: null,
          taskStatus: 'future_unknown_status' as unknown as SeriesOpenItem['taskStatus'],
          due: 'invalid-due-timestamp',
          whenDate: '2026-02-30',
        }),
        makeItem({
          id: 'i-bidi-due',
          title: 'Kiểm tra \u202Ehợp đồng',
          who: 'Lan',
          whoUserId: USER_LAN,
          taskStatus: 'todo',
          due: '2026-12-20T00:00:00.000Z\u202E',
          whenDate: null,
        }),
      ],
      customer: { partyId: PARTY_ID, name: 'Khách \u202EÁ Châu' },
      deals: [
        {
          id: DEAL_ID,
          title: 'Deal \u202E2026',
          stage: 'Stage \u202EX',
          amount: '15000000',
          expectedClose: '2026-02-30',
        },
      ],
      supplier: {
        partyId: PARTY_ID,
        payableCount: 1,
        payableTotals: [{ currency: 'VND', amount: '1000000' }],
        omittedCurrencyCount: 0,
        oldestPayableDate: 'bad-date',
        recentBills: [
          {
            id: DEAL_ID,
            number: 'HD\u202E-01',
            date: '2026-02-30',
            total: '1000000',
            currency: 'VND',
            paid: false,
          },
        ],
      },
      receivable: {
        partyId: PARTY_ID,
        openCount: 1,
        overdueCount: 1,
        openTotals: [{ currency: 'VND', amount: '2000000' }],
        overdueTotals: [{ currency: 'VND', amount: '2000000' }],
        omittedCurrencyCount: 0,
        oldestOverdueDate: 'bad-overdue',
        lastPaidDate: '2026-02-31',
        recentInvoices: [
          {
            id: DEAL_ID,
            number: 'INV\u202E-02',
            issuedOn: 'not-a-date',
            dueOn: '2026-99-99',
            total: '2000000',
            currency: 'VND',
            status: 'overdue',
          },
        ],
      },
      sign: {
        partyId: PARTY_ID,
        contracts: [
          {
            id: ENV_ID,
            title: 'HĐ \u202Edịch vụ',
            status: 'brand_new_status' as unknown as 'sent',
            signedCount: 1,
            signerCount: 2,
            expiresAt: 'invalid-expires',
            completedAt: null,
          },
        ],
        obligations: [
          {
            envelopeId: ENV_ID,
            title: 'Nghĩa vụ \u202E2026',
            expiryDate: 'not-valid',
            renewalNoticeDate: '2026-02-30',
            autoRenew: true,
            contractValue: '5000000',
            currency: 'VND',
            pendingCount: 1,
            overdueCount: 0,
            pendingItems: [{ id: 'o1', title: 'Mục \u202E1', dueDate: 'bad-due', overdue: false }],
          },
        ],
      },
    });

    state.client.setQueryData(['meetings', 'brief', 'facts', { meetingId: 'm-bad', agendaId: null }], malformed);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingBrief slug="acme" meetingId="m-bad" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="meeting-brief"');
    expect(html).toContain(viMessages.meetings.brief.title);
    expect(html).toContain('Họp tuần trước');
    expect(html).toContain('Chốt giá mới');
    expect(html).toContain('Kiểm tra hợp đồng');
    expect(html).toContain('2026-12-20');
    expect(html).toContain('future_unknown_status');
    expect(html).toContain('brand_new_status');
    expect(html).toContain('HD-01');
    expect(html).toContain('INV-02');
    expect(html).toContain('15000000');
    expect(html).not.toContain('\u202E');
    expect(html).not.toContain('\u0007');
    expect(html).not.toContain('\u0000');
  });

  it('survives safeBriefLines fallback when facts.sign is undefined on a malformed payload', () => {
    const partial = makeBrief({
      items: [makeItem({ due: 'invalid-due', whenDate: '2026-02-30' })],
      sign: undefined as unknown as null,
    });
    state.client.setQueryData(['meetings', 'brief', 'facts', { meetingId: 'm-undef-sign', agendaId: null }], partial);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingBrief slug="acme" meetingId="m-undef-sign" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="meeting-brief"');
    expect(html).toContain('Gửi báo giá cập nhật');
  });
});
