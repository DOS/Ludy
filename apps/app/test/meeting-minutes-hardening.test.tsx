// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingMinutesPage (#10979):
// [slug, id] epoch fencing and state resets, synchronous savingRef/reloadingRef/copyingRef locks,
// targeted meetings.get + meetings.list invalidation, canceled requestAnimationFrame focus callback,
// Vietnamese NFD->NFC place sanitization/bounds/dirty checks, stale error clearing on edit,
// translated versions error + retry UI, unknown target language label fallback, 44 px phone touch targets,
// and safe window.print() guarding.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEETING_PLACE_MAX, type MeetingResults, type MinutesVersion } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

type QueueEntry = { value: unknown } | { error: unknown } | { deferred: Deferred<unknown> };

const MEETING_A = '00000000-0000-4000-8000-000000010979';
const MEETING_B = '00000000-0000-4000-8000-000000010980';
const USER_REC = '11111111-1111-4111-8111-111111111111';
const USER_LAN = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  routeParams: { slug: 'org-a', id: '00000000-0000-4000-8000-000000010979' },
  rpcCalls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  queryFetches: [] as Array<{ route: string; meetingId: string | undefined }>,
  callQueue: {} as Record<string, QueueEntry[]>,
  queryQueue: {} as Record<string, QueueEntry[]>,
  invalidatedKeys: [] as unknown[][],
  copyCalls: [] as string[],
  copyHandler: null as ((text: string) => Promise<boolean>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const origInvalidate = state.client.invalidateQueries.bind(state.client);
  state.client.invalidateQueries = ((filters?: { queryKey?: unknown[] }, options?: unknown) => {
    if (filters?.queryKey) {
      state.invalidatedKeys.push([...filters.queryKey]);
    }
    return origInvalidate(filters as Parameters<typeof origInvalidate>[0], options as Parameters<typeof origInvalidate>[1]);
  }) as typeof state.client.invalidateQueries;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const route = path.join('.');
            const meetingId = opts?.input?.meetingId;
            const queryKey = meetingId ? [...path, meetingId] : path;
            return {
              queryKey,
              queryFn: async () => {
                state.queryFetches.push({ route, meetingId });
                const next = state.queryQueue[route]?.shift();
                if (next && 'deferred' in next) return next.deferred.promise;
                if (next && 'error' in next) throw next.error;
                if (next && 'value' in next) return next.value;
                const cached = state.client.getQueryData(queryKey) ?? state.client.getQueryData(path);
                if (cached !== undefined) return cached;
                throw new Error(`not fetched: ${route}`);
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            return meetingId ? [...path, meetingId] : path;
          };
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push({ route, input });
            const next = state.callQueue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            return { meetingId: input.meetingId, place: input.place ?? null };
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

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
      h('a', { href: to ?? '#', ...rest }, children),
    useNavigate: () => vi.fn(),
    useParams: () => state.routeParams,
  };
});

vi.mock('../src/components/meeting-minutes-docx.tsx', () => ({
  MinutesDocxButton: () => null,
}));

vi.mock('../src/components/meeting-minutes-sign-handoff.tsx', () => ({
  canCreateMeetingMinutesEnvelope: () => false,
  MeetingMinutesSignHandoff: () => null,
}));

vi.mock('../src/components/meeting-quick-share.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/meeting-quick-share.tsx')>();
  return {
    ...actual,
    MeetingQuickShareTrigger: () => null,
  };
});

vi.mock('../src/lib/open-actions-filters.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/open-actions-filters.ts')>();
  return {
    ...actual,
    copyPlainText: (text: string) => {
      state.copyCalls.push(text);
      return state.copyHandler ? state.copyHandler(text) : Promise.resolve(true);
    },
  };
});

vi.mock('../src/lib/print.ts', () => ({
  usePrintInLight: () => undefined,
}));

vi.mock('../src/lib/screen-title.ts', () => ({
  useScreenTitle: () => undefined,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingMinutesPage, editPlace, placeSaveInput, sanitizePlace } = await import('../src/routes/meeting-minutes.tsx');

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected input field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function makeMeeting(opts: {
  id?: string | undefined;
  title?: string | undefined;
  place?: string | null | undefined;
  updatedAt?: string | undefined;
  isRecorder?: boolean | undefined;
}) {
  return {
    id: opts.id ?? MEETING_A,
    title: opts.title ?? 'Họp giao ban tuần',
    startedAt: '2026-12-20T02:00:00.000Z',
    createdAt: '2026-12-20T01:55:00.000Z',
    endedAt: '2026-12-20T03:00:00.000Z',
    updatedAt: opts.updatedAt ?? '2026-12-20T03:05:00.000000Z',
    place: opts.place ?? null,
    recorderUserId: USER_REC,
    readers: [USER_LAN],
    visibility: 'attendees' as const,
    summaryTemplate: 'general' as const,
    minutesTemplate: null,
    isRecorder: opts.isRecorder ?? true,
    language: 'vi' as const,
  };
}

function makePublishedResults(meetingId = MEETING_A, isRecorder = true): MeetingResults {
  return {
    meetingId,
    isRecorder,
    draft: null,
    published: {
      id: `res-${meetingId}`,
      feature: 'manual',
      stage: 'published',
      summary: 'Thống nhất kế hoạch quý mới.',
      decisions: ['Giữ nguyên tiến độ bàn giao'],
      tainted: false,
    },
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

function makeVersion(language: string, summary: string): MinutesVersion {
  return {
    language: language as MinutesVersion['language'],
    publishedAt: '2026-12-20T03:10:00.000Z',
    segments: [{ key: 'summary', text: summary }],
  };
}

function seedMeeting(opts: {
  slug?: string | undefined;
  meetingId?: string | undefined;
  place?: string | null | undefined;
  updatedAt?: string | undefined;
  isRecorder?: boolean | undefined;
  versions?: MinutesVersion[] | undefined;
  skipVersionsSeed?: boolean | undefined;
  orgName?: string | undefined;
}) {
  const slug = opts.slug ?? 'org-a';
  const meetingId = opts.meetingId ?? MEETING_A;
  const isRecorder = opts.isRecorder ?? true;
  state.routeParams = { slug, id: meetingId };
  state.client.setQueryData(
    ['meetings', 'get', meetingId],
    makeMeeting({ id: meetingId, place: opts.place ?? null, updatedAt: opts.updatedAt, isRecorder }),
  );
  state.client.setQueryData(['meetings', 'results', 'get', meetingId], makePublishedResults(meetingId, isRecorder));
  if (!opts.skipVersionsSeed) {
    state.client.setQueryData(['meetings', 'minutesVersion', 'get', meetingId], {
      meetingId,
      from: 'vi',
      versions: opts.versions ?? [],
    });
  }
  state.client.setQueryData(['org', 'get'], {
    name: opts.orgName ?? 'Công ty TNHH Ánh Dương',
    role: isRecorder ? 'owner' : 'member',
    members: [
      { userId: USER_REC, displayName: 'Anh Nam', email: 'nam@example.test' },
      { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.test' },
    ],
  });
}

function makeStaleError(): Error & { code: string } {
  const err = new Error('The meeting changed since you opened it') as Error & { code: string };
  err.code = 'PLACE_STALE';
  return err;
}

describe('sanitizePlace, editPlace, and placeSaveInput hardening (#10979)', () => {
  it('normalizes Vietnamese NFD to NFC, strips C0/C1 controls, bidi/invisible format chars, and lone surrogates, and preserves emoji', () => {
    expect(sanitizePlace('  Pho\u0300ng ho\u0323p ta\u0302\u0300ng 3  ')).toBe('Phòng họp tầng 3');
    expect(sanitizePlace('e\u200B\u0302')).toBe('ê');
    expect(sanitizePlace('\u0000\u0007\u001b\u007f\u0085\u009f\u200B\u200C\u200D\u202E\u2066\uFEFF\u00AD\u061C\u2028\u2029\u034F\u{E0001}\uDC00\uD800')).toBe('');
    expect(sanitizePlace('  \uDC00\uD800🏢 Pho\u0300ng\u0007\u202E A\uD800  ')).toBe('🏢 Phòng A');

    const nfd200 = 'e\u0302\u0301'.repeat(MEETING_PLACE_MAX);
    const cleaned200 = sanitizePlace(nfd200);
    expect([...cleaned200]).toHaveLength(MEETING_PLACE_MAX);
    expect(cleaned200).toBe('ế'.repeat(MEETING_PLACE_MAX));

    expect(placeSaveInput(MEETING_A, '  Pho\u0300ng\u202E\u0007\uD800 B  ', 't1')).toEqual({
      meetingId: MEETING_A,
      place: 'Phòng B',
      basedOn: 't1',
    });
    expect(placeSaveInput(MEETING_A, ' \u200B\u202E\u0007\uD800 ', 't1')).toEqual({
      meetingId: MEETING_A,
      place: null,
      basedOn: 't1',
    });
    expect(editPlace(editPlace(null, 'A', 't1'), 'B', 't2')).toEqual({ text: 'B', basedOn: 't1' });
  });
});

describe('MeetingMinutesPage mounted hardening (#10979)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.routeParams = { slug: 'org-a', id: MEETING_A };
    state.rpcCalls.length = 0;
    state.queryFetches.length = 0;
    state.callQueue = {};
    state.queryQueue = {};
    state.invalidatedKeys.length = 0;
    state.copyCalls.length = 0;
    state.copyHandler = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await dom.teardownScopedDom();
  });

  function mount(locale: 'vi' | 'en' = 'vi') {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const render = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
              <MeetingMinutesPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    const act$ = async (fn: () => void | Promise<void>) => {
      await act(async () => {
        await fn();
        await flush();
      });
    };
    const q = (sel: string) => container.querySelector(sel);
    const setPlaceCalls = () => state.rpcCalls.filter((c) => c.route === 'meetings.setPlace');
    return { container, root, render, act: act$, q, setPlaceCalls };
  }

  it('validates Vietnamese NFD length in NFC code points, aligns dirty check, submits NFC payload, clears stale error on edit, and enforces 44 px phone touch targets', async () => {
    seedMeeting({ place: 'Phòng A', updatedAt: 't1' });
    const m = mount('vi');
    await m.render();

    const input = m.q('#minutes-place');
    expect(input).not.toBeNull();

    // Equivalent NFD input with invisible noise must not mark the field dirty.
    await m.act(() => setFieldValue(input, '  Pho\u0300ng\u200B\u202E A  '));
    expect(m.q('[data-testid="minutes-place-save"]')).toBeNull();

    // 200 NFD Vietnamese letters (600 UTF-16 code units, 200 NFC code points) is within MEETING_PLACE_MAX.
    const nfd200 = 'e\u0302\u0301'.repeat(MEETING_PLACE_MAX);
    await m.act(() => setFieldValue(input, nfd200));
    const saveBtn = m.q('[data-testid="minutes-place-save"]');
    expect(saveBtn).not.toBeNull();
    expect(saveBtn?.disabled).toBe(false);
    expect(saveBtn?.className).toContain('max-md:min-h-11');

    // 201 NFD Vietnamese letters exceeds MEETING_PLACE_MAX and disables Save.
    const nfd201 = 'e\u0302\u0301'.repeat(MEETING_PLACE_MAX + 1);
    await m.act(() => setFieldValue(input, nfd201));
    expect(m.q('[data-testid="minutes-place-save"]')?.disabled).toBe(true);
    expect(m.container.textContent).toContain(viMessages.meetings.minutes.placeTooLong.replace('{max}', String(MEETING_PLACE_MAX)));

    // Back to 200 NFD letters: trigger PLACE_STALE error, verify reload button has PHONE_TARGET, then verify editing clears stale error.
    state.callQueue['meetings.setPlace'] = [{ error: makeStaleError() }];
    await m.act(() => setFieldValue(input, nfd200));
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));

    expect(m.setPlaceCalls()).toHaveLength(1);
    expect(m.setPlaceCalls()[0]?.input).toEqual({
      meetingId: MEETING_A,
      place: 'ế'.repeat(MEETING_PLACE_MAX),
      basedOn: 't1',
    });

    const reloadBtn = m.q('[data-testid="minutes-place-reload"]');
    expect(reloadBtn).not.toBeNull();
    expect(reloadBtn?.className).toContain('max-md:min-h-11');

    // Editing the place input clears stale savePlace.error immediately.
    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Phòng B'));
    expect(m.q('[data-testid="minutes-place-reload"]')).toBeNull();
    expect(m.container.textContent).not.toContain('The meeting changed since you opened it');
  });

  it('prevents double-submit with synchronous savingRef lock, disables placeSave while pending, and invalidates only meetings.get(meetingId) and meetings.list', async () => {
    seedMeeting({ place: 'Phòng cũ', updatedAt: 't1' });
    const m = mount('vi');
    await m.render();

    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Phòng mới'));

    const saveGate = deferred<unknown>();
    state.callQueue['meetings.setPlace'] = [{ deferred: saveGate }];
    state.queryQueue['meetings.get'] = [
      { value: makeMeeting({ id: MEETING_A, place: 'Phòng mới', updatedAt: 't2' }) },
    ];

    // Two synchronous clicks in one act before React re-renders fire only one RPC.
    await m.act(() => {
      const btn = m.q('[data-testid="minutes-place-save"]');
      clickNode(btn);
      clickNode(btn);
    });

    expect(m.setPlaceCalls()).toHaveLength(1);
    expect(m.q('[data-testid="minutes-place-save"]')?.disabled).toBe(true);

    // Clicking again while disabled/pending still does not fire a second RPC.
    await m.act(() => {
      clickNode(m.q('[data-testid="minutes-place-save"]'));
    });
    expect(m.setPlaceCalls()).toHaveLength(1);

    await m.act(() => {
      saveGate.resolve({ meetingId: MEETING_A, place: 'Phòng mới' });
    });

    // Only targeted keys are invalidated; broad ['meetings'] is never invalidated.
    expect(state.invalidatedKeys).toEqual([
      ['meetings', 'get', MEETING_A],
      ['meetings', 'list'],
    ]);
    expect(state.invalidatedKeys.some((k) => k.length === 1 && k[0] === 'meetings')).toBe(false);
    expect(m.q('[data-testid="minutes-place-save"]')).toBeNull();
  });

  it('resets local state on [slug, id] change and fences in-flight savePlace across cross-meeting and cross-org navigation', async () => {
    seedMeeting({
      slug: 'org-a',
      meetingId: MEETING_A,
      place: 'Phòng A',
      updatedAt: 't1',
      versions: [makeVersion('en', 'English summary A')],
    });
    const m = mount('vi');
    await m.render();

    // Dirty place, switch to translated view, and copy minutes on (org-a, MEETING_A).
    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Bản sửa A'));
    await m.act(() => clickNode(m.q('[data-testid="minutes-view-en"]')));
    expect(m.q('[data-testid="minutes-view-en"]')?.getAttribute('aria-pressed')).toBe('true');
    await m.act(() => clickNode(m.q('[data-testid="minutes-copy-btn"]')));
    expect(m.q('[data-testid="minutes-copy-status"]')?.textContent).toContain(viMessages.meetings.minutes.copied);

    // Start an in-flight savePlace on (org-a, MEETING_A).
    const saveGateA = deferred<unknown>();
    state.callQueue['meetings.setPlace'] = [{ deferred: saveGateA }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));
    expect(m.setPlaceCalls()).toHaveLength(1);
    expect(m.setPlaceCalls()[0]?.input.meetingId).toBe(MEETING_A);

    // Navigate to a different org (org-b, MEETING_B) while savePlace A is still in flight.
    state.queryFetches.length = 0;
    state.invalidatedKeys.length = 0;
    seedMeeting({
      slug: 'org-b',
      meetingId: MEETING_B,
      place: 'Phòng B',
      updatedAt: 'tb1',
      versions: [makeVersion('en', 'English summary B')],
      orgName: 'Công ty B',
    });
    await m.render();

    // All local UI state is reset on [slug, id] transition.
    expect(m.q('#minutes-place')?.value).toBe('Phòng B');
    expect(m.q('[data-testid="minutes-view-original"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.q('[data-testid="minutes-copy-status"]')?.textContent).toBe('');

    // User begins editing on (org-b, MEETING_B) and starts a new save on MEETING_B.
    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Bản sửa B'));
    const saveGateB = deferred<unknown>();
    state.callQueue['meetings.setPlace'] = [{ deferred: saveGateB }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));
    expect(m.setPlaceCalls()).toHaveLength(2);
    expect(m.setPlaceCalls()[1]?.input).toEqual({
      meetingId: MEETING_B,
      place: 'Bản sửa B',
      basedOn: 'tb1',
    });

    // Now the stale save from (org-a, MEETING_A) resolves: must NOT refetch MEETING_B, clobber typed B, invalidate org-b caches, or unlock savingRef for B.
    const fetchesBeforeStaleResolve = state.queryFetches.length;
    await m.act(() => {
      saveGateA.resolve({ meetingId: MEETING_A, place: 'Bản sửa A' });
    });
    expect(m.q('#minutes-place')?.value).toBe('Bản sửa B');
    expect(state.queryFetches).toHaveLength(fetchesBeforeStaleResolve);
    expect(state.invalidatedKeys).toEqual([]);

    // Clicking Save again while B is still in flight stays locked by savingRef.
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));
    expect(m.setPlaceCalls()).toHaveLength(2);

    // Resolving B updates and invalidates only MEETING_B + list.
    state.queryQueue['meetings.get'] = [
      { value: makeMeeting({ id: MEETING_B, place: 'Bản sửa B', updatedAt: 'tb2' }) },
    ];
    await m.act(() => {
      saveGateB.resolve({ meetingId: MEETING_B, place: 'Bản sửa B' });
    });
    expect(state.invalidatedKeys).toEqual([
      ['meetings', 'get', MEETING_B],
      ['meetings', 'list'],
    ]);
  });

  it('guards placeReloadLatest with a synchronous reloadingRef lock, epoch/mounted checks, and cancels pending requestAnimationFrame on navigation/unmount', async () => {
    seedMeeting({ slug: 'org-a', meetingId: MEETING_A, place: 'Phòng cũ', updatedAt: 't1' });
    const m = mount('vi');

    const rafCallbacks = new Map<number, () => void>();
    const canceledRafIds: number[] = [];
    let nextRafId = 1;
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
      const rafId = nextRafId++;
      rafCallbacks.set(rafId, cb);
      return rafId;
    };
    (globalThis as Record<string, unknown>).cancelAnimationFrame = (rafId: number) => {
      canceledRafIds.push(rafId);
      rafCallbacks.delete(rafId);
    };

    await m.render();
    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Phòng xung đột'));
    state.callQueue['meetings.setPlace'] = [{ error: makeStaleError() }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));

    // Rapid double-click on placeReloadLatest fires only one refetch.
    const refetchGate = deferred<unknown>();
    state.queryQueue['meetings.get'] = [{ deferred: refetchGate }];
    state.queryFetches.length = 0;

    await m.act(() => {
      const btn = m.q('[data-testid="minutes-place-reload"]');
      clickNode(btn);
      clickNode(btn);
    });
    expect(state.queryFetches.filter((f) => f.route === 'meetings.get')).toHaveLength(1);
    expect(m.q('[data-testid="minutes-place-reload"]')?.disabled).toBe(true);

    // Resolve refetch: clears stale error/draft and schedules tracked rAF.
    await m.act(() => {
      refetchGate.resolve(makeMeeting({ id: MEETING_A, place: 'Phòng mới nhất', updatedAt: 't2' }));
    });
    expect(m.q('[data-testid="minutes-place-reload"]')).toBeNull();
    expect(m.q('#minutes-place')?.value).toBe('Phòng mới nhất');
    expect(rafCallbacks.size).toBe(1);
    const firstRafId = [...rafCallbacks.keys()][0]!;
    const firstRafCb = rafCallbacks.get(firstRafId)!;

    // Navigating to (org-b, MEETING_A) before rAF fires cancels the rAF handle and blocks stale focus.
    seedMeeting({ slug: 'org-b', meetingId: MEETING_A, place: 'Phòng org B', updatedAt: 'tb1' });
    await m.render();
    expect(canceledRafIds).toContain(firstRafId);
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = null;
    firstRafCb();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBeNull();

    // Trigger another reload on org-b and verify unmount while refetch is in-flight skips state/rAF cleanly.
    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Phòng xung đột B'));
    state.callQueue['meetings.setPlace'] = [{ error: makeStaleError() }];
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-save"]')));

    const unmountRefetchGate = deferred<unknown>();
    state.queryQueue['meetings.get'] = [{ deferred: unmountRefetchGate }];
    const rafCountBeforeUnmount = nextRafId;
    await m.act(() => clickNode(m.q('[data-testid="minutes-place-reload"]')));

    await m.act(() => {
      m.root.unmount();
    });
    await m.act(() => {
      unmountRefetchGate.resolve(makeMeeting({ id: MEETING_A, place: 'Late', updatedAt: 'tb2' }));
    });
    expect(nextRafId).toBe(rafCountBeforeUnmount);
  });

  it('renders versions.error with retry, falls back to v.language for unknown language labels, guards handleCopyMinutes with copyingRef, and guards window.print()', async () => {
    vi.useFakeTimers();
    seedMeeting({ slug: 'org-a', meetingId: MEETING_A, place: 'Phòng A', skipVersionsSeed: true });
    state.queryQueue['meetings.minutesVersion.get'] = [
      { error: new Error('Translated versions unavailable') },
      { value: { meetingId: MEETING_A, from: 'vi', versions: [makeVersion('fr', 'Compte rendu en français')] } },
    ];

    const m = mount('en');
    await m.render();

    // Error UI + 44 px retry button appear instead of swallowing versions.error silently.
    const versionsErr = m.q('[data-testid="minutes-versions-error"]');
    expect(versionsErr).not.toBeNull();
    expect(versionsErr?.textContent).toContain('Translated versions unavailable');
    const retryBtn = m.q('[data-testid="minutes-versions-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toBe(en.common.retry);
    expect(retryBtn?.className).toContain('max-md:min-h-11');

    // Retry loads versions and renders unknown target language 'fr' with non-empty fallback label 'fr'.
    await m.act(() => clickNode(retryBtn));
    expect(m.q('[data-testid="minutes-versions-error"]')).toBeNull();
    const frBtn = m.q('[data-testid="minutes-view-fr"]');
    expect(frBtn).not.toBeNull();
    expect(frBtn?.textContent).toBe('fr');

    // Synchronous copyingRef guard prevents duplicate clipboard writes while copy is in flight.
    const copyGate = deferred<boolean>();
    state.copyHandler = () => copyGate.promise;
    await m.act(() => {
      const btn = m.q('[data-testid="minutes-copy-btn"]');
      clickNode(btn);
      clickNode(btn);
    });
    expect(state.copyCalls).toHaveLength(1);

    await m.act(() => copyGate.resolve(true));
    expect(m.q('[data-testid="minutes-copy-status"]')?.textContent).toBe(en.meetings.minutes.copied);

    // Navigating [slug, id] resets copy timer so advancing 2.5s causes no stale update.
    seedMeeting({ slug: 'org-b', meetingId: MEETING_A, place: 'Phòng B', versions: [] });
    await m.render();
    expect(m.q('[data-testid="minutes-copy-status"]')?.textContent).toBe('');
    await m.act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(m.q('[data-testid="minutes-copy-status"]')?.textContent).toBe('');

    // window.print() is called when available and safely ignored when absent/non-function.
    const hadPrint = Object.hasOwn(globalThis, 'print');
    const prevPrint = (globalThis as Record<string, unknown>).print;
    try {
      const printSpy = vi.fn();
      (globalThis as Record<string, unknown>).print = printSpy;
      await m.act(() => clickNode(m.q('[data-testid="minutes-print-btn"]')));
      expect(printSpy).toHaveBeenCalledTimes(1);

      (globalThis as Record<string, unknown>).print = undefined;
      expect(() => clickNode(m.q('[data-testid="minutes-print-btn"]'))).not.toThrow();
    } finally {
      if (hadPrint) (globalThis as Record<string, unknown>).print = prevPrint;
      else delete (globalThis as Record<string, unknown>).print;
    }
  });

  it('keeps placeSave hidden for non-recorder readers even after editing the local print-only place', async () => {
    seedMeeting({ slug: 'org-a', meetingId: MEETING_A, place: 'Phòng A', isRecorder: false });
    const m = mount('vi');
    await m.render();

    await m.act(() => setFieldValue(m.q('#minutes-place'), 'Phòng tạm để in'));
    expect(m.q('[data-testid="minutes-place-save"]')).toBeNull();
    expect(m.setPlaceCalls()).toHaveLength(0);
  });
});
