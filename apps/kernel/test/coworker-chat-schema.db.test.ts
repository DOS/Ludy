// SPDX-License-Identifier: AGPL-3.0-only
// Database schema, constraints, and RLS isolation tests for ludy_kernel.org_coworker_entitlement
// and ludy_kernel.member_coworker_thread (#5681, Refs #5673).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('coworker chat schema and RLS isolation on PostgreSQL (#5681)', () => {
  const dbName = `ludy_test_coworker_chat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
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
    commit = false,
  ): Promise<T> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('BEGIN');
      await setup(client);
      const out = await fn(client);
      if (commit) await client.query('COMMIT');
      return out;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  }

  const asApp = <T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>, commit = false) =>
    inUrl(
      appUrl,
      (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]),
      fn,
      commit,
    );

  const asSystem = <T>(orgId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]), fn);

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@coworker-chat.test`,
      name: null,
    });

  async function setupOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const memberA = await person('memberA');
    const memberB = await person('memberB');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, memberA, memberB],
      );
    });
    return { orgId, owner, memberA, memberB };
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

    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');

    pool = createPool({ connectionString: appUrl, max: 4 });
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

  it('enforces cross-org RLS, unique (org_id, coworker_key), and column immutability on org_coworker_entitlement', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const insertedA = await asApp(
      orgA.orgId,
      orgA.owner,
      async (c) =>
        (
          await c.query<{ id: string; coworker_key: string; status: string }>(
            `INSERT INTO ludy_kernel.org_coworker_entitlement
               (org_id, coworker_key, status, external_agent_id, external_grant_id, updated_by)
             VALUES ($1, 'gm', 'active', 'ext-agent-a', 'ext-grant-a', $2)
             RETURNING id, coworker_key, status`,
            [orgA.orgId, orgA.owner],
          )
        ).rows[0],
      true,
    );
    expect(insertedA).toMatchObject({ coworker_key: 'gm', status: 'active' });

    // Duplicate (org_id, coworker_key) in orgA is rejected, while orgB can hold the same coworker_key.
    await expect(
      asApp(
        orgA.orgId,
        orgA.owner,
        (c) =>
          c.query(
            `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status)
             VALUES ($1, 'gm', 'disabled')`,
            [orgA.orgId],
          ),
        true,
      ),
    ).rejects.toMatchObject({ code: '23505' });

    await asApp(
      orgB.orgId,
      orgB.owner,
      (c) =>
        c.query(
          `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id)
           VALUES ($1, 'gm', 'active', 'ext-agent-b')`,
          [orgB.orgId],
        ),
      true,
    );

    // Cross-org isolation: orgB sees only its own entitlement and cannot update, delete, or insert into orgA.
    await asApp(orgB.orgId, orgB.owner, async (c) => {
      const visible = await c.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.org_coworker_entitlement');
      expect(visible.rows).toEqual([{ org_id: orgB.orgId }]);
      expect(
        (await c.query("UPDATE ludy_kernel.org_coworker_entitlement SET status = 'suspended' WHERE id = $1", [insertedA?.id])).rowCount,
      ).toBe(0);
      expect((await c.query('DELETE FROM ludy_kernel.org_coworker_entitlement WHERE id = $1', [insertedA?.id])).rowCount).toBe(0);
      await expect(
        c.query(
          `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status)
           VALUES ($1, 'finance', 'active')`,
          [orgA.orgId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Mutable columns update cleanly in orgA; immutable identity/key columns reject updates.
    await asApp(orgA.orgId, orgA.owner, async (c) => {
      const updated = await c.query<{ status: string }>(
        `UPDATE ludy_kernel.org_coworker_entitlement
         SET status = 'disabled', updated_at = pg_catalog.now()
         WHERE id = $1 RETURNING status`,
        [insertedA?.id],
      );
      expect(updated.rows).toEqual([{ status: 'disabled' }]);
    });
    await expect(
      asApp(orgA.orgId, orgA.owner, (c) => c.query('UPDATE ludy_kernel.org_coworker_entitlement SET org_id = $1', [orgB.orgId])),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(orgA.orgId, orgA.owner, (c) => c.query("UPDATE ludy_kernel.org_coworker_entitlement SET coworker_key = 'sales'")),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('enforces strict per-member, cross-org, system, and member_vy isolation on member_coworker_thread', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const threadA = await asApp(
      orgA.orgId,
      orgA.memberA,
      async (c) =>
        (
          await c.query<{ id: string; member_user_id: string; coworker_key: string; title: string }>(
            `INSERT INTO ludy_kernel.member_coworker_thread
               (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, title)
             VALUES ($1, $2, 'gm', 'ext-agent-gm', 'ext-sess-a1', 'Member A private thread')
             RETURNING id, member_user_id, coworker_key, title`,
            [orgA.orgId, orgA.memberA],
          )
        ).rows[0],
      true,
    );
    expect(threadA).toMatchObject({ member_user_id: orgA.memberA, coworker_key: 'gm', title: 'Member A private thread' });

    // Member A can update mutable columns on their own thread, but cannot mutate ownership/identity columns.
    await asApp(orgA.orgId, orgA.memberA, async (c) => {
      const renamed = await c.query<{ title: string }>(
        `UPDATE ludy_kernel.member_coworker_thread
         SET title = 'Renamed thread', updated_at = pg_catalog.now()
         WHERE id = $1 RETURNING title`,
        [threadA?.id],
      );
      expect(renamed.rows).toEqual([{ title: 'Renamed thread' }]);
    });
    await expect(
      asApp(orgA.orgId, orgA.memberA, (c) => c.query('UPDATE ludy_kernel.member_coworker_thread SET member_user_id = $1', [orgA.memberB])),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(orgA.orgId, orgA.memberA, (c) => c.query("UPDATE ludy_kernel.member_coworker_thread SET external_session_id = 'hijack'")),
    ).rejects.toMatchObject({ code: '42501' });

    // Member B (and owner) in the same org read zero rows, update/delete zero rows, and cannot insert for Member A.
    for (const otherUser of [orgA.memberB, orgA.owner]) {
      await asApp(orgA.orgId, otherUser, async (c) => {
        expect((await c.query('SELECT id FROM ludy_kernel.member_coworker_thread')).rows).toEqual([]);
        expect((await c.query("UPDATE ludy_kernel.member_coworker_thread SET title = 'stolen'")).rowCount).toBe(0);
        expect((await c.query('DELETE FROM ludy_kernel.member_coworker_thread')).rowCount).toBe(0);
        await expect(
          c.query(
            `INSERT INTO ludy_kernel.member_coworker_thread
               (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, title)
             VALUES ($1, $2, 'gm', 'ext-agent-gm', 'ext-sess-forged', 'Forged thread')`,
            [orgA.orgId, orgA.memberA],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      });
    }

    // Cross-org isolation: orgB reads and writes zero of orgA's threads.
    await asApp(orgB.orgId, orgB.owner, async (c) => {
      expect((await c.query('SELECT id FROM ludy_kernel.member_coworker_thread')).rows).toEqual([]);
      expect((await c.query('DELETE FROM ludy_kernel.member_coworker_thread WHERE id = $1', [threadA?.id])).rowCount).toBe(0);
    });

    // Worker system context reads, updates, deletes zero rows and cannot insert.
    await asSystem(orgA.orgId, async (c) => {
      expect((await c.query('SELECT id FROM ludy_kernel.member_coworker_thread')).rows).toEqual([]);
      expect((await c.query("UPDATE ludy_kernel.member_coworker_thread SET title = 'sys'")).rowCount).toBe(0);
      expect((await c.query('DELETE FROM ludy_kernel.member_coworker_thread')).rowCount).toBe(0);
      await expect(
        c.query(
          `INSERT INTO ludy_kernel.member_coworker_thread
             (org_id, member_user_id, coworker_key, external_agent_id, external_session_id)
           VALUES ($1, $2, 'gm', 'ext-agent-gm', 'ext-sess-sys')`,
          [orgA.orgId, orgA.memberA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // member_vy context for the SAME memberA reads zero rows and cannot write.
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [orgA.orgId, vyAgentId, orgA.memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'notes.summary', 'running', true, now(), now() + interval '30 minutes')`,
        [orgA.orgId, vyRunId, vyAgentId],
      );
      await c.query('COMMIT');
    });

    await inUrl(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgA.orgId, vyAgentId, vyRunId]),
      async (c) => {
        expect((await c.query('SELECT id FROM ludy_kernel.member_coworker_thread')).rows).toEqual([]);
        expect((await c.query("UPDATE ludy_kernel.member_coworker_thread SET title = 'vy'")).rowCount).toBe(0);
        expect((await c.query('DELETE FROM ludy_kernel.member_coworker_thread')).rowCount).toBe(0);
        await expect(
          c.query(
            `INSERT INTO ludy_kernel.member_coworker_thread
               (org_id, member_user_id, coworker_key, external_agent_id, external_session_id)
             VALUES ($1, $2, 'gm', 'ext-agent-gm', 'ext-sess-vy')`,
            [orgA.orgId, orgA.memberA],
          ),
        ).rejects.toMatchObject({ code: '42501', message: 'AGENT_FORBIDDEN' });
      },
    );

    // Removing memberA from the org cascades and removes their threads.
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgA.orgId, orgA.memberA]));
    const remaining = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_kernel.member_coworker_thread WHERE org_id = $1 AND member_user_id = $2', [orgA.orgId, orgA.memberA]),
    );
    expect(remaining.rows).toEqual([]);
  });
});
