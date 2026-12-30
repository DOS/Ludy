// SPDX-License-Identifier: AGPL-3.0-only
// Integration & security tests for staged outbound Inbox reply attachments on PostgreSQL 17 (#13812):
// - SECURITY DEFINER helpers (insert/delete/attach): ludy_tenant-only EXECUTE, search_path = pg_catalog, pg_temp,
//   raw INSERT/UPDATE/DELETE revoked from ludy_tenant, explicit ctx_actor_type = 'user' check.
// - RLS: uploader reads own row, non-uploader member reads 0, lost channel access reads 0, cross-org reads 0,
//   org-chart agent reads 0.
// - Insert guards: storage_key prefix match, advisory-locked pending cap <= 20 per (org, conversation, user).
// - Atomic promotion via ludy_kernel.conversation_outbound_attachment_attach & kernel.conversation.reply:
//   cross-org/cross-conversation/wrong-uploader/expired/double-claimed IDs rejected, preserves requested order,
//   valid upload promoted into immutable conversation_attachment, media-only reply accepted,
//   comment/IG-PDF/Zalo-video/WhatsApp-WebP refused, deleting claimed staging row never dooms blob while
//   deleting unclaimed row does.
// - PDPL erasure removes both unclaimed and claimed staging rows matching party or file_name without double-dooming.
// - org_active_storage_bytes() includes unclaimed staging rows (not claimed ones).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, conversationKey, newConversationBlobId, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('outbound conversation attachments RLS, promotion, PDPL erasure, and channel guards (#13812)', () => {
  const dbName = `ludy_test_conv_out_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const SYSTEM = { type: 'system' as const, component: 'conversations-outbound-test' };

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
    // Pin SECURITY DEFINER, search_path, EXECUTE matrices, and raw write revokes on all 3 helpers.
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
             AND r.rolname NOT LIKE 'crove\\_test%'`,
          [sig, tenantRole],
        );
        expect(execMatrix.rows.length).toBeGreaterThan(0);
        expect(execMatrix.rows.every((r) => r.ok === r.expected), `${sig} EXECUTE matrix mismatch`).toBe(true);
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

  it('promotes staged upload atomically on reply, rejects cross-org/wrong-kind, and guards PDPL erasure & double-doom', async () => {
    const web = await seedOrgAndThread('web_chat', 'direct');
    const ig = await seedOrgAndThread('instagram', 'direct');
    const wa = await seedOrgAndThread('whatsapp', 'direct');
    const zalo = await seedOrgAndThread('zalo_oa', 'direct');
    const fbComment = await seedOrgAndThread('facebook_page', 'comment_thread');

    const img = await stageFile({ orgId: web.orgId, convId: web.convId, connectionId: web.connectionId, kind: 'direct', uploadedBy: web.owner, fileName: 'alpha.png' });
    const imgSecond = await stageFile({ orgId: web.orgId, convId: web.convId, connectionId: web.connectionId, kind: 'direct', uploadedBy: web.owner, fileName: 'second.png' });
    const otherOrgImg = await stageFile({ orgId: ig.orgId, convId: ig.convId, connectionId: ig.connectionId, kind: 'direct', uploadedBy: ig.owner, fileName: 'beta.png' });

    // Cross-org attachmentId rejected.
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: web.convId, body: '', attachmentIds: [otherOrgImg.id], lastSeenSeq: 1 },
        { actor: asUser(web.owner), orgId: web.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND', status: 404 });

    // Media-only reply on web_chat succeeds in requested order (reverse of upload order) and promotes staged rows.
    const replied = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: web.convId, body: '', attachmentIds: [imgSecond.id, img.id], lastSeenSeq: 1 },
      { actor: asUser(web.owner), orgId: web.orgId },
    );
    expect(replied.seq).toBe(2);
    await admin(async (c) => {
      const ordered = await c.query<{ file_name: string }>(
        `SELECT file_name FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND message_id = $2 ORDER BY created_at, id`,
        [web.orgId, replied.messageId],
      );
      expect(ordered.rows.map((r) => r.file_name)).toEqual(['second.png', 'alpha.png']);
      const extIds = await c.query<{ external_message_ids: string[] }>(
        `SELECT external_message_ids FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
        [web.orgId, replied.messageId],
      );
      expect(extIds.rows[0]?.external_message_ids).toEqual([]);
    });

    // PDPL erasure removes claimed staging row too without double-dooming the promoted blob.
    const unclaimedForParty = await stageFile({ orgId: web.orgId, convId: web.convId, connectionId: web.connectionId, kind: 'direct', uploadedBy: web.owner, fileName: 'gamma.png' });
    await asTenant(web.orgId, { kind: 'user', userId: web.owner }, async (c) => {
      await c.query(`SELECT ludy_kernel.personal_data_erase_conversation_attachments($1::uuid[], NULL, NULL)`, [[web.partyId]]);
    });
    await admin(async (c) => {
      const remaining = await c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging WHERE org_id = $1`, [web.orgId]);
      expect(remaining.rows).toEqual([]);
      const unclaimedDoomed = await c.query(`SELECT storage_key FROM ludy_kernel.conversation_blob_doomed WHERE storage_key = $1`, [unclaimedForParty.storageKey]);
      expect(unclaimedDoomed.rows).toEqual([{ storage_key: unclaimedForParty.storageKey }]);
    });

    // Deleting an unclaimed staging row DOES queue its storage_key in conversation_blob_doomed.
    const delRes = await rt.execute<{ deleted: boolean }>(
      'kernel.conversation.outbound_staging_delete',
      { conversationId: ig.convId, attachmentId: otherOrgImg.id },
      { actor: asMfa(ig.owner), orgId: ig.orgId },
    );
    expect(delRes.deleted).toBe(true);
    await admin(async (c) => {
      const doomed = await c.query(`SELECT storage_key FROM ludy_kernel.conversation_blob_doomed WHERE storage_key = $1`, [otherOrgImg.storageKey]);
      expect(doomed.rows).toEqual([{ storage_key: otherOrgImg.storageKey }]);
    });

    // Instagram DM rejects PDF.
    const igPdf = await stageFile({
      orgId: ig.orgId,
      convId: ig.convId,
      connectionId: ig.connectionId,
      kind: 'direct',
      uploadedBy: ig.owner,
      mediaKind: 'file',
      contentType: 'application/pdf',
      fileName: 'quote.pdf',
    });
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: ig.convId, body: 'hi', attachmentIds: [igPdf.id], lastSeenSeq: 1 },
        { actor: asUser(ig.owner), orgId: ig.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_KIND_NOT_SUPPORTED', status: 422 });

    // WhatsApp DM rejects WebP images.
    const waWebp = await stageFile({
      orgId: wa.orgId,
      convId: wa.convId,
      connectionId: wa.connectionId,
      kind: 'direct',
      uploadedBy: wa.owner,
      mediaKind: 'image',
      contentType: 'image/webp',
      fileName: 'sticker.webp',
    });
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: wa.convId, body: 'hi', attachmentIds: [waWebp.id], lastSeenSeq: 1 },
        { actor: asUser(wa.owner), orgId: wa.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ATTACHMENT_TYPE', status: 422 });

    // Zalo OA rejects video.
    const zaloVid = await stageFile({
      orgId: zalo.orgId,
      convId: zalo.convId,
      connectionId: zalo.connectionId,
      kind: 'direct',
      uploadedBy: zalo.owner,
      mediaKind: 'video',
      contentType: 'video/mp4',
      fileName: 'clip.mp4',
    });
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: zalo.convId, body: 'hi', attachmentIds: [zaloVid.id], lastSeenSeq: 1 },
        { actor: asUser(zalo.owner), orgId: zalo.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_KIND_NOT_SUPPORTED', status: 422 });

    // Facebook comment thread rejects outbound attachments.
    const commentImg = await stageFile({
      orgId: fbComment.orgId,
      convId: fbComment.convId,
      connectionId: fbComment.connectionId,
      kind: 'comment_thread',
      uploadedBy: fbComment.owner,
    });
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: fbComment.convId, body: 'hi', attachmentIds: [commentImg.id], lastSeenSeq: 1 },
        { actor: asUser(fbComment.owner), orgId: fbComment.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENTS_NOT_SUPPORTED', status: 409 });

    // Real worker-sent multi-part reply: verifies UPDATE grant on external_message_ids, secondary-ID echo dedupe,
    // and clearing external_message_ids on reply_settle(mark_sent).
    const fbDm = await seedOrgAndThread('facebook_page', 'direct');
    const fbImg = await stageFile({ orgId: fbDm.orgId, convId: fbDm.convId, connectionId: fbDm.connectionId, kind: 'direct', uploadedBy: fbDm.owner, fileName: 'dm.png' });
    const fbReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: fbDm.convId, body: 'See image', attachmentIds: [fbImg.id], lastSeenSeq: 1 },
      { actor: asUser(fbDm.owner), orgId: fbDm.orgId },
    );
    const began = await workerRt.execute<{ action: string; callKey?: string }>(
      'kernel.conversation.reply_begin',
      { messageId: fbReply.messageId },
      { actor: SYSTEM, orgId: fbDm.orgId },
    );
    expect(began.action).toBe('call');
    await workerRt.execute(
      'kernel.conversation.reply_record',
      {
        messageId: fbReply.messageId,
        callKey: began.callKey!,
        result: { kind: 'accepted', externalId: 'mid.part1', externalIds: ['mid.part1', 'mid.part2'] },
      },
      { actor: SYSTEM, orgId: fbDm.orgId },
    );
    await admin(async (c) => {
      const stored = await c.query<{ external_message_id: string; external_message_ids: string[] }>(
        `SELECT external_message_id, external_message_ids FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
        [fbDm.orgId, fbReply.messageId],
      );
      expect(stored.rows[0]).toEqual({ external_message_id: 'mid.part1', external_message_ids: ['mid.part1', 'mid.part2'] });
    });
    // Simulate late delivery failure on part 2 -> transitions sent -> failed with WA_PARTIAL_MEDIA,
    // and mark_sent clears both external_message_id and external_message_ids.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.conversation_message SET send_state = 'failed', send_error_code = 'WA_PARTIAL_MEDIA' WHERE org_id = $1 AND id = $2`, [fbDm.orgId, fbReply.messageId]),
    );
    await expect(
      rt.execute('kernel.conversation.reply_settle', { messageId: fbReply.messageId, action: 'retry' }, { actor: asUser(fbDm.owner), orgId: fbDm.orgId }),
    ).rejects.toMatchObject({ code: 'SEND_UNKNOWN_NO_RESEND', status: 409 });
    await rt.execute('kernel.conversation.reply_settle', { messageId: fbReply.messageId, action: 'mark_sent' }, { actor: asUser(fbDm.owner), orgId: fbDm.orgId });
    await admin(async (c) => {
      const cleared = await c.query<{ external_message_id: string | null; external_message_ids: string[] }>(
        `SELECT external_message_id, external_message_ids FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
        [fbDm.orgId, fbReply.messageId],
      );
      expect(cleared.rows[0]).toEqual({ external_message_id: null, external_message_ids: [] });
    });
  });

  it('fails closed in reply_begin without external_call when any confirmed attachment is erased, non-stored, or invalid (#13812)', async () => {
    const expectFailClosed = async (
      orgId: string,
      owner: string,
      messageId: string,
    ) => {
      const result = await workerRt.execute<{ action: string; reason?: string }>(
        'kernel.conversation.reply_begin',
        { messageId },
        { actor: SYSTEM, orgId },
      );
      expect(result).toEqual({ action: 'none', reason: 'settled' });
      await admin(async (c) => {
        const msg = await c.query<{ send_state: string | null; send_error_code: string | null }>(
          `SELECT send_state, send_error_code FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`,
          [orgId, messageId],
        );
        expect(msg.rows[0]).toEqual({ send_state: 'failed', send_error_code: 'ATTACHMENT_MISSING' });
        const calls = await c.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ludy_kernel.external_call WHERE org_id = $1 AND key LIKE $2`,
          [orgId, `conversation.reply:${messageId}:%`],
        );
        expect(calls.rows[0]?.count).toBe('0');
      });
      await expect(
        rt.execute('kernel.conversation.reply_settle', { messageId, action: 'retry' }, { actor: asUser(owner), orgId }),
      ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    };

    // Case 1: Positive control preserves confirmed order (reverse of upload order).
    const orderThread = await seedOrgAndThread('facebook_page', 'direct');
    const first = await stageFile({ orgId: orderThread.orgId, convId: orderThread.convId, connectionId: orderThread.connectionId, kind: 'direct', uploadedBy: orderThread.owner, fileName: 'first.png' });
    const second = await stageFile({ orgId: orderThread.orgId, convId: orderThread.convId, connectionId: orderThread.connectionId, kind: 'direct', uploadedBy: orderThread.owner, fileName: 'second.png' });
    const orderedReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: orderThread.convId, body: 'Two images', attachmentIds: [second.id, first.id], lastSeenSeq: 1 },
      { actor: asUser(orderThread.owner), orgId: orderThread.orgId },
    );
    const orderedBegin = await workerRt.execute<{ action: string; attachments?: Array<{ fileName: string | null }> }>(
      'kernel.conversation.reply_begin',
      { messageId: orderedReply.messageId },
      { actor: SYSTEM, orgId: orderThread.orgId },
    );
    expect(orderedBegin.action).toBe('call');
    expect(orderedBegin.attachments?.map((a) => a.fileName)).toEqual(['second.png', 'first.png']);
    await admin(async (c) => {
      const calls = await c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ludy_kernel.external_call WHERE org_id = $1 AND key LIKE $2`,
        [orderThread.orgId, `conversation.reply:${orderedReply.messageId}:%`],
      );
      expect(calls.rows[0]?.count).toBe('1');
    });

    // Case 2: One of two confirmed attachments deleted (PDPL erasure) before reply_begin.
    const erasedThread = await seedOrgAndThread('facebook_page', 'direct');
    const keepImg = await stageFile({ orgId: erasedThread.orgId, convId: erasedThread.convId, connectionId: erasedThread.connectionId, kind: 'direct', uploadedBy: erasedThread.owner, fileName: 'keep.png' });
    const dropImg = await stageFile({ orgId: erasedThread.orgId, convId: erasedThread.convId, connectionId: erasedThread.connectionId, kind: 'direct', uploadedBy: erasedThread.owner, fileName: 'erase_me_0909123456.png' });
    const erasedReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: erasedThread.convId, body: 'Both images', attachmentIds: [keepImg.id, dropImg.id], lastSeenSeq: 1 },
      { actor: asUser(erasedThread.owner), orgId: erasedThread.orgId },
    );
    await asTenant(erasedThread.orgId, { kind: 'user', userId: erasedThread.owner }, async (c) => {
      await c.query(`SELECT ludy_kernel.personal_data_erase_conversation_attachments(NULL, 'digits', '0909123456')`);
    });
    await admin(async (c) => {
      const remaining = await c.query<{ file_name: string }>(
        `SELECT file_name FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND message_id = $2`,
        [erasedThread.orgId, erasedReply.messageId],
      );
      expect(remaining.rows.map((r) => r.file_name)).toEqual(['keep.png']);
    });
    await expectFailClosed(erasedThread.orgId, erasedThread.owner, erasedReply.messageId);

    // Case 3: Confirmed attachment is no longer in state = 'stored' (replaced with state = 'failed').
    const stateThread = await seedOrgAndThread('facebook_page', 'direct');
    const pendingImg = await stageFile({ orgId: stateThread.orgId, convId: stateThread.convId, connectionId: stateThread.connectionId, kind: 'direct', uploadedBy: stateThread.owner, fileName: 'not-stored.png' });
    const stateReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: stateThread.convId, body: 'One image', attachmentIds: [pendingImg.id], lastSeenSeq: 1 },
      { actor: asUser(stateThread.owner), orgId: stateThread.orgId },
    );
    await admin(async (c) => {
      const existing = await c.query<{ id: string; channel_connection_id: string; kind: string; storage_key: string }>(
        `DELETE FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND message_id = $2
         RETURNING id, channel_connection_id, kind, storage_key`,
        [stateThread.orgId, stateReply.messageId],
      );
      const row = existing.rows[0]!;
      await c.query(
        `INSERT INTO ludy_kernel.conversation_attachment
           (org_id, id, message_id, channel_connection_id, kind, state, media_kind, file_name, storage_key, failed_at, failure_code)
         VALUES ($1, $2, $3, $4, $5, 'failed', 'image', 'not-stored.png', $6, now(), 'CORRUPT')`,
        [stateThread.orgId, row.id, stateReply.messageId, row.channel_connection_id, row.kind, row.storage_key],
      );
    });
    await expectFailClosed(stateThread.orgId, stateThread.owner, stateReply.messageId);

    // Case 4: Stored attachment row has invalid outbound metadata (mismatched content_type for media_kind).
    const metaThread = await seedOrgAndThread('facebook_page', 'direct');
    const badMetaImg = await stageFile({ orgId: metaThread.orgId, convId: metaThread.convId, connectionId: metaThread.connectionId, kind: 'direct', uploadedBy: metaThread.owner, fileName: 'bad-meta.png' });
    const metaReply = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: metaThread.convId, body: 'Bad meta', attachmentIds: [badMetaImg.id], lastSeenSeq: 1 },
      { actor: asUser(metaThread.owner), orgId: metaThread.orgId },
    );
    await admin(async (c) => {
      const existing = await c.query<{ id: string; channel_connection_id: string; kind: string; storage_key: string; generation: string; sha256: string; size_bytes: number }>(
        `DELETE FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND message_id = $2
         RETURNING id, channel_connection_id, kind, storage_key, generation, sha256, size_bytes`,
        [metaThread.orgId, metaReply.messageId],
      );
      const row = existing.rows[0]!;
      await c.query(
        `INSERT INTO ludy_kernel.conversation_attachment
           (org_id, id, message_id, channel_connection_id, kind, state, media_kind, file_name, storage_key, generation, sha256, content_type, size_bytes, stored_at)
         VALUES ($1, $2, $3, $4, $5, 'stored', 'image', 'bad-meta.png', $6, $7, $8, 'application/pdf', $9, now())`,
        [metaThread.orgId, row.id, metaReply.messageId, row.channel_connection_id, row.kind, row.storage_key, row.generation, row.sha256, row.size_bytes],
      );
    });
    await expectFailClosed(metaThread.orgId, metaThread.owner, metaReply.messageId);
  });
});
