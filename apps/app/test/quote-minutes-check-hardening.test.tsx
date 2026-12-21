// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM and pure unit hardening tests for QuoteMinutesCheck and QuoteMinutesCheckResult (#11168):
// 1. Cross-org (slug) and quote/version state isolation, zero-frame reset, and late in-flight response fencing.
// 2. Synchronous submittingRef Vy double-submit spend lock across rapid clicks, settle release, target reset, and AI-off/dirty guards.
// 3. Complete scoped quoteCheck.status (and ai.meter) cache invalidation on AI_BUDGET_EXHAUSTED, AI_STOPPED, QUOTE_CHECK_AUTO_DRAFT_OFF, and QUOTE_CHECK_NO_MINUTES.
// 4. Safe heldOn date validation, item.field allowlisting, canonical UUID meetingId & trimmed slug link gating, finite non-negative numeric guards, and stable citation identity keys.
// 5. Accessible aria-describedby wiring for dirtyHint with useId()-scoped unique IDs, >= 44px mobile touch targets, and AI-off focusable button parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteCheckAnswer, QuoteCheckDiscrepancy, QuoteCheckInput, QuoteCheckStatus } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const QUOTE_A = '44444444-4444-4444-8444-444444444401';
const QUOTE_B = '44444444-4444-4444-8444-444444444402';
const MEETING_A = '11111111-1111-4111-8111-111111111101';
const MEETING_B = '22222222-2222-4222-8222-222222222202';
const ITEM_1 = '33333333-3333-4333-8333-333333333301';

const EM_OR_EN_DASH = /[\u2014\u2013]/;

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const rpcState = vi.hoisted(() => ({
  moduleClient: null as unknown as QueryClient,
  scopedClient: null as unknown as QueryClient,
  slug: 'org-a',
  statusByQuote: new Map<string, QuoteCheckStatus | null>(),
  aiMeter: null as MockMeter | null,
  checkCalls: [] as QuoteCheckInput[],
  checkHandler: null as null | ((input: QuoteCheckInput) => Promise<QuoteCheckAnswer>),
  dateFormatter: null as null | ((value: string) => string),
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
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.quoteCheck.status') {
                  const quoteId = String(opts?.input?.quoteId ?? '');
                  return rpcState.statusByQuote.get(quoteId) ?? null;
                }
                if (route === 'ai.meter') {
                  return rpcState.aiMeter;
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.quoteCheck.check') {
              const typed = input as QuoteCheckInput;
              rpcState.checkCalls.push(typed);
              if (!rpcState.checkHandler) throw new Error('missing checkHandler');
              return rpcState.checkHandler(typed);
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
    date: (value: string) => (rpcState.dateFormatter ? rpcState.dateFormatter(value) : value),
    aiAmount: (value: string) => `${value} VND`,
    number: (value: number | bigint | string) => String(value),
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: rpcState.slug }),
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
        {
          href: (to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          ...rest,
        },
        children,
      ),
  };
});

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers event listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  QuoteMinutesCheck,
  QuoteMinutesCheckResult,
  discrepancyKey,
  extractQuoteCheckStatusErrorCode,
  quoteCheckFieldKey,
  safeCanonicalUuid,
  safeQuoteCheckCount,
  safeQuoteCheckDate,
  safeQuoteCheckEstimateTokens,
  safeQuoteCheckPositiveCount,
} = await import('../src/components/quote-minutes-check.tsx');

const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 25,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const statusOf = (quoteId: string, over: Partial<QuoteCheckStatus> = {}): QuoteCheckStatus => ({
  quoteId,
  available: true,
  enabled: true,
  reason: null,
  meetingCount: 2,
  estimate: { inputTokens: 1200, outputTokens: 600, cost: '2500' },
  ...over,
});

const sampleDiscrepancy = (over: Partial<QuoteCheckDiscrepancy> = {}): QuoteCheckDiscrepancy => ({
  field: 'line',
  lineNo: 1,
  quoteSnippet: '#1: Goi CRM | =10000000',
  citation: {
    kind: 'decision',
    meetingId: MEETING_A,
    heldOn: '2026-11-20',
    decisionIndex: 1,
    text: 'Chot giam gia 10% cho Goi CRM.',
  },
  why: 'Dong 1 chua giam gia 10% theo quyet dinh cuoc hop.',
  ...over,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('QuoteMinutesCheck pure hardening helpers (#11168)', () => {
  it('extractQuoteCheckStatusErrorCode detects all 4 status-invalidating codes and guards cyclic causes', () => {
    for (const code of ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'QUOTE_CHECK_AUTO_DRAFT_OFF', 'QUOTE_CHECK_NO_MINUTES'] as const) {
      expect(extractQuoteCheckStatusErrorCode(code)).toBe(code);
      expect(extractQuoteCheckStatusErrorCode({ code })).toBe(code);
      expect(extractQuoteCheckStatusErrorCode({ data: { code } })).toBe(code);
      expect(extractQuoteCheckStatusErrorCode(new Error(`RPC failed: ${code}`))).toBe(code);
      expect(extractQuoteCheckStatusErrorCode({ cause: { code } })).toBe(code);
    }

    const cyclic: Record<string, unknown> = { message: 'Transient timeout' };
    cyclic.cause = cyclic;
    expect(extractQuoteCheckStatusErrorCode(cyclic)).toBeNull();
    expect(extractQuoteCheckStatusErrorCode({ code: 'QUOTE_CHECK_TIMEOUT' })).toBeNull();
    expect(extractQuoteCheckStatusErrorCode({ code: 'QUOTE_CHECK_BUSY' })).toBeNull();
    expect(extractQuoteCheckStatusErrorCode(null)).toBeNull();
  });

  it('quoteCheckFieldKey allowlists known translation keys and rejects unknown or prototype keys', () => {
    expect(quoteCheckFieldKey('line')).toBe('line');
    expect(quoteCheckFieldKey('notes')).toBe('notes');
    expect(quoteCheckFieldKey('terms')).toBe('terms');
    expect(quoteCheckFieldKey('validUntil')).toBe('validUntil');
    expect(quoteCheckFieldKey('discount')).toBeNull();
    expect(quoteCheckFieldKey('__proto__')).toBeNull();
    expect(quoteCheckFieldKey('constructor')).toBeNull();
    expect(quoteCheckFieldKey('')).toBeNull();
    expect(quoteCheckFieldKey(null)).toBeNull();
    expect(quoteCheckFieldKey(42)).toBeNull();
  });

  it('safeCanonicalUuid normalizes canonical UUIDs and rejects malformed or path-traversal values', () => {
    expect(safeCanonicalUuid(MEETING_A)).toBe(MEETING_A);
    expect(safeCanonicalUuid(`  ${MEETING_A.toUpperCase()}  `)).toBe(MEETING_A);
    expect(safeCanonicalUuid('../other-org/meetings')).toBeNull();
    expect(safeCanonicalUuid(`${MEETING_A}/evil`)).toBeNull();
    expect(safeCanonicalUuid('not-a-uuid')).toBeNull();
    expect(safeCanonicalUuid('')).toBeNull();
    expect(safeCanonicalUuid(undefined)).toBeNull();
  });

  it('safeQuoteCheckDate validates Gregorian calendar days and catches formatter RangeErrors', () => {
    const basic = (iso: string) => `fmt:${iso}`;
    expect(safeQuoteCheckDate('2026-11-20', basic)).toBe('fmt:2026-11-20');
    expect(safeQuoteCheckDate('2024-02-29', basic)).toBe('fmt:2024-02-29');
    expect(safeQuoteCheckDate('2026-11-20T09:30:00.000Z', basic)).toBe('fmt:2026-11-20');
    expect(safeQuoteCheckDate('2026-02-30', basic)).toBe('');
    expect(safeQuoteCheckDate('2025-02-29', basic)).toBe('');
    expect(safeQuoteCheckDate('2026-99-99', basic)).toBe('');
    expect(safeQuoteCheckDate('not-a-date', basic)).toBe('');
    expect(safeQuoteCheckDate('', basic)).toBe('');
    expect(safeQuoteCheckDate(null, basic)).toBe('');
    expect(
      safeQuoteCheckDate('2026-11-20', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBe('');
    expect(safeQuoteCheckDate('2026-11-20', () => 'Invalid Date')).toBe('');
  });

  it('clamps/guards numeric displays and builds stable citation identity keys', () => {
    expect(safeQuoteCheckEstimateTokens({ inputTokens: 1200, outputTokens: 600, cost: null })).toBe(1800);
    expect(safeQuoteCheckEstimateTokens({ inputTokens: 0, outputTokens: 0, cost: null })).toBe(0);
    expect(safeQuoteCheckEstimateTokens({ inputTokens: Number.NaN, outputTokens: 600, cost: null })).toBeNull();
    expect(safeQuoteCheckEstimateTokens({ inputTokens: 1200, outputTokens: Number.POSITIVE_INFINITY, cost: null })).toBeNull();
    expect(safeQuoteCheckEstimateTokens({ inputTokens: -10, outputTokens: 600, cost: null })).toBeNull();
    expect(safeQuoteCheckEstimateTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE, cost: null })).toBeNull();
    expect(safeQuoteCheckEstimateTokens(null)).toBeNull();

    expect(safeQuoteCheckCount(3)).toBe(3);
    expect(safeQuoteCheckCount(2.9)).toBe(2);
    expect(safeQuoteCheckCount(-5)).toBe(0);
    expect(safeQuoteCheckCount(Number.NaN)).toBe(0);
    expect(safeQuoteCheckCount(Number.POSITIVE_INFINITY)).toBe(0);

    expect(safeQuoteCheckPositiveCount(4)).toBe(4);
    expect(safeQuoteCheckPositiveCount(0)).toBeNull();
    expect(safeQuoteCheckPositiveCount(-2)).toBeNull();
    expect(safeQuoteCheckPositiveCount(Number.NaN)).toBeNull();
    expect(safeQuoteCheckPositiveCount(Number.POSITIVE_INFINITY)).toBeNull();

    const decKey = discrepancyKey(sampleDiscrepancy());
    expect(decKey).toBe(`line:1:decision:${MEETING_A}:1`);
    expect(discrepancyKey(sampleDiscrepancy(), 1)).toBe(`line:1:decision:${MEETING_A}:1:1`);
    const itemKey = discrepancyKey(
      sampleDiscrepancy({
        field: 'terms',
        lineNo: null,
        citation: {
          kind: 'item',
          meetingId: MEETING_B,
          heldOn: '2026-11-21',
          itemId: ITEM_1,
          text: 'Gui phu luc hop dong.',
        },
      }),
    );
    expect(itemKey).toBe(`terms:hdr:item:${MEETING_B}:${ITEM_1}`);
  });
});

describe('QuoteMinutesCheck StrictMode DOM hardening (#11168)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    rpcState.moduleClient.clear();
    rpcState.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
    rpcState.slug = 'org-a';
    rpcState.statusByQuote.clear();
    rpcState.statusByQuote.set(QUOTE_A, statusOf(QUOTE_A));
    rpcState.statusByQuote.set(QUOTE_B, statusOf(QUOTE_B));
    rpcState.aiMeter = OK_METER;
    rpcState.checkCalls = [];
    rpcState.checkHandler = null;
    rpcState.dateFormatter = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    rpcState.moduleClient.clear();
    rpcState.scopedClient.clear();
  });

  function mountStrict(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.scopedClient}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        await flushMicrotasks();
      });
    };
    return { container, root, render };
  }

  it('resets state on slug, quoteId, and quoteVersion switches and discards late in-flight Org A / Quote A responses', async () => {
    const reqOrgA = deferred<QuoteCheckAnswer>();
    const reqOrgB = deferred<QuoteCheckAnswer>();
    const reqVersion1 = deferred<QuoteCheckAnswer>();
    const queue = [reqOrgA, reqOrgB, reqVersion1];
    rpcState.checkHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected check call');
      return next.promise;
    };

    const { container, render } = mountStrict(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={false} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');

    // Fire check on Org A / Quote A v1.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toEqual([{ quoteId: QUOTE_A, quoteVersion: 1 }]);
    expect(container.querySelector('[data-testid="quote-minutes-running"]')).not.toBeNull();

    // Switch to Org B / Quote B while Org A request is still in flight.
    rpcState.slug = 'org-b';
    await render(<QuoteMinutesCheck quoteId={QUOTE_B} quoteVersion={1} dirty={false} />);
    expect(container.querySelector('[data-testid="quote-minutes-running"]')).toBeNull();
    expect(container.querySelector('[data-testid="quote-minutes-check-results"]')).toBeNull();

    // Org A resolves late with confidential Org A citations and a status-invalidating code: must be discarded completely.
    await act(async () => {
      reqOrgA.resolve({
        state: 'checked',
        errorCode: 'AI_BUDGET_EXHAUSTED',
        dropped: 0,
        discrepancies: [
          sampleDiscrepancy({
            quoteSnippet: 'ORG_A_SECRET_QUOTE',
            why: 'ORG_A_SECRET_WHY',
          }),
        ],
      });
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('ORG_A_SECRET_QUOTE');
    expect(container.textContent).not.toContain('ORG_A_SECRET_WHY');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Org B can submit its own check (lock was released on target switch).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toEqual([
      { quoteId: QUOTE_A, quoteVersion: 1 },
      { quoteId: QUOTE_B, quoteVersion: 1 },
    ]);

    await act(async () => {
      reqOrgB.resolve({
        state: 'checked',
        errorCode: null,
        dropped: 0,
        discrepancies: [
          sampleDiscrepancy({
            quoteSnippet: 'ORG_B_VISIBLE_QUOTE',
            citation: {
              kind: 'decision',
              meetingId: MEETING_B,
              heldOn: '2026-11-22',
              decisionIndex: 2,
              text: 'Org B decision text',
            },
          }),
        ],
      });
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('ORG_B_VISIBLE_QUOTE');

    // Switching quoteVersion on the same quote resets rendered results immediately and fences late failures.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    await render(<QuoteMinutesCheck quoteId={QUOTE_B} quoteVersion={2} dirty={false} />);
    expect(container.querySelector('[data-testid="quote-minutes-check-results"]')).toBeNull();
    expect(container.textContent).not.toContain('ORG_B_VISIBLE_QUOTE');

    await act(async () => {
      reqVersion1.reject(new Error('AI_BUDGET_EXHAUSTED'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('AI_BUDGET_EXHAUSTED');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Switching only slug (keeping quoteId and quoteVersion constant) resets rendered results immediately.
    const slugOnlyReq = deferred<QuoteCheckAnswer>();
    rpcState.checkHandler = async () => slugOnlyReq.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      slugOnlyReq.resolve({
        state: 'checked',
        errorCode: null,
        dropped: 0,
        discrepancies: [sampleDiscrepancy({ quoteSnippet: 'ORG_B_ONLY_RESULT' })],
      });
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('ORG_B_ONLY_RESULT');

    rpcState.slug = 'org-c';
    await render(<QuoteMinutesCheck quoteId={QUOTE_B} quoteVersion={2} dirty={false} />);
    expect(container.querySelector('[data-testid="quote-minutes-check-results"]')).toBeNull();
    expect(container.textContent).not.toContain('ORG_B_ONLY_RESULT');

    // Mismatched status.data.quoteId hides the card instead of rendering stale status for another quote.
    rpcState.scopedClient.clear();
    rpcState.statusByQuote.set(QUOTE_A, statusOf(QUOTE_B));
    await render(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={false} />);
    expect(container.querySelector('[data-testid="quote-minutes-check"]')).toBeNull();
  });

  it('prevents duplicate paid Vy calls on synchronous rapid double-clicks and releases lock after settle', async () => {
    const first = deferred<QuoteCheckAnswer>();
    const second = deferred<QuoteCheckAnswer>();
    const queue = [first, second];
    rpcState.checkHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected duplicate Vy call');
      return next.promise;
    };

    const { container, render } = mountStrict(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={false} />);
    await render();

    const button = container.querySelector('[data-testid="quote-minutes-check-button"]');
    expect(button).not.toBeNull();

    // Two synchronous clicks before React re-renders must fire at most 1 request.
    await act(async () => {
      clickNode(button);
      clickNode(button);
      clickNode(button);
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toHaveLength(1);

    // Settle first call with an error and confirm lock releases for retry.
    await act(async () => {
      first.reject(new Error('Temporary network error'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Temporary network error');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toHaveLength(2);

    await act(async () => {
      second.resolve({ state: 'none', errorCode: null, discrepancies: [], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="quote-minutes-check-none"]')).not.toBeNull();
  });

  it('invalidates scoped quoteCheck.status (and ai.meter where applicable) for all 4 status error codes in both onSuccess and onError', async () => {
    const cases: Array<{
      code: 'AI_BUDGET_EXHAUSTED' | 'AI_STOPPED' | 'QUOTE_CHECK_AUTO_DRAFT_OFF' | 'QUOTE_CHECK_NO_MINUTES';
      mode: 'answer' | 'throw';
      expectMeter: boolean;
    }> = [
      { code: 'AI_BUDGET_EXHAUSTED', mode: 'answer', expectMeter: true },
      { code: 'AI_STOPPED', mode: 'answer', expectMeter: true },
      { code: 'QUOTE_CHECK_AUTO_DRAFT_OFF', mode: 'answer', expectMeter: false },
      { code: 'QUOTE_CHECK_NO_MINUTES', mode: 'answer', expectMeter: false },
      { code: 'AI_BUDGET_EXHAUSTED', mode: 'throw', expectMeter: true },
      { code: 'AI_STOPPED', mode: 'throw', expectMeter: true },
      { code: 'QUOTE_CHECK_AUTO_DRAFT_OFF', mode: 'throw', expectMeter: false },
      { code: 'QUOTE_CHECK_NO_MINUTES', mode: 'throw', expectMeter: false },
    ];

    const { container, render } = mountStrict(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={3} dirty={false} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');

    for (const testCase of cases) {
      invalidateSpy.mockClear();
      rpcState.checkHandler = async () => {
        if (testCase.mode === 'throw') {
          throw { code: testCase.code, message: testCase.code };
        }
        return { state: 'failed', errorCode: testCase.code, discrepancies: [], dropped: 0 };
      };

      await act(async () => {
        clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
        await flushMicrotasks();
      });

      const keys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(keys).toContainEqual(['meetings', 'quoteCheck', 'status', { quoteId: QUOTE_A, quoteVersion: 3 }]);
      if (testCase.expectMeter) {
        expect(keys).toContainEqual(['ai', 'meter']);
      } else {
        expect(keys).not.toContainEqual(['ai', 'meter']);
      }
    }

    // Transient errors must not invalidate status or AI meter.
    invalidateSpy.mockClear();
    rpcState.checkHandler = async () => ({
      state: 'failed',
      errorCode: 'QUOTE_CHECK_TIMEOUT',
      discrepancies: [],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quote-minutes-check-button"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('renders malformed dates, unknown fields, non-UUID meetingIds, and non-finite numbers safely without throwing', async () => {
    rpcState.dateFormatter = () => {
      throw new RangeError('Invalid time value');
    };
    const malformedAnswer = {
      state: 'checked',
      errorCode: null,
      dropped: Number.POSITIVE_INFINITY,
      cut: Number.NaN,
      discrepancies: [
        {
          field: 'unknown_future_field',
          lineNo: Number.NaN,
          quoteSnippet: 'Goi dich vu',
          citation: {
            kind: 'decision',
            meetingId: '../other-org/escape',
            heldOn: '2026-02-30',
            decisionIndex: Number.NaN,
            text: 'Noi dung quyet dinh',
          },
          why: 'Ly do lech',
        },
        {
          field: 'notes',
          lineNo: null,
          quoteSnippet: 'Ghi chu giao hang',
          citation: {
            kind: 'item',
            meetingId: `  ${MEETING_A.toUpperCase()}  `,
            heldOn: '2026-11-20',
            itemId: ITEM_1,
            text: 'Chot lich giao hang',
          },
          why: 'Chua ghi lich giao hang',
        },
      ],
    } as unknown as QuoteCheckAnswer;

    const { container, render } = mountStrict(
      <QuoteMinutesCheckResult answer={malformedAnswer} meetingCount={Number.NaN} slug="  cong-ty-mau  " />,
    );
    await render();

    expect(container.querySelector('[data-testid="quote-minutes-check-results"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="quote-minutes-check-cut"]')).toBeNull();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toMatch(EM_OR_EN_DASH);

    // Only the valid canonical UUID meetingId gets a Link, with trimmed slug and normalized lowercase UUID.
    const links = container.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0]!.attrs.get('href')).toBe(`/cong-ty-mau/meetings/${MEETING_A}`);
    expect(links[0]!.className).toContain('min-h-11');

    // Non-finite status estimate tokens and meetingCount render safely without NaN/Infinity.
    rpcState.scopedClient.clear();
    rpcState.statusByQuote.set(
      QUOTE_A,
      statusOf(QUOTE_A, {
        meetingCount: Number.NaN,
        estimate: { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cost: null },
      }),
    );
    await render(<QuoteMinutesCheck quoteId={QUOTE_A} dirty={false} />);
    expect(container.querySelector('[data-testid="quote-minutes-estimate"]')).toBeNull();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
  });

  it('wires aria-describedby to unique dirtyHint IDs when dirty, omits it when clean, preserves >= 44px touch targets, and stays safe with AI off', async () => {
    const { container, render } = mountStrict(
      <div>
        <QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={true} />
        <QuoteMinutesCheck quoteId={QUOTE_B} quoteVersion={1} dirty={true} />
      </div>,
    );
    await render();

    const buttons = container.querySelectorAll('[data-testid="quote-minutes-check-button"]');
    const hints = container.querySelectorAll('[data-testid="quote-minutes-dirty"]');
    expect(buttons).toHaveLength(2);
    expect(hints).toHaveLength(2);
    expect(hints[0]!.id).not.toBe('');
    expect(hints[1]!.id).not.toBe('');
    expect(hints[0]!.id).not.toBe(hints[1]!.id);
    expect(buttons[0]!.attrs.get('aria-describedby')).toBe(hints[0]!.id);
    expect(buttons[1]!.attrs.get('aria-describedby')).toBe(hints[1]!.id);
    expect(buttons[0]!.disabled).toBe(true);
    expect(buttons[0]!.className).toContain('min-h-11');

    // Clicking disabled dirty button fires zero Vy requests.
    await act(async () => {
      clickNode(buttons[0]!);
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toHaveLength(0);

    // When clean and unblocked, aria-describedby is omitted so there is no dangling ID reference.
    await render(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={false} />);
    const cleanButton = container.querySelector('[data-testid="quote-minutes-check-button"]');
    expect(cleanButton).not.toBeNull();
    expect(cleanButton!.disabled).toBe(false);
    expect(cleanButton!.attrs.get('aria-describedby')).toBeUndefined();
    expect(container.querySelector('[data-testid="quote-minutes-dirty"]')).toBeNull();

    // When AI is off, button remains focusable (aria-disabled, not disabled), points to blocked reason, and fires zero calls.
    rpcState.scopedClient.clear();
    rpcState.aiMeter = { ...OK_METER, aiOn: false };
    await render(<QuoteMinutesCheck quoteId={QUOTE_A} quoteVersion={1} dirty={true} />);
    const blockedButton = container.querySelector('[data-testid="quote-minutes-check-button"]');
    const blockedText = container.querySelector('[data-testid="quote-minutes-blocked"]');
    expect(blockedButton).not.toBeNull();
    expect(blockedText).not.toBeNull();
    expect(container.querySelector('[data-testid="quote-minutes-dirty"]')).toBeNull();
    expect(blockedButton!.disabled).toBe(false);
    expect(blockedButton!.attrs.get('aria-disabled')).toBe('true');
    expect(blockedButton!.attrs.get('aria-describedby')).toBe(blockedText!.id);
    expect(container.textContent).not.toMatch(EM_OR_EN_DASH);

    await act(async () => {
      clickNode(blockedButton);
      await flushMicrotasks();
    });
    expect(rpcState.checkCalls).toHaveLength(0);
  });
});
