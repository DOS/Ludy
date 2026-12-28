// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM and unit hardening tests for MeetingAsk and AskResult (#11110):
// 1. Cross-org [slug] state/citation/copy reset, late in-flight response fencing, and org-scoped AI-off search isolation.
// 2. Synchronous inFlightRef metered Vy double-submit lock across Submit, Ctrl/Cmd+Enter, starter chips, window select, and Clear.
// 3. Immediate ask.status and ai.meter query invalidation on metered Vy settlement and AI_BUDGET_EXHAUSTED / AI_STOPPED errors.
// 4. Non-finite ai.percent clamping to [0, 100], safe source.heldAt / startSeconds formatting, and synchronous AskResult copy lock.
// 5. Unique useId()-scoped DOM IDs across concurrent MeetingAsk instances, ARIA wiring, separated alert/status live regions, and >= 44px targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_MAX,
  type AskAnswer,
  type AskInput,
  type AskStatus,
  type MeetingSearchHit,
  type MeetingSearchResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000011110';
const MEETING_B = '00000000-0000-4000-8000-000000011111';
const SEG_A = '10000000-0000-4000-8000-000000011110';
const SEG_B = '10000000-0000-4000-8000-000000011111';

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
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  askCalls: [] as AskInput[],
  askHandler: null as null | ((input: AskInput) => Promise<AskAnswer>),
  searchCalls: [] as Array<Record<string, unknown>>,
  searchHandler: null as null | ((input: Record<string, unknown>) => Promise<MeetingSearchResult>),
  dateFormatter: null as null | ((v: string) => string),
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
                if (route === 'meetings.ask.status') return rpcState.askStatus;
                if (route === 'ai.meter') return rpcState.aiMeter;
                if (route === 'meetings.search') {
                  const input = opts?.input ?? {};
                  rpcState.searchCalls.push(input);
                  if (!rpcState.searchHandler) return { hits: [], hasMore: false, capped: false };
                  return rpcState.searchHandler(input);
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
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => (rpcState.dateFormatter ? rpcState.dateFormatter(v) : v.slice(0, 10)),
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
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
  AskResult,
  MeetingAsk,
  citedPlaces,
  cleanAskQuestion,
  isAiStatusError,
  safeAskClock,
  safeBudgetLeft,
  safeDroppedCount,
  safeEstimateTokens,
  safeFormatHeldAt,
} = await import('../src/components/meeting-ask.tsx');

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
  meetingTitle: 'Họp giao ban quý 4',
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

describe('MeetingAsk pure hardening helpers (#11110)', () => {
  it('safeBudgetLeft and safeEstimateTokens clamp valid numbers and reject non-finite or negative payloads', () => {
    expect(safeBudgetLeft(30)).toBe(70);
    expect(safeBudgetLeft(0)).toBe(100);
    expect(safeBudgetLeft(100)).toBe(0);
    expect(safeBudgetLeft(-45)).toBe(100);
    expect(safeBudgetLeft(150)).toBe(0);
    expect(safeBudgetLeft(Number.NaN)).toBeNull();
    expect(safeBudgetLeft(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeBudgetLeft(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(safeBudgetLeft(null)).toBeNull();
    expect(safeBudgetLeft(undefined)).toBeNull();

    expect(safeEstimateTokens({ inputTokens: 6800, outputTokens: 600, cost: null })).toBe(7400);
    expect(safeEstimateTokens({ inputTokens: 0, outputTokens: 0, cost: null })).toBe(0);
    expect(safeEstimateTokens({ inputTokens: Number.NaN, outputTokens: 600, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: 6800, outputTokens: Number.POSITIVE_INFINITY, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: -1, outputTokens: 600, cost: null })).toBeNull();
    expect(safeEstimateTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE, cost: null })).toBeNull();
    expect(safeEstimateTokens(null)).toBeNull();
  });

  it('safeFormatHeldAt and safeAskClock fail gracefully on malformed dates, throwing formatters, and non-finite seconds', () => {
    const basicDate = (v: string) => v.slice(0, 10);
    expect(safeFormatHeldAt('2026-12-12T02:00:00.000Z', basicDate)).toBe('2026-12-12');
    expect(safeFormatHeldAt('2024-02-29T00:00:00.000Z', basicDate)).toBe('2024-02-29');
    expect(safeFormatHeldAt('2026-02-30T00:00:00.000Z', basicDate)).toBe('');
    expect(safeFormatHeldAt('2025-02-29T00:00:00.000Z', basicDate)).toBe('');
    expect(safeFormatHeldAt('2026-99-99', basicDate)).toBe('');
    expect(safeFormatHeldAt('not-a-date', basicDate)).toBe('');
    expect(safeFormatHeldAt('', basicDate)).toBe('');
    expect(safeFormatHeldAt('   ', basicDate)).toBe('');
    expect(safeFormatHeldAt(null, basicDate)).toBe('');
    expect(safeFormatHeldAt(undefined, basicDate)).toBe('');
    expect(
      safeFormatHeldAt('2026-12-12T02:00:00.000Z', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBe('');
    expect(safeFormatHeldAt('2026-12-12T02:00:00.000Z', () => 'Invalid Date')).toBe('');

    expect(safeAskClock(0)).toBe('0:00');
    expect(safeAskClock(754)).toBe('12:34');
    expect(safeAskClock(-5)).toBe('0:00');
    expect(safeAskClock(Number.NaN)).toBe('0:00');
    expect(safeAskClock(Number.POSITIVE_INFINITY)).toBe('0:00');
  });

  it('isAiStatusError detects AI_BUDGET_EXHAUSTED and AI_STOPPED across code, data.code, message, and circular cause chains', () => {
    expect(isAiStatusError('AI_BUDGET_EXHAUSTED')).toBe(true);
    expect(isAiStatusError('AI_STOPPED')).toBe(true);
    expect(isAiStatusError({ code: 'AI_BUDGET_EXHAUSTED' })).toBe(true);
    expect(isAiStatusError({ data: { code: 'AI_STOPPED' } })).toBe(true);
    expect(isAiStatusError(new Error('Request failed: AI_BUDGET_EXHAUSTED'))).toBe(true);
    expect(isAiStatusError({ cause: { code: 'AI_STOPPED' } })).toBe(true);

    const cyclic: Record<string, unknown> = { message: 'Network offline' };
    cyclic.cause = cyclic;
    expect(isAiStatusError(cyclic)).toBe(false);
    expect(isAiStatusError(new Error('Network offline'))).toBe(false);
    expect(isAiStatusError(null)).toBe(false);
  });

  it('cleanAskQuestion strips invisible, bidi, and lone-surrogate characters and composes Vietnamese NFD to NFC (#10820)', () => {
    expect(cleanAskQuestion('\u200B\u200C\u200D\uFEFF\u202E\u0007')).toBe('');
    expect(cleanAskQuestion('  \u200Bhello\u0000\nworld\t\uD800  ')).toBe('hello\nworld');
    const nfd = 'Tie\u0302\u0301ng Vie\u0323\u0302t?';
    expect(cleanAskQuestion(nfd)).toBe(nfd.normalize('NFC'));
    expect(cleanAskQuestion(null as unknown as string)).toBe('');
  });

  it('citedPlaces deduplicates indices and rejects out-of-bounds, negative, non-integer, and prototype values (#10820)', () => {
    expect(citedPlaces([0, 1, 0, 2, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '__proto__', null, undefined], 2)).toEqual([0, 1]);
    expect(citedPlaces([0, 0], 0)).toEqual([]);
    expect(citedPlaces([0], -1)).toEqual([]);
    expect(citedPlaces([0], 1.5)).toEqual([]);
    expect(citedPlaces(null, 2)).toEqual([]);
    expect(citedPlaces(undefined, 2)).toEqual([]);
  });

  it('safeDroppedCount floors positive finite values and rejects non-finite or negative telemetry (#10820)', () => {
    expect(safeDroppedCount(3)).toBe(3);
    expect(safeDroppedCount(2.9)).toBe(2);
    expect(safeDroppedCount(0.5)).toBe(0);
    expect(safeDroppedCount(0)).toBe(0);
    expect(safeDroppedCount(-2)).toBe(0);
    expect(safeDroppedCount(Number.NaN)).toBe(0);
    expect(safeDroppedCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeDroppedCount(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(safeDroppedCount('2')).toBe(0);
    expect(safeDroppedCount(undefined)).toBe(0);
  });
});

describe('MeetingAsk StrictMode DOM hardening (#11110)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    rpcState.moduleClient.clear();
    rpcState.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
    rpcState.askStatus = ON_STATUS;
    rpcState.aiMeter = OK_METER;
    rpcState.askCalls = [];
    rpcState.askHandler = null;
    rpcState.searchCalls = [];
    rpcState.searchHandler = null;
    rpcState.dateFormatter = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    rpcState.moduleClient.clear();
    rpcState.scopedClient.clear();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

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

  it('resets state, window, errors, and copy feedback on slug switch, fences late Org A responses, and scopes AI-off plain search by org', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const reqOrgA = deferred<AskAnswer>();
    const reqOrgB = deferred<AskAnswer>();
    const queue = [reqOrgA, reqOrgB];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra ask call');
      return next.promise;
    };

    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');

    // Change window and submit a question on Org A.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-ask-window"]'), 'days30');
    });
    await act(async () => {
      typeTextarea(container.querySelector('[data-testid="meeting-ask-input"]'), 'Khách Org A đã chốt giá nào?');
    });
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-ask-status"]')?.textContent).toContain(viMessages.meetings.ask.running);

    // Switch org slug in place (same mounted component) while Org A request is still pending.
    await render(<MeetingAsk slug="org-b" />);

    expect((container.querySelector('[data-testid="meeting-ask-input"]') as FakeDomNode | null)?.value).toBe('');
    expect((container.querySelector('[data-testid="meeting-ask-window"]') as FakeDomNode | null)?.value).toBe('all');
    expect(container.querySelector('[data-testid="meeting-ask-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-ask-clear"]')).toBeNull();

    // Org B can immediately submit a fresh metered request because inFlightRef released on org switch.
    await act(async () => {
      typeTextarea(container.querySelector('[data-testid="meeting-ask-input"]'), 'Khách Org B đã chốt điều khoản nào?');
    });
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Late resolution from Org A must be completely dropped: zero bleed, zero cross-org invalidation, Org B stays locked.
    invalidateSpy.mockClear();
    await act(async () => {
      reqOrgA.resolve(sampleAnswer('Bí mật của Org A không được lộ.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Bí mật của Org A không được lộ.');
    expect(container.querySelector('[data-testid="meeting-ask-status"]')).not.toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Org B's synchronous lock is still held while Org B is pending.
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Resolving Org B renders Org B answer + /org-b/ citation href and invalidates ask.status + ai.meter.
    await act(async () => {
      reqOrgB.resolve(sampleAnswer('Kết quả hợp lệ của Org B.', {}, { meetingId: MEETING_B, segmentId: SEG_B }));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Kết quả hợp lệ của Org B.');
    expect(container.querySelector('[data-testid="meeting-ask-chip"]')?.getAttribute('href')).toBe(
      `/org-b/meetings/${MEETING_B}?seg=${SEG_B}`,
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // Copy Org B answer, then switch to Org C: answer, citations, and copy feedback must clear completely.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.ask.workbench.copiedAnswerStatus,
    );

    await render(<MeetingAsk slug="org-c" />);
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')).toBeNull();
    expect(container.textContent).not.toContain('Kết quả hợp lệ của Org B.');

    // AI-off plain search on Org C resets cleanly on switch to Org D and scopes query cache by orgSlug.
    rpcState.askStatus = { enabled: false, reason: 'paused', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.searchHandler = async () => ({
      hits: [sampleHit({ meetingId: MEETING_B, segmentId: SEG_B, text: 'Dữ liệu AI-off của Org C' })],
      hasMore: false,
      capped: false,
    });
    await render(<MeetingAsk slug="org-c" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')?.textContent).toContain('Dữ liệu AI-off của Org C');

    rpcState.searchHandler = async () => ({
      hits: [sampleHit({ meetingId: MEETING_A, segmentId: SEG_A, text: 'Dữ liệu AI-off của Org D' })],
      hasMore: false,
      capped: false,
    });
    await render(<MeetingAsk slug="org-d" />);
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')).toBeNull();
    expect(container.textContent).not.toContain('Dữ liệu AI-off của Org C');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')?.textContent).toContain('Dữ liệu AI-off của Org D');
    expect(container.textContent).not.toContain('Dữ liệu AI-off của Org C');
  });

  it('enforces synchronous inFlightRef submit lock across rapid submits, shortcuts, starter chips, and clear()', async () => {
    const req1 = deferred<AskAnswer>();
    const req2 = deferred<AskAnswer>();
    const req3 = deferred<AskAnswer>();
    const queue = [req1, req2, req3];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('duplicate metered Vy call dispatched');
      return next.promise;
    };

    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const textarea = container.querySelector('[data-testid="meeting-ask-input"]');
    const form = container.querySelector('form');
    const pricingChip = container.querySelector('[data-testid="meeting-ask-starter-pricing"]');
    const blockersChip = container.querySelector('[data-testid="meeting-ask-starter-blockers"]');
    const windowSelect = container.querySelector('[data-testid="meeting-ask-window"]');

    await act(async () => {
      typeTextarea(textarea, 'Khách có yêu cầu chiết khấu gì không?');
    });

    // Synchronously fire double submit, Ctrl+Enter, Cmd+Enter, two starter chips, and window change before React re-renders.
    await act(async () => {
      submitForm(form);
      submitForm(form);
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      keyDown(textarea, { key: 'Enter', metaKey: true });
      clickNode(pricingChip);
      clickNode(blockersChip);
      setSelectValue(windowSelect, 'days30');
      await flushMicrotasks();
    });

    expect(rpcState.askCalls).toHaveLength(1);
    expect((textarea as FakeDomNode | null)?.value).toBe('Khách có yêu cầu chiết khấu gì không?');
    expect((windowSelect as FakeDomNode | null)?.value).toBe('all');

    // Ordinary network error renders role="alert", releases lock, and does NOT invalidate ask.status/ai.meter.
    await act(async () => {
      req1.reject(new Error('Network offline'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Network offline');

    // Lock released: rapid double chip click fires only req2.
    await act(async () => {
      clickNode(pricingChip);
      clickNode(blockersChip);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    expect(rpcState.askCalls[1]?.question).toBe(viMessages.meetings.ask.workbench.starters.pricing.question);

    // Clicking Clear while req2 is pending cancels UI state, fences req2, and allows req3.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-clear"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-status"]')).toBeNull();
    expect((textarea as FakeDomNode | null)?.value).toBe('');

    await act(async () => {
      clickNode(blockersChip);
      clickNode(pricingChip);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(3);

    // Late settlement of fenced req2 must NOT overwrite screen or release req3's inFlightRef lock.
    await act(async () => {
      req2.resolve(sampleAnswer('Kết quả cũ req2 bị bỏ qua.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Kết quả cũ req2 bị bỏ qua.');

    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(3);

    // Resolving req3 shows req3 answer cleanly.
    await act(async () => {
      req3.resolve(sampleAnswer('Kết quả hợp lệ req3.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Kết quả hợp lệ req3.');
  });

  it('invalidates ask.status and ai.meter on budget/AI exhaustion answers and RPC errors, and skips invalidation with AI off', async () => {
    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />, 'en');
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const textarea = container.querySelector('[data-testid="meeting-ask-input"]');
    const form = container.querySelector('form');

    // 1. Failed AskAnswer with AI_BUDGET_EXHAUSTED invalidates both queries.
    rpcState.askHandler = async () => ({
      state: 'failed',
      errorCode: 'AI_BUDGET_EXHAUSTED',
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
    });
    await act(async () => {
      typeTextarea(textarea, 'What discounts did we promise?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // 2. Failed AskAnswer with AI_STOPPED invalidates both queries.
    invalidateSpy.mockClear();
    rpcState.askHandler = async () => ({
      state: 'failed',
      errorCode: 'AI_STOPPED',
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // 3. Thrown RPC error carrying AI_BUDGET_EXHAUSTED invalidates both queries.
    invalidateSpy.mockClear();
    rpcState.askHandler = async () => Promise.reject(Object.assign(new Error('Budget limit reached'), { code: 'AI_BUDGET_EXHAUSTED' }));
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // 4. Thrown RPC error carrying data.code = AI_STOPPED invalidates both queries.
    invalidateSpy.mockClear();
    rpcState.askHandler = async () => Promise.reject({ data: { code: 'AI_STOPPED' }, message: 'Paused' });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // 5. AI-off plain search does not call metered Vy and does not invalidate status queries.
    invalidateSpy.mockClear();
    const callsBeforeAiOff = rpcState.askCalls.length;
    rpcState.askStatus = { enabled: false, reason: 'off', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.searchHandler = async () => ({ hits: [sampleHit()], hasMore: false, capped: false });
    await render(<MeetingAsk slug="org-a" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-commitments"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(callsBeforeAiOff);
    expect(rpcState.searchCalls).toHaveLength(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('guards non-finite ai.percent and malformed source.heldAt / startSeconds without crashing, and enforces synchronous copy lock in AskResult', async () => {
    // Non-finite percent + malformed estimate never renders NaN/Infinity.
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: Number.NaN, outputTokens: -5, cost: '   ' },
    };
    rpcState.aiMeter = { ...OK_METER, percent: Number.NaN };
    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />, 'en');
    await render();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
    expect(container.querySelector('[data-testid="meeting-ask-budget"]')).toBeNull();

    // Negative percent clamps to 100%; >100 percent clamps to 0% with warning class.
    rpcState.aiMeter = { ...OK_METER, percent: -25 };
    rpcState.scopedClient.setQueryData(['ai', 'meter', { module: 'meetings' }], rpcState.aiMeter);
    await render();
    expect(container.querySelector('[data-testid="meeting-ask-budget"]')?.textContent).toContain('100%');
    expect(container.textContent).not.toContain('125%');

    rpcState.aiMeter = { ...OK_METER, percent: 140 };
    rpcState.scopedClient.setQueryData(['ai', 'meter', { module: 'meetings' }], rpcState.aiMeter);
    await render();
    const budgetEl = container.querySelector('[data-testid="meeting-ask-budget"]');
    expect(budgetEl?.textContent).toContain('0%');
    expect(budgetEl?.className).toContain('text-warning');
    expect(container.textContent).not.toContain('-40%');

    // AskResult with malformed heldAt, NaN startSeconds, and a throwing date formatter never crashes and enforces copy lock.
    const firstCopy = deferred<void>();
    const writeText = vi.fn(() => firstCopy.promise);
    stubClipboard(writeText);
    rpcState.dateFormatter = () => {
      throw new RangeError('Invalid time value');
    };

    const malformedAnswer = sampleAnswer(
      'Khách đồng ý điều khoản.',
      {},
      { heldAt: '2026-02-30T00:00:00.000Z', startSeconds: Number.NaN },
    );
    await render(<AskResult slug="org-a" answer={malformedAnswer} typed="" question="Điều khoản thế nào?" />);
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Khách đồng ý điều khoản.');
    const chipText = container.querySelector('[data-testid="meeting-ask-chip"]')?.textContent ?? '';
    expect(chipText).toContain('Họp giao ban quý 4');
    expect(chipText).toContain('0:00');
    expect(chipText).not.toContain('NaN');
    expect(chipText).not.toContain('Invalid Date');

    // Rapid synchronous double-click on Copy dispatches only ONE clipboard write.
    const copyBtn = container.querySelector('[data-testid="meeting-ask-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);

    // Switching slug on AskResult while copy is in-flight cancels copy feedback and ignores late resolution.
    await render(<AskResult slug="org-b" answer={malformedAnswer} typed="" question="Điều khoản thế nào?" />);
    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe('');

    // After slug switch, copy lock is released and a new copy succeeds cleanly.
    const secondWrite = vi.fn(async () => undefined);
    stubClipboard(secondWrite);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(secondWrite).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe(
      en.meetings.ask.workbench.copiedAnswerStatus,
    );
  });

  it('scopes all DOM IDs via useId() across concurrent cards, preserves ARIA wiring and separated alert/polite regions, and keeps >= 44px targets', async () => {
    const reqPending = deferred<AskAnswer>();
    rpcState.askHandler = async () => reqPending.promise;

    const { container, render } = mountStrict(
      <div>
        <MeetingAsk slug="org-a" />
        <MeetingAsk slug="org-b" />
      </div>,
      'en',
    );
    await render();

    const cards = container.querySelectorAll('[data-testid="meeting-ask"]');
    expect(cards).toHaveLength(2);

    // Reveal counters on both cards and verify unique IDs wired into aria-describedby.
    for (const card of cards) {
      const input = card.querySelector('[data-testid="meeting-ask-input"]');
      await act(async () => {
        typeTextarea(input, 'a'.repeat(Math.ceil(ASK_QUESTION_MAX * 0.8)));
      });
    }
    const counterIds = cards.map((card) => card.querySelector('[data-testid="meeting-ask-counter"]')?.id ?? '');
    expect(counterIds[0]).toBeTruthy();
    expect(counterIds[1]).toBeTruthy();
    expect(counterIds[0]).not.toBe(counterIds[1]);
    for (let i = 0; i < cards.length; i += 1) {
      const described = (cards[i]!.querySelector('[data-testid="meeting-ask-input"]')?.getAttribute('aria-describedby') ?? '').split(/\s+/);
      expect(described).toContain(counterIds[i]);
    }

    // Trigger tooShort validation on both cards so error IDs mount simultaneously.
    for (const card of cards) {
      const input = card.querySelector('[data-testid="meeting-ask-input"]');
      const form = card.querySelector('form');
      await act(async () => {
        typeTextarea(input, 'hi');
      });
      await act(async () => {
        submitForm(form);
        await flushMicrotasks();
      });
    }

    // Verify zero duplicate DOM IDs across both concurrent MeetingAsk cards.
    const allIds = collectAllIds(container);
    expect(allIds.length).toBeGreaterThanOrEqual(12);
    expect(new Set(allIds).size).toBe(allIds.length);

    for (const card of cards) {
      const labelId = card.getAttribute('aria-labelledby');
      expect(labelId).toBeTruthy();
      const labelEl = card.querySelector(`[id="${labelId}"]`);
      expect(labelEl).not.toBeNull();

      const input = card.querySelector('[data-testid="meeting-ask-input"]');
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
      expect(alertEl?.parentElement?.closest('[aria-live="polite"]')).toBeNull();

      const selectEl = card.querySelector('[data-testid="meeting-ask-window"]');
      expect(selectEl?.id).toBeTruthy();
      expect(selectEl?.className).toContain('max-md:min-h-11');
      expect(card.querySelector(`[for="${selectEl?.id}"]`)).not.toBeNull();

      expect(card.querySelector('[data-testid="meeting-ask-submit"]')?.className).toContain('max-md:min-h-11');
      expect(card.querySelector('[data-testid="meeting-ask-clear"]')?.className).toContain('max-md:min-h-11');
      for (const btn of card.querySelectorAll('button')) {
        expect(btn.className).toContain('max-md:min-h-11');
      }
    }

    // Verify pending status uses role="status" + aria-live="polite" and failed AskResult alert stays outside aria-live="polite".
    const firstCard = cards[0]!;
    await act(async () => {
      typeTextarea(firstCard.querySelector('[data-testid="meeting-ask-input"]'), 'What pricing terms were agreed for Q4?');
    });
    await act(async () => {
      submitForm(firstCard.querySelector('form'));
      await flushMicrotasks();
    });
    const statusEl = firstCard.querySelector('[data-testid="meeting-ask-status"]');
    expect(statusEl?.getAttribute('role')).toBe('status');
    expect(statusEl?.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      reqPending.resolve({
        state: 'failed',
        errorCode: 'ASK_TIMEOUT',
        sentences: [],
        sources: [],
        hits: [],
        dropped: 0,
      });
      await flushMicrotasks();
    });
    const failedAlert = firstCard.querySelector('[data-testid="meeting-ask-failed"]')?.querySelector('[role="alert"]');
    expect(failedAlert).not.toBeNull();
    expect(failedAlert?.parentElement?.closest('[aria-live="polite"]')).toBeNull();
  });

  it('scrubs invisible/NFD questions, guards IME shortcuts, ignores invalid windows, and deduplicates chips / guards non-finite dropped (#10820)', async () => {
    rpcState.askHandler = async () => sampleAnswer('Đã trả lời.');

    const { container, render } = mountStrict(<MeetingAsk slug="org-a" />, 'en');
    await render();

    const textarea = container.querySelector('[data-testid="meeting-ask-input"]');
    const form = container.querySelector('form');
    const windowSelect = container.querySelector('[data-testid="meeting-ask-window"]');

    // 1. Invisible-only input triggers tooShort and dispatches zero paid Vy RPCs.
    await act(async () => {
      typeTextarea(textarea, '\u200B\u200B\u200B\u200B\u202E\uFEFF');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(textarea?.getAttribute('aria-invalid')).toBe('true');

    // 2. IME composition blocks Ctrl+Enter submit and Escape clear (both isComposing and Safari keyCode 229).
    const nfdQuestion = 'Gia\u0301 ba\u0301n quy\u0301 4 la\u0300 bao nhie\u0302u?';
    await act(async () => {
      typeTextarea(textarea, nfdQuestion);
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true });
      keyDown(textarea, { key: 'Enter', metaKey: true, keyCode: 229 });
      keyDown(textarea, { key: 'Escape', isComposing: true });
      keyDown(textarea, { key: 'Escape', keyCode: 229 });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(0);
    expect((textarea as FakeDomNode | null)?.value).toBe(nfdQuestion);

    // 3. Invalid window value outside ASK_WINDOWS is ignored so askWindow stays 'all' (omitted on submit).
    await act(async () => {
      if (!windowSelect) throw new Error('missing windowSelect');
      valueSetter.call(windowSelect, '__proto__');
      windowSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });

    // 4. Submitting NFD Vietnamese question composes to NFC and omits window (remained 'all').
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(rpcState.askCalls[0]?.question).toBe(nfdQuestion.normalize('NFC'));
    expect(rpcState.askCalls[0]).not.toHaveProperty('window');

    // 5. AI-off mode also rejects invisible-only input without triggering plain transcript search.
    rpcState.askStatus = { enabled: false, reason: 'off', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.searchHandler = async () => ({ hits: [sampleHit()], hasMore: false, capped: false });
    await render(<MeetingAsk slug="org-a" />);
    expect(container.querySelector('[data-testid="meeting-ask-blocked"]')).not.toBeNull();
    await act(async () => {
      typeTextarea(container.querySelector('[data-testid="meeting-ask-input"]'), '\u200B\u200C\u200D\uFEFF');
    });
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(rpcState.searchCalls).toHaveLength(0);

    // 6. AskResult deduplicates repeated citation indices, drops out-of-bounds indices, and suppresses non-finite dropped counts.
    const dupAnswer: AskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        {
          text: 'Chốt giá Q4.',
          sources: [0, 0, 1, 0, -1, 99, 1.5, Number.NaN] as unknown as number[],
        },
      ],
      sources: [
        sampleHit({ meetingId: MEETING_A, segmentId: SEG_A, meetingTitle: 'Cuộc họp A' }),
        sampleHit({ meetingId: MEETING_B, segmentId: SEG_B, meetingTitle: 'Cuộc họp B' }),
      ],
      hits: [],
      dropped: Number.POSITIVE_INFINITY,
    };
    await render(<AskResult slug="org-a" answer={dupAnswer} typed="" question="Chốt giá?" />);
    const chips = container.querySelectorAll('[data-testid="meeting-ask-chip"]');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toContain('Cuộc họp A');
    expect(chips[1]?.textContent).toContain('Cuộc họp B');
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toContain('Left out');

    // Fractional positive dropped count renders floored integer.
    await render(<AskResult slug="org-a" answer={{ ...dupAnswer, dropped: 2.9 }} typed="" question="Chốt giá?" />);
    expect(container.textContent).toContain(en.meetings.ask.dropped.replace('{count}', '2'));
    expect(container.textContent).not.toContain('2.9');
  });
});
