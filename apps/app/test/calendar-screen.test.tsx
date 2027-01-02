// SPDX-License-Identifier: AGPL-3.0-only
// Frontend tests for Unified Calendar Slice 1 (#13243):
// - Pure layout helpers: Mon-Sun week bounds, 42-day month bounds, deterministic overlap column packing,
//   per-user/org layer persistence with UC-1 defaults
// - Mounted screen tests: view switching, layer toggles, 1-click "Ghim lên thanh trái" pin toggle (unpinned by default),
//   dashed border + explicit status label for tentative/needs_action, mobile 375px agenda view,
//   sole 1-click Google Calendar connect CTA + passive Outlook badge, and zero "Hỏi <name>" chatbot triggers.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ON_CALENDAR_LAYERS,
  DEFAULT_WORKING_HOURS,
  safeCalendarJoinUrl,
  type CalendarConnectionView,
  type CalendarFindOpenSlotsResult,
  type CalendarGridItem,
  type CalendarLayerId,
  type CalendarTeammateOverlay,
  type CalendarUnifiedRangeResult,
  type CalendarVyScheduleResult,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import {
  CALENDAR_LAYER_PREFS_PREFIX,
  CALENDAR_SECONDARY_TZ_PREFS_PREFIX,
  areSameTimeZone,
  formatSecondaryHourLabel,
  hasOverlappingTimedItems,
  isCalendarItemEditableForDrag,
  isValidIanaTimeZone,
  listAvailableTimeZones,
  localWallTimeUtcIso,
  nonWorkingBandsForDay,
  packDayOverlaps,
  packTeammateBusyForDay,
  readCalendarLayerPrefs,
  readCalendarSecondaryTzPref,
  resolveCalendarShortcut,
  resolveDragMinuteRange,
  resolveEventMoveRange,
  resolveEventResizeRange,
  snapOffsetToQuarterMinute,
  syncMiniMonthFromAnchor,
  visibleRangeForView,
  writeCalendarLayerPrefs,
  writeCalendarSecondaryTzPref,
} from '../src/components/calendar/calendar-layout.ts';
import { AppRailPinProvider } from '../src/lib/app-rail-pins-context.tsx';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { currentToasts } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: { view: 'week' as 'day' | 'week' | 'month', date: '2026-06-10' },
  role: 'owner' as 'owner' | 'member' | 'viewer',
  currentOrg: 'acme' as string | null,
  updateEventImpl: null as ((input: Record<string, unknown>) => Promise<unknown>) | null,
  navigateCalls: [] as Array<{ to: string; search?: { view?: string; date?: string } }>,
  connectStartCalls: [] as Array<Record<string, unknown>>,
  addEventCalls: [] as Array<Record<string, unknown>>,
  updateEventCalls: [] as Array<Record<string, unknown>>,
  cancelEventCalls: [] as Array<Record<string, unknown>>,
  rsvpEventCalls: [] as Array<Record<string, unknown>>,
  unifiedRangeCalls: [] as Array<Record<string, unknown>>,
  findOpenSlotsCalls: [] as Array<Record<string, unknown>>,
  vyScheduleCalls: [] as Array<Record<string, unknown>>,
  items: [] as CalendarGridItem[],
  teammates: [] as CalendarTeammateOverlay[],
  openSlotsResult: null as CalendarFindOpenSlotsResult | null,
  vyScheduleResult: null as CalendarVyScheduleResult | null,
  connections: [] as CalendarConnectionView[],
  providers: ['google_calendar'] as Array<'google_calendar' | 'microsoft_calendar'>,
  members: [
    { userId: '00000000-0000-4000-8000-0000000000u1', email: 'lan@acme.test', displayName: 'Nguyen Thi Lan', role: 'owner' },
    { userId: '00000000-0000-4000-8000-0000000000u2', email: 'nam@acme.test', displayName: 'Tran Van Nam', role: 'member' },
  ],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...props }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={String(to ?? '#')} {...props}>
      {children as never}
    </a>
  ),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => state.search,
  useNavigate: () => (opts: { to: string; search?: { view?: string; date?: string } }) => {
    state.navigateCalls.push(opts);
    if (opts.search) {
      state.search = {
        view: (opts.search.view as 'day' | 'week' | 'month') ?? state.search.view,
        date: opts.search.date ?? state.search.date,
      };
    }
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: undefined, ready: true, entities: [] }),
}));

// Render dialogs, switches, and checkboxes inline in FakeDOM (without Base UI/Radix portals).
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: ({ children, closeLabel: _closeLabel, ...rest }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('input', {
        type: 'checkbox',
        checked: Boolean(checked),
        disabled: Boolean(disabled),
        onChange: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const queryResult = (path: string[], input: unknown): unknown => {
    const key = path.join('.');
    if (key === 'me.get') {
      return {
        userId: '00000000-0000-4000-8000-0000000000u1',
        email: 'lan@acme.test',
        orgs: [{ orgId: '00000000-0000-4000-8000-0000000000a1', slug: 'acme', name: 'Acme', role: state.role }],
      };
    }
    if (key === 'calendar.unifiedRange') {
      const inp = (input ?? {}) as Record<string, unknown>;
      state.unifiedRangeCalls.push(inp);
      const requested = Array.isArray(inp.teammateUserIds) ? (inp.teammateUserIds as string[]) : [];
      const result: CalendarUnifiedRangeResult = {
        from: '2026-06-08T00:00:00.000Z',
        to: '2026-06-15T00:00:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        workingHours: DEFAULT_WORKING_HOURS,
        holidays: [],
        items: [...state.items],
        ...(requested.length > 0
          ? { teammates: state.teammates.filter((tm) => requested.includes(tm.userId)) }
          : {}),
        truncated: false,
        layerMeta: {
          my_calendar: { available: true, truncated: false, count: 1 },
          my_tasks: { available: true, truncated: false, count: 0 },
          meetings: { available: true, truncated: false, count: 2 },
          crm_bookings: { available: true, truncated: false, count: 0 },
          hr_events: { available: true, truncated: false, count: 0 },
          finance_tax: { available: true, truncated: false, count: 0 },
          social_posts: { available: false, truncated: false, count: 0 },
        },
      };
      return result;
    }
    if (key === 'calendar.findOpenSlots') {
      state.findOpenSlotsCalls.push((input ?? {}) as Record<string, unknown>);
      return (
        state.openSlotsResult ?? {
          from: '2026-06-08T00:00:00.000Z',
          to: '2026-06-15T00:00:00.000Z',
          timeZone: 'Asia/Ho_Chi_Minh',
          durationMin: 30,
          participantUserIds: ['00000000-0000-4000-8000-0000000000u1'],
          slots: [],
          totalAvailable: 0,
          conflicts: [],
        }
      );
    }
    if (key === 'calendar.vySchedulePropose') {
      state.vyScheduleCalls.push((input ?? {}) as Record<string, unknown>);
      return (
        state.vyScheduleResult ?? {
          ai: 'off',
          proposedByAi: false,
          tainted: true,
          slotProposals: [],
          rescheduleProposals: [],
          preMeetingBriefs: [],
        }
      );
    }
    if (key === 'calendar.connections') return [...state.connections];
    if (key === 'calendar.providers') return [...state.providers];
    if (key === 'org.get') return { orgId: '00000000-0000-4000-8000-0000000000a1', members: [...state.members] };
    if (key === 'chart.get') return { agents: [] };
    if (key === 'chart.templates') return [];
    return {};
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => ({
            queryKey: [...path, opts.input ?? null],
            queryFn: async () => queryResult(path, opts.input),
          });
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      calendar: {
        connectStart: async (input: Record<string, unknown>) => {
          state.connectStartCalls.push(input);
          return {
            authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test-state',
            state: 'test-state',
            expiresAt: '2026-06-10T12:00:00.000Z',
          };
        },
        addEvent: async (input: Record<string, unknown>) => {
          state.addEventCalls.push(input);
          return {
            id: '00000000-0000-4000-8000-0000000000e9',
            startsAt: String(input.startsAt),
            endsAt: String(input.endsAt),
            timeZone: String(input.timeZone),
            title: (input.title as string | null) ?? null,
            kind: 'manual',
            allDay: Boolean(input.allDay),
            joinUrl: (input.joinUrl as string | null) ?? null,
            syncExternal: Boolean(input.syncExternal),
            attendees: [],
          };
        },
        updateEvent: async (input: Record<string, unknown>) => {
          state.updateEventCalls.push(input);
          if (state.updateEventImpl) return state.updateEventImpl(input);
          return {
            id: String(input.eventId),
            startsAt: String(input.startsAt ?? '2026-06-10T02:00:00.000Z'),
            endsAt: String(input.endsAt ?? '2026-06-10T03:00:00.000Z'),
            timeZone: String(input.timeZone ?? 'Asia/Ho_Chi_Minh'),
            title: (input.title as string | null) ?? null,
            kind: 'manual',
            allDay: Boolean(input.allDay),
            joinUrl: (input.joinUrl as string | null) ?? null,
            syncExternal: Boolean(input.syncExternal),
            attendees: [],
          };
        },
        cancelEvent: async (input: Record<string, unknown>) => {
          state.cancelEventCalls.push(input);
          return { eventId: String(input.eventId), cancelled: true };
        },
        rsvpEvent: async (input: Record<string, unknown>) => {
          state.rsvpEventCalls.push(input);
          return {
            eventId: String(input.eventId),
            rsvpStatus: String(input.rsvpStatus),
            respondedAt: '2026-06-10T02:00:00.000Z',
          };
        },
      },
    },
    getCurrentOrg: () => state.currentOrg,
    fetchStreamTicket: async () => 'test-ticket',
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CalendarGrid } = await import('../src/components/calendar/calendar-grid.tsx');
const { CalendarPage } = await import('../src/routes/calendar.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeItem(over: Partial<CalendarGridItem>): CalendarGridItem {
  return {
    id: 'ag:1',
    layer: 'meetings',
    source: 'external_agenda',
    title: 'Weekly Standup',
    startsAt: '2026-06-10T02:00:00.000Z',
    endsAt: '2026-06-10T03:00:00.000Z',
    allDay: false,
    timeZone: 'Asia/Ho_Chi_Minh',
    status: 'confirmed',
    rsvpStatus: 'accepted',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    href: '/meetings',
    ...over,
  };
}

describe('calendar-layout pure helpers (#13243)', () => {
  it('computes Mon-Sun 7-day week range and 42-day month range within the 42-day API bound', () => {
    const week = visibleRangeForView('week', '2026-06-10', 'Asia/Ho_Chi_Minh');
    expect(week.days).toHaveLength(7);
    expect(week.startYmd).toBe('2026-06-08');
    expect(week.endYmd).toBe('2026-06-14');

    const month = visibleRangeForView('month', '2026-06-10', 'Asia/Ho_Chi_Minh');
    expect(month.days).toHaveLength(42);
    expect(Date.parse(month.toIso) - Date.parse(month.fromIso)).toBeLessThanOrEqual(42 * 86_400_000 + 3_600_000);

    // Nov 2026 in America/New_York crosses DST fall-back (42 local days = 1,009 hours); final local day must stay intact.
    const dstMonth = visibleRangeForView('month', '2026-11-15', 'America/New_York');
    expect(dstMonth.days).toHaveLength(42);
    expect(dstMonth.startYmd).toBe('2026-10-26');
    expect(dstMonth.endYmd).toBe('2026-12-06');
    expect(Date.parse(dstMonth.toIso) - Date.parse(dstMonth.fromIso)).toBe(42 * 86_400_000 + 3_600_000);
  });

  it('packs overlapping timed events deterministically into side-by-side columns', () => {
    const a = makeItem({
      id: 'ev:a',
      startsAt: '2026-06-10T02:00:00.000Z', // 09:00 VN
      endsAt: '2026-06-10T03:00:00.000Z', // 10:00 VN
    });
    const b = makeItem({
      id: 'ev:b',
      startsAt: '2026-06-10T02:30:00.000Z', // 09:30 VN
      endsAt: '2026-06-10T03:30:00.000Z', // 10:30 VN
    });
    const c = makeItem({
      id: 'ev:c',
      startsAt: '2026-06-10T07:00:00.000Z', // 14:00 VN (non-overlapping cluster)
      endsAt: '2026-06-10T08:00:00.000Z',
    });

    const packed = packDayOverlaps([b, c, a], '2026-06-10', 'Asia/Ho_Chi_Minh');
    expect(packed).toHaveLength(3);
    const byId = new Map(packed.map((p) => [p.item.id, p]));
    expect(byId.get('ev:a')).toMatchObject({ column: 0, columns: 2 });
    expect(byId.get('ev:b')).toMatchObject({ column: 1, columns: 2 });
    expect(byId.get('ev:c')).toMatchObject({ column: 0, columns: 1 });
  });

  it('positions timed events using local clock minutes across DST spring-forward and fall-back days', () => {
    // 2027-03-14 in America/New_York is a 23-hour spring-forward DST day (EDT = UTC-4 after 02:00).
    // 09:00 EDT = 13:00Z, 10:00 EDT = 14:00Z -> must sit at exact 09:00 (540) to 10:00 (600).
    const springEv = makeItem({
      id: 'ev:dst-spring',
      startsAt: '2027-03-14T13:00:00.000Z',
      endsAt: '2027-03-14T14:00:00.000Z',
      timeZone: 'America/New_York',
    });
    const springPacked = packDayOverlaps([springEv], '2027-03-14', 'America/New_York');
    expect(springPacked).toHaveLength(1);
    expect(springPacked[0]).toMatchObject({ startMinute: 540, endMinute: 600 });

    // 2027-11-07 in America/New_York is a 25-hour fall-back DST day.
    // 01:30 EDT (05:30Z) to 01:30 EST (06:30Z) lasts 60 minutes despite equal local clock minutes.
    const fallRepeated = makeItem({
      id: 'ev:dst-fall-repeat',
      startsAt: '2027-11-07T05:30:00.000Z',
      endsAt: '2027-11-07T06:30:00.000Z',
      timeZone: 'America/New_York',
    });
    const fallPacked = packDayOverlaps([fallRepeated], '2027-11-07', 'America/New_York');
    expect(fallPacked).toHaveLength(1);
    expect(fallPacked[0]).toMatchObject({ startMinute: 90, endMinute: 150 });
  });

  it('does not shade a weekend compensatory_workday as a full-day holiday', () => {
    // 2026-06-13 is Saturday (no normal working windows in DEFAULT_WORKING_HOURS)
    const normalSaturday = nonWorkingBandsForDay(DEFAULT_WORKING_HOURS, '2026-06-13', 'Asia/Ho_Chi_Minh', false);
    expect(normalSaturday).toEqual([{ start: 0, end: 1440 }]);

    const makeupSaturday = nonWorkingBandsForDay(DEFAULT_WORKING_HOURS, '2026-06-13', 'Asia/Ho_Chi_Minh', true);
    expect(makeupSaturday).not.toEqual([{ start: 0, end: 1440 }]);
    expect(makeupSaturday.length).toBeGreaterThanOrEqual(2);

    // DST spring-forward day (23h): working-hours shading stays aligned to local clock hours (08:00-17:00)
    const dstWorking = {
      timeZone: 'America/New_York',
      windows: [{ weekday: 7, start: 480, end: 1020 }],
    };
    expect(nonWorkingBandsForDay(dstWorking, '2027-03-14', 'America/New_York')).toEqual([
      { start: 0, end: 480 },
      { start: 1020, end: 1440 },
    ]);

    // Back-to-back 20-minute events pack side-by-side to respect the 22px (30-min) minimum card height
    const shortA = makeItem({
      id: 'ev:short-a',
      startsAt: '2026-06-10T02:00:00.000Z', // 09:00 VN
      endsAt: '2026-06-10T02:20:00.000Z', // 09:20 VN
    });
    const shortB = makeItem({
      id: 'ev:short-b',
      startsAt: '2026-06-10T02:20:00.000Z', // 09:20 VN
      endsAt: '2026-06-10T02:40:00.000Z', // 09:40 VN
    });
    const shortPacked = packDayOverlaps([shortA, shortB], '2026-06-10', 'Asia/Ho_Chi_Minh');
    expect(shortPacked.find((p) => p.item.id === 'ev:short-a')).toMatchObject({ column: 0, columns: 2 });
    expect(shortPacked.find((p) => p.item.id === 'ev:short-b')).toMatchObject({ column: 1, columns: 2 });
  });

  it('persists per-user/org layer selections with UC-1 defaults', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    };
    const scope = { orgId: 'org-1', userId: 'user-1' };
    expect(readCalendarLayerPrefs(scope, storage)).toEqual([...DEFAULT_ON_CALENDAR_LAYERS]);

    const next: CalendarLayerId[] = ['my_calendar', 'hr_events', 'finance_tax'];
    writeCalendarLayerPrefs(scope, next, storage);
    expect([...backing.keys()][0]?.startsWith(CALENDAR_LAYER_PREFS_PREFIX)).toBe(true);
    expect(readCalendarLayerPrefs(scope, storage)).toEqual(next);
    // Different user keeps defaults
    expect(readCalendarLayerPrefs({ orgId: 'org-1', userId: 'user-2' }, storage)).toEqual([
      ...DEFAULT_ON_CALENDAR_LAYERS,
    ]);
  });

  it('snaps 15-minute click-drag offsets cleanly for downward, upward, and single-click interactions (#13257)', () => {
    expect(snapOffsetToQuarterMinute(9 * 48 + 4, 48, 'floor')).toBe(540); // 09:00
    expect(snapOffsetToQuarterMinute(9.75 * 48, 48, 'round')).toBe(585); // 09:45
    expect(resolveDragMinuteRange(540, 585)).toEqual({ startMinute: 540, endMinute: 585 });
    expect(resolveDragMinuteRange(600, 540)).toEqual({ startMinute: 540, endMinute: 600 });
    expect(resolveDragMinuteRange(540, 540)).toEqual({ startMinute: 540, endMinute: 570 });
  });

  it('persists validated secondary timezone prefs per user/org and handles invalid values safely (#13837)', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    };
    const scope = { orgId: 'org-1', userId: 'user-1' };
    expect(readCalendarSecondaryTzPref(scope, storage)).toBeNull();
    expect(isValidIanaTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidIanaTimeZone('Invalid/Zone')).toBe(false);
    expect(isValidIanaTimeZone('UTC\n')).toBe(false);

    writeCalendarSecondaryTzPref(scope, 'Asia/Kolkata', storage);
    expect([...backing.keys()][0]?.startsWith(CALENDAR_SECONDARY_TZ_PREFS_PREFIX)).toBe(true);
    expect(readCalendarSecondaryTzPref(scope, storage)).toBe('Asia/Kolkata');
    // Different user remains default off
    expect(readCalendarSecondaryTzPref({ orgId: 'org-1', userId: 'user-2' }, storage)).toBeNull();

    // Corrupt stored value is safely ignored
    backing.set([...backing.keys()][0]!, 'Not/A_Zone');
    expect(readCalendarSecondaryTzPref(scope, storage)).toBeNull();

    // Clearing removes preference
    writeCalendarSecondaryTzPref(scope, 'America/New_York', storage);
    expect(readCalendarSecondaryTzPref(scope, storage)).toBe('America/New_York');
    writeCalendarSecondaryTzPref(scope, null, storage);
    expect(readCalendarSecondaryTzPref(scope, storage)).toBeNull();

    const list = listAvailableTimeZones('Asia/Kolkata', 'Asia/Ho_Chi_Minh');
    expect(list.curated).toContain('Asia/Kolkata');
    expect(list.curated).not.toContain('Asia/Ho_Chi_Minh');

    // Legacy alias deduplication (Asia/Saigon === Asia/Ho_Chi_Minh, Asia/Calcutta === Asia/Kolkata)
    expect(areSameTimeZone('Asia/Saigon', 'Asia/Ho_Chi_Minh')).toBe(true);
    expect(areSameTimeZone('Asia/Calcutta', 'Asia/Kolkata')).toBe(true);
    const saigonList = listAvailableTimeZones('Asia/Calcutta', 'Asia/Saigon');
    expect(saigonList.curated).not.toContain('Asia/Ho_Chi_Minh');
    expect(saigonList.others).not.toContain('Asia/Calcutta');
    expect(saigonList.curated.includes('Asia/Kolkata')).toBe(true);
  });

  it('computes secondary timezone hour labels across DST, negative/positive offsets, and half-hour zones (#13837)', () => {
    // Half-hour zone: Asia/Ho_Chi_Minh (UTC+7) -> Asia/Kolkata (UTC+5:30) is -1h30m
    expect(formatSecondaryHourLabel('2026-06-10', 10, 'Asia/Ho_Chi_Minh', 'Asia/Kolkata')).toEqual({
      label: '08:30',
      dayShift: 0,
    });
    // Rollback across midnight: 01:00 VN = 23:30 previous day in Kolkata
    expect(formatSecondaryHourLabel('2026-06-10', 1, 'Asia/Ho_Chi_Minh', 'Asia/Kolkata')).toEqual({
      label: '23:30',
      dayShift: -1,
    });
    // Forward across midnight: 23:00 VN = 01:00 next day in Tokyo (UTC+9)
    expect(formatSecondaryHourLabel('2026-06-10', 23, 'Asia/Ho_Chi_Minh', 'Asia/Tokyo')).toEqual({
      label: '01:00',
      dayShift: 1,
    });
    // DST aware: America/New_York vs Europe/London
    // Winter (EST UTC-5 vs GMT UTC+0): 09:00 NY = 14:00 London
    expect(formatSecondaryHourLabel('2026-01-15', 9, 'America/New_York', 'Europe/London')).toEqual({
      label: '14:00',
      dayShift: 0,
    });
    // Gap week between US spring-forward (Mar 8) and UK spring-forward (Mar 29): 09:00 EDT (UTC-4) = 13:00 GMT (UTC+0)
    expect(formatSecondaryHourLabel('2026-03-15', 9, 'America/New_York', 'Europe/London')).toEqual({
      label: '13:00',
      dayShift: 0,
    });
    // Summer (EDT UTC-4 vs BST UTC+1): 09:00 NY = 14:00 London
    expect(formatSecondaryHourLabel('2026-06-15', 9, 'America/New_York', 'Europe/London')).toEqual({
      label: '14:00',
      dayShift: 0,
    });
  });

  it('resolves mini-month sync dates and guards calendar keyboard shortcuts (#13837)', () => {
    expect(syncMiniMonthFromAnchor('2026-11-05')).toEqual({ year: 2026, month: 11 });
    expect(syncMiniMonthFromAnchor('not-a-date')).toBeNull();

    expect(resolveCalendarShortcut({ key: 't' }, { canCreateEvent: true, hasOpenDialog: false })).toBe('today');
    expect(resolveCalendarShortcut({ key: 'D' }, { canCreateEvent: true, hasOpenDialog: false })).toBe('day');
    expect(resolveCalendarShortcut({ key: 'w' }, { canCreateEvent: true, hasOpenDialog: false })).toBe('week');
    expect(resolveCalendarShortcut({ key: 'm' }, { canCreateEvent: true, hasOpenDialog: false })).toBe('month');
    expect(resolveCalendarShortcut({ key: 'c' }, { canCreateEvent: true, hasOpenDialog: false })).toBe('new_event');
    expect(resolveCalendarShortcut({ key: 'c' }, { canCreateEvent: false, hasOpenDialog: false })).toBeNull();

    // Guards: modifiers, IME composition, repeat, defaultPrevented, open dialogs, editable elements
    expect(resolveCalendarShortcut({ key: 't', metaKey: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'd', ctrlKey: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'w', altKey: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'c', isComposing: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'c', keyCode: 229 }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'c', repeat: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'm', defaultPrevented: true }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 't' }, { canCreateEvent: true, hasOpenDialog: true })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'd', target: { tagName: 'INPUT' } as unknown as EventTarget }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'w', target: { tagName: 'TEXTAREA' } as unknown as EventTarget }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'm', target: { tagName: 'SELECT' } as unknown as EventTarget }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(resolveCalendarShortcut({ key: 'c', target: { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget }, { canCreateEvent: true, hasOpenDialog: false })).toBeNull();
    expect(
      resolveCalendarShortcut(
        {
          key: 'd',
          target: {
            tagName: 'BUTTON',
            closest: (sel: string) => (sel.includes('[role="menu"]') ? {} : null),
          } as unknown as EventTarget,
        },
        { canCreateEvent: true, hasOpenDialog: false },
      ),
    ).toBeNull();
    expect(
      resolveCalendarShortcut(
        {
          key: 'm',
          target: {
            tagName: 'BUTTON',
            closest: (sel: string) => (sel.includes('[role="alertdialog"]') ? {} : null),
          } as unknown as EventTarget,
        },
        { canCreateEvent: true, hasOpenDialog: false },
      ),
    ).toBeNull();

    // Safe meeting link check before copying
    expect(safeCalendarJoinUrl('https://meet.google.com/abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij');
    expect(safeCalendarJoinUrl('http://example.com/room')).toBe('http://example.com/room');
    expect(safeCalendarJoinUrl('javascript:alert(1)')).toBeNull();
    expect(safeCalendarJoinUrl('data:text/html,<script>1</script>')).toBeNull();
    expect(safeCalendarJoinUrl('https://user:pass@meet.google.com/abc')).toBeNull();
  });

  it('computes 15-min drag move, cross-day DST reschedule, min 15-min resize clamp, and read-only editability guards (#13875)', () => {
    const editableEvent = makeItem({
      id: 'ev:drag-1',
      layer: 'my_calendar',
      source: 'calendar_event',
      startsAt: '2026-06-10T02:00:00.000Z', // 09:00 VN
      endsAt: '2026-06-10T03:00:00.000Z', // 10:00 VN
      allDay: false,
      editable: true,
    });
    expect(isCalendarItemEditableForDrag(editableEvent, true)).toBe(true);
    expect(isCalendarItemEditableForDrag(editableEvent, false)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, allDay: true }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, editable: false }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, layer: 'finance_tax', source: 'tax_deadline' }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, layer: 'hr_events', source: 'hr_leave' }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, layer: 'crm_bookings', source: 'crm_booking' }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, layer: 'my_tasks', source: 'todo' }, true)).toBe(false);
    expect(isCalendarItemEditableForDrag({ ...editableEvent, layer: 'meetings', source: 'external_agenda' }, true)).toBe(false);

    // 1. Vertical move by +15 min (+12px at 48px/hr) snaps cleanly and preserves 60-min duration
    const movedDown = resolveEventMoveRange({
      item: editableEvent,
      targetYmd: '2026-06-10',
      timeZone: 'Asia/Ho_Chi_Minh',
      deltaY: 12,
      hourHeightPx: 48,
    });
    expect(movedDown.startsAt).toBe('2026-06-10T02:15:00.000Z');
    expect(movedDown.endsAt).toBe('2026-06-10T03:15:00.000Z');
    expect(movedDown.durationMinutes).toBe(60);

    // 1b. Purely horizontal drag (deltaY=0) preserves non-quarter-hour start minute (09:10 stays 09:10)
    const offGridEvent = makeItem({
      ...editableEvent,
      startsAt: '2026-06-10T02:10:00.000Z', // 09:10 VN
      endsAt: '2026-06-10T03:10:00.000Z', // 10:10 VN
    });
    const horizontalCrossDay = resolveEventMoveRange({
      item: offGridEvent,
      targetYmd: '2026-06-11',
      timeZone: 'Asia/Ho_Chi_Minh',
      deltaY: 0,
      hourHeightPx: 48,
    });
    expect(horizontalCrossDay.startsAt).toBe('2026-06-11T02:10:00.000Z');
    expect(horizontalCrossDay.endsAt).toBe('2026-06-11T03:10:00.000Z');

    // 2. Cross-day move across DST spring-forward in America/New_York (2027-03-12 EST -> 2027-03-14 EDT)
    // 09:00 EST (14:00Z) dragged to 2027-03-14 keeps 09:00 local EDT (13:00Z) and exact 60-min duration (14:00Z)
    const nyEvent = makeItem({
      id: 'ev:ny-1',
      layer: 'my_calendar',
      source: 'calendar_event',
      startsAt: '2027-03-12T14:00:00.000Z',
      endsAt: '2027-03-12T15:00:00.000Z',
      timeZone: 'America/New_York',
      editable: true,
    });
    const movedSpring = resolveEventMoveRange({
      item: nyEvent,
      targetYmd: '2027-03-14',
      timeZone: 'America/New_York',
      deltaY: 0,
      hourHeightPx: 48,
    });
    expect(movedSpring.startsAt).toBe('2027-03-14T13:00:00.000Z');
    expect(movedSpring.endsAt).toBe('2027-03-14T14:00:00.000Z');
    expect(movedSpring.previewStartMinute).toBe(540);
    expect(movedSpring.previewEndMinute).toBe(600);

    // 3. Resize duration clamps strictly to >= 15 min even when dragging far upward
    const shrunk = resolveEventResizeRange({
      item: editableEvent,
      dayYmd: '2026-06-10',
      timeZone: 'Asia/Ho_Chi_Minh',
      deltaMinutes: -90,
    });
    expect(shrunk.durationMinutes).toBe(15);
    expect(shrunk.startsAt).toBe('2026-06-10T02:00:00.000Z');
    expect(shrunk.endsAt).toBe('2026-06-10T02:15:00.000Z');

    // 4. Resize on DST fall-back repeated hour preserves exact elapsed minutes (01:30 EDT -> 01:30 EST = 60m)
    const fallBackEvent = makeItem({
      id: 'ev:ny-fall',
      layer: 'my_calendar',
      source: 'calendar_event',
      startsAt: '2027-11-07T05:30:00.000Z',
      endsAt: '2027-11-07T06:30:00.000Z',
      timeZone: 'America/New_York',
      editable: true,
    });
    const fallBackExpanded = resolveEventResizeRange({
      item: fallBackEvent,
      dayYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaMinutes: 30,
    });
    expect(fallBackExpanded.durationMinutes).toBe(90);
    expect(fallBackExpanded.endsAt).toBe('2027-11-07T07:00:00.000Z');

    // 5. Continuation day resize cannot shrink event off that day column
    const overnight = makeItem({
      id: 'ev:overnight',
      layer: 'my_calendar',
      source: 'calendar_event',
      startsAt: '2026-06-10T15:00:00.000Z', // 22:00 VN
      endsAt: '2026-06-10T19:00:00.000Z', // 02:00 VN on 2026-06-11
      timeZone: 'Asia/Ho_Chi_Minh',
      editable: true,
    });
    const shrunkContinuation = resolveEventResizeRange({
      item: overnight,
      dayYmd: '2026-06-11',
      timeZone: 'Asia/Ho_Chi_Minh',
      deltaMinutes: -180,
    });
    expect(shrunkContinuation.previewStartMinute).toBe(0);
    expect(shrunkContinuation.previewEndMinute).toBe(15);
    expect(shrunkContinuation.endsAt).toBe('2026-06-10T17:15:00.000Z'); // 00:15 VN on 2026-06-11

    // 6. Zero-delta resize preserves non-quarter-hour duration (50 min stays 50 min)
    const fiftyMinEvent = makeItem({
      ...editableEvent,
      startsAt: '2026-06-10T02:00:00.000Z',
      endsAt: '2026-06-10T02:50:00.000Z',
    });
    const zeroDeltaResize = resolveEventResizeRange({
      item: fiftyMinEvent,
      dayYmd: '2026-06-10',
      timeZone: 'Asia/Ho_Chi_Minh',
      deltaMinutes: 0,
    });
    expect(zeroDeltaResize.durationMinutes).toBe(50);
    expect(zeroDeltaResize.endsAt).toBe('2026-06-10T02:50:00.000Z');
  });

  it('preserves original instants on zero-delta same-day drag during DST fall-back repeated hour (#13880)', () => {
    // 2027-11-07T06:30:00Z is the second occurrence of 01:30 (EST) in America/New_York.
    const secondOccurrence = makeItem({
      id: 'ev:ny-fall-second',
      layer: 'my_calendar',
      source: 'calendar_event',
      startsAt: '2027-11-07T06:30:00.000Z',
      endsAt: '2027-11-07T07:30:00.000Z',
      timeZone: 'America/New_York',
      editable: true,
    });
    const zeroDelta = resolveEventMoveRange({
      item: secondOccurrence,
      targetYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaY: 0,
      hourHeightPx: 48,
    });
    expect(zeroDelta.startsAt).toBe('2027-11-07T06:30:00.000Z');
    expect(zeroDelta.endsAt).toBe('2027-11-07T07:30:00.000Z');
    expect(zeroDelta.previewStartMinute).toBe(90);
    expect(zeroDelta.previewEndMinute).toBe(150);

    // Small vertical jitter rounding to deltaMin === 0 behaves identically.
    const wobble = resolveEventMoveRange({
      item: secondOccurrence,
      targetYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaY: 2,
      hourHeightPx: 48,
    });
    expect(wobble.startsAt).toBe('2027-11-07T06:30:00.000Z');
    expect(wobble.endsAt).toBe('2027-11-07T07:30:00.000Z');

    // Non-zero seconds are also preserved when deltaMin === 0 on the same day.
    const withSeconds = makeItem({
      ...secondOccurrence,
      startsAt: '2027-11-07T06:30:45.000Z',
      endsAt: '2027-11-07T07:30:45.000Z',
    });
    const preservedSeconds = resolveEventMoveRange({
      item: withSeconds,
      targetYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaY: 0,
      hourHeightPx: 48,
    });
    expect(preservedSeconds.startsAt).toBe('2027-11-07T06:30:45.000Z');
    expect(preservedSeconds.endsAt).toBe('2027-11-07T07:30:45.000Z');

    // Non-zero +15m drag inside the second occurrence stays in EST (06:45Z, not 05:45Z EDT).
    const movedInSecond = resolveEventMoveRange({
      item: secondOccurrence,
      targetYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaY: 12,
      hourHeightPx: 48,
    });
    expect(movedInSecond.startsAt).toBe('2027-11-07T06:45:00.000Z');
    expect(movedInSecond.endsAt).toBe('2027-11-07T07:45:00.000Z');
    expect(movedInSecond.previewStartMinute).toBe(105);
    expect(movedInSecond.previewEndMinute).toBe(165);

    // Dragging earlier across the boundary (-45m to 00:45) falls back to the unique EDT instant (04:45Z).
    const movedBeforeRepeat = resolveEventMoveRange({
      item: secondOccurrence,
      targetYmd: '2027-11-07',
      timeZone: 'America/New_York',
      deltaY: -36,
      hourHeightPx: 48,
    });
    expect(movedBeforeRepeat.startsAt).toBe('2027-11-07T04:45:00.000Z');
    expect(movedBeforeRepeat.endsAt).toBe('2027-11-07T05:45:00.000Z');
  });
});

describe('CalendarPage mounted DOM (#13243)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let root: ReturnType<typeof createRoot> | null = null;
  let container: FakeDomNode;

  beforeEach(() => {
    dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    state.qc.clear();
    state.search = { view: 'week', date: '2026-06-10' };
    state.role = 'owner';
    state.currentOrg = 'acme';
    state.updateEventImpl = null;
    state.navigateCalls = [];
    state.connectStartCalls = [];
    state.addEventCalls = [];
    state.updateEventCalls = [];
    state.cancelEventCalls = [];
    state.rsvpEventCalls = [];
    state.unifiedRangeCalls = [];
    state.findOpenSlotsCalls = [];
    state.vyScheduleCalls = [];
    state.teammates = [];
    state.openSlotsResult = null;
    state.vyScheduleResult = null;
    state.members = [
      { userId: '00000000-0000-4000-8000-0000000000u1', email: 'lan@acme.test', displayName: 'Nguyen Thi Lan', role: 'owner' },
      { userId: '00000000-0000-4000-8000-0000000000u2', email: 'nam@acme.test', displayName: 'Tran Van Nam', role: 'member' },
    ];
    state.providers = ['google_calendar'];
    state.connections = [
      {
        id: '00000000-0000-4000-8000-0000000000c2',
        provider: 'microsoft',
        displayName: 'lan@outlook.test',
        status: 'active',
        statusReason: null,
        lastSyncedAt: '2026-06-10T01:00:00.000Z',
        writeBack: false,
        canWriteBack: false,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-06-01T00:00:00.000Z',
      },
    ];
    state.items = [
      makeItem({
        id: 'ag:confirmed',
        title: 'Design Review',
        startsAt: '2026-06-10T02:00:00.000Z',
        endsAt: '2026-06-10T03:00:00.000Z',
        rsvpStatus: 'accepted',
        status: 'confirmed',
      }),
      makeItem({
        id: 'ag:tentative',
        title: 'Client Tentative Sync',
        startsAt: '2026-06-10T02:30:00.000Z',
        endsAt: '2026-06-10T03:30:00.000Z',
        rsvpStatus: 'tentative',
        status: 'tentative',
      }),
      makeItem({
        id: 'td:allday',
        layer: 'my_tasks',
        source: 'todo',
        title: 'Submit VAT Report',
        startsAt: '2026-06-10T00:00:00.000Z',
        endsAt: '2026-06-11T00:00:00.000Z',
        allDay: true,
        rsvpStatus: undefined,
        status: 'scheduled',
        joinUrl: null,
        href: '/my-work',
      }),
    ];
    // Clear any persisted secondary timezone prefs between tests for isolation.
    try {
      const store = globalThis.localStorage;
      if (store) {
        const toRemove: string[] = [];
        for (let i = 0; i < store.length; i += 1) {
          const k = store.key(i);
          if (k && k.startsWith(CALENDAR_SECONDARY_TZ_PREFS_PREFIX)) toRemove.push(k);
        }
        for (const k of toRemove) store.removeItem(k);
      }
    } catch {
      // Ignore storage restrictions.
    }
    setActiveLocale('vi');
    container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    await dom.teardownScopedDom();
  });

  it('renders overlap columns, dashed tentative state with explicit text, mobile agenda, 1-click app-rail pin toggle, view switcher, Google CTA + passive Outlook, and zero coworker chat triggers', async () => {
    const unpinned: string[] = [];
    const renderTree = () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <TooltipProvider>
            <AppRailPinProvider
              value={{
                pinnedPaths: new Set(),
                togglePin: undefined,
                unpinItem: (to) => {
                  unpinned.push(to);
                },
              }}
            >
              <CalendarPage />
            </AppRailPinProvider>
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root!.render(renderTree());
      await new Promise((r) => setTimeout(r, 30));
    });

    // Week grid + all-day strip + mobile agenda rendered
    expect(container.querySelector('[data-testid="calendar-week-grid"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-all-day-strip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-mobile-agenda"]')).not.toBeNull();

    // Overlap packing attributes on desktop grid cards
    const confirmedCard = container.querySelector('[data-testid="calendar-event-card-ag:confirmed"]');
    const tentativeCard = container.querySelector('[data-testid="calendar-event-card-ag:tentative"]');
    expect(confirmedCard).not.toBeNull();
    expect(tentativeCard).not.toBeNull();
    expect(confirmedCard?.getAttribute('data-cols')).toBe('2');
    expect(tentativeCard?.getAttribute('data-cols')).toBe('2');

    // Tentative event uses dashed border AND explicit visible status label
    expect(tentativeCard?.getAttribute('class') ?? '').toContain('border-dashed');
    expect(tentativeCard?.textContent ?? '').toContain('Chưa chắc chắn');

    // Standalone Calendar app starts pinned (visible on rail); clicking unpins and cleans legacy pin, clicking again re-pins.
    const pinBtn = container.querySelector('[data-testid="calendar-pin-toggle"]');
    expect(pinBtn).not.toBeNull();
    expect(pinBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(pinBtn?.textContent ?? '').toContain('Bỏ ghim thanh trái');

    await act(async () => {
      clickNode(pinBtn!);
      root!.render(renderTree());
    });
    expect(unpinned).toEqual(['/$slug/calendar']);
    const pinBtnAfterUnpin = container.querySelector('[data-testid="calendar-pin-toggle"]');
    expect(pinBtnAfterUnpin?.getAttribute('aria-pressed')).toBe('false');
    expect(pinBtnAfterUnpin?.textContent ?? '').toContain('Ghim lên thanh trái');

    await act(async () => {
      clickNode(pinBtnAfterUnpin!);
      root!.render(renderTree());
    });
    const pinBtnAfterRepin = container.querySelector('[data-testid="calendar-pin-toggle"]');
    expect(pinBtnAfterRepin?.getAttribute('aria-pressed')).toBe('true');
    expect(pinBtnAfterRepin?.textContent ?? '').toContain('Bỏ ghim thanh trái');

    // View switching calls navigate with ?view=month
    const monthBtn = container.querySelector('[data-testid="calendar-view-month"]');
    expect(monthBtn).not.toBeNull();
    await act(async () => {
      clickNode(monthBtn!);
    });
    expect(state.navigateCalls.some((c) => c.search?.view === 'month')).toBe(true);

    // Sole Google Calendar 1-click connect CTA + passive Microsoft badge
    const googleCta = container.querySelector('[data-testid="calendar-connect-google-cta"]');
    expect(googleCta).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-passive-conn-microsoft"]')).not.toBeNull();
    await act(async () => {
      clickNode(googleCta!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(state.connectStartCalls).toEqual([{ provider: 'google_calendar', readEvents: true }]);

    // Zero "Hỏi <name>" coworker chatbot buttons anywhere on the calendar screen
    const fullText = container.textContent ?? '';
    expect(fullText).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
  });

  it('preserves writeBack capability when reconnecting an expired Google Calendar connection', async () => {
    state.connections = [
      {
        id: '00000000-0000-4000-8000-0000000000c9',
        provider: 'google',
        displayName: 'lan@gmail.test',
        status: 'expired',
        statusReason: 'invalid_grant',
        lastSyncedAt: '2026-06-09T01:00:00.000Z',
        writeBack: true,
        canWriteBack: true,
        writeBackTodos: true,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-05-01T00:00:00.000Z',
      },
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const reconnectBtn = container.querySelector('[data-testid="calendar-connect-google-cta"]');
    expect(reconnectBtn).not.toBeNull();
    await act(async () => {
      clickNode(reconnectBtn!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(state.connectStartCalls).toEqual([
      { provider: 'google_calendar', writeBack: true, readEvents: true },
    ]);
  });

  it('opens create modal from header CTA and 15-min click-drag, defaults Google write-back off, and submits addEvent (#13257)', async () => {
    state.connections = [
      {
        id: '00000000-0000-4000-8000-0000000000c1',
        provider: 'google',
        displayName: 'lan@gmail.test',
        status: 'active',
        statusReason: null,
        lastSyncedAt: '2026-06-10T01:00:00.000Z',
        writeBack: true,
        canWriteBack: true,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-06-01T00:00:00.000Z',
      },
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. 15-min click-drag on Wednesday 2026-06-10 from 09:00 (432px) to 10:15 (492px) opens modal pre-filled
    const wedCol = container.querySelector('[data-testid="calendar-day-col-2026-06-10"]');
    expect(wedCol).not.toBeNull();
    await act(async () => {
      wedCol!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientY: 9 * 48, bubbles: true });
    });
    await act(async () => {
      wedCol!.dispatchEvent({ type: 'pointermove', pointerId: 1, clientY: 10.25 * 48, bubbles: true });
    });
    const preview = container.querySelector('[data-testid="calendar-drag-preview"]');
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute('data-start-minute')).toBe('540');
    expect(preview?.getAttribute('data-end-minute')).toBe('615');

    await act(async () => {
      wedCol!.dispatchEvent({ type: 'pointerup', pointerId: 1, clientY: 10.25 * 48, bubbles: true });
      await new Promise((r) => setTimeout(r, 20));
    });

    const modal = globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]') as FakeDomNode | null;
    expect(modal).not.toBeNull();

    // Google Calendar write-back toggle is rendered with confirmation copy and UNCHECKED by default
    const syncSection = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-sync-external-section"]',
    ) as FakeDomNode | null;
    const syncSwitch = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-sync-external-switch"]',
    ) as FakeDomNode | null;
    expect(syncSection?.textContent ?? '').toContain('Google Calendar');
    expect(syncSwitch?.getAttribute('aria-checked')).toBe('false');

    // Submit form directly -> verifies addEvent called with syncExternal: false and 75-minute dragged duration
    const form = modal!.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.addEventCalls).toHaveLength(1);
    expect(state.addEventCalls[0]).toMatchObject({
      kind: 'manual',
      allDay: false,
      syncExternal: false,
    });
    const call = state.addEventCalls[0]!;
    expect(Date.parse(String(call.endsAt)) - Date.parse(String(call.startsAt))).toBe(75 * 60_000);

    // Zero coworker chatbot triggers anywhere on the calendar or modal
    expect((globalThis.document.body.textContent ?? '')).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
  });

  it('supports inline RSVP, edit modal, and confirmed cancel on internal events (#13257)', async () => {
    const ownEventId = '00000000-0000-4000-8000-0000000000e1';
    const invitedEventId = '00000000-0000-4000-8000-0000000000e2';
    state.items = [
      makeItem({
        id: `ev:${ownEventId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Internal Review',
        startsAt: '2026-06-10T02:00:00.000Z',
        endsAt: '2026-06-10T03:00:00.000Z',
        rsvpStatus: undefined,
        editable: true,
        syncExternal: true,
        attendees: [
          {
            userId: '00000000-0000-4000-8000-0000000000u2',
            displayName: 'Tran Van Nam',
            rsvpStatus: 'pending',
          },
        ],
        myRsvpStatus: null,
      }),
      makeItem({
        id: `ev:${invitedEventId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Invited All Hands',
        startsAt: '2026-06-10T04:00:00.000Z',
        endsAt: '2026-06-10T05:00:00.000Z',
        rsvpStatus: 'needs_action',
        status: 'needs_action',
        editable: false,
        syncExternal: false,
        attendees: [
          {
            userId: '00000000-0000-4000-8000-0000000000u1',
            displayName: 'Nguyen Thi Lan',
            rsvpStatus: 'pending',
          },
        ],
        myRsvpStatus: 'pending',
      }),
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. Open invited event -> click inline RSVP "Chấp nhận"
    const invitedCard = container.querySelector(`[data-testid="calendar-event-card-ev:${invitedEventId}"]`);
    expect(invitedCard).not.toBeNull();
    await act(async () => {
      clickNode(invitedCard!);
      await new Promise((r) => setTimeout(r, 20));
    });
    const acceptBtn = globalThis.document.body.querySelector(
      '[data-testid="calendar-rsvp-btn-accepted"]',
    ) as FakeDomNode | null;
    expect(acceptBtn).not.toBeNull();
    await act(async () => {
      clickNode(acceptBtn!);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.rsvpEventCalls).toEqual([{ eventId: invitedEventId, rsvpStatus: 'accepted' }]);

    // 2. Open editable own event -> verify cancel requires confirmation before calling cancelEvent
    const ownCard = container.querySelector(`[data-testid="calendar-event-card-ev:${ownEventId}"]`);
    expect(ownCard).not.toBeNull();
    await act(async () => {
      clickNode(ownCard!);
      await new Promise((r) => setTimeout(r, 20));
    });
    const cancelBtn = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-cancel-btn"]',
    ) as FakeDomNode | null;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      clickNode(cancelBtn!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(state.cancelEventCalls).toHaveLength(0);
    const confirmCancelBtn = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-cancel-confirm-btn"]',
    ) as FakeDomNode | null;
    expect(confirmCancelBtn).not.toBeNull();
    await act(async () => {
      clickNode(confirmCancelBtn!);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.cancelEventCalls).toEqual([{ eventId: ownEventId }]);
  });

  it('supports teammate free/busy overlay (cap 5), deterministic open-slot finder with AI off, and Vy proposals (#13333)', async () => {
    // Pure layout helpers check
    const packed = packTeammateBusyForDay(
      [
        {
          userId: '00000000-0000-4000-8000-0000000000u2',
          displayName: 'Tran Van Nam',
          busy: [
            { startsAt: '2026-06-10T02:00:00.000Z', endsAt: '2026-06-10T03:30:00.000Z', availability: 'busy' },
            { startsAt: '2026-06-10T06:00:00.000Z', endsAt: '2026-06-10T08:00:00.000Z', availability: 'out_of_office' },
          ],
        },
      ],
      '2026-06-10',
      'Asia/Ho_Chi_Minh',
    );
    expect(packed).toHaveLength(2);
    expect(packed[0]).toMatchObject({ startMinute: 9 * 60, endMinute: 10 * 60 + 30, availability: 'busy' });
    expect(packed[1]).toMatchObject({ startMinute: 13 * 60, endMinute: 15 * 60, availability: 'out_of_office' });
    expect(hasOverlappingTimedItems(state.items)).toBe(true);

    // Seed 6 other org members to verify cap at 5
    state.members = [
      { userId: '00000000-0000-4000-8000-0000000000u1', email: 'lan@acme.test', displayName: 'Nguyen Thi Lan', role: 'owner' },
      { userId: '00000000-0000-4000-8000-0000000000u2', email: 'nam@acme.test', displayName: 'Tran Van Nam', role: 'member' },
      { userId: '00000000-0000-4000-8000-0000000000u3', email: 'hoa@acme.test', displayName: 'Le Thi Hoa', role: 'member' },
      { userId: '00000000-0000-4000-8000-0000000000u4', email: 'minh@acme.test', displayName: 'Pham Van Minh', role: 'member' },
      { userId: '00000000-0000-4000-8000-0000000000u5', email: 'thu@acme.test', displayName: 'Do Thi Thu', role: 'member' },
      { userId: '00000000-0000-4000-8000-0000000000u6', email: 'khoa@acme.test', displayName: 'Vu Dang Khoa', role: 'member' },
      { userId: '00000000-0000-4000-8000-0000000000u7', email: 'an@acme.test', displayName: 'Bui Gia An', role: 'member' },
    ];
    state.teammates = [
      {
        userId: '00000000-0000-4000-8000-0000000000u2',
        displayName: 'Tran Van Nam',
        busy: [
          { startsAt: '2026-06-10T02:00:00.000Z', endsAt: '2026-06-10T03:00:00.000Z', availability: 'busy' },
          { startsAt: '2026-06-10T07:00:00.000Z', endsAt: '2026-06-10T09:00:00.000Z', availability: 'out_of_office' },
        ],
      },
    ];
    const conflictEventId = '00000000-0000-4000-8000-0000000000e5';
    state.items = [
      makeItem({
        id: `ev:${conflictEventId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Internal Plan Sync',
        startsAt: '2026-06-10T02:00:00.000Z',
        endsAt: '2026-06-10T03:00:00.000Z',
        editable: true,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: 'ag:overlap',
        title: 'Client Call',
        startsAt: '2026-06-10T02:30:00.000Z',
        endsAt: '2026-06-10T03:30:00.000Z',
      }),
    ];
    state.openSlotsResult = {
      from: '2026-06-08T00:00:00.000Z',
      to: '2026-06-15T00:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMin: 30,
      participantUserIds: ['00000000-0000-4000-8000-0000000000u1', '00000000-0000-4000-8000-0000000000u2'],
      slots: [
        {
          start: '2026-06-10T04:00:00.000Z',
          end: '2026-06-10T04:30:00.000Z',
          score: 96,
          localDate: '2026-06-10',
          timeOfDay: 'morning',
        },
      ],
      totalAvailable: 1,
      conflicts: [
        {
          eventId: conflictEventId,
          title: 'Internal Plan Sync',
          startsAt: '2026-06-10T02:00:00.000Z',
          endsAt: '2026-06-10T03:00:00.000Z',
          editable: true,
          conflictsWithTitle: 'Client Call',
          conflictsWithStartsAt: '2026-06-10T02:30:00.000Z',
          conflictsWithEndsAt: '2026-06-10T03:30:00.000Z',
        },
      ],
    };
    state.vyScheduleResult = {
      ai: 'off',
      proposedByAi: false,
      tainted: true,
      slotProposals: [],
      rescheduleProposals: [],
      preMeetingBriefs: [],
    };

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // Initial unifiedRange call omits teammateUserIds when none selected
    expect(state.unifiedRangeCalls[0]?.teammateUserIds).toBeUndefined();
    // Inline conflict bar appears even before opening the finder
    expect(container.querySelector('[data-testid="calendar-inline-conflict-bar"]')).not.toBeNull();

    // Select teammate Nam -> overlays busy + out_of_office blocks without private titles
    const namCheckbox = container.querySelector(
      '[data-testid="calendar-teammate-checkbox-00000000-0000-4000-8000-0000000000u2"]',
    ) as FakeDomNode | null;
    expect(namCheckbox).not.toBeNull();
    await act(async () => {
      clickNode(namCheckbox!);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(
      container.querySelector('[data-testid="calendar-teammate-block-00000000-0000-4000-8000-0000000000u2-busy"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="calendar-teammate-block-00000000-0000-4000-8000-0000000000u2-out_of_office"]',
      ),
    ).not.toBeNull();

    // Select 4 more teammates -> hits cap of 5 and disables 6th checkbox
    for (const id of [
      '00000000-0000-4000-8000-0000000000u3',
      '00000000-0000-4000-8000-0000000000u4',
      '00000000-0000-4000-8000-0000000000u5',
      '00000000-0000-4000-8000-0000000000u6',
    ]) {
      const box = container.querySelector(`[data-testid="calendar-teammate-checkbox-${id}"]`) as FakeDomNode | null;
      await act(async () => {
        clickNode(box!);
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    expect(container.querySelector('[data-testid="calendar-teammates-limit-note"]')).not.toBeNull();
    const sixthBox = container.querySelector(
      '[data-testid="calendar-teammate-checkbox-00000000-0000-4000-8000-0000000000u7"]',
    ) as FakeDomNode | null;
    expect(sixthBox?.getAttribute('disabled')).not.toBeNull();

    // Open deterministic "Tìm giờ trống" panel with AI off -> zero Vy proposal surfaces, clicking slot pre-fills modal
    const finderToggle = container.querySelector('[data-testid="calendar-open-slots-toggle"]') as FakeDomNode | null;
    expect(finderToggle).not.toBeNull();
    await act(async () => {
      clickNode(finderToggle!);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(container.querySelector('[data-testid="calendar-schedule-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-vy-proposals-section"]')).toBeNull();

    const firstSlotBtn = container.querySelector('[data-testid="calendar-open-slot-btn-0"]') as FakeDomNode | null;
    expect(firstSlotBtn).not.toBeNull();
    await act(async () => {
      clickNode(firstSlotBtn!);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]')).not.toBeNull();
    // Close modal before testing AI-enabled Vy proposals
    const cancelModalBtn = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-modal-cancel"]',
    ) as FakeDomNode | null;
    await act(async () => {
      clickNode(cancelModalBtn!);
      await new Promise((r) => setTimeout(r, 20));
    });

    // Enable metered Vy proposals -> renders ProposalSurface cards with approve/dismiss and zero "Hỏi Vy" triggers
    state.vyScheduleResult = {
      ai: 'used',
      proposedByAi: true,
      tainted: true,
      slotProposals: [
        {
          id: 'vy-slot-1',
          kind: 'schedule_slot',
          start: '2026-06-10T04:00:00.000Z',
          end: '2026-06-10T04:30:00.000Z',
          attendeeUserIds: ['00000000-0000-4000-8000-0000000000u2'],
          titleSuggestion: 'Hop dong bo nhom',
          reason: 'Khung gio sang ranh chung.',
          requiresApproval: true,
        },
      ],
      rescheduleProposals: [
        {
          id: 'vy-resched-1',
          kind: 'reschedule_conflict',
          eventId: conflictEventId,
          eventTitle: 'Internal Plan Sync',
          currentStartsAt: '2026-06-10T02:00:00.000Z',
          currentEndsAt: '2026-06-10T03:00:00.000Z',
          proposedStart: '2026-06-10T08:00:00.000Z',
          proposedEnd: '2026-06-10T09:00:00.000Z',
          conflictsWithTitle: 'Client Call',
          reason: 'Chuyen sang 15:00 de tranh trung gio.',
          requiresApproval: true,
        },
      ],
      preMeetingBriefs: [
        {
          id: 'vy-brief-1',
          kind: 'pre_meeting_brief',
          eventTitle: 'Client Call',
          startsAt: '2026-06-10T02:30:00.000Z',
          endsAt: '2026-06-10T03:30:00.000Z',
          source: 'meeting_agenda',
          href: '/meetings',
          summary: 'Chuan bi noi dung bao gia va tien do trien khai.',
          talkingPoints: ['Chot pham vi giao hang'],
        },
      ],
    };
    await act(async () => {
      await state.qc.invalidateQueries();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container.querySelector('[data-testid="calendar-vy-proposals-section"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-vy-slot-proposal-vy-slot-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-vy-reschedule-proposal-vy-resched-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="calendar-vy-brief-vy-brief-1"]')).not.toBeNull();

    // 1-click approve reschedule opens edit modal pre-filled with proposed time
    const approveReschedBtn = container.querySelector(
      '[data-testid="calendar-vy-approve-reschedule-vy-resched-1"]',
    ) as FakeDomNode | null;
    await act(async () => {
      clickNode(approveReschedBtn!);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]')).not.toBeNull();
    // 1-click dismiss removes the brief card cleanly
    const dismissBriefBtn = container.querySelector(
      '[data-testid="calendar-vy-dismiss-vy-brief-1"]',
    ) as FakeDomNode | null;
    await act(async () => {
      clickNode(dismissBriefBtn!);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.querySelector('[data-testid="calendar-vy-brief-vy-brief-1"]')).toBeNull();

    // Enforce DESIGN.md 1.1: zero "Hỏi <name>" coworker chatbot triggers
    expect((globalThis.document.body.textContent ?? '')).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
  });

  it('renders secondary timezone gutter, honest Google Meet toggle, copy meeting link, mini-month sync, and shortcuts (#13837)', async () => {
    state.connections = [];
    const writeText = vi.fn(async () => undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const renderTree = () => (
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root!.render(renderTree());
        await new Promise((r) => setTimeout(r, 30));
      });

      // 1. Secondary timezone selector renders Asia/Kolkata gutter beside primary gutter
      const tzSelect = container.querySelector('[data-testid="calendar-secondary-tz-select"]') as FakeDomNode | null;
      expect(tzSelect).not.toBeNull();
      expect(container.querySelector('[data-testid="calendar-secondary-tz-gutter"]')).toBeNull();

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
        setter?.call(tzSelect!, 'Asia/Kolkata');
        tzSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
        await new Promise((r) => setTimeout(r, 15));
      });
      const secGutter = container.querySelector('[data-testid="calendar-secondary-tz-gutter"]');
      expect(secGutter).not.toBeNull();
      expect(secGutter?.getAttribute('data-timezone')).toBe('Asia/Kolkata');
      expect(secGutter?.textContent ?? '').toContain(':30');

      // 2. Copy meeting link button in event popover copies safe https URL
      const confirmedCard = container.querySelector('[data-testid="calendar-event-card-ag:confirmed"]');
      expect(confirmedCard).not.toBeNull();
      await act(async () => {
        clickNode(confirmedCard!);
        await new Promise((r) => setTimeout(r, 15));
      });
      const copyBtn = globalThis.document.body.querySelector(
        '[data-testid="calendar-event-copy-join-link"]',
      ) as FakeDomNode | null;
      expect(copyBtn).not.toBeNull();
      await act(async () => {
        clickNode(copyBtn!);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(writeText).toHaveBeenCalledWith('https://meet.google.com/abc-defg-hij');

      // Shortcuts are ignored while the event dialog is open
      state.navigateCalls = [];
      await act(async () => {
        window.dispatchEvent({ type: 'keydown', key: 'm', bubbles: true, cancelable: true } as unknown as Event);
      });
      expect(state.navigateCalls).toHaveLength(0);

      // Close popover
      const dialogEl = globalThis.document.body.querySelector(
        '[data-testid="calendar-event-dialog"]',
      ) as FakeDomNode | null;
      const dialogBtns = dialogEl?.querySelectorAll('button') ?? [];
      const closeBtn = dialogBtns[dialogBtns.length - 1] ?? null;
      await act(async () => {
        if (closeBtn) clickNode(closeBtn);
        await new Promise((r) => setTimeout(r, 15));
      });

      // 3. Google Meet toggle is disabled with honest copy when disconnected
      const newBtn = container.querySelector('[data-testid="calendar-new-event-btn"]') as FakeDomNode | null;
      expect(newBtn).not.toBeNull();
      await act(async () => {
        clickNode(newBtn!);
        await new Promise((r) => setTimeout(r, 15));
      });
      const meetSwitch = globalThis.document.body.querySelector(
        '[data-testid="calendar-event-conference-switch"]',
      ) as FakeDomNode | null;
      expect(meetSwitch).not.toBeNull();
      expect(meetSwitch?.getAttribute('disabled')).not.toBeNull();
      expect(meetSwitch?.getAttribute('aria-checked')).toBe('false');

      // Close create modal
      const cancelModalBtn = globalThis.document.body.querySelector(
        '[data-testid="calendar-event-modal-cancel"]',
      ) as FakeDomNode | null;
      await act(async () => {
        clickNode(cancelModalBtn!);
        await new Promise((r) => setTimeout(r, 15));
      });

      // 4. Mini-month syncs when navigating next month/week or pressing Today
      const miniTitleBefore = container.querySelector('[data-testid="calendar-mini-month-title"]')?.textContent ?? '';
      state.search = { view: 'month', date: '2026-08-10' };
      await act(async () => {
        root!.render(renderTree());
        await new Promise((r) => setTimeout(r, 20));
      });
      const miniTitleAfter = container.querySelector('[data-testid="calendar-mini-month-title"]')?.textContent ?? '';
      expect(miniTitleAfter).not.toBe(miniTitleBefore);

      // Clear secondary timezone selection so no localStorage state leaks to later tests
      const tzSelectReset = container.querySelector('[data-testid="calendar-secondary-tz-select"]') as FakeDomNode | null;
      await act(async () => {
        if (tzSelectReset) {
          const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
          setter?.call(tzSelectReset, '');
          tzSelectReset.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
        }
        await new Promise((r) => setTimeout(r, 10));
      });

      // 5. Keyboard shortcut 'd' switches view, 't' jumps to today, and 'c' opens create modal
      state.navigateCalls = [];
      await act(async () => {
        window.dispatchEvent({ type: 'keydown', key: 'd', bubbles: true, cancelable: true } as unknown as Event);
      });
      expect(state.navigateCalls.some((c) => c.search?.view === 'day')).toBe(true);

      state.navigateCalls = [];
      await act(async () => {
        window.dispatchEvent({ type: 'keydown', key: 't', bubbles: true, cancelable: true } as unknown as Event);
      });
      expect(state.navigateCalls.some((c) => typeof c.search?.date === 'string')).toBe(true);

      await act(async () => {
        window.dispatchEvent({ type: 'keydown', key: 'c', bubbles: true, cancelable: true } as unknown as Event);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]')).not.toBeNull();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(globalThis.navigator, 'clipboard', clipboardDescriptor);
      } else {
        delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
      }
      try {
        const store = globalThis.localStorage;
        if (store) {
          const toRemove: string[] = [];
          for (let i = 0; i < store.length; i += 1) {
            const k = store.key(i);
            if (k && k.startsWith(CALENDAR_SECONDARY_TZ_PREFS_PREFIX)) toRemove.push(k);
          }
          for (const k of toRemove) store.removeItem(k);
        }
      } catch {
        // Ignore storage restrictions.
      }
    }
  });

  it('auto-enables syncExternal and submits conference: true when Google Calendar write-back is active (#13837)', async () => {
    state.connections = [
      {
        id: '00000000-0000-4000-8000-0000000000c1',
        provider: 'google',
        displayName: 'lan@gmail.test',
        status: 'active',
        statusReason: null,
        lastSyncedAt: '2026-06-10T01:00:00.000Z',
        writeBack: true,
        canWriteBack: true,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-06-01T00:00:00.000Z',
      },
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const newBtn = container.querySelector('[data-testid="calendar-new-event-btn"]') as FakeDomNode | null;
    await act(async () => {
      clickNode(newBtn!);
      await new Promise((r) => setTimeout(r, 15));
    });

    const meetSwitch = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-conference-switch"]',
    ) as FakeDomNode | null;
    const syncSwitch = globalThis.document.body.querySelector(
      '[data-testid="calendar-event-sync-external-switch"]',
    ) as FakeDomNode | null;
    expect(meetSwitch).not.toBeNull();
    expect(meetSwitch?.getAttribute('disabled')).toBeNull();
    expect(syncSwitch?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      clickNode(meetSwitch!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(meetSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(syncSwitch?.getAttribute('aria-checked')).toBe('true');

    // Turning Meet back off restores syncExternal to false when it was auto-enabled by Meet
    await act(async () => {
      clickNode(meetSwitch!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(meetSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(syncSwitch?.getAttribute('aria-checked')).toBe('false');

    // Re-enable Meet so submit sends both syncExternal: true and conference: true
    await act(async () => {
      clickNode(meetSwitch!);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(meetSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(syncSwitch?.getAttribute('aria-checked')).toBe('true');

    const modal = globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]') as FakeDomNode | null;
    const form = modal?.querySelector('form') ?? null;
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.addEventCalls).toHaveLength(1);
    expect(state.addEventCalls[0]).toMatchObject({
      kind: 'manual',
      syncExternal: true,
      conference: true,
    });
  });

  it('omits unchanged joinUrl on title-only edit to preserve background-settled Meet links, and sends null when cleared (#13837)', async () => {
    const pendingMeetEventId = '00000000-0000-4000-8000-0000000000f1';
    const withLinkEventId = '00000000-0000-4000-8000-0000000000f2';
    state.items = [
      makeItem({
        id: `ev:${pendingMeetEventId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Pending Meet Call',
        startsAt: '2026-06-10T02:00:00.000Z',
        endsAt: '2026-06-10T03:00:00.000Z',
        editable: true,
        joinUrl: null,
        syncExternal: true,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: `ev:${withLinkEventId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Existing Link Call',
        startsAt: '2026-06-10T04:00:00.000Z',
        endsAt: '2026-06-10T05:00:00.000Z',
        editable: true,
        joinUrl: 'https://meet.google.com/xyz-uvwx-rst',
        syncExternal: false,
        rsvpStatus: undefined,
      }),
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. Title-only edit on event with null joinUrl must NOT send joinUrl: null
    const pendingCard = container.querySelector(`[data-testid="calendar-event-card-ev:${pendingMeetEventId}"]`) as FakeDomNode | null;
    await act(async () => {
      clickNode(pendingCard!);
      await new Promise((r) => setTimeout(r, 15));
    });
    const editBtn1 = globalThis.document.body.querySelector('[data-testid="calendar-event-edit-btn"]') as FakeDomNode | null;
    await act(async () => {
      clickNode(editBtn1!);
      await new Promise((r) => setTimeout(r, 15));
    });
    const titleInput1 = globalThis.document.body.querySelector('[data-testid="calendar-event-title-input"]') as FakeDomNode | null;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
      setter?.call(titleInput1!, 'Renamed Meet Call');
      titleInput1!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    const modal1 = globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]') as FakeDomNode | null;
    await act(async () => {
      modal1!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.updateEventCalls).toHaveLength(1);
    expect(state.updateEventCalls[0]?.eventId).toBe(pendingMeetEventId);
    expect('joinUrl' in state.updateEventCalls[0]!).toBe(false);

    // 2. Explicitly clearing a non-empty joinUrl must send joinUrl: null
    const withLinkCard = container.querySelector(`[data-testid="calendar-event-card-ev:${withLinkEventId}"]`) as FakeDomNode | null;
    await act(async () => {
      clickNode(withLinkCard!);
      await new Promise((r) => setTimeout(r, 15));
    });
    const editBtn2 = globalThis.document.body.querySelector('[data-testid="calendar-event-edit-btn"]') as FakeDomNode | null;
    await act(async () => {
      clickNode(editBtn2!);
      await new Promise((r) => setTimeout(r, 15));
    });
    const joinInput2 = globalThis.document.body.querySelector('[data-testid="calendar-event-join-url-input"]') as FakeDomNode | null;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
      setter?.call(joinInput2!, '');
      joinInput2!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    const modal2 = globalThis.document.body.querySelector('[data-testid="calendar-event-modal"]') as FakeDomNode | null;
    await act(async () => {
      modal2!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.updateEventCalls).toHaveLength(2);
    expect(state.updateEventCalls[1]?.eventId).toBe(withLinkEventId);
    expect(state.updateEventCalls[1]?.joinUrl).toBeNull();
  });

  it('supports drag reschedule (vertical + cross-day), click threshold, Escape cancel, bottom-edge resize, read-only guards, and error rollback (#13875)', async () => {
    const editableId = '00000000-0000-4000-8000-0000000000d1';
    const readonlyTaxId = 'tax:vat-2026-06';
    const readonlyLeaveId = 'hr:leave-1';
    const readonlyBookingId = 'bk:1';
    const initialStart = '2026-06-10T09:00:00.000Z';
    const initialEnd = '2026-06-10T10:00:00.000Z';
    state.items = [
      makeItem({
        id: `ev:${editableId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Product Planning',
        startsAt: initialStart,
        endsAt: initialEnd,
        editable: true,
        joinUrl: 'https://meet.google.com/keep-this-link',
        syncExternal: true,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: readonlyTaxId,
        layer: 'finance_tax',
        source: 'tax_deadline',
        title: 'VAT Filing Due',
        startsAt: '2026-06-10T11:00:00.000Z',
        endsAt: '2026-06-10T12:00:00.000Z',
        editable: false,
        joinUrl: null,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: readonlyLeaveId,
        layer: 'hr_events',
        source: 'hr_leave',
        title: 'Approved Leave',
        startsAt: '2026-06-10T13:00:00.000Z',
        endsAt: '2026-06-10T14:00:00.000Z',
        editable: false,
        joinUrl: null,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: readonlyBookingId,
        layer: 'crm_bookings',
        source: 'crm_booking',
        title: 'Customer Demo',
        startsAt: '2026-06-10T15:00:00.000Z',
        endsAt: '2026-06-10T16:00:00.000Z',
        editable: false,
        joinUrl: null,
        rsvpStatus: undefined,
      }),
    ];

    const renderTree = () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <TooltipProvider>
            <CalendarPage />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root!.render(renderTree());
      await new Promise((r) => setTimeout(r, 30));
    });

    const card = container.querySelector(`[data-testid="calendar-event-card-ev:${editableId}"]`) as FakeDomNode | null;
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-editable')).toBe('true');

    // 1. Read-only layers never become draggable or expose resize handles
    for (const roId of [readonlyTaxId, readonlyLeaveId, readonlyBookingId]) {
      const roCard = container.querySelector(`[data-testid="calendar-event-card-${roId}"]`) as FakeDomNode | null;
      expect(roCard).not.toBeNull();
      expect(roCard!.getAttribute('data-editable')).toBe('false');
      expect(container.querySelector(`[data-testid="calendar-event-resize-handle-${roId}"]`)).toBeNull();
      await act(async () => {
        roCard!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 10, clientX: 250, clientY: 100, bubbles: true });
        roCard!.dispatchEvent({ type: 'pointermove', pointerId: 10, clientX: 250, clientY: 148, bubbles: true });
        roCard!.dispatchEvent({ type: 'pointerup', pointerId: 10, clientX: 250, clientY: 148, bubbles: true });
      });
    }
    expect(state.updateEventCalls).toHaveLength(0);

    // 2. Sub-threshold movement (< 6px) + click opens popover cleanly without mutating
    await act(async () => {
      card!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 250, clientY: 200, bubbles: true });
      card!.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 250, clientY: 203, bubbles: true });
      card!.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 250, clientY: 203, bubbles: true });
      clickNode(card!);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(state.updateEventCalls).toHaveLength(0);
    expect(globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]')).not.toBeNull();
    // Close popover
    const dialogEl = globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]') as FakeDomNode | null;
    const dialogBtns = dialogEl?.querySelectorAll('button') ?? [];
    await act(async () => {
      if (dialogBtns[dialogBtns.length - 1]) clickNode(dialogBtns[dialogBtns.length - 1]!);
      await new Promise((r) => setTimeout(r, 15));
    });

    // 2b. Plain clicks on the overlay move/resize handles still open the event detail popover
    for (const handleTestId of [
      `calendar-event-move-handle-ev:${editableId}`,
      `calendar-event-resize-handle-ev:${editableId}`,
    ]) {
      const handleEl = container.querySelector(`[data-testid="${handleTestId}"]`) as FakeDomNode | null;
      expect(handleEl).not.toBeNull();
      await act(async () => {
        clickNode(handleEl!);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]')).not.toBeNull();
      const d = globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]') as FakeDomNode | null;
      const btns = d?.querySelectorAll('button') ?? [];
      await act(async () => {
        if (btns[btns.length - 1]) clickNode(btns[btns.length - 1]!);
        await new Promise((r) => setTimeout(r, 15));
      });
    }
    expect(state.updateEventCalls).toHaveLength(0);

    // 3. Escape cancels mid-drag without calling updateEvent or opening popover
    await act(async () => {
      card!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 250, clientY: 200, bubbles: true });
      card!.dispatchEvent({ type: 'pointermove', pointerId: 3, clientX: 250, clientY: 248, bubbles: true });
    });
    expect(container.querySelector('[data-testid="calendar-event-drag-preview"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true } as unknown as Event);
      card!.dispatchEvent({ type: 'pointerup', pointerId: 3, clientX: 250, clientY: 248, bubbles: true });
      clickNode(card!);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.querySelector('[data-testid="calendar-event-drag-preview"]')).toBeNull();
    expect(globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]')).toBeNull();
    expect(state.updateEventCalls).toHaveLength(0);

    // 4. Cross-day + vertical drag in Week view commits ONLY { eventId, startsAt, endsAt } (preserving joinUrl)
    const dayCols = container.querySelector('[data-testid="calendar-day-columns"]') as FakeDomNode | null;
    expect(dayCols).not.toBeNull();
    dayCols!.getBoundingClientRect = () => ({
      top: 0,
      bottom: 24 * 48,
      left: 0,
      right: 700,
      width: 700,
      height: 24 * 48,
      x: 0,
      y: 0,
    });
    state.updateEventImpl = async (input) => {
      const nextStartsAt = String(input.startsAt);
      const nextEndsAt = String(input.endsAt);
      state.items = state.items.map((it) =>
        it.id === `ev:${editableId}` ? { ...it, startsAt: nextStartsAt, endsAt: nextEndsAt } : it,
      );
      return {
        id: editableId,
        startsAt: nextStartsAt,
        endsAt: nextEndsAt,
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Product Planning',
        kind: 'manual',
        allDay: false,
        joinUrl: 'https://meet.google.com/keep-this-link',
        syncExternal: true,
        attendees: [],
      };
    };

    // Column 2 (2026-06-10) is x=200..299; column 3 (2026-06-11) is x=300..399; +24px = +30 min
    await act(async () => {
      card!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 4, clientX: 250, clientY: 200, bubbles: true });
      card!.dispatchEvent({ type: 'pointermove', pointerId: 4, clientX: 350, clientY: 224, bubbles: true });
    });
    const crossPreview = container.querySelector('[data-testid="calendar-event-drag-preview"]');
    expect(crossPreview?.getAttribute('data-target-ymd')).toBe('2026-06-11');
    await act(async () => {
      card!.dispatchEvent({ type: 'pointerup', pointerId: 4, clientX: 350, clientY: 224, bubbles: true });
      // Synthetic click right after drag release must be suppressed
      clickNode(card!);
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(globalThis.document.body.querySelector('[data-testid="calendar-event-dialog"]')).toBeNull();
    expect(state.updateEventCalls).toHaveLength(1);
    const moveCall = state.updateEventCalls[0]!;
    expect(Object.keys(moveCall).sort()).toEqual(['endsAt', 'eventId', 'startsAt']);
    expect(Date.parse(String(moveCall.startsAt)) - Date.parse(initialStart)).toBe((24 * 60 + 30) * 60_000);
    expect(Date.parse(String(moveCall.endsAt)) - Date.parse(String(moveCall.startsAt))).toBe(60 * 60_000);

    // 5. Bottom-edge resize handle drag increases duration by +30 min (+24px at 48px/hr)
    const resizeHandle = container.querySelector(
      `[data-testid="calendar-event-resize-handle-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    expect(resizeHandle).not.toBeNull();
    await act(async () => {
      resizeHandle!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 5, clientX: 350, clientY: 300, bubbles: true });
      resizeHandle!.dispatchEvent({ type: 'pointermove', pointerId: 5, clientX: 350, clientY: 324, bubbles: true });
      resizeHandle!.dispatchEvent({ type: 'pointerup', pointerId: 5, clientX: 350, clientY: 324, bubbles: true });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(state.updateEventCalls).toHaveLength(2);
    const resizeCall = state.updateEventCalls[1]!;
    expect(Date.parse(String(resizeCall.endsAt)) - Date.parse(String(resizeCall.startsAt))).toBe(90 * 60_000);

    // 6. Keyboard ArrowDown / ArrowUp on resize handle previews deltas and commits on keyup (90 -> 105 -> 90 min)
    const resizeHandleAfter = container.querySelector(
      `[data-testid="calendar-event-resize-handle-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    await act(async () => {
      resizeHandleAfter!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
      resizeHandleAfter!.dispatchEvent({ type: 'keyup', key: 'ArrowDown', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(state.updateEventCalls).toHaveLength(3);
    const kbExpandCall = state.updateEventCalls[2]!;
    expect(Date.parse(String(kbExpandCall.endsAt)) - Date.parse(String(kbExpandCall.startsAt))).toBe(105 * 60_000);

    const resizeHandleShrink = container.querySelector(
      `[data-testid="calendar-event-resize-handle-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    await act(async () => {
      resizeHandleShrink!.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true, cancelable: true });
      resizeHandleShrink!.dispatchEvent({ type: 'keyup', key: 'ArrowUp', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(state.updateEventCalls).toHaveLength(4);
    const kbResizeCall = state.updateEventCalls[3]!;
    expect(Date.parse(String(kbResizeCall.endsAt)) - Date.parse(String(kbResizeCall.startsAt))).toBe(90 * 60_000);

    // 7. Touch pointer on card body does not hijack scrolling; dedicated touch move handle reschedules
    const cardTouchCheck = container.querySelector(
      `[data-testid="calendar-event-card-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    await act(async () => {
      cardTouchCheck!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 11, pointerType: 'touch', clientX: 350, clientY: 200, bubbles: true });
      cardTouchCheck!.dispatchEvent({ type: 'pointermove', pointerId: 11, pointerType: 'touch', clientX: 350, clientY: 248, bubbles: true });
      cardTouchCheck!.dispatchEvent({ type: 'pointerup', pointerId: 11, pointerType: 'touch', clientX: 350, clientY: 248, bubbles: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(state.updateEventCalls).toHaveLength(4);

    // 8. Overlapping updates serialize per event; if #1 succeeds and #2 fails, rollback lands on #1's saved time
    const pendingResolvers: Array<{
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      input: Record<string, unknown>;
    }> = [];
    state.updateEventImpl = (input) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ resolve, reject, input });
      });

    const cardSerial = container.querySelector(
      `[data-testid="calendar-event-card-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    // Dispatch drag #1 (+60 min)
    await act(async () => {
      cardSerial!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 6, clientX: 350, clientY: 200, bubbles: true });
      cardSerial!.dispatchEvent({ type: 'pointermove', pointerId: 6, clientX: 350, clientY: 248, bubbles: true });
      cardSerial!.dispatchEvent({ type: 'pointerup', pointerId: 6, clientX: 350, clientY: 248, bubbles: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(pendingResolvers).toHaveLength(1);
    const req1Start = String(pendingResolvers[0]!.input.startsAt);
    const req1End = String(pendingResolvers[0]!.input.endsAt);

    // Dispatch drag #2 (+120 min) via touch move handle while #1 is still in flight -> must queue, NOT send concurrently
    const moveHandle = container.querySelector(
      `[data-testid="calendar-event-move-handle-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    expect(moveHandle).not.toBeNull();
    await act(async () => {
      moveHandle!.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, pointerType: 'touch', clientX: 350, clientY: 200, bubbles: true });
      moveHandle!.dispatchEvent({ type: 'pointermove', pointerId: 7, pointerType: 'touch', clientX: 350, clientY: 296, bubbles: true });
      moveHandle!.dispatchEvent({ type: 'pointerup', pointerId: 7, pointerType: 'touch', clientX: 350, clientY: 296, bubbles: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    // Still only 1 RPC in flight!
    expect(pendingResolvers).toHaveLength(1);

    // Resolve #1 -> updates cache baseline and immediately flushes queued #2
    state.items = state.items.map((it) =>
      it.id === `ev:${editableId}` ? { ...it, startsAt: req1Start, endsAt: req1End } : it,
    );
    await act(async () => {
      pendingResolvers[0]!.resolve({
        id: editableId,
        startsAt: req1Start,
        endsAt: req1End,
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Product Planning',
        kind: 'manual',
        allDay: false,
        joinUrl: 'https://meet.google.com/keep-this-link',
        syncExternal: true,
        attendees: [],
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pendingResolvers).toHaveLength(2);
    const req2Start = String(pendingResolvers[1]!.input.startsAt);
    const cardInFlight = container.querySelector(
      `[data-testid="calendar-event-card-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    expect(cardInFlight?.getAttribute('data-starts-at')).toBe(req2Start);

    // Reject #2 -> card MUST roll back to #1's saved time (NOT the earlier pre-drag time) and show error toast
    await act(async () => {
      pendingResolvers[1]!.reject(new Error('Server rejected reschedule'));
      await new Promise((r) => setTimeout(r, 25));
    });
    const cardAfterFail = container.querySelector(
      `[data-testid="calendar-event-card-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    expect(cardAfterFail?.getAttribute('data-starts-at')).toBe(req1Start);
    expect(cardAfterFail?.getAttribute('data-ends-at')).toBe(req1End);
    expect(currentToasts().some((item) => item.tone === 'error' && item.message.includes('Server rejected reschedule'))).toBe(true);

    // 9. Viewer role cannot drag or resize even editable-flagged items
    state.role = 'viewer';
    await act(async () => {
      await state.qc.invalidateQueries();
      await new Promise((r) => setTimeout(r, 30));
    });
    const viewerCard = container.querySelector(
      `[data-testid="calendar-event-card-ev:${editableId}"]`,
    ) as FakeDomNode | null;
    expect(viewerCard?.getAttribute('data-editable')).toBe('false');
    expect(container.querySelector(`[data-testid="calendar-event-resize-handle-ev:${editableId}"]`)).toBeNull();
  });

  it('commits clamped keyboard resize steps (20->15m and 23:55->24:00) without double-rounding (#13875)', async () => {
    const tz = browserTimeZone();
    const shortId = '00000000-0000-4000-8000-0000000000d2';
    const lateId = '00000000-0000-4000-8000-0000000000d3';
    state.items = [
      makeItem({
        id: `ev:${shortId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Quick Check-in',
        startsAt: localWallTimeUtcIso('2026-06-10', 9 * 60, tz),
        endsAt: localWallTimeUtcIso('2026-06-10', 9 * 60 + 20, tz),
        editable: true,
        joinUrl: null,
        rsvpStatus: undefined,
      }),
      makeItem({
        id: `ev:${lateId}`,
        layer: 'my_calendar',
        source: 'calendar_event',
        title: 'Late Wrap',
        startsAt: localWallTimeUtcIso('2026-06-10', 23 * 60, tz),
        endsAt: localWallTimeUtcIso('2026-06-10', 23 * 60 + 55, tz),
        editable: true,
        joinUrl: null,
        rsvpStatus: undefined,
      }),
    ];

    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <CalendarPage />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // Shrink 20-min event via ArrowUp -> must commit 15 min (not discard -5m clamp)
    const shortHandle = container.querySelector(
      `[data-testid="calendar-event-resize-handle-ev:${shortId}"]`,
    ) as FakeDomNode | null;
    expect(shortHandle).not.toBeNull();
    await act(async () => {
      shortHandle!.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true, cancelable: true });
      shortHandle!.dispatchEvent({ type: 'keyup', key: 'ArrowUp', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.updateEventCalls).toHaveLength(1);
    expect(Date.parse(String(state.updateEventCalls[0]!.endsAt)) - Date.parse(String(state.updateEventCalls[0]!.startsAt))).toBe(15 * 60_000);

    // Extend 23:00-23:55 event via ArrowDown -> clamps to 24:00 (60 min, never discarded)
    const lateHandle = container.querySelector(
      `[data-testid="calendar-event-resize-handle-ev:${lateId}"]`,
    ) as FakeDomNode | null;
    expect(lateHandle).not.toBeNull();
    await act(async () => {
      lateHandle!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
      lateHandle!.dispatchEvent({ type: 'keyup', key: 'ArrowDown', bubbles: true, cancelable: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.updateEventCalls).toHaveLength(2);
    const lateDurationMin =
      (Date.parse(String(state.updateEventCalls[1]!.endsAt)) -
        Date.parse(String(state.updateEventCalls[1]!.startsAt))) /
      60_000;
    expect(lateDurationMin).toBe(60);
  });

  it('announces only the shifted zone offset(s) in the DST aria-label (#13880)', async () => {
    const dstWeek = [
      '2027-11-02',
      '2027-11-03',
      '2027-11-04',
      '2027-11-05',
      '2027-11-06',
      '2027-11-07',
      '2027-11-08',
    ];
    const renderGrid = async (timeZone: string, secondaryTimeZone: string, days: readonly string[]) => {
      await act(async () => {
        root!.render(
          <I18nProvider>
            <TooltipProvider>
              <CalendarGrid
                view="week"
                anchorYmd={days[days.length - 1]!}
                todayYmd={days[0]!}
                days={days}
                timeZone={timeZone}
                secondaryTimeZone={secondaryTimeZone}
                workingHours={DEFAULT_WORKING_HOURS}
                holidays={[]}
                items={[]}
                onSelectItem={() => undefined}
                onSelectDay={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
        await new Promise((r) => setTimeout(r, 15));
      });
      const header = container.querySelector('[data-testid="calendar-secondary-tz-header"]') as FakeDomNode | null;
      expect(header).not.toBeNull();
      return header!;
    };

    // Only primary shifts (America/New_York GMT-4 -> GMT-5; Asia/Ho_Chi_Minh stays GMT+7)
    const primaryOnly = await renderGrid('America/New_York', 'Asia/Ho_Chi_Minh', dstWeek);
    expect(primaryOnly.getAttribute('data-dst-varies')).toBe('true');
    expect(primaryOnly.getAttribute('aria-label')).toContain('America/New_York GMT-4 -> GMT-5');
    expect(primaryOnly.getAttribute('aria-label')).not.toContain('GMT+7 -> GMT+7');

    // Only secondary shifts (Asia/Ho_Chi_Minh stays GMT+7; America/New_York GMT-4 -> GMT-5)
    const secondaryOnly = await renderGrid('Asia/Ho_Chi_Minh', 'America/New_York', dstWeek);
    expect(secondaryOnly.getAttribute('data-dst-varies')).toBe('true');
    expect(secondaryOnly.getAttribute('aria-label')).toContain('America/New_York GMT-4 -> GMT-5');
    expect(secondaryOnly.getAttribute('aria-label')).not.toContain('GMT+7 -> GMT+7');

    // Both shift (America/Chicago GMT-5 -> GMT-6 and America/New_York GMT-4 -> GMT-5)
    const bothShift = await renderGrid('America/New_York', 'America/Chicago', dstWeek);
    expect(bothShift.getAttribute('data-dst-varies')).toBe('true');
    expect(bothShift.getAttribute('aria-label')).toContain(
      'America/Chicago GMT-5 -> GMT-6, America/New_York GMT-4 -> GMT-5',
    );

    // Neither shifts
    const steadyWeek = [
      '2026-06-08',
      '2026-06-09',
      '2026-06-10',
      '2026-06-11',
      '2026-06-12',
      '2026-06-13',
      '2026-06-14',
    ];
    const steady = await renderGrid('Asia/Ho_Chi_Minh', 'Asia/Kolkata', steadyWeek);
    expect(steady.getAttribute('data-dst-varies')).toBeNull();
    expect(steady.getAttribute('aria-label')).not.toContain('->');
  });

  it('keeps sticky header, all-day strip, and day columns in one scroll container with 72px/136px gutters and 07:00 top clearance (#14093)', async () => {
    const weekDays = [
      '2026-06-08',
      '2026-06-09',
      '2026-06-10',
      '2026-06-11',
      '2026-06-12',
      '2026-06-13',
      '2026-06-14',
    ];
    const allDayItems: CalendarGridItem[] = [
      makeItem({
        id: 'ev:allday-align',
        source: 'calendar_event',
        layer: 'my_calendar',
        title: 'Họp tổng kết',
        startsAt: '2026-06-10T00:00:00.000Z',
        endsAt: '2026-06-11T00:00:00.000Z',
        allDay: true,
        rsvpStatus: undefined,
      }),
    ];

    const renderGrid = async (opts: {
      view: 'day' | 'week';
      locale: 'vi' | 'en';
      secondaryTimeZone?: string | null;
      workingHours?: typeof DEFAULT_WORKING_HOURS;
    }) => {
      await act(async () => {
        setActiveLocale(opts.locale);
        root!.render(
          <I18nProvider>
            <TooltipProvider>
              <CalendarGrid
                view={opts.view}
                anchorYmd="2026-06-10"
                todayYmd="2026-06-10"
                days={opts.view === 'day' ? ['2026-06-10'] : weekDays}
                timeZone="Asia/Ho_Chi_Minh"
                secondaryTimeZone={opts.secondaryTimeZone ?? null}
                workingHours={opts.workingHours ?? DEFAULT_WORKING_HOURS}
                holidays={[]}
                items={allDayItems}
                onSelectItem={() => undefined}
                onSelectDay={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
        await new Promise((r) => setTimeout(r, 15));
      });
    };

    // Single timezone (Vietnamese "Cả ngày", week view)
    await renderGrid({ view: 'week', locale: 'vi' });
    const stickyHeader = container.querySelector('[data-testid="calendar-sticky-header"]') as FakeDomNode | null;
    const allDayStrip = container.querySelector('[data-testid="calendar-all-day-strip"]') as FakeDomNode | null;
    const dayCols = container.querySelector('[data-testid="calendar-day-columns"]') as FakeDomNode | null;
    expect(stickyHeader).not.toBeNull();
    expect(allDayStrip).not.toBeNull();
    expect(dayCols).not.toBeNull();

    // Header + all-day strip stay sticky inside the exact same scroll container as day columns
    const stickyClasses = stickyHeader!.getAttribute('class') ?? '';
    expect(stickyClasses).toContain('sticky');
    expect(stickyClasses).toContain('top-0');
    expect(stickyClasses).toContain('z-20');
    expect(stickyClasses).toContain('bg-background');
    expect(allDayStrip!.parentElement).toBe(stickyHeader);

    const timeGridWrapper = dayCols!.parentElement;
    const scrollContainer = stickyHeader!.parentElement;
    expect(scrollContainer).not.toBeNull();
    expect(timeGridWrapper?.parentElement).toBe(scrollContainer);
    expect(scrollContainer!.getAttribute('class') ?? '').toContain('overflow-y-auto');
    expect(scrollContainer!.getAttribute('class') ?? '').toContain('group-data-[vy-dock-floating=true]/main:pb-20');
    expect(scrollContainer!.getAttribute('class') ?? '').toContain('group-data-[vy-dock-floating=true]/main:scroll-pb-20');

    // Timed grid isolates its z-index layer at z-0 below the z-20 sticky header
    const timeGridClasses = timeGridWrapper!.getAttribute('class') ?? '';
    expect(timeGridClasses).toContain('relative');
    expect(timeGridClasses).toContain('z-0');

    // Header row, all-day strip, and timed grid share 72px single-timezone gutter
    const headerRow = stickyHeader!.children[0] ?? null;
    expect(headerRow?.getAttribute('class') ?? '').toContain('grid-cols-[72px_1fr]');
    expect(allDayStrip!.getAttribute('class') ?? '').toContain('grid-cols-[72px_1fr]');
    expect(timeGridClasses).toContain('grid-cols-[72px_1fr]');
    expect(allDayStrip!.getAttribute('class') ?? '').toContain('max-h-28');
    expect(allDayStrip!.getAttribute('class') ?? '').toContain('overflow-y-auto');
    expect(allDayStrip!.getAttribute('class') ?? '').toContain('[scrollbar-width:none]');
    expect(allDayStrip!.getAttribute('class') ?? '').toContain('[&::-webkit-scrollbar]:hidden');
    expect(scrollContainer!.style.getPropertyValue('scroll-padding-top')).toMatch(/^\d+px$/);

    // "Cả ngày" stays on one line inside the widened gutter
    const allDayLabelCell = allDayStrip!.children[0] ?? null;
    expect(allDayLabelCell?.textContent).toBe('Cả ngày');
    expect(allDayLabelCell?.getAttribute('class') ?? '').toContain('whitespace-nowrap');
    expect(allDayLabelCell?.getAttribute('class') ?? '').toContain('px-2');

    // Initial scroll gives 12px clearance above 07:00 line (4px above the -top-2 / -8px hour label)
    expect(scrollContainer!.scrollTop).toBe(7 * 48 - 12);
    expect(7 * 48 - scrollContainer!.scrollTop).toBeGreaterThanOrEqual(8);

    // Day view keeps the same sticky scroll container and top clearance
    await renderGrid({ view: 'day', locale: 'en' });
    const daySticky = container.querySelector('[data-testid="calendar-sticky-header"]') as FakeDomNode | null;
    const dayAllDay = container.querySelector('[data-testid="calendar-all-day-strip"]') as FakeDomNode | null;
    const dayViewCols = container.querySelector('[data-testid="calendar-day-columns"]') as FakeDomNode | null;
    expect(dayAllDay?.parentElement).toBe(daySticky);
    expect(dayViewCols?.parentElement?.parentElement).toBe(daySticky?.parentElement);
    expect(dayAllDay?.children[0]?.textContent).toBe('All day');
    expect(dayAllDay?.children[0]?.getAttribute('class') ?? '').toContain('whitespace-nowrap');
    expect(daySticky?.parentElement?.scrollTop).toBe(7 * 48 - 12);

    // Secondary timezone widens outer gutter to 136px (72px + 64px) and clamps early-hour scroll to 0
    await renderGrid({
      view: 'week',
      locale: 'en',
      secondaryTimeZone: 'Asia/Kolkata',
      workingHours: {
        timeZone: 'Asia/Ho_Chi_Minh',
        windows: [{ weekday: 1, start: 60, end: 540 }],
      },
    });
    const secSticky = container.querySelector('[data-testid="calendar-sticky-header"]') as FakeDomNode | null;
    const secAllDay = container.querySelector('[data-testid="calendar-all-day-strip"]') as FakeDomNode | null;
    const secDayCols = container.querySelector('[data-testid="calendar-day-columns"]') as FakeDomNode | null;
    const secHeader = container.querySelector('[data-testid="calendar-secondary-tz-header"]') as FakeDomNode | null;
    const secGutter = container.querySelector('[data-testid="calendar-secondary-tz-gutter"]') as FakeDomNode | null;

    expect(secSticky?.children[0]?.getAttribute('class') ?? '').toContain('grid-cols-[136px_1fr]');
    expect(secAllDay?.getAttribute('class') ?? '').toContain('grid-cols-[136px_1fr]');
    expect(secDayCols?.parentElement?.getAttribute('class') ?? '').toContain('grid-cols-[136px_1fr]');
    expect(secHeader?.parentElement?.getAttribute('class') ?? '').toContain('grid-cols-[72px_64px]');
    expect(secGutter?.parentElement?.getAttribute('class') ?? '').toContain('grid-cols-[72px_64px]');
    expect(secSticky?.parentElement?.scrollTop).toBe(0);
  });

  it('keeps mobile 375px range heading full-width, avoids orphan pin row, and unmounts desktop grid on Day/Month toggle (#14193)', async () => {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <TooltipProvider>
              <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: undefined, unpinItem: undefined }}>
                <CalendarPage />
              </AppRailPinProvider>
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const calendarPage = container.querySelector('[data-testid="calendar-page"]') as FakeDomNode | null;
    const calendarPageClasses = calendarPage?.getAttribute('class') ?? '';
    expect(calendarPageClasses).toContain('md:h-auto');
    expect(calendarPageClasses).toContain('md:min-h-0');
    expect(calendarPageClasses).toContain('md:flex-1');
    expect(calendarPageClasses).not.toContain('md:h-[calc(100dvh-var(--shell-topbar-h))]');

    const calendarDesktopSidebar = container.querySelector('[data-testid="calendar-desktop-sidebar"]') as FakeDomNode | null;
    expect(calendarDesktopSidebar?.getAttribute('class') ?? '').toContain('group-data-[vy-dock-floating=true]/main:pb-20');
    expect(calendarDesktopSidebar?.getAttribute('class') ?? '').toContain('group-data-[vy-dock-floating=true]/main:scroll-pb-20');

    const heading = container.querySelector('[data-testid="calendar-range-heading"]') as FakeDomNode | null;
    const headingClasses = heading?.getAttribute('class') ?? '';
    expect(headingClasses).toContain('w-full');
    expect(headingClasses).toContain('sm:w-auto');
    expect(headingClasses).toContain('sm:truncate');
    expect(headingClasses.split(/\s+/)).not.toContain('truncate');

    const pinBtn = container.querySelector('[data-testid="calendar-pin-toggle"]') as FakeDomNode | null;
    const newEventBtn = container.querySelector('[data-testid="calendar-new-event-btn"]') as FakeDomNode | null;
    expect(pinBtn?.parentElement).toBe(newEventBtn?.parentElement);
    expect(pinBtn?.getAttribute('class') ?? '').toContain('max-sm:min-w-11');
    expect(pinBtn?.getAttribute('class') ?? '').toContain('max-sm:ml-auto');

    const tzSelectEl = container.querySelector('[data-testid="calendar-secondary-tz-select"]') as FakeDomNode | null;
    const tzSelectWrapper = tzSelectEl?.parentElement ?? null;
    const viewSwitcher = container.querySelector('[data-testid="calendar-view-switcher"]') as FakeDomNode | null;
    expect(tzSelectWrapper?.getAttribute('data-slot')).toBe('native-select-wrapper');
    expect(tzSelectWrapper?.parentElement).toBe(viewSwitcher?.parentElement);
    expect(tzSelectWrapper?.getAttribute('class') ?? '').toContain('flex-1');
    expect(viewSwitcher?.getAttribute('class') ?? '').toContain('shrink-0');

    // Simulate mobile (<768px) matchMedia and verify desktop grids never mount on Day or Month switch.
    const originalMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    const listeners = new Set<() => void>();
    let mobileMatches = true;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        media: query,
        get matches() {
          return query.includes('min-width') ? !mobileMatches : mobileMatches;
        },
        addEventListener: (_event: string, cb: () => void) => {
          listeners.add(cb);
        },
        removeEventListener: (_event: string, cb: () => void) => {
          listeners.delete(cb);
        },
      }),
    });

    try {
      const renderGridView = async (view: 'week' | 'day' | 'month') => {
        await act(async () => {
          root!.render(
            <I18nProvider>
              <CalendarGrid
                view={view}
                anchorYmd="2027-01-01"
                todayYmd="2027-01-01"
                days={view === 'day' ? ['2027-01-01'] : ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']}
                timeZone="Asia/Ho_Chi_Minh"
                workingHours={DEFAULT_WORKING_HOURS}
                holidays={[]}
                items={[]}
                onSelectItem={() => undefined}
                onSelectDay={() => undefined}
              />
            </I18nProvider>,
          );
        });
      };

      await renderGridView('week');
      expect(container.querySelector('[data-testid="calendar-mobile-agenda"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="calendar-week-grid"]')).toBeNull();

      await renderGridView('day');
      expect(container.querySelector('[data-testid="calendar-mobile-agenda"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="calendar-day-grid"]')).toBeNull();

      await renderGridView('month');
      expect(container.querySelector('[data-testid="calendar-mobile-month-grid"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="calendar-month-grid"]')).toBeNull();

      // Resizing to desktop mounts the desktop grid cleanly.
      mobileMatches = false;
      await act(async () => {
        for (const cb of listeners) cb();
      });
      await renderGridView('day');
      expect(container.querySelector('[data-testid="calendar-day-grid"]')).not.toBeNull();
    } finally {
      if (originalMatchMediaDesc) {
        Object.defineProperty(window, 'matchMedia', originalMatchMediaDesc);
      } else {
        delete (window as unknown as { matchMedia?: unknown }).matchMedia;
      }
    }
  });
});
