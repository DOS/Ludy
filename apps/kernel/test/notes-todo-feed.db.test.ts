// SPDX-License-Identifier: AGPL-3.0-only
// Personal to-do .ics / webcal:// subscription feed on PostgreSQL 17 (Wave 14A Slice 3, #6752, ADR-0067):
// - Author-only isolation (only the owner's open, non-deleted to-dos with due_on appear; never another member's).
// - SHA-256 token hashing only (never plaintext in DB or audit; 404 opaque for malformed, unknown, or revoked tokens).
// - Default generic SUMMARY ("Bận - Việc cá nhân") unless include_titles = true is explicitly enabled.
// - All-day VEVENT (VALUE=DATE) for due_on-only to-dos and timed DTSTART/DTEND for timeblocked to-dos.
// - Immediate revocation on member removal / viewer downgrade (even when Notes is off), plus disabled account,
//   closed org, NOTES module off, billing unentitled gating, member_items_purge, org_purge, and SQL role grants.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  addTodoLocalDays,
  zonedDate,
  type TodoFeedCreated,
  type TodoFeedView,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { notesTodoFeed, type NotesTodoFeed } from '../src/notes-todo-feed.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const SYSTEM = { type: 'system' as const, component: 'test.notes.todo_feed' };
const suite = ADMIN ? describe : describe.skip;

suite('notes personal to-do ICS feed on PostgreSQL (#6752)', () => {
  const dbName = `ludy_test_notes_todo_feed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let unentitledApp: Runtime;
  let worker: Runtime;
  let http: (options?: { limit?: RateLimiter; runtime?: Runtime }) => ReturnType<typeof createHttpApp>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const register = (db: Db, entitlements?: () => Promise<readonly string[]>) =>
    new Runtime(db, { manifests: TEST_MANIFESTS, ...(entitlements ? { entitlements } : {}) }).register({
      commands: [
        ...kernelCommands,
        ...notesCommands,
        orgPurgeCommand({ store: { deleteMany: async () => 0 } as unknown as BlobStore }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });

  async function org() {
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${who}-${randomUUID().slice(0, 8)}@todofeed.test`,
        name: null,
      });
    const owner = await person('owner');
    const { orgId } = await createOrg(app, asUser(owner), `Sổ việc ${randomUUID().slice(0, 6)}`);
    const [a, b, viewer] = [await person('a'), await person('b'), await person('viewer')];
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, a, b, viewer],
      ),
    );
    const slug = (await admin((c) => c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))).rows[0]
      ?.slug as string;

    const exec = <T>(userId: string, command: string, input: unknown = {}) =>
      app.execute<T>(command, input, { actor: asUser(userId), orgId });
    const getFeed = (userId: string) => app.query<TodoFeedView | null>('notes.todo_feed.get', {}, { actor: asUser(userId), orgId });
    return { orgId, slug, owner, a, b, viewer, exec, getFeed };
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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    app = register(createDb(appPool));
    unentitledApp = register(createDb(appPool), async () => []);
    worker = register(createDb(workerPool));

    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'test-app-pw'),
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-todo-feed-01234',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    http = (options) =>
      createHttpApp({
        config,
        runtime: options?.runtime ?? app,
        store: {} as BlobStore,
        authenticate: createAuthenticator(config, createDb(appPool)),
        pool: appPool,
        aiEnabled: false,
        ...(options?.limit ? { calendarFeedLimit: options.limit } : {}),
      });
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('serves author-only open due to-dos with masked titles by default, all-day VALUE=DATE, and timed timeblocks', async () => {
    const o = await org();
    const dayAll = zonedDate(VN, Date.now() + 2 * DAY_MS);
    const dayBlocked = zonedDate(VN, Date.now() + 3 * DAY_MS);
    const dayFarFuture = zonedDate(VN, Date.now() + 120 * DAY_MS);

    const allDayTodo = await o.exec<TodoWritten>(o.a, 'notes.todo.create', {
      title: 'Ký hợp đồng bí mật với khách hàng X',
      dueOn: dayAll,
      timeZone: VN,
    });
    const blockedTodo = await o.exec<TodoWritten>(o.a, 'notes.todo.create', {
      title: 'Gặp kế toán trưởng kiểm tra sổ 2026',
      dueOn: dayBlocked,
      timeZone: VN,
    });
    await o.exec(o.a, 'notes.todo.timeblock', {
      todoId: blockedTodo.todoId,
      dueOn: dayBlocked,
      dueTime: '09:30',
      durationMinutes: 60,
      timeZone: VN,
    });

    // Done, deleted, no-due, past-horizon, and another member's to-dos must not appear.
    const doneTodo = await o.exec<TodoWritten>(o.a, 'notes.todo.create', {
      title: 'Việc đã xong',
      dueOn: dayAll,
      timeZone: VN,
    });
    await o.exec(o.a, 'notes.todo.complete', { todoId: doneTodo.todoId });
    const trashedTodo = await o.exec<TodoWritten>(o.a, 'notes.todo.create', {
      title: 'Việc đã xóa',
      dueOn: dayAll,
      timeZone: VN,
    });
    await o.exec(o.a, 'notes.todo.delete', { todoId: trashedTodo.todoId });
    await o.exec(o.a, 'notes.todo.create', { title: 'Việc không hạn', timeZone: VN });
    await o.exec(o.a, 'notes.todo.create', { title: 'Việc ngoài khung 90 ngày', dueOn: dayFarFuture, timeZone: VN });
    await o.exec(o.b, 'notes.todo.create', { title: 'Việc riêng của B', dueOn: dayAll, timeZone: VN });

    const created = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', {});
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.includeTitles).toBe(false);

    // SQL definer masks titles to NULL when include_titles = false.
    const feed = (await notesTodoFeed(app, created.token)) as NotesTodoFeed;
    expect(feed.slug).toBe(o.slug);
    expect(feed.includeTitles).toBe(false);
    expect(feed.events.map((e) => [e.id, e.dueOn, e.durationMinutes, e.title])).toEqual([
      [allDayTodo.todoId, dayAll, null, null],
      [blockedTodo.todoId, dayBlocked, 60, null],
    ]);
    const serialized = JSON.stringify(feed);
    expect(serialized).not.toContain('khách hàng X');
    expect(serialized).not.toContain('kế toán trưởng');
    expect(serialized).not.toContain('Việc riêng của B');
    for (const id of [o.orgId, o.a, o.b, o.owner]) expect(serialized).not.toContain(id);

    // HTTP /cal/<token>.ics renders masked SUMMARY, all-day VALUE=DATE, timed DTSTART/DTEND, and PT15M refresh.
    const resMasked = await http().request(`/cal/${created.token}.ics`);
    expect(resMasked.status).toBe(200);
    expect(resMasked.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    expect(resMasked.headers.get('cache-control')).toBe('no-store');
    expect(resMasked.headers.get('referrer-policy')).toBe('no-referrer');
    const icsMasked = (await resMasked.text()).replace(/\r\n /g, '');
    expect(icsMasked).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT15M\r\n');
    expect(icsMasked.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(icsMasked).toContain(`DTSTART;VALUE=DATE:${dayAll.replaceAll('-', '')}\r\n`);
    expect(icsMasked).toContain(`DTEND;VALUE=DATE:${addTodoLocalDays(dayAll, 1).replaceAll('-', '')}\r\n`);
    expect(icsMasked).toContain('SUMMARY:Bận - Việc cá nhân\r\n');
    expect(icsMasked).not.toContain('khách hàng X');
    expect(icsMasked).not.toContain('kế toán trưởng');

    // Enabling include_titles explicitly exposes titles; disabling masks them again.
    await o.exec(o.a, 'notes.todo_feed.set_include_titles', { includeTitles: true });
    const resTitles = await http().request(`/cal/${created.token}.ics`);
    expect(resTitles.status).toBe(200);
    const icsTitles = (await resTitles.text()).replace(/\r\n /g, '');
    expect(icsTitles).toContain('SUMMARY:Ký hợp đồng bí mật với khách hàng X\r\n');
    expect(icsTitles).toContain('SUMMARY:Gặp kế toán trưởng kiểm tra sổ 2026\r\n');

    await o.exec(o.a, 'notes.todo_feed.set_include_titles', { includeTitles: false });
    const resReMasked = await http().request(`/cal/${created.token}.ics`);
    expect(resReMasked.status).toBe(200);
    const icsReMasked = (await resReMasked.text()).replace(/\r\n /g, '');
    expect(icsReMasked).not.toContain('khách hàng X');
    expect(icsReMasked).toContain('SUMMARY:Bận - Việc cá nhân\r\n');

    // Opaque 404 on malformed or non-.ics routes.
    expect((await http().request(`/cal/${created.token}`)).status).toBe(404);
    expect((await http().request(`/cal/${'x'.repeat(43)}.ics`)).status).toBe(404);
    expect((await http().request('/cal/short.ics')).status).toBe(404);
  });

  it('stores only SHA-256 hashes, enforces one live feed per member, and revokes cleanly', async () => {
    const o = await org();
    expect(await o.getFeed(o.a)).toBeNull();

    const first = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', {});
    const second = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', { includeTitles: true });
    expect(await notesTodoFeed(app, first.token)).toBeNull();
    expect((await http().request(`/cal/${first.token}.ics`)).status).toBe(404);
    expect(await notesTodoFeed(app, second.token)).toMatchObject({ slug: o.slug, includeTitles: true });

    // Rotating without specifying includeTitles preserves existing includeTitles = true.
    const third = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', {});
    expect(third.includeTitles).toBe(true);
    expect(await notesTodoFeed(app, second.token)).toBeNull();
    expect(await notesTodoFeed(app, third.token)).toMatchObject({ slug: o.slug, includeTitles: true });

    const stored = await admin(async (c) =>
      (
        await c.query<{ token_sha256: string }>(
          'SELECT token_sha256 FROM ludy_notes.todo_feed WHERE org_id = $1 AND owner_user_id = $2 AND revoked_at IS NULL',
          [o.orgId, o.a],
        )
      ).rows,
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.token_sha256).toMatch(/^[0-9a-f]{64}$/);

    const audit = await admin(async (c) =>
      JSON.stringify(
        (await c.query("SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'notes.todo_feed.%'", [o.orgId])).rows,
      ),
    );
    expect(audit).toContain('notes.todo_feed.create');
    for (const t of [first.token, second.token, third.token]) expect(audit).not.toContain(t);

    // Another member's feed stays independent.
    const theirs = await o.exec<TodoFeedCreated>(o.b, 'notes.todo_feed.create', {});
    expect(await o.getFeed(o.a)).toMatchObject({ includeTitles: true });
    expect(await o.getFeed(o.b)).toMatchObject({ includeTitles: false });

    expect(await o.exec(o.a, 'notes.todo_feed.revoke')).toEqual({ revoked: true });
    expect(await o.exec(o.a, 'notes.todo_feed.revoke')).toEqual({ revoked: false });
    await expect(o.exec(o.a, 'notes.todo_feed.set_include_titles', { includeTitles: true })).rejects.toMatchObject({
      code: 'TODO_FEED_NOT_FOUND',
      status: 404,
    });
    expect(await notesTodoFeed(app, third.token)).toBeNull();
    expect((await http().request(`/cal/${third.token}.ics`)).status).toBe(404);
    expect(await notesTodoFeed(app, theirs.token)).toMatchObject({ slug: o.slug });
  });

  it('refuses viewers, gates on NOTES module switch & billing entitlement, and allows runsWhenOff revoke', async () => {
    const o = await org();
    await expect(o.exec(o.viewer, 'notes.todo_feed.create')).rejects.toMatchObject({ status: 403 });
    await expect(o.exec(o.viewer, 'notes.todo_feed.set_include_titles', { includeTitles: true })).rejects.toMatchObject({ status: 403 });
    await expect(o.exec(o.viewer, 'notes.todo_feed.revoke')).rejects.toMatchObject({ status: 403 });

    const created = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', {});
    expect((await http().request(`/cal/${created.token}.ics`)).status).toBe(200);

    // Billing unentitled runtime refuses with opaque 404.
    expect(await notesTodoFeed(unentitledApp, created.token)).toBeNull();
    expect((await http({ runtime: unentitledApp }).request(`/cal/${created.token}.ics`)).status).toBe(404);

    // Switching notes module off gates public reads to 404, while notes.todo_feed.revoke (runsWhenOff) still works.
    await app.execute('kernel.org.set_app', { module: 'notes', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(await notesTodoFeed(app, created.token)).toBeNull();
    expect((await http().request(`/cal/${created.token}.ics`)).status).toBe(404);
    expect(await o.exec(o.a, 'notes.todo_feed.revoke')).toEqual({ revoked: true });
  });

  it('immediately revokes todo_feed on member removal or viewer downgrade (even when Notes is off) and handles disabled users & closed orgs', async () => {
    const o = await org();
    const feedA = await o.exec<TodoFeedCreated>(o.a, 'notes.todo_feed.create', {});
    const feedB = await o.exec<TodoFeedCreated>(o.b, 'notes.todo_feed.create', {});
    const feedOwner = await o.exec<TodoFeedCreated>(o.owner, 'notes.todo_feed.create', {});

    // Turn Notes off before member events fire to prove runsWhenOff keeps immediate revocation working.
    await app.execute('kernel.org.set_app', { module: 'notes', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });

    await app.execute('kernel.member.remove', { userId: o.a }, { actor: asMfa(o.owner), orgId: o.orgId });
    await app.execute('kernel.member.change_role', { userId: o.b, role: 'viewer' }, { actor: asMfa(o.owner), orgId: o.orgId });

    const events = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type IN ('kernel.member.removed', 'kernel.member.role_changed') ORDER BY id",
          [o.orgId],
        )
      ).rows,
    );
    let revokedCount = 0;
    for (const ev of events) {
      const res = await worker.execute<{ revoked: number }>('notes.todo_feed.revoke_for_member', { eventId: ev.id }, { actor: SYSTEM, orgId: o.orgId });
      revokedCount += res.revoked;
    }
    expect(revokedCount).toBe(2);

    // Re-turn Notes on and re-add A / re-promote B: old feeds stay permanently revoked.
    await app.execute('kernel.org.set_app', { module: 'notes', enabled: true }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, o.a]));
    await app.execute('kernel.member.change_role', { userId: o.b, role: 'member' }, { actor: asMfa(o.owner), orgId: o.orgId });

    expect(await notesTodoFeed(app, feedA.token)).toBeNull();
    expect(await notesTodoFeed(app, feedB.token)).toBeNull();
    expect(await notesTodoFeed(app, feedOwner.token)).toMatchObject({ slug: o.slug });

    // Disabled user_account immediately stops feed.
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.owner]));
    expect(await notesTodoFeed(app, feedOwner.token)).toBeNull();
    expect((await http().request(`/cal/${feedOwner.token}.ics`)).status).toBe(404);

    // Re-enable owner, then close org -> feed stops.
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.owner]));
    expect(await notesTodoFeed(app, feedOwner.token)).toMatchObject({ slug: o.slug });
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1", [o.orgId]));
    expect(await notesTodoFeed(app, feedOwner.token)).toBeNull();
  });

  it('stamps created_at on the DB clock so skewed API clocks never bypass revoke_for_member', async () => {
    const o = await org();
    const createSkewed = async (user: string, skewMs: number) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + skewMs);
      try {
        return await o.exec<TodoFeedCreated>(user, 'notes.todo_feed.create', {});
      } finally {
        vi.useRealTimers();
      }
    };
    const early = await createSkewed(o.a, 3_600_000);
    await app.execute('kernel.member.remove', { userId: o.a }, { actor: asMfa(o.owner), orgId: o.orgId });
    const removedId = (
      await admin((c) =>
        c.query<{ id: string }>(
          "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.member.removed' ORDER BY id DESC LIMIT 1",
          [o.orgId],
        ),
      )
    ).rows[0]?.id as string;
    expect(await worker.execute('notes.todo_feed.revoke_for_member', { eventId: removedId }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ revoked: 1 });
    expect(await notesTodoFeed(app, early.token)).toBeNull();

    // Re-add user and create a feed with API clock behind: created_at is newer than the old removal event.
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, o.a]));
    const late = await createSkewed(o.a, -3_600_000);
    expect(await worker.execute('notes.todo_feed.revoke_for_member', { eventId: removedId }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ revoked: 0 });
    expect(await notesTodoFeed(app, late.token)).toMatchObject({ slug: o.slug });
  });

  it('cleans up ludy_notes.todo_feed in member_items_purge and org_purge, and locks down SQL grants', async () => {
    const o = await org();
    await o.exec(o.a, 'notes.todo_feed.create', {});
    await o.exec(o.owner, 'notes.todo_feed.create', {});

    // Simulate a member removed > 30 days ago: member_items_purge deletes their todo_feed row.
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.a]));
    const purgedMember = await worker.execute<{ removed: number }>('notes.member_items.purge', { userId: o.a }, { actor: SYSTEM, orgId: o.orgId });
    expect(purgedMember.removed).toBe(1);

    const remainingBeforeOrgPurge = await admin(async (c) =>
      (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_notes.todo_feed WHERE org_id = $1', [o.orgId])).rows[0]?.n,
    );
    expect(remainingBeforeOrgPurge).toBe(1);

    // org_purge deletes remaining ludy_notes.todo_feed rows cleanly.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [o.orgId, o.owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 })],
      );
    });
    const purgedOrg = await worker.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId: o.orgId },
    );
    expect(purgedOrg.counts.deleted['ludy_notes.todo_feed']).toBe(1);

    // SQL grant assertions.
    const appFnGrants = await admin(async (c) =>
      (
        await c.query<{ routine_name: string; grantee: string }>(
          "SELECT routine_name, grantee FROM information_schema.role_routine_grants WHERE routine_schema = 'ludy_notes' AND routine_name IN ('public_page_org', 'todo_feed_events', 'todo_feed_revoke_for_member') AND grantee NOT IN ('postgres') ORDER BY 1, 2",
        )
      ).rows,
    );
    expect(appFnGrants).toEqual([
      { routine_name: 'public_page_org', grantee: 'ludy_app' },
      { routine_name: 'todo_feed_events', grantee: 'ludy_app' },
      { routine_name: 'todo_feed_revoke_for_member', grantee: 'ludy_worker' },
    ]);

    const tenantUpdateCols = await admin(async (c) =>
      (
        await c.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'ludy_tenant' AND table_schema = 'ludy_notes' AND table_name = 'todo_feed' AND privilege_type = 'UPDATE' ORDER BY 1",
        )
      ).rows.map((r) => r.column_name),
    );
    expect(tenantUpdateCols).toEqual(['include_titles', 'revoked_at', 'updated_at']);

    const w = await workerPool.connect();
    try {
      await expect(w.query("SELECT ludy_notes.todo_feed_events('x')")).rejects.toMatchObject({ code: '42501' });
    } finally {
      w.release();
    }
  });
});
