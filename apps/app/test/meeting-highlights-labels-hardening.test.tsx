// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MeetingHighlights and MeetingLabels hardening (#11588):
// cross-org fencing via readLiveOrgSlug + cache epoch, state reset on org switch,
// nested getter-safe oRPC error extraction (NOTES_STALE and label refusals),
// MeetingLabels draft-edit vs remove/preset sequence isolation, Unicode/numeric hygiene,
// and 44x44px mobile touch targets.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Highlights, MeetingLabels as LabelsData, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { getCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const MEETING_ID = '00000000-0000-4000-8000-000000011588';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-alpha' as string | null,
  notesGetCalls: [] as Array<{ meetingId: string }>,
  notesSaveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null }>,
  highlightRemoveCalls: [] as Array<{ meetingId: string; highlightId: string }>,
  labelAddCalls: [] as Array<{ meetingId: string; label: string }>,
  labelRemoveCalls: [] as Array<{ meetingId: string; labelId: string }>,
  notesGetHandler: null as null | ((input: { meetingId: string }) => Promise<{ meetingId: string; body: string; updatedAt: string | null }>),
  notesSaveHandler: null as null | ((input: { meetingId: string; body: string; basedOn?: string | null }) => Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>),
  highlightRemoveHandler: null as null | ((input: { meetingId: string; highlightId: string }) => Promise<unknown>),
  labelAddHandler: null as null | ((input: { meetingId: string; label: string }) => Promise<unknown>),
  labelRemoveHandler: null as null | ((input: { meetingId: string; labelId: string }) => Promise<unknown>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const keyFor = (path: string[], opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = keyFor(path, opts);
            return {
              queryKey: key,
              queryFn: async () => {
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => keyFor(path, opts);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesGet') {
              const payload = { meetingId: String(input.meetingId ?? MEETING_ID) };
              state.notesGetCalls.push(payload);
              if (state.notesGetHandler) return state.notesGetHandler(payload);
              return { meetingId: payload.meetingId, body: '', updatedAt: '2026-12-22T01:00:00.000Z' };
            }
            if (route === 'meetings.results.notesSave') {
              const payload = input as { meetingId: string; body: string; basedOn?: string | null };
              state.notesSaveCalls.push(payload);
              if (state.notesSaveHandler) return state.notesSaveHandler(payload);
              return { meetingId: payload.meetingId, saved: true, updatedAt: '2026-12-22T02:00:00.000Z' };
            }
            if (route === 'meetings.highlight.remove') {
              const payload = input as { meetingId: string; highlightId: string };
              state.highlightRemoveCalls.push(payload);
              if (state.highlightRemoveHandler) return state.highlightRemoveHandler(payload);
              return { removed: true };
            }
            if (route === 'meetings.label.add') {
              const payload = input as { meetingId: string; label: string };
              state.labelAddCalls.push(payload);
              if (state.labelAddHandler) return state.labelAddHandler(payload);
              return { meetingId: payload.meetingId, labelId: 'lbl-new', label: payload.label, created: true };
            }
            if (route === 'meetings.label.remove') {
              const payload = input as { meetingId: string; labelId: string };
              state.labelRemoveCalls.push(payload);
              if (state.labelRemoveHandler) return state.labelRemoveHandler(payload);
              return { meetingId: payload.meetingId, labelId: payload.labelId };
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
    getCurrentOrg: () => state.currentOrg,
    errorMessage: (err: unknown) => {
      if (err === null || err === undefined) return 'Fallback error';
      if (err instanceof Error) return err.message;
      return String(err);
    },
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CopyButton, MeetingHighlights, isNotesStaleError } = await import('../src/components/meeting-highlights.tsx');
const { MeetingLabels, refreshLabels, refusalOf, sanitizeLabelDisplay } = await import('../src/components/meeting-labels.tsx');

const makeSegment = (
  id: string,
  startSeconds: number,
  speakerLabel: string,
  text: string,
): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel,
  text,
  stage: 'published',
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

const makeLabels = (labels: string[], meetingId = MEETING_ID): LabelsData => ({
  meetingId,
  labels: labels.map((label, i) => ({ id: `0190b1c2-0000-7000-8000-00000000010${i}`, label })),
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected form node');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean; keyCode?: number } = {},
): void {
  if (!node) throw new Error('Expected node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: extra.keyCode ?? (key === 'Escape' ? 27 : 0),
    bubbles: true,
    cancelable: true,
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function seedHighlights(
  meetingId: string,
  highlights: Highlights['highlights'],
  segments: Transcript['segments'],
  notesBody = 'Existing notes',
  notesUpdatedAt: string | null = '2026-12-22T01:00:00.000Z',
): void {
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId }], { meetingId, highlights });
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId }], {
    meetingId,
    isRecorder: true,
    stage: 'published',
    segments,
  });
  state.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId }], {
    meetingId,
    body: notesBody,
    updatedAt: notesUpdatedAt,
  });
  state.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId }], { state: 'none' });
}

function resetState(): void {
  state.client.clear();
  state.currentOrg = 'org-alpha';
  state.notesGetCalls.length = 0;
  state.notesSaveCalls.length = 0;
  state.highlightRemoveCalls.length = 0;
  state.labelAddCalls.length = 0;
  state.labelRemoveCalls.length = 0;
  state.notesGetHandler = null;
  state.notesSaveHandler = null;
  state.highlightRemoveHandler = null;
  state.labelAddHandler = null;
  state.labelRemoveHandler = null;
}

describe('nested getter-safe oRPC error extraction (#11588)', () => {
  it('detects NOTES_STALE across direct, data, cause, error, and response wrappers without throwing on hostile getters or cycles', () => {
    expect(isNotesStaleError({ code: 'NOTES_STALE' })).toBe(true);
    expect(isNotesStaleError({ data: { code: 'NOTES_STALE' } })).toBe(true);
    expect(isNotesStaleError({ cause: { code: 'NOTES_STALE' } })).toBe(true);
    expect(isNotesStaleError({ error: { data: { code: 'NOTES_STALE' } } })).toBe(true);
    expect(isNotesStaleError({ cause: { response: { data: { code: 'NOTES_STALE' } } } })).toBe(true);
    expect(isNotesStaleError(new Error('NOTES_STALE'))).toBe(true);
    expect(isNotesStaleError('NOTES_STALE')).toBe(true);
    expect(isNotesStaleError({ data: { code: 'OTHER_ERROR' } })).toBe(false);
    expect(isNotesStaleError(null)).toBe(false);

    // Hostile getter on code must not block finding data.code.
    const hostileWithNested: Record<string, unknown> = {
      data: { code: 'NOTES_STALE' },
    };
    Object.defineProperty(hostileWithNested, 'code', {
      get() {
        throw new Error('poisoned code getter');
      },
    });
    expect(isNotesStaleError(hostileWithNested)).toBe(true);

    // All hostile getters return false cleanly without throwing.
    const allHostile: Record<string, unknown> = {};
    for (const key of ['code', 'message', 'data', 'cause', 'error', 'response']) {
      Object.defineProperty(allHostile, key, {
        get() {
          throw new Error(`poisoned ${key}`);
        },
      });
    }
    expect(isNotesStaleError(allHostile)).toBe(false);

    // Cyclic error graph terminates safely.
    const cyclic: Record<string, unknown> = { code: 'OTHER' };
    cyclic.cause = cyclic;
    cyclic.data = cyclic;
    expect(isNotesStaleError(cyclic)).toBe(false);

    // Depth cap stops runaway nesting cleanly.
    let deep: Record<string, unknown> = { code: 'NOTES_STALE' };
    for (let i = 0; i < 12; i += 1) {
      deep = { cause: deep };
    }
    expect(isNotesStaleError(deep)).toBe(false);
  });

  it('extracts label refusal codes across nested oRPC wrappers, prefers outermost code, and survives hostile getters and cycles', () => {
    expect(refusalOf({ code: 'MEETING_LABEL_INVALID' })).toBe('MEETING_LABEL_INVALID');
    expect(refusalOf({ data: { code: 'MEETING_LABEL_LIMIT' } })).toBe('MEETING_LABEL_LIMIT');
    expect(refusalOf({ cause: { code: 'MEETING_LABEL_NOT_FOUND' } })).toBe('MEETING_LABEL_NOT_FOUND');
    expect(refusalOf({ error: { data: { code: 'MEETING_LABEL_LIMIT' } } })).toBe('MEETING_LABEL_LIMIT');
    expect(refusalOf({ cause: { response: { data: { code: 'MEETING_LABEL_INVALID' } } } })).toBe('MEETING_LABEL_INVALID');
    expect(refusalOf({ code: 'MEETING_LABEL_LIMIT', cause: { code: 'MEETING_LABEL_INVALID' } })).toBe('MEETING_LABEL_LIMIT');
    expect(refusalOf({ message: 'MEETING_LABEL_INVALID', data: { code: 'MEETING_LABEL_NOT_FOUND' } })).toBe('MEETING_LABEL_NOT_FOUND');
    expect(refusalOf(new Error('MEETING_LABEL_LIMIT'))).toBe('MEETING_LABEL_LIMIT');
    expect(refusalOf({ data: { code: 'UNKNOWN' } })).toBeNull();
    expect(refusalOf(null)).toBeNull();

    const hostileWithCause: Record<string, unknown> = {
      cause: { data: { code: 'MEETING_LABEL_LIMIT' } },
    };
    Object.defineProperty(hostileWithCause, 'code', {
      get() {
        throw new Error('poisoned code');
      },
    });
    expect(refusalOf(hostileWithCause)).toBe('MEETING_LABEL_LIMIT');

    const cyclic: Record<string, unknown> = { code: 'UNRELATED' };
    cyclic.cause = cyclic;
    cyclic.error = cyclic;
    expect(refusalOf(cyclic)).toBeNull();
  });

  it('sanitizes BiDi, control, lone surrogate, and invisible chars in sanitizeLabelDisplay while keeping valid text and emoji ZWJ', () => {
    expect(sanitizeLabelDisplay('\u202EKhách\u200B \u0007VIP\u008F\uFEFF')).toBe('Khách VIP');
    expect(sanitizeLabelDisplay('Line1\nLine2\tLine3')).toBe('Line1 Line2 Line3');
    expect(sanitizeLabelDisplay('\u202E\u200B\u0007\u3164\uFE0F')).toBe('');
    expect(sanitizeLabelDisplay('A\uD800B')).toBe('AB');
    expect(sanitizeLabelDisplay('Team 👨‍👩‍👧‍👦')).toBe('Team 👨‍👩‍👧‍👦');
  });
});

describe('MeetingHighlights & MeetingLabels DOM hardening (#11588)', () => {
  const dom = createScopedDomHarness(resetState);
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    resetState();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mount(locale: 'en' | 'vi' = 'en') {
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
            <StrictMode>
              <QueryClientProvider client={state.client}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                  {node}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
          await flush();
        });
      },
    };
  }

  it('resets MeetingHighlights scope, errors, saveFeedback, and CopyButton status on org switch and blocks stale cache writes/invalidations', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: vi.fn(async () => undefined) } },
      configurable: true,
      writable: true,
    });

    const segs = [makeSegment('s1', 20, 'Lan', 'Chốt hợp đồng')];
    const hls = [
      makeHighlight('h1', 20, 20, true, null),
      makeHighlight('h2', 20, 20, false, 'Minh'),
    ];
    seedHighlights(MEETING_ID, hls, segs, 'Org A notes', '2026-12-22T01:00:00.000Z');

    const notesSaveDeferred = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    const removeDeferred = createDeferred<{ removed: boolean }>();
    state.notesGetHandler = async ({ meetingId }) => ({ meetingId, body: 'Org A notes', updatedAt: '2026-12-22T01:00:00.000Z' });
    state.notesSaveHandler = () => notesSaveDeferred.promise;
    state.highlightRemoveHandler = () => removeDeferred.promise;

    const onNotesSaved = vi.fn();
    const m = mount('en');
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />);

    // Switch scope to Mine and trigger CopyButton so status is "copied".
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlights-scope-mine"]'));
      clickNode(m.container.querySelector('[data-testid="highlights-copy-all"]'));
      await flush();
    });
    expect(m.container.querySelector('[data-testid="highlights-scope-mine"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.container.querySelector('[data-testid="highlights-copy-all-status"]')?.textContent).toContain('1');

    // Start both saveToNotes and remove in org-alpha (staying in flight).
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlight-save-to-notes"]'));
      clickNode(m.container.querySelector('[data-testid="highlight-remove"]'));
      await flush();
    });
    expect(state.notesSaveCalls).toHaveLength(1);
    expect(state.highlightRemoveCalls).toHaveLength(1);

    // Switch to org-beta with the SAME meetingId and fresh org-beta cache.
    state.currentOrg = 'org-beta';
    await act(async () => {
      seedHighlights(MEETING_ID, hls, segs, 'Org B untouched notes', '2026-12-22T09:00:00.000Z');
      await flush();
    });
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />);

    // Scope and CopyButton state reset on org switch.
    expect(m.container.querySelector('[data-testid="highlights-scope-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.container.querySelector('[data-testid="highlights-copy-all-status"]')?.textContent).toBe('');
    expect(m.container.querySelector('[data-testid="highlight-save-status"]')?.textContent).toBe('');
    expect(m.container.querySelector('[data-testid="highlight-save-error"]')).toBeNull();

    // Settle org-alpha's in-flight saveToNotes and remove AFTER org switched to org-beta.
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    const setQueryDataSpy = vi.spyOn(state.client, 'setQueryData');
    await act(async () => {
      notesSaveDeferred.resolve({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-22T02:00:00.000Z' });
      removeDeferred.resolve({ removed: true });
      await flush();
    });

    // Zero cache mutations, zero invalidations, zero callbacks, and org-beta notes stay untouched.
    expect(setQueryDataSpy).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(onNotesSaved).not.toHaveBeenCalled();
    expect(state.client.getQueryData(['meetings', 'results', 'notesGet', { meetingId: MEETING_ID }])).toEqual({
      meetingId: MEETING_ID,
      body: 'Org B untouched notes',
      updatedAt: '2026-12-22T09:00:00.000Z',
    });

    // Also verify org-beta -> clear() -> org-beta cache-epoch round-trip blocks stale remove invalidation.
    const roundTripRemove = createDeferred<{ removed: boolean }>();
    state.highlightRemoveHandler = () => roundTripRemove.promise;
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlight-remove"]'));
      await flush();
    });
    await act(async () => {
      state.client.clear();
      seedHighlights(MEETING_ID, hls, segs, 'Org B refreshed notes', '2026-12-22T10:00:00.000Z');
      await flush();
    });
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} onNotesSaved={onNotesSaved} />);
    invalidateSpy.mockClear();
    await act(async () => {
      roundTripRemove.resolve({ removed: true });
      await flush();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('aborts saveToNotes before calling notesSave when org changes mid-notesGet and ignores stale NOTES_STALE invalidation after org switch', async () => {
    const segs = [makeSegment('s1', 20, 'Lan', 'Gửi báo giá')];
    const hls = [makeHighlight('h1', 20, 20, true, null)];
    seedHighlights(MEETING_ID, hls, segs, 'Org A notes', '2026-12-22T01:00:00.000Z');

    const notesGetDeferred = createDeferred<{ meetingId: string; body: string; updatedAt: string | null }>();
    state.notesGetHandler = () => notesGetDeferred.promise;

    const m = mount('en');
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />);

    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flush();
    });
    expect(state.notesGetCalls).toHaveLength(1);
    expect(state.notesSaveCalls).toHaveLength(0);

    // Org switches while notesGet is in flight.
    state.currentOrg = 'org-beta';
    await act(async () => {
      notesGetDeferred.resolve({ meetingId: MEETING_ID, body: 'Org A notes', updatedAt: '2026-12-22T01:00:00.000Z' });
      await flush();
    });
    expect(state.notesSaveCalls).toHaveLength(0);

    // Now test nested oRPC NOTES_STALE error in same org vs after org switch.
    state.currentOrg = 'org-beta';
    await act(async () => {
      seedHighlights(MEETING_ID, hls, segs, 'Org B notes', '2026-12-22T03:00:00.000Z');
      await flush();
    });
    state.notesGetHandler = async ({ meetingId }) => ({ meetingId, body: 'Org B notes', updatedAt: '2026-12-22T03:00:00.000Z' });
    state.notesSaveHandler = async () => {
      throw { cause: { data: { code: 'NOTES_STALE' } } };
    };
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder onJump={() => undefined} />);

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flush();
    });
    expect(m.container.querySelector('[data-testid="highlight-save-error"]')?.textContent).toContain(
      en.meetings.highlights.saveToNotesStale,
    );
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'results', 'notesGet', { meetingId: MEETING_ID }],
    });

    // If NOTES_STALE rejects after an org switch, it must not invalidate the newly active org.
    invalidateSpy.mockClear();
    const staleReject = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
    state.notesSaveHandler = () => staleReject.promise;
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="highlight-save-to-notes"]'));
      await flush();
    });
    state.currentOrg = 'org-gamma';
    await act(async () => {
      staleReject.reject({ data: { code: 'NOTES_STALE' } });
      await flush();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('resets standalone CopyButton status on org change and discards stale in-flight copy resolution', async () => {
    const pendingCopy = createDeferred<void>();
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: vi.fn(() => pendingCopy.promise) } },
      configurable: true,
      writable: true,
    });

    const m = mount('en');
    await m.render(<CopyButton text="[00:20] Lan: Hello" testId="standalone-copy" />);
    await act(async () => {
      clickNode(m.container.querySelector('[data-testid="standalone-copy"]'));
      await flush();
    });

    state.currentOrg = 'org-beta';
    await m.render(<CopyButton text="[00:20] Lan: Hello" testId="standalone-copy" />);
    await act(async () => {
      pendingCopy.resolve();
      await flush();
    });
    expect(m.container.querySelector('[data-testid="standalone-copy-status"]')?.textContent).toBe('');
  });

  it('sanitizes MeetingHighlights display text, guards non-finite/negative timestamps, enforces 44x44px mobile jump button, and returns null on list.error', async () => {
    const segs = [
      makeSegment('s1', 20, '\u202EHùng\u200B\u0007', '\u2066Báo giá\u2069 \u001Bkhách\uFEFF'),
    ];
    const hls = [
      makeHighlight('h-valid', 20, 20, false, '\u202EPhạm\u200B Minh\u0007'),
      makeHighlight('h-invisible-who', 20, Number.POSITIVE_INFINITY, false, '\u202E\u200B\u0007'),
      makeHighlight('h-nan', Number.NaN, 40, true, null),
      makeHighlight('h-neg', -5, 30, true, null),
    ];
    seedHighlights(MEETING_ID, hls, segs);

    const onJump = vi.fn();
    const m = mount('en');
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder={false} onJump={onJump} />);

    const items = m.container.querySelectorAll('[data-testid="highlight"]');
    expect(items).toHaveLength(4);

    // 1. Valid highlight: sanitized markedBy, speakerLabel, and text; 44x44px mobile jump target.
    const validText = items[0]?.textContent ?? '';
    expect(validText).toContain('Marked by Phạm Minh');
    expect(validText).toContain('Hùng: Báo giá khách');
    expect(validText).not.toMatch(/[\u202E\u2066\u2069\u200B\uFEFF]|\p{Cc}/u);
    const validJump = items[0]?.querySelector('button');
    expect(validJump?.className).toContain('max-md:min-h-11');
    expect(validJump?.className).toContain('max-md:min-w-11');
    expect(validJump?.disabled).toBe(false);
    await act(async () => {
      clickNode(validJump);
    });
    expect(onJump).toHaveBeenCalledWith(20);

    // 2. Invisible-only markedBy falls back to "a member"; non-finite endSeconds renders start alone.
    expect(items[1]?.textContent).toContain('Marked by a member');
    expect(items[1]?.querySelector('button')?.textContent).toBe('0:20');

    // 3. NaN and negative startSeconds fail safe: render 0:00, disable jump button, never call onJump.
    onJump.mockClear();
    const nanJump = items[2]?.querySelector('button');
    const negJump = items[3]?.querySelector('button');
    expect(nanJump?.textContent).toBe('0:00');
    expect(nanJump?.disabled).toBe(true);
    expect(negJump?.textContent).toBe('0:00');
    expect(negJump?.disabled).toBe(true);
    await act(async () => {
      clickNode(nanJump);
      clickNode(negJump);
    });
    expect(onJump).not.toHaveBeenCalled();

    // 4. list.error still returns null.
    await act(async () => {
      state.client
        .getQueryCache()
        .build(state.client, { queryKey: ['meetings', 'highlight', 'list', { meetingId: MEETING_ID }] })
        .setState({ data: undefined, error: new Error('403'), status: 'error', fetchStatus: 'idle' } as never);
      await flush();
    });
    await m.render(<MeetingHighlights meetingId={MEETING_ID} isRecorder={false} onJump={onJump} />);
    expect(m.container.querySelector('[data-testid="meeting-highlights"]')).toBeNull();
  });

  it('separates MeetingLabels draft typing/Escape from in-flight remove/preset mutations while preserving form mid-flight text', async () => {
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: MEETING_ID }], makeLabels(['Alpha', 'Beta']));
    const m = mount('en');
    await m.render(<MeetingLabels meetingId={MEETING_ID} isRecorder />);

    const input = () => m.container.querySelector('form')?.querySelector('input');
    const form = () => m.container.querySelector('form');
    const status = () => m.container.querySelector('[data-testid="meeting-labels-status"]');
    const removeAlpha = () => m.container.querySelector('[aria-label="Remove the label Alpha"]');
    const presetBtn = () => m.container.querySelector('[data-testid="meeting-label-preset"]');

    // 1. Typing while remove is in flight MUST NOT suppress remove success status, and keeps typed text.
    const pendingRemoveOk = createDeferred();
    state.labelRemoveHandler = () => pendingRemoveOk.promise;
    await act(async () => {
      clickNode(removeAlpha());
      await flush();
    });
    await act(async () => {
      setInputValue(input(), 'Keep typing');
      await flush();
    });
    await act(async () => {
      pendingRemoveOk.resolve({ meetingId: MEETING_ID, labelId: '0190b1c2-0000-7000-8000-000000000100' });
      await flush();
    });
    expect(input()?.value).toBe('Keep typing');
    expect(status()?.textContent).toBe(en.meetings.labels.workbench.removedStatus.replace('{label}', 'Alpha'));

    // 2. Pressing Escape while remove is in flight MUST NOT suppress remove error (including nested oRPC refusal).
    const pendingRemoveFail = createDeferred();
    state.labelRemoveHandler = () => pendingRemoveFail.promise;
    await act(async () => {
      clickNode(removeAlpha());
      await flush();
    });
    await act(async () => {
      keyDownNode(input(), 'Escape', { isComposing: false });
      await flush();
    });
    expect(input()?.value).toBe('');
    await act(async () => {
      pendingRemoveFail.reject({ data: { code: 'MEETING_LABEL_NOT_FOUND' } });
      await flush();
    });
    expect(m.container.textContent).toContain(en.meetings.labels.errors.MEETING_LABEL_NOT_FOUND);

    // 3. Typing while preset add is in flight MUST NOT suppress preset success status or error.
    const pendingPresetOk = createDeferred();
    state.labelAddHandler = () => pendingPresetOk.promise;
    const presetName = presetBtn()?.textContent ?? '';
    await act(async () => {
      clickNode(presetBtn());
      await flush();
    });
    await act(async () => {
      setInputValue(input(), 'Still drafting');
      await flush();
    });
    await act(async () => {
      pendingPresetOk.resolve({ meetingId: MEETING_ID, labelId: 'lbl-p', label: presetName, created: true });
      await flush();
    });
    expect(input()?.value).toBe('Still drafting');
    expect(status()?.textContent).toBe(en.meetings.labels.workbench.addedStatus.replace('{label}', presetName));

    const pendingPresetFail = createDeferred();
    state.labelAddHandler = () => pendingPresetFail.promise;
    await act(async () => {
      clickNode(presetBtn());
      await flush();
    });
    await act(async () => {
      keyDownNode(input(), 'Escape', { isComposing: false });
      await flush();
    });
    await act(async () => {
      pendingPresetFail.reject({ cause: { code: 'MEETING_LABEL_LIMIT' } });
      await flush();
    });
    expect(m.container.textContent).toContain(en.meetings.labels.errors.MEETING_LABEL_LIMIT);

    // 4. Typing while a form add is in flight STILL preserves mid-flight text and suppresses stale form status.
    const pendingForm = createDeferred();
    state.labelAddHandler = () => pendingForm.promise;
    await act(async () => {
      setInputValue(input(), 'First draft');
      await flush();
    });
    await act(async () => {
      submitForm(form());
      await flush();
    });
    await act(async () => {
      setInputValue(input(), 'Second draft');
      await flush();
    });
    await act(async () => {
      pendingForm.resolve({ meetingId: MEETING_ID, labelId: 'lbl-f', label: 'First draft', created: true });
      await flush();
    });
    expect(input()?.value).toBe('Second draft');
    expect(status()?.textContent).toBe('');
  });

  it('fences MeetingLabels across org switches, gates refreshLabels, sanitizes rendered labels, and returns null on list.error', async () => {
    state.client.setQueryData(
      ['meetings', 'label', 'list', { meetingId: MEETING_ID }],
      makeLabels(['\u202EKhách\u200B VIP\u0007']),
    );
    const m = mount('en');
    await m.render(<MeetingLabels meetingId={MEETING_ID} isRecorder />);

    // Rendered badge and remove button aria-label strip BiDi/control/invisible chars.
    const badge = m.container.querySelector('[data-testid="meeting-label"]');
    expect(badge?.textContent).toContain('Khách VIP');
    expect(badge?.textContent).not.toMatch(/[\u202E\u200B]|\p{Cc}/u);
    const removeBtn = m.container.querySelector('[aria-label="Remove the label Khách VIP"]');
    expect(removeBtn).not.toBeNull();

    // Start remove in org-alpha, then switch to org-beta before it settles.
    const pendingRemove = createDeferred();
    state.labelRemoveHandler = () => pendingRemove.promise;
    await act(async () => {
      setInputValue(m.container.querySelector('form')?.querySelector('input'), 'Alpha draft');
      clickNode(removeBtn);
      await flush();
    });

    const alphaFence = { orgScope: 'org-alpha', cacheEpoch: getCacheEpoch(state.client) };
    state.currentOrg = 'org-beta';
    await act(async () => {
      state.client.setQueryData(['meetings', 'label', 'list', { meetingId: MEETING_ID }], makeLabels(['Beta only']));
      await flush();
    });
    await m.render(<MeetingLabels meetingId={MEETING_ID} isRecorder />);

    // Org switch resets input draft and status cleanly.
    expect(m.container.querySelector('form')?.querySelector('input')?.value).toBe('');
    expect(m.container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toBe('');

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    await act(async () => {
      pendingRemove.resolve({ meetingId: MEETING_ID, labelId: '0190b1c2-0000-7000-8000-000000000100' });
      await flush();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(m.container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toBe('');

    // Direct refreshLabels with stale org fence also skips invalidation.
    await refreshLabels(MEETING_ID, alphaFence);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Hostile throwing error falls back safely without crashing render.
    const hostileError = {
      toString() {
        throw new Error('boom');
      },
    };
    state.labelAddHandler = async () => {
      throw hostileError;
    };
    await act(async () => {
      setInputValue(m.container.querySelector('form')?.querySelector('input'), 'New label');
      await flush();
    });
    await act(async () => {
      submitForm(m.container.querySelector('form'));
      await flush();
    });
    expect(m.container.textContent).toContain('Fallback error');

    // list.error still returns null.
    await act(async () => {
      state.client
        .getQueryCache()
        .build(state.client, { queryKey: ['meetings', 'label', 'list', { meetingId: MEETING_ID }] })
        .setState({ data: undefined, error: new Error('403'), status: 'error', fetchStatus: 'idle' } as never);
      await flush();
    });
    await m.render(<MeetingLabels meetingId={MEETING_ID} isRecorder />);
    expect(m.container.querySelector('[data-testid="meeting-labels"]')).toBeNull();
  });
});
