// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Initiative 4H-1 (#12745):
// 1. Conditional mount in MeetingLiveAudioWatchdog (skipped when meetingId === null, active when recording/paused).
// 2. 1-click chips, Alt+1..5 global hotkeys (including macOS e.code fallback, Windows Numpad guard, & IME/repeat guard),
//    optional 1-line note + Enter submit, collapsible shortcut legend, FIFO serialization, authoritative drain refresh,
//    and CustomEvent interop dispatch.
// 3. Survival of queued markers across Stop (uploading) and route unmount.
// 4. Transient failure retention across subsequent successes + Retry/Dismiss + NOTES_TOO_LONG alert + org/meeting isolation.
// 5. Post-meeting MeetingNotes categorized marker strip filter + 1-click onSeek(seconds) while preserving existing timestamps block.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotesAppended } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  MEETING_LIVE_MARKER_APPENDED_EVENT,
  appendLineToNotesBody,
  formatLiveMarkerNoteLine,
  maxLiveMarkerNoteLength,
  sanitizeLiveNoteBody,
  type MeetingLiveMarkerAppendedDetail,
} from '../src/lib/meeting-live-markers.ts';
import { currentToasts, runToastAction } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000012741';
const MEETING_B = '00000000-0000-4000-8000-000000012742';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'org-a' as string | null,
  phase: 'recording' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: null as string | null,
  elapsedMs: 65_000,
  notesGetCalls: 0,
  notesGetCallHandler: null as null | ((meetingId: string) => Promise<{ meetingId: string; body: string; updatedAt: string | null }>),
  notesBodyByMeeting: {} as Record<string, { body: string; updatedAt: string | null }>,
  appendCalls: [] as Array<{ meetingId: string; elapsedSeconds: number; text?: string | undefined }>,
  appendHandler: null as null | ((input: { meetingId: string; elapsedSeconds: number; text?: string | undefined }) => Promise<NotesAppended>),
  saveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null | undefined }>,
  saveHandler: null as null | ((input: { meetingId: string; body: string; basedOn?: string | null | undefined }) => Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>),
  enforceBasedOn: false,
  staleRejections: 0,
  opLog: [] as string[],
  stampSeq: 0,
  recorderListeners: new Set<() => void>(),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: state.slug ?? 'org-a' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: unknown;
      to?: string;
      params?: Record<string, string>;
    }) => {
      let href = to ?? '';
      if (params) {
        for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
      }
      return h('a', { href, ...(rest as object) }, children as never);
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    children,
    onConfirm,
  }: {
    render?: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
    onConfirm: () => void;
  }) => (
    <span>
      {render ? cloneElement(render, {}, children) : null}
      <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
        confirm
      </button>
    </span>
  ),
}));

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: async () => [],
      chunks: async () => [],
      remove: async () => undefined,
    }),
  };
});

vi.mock('../src/lib/recording-controller.ts', () => {
  let cached = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: false,
    slug: state.slug,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cached.phase !== state.phase || cached.meetingId !== state.meetingId || cached.slug !== state.slug) {
        cached = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          liveNotes: false,
          slug: state.slug,
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cached;
    },
    subscribeRecorder: (listener: () => void) => {
      state.recorderListeners.add(listener);
      return () => {
        state.recorderListeners.delete(listener);
      };
    },
    recorderElapsedMs: () => state.elapsedMs,
    isOwnRecording: () => true,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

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
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                const meetingId = String(opts?.input?.meetingId ?? '');
                if (route === 'meetings.results.notesGet') {
                  state.notesGetCalls += 1;
                  const entry = state.notesBodyByMeeting[meetingId] ?? { body: '', updatedAt: null };
                  return { meetingId, body: entry.body, updatedAt: entry.updatedAt };
                }
                if (route === 'meetings.results.summaryStatus') {
                  return { meetingId, enabled: false, reason: 'off' };
                }
                if (route === 'meetingPlatform.recordings' || route === 'meetings.list') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: 'standard' };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Org', slug: state.slug ?? 'org-a', role: 'owner', permissions: [], members: [] };
                }
                if (route === 'meetings.series.openItems') return { inSeries: false, previous: null, items: [] };
                if (route === 'ai.meter') return { aiOn: false, state: 'ok', resetAt: null, percent: null };
                if (route === 'meetings.agenda.list') return { enabled: true, events: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesGet') {
              const meetingId = String((input as { meetingId?: string } | undefined)?.meetingId ?? '');
              if (state.notesGetCallHandler) return state.notesGetCallHandler(meetingId);
              const entry = state.notesBodyByMeeting[meetingId] ?? { body: '', updatedAt: null };
              return { meetingId, body: entry.body, updatedAt: entry.updatedAt };
            }
            if (route === 'meetings.results.notesSave') {
              const payload = input as { meetingId: string; body: string; basedOn?: string | null | undefined };
              state.saveCalls.push(payload);
              state.opLog.push('notesSave');
              if (state.saveHandler) return state.saveHandler(payload);
              const current = state.notesBodyByMeeting[payload.meetingId] ?? { body: '', updatedAt: null };
              if (state.enforceBasedOn && (payload.basedOn ?? null) !== (current.updatedAt ?? null)) {
                state.staleRejections += 1;
                throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
              }
              const cleanedBody = sanitizeLiveNoteBody(payload.body);
              state.stampSeq += 1;
              const updatedAt =
                cleanedBody !== ''
                  ? `2026-12-25T10:20:${String(state.stampSeq).padStart(2, '0')}.000Z`
                  : null;
              state.notesBodyByMeeting[payload.meetingId] = {
                body: cleanedBody,
                updatedAt,
              };
              return { meetingId: payload.meetingId, saved: cleanedBody !== '', updatedAt };
            }
            if (route === 'meetings.notesAppend') {
              const payload = input as { meetingId: string; elapsedSeconds: number; text?: string | undefined };
              state.appendCalls.push(payload);
              state.opLog.push('notesAppend');
              state.stampSeq += 1;
              const result = state.appendHandler
                ? await state.appendHandler(payload)
                : {
                    meetingId: payload.meetingId,
                    saved: true as const,
                    updatedAt: `2026-12-25T10:20:${String(state.stampSeq).padStart(2, '0')}.000Z`,
                  };
              // Mirror server persistence in ludy_meetings.meeting_note so authoritative notesGet refresh returns latest body+stamp.
              const prev = state.notesBodyByMeeting[payload.meetingId]?.body ?? '';
              const line = formatLiveMarkerNoteLine(payload.elapsedSeconds, payload.text ?? '');
              state.notesBodyByMeeting[payload.meetingId] = {
                body: appendLineToNotesBody(prev, line),
                updatedAt: result.updatedAt,
              };
              return result;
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
    uploadMeetingMedia: vi.fn(),
    sendLiveChunk: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLiveAudioWatchdog } = await import('../src/components/meeting-recording-health.tsx');
const { resetLiveMarkerSessionsForTests } = await import('../src/components/meeting-live-markers.tsx');
const { MeetingNotes } = await import('../src/components/meeting-notes.tsx');
const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('missing node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(turns = 10): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  });
}

function notifyRecorder(): void {
  for (const listener of Array.from(state.recorderListeners)) {
    listener();
  }
}

describe('MeetingLiveMarkersBar & MeetingNotesMarkerStrip (#12745)', () => {
  const domHarness = createScopedDomHarness();
  let windowEventMap = new Map<string, Set<(event: unknown) => void>>();
  let dispatchedMarkerEvents: MeetingLiveMarkerAppendedDetail[] = [];
  let savedDispatch: { had: boolean; value: unknown } | null = null;

  function installWindowEventBridge() {
    windowEventMap = new Map();
    dispatchedMarkerEvents = [];
    const target = globalThis as unknown as {
      addEventListener: (type: string, fn: (event: unknown) => void) => void;
      removeEventListener: (type: string, fn: (event: unknown) => void) => void;
      dispatchEvent: (event: Event) => boolean;
    };
    if (savedDispatch === null) {
      savedDispatch = {
        had: Object.hasOwn(globalThis, 'dispatchEvent'),
        value: (globalThis as Record<string, unknown>).dispatchEvent,
      };
    }
    target.addEventListener = (type, fn) => {
      let set = windowEventMap.get(type);
      if (!set) {
        set = new Set();
        windowEventMap.set(type, set);
      }
      set.add(fn);
    };
    target.removeEventListener = (type, fn) => {
      windowEventMap.get(type)?.delete(fn);
    };
    target.dispatchEvent = (event: Event) => {
      if (event.type === MEETING_LIVE_MARKER_APPENDED_EVENT) {
        dispatchedMarkerEvents.push((event as CustomEvent<MeetingLiveMarkerAppendedDetail>).detail);
      }
      for (const fn of Array.from(windowEventMap.get(event.type) ?? [])) {
        fn(event);
      }
      return true;
    };
  }

  function restoreWindowDispatch() {
    if (savedDispatch === null) return;
    if (savedDispatch.had) {
      (globalThis as Record<string, unknown>).dispatchEvent = savedDispatch.value;
    } else {
      delete (globalThis as Record<string, unknown>).dispatchEvent;
    }
    savedDispatch = null;
  }

  function fireWindowKeydown(eventInit: Record<string, unknown>): { prevented: boolean } {
    let prevented = false;
    const event = {
      type: 'keydown',
      preventDefault: () => {
        prevented = true;
      },
      ...eventInit,
    };
    for (const fn of Array.from(windowEventMap.get('keydown') ?? [])) {
      fn(event);
    }
    return { prevented };
  }

  beforeEach(() => {
    resetLiveMarkerSessionsForTests();
    state.queryClient.clear();
    state.slug = 'org-a';
    state.phase = 'recording';
    state.meetingId = null;
    state.elapsedMs = 65_000;
    state.notesGetCalls = 0;
    state.notesGetCallHandler = null;
    state.notesBodyByMeeting = {};
    state.appendCalls = [];
    state.appendHandler = null;
    state.saveCalls = [];
    state.saveHandler = null;
    state.enforceBasedOn = false;
    state.staleRejections = 0;
    state.opLog = [];
    state.stampSeq = 0;
    state.recorderListeners.clear();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    resetLiveMarkerSessionsForTests();
    await domHarness.teardownScopedDom();
    restoreWindowDispatch();
  });

  async function mountWithProviders(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    installWindowEventBridge();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (nextNode: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.queryClient}>
            <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
              {nextNode}
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };
    const unmount = async () => {
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
    };
    await render(node);
    return { container, render, unmount };
  }

  it('does not mount MeetingLiveMarkersBar inside MeetingLiveAudioWatchdog when meetingId is null (standalone watchdog safe)', async () => {
    const body = domHarness.installScopedDom();
    installWindowEventBridge();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // Mounted intentionally WITHOUT QueryClientProvider, matching standalone watchdog tests.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingLiveAudioWatchdog phase="recording" stream={null} />
        </IntlProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="live-audio-meter"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="live-markers-bar"]')).toBeNull();
  });

  it('supports 1-click markers, Alt+1..5 hotkeys (macOS e.code + IME/repeat/Numpad guards), Enter note submit, FIFO queue, authoritative refresh, and CustomEvent dispatch', async () => {
    state.meetingId = MEETING_A;
    state.notesBodyByMeeting[MEETING_A] = { body: '', updatedAt: null };

    const d1 = createDeferred<NotesAppended>();
    const d2 = createDeferred<NotesAppended>();
    const d3 = createDeferred<NotesAppended>();
    let callNum = 0;
    state.appendHandler = async () => {
      callNum += 1;
      if (callNum === 1) return d1.promise;
      if (callNum === 2) return d2.promise;
      return d3.promise;
    };

    const { container } = await mountWithProviders(<MeetingLiveAudioWatchdog phase="recording" stream={null} />, 'vi');

    const bar = container.querySelector('[data-testid="live-markers-bar"]');
    expect(bar).not.toBeNull();
    expect(state.notesGetCalls).toBe(1);

    const expectedShortcuts = [
      ['decision', 'Alt+1'],
      ['pricing', 'Alt+2'],
      ['action', 'Alt+3'],
      ['risk', 'Alt+4'],
      ['question', 'Alt+5'],
    ] as const;
    for (const [id, shortcut] of expectedShortcuts) {
      const btn = container.querySelector(`[data-testid="live-marker-btn-${id}"]`);
      expect(btn).not.toBeNull();
      expect(btn!.className).toContain('min-h-11');
      expect(btn!.getAttribute('aria-keyshortcuts')).toBe(shortcut);
    }

    // Collapsible Alt+1..5 shortcut legend toggles cleanly.
    const legendToggle = container.querySelector('[data-testid="live-markers-legend-toggle"]')!;
    expect(legendToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="live-markers-legend"]')).toBeNull();
    await act(async () => {
      clickNode(legendToggle);
    });
    expect(legendToggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="live-markers-legend"]')).not.toBeNull();

    // IME composing, repeat, and Windows Numpad Alt-codes are ignored.
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1', isComposing: true }).prevented).toBe(false);
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1', repeat: true }).prevented).toBe(false);
      expect(fireWindowKeydown({ altKey: true, key: '2', code: 'Numpad2' }).prevented).toBe(false);
    });
    expect(state.appendCalls).toHaveLength(0);

    // Rapid burst: 1-click Decision -> macOS Option+2 Pricing -> note input + Enter submit.
    const noteInput = container.querySelector('[data-testid="live-markers-note-input"]')!;
    expect(noteInput.getAttribute('maxlength') ?? noteInput.getAttribute('maxLength')).toBe(
      String(maxLiveMarkerNoteLength('vi')),
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-decision"]'));
    });
    state.elapsedMs = 90_000;
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '™', code: 'Digit2' }).prevented).toBe(true);
    });
    state.elapsedMs = 125_000;
    await act(async () => {
      typeInput(noteInput, '  Chiết khấu 15%  ');
    });
    await act(async () => {
      noteInput.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });

    // Strict FIFO: only #1 is in flight.
    expect(state.appendCalls).toEqual([
      { meetingId: MEETING_A, elapsedSeconds: 65, text: '[Quyết định]' },
    ]);
    expect(noteInput.value).toBe('');

    d1.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:01:05.000Z' });
    await flushAsync();
    expect(state.appendCalls).toHaveLength(2);
    expect(state.appendCalls[1]).toEqual({ meetingId: MEETING_A, elapsedSeconds: 90, text: '[Giá/Chốt]' });

    d2.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:01:30.000Z' });
    await flushAsync();
    expect(state.appendCalls).toHaveLength(3);
    expect(state.appendCalls[2]).toEqual({
      meetingId: MEETING_A,
      elapsedSeconds: 125,
      text: '[Giá/Chốt] Chiết khấu 15%',
    });

    d3.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:02:05.000Z' });
    await flushAsync();

    expect(dispatchedMarkerEvents).toEqual([
      { meetingId: MEETING_A, line: '[01:05] [Quyết định]', updatedAt: '2026-12-25T10:01:05.000Z' },
      { meetingId: MEETING_A, line: '[01:30] [Giá/Chốt]', updatedAt: '2026-12-25T10:01:30.000Z' },
      { meetingId: MEETING_A, line: '[02:05] [Giá/Chốt] Chiết khấu 15%', updatedAt: '2026-12-25T10:02:05.000Z' },
    ]);

    // Authoritative drain refresh updated notesGet cache once after the 3-marker burst finished.
    const cached = state.queryClient.getQueryData<{ body: string; updatedAt: string }>([
      'meetings',
      'results',
      'notesGet',
      { meetingId: MEETING_A },
    ]);
    expect(cached?.body).toBe(
      '[01:05] [Quyết định]\n[01:30] [Giá/Chốt]\n[02:05] [Giá/Chốt] Chiết khấu 15%',
    );
    expect(cached?.updatedAt).toBe('2026-12-25T10:02:05.000Z');
    // 1 initial read + 1 authoritative refresh after burst drain (zero per-item or timer polling).
    expect(state.notesGetCalls).toBe(2);

    const status = container.querySelector('[data-testid="live-markers-status"]')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toContain('[02:05]');

    expect(container.querySelector('[data-testid="live-markers-filter-all"]')!.textContent).toBe('Tất cả (3)');
    expect(container.querySelector('[data-testid="live-markers-filter-pricing"]')!.textContent).toBe('Giá/Chốt (2)');
    expect(container.querySelector('[data-testid="live-markers-filter-decision"]')!.textContent).toBe('Quyết định (1)');
    expect(container.querySelectorAll('[data-testid="live-marker-pill"]')).toHaveLength(3);

    const pricingFilter = container.querySelector('[data-testid="live-markers-filter-pricing"]')!;
    expect(pricingFilter.className).toContain('min-h-11');
    await act(async () => {
      clickNode(pricingFilter);
    });
    expect(pricingFilter.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="live-marker-pill"]')).toHaveLength(2);
  });

  it('continues draining 2+ queued markers cleanly across Stop (uploading) and component unmount', async () => {
    state.meetingId = MEETING_A;
    state.notesBodyByMeeting[MEETING_A] = { body: '', updatedAt: null };

    const d1 = createDeferred<NotesAppended>();
    const d2 = createDeferred<NotesAppended>();
    let n = 0;
    state.appendHandler = async () => {
      n += 1;
      return n === 1 ? d1.promise : d2.promise;
    };

    const { container, render, unmount } = await mountWithProviders(
      <MeetingLiveAudioWatchdog phase="recording" stream={null} />,
      'vi',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-decision"]'));
      clickNode(container.querySelector('[data-testid="live-marker-btn-risk"]'));
    });
    expect(state.appendCalls).toHaveLength(1);

    // User clicks Stop -> phase moves to uploading (bar unmounts), then navigates away (watchdog unmounts).
    state.phase = 'uploading';
    await render(<MeetingLiveAudioWatchdog phase="uploading" stream={null} />);
    expect(container.querySelector('[data-testid="live-markers-bar"]')).toBeNull();
    await unmount();

    // Queued markers still drain to completion without silent drops.
    d1.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:05:01.000Z' });
    await flushAsync();
    expect(state.appendCalls).toHaveLength(2);
    expect(state.appendCalls[1]?.text).toBe('[Rủi ro]');

    d2.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:05:02.000Z' });
    await flushAsync();
    expect(dispatchedMarkerEvents).toHaveLength(2);
  });

  it('surfaces an app-level error toast with working Retry when a queued marker fails after Stop/unmount, and finishes draining meeting A when meeting B starts in the same org', async () => {
    state.meetingId = MEETING_A;
    state.notesBodyByMeeting[MEETING_A] = { body: '', updatedAt: null };
    state.notesBodyByMeeting[MEETING_B] = { body: '', updatedAt: null };

    const afterStopDeferred = createDeferred<NotesAppended>();
    let rejectFirst = true;
    state.appendHandler = async (input) => {
      if (input.meetingId === MEETING_A && rejectFirst) {
        rejectFirst = false;
        return afterStopDeferred.promise;
      }
      return { meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T10:06:00.000Z' };
    };

    const { container, render, unmount } = await mountWithProviders(
      <MeetingLiveAudioWatchdog phase="recording" stream={null} />,
      'vi',
    );
    const noteInput = container.querySelector('[data-testid="live-markers-note-input"]')!;
    await act(async () => {
      typeInput(noteInput, 'Ghi chú quan trọng trước khi dừng');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-risk"]'));
    });
    expect(state.appendCalls).toHaveLength(1);

    // User stops recording (uploading) and navigates away -> component unmounts.
    state.phase = 'uploading';
    await render(<MeetingLiveAudioWatchdog phase="uploading" stream={null} />);
    await unmount();

    // Even if user starts recording MEETING_B in the same org, MEETING_A's in-flight failure is NOT silently dropped.
    state.phase = 'recording';
    state.meetingId = MEETING_B;
    afterStopDeferred.reject(new Error('503 temporary'));
    await flushAsync();

    const errorToasts = currentToasts().filter((item) => item.tone === 'error');
    expect(errorToasts).toHaveLength(1);
    expect(errorToasts[0]!.message).toContain('1 mốc');
    expect(errorToasts[0]!.action?.label).toBe('Thử lại');

    // Triggering the toast Retry action persists the original (elapsedSeconds, appendText) cleanly and clears the toast.
    await act(async () => {
      runToastAction(errorToasts[0]!.id);
    });
    await flushAsync();

    expect(currentToasts().filter((item) => item.tone === 'error')).toHaveLength(0);
    expect(state.appendCalls).toHaveLength(2);
    expect(state.appendCalls[1]).toEqual({
      meetingId: MEETING_A,
      elapsedSeconds: 65,
      text: '[Rủi ro] Ghi chú quan trọng trước khi dừng',
    });
  });

  it('keeps transient failed marker across subsequent success with Retry/Dismiss, discards stale org completions, and alerts NOTES_TOO_LONG', async () => {
    state.meetingId = MEETING_A;
    state.notesBodyByMeeting[MEETING_A] = { body: '', updatedAt: null };
    state.notesBodyByMeeting[MEETING_B] = { body: '', updatedAt: null };

    let failFirstRisk = true;
    const slowOld = createDeferred<NotesAppended>();
    state.appendHandler = async (input) => {
      if (input.meetingId === MEETING_A && input.text?.includes('Cần kiểm tra')) {
        if (failFirstRisk) {
          failFirstRisk = false;
          throw new Error('503 temporary');
        }
        return { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:08:00.000Z' };
      }
      if (input.meetingId === MEETING_A && input.text === '[Câu hỏi]') {
        return slowOld.promise;
      }
      if (input.meetingId === MEETING_B) {
        throw Object.assign(new Error('NOTES_TOO_LONG'), { code: 'NOTES_TOO_LONG' });
      }
      return { meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T10:07:00.000Z' };
    };

    const { container } = await mountWithProviders(<MeetingLiveAudioWatchdog phase="paused" stream={null} />, 'vi');
    const noteInput = container.querySelector('[data-testid="live-markers-note-input"]')!;

    // Trigger transient failure on Risk with note, followed immediately by a successful Decision marker.
    await act(async () => {
      typeInput(noteInput, 'Cần kiểm tra pháp lý');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-risk"]'));
    });
    state.elapsedMs = 80_000;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-decision"]'));
    });
    await flushAsync();

    // Failed marker alert persists even though Decision succeeded afterward.
    const alertBeforeRetry = container.querySelector('[data-testid="live-markers-error"]');
    expect(alertBeforeRetry).not.toBeNull();
    expect(alertBeforeRetry!.getAttribute('role')).toBe('alert');
    expect(alertBeforeRetry!.textContent).toContain('1 mốc');

    // Retry re-sends original timestamp (65s) and note text and clears alert on success.
    const retryBtn = container.querySelector('[data-testid="live-markers-retry"]')!;
    expect(retryBtn.className).toContain('min-h-11');
    await act(async () => {
      clickNode(retryBtn);
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="live-markers-error"]')).toBeNull();
    expect(state.appendCalls[2]).toEqual({
      meetingId: MEETING_A,
      elapsedSeconds: 65,
      text: '[Rủi ro] Cần kiểm tra pháp lý',
    });

    // Queue slow append on MEETING_A, then switch org & meeting to (org-b, MEETING_B).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-question"]'));
    });
    const eventsBeforeSwitch = dispatchedMarkerEvents.length;

    state.slug = 'org-b';
    state.meetingId = MEETING_B;
    await act(async () => {
      notifyRecorder();
    });
    await flushAsync();

    // Resolving stale MEETING_A append must NOT dispatch or pollute MEETING_B.
    slowOld.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:10:00.000Z' });
    await flushAsync();
    expect(dispatchedMarkerEvents).toHaveLength(eventsBeforeSwitch);
    expect(container.querySelector('[data-testid="live-markers-timeline"]')).toBeNull();

    // Trigger NOTES_TOO_LONG on MEETING_B -> surfaced cleanly in role="alert" with Dismiss.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-marker-btn-action"]'));
    });
    await flushAsync();
    const alert = container.querySelector('[data-testid="live-markers-error"]');
    expect(alert).not.toBeNull();
    expect(alert!.getAttribute('role')).toBe('alert');
    expect(alert!.textContent).toContain('giới hạn tối đa');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-markers-dismiss-error"]'));
    });
    expect(container.querySelector('[data-testid="live-markers-error"]')).toBeNull();
  });

  it('mounts MeetingNotesMarkerStrip inside MeetingNotes when onSeek is provided and categorized markers exist, preserving meeting-notes-timestamps', async () => {
    const bodyWithMarkers = [
      '[00:15] [Quyết định] Chốt gói Pro 12 tháng',
      '[01:20] [Risk] Chờ phê duyệt pháp lý <img src=x onerror=alert(1)>',
      '[02:10] [Decision] Kickoff thứ hai',
      '[03:05] [Quan trọng] Khách đề xuất demo thêm',
      '[04:00] Ghi chú tự do không có thẻ',
    ].join('\n');
    state.notesBodyByMeeting[MEETING_A] = {
      body: bodyWithMarkers,
      updatedAt: '2026-12-25T11:00:00.000Z',
    };

    const seekCalls: number[] = [];
    const { container, render } = await mountWithProviders(
      <MeetingNotes meetingId={MEETING_A} onSeek={(sec) => seekCalls.push(sec)} />,
      'vi',
    );

    const strip = container.querySelector('[data-testid="meeting-notes-marker-strip"]');
    expect(strip).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-notes-timestamps"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="notes-timestamp-seek"]').length).toBeGreaterThanOrEqual(5);

    expect(container.querySelector('[data-testid="notes-marker-filter-all"]')!.textContent).toBe('Tất cả (4)');
    expect(container.querySelector('[data-testid="notes-marker-filter-decision"]')!.textContent).toBe('Quyết định (2)');
    expect(container.querySelector('[data-testid="notes-marker-filter-risk"]')!.textContent).toBe('Rủi ro (1)');
    expect(container.querySelector('[data-testid="notes-marker-filter-important"]')!.textContent).toBe('Quan trọng (1)');

    const riskFilter = container.querySelector('[data-testid="notes-marker-filter-risk"]')!;
    expect(riskFilter.className).toContain('min-h-11');
    await act(async () => {
      clickNode(riskFilter);
    });
    expect(riskFilter.getAttribute('aria-pressed')).toBe('true');

    const seekButtons = container.querySelectorAll('[data-testid="notes-marker-seek"]');
    expect(seekButtons).toHaveLength(1);
    expect(seekButtons[0]!.className).toContain('min-h-11');
    expect(seekButtons[0]!.textContent).toContain('[01:20]');
    expect(seekButtons[0]!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();

    await act(async () => {
      clickNode(seekButtons[0]);
    });
    expect(seekCalls).toEqual([80]);

    // Without onSeek -> MeetingNotesMarkerStrip is hidden.
    await render(<MeetingNotes meetingId={MEETING_A} />);
    expect(container.querySelector('[data-testid="meeting-notes-marker-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-notes-timestamps"]')).toBeNull();

    // Vy-only & AI-off check: zero coworker chat buttons.
    expect(container.textContent).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)/i);
  });

  it('on MeetingRecordPage, serializes dirty LiveScratchpad draft + Alt+1 and concurrent typing during append with zero NOTES_STALE under strict basedOn enforcement', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Dòng mở đầu',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');

    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]');
    expect(textarea).not.toBeNull();
    const liveMarkersBar = container.querySelector('[data-testid="live-markers-bar"]');
    expect(liveMarkersBar).not.toBeNull();
    // WCAG keyboard order (#3805 / meetings-a11y.spec.ts): Pause button must precede live-markers-bar so Tab from recording status reaches Pause first.
    const allButtons = container.querySelectorAll('button');
    const pauseIdx = allButtons.findIndex((btn) => btn.textContent.trim() === 'Tạm dừng');
    const firstMarkerIdx = allButtons.findIndex((btn) => btn.getAttribute('data-testid') === 'live-marker-btn-decision');
    expect(pauseIdx).toBeGreaterThanOrEqual(0);
    expect(firstMarkerIdx).toBeGreaterThan(pauseIdx);

    // 1. User types in LiveScratchpad (dirty draft inside 1.5s debounce) and immediately presses Alt+1.
    await act(async () => {
      typeInput(textarea!, 'Dòng mở đầu\nKhách đồng ý gói 12 tháng');
    });
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync(16);

    // LiveScratchpad flushed BEFORE notesAppend -> zero NOTES_STALE, both typed text and marker preserved!
    expect(state.staleRejections).toBe(0);
    expect(state.opLog.slice(0, 2)).toEqual(['notesSave', 'notesAppend']);
    expect(container.querySelector('[data-testid="scratchpad-reload-latest"]')).toBeNull();
    expect(textarea!.value).toContain('Khách đồng ý gói 12 tháng');
    expect(textarea!.value).toContain('[01:05] [Quyết định]');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toBe(
      'Dòng mở đầu\nKhách đồng ý gói 12 tháng\n[01:05] [Quyết định]',
    );

    // 2. Concurrent typing + blur while a second marker append (Alt+2) is in flight -> autosave waits, draft rebases cleanly!
    const d2 = createDeferred<NotesAppended>();
    state.appendHandler = async () => d2.promise;
    const savesBeforeSecond = state.saveCalls.length;

    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '2', code: 'Digit2' }).prevented).toBe(true);
    });
    await flushAsync();
    expect(state.appendCalls).toHaveLength(2);

    // Type additional text and blur textarea while Alt+2 append is still in flight.
    await act(async () => {
      typeInput(textarea!, `${textarea!.value}\nGửi hợp đồng trước thứ 6`);
    });
    await act(async () => {
      textarea!.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
    });
    await flushAsync();

    // Deferred autosave must NOT overlap with in-flight notesAppend.
    expect(state.saveCalls).toHaveLength(savesBeforeSecond);

    d2.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:25:00.000Z' });
    await flushAsync(16);

    // After append completes: draft rebased to 10:25:00.000Z, deferred save succeeded with ZERO NOTES_STALE,
    // and both the newly typed line and the second marker are persisted!
    expect(state.staleRejections).toBe(0);
    expect(container.querySelector('[data-testid="scratchpad-reload-latest"]')).toBeNull();
    expect(state.saveCalls.length).toBeGreaterThan(savesBeforeSecond);
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Gửi hợp đồng trước thứ 6');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:05] [Giá/Chốt]');
  });

  it('prevents silent overwrite when another tab saves between load and marker append (verifyAppendedBody rejects rebase)', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Dòng S0',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;

    // Another tab updates the server note from S0 -> S1 while this tab stays clean at S0.
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Dòng S0\nChỉnh sửa từ tab khác',
      updatedAt: '2026-12-25T10:01:00.000Z',
    };

    const dAppend = createDeferred<NotesAppended>();
    state.appendHandler = async () => dAppend.promise;

    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync();

    // User types into scratchpad while append is in flight (draft still based on S0).
    await act(async () => {
      typeInput(textarea, 'Dòng S0\nNội dung mới tab này');
    });
    dAppend.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:02:00.000Z' });
    await flushAsync(16);

    // Trigger save on blur -> must be rejected with NOTES_STALE (NOT silently overwrite tab 2's edit!).
    await act(async () => {
      textarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
    });
    await flushAsync(12);

    expect(state.staleRejections).toBeGreaterThanOrEqual(1);
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Chỉnh sửa từ tab khác');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:05] [Quyết định]');
  });

  it('handles Alt+1 -> typing -> queued Alt+2 while first append is pending with zero NOTES_STALE', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Bắt đầu',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    const d1 = createDeferred<NotesAppended>();
    let n = 0;
    state.appendHandler = async () => {
      n += 1;
      if (n === 1) return d1.promise;
      return { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:25:02.000Z' };
    };

    const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;

    // Trigger Alt+1 (in flight), then type text, then queue Alt+2 BEFORE Alt+1 settles!
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync();
    await act(async () => {
      typeInput(textarea, 'Bắt đầu\nGhi chú giữa hai mốc');
    });
    state.elapsedMs = 90_000;
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '2', code: 'Digit2' }).prevented).toBe(true);
    });

    // Resolve marker 1 -> synchronous ref rebase feeds marker 2's flush with exact updatedAt!
    d1.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:25:01.000Z' });
    await flushAsync(24);

    expect(state.staleRejections).toBe(0);
    expect(container.querySelector('[data-testid="scratchpad-reload-latest"]')).toBeNull();
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Ghi chú giữa hai mốc');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:05] [Quyết định]');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:30] [Giá/Chốt]');
  });

  it('preserves typed notes on Stop/unmount during an in-flight append, blocks append on transient save failure with working Retry, and preserves caret/trailing-space/IME', async () => {
    // Part A: Caret & trailing-space preservation + IME composition deferral.
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Đầu',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    const dCaret = createDeferred<NotesAppended>();
    state.appendHandler = async () => dCaret.promise;

    const { container, unmount } = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const selectionSpy = vi.fn();
    Object.assign(textarea, { selectionStart: 13, selectionEnd: 13, setSelectionRange: selectionSpy });
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = textarea;

    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync();

    // User types trailing space mid-sentence with caret at 13 while append is in flight.
    await act(async () => {
      typeInput(textarea, 'Đầu\nChốt giá ');
    });
    dCaret.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:30:00.000Z' });
    await flushAsync(16);

    // Trailing space preserved (not trimmed!) and caret restored to index 13!
    expect(textarea.value).toBe('Đầu\nChốt giá \n[01:05] [Quyết định]');
    expect(selectionSpy).toHaveBeenCalledWith(13, 13);

    // Part B: Transient notesSave 503 blocks notesAppend so marker goes to failedJobs with working Retry.
    let failSaveOnce = true;
    state.appendHandler = null;
    state.saveHandler = async (payload) => {
      if (failSaveOnce) {
        failSaveOnce = false;
        throw new Error('503 save unavailable');
      }
      const current = state.notesBodyByMeeting[payload.meetingId] ?? { body: '', updatedAt: null };
      if ((payload.basedOn ?? null) !== (current.updatedAt ?? null)) {
        state.staleRejections += 1;
        throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
      }
      state.stampSeq += 1;
      const updatedAt = `2026-12-25T10:31:${String(state.stampSeq).padStart(2, '0')}.000Z`;
      state.notesBodyByMeeting[payload.meetingId] = { body: payload.body.trim(), updatedAt };
      return { meetingId: payload.meetingId, saved: true, updatedAt };
    };
    const appendsBeforeFail = state.appendCalls.length;
    await act(async () => {
      typeInput(textarea, `${textarea.value}\nGhi chú cần lưu trước`);
    });
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '3', code: 'Digit3' }).prevented).toBe(true);
    });
    await flushAsync(16);

    // Failed flush blocked notesAppend -> server stamp did not advance, marker surfaced in Retry alert!
    expect(state.appendCalls).toHaveLength(appendsBeforeFail);
    expect(container.querySelector('[data-testid="live-markers-error"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-markers-retry"]'));
    });
    await flushAsync(20);
    expect(state.staleRejections).toBe(0);
    expect(container.querySelector('[data-testid="live-markers-error"]')).toBeNull();
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Ghi chú cần lưu trước');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[Việc cần làm]');

    // Part C: Typing during a pending append followed by Stop / unmount preserves typed text with zero NOTES_STALE!
    state.saveHandler = null;
    const dStop = createDeferred<NotesAppended>();
    state.appendHandler = async () => dStop.promise;

    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '4', code: 'Digit4' }).prevented).toBe(true);
    });
    await flushAsync();
    await act(async () => {
      typeInput(textarea, `${textarea.value}\nDòng gõ sát nút Dừng`);
    });

    // Unmount (Stop / navigation away) while dStop is still pending.
    await unmount();
    dStop.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:35:00.000Z' });
    await flushAsync(24);

    expect(state.staleRejections).toBe(0);
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Dòng gõ sát nút Dừng');
    expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[Rủi ro]');
  });

  it('defers marker textarea merge and autosave during Vietnamese IME composition (>1.5s debounce + blur) without erasing markers or triggering NOTES_STALE, and handles NFD pasted text', async () => {
    vi.useFakeTimers();
    try {
      state.phase = 'recording';
      state.meetingId = MEETING_A;
      state.enforceBasedOn = true;
      // Start with NFD Vietnamese + zero-width char to also exercise sanitizeLiveNoteBody verification parity.
      const nfdSeed = `${'Chốt tiến độ'.normalize('NFD')}\u200B`;
      state.notesBodyByMeeting[MEETING_A] = {
        body: sanitizeLiveNoteBody(nfdSeed),
        updatedAt: '2026-12-25T10:00:00.000Z',
      };

      const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');
      const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;
      const selectionSpy = vi.fn();
      Object.assign(textarea, { selectionStart: 20, selectionEnd: 20, setSelectionRange: selectionSpy });
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = textarea;

      const dAppend = createDeferred<NotesAppended>();
      state.appendHandler = async () => dAppend.promise;

      // 1. Trigger Alt+1, then immediately start IME composition and type intermediate preedit text.
      await act(async () => {
        expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
      });
      await flushAsync();

      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
        typeInput(textarea, `${nfdSeed}\ntie`);
        // Blur queued while append is in flight AND still composing!
        textarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
      });

      // Resolve append mid-composition -> textarea must NOT be overwritten while IME is active!
      const savesBeforeResolve = state.saveCalls.length;
      dAppend.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:40:00.000Z' });
      await flushAsync(16);

      expect(textarea.value).not.toContain('[Quyết định]');

      // Continue typing mid-composition and pause > 1.5s (debounce window): autosave MUST stay deferred
      // so it never overwrites the persisted marker on the server!
      await act(async () => {
        typeInput(textarea, `${nfdSeed}\ntiến`);
      });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      await flushAsync(12);

      expect(state.saveCalls).toHaveLength(savesBeforeResolve);
      expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:05] [Quyết định]');

      // 2. Finish IME composition -> deferred marker merges cleanly, caret restored, queued save runs with zero NOTES_STALE!
      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
      });
      await flushAsync(20);

      expect(state.staleRejections).toBe(0);
      expect(textarea.value).toContain('tiến');
      expect(textarea.value).toContain('[01:05] [Quyết định]');
      expect(selectionSpy).toHaveBeenCalledWith(20, 20);
      expect(state.saveCalls.length).toBeGreaterThan(savesBeforeResolve);
      expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('tiến');
      expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[01:05] [Quyết định]');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves both markers across two queued markers during IME composition and preserves a mid-composition flush stamp with zero deferred lines', async () => {
    vi.useFakeTimers();
    try {
      state.phase = 'recording';
      state.meetingId = MEETING_A;
      state.enforceBasedOn = true;
      state.notesBodyByMeeting[MEETING_A] = {
        body: 'Mở đầu',
        updatedAt: '2026-12-25T10:00:00.000Z',
      };

      const d1 = createDeferred<NotesAppended>();
      let appendNum = 0;
      state.appendHandler = async () => {
        appendNum += 1;
        if (appendNum === 1) return d1.promise;
        return { meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:50:02.000Z' };
      };

      const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');
      const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;

      // Part 1: Two queued markers (Alt+1, Alt+2) while IME composition spans append 1 AND marker 2's pre-append flush.
      await act(async () => {
        expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
      });
      await flushAsync();
      state.elapsedMs = 90_000;
      await act(async () => {
        expect(fireWindowKeydown({ altKey: true, key: '2', code: 'Digit2' }).prevented).toBe(true);
      });
      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
        typeInput(textarea, 'Mở đầu\nĐang gõ tiếng Việt');
      });

      // Resolve append 1 -> marker 2 flushes the merged text mid-composition (keeping deferred line 1) then appends marker 2.
      d1.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:50:01.000Z' });
      await flushAsync(24);

      // End composition and trigger subsequent save -> BOTH markers and composed text survive with zero duplicates & zero NOTES_STALE!
      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
      });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      await flushAsync(20);

      expect(state.staleRejections).toBe(0);
      const bodyAfterTwo = state.notesBodyByMeeting[MEETING_A]?.body ?? '';
      expect(bodyAfterTwo).toContain('Đang gõ tiếng Việt');
      expect(bodyAfterTwo.match(/\[01:05\] \[Quyết định\]/g)).toHaveLength(1);
      expect(bodyAfterTwo.match(/\[01:30\] \[Giá\/Chốt\]/g)).toHaveLength(1);

      // Part 2: Mid-composition flush with ZERO deferred marker lines -> compositionend commits the new stamp without further input.
      const dFlush = createDeferred<{ meetingId: string; saved: boolean; updatedAt: string | null }>();
      const d3 = createDeferred<NotesAppended>();
      state.appendHandler = async () => d3.promise;
      let interceptedSave = false;
      state.saveHandler = async (payload) => {
        const current = state.notesBodyByMeeting[payload.meetingId] ?? { body: '', updatedAt: null };
        if ((payload.basedOn ?? null) !== (current.updatedAt ?? null)) {
          state.staleRejections += 1;
          throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
        }
        if (!interceptedSave) {
          interceptedSave = true;
          const res = await dFlush.promise;
          state.notesBodyByMeeting[payload.meetingId] = { body: sanitizeLiveNoteBody(payload.body), updatedAt: res.updatedAt };
          return res;
        }
        state.stampSeq += 1;
        const updatedAt = `2026-12-25T10:55:${String(state.stampSeq).padStart(2, '0')}.000Z`;
        state.notesBodyByMeeting[payload.meetingId] = { body: sanitizeLiveNoteBody(payload.body), updatedAt };
        return { meetingId: payload.meetingId, saved: true, updatedAt };
      };

      await act(async () => {
        typeInput(textarea, `${textarea.value}\nGhi chú trước composition`);
        textarea.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      });
      // Click marker 3 -> starts pre-append flush mid-composition (0 deferred marker lines yet).
      state.elapsedMs = 120_000;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="live-marker-btn-risk"]'));
      });
      await flushAsync();

      // Flush resolves mid-composition -> user ends composition with NO further input -> timer tick re-renders -> marker 3 resolves!
      const caretSpy = vi.fn();
      Object.assign(textarea, { selectionStart: 5, selectionEnd: 5, setSelectionRange: caretSpy });
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = textarea;

      dFlush.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:52:00.000Z' });
      await flushAsync(12);
      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
        vi.advanceTimersByTime(600);
      });
      await flushAsync(8);

      // Typing a character right after zero-deferred-lines compositionend must NOT jump caret back to offset 5!
      await act(async () => {
        typeInput(textarea, `${textarea.value}x`);
      });
      expect(caretSpy).not.toHaveBeenCalledWith(5, 5);

      d3.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T10:52:05.000Z' });
      await flushAsync(20);

      // Type one more line and save -> stamp must have carried forward with ZERO NOTES_STALE!
      await act(async () => {
        typeInput(textarea, `${textarea.value}\nDòng sau compositionend`);
        textarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
      });
      await flushAsync(16);

      expect(state.staleRejections).toBe(0);
      expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('Dòng sau compositionend');
      expect(state.notesBodyByMeeting[MEETING_A]?.body).toContain('[02:00] [Rủi ro]');
    } finally {
      vi.useRealTimers();
    }
  });

  it('unmounting mid-IME after two queued markers + typing saves each marker once and clearing notes removes ghost markers', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Khởi đầu',
      updatedAt: '2026-12-25T11:00:00.000Z',
    };

    const { container, unmount } = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;

    // Start IME composition, append L1, type mid-composition, append L2, then unmount BEFORE compositionend!
    await act(async () => {
      textarea.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      typeInput(textarea, 'Khởi đầu\nĐang gõ');
    });
    const d1 = createDeferred<NotesAppended>();
    const d2 = createDeferred<NotesAppended>();
    let n = 0;
    state.appendHandler = async () => {
      n += 1;
      return n === 1 ? await d1.promise : await d2.promise;
    };

    state.elapsedMs = 65_000;
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync(12);
    d1.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T11:01:05.000Z' });
    await flushAsync(16);

    // Type more mid-composition after L1 landed, then trigger L2 and resolve it before unmount.
    await act(async () => {
      typeInput(textarea, 'Khởi đầu\nĐang gõ tiếp');
    });
    state.elapsedMs = 90_000;
    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '2', code: 'Digit2' }).prevented).toBe(true);
    });
    await flushAsync(12);
    d2.resolve({ meetingId: MEETING_A, saved: true, updatedAt: '2026-12-25T11:01:30.000Z' });
    await flushAsync(16);

    // Type one more mid-composition character after L2, then unmount while STILL composing (no compositionend fired) -> unmount flush must save once without duplicating L2!
    await act(async () => {
      typeInput(textarea, 'Khởi đầu\nĐang gõ tiếp!');
    });
    await unmount();
    await flushAsync(20);

    expect(state.staleRejections).toBe(0);
    const savedBody = state.notesBodyByMeeting[MEETING_A]?.body ?? '';
    expect(savedBody).toContain('Đang gõ tiếp!');
    expect(savedBody.match(/\[01:05\] \[Quyết định\]/g)).toHaveLength(1);
    expect(savedBody.match(/\[01:30\] \[Giá\/Chốt\]/g)).toHaveLength(1);

    // Remount, clear the entire scratchpad (server deletes row -> saved: false, updatedAt: null) -> zero ghost markers!
    state.appendHandler = null;
    state.saveHandler = async (payload) => {
      const cleaned = sanitizeLiveNoteBody(payload.body);
      if (cleaned === '') {
        state.notesBodyByMeeting[payload.meetingId] = { body: '', updatedAt: null };
        return { meetingId: payload.meetingId, saved: false, updatedAt: null };
      }
      state.notesBodyByMeeting[payload.meetingId] = { body: cleaned, updatedAt: '2026-12-25T11:05:00.000Z' };
      return { meetingId: payload.meetingId, saved: true, updatedAt: '2026-12-25T11:05:00.000Z' };
    };
    const remounted = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const remountedTextarea = remounted.container.querySelector('[data-testid="scratchpad-textarea"]')!;
    expect(remounted.container.querySelector('[data-testid="live-markers-timeline"]')).not.toBeNull();

    await act(async () => {
      typeInput(remountedTextarea, '');
    });
    await act(async () => {
      remountedTextarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
    });
    await flushAsync(20);

    expect(remounted.container.querySelector('[data-testid="live-markers-timeline"]')).toBeNull();
  });

  it('retrying a dropped-response marker while scratchpad is dirty probes server before flushing and avoids NOTES_STALE', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_A;
    state.enforceBasedOn = true;
    state.notesBodyByMeeting[MEETING_A] = {
      body: 'Khởi đầu',
      updatedAt: '2026-12-25T11:00:00.000Z',
    };

    const { container } = await mountWithProviders(<MeetingRecordPage />, 'vi');
    const textarea = container.querySelector('[data-testid="scratchpad-textarea"]')!;

    // Simulate server committing notesAppend (T0 -> T1) while response drops AND immediate probe fails offline.
    state.elapsedMs = 65_000;
    let probeShouldFail = true;
    state.appendHandler = async (payload) => {
      const prev = state.notesBodyByMeeting[payload.meetingId]?.body ?? '';
      const line = formatLiveMarkerNoteLine(payload.elapsedSeconds, payload.text ?? '');
      state.notesBodyByMeeting[payload.meetingId] = {
        body: appendLineToNotesBody(prev, line),
        updatedAt: '2026-12-25T11:01:05.000Z',
      };
      throw new Error('network dropped after server commit');
    };
    state.notesGetCallHandler = async (meetingId) => {
      if (probeShouldFail) {
        probeShouldFail = false;
        throw new Error('offline during immediate probe');
      }
      const entry = state.notesBodyByMeeting[meetingId] ?? { body: '', updatedAt: null };
      return { meetingId, body: entry.body, updatedAt: entry.updatedAt };
    };

    await act(async () => {
      expect(fireWindowKeydown({ altKey: true, key: '1', code: 'Digit1' }).prevented).toBe(true);
    });
    await flushAsync(16);

    // Marker failed ambiguously and Retry button is visible.
    const retryBtn = container.querySelector('[data-testid="live-markers-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(state.appendCalls).toHaveLength(1);

    // User types into scratchpad (dirty draft still basedOn T0) before clicking Retry.
    await act(async () => {
      typeInput(textarea, 'Khởi đầu\nGhi chú thêm khi mất mạng');
    });

    // Connectivity returns; user clicks Retry. Deduplication probe runs BEFORE any flush, rebases draft T0 -> T1, and avoids NOTES_STALE.
    state.appendHandler = null;
    await act(async () => {
      clickNode(retryBtn);
    });
    await flushAsync(20);

    expect(state.appendCalls).toHaveLength(1);
    expect(state.staleRejections).toBe(0);
    expect(container.querySelector('[data-testid="live-markers-retry"]')).toBeNull();

    // Now blur the scratchpad so the dirty edit saves using the rebased T1 stamp.
    await act(async () => {
      textarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
    });
    await flushAsync(20);

    expect(state.staleRejections).toBe(0);
    const finalBody = state.notesBodyByMeeting[MEETING_A]?.body ?? '';
    expect(finalBody).toContain('Ghi chú thêm khi mất mạng');
    expect(finalBody).toContain('[01:05] [Quyết định]');
  });
});
