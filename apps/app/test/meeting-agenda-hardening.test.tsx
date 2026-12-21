// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingAgenda (#11022): AgendaAttach synchronous double-submit lock and epoch/org fencing,
// collision-free useId() ARIA wiring, hidden active search filter trap prevention, pure title/date/duration/route hygiene,
// and memoized agenda projections across 30s live clock ticks.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgendaEvent, AgendaPrep, BriefFacts } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type LinkInput = { agendaId: string; meetingId: string | null };

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  linkCalls: [] as LinkInput[],
  linkImpl: null as null | ((input: LinkInput) => Promise<unknown>),
  memoCounts: {
    formatBriefPrepPlainText: 0,
    countTodayAgendaItems: 0,
    filterTodayAgendaItems: 0,
    countUpcomingAgendaItems: 0,
    filterUpcomingAgendaEvents: 0,
  },
}));

vi.mock('../src/lib/meeting-prep-copy.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-prep-copy.ts')>();
  return {
    ...actual,
    formatBriefPrepPlainText: (...args: Parameters<typeof actual.formatBriefPrepPlainText>) => {
      state.memoCounts.formatBriefPrepPlainText += 1;
      return actual.formatBriefPrepPlainText(...args);
    },
    countTodayAgendaItems: (...args: Parameters<typeof actual.countTodayAgendaItems>) => {
      state.memoCounts.countTodayAgendaItems += 1;
      return actual.countTodayAgendaItems(...args);
    },
    filterTodayAgendaItems: (...args: Parameters<typeof actual.filterTodayAgendaItems>) => {
      state.memoCounts.filterTodayAgendaItems += 1;
      return actual.filterTodayAgendaItems(...args);
    },
    countUpcomingAgendaItems: (...args: Parameters<typeof actual.countUpcomingAgendaItems>) => {
      state.memoCounts.countUpcomingAgendaItems += 1;
      return actual.countUpcomingAgendaItems(...args);
    },
    filterUpcomingAgendaEvents: (...args: Parameters<typeof actual.filterUpcomingAgendaEvents>) => {
      state.memoCounts.filterUpcomingAgendaEvents += 1;
      return actual.filterUpcomingAgendaEvents(...args);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            if (path.join('.') === 'meetings.agenda.link') {
              const typed = input as LinkInput;
              state.linkCalls.push(typed);
              if (state.linkImpl !== null) return state.linkImpl(typed);
              return { agendaId: typed.agendaId, meetingId: typed.meetingId };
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
    getCurrentOrg: () => state.currentOrg,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          'data-params': JSON.stringify(params ?? {}),
          'data-search': JSON.stringify(search ?? {}),
          ...rest,
        },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  AgendaAttach,
  TodayAgenda,
  UpcomingAgenda,
  formatSafeAgendaDuration,
  isRealIsoDay,
  safeEventTitle,
  sanitizeRecordTitleParam,
} = await import('../src/components/meeting-agenda.tsx');

const domHarness = createScopedDomHarness();

const EMPTY_BRIEF: BriefFacts = {
  previous: null,
  decisions: [],
  items: [],
  customer: null,
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
  empty: true,
};

const makeBrief = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  ...EMPTY_BRIEF,
  decisions: ['Chốt báo giá Pilot'],
  empty: false,
  ...over,
});

const makeEvent = (over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id: 'ev-1',
  title: 'Họp định kỳ khách hàng',
  startsAt: '2026-12-18T02:00:00.000Z',
  endsAt: '2026-12-18T03:00:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  invitees: 3,
  meetingId: null,
  ...over,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const render = async (nextNode: ReactNode = initialNode) => {
    await act(async () => {
      root.render(wrap(nextNode, locale));
    });
  };
  return { container, root, render };
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('MeetingAgenda pure hardening helpers (#11022)', () => {
  it('sanitizeRecordTitleParam strips control/bidi/lone surrogates, normalizes NFC, and slices by Unicode code points', () => {
    expect(sanitizeRecordTitleParam('  Họp\u202E\u200B\u0000 với\n\tkhách  ')).toBe('Họp với khách');
    // NFD e + combining acute normalizes to single NFC code point é.
    const nfd = 'e\u0301'.repeat(200);
    const normalized = sanitizeRecordTitleParam(nfd, 200);
    expect(Array.from(normalized)).toHaveLength(200);
    expect(normalized).toBe('é'.repeat(200));

    // Astral emoji at boundary 200 must never split UTF-16 surrogate pair.
    const boundary = `${'a'.repeat(199)}🚀tail`;
    const sliced = sanitizeRecordTitleParam(boundary, 200);
    expect(sliced).toBe(`${'a'.repeat(199)}🚀`);
    expect(/\p{Cs}/u.test(sliced)).toBe(false);

    // Lone surrogates are stripped; ZWJ emoji sequences are preserved; joiner-only strings fall back to empty.
    expect(sanitizeRecordTitleParam(`Hello\uD800World\uDC00`)).toBe('HelloWorld');
    expect(sanitizeRecordTitleParam('Team 👨‍👩‍👧‍👦 sync')).toBe('Team 👨‍👩‍👧‍👦 sync');
    expect(sanitizeRecordTitleParam('   \u200B\u202E  ')).toBe('');
    expect(sanitizeRecordTitleParam('\u200D\u200C  ')).toBe('');
    expect(sanitizeRecordTitleParam('hello', 0)).toBe('');
    expect(sanitizeRecordTitleParam('hello', Number.NaN)).toBe('');
  });

  it('safeEventTitle cleans bidi/control chars and falls back on empty or whitespace-only titles', () => {
    expect(safeEventTitle('   \t\n ', 'Untitled')).toBe('Untitled');
    expect(safeEventTitle('\u200B\u202E   ', 'Untitled')).toBe('Untitled');
    expect(safeEventTitle(null, 'Untitled')).toBe('Untitled');
    expect(safeEventTitle('  Họp\u202E quý 4  ', 'Untitled')).toBe('Họp quý 4');
    expect(safeEventTitle('e\u0301', 'Untitled')).toBe('é');
  });

  it('formatSafeAgendaDuration clamps non-finite, negative, and fractional minutes cleanly', () => {
    const labels = {
      durationM: (m: string) => `${m} min`,
      durationH: (h: string) => `${h} h`,
      durationHM: (h: string, m: string) => `${h} h ${m} min`,
    };
    expect(formatSafeAgendaDuration(45, labels)).toBe('45 min');
    expect(formatSafeAgendaDuration(120, labels)).toBe('2 h');
    expect(formatSafeAgendaDuration(150, labels)).toBe('2 h 30 min');
    expect(formatSafeAgendaDuration(90.9, labels)).toBe('1 h 30 min');
    expect(formatSafeAgendaDuration(-45, labels)).toBe('0 min');
    expect(formatSafeAgendaDuration(Number.NaN, labels)).toBe('0 min');
    expect(formatSafeAgendaDuration(Number.POSITIVE_INFINITY, labels)).toBe('0 min');
  });

  it('isRealIsoDay accepts valid dates and rejects impossible Gregorian calendar dates', () => {
    expect(isRealIsoDay('2026-02-28')).toBe(true);
    expect(isRealIsoDay('2024-02-29')).toBe(true);
    expect(isRealIsoDay('2026-12-20')).toBe(true);
    expect(isRealIsoDay('2025-02-29')).toBe(false);
    expect(isRealIsoDay('2026-02-31')).toBe(false);
    expect(isRealIsoDay('2026-04-31')).toBe(false);
    expect(isRealIsoDay('2026-00-10')).toBe(false);
    expect(isRealIsoDay('2026-13-01')).toBe(false);
    expect(isRealIsoDay('not-a-date')).toBe(false);
    expect(isRealIsoDay(' 2026-12-20 ')).toBe(false);
  });
});

describe('AgendaAttach race lock, org/epoch fencing, and ARIA wiring (#11022)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.linkCalls.length = 0;
    state.linkImpl = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('blocks synchronous double-click on Attach and Unlink and exposes loading + aria-describedby on Unlink', async () => {
    const attachDeferred = deferred<unknown>();
    state.linkImpl = () => attachDeferred.promise;
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm1' }], {
      meetingId: 'm1',
      linked: null,
      suggestion: makeEvent({ id: 'a1', title: 'Họp giao ban sáng' }),
    });

    const { container, render } = mount(<AgendaAttach meetingId="m1" />, 'vi');
    await render();

    const attachBtn = container.querySelector('[data-testid="meeting-agenda-attach"]');
    expect(attachBtn).not.toBeNull();
    expect(attachBtn?.className).toContain('max-md:min-h-11');
    const suggestionDescribedId = attachBtn?.getAttribute('aria-describedby') ?? '';
    expect(suggestionDescribedId).toBeTruthy();
    expect(container.querySelector(`[id="${suggestionDescribedId}"]`)?.textContent).toBe('Họp giao ban sáng');

    // Synchronous double click before React re-renders triggers only ONE mutation call.
    await act(async () => {
      attachBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      attachBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(1);
    expect(state.linkCalls[0]).toEqual({ agendaId: 'a1', meetingId: 'm1' });

    await act(async () => {
      attachDeferred.resolve({ agendaId: 'a1', meetingId: 'm1' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe(
      viMessages.meetings.agenda.attachedStatus,
    );

    // Switch to linked state and verify Unlink synchronous double-click lock, loading state, and aria-describedby.
    const unlinkDeferred = deferred<unknown>();
    state.linkImpl = () => unlinkDeferred.promise;
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm1' }], {
      meetingId: 'm1',
      linked: makeEvent({ id: 'a1', title: 'Họp giao ban sáng', meetingId: 'm1' }),
      suggestion: null,
    });
    await render(<AgendaAttach meetingId="m1" />);

    const unlinkBtn = container.querySelector('[data-testid="meeting-agenda-unlink"]');
    expect(unlinkBtn).not.toBeNull();
    expect(unlinkBtn?.className).toContain('max-md:min-h-11');
    const linkedDescribedId = unlinkBtn?.getAttribute('aria-describedby') ?? '';
    expect(linkedDescribedId).toBeTruthy();
    expect(linkedDescribedId).not.toMatch(/\s/);
    expect(container.querySelector(`[id="${linkedDescribedId}"]`)?.textContent).toBe('Họp giao ban sáng');

    await act(async () => {
      unlinkBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      unlinkBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(2);
    expect(state.linkCalls[1]).toEqual({ agendaId: 'a1', meetingId: null });
    expect(unlinkBtn?.hasAttribute('disabled')).toBe(true);
    expect(unlinkBtn?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      unlinkDeferred.resolve({ agendaId: 'a1', meetingId: null });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe(
      viMessages.meetings.agenda.unlinkedStatus,
    );
  });

  it('fences stale onSuccess, refreshAgenda, and onError across org switches and meeting re-entry', async () => {
    const pendingSuccess = deferred<unknown>();
    state.linkImpl = () => pendingSuccess.promise;

    const agendaKey = ['meetings', 'agenda'];
    const prepKey = ['meetings', 'agenda', 'prep'];
    const todayKey = ['meetings', 'today'];
    state.client.setQueryData(agendaKey, { seeded: 'org-a' });
    state.client.setQueryData(prepKey, { seeded: 'org-a' });
    state.client.setQueryData(todayKey, { seeded: 'org-a' });
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm1' }], {
      meetingId: 'm1',
      linked: null,
      suggestion: makeEvent({ id: 'a1', title: 'Họp org A' }),
    });

    const { container, render } = mount(<AgendaAttach meetingId="m1" />, 'vi');
    await render();

    await act(async () => {
      container
        .querySelector('[data-testid="meeting-agenda-attach"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(1);

    // Org switches to org-b before org-a's mutation resolves -> cache & UI in org-b must NOT be touched.
    state.currentOrg = 'org-b';
    state.client.setQueryData(agendaKey, { seeded: 'org-b' });
    state.client.setQueryData(prepKey, { seeded: 'org-b' });
    state.client.setQueryData(todayKey, { seeded: 'org-b' });

    await act(async () => {
      pendingSuccess.resolve({ agendaId: 'a1', meetingId: 'm1' });
      await flushMicrotasks();
    });

    expect(state.client.getQueryState(agendaKey)?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(prepKey)?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(todayKey)?.isInvalidated).toBe(false);
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe('');

    // Re-render in org-b, trigger failing mutation, then switch to org-c before rejection -> error must NOT leak.
    await render(<AgendaAttach meetingId="m1" />);
    const pendingError = deferred<unknown>();
    state.linkImpl = () => pendingError.promise;

    await act(async () => {
      container
        .querySelector('[data-testid="meeting-agenda-attach"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(2);

    state.currentOrg = 'org-c';
    await act(async () => {
      pendingError.reject(new Error('Org B failure'));
      await flushMicrotasks();
    });
    await render(<AgendaAttach meetingId="m1" />);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Switching meetingId m1 -> m2 while m1 is in flight allows m2 to submit, and m1's late settle must NOT clear m2's lock.
    const m1Pending = deferred<unknown>();
    const m2Pending = deferred<unknown>();
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm2' }], {
      meetingId: 'm2',
      linked: null,
      suggestion: makeEvent({ id: 'a2', title: 'Họp m2' }),
    });
    state.linkImpl = () => m1Pending.promise;

    await act(async () => {
      container
        .querySelector('[data-testid="meeting-agenda-attach"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(3);

    await render(<AgendaAttach meetingId="m2" />);
    state.linkImpl = () => m2Pending.promise;
    const m2AttachBtn = container.querySelector('[data-testid="meeting-agenda-attach"]');
    await act(async () => {
      m2AttachBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(4);

    // m1 settles late in the same org: refreshes org-c agenda cache without leaking UI feedback or clearing m2's active in-flight lock.
    await act(async () => {
      m1Pending.resolve({ agendaId: 'a1', meetingId: 'm1' });
      await flushMicrotasks();
    });
    expect(state.client.getQueryState(agendaKey)?.isInvalidated).toBe(true);
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe('');

    // Extra click on m2 while m2 is still pending must stay blocked!
    await act(async () => {
      m2AttachBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(4);

    // Re-seed cache; once m2 resolves in matching org & seq, cache invalidates and status announces.
    state.client.setQueryData(agendaKey, { seeded: 'org-c-fresh' });
    await act(async () => {
      m2Pending.resolve({ agendaId: 'a2', meetingId: 'm2' });
      await flushMicrotasks();
    });
    expect(state.client.getQueryState(agendaKey)?.isInvalidated).toBe(true);
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe(
      viMessages.meetings.agenda.attachedStatus,
    );
  });

  it('refreshes same-org cache on unmount settle while skipping local state updates, and skips invalidation if org changed', async () => {
    const pendingSameOrg = deferred<unknown>();
    state.linkImpl = () => pendingSameOrg.promise;

    const agendaKey = ['meetings', 'agenda'];
    state.client.setQueryData(agendaKey, { seeded: 'org-a' });
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm-unmount' }], {
      meetingId: 'm-unmount',
      linked: null,
      suggestion: makeEvent({ id: 'a-unmount', title: 'Họp sắp đóng' }),
    });

    const { container, root, render } = mount(<AgendaAttach meetingId="m-unmount" />, 'vi');
    await render();

    await act(async () => {
      container
        .querySelector('[data-testid="meeting-agenda-attach"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.linkCalls).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      pendingSameOrg.resolve({ agendaId: 'a-unmount', meetingId: 'm-unmount' });
      await flushMicrotasks();
    });
    expect(state.client.getQueryState(agendaKey)?.isInvalidated).toBe(true);

    // If org also switched before unmount settle, cache invalidation is blocked.
    const pendingCrossOrg = deferred<unknown>();
    state.linkImpl = () => pendingCrossOrg.promise;
    state.client.setQueryData(agendaKey, { seeded: 'org-a-2' });

    const second = mount(<AgendaAttach meetingId="m-unmount" />, 'vi');
    await second.render();
    await act(async () => {
      second.container
        .querySelector('[data-testid="meeting-agenda-attach"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    await act(async () => {
      second.root.unmount();
    });
    domHarness.setMountedRoot(null);
    state.currentOrg = 'org-b';
    state.client.setQueryData(agendaKey, { seeded: 'org-b' });

    await act(async () => {
      pendingCrossOrg.resolve({ agendaId: 'a-unmount', meetingId: 'm-unmount' });
      await flushMicrotasks();
    });
    expect(state.client.getQueryState(agendaKey)?.isInvalidated).toBe(false);
  });
});

describe('TodayAgenda & UpcomingAgenda DOM IDs, search trap, route/date hygiene, and memoization (#11022)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'acme';
    state.linkCalls.length = 0;
    state.linkImpl = null;
    state.memoCounts.formatBriefPrepPlainText = 0;
    state.memoCounts.countTodayAgendaItems = 0;
    state.memoCounts.filterTodayAgendaItems = 0;
    state.memoCounts.countUpcomingAgendaItems = 0;
    state.memoCounts.filterUpcomingAgendaEvents = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('generates collision-free useId() heading and row IDs even with duplicate mounts and special chars in event.id', () => {
    const weirdId = 'evt 1/2 "quoted" <bad>';
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 60,
      items: [{ event: makeEvent({ id: weirdId, title: 'Họp đặc biệt' }), brief: EMPTY_BRIEF }],
    });
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], {
      enabled: true,
      events: [makeEvent({ id: weirdId, title: 'Họp sắp tới' })],
    });

    const html = renderToStaticMarkup(
      wrap(
        <div>
          <TodayAgenda slug="acme" />
          <TodayAgenda slug="acme" />
          <UpcomingAgenda slug="acme" />
          <UpcomingAgenda slug="acme" />
        </div>,
        'en',
      ),
    );

    // No static global heading IDs or raw event.id interpolations remain.
    expect(html).not.toContain('id="meeting-agenda-title"');
    expect(html).not.toContain('id="meeting-upcoming-title"');
    expect(html).not.toContain('agenda-event-');
    expect(html).not.toContain('upcoming-event-');

    const h2Ids = Array.from(html.matchAll(/<h2 id="([^"]+)"/g), (m) => m[1] ?? '');
    expect(h2Ids).toHaveLength(4);
    expect(new Set(h2Ids).size).toBe(4);
    for (const id of h2Ids) {
      expect(id).not.toMatch(/\s/);
      expect(html).toContain(`aria-labelledby="${id}"`);
    }

    const rowTitleIds = Array.from(html.matchAll(/<span id="([^"]+)"[^>]*>Họp (?:đặc biệt|sắp tới)<\/span>/g), (m) => m[1] ?? '');
    expect(rowTitleIds).toHaveLength(4);
    expect(new Set(rowTitleIds).size).toBe(4);
    for (const id of rowTitleIds) {
      expect(id).not.toMatch(/\s/);
      expect(html).toContain(`aria-describedby="${id}"`);
    }

    // TodayAgenda <ul> carries aria-label (React escapes apostrophe in static HTML attributes).
    expect(html).toContain(`<ul aria-label="${en.meetings.agenda.title.replaceAll("'", '&#x27;')}"`);
  });

  it('keeps TodayAgenda search input visible when refetch reduces items below 4 while a query is active', async () => {
    const items4 = [
      { event: makeEvent({ id: 'e1', title: 'Họp kế hoạch Q1' }), brief: EMPTY_BRIEF },
      { event: makeEvent({ id: 'e2', title: 'Họp tài chính' }), brief: EMPTY_BRIEF },
      { event: makeEvent({ id: 'e3', title: 'Họp nhân sự' }), brief: EMPTY_BRIEF },
      { event: makeEvent({ id: 'e4', title: 'Họp vận hành' }), brief: EMPTY_BRIEF },
    ];
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 240,
      items: items4,
    });

    const { container, render } = mount(<TodayAgenda slug="acme" nowMs={Date.parse('2026-12-18T01:00:00.000Z')} />, 'vi');
    await render();

    const searchInput = container.querySelector('[data-testid="meeting-agenda-search"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setInputValue(searchInput!, 'tai chinh');
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(1);

    // Refetch reduces items from 4 down to 2: search input MUST stay visible while searchQuery !== ''.
    await act(async () => {
      state.client.setQueryData(['meetings', 'today', 'facts'], {
        enabled: true,
        totalMinutes: 120,
        items: items4.slice(0, 2),
      });
      await flushMicrotasks();
    });
    const stillVisibleInput = container.querySelector('[data-testid="meeting-agenda-search"]');
    expect(stillVisibleInput).not.toBeNull();
    expect(stillVisibleInput?.value).toBe('tai chinh');
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(1);

    // Clearing the query while items.length < 4 restores all 2 items and hides the search bar cleanly.
    await act(async () => {
      stillVisibleInput?.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="meeting-agenda-search"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(2);
  });

  it('guards unsafe meetingId and empty slug links, clamps invalid counts/durations, rejects impossible dates, and sanitizes record params', () => {
    const longEmojiTitle = `${'a'.repeat(199)}🚀\u202Eextra`;
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: Number.NaN,
      items: [
        { event: makeEvent({ id: 'e-unsafe', title: '   \t\n  ', meetingId: '../settings', invitees: -4 }), brief: EMPTY_BRIEF },
        { event: makeEvent({ id: 'e-emoji', title: longEmojiTitle, meetingId: null, invitees: Number.NaN }), brief: EMPTY_BRIEF },
      ],
    });
    const todayHtml = renderToStaticMarkup(wrap(<TodayAgenda slug="acme" />, 'en'));
    expect(todayHtml).not.toContain('NaN');
    expect(todayHtml).toContain('0 min');
    expect(todayHtml).toContain(en.meetings.agenda.untitled);
    expect(todayHtml).not.toContain('../settings');
    expect(todayHtml).not.toContain('invited');
    // Record search title is bidi-stripped and code-point sliced to 200 without splitting 🚀.
    const expectedSliced = `${'a'.repeat(199)}🚀`;
    expect(todayHtml).toContain(`&quot;title&quot;:&quot;${expectedSliced}&quot;`);

    // Empty slug omits record and recorded links completely.
    const emptySlugHtml = renderToStaticMarkup(wrap(<TodayAgenda slug="   " />, 'en'));
    expect(emptySlugHtml).not.toContain('data-testid="meeting-agenda-record"');
    expect(emptySlugHtml).not.toContain('href="/');

    // UpcomingAgenda rejects impossible dates like 2026-02-31 in prep and event startsAt, and gates unsafe meetingId.
    const badPrep: AgendaPrep = {
      enabled: true,
      items: [
        {
          agendaId: 'up-bad',
          previousMeetingId: 'm-ok',
          previousMeetingTitle: '   ',
          previousMeetingDate: '2026-02-31T02:00:00.000Z',
          decisions: ['Giữ nguyên tiến độ'],
          openActions: [{ title: 'Kiểm tra ngày', dueDate: '2026-02-31' }],
        },
      ],
    };
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], {
      enabled: true,
      events: [
        makeEvent({ id: 'up-bad', title: '   ', startsAt: '2026-02-31T02:00:00.000Z', endsAt: '2026-02-31T03:00:00.000Z', invitees: -2, meetingId: null }),
        makeEvent({ id: 'up-trav', title: 'Recorded traversal', meetingId: '../evil', invitees: 2.9 }),
      ],
    });
    state.client.setQueryData(['meetings', 'agenda', 'prep'], badPrep);
    const upcomingHtml = renderToStaticMarkup(wrap(<UpcomingAgenda slug="acme" />, 'en'));
    expect(upcomingHtml).toContain(en.meetings.agenda.untitled);
    expect(upcomingHtml).not.toContain('03/03/2026');
    expect(upcomingHtml).not.toContain('31/02/2026');
    expect(upcomingHtml).not.toContain('data-testid="meeting-upcoming-recorded"');
    expect(upcomingHtml).not.toContain('../evil');
    expect(upcomingHtml).toContain('2 invited');
  });

  it('memoizes TodayAgenda and UpcomingAgenda projections across 30s live clock ticks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T01:40:00.000Z'));

    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 60,
      items: [
        {
          event: makeEvent({
            id: 'tick-1',
            title: 'Họp kiểm tra memo',
            startsAt: '2026-12-18T02:00:00.000Z',
            endsAt: '2026-12-18T03:00:00.000Z',
          }),
          brief: makeBrief(),
        },
      ],
    });
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], {
      enabled: true,
      events: [
        makeEvent({
          id: 'up-tick-1',
          title: 'Họp sắp tới memo',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T03:00:00.000Z',
        }),
      ],
    });
    state.client.setQueryData(['meetings', 'agenda', 'prep'], {
      enabled: true,
      items: [],
    } satisfies AgendaPrep);

    const { container, render } = mount(
      <div>
        <TodayAgenda slug="acme" />
        <UpcomingAgenda slug="acme" />
      </div>,
      'vi',
    );
    await render();
    // Initial render computes quickPrepTexts in TodayAgenda (1) and BriefBody prepText (1) = 2 total.
    expect(state.memoCounts.formatBriefPrepPlainText).toBe(2);
    expect(state.memoCounts.countTodayAgendaItems).toBe(1);
    expect(state.memoCounts.filterTodayAgendaItems).toBe(1);
    expect(state.memoCounts.countUpcomingAgendaItems).toBe(1);
    expect(state.memoCounts.filterUpcomingAgendaEvents).toBe(1);
    expect(container.querySelectorAll('[data-testid="meeting-agenda-status-starting-soon"]')).toHaveLength(0);

    // Advance 6 minutes (12 x 30s ticks) into starting-soon window: both badges appear, memoized projections stay unchanged!
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-status-starting-soon"]')).toHaveLength(2);
    expect(state.memoCounts.formatBriefPrepPlainText).toBe(2);
    expect(state.memoCounts.countTodayAgendaItems).toBe(1);
    expect(state.memoCounts.filterTodayAgendaItems).toBe(1);
    expect(state.memoCounts.countUpcomingAgendaItems).toBe(1);
    expect(state.memoCounts.filterUpcomingAgendaEvents).toBe(1);
  });
});
