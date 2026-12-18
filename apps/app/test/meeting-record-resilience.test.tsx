// SPDX-License-Identifier: AGPL-3.0-only
// Resilience of the record screen (#9978): one meeting per Upload however fast it is clicked, upload state that never
// crosses orgs, a recoverable list that only shows the current org's recordings, a Discard that fails cleanly, and a
// scratchpad Stop flush that neither duplicates an autosave nor leaves the draft on an old stamp.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000009978';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Meta = { id: string; title: string; elapsedMs: number; updatedAt: number };

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'org-a',
  phase: 'idle' as 'idle' | 'recording',
  meetingId: null as string | null,
  navigate: null as unknown as (opts: unknown) => void,
  createCalls: [] as string[],
  createImpl: null as null | ((slug: string) => Promise<{ meetingId: string }>),
  uploadCalls: [] as Array<{ meetingId: string; kind: string }>,
  uploadImpl: null as null | ((meetingId: string, kind: string) => Promise<void>),
  listImpl: null as null | ((scope: string) => Promise<Meta[]>),
  removeImpl: null as null | ((id: string) => Promise<void>),
  saveCalls: [] as Array<{ body: string; basedOn?: string | null }>,
  saveImpl: null as null | ((input: { body: string; basedOn?: string | null }) => Promise<{ saved: boolean; updatedAt: string }>),
  notesBody: '',
  notesUpdatedAt: null as string | null,
  stopCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: state.slug }),
    useSearch: () => ({}),
    useNavigate: () => state.navigate,
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'] }),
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

vi.mock('../src/lib/recording-controller.ts', () => {
  let cached = { phase: state.phase, error: null, busyId: null, withVideo: false, slug: 'org-a', meetingId: state.meetingId, stream: null };
  return {
    getRecorderSnapshot: () => {
      if (cached.phase !== state.phase || cached.meetingId !== state.meetingId) {
        cached = { phase: state.phase, error: null, busyId: null, withVideo: false, slug: 'org-a', meetingId: state.meetingId, stream: null };
      }
      return cached;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 65_000,
    isOwnRecording: () => false,
    clearRecorderError: () => undefined,
    startRecording: async () => undefined,
    pauseOrResume: () => undefined,
    stop: () => {
      state.stopCalls += 1;
    },
    uploadRecording: async () => undefined,
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: (scope: string) => (state.listImpl ? state.listImpl(scope) : Promise.resolve([])),
      chunks: async () => [],
      remove: (id: string) => (state.removeImpl ? state.removeImpl(id) : Promise.resolve()),
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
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
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: 'standard' };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'org.get') return { id: 'o1', name: 'Org', slug: state.slug, role: 'owner', permissions: [], members: [] };
                if (route === 'meetings.agenda.list') return { enabled: true, events: [] };
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: MEETING_ID, body: state.notesBody, updatedAt: state.notesUpdatedAt };
                }
                if (route === 'meetings.series.openItems') return { inSeries: false, previous: null, items: [] };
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
            if (route === 'meetings.create') {
              state.createCalls.push(state.slug);
              if (state.createImpl) return state.createImpl(state.slug);
              return { meetingId: `meeting-${state.slug}-${state.createCalls.length}` };
            }
            if (route === 'meetings.results.notesSave') {
              const call = { body: String(input.body ?? ''), basedOn: (input.basedOn as string | null | undefined) ?? null };
              state.saveCalls.push(call);
              const done = state.saveImpl
                ? await state.saveImpl(call)
                : { saved: call.body !== '', updatedAt: `2026-12-19T02:00:0${state.saveCalls.length}.000Z` };
              state.notesBody = call.body;
              state.notesUpdatedAt = done.updatedAt;
              return { meetingId: MEETING_ID, ...done };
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
    uploadMeetingMedia: (meetingId: string, kind: string) => {
      state.uploadCalls.push({ meetingId, kind });
      return state.uploadImpl ? state.uploadImpl(meetingId, kind) : Promise.resolve();
    },
    assembleLivePieces: () => undefined,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInto(node: FakeDomNode, value: string): void {
  // React only routes `input` events of text-like inputs to onChange; the fake DOM leaves an untyped input's type empty.
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('missing node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function settle(turns = 10): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 1));
  });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await settle(1);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('MeetingRecordPage resilience (#9978)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.slug = 'org-a';
    state.phase = 'idle';
    state.meetingId = null;
    state.navigate = vi.fn();
    state.createCalls = [];
    state.createImpl = null;
    state.uploadCalls = [];
    state.uploadImpl = null;
    state.listImpl = null;
    state.removeImpl = null;
    state.saveCalls = [];
    state.saveImpl = null;
    state.notesBody = '';
    state.notesUpdatedAt = null;
    state.stopCalls = 0;
    setActiveLocale('vi');
    setOrgModules(['kernel', 'meetings']);
    vi.stubGlobal('indexedDB', {});
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    vi.unstubAllGlobals();
  });

  async function mount() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const tree = () => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingRecordPage />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(tree());
    });
    await settle();
    return {
      container,
      rerender: async () => {
        await act(async () => {
          root.render(tree());
        });
        await settle();
      },
    };
  }

  async function prepareUpload(container: FakeDomNode, title = 'Họp khách') {
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]'));
    });
    const titleInput = container.querySelector('#record-title')!;
    if (!titleInput.disabled) {
      await act(async () => {
        typeInto(titleInput, title);
      });
    }
    const fileInput = container.querySelector('[data-testid="record-upload-audio"]')!;
    (fileInput as unknown as { files: File[] }).files = [new File(['audio'], 'call.m4a', { type: 'audio/mp4' })];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    const submit = container.querySelector('[data-testid="record-upload-submit"]')!;
    expect(submit.disabled).toBe(false);
    return submit;
  }

  it('creates one meeting on a rapid double click of Upload and opens it', async () => {
    const created = deferred<{ meetingId: string }>();
    state.createImpl = () => created.promise;
    const { container } = await mount();
    const submit = await prepareUpload(container);

    await act(async () => {
      clickNode(submit);
      clickNode(submit);
    });
    created.resolve({ meetingId: 'meeting-a' });
    await waitUntil(() => (state.navigate as ReturnType<typeof vi.fn>).mock.calls.length === 1, 'navigate after upload');

    expect(state.createCalls).toEqual(['org-a']);
    expect(state.uploadCalls).toEqual([{ meetingId: 'meeting-a', kind: 'audio' }]);
    expect((state.navigate as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual({
      to: '/$slug/meetings/$id',
      params: { slug: 'org-a', id: 'meeting-a' },
    });
  });

  it('never reuses the meeting a failed upload created in another org', async () => {
    let failNext = true;
    state.uploadImpl = async () => {
      if (failNext) {
        failNext = false;
        throw new Error('network down');
      }
    };
    const { container, rerender } = await mount();
    const submit = await prepareUpload(container);
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => state.uploadCalls.length === 1 && !container.querySelector('[data-testid="record-upload-submit"]')!.disabled, 'first upload failed');
    expect(state.uploadCalls[0]).toEqual({ meetingId: 'meeting-org-a-1', kind: 'audio' });
    expect(container.querySelector('#record-title')!.disabled).toBe(true);

    state.slug = 'org-b';
    await rerender();
    expect(container.querySelector('#record-title')!.disabled).toBe(false);
    expect(container.querySelector('[data-testid="record-upload-submit"]')!.disabled).toBe(true);

    const submitB = await prepareUpload(container, 'Họp org B');
    await act(async () => {
      clickNode(submitB);
    });
    await waitUntil(() => (state.navigate as ReturnType<typeof vi.fn>).mock.calls.length === 1, 'org-b upload navigates');

    expect(state.createCalls).toEqual(['org-a', 'org-b']);
    expect(state.uploadCalls[1]).toEqual({ meetingId: 'meeting-org-b-2', kind: 'audio' });
    expect((state.navigate as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual({
      to: '/$slug/meetings/$id',
      params: { slug: 'org-b', id: 'meeting-org-b-2' },
    });
  });

  it('does not navigate when the screen is left mid-upload', async () => {
    const media = deferred<void>();
    state.uploadImpl = () => media.promise;
    const { container } = await mount();
    const submit = await prepareUpload(container);
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => state.uploadCalls.length === 1, 'upload started');
    await domHarness.teardownScopedDom();

    media.resolve();
    for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 1));
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('keeps the recoverable list to the current org and clears it when the scope is gone', async () => {
    const slowA = deferred<Meta[]>();
    let firstA = true;
    let slowARequested = false;
    state.listImpl = (scope) => {
      if (scope === 'org-a:u1') {
        if (firstA) {
          firstA = false;
          slowARequested = true;
          return slowA.promise;
        }
        return Promise.resolve([{ id: 'rec-a', title: 'Ghi âm org A', elapsedMs: 1_000, updatedAt: 0 }]);
      }
      return Promise.resolve([{ id: 'rec-b', title: 'Ghi âm org B', elapsedMs: 2_000, updatedAt: 0 }]);
    };
    const { container, rerender } = await mount();
    await waitUntil(() => slowARequested, 'org-a list requested');

    state.slug = 'org-b';
    await rerender();
    await waitUntil(() => container.textContent.includes('Ghi âm org B'), 'org-b recoverable shown');

    slowA.resolve([{ id: 'rec-a', title: 'Ghi âm org A', elapsedMs: 1_000, updatedAt: 0 }]);
    await settle();
    expect(container.textContent).toContain('Ghi âm org B');
    expect(container.textContent).not.toContain('Ghi âm org A');

    await act(async () => {
      state.queryClient.setQueryData(['me', 'get'], { userId: null });
    });
    await settle();
    expect(container.textContent).not.toContain('Ghi âm org B');
  });

  it('shows an error instead of an unhandled rejection when Discard fails', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      state.listImpl = async () => [{ id: 'rec-a', title: 'Ghi âm hỏng', elapsedMs: 1_000, updatedAt: 0 }];
      state.removeImpl = async () => {
        throw new Error('Không xoá được bản ghi');
      };
      const { container } = await mount();
      await waitUntil(() => container.textContent.includes('Ghi âm hỏng'), 'recoverable shown');
      const alertsBefore = container.querySelectorAll('[role="alert"]').length;

      await act(async () => {
        clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
      });
      await settle();
      expect(container.textContent).toContain('Ghi âm hỏng');
      expect(container.querySelector('[data-testid="record-recover-discard-rec-a"]')!.disabled).toBe(false);
      expect(unhandled).toEqual([]);
      expect(container.querySelectorAll('[role="alert"]').length).toBe(alertsBefore + 1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  describe('live scratchpad', () => {
    beforeEach(() => {
      state.phase = 'recording';
      state.meetingId = MEETING_ID;
    });

    const stopButton = (container: FakeDomNode) =>
      container.querySelectorAll('button').find((b) => b.textContent.includes('Dừng và tải lên'));

    it('sends one notesSave when Stop flushes the same body an autosave already sends', async () => {
      const inFlight = deferred<{ saved: boolean; updatedAt: string }>();
      state.saveImpl = () => inFlight.promise;
      const { container } = await mount();
      const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
      await act(async () => {
        typeInto(area, 'Chốt giá 10 triệu');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
      });
      await waitUntil(() => state.saveCalls.length === 1, 'autosave in flight');

      await act(async () => {
        clickNode(stopButton(container));
      });
      expect(state.stopCalls).toBe(1);
      inFlight.resolve({ saved: true, updatedAt: '2026-12-19T02:00:01.000Z' });
      await settle();
      expect(state.saveCalls).toEqual([{ body: 'Chốt giá 10 triệu', basedOn: null }]);
    });

    it('builds the next save on the stamp the Stop flush got back', async () => {
      const { container } = await mount();
      const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
      await act(async () => {
        typeInto(area, 'Ý một');
      });
      await act(async () => {
        clickNode(stopButton(container));
      });
      await waitUntil(() => state.saveCalls.length === 1, 'flush saved');
      await settle();
      const firstStamp = state.notesUpdatedAt;
      expect(firstStamp).toBe('2026-12-19T02:00:01.000Z');

      await act(async () => {
        typeInto(area, 'Ý một\nÝ hai');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
      });
      await waitUntil(() => state.saveCalls.length === 2, 'second save');
      expect(state.saveCalls[1]).toEqual({ body: 'Ý một\nÝ hai', basedOn: firstStamp });
    });

    it('disables Save while the notes are stale', async () => {
      state.saveImpl = async () => {
        throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
      };
      const { container } = await mount();
      const area = container.querySelector('[data-testid="scratchpad-textarea"]')!;
      await act(async () => {
        typeInto(area, 'Bản nháp cũ');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="scratchpad-save"]'));
      });
      await waitUntil(() => container.querySelector('[data-testid="scratchpad-reload-latest"]') !== null, 'stale reload shown');
      expect(container.querySelector('[data-testid="scratchpad-save"]')!.disabled).toBe(true);
    });
  });
});
