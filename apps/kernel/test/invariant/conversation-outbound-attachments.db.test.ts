// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for staged outbound Inbox reply attachments (#13812, #13889):
// - SECURITY DEFINER helpers (insert/delete/attach): ludy_tenant-only EXECUTE, search_path = pg_catalog, pg_temp,
//   PUBLIC revoked, raw INSERT/UPDATE/DELETE revoked from ludy_tenant, explicit ctx_actor_type = 'user' check.
// - RLS: uploader reads own row, non-uploader member reads 0, lost channel access reads 0, cross-org reads 0,
//   org-chart agent reads 0.
// - Insert guards: storage_key prefix match, advisory-locked pending cap <= 20 per (org, conversation, user),
//   org_active_storage_bytes() includes unclaimed staging rows.
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, conversationKey, newConversationBlobId, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('outbound conversation attachments SECURITY DEFINER privileges, RLS, and insert guards (#13812)', () => {
  const dbName = `ludy_test_conv_out_att_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const SYSTEM = { type: 'system' as const, component: 'conversations-outbound-inv-test' };

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asTenant<T>(
    orgId: string,
    enter: { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string; runId: string },
    fn: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await (enter.kind === 'agent' ? workerPool : appPool).connect();
    try {
      await c.query('BEGIN');
      if (enter.kind === 'user') {
        await enterUser(c, enter.userId, orgId);
      } else {
        await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgId, enter.agentId, enter.runId]);
      }
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const parsed = new URL(ADMIN);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    const appPass = `app_${randomUUID().replaceAll('-', '')}`;
    const workerPass = `wrk_${randomUUID().replaceAll('-', '')}`;
    await setActiveRolePasswords(adminUrl, { ludy_app: appPass, ludy_worker: workerPass }, dbIds);
    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds!.roleName(role);
      u.password = pw;
      return u.toString();
    };

    appPool = createDbPool({ connectionString: loginUrl('ludy_app', appPass), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', workerPass), max: 2 }, dbIds);
    appDb = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrgAndThread(provider: string, kind: 'direct' | 'comment_thread') {
    const ownerEmail = `owner-${randomUUID().slice(0, 8)}@test.local`;
    const memberEmail = `member-${randomUUID().slice(0, 8)}@test.local`;
    const owner = await upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: ownerEmail, name: 'Owner' });
    const member = await upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: memberEmail, name: 'Member' });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'admin'`,
        [orgId, member],
      );
    });
    const connectionId = randomUUID();
    const convId = randomUUID();
    const identityId = randomUUID();
    const partyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'person', 'Customer')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, scopes)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, '{}')`,
        [orgId, connectionId, provider, `acct-${randomUUID().slice(0, 8)}`, `${provider} test`, owner],
      );
      if (provider === 'web_chat') {
        await c.query(
          `INSERT INTO ludy_kernel.web_chat_widget (org_id, widget_key, enabled, allowed_origins, created_by, updated_by)
           VALUES ($1, $2, true, ARRAY['https://shop.test'], $3, $3)`,
          [orgId, `wc_${randomUUID().replaceAll('-', '')}`, owner],
        );
      }
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, account_scope, external_user_id, display_name, party_id)
         VALUES ($1, $2, $3, $4, $5, 'Customer', $6)`,
        [orgId, identityId, provider, connectionId, `cust-${randomUUID().slice(0, 8)}`, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, last_seq, last_inbound_at, reply_window_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, now(), now() + interval '24 hours')`,
        [orgId, convId, connectionId, kind, `th-${randomUUID().slice(0, 8)}`, identityId, provider === 'web_chat' ? null : partyId, provider === 'web_chat'],
      );
    });
    return { orgId, owner, member, connectionId, convId, partyId };
  }

  async function stageFile(args: {
    orgId: string;
    convId: string;
    connectionId: string;
    kind: 'direct' | 'comment_thread';
    uploadedBy: string;
    mediaKind?: 'image' | 'file' | 'video';
    contentType?: string;
    sizeBytes?: number;
    fileName?: string;
  }) {
    const key = conversationKey(args.orgId, newConversationBlobId());
    const sha = sha256Hex(Buffer.from(randomUUID()));
    const { id } = await rt.execute<{ id: string }>(
      'kernel.conversation.outbound_staging_insert',
      {
        conversationId: args.convId,
        channelConnectionId: args.connectionId,
        kind: args.kind,
        mediaKind: args.mediaKind ?? 'image',
        fileName: args.fileName ?? 'photo.png',
        storageKey: key,
        generation: `content:${sha}`,
        sha256: sha,
        contentType: args.contentType ?? 'image/png',
        sizeBytes: args.sizeBytes ?? 1024,
        width: 100,
        height: 100,
      },
      { actor: asUser(args.uploadedBy), orgId: args.orgId },
    );
    return { id, storageKey: key };
  }

  it('pins helper privileges, isolates staged uploads via RLS, and enforces cap <= 20 and storage_key prefix', async () => {
    const helperSigs = [
      'ludy_kernel.conversation_outbound_attachment_attach(uuid,uuid,uuid[])',
      'ludy_kernel.conversation_outbound_staging_insert(uuid,uuid,text,text,text,text,text,text,text,integer,integer,integer)',
      'ludy_kernel.conversation_outbound_staging_delete(uuid,uuid)',
    ];
    await admin(async (c) => {
      const tenantRole = dbIds!.roleName('ludy_tenant');
      for (const sig of helperSigs) {
        const meta = await c.query<{ prosecdef: boolean; proconfig: string[] | null; pub: boolean }>(
          `SELECT
             p.prosecdef,
             p.proconfig,
             pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub
           FROM pg_catalog.pg_proc p
           WHERE p.oid = pg_catalog.to_regprocedure($1)`,
          [sig],
        );
        expect(meta.rows[0]?.prosecdef).toBe(true);
        expect(meta.rows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');
        expect(meta.rows[0]?.pub).toBe(false);
        const execMatrix = await c.query<{ rolname: string; ok: boolean; expected: boolean }>(
          `SELECT r.rolname,
                  pg_catalog.has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE') AS ok,
                  pg_catalog.pg_has_role(r.oid, $2, 'MEMBER') AS expected
           FROM pg_catalog.pg_roles r
           WHERE (r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%')
             AND r.rolname NOT LIKE '%\\_test\\_%'
             AND r.rolname NOT LIKE 'crove\\_test%'
             AND r.rolname NOT LIKE 'ludy\\_test%'
             AND r.rolname <> 'ludy_migrate_test'
             AND NOT r.rolsuper
           ORDER BY r.rolname`,
          [sig, tenantRole],
        );
        expect(execMatrix.rows.length).toBeGreaterThan(0);
        expect(
          execMatrix.rows.every((r) => r.ok === r.expected),
          `${sig} EXECUTE matrix mismatch: ${JSON.stringify(execMatrix.rows.filter((r) => r.ok !== r.expected))}`,
        ).toBe(true);
      }
      const privs = await c.query<{ ins: boolean; upd: boolean; del: boolean }>(
        `SELECT
           pg_catalog.has_table_privilege($1, 'ludy_kernel.conversation_outbound_staging', 'INSERT') AS ins,
           pg_catalog.has_table_privilege($1, 'ludy_kernel.conversation_outbound_staging', 'UPDATE') AS upd,
           pg_catalog.has_table_privilege($1, 'ludy_kernel.conversation_outbound_staging', 'DELETE') AS del`,
        [tenantRole],
      );
      expect(privs.rows[0]).toEqual({ ins: false, upd: false, del: false });
    });

    const a = await seedOrgAndThread('web_chat', 'direct');
    const b = await seedOrgAndThread('web_chat', 'direct');
    const staged = await stageFile({ orgId: a.orgId, convId: a.convId, connectionId: a.connectionId, kind: 'direct', uploadedBy: a.owner });

    // Uploader reads own row.
    const ownRows = await asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(ownRows.rows.map((r) => r.id)).toEqual([staged.id]);

    // Non-uploader admin reads 0 rows and cannot delete uploader's row.
    const otherUserRows = await asTenant(a.orgId, { kind: 'user', userId: a.member }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(otherUserRows.rows).toEqual([]);
    const delOther = await rt.execute<{ deleted: boolean }>(
      'kernel.conversation.outbound_staging_delete',
      { conversationId: a.convId, attachmentId: staged.id },
      { actor: asUser(a.member), orgId: a.orgId },
    );
    expect(delOther.deleted).toBe(false);

    // Cross-org owner reads 0 rows.
    const crossOrgRows = await asTenant(b.orgId, { kind: 'user', userId: b.owner }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(crossOrgRows.rows).toEqual([]);

    // Org-chart agent reads 0 rows and is refused by DEFINER helper.
    const { agentId, positionId } = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(a.owner), orgId: a.orgId },
    );
    await rt.execute('kernel.task.create', { title: 'Staging guard check', assigneePositionId: positionId }, { actor: asUser(a.owner), orgId: a.orgId });
    const started = await workerRt.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId }, { actor: SYSTEM, orgId: a.orgId });
    const runId = started.runId as string;
    const agentRows = await asTenant(a.orgId, { kind: 'agent', agentId, runId }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(agentRows.rows).toEqual([]);
    await expect(
      asTenant(a.orgId, { kind: 'agent', agentId, runId }, (c) =>
        c.query(`SELECT ludy_kernel.conversation_outbound_staging_delete($1, $2)`, [a.convId, staged.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Direct INSERT/UPDATE/DELETE refused for ludy_tenant.
    await expect(
      asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
        c.query(`DELETE FROM ludy_kernel.conversation_outbound_staging WHERE id = $1`, [staged.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Mismatched storage_key prefix rejected.
    const foreignKey = conversationKey(b.orgId, newConversationBlobId());
    const badSha = sha256Hex(Buffer.from('bad'));
    await expect(
      rt.execute(
        'kernel.conversation.outbound_staging_insert',
        {
          conversationId: a.convId,
          channelConnectionId: a.connectionId,
          kind: 'direct',
          mediaKind: 'image',
          fileName: 'evil.png',
          storageKey: foreignKey,
          generation: `content:${badSha}`,
          sha256: badSha,
          contentType: 'image/png',
          sizeBytes: 128,
          width: 10,
          height: 10,
        },
        { actor: asUser(a.owner), orgId: a.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Pending cap <= 20 enforced inside DB helper.
    for (let i = 1; i < 20; i++) {
      await stageFile({ orgId: a.orgId, convId: a.convId, connectionId: a.connectionId, kind: 'direct', uploadedBy: a.owner });
    }
    await expect(
      stageFile({ orgId: a.orgId, convId: a.convId, connectionId: a.connectionId, kind: 'direct', uploadedBy: a.owner }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });

    // Storage quota includes unclaimed staging rows (20 * 1024 = 20480).
    const activeBytes = await asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
      c.query(`SELECT ludy_kernel.org_active_storage_bytes()::text AS bytes`),
    );
    expect(Number(activeBytes.rows[0]?.bytes ?? 0)).toBeGreaterThanOrEqual(20 * 1024);

    // Uploader who loses channel write/read access reads 0 rows (use admin member so LAST_OWNER guard stays intact).
    const memberStaged = await stageFile({ orgId: a.orgId, convId: a.convId, connectionId: a.connectionId, kind: 'direct', uploadedBy: a.member });
    const memberBefore = await asTenant(a.orgId, { kind: 'user', userId: a.member }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(memberBefore.rows.map((r) => r.id)).toEqual([memberStaged.id]);
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [a.orgId, a.member]);
    });
    const lostAccessRows = await asTenant(a.orgId, { kind: 'user', userId: a.member }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(lostAccessRows.rows).toEqual([]);
  });
});
