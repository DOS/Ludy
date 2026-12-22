// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for MeetingSeries (#11575): org/meeting fencing across 2-step carries
// and series mutations, fail-closed open.error and strict userId filtering, token-checked carry locks,
// filter-switch copy resets with re-entry guard, useId()-scoped DOM IDs + ref focus handoff,
// nested/getter-safe isNotesStaleError, Unicode/date hygiene, and 44px mobile touch targets.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeriesOpenItems } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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

type EarlierMeeting = { id: string; title: string; recorderUserId: string | null; startedAt: string | null };

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentUserId: null as string | null,
  orgInfo: { orgId: 'org-alpha-id', slug: 'org-alpha', role: 'member' } as { orgId?: string; slug?: string; role: string },
  openItemsByMeeting: new Map<string, SeriesOpenItems>(),
  openItemsErrorByMeeting: new Map<string, Error>(),
  meetingsList: [] as EarlierMeeting[],
  meetingsListError: null as Error | null,
  notesByMeeting: new Map<string, { meetingId: string; body: string; updatedAt: string | null }>(),
  notesGetCalls: [] as Array<Record<string, unknown>>,
  notesGetGates: [] as Array<Deferred<void>>,
  notesGetNextError: null as unknown,
  notesSaveCalls: [] as Array<Record<string, unknown>>,
  notesSaveGate: null as Deferred<void> | null,
  notesSaveNextError: null as unknown,
  seriesSetCalls: [] as Array<Record<string, unknown>>,
  seriesSetGate: null as Deferred<void> | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : '';
                if (route === 'meetings.series.openItems') {
                  const err = state.openItemsErrorByMeeting.get(meetingId);
                  if (err) throw err;
                  return state.openItemsByMeeting.get(meetingId) ?? null;
                }
                if (route === 'org.get') {
                  return {
                    ...state.orgInfo,
                    members: [
                      { userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' },
                      { userId: NAM, email: 'nam@example.com', displayName: '\u202EAnh\u200B Nam\u0007', role: 'member' },
                    ],
                  };
                }
                if (route === 'me.get') {
                  return { userId: state.currentUserId };
                }
                if (route === 'meetings.list') {
                  if (state.meetingsListError) throw state.meetingsListError;
                  return state.meetingsList;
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
            const meetingId = typeof input.meetingId === 'string' ? input.meetingId : '';
            if (route === 'meetings.results.notesGet') {
              state.notesGetCalls.push(input);
              const gate = state.notesGetGates.shift();
              if (gate) await gate.promise;
              if (state.notesGetNextError !== null) {
                const err = state.notesGetNextError;
                state.notesGetNextError = null;
                throw err;
              }
              return state.notesByMeeting.get(meetingId) ?? { meetingId, body: '', updatedAt: '2026-12-20T02:00:00.000Z' };
            }
            if (route === 'meetings.results.notesSave') {
              state.notesSaveCalls.push(input);
              if (state.notesSaveGate) await state.notesSaveGate.promise;
              if (state.notesSaveNextError !== null) {
                const err = state.notesSaveNextError;
                state.notesSaveNextError = null;
                throw err;
              }
              return { saved: true, updatedAt: '2026-12-20T03:00:00.000Z' };
            }
            if (route === 'meetings.series.set') {
              state.seriesSetCalls.push(input);
              if (state.seriesSetGate) await state.seriesSetGate.promise;
              return { meetingId, inSeries: input.previousMeetingId !== null };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.queryClient, errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)) };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSeries, isNotesStaleError, safeSeriesVnDate, sanitizeSeriesText } = await import(
  '../src/components/meeting-series.tsx'
);
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function findButtonsByText(container: FakeDomNode, text: string): FakeDomNode[] {
  return container.querySelectorAll('button').filter((b) => b.textContent.trim() === text);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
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

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText } },
  });
}

const makeOpen = (over: Partial<SeriesOpenItems> = {}): SeriesOpenItems => ({
  meetingId: 'm2',
  inSeries: true,
  previous: { meetingId: 'm1', title: 'Giao ban tuần trước', startedAt: '2026-12-10T02:00:00.000Z' },
  items: [
    {
      id: 'i1',
      title: 'Gửi báo giá',
      who: 'Nam',
      whoUserId: NAM,
      assigneeSeat: null,
      when: 'thứ sáu',
      whenDate: null,
      assigned: true,
      taskStatus: 'in_progress',
      due: '2026-12-12T00:00:00.000Z',
    },
    {
      id: 'i2',
      title: 'Chốt hợp đồng',
      who: 'Tôi',
      whoUserId: ME,
      assigneeSeat: null,
      when: '',
      whenDate: null,
      assigned: true,
      taskStatus: 'todo',
      due: '2026-12-25T00:00:00.000Z',
    },
  ],
  ...over,
});

function seedMeeting(
  meetingId: string,
  data: SeriesOpenItems,
  opts: { meetings?: EarlierMeeting[]; userId?: string | null; orgId?: string; orgSlug?: string } = {},
): void {
  const orgId = opts.orgId ?? state.orgInfo.orgId ?? 'org-alpha-id';
  const orgSlug = opts.orgSlug ?? state.orgInfo.slug ?? 'org-alpha';
  state.orgInfo = { orgId, slug: orgSlug, role: 'member' };
  state.currentUserId = opts.userId !== undefined ? opts.userId : ME;
  state.openItemsByMeeting.set(meetingId, data);
  state.meetingsList = opts.meetings ?? [];
  state.queryClient.setQueryData(['meetings', 'series', 'openItems', { meetingId }], data);
  state.queryClient.setQueryData(['org', 'get'], {
    orgId,
    slug: orgSlug,
    role: 'member',
    members: [
      { userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' },
      { userId: NAM, email: 'nam@example.com', displayName: '\u202EAnh\u200B Nam\u0007', role: 'member' },
    ],
  });
  state.queryClient.setQueryData(['me', 'get'], { userId: state.currentUserId });
  state.queryClient.setQueryData(['meetings', 'list', { limit: 100 }], state.meetingsList);
  state.queryClient.setQueryData(['meetings', 'results', 'notesGet', { meetingId }], { meetingId, body: '', updatedAt: 't0' });
  state.queryClient.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId }], { meetingId, enabled: false });
}

describe('MeetingSeries hardening helpers (#11575)', () => {
  it('detects NOTES_STALE across direct and nested cause/data/response.data shapes with bounded depth and getter safety', () => {
    expect(isNotesStaleError({ code: 'NOTES_STALE' })).toBe(true);
    expect(isNotesStaleError(new Error('NOTES_STALE'))).toBe(true);
    expect(isNotesStaleError('NOTES_STALE')).toBe(true);
    expect(isNotesStaleError({ data: { code: 'NOTES_STALE' } })).toBe(true);
    expect(isNotesStaleError({ response: { data: { code: 'NOTES_STALE' } } })).toBe(true);
    expect(isNotesStaleError({ cause: 'NOTES_STALE' })).toBe(true);
    expect(isNotesStaleError({ cause: { cause: { data: { code: 'NOTES_STALE' } } } })).toBe(true);

    // Bounded depth: a 9-level chain exceeds MAX_ERROR_TRAVERSAL_DEPTH and fails closed safely.
    let deep: Record<string, unknown> = { code: 'NOTES_STALE' };
    for (let i = 0; i < 9; i += 1) deep = { cause: deep };
    expect(isNotesStaleError(deep)).toBe(false);

    // Cyclic cause/data graph terminates cleanly without hanging.
    const cyclic: Record<string, unknown> = { code: 'OTHER' };
    cyclic.cause = cyclic;
    cyclic.data = cyclic;
    expect(isNotesStaleError(cyclic)).toBe(false);

    // Throwing getters never crash and still inspect safe sibling properties.
    const throwingWithFallback: Record<string, unknown> = {
      response: { data: { code: 'NOTES_STALE' } },
    };
    Object.defineProperty(throwingWithFallback, 'code', {
      get() {
        throw new Error('getter exploded');
      },
    });
    Object.defineProperty(throwingWithFallback, 'data', {
      get() {
        throw new Error('data getter exploded');
      },
    });
    expect(isNotesStaleError(throwingWithFallback)).toBe(true);

    const allThrowing: Record<string, unknown> = {};
    for (const key of ['code', 'message', 'data', 'cause', 'response', 'error']) {
      Object.defineProperty(allThrowing, key, {
        get() {
          throw new Error(`${key} exploded`);
        },
      });
    }
    expect(isNotesStaleError(allThrowing)).toBe(false);
    expect(isNotesStaleError(null)).toBe(false);
    expect(isNotesStaleError(undefined)).toBe(false);
    expect(isNotesStaleError(42)).toBe(false);
  });

  it('strips invisible/control/BiDi characters while preserving Vietnamese NFC and valid emoji sequences', () => {
    expect(sanitizeSeriesText('\u202EGiao\u200B ban\u0007 \u0085tuần\u009F\u2800\u3164\uFFA0\u115F')).toBe('Giao ban tuần');
    expect(sanitizeSeriesText('Co\u0302ng vie\u0323\u0302c A\u0301')).toBe('Công việc Á');
    expect(sanitizeSeriesText('\u200B\u200C\u200D\u202E\uFE0F\u2800\u3164')).toBe('');
    expect(sanitizeSeriesText('Team 👨‍👩‍👧 🏴󠁧󠁢󠁥󠁮󠁧󠁿')).toBe('Team 👨‍👩‍👧 🏴󠁧󠁢󠁥󠁮󠁧󠁿');
    expect(sanitizeSeriesText('bad\uD800surrogate')).toBe('badsurrogate');
  });

  it('validates ISO timestamps and calendar dates strictly before formatting in Vietnam local date', () => {
    expect(safeSeriesVnDate('2026-12-18')).toBe('2026-12-18');
    expect(safeSeriesVnDate('2026-11-09T18:00:00.000Z')).toBe('2026-11-10');
    expect(safeSeriesVnDate('2026-11-17T08:30:00+07:00')).toBe('2026-11-17');
    expect(safeSeriesVnDate('2026-02-31')).toBeNull();
    expect(safeSeriesVnDate('2026-02-31T00:00:00.000Z')).toBeNull();
    expect(safeSeriesVnDate('not-a-date')).toBeNull();
    expect(safeSeriesVnDate('')).toBeNull();
    expect(safeSeriesVnDate(null)).toBeNull();
  });
});

describe('MeetingSeries interactive hardening (#11575)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    state.queryClient.clear();
    state.currentUserId = ME;
    state.orgInfo = { orgId: 'org-alpha-id', slug: 'org-alpha', role: 'member' };
    state.openItemsByMeeting.clear();
    state.openItemsErrorByMeeting.clear();
    state.meetingsList = [];
    state.meetingsListError = null;
    state.notesByMeeting.clear();
    state.notesGetCalls = [];
    state.notesGetGates = [];
    state.notesGetNextError = null;
    state.notesSaveCalls = [];
    state.notesSaveGate = null;
    state.notesSaveNextError = null;
    state.seriesSetCalls = [];
    state.seriesSetGate = null;
    setCurrentOrg('org-alpha');
  });

  afterEach(async () => {
    for (const gate of state.notesGetGates) gate.resolve();
    state.notesGetGates = [];
    state.notesSaveGate?.resolve();
    state.seriesSetGate?.resolve();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
    vi.restoreAllMocks();
  });

  async function mountNode(
    initial: ReactNode,
  ): Promise<{ container: FakeDomNode; rerender: (next: ReactNode) => Promise<void>; unmount: () => Promise<void> }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root: Root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderNode = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={state.queryClient}>
              <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
    };
    await renderNode(initial);
    return {
      container,
      rerender: renderNode,
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  it('suppresses notesSave and cross-org query invalidations when switching orgs mid-CarryAll and resets card state', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    seedMeeting('m2', makeOpen());
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const getGate = deferred<void>();
    state.notesGetGates.push(getGate);

    const { container, rerender } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />,
    );

    // Select Mine filter and copy so local card state is non-default before switching org.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="series-triage-mine"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="series-copy"]')!);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="series-copy-status"]')?.textContent).toBe(en.meetings.series.copied);

    // Start CarryAll in org-alpha and hold notesGet in flight.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="series-carry-all"]')!);
    });
    expect(state.notesGetCalls).toHaveLength(1);

    // Switch org mid-flight: update current org + clear QueryClient cache + seed org-beta data.
    await act(async () => {
      setCurrentOrg('org-beta');
      state.queryClient.clear();
      seedMeeting(
        'm2',
        makeOpen({
          previous: { meetingId: 'm-beta-prev', title: 'Beta Weekly', startedAt: '2026-12-11T02:00:00.000Z' },
        }),
        { orgId: 'org-beta-id', orgSlug: 'org-beta' },
      );
    });
    await rerender(<MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);

    // Org-scoped key remounted OpenItemsCard: triage reset to All and copy status cleared.
    expect(container.textContent).toContain('Beta Weekly');
    expect(container.querySelector('[data-testid="series-triage-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="series-copy-status"]')?.textContent ?? '').toBe('');
    expect(container.querySelector('[data-testid="series-carry-all"]')?.disabled).toBe(false);

    // Finish stale org-alpha notesGet -> notesSave and cross-org invalidation MUST be suppressed.
    invalidateSpy.mockClear();
    await act(async () => {
      getGate.resolve();
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('suppresses notesSave, focus jumps, and stale invalidations when switching meetings mid-OpenItem carry', async () => {
    seedMeeting('m2', makeOpen({ meetingId: 'm2' }));
    seedMeeting('m3', makeOpen({ meetingId: 'm3', previous: { meetingId: 'm1', title: 'Meeting Three Prev', startedAt: '2026-12-11T02:00:00.000Z' } }));
    const getGate = deferred<void>();
    state.notesGetGates.push(getGate);

    const { container, rerender } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />,
    );

    const firstCarry = findButtonsByText(container, en.meetings.series.carry)[0]!;
    await act(async () => {
      clickNode(firstCarry);
    });
    expect(state.notesGetCalls).toHaveLength(1);

    // Switch to meeting m3 while m2's notesGet is still in flight.
    await rerender(<MeetingSeries meetingId="m3" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);
    expect(container.textContent).toContain('Meeting Three Prev');

    await act(async () => {
      getGate.resolve();
      await flushMicrotasks();
    });

    // Step 2 (notesSave) was suppressed, no focus jump occurred, and m3 notes cache stayed untouched.
    expect(state.notesSaveCalls).toHaveLength(0);
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBeNull();
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm3' }])?.isInvalidated).toBe(false);
  });

  it('suppresses cross-org Follow invalidations and state writes when org switches mid-Follow mutation', async () => {
    const earlierList: EarlierMeeting[] = [
      { id: 'e1', title: 'Earlier Alpha', recorderUserId: ME, startedAt: '2026-12-01T02:00:00.000Z' },
    ];
    seedMeeting('m2', makeOpen({ inSeries: false, previous: null, items: [] }), { meetings: earlierList });
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');

    const { container, rerender } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />,
    );
    const select = container.querySelector('select')!;
    expect(select.className).toContain('max-md:min-h-11');
    const applyBtn = findButtonsByText(container, en.meetings.series.followApply)[0]!;

    state.seriesSetGate = deferred<void>();
    await act(async () => {
      setSelectValue(select, 'e1');
    });
    await act(async () => {
      clickNode(applyBtn);
    });
    expect(state.seriesSetCalls).toHaveLength(1);

    // Switch org while series.set is in flight.
    await act(async () => {
      setCurrentOrg('org-beta');
      state.queryClient.clear();
      seedMeeting('m2', makeOpen({ inSeries: false, previous: null, items: [] }), {
        meetings: [{ id: 'e-beta', title: 'Earlier Beta', recorderUserId: ME, startedAt: '2026-12-02T02:00:00.000Z' }],
        orgId: 'org-beta-id',
        orgSlug: 'org-beta',
      });
    });
    await rerender(<MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);

    invalidateSpy.mockClear();
    await act(async () => {
      state.seriesSetGate!.resolve();
      await flushMicrotasks();
    });
    state.seriesSetGate = null;

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Earlier Beta');
  });

  it('fails closed on open.error even when stale cached openItems exist, and rejects null/blank userId in Follow', async () => {
    seedMeeting('m2', makeOpen());
    const { container, rerender } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />,
    );
    expect(container.querySelector('[data-testid="series-open-items"]')).not.toBeNull();

    // Force openItems refetch error while stale cached data still exists in TanStack Query.
    state.openItemsErrorByMeeting.set('m2', new Error('Access revoked'));
    await act(async () => {
      await state.queryClient.refetchQueries({ queryKey: ['meetings', 'series', 'openItems', { meetingId: 'm2' }] });
    });
    await waitUntil(() => container.querySelector('[data-testid="series-open-items"]') === null, 'failed closed on open.error');
    expect(container.textContent).not.toContain('Giao ban tuần trước');

    // Clear error and verify Follow never matches malformed recorderUserId: null / blank rows when userId is null or blank.
    state.openItemsErrorByMeeting.delete('m2');
    for (const badUserId of [null, '', '   ']) {
      await act(async () => {
        state.queryClient.clear();
        seedMeeting('m2', makeOpen({ inSeries: false, previous: null, items: [] }), {
          userId: badUserId,
          meetings: [
            { id: 'null-row', title: 'Null Recorder', recorderUserId: null, startedAt: '2026-12-01T02:00:00.000Z' },
            { id: 'blank-row', title: 'Blank Recorder', recorderUserId: '   ', startedAt: '2026-12-02T02:00:00.000Z' },
            { id: 'valid-row', title: 'Valid Recorder', recorderUserId: ME, startedAt: '2026-12-03T02:00:00.000Z' },
          ],
        });
      });
      await rerender(<MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);
      expect(container.querySelector('[data-testid="meeting-series"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="series-follow"]')).toBeNull();
    }
  });

  it('uses token-checked carry locks so a stale carry cannot unlock a newer carry, resets copy on filter switch, and guards copy re-entry', async () => {
    const copyGate = deferred<void>();
    const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementationOnce(() => copyGate.promise).mockResolvedValue(undefined);
    stubClipboard(writeText);

    seedMeeting('m2', makeOpen());
    const { container, rerender } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />,
    );

    // 1. Copy re-entry guard: rapid double-click invokes clipboard write once and disables button while pending.
    const copyBtn = container.querySelector('[data-testid="series-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyBtn.disabled).toBe(true);

    await act(async () => {
      copyGate.resolve();
      await flushMicrotasks();
    });
    await waitUntil(() => container.querySelector('[data-testid="series-copy-status"]')?.textContent === en.meetings.series.copied, 'copy status shown');
    expect(copyBtn.disabled).toBe(false);

    // 2. Switching triage filter resets copy.state immediately.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="series-triage-mine"]')!);
    });
    expect(container.querySelector('[data-testid="series-copy-status"]')?.textContent ?? '').toBe('');

    // 3. Token-checked carry lock: carry #1 starts, recorder toggles false -> true, carry #2 acquires a new token;
    //    settling carry #1 must abort before notesSave and MUST NOT unlock carry #2.
    const carry1Gate = deferred<void>();
    const carry2Gate = deferred<void>();
    state.notesGetGates.push(carry1Gate, carry2Gate);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="series-carry-all"]')!);
    });
    expect(state.notesGetCalls).toHaveLength(1);

    await rerender(<MeetingSeries meetingId="m2" isRecorder={false} startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);
    await rerender(<MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />);

    const carryAll2 = container.querySelector('[data-testid="series-carry-all"]')!;
    expect(carryAll2.disabled).toBe(false);
    await act(async () => {
      clickNode(carryAll2);
    });
    expect(state.notesGetCalls).toHaveLength(2);
    expect(carryAll2.disabled).toBe(true);

    // Resolve stale carry #1 -> aborted (0 notesSave) and carry #2 stays locked.
    await act(async () => {
      carry1Gate.resolve();
      await flushMicrotasks();
    });
    expect(state.notesSaveCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="series-carry-all"]')?.disabled).toBe(true);

    // Resolve active carry #2 -> saves once and unlocks cleanly.
    await act(async () => {
      carry2Gate.resolve();
      await flushMicrotasks();
    });
    await waitUntil(() => container.querySelector('[data-testid="series-carry-all"]')?.disabled === false, 'carry #2 unlocked');
    expect(state.notesSaveCalls).toHaveLength(1);
  });

  it('scopes OpenItem IDs with useId() across sibling cards and moves focus via element ref without document.getElementById', async () => {
    seedMeeting('m2', makeOpen({ meetingId: 'm2' }));
    seedMeeting('m3', makeOpen({ meetingId: 'm3' }));

    const { container } = await mountNode(
      <div>
        <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />
        <MeetingSeries meetingId="m3" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-12-18" />
      </div>,
    );

    const cards = container.querySelectorAll('[data-testid="series-open-items"]');
    expect(cards).toHaveLength(2);

    const firstButtons = cards.map((card) => findButtonsByText(card, en.meetings.series.carry)[0]!);
    const describedBys = firstButtons.map((btn) => btn.getAttribute('aria-describedby') ?? '');
    expect(describedBys[0]).not.toBe('');
    expect(describedBys[1]).not.toBe('');
    expect(describedBys[0]).not.toBe('series-item-i1');
    expect(describedBys[1]).not.toBe('series-item-i1');
    expect(describedBys[0]).not.toBe(describedBys[1]);

    // Each card's title span id matches its own Carry button aria-describedby.
    expect(cards[0]!.querySelectorAll('span').some((s) => s.getAttribute('id') === describedBys[0])).toBe(true);
    expect(cards[1]!.querySelectorAll('span').some((s) => s.getAttribute('id') === describedBys[1])).toBe(true);

    // Carrying item 1 in card 2 moves focus to card 2's carried status span via ref, never calling getElementById.
    const rafCallbacks: Array<() => void> = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(() => cb(0));
      return rafCallbacks.length;
    });
    const getByIdSpy = vi.spyOn(globalThis.document, 'getElementById');

    const statusSpansCard1 = cards[0]!.querySelectorAll('[role="status"]').filter((el) => el.getAttribute('tabindex') === '-1');
    const statusSpansCard2 = cards[1]!.querySelectorAll('[role="status"]').filter((el) => el.getAttribute('tabindex') === '-1');
    const focusCard1 = vi.spyOn(statusSpansCard1[0]!, 'focus');
    const focusCard2 = vi.spyOn(statusSpansCard2[0]!, 'focus');

    await act(async () => {
      clickNode(firstButtons[1]!);
      await flushMicrotasks();
    });
    await waitUntil(() => rafCallbacks.length === 1, 'focus RAF scheduled');
    for (const cb of rafCallbacks) cb();

    expect(getByIdSpy).not.toHaveBeenCalled();
    expect(focusCard1).not.toHaveBeenCalled();
    expect(focusCard2).toHaveBeenCalledTimes(1);
  });

  it('renders safely with malformed dates, unknown task statuses, and BiDi/control characters in titles and Follow options', async () => {
    seedMeeting(
      'm2',
      makeOpen({
        inSeries: false,
        previous: { meetingId: 'm1', title: '\u202EPrev\u200B Title\u0007', startedAt: '2026-02-31T00:00:00.000Z' },
        items: [
          {
            id: 'bad-1',
            title: '\u202EItem\u200B Title\u0000\u2800',
            who: '\u202EStaff\u0007',
            whoUserId: NAM,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'future_status' as unknown as 'todo',
            due: 'not-a-valid-date',
          },
        ],
      }),
      {
        meetings: [
          { id: 'good-unicode', title: '\u202EHọp\u200B tuần\u0007', recorderUserId: ME, startedAt: '2026-12-01T02:00:00.000Z' },
          { id: 'bad-rollover', title: 'Feb 31 Ghost', recorderUserId: ME, startedAt: '2026-02-31T02:00:00.000Z' },
        ],
      },
    );

    const { container } = await mountNode(
      <MeetingSeries meetingId="m2" isRecorder startedAt="2026-12-17T02:00:00.000Z" today="2026-02-31" />,
    );

    const text = container.textContent;
    expect(text).toContain('Prev Title');
    expect(text).toContain('Item Title');
    expect(text).toContain('Anh Nam');
    expect(text).toContain('Họp tuần (2026-12-01)');
    expect(text).not.toContain('Feb 31 Ghost');
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}\u2800\u3164]/u);

    // Nested NOTES_STALE error on notesSave triggers scoped notesGet resync cleanly.
    state.notesSaveNextError = { cause: { response: { data: { code: 'NOTES_STALE' } } } };
    const firstCarry = findButtonsByText(container, en.meetings.series.carry)[0]!;
    await act(async () => {
      clickNode(firstCarry);
      await flushMicrotasks();
    });
    await waitUntil(
      () => state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm2' }])?.isInvalidated === true,
      'nested NOTES_STALE resynced m2 notesGet',
    );
  });
});
