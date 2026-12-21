// SPDX-License-Identifier: AGPL-3.0-only
// MeetingAsk hardening (#10820): org-switch state reset, synchronous Vy double-submit and starter lock, invisible/NFD
// question rejection, deduplicated and bounds-checked citation chips, finite budget/token/date/clock display, useId()
// scoped DOM ids, IME-safe shortcuts, a copy lock, budget refresh after a paid call, and the AI-off plain search fallback.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_QUESTION_MIN, type AskAnswer, type AskInput, type AskStatus, type MeetingSearchHit, type MeetingSearchResult } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000010820';
const SEG_A = '10000000-0000-4000-8000-000000010820';

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  askStatus: null as AskStatus | null,
  aiMeter: null as MockMeter | null,
  askCalls: [] as AskInput[],
  askHandler: null as null | ((input: AskInput) => Promise<AskAnswer>),
  searchCalls: [] as Array<Record<string, unknown>>,
  searchHandler: null as null | ((input: Record<string, unknown>) => Promise<MeetingSearchResult>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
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
                if (route === 'meetings.ask.status') return state.askStatus;
                if (route === 'ai.meter') return state.aiMeter;
                if (route === 'meetings.search') {
                  const input = opts?.input ?? {};
                  state.searchCalls.push(input);
                  if (!state.searchHandler) return { hits: [], hasMore: false, capped: false };
                  return state.searchHandler(input);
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
              state.askCalls.push(typed);
              if (!state.askHandler) throw new Error('missing askHandler');
              return state.askHandler(typed);
            }
            return null;
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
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
    useParams: () => ({ slug: 'acme' }),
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AskResult, MeetingAsk, budgetLeftPercent, citedPlaces, cleanAskQuestion } = await import('../src/components/meeting-ask.tsx');

const ON_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0294' },
};
const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 40,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp giao ban tuần 12',
  heldAt: '2026-12-01T02:00:00.000Z',
  segmentId: SEG_A,
  startSeconds: 754,
  speakerLabel: 'Chị Lan',
  text: 'Khách A chốt chiết khấu 8% cho hợp đồng năm.',
  stage: 'published',
  ...over,
});

const sampleAnswer = (text: string, hitOver: Partial<MeetingSearchHit> = {}): AskAnswer => ({
  state: 'answered',
  errorCode: null,
  sentences: [{ text, sources: [0] }],
  sources: [sampleHit(hitOver)],
  hits: [],
  dropped: 0,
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

function keyDown(node: FakeDomNode | null, opts: { key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number }): void {
  if (!node) throw new Error('missing keydown target');
  node.dispatchEvent({
    type: 'keydown',
    bubbles: true,
    cancelable: true,
    key: opts.key,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: false,
    isComposing: opts.isComposing ?? false,
    keyCode: opts.keyCode ?? 0,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const INPUT = '[data-testid="meeting-ask-input"]';

describe('MeetingAsk pure hardening helpers (issue 10820)', () => {
  it('cleanAskQuestion strips invisible, bidi and lone-surrogate characters and composes Vietnamese NFD to NFC', () => {
    expect(cleanAskQuestion('​​​​​​​')).toBe('');
    expect(cleanAskQuestion('‮﻿⁦\u0000\uD800  ')).toBe('');
    const nfd = 'Chiết khau'.normalize('NFD');
    expect(cleanAskQuestion(`  ${nfd}​  `)).toBe('Chiết khau'.normalize('NFC'));
    expect(cleanAskQuestion('dòng một\ndòng hai')).toBe('dòng một\ndòng hai');
  });

  it('budgetLeftPercent clamps to [0, 100] and rejects non-finite percents', () => {
    expect(budgetLeftPercent(40)).toBe(60);
    expect(budgetLeftPercent(150)).toBe(0);
    expect(budgetLeftPercent(-50)).toBe(100);
    expect(budgetLeftPercent(Number.NaN)).toBeNull();
    expect(budgetLeftPercent(Number.POSITIVE_INFINITY)).toBeNull();
    expect(budgetLeftPercent(null)).toBeNull();
  });

  it('citedPlaces keeps only distinct integer places inside the sources', () => {
    expect(citedPlaces([0, 0, -1, 1.5, 5, '1' as unknown as number, 1, Number.NaN], 2)).toEqual([0, 1]);
    expect(citedPlaces(null, 3)).toEqual([]);
    expect(citedPlaces([0], 0)).toEqual([]);
  });
});

describe('MeetingAsk StrictMode DOM hardening (issue 10820)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    state.client.clear();
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.askCalls = [];
    state.askHandler = null;
    state.searchCalls = [];
    state.searchHandler = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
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

  function mountStrict(initialNode: ReactNode) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={state.client}>
              <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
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

  it('sends one paid Vy call for a burst of submits, Ctrl+Enter and starter clicks, then refreshes the budget', async () => {
    const req = deferred<AskAnswer>();
    state.askHandler = async () => req.promise;
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();

    const textarea = container.querySelector(INPUT);
    const form = container.querySelector('[data-testid="meeting-ask"]')?.querySelector('form') ?? null;
    await act(async () => {
      typeTextarea(textarea, 'Chiết khấu hợp đồng năm là bao nhiêu?');
    });
    await act(async () => {
      submitForm(form);
      submitForm(form);
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      clickNode(container.querySelector('[data-testid="meeting-ask-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(1);

    await act(async () => {
      req.resolve(sampleAnswer('Chiết khấu 8%.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Chiết khấu 8%.');
    const keys = invalidate.mock.calls.map((call) => JSON.stringify((call[0] as { queryKey?: unknown } | undefined)?.queryKey));
    expect(keys).toContain(JSON.stringify(['ai', 'meter']));
    expect(keys).toContain(JSON.stringify(['meetings', 'ask', 'status']));

    // The lock is released once the call settled: the next question goes out.
    state.askHandler = async () => sampleAnswer('Lần hai.');
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);
  });

  it('rejects an invisible-only question as too short and spends nothing', async () => {
    state.askHandler = async () => sampleAnswer('never');
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    const textarea = container.querySelector(INPUT);
    await act(async () => {
      typeTextarea(textarea, '​​​​​​​​');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(0);
    expect(container.textContent).toContain(viMessages.meetings.ask.tooShort.replace('{min}', String(ASK_QUESTION_MIN)));
  });

  it('ignores Ctrl+Enter during an IME composition', async () => {
    state.askHandler = async () => sampleAnswer('never');
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    const textarea = container.querySelector(INPUT);
    await act(async () => {
      typeTextarea(textarea, 'Chiết khấu hợp đồng năm?');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true, keyCode: 229 });
      keyDown(textarea, { key: 'Escape', isComposing: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(0);
    expect((textarea as FakeDomNode).value).toBe('Chiết khấu hợp đồng năm?');
  });

  it('resets question, window and answer on an org switch and drops the last org late answer', async () => {
    const slow = deferred<AskAnswer>();
    state.askHandler = async () => slow.promise;
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();

    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-ask-window"]'), 'days90');
    });
    const textarea = container.querySelector(INPUT);
    await act(async () => {
      typeTextarea(textarea, 'Org A private question?');
    });
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(1);
    expect(state.askCalls[0]).toMatchObject({ window: 'days90' });

    await render(<MeetingAsk slug="beta" />);
    expect((container.querySelector(INPUT) as FakeDomNode | null)?.value).toBe('');
    expect((container.querySelector('[data-testid="meeting-ask-window"]') as FakeDomNode | null)?.value).toBe('all');

    await act(async () => {
      slow.resolve(sampleAnswer('Leaked org A answer'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Leaked org A answer');

    // The lock of org A does not block org B.
    state.askHandler = async () => sampleAnswer('Org B answer');
    await act(async () => {
      typeTextarea(container.querySelector(INPUT), 'Org B question here?');
    });
    await act(async () => {
      keyDown(container.querySelector(INPUT), { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(2);
    expect(state.askCalls[1]).not.toHaveProperty('window');
    expect(container.querySelector('[data-testid="meeting-ask-answer"]')?.textContent).toContain('Org B answer');
  });

  it('ignores a window value outside ASK_WINDOWS', async () => {
    state.askHandler = async () => sampleAnswer('ok');
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    // Force a value no option carries, as a tampered DOM would: the select stays on "all" and no window is sent.
    const select = container.querySelector('[data-testid="meeting-ask-window"]');
    if (!select) throw new Error('missing select');
    await act(async () => {
      valueSetter.call(select, '__proto__');
      select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await act(async () => {
      typeTextarea(container.querySelector(INPUT), 'Chiết khấu hợp đồng năm?');
    });
    await act(async () => {
      keyDown(container.querySelector(INPUT), { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(1);
    expect(state.askCalls[0]).not.toHaveProperty('window');
  });

  it('never shows NaN or out-of-range budget and token figures', async () => {
    state.askStatus = { enabled: true, reason: null, estimate: { inputTokens: Number.NaN, outputTokens: 600, cost: null } };
    state.aiMeter = { ...OK_METER, percent: Number.NaN };
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    expect(container.textContent).not.toContain('NaN');
    expect(container.querySelector('[data-testid="meeting-ask-budget"]')).toBeNull();
  });

  it('clamps a negative used percent to 100% left', async () => {
    state.aiMeter = { ...OK_METER, percent: -50 };
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-budget"]')?.textContent).toContain('100');
    expect(container.textContent).not.toContain('150');
  });

  it('gives each mounted box its own label, input and hint ids', async () => {
    const { container, render } = mountStrict(
      <>
        <MeetingAsk slug="acme" />
        <MeetingAsk slug="acme" />
      </>,
    );
    await render();
    const inputs = container.querySelectorAll(INPUT);
    expect(inputs).toHaveLength(2);
    const ids = inputs.map((node) => node.getAttribute('id'));
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    const labels = container.querySelectorAll('label').map((node) => node.getAttribute('for'));
    expect(labels).toContain(ids[0]);
    expect(labels).toContain(ids[1]);
    const describedBy = inputs.map((node) => node.getAttribute('aria-describedby') ?? '');
    expect(describedBy[0]).not.toBe(describedBy[1]);
    expect(describedBy[0]).not.toContain('meeting-ask-hint');
  });

  it('AskResult drops duplicate and out-of-bounds chips and survives a bad date, clock and dropped count', async () => {
    const answer: AskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [{ text: 'Câu có nguồn.', sources: [0, 0, 5, -1] }],
      sources: [sampleHit({ heldAt: '2026-02-30T00:00:00.000Z', startSeconds: Number.NaN })],
      hits: [],
      dropped: Number.NaN,
    };
    const { container, render } = mountStrict(<AskResult slug="acme" answer={answer} typed="nguồn" question="Câu hỏi?" />);
    await render();
    const chips = container.querySelectorAll('[data-testid="meeting-ask-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toContain('0:00');
    expect(container.textContent).not.toContain('Invalid');
    expect(container.textContent).not.toContain('NaN');
  });

  it('AskResult copies once for a double click and resets copy feedback on an org switch', async () => {
    const pending = deferred<void>();
    const writeText = vi.fn(async () => pending.promise);
    stubClipboard(writeText);
    const answer = sampleAnswer('Câu trả lời.');
    const { container, render } = mountStrict(<AskResult slug="acme" answer={answer} typed="" question="Câu hỏi?" />);
    await render();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      clickNode(container.querySelector('[data-testid="meeting-ask-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe(viMessages.meetings.ask.workbench.copiedAnswerStatus);

    await render(<AskResult slug="beta" answer={answer} typed="" question="Câu hỏi?" />);
    expect(container.querySelector('[data-testid="meeting-ask-copy-status"]')?.textContent).toBe('');
  });

  it('falls back to the plain transcript search when Vy is off', async () => {
    state.askStatus = { enabled: false, reason: 'off', estimate: null };
    state.searchHandler = async () => ({ hits: [sampleHit({ text: 'Cam kết giao hàng trước thứ Sáu' })], hasMore: false, capped: false });
    const { container, render } = mountStrict(<MeetingAsk slug="acme" />);
    await render();
    await act(async () => {
      typeTextarea(container.querySelector(INPUT), 'Cam kết giao hàng?');
    });
    await act(async () => {
      keyDown(container.querySelector(INPUT), { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(state.askCalls).toHaveLength(0);
    expect(state.searchCalls.length).toBeGreaterThan(0);
    expect(container.querySelector('[data-testid="meeting-ask-plain"]')).not.toBeNull();
  });
});
