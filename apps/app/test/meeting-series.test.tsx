// SPDX-License-Identifier: AGPL-3.0-only
// A series of meetings on a meeting's page (#3542, #10130): the block "Việc còn dở từ buổi trước" with the previous meeting's open items (accepted ones with the task's status, the others as not assigned), the
// recorder's own click to carry an item into their notes and their control to put the meeting in a series, and nothing for a reader who did not read the previous meeting. Includes both server-rendered markup
// checks and interactive DOM resilience tests (shared note-carry lock, double-click guards, scoped invalidations, RAF unmount cleanup, ISO timestamp ordering, Vietnam local dates, and Vietnamese IME Escape).
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type SeriesOpenItems } from '@ludy/kernel-contract';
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

type EarlierMeeting = { id: string; title: string; recorderUserId: string; startedAt: string | null };

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const OTHER_MEETING = 'm-other';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  openItemsByMeeting: new Map<string, SeriesOpenItems>(),
  openItemsFetches: [] as string[],
  meetingsList: [] as EarlierMeeting[],
  notesByMeeting: new Map<string, { meetingId: string; body: string; updatedAt: string | null }>(),
  notesGetCalls: [] as Array<Record<string, unknown>>,
  notesGetGate: null as Deferred<void> | null,
  notesSaveCalls: [] as Array<Record<string, unknown>>,
  notesSaveGate: null as Deferred<void> | null,
  notesSaveNextError: null as unknown,
  seriesSetCalls: [] as Array<Record<string, unknown>>,
  seriesSetGate: null as Deferred<void> | null,
  seriesSetNextError: null as unknown,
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
                  state.openItemsFetches.push(meetingId);
                  return state.openItemsByMeeting.get(meetingId) ?? null;
                }
                if (route === 'org.get') {
                  return {
                    role: 'member',
                    members: [
                      { userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' },
                      { userId: NAM, email: 'nam@example.com', displayName: 'Anh Nam', role: 'member' },
                    ],
                  };
                }
                if (route === 'me.get') {
                  return { userId: ME };
                }
                if (route === 'meetings.list') {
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
              if (state.notesGetGate) await state.notesGetGate.promise;
              return state.notesByMeeting.get(meetingId) ?? { meetingId, body: '', updatedAt: '2026-11-17T02:00:00.000Z' };
            }
            if (route === 'meetings.results.notesSave') {
              state.notesSaveCalls.push(input);
              if (state.notesSaveGate) await state.notesSaveGate.promise;
              if (state.notesSaveNextError !== null) {
                const err = state.notesSaveNextError;
                state.notesSaveNextError = null;
                throw err;
              }
              return { saved: true, updatedAt: '2026-11-17T03:00:00.000Z' };
            }
            if (route === 'meetings.series.set') {
              state.seriesSetCalls.push(input);
              if (state.seriesSetGate) await state.seriesSetGate.promise;
              if (state.seriesSetNextError !== null) {
                const err = state.seriesSetNextError;
                state.seriesSetNextError = null;
                throw err;
              }
              return { meetingId, inSeries: input.previousMeetingId !== null };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.queryClient, errorMessage: String };
});

// Install scoped DOM before loading react-dom/client so React 19 binds input/change handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSeries } = await import('../src/components/meeting-series.tsx');

const open = (over: Partial<SeriesOpenItems> = {}): SeriesOpenItems => ({
  meetingId: 'm2',
  inSeries: true,
  previous: { meetingId: 'm1', title: 'Giao ban tuần trước', startedAt: '2026-11-10T02:00:00.000Z' },
  items: [
    { id: 'i1', title: 'Gửi báo giá', who: 'Nam', whoUserId: NAM, assigneeSeat: null, when: 'thứ sáu', whenDate: null, assigned: true, taskStatus: 'in_progress', due: '2026-12-01T00:00:00.000Z' },
    { id: 'i2', title: 'Chưa ai nhận', who: '', whoUserId: null, assigneeSeat: null, when: '', whenDate: null, assigned: false, taskStatus: null, due: null },
  ],
  ...over,
});
const earlier = (id: string, recorder: string, startedAt: string | null): EarlierMeeting => ({ id, title: `Họp ${id}`, recorderUserId: recorder, startedAt });

function seedQueries(data: SeriesOpenItems | undefined, opts: { meetings?: EarlierMeeting[]; meetingId?: string } = {}) {
  const meetingId = opts.meetingId ?? 'm2';
  state.queryClient.clear();
  state.openItemsByMeeting.clear();
  state.meetingsList = opts.meetings ?? [];
  if (data) {
    state.openItemsByMeeting.set(meetingId, data);
    state.queryClient.setQueryData(['meetings', 'series', 'openItems', { meetingId }], data);
  }
  state.queryClient.setQueryData(['org', 'get'], {
    role: 'member',
    members: [
      { userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' },
      { userId: NAM, email: 'nam@example.com', displayName: 'Anh Nam', role: 'member' },
    ],
  });
  state.queryClient.setQueryData(['me', 'get'], { userId: ME });
  state.queryClient.setQueryData(['meetings', 'list', { limit: 100 }], opts.meetings ?? []);
}

function render(data: SeriesOpenItems | undefined, opts: { isRecorder?: boolean; meetings?: EarlierMeeting[]; startedAt?: string | null } = {}) {
  seedQueries(data, opts.meetings !== undefined ? { meetings: opts.meetings } : {});
  return renderToStaticMarkup(
    <QueryClientProvider client={state.queryClient}>
      <IntlProvider locale="en" messages={catalog('en')}>
        <MeetingSeries meetingId="m2" isRecorder={opts.isRecorder ?? false} startedAt={opts.startedAt !== undefined ? opts.startedAt : '2026-11-17T02:00:00.000Z'} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('the open items of a series on a meeting page', () => {
  it('lists the previous meeting\'s open items under its title, the accepted with their status and due date and the others as not assigned', () => {
    const html = render(open());
    expect(html).toContain('data-testid="series-open-items"');
    expect(html).toContain(en.meetings.series.title);
    expect(html).toContain('Giao ban tuần trước');
    expect(html).toContain('2026-11-10');
    expect(html).toContain('Gửi báo giá');
    expect(html).toContain('Anh Nam');
    expect(html).toContain(en.meetings.series.status.in_progress);
    expect(html).toContain('Due 2026-12-01');
    expect(html).toContain(en.meetings.series.unassigned);
    expect(html.match(/data-testid="series-item"/g)).toHaveLength(2);
  });

  // #7448: a task the caller cannot read has no status to show and is not told as open; the list says when it was cut.
  it('shows an item whose task the caller cannot read with no status and a muted line, and says when the list was cut', () => {
    const hidden = { id: 'i3', title: 'Việc không thấy', who: '', whoUserId: null, assigneeSeat: null, when: '', whenDate: null, assigned: true, taskStatus: null, due: null, taskHidden: true } as const;
    const data = open();
    const html = render({ ...data, items: [...data.items, hidden], cut: true });
    expect(html.match(/data-testid="series-item"/g)).toHaveLength(3);
    expect(html.match(/data-testid="series-task-hidden"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="series-cut"');
    // The line comes with the hidden item only: a plain list has none of it.
    const plain = render(open());
    expect(plain).not.toContain('series-task-hidden');
    expect(plain).not.toContain('series-cut');
  });

  it('gives the recorder a button to carry each item into their notes with type="button" and 44px phone tap target, and a reader none', () => {
    const html = render(open(), { isRecorder: true });
    expect(html.match(new RegExp(`>${en.meetings.series.carry}<`, 'g'))).toHaveLength(2);
    const firstTitleId = html.match(/<span id="([^"]+)" class="font-medium">Gửi báo giá<\/span>/)?.[1];
    expect(firstTitleId).toBeTruthy();
    expect(firstTitleId).not.toBe('series-item-i1');
    expect(html).toContain(`aria-describedby="${firstTitleId}"`);
    expect(html).not.toMatch(/<button(?![^>]*type="button")[^>]*>/);
    expect(render(open(), { isRecorder: false })).not.toContain(en.meetings.series.carry);
  });

  it('draws nothing for a reader who did not read the previous meeting: no block and no hint that there is one', () => {
    expect(render(open({ previous: null, items: [] }))).not.toContain('data-testid="series-open-items"');
    expect(render(open({ previous: null, items: [] }))).not.toContain(en.meetings.series.title);
    expect(render(undefined)).toBe('');
  });

  it('offers the recorder of a meeting outside any series the earlier meetings they recorded, and a way out of a series they are in', () => {
    const list = [earlier('a', ME, '2026-11-10T02:00:00.000Z'), earlier('b', NAM, '2026-11-11T02:00:00.000Z'), earlier('c', ME, '2026-11-20T02:00:00.000Z'), earlier('d', ME, null)];
    const html = render(open({ inSeries: false, previous: null, items: [] }), { isRecorder: true, meetings: list });
    expect(html).toContain('data-testid="series-follow"');
    // Only the recorder's own meetings that started before this one (17 November).
    expect(html).toContain('Họp a (2026-11-10)');
    for (const out of ['Họp b', 'Họp c', 'Họp d']) expect(html).not.toContain(out);
    expect(html).not.toMatch(/<button(?![^>]*type="button")[^>]*>/);
    const leaveHtml = render(open(), { isRecorder: true });
    expect(leaveHtml).toContain('data-testid="series-leave"');
    expect(leaveHtml).not.toMatch(/<button(?![^>]*type="button")[^>]*>/);
    expect(render(open({ inSeries: false, previous: null, items: [] }), { isRecorder: false, meetings: list })).not.toContain('data-testid="series-follow"');
  });

  it('compares mixed +07:00, Z, and millisecond ISO timestamps by epoch and renders Vietnam local dates', () => {
    const list = [
      // 08:30+07:00 is 01:30Z (earlier than 02:00Z, even though lexicographically '08' > '02').
      earlier('offset-earlier', ME, '2026-11-17T08:30:00+07:00'),
      // 09:30+07:00 is 02:30Z (later than 02:00Z).
      earlier('offset-later', ME, '2026-11-17T09:30:00+07:00'),
      // 02:00:00Z is 500ms earlier than 02:00:00.500Z, even though 'Z' > '.' lexicographically.
      earlier('ms-earlier', ME, '2026-11-17T02:00:00Z'),
      // Exact same instant with different formatting must not appear as earlier.
      earlier('same-instant', ME, '2026-11-17T02:00:00.500+00:00'),
      // 18:00Z on Nov 9 is 01:00 on Nov 10 in Vietnam (+07:00): must render 2026-11-10, not 2026-11-09.
      earlier('vn-early-morning', ME, '2026-11-09T18:00:00.000Z'),
      // Unparseable timestamp is skipped safely without throwing in vnDateOf.
      earlier('invalid-ts', ME, 'not-a-timestamp'),
    ];
    const html = render(open({ inSeries: false, previous: null, items: [] }), {
      isRecorder: true,
      meetings: list,
      startedAt: '2026-11-17T02:00:00.500Z',
    });
    expect(html).toContain('Họp offset-earlier (2026-11-17)');
    expect(html).toContain('Họp ms-earlier (2026-11-17)');
    expect(html).toContain('Họp vn-early-morning (2026-11-10)');
    expect(html).not.toContain('Họp offset-later');
    expect(html).not.toContain('Họp same-instant');
    expect(html).not.toContain('Họp invalid-ts');
    expect(html).not.toContain('2026-11-09');
  });
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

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

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('MeetingSeries interactive resilience (#10130)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.openItemsByMeeting.clear();
    state.openItemsFetches = [];
    state.meetingsList = [];
    state.notesByMeeting.clear();
    state.notesGetCalls = [];
    state.notesGetGate = null;
    state.notesSaveCalls = [];
    state.notesSaveGate = null;
    state.notesSaveNextError = null;
    state.seriesSetCalls = [];
    state.seriesSetGate = null;
    state.seriesSetNextError = null;
  });

  afterEach(async () => {
    state.notesGetGate?.resolve();
    state.notesSaveGate?.resolve();
    state.seriesSetGate?.resolve();
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  async function mountNode(node: ReactNode): Promise<{ container: FakeDomNode; unmount: () => Promise<void> }> {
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
    return {
      container,
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  function seedBothMeetingsCache(activeData: SeriesOpenItems, meetings: EarlierMeeting[] = []): void {
    seedQueries(activeData, { meetings, meetingId: 'm2' });
    state.openItemsByMeeting.set(OTHER_MEETING, open({ meetingId: OTHER_MEETING }));
    state.queryClient.setQueryData(['meetings', 'series', 'openItems', { meetingId: OTHER_MEETING }], open({ meetingId: OTHER_MEETING }));
    state.queryClient.setQueryData(['meetings', 'results', 'notesGet', { meetingId: 'm2' }], { meetingId: 'm2', body: '', updatedAt: 't0' });
    state.queryClient.setQueryData(['meetings', 'results', 'notesGet', { meetingId: OTHER_MEETING }], { meetingId: OTHER_MEETING, body: '', updatedAt: 't0' });
    state.queryClient.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: 'm2' }], { meetingId: 'm2', enabled: false });
    state.queryClient.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: OTHER_MEETING }], { meetingId: OTHER_MEETING, enabled: false });
  }

  it('prevents synchronous double-clicks and cross-button CarryAll + OpenItem races via the shared lock, and scopes note invalidations', async () => {
    seedBothMeetingsCache(open());
    state.notesGetGate = deferred();
    const { container } = await mountNode(<MeetingSeries meetingId="m2" isRecorder={true} startedAt="2026-11-17T02:00:00.000Z" today="2026-12-18" />);

    const carryAllBtn = container.querySelector('[data-testid="series-carry-all"]')!;
    const itemCarryButtons = findButtonsByText(container, en.meetings.series.carry);
    expect(itemCarryButtons).toHaveLength(2);
    expect(itemCarryButtons[0]!.getAttribute('type')).toBe('button');
    expect(itemCarryButtons[0]!.className).toContain('max-md:min-h-11');

    // Click CarryAll twice and an OpenItem Carry in the same tick before React re-renders disabled state.
    await act(async () => {
      clickNode(carryAllBtn);
      clickNode(carryAllBtn);
      clickNode(itemCarryButtons[0]!);
      clickNode(itemCarryButtons[1]!);
    });
    expect(state.notesGetCalls).toHaveLength(1);
    expect(itemCarryButtons[0]!.disabled).toBe(true);
    expect(itemCarryButtons[1]!.disabled).toBe(true);

    // Switching triage filter while CarryAll is in flight remounts CarryAll; the shared lock must stay held until settle.
    const triageOverdueBtn = container.querySelector('[data-testid="series-triage-overdue"]')!;
    await act(async () => {
      clickNode(triageOverdueBtn);
    });
    expect(container.querySelector('[data-testid="series-carry-all"]')!.disabled).toBe(true);
    const triageAllBtn = container.querySelector('[data-testid="series-triage-all"]')!;
    await act(async () => {
      clickNode(triageAllBtn);
    });
    expect(container.querySelector('[data-testid="series-carry-all"]')!.disabled).toBe(true);

    // Let CarryAll finish and verify scoped invalidation of notesGet + notesMinutes.status for m2 only.
    state.notesGetGate.resolve();
    state.notesGetGate = null;
    await waitUntil(() => !findButtonsByText(container, en.meetings.series.carry)[0]!.disabled, 'CarryAll settled and released shared lock');

    expect(state.notesSaveCalls).toHaveLength(1);
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm2' }])?.isInvalidated).toBe(true);
    expect(state.queryClient.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: 'm2' }])?.isInvalidated).toBe(true);
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);
    expect(state.queryClient.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);

    // Shared lock is released: OpenItem Carry can now run and also guards its own double-click.
    const freshItemCarry = findButtonsByText(container, en.meetings.series.carry)[0]!;
    const freshCarryAll = container.querySelector('[data-testid="series-carry-all"]')!;
    expect(freshItemCarry.disabled).toBe(false);
    state.notesGetGate = deferred();
    await act(async () => {
      clickNode(freshItemCarry);
      clickNode(freshItemCarry);
      clickNode(freshCarryAll);
    });
    expect(state.notesGetCalls).toHaveLength(2);
    expect(freshCarryAll.disabled).toBe(true);

    state.notesGetGate.resolve();
    state.notesGetGate = null;
    await waitUntil(() => !freshCarryAll.disabled, 'OpenItem carry settled and released shared lock');
    expect(state.notesSaveCalls).toHaveLength(2);
  });

  it('resyncs notesGet for the active meeting only on NOTES_STALE errors (OpenItem and CarryAll) and derives OpenItem full state cleanly', async () => {
    seedBothMeetingsCache(open());
    state.notesByMeeting.set('m2', { meetingId: 'm2', body: 'x'.repeat(NOTES_BODY_MAX), updatedAt: 't-full' });
    const { container } = await mountNode(<MeetingSeries meetingId="m2" isRecorder={true} startedAt="2026-11-17T02:00:00.000Z" today="2026-12-18" />);

    const firstCarry = findButtonsByText(container, en.meetings.series.carry)[0]!;
    await act(async () => {
      clickNode(firstCarry);
    });
    await waitUntil(() => container.textContent.includes(en.meetings.series.notesFull), 'OpenItem notesFull shown');

    expect(state.notesSaveCalls).toHaveLength(0);
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm2' }])?.isInvalidated).toBe(false);

    // Free space and trigger NOTES_STALE on OpenItem: must resync m2 notesGet only and clear prior notesFull state.
    state.notesByMeeting.set('m2', { meetingId: 'm2', body: '', updatedAt: 't-stale' });
    state.notesSaveNextError = Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
    await act(async () => {
      clickNode(findButtonsByText(container, en.meetings.series.carry)[0]!);
    });
    await waitUntil(
      () => state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm2' }])?.isInvalidated === true,
      'OpenItem NOTES_STALE resynced m2 notesGet',
    );

    expect(container.textContent).not.toContain(en.meetings.series.notesFull);
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);
    expect(state.queryClient.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: 'm2' }])?.isInvalidated).toBe(false);

    // Reset cache invalidation flags and verify CarryAll also resyncs m2 notesGet only on NOTES_STALE.
    state.queryClient.setQueryData(['meetings', 'results', 'notesGet', { meetingId: 'm2' }], { meetingId: 'm2', body: '', updatedAt: 't-fresh' });
    state.notesSaveNextError = Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
    const carryAllBtn = container.querySelector('[data-testid="series-carry-all"]')!;
    await act(async () => {
      clickNode(carryAllBtn);
    });
    await waitUntil(
      () => state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: 'm2' }])?.isInvalidated === true,
      'CarryAll NOTES_STALE resynced m2 notesGet',
    );
    expect(state.queryClient.getQueryState(['meetings', 'results', 'notesGet', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);
    expect(state.queryClient.getQueryState(['meetings', 'notesMinutes', 'status', { meetingId: 'm2' }])?.isInvalidated).toBe(false);
  });

  it('cancels pending requestAnimationFrame when OpenItem unmounts after a carry succeeds', async () => {
    seedBothMeetingsCache(open());
    const { container, unmount } = await mountNode(<MeetingSeries meetingId="m2" isRecorder={true} startedAt="2026-11-17T02:00:00.000Z" />);

    const scheduledRafs: Array<{ id: number; cb: FrameRequestCallback; cancelled: boolean }> = [];
    let nextRafId = 1;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId;
      nextRafId += 1;
      scheduledRafs.push({ id, cb, cancelled: false });
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      const entry = scheduledRafs.find((e) => e.id === id);
      if (entry) entry.cancelled = true;
    }) as typeof cancelAnimationFrame;

    const firstCarry = findButtonsByText(container, en.meetings.series.carry)[0]!;
    await act(async () => {
      clickNode(firstCarry);
    });
    await waitUntil(() => scheduledRafs.length === 1, 'OpenItem scheduled focus RAF');

    expect(scheduledRafs[0]!.cancelled).toBe(false);

    await unmount();
    expect(scheduledRafs[0]!.cancelled).toBe(true);
    // Even if a frame callback fires late, mountedRef exits before querying the DOM or focusing detached nodes.
    const getByIdSpy = vi.spyOn(globalThis.document, 'getElementById');
    scheduledRafs[0]!.cb(0);
    expect(getByIdSpy).not.toHaveBeenCalled();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBeNull();
  });

  it('guards Follow Apply against double-clicks, scopes openItems invalidation, resets query and pick on success, and respects Vietnamese IME on Escape', async () => {
    const list = [
      earlier('a', ME, '2026-11-10T02:00:00.000Z'),
      earlier('b', ME, '2026-11-11T02:00:00.000Z'),
    ];
    seedBothMeetingsCache(open({ inSeries: false, previous: null, items: [] }), list);
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const { container } = await mountNode(<MeetingSeries meetingId="m2" isRecorder={true} startedAt="2026-11-17T02:00:00.000Z" today="2026-12-18" />);

    const searchInput = container.querySelector('[data-testid="series-follow-search"]')!;
    const select = container.querySelector('select')!;
    const applyBtn = findButtonsByText(container, en.meetings.series.followApply)[0]!;
    expect(applyBtn.getAttribute('type')).toBe('button');
    expect(applyBtn.className).toContain('max-md:min-h-11');

    // Type search query and verify Escape during IME composition (isComposing / keyCode 229 / compositionstart) does NOT clear query.
    await act(async () => {
      typeInput(searchInput, 'Họp a');
    });
    expect(searchInput.value).toBe('Họp a');

    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229, bubbles: true, cancelable: true });
      searchInput.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      searchInput.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
    });
    expect(searchInput.value).toBe('Họp a');

    // Plain Escape outside IME clears the search query.
    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(searchInput.value).toBe('');

    // Type query again, pick an earlier meeting, and double-click Apply in the same tick.
    await act(async () => {
      typeInput(searchInput, 'Họp a');
      setSelectValue(select, 'a');
    });
    state.seriesSetGate = deferred();
    await act(async () => {
      clickNode(applyBtn);
      clickNode(applyBtn);
    });
    expect(state.seriesSetCalls).toHaveLength(1);
    expect(state.seriesSetCalls[0]).toEqual({ meetingId: 'm2', previousMeetingId: 'a' });

    state.seriesSetGate.resolve();
    state.seriesSetGate = null;
    await waitUntil(() => searchInput.value === '' && select.value === '', 'Follow Apply reset pick and query');

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'series', 'openItems', { meetingId: 'm2' }],
    });
    expect(state.openItemsFetches).toContain('m2');
    expect(state.openItemsFetches).not.toContain(OTHER_MEETING);
    expect(state.queryClient.getQueryState(['meetings', 'series', 'openItems', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);
  });

  it('guards Follow Leave against double-clicks and settles cleanly without state writes after unmount', async () => {
    seedBothMeetingsCache(open({ inSeries: true }));
    const { container, unmount } = await mountNode(<MeetingSeries meetingId="m2" isRecorder={true} startedAt="2026-11-17T02:00:00.000Z" />);
    const leaveBtn = findButtonsByText(container, en.meetings.series.leave)[0]!;
    expect(leaveBtn.getAttribute('type')).toBe('button');
    expect(leaveBtn.className).toContain('max-md:min-h-11');

    state.seriesSetGate = deferred();
    await act(async () => {
      clickNode(leaveBtn);
      clickNode(leaveBtn);
    });
    expect(state.seriesSetCalls).toHaveLength(1);
    expect(state.seriesSetCalls[0]).toEqual({ meetingId: 'm2', previousMeetingId: null });

    // Unmounting while Follow mutation is in flight must settle cleanly and invalidate only m2.
    await unmount();
    state.seriesSetGate.resolve();
    state.seriesSetGate = null;
    await waitUntil(
      () => state.queryClient.getQueryState(['meetings', 'series', 'openItems', { meetingId: 'm2' }])?.isInvalidated === true,
      'Follow Leave invalidated m2 openItems after unmount',
    );
    expect(state.queryClient.getQueryState(['meetings', 'series', 'openItems', { meetingId: OTHER_MEETING }])?.isInvalidated).toBe(false);
  });
});
