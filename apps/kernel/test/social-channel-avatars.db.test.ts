// SPDX-License-Identifier: AGPL-3.0-only
// Channel real avatars on PostgreSQL 17 (#9013): SQL CHECK constraint, social.channel.set_avatar / avatars /
// sync_request, channelScope isolation, worker backfill job opening sealed credentials, RPC RBAC + rate limit, and
// best-effort OAuth connect avatar sync. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL); each run creates its own DB.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FacebookPagePublisher, InstagramPublisher, type ConnectedAccount, type Fetch, type OAuthConnector } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, Runtime, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import { CHANNEL_AVATAR_RAW_MAX_BYTES, socialCommands, socialQueries, type ChannelAvatarItem } from '@ludy/mod-social';
import { createAuthenticator } from '../src/auth.ts';
import { runChannelAvatarSyncJob } from '../src/channel-avatar-sync.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-channel-avatars-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

const APP = { appId: '1234567890', appSecret: 'test-app-secret-not-real' };
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64')}`;
const SVG_DATA_URL = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64')}`;

suite('channel real avatars on PostgreSQL (#9013)', () => {
  const dbName = `ludy_test_social_avatar_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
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

  async function setupOrg() {
    const owner = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@avatar.test`, name: null });
    const adminUser = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: `admin-${randomUUID().slice(0, 8)}@avatar.test`, name: null });
    const member = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: `member-${randomUUID().slice(0, 8)}@avatar.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: `viewer-${randomUUID().slice(0, 8)}@avatar.test`, name: null });
    const created = await createOrg(rt, asUser(owner), `Avatar Org ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [created.orgId, adminUser, member, viewer]),
    );
    return { ...created, owner, adminUser, member, viewer };
  }

  async function connectPage(orgId: string, ownerId: string, provider: 'facebook_page' | 'instagram', externalAccountId: string, token = `tok_${randomBytes(6).toString('hex')}`) {
    const rawSecret = provider === 'instagram' ? JSON.stringify({ accessToken: token, pageId: '999' }) : JSON.stringify({ accessToken: token });
    const sealed = vault.seal(rawSecret, { orgId, provider, externalAccountId });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider,
        externalAccountId,
        displayName: `Channel ${externalAccountId}`,
        scopes: ['pages_show_list', 'pages_manage_posts'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerId), orgId },
    );
    return { connectionId, externalAccountId, token };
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
    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('persists verified raster avatars, preserves existing policy settings, enforces SQL CHECK & channelScope, and rejects invalid/unauthorized writes', async () => {
    const org = await setupOrg();
    const fb = await connectPage(org.orgId, org.owner, 'facebook_page', '111');
    const ig = await connectPage(org.orgId, org.owner, 'instagram', '222');

    // Existing channel_policy settings remain intact when avatar is synced.
    await rt.execute('social.channel.set_policy', { connectionId: fb.connectionId, approvalsRequired: 2 }, { actor: asUser(org.owner), orgId: org.orgId });
    await rt.execute('social.channel.set_signature', { connectionId: fb.connectionId, signature: 'Hotline 0909' }, { actor: asUser(org.owner), orgId: org.orgId });

    const setRes = await rt.execute<ChannelAvatarItem>('social.channel.set_avatar', { connectionId: fb.connectionId, avatarDataUrl: PNG_DATA_URL }, { actor: asUser(org.adminUser), orgId: org.orgId });
    expect(setRes).toMatchObject({ connectionId: fb.connectionId, avatarDataUrl: PNG_DATA_URL });
    expect(setRes.avatarSyncedAt).toBeTruthy();

    await rt.execute('social.channel.set_avatar', { connectionId: ig.connectionId, avatarDataUrl: JPEG_DATA_URL }, { actor: asUser(org.owner), orgId: org.orgId });

    const policies = await rt.query<Array<{ connectionId: string; approvalsRequired: number; signature: string | null }>>('social.channel.policies', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(policies.find((p) => p.connectionId === fb.connectionId)).toMatchObject({ approvalsRequired: 2, signature: 'Hotline 0909' });

    // Owner/admin sees all non-revoked avatars; restricted member sees only channels in channel_access.
    const allAvatars = await rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(allAvatars.map((a) => a.connectionId).sort()).toEqual([fb.connectionId, ig.connectionId].sort());

    await rt.execute('social.channel_access.set', { userId: org.member, channelConnectionIds: [fb.connectionId] }, { actor: asUser(org.owner), orgId: org.orgId });
    const scopedAvatars = await rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.member), orgId: org.orgId });
    expect(scopedAvatars).toMatchObject([{ connectionId: fb.connectionId, avatarDataUrl: PNG_DATA_URL }]);

    // Rejects member/viewer writes, invalid SVGs, and oversize payloads at command & SQL layers.
    await expect(
      rt.execute('social.channel.set_avatar', { connectionId: fb.connectionId, avatarDataUrl: PNG_DATA_URL }, { actor: asUser(org.member), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('social.channel.set_avatar', { connectionId: fb.connectionId, avatarDataUrl: SVG_DATA_URL }, { actor: asUser(org.owner), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'AVATAR_INVALID' });
    const tooLarge = `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.alloc(CHANNEL_AVATAR_RAW_MAX_BYTES, 1)]).toString('base64')}`;
    await expect(
      rt.execute('social.channel.set_avatar', { connectionId: fb.connectionId, avatarDataUrl: tooLarge }, { actor: asUser(org.owner), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'AVATAR_TOO_LARGE' });

    await admin(async (c) => {
      await expect(
        c.query('UPDATE ludy_social.channel_policy SET avatar_data_url = $1 WHERE org_id = $2 AND channel_connection_id = $3', [SVG_DATA_URL, org.orgId, fb.connectionId]),
      ).rejects.toThrow(/channel_policy_avatar_data_url_check/);
      await expect(
        c.query('UPDATE ludy_social.channel_policy SET avatar_data_url = $1 WHERE org_id = $2 AND channel_connection_id = $3', [tooLarge, org.orgId, fb.connectionId]),
      ).rejects.toThrow(/channel_policy_avatar_data_url_check/);
    });

    // Disconnect hides revoked channel avatars, and explicit null clears avatar_data_url.
    await rt.execute('social.channel.set_avatar', { connectionId: fb.connectionId, avatarDataUrl: null }, { actor: asUser(org.owner), orgId: org.orgId });
    const afterClear = await rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(afterClear.map((a) => a.connectionId)).toEqual([ig.connectionId]);

    await rt.execute('kernel.channel.disconnect', { connectionId: ig.connectionId }, { actor: asUser(org.owner), orgId: org.orgId });
    await expect(rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.owner), orgId: org.orgId })).resolves.toEqual([]);
  });

  it('queues outbox backfill event without secrets and completes worker sync via sealed credentials', async () => {
    const org = await setupOrg();
    const fb = await connectPage(org.orgId, org.owner, 'facebook_page', '1110001', 'secret-fb-tok');
    const ig = await connectPage(org.orgId, org.owner, 'instagram', '2220001', 'secret-ig-tok');

    const queued = await rt.execute<{ queued: boolean; channels: number }>('social.channel_avatars.sync_request', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(queued).toEqual({ queued: true, channels: 2 });

    const outbox = await admin((c) =>
      c.query<{ payload: { connection_ids?: string[] } }>("SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'social.channel_avatars.sync_requested'", [org.orgId]),
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0]?.payload.connection_ids?.sort()).toEqual([fb.connectionId, ig.connectionId].sort());
    expect(JSON.stringify(outbox.rows)).not.toContain('secret-fb-tok');
    expect(JSON.stringify(outbox.rows)).not.toContain('secret-ig-tok');

    const fbGraph: Fetch = async () =>
      new Response(JSON.stringify({ id: '1110001', picture: { data: { url: 'https://scontent.xx.fbcdn.net/fb.png', is_silhouette: false } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const igGraph: Fetch = async () =>
      new Response(JSON.stringify({ id: '2220001', profile_picture_url: 'https://scontent.cdninstagram.com/ig.jpg' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const fetchedUrls: string[] = [];
    const summary = await runChannelAvatarSyncJob(
      {
        runtime: worker,
        broker: vault,
        publishers: {
          facebook_page: new FacebookPagePublisher(APP, fbGraph),
          instagram: new InstagramPublisher(APP, igGraph),
        },
        downloadAvatar: async (url) => {
          fetchedUrls.push(url);
          return url.includes('fb.png') ? PNG_DATA_URL : JPEG_DATA_URL;
        },
      },
      org.orgId,
    );
    expect(summary).toEqual({ checked: 2, synced: 2, skipped: 0, failed: 0 });
    expect(fetchedUrls.sort()).toEqual(['https://scontent.cdninstagram.com/ig.jpg', 'https://scontent.xx.fbcdn.net/fb.png']);

    const avatars = await rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(new Map(avatars.map((a) => [a.connectionId, a.avatarDataUrl]))).toEqual(
      new Map([
        [fb.connectionId, PNG_DATA_URL],
        [ig.connectionId, JPEG_DATA_URL],
      ]),
    );

    // Transient CDN download failure OR silhouette/error Graph answer preserves cached photos while stamping avatar_synced_at.
    const fbNoPhotoGraph: Fetch = async () =>
      new Response(JSON.stringify({ id: '1110001', picture: { data: { url: 'https://scontent.xx.fbcdn.net/s.png', is_silhouette: true } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const retrySummary = await runChannelAvatarSyncJob(
      {
        runtime: worker,
        broker: vault,
        publishers: {
          facebook_page: new FacebookPagePublisher(APP, fbNoPhotoGraph),
          instagram: new InstagramPublisher(APP, igGraph),
        },
        downloadAvatar: async () => null,
      },
      org.orgId,
    );
    expect(retrySummary).toEqual({ checked: 2, synced: 0, skipped: 1, failed: 1 });
    const afterRetry = await rt.query<ChannelAvatarItem[]>('social.channel.avatars', {}, { actor: asUser(org.owner), orgId: org.orgId });
    expect(new Map(afterRetry.map((a) => [a.connectionId, a.avatarDataUrl]))).toEqual(
      new Map([
        [fb.connectionId, PNG_DATA_URL],
        [ig.connectionId, JPEG_DATA_URL],
      ]),
    );
    await admin(async (c) => {
      const rows = (
        await c.query<{ channel_connection_id: string; avatar_synced_at: Date | null }>(
          'SELECT channel_connection_id, avatar_synced_at FROM ludy_social.channel_policy WHERE org_id = $1 ORDER BY channel_connection_id',
          [org.orgId],
        )
      ).rows;
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(r.avatar_synced_at).not.toBeNull();
    });
  });

  it('syncs avatar best-effort on oauthFinish and enforces admin RBAC & rate limit on syncAvatars RPC', async () => {
    const ownerSub = randomUUID();
    const viewerSub = randomUUID();
    const ownerAcct = { subject: ownerSub, email: `rpc-owner-${randomUUID().slice(0, 6)}@avatar.test`, session: randomUUID() };
    const viewerAcct = { subject: viewerSub, email: `rpc-viewer-${randomUUID().slice(0, 6)}@avatar.test`, session: randomUUID() };

    const tokenFor = (acct: typeof ownerAcct, mfa = false) =>
      new SignJWT({
        role: 'authenticated',
        email: acct.email,
        session_id: acct.session,
        aal: mfa ? 'aal2' : 'aal1',
        is_anonymous: false,
        ...(mfa ? { amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }] } : {}),
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(acct.subject)
        .setIssuer(ISSUER)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(new TextEncoder().encode(SECRET));

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'test-app-pw'),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    let nextAccounts: ConnectedAccount[] = [];
    let nextAvatarDownload: () => Promise<string | null> = async () => PNG_DATA_URL;
    const connector: OAuthConnector = {
      provider: 'facebook_page',
      pkce: false,
      authorizeUrl: ({ state, redirectUri }) => `https://www.facebook.com/v24.0/dialog/oauth?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      exchange: async () => nextAccounts,
    };

    const httpRuntime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
    const app = createHttpApp({
      config,
      runtime: httpRuntime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: {
        broker: vault,
        sandbox: true,
        connectors: { facebook_page: connector },
        publicUrl: 'https://ludy.example/',
        fetchChannelAvatar: () => nextAvatarDownload(),
      },
    });

    const callRpc = async (path: string, tok: string, input: unknown, slug?: string | null) => {
      const res = await app.request(`/api/rpc/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
        body: JSON.stringify(input === undefined ? {} : { json: input }),
      });
      const json = (await res.json().catch(() => null)) as { json?: unknown } & Record<string, unknown> | null;
      return { status: res.status, body: (json && 'json' in json ? json.json : json) as any };
    };

    const ownerTok = await tokenFor(ownerAcct, true);
    const viewerTok = await tokenFor(viewerAcct, false);
    await callRpc('me/get', ownerTok, undefined, null);
    await callRpc('me/get', viewerTok, undefined, null);
    const created = await callRpc('org/create', ownerTok, { name: 'RPC Avatar Org', idempotencyKey: randomUUID() }, null);
    const slug = String(created.body?.slug);
    const inv = await callRpc('org/invite', ownerTok, { email: viewerAcct.email, role: 'viewer' }, slug);
    await callRpc('invites/accept', viewerTok, { token: String(inv.body?.acceptPath).split('#')[1] }, null);

    // Single-account OAuth connect completes immediately and syncs avatar best-effort.
    const s0 = await callRpc('channels/oauthStart', ownerTok, { provider: 'facebook_page' }, slug);
    nextAccounts = [
      { provider: 'facebook_page', externalAccountId: 'p-single', displayName: 'Single Page', scopes: ['pages_manage_posts'], expiresAt: null, secret: JSON.stringify({ accessToken: 't0' }), avatarUrl: 'https://scontent.xx.fbcdn.net/single.jpg' },
    ];
    nextAvatarDownload = async () => JPEG_DATA_URL;
    const f0 = await callRpc('channels/oauthFinish', ownerTok, { provider: 'facebook_page', state: s0.body?.state, code: 'code-0' }, slug);
    expect(f0.status).toBe(200);
    expect(f0.body.status).toBe('connected');
    expect(f0.body.connections).toHaveLength(1);

    // Multi-account OAuth connect returns select step without leaking avatarUrl, then oauthSelect syncs avatar best-effort.
    const s1 = await callRpc('channels/oauthStart', ownerTok, { provider: 'facebook_page' }, slug);
    nextAccounts = [
      { provider: 'facebook_page', externalAccountId: 'p-ok', displayName: 'Page Ok', scopes: ['pages_manage_posts'], expiresAt: null, secret: JSON.stringify({ accessToken: 't1' }), avatarUrl: 'https://scontent.xx.fbcdn.net/ok.png' },
      { provider: 'facebook_page', externalAccountId: 'p-fail-avatar', displayName: 'Page Broken Avatar', scopes: ['pages_manage_posts'], expiresAt: null, secret: JSON.stringify({ accessToken: 't2' }), avatarUrl: 'https://scontent.xx.fbcdn.net/fail.png' },
    ];
    let nextAvatarCall = 0;
    nextAvatarDownload = async () => {
      if (nextAvatarCall++ === 0) return PNG_DATA_URL;
      throw new Error('CDN timeout');
    };

    const f1 = await callRpc('channels/oauthFinish', ownerTok, { provider: 'facebook_page', state: s1.body?.state, code: 'code-1' }, slug);
    expect(f1.status).toBe(200);
    expect(f1.body.status).toBe('select');
    expect(f1.body.candidates).toHaveLength(2);
    expect(JSON.stringify(f1.body)).not.toContain('scontent.xx.fbcdn.net');
    expect(f1.body.candidates.map((c: { hasAvatar?: boolean }) => c.hasAvatar)).toEqual([true, true]);

    // The picker's picture comes from Ludy's own address, and connecting then stores it without a second download (#12694).
    const picture = await app.request(`/api/channels/oauth-selections/${f1.body.selectionId}/accounts/p-ok/avatar`, {
      headers: { authorization: `Bearer ${ownerTok}`, 'x-ludy-org': slug },
    });
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await picture.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    expect(nextAvatarCall).toBe(1);

    const sel = await callRpc(
      'channels/oauthSelect',
      ownerTok,
      { provider: 'facebook_page', selectionId: f1.body.selectionId, externalAccountIds: ['p-ok', 'p-fail-avatar'] },
      slug,
    );
    expect(sel.status).toBe(200);
    expect(sel.body.connections).toHaveLength(2);
    // Only the account without a picture yet was downloaded.
    expect(nextAvatarCall).toBe(2);

    const listedAvatars = await callRpc('social/channels/avatars', viewerTok, {}, slug);
    expect(listedAvatars.status).toBe(200);
    expect(listedAvatars.body).toHaveLength(2);

    // Viewer cannot trigger manual syncAvatars; owner can, up to rate limit (6/min).
    const forbidden = await callRpc('social/channels/syncAvatars', viewerTok, {}, slug);
    expect(forbidden.status).toBe(403);

    for (let i = 0; i < 6; i += 1) {
      const okSync = await callRpc('social/channels/syncAvatars', ownerTok, {}, slug);
      expect(okSync.status).toBe(200);
      expect(okSync.body).toEqual({ queued: true, channels: 3 });
    }
    const limited = await callRpc('social/channels/syncAvatars', ownerTok, {}, slug);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'RATE_LIMITED' });
  });
});
