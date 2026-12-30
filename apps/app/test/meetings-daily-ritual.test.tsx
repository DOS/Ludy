// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgendaEvent, BriefFacts, MeetingListItem, MeetingsTodayFacts } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { vietnamDayForMs } from '../src/lib/meeting-prep-copy.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// 2026-12-25 10:00:00 Vietnam time (UTC+7)
const NOW_MS = Date.parse('2026-12-25T03:00:00.000Z');
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const MEETING_1_ID = '00000000-0000-4000-8000-000000000001';
const MEETING_2_ID = '00000000-0000-4000-8000-000000000002';
const AGENDA_1_ID = '00000000-0000-4000-8000-00000000a001';
const AGENDA_2_ID = '00000000-0000-4000-8000-00000000a002';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  fetchedRoutes: [] as string[],
  resolveQueries: false,
  meetings: [] as MeetingListItem[],
  totalOpen: 0,
  todayFacts: { enabled: false, totalMinutes: 0, items: [] } as MeetingsTodayFacts,
  upcomingAgenda: { enabled: false, events: [] as AgendaEvent[] },
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return createElement(PopoverCtx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (render && isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return createElement('button', { type: 'button', ...rest, onClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(PopoverCtx);
      if (!ctx.open) return null;
      return createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'popover-title', ...rest }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              mockState.fetchedRoutes.push(route);
              if (!mockState.resolveQueries) return new Promise(() => undefined);
              if (route === 'org.get') return { role: 'owner', members: [] };
              if (route === 'me.get') return { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'owner' }] };
              if (route === 'meetings.list') return mockState.meetings;
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return mockState.todayFacts;
              if (route === 'meetings.agenda.list') return mockState.upcomingAgenda;
              if (route === 'meetings.actionItems.openList') {
                return {
                  rows: [],
                  hasMore: false,
                  totalOpen: mockState.totalOpen,
                  overdueCount: 0,
                  partyOptions: [],
                  dealOptions: [],
                  projectOptions: [],
                };
              }
              if (route === 'ai.meter') return { aiOn: false, state: 'ok', resetAt: null, percent: null };
              if (route === 'chart.get') return { seats: [], units: [] };
              if (route === 'meetings.assignee.status') return { available: false, reason: 'off', estimate: null };
              if (route === 'meetingPlatform.recordings') return [];
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Fri',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
    } & Record<string, unknown>) => {
      const base = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      const qs = search ? new URLSearchParams(search).toString() : '';
      const suffix = `${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
      return createElement('a', { href: `${base}${suffix}`, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsDailyRitualBar } = await import('../src/components/meetings-daily-ritual-bar.tsx');
const { EMPTY_OPEN_ACTIONS_FILTERS, openActionsInput } = await import('../src/components/meeting-open-actions.tsx');
const { MeetingsPage } = await import('../src/routes/meetings.tsx');

function makeMeeting(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_1_ID,
    title: 'Weekly sync',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: RECORDER_ID,
    startedAt: '2026-12-24T02:00:00.000Z',
    endedAt: '2026-12-24T02:45:00.000Z',
    lengthSeconds: 2700,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-24',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-24T02:00:00.000Z',
    updatedAt: '2026-12-24T02:45:00.000Z',
    labels: [],
    openActionCount: 0,
    ...over,
  };
}

function makeRichBrief(): BriefFacts {
  return {
    previous: {
      meetingId: MEETING_1_ID,
      title: 'Discovery call',
      startedAt: '2026-12-18T03:00:00.000Z',
    },
    decisions: ['Freeze quote scope for phase 1'],
    items: [
      {
        id: '00000000-0000-4000-8000-00000000b001',
        title: 'Confirm bank account details',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: '26/12/2026',
        whenDate: '2026-12-26',
        assigned: false,
        taskStatus: null,
        due: '2026-12-25T17:00:00.000Z',
      },
    ],
    customer: { partyId: '00000000-0000-4000-8000-00000000c001', name: 'Minh Anh Co.' },
    deals: [
      {
        id: '00000000-0000-4000-8000-00000000d001',
        title: 'ERP Rollout',
        stage: 'Proposal',
        amount: '85000000',
        expectedClose: '2027-01-20',
      },
    ],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
  };
}

function makeTodayFacts(vnDay = '2026-12-25'): MeetingsTodayFacts {
  return {
    enabled: true,
    totalMinutes: 90,
    items: [
      {
        event: {
          id: AGENDA_1_ID,
          title: 'Hop bao gia Minh Anh',
          startsAt: `${vnDay}T10:05:00+07:00`,
          endsAt: `${vnDay}T10:45:00+07:00`,
          timeZone: 'Asia/Ho_Chi_Minh',
          joinUrl: 'https://meet.google.com/abc-defg-hij',
          invitees: 4,
          meetingId: null,
        },
        brief: makeRichBrief(),
      },
      {
        event: {
          id: AGENDA_2_ID,
          title: 'Daily standup',
          startsAt: `${vnDay}T09:45:00+07:00`,
          endsAt: `${vnDay}T10:15:00+07:00`,
          timeZone: 'Asia/Ho_Chi_Minh',
          joinUrl: null,
          invitees: 2,
          meetingId: MEETING_2_ID,
        },
        brief: {
          previous: null,
          decisions: [],
          items: [],
          customer: null,
          deals: [],
          supplier: null,
          receivable: null,
          sign: null,
          empty: true,
        },
      },
    ],
  };
}

describe('MeetingsDailyRitualBar component (#12634)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders quiet 1-line setup prompt linking to /$slug/settings/sales#booking-settings when calendar disabled, provider configured, and 0 open follow-ups', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsDailyRitualBar
          slug="acme"
          todayFacts={undefined}
          upcomingAgenda={{ enabled: false, events: [] }}
          meetings={[]}
          serverTotalOpenActions={0}
          openActionsFilterActive={false}
          onToggleOpenActionsFilter={() => undefined}
          onOpenTodayTab={() => undefined}
          onOpenActionsTab={() => undefined}
          canRecord
          hasCalendarProviders
          nowMs={NOW_MS}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="meetings-ritual-setup-prompt"');
    expect(html).toContain('href="/acme/settings/sales#booking-settings"');
    expect(html).not.toContain('bg-primary');
    expect(html).not.toContain('\u2014');
  });

  it('renders today meetings, record/open links, brief toggle, and follow-up controls in VI without bg-primary', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onToggleFilter = vi.fn();
    const onOpenToday = vi.fn();
    const onOpenActions = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingsDailyRitualBar
            slug="acme"
            todayFacts={makeTodayFacts()}
            upcomingAgenda={undefined}
            meetings={[makeMeeting({ id: MEETING_1_ID, openActionCount: 3 })]}
            serverTotalOpenActions={7}
            openActionsFilterActive={false}
            onToggleOpenActionsFilter={onToggleFilter}
            onOpenTodayTab={onOpenToday}
            onOpenActionsTab={onOpenActions}
            nowMs={NOW_MS}
          />
        </IntlProvider>,
      );
    });

    expect(container.querySelector('[data-testid="meetings-ritual-heading"]')?.textContent).toBe('Hôm nay & Việc sau họp');
    expect(container.querySelector('[data-testid="meetings-ritual-open-actions-count"]')?.textContent).toContain('7 việc sau họp đang mở');
    expect(container.querySelector('[data-testid="meetings-ritual-open-meetings-count"]')?.textContent).toContain('1+ cuộc họp còn việc mở');

    const items = container.querySelectorAll('[data-testid="meetings-ritual-today-item"]');
    expect(items).toHaveLength(2);
    // In progress recorded meeting first, starting soon unrecorded second
    expect(container.querySelector('[data-testid="meetings-ritual-open-meeting"]')?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_2_ID}`);
    const recordLink = container.querySelector('[data-testid="meetings-ritual-record-now"]');
    expect(recordLink?.getAttribute('href')).toContain('/acme/meetings/record?');
    expect(recordLink?.getAttribute('href')).toContain(`agendaId=${AGENDA_1_ID}`);
    expect(recordLink?.textContent).toBe('Ghi âm ngay');

    // Expand deterministic brief preview
    const briefToggle = container.querySelector('[data-testid="meetings-ritual-brief-toggle"]');
    expect(briefToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="meetings-ritual-brief-panel"]')).toBeNull();

    await act(async () => {
      briefToggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(briefToggle?.getAttribute('aria-expanded')).toBe('true');
    const panel = container.querySelector('[data-testid="meetings-ritual-brief-panel"]');
    expect(panel?.textContent).toContain('Freeze quote scope for phase 1');
    expect(panel?.textContent).toContain('Confirm bank account details');
    expect(panel?.textContent).toContain('ERP Rollout');
    expect(panel?.textContent).toContain('85.000.000 VND');

    await act(async () => {
      container.querySelector('[data-testid="meetings-ritual-filter-open"]')?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      container.querySelector('[data-testid="meetings-ritual-open-actions-tab"]')?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      container.querySelector('[data-testid="meetings-ritual-open-today-tab"]')?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(onToggleFilter).toHaveBeenCalledTimes(1);
    expect(onOpenActions).toHaveBeenCalledTimes(1);
    expect(onOpenToday).toHaveBeenCalledTimes(1);
  });

  it('triggers onVietnamDayChange when remounted after midnight with yesterday todayDataUpdatedAt', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onDayChange = vi.fn();
    const yesterdayMs = Date.now() - 24 * 60 * 60 * 1000;

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingsDailyRitualBar
            slug="acme"
            todayFacts={makeTodayFacts(vietnamDayForMs(yesterdayMs))}
            upcomingAgenda={undefined}
            meetings={[]}
            serverTotalOpenActions={0}
            openActionsFilterActive={false}
            onToggleOpenActionsFilter={() => undefined}
            onOpenTodayTab={() => undefined}
            onOpenActionsTab={() => undefined}
            onVietnamDayChange={onDayChange}
            todayDataUpdatedAt={yesterdayMs}
          />
        </IntlProvider>,
      );
    });

    expect(onDayChange).toHaveBeenCalledTimes(1);
  });
});

describe('MeetingsPage Daily Ritual integration (#12634)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.resolveQueries = false;
  });

  beforeEach(() => {
    mockState.client.clear();
    mockState.fetchedRoutes.length = 0;
    mockState.meetings = [];
    mockState.totalOpen = 0;
    mockState.todayFacts = makeTodayFacts(vietnamDayForMs(Date.now()));
    mockState.upcomingAgenda = {
      enabled: true,
      events: mockState.todayFacts.items.map((item) => item.event),
    };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('auto-loads today.facts when calendar is enabled, wires Today badge, filter toggle, and Actions jump, and keeps header CTA singular', async () => {
    mockState.resolveQueries = true;
    const meetings = [
      makeMeeting({ id: MEETING_1_ID, title: 'Follow-up review', openActionCount: 2 }),
      makeMeeting({ id: MEETING_2_ID, title: 'Daily standup', openActionCount: 0 }),
    ];
    mockState.meetings = meetings;
    mockState.totalOpen = 4;
    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    mockState.client.setQueryData(['me', 'get'], { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'owner' }] });
    mockState.client.setQueryData(['meetings', 'list', { limit: 200 }], meetings);
    mockState.client.setQueryData(['meetings', 'sample', 'status'], { dismissed: true });
    mockState.client.setQueryData(
      ['meetings', 'actionItems', 'openList', openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0)],
      { rows: [], hasMore: false, totalOpen: 4, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] },
    );
    mockState.client.setQueryData(['meetingPlatform', 'recordings'], []);

    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/acme/meetings', search: '', hash: '' };
    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, u) => {
        const q = u.indexOf('?');
        loc.search = q >= 0 ? u.slice(q) : '';
      },
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      for (let i = 0; i < 12 && !mockState.fetchedRoutes.includes('meetings.today.facts'); i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        });
      }

      expect(mockState.fetchedRoutes).toContain('meetings.today.facts');
      expect(container.querySelector('[data-testid="meetings-tab-today"]')?.textContent).toContain('2');
      expect(container.querySelector('[data-testid="meetings-daily-ritual-bar"]')).toBeNull();

      // Header primary CTA remains singular
      const primaryButtons = container
        .querySelectorAll('[data-slot="button"], a')
        .filter((el) => el.className.includes('bg-primary'));
      expect(primaryButtons).toHaveLength(1);

      // Filter toggle inside unified Filter & Group popover filters the list
      const filterTrigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
      expect(filterTrigger).not.toBeNull();
      await act(async () => {
        filterTrigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const filterBtn = container.querySelector('[data-testid="meetings-preset-open-actions"]');
      expect(filterBtn?.getAttribute('aria-pressed')).toBe('false');
      await act(async () => {
        filterBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(filterBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);

      // Jump to Actions tab directly
      const actionsBtn = container.querySelector('[data-testid="meetings-tab-actions"]');
      await act(async () => {
        actionsBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="meetings-tab-actions"]')?.getAttribute('aria-selected')).toBe('true');
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});
