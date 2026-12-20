// SPDX-License-Identifier: AGPL-3.0-only
// StrictMode mounted DOM hardening tests for MeetingAskThis and AskThisResult (#10586):
// 1. Synchronous inFlightRef double-submit lock across form submit, keyboard shortcut, starter chips, Clear, and unmount.
// 2. Full hasTranscript true -> false teardown and lines query gating (hasTranscript && plain !== null).
// 3. Scoped QueryClient invalidation of meetings.ask.status and ai.meter on ask settlement while mounted on active meeting.
// 4. Finite non-negative startSeconds guards and integer in-bounds source index validation.
// 5. Instance-scoped useId() ARIA IDs, aria-invalid + tooShort aria-describedby wiring, and Clear focus return to textarea.
// 6. Synchronous copyInFlightRef lock and leak-free copyTimerRef cleanup across answer/question changes and unmount.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskAnswer, AskInput, AskLines, AskStatus, MeetingSearchHit } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { ASK_COPY_FEEDBACK_MS } from '../src/lib/meeting-ask-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000010581';
const MEETING_B = '00000000-0000-4000-8000-000000010582';
const SEG_A = '10000000-0000-4000-8000-000000010581';
const SEG_B = '10000000-0000-4000-8000-000000010582';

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
                if (route === 'meetings.ask.status') return rpcState.askStatus;
                if (route === 'ai.meter') return rpcState.aiMeter;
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
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    aiAmount: (v: string) => `$${v}`,
    number: (v: number | bigint | string) => String(v),
  }),
}));

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers input/change listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AskThisResult, MeetingAskThis } = await import('../src/components/meeting-ask-this.tsx');

const ON_STATUS: AskStatus = {
  enabled: true,
  reason: null,
  estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0150' },
};
const OK_METER: MockMeter = {
  aiOn: true,
  state: 'ok',
  percent: 25,
  scope: null,
  resetAt: '2026-12-31T00:00:00.000Z',
};

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_A,
  meetingTitle: 'Họp giao ban tuần 14',
  heldAt: '2026-12-10T02:00:00.000Z',
  segmentId: SEG_A,
  startSeconds: 754,
  speakerLabel: 'Chị Lan',
  text: 'Khách A chốt chiết khấu 8% cho đơn quý 4.',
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

describe('MeetingAskThis & AskThisResult StrictMode DOM hardening (#10586)', () => {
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
    rpcState.linesCalls = [];
    rpcState.linesHandler = null;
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

  it('prevents same-tick double-submits across form submit, Ctrl+Enter, and rapid starter chips, and fences Clear/unmount lock releases', async () => {
    const req1 = deferred<AskAnswer>();
    const req2 = deferred<AskAnswer>();
    const req3 = deferred<AskAnswer>();
    const req4 = deferred<AskAnswer>();
    const req5 = deferred<AskAnswer>();
    const queue = [req1, req2, req3, req4, req5];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra ask call');
      return next.promise;
    };

    const { container, render, root } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />,
    );
    await render();

    const textarea = container.querySelector('[data-testid="ask-this-input"]');
    const form = container.querySelector('form');

    // Same-tick double form submit fires at most 1 metered Vy request.
    await act(async () => {
      typeTextarea(textarea, 'Khách chốt mức chiết khấu nào?');
    });
    await act(async () => {
      submitForm(form);
      submitForm(form);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);

    await act(async () => {
      req1.resolve(sampleAnswer('Chiết khấu 8%.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')?.textContent).toContain('Chiết khấu 8%.');

    // Same-tick double Ctrl+Enter fires at most 1 metered Vy request.
    await act(async () => {
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      keyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);

    await act(async () => {
      req2.resolve(sampleAnswer('Giao hàng trước ngày 20/12.'));
      await flushMicrotasks();
    });

    // Same-tick clicks across two different starter chips fire only the first chip and keep its text.
    const pricingChip = container.querySelector('[data-testid="ask-this-starter-pricing"]');
    const commitmentsChip = container.querySelector('[data-testid="ask-this-starter-commitments"]');
    await act(async () => {
      clickNode(pricingChip);
      clickNode(commitmentsChip);
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(3);
    expect(rpcState.askCalls[2]?.question).toBe(viMessages.meetings.askThis.workbench.starters.pricing.question);
    expect((container.querySelector('[data-testid="ask-this-input"]') as FakeDomNode | null)?.value).toBe(
      viMessages.meetings.askThis.workbench.starters.pricing.question,
    );

    // Clear releases inFlightRef immediately; starting req4 while req3 is still pending keeps req4 locked even after req3 settles late.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-clear"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-blockers"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(4);

    // Late resolution of req3 must be ignored and must NOT unlock req4's inFlightRef.
    await act(async () => {
      req3.resolve(sampleAnswer('Câu trả lời cũ đã hủy'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-decisions"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(4);

    // Resolving req4 displays req4's answer and unlocks for subsequent asks.
    await act(async () => {
      req4.resolve(sampleAnswer('Vướng mắc về tiến độ giao hàng.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')?.textContent).toContain('Vướng mắc về tiến độ giao hàng.');

    // Unmounting while req5 is in flight ignores late settlement cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-decisions"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(5);
    await act(async () => {
      root.unmount();
      domHarness.setMountedRoot(null);
    });
    await act(async () => {
      req5.resolve(sampleAnswer('Không được hiển thị sau khi unmount'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();
  });

  it('tears down ephemeral state, releases inFlightRef, ignores late replies, and disables lines query when hasTranscript flips false on the same meetingId', async () => {
    const req1 = deferred<AskAnswer>();
    const req2 = deferred<AskAnswer>();
    let callNum = 0;
    rpcState.askHandler = async () => {
      callNum += 1;
      return callNum === 1 ? req1.promise : req2.promise;
    };

    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />,
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-pricing"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(1);

    // Flip hasTranscript true -> false on the same meetingId: box unmounts and tears down all state/locks.
    await render(<MeetingAskThis meetingId={MEETING_A} hasTranscript={false} onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="meeting-ask-this"]')).toBeNull();

    // Flip back false -> true on the same meetingId: fresh empty state, stale reply dropped, lock released.
    await render(<MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />);
    expect((container.querySelector('[data-testid="ask-this-input"]') as FakeDomNode | null)?.value).toBe('');
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();

    await act(async () => {
      req1.resolve(sampleAnswer('Câu trả lời cũ trước khi tắt transcript'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Câu trả lời cũ trước khi tắt transcript');

    // Fresh Vy request works immediately because inFlightRef was released on hasTranscript -> false.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-commitments"]'));
      await flushMicrotasks();
    });
    expect(rpcState.askCalls).toHaveLength(2);
    await act(async () => {
      req2.resolve(sampleAnswer('Cam kết mới sau khi có transcript lại.'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-answer"]')?.textContent).toContain('Cam kết mới sau khi có transcript lại.');

    // AI-off plain search: lines runs with transcript, then hasTranscript -> false resets plain and gates lines off.
    rpcState.askStatus = { enabled: false, reason: 'off', estimate: null };
    rpcState.scopedClient.setQueryData(['meetings', 'ask', 'status', {}], rpcState.askStatus);
    rpcState.linesHandler = async () => ({
      lines: [sampleHit({ segmentId: SEG_B, startSeconds: 30, text: 'Dòng tìm kiếm khi tắt AI' })],
    });
    await render(<MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-blockers"]'));
      await flushMicrotasks();
    });
    expect(rpcState.linesCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="ask-this-plain"]')?.textContent).toContain('Dòng tìm kiếm khi tắt AI');

    await render(<MeetingAskThis meetingId={MEETING_A} hasTranscript={false} onJump={() => undefined} />);
    await render(<MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />);
    expect(rpcState.linesCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="ask-this-plain"]')).toBeNull();
  });

  it('invalidates meetings.ask.status and ai.meter on scoped QueryClient on success and error while active, and skips stale settlements', async () => {
    const scopedInvalidate = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const moduleInvalidate = vi.spyOn(rpcState.moduleClient, 'invalidateQueries');

    const okReq = deferred<AskAnswer>();
    const errReq = deferred<AskAnswer>();
    const staleReq = deferred<AskAnswer>();
    const queue = [okReq, errReq, staleReq];
    rpcState.askHandler = async () => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected ask call');
      return next.promise;
    };

    const { container, render } = mountStrict(
      <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />,
    );
    await render();

    // Success settlement invalidates both meetings.ask.status and ai.meter on scoped client only.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-pricing"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      okReq.resolve(sampleAnswer('Đã chốt đơn giá.'));
      await flushMicrotasks();
    });
    expect(scopedInvalidate).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(scopedInvalidate).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });
    expect(scopedInvalidate).toHaveBeenCalledTimes(2);
    expect(moduleInvalidate).not.toHaveBeenCalled();

    // Error settlement also invalidates both status and meter and unlocks retry.
    scopedInvalidate.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-commitments"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      errReq.reject(new Error('AI_BUDGET_EXHAUSTED'));
      await flushMicrotasks();
    });
    expect(scopedInvalidate).toHaveBeenCalledWith({ queryKey: ['meetings', 'ask', 'status'] });
    expect(scopedInvalidate).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });
    expect(scopedInvalidate).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('AI_BUDGET_EXHAUSTED');

    // Stale settlement after switching meetingId must NOT invalidate queries.
    scopedInvalidate.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-starter-blockers"]'));
      await flushMicrotasks();
    });
    await render(<MeetingAskThis meetingId={MEETING_B} hasTranscript onJump={() => undefined} />);
    await act(async () => {
      staleReq.resolve(sampleAnswer('Trả lời trễ của họp A'));
      await flushMicrotasks();
    });
    expect(scopedInvalidate).not.toHaveBeenCalled();
  });

  it('guards malformed/negative/NaN startSeconds and checks integer source index bounds without HTML injection', async () => {
    const jumped: number[] = [];
    const malformedAnswer: AskAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        {
          text: 'Chốt giá <script>alert(1)</script> tại mốc hợp lệ.',
          sources: [-1, 0.5, 99, Number.NaN, 0, 1, 2, 3, 4],
        },
      ],
      sources: [
        sampleHit({ segmentId: 's0', startSeconds: 0 }),
        sampleHit({ segmentId: 's1', startSeconds: 754 }),
        sampleHit({ segmentId: 's2', startSeconds: Number.NaN }),
        sampleHit({ segmentId: 's3', startSeconds: -12 }),
        sampleHit({ segmentId: 's4', startSeconds: Number.POSITIVE_INFINITY }),
      ],
      hits: [],
      dropped: 0,
    };

    const { container, render } = mountStrict(
      <AskThisResult answer={malformedAnswer} onJump={(s) => jumped.push(s)} question="Chốt giá?" />,
    );
    await render();

    const buttons = container.querySelectorAll('[data-testid="ask-this-time"]');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe('0:00');
    expect(buttons[1]?.textContent).toBe('12:34');
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Infinity');
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');

    await act(async () => {
      clickNode(buttons[0] ?? null);
      clickNode(buttons[1] ?? null);
    });
    expect(jumped).toEqual([0, 754]);

    // Plain fallback hits with invalid startSeconds also omit broken time buttons while keeping line text.
    const failedAnswer: AskAnswer = {
      state: 'failed',
      errorCode: 'ASK_TIMEOUT',
      sentences: [],
      sources: [],
      hits: [
        sampleHit({ segmentId: 'h-bad', startSeconds: Number.NaN, text: 'Dòng lỗi thời gian' }),
        sampleHit({ segmentId: 'h-neg', startSeconds: -5, text: 'Dòng âm thời gian' }),
        sampleHit({ segmentId: 'h-ok', startSeconds: 61, text: 'Dòng hợp lệ' }),
      ],
      dropped: 0,
    };
    await render(<AskThisResult answer={failedAnswer} onJump={(s) => jumped.push(s)} />);
    const hitButtons = container.querySelectorAll('[data-testid="ask-this-time"]');
    expect(hitButtons).toHaveLength(1);
    expect(hitButtons[0]?.textContent).toBe('1:01');
    expect(container.textContent).toContain('Dòng lỗi thời gian');
    expect(container.textContent).toContain('Dòng âm thời gian');
    await act(async () => {
      clickNode(hitButtons[0] ?? null);
    });
    expect(jumped).toEqual([0, 754, 61]);
  });

  it('scopes ARIA IDs uniquely via useId(), binds aria-invalid + tooShort aria-describedby, and restores focus to textarea on Clear', async () => {
    const { container, render } = mountStrict(
      <div>
        <MeetingAskThis meetingId={MEETING_A} hasTranscript onJump={() => undefined} />
        <MeetingAskThis meetingId={MEETING_B} hasTranscript onJump={() => undefined} />
      </div>,
    );
    await render();

    const sections = container.querySelectorAll('[data-testid="meeting-ask-this"]');
    expect(sections).toHaveLength(2);
    const ids = container.querySelectorAll('[id]').map((n) => n.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).not.toBe('ask-this-label');
      expect(id).not.toBe('ask-this-input');
      expect(id).not.toBe('ask-this-hint');
      expect(id).not.toBe('ask-this-shortcut-hint');
    }

    // Verify first instance label/input/section wiring, aria-invalid + tooShort describedby, and Clear focus return.
    const firstSection = sections[0]!;
    const labelId = firstSection.getAttribute('aria-labelledby');
    expect(labelId).toBeTruthy();
    const labelNode = firstSection.querySelector('label');
    const textarea = firstSection.querySelector('[data-testid="ask-this-input"]');
    expect(labelNode?.id).toBe(labelId);
    expect(labelNode?.getAttribute('for')).toBe(textarea?.id);
    expect(textarea?.getAttribute('aria-invalid')).toBeNull();

    // Submit a too-short question -> sets aria-invalid="true" and binds tooShort error element ID into aria-describedby.
    await act(async () => {
      typeTextarea(textarea, 'ngắn');
    });
    await act(async () => {
      submitForm(firstSection.querySelector('form'));
      await flushMicrotasks();
    });
    expect(textarea?.getAttribute('aria-invalid')).toBe('true');
    const describedBy = (textarea?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    expect(describedBy).toHaveLength(3);
    const tooShortId = describedBy[2]!;
    const errorNode = firstSection.querySelector(`[id="${tooShortId}"]`);
    expect(errorNode?.textContent).toContain('6');

    // Click Clear -> clears tooShort, removes aria-invalid, and returns focus to textarea.
    const clearBtn = firstSection.querySelector('[data-testid="ask-this-clear"]');
    expect(clearBtn?.className).toContain('max-md:min-h-11');
    clearBtn?.focus();
    await act(async () => {
      clickNode(clearBtn);
      await flushMicrotasks();
    });
    expect(textarea?.value).toBe('');
    expect(textarea?.getAttribute('aria-invalid')).toBeNull();
    expect((textarea?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)).toHaveLength(2);
    expect(document.activeElement).toBe(textarea);
  });

  it('enforces synchronous copyInFlightRef lock and resets copy state and timers cleanly on question change, answer change, and unmount', async () => {
    vi.useFakeTimers();
    const copy1 = deferred<void>();
    const copy2 = deferred<void>();
    const copy3 = deferred<void>();
    const copy4 = deferred<void>();
    const copyQueue = [copy1, copy2, copy3, copy4];
    const writeText = vi.fn(() => {
      const next = copyQueue.shift();
      if (!next) return Promise.resolve();
      return next.promise;
    });
    stubClipboard(writeText);

    const ans1 = sampleAnswer('Kết luận họp lần 1.');
    const ans2 = sampleAnswer('Kết luận họp lần 2.');
    const { container, render, root } = mountStrict(
      <AskThisResult answer={ans1} onJump={() => undefined} question="Câu hỏi 1?" />,
    );
    await render();

    // Same-tick double-click on Copy invokes clipboard only once and disables button while pending.
    const copyBtn = container.querySelector('[data-testid="ask-this-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyBtn?.disabled).toBe(true);

    // Changing question while copy1 is in flight resets state, releases copyInFlightRef, and ignores late copy1 resolve.
    await render(<AskThisResult answer={ans1} onJump={() => undefined} question="Câu hỏi 2?" />);
    expect(container.querySelector('[data-testid="ask-this-copy"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      copy1.resolve(undefined);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe('');

    // Copy for question 2 succeeds, shows copied feedback, and schedules timer.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    await act(async () => {
      copy2.resolve(undefined);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe(
      viMessages.meetings.askThis.workbench.copiedAnswerStatus,
    );

    // Changing answer cancels copy2's active feedback timer immediately and resets to idle.
    await render(<AskThisResult answer={ans2} onJump={() => undefined} question="Câu hỏi 2?" />);
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe('');
    expect(vi.getTimerCount()).toBe(0);

    // Copy for ans2 settles and auto-resets after ASK_COPY_FEEDBACK_MS.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(3);
    await act(async () => {
      copy3.resolve(undefined);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe(
      viMessages.meetings.askThis.workbench.copiedAnswerStatus,
    );
    await act(async () => {
      vi.advanceTimersByTime(ASK_COPY_FEEDBACK_MS);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="ask-this-copy-status"]')?.textContent).toBe('');

    // Unmounting while a copy is pending or timer is active leaves zero pending timers.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="ask-this-copy"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      copy4.resolve(undefined);
      await flushMicrotasks();
    });
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      root.unmount();
      domHarness.setMountedRoot(null);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
