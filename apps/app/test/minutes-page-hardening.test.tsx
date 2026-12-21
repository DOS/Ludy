// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for public MinutesPublicPage and MinutesPageView hardening (#11082):
// safe Gregorian/bounds date parsing, AbortSignal forwarding, gcTime: 0 and scoped cache purge on
// token switch and unmount (while keeping SSR seeded-cache rendering intact), synchronous retry
// ref lock against rapid double-clicks, Unicode/bidi/control/surrogate scrubbing with blank
// fallbacks, semantic a11y roles/targets, and guarded window.print().
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MinutesPage } from '@ludy/kernel-contract';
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
    },
  });
  return {
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    queryClient: qc,
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MinutesPageView,
  MinutesPublicPage,
  formatSafeMinutesDay,
  formatSafeMinutesDue,
  isValidIsoCalendarDay,
  safePrintWindow,
  sanitizeMinutesInlineText,
  sanitizeMinutesMultilineText,
} = await import('../src/routes/minutes-page.tsx');

const TOKEN_A = 'a'.repeat(43);
const TOKEN_B = 'b'.repeat(43);

const makePage = (over: Partial<MinutesPage> = {}): MinutesPage => ({
  title: 'Họp giao ban tuần 47',
  startedAt: '2026-11-24T02:00:00.000Z',
  publishedAt: '2026-11-25T09:30:00.000Z',
  summary: 'Chốt báo giá tuần này.\nGiao hàng thứ sáu.',
  decisions: ['Giữ giá cũ'],
  actionItems: [
    { text: 'Gửi báo giá cho khách ABC', due: '2026-11-28' },
    { text: 'Đặt lịch giao hàng', due: 'thứ sáu' },
    { text: 'Kiểm tra kho', due: null },
  ],
  leftOut: 0,
  orgName: 'Công ty TNHH Hoa Mai',
  ...over,
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('minutes-page pure hardening helpers (#11082)', () => {
  it('validates real Gregorian calendar days including leap-year rules', () => {
    expect(isValidIsoCalendarDay('2026-11-28')).toBe(true);
    expect(isValidIsoCalendarDay('2024-02-29')).toBe(true);
    expect(isValidIsoCalendarDay('2000-02-29')).toBe(true);
    expect(isValidIsoCalendarDay('2026-02-29')).toBe(false);
    expect(isValidIsoCalendarDay('1900-02-29')).toBe(false);
    expect(isValidIsoCalendarDay('2026-02-31')).toBe(false);
    expect(isValidIsoCalendarDay('2026-04-31')).toBe(false);
    expect(isValidIsoCalendarDay('2026-13-01')).toBe(false);
    expect(isValidIsoCalendarDay('2026-00-10')).toBe(false);
    expect(isValidIsoCalendarDay('0000-01-01')).toBe(false);
    expect(isValidIsoCalendarDay('0001-01-01')).toBe(false);
    expect(isValidIsoCalendarDay('0099-12-31')).toBe(false);
    expect(isValidIsoCalendarDay('not-a-date')).toBe(false);
  });

  it('guards vietnamToday and date formatting against malformed, rollover, out-of-bounds, and throwing inputs', () => {
    const fmt = (day: string) => `fmt:${day}`;
    expect(formatSafeMinutesDay('2026-11-24T02:00:00.000Z', fmt)).toBe('fmt:2026-11-24');
    // 20:00 UTC rolls into the next day in UTC+7 Vietnam time.
    expect(formatSafeMinutesDay('2026-11-24T20:00:00.000Z', fmt)).toBe('fmt:2026-11-25');
    expect(formatSafeMinutesDay('2024-02-29T02:00:00.000Z', fmt)).toBe('fmt:2024-02-29');

    // Malformed, impossible rollover, out-of-bounds (+7h overflow / year > 9999), and non-string inputs never throw.
    expect(formatSafeMinutesDay('not-a-date', fmt)).toBe('');
    expect(formatSafeMinutesDay('', fmt)).toBe('');
    expect(formatSafeMinutesDay(null, fmt)).toBe('');
    expect(formatSafeMinutesDay('2026-02-31T02:00:00.000Z', fmt)).toBe('');
    expect(formatSafeMinutesDay('2026-02-29T02:00:00.000Z', fmt)).toBe('');
    expect(formatSafeMinutesDay('2026/02/31', fmt)).toBe('');
    expect(formatSafeMinutesDay('Feb 31, 2026', fmt)).toBe('');
    expect(formatSafeMinutesDay('+275760-09-13T00:00:00.000Z', fmt)).toBe('');
    expect(formatSafeMinutesDay('-271821-04-20T00:00:00.000Z', fmt)).toBe('');
    expect(formatSafeMinutesDay('9999-12-31T20:00:00.000Z', fmt)).toBe('');
    expect(
      formatSafeMinutesDay('2026-11-24T02:00:00.000Z', () => {
        throw new RangeError('boom');
      }),
    ).toBe('');
  });

  it('formats valid calendar due dates and keeps impossible YYYY-MM-DD or free text without calling formatter or throwing', () => {
    const fmt = vi.fn((day: string) => `fmt:${day}`);
    expect(formatSafeMinutesDue('2026-11-28', fmt)).toBe('fmt:2026-11-28');
    expect(formatSafeMinutesDue('2024-02-29', fmt)).toBe('fmt:2024-02-29');
    expect(fmt).toHaveBeenCalledTimes(2);

    // Impossible Gregorian dates must NOT be passed to formatter (no rollover or RangeError).
    expect(formatSafeMinutesDue('2026-02-31', fmt)).toBe('2026-02-31');
    expect(formatSafeMinutesDue('2026-02-29', fmt)).toBe('2026-02-29');
    expect(formatSafeMinutesDue('2026-13-45', fmt)).toBe('2026-13-45');
    expect(formatSafeMinutesDue('thứ sáu', fmt)).toBe('thứ sáu');
    expect(fmt).toHaveBeenCalledTimes(2);

    // Junk-only due collapses to empty string so the due line is omitted.
    expect(formatSafeMinutesDue('\u202E\u200B\u0007   ', fmt)).toBe('');
    expect(formatSafeMinutesDue(null, fmt)).toBe('');

    // Throwing formatter falls back cleanly to the scrubbed date string.
    expect(
      formatSafeMinutesDue('2026-11-28', () => {
        throw new RangeError('boom');
      }),
    ).toBe('2026-11-28');
  });

  it('scrubs C0/C1 controls, bidi overrides, zero-width fillers, and lone surrogates while preserving line breaks and Vietnamese text', () => {
    const highLone = String.fromCharCode(0xd800);
    const lowLone = String.fromCharCode(0xdc00);

    expect(
      sanitizeMinutesInlineText(
        `  Biên\u0000\u0007\u007F\u0080\u009F bản\u202E\u202C\u2066\u2069\u200B\u200C\u200D\u2060\uFEFF\u00AD\u034F\u180E ${highLone}tuần${lowLone} 47 😀\r\n  `,
      ),
    ).toBe('Biên bản tuần 47 😀');
    expect(sanitizeMinutesInlineText('\u202E\u200B\u0007\u008F   ')).toBe('');

    expect(
      sanitizeMinutesMultilineText(
        `Dòng 1\u0007\u202E\u200B\r\nDòng 2\u0085Dòng 3\u2028Dòng 4\u2029${highLone}Dòng\t5${lowLone} 😀`,
      ),
    ).toBe('Dòng 1\nDòng 2\nDòng 3\nDòng 4\nDòng 5 😀');
  });

  it('guards window.print() against missing, non-function, throwing getter, and throwing call cases', () => {
    const printSpy = vi.fn();
    expect(safePrintWindow({ print: printSpy })).toBe(true);
    expect(printSpy).toHaveBeenCalledTimes(1);

    expect(safePrintWindow(null)).toBe(false);
    expect(safePrintWindow(undefined)).toBe(false);
    expect(safePrintWindow({})).toBe(false);
    expect(safePrintWindow({ print: 'not-a-fn' })).toBe(false);

    const throwingGetter = Object.defineProperty({}, 'print', {
      get() {
        throw new Error('blocked getter');
      },
    });
    expect(safePrintWindow(throwingGetter)).toBe(false);

    expect(
      safePrintWindow({
        print() {
          throw new Error('sandboxed iframe');
        },
      }),
    ).toBe(false);
  });
});

describe('minutes-page SSR rendering, Unicode hygiene, dates, and a11y (#11082)', () => {
  const renderView = (
    view: Parameters<typeof MinutesPageView>[0]['view'],
    locale: 'vi' | 'en' = 'vi',
    onRetry?: () => void,
  ): string =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <MinutesPageView view={view} onRetry={onRetry} />
      </IntlProvider>,
    );

  it('never throws RangeError on malformed startedAt/publishedAt or impossible YYYY-MM-DD due dates', () => {
    const html = renderView({
      kind: 'ok',
      page: makePage({
        startedAt: 'not-a-date',
        publishedAt: '+275760-09-13T00:00:00.000Z',
        actionItems: [
          { text: 'Ngày không tồn tại', due: '2026-02-31' },
          { text: 'Năm không nhuận', due: '2026-02-29' },
          { text: 'Năm nhuận hợp lệ', due: '2024-02-29' },
        ],
      }),
    });
    expect(html).not.toContain('data-testid="minutes-dates"');
    // Impossible dates stay literal (never rolled over to 03/03/2026 or 01/03/2026).
    expect(html).toContain('Hạn: 2026-02-31');
    expect(html).not.toContain('03/03/2026');
    expect(html).toContain('Hạn: 2026-02-29');
    expect(html).not.toContain('01/03/2026');
    // Valid leap day is formatted in locale format.
    expect(html).toContain('Hạn: 29/02/2024');
  });

  it('scrubs control, bidi, zero-width, and lone-surrogate characters across rendered fields and preserves line breaks and blank fallbacks', () => {
    const highLone = String.fromCharCode(0xd800);
    const html = renderView({
      kind: 'ok',
      page: makePage({
        title: `Họp\u202E\u200B\u0007 tuần${highLone}`,
        orgName: 'Hoa\u2066 Mai\u008F\uFEFF',
        summary: 'Dòng 1\u202E\u0007\r\nDòng 2\u200B',
        decisions: ['Quyết định\u202E 1\nChi tiết\u0000', '\u200B\u202E  '],
        actionItems: [
          { text: 'Việc\u200D cần\u0007 làm\nBước 2', due: 'thứ\u202E sáu\u200B' },
          { text: '\u200B\u202E\u0007  ', due: '2026-11-28' },
          { text: 'Không có hạn hợp lệ', due: '\u200B\u202E  ' },
        ],
      }),
    });
    expect(html).toContain('>Họp tuần</h1>');
    expect(html).toContain('Biên bản do Hoa Mai chia sẻ');
    expect(html).toContain('Dòng 1\nDòng 2');
    expect(html).toContain('Quyết định 1\nChi tiết');
    expect(html).toContain('Việc cần làm\nBước 2');
    expect(html).toContain('Hạn: thứ sáu');
    expect(html).toContain('Không có hạn hợp lệ');
    expect(html.match(/Hạn:/g)).toHaveLength(1);
    expect(html.match(/data-testid="minutes-action"/g)).toHaveLength(2);
    expect(html).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\u034F\u180E]/u);

    // Blank fallbacks when fields contain only scrubbed characters.
    const blankHtml = renderView({
      kind: 'ok',
      page: makePage({
        title: '\u202E\u200B\u0007   ',
        orgName: '\u200B\uFEFF  ',
        summary: '\u202E\u0000  \n  ',
        decisions: ['\u200B  '],
        actionItems: [{ text: '\u202E\u0007 ', due: null }],
        leftOut: 0,
      }),
    });
    expect(blankHtml).toContain(`>${catalog('vi').minutesPage.untitled}</h1>`);
    expect(blankHtml).not.toContain('data-testid="minutes-shared-by"');
    expect(blankHtml).not.toContain('data-testid="minutes-summary"');
    expect(blankHtml).toContain(catalog('vi').minutesPage.noDecisions);
    expect(blankHtml).toContain(catalog('vi').minutesPage.noActions);
  });

  it('renders semantic a11y attributes for loading, rate-limited, error, and ok views with explicit type="button" and min-h-11 targets', () => {
    const assertButtonAttrs = (html: string) => {
      const tag = /<button\b[^>]*>/.exec(html)?.[0] ?? '';
      expect(tag).toContain('type="button"');
      expect(tag).toContain('min-h-11');
    };

    const loading = renderView({ kind: 'loading' });
    expect(loading).toContain('data-testid="minutes-loading"');
    expect(loading).toContain('role="status"');
    expect(loading).toContain('aria-live="polite"');
    expect(loading).toContain('aria-busy="true"');

    const rateLimited = renderView({ kind: 'rateLimited' }, 'vi', () => undefined);
    expect(rateLimited).toContain('role="alert" data-testid="minutes-rate-limited"');
    expect(rateLimited.match(/role="alert"/g)).toHaveLength(1);
    assertButtonAttrs(rateLimited);

    const error = renderView({ kind: 'error' }, 'vi', () => undefined);
    expect(error).toContain('role="alert" data-testid="minutes-error"');
    expect(error.match(/role="alert"/g)).toHaveLength(1);
    assertButtonAttrs(error);

    const ok = renderView({ kind: 'ok', page: makePage() });
    assertButtonAttrs(ok);
  });

  it('keeps SSR renderToStaticMarkup seeded-cache rendering intact for MinutesPublicPage', () => {
    const hadWindow = 'window' in globalThis;
    const savedWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      location: { hash: `#${TOKEN_A}` },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
    try {
      const qc = new QueryClient();
      qc.setQueryData(['minutes-page', TOKEN_A], makePage({ title: 'Seeded SSR Minutes' }));
      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MinutesPublicPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
      expect(html).toContain('Seeded SSR Minutes');
      expect(qc.getQueryData(['minutes-page', TOKEN_A])).toBeDefined();
    } finally {
      if (hadWindow) {
        (globalThis as Record<string, unknown>).window = savedWindow;
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
    }
  });
});

describe('MinutesPublicPage mounted hardening: AbortSignal, cache purge, retry lock, and print guard (#11082)', () => {
  const domHarness = createScopedDomHarness();
  let body: FakeDomNode;
  let queryClient: QueryClient;
  let hashListeners: Set<() => void>;
  let savedFetch: typeof globalThis.fetch;
  let hadLocation = false;
  let savedLocation: unknown;
  let hadPrint = false;
  let savedPrint: unknown;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false },
      },
    });
    savedFetch = globalThis.fetch;
    hadLocation = 'location' in globalThis;
    savedLocation = (globalThis as Record<string, unknown>).location;
    hadPrint = 'print' in globalThis;
    savedPrint = (globalThis as Record<string, unknown>).print;

    body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    (globalThis as Record<string, unknown>).location = { hash: `#${TOKEN_A}` };

    hashListeners = new Set();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = ((type: string, fn: unknown, options?: unknown) => {
      if (type === 'hashchange' && typeof fn === 'function') {
        hashListeners.add(fn as () => void);
      }
      return (origAdd as (t: string, f: unknown, o?: unknown) => void)(type, fn, options);
    }) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = ((type: string, fn: unknown, options?: unknown) => {
      if (type === 'hashchange' && typeof fn === 'function') {
        hashListeners.delete(fn as () => void);
      }
      return (origRemove as (t: string, f: unknown, o?: unknown) => void)(type, fn, options);
    }) as typeof globalThis.removeEventListener;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    globalThis.fetch = savedFetch;
    if (hadLocation) {
      (globalThis as Record<string, unknown>).location = savedLocation;
    } else {
      delete (globalThis as Record<string, unknown>).location;
    }
    if (hadPrint) {
      (globalThis as Record<string, unknown>).print = savedPrint;
    } else {
      delete (globalThis as Record<string, unknown>).print;
    }
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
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
            <QueryClientProvider client={queryClient}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
          await flushAsync();
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
          await flushAsync();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  async function switchHash(nextHash: string): Promise<void> {
    (globalThis as unknown as { location: { hash: string } }).location.hash = nextHash;
    await act(async () => {
      for (const listener of Array.from(hashListeners)) {
        listener();
      }
      await flushAsync();
    });
  }

  it('forwards AbortSignal to fetch, aborts on token switch and unmount, configures gcTime: 0, and purges prior cache entries', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const deferredA = createDeferred<Response>();
    const deferredB = createDeferred<Response>();
    let callIdx = 0;

    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      callIdx += 1;
      return callIdx === 1 ? deferredA.promise : deferredB.promise;
    }) as unknown as typeof fetch;

    // Unrelated query entry must survive minutes-page cache purging.
    queryClient.setQueryData(['unrelated', 'keep'], { ok: true });

    const mounted = mount(<MinutesPublicPage />);
    await mounted.render();

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);

    const queryA = queryClient.getQueryCache().find({ queryKey: ['minutes-page', TOKEN_A], exact: true });
    expect(queryA?.gcTime).toBe(0);

    // Resolve TOKEN_A so it is cached, then switch hash to TOKEN_B.
    await act(async () => {
      deferredA.resolve(jsonResponse(200, makePage({ title: 'Minutes A' })));
      await flushAsync();
    });
    expect(queryClient.getQueryData(['minutes-page', TOKEN_A])).toBeDefined();

    await switchHash(`#${TOKEN_B}`);

    // Prior TOKEN_A cache entry is purged immediately on token switch; unrelated entry remains.
    expect(queryClient.getQueryCache().find({ queryKey: ['minutes-page', TOKEN_A], exact: true })).toBeUndefined();
    expect(queryClient.getQueryData(['unrelated', 'keep'])).toEqual({ ok: true });
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(signals[1]?.aborted).toBe(false);

    // Unmounting while TOKEN_B is in flight aborts its signal and purges all minutes-page cache entries.
    await mounted.unmount();
    expect(signals[1]?.aborted).toBe(true);
    expect(queryClient.getQueryCache().findAll({ queryKey: ['minutes-page'] })).toHaveLength(0);
    expect(queryClient.getQueryData(['unrelated', 'keep'])).toEqual({ ok: true });
  });

  it('aborts an in-flight request when switching tokens and purges cache when navigating to an invalid hash', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const deferredA = createDeferred<Response>();
    const deferredB = createDeferred<Response>();

    globalThis.fetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return signals.length === 1 ? deferredA.promise : deferredB.promise;
    }) as unknown as typeof fetch;

    const mounted = mount(<MinutesPublicPage />);
    await mounted.render();
    expect(signals[0]?.aborted).toBe(false);

    // Switch while TOKEN_A is still in flight -> signal A aborts immediately.
    await switchHash(`#${TOKEN_B}`);
    expect(signals[0]?.aborted).toBe(true);

    // Resolve TOKEN_B, then switch to an invalid hash -> TOKEN_B cache is purged.
    await act(async () => {
      deferredB.resolve(jsonResponse(200, makePage({ title: 'Minutes B' })));
      await flushAsync();
    });
    expect(queryClient.getQueryData(['minutes-page', TOKEN_B])).toBeDefined();

    await switchHash('#invalid-hash');
    expect(queryClient.getQueryCache().findAll({ queryKey: ['minutes-page'] })).toHaveLength(0);
    expect(mounted.container.querySelector('[data-testid="minutes-invalid"]')).not.toBeNull();
  });

  it('guards Retry with a synchronous ref lock so rapid double-clicks trigger at most one POST /api/minutes/view refetch', async () => {
    const retryDeferred = createDeferred<Response>();
    let fetchCount = 0;

    globalThis.fetch = vi.fn(() => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return Promise.resolve(jsonResponse(500, { code: 'INTERNAL_ERROR' }));
      }
      if (fetchCount === 2) {
        return retryDeferred.promise;
      }
      return Promise.resolve(jsonResponse(200, makePage({ title: 'Loaded after retry' })));
    }) as unknown as typeof fetch;

    const mounted = mount(<MinutesPublicPage />);
    await mounted.render();
    expect(fetchCount).toBe(1);

    const errorContainer = mounted.container.querySelector('[data-testid="minutes-error"]');
    expect(errorContainer).not.toBeNull();
    expect(errorContainer?.getAttribute('role')).toBe('alert');
    const retryButton = errorContainer?.querySelector('button');
    expect(retryButton).not.toBeNull();
    expect(retryButton?.getAttribute('type')).toBe('button');

    // Rapid double-click synchronously inside one act before React commits the fetching re-render.
    await act(async () => {
      clickNode(retryButton);
      clickNode(retryButton);
      clickNode(retryButton);
      await flushAsync();
    });

    // At most one refetch was fired despite three rapid clicks.
    expect(fetchCount).toBe(2);

    // Resolve retry with 429 rate-limited so the lock releases and a subsequent retry works.
    await act(async () => {
      retryDeferred.resolve(jsonResponse(429, { code: 'RATE_LIMITED' }));
      await flushAsync();
    });

    const rateLimitedContainer = mounted.container.querySelector('[data-testid="minutes-rate-limited"]');
    expect(rateLimitedContainer).not.toBeNull();
    expect(rateLimitedContainer?.getAttribute('role')).toBe('alert');
    const retryAfter429 = rateLimitedContainer?.querySelector('button');
    expect(retryAfter429).not.toBeNull();

    await act(async () => {
      clickNode(retryAfter429);
      clickNode(retryAfter429);
      await flushAsync();
    });

    expect(fetchCount).toBe(3);
    expect(mounted.container.textContent).toContain('Loaded after retry');
  });

  it('guards Print button clicks when window.print is missing or throws, and calls it when available', async () => {
    delete (globalThis as Record<string, unknown>).print;
    const mounted = mount(<MinutesPageView view={{ kind: 'ok', page: makePage() }} />);
    await mounted.render();

    const printBtn = mounted.container.querySelector('button');
    expect(printBtn).not.toBeNull();
    expect(printBtn?.getAttribute('type')).toBe('button');
    expect(printBtn?.getAttribute('class')).toContain('min-h-11');

    // Missing window.print does not throw.
    expect(() => clickNode(printBtn)).not.toThrow();

    // Throwing window.print does not throw.
    (globalThis as Record<string, unknown>).print = () => {
      throw new Error('print blocked');
    };
    expect(() => clickNode(printBtn)).not.toThrow();

    // Working window.print is invoked once.
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    clickNode(printBtn);
    expect(printSpy).toHaveBeenCalledTimes(1);
  });
});
