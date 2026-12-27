// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (#13243): composition-root CalendarLayerProvider registry in apps/kernel.
// Keeps packages/kernel 100% free of imports from modules/*; disabled modules (LUDY_MODULES or tenant.apps_off)
// are never registered or queried, avoiding missing-table errors and unnecessary DB scans.
import { sql } from 'kysely';
import {
  CALENDAR_UNIFIED_MAX_PER_LAYER,
  DEFAULT_TIME_ZONE,
  isGlobalPack,
  isTimeZone,
  safeJoinUrl,
  zonedDate,
  zonedInstant,
  type CalendarGridItem,
  type HrTeamLeaveCalendarReadResult,
  type ModuleId,
  type OrgHolidayOverrideEntry,
  type TaxCalendarHubOut,
} from '@ludy/kernel-contract';
import type {
  CalendarHolidayOverridesProvider,
  CalendarLayerProvider,
  CalendarLayerReadInput,
  CalendarLayerReadResult,
} from '@ludy/kernel';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';

const MINUTE_MS = 60_000;
const DEFAULT_TODO_DURATION_MIN = 30;
const DEFAULT_SOCIAL_SLOT_MIN = 30;
const DEFAULT_MEETING_DURATION_SEC = 1800;

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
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
      .where('status', '<>', 'done')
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

    const [activeReadConnections, agendaRows, meetingRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.calendar_connection')
        .select(['id', 'provider'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .where('status', '=', 'active')
        .where('read_events', '=', true)
        .execute(),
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
        .where('a.starts_at', '<', input.to)
        .where('a.ends_at', '>', input.from)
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

    let truncated = agendaRows.length >= input.limit || meetingRows.length >= input.limit;
    const agendaCoveredConnectionIds = activeReadConnections.map((c) => c.id);
    const coveredAgendaKeys: string[] = [];

    // Record every synced (connection_id:external_id) as covered (including declined rows so declined events never fall back to busy).
    for (const row of agendaRows) {
      coveredAgendaKeys.push(`${row.connection_id}:${row.external_id}`);
    }

    // Deduplicate twin invites across connections (external_id + starts_at), keeping the linked row if present.
    const dedupedAgenda: typeof agendaRows = [];
    const seenAgendaIdx = new Map<string, number>();
    for (const row of agendaRows) {
      if (row.rsvp_status === 'declined') continue;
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

    for (const row of dedupedAgenda) {
      if (row.meeting_id) linkedMeetingIds.add(row.meeting_id);
      let startsAt: string;
      let endsAt: string;
      if (row.all_day) {
        const startYmd = new Date(row.starts_at).toISOString().slice(0, 10);
        const endYmd = new Date(row.ends_at).toISOString().slice(0, 10);
        const bounds = localAllDayBounds(input.timeZone, startYmd, endYmd);
        startsAt = bounds.startsAt;
        endsAt = bounds.endsAt;
      } else {
        startsAt = new Date(row.starts_at).toISOString();
        endsAt = new Date(row.ends_at).toISOString();
      }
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

    if (items.length > CALENDAR_UNIFIED_MAX_PER_LAYER) {
      truncated = true;
      items.length = CALENDAR_UNIFIED_MAX_PER_LAYER;
    }

    return {
      items,
      truncated,
      coveredAgendaKeys,
      agendaCoveredConnectionIds,
    };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 3. CRM Bookings provider (layer: 'crm_bookings')
// ---------------------------------------------------------------------------------------------------------------------

export const crmBookingsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'crm_bookings',
  module: 'crm',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
    if (ctx.role === 'viewer') {
      return { items: [], available: false };
    }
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
      .where((eb) =>
        eb.or([
          eb('ev.user_id', '=', input.userId),
          eb('e.host_user_id', '=', input.userId),
          sql<boolean>`${input.userId}::uuid = ANY(e.co_host_user_ids)`,
          sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_kernel.calendar_event h
            WHERE h.org_id = b.org_id
              AND h.id = ANY(b.hold_event_ids)
              AND h.user_id = ${input.userId}::uuid
          )`,
        ]),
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
// 4. HR provider (layer: 'hr_events') - reuses hr.team.leave_calendar.read verbatim + manager recruiting interviews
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

    // 4a. Team OOO leave calendar via hr.team.leave_calendar.read verbatim (enforces staff_peer privacy & le_scope).
    let leaveAvailable = true;
    try {
      const leaveLookup = await ctx.query<HrTeamLeaveCalendarReadResult>('hr.team.leave_calendar.read', {
        startOn: input.fromDate,
        endOn: input.toDate,
        ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      });
      if (leaveLookup.status !== 'ok') {
        leaveAvailable = false;
      } else {
        const leaveRes = leaveLookup.value;
        const isPeer = leaveRes.viewerCapability === 'staff_peer';
        for (const entry of leaveRes.entries) {
          if (items.length >= CALENDAR_UNIFIED_MAX_PER_LAYER) {
            truncated = true;
            break;
          }
          const bounds = localAllDayBounds(input.timeZone, entry.startOn, addDaysYmd(entry.endOn, 1));
          items.push({
            id: `lv:${entry.id}`,
            layer: 'hr_events',
            source: 'hr_leave',
            title: trimTitle(`${entry.employeeName} (Nghỉ phép)`, 'Nghỉ phép'),
            startsAt: bounds.startsAt,
            endsAt: bounds.endsAt,
            allDay: true,
            timeZone: input.timeZone,
            status: entry.status === 'approved' ? 'confirmed' : 'pending',
            joinUrl: null,
            href: isPeer ? '/hr/my' : '/hr/attendance',
            meta: {
              ...(entry.departmentName ? { departmentName: entry.departmentName.slice(0, 120) } : {}),
              isSelf: entry.isSelf,
            },
          });
        }
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'MODULE_NOT_INSTALLED')) {
        leaveAvailable = false;
      } else {
        throw error;
      }
    }

    // 4b. Scheduled recruiting interviews (owner/admin only; opening role title only, NEVER candidate PII).
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    if (isManager && items.length < CALENDAR_UNIFIED_MAX_PER_LAYER) {
      const remaining = CALENDAR_UNIFIED_MAX_PER_LAYER - items.length + 1;
      const interviewRows = await ctx.trx
        .selectFrom('ludy_hr.candidate as c')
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
        .limit(remaining)
        .execute();

      if (interviewRows.length >= remaining) truncated = true;
      for (const row of interviewRows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER - items.length)) {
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

    if (!leaveAvailable && !isManager) {
      return { items: [], available: false };
    }
    return { items, truncated, supersededEventIds };
  },
};

export const hrHolidayOverridesProvider: CalendarHolidayOverridesProvider = {
  module: 'hr',
  async readOverrides(ctx: QueryContext, input: CalendarLayerReadInput): Promise<OrgHolidayOverrideEntry[]> {
    const startYear = Number(input.fromDate.slice(0, 4));
    const endYear = Number(input.toDate.slice(0, 4));
    const rows = await ctx.trx
      .selectFrom('ludy_hr.org_holiday_override')
      .select(['override_date', 'kind', 'label'])
      .where('org_id', '=', ctx.orgId)
      .$if(input.legalEntityId !== undefined, (q) => q.where('legal_entity_id', '=', input.legalEntityId as string))
      .where('override_date', '>=', `${startYear}-01-01`)
      .where('override_date', '<=', `${endYear}-12-31`)
      .orderBy('override_date', 'asc')
      .limit(200)
      .execute();
    return rows.flatMap((r) =>
      r.kind === 'company_holiday' || r.kind === 'compensatory_workday'
        ? [{ date: r.override_date, kind: r.kind, label: r.label }]
        : [],
    );
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 5. Finance Tax Deadlines provider (layer: 'finance_tax') - VN-only, scoped to single legalEntityId under le_scope RLS
// ---------------------------------------------------------------------------------------------------------------------

const TAX_OBLIGATION_TITLES: Record<string, string> = {
  vat_return: 'Tờ khai thuế GTGT',
  pit_monthly: 'Thuế TNCN tháng',
  pit_quarterly: 'Thuế TNCN quý',
  cit_provisional: 'Tạm nộp thuế TNDN',
  cit_annual: 'Quyết toán thuế TNDN năm',
  pit_annual: 'Quyết toán thuế TNCN năm',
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
    const years = startYear === endYear ? [startYear] : [startYear, endYear];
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
          const obligationLabel = TAX_OBLIGATION_TITLES[item.obligation] ?? item.obligation;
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
      if (error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND' || error.code === 'MODULE_NOT_INSTALLED')) {
        return { items: [], available: false };
      }
      throw error;
    }

    return { items, truncated };
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// 6. Social Scheduled Posts provider (layer: 'social_posts')
// ---------------------------------------------------------------------------------------------------------------------

export const socialPostsCalendarLayerProvider: CalendarLayerProvider = {
  layer: 'social_posts',
  module: 'social',
  async readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult> {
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
        'pv.published_at',
        'p.title as post_title',
        'p.body as post_body',
        'p.time_zone',
      ])
      .where('pv.org_id', '=', ctx.orgId)
      .where('pv.removed_at', 'is', null)
      .where('p.archived_at', 'is', null)
      .where('pv.status', 'in', ['scheduled', 'published'])
      .where(sql<boolean>`COALESCE(pv.scheduled_at, pv.published_at) >= ${input.from}::timestamptz`)
      .where(sql<boolean>`COALESCE(pv.scheduled_at, pv.published_at) < ${input.to}::timestamptz`)
      .orderBy(sql`COALESCE(pv.scheduled_at, pv.published_at)`, 'asc')
      .orderBy('pv.id', 'asc')
      .limit(input.limit)
      .execute();

    const truncated = rows.length >= input.limit;
    const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
    const items: CalendarGridItem[] = trimmed.flatMap((row) => {
      const at = row.scheduled_at ?? row.published_at;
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
