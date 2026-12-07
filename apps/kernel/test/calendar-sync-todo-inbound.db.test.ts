// SPDX-License-Identifier: AGPL-3.0-only
// 2-way inbound external calendar reschedule & delete sync for personal timeblocked to-dos
// (Wave 15C Slice 3, #7086, Refs #7083, ADR-0037, ADR-0067) on PostgreSQL 17:
// - ludy_notes.todo_calendar_inbound_reconcile is strictly ludy_worker-only, gated on system context,
//   Notes app, active Google/Microsoft connection with write_back_todos + read_events + scopes,
//   active editor member, and an active written calendar_event_link;
// - inbound reschedule moves ludy_notes.todo.due_at, due_on, duration_minutes (clamped 15..480),
//   and ludy_kernel.calendar_event while preserving title IS NULL (ADR-0037);
// - inbound delete/cancel clears the timeblock without deleting the to-do and marks the link removed;
// - synced_hash loop prevention ensures zero redundant outbound writes on subsequent sync passes;
// - guardrails: write_back_todos = false, read_events = false, provider errors, truncated responses,
//   out-of-window events, and CalDAV connections never falsely modify or delete to-do timeblocks.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CalendarAdapter, CalendarAgendaEvent, CalendarEventsResult, CalendarWriteResult } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  TODO_WRITEBACK_GENERIC_SUMMARY,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  writeBackEventId,
} from '@ludy/kernel';
import {
  CALDAV_WRITE_SCOPE,
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  GOOGLE_CALENDAR_EVENTS_SCOPE,
  MICROSOFT_CALENDAR_READ_SCOPE,
  MICROSOFT_CALENDAR_WRITE_SCOPE,
  addTodoLocalDays,
  calendarBinding,
  isVietnamHoliday,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type TodoSummary,
  type TodoTimeblocked,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { runCalendarSync } from '../src/calendar-sync.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const suite = ADMIN ? describe : describe.skip;

function nextWorkday(offsetDays = 2): string {
  let date = zonedDate(VN, Date.now() + offsetDays * DAY_MS);
  while (weekdayOf(date) > 5 || isVietnamHoliday(date)) {
    date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY_MS);
  }
  return date;
}

const atIso = (day: string, minute: number) => new Date(zonedInstant(VN, day, minute)).toISOString();

function agendaEvent(
  id: string,
  startsAt: string,
  endsAt: string,
  extra: Partial<CalendarAgendaEvent> = {},
): CalendarAgendaEvent {
  return {
    id,
    title: 'External renamed title that must never leak',
    startsAt,
    endsAt,
    timeZone: 'UTC',
    joinUrl: null,
    invitees: 0,
    series: null,
    ...extra,
  };
}

suite('2-way inbound external calendar sync for timeblocked to-dos on PostgreSQL (#7086)', () => {
  const dbName = `ludy_test_todo_inbound_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function org() {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) =>
      upsertIdentity(appDb, {
        issuer: 'todo-inbound',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@todoinbound.test`,
        name: null,
      });
    const owner = await person('owner');
    const member = await person('member');
    const other = await person('other');
    const { orgId } = await createOrg(api, asUser(owner), `Đồng bộ lịch 2 chiều ${tag}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, other],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}) => api.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) => api.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, owner, member, other, exec, query };
  }

  type Org = Awaited<ReturnType<typeof org>>;

  async function connectProvider(
    o: Org,
    userId: string,
    provider: 'google' | 'microsoft' | 'caldav',
    scopes: string[],
  ): Promise<{ connectionId: string }> {
    const account = `${randomUUID().slice(0, 8)}@${provider}.test`;
    const secret =
      provider === 'caldav'
        ? JSON.stringify({ url: `https://cal.example.test/dav/${account}/`, username: account, password: 'app-password-test' })
        : JSON.stringify({ accessToken: `access-${account}`, refreshToken: `refresh-${account}` });
    const sealed = vault.seal(secret, calendarBinding(o.orgId, provider, account));
    const done = await o.exec<{ connectionId: string }>(userId, 'kernel.calendar.connect', {
      provider,
      externalAccount: account,
      displayName: `${provider}: ${account}`,
      scopes,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    return { connectionId: done.connectionId };
  }

  function makeAdapter(
    provider: 'google' | 'microsoft' | 'caldav',
    getEvents: () => CalendarEventsResult,
  ) {
    const writes: Array<{ externalId: string; summary: string; startsAt: string; endsAt: string }> = [];
    const removes: string[] = [];
    let eventCalls = 0;
    const adapter: CalendarAdapter = {
      provider,
      oauthProvider: provider === 'google' ? 'google_calendar' : provider === 'microsoft' ? 'microsoft_calendar' : 'caldav',
      pkce: provider !== 'caldav',
      authorizeUrl: () => 'https://example.test/auth',
      exchange: async () => {
        throw new Error('not used');
      },
      refresh: async () => ({ secret: JSON.stringify({ accessToken: 'a2', refreshToken: 'r1' }), expiresAt: new Date(Date.now() + 3_600_000) }),
      busy: async () => ({ busy: [] }),
      writeEvent: async (_secret, event): Promise<CalendarWriteResult> => {
        writes.push({ externalId: event.externalId, summary: event.summary, startsAt: event.startsAt, endsAt: event.endsAt });
        return { ok: true };
      },
      removeEvent: async (_secret, externalId): Promise<CalendarWriteResult> => {
        removes.push(externalId);
        return { ok: true };
      },
      revoke: async () => ({ revoked: true }),
      events: async () => {
        eventCalls += 1;
        return getEvents();
      },
    };
    return { adapter, writes, removes, getEventCalls: () => eventCalls };
  }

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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    const defs = {
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces ludy_worker-only EXECUTE privilege and system-context / role / app gates on todo_calendar_inbound_reconcile', async () => {
    const o = await org();
    const day = nextWorkday(2);
    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc riêng bảo mật' });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });
    const conn = await connectProvider(o, o.member, 'google', [
      'https://www.googleapis.com/auth/calendar.freebusy',
      GOOGLE_CALENDAR_EVENTS_SCOPE,
      GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
    ]);

    // 1. Only ludy_worker holds EXECUTE.
    const privs = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role
           FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']) r
          WHERE has_function_privilege(r, 'ludy_notes.todo_calendar_inbound_reconcile(uuid,uuid,uuid,text,timestamptz,integer,timestamptz)', 'EXECUTE')`,
      ),
    );
    expect(privs.rows.map((r) => r.role)).toEqual(['ludy_worker']);

    // 2. ludy_app is refused EXECUTE.
    await expect(
      appPool.query(
        'SELECT * FROM ludy_notes.todo_calendar_inbound_reconcile($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::integer, now())',
        [o.orgId, conn.connectionId, tb.calendarEventId, 'reschedule', atIso(day, 600), 60],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 3. ludy_worker without system context is refused.
    await expect(
      workerPool.query(
        'SELECT * FROM ludy_notes.todo_calendar_inbound_reconcile($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::integer, now())',
        [o.orgId, conn.connectionId, tb.calendarEventId, 'reschedule', atIso(day, 600), 60],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 4. Cross-member isolation: other member's connection cannot reconcile member's todo.
    const otherConn = await connectProvider(o, o.other, 'google', [
      'https://www.googleapis.com/auth/calendar.freebusy',
      GOOGLE_CALENDAR_EVENTS_SCOPE,
      GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
    ]);
    await o.exec(o.other, 'kernel.calendar.write_back_todos.set', { connectionId: otherConn.connectionId, writeBackTodos: true });
    await o.exec(o.other, 'kernel.calendar.read_events.set', { connectionId: otherConn.connectionId, enabled: true });
    const crossResult = await worker.execute<{ reconciled: boolean }>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: otherConn.connectionId,
        eventId: tb.calendarEventId,
        action: 'reschedule',
        startsAt: atIso(day, 660),
        durationMinutes: 45,
      },
      { actor: { type: 'system', component: 'test' }, orgId: o.orgId },
    );
    expect(crossResult.reconciled).toBe(false);
  });

  it('reconciles Google Calendar inbound reschedule & clamping, preserves ADR-0037 title IS NULL, and prevents ping-pong loops via synced_hash', async () => {
    const o = await org();
    const day = nextWorkday(2);
    const secretTitle = 'Chuẩn bị báo cáo tài chính mật';
    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: secretTitle });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const conn = await connectProvider(o, o.member, 'google', [
      'https://www.googleapis.com/auth/calendar.freebusy',
      GOOGLE_CALENDAR_EVENTS_SCOPE,
      GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
    ]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: true,
      todoWriteBackTitles: true,
    });
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: conn.connectionId, enabled: true });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    let currentEvents: CalendarEventsResult = {
      events: [agendaEvent(externalId, atIso(day, 540), atIso(day, 600))],
    };
    const mock = makeAdapter('google', () => currentEvents);

    // Sync 1: outbound writes the initial 09:00..10:00 block.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]?.summary).toBe(secretTitle);

    // Sync 2: user moves & resizes event in Google Calendar to 11:00..12:30 (90 min).
    currentEvents = {
      events: [agendaEvent(externalId, atIso(day, 660), atIso(day, 750))],
    };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    // Outbound did not write before inbound; inbound updated todo & link synced_hash.
    expect(mock.writes).toHaveLength(1);

    const movedTodo = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(movedTodo.dueAt).toBe(atIso(day, 660));
    expect(movedTodo.durationMinutes).toBe(90);
    expect(movedTodo.calendarEventId).toBe(tb.calendarEventId);
    const movedRev = movedTodo.revision;

    // ADR-0037: ludy_kernel.calendar_event.title MUST remain NULL.
    const calRow = await admin((c) =>
      c.query<{ starts_at: Date; ends_at: Date; title: string | null }>(
        'SELECT starts_at, ends_at, title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, tb.calendarEventId],
      ),
    );
    expect(calRow.rows[0]?.starts_at.toISOString()).toBe(atIso(day, 660));
    expect(calRow.rows[0]?.ends_at.toISOString()).toBe(atIso(day, 750));
    expect(calRow.rows[0]?.title).toBeNull();

    // Sync 3: loop prevention check -> ZERO redundant outbound writes and ZERO revision bump.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(1);
    const afterLoopCheck = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(afterLoopCheck.revision).toBe(movedRev);

    // Sync 4: duration clamping (5 min -> 15 min) + zero ping-pong on next sync.
    currentEvents = {
      events: [agendaEvent(externalId, atIso(day, 780), atIso(day, 785))],
    };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    const clampedTodo = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(clampedTodo.dueAt).toBe(atIso(day, 780));
    expect(clampedTodo.durationMinutes).toBe(15);
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(1);

    // Audit rows must never contain the private to-do title.
    const audits = await admin((c) =>
      c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'notes.todo.calendar_inbound_reconcile'`,
        [o.orgId],
      ),
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audits.rows)).not.toContain(secretTitle);
  });

  it('reconciles Google Calendar inbound delete without deleting the to-do and does not re-create on subsequent syncs', async () => {
    const o = await org();
    const day = nextWorkday(2);
    const title = 'Gọi điện xác nhận đối tác';
    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '10:00',
      durationMinutes: 45,
      timeZone: VN,
    });

    const conn = await connectProvider(o, o.member, 'google', [
      'https://www.googleapis.com/auth/calendar.freebusy',
      GOOGLE_CALENDAR_EVENTS_SCOPE,
      GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
    ]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: conn.connectionId, enabled: true });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    let currentEvents: CalendarEventsResult = {
      events: [agendaEvent(externalId, atIso(day, 600), atIso(day, 645))],
    };
    const mock = makeAdapter('google', () => currentEvents);

    // Sync 1: write event out.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]?.summary).toBe(TODO_WRITEBACK_GENERIC_SUMMARY);

    // Sync 2: external event deleted in Google (absent from non-truncated response).
    currentEvents = { events: [] };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );

    const untimeblocked = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(untimeblocked.status).toBe('open');
    expect(untimeblocked.deletedAt).toBeNull();
    expect(untimeblocked.title).toBe(title);
    expect(untimeblocked.dueOn).toBe(day);
    expect(untimeblocked.dueAt).toBeNull();
    expect(untimeblocked.calendarEventId).toBeNull();
    expect(untimeblocked.durationMinutes).toBeNull();

    const calState = await admin((c) =>
      c.query<{ status: string; title: string | null }>(
        'SELECT status, title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, tb.calendarEventId],
      ),
    );
    expect(calState.rows[0]).toEqual({ status: 'cancelled', title: null });

    const linkState = await admin((c) =>
      c.query<{ state: string; synced_hash: string }>(
        'SELECT state, synced_hash FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
        [o.orgId, conn.connectionId, tb.calendarEventId],
      ),
    );
    expect(linkState.rows[0]).toEqual({ state: 'removed', synced_hash: 'deleted' });

    // Sync 3: does NOT re-create or call removeEvent.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(1);
    expect(mock.removes).toHaveLength(0);
  });

  it('supports Microsoft 365 inbound reschedule & delete via extended-property externalId', async () => {
    const o = await org();
    const day = nextWorkday(2);
    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc đồng bộ Outlook' });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '14:00',
      durationMinutes: 30,
      timeZone: VN,
    });

    const msConn = await connectProvider(o, o.member, 'microsoft', [
      'openid',
      MICROSOFT_CALENDAR_WRITE_SCOPE,
      MICROSOFT_CALENDAR_READ_SCOPE,
    ]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: msConn.connectionId, writeBackTodos: true });
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: msConn.connectionId, enabled: true });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, msConn.connectionId);
    let currentEvents: CalendarEventsResult = {
      events: [agendaEvent('AAMkGraphInternalId1', atIso(day, 840), atIso(day, 870), { externalId })],
    };
    const msMock = makeAdapter('microsoft', () => currentEvents);

    // Sync 1: write out.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { microsoft_calendar: msMock.adapter } },
      { orgId: o.orgId, connectionId: msConn.connectionId },
    );
    expect(msMock.writes).toHaveLength(1);

    // Sync 2: Outlook moves event to 15:30..16:30 (60 min) while Graph id differs from Ludy externalId.
    currentEvents = {
      events: [agendaEvent('AAMkGraphInternalId1', atIso(day, 930), atIso(day, 990), { externalId })],
    };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { microsoft_calendar: msMock.adapter } },
      { orgId: o.orgId, connectionId: msConn.connectionId },
    );
    const moved = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(moved.dueAt).toBe(atIso(day, 930));
    expect(moved.durationMinutes).toBe(60);

    // Sync 3: zero echo back to Outlook.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { microsoft_calendar: msMock.adapter } },
      { orgId: o.orgId, connectionId: msConn.connectionId },
    );
    expect(msMock.writes).toHaveLength(1);

    // Sync 4: deleted in Outlook -> untimeblocked cleanly.
    currentEvents = { events: [] };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { microsoft_calendar: msMock.adapter } },
      { orgId: o.orgId, connectionId: msConn.connectionId },
    );
    const cleared = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(cleared.calendarEventId).toBeNull();
    expect(cleared.durationMinutes).toBeNull();
    expect(cleared.status).toBe('open');
  });

  it('respects guardrails: write_back_todos=false, read_events=false, provider error, truncated list, out-of-window events, and CalDAV', async () => {
    const o = await org();
    const day = nextWorkday(2);
    const farDay = addTodoLocalDays(day, 12);

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc trong cửa sổ đồng bộ' });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const { todoId: farTodoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc ngoài cửa sổ 7 ngày' });
    const farTb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId: farTodoId,
      revision: 1,
      dueOn: farDay,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const conn = await connectProvider(o, o.member, 'google', [
      'https://www.googleapis.com/auth/calendar.freebusy',
      GOOGLE_CALENDAR_EVENTS_SCOPE,
      GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
    ]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: conn.connectionId, enabled: true });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    let eventsAnswer: CalendarEventsResult = {
      events: [agendaEvent(externalId, atIso(day, 540), atIso(day, 600))],
    };
    const mock = makeAdapter('google', () => eventsAnswer);

    // Initial write-back of both todos.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(mock.writes).toHaveLength(2);

    // 1. Out-of-window todo (+12d) is NOT falsely untimeblocked even though it is absent from the [-1d, +7d] events response.
    const farAfterInitial = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId: farTodoId });
    expect(farAfterInitial.calendarEventId).toBe(farTb.calendarEventId);

    // 2. Provider error -> never untimeblocks.
    eventsAnswer = { failed: 'NETWORK' };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);

    // 3. Truncated provider response -> never untimeblocks.
    eventsAnswer = { events: [], truncated: true };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);

    // 3b. Incomplete/skipped outbound write-back (connection lock busy) -> never untimeblocks missing events.
    eventsAnswer = { events: [] };
    await runCalendarSync(
      {
        runtime: worker,
        broker: vault,
        adapters: { google_calendar: mock.adapter },
        lockConnection: async () => ({ ran: false as const }),
      },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);

    // 4. read_events = false -> never reconciles external moves or deletes.
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: conn.connectionId, enabled: false });
    eventsAnswer = { events: [] };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);

    // 5. write_back_todos = false (with read_events = true) -> never reconciles inbound.
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: conn.connectionId, enabled: true });
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: false });
    eventsAnswer = { events: [agendaEvent(externalId, atIso(day, 720), atIso(day, 780))] };
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    const stillAtNine = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(stillAtNine.dueAt).toBe(atIso(day, 540));

    // 6. CalDAV connection does not call events() for inbound sync.
    const caldavConn = await connectProvider(o, o.member, 'caldav', ['caldav', CALDAV_WRITE_SCOPE]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: caldavConn.connectionId, writeBackTodos: true });
    const caldavMock = makeAdapter('caldav', () => ({ events: [] }));
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: caldavMock.adapter } },
      { orgId: o.orgId, connectionId: caldavConn.connectionId },
    );
    expect(caldavMock.getEventCalls()).toBe(0);
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);
  });
});
