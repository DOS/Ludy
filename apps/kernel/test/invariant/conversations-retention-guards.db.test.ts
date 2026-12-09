// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for conversation retention guards (#2355, follow-up of #2338, #5571):
// - ludy_kernel.conversation_identity writes (INSERT, UPDATE, DELETE, erased_at, and external_user_id tombstone keys)
//   are guarded inside sealed contexts, legacy org/user GUCs, and context-locked transactions so only the system
//   actor or an active (disabled_at IS NULL) owner/admin of that exact org can write, on both ludy_tenant (RLS) and
//   RLS-bypassed connections;
// - tombstone keys (external_user_id -> 'erased:' || conversation_identity_hash(...)) require an active non-erased row,
//   non-null erased_at, and cleared display_name/party_id; clearing erased_at is system-only with external_user_id
//   unchanged; forged erased:% or erased_at inserts, un-tombstoning, and deleting referenced identities are refused;
// - ludy_kernel.conversation_purge_due(integer) and ludy_kernel.conversation_deletion_claim(integer) are SECURITY DEFINER
//   with search_path = pg_catalog, pg_temp, executable by ludy_worker alone, require SESSION_USER in ludy_worker, and
//   refuse any call inside a sealed context, legacy org/user GUC, or transaction holding the active context advisory lock
//   (even if GUCs were cleared mid-transaction), without rejecting unrelated legacy locks.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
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

suite('conversation retention security guards on PostgreSQL (#2355)', () => {
  const dbName = `ludy_test_conv_ret_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => withAdmin(async (c) => (await c.query<T>(text, params)).rows);

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; connectionId: string };

  async function org(): Promise<Org> {
    const user = async (tag: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${randomUUID().slice(0, 8)}@ret-inv.test`,
        name: null,
      })) as string;
    const [owner, adm, member, viewer] = [await user('owner'), await user('admin'), await user('member'), await user('viewer')];
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [
        orgId,
        adm,
        member,
        viewer,
      ]);
    });
    const connectionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)",
        [orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner],
      );
    });
    return { orgId, owner, admin: adm, member, viewer, connectionId };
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
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('guards conversation_identity.erased_at for active owner, admin, or system of the row org on both tenant and RLS-bypassed connections (#2355)', async () => {
    const o = await org();
    const elsewhere = await org();
    const identityId = randomUUID();
    const convId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', 'u-guard', 'Khách')",
        [o.orgId, identityId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id) VALUES ($1, $2, $3, 'comment_thread', 'guard-1', $4)",
        [o.orgId, convId, o.connectionId, identityId],
      );
    });
    const state = async () =>
      (await rows<{ org_id: string; erased: boolean }>('SELECT org_id, erased_at IS NOT NULL AS erased FROM ludy_kernel.conversation_identity WHERE id = $1', [identityId]))[0];
    const person = (user: string, role: string) => ({ v: 1, org: o.orgId, actor: 'user', user, role, le_scope: ['*'], flags: [] });
    const agent = {
      v: 1,
      org: o.orgId,
      actor: 'agent',
      user: null,
      role: 'admin',
      agent: randomUUID(),
      run: null,
      position: null,
      module: 'kernel',
      max_risk: 'R0',
      tainted: true,
      le_scope: ['*'],
      flags: [],
      kind: 'mcp_company',
    };
    const system = { v: 1, org: o.orgId, actor: 'system', le_scope: ['*'], flags: [] };

    const writeBypass = (ctx: object | null, query = 'UPDATE ludy_kernel.conversation_identity SET erased_at = now() WHERE org_id = $1 AND id = $2', params: unknown[] = [o.orgId, identityId]) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          if (ctx) await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
          await c.query(query, params);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });

    const writeAsTenant = async (userId: string) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
        await c.query('UPDATE ludy_kernel.conversation_identity SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, identityId]);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    };

    const insertErasedAsTenantCleared = async (userId: string) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
        await c.query("SELECT pg_catalog.set_config('ludy.ctx', '', true), pg_catalog.set_config('ludy.ctx_seal', '', true)");
        await c.query(
          "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, erased_at) VALUES ($1, 'sandbox', 'u-ins-cleared', now())",
          [o.orgId],
        );
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    };

    const clear = () => rows('UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, identityId]);

    // Member and viewer are refused on both RLS-bypassed and ludy_tenant connections.
    for (const ctx of [person(o.member, 'member'), person(o.viewer, 'viewer')]) {
      await expect(writeBypass(ctx)).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      expect(await state()).toEqual({ org_id: o.orgId, erased: false });
    }
    for (const who of [o.member, o.viewer]) {
      await expect(writeAsTenant(who)).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      expect(await state()).toEqual({ org_id: o.orgId, erased: false });
    }

    // A transaction that entered a context and cleared its GUCs still holds the context advisory lock and is refused even on an RLS-bypassed connection.
    await expect(
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.context_reentry_guard()');
          await c.query('UPDATE ludy_kernel.conversation_identity SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, identityId]);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(insertErasedAsTenantCleared(o.owner)).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    expect(await state()).toEqual({ org_id: o.orgId, erased: false });

    // Legacy org/user GUCs alone (without sealed context or advisory lock) are also refused on RLS-bypassed connections.
    for (const [guc, val] of [
      ['ludy.org_id', o.orgId],
      ['ludy.user_id', o.owner],
    ] as const) {
      await expect(
        withAdmin(async (c) => {
          await c.query('BEGIN');
          try {
            await c.query('SELECT pg_catalog.set_config($1, $2, true)', [guc, val]);
            await c.query('UPDATE ludy_kernel.conversation_identity SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, identityId]);
            await c.query('COMMIT');
          } catch (error) {
            await c.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        }),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    }
    expect(await state()).toEqual({ org_id: o.orgId, erased: false });

    // Inserting a row with non-null erased_at inside a non-admin context is also refused.
    await expect(
      writeBypass(
        person(o.member, 'member'),
        "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, erased_at) VALUES ($1, 'sandbox', 'u-ins-erased', now())",
        [o.orgId],
      ),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);

    // Agent is refused too (by agent_write_guard or conversation_identity_erased_guard).
    await expect(writeBypass(agent)).rejects.toThrow(/AGENT_FORBIDDEN|CONVERSATION_ERASE_FORBIDDEN/);
    expect(await state()).toEqual({ org_id: o.orgId, erased: false });

    // Owner, admin, and same-org system succeed (and clear).
    await writeBypass(person(o.admin, 'admin'));
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
    await clear();
    await writeAsTenant(o.admin);
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
    await clear();
    await writeBypass(person(o.owner, 'owner'));
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
    await clear();
    await writeAsTenant(o.owner);
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
    await clear();
    await writeBypass(system);
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
    await clear();

    // A disabled admin (user_account.disabled_at IS NOT NULL while tenant_member row stays) is refused.
    await rows('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.admin]);
    await expect(writeBypass(person(o.admin, 'admin'))).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    expect(await state()).toEqual({ org_id: o.orgId, erased: false });
    await rows('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.admin]);

    // Non-member admin, wrong-org admin, and wrong-org system are refused.
    await expect(writeBypass(person(randomUUID(), 'admin'))).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(writeBypass({ ...person(o.admin, 'admin'), org: elsewhere.orgId })).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(writeBypass({ ...system, org: elsewhere.orgId })).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);

    // An unreferenced identity cannot be moved across orgs while setting erased_at under the target org's admin/system context.
    const orphanId = randomUUID();
    await withAdmin((c) =>
      c.query("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'sandbox', 'u-orphan-move')", [
        o.orgId,
        orphanId,
      ]),
    );
    await expect(
      writeBypass(
        { v: 1, org: elsewhere.orgId, actor: 'user', user: elsewhere.admin, role: 'admin', le_scope: ['*'], flags: [] },
        'UPDATE ludy_kernel.conversation_identity SET org_id = $1, erased_at = now() WHERE id = $2',
        [elsewhere.orgId, orphanId],
      ),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    const orphanRow = (await rows<{ org_id: string; erased: boolean }>('SELECT org_id, erased_at IS NOT NULL AS erased FROM ludy_kernel.conversation_identity WHERE id = $1', [orphanId]))[0];
    expect(orphanRow).toEqual({ org_id: o.orgId, erased: false });

    // Unsealed operator/migration writes remain permitted.
    await writeBypass(null);
    expect(await state()).toEqual({ org_id: o.orgId, erased: true });
  });

  it('guards external_user_id tombstone keys, erased_at clearing/mutation, INSERT, and DELETE on both tenant and RLS-bypassed connections (#5571)', async () => {
    const o = await org();
    const elsewhere = await org();
    const identityId = randomUUID();
    const partyId = randomUUID();
    const orphanId = randomUUID();
    const referencedByThreadId = randomUUID();
    const referencedByMsgId = randomUUID();
    const convId = randomUUID();
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khách thử')", [o.orgId, partyId]);
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id) VALUES ($1, $2, 'sandbox', 'u-tomb-key', 'Khách gốc', $3)",
        [o.orgId, identityId, partyId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'sandbox', 'u-orphan-del')",
        [o.orgId, orphanId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'sandbox', 'u-ref-thread'), ($1, $3, 'sandbox', 'u-ref-msg')",
        [o.orgId, referencedByThreadId, referencedByMsgId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id) VALUES ($1, $2, $3, 'comment_thread', 'ref-thread-1', $4)",
        [o.orgId, convId, o.connectionId, referencedByThreadId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, author_kind, body, author_identity_id) VALUES ($1, $2, $3, $4, 'comment_thread', 1, 'in', 'ref-msg-1', now(), 'contact', 'Xin chào', $5)",
        [o.orgId, randomUUID(), convId, o.connectionId, referencedByMsgId],
      );
    });

    const person = (user: string, role: string, orgId = o.orgId) => ({ v: 1, org: orgId, actor: 'user', user, role, le_scope: ['*'], flags: [] });
    const system = (orgId = o.orgId) => ({ v: 1, org: orgId, actor: 'system', le_scope: ['*'], flags: [] });
    const agent = {
      v: 1,
      org: o.orgId,
      actor: 'agent',
      user: null,
      role: 'admin',
      agent: randomUUID(),
      run: null,
      position: null,
      module: 'kernel',
      max_risk: 'R0',
      tainted: true,
      le_scope: ['*'],
      flags: [],
      kind: 'mcp_company',
    };

    const runBypass = (ctx: object | null, query: string, params: unknown[] = []) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          if (ctx) await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
          const res = await c.query(query, params);
          await c.query('COMMIT');
          return res;
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });

    const runAsUser = async (userId: string, query: string, params: unknown[] = [], orgId = o.orgId) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        const res = await c.query(query, params);
        await c.query('COMMIT');
        return res;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    };

    const runAsSystem = async (query: string, params: unknown[] = [], orgId = o.orgId) => {
      const c = await workerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        const res = await c.query(query, params);
        await c.query('COMMIT');
        return res;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    };

    const runClearedLockBypass = (query: string, params: unknown[] = []) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.context_reentry_guard()');
          await c.query(query, params);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });

    const runLegacyGucBypass = (guc: 'ludy.org_id' | 'ludy.user_id', val: string, query: string, params: unknown[] = []) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT pg_catalog.set_config($1, $2, true)', [guc, val]);
          await c.query(query, params);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });

    const readIdentity = async (id = identityId) =>
      (
        await rows<{
          external_user_id: string;
          display_name: string | null;
          party_id: string | null;
          erased_at: Date | null;
          profile_checked_at: Date | null;
          profile_requested_at: Date | null;
        }>(
          'SELECT external_user_id, display_name, party_id, erased_at, profile_checked_at, profile_requested_at FROM ludy_kernel.conversation_identity WHERE id = $1',
          [id],
        )
      )[0];

    const expectedHash = (
      await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'u-tomb-key') AS k")
    ).rows[0]?.k as string;
    expect(expectedHash).toMatch(/^erased:k1:[0-9a-f]{64}$/);

    // 1. Unauthorized actors cannot INSERT (even erased_at IS NULL), UPDATE (any column, including external_user_id), or DELETE on RLS-bypassed connections.
    for (const ctx of [
      person(o.member, 'member'),
      person(o.viewer, 'viewer'),
      person(randomUUID(), 'admin'),
      person(o.admin, 'admin', elsewhere.orgId),
      system(elsewhere.orgId),
      agent,
    ]) {
      await expect(
        runBypass(ctx, "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', 'u-unauth-ins')", [
          o.orgId,
        ]),
      ).rejects.toThrow(/AGENT_FORBIDDEN|CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(ctx, "UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-spoofed' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/AGENT_FORBIDDEN|CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(ctx, 'UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, erased_at = now(), display_name = NULL, party_id = NULL WHERE org_id = $2 AND id = $3', [
          expectedHash,
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/AGENT_FORBIDDEN|CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(ctx, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]),
      ).rejects.toThrow(/AGENT_FORBIDDEN|CONVERSATION_ERASE_FORBIDDEN/);
    }

    // Cleared-GUC context lock and legacy GUCs are also refused for normal INSERT, external_user_id UPDATE, and DELETE.
    await expect(
      runClearedLockBypass("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', 'u-lock-ins')", [o.orgId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runClearedLockBypass("UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-lock-upd' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runClearedLockBypass('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);

    for (const [guc, val] of [
      ['ludy.org_id', o.orgId],
      ['ludy.user_id', o.owner],
    ] as const) {
      await expect(
        runLegacyGucBypass(guc, val, "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', 'u-guc-ins')", [
          o.orgId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runLegacyGucBypass(guc, val, "UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-guc-upd' WHERE org_id = $1 AND id = $2", [
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runLegacyGucBypass(guc, val, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    }

    // Disabled admin is refused on both ludy_tenant (RLS) and RLS-bypassed connections for INSERT, UPDATE, and DELETE.
    await rows('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.admin]);
    try {
      await expect(
        runAsUser(o.admin, "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', 'u-dis-ins')", [o.orgId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runAsUser(o.admin, 'UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, erased_at = now(), display_name = NULL, party_id = NULL WHERE org_id = $2 AND id = $3', [
          expectedHash,
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runAsUser(o.admin, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(person(o.admin, 'admin'), "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', 'u-dis-ins2')", [
          o.orgId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(person(o.admin, 'admin'), 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    } finally {
      await rows('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.admin]);
    }

    // 2. Even active owner, admin, and system cannot forge tombstone keys, set erased:% on INSERT, mutate immutable columns, or delete referenced identities.
    for (const run of [
      (q: string, p: unknown[]) => runAsUser(o.owner, q, p),
      (q: string, p: unknown[]) => runAsUser(o.admin, q, p),
      (q: string, p: unknown[]) => runAsSystem(q, p),
    ]) {
      // Forged erased:% or non-null erased_at INSERTs are refused.
      await expect(
        run("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id) VALUES ($1, 'sandbox', $2)", [o.orgId, expectedHash]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, erased_at) VALUES ($1, 'sandbox', 'u-forged-erased', now())", [
          o.orgId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      // Arbitrary external_user_id rewrite, bogus hash, missing erased_at, or un-cleared display_name/party_id are all refused.
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-rewritten' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run(
          "UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, erased_at = now(), display_name = NULL, party_id = NULL WHERE org_id = $2 AND id = $3",
          [`erased:k1:${'0'.repeat(64)}`, o.orgId, identityId],
        ),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, display_name = NULL, party_id = NULL WHERE org_id = $2 AND id = $3', [
          expectedHash,
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, erased_at = now(), party_id = NULL WHERE org_id = $2 AND id = $3', [
          expectedHash,
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, erased_at = now(), display_name = NULL WHERE org_id = $2 AND id = $3', [
          expectedHash,
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      // Deleting an identity referenced by a conversation or conversation_message is refused,
      // and tombstoning an identity that is still referenced or setting erased_at outside +-5 minutes is refused.
      await expect(
        run('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, referencedByThreadId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, referencedByMsgId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3', [
          (await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'u-ref-thread') AS k")).rows[0]?.k,
          o.orgId,
          referencedByThreadId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3', [
          (await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'u-ref-msg') AS k")).rows[0]?.k,
          o.orgId,
          referencedByMsgId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run(
          "UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() - interval '31 days' WHERE org_id = $2 AND id = $3",
          [expectedHash, o.orgId, identityId],
        ),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run(
          "UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() + interval '5 days' WHERE org_id = $2 AND id = $3",
          [expectedHash, o.orgId, identityId],
        ),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '5 days' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET erased_at = now() - interval '31 days' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    }

    // Immutable metadata (id, provider, created_at) cannot be changed even on RLS-bypassed connections by owner/admin/system.
    for (const ctx of [person(o.owner, 'owner'), system()]) {
      await expect(
        runBypass(ctx, "UPDATE ludy_kernel.conversation_identity SET provider = 'email' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        runBypass(ctx, "UPDATE ludy_kernel.conversation_identity SET created_at = now() - interval '10 days' WHERE org_id = $1 AND id = $2", [
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    }

    // 3. Legitimate normal INSERT and orphan DELETE succeed; legitimate tombstone rewrite succeeds and then locks the tombstone.
    const legInsId = randomUUID();
    await runAsSystem("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', 'u-leg-sys', 'Mới')", [
      o.orgId,
      legInsId,
    ]);
    const delAdmin = await runAsUser(o.admin, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, orphanId]);
    expect(delAdmin.rowCount).toBe(1);
    const delSys = await runAsSystem('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, legInsId]);
    expect(delSys.rowCount).toBe(1);

    await runAsUser(
      o.admin,
      'UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3',
      [expectedHash, o.orgId, identityId],
    );
    const tomb = await readIdentity();
    expect(tomb).toMatchObject({ external_user_id: expectedHash, display_name: null, party_id: null });
    expect(tomb?.erased_at).toBeInstanceOf(Date);

    // Owner/admin cannot delete an active tombstone directly, nor clear erased_at, and neither user nor system can mutate erased_at, un-tombstone external_user_id, or repopulate PII on a tombstone.
    await expect(
      runAsUser(o.owner, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, identityId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runAsUser(o.admin, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, identityId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runAsUser(o.owner, 'UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, identityId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runAsUser(o.admin, 'UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, identityId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    for (const run of [(q: string, p: unknown[]) => runAsUser(o.owner, q, p), (q: string, p: unknown[]) => runAsSystem(q, p)]) {
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '5 days' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-tomb-key', erased_at = NULL WHERE org_id = $1 AND id = $2", [
          o.orgId,
          identityId,
        ]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run("UPDATE ludy_kernel.conversation_identity SET display_name = 'Leak' WHERE org_id = $1 AND id = $2", [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET party_id = $1 WHERE org_id = $2 AND id = $3', [partyId, o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
      await expect(
        run('UPDATE ludy_kernel.conversation_identity SET profile_checked_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, identityId]),
      ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    }

    // Re-erasing a returned customer in the same transaction replaces the old tombstone with a newer one for the same key and succeeds at COMMIT.
    const returnedId = randomUUID();
    await runAsSystem("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', 'u-tomb-key', 'Quay lại')", [
      o.orgId,
      returnedId,
    ]);
    const reEraseClient = await appPool.connect();
    try {
      await reEraseClient.query('BEGIN');
      await reEraseClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.admin, o.orgId)]);
      const delOld = await reEraseClient.query('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND external_user_id = $2 AND id <> $3', [
        o.orgId,
        expectedHash,
        returnedId,
      ]);
      expect(delOld.rowCount).toBe(1);
      await reEraseClient.query(
        'UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3',
        [expectedHash, o.orgId, returnedId],
      );
      await reEraseClient.query('COMMIT');
    } catch (error) {
      await reEraseClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      reEraseClient.release();
    }
    expect(await readIdentity(identityId)).toBeUndefined();
    expect(await readIdentity(returnedId)).toMatchObject({ external_user_id: expectedHash, display_name: null, party_id: null });

    // A row that only had erased_at set (original external_user_id intact) can finish tombstoning without backdating erased_at,
    // and cannot be deleted directly by owner/admin before tombstoning.
    const partialId = randomUUID();
    await withAdmin((c) =>
      c.query("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, erased_at) VALUES ($1, $2, 'sandbox', 'u-partial', 'Chưa băm', now())", [
        o.orgId,
        partialId,
      ]),
    );
    const partialHash = (
      await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'u-partial') AS k")
    ).rows[0]?.k as string;
    await expect(
      runAsUser(o.admin, 'DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, partialId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runAsUser(
        o.admin,
        "UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() - interval '1 day' WHERE org_id = $2 AND id = $3",
        [partialHash, o.orgId, partialId],
      ),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await runAsUser(
      o.admin,
      'UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3',
      [partialHash, o.orgId, partialId],
    );
    expect(await readIdentity(partialId)).toMatchObject({ external_user_id: partialHash, display_name: null, party_id: null });

    // A pre-migration contact whose external_user_id began with 'erased:' (not a k1 tombstone key) can still be updated/ingested and erased to a valid tombstone.
    const legacyPrefixedId = randomUUID();
    await withAdmin((c) =>
      c.query("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', 'erased:legacy-contact', 'Khách cũ')", [
        o.orgId,
        legacyPrefixedId,
      ]),
    );
    const hasAccountScope =
      (
        await withAdmin((c) =>
          c.query<{ ok: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'ludy_kernel.conversation_identity'::regclass AND attname = 'account_scope' AND NOT attisdropped) AS ok",
          ),
        )
      ).rows[0]?.ok === true;
    await runAsSystem(
      hasAccountScope
        ? "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, display_name) VALUES ($1, 'sandbox', '', 'erased:legacy-contact', 'Khách cũ mới') ON CONFLICT (org_id, provider, account_scope, external_user_id) DO UPDATE SET display_name = excluded.display_name"
        : "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, external_user_id, display_name) VALUES ($1, 'sandbox', 'erased:legacy-contact', 'Khách cũ mới') ON CONFLICT (org_id, provider, external_user_id) DO UPDATE SET display_name = excluded.display_name",
      [o.orgId],
    );
    const legacyHash = (
      await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'erased:legacy-contact') AS k")
    ).rows[0]?.k as string;
    await runAsUser(
      o.admin,
      'UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() WHERE org_id = $2 AND id = $3',
      [legacyHash, o.orgId, legacyPrefixedId],
    );
    expect(await readIdentity(legacyPrefixedId)).toMatchObject({ external_user_id: legacyHash, display_name: null, party_id: null });

    // Input erased_at within tolerance cannot push the stored timestamp forward on first erasure, and backdating or out-of-range erased_at fails.
    const clampId = randomUUID();
    await runAsSystem("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'sandbox', 'u-clamp')", [o.orgId, clampId]);
    const clampHash = (
      await runAsUser(o.owner, "SELECT 'erased:' || ludy_kernel.conversation_identity_hash('sandbox', 'u-clamp') AS k")
    ).rows[0]?.k as string;
    await expect(
      runAsUser(o.admin, "UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() - interval '10 minutes' WHERE org_id = $2 AND id = $3", [
        clampHash,
        o.orgId,
        clampId,
      ]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await runAsUser(o.admin, "UPDATE ludy_kernel.conversation_identity SET display_name = NULL, party_id = NULL, external_user_id = $1, erased_at = now() + interval '3 minutes' WHERE org_id = $2 AND id = $3", [
      clampHash,
      o.orgId,
      clampId,
    ]);
    const clamped = await readIdentity(clampId);
    expect(clamped?.erased_at).toBeInstanceOf(Date);
    expect(clamped?.erased_at?.getTime()).toBeLessThan(Date.now() + 30_000);
    // Updating an existing k1 tombstone with erased_at in (now(), now() + 5m] when no matching peer row exists also clamps back to now().
    await runAsUser(o.admin, "UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '3 minutes' WHERE org_id = $1 AND id = $2", [
      o.orgId,
      clampId,
    ]);
    const clampedK1 = await readIdentity(clampId);
    expect(clampedK1?.erased_at?.getTime()).toBeLessThan(Date.now() + 30_000);
    await runAsSystem('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, clampId]);

    // System actor can clear erased_at (30-day retention purge) while leaving external_user_id unchanged, then delete the orphan tombstone;
    // un-tombstoning or repopulating PII on that cleared erased:% row remains refused.
    await expect(
      runAsSystem("UPDATE ludy_kernel.conversation_identity SET erased_at = NULL, display_name = 'Leak' WHERE org_id = $1 AND id = $2", [o.orgId, returnedId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await runAsSystem('UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, returnedId]);
    expect(await readIdentity(returnedId)).toMatchObject({ external_user_id: expectedHash, display_name: null, party_id: null, erased_at: null });
    await expect(
      runAsSystem("UPDATE ludy_kernel.conversation_identity SET display_name = 'Leak' WHERE org_id = $1 AND id = $2", [o.orgId, returnedId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    await expect(
      runAsSystem("UPDATE ludy_kernel.conversation_identity SET external_user_id = 'u-restored' WHERE org_id = $1 AND id = $2", [o.orgId, returnedId]),
    ).rejects.toThrow(/CONVERSATION_ERASE_FORBIDDEN/);
    const delTomb = await runAsSystem('DELETE FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, returnedId]);
    expect(delTomb.rowCount).toBe(1);
    expect(await readIdentity(returnedId)).toBeUndefined();
  });

  it('refuses the two orgless relay definers inside any org context or context-locked tx, and grants EXECUTE to ludy_worker alone (#2355)', async () => {
    const o = await org();
    const workerRole = dbIds ? dbIds.role('worker') : 'ludy_worker';
    const inOrgBypass = (fn: string, actor: object) =>
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify({ v: 1, org: o.orgId, le_scope: ['*'], flags: [], ...actor })]);
          await c.query(`SET LOCAL ROLE ${pg.escapeIdentifier(workerRole)}`);
          await c.query(`SELECT * FROM ludy_kernel.${fn}(10)`);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });

    const inWorkerSystemOrg = async (fn: string, clearGucs: boolean) => {
      const c = await workerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
        await c.query('RESET ROLE');
        if (clearGucs) {
          await c.query("SELECT pg_catalog.set_config('ludy.ctx', '', true), pg_catalog.set_config('ludy.ctx_seal', '', true)");
        }
        await c.query(`SELECT * FROM ludy_kernel.${fn}(10)`);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    };

    const withRetiredNamespaceLock = async (fn: string) => {
      const c = await workerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT pg_catalog.pg_advisory_xact_lock(1129467734, pg_catalog.pg_backend_pid())');
        return await c.query(`SELECT * FROM ludy_kernel.${fn}(10)`);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    };

    const withLegacyGuc = async (fn: string, guc: 'ludy.org_id' | 'ludy.user_id', val: string) => {
      const c = await workerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT pg_catalog.set_config($1, $2, true)', [guc, val]);
        await c.query(`SELECT * FROM ludy_kernel.${fn}(10)`);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    };

    const withGrantedNonWorker = async (fn: string) => {
      const appRole = dbIds ? dbIds.role('app') : 'ludy_app';
      await withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`GRANT EXECUTE ON FUNCTION ludy_kernel.${fn}(integer) TO ${pg.escapeIdentifier(appRole)}`);
          await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(appRole)}`);
          await c.query(`SELECT * FROM ludy_kernel.${fn}(10)`);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    };

    for (const fn of ['conversation_purge_due', 'conversation_deletion_claim'] as const) {
      await expect(inWorkerSystemOrg(fn, false)).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(inWorkerSystemOrg(fn, true)).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(withLegacyGuc(fn, 'ludy.org_id', o.orgId)).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(withLegacyGuc(fn, 'ludy.user_id', o.owner)).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(inOrgBypass(fn, { actor: 'system' })).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(inOrgBypass(fn, { actor: 'user', user: o.owner, role: 'owner' })).rejects.toMatchObject({ code: '42501', message: 'NOT_ORGLESS' });
      await expect(withGrantedNonWorker(fn)).rejects.toMatchObject({ code: '42501', message: 'CONVERSATION_WORKER_ONLY' });
      await expect(withRetiredNamespaceLock(fn)).resolves.toBeDefined();
      await expect(workerPool.query(`SELECT * FROM ludy_kernel.${fn}(10)`)).resolves.toBeDefined();
      await expect(appPool.query(`SELECT * FROM ludy_kernel.${fn}(10)`)).rejects.toMatchObject({ code: '42501' });

      const sig = `ludy_kernel.${fn}(integer)`;
      await withAdmin(async (c) => {
        const meta = await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          'SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure',
          [sig],
        );
        expect(meta.rows[0]).toEqual({ prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'] });

        const execAudit = await auditRoleFunctionExecute(c, dbIds, sig, ['ludy_worker']);
        const bad = execAudit.rows.filter((r) => r.ok !== r.expected);
        expect(bad, `${sig} execute matrix`).toEqual([]);
      });
    }
  });
});
