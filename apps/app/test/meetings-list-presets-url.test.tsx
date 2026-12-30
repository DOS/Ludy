// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for #9683: Meetings Hub quick-triage presets, Vietnam-calendar
// date ranges, URL-synced filters/sort with org-switch tenancy reset, and Decision Register
// quick date presets + 1-click plain-text copy.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionRegister, DecisionRegisterInput, MeetingListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  activeDecisionDatePreset,
  copyDecisionsText,
  decisionDatePresetRange,
  formatDecisionListPlainText,
} from '../src/lib/decision-filters.ts';
import {
  EMPTY_MEETING_FILTER,
  buildMeetingsFilterUrl,
  clearOrgScopedMeetingFilters,
  countActiveMeetingFilters,
  filterAndSortMeetings,
  hasActiveMeetingFilter,
  meetingDateRangeBounds,
  parseMeetingsFilterUrl,
  syncMeetingsFilterUrl,
} from '../src/lib/meetings-list.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ME_USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const PARTY_A = '00000000-0000-4000-8000-0000000000a1';
const DEAL_A = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_A = '00000000-0000-4000-8000-0000000000b1';
const MEETING_1 = '00000000-0000-4000-8000-000000000001';
const MEETING_2 = '00000000-0000-4000-8000-000000000002';
const MEETING_3 = '00000000-0000-4000-8000-000000000003';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'org-a',
  meUserId: '11111111-1111-4111-8111-111111111111' as string | null,
  meetings: [] as MeetingListItem[],
  meetingListInputs: [] as Array<Record<string, unknown>>,
  decisionCalls: [] as DecisionRegisterInput[],
  decisionRegister: null as DecisionRegister | null,
  decisionError: null as Error | null,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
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

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.get') return { role: 'member', members: [] };
              if (route === 'me.get') return mockState.meUserId ? { userId: mockState.meUserId } : {};
              if (route === 'meetings.list') {
                mockState.meetingListInputs.push(opts?.input ?? {});
                return mockState.meetings;
              }
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return { rows: [], hasMore: false, totalOpen: 0, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] };
              }
              if (route === 'meetings.decisions.list') {
                const input = (opts?.input ?? {}) as DecisionRegisterInput;
                mockState.decisionCalls.push(input);
                if (mockState.decisionError) throw mockState.decisionError;
                return (
                  mockState.decisionRegister ?? {
                    rows: [],
                    hasMore: false,
                    series: [],
                    deals: [],
                    projects: [],
                    dealOptions: [],
                    projectOptions: [],
                  }
                );
              }
              if (route === 'meetings.ask.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'meetings.digest.facts') return { days: 7, meetings: [], cut: false, empty: true };
              if (route === 'meetings.digest.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'ai.meter') return { aiOn: false, state: 'none', percent: null, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
              if (route === 'meetingPlatform.recordings') return [];
              if (route === 'calendar.providers') return [];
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
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
  };
});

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
    useParams: () => ({ slug: mockState.slug }),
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

const { MeetingsPage } = await import('../src/routes/meetings.tsx');
const { MeetingDecisions } = await import('../src/components/meeting-decisions.tsx');

function makeMeeting(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_1,
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: ME_USER_ID,
    startedAt: '2026-12-17T02:00:00.000Z',
    endedAt: '2026-12-17T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-17',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T02:30:00.000Z',
    labels: [],
    openActionCount: 0,
    ...over,
  };
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

describe('Meetings quick-triage filters & Vietnam-calendar date bounds (#9683)', () => {
  // 2026-12-17T18:00:00Z is 2026-12-18 01:00:00+07:00 in Vietnam.
  const NOW = new Date('2026-12-17T18:00:00.000Z');

  it('computes Vietnam-calendar date bounds across 7d, 30d, this_month, leap years, and year boundaries', () => {
    expect(meetingDateRangeBounds('all', NOW)).toBeNull();
    expect(meetingDateRangeBounds('7d', NOW)).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(meetingDateRangeBounds('30d', NOW)).toEqual({ from: '2026-11-19', to: '2026-12-18' });
    expect(meetingDateRangeBounds('this_month', NOW)).toEqual({ from: '2026-12-01', to: '2026-12-31' });

    // Leap year Feb 2024 & cross-year Jan 2026.
    expect(meetingDateRangeBounds('7d', new Date('2024-03-01T05:00:00.000Z'))).toEqual({ from: '2024-02-24', to: '2024-03-01' });
    expect(meetingDateRangeBounds('this_month', new Date('2024-02-15T05:00:00.000Z'))).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(meetingDateRangeBounds('7d', new Date('2026-01-03T05:00:00.000Z'))).toEqual({ from: '2025-12-28', to: '2026-01-03' });
  });

  it('filters by mineOnly, hasOpenActions, and Vietnam-calendar dateRange (including startedAt ?? createdAt fallback)', () => {
    const items: MeetingListItem[] = [
      makeMeeting({
        id: MEETING_1,
        title: 'Mine recent open',
        recorderUserId: ME_USER_ID,
        openActionCount: 3,
        // 2026-12-11T17:00:00Z = 2026-12-12 00:00:00+07:00 (exact start of 7d window).
        startedAt: '2026-12-11T17:00:00.000Z',
      }),
      makeMeeting({
        id: MEETING_2,
        title: 'Other just before 7d, inside this_month',
        recorderUserId: OTHER_USER_ID,
        openActionCount: 1,
        // 2026-12-11T16:59:59Z = 2026-12-11 23:59:59+07:00 (outside 7d, inside this_month).
        startedAt: '2026-12-11T16:59:59.000Z',
      }),
      makeMeeting({
        id: MEETING_3,
        title: 'Mine createdAt fallback on Dec 1 VN',
        recorderUserId: ME_USER_ID,
        openActionCount: 0,
        startedAt: null,
        // 2026-11-30T17:30:00Z = 2026-12-01 00:30:00+07:00 (inside this_month, outside 7d).
        createdAt: '2026-11-30T17:30:00.000Z',
      }),
      makeMeeting({
        id: '00000000-0000-4000-8000-000000000004',
        title: 'Nov 30 VN (outside this_month, inside 30d)',
        recorderUserId: ME_USER_ID,
        openActionCount: undefined,
        // 2026-11-30T16:59:59Z = 2026-11-30 23:59:59+07:00.
        startedAt: '2026-11-30T16:59:59.000Z',
      }),
    ];

    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, mineOnly: true }, 'started_desc', new Map(), undefined, { currentUserId: ME_USER_ID, now: NOW }).map((m) => m.id),
    ).toEqual([MEETING_1, MEETING_3, '00000000-0000-4000-8000-000000000004']);

    // Fail-closed when currentUserId is missing.
    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, mineOnly: true }, 'started_desc', new Map(), undefined, { currentUserId: null, now: NOW }),
    ).toEqual([]);

    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, hasOpenActions: true }, 'started_desc', new Map(), undefined, { currentUserId: ME_USER_ID, now: NOW }).map((m) => m.id),
    ).toEqual([MEETING_1, MEETING_2]);

    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, dateRange: '7d' }, 'started_desc', new Map(), undefined, { currentUserId: ME_USER_ID, now: NOW }).map((m) => m.id),
    ).toEqual([MEETING_1]);

    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, dateRange: 'this_month' }, 'started_desc', new Map(), undefined, { currentUserId: ME_USER_ID, now: NOW }).map((m) => m.id),
    ).toEqual([MEETING_1, MEETING_2, MEETING_3]);

    expect(
      filterAndSortMeetings(items, { ...EMPTY_MEETING_FILTER, dateRange: '30d' }, 'started_desc', new Map(), undefined, { currentUserId: ME_USER_ID, now: NOW }).map((m) => m.id),
    ).toEqual([MEETING_1, MEETING_2, MEETING_3, '00000000-0000-4000-8000-000000000004']);

    // Combined presets.
    expect(
      filterAndSortMeetings(
        items,
        { ...EMPTY_MEETING_FILTER, mineOnly: true, hasOpenActions: true, dateRange: '7d' },
        'started_desc',
        new Map(),
        undefined,
        { currentUserId: ME_USER_ID, now: NOW },
      ).map((m) => m.id),
    ).toEqual([MEETING_1]);

    // Quick presets activate hasActiveMeetingFilter without inflating popover filter count.
    expect(countActiveMeetingFilters({ ...EMPTY_MEETING_FILTER, mineOnly: true, hasOpenActions: true, dateRange: '7d' })).toBe(0);
    expect(hasActiveMeetingFilter({ ...EMPTY_MEETING_FILTER, mineOnly: true })).toBe(true);
    expect(hasActiveMeetingFilter({ ...EMPTY_MEETING_FILTER, hasOpenActions: true })).toBe(true);
    expect(hasActiveMeetingFilter({ ...EMPTY_MEETING_FILTER, dateRange: 'this_month' })).toBe(true);
  });
});

describe('Meetings URL filter/sort parse, sanitize, serialize, and org reset (#9683)', () => {
  it('round-trips valid params while preserving tab/tool/ask and hash, and ignores malformed values', () => {
    const validState = {
      filter: {
        ...EMPTY_MEETING_FILTER,
        search: 'báo giá',
        status: 'completed' as const,
        visibility: 'org' as const,
        media: 'transcript' as const,
        platform: 'zoom' as const,
        label: 'Khách Hoa Sen',
        partyId: PARTY_A,
        dealId: DEAL_A,
        projectId: PROJECT_A,
        mineOnly: true,
        hasOpenActions: true,
        dateRange: '30d' as const,
      },
      sort: 'duration_desc' as const,
    };

    const built = buildMeetingsFilterUrl(
      { pathname: '/acme/meetings', search: '?meetingsTab=recorded&tool=digest&ask=1', hash: '#list' },
      validState,
    );
    expect(built).toContain('meetingsTab=recorded');
    expect(built).toContain('tool=digest');
    expect(built).toContain('ask=1');
    expect(built.endsWith('#list')).toBe(true);

    const parsed = parseMeetingsFilterUrl(built.slice(built.indexOf('?'), built.indexOf('#')));
    expect(parsed).toEqual(validState);

    // Malformed values are ignored strictly against allowlists.
    const malformed = parseMeetingsFilterUrl(
      '?q=ok\u0000bad&status=hacked&vis=public&media=pdf&platform=skype&label=bad@example.com&party=not-uuid&deal=123&project=abc&mine=true&open=yes&range=999d&sort=random',
    );
    expect(malformed).toEqual({
      filter: { ...EMPTY_MEETING_FILTER, search: 'okbad' },
      sort: 'started_desc',
    });

    // Clearing all filters strips filter params while preserving unrelated query params.
    const cleared = buildMeetingsFilterUrl(
      { pathname: '/acme/meetings', search: '?tool=ask&mine=1&open=1&range=7d&sort=title_asc' },
      { filter: EMPTY_MEETING_FILTER, sort: 'started_desc' },
    );
    expect(cleared).toBe('/acme/meetings?tool=ask');
  });

  it('clears org-scoped filters (label/party/deal/project) on org switch and preserves identity when already clear', () => {
    const before = {
      ...EMPTY_MEETING_FILTER,
      label: 'Khách Hoa Sen',
      partyId: PARTY_A,
      dealId: DEAL_A,
      projectId: PROJECT_A,
      mineOnly: true,
      dateRange: '7d' as const,
      search: 'hoa sen',
    };
    const after = clearOrgScopedMeetingFilters(before);
    expect(after).toEqual({
      ...before,
      label: '',
      partyId: '',
      dealId: '',
      projectId: '',
    });
    expect(clearOrgScopedMeetingFilters(after)).toBe(after);
  });

  it('syncMeetingsFilterUrl calls history.replaceState only when URL changes', () => {
    const calls: string[] = [];
    const loc = { pathname: '/acme/meetings', search: '?tool=digest', hash: '' };
    vi.stubGlobal('window', {
      location: loc,
      history: {
        state: { k: 1 },
        replaceState: (_s: unknown, _t: string, u: string) => {
          calls.push(u);
          const q = u.indexOf('?');
          loc.search = q >= 0 ? u.slice(q) : '';
        },
      },
    });
    try {
      syncMeetingsFilterUrl({ filter: { ...EMPTY_MEETING_FILTER, mineOnly: true, dateRange: '7d' }, sort: 'started_desc' });
      expect(calls).toEqual(['/acme/meetings?tool=digest&mine=1&range=7d']);
      // Identical sync is a no-op.
      syncMeetingsFilterUrl({ filter: { ...EMPTY_MEETING_FILTER, mineOnly: true, dateRange: '7d' }, sort: 'started_desc' });
      expect(calls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Decision Register Vietnam-calendar presets & plain-text copy helpers (#9683)', () => {
  it('computes 7d, 30d, and this_quarter ranges in Vietnam timezone across quarter boundaries', () => {
    // 2026-03-31T17:30:00Z is 2026-04-01 00:30:00+07:00 in Vietnam (Q2 start).
    const q2StartVn = new Date('2026-03-31T17:30:00.000Z');
    expect(decisionDatePresetRange('7d', q2StartVn)).toEqual({ from: '2026-03-26', to: '2026-04-01' });
    expect(decisionDatePresetRange('30d', q2StartVn)).toEqual({ from: '2026-03-03', to: '2026-04-01' });
    expect(decisionDatePresetRange('this_quarter', q2StartVn)).toEqual({ from: '2026-04-01', to: '2026-04-01' });

    const q4Mid = new Date('2026-12-17T05:00:00.000Z');
    expect(decisionDatePresetRange('this_quarter', q4Mid)).toEqual({ from: '2026-10-01', to: '2026-12-17' });
    expect(activeDecisionDatePreset('2026-10-01', '2026-12-17', q4Mid)).toBe('this_quarter');
    expect(activeDecisionDatePreset('2026-12-11', '2026-12-17', q4Mid)).toBe('7d');
    expect(activeDecisionDatePreset('2026-12-01', '2026-12-17', q4Mid)).toBeNull();

    // Quarter-start day 7 & day 30 overlap: preferred preset disambiguates cleanly.
    const q2Day7 = new Date('2026-04-07T05:00:00.000Z');
    expect(decisionDatePresetRange('7d', q2Day7)).toEqual({ from: '2026-04-01', to: '2026-04-07' });
    expect(decisionDatePresetRange('this_quarter', q2Day7)).toEqual({ from: '2026-04-01', to: '2026-04-07' });
    expect(activeDecisionDatePreset('2026-04-01', '2026-04-07', q2Day7, 'this_quarter')).toBe('this_quarter');
    expect(activeDecisionDatePreset('2026-04-01', '2026-04-07', q2Day7, '7d')).toBe('7d');
    const q2Day30 = new Date('2026-04-30T05:00:00.000Z');
    expect(activeDecisionDatePreset('2026-04-01', '2026-04-30', q2Day30, 'this_quarter')).toBe('this_quarter');
  });

  it('formats visible decisions as clean plain text without em dashes and handles clipboard success/failure', async () => {
    const rows = [
      { heldOn: '2026-12-15', meetingTitle: 'Họp giao ban', text: 'Chốt chiết khấu 5%.\nÁp dụng từ tháng 1.' },
      { heldOn: '2026-12-10', meetingTitle: 'Review dự án', text: 'Bàn giao giai đoạn 1 vào thứ Sáu.' },
    ];
    const viText = formatDecisionListPlainText(rows, 'vi');
    expect(viText).toBe(
      '- [15/12/2026] Họp giao ban: Chốt chiết khấu 5%.\n  Áp dụng từ tháng 1.\n- [10/12/2026] Review dự án: Bàn giao giai đoạn 1 vào thứ Sáu.',
    );
    expect(viText).not.toContain('\u2014');

    const enText = formatDecisionListPlainText(rows, 'en');
    expect(enText).toContain('- [2026-12-15] Họp giao ban:');
    expect(formatDecisionListPlainText([], 'vi')).toBe('');

    const written: string[] = [];
    expect(
      await copyDecisionsText(viText, {
        writeText: async (text) => {
          written.push(text);
        },
      }),
    ).toBe(true);
    expect(written).toEqual([viText]);
    expect(await copyDecisionsText('', { writeText: async () => undefined })).toBe(false);
    expect(await copyDecisionsText(viText, undefined)).toBe(false);
    expect(
      await copyDecisionsText(viText, {
        writeText: async () => {
          throw new Error('denied');
        },
      }),
    ).toBe(false);
  });
});

describe('MeetingsPage quick-triage DOM, URL sync, popstate, and org-switch reset (#9683)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.slug = 'org-a';
    mockState.meUserId = ME_USER_ID;
    mockState.meetingListInputs = [];
    mockState.meetings = [
      makeMeeting({ id: MEETING_1, title: 'Họp của tôi có việc mở', recorderUserId: ME_USER_ID, openActionCount: 2, startedAt: new Date().toISOString() }),
      makeMeeting({ id: MEETING_2, title: 'Họp đồng nghiệp', recorderUserId: OTHER_USER_ID, openActionCount: 0, startedAt: new Date().toISOString() }),
      makeMeeting({ id: MEETING_3, title: 'Họp năm ngoái', recorderUserId: ME_USER_ID, openActionCount: 1, startedAt: '2025-01-10T02:00:00.000Z', createdAt: '2025-01-10T02:00:00.000Z' }),
    ];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('toggles quick-triage chips, updates aria-pressed, syncs URL via replaceState, and resets filters', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/org-a/meetings', search: '?tool=digest', hash: '' };
    const replaceCalls: string[] = [];
    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } }).history = {
      state: { idx: 1 },
      replaceState: (_s, _t, u) => {
        replaceCalls.push(u);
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
      await flushMicrotasks();

      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(3);
      expect(replaceCalls).toEqual([]);

      const filterTrigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
      expect(filterTrigger).not.toBeNull();
      await act(async () => {
        if (filterTrigger) clickNode(filterTrigger);
      });

      const mineBtn = container.querySelector('[data-testid="meetings-preset-mine"]');
      const openBtn = container.querySelector('[data-testid="meetings-preset-open-actions"]');
      const range7dBtn = container.querySelector('[data-testid="meetings-preset-range-7d"]');
      expect(mineBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(mineBtn?.className).toContain('max-md:min-h-11');
      expect(mineBtn?.className).not.toContain('bg-primary');
      expect(openBtn?.className).toContain('max-md:min-h-11');
      expect(range7dBtn?.className).toContain('max-md:min-h-11');
      expect(container.querySelector('[data-testid="meetings-quick-triage-reset"]')).toBeNull();

      await act(async () => {
        if (mineBtn) clickNode(mineBtn);
      });
      expect(mineBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(2);
      expect(loc.search).toBe('?tool=digest&mine=1');

      await act(async () => {
        if (openBtn) clickNode(openBtn);
        if (range7dBtn) clickNode(range7dBtn);
      });
      expect(openBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(range7dBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="meeting-row"]')?.textContent).toContain('Họp của tôi có việc mở');
      expect(loc.search).toBe('?tool=digest&mine=1&open=1&range=7d');

      const resetBtn = container.querySelector('[data-testid="meetings-quick-triage-reset"]');
      expect(resetBtn).not.toBeNull();
      await act(async () => {
        if (resetBtn) clickNode(resetBtn);
      });
      expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(3);
      expect(loc.search).toBe('?tool=digest');

      // Typing in search debounces URL sync and flushes on blur.
      const searchInput = container.querySelector('#meeting-search');
      const beforeSearchCalls = replaceCalls.length;
      await act(async () => {
        if (searchInput) typeInput(searchInput, 'đồng nghiệp');
      });
      expect(replaceCalls.length).toBe(beforeSearchCalls);
      await act(async () => {
        searchInput?.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: false });
      });
      expect(loc.search).toContain('q=');
      expect(loc.search).toContain('tool=digest');
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('restores filters from URL on mount (Back navigation), responds to popstate, and resets label/party/deal/project on org switch', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = {
      pathname: '/org-a/meetings',
      search: `?mine=1&label=Kh%C3%A1ch+Hoa+Sen&party=${PARTY_A}&deal=${DEAL_A}&project=${PROJECT_A}&sort=title_asc`,
      hash: '',
    };
    const popListeners = new Set<() => void>();
    const origAdd = globalThis.addEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'popstate' && typeof fn === 'function') popListeners.add(fn as () => void);
      origAdd.call(globalThis, type, fn, options);
    }) as typeof globalThis.addEventListener;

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

      const renderTree = () => (
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderTree());
      });
      await flushMicrotasks();

      const filterTrigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
      await act(async () => {
        if (filterTrigger) clickNode(filterTrigger);
      });
      expect(container.querySelector('[data-testid="meetings-preset-mine"]')?.getAttribute('aria-pressed')).toBe('true');
      expect((container.querySelector('#meeting-sort') as FakeDomNode | null)?.value).toBe('title_asc');
      expect(mockState.meetingListInputs.some((input) => input.partyId === PARTY_A)).toBe(true);

      // Switch org slug from org-a to org-b: org-scoped label and entity filters must clear immediately and strip from URL.
      mockState.meetingListInputs = [];
      mockState.slug = 'org-b';
      loc.pathname = '/org-b/meetings';
      await act(async () => {
        root.render(renderTree());
      });
      await flushMicrotasks();

      expect(loc.search).not.toContain('label=');
      expect(loc.search).not.toContain('party=');
      expect(loc.search).not.toContain('deal=');
      expect(loc.search).not.toContain('project=');
      expect(loc.search).toContain('mine=1');
      expect(mockState.meetingListInputs.every((input) => input.partyId === undefined && input.dealId === undefined && input.projectId === undefined)).toBe(true);

      // popstate restores new URL filter state cleanly.
      loc.search = '?open=1&range=30d&sort=duration_desc';
      await act(async () => {
        for (const fn of popListeners) fn();
      });
      expect(container.querySelector('[data-testid="meetings-preset-mine"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="meetings-preset-open-actions"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="meetings-preset-range-30d"]')?.getAttribute('aria-pressed')).toBe('true');
      expect((container.querySelector('#meeting-sort') as FakeDomNode | null)?.value).toBe('duration_desc');
    } finally {
      globalThis.addEventListener = origAdd;
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('MeetingDecisions quick date presets & 1-click plain-text copy DOM (#9683)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.decisionCalls = [];
    mockState.decisionError = null;
    mockState.decisionRegister = {
      rows: [
        {
          meetingId: MEETING_1,
          meetingTitle: 'Họp chốt giá Q4',
          heldAt: '2026-12-15T02:00:00.000Z',
          heldOn: '2026-12-15',
          seriesId: null,
          position: 1,
          text: 'Chốt chiết khấu 5% cho hợp đồng năm.',
        },
        {
          meetingId: MEETING_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-12T02:00:00.000Z',
          heldOn: '2026-12-12',
          seriesId: null,
          position: 1,
          text: 'Bàn giao bản beta vào thứ Sáu.',
        },
      ],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('applies quick date presets to from/to inputs and copies visible decisions with aria-live confirmation and failure handling', async () => {
    const body = domHarness.installScopedDom();
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const copiedTexts: string[] = [];
    let shouldFailCopy = false;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (shouldFailCopy) throw new Error('clipboard blocked');
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDecisions slug="org-a" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const preset7d = container.querySelector('[data-testid="decisions-preset-7d"]');
      const presetQuarter = container.querySelector('[data-testid="decisions-preset-this_quarter"]');
      const copyBtn = container.querySelector('[data-testid="decisions-copy-list"]');
      const statusEl = container.querySelector('[data-testid="decisions-copy-status"]');

      expect(preset7d?.getAttribute('aria-pressed')).toBe('false');
      expect(preset7d?.className).toContain('max-md:min-h-11');
      expect(preset7d?.className).not.toContain('bg-primary');
      expect(copyBtn?.className).toContain('max-md:min-h-11');
      expect(copyBtn?.className).not.toContain('bg-primary');
      expect(copyBtn?.textContent).toBe(viMessages.meetings.decisions.copyList);
      expect(statusEl?.getAttribute('aria-live')).toBe('polite');

      // Apply 7d preset.
      const expected7d = decisionDatePresetRange('7d');
      await act(async () => {
        if (preset7d) clickNode(preset7d);
      });
      await flushMicrotasks();
      expect(preset7d?.getAttribute('aria-pressed')).toBe('true');
      expect((container.querySelector('[data-testid="decisions-from"]') as FakeDomNode | null)?.value).toBe(expected7d.from);
      expect((container.querySelector('[data-testid="decisions-to"]') as FakeDomNode | null)?.value).toBe(expected7d.to);
      expect(mockState.decisionCalls.some((c) => c.from === expected7d.from && c.to === expected7d.to)).toBe(true);

      // Clicking active preset toggles it off.
      await act(async () => {
        if (preset7d) clickNode(preset7d);
      });
      expect(preset7d?.getAttribute('aria-pressed')).toBe('false');
      expect((container.querySelector('[data-testid="decisions-from"]') as FakeDomNode | null)?.value).toBe('');
      expect((container.querySelector('[data-testid="decisions-to"]') as FakeDomNode | null)?.value).toBe('');

      // Apply this_quarter preset.
      const expectedQ = decisionDatePresetRange('this_quarter');
      await act(async () => {
        if (presetQuarter) clickNode(presetQuarter);
      });
      await flushMicrotasks();
      expect(presetQuarter?.getAttribute('aria-pressed')).toBe('true');
      expect((container.querySelector('[data-testid="decisions-from"]') as FakeDomNode | null)?.value).toBe(expectedQ.from);

      // 1-click Copy formats visible RLS-authorized rows cleanly.
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(1);
      expect(copiedTexts[0]).toContain('[15/12/2026] Họp chốt giá Q4: Chốt chiết khấu 5% cho hợp đồng năm.');
      expect(copiedTexts[0]).toContain('[12/12/2026] Họp triển khai: Bàn giao bản beta vào thứ Sáu.');
      expect(statusEl?.textContent).toBe('Đã sao chép 2 quyết định vào bộ nhớ tạm.');

      // Graceful failure handling when clipboard write rejects.
      shouldFailCopy = true;
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      await flushMicrotasks();
      expect(statusEl?.textContent).toBe(viMessages.meetings.decisions.copyListFailed);

      // English locale parity check for copy button label.
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDecisions slug="org-a" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="decisions-copy-list"]')?.textContent).toBe(en.meetings.decisions.copyList);
    } finally {
      if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});
