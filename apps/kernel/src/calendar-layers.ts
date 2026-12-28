// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (#13243): composition-root CalendarLayerProvider registry in apps/kernel.
// Keeps packages/kernel 100% free of imports from modules/*; disabled or unentitled modules
// (LUDY_MODULES, tenant.apps_off, entitlements) are never registered or queried.
import { sql } from 'kysely';
import {
  CALENDAR_UNIFIED_MAX_ITEMS,
  CALENDAR_UNIFIED_MAX_PER_LAYER,
  DEFAULT_ON_CALENDAR_LAYERS,
  DEFAULT_TIME_ZONE,
  isGlobalPack,
  isTimeZone,
  safeJoinUrl,
  zonedDate,
  zonedInstant,
  type CalendarGridItem,
  type CalendarUnifiedRangeInput,
  type CalendarUnifiedRangeResult,
  type HrHolidayOverrideKind,
  type HrTeamLeaveCalendarReadResult,
  type ModuleId,
  type OrgHolidayOverrideEntry,
  type TaxCalendarHubOut,
  type TaxCalendarObligation,
} from '@ludy/kernel-contract';
import type {
  CalendarHolidayOverridesProvider,
  CalendarLayerProvider,
  CalendarLayerReadInput,
  CalendarLayerReadResult,
  CoveredAgendaInterval,
  ManagedCalendarEventsResolver,
} from '@ludy/kernel';
import { DomainError, type Actor, type QueryContext, type Runtime } from '@ludy/kernel-runtime';

const MINUTE_MS = 60_000;
const DEFAULT_TODO_DURATION_MIN = 30;
const DEFAULT_SOCIAL_SLOT_MIN = 30;
const DEFAULT_MEETING_DURATION_SEC = 1800;
const TAX_CALENDAR_MIN_YEAR = 2020;
const TAX_CALENDAR_MAX_YEAR = 2100;

const OPTIONAL_LAYER_UNAVAILABLE_CODES = new Set<string>([
  'FORBIDDEN',
  'NOT_FOUND',
  'MODULE_NOT_INSTALLED',
  'QUERY_NOT_FOUND',
  'APP_DISABLED',
  'NOT_ENTITLED',
  'HR_SELF_NOT_LINKED',
  'LEGAL_ENTITY_NOT_ALLOWED',
  'LEGAL_ENTITY_REQUIRED',
]);

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function isoDate(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function safeZone(value: string | null | undefined, fallback: string): string {
  return typeof value === 'string' && isTimeZone(value) ? value : fallback;
}

function localAllDayBounds(timeZone: string, startYmd: string, endExclusiveYmd: string): { startsAt: string; endsAt: string } {
  const startMs = zonedInstant(timeZone, startYmd, 0);
  const effectiveEndYmd = endExclusiveYmd > startYmd ? endExclusiveYmd : addDaysYmd(startYmd, 1);
  const endMs = zonedInstant(timeZone, effectiveEndYmd, 0);
  return {
    startsAt: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString(),
  };
}

function trimTitle(raw: string | null | undefined, fallback: string): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  return (clean || fallback).slice(0, 240);
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Notes provider (layer: 'my_tasks') - ADR-0037 strictly private to owner
// ---------------------------------------------------------------------------------------------------------------------

export const notesCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'my_tasks',
  module: 'notes',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    const rows = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select([
        'id',
        'title',
        'status',
        'due_on',
        'due_at',
        'time_zone',
        'duration_minutes',
        'calendar_event_id',
        'priority',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', input.userId)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'open')
      .where((eb) =>
        eb.or([
          eb.and([
            eb('due_at', 'is not', null),
            eb('due_at', '<', input.to),
            sql<boolean>`(due_at + pg_catalog.make_interval(mins => GREATEST(COALESCE(duration_minutes, ${DEFAULT_TODO_DURATION_MIN}), 15))) > ${input.from}::timestamptz`,
          ]),
          eb.and([
            eb('due_at', 'is', null),
            eb('due_on', 'is not', null),
            eb('due_on', '>=', input.fromDate),
            eb('due_on', '<=', input.toDate),
          ]),
        ]),
      )
      .orderBy(sql`COALESCE(due_at, (due_on::date)::timestamptz)`, 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute();

    const truncated = rows.length >= input.limit;
    const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
    const supersededEventIds: string[] = [];
    const items: CalendarGridItem[] = [];

    for (const row of trimmed) {
      if (row.calendar_event_id) supersededEventIds.push(row.calendar_event_id);
      if (row.due_at !== null) {
        const startMs = new Date(row.due_at).getTime();
        const durationMin = Math.max(15, row.duration_minutes ?? DEFAULT_TODO_DURATION_MIN);
        const endMs = startMs + durationMin * MINUTE_MS;
        items.push({
          id: `td:${row.id}`,
          layer: 'my_tasks',
          source: 'todo',
          title: trimTitle(row.title, 'Việc cá nhân'),
          startsAt: new Date(startMs).toISOString(),
          endsAt: new Date(endMs).toISOString(),
          allDay: false,
          timeZone: safeZone(row.time_zone, input.timeZone),
          status: endMs < input.now.getTime() ? 'overdue' : 'scheduled',
          joinUrl: null,
          href: '/my-work',
          meta: { priority: row.priority },
        });
      } else if (row.due_on !== null) {
        const bounds = localAllDayBounds(input.timeZone, row.due_on, addDaysYmd(row.due_on, 1));
        const todayYmd = zonedDate(input.timeZone, input.now.getTime());
        items.push({
          id: `td:${row.id}`,
          layer: 'my_tasks',
          source: 'todo',
          title: trimTitle(row.title, 'Việc cá nhân'),
          startsAt: bounds.startsAt,
          endsAt: bounds.endsAt,
          allDay: true,
          timeZone: input.timeZone,
          status: row.due_on < todayYmd ? 'overdue' : 'scheduled',
          joinUrl: null,
          href: '/my-work',
          meta: { priority: row.priority },
        });
      }
    }

    return { items, truncated, supersededEventIds };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 2. Meetings provider (layer: 'meetings') - external calendar_agenda + recorded ludy_meetings.meeting
// ---------------------------------------------------------------------------------------------------------------------

export const meetingsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'meetings',
  module: 'meetings',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    const todayYmd = zonedDate(DEFAULT_TIME_ZONE, input.now.getTime());

    const [agendaRows, meetingRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_meetings.calendar_agenda as a')
        .innerJoin('ludy_kernel.calendar_connection as c', (join) =>
          join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'),
        )
        .select([
          'a.id',
          'a.connection_id',
          'a.external_id',
          'a.title',
          'a.starts_at',
          'a.ends_at',
          'a.time_zone',
          'a.join_url',
          'a.invitee_count',
          'a.meeting_id',
          'a.all_day',
          'a.rsvp_status',
          'c.provider',
        ])
        .where('a.org_id', '=', ctx.orgId)
        .where('a.user_id', '=', input.userId)
        .where('c.status', '=', 'active')
        .where('c.read_events', '=', true)
        .where(
          sql<boolean>`(
            (a.all_day = false AND a.starts_at < ${input.to}::timestamptz AND a.ends_at > ${input.from}::timestamptz)
            OR (a.all_day = true AND a.starts_at < (${input.to}::timestamptz + interval '1 day') AND a.ends_at > (${input.from}::timestamptz - interval '1 day'))
          )`,
        )
        .orderBy('a.starts_at', 'asc')
        .orderBy('a.id', 'asc')
        .limit(input.limit)
        .execute(),
      ctx.trx
        .selectFrom('ludy_meetings.meeting as m')
        .select(['m.id', 'm.title', 'm.started_at', 'm.ended_at', 'm.length_seconds', 'm.status'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.started_at', 'is not', null)
        .where('m.started_at', '<', input.to)
        .where(
          sql<boolean>`COALESCE(m.ended_at, m.started_at + pg_catalog.make_interval(secs => GREATEST(COALESCE(m.length_seconds, ${DEFAULT_MEETING_DURATION_SEC}), 60))) > ${input.from}::timestamptz`,
        )
        .where((eb) =>
          eb.or([
            eb('m.text_retention_date', 'is', null),
            sql<boolean>`m.text_retention_date > ${todayYmd}::date`,
          ]),
        )
        .orderBy('m.started_at', 'asc')
        .orderBy('m.id', 'asc')
        .limit(input.limit)
        .execute(),
    ]);

    // Identify Ludy's own write-back copies (bookings/todos pushed to external calendars) scoped strictly to the
    // fetched agendaRows so this lookup stays bounded regardless of historical link table growth.
    const writeBackLinks =
      agendaRows.length > 0
        ? await ctx.trx
            .selectFrom('ludy_kernel.calendar_event_link')
            .select(['connection_id', 'external_id'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', '=', input.userId)
            .where('state', 'in', ['pending', 'written', 'error'])
            .where(
              'connection_id',
              'in',
              [...new Set(agendaRows.map((r) => r.connection_id))],
            )
            .where(
              'external_id',
              'in',
              [...new Set(agendaRows.map((r) => r.external_id))],
            )
            .execute()
        : [];

    const agendaTruncated = agendaRows.length >= input.limit;
    let truncated = agendaTruncated || meetingRows.length >= input.limit;
    const writeBackExternalKeys = new Set<string>(
      writeBackLinks.map((l) => `${l.connection_id}:${l.external_id}`),
    );
    const coveredAgendaKeys: string[] = [];
    const coveredAgendaIntervals: CoveredAgendaInterval[] = [];
    const agendaBusyIntervals: Array<{ id: string; startsAt: number; endsAt: number }> = [];
    let lastAgendaStartsAt: number | undefined;

    // Record every synced agenda row's key & interval (including declined and write-back echoes) so raw
    // external busy blocks covered by synced agenda data are suppressed while uncovered busy blocks remain visible.
    // All-day agenda rows store UTC date-only midnights, whereas provider FreeBusy busy blocks span local midnights
    // in the calendar's own time zone (including genuine 'UTC' calendars, falling back to input.timeZone only if invalid).
    for (const row of agendaRows) {
      const externalKey = `${row.connection_id}:${row.external_id}`;
      coveredAgendaKeys.push(externalKey);
      let startMs: number;
      let endMs: number;
      if (row.all_day) {
        const startYmd = new Date(row.starts_at).toISOString().slice(0, 10);
        const endYmd = new Date(row.ends_at).toISOString().slice(0, 10);
        const zone = row.time_zone && isTimeZone(row.time_zone) ? row.time_zone : input.timeZone;
        const bounds = localAllDayBounds(zone, startYmd, endYmd);
        startMs = Date.parse(bounds.startsAt);
        endMs = Date.parse(bounds.endsAt);
      } else {
        startMs = new Date(row.starts_at).getTime();
        endMs = new Date(row.ends_at).getTime();
      }
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        lastAgendaStartsAt = lastAgendaStartsAt === undefined ? startMs : Math.max(lastAgendaStartsAt, startMs);
        coveredAgendaIntervals.push({
          connectionId: row.connection_id,
          startsAt: startMs,
          endsAt: endMs,
        });
        if (row.rsvp_status !== 'declined' && !writeBackExternalKeys.has(externalKey)) {
          agendaBusyIntervals.push({
            id: row.id,
            startsAt: startMs,
            endsAt: endMs,
          });
        }
      }
    }

    // Deduplicate twin invites across connections (external_id + starts_at), skipping declined rows and
    // Ludy write-back copies (which are already represented by crm_bookings / my_tasks / my_calendar).
    const dedupedAgenda: typeof agendaRows = [];
    const seenAgendaIdx = new Map<string, number>();
    for (const row of agendaRows) {
      if (row.rsvp_status === 'declined') continue;
      if (writeBackExternalKeys.has(`${row.connection_id}:${row.external_id}`)) continue;
      const startMs = new Date(row.starts_at).getTime();
      const key = `${row.external_id.trim().normalize('NFC')}\0${startMs}`;
      const existingIdx = seenAgendaIdx.get(key);
      if (existingIdx === undefined) {
        seenAgendaIdx.set(key, dedupedAgenda.length);
        dedupedAgenda.push(row);
      } else {
        const kept = dedupedAgenda[existingIdx];
        if (kept && kept.meeting_id === null && row.meeting_id !== null) {
          dedupedAgenda[existingIdx] = row;
        }
      }
    }

    const linkedMeetingIds = new Set<string>();
    const items: CalendarGridItem[] = [];
    const rangeFromMs = input.from.getTime();
    const rangeToMs = input.to.getTime();

    for (const row of dedupedAgenda) {
      let startsAt: string;
      let endsAt: string;
      if (row.all_day) {
        const startYmd = new Date(row.starts_at).toISOString().slice(0, 10);
        const endYmd = new Date(row.ends_at).toISOString().slice(0, 10);
        const bounds = localAllDayBounds(input.timeZone, startYmd, endYmd);
        const localStartMs = Date.parse(bounds.startsAt);
        const localEndMs = Date.parse(bounds.endsAt);
        // After converting UTC date-only midnights to viewer-local midnights, drop all-day rows that fall
        // outside [input.from, input.to) so UTC+7 ranges never include the prior day's all-day event.
        if (!Number.isFinite(localStartMs) || !Number.isFinite(localEndMs) || localEndMs <= rangeFromMs || localStartMs >= rangeToMs) {
          continue;
        }
        startsAt = bounds.startsAt;
        endsAt = bounds.endsAt;
      } else {
        startsAt = new Date(row.starts_at).toISOString();
        endsAt = new Date(row.ends_at).toISOString();
      }
      if (row.meeting_id) linkedMeetingIds.add(row.meeting_id);
      const status =
        row.rsvp_status === 'tentative'
          ? 'tentative'
          : row.rsvp_status === 'needs_action'
            ? 'needs_action'
            : 'confirmed';
      const provider =
        row.provider === 'google' || row.provider === 'microsoft' || row.provider === 'caldav'
          ? row.provider
          : undefined;
      items.push({
        id: `ag:${row.id}`,
        layer: 'meetings',
        source: 'external_agenda',
        title: trimTitle(row.title, 'Cuộc họp'),
        startsAt,
        endsAt,
        allDay: row.all_day,
        timeZone: row.all_day ? input.timeZone : safeZone(row.time_zone, input.timeZone),
        status,
        rsvpStatus: row.rsvp_status,
        ...(provider !== undefined ? { provider } : {}),
        joinUrl: safeJoinUrl(row.join_url),
        href: row.meeting_id ? `/meetings/${row.meeting_id}` : '/meetings',
        meta: {
          invitees: row.invitee_count,
          ...(row.meeting_id ? { linkedMeeting: true } : {}),
        },
      });
    }

    for (const m of meetingRows) {
      if (linkedMeetingIds.has(m.id)) continue;
      const startMs = new Date(m.started_at as Date).getTime();
      const endMs =
        m.ended_at !== null
          ? Math.max(startMs + MINUTE_MS, new Date(m.ended_at).getTime())
          : startMs + Math.max(60, m.length_seconds ?? DEFAULT_MEETING_DURATION_SEC) * 1000;
      items.push({
        id: `mt:${m.id}`,
        layer: 'meetings',
        source: 'meeting',
        title: trimTitle(m.title, 'Cuộc họp'),
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        allDay: false,
        timeZone: input.timeZone,
        status: 'confirmed',
        joinUrl: null,
        href: `/meetings/${m.id}`,
        meta: { meetingStatus: m.status },
      });
    }

    items.sort(
      (a, b) => a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id),
    );
    if (items.length > CALENDAR_UNIFIED_MAX_PER_LAYER) {
      truncated = true;
      items.length = CALENDAR_UNIFIED_MAX_PER_LAYER;
    }

    return {
      items,
      truncated,
      coveredAgendaKeys,
      coveredAgendaIntervals,
      agendaBusyIntervals,
      agendaTruncated,
      ...(lastAgendaStartsAt !== undefined ? { lastAgendaStartsAt } : {}),
    };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 3. CRM Bookings provider (layer: 'crm_bookings') - matches loadBookings/bookingGet authorization rules
// ---------------------------------------------------------------------------------------------------------------------

export const crmBookingsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'crm_bookings',
  module: 'crm',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    if (ctx.role === 'viewer') {
      return { items: [], available: false };
    }
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    const rows = await ctx.trx
      .selectFrom('ludy_crm.booking as b')
      .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
      .leftJoin('ludy_kernel.calendar_event as ev', (j) =>
        j.onRef('ev.org_id', '=', 'b.org_id').onRef('ev.id', '=', 'b.calendar_event_id'),
      )
      .select([
        'b.id',
        'b.status',
        'b.starts_at',
        'b.ends_at',
        'b.time_zone',
        'b.visitor_name',
        'b.calendar_event_id',
        'b.hold_event_ids',
        'b.meeting_url',
        'e.title as event_type_title',
      ])
      .where('b.org_id', '=', ctx.orgId)
      .where('b.status', 'in', ['confirmed', 'awaiting_deposit'])
      .where('b.starts_at', '<', input.to)
      .where('b.ends_at', '>', input.from)
      // Managers (owner/admin) see org bookings; regular members see only event types they lead or slots held on their own calendar.
      .$if(!isManager, (q) =>
        q.where((eb) =>
          eb.or([
            eb('e.host_user_id', '=', input.userId),
            eb('ev.user_id', '=', input.userId),
            sql<boolean>`EXISTS (
              SELECT 1 FROM ludy_kernel.calendar_event h
              WHERE h.org_id = b.org_id
                AND h.id = ANY(b.hold_event_ids)
                AND h.user_id = ${input.userId}::uuid
            )`,
          ]),
        ),
      )
      .orderBy('b.starts_at', 'asc')
      .orderBy('b.id', 'asc')
      .limit(input.limit)
      .execute();

    const truncated = rows.length >= input.limit;
    const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
    const supersededEventIds: string[] = [];
    const items: CalendarGridItem[] = [];

    for (const row of trimmed) {
      if (row.calendar_event_id) supersededEventIds.push(row.calendar_event_id);
      for (const holdId of row.hold_event_ids ?? []) {
        if (holdId) supersededEventIds.push(holdId);
      }
      const label = row.visitor_name
        ? `${row.event_type_title}: ${row.visitor_name}`
        : row.event_type_title;
      items.push({
        id: `bk:${row.id}`,
        layer: 'crm_bookings',
        source: 'crm_booking',
        title: trimTitle(label, 'Lịch hẹn khách hàng'),
        startsAt: new Date(row.starts_at).toISOString(),
        endsAt: new Date(row.ends_at).toISOString(),
        allDay: false,
        timeZone: safeZone(row.time_zone, input.timeZone),
        status: row.status === 'awaiting_deposit' ? 'pending' : 'confirmed',
        joinUrl: safeJoinUrl(row.meeting_url),
        href: '/bookings',
        meta: { eventType: row.event_type_title.slice(0, 120) },
      });
    }

    return { items, truncated, supersededEventIds };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 4. HR provider (layer: 'hr_events') - manager recruiting interviews inside unified_range;
//    audited sensitive team OOO leave calendar is merged via top-level readUnifiedCalendarRange().
// ---------------------------------------------------------------------------------------------------------------------

export const hrEventsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'hr_events',
  module: 'hr',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    if (ctx.role === 'viewer') {
      return { items: [], available: false };
    }
    const items: CalendarGridItem[] = [];
    const supersededEventIds: string[] = [];
    let truncated = false;

    // Scheduled recruiting interviews (owner/admin only; opening role title only, NEVER candidate PII).
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    if (isManager) {
      // Match modules/hr/src/recruiting.ts active-interview semantics: require the linked calendar_event to remain active.
      const interviewRows = await ctx.trx
        .selectFrom('ludy_hr.candidate as c')
        .innerJoin('ludy_kernel.calendar_event as e', (j) =>
          j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.interview_event_id').on('e.status', '=', 'active'),
        )
        .leftJoin('ludy_hr.job_opening as o', (j) => j.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'))
        .select([
          'c.id',
          'c.interview_event_id',
          'c.interview_starts_at',
          'c.interview_ends_at',
          'o.title as opening_title',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.erased_at', 'is', null)
        .where('c.interview_starts_at', 'is not', null)
        .where('c.interview_ends_at', 'is not', null)
        .where('c.interview_starts_at', '<', input.to)
        .where('c.interview_ends_at', '>', input.from)
        .$if(input.legalEntityId !== undefined, (q) => q.where('c.legal_entity_id', '=', input.legalEntityId as string))
        .orderBy('c.interview_starts_at', 'asc')
        .orderBy('c.id', 'asc')
        .limit(input.limit)
        .execute();

      if (interviewRows.length >= input.limit) truncated = true;
      for (const row of interviewRows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER)) {
        if (row.interview_event_id) supersededEventIds.push(row.interview_event_id);
        const startMs = new Date(row.interview_starts_at as Date).getTime();
        const endMs = new Date(row.interview_ends_at as Date).getTime();
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
        const label = row.opening_title ? `Phỏng vấn: ${row.opening_title}` : 'Phỏng vấn tuyển dụng';
        items.push({
          id: `iv:${row.id}`,
          layer: 'hr_events',
          source: 'hr_interview',
          title: trimTitle(label, 'Phỏng vấn tuyển dụng'),
          startsAt: new Date(startMs).toISOString(),
          endsAt: new Date(endMs).toISOString(),
          allDay: false,
          timeZone: input.timeZone,
          status: 'scheduled',
          joinUrl: null,
          href: '/hr/recruiting',
        });
      }
    }

    return { items, truncated, supersededEventIds };
  },
};

export const hrHolidayOverridesProvider: CalendarHolidayOverridesProvider = {
  module: 'hr',
  async readOverrides(ctx: QueryContext, input: CalendarLayerReadInput): Promise<OrgHolidayOverrideEntry[]> {
    let legalEntityId = input.legalEntityId;
    if (!legalEntityId) {
      const selfEmp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select('legal_entity_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .where('erased_at', 'is', null)
        .executeTakeFirst();
      if (selfEmp?.legal_entity_id) {
        legalEntityId = selfEmp.legal_entity_id;
      } else {
        const defaultLe = await ctx.trx
          .selectFrom('ludy_kernel.legal_entity')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .orderBy('is_default', 'desc')
          .orderBy('id', 'asc')
          .limit(1)
          .executeTakeFirst();
        legalEntityId = defaultLe?.id;
      }
    }
    if (!legalEntityId) return [];

    const startYear = Number(input.fromDate.slice(0, 4));
    const endYear = Number(input.toDate.slice(0, 4));
    const rows = await ctx.trx
      .selectFrom('ludy_hr.org_holiday_override')
      .select(['id', 'override_date', 'kind', 'label', 'note'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('override_date', '>=', `${startYear}-01-01`)
      .where('override_date', '<=', `${endYear}-12-31`)
      .orderBy('override_date', 'asc')
      .limit(200)
      .execute();
    return rows.flatMap((r) =>
      r.kind === 'holiday' || r.kind === 'compensatory_workday'
        ? [
            {
              id: r.id,
              overrideDate: isoDate(r.override_date),
              kind: r.kind as HrHolidayOverrideKind,
              label: r.label,
              note: r.note,
            },
          ]
        : [],
    );
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 5. Finance Tax Deadlines provider (layer: 'finance_tax') - VN-only, scoped to single legalEntityId under le_scope RLS
// ---------------------------------------------------------------------------------------------------------------------

const TAX_OBLIGATION_TITLES: Record<TaxCalendarObligation, string> = {
  vat_return: 'Tờ khai thuế GTGT',
  pit_withholding: 'Thuế TNCN khấu trừ',
  cit_provisional: 'Tạm nộp thuế TNDN',
  cit_finalization: 'Quyết toán thuế TNDN năm',
  pit_finalization: 'Quyết toán thuế TNCN năm',
  financial_statements: 'Báo cáo tài chính năm',
  license_fee: 'Lệ phí môn bài',
  fct_withholding: 'Thuế nhà thầu nước ngoài (FCT)',
};

export const financeTaxCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'finance_tax',
  module: 'finance',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (isGlobalPack(tenant)) {
      return { items: [], available: false };
    }

    const startYear = Number(input.fromDate.slice(0, 4));
    const endYear = Number(input.toDate.slice(0, 4));
    const years = (startYear === endYear ? [startYear] : [startYear, endYear]).filter(
      (y) => Number.isInteger(y) && y >= TAX_CALENDAR_MIN_YEAR && y <= TAX_CALENDAR_MAX_YEAR,
    );
    if (years.length === 0) {
      return { items: [], truncated: false };
    }

    const items: CalendarGridItem[] = [];
    const seen = new Set<string>();
    let truncated = false;

    try {
      for (const year of years) {
        const hubLookup = await ctx.query<TaxCalendarHubOut>('finance.tax_calendar.hub', {
          horizon: 'year',
          year,
          ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        });
        if (hubLookup.status !== 'ok') {
          return { items: [], available: false };
        }
        const hub = hubLookup.value;
        if (hub.truncated) truncated = true;
        for (const item of hub.items) {
          if (item.dueDate < input.fromDate || item.dueDate > input.toDate) continue;
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          if (items.length >= CALENDAR_UNIFIED_MAX_PER_LAYER) {
            truncated = true;
            break;
          }
          const bounds = localAllDayBounds(input.timeZone, item.dueDate, addDaysYmd(item.dueDate, 1));
          const obligationLabel = TAX_OBLIGATION_TITLES[item.obligation];
          items.push({
            id: `tx:${item.id}`,
            layer: 'finance_tax',
            source: 'tax_deadline',
            title: trimTitle(`${obligationLabel} (${item.period})`, 'Hạn nộp thuế'),
            startsAt: bounds.startsAt,
            endsAt: bounds.endsAt,
            allDay: true,
            timeZone: input.timeZone,
            status: item.overdue ? 'overdue' : item.filingStatus === 'not_filed' ? 'scheduled' : 'confirmed',
            joinUrl: null,
            href: '/accounting/tax-calendar',
            meta: {
              period: item.period,
              readiness: item.readiness,
            },
          });
        }
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && OPTIONAL_LAYER_UNAVAILABLE_CODES.has(error.code)) {
        return { items: [], available: false };
      }
      throw error;
    }

    return { items, truncated };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 6. Social Scheduled Posts provider (layer: 'social_posts') - enforces channel_access scope + queue_slot_at
// ---------------------------------------------------------------------------------------------------------------------

export const socialPostsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'social_posts',
  module: 'social',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    // Enforce per-member social channel_access scope identically to modules/social/src/channel-access.ts.
    let allowedConnectionIds: string[] | null = null;
    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      const accessRows = await ctx.trx
        .selectFrom('ludy_kernel.channel_access')
        .select('channel_connection_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .execute();
      if (accessRows.length > 0) {
        allowedConnectionIds = accessRows.map((r) => r.channel_connection_id);
      }
    }

    const effectiveSlot = sql`CASE WHEN pv.status = 'published' THEN COALESCE(pv.published_at, pv.scheduled_at, pv.queue_slot_at) ELSE COALESCE(pv.scheduled_at, pv.queue_slot_at, pv.published_at) END`;
    const rows = await ctx.trx
      .selectFrom('ludy_social.post_variant as pv')
      .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'pv.org_id').onRef('p.id', '=', 'pv.post_id'))
      .select([
        'pv.id',
        'pv.provider',
        'pv.status',
        'pv.title',
        'pv.body',
        'pv.scheduled_at',
        'pv.queue_slot_at',
        'pv.published_at',
        'p.title as post_title',
        'p.body as post_body',
        'p.time_zone',
      ])
      .where('pv.org_id', '=', ctx.orgId)
      .where('pv.removed_at', 'is', null)
      .where('p.archived_at', 'is', null)
      .where('pv.status', 'in', ['scheduled', 'published'])
      .$if(allowedConnectionIds !== null, (q) => q.where('pv.channel_connection_id', 'in', allowedConnectionIds!))
      .where(sql<boolean>`${effectiveSlot} >= ${input.from}::timestamptz`)
      .where(sql<boolean>`${effectiveSlot} < ${input.to}::timestamptz`)
      .orderBy(effectiveSlot, 'asc')
      .orderBy('pv.id', 'asc')
      .limit(input.limit)
      .execute();

    const truncated = rows.length >= input.limit;
    const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
    const items: CalendarGridItem[] = trimmed.flatMap((row) => {
      const at =
        row.status === 'published'
          ? (row.published_at ?? row.scheduled_at ?? row.queue_slot_at)
          : (row.scheduled_at ?? row.queue_slot_at ?? row.published_at);
      if (!at) return [];
      const startMs = new Date(at).getTime();
      if (!Number.isFinite(startMs)) return [];
      const endMs = startMs + DEFAULT_SOCIAL_SLOT_MIN * MINUTE_MS;
      const rawTitle = row.title || row.post_title || row.body || row.post_body;
      return [
        {
          id: `sp:${row.id}`,
          layer: 'social_posts',
          source: 'social_post',
          title: trimTitle(rawTitle, `Bài đăng ${row.provider}`),
          startsAt: new Date(startMs).toISOString(),
          endsAt: new Date(endMs).toISOString(),
          allDay: false,
          timeZone: safeZone(row.time_zone, input.timeZone),
          status: row.status === 'published' ? 'published' : 'scheduled',
          joinUrl: null,
          href: '/social',
          meta: { platform: row.provider },
        },
      ];
    });

    return { items, truncated };
  },
};

const ALL_MODULE_PROVIDERS: readonly CalendarLayerProvider[] = [
  notesCalendarLayerProvider,
  meetingsCalendarLayerProvider,
  crmBookingsCalendarLayerProvider,
  hrEventsCalendarLayerProvider,
  financeTaxCalendarLayerProvider,
  socialPostsCalendarLayerProvider,
];

export function calendarLayerProviders(enabledModules: readonly ModuleId[]): CalendarLayerProvider[] {
  const enabled = new Set<ModuleId>(enabledModules);
  return ALL_MODULE_PROVIDERS.filter((p) => p.module === undefined || enabled.has(p.module));
}

export function calendarHolidayOverridesFor(enabledModules: readonly ModuleId[]): CalendarHolidayOverridesProvider | undefined {
  return enabledModules.includes('hr') ? hrHolidayOverridesProvider : undefined;
}

export const hrManagedCalendarEventsResolver: ManagedCalendarEventsResolver = {
  module: 'hr',
  async findManagedIds(ctx, eventIds): Promise<ReadonlySet<string>> {
    if (eventIds.length === 0) return new Set();
    const res = await sql<{ event_id: string }>`
      SELECT event_id
      FROM ludy_hr.managed_interview_event_ids(${[...eventIds]}::uuid[])
    `.execute(ctx.trx);
    const out = new Set<string>();
    for (const row of res.rows) {
      if (row.event_id) out.add(row.event_id);
    }
    return out;
  },
};

export function managedCalendarEventsFor(enabledModules: readonly ModuleId[]): ManagedCalendarEventsResolver[] {
  return enabledModules.includes('hr') ? [hrManagedCalendarEventsResolver] : [];
}

/**
 * Top-level Unified Calendar composition helper used by `rpc.ts` (`calendar.unifiedRange`) and DB tests.
 * Runs `kernel.calendar.unified_range` and, when `hr_events` is requested and available, invokes
 * `hr.team.leave_calendar.read` as a separate top-level audited sensitive `runtime.query()` so Runtime's
 * sensitive-read audit trail and `staff_peer` privacy enforcement stay 100% intact.
 */
export async function readUnifiedCalendarRange(
  runtime: Pick<Runtime, 'query'>,
  input: CalendarUnifiedRangeInput,
  ctx: { actor: Actor; orgId: string },
): Promise<CalendarUnifiedRangeResult> {
  const base = await runtime.query<CalendarUnifiedRangeResult>('kernel.calendar.unified_range', input, ctx);
  const requestedLayers = new Set(input.layers ?? DEFAULT_ON_CALENDAR_LAYERS);
  if (!requestedLayers.has('hr_events') || !base.layerMeta.hr_events.available) {
    return base;
  }

  const fromMs = new Date(base.from).getTime();
  const toMs = new Date(base.to).getTime();
  const startOn = zonedDate(base.timeZone, fromMs);
  const endOn = zonedDate(base.timeZone, Math.max(fromMs, toMs - 1));

  try {
    const leaveRes = await runtime.query<HrTeamLeaveCalendarReadResult>(
      'hr.team.leave_calendar.read',
      {
        startOn,
        endOn,
        ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      },
      ctx,
    );
    const isPeer = leaveRes.viewerCapability === 'staff_peer';
    const existingHrCount = base.layerMeta.hr_events.count;
    let hrCount = existingHrCount;
    let hrTruncated = base.layerMeta.hr_events.truncated;
    const leaveItems: CalendarGridItem[] = [];

    for (const entry of leaveRes.entries) {
      if (hrCount >= CALENDAR_UNIFIED_MAX_PER_LAYER) {
        hrTruncated = true;
        break;
      }
      const bounds = localAllDayBounds(base.timeZone, entry.startOn, addDaysYmd(entry.endOn, 1));
      const kindLabel = entry.source === 'trip' ? 'Công tác' : 'Nghỉ phép';
      leaveItems.push({
        id: `lv:${entry.id}`,
        layer: 'hr_events',
        source: 'hr_leave',
        title: trimTitle(`${entry.employeeName} (${kindLabel})`, kindLabel),
        startsAt: bounds.startsAt,
        endsAt: bounds.endsAt,
        allDay: true,
        timeZone: base.timeZone,
        status: entry.status === 'approved' ? 'confirmed' : 'pending',
        joinUrl: null,
        href: isPeer ? '/hr/my' : '/hr/attendance',
        meta: {
          ...(entry.departmentName ? { departmentName: entry.departmentName.slice(0, 120) } : {}),
          isSelf: entry.isSelf,
        },
      });
      hrCount += 1;
    }

    if (leaveItems.length === 0) {
      return base;
    }

    const mergedItems = [...base.items, ...leaveItems].sort(
      (a, b) => a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id),
    );
    let truncated = base.truncated || hrTruncated;
    if (mergedItems.length > CALENDAR_UNIFIED_MAX_ITEMS) {
      mergedItems.length = CALENDAR_UNIFIED_MAX_ITEMS;
      truncated = true;
    }

    return {
      ...base,
      items: mergedItems,
      truncated,
      layerMeta: {
        ...base.layerMeta,
        hr_events: {
          available: true,
          truncated: hrTruncated,
          count: hrCount,
        },
      },
    };
  } catch (error: unknown) {
    if (error instanceof DomainError && OPTIONAL_LAYER_UNAVAILABLE_CODES.has(error.code)) {
      if (base.layerMeta.hr_events.count === 0) {
        return {
          ...base,
          layerMeta: {
            ...base.layerMeta,
            hr_events: {
              available: false,
              truncated: false,
              count: 0,
            },
          },
        };
      }
      return base;
    }
    throw error;
  }
}
