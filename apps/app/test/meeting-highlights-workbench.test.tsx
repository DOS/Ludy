// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Meeting Detail Highlights & Notes Workbench (#9701):
// recorder-only Save to my notes (format, basedOn stale check, NOTES_BODY_MAX, live sync with MeetingNotes),
// All/Mine scope filter & chronological Copy all highlights, CopyButton aria-live & unmount cleanup,
// and composable MeetingTranscript Highlights (N) filter chip with zero extra RPCs.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type Highlights, type Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  appendHighlightLinesToNotes,
  countHighlightedSegments,
  countHighlightsByScope,
  filterHighlightsByScope,
  formatHighlightBullets,
  formatHighlightLinesForNotes,
  formatHighlightNoteLine,
  formatHighlightTimestamp,
  isHighlightedSegment,
  sortHighlightsChronologically,
} from '../src/lib/highlights.ts';
import { filterTranscriptSegments, foldSegmentWords } from '../src/lib/transcript-search.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000009701';
const MEETING_B = '00000000-0000-4000-8000-000000009702';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  rpcCalls: [] as string[],
  notesBody: '',
  notesUpdatedAt: null as string | null,
  notesGetCalls: [] as Array<{ meetingId: string }>,
  notesSaveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null }>,
  notesSaveError: null as unknown,
  notesGetHandler: null as null | ((input: { meetingId: string }) => Promise<{ meetingId: string; body: string; updatedAt: string | null }>),
  notesSaveHandler: null as null | ((input: { meetingId: string; body: string; basedOn?: string | null }) => Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>),
  highlightRemoveCalls: [] as Array<{ meetingId: string; highlightId: string }>,
  highlightRemoveHandler: null as null | ((input: { meetingId: string; highlightId: string }) => Promise<unknown>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const route = path.join('.');
            const meetingId = opts?.input?.meetingId;
            const key = meetingId ? [...path, meetingId] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.results.notesGet') {
                  return {
                    meetingId: meetingId ?? MEETING_ID,
                    body: state.notesBody,
                    updatedAt: state.notesUpdatedAt,
                  };
                }
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                return cached !== undefined ? cached : Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            return meetingId ? [...path, meetingId] : path;
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            return meetingId ? [...path, meetingId] : path;
          };
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push(route);
            if (route === 'meetings.results.notesGet') {
              const meetingId = String(input.meetingId ?? MEETING_ID);
              state.notesGetCalls.push({ meetingId });
              if (state.notesGetHandler) return state.notesGetHandler({ meetingId });
              return { meetingId, body: state.notesBody, updatedAt: state.notesUpdatedAt };
            }
            if (route === 'meetings.results.notesSave') {
              const payload = input as { meetingId: string; body: string; basedOn?: string | null };
              state.notesSaveCalls.push(payload);
              if (state.notesSaveHandler) return state.notesSaveHandler(payload);
              if (state.notesSaveError !== null) throw state.notesSaveError;
              state.notesBody = payload.body;
              state.notesUpdatedAt = `2026-12-17T22:00:0${state.notesSaveCalls.length}.000Z`;
              return { meetingId: payload.meetingId, saved: payload.body !== '', updatedAt: state.notesUpdatedAt };
            }
            if (route === 'meetings.highlight.remove') {
              const payload = input as { meetingId: string; highlightId: string };
              state.highlightRemoveCalls.push(payload);
              if (state.highlightRemoveHandler) return state.highlightRemoveHandler(payload);
              return { removed: true };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 attaches event listeners on FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CopyButton, MeetingHighlights } = await import('../src/components/meeting-highlights.tsx');
const { MeetingNotes } = await import('../src/components/meeting-notes.tsx');
const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');

const makeSegment = (
  id: string,
  startSeconds: number,
  speakerLabel: string,
  text: string,
  stage: 'draft' | 'published' = 'published',
): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel,
  text,
  stage,
  corrected: false,
  source: 'ludy',
});

const makeHighlight = (
  id: string,
  startSeconds: number,
  endSeconds: number,
  mine: boolean,
  markedBy: string | null,
): Highlights['highlights'][number] => ({
  id,
  startSeconds,
  endSeconds,
  mine,
  markedBy,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (input.type === '') input.type = 'search';
  setter?.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedMeetingQueries(
  meetingId: string,
  transcript: Transcript,
  highlights: Highlights['highlights'],
  notesBody = '',
  notesUpdatedAt: string | null = null,
): void {
  state.notesBody = notesBody;
  state.notesUpdatedAt = notesUpdatedAt;
  state.client.setQueryData(['meetings', 'transcript', 'get', meetingId], transcript);
  state.client.setQueryData(['meetings', 'highlight', 'list', meetingId], { meetingId, highlights });
  state.client.setQueryData(['meetings', 'results', 'notesGet', meetingId], {
    meetingId,
    body: notesBody,
    updatedAt: notesUpdatedAt,
  });
  state.client.setQueryData(['meetings', 'results', 'summaryStatus', meetingId], {
    meetingId,
    enabled: false,
    reason: 'off',
  });
  state.client.setQueryData(['meetings', 'transcript', 'status', meetingId], {
    meetingId,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', meetingId], {
    candidates: [],
    truncated: false,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', meetingId], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', meetingId], {
    meetingId,
    to: 'en',
    parts: [],
  });
  state.client.setQueryData(['meetings', 'get', meetingId], { id: meetingId, recorderUserId: 'u1', readers: [] });
  state.client.setQueryData(['org', 'get'], {
    members: [{ userId: 'u1', displayName: 'Chị Lan', email: 'lan@example.com' }],
  });
  state.client.setQueryData(['meetings', 'links', 'list', meetingId], []);
}

describe('highlights workbench pure helpers (#9701)', () => {
  it('formats highlight note lines cleanly and handles missing speaker, timestamp, or whitespace', () => {
    expect(formatHighlightTimestamp(0)).toBe('00:00');
    expect(formatHighlightTimestamp(65.8)).toBe('01:05');
    expect(formatHighlightTimestamp(3725.2)).toBe('01:02:05');

    expect(
      formatHighlightNoteLine({ startSeconds: 65.4, speakerLabel: 'Anh Nam', text: 'Báo giá\n2.500.000đ' }),
    ).toBe('[01:05] Anh Nam: Báo giá 2.500.000đ');
    expect(formatHighlightNoteLine({ startSeconds: 20, speakerLabel: '  ', text: 'Chốt giao thứ Sáu' })).toBe(
      '[00:20] Chốt giao thứ Sáu',
    );
    expect(formatHighlightNoteLine({ startSeconds: null, speakerLabel: 'Chị Lan', text: 'Gửi hợp đồng' })).toBe(
      'Chị Lan: Gửi hợp đồng',
    );
    expect(formatHighlightNoteLine({ startSeconds: undefined, speakerLabel: null, text: 'Chỉ trích dẫn' })).toBe(
      'Chỉ trích dẫn',
    );
    expect(formatHighlightNoteLine({ startSeconds: 20, speakerLabel: 'Chị Lan', text: '   ' })).toBe('');
  });

  it('appends highlight lines idempotently and enforces NOTES_BODY_MAX in code points without truncating', () => {
    const first = appendHighlightLinesToNotes('', ['[00:20] Hùng: Báo giá gói chuẩn']);
    expect(first).toEqual({ ok: true, body: '[00:20] Hùng: Báo giá gói chuẩn', addedCount: 1 });

    const second = appendHighlightLinesToNotes('Ý cũ\n', ['[00:20] Hùng: Báo giá gói chuẩn']);
    expect(second).toEqual({ ok: true, body: 'Ý cũ\n[00:20] Hùng: Báo giá gói chuẩn', addedCount: 1 });

    const dup = appendHighlightLinesToNotes('Ý cũ\n[00:20] Hùng: Báo giá gói chuẩn', ['[00:20] Hùng: Báo giá gói chuẩn']);
    expect(dup).toEqual({ ok: true, body: 'Ý cũ\n[00:20] Hùng: Báo giá gói chuẩn', addedCount: 0 });

    const nearMaxEmoji = '😀'.repeat(NOTES_BODY_MAX - 5);
    expect(appendHighlightLinesToNotes(nearMaxEmoji, ['[00:20] Lan: OK'])).toEqual({ ok: false, reason: 'too_long' });

    const exactFit = appendHighlightLinesToNotes('a'.repeat(NOTES_BODY_MAX - 6), ['12345']);
    expect(exactFit.ok).toBe(true);
    if (exactFit.ok) {
      expect(Array.from(exactFit.body).length).toBe(NOTES_BODY_MAX);
    }

    expect(appendHighlightLinesToNotes('Ý cũ', ['   '])).toEqual({ ok: false, reason: 'empty' });
  });

  it('counts/filters All vs Mine scope and formats chronological deduplicated bullets', () => {
    const segments = [
      makeSegment('s1', 10, 'Lan', 'Chào mọi người'),
      makeSegment('s2', 20, 'Hùng', 'Báo giá 2.500.000đ'),
      makeSegment('s3', 30, 'Lan', 'Chốt hạn thứ Sáu'),
      makeSegment('s4', 40, 'Hùng', 'Xong buổi họp'),
    ];
    const items = [
      makeHighlight('h3', 30, 40, false, 'Minh'),
      makeHighlight('h1', 10, 10, true, null),
      makeHighlight('h2', 20, 30, true, null),
    ];

    expect(countHighlightsByScope(items)).toEqual({ all: 3, mine: 2 });
    expect(filterHighlightsByScope(items, 'all')).toBe(items);
    expect(filterHighlightsByScope(items, 'mine').map((h) => h.id)).toEqual(['h1', 'h2']);
    expect(sortHighlightsChronologically(items).map((h) => h.id)).toEqual(['h1', 'h2', 'h3']);

    // Overlapping ranges [20..30] and [30..40] do not duplicate the line at 00:30.
    expect(formatHighlightBullets(items, segments)).toBe(
      [
        '- [00:10] Lan: Chào mọi người',
        '- [00:20] Hùng: Báo giá 2.500.000đ',
        '- [00:30] Lan: Chốt hạn thứ Sáu',
        '- [00:40] Hùng: Xong buổi họp',
      ].join('\n'),
    );
    expect(formatHighlightBullets(filterHighlightsByScope(items, 'mine'), segments)).toBe(
      [
        '- [00:10] Lan: Chào mọi người',
        '- [00:20] Hùng: Báo giá 2.500.000đ',
        '- [00:30] Lan: Chốt hạn thứ Sáu',
      ].join('\n'),
    );
    expect(formatHighlightLinesForNotes(items[0]!, segments)).toEqual([
      '[00:30] Lan: Chốt hạn thứ Sáu',
      '[00:40] Hùng: Xong buổi họp',
    ]);
    expect(formatHighlightBullets(items, [])).toBe('');
  });

  it('matches highlighted published segments and composes with L30, speaker, and Vietnamese keyword filters', () => {
    const segments = [
      makeSegment('s1', 10, 'Chị Lan', 'Gói chuẩn giá bao nhiêu?'),
      makeSegment('s2', 20, 'Anh Nam', 'Báo giá 2.500.000đ một tháng'),
      makeSegment('s3', 30, 'Chị Lan', 'Báo giá 5.000.000đ gửi vào thứ Sáu'),
      makeSegment('s4', 40, 'Chị Lan', 'Bản nháp chưa đăng 9.000.000đ', 'draft'),
    ];
    const ranges = [{ startSeconds: 20, endSeconds: 40 }];

    expect(isHighlightedSegment(segments[0]!, ranges)).toBe(false);
    expect(isHighlightedSegment(segments[1]!, ranges)).toBe(true);
    expect(isHighlightedSegment(segments[3]!, ranges)).toBe(false);
    expect(countHighlightedSegments(segments, ranges)).toBe(2);

    // Zero-allocation fast path when no filter is active.
    expect(filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: '', highlightsOnly: false, highlights: ranges })).toBe(segments);

    const preFolded = segments.map((s) => foldSegmentWords(s.text));
    const combined = filterTranscriptSegments(
      segments,
      {
        lineFilter: 'figure',
        speaker: 'Chị Lan',
        query: 'bao gia thu sau',
        highlightsOnly: true,
        highlights: ranges,
      },
      preFolded,
    );
    expect(combined.map((s) => s.id)).toEqual(['s3']);
  });
});

describe('MeetingHighlights & MeetingNotes workbench DOM flows (#9701)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.notesGetCalls.length = 0;
    state.notesSaveCalls.length = 0;
    state.notesSaveError = null;
    state.notesGetHandler = null;
    state.notesSaveHandler = null;
    state.highlightRemoveCalls.length = 0;
    state.highlightRemoveHandler = null;
    state.notesBody = '';
    state.notesUpdatedAt = null;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    // Teardown scoped DOM first (LIFO) before restoring real timers so fake requestAnimationFrame stubs are not written back.
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mount(node: React.ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: React.ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('lets the recorder save a highlight to private notes, enforces basedOn, prevents duplicates, and live-syncs MeetingNotes', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [
        makeSegment('s1', 20, 'Hùng', 'Báo giá cho khách Á Châu'),
        makeSegment('s2', 65, 'Lan', 'Chốt gửi hợp đồng thứ Sáu'),
      ],
    };
    const highlights = [makeHighlight('h1', 20, 20, true, null)];
    seedMeetingQueries(MEETING_ID, transcript, highlights, 'Ghi chú ban đầu', '2026-12-17T21:55:00.000Z');

    const onNotesSaved = vi.fn();
    const onSeek = vi.fn();
    const { container, render } = mount(
      <div>
        <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />
        <MeetingNotes meetingId={MEETING_ID} onSeek={onSeek} />
      </div>,
      'vi',
    );
    await render();

    const saveBtn = container.querySelector('[data-testid="highlight-save-to-notes"]');
    expect(saveBtn).not.toBeNull();
    expect(saveBtn?.textContent).toBe(viMessages.meetings.highlights.saveToNotes);
    expect(saveBtn?.className).toContain('max-md:min-h-11');
    // WCAG 2.5.3: aria-label starts with visible button text.
    expect(saveBtn?.getAttribute('aria-label')?.startsWith(viMessages.meetings.highlights.saveToNotes)).toBe(true);

    await act(async () => {
      clickNode(saveBtn);
      await flushMicrotasks();
    });

    expect(state.notesGetCalls).toEqual([{ meetingId: MEETING_ID }]);
    expect(state.notesSaveCalls).toEqual([
      {
        meetingId: MEETING_ID,
        body: 'Ghi chú ban đầu\n[00:20] Hùng: Báo giá cho khách Á Châu',
        basedOn: '2026-12-17T21:55:00.000Z',
      },
    ]);
    expect(onNotesSaved).toHaveBeenCalledWith({
      body: 'Ghi chú ban đầu\n[00:20] Hùng: Báo giá cho khách Á Châu',
      updatedAt: '2026-12-17T22:00:01.000Z',
    });

    const status = container.querySelector('[data-testid="highlight-save-status"]');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.highlights.savedToNotes);

    // Sibling MeetingNotes updates live without page reload, including clickable [00:20] timestamp.
    const textarea = container.querySelector('[data-testid="meeting-notes"]')?.querySelector('textarea');
    expect(textarea?.value).toBe('Ghi chú ban đầu\n[00:20] Hùng: Báo giá cho khách Á Châu');
    const seekChip = container.querySelector('[data-testid="notes-timestamp-seek"]');
    expect(seekChip?.textContent).toBe('[00:20]');

    // Clicking again detects duplicate and does not call notesSave a second time.
    await act(async () => {
      clickNode(saveBtn);
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(1);
    expect(status?.textContent).toBe(viMessages.meetings.highlights.alreadyInNotes);
  });

  it('refuses appending over NOTES_BODY_MAX without truncating and reports NOTES_STALE conflicts clearly', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('s1', 20, 'Hùng', 'Báo giá gói nâng cao')],
    };
    const highlights = [makeHighlight('h1', 20, 20, true, null)];
    seedMeetingQueries(MEETING_ID, transcript, highlights, '😀'.repeat(NOTES_BODY_MAX - 2), '2026-12-17T21:55:00.000Z');

    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />,
      'vi',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });

    expect(state.notesSaveCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="highlight-save-error"]')?.textContent).toContain(
      viMessages.meetings.highlights.saveToNotesTooLong,
    );

    // Now simulate a concurrent edit conflict (NOTES_STALE).
    state.notesBody = 'Ghi chú ngắn';
    state.notesSaveError = { code: 'NOTES_STALE' };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });

    expect(state.notesSaveCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="highlight-save-error"]')?.textContent).toContain(
      viMessages.meetings.highlights.saveToNotesStale,
    );
  });

  it('hides Save to my notes cleanly for non-recorders', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: false,
      stage: 'published',
      segments: [makeSegment('s1', 20, 'Hùng', 'Báo giá gói chuẩn')],
    };
    seedMeetingQueries(MEETING_ID, transcript, [makeHighlight('h1', 20, 20, true, null)]);

    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder={false} onJump={() => undefined} />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="highlight-save-to-notes"]')).toBeNull();
    expect(container.querySelector('[data-testid="highlight-save-status"]')).toBeNull();
    expect(state.notesGetCalls).toHaveLength(0);
    expect(state.notesSaveCalls).toHaveLength(0);
  });

  it('filters All/Mine highlights with counts, handles Mine(0) empty state, and copies visible highlights chronologically', async () => {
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

    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('s1', 15, 'Chị Lan', 'Mở đầu cuộc họp'),
        makeSegment('s2', 45, 'Anh Nam', 'Báo giá 2.500.000đ'),
        makeSegment('s3', 90, 'Chị Lan', 'Chốt thứ Sáu'),
      ],
    };
    const highlights = [
      makeHighlight('h3', 90, 90, false, 'Minh'),
      makeHighlight('h1', 15, 15, true, null),
      makeHighlight('h2', 45, 45, false, 'Trang'),
    ];
    seedMeetingQueries(MEETING_ID, transcript, highlights);

    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder={false} onJump={() => undefined} />,
      'vi',
    );
    await render();

    const allBtn = container.querySelector('[data-testid="highlights-scope-all"]');
    const mineBtn = container.querySelector('[data-testid="highlights-scope-mine"]');
    expect(allBtn?.textContent).toBe('Tất cả (3)');
    expect(allBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(mineBtn?.textContent).toBe('Của tôi (1)');
    expect(mineBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelectorAll('[data-testid="highlight"]')).toHaveLength(3);

    // Copy all visible highlights in chronological order.
    const copyAllBtn = container.querySelector('[data-testid="highlights-copy-all"]');
    expect(copyAllBtn?.textContent).toBe(viMessages.meetings.highlights.copyAll);
    await act(async () => {
      clickNode(copyAllBtn);
      await flushMicrotasks();
    });
    expect(written[0]).toBe(
      [
        '- [00:15] Chị Lan: Mở đầu cuộc họp',
        '- [00:45] Anh Nam: Báo giá 2.500.000đ',
        '- [01:30] Chị Lan: Chốt thứ Sáu',
      ].join('\n'),
    );
    expect(container.querySelector('[data-testid="highlights-copy-all-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="highlights-copy-all-status"]')?.textContent).toContain('3');

    // Switch to Mine (1) -> list narrows and Copy all copies only Mine.
    await act(async () => {
      clickNode(mineBtn);
    });
    expect(mineBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="highlight"]')).toHaveLength(1);
    expect(copyAllBtn?.textContent).toBe(viMessages.meetings.highlights.copyAll);

    await act(async () => {
      clickNode(copyAllBtn);
      await flushMicrotasks();
    });
    expect(written[1]).toBe('- [00:15] Chị Lan: Mở đầu cuộc họp');

    // Test Mine (0) empty state and reset back to All.
    state.client.setQueryData(['meetings', 'highlight', 'list', MEETING_ID], {
      meetingId: MEETING_ID,
      highlights: [makeHighlight('h2', 45, 45, false, 'Trang')],
    });
    await render();
    expect(container.querySelector('[data-testid="highlights-scope-mine"]')?.textContent).toBe('Của tôi (0)');
    expect(container.querySelector('[data-testid="highlights-scope-empty"]')?.textContent).toContain(
      viMessages.meetings.highlights.scope.emptyMine,
    );
    expect(container.querySelector('[data-testid="highlights-copy-all"]')?.hasAttribute('disabled')).toBe(true);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlights-scope-reset"]'));
    });
    expect(container.querySelector('[data-testid="highlights-scope-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="highlight"]')).toHaveLength(1);
  });

  it('announces copied state via aria-live="polite", handles clipboard failure, and clears its reset timer on unmount', async () => {
    let shouldFail = false;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn(async () => {
            if (shouldFail) throw new Error('denied');
          }),
        },
      },
      configurable: true,
      writable: true,
    });

    const { container, root, render } = mount(<CopyButton text="[00:10] Lan: Chốt giá" testId="unit-copy" />, 'en');
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await render();

      const btn = container.querySelector('[data-testid="unit-copy"]');
      const status = container.querySelector('[data-testid="unit-copy-status"]');
      expect(status?.getAttribute('aria-live')).toBe('polite');
      expect(status?.textContent).toBe('');

      // Clipboard denial announces copyFailed politely without throwing.
      shouldFail = true;
      await act(async () => {
        clickNode(btn);
        await flushMicrotasks();
      });
      expect(status?.textContent).toBe(en.meetings.highlights.copyFailed);

      // Clipboard success announces copied and schedules a 2000ms reset timer.
      shouldFail = false;
      await act(async () => {
        clickNode(btn);
        await flushMicrotasks();
      });

      expect(btn?.textContent).toBe(en.meetings.highlights.copied);
      expect(status?.textContent).toBe(en.meetings.highlights.copied);

      const clearCountBeforeUnmount = clearSpy.mock.calls.length;
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      expect(clearSpy.mock.calls.length).toBeGreaterThan(clearCountBeforeUnmount);

      // Advancing timers after unmount should not throw or schedule updates.
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
    } finally {
      clearSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('prevents duplicate remove RPCs on rapid double-click, disables all Remove buttons while pending, and clears stale errors on success (#10146)', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [
        makeSegment('s1', 20, 'Hùng', 'Báo giá cho khách Á Châu'),
        makeSegment('s2', 40, 'Lan', 'Chốt lịch giao hàng'),
      ],
    };
    const highlights = [
      makeHighlight('h1', 20, 20, true, null),
      makeHighlight('h2', 40, 40, true, null),
    ];
    seedMeetingQueries(MEETING_ID, transcript, highlights);

    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />,
      'vi',
    );
    await render();

    // First, trigger a remove error so we verify a later successful remove clears stale error state.
    state.highlightRemoveHandler = async () => {
      throw new Error('Remove failed once');
    };
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="highlight-remove"]')[0]);
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('Remove failed once');

    // Now defer remove and rapid double-click h1 + click h2 in the same tick.
    const pendingRemove = createDeferred<{ removed: boolean }>();
    state.highlightRemoveHandler = () => pendingRemove.promise;
    const removeBtnsBefore = container.querySelectorAll('[data-testid="highlight-remove"]');
    expect(removeBtnsBefore).toHaveLength(2);
    expect(removeBtnsBefore[0]?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(removeBtnsBefore[0]);
      clickNode(removeBtnsBefore[0]);
      clickNode(removeBtnsBefore[1]);
      await flushMicrotasks();
    });

    expect(state.highlightRemoveCalls).toEqual([
      { meetingId: MEETING_ID, highlightId: 'h1' },
      { meetingId: MEETING_ID, highlightId: 'h1' },
    ]);
    const removeBtnsPending = container.querySelectorAll('[data-testid="highlight-remove"]');
    expect(removeBtnsPending[0]?.hasAttribute('disabled')).toBe(true);
    expect(removeBtnsPending[1]?.hasAttribute('disabled')).toBe(true);
    expect(removeBtnsPending[0]?.getAttribute('aria-busy')).toBe('true');
    expect(removeBtnsPending[1]?.getAttribute('aria-busy')).toBeNull();

    // Resolve the pending remove -> unlocks buttons and clears stale error.
    await act(async () => {
      pendingRemove.resolve({ removed: true });
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('Remove failed once');
    const removeBtnsAfter = container.querySelectorAll('[data-testid="highlight-remove"]');
    expect(removeBtnsAfter[0]?.hasAttribute('disabled')).toBe(false);
    expect(removeBtnsAfter[1]?.hasAttribute('disabled')).toBe(false);

    // Subsequent remove works cleanly after lock release.
    state.highlightRemoveHandler = null;
    await act(async () => {
      clickNode(removeBtnsAfter[1]);
      await flushMicrotasks();
    });
    expect(state.highlightRemoveCalls).toHaveLength(3);
    expect(state.highlightRemoveCalls[2]).toEqual({ meetingId: MEETING_ID, highlightId: 'h2' });
  });

  it('unlocks Meeting B immediately on meetingId switch while saveToNotes is pending on Meeting A and ignores stale callbacks (#10146)', async () => {
    const transcriptA: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('sA', 20, 'Hùng', 'Chốt giá cuộc họp A')],
    };
    const transcriptB: Transcript = {
      meetingId: MEETING_B,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('sB', 30, 'Lan', 'Chốt giá cuộc họp B')],
    };
    seedMeetingQueries(MEETING_ID, transcriptA, [makeHighlight('hA', 20, 20, true, null)], '', null);
    seedMeetingQueries(MEETING_B, transcriptB, [makeHighlight('hB', 30, 30, true, null)], '', null);

    const saveA1 = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    const saveB1 = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    const saveA2 = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    const saveA3 = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    let aSaveCount = 0;

    state.notesGetHandler = async ({ meetingId }) => ({ meetingId, body: '', updatedAt: null });
    state.notesSaveHandler = (payload) => {
      if (payload.meetingId === MEETING_ID) {
        aSaveCount += 1;
        if (aSaveCount === 1) return saveA1.promise;
        if (aSaveCount === 2) return saveA2.promise;
        return saveA3.promise;
      }
      return saveB1.promise;
    };

    const onNotesSaved = vi.fn();
    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
      'vi',
    );
    await render();

    // Start save on Meeting A (stays pending).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(1);
    expect(state.notesSaveCalls[0]?.meetingId).toBe(MEETING_ID);

    // Switch to Meeting B while Meeting A save is still pending -> Meeting B is immediately unlocked.
    await render(
      <MeetingHighlights meetingId={MEETING_B} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
    );
    const saveBtnB = container.querySelector('[data-testid="highlight-save-to-notes"]');
    expect(saveBtnB?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      clickNode(saveBtnB);
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(2);
    expect(state.notesSaveCalls[1]?.meetingId).toBe(MEETING_B);

    // Meeting A settles while Meeting B is still pending: must NOT notify Meeting B or clear Meeting B's in-flight lock.
    await act(async () => {
      saveA1.resolve({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T01:00:00.000Z' });
      await flushMicrotasks();
    });
    expect(onNotesSaved).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="highlight-save-status"]')?.textContent).toBe('');

    // Clicking Save on Meeting B again while saveB1 is pending must still be blocked.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(2);

    // Now Meeting B resolves cleanly.
    await act(async () => {
      saveB1.resolve({ meetingId: MEETING_B, saved: true, updatedAt: '2026-12-19T01:00:02.000Z' });
      await flushMicrotasks();
    });
    expect(onNotesSaved).toHaveBeenCalledTimes(1);
    expect(onNotesSaved).toHaveBeenCalledWith({
      body: '[00:30] Lan: Chốt giá cuộc họp B',
      updatedAt: '2026-12-19T01:00:02.000Z',
    });
    expect(container.querySelector('[data-testid="highlight-save-status"]')?.textContent).toBe(
      viMessages.meetings.highlights.savedToNotes,
    );

    // Verify A -> B -> A round-trip with a stale error from saveA2 while saveA3 is in flight.
    await render(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(3);

    await render(
      <MeetingHighlights meetingId={MEETING_B} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
    );
    await render(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
    );
    expect(container.querySelector('[data-testid="highlight-save-to-notes"]')?.hasAttribute('disabled')).toBe(false);

    // Trigger a fresh saveA3 on Meeting A while saveA2 is still pending.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(4);

    // Stale saveA2 rejects: must neither show an error nor clear saveA3's lock.
    await act(async () => {
      saveA2.reject(new Error('stale A2 error'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="highlight-save-error"]')).toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(4);

    // Resolve saveA3 -> updates Meeting A cleanly.
    await act(async () => {
      saveA3.resolve({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T01:00:05.000Z' });
      await flushMicrotasks();
    });
    expect(onNotesSaved).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="highlight-save-status"]')?.textContent).toBe(
      viMessages.meetings.highlights.savedToNotes,
    );
  });

  it('unlocks Meeting B immediately on meetingId switch while remove is pending on Meeting A and ignores stale remove errors (#10146)', async () => {
    const transcriptA: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('sA', 20, 'Hùng', 'Đoạn A')],
    };
    const transcriptB: Transcript = {
      meetingId: MEETING_B,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('sB', 30, 'Lan', 'Đoạn B')],
    };
    seedMeetingQueries(MEETING_ID, transcriptA, [makeHighlight('hA', 20, 20, true, null)]);
    seedMeetingQueries(MEETING_B, transcriptB, [makeHighlight('hB', 30, 30, true, null)]);

    const removeA = createDeferred<{ removed: boolean }>();
    const removeB = createDeferred<{ removed: boolean }>();
    state.highlightRemoveHandler = (payload) => (payload.meetingId === MEETING_ID ? removeA.promise : removeB.promise);

    const { container, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />,
      'vi',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-remove"]'));
      await flushMicrotasks();
    });
    expect(state.highlightRemoveCalls).toEqual([{ meetingId: MEETING_ID, highlightId: 'hA' }]);

    // Switch to Meeting B -> Remove button is immediately enabled and fires Remove on B.
    await render(<MeetingHighlights meetingId={MEETING_B} isRecorder onJump={() => undefined} />);
    const removeBtnB = container.querySelector('[data-testid="highlight-remove"]');
    expect(removeBtnB?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      clickNode(removeBtnB);
      await flushMicrotasks();
    });
    expect(state.highlightRemoveCalls).toEqual([
      { meetingId: MEETING_ID, highlightId: 'hA' },
      { meetingId: MEETING_B, highlightId: 'hB' },
    ]);

    // Meeting A's remove fails while Meeting B's remove is pending -> no error leak and no premature unlock on B.
    await act(async () => {
      removeA.reject(new Error('stale remove error A'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('stale remove error A');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-remove"]'));
      await flushMicrotasks();
    });
    expect(state.highlightRemoveCalls).toHaveLength(2);

    await act(async () => {
      removeB.resolve({ removed: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="highlight-remove"]')?.hasAttribute('disabled')).toBe(false);
  });

  it('does not invoke onNotesSaved or update state when unmounted while saveToNotes or remove is in flight (#10146)', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('s1', 20, 'Hùng', 'Báo giá khách hàng')],
    };
    seedMeetingQueries(MEETING_ID, transcript, [makeHighlight('h1', 20, 20, true, null)], '', null);

    const saveDeferred = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    const removeDeferred = createDeferred<{ removed: boolean }>();
    state.notesGetHandler = async ({ meetingId }) => ({ meetingId, body: '', updatedAt: null });
    state.notesSaveHandler = () => saveDeferred.promise;
    state.highlightRemoveHandler = () => removeDeferred.promise;

    const onNotesSaved = vi.fn();
    const { container, root, render } = mount(
      <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />,
      'vi',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="highlight-save-to-notes"]'));
      clickNode(container.querySelector('[data-testid="highlight-remove"]'));
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(1);
    expect(state.highlightRemoveCalls).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      saveDeferred.resolve({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T02:00:00.000Z' });
      removeDeferred.reject(new Error('unmounted remove error'));
      await flushMicrotasks();
    });
    expect(onNotesSaved).not.toHaveBeenCalled();
  });

  it('scopes query invalidations on save, NOTES_STALE, and remove strictly to targetMeetingId (#10146)', async () => {
    const transcriptA: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: true,
      stage: 'published',
      segments: [
        makeSegment('s1', 20, 'Hùng', 'Báo giá 1'),
        makeSegment('s2', 40, 'Lan', 'Báo giá 2'),
      ],
    };
    const transcriptB: Transcript = {
      meetingId: MEETING_B,
      isRecorder: true,
      stage: 'published',
      segments: [makeSegment('sB', 20, 'Minh', 'Ghi chú B')],
    };
    seedMeetingQueries(MEETING_B, transcriptB, [makeHighlight('hB', 20, 20, true, null)], 'Ghi chú B', '2026-12-17T20:00:00.000Z');
    seedMeetingQueries(MEETING_ID, transcriptA, [
      makeHighlight('h1', 20, 20, true, null),
      makeHighlight('h2', 40, 40, true, null),
    ], 'Ghi chú A', '2026-12-17T21:00:00.000Z');
    state.client.setQueryData(['meetings', 'notesMinutes', 'status', MEETING_ID], { state: 'none' });
    state.client.setQueryData(['meetings', 'notesMinutes', 'status', MEETING_B], { state: 'none' });

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    try {
      const { container, render } = mount(
        <MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />,
        'vi',
      );
      await render();

      // 1. Successful saveToNotes invalidates only Meeting A's notesGet and notesMinutes.status.
      await act(async () => {
        clickNode(container.querySelectorAll('[data-testid="highlight-save-to-notes"]')[0]);
        await flushMicrotasks();
      });
      const saveKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(saveKeys).toEqual([
        ['meetings', 'results', 'notesGet', MEETING_ID],
        ['meetings', 'notesMinutes', 'status', MEETING_ID],
      ]);
      expect(state.client.getQueryState(['meetings', 'results', 'notesGet', MEETING_B])?.isInvalidated).toBe(false);
      expect(state.client.getQueryState(['meetings', 'notesMinutes', 'status', MEETING_B])?.isInvalidated).toBe(false);

      // 2. NOTES_STALE error invalidates only Meeting A's notesGet.
      invalidateSpy.mockClear();
      state.notesSaveError = { code: 'NOTES_STALE' };
      await act(async () => {
        clickNode(container.querySelectorAll('[data-testid="highlight-save-to-notes"]')[1]);
        await flushMicrotasks();
      });
      const staleKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(staleKeys).toEqual([['meetings', 'results', 'notesGet', MEETING_ID]]);
      expect(state.client.getQueryState(['meetings', 'results', 'notesGet', MEETING_B])?.isInvalidated).toBe(false);

      // 3. Successful remove invalidates only Meeting A's highlight.list.
      invalidateSpy.mockClear();
      await act(async () => {
        clickNode(container.querySelectorAll('[data-testid="highlight-remove"]')[0]);
        await flushMicrotasks();
      });
      const removeKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(removeKeys).toEqual([['meetings', 'highlight', 'list', MEETING_ID]]);
      expect(state.client.getQueryState(['meetings', 'highlight', 'list', MEETING_B])?.isInvalidated).toBe(false);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('catches throwing clipboard adapters in CopyButton without unhandled rejections and prevents concurrent copy overlap (#10146)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Throwing navigator.clipboard getter transitions cleanly to failed.
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          get clipboard(): Clipboard {
            throw new Error('clipboard getter blocked');
          },
        },
        configurable: true,
        writable: true,
      });

      const { container, render } = mount(<CopyButton text="[00:10] Lan: Chốt giá" testId="unit-copy-hardened" />, 'en');
      await render();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-copy-hardened"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-copy-hardened-status"]')?.textContent).toBe(
        en.meetings.highlights.copyFailed,
      );

      // 2. Throwing clipboard.writeText getter (rejects copyTranscriptQuote before its try block) transitions cleanly to failed.
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            get writeText() {
              throw new Error('writeText getter denied');
            },
          },
        },
        configurable: true,
        writable: true,
      });
      await render(<CopyButton text="[00:20] Hùng: Đổi nội dung" testId="unit-copy-hardened" />);
      expect(container.querySelector('[data-testid="unit-copy-hardened-status"]')?.textContent).toBe('');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-copy-hardened"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-copy-hardened-status"]')?.textContent).toBe(
        en.meetings.highlights.copyFailed,
      );

      // 3. Concurrent clicks while writeText is pending do not overlap, and text change unblocks the new copy.
      const copy1 = createDeferred<void>();
      const copy2 = createDeferred<void>();
      const written: string[] = [];
      let callIndex = 0;
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            writeText: vi.fn((text: string) => {
              written.push(text);
              callIndex += 1;
              return callIndex === 1 ? copy1.promise : copy2.promise;
            }),
          },
        },
        configurable: true,
        writable: true,
      });

      await render(<CopyButton text="[00:30] Lan: Bản 1" testId="unit-copy-hardened" />);
      const btn = container.querySelector('[data-testid="unit-copy-hardened"]');
      await act(async () => {
        clickNode(btn);
        clickNode(btn);
        await flushMicrotasks();
      });
      expect(written).toEqual(['[00:30] Lan: Bản 1']);

      // Changing text while copy1 is pending unblocks copying text 2; stale copy1 resolution is ignored.
      await render(<CopyButton text="[00:40] Hùng: Bản 2" testId="unit-copy-hardened" />);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-copy-hardened"]'));
        await flushMicrotasks();
      });
      expect(written).toEqual(['[00:30] Lan: Bản 1', '[00:40] Hùng: Bản 2']);

      await act(async () => {
        copy1.resolve();
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-copy-hardened-status"]')?.textContent).toBe('');

      // While copy2 is still pending, rapid click is still blocked even after stale copy1 settled.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-copy-hardened"]'));
        await flushMicrotasks();
      });
      expect(written).toEqual(['[00:30] Lan: Bản 1', '[00:40] Hùng: Bản 2']);

      await act(async () => {
        copy2.resolve();
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-copy-hardened-status"]')?.textContent).toBe(
        en.meetings.highlights.copied,
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('MeetingTranscript composable Highlights (N) filter chip (#9701)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mountTranscript(locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                <MeetingTranscript meetingId={MEETING_ID} />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('hides the Highlights chip when there are no highlights, and composes cleanly with L30, speaker, and Vietnamese search when present', async () => {
    const transcript: Transcript = {
      meetingId: MEETING_ID,
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('s1', 10, 'Chị Lan', 'Gói này giá bao nhiêu?'),
        makeSegment('s2', 20, 'Anh Nam', 'Báo giá 2.500.000đ một tháng'),
        makeSegment('s3', 30, 'Chị Lan', 'Báo giá 5.000.000đ gửi vào thứ Sáu'),
        makeSegment('s4', 40, 'Anh Nam', 'Cảm ơn mọi người'),
      ],
    };

    // 0 highlights -> chip is absent.
    seedMeetingQueries(MEETING_ID, transcript, []);
    const { container, render } = mountTranscript('vi');
    await render();
    expect(container.querySelector('[data-testid="transcript-filter-highlights"]')).toBeNull();

    // Seed 2 highlights covering s2 and s3 (zero extra RPC calls).
    seedMeetingQueries(MEETING_ID, transcript, [
      makeHighlight('h1', 20, 20, true, null),
      makeHighlight('h2', 30, 30, false, 'Minh'),
    ]);
    await render();

    const hlChip = container.querySelector('[data-testid="transcript-filter-highlights"]');
    expect(hlChip).not.toBeNull();
    expect(hlChip?.textContent).toBe('Đoạn nổi bật (2)');
    expect(hlChip?.getAttribute('aria-pressed')).toBe('false');
    expect(hlChip?.className).toContain('max-md:min-h-11');
    expect(state.rpcCalls).toEqual([]);

    // Toggle Highlights (2) -> shows s2 and s3 only.
    await act(async () => {
      clickNode(hlChip);
    });
    expect(hlChip?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="transcript-filter-note"]')?.textContent).toContain('2');

    // Compose with speaker chip (Chị Lan) + L30 figure + Vietnamese diacritic-insensitive keyword search ("bao gia").
    const speakerChips = container.querySelectorAll('[data-testid="transcript-speaker-filter"]');
    const lanChip = speakerChips.find((el) => el.textContent.includes('Chị Lan'));
    const figureChip = container.querySelector('[data-testid="transcript-filter-figure"]');
    const searchInput = container.querySelector('[data-testid="transcript-search-input"]')!;
    await act(async () => {
      clickNode(lanChip);
      clickNode(figureChip);
      setInputValue(searchInput, 'bao gia');
    });

    const narrowed = container.querySelectorAll('[data-testid="transcript-line"]');
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]?.textContent).toContain('5.000.000đ');

    // Narrow to 0 matches, then click Reset filters -> resets highlights chip alongside other filters.
    await act(async () => {
      setInputValue(searchInput, 'khongtontai');
    });
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(0);
    const resetBtn = container.querySelector('[data-testid="transcript-filters-reset"]');
    expect(resetBtn).not.toBeNull();

    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelector('[data-testid="transcript-filter-highlights"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(4);
    expect(state.rpcCalls).toEqual([]);
  });

  it('maintains bilingual en/vi copy parity with zero em dashes', () => {
    const viStrings = [
      viMessages.meetings.highlights.copyFailed,
      viMessages.meetings.highlights.copyAll,
      viMessages.meetings.highlights.copiedAll,
      viMessages.meetings.highlights.copiedAllStatus,
      viMessages.meetings.highlights.saveToNotes,
      viMessages.meetings.highlights.saveToNotesAria,
      viMessages.meetings.highlights.savedToNotes,
      viMessages.meetings.highlights.alreadyInNotes,
      viMessages.meetings.highlights.saveToNotesTooLong,
      viMessages.meetings.highlights.saveToNotesStale,
      viMessages.meetings.highlights.scope.label,
      viMessages.meetings.highlights.scope.all,
      viMessages.meetings.highlights.scope.mine,
      viMessages.meetings.highlights.scope.emptyMine,
      viMessages.meetings.highlights.scope.showAll,
      viMessages.meetings.transcript.filters.highlights,
      viMessages.meetings.transcript.filters.highlightsShowing,
    ];
    const enStrings = [
      en.meetings.highlights.copyFailed,
      en.meetings.highlights.copyAll,
      en.meetings.highlights.copiedAll,
      en.meetings.highlights.copiedAllStatus,
      en.meetings.highlights.saveToNotes,
      en.meetings.highlights.saveToNotesAria,
      en.meetings.highlights.savedToNotes,
      en.meetings.highlights.alreadyInNotes,
      en.meetings.highlights.saveToNotesTooLong,
      en.meetings.highlights.saveToNotesStale,
      en.meetings.highlights.scope.label,
      en.meetings.highlights.scope.all,
      en.meetings.highlights.scope.mine,
      en.meetings.highlights.scope.emptyMine,
      en.meetings.highlights.scope.showAll,
      en.meetings.transcript.filters.highlights,
      en.meetings.transcript.filters.highlightsShowing,
    ];
    expect(viStrings).toHaveLength(enStrings.length);
    for (const s of [...viStrings, ...enStrings]) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toContain('\u2014');
    }
  });
});
