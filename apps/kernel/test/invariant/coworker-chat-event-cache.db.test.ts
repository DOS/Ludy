// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13553): strict per-member, cross-org, system, and member_vy RLS isolation,
// CHECK constraints, column-level UPDATE grants, and zero-PII audit invariants on
// ludy_kernel.member_coworker_thread.cached_events and kernel.coworker.thread.cache_events.
// Keep this directory self-contained: no imports from outside test/invariant/ besides code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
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
const suite = ADMIN ? describe : describe.skip;

suite('coworker thread event cache security invariants (#13553)', () => {
  const dbName = `ludy_inv_coworker_event_cache_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function inUrl<T>(
    url: string,
    setup: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await setup(client);
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  }

  const asApp = <T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(
      appUrl,
      (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]),
      fn,
    );

  const asSystem = <T>(orgId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]), fn);

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'inv-event-cache',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@event-cache-inv.test`,
      name: null,
    });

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

    const loginUrl = (role: 'ludy_app' | 'ludy_worker', password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds!.roleName(role);
      url.password = password;
      return url.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');

    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces CHECK bounds, cross-member/owner/cross-org/system/member_vy RLS, and zero-PII audit on cached_events', async () => {
    const ownerA = await person('ownerA');
    const memberA = await person('memberA');
    const memberB = await person('memberB');
    const viewerA = await person('viewerA');
    const ownerB = await person('ownerB');

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), 'Inv Cache Org A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'Inv Cache Org B');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA, memberA, memberB, viewerA],
      ),
    );

    const thread = await rt.execute<{ id: string; externalSessionId: string }>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-inv',
        externalSessionId: 'ext-sess-inv',
        title: 'Private Vy Thread',
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    const secretMessage = 'PRIVATE_SALARY_DISCUSSION_DO_NOT_LEAK_998877';
    const saved = await rt.execute<{ saved: boolean; eventCount: number }>(
      'kernel.coworker.thread.cache_events',
      {
        threadId: thread.id,
        mode: 'replace',
        events: [
          {
            type: 'agent.message',
            sessionId: thread.externalSessionId,
            messageId: 'inv-u-1',
            role: 'user',
            text: secretMessage,
          },
        ],
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(saved).toEqual({ saved: true, eventCount: 1 });

    // 1. CHECK constraints enforce array type, <= 200 items, and <= 524,288 bytes.
    await expect(
      asApp(orgA, memberA, (c) =>
        c.query(`UPDATE ludy_kernel.member_coworker_thread SET cached_events = '{}'::jsonb WHERE id = $1`, [thread.id]),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const tooMany = Array.from({ length: 201 }, (_, i) => ({ id: i }));
    await expect(
      asApp(orgA, memberA, (c) =>
        c.query(`UPDATE ludy_kernel.member_coworker_thread SET cached_events = $2::jsonb WHERE id = $1`, [
          thread.id,
          JSON.stringify(tooMany),
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const oversize = [{ text: 'x'.repeat(530_000) }];
    await expect(
      asApp(orgA, memberA, (c) =>
        c.query(`UPDATE ludy_kernel.member_coworker_thread SET cached_events = $2::jsonb WHERE id = $1`, [
          thread.id,
          JSON.stringify(oversize),
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 2. Member B and Owner A (same org) cannot read or mutate Member A's cached_events via runtime or SQL.
    for (const otherUser of [memberB, ownerA]) {
      await expect(
        rt.execute(
          'kernel.coworker.thread.cache_events',
          { threadId: thread.id, mode: 'replace', events: [] },
          { actor: asUser(otherUser), orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

      await asApp(orgA, otherUser, async (c) => {
        expect(
          (await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [thread.id]))
            .rows,
        ).toEqual([]);
        expect(
          (
            await c.query(
              `UPDATE ludy_kernel.member_coworker_thread SET cached_events = '[]'::jsonb WHERE id = $1`,
              [thread.id],
            )
          ).rowCount,
        ).toBe(0);
      });
    }

    // 3. Viewer without vy.use is refused on kernel.coworker.thread.cache_events.
    await expect(
      rt.execute(
        'kernel.coworker.thread.cache_events',
        { threadId: thread.id, mode: 'replace', events: [] },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });

    // 4. Cross-org Owner B cannot read or mutate Org A's cached_events.
    await expect(
      rt.execute(
        'kernel.coworker.thread.cache_events',
        { threadId: thread.id, mode: 'replace', events: [] },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await asApp(orgB, ownerB, async (c) => {
      expect(
        (await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [thread.id])).rows,
      ).toEqual([]);
    });

    // 5. Worker system context reads and writes zero rows of cached_events.
    await asSystem(orgA, async (c) => {
      expect(
        (await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [thread.id])).rows,
      ).toEqual([]);
      expect(
        (
          await c.query(
            `UPDATE ludy_kernel.member_coworker_thread SET cached_events = '[]'::jsonb WHERE id = $1`,
            [thread.id],
          )
        ).rowCount,
      ).toBe(0);
    });

    // 6. member_vy context for the SAME memberA reads and writes zero rows of cached_events.
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [orgA, vyAgentId, memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'notes.summary', 'running', true, now(), now() + interval '30 minutes')`,
        [orgA, vyRunId, vyAgentId],
      );
      await c.query('COMMIT');
    });

    await inUrl(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgA, vyAgentId, vyRunId]),
      async (c) => {
        expect(
          (await c.query('SELECT cached_events FROM ludy_kernel.member_coworker_thread WHERE id = $1', [thread.id]))
            .rows,
        ).toEqual([]);
        expect(
          (
            await c.query(
              `UPDATE ludy_kernel.member_coworker_thread SET cached_events = '[]'::jsonb WHERE id = $1`,
              [thread.id],
            )
          ).rowCount,
        ).toBe(0);
      },
    );

    // 7. Audit privacy invariant: zero cached message text appears in audit_event (ok or refused).
    const audits = await admin((c) =>
      c.query<{ command: string; outcome: string; detail: unknown }>(
        `SELECT command, outcome, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'kernel.coworker.thread.cache_events'`,
        [orgA],
      ),
    );
    expect(audits.rows.filter((row) => row.outcome === 'ok')).toHaveLength(1);
    expect(audits.rows.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(audits.rows)).not.toContain(secretMessage);
  });
});
