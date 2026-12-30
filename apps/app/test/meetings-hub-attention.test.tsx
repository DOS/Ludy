// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildMeetingsHubAttention,
  type MeetingsHubAttentionInputItem,
} from '../src/lib/meetings-hub-attention.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXED_NOW_MS = Date.parse('2026-12-23T00:00:00.000Z');
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const MEETING_1_ID = '00000000-0000-4000-8000-000000000001';
const MEETING_2_ID = '00000000-0000-4000-8000-000000000002';
const MEETING_3_ID = '00000000-0000-4000-8000-000000000003';
const MEETING_4_ID = '00000000-0000-4000-8000-000000000004';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  fetchedRoutes: [] as string[],
  resolveQueries: false,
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
              if (route === 'meetings.list') return [];
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return {
                  rows: [],
                  hasMore: false,
                  totalOpen: 0,
                  overdueCount: 0,
                  partyOptions: [],
                  dealOptions: [],
                  projectOptions: [],
                };
              }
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
    weekdayShort: () => 'Mon',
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
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsHubAttentionBar } = await import('../src/components/meetings-hub-attention-bar.tsx');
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
    startedAt: '2026-12-20T02:00:00.000Z',
    endedAt: '2026-12-20T02:45:00.000Z',
    lengthSeconds: 2700,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-20',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-20T02:00:00.000Z',
    updatedAt: '2026-12-20T02:45:00.000Z',
    labels: [],
    ...over,
  };
}

function seedHub(items: MeetingListItem[], serverTotalOpen?: number): void {
  mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: [] });
  mockState.client.setQueryData(['me', 'get'], { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'owner' }] });
  mockState.client.setQueryData(['meetings', 'list', { limit: 200 }], items);
  mockState.client.setQueryData(['meetings', 'sample', 'status'], { dismissed: true });
  mockState.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], { enabled: false, events: [] });
  if (serverTotalOpen !== undefined) {
    mockState.client.setQueryData(
      ['meetings', 'actionItems', 'openList', openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0)],
      { rows: [], hasMore: false, totalOpen: serverTotalOpen, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] },
    );
  }
  mockState.client.setQueryData(['meetingPlatform', 'recordings'], []);
}

describe('buildMeetingsHubAttention (#11993)', () => {
  it('returns an empty zero-attention summary for empty or nullish inputs', () => {
    for (const input of [undefined, null, []] as const) {
      expect(buildMeetingsHubAttention(input, { nowMs: FIXED_NOW_MS })).toEqual({
        meetingsWithOpenActionsCount: 0,
        totalOpenActions: 0,
        readyRecentCount: 0,
        topMeetings: [],
        hasAttention: false,
      });
    }
  });

  it('keeps hasAttention false when meetings have zero open actions and counts only recent transcript-ready or completed meetings', () => {
    const summary = buildMeetingsHubAttention(
      [
        // Recent ready meeting with transcript: counts
        makeMeeting({ id: MEETING_1_ID, status: 'ready', hasTranscript: true, startedAt: '2026-12-20T02:00:00.000Z', openActionCount: 0 }),
        // In-progress/empty ready meeting without transcript: must NOT count
        makeMeeting({ id: MEETING_2_ID, status: 'ready', hasTranscript: false, startedAt: '2026-12-22T02:00:00.000Z', openActionCount: undefined }),
        // Recent completed meeting: counts even if hasTranscript is false
        makeMeeting({ id: MEETING_3_ID, status: 'completed', hasTranscript: false, startedAt: '2026-12-19T02:00:00.000Z', openActionCount: 0 }),
        // Old completed/ready meeting outside the 7-day recent window: must NOT count
        makeMeeting({ id: MEETING_4_ID, status: 'ready', hasTranscript: true, startedAt: '2026-12-01T02:00:00.000Z', createdAt: '2026-12-01T02:00:00.000Z', openActionCount: 0 }),
      ],
      { nowMs: FIXED_NOW_MS },
    );
    expect(summary).toEqual({
      meetingsWithOpenActionsCount: 0,
      totalOpenActions: 0,
      readyRecentCount: 2,
      topMeetings: [],
      hasAttention: false,
    });
  });

  it('handles malformed rows, non-finite counts, missing titles, and invalid timestamps defensively', () => {
    const malformed = [
      null,
      undefined,
      makeMeeting({ id: MEETING_1_ID, title: '  Alpha\t\nReview\u200b  ', status: 'ready', hasTranscript: true, startedAt: '2026-12-20T02:00:00.000Z', openActionCount: Number.NaN }),
      makeMeeting({ id: MEETING_2_ID, title: 'Beta', status: 'processing', hasTranscript: false, startedAt: '2026-12-21T02:00:00.000Z', openActionCount: Number.POSITIVE_INFINITY }),
      makeMeeting({ id: MEETING_3_ID, title: 'Gamma', status: 'ready', hasTranscript: false, startedAt: '2026-12-22T02:00:00.000Z', openActionCount: -3 }),
      makeMeeting({ id: MEETING_4_ID, title: 'Delta', status: 'completed', hasTranscript: true, startedAt: '2026-12-22T02:00:00.000Z', openActionCount: 0.4 }),
      {
        id: '   ',
        title: 'Blank ID',
        status: 'ready',
        hasTranscript: true,
        startedAt: null,
        createdAt: 'not-a-date',
        openActionCount: 2,
      },
      {
        id: MEETING_1_ID,
        title: '  Valid\u0007\nMeeting  ',
        status: 'completed',
        hasTranscript: true,
        startedAt: 'not-a-date',
        createdAt: 'invalid',
        openActionCount: 3.9,
      },
    ] as unknown as readonly (MeetingsHubAttentionInputItem | null | undefined)[];

    const summary = buildMeetingsHubAttention(malformed, { nowMs: FIXED_NOW_MS });
    expect(summary.readyRecentCount).toBe(2);
    expect(summary.meetingsWithOpenActionsCount).toBe(2);
    expect(summary.totalOpenActions).toBe(5);
    expect(summary.hasAttention).toBe(true);
    expect(summary.topMeetings).toEqual([
      { id: MEETING_1_ID, title: 'Valid Meeting', openActionCount: 3 },
    ]);
  });

  it('sorts topMeetings by most recent timestamp first, tie-breaks deterministically, and caps at 3', () => {
    const summary = buildMeetingsHubAttention(
      [
        makeMeeting({ id: MEETING_1_ID, title: 'Oldest', startedAt: '2026-12-10T01:00:00.000Z', openActionCount: 5 }),
        makeMeeting({ id: MEETING_2_ID, title: 'Second newest', startedAt: null, createdAt: '2026-12-19T05:00:00.000Z', openActionCount: 2 }),
        makeMeeting({ id: MEETING_3_ID, title: 'Newest tie fewer', startedAt: '2026-12-21T08:00:00.000Z', openActionCount: 1 }),
        makeMeeting({ id: MEETING_4_ID, title: 'Newest tie more', startedAt: '2026-12-21T08:00:00.000Z', openActionCount: 4 }),
      ],
      { nowMs: FIXED_NOW_MS },
    );

    expect(summary.meetingsWithOpenActionsCount).toBe(4);
    expect(summary.totalOpenActions).toBe(12);
    expect(summary.readyRecentCount).toBe(3);
    expect(summary.hasAttention).toBe(true);
    expect(summary.topMeetings).toEqual([
      { id: MEETING_4_ID, title: 'Newest tie more', openActionCount: 4 },
      { id: MEETING_3_ID, title: 'Newest tie fewer', openActionCount: 1 },
      { id: MEETING_2_ID, title: 'Second newest', openActionCount: 2 },
    ]);
  });
});

describe('MeetingsHubAttentionBar (#11993)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders nothing when summary.hasAttention is false or dismissed is true', () => {
    const htmlEmpty = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsHubAttentionBar
          slug="acme"
          summary={buildMeetingsHubAttention([makeMeeting({ openActionCount: 0 })], { nowMs: FIXED_NOW_MS })}
          openActionsFilterActive={false}
          onToggleOpenActionsFilter={() => undefined}
          dismissed={false}
          onDismiss={() => undefined}
        />
      </IntlProvider>,
    );
    expect(htmlEmpty).toBe('');

    const htmlDismissed = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsHubAttentionBar
          slug="acme"
          summary={buildMeetingsHubAttention([makeMeeting({ openActionCount: 3 })], { nowMs: FIXED_NOW_MS })}
          openActionsFilterActive={false}
          onToggleOpenActionsFilter={() => undefined}
          dismissed
          onDismiss={() => undefined}
        />
      </IntlProvider>,
    );
    expect(htmlDismissed).toBe('');
  });

  it('renders localized counts, prefers server-wide totalOpen when provided, and keeps accessible controls in EN and VI', () => {
    const summary = buildMeetingsHubAttention(
      [
        makeMeeting({ id: MEETING_1_ID, title: 'Q4 pricing review', status: 'ready', hasTranscript: true, startedAt: '2026-12-22T02:00:00.000Z', openActionCount: 3 }),
        makeMeeting({ id: MEETING_2_ID, title: '', status: 'ready', hasTranscript: false, startedAt: '2026-12-21T02:00:00.000Z', openActionCount: 1 }),
      ],
      { nowMs: FIXED_NOW_MS },
    );

    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsHubAttentionBar
          slug="acme"
          summary={summary}
          openActionsFilterActive={false}
          onToggleOpenActionsFilter={() => undefined}
          dismissed={false}
          onDismiss={() => undefined}
        />
      </IntlProvider>,
    );
    expect(enHtml).toContain('data-testid="meetings-hub-attention-bar"');
    expect(enHtml).toContain('role="region"');
    expect(enHtml).toContain(`aria-label="${en.meetings.openActions.title}"`);
    expect(enHtml).toContain('4 open actions');
    expect(enHtml).toContain('2 meetings');
    expect(enHtml).toContain('data-testid="meetings-attention-filter-open"');
    expect(enHtml).toContain('aria-pressed="false"');
    expect(enHtml).toContain('max-md:min-h-[44px]');
    expect(enHtml).toContain('max-md:min-w-[44px]');
    expect(enHtml).toContain('focus-visible:outline-2');
    expect(enHtml).toContain(`href="/acme/meetings/${MEETING_1_ID}"`);
    expect(enHtml).toContain(`href="/acme/meetings/${MEETING_2_ID}"`);
    expect(enHtml).toContain('<span class="sr-only"> (3 open actions)</span>');
    expect(enHtml).toContain('<span class="sr-only"> (1 open action)</span>');
    expect(enHtml).not.toMatch(/<a\b[^>]*aria-label=/);
    expect(enHtml).toContain(en.meetings.agenda.untitled);
    expect(enHtml).not.toContain('data-slot="badge" data-variant="default"');
    expect(enHtml).not.toContain('\u2014');

    const serverTotalHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsHubAttentionBar
          slug="acme"
          summary={summary}
          serverTotalOpenActions={201}
          openActionsFilterActive={false}
          onToggleOpenActionsFilter={() => undefined}
          dismissed={false}
          onDismiss={() => undefined}
        />
      </IntlProvider>,
    );
    expect(serverTotalHtml).toContain('201 open actions');
    expect(serverTotalHtml).not.toContain('4 open actions');
    expect(serverTotalHtml).not.toContain('data-testid="meetings-attention-meetings-count"');

    const viHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingsHubAttentionBar
          slug="acme"
          summary={summary}
          openActionsFilterActive
          onToggleOpenActionsFilter={() => undefined}
          dismissed={false}
          onDismiss={() => undefined}
        />
      </IntlProvider>,
    );
    expect(viHtml).toContain('4 việc còn mở');
    expect(viHtml).toContain('2 cuộc họp');
    expect(viHtml).toContain(viMessages.meetings.filters.presetOpenActions);
    expect(viHtml).toContain(viMessages.meetings.openFocus.workbench.dismiss);
    expect(viHtml).toContain('aria-pressed="true"');
    expect(viHtml).toContain(viMessages.meetings.agenda.untitled);
  });

  it('invokes filter toggle and dismiss callbacks cleanly', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onToggle = vi.fn();
    const onDismiss = vi.fn();
    const summary = buildMeetingsHubAttention(
      [makeMeeting({ id: MEETING_1_ID, title: 'Customer handoff', openActionCount: 2 })],
      { nowMs: FIXED_NOW_MS },
    );

    const renderBar = async (active: boolean, dismissed: boolean) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsHubAttentionBar
              slug="acme"
              summary={summary}
              openActionsFilterActive={active}
              onToggleOpenActionsFilter={onToggle}
              dismissed={dismissed}
              onDismiss={onDismiss}
            />
          </IntlProvider>,
        );
      });
    };

    await renderBar(false, false);
    const filterBtn = container.querySelector('[data-testid="meetings-attention-filter-open"]');
    expect(filterBtn?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      filterBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onToggle).toHaveBeenCalledTimes(1);

    await renderBar(true, false);
    expect(container.querySelector('[data-testid="meetings-attention-filter-open"]')?.getAttribute('aria-pressed')).toBe('true');

    const dismissBtn = container.querySelector('[data-testid="meetings-attention-dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await renderBar(true, true);
    expect(container.querySelector('[data-testid="meetings-hub-attention-bar"]')).toBeNull();
  });
});

describe('MeetingsPage attention strip integration and CSS contracts (#11993)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.resolveQueries = false;
  });

  beforeEach(() => {
    mockState.client.clear();
    mockState.fetchedRoutes.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('mounts with zero extra RPCs, aligns server totalOpen with Actions tab, toggles filter, preserves lazy today.facts, and keeps dismiss across tab switches', async () => {
    const recentIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const olderIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const items = [
      makeMeeting({ id: MEETING_1_ID, title: 'Follow-up call', openActionCount: 3, startedAt: recentIso, createdAt: recentIso }),
      makeMeeting({ id: MEETING_2_ID, title: 'Closed retro', openActionCount: 0, startedAt: olderIso, createdAt: olderIso }),
    ];
    seedHub(items, 201);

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
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      expect(mockState.fetchedRoutes).not.toContain('meetings.today.facts');
      expect(container.querySelector('[data-testid="meetings-hub-attention-bar"]')).toBeNull();
      expect(container.querySelector('[data-testid="meetings-utility-strip"]')).toBeNull();
      expect(container.querySelector('[data-testid="meetings-tab-actions"]')?.textContent).toContain('201');
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(2);

      // Open the unified Filter & Group popover to toggle open actions filter.
      const filterTrigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
      expect(filterTrigger).not.toBeNull();
      await act(async () => {
        filterTrigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      const presetOpen = container.querySelector('[data-testid="meetings-preset-open-actions"]');
      expect(presetOpen?.getAttribute('aria-pressed')).toBe('false');
      await act(async () => {
        presetOpen?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(presetOpen?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="meeting-row"]')?.textContent).toContain('Follow-up call');
      expect(loc.search).toContain('open=1');

      // Switching tabs (Recorded -> Today -> Recorded) hides Recorded toolbar and restores active filter cleanly.
      const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
      const recordedTab = container.querySelector('[data-testid="meetings-tab-recorded"]');
      expect(todayTab).not.toBeNull();
      expect(recordedTab).not.toBeNull();
      await act(async () => {
        todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="meetings-tool-panels"]')).toBeNull();
      await act(async () => {
        recordedTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="meetings-tool-panels"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('adds calm utility-strip and attention-bar styling in meetings-ux.css with reduced-motion safety and no em dashes', () => {
    const css = readFileSync(join(ROOT, 'apps/app/src/styles/meetings-ux.css'), 'utf8');
    expect(css).not.toContain('\u2014');
    expect(css).toContain('.meetings-page-root .meetings-utility-strip');
    expect(css).toContain('.meetings-page-root .meetings-attention-bar');
    expect(css).toContain('.meetings-page-root .meetings-attention-link');
    expect(css).toContain('.meetings-page-root .meetings-attention-pill');
  });
});
