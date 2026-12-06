// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in two-way calendar write-back for personal timeblocked to-dos (Wave 14A Slice 4, #6753, ADR-0067) on PostgreSQL 17:
// - write_back_todos & todo_write_back_titles default to false; opt-out and scope/role checks hold;
// - write_back_todos = true exports generic busy summary ("Bận - Việc cá nhân") with conference = false;
// - todo_write_back_titles = true resolves real titles solely via ludy_worker-only SECURITY DEFINER ludy_notes.todo_writeback_titles;
// - writtenCopyCuts & calendarBusyAdd handle kind = 'todo' (title IS NULL on calendar_event) cleanly;
// - disabling write_back_todos, untimeblocking, rescheduling, completing, deleting, handing over, and CalDAV disconnect
//   clean up external copies and emit ID-only outbox events with zero PII;
// - Google, Microsoft, and CalDAV write-back plan & sync parity.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CalendarAdapter, CalendarWriteResult } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  TODO_WRITEBACK_GENERIC_SUMMARY,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  writeBackEventId,
  writeBackHash,
  type WriteBackAction,
} from '@ludy/kernel';
import {
  CALDAV_WRITE_SCOPE,
  GOOGLE_CALENDAR_EVENTS_SCOPE,
  MICROSOFT_CALENDAR_WRITE_SCOPE,
  addTodoLocalDays,
  calendarBinding,
  isVietnamHoliday,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type CalendarConnectionView,
  type TodoTimeblocked,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { runCalendarDisconnect, runCalendarSync, runCalendarWriteBack } from '../src/calendar-sync.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const suite = ADMIN ? describe : describe.skip;

function nextWorkday(): string {
  let date = zonedDate(VN, Date.now() + 2 * DAY_MS);
  while (weekdayOf(date) > 5 || isVietnamHoliday(date)) {
    date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY_MS);
  }
  return date;
}

const atIso = (day: string, minute: number) => new Date(zonedInstant(VN, day, minute)).toISOString();

suite('opt-in 2-way write-back for timeblocked to-dos on PostgreSQL (#6753)', () => {
  const dbName = `ludy_test_todo_writeback_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'todo-writeback-test' };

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
        issuer: 'todo-writeback',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@todowb.test`,
        name: null,
      });
    const owner = await person('owner');
    const member = await person('member');
    const other = await person('other');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(api, asUser(owner), `Ghi lịch việc ${tag}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, member, other, viewer],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}) => api.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) => api.query<O>(name, input, { actor: asUser(userId), orgId });
    const sys = <O>(name: string, input: unknown = {}) => worker.execute<O>(name, input, { actor: system, orgId });
    const sysQuery = <O>(name: string, input: unknown = {}) => worker.query<O>(name, input, { actor: system, orgId });
    return { orgId, owner, member, other, viewer, exec, query, sys, sysQuery };
  }

  type Org = Awaited<ReturnType<typeof org>>;

  async function connectProvider(
    o: Org,
    userId: string,
    provider: 'google' | 'microsoft' | 'caldav',
    scopes: string[],
  ): Promise<{ connectionId: string; account: string }> {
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
    return { connectionId: done.connectionId, account };
  }

  const plan = async (o: Org, connectionId: string, now?: Date) =>
    (await o.sysQuery<{ actions: WriteBackAction[] }>('kernel.calendar.writeback_plan', { connectionId, ...(now ? { now: now.toISOString() } : {}) })).actions;

  const record = (o: Org, connectionId: string, a: WriteBackAction, state: 'written' | 'removed' | 'error', error?: string) =>
    o.sys('kernel.calendar.link.record', {
      connectionId,
      eventId: a.eventId,
      externalId: a.externalId,
      state,
      syncedHash: a.hash,
      ...(error ? { error } : {}),
    });

  function fakeAdapter(provider: 'google' | 'microsoft' | 'caldav', busyIntervals: Array<{ start: string; end: string }> = []) {
    const writes: Array<{ externalId: string; summary: string; startsAt: string; endsAt: string; conference?: boolean }> = [];
    const removes: string[] = [];
    const instance: CalendarAdapter = {
      provider,
      oauthProvider: provider === 'google' ? 'google_calendar' : provider === 'microsoft' ? 'microsoft_calendar' : 'caldav',
      pkce: provider !== 'caldav',
      authorizeUrl: () => 'https://example.test/auth',
      exchange: async () => {
        throw new Error('not used');
      },
      refresh: async () => ({ secret: JSON.stringify({ accessToken: 'a2', refreshToken: 'r1' }), expiresAt: new Date(Date.now() + 3_600_000) }),
      busy: async () => ({ busy: busyIntervals }),
      writeEvent: async (_secret, event): Promise<CalendarWriteResult> => {
        writes.push(event);
        return { ok: true };
      },
      removeEvent: async (_secret, externalId): Promise<CalendarWriteResult> => {
        removes.push(externalId);
        return { ok: true };
      },
      revoke: async () => ({ revoked: true }),
      events: async () => ({ events: [] }),
    };
    return { adapter: instance, writes, removes };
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

  it('defaults writeBackTodos & todoWriteBackTitles to false, enforces scopes/roles/guards, and clears title flag on opt-out', async () => {
    const o = await org();
    const readOnly = await connectProvider(o, o.member, 'google', ['https://www.googleapis.com/auth/calendar.freebusy']);
    const writer = await connectProvider(o, o.member, 'google', ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE]);

    const initial = await o.query<CalendarConnectionView[]>(o.member, 'kernel.calendar.connections', {});
    expect(initial.find((c) => c.id === writer.connectionId)).toMatchObject({
      writeBack: false,
      canWriteBack: true,
      writeBackTodos: false,
      todoWriteBackTitles: false,
    });

    await expect(
      o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: readOnly.connectionId, writeBackTodos: true }),
    ).rejects.toMatchObject({ code: 'CALENDAR_SCOPE_MISSING' });
    await expect(
      o.exec(o.other, 'kernel.calendar.write_back_todos.set', { connectionId: writer.connectionId, writeBackTodos: true }),
    ).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
    await expect(
      o.exec(o.viewer, 'kernel.calendar.write_back_todos.set', { connectionId: writer.connectionId, writeBackTodos: true }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: writer.connectionId, todoWriteBackTitles: true }),
    ).rejects.toMatchObject({ code: 'CALENDAR_TODO_WRITEBACK_DISABLED' });

    const onBoth = await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: writer.connectionId,
      writeBackTodos: true,
      todoWriteBackTitles: true,
    });
    expect(onBoth).toEqual({ connectionId: writer.connectionId, writeBackTodos: true, todoWriteBackTitles: true });

    // Turning writeBackTodos off automatically clears todoWriteBackTitles to false.
    const turnedOff = await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: writer.connectionId,
      writeBackTodos: false,
    });
    expect(turnedOff).toEqual({ connectionId: writer.connectionId, writeBackTodos: false, todoWriteBackTitles: false });

    // Expired connection refuses enabling writeBackTodos, while allowing disabling.
    await o.sys('kernel.calendar.mark_failed', { connectionId: writer.connectionId, status: 'expired', reason: 'revoked' });
    await expect(
      o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: writer.connectionId, writeBackTodos: true }),
    ).rejects.toMatchObject({ code: 'CALENDAR_NOT_ACTIVE' });
  });

  it('keeps ludy_notes.todo_writeback_titles strictly ludy_worker-only and gated by actor, org_app_on, opt-in flags, and active editor membership', async () => {
    const o = await org();
    const day = nextWorkday();
    const secretTitle = 'Lập hợp đồng riêng khách VIP';
    const otherTitle = 'Việc riêng của thành viên khác';

    const { todoId: myTodoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: secretTitle });
    const myTb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId: myTodoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const { todoId: otherTodoId } = await o.exec<TodoWritten>(o.other, 'notes.todo.create', { title: otherTitle });
    const otherTb = await o.exec<TodoTimeblocked>(o.other, 'notes.todo.timeblock', {
      todoId: otherTodoId,
      revision: 1,
      dueOn: day,
      dueTime: '11:00',
      durationMinutes: 30,
      timeZone: VN,
    });

    const conn = await connectProvider(o, o.member, 'google', ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE]);

    // 1. Privilege matrix: only ludy_worker holds EXECUTE.
    const privs = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role
           FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']) r
          WHERE has_function_privilege(r, 'ludy_notes.todo_writeback_titles(uuid,uuid,uuid[])', 'EXECUTE')`,
      ),
    );
    expect(privs.rows.map((r) => r.role)).toEqual(['ludy_worker']);

    // 2. ludy_app is refused EXECUTE.
    await expect(
      appPool.query('SELECT * FROM ludy_notes.todo_writeback_titles($1::uuid, $2::uuid, $3::uuid[])', [
        o.orgId,
        conn.connectionId,
        [myTb.calendarEventId],
      ]),
    ).rejects.toMatchObject({ code: '42501' });

    // 3. ludy_worker without system context is refused.
    await expect(
      workerPool.query('SELECT * FROM ludy_notes.todo_writeback_titles($1::uuid, $2::uuid, $3::uuid[])', [
        o.orgId,
        conn.connectionId,
        [myTb.calendarEventId],
      ]),
    ).rejects.toMatchObject({ code: '42501' });

    const callAsSystem = async (eventIds: string[]) => {
      const client = await workerPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
        const res = await client.query<{ event_id: string; title: string }>(
          'SELECT event_id, title FROM ludy_notes.todo_writeback_titles($1::uuid, $2::uuid, $3::uuid[])',
          [o.orgId, conn.connectionId, eventIds],
        );
        return res.rows;
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    };

    // 4. Flags off -> returns empty even for member's own event.
    expect(await callAsSystem([myTb.calendarEventId, otherTb.calendarEventId])).toEqual([]);

    // 5. writeBackTodos = true, todoWriteBackTitles = false -> STILL returns empty.
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });
    expect(await callAsSystem([myTb.calendarEventId, otherTb.calendarEventId])).toEqual([]);

    // 6. Both true -> returns ONLY member's own timeblocked todo title (never another member's!).
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, todoWriteBackTitles: true });
    expect(await callAsSystem([myTb.calendarEventId, otherTb.calendarEventId])).toEqual([
      { event_id: myTb.calendarEventId, title: secretTitle },
    ]);

    // 7. When Notes app is turned off -> returns empty (ADR-0053).
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'notes', enabled: false });
    expect(await callAsSystem([myTb.calendarEventId])).toEqual([]);
    expect(await plan(o, conn.connectionId)).toEqual([]);
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'notes', enabled: true });
    expect(await callAsSystem([myTb.calendarEventId])).toEqual([{ event_id: myTb.calendarEventId, title: secretTitle }]);

    // 8. When member is demoted to viewer (or disabled) -> returns empty.
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [o.orgId, o.member]));
    expect(await callAsSystem([myTb.calendarEventId])).toEqual([]);
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [o.orgId, o.member]));
    await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [o.member]));
    expect(await callAsSystem([myTb.calendarEventId])).toEqual([]);
  });

  it('writes generic busy summary by default, toggles real title, avoids null-hash trap in busy_replace/busy_add, and cleans up on opt-out & lifecycle changes', async () => {
    const o = await org();
    const day = nextWorkday();
    const secretTitle = 'Chốt hồ sơ thuế quý IV';
    const renamedTitle = 'Chốt hồ sơ thuế quý IV (đã kiểm)';

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: secretTitle });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const conn = await connectProvider(o, o.member, 'google', ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE]);
    // With writeBackTodos = false, writeback_connections & writeback_plan ignore kind = 'todo'.
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
    expect(await plan(o, conn.connectionId)).toEqual([]);

    // Enable writeBackTodos (booking writeBack remains false): connection_state keeps writeBack strictly false while reporting writeBackTodos & hasWriteBackWork (#AS-I3, #ATQIv).
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });
    expect(await o.sysQuery('kernel.calendar.connection_state', { connectionId: conn.connectionId })).toMatchObject({
      writeBack: false,
      writeBackTodos: true,
      todoWriteBackTitles: false,
      hasOwedTodoDeletes: false,
      hasWriteBackWork: true,
    });
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([conn.connectionId]);

    const genericPlan = await plan(o, conn.connectionId);
    expect(genericPlan).toMatchObject([
      {
        eventId: tb.calendarEventId,
        externalId: writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId),
        kind: 'upsert',
        summary: TODO_WRITEBACK_GENERIC_SUMMARY,
        startsAt: atIso(day, 540),
        endsAt: atIso(day, 600),
        conference: false,
        hash: writeBackHash(new Date(atIso(day, 540)), new Date(atIso(day, 600)), TODO_WRITEBACK_GENERIC_SUMMARY),
      },
    ]);

    const mock = fakeAdapter('google', [
      { start: atIso(day, 540), end: atIso(day, 600) }, // provider copy of written todo
      { start: atIso(day, 700), end: atIso(day, 760) }, // unrelated external meeting
    ]);
    await runCalendarSync({ runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } }, { orgId: o.orgId, connectionId: conn.connectionId });
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]?.summary).toBe(TODO_WRITEBACK_GENERIC_SUMMARY);
    expect(mock.writes[0]?.conference).toBeUndefined();

    // Written copy was cut out of busy_replace (no null-hash trap!); only the unrelated meeting was stored.
    const storedBlocks = await admin((c) =>
      c.query<{ starts_at: Date; ends_at: Date }>('SELECT starts_at, ends_at FROM ludy_kernel.calendar_event WHERE org_id = $1 AND source_id = $2 ORDER BY starts_at', [
        o.orgId,
        conn.connectionId,
      ]),
    );
    expect(storedBlocks.rows.map((r) => [r.starts_at.toISOString(), r.ends_at.toISOString()])).toEqual([[atIso(day, 700), atIso(day, 760)]]);
    expect(await plan(o, conn.connectionId)).toEqual([]);

    // Opt into real titles -> hash changes, plan upserts with real title, and busy_replace cuts out real-title copy cleanly.
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, todoWriteBackTitles: true });
    await runCalendarSync({ runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } }, { orgId: o.orgId, connectionId: conn.connectionId });
    expect(mock.writes).toHaveLength(2);
    expect(mock.writes[1]?.summary).toBe(secretTitle);
    const storedAfterTitleOn = await admin((c) =>
      c.query<{ starts_at: Date }>('SELECT starts_at FROM ludy_kernel.calendar_event WHERE org_id = $1 AND source_id = $2 ORDER BY starts_at', [
        o.orgId,
        conn.connectionId,
      ]),
    );
    expect(storedAfterTitleOn.rows.map((r) => r.starts_at.toISOString())).toEqual([atIso(day, 700)]);

    // Updating to-do title triggers hash change on the next write-back pass and re-syncs external summary.
    await o.exec(o.member, 'notes.todo.update', { todoId, revision: 2, title: renamedTitle, details: '', checklist: [], dueOn: day, dueTime: '09:00', timeZone: VN });
    const afterRename = await plan(o, conn.connectionId);
    expect(afterRename).toMatchObject([{ eventId: tb.calendarEventId, kind: 'upsert', summary: renamedTitle }]);
    await record(o, conn.connectionId, afterRename[0] as WriteBackAction, 'written');

    // Rescheduling shifts the block and calendarBusyAdd ignores the stale old copy.
    const nextDay = addTodoLocalDays(day, 1);
    await o.exec(o.member, 'notes.todo.reschedule', { todoIds: [todoId], dueOn: nextDay });
    expect(await o.sys('kernel.calendar.busy_add', { connectionId: conn.connectionId, busy: [{ start: atIso(day, 540), end: atIso(day, 600) }] })).toMatchObject({
      added: 0,
    });
    const afterReschedule = await plan(o, conn.connectionId);
    expect(afterReschedule).toMatchObject([{ eventId: tb.calendarEventId, kind: 'upsert', startsAt: atIso(nextDay, 540), endsAt: atIso(nextDay, 600), summary: renamedTitle }]);
    await record(o, conn.connectionId, afterReschedule[0] as WriteBackAction, 'written');

    // Flipping writeBackTodos back to false emits delete immediately (even for future/cancelled todos, #AS-Iy), and connection_state reports owed deletes separately from booking writeBack (#AS-I3, #ATQIv).
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: false });
    expect(await o.sysQuery('kernel.calendar.connection_state', { connectionId: conn.connectionId })).toMatchObject({
      writeBack: false,
      writeBackTodos: false,
      hasOwedTodoDeletes: true,
      hasWriteBackWork: true,
    });
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([conn.connectionId]);
    const wbOutcome = await runCalendarWriteBack({ runtime: worker, broker: vault, adapters: { google_calendar: mock.adapter } }, { orgId: o.orgId });
    expect(wbOutcome).toMatchObject({ connections: 1, ran: 1 });
    expect(mock.removes).toEqual([writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId)]);
    expect(await o.sysQuery('kernel.calendar.connection_state', { connectionId: conn.connectionId })).toMatchObject({
      writeBack: false,
      writeBackTodos: false,
      hasOwedTodoDeletes: false,
      hasWriteBackWork: false,
    });
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
    expect(await plan(o, conn.connectionId)).toEqual([]);

    // Re-enabling writeBackTodos writes it back, then completing it while writeBackTodos flips off still plans delete immediately regardless of ends_at (#AS-Iy).
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });
    const reEnabled = await plan(o, conn.connectionId);
    expect(reEnabled).toMatchObject([{ eventId: tb.calendarEventId, kind: 'upsert', summary: TODO_WRITEBACK_GENERIC_SUMMARY }]);
    await record(o, conn.connectionId, reEnabled[0] as WriteBackAction, 'written');

    await o.exec(o.member, 'notes.todo.complete', { todoId });
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: false });
    // Stale copy at provider after completion is ignored by busy_add before delete runs.
    expect(await o.sys('kernel.calendar.busy_add', { connectionId: conn.connectionId, busy: [{ start: atIso(nextDay, 540), end: atIso(nextDay, 600) }] })).toMatchObject({
      added: 0,
    });
    const afterComplete = await plan(o, conn.connectionId);
    expect(afterComplete).toMatchObject([{ eventId: tb.calendarEventId, kind: 'delete', hash: 'deleted' }]);
    await record(o, conn.connectionId, afterComplete[0] as WriteBackAction, 'removed');
    expect(await plan(o, conn.connectionId)).toEqual([]);
    // Once removed, a genuine unrelated meeting in that same slot IS recorded by busy_add (#AS-I1).
    expect(await o.sys('kernel.calendar.busy_add', { connectionId: conn.connectionId, busy: [{ start: atIso(nextDay, 540), end: atIso(nextDay, 600) }] })).toMatchObject({
      added: 1,
    });
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: conn.connectionId, writeBackTodos: true });

    // Verify untimeblock and soft delete also emit deletes and ID-only outbox events without leaking title PII.
    const second = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc thứ hai bí mật' });
    const secondTb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId: second.todoId,
      revision: 1,
      dueOn: day,
      dueTime: '14:00',
      durationMinutes: 30,
      timeZone: VN,
    });
    const [secondUpsert] = await plan(o, conn.connectionId);
    expect(secondUpsert?.eventId).toBe(secondTb.calendarEventId);
    await record(o, conn.connectionId, secondUpsert as WriteBackAction, 'written');
    await o.exec(o.member, 'notes.todo.untimeblock', { todoId: second.todoId });
    const [secondDel] = await plan(o, conn.connectionId);
    expect(secondDel).toMatchObject({ eventId: secondTb.calendarEventId, kind: 'delete' });
    await record(o, conn.connectionId, secondDel as WriteBackAction, 'removed');

    const third = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc thứ ba bí mật' });
    const thirdTb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId: third.todoId,
      revision: 1,
      dueOn: day,
      dueTime: '15:00',
      durationMinutes: 30,
      timeZone: VN,
    });
    const [thirdUpsert] = await plan(o, conn.connectionId);
    await record(o, conn.connectionId, thirdUpsert as WriteBackAction, 'written');
    await o.exec(o.member, 'notes.todo.delete', { todoId: third.todoId });
    const [thirdDel] = await plan(o, conn.connectionId);
    expect(thirdDel).toMatchObject({ eventId: thirdTb.calendarEventId, kind: 'delete' });

    // Outbox events carry only IDs/booleans, never personal to-do titles.
    const outbox = await admin((c) =>
      c.query<{ type: string; payload: Record<string, unknown> }>(
        `SELECT type, payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1
          ORDER BY id`,
        [o.orgId],
      ),
    );
    expect(outbox.rows.map((r) => r.type)).toContain('kernel.calendar.write_back_changed');
    const outboxText = JSON.stringify(outbox.rows);
    for (const leaked of [secretTitle, renamedTitle, 'Việc thứ hai bí mật', 'Việc thứ ba bí mật']) {
      expect(outboxText).not.toContain(leaked);
    }
  });

  it('supports Microsoft 365 and Apple iCloud CalDAV write-back parity and cleans up CalDAV links on disconnect', async () => {
    const o = await org();
    const day = nextWorkday();
    const title = 'Họp duyệt ngân sách nội bộ';
    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '10:00',
      durationMinutes: 45,
      timeZone: VN,
    });

    const msConn = await connectProvider(o, o.member, 'microsoft', ['openid', MICROSOFT_CALENDAR_WRITE_SCOPE]);
    const caldavConn = await connectProvider(o, o.member, 'caldav', ['caldav', CALDAV_WRITE_SCOPE]);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', { connectionId: msConn.connectionId, writeBackTodos: true });
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: caldavConn.connectionId,
      writeBackTodos: true,
      todoWriteBackTitles: true,
    });

    const msFake = fakeAdapter('microsoft');
    const caldavFake = fakeAdapter('caldav');
    const res = await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { microsoft_calendar: msFake.adapter, caldav: caldavFake.adapter } },
      { orgId: o.orgId },
    );
    expect(res).toMatchObject({ connections: 2, ran: 2 });
    expect(msFake.writes).toMatchObject([{ externalId: writeBackEventId(o.orgId, tb.calendarEventId, msConn.connectionId), summary: TODO_WRITEBACK_GENERIC_SUMMARY }]);
    expect(caldavFake.writes).toMatchObject([{ externalId: writeBackEventId(o.orgId, tb.calendarEventId, caldavConn.connectionId), summary: title }]);

    // Disconnecting CalDAV removes its external event via removeDisconnectingEvents and clears links.
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: caldavConn.connectionId });
    const disc = await runCalendarDisconnect(
      { runtime: worker, broker: vault, adapters: { caldav: caldavFake.adapter } },
      { orgId: o.orgId, connectionId: caldavConn.connectionId },
    );
    expect(disc).toEqual({ outcome: 'disconnected', revoked: true });
    expect(caldavFake.removes).toEqual([writeBackEventId(o.orgId, tb.calendarEventId, caldavConn.connectionId)]);
    const remainingLinks = await admin((c) =>
      c.query('SELECT 1 FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2', [o.orgId, caldavConn.connectionId]),
    );
    expect(remainingLinks.rowCount).toBe(0);
  });
});
