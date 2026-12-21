// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for PreMeetingBriefCard and PreMeetingBriefSection (#11365):
// - Org/scope switching resets notice, per-card pending/error state, retry state, and mutation state
// - Monotonic scope epoch + mountedRef + cacheEpoch fencing blocks late responses from prior org/record/unmount
// - Per-card synchronous Set<string> submit lock (busyIdsRef) + isolated pending/error maps
// - Query error recovery with role="alert" and synchronously locked 44px Retry button
// - Strict Gregorian date/ISO timestamp validation, decimal-string money validation, safe non-negative int clamping,
//   nullish facts/recentActivity guards, Unicode NFC/BiDi/control/surrogate/filler sanitization, and route param validation
// - AI-off deterministic fallback, zero "Hỏi Dy" / coworker chat triggers, zero native title=, 44px targets, and ARIA
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type PreMeetingBriefItem } from '@ludy/kernel-contract';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const BRIEF_1_ID = '30000000-0000-4000-8000-000000000001';
const BRIEF_2_ID = '30000000-0000-4000-8000-000000000002';
const PARTY_1_ID = '30000000-0000-4000-8000-000000000011';
const PARTY_2_ID = '30000000-0000-4000-8000-000000000012';
const DEAL_1_ID = '30000000-0000-4000-8000-000000000021';
const DEAL_2_ID = '30000000-0000-4000-8000-000000000022';
const MEETING_1_ID = '30000000-0000-4000-8000-000000000031';
const MEETING_2_ID = '30000000-0000-4000-8000-000000000032';
const BOOKING_1_ID = '30000000-0000-4000-8000-000000000041';
const BOOKING_2_ID = '30000000-0000-4000-8000-000000000042';
const QUOTE_1_ID = '30000000-0000-4000-8000-000000000051';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  liveOrgSlug: 'org-a' as string | null,
  listCalls: [] as Array<Record<string, unknown>>,
  listImpl: null as null | ((input: Record<string, unknown>) => Promise<{ items: PreMeetingBriefItem[] }>),
  ackCalls: [] as Array<{ briefId: string }>,
  ackImpl: null as null | ((input: { briefId: string }) => Promise<{ id: string; status: 'acknowledged'; decidedAt: string }>),
  dismissCalls: [] as Array<{ briefId: string }>,
  dismissImpl: null as null | ((input: { briefId: string }) => Promise<{ id: string; status: 'dismissed'; decidedAt: string }>),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['crm', 'meetings'] }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      let href = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      if (search && Object.keys(search).length > 0) {
        const qs = new URLSearchParams(search).toString();
        href = `${href}?${qs}`;
      }
      return createElement('a', { href, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (args?: { input?: Record<string, unknown> }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: async () => {
              const input = args?.input ?? {};
              if (route === 'crm.preMeetingBriefs.list') {
                state.listCalls.push(input);
                if (state.listImpl) return state.listImpl(input);
                return { items: [] };
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationKey: path,
            mutationFn: async (input: { briefId: string }) => {
              if (route === 'crm.preMeetingBriefs.acknowledge') {
                state.ackCalls.push(input);
                if (state.ackImpl) return state.ackImpl(input);
                return { id: input.briefId, status: 'acknowledged' as const, decidedAt: '2026-12-20T01:00:00.000Z' };
              }
              if (route === 'crm.preMeetingBriefs.dismiss') {
                state.dismissCalls.push(input);
                if (state.dismissImpl) return state.dismissImpl(input);
                return { id: input.briefId, status: 'dismissed' as const, decidedAt: '2026-12-20T01:00:00.000Z' };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    client: makeApi([]),
    orpc: makeApi([]),
    queryClient: state.client,
    getCurrentOrg: () => state.liveOrgSlug,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err ?? '')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const {
  PreMeetingBriefCard,
  PreMeetingBriefSection,
  clampSafeBriefInt,
  formatSafePreMeetingDate,
  formatSafePreMeetingDateTime,
  formatSafePreMeetingMoney,
  sanitizePreMeetingBriefText,
} = await import('../src/components/pre-meeting-brief-card.tsx');

function sampleBrief(overrides: Partial<PreMeetingBriefItem> = {}): PreMeetingBriefItem {
  return {
    id: BRIEF_1_ID,
    targetKind: 'meeting',
    targetId: MEETING_1_ID,
    targetStartsAt: '2026-12-19T03:00:00.000Z',
    partyId: PARTY_1_ID,
    partyName: 'Công ty Ánh Dương',
    dealId: DEAL_1_ID,
    dealTitle: 'Triển khai ERP',
    status: 'pending',
    origin: 'fallback',
    tainted: false,
    summary: 'Tóm tắt bối cảnh cơ hội trước buổi họp.',
    points: ['Xác nhận phạm vi triển khai quý 1', 'Kiểm tra tiến độ báo giá mới nhất'],
    facts: {
      openDealsCount: 2,
      deals: [
        {
          id: DEAL_1_ID,
          title: 'Triển khai ERP',
          stage: 'Báo giá',
          amount: '50000000',
          expectedClose: '2026-12-30',
        },
      ],
      openNextStepsCount: 1,
      nextStepReasons: ['no_activity'],
      latestQuote: {
        id: QUOTE_1_ID,
        dealId: DEAL_1_ID,
        label: 'BG-2026-009',
        total: '50000000',
        status: 'sent',
        validUntil: '2026-12-25',
        expired: false,
      },
      recentActivity: { count: 4, lastOn: '2026-11-23' },
      quietCustomerAlert: { daysQuiet: 25, thresholdDays: 14 },
    },
    quietDays: 25,
    quietThresholdDays: 14,
    decidedBy: null,
    decidedAt: null,
    expiresAt: '2026-12-20T03:00:00.000Z',
    createdAt: '2026-12-18T02:00:00.000Z',
    ...overrides,
  };
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        <I18nProvider>{node}</I18nProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function wrapMounted(node: ReactNode, locale: 'vi' | 'en' = 'vi'): ReactNode {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        <I18nProvider>{node}</I18nProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode | null) {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe('PreMeetingBriefCard & PreMeetingBriefSection hardening (#11365)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    state.client.clear();
    state.liveOrgSlug = 'org-a';
    state.listCalls = [];
    state.listImpl = null;
    state.ackCalls = [];
    state.ackImpl = null;
    state.dismissCalls = [];
    state.dismissImpl = null;
    dom.installScopedDom();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await dom.teardownScopedDom();
  });

  describe('pure hygiene helpers', () => {
    it('normalizes Vietnamese NFD to NFC and strips controls, BiDi overrides, fillers, and lone surrogates', () => {
      // Reversed \uDC00\uD800 ensures both are genuinely lone UTF-16 surrogates (not a valid pair).
      const dirty =
        'Co\u0302ng\u0007 ty \u202eA\u0301nh\u2066 \u200bDu\u031bo\u031bng\u007f\u009f\uDC00\uD800\u3164\ufeff\t\n  123';
      expect(sanitizePreMeetingBriefText(dirty)).toBe('Công ty Ánh Dương 123');
      expect(sanitizePreMeetingBriefText('\u200b\u202e\u3164\u00ad\u034f\r\n ')).toBe('');
      expect(sanitizePreMeetingBriefText(null)).toBe('');
      expect(sanitizePreMeetingBriefText(123)).toBe('');
      // Preserves valid surrogate pair emoji while stripping lone surrogates.
      expect(sanitizePreMeetingBriefText('Ok \uD83D\uDE00 \uD800')).toBe('Ok \uD83D\uDE00');
    });

    it('validates strict Gregorian calendar dates and ISO timestamps before formatting', () => {
      const dateSpy = vi.fn((iso: string) => `date:${iso}`);
      const dtSpy = vi.fn((iso: string) => `dt:${iso}`);

      expect(formatSafePreMeetingDate('2024-02-29', dateSpy)).toBe('date:2024-02-29');
      expect(formatSafePreMeetingDate('2026-11-23', dateSpy)).toBe('date:2026-11-23');
      expect(formatSafePreMeetingDate('2026-02-29', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('2026-02-30', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('2026-04-31', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('2026-13-01', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('0000-01-01', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('2026-11-23garbage', dateSpy)).toBeNull();
      expect(formatSafePreMeetingDate('not-a-date', dateSpy)).toBeNull();
      expect(dateSpy).toHaveBeenCalledTimes(2);

      expect(formatSafePreMeetingDateTime('2026-12-19T03:00:00.000Z', dtSpy)).toBe('dt:2026-12-19T03:00:00.000Z');
      expect(formatSafePreMeetingDateTime('2026-12-19T10:00:00+07:00', dtSpy)).toBe('dt:2026-12-19T10:00:00+07:00');
      expect(formatSafePreMeetingDateTime('2026-02-30T10:00:00Z', dtSpy)).toBeNull();
      expect(formatSafePreMeetingDateTime('2026-12-19T25:00:00Z', dtSpy)).toBeNull();
      expect(formatSafePreMeetingDateTime('2026-12-19T10:60:00Z', dtSpy)).toBeNull();
      expect(formatSafePreMeetingDateTime('2026-12-19T10:00:60Z', dtSpy)).toBeNull();
      expect(formatSafePreMeetingDateTime('2026-12-19T10:00:00+25:00', dtSpy)).toBeNull();
      expect(formatSafePreMeetingDateTime('not-a-timestamp', dtSpy)).toBeNull();
      expect(dtSpy).toHaveBeenCalledTimes(2);

      // Guards formatter throwing RangeError or returning "Invalid Date".
      expect(
        formatSafePreMeetingDateTime('2026-12-19T03:00:00.000Z', () => {
          throw new RangeError('Invalid time value');
        }),
      ).toBeNull();
      expect(formatSafePreMeetingDateTime('2026-12-19T03:00:00.000Z', () => 'Invalid Date')).toBeNull();
    });

    it('validates decimal strings before money formatting and clamps numeric counts safely', () => {
      const moneySpy = vi.fn((dec: string) => `${dec} VND`);

      expect(formatSafePreMeetingMoney('50000000', moneySpy)).toBe('50000000 VND');
      expect(formatSafePreMeetingMoney('12500.50', moneySpy)).toBe('12500.50 VND');
      expect(formatSafePreMeetingMoney('-100.25', moneySpy)).toBe('-100.25 VND');
      expect(formatSafePreMeetingMoney('NaN', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney('Infinity', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney('1e9', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney('50,000', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney('abc', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney('', moneySpy)).toBeNull();
      expect(formatSafePreMeetingMoney(50000000, moneySpy)).toBeNull();
      expect(moneySpy).toHaveBeenCalledTimes(3);

      expect(clampSafeBriefInt(4)).toBe(4);
      expect(clampSafeBriefInt(4.9)).toBe(4);
      expect(clampSafeBriefInt(0)).toBe(0);
      expect(clampSafeBriefInt(-7)).toBe(0);
      expect(clampSafeBriefInt(Number.NaN)).toBe(0);
      expect(clampSafeBriefInt(Number.POSITIVE_INFINITY)).toBe(0);
      expect(clampSafeBriefInt(undefined)).toBe(0);
    });
  });

  describe('PreMeetingBriefCard rendering hygiene, AI-off fallback, and a11y', () => {
    it('sanitizes malformed payload fields, omits empty points block, rejects invalid dates/money/links, and renders zero NaN or Invalid Date', () => {
      const malformed = sampleBrief({
        origin: 'unexpected' as unknown as PreMeetingBriefItem['origin'],
        targetKind: 'meeting',
        targetId: '../bad/id',
        targetStartsAt: '2026-02-30T99:00:00Z',
        dealId: '  ',
        partyName: 'Co\u0302ng ty \u202eMinh\u0000 \uD800Pha\u0301t',
        summary: 'To\u0301m ta\u0306\u0301t \u200b\u202e\u0007an toa\u0300n',
        points: ['   ', '\u200b\u202e\u3164\ufeff', '\r\n\t'],
        quietDays: Number.NaN,
        quietThresholdDays: Number.POSITIVE_INFINITY,
        facts: {
          openDealsCount: Number.NaN,
          deals: [],
          openNextStepsCount: -4,
          nextStepReasons: [],
          latestQuote: {
            id: QUOTE_1_ID,
            dealId: DEAL_1_ID,
            label: 'BG-\u202e2026\u0007',
            total: 'NaN',
            status: 'sent',
            validUntil: '2026-12-25',
            expired: false,
          },
          recentActivity: {
            count: Number.POSITIVE_INFINITY,
            lastOn: '2026-02-29',
          },
          quietCustomerAlert: null,
        },
      });

      const html = renderHtml(
        <PreMeetingBriefCard
          brief={malformed}
          slug=" ../evil "
          canEdit
          onAcknowledge={() => {}}
          onDismiss={() => {}}
        />,
        'vi',
      );

      // Clean NFC text, zero BiDi/control/surrogate chars.
      expect(html).toContain('Công ty Minh Phát');
      expect(html).not.toContain('\u202e');
      expect(html).not.toContain('\u0007');
      expect(html).not.toContain('\u200b');
      // Fails closed to deterministic AI-off fallback origin.
      expect(html).toContain('data-origin="fallback"');
      expect(html).toContain('Tóm tắt dữ liệu');
      // Points block completely omitted when no visible points remain.
      expect(html).not.toContain('data-testid="pre-meeting-brief-points"');
      expect(html).not.toContain('Điểm cần trao đổi');
      // Zero Invalid Date, zero NaN, zero Infinity, zero quiet alert on non-finite quietDays.
      expect(html).not.toContain('Invalid Date');
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
      expect(html).not.toContain('data-testid="pre-meeting-brief-quiet-alert"');
      // Quote renders sanitized label without broken "· NaN".
      expect(html).toContain('BG-2026');
      expect(html).not.toContain('BG-2026 ·');
      // Malformed slug/dealId/targetId produce zero broken links.
      expect(html).not.toContain('data-testid="pre-meeting-brief-open-deal"');
      expect(html).not.toContain('data-testid="pre-meeting-brief-open-meeting"');
      expect(html).not.toContain('data-testid="pre-meeting-brief-open-booking"');
      // Zero coworker chat triggers, zero native title attributes.
      expect(html).not.toContain('Hỏi Dy');
      expect(html).not.toContain('Ask Dy');
      expect(html).not.toMatch(/\stitle="/);
    });

    it('handles nullish facts and recentActivity without crashing and trims valid link params', () => {
      const nullFactsBrief = {
        ...sampleBrief({
          targetKind: 'meeting',
          targetId: `  ${MEETING_1_ID}  `,
          dealId: `  ${DEAL_1_ID}  `,
          quietDays: -3,
          quietThresholdDays: Number.NaN,
        }),
        facts: null,
      } as unknown as PreMeetingBriefItem;

      const html = renderHtml(
        <PreMeetingBriefCard
          brief={nullFactsBrief}
          slug="  demo-org  "
          canEdit
          onAcknowledge={() => {}}
          onDismiss={() => {}}
        />,
        'vi',
      );

      expect(html).toContain('data-testid="pre-meeting-brief-facts"');
      expect(html).toContain('Im lặng 0 ngày (ngưỡng 0 ngày)');
      expect(html).not.toContain('NaN');
      expect(html).toContain(`href="/demo-org/deals?deal=${DEAL_1_ID}"`);
      expect(html).toContain(`href="/demo-org/meetings/${MEETING_1_ID}"`);
      expect(html).toContain('max-md:min-h-11 max-md:min-w-11');
    });

    it('attaches aria-busy and unique per-card aria-describedby referencing each card heading context', async () => {
      const briefA = sampleBrief({ id: BRIEF_1_ID, partyName: 'Công ty Alpha' });
      const briefB = sampleBrief({ id: BRIEF_2_ID, partyId: PARTY_2_ID, partyName: 'Công ty Beta' });

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const acked: string[] = [];
      await act(async () => {
        root.render(
          wrapMounted(
            <div>
              <PreMeetingBriefCard
                brief={briefA}
                slug="org-a"
                canEdit
                busy
                onAcknowledge={(id) => acked.push(id)}
                onDismiss={() => {}}
              />
              <PreMeetingBriefCard
                brief={briefB}
                slug="org-a"
                canEdit
                busy={false}
                onAcknowledge={(id) => acked.push(id)}
                onDismiss={() => {}}
              />
            </div>,
          ),
        );
      });

      const cards = container.querySelectorAll('[data-testid="pre-meeting-brief-card"]');
      expect(cards).toHaveLength(2);

      const ackA = cards[0]!.querySelector('[data-testid="pre-meeting-brief-acknowledge"]');
      const dismissA = cards[0]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]');
      const ackB = cards[1]!.querySelector('[data-testid="pre-meeting-brief-acknowledge"]');
      const dismissB = cards[1]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]');

      expect(ackA?.getAttribute('aria-busy')).toBe('true');
      expect(dismissA?.getAttribute('aria-busy')).toBe('true');
      expect(ackA?.disabled).toBe(true);
      expect(ackB?.getAttribute('aria-busy')).toBeNull();
      expect(dismissB?.getAttribute('aria-busy')).toBeNull();

      const descA = ackA?.getAttribute('aria-describedby') ?? '';
      const descB = ackB?.getAttribute('aria-describedby') ?? '';
      expect(descA).not.toBe('');
      expect(descB).not.toBe('');
      expect(descA).not.toBe(descB);
      expect(dismissA?.getAttribute('aria-describedby')).toBe(descA);
      expect(dismissB?.getAttribute('aria-describedby')).toBe(descB);

      const headingElA = document.getElementById(descA);
      const headingElB = document.getElementById(descB);
      expect(headingElA?.textContent).toContain('Công ty Alpha');
      expect(headingElB?.textContent).toContain('Công ty Beta');

      // Busy card ignores clicks; non-busy card fires callback.
      await act(async () => {
        clickNode(ackA);
        clickNode(ackB);
      });
      expect(acked).toEqual([BRIEF_2_ID]);

      // When a card has an error, aria-describedby references both heading context and error alert IDs.
      await act(async () => {
        root.render(
          wrapMounted(
            <PreMeetingBriefCard
              brief={briefA}
              slug="org-a"
              canEdit
              error={new Error('Lỗi lưu tạm')}
              onAcknowledge={() => {}}
              onDismiss={() => {}}
            />,
          ),
        );
      });
      const errAck = container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]');
      const errIds = (errAck?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      expect(errIds).toHaveLength(2);
      expect(document.getElementById(errIds[0]!)?.textContent).toContain('Công ty Alpha');
      expect(document.getElementById(errIds[1]!)?.textContent).toContain('Lỗi lưu tạm');
    });
  });

  describe('PreMeetingBriefSection submit locks, per-card isolation, scope fencing, and error recovery', () => {
    it('blocks rapid double-clicks synchronously and isolates pending/error state per card', async () => {
      const briefA = sampleBrief({ id: BRIEF_1_ID, partyName: 'Công ty Alpha' });
      const briefB = sampleBrief({ id: BRIEF_2_ID, partyId: PARTY_2_ID, partyName: 'Công ty Beta' });
      const deferredA = createDeferred<{ id: string; status: 'acknowledged'; decidedAt: string }>();
      const deferredB = createDeferred<{ id: string; status: 'dismissed'; decidedAt: string }>();

      state.listImpl = async () => ({ items: [briefA, briefB] });
      state.ackImpl = async () => deferredA.promise;
      state.dismissImpl = async () => deferredB.promise;

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-a" dealId={DEAL_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelectorAll('[data-testid="pre-meeting-brief-card"]').length === 2);

      const cards = container.querySelectorAll('[data-testid="pre-meeting-brief-card"]');
      const ackA = cards[0]!.querySelector('[data-testid="pre-meeting-brief-acknowledge"]');
      const dismissA = cards[0]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]');
      const dismissB = cards[1]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]');

      // Rapid double-click on Card A (Ack + Ack + Dismiss in same tick) fires only once.
      await act(async () => {
        clickNode(ackA);
        clickNode(ackA);
        clickNode(dismissA);
      });
      expect(state.ackCalls).toEqual([{ briefId: BRIEF_1_ID }]);
      expect(state.dismissCalls).toEqual([]);

      // Acting on Card B concurrently works independently without clobbering Card A's spinner.
      await act(async () => {
        clickNode(dismissB);
        clickNode(dismissB);
      });
      expect(state.dismissCalls).toEqual([{ briefId: BRIEF_2_ID }]);

      const cardsWhilePending = container.querySelectorAll('[data-testid="pre-meeting-brief-card"]');
      expect(
        cardsWhilePending[0]!.querySelector('[data-testid="pre-meeting-brief-acknowledge"]')?.getAttribute('aria-busy'),
      ).toBe('true');
      expect(
        cardsWhilePending[1]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]')?.getAttribute('aria-busy'),
      ).toBe('true');

      // Card A rejects: only Card A shows an error alert; Card B remains pending with no error.
      await act(async () => {
        deferredA.reject(new Error('Không thể cập nhật thẻ Alpha'));
        await flushMicrotasks();
      });

      const cardsAfterAFail = container.querySelectorAll('[data-testid="pre-meeting-brief-card"]');
      expect(cardsAfterAFail[0]!.querySelector('[role="alert"]')?.textContent).toContain('Không thể cập nhật thẻ Alpha');
      expect(
        cardsAfterAFail[0]!.querySelector('[data-testid="pre-meeting-brief-acknowledge"]')?.getAttribute('aria-busy'),
      ).toBeNull();
      expect(cardsAfterAFail[1]!.querySelector('[role="alert"]')).toBeNull();
      expect(
        cardsAfterAFail[1]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]')?.getAttribute('aria-busy'),
      ).toBe('true');

      // Card B resolves: notice appears, Card B clears busy, Card A's error remains intact.
      await act(async () => {
        deferredB.resolve({ id: BRIEF_2_ID, status: 'dismissed', decidedAt: '2026-12-20T01:00:00.000Z' });
        await flushMicrotasks();
      });

      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')?.textContent).toContain('Đã bỏ qua');
      const cardsAfterBDone = container.querySelectorAll('[data-testid="pre-meeting-brief-card"]');
      expect(cardsAfterBDone[0]!.querySelector('[role="alert"]')?.textContent).toContain('Không thể cập nhật thẻ Alpha');
      expect(
        cardsAfterBDone[1]!.querySelector('[data-testid="pre-meeting-brief-dismiss"]')?.getAttribute('aria-busy'),
      ).toBeNull();
    });

    it('clears notice and per-card errors and fences late mutation callbacks across org/record/canEdit switches', async () => {
      const briefA = sampleBrief({ id: BRIEF_1_ID, partyName: 'Công ty Org A' });
      const briefB = sampleBrief({ id: BRIEF_2_ID, partyId: PARTY_2_ID, partyName: 'Công ty Org B' });
      let currentDeferred = createDeferred<{ id: string; status: 'acknowledged'; decidedAt: string }>();

      state.listImpl = async (input) => {
        if (input.dealId === DEAL_2_ID || input.meetingId === MEETING_2_ID || input.bookingId === BOOKING_2_ID) {
          return { items: [briefB] };
        }
        return { items: [briefA] };
      };
      state.ackImpl = async () => currentDeferred.promise;

      const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      // 1) Mount in org-a / DEAL_1_ID, trigger an error, then switch slug to org-b.
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-a" dealId={DEAL_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]') !== null);

      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      await act(async () => {
        currentDeferred.reject(new Error('Lỗi cũ từ org-a'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Lỗi cũ từ org-a');

      // Start a second in-flight ack in org-a before switching org to org-b.
      currentDeferred = createDeferred();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      invalidateSpy.mockClear();

      // Pre-populate org-b cache so PreMeetingBriefList stays mounted in place across the real org switch.
      state.client.setQueryData(
        ['crm', 'preMeetingBriefs', 'list', { dealId: DEAL_1_ID, status: 'pending', limit: 10 }, { org: 'org-b' }],
        { items: [briefB] },
      );

      // Simulate real org switch to org-b (liveOrgSlug + slug prop): error clears immediately,
      // and late org-a success is fenced (no notice, no cross-org invalidation).
      state.liveOrgSlug = 'org-b';
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" dealId={DEAL_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-card"]') !== null);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();
      expect(container.querySelector('[data-testid="pre-meeting-brief-card"]')?.textContent).toContain('Công ty Org B');

      await act(async () => {
        currentDeferred.resolve({ id: BRIEF_1_ID, status: 'acknowledged', decidedAt: '2026-12-20T01:00:00.000Z' });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();
      expect(invalidateSpy).not.toHaveBeenCalled();

      // 2) Succeed in org-b to show notice, then verify dealId, partyId, meetingId, bookingId, and canEdit switches clear it.
      const successDeferred = createDeferred<{ id: string; status: 'acknowledged'; decidedAt: string }>();
      state.ackImpl = async () => successDeferred.promise;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      await act(async () => {
        successDeferred.resolve({ id: BRIEF_1_ID, status: 'acknowledged', decidedAt: '2026-12-20T01:00:00.000Z' });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')?.textContent).toContain('Đã đánh dấu');

      // Switch dealId -> clears notice.
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" dealId={DEAL_2_ID} canEdit />));
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();

      // Start in-flight mutation on DEAL_2_ID, then toggle canEdit -> false; late rejection must be fenced.
      const failAfterReadOnly = createDeferred<{ id: string; status: 'acknowledged'; decidedAt: string }>();
      state.ackImpl = async () => failAfterReadOnly.promise;
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]') !== null);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" dealId={DEAL_2_ID} canEdit={false} />));
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]')).toBeNull();
      await act(async () => {
        failAfterReadOnly.reject(new Error('Lỗi trễ sau khi mất quyền sửa'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // Switch partyId, meetingId, and bookingId individually -> each clears notice on its own.
      const quickAck = async () => ({
        id: BRIEF_2_ID,
        status: 'acknowledged' as const,
        decidedAt: '2026-12-20T01:00:00.000Z',
      });
      state.ackImpl = quickAck;

      const triggerAckAndCheckNotice = async (props: {
        partyId?: string;
        meetingId?: string;
        bookingId?: string;
      }) => {
        await act(async () => {
          root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" {...props} canEdit />));
        });
        await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]') !== null);
        await act(async () => {
          clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
          await flushMicrotasks();
        });
        expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).not.toBeNull();
      };

      await triggerAckAndCheckNotice({ partyId: PARTY_1_ID });
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" partyId={PARTY_2_ID} canEdit />));
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();

      await triggerAckAndCheckNotice({ meetingId: MEETING_1_ID });
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" meetingId={MEETING_2_ID} canEdit />));
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();

      await triggerAckAndCheckNotice({ bookingId: BOOKING_1_ID });
      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-b" bookingId={BOOKING_2_ID} canEdit />));
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();
    });

    it('blocks list query when slug is explicitly blank or malformed', async () => {
      state.listImpl = async () => ({ items: [sampleBrief({ id: BRIEF_1_ID })] });

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="   " dealId={DEAL_1_ID} canEdit />));
        await flushMicrotasks();
      });
      expect(state.listCalls).toHaveLength(0);
      expect(container.querySelector('[data-testid="pre-meeting-brief-section"]')).toBeNull();

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="../evil" dealId={DEAL_1_ID} canEdit />));
        await flushMicrotasks();
      });
      expect(state.listCalls).toHaveLength(0);
      expect(container.querySelector('[data-testid="pre-meeting-brief-section"]')).toBeNull();
    });

    it('fences late callbacks after unmount and after cache epoch bump without wedging the card', async () => {
      const briefA = sampleBrief({ id: BRIEF_1_ID });
      let ackDeferred = createDeferred<{ id: string; status: 'acknowledged'; decidedAt: string }>();
      state.listImpl = async () => ({ items: [briefA] });
      state.ackImpl = async () => ackDeferred.promise;

      const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-a" dealId={DEAL_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]') !== null);

      // Bump cache epoch while mutation is in flight: onSuccess is fenced, lock still releases on settle.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      invalidateSpy.mockClear();
      bumpCacheEpoch(state.client);
      await act(async () => {
        ackDeferred.resolve({ id: BRIEF_1_ID, status: 'acknowledged', decidedAt: '2026-12-20T01:00:00.000Z' });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="pre-meeting-brief-status"]')).toBeNull();
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]')?.getAttribute('aria-busy'),
      ).toBeNull();

      // Unmount while staying in the same org: committed server write still invalidates the org cache
      // (avoiding a 60 s stale brief that returns 409) without mutating unmounted component state.
      ackDeferred = createDeferred();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
      });
      invalidateSpy.mockClear();
      await act(async () => {
        root.unmount();
      });
      dom.setMountedRoot(null);
      await act(async () => {
        ackDeferred.resolve({ id: BRIEF_1_ID, status: 'acknowledged', decidedAt: '2026-12-20T01:00:00.000Z' });
        await flushMicrotasks();
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(2);
    });

    it('invalidates stale brief list on 409 PRE_MEETING_BRIEF_ALREADY_DECIDED within the same org', async () => {
      const briefA = sampleBrief({ id: BRIEF_1_ID });
      state.listImpl = async () => ({ items: [briefA] });
      state.ackImpl = async () => {
        const conflict = Object.assign(new Error('Bản chuẩn bị đã được xử lý trước đó'), {
          code: 'PRE_MEETING_BRIEF_ALREADY_DECIDED',
        });
        throw conflict;
      };

      const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-a" dealId={DEAL_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]') !== null);
      invalidateSpy.mockClear();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]'));
        await flushMicrotasks();
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Bản chuẩn bị đã được xử lý trước đó');
      expect(invalidateSpy).toHaveBeenCalledTimes(2);
    });

    it('surfaces query.isError with role="alert", retains locked 44px retry UI during refetch, restores focus after failed retry, and recovers on success', async () => {
      const retryFailDeferred = createDeferred<{ items: PreMeetingBriefItem[] }>();
      const retrySuccessDeferred = createDeferred<{ items: PreMeetingBriefItem[] }>();
      let attempt = 0;
      state.listImpl = async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('Mất kết nối máy chủ tạm thời');
        if (attempt === 2) return retryFailDeferred.promise;
        return retrySuccessDeferred.promise;
      };

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      await act(async () => {
        root.render(wrapMounted(<PreMeetingBriefSection slug="org-a" meetingId={MEETING_1_ID} canEdit />));
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-error"]') !== null);

      const errorBox = container.querySelector('[data-testid="pre-meeting-brief-error"]');
      const alertNode = errorBox?.querySelector('[role="alert"]');
      const retryBtn = container.querySelector('[data-testid="pre-meeting-brief-retry"]');

      expect(alertNode?.textContent).toContain('Mất kết nối máy chủ tạm thời');
      expect(retryBtn).not.toBeNull();
      expect(retryBtn?.className).toContain('max-md:min-h-11');
      expect(retryBtn?.className).toContain('max-md:min-w-11');
      expect(state.listCalls).toHaveLength(1);

      // Rapid double-click on Retry keeps error box visible with locked busy button and fires at most one refetch.
      await act(async () => {
        clickNode(retryBtn);
        clickNode(retryBtn);
      });
      expect(state.listCalls).toHaveLength(2);
      expect(container.querySelector('[data-testid="pre-meeting-brief-error"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="pre-meeting-brief-retry"]')?.getAttribute('aria-busy')).toBe('true');
      expect(container.querySelector('[data-testid="pre-meeting-brief-retry"]')?.disabled).toBe(true);

      // First retry fails again -> button re-enables and regains keyboard focus.
      await act(async () => {
        retryFailDeferred.reject(new Error('Máy chủ vẫn đang bận'));
        await flushMicrotasks();
      });
      const retryBtnAfterFail = container.querySelector('[data-testid="pre-meeting-brief-retry"]');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Máy chủ vẫn đang bận');
      expect(retryBtnAfterFail?.disabled).toBe(false);
      expect(retryBtnAfterFail?.getAttribute('aria-busy')).toBeNull();
      expect(document.activeElement).toBe(retryBtnAfterFail);

      // Second retry resolves with brief -> error clears and card renders cleanly.
      await act(async () => {
        clickNode(retryBtnAfterFail);
      });
      expect(state.listCalls).toHaveLength(3);
      await act(async () => {
        retrySuccessDeferred.resolve({ items: [sampleBrief({ id: BRIEF_1_ID })] });
        await flushMicrotasks();
      });
      await waitForCondition(() => container.querySelector('[data-testid="pre-meeting-brief-card"]') !== null);

      expect(container.querySelector('[data-testid="pre-meeting-brief-error"]')).toBeNull();
      expect(container.querySelector('[data-testid="pre-meeting-brief-card"]')).not.toBeNull();
    });
  });
});
