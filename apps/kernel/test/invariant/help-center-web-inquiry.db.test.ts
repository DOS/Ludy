// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant for web_inquiry conversations (#13308, Help Center Slice 3):
// `c_web_inquiry_guard` on `ludy_kernel.conversation` enforces at the database layer that:
//   - INSERT on a web_inquiry channel always stores sender_unverified = true, party_id = NULL, party_linked_by = NULL;
//   - UPDATE on a web_inquiry channel can never clear sender_unverified to false (WEB_INQUIRY_SENDER_UNVERIFIED);
//   - UPDATE setting a non-null party_id on a web_inquiry thread is allowed only for a real human user in the row's
//     own org sealed context with party_linked_by = 'person' (i.e. kernel.conversation.link_contact) or an unsealed
//     superuser/table-owner maintenance session; system, agent (MCP engage write), cross-org, briefing, legacy GUC,
//     advisory-locked, and raw tenant writes are refused with WEB_INQUIRY_PARTY_LINK_FORBIDDEN;
//   - clearing party_id (unlinking) stays open and keeps sender_unverified = true;
//   - the trigger function is SECURITY DEFINER, pins search_path = pg_catalog, pg_temp, is ENABLE ALWAYS, and grants
//     EXECUTE to neither PUBLIC nor any runtime role.
// Part of the invariant suite: self-contained imports only. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; each run creates and drops its own database.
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
const ENGAGE_SCOPE = 'ludy.engage.write';

suite('web_inquiry defense-in-depth trigger guard on PostgreSQL (#13308)', () => {
  const dbName = `ludy_test_web_inquiry_guard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let appRuntime: Runtime;
  let workerRuntime: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let partyA = '';
  let partyB = '';
  let webConnectionId = '';
  let normalConnectionId = '';
  let webIdentityId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });

  const urlFor = (user: string, password: string): string => {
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

  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    withAdmin((c) => c.query<R>(text, params));

  const stateOf = async (id: string) =>
    (
      await q<{ party_id: string | null; party_linked_by: string | null; sender_unverified: boolean }>(
        'SELECT party_id, party_linked_by, sender_unverified FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2',
        [orgId, id],
      )
    ).rows[0];

  const withSealedContext = (ctx: object | null, text: string, params: unknown[], prelude?: (c: pg.Client) => Promise<unknown>) =>
    withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        if (ctx) await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
        if (prelude) await prelude(c);
        await c.query(text, params);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });

  const asAppUser = async (text: string, params: unknown[]) => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(owner, orgId)]);
      await c.query(text, params);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  };

  const asWorkerSystem = async (text: string, params: unknown[]) => {
    const c = await workerPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await c.query(text, params);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    db = createDb(appPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    appRuntime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
    owner = await upsertIdentity(db, { issuer: 'web-guard', subject: 'owner', email: 'owner@web-guard.test', name: null });
    orgId = (await createOrg(appRuntime, asUser(owner), 'Org Web Inquiry')).orgId;
    otherOrgId = (await createOrg(appRuntime, asUser(owner), 'Org Other Web')).orgId;
    partyA = randomUUID();
    partyB = randomUUID();
    webConnectionId = randomUUID();
    normalConnectionId = randomUUID();
    webIdentityId = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust)
       VALUES ($1, $2, 'person', 'Khách A', 'user'), ($1, $3, 'person', 'Khách B', 'user')`,
      [orgId, partyA, partyB],
    );
    await q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'web_inquiry', 'help_center', 'Trung tâm trợ giúp', $4),
              ($1, $3, 'sandbox', 'sb-1', 'Kênh thử', $4)`,
      [orgId, webConnectionId, normalConnectionId, owner],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'web_inquiry', 'khach@example.com', 'Khách Trợ Giúp')`,
      [orgId, webIdentityId],
    );
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, ENABLE ALWAYS trigger, and no runtime EXECUTE grant', async () => {
    await withAdmin(async (c) => {
      const fn = (
        await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          `SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = 'ludy_kernel.conversation_web_inquiry_guard()'::regprocedure`,
        )
      ).rows[0];
      expect(fn).toEqual({ prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'] });
      expect(
        (await c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege('public', 'ludy_kernel.conversation_web_inquiry_guard()', 'EXECUTE') AS ok`)).rows[0]?.ok,
      ).toBe(false);
      const { rows: roleExec } = await auditRoleFunctionExecute(
        c,
        dbIds,
        'ludy_kernel.conversation_web_inquiry_guard()',
        [],
        'non_system',
      );
      expect(roleExec.length).toBeGreaterThan(0);
      for (const { rolname, ok, expected } of roleExec) {
        expect(ok, `${rolname} execute conversation_web_inquiry_guard`).toBe(expected);
      }
      const trig = (
        await c.query<{ tgenabled: string }>(
          `SELECT tgenabled FROM pg_catalog.pg_trigger
            WHERE tgrelid = 'ludy_kernel.conversation'::regclass AND tgname = 'c_web_inquiry_guard' AND NOT tgisinternal`,
        )
      ).rows[0];
      expect(trig?.tgenabled).toBe('A');
    });
  });

  it('forces sender_unverified = true and clears party_id/party_linked_by on INSERT into a web_inquiry channel', async () => {
    const workerInserted = randomUUID();
    await asWorkerSystem(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_seq)
       VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'person', false, 1)`,
      [orgId, workerInserted, webConnectionId, `web_inquiry:stale-${workerInserted}`, webIdentityId, partyA],
    );
    expect(await stateOf(workerInserted)).toEqual({
      party_id: null,
      party_linked_by: null,
      sender_unverified: true,
    });

    const adminInserted = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_seq)
       VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'person', false, 1)`,
      [orgId, adminInserted, webConnectionId, `web_inquiry:admin-${adminInserted}`, webIdentityId, partyA],
    );
    expect(await stateOf(adminInserted)).toEqual({
      party_id: null,
      party_linked_by: null,
      sender_unverified: true,
    });
  });

  it('refuses clearing sender_unverified and blocks non-human/raw party_id links while allowing real kernel.conversation.link_contact', async () => {
    const inquiryId = randomUUID();
    const ingested = await workerRuntime.execute<{ conversationId: string | null }>(
      'kernel.conversation.web_inquiry_ingest',
      {
        inquiryId,
        orgSlug: 'shop-tro-giup',
        name: 'Khách Trợ Giúp',
        email: 'khach@example.com',
        phone: '0900 123 456',
        message: 'Cần hỗ trợ đơn hàng',
        consentVersion: 'v1',
        consentedAt: new Date().toISOString(),
      },
      { actor: { type: 'system', component: 'conversations' }, orgId },
    );
    const webConv = ingested.conversationId as string;
    expect(await stateOf(webConv)).toEqual({
      party_id: null,
      party_linked_by: null,
      sender_unverified: true,
    });

    // Clearing sender_unverified is refused across every context (user, system, superuser).
    await expect(
      asAppUser('UPDATE ludy_kernel.conversation SET sender_unverified = false WHERE org_id = $1 AND id = $2', [orgId, webConv]),
    ).rejects.toThrow(/WEB_INQUIRY_SENDER_UNVERIFIED/);
    await expect(
      asWorkerSystem('UPDATE ludy_kernel.conversation SET sender_unverified = false WHERE org_id = $1 AND id = $2', [orgId, webConv]),
    ).rejects.toThrow(/WEB_INQUIRY_SENDER_UNVERIFIED/);
    await expect(
      q('UPDATE ludy_kernel.conversation SET sender_unverified = false WHERE org_id = $1 AND id = $2', [orgId, webConv]),
    ).rejects.toThrow(/WEB_INQUIRY_SENDER_UNVERIFIED/);

    // System, MCP engage grant, briefing, wrong-org, legacy GUC, advisory-locked, and raw tenant writes cannot set party_id.
    await expect(
      asWorkerSystem("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [orgId, webConv, partyA]),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    await expect(
      asAppUser('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [orgId, webConv, partyA]),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    await expect(
      withSealedContext(
        { v: 1, org: orgId, actor: 'user', user: owner, role: 'owner', kind: 'member_briefing', le_scope: ['*'], flags: [] },
        "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2",
        [orgId, webConv, partyA],
      ),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    await expect(
      withSealedContext(
        { v: 1, org: otherOrgId, actor: 'user', user: owner, role: 'owner', kind: 'user', le_scope: ['*'], flags: [] },
        "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2",
        [orgId, webConv, partyA],
      ),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    await expect(
      withSealedContext(
        null,
        "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2",
        [orgId, webConv, partyA],
        (c) => c.query('SELECT ludy_kernel.context_reentry_guard()'),
      ),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    await expect(
      withSealedContext(
        null,
        "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2",
        [orgId, webConv, partyA],
        (c) => c.query("SELECT pg_catalog.set_config('ludy.org_id', $1, true)", [orgId]),
      ),
    ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);

    // Connected AI app (kernel.mcp.conversation_link_contact under mcp_engage_write) cannot link a web_inquiry thread.
    const grantId = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, ['ludy.read', ENGAGE_SCOPE], `oauth-${grantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test MCP', scopes: ['ludy.read', ENGAGE_SCOPE], kind: 'company' },
    };
    await expect(
      appRuntime.execute('kernel.mcp.conversation_link_contact', { conversationId: webConv, partyId: partyA }, { actor: mcpActor, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    // Direct SQL inside the sealed MCP engage write context proves the DB trigger itself raises WEB_INQUIRY_PARTY_LINK_FORBIDDEN.
    const mcpClient = await appPool.connect();
    try {
      await mcpClient.query('BEGIN');
      await mcpClient.query('SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)', [orgId, grantId, ENGAGE_SCOPE]);
      await expect(
        mcpClient.query('UPDATE ludy_kernel.conversation SET party_id = $3, updated_at = now() WHERE org_id = $1 AND id = $2', [orgId, webConv, partyA]),
      ).rejects.toThrow(/WEB_INQUIRY_PARTY_LINK_FORBIDDEN/);
    } finally {
      await mcpClient.query('ROLLBACK').catch(() => undefined);
      mcpClient.release();
    }
    expect(await stateOf(webConv)).toEqual({
      party_id: null,
      party_linked_by: null,
      sender_unverified: true,
    });

    // A real human user running kernel.conversation.link_contact CAN link and relink, while sender_unverified stays true.
    await appRuntime.execute('kernel.conversation.link_contact', { conversationId: webConv, partyId: partyA }, { actor: asUser(owner), orgId });
    expect(await stateOf(webConv)).toEqual({
      party_id: partyA,
      party_linked_by: 'person',
      sender_unverified: true,
    });
    await appRuntime.execute('kernel.conversation.link_contact', { conversationId: webConv, partyId: partyB }, { actor: asUser(owner), orgId });
    expect(await stateOf(webConv)).toEqual({
      party_id: partyB,
      party_linked_by: 'person',
      sender_unverified: true,
    });
    // Unlinking stays open and keeps sender_unverified = true.
    await appRuntime.execute('kernel.conversation.link_contact', { conversationId: webConv, partyId: null }, { actor: asUser(owner), orgId });
    expect(await stateOf(webConv)).toEqual({
      party_id: null,
      party_linked_by: null,
      sender_unverified: true,
    });

    // Non-web_inquiry conversations remain unaffected by c_web_inquiry_guard.
    const normalId = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, sender_unverified, last_seq)
       VALUES ($1, $2, $3, 'direct', $4, $5, 'person', false, 1)`,
      [orgId, normalId, normalConnectionId, `normal-${normalId}`, partyA],
    );
    expect(await stateOf(normalId)).toEqual({
      party_id: partyA,
      party_linked_by: 'person',
      sender_unverified: false,
    });
  });
});
