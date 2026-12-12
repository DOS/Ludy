// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for TikTok Shop buyer chat in Hộp thư (#8186, plan docs/plan/conversations-channels.md section 4.6):
// - real TikTok Shop seller authorization (`finance.marketplace_connection.connect` -> `runMarketplaceAuthorize`) automatically provisioning the `tiktok_shop` Hộp thư channel and polling the first buyer chat (AI off), plus unlinking automatically deleting the buyer chat;
// - read-only `seller.cs.read`-only connection refusing replies (`TIKTOK_SHOP_WRITE_SCOPE_MISSING` and `reply.allowed = false`);
// - MCP reads (`kernel.mcp.conversations`, `kernel.mcp.conversation`, `finance.mcp.marketplace_order`) returning linked order status and item lines with zero buyer PII;
// - Dy proposing a reply (`kernel.conversation.reply_approved`) requiring human approval before mocked worker delivery (zero AI auto-send), plus AI-off direct human reply;
// - 90-day retention cap in BOTH `ludy_kernel.conversation_purge_due(integer)` and `kernel.conversation.purge_expired` for BOTH whole expired threads AND 91-day-old messages inside still-active threads (even under default 24 months or "keep forever", while preserving non-TikTok-Shop channels);
// - automatic deletion of `tiktok_shop` threads, messages, orphan identities, and pending proposals on `kernel.channel.disconnect`;
// - zero customer message text or buyer PII in `audit_event` rows and `kernel.wake.conversations` wake bodies.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TIKTOK_SHOP_CS_READ_SCOPE,
  TIKTOK_SHOP_CS_WRITE_SCOPE,
  TikTokShopConversations,
} from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CONVERSATION_TIKTOK_SHOP_REPLY_MAX, type ConversationDetail, type ConversationSummary } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, marketplaceAuthorizeCodeAccount, type MarketplaceProvider } from '@ludy/mod-finance';
import { dueConversationSync, runConversationIntake, runConversationJob, runConversationSync } from '../src/conversations-worker.ts';
import { runMarketplaceAuthorize } from '../src/marketplace-poll-job.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_BUYER_TEXT = 'CANARY-TT-BUYER-MSG-8186 Shop kiem tra don hang giup minh';
const CANARY_REPLY_TEXT = 'CANARY-TT-REPLY-MSG-8186 Don cua ban dang tren duong giao a';

suite('TikTok Shop buyer chat in Hộp thư (#8186)', () => {
  const dbName = `ludy_test_tiktok_shop_chat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  async function enqueueNotice(provider: string, body: Buffer): Promise<void> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('SELECT ludy_kernel.conversation_inbound_enqueue($1, $2)', [provider, body]);
    } finally {
      await client.end();
    }
  }

  async function setupOrg(label: string, scopes: string[] = [TIKTOK_SHOP_CS_READ_SCOPE, TIKTOK_SHOP_CS_WRITE_SCOPE]) {
    const owner = await upsertIdentity(db, { issuer: 'tt-chat-test', subject: randomUUID(), email: `${label}-owner-${randomUUID().slice(0, 8)}@tt-chat.test`, name: `Owner ${label}` });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    const shopId = `74900${Math.floor(100000 + Math.random() * 899999)}`;
    const secretPayload = JSON.stringify({
      appKey: 'tt-app-key-test',
      appSecret: 'tt-app-secret-test',
      accessToken: `tt-token-${randomBytes(12).toString('hex')}`,
      shopCipher: `TTP_cipher_${label}`,
      shopId,
    });
    const sealed = vault.seal(secretPayload, { orgId, provider: 'tiktok_shop', externalAccountId: shopId });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'tiktok_shop',
        externalAccountId: shopId,
        displayName: `TikTok Shop ${label}`,
        scopes,
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );

    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    return { orgId, owner, shopId, connectionId, dyActor };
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
    const uApp = new URL(adminUrl);
    uApp.username = 'ludy_app';
    uApp.password = 'test-app-pw';
    appUrl = uApp.toString();
    const uWorker = new URL(adminUrl);
    uWorker.username = 'ludy_worker';
    uWorker.password = 'test-worker-pw';
    pool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: uWorker.toString(), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const registered = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all([pool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('connects seller marketplace authorization to Hộp thư polling (AI off) and erases buyer chats when the marketplace connection is unlinked', async () => {
    const owner = await upsertIdentity(db, { issuer: 'tt-auth-test', subject: randomUUID(), email: `auth-owner-${randomUUID().slice(0, 8)}@tt-chat.test`, name: 'Seller Owner' });
    const { orgId } = await createOrg(rt, asUser(owner), 'Shop Auth Flow');
    const shopId = '74900987654';
    const orderNo = '577AUTH000000123';

    // 1. Seller connects TikTok Shop marketplace connection (`marketplace_tiktok_shop`).
    const target = await rt.query<{ legalEntityId: string }>('finance.marketplace_connection.target', { adapter: 'tiktok_shop', platform: 'tiktok_shop', legalEntityId: null }, { actor: asUser(owner), orgId });
    const externalAccountId = `${target.legalEntityId}:tiktok_shop`;
    const initialSecret = JSON.stringify({ appKey: 'tt-app-key', appSecret: 'tt-app-secret', serviceId: 'svc-123' });
    const sealedInit = vault.seal(initialSecret, { orgId, provider: 'marketplace_tiktok_shop', externalAccountId });
    const connected = await rt.execute<{ id: string }>(
      'finance.marketplace_connection.connect',
      {
        adapter: 'tiktok_shop',
        platform: 'tiktok_shop',
        legalEntityId: target.legalEntityId,
        displayName: 'TikTok Shop VN',
        credential: { keyId: sealedInit.keyId, envelope: sealedInit.envelope.toString('base64') },
        appKey: 'svc-123',
      },
      { actor: asUser(owner), orgId },
    );

    // 2. Seller authorizes via TikTok consent flow; worker completes exchange with CS scopes -> automatically provisions `tiktok_shop` Hộp thư channel.
    const state = randomBytes(16).toString('hex');
    const stateHash = `sha256:${createHash('sha256').update(state, 'utf8').digest('hex')}`;
    await rt.execute('finance.marketplace_connection.authorize_begin', { id: connected.id, stateHash }, { actor: asUser(owner), orgId });
    const sealedCode = vault.seal('one-time-code', { orgId, provider: 'marketplace_tiktok_shop', externalAccountId: marketplaceAuthorizeCodeAccount(connected.id) });
    await rt.execute(
      'finance.marketplace_connection.authorize_finish',
      { stateHash, codeKeyId: sealedCode.keyId, codeEnvelope: sealedCode.envelope.toString('base64') },
      { actor: asUser(owner), orgId },
    );

    const fakeProvider: MarketplaceProvider = {
      id: 'tiktok_shop',
      hosts: ['open-api.tiktokglobalshop.com'],
      connectFields: ['appKey', 'appSecret', 'serviceId'],
      capabilities: { platforms: { tiktok_shop: { pageSize: 50, windowDays: 15, ratePerMinute: 60 } } },
      authorizePublicField: 'serviceId',
      testConnection: async () => 'works',
      listOrders: async () => ({ orders: [], nextCursor: null, more: false }),
      orderFinance: async () => null,
      listStock: async () => [],
      authorize: async () => ({
        granted: {
          secret: JSON.stringify({
            appKey: 'tt-app-key',
            appSecret: 'tt-app-secret',
            accessToken: 'tt-live-access',
            refreshToken: 'tt-live-refresh',
            shopCipher: 'TTP_cipher_auth',
            shopId,
            scopes: ['seller.order.read', TIKTOK_SHOP_CS_READ_SCOPE, TIKTOK_SHOP_CS_WRITE_SCOPE],
          }),
          accessExpiresAt: new Date(Date.now() + 7 * 86_400_000),
          refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
          sellerRef: shopId,
        },
      }),
    };

    const authOutcome = await runMarketplaceAuthorize(
      { runtime: worker, broker: vault, providers: { tiktok_shop: fakeProvider }, store: { put: async () => '', get: async () => new Uint8Array(), delete: async () => {} } },
      { orgId, connectionId: connected.id },
    );
    expect(authOutcome).toEqual({ state: 'authorized' });

    // `tiktok_shop` channel is hidden from Social publishing list (`includeMessaging` omitted) and visible in Inbox (`includeMessaging: true`).
    const socialChannels = await rt.query<Array<{ id: string; provider: string }>>('kernel.channel.list', {}, { actor: asUser(owner), orgId });
    expect(socialChannels.some((c) => c.provider === 'tiktok_shop')).toBe(false);
    const inboxChannels = await rt.query<Array<{ id: string; provider: string; externalAccountId: string }>>('kernel.channel.list', { includeMessaging: true }, { actor: asUser(owner), orgId });
    const chatChannel = inboxChannels.find((c) => c.provider === 'tiktok_shop');
    expect(chatChannel).toBeDefined();
    expect(chatChannel?.externalAccountId).toBe(shopId);

    // 3. First history sync polls buyer chat into Hộp thư automatically.
    const due = await dueConversationSync(workerDb, { history: ['tiktok_shop'], profile: [] });
    expect(due.some((d) => d.connectionId === chatChannel?.id && d.action === 'history')).toBe(true);

    const nowSec = Math.floor(Date.now() / 1000) - 30;
    const chatAdapter = new TikTokShopConversations({
      fetch: async (input) => {
        const pathname = new URL(input).pathname;
        if (pathname === '/customer_service/202309/conversations') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                conversations: [{ id: 'conv-auth-1', participants: [{ im_user_id: 'buyer_auth_1', role: 'BUYER', nickname: 'a***b' }], latest_message: { create_time: nowSec } }],
                next_page_token: '',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              messages: [
                {
                  id: 'msg-auth-1',
                  type: 'ORDER_CARD',
                  content: JSON.stringify({ order_id: orderNo, text: 'Don nay khi nao giao?' }),
                  create_time: nowSec,
                  sender: { im_user_id: 'buyer_auth_1', role: 'BUYER', nickname: 'a***b' },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const syncOutcome = await runConversationSync(
      { runtime: worker, broker: vault, adapter: (p) => (p === 'tiktok_shop' ? chatAdapter : undefined) },
      { orgId, connectionId: chatChannel!.id, action: 'history' },
    );
    expect(syncOutcome).toBe('complete');

    const listed = await rt.query<{ conversations: ConversationSummary[] }>('kernel.conversation.list', {}, { actor: asUser(owner), orgId });
    expect(listed.conversations).toHaveLength(1);
    expect(listed.conversations[0]?.marketplaceOrderNo).toBe(orderNo);

    // 4. Disconnecting + unlinking the marketplace connection automatically disconnects & erases the paired `tiktok_shop` buyer chat.
    const [{ channel_connection_id: mktChannelId }] = (await rows<{ channel_connection_id: string }>(
      'SELECT channel_connection_id FROM ludy_finance.marketplace_connection WHERE org_id = $1 AND id = $2',
      [orgId, connected.id],
    )) as [{ channel_connection_id: string }];
    await rt.execute('kernel.channel.disconnect', { connectionId: mktChannelId }, { actor: asMfa(owner), orgId });
    await rt.execute('finance.marketplace_connection.unlink', { id: connected.id }, { actor: asMfa(owner), orgId });

    const remainingConvs = await rows('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1', [orgId]);
    expect(remainingConvs).toHaveLength(0);
  });

  it('ingests buyer chat with masked ID and order link, lets Dy read order and propose an approved reply, supports AI-off reply, enforces write scope, and keeps text out of audit/wakes', async () => {
    const o = await setupOrg('Alpha');
    const orderNo = '577123456789012345';
    const orderId = randomUUID();
    await rows(
      `INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no, ordered_at)
       VALUES ($1, $2, 'tiktok_shop', $3, '2026-12-11')`,
      [o.orgId, orderId, orderNo],
    );
    await rows(
      `INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, sku, item_name, quantity, unit_price, amount, stage, shipped_at)
       VALUES ($1, $2, 'SKU-TT-1', 'SKU-TT-1', 'Ao khoac gio', 1, 320000.0000, 320000.0000, 'shipped', '2026-12-12')`,
      [o.orgId, orderId],
    );

    const inboundPayload = Buffer.from(
      JSON.stringify({
        shop_id: o.shopId,
        timestamp: Math.floor(Date.now() / 1000) - 60,
        data: {
          conversation_id: 'tt-conv-1',
          message_id: 'tt-msg-in-1',
          type: 'TEXT',
          content: JSON.stringify({ content: CANARY_BUYER_TEXT }),
          order_id: orderNo,
          create_time: Math.floor(Date.now() / 1000) - 60,
          sender: { im_user_id: 'buyer_masked_alpha', role: 'BUYER', nickname: 'b***a' },
        },
      }),
      'utf8',
    );
    await enqueueNotice('tiktok_shop', inboundPayload);
    const intakeResult = await runConversationIntake({ workerDb, runtime: worker, log: () => {} });
    expect(intakeResult.stored).toBe(1);

    // UI list query shows the thread with linked read-only orderNo and masked buyer identity.
    const listedUi = await rt.query<{ conversations: ConversationSummary[] }>('kernel.conversation.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(listedUi.conversations).toHaveLength(1);
    const conv = listedUi.conversations[0] as ConversationSummary;
    expect(conv.kind).toBe('direct');
    expect(conv.channel.provider).toBe('tiktok_shop');
    expect(conv.marketplaceOrderNo).toBe(orderNo);
    expect(conv.contact.displayName).toBe('b***a');

    // MCP conversation reads expose marketplaceOrderNo and zero unmasked PII.
    const listedMcp = await rt.query<{ conversations: Array<{ id: string; marketplaceOrderNo: string | null }> }>(
      'kernel.mcp.conversations',
      {},
      { actor: o.dyActor, orgId: o.orgId },
    );
    expect(listedMcp.conversations[0]?.marketplaceOrderNo).toBe(orderNo);

    const detailMcp = await rt.query<{ conversation: { marketplaceOrderNo: string | null } }>(
      'kernel.mcp.conversation',
      { conversationId: conv.id },
      { actor: o.dyActor, orgId: o.orgId },
    );
    expect(detailMcp.conversation.marketplaceOrderNo).toBe(orderNo);

    // Dy reads linked order status and item lines via finance.mcp.marketplace_order.
    const orderMcp = await rt.query<{ orderNo: string; status: string; lines: Array<{ sku: string | null; quantity: string; amount: string | null }>; tainted: boolean }>(
      'finance.mcp.marketplace_order',
      { platform: 'tiktok_shop', orderNo },
      { actor: o.dyActor, orgId: o.orgId },
    );
    expect(orderMcp).toMatchObject({ orderNo, status: 'shipped', tainted: true });
    expect(orderMcp.lines[0]).toMatchObject({ sku: 'SKU-TT-1', quantity: '1.000000', amount: '320000.0000' });

    // Wake query picks up the new direct TikTok Shop thread with zero message text.
    const wake = await rt.query<{ newInbound: Array<{ id: string; kind: string; since: string }> }>(
      'kernel.wake.conversations',
      { unansweredHours: 4, replyWindowHours: 3 },
      { actor: o.dyActor, orgId: o.orgId },
    );
    expect(wake.newInbound.some((row) => row.id === conv.id && row.kind === 'direct')).toBe(true);
    expect(JSON.stringify(wake)).not.toContain(CANARY_BUYER_TEXT);

    // Dy proposes a reply through the R2 external proposal twin; zero outbound call happens before approval.
    const sentCalls: Array<{ url: string; body: string }> = [];
    const mockAdapter = new TikTokShopConversations({
      fetch: async (url, init) => {
        sentCalls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
        return new Response(JSON.stringify({ code: 0, message: 'Success', data: { message_id: `tt-out-${sentCalls.length}` } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const sendDeps = { runtime: worker, broker: vault, adapter: (p: string) => (p === 'tiktok_shop' ? mockAdapter : undefined) };

    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: conv.id, body: CANARY_REPLY_TEXT, lastSeenSeq: conv.lastSeq } },
      { actor: o.dyActor, orgId: o.orgId },
    );
    expect(proposed.proposalId).toBeTruthy();
    expect(sentCalls).toHaveLength(0);

    // Human approves the proposal -> creates outbound message -> worker delivers once via TikTokShopConversations.
    const approved = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    const deliverApproved = await runConversationJob(sendDeps, { orgId: o.orgId, messageId: approved.messageId, connectionId: o.connectionId, action: 'reply' });
    expect(deliverApproved).toBe('accepted');
    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]?.body).toContain(CANARY_REPLY_TEXT);

    // AI-off direct human reply works directly and rejects replies exceeding CONVERSATION_TIKTOK_SHOP_REPLY_MAX.
    await expect(
      rt.execute('kernel.conversation.reply', { conversationId: conv.id, body: 'x'.repeat(CONVERSATION_TIKTOK_SHOP_REPLY_MAX + 1), lastSeenSeq: 2 }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toBeInstanceOf(DomainError);

    const directReply = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: conv.id, body: 'Shop da gui ma van don a.', lastSeenSeq: 2 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const deliverHuman = await runConversationJob(sendDeps, { orgId: o.orgId, messageId: directReply.messageId, connectionId: o.connectionId, action: 'reply' });
    expect(deliverHuman).toBe('accepted');
    expect(sentCalls).toHaveLength(2);

    // A read-only TikTok Shop connection (seller.cs.read without seller.cs.write) marks reply disallowed and refuses queueing a reply.
    const ro = await setupOrg('ReadOnly', [TIKTOK_SHOP_CS_READ_SCOPE]);
    await enqueueNotice(
      'tiktok_shop',
      Buffer.from(
        JSON.stringify({
          shop_id: ro.shopId,
          timestamp: Math.floor(Date.now() / 1000) - 30,
          data: {
            conversation_id: 'tt-conv-ro',
            message_id: 'tt-msg-ro-1',
            type: 'TEXT',
            content: JSON.stringify({ content: 'Chi doc' }),
            create_time: Math.floor(Date.now() / 1000) - 30,
            sender: { im_user_id: 'buyer_ro', role: 'BUYER', nickname: 'r***o' },
          },
        }),
        'utf8',
      ),
    );
    await runConversationIntake({ workerDb, runtime: worker, log: () => {} });
    const roList = await rt.query<{ conversations: ConversationSummary[] }>('kernel.conversation.list', {}, { actor: asUser(ro.owner), orgId: ro.orgId });
    const roConvId = roList.conversations[0]!.id;
    const roDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: roConvId }, { actor: asUser(ro.owner), orgId: ro.orgId });
    expect(roDetail.reply).toEqual({ allowed: false, reason: 'not_supported' });
    await expect(
      rt.execute('kernel.conversation.reply', { conversationId: roConvId, body: 'Khong gui duoc', lastSeenSeq: 1 }, { actor: asUser(ro.owner), orgId: ro.orgId }),
    ).rejects.toMatchObject({ code: 'TIKTOK_SHOP_WRITE_SCOPE_MISSING', status: 409 });

    // Zero customer message text or reply body appears in any audit_event row.
    const audits = await rows<{ detail: unknown }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [o.orgId]);
    const auditJson = JSON.stringify(audits);
    expect(auditJson).not.toContain(CANARY_BUYER_TEXT);
    expect(auditJson).not.toContain(CANARY_REPLY_TEXT);
  });

  it('enforces the 90-day retention cap for expired tiktok_shop threads AND 91-day-old messages in active threads, while keeping fresh tiktok_shop and other-channel threads', async () => {
    const o = await setupOrg('Retention');
    // Set org retention to null ("keep until I delete") to prove the 90-day TikTok Shop cap overrides it.
    await rt.execute('kernel.conversation.retention_set', { retentionMonths: null }, { actor: asUser(o.owner), orgId: o.orgId });

    // Also connect a Facebook Page so we verify non-TikTok-Shop threads are untouched by the 90-day rule.
    const fbConnId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'Trang FB', $4)`,
      [o.orgId, fbConnId, `fb-${randomUUID().slice(0, 8)}`, o.owner],
    );

    const seedThread = async (connId: string, provider: string, extId: string, ageDays: number, status: 'new' | 'resolved') => {
      const id = randomUUID();
      const identityId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
         VALUES ($1, $2, $3, $4, 'u***1')`,
        [o.orgId, identityId, provider === 'tiktok_shop' ? 'tiktok_shop' : 'facebook', `uid-${extId}`],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, status, resolved_at, last_seq, opened_at, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, $6, CASE WHEN $6 = 'resolved' THEN now() - ($7::int * interval '1 day') ELSE NULL END, 1, now() - ($7::int * interval '1 day'), now() - ($7::int * interval '1 day'), now() - ($7::int * interval '1 day'))`,
        [o.orgId, id, connId, extId, identityId, status, ageDays],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
         VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now() - ($5::int * interval '1 day'), 'contact', 'test', true, $6)`,
        [o.orgId, randomUUID(), id, connId, ageDays, identityId],
      );
      return { id, identityId };
    };

    const expiredTt = await seedThread(o.connectionId, 'tiktok_shop', 'tt-old-91', 91, 'new');
    const freshTt = await seedThread(o.connectionId, 'tiktok_shop', 'tt-fresh-89', 89, 'resolved');
    const oldFb = await seedThread(fbConnId, 'facebook_page', 'fb-old-95', 95, 'resolved');

    // Active TikTok Shop thread containing BOTH a 91-day-old message AND a fresh message from today.
    const activeMixed = await seedThread(o.connectionId, 'tiktok_shop', 'tt-active-mixed', 1, 'new');
    const oldMsgInActiveId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
       VALUES ($1, $2, $3, $4, 'direct', 2, 'in', now() - interval '91 days', 'contact', 'old message in active thread', true, $5)`,
      [o.orgId, oldMsgInActiveId, activeMixed.id, o.connectionId, activeMixed.identityId],
    );

    // `ludy_kernel.conversation_purge_due(integer)` (ludy_worker only) must surface this org.
    const { rows: due } = await worker.orgless((d) =>
      sql<{ org_id: string }>`SELECT org_id FROM ludy_kernel.conversation_purge_due(50::int)`.execute(d),
    );
    expect(due.some((row) => row.org_id === o.orgId)).toBe(true);

    // `kernel.conversation.purge_expired` deletes the 91-day-old tiktok_shop thread AND the 91-day-old message inside activeMixed,
    // while keeping freshTt, oldFb, and activeMixed's fresh message intact.
    const purged = await worker.execute<{ threads: number; messages: number; identities: number; more: boolean }>(
      'kernel.conversation.purge_expired',
      { limit: 100 },
      { actor: { type: 'system', component: 'worker' }, orgId: o.orgId },
    );
    expect(purged.threads).toBe(1);
    expect(purged.messages).toBe(2);
    expect(purged.identities).toBe(1);
    expect(purged.more).toBe(false);

    const remaining = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 ORDER BY id', [o.orgId]);
    expect(remaining.map((r) => r.id)).toEqual([freshTt.id, oldFb.id, activeMixed.id].sort());
    expect(remaining.some((r) => r.id === expiredTt.id)).toBe(false);

    const activeMsgs = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [o.orgId, activeMixed.id]);
    expect(activeMsgs).toHaveLength(1);
    expect(activeMsgs[0]?.id).not.toBe(oldMsgInActiveId);
  });

  it('automatically deletes all tiktok_shop threads, messages, orphan identities, and pending proposals on channel disconnect', async () => {
    const o = await setupOrg('Disconnect');
    const otherConnId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'Trang khac', $4)`,
      [o.orgId, otherConnId, `fb-keep-${randomUUID().slice(0, 8)}`, o.owner],
    );

    const inboundPayload = Buffer.from(
      JSON.stringify({
        shop_id: o.shopId,
        timestamp: Math.floor(Date.now() / 1000) - 30,
        data: {
          conversation_id: 'tt-conv-disc',
          message_id: 'tt-msg-disc-1',
          type: 'TEXT',
          content: JSON.stringify({ content: CANARY_BUYER_TEXT }),
          order_id: '577555666777888999',
          create_time: Math.floor(Date.now() / 1000) - 30,
          sender: { im_user_id: 'buyer_masked_disc', role: 'BUYER', nickname: 'b***d' },
        },
      }),
      'utf8',
    );
    await enqueueNotice('tiktok_shop', inboundPayload);
    await runConversationIntake({ workerDb, runtime: worker, log: () => {} });

    // Seed an unrelated Facebook thread on the same org to prove disconnect only deletes the TikTok Shop channel's data.
    const fbConvId = randomUUID();
    const fbIdentityId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id) VALUES ($1, $2, 'facebook', 'fb-user-keep')`, [o.orgId, fbIdentityId]);
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_seq)
       VALUES ($1, $2, $3, 'direct', 'fb-t-keep', $4, 0)`,
      [o.orgId, fbConvId, otherConnId, fbIdentityId],
    );

    const [{ id: ttConvId }] = (await rows<{ id: string }>(
      'SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2',
      [o.orgId, o.connectionId],
    )) as [{ id: string }];

    // Pending reply proposal exists before disconnect.
    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: ttConvId, body: CANARY_REPLY_TEXT, lastSeenSeq: 1 } },
      { actor: o.dyActor, orgId: o.orgId },
    );

    // Disconnecting the TikTok Shop channel automatically deletes threads, messages, orphan identities, and clears the pending proposal.
    await rt.execute('kernel.channel.disconnect', { connectionId: o.connectionId }, { actor: asMfa(o.owner), orgId: o.orgId });

    const ttConvs = await rows('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2', [o.orgId, o.connectionId]);
    const ttMsgs = await rows('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2', [o.orgId, o.connectionId]);
    const ttIdentities = await rows("SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND provider = 'tiktok_shop'", [o.orgId]);
    const keptFb = await rows('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, fbConvId]);
    const proposalRows = await rows<{ status: string; payload: unknown }>('SELECT status, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, proposed.proposalId]);

    expect(ttConvs).toHaveLength(0);
    expect(ttMsgs).toHaveLength(0);
    expect(ttIdentities).toHaveLength(0);
    expect(keptFb).toHaveLength(1);
    expect(proposalRows[0]?.status).toBe('rejected');
    expect(proposalRows[0]?.payload).toEqual({ erased: true });
    expect(JSON.stringify(proposalRows[0]?.payload)).not.toContain(CANARY_REPLY_TEXT);
  });
});
