// SPDX-License-Identifier: AGPL-3.0-only
// Disconnecting a bank feed connection (#4382) on a real PostgreSQL 17 through the HTTP API and runtime:
// owners and admins disconnect active, expired, or error connections; sealed credentials are dropped, any existing
// webhook key hash is overwritten and its waiting notices deleted (and the public webhook route answers 404 at once),
// cached listed accounts are pruned, while mapped accounts and imported bank lines stay intact; members, viewers,
// other orgs, non-bank channels, and Finance-off orgs are refused.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TINGEE_HOSTS, TingeeError, parseTingeeSecret, vietnamStamp, type BankFeedProvider, type BankFeedTransaction } from '@ludy/bank-feed';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { bankFeedHookKeyHash } from '../src/bank-feed-hook.ts';
import { runBankFeedSync } from '../src/bank-feed-sync.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-feed-disconnect-0123';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;
const FRESH = '20261120120000000';
const TINGEE_CLIENT = 'tingee-disconnect-client';
const TINGEE_SECRET = 'tingee-disconnect-secret-0123456789';
const TINGEE_VA_1 = '8888000001';
const TINGEE_VA_2 = '8888000002';

suite('bank feed disconnect (#4382)', () => {
  const dbName = `ludy_test_bank_disconnect_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let app: ReturnType<typeof createHttpApp>;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let tingeeAdapter: BankFeedProvider;

  const owner: Account = { subject: randomUUID(), email: 'owner@bank-disconnect.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@bank-disconnect.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@bank-disconnect.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@bank-disconnect.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@bank-disconnect.test', session: randomUUID(), userId: '' };

  let slug = '';
  let orgId = '';
  let otherSlug = '';
  let otherOrgId = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, org: string | null = slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  const feed = async (path: string, who: Account, input?: unknown, org: string = slug, options: { mfa?: boolean } = {}) =>
    rpc(`bankFeeds/${path}`, await tokenFor(who, path === 'connectTingee' ? { mfa: true, ...options } : options), input, org);

  const postWebhook = (key: string, headers: Record<string, string> = {}, body = JSON.stringify({ clientId: TINGEE_CLIENT, content: 'payer' })) =>
    app.request(`/api/bank-feed/bank_tingee/webhook/${key}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-id': randomUUID(),
        'x-request-timestamp': FRESH,
        'x-signature': 'f'.repeat(128),
        ...headers,
      },
      body,
    });

  const tingeeSync = (targetOrgId: string, connectionId: string) =>
    runBankFeedSync({ runtime: worker, broker: vault, providers: { bank_tingee: tingeeAdapter } }, { orgId: targetOrgId, connectionId });

  const credentialCount = async (targetOrgId: string, connectionId: string) =>
    Number(
      (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [targetOrgId, connectionId]))).rows[0]?.n ?? 0,
    );

  const listedCount = async (targetOrgId: string, connectionId: string) =>
    Number(
      (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = $2', [targetOrgId, connectionId]))).rows[0]?.n ?? 0,
    );

  const hookRows = async (targetOrgId: string, connectionId: string) =>
    (
      await admin((c) =>
        c.query<{ id: string; key_sha256: string }>('SELECT id, key_sha256 FROM ludy_finance.bank_feed_hook WHERE org_id = $1 AND channel_connection_id = $2', [
          targetOrgId,
          connectionId,
        ]),
      )
    ).rows;

  const waitingNoticeCount = async (targetOrgId: string, hookId: string) =>
    Number(
      (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_webhook_notice WHERE org_id = $1 AND hook_id = $2', [targetOrgId, hookId]))).rows[0]?.n ?? 0,
    );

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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const db: Db = createDb(pool);
    const registered = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);

    const day = (back: number) => vietnamStamp(new Date(Date.now() - back * 86_400_000)).slice(0, 8);
    const tingeeLines = (): BankFeedTransaction[] => [
      { date: `${day(3).slice(0, 4)}-${day(3).slice(4, 6)}-${day(3).slice(6, 8)}`, description: 'Thu tien hang', amount: '1200000', balance: null, reference: 'FT43820001' },
      { date: `${day(2).slice(0, 4)}-${day(2).slice(4, 6)}-${day(2).slice(6, 8)}`, description: 'Phi chuyen khoan', amount: '-11000', balance: null, reference: 'FT43820002' },
    ];
    const checkCred = (secret: string) => {
      const credential = parseTingeeSecret(secret);
      if (credential.clientId !== TINGEE_CLIENT || credential.secretToken !== TINGEE_SECRET) {
        throw new TingeeError('credentials', 'tingee refused the credential (code 97)', '97');
      }
    };
    tingeeAdapter = {
      id: 'bank_tingee',
      hosts: TINGEE_HOSTS,
      async check(secret) {
        checkCred(secret);
      },
      async accounts(secret) {
        checkCred(secret);
        return [
          { externalAccountId: TINGEE_VA_1, displayName: 'BIDV 8888000001 - Tài khoản chính' },
          { externalAccountId: TINGEE_VA_2, displayName: 'BIDV 8888000002 - Tài khoản phụ' },
        ];
      },
      async pull(secret, externalAccountId) {
        checkCred(secret);
        if (externalAccountId !== TINGEE_VA_1) throw new TingeeError('config', 'tingee: unknown account');
        return { transactions: tingeeLines(), cursor: `${day(2)}000000`, more: false };
      },
      hookTimestampFresh: (timestamp) => timestamp === FRESH,
      verifyHook: () => 'ok',
    };

    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'test-app-pw'),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    app = createHttpApp({
      config,
      runtime: api,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false, bankFeedSandbox: true, bankFeedHosted: { bank_tingee: tingeeAdapter } },
      bankFeedHooks: { bank_tingee: tingeeAdapter },
      bankFeedHookLimit: new RateLimiter({ perMinute: 1000 }),
    });

    for (const who of [owner, adminUser, member, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Ngắt Kết Nối #4382', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    slug = String(created.body.slug);
    orgId = String(created.body.orgId);

    for (const [who, role] of [
      [adminUser, 'admin'],
      [member, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role });
      expect(invite.status).toBe(200);
      expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body.acceptPath).split('#')[1] }, null)).status).toBe(200);
    }

    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Khác #4382', idempotencyKey: randomUUID() }, null);
    expect(other.status).toBe(200);
    otherSlug = String(other.body.slug);
    otherOrgId = String(other.body.orgId);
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

  it('enforces owner/admin access, org isolation, non-bank channel protection, and app-off gating', async () => {
    const connected = await feed('connectTingee', owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee quyền' });
    expect(connected.status).toBe(200);
    const connectionId = String(connected.body.connectionId);

    // Members, viewers, and system actors cannot disconnect; another org gets 404.
    expect((await feed('disconnect', member, { connectionId, idempotencyKey: randomUUID() })).status).toBe(403);
    expect((await feed('disconnect', viewer, { connectionId, idempotencyKey: randomUUID() })).status).toBe(403);
    await expect(
      api.execute('finance.bank_feed.disconnect', { connectionId }, { actor: { type: 'system', component: 'finance.bank_feed' }, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await feed('disconnect', outsider, { connectionId, idempotencyKey: randomUUID() }, otherSlug)).toMatchObject({
      status: 404,
      body: { code: 'BANK_FEED_NOT_FOUND' },
    });

    // A non-bank channel connection is refused and untouched.
    const telegramId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (id, org_id, provider, external_account_id, display_name, status, connected_by, chat_state)
         VALUES ($1, $2, 'telegram', $3, 'Telegram không phải ngân hàng', 'active', $4, 'off')`,
        [telegramId, orgId, `tg-${telegramId.slice(0, 8)}`, owner.userId],
      ),
    );
    expect(await feed('disconnect', owner, { connectionId: telegramId, idempotencyKey: randomUUID() })).toMatchObject({
      status: 404,
      body: { code: 'BANK_FEED_NOT_FOUND' },
    });
    const tgStatus = (await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgId, telegramId]))).rows[0]?.status;
    expect(tgStatus).toBe('active');

    // Original Tingee connection is still active with its sealed credential intact, and an admin can disconnect it.
    expect(await credentialCount(orgId, connectionId)).toBe(1);
    const key = randomUUID();
    const disconnected = await feed('disconnect', adminUser, { connectionId, idempotencyKey: key });
    expect(disconnected).toMatchObject({ status: 200, body: { connectionId, status: 'revoked' } });
    // Replaying with the same idempotency key or calling again stays idempotent.
    expect(await feed('disconnect', adminUser, { connectionId, idempotencyKey: key })).toMatchObject({ status: 200, body: { connectionId, status: 'revoked' } });
    expect(await feed('disconnect', owner, { connectionId, idempotencyKey: randomUUID() })).toMatchObject({ status: 200, body: { connectionId, status: 'revoked' } });
    expect(await credentialCount(orgId, connectionId)).toBe(0);

    // Finance switched off for an org refuses finance.bank_feed.disconnect (runsWhenOff is unset).
    const offCreated = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Tắt Tài Chính #4382', idempotencyKey: randomUUID() }, null);
    expect(offCreated.status).toBe(200);
    const offSlug = String(offCreated.body.slug);
    const offOrgId = String(offCreated.body.orgId);
    const offSbx = await feed('connectSandbox', outsider, { displayName: 'Sandbox tắt app' }, offSlug);
    expect(offSbx.status).toBe(200);
    const offConnId = String(offSbx.body.connectionId);
    await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`, [offOrgId]);
      await c.query('SET session_replication_role = DEFAULT');
    });
    const refusedOff = await feed('disconnect', outsider, { connectionId: offConnId, idempotencyKey: randomUUID() }, offSlug);
    expect(refusedOff.status).not.toBe(200);
    expect(refusedOff.body.code).toBe('MODULE_OFF');
    expect(await credentialCount(offOrgId, offConnId)).toBe(1);
  });

  it('disconnects an active Tingee connection: drops credential, invalidates webhook and notices, prunes listed accounts, keeps mapped lines, and allows reconnect', async () => {
    const connected = await feed('connectTingee', owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee BIDV chính' });
    expect(connected.status).toBe(200);
    const connectionId = String(connected.body.connectionId);
    expect(await credentialCount(orgId, connectionId)).toBe(1);

    // Set webhook and queue a waiting notice before disconnecting.
    const hookSet = await feed('hookSet', owner, { connectionId });
    expect(hookSet.status).toBe(200);
    const hookKey = String(hookSet.body.key);
    const hooksBefore = await hookRows(orgId, connectionId);
    expect(hooksBefore).toHaveLength(1);
    const hookId = hooksBefore[0]!.id;
    expect(hooksBefore[0]!.key_sha256).toBe(bankFeedHookKeyHash(hookKey));

    expect((await postWebhook(hookKey, { 'webhook-type': 'url-validation' }, '')).status).toBe(200);
    expect((await postWebhook(hookKey)).status).toBe(200);
    expect(await waitingNoticeCount(orgId, hookId)).toBe(1);

    // Sync accounts, map one account (leaving the second listed account unmapped), and sync transactions.
    expect(await tingeeSync(orgId, connectionId)).toMatchObject({ accounts: 2, pages: 0 });
    expect(await listedCount(orgId, connectionId)).toBe(2);
    const mapped = await feed('map', owner, { connectionId, externalAccountId: TINGEE_VA_1, bankAccount: '1121', idempotencyKey: randomUUID() });
    expect(mapped.status).toBe(200);
    const feedAccountId = String(mapped.body.feedAccountId);
    expect((await tingeeSync(orgId, connectionId)).stored).toBe(2);

    const linesBefore = (
      await admin((c) => c.query<{ bank_ref: string; amount: string }>(`SELECT bank_ref, amount::text FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref LIKE 'FT4382%' ORDER BY bank_ref`, [orgId]))
    ).rows;
    expect(linesBefore).toHaveLength(2);

    // Disconnect the active connection.
    const disconnected = await feed('disconnect', owner, { connectionId, idempotencyKey: randomUUID() });
    expect(disconnected).toMatchObject({ status: 200, body: { connectionId, status: 'revoked' } });

    // Channel connection is revoked and sealed credential is dropped.
    const channelRow = (
      await admin((c) => c.query<{ status: string; status_reason: string }>('SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId]))
    ).rows[0];
    expect(channelRow).toEqual({ status: 'revoked', status_reason: 'disconnected' });
    expect(await credentialCount(orgId, connectionId)).toBe(0);

    // Webhook key hash was rotated away, waiting notices were cleared, and the old webhook URL answers 404 at once.
    const hooksAfter = await hookRows(orgId, connectionId);
    expect(hooksAfter).toHaveLength(1);
    expect(hooksAfter[0]!.key_sha256).not.toBe(bankFeedHookKeyHash(hookKey));
    expect(await waitingNoticeCount(orgId, hookId)).toBe(0);
    expect((await postWebhook(hookKey, { 'webhook-type': 'url-validation' }, '')).status).toBe(404);
    expect((await postWebhook(hookKey)).status).toBe(404);

    // Cached listed accounts are pruned immediately, while mapped account and imported bank lines stay.
    expect(await listedCount(orgId, connectionId)).toBe(0);
    expect((await feed('listed', owner, { connectionId })).body).toEqual([]);
    const linesAfter = (
      await admin((c) => c.query<{ bank_ref: string; amount: string }>(`SELECT bank_ref, amount::text FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref LIKE 'FT4382%' ORDER BY bank_ref`, [orgId]))
    ).rows;
    expect(linesAfter).toEqual(linesBefore);

    // Revoked connection remains visible while mapped; once unmapped, it disappears from connections.
    const connectionsWithMap = (await feed('connections', owner)).body as unknown as Array<{ id: string; status: string }>;
    expect(connectionsWithMap.find((c) => c.id === connectionId)).toMatchObject({ id: connectionId, status: 'revoked' });
    expect((await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() })).status).toBe(200);
    const connectionsAfterUnmap = (await feed('connections', owner)).body as unknown as Array<{ id: string }>;
    expect(connectionsAfterUnmap.map((c) => c.id)).not.toContain(connectionId);

    // Worker sync on a disconnected connection is a safe no-op.
    expect(await tingeeSync(orgId, connectionId)).toEqual({ accounts: 0, pages: 0, stored: 0 });

    // Audit trail records the disconnect without leaking credentials or hook keys.
    const audits = (
      await admin((c) =>
        c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.disconnect' AND target_id = $2 AND outcome = 'ok'`,
          [orgId, connectionId],
        ),
      )
    ).rows;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toMatchObject({ connectionId, provider: 'bank_tingee', previousStatus: 'active', hookInvalidated: true });
    expect(JSON.stringify(audits)).not.toContain(TINGEE_SECRET);
    expect(JSON.stringify(audits)).not.toContain(hookKey);

    // Reconnecting the same Tingee Client ID creates a fresh active connection.
    const reconnected = await feed('connectTingee', owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee mới' });
    expect(reconnected.status).toBe(200);
    expect(reconnected.body.connectionId).not.toBe(connectionId);
  });

  it('disconnects connections without webhooks, sandbox connections, and expired or error connections cleanly', async () => {
    // 1. Tingee connection without a webhook: never inserts a bank_feed_hook row.
    const noHookConn = await feed('connectTingee', owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee không webhook' });
    expect(noHookConn.status).toBe(200);
    const noHookId = String(noHookConn.body.connectionId);
    expect((await feed('disconnect', owner, { connectionId: noHookId, idempotencyKey: randomUUID() })).status).toBe(200);
    expect(await hookRows(orgId, noHookId)).toEqual([]);
    expect(await credentialCount(orgId, noHookId)).toBe(0);

    // 2. Sandbox connection: drops credential, prunes listed accounts, removes from connections when unmapped.
    const sbx = await feed('connectSandbox', owner, { displayName: 'Sandbox cần ngắt' });
    expect(sbx.status).toBe(200);
    const sbxId = String(sbx.body.connectionId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
         VALUES ($1, $2, 'SBX-D1', 'TK Sandbox 1'), ($1, $2, 'SBX-D2', 'TK Sandbox 2')`,
        [orgId, sbxId],
      ),
    );
    expect(await listedCount(orgId, sbxId)).toBe(2);
    expect((await feed('disconnect', owner, { connectionId: sbxId, idempotencyKey: randomUUID() })).status).toBe(200);
    expect(await credentialCount(orgId, sbxId)).toBe(0);
    expect(await listedCount(orgId, sbxId)).toBe(0);
    expect(await hookRows(orgId, sbxId)).toEqual([]);
    const sbxConns = (await feed('connections', owner)).body as unknown as Array<{ id: string }>;
    expect(sbxConns.map((c) => c.id)).not.toContain(sbxId);

    // 3. Expired and error connections (with webhook + credential + listed account): disconnect revokes, drops credential & listed accounts, keeps webhook 404.
    for (const badStatus of ['expired', 'error'] as const) {
      const conn = await feed('connectTingee', outsider, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: `Tingee ${badStatus}` }, otherSlug);
      expect(conn.status).toBe(200);
      const id = String(conn.body.connectionId);
      const hk = await feed('hookSet', outsider, { connectionId: id }, otherSlug);
      expect(hk.status).toBe(200);
      const hookKey = String(hk.body.key);
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
           VALUES ($1, $2, '8888999900', 'TK lỗi')`,
          [otherOrgId, id],
        );
        await c.query(`UPDATE ludy_kernel.channel_connection SET status = $3 WHERE org_id = $1 AND id = $2`, [otherOrgId, id, badStatus]);
      });
      expect(await credentialCount(otherOrgId, id)).toBe(1);
      expect(await listedCount(otherOrgId, id)).toBe(1);
      expect((await feed('disconnect', outsider, { connectionId: id, idempotencyKey: randomUUID() }, otherSlug)).status).toBe(200);
      expect(await credentialCount(otherOrgId, id)).toBe(0);
      expect(await listedCount(otherOrgId, id)).toBe(0);
      expect((await postWebhook(hookKey)).status).toBe(404);
    }
  });
});
