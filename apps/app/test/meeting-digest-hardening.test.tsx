// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM and pure unit hardening tests for MeetingDigest, VyWords, and DigestResult (#11129):
// 1. Synchronous Vy spend lock (inFlightRef) and monotonic requestSeqRef response fencing across double-clicks, org switches, and window switches.
// 2. Placeholder-data window consistency (facts.isPlaceholderData or facts.data.days !== days) disabling Vy recap and suppressing false digest-stale warnings.
// 3. Accessible Vietnamese status.isError alert with >= 44px retry button, deduplicated retry, and recovery.
// 4. Synchronous org-switch reset (days, picked, search, filters, copyRequestSeqRef) and validated NativeSelect against DIGEST_DAYS.
// 5. Safe Vietnam date formatting for malformed/rollover meeting.startedAt and item.due without RangeError crashes.
// 6. Synchronous clipboard copy lock across full and filtered copy buttons and bounded #digest-search maxLength.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  digestLines,
  factsKeyOf,
  type DigestAnswer,
  type DigestAsk,
  type DigestFacts,
  type DigestStatus,
} from '@ludy/kernel-contract';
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

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const USER_ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const USER_NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const MEETING_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const MEETING_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';

const rpcState = vi.hoisted(() => ({
  moduleClient: null as unknown as QueryClient,
  scopedClient: null as unknown as QueryClient,
  factsCalls: [] as Array<{ days: number }>,
  factsHandler: null as null | ((input: { days: number }) => Promise<DigestFacts>),
  statusCalls: 0,
  statusHandler: null as null | (() => Promise<DigestStatus>),
  recapCalls: [] as DigestAsk[],
  recapHandler: null as null | ((input: DigestAsk) => Promise<DigestAnswer>),
  aiMeter: null as MockMeter | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.moduleClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const hasInput = opts?.input !== undefined && Object.keys(opts.input).length > 0;
            const key = hasInput ? [...path, opts?.input] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.digest.facts') {
                  const input = (opts?.input ?? { days: 7 }) as { days: number };
                  rpcState.factsCalls.push(input);
                  if (!rpcState.factsHandler) throw new Error('missing factsHandler');
                  return rpcState.factsHandler(input);
                }
                if (route === 'meetings.digest.status') {
                  rpcState.statusCalls += 1;
                  if (!rpcState.statusHandler) return { enabled: true, reason: null, estimate: null };
                  return rpcState.statusHandler();
                }
                if (route === 'ai.meter') {
                  return rpcState.aiMeter;
                }
                if (route === 'org.get') {
                  return {
                    role: 'member',
                    members: [
                      { userId: USER_ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' },
                      { userId: USER_NAM, email: 'nam@example.com', displayName: 'Anh Nam', role: 'member' },
                    ],
                  };
                }
                if (route === 'me.get') {
                  return { userId: USER_ME };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.digest.recap') {
              const typed = input as DigestAsk;
              rpcState.recapCalls.push(typed);
              if (!rpcState.recapHandler) throw new Error('missing recapHandler');
              return rpcState.recapHandler(typed);
            }
            return null;
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: rpcState.moduleClient,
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

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: (to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
  };
});

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers input/change listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  DIGEST_SEARCH_MAX_LENGTH,
  DigestResult,
  MeetingDigest,
  parseDigestDays,
  safeDigestVnDate,
} = await import('../src/components/meeting-digest.tsx');

const ON_STATUS: DigestStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 3500, outputTokens: 300, cost: '0.0120' },
};

const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 20,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

function makeFacts(over: Partial<DigestFacts> = {}): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp giao ban tuần',
        startedAt: '2026-11-17T02:00:00.000Z',
        decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
        items: [
          {
            id: 'i1',
            title: 'Gửi báo giá',
            who: 'Nam',
            whoUserId: USER_NAM,
            assigneeSeat: null,
            when: 'thứ sáu',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-11-20T00:00:00.000Z',
          },
        ],
      },
      {
        meetingId: MEETING_2,
        title: 'Họp khách Á Châu',
        startedAt: '2026-11-16T02:00:00.000Z',
        decisions: ['Hẹn ký hợp đồng'],
        items: [],
      },
    ],
    cut: false,
    empty: false,
    ...over,
  };
}

function makeWrittenAnswer(facts: DigestFacts, text: string, over: Partial<DigestAnswer> = {}): DigestAnswer {
  const lines = digestLines(facts);
  const key = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
  return {
    state: 'written',
    errorCode: null,
    sentences: [{ text, facts: [1] }],
    dropped: 0,
    lines: lines.length,
    factsKey: key,
    ...over,
  };
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node');
  const options = node.querySelectorAll('option');
  const matching = options.find((opt) => opt.value === nextValue);
  if (matching) {
    for (const opt of options) {
      opt.selected = opt.value === nextValue;
    }
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    return;
  }
  Object.defineProperty(node, 'value', {
    configurable: true,
    get: () => nextValue,
    set: () => undefined,
  });
  try {
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  } finally {
    delete (node as { value?: string }).value;
  }
}

function typeInput(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input node');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe('meeting-digest pure hardening helpers (#11129)', () => {
  it('parseDigestDays strictly validates values against DIGEST_DAYS', () => {
    expect(parseDigestDays('7')).toBe(7);
    expect(parseDigestDays('14')).toBe(14);
    expect(parseDigestDays('30')).toBe(30);
    expect(parseDigestDays(' 14 ')).toBe(14);
    expect(parseDigestDays(7)).toBe(7);
    expect(parseDigestDays(30)).toBe(30);

    expect(parseDigestDays('')).toBeNull();
    expect(parseDigestDays('   ')).toBeNull();
    expect(parseDigestDays('0')).toBeNull();
    expect(parseDigestDays('-7')).toBeNull();
    expect(parseDigestDays('99')).toBeNull();
    expect(parseDigestDays('7.5')).toBeNull();
    expect(parseDigestDays('NaN')).toBeNull();
    expect(parseDigestDays('Infinity')).toBeNull();
    expect(parseDigestDays('abc')).toBeNull();
    expect(parseDigestDays(null)).toBeNull();
    expect(parseDigestDays(undefined)).toBeNull();
  });

  it('safeDigestVnDate formats valid ISO instants in Asia/Ho_Chi_Minh and returns empty string for malformed dates', () => {
    expect(safeDigestVnDate('2026-11-17T02:00:00.000Z')).toBe('2026-11-17');
    expect(safeDigestVnDate('2026-11-09T23:30:00.000Z')).toBe('2026-11-10');
    expect(safeDigestVnDate('2024-02-29T00:00:00.000Z')).toBe('2024-02-29');

    expect(safeDigestVnDate('not-a-date')).toBe('');
    expect(safeDigestVnDate('')).toBe('');
    expect(safeDigestVnDate('   ')).toBe('');
    expect(safeDigestVnDate('2026-02-30T10:00:00.000Z')).toBe('');
    expect(safeDigestVnDate('2025-02-29T00:00:00.000Z')).toBe('');
    expect(safeDigestVnDate('2026-99-99T00:00:00.000Z')).toBe('');
    expect(safeDigestVnDate('garbage\u202E')).toBe('');
    expect(safeDigestVnDate(null)).toBe('');
    expect(safeDigestVnDate(undefined)).toBe('');
  });

  it('DigestResult suppresses false digest-stale banner when suppressStale is true', () => {
    const staleAnswer: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Đã chốt kế hoạch quý 4.', facts: [1] }],
      dropped: 0,
      lines: 3,
      factsKey: '0123456789abcdef',
    };

    const suppressed = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <DigestResult answer={staleAnswer} count={10} pageKey="fedcba9876543210" suppressStale />
      </IntlProvider>,
    );
    expect(suppressed).toContain('data-testid="digest-answer"');
    expect(suppressed).not.toContain('data-testid="digest-stale"');

    const active = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <DigestResult answer={staleAnswer} count={10} pageKey="fedcba9876543210" suppressStale={false} />
      </IntlProvider>,
    );
    expect(active).toContain('data-testid="digest-stale"');
  });
});

describe('MeetingDigest StrictMode DOM hardening (#11129)', () => {
  const domHarness = createScopedDomHarness();
  let body: FakeDomNode;
  let originalNavigatorDesc: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useRealTimers();
    rpcState.moduleClient.clear();
    rpcState.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
    rpcState.factsCalls = [];
    rpcState.factsHandler = null;
    rpcState.statusCalls = 0;
    rpcState.statusHandler = async () => ON_STATUS;
    rpcState.recapCalls = [];
    rpcState.recapHandler = null;
    rpcState.aiMeter = OK_METER;
    originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  function mountDigest(slug: string, locale: 'vi' | 'en' = 'vi') {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (nextSlug: string = slug, nextLocale: 'vi' | 'en' = locale) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.scopedClient}>
              <IntlProvider locale={nextLocale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(nextLocale)}>
                <MeetingDigest slug={nextSlug} />
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        await flushMicrotasks();
      });
    };
    return { container, root, render };
  }

  function mockClipboard(impl?: (text: string) => Promise<void> | void): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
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
    });
    return written;
  }

  it('deduplicates rapid double-clicks on Vy recap synchronously and discards late responses after org or window switches', async () => {
    const facts7 = makeFacts({ days: 7 });
    const facts30 = makeFacts({
      days: 30,
      meetings: [
        {
          meetingId: MEETING_2,
          title: 'Họp tổng kết 30 ngày',
          startedAt: '2026-11-01T02:00:00.000Z',
          decisions: ['Chốt ngân sách quý 4'],
          items: [],
        },
      ],
    });
    rpcState.factsHandler = async ({ days }) => (days === 30 ? facts30 : facts7);

    const firstRecap = createDeferred<DigestAnswer>();
    rpcState.recapHandler = () => firstRecap.promise;

    const { container, render } = mountDigest('org-a');
    await render();

    const recapBtn = container.querySelector('[data-testid="digest-recap"]');
    expect(recapBtn).not.toBeNull();

    // Two synchronous clicks before React re-renders must only trigger 1 metered Vy call.
    await act(async () => {
      clickNode(recapBtn);
      clickNode(recapBtn);
      clickNode(recapBtn);
      await flushMicrotasks();
    });

    expect(rpcState.recapCalls).toEqual([{ days: 7 }]);
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(true);

    // Resolve first request -> renders answer and unlocks for a future legitimate click.
    await act(async () => {
      firstRecap.resolve(makeWrittenAnswer(facts7, 'Vy đã tổng hợp 7 ngày gần đây.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-answer"]')?.textContent).toContain(
      'Vy đã tổng hợp 7 ngày gần đây.',
    );
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(false);

    // Start a second Vy call, then switch org before it settles -> late response must be discarded.
    const staleOrgRecap = createDeferred<DigestAnswer>();
    rpcState.recapHandler = () => staleOrgRecap.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(2);

    await render('org-b');
    await act(async () => {
      staleOrgRecap.resolve(makeWrittenAnswer(facts7, 'Bản nháp cũ của org-a không được rò rỉ.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Bản nháp cũ của org-a không được rò rỉ.');

    // Start another Vy call on 7 days, switch to 30 days before it resolves -> late response discarded.
    const staleWindowRecap = createDeferred<DigestAnswer>();
    rpcState.recapHandler = () => staleWindowRecap.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(3);

    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="digest-window"]'), '30');
      await flushMicrotasks();
    });
    await act(async () => {
      staleWindowRecap.resolve(makeWrittenAnswer(facts7, 'Bản nháp cũ 7 ngày không được đè lên 30 ngày.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Bản nháp cũ 7 ngày không được đè lên 30 ngày.');
  });

  it('disables Vy recap, hides false stale warnings, and blocks metered calls during 7 <-> 30 placeholder window switches', async () => {
    const facts7 = makeFacts({ days: 7 });
    const facts30 = makeFacts({
      days: 30,
      meetings: [
        {
          meetingId: MEETING_2,
          title: 'Họp chiến lược tháng',
          startedAt: '2026-10-25T02:00:00.000Z',
          decisions: ['Mở rộng đại lý miền Nam'],
          items: [],
        },
      ],
    });
    const pending30 = createDeferred<DigestFacts>();
    rpcState.factsHandler = ({ days }) => (days === 30 ? pending30.promise : Promise.resolve(facts7));
    rpcState.recapHandler = async ({ days }) =>
      makeWrittenAnswer(days === 30 ? facts30 : facts7, `Tóm tắt ${days} ngày.`);

    const { container, render } = mountDigest('org-a');
    await render();

    // Switch 7 -> 30 while 30-day facts are still loading (keepPreviousData holds 7-day placeholder facts).
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="digest-window"]'), '30');
      await flushMicrotasks();
    });

    const recapWhilePlaceholder = container.querySelector('[data-testid="digest-recap"]');
    expect(recapWhilePlaceholder).not.toBeNull();
    expect(recapWhilePlaceholder?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="digest-stale"]')).toBeNull();
    expect(container.querySelector('[data-testid="digest-window-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(true);

    // Even a synthetic click while placeholder data is active must NOT fire a metered Vy call.
    await act(async () => {
      clickNode(recapWhilePlaceholder);
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(0);

    // Resolve 30-day facts -> Vy recap re-enables and announces 30-day window.
    await act(async () => {
      pending30.resolve(facts30);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="digest-window-status"]')?.textContent).toBe(
      'Đang xem 30 ngày gần đây',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toEqual([{ days: 30 }]);
    expect(container.querySelector('[data-testid="digest-answer"]')?.textContent).toContain('Tóm tắt 30 ngày.');
  });

  it('keeps Vy recap disabled and blocks clicks when returned facts.days mismatches the selected window', async () => {
    rpcState.factsHandler = async () => makeFacts({ days: 7 });
    rpcState.recapHandler = async () => makeWrittenAnswer(makeFacts({ days: 7 }), 'Không được chạy.');

    const { container, render } = mountDigest('org-mismatch');
    await render();
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="digest-window"]'), '30');
      await flushMicrotasks();
    });
    const mismatchedBtn = container.querySelector('[data-testid="digest-recap"]');
    expect(mismatchedBtn?.disabled).toBe(true);
    await act(async () => {
      clickNode(mismatchedBtn);
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(0);
  });

  it('renders an accessible Vietnamese error alert with >= 44px retry button when status.isError occurs and recovers on retry', async () => {
    rpcState.factsHandler = async () => makeFacts({ days: 7 });
    let failStatus = true;
    const retryDeferred = createDeferred<DigestStatus>();
    let useDeferredRetry = false;
    rpcState.statusHandler = () => {
      if (failStatus) return Promise.reject(new Error('Không thể kiểm tra trạng thái Vy'));
      if (useDeferredRetry) return retryDeferred.promise;
      return Promise.resolve(ON_STATUS);
    };

    const { container, render } = mountDigest('org-a', 'vi');
    await render();

    // Deterministic facts remain visible even when Vy status fails.
    expect(container.querySelectorAll('[data-testid="digest-fact"]')).toHaveLength(3);

    const statusErr = container.querySelector('[data-testid="digest-status-error"]');
    expect(statusErr).not.toBeNull();
    expect(statusErr?.getAttribute('role')).toBe('alert');
    expect(statusErr?.textContent).toContain('Không thể kiểm tra trạng thái Vy');

    const retryBtn = container.querySelector('[data-testid="digest-status-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toBe(viMessages.common.retry);
    expect(retryBtn?.className).toContain('max-md:min-h-11');
    expect(retryBtn?.getAttribute('type')).toBe('button');

    // Rapid double-click on retry fires only one refetch while in flight, then recovers cleanly.
    const callsBeforeRetry = rpcState.statusCalls;
    failStatus = false;
    useDeferredRetry = true;
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
      await flushMicrotasks();
    });
    expect(rpcState.statusCalls).toBe(callsBeforeRetry + 1);

    await act(async () => {
      retryDeferred.resolve(ON_STATUS);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-status-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="digest-recap"]')).not.toBeNull();
  });

  it('resets days, picked, filters, and invalidates pending clipboard copy synchronously on org switch and ignores invalid select values', async () => {
    const facts7 = makeFacts({ days: 7 });
    const facts30 = makeFacts({
      days: 30,
      meetings: [
        {
          meetingId: MEETING_2,
          title: 'Họp 30 ngày Org A',
          startedAt: '2026-11-05T02:00:00.000Z',
          decisions: ['Chốt quy trình mới'],
          items: [],
        },
      ],
    });
    rpcState.factsHandler = async ({ days }) => (days === 30 ? facts30 : facts7);

    const pendingCopy = createDeferred<void>();
    mockClipboard(() => pendingCopy.promise);

    const { container, render } = mountDigest('org-a', 'vi');
    await render();

    // Invalid select values are ignored completely (days stays 7, picked stays false).
    const select = container.querySelector('[data-testid="digest-window"]');
    const callsBeforeInvalid = rpcState.factsCalls.length;
    await act(async () => {
      setSelectValue(select, '99');
      setSelectValue(select, 'abc');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-window"]')?.value).toBe('7');
    expect(container.querySelector('[data-testid="digest-window-status"]')?.textContent).toBe('');
    expect(rpcState.factsCalls).toHaveLength(callsBeforeInvalid);

    // Switch to 30 days, set search + filter, and start a pending clipboard copy on Org A.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="digest-window"]'), '30');
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-window"]')?.value).toBe('30');
    expect(container.querySelector('[data-testid="digest-window-status"]')?.textContent).toBe(
      'Đang xem 30 ngày gần đây',
    );

    await act(async () => {
      typeInput(container.querySelector('[data-testid="digest-search"]'), 'quy trình');
      clickNode(container.querySelector('[data-testid="digest-filter-decision"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-copy"]'));
      await flushMicrotasks();
    });

    // Switch to Org B before Org A's clipboard write resolves.
    await render('org-b', 'vi');

    expect(container.querySelector('[data-testid="digest-window"]')?.value).toBe('7');
    expect(container.querySelector('[data-testid="digest-window-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="digest-search"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="digest-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="digest-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(false);

    // Resolving Org A's pending clipboard write must NOT leak status or label into Org B.
    await act(async () => {
      pendingCopy.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="digest-copy"]')?.textContent).toBe(
      viMessages.meetings.digest.copyDigest,
    );
  });

  it('renders malformed meeting.startedAt and item.due cleanly without throwing RangeError', async () => {
    const malformedFacts = makeFacts({
      days: 7,
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Cuộc họp ngày lỗi',
          startedAt: 'not-a-valid-iso-timestamp',
          decisions: ['Giữ nguyên tiến độ bàn giao'],
          items: [
            {
              id: 'i-bad-due',
              title: 'Kiểm tra chứng từ',
              who: 'Nam',
              whoUserId: USER_NAM,
              assigneeSeat: null,
              when: 'tuần sau',
              whenDate: null,
              assigned: true,
              taskStatus: 'todo',
              due: 'bad-due-timestamp',
            },
            {
              id: 'i-bidi-due',
              title: 'Đối soát công nợ',
              who: 'Nam',
              whoUserId: USER_NAM,
              assigneeSeat: null,
              when: '',
              whenDate: null,
              assigned: true,
              taskStatus: 'in_progress',
              due: '2026-11-20T00:00:00.000Z\u202E',
            },
          ],
        },
        {
          meetingId: MEETING_2,
          title: 'Cuộc họp ngày hợp lệ',
          startedAt: '2026-11-17T02:00:00.000Z',
          decisions: ['Chốt hợp đồng'],
          items: [],
        },
      ],
    });
    rpcState.factsHandler = async () => malformedFacts;

    const { container, render } = mountDigest('org-a', 'vi');
    await expect(render()).resolves.toBeUndefined();

    expect(container.querySelector('[data-testid="meeting-digest"]')).not.toBeNull();
    expect(container.textContent).toContain('Cuộc họp ngày lỗi');
    expect(container.textContent).toContain('Giữ nguyên tiến độ bàn giao');
    expect(container.textContent).toContain('Kiểm tra chứng từ');
    expect(container.textContent).toContain('Đối soát công nợ');
    expect(container.textContent).toContain('2026-11-20');
    expect(container.textContent).toContain('2026-11-17');
    expect(container.textContent).not.toContain('Invalid Date');
    expect(container.querySelectorAll('[data-testid="digest-meeting-date"]')).toHaveLength(1);
  });

  it('guards full and filtered clipboard copy with a synchronous in-flight lock and bounds digest-search maxLength', async () => {
    rpcState.factsHandler = async () => makeFacts({ days: 7 });

    const copy1 = createDeferred<void>();
    let copyCalls = 0;
    let activeCopyDeferred: Deferred<void> = copy1;
    mockClipboard(() => {
      copyCalls += 1;
      return activeCopyDeferred.promise;
    });

    const { container, render } = mountDigest('org-a', 'vi');
    await render();

    // Search input has sensible maxLength and clamps programmatic long input.
    const searchInput = container.querySelector('[data-testid="digest-search"]');
    expect(searchInput).not.toBeNull();
    expect(searchInput?.getAttribute('maxlength') ?? searchInput?.getAttribute('maxLength')).toBe(
      String(DIGEST_SEARCH_MAX_LENGTH),
    );
    const overlong = 'a'.repeat(DIGEST_SEARCH_MAX_LENGTH + 80);
    await act(async () => {
      typeInput(searchInput, overlong);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-search"]')?.value).toHaveLength(DIGEST_SEARCH_MAX_LENGTH);

    // Clear search and test rapid double-click on full digest copy.
    await act(async () => {
      typeInput(container.querySelector('[data-testid="digest-search"]'), '');
      await flushMicrotasks();
    });
    const copyBtn = container.querySelector('[data-testid="digest-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(copyCalls).toBe(1);
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(true);

    await act(async () => {
      copy1.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(false);

    // Activate filter and verify rapid double-click on filtered copy + cross-button lock.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-filter-open"]'));
      await flushMicrotasks();
    });
    const copy2 = createDeferred<void>();
    activeCopyDeferred = copy2;
    const copyFilteredBtn = container.querySelector('[data-testid="digest-copy-filtered"]');
    expect(copyFilteredBtn).not.toBeNull();
    await act(async () => {
      clickNode(copyFilteredBtn);
      clickNode(copyFilteredBtn);
      clickNode(container.querySelector('[data-testid="digest-copy"]'));
      await flushMicrotasks();
    });
    expect(copyCalls).toBe(2);
    expect(container.querySelector('[data-testid="digest-copy-filtered"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(true);

    await act(async () => {
      copy2.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="digest-copy-filtered"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="digest-copy-status"]')?.textContent).toContain('1 mục đã lọc');
  });

  it('blocks concurrent metered Vy recap across window remounts and invalidates digest.status immediately on settle (#10525)', async () => {
    const facts7 = makeFacts({ days: 7 });
    const facts30 = makeFacts({
      days: 30,
      meetings: [
        {
          meetingId: MEETING_2,
          title: 'Họp tổng kết 30 ngày',
          startedAt: '2026-11-01T02:00:00.000Z',
          decisions: ['Chốt kế hoạch tháng'],
          items: [],
        },
      ],
    });
    rpcState.factsHandler = async ({ days }) => (days === 30 ? facts30 : facts7);

    let currentStatus: DigestStatus = ON_STATUS;
    rpcState.statusHandler = async () => currentStatus;

    const inFlightRecap = createDeferred<DigestAnswer>();
    rpcState.recapHandler = () => inFlightRecap.promise;

    const { container, render } = mountDigest('org-a', 'vi');
    await render();

    const statusCallsBefore = rpcState.statusCalls;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toEqual([{ days: 7 }]);
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(true);

    // Switch 7 -> 30 while the 7-day recap is still in flight: remounted VyWords stays locked and busy.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="digest-window"]'), '30');
      await flushMicrotasks();
    });
    const remountedBtn = container.querySelector('[data-testid="digest-recap"]');
    expect(remountedBtn).not.toBeNull();
    expect(remountedBtn?.disabled).toBe(true);
    await act(async () => {
      clickNode(remountedBtn);
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(1);

    // Budget runs out on settle: onSettled invalidates digest.status immediately instead of waiting 5 minutes.
    currentStatus = { enabled: false, reason: 'budget', estimate: null };
    await act(async () => {
      inFlightRecap.resolve({
        state: 'failed',
        errorCode: 'AI_BUDGET_EXHAUSTED',
        sentences: [],
        dropped: 0,
        lines: 3,
      });
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(rpcState.statusCalls).toBeGreaterThan(statusCallsBefore);
    expect(container.querySelector('[data-testid="digest-blocked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="digest-recap"]')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('surfaces facts.error as an alert while earlier facts remain visible and disables Vy and copy (#10525)', async () => {
    const facts7 = makeFacts({ days: 7 });
    let shouldFail = false;
    rpcState.factsHandler = async () => {
      if (shouldFail) throw new Error('Mất kết nối máy chủ');
      return facts7;
    };
    rpcState.recapHandler = async () => makeWrittenAnswer(facts7, 'Không được chạy khi lỗi.');

    const { container, render } = mountDigest('org-a', 'vi');
    await render();
    expect(container.querySelector('[data-testid="digest-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(false);

    // Trigger a failing refetch while cached 7-day facts stay on screen.
    shouldFail = true;
    await act(async () => {
      await rpcState.scopedClient.invalidateQueries({ queryKey: ['meetings', 'digest', 'facts'] });
      await flushMicrotasks();
    });

    const errBox = container.querySelector('[data-testid="digest-error"]');
    expect(errBox).not.toBeNull();
    expect(errBox?.querySelector('[role="alert"]')?.textContent).toContain('Mất kết nối máy chủ');
    expect(container.querySelector('[data-testid="digest-recap"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="digest-copy"]')?.disabled).toBe(true);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
    });
    expect(rpcState.recapCalls).toHaveLength(0);
  });

  it('scopes aria-live="polite" in the Vy area to the short status line only (#10525)', async () => {
    const facts7 = makeFacts({ days: 7 });
    rpcState.factsHandler = async () => facts7;
    rpcState.recapHandler = async () => makeWrittenAnswer(facts7, 'Vy đã chốt 2 điểm chính.');

    const { container, render } = mountDigest('org-a', 'vi');
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-recap"]'));
      await flushMicrotasks();
      await flushMicrotasks();
    });

    const vyArea = container.querySelector('[data-testid="digest-vy"]');
    expect(vyArea).not.toBeNull();
    expect(vyArea?.querySelector('[data-testid="digest-answer"]')).not.toBeNull();
    const politeNodes = vyArea?.querySelectorAll('[aria-live="polite"]') ?? [];
    expect(politeNodes).toHaveLength(1);
    expect(politeNodes[0]?.getAttribute('data-testid')).toBe('digest-recap-status');
    expect(politeNodes[0]?.querySelector('ol')).toBeNull();
  });
});
