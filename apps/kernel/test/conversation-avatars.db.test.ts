// SPDX-License-Identifier: AGPL-3.0-only
// Customer avatar caching, SSRF-safe sync, PDPL erasure, RLS isolation, and MCP isolation on PostgreSQL (#11991).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConversationAdapter, InboundConversationEvent } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationAvatarsResult, ConversationDetail, ConversationListed } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { isAllowedAvatarHost } from '../src/channel-avatar-fetch.ts';
import { dueConversationSync, runConversationSync, type ConversationSyncJob } from '../src/conversations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const JPEG_DATA_URL = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;

suite('conversation customer avatars on PostgreSQL (#11991)', () => {
  const dbName = `ludy_test_conv_avatars_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  let db: Db;
  let vault: CredentialVault;
  let cdnServer: Server;
  let cdnPort = 0;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const SYSTEM = { type: 'system' as const, component: 'conversations' };

  async function mcpReadActor(orgId: string, userId: string) {
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Avatar Test MCP', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, userId, `client-${grantId}`, `oauth-${grantId}`],
    );
    return {
      type: 'user' as const,
      userId,
      aal: 'aal1' as const,
      mcp: { grantId, clientId: 'client', clientName: 'Avatar Test MCP', scopes: ['ludy.read'], kind: 'company' as const },
    };
  }

  const cdnEgress = () => ({
    httpsOnly: false,
    anyPort: true,
    hostAllowed: isAllowedAvatarHost,
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    allowed: (addr: string) => addr === '127.0.0.1',
  });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  type OrgCtx = { orgId: string; owner: string; connectionId: string; accountId: string; provider: string };

  async function makeOrg(provider: 'zalo_oa' | 'telegram' | 'facebook_page' = 'zalo_oa'): Promise<OrgCtx> {
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `av-${randomUUID().slice(0, 8)}@ludy.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const accountId = `${provider}-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify({ accessToken: 'tok-1', refreshToken: 'ref-1', botToken: '123456:AAH_test' }), {
      orgId,
      provider,
      externalAccountId: accountId,
    });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider,
        externalAccountId: accountId,
        displayName: `Channel ${provider}`,
        scopes: [],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );
    return { orgId, owner, connectionId, accountId, provider };
  }

  const makeEvent = (customer: string, id: string, text: string, name?: string): InboundConversationEvent => ({
    kind: 'direct',
    threadId: customer,
    messageId: id,
    direction: 'in',
    contact: name ? { id: customer, name } : { id: customer },
    text,
    at: new Date().toISOString(),
  });

  const ingest = (o: OrgCtx, events: InboundConversationEvent[]) =>
    worker.execute('kernel.conversation.ingest', { connectionId: o.connectionId, events }, { actor: SYSTEM, orgId: o.orgId });

  const threadOf = async (o: OrgCtx, customer: string) =>
    (await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, customer]))[0]?.id as string;

  const identityOf = async (o: OrgCtx, customer: string) =>
    (await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND external_user_id = $2', [o.orgId, customer]))[0]?.id as string;

  let transientHits = 0;

  beforeAll(async () => {
    cdnServer = createServer((req, res) => {
      if (req.url === '/zalo.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_BYTES);
      } else if (req.url === '/co.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(JPEG_BYTES);
      } else if (req.url === '/flaky.png') {
        transientHits += 1;
        if (transientHits === 1) {
          res.writeHead(503);
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(PNG_BYTES);
        }
      } else if (req.url === '/spoofed.svg') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => cdnServer.listen(0, '127.0.0.1', resolve));
    cdnPort = (cdnServer.address() as AddressInfo).port;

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
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    cdnServer?.closeAllConnections();
    if (cdnServer) await new Promise<void>((resolve) => cdnServer.close(() => resolve()));
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces SQL CHECK raster-only bounds and contract rejection for SVG/oversize payloads', async () => {
    const o = await makeOrg('zalo_oa');
    await ingest(o, [makeEvent('u-check', 'm-1', 'Xin chào', 'Khách Kiểm Tra')]);
    const id = await identityOf(o, 'u-check');

    // SQL CHECK rejects SVG, HTML, external URLs, and >131,072 bytes.
    await expect(
      rows("UPDATE ludy_kernel.conversation_identity SET avatar_data_url = 'data:image/svg+xml;base64,PHN2Zz4=' WHERE org_id = $1 AND id = $2", [o.orgId, id]),
    ).rejects.toThrow(/conversation_identity_avatar_data_url_check/);
    await expect(
      rows("UPDATE ludy_kernel.conversation_identity SET avatar_data_url = 'https://s120-ava-talk.zadn.vn/a.png' WHERE org_id = $1 AND id = $2", [o.orgId, id]),
    ).rejects.toThrow(/conversation_identity_avatar_data_url_check/);
    await expect(
      rows('UPDATE ludy_kernel.conversation_identity SET avatar_data_url = $3 WHERE org_id = $1 AND id = $2', [
        o.orgId,
        id,
        `data:image/png;base64,${'A'.repeat(132_000)}`,
      ]),
    ).rejects.toThrow(/conversation_identity_avatar_data_url_check/);

    // Command contract also rejects SVG data URLs.
    await expect(
      worker.execute(
        'kernel.conversation.profile_apply',
        { identityId: id, displayName: null, avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=', retry: false },
        { actor: SYSTEM, orgId: o.orgId },
      ),
    ).rejects.toThrow();
  });

  it('syncs Zalo CDN avatar and Telegram raw bytes in worker, surfaces avatarDataUrl in list/get without leaking to audit_event or MCP, and never re-polls after sync', async () => {
    // 1. Zalo OA: customer already has display_name from webhook, still gets avatar synced via SSRF-guarded fetch.
    const zaloOrg = await makeOrg('zalo_oa');
    await ingest(zaloOrg, [makeEvent('z-1', 'zm-1', 'Tư vấn giúp em', 'Nguyễn Văn Zalo')]);
    const zaloDue = (await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === zaloOrg.orgId);
    expect(zaloDue).toHaveLength(1);

    const zaloAdapter: ConversationAdapter = {
      provider: 'zalo_oa',
      reply: async () => ({ kind: 'unknown' }),
      profile: async () => ({
        kind: 'ok',
        displayName: 'Tên Mới Bị Bỏ Qua',
        avatarUrl: `http://s120-ava-talk.zadn.vn:${cdnPort}/zalo.png`,
      }),
    };
    const zaloOutcome = await runConversationSync(
      {
        runtime: worker,
        broker: vault,
        adapter: (p) => (p === 'zalo_oa' ? zaloAdapter : undefined),
        avatarEgress: cdnEgress(),
      },
      zaloDue[0] as ConversationSyncJob,
    );
    expect(zaloOutcome).toBe('named');

    // Verify list omits heavy base64 (returns lightweight avatarVersion token) while batch avatars query + get return avatarDataUrl once.
    const listRes = await rt.query<ConversationListed>('kernel.conversation.list', {}, { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId });
    expect(listRes.conversations[0]?.contact.displayName).toBe('Nguyễn Văn Zalo');
    expect(listRes.conversations[0]?.contact.avatarDataUrl).toBeNull();
    expect(listRes.conversations[0]?.contact.avatarVersion).toBeTruthy();

    const threadId = await threadOf(zaloOrg, 'z-1');
    const zaloIdentityId = await identityOf(zaloOrg, 'z-1');
    const batchAvatars = await rt.query<ConversationAvatarsResult>(
      'kernel.conversation.avatars',
      { identityIds: [zaloIdentityId] },
      { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId },
    );
    expect(batchAvatars).toEqual({ avatars: { [zaloIdentityId]: PNG_DATA_URL } });

    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: threadId }, { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId });
    expect(detail.conversation.contact.avatarDataUrl).toBe(PNG_DATA_URL);
    expect(detail.conversation.contact.avatarVersion).toBeTruthy();
    expect(detail.authorAvatars).toBeUndefined();
    expect(detail.messages[0]?.authorIdentityId).toBe(zaloIdentityId);

    // Incremental afterSeq poll omits heavy avatarDataUrl while preserving lightweight avatarVersion.
    const detailDelta = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: threadId, afterSeq: detail.conversation.lastSeq },
      { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId },
    );
    expect(detailDelta.conversation.contact.avatarDataUrl).toBeNull();
    expect(detailDelta.conversation.contact.avatarVersion).toBe(detail.conversation.contact.avatarVersion);

    // Not due again after sync; audit_event never stores the base64 data URL.
    const zaloDueAfter = (await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === zaloOrg.orgId);
    expect(zaloDueAfter).toHaveLength(0);
    const audit = JSON.stringify(await rows("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.profile_apply'", [zaloOrg.orgId]));
    expect(audit).not.toContain('data:image/');
    expect(audit).not.toContain(PNG_BYTES.toString('base64'));

    // 2. Telegram: raw JPEG bytes returned directly by adapter are sniffed & cached.
    const tgOrg = await makeOrg('telegram');
    await ingest(tgOrg, [makeEvent('555111222', 'tm-1', 'Xin báo giá', 'Lê Telegram')]);
    const tgDue = (await dueConversationSync(workerDb, { history: [], profile: ['telegram'] })).filter((j) => j.orgId === tgOrg.orgId);
    expect(tgDue).toHaveLength(1);
    const tgOutcome = await runConversationSync(
      {
        runtime: worker,
        broker: vault,
        adapter: (p) =>
          p === 'telegram'
            ? {
                provider: 'telegram',
                reply: async () => ({ kind: 'unknown' }),
                profile: async () => ({ kind: 'ok', displayName: null, avatarBytes: new Uint8Array(JPEG_BYTES) }),
              }
            : undefined,
      },
      tgDue[0] as ConversationSyncJob,
    );
    expect(tgOutcome).toBe('avatar');
    const tgDetail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: await threadOf(tgOrg, '555111222') },
      { actor: asUser(tgOrg.owner), orgId: tgOrg.orgId },
    );
    expect(tgDetail.conversation.contact.avatarDataUrl).toBe(JPEG_DATA_URL);

    // 3. Spoofed SVG from CDN is dropped silently (NULL stored) and avatar_synced_at is stamped so it is not re-polled.
    const fbOrg = await makeOrg('facebook_page');
    await ingest(fbOrg, [makeEvent('900100200', 'fm-1', 'Hello', 'Khách FB')]);
    const fbDue = (await dueConversationSync(workerDb, { history: [], profile: ['facebook_page'] })).filter((j) => j.orgId === fbOrg.orgId);
    expect(fbDue).toHaveLength(1);
    const fbOutcome = await runConversationSync(
      {
        runtime: worker,
        broker: vault,
        adapter: (p) =>
          p === 'facebook_page'
            ? {
                provider: 'facebook_page',
                reply: async () => ({ kind: 'unknown' }),
                profile: async () => ({ kind: 'ok', displayName: null, avatarUrl: `http://scontent.xx.fbcdn.net:${cdnPort}/spoofed.svg` }),
              }
            : undefined,
        avatarEgress: cdnEgress(),
      },
      fbDue[0] as ConversationSyncJob,
    );
    expect(fbOutcome).toBe('no_name');
    const fbDetail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: await threadOf(fbOrg, '900100200') },
      { actor: asUser(fbOrg.owner), orgId: fbOrg.orgId },
    );
    expect(fbDetail.conversation.contact.avatarDataUrl).toBeNull();
    expect((await dueConversationSync(workerDb, { history: [], profile: ['facebook_page'] })).filter((j) => j.orgId === fbOrg.orgId)).toHaveLength(0);

    // 4. Cross-org RLS & direct-read permission isolation: Telegram org cannot read Zalo org's thread or batch avatars;
    // an org member without kernel.conversation.direct.read cannot fetch a direct-thread customer's avatar.
    await expect(
      rt.query('kernel.conversation.get', { conversationId: threadId }, { actor: asUser(tgOrg.owner), orgId: tgOrg.orgId }),
    ).rejects.toThrow();
    const crossOrgAvatars = await rt.query<ConversationAvatarsResult>(
      'kernel.conversation.avatars',
      { identityIds: [zaloIdentityId] },
      { actor: asUser(tgOrg.owner), orgId: tgOrg.orgId },
    );
    expect(crossOrgAvatars).toEqual({ avatars: {} });

    const restrictedMember = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `mem-${randomUUID().slice(0, 8)}@ludy.test`, name: 'Member' })) as string;
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [zaloOrg.orgId, restrictedMember],
    );
    const memberAvatars = await rt.query<ConversationAvatarsResult>(
      'kernel.conversation.avatars',
      { identityIds: [zaloIdentityId] },
      { actor: asUser(restrictedMember), orgId: zaloOrg.orgId },
    );
    expect(memberAvatars).toEqual({ avatars: {} });

    // 5. MCP conversation read surface never exposes avatarDataUrl and cannot invoke kernel.conversation.avatars.
    const mcpActor = await mcpReadActor(zaloOrg.orgId, zaloOrg.owner);
    const mcpList = await rt.query<{ conversations: Array<{ contact: Record<string, unknown> }> }>(
      'kernel.mcp.conversations',
      {},
      { actor: mcpActor, orgId: zaloOrg.orgId },
    );
    expect(mcpList.conversations.length).toBeGreaterThan(0);
    expect(mcpList.conversations[0]?.contact).not.toHaveProperty('avatarDataUrl');
    await expect(
      rt.query('kernel.conversation.avatars', { identityIds: [zaloIdentityId] }, { actor: mcpActor, orgId: zaloOrg.orgId }),
    ).rejects.toThrow();
  });

  it('syncs co-commenter avatars into deduplicated authorAvatars, retries transient CDN 503 while keeping displayName, and recovers after token expiry reconnect', async () => {
    // 1. Co-commenter on a Facebook comment thread gets synced via dueConversationSync and returned once in detail.authorAvatars.
    const fbOrg = await makeOrg('facebook_page');
    const now = new Date().toISOString();
    await ingest(fbOrg, [
      { kind: 'comment_thread', threadId: 'c-root', postId: 'p-1', messageId: 'cm-1', direction: 'in', contact: { id: '10001', name: 'Chị Chủ Thread' }, text: 'Hỏi giá ạ', at: now },
      { kind: 'comment_thread', threadId: 'c-root', postId: 'p-1', messageId: 'cm-2', direction: 'in', contact: { id: '10002', name: 'Anh Bình Luận' }, text: 'Em cũng quan tâm', at: now },
    ]);
    const idPrimary = await identityOf(fbOrg, '10001');
    const idCo = await identityOf(fbOrg, '10002');
    const dueBoth = (await dueConversationSync(workerDb, { history: [], profile: ['facebook_page'] })).filter(
      (j): j is Extract<ConversationSyncJob, { action: 'profile' }> => j.orgId === fbOrg.orgId && j.action === 'profile',
    );
    expect(dueBoth.map((j) => j.identityId).sort()).toEqual([idPrimary, idCo].sort());

    const fbAdapter: ConversationAdapter = {
      provider: 'facebook_page',
      reply: async () => ({ kind: 'unknown' }),
      profile: async (inp) => ({
        kind: 'ok',
        displayName: null,
        avatarUrl: inp.contactId === '10001' ? `http://scontent.xx.fbcdn.net:${cdnPort}/zalo.png` : `http://scontent.xx.fbcdn.net:${cdnPort}/co.jpg`,
      }),
    };
    for (const job of dueBoth) {
      await runConversationSync(
        { runtime: worker, broker: vault, adapter: (p) => (p === 'facebook_page' ? fbAdapter : undefined), avatarEgress: cdnEgress() },
        job,
      );
    }
    const commentThreadId = await threadOf(fbOrg, 'c-root');
    const commentDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: commentThreadId }, { actor: asUser(fbOrg.owner), orgId: fbOrg.orgId });
    expect(commentDetail.conversation.contact.avatarDataUrl).toBe(PNG_DATA_URL);
    expect(commentDetail.authorAvatars).toEqual({ [idCo]: JPEG_DATA_URL });
    expect(commentDetail.messages.map((m) => m.authorIdentityId)).toEqual([idPrimary, idCo]);

    // 2. Erasing a manually linked conversation party (c.party_id) suppresses avatarVersion on list, avatarDataUrl on get, and batch avatars query.
    const partyId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, erased_at) VALUES ($1, $2, 'person', 'Erased Person', clock_timestamp())`,
      [fbOrg.orgId, partyId],
    );
    await rows(`UPDATE ludy_kernel.conversation SET party_id = $1 WHERE org_id = $2 AND id = $3`, [partyId, fbOrg.orgId, commentThreadId]);
    const listErasedParty = await rt.query<ConversationListed>('kernel.conversation.list', {}, { actor: asUser(fbOrg.owner), orgId: fbOrg.orgId });
    expect(listErasedParty.conversations.find((c) => c.id === commentThreadId)?.contact.avatarDataUrl).toBeNull();
    expect(listErasedParty.conversations.find((c) => c.id === commentThreadId)?.contact.avatarVersion).toBeNull();
    const detailErasedParty = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: commentThreadId }, { actor: asUser(fbOrg.owner), orgId: fbOrg.orgId });
    expect(detailErasedParty.conversation.contact.avatarDataUrl).toBeNull();
    const batchErasedParty = await rt.query<ConversationAvatarsResult>(
      'kernel.conversation.avatars',
      { identityIds: [idPrimary] },
      { actor: asUser(fbOrg.owner), orgId: fbOrg.orgId },
    );
    expect(batchErasedParty).toEqual({ avatars: {} });

    // 3. Transient CDN 503 preserves displayName and leaves avatar_synced_at NULL even for existing customers
    // whose profile_checked_at was >24h ago (retry window anchors to avatar_first_attempt_at).
    const flakyOrg = await makeOrg('zalo_oa');
    await ingest(flakyOrg, [makeEvent('z-flaky', 'fm-flaky', 'Báo giá nhé')]);
    const flakyId = await identityOf(flakyOrg, 'z-flaky');
    await rows(`UPDATE ludy_kernel.conversation_identity SET profile_checked_at = now() - interval '7 days' WHERE org_id = $1 AND id = $2`, [flakyOrg.orgId, flakyId]);
    const flakyDue1 = (await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === flakyOrg.orgId);
    expect(flakyDue1).toHaveLength(1);
    const flakyAdapter: ConversationAdapter = {
      provider: 'zalo_oa',
      reply: async () => ({ kind: 'unknown' }),
      profile: async () => ({ kind: 'ok', displayName: 'Khách Mạng Chập Chờn', avatarUrl: `http://s120-ava-talk.zadn.vn:${cdnPort}/flaky.png` }),
    };
    const outcome1 = await runConversationSync(
      { runtime: worker, broker: vault, adapter: (p) => (p === 'zalo_oa' ? flakyAdapter : undefined), avatarEgress: cdnEgress() },
      flakyDue1[0] as ConversationSyncJob,
    );
    expect(outcome1).toBe('named');
    const midState = await rows<{ display_name: string | null; avatar_data_url: string | null; avatar_synced_at: Date | null; avatar_first_attempt_at: Date | null }>(
      'SELECT display_name, avatar_data_url, avatar_synced_at, avatar_first_attempt_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [flakyOrg.orgId, flakyId],
    );
    expect(midState[0]?.display_name).toBe('Khách Mạng Chập Chờn');
    expect(midState[0]?.avatar_data_url).toBeNull();
    expect(midState[0]?.avatar_synced_at).toBeNull();
    expect(midState[0]?.avatar_first_attempt_at).not.toBeNull();

    await rows('UPDATE ludy_kernel.conversation_identity SET profile_requested_at = NULL WHERE org_id = $1 AND id = $2', [flakyOrg.orgId, flakyId]);
    const flakyDue2 = (await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === flakyOrg.orgId);
    expect(flakyDue2).toHaveLength(1);
    await runConversationSync(
      { runtime: worker, broker: vault, adapter: (p) => (p === 'zalo_oa' ? flakyAdapter : undefined), avatarEgress: cdnEgress() },
      flakyDue2[0] as ConversationSyncJob,
    );
    const finalState = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [flakyOrg.orgId, flakyId],
    );
    expect(finalState[0]?.avatar_data_url).toBe(PNG_DATA_URL);
    expect(finalState[0]?.avatar_synced_at).not.toBeNull();

    // 4. Expired token marks connection expired without permanently stamping avatar_synced_at; reconnecting resumes sync.
    const expOrg = await makeOrg('facebook_page');
    await ingest(expOrg, [makeEvent('900900900', 'exp-m1', 'Xin chào', 'Khách Hết Hạn')]);
    const expId = await identityOf(expOrg, '900900900');
    const expDue1 = (await dueConversationSync(workerDb, { history: [], profile: ['facebook_page'] })).filter((j) => j.orgId === expOrg.orgId);
    expect(expDue1).toHaveLength(1);
    const expOutcome = await runConversationSync(
      {
        runtime: worker,
        broker: vault,
        adapter: (p) =>
          p === 'facebook_page'
            ? { provider: 'facebook_page', reply: async () => ({ kind: 'unknown' }), profile: async () => ({ kind: 'failed', retry: false, code: 'META_TOKEN_EXPIRED' }) }
            : undefined,
      },
      expDue1[0] as ConversationSyncJob,
    );
    expect(expOutcome).toBe('refused');
    const expConn = await rows<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [expOrg.orgId, expOrg.connectionId]);
    expect(expConn[0]?.status).toBe('expired');
    const expIdent = await rows<{ profile_checked_at: Date | null; avatar_synced_at: Date | null }>(
      'SELECT profile_checked_at, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [expOrg.orgId, expId],
    );
    expect(expIdent[0]?.profile_checked_at).toBeNull();
    expect(expIdent[0]?.avatar_synced_at).toBeNull();

    // Reconnect channel and verify avatar syncs on next pass.
    const resealed = vault.seal(JSON.stringify({ accessToken: 'tok-fresh' }), {
      orgId: expOrg.orgId,
      provider: 'facebook_page',
      externalAccountId: expOrg.accountId,
    });
    await rt.execute(
      'kernel.channel.connect',
      {
        provider: 'facebook_page',
        externalAccountId: expOrg.accountId,
        displayName: 'Channel facebook_page',
        scopes: [],
        expiresAt: null,
        credential: { keyId: resealed.keyId, envelope: resealed.envelope.toString('base64') },
      },
      { actor: asUser(expOrg.owner), orgId: expOrg.orgId },
    );
    await rows('UPDATE ludy_kernel.conversation_identity SET profile_requested_at = NULL WHERE org_id = $1 AND id = $2', [expOrg.orgId, expId]);
    const expDue2 = (await dueConversationSync(workerDb, { history: [], profile: ['facebook_page'] })).filter((j) => j.orgId === expOrg.orgId);
    expect(expDue2).toHaveLength(1);
    const recoveredOutcome = await runConversationSync(
      {
        runtime: worker,
        broker: vault,
        adapter: (p) =>
          p === 'facebook_page'
            ? { provider: 'facebook_page', reply: async () => ({ kind: 'unknown' }), profile: async () => ({ kind: 'ok', displayName: null, avatarUrl: `http://scontent.xx.fbcdn.net:${cdnPort}/zalo.png` }) }
            : undefined,
        avatarEgress: cdnEgress(),
      },
      expDue2[0] as ConversationSyncJob,
    );
    expect(recoveredOutcome).toBe('avatar');
    const recoveredDetail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: await threadOf(expOrg, '900900900') },
      { actor: asUser(expOrg.owner), orgId: expOrg.orgId },
    );
    expect(recoveredDetail.conversation.contact.avatarDataUrl).toBe(PNG_DATA_URL);

    // 5. Persistent retryable adapter failure anchors avatar_first_attempt_at and stamps avatar_synced_at once 24h elapses.
    const permRetryOrg = await makeOrg('zalo_oa');
    await ingest(permRetryOrg, [makeEvent('z-5xx', '5xx-m1', 'Xin chào', 'Khách Lỗi 5xx')]);
    const permRetryId = await identityOf(permRetryOrg, 'z-5xx');
    await worker.execute(
      'kernel.conversation.profile_apply',
      { identityId: permRetryId, displayName: null, avatarDataUrl: null, retry: true },
      { actor: SYSTEM, orgId: permRetryOrg.orgId },
    );
    const afterFirst5xx = await rows<{ avatar_first_attempt_at: Date | null; avatar_synced_at: Date | null }>(
      'SELECT avatar_first_attempt_at, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [permRetryOrg.orgId, permRetryId],
    );
    expect(afterFirst5xx[0]?.avatar_first_attempt_at).not.toBeNull();
    expect(afterFirst5xx[0]?.avatar_synced_at).toBeNull();

    await rows(
      `UPDATE ludy_kernel.conversation_identity SET avatar_first_attempt_at = now() - interval '25 hours' WHERE org_id = $1 AND id = $2`,
      [permRetryOrg.orgId, permRetryId],
    );
    await worker.execute(
      'kernel.conversation.profile_apply',
      { identityId: permRetryId, displayName: null, avatarDataUrl: null, retry: true },
      { actor: SYSTEM, orgId: permRetryOrg.orgId },
    );
    const afterWindow5xx = await rows<{ avatar_synced_at: Date | null }>(
      'SELECT avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [permRetryOrg.orgId, permRetryId],
    );
    expect(afterWindow5xx[0]?.avatar_synced_at).not.toBeNull();
    expect((await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === permRetryOrg.orgId)).toHaveLength(0);
  });

  it('clears avatar_data_url and avatar_synced_at on PDPL erase_contact and forbids mutating erased/tombstone rows', async () => {
    const o = await makeOrg('zalo_oa');
    await ingest(o, [makeEvent('z-erase', 'em-1', 'Xoá dữ liệu giúp tôi', 'Khách Xoá')]);
    const id = await identityOf(o, 'z-erase');
    const threadId = await threadOf(o, 'z-erase');

    await worker.execute(
      'kernel.conversation.profile_apply',
      { identityId: id, displayName: null, avatarDataUrl: PNG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const before = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, id],
    );
    expect(before[0]?.avatar_data_url).toBe(PNG_DATA_URL);
    expect(before[0]?.avatar_synced_at).not.toBeNull();

    // PDPL erase clears avatar_data_url, avatar_synced_at, and avatar_first_attempt_at immediately.
    await rt.execute(
      'kernel.conversation.erase_contact',
      { conversationId: threadId, confirm: true },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const after = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null; avatar_first_attempt_at: Date | null; erased_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at, avatar_first_attempt_at, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, id],
    );
    expect(after[0]?.erased_at).not.toBeNull();
    expect(after[0]?.avatar_data_url).toBeNull();
    expect(after[0]?.avatar_synced_at).toBeNull();
    expect(after[0]?.avatar_first_attempt_at).toBeNull();

    // Late profile_apply on erased tombstone is a no-op and leaves avatar NULL.
    const late = await worker.execute<{ named: boolean; avatarUpdated: boolean }>(
      'kernel.conversation.profile_apply',
      { identityId: id, displayName: 'Back', avatarDataUrl: PNG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(late).toEqual({ named: false, avatarUpdated: false });
    const afterLate = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, id],
    );
    expect(afterLate[0]?.avatar_data_url).toBeNull();
    expect(afterLate[0]?.avatar_synced_at).toBeNull();
  });

  it('clears cached avatars on linked-person kernel.personal_data.erase and prevents backfill or late profile_apply from re-downloading them', async () => {
    const o = await makeOrg('zalo_oa');
    await ingest(o, [
      makeEvent('z-pd-ident', 'pd-m1', 'Xin chào 1', 'Người Bị Xóa 1'),
      makeEvent('z-pd-conv', 'pd-m2', 'Xin chào 2', 'Người Bị Xóa 2'),
      makeEvent('z-pd-unsynced', 'pd-m3', 'Xin chào 3', 'Người Chưa Sync'),
    ]);
    const idViaIdentity = await identityOf(o, 'z-pd-ident');
    const idViaConv = await identityOf(o, 'z-pd-conv');
    const idUnsynced = await identityOf(o, 'z-pd-unsynced');
    const convViaConv = await threadOf(o, 'z-pd-conv');
    const convUnsynced = await threadOf(o, 'z-pd-unsynced');

    // Sync avatars for the first two identities; leave the third unsynced (avatar_synced_at IS NULL).
    await worker.execute(
      'kernel.conversation.profile_apply',
      { identityId: idViaIdentity, displayName: null, avatarDataUrl: PNG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );
    await worker.execute(
      'kernel.conversation.profile_apply',
      { identityId: idViaConv, displayName: null, avatarDataUrl: JPEG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );

    const partyEmail = `pd-erase-${randomUUID().slice(0, 8)}@ludy.test`;
    const partyId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email) VALUES ($1, $2, 'person', 'Nguyễn Văn Xóa', $3)`,
      [o.orgId, partyId, partyEmail],
    );
    // Link via both paths: conversation_identity.party_id and conversation.party_id.
    await rows(`UPDATE ludy_kernel.conversation_identity SET party_id = $1 WHERE org_id = $2 AND id = $3`, [partyId, o.orgId, idViaIdentity]);
    await rows(`UPDATE ludy_kernel.conversation SET party_id = $1 WHERE org_id = $2 AND id IN ($3, $4)`, [partyId, o.orgId, convViaConv, convUnsynced]);

    // Execute the real PDPL personal-data erasure command.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: partyEmail },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Raw DB bytes must be NULL and avatar_synced_at stamped on all three identities.
    const dbRows = await rows<{ id: string; avatar_data_url: string | null; avatar_synced_at: Date | null }>(
      'SELECT id, avatar_data_url, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [o.orgId, [idViaIdentity, idViaConv, idUnsynced]],
    );
    expect(dbRows).toHaveLength(3);
    for (const r of dbRows) {
      expect(r.avatar_data_url).toBeNull();
      expect(r.avatar_synced_at).not.toBeNull();
    }

    // Even if avatar_synced_at were NULL on an erased-party identity, dueConversationSync, profile_begin, and profile_apply all refuse it.
    await rows('UPDATE ludy_kernel.conversation_identity SET avatar_synced_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, idUnsynced]);
    expect((await dueConversationSync(workerDb, { history: [], profile: ['zalo_oa'] })).filter((j) => j.orgId === o.orgId)).toHaveLength(0);

    const begin = await worker.execute<{ action: string }>(
      'kernel.conversation.profile_begin',
      { identityId: idUnsynced, connectionId: o.connectionId },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(begin).toEqual({ action: 'none' });

    const lateApply = await worker.execute<{ named: boolean; avatarUpdated: boolean }>(
      'kernel.conversation.profile_apply',
      { identityId: idUnsynced, displayName: 'New Name', avatarDataUrl: PNG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(lateApply).toEqual({ named: false, avatarUpdated: false });
    const afterLateApply = await rows<{ avatar_data_url: string | null }>(
      'SELECT avatar_data_url FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, idUnsynced],
    );
    expect(afterLateApply[0]?.avatar_data_url).toBeNull();
  });
});
