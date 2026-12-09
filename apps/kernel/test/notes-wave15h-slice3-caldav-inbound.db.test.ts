// SPDX-License-Identifier: AGPL-3.0-only
// 2-way Apple iCloud / CalDAV inbound reschedule & delete sync for personal timeblocked to-dos
// (Wave 15H Slice 3, #7763, Refs #7760, ADR-0037, ADR-0067) on PostgreSQL 17:
// - Real CalDavAdapter with XML-free single-resource GET ludy-<externalId>.ics reconciles
//   external moves (UTC and TZID + Apple VTIMEZONE wrapper) and external deletes (404/410);
// - synced_hash loop protection ensures zero redundant outbound PUTs or revision bumps;
// - ADR-0037 privacy: ludy_kernel.calendar_event.title stays NULL and audit rows never contain titles;
// - Guardrails: 500 transient errors, out-of-window events (+12d), write_back_todos=false, missing
//   caldav.write scope, cross-member and cross-tenant isolation, and ludy_worker-only EXECUTE privilege.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CalDavAdapter, type Fetch } from '@ludy/channel';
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

function appleMovedIcs(externalId: string, day: string, startHhmm: string, endHhmm: string): string {
  const ymd = day.replace(/-/g, '');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Apple Inc.//macOS Calendar//EN',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Ho_Chi_Minh',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0700',
    'TZOFFSETTO:+0700',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:ludy-${externalId}@ludy`,
    `DTSTART;TZID=Asia/Ho_Chi_Minh:${ymd}T${startHhmm}00`,
    `DTEND;TZID=Asia/Ho_Chi_Minh:${ymd}T${endHhmm}00`,
    'SUMMARY:External renamed title that must never leak',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function createInMemoryCaldavServer(basePath: string) {
  const store = new Map<string, string>();
  const getStatusOverride = new Map<string, number>();
  let onGetHook: ((path: string) => Promise<void> | void) | null = null;
  const calls: Array<{ method: string; path: string }> = [];
  const puts: Array<{ path: string; body: string }> = [];
  const deletes: string[] = [];

  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, path: url.pathname });

    if (method === 'REPORT' && url.pathname === basePath) {
      const fb = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n');
      return new Response(fb, { status: 200, headers: { 'content-type': 'text/calendar; charset=utf-8' } });
    }
    if (method === 'PUT' && url.pathname.startsWith(basePath)) {
      const body = typeof init?.body === 'string' ? init.body : '';
      store.set(url.pathname, body);
      puts.push({ path: url.pathname, body });
      return new Response('', { status: 201 });
    }
    if (method === 'DELETE' && url.pathname.startsWith(basePath)) {
      deletes.push(url.pathname);
      const existed = store.delete(url.pathname);
      return new Response('', { status: existed ? 204 : 404 });
    }
    if (method === 'GET' && url.pathname.startsWith(basePath)) {
      if (onGetHook) await onGetHook(url.pathname);
      const override = getStatusOverride.get(url.pathname);
      if (override !== undefined) return new Response('', { status: override });
      const body = store.get(url.pathname);
      if (body === undefined) return new Response('', { status: 404 });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/calendar; charset=utf-8' } });
    }
    return new Response('', { status: 500 });
  };

  return {
    store,
    getStatusOverride,
    setOnGet: (fn: ((path: string) => Promise<void> | void) | null) => {
      onGetHook = fn;
    },
    calls,
    puts,
    deletes,
    adapter: new CalDavAdapter(fetchImpl),
  };
}

suite('2-way Apple iCloud / CalDAV inbound sync for personal to-dos on PostgreSQL (#7763)', () => {
  const dbName = `ludy_test_caldav_inbound_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function createTestOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) =>
      upsertIdentity(appDb, {
        issuer: 'caldav-inbound',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      });
    const owner = await person('owner');
    const member = await person('member');
    const other = await person('other');
    const { orgId } = await createOrg(api, asUser(owner), `CalDAV 2 chieu ${tag}`);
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

  type TestOrg = Awaited<ReturnType<typeof createTestOrg>>;

  async function connectCaldav(
    o: TestOrg,
    userId: string,
    basePath: string,
    scopes: string[] = ['caldav', CALDAV_WRITE_SCOPE],
  ): Promise<{ connectionId: string }> {
    const account = `${randomUUID().slice(0, 8)}@example.com`;
    const secret = JSON.stringify({
      url: `https://caldav.icloud.example.com${basePath}`,
      username: account,
      password: 'app-password-test-0001',
    });
    const sealed = vault.seal(secret, calendarBinding(o.orgId, 'caldav', account));
    const done = await o.exec<{ connectionId: string }>(userId, 'kernel.calendar.connect', {
      provider: 'caldav',
      externalAccount: account,
      displayName: `iCloud (${account})`,
      scopes,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    return { connectionId: done.connectionId };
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

  it('reconciles CalDAV inbound reschedule with TZID/VTIMEZONE, preserves ADR-0037 title IS NULL, and prevents ping-pong loops', async () => {
    const o = await createTestOrg();
    const day = nextWorkday(2);
    const secretTitle = 'Chốt số liệu tài chính nội bộ';
    const basePath = `/dav/${randomUUID().slice(0, 8)}/personal/`;
    const srv = createInMemoryCaldavServer(basePath);

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: secretTitle });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const conn = await connectCaldav(o, o.member, basePath);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: true,
      todoWriteBackTitles: true,
    });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    const resourcePath = `${basePath}ludy-${externalId}.ics`;

    // Sync 1: outbound PUT writes ludy-<externalId>.ics, inbound GET sees identical times (no-op).
    const sync1 = await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(sync1.outcome).toBe('synced');
    expect(srv.puts).toHaveLength(1);
    expect(srv.puts[0]?.path).toBe(resourcePath);
    expect(srv.puts[0]?.body).toContain(secretTitle);
    const revAfterWrite = (await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).revision;

    // User reschedules the Ludy block in Apple Calendar to 11:00..12:30 (90 min, TZID=Asia/Ho_Chi_Minh).
    srv.store.set(resourcePath, appleMovedIcs(externalId, day, '1100', '1230'));

    // Sync 2: XML-free GET ludy-<externalId>.ics reconciles due_at + duration without outbound echo.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(srv.puts).toHaveLength(1);

    const moved = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(moved.dueAt).toBe(atIso(day, 660));
    expect(moved.durationMinutes).toBe(90);
    expect(moved.calendarEventId).toBe(tb.calendarEventId);
    expect(moved.revision).toBe(revAfterWrite + 1);

    // ADR-0037: calendar_event.title MUST stay NULL.
    const calRow = await admin((c) =>
      c.query<{ starts_at: Date; ends_at: Date; title: string | null }>(
        'SELECT starts_at, ends_at, title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, tb.calendarEventId],
      ),
    );
    expect(calRow.rows[0]?.starts_at.toISOString()).toBe(atIso(day, 660));
    expect(calRow.rows[0]?.ends_at.toISOString()).toBe(atIso(day, 750));
    expect(calRow.rows[0]?.title).toBeNull();

    // Sync 3: loop prevention -> zero redundant PUTs and zero revision bump.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(srv.puts).toHaveLength(1);
    const afterLoop = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(afterLoop.revision).toBe(moved.revision);

    // Audit log must never expose private to-do titles.
    const audits = await admin((c) =>
      c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'notes.todo.calendar_inbound_reconcile'`,
        [o.orgId],
      ),
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audits.rows)).not.toContain(secretTitle);
  });

  it('reconciles CalDAV external delete (404/410) by untimeblocking without deleting the to-do', async () => {
    const o = await createTestOrg();
    const day = nextWorkday(2);
    const title = 'Gọi xác nhận nhà cung cấp';
    const basePath = `/dav/${randomUUID().slice(0, 8)}/work/`;
    const srv = createInMemoryCaldavServer(basePath);

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '10:00',
      durationMinutes: 45,
      timeZone: VN,
    });

    const conn = await connectCaldav(o, o.member, basePath);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: true,
    });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    const resourcePath = `${basePath}ludy-${externalId}.ics`;

    // Sync 1: write masked generic busy block out.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(srv.puts).toHaveLength(1);
    expect(srv.puts[0]?.body).toContain(TODO_WRITEBACK_GENERIC_SUMMARY);
    expect(srv.puts[0]?.body).not.toContain(title);

    // User deletes event in Apple Calendar -> server returns 410 Gone on GET.
    srv.store.delete(resourcePath);
    srv.getStatusOverride.set(resourcePath, 410);

    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );

    const cleared = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(cleared.status).toBe('open');
    expect(cleared.deletedAt).toBeNull();
    expect(cleared.title).toBe(title);
    expect(cleared.dueOn).toBe(day);
    expect(cleared.dueAt).toBeNull();
    expect(cleared.calendarEventId).toBeNull();
    expect(cleared.durationMinutes).toBeNull();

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

    // Sync 3: link is removed -> zero further PUT, DELETE, or GET calls.
    const callsBefore = srv.calls.length;
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    const getCallsAfter = srv.calls.slice(callsBefore).filter((c) => c.method === 'GET');
    expect(getCallsAfter).toHaveLength(0);
    expect(srv.puts).toHaveLength(1);
    expect(srv.deletes).toHaveLength(0);
  });

  it('enforces guardrails: 500 transient error, out-of-window events, scope/opt-out, tenant/author isolation, and worker-only EXECUTE', async () => {
    const o = await createTestOrg();
    const otherOrg = await createTestOrg();
    const day = nextWorkday(2);
    const farDay = addTodoLocalDays(day, 12);
    const basePath = `/dav/${randomUUID().slice(0, 8)}/guard/`;
    const srv = createInMemoryCaldavServer(basePath);

    // Verify ludy_worker remains the sole role with EXECUTE privilege after forward migration.
    const privs = await admin((c) =>
      c.query<{ role: string }>(
        `SELECT r AS role
           FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']) r
          WHERE has_function_privilege(r, 'ludy_notes.todo_calendar_inbound_reconcile(uuid,uuid,uuid,text,timestamptz,integer,timestamptz)', 'EXECUTE')`,
      ),
    );
    expect(privs.rows.map((r) => r.role)).toEqual(['ludy_worker']);

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc trong cửa sổ CalDAV' });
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

    const conn = await connectCaldav(o, o.member, basePath);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: true,
    });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    const farExternalId = writeBackEventId(o.orgId, farTb.calendarEventId, conn.connectionId);
    const resourcePath = `${basePath}ludy-${externalId}.ics`;
    const farResourcePath = `${basePath}ludy-${farExternalId}.ics`;

    // Initial write-back of both todos.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(srv.puts).toHaveLength(2);

    // 1. Out-of-window (+12d) resource is deleted remotely, yet NEVER fetched or untimeblocked.
    srv.store.delete(farResourcePath);
    const getsBeforeFar = srv.calls.filter((c) => c.method === 'GET' && c.path === farResourcePath).length;
    expect(getsBeforeFar).toBe(0);

    // 2. Transient 500 on GET ludy-<externalId>.ics must NEVER untimeblock the todo.
    srv.getStatusOverride.set(resourcePath, 500);
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).calendarEventId).toBe(tb.calendarEventId);
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId: farTodoId })).calendarEventId).toBe(farTb.calendarEventId);
    expect(srv.calls.filter((c) => c.method === 'GET' && c.path === farResourcePath)).toHaveLength(0);

    // 3. Cross-member isolation: other member's CalDAV connection cannot reconcile member's todo.
    const otherConn = await connectCaldav(o, o.other, `/dav/${randomUUID().slice(0, 8)}/other/`);
    await o.exec(o.other, 'kernel.calendar.write_back_todos.set', {
      connectionId: otherConn.connectionId,
      writeBackTodos: true,
    });
    const crossMember = await worker.execute<{ reconciled: boolean }>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: otherConn.connectionId,
        eventId: tb.calendarEventId,
        action: 'reschedule',
        startsAt: atIso(day, 720),
        durationMinutes: 60,
      },
      { actor: { type: 'system', component: 'test' }, orgId: o.orgId },
    );
    expect(crossMember.reconciled).toBe(false);

    // 4. Cross-tenant isolation: another org's CalDAV connection cannot reconcile org 1's todo.
    const foreignConn = await connectCaldav(otherOrg, otherOrg.member, `/dav/${randomUUID().slice(0, 8)}/foreign/`);
    await otherOrg.exec(otherOrg.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: foreignConn.connectionId,
      writeBackTodos: true,
    });
    const crossTenant = await worker.execute<{ reconciled: boolean }>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: foreignConn.connectionId,
        eventId: tb.calendarEventId,
        action: 'reschedule',
        startsAt: atIso(day, 720),
        durationMinutes: 60,
      },
      { actor: { type: 'system', component: 'test' }, orgId: otherOrg.orgId },
    );
    expect(crossTenant.reconciled).toBe(false);

    // 5. Missing caldav.write scope -> refused.
    const readOnlyCaldav = await connectCaldav(o, o.member, `/dav/${randomUUID().slice(0, 8)}/ro/`, ['caldav']);
    const noScope = await worker.execute<{ reconciled: boolean }>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: readOnlyCaldav.connectionId,
        eventId: tb.calendarEventId,
        action: 'reschedule',
        startsAt: atIso(day, 720),
        durationMinutes: 60,
      },
      { actor: { type: 'system', component: 'test' }, orgId: o.orgId },
    );
    expect(noScope.reconciled).toBe(false);

    // 6. write_back_todos = false -> direct reconcile refused and original time preserved.
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: false,
    });
    const optedOut = await worker.execute<{ reconciled: boolean }>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: conn.connectionId,
        eventId: tb.calendarEventId,
        action: 'reschedule',
        startsAt: atIso(day, 720),
        durationMinutes: 60,
      },
      { actor: { type: 'system', component: 'test' }, orgId: o.orgId },
    );
    expect(optedOut.reconciled).toBe(false);
    expect((await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId })).dueAt).toBe(atIso(day, 540));
  });

  it('does not overwrite a concurrent local timeblock edit made while CalDAV GET is in flight', async () => {
    const o = await createTestOrg();
    const day = nextWorkday(2);
    const basePath = `/dav/${randomUUID().slice(0, 8)}/race/`;
    const srv = createInMemoryCaldavServer(basePath);

    const { todoId } = await o.exec<TodoWritten>(o.member, 'notes.todo.create', { title: 'Việc sửa giờ song song' });
    const tb = await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const conn = await connectCaldav(o, o.member, basePath);
    await o.exec(o.member, 'kernel.calendar.write_back_todos.set', {
      connectionId: conn.connectionId,
      writeBackTodos: true,
    });

    const externalId = writeBackEventId(o.orgId, tb.calendarEventId, conn.connectionId);
    const resourcePath = `${basePath}ludy-${externalId}.ics`;

    // Sync 1: initial outbound write of 09:00..10:00.
    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    expect(srv.puts).toHaveLength(1);
    const beforeRace = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });

    // CalDAV holds a stale move to 11:00..12:00, but while GET is in flight the member edits locally to 15:00..15:45.
    srv.store.set(resourcePath, appleMovedIcs(externalId, day, '1100', '1200'));
    let localEditApplied = false;
    srv.setOnGet(async (path) => {
      if (path !== resourcePath || localEditApplied) return;
      localEditApplied = true;
      await o.exec<TodoTimeblocked>(o.member, 'notes.todo.timeblock', {
        todoId,
        revision: beforeRace.revision,
        dueOn: day,
        dueTime: '15:00',
        durationMinutes: 45,
        timeZone: VN,
      });
    });

    await runCalendarSync(
      { runtime: worker, broker: vault, adapters: { caldav: srv.adapter } },
      { orgId: o.orgId, connectionId: conn.connectionId },
    );
    srv.setOnGet(null);

    expect(localEditApplied).toBe(true);
    const afterRace = await o.query<TodoSummary>(o.member, 'notes.todo.get', { todoId });
    expect(afterRace.dueAt).toBe(atIso(day, 900));
    expect(afterRace.durationMinutes).toBe(45);
  });
});
