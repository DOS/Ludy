// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM and SSR hardening tests for MeetingAskCustomer and MeetingAskThread (#10916):
// 1. Org-scoped targetKey reset on slug switch, late in-flight response fencing, and missing/invalid slug fail-closed guard.
// 2. Synchronous askInFlightRef submit lock across submit button, keyboard shortcut, and starter chips, plus targeted ask.status invalidation on successful metered Vy runs.
// 3. Control (\p{Cc}), bidi/zero-width/format (\p{Cf}), invisible filler, and lone surrogate stripping + Vietnamese NFD->NFC normalization before ASK_QUESTION_MIN / ASK_QUESTION_MAX checks.
// 4. Finite non-negative token estimation and [0, 100] remaining AI budget clamping against NaN, Infinity, and out-of-range payloads.
// 5. Unique React useId() DOM IDs across concurrent cards, aria-invalid + aria-describedby error/hint wiring, separated role="alert" vs role="status" + aria-live="polite", and 44 px mobile targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  type AskAnswer,
  type AskInput,
  type AskLines,
  type AskStatus,
  type MeetingSearchHit,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000010911';
const MEETING_B = '00000000-0000-4000-8000-000000010912';
const SEG_A = '10000000-0000-4000-8000-000000010911';
const SEG_B = '10000000-0000-4000-8000-000000010912';
const PARTY_A = '20000000-0000-4000-8000-000000010911';
const PARTY_B = '20000000-0000-4000-8000-000000010912';
const CONV_A = '30000000-0000-4000-8000-000000010911';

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
  slug: 'org-a' as unknown,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  linkedMeetings: [{ linkId: 'lk-1', meetingId: '00000000-0000-4000-8000-000000010911' }] as unknown[],
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  statusFetchCount: 0,
  meterFetchCount: 0,
  askCalls: [] as AskInput[],
  askHandler: null as null | ((input: AskInput) => Promise<AskAnswer>),
  linesCalls: [] as Array<Record<string, unknown>>,
  linesHandler: null as null | ((input: Record<string, unknown>) => Promise<AskLines>),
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
                if (route === 'org.get') return { role: rpcState.orgRole, members: [] };
                if (route === 'meetings.links.byTarget') return rpcState.linkedMeetings;
                if (route === 'meetings.ask.status') {
                  rpcState.statusFetchCount += 1;
                  return rpcState.askStatus;
                }
                if (route === 'ai.meter') {
                  rpcState.meterFetchCount += 1;
                  return rpcState.aiMeter;
                }
                if (route === 'meetings.ask.lines') {
                  const input = opts?.input ?? {};
                  rpcState.linesCalls.push(input);
                  if (!rpcState.linesHandler) return { lines: [] };
                  return rpcState.linesHandler(input);
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.ask.ask') {
              const typed = input as AskInput;
              rpcState.askCalls.push(typed);
              if (!rpcState.askHandler) throw new Error('missing askHandler');
              return rpcState.askHandler(typed);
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
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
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
      search,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: `${(to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${search?.seg ? `?seg=${search.seg}` : ''}`,
          ...rest,
        },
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
  MeetingAskCustomer,
  MeetingAskThread,
  resolveOrgSlug,
  safeBudgetRemainingPercent,
  safeEstimateTokens,
  sanitizeAskCustomerQuestion,
} = await import('../src/components/meeting-ask-customer.tsx');

const ON_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0250' },
};

const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 30,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp báo giá quý 4',
  heldAt: '2026-12-12T02:00:00.000Z',
  segmentId: SEG_A,
  startSeconds: 125,
  speakerLabel: 'Chị Lan',
  text: 'Khách chốt chiết khấu 8% nếu ký trước thứ Sáu.',
  stage: 'published',
  ...over,
});

const sampleAnswer = (
  text: string,
  over: Partial<AskAnswer> = {},
  hitOver: Partial<MeetingSearchHit> = {},
): AskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleHit(hitOver)],
  hits: [],
  dropped: 0,
  ...over,
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeTextarea(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing textarea');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null, nextValue: string): void {
  if (!node) throw new Error('missing select');
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing form');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDown(
  node: FakeDomNode | null,
  opts: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number },
): void {
  if (!node) throw new Error('missing keydown target');
  node.dispatchEvent({
    type: 'keydown',
    bubbles: true,
    cancelable: true,
    key: opts.key,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    isComposing: opts.isComposing ?? false,
    keyCode: opts.keyCode ?? 0,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function collectAllIds(root: FakeDomNode): string[] {
  const ids: string[] = [];
  const walk = (node: FakeDomNode) => {
    if (node.nodeType === 1 && node.id !== '') ids.push(node.id);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return ids;
}

describe('MeetingAskCustomer pure hardening helpers (#10916)', () => {
  it('resolveOrgSlug accepts valid slugs and rejects missing, blank, literal undefined/null, and path-unsafe values', () => {
    expect(resolveOrgSlug('acme')).toBe('acme');
    expect(resolveOrgSlug('  acme-vn_01  ')).toBe('acme-vn_01');
    expect(resolveOrgSlug('')).toBeNull();
    expect(resolveOrgSlug('   ')).toBeNull();
    expect(resolveOrgSlug(undefined)).toBeNull();
    expect(resolveOrgSlug(null)).toBeNull();
    expect(resolveOrgSlug(123)).toBeNull();
    expect(resolveOrgSlug('undefined')).toBeNull();
    expect(resolveOrgSlug('null')).toBeNull();
    expect(resolveOrgSlug('.')).toBeNull();
    expect(resolveOrgSlug('..')).toBeNull();
    expect(resolveOrgSlug('acme/evil')).toBeNull();
    expect(resolveOrgSlug('acme?x=1')).toBeNull();
    expect(resolveOrgSlug('acme#hash')).toBeNull();
    expect(resolveOrgSlug('acme org')).toBeNull();
  });

  it('sanitizeAskCustomerQuestion strips controls, bidi/zero-width formats, invisible fillers, and lone surrogates, normalizes Vietnamese NFD->NFC, and enforces ASK_QUESTION_MAX cleanly', () => {
    // Invisible-only payload (including lone low+high surrogates ordered so they cannot pair) becomes empty string.
    expect(
      sanitizeAskCustomerQuestion('\u0000\u001f\u007f\u200b\u200c\u200d\u200e\u200f\u202e\u2066\ufeff\u00ad\u2800\u3164\udfff\ud800\u{e0001}'),
    ).toBe('');

    // Vietnamese NFD ("tiếng" in NFD = 7 code units) normalizes to NFC (5 chars < ASK_QUESTION_MIN).
    const nfdShort = 'tie\u0302\u0301ng';
    expect(nfdShort.length).toBeGreaterThanOrEqual(ASK_QUESTION_MIN);
    const cleanedShort = sanitizeAskCustomerQuestion(nfdShort);
    expect(cleanedShort).toBe('tiếng');
    expect(Array.from(cleanedShort).length).toBe(5);
    expect(Array.from(cleanedShort).length).toBeLessThan(ASK_QUESTION_MIN);

    // Controls/newlines normalize to spaces; valid Vietnamese NFD normalizes to NFC.
    expect(sanitizeAskCustomerQuestion('  Gia\u0301\n\u202eca\u0309\t\u200bthe\u0302\u0301\ud800 na\u0300o?  ')).toBe('Giá cả thế nào?');

    // Invisible padding around a valid question under ASK_QUESTION_MAX preserves the full visible question.
    const visible295 = 'a'.repeat(295);
    expect(sanitizeAskCustomerQuestion(`${'\u200b'.repeat(20)}${visible295}${'\u202e'.repeat(10)}`)).toBe(visible295);

    // Over-limit visible string caps safely at <= ASK_QUESTION_MAX without splitting a surrogate pair at the boundary.
    const boundaryEmoji = `${'a'.repeat(ASK_QUESTION_MAX - 1)}😀tail`;
    const capped = sanitizeAskCustomerQuestion(boundaryEmoji);
    expect(capped.length).toBeLessThanOrEqual(ASK_QUESTION_MAX);
    expect(capped).toBe('a'.repeat(ASK_QUESTION_MAX - 1));
    expect(capped.endsWith('\ud83d')).toBe(false);
  });

  it('safeEstimateTokens and safeBudgetRemainingPercent reject non-finite or negative values and clamp percent to [0, 100]', () => {
    expect(safeEstimateTokens({ inputTokens: 6800, outputTokens: 600, cost: null })).toBe(7400);
    expect(safeEstimateTokens({ inputTokens: 0, outputTokens: 0, cost: null })).toBe(0);
    expect(safeEstimateTokens({ inputTokens: Number.NaN, outputTokens: 600, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: 6800, outputTokens: Number.POSITIVE_INFINITY, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: -1, outputTokens: 600, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: 6800, outputTokens: -5, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE, cost: null })).toBeNull();
    expect(safeEstimateTokens(null)).toBeNull();

    expect(safeBudgetRemainingPercent(30)).toBe(70);
    expect(safeBudgetRemainingPercent(0)).toBe(100);
    expect(safeBudgetRemainingPercent(100)).toBe(0);
    expect(safeBudgetRemainingPercent(-45)).toBe(100);
    expect(safeBudgetRemainingPercent(150)).toBe(0);
    expect(safeBudgetRemainingPercent(Number.NaN)).toBeNull();
    expect(safeBudgetRemainingPercent(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeBudgetRemainingPercent(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(safeBudgetRemainingPercent(null)).toBeNull();
    expect(safeBudgetRemainingPercent(undefined)).toBeNull();
  });
});

describe('MeetingAskCustomer StrictMode DOM hardening (#10916)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    vi.useRealTimers();
    rpcState.moduleClient.clear();
    rpcState.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
    rpcState.slug = 'org-a';
    rpcState.orgRole = 'member';
    rpcState.linkedMeetings = [{ linkId: 'lk-1', meetingId: MEETING_A }];
    rpcState.askStatus = ON_STATUS;
    rpcState.aiMeter = OK_METER;
    rpcState.statusFetchCount = 0;
    rpcState.meterFetchCount = 0;
    rpcState.askCalls = [];
    rpcState.askHandler = null;
    rpcState.linesCalls = [];
    rpcState.linesHandler = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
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

  it('resets all state on org slug switch, fences stale in-flight Vy responses and cache invalidations, and isolates AI-off plain search by org', async () => {
    const reqOrgA = deferred<AskAnswer>();
    const reqOrgB = deferred<AskAnswer>();
    const queue = [reqOrgA, reqOrgB];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra ask call');
      return next.promise;
    };

    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');

    // Change window and submit a question on Org A.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="ask-customer-window"]'), 'days30');
    });
    await act(async () => {
      typeTextarea(container.querySelector('[data-testid="ask-customer-input"]'), 'Khách Org A đã chốt giá nào?');
    });
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="ask-customer-status"]')?.textContent).toContain(viMessages.meetings.ask.running);

    // Switch org slug in place (same kind + targetId, no parent key remount) while Org A request is still pending.
    rpcState.slug = 'org-b';
    await render(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);

    expect((container.querySelector('[data-testid="ask-customer-input"]') as FakeDomNode | null)?.value).toBe('');
    expect((container.querySelector('[data-testid="ask-customer-window"]') as FakeDomNode | null)?.value).toBe('all');
    expect(container.querySelector('[data-testid="ask-customer-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="ask-customer-clear"]')).toBeNull();

    // Org B can immediately submit a fresh metered request because askInFlightRef released on org switch.
    await act(async () => {
      typeTextarea(container.querySelector('[data-testid="ask-customer-input"]'), 'Khách Org B đã chốt điều khoản nào?');
    });
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Late resolution from Org A must be completely dropped: no bleed, no invalidation, no unlocking Org B.
    invalidateSpy.mockClear();
    await act(async () => {
      reqOrgA.resolve(sampleAnswer('Bí mật của Org A không được lộ.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Bí mật của Org A không được lộ.');
    expect(container.querySelector('[data-testid="ask-customer-status"]')).not.toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Org B's synchronous lock is still held while Org B is pending.
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Resolving Org B displays Org B's answer with /org-b/ href and invalidates ONLY ask.status.
    await act(async () => {
      reqOrgB.resolve(sampleAnswer('Kết quả hợp lệ của Org B.', {}, { meetingId: MEETING_B, segmentId: SEG_B }));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Kết quả hợp lệ của Org B.');
    expect(container.querySelector('[data-testid="meeting-ask-chip"]')?.getAttribute('href')).toBe(
      `/org-b/meetings/${MEETING_B}?seg=${SEG_B}`,
    );
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });

    // AI-off plain search on Org B resets cleanly on switch to Org C and scopes cache by orgSlug.
    rpcState.askStatus = { enabled: false, reason: 'paused', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.linesHandler = async () => ({
      lines: [sampleHit({ meetingId: MEETING_B, segmentId: SEG_B, text: 'Dữ liệu AI-off của Org B' })],
    });
    await render(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-customer-plain"]')?.textContent).toContain('Dữ liệu AI-off của Org B');

    rpcState.slug = 'org-c';
    rpcState.linesHandler = async () => ({
      lines: [sampleHit({ meetingId: MEETING_A, segmentId: SEG_A, text: 'Dữ liệu AI-off của Org C' })],
    });
    await render(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    expect(container.querySelector('[data-testid="ask-customer-plain"]')).toBeNull();
    expect(container.textContent).not.toContain('Dữ liệu AI-off của Org B');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-customer-plain"]')?.textContent).toContain('Dữ liệu AI-off của Org C');
    expect(container.textContent).not.toContain('Dữ liệu AI-off của Org B');
  });

  it('fails closed without rendering broken links or dispatching queries when org slug is missing or invalid', async () => {
    for (const badSlug of [undefined, null, '', '   ', 'undefined', 'null', 'acme/evil']) {
      rpcState.slug = badSlug;
      rpcState.statusFetchCount = 0;
      const htmlCustomer = renderToStaticMarkup(
        <QueryClientProvider client={rpcState.scopedClient}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
            <MeetingAskCustomer kind="party" targetId={PARTY_A} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      expect(htmlCustomer).toBe('');
      expect(htmlCustomer).not.toContain('undefined');

      const htmlThread = renderToStaticMarkup(
        <QueryClientProvider client={rpcState.scopedClient}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
            <MeetingAskThread conversationId={CONV_A} partyId={PARTY_A} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      expect(htmlThread).toBe('');
    }

    // Mounted StrictMode check: missing slug never fetches ask.status or ai.meter.
    rpcState.slug = undefined;
    rpcState.statusFetchCount = 0;
    rpcState.meterFetchCount = 0;
    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await render();
    expect(container.querySelector('[data-testid="meeting-ask-customer"]')).toBeNull();
    expect(rpcState.statusFetchCount).toBe(0);
    expect(rpcState.meterFetchCount).toBe(0);
  });

  it('enforces synchronous ref submit lock across rapid form submits, keyboard repeats, and starter chips, and refreshes ask.status only on successful metered Vy runs', async () => {
    const firstReq = deferred<AskAnswer>();
    const secondReq = deferred<AskAnswer>();
    const queue = [firstReq, secondReq];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('duplicate metered Vy call dispatched');
      return next.promise;
    };

    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const textarea = container.querySelector('[data-testid="ask-customer-input"]');
    const form = container.querySelector('form');
    const pricingChip = container.querySelector('[data-testid="ask-customer-starter-pricing"]');
    const blockersChip = container.querySelector('[data-testid="ask-customer-starter-blockers"]');

    await act(async () => {
      typeTextarea(textarea, 'Khách có yêu cầu chiết khấu gì không?');
    });

    // Fire form submit, Ctrl+Enter repeat, and two starter-chip clicks synchronously in the SAME act before React re-renders.
    await act(async () => {
      submitForm(form);
      submitForm(form);
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      keyDown(textarea, { key: 'Enter', metaKey: true });
      clickNode(pricingChip);
      clickNode(blockersChip);
      await flushMicrotasks();
    });

    expect(rpcState.askCalls).toHaveLength(1);
    expect((textarea as FakeDomNode | null)?.value).toBe('Khách có yêu cầu chiết khấu gì không?');

    // Rejecting first request shows role="alert" error, releases lock, and does NOT invalidate ask.status.
    await act(async () => {
      firstReq.reject(new Error('Network offline'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Network offline');

    // Lock is released: clicking starter chip dispatches second metered Vy run, and rapid double-click on another chip is blocked.
    await act(async () => {
      clickNode(pricingChip);
      clickNode(blockersChip);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    expect(rpcState.askCalls[1]?.question).toBe(viMessages.meetings.askCustomer.workbench.starters.pricing.question);

    // Resolving second metered Vy run invalidates ask.status exactly once (and not ai.meter).
    await act(async () => {
      secondReq.resolve(sampleAnswer('Khách chốt chiết khấu 8%.'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });

    // AI-off plain search never calls metered Vy and never invalidates ask.status.
    invalidateSpy.mockClear();
    rpcState.askStatus = { enabled: false, reason: 'budget', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.linesHandler = async () => ({ lines: [sampleHit()] });
    await render(<MeetingAskCustomer kind="party" targetId={PARTY_B} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-customer-starter-commitments"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    expect(rpcState.linesCalls).toHaveLength(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('rejects invisible-only, bidi/control/surrogate-padded, and NFD-too-short inputs before metered Vy, and normalizes valid Vietnamese NFD to NFC', async () => {
    rpcState.askHandler = async () => sampleAnswer('Đã trả lời.');

    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />);
    await render();

    const textarea = container.querySelector('[data-testid="ask-customer-input"]');
    const form = container.querySelector('form');

    // 1. Invisible/bidi/control/lone-surrogate-only string must NOT trigger metered Vy.
    await act(async () => {
      typeTextarea(textarea, '\u200b\u200c\u200d\u202e\u2066\ufeff\u0000\udfff\ud800');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(textarea?.getAttribute('aria-invalid')).toBe('true');

    // 2. NFD Vietnamese word ("tiếng" = 7 UTF-16 units in NFD, 5 chars in NFC < ASK_QUESTION_MIN) must be rejected.
    await act(async () => {
      typeTextarea(textarea, 'tie\u0302\u0301ng');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(textarea?.getAttribute('aria-invalid')).toBe('true');

    // 3. Valid Vietnamese NFD with bidi/control noise normalizes to clean NFC and dispatches cleanly.
    await act(async () => {
      typeTextarea(textarea, '  \u202eGia\u0301 ca\u0309\u200b\u0000 the\u0302\u0301 na\u0300o?\ud800  ');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(rpcState.askCalls[0]?.question).toBe('Giá cả thế nào?');
    expect(textarea?.getAttribute('aria-invalid')).toBeNull();
  });

  it('guards malformed non-finite token estimates and clamps budget percentage to [0, 100] without rendering NaN or >100%', async () => {
    // Non-finite tokens + NaN percent + blank cost: never renders NaN or negative counts.
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: Number.NaN, outputTokens: -10, cost: '   ' },
    };
    rpcState.aiMeter = { ...OK_METER, percent: Number.NaN };
    const { container, render } = mountStrict(<MeetingAskCustomer kind="party" targetId={PARTY_A} />, 'en');
    await render();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toContain('-10');
    expect(container.querySelector('[data-testid="ask-customer-budget"]')).toBeNull();

    // Negative percent (-50) clamps remaining to 100% (never 150%).
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 1200, outputTokens: 300, cost: null },
    };
    rpcState.aiMeter = { ...OK_METER, percent: -50 };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.scopedClient.setQueryData(['ai', 'meter', { module: 'meetings' }], rpcState.aiMeter);
    await render();
    expect(container.textContent).toContain('1500');
    expect(container.querySelector('[data-testid="ask-customer-budget"]')?.textContent).toContain('100%');
    expect(container.textContent).not.toContain('150%');

    // Over-100 percent (135) clamps remaining to 0% with low-budget warning styling.
    rpcState.aiMeter = { ...OK_METER, percent: 135 };
    rpcState.scopedClient.setQueryData(['ai', 'meter', { module: 'meetings' }], rpcState.aiMeter);
    await render();
    const budgetEl = container.querySelector('[data-testid="ask-customer-budget"]');
    expect(budgetEl?.textContent).toContain('0%');
    expect(budgetEl?.className).toContain('text-warning');
    expect(container.textContent).not.toContain('-35%');
  });

  it('scopes all DOM IDs via useId() across concurrent cards, wires aria-invalid and aria-describedby, separates role="alert" from role="status" + aria-live="polite", and preserves 44 px targets', async () => {
    const reqPending = deferred<AskAnswer>();
    rpcState.askHandler = async () => reqPending.promise;

    const { container, render } = mountStrict(
      <div>
        <MeetingAskCustomer kind="party" targetId={PARTY_A} />
        <MeetingAskCustomer kind="party" targetId={PARTY_B} />
      </div>,
      'en',
    );
    await render();

    const cards = container.querySelectorAll('[data-testid="meeting-ask-customer"]');
    expect(cards).toHaveLength(2);

    // First verify counter IDs are unique and wired into aria-describedby on both concurrent cards.
    for (const card of cards) {
      const input = card.querySelector('[data-testid="ask-customer-input"]');
      await act(async () => {
        typeTextarea(input, 'a'.repeat(Math.ceil(ASK_QUESTION_MAX * 0.8)));
      });
    }
    const counterIds = cards.map((card) => card.querySelector('[data-testid="ask-customer-counter"]')?.id ?? '');
    expect(counterIds[0]).toBeTruthy();
    expect(counterIds[1]).toBeTruthy();
    expect(counterIds[0]).not.toBe(counterIds[1]);
    for (let i = 0; i < cards.length; i += 1) {
      const described = (cards[i]!.querySelector('[data-testid="ask-customer-input"]')?.getAttribute('aria-describedby') ?? '').split(/\s+/);
      expect(described).toContain(counterIds[i]);
    }

    // Trigger tooShort validation error on BOTH cards so error IDs mount simultaneously.
    for (const card of cards) {
      const input = card.querySelector('[data-testid="ask-customer-input"]');
      const form = card.querySelector('form');
      await act(async () => {
        typeTextarea(input, 'hi');
      });
      await act(async () => {
        submitForm(form);
        await flushMicrotasks();
      });
    }

    // Verify zero duplicate IDs across both mounted cards.
    const allIds = collectAllIds(container);
    expect(allIds.length).toBeGreaterThanOrEqual(12);
    expect(new Set(allIds).size).toBe(allIds.length);

    // Verify per-card ARIA linkage, separated alert vs status live regions, and 44 px mobile touch targets.
    for (const card of cards) {
      const labelId = card.getAttribute('aria-labelledby');
      expect(labelId).toBeTruthy();
      const labelEl = card.querySelector(`[id="${labelId}"]`);
      expect(labelEl).not.toBeNull();

      const input = card.querySelector('[data-testid="ask-customer-input"]');
      expect(input?.id).toBeTruthy();
      expect(labelEl?.getAttribute('for')).toBe(input?.id);
      expect(input?.getAttribute('aria-invalid')).toBe('true');

      const describedBy = (input?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      expect(describedBy.length).toBeGreaterThanOrEqual(3);
      for (const refId of describedBy) {
        expect(card.querySelector(`[id="${refId}"]`), `missing describedBy id ${refId}`).not.toBeNull();
      }

      const alertEl = card.querySelector('[role="alert"]');
      expect(alertEl).not.toBeNull();
      expect(describedBy).toContain(alertEl?.id);
      // Error alert must NOT sit inside an aria-live="polite" ancestor.
      expect(alertEl?.parentElement?.closest('[aria-live="polite"]')).toBeNull();

      // Window select label links to its unique select id and preserves 44 px mobile target.
      const selectEl = card.querySelector('[data-testid="ask-customer-window"]');
      expect(selectEl?.id).toBeTruthy();
      expect(selectEl?.className).toContain('max-md:min-h-11');
      expect(card.querySelector(`[for="${selectEl?.id}"]`)).not.toBeNull();

      // Submit, Clear, and starter chip buttons preserve 44 px mobile touch targets.
      expect(card.querySelector('[data-testid="ask-customer-submit"]')?.className).toContain('max-md:min-h-11');
      expect(card.querySelector('[data-testid="ask-customer-clear"]')?.className).toContain('max-md:min-h-11');
      for (const chip of card.querySelectorAll('button')) {
        expect(chip.className).toContain('max-md:min-h-11');
      }
    }

    // Verify role="status" + aria-live="polite" on pending status update (and separated from alerts).
    const firstCard = cards[0]!;
    const firstInput = firstCard.querySelector('[data-testid="ask-customer-input"]');
    await act(async () => {
      typeTextarea(firstInput, 'What pricing terms were agreed for Q4?');
    });
    expect(firstInput?.getAttribute('aria-invalid')).toBeNull();
    await act(async () => {
      submitForm(firstCard.querySelector('form'));
      await flushMicrotasks();
    });
    const statusEl = firstCard.querySelector('[data-testid="ask-customer-status"]');
    expect(statusEl?.getAttribute('role')).toBe('status');
    expect(statusEl?.getAttribute('aria-live')).toBe('polite');

    // Reject request and confirm server error renders as role="alert" wired into aria-describedby.
    await act(async () => {
      reqPending.reject(new Error('Upstream failed'));
      await flushMicrotasks();
    });
    const serverAlert = firstCard.querySelector('[role="alert"]');
    expect(serverAlert?.textContent).toContain('Upstream failed');
    expect(serverAlert?.parentElement?.closest('[aria-live="polite"]')).toBeNull();
    expect((firstInput?.getAttribute('aria-describedby') ?? '').split(/\s+/)).toContain(serverAlert?.id);

    // Completed AI answers ("answered" and "none") render inside the polite live region, while state="failed" keeps role="alert" outside aria-live="polite".
    rpcState.askHandler = async () => sampleAnswer('Agreed 8% discount for Q4.');
    await act(async () => {
      submitForm(firstCard.querySelector('form'));
      await flushMicrotasks();
    });
    const liveRegion = firstCard.querySelector('[data-testid="ask-customer-live-results"]');
    expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
    expect(liveRegion?.textContent).toContain('Agreed 8% discount for Q4.');

    rpcState.askHandler = async () => ({
      state: 'none',
      errorCode: null,
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
      meetingsCut: false,
    });
    await act(async () => {
      submitForm(firstCard.querySelector('form'));
      await flushMicrotasks();
    });
    expect(liveRegion?.querySelector('[data-testid="meeting-ask-none"]')).not.toBeNull();

    rpcState.askHandler = async () => ({
      state: 'failed',
      errorCode: 'TIMEOUT',
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
      meetingsCut: false,
    });
    await act(async () => {
      submitForm(firstCard.querySelector('form'));
      await flushMicrotasks();
    });
    const failedAlert = firstCard.querySelector('[data-testid="meeting-ask-failed"]')?.querySelector('[role="alert"]');
    expect(failedAlert).not.toBeNull();
    expect(failedAlert?.parentElement?.closest('[aria-live="polite"]')).toBeNull();

    // Verify blocked status carries role="status" + aria-live="polite" and zero coworker chat buttons exist.
    rpcState.askStatus = { enabled: false, reason: 'paused', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    await render(
      <div>
        <MeetingAskCustomer kind="party" targetId={PARTY_A} />
      </div>,
    );
    const blockedEl = container.querySelector('[data-testid="ask-customer-blocked"]');
    expect(blockedEl?.getAttribute('role')).toBe('status');
    expect(blockedEl?.getAttribute('aria-live')).toBe('polite');
    expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });
});
