// SPDX-License-Identifier: AGPL-3.0-only
// "Còn bỏ ngỏ" on a meeting's page (#4768, #10372), covering both SSR and mounted DOM hardening:
// with no status answer (AI off, mismatched meetingId, not the recorder, no transcript) there is no card and no word about it; the answer shows the questions
// and the decisions as plain text (markup in a line stays text), each with the time of its transcript line as a way to open it there, "no suggestion" and the fixed words of a failure, in Vietnamese and English.
// The one write on the card is the recorder's own "add to my notes" on a line; nothing publishes or makes a task.
// Also tests cross-meeting fencing, synchronous Vy and shared carryAll/per-row carry locks, scoped status/notesGet invalidation,
// clean mutationFn return values without setFull side effects, requestAnimationFrame cancellation on unmount, useId() scoping, ref-based focus, mobile tap targets, and ARIA live regions.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenPointsAnswer, SummaryStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { appendNoteLine, noteLineFor } from '../src/lib/series-notes.ts';
import { type FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface NotesPayload {
  meetingId: string;
  body: string;
  updatedAt: string | null;
}

interface NotesSavedPayload {
  meetingId: string;
  saved: boolean;
  updatedAt: string | null;
}

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  listCall: vi.fn<(input: { meetingId: string }) => Promise<OpenPointsAnswer>>(),
  statusCall: vi.fn<(input: { meetingId: string }) => Promise<SummaryStatus>>(),
  notesGetCall: vi.fn<(input: { meetingId: string }) => Promise<NotesPayload>>(),
  notesSaveCall: vi.fn<(input: { meetingId: string; body: string; basedOn: string | null }) => Promise<NotesSavedPayload>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const route = path.join('.');
                if (route === 'meetings.openPoints.status' && rpcState.statusCall.getMockImplementation()) {
                  return rpcState.statusCall(opts?.input as { meetingId: string });
                }
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.openPoints.list') return rpcState.listCall;
          if (route === 'meetings.results.notesGet') return rpcState.notesGetCall;
          if (route === 'meetings.results.notesSave') return rpcState.notesSaveCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingOpenPoints, OpenPointsResult, openPointsRunCodeOf } = await import('../src/components/meeting-open-points.tsx');

const statusKeyOf = (meetingId: string) => ['meetings', 'openPoints', 'status', { meetingId }] as const;
const notesKeyOf = (meetingId: string) => ['meetings', 'results', 'notesGet', { meetingId }] as const;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={rpcState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const gate = (enabled: boolean | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi', statusMeetingId = 'm1') => {
  rpcState.client.clear();
  if (enabled !== null) rpcState.client.setQueryData(statusKeyOf('m1'), { meetingId: statusMeetingId, enabled, reason: enabled ? null : 'off' });
  return wrap(<MeetingOpenPoints meetingId="m1" onJump={() => undefined} {...props} />, locale);
};
const answer = (over: Partial<OpenPointsAnswer>): OpenPointsAnswer => ({ state: 'listed', errorCode: null, questions: [], decisions: [], dropped: 0, ...over });
const result = (a: OpenPointsAnswer, locale: 'en' | 'vi' = 'vi') => wrap(<OpenPointsResult answer={a} meetingId="m1" onJump={() => undefined} />, locale);

const M1 = '11111111-1111-4111-8111-111111111111';
const M2 = '22222222-2222-4222-8222-222222222222';
const SAMPLE_QUESTIONS = [
  { text: 'Ai gửi <i>báo giá</i> cho khách A?', seconds: 20 },
  { text: 'Họp lại lúc nào?', seconds: 3725 },
];
const SAMPLE_DECISIONS = [{ text: 'Có giảm giá cho khách A hay không.', seconds: 65 }];
const SAMPLE_ANSWER = answer({ questions: SAMPLE_QUESTIONS, decisions: SAMPLE_DECISIONS, dropped: 0 });

describe('who sees the card', () => {
  it('shows the card to the recorder of a meeting with a transcript when AI is on, in both languages', () => {
    const props = { isRecorder: true, hasTranscript: true };
    expect(gate(true, props)).toContain('Còn bỏ ngỏ');
    expect(gate(true, props)).toContain('Liệt kê những gì còn bỏ ngỏ');
    expect(gate(true, props, 'en')).toContain('Left open');
    expect(gate(true, props)).toContain('data-testid="open-points-run"');
  });
  it('shows nothing when AI is off, to a reader, with no transcript, before the status is known, or when status meetingId mismatches', () => {
    expect(gate(false, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: false, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: false })).toBe('');
    expect(gate(null, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: true }, 'vi', 'm2')).toBe('');
  });
});

describe('the answer', () => {
  const QUESTIONS = SAMPLE_QUESTIONS;
  const DECISIONS = SAMPLE_DECISIONS;
  it('lists the questions and the decisions as plain text, each with the time of its transcript line as a way to open it', () => {
    const html = result(answer({ questions: QUESTIONS, decisions: DECISIONS, dropped: 2 }));
    expect([...html.matchAll(/data-testid="open-points-line"/g)]).toHaveLength(3);
    expect([...html.matchAll(/data-testid="open-points-jump"/g)]).toHaveLength(3);
    expect(html).toContain('data-testid="open-points-questions"');
    expect(html).toContain('data-testid="open-points-decisions"');
    expect(html).toContain('Câu hỏi chưa thấy trả lời');
    expect(html).toContain('Việc nêu ra nhưng chưa quyết');
    expect(html).toContain('0:20');
    expect(html).toContain('1:02:05');
    // Markup in a line stays text.
    expect(html).not.toContain('<i>');
    expect(html).toContain('&lt;i&gt;báo giá&lt;/i&gt;');
    expect(html).toContain('Đã bỏ 2 dòng');
    expect(html).toContain('không được lưu');
  });
  it('leaves out the heading of a list that is empty', () => {
    const html = result(answer({ questions: QUESTIONS }));
    expect(html).toContain('data-testid="open-points-questions"');
    expect(html).not.toContain('data-testid="open-points-decisions"');
  });
  it('names each time button by what it does and keeps the visible time in the name, at a size a finger can hit (WCAG 2.5.3, 2.5.8)', () => {
    const html = result(answer({ questions: QUESTIONS, decisions: DECISIONS }), 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="open-points-jump"[^>]*>([^<]*)<\/button>/g)];
    expect(buttons).toHaveLength(3);
    for (const [tag, time] of buttons) {
      expect(tag).toContain(`aria-label="Open the transcript at ${time}"`);
      expect(tag).toContain('min-h-6');
      expect(tag).toContain('max-md:min-h-11');
      expect(tag).toContain('max-md:min-w-11');
    }
    expect(html).not.toContain('id="open-point-');
    expect([...html.matchAll(/<span[^>]*role="status"[^>]*aria-live="polite"/g)]).toHaveLength(3);
  });
  it('offers one write only, the recorder\'s own "add to my notes", on each line, and nothing that publishes or makes a task', () => {
    const html = result(answer({ questions: QUESTIONS, decisions: DECISIONS }), 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(buttons)).toEqual(new Set(['open-points-jump', 'open-points-carry']));
    expect([...html.matchAll(/data-testid="open-points-carry"/g)]).toHaveLength(3);
    expect(html).toContain('Add to my notes');
  });
  it('has the words that announce how many questions and decisions came, in both languages', () => {
    expect(en.meetings.openPoints.found).toContain('plural');
    expect(viMessages.meetings.openPoints.found).toBe('{questions, plural, other {# câu hỏi}} và {decisions, plural, other {# việc cần quyết}}');
  });
  it('says "no suggestion" for an empty answer, in both languages', () => {
    expect(result(answer({ state: 'none' }))).toContain('chưa có gợi ý');
    expect(result(answer({ state: 'none' }), 'en')).toContain('No suggestion this time');
  });
  it('words a failure by its fixed code, and any other code in general words', () => {
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }))).toContain('Ngân sách AI');
    expect(result(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }), 'en')).toContain('The AI budget for this period is used up.');
    expect(result(answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }), 'en')).toContain('Try again in a few minutes');
    expect(openPointsRunCodeOf(null)).toBe('default');
    expect(openPointsRunCodeOf('OPEN_POINTS_TIMEOUT')).toBe('OPEN_POINTS_TIMEOUT');
  });
});

describe('the line a point becomes in the notes', () => {
  it('is one plain line with its time, added once at the end and never cut', () => {
    const line = noteLineFor(en.meetings.openPoints.note.question.replace('{text}', 'Ai gửi báo giá?'), '0:20');
    expect(line).toBe('- Not answered: Ai gửi báo giá? (0:20)');
    expect(appendNoteLine('Ghi chú của tôi', line)).toBe(`Ghi chú của tôi\n${line}`);
    expect(appendNoteLine(`a\n${line}`, line)).toBe(`a\n${line}`);
    expect(appendNoteLine('x'.repeat(5990), line)).toBeNull();
  });
});

describe('MeetingOpenPoints & OpenPointsResult DOM hardening (#10372)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.listCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.notesGetCall.mockReset();
    rpcState.notesSaveCall.mockReset();
  });
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpcState.client.clear();
    rpcState.listCall.mockReset();
    rpcState.statusCall.mockReset();
    rpcState.notesGetCall.mockReset();
    rpcState.notesSaveCall.mockReset();
  });

  afterEach(async () => {
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'en' | 'vi' = 'en') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const renderNode = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    const unmount = async () => {
      const idx = mountedRoots.indexOf(root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    };
    return { container, render: renderNode, unmount };
  }

  it('prevents duplicate metered Vy calls on same-tick double-click, sets explicit type="button", and releases lock on settle', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    const first = createDeferred<OpenPointsAnswer>();
    const second = createDeferred<OpenPointsAnswer>();
    rpcState.listCall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const view = mount(
      <form>
        <MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />
      </form>,
    );
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="open-points-run"]');
    expect(runBtn).not.toBeNull();
    expect(runBtn?.type).toBe('button');
    expect(runBtn?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.listCall).toHaveBeenCalledTimes(1);
    expect(rpcState.listCall).toHaveBeenCalledWith({ meetingId: M1 });
    expect(view.container.querySelector('[data-testid="open-points-run"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="open-points-run"]')?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      first.resolve(SAMPLE_ANSWER);
      await flushMicrotasks();
    });

    const settledBtn = view.container.querySelector('[data-testid="open-points-run"]');
    expect(settledBtn?.disabled).toBe(false);
    expect(settledBtn?.getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="open-points-answer"]')).not.toBeNull();

    // Every button inside the form has explicit type="button".
    const allButtons = view.container.querySelectorAll('button');
    expect(allButtons.length).toBeGreaterThanOrEqual(8);
    for (const btn of allButtons) {
      expect(btn.type).toBe('button');
    }

    // Lock releases after error as well.
    await act(async () => {
      clickNode(settledBtn);
      await flushMicrotasks();
    });
    expect(rpcState.listCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.reject(new Error('Network down'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-points-run"]')?.disabled).toBe(false);
    expect(view.container.textContent).toContain('Network down');
  });

  it('clears results immediately on meetingId switch and discards stale Vy responses across M1 -> M2 -> M1 and unmount', async () => {
    rpcState.client.setQueryData(statusKeyOf(M1), { meetingId: M1, enabled: true, reason: null });
    rpcState.client.setQueryData(statusKeyOf(M2), { meetingId: M2, enabled: true, reason: null });

    const m1Pending = createDeferred<OpenPointsAnswer>();
    const m1PendingErr = createDeferred<OpenPointsAnswer>();
    const unmountPending = createDeferred<OpenPointsAnswer>();
    rpcState.listCall
      .mockResolvedValueOnce(SAMPLE_ANSWER)
      .mockReturnValueOnce(m1Pending.promise)
      .mockReturnValueOnce(m1PendingErr.promise)
      .mockReturnValueOnce(unmountPending.promise);

    const view = mount(<MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
    await view.render();

    // 1. Run completes on M1, then switching to M2 clears previous results immediately.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-points-answer"]')).not.toBeNull();

    await view.render(<MeetingOpenPoints meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
    expect(view.container.querySelector('[data-testid="open-points-answer"]')).toBeNull();

    // 2. Switch back to M1, start in-flight Vy run, round-trip M1 -> M2 -> M1 before settle.
    await view.render(<MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingOpenPoints meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
    expect(view.container.querySelector('[data-testid="open-points-run"]')?.disabled).toBe(false);
    await view.render(<MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      m1Pending.resolve(SAMPLE_ANSWER);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="open-points-answer"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3. Stale rejection after M1 -> M2 -> M1 is discarded cleanly.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingOpenPoints meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
    await view.render(<MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
    await act(async () => {
      m1PendingErr.reject(new Error('Stale M1 failure'));
      await flushMicrotasks();
    });
    expect(view.container.textContent).not.toContain('Stale M1 failure');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 4. Unmounting while in-flight discards late response and skips status invalidation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    await view.unmount();
    await act(async () => {
      unmountPending.resolve(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates openPoints.status scoped to meetingId on AI_BUDGET_EXHAUSTED and AI_STOPPED without touching other meetings', async () => {
    let statusCalls = 0;
    rpcState.statusCall.mockImplementation(async ({ meetingId }) => {
      statusCalls += 1;
      if (meetingId === M1 && statusCalls >= 3) {
        return { meetingId, enabled: false, reason: 'off' };
      }
      return { meetingId, enabled: true, reason: null };
    });
    rpcState.client.setQueryData(statusKeyOf(M2), { meetingId: M2, enabled: true, reason: null });

    rpcState.listCall
      .mockResolvedValueOnce(SAMPLE_ANSWER)
      .mockResolvedValueOnce(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }))
      .mockRejectedValueOnce(Object.assign(new Error('AI stopped'), { code: 'AI_STOPPED' }));

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    const view = mount(<MeetingOpenPoints meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
    await view.render();
    expect(statusCalls).toBe(1);

    // Normal listed result does not invalidate status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(statusCalls).toBe(1);

    // AI_BUDGET_EXHAUSTED invalidates M1 status only.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'openPoints', 'status', { meetingId: M1 }],
    });
    expect(statusCalls).toBe(2);
    expect(rpcState.client.getQueryState(statusKeyOf(M2))?.isInvalidated).toBe(false);

    // Rejected AI_STOPPED error invalidates M1 status; refreshed enabled=false hides card cleanly.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'openPoints', 'status', { meetingId: M1 }],
    });
    expect(statusCalls).toBe(3);
    expect(view.container.querySelector('[data-testid="meeting-open-points"]')).toBeNull();
    expect(rpcState.client.getQueryState(statusKeyOf(M2))?.isInvalidated).toBe(false);
  });

  it('mutually excludes carryAll and per-row carry with a shared synchronous lock and scopes notesGet invalidation to meetingId', async () => {
    rpcState.client.setQueryData(notesKeyOf(M1), { meetingId: M1, body: '', updatedAt: '2026-12-19T00:00:00.000Z' });
    rpcState.client.setQueryData(notesKeyOf(M2), { meetingId: M2, body: 'Other meeting', updatedAt: '2026-12-19T00:00:00.000Z' });

    const firstRowGet = createDeferred<NotesPayload>();
    const firstRowSave = createDeferred<NotesSavedPayload>();
    const bulkGet = createDeferred<NotesPayload>();
    const bulkSave = createDeferred<NotesSavedPayload>();

    rpcState.notesGetCall
      .mockReturnValueOnce(firstRowGet.promise)
      .mockReturnValueOnce(bulkGet.promise);
    rpcState.notesSaveCall
      .mockReturnValueOnce(firstRowSave.promise)
      .mockReturnValueOnce(bulkSave.promise);

    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    const view = mount(<OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M1} onJump={() => undefined} />, 'en');
    await view.render();

    const rowButtons = view.container.querySelectorAll('[data-testid="open-points-carry"]');
    const carryAllBtn = view.container.querySelector('[data-open-points-carry-all="true"]');
    expect(rowButtons).toHaveLength(3);
    expect(carryAllBtn).not.toBeNull();

    // Same-tick clicks on Row 0, Row 1, and Carry All must fire only Row 0.
    await act(async () => {
      clickNode(rowButtons[0]);
      clickNode(rowButtons[0]);
      clickNode(rowButtons[1]);
      clickNode(carryAllBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.notesGetCall).toHaveBeenCalledTimes(1);
    expect(rpcState.notesGetCall).toHaveBeenCalledWith({ meetingId: M1 });
    expect(view.container.querySelector('[data-open-points-carry-all="true"]')?.disabled).toBe(true);
    const pendingRowButtons = view.container.querySelectorAll('[data-testid="open-points-carry"]');
    expect(pendingRowButtons[0]?.disabled).toBe(true);
    expect(pendingRowButtons[0]?.getAttribute('aria-busy')).toBe('true');
    expect(pendingRowButtons[1]?.disabled).toBe(true);

    // Complete Row 0 carry -> scoped notesGet invalidation for M1 only, M2 untouched.
    await act(async () => {
      firstRowGet.resolve({ meetingId: M1, body: 'Existing note', updatedAt: '2026-12-19T01:00:00.000Z' });
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).toHaveBeenCalledTimes(1);
    expect(rpcState.notesSaveCall).toHaveBeenCalledWith({
      meetingId: M1,
      basedOn: '2026-12-19T01:00:00.000Z',
      body: expect.stringContaining('Existing note\n- Not answered: Ai gửi <i>báo giá</i> cho khách A? (0:20)'),
    });

    await act(async () => {
      firstRowSave.resolve({ meetingId: M1, saved: true, updatedAt: '2026-12-19T01:01:00.000Z' });
      await flushMicrotasks();
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'results', 'notesGet', { meetingId: M1 }],
    });
    expect(rpcState.client.getQueryState(notesKeyOf(M2))?.isInvalidated).toBe(false);
    expect(view.container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(2);
    expect(view.container.querySelector('[data-open-points-carry-all="true"]')?.disabled).toBe(false);

    // Same-tick double-click on Carry All + click on remaining row fires Carry All once.
    invalidateSpy.mockClear();
    const remainingCarryBtn = view.container.querySelector('[data-testid="open-points-carry"]');
    await act(async () => {
      clickNode(view.container.querySelector('[data-open-points-carry-all="true"]'));
      clickNode(view.container.querySelector('[data-open-points-carry-all="true"]'));
      clickNode(remainingCarryBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.notesGetCall).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector('[data-testid="open-points-carry"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-open-points-carry-all="true"]')?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      bulkGet.resolve({ meetingId: M1, body: 'Existing note', updatedAt: '2026-12-19T01:01:00.000Z' });
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      bulkSave.resolve({ meetingId: M1, saved: true, updatedAt: '2026-12-19T01:02:00.000Z' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'results', 'notesGet', { meetingId: M1 }],
    });
    expect(rpcState.client.getQueryState(notesKeyOf(M2))?.isInvalidated).toBe(false);
    expect(view.container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(0);
  });

  it('handles per-row notesFull via onSuccess, fences carry across meetingId switch/unmount, and cancels pending requestAnimationFrame on unmount', async () => {
    const fullGet = createDeferred<NotesPayload>();
    const switchGet = createDeferred<NotesPayload>();
    const bulkSwitchGet = createDeferred<NotesPayload>();
    const rafTestGet = createDeferred<NotesPayload>();
    const rafTestSave = createDeferred<NotesSavedPayload>();

    rpcState.notesGetCall
      .mockReturnValueOnce(fullGet.promise)
      .mockReturnValueOnce(switchGet.promise)
      .mockReturnValueOnce(bulkSwitchGet.promise)
      .mockReturnValueOnce(rafTestGet.promise);
    rpcState.notesSaveCall.mockReturnValueOnce(rafTestSave.promise);

    const view = mount(<OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M1} onJump={() => undefined} />, 'en');
    await view.render();

    // 1. Per-row notesFull updates state in onSuccess (never calls notesSave or invalidates notesGet) and releases lock.
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-carry"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      fullGet.resolve({ meetingId: M1, body: 'x'.repeat(5995), updatedAt: '2026-12-19T02:00:00.000Z' });
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain(en.meetings.openPoints.notesFull);
    expect(view.container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(3);
    expect(view.container.querySelector('[data-testid="open-points-carry"]')?.disabled).toBe(false);

    // 2. Start per-row carry on M1, switch meetingId to M2 before notesGet resolves -> notesSave skipped and no invalidation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-carry"]'));
      await flushMicrotasks();
    });
    await view.render(<OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M2} onJump={() => undefined} />);
    await act(async () => {
      switchGet.resolve({ meetingId: M1, body: '', updatedAt: '2026-12-19T02:01:00.000Z' });
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(view.container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(3);

    // 3. Start carryAll on M2, switch back to M1 before notesGet resolves -> notesSave skipped and no invalidation.
    await act(async () => {
      clickNode(view.container.querySelector('[data-open-points-carry-all="true"]'));
      await flushMicrotasks();
    });
    await view.render(<OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M1} onJump={() => undefined} />);
    await act(async () => {
      bulkSwitchGet.resolve({ meetingId: M2, body: '', updatedAt: '2026-12-19T02:02:00.000Z' });
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 4. Successful per-row carry schedules requestAnimationFrame and cancels that exact handle on unmount.
    let nextRafId = 100;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = ++nextRafId;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id);
    });

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-carry"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      rafTestGet.resolve({ meetingId: M1, body: '', updatedAt: '2026-12-19T02:03:00.000Z' });
      await flushMicrotasks();
    });
    await act(async () => {
      rafTestSave.resolve({ meetingId: M1, saved: true, updatedAt: '2026-12-19T02:04:00.000Z' });
      await flushMicrotasks();
    });

    expect(rafSpy).toHaveBeenCalledTimes(1);
    const scheduledHandle = rafSpy.mock.results[0]?.value as number;
    expect(typeof scheduledHandle).toBe('number');
    expect(rafCallbacks.has(scheduledHandle)).toBe(true);

    await view.unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(scheduledHandle);
    expect(rafCallbacks.size).toBe(0);
  });

  it('uses React useId() with zero duplicate DOM IDs across mounted instances, ref-based focus without getElementById, 44x44px mobile jump targets, and aria-live="polite"', async () => {
    rpcState.notesGetCall.mockResolvedValueOnce({ meetingId: M2, body: '', updatedAt: '2026-12-19T03:00:00.000Z' });
    rpcState.notesSaveCall.mockResolvedValueOnce({ meetingId: M2, saved: true, updatedAt: '2026-12-19T03:01:00.000Z' });

    const pendingRafs: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      pendingRafs.push(cb);
      return pendingRafs.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);
    const getByIdSpy = vi.spyOn(document, 'getElementById');

    const view = mount(
      <div>
        <div data-instance="first">
          <OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M1} onJump={() => undefined} />
        </div>
        <div data-instance="second">
          <OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M2} onJump={() => undefined} />
        </div>
      </div>,
      'en',
    );
    await view.render();

    // All rendered IDs across both mounted instances must be unique and never use hardcoded open-point-* IDs.
    const nodesWithId = view.container.querySelectorAll('[id]');
    expect(nodesWithId.length).toBeGreaterThanOrEqual(6);
    const ids = nodesWithId.map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id.startsWith('open-point-')).toBe(false);
    }

    // Verify jump buttons have 44x44px mobile tap targets and carried status spans have aria-live="polite".
    const jumpButtons = view.container.querySelectorAll('[data-testid="open-points-jump"]');
    expect(jumpButtons).toHaveLength(6);
    for (const btn of jumpButtons) {
      expect(btn.className).toContain('max-md:min-h-11');
      expect(btn.className).toContain('max-md:min-w-11');
    }

    const secondInstance = view.container.querySelector('[data-instance="second"]');
    const secondFirstRow = secondInstance?.querySelector('[data-testid="open-points-line"]');
    const secondCarryBtn = secondFirstRow?.querySelector('[data-testid="open-points-carry"]');
    const describedById = secondCarryBtn?.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(secondFirstRow?.querySelector(`[id="${describedById}"]`)?.textContent).toBe(SAMPLE_QUESTIONS[0]!.text);

    const statusBadge = secondFirstRow?.querySelector('span[role="status"]');
    expect(statusBadge?.getAttribute('aria-live')).toBe('polite');
    expect(statusBadge?.tabIndex).toBe(-1);

    // Carry the first item in the second instance and run the queued rAF -> focuses that exact status span via ref, never calling document.getElementById.
    await act(async () => {
      clickNode(secondCarryBtn);
      await flushMicrotasks();
    });
    expect(pendingRafs).toHaveLength(1);
    await act(async () => {
      pendingRafs[0]!(0);
    });

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(statusBadge);
    expect(statusBadge?.textContent).toBe(en.meetings.openPoints.carried);
  });

  it('marks row carried and invalidates scoped notesGet even if the user switches filters mid-save, without scheduling a stale rAF', async () => {
    const saveDeferred = createDeferred<NotesSavedPayload>();
    rpcState.notesGetCall.mockResolvedValueOnce({ meetingId: M1, body: '', updatedAt: '2026-12-19T04:00:00.000Z' });
    rpcState.notesSaveCall.mockReturnValueOnce(saveDeferred.promise);

    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 999);
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');

    const view = mount(<OpenPointsResult answer={SAMPLE_ANSWER} meetingId={M1} onJump={() => undefined} />, 'en');
    await view.render();

    // Start carrying Question 0; notesGet resolves immediately so notesSave is now in-flight.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="open-points-carry"]'));
      await flushMicrotasks();
    });
    expect(rpcState.notesSaveCall).toHaveBeenCalledTimes(1);

    // Switch filter to Decisions, unmounting the Question rows while notesSave is still pending.
    await act(async () => {
      clickNode(view.container.querySelector('[data-open-points-filter="decision"]'));
    });
    expect(view.container.querySelector('[data-testid="open-points-questions"]')).toBeNull();

    // Resolve notesSave while Question 0 is unmounted.
    await act(async () => {
      saveDeferred.resolve({ meetingId: M1, saved: true, updatedAt: '2026-12-19T04:01:00.000Z' });
      await flushMicrotasks();
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'results', 'notesGet', { meetingId: M1 }],
    });
    expect(rafSpy).not.toHaveBeenCalled();

    // Switch filter back to All: Question 0 must be marked carried (only 2 uncarried buttons left) and lock released.
    await act(async () => {
      clickNode(view.container.querySelector('[data-open-points-filter="all"]'));
    });
    expect(view.container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(2);
    expect(view.container.querySelector('[data-open-points-carry-all="true"]')?.disabled).toBe(false);
  });
});
