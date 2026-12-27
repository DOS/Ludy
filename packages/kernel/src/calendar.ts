// The calendar core (issue #1313, plan docs/plan/calendar.md): each member's weekly working hours
// (ludy_kernel.availability_rule) and the events on their calendar (ludy_kernel.calendar_event). A member reads and
// changes only their own calendar here; the crm booking command (#1318) writes bookings on a host's calendar as the
// system, and reads the host's hours and busy time through workingHoursOf() and busyOf().
//
// Holidays and the slot rules are pure functions in @ludy/kernel-contract (calendar.ts).
import {
  CALENDAR_LAYER_IDS,
  CALENDAR_RANGE_MAX_DAYS,
  CALENDAR_UNIFIED_MAX_ITEMS,
  CALENDAR_UNIFIED_MAX_PER_LAYER,
  DEFAULT_ON_CALENDAR_LAYERS,
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  freeSlots,
  isTimeZone,
  isVietnamPack,
  listEffectiveHolidaysForYear,
  zCalendarEventAdd,
  zCalendarEventCancel,
  zCalendarRange,
  zCalendarSlotsQuery,
  zCalendarUnifiedRangeInput,
  zCalendarUnifiedRangeResult,
  zWorkingHours,
  zonedDate,
  zonedInstant,
  type CalendarEventView,
  type CalendarGridItem,
  type CalendarHolidayItem,
  type CalendarLayerId,
  type CalendarLayerMeta,
  type CalendarUnifiedRangeResult,
  type Interval,
  type ModuleId,
  type MyCalendar,
  type OrgHolidayOverrideEntry,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { calendarConnectionCommands, calendarConnectionQueries } from './calendar-connections.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// A viewer reads their calendar but changes nothing, as everywhere else.
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// Events are at most this long (the table's calendar_event_length), so a range query looks this far back.
const EVENT_MAX_MS = 31 * 86_400_000;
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

export interface CalendarUnifiedOptions {
  providers?: readonly CalendarLayerProvider[] | undefined;
  holidayOverrides?: CalendarHolidayOverridesProvider | undefined;
  now?: (() => Date) | undefined;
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
 * A member's busy time that overlaps [from, to): every active event, whatever its kind, but `exceptEventId` (a booking
 * being moved does not stand in its own way).
 */
export async function busyOf(ctx: Reader, userId: string, from: Date, to: Date, exceptEventId?: string): Promise<Interval[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['starts_at', 'ends_at'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .$if(exceptEventId !== undefined, (q) => q.where('id', '<>', exceptEventId as string))
    .where('starts_at', '<', to)
    .where('starts_at', '>', new Date(from.getTime() - EVENT_MAX_MS))
    .where('ends_at', '>', from)
    .execute();
  return rows.map((r) => ({ start: new Date(r.starts_at).getTime(), end: new Date(r.ends_at).getTime() }));
}

async function eventsOf(ctx: Reader, userId: string, from: Date, to: Date): Promise<CalendarEventView[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind'])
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
  return rows.map(view);
}

function view(r: { id: string; starts_at: Date | string; ends_at: Date | string; time_zone: string; title: string | null; kind: CalendarEventView['kind'] }): CalendarEventView {
  return {
    id: r.id,
    startsAt: new Date(r.starts_at).toISOString(),
    endsAt: new Date(r.ends_at).toISOString(),
    timeZone: r.time_zone,
    title: r.title,
    kind: r.kind,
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

export const calendarEventAdd = defineCommand({
  name: 'kernel.calendar.event.add',
  input: zCalendarEventAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<CalendarEventView> => {
    const userId = userOf(ctx.actor);
    const title = input.title?.trim() || null;
    const row = await ctx.trx
      .insertInto('ludy_kernel.calendar_event')
      .values({ org_id: ctx.orgId, user_id: userId, starts_at: input.startsAt, ends_at: input.endsAt, time_zone: input.timeZone, title, kind: input.kind, created_by: userId, created_at: ctx.now })
      .returning(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind'])
      .executeTakeFirstOrThrow();
    ctx.audit({ eventId: row.id, kind: input.kind, startsAt: input.startsAt, endsAt: input.endsAt });
    return view(row);
  },
});

export const calendarEventCancel = defineCommand({
  name: 'kernel.calendar.event.cancel',
  input: zCalendarEventCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const event = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['kind', 'status'])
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
    if (event.kind !== 'manual' && event.kind !== 'time_off') throw new DomainError('CALENDAR_EVENT_IS_EXTERNAL', 409, 'Đây là giờ bận từ lịch bên ngoài; hãy ngắt kết nối lịch đó nếu không muốn dùng');
    if (event.status === 'active') {
      await ctx.trx
        .updateTable('ludy_kernel.calendar_event')
        .set({ status: 'cancelled', cancelled_by: userId, cancelled_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.eventId)
        .execute();
    }
    ctx.audit({ eventId: input.eventId, already: event.status === 'cancelled' });
    return { eventId: input.eventId, cancelled: true as const };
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
  starts_at: Date;
  ends_at: Date;
  time_zone: string;
  title: string | null;
  kind: CalendarEventView['kind'];
  source_id: string | null;
  external_id: string | null;
}

async function readKernelCalendarEvents(
  ctx: QueryContext,
  input: CalendarLayerReadInput,
): Promise<{ rows: RawKernelCalendarEvent[]; truncated: boolean }> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['id', 'starts_at', 'ends_at', 'time_zone', 'title', 'kind', 'source_id', 'external_id'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', input.userId)
    .where('status', '=', 'active')
    .where('starts_at', '<', input.to)
    .where('starts_at', '>', new Date(input.from.getTime() - EVENT_MAX_MS))
    .where('ends_at', '>', input.from)
    .orderBy('starts_at')
    .orderBy('id')
    .limit(input.limit)
    .execute();
  const truncated = rows.length >= input.limit;
  const trimmed = truncated ? rows.slice(0, CALENDAR_UNIFIED_MAX_PER_LAYER) : rows;
  return {
    rows: trimmed.map((r) => ({
      id: r.id,
      starts_at: new Date(r.starts_at),
      ends_at: new Date(r.ends_at),
      time_zone: r.time_zone,
      title: r.title,
      kind: r.kind,
      source_id: r.source_id,
      external_id: r.external_id,
    })),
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

function mapKernelEventToGridItem(row: RawKernelCalendarEvent, fallbackZone: string): CalendarGridItem {
  const isExternal = row.kind === 'google' || row.kind === 'microsoft' || row.kind === 'caldav';
  return {
    id: `ev:${row.id}`,
    layer: 'my_calendar',
    source: isExternal ? 'external_busy' : 'calendar_event',
    title: (row.title?.trim() || defaultEventTitle(row.kind)).slice(0, 240),
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    allDay: false,
    timeZone: safeZone(row.time_zone, fallbackZone),
    status: 'confirmed',
    ...(isExternal ? { provider: row.kind as 'google' | 'microsoft' | 'caldav' } : {}),
    joinUrl: null,
    href: null,
    meta: { kind: row.kind },
  };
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

      // Read optional HR holiday overrides when HR is mounted and enabled, regardless of whether hr_events layer is toggled on.
      const holidayOverridesPromise =
        options.holidayOverrides && isModuleActive(options.holidayOverrides.module)
          ? options.holidayOverrides.readOverrides(ctx, readInput).catch(() => [] as OrgHolidayOverrideEntry[])
          : Promise.resolve([] as OrgHolidayOverrideEntry[]);

      // Read kernel-native calendar_event when my_calendar is requested.
      const kernelEventsPromise = requestedLayers.has('my_calendar')
        ? readKernelCalendarEvents(ctx, readInput)
        : Promise.resolve({ rows: [] as RawKernelCalendarEvent[], truncated: false });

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
        for (const row of kernelEvents.rows) {
          if (supersededEventIds.has(row.id)) continue;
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
                myCalendarItems.push(mapKernelEventToGridItem(row, timeZone));
              } else {
                const base = mapKernelEventToGridItem(row, timeZone);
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
          myCalendarItems.push(mapKernelEventToGridItem(row, timeZone));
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
      });
    },
  });
}

export function buildCalendarQueries(options: CalendarUnifiedOptions = {}) {
  return [calendarGet, buildCalendarUnifiedRangeQuery(options), calendarSlots, ...calendarConnectionQueries];
}

export const calendarCommands = [calendarHoursSave, calendarEventAdd, calendarEventCancel, ...calendarConnectionCommands];
export const calendarQueries = buildCalendarQueries();
