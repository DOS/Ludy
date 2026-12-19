// SPDX-License-Identifier: AGPL-3.0-only
// Web UI tests for L26 sales call insights (#4920, #10275):
//   - rendered only for the recorder when the meeting is linked to an open deal and has a transcript
//   - AI-off, kill-switch paused, budget-exhausted, and permission-forbidden reasons shown clearly with disabled action
//   - mapped customer talk share vs unmapped fallback notice
//   - concerns, buying signals, and agreed next steps + owners with clickable >= 44px line-citation chips jumping to seconds
//   - accessible headings, unique useId() ARIA IDs, status live region, plain-text escaping, and vi/en copy parity
//   - mounted interactive guards: cross-meeting & permission-flip isolation, late response drop, synchronous double-click lock,
//     scoped status query hygiene & invalidation, and disambiguated CitationChips keys on duplicate lineId
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SalesInsightAnswer, SalesInsightStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type QueueEntry = { value: SalesInsightAnswer } | { error: unknown } | { deferred: Deferred<SalesInsightAnswer> };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  statusByMeeting: new Map<string, SalesInsightStatus>(),
  analyzeCalls: [] as { meetingId: string }[],
  analyzeQueue: [] as QueueEntry[],
  invalidatedKeys: [] as unknown[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: 2, refetchOnWindowFocus: true },
      mutations: { retry: false },
    },
  });
  const origInvalidate = state.client.invalidateQueries.bind(state.client);
  state.client.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    state.invalidatedKeys.push(filters?.queryKey);
    return origInvalidate(filters as never);
  }) as typeof state.client.invalidateQueries;

  const queryKeyFor = (path: string[], opts?: { input?: unknown }) =>
    opts?.input !== undefined ? [...path, opts.input] : path;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const key = queryKeyFor(path, opts);
            return {
              queryKey: key,
              queryFn: async () => {
                const route = path.join('.');
                const meetingId = opts?.input?.meetingId;
                if (route === 'meetings.salesInsight.status' && typeof meetingId === 'string') {
                  const found = state.statusByMeeting.get(meetingId);
                  if (found !== undefined) return structuredClone(found);
                }
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return cached;
                throw new Error(`not fetched: ${route}`);
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => queryKeyFor(path, opts);
        if (prop === 'call') {
          return async (input: { meetingId: string }) => {
            const route = path.join('.');
            if (route === 'meetings.salesInsight.analyze') {
              state.analyzeCalls.push({ meetingId: input.meetingId });
              const next = state.analyzeQueue.shift();
              if (next && 'deferred' in next) return next.deferred.promise;
              if (next && 'error' in next) throw next.error;
              if (next && 'value' in next) return next.value;
            }
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CitationChipButton, MeetingSalesInsight, SalesInsightResult, salesInsightRunCodeOf } = await import('../src/components/meeting-sales-insight.tsx');

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

const renderCard = (statusData: SalesInsightStatus | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi') => {
  state.client.clear();
  if (statusData !== null) {
    state.client.setQueryData(['meetings', 'salesInsight', 'status', { meetingId: 'm1' }], statusData);
  }
  return wrap(<MeetingSalesInsight meetingId="m1" onJump={() => undefined} {...props} />, locale);
};

function deferred<T = SalesInsightAnswer>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
}

const sampleStatus = (over: Partial<SalesInsightStatus> = {}): SalesInsightStatus => ({
  meetingId: 'm1',
  available: true,
  enabled: true,
  reason: null,
  deal: { id: 'd1', title: 'Hợp đồng phần mềm kế toán', stage: 'Báo giá' },
  ...over,
});

const sampleAnswer = (over: Partial<SalesInsightAnswer> = {}): SalesInsightAnswer => ({
  state: 'ready',
  errorCode: null,
  deal: { id: 'd1', title: 'Hợp đồng phần mềm kế toán', stage: 'Báo giá' },
  customerTalkShare: {
    customerPercent: 62,
    internalPercent: 38,
    customerSeconds: 186,
    totalSeconds: 300,
    customerSpeakers: ['Anh Minh'],
  },
  concerns: [
    {
      text: 'Khách lo ngại <b>phí</b> triển khai ban đầu cao.',
      citations: [{ lineId: 'line-1', seconds: 45, speakerLabel: 'Anh Minh' }],
    },
  ],
  buyingSignals: [
    {
      text: 'Ngân sách 120 triệu đã được duyệt cho tháng 12.',
      citations: [{ lineId: 'line-2', seconds: 120, speakerLabel: 'Anh Minh' }],
    },
  ],
  nextSteps: [
    {
      text: 'Gửi bảng báo giá chi tiết trong chiều nay.',
      owner: 'Lan',
      citations: [{ lineId: 'line-3', seconds: 3725, speakerLabel: 'Lan' }],
    },
  ],
  dropped: 0,
  ...over,
});

describe('MeetingSalesInsight visibility and AI-off states', () => {
  it('shows the card with Phân tích button only to the recorder when available', () => {
    const viHtml = renderCard(sampleStatus(), { isRecorder: true, hasTranscript: true }, 'vi');
    expect(viHtml).toContain('Nhận định cuộc gọi bán hàng');
    expect(viHtml).toContain('Phân tích');
    expect(viHtml).toContain('Hợp đồng phần mềm kế toán');
    expect(viHtml).toContain('role="heading" aria-level="2"');
    expect(viHtml).toMatch(/<button[^>]*type="button"[^>]*data-testid="sales-insight-run"|<button[^>]*data-testid="sales-insight-run"[^>]*type="button"/u);

    const enHtml = renderCard(sampleStatus(), { isRecorder: true, hasTranscript: true }, 'en');
    expect(enHtml).toContain('Sales call insights');
    expect(enHtml).toContain('Analyze');
  });

  it('hides the card for non-recorders, without transcript, or without an open deal', () => {
    expect(renderCard(sampleStatus(), { isRecorder: false, hasTranscript: true })).toBe('');
    expect(renderCard(sampleStatus(), { isRecorder: true, hasTranscript: false })).toBe('');
    expect(renderCard(sampleStatus({ available: false, enabled: false, reason: 'no_deal', deal: null }), { isRecorder: true, hasTranscript: true })).toBe('');
    expect(renderCard(sampleStatus({ available: false, enabled: false, reason: 'deal_closed', deal: null }), { isRecorder: true, hasTranscript: true })).toBe('');
    expect(renderCard(null, { isRecorder: true, hasTranscript: true })).toBe('');
  });

  it('shows clear AI-off, kill-switch paused, and budget-spent messages with the run button disabled', () => {
    for (const [reason, snippetVi, snippetEn] of [
      ['off', 'AI đang tắt', 'AI is switched off'],
      ['paused', 'lệnh dừng AI', 'paused by a kill switch'],
      ['budget', 'Ngân sách AI tháng này đã dùng hết', 'AI budget for this month is used up'],
    ] as const) {
      const viHtml = renderCard(sampleStatus({ available: true, enabled: false, reason }), { isRecorder: true, hasTranscript: true }, 'vi');
      expect(viHtml).toContain('disabled=""');
      expect(viHtml).toContain('data-testid="sales-insight-disabled-reason"');
      expect(viHtml).toContain(snippetVi);
      const enHtml = renderCard(sampleStatus({ available: true, enabled: false, reason }), { isRecorder: true, hasTranscript: true }, 'en');
      expect(enHtml).toContain(snippetEn);
    }
  });
});

describe('SalesInsightResult content, citations, and accessibility', () => {
  it('renders customer talk share, all three insight sections, owners, >=44px citation chips, and plain-text escaping', () => {
    const html = wrap(<SalesInsightResult answer={sampleAnswer({ dropped: 1 })} onJump={() => undefined} />, 'vi');
    expect(html).toContain('Khách hàng 62%, Nội bộ 38%');
    expect(html).toContain('Anh Minh');
    expect(html).toContain('Băn khoăn và phản đối của khách');
    expect(html).toContain('Tín hiệu mua hàng');
    expect(html).toContain('Bước tiếp theo đã thống nhất');
    expect(html).toContain('Phụ trách: Lan');
    expect(html).not.toContain('<b>phí</b>');
    expect(html).toContain('&lt;b&gt;phí&lt;/b&gt;');
    expect(html).toContain('Đã bỏ 1 mục của Vy');

    const chips = [...html.matchAll(/<button[^>]*data-testid="sales-insight-citation"[^>]*>([^<]*)<\/button>/g)];
    expect(chips).toHaveLength(3);
    expect(chips.map((c) => c[1])).toEqual(['0:45', '2:00', '1:02:05']);
    for (const [tag, label] of chips) {
      expect(tag).toContain(`aria-label="Mở bản ghi lời nói ở ${label}"`);
      expect(tag).toContain('min-h-11');
      expect(tag).toContain('min-w-11');
    }
  });

  it('shows unmapped talk-share explanation cleanly when customerTalkShare is null', () => {
    const htmlVi = wrap(<SalesInsightResult answer={sampleAnswer({ customerTalkShare: null })} onJump={() => undefined} />, 'vi');
    expect(htmlVi).toContain('chưa gán tên người nói');
    const htmlEn = wrap(<SalesInsightResult answer={sampleAnswer({ customerTalkShare: null })} onJump={() => undefined} />, 'en');
    expect(htmlEn).toContain('until speakers are mapped');
  });

  it('invokes onJump with the exact citation seconds when clicking a chip button', () => {
    const jumped: number[] = [];
    const ans = sampleAnswer();
    const citations = [...ans.concerns, ...ans.buyingSignals, ...ans.nextSteps].flatMap((item) => item.citations);
    for (const c of citations) {
      const btn = CitationChipButton({
        lineId: c.lineId,
        seconds: c.seconds,
        timeLabel: '0:00',
        jumpLabel: 'Open transcript',
        onJump: (sec) => jumped.push(sec),
      });
      (btn.props as { onClick: () => void }).onClick();
    }
    expect(jumped).toEqual([45, 120, 3725]);
  });

  it('renders clear failure states for off, paused, budget, and timeout error codes', () => {
    for (const [state, errorCode, expectedVi] of [
      ['off', 'SUMMARY_OFF', 'AI đang tắt'],
      ['paused', 'AI_STOPPED', 'AI đang tạm dừng'],
      ['budget', 'AI_BUDGET_EXHAUSTED', 'Ngân sách AI của kỳ này đã dùng hết'],
      ['failed', 'SALES_INSIGHT_TIMEOUT', 'Mất quá nhiều thời gian'],
    ] as const) {
      const html = wrap(<SalesInsightResult answer={sampleAnswer({ state, errorCode, customerTalkShare: null, concerns: [], buyingSignals: [], nextSteps: [] })} onJump={() => undefined} />, 'vi');
      expect(html).toContain('data-testid="sales-insight-failed"');
      expect(html).toContain(expectedVi);
    }
    expect(salesInsightRunCodeOf(null)).toBe('default');
    expect(salesInsightRunCodeOf('SALES_INSIGHT_TIMEOUT')).toBe('SALES_INSIGHT_TIMEOUT');
    expect(viMessages.meetings.salesInsight.title).toBe('Nhận định cuộc gọi bán hàng');
    expect(viMessages.meetings.salesInsight.button).toBe('Phân tích');
    expect(en.meetings.salesInsight.button).toBe('Analyze');
  });
});

describe('MeetingSalesInsight mounted guards, invalidation, ARIA IDs, and citation keys (#10275)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.statusByMeeting.clear();
    state.analyzeCalls.length = 0;
    state.analyzeQueue.length = 0;
    state.invalidatedKeys.length = 0;
  });

  beforeEach(() => {
    state.client.clear();
    state.statusByMeeting.clear();
    state.analyzeCalls.length = 0;
    state.analyzeQueue.length = 0;
    state.invalidatedKeys.length = 0;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mount(locale: 'en' | 'vi' = 'vi') {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    return {
      container,
      root,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
          await flushMicrotasks();
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        dom.setMountedRoot(null);
      },
    };
  }

  function seedStatus(meetingId: string, over: Partial<SalesInsightStatus> = {}): SalesInsightStatus {
    const status = sampleStatus({ meetingId, ...over });
    state.statusByMeeting.set(meetingId, status);
    state.client.setQueryData(['meetings', 'salesInsight', 'status', { meetingId }], status);
    return status;
  }

  it('isolates cross-meeting switches, clears prior insights/errors, and drops late responses without unlocking the active meeting', async () => {
    seedStatus('m1', { deal: { id: 'd1', title: 'Hợp đồng A', stage: 'Báo giá' } });
    seedStatus('m2', { deal: { id: 'd2', title: 'Hợp đồng B', stage: 'Đàm phán' } });

    const reqA = deferred<SalesInsightAnswer>();
    const reqB = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: reqA }, { deferred: reqB });

    const { container, render } = mount('vi');
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    expect(state.analyzeCalls).toEqual([{ meetingId: 'm1' }]);
    expect(container.querySelector('[data-testid="sales-insight-run"]')?.disabled).toBe(true);

    // Switch to Meeting B while Meeting A is still in flight: Meeting B is immediately unlocked and clean.
    await render(<MeetingSalesInsight meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />);
    const runBtnB = container.querySelector('[data-testid="sales-insight-run"]');
    expect(runBtnB?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).toBeNull();

    // Start analyze on Meeting B.
    await act(async () => {
      clickNode(runBtnB);
    });
    expect(state.analyzeCalls).toEqual([{ meetingId: 'm1' }, { meetingId: 'm2' }]);

    // Resolve Meeting A late: discarded and must NOT unlock Meeting B's synchronous in-flight lock.
    await act(async () => {
      reqA.resolve(
        sampleAnswer({
          concerns: [{ text: 'Rò rỉ từ cuộc họp A', citations: [{ lineId: 'line-a', seconds: 10 }] }],
        }),
      );
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('Rò rỉ từ cuộc họp A');
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).toBeNull();
    expect(container.querySelector('[data-testid="sales-insight-run"]')?.disabled).toBe(true);

    // Clicking again while Meeting B is still pending is ignored.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    expect(state.analyzeCalls).toHaveLength(2);

    // Resolve Meeting B: renders Meeting B insights cleanly.
    await act(async () => {
      reqB.resolve(
        sampleAnswer({
          concerns: [{ text: 'Băn khoăn riêng của cuộc họp B', citations: [{ lineId: 'line-b', seconds: 25 }] }],
        }),
      );
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Băn khoăn riêng của cuộc họp B');

    // Switch back to Meeting A: Meeting B's insights are immediately cleared.
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Băn khoăn riêng của cuộc họp B');

    // Trigger an error on Meeting A, verify it renders, then switch to Meeting B and verify error clears.
    state.analyzeQueue.push({ error: new Error('ERR_MEETING_A') });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('ERR_MEETING_A');

    await render(<MeetingSalesInsight meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.textContent).not.toContain('ERR_MEETING_A');

    // Late rejection from Meeting B after switching to Meeting A is discarded.
    const lateErr = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: lateErr });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      lateErr.reject(new Error('LATE_ERR_MEETING_B'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('LATE_ERR_MEETING_B');
  });

  it('resets insights on isRecorder/hasTranscript flips and discards late responses after permission flip or unmount', async () => {
    seedStatus('m1');
    const { container, render, unmount } = mount('vi');

    // Complete an analysis, then flip isRecorder true -> false -> true: prior result must be cleared.
    state.analyzeQueue.push({
      value: sampleAnswer({
        concerns: [{ text: 'Nhận định trước khi mất quyền ghi âm', citations: [{ lineId: 'line-r', seconds: 15 }] }],
      }),
    });
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Nhận định trước khi mất quyền ghi âm');

    await render(<MeetingSalesInsight meetingId="m1" isRecorder={false} hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="meeting-sales-insight"]')).toBeNull();
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).toBeNull();

    // Flip hasTranscript true -> false -> true while an analyze is in flight: late response must be dropped.
    const lateAfterTranscriptFlip = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: lateAfterTranscriptFlip });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript={false} onJump={() => undefined} />);
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      lateAfterTranscriptFlip.resolve(
        sampleAnswer({
          concerns: [{ text: 'Phản hồi trễ sau khi đổi bản ghi', citations: [{ lineId: 'line-t', seconds: 20 }] }],
        }),
      );
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('Phản hồi trễ sau khi đổi bản ghi');

    // Unmount while an analyze is in flight: late terminal budget response does not invalidate or throw.
    const lateAfterUnmount = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: lateAfterUnmount });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    await unmount();
    await act(async () => {
      lateAfterUnmount.resolve(
        sampleAnswer({ state: 'budget', errorCode: 'AI_BUDGET_EXHAUSTED', concerns: [], buyingSignals: [], nextSteps: [] }),
      );
      await flushMicrotasks();
    });
    expect(state.invalidatedKeys).toEqual([]);
  });

  it('guards rapid double-clicks synchronously with analyzeInFlightRef and sets explicit type="button" and >=44px target', async () => {
    seedStatus('m1');
    const first = deferred<SalesInsightAnswer>();
    const second = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: first }, { deferred: second });

    const { container, render } = mount('en');
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);

    const runBtn = container.querySelector('[data-testid="sales-insight-run"]');
    expect(runBtn?.getAttribute('type')).toBe('button');
    expect(runBtn?.className).toContain('min-h-11');

    // Two synchronous clicks before React re-renders must dispatch only 1 analyze call.
    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    expect(state.analyzeCalls).toEqual([{ meetingId: 'm1' }]);

    await act(async () => {
      first.resolve(sampleAnswer());
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="sales-insight-answer"]')).not.toBeNull();

    // After settlement, the lock releases and a new click dispatches a second call.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    expect(state.analyzeCalls).toEqual([{ meetingId: 'm1' }, { meetingId: 'm1' }]);
    await act(async () => {
      second.resolve(sampleAnswer());
      await flushMicrotasks();
    });
  });

  it('configures refetchOnWindowFocus: false and retry: false on status query and invalidates only scoped status key on off/paused/budget', async () => {
    seedStatus('m1');
    seedStatus('m2');
    const { container, render } = mount('vi');
    await render(<MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />);

    const statusQuery = state.client.getQueryCache().find({
      queryKey: ['meetings', 'salesInsight', 'status', { meetingId: 'm1' }],
    });
    expect(statusQuery).toBeDefined();
    expect(statusQuery!.observers.length).toBeGreaterThan(0);
    expect(statusQuery!.observers.every((obs) => obs.options.refetchOnWindowFocus === false)).toBe(true);
    expect(statusQuery!.observers.every((obs) => obs.options.retry === false)).toBe(true);

    // Non-terminal states ('ready', 'none', 'failed') must not invalidate status.
    for (const nonTerminal of [
      sampleAnswer({ state: 'ready' }),
      sampleAnswer({ state: 'none', concerns: [], buyingSignals: [], nextSteps: [] }),
      sampleAnswer({ state: 'failed', errorCode: 'SALES_INSIGHT_TIMEOUT', concerns: [], buyingSignals: [], nextSteps: [] }),
    ]) {
      state.invalidatedKeys.length = 0;
      state.analyzeQueue.push({ value: nonTerminal });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
        await flushMicrotasks();
      });
      expect(state.invalidatedKeys).toEqual([]);
    }

    // Terminal AI states ('off', 'paused', 'budget') invalidate ONLY the active meeting's scoped status key.
    for (const [terminalState, errorCode] of [
      ['off', 'SUMMARY_OFF'],
      ['paused', 'AI_STOPPED'],
      ['budget', 'AI_BUDGET_EXHAUSTED'],
    ] as const) {
      state.invalidatedKeys.length = 0;
      state.analyzeQueue.push({
        value: sampleAnswer({ state: terminalState, errorCode, customerTalkShare: null, concerns: [], buyingSignals: [], nextSteps: [] }),
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
        await flushMicrotasks();
      });
      expect(state.invalidatedKeys).toEqual([['meetings', 'salesInsight', 'status', { meetingId: 'm1' }]]);
      expect(container.querySelector('[data-testid="sales-insight-failed"]')).not.toBeNull();
    }

    // Late terminal state from Meeting A after switching to Meeting B must NOT invalidate status.
    state.invalidatedKeys.length = 0;
    const lateBudget = deferred<SalesInsightAnswer>();
    state.analyzeQueue.push({ deferred: lateBudget });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sales-insight-run"]'));
    });
    await render(<MeetingSalesInsight meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      lateBudget.resolve(
        sampleAnswer({ state: 'budget', errorCode: 'AI_BUDGET_EXHAUSTED', concerns: [], buyingSignals: [], nextSteps: [] }),
      );
      await flushMicrotasks();
    });
    expect(state.invalidatedKeys).toEqual([]);
  });

  it('uses unique useId() ARIA heading IDs across multiple instances while preserving all existing data-testids', async () => {
    seedStatus('m1');
    seedStatus('m2');
    const fullAnswer = sampleAnswer({
      needs: [{ text: 'Cần triển khai nhanh trên di động.', citations: [{ lineId: 'line-n', seconds: 12 }] }],
    });

    const { container, render } = mount('vi');
    await render(
      <div>
        <MeetingSalesInsight meetingId="m1" isRecorder hasTranscript onJump={() => undefined} />
        <MeetingSalesInsight meetingId="m2" isRecorder hasTranscript onJump={() => undefined} />
        <SalesInsightResult answer={fullAnswer} onJump={() => undefined} />
        <SalesInsightResult answer={fullAnswer} onJump={() => undefined} />
      </div>,
    );

    const cards = container.querySelectorAll('[data-testid="meeting-sales-insight"]');
    expect(cards).toHaveLength(2);
    const cardHeadingIds: string[] = [];
    for (const card of cards) {
      const labelledBy = card.getAttribute('aria-labelledby');
      const heading = card.querySelector('[role="heading"]');
      expect(labelledBy).toBeTruthy();
      expect(labelledBy).not.toBe('sales-insight-heading');
      expect(heading?.id).toBe(labelledBy);
      cardHeadingIds.push(labelledBy!);
    }
    expect(new Set(cardHeadingIds).size).toBe(2);

    const sectionTestIds = [
      'sales-insight-needs',
      'sales-insight-concerns',
      'sales-insight-buyingSignals',
      'sales-insight-nextSteps',
    ] as const;
    const sectionHeadingIds: string[] = [];
    for (const testId of sectionTestIds) {
      const sections = container.querySelectorAll(`[data-testid="${testId}"]`);
      expect(sections).toHaveLength(2);
      for (const section of sections) {
        const labelledBy = section.getAttribute('aria-labelledby');
        const h3 = section.querySelector('h3');
        expect(labelledBy).toBeTruthy();
        expect(labelledBy).not.toBe(testId);
        expect(h3?.id).toBe(labelledBy);
        sectionHeadingIds.push(labelledBy!);
      }
    }
    expect(new Set(sectionHeadingIds).size).toBe(8);
  });

  it('disambiguates CitationChips React keys when duplicate citations share the same lineId', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const jumped: number[] = [];
    try {
      const duplicateCitationsAnswer = sampleAnswer({
        concerns: [
          {
            text: 'Khách nhắc lại lo ngại về phí triển khai hai lần.',
            citations: [
              { lineId: 'line-dup', seconds: 45, speakerLabel: 'Anh Minh' },
              { lineId: 'line-dup', seconds: 90, speakerLabel: 'Anh Minh' },
            ],
          },
        ],
        buyingSignals: [],
        nextSteps: [],
      });

      const { container, render } = mount('vi');
      await render(<SalesInsightResult answer={duplicateCitationsAnswer} onJump={(sec) => jumped.push(sec)} />);

      const chips = container.querySelectorAll('[data-testid="sales-insight-citation"]');
      expect(chips).toHaveLength(2);
      expect(chips.map((c) => c.getAttribute('data-line-id'))).toEqual(['line-dup', 'line-dup']);
      expect(chips.map((c) => c.textContent)).toEqual(['0:45', '1:30']);

      await act(async () => {
        clickNode(chips[0]);
        clickNode(chips[1]);
      });
      expect(jumped).toEqual([45, 90]);

      const keyWarnings = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.toLowerCase().includes('same key')),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
