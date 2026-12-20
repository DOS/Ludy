// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM and SSR hardening tests for MeetingDecisionsAsk and DecisionAskResult (#10741):
// 1. Org-switch (slug) state isolation and in-flight Vy response fencing without relying on parent key remount.
// 2. Synchronous askInFlightRef double-submit lock across submit, shortcut, starter chips, Clear, and unmount.
// 3. Budget status and AI meter invalidation on ask settlement (gated to active org while mounted).
// 4. Invisible/bidi/control/surrogate stripping and Unicode code point counting before ASK_QUESTION_MIN validation.
// 5. Non-finite guards for ai.percent, tokens, dropped count, and sentence.sources validation + per-sentence dedup.
// 6. Synchronous copyInFlightRef lock, slug/answer/question reset, and leak-free timer cleanup in DecisionAskResult.
// 7. Scoped useId() DOM IDs across two mounted instances, hasContentOrResult Clear visibility, 44px targets, polite live regions, and AI-off hiding.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_MAX,
  type AskStatus,
  type DecisionAskAnswer,
  type DecisionAskInput,
  type DecisionRegisterRow,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { ScopeFilters } from '../src/lib/decision-filters.ts';
import { ASK_COPY_FEEDBACK_MS } from '../src/lib/meeting-ask-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000010741';
const MEETING_B = '00000000-0000-4000-8000-000000010742';
const SERIES_A = '10000000-0000-4000-8000-000000010741';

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
  askCalls: [] as DecisionAskInput[],
  askHandler: null as null | ((input: DecisionAskInput) => Promise<DecisionAskAnswer>),
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    rpcState.toasts.push(tone === undefined ? { message } : { message, tone });
  },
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
                if (route === 'meetings.ask.status') {
                  return rpcState.askStatus;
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
            if (route === 'meetings.decisions.ask') {
              const typed = input as DecisionAskInput;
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

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers input/change listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DecisionAskResult, MeetingDecisionsAsk, cleanAskQuestion } = await import(
  '../src/components/meeting-decisions-ask.tsx'
);

const EMPTY_FILTERS: ScopeFilters = { seriesId: '', dealId: '', projectId: '', from: '', to: '' };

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

const sampleRow = (over: Partial<DecisionRegisterRow> = {}): DecisionRegisterRow => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp giao ban tuần 15',
  heldAt: '2026-12-12T02:00:00.000Z',
  heldOn: '2026-12-12',
  seriesId: SERIES_A,
  position: 1,
  text: 'Chốt chiết khấu 7% cho khách hàng năm.',
  ...over,
});

const sampleAnswer = (
  text: string,
  over: Partial<DecisionAskAnswer> = {},
  rowOver: Partial<DecisionRegisterRow> = {},
): DecisionAskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleRow(rowOver)],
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

describe('MeetingDecisionsAsk & DecisionAskResult StrictMode DOM hardening (#10741)', () => {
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
    rpcState.toasts = [];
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

  function stubClipboard(writeText: (text: string) => Promise<void>): void {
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

  it('wipes all state on org slug change and fences stale in-flight Vy responses and cache invalidations', async () => {
    const reqOrgA = deferred<DecisionAskAnswer>();
    const reqOrgB = deferred<DecisionAskAnswer>();
    const queue = [reqOrgA, reqOrgB];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra ask call');
      return next.promise;
    };

    const { container, render } = mountStrict(<MeetingDecisionsAsk slug="org-a" filters={EMPTY_FILTERS} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const form = container.querySelector('form');

    await act(async () => {
      typeTextarea(textarea, 'Chính sách chiết khấu của Org A?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(container.textContent).toContain(viMessages.meetings.decisions.ask.running);

    // Switch org slug in place (same filters, no key remount) while Org A request is still pending.
    await render(<MeetingDecisionsAsk slug="org-b" filters={EMPTY_FILTERS} />);
    expect((container.querySelector('[data-testid="decision-ask-input"]') as FakeDomNode | null)?.value).toBe('');
    expect(container.textContent).not.toContain(viMessages.meetings.decisions.ask.running);
    expect(container.querySelector('[data-testid="decision-ask-clear"]')).toBeNull();

    // Org B can immediately submit a fresh question because askInFlightRef was released on slug switch.
    const textareaB = container.querySelector('[data-testid="decision-ask-input"]');
    const formB = container.querySelector('form');
    await act(async () => {
      typeTextarea(textareaB, 'Chính sách chiết khấu của Org B?');
    });
    await act(async () => {
      submitForm(formB);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Late resolution from Org A must be dropped completely without unlocking Org B or invalidating Org B cache.
    invalidateSpy.mockClear();
    await act(async () => {
      reqOrgA.resolve(sampleAnswer('Bí mật của Org A không được lộ.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Bí mật của Org A không được lộ.');
    expect(container.textContent).toContain(viMessages.meetings.decisions.ask.running);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Org B's lock must still hold until Org B settles.
    await act(async () => {
      submitForm(formB);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    // Resolving Org B renders Org B's answer with Org B href and invalidates Org B's status and AI meter.
    await act(async () => {
      reqOrgB.resolve(sampleAnswer('Quyết định hợp lệ của Org B.', {}, { meetingId: MEETING_B }));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')?.textContent).toContain('Quyết định hợp lệ của Org B.');
    expect(container.querySelector('[data-testid="decision-ask-chip"]')?.getAttribute('href')).toBe(`/org-b/meetings/${MEETING_B}`);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // Switching to Org C after an answer wipes text, answer, and error state cleanly.
    await render(<MeetingDecisionsAsk slug="org-c" filters={EMPTY_FILTERS} />);
    expect((container.querySelector('[data-testid="decision-ask-input"]') as FakeDomNode | null)?.value).toBe('');
    expect(container.querySelector('[data-testid="decision-ask-answer"]')).toBeNull();
    expect(container.querySelector('[data-testid="decision-ask-clear"]')).toBeNull();
  });

  it('prevents same-tick double-submits across submit, shortcut, and starter chips, releases lock on Clear/unmount, and refreshes budget on settle', async () => {
    const req1 = deferred<DecisionAskAnswer>();
    const req2 = deferred<DecisionAskAnswer>();
    const req3 = deferred<DecisionAskAnswer>();
    const req4 = deferred<DecisionAskAnswer>();
    const req5 = deferred<DecisionAskAnswer>();
    const queue = [req1, req2, req3, req4, req5];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra ask call');
      return next.promise;
    };

    const { container, render, root } = mountStrict(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    await render();

    const invalidateSpy = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const form = container.querySelector('form');

    // Same-tick double submit + Ctrl+Enter fires at most 1 metered Vy request.
    await act(async () => {
      typeTextarea(textarea, 'Quyết định về giá bán quý 4?');
    });
    await act(async () => {
      submitForm(form);
      submitForm(form);
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);

    // Update backend budget/status before settlement to verify fresh invalidation updates UI.
    rpcState.askStatus = ON_STATUS;
    rpcState.aiMeter = { ...OK_METER, state: 'warn', percent: 90 };
    await act(async () => {
      req1.resolve(sampleAnswer('Đã chốt bảng giá mới.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')?.textContent).toContain('Đã chốt bảng giá mới.');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });
    expect(container.querySelector('[data-testid="decision-ask-budget"]')?.textContent).toContain('10%');

    // Rapid clicks across two different starter chips in one tick fire only the first and keep its text.
    const decisionsChip = container.querySelector('[data-testid="decision-ask-starter-decisions"]');
    const pricingChip = container.querySelector('[data-testid="decision-ask-starter-pricing"]');
    await act(async () => {
      clickNode(decisionsChip);
      clickNode(pricingChip);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    expect((textarea as FakeDomNode).value).toBe(viMessages.meetings.decisions.ask.workbench.starters.decisions.question);

    // Rejecting req2 releases askInFlightRef and still invalidates status so blocked state updates.
    invalidateSpy.mockClear();
    await act(async () => {
      req2.reject(new Error('network_blip'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('network_blip');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });

    // Start req3, click Clear while in flight -> lock releases immediately, focus returns to textarea, and stale req3 is dropped.
    await act(async () => {
      typeTextarea(textarea, 'Câu hỏi đang chạy rồi bấm xóa?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(3);

    const clearBtn = container.querySelector('[data-testid="decision-ask-clear"]');
    await act(async () => {
      clickNode(clearBtn);
      await flushMicrotasks();
    });
    expect((textarea as FakeDomNode).value).toBe('');
    expect(globalThis.document.activeElement).toBe(textarea);

    await act(async () => {
      typeTextarea(textarea, 'Câu hỏi mới sau khi bấm xóa?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(4);

    await act(async () => {
      req3.resolve(sampleAnswer('Câu trả lời cũ đã bị xóa không được hiện.'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('Câu trả lời cũ đã bị xóa không được hiện.');

    await act(async () => {
      req4.resolve(sampleAnswer('Câu trả lời mới sau khi xóa.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-answer"]')?.textContent).toContain('Câu trả lời mới sau khi xóa.');

    // Unmount mid-flight drops late settlement without invalidating cache.
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(5);
    invalidateSpy.mockClear();
    await act(async () => {
      root.unmount();
      domHarness.setMountedRoot(null);
      await flushMicrotasks();
    });
    await act(async () => {
      req5.resolve(sampleAnswer('Không được cập nhật sau unmount.'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('rejects invisible-only, lone-surrogate, and short multi-code-unit prompts locally without spending Vy budget', async () => {
    expect(cleanAskQuestion('\u200B\u200C\u200D\u202E\u2066\uFEFF\u0007\u3164\u2800')).toBe('');
    expect(cleanAskQuestion('\u00AD\u034F\uFE0F\uFFA0\u{E0001}\u{E0020}')).toBe('');
    expect(cleanAskQuestion('\uD800\uD800\uD800\uD800\uD800\uD800')).toBe('');
    expect(cleanAskQuestion('  Chiết\u200B  khấu\u202E\t5%?\uFEFF  ')).toBe('Chiết khấu 5%?');

    rpcState.askHandler = async () => sampleAnswer('Chiết khấu 5%.');

    const { container, render } = mountStrict(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    await render();

    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const form = container.querySelector('form');

    const invalidInputs = [
      '\u200B\u200C\u200D\u202E\u2066\uFEFF\u0007\u3164\u2800',
      '\u00A0\u2003\u3000\u00A0\u2003\u3000',
      '\uD800\uD800\uD800\uD800\uD800\uD800',
      '😀😀😀',
      'e\u0302\u0301a\u0302\u0300o\u0302\u0309',
      'a\u200B\u200B\u200B\u200B\u200Bb',
    ];

    for (const raw of invalidInputs) {
      await act(async () => {
        typeTextarea(textarea, raw);
      });
      await act(async () => {
        submitForm(form);
        await flushMicrotasks();
      });
      expect(rpcState.askCalls).toHaveLength(0);
      expect(textarea?.getAttribute('aria-invalid')).toBe('true');
      const describedByIds = (textarea?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      expect(describedByIds).toHaveLength(3);
      expect(container.querySelector(`[id="${describedByIds[2]!}"]`)?.textContent).toContain(
        viMessages.meetings.ask.tooShort.replace('{min}', '6'),
      );
    }

    // Mixed valid question with invisible/bidi characters is cleaned before sending to Vy.
    await act(async () => {
      typeTextarea(textarea, '  Chiết\u200B khấu\u202E 5%?\uFEFF  ');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toEqual([{ question: 'Chiết khấu 5%?' }]);
    expect(textarea?.getAttribute('aria-invalid')).toBeNull();
  });

  it('guards non-finite ai.percent, tokens, dropped counts, and invalid/duplicate sentence.sources indices', async () => {
    // Non-finite ai.percent and tokens never render NaN or Infinity.
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cost: null },
    };
    rpcState.aiMeter = { ...OK_METER, percent: Number.NaN };

    const { container, render } = mountStrict(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    await render();

    expect(container.querySelector('[data-testid="decision-ask-budget"]')).toBeNull();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');

    // Out-of-range negative percent clamps remaining budget to 100%; overflowing tokens sum is dropped safely.
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 1e308, outputTokens: 1e308, cost: null },
    };
    rpcState.aiMeter = { ...OK_METER, percent: -25 };
    await act(async () => {
      await rpcState.scopedClient.invalidateQueries();
      await flushMicrotasks();
    });
    await render(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    expect(container.querySelector('[data-testid="decision-ask-budget"]')?.textContent).toContain('100%');
    expect(container.textContent).not.toContain('Infinity');

    // Over-100% percent clamps remaining budget to 0% and finite tokens render cleanly.
    rpcState.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 6800, outputTokens: 600, cost: null },
    };
    rpcState.aiMeter = { ...OK_METER, percent: 135 };
    await act(async () => {
      await rpcState.scopedClient.invalidateQueries();
      await flushMicrotasks();
    });
    await render(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    expect(container.querySelector('[data-testid="decision-ask-budget"]')?.textContent).toContain('0%');
    expect(container.textContent).toContain('7400');

    // DecisionAskResult filters out non-integer/negative/OOB/non-number indices, deduplicates per sentence, and guards dropped.
    const rowA = sampleRow({ meetingId: MEETING_A, meetingTitle: 'Họp A' });
    const rowB = sampleRow({ meetingId: MEETING_B, meetingTitle: 'Họp B' });
    const badAnswer: DecisionAskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        {
          text: 'Quyết định có nguồn lẫn lộn.',
          sources: [-1, 0, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 99, '0' as unknown as number, 1, 1],
        },
        {
          text: 'Quyết định toàn chỉ số lỗi.',
          sources: [-2, Number.NaN, 42],
        },
      ],
      sources: [rowA, rowB],
      hits: [],
      dropped: Number.POSITIVE_INFINITY,
    };

    await render(<DecisionAskResult slug="acme" answer={badAnswer} question="Kiểm tra nguồn?" />);
    const chips = container.querySelectorAll('[data-testid="decision-ask-chip"]');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_A}`);
    expect(chips[1]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_B}`);
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toContain('NaN');
  });

  it('locks DecisionAskResult copy against concurrent clicks and resets copy state and timer on slug/answer/question change and unmount', async () => {
    const firstCopy = deferred<void>();
    const secondCopy = deferred<void>();
    const copyQueue = [firstCopy, secondCopy];
    const writeText = vi.fn(() => {
      const next = copyQueue.shift();
      if (!next) return Promise.resolve();
      return next.promise;
    });
    stubClipboard(writeText);

    const ans = sampleAnswer('Chốt ngân sách marketing.');
    const { container, render, root } = mountStrict(<DecisionAskResult slug="org-a" answer={ans} question="Ngân sách?" />);
    await render();

    const copyBtn = container.querySelector('[data-testid="decision-ask-copy"]');
    // Rapid double click invokes clipboard once and disables button while pending.
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect((copyBtn as FakeDomNode).disabled).toBe(true);

    // Switching slug while copy is in flight resets state, releases lock, and ignores stale resolution.
    await render(<DecisionAskResult slug="org-b" answer={ans} question="Ngân sách?" />);
    expect((container.querySelector('[data-testid="decision-ask-copy"]') as FakeDomNode | null)?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      firstCopy.resolve(undefined);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe('');

    // Copy in org-b succeeds, shows polite status, then auto-resets after ASK_COPY_FEEDBACK_MS.
    vi.useFakeTimers();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    await act(async () => {
      secondCopy.resolve(undefined);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.decisions.ask.workbench.copiedAnswerStatus,
    );

    // Changing question prop cancels active feedback timer immediately.
    await render(<DecisionAskResult slug="org-b" answer={ans} question="Câu hỏi khác?" />);
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe('');
    expect(vi.getTimerCount()).toBe(0);

    // Trigger another copy and verify timer resets back to idle after ASK_COPY_FEEDBACK_MS.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.decisions.ask.workbench.copiedAnswerStatus,
    );
    await act(async () => {
      vi.advanceTimersByTime(ASK_COPY_FEEDBACK_MS + 10);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="decision-ask-copy-status"]')?.textContent).toBe('');

    // Unmount with an active copy timer leaves zero pending timers.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="decision-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      root.unmount();
      domHarness.setMountedRoot(null);
      await flushMicrotasks();
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drives Clear button visibility from hasContentOrResult including visibleError after text is cleared', async () => {
    rpcState.askHandler = async () => {
      throw new Error('server_busy');
    };

    const { container, render } = mountStrict(<MeetingDecisionsAsk slug="acme" filters={EMPTY_FILTERS} />);
    await render();

    expect(container.querySelector('[data-testid="decision-ask-clear"]')).toBeNull();

    const textarea = container.querySelector('[data-testid="decision-ask-input"]');
    const form = container.querySelector('form');
    await act(async () => {
      typeTextarea(textarea, 'Tại sao đơn bị trễ?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('server_busy');

    // Clear the typed text manually; Clear button must stay visible because error/asked result is still displayed.
    await act(async () => {
      typeTextarea(textarea, '');
    });
    expect((textarea as FakeDomNode).value).toBe('');
    const clearBtn = container.querySelector('[data-testid="decision-ask-clear"]');
    expect(clearBtn).not.toBeNull();

    // Pressing Escape clears the remaining error and hides Clear button.
    await act(async () => {
      keyDown(textarea, { key: 'Escape' });
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('server_busy');
    expect(container.querySelector('[data-testid="decision-ask-clear"]')).toBeNull();

    // Inverted date filters show dateInvalid, wire aria-describedby, and show Clear button.
    const badDateFilters: ScopeFilters = { ...EMPTY_FILTERS, from: '2026-12-20', to: '2026-12-01' };
    await render(<MeetingDecisionsAsk slug="acme" filters={badDateFilters} />);
    await act(async () => {
      typeTextarea(textarea, 'Quyết định tháng 12 là gì?');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);
    expect(textarea?.getAttribute('aria-invalid')).toBe('true');
    const dateDescribedBy = (textarea?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    expect(dateDescribedBy).toHaveLength(3);
    expect(container.querySelector(`[id="${dateDescribedBy[2]!}"]`)?.textContent).toContain(
      viMessages.meetings.decisions.dateOrder,
    );
    expect(container.querySelector('[data-testid="decision-ask-clear"]')).not.toBeNull();
  });

  it('scopes all DOM IDs uniquely across two mounted instances, keeps 44px mobile targets and polite live regions, and hides cleanly when AI is off', async () => {
    // Two instances mounted simultaneously must have zero duplicate DOM IDs.
    const { container, render } = mountStrict(
      <div>
        <MeetingDecisionsAsk slug="org-a" filters={EMPTY_FILTERS} />
        <MeetingDecisionsAsk slug="org-b" filters={{ ...EMPTY_FILTERS, seriesId: SERIES_A }} />
      </div>,
    );
    await render();

    const boxes = container.querySelectorAll('[data-testid="meeting-decisions-ask"]');
    expect(boxes).toHaveLength(2);

    // Fill both inputs past counter threshold so label, input, counter, hint, shortcutHint are all rendered.
    const longPrompt = 'a'.repeat(ASK_QUESTION_MAX - 10);
    for (const box of boxes) {
      const textarea = box.querySelector('[data-testid="decision-ask-input"]');
      await act(async () => {
        typeTextarea(textarea, longPrompt);
      });
    }

    const allIds: string[] = [];
    for (const box of boxes) {
      const label = box.querySelector('label');
      const textarea = box.querySelector('[data-testid="decision-ask-input"]');
      const counter = box.querySelector('[data-testid="decision-ask-counter"]');
      expect(label?.id).toBeTruthy();
      expect(textarea?.id).toBeTruthy();
      expect(counter?.id).toBeTruthy();
      expect(label?.getAttribute('for')).toBe(textarea?.id);

      const describedBy = (textarea?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      expect(describedBy).toHaveLength(3);
      expect(describedBy).toContain(counter?.id);
      for (const refId of describedBy) {
        expect(box.querySelector(`[id="${refId}"]`)).not.toBeNull();
        allIds.push(refId);
      }
      allIds.push(label!.id, textarea!.id);

      // Mobile 44px touch targets and polite live region preserved.
      expect(box.querySelector('[data-testid="decision-ask-submit"]')?.className).toContain('max-md:min-h-11');
      expect(box.querySelector('[data-testid="decision-ask-clear"]')?.className).toContain('max-md:min-h-11');
      expect(box.querySelector('[data-testid="decision-ask-starter-decisions"]')?.className).toContain('max-md:min-h-11');
      expect(box.querySelector('[aria-live="polite"]')).not.toBeNull();
    }

    expect(new Set(allIds).size).toBe(allIds.length);
    for (const legacyId of [
      'decision-ask-label',
      'decision-ask-input',
      'decision-ask-counter',
      'decision-ask-hint',
      'decision-ask-shortcut-hint',
    ]) {
      expect(allIds).not.toContain(legacyId);
    }

    // SSR two-instance check also produces zero duplicate id attributes.
    const ssrClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    ssrClient.setQueryData(['meetings', 'ask', 'status', {}], { enabled: false, reason: 'paused', estimate: null });
    ssrClient.setQueryData(['ai', 'meter', { module: 'meetings' }], OK_METER);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={ssrClient}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <div>
            <MeetingDecisionsAsk slug="org-a" filters={EMPTY_FILTERS} />
            <MeetingDecisionsAsk slug="org-b" filters={EMPTY_FILTERS} />
          </div>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const ssrIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
    expect(ssrIds.length).toBeGreaterThanOrEqual(8);
    expect(new Set(ssrIds).size).toBe(ssrIds.length);

    // AI-off hides the ask box cleanly.
    ssrClient.clear();
    ssrClient.setQueryData(['meetings', 'ask', 'status', {}], { enabled: false, reason: 'off', estimate: null });
    ssrClient.setQueryData(['ai', 'meter', { module: 'meetings' }], OK_METER);
    const aiOffHtml = renderToStaticMarkup(
      <QueryClientProvider client={ssrClient}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <MeetingDecisionsAsk slug="org-a" filters={EMPTY_FILTERS} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(aiOffHtml).toBe('');
  });
});
