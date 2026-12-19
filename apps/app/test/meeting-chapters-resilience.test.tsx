// SPDX-License-Identifier: AGPL-3.0-only
// Interactive DOM regression tests for MeetingChapters (#10072): VyChapters post-copy re-run deadlock fix,
// ChapterEditor mid-save lock, error reset, DRAFT_STALE refresh, stable row identity and 44px touch target,
// ConfirmRead double-click guard, and meetingId-scoped query invalidations.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Chapters, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000010072';
const MEETING_2 = '00000000-0000-4000-8000-000000010073';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ChaptersRunResult {
  state: 'ready' | 'failed';
  runId: string;
  errorCode: string | null;
}

const chapter = (id: string, position: number, title: string, startSeconds: number, tainted = false): Chapter => ({
  id,
  position,
  title,
  startSeconds,
  tainted,
});

const segment = (id: string, startSeconds: number, text: string) => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel: 'Lan',
  text,
  stage: 'published' as const,
  corrected: false,
  source: 'ludy' as const,
});

const TRANSCRIPT_1: Transcript = {
  meetingId: MEETING_1,
  isRecorder: true,
  stage: 'published',
  segments: [
    segment('s1', 0, 'Chao moi nguoi'),
    segment('s2', 10.4, 'Ban ve bao gia'),
    segment('s3', 65.2, 'Chot ke hoach giao hang'),
  ],
};

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  chaptersByMeeting: new Map<string, Chapters>(),
  chaptersStatusByMeeting: new Map<string, { meetingId: string; enabled: boolean; reason: string | null }>(),
  chaptersGetFetches: [] as string[],
  redactCandidatesFetches: [] as string[],
  saveCalls: [] as Array<Record<string, unknown>>,
  saveGate: null as Deferred<void> | null,
  saveNextError: null as unknown,
  runCalls: [] as Array<Record<string, unknown>>,
  runGate: null as Deferred<ChaptersRunResult> | null,
  runQueue: [] as Array<ChaptersRunResult | Error>,
  copyCalls: [] as Array<Record<string, unknown>>,
  copyGate: null as Deferred<void> | null,
  reviewCalls: [] as Array<Record<string, unknown>>,
  reviewGate: null as Deferred<void> | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : '';
                if (route === 'meetings.results.chaptersGet') {
                  state.chaptersGetFetches.push(meetingId);
                  return (
                    state.chaptersByMeeting.get(meetingId) ?? {
                      meetingId,
                      draft: [],
                      published: [],
                      draftVersion: '',
                    }
                  );
                }
                if (route === 'meetings.results.chaptersStatus') {
                  return (
                    state.chaptersStatusByMeeting.get(meetingId) ?? {
                      meetingId,
                      enabled: true,
                      reason: null,
                    }
                  );
                }
                if (route === 'meetings.transcript.get') {
                  return TRANSCRIPT_1;
                }
                if (route === 'meetings.transcript.redactCandidates') {
                  state.redactCandidatesFetches.push(meetingId);
                  return { meetingId, items: [] };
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
            if (route === 'meetings.results.chaptersSave') {
              state.saveCalls.push(input);
              if (state.saveGate) await state.saveGate.promise;
              if (state.saveNextError !== null) {
                const err = state.saveNextError;
                state.saveNextError = null;
                throw err;
              }
              return { meetingId: input.meetingId, chapters: Array.isArray(input.chapters) ? input.chapters.length : 0 };
            }
            if (route === 'meetings.results.chaptersRun') {
              state.runCalls.push(input);
              if (state.runGate) return state.runGate.promise;
              const next = state.runQueue.shift();
              if (next instanceof Error) throw next;
              return next ?? { state: 'ready', runId: `run-${state.runCalls.length}`, errorCode: null };
            }
            if (route === 'meetings.results.chaptersCopy') {
              state.copyCalls.push(input);
              if (state.copyGate) await state.copyGate.promise;
              return {};
            }
            if (route === 'meetings.results.review') {
              state.reviewCalls.push(input);
              if (state.reviewGate) await state.reviewGate.promise;
              return {};
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    client: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    takeOrgLeftNotice: () => null,
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds input/change handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingChapters } = await import('../src/components/meeting-chapters.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function findButtonByText(container: FakeDomNode, text: string): FakeDomNode | undefined {
  return container.querySelectorAll('button').find((b) => b.textContent.trim() === text);
}

function firstRowInput(container: FakeDomNode): FakeDomNode | null {
  return container.querySelector('[data-testid="chapter-row"]')?.querySelector('input') ?? null;
}

function firstRowSelect(container: FakeDomNode): FakeDomNode | null {
  return container.querySelector('[data-testid="chapter-row"]')?.querySelector('select') ?? null;
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function seedMeetingCache(meetingId: string, chapters: Chapters, vyEnabled = true): void {
  state.chaptersByMeeting.set(meetingId, chapters);
  state.chaptersStatusByMeeting.set(meetingId, { meetingId, enabled: vyEnabled, reason: vyEnabled ? null : 'off' });
  state.queryClient.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId }], chapters);
  state.queryClient.setQueryData(['meetings', 'results', 'chaptersStatus', { meetingId }], {
    meetingId,
    enabled: vyEnabled,
    reason: vyEnabled ? null : 'off',
  });
  state.queryClient.setQueryData(['meetings', 'transcript', 'get', { meetingId }], TRANSCRIPT_1);
  state.queryClient.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId }], {
    meetingId,
    items: [],
  });
}

describe('MeetingChapters interactive resilience (#10072)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.chaptersByMeeting.clear();
    state.chaptersStatusByMeeting.clear();
    state.chaptersGetFetches = [];
    state.redactCandidatesFetches = [];
    state.saveCalls = [];
    state.saveGate = null;
    state.saveNextError = null;
    state.runCalls = [];
    state.runGate = null;
    state.runQueue = [];
    state.copyCalls = [];
    state.copyGate = null;
    state.reviewCalls = [];
    state.reviewGate = null;
    setActiveLocale('en');
  });

  afterEach(async () => {
    state.saveGate?.resolve();
    state.runGate?.resolve({ state: 'ready', runId: 'cleanup', errorCode: null });
    state.copyGate?.resolve();
    state.reviewGate?.resolve();
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountNode(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('allows VyChapters to run, copy, and run a second time without deadlocking, and disables refetchOnWindowFocus on chaptersStatus', async () => {
    seedMeetingCache(MEETING_1, { meetingId: MEETING_1, draft: [], published: [], draftVersion: '' }, true);
    state.runQueue = [
      { state: 'ready', runId: 'run-1', errorCode: null },
      new Error('transient ask error'),
      { state: 'ready', runId: 'run-2', errorCode: null },
    ];

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="vy-chapters"]') !== null, 'VyChapters rendered');

    const statusQuery = state.queryClient
      .getQueryCache()
      .find({ queryKey: ['meetings', 'results', 'chaptersStatus', { meetingId: MEETING_1 }] });
    expect(statusQuery).toBeDefined();
    expect(statusQuery!.observers.length).toBeGreaterThan(0);
    expect(statusQuery!.observers.every((obs) => obs.options.refetchOnWindowFocus === false)).toBe(true);

    // Run 1 -> ready -> Copy
    const startBtn1 = findButtonByText(container, en.meetings.chapters.vy.start);
    expect(startBtn1).toBeDefined();
    await act(async () => {
      clickNode(startBtn1!);
    });
    await waitUntil(() => container.querySelector('[data-testid="vy-chapters-ready"]') !== null, 'run 1 ready');

    const copyBtn1 = findButtonByText(container, en.meetings.chapters.vy.copy);
    expect(copyBtn1).toBeDefined();
    await act(async () => {
      clickNode(copyBtn1!);
    });
    await waitUntil(() => container.textContent.includes(en.meetings.chapters.vy.copied), 'run 1 copied');
    expect(state.copyCalls).toEqual([{ meetingId: MEETING_1, runId: 'run-1' }]);

    // Run 2 fails with error, then Run 3 succeeds and renders Copy cleanly without deadlocking
    const startBtn2 = findButtonByText(container, en.meetings.chapters.vy.start);
    expect(startBtn2).toBeDefined();
    await act(async () => {
      clickNode(startBtn2!);
    });
    await waitUntil(() => container.textContent.includes('transient ask error'), 'run 2 error shown');
    expect(container.textContent).not.toContain(en.meetings.chapters.vy.copied);

    const startBtn3 = findButtonByText(container, en.meetings.chapters.vy.start);
    expect(startBtn3).toBeDefined();
    await act(async () => {
      clickNode(startBtn3!);
    });
    await waitUntil(() => container.querySelector('[data-testid="vy-chapters-ready"]') !== null, 'run 3 ready without deadlock');
    expect(container.textContent).not.toContain('transient ask error');
    expect(container.textContent).not.toContain(en.meetings.chapters.vy.copied);

    const copyBtn2 = findButtonByText(container, en.meetings.chapters.vy.copy);
    expect(copyBtn2).toBeDefined();
    await act(async () => {
      clickNode(copyBtn2!);
    });
    await waitUntil(() => state.copyCalls.length === 2, 'second copy sent');
    expect(state.copyCalls[1]).toEqual({ meetingId: MEETING_1, runId: 'run-2' });
  });

  it('guards VyChapters Start and Copy against rapid double-clicks and scopes invalidations to the active meetingId', async () => {
    seedMeetingCache(MEETING_1, { meetingId: MEETING_1, draft: [], published: [], draftVersion: '' }, true);
    seedMeetingCache(MEETING_2, { meetingId: MEETING_2, draft: [], published: [], draftVersion: '' }, true);

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="vy-chapters"]') !== null, 'VyChapters rendered');

    // Double-click Start in the same frame before React re-renders
    state.runGate = deferred<ChaptersRunResult>();
    const startBtn = findButtonByText(container, en.meetings.chapters.vy.start)!;
    await act(async () => {
      clickNode(startBtn);
      clickNode(startBtn);
    });
    await waitUntil(() => state.runCalls.length === 1, 'ask started once');
    expect(state.runCalls).toHaveLength(1);

    await act(async () => {
      state.runGate!.resolve({ state: 'ready', runId: 'run-double', errorCode: null });
    });
    state.runGate = null;
    await waitUntil(() => container.querySelector('[data-testid="vy-chapters-ready"]') !== null, 'run ready');

    // Double-click Copy in the same frame before React re-renders
    state.copyGate = deferred<void>();
    const copyBtn = findButtonByText(container, en.meetings.chapters.vy.copy)!;
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
    });
    await waitUntil(() => state.copyCalls.length === 1, 'copy started once');
    expect(state.copyCalls).toHaveLength(1);
    expect(copyBtn.disabled).toBe(true);

    state.chaptersGetFetches = [];
    await act(async () => {
      state.copyGate!.resolve();
    });
    state.copyGate = null;
    await waitUntil(() => container.textContent.includes(en.meetings.chapters.vy.copied), 'copy succeeded');

    // Only MEETING_1 was invalidated; MEETING_2 remains valid and unfetched
    expect(state.chaptersGetFetches).toContain(MEETING_1);
    expect(state.chaptersGetFetches).not.toContain(MEETING_2);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated,
    ).toBe(true);
    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
  });

  it('locks ChapterEditor inputs and buttons during save, blocks double-submit, and scopes invalidations to meetingId', async () => {
    seedMeetingCache(
      MEETING_1,
      { meetingId: MEETING_1, draft: [chapter('d1', 1, 'Opening', 0)], published: [], draftVersion: '1:2026-12-19T00:00:00.000Z' },
      false,
    );
    seedMeetingCache(
      MEETING_2,
      { meetingId: MEETING_2, draft: [chapter('d2', 1, 'Other meeting', 0)], published: [], draftVersion: '1:2026-12-19T00:00:00.000Z' },
      false,
    );

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="chapter-editor"]') !== null, 'editor rendered');

    const titleInput = firstRowInput(container)!;
    await act(async () => {
      typeInput(titleInput, 'Opening updated');
    });

    state.saveGate = deferred<void>();
    const saveBtn = findButtonByText(container, en.meetings.chapters.save)!;
    const addBtn = findButtonByText(container, en.meetings.chapters.add)!;
    const removeBtn = container.querySelector(`[aria-label="${en.meetings.chapters.remove}"]`)!;
    const selectEl = firstRowSelect(container)!;

    await act(async () => {
      clickNode(saveBtn);
      clickNode(saveBtn);
      // Same-frame edit while savingRef is locked must be ignored
      typeInput(titleInput, 'Mid-save lost edit');
    });
    await waitUntil(() => state.saveCalls.length === 1, 'save called once');
    expect(state.saveCalls).toHaveLength(1);
    expect(state.saveCalls[0]).toEqual({
      meetingId: MEETING_1,
      chapters: [{ title: 'Opening updated', startSeconds: 0 }],
      basedOn: '1:2026-12-19T00:00:00.000Z',
    });

    // Controlled input rejected the mid-save edit and every control is disabled while save is pending
    expect(titleInput.value).toBe('Opening updated');
    expect(titleInput.disabled).toBe(true);
    expect(selectEl.disabled).toBe(true);
    expect(removeBtn.disabled).toBe(true);
    expect(addBtn.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);

    state.chaptersGetFetches = [];
    await act(async () => {
      state.saveGate!.resolve();
    });
    state.saveGate = null;
    await waitUntil(() => container.textContent.includes(en.meetings.chapters.saved), 'saved notice rendered');

    expect(state.chaptersGetFetches).toContain(MEETING_1);
    expect(state.chaptersGetFetches).not.toContain(MEETING_2);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated,
    ).toBe(true);
    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
  });

  it('clears prior save errors on edit and refreshes chaptersGet for meetingId on DRAFT_STALE', async () => {
    seedMeetingCache(
      MEETING_1,
      { meetingId: MEETING_1, draft: [chapter('d1', 1, 'Intro', 0)], published: [], draftVersion: 'v1' },
      false,
    );
    seedMeetingCache(
      MEETING_2,
      { meetingId: MEETING_2, draft: [chapter('d2', 1, 'Other', 0)], published: [], draftVersion: 'v1-other' },
      false,
    );

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="chapter-editor"]') !== null, 'editor rendered');

    // First save fails with CHAPTER_DUPLICATE_SECOND; editing clears the stale error banner
    state.saveNextError = { code: 'CHAPTER_DUPLICATE_SECOND' };
    const titleInput = firstRowInput(container)!;
    await act(async () => {
      typeInput(titleInput, 'Intro edited');
    });
    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.chapters.save)!);
    });
    await waitUntil(
      () => container.textContent.includes(en.meetings.chapters.errors.CHAPTER_DUPLICATE_SECOND),
      'duplicate second error displayed',
    );

    await act(async () => {
      typeInput(titleInput, 'Intro edited again');
    });
    expect(container.textContent).not.toContain(en.meetings.chapters.errors.CHAPTER_DUPLICATE_SECOND);

    // Next save fails with DRAFT_STALE -> chaptersGet invalidates for MEETING_1 only and refreshes draftVersion to v2
    state.chaptersByMeeting.set(MEETING_1, {
      meetingId: MEETING_1,
      draft: [chapter('d1-new', 1, 'Intro from server', 0)],
      published: [],
      draftVersion: 'v2',
    });
    state.saveNextError = { code: 'DRAFT_STALE' };
    state.chaptersGetFetches = [];

    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.chapters.save)!);
    });
    await waitUntil(() => state.chaptersGetFetches.includes(MEETING_1), 'DRAFT_STALE refreshed MEETING_1 chaptersGet');
    expect(state.chaptersGetFetches).not.toContain(MEETING_2);
    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);

    // Wait for editor to sync refreshed row from server, edit it, and save with the refreshed draftVersion (v2)
    await waitUntil(
      () => firstRowInput(container)?.value === 'Intro from server',
      'editor synced refreshed server row',
    );
    const refreshedInput = firstRowInput(container)!;
    await act(async () => {
      typeInput(refreshedInput, 'Intro final');
    });
    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.chapters.save)!);
    });
    await waitUntil(() => state.saveCalls.length === 3, 'third save sent with fresh draftVersion');
    expect(state.saveCalls[2]).toEqual({
      meetingId: MEETING_1,
      chapters: [{ title: 'Intro final', startSeconds: 0 }],
      basedOn: 'v2',
    });
  });

  it('preserves stable row DOM identity when removing earlier rows and enforces 44px mobile touch targets on Remove buttons', async () => {
    seedMeetingCache(
      MEETING_1,
      {
        meetingId: MEETING_1,
        draft: [chapter('c-first', 1, 'First', 0), chapter('c-second', 2, 'Second', 10)],
        published: [],
        draftVersion: 'v1',
      },
      false,
    );

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelectorAll('[data-testid="chapter-row"]').length === 2, 'two rows rendered');

    // Add two new local rows so we verify stability for both server and newly added rows
    const addBtn = findButtonByText(container, en.meetings.chapters.add)!;
    await act(async () => {
      clickNode(addBtn);
    });
    await act(async () => {
      clickNode(addBtn);
    });
    const rowsBefore = container.querySelectorAll('[data-testid="chapter-row"]');
    expect(rowsBefore).toHaveLength(4);

    // Verify 44px mobile touch target classes on every Remove button
    for (const row of rowsBefore) {
      const removeBtn = row.querySelector(`[aria-label="${en.meetings.chapters.remove}"]`)!;
      expect(removeBtn.className).toContain('max-md:min-h-11');
      expect(removeBtn.className).toContain('max-md:min-w-11');
    }

    const secondServerInput = rowsBefore[1]!.querySelector('input')!;
    const secondLocalInput = rowsBefore[3]!.querySelector('input')!;
    const secondLocalSelect = rowsBefore[3]!.querySelector('select')!;
    await act(async () => {
      typeInput(secondLocalInput, 'Fourth local');
      setSelectValue(secondLocalSelect, '65');
    });

    // Remove the first server row and first local row -> remaining inputs keep exact DOM node identity
    const removeFirstServer = rowsBefore[0]!.querySelector(`[aria-label="${en.meetings.chapters.remove}"]`)!;
    await act(async () => {
      clickNode(removeFirstServer);
    });
    const rowsAfterFirstRemoval = container.querySelectorAll('[data-testid="chapter-row"]');
    expect(rowsAfterFirstRemoval).toHaveLength(3);
    expect(rowsAfterFirstRemoval[0]!.querySelector('input')).toBe(secondServerInput);
    expect(rowsAfterFirstRemoval[2]!.querySelector('input')).toBe(secondLocalInput);

    const removeFirstLocal = rowsAfterFirstRemoval[1]!.querySelector(`[aria-label="${en.meetings.chapters.remove}"]`)!;
    await act(async () => {
      clickNode(removeFirstLocal);
    });
    const rowsAfterSecondRemoval = container.querySelectorAll('[data-testid="chapter-row"]');
    expect(rowsAfterSecondRemoval).toHaveLength(2);
    expect(rowsAfterSecondRemoval[0]!.querySelector('input')).toBe(secondServerInput);
    expect(rowsAfterSecondRemoval[1]!.querySelector('input')).toBe(secondLocalInput);
    expect(rowsAfterSecondRemoval[1]!.querySelector('input')!.value).toBe('Fourth local');
  });

  it('guards ConfirmRead against rapid double-click and scopes chaptersGet invalidation to meetingId', async () => {
    seedMeetingCache(
      MEETING_1,
      {
        meetingId: MEETING_1,
        draft: [chapter('vy-1', 1, 'Vy chapter', 0, true)],
        published: [],
        draftVersion: 'v1',
      },
      false,
    );
    seedMeetingCache(
      MEETING_2,
      {
        meetingId: MEETING_2,
        draft: [chapter('vy-2', 1, 'Other Vy chapter', 0, true)],
        published: [],
        draftVersion: 'v1',
      },
      false,
    );

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="chapters-unread"]') !== null, 'ConfirmRead rendered');
    expect(container.querySelector('[data-testid="vy-chapters"]')).toBeNull();

    state.reviewGate = deferred<void>();
    const confirmBtn = findButtonByText(container, en.meetings.chapters.confirm)!;
    await act(async () => {
      clickNode(confirmBtn);
      clickNode(confirmBtn);
    });
    await waitUntil(() => state.reviewCalls.length === 1, 'review called once');
    expect(state.reviewCalls).toEqual([{ meetingId: MEETING_1, confirmed: true, ids: ['vy-1'] }]);
    expect(confirmBtn.disabled).toBe(true);

    state.chaptersGetFetches = [];
    await act(async () => {
      state.reviewGate!.resolve();
    });
    state.reviewGate = null;
    await waitUntil(() => state.chaptersGetFetches.includes(MEETING_1), 'MEETING_1 chaptersGet invalidated');
    expect(state.chaptersGetFetches).not.toContain(MEETING_2);
    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
  });

  it('handles unmounting mid-save cleanly while still invalidating only the target meeting cache', async () => {
    seedMeetingCache(
      MEETING_1,
      { meetingId: MEETING_1, draft: [chapter('d1', 1, 'Opening', 0)], published: [], draftVersion: 'v1' },
      false,
    );
    seedMeetingCache(
      MEETING_2,
      { meetingId: MEETING_2, draft: [chapter('d2', 1, 'Other', 0)], published: [], draftVersion: 'v1' },
      false,
    );

    const container = await mountNode(<MeetingChapters meetingId={MEETING_1} isRecorder={true} onJump={() => undefined} />);
    await waitUntil(() => container.querySelector('[data-testid="chapter-editor"]') !== null, 'editor rendered');

    await act(async () => {
      typeInput(firstRowInput(container)!, 'Edited before unmount');
    });

    state.saveGate = deferred<void>();
    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.chapters.save)!);
    });
    await waitUntil(() => state.saveCalls.length === 1, 'save in flight');

    // Unmount before save settles
    await domHarness.teardownScopedDom();

    state.saveGate!.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    state.saveGate = null;

    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_1 }])?.isInvalidated,
    ).toBe(true);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }])?.isInvalidated,
    ).toBe(true);
    expect(
      state.queryClient.getQueryState(['meetings', 'results', 'chaptersGet', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
    expect(
      state.queryClient.getQueryState(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_2 }])?.isInvalidated,
    ).toBe(false);
  });
});
