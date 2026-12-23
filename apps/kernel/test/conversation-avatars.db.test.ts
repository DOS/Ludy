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
import type { ConversationDetail, ConversationSummary } from '@ludy/kernel-contract';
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

  beforeAll(async () => {
    cdnServer = createServer((req, res) => {
      if (req.url === '/zalo.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_BYTES);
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

    // Verify list + get return avatarDataUrl and authorAvatarDataUrl while preserving original displayName.
    const listRes = await rt.query<{ items: ConversationSummary[] }>('kernel.conversation.list', {}, { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId });
    expect(listRes.items[0]?.contact.displayName).toBe('Nguyễn Văn Zalo');
    expect(listRes.items[0]?.contact.avatarDataUrl).toBe(PNG_DATA_URL);

    const threadId = await threadOf(zaloOrg, 'z-1');
    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: threadId }, { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId });
    expect(detail.conversation.contact.avatarDataUrl).toBe(PNG_DATA_URL);
    expect(detail.messages[0]?.authorAvatarDataUrl).toBe(PNG_DATA_URL);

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

    // 4. Cross-org RLS isolation: Telegram org cannot read Zalo org's conversation or avatar.
    await expect(
      rt.query('kernel.conversation.get', { conversationId: threadId }, { actor: asUser(tgOrg.owner), orgId: tgOrg.orgId }),
    ).rejects.toThrow();

    // 5. MCP conversation read surface never exposes avatarDataUrl.
    const mcpList = await rt.query<{ items: Array<{ contact: Record<string, unknown> }> }>(
      'kernel.mcp.conversations',
      {},
      { actor: asUser(zaloOrg.owner), orgId: zaloOrg.orgId },
    );
    expect(mcpList.items[0]?.contact).not.toHaveProperty('avatarDataUrl');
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

    // PDPL erase clears avatar_data_url and avatar_synced_at immediately.
    await rt.execute(
      'kernel.conversation.erase_contact',
      { conversationId: threadId, confirm: true },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const after = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null; erased_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, id],
    );
    expect(after[0]?.erased_at).not.toBeNull();
    expect(after[0]?.avatar_data_url).toBeNull();
    expect(after[0]?.avatar_synced_at).toBeNull();

    // Late profile_apply on erased tombstone is a no-op and leaves avatar NULL.
    const late = await worker.execute<{ applied: boolean }>(
      'kernel.conversation.profile_apply',
      { identityId: id, displayName: 'Back', avatarDataUrl: PNG_DATA_URL, retry: false },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(late.applied).toBe(false);
    const afterLate = await rows<{ avatar_data_url: string | null; avatar_synced_at: Date | null }>(
      'SELECT avatar_data_url, avatar_synced_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, id],
    );
    expect(afterLate[0]?.avatar_data_url).toBeNull();
    expect(afterLate[0]?.avatar_synced_at).toBeNull();
  });
});
