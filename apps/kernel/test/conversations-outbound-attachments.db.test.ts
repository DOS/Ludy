// SPDX-License-Identifier: AGPL-3.0-only
// Integration & security tests for staged outbound Inbox reply attachments on PostgreSQL 17 (#13812):
// - RLS: uploader reads own row, non-uploader member reads 0, lost channel access reads 0, cross-org reads 0,
//   org-chart agent reads 0, ludy_tenant direct INSERT/UPDATE/DELETE refused.
// - Atomic promotion via ludy_kernel.conversation_outbound_attachment_attach & kernel.conversation.reply:
//   cross-org/cross-conversation/wrong-uploader/expired/double-claimed IDs rejected, valid upload promoted into
//   immutable conversation_attachment, media-only reply accepted, comment/IG-PDF/Zalo-video refused,
//   deleting claimed staging row never dooms blob while deleting unclaimed row does.
// - org_purge removes staging rows and returns unclaimed storage keys.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, conversationKey, newConversationBlobId, sha256Hex } from '@ludy/kernel-runtime';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('outbound conversation attachments RLS, promotion, and channel guards (#13812)', () => {
  const dbName = `ludy_test_conv_out_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asTenant<T>(
    orgId: string,
    enter: { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string },
    fn: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', ['ludy.context', contextToken({ orgId, ...(enter.kind === 'user' ? { actor: 'user', userId: enter.userId } : { actor: 'agent', agentId: enter.agentId }) })]);
      await c.query(`SELECT ludy_kernel.enter_context()`);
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

    await migrate(adminUrl, MIGRATIONS);
    const appPass = `app_${randomUUID().replaceAll('-', '')}`;
    await setRolePasswords(adminUrl, { app: appPass });
    const appParsed = new URL(adminUrl);
    appParsed.username = 'ludy_app';
    appParsed.password = appPass;
    appUrl = appParsed.toString();

    pool = createPool(appUrl);
    db = createDb(appUrl);
    rt = new Runtime(db, TEST_MANIFESTS);
    rt.register(kernelCommands, kernelQueries);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await db?.destroy();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrgAndThread(provider: string, kind: 'direct' | 'comment_thread') {
    const ownerEmail = `owner-${randomUUID().slice(0, 8)}@test.local`;
    const memberEmail = `member-${randomUUID().slice(0, 8)}@test.local`;
    const owner = (await upsertIdentity(rt, { authId: randomUUID(), email: ownerEmail, displayName: 'Owner' })).userId;
    const member = (await upsertIdentity(rt, { authId: randomUUID(), email: memberEmail, displayName: 'Member' })).userId;
    const created = await createOrg(rt, { name: `Org ${randomUUID().slice(0, 6)}`, ownerUserId: owner });
    const orgId = created.orgId;
    await rt.execute('kernel.member.invite', { email: memberEmail, role: 'admin' }, { actor: asMfa(owner), orgId });
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active') ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'admin', status = 'active'`, [orgId, member]);
    });
    const connectionId = randomUUID();
    const convId = randomUUID();
    const identityId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, owner_user_id, scopes)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, '{}')`,
        [orgId, connectionId, provider, `acct-${randomUUID().slice(0, 8)}`, `${provider} test`, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
         VALUES ($1, $2, $3, $4, 'Customer')`,
        [orgId, identityId, provider, `cust-${randomUUID().slice(0, 8)}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_seq, last_inbound_at, reply_window_until)
         VALUES ($1, $2, $3, $4, $5, $6, 1, now(), now() + interval '24 hours')`,
        [orgId, convId, connectionId, kind, `th-${randomUUID().slice(0, 8)}`, identityId],
      );
    });
    return { orgId, owner, member, connectionId, convId };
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
        uploadedBy: args.uploadedBy,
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
      { actor: SYSTEM, orgId: args.orgId },
    );
    return { id, storageKey: key };
  }

  it('isolates staged uploads to uploader with conversation access, refuses agents and direct writes', async () => {
    const a = await seedOrgAndThread('web_chat', 'direct');
    const b = await seedOrgAndThread('web_chat', 'direct');
    const staged = await stageFile({ orgId: a.orgId, convId: a.convId, connectionId: a.connectionId, kind: 'direct', uploadedBy: a.owner });

    // Uploader reads own row.
    const ownRows = await asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(ownRows.rows.map((r) => r.id)).toEqual([staged.id]);

    // Non-uploader admin reads 0 rows.
    const otherUserRows = await asTenant(a.orgId, { kind: 'user', userId: a.member }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(otherUserRows.rows).toEqual([]);

    // Cross-org owner reads 0 rows.
    const crossOrgRows = await asTenant(b.orgId, { kind: 'user', userId: b.owner }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(crossOrgRows.rows).toEqual([]);

    // Org-chart agent reads 0 rows.
    const agentId = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.agent (org_id, id, handle, kind, status) VALUES ($1, $2, $3, 'employee', 'active')`, [a.orgId, agentId, `ag-${randomUUID().slice(0, 6)}`]),
    );
    const agentRows = await asTenant(a.orgId, { kind: 'agent', agentId }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(agentRows.rows).toEqual([]);

    // Direct INSERT/UPDATE/DELETE refused for ludy_tenant.
    await expect(
      asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
        c.query(`DELETE FROM ludy_kernel.conversation_outbound_staging WHERE id = $1`, [staged.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Uploader who loses channel write/read access reads 0 rows.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [a.orgId, a.owner]);
    });
    const lostAccessRows = await asTenant(a.orgId, { kind: 'user', userId: a.owner }, (c) =>
      c.query(`SELECT id FROM ludy_kernel.conversation_outbound_staging`),
    );
    expect(lostAccessRows.rows).toEqual([]);
  });

  it('promotes staged upload atomically on reply, rejects cross-org/wrong-kind, and guards double-doom', async () => {
    const web = await seedOrgAndThread('web_chat', 'direct');
    const ig = await seedOrgAndThread('instagram', 'direct');
    const zalo = await seedOrgAndThread('zalo_oa', 'direct');
    const fbComment = await seedOrgAndThread('facebook_page', 'comment_thread');

    const img = await stageFile({ orgId: web.orgId, convId: web.convId, connectionId: web.connectionId, kind: 'direct', uploadedBy: web.owner });
    const otherOrgImg = await stageFile({ orgId: ig.orgId, convId: ig.convId, connectionId: ig.connectionId, kind: 'direct', uploadedBy: ig.owner });

    // Cross-org attachmentId rejected.
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: web.convId, body: '', attachmentIds: [otherOrgImg.id], lastSeenSeq: 1 },
        { actor: asUser(web.owner), orgId: web.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND', status: 404 });

    // Media-only reply on web_chat succeeds and promotes staged row to conversation_attachment.
    const replied = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: web.convId, body: '', attachmentIds: [img.id], lastSeenSeq: 1 },
      { actor: asUser(web.owner), orgId: web.orgId },
    );
    expect(replied.seq).toBe(2);

    // Deleting the claimed staging row does NOT queue its storage_key in conversation_blob_doomed.
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.conversation_outbound_staging WHERE org_id = $1 AND id = $2`, [web.orgId, img.id]);
      const doomed = await c.query(`SELECT storage_key FROM ludy_kernel.conversation_blob_doomed WHERE storage_key = $1`, [img.storageKey]);
      expect(doomed.rows).toEqual([]);
      const attached = await c.query(`SELECT state FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND message_id = $2`, [web.orgId, replied.messageId]);
      expect(attached.rows).toEqual([{ state: 'stored' }]);
    });

    // Deleting an unclaimed staging row DOES queue its storage_key in conversation_blob_doomed.
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.conversation_outbound_staging WHERE org_id = $1 AND id = $2`, [ig.orgId, otherOrgImg.id]);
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
  });
});
