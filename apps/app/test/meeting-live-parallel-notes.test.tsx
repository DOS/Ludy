// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM & accessibility tests for Granola-style Live Parallel Notes & Instant Template/Playbook Switcher (#12746):
// live setTemplate switching + single-flight lock + rollback + stale-scope guard + sign-out eviction,
// 1-click non-destructive heading insertion, quick formatting toolbar + IME safety, rich auto-save status pill
// + 1-click retry, 4H-1 live marker event interop, and AI-off stop-to-summary handoff.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type BuiltInSummaryTemplate, type MeetingSummaryTemplate } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  MEETING_LIVE_MARKER_APPENDED_EVENT,
  clearLiveRecordingTemplateState,
} from '../src/lib/meeting-live-parallel-notes.ts';
import {
  clearAllMeetingPlaybooks,
  saveCustomMeetingPlaybook,
} from '../src/lib/meeting-playbooks.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_A = '00000000-0000-4000-8000-000000012746';
const MEETING_ID_B = '00000000-0000-4000-8000-000000012747';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'acme',
  userId: 'user-1',
  phase: 'recording' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: '00000000-0000-4000-8000-000000012746' as string | null,
  elapsedMs: 75_000,
  serverSummaryTemplate: null as MeetingSummaryTemplate | null,
  meetingsGetHandler: null as (() => Promise<Record<string, unknown>>) | null,
  notesBody: '',
  notesUpdatedAt: null as string | null,
  saveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null }>,
  saveError: null as unknown,
  saveHandler: null as
    | ((input: { meetingId: string; body: string; basedOn?: string | null }) => Promise<{
        meetingId: string;
        saved: boolean;
        updatedAt: string | null;
      }>)
    | null,
  setTemplateCalls: [] as Array<{ meetingId: string; summaryTemplate: BuiltInSummaryTemplate }>,
  setTemplateHandler: null as
    | ((input: { meetingId: string; summaryTemplate: BuiltInSummaryTemplate }) => Promise<{
        meetingId: string;
        summaryTemplate: BuiltInSummaryTemplate;
      }>)
    | null,
  stopCalls: 0,
  signOutSubscribers: new Set<() => void>(),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/lib/ceremony-boot.ts', () => ({
  subscribeCeremonySignedOut: (cb: () => void) => {
    testState.signOutSubscribers.add(cb);
    return () => {
      testState.signOutSubscribers.delete(cb);
    };
  },
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cachedSnapshot = {
    phase: testState.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: false,
    slug: testState.slug as string | null,
    meetingId: testState.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (
        cachedSnapshot.phase !== testState.phase ||
        cachedSnapshot.meetingId !== testState.meetingId ||
        cachedSnapshot.slug !== testState.slug
      ) {
        cachedSnapshot = {
          phase: testState.phase,
          error: null,
          busyId: null,
          withVideo: false,
          liveNotes: false,
          slug: testState.slug,
          meetingId: testState.meetingId,
          stream: null,
        };
      }
      return cachedSnapshot;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => testState.elapsedMs,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: () => {
      testState.stopCalls += 1;
    },
    uploadRecording: vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: 'standard' };
                if (route === 'me.get') return { userId: testState.userId };
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Acme', slug: testState.slug, role: 'owner', permissions: [], members: [] };
                }
                if (route === 'meetings.get') {
                  if (testState.meetingsGetHandler) return testState.meetingsGetHandler();
                  return testState.serverSummaryTemplate
                    ? { id: testState.meetingId ?? MEETING_ID_A, summaryTemplate: testState.serverSummaryTemplate }
                    : {};
                }
                if (route === 'meetings.results.notesGet') {
                  return {
                    meetingId: testState.meetingId ?? MEETING_ID_A,
                    body: testState.notesBody,
                    updatedAt: testState.notesUpdatedAt,
                  };
                }
                if (route === 'meetings.series.openItems') return { inSeries: false, previous: null, items: [] };
                if (route === 'meetings.ask.status') return { enabled: false, reason: 'off', estimate: null };
                if (route === 'ai.meter') return { aiOn: false, state: 'off', resetAt: null, percent: null };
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
            if (route === 'meetings.setTemplate') {
              const typed = input as { meetingId: string; summaryTemplate: BuiltInSummaryTemplate };
              testState.setTemplateCalls.push(typed);
              if (testState.setTemplateHandler) return testState.setTemplateHandler(typed);
              return typed;
            }
            if (route === 'meetings.results.notesSave') {
              const typed = input as { meetingId: string; body: string; basedOn?: string | null };
              testState.saveCalls.push(typed);
              if (testState.saveHandler) return testState.saveHandler(typed);
              if (testState.saveError) throw testState.saveError;
              testState.notesBody = typed.body;
              testState.notesUpdatedAt = `2026-12-25T05:10:0${testState.saveCalls.length}.000Z`;
              return { meetingId: typed.meetingId, saved: typed.body !== '', updatedAt: testState.notesUpdatedAt };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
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

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
  };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeTextarea(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function selectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node');
  // Keep FakeDomNode._value empty so React controlled option.selected updates stay reflected in node.value.
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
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

describe('MeetingRecordPage live parallel notes & template/playbook switcher (#12746)', () => {
  const domHarness = createScopedDomHarness();
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let windowListeners = new Map<string, Set<(e: unknown) => void>>();

  const dispatchWindowCustomEvent = (type: string, detail: unknown) => {
    const handlers = windowListeners.get(type);
    if (!handlers) return;
    const evt = { type, detail };
    for (const fn of Array.from(handlers)) fn(evt);
  };

  beforeEach(() => {
    windowListeners = new Map();
    const memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      configurable: true,
      writable: true,
    });
    clearAllMeetingPlaybooks(memStorage);
    clearLiveRecordingTemplateState();

    testState.queryClient.clear();
    testState.slug = 'acme';
    testState.userId = 'user-1';
    testState.phase = 'recording';
    testState.meetingId = MEETING_ID_A;
    testState.elapsedMs = 75_000;
    testState.serverSummaryTemplate = null;
    testState.meetingsGetHandler = null;
    testState.notesBody = '';
    testState.notesUpdatedAt = null;
    testState.saveCalls = [];
    testState.saveError = null;
    testState.saveHandler = null;
    testState.setTemplateCalls = [];
    testState.setTemplateHandler = null;
    testState.stopCalls = 0;
    testState.signOutSubscribers.clear();
  });

  afterEach(async () => {
    clearAllMeetingPlaybooks();
    clearLiveRecordingTemplateState();
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = ((type: string, fn: (e: unknown) => void, opts?: unknown) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
      origAdd(type, fn, opts as boolean);
    }) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = ((type: string, fn: (e: unknown) => void, opts?: unknown) => {
      windowListeners.get(type)?.delete(fn);
      origRemove(type, fn, opts as boolean);
    }) as typeof globalThis.removeEventListener;

    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (el: ReactNode, loc: 'vi' | 'en') => (
      <QueryClientProvider client={testState.queryClient}>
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

  it('switches built-in templates and custom 4E-2 playbooks live with setTemplate, single-flight lock, rollback, stale-scope guard, and sign-out eviction', async () => {
    const savedCustom = saveCustomMeetingPlaybook({
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp gia hạn bảo trì',
      baseTemplate: 'supplier',
      cues: ['Kiểm tra SLA', 'Chốt chi phí năm'],
      headings: ['Hiện trạng vận hành', 'Phí gia hạn năm tới'],
    });
    expect(savedCustom.ok).toBe(true);
    const customId = savedCustom.ok ? savedCustom.playbook.id : '';

    // Pre-seed meetings.get query so we can verify invalidation.
    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');

    const pendingResolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    testState.setTemplateHandler = async (input) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({
          resolve: () => resolve(input),
          reject,
        });
      });

    const { container, rerender } = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () =>
        container
          .querySelector('[data-testid="scratchpad-template-switcher"]')
          ?.textContent.includes('Playbook riêng: Họp gia hạn bảo trì') === true,
      'switcher mounted with custom playbook',
    );

    const switcher = container.querySelector('[data-testid="scratchpad-template-switcher"]')!;
    expect(switcher.className).toContain('max-md:min-h-11');
    expect(switcher.textContent).toContain('Playbook riêng: Họp gia hạn bảo trì');
    expect(container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain('Tóm tắt chung');
    expect(container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain('tắt AI');

    // 1. Switch to custom playbook -> single-flight lock engages, Checklist + Footer sync immediately.
    await act(async () => {
      selectValue(switcher, `playbook:${customId}`);
    });
    expect(testState.setTemplateCalls).toEqual([{ meetingId: MEETING_ID_A, summaryTemplate: 'supplier' }]);
    expect(switcher.disabled).toBe(true);
    expect(container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe(customId);
    expect(container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain('Họp gia hạn bảo trì');

    // Overlapping switch while in flight is ignored.
    await act(async () => {
      selectValue(switcher, 'template:briefing');
    });
    expect(testState.setTemplateCalls).toHaveLength(1);

    // Resolve first switch -> cache invalidated and switcher re-enabled.
    await act(async () => {
      pendingResolvers.shift()?.resolve();
      await Promise.resolve();
    });
    await waitUntil(() => !switcher.disabled, 'switcher unlocked after success');
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['meetings', 'get', { meetingId: MEETING_ID_A }] }),
    );
    expect(container.querySelector('[data-testid="scratchpad-headings-status"]')?.textContent).toContain('Họp gia hạn bảo trì');

    // Tick cue 0 on custom playbook, then switch to briefing and reject -> rolls back both selection AND ticked cues.
    const cue0 = container.querySelector('[data-testid="record-playbook-cue-0"]');
    expect(cue0).not.toBeNull();
    const cue0Input =
      cue0!.tagName === 'INPUT'
        ? cue0!
        : cue0!.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox') ?? cue0!;
    await act(async () => {
      clickNode(cue0Input);
    });
    expect(container.querySelector('[data-testid="playbook-checklist-progress"]')?.textContent).toBe('1/2');

    // 2. Switch to briefing and reject -> rolls back cleanly to custom playbook + restores ticked cues + displays error banner.
    await act(async () => {
      selectValue(switcher, 'template:briefing');
    });
    expect(testState.setTemplateCalls).toHaveLength(2);
    await act(async () => {
      pendingResolvers.shift()?.reject(new Error('Network down'));
      await Promise.resolve();
    });
    await waitUntil(() => container.querySelector('[data-testid="scratchpad-template-error"]') !== null, 'template error shown');
    expect(switcher.value).toBe(`playbook:${customId}`);
    expect(container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe(customId);
    expect(container.querySelector('[data-testid="playbook-checklist-progress"]')?.textContent).toBe('1/2');

    // 3. Sign-out while setTemplate is in-flight prevents late rejection from restoring the signed-out custom playbook.
    await waitUntil(() => testState.signOutSubscribers.size > 0, 'sign-out subscribed');
    await act(async () => {
      selectValue(switcher, 'template:customer');
    });
    expect(testState.setTemplateCalls).toHaveLength(3);
    await act(async () => {
      for (const cb of Array.from(testState.signOutSubscribers)) cb();
    });
    await act(async () => {
      pendingResolvers.shift()?.reject(new Error('401 after sign-out'));
      await Promise.resolve();
    });
    expect(switcher.textContent).not.toContain('Họp gia hạn bảo trì');
    expect(switcher.value).not.toBe(`playbook:${customId}`);
    expect(container.querySelector('[data-testid="scratchpad-template-error"]')).toBeNull();

    // 4. Stale-scope guard: start switch on MEETING_ID_A, change to MEETING_ID_B before settle -> late rejection ignored.
    await act(async () => {
      selectValue(switcher, 'template:briefing');
    });
    expect(testState.setTemplateCalls).toHaveLength(4);
    testState.meetingId = MEETING_ID_B;
    await rerender(<MeetingRecordPage />, 'vi');
    await act(async () => {
      pendingResolvers.shift()?.reject(new Error('Late stale error'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="scratchpad-template-error"]')).toBeNull();
  });

  it('inserts template/playbook headings non-destructively, announces polite counts, and enforces NOTES_BODY_MAX', async () => {
    const { container } = await mount(<MeetingRecordPage />, 'vi');
    const switcher = container.querySelector('[data-testid="scratchpad-template-switcher"]')!;
    const insertBtn = container.querySelector('[data-testid="scratchpad-insert-headings"]')!;
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const status = container.querySelector('[data-testid="scratchpad-headings-status"]')!;

    expect(insertBtn.className).toContain('min-h-11');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');

    // Switch to BANT playbook and type initial notes containing one heading already (unaccented).
    await act(async () => {
      selectValue(switcher, 'playbook:bant_discovery');
      await Promise.resolve();
    });
    await waitUntil(() => !switcher.disabled, 'bant selected');

    const initialNotes = 'Khách hàng ABC\nBoi canh & nhu cau khach hang\n- Cần 20 user';
    await act(async () => {
      typeTextarea(area, initialNotes);
    });

    // Click "Chèn khung mục": preserves existing notes and adds only the 3 missing headings.
    await act(async () => {
      clickNode(insertBtn);
    });
    expect(area.value.startsWith(initialNotes)).toBe(true);
    expect(area.value).toContain('## Ngân sách & người quyết định\n- ');
    expect(status.textContent).toBe('Đã thêm 3 mục');

    // Second click is idempotent.
    await act(async () => {
      clickNode(insertBtn);
    });
    expect(status.textContent).toBe('Tất cả các mục đã có trong ghi chú');

    // Near NOTES_BODY_MAX -> refuses cleanly with limit feedback without truncating.
    const almostFull = 'a'.repeat(NOTES_BODY_MAX - 5);
    await act(async () => {
      typeTextarea(area, almostFull);
    });
    await act(async () => {
      clickNode(insertBtn);
    });
    expect(area.value).toBe(almostFull);
    expect(container.querySelector('[data-testid="scratchpad-headings-error"]')).not.toBeNull();
  });

  it('provides 44px quick formatting toolbar buttons (- [ ] , - , ## ) and respects Vietnamese IME composition', async () => {
    const { container } = await mount(<MeetingRecordPage />, 'vi');
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const todoBtn = container.querySelector('[data-testid="scratchpad-format-todo"]')!;
    const bulletBtn = container.querySelector('[data-testid="scratchpad-format-bullet"]')!;
    const headingBtn = container.querySelector('[data-testid="scratchpad-format-heading"]')!;

    expect(todoBtn.className).toContain('min-h-11');
    expect(bulletBtn.className).toContain('min-h-11');
    expect(headingBtn.className).toContain('min-h-11');

    await act(async () => {
      typeTextarea(area, 'Gửi hợp đồng');
    });
    Object.assign(area, { selectionStart: 12, selectionEnd: 12, setSelectionRange: vi.fn() });

    await act(async () => {
      clickNode(todoBtn);
    });
    expect(area.value).toBe('- [ ] Gửi hợp đồng');

    await act(async () => {
      clickNode(bulletBtn);
    });
    expect(area.value).toBe('- Gửi hợp đồng');

    Object.assign(area, { selectionStart: area.value.length, selectionEnd: area.value.length });
    await act(async () => {
      clickNode(headingBtn);
    });
    expect(area.value).toBe('- Gửi hợp đồng\n## ');

    // Active Vietnamese IME composition prevents toolbar interference.
    await act(async () => {
      area.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      clickNode(todoBtn);
    });
    expect(area.value).toBe('- Gửi hợp đồng\n## ');
    await act(async () => {
      area.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
    });
  });

  it('shows deterministic auto-save status pill states with 1-click Retry and handles 4H-1 live marker events without NOTES_STALE', async () => {
    let failFirst = true;
    testState.saveHandler = async (input) => {
      if (failFirst) {
        failFirst = false;
        throw new Error('Transient network error');
      }
      testState.notesBody = input.body;
      testState.notesUpdatedAt = '2026-12-25T05:20:00.000Z';
      return { meetingId: input.meetingId, saved: input.body !== '', updatedAt: testState.notesUpdatedAt };
    };

    const { container } = await mount(<MeetingRecordPage />, 'vi');
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const statusPill = container.querySelector('[data-testid="scratchpad-autosave-status"]')!;
    expect(statusPill.getAttribute('role')).toBe('status');
    expect(statusPill.getAttribute('aria-live')).toBe('polite');
    expect(statusPill.getAttribute('data-status')).toBe('idle');

    // Unsaved state after typing.
    await act(async () => {
      typeTextarea(area, 'Ghi chú trực tiếp');
    });
    expect(container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status')).toBe('unsaved');
    expect(container.querySelector('[data-testid="scratchpad-autosave-status"]')?.textContent).toBe('Chưa lưu');

    // First save fails -> error pill + 44px Retry button.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-retry"]') !== null,
      'retry button visible after error',
    );
    const retryBtn = container.querySelector('[data-testid="scratchpad-autosave-retry"]')!;
    expect(retryBtn.className).toContain('min-h-11');
    expect(container.querySelector('[data-testid="scratchpad-autosave-status"]')?.textContent).toBe('Lưu lỗi');

    // Clicking Retry succeeds -> saved pill with HH:mm clock + scratchpad-saved preserved.
    await act(async () => {
      clickNode(retryBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'saved',
      'saved pill shown after retry',
    );
    expect(container.querySelector('[data-testid="scratchpad-autosave-status"]')?.textContent).toMatch(/^Đã lưu · \d{2}:\d{2}$/);
    expect(container.querySelector('[data-testid="scratchpad-saved"]')).not.toBeNull();

    // 4H-1 interop: type unsaved edit, then dispatch live marker event for another meeting (ignored) and active meeting (appended + rebased).
    await act(async () => {
      typeTextarea(area, 'Ghi chú trực tiếp\nThêm dòng mới');
    });
    await act(async () => {
      dispatchWindowCustomEvent(MEETING_LIVE_MARKER_APPENDED_EVENT, {
        meetingId: MEETING_ID_B,
        line: '[01:00] [Quan trọng] Cuộc họp khác',
        updatedAt: '2026-12-25T05:21:00.000Z',
      });
    });
    expect(area.value).not.toContain('Cuộc họp khác');

    await act(async () => {
      dispatchWindowCustomEvent(MEETING_LIVE_MARKER_APPENDED_EVENT, {
        meetingId: MEETING_ID_A,
        line: '[01:15] [Giá/Chốt] Khách chốt gói năm',
        updatedAt: '2026-12-25T05:22:00.000Z',
      });
    });
    expect(area.value).toBe('Ghi chú trực tiếp\nThêm dòng mới\n[01:15] [Giá/Chốt] Khách chốt gói năm');

    // Duplicate event does not append a second copy.
    await act(async () => {
      dispatchWindowCustomEvent(MEETING_LIVE_MARKER_APPENDED_EVENT, {
        meetingId: MEETING_ID_A,
        line: '[01:15] [Giá/Chốt] Khách chốt gói năm',
        updatedAt: '2026-12-25T05:22:00.000Z',
      });
    });
    expect(area.value).toBe('Ghi chú trực tiếp\nThêm dòng mới\n[01:15] [Giá/Chốt] Khách chốt gói năm');

    // Stop flushes with rebased basedOn === '2026-12-25T05:22:00.000Z' (zero NOTES_STALE).
    const stopBtn = container.querySelectorAll('button').find((b) => b.textContent.includes('Dừng và tải lên'))!;
    await act(async () => {
      clickNode(stopBtn);
    });
    await waitUntil(() => testState.saveCalls.length === 3, 'stop flush completed');
    expect(testState.stopCalls).toBe(1);
    expect(testState.saveCalls[2]).toEqual({
      meetingId: MEETING_ID_A,
      body: 'Ghi chú trực tiếp\nThêm dòng mới\n[01:15] [Giá/Chốt] Khách chốt gói năm',
      basedOn: '2026-12-25T05:22:00.000Z',
    });

    // Vy-only policy: no coworker chat buttons anywhere.
    expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });

  it('preserves live switched template across unmount/remount mid-recording and keeps 4E-2 checklist local without extra RPCs', async () => {
    const pendingResolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    testState.setTemplateHandler = async (input) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({
          resolve: () => resolve(input),
          reject,
        });
      });

    const { container } = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => container.querySelector('[data-testid="record-live-playbook-select"]') !== null,
      'checklist select mounted',
    );

    const checklistSelect = container.querySelector('[data-testid="record-live-playbook-select"]')!;
    const switcher = container.querySelector('[data-testid="scratchpad-template-switcher"]')!;

    // 1. Selecting a playbook from MeetingRecordPlaybookChecklist stays client-local (0 RPCs, preserving 4E-2 contract),
    // while header switcher stays truthful to the server template until explicitly switched.
    await act(async () => {
      selectValue(checklistSelect, 'bant_discovery');
    });
    expect(testState.setTemplateCalls).toEqual([]);
    expect(checklistSelect.value).toBe('bant_discovery');
    expect(switcher.value).toBe('template:general');

    // 2. Switching via header switcher calls setTemplate, syncs checklist, and rolls back both on failure.
    await act(async () => {
      selectValue(switcher, 'playbook:weekly_briefing');
    });
    expect(testState.setTemplateCalls).toEqual([{ meetingId: MEETING_ID_A, summaryTemplate: 'briefing' }]);
    expect(switcher.disabled).toBe(true);
    expect(checklistSelect.value).toBe('weekly_briefing');
    await act(async () => {
      pendingResolvers.shift()?.reject(new Error('Switcher RPC failed'));
      await Promise.resolve();
    });
    await waitUntil(() => container.querySelector('[data-testid="scratchpad-template-error"]') !== null, 'switcher error shown');
    expect(switcher.value).toBe('template:general');
    expect(checklistSelect.value).toBe('bant_discovery');

    // 3. Switch to template:supplier, resolve, then unmount and remount mid-recording -> template persists cleanly.
    await act(async () => {
      selectValue(switcher, 'template:supplier');
    });
    expect(testState.setTemplateCalls).toHaveLength(2);
    expect(testState.setTemplateCalls[1]).toEqual({ meetingId: MEETING_ID_A, summaryTemplate: 'supplier' });
    await act(async () => {
      pendingResolvers.shift()?.resolve();
      await Promise.resolve();
    });
    await waitUntil(() => !switcher.disabled, 'supplier switch resolved');

    await domHarness.teardownScopedDom();
    const remounted = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => remounted.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value === 'template:supplier',
      'supplier template restored after remount',
    );
    expect(remounted.container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain(
      'Nhà cung cấp',
    );
  });

  it('reconciles auto-save status pill across Stop flush recovery, flush failure + Retry, and flush NOTES_STALE reload', async () => {
    let mode: 'fail-net' | 'ok' | 'fail-stale' = 'fail-net';
    testState.saveHandler = async (input) => {
      if (mode === 'fail-net') {
        throw new Error('Temporary offline');
      }
      if (mode === 'fail-stale') {
        const err = new Error('Stale notes') as Error & { code?: string };
        err.code = 'NOTES_STALE';
        throw err;
      }
      testState.notesBody = input.body;
      testState.notesUpdatedAt = '2026-12-25T05:25:00.000Z';
      return { meetingId: input.meetingId, saved: input.body !== '', updatedAt: testState.notesUpdatedAt };
    };

    const { container } = await mount(<MeetingRecordPage />, 'vi');
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const stopBtn = container.querySelectorAll('button').find((b) => b.textContent.includes('Dừng và tải lên'))!;

    // 1. Autosave fails -> pill is error; then Stop flush succeeds -> clears save.error and transitions pill to saved.
    await act(async () => {
      typeTextarea(area, 'Ghi chú cần lưu');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'error',
      'error pill after manual save fail',
    );

    mode = 'ok';
    await act(async () => {
      clickNode(stopBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'saved',
      'saved pill after Stop flush succeeds',
    );
    expect(container.querySelector('[data-testid="scratchpad-autosave-retry"]')).toBeNull();

    // 2. Stop flush fails with network error -> pill shows error + Retry button recovers cleanly.
    mode = 'fail-net';
    await act(async () => {
      typeTextarea(area, 'Ghi chú lần 2');
    });
    await act(async () => {
      clickNode(stopBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'error',
      'error pill after Stop flush failure',
    );
    expect(container.querySelector('[data-testid="scratchpad-autosave-retry"]')).not.toBeNull();

    mode = 'ok';
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-autosave-retry"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'saved',
      'saved pill after retry',
    );

    // 3. Stop flush fails with NOTES_STALE -> pill shows stale + reload button appears.
    mode = 'fail-stale';
    await act(async () => {
      typeTextarea(area, 'Ghi chú xung đột');
    });
    await act(async () => {
      clickNode(stopBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'stale',
      'stale pill after Stop flush NOTES_STALE',
    );
    expect(container.querySelector('[data-testid="scratchpad-reload-latest"]')).not.toBeNull();

    // 4. Reload, fail save on a dirty edit, revert text back to saved body, then click Retry -> clears error cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-reload-latest"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-reload-latest"]') === null,
      'stale cleared after reload',
    );
    mode = 'fail-net';
    const savedBeforeEdit = area.value;
    await act(async () => {
      typeTextarea(area, `${savedBeforeEdit}\nDòng thử lỗi`);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') === 'error',
      'error pill after manual save fail before revert',
    );
    await act(async () => {
      typeTextarea(area, savedBeforeEdit);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-autosave-retry"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-autosave-status"]')?.getAttribute('data-status') !== 'error',
      'retry clears error after reverting text to saved body',
    );
  });

  it('handles recording-end reset, pre-record custom playbook creation, repeated Heading clicks without caret jump, and unmount-then-reject rollback', async () => {
    // 1. Pre-record Studio creates a custom playbook while idle -> starting recording exposes it in switcher & checklist.
    testState.phase = 'idle';
    testState.meetingId = null;
    const { container, rerender } = await mount(<MeetingRecordPage />, 'vi');

    const created = saveCustomMeetingPlaybook({
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp triển khai ERP',
      baseTemplate: 'customer',
      cues: ['Chốt phạm vi', 'Chốt tiến độ'],
      headings: ['Phạm vi triển khai', 'Mốc bàn giao'],
    });
    expect(created.ok).toBe(true);
    const createdId = created.ok ? created.playbook.id : '';

    testState.phase = 'recording';
    testState.meetingId = MEETING_ID_A;
    await rerender(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () =>
        container
          .querySelector('[data-testid="scratchpad-template-switcher"]')
          ?.textContent.includes('Playbook riêng: Họp triển khai ERP') === true,
      'newly created custom playbook visible after recording starts',
    );

    const headerSwitcher = container.querySelector('[data-testid="scratchpad-template-switcher"]')!;
    await act(async () => {
      selectValue(headerSwitcher, `playbook:${createdId}`);
      await Promise.resolve();
    });
    expect(testState.setTemplateCalls).toEqual([{ meetingId: MEETING_ID_A, summaryTemplate: 'customer' }]);
    expect(headerSwitcher.value).toBe(`playbook:${createdId}`);
    expect(container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe(createdId);

    // 2. Recording ends (e.g. upload failure returns to idle), then next recording starts -> both template & playbook reset consistently.
    testState.phase = 'idle';
    testState.meetingId = null;
    await rerender(<MeetingRecordPage />, 'vi');

    testState.phase = 'recording';
    testState.meetingId = MEETING_ID_B;
    await rerender(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-template-switcher"]') !== null,
      'second recording mounted',
    );
    expect(container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value).toBe('template:general');
    expect(container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe('');

    // 3. Repeated Heading click on empty "## " does not leave a stale pendingCursorRef that jumps caret on next keystroke.
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    const setSelectionRangeSpy = vi.fn();
    Object.assign(area, { selectionStart: 0, selectionEnd: 0, setSelectionRange: setSelectionRangeSpy });
    const headingBtn = container.querySelector('[data-testid="scratchpad-format-heading"]')!;
    await act(async () => {
      clickNode(headingBtn);
    });
    expect(area.value).toBe('## ');
    Object.assign(area, { selectionStart: 3, selectionEnd: 3 });
    setSelectionRangeSpy.mockClear();
    await act(async () => {
      clickNode(headingBtn);
    });
    expect(area.value).toBe('## ');
    expect(setSelectionRangeSpy).toHaveBeenCalledWith(3, 3);
    setSelectionRangeSpy.mockClear();
    await act(async () => {
      typeTextarea(area, '## A');
    });
    expect(setSelectionRangeSpy).not.toHaveBeenCalled();

    // 4. Unmount while setTemplate is in flight, then reject -> remount hydrates rolled-back 'general' template.
    let rejectInFlight: ((err: Error) => void) | null = null;
    testState.setTemplateHandler = async () =>
      new Promise((_resolve, reject) => {
        rejectInFlight = reject;
      });
    const switcher = container.querySelector('[data-testid="scratchpad-template-switcher"]')!;
    await act(async () => {
      selectValue(switcher, 'template:supplier');
    });
    expect(rejectInFlight).not.toBeNull();
    await domHarness.teardownScopedDom();
    await act(async () => {
      rejectInFlight?.(new Error('Failed after unmount'));
      await Promise.resolve();
    });

    const remounted = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => remounted.container.querySelector('[data-testid="scratchpad-template-switcher"]') !== null,
      'remounted after failed in-flight switch',
    );
    expect(remounted.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value).toBe(
      'template:general',
    );

    // 5. Remount-then-reject with a playbook: switch to playbook:bant_discovery, unmount, remount while pending,
    // then reject -> newly mounted page rolls back BOTH template AND playbook atomically.
    let rejectAfterRemount: ((err: Error) => void) | null = null;
    testState.setTemplateHandler = async () =>
      new Promise((_resolve, reject) => {
        rejectAfterRemount = reject;
      });
    await act(async () => {
      selectValue(
        remounted.container.querySelector('[data-testid="scratchpad-template-switcher"]'),
        'playbook:bant_discovery',
      );
    });
    expect(rejectAfterRemount).not.toBeNull();
    await domHarness.teardownScopedDom();

    const remountedWhilePending = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () =>
        remountedWhilePending.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value ===
        'playbook:bant_discovery',
      'optimistic bant_discovery visible after remount while still pending',
    );
    expect(remountedWhilePending.container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe(
      'bant_discovery',
    );
    await act(async () => {
      rejectAfterRemount?.(new Error('Failed after remount'));
      await Promise.resolve();
    });
    await waitUntil(
      () =>
        remountedWhilePending.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value ===
        'template:general',
      'newly mounted page rolled back template after in-flight rejection',
    );
    expect(remountedWhilePending.container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe('');
    expect(remountedWhilePending.container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain(
      'Tóm tắt chung',
    );

    // 6. Switch to playbook while meetings.get is cached as 'general', unmount, resolve with delayed refetch,
    // and remount -> cached meetings.get patched to 'customer', so playbook is preserved instead of wiped.
    let resolveDelayedRefetch: (() => void) | null = null;
    let getCalls = 0;
    testState.meetingsGetHandler = async () => {
      getCalls += 1;
      if (getCalls === 1) {
        return { id: MEETING_ID_B, summaryTemplate: 'general' };
      }
      return new Promise((resolve) => {
        resolveDelayedRefetch = () => resolve({ id: MEETING_ID_B, summaryTemplate: 'customer' });
      });
    };
    testState.setTemplateHandler = null;
    testState.queryClient.removeQueries({ queryKey: ['meetings', 'get'] });
    await domHarness.teardownScopedDom();
    const seededMount = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(() => getCalls === 1, 'initial meetings.get cached as general');

    let resolveSwitchUnmounted: (() => void) | null = null;
    testState.setTemplateHandler = async (input) =>
      new Promise((resolve) => {
        resolveSwitchUnmounted = () => resolve(input);
      });
    await act(async () => {
      selectValue(
        seededMount.container.querySelector('[data-testid="scratchpad-template-switcher"]'),
        'playbook:bant_discovery',
      );
    });
    expect(resolveSwitchUnmounted).not.toBeNull();
    await domHarness.teardownScopedDom();

    // Resolve setTemplate while unmounted, then remount while refetch is still delayed.
    await act(async () => {
      resolveSwitchUnmounted?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    const afterConfirmedRemount = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () =>
        afterConfirmedRemount.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value ===
        'playbook:bant_discovery',
      'confirmed playbook preserved after remount with delayed refetch',
    );
    expect(afterConfirmedRemount.container.querySelector('[data-testid="record-live-playbook-select"]')?.value).toBe(
      'bant_discovery',
    );
    expect(afterConfirmedRemount.container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain(
      'Khám nhu cầu bán hàng (BANT)',
    );
    await act(async () => {
      resolveDelayedRefetch?.();
      await Promise.resolve();
    });
    expect(afterConfirmedRemount.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value).toBe(
      'playbook:bant_discovery',
    );
  });

  it('hydrates server summaryTemplate, queues overlapping 4H-1 marker with previousUpdatedAt until save settles, and inserts localized EN built-in headings', async () => {
    // 1. Server hydration via meetings.get (e.g. left during starting or changed template on meeting page) + EN built-in headings.
    testState.serverSummaryTemplate = 'briefing';
    const { container, rerender } = await mount(<MeetingRecordPage />, 'en');
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value === 'template:briefing',
      'hydrated briefing from meetings.get',
    );
    const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-insert-headings"]'));
    });
    expect(area.value).toContain('## Results since the last meeting\n- ');
    expect(area.value).toContain('## Problems and blockers\n- ');

    // 2. Concurrent 4H-1 marker event carrying previousUpdatedAt === T1 arrives while T0 -> T1 save is in flight
    // AND Stop transitions phase -> 'uploading' (unmounting LiveScratchpad as in production) BEFORE the slow save settles!
    let resolveSlowSave: (() => void) | null = null;
    testState.saveHandler = async (input) =>
      new Promise((resolve) => {
        resolveSlowSave = () => {
          testState.notesBody = input.body;
          testState.notesUpdatedAt = '2026-12-25T05:30:00.000Z';
          resolve({ meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T05:30:00.000Z' });
        };
      });

    await act(async () => {
      typeTextarea(area, 'Live note draft');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
    });
    await waitUntil(() => resolveSlowSave !== null, 'slow save in flight');

    // User keeps typing locally while T0 -> T1 save is in flight, marker arrives with previousUpdatedAt = T1,
    // AND Stop transitions phase to 'uploading' (unmounting LiveScratchpad) while both save and marker are still pending!
    const stopBtn = container.querySelectorAll('button').find((b) => b.textContent.includes('Stop and upload'))!;
    await act(async () => {
      typeTextarea(area, 'Live note draft\nUnsaved local line');
      dispatchWindowCustomEvent(MEETING_LIVE_MARKER_APPENDED_EVENT, {
        meetingId: MEETING_ID_A,
        line: '[02:30] [Decision] Approve annual plan',
        previousUpdatedAt: '2026-12-25T05:30:00.000Z',
        updatedAt: '2026-12-25T05:31:00.000Z',
      });
      testState.saveHandler = null;
      clickNode(stopBtn);
    });
    // Transition phase -> 'uploading' so LiveScratchpad unmounts before T0 -> T1 save resolves (matching production Stop).
    testState.phase = 'uploading';
    await rerender(<MeetingRecordPage />, 'en');
    expect(container.querySelector('[data-testid="record-scratchpad"]')).toBeNull();

    // Now T0 -> T1 save settles while unmounted -> flush still drains queued marker against T1 -> T2 and sends T2!
    await act(async () => {
      resolveSlowSave?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.saveCalls.length === 2, 'unmounted Stop flush sent follow-up save with rebased T2');
    expect(testState.saveCalls[1]).toEqual({
      meetingId: MEETING_ID_A,
      body: 'Live note draft\nUnsaved local line\n[02:30] [Decision] Approve annual plan',
      basedOn: '2026-12-25T05:31:00.000Z',
    });

    // 3. Variant without marker: navigate away (full page unmount) while an autosave is in flight after typing more
    // -> final unmount flush carries full text and settled T1 stamp (zero NOTES_STALE data loss).
    testState.phase = 'recording';
    testState.meetingId = MEETING_ID_B;
    testState.notesBody = '';
    testState.notesUpdatedAt = null;
    testState.saveCalls = [];
    let resolveSlowSaveNoMarker: (() => void) | null = null;
    testState.saveHandler = async (input) =>
      new Promise((resolve) => {
        resolveSlowSaveNoMarker = () => {
          testState.notesBody = input.body;
          testState.notesUpdatedAt = '2026-12-25T05:35:00.000Z';
          resolve({ meetingId: input.meetingId, saved: true, updatedAt: '2026-12-25T05:35:00.000Z' });
        };
      });
    await domHarness.teardownScopedDom();
    const leaveMount = await mount(<MeetingRecordPage />, 'en');
    const leaveArea = leaveMount.container.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      typeTextarea(leaveArea, 'First paragraph');
    });
    await act(async () => {
      clickNode(leaveMount.container.querySelector('[data-testid="scratchpad-save"]'));
    });
    await waitUntil(() => resolveSlowSaveNoMarker !== null, 'slow save without marker in flight');
    await act(async () => {
      typeTextarea(leaveArea, 'First paragraph\nTyped right before leaving');
    });
    testState.saveHandler = null;
    // Unmount entire page before the in-flight save settles.
    await domHarness.teardownScopedDom();
    await act(async () => {
      resolveSlowSaveNoMarker?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.saveCalls.length === 2, 'unmount flush sent follow-up save with settled T1');
    expect(testState.saveCalls[1]).toEqual({
      meetingId: MEETING_ID_B,
      body: 'First paragraph\nTyped right before leaving',
      basedOn: '2026-12-25T05:35:00.000Z',
    });
  });

  it('clears mismatched pre-record playbook when template changes before Start and shows org custom template when set on server', async () => {
    // 1. Pre-record: pick BANT playbook (base customer), then change #record-template to briefing -> start recording.
    testState.phase = 'idle';
    testState.meetingId = null;
    const { container, rerender } = await mount(<MeetingRecordPage />, 'vi');

    const playbookPicker = container.querySelector('[data-testid="record-playbook-select"]')!;
    const templateSelect = container.querySelector('#record-template')!;
    await act(async () => {
      selectValue(playbookPicker, 'bant_discovery');
    });
    expect(templateSelect.value).toBe('customer');

    await act(async () => {
      selectValue(templateSelect, 'briefing');
    });
    expect(templateSelect.value).toBe('briefing');
    expect(playbookPicker.value).toBe('');

    testState.phase = 'recording';
    testState.meetingId = MEETING_ID_A;
    await rerender(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => container.querySelector('[data-testid="scratchpad-template-switcher"]') !== null,
      'switcher mounted after start',
    );
    expect(container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value).toBe('template:briefing');
    expect(container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain('Họp giao ban');

    // 2. Server-side org custom template ('custom') surfaces explicitly with its org name & inserts its sections.
    testState.meetingsGetHandler = async () => ({
      id: MEETING_ID_A,
      summaryTemplate: 'custom',
      minutesTemplate: {
        name: 'Họp Ban Giám đốc',
        sections: [
          { key: 'kpi', title: 'Tổng kết KPI tháng', hint: 'KPI summary' },
          { key: 'risks', title: 'Rủi ro cần xử lý', hint: 'Risks' },
        ],
      },
    });
    testState.queryClient.clear();
    await domHarness.teardownScopedDom();
    const customMount = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => customMount.container.querySelector('[data-testid="scratchpad-template-switcher"]')?.value === 'custom',
      'org custom template reflected in switcher',
    );
    expect(customMount.container.querySelector('[data-testid="scratchpad-handoff-footer"]')?.textContent).toContain(
      'Họp Ban Giám đốc',
    );
    const customArea = customMount.container.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      clickNode(customMount.container.querySelector('[data-testid="scratchpad-insert-headings"]'));
    });
    expect(customArea.value).toContain('## Tổng kết KPI tháng\n- ');
    expect(customArea.value).toContain('## Rủi ro cần xử lý\n- ');
  });
});
