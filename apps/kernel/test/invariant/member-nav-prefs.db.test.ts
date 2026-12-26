// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): security, CHECK validation, RLS, ownership column locks, non-user actor denial,
// recipient-scoped SSE stream invalidation, and org_purge cleanup for ludy_kernel.member_nav_prefs (#12196).
// Keep this file self-contained: import package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MemberNavPrefsSetInput, MemberNavPrefsView } from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { ConcurrencyLimiter } from '../../src/concurrency.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp, type StreamDeps } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { StreamHub, createDbTicketStore, createPgNotificationSource } from '../../src/stream.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'member-nav-prefs-invariant-secret-0123456789-abcdefghij';
const ISSUER = 'http://localhost:9999';

const suite = ADMIN ? describe : describe.skip;

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

suite('invariant: member_nav_prefs security, RLS, CHECK, recipient stream, and org_purge (#12196)', () => {
  const dbName = `ludy_test_nav_prefs_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let hub: StreamHub;
  let httpApp: ReturnType<typeof createHttpApp>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asApp<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: appUrl }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@nav-inv.test`, name: null });

  async function setupOrg() {
    const owner = await person('owner');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Nav Inv ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member, viewer],
      );
    });
    return { orgId, slug, owner, member, viewer };
  }

  const getPrefs = (orgId: string, userId: string) =>
    rt.query<MemberNavPrefsView>('kernel.member_nav_prefs.get', {}, { actor: asUser(userId), orgId });

  const setPrefs = (orgId: string, userId: string, input: MemberNavPrefsSetInput) =>
    rt.execute<MemberNavPrefsView>('kernel.member_nav_prefs.set', input, { actor: asUser(userId), orgId });

  async function jwtToken(email: string, subject: string, session: string) {
    return new SignJWT({ role: 'authenticated', email, session_id: session, is_anonymous: false, aal: 'aal1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function setupHttpUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const acc = { subject: randomUUID(), email: `${tag}@stream-nav.test`, session: randomUUID() };
    const token = await jwtToken(acc.email, acc.subject, acc.session);
    const res = await httpApp.request('/api/rpc/me/get', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { json?: { userId: string }; userId?: string };
    const userId = (body.json ?? body).userId as string;
    return { ...acc, token, userId };
  }

  async function openStream(token: string, orgSlug: string) {
    const issued = await httpApp.request('/api/stream/tickets', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-ludy-org': orgSlug },
    });
    expect(issued.status).toBe(200);
    const { ticket } = (await issued.json()) as { ticket: string };
    const response = await httpApp.request(`/api/stream?ticket=${ticket}`, {
      headers: { 'x-forwarded-for': '198.51.100.3' },
    });
    expect(response.status).toBe(200);
    const events: SseEvent[] = [];
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const lines = block.split('\n');
            const event = lines.find((l) => l.startsWith('event: '))?.slice(7);
            const data = lines.find((l) => l.startsWith('data: '))?.slice(6);
            if (event && data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
          }
        }
      } catch {
        // stream closed
      }
    })();
    const waitFor = async (predicate: (e: SseEvent[]) => boolean, ms: number) => {
      const until = Date.now() + ms;
      while (!predicate(events)) {
        if (Date.now() > until) throw new Error(`timed out waiting for SSE event; got ${JSON.stringify(events)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitFor((e) => e.some((x) => x.event === 'ready'), 5_000);
    return { events, waitFor, cancel: () => reader.cancel().catch(() => {}) };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();

    const worker = new URL(adminUrl);
    worker.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerUrl = worker.toString();

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 2 }, dbIds);
    db = createDb(pool);

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      TRUSTED_PROXY_HOPS: '1',
    });
    const registry = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    hub = new StreamHub(createPgNotificationSource({ connectionString: appUrl }));
    hub.start();
    const stream: StreamDeps = {
      hub,
      tickets: createDbTicketStore(pool),
      slots: new ConcurrencyLimiter({ total: 50, perKey: 10 }),
      recheckSeconds: 1,
    };
    httpApp = createHttpApp({
      config,
      runtime: rt,
      store: new LocalDiskStore(joinPath(tmpdir(), dbName)),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      rateLimiter: null,
      stream,
    });
    const until = Date.now() + 10_000;
    while (!hub.ready) {
      if (Date.now() > until) throw new Error('stream listener did not start');
      await new Promise((r) => setTimeout(r, 25));
    }
  }, 120_000);

  afterAll(async () => {
    await hub?.stop();
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces member_nav_prefs_ok CHECK constraint for invalid URLs, traversal, duplicates, and >50 entries', async () => {
    const o = await setupOrg();

    // Valid empty array and valid canonical paths pass.
    expect((await admin((c) => c.query<{ ok: boolean }>('SELECT ludy_kernel.member_nav_prefs_ok($1::text[]) AS ok', [[]]))).rows[0]?.ok).toBe(true);
    expect(
      (await admin((c) => c.query<{ ok: boolean }>('SELECT ludy_kernel.member_nav_prefs_ok($1::text[]) AS ok', [['/$slug/tasks', '/$slug/social/inbox']]))).rows[0]
        ?.ok,
    ).toBe(true);

    const invalidPayloads: string[][] = [
      ['https://evil.example/phish'],
      ['//evil.example/phish'],
      ['/acme/tasks'],
      ['/$slug/../settings'],
      ['/$slug/tasks//extra'],
      ['/$slug/Tasks'],
      ['/$slug/tasks?x=1'],
      ['/$slug/tasks', '/$slug/tasks'],
      [`/$slug/${'a'.repeat(130)}`],
      Array.from({ length: 51 }, (_, i) => `/$slug/item-${i}`),
    ];

    for (const paths of invalidPayloads) {
      const fnCheck = await admin((c) => c.query<{ ok: boolean }>('SELECT ludy_kernel.member_nav_prefs_ok($1::text[]) AS ok', [paths]));
      expect(fnCheck.rows[0]?.ok, `member_nav_prefs_ok(${JSON.stringify(paths)})`).toBe(false);
      await expect(
        asApp(o.orgId, o.owner, (c) =>
          c.query('INSERT INTO ludy_kernel.member_nav_prefs (org_id, user_id, pinned_paths) VALUES ($1, $2, $3::text[])', [o.orgId, o.owner, paths]),
        ),
        `CHECK insert(${JSON.stringify(paths)})`,
      ).rejects.toMatchObject({ code: '23514' });
    }

    // NULL explicitly returns false, never NULL.
    const nullCheck = await admin((c) => c.query<{ ok: boolean }>('SELECT ludy_kernel.member_nav_prefs_ok(NULL::text[]) AS ok'));
    expect(nullCheck.rows[0]?.ok).toBe(false);
  });

  it('enforces cross-org isolation, own-member RLS, and ownership column update locks', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    await setPrefs(orgA.orgId, orgA.owner, { pinnedPaths: ['/$slug/tasks', '/$slug/deals'] });
    await setPrefs(orgA.orgId, orgA.member, { pinnedPaths: ['/$slug/social/inbox'] });

    // API isolation across members and orgs.
    expect((await getPrefs(orgA.orgId, orgA.viewer)).pinnedPaths).toEqual([]);
    expect((await getPrefs(orgA.orgId, orgA.member)).pinnedPaths).toEqual(['/$slug/social/inbox']);
    expect((await getPrefs(orgA.orgId, orgA.owner)).pinnedPaths).toEqual(['/$slug/tasks', '/$slug/deals']);
    expect((await getPrefs(orgB.orgId, orgB.owner)).pinnedPaths).toEqual([]);

    // Direct SQL RLS under app login user context:
    expect(
      await asApp(orgA.orgId, orgA.member, async (c) =>
        (await c.query<{ user_id: string }>('SELECT user_id FROM ludy_kernel.member_nav_prefs')).rows.map((r) => r.user_id),
      ),
    ).toEqual([orgA.member]);

    expect(
      await asApp(orgB.orgId, orgB.owner, async (c) => (await c.query('SELECT 1 FROM ludy_kernel.member_nav_prefs')).rowCount),
    ).toBe(0);

    await expect(
      asApp(orgA.orgId, orgA.viewer, (c) =>
        c.query(`INSERT INTO ludy_kernel.member_nav_prefs (org_id, user_id, pinned_paths) VALUES ($1, $2, '{"/$slug/tasks"}'::text[])`, [
          orgA.orgId,
          orgA.owner,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await asApp(orgA.orgId, orgA.viewer, async (c) => (await c.query('DELETE FROM ludy_kernel.member_nav_prefs')).rowCount)).toBe(0);

    // Identity and ownership columns cannot be updated by tenant role.
    await expect(
      asApp(orgA.orgId, orgA.member, (c) => c.query('UPDATE ludy_kernel.member_nav_prefs SET id = $1', [randomUUID()])),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(orgA.orgId, orgA.member, (c) => c.query('UPDATE ludy_kernel.member_nav_prefs SET user_id = $1', [orgA.viewer])),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(orgA.orgId, orgA.member, (c) => c.query('UPDATE ludy_kernel.member_nav_prefs SET org_id = $1', [orgB.orgId])),
    ).rejects.toThrow(/permission denied/);
  });

  it('refuses system, org-chart agent, and member_vy actors at runtime and in database RLS/triggers', async () => {
    const o = await setupOrg();
    await setPrefs(o.orgId, o.owner, { pinnedPaths: ['/$slug/tasks'] });

    const systemActor = { type: 'system' as const, component: 'kernel.test' };
    await expect(workerRt.query('kernel.member_nav_prefs.get', {}, { actor: systemActor, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      workerRt.execute('kernel.member_nav_prefs.set', { pinnedPaths: ['/$slug/deals'] }, { actor: systemActor, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const posId = randomUUID();
    const orgAgentId = randomUUID();
    const orgRunId = randomUUID();
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, created_by, kind)
         VALUES ($1, $2, 'finance.chief_accountant', 'Ly', $3, 'org_chart')`,
        [o.orgId, orgAgentId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, status)
         VALUES ($1, $2, 'Finance', 'finance', 'finance.chief_accountant', $3, 'active')`,
        [o.orgId, posId, orgAgentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'finance.home', 'running', true, pg_catalog.now(), pg_catalog.now() + interval '4 hours')`,
        [o.orgId, orgRunId, orgAgentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [o.orgId, vyAgentId, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'notes.summary', 'running', true, pg_catalog.now(), pg_catalog.now() + interval '4 hours')`,
        [o.orgId, vyRunId, vyAgentId],
      );
      await c.query('COMMIT');
    });

    const orgAgentActor = { type: 'agent' as const, agentId: orgAgentId, positionId: posId, runId: orgRunId };
    const memberVyActor = { type: 'agent' as const, agentId: vyAgentId, positionId: null, runId: vyRunId, memberVy: true as const };

    await expect(workerRt.query('kernel.member_nav_prefs.get', {}, { actor: orgAgentActor, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      workerRt.execute('kernel.member_nav_prefs.set', { pinnedPaths: ['/$slug/tasks'] }, { actor: orgAgentActor, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(workerRt.query('kernel.member_nav_prefs.get', {}, { actor: memberVyActor, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      workerRt.execute('kernel.member_nav_prefs.set', { pinnedPaths: ['/$slug/tasks'] }, { actor: memberVyActor, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Direct SQL under member_vy sealed context reads 0 rows and refuses writes via agent_write_guard.
    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [o.orgId, vyAgentId, vyRunId]);
      const seen = await workerClient.query('SELECT 1 FROM ludy_kernel.member_nav_prefs');
      expect(seen.rowCount).toBe(0);
      await workerClient.query('SAVEPOINT sp_insert');
      await expect(
        workerClient.query(
          `INSERT INTO ludy_kernel.member_nav_prefs (org_id, user_id, pinned_paths) VALUES ($1, $2, '{"/$slug/tasks"}'::text[])`,
          [o.orgId, o.owner],
        ),
      ).rejects.toMatchObject({ code: '42501', message: 'AGENT_FORBIDDEN' });
      await workerClient.query('ROLLBACK TO SAVEPOINT sp_insert');
      const updated = await workerClient.query('UPDATE ludy_kernel.member_nav_prefs SET updated_at = pg_catalog.now()');
      expect(updated.rowCount).toBe(0);
      const deleted = await workerClient.query('DELETE FROM ludy_kernel.member_nav_prefs');
      expect(deleted.rowCount).toBe(0);
    } finally {
      await workerClient.query('ROLLBACK').catch(() => {});
      await workerClient.end();
    }
  });

  it('delivers nav_prefs stream hints to another session of the same member and purges cleanly on org_purge', async () => {
    const alice = await setupHttpUser('alice');
    const bob = await setupHttpUser('bob');
    const created = await createOrg(rt, asUser(alice.userId), `Stream Nav ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        created.orgId,
        bob.userId,
      ]);
    });

    const payloads: string[] = [];
    const listener = createDbClient({ connectionString: appUrl }, dbIds);
    await listener.connect();
    const channelName = dbIds?.streamChannel ?? 'ludy_stream';
    listener.on('notification', (m) => {
      if (m.channel === channelName && m.payload?.includes('nav_prefs')) payloads.push(m.payload);
    });
    await listener.query(`LISTEN "${channelName}"`);

    const aliceSession2 = await openStream(alice.token, created.slug);
    const bobStream = await openStream(bob.token, created.slug);

    try {
      await setPrefs(created.orgId, alice.userId, { pinnedPaths: ['/$slug/tasks', '/$slug/deals'] });
      await aliceSession2.waitFor(
        (e) => e.filter((x) => x.event === 'invalidate' && x.data.type === 'nav_prefs').length >= 1,
        5_000,
      );
      const notifyDeadline = Date.now() + 2_000;
      while (payloads.length === 0 && Date.now() < notifyDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(bobStream.events.some((x) => x.event === 'invalidate' && x.data.type === 'nav_prefs')).toBe(false);
      expect(payloads.length).toBeGreaterThanOrEqual(1);
      for (const p of payloads) {
        expect(p).toMatch(new RegExp(`^${created.orgId} nav_prefs [0-9a-f-]+ @${alice.userId}$`));
      }
    } finally {
      await aliceSession2.cancel();
      await bobStream.cancel();
      await listener.end();
    }

    // org_purge deletes member_nav_prefs rows cleanly.
    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [created.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          created.orgId,
          new Date(Date.now() - 36 * dayMs),
          alice.userId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });
    const purgeClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await purgeClient.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [created.orgId]);
      const res = await purgeClient.query<{ outcome: string; counts: { deleted?: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(res.rows[0]?.outcome).toBe('ok');
      expect(res.rows[0]?.counts?.deleted?.['ludy_kernel.member_nav_prefs']).toBe(1);
      const remaining = await purgeClient.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.member_nav_prefs WHERE org_id = $1',
        [created.orgId],
      );
      expect(remaining.rows[0]?.n).toBe('0');
      // Roll back the direct SQL org_purge test transaction so the deferred tenant_close_requires_purge
      // constraint (which requires the full kernel.org.purge audit wrapper on commit) stays clean.
      await purgeClient.query('ROLLBACK');
    } finally {
      await purgeClient.query('ROLLBACK').catch(() => {});
      await purgeClient.end();
    }
  });
});
