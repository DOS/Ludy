// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (#13243) real-Postgres product-flow tests:
// (Security isolation, ADR-0037 owner-only privacy, HR peer privacy, and social channel_access
//  are pinned in apps/kernel/test/invariant/calendar-unified-range.db.test.ts.)
// - Range bounds (>42 days rejected) and IANA timezone validation
// - O(N) deduplication (crm_bookings, notes.todo, calendar_agenda + meeting + external_busy + write-back link, hr interview)
// - 'declined' RSVP exclusion without busy-block fallback
// - Uncovered busy-block preservation (sync gap / >45d out)
// - Active vs cancelled HR interview event semantics
// - Published social post uses published_at rather than stale scheduled_at
// - Vietnam statutory + org holiday overrides mapping
// - Disabled modules (LUDY_MODULES / apps_off)
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  MODULE_IDS,
  zonedDate,
  zonedInstant,
  type CalendarFindOpenSlotsResult,
  type CalendarUnifiedRangeInput,
  type CalendarUnifiedRangeResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { socialQueries } from '@ludy/mod-social';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  calendarHolidayOverridesFor,
  calendarLayerProviders,
  managedCalendarEventsFor,
  readUnifiedCalendarRange,
} from '../src/calendar-layers.ts';
import { calendarVyScheduleAi, proposeCalendarSchedule } from '../src/calendar-vy-schedule-ai.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.unified_calendar' };
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;

suite('Unified Calendar Slice 1: calendar.unifiedRange (#13243)', () => {
  const dbName = `ludy_test_ucal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgA = '';
  let orgALegalEntityId = '';
  let runtime: Runtime;
  let kernelOnlyRuntime: Runtime;
  let worker: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const query = (
    who: string,
    input: CalendarUnifiedRangeInput,
    orgId = orgA,
    rt = runtime,
  ): Promise<CalendarUnifiedRangeResult> => readUnifiedCalendarRange(rt, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(() => null, (err: unknown) => (err as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);

    const allModules = [...MODULE_IDS];
    const managedCalendarEvents = managedCalendarEventsFor(allModules);
    const fullRegistry = {
      commands: [
        ...buildKernelCommands({ calendarManagedEvents: managedCalendarEvents }),
        ...meetingsCommands,
        ...notesCommands,
        ...crmCommands,
        ...hrCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          calendarLayers: calendarLayerProviders(allModules),
          calendarHolidayOverrides: calendarHolidayOverridesFor(allModules),
          calendarManagedEvents: managedCalendarEvents,
        }),
        ...meetingsQueries,
        ...notesQueries,
        ...crmQueries,
        ...hrQueries,
        ...financeQueries,
        ...socialQueries,
      ],
    };
    const readAuditKey = randomBytes(32);
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, readAuditKey }).register(fullRegistry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, readAuditKey }).register(fullRegistry);
    kernelOnlyRuntime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, readAuditKey }).register({
      commands: [...kernelCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          calendarLayers: calendarLayerProviders(['kernel']),
        }),
      ],
    });

    for (const key of ['owner', 'admin', 'lan', 'viewer']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'ucal',
        subject: key,
        email: `${key}@ucal.test`,
        name: key,
      });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong Ty Lich A')).orgId;
    orgALegalEntityId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgA],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.lan, users.viewer],
    );
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_social.post_variant WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_social.post WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_crm.booking WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_crm.event_type WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_notes.todo WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.interview_booking_link WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.candidate WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.job_opening WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event_link WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event_attendee WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.availability_rule WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.org_holiday_override WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.payroll_employee WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.department WHERE org_id = $1', [orgA]);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgA]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('validates range bounds (>42 days rejected) and IANA timezone', async () => {
    const base = Date.now();
    const from = new Date(base).toISOString();
    const tooFar = new Date(base + 43 * DAY_MS).toISOString();
    expect(await refuses(query('lan', { from, to: tooFar, timeZone: 'Asia/Ho_Chi_Minh' }))).toBe('VALIDATION');
    expect(
      await refuses(query('lan', { from, to: new Date(base + 7 * DAY_MS).toISOString(), timeZone: 'Not/A_Zone' })),
    ).toBe('VALIDATION');
  });

  it('deduplicates todo, booking, write-back link, agenda+meeting, declined exclusion, and preserves uncovered busy blocks', async () => {
    const nowMs = Date.now();
    const slotStart = new Date(nowMs + 3 * 3_600_000);
    const slotEnd = new Date(nowMs + 4 * 3_600_000);
    const slotDueOn = zonedDate('Asia/Ho_Chi_Minh', slotStart.getTime());
    const rangeFrom = new Date(nowMs - DAY_MS).toISOString();
    const rangeTo = new Date(nowMs + 7 * DAY_MS).toISOString();

    // 1. Todo superseding calendar_event(kind='todo')
    const todoEvId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'todo', 'active', $3)`,
      [orgA, todoEvId, users.lan, slotStart, slotEnd],
    );
    await sqlAdmin(
      `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, status, due_on, due_at, duration_minutes, time_zone, sort_key, calendar_event_id)
       VALUES ($1, $2, $3, 'Focus Sprint', 'open', $4, $5, 60, 'Asia/Ho_Chi_Minh', '0002', $6)`,
      [orgA, randomUUID(), users.lan, slotDueOn, slotStart, todoEvId],
    );

    // 2. CRM booking superseding calendar_event(kind='booking')
    const bookingEvId = randomUUID();
    const eventTypeId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'booking', 'active', 'Raw Booking Block', $3)`,
      [orgA, bookingEvId, users.lan, slotStart, slotEnd],
    );
    await sqlAdmin(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
       VALUES ($1, $2, 'tu-van', 'Tu van 1-1', 60, $3, $3)`,
      [orgA, eventTypeId, users.lan],
    );
    await sqlAdmin(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, status, starts_at, ends_at, time_zone, visitor_name, email, calendar_event_id)
       VALUES ($1, $2, $3, 'confirmed', $4, $5, 'Asia/Ho_Chi_Minh', 'Khach Hang A', 'khach@example.test', $6)`,
      [orgA, randomUUID(), eventTypeId, slotStart, slotEnd, bookingEvId],
    );

    // 3. Google connection with active agenda linked to meeting + declined agenda + write-back echo + uncovered busy block
    const connId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'lan-dedup@gmail.test', 'Lan Google', $4, true)`,
      [orgA, connId, users.lan, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event_link (org_id, id, connection_id, event_id, user_id, external_id, state, synced_hash)
       VALUES ($1, $2, $3, $4, $5, 'g-writeback-todo-1', 'written', 'hash-wb')`,
      [orgA, randomUUID(), connId, todoEvId, users.lan],
    );

    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Weekly Sync Recorded', 'vi', $4, $5, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgA, meetingId, users.lan, slotStart, slotEnd],
    );
    const declinedStart = new Date(nowMs + 5 * 3_600_000);
    const declinedEnd = new Date(nowMs + 6 * 3_600_000);
    // All-day busy event on a future Vietnam date: stored as UTC date-only midnights in calendar_agenda,
    // while Google FreeBusy stores local Asia/Ho_Chi_Minh midnights (00:00+07:00 .. next 00:00+07:00).
    const allDayDate = new Date(nowMs + 2 * DAY_MS);
    const allDayYmd = allDayDate.toISOString().slice(0, 10);
    const allDayNextYmd = new Date(allDayDate.getTime() + DAY_MS).toISOString().slice(0, 10);
    const allDayBusyLocalStart = new Date(`${allDayYmd}T00:00:00+07:00`);
    const allDayBusyLocalEnd = new Date(`${allDayNextYmd}T00:00:00+07:00`);
    await worker.execute(
      'meetings.agenda.replace',
      {
        connectionId: connId,
        from: rangeFrom,
        events: [
          {
            id: 'g-linked-1',
            title: 'Weekly Sync Calendar',
            startsAt: slotStart.toISOString(),
            endsAt: slotEnd.toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/aaa-bbbb-ccc',
            invitees: 3,
            allDay: false,
            rsvpStatus: 'accepted',
          },
          {
            id: 'g-writeback-todo-1',
            title: 'Focus Sprint (Echo)',
            startsAt: slotStart.toISOString(),
            endsAt: slotEnd.toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 0,
            allDay: false,
            rsvpStatus: 'accepted',
          },
          {
            id: 'g-declined-1',
            title: 'Declined Standup',
            startsAt: declinedStart.toISOString(),
            endsAt: declinedEnd.toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 4,
            allDay: false,
            rsvpStatus: 'declined',
          },
          {
            id: 'g-allday-busy-1',
            title: 'Company Offsite (All Day)',
            startsAt: `${allDayYmd}T00:00:00.000Z`,
            endsAt: `${allDayNextYmd}T00:00:00.000Z`,
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 2,
            allDay: true,
            rsvpStatus: 'accepted',
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA },
    );
    await sqlAdmin(
      `UPDATE ludy_meetings.calendar_agenda SET meeting_id = $1 WHERE org_id = $2 AND external_id = 'g-linked-1'`,
      [meetingId, orgA],
    );

    // Raw external busy blocks using realistic start-end keys: three covered by agenda/declined/all-day, one uncovered inside 45d
    const uncoveredStart = new Date(nowMs + 8 * 3_600_000);
    const uncoveredEnd = new Date(nowMs + 9 * 3_600_000);
    const uncoveredEvId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, source_id, external_id, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'google', 'active', $6, 'fb-slot', $3),
         ($1, $7, $3, $8, $9, 'Asia/Ho_Chi_Minh', 'google', 'active', $6, 'fb-declined', $3),
         ($1, $10, $3, $11, $12, 'Asia/Ho_Chi_Minh', 'google', 'active', $6, 'fb-uncovered', $3),
         ($1, $13, $3, $14, $15, 'Asia/Ho_Chi_Minh', 'google', 'active', $6, 'fb-allday-vn', $3)`,
      [
        orgA,
        randomUUID(),
        users.lan,
        slotStart,
        slotEnd,
        connId,
        randomUUID(),
        declinedStart,
        declinedEnd,
        uncoveredEvId,
        uncoveredStart,
        uncoveredEnd,
        randomUUID(),
        allDayBusyLocalStart,
        allDayBusyLocalEnd,
      ],
    );

    const res = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'my_tasks', 'meetings', 'crm_bookings'],
    });

    // Todo superseded calendar_event(kind='todo') and write-back echo suppressed
    expect(res.items.filter((i) => i.source === 'todo')).toHaveLength(1);
    expect(res.items.some((i) => i.id === `ev:${todoEvId}`)).toBe(false);
    expect(res.items.some((i) => i.title.includes('(Echo)'))).toBe(false);

    // Booking superseded calendar_event(kind='booking')
    expect(res.items.filter((i) => i.source === 'crm_booking')).toHaveLength(1);
    expect(res.items.some((i) => i.id === `ev:${bookingEvId}`)).toBe(false);

    // Agenda merged with linked meeting + all-day event (no duplicate meeting row, covered busy blocks suppressed
    // including local-midnight VN busy block for the all-day event)
    expect(res.items.filter((i) => i.source === 'external_agenda')).toHaveLength(2);
    expect(res.items.some((i) => i.title === 'Company Offsite (All Day)' && i.allDay === true)).toBe(true);
    expect(res.items.filter((i) => i.source === 'meeting')).toHaveLength(0);

    // Declined event excluded AND did not fall back to external_busy; uncovered busy block preserved!
    expect(res.items.some((i) => i.title === 'Declined Standup')).toBe(false);
    expect(res.items.filter((i) => i.source === 'external_busy').map((i) => i.id)).toEqual([`ev:${uncoveredEvId}`]);

    // 4. >45-day external busy block falls back cleanly into my_calendar
    const farStart = new Date(nowMs + 50 * DAY_MS);
    const farEnd = new Date(nowMs + 50 * DAY_MS + 3_600_000);
    const farEvId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, source_id, external_id, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'google', 'active', $6, 'g-far-50d', $3)`,
      [orgA, farEvId, users.lan, farStart, farEnd, connId],
    );
    const farRes = await query('lan', {
      from: new Date(nowMs + 48 * DAY_MS).toISOString(),
      to: new Date(nowMs + 55 * DAY_MS).toISOString(),
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'meetings'],
    });
    expect(farRes.items.some((i) => i.id === `ev:${farEvId}` && i.source === 'external_busy')).toBe(true);
  });

  it('maps holidays, deduplicates active HR interviews while excluding cancelled ones, uses published_at for published social posts, and respects disabled modules', async () => {
    const rangeFrom = new Date(Date.now() - DAY_MS).toISOString();
    const rangeTo = new Date(Date.now() + 7 * DAY_MS).toISOString();

    // Org holiday override + statutory holiday mapping on Jan 1-3
    await sqlAdmin(
      `INSERT INTO ludy_hr.org_holiday_override (org_id, id, legal_entity_id, override_date, kind, label, created_by)
       VALUES ($1, $2, $3, '2027-01-02', 'holiday', 'Nghi cong ty dau nam', $4)`,
      [orgA, randomUUID(), orgALegalEntityId, users.owner],
    );
    const holidayRes = await query('owner', {
      from: '2026-12-31T17:00:00.000Z',
      to: '2027-01-05T17:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(holidayRes.holidays.some((h) => h.date === '2027-01-01' && h.kind === 'public_holiday')).toBe(true);
    expect(holidayRes.holidays.some((h) => h.date === '2027-01-02' && h.kind === 'company_holiday')).toBe(true);

    // Recruiting interviews: active linked calendar_event is shown & superseded; cancelled linked event is excluded
    const ivEvId = randomUUID();
    const cancelledIvEvId = randomUUID();
    const openingId = randomUUID();
    const cancelledOpeningId = randomUUID();
    const ivStart = new Date(Date.now() + 4 * 3_600_000);
    const ivEnd = new Date(Date.now() + 5 * 3_600_000);
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, created_by, cancelled_at)
       VALUES
         ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'active', 'Raw Interview Block', $3, NULL),
         ($1, $6, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'cancelled', 'Cancelled Interview Block', $3, NOW())`,
      [orgA, ivEvId, users.owner, ivStart, ivEnd, cancelledIvEvId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, created_by)
       VALUES
         ($1, $2, $3, 'Backend Engineer', $4),
         ($1, $5, $3, 'Cancelled Role', $4)`,
      [orgA, openingId, orgALegalEntityId, users.owner, cancelledOpeningId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, interview_event_id, interview_starts_at, interview_ends_at, created_by)
       VALUES
         ($1, $2, $3, $4, 'Candidate Active', $5, $6, $7, $8),
         ($1, $9, $3, $10, 'Candidate Cancelled', $11, $6, $7, $8)`,
      [
        orgA,
        randomUUID(),
        orgALegalEntityId,
        openingId,
        ivEvId,
        ivStart,
        ivEnd,
        users.owner,
        randomUUID(),
        cancelledOpeningId,
        cancelledIvEvId,
      ],
    );

    const ownerRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'hr_events'],
    });
    expect(ownerRes.items.some((i) => i.source === 'hr_interview' && i.title.includes('Backend Engineer'))).toBe(true);
    expect(ownerRes.items.some((i) => i.title.includes('Cancelled Role'))).toBe(false);
    expect(ownerRes.items.some((i) => i.id === `ev:${ivEvId}`)).toBe(false);

    // Even when hr_events layer is turned off, the HR-managed interview event stays non-editable and refuses direct edits
    const myCalOnlyRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(myCalOnlyRes.items.find((i) => i.id === `ev:${ivEvId}`)?.editable).toBe(false);
    await expect(
      runtime.execute(
        'kernel.calendar.event.update',
        { eventId: ivEvId, title: 'Hijacked Interview' },
        { actor: asUser('owner'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_IS_MANAGED' });

    // Published social post scheduled before rangeFrom but published inside [rangeFrom, rangeTo] uses published_at
    const chId = randomUUID();
    const postId = randomUUID();
    const oldScheduled = new Date(Date.now() - 5 * DAY_MS);
    const actualPublished = new Date(Date.now() + 2 * 3_600_000);
    const contentHash = `sha256:${'c'.repeat(64)}`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook', 'fb-late-pub', 'Main Page', 'active', $3)`,
      [orgA, chId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_social.post (org_id, id, title, body, time_zone, author_user_id)
       VALUES ($1, $2, 'Late Published Post', 'Body', 'Asia/Ho_Chi_Minh', $3)`,
      [orgA, postId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_social.post_variant (org_id, id, post_id, channel_connection_id, provider, status, title, body, content_hash, scheduled_at, published_at)
       VALUES ($1, $2, $3, $4, 'facebook', 'published', 'Late Published Post', 'Body', $7, $5, $6)`,
      [orgA, randomUUID(), postId, chId, oldScheduled, actualPublished, contentHash],
    );
    const socialRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['social_posts'],
    });
    const pubItem = socialRes.items.find((i) => i.title === 'Late Published Post');
    expect(pubItem).toBeDefined();
    expect(pubItem?.startsAt).toBe(actualPublished.toISOString());

    // Kernel-only runtime (no module providers registered) returns available: false cleanly
    const kernelOnlyRes = await query(
      'lan',
      {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar', 'meetings', 'crm_bookings', 'hr_events', 'finance_tax', 'social_posts'],
      },
      orgA,
      kernelOnlyRuntime,
    );
    expect(kernelOnlyRes.layerMeta.my_calendar.available).toBe(true);
    expect(kernelOnlyRes.layerMeta.meetings.available).toBe(false);
    expect(kernelOnlyRes.layerMeta.crm_bookings.available).toBe(false);
    expect(kernelOnlyRes.layerMeta.hr_events.available).toBe(false);
    expect(kernelOnlyRes.layerMeta.finance_tax.available).toBe(false);
    expect(kernelOnlyRes.layerMeta.social_posts.available).toBe(false);

    // tenant.apps_off disables HR layer at runtime without error
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[] WHERE org_id = $1`, [orgA]);
    const appsOffRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(appsOffRes.layerMeta.hr_events.available).toBe(false);
    expect(appsOffRes.items).toEqual([]);
  });

  it('exposes Slice 2 internal event metadata, attendees, editable flag, and inline RSVP state in unifiedRange (#13257)', async () => {
    const startMs = Date.now() + 3 * 3_600_000;
    const endMs = startMs + 3_600_000;
    const rangeFrom = new Date(startMs - DAY_MS).toISOString();
    const rangeTo = new Date(endMs + DAY_MS).toISOString();

    const created = await runtime.execute<{ id: string }>(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Sprint Planning Internal',
        kind: 'manual',
        allDay: false,
        joinUrl: 'https://meet.google.com/xyz-abcd-efg',
        syncExternal: true,
        attendeeUserIds: [users.lan],
      },
      { actor: asUser('owner'), orgId: orgA },
    );

    // Organizer sees editable=true, joinUrl, syncExternal, attendees, myRsvpStatus=null
    const ownerRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    const ownerItem = ownerRes.items.find((i) => i.id === `ev:${created.id}`);
    expect(ownerItem).toMatchObject({
      title: 'Sprint Planning Internal',
      allDay: false,
      joinUrl: 'https://meet.google.com/xyz-abcd-efg',
      syncExternal: true,
      editable: true,
      myRsvpStatus: null,
    });
    expect(ownerItem?.attendees).toEqual([
      { userId: users.lan, displayName: 'lan', rsvpStatus: 'pending' },
    ]);

    // Invited attendee sees the event with editable=false, myRsvpStatus='pending', rsvpStatus='needs_action'
    const lanBefore = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    const lanItemBefore = lanBefore.items.find((i) => i.id === `ev:${created.id}`);
    expect(lanItemBefore).toMatchObject({
      title: 'Sprint Planning Internal',
      editable: false,
      myRsvpStatus: 'pending',
      rsvpStatus: 'needs_action',
      status: 'needs_action',
    });

    // Uninvited peer (admin) does NOT see the event on their personal my_calendar layer
    const adminRes = await query('admin', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(adminRes.items.some((i) => i.id === `ev:${created.id}`)).toBe(false);

    // After Lan RSVPs accepted, both Lan and organizer see updated status
    await runtime.execute(
      'kernel.calendar.event.rsvp',
      { eventId: created.id, rsvpStatus: 'accepted' },
      { actor: asUser('lan'), orgId: orgA },
    );
    const lanAfter = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(lanAfter.items.find((i) => i.id === `ev:${created.id}`)).toMatchObject({
      myRsvpStatus: 'accepted',
      rsvpStatus: 'accepted',
      status: 'confirmed',
    });
    const ownerAfter = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(ownerAfter.items.find((i) => i.id === `ev:${created.id}`)?.attendees).toEqual([
      { userId: users.lan, displayName: 'lan', rsvpStatus: 'accepted' },
    ]);

    // After Lan declines, the event stays visible muted (declined) so Lan can change RSVP in-place,
    // while organizer also sees 'declined'.
    await runtime.execute(
      'kernel.calendar.event.rsvp',
      { eventId: created.id, rsvpStatus: 'declined' },
      { actor: asUser('lan'), orgId: orgA },
    );
    const lanDeclined = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(lanDeclined.items.find((i) => i.id === `ev:${created.id}`)).toMatchObject({
      myRsvpStatus: 'declined',
      rsvpStatus: 'declined',
      editable: false,
    });
    const ownerAfterDecline = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(ownerAfterDecline.items.find((i) => i.id === `ev:${created.id}`)?.attendees).toEqual([
      { userId: users.lan, displayName: 'lan', rsvpStatus: 'declined' },
    ]);

    // Plain member interviewer on an HR interview event sees editable=false on my_calendar AND cannot edit via update
    // even though ludy_hr.candidate is owner/admin RLS-gated (enforced via ludy_hr.managed_interview_event_ids).
    const memberIvEvId = randomUUID();
    const memberOpeningId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'active', 'Interviewer Slot', $6)`,
      [orgA, memberIvEvId, users.lan, new Date(startMs), new Date(endMs), users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, created_by)
       VALUES ($1, $2, $3, 'Frontend Engineer', $4)`,
      [orgA, memberOpeningId, orgALegalEntityId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, interview_event_id, interview_starts_at, interview_ends_at, created_by)
       VALUES ($1, $2, $3, $4, 'Candidate Member Interviewer', $5, $6, $7, $8)`,
      [
        orgA,
        randomUUID(),
        orgALegalEntityId,
        memberOpeningId,
        memberIvEvId,
        new Date(startMs),
        new Date(endMs),
        users.owner,
      ],
    );
    const lanManagedView = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(lanManagedView.items.find((i) => i.id === `ev:${memberIvEvId}`)).toMatchObject({
      editable: false,
    });
    expect(
      await refuses(
        runtime.execute(
          'kernel.calendar.event.update',
          { eventId: memberIvEvId, title: 'Mutated Interview' },
          { actor: asUser('lan'), orgId: orgA },
        ),
      ),
    ).toBe('CALENDAR_EVENT_IS_MANAGED');

    // HR interview self-booking rejects slots overlapped by an accepted internal invite across
    // hr.recruiting.interview_booking.create, public_interview_booking_view, and public_interview_booking_consume.
    const selfBookCandId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage, created_by)
       VALUES ($1, $2, $3, $4, 'Candidate SelfBook', 'screening', $5)`,
      [orgA, selfBookCandId, orgALegalEntityId, memberOpeningId, users.owner],
    );
    const slotAStart = new Date(Date.now() + 26 * 3_600_000).toISOString();
    const slotAEnd = new Date(Date.now() + 27 * 3_600_000).toISOString();
    const slotBStart = new Date(Date.now() + 28 * 3_600_000).toISOString();
    const slotBEnd = new Date(Date.now() + 29 * 3_600_000).toISOString();
    const slotCStart = new Date(Date.now() + 30 * 3_600_000).toISOString();
    const slotCEnd = new Date(Date.now() + 31 * 3_600_000).toISOString();
    const createdLink = await runtime.execute<{ token: string }>(
      'hr.recruiting.interview_booking.create',
      {
        candidateId: selfBookCandId,
        interviewerUserId: users.lan,
        timeZone: 'Asia/Ho_Chi_Minh',
        expiresInHours: 48,
        slots: [
          { startIso: slotAStart, endIso: slotAEnd },
          { startIso: slotBStart, endIso: slotBEnd },
          { startIso: slotCStart, endIso: slotCEnd },
        ],
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    // Owner invites Lan to an internal event overlapping slotA and Lan accepts AFTER the booking link was issued
    const overlapInvite = await runtime.execute<{ id: string }>(
      'kernel.calendar.event.add',
      {
        startsAt: slotAStart,
        endsAt: slotAEnd,
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Internal Sync Blocking Slot A',
        kind: 'manual',
        attendeeUserIds: [users.lan],
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute(
      'kernel.calendar.event.rsvp',
      { eventId: overlapInvite.id, rsvpStatus: 'accepted' },
      { actor: asUser('lan'), orgId: orgA },
    );
    const linkTokenHash = createHash('sha256').update(createdLink.token).digest('hex');
    const viewRow = await pools[0]!.query<{ view: { slots: Array<{ startIso: string; endIso: string }> } | null }>(
      `SELECT ludy_hr.public_interview_booking_view($1) AS view`,
      [linkTokenHash],
    );
    expect(viewRow.rows[0]?.view?.slots).toEqual([
      { startIso: slotBStart, endIso: slotBEnd },
      { startIso: slotCStart, endIso: slotCEnd },
    ]);
    const consumeRow = await pools[0]!.query<{ out: { status: string; code?: string } }>(
      `SELECT ludy_hr.public_interview_booking_consume($1, $2::timestamptz, $3::timestamptz) AS out`,
      [linkTokenHash, slotAStart, slotAEnd],
    );
    expect(consumeRow.rows[0]?.out).toMatchObject({ status: 'error', code: 'HR_INTERVIEW_SLOT_TAKEN' });
    // Creating a new link on an already-accepted invite slot is also refused immediately
    expect(
      await refuses(
        runtime.execute(
          'hr.recruiting.interview_booking.create',
          {
            candidateId: selfBookCandId,
            interviewerUserId: users.lan,
            timeZone: 'Asia/Ho_Chi_Minh',
            expiresInHours: 48,
            slots: [
              { startIso: slotAStart, endIso: slotAEnd },
              { startIso: slotBStart, endIso: slotBEnd },
              { startIso: slotCStart, endIso: slotCEnd },
            ],
          },
          { actor: asUser('owner'), orgId: orgA },
        ),
      ),
    ).toBe('HR_INTERVIEW_SLOT_TAKEN');
  });

  it('finds shared open slots deterministically with AI off, respects working hours/holidays/OOO, and supports metered Vy proposals (#13333)', async () => {
    // Pick a dynamic future Monday-Sunday week (>= 14 days from now) so minNoticeMin never trims slots and the test never rots.
    const tz = 'Asia/Ho_Chi_Minh';
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const formatUtcYmd = (d: Date) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const anchor = new Date(Date.now() + 14 * DAY_MS);
    anchor.setUTCHours(12, 0, 0, 0);
    const daysToMonday = (8 - anchor.getUTCDay()) % 7 || 7;
    const monDate = new Date(anchor.getTime() + daysToMonday * DAY_MS);
    const addDaysYmd = (base: Date, offset: number) => formatUtcYmd(new Date(base.getTime() + offset * DAY_MS));
    const monYmd = addDaysYmd(monDate, 0); // Monday
    const tueYmd = addDaysYmd(monDate, 1); // Tuesday (marked holiday override)
    const wedYmd = addDaysYmd(monDate, 2); // Wednesday (Lan approved OOO)
    const satYmd = addDaysYmd(monDate, 5); // Saturday (marked compensatory_workday)
    const sunYmd = addDaysYmd(monDate, 6); // Sunday (end exclusive)
    const wedMonth = wedYmd.slice(0, 7);
    const fromIso = new Date(zonedInstant(tz, monYmd, 0)).toISOString();
    const toIso = new Date(zonedInstant(tz, sunYmd, 0)).toISOString();

    // 1. Without teammateUserIds, unifiedRange omits teammates (zero extra teammate busy queries).
    const baseRange = await query('owner', {
      from: fromIso,
      to: toIso,
      timeZone: tz,
      layers: ['my_calendar'],
    });
    expect(baseRange.teammates).toBeUndefined();

    // 2. Set custom working hours: owner works 08:00-17:00 Mon-Fri; Lan works 10:00-16:00 Mon-Fri (intersection: 10:00-16:00).
    await runtime.execute(
      'kernel.calendar.hours.save',
      {
        timeZone: tz,
        windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 8 * 60, end: 17 * 60 })),
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute(
      'kernel.calendar.hours.save',
      {
        timeZone: tz,
        windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 10 * 60, end: 16 * 60 })),
      },
      { actor: asUser('lan'), orgId: orgA },
    );

    // 3. Seed owner overlapping events on Monday 10:00-11:00 and 10:30-11:30 (conflict!), plus Lan busy 11:00-12:00.
    const ownerEv1 = await runtime.execute<{ id: string }>(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(zonedInstant(tz, monYmd, 10 * 60)).toISOString(),
        endsAt: new Date(zonedInstant(tz, monYmd, 11 * 60)).toISOString(),
        timeZone: tz,
        title: 'Owner Weekly Sync',
        kind: 'manual',
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(zonedInstant(tz, monYmd, 10 * 60 + 30)).toISOString(),
        endsAt: new Date(zonedInstant(tz, monYmd, 11 * 60 + 30)).toISOString(),
        timeZone: tz,
        title: 'Owner Overlapping Call',
        kind: 'manual',
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(zonedInstant(tz, monYmd, 11 * 60)).toISOString(),
        endsAt: new Date(zonedInstant(tz, monYmd, 12 * 60)).toISOString(),
        timeZone: tz,
        title: 'Lan Private Focus',
        kind: 'manual',
      },
      { actor: asUser('lan'), orgId: orgA },
    );

    // 4. Add HR holiday overrides: Tuesday holiday, Saturday compensatory_workday, and Lan approved leave on Wednesday.
    await sqlAdmin(
      `INSERT INTO ludy_hr.org_holiday_override (org_id, id, legal_entity_id, override_date, kind, label, created_by)
       VALUES
         ($1, $2, $3, $4, 'holiday', 'Company Off Day', $6),
         ($1, $5, $3, $7, 'compensatory_workday', 'Saturday Make-up Day', $6)`,
      [orgA, randomUUID(), orgALegalEntityId, tueYmd, randomUUID(), users.owner, satYmd],
    );
    const deptId = randomUUID();
    const lanEmpId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, created_by)
       VALUES ($1, $2, $3, 'Product', 'PRD', $4)`,
      [orgA, deptId, orgALegalEntityId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, user_id, department_id, created_by)
       VALUES ($1, $2, $3, 'Lan', 'active', $4, $5, $6)`,
      [orgA, lanEmpId, orgALegalEntityId, users.lan, deptId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request (org_id, id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $8, $6, $6, 'annual_leave', '1.0', 'approved', 'Family trip', $7)`,
      [orgA, randomUUID(), orgALegalEntityId, lanEmpId, deptId, wedYmd, users.lan, wedMonth],
    );

    // 5. Run deterministic kernel.calendar.find_open_slots (zero AI involved).
    const open = await runtime.query<CalendarFindOpenSlotsResult>(
      'kernel.calendar.find_open_slots',
      {
        from: fromIso,
        to: toIso,
        timeZone: tz,
        userIds: [users.lan!],
        durationMin: 60,
        limit: 30,
        legalEntityId: orgALegalEntityId,
      },
      { actor: asUser('owner'), orgId: orgA },
    );

    expect(open.participantUserIds).toEqual([users.owner, users.lan]);
    expect(open.slots.length).toBeGreaterThan(0);
    // No slot on Tuesday (extra_holiday) or Wednesday (Lan approved OOO).
    expect(open.slots.some((s) => s.localDate === tueYmd)).toBe(false);
    expect(open.slots.some((s) => s.localDate === wedYmd)).toBe(false);
    // Monday slots start >= 12:00 (after owner's 10:00-11:30 and Lan's 11:00-12:00) and end <= 16:00 (Lan's hours).
    const monSlots = open.slots.filter((s) => s.localDate === monYmd);
    expect(monSlots.length).toBeGreaterThan(0);
    const monNoon = zonedInstant(tz, monYmd, 12 * 60);
    const monEnd = zonedInstant(tz, monYmd, 16 * 60);
    for (const slot of monSlots) {
      expect(Date.parse(slot.start)).toBeGreaterThanOrEqual(monNoon);
      expect(Date.parse(slot.end)).toBeLessThanOrEqual(monEnd);
    }
    // Caller conflict detected on Monday with editable: true.
    expect(open.conflicts.some((c) => c.eventId === ownerEv1.id && c.editable)).toBe(true);

    // Excluding ownerEv1 opens up an earlier Monday slot when owner queries alone.
    const openExcluding = await runtime.query<CalendarFindOpenSlotsResult>(
      'kernel.calendar.find_open_slots',
      {
        from: fromIso,
        to: toIso,
        timeZone: tz,
        durationMin: 60,
        limit: 30,
        excludeEventId: ownerEv1.id,
        legalEntityId: orgALegalEntityId,
      },
      { actor: asUser('owner'), orgId: orgA },
    );
    const mon930 = zonedInstant(tz, monYmd, 9 * 60 + 30);
    expect(openExcluding.slots.some((s) => s.localDate === monYmd && Date.parse(s.start) === mon930)).toBe(true);

    // 6. proposeCalendarSchedule returns ai: 'off' cleanly when AI reader is null.
    const offProposal = await proposeCalendarSchedule(
      calendarVyScheduleAi(null, new DraftBudget()),
      runtime,
      { from: fromIso, to: toIso, timeZone: tz, teammateUserIds: [users.lan!], durationMin: 60, locale: 'vi' },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(offProposal).toEqual({
      ai: 'off',
      proposedByAi: false,
      tainted: true,
      slotProposals: [],
      rescheduleProposals: [],
      preMeetingBriefs: [],
    });

    // 7. Viewer without vy.use and orgs under an active AI kill switch get ai: 'off' with ZERO model calls.
    let readerCalls = 0;
    const fakeReader = {
      vyCalendarSchedule: async (facts: { candidateSlots: readonly unknown[]; conflicts: readonly unknown[] }) => {
        readerCalls += 1;
        return {
          kind: 'ok' as const,
          proposals: {
            slotProposals:
              facts.candidateSlots.length > 0
                ? [
                    {
                      id: 'vy-slot:0',
                      kind: 'schedule_slot' as const,
                      start: open.slots[0]!.start,
                      end: open.slots[0]!.end,
                      attendeeUserIds: [users.lan!],
                      titleSuggestion: 'Hop dong bo du an',
                      reason: 'Khung gio sang ranh chung cho ca hai nguoi.',
                      requiresApproval: true as const,
                    },
                  ]
                : [],
            rescheduleProposals: [],
            preMeetingBriefs: [],
          },
        };
      },
    };

    const viewerProposal = await proposeCalendarSchedule(
      calendarVyScheduleAi(fakeReader, new DraftBudget()),
      runtime,
      { from: fromIso, to: toIso, timeZone: tz, durationMin: 60, locale: 'vi' },
      { actor: asUser('viewer'), orgId: orgA },
    );
    expect(viewerProposal.ai).toBe('off');
    expect(readerCalls).toBe(0);

    const ksId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
       VALUES ($1, $2, 'org', '*', 'test pause', $3)`,
      [orgA, ksId, users.owner],
    );
    const stoppedProposal = await proposeCalendarSchedule(
      calendarVyScheduleAi(fakeReader, new DraftBudget()),
      runtime,
      { from: fromIso, to: toIso, timeZone: tz, teammateUserIds: [users.lan!], durationMin: 60, locale: 'vi' },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(stoppedProposal.ai).toBe('off');
    expect(readerCalls).toBe(0);
    await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1`, [ksId, users.owner]);

    // 8. proposeCalendarSchedule returns grounded, approval-gated proposals when reader is active.
    const usedProposal = await proposeCalendarSchedule(
      calendarVyScheduleAi(fakeReader, new DraftBudget()),
      runtime,
      { from: fromIso, to: toIso, timeZone: tz, teammateUserIds: [users.lan!], durationMin: 60, locale: 'vi' },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(readerCalls).toBe(1);
    expect(usedProposal.ai).toBe('used');
    expect(usedProposal.proposedByAi).toBe(true);
    expect(usedProposal.tainted).toBe(true);
    expect(usedProposal.slotProposals).toHaveLength(1);
    expect(usedProposal.slotProposals[0]?.requiresApproval).toBe(true);
  });
});
