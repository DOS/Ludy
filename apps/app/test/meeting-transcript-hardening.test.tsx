// SPDX-License-Identifier: AGPL-3.0-only
// Hardening suite for MeetingTranscript (#11478): safe clock and token estimates, synchronous locks on Vy/editor/speaker/merge actions,
// meeting-scoped invalidations and fencing, NFC/invisible-edit hygiene, Vietnamese IME guard, query error recovery, and 44px mobile targets.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider, useTranslations } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakerGuessAnswer, SpeakerGuessStatus, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';

type Input = Record<string, unknown>;

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  calls: [] as Array<{ route: string; input: Input }>,
  handlers: {} as Record<string, (input: Input) => Promise<unknown>>,
  queryHandlers: {} as Record<string, (input: Input | undefined) => Promise<unknown>>,
  invalidatedKeys: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } } });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    state.invalidatedKeys.push(JSON.stringify(filters?.queryKey));
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (opts?: { input?: Input }) => {
            const key = opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                if (state.queryHandlers[route]) {
                  return state.queryHandlers[route](opts?.input);
                }
                const cached = qc.getQueryData(key);
                return cached !== undefined ? Promise.resolve(cached) : Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Input = {}) => {
            state.calls.push({ route, input });
            if (state.handlers[route]) return state.handlers[route](input);
            if (route === 'meetings.results.nameSpeaker') {
              return { meetingId: String(input.meetingId ?? MEETING_1), label: String(input.label ?? ''), name: String(input.name ?? ''), lines: 1 };
            }
            if (route === 'meetings.transcript.mergeLines') {
              return {
                meetingId: String(input.meetingId ?? MEETING_1),
                mergedSegmentId: 'merged-1',
                removedSegmentIds: [String(input.firstSegmentId ?? ''), String(input.secondSegmentId ?? '')],
                startSeconds: 0,
                endSeconds: 10,
                speakerLabel: 'Lan',
                text: 'Merged',
              };
            }
            if (route === 'meetings.results.speakerGuess') {
              const empty: SpeakerGuessAnswer = { state: 'none', errorCode: null, guesses: [], dropped: 0 };
              return empty;
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTranscript, SpeakerMergeBar, TranscriptLine, VyTranscribe, cleanTranscriptText, clock } = await import(
  '../src/components/meeting-transcript.tsx'
);

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInto(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const click = (node: FakeDomNode) => node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
const submit = (node: FakeDomNode) => node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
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

const callsTo = (route: string) => state.calls.filter((c) => c.route === route).map((c) => c.input);

const makeSegment = (
  id: string,
  startSeconds: number,
  text: string,
  over: Partial<Transcript['segments'][number]> = {},
): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel: 'Lan',
  text,
  stage: 'draft',
  corrected: false,
  source: 'ludy',
  ...over,
});

function seedMeetingCache(
  meetingId: string,
  transcript: Transcript,
  opts?: {
    transcribeStatus?: { enabled: boolean; state: 'none' | 'running' | 'ready' | 'failed'; runId: string | null; errorCode: string | null };
    guessStatus?: SpeakerGuessStatus;
  },
): void {
  const input = { meetingId };
  state.client.setQueryData(['meetings', 'transcript', 'get', input], transcript);
  state.client.setQueryData(['meetings', 'transcript', 'status', input], {
    meetingId,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
    ...opts?.transcribeStatus,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', input], { candidates: [], truncated: false });
  state.client.setQueryData(['meetings', 'speakingStyle', 'get', input], { meetingId, speakers: [] });
  state.client.setQueryData(['meetings', 'tracker', 'hits', input], { meetingId, hits: [] });
  state.client.setQueryData(['meetings', 'highlight', 'list', input], { meetingId, highlights: [] });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', input], {
    meetingId,
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', input], { meetingId, to: 'en', parts: [] });
  state.client.setQueryData(['meetings', 'get', input], { id: meetingId, recorderUserId: 'u1', readers: ['u2'] });
  state.client.setQueryData(['org', 'get'], {
    role: 'member',
    members: [
      { userId: 'u1', displayName: 'Anh Minh', email: 'minh@example.com' },
      { userId: 'u2', displayName: 'Chị Lan', email: 'lan@example.com' },
    ],
  });
  state.client.setQueryData(['meetings', 'links', 'list', input], [
    { id: 'l1', meetingId, kind: 'party', targetId: 'p1', label: 'Chị Hương', createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z' },
  ]);
  if (opts?.guessStatus) {
    state.client.setQueryData(['meetings', 'results', 'speakerGuessStatus', input], opts.guessStatus);
  }
}

function LineHarness({
  segment,
  previousSegmentId,
  previousSpeakerLabel,
  onSave,
  onMergeUp,
}: {
  segment: Transcript['segments'][number];
  previousSegmentId?: string | undefined;
  previousSpeakerLabel?: string | undefined;
  onSave: (input: { segmentId: string; beforeText: string; text?: string | undefined; speakerLabel?: string | undefined }) => Promise<void>;
  onMergeUp?: ((firstId: string, secondId: string, confirm: boolean) => Promise<void>) | undefined;
}) {
  const t = useTranslations('meetings.transcript');
  const th = useTranslations('meetings.highlights');
  return (
    <ul>
      <TranscriptLine
        segment={segment}
        editable
        focused={false}
        markable={segment.stage === 'published'}
        markCovered={false}
        markPressed={false}
        markBusy={false}
        onMarkClick={() => undefined}
        onSave={onSave}
        previousSegmentId={previousSegmentId}
        previousSpeakerLabel={previousSpeakerLabel}
        onMergeUp={onMergeUp}
        t={t}
        th={th}
      />
    </ul>
  );
}

describe('clock and cleanTranscriptText pure helpers (#11478)', () => {
  it('returns 0:00 for NaN, Infinity, -Infinity, and negative seconds', () => {
    expect(clock(Number.NaN)).toBe('0:00');
    expect(clock(Number.POSITIVE_INFINITY)).toBe('0:00');
    expect(clock(Number.NEGATIVE_INFINITY)).toBe('0:00');
    expect(clock(-5)).toBe('0:00');
    expect(clock(-0)).toBe('0:00');
    expect(clock(0)).toBe('0:00');
    expect(clock(65.9)).toBe('1:05');
    expect(clock(3725.4)).toBe('1:02:05');
  });

  it('strips invisible, BiDi, control, and lone-surrogate characters and normalizes NFC', () => {
    for (const blank of ['\u200B', '\u202E', '\u202E\u2066', '\uFEFF', '\u0000\u0007', '\uD800', '\uDC00', '\u2800 \u3164', '\uFE0F']) {
      expect(cleanTranscriptText(blank)).toBe('');
    }
    expect(cleanTranscriptText(' Vie\u0323\u0302t\r\nNam\u2028x ')).toBe('Việt\nNam\nx');
    expect(cleanTranscriptText('👨\u200D👩\u200D👧 ❤️')).toBe('👨\u200D👩\u200D👧 ❤️');
  });
});

describe('MeetingTranscript hardening (#11478)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.calls = [];
    state.handlers = {};
    state.queryHandlers = {};
    state.invalidatedKeys = [];
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function mountNode(renderFn: () => ReactNode) {
    const body = harness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const rerender = async (node: ReactNode) => {
      await act(async () => {
        root.render(node);
      });
    };
    await rerender(renderFn());
    return { container, rerender };
  }

  it('locks VyTranscribe start/stop/copy against double-clicks, scopes invalidations to the mutated meeting, and applies max-md:min-h-11', async () => {
    const m1Draft: Transcript = { meetingId: MEETING_1, isRecorder: true, stage: 'draft', segments: [makeSegment('s1', 0, 'Xin chào')] };
    const m2Draft: Transcript = { meetingId: MEETING_2, isRecorder: true, stage: 'draft', segments: [makeSegment('s2', 0, 'Chào họp hai')] };
    seedMeetingCache(MEETING_1, m1Draft, { transcribeStatus: { enabled: true, state: 'none', runId: null, errorCode: null } });
    seedMeetingCache(MEETING_2, m2Draft, { transcribeStatus: { enabled: true, state: 'none', runId: null, errorCode: null } });

    const startDef = deferred<unknown>();
    state.handlers['meetings.transcript.start'] = () => startDef.promise;

    const { container, rerender } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <VyTranscribe meetingId={MEETING_1} hasDraft />
        </IntlProvider>
      </QueryClientProvider>
    ));

    const startBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.start)!;
    expect(startBtn).toBeDefined();
    expect(startBtn.className).toContain('max-md:min-h-11');

    // Rapid double-click on Start sends exactly one RPC.
    await act(async () => {
      click(startBtn);
      click(startBtn);
    });
    expect(callsTo('meetings.transcript.start')).toEqual([{ meetingId: MEETING_1 }]);
    state.invalidatedKeys = [];
    startDef.resolve({});
    await settle();
    expect(state.invalidatedKeys).toEqual([JSON.stringify(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }])]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'status', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(false);

    // Stop double-click sends exactly one cancel RPC and scopes invalidation to MEETING_1.
    const stopDef = deferred<unknown>();
    state.handlers['meetings.transcript.cancel'] = () => stopDef.promise;
    state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      enabled: true,
      state: 'running',
      runId: 'run-1',
      errorCode: null,
    });
    await settle();
    const stopBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.stop)!;
    expect(stopBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      click(stopBtn);
      click(stopBtn);
    });
    expect(callsTo('meetings.transcript.cancel')).toEqual([{ meetingId: MEETING_1 }]);
    state.invalidatedKeys = [];
    stopDef.resolve({});
    await settle();
    expect(state.invalidatedKeys).toEqual([JSON.stringify(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }])]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'status', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

    // Copy double-click sends exactly one copyResult RPC and invalidates only MEETING_1 caches (never MEETING_2).
    const copyDef = deferred<unknown>();
    state.handlers['meetings.transcript.copyResult'] = () => copyDef.promise;
    state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      enabled: true,
      state: 'ready',
      runId: 'run-1',
      errorCode: null,
    });
    await settle();
    const copyBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.copy)!;
    const readyRestartBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.restart)!;
    expect(copyBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      click(copyBtn);
      click(copyBtn);
      // Mutual exclusion: clicking Restart while Copy is in flight must not reset Copy or open redo confirmation.
      click(readyRestartBtn);
    });
    expect(callsTo('meetings.transcript.copyResult')).toEqual([{ meetingId: MEETING_1, runId: 'run-1' }]);
    expect(container.querySelector('[data-testid="vy-redo-confirm"]')).toBeNull();

    // Switch to MEETING_2 while MEETING_1 copy is still in flight: late settlement must not leak "copied" into MEETING_2 or touch MEETING_2 caches.
    state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: MEETING_2 }], {
      meetingId: MEETING_2,
      enabled: true,
      state: 'ready',
      runId: 'run-2',
      errorCode: null,
    });
    await rerender(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <VyTranscribe meetingId={MEETING_2} hasDraft />
        </IntlProvider>
      </QueryClientProvider>,
    );
    state.invalidatedKeys = [];
    copyDef.resolve({});
    await settle();
    expect(container.textContent).not.toContain(en.meetings.transcript.vy.copied);
    expect(state.invalidatedKeys.toSorted()).toEqual([
      JSON.stringify(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'tracker', 'hits', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }]),
    ]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'status', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(true);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'tracker', 'hits', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

    // Redo confirmation flow on MEETING_2 has 44px mobile targets and locks double-click on confirmRedo.
    const restartBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.restart)!;
    expect(restartBtn.className).toContain('max-md:min-h-11');
    await act(async () => click(restartBtn));
    const redoYes = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.redoYes)!;
    const redoNo = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.redoNo)!;
    expect(redoYes.className).toContain('max-md:min-h-11');
    expect(redoNo.className).toContain('max-md:min-h-11');
    const redoDef = deferred<unknown>();
    state.handlers['meetings.transcript.start'] = () => redoDef.promise;
    const m2CopyBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.vy.copy)!;
    await act(async () => {
      click(redoYes);
      click(redoYes);
      // Mutual exclusion: clicking Copy or Redo No while Redo Start is in flight must not fire copyResult or dismiss confirm.
      click(m2CopyBtn);
      click(redoNo);
    });
    expect(callsTo('meetings.transcript.start')).toHaveLength(2);
    expect(callsTo('meetings.transcript.start')[1]).toEqual({ meetingId: MEETING_2, confirmRedo: true });
    expect(callsTo('meetings.transcript.copyResult')).toHaveLength(1);
    expect(container.querySelector('[data-testid="vy-redo-confirm"]')).not.toBeNull();
    redoDef.resolve({});
    await settle();
  });

  it('surfaces VyTranscribe status.error with a 44px retry button that recovers on refetch', async () => {
    let attempts = 0;
    state.queryHandlers['meetings.transcript.status'] = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('status network down');
      return { meetingId: MEETING_1, enabled: true, state: 'none', runId: null, errorCode: null };
    };

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <VyTranscribe meetingId={MEETING_1} hasDraft={false} />
        </IntlProvider>
      </QueryClientProvider>
    ));
    await settle();

    expect(container.querySelector('[data-testid="vy-transcribe"]')).not.toBeNull();
    expect(container.textContent).toContain('status network down');
    const retryBtn = container.querySelector('[data-testid="vy-transcribe-retry"]')!;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.className).toContain('max-md:min-h-11');

    await act(async () => click(retryBtn));
    await settle();

    expect(attempts).toBe(2);
    expect(container.textContent).toContain(en.meetings.transcript.vy.start);
    expect(container.querySelector('[data-testid="vy-transcribe-retry"]')).toBeNull();
  });

  it('blocks invisible-only TranscriptLineEditor edits, locks double-click saves, normalizes NFC, scopes invalidations, and sets max-md:min-h-11', async () => {
    const m1Draft: Transcript = {
      meetingId: MEETING_1,
      isRecorder: true,
      stage: 'draft',
      segments: [makeSegment('s1', 0, 'Xin chào', { speakerLabel: 'Lan' })],
    };
    const m2Draft: Transcript = {
      meetingId: MEETING_2,
      isRecorder: true,
      stage: 'draft',
      segments: [makeSegment('s2', 0, 'Họp khác', { speakerLabel: 'Nam' })],
    };
    seedMeetingCache(MEETING_1, m1Draft);
    seedMeetingCache(MEETING_2, m2Draft);

    const saveDef = deferred<unknown>();
    state.handlers['meetings.transcript.correct'] = () => saveDef.promise;

    const { container, rerender } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingTranscript meetingId={MEETING_1} />
        </IntlProvider>
      </QueryClientProvider>
    ));

    const editBtn = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:00')}"]`)!;
    await act(async () => click(editBtn));

    const speakerInput = container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`)!;
    const textInput = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)!;
    const findBtn = (label: string) => container.querySelectorAll('button').find((b) => b.textContent === label)!;

    expect(speakerInput.className).toContain('max-md:min-h-11');
    expect(findBtn(en.meetings.transcript.save).className).toContain('max-md:min-h-11');
    expect(findBtn(en.meetings.transcript.cancel).className).toContain('max-md:min-h-11');

    // Invisible-only line text cannot be saved.
    await act(async () => typeInto(textInput, '\u200B\u202E\uD800'));
    expect(findBtn(en.meetings.transcript.save).disabled).toBe(true);
    await act(async () => click(findBtn(en.meetings.transcript.save)));
    expect(callsTo('meetings.transcript.correct')).toHaveLength(0);

    // Adding only invisible characters to unchanged server text keeps Save disabled.
    await act(async () => typeInto(textInput, 'Xin chào\u200B'));
    expect(findBtn(en.meetings.transcript.save).disabled).toBe(true);

    // Invisible-only speaker label cannot be saved even with valid text.
    await act(async () => typeInto(textInput, 'Chốt\u200B giá Vie\u0323\u0302t'));
    await act(async () => typeInto(speakerInput, '\u200B\u202E'));
    expect(findBtn(en.meetings.transcript.save).disabled).toBe(true);
    await act(async () => click(findBtn(en.meetings.transcript.save)));
    expect(callsTo('meetings.transcript.correct')).toHaveLength(0);

    // Valid NFC + cleaned speaker & text: rapid double-click fires exactly 1 RPC with sanitized payload.
    await act(async () => typeInto(speakerInput, '  Chi\u0323\u200B  Lan\u202E  '));
    expect(findBtn(en.meetings.transcript.save).disabled).toBe(false);
    const saveBtn = findBtn(en.meetings.transcript.save);
    await act(async () => {
      click(saveBtn);
      click(saveBtn);
    });
    expect(callsTo('meetings.transcript.correct')).toEqual([
      { segmentId: 's1', text: 'Chốt giá Việt', speakerLabel: 'Chị Lan' },
    ]);

    state.invalidatedKeys = [];
    saveDef.resolve({});
    await settle();
    expect(state.invalidatedKeys.toSorted()).toEqual([
      JSON.stringify(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'tracker', 'hits', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'get', { meetingId: MEETING_1 }]),
    ]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'tracker', 'hits', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

    // Text-only edit on a double-spaced stored speaker label keeps Save disabled on open and sends no speakerLabel.
    const doubleSpacedCalls: unknown[] = [];
    await rerender(
      <IntlProvider locale="en" messages={catalog('en')}>
        <LineHarness
          segment={makeSegment('s-ds', 10, 'Nội dung cũ', { speakerLabel: 'Nguyễn  Nam' })}
          onSave={async (input) => {
            doubleSpacedCalls.push(input);
          }}
        />
      </IntlProvider>,
    );
    const dsEditBtn = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:10')}"]`)!;
    await act(async () => click(dsEditBtn));
    const dsSave = () => container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save)!;
    expect(dsSave().disabled).toBe(true);
    const dsText = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)!;
    await act(async () => typeInto(dsText, 'Nội dung mới'));
    expect(dsSave().disabled).toBe(false);
    await act(async () => click(dsSave()));
    await settle();
    expect(doubleSpacedCalls).toEqual([{ segmentId: 's-ds', beforeText: 'Nội dung cũ', text: 'Nội dung mới' }]);
  });

  it('locks SpeakerMergeBar rename and Vy speakerGuess, guards IME Enter, sanitizes token estimates, surfaces guessStatusQuery.error, and scopes invalidations', async () => {
    const m1Segments = [
      makeSegment('s1', 0, 'Xin chào', { speakerLabel: 'Người nói 1' }),
      makeSegment('s2', 5, 'Mình là Minh', { speakerLabel: 'Anh Minh' }),
    ];
    const m2Draft: Transcript = {
      meetingId: MEETING_2,
      isRecorder: true,
      stage: 'draft',
      segments: [makeSegment('m2-s1', 0, 'Khác', { speakerLabel: 'Lan' })],
    };
    seedMeetingCache(MEETING_1, { meetingId: MEETING_1, isRecorder: true, stage: 'draft', segments: m1Segments });
    seedMeetingCache(MEETING_2, m2Draft);

    // 1. Surface guessStatusQuery.error with retry button instead of silently hiding it.
    let statusAttempts = 0;
    state.queryHandlers['meetings.results.speakerGuessStatus'] = async () => {
      statusAttempts += 1;
      if (statusAttempts === 1) throw new Error('guess status failed');
      return {
        meetingId: MEETING_1,
        available: true,
        reason: null,
        estimate: { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cost: '0.001' },
      } as unknown as SpeakerGuessStatus;
    };

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SpeakerMergeBar meetingId={MEETING_1} segments={m1Segments} />
        </IntlProvider>
      </QueryClientProvider>
    ));
    await settle();

    expect(container.textContent).toContain('guess status failed');
    const guessRetryBtn = container.querySelector('[data-testid="speaker-guess-retry"]')!;
    expect(guessRetryBtn).not.toBeNull();
    expect(guessRetryBtn.className).toContain('max-md:min-h-11');

    // Recover with non-finite token estimates: must NOT render "NaN" or estimate badge.
    await act(async () => click(guessRetryBtn));
    await settle();
    expect(container.querySelector('[data-testid="speaker-guess-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="speaker-guess-estimate"]')).toBeNull();
    expect(container.textContent).not.toContain('NaN');

    // Valid finite integer tokens with malformed cost falls back to token-only estimate without rendering "NaN".
    state.client.setQueryData(['meetings', 'results', 'speakerGuessStatus', { meetingId: MEETING_1 }], {
      meetingId: MEETING_1,
      available: true,
      reason: null,
      estimate: { inputTokens: 800, outputTokens: 500, cost: 'NaN' },
    });
    await settle();
    const fallbackEstimate = container.querySelector('[data-testid="speaker-guess-estimate"]')?.textContent ?? '';
    expect(fallbackEstimate).toMatch(/1[.,]300/);
    expect(fallbackEstimate).not.toContain('NaN');

    // 2. Rapid double-click on metered Vy speakerGuess fires exactly 1 RPC.
    const guessDef = deferred<SpeakerGuessAnswer>();
    state.handlers['meetings.results.speakerGuess'] = () => guessDef.promise;
    const guessTrigger = container.querySelector('[data-testid="speaker-guess-trigger"]')!;
    await act(async () => {
      click(guessTrigger);
      click(guessTrigger);
    });
    expect(callsTo('meetings.results.speakerGuess')).toEqual([{ meetingId: MEETING_1 }]);
    guessDef.resolve({ state: 'none', errorCode: null, guesses: [], dropped: 0 });
    await settle();

    // 3. Vietnamese IME composition guard on guestName input prevents premature Enter / submit.
    const guestInput = container.querySelector(`input[placeholder="${viMessages.meetings.transcript.speakers.guestPlaceholder}"]`)!;
    const form = guestInput.closest('form')!;
    await act(async () => typeInto(guestInput, 'Khách Tuấn'));
    let keyNotPrevented = true;
    await act(async () => {
      guestInput.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      keyNotPrevented = guestInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
      submit(form);
    });
    expect(keyNotPrevented).toBe(false);
    expect(callsTo('meetings.results.nameSpeaker')).toHaveLength(0);

    // 4. After compositionend, rapid double-submit fires exactly 1 rename RPC and invalidates only MEETING_1 caches.
    const renameDef = deferred<unknown>();
    state.handlers['meetings.results.nameSpeaker'] = () => renameDef.promise;
    await act(async () => {
      guestInput.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
      submit(form);
      submit(form);
    });
    expect(callsTo('meetings.results.nameSpeaker')).toEqual([{ meetingId: MEETING_1, label: 'Người nói 1', name: 'Khách Tuấn' }]);
    state.invalidatedKeys = [];
    renameDef.resolve({ meetingId: MEETING_1, label: 'Người nói 1', name: 'Khách Tuấn', lines: 1 });
    await settle();
    expect(state.invalidatedKeys.toSorted()).toEqual([
      JSON.stringify(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'tracker', 'hits', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'get', { meetingId: MEETING_1 }]),
    ]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'tracker', 'hits', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
  });

  it('locks Merge Up against double-clicks, scopes merge invalidations, guards TranscriptLine merge callbacks, and gives highlight mark buttons 44px mobile targets', async () => {
    const m1Draft: Transcript = {
      meetingId: MEETING_1,
      isRecorder: true,
      stage: 'draft',
      segments: [
        makeSegment('s1', 0, 'Dòng một', { speakerLabel: 'Lan' }),
        makeSegment('s2', 5, 'Dòng hai', { speakerLabel: 'Lan' }),
        makeSegment('s3', 10, 'Dòng ba', { speakerLabel: 'Nam' }),
      ],
    };
    const m2Draft: Transcript = {
      meetingId: MEETING_2,
      isRecorder: true,
      stage: 'draft',
      segments: [makeSegment('m2-s1', 0, 'Khác', { speakerLabel: 'Lan' })],
    };
    seedMeetingCache(MEETING_1, m1Draft);
    seedMeetingCache(MEETING_2, m2Draft);

    const mergeDef = deferred<unknown>();
    state.handlers['meetings.transcript.mergeLines'] = () => mergeDef.promise;

    const { container, rerender } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingTranscript meetingId={MEETING_1} />
        </IntlProvider>
      </QueryClientProvider>
    ));

    // Rapid double-click on same-speaker Merge Up fires exactly 1 RPC.
    const mergeBtns = container.querySelectorAll('[data-testid="transcript-merge-up"]');
    expect(mergeBtns).toHaveLength(2);
    await act(async () => {
      click(mergeBtns[0]!);
      click(mergeBtns[0]!);
    });
    expect(callsTo('meetings.transcript.mergeLines')).toEqual([
      { meetingId: MEETING_1, firstSegmentId: 's1', secondSegmentId: 's2' },
    ]);

    state.invalidatedKeys = [];
    mergeDef.resolve({
      meetingId: MEETING_1,
      mergedSegmentId: 'merged-1',
      removedSegmentIds: ['s1', 's2'],
      startSeconds: 0,
      endSeconds: 10,
      speakerLabel: 'Lan',
      text: 'Dòng một Dòng hai',
    });
    await settle();
    expect(state.invalidatedKeys.toSorted()).toEqual([
      JSON.stringify(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'tracker', 'hits', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'get', { meetingId: MEETING_1 }]),
    ]);
    expect(state.client.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'tracker', 'hits', { meetingId: MEETING_2 }])?.isInvalidated).toBe(false);

    // Different-speaker merge confirm double-click fires 1 RPC and keeps confirmation open until settled.
    const diffMergeDef = deferred<unknown>();
    state.handlers['meetings.transcript.mergeLines'] = () => diffMergeDef.promise;
    const latestMergeBtns = container.querySelectorAll('[data-testid="transcript-merge-up"]');
    await act(async () => click(latestMergeBtns[1]!));
    const confirmBox = container.querySelector('[data-testid="transcript-merge-up-confirm"]')!;
    const confirmBtn = confirmBox.querySelector('button')!;
    await act(async () => {
      click(confirmBtn);
      click(confirmBtn);
    });
    expect(callsTo('meetings.transcript.mergeLines')).toHaveLength(2);
    expect(container.querySelector('[data-testid="transcript-merge-up-confirm"]')).not.toBeNull();
    diffMergeDef.resolve({});
    await settle();
    expect(container.querySelector('[data-testid="transcript-merge-up-confirm"]')).toBeNull();

    // Published transcript highlight mark buttons carry max-md:min-h-11 (both ROW_MARK_BUTTON_CLASS and ROW_MARK_BUTTON_AUTO_CLASS).
    const published: Transcript = {
      meetingId: MEETING_1,
      isRecorder: false,
      stage: 'published',
      segments: [makeSegment('p1', 0, 'Đã công bố', { stage: 'published' })],
    };
    seedMeetingCache(MEETING_1, published);
    await rerender(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingTranscript meetingId={MEETING_1} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    const markBtn = container.querySelector('[data-testid="transcript-highlight"]')!;
    expect(markBtn).not.toBeNull();
    expect(markBtn.className).toContain('max-md:min-h-11');

    // Direct TranscriptLine without onCopyQuote exercises ROW_MARK_BUTTON_AUTO_CLASS as well.
    await rerender(
      <IntlProvider locale="en" messages={catalog('en')}>
        <LineHarness
          segment={makeSegment('p1', 0, 'Đã công bố', { stage: 'published' })}
          onSave={async () => undefined}
        />
      </IntlProvider>,
    );
    const autoMarkBtn = container.querySelector('[data-testid="transcript-highlight"]')!;
    expect(autoMarkBtn.className).toContain('max-md:min-h-11');

    // Stale merge rejection after previousSegmentId changes (different mergeKey) or unmount does not leak error.
    const staleReject = deferred<void>();
    const onMergeUp = vi.fn(() => staleReject.promise);
    const draftSeg = makeSegment('d2', 10, 'Line 2', { speakerLabel: 'Lan' });
    await rerender(
      <IntlProvider locale="en" messages={catalog('en')}>
        <LineHarness
          segment={draftSeg}
          previousSegmentId="d1"
          previousSpeakerLabel="Lan"
          onSave={async () => undefined}
          onMergeUp={onMergeUp}
        />
      </IntlProvider>,
    );
    await act(async () => click(container.querySelector('[data-testid="transcript-merge-up"]')!));
    expect(onMergeUp).toHaveBeenCalledTimes(1);

    // Change previousSegmentId before staleReject fails -> stale error must not appear on the new mergeKey.
    await rerender(
      <IntlProvider locale="en" messages={catalog('en')}>
        <LineHarness
          segment={draftSeg}
          previousSegmentId="d0"
          previousSpeakerLabel="Lan"
          onSave={async () => undefined}
          onMergeUp={onMergeUp}
        />
      </IntlProvider>,
    );
    await act(async () => {
      staleReject.reject(new Error('stale merge failure'));
      await Promise.resolve();
    });
    await settle();
    expect(container.textContent).not.toContain('stale merge failure');

    // Unmount mid-merge must also not throw on late rejection.
    const unmountReject = deferred<void>();
    await rerender(
      <IntlProvider locale="en" messages={catalog('en')}>
        <LineHarness
          segment={draftSeg}
          previousSegmentId="d0"
          previousSpeakerLabel="Lan"
          onSave={async () => undefined}
          onMergeUp={() => unmountReject.promise}
        />
      </IntlProvider>,
    );
    await act(async () => click(container.querySelector('[data-testid="transcript-merge-up"]')!));
    await rerender(null);
    await act(async () => {
      unmountReject.reject(new Error('unmounted failure'));
      await Promise.resolve();
    });
  });
});
