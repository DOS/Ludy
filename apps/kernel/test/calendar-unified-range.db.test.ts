// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (#13243) real-Postgres DB + RLS + deduplication + privacy tests:
// - Cross-org tenant isolation (org B sees zero items from org A)
// - ADR-0037 owner-only isolation for ludy_notes.todo and ludy_meetings.calendar_agenda
// - O(N) deduplication (crm_bookings, notes.todo, calendar_agenda + meeting + external_busy + write-back link, hr interview)
// - 'declined' RSVP exclusion without busy-block fallback
// - Uncovered busy-block preservation (sync gap / >45d out)
// - Audited HR peer privacy via top-level hr.team.leave_calendar.read (approved OOO dates only, zero reason/medical/BHXH; viewer & unlinked member unavailable)
// - Vietnam statutory + org holiday overrides mapping
// - Disabled modules (LUDY_MODULES / apps_off) and 42-day / IANA timezone bounds
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  MODULE_IDS,
  zonedDate,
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
import {
  calendarHolidayOverridesFor,
  calendarLayerProviders,
  readUnifiedCalendarRange,
} from '../src/calendar-layers.ts';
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
  let orgB = '';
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
    const fullRegistry = {
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands, ...crmCommands, ...hrCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          calendarLayers: calendarLayerProviders(allModules),
          calendarHolidayOverrides: calendarHolidayOverridesFor(allModules),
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

    for (const key of ['owner', 'admin', 'lan', 'nam', 'unlinked', 'viewer', 'orgBUser']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'ucal',
        subject: key,
        email: `${key}@ucal.test`,
        name: key,
      });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong Ty Lich A')).orgId;
    orgB = (await createOrg(runtime, asUser('orgBUser'), 'Cong Ty Lich B')).orgId;
    orgALegalEntityId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgA],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgA, users.admin, users.lan, users.nam, users.unlinked, users.viewer],
    );
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_crm.booking WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_crm.event_type WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_notes.todo WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event_link WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.org_holiday_override WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.payroll_employee WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.department WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.candidate WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.job_opening WHERE org_id = $1', [orgA]);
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

  it('enforces cross-org isolation and ADR-0037 owner-only privacy for todos and calendar_agenda', async () => {
    const startMs = Date.now() + 2 * 3_600_000;
    const endMs = startMs + 3_600_000;
    const startDueOn = zonedDate('Asia/Ho_Chi_Minh', startMs);
    const rangeFrom = new Date(startMs - DAY_MS).toISOString();
    const rangeTo = new Date(endMs + DAY_MS).toISOString();

    // Insert private todo for lan (due_on + due_at satisfies todo_due_at_needs_day)
    await sqlAdmin(
      `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, status, due_on, due_at, duration_minutes, time_zone, sort_key)
       VALUES ($1, $2, $3, 'Secret Lan Todo', 'open', $4, $5, 45, 'Asia/Ho_Chi_Minh', '0001')`,
      [orgA, randomUUID(), users.lan, startDueOn, new Date(startMs)],
    );

    // Insert Google connection + agenda row for lan via worker definer
    const connId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'lan@gmail.test', 'Lan Google', $4, true)`,
      [orgA, connId, users.lan, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
    );
    await worker.execute(
      'meetings.agenda.replace',
      {
        connectionId: connId,
        from: rangeFrom,
        events: [
          {
            id: 'g-secret-1',
            title: 'Lan Private Sync Call',
            startsAt: new Date(startMs).toISOString(),
            endsAt: new Date(endMs).toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/abc-defg-hij',
            invitees: 2,
            allDay: false,
            rsvpStatus: 'tentative',
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA },
    );

    // Lan sees both her private todo and her synced Google agenda event
    const lanRes = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'my_tasks', 'meetings'],
    });
    expect(lanRes.items.some((i) => i.title === 'Secret Lan Todo' && i.source === 'todo')).toBe(true);
    expect(
      lanRes.items.some(
        (i) => i.title === 'Lan Private Sync Call' && i.source === 'external_agenda' && i.rsvpStatus === 'tentative',
      ),
    ).toBe(true);

    // Owner, admin, and peer (nam) in Org A see ZERO of Lan's private todos or Google agenda rows
    for (const who of ['owner', 'admin', 'nam']) {
      const res = await query(who, {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar', 'my_tasks', 'meetings'],
      });
      expect(res.items.some((i) => i.title.includes('Secret Lan') || i.title.includes('Lan Private')), who).toBe(false);
    }

    // Org B user sees zero Org A items
    const orgBRes = await query(
      'orgBUser',
      {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar', 'my_tasks', 'meetings'],
      },
      orgB,
    );
    expect(orgBRes.items).toEqual([]);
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

  it('reuses audited hr.team.leave_calendar.read with strict peer privacy, deduplicates HR interviews without PII, maps holidays, and respects disabled modules', async () => {
    const today = new Date();
    const ymd = today.toISOString().slice(0, 10);
    const month = ymd.slice(0, 7);
    const rangeFrom = new Date(Date.now() - DAY_MS).toISOString();
    const rangeTo = new Date(Date.now() + 7 * DAY_MS).toISOString();

    const deptId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, created_by)
       VALUES ($1, $2, $3, 'Phong San Pham', 'PROD', $4)`,
      [orgA, deptId, orgALegalEntityId, users.owner],
    );

    const lanEmpId = randomUUID();
    const namEmpId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, user_id, department_id, created_by)
       VALUES
         ($1, $2, $3, 'Nguyen Thi Lan', 'active', $4, $5, $6),
         ($1, $7, $3, 'Tran Van Nam', 'active', $8, $5, $6)`,
      [orgA, lanEmpId, orgALegalEntityId, users.lan, deptId, users.owner, namEmpId, users.nam],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request (org_id, id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'sickness_bhxh', '1.0', 'approved', 'Confidential Medical Diagnosis', $8)`,
      [orgA, randomUUID(), orgALegalEntityId, lanEmpId, deptId, month, ymd, users.lan],
    );

    // Org holiday override + statutory holiday mapping on Jan 1-3
    await sqlAdmin(
      `INSERT INTO ludy_hr.org_holiday_override (org_id, id, legal_entity_id, override_date, kind, label, created_by)
       VALUES ($1, $2, $3, '2027-01-02', 'holiday', 'Nghi cong ty dau nam', $4)`,
      [orgA, randomUUID(), orgALegalEntityId, users.owner],
    );
    const holidayRes = await query('lan', {
      from: '2026-12-31T17:00:00.000Z',
      to: '2027-01-05T17:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
    });
    expect(holidayRes.holidays.some((h) => h.date === '2027-01-01' && h.kind === 'public_holiday')).toBe(true);
    expect(holidayRes.holidays.some((h) => h.date === '2027-01-02' && h.kind === 'company_holiday')).toBe(true);

    // Recruiting interview superseding calendar_event without leaking candidate PII
    const ivEvId = randomUUID();
    const openingId = randomUUID();
    const ivStart = new Date(Date.now() + 4 * 3_600_000);
    const ivEnd = new Date(Date.now() + 5 * 3_600_000);
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'active', 'Raw Interview Block', $3)`,
      [orgA, ivEvId, users.owner, ivStart, ivEnd],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, created_by)
       VALUES ($1, $2, $3, 'Backend Engineer', $4)`,
      [orgA, openingId, orgALegalEntityId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, interview_event_id, interview_starts_at, interview_ends_at, created_by)
       VALUES ($1, $2, $3, $4, 'Secret Candidate Name', $5, $6, $7, $8)`,
      [orgA, randomUUID(), orgALegalEntityId, openingId, ivEvId, ivStart, ivEnd, users.owner],
    );

    // Owner sees interview with opening title only (zero candidate PII) and calendar_event superseded
    const ownerRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'hr_events'],
    });
    expect(ownerRes.items.some((i) => i.source === 'hr_interview' && i.title.includes('Backend Engineer'))).toBe(true);
    expect(ownerRes.items.some((i) => i.source === 'hr_leave')).toBe(true);
    expect(ownerRes.items.some((i) => i.id === `ev:${ivEvId}`)).toBe(false);
    expect(JSON.stringify(ownerRes.items)).not.toContain('Secret Candidate Name');

    // Peer (nam) sees OOO date only, zero medical reason, and zero recruiting interviews
    const peerRes = await query('nam', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(peerRes.layerMeta.hr_events.available).toBe(true);
    expect(peerRes.items.some((i) => i.source === 'hr_leave')).toBe(true);
    expect(peerRes.items.some((i) => i.source === 'hr_interview')).toBe(false);
    expect(JSON.stringify(peerRes.items)).not.toContain('Confidential Medical Diagnosis');

    // Unlinked member (HR_SELF_NOT_LINKED) degrades gracefully to hr_events.available = false without failing calendar
    const unlinkedRes = await query('unlinked', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'hr_events'],
    });
    expect(unlinkedRes.layerMeta.my_calendar.available).toBe(true);
    expect(unlinkedRes.layerMeta.hr_events.available).toBe(false);

    // Viewer gets hr_events unavailable and zero items
    const viewerRes = await query('viewer', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(viewerRes.layerMeta.hr_events.available).toBe(false);
    expect(viewerRes.items).toEqual([]);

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
    const appsOffRes = await query('nam', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(appsOffRes.layerMeta.hr_events.available).toBe(false);
    expect(appsOffRes.items).toEqual([]);
  });
});
