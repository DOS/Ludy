// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM and accessibility tests for the Live Ask Vy mid-call copilot panel (#12364):
// quick slash commands (/nhacviec, /camket, /phanhoi, /tomtat), live: true grounding, source badges
// (Trực tiếp / Ghi chú / Trước họp), liveNotes OFF mode, automatic AI-off fallback to local lines search
// with zero model calls, 1-click copy, keyboard shortcuts (Ctrl/Cmd+Enter IME-safe, Escape clear), and meeting switch reset.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskAnswer, AskLines, AskStatus, MeetingSearchHit } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { LIVE_ASK_SLASH_PROMPTS } from '../src/lib/meeting-record-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_A = '00000000-0000-4000-8000-000000012364';
const MEETING_ID_B = '00000000-0000-4000-8000-000000012365';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  askStatus: {
    enabled: true,
    reason: null,
    estimate: { inputTokens: 800, outputTokens: 250, cost: '0.004500' },
  } as AskStatus,
  aiMeter: { aiOn: true, state: 'ok' as 'ok' | 'warn' | 'stop', resetAt: null as string | null, percent: 25 as number | null },
  askCalls: [] as Array<Record<string, unknown>>,
  linesCalls: [] as Array<Record<string, unknown>>,
  nextAnswer: null as AskAnswer | null,
  nextAskError: null as unknown,
  nextLines: { lines: [] } as AskLines,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetings.ask.status') return state.askStatus;
                if (route === 'ai.meter') return state.aiMeter;
                if (route === 'meetings.ask.lines') {
                  state.linesCalls.push(opts?.input ?? {});
                  return state.nextLines;
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.ask.ask') {
              state.askCalls.push(input);
              if (state.nextAskError !== null) {
                const err = state.nextAskError;
                state.nextAskError = null;
                throw err;
              }
              return (
                state.nextAnswer ?? {
                  state: 'none',
                  errorCode: null,
                  sentences: [],
                  sources: [],
                  hits: [],
                  dropped: 0,
                }
              );
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLiveAsk, liveAskSourceKind } = await import('../src/components/meeting-live-ask.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setTextareaValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeSource(speakerLabel: string, startSeconds: number, text: string, n: number): MeetingSearchHit {
  return {
    meetingId: MEETING_ID_A,
    meetingTitle: 'Họp chốt hợp đồng',
    heldAt: '2026-12-24T03:00:00.000Z',
    segmentId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    startSeconds,
    speakerLabel,
    text,
    stage: 'draft',
  };
}

describe('MeetingLiveAsk mid-call copilot (#12364)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.askCalls.length = 0;
    state.linesCalls.length = 0;
    state.askStatus = {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 800, outputTokens: 250, cost: '0.004500' },
    };
    state.aiMeter = { aiOn: true, state: 'ok', resetAt: null, percent: 25 };
    state.nextAnswer = null;
    state.nextAskError = null;
    state.nextLines = { lines: [] };
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mockClipboard(): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            written.push(text);
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    return written;
  }

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (el: ReactNode, loc: 'vi' | 'en') => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={loc} timeZone="Asia/Ho_Chi_Minh" messages={catalog(loc)}>
          {el}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(node, locale));
    });
    return {
      container,
      rerender: async (next: ReactNode, nextLocale: 'vi' | 'en' = locale) => {
        setActiveLocale(nextLocale);
        await act(async () => {
          root.render(wrap(next, nextLocale));
        });
      },
    };
  }

  it('maps backend live-ask speaker labels to UI source badge kinds safely', () => {
    expect(liveAskSourceKind('Bản nháp trực tiếp')).toBe('live');
    expect(liveAskSourceKind('Ghi chú của tôi')).toBe('note');
    expect(liveAskSourceKind('Tóm tắt trước họp')).toBe('brief');
    expect(liveAskSourceKind('__proto__')).toBe('other');
    expect(liveAskSourceKind('Khác')).toBe('other');
    expect(liveAskSourceKind(null)).toBe('other');
  });

  it('submits slash prompt chip with live: true, displays [MM:SS] + source badges, private notice, and 1-click copy', async () => {
    const written = mockClipboard();
    state.nextAnswer = {
      state: 'answered',
      errorCode: null,
      sentences: [
        { text: 'Khách đề nghị chiết khấu 8% và hẹn ký trong tuần.', sources: [0, 1] },
        { text: 'Buổi trước khách từng hỏi gói Pro 30 ngày.', sources: [2] },
      ],
      sources: [
        makeSource('Bản nháp trực tiếp', 95, 'Khách đề nghị chiết khấu 8%', 1),
        makeSource('Ghi chú của tôi', 135, '[02:15] [Giá/Chốt] Hẹn ký trong tuần', 2),
        makeSource('Tóm tắt trước họp', 0, 'Buổi trước khách hỏi gói Pro 30 ngày', 3),
      ],
      hits: [],
      dropped: 0,
    };

    const { container } = await mount(<MeetingLiveAsk meetingId={MEETING_ID_A} liveNotes={true} />, 'vi');
    await waitUntil(() => container.querySelector('[data-testid="meeting-live-ask"]') !== null, 'live ask mounted');

    expect(container.querySelector('[data-testid="live-ask-mode-badge"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.groundingLive,
    );
    expect(container.querySelector('[data-testid="live-ask-estimate"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="live-ask-budget"]')).not.toBeNull();

    // All 4 quick slash prompt chips render with >= 44px mobile touch target.
    for (const prompt of LIVE_ASK_SLASH_PROMPTS) {
      const chip = container.querySelector(`[data-testid="live-ask-chip-${prompt.id}"]`);
      expect(chip).not.toBeNull();
      expect(chip!.className).toContain('min-h-11');
      expect(chip!.textContent).toContain(prompt.command);
    }

    // Click /camket chip -> calls orpc.meetings.ask.ask with live: true and expanded VI prompt.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-ask-chip-commitments"]'));
    });
    await waitUntil(() => container.querySelector('[data-testid="live-ask-answer"]') !== null, 'live ask answer rendered');

    expect(state.askCalls).toHaveLength(1);
    expect(state.askCalls[0]).toEqual({
      meetingId: MEETING_ID_A,
      question: LIVE_ASK_SLASH_PROMPTS.find((p) => p.id === 'commitments')!.question.vi,
      live: true,
    });

    const badges = container.querySelectorAll('[data-testid="live-ask-source-badge"]');
    expect(badges).toHaveLength(3);
    expect(badges.map((b) => b.getAttribute('data-source-kind'))).toEqual(['live', 'note', 'brief']);
    expect(badges[0]!.textContent).toContain('[1:35]');
    expect(badges[0]!.textContent).toContain(viMessages.meetings.liveAsk.sources.live);
    expect(badges[1]!.textContent).toContain('[2:15]');
    expect(badges[1]!.textContent).toContain(viMessages.meetings.liveAsk.sources.note);
    expect(badges[2]!.textContent).toContain('[0:00]');
    expect(badges[2]!.textContent).toContain(viMessages.meetings.liveAsk.sources.brief);
    expect(container.textContent).toContain(viMessages.meetings.liveAsk.private);

    // 1-click copy writes answer + citations and announces politely.
    const copyBtn = container.querySelector('[data-testid="live-ask-copy"]')!;
    expect(copyBtn.className).toContain('min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Khách đề nghị chiết khấu 8%');
    expect(container.querySelector('[data-testid="live-ask-copy-status"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.copiedStatus,
    );
  });

  it('expands typed slash commands on Ctrl+Enter (IME-safe), clears on Escape, and resets cleanly on meetingId change', async () => {
    state.nextAnswer = {
      state: 'none',
      errorCode: null,
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
    };

    const { container, rerender } = await mount(<MeetingLiveAsk meetingId={MEETING_ID_A} liveNotes={false} />, 'vi');
    await waitUntil(() => container.querySelector('[data-testid="meeting-live-ask"]') !== null, 'live ask mounted');

    expect(container.querySelector('[data-testid="live-ask-mode-badge"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.groundingNotesOnly,
    );

    const input = container.querySelector('[data-testid="live-ask-input"]')!;
    await act(async () => {
      setTextareaValue(input, '/tomtat ưu tiên phần giá');
    });

    // Ignored while IME is composing.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
    });
    expect(state.askCalls).toHaveLength(0);

    // Ctrl+Enter submits expanded slash command with trailing context.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    await waitUntil(() => container.querySelector('[data-testid="live-ask-empty-hint"]') !== null, 'empty hint rendered');
    expect(state.askCalls).toHaveLength(1);
    expect(state.askCalls[0]).toEqual({
      meetingId: MEETING_ID_A,
      question: `${LIVE_ASK_SLASH_PROMPTS.find((p) => p.id === 'summary')!.question.vi} ưu tiên phần giá`,
      live: true,
    });
    expect(container.querySelector('[data-testid="live-ask-empty-hint"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.emptyHintNoLive,
    );

    // Escape clears input and result.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(input.value).toBe('');
    expect(container.querySelector('[data-testid="live-ask-empty-hint"]')).toBeNull();

    // Switching meetingId clears input cleanly.
    await act(async () => {
      setTextareaValue(input, 'Câu hỏi cuộc họp A');
    });
    await rerender(<MeetingLiveAsk meetingId={MEETING_ID_B} liveNotes={true} />, 'vi');
    expect(container.querySelector('[data-testid="live-ask-input"]')?.value).toBe('');
  });

  it('falls back automatically to local orpc.meetings.ask.lines({ live: true }) with zero model calls when AI is off', async () => {
    state.askStatus = { enabled: false, reason: 'off', estimate: null };
    state.aiMeter = { aiOn: false, state: 'ok', resetAt: null, percent: null };
    state.nextLines = {
      lines: [
        makeSource('Ghi chú của tôi', 65, '[01:05] [Giá/Chốt] Giảm 5% cho đơn năm', 1),
        makeSource('Tóm tắt trước họp', 0, 'Khách ưu tiên thanh toán chuyển khoản', 2),
      ],
    };

    const { container } = await mount(<MeetingLiveAsk meetingId={MEETING_ID_A} liveNotes={false} />, 'vi');
    await waitUntil(() => container.querySelector('[data-testid="live-ask-blocked"]') !== null, 'blocked notice shown');

    expect(container.querySelector('[data-testid="live-ask-submit"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.submitSearch,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-ask-chip-commitments"]'));
    });
    await waitUntil(() => container.querySelector('[data-testid="live-ask-plain-list"]') !== null, 'plain fallback lines rendered');

    // Zero AI ask calls; local lines search called with live: true.
    expect(state.askCalls).toEqual([]);
    expect(state.linesCalls).toHaveLength(1);
    expect(state.linesCalls[0]).toMatchObject({ meetingId: MEETING_ID_A, live: true });
    expect(container.querySelectorAll('[data-testid="live-ask-plain-line"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="live-ask-source-badge"]').map((b) => b.getAttribute('data-source-kind'))).toEqual([
      'note',
      'brief',
    ]);

    // Re-submitting the identical slash command after new notes arrive refetches fresh lines instead of serving stale cache.
    state.nextLines = {
      lines: [
        makeSource('Ghi chú của tôi', 65, '[01:05] [Giá/Chốt] Giảm 5% cho đơn năm', 1),
        makeSource('Ghi chú của tôi', 120, '[02:00] [Giá/Chốt] Thêm gói triển khai miễn phí', 3),
      ],
    };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-ask-chip-commitments"]'));
    });
    await waitUntil(() => state.linesCalls.length === 2, 'repeated identical plain search refetched');
    await waitUntil(
      () => container.textContent.includes('Thêm gói triển khai miễn phí'),
      'freshly refetched note line rendered',
    );
    expect(state.askCalls).toEqual([]);
  });

  it('awaits onBeforeAsk scratchpad flush before querying and warns when unsaved notes could not be saved', async () => {
    let resolveFlush!: (ok: boolean) => void;
    const onBeforeAsk = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFlush = resolve;
        }),
    );
    state.nextAnswer = {
      state: 'none',
      errorCode: null,
      sentences: [],
      sources: [],
      hits: [],
      dropped: 0,
    };

    const { container } = await mount(
      <MeetingLiveAsk meetingId={MEETING_ID_A} liveNotes={true} onBeforeAsk={onBeforeAsk} />,
      'vi',
    );
    await waitUntil(() => container.querySelector('[data-testid="meeting-live-ask"]') !== null, 'live ask mounted');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-ask-chip-summary"]'));
    });
    expect(onBeforeAsk).toHaveBeenCalledTimes(1);
    // Ask call waits until scratchpad flush settles.
    expect(state.askCalls).toHaveLength(0);

    await act(async () => {
      resolveFlush(false);
      await flushMicrotasks();
    });
    await waitUntil(() => container.querySelector('[data-testid="live-ask-empty-hint"]') !== null, 'ask settled after flush');
    expect(state.askCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="live-ask-unsaved-warning"]')?.textContent).toBe(
      viMessages.meetings.liveAsk.unsavedNotesWarning,
    );
  });

  it('falls back automatically to local lines search when meetings.ask.ask fails mid-flight with AI_BUDGET_EXHAUSTED or ASK_OFF', async () => {
    state.nextAskError = Object.assign(new Error('AI_BUDGET_EXHAUSTED'), { code: 'AI_BUDGET_EXHAUSTED' });
    state.nextLines = {
      lines: [makeSource('Ghi chú của tôi', 45, '[00:45] [Giá/Chốt] Giữ nguyên chiết khấu 8%', 1)],
    };

    const { container } = await mount(<MeetingLiveAsk meetingId={MEETING_ID_A} liveNotes={true} />, 'vi');
    await waitUntil(() => container.querySelector('[data-testid="meeting-live-ask"]') !== null, 'live ask mounted');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-ask-chip-commitments"]'));
    });
    await waitUntil(() => container.querySelector('[data-testid="live-ask-plain-list"]') !== null, 'automatic plain fallback rendered');
    expect(state.askCalls).toHaveLength(1);
    expect(state.linesCalls).toHaveLength(1);
    expect(state.linesCalls[0]).toMatchObject({ meetingId: MEETING_ID_A, live: true });
  });
});
