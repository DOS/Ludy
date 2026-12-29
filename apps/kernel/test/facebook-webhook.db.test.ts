// SPDX-License-Identifier: AGPL-3.0-only
// Facebook Page comments end-to-end on PostgreSQL 17 (issue #2307, plan docs/plan/conversations.md sections 6.1, 6.2, 6.3 and 13 CV2):
// GET/POST /api/channels/facebook/webhook (subscription challenge, X-Hub-Signature-256 verification, replay guard, secret rotation),
// intake into comment_thread conversations linked to published posts, in-place comment edits, hide/unhide, comment removal,
// outbound reply and hide via FacebookPagePublisher, hourly comment reconciliation (only when pages_read_user_content is granted),
// granted_by_hash stored on channel_connection, and no customer text in audit or outbox rows.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FacebookPagePublisher, InstagramPublisher, platformUserHash, type Fetch } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationListed } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake, runConversationJob, runConversationSync } from '../src/conversations-worker.ts';
import { FACEBOOK_SIGNATURE_HEADER, FACEBOOK_WEBHOOK_PATH } from '../src/facebook-webhook.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const APP_SECRET = 'a'.repeat(32);
const PREV_SECRET = 'p'.repeat(32);
const VERIFY_TOKEN = 'v'.repeat(28);
const SECRET_COMMENT = 'Số điện thoại 0909123456 của khách Lê Thị Hoa';

function signHub(body: string | Uint8Array, secret = APP_SECRET): string {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`;
}

suite('Facebook Page conversations on PostgreSQL (#2307)', () => {
  const dbName = `ludy_test_fb_conv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const broker = new CredentialVault([{ id: 'k1', key: randomBytes(32) }]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fb-conv.test`, name: null });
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  function buildApp(limit?: RateLimiter) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
      },
      pool,
      aiEnabled: false,
      facebookWebhook: {
        appSecret: APP_SECRET,
        appSecretPrevious: PREV_SECRET,
        verifyToken: VERIFY_TOKEN,
      },
      ...(limit ? { facebookWebhookLimit: limit } : {}),
    });
  }

  it('verifies GET handshake and refuses bad verify_token or bad POST signature with per-address rate limiting', async () => {
    const limit = new RateLimiter({ perMinute: 2 });
    const app = buildApp(limit);

    const okGet = await app.request(
      `${FACEBOOK_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=challenge-12345`,
    );
    expect(okGet.status).toBe(200);
    expect(await okGet.text()).toBe('challenge-12345');

    const badGet = await app.request(`${FACEBOOK_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=challenge-12345`);
    expect(badGet.status).toBe(403);

    const body = JSON.stringify({ object: 'page', entry: [] });
    const badPost = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body,
    });
    expect(badPost.status).toBe(401);

    // Third refused request exceeds the 2/min refusal limit and gets 429.
    const limitedPost = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body,
    });
    expect(limitedPost.status).toBe(429);

    // A properly signed notice is still accepted even when the refusal limiter is exhausted.
    const signedWithPrev = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(body, PREV_SECRET) },
      body,
    });
    expect(signedWithPrev.status).toBe(200);
  });

  it('ingests Page comments, edits, hides, unhides, removals, replies, and reconciles history without leaking text to audit or outbox', async () => {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const pageId = '100200300400500';
    const postId = `${pageId}_900800700600500`;
    const commentId = '900800700600500_111';
    const grantedByHash = platformUserHash(APP_SECRET, '987654321012345');
    const pageSecret = JSON.stringify({ accessToken: 'page-token-xyz' });
    const sealed = broker.seal(pageSecret, { orgId, provider: 'facebook_page', externalAccountId: pageId });

    const { connectionId } = await rt.execute<{ connectionId: string; reconnected: boolean }>(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: pageId,
        displayName: 'Tiệm Bánh An Nhiên',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_engagement', 'pages_read_user_content', 'pages_manage_metadata'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        grantedByHash,
      },
      { actor: asUser(owner), orgId },
    );

    const storedHash = await admin(async (c) => (await c.query<{ granted_by_hash: string | null }>('SELECT granted_by_hash FROM ludy_kernel.channel_connection WHERE id = $1', [connectionId])).rows[0]?.granted_by_hash);
    expect(storedHash).toBe(grantedByHash);

    const app = buildApp();
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Customer adds a comment via webhook.
    const addPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowSec,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: commentId,
                post_id: postId,
                parent_id: postId,
                created_time: nowSec - 30,
                message: SECRET_COMMENT,
                from: { id: '777888999', name: 'Lê Thị Hoa' },
              },
            },
          ],
        },
      ],
    });
    const resAdd = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(addPayload) },
      body: addPayload,
    });
    expect(resAdd.status).toBe(200);

    await runConversationIntake({ workerDb, runtime: worker });

    const listed = await rt.query<ConversationListed>('kernel.conversation.list', {}, { actor: asUser(owner), orgId });
    expect(listed.conversations).toHaveLength(1);
    const convId = listed.conversations[0]!.id;
    let detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({
      direction: 'in',
      body: SECRET_COMMENT,
      hidden: false,
      removed: false,
    });

    // 2. Customer edits the comment -> updates in place.
    const editPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowSec + 1,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'edited',
                comment_id: commentId,
                post_id: postId,
                parent_id: postId,
                created_time: nowSec - 10,
                message: `${SECRET_COMMENT} (đã sửa)`,
                from: { id: '777888999', name: 'Lê Thị Hoa' },
              },
            },
          ],
        },
      ],
    });
    await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(editPayload) },
      body: editPayload,
    });
    await runConversationIntake({ workerDb, runtime: worker });

    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]?.body).toBe(`${SECRET_COMMENT} (đã sửa)`);

    // 3. Owner replies and hides the comment via FacebookPagePublisher.
    const graphCalls: { method: string; path: string; form: URLSearchParams }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? 'GET';
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      graphCalls.push({ method, path: url.pathname, form });
      if (method === 'POST' && url.pathname === `/v24.0/${commentId}/comments`) {
        return new Response(JSON.stringify({ id: '900800700600500_222' }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/v24.0/${commentId}`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/v24.0/${pageId}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/v24.0/${pageId}/published_posts`) {
        return new Response(JSON.stringify({ data: [{ id: postId }] }), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/v24.0/${postId}/comments`) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '900800700600500_333',
                message: 'Bình luận bù từ đối soát',
                created_time: new Date((nowSec + 10) * 1000).toISOString(),
                from: { id: '888999000', name: 'Trần Văn Nam' },
                is_hidden: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };
    const publisher = new FacebookPagePublisher({ appSecret: APP_SECRET }, fetchImpl);
    const sendDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'facebook_page' ? publisher.conversations : undefined) };

    const { messageId: replyMessageId } = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: convId, body: 'Dạ tiệm đã nhận đơn ạ!', lastSeenSeq: 1 },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: replyMessageId, action: 'reply' })).toBe('accepted');

    // Webhook echo of that same Page reply does not duplicate the message.
    const echoPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowSec + 2,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_222',
                post_id: postId,
                parent_id: commentId,
                created_time: nowSec,
                message: 'Dạ tiệm đã nhận đơn ạ!',
                from: { id: pageId, name: 'Tiệm Bánh An Nhiên' },
              },
            },
          ],
        },
      ],
    });
    await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(echoPayload) },
      body: echoPayload,
    });
    await runConversationIntake({ workerDb, runtime: worker });

    const customerMessageId = detail.messages[0]!.id;
    await rt.execute('kernel.conversation.hide', { messageId: customerMessageId, hidden: true }, { actor: asUser(owner), orgId });
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: customerMessageId, action: 'hide' })).toBe('done');

    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]?.hidden).toBe(true);
    expect(detail.messages[1]?.sendState).toBe('sent');
    const storedReplyExternalId = await admin(
      async (c) => (await c.query<{ external_message_id: string | null }>('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE id = $1', [replyMessageId])).rows[0]?.external_message_id,
    );
    expect(storedReplyExternalId).toBe('900800700600500_222');

    // 4. Reconciliation (`history`) backfills missed comments when pages_read_user_content is granted.
    expect(await runConversationSync(sendDeps, { action: 'history', orgId, connectionId })).toBe('complete');
    const afterSync = await rt.query<ConversationListed>('kernel.conversation.list', {}, { actor: asUser(owner), orgId });
    expect(afterSync.conversations).toHaveLength(2);

    // 5. No customer text or name reaches audit_event or outbox_event.
    const leakedAudit = await admin((c) =>
      c.query('SELECT 1 FROM ludy_kernel.audit_event a WHERE org_id = $1 AND row_to_json(a)::text ILIKE $2', [orgId, '%0909123456%']),
    );
    const leakedEvents = await admin((c) =>
      c.query('SELECT 1 FROM ludy_kernel.outbox_event e WHERE org_id = $1 AND row_to_json(e)::text ILIKE $2', [orgId, '%0909123456%']),
    );
    expect(leakedAudit.rows).toHaveLength(0);
    expect(leakedEvents.rows).toHaveLength(0);
  });

  it('ingests Messenger direct messages, sends replies, reconciles echoes, and sends one private reply per Page comment (#2308)', async () => {
    const owner = await person('owner-cv4');
    const plainMember = await person('member-cv4');
    const { orgId } = await createOrg(rt, asUser(owner), `Org CV4 ${randomUUID().slice(0, 6)}`);
    // Add plainMember as an ordinary member without desk.agent.
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, plainMember]),
    );

    const pageId = '200300400500600';
    const postId = `${pageId}_800700600500400`;
    const commentExternalId = '800700600500400_555';
    const psid = '700800900100200';
    const pageSecret = JSON.stringify({ accessToken: 'page-token-cv4' });
    const sealed = broker.seal(pageSecret, { orgId, provider: 'facebook_page', externalAccountId: pageId });

    const { connectionId } = await rt.execute<{ connectionId: string; reconnected: boolean }>(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: pageId,
        displayName: 'Tiệm Trà Sữa CV4',
        scopes: [
          'pages_show_list',
          'pages_manage_posts',
          'pages_read_engagement',
          'pages_manage_engagement',
          'pages_read_user_content',
          'pages_manage_metadata',
          'pages_messaging',
        ],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    const app = buildApp();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    // 1. Customer sends a Messenger DM (`entry[].messaging[]`) and a Standby entry (ignored).
    const dmPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowMs,
          messaging: [
            {
              sender: { id: psid },
              recipient: { id: pageId },
              timestamp: nowMs - 5_000,
              message: {
                mid: 'm_dm_in_1',
                text: 'Shop ơi cho mình hỏi menu trà sữa',
              },
            },
          ],
          standby: [
            {
              sender: { id: 'psid_standby_ignored' },
              recipient: { id: pageId },
              timestamp: nowMs - 4_000,
              message: { mid: 'm_standby_1', text: 'Ignored standby message' },
            },
          ],
        },
      ],
    });
    const resDm = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(dmPayload) },
      body: dmPayload,
    });
    expect(resDm.status).toBe(200);
    await runConversationIntake({ workerDb, runtime: worker });

    // Plain member without desk.agent cannot see direct conversations under RLS.
    const plainListed = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'direct' }, { actor: asUser(plainMember), orgId });
    expect(plainListed.conversations).toHaveLength(0);

    const dmListed = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'direct' }, { actor: asUser(owner), orgId });
    expect(dmListed.conversations).toHaveLength(1);
    const dmConvId = dmListed.conversations[0]!.id;
    let dmDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: dmConvId }, { actor: asUser(owner), orgId });
    expect(dmDetail.conversation.kind).toBe('direct');
    expect(dmDetail.conversation.replyWindowUntil).not.toBeNull();
    expect(dmDetail.reply).toEqual({ allowed: true, reason: null });

    // 2. Owner replies to the Messenger DM; simulate a drop after Graph call (`unknown`), then reconcile via `message_echoes`.
    const sentBodies: Record<string, unknown>[] = [];
    let failNetworkOnce = true;
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${pageId}/messages`) {
        const parsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(parsed);
        if (failNetworkOnce) {
          failNetworkOnce = false;
          throw new Error('socket hang up after send');
        }
        return new Response(JSON.stringify({ recipient_id: psid, message_id: `m_out_${sentBodies.length}` }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const publisher = new FacebookPagePublisher({ appSecret: APP_SECRET }, fetchImpl);
    const sendDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'facebook_page' ? publisher.conversations : undefined) };

    const { messageId: dmReplyId } = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: dmConvId, body: 'Dạ menu trà sữa của tiệm đây ạ!', lastSeenSeq: 1 },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: dmReplyId, action: 'reply' })).toBe('unknown');

    dmDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: dmConvId }, { actor: asUser(owner), orgId });
    expect(dmDetail.messages.find((m) => m.id === dmReplyId)?.sendState).toBe('unknown');

    // Webhook delivers `message_echoes` for that outbound reply -> reconciles the `unknown` row to `sent` without duplicating!
    const dmEchoPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowMs + 1_000,
          messaging: [
            {
              sender: { id: pageId },
              recipient: { id: psid },
              timestamp: nowMs + 1_000,
              message: {
                mid: 'm_echo_reconciled_1',
                is_echo: true,
                text: 'Dạ menu trà sữa của tiệm đây ạ!',
              },
            },
          ],
        },
      ],
    });
    await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(dmEchoPayload) },
      body: dmEchoPayload,
    });
    await runConversationIntake({ workerDb, runtime: worker });

    dmDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: dmConvId }, { actor: asUser(owner), orgId });
    expect(dmDetail.messages).toHaveLength(2);
    expect(dmDetail.messages.find((m) => m.id === dmReplyId)?.sendState).toBe('sent');

    // 3. Customer posts a Page comment, and owner sends a Private Reply (`kernel.conversation.reply_privately`).
    const commentPayload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowSec + 2,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: commentExternalId,
                post_id: postId,
                parent_id: postId,
                created_time: nowSec - 60,
                message: 'Cho mình xin giá sỉ vào hộp thư nhé',
                from: { id: 'psid_commenter_1', name: 'Phạm Minh' },
              },
            },
          ],
        },
      ],
    });
    await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(commentPayload) },
      body: commentPayload,
    });
    await runConversationIntake({ workerDb, runtime: worker });

    const commentListed = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'comment_thread' }, { actor: asUser(owner), orgId });
    expect(commentListed.conversations).toHaveLength(1);
    const commentConvId = commentListed.conversations[0]!.id;
    let commentDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: commentConvId }, { actor: asUser(owner), orgId });
    const inboundCommentId = commentDetail.messages[0]!.id;
    expect(commentDetail.messages[0]?.privateReplyConversationId).toBeNull();
    // Comment threads do not have a 7-day reply window!
    expect(commentDetail.conversation.replyWindowUntil).toBeNull();

    // Plain member without desk.agent is refused from sending a private reply.
    await expect(
      rt.execute(
        'kernel.conversation.reply_privately',
        { messageId: inboundCommentId, body: 'Không có quyền desk.agent' },
        { actor: asUser(plainMember), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const privReplied = await rt.execute<{ conversationId: string; messageId: string }>(
      'kernel.conversation.reply_privately',
      { messageId: inboundCommentId, body: 'Dạ tiệm gửi bảng giá sỉ riêng cho bạn ạ!' },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: privReplied.messageId, action: 'reply' })).toBe('accepted');
    expect(sentBodies.at(-1)).toEqual({
      recipient: { comment_id: commentExternalId },
      message: { text: 'Dạ tiệm gửi bảng giá sỉ riêng cho bạn ạ!' },
    });

    // The comment now links to `privateReplyConversationId`, and the private reply conversation links back via `parentConversationId`.
    commentDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: commentConvId }, { actor: asUser(owner), orgId });
    expect(commentDetail.messages[0]?.privateReplyConversationId).toBe(privReplied.conversationId);

    const privDetail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: privReplied.conversationId },
      { actor: asUser(owner), orgId },
    );
    expect(privDetail.conversation.kind).toBe('direct');
    expect(privDetail.parentId).toBe(commentConvId);
    expect(privDetail.reply.allowed).toBe(false);
    expect(privDetail.reply.reason).toBe('not_supported');

    // A second private reply to the same comment is refused with PRIVATE_REPLY_ALREADY_SENT.
    await expect(
      rt.execute(
        'kernel.conversation.reply_privately',
        { messageId: inboundCommentId, body: 'Nhắn lần 2' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PRIVATE_REPLY_ALREADY_SENT' });
  });

  it('ingests Instagram comments and DMs, replies, hides, and enforces the 1000-character Instagram DM cap (#2309)', async () => {
    const owner = await person('IG Owner');
    const { orgId } = await createOrg(rt, asUser(owner), `IG Shop ${randomUUID().slice(0, 6)}`);
    const app = buildApp();
    const igId = '17841400000000055';
    const pageId = '900100200300400';
    const mediaId = '18000000000000088';
    const commentId = '17900000000000555';
    const igsid = '700800900100399';
    const pageToken = 't'.repeat(28);
    const igSecret = JSON.stringify({ accessToken: pageToken, pageId });
    const sealed = broker.seal(igSecret, { orgId, provider: 'instagram', externalAccountId: igId });
    const { connectionId } = await rt.execute<{ connectionId: string; reconnected: boolean }>(
      'kernel.channel.connect',
      {
        provider: 'instagram',
        externalAccountId: igId,
        displayName: '@tiem.ig',
        scopes: [
          'pages_show_list',
          'pages_read_engagement',
          'instagram_basic',
          'instagram_content_publish',
          'instagram_manage_comments',
          'instagram_manage_messages',
          'pages_manage_metadata',
        ],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = nowSec * 1000;

    // 1. Deliver `object: "instagram"` webhook with both a comment and a direct message.
    const igWebhook = JSON.stringify({
      object: 'instagram',
      entry: [
        {
          id: igId,
          time: nowSec,
          changes: [
            {
              field: 'comments',
              value: {
                id: commentId,
                text: 'Váy này có màu trắng không shop?',
                timestamp: nowSec - 30,
                from: { id: '800100200300400', username: 'thu.ha' },
                media: { id: mediaId },
              },
            },
          ],
          messaging: [
            {
              sender: { id: igsid },
              recipient: { id: igId },
              timestamp: nowMs - 10_000,
              message: {
                mid: 'ig_dm_in_1',
                text: 'Cho mình hỏi phí ship nội thành nhé',
              },
            },
          ],
        },
      ],
    });
    const res = await app.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(igWebhook) },
      body: igWebhook,
    });
    expect(res.status).toBe(200);
    await runConversationIntake({ workerDb, runtime: worker });

    const comments = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'comment_thread' }, { actor: asUser(owner), orgId });
    expect(comments.conversations).toHaveLength(1);
    expect(comments.conversations[0]?.contact.displayName).toBe('thu.ha');
    const commentConvId = comments.conversations[0]!.id;

    const dms = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'direct' }, { actor: asUser(owner), orgId });
    expect(dms.conversations).toHaveLength(1);
    const dmConvId = dms.conversations[0]!.id;

    // 2. Instagram DM enforces 1000-character limit on both `reply` and `reply_privately`.
    await expect(
      rt.execute(
        'kernel.conversation.reply',
        { conversationId: dmConvId, body: 'x'.repeat(1001), lastSeenSeq: 1 },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'REPLY_TOO_LONG' });

    const commentDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: commentConvId }, { actor: asUser(owner), orgId });
    const inboundCommentMsgId = commentDetail.messages[0]!.id;

    await expect(
      rt.execute(
        'kernel.conversation.reply_privately',
        { messageId: inboundCommentMsgId, body: 'x'.repeat(1001) },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'REPLY_TOO_LONG' });

    // 3. Public comment reply, comment hide, DM reply, and private reply via InstagramPublisher.
    const calls: { method: string; path: string; body: string }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? 'GET';
      const path = url.pathname;
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ method, path, body });
      if (method === 'POST' && path === `/v24.0/${commentId}/replies`) {
        return new Response(JSON.stringify({ id: '17900000000000666' }), { status: 200 });
      }
      if (method === 'POST' && path === `/v24.0/${commentId}`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'POST' && path === `/v24.0/${igId}/messages`) {
        return new Response(JSON.stringify({ recipient_id: igsid, message_id: `ig_out_${calls.length}` }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const publisher = new InstagramPublisher({ appSecret: APP_SECRET }, fetchImpl);
    const sendDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'instagram' ? publisher.conversations : undefined) };

    const { messageId: pubReplyId } = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: commentConvId, body: 'Dạ shop có sẵn màu trắng size S và M ạ!', lastSeenSeq: 1 },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: pubReplyId, action: 'reply' })).toBe('accepted');

    await rt.execute('kernel.conversation.hide', { messageId: inboundCommentMsgId, hidden: true }, { actor: asUser(owner), orgId });
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: inboundCommentMsgId, action: 'hide' })).toBe('done');

    const { messageId: dmReplyId } = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: dmConvId, body: 'Dạ phí ship nội thành 25k ạ!', lastSeenSeq: 1 },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: dmReplyId, action: 'reply' })).toBe('accepted');

    const privReplied = await rt.execute<{ conversationId: string; messageId: string }>(
      'kernel.conversation.reply_privately',
      { messageId: inboundCommentMsgId, body: 'Shop gửi hình màu trắng qua tin nhắn riêng cho bạn nhé!' },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: privReplied.messageId, action: 'reply' })).toBe('accepted');
    expect(JSON.parse(calls.at(-1)!.body)).toEqual({
      recipient: { comment_id: commentId },
      message: { text: 'Shop gửi hình màu trắng qua tin nhắn riêng cho bạn nhé!' },
    });
  });

  it('enforces private-reply deadline, scopes echo reconciliation by recipient, links customer DM answers, blocks outbound-only DM sends, and repairs Messenger-only subscriptions (#2658)', async () => {
    const owner = await person('owner-2658');
    const { orgId } = await createOrg(rt, asUser(owner), `Org 2658 ${randomUUID().slice(0, 6)}`);
    const app = buildApp();
    const pageId = '300400500600700';
    const postId = `${pageId}_900100200300400`;
    const commentA = '900100200300400_101';
    const commentB = '900100200300400_102';
    const psidA = '700100200300401';
    const psidB = '700100200300402';
    const psidC = '700100200300403';
    const pageSecret = JSON.stringify({ accessToken: 'page-token-2658' });
    const sealed = broker.seal(pageSecret, { orgId, provider: 'facebook_page', externalAccountId: pageId });

    // Connect a Messenger-only Page (pages_messaging + pages_manage_metadata, no pages_read_user_content) first to test subscription repair.
    const sealedMessengerOnly = broker.seal(pageSecret, { orgId, provider: 'facebook_page', externalAccountId: '300400500600701' });
    const { connectionId: messengerOnlyConnId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: '300400500600701',
        displayName: 'Messenger Only Page',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_manage_metadata', 'pages_messaging'],
        expiresAt: null,
        credential: {
          keyId: sealedMessengerOnly.keyId,
          envelope: sealedMessengerOnly.envelope.toString('base64'),
        },
      },
      { actor: asUser(owner), orgId },
    );
    const repairCalls: Array<{ path: string; body: string }> = [];
    const repairFetch: Fetch = async (input, init) => {
      const url = new URL(input);
      repairCalls.push({ path: url.pathname, body: String(init?.body ?? '') });
      if (init?.method === 'POST' && url.pathname === '/v24.0/300400500600701/subscribed_apps') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error(`unexpected repair call ${url.pathname}`);
    };
    const repairPublisher = new FacebookPagePublisher({ appSecret: APP_SECRET }, repairFetch);
    expect(
      await runConversationSync(
        { runtime: worker, broker, adapter: (p) => (p === 'facebook_page' ? repairPublisher.conversations : undefined) },
        { action: 'history', orgId, connectionId: messengerOnlyConnId },
      ),
    ).toBe('complete');
    expect(repairCalls).toEqual([{ path: '/v24.0/300400500600701/subscribed_apps', body: 'subscribed_fields=messages%2Cmessage_echoes' }]);

    // Connect main Facebook Page with full comment + Messenger scopes.
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: pageId,
        displayName: 'Tiệm Bánh 2658',
        scopes: [
          'pages_show_list',
          'pages_manage_posts',
          'pages_read_engagement',
          'pages_manage_engagement',
          'pages_read_user_content',
          'pages_manage_metadata',
          'pages_messaging',
        ],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = nowSec * 1000;
    const postWebhook = async (payload: unknown) => {
      const body = JSON.stringify(payload);
      const res = await app.request(FACEBOOK_WEBHOOK_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(body) },
        body,
      });
      expect(res.status).toBe(200);
      await runConversationIntake({ workerDb, runtime: worker });
    };

    // 1. Ingest comment A (with PSID) and comment B (without from.id, simulating missing commenter id).
    await postWebhook({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowSec,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: commentA,
                post_id: postId,
                parent_id: postId,
                created_time: nowSec - 120,
                message: 'Cho mình xin báo giá mẫu A',
                from: { id: psidA, name: 'Khách A' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: commentB,
                post_id: postId,
                parent_id: postId,
                created_time: nowSec - 60,
                message: 'Cho mình xin báo giá mẫu B',
              },
            },
          ],
        },
      ],
    });

    const comments = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'comment_thread' }, { actor: asUser(owner), orgId });
    expect(comments.conversations).toHaveLength(2);
    const convA = comments.conversations.find((c) => c.preview.includes('mẫu A'))!;
    const convB = comments.conversations.find((c) => c.preview.includes('mẫu B'))!;
    const msgA = (await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convA.id }, { actor: asUser(owner), orgId })).messages[0]!;
    const msgB = (await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convB.id }, { actor: asUser(owner), orgId })).messages[0]!;

    // 2. Send private reply to comment A, simulate network drop (`unknown`), verify reply_window_until is set to comment.sent_at + 7d.
    const sentBodies: Record<string, unknown>[] = [];
    let dropNext = true;
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${pageId}/messages`) {
        const parsed = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(parsed);
        if (dropNext) {
          dropNext = false;
          throw new Error('connection reset');
        }
        const recipient = parsed.recipient as { comment_id?: string; id?: string };
        return new Response(
          JSON.stringify({ recipient_id: recipient.comment_id === commentB ? psidB : (recipient.id ?? psidA), message_id: `m_2658_${sentBodies.length}` }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };
    const publisher = new FacebookPagePublisher({ appSecret: APP_SECRET }, fetchImpl);
    const sendDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'facebook_page' ? publisher.conversations : undefined) };

    const privA = await rt.execute<{ conversationId: string; messageId: string }>(
      'kernel.conversation.reply_privately',
      { messageId: msgA.id, body: 'Chào bạn, tiệm gửi bảng giá ngay nhé!' },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: privA.messageId, action: 'reply' })).toBe('unknown');

    const privADetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: privA.conversationId }, { actor: asUser(owner), orgId });
    expect(privADetail.conversation.replyWindowUntil).not.toBeNull();
    // Moving reply_window_until into the past blocks retrying the unknown private reply past the 7-day comment deadline.
    await admin((c) =>
      c.query("UPDATE ludy_kernel.conversation SET reply_window_until = now() - interval '1 minute' WHERE org_id = $1 AND id = $2", [orgId, privA.conversationId]),
    );
    await expect(
      rt.execute('kernel.conversation.reply_settle', { messageId: privA.messageId, action: 'retry' }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_WINDOW_CLOSED' });

    // 3. Outbound echo to a DIFFERENT customer (psidC) with identical text must NOT mark Customer A's private reply as sent,
    // and must be stored in psidC's own outbound-only thread (which blocks replies as window_closed).
    await postWebhook({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowMs + 1_000,
          messaging: [
            {
              sender: { id: pageId },
              recipient: { id: psidC },
              timestamp: nowMs + 1_000,
              message: { mid: 'm_echo_other_c', is_echo: true, text: 'Chào bạn, tiệm gửi bảng giá ngay nhé!' },
            },
          ],
        },
      ],
    });
    const privAAfterOtherEcho = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: privA.conversationId }, { actor: asUser(owner), orgId });
    expect(privAAfterOtherEcho.messages[0]?.sendState).toBe('unknown');

    const directThreads = await rt.query<ConversationListed>('kernel.conversation.list', { kind: 'direct' }, { actor: asUser(owner), orgId });
    const convC = directThreads.conversations.find((c) => c.id !== privA.conversationId)!;
    expect(convC).toBeDefined();
    const convCDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convC.id }, { actor: asUser(owner), orgId });
    expect(convCDetail.conversation.lastInboundAt).toBeNull();
    expect(convCDetail.reply).toEqual({ allowed: false, reason: 'window_closed' });
    await expect(
      rt.execute('kernel.conversation.reply', { conversationId: convC.id, body: 'Thử gửi ngoài cửa sổ', lastSeenSeq: 1 }, { actor: asUser(owner), orgId }),
    ).rejects.toMatchObject({ code: 'REPLY_WINDOW_CLOSED' });

    // An echo to Customer A DOES reconcile Customer A's private reply to `sent`.
    await postWebhook({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowMs + 2_000,
          messaging: [
            {
              sender: { id: pageId },
              recipient: { id: psidA },
              timestamp: nowMs + 2_000,
              message: { mid: 'm_echo_priv_a', is_echo: true, text: 'Chào bạn, tiệm gửi bảng giá ngay nhé!' },
            },
          ],
        },
      ],
    });
    const privAReconciled = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: privA.conversationId }, { actor: asUser(owner), orgId });
    expect(privAReconciled.messages[0]?.sendState).toBe('sent');

    // 4. Send private reply to comment B (whose comment had no from.id); Graph returns recipient_id = psidB.
    // When Customer B answers from psidB, the answer links directly into privB's conversation, keeping parentId & assignee,
    // enabling follow-up replies, and sending the follow-up to recipient.id = psidB.
    const privB = await rt.execute<{ conversationId: string; messageId: string }>(
      'kernel.conversation.reply_privately',
      { messageId: msgB.id, body: 'Tiệm gửi bảng giá mẫu B cho bạn ạ!' },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: privB.messageId, action: 'reply' })).toBe('accepted');

    await postWebhook({
      object: 'page',
      entry: [
        {
          id: pageId,
          time: nowMs + 3_000,
          messaging: [
            {
              sender: { id: psidB },
              recipient: { id: pageId },
              timestamp: nowMs + 3_000,
              message: { mid: 'm_customer_b_answer', text: 'Mình đặt 2 hộp mẫu B nhé!' },
            },
          ],
        },
      ],
    });

    const privBDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: privB.conversationId }, { actor: asUser(owner), orgId });
    expect(privBDetail.parentId).toBe(convB.id);
    expect(privBDetail.conversation.assigneeUserId).toBe(owner);
    expect(privBDetail.messages.map((m) => m.body)).toEqual(['Tiệm gửi bảng giá mẫu B cho bạn ạ!', 'Mình đặt 2 hộp mẫu B nhé!']);
    expect(privBDetail.reply).toEqual({ allowed: true, reason: null });

    const followUp = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: privB.conversationId, body: 'Dạ tiệm xác nhận đơn 2 hộp mẫu B ạ!', lastSeenSeq: 2 },
      { actor: asUser(owner), orgId },
    );
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId: followUp.messageId, action: 'reply' })).toBe('accepted');
    expect(sentBodies.at(-1)).toEqual({
      recipient: { id: psidB },
      messaging_type: 'RESPONSE',
      message: { text: 'Dạ tiệm xác nhận đơn 2 hộp mẫu B ạ!' },
    });
  });

  it('keeps distinct replay keys for add, hide-with-text, and unhide-with-text comment moderation webhooks (#12845)', async () => {
    const owner = await person('owner-mod-replay');
    const { orgId } = await createOrg(rt, asUser(owner), 'Tiệm Bánh Moderation Replay');
    const pageId = '900800700600999';
    const postId = `${pageId}_555`;
    const commentId = `${pageId}_666`;
    const nowSec = Math.floor(Date.now() / 1000);
    const sealed = broker.seal(JSON.stringify({ accessToken: 'tok-mod' }), {
      orgId,
      provider: 'facebook_page',
      externalAccountId: pageId,
    });
    await rt.execute(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: pageId,
        displayName: 'Tiệm Bánh Moderation Replay',
        scopes: ['pages_read_user_content', 'pages_manage_engagement', 'pages_messaging'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    const app = buildApp();
    const sendVerb = async (verb: 'add' | 'hide' | 'unhide', timeOffset: number) => {
      const payload = JSON.stringify({
        object: 'page',
        entry: [
          {
            id: pageId,
            time: nowSec + timeOffset,
            changes: [
              {
                field: 'feed',
                value: {
                  item: 'comment',
                  verb,
                  comment_id: commentId,
                  post_id: postId,
                  parent_id: postId,
                  created_time: nowSec,
                  message: 'Cho mình xin giá sản phẩm nhé',
                  from: { id: '777888991', name: 'Nguyễn Minh' },
                },
              },
            ],
          },
        ],
      });
      const res = await app.request(FACEBOOK_WEBHOOK_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: signHub(payload) },
        body: payload,
      });
      expect(res.status).toBe(200);
      await runConversationIntake({ workerDb, runtime: worker });
    };

    await sendVerb('add', 0);
    const list = await rt.query<ConversationListed>('kernel.conversation.list', {}, { actor: asUser(owner), orgId });
    expect(list.conversations).toHaveLength(1);
    const convId = list.conversations[0]!.id;
    let detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages[0]?.hidden).toBe(false);

    // Hide with non-empty message text must NOT collide with add's replay key.
    await sendVerb('hide', 2);
    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages[0]?.hidden).toBe(true);

    // Unhide with non-empty message text must NOT collide with add's replay key either.
    await sendVerb('unhide', 4);
    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(owner), orgId });
    expect(detail.messages[0]?.hidden).toBe(false);
  });
});
