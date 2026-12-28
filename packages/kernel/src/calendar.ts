// The calendar core (issue #1313, plan docs/plan/calendar.md): each member's weekly working hours
// (ludy_kernel.availability_rule) and the events on their calendar (ludy_kernel.calendar_event). A member reads and
// changes only their own calendar here; the crm booking command (#1318) writes bookings on a host's calendar as the
// system, and reads the host's hours and busy time through workingHoursOf() and busyOf().
//
// Holidays and the slot rules are pure functions in @ludy/kernel-contract (calendar.ts).
import {
  CALENDAR_EVENT_MAX_ATTENDEES,
  CALENDAR_EVENT_MAX_DAYS,
  CALENDAR_LAYER_IDS,
  CALENDAR_OPEN_SLOTS_DEFAULT_LIMIT,
  CALENDAR_OPEN_SLOTS_MAX_LIMIT,
  CALENDAR_RANGE_MAX_DAYS,
  CALENDAR_TEAMMATE_OVERLAY_MAX,
  CALENDAR_UNIFIED_MAX_DAYS,
  CALENDAR_UNIFIED_MAX_ITEMS,
  CALENDAR_UNIFIED_MAX_PER_LAYER,
  DEFAULT_ON_CALENDAR_LAYERS,
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  freeSlots,
  isTimeZone,
  isVietnamPack,
  listEffectiveHolidaysForYear,
  safeCalendarJoinUrl,
  sharedFreeSlots,
  zCalendarEventAdd,
  zCalendarEventCancel,
  zCalendarEventRsvp,
  zCalendarEventUpdate,
  zCalendarFindOpenSlotsInput,
  zCalendarFindOpenSlotsResult,
  zCalendarRange,
  zCalendarSlotsQuery,
  zCalendarUnifiedRangeInput,
  zCalendarUnifiedRangeResult,
  zId,
  zMeetingHubHttpsUrl,
  zWorkingHours,
  zonedDate,
  zonedInstant,
  type CalendarAttendeeRsvpStatus,
  type CalendarAttendeeView,
  type CalendarConflictPair,
  type CalendarEventRsvpResult,
  type CalendarEventView,
  type CalendarFindOpenSlotsResult,
  type CalendarGridItem,
  type CalendarHolidayItem,
  type CalendarLayerId,
  type CalendarLayerMeta,
  type CalendarOpenSlot,
  type CalendarTeammateAvailability,
  type CalendarTeammateBusyBlock,
  type CalendarTeammateOverlay,
  type CalendarUnifiedRangeResult,
  type Interval,
  type ModuleId,
  type MyCalendar,
  type OrgHolidayOverrideEntry,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { assertAutomationActor } from './automation-flow-actor.ts';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { calendarConnectionCommands, calendarConnectionQueries } from './calendar-connections.ts';
import { memberProfiles } from './profiles.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// A viewer reads their calendar but changes nothing, as everywhere else.
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;
// Events are at most this long (the table's calendar_event_length), so a range query looks this far back.
const EVENT_MAX_MS = CALENDAR_EVENT_MAX_DAYS * DAY_MS;
// The most events one calendar read returns.
const MAX_EVENTS = 1000;

export interface CoveredAgendaInterval {
  connectionId: string;
  startsAt: number;
  endsAt: number;
}

export interface CalendarLayerReadInput {
  from: Date;
  to: Date;
  fromDate: string;
  toDate: string;
  timeZone: string;
  userId: string;
  legalEntityId?: string;
  limit: number;
  now: Date;
}

export interface CalendarLayerReadResult {
  items: CalendarGridItem[];
  truncated?: boolean;
  /** Kernel calendar_event IDs superseded by richer records from this layer (bookings, todos, interviews). */
  supersededEventIds?: string[];
  /** Synced external agenda keys (`connectionId:externalId`) covered by calendar_agenda (including declined). */
  coveredAgendaKeys?: string[];
  /** Time intervals actually synced in calendar_agenda per connection (including declined & write-back echoes). */
  coveredAgendaIntervals?: CoveredAgendaInterval[];
  /** Non-declined, non-writeback synced agenda busy intervals in each calendar's native time zone (uncapped by display items). */
  agendaBusyIntervals?: ReadonlyArray<{ id: string; startsAt: number; endsAt: number }>;
  /** True when calendar_agenda hit input.limit so open-slot calculation fails closed beyond lastAgendaStartsAt. */
  agendaTruncated?: boolean;
  /** Latest startsAt among fetched agenda rows when agendaTruncated is true. */
  lastAgendaStartsAt?: number;
  /** Explicit availability override when a mounted module is gated by pack or role. */
  available?: boolean;
}

export interface CalendarLayerProvider {
  readonly layer: CalendarLayerId;
  /** Module required to be installed, entitled, and enabled (not in tenant.apps_off). Omit for kernel-native providers. */
  readonly module?: ModuleId;
  readRange(ctx: QueryContext, input: CalendarLayerReadInput): Promise<CalendarLayerReadResult>;
}

export interface CalendarHolidayOverridesProvider {
  readonly module: ModuleId;
  readOverrides(ctx: QueryContext, input: CalendarLayerReadInput): Promise<OrgHolidayOverrideEntry[]>;
}

export interface ManagedCalendarEventsResolver {
  readonly module: ModuleId;
  /** Returns the subset of kernel calendar_event IDs owned by this module (e.g. HR recruiting interviews). */
  findManagedIds(ctx: Reader, eventIds: readonly string[]): Promise<ReadonlySet<string>>;
}

export interface CalendarUnifiedOptions {
  providers?: readonly CalendarLayerProvider[] | undefined;
  holidayOverrides?: CalendarHolidayOverridesProvider | undefined;
  managedEvents?: readonly ManagedCalendarEventsResolver[] | undefined;
  now?: (() => Date) | undefined;
}

export interface CalendarCommandsOptions {
  managedEvents?: readonly ManagedCalendarEventsResolver[] | undefined;
}

type Reader = Pick<QueryContext, 'trx' | 'orgId'>;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

/** A member's working hours, and whether they saved their own (otherwise the default: weekdays 8:00 to 17:00). */
export async function workingHoursOf(ctx: Reader, userId: string): Promise<{ hours: WorkingHours; saved: boolean }> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.availability_rule')
    .select(['weekday', 'start_minute', 'end_minute', 'time_zone'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .orderBy('weekday')
    .orderBy('start_minute')
    .execute();
  const first = rows[0];
  if (!first) return { hours: DEFAULT_WORKING_HOURS, saved: false };
  return {
    hours: { timeZone: first.time_zone, windows: rows.map((r) => ({ weekday: r.weekday, start: r.start_minute, end: r.end_minute })) },
    saved: true,
  };
}

/**
 * A member's busy time that overlaps [from, to): every active event on their calendar (plus internal events they
 * accepted as an invited attendee), whatever its kind, except `exceptEventId` (a booking being moved does not stand in
 * its own way).
 */
export async function busyOf(ctx: Reader, userId: string, from: Date, to: Date, exceptEventId?: string): Promise<Interval[]> {
  const windowStart = new Date(from.getTime() - EVENT_MAX_MS);
  // Two index-driven queries instead of `user_id = X OR EXISTS(...)` so Postgres seeks
  // `calendar_event_user_idx (org_id, user_id, starts_at)` for owned events and
  // `calendar_event_attendee_user_idx (org_id, user_id, event_id)` for accepted invites.
  const ownRows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['starts_at', 'ends_at'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .$if(exceptEventId !== undefined, (q) => q.where('id', '<>', exceptEventId as string))
    .where('starts_at', '<', to)
    .where('starts_at', '>', windowStart)
    .where('ends_at', '>', from)
    .execute();
  const invitedRows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event_attendee as a')
    .innerJoin('ludy_kernel.calendar_event as e', (join) =>
      join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.event_id'),
    )
    .select(['e.starts_at', 'e.ends_at'])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.user_id', '=', userId)
    .where('a.rsvp_status', '=', 'accepted')
    .where('e.status', '=', 'active')
    .where('e.kind', 'in', ['manual', 'time_off'])
    .$if(exceptEventId !== undefined, (q) => q.where('e.id', '<>', exceptEventId as string))
    .where('e.starts_at', '<', to)
    .where('e.starts_at', '>', windowStart)
    .where('e.ends_at', '>', from)
    .execute();
  return [...ownRows, ...invitedRows].map((r) => ({
    start: new Date(r.starts_at).getTime(),
    end: new Date(r.ends_at).getTime(),
  }));
}

async function resolveValidatedAttendeeIds(
  ctx: Reader,
  ownerUserId: string,
  rawIds: readonly string[] | undefined,
): Promise<string[]> {
  if (!rawIds || rawIds.length === 0) return [];
  const unique = [...new Set(rawIds)].filter((id) => id !== ownerUserId);
  if (unique.length === 0) return [];
  if (unique.length > CALENDAR_EVENT_MAX_ATTENDEES) {
    throw new DomainError('VALIDATION', 422, `Mỗi sự kiện chỉ mời tối đa ${CALENDAR_EVENT_MAX_ATTENDEES} thành viên`);
  }
  const members = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', 'in', unique)
    .where('role', 'in', ['owner', 'admin', 'member'])
    .execute();
  const memberSet = new Set(members.map((m) => m.user_id));
  if (unique.some((id) => !memberSet.has(id))) {
    throw new DomainError('CALENDAR_ATTENDEE_NOT_MEMBER', 422, 'Người tham gia phải là thành viên đang hoạt động trong tổ chức');
  }
  return unique;
}

async function attendeesByEventId(
  ctx: Reader,
  eventIds: readonly string[],
): Promise<Map<string, CalendarAttendeeView[]>> {
  const result = new Map<string, CalendarAttendeeView[]>();
  if (eventIds.length === 0) return result;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event_attendee')
    .select(['event_id', 'user_id', 'rsvp_status'])
    .where('org_id', '=', ctx.orgId)
    .where('event_id', 'in', [...eventIds])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  if (rows.length === 0) return result;
  const profiles = await memberProfiles(
    ctx.trx,
    rows.map((r) => r.user_id),
  );
  for (const row of rows) {
    const profile = profiles.get(row.user_id);
    const displayName = (profile?.displayName?.trim() || profile?.email || 'Thành viên').slice(0, 200);
    const list = result.get(row.event_id) ?? [];
    list.push({
      userId: row.user_id,
      displayName,
      rsvpStatus: row.rsvp_status as CalendarAttendeeRsvpStatus,
    });
    result.set(row.event_id, list);
  }
  return result;
}

async function eventsOf(ctx: Reader, userId: string, from: Date, to: Date): Promise<CalendarEventView[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind', 'all_day', 'join_url', 'sync_external'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .where('starts_at', '<', to)
    .where('starts_at', '>', new Date(from.getTime() - EVENT_MAX_MS))
    .where('ends_at', '>', from)
    .orderBy('starts_at')
    .orderBy('id')
    .limit(MAX_EVENTS)
    .execute();
  return rows.map((r) => view(r));
}

function view(
  r: {
    id: string;
    starts_at: Date | string;
    ends_at: Date | string;
    time_zone: string;
    title: string | null;
    kind: CalendarEventView['kind'];
    all_day?: boolean;
    join_url?: string | null;
    sync_external?: boolean;
  },
  attendees?: CalendarAttendeeView[],
): CalendarEventView {
  return {
    id: r.id,
    startsAt: new Date(r.starts_at).toISOString(),
    endsAt: new Date(r.ends_at).toISOString(),
    timeZone: r.time_zone,
    title: r.title,
    kind: r.kind,
    allDay: r.all_day ?? false,
    joinUrl: r.join_url ?? null,
    syncExternal: r.sync_external ?? false,
    ...(attendees !== undefined ? { attendees } : {}),
  };
}

export const calendarGet = defineQuery({
  name: 'kernel.calendar.get',
  input: zCalendarRange,
  access: ALL,
  handler: async (ctx, input): Promise<MyCalendar> => {
    const userId = userOf(ctx.actor);
    const { hours, saved } = await workingHoursOf(ctx, userId);
    return { hours, saved, events: await eventsOf(ctx, userId, new Date(input.from), new Date(input.to)) };
  },
});

export const calendarSlots = defineQuery({
  name: 'kernel.calendar.slots',
  input: zCalendarSlotsQuery,
  access: ALL,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const from = new Date(input.from);
    const to = new Date(input.to);
    const { hours } = await workingHoursOf(ctx, userId);
    const busy = await busyOf(ctx, userId, from, to);
    const slots = freeSlots({
      hours,
      busy,
      skipVietnamHolidays: true,
      rules: { durationMin: input.durationMin, bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, horizonDays: CALENDAR_RANGE_MAX_DAYS, dailyLimit: null },
      from: from.getTime(),
      to: to.getTime(),
      now: Date.now(),
    });
    return slots.map((s) => ({ start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
  },
});

export const calendarHoursSave = defineCommand({
  name: 'kernel.calendar.hours.save',
  input: zWorkingHours,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (input.windows.length === 0) throw new DomainError('WORKING_HOURS_EMPTY', 422, 'Hãy chọn ít nhất một khung giờ làm việc');
    // The whole set at once, one save of a member at a time: without the lock, two first saves would both delete
    // nothing and both insert their windows.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.availability_rule:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);
    const before = await workingHoursOf(ctx, userId);
    await ctx.trx.deleteFrom('ludy_kernel.availability_rule').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).execute();
    const windows = [...input.windows].sort((a, b) => a.weekday - b.weekday || a.start - b.start);
    await ctx.trx
      .insertInto('ludy_kernel.availability_rule')
      .values(windows.map((w) => ({ org_id: ctx.orgId, user_id: userId, weekday: w.weekday, start_minute: w.start, end_minute: w.end, time_zone: input.timeZone, created_by: userId, created_at: ctx.now })))
      .execute();
    ctx.audit({ previous: before.saved ? before.hours : null, hours: { timeZone: input.timeZone, windows } });
    return { hours: { timeZone: input.timeZone, windows }, saved: true };
  },
});

// Internal non-writeback helper for sibling modules (for example meetings.next.confirm) that add a purely
// local manual block on the caller's own Ludy calendar without emitting external write-back events.
export async function insertInternalCalendarEvent(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor' | 'role' | 'now'>,
  input: {
    readonly startsAt: string;
    readonly endsAt: string;
    readonly timeZone: string;
    readonly title?: string | null | undefined;
    readonly kind: 'manual' | 'time_off';
  },
): Promise<{ id: string; startsAt: string; endsAt: string }> {
  if (!ctx.role || !EDITORS.includes(ctx.role)) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có quyền chỉnh sửa mới có thể thêm sự kiện lịch');
  }
  const parsed = zCalendarEventAdd.safeParse({
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    timeZone: input.timeZone,
    title: input.title,
    kind: input.kind,
  });
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, parsed.error.issues[0]?.message ?? 'Invalid calendar event input');
  }
  const userId = userOf(ctx.actor);
  const title = parsed.data.title?.trim() || null;
  const row = await ctx.trx
    .insertInto('ludy_kernel.calendar_event')
    .values({
      org_id: ctx.orgId,
      user_id: userId,
      starts_at: parsed.data.startsAt,
      ends_at: parsed.data.endsAt,
      time_zone: parsed.data.timeZone,
      title,
      kind: parsed.data.kind,
      all_day: false,
      join_url: null,
      sync_external: false,
      created_by: userId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id', 'starts_at', 'ends_at'])
    .executeTakeFirstOrThrow();
  return {
    id: row.id,
    startsAt: new Date(row.starts_at).toISOString(),
    endsAt: new Date(row.ends_at).toISOString(),
  };
}

export const calendarEventAdd = defineCommand({
  name: 'kernel.calendar.event.add',
  input: zCalendarEventAdd,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<CalendarEventView> => {
    const userId = userOf(ctx.actor);
    const title = input.title?.trim() || null;
    const allDay = input.allDay ?? false;
    const joinUrl = input.joinUrl ?? null;
    const syncExternal = input.kind === 'manual' ? (input.syncExternal ?? false) : false;
    const conference = syncExternal && input.conference === true && joinUrl === null;
    const attendeeIds = await resolveValidatedAttendeeIds(ctx, userId, input.attendeeUserIds);
    const row = await ctx.trx
      .insertInto('ludy_kernel.calendar_event')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        starts_at: input.startsAt,
        ends_at: input.endsAt,
        time_zone: input.timeZone,
        title,
        kind: input.kind,
        all_day: allDay,
        join_url: joinUrl,
        sync_external: syncExternal,
        conference,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind', 'all_day', 'join_url', 'sync_external'])
      .executeTakeFirstOrThrow();
    if (attendeeIds.length > 0) {
      await ctx.trx
        .insertInto('ludy_kernel.calendar_event_attendee')
        .values(
          attendeeIds.map((uid) => ({
            org_id: ctx.orgId,
            event_id: row.id,
            user_id: uid,
            rsvp_status: 'pending' as const,
            invited_by: userId,
            responded_at: null,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }
    if (syncExternal) {
      await ctx.emit('kernel.calendar.write_back_changed', { eventId: row.id, syncExternal: true });
    }
    const attendees = attendeeIds.length > 0 ? ((await attendeesByEventId(ctx, [row.id])).get(row.id) ?? []) : [];
    ctx.audit({
      eventId: row.id,
      kind: input.kind,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      allDay,
      syncExternal,
      attendeeCount: attendeeIds.length,
    });
    return view(row, attendees);
  },
});

function buildCalendarEventUpdate(options: CalendarCommandsOptions = {}) {
  const managedResolvers = options.managedEvents ?? [];
  return defineCommand({
    name: 'kernel.calendar.event.update',
    input: zCalendarEventUpdate,
    risk: 'R2',
    sideEffect: 'external',
    access: EDITORS,
    target: (input) => ({ type: 'kernel.calendar_event', id: input.eventId }),
    handler: async (ctx, input): Promise<CalendarEventView> => {
      const userId = userOf(ctx.actor);
      const event = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'kind', 'status', 'starts_at', 'ends_at', 'time_zone', 'title', 'all_day', 'join_url', 'sync_external'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.eventId)
        .where('user_id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (!event) throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện này trên lịch của bạn');
      if (event.kind === 'booking') throw new DomainError('CALENDAR_EVENT_IS_BOOKING', 409, 'Đây là lịch hẹn của khách; hãy chỉnh sửa từ mục Lịch hẹn');
      if (event.kind === 'todo') throw new DomainError('CALENDAR_EVENT_IS_TODO', 409, 'Đây là khung giờ việc cá nhân; hãy chỉnh sửa từ Việc của tôi');
      if (event.kind !== 'manual' && event.kind !== 'time_off') {
        throw new DomainError('CALENDAR_EVENT_IS_EXTERNAL', 409, 'Đây là giờ bận từ lịch bên ngoài; không thể chỉnh sửa tại đây');
      }
      if (event.status !== 'active') {
        throw new DomainError('CALENDAR_EVENT_CANCELLED', 409, 'Sự kiện này đã bị hủy');
      }
      if (event.kind === 'manual' && managedResolvers.length > 0) {
        for (const resolver of managedResolvers) {
          if (!ctx.installed(resolver.module)) continue;
          const managedIds = await resolver.findManagedIds(ctx, [event.id]);
          if (managedIds.has(event.id)) {
            throw new DomainError('CALENDAR_EVENT_IS_MANAGED', 409, 'Sự kiện này được quản lý từ ứng dụng khác; hãy chỉnh sửa tại ứng dụng đó');
          }
        }
      }

    const prevStartMs = new Date(event.starts_at).getTime();
    const prevEndMs = new Date(event.ends_at).getTime();
    const nextStartsAt = input.startsAt ?? new Date(prevStartMs).toISOString();
    const nextEndsAt = input.endsAt ?? new Date(prevEndMs).toISOString();
    const startMs = Date.parse(nextStartsAt);
    const endMs = Date.parse(nextEndsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new DomainError('VALIDATION', 422, 'Thời gian kết thúc phải sau thời gian bắt đầu');
    }
    if (endMs - startMs > CALENDAR_EVENT_MAX_DAYS * DAY_MS) {
      throw new DomainError('VALIDATION', 422, `Sự kiện chỉ kéo dài tối đa ${CALENDAR_EVENT_MAX_DAYS} ngày`);
    }

    const nextTimeZone = input.timeZone ?? event.time_zone;
    const nextTitle = input.title !== undefined ? input.title?.trim() || null : event.title;
    const nextAllDay = input.allDay ?? event.all_day;
    const nextJoinUrl = input.joinUrl !== undefined ? input.joinUrl : event.join_url;
    const nextSyncExternal = event.kind === 'manual' ? (input.syncExternal ?? event.sync_external) : false;
    const timeChanged =
      startMs !== prevStartMs || endMs !== prevEndMs || nextAllDay !== event.all_day;

    let attendeePlan: { toRemoveIds: string[]; toAddUserIds: string[] } | undefined;
    if (input.attendeeUserIds !== undefined) {
      const uniqueNext = [...new Set(input.attendeeUserIds)].filter((id) => id !== userId);
      if (uniqueNext.length > CALENDAR_EVENT_MAX_ATTENDEES) {
        throw new DomainError('VALIDATION', 422, `Mỗi sự kiện chỉ mời tối đa ${CALENDAR_EVENT_MAX_ATTENDEES} thành viên`);
      }
      const existingRows = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event_attendee')
        .select(['id', 'user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('event_id', '=', input.eventId)
        .forUpdate()
        .execute();
      const existingByUser = new Map(existingRows.map((r) => [r.user_id, r.id]));
      const nextSet = new Set(uniqueNext);
      const toRemoveIds = existingRows.filter((r) => !nextSet.has(r.user_id)).map((r) => r.id);
      const rawAdditions = uniqueNext.filter((uid) => !existingByUser.has(uid));
      // Only role-check newly added attendees so demoting an already-invited member to viewer never blocks editing the event.
      const toAddUserIds = await resolveValidatedAttendeeIds(ctx, userId, rawAdditions);
      attendeePlan = { toRemoveIds, toAddUserIds };
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.calendar_event')
      .set({
        starts_at: nextStartsAt,
        ends_at: nextEndsAt,
        time_zone: nextTimeZone,
        title: nextTitle,
        all_day: nextAllDay,
        join_url: nextJoinUrl,
        sync_external: nextSyncExternal,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .returning(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind', 'all_day', 'join_url', 'sync_external'])
      .executeTakeFirstOrThrow();

    if (attendeePlan !== undefined) {
      if (attendeePlan.toRemoveIds.length > 0) {
        await ctx.trx
          .deleteFrom('ludy_kernel.calendar_event_attendee')
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', attendeePlan.toRemoveIds)
          .execute();
      }
      if (attendeePlan.toAddUserIds.length > 0) {
        await ctx.trx
          .insertInto('ludy_kernel.calendar_event_attendee')
          .values(
            attendeePlan.toAddUserIds.map((uid) => ({
              org_id: ctx.orgId,
              event_id: input.eventId,
              user_id: uid,
              rsvp_status: 'pending' as const,
              invited_by: userId,
              responded_at: null,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      }
    }

    // Rescheduling changes the time commitment attendees accepted, so retained RSVPs reset to pending.
    if (timeChanged) {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event_attendee')
        .set({
          rsvp_status: 'pending',
          responded_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('event_id', '=', input.eventId)
        .where('rsvp_status', '<>', 'pending')
        .execute();
    }

    if (event.sync_external || nextSyncExternal) {
      await ctx.emit('kernel.calendar.write_back_changed', {
        eventId: input.eventId,
        syncExternal: nextSyncExternal,
      });
    }

    const attendees = (await attendeesByEventId(ctx, [updated.id])).get(updated.id) ?? [];
    ctx.audit({
      eventId: updated.id,
      kind: updated.kind,
      startsAt: nextStartsAt,
      endsAt: nextEndsAt,
      allDay: nextAllDay,
      syncExternal: nextSyncExternal,
      attendeesUpdated: attendeePlan !== undefined,
      attendeeCount: attendees.length,
    });
    return view(updated, attendees);
  },
  });
}

export const calendarEventCancel = defineCommand({
  name: 'kernel.calendar.event.cancel',
  input: zCalendarEventCancel,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['kind', 'status', 'sync_external'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!event) throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện này trên lịch của bạn');
    // A booking is cancelled through the booking (crm, #1319), which tells the visitor.
    if (event.kind === 'booking') throw new DomainError('CALENDAR_EVENT_IS_BOOKING', 409, 'Đây là lịch hẹn của khách; hãy hủy từ mục Lịch hẹn');
    // A personal to-do timeblock is managed from Notes / My Work (#6751).
    if (event.kind === 'todo') throw new DomainError('CALENDAR_EVENT_IS_TODO', 409, 'Đây là khung giờ việc cá nhân; hãy bỏ khung giờ từ Việc của tôi');
    // A block of a connected calendar is the provider's: it goes when the member disconnects that calendar.
    // Note: HR recruiting interview events intentionally remain cancellable here (hr.recruiting.candidate.get treats a
    // cancelled interview_event_id as unscheduled; see apps/kernel/test/hr-recruiting.db.test.ts), whereas
    // kernel.calendar.event.update refuses direct edits so interview_starts_at/ends_at cannot desync.
    if (event.kind !== 'manual' && event.kind !== 'time_off') throw new DomainError('CALENDAR_EVENT_IS_EXTERNAL', 409, 'Đây là giờ bận từ lịch bên ngoài; hãy ngắt kết nối lịch đó nếu không muốn dùng');
    if (event.status === 'active') {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event')
        .set({ status: 'cancelled', cancelled_by: userId, cancelled_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.eventId)
        .execute();
      if (event.sync_external) {
        await ctx.emit('kernel.calendar.write_back_changed', { eventId: input.eventId, cancelled: true });
      }
    }
    ctx.audit({ eventId: input.eventId, already: event.status === 'cancelled' });
    return { eventId: input.eventId, cancelled: true as const };
  },
});

export const calendarEventRsvp = defineCommand({
  name: 'kernel.calendar.event.rsvp',
  input: zCalendarEventRsvp,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.calendar_event', id: input.eventId }),
  handler: async (ctx, input): Promise<CalendarEventRsvpResult> => {
    const userId = userOf(ctx.actor);
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['id', 'kind', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .forUpdate()
      .executeTakeFirst();
    if (!event || event.status !== 'active' || (event.kind !== 'manual' && event.kind !== 'time_off')) {
      throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện này trên lịch của bạn');
    }
    const attendee = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_attendee')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('event_id', '=', input.eventId)
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!attendee) {
      throw new DomainError('CALENDAR_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện này trên lịch của bạn');
    }
    await ctx.trx
      .updateTable('ludy_kernel.calendar_event_attendee')
      .set({
        rsvp_status: input.rsvpStatus,
        responded_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', attendee.id)
      .where('user_id', '=', userId)
      .execute();
    ctx.audit({ eventId: input.eventId, rsvpStatus: input.rsvpStatus });
    return {
      eventId: input.eventId,
      rsvpStatus: input.rsvpStatus,
      respondedAt: ctx.now.toISOString(),
    };
  },
});

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function safeZone(value: string | null | undefined, fallback: string): string {
  return typeof value === 'string' && isTimeZone(value) ? value : fallback;
}

interface RawKernelCalendarEvent {
  id: string;
  user_id: string;
  starts_at: Date;
  ends_at: Date;
  time_zone: string;
  title: string | null;
  kind: CalendarEventView['kind'];
  source_id: string | null;
  external_id: string | null;
  all_day: boolean;
  join_url: string | null;
  sync_external: boolean;
}

async function readKernelCalendarEvents(
  ctx: QueryContext,
  input: CalendarLayerReadInput,
): Promise<{
  rows: RawKernelCalendarEvent[];
  attendeesByEvent: Map<string, CalendarAttendeeView[]>;
  truncated: boolean;
}> {
  const windowStart = new Date(input.from.getTime() - EVENT_MAX_MS);
  // Two index-driven queries instead of `user_id = X OR EXISTS(...)` so Postgres seeks
  // `calendar_event_user_idx (org_id, user_id, starts_at)` for owned events and
  // `calendar_event_attendee_user_idx (org_id, user_id, event_id)` for invited events.
  const ownRows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select([
      'id',
      'user_id',
      'starts_at',
      'ends_at',
      'time_zone',
      'title',
      'kind',
      'source_id',
      'external_id',
      'all_day',
      'join_url',
      'sync_external',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', input.userId)
    .where('status', '=', 'active')
    .where('starts_at', '<', input.to)
    .where('starts_at', '>', windowStart)
    .where('ends_at', '>', input.from)
    .orderBy('starts_at')
    .orderBy('id')
    .limit(input.limit)
    .execute();

  const invitedRows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event_attendee as a')
    .innerJoin('ludy_kernel.calendar_event as e', (join) =>
      join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.event_id'),
    )
    .select([
      'e.id',
      'e.user_id',
      'e.starts_at',
      'e.ends_at',
      'e.time_zone',
      'e.title',
      'e.kind',
      'e.source_id',
      'e.external_id',
      'e.all_day',
      'e.join_url',
      'e.sync_external',
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.user_id', '=', input.userId)
    .where('e.user_id', '<>', input.userId)
    .where('e.status', '=', 'active')
    .where('e.kind', 'in', ['manual', 'time_off'])
    .where('e.starts_at', '<', input.to)
    .where('e.starts_at', '>', windowStart)
    .where('e.ends_at', '>', input.from)
    .orderBy('e.starts_at')
    .orderBy('e.id')
    .limit(input.limit)
    .execute();

  const seen = new Set<string>();
  const combined: RawKernelCalendarEvent[] = [];
  for (const r of [...ownRows, ...invitedRows]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    combined.push({
      id: r.id,
      user_id: r.user_id,
      starts_at: new Date(r.starts_at),
      ends_at: new Date(r.ends_at),
      time_zone: r.time_zone,
      title: r.title,
      kind: r.kind,
      source_id: r.source_id,
      external_id: r.external_id,
      all_day: r.all_day,
      join_url: r.join_url,
      sync_external: r.sync_external,
    });
  }
  combined.sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime() || a.id.localeCompare(b.id));
  const truncated =
    ownRows.length >= input.limit || invitedRows.length >= input.limit || combined.length >= input.limit;
  const trimmed = truncated ? combined.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : combined;
  const internalIds = trimmed
    .filter((r) => r.kind === 'manual' || r.kind === 'time_off')
    .map((r) => r.id);
  const attendeesByEvent = await attendeesByEventId(ctx, internalIds);
  return {
    rows: trimmed,
    attendeesByEvent,
    truncated,
  };
}

async function readKernelMyTasks(
  ctx: QueryContext,
  input: CalendarLayerReadInput,
): Promise<CalendarLayerReadResult> {
  const isOwner = ctx.role === 'owner';
  const holdsSeat = sql<boolean>`EXISTS (
    SELECT 1 FROM ludy_kernel.position pos
    WHERE pos.org_id = t.org_id
      AND pos.id = t.assignee_position_id
      AND pos.holder_user_id = ${input.userId}::uuid
  )`;
  const mineCond = isOwner
    ? sql<boolean>`(t.assignee_position_id IS NULL OR ${holdsSeat})`
    : sql<boolean>`(${holdsSeat} OR (t.assignee_position_id IS NULL AND t.created_by_id = ${input.userId}::uuid))`;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.task as t')
    .select(['t.id', 't.title', 't.status', 't.due'])
    .where('t.org_id', '=', ctx.orgId)
    .where('t.status', 'not in', ['done', 'cancelled'])
    .where('t.due', 'is not', null)
    .where('t.due', '>=', input.from)
    .where('t.due', '<', input.to)
    .where(mineCond)
    .orderBy('t.due', 'asc')
    .orderBy('t.id', 'asc')
    .limit(input.limit)
    .execute();
  const truncated = rows.length >= input.limit;
  const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
  const items: CalendarGridItem[] = trimmed.map((r) => {
    const dueMs = new Date(r.due as Date).getTime();
    const ymd = zonedDate(input.timeZone, dueMs);
    const startMs = zonedInstant(input.timeZone, ymd, 0);
    const endMs = zonedInstant(input.timeZone, addDaysYmd(ymd, 1), 0);
    return {
      id: `tk:${r.id}`,
      layer: 'my_tasks',
      source: 'task',
      title: r.title.slice(0, 240),
      startsAt: new Date(startMs).toISOString(),
      endsAt: new Date(endMs).toISOString(),
      allDay: true,
      timeZone: input.timeZone,
      status: dueMs < input.now.getTime() ? 'overdue' : 'scheduled',
      joinUrl: null,
      href: `/tasks/${r.id}`,
      meta: { taskStatus: r.status },
    };
  });
  return { items, truncated };
}

function collectUnifiedHolidays(
  fromDate: string,
  toDate: string,
  overrides: readonly OrgHolidayOverrideEntry[],
  includeVietnamDefaults: boolean,
): CalendarHolidayItem[] {
  const startYear = Number(fromDate.slice(0, 4));
  const endYear = Number(toDate.slice(0, 4));
  const out: CalendarHolidayItem[] = [];
  for (let year = startYear; year <= endYear; year += 1) {
    for (const h of listEffectiveHolidaysForYear(year, overrides, { includeVietnamDefaults })) {
      if (h.date >= fromDate && h.date <= toDate) {
        const kind: CalendarHolidayItem['kind'] =
          h.source === 'statutory'
            ? 'public_holiday'
            : h.kind === 'compensatory_workday'
              ? 'compensatory_workday'
              : 'company_holiday';
        out.push({
          date: h.date,
          name: h.name.slice(0, 120),
          kind,
        });
      }
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

function mergeCoveredIntervals(
  raw: ReadonlyArray<{ startsAt: number; endsAt: number }>,
): Array<{ startsAt: number; endsAt: number }> {
  if (raw.length === 0) return [];
  const sorted = [...raw]
    .filter((iv) => Number.isFinite(iv.startsAt) && Number.isFinite(iv.endsAt) && iv.endsAt > iv.startsAt)
    .sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt);
  if (sorted.length === 0) return [];
  const merged: Array<{ startsAt: number; endsAt: number }> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startsAt <= last.endsAt) {
      last.endsAt = Math.max(last.endsAt, cur.endsAt);
    } else {
      merged.push({ startsAt: cur.startsAt, endsAt: cur.endsAt });
    }
  }
  return merged;
}

function subtractCoveredIntervals(
  startMs: number,
  endMs: number,
  covered: ReadonlyArray<{ startsAt: number; endsAt: number }>,
): Array<{ startsAt: number; endsAt: number }> {
  if (endMs <= startMs || covered.length === 0) return [{ startsAt: startMs, endsAt: endMs }];
  const remaining: Array<{ startsAt: number; endsAt: number }> = [];
  let cursor = startMs;
  for (const iv of covered) {
    if (iv.endsAt <= cursor) continue;
    if (iv.startsAt >= endMs) break;
    if (iv.startsAt > cursor) {
      remaining.push({ startsAt: cursor, endsAt: Math.min(iv.startsAt, endMs) });
    }
    cursor = Math.max(cursor, iv.endsAt);
    if (cursor >= endMs) break;
  }
  if (cursor < endMs) {
    remaining.push({ startsAt: cursor, endsAt: endMs });
  }
  return remaining;
}

function defaultEventTitle(kind: CalendarEventView['kind']): string {
  switch (kind) {
    case 'time_off':
      return 'Nghỉ / Bận cá nhân';
    case 'booking':
      return 'Lịch hẹn';
    case 'todo':
      return 'Khối thời gian việc cá nhân';
    case 'google':
    case 'microsoft':
    case 'caldav':
      return 'Bận';
    default:
      return 'Sự kiện cá nhân';
  }
}

function mapKernelEventToGridItem(
  row: RawKernelCalendarEvent,
  fallbackZone: string,
  viewerUserId: string,
  viewerCanEdit: boolean,
  attendees: CalendarAttendeeView[] | undefined,
  isManaged = false,
): CalendarGridItem {
  const isExternal = row.kind === 'google' || row.kind === 'microsoft' || row.kind === 'caldav';
  const isInternalEditableKind = row.kind === 'manual' || row.kind === 'time_off';
  const isOwner = row.user_id === viewerUserId;
  const myAttendee = isInternalEditableKind
    ? (attendees ?? []).find((a) => a.userId === viewerUserId)
    : undefined;
  const myRsvpStatus = myAttendee ? myAttendee.rsvpStatus : null;
  const rsvpStatus =
    myRsvpStatus === 'pending'
      ? ('needs_action' as const)
      : myRsvpStatus === 'tentative'
        ? ('tentative' as const)
        : myRsvpStatus === 'accepted'
          ? ('accepted' as const)
          : myRsvpStatus === 'declined'
            ? ('declined' as const)
            : undefined;
  const status =
    myRsvpStatus === 'pending'
      ? ('needs_action' as const)
      : myRsvpStatus === 'tentative'
        ? ('tentative' as const)
        : ('confirmed' as const);

  return {
    id: `ev:${row.id}`,
    layer: 'my_calendar',
    source: isExternal ? 'external_busy' : 'calendar_event',
    title: (row.title?.trim() || defaultEventTitle(row.kind)).slice(0, 240),
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    allDay: isExternal ? false : row.all_day,
    timeZone: safeZone(row.time_zone, fallbackZone),
    status,
    ...(rsvpStatus !== undefined ? { rsvpStatus } : {}),
    ...(isExternal ? { provider: row.kind as 'google' | 'microsoft' | 'caldav' } : {}),
    joinUrl: isInternalEditableKind ? safeCalendarJoinUrl(row.join_url) : null,
    href: null,
    ...(isInternalEditableKind
      ? {
          editable: isOwner && viewerCanEdit && !isManaged,
          syncExternal: isOwner ? row.sync_external : false,
          attendees: attendees ?? [],
          myRsvpStatus,
        }
      : {}),
    meta: {
      kind: row.kind,
      ...(row.title === null ? { untitled: true } : {}),
    },
  };
}

interface TeammateBusySqlRow {
  user_id: string;
  starts_at: Date | string;
  ends_at: Date | string;
  availability: string;
}

function mergeTeammateBusyBlocks(
  rawBlocks: readonly { startsAt: number; endsAt: number; availability: CalendarTeammateAvailability }[],
): CalendarTeammateBusyBlock[] {
  if (rawBlocks.length === 0) return [];
  const mergeByStatus = (target: CalendarTeammateAvailability): Array<{ startsAt: number; endsAt: number; availability: CalendarTeammateAvailability }> => {
    const filtered = rawBlocks
      .filter((b) => b.availability === target && b.endsAt > b.startsAt)
      .sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt);
    const out: Array<{ startsAt: number; endsAt: number; availability: CalendarTeammateAvailability }> = [];
    for (const block of filtered) {
      const prev = out[out.length - 1];
      if (!prev || block.startsAt > prev.endsAt) {
        out.push({ startsAt: block.startsAt, endsAt: block.endsAt, availability: target });
      } else if (block.endsAt > prev.endsAt) {
        prev.endsAt = block.endsAt;
      }
    }
    return out;
  };
  const ooo = mergeByStatus('out_of_office');
  const busy = mergeByStatus('busy');
  // Trim plain busy intervals wherever an out_of_office block already covers that exact time.
  const trimmedBusy: Array<{ startsAt: number; endsAt: number; availability: CalendarTeammateAvailability }> = [];
  for (const b of busy) {
    const remaining = subtractCoveredIntervals(b.startsAt, b.endsAt, ooo);
    for (const slice of remaining) {
      trimmedBusy.push({ startsAt: slice.startsAt, endsAt: slice.endsAt, availability: 'busy' });
    }
  }
  const combined = [...ooo, ...trimmedBusy]
    .sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt || a.availability.localeCompare(b.availability))
    .slice(0, 500);
  return combined.map((b) => ({
    startsAt: new Date(b.startsAt).toISOString(),
    endsAt: new Date(b.endsAt).toISOString(),
    availability: b.availability,
  }));
}

async function queryTeammateBusyRaw(
  ctx: QueryContext,
  userIds: readonly string[],
  from: Date,
  to: Date,
  opts?: { readonly excludeEventId?: string | undefined; readonly appsOff?: ReadonlySet<string> | undefined },
): Promise<TeammateBusySqlRow[]> {
  if (userIds.length === 0) return [];
  const excludedApps: string[] = [];
  for (const mod of ['meetings', 'hr'] as const) {
    const enabled =
      typeof ctx.appEnabled === 'function'
        ? await ctx.appEnabled(mod)
        : ctx.installed(mod) && !(opts?.appsOff?.has(mod) ?? false);
    if (!enabled) excludedApps.push(mod);
  }
  const excludeAppsVal = excludedApps.join(',');
  const excludeEventVal = opts?.excludeEventId ?? '';
  try {
    await sql`
      SELECT
        pg_catalog.set_config('ludy.calendar_busy_exclude_apps', ${excludeAppsVal}, true),
        pg_catalog.set_config('ludy.calendar_busy_exclude_event_id', ${excludeEventVal}, true)
    `.execute(ctx.trx);
    const res = await sql<TeammateBusySqlRow>`
      SELECT user_id, starts_at, ends_at, availability
      FROM ludy_kernel.calendar_teammate_busy(${[...userIds]}::uuid[], ${from}::timestamptz, ${to}::timestamptz)
    `.execute(ctx.trx);
    await sql`
      SELECT
        pg_catalog.set_config('ludy.calendar_busy_exclude_apps', '', true),
        pg_catalog.set_config('ludy.calendar_busy_exclude_event_id', '', true)
    `.execute(ctx.trx);
    return res.rows;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('CALENDAR_TEAMMATE_NOT_MEMBER')) {
      throw new DomainError('CALENDAR_TEAMMATE_NOT_MEMBER', 422, 'Đồng nghiệp được chọn không còn hoạt động trong tổ chức');
    }
    if (msg.includes('CALENDAR_TEAMMATE_BUSY_TOO_MANY_USERS')) {
      throw new DomainError('VALIDATION', 422, `Chỉ chọn tối đa ${CALENDAR_TEAMMATE_OVERLAY_MAX} đồng nghiệp cùng lúc`);
    }
    if (msg.includes('CALENDAR_TEAMMATE_BUSY_RANGE_INVALID')) {
      throw new DomainError('VALIDATION', 422, `Khoảng thời gian xem lịch đồng nghiệp tối đa ${CALENDAR_UNIFIED_MAX_DAYS} ngày`);
    }
    throw error;
  }
}

async function readTeammateBusyOverlays(
  ctx: QueryContext,
  callerUserId: string,
  rawTeammateIds: readonly string[] | undefined,
  from: Date,
  to: Date,
  appsOff?: ReadonlySet<string>,
): Promise<CalendarTeammateOverlay[] | undefined> {
  if (!rawTeammateIds || rawTeammateIds.length === 0) return undefined;
  const unique = [...new Set(rawTeammateIds)].filter((id) => id !== callerUserId);
  if (unique.length === 0) return undefined;
  if (unique.length > CALENDAR_TEAMMATE_OVERLAY_MAX) {
    throw new DomainError('VALIDATION', 422, `Chỉ chọn tối đa ${CALENDAR_TEAMMATE_OVERLAY_MAX} đồng nghiệp cùng lúc`);
  }
  // Execute calendar_teammate_busy before memberProfiles so a SQL validation error (e.g. CALENDAR_TEAMMATE_NOT_MEMBER)
  // never races with a concurrent query on the same transaction and produces 25P02.
  const rows = await queryTeammateBusyRaw(ctx, unique, from, to, { appsOff });
  const profiles = await memberProfiles(ctx.trx, unique);
  const byUser = new Map<string, Array<{ startsAt: number; endsAt: number; availability: CalendarTeammateAvailability }>>();
  for (const id of unique) byUser.set(id, []);
  for (const row of rows) {
    const list = byUser.get(row.user_id);
    if (!list) continue;
    const startMs = new Date(row.starts_at).getTime();
    const endMs = new Date(row.ends_at).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const availability: CalendarTeammateAvailability =
      row.availability === 'out_of_office' ? 'out_of_office' : 'busy';
    list.push({ startsAt: startMs, endsAt: endMs, availability });
  }
  return unique.map((id) => {
    const profile = profiles.get(id);
    const displayName = (profile?.displayName?.trim() || profile?.email || 'Thành viên').slice(0, 200);
    return {
      userId: id,
      displayName,
      busy: mergeTeammateBusyBlocks(byUser.get(id) ?? []),
    };
  });
}

async function readWorkingHoursMap(ctx: Reader, userIds: readonly string[]): Promise<Map<string, WorkingHours>> {
  const unique = [...new Set(userIds)];
  const result = new Map<string, WorkingHours>();
  if (unique.length === 0) return result;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.availability_rule')
    .select(['user_id', 'weekday', 'start_minute', 'end_minute', 'time_zone'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', 'in', unique)
    .orderBy('user_id', 'asc')
    .orderBy('weekday', 'asc')
    .orderBy('start_minute', 'asc')
    .execute();
  const grouped = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = grouped.get(r.user_id);
    if (list) list.push(r);
    else grouped.set(r.user_id, [r]);
  }
  for (const id of unique) {
    const memberRows = grouped.get(id);
    const first = memberRows?.[0];
    if (!first || !memberRows || memberRows.length === 0) {
      result.set(id, DEFAULT_WORKING_HOURS);
    } else {
      result.set(id, {
        timeZone: first.time_zone,
        windows: memberRows.map((r) => ({ weekday: r.weekday, start: r.start_minute, end: r.end_minute })),
      });
    }
  }
  return result;
}

function localHourMinuteOf(atMs: number, timeZone: string): { localDate: string; minuteOfDay: number } {
  const localDate = zonedDate(timeZone, atMs);
  const midnightMs = zonedInstant(timeZone, localDate, 0);
  const minuteOfDay = Math.max(0, Math.min(1439, Math.floor((atMs - midnightMs) / 60_000)));
  return { localDate, minuteOfDay };
}

function scoreOpenSlot(
  slot: Interval,
  rangeFromMs: number,
  timeZone: string,
): CalendarOpenSlot {
  const { localDate, minuteOfDay } = localHourMinuteOf(slot.start, timeZone);
  let score = 80;
  let timeOfDay: 'morning' | 'afternoon' | 'other' = 'other';
  if (minuteOfDay >= 9 * 60 && minuteOfDay < 11 * 60 + 30) {
    score += 15;
    timeOfDay = 'morning';
  } else if (minuteOfDay >= 14 * 60 && minuteOfDay < 16 * 60 + 30) {
    score += 15;
    timeOfDay = 'afternoon';
  } else if (minuteOfDay >= 8 * 60 && minuteOfDay < 12 * 60) {
    score += 5;
    timeOfDay = 'morning';
  } else if (minuteOfDay >= 12 * 60 && minuteOfDay < 13 * 60 + 30) {
    score -= 25;
    timeOfDay = 'other';
  } else if (minuteOfDay >= 13 * 60 + 30 && minuteOfDay < 17 * 60) {
    score += 5;
    timeOfDay = 'afternoon';
  } else {
    score -= 15;
    timeOfDay = 'other';
  }
  const dayOffset = Math.max(0, Math.floor((slot.start - rangeFromMs) / DAY_MS));
  score -= Math.min(15, dayOffset * 2);
  score = Math.max(0, Math.min(100, score));
  return {
    start: new Date(slot.start).toISOString(),
    end: new Date(slot.end).toISOString(),
    score,
    localDate,
    timeOfDay,
  };
}

async function detectCallerConflicts(
  ctx: QueryContext,
  userId: string,
  from: Date,
  to: Date,
  managedResolvers: readonly ManagedCalendarEventsResolver[],
  meetingsResult?: CalendarLayerReadResult,
): Promise<CalendarConflictPair[]> {
  const windowStart = new Date(from.getTime() - EVENT_MAX_MS);
  const [ownRows, invitedRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['id', 'user_id', 'starts_at', 'ends_at', 'title', 'kind', 'all_day', 'source_id', 'external_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .where('all_day', '=', false)
      .where('starts_at', '<', to)
      .where('starts_at', '>', windowStart)
      .where('ends_at', '>', from)
      .orderBy('starts_at', 'asc')
      .orderBy('id', 'asc')
      .limit(200)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.calendar_event_attendee as a')
      .innerJoin('ludy_kernel.calendar_event as e', (join) =>
        join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.event_id'),
      )
      .select(['e.id', 'e.user_id', 'e.starts_at', 'e.ends_at', 'e.title', 'e.kind', 'e.all_day', 'e.source_id', 'e.external_id'])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.user_id', '=', userId)
      .where('a.rsvp_status', '=', 'accepted')
      .where('e.status', '=', 'active')
      .where('e.all_day', '=', false)
      .where('e.kind', 'in', ['manual', 'time_off'])
      .where('e.starts_at', '<', to)
      .where('e.starts_at', '>', windowStart)
      .where('e.ends_at', '>', from)
      .orderBy('e.starts_at', 'asc')
      .orderBy('e.id', 'asc')
      .limit(100)
      .execute(),
  ]);

  const coveredAgendaKeys = new Set<string>(meetingsResult?.coveredAgendaKeys ?? []);
  const rawCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
  for (const iv of meetingsResult?.coveredAgendaIntervals ?? []) {
    const list = rawCoveredByConn.get(iv.connectionId) ?? [];
    list.push({ startsAt: iv.startsAt, endsAt: iv.endsAt });
    rawCoveredByConn.set(iv.connectionId, list);
  }
  const mergedCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
  for (const [connId, list] of rawCoveredByConn) {
    mergedCoveredByConn.set(connId, mergeCoveredIntervals(list));
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const byKey = new Map<
    string,
    {
      key: string;
      id: string;
      user_id: string;
      startMs: number;
      endMs: number;
      title: string;
      kind: CalendarEventView['kind'];
      source_id: string | null;
      external_id: string | null;
    }
  >();
  for (const r of [...ownRows, ...invitedRows]) {
    if (byKey.has(r.id)) continue;
    const startMs = new Date(r.starts_at).getTime();
    const endMs = new Date(r.ends_at).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const isExternal = r.kind === 'google' || r.kind === 'microsoft' || r.kind === 'caldav';
    if (isExternal && r.source_id !== null) {
      if (r.external_id !== null && coveredAgendaKeys.has(`${r.source_id}:${r.external_id}`)) {
        continue;
      }
      const covered = mergedCoveredByConn.get(r.source_id);
      if (covered && covered.length > 0) {
        const remaining = subtractCoveredIntervals(startMs, endMs, covered);
        if (remaining.length === 0) continue;
        remaining.forEach((slice, idx) => {
          const sliceKey = remaining.length === 1 ? r.id : `${r.id}#${idx}`;
          if (byKey.has(sliceKey)) return;
          byKey.set(sliceKey, {
            key: sliceKey,
            id: r.id,
            user_id: r.user_id,
            startMs: slice.startsAt,
            endMs: slice.endsAt,
            title: (r.title?.trim() || defaultEventTitle(r.kind as CalendarEventView['kind'])).slice(0, 240),
            kind: r.kind as CalendarEventView['kind'],
            source_id: r.source_id,
            external_id: r.external_id,
          });
        });
        continue;
      }
    }
    byKey.set(r.id, {
      key: r.id,
      id: r.id,
      user_id: r.user_id,
      startMs,
      endMs,
      title: (r.title?.trim() || defaultEventTitle(r.kind as CalendarEventView['kind'])).slice(0, 240),
      kind: r.kind as CalendarEventView['kind'],
      source_id: r.source_id,
      external_id: r.external_id,
    });
  }
  for (const item of meetingsResult?.items ?? []) {
    if (item.source !== 'external_agenda' || item.allDay) continue;
    if (byKey.has(item.id)) continue;
    const rawId = item.id.startsWith('ag:') ? item.id.slice(3) : item.id;
    if (!UUID_RE.test(rawId)) continue;
    const startMs = Date.parse(item.startsAt);
    const endMs = Date.parse(item.endsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    byKey.set(item.id, {
      key: item.id,
      id: rawId,
      user_id: userId,
      startMs,
      endMs,
      title: (item.title.trim() || 'Cuộc họp').slice(0, 240),
      kind: 'google',
      source_id: null,
      external_id: null,
    });
  }
  const events = [...byKey.values()].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.key.localeCompare(b.key),
  );
  if (events.length < 2) return [];

  // Map write-back links so genuine independent same-time conflicts are NOT suppressed as echoes.
  const localIds = events.filter((e) => e.kind === 'manual' || e.kind === 'time_off').map((e) => e.id);
  const linkedExternalKeysByEventId = new Map<string, Set<string>>();
  if (localIds.length > 0) {
    const linkRows = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event_link')
      .select(['event_id', 'connection_id', 'external_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('event_id', 'in', localIds)
      .execute();
    for (const lr of linkRows) {
      let set = linkedExternalKeysByEventId.get(lr.event_id);
      if (!set) {
        set = new Set<string>();
        linkedExternalKeysByEventId.set(lr.event_id, set);
      }
      set.add(`${lr.connection_id}:${lr.external_id}`);
    }
  }
  const isWriteBackEcho = (x: (typeof events)[number], y: (typeof events)[number]): boolean => {
    if (y.source_id && y.external_id && linkedExternalKeysByEventId.get(x.id)?.has(`${y.source_id}:${y.external_id}`)) {
      return true;
    }
    if (x.source_id && x.external_id && linkedExternalKeysByEventId.get(y.id)?.has(`${x.source_id}:${x.external_id}`)) {
      return true;
    }
    return false;
  };

  const viewerCanEdit = ctx.role !== 'viewer';
  const managedEventIds = new Set<string>();
  if (managedResolvers.length > 0 && viewerCanEdit) {
    const candidateManualIds = events
      .filter((e) => e.kind === 'manual' && e.user_id === userId)
      .map((e) => e.id);
    if (candidateManualIds.length > 0) {
      const activeManagedResolvers = managedResolvers.filter((r) => ctx.installed(r.module));
      const sets = await Promise.all(activeManagedResolvers.map((r) => r.findManagedIds(ctx, candidateManualIds)));
      for (const set of sets) {
        for (const id of set) managedEventIds.add(id);
      }
    }
  }

  const isEditable = (e: (typeof events)[number]): boolean =>
    viewerCanEdit &&
    e.user_id === userId &&
    (e.kind === 'manual' || e.kind === 'time_off') &&
    !managedEventIds.has(e.id);

  const pairs: CalendarConflictPair[] = [];
  const seenEvents = new Set<string>();
  for (let i = 0; i < events.length && pairs.length < 20; i += 1) {
    const a = events[i]!;
    for (let j = i + 1; j < events.length && pairs.length < 20; j += 1) {
      const b = events[j]!;
      if (b.startMs >= a.endMs) break;
      // Skip proven write-back echo pairs linked via ludy_kernel.calendar_event_link.
      if (isWriteBackEcho(a, b)) continue;
      // Prefer reporting the editable event as the primary item so the user/Vy can reschedule it cleanly.
      const aEdit = isEditable(a);
      const bEdit = isEditable(b);
      const primary = !aEdit && bEdit ? b : a;
      const other = primary === a ? b : a;
      if (seenEvents.has(primary.key)) continue;
      seenEvents.add(primary.key);
      pairs.push({
        eventId: primary.id,
        title: primary.title,
        startsAt: new Date(primary.startMs).toISOString(),
        endsAt: new Date(primary.endMs).toISOString(),
        editable: isEditable(primary),
        conflictsWithTitle: other.title,
        conflictsWithStartsAt: new Date(other.startMs).toISOString(),
        conflictsWithEndsAt: new Date(other.endMs).toISOString(),
      });
    }
  }
  return pairs;
}

async function callerBusyIntervals(
  ctx: QueryContext,
  userId: string,
  from: Date,
  to: Date,
  exceptEventId: string | undefined,
  meetingsAgenda: CalendarLayerReadResult | undefined,
): Promise<Interval[]> {
  if (!meetingsAgenda) {
    return busyOf(ctx, userId, from, to, exceptEventId);
  }
  const windowStart = new Date(from.getTime() - EVENT_MAX_MS);
  const [ownRows, invitedRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['starts_at', 'ends_at', 'kind', 'source_id', 'external_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .$if(exceptEventId !== undefined, (q) => q.where('id', '<>', exceptEventId as string))
      .where('starts_at', '<', to)
      .where('starts_at', '>', windowStart)
      .where('ends_at', '>', from)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.calendar_event_attendee as a')
      .innerJoin('ludy_kernel.calendar_event as e', (join) =>
        join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.event_id'),
      )
      .select(['e.starts_at', 'e.ends_at'])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.user_id', '=', userId)
      .where('a.rsvp_status', '=', 'accepted')
      .where('e.status', '=', 'active')
      .where('e.kind', 'in', ['manual', 'time_off'])
      .$if(exceptEventId !== undefined, (q) => q.where('e.id', '<>', exceptEventId as string))
      .where('e.starts_at', '<', to)
      .where('e.starts_at', '>', windowStart)
      .where('e.ends_at', '>', from)
      .execute(),
  ]);

  const coveredKeys = new Set<string>(meetingsAgenda.coveredAgendaKeys ?? []);
  const rawCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
  for (const iv of meetingsAgenda.coveredAgendaIntervals ?? []) {
    const list = rawCoveredByConn.get(iv.connectionId) ?? [];
    list.push({ startsAt: iv.startsAt, endsAt: iv.endsAt });
    rawCoveredByConn.set(iv.connectionId, list);
  }
  const mergedCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
  for (const [connId, list] of rawCoveredByConn) {
    mergedCoveredByConn.set(connId, mergeCoveredIntervals(list));
  }

  const out: Interval[] = [];
  for (const r of ownRows) {
    const start = new Date(r.starts_at).getTime();
    const end = new Date(r.ends_at).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const isExternal = r.kind === 'google' || r.kind === 'microsoft' || r.kind === 'caldav';
    if (isExternal && r.source_id !== null) {
      if (r.external_id !== null && coveredKeys.has(`${r.source_id}:${r.external_id}`)) {
        continue;
      }
      const covered = mergedCoveredByConn.get(r.source_id);
      if (covered && covered.length > 0) {
        for (const slice of subtractCoveredIntervals(start, end, covered)) {
          out.push({ start: slice.startsAt, end: slice.endsAt });
        }
        continue;
      }
    }
    out.push({ start, end });
  }
  for (const r of invitedRows) {
    const start = new Date(r.starts_at).getTime();
    const end = new Date(r.ends_at).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      out.push({ start, end });
    }
  }
  // Re-add non-declined, non-writeback synced agenda intervals using their native calendar time zone bounds
  // (uncapped by the 150-item display limit) so declined invites stay excluded while cross-timezone all-day
  // events and >150-item ranges remain accurate. Fail closed on the tail if agendaRows hit input.limit.
  if (meetingsAgenda.agendaBusyIntervals !== undefined) {
    for (const iv of meetingsAgenda.agendaBusyIntervals) {
      if (exceptEventId !== undefined && iv.id === exceptEventId) continue;
      if (Number.isFinite(iv.startsAt) && Number.isFinite(iv.endsAt) && iv.endsAt > iv.startsAt) {
        out.push({ start: iv.startsAt, end: iv.endsAt });
      }
    }
  } else {
    for (const item of meetingsAgenda.items) {
      if (item.source !== 'external_agenda' || item.rsvpStatus === 'declined') continue;
      if (exceptEventId !== undefined && (item.id === exceptEventId || item.id === `ag:${exceptEventId}`)) continue;
      const start = Date.parse(item.startsAt);
      const end = Date.parse(item.endsAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        out.push({ start, end });
      }
    }
  }
  if (meetingsAgenda.agendaTruncated) {
    const tailStart = Math.max(
      from.getTime(),
      Math.min(to.getTime(), meetingsAgenda.lastAgendaStartsAt ?? from.getTime()),
    );
    if (to.getTime() > tailStart) {
      out.push({ start: tailStart, end: to.getTime() });
    }
  }
  return out;
}

export function buildCalendarFindOpenSlotsQuery(options: CalendarUnifiedOptions = {}) {
  return defineQuery({
    name: 'kernel.calendar.find_open_slots',
    input: zCalendarFindOpenSlotsInput,
    access: ALL,
    handler: async (ctx, input): Promise<CalendarFindOpenSlotsResult> => {
      const userId = userOf(ctx.actor);
      const from = new Date(input.from);
      const to = new Date(input.to);
      const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
      const durationMin = input.durationMin ?? 30;
      const stepMin = input.stepMin ?? Math.min(30, durationMin);
      const limit = Math.min(CALENDAR_OPEN_SLOTS_MAX_LIMIT, input.limit ?? CALENDAR_OPEN_SLOTS_DEFAULT_LIMIT);
      const now = options.now ? options.now() : new Date();

      const teammateIds = [...new Set(input.userIds ?? [])].filter((id) => id !== userId);
      if (teammateIds.length > CALENDAR_TEAMMATE_OVERLAY_MAX) {
        throw new DomainError('VALIDATION', 422, `Chỉ chọn tối đa ${CALENDAR_TEAMMATE_OVERLAY_MAX} đồng nghiệp cùng lúc`);
      }
      const participantUserIds = [userId, ...teammateIds];

      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['apps_off', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      const appsOff = new Set<string>(tenant?.apps_off ?? []);

      let hrActive = false;
      if (options.holidayOverrides) {
        hrActive =
          typeof ctx.appEnabled === 'function'
            ? await ctx.appEnabled(options.holidayOverrides.module)
            : ctx.installed(options.holidayOverrides.module) && !appsOff.has(options.holidayOverrides.module);
      }

      const fromDate = zonedDate(timeZone, from.getTime());
      const toDate = zonedDate(timeZone, Math.max(from.getTime(), to.getTime() - 1));
      const readInput: CalendarLayerReadInput = {
        from,
        to,
        fromDate,
        toDate,
        timeZone,
        userId,
        ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        limit: CALENDAR_UNIFIED_MAX_PER_LAYER + 1,
        now,
      };

      const meetingsProvider = (options.providers ?? []).find((p) => p.layer === 'meetings');
      let meetingsActive = false;
      if (meetingsProvider) {
        meetingsActive =
          meetingsProvider.module === undefined
            ? true
            : typeof ctx.appEnabled === 'function'
              ? await ctx.appEnabled(meetingsProvider.module)
              : ctx.installed(meetingsProvider.module) && !appsOff.has(meetingsProvider.module);
      }

      // Note: run callerBusyExtra and teammateBusyRows sequentially if excludeEventId is set so transaction-local
      // set_config('ludy.calendar_busy_exclude_event_id') stays cleanly scoped to the caller lookup only.
      const [workingHoursMap, holidayOverrides, meetingsAgenda] = await Promise.all([
        readWorkingHoursMap(ctx, participantUserIds),
        options.holidayOverrides && hrActive
          ? options.holidayOverrides.readOverrides(ctx, readInput)
          : Promise.resolve([] as OrgHolidayOverrideEntry[]),
        meetingsProvider && meetingsActive
          ? meetingsProvider.readRange(ctx, readInput)
          : Promise.resolve(undefined),
      ]);
      const [callerBusyDirect, conflicts] = await Promise.all([
        callerBusyIntervals(ctx, userId, from, to, input.excludeEventId, meetingsAgenda),
        detectCallerConflicts(ctx, userId, from, to, options.managedEvents ?? [], meetingsAgenda),
      ]);
      const callerBusyExtra = await queryTeammateBusyRaw(ctx, [userId], from, to, {
        excludeEventId: input.excludeEventId,
        appsOff,
      });
      const teammateBusyRows =
        teammateIds.length > 0 ? await queryTeammateBusyRaw(ctx, teammateIds, from, to, { appsOff }) : [];

      const busyByUser = new Map<string, Interval[]>();
      const callerBusy: Interval[] = [...callerBusyDirect];
      for (const row of callerBusyExtra) {
        // When meetingsAgenda was already reconciled against external FreeBusy blocks (dropping declined invites),
        // only add out_of_office rows (e.g. approved HR leave) from callerBusyExtra so declined FreeBusy blocks are not re-added.
        if (meetingsAgenda && row.availability !== 'out_of_office') continue;
        const start = new Date(row.starts_at).getTime();
        const end = new Date(row.ends_at).getTime();
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
          callerBusy.push({ start, end });
        }
      }
      busyByUser.set(userId, callerBusy);
      for (const tid of teammateIds) busyByUser.set(tid, []);
      for (const row of teammateBusyRows) {
        const list = busyByUser.get(row.user_id);
        if (!list) continue;
        const start = new Date(row.starts_at).getTime();
        const end = new Date(row.ends_at).getTime();
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
          list.push({ start, end });
        }
      }

      const skipVietnamHolidays = isVietnamPack(tenant);
      const fromMs = from.getTime();
      const toMs = to.getTime();
      const nowMs = now.getTime();
      const horizonDays = Math.max(
        CALENDAR_UNIFIED_MAX_DAYS + 1,
        Math.ceil(Math.max(0, toMs - nowMs) / DAY_MS) + 2,
      );

      const shared = sharedFreeSlots(
        participantUserIds.map((pid) => ({
          hours: workingHoursMap.get(pid) ?? DEFAULT_WORKING_HOURS,
          busy: busyByUser.get(pid) ?? [],
          skipVietnamHolidays,
          ...(holidayOverrides.length > 0 ? { holidayOverrides } : {}),
          rules: {
            durationMin,
            stepMin,
            bufferBeforeMin: 0,
            bufferAfterMin: 0,
            minNoticeMin: 0,
            horizonDays,
            dailyLimit: null,
          },
          from: fromMs,
          to: toMs,
          now: nowMs,
        })),
      );
      const scored = shared
        .map((slot) => scoreOpenSlot(slot, fromMs, timeZone))
        .sort((a, b) => b.score - a.score || a.start.localeCompare(b.start));

      return zCalendarFindOpenSlotsResult.parse({
        from: from.toISOString(),
        to: to.toISOString(),
        timeZone,
        durationMin,
        participantUserIds,
        slots: scored.slice(0, limit),
        totalAvailable: shared.length,
        conflicts,
      });
    },
  });
}

export function buildCalendarUnifiedRangeQuery(options: CalendarUnifiedOptions = {}) {
  const providers = options.providers ?? [];
  const providersByLayer = new Map<CalendarLayerId, CalendarLayerProvider[]>();
  for (const p of providers) {
    const list = providersByLayer.get(p.layer) ?? [];
    list.push(p);
    providersByLayer.set(p.layer, list);
  }

  return defineQuery({
    name: 'kernel.calendar.unified_range',
    input: zCalendarUnifiedRangeInput,
    access: ALL,
    handler: async (ctx, input): Promise<CalendarUnifiedRangeResult> => {
      const userId = userOf(ctx.actor);
      const from = new Date(input.from);
      const to = new Date(input.to);
      const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
      const now = options.now ? options.now() : new Date();
      const requestedLayers = new Set<CalendarLayerId>(input.layers ?? DEFAULT_ON_CALENDAR_LAYERS);
      const fromDate = zonedDate(timeZone, from.getTime());
      const toDate = zonedDate(timeZone, Math.max(from.getTime(), to.getTime() - 1));

      const [workingHoursResult, tenant] = await Promise.all([
        workingHoursOf(ctx, userId),
        ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select(['apps_off', 'localization_pack'])
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst(),
      ]);
      const appsOff = new Set<string>(tenant?.apps_off ?? []);
      const moduleCandidates = new Set<ModuleId>();
      for (const p of providers) {
        if (p.module !== undefined) moduleCandidates.add(p.module);
      }
      if (options.holidayOverrides) moduleCandidates.add(options.holidayOverrides.module);

      const enabledByModule = new Map<ModuleId, boolean>();
      if (typeof ctx.appEnabled === 'function') {
        const appEnabled = ctx.appEnabled;
        const checks = await Promise.all([...moduleCandidates].map(async (m) => [m, await appEnabled(m)] as const));
        for (const [m, ok] of checks) enabledByModule.set(m, ok);
      } else {
        for (const m of moduleCandidates) {
          enabledByModule.set(m, ctx.installed(m) && !appsOff.has(m));
        }
      }
      const isModuleActive = (mod: ModuleId | undefined): boolean =>
        mod === undefined ? true : enabledByModule.get(mod) === true;

      const readInput: CalendarLayerReadInput = {
        from,
        to,
        fromDate,
        toDate,
        timeZone,
        userId,
        ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        limit: CALENDAR_UNIFIED_MAX_PER_LAYER + 1,
        now,
      };

      const layerMeta = {} as Record<CalendarLayerId, CalendarLayerMeta>;
      for (const id of CALENDAR_LAYER_IDS) {
        const layerProviders = providersByLayer.get(id) ?? [];
        const hasKernelNative = id === 'my_calendar' || id === 'my_tasks';
        const available = hasKernelNative || layerProviders.some((p) => isModuleActive(p.module));
        layerMeta[id] = { available, truncated: false, count: 0 };
      }

      // Validate and read teammate overlays before launching concurrent layer queries on ctx.trx so a SQL refusal
      // (such as CALENDAR_TEAMMATE_NOT_MEMBER) fails fast instead of aborting sibling queries with 25P02.
      const teammates = await readTeammateBusyOverlays(ctx, userId, input.teammateUserIds, from, to, appsOff);

      // Read optional HR holiday overrides when HR is mounted and enabled, regardless of whether hr_events layer is toggled on.
      const holidayOverridesPromise =
        options.holidayOverrides && isModuleActive(options.holidayOverrides.module)
          ? options.holidayOverrides.readOverrides(ctx, readInput)
          : Promise.resolve([] as OrgHolidayOverrideEntry[]);

      // Read kernel-native calendar_event when my_calendar is requested.
      const kernelEventsPromise = requestedLayers.has('my_calendar')
        ? readKernelCalendarEvents(ctx, readInput)
        : Promise.resolve({
            rows: [] as RawKernelCalendarEvent[],
            attendeesByEvent: new Map<string, CalendarAttendeeView[]>(),
            truncated: false,
          });

      // Read kernel-native tasks when my_tasks is requested.
      const kernelTasksPromise = requestedLayers.has('my_tasks')
        ? readKernelMyTasks(ctx, readInput)
        : Promise.resolve({ items: [] as CalendarGridItem[], truncated: false } as CalendarLayerReadResult);

      // Run all active mounted module providers for requested layers concurrently.
      const activeProviderRuns: Array<Promise<{ layer: CalendarLayerId; result: CalendarLayerReadResult }>> = [];
      for (const layer of requestedLayers) {
        for (const provider of providersByLayer.get(layer) ?? []) {
          if (!isModuleActive(provider.module)) continue;
          activeProviderRuns.push(
            provider.readRange(ctx, readInput).then((result) => ({ layer, result })),
          );
        }
      }

      const [holidayOverrides, kernelEvents, kernelTasks, providerResults] = await Promise.all([
        holidayOverridesPromise,
        kernelEventsPromise,
        kernelTasksPromise,
        Promise.all(activeProviderRuns),
      ]);

      const holidays = collectUnifiedHolidays(fromDate, toDate, holidayOverrides, isVietnamPack(tenant));

      // Aggregate O(N) deduplication sets across all returned provider results.
      const supersededEventIds = new Set<string>();
      const coveredAgendaKeys = new Set<string>();
      const rawCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
      const itemsByLayer = new Map<CalendarLayerId, CalendarGridItem[]>();
      for (const id of CALENDAR_LAYER_IDS) itemsByLayer.set(id, []);

      if (requestedLayers.has('my_tasks')) {
        itemsByLayer.get('my_tasks')!.push(...kernelTasks.items);
        if (kernelTasks.truncated) layerMeta.my_tasks.truncated = true;
      }

      for (const { layer, result } of providerResults) {
        if (result.available === false && layer !== 'my_calendar' && layer !== 'my_tasks') {
          layerMeta[layer].available = false;
        }
        if (result.truncated) layerMeta[layer].truncated = true;
        for (const id of result.supersededEventIds ?? []) supersededEventIds.add(id);
        for (const key of result.coveredAgendaKeys ?? []) coveredAgendaKeys.add(key);
        for (const iv of result.coveredAgendaIntervals ?? []) {
          const list = rawCoveredByConn.get(iv.connectionId) ?? [];
          list.push({ startsAt: iv.startsAt, endsAt: iv.endsAt });
          rawCoveredByConn.set(iv.connectionId, list);
        }
        itemsByLayer.get(layer)!.push(...result.items);
      }

      const mergedCoveredByConn = new Map<string, Array<{ startsAt: number; endsAt: number }>>();
      for (const [connId, list] of rawCoveredByConn) {
        mergedCoveredByConn.set(connId, mergeCoveredIntervals(list));
      }

      // Deduplicate kernel calendar_event rows against richer module layers (bookings, todos, interviews, external agenda).
      // External busy blocks are hidden/trimmed ONLY where synced calendar_agenda rows (including declined/write-back echoes)
      // actually cover their time interval; any uncovered busy time (sync failure, cap overflow, Outlook all-day, >45d out) stays visible.
      if (requestedLayers.has('my_calendar')) {
        if (kernelEvents.truncated) layerMeta.my_calendar.truncated = true;
        const myCalendarItems = itemsByLayer.get('my_calendar')!;
        const viewerCanEdit = ctx.role !== 'viewer';
        const managedEventIds = new Set<string>();
        const managedResolvers = options.managedEvents ?? [];
        if (managedResolvers.length > 0 && viewerCanEdit) {
          const candidateManualIds = kernelEvents.rows
            .filter((row) => row.kind === 'manual' && row.user_id === userId && !supersededEventIds.has(row.id))
            .map((row) => row.id);
          if (candidateManualIds.length > 0) {
            const activeManagedResolvers = managedResolvers.filter((r) => ctx.installed(r.module));
            const sets = await Promise.all(activeManagedResolvers.map((r) => r.findManagedIds(ctx, candidateManualIds)));
            for (const set of sets) {
              for (const id of set) managedEventIds.add(id);
            }
          }
        }
        for (const row of kernelEvents.rows) {
          if (supersededEventIds.has(row.id)) continue;
          const rowAttendees = kernelEvents.attendeesByEvent.get(row.id);
          const isManaged = managedEventIds.has(row.id);
          const isExternal = row.kind === 'google' || row.kind === 'microsoft' || row.kind === 'caldav';
          if (isExternal && row.source_id !== null) {
            if (row.external_id !== null && coveredAgendaKeys.has(`${row.source_id}:${row.external_id}`)) {
              continue;
            }
            const covered = mergedCoveredByConn.get(row.source_id);
            if (covered && covered.length > 0) {
              const startMs = row.starts_at.getTime();
              const endMs = row.ends_at.getTime();
              const remaining = subtractCoveredIntervals(startMs, endMs, covered);
              if (remaining.length === 0) continue;
              if (remaining.length === 1 && remaining[0]!.startsAt === startMs && remaining[0]!.endsAt === endMs) {
                myCalendarItems.push(mapKernelEventToGridItem(row, timeZone, userId, viewerCanEdit, rowAttendees, isManaged));
              } else {
                const base = mapKernelEventToGridItem(row, timeZone, userId, viewerCanEdit, rowAttendees, isManaged);
                remaining.forEach((slice, idx) => {
                  myCalendarItems.push({
                    ...base,
                    id: remaining.length === 1 ? base.id : `${base.id}:${idx}`,
                    startsAt: new Date(slice.startsAt).toISOString(),
                    endsAt: new Date(slice.endsAt).toISOString(),
                  });
                });
              }
              continue;
            }
          }
          myCalendarItems.push(mapKernelEventToGridItem(row, timeZone, userId, viewerCanEdit, rowAttendees, isManaged));
        }
      }

      // Enforce per-layer cap (150) and global cap (500) with deterministic chronological ordering.
      const combined: CalendarGridItem[] = [];
      let anyTruncated = false;
      for (const layer of CALENDAR_LAYER_IDS) {
        const list = itemsByLayer.get(layer) ?? [];
        list.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id));
        if (list.length > CALENDAR_UNIFIED_MAX_PER_LAYER) {
          layerMeta[layer].truncated = true;
          list.length = CALENDAR_UNIFIED_MAX_PER_LAYER;
        }
        layerMeta[layer].count = list.length;
        if (layerMeta[layer].truncated) anyTruncated = true;
        combined.push(...list);
      }

      combined.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id));
      let truncated = anyTruncated;
      if (combined.length > CALENDAR_UNIFIED_MAX_ITEMS) {
        combined.length = CALENDAR_UNIFIED_MAX_ITEMS;
        truncated = true;
      }

      return zCalendarUnifiedRangeResult.parse({
        from: from.toISOString(),
        to: to.toISOString(),
        timeZone,
        workingHours: workingHoursResult.hours,
        holidays,
        items: combined,
        truncated,
        layerMeta,
        ...(teammates !== undefined ? { teammates } : {}),
      });
    },
  });
}

export interface CalendarVyScheduleGate {
  readonly aiAllowed: boolean;
  readonly aiStopped: boolean;
  readonly aiBudgetSpent: boolean;
}

export const calendarVyScheduleGate = defineQuery({
  name: 'kernel.calendar.vy_schedule_gate',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<CalendarVyScheduleGate> => {
    const userId = userOf(ctx.actor);
    const { rows } = await sql<{ vy_use: boolean; stopped: boolean; spent: boolean }>`
      WITH member_vy AS (
        SELECT a.id
        FROM ludy_kernel.agent a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.kind = 'member_vy'
          AND a.member_user_id = ${userId}::uuid
        LIMIT 1
      ),
      gm_targets AS (
        SELECT 'gm'::text AS target
        UNION
        SELECT pg_catalog.lower(e.id::text)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
        UNION
        SELECT pg_catalog.lower(e.external_agent_id)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
          AND e.external_agent_id IS NOT NULL
        UNION
        SELECT pg_catalog.lower(e.external_grant_id)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
          AND e.external_grant_id IS NOT NULL
      )
      SELECT
        ludy_kernel.ctx_vy_use() AS vy_use,
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (
                k.scope = 'org'
                OR (k.scope = 'module' AND k.target = 'kernel')
                OR (k.scope = 'agent' AND k.target = (SELECT mv.id::text FROM member_vy mv))
                OR (k.scope = 'agent' AND pg_catalog.lower(k.target) IN (SELECT gt.target FROM gm_targets gt))
              )
          )
        ) AS stopped,
        ludy_kernel.ai_budget_exhausted(
          ${ctx.orgId}::uuid,
          'kernel',
          (SELECT mv.id FROM member_vy mv)
        ) AS spent
    `.execute(ctx.trx);
    const row = rows[0];
    return {
      aiAllowed: ctx.role !== 'viewer' && row?.vy_use === true,
      aiStopped: row?.stopped === true,
      aiBudgetSpent: row?.spent === true,
    };
  },
});

export function buildCalendarQueries(options: CalendarUnifiedOptions = {}) {
  return [
    calendarGet,
    buildCalendarUnifiedRangeQuery(options),
    buildCalendarFindOpenSlotsQuery(options),
    calendarVyScheduleGate,
    calendarSlots,
    ...calendarConnectionQueries,
  ];
}

export const calendarEventSettleJoinUrl = defineCommand({
  name: 'kernel.calendar.event.settle_join_url',
  input: z.strictObject({
    calendarEventId: zId,
    url: zMeetingHubHttpsUrl,
    pending: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.calendar_event', id: input.calendarEventId }),
  handler: async (ctx, input): Promise<{ settled: boolean; updated: boolean; pending: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới cập nhật liên kết cuộc họp từ lịch ngoài');
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['id', 'kind', 'status', 'join_url', 'conference'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.calendarEventId)
      .forUpdate()
      .executeTakeFirst();
    if (!event || event.status !== 'active' || (event.kind !== 'manual' && event.kind !== 'booking')) {
      return { settled: false, updated: false, pending: false };
    }
    // Overwrite any stale join_url whenever the calendar provider returns a fresh conference URL.
    const nextJoinUrl = input.url ?? event.join_url;
    const joinUrlChanged = nextJoinUrl !== event.join_url;
    // Keep manual conference pending while Google is still creating the room (retried with bounded backoff).
    const keepPending = event.kind === 'manual' && event.conference && input.url === null && input.pending === true;
    // Booking conference flag is owned by crm.booking.meeting_settle; manual events clear it once settled or refused.
    const clearConference = event.kind === 'manual' && event.conference && !keepPending;
    if (!joinUrlChanged && !clearConference) {
      return { settled: !keepPending, updated: false, pending: keepPending };
    }
    await ctx.trx
      .updateTable('ludy_kernel.calendar_event')
      .set({
        ...(joinUrlChanged ? { join_url: nextJoinUrl } : {}),
        ...(clearConference ? { conference: false } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', event.id)
      .execute();
    ctx.audit({
      eventId: event.id,
      kind: event.kind,
      joinUrlSettled: joinUrlChanged && nextJoinUrl !== null,
      conferenceCleared: clearConference,
    });
    return { settled: !keepPending, updated: true, pending: keepPending };
  },
});

// Dedicated R1 internal calendar leave-block command for Ludy Flows (#13408, docs/plan/ludy-flows.md §6.1).
// Never syncs to external calendars (sync_external = false, source_id = null, external_id = null).
export const calendarLeaveBlockAdd = defineCommand({
  name: 'kernel.calendar.leave_block_add',
  input: z.strictObject({
    actingUserId: zId,
    flowId: zId,
    flowRunId: zId,
    userId: zId,
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
    timeZone: z.string().trim().min(1).max(64).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    allDay: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ eventId: string }> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin']);
    const startMs = Date.parse(input.startsAt);
    const endMs = Date.parse(input.endsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new DomainError('VALIDATION', 422, 'Thời gian kết thúc phải sau thời gian bắt đầu');
    }
    if (endMs - startMs > 31 * DAY_MS) {
      throw new DomainError('VALIDATION', 422, 'Khối lịch nghỉ phép chỉ kéo dài tối đa 31 ngày');
    }
    const targetMember = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst();
    if (!targetMember) {
      throw new DomainError('MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên nhận khối lịch nghỉ phép');
    }
    const row = await ctx.trx
      .insertInto('ludy_kernel.calendar_event')
      .values({
        org_id: ctx.orgId,
        user_id: input.userId,
        starts_at: input.startsAt,
        ends_at: input.endsAt,
        time_zone: input.timeZone ?? 'Asia/Ho_Chi_Minh',
        title: input.title ?? 'Nghỉ phép',
        kind: 'time_off',
        all_day: input.allDay ?? true,
        join_url: null,
        sync_external: false,
        source_id: null,
        external_id: null,
        created_by: input.actingUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      eventId: row.id,
      userId: input.userId,
      kind: 'time_off',
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      syncExternal: false,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    return { eventId: row.id };
  },
});

export function buildCalendarCommands(options: CalendarCommandsOptions = {}) {
  return [
    calendarHoursSave,
    calendarEventAdd,
    calendarLeaveBlockAdd,
    buildCalendarEventUpdate(options),
    calendarEventCancel,
    calendarEventRsvp,
    calendarEventSettleJoinUrl,
    ...calendarConnectionCommands,
  ];
}

export const calendarCommands = buildCalendarCommands();
