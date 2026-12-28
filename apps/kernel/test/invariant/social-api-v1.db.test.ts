// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained HTTP edge and PostgreSQL 17 security invariants for scoped Social API keys and `/api/v1/social/*` (#13453):
//   - Edge-generated `ludy_sk_<base64url>` secrets via `/api/rpc/social/apiKeys/create`: owner/admin RBAC + fresh MFA step-up
//     only, SHA-256 stored in `ludy_social.api_key` (`MACHINERY`), zero runtime table grants, zero cleartext secret in DB,
//     audit_event, or idempotency_key.
//   - Query-string `?token=`, `?api_key=`, `?apiKey=`, `?access_token=`, `?key=` rejected with `400 SOCIAL_QUERY_TOKEN_FORBIDDEN`
//     before auth; `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` on all responses.
//   - Missing/malformed/unknown/expired/revoked Bearer key -> `401 UNAUTHENTICATED` + `WWW-Authenticate: Bearer`.
//   - Scope separation: `social:read`, `social:media`, `social:draft`, `social:publish` (`403 FORBIDDEN` when missing required scope).
//   - App-off (`ludy_kernel.org_app_on('social') = false`) and unentitled billing -> opaque `404 NOT_FOUND` without bumping `last_used_at`.
//   - Optional `allowed_channel_set_ids` enforcement across `/channels`, `/channel-sets`, `POST /posts`, and `GET /posts/:id`.
//   - `POST /api/v1/social/media`: multipart PNG/JPEG + raw streaming MP4 respecting `SOCIAL_VIDEO_MAX_BYTES`, `FILE_IS_DOCUMENT` 409,
//     non-media 415, oversized video 413, and 24-hour org upload quota 429 (`UPLOAD_LIMIT_REACHED`).
//   - `POST /api/v1/social/posts`: `draft` (`social:draft`), `schedule` & `immediate` (`social:publish`), `coverFileId` mapped to
//     `settings.cover = { fileId }` on supported providers (YouTube, Facebook feed video) while skipped on unsupported providers
//     (TikTok), strict `403 SOCIAL_APPROVAL_POLICY_BLOCKED` on `fourEyes`, `clientApproval`, or `approvalsRequired > 1` channels,
//     idempotency replay (`200`) + payload mismatch (`409 IDEMPOTENCY_CONFLICT`), and `social.publish.begin` compatibility.
//   - Cross-org isolation, per-IP + per-key `RateLimiter` (`429 RATE_LIMITED` + `Retry-After`), and `ludy_kernel.org_purge` cleanup.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  Runtime,
  contentGeneration,
  fileKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, runOrgPurge } from '../../src/org-purge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-social-api-v1-inv-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, 8 + data.length)) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

function makePng(width = 640, height = 360, fill = 0): Uint8Array<ArrayBuffer> {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawBytes = Buffer.alloc(height * (1 + width * 4), fill);
  for (let y = 0; y < height; y++) rawBytes[y * (1 + width * 4)] = 0;
  const idat = pngChunk('IDAT', deflateSync(rawBytes));
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      idat,
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const mp4Box = (type: string, body: number[]): number[] => [...u32(8 + body.length), ...Buffer.from(type), ...body];
const ftypBox = (major = 'isom', compat = 'isomavc1') => mp4Box('ftyp', [...Buffer.from(major), ...u32(0), ...Buffer.from(compat)]);
const mvhdBox = (durationMs: number) =>
  mp4Box('mvhd', [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(durationMs), ...Array.from({ length: 80 }, () => 0)]);
const trakBox = (handler: string) =>
  mp4Box('trak', mp4Box('mdia', mp4Box('hdlr', [0, 0, 0, 0, ...u32(0), ...Buffer.from(handler), ...Array.from({ length: 12 }, () => 0)])));

function makeMp4(durationMs = 15_000, mdatBytes = 256, tag = 'v1'): Uint8Array<ArrayBuffer> {
  const payload = Array.from({ length: mdatBytes }, (_, i) => (i + tag.charCodeAt(0)) & 0xff);
  return Uint8Array.from([
    ...ftypBox('isom', 'isomavc1'),
    ...mp4Box('moov', [...mvhdBox(durationMs), ...trakBox('vide')]),
    ...mp4Box('mdat', payload),
  ]);
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

function assertNoStoreHeaders(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

suite('Social `/api/v1/social/*` and scoped API key security invariants (#13453)', () => {
  const dbName = `ludy_test_social_api_v1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let tmpWebDist = '';
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;
  let app!: ReturnType<typeof createHttpApp>;
  let appUnentitled!: ReturnType<typeof createHttpApp>;
  let appTightRate!: ReturnType<typeof createHttpApp>;
  let appSmallCap!: ReturnType<typeof createHttpApp>;
  let appStorageCapped!: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const owner: Account = { subject: randomUUID(), email: 'owner@social-v1.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@social-v1.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@social-v1.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@social-v1.test', session: randomUUID(), userId: '' };
  const foreignOwner: Account = { subject: randomUUID(), email: 'foreign@social-v1.test', session: randomUUID(), userId: '' };

  let orgA = { orgId: '', slug: '' };
  let orgB = { orgId: '', slug: '' };

  const ch = {
    yt: randomUUID(),
    fb: randomUUID(),
    tiktok: randomUUID(),
    fourEyes: randomUUID(),
    clientApproval: randomUUID(),
    twoApprovers: randomUUID(),
    orgBChan: randomUUID(),
  };
  const sets = {
    videoSet: randomUUID(),
    otherSet: randomUUID(),
    orgBSet: randomUUID(),
  };

  let readSecret = '';
  let mediaSecret = '';
  let draftSecret = '';
  let publishSecret = '';
  let fullSecret = '';
  let fullKeyId = '';
  let restrictedSecret = '';
  let orgBSecret = '';

  const asUser = (who: Account): UserActor => ({
    type: 'user',
    userId: who.userId,
    sessionId: who.session,
    aal: 'aal1',
  });
  const asMfa = (who: Account): UserActor => ({
    type: 'user',
    userId: who.userId,
    sessionId: who.session,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'social-worker' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function jwtFor(
    who: Account,
    opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null },
  ): Promise<string> {
    const aal = opts?.aal ?? 'aal1';
    const payload: Record<string, unknown> = {
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal,
      is_anonymous: false,
    };
    if (typeof opts?.mfaAt === 'number') {
      payload.amr = [{ method: 'totp', timestamp: opts.mfaAt }];
    }
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T = Record<string, unknown>>(
    path: string,
    who: Account,
    input: unknown,
    slug = orgA.slug,
    opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null },
  ): Promise<{ status: number; body: T }> {
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await jwtFor(who, opts)}`,
        'content-type': 'application/json',
        'x-ludy-org': slug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const raw = (await res.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: res.status, body: (raw && 'json' in raw ? raw.json : raw) as T };
  }

  async function apiGet(
    path: string,
    bearer?: string,
    targetApp = app,
    ip = '198.51.100.31',
  ): Promise<Response> {
    const headers: Record<string, string> = { 'x-forwarded-for': ip, 'user-agent': 'SocialApiV1Inv/1.0' };
    if (bearer !== undefined) headers.authorization = bearer;
    return targetApp.request(path, { method: 'GET', headers });
  }

  async function apiPostJson(
    path: string,
    body: unknown,
    bearer?: string,
    extraHeaders?: Record<string, string>,
    targetApp = app,
    ip = '198.51.100.31',
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
      'user-agent': 'SocialApiV1Inv/1.0',
      ...extraHeaders,
    };
    if (bearer !== undefined) headers.authorization = bearer;
    return targetApp.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  beforeAll(async () => {
    tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-social-api-v1-'));
    writeFileSync(join(tmpWebDist, 'index.html'), '<!doctype html><html><body>Ludy</body></html>', 'utf8');

    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'sv1-app-pw', ludy_worker: 'sv1-worker-pw' }, dbIds);

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };

    const appUrl = login('ludy_app', 'sv1-app-pw');
    const workerUrl = login('ludy_worker', 'sv1-worker-pw');

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 3 }, dbIds);

    const appDb = createDb(pool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: socialCommands, queries: socialQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: [...kernelCommands, orgPurgeCommand({ store })], queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: socialCommands, queries: socialQueries });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
    });

    const authenticate = createAuthenticator(config, appDb);
    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
    });

    appUnentitled = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => [] },
    });

    appTightRate = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      socialApiV1Limits: {
        ip: new RateLimiter({ perMinute: 100 }),
        keyRead: new RateLimiter({ perMinute: 1 }),
        keyMedia: new RateLimiter({ perMinute: 1 }),
        keyWrite: new RateLimiter({ perMinute: 1 }),
      },
    });

    const smallCapConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
      SOCIAL_VIDEO_MAX_BYTES: '1048576',
      ORG_LIMIT_UPLOAD_MB_PER_DAY: '1',
    });
    appSmallCap = createHttpApp({
      config: smallCapConfig,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
    });

    appStorageCapped = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: {
          coworkers: [],
          quotas: { storageBytes: { soft: 50, hard: 100 } },
        },
      }),
    });

    for (const acc of [owner, adminUser, member, viewer, foreignOwner]) {
      acc.userId = await upsertIdentity(appDb, {
        issuer: ISSUER,
        subject: acc.subject,
        email: acc.email,
        name: acc.email,
      });
    }

    orgA = await createOrg(runtime, asUser(owner), 'Cong ty Social API A');
    orgB = await createOrg(runtime, asUser(foreignOwner), 'Cong ty Social API B');

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgA.orgId, adminUser.userId, member.userId, viewer.userId],
      );

      // Seed active Social channels in Org A and Org B.
      const insertChan = `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
                          VALUES ($1, $2, $3, $4, $5, $6)`;
      await c.query(insertChan, [orgA.orgId, ch.yt, 'youtube', 'yt-acct-1', 'Ken YouTube', owner.userId]);
      await c.query(insertChan, [orgA.orgId, ch.fb, 'facebook_page', 'fb-acct-1', 'Page Facebook', owner.userId]);
      await c.query(insertChan, [orgA.orgId, ch.tiktok, 'tiktok', 'tt-acct-1', 'Kenh TikTok', owner.userId]);
      await c.query(insertChan, [orgA.orgId, ch.fourEyes, 'facebook_page', 'fb-fe-1', 'Page Four-Eyes', owner.userId]);
      await c.query(insertChan, [orgA.orgId, ch.clientApproval, 'facebook_page', 'fb-ca-1', 'Page Client Approval', owner.userId]);
      await c.query(insertChan, [orgA.orgId, ch.twoApprovers, 'facebook_page', 'fb-2a-1', 'Page Two Approvers', owner.userId]);
      await c.query(insertChan, [orgB.orgId, ch.orgBChan, 'facebook_page', 'fb-b-1', 'Org B Page', foreignOwner.userId]);

      // Configure strict channel approval policies on the 3 guarded channels.
      await c.query(
        `INSERT INTO ludy_social.channel_policy (org_id, channel_connection_id, approvals_required, four_eyes, client_approval, updated_by)
         VALUES
           ($1, $2, 1, true, false, $5),
           ($1, $3, 1, false, true, $5),
           ($1, $4, 2, false, false, $5)`,
        [orgA.orgId, ch.fourEyes, ch.clientApproval, ch.twoApprovers, owner.userId],
      );

      // Seed channel sets in Org A and Org B.
      await c.query(
        `INSERT INTO ludy_social.channel_set (org_id, id, name, connection_ids, updated_by)
         VALUES
           ($1, $2, 'Video Launch Set', $3::uuid[], $4),
           ($1, $5, 'Other Channels Set', $6::uuid[], $4),
           ($7, $8, 'Org B Set', $9::uuid[], $10)`,
        [
          orgA.orgId,
          sets.videoSet,
          [ch.yt, ch.fb, ch.tiktok],
          owner.userId,
          sets.otherSet,
          [ch.fourEyes],
          orgB.orgId,
          sets.orgBSet,
          [ch.orgBChan],
          foreignOwner.userId,
        ],
      );
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (tmpWebDist) rmSync(tmpWebDist, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces zero runtime grants on ludy_social.api_key, owner/admin RBAC + MFA step-up on RPCs, and stores zero cleartext secrets', async () => {
    // 1. Zero direct SQL table privileges for runtime login roles.
    await admin(async (c) => {
      const grants = await c.query<{ grantee: string; privilege_type: string }>(
        `SELECT grantee, privilege_type
         FROM information_schema.role_table_grants
         WHERE table_schema = 'ludy_social'
           AND table_name = 'api_key'
           AND grantee IN ('ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'PUBLIC')`,
      );
      expect(grants.rows).toEqual([]);
    });

    // 2. Member and viewer are refused (403) on list/create.
    for (const denied of [member, viewer]) {
      const createRes = await rpc('social/apiKeys/create', denied, { name: 'Denied', scopes: ['social:read'] });
      expect(createRes.status).toBe(403);
      const listRes = await rpc('social/apiKeys/list', denied, {});
      expect(listRes.status).toBe(403);
    }

    // 3. Stale aal2 callers must complete fresh MFA step-up before creating a key.
    const nowS = Math.floor(Date.now() / 1000);
    const staleRes = await rpc<{ code?: string }>(
      'social/apiKeys/create',
      owner,
      { name: 'Stale MFA Key', scopes: ['social:read'] },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS - 600 },
    );
    expect(staleRes.status).toBe(403);
    expect(staleRes.body).toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // 4. Owner and admin mint scoped keys; duplicate active names return 409.
    const createKey = async (
      who: Account,
      name: string,
      scopes: string[],
      extra?: { allowedChannelSetIds?: string[]; slug?: string },
    ) => {
      const res = await rpc<{ apiKey: { id: string; keyPrefix: string; scopes: string[]; allowedChannelSetIds: string[] }; secret: string }>(
        'social/apiKeys/create',
        who,
        { name, scopes, ...(extra?.allowedChannelSetIds ? { allowedChannelSetIds: extra.allowedChannelSetIds } : {}) },
        extra?.slug ?? orgA.slug,
        { aal: 'aal2', mfaAt: nowS },
      );
      expect(res.status).toBe(200);
      expect(res.body.secret).toMatch(/^ludy_sk_[A-Za-z0-9_-]{43}$/);
      expect(res.body.apiKey.keyPrefix).toBe(res.body.secret.slice(0, 16));
      return res.body;
    };

    readSecret = (await createKey(owner, 'Read Only', ['social:read'])).secret;
    mediaSecret = (await createKey(adminUser, 'Media Only', ['social:media'])).secret;
    draftSecret = (await createKey(adminUser, 'Draft Only', ['social:draft'])).secret;
    publishSecret = (await createKey(owner, 'Publish Only', ['social:publish'])).secret;

    const full = await createKey(owner, 'Automation Full', ['social:read', 'social:media', 'social:draft', 'social:publish']);
    fullSecret = full.secret;
    fullKeyId = full.apiKey.id;

    const restricted = await createKey(
      owner,
      'Video Set Scoped',
      ['social:read', 'social:media', 'social:draft', 'social:publish'],
      { allowedChannelSetIds: [sets.videoSet] },
    );
    expect(restricted.apiKey.allowedChannelSetIds).toEqual([sets.videoSet]);
    restrictedSecret = restricted.secret;

    orgBSecret = (await createKey(foreignOwner, 'Org B Key', ['social:read', 'social:media', 'social:draft', 'social:publish'], { slug: orgB.slug })).secret;

    // Duplicate active key name returns 409 SOCIAL_API_KEY_DUPLICATE_NAME.
    const dupRes = await rpc<{ code?: string }>(
      'social/apiKeys/create',
      owner,
      { name: 'Automation Full', scopes: ['social:read'] },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(dupRes.status).toBe(409);
    expect(dupRes.body).toMatchObject({ code: 'SOCIAL_API_KEY_DUPLICATE_NAME' });

    // Cross-org channel set IDs are refused on key creation with 404 CHANNEL_SET_NOT_FOUND.
    const foreignSetRes = await rpc<{ code?: string }>(
      'social/apiKeys/create',
      owner,
      { name: 'Foreign Set Key', scopes: ['social:read'], allowedChannelSetIds: [sets.orgBSet] },
      orgA.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(foreignSetRes.status).toBe(404);
    expect(foreignSetRes.body).toMatchObject({ code: 'CHANNEL_SET_NOT_FOUND' });

    // Zero cleartext secrets in Postgres, audit_event, or idempotency_key.
    await admin(async (c) => {
      const stored = await c.query<{ key_sha256: string }>(
        'SELECT key_sha256 FROM ludy_social.api_key WHERE org_id = $1 AND id = $2',
        [orgA.orgId, fullKeyId],
      );
      expect(stored.rows[0]?.key_sha256).toBe(sha256Hex(fullSecret));

      const auditLeak = await c.query(
        'SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2',
        [orgA.orgId, `%${fullSecret.slice(16)}%`],
      );
      expect(auditLeak.rowCount).toBe(0);

      const idemLeak = await c.query(
        'SELECT 1 FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE $2',
        [orgA.orgId, `%${fullSecret.slice(16)}%`],
      );
      expect(idemLeak.rowCount).toBe(0);
    });

    const listed = await rpc<{ items: Array<{ id: string }> }>('social/apiKeys/list', owner, {});
    expect(listed.status).toBe(200);
    expect(listed.body.items).toHaveLength(6);
    expect(JSON.stringify(listed.body)).not.toContain(fullSecret);
    expect(JSON.stringify(listed.body)).not.toContain(sha256Hex(fullSecret));
  });

  it('rejects query-string tokens, enforces Bearer auth headers, app-off/billing opaque 404, scope separation, and allowed_channel_set_ids', async () => {
    for (const q of ['token', 'api_key', 'apiKey', 'access_token', 'key']) {
      const res = await apiGet(`/api/v1/social/channels?${q}=${fullSecret}`);
      expect(res.status).toBe(400);
      assertNoStoreHeaders(res);
      expect(await res.json()).toMatchObject({ code: 'SOCIAL_QUERY_TOKEN_FORBIDDEN' });
    }

    for (const badAuth of [undefined, 'Basic abc', 'Bearer not_a_ludy_key', `Bearer ludy_sk_${'A'.repeat(43)}`]) {
      const res = await apiGet('/api/v1/social/channels', badAuth);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      assertNoStoreHeaders(res);
    }

    // Unentitled billing -> opaque 404 without bumping last_used_at.
    const unentitled = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`, appUnentitled);
    expect(unentitled.status).toBe(404);
    assertNoStoreHeaders(unentitled);

    // Turning Social app off via kernel.org.set_app -> opaque 404 without bumping last_used_at.
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'social', enabled: false },
      { actor: asMfa(owner), orgId: orgA.orgId },
    );
    try {
      const appOff = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`);
      expect(appOff.status).toBe(404);
      assertNoStoreHeaders(appOff);

      const used = await admin((c) =>
        c.query<{ last_used_at: Date | null }>('SELECT last_used_at FROM ludy_social.api_key WHERE key_sha256 = $1', [sha256Hex(readSecret)]),
      );
      expect(used.rows[0]?.last_used_at).toBeNull();
    } finally {
      await runtime.execute(
        'kernel.org.set_app',
        { module: 'social', enabled: true },
        { actor: asMfa(owner), orgId: orgA.orgId },
      );
    }

    // Scope separation: media/draft/publish keys cannot read channels (403).
    for (const wrongScope of [mediaSecret, draftSecret, publishSecret]) {
      const res = await apiGet('/api/v1/social/channels', `Bearer ${wrongScope}`);
      expect(res.status).toBe(403);
      assertNoStoreHeaders(res);
    }

    // Non-social integrations in ludy_kernel.channel_connection (ads, accounting, developer apps) are excluded by the explicit Social provider allowlist.
    const nonSocialIds = {
      metaAds: randomUUID(),
      accountingMisa: randomUUID(),
      githubApp: randomUUID(),
    };
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES
           ($1, $2, 'meta_ads', 'act_123456', 'Meta Ads Account', $5),
           ($1, $3, 'accounting_misa_amis', 'misa-org-1', 'MISA AMIS', $5),
           ($1, $4, 'github_app', 'gh-inst-1', 'GitHub App', $5)`,
        [orgA.orgId, nonSocialIds.metaAds, nonSocialIds.accountingMisa, nonSocialIds.githubApp, owner.userId],
      );
    });
    try {
      // Unrestricted read key sees all 6 Org A Social channels (never non-social integrations or Org B) and both Org A channel sets.
      const allChannelsRes = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`);
      expect(allChannelsRes.status).toBe(200);
      assertNoStoreHeaders(allChannelsRes);
      const allChannels = (await allChannelsRes.json()) as {
        items: Array<{ id: string; provider: string; fourEyes: boolean; clientApproval: boolean; approvalsRequired: number }>;
      };
      expect(allChannels.items.map((x) => x.id).sort()).toEqual(
        [ch.yt, ch.fb, ch.tiktok, ch.fourEyes, ch.clientApproval, ch.twoApprovers].sort(),
      );
      expect(allChannels.items.map((x) => x.provider)).not.toContain('meta_ads');
      expect(allChannels.items.map((x) => x.provider)).not.toContain('accounting_misa_amis');
      expect(allChannels.items.map((x) => x.provider)).not.toContain('github_app');
      expect(allChannels.items.find((x) => x.id === ch.fourEyes)?.fourEyes).toBe(true);
      expect(allChannels.items.find((x) => x.id === ch.clientApproval)?.clientApproval).toBe(true);
      expect(allChannels.items.find((x) => x.id === ch.twoApprovers)?.approvalsRequired).toBe(2);

      const nonSocialPostRes = await apiPostJson(
        '/api/v1/social/posts',
        { connectionIds: [nonSocialIds.metaAds], body: 'Targeting non-social connection', publishMode: 'draft' },
        `Bearer ${fullSecret}`,
        { 'idempotency-key': 'non-social-channel-1' },
      );
      expect(nonSocialPostRes.status).toBe(404);
      expect(await nonSocialPostRes.json()).toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
    } finally {
      await admin((c) =>
        c.query(
          `DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgA.orgId, [nonSocialIds.metaAds, nonSocialIds.accountingMisa, nonSocialIds.githubApp]],
        ),
      );
    }

    const allSetsRes = await apiGet('/api/v1/social/channel-sets', `Bearer ${readSecret}`);
    expect(allSetsRes.status).toBe(200);
    const allSets = (await allSetsRes.json()) as { items: Array<{ id: string; name: string }> };
    expect(allSets.items.map((x) => x.id).sort()).toEqual([sets.videoSet, sets.otherSet].sort());

    // Restricted key sees ONLY channels and sets inside its allowed_channel_set_ids.
    const scopedChRes = await apiGet('/api/v1/social/channels', `Bearer ${restrictedSecret}`);
    expect(scopedChRes.status).toBe(200);
    const scopedCh = (await scopedChRes.json()) as { items: Array<{ id: string }> };
    expect(scopedCh.items.map((x) => x.id).sort()).toEqual([ch.yt, ch.fb, ch.tiktok].sort());

    const scopedSetsRes = await apiGet('/api/v1/social/channel-sets', `Bearer ${restrictedSecret}`);
    expect(scopedSetsRes.status).toBe(200);
    const scopedSets = (await scopedSetsRes.json()) as { items: Array<{ id: string }> };
    expect(scopedSets.items.map((x) => x.id)).toEqual([sets.videoSet]);
  });

  it('uploads images via multipart and videos via streaming respecting pre-auth, SOCIAL_VIDEO_MAX_BYTES, storage quota, media type, and daily cap', async () => {
    // Unauthenticated chunked multipart request is refused 401 BEFORE bodyLimit buffers any bytes.
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('--boundary\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\nhello\r\n--boundary--\r\n'));
        controller.close();
      },
    });
    const unauthChunkedRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=boundary',
        'transfer-encoding': 'chunked',
        'x-forwarded-for': '198.51.100.40',
      },
      body: chunkedStream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect(unauthChunkedRes.status).toBe(401);
    expect(unauthChunkedRes.headers.get('www-authenticate')).toBe('Bearer');

    // Missing social:media scope -> 403.
    const pngBytes = makePng(640, 360, 7);
    const noScopeForm = new FormData();
    noScopeForm.set('file', new File([pngBytes], 'thumb.png', { type: 'image/png' }));
    const noScopeRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${readSecret}`, 'x-forwarded-for': '198.51.100.40' },
      body: noScopeForm,
    });
    expect(noScopeRes.status).toBe(403);

    // Multipart PNG upload -> 201, duplicate upload -> 200 with same fileId.
    const form1 = new FormData();
    form1.set('file', new File([pngBytes], 'cover.png', { type: 'image/png' }));
    const img1Res = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${mediaSecret}`, 'x-forwarded-for': '198.51.100.40' },
      body: form1,
    });
    expect(img1Res.status).toBe(201);
    assertNoStoreHeaders(img1Res);
    const img1 = (await img1Res.json()) as { fileId: string; mime: string; width: number; height: number; duplicate: boolean };
    expect(img1.mime).toBe('image/png');
    expect(img1.width).toBe(640);
    expect(img1.height).toBe(360);
    expect(img1.duplicate).toBe(false);

    const form2 = new FormData();
    form2.set('file', new File([pngBytes], 'cover-dup.png', { type: 'image/png' }));
    const img2Res = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${mediaSecret}`, 'x-forwarded-for': '198.51.100.40' },
      body: form2,
    });
    expect(img2Res.status).toBe(200);
    const img2 = (await img2Res.json()) as { fileId: string; duplicate: boolean };
    expect(img2.fileId).toBe(img1.fileId);
    expect(img2.duplicate).toBe(true);

    // Streaming raw video/mp4 upload -> 201 with durationMs.
    const mp4Bytes = makeMp4(22_500, 320, 'a');
    const vidRes = await app.request('/api/v1/social/media?filename=launch.mp4', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mediaSecret}`,
        'content-type': 'video/mp4',
        'content-length': String(mp4Bytes.byteLength),
        'x-forwarded-for': '198.51.100.40',
      },
      body: mp4Bytes,
    });
    expect(vidRes.status).toBe(201);
    const vid = (await vidRes.json()) as { fileId: string; mime: string; durationMs: number; duplicate: boolean };
    expect(vid.mime).toBe('video/mp4');
    expect(vid.durationMs).toBe(22_500);
    expect(vid.duplicate).toBe(false);

    // Reject non-image/non-video payload (PDF disguised as image/png) -> 415.
    const pdfForm = new FormData();
    pdfForm.set('file', new File([Buffer.from('%PDF-1.4\n%%EOF\n')], 'fake.png', { type: 'image/png' }));
    const badTypeRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${mediaSecret}`, 'x-forwarded-for': '198.51.100.40' },
      body: pdfForm,
    });
    expect(badTypeRes.status).toBe(415);

    // Reject video exceeding SOCIAL_VIDEO_MAX_BYTES (1 MiB test cap) -> 413 TOO_LARGE.
    const bigMp4 = makeMp4(10_000, 1_100_000, 'b');
    const tooBigRes = await appSmallCap.request('/api/v1/social/media?filename=big.mp4', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mediaSecret}`,
        'content-type': 'video/mp4',
        'content-length': String(bigMp4.byteLength),
        'x-forwarded-for': '198.51.100.41',
      },
      body: bigMp4,
    });
    expect(tooBigRes.status).toBe(413);
    expect(await tooBigRes.json()).toMatchObject({ code: 'TOO_LARGE' });

    // Commercial storageBytes hard quota is enforced -> 403 QUOTA_EXCEEDED.
    const quotaPng = makePng(64, 64, 55);
    const storageQuotaForm = new FormData();
    storageQuotaForm.set('file', new File([quotaPng], 'over-storage.png', { type: 'image/png' }));
    const storageQuotaRes = await appStorageCapped.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${mediaSecret}`, 'x-forwarded-for': '198.51.100.42' },
      body: storageQuotaForm,
    });
    expect(storageQuotaRes.status).toBe(403);
    expect(await storageQuotaRes.json()).toMatchObject({ code: 'QUOTA_EXCEEDED' });

    // Collision with an existing non-social file in the same org -> 409 FILE_IS_DOCUMENT.
    const docPng = makePng(320, 180, 99);
    const docSha = sha256Hex(docPng);
    const docKey = fileKey(orgA.orgId, docSha);
    const docGen = await store.put(docKey, docPng);
    await runtime.execute(
      'kernel.file.ingest',
      {
        filename: 'invoice-scan.png',
        contentType: 'image/png',
        sizeBytes: docPng.byteLength,
        sha256: docSha,
        storageKey: docKey,
        generation: docGen,
        source: 'upload',
      },
      { actor: asUser(owner), orgId: orgA.orgId },
    );
    const docForm = new FormData();
    docForm.set('file', new File([docPng], 'collision.png', { type: 'image/png' }));
    const collisionRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${mediaSecret}`, 'x-forwarded-for': '198.51.100.40' },
      body: docForm,
    });
    expect(collisionRes.status).toBe(409);
    expect(await collisionRes.json()).toMatchObject({ code: 'FILE_IS_DOCUMENT' });

    // Exceeding 24h org upload quota -> 429 UPLOAD_LIMIT_REACHED.
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.org_usage (org_id, metric, amount) VALUES ($1, 'upload_bytes', 1048576)`, [orgA.orgId]),
    );
    try {
      const tinyMp4 = makeMp4(5_000, 64, 'q');
      const quotaRes = await appSmallCap.request('/api/v1/social/media?filename=quota.mp4', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mediaSecret}`,
          'content-type': 'video/mp4',
          'content-length': String(tinyMp4.byteLength),
          'x-forwarded-for': '198.51.100.41',
        },
        body: tinyMp4,
      });
      expect(quotaRes.status).toBe(429);
      expect(await quotaRes.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
    } finally {
      await admin((c) => c.query(`DELETE FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'upload_bytes'`, [orgA.orgId]));
    }
  });

  it('creates draft/scheduled/immediate posts with coverFileId mapping, approval-policy 403 guards, idempotency, cross-org isolation, and publish.begin parity', async () => {
    // Upload a fresh video and cover image via /api/v1/social/media.
    const coverBytes = makePng(1280, 720, 12);
    const coverForm = new FormData();
    coverForm.set('file', new File([coverBytes], 'yt-cover.png', { type: 'image/png' }));
    const coverRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${fullSecret}`, 'x-forwarded-for': '198.51.100.50' },
      body: coverForm,
    });
    expect(coverRes.status).toBe(201);
    const cover = (await coverRes.json()) as { fileId: string };

    const videoBytes = makeMp4(30_000, 400, 'p');
    const videoRes = await app.request('/api/v1/social/media?filename=promo.mp4', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullSecret}`,
        'content-type': 'video/mp4',
        'content-length': String(videoBytes.byteLength),
        'x-forwarded-for': '198.51.100.50',
      },
      body: videoBytes,
    });
    expect(videoRes.status).toBe(201);
    const video = (await videoRes.json()) as { fileId: string };

    // 1. Scope separation: draft-only key cannot schedule/immediate; publish-only key cannot draft.
    const draftCantPublish = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Hello', publishMode: 'immediate' },
      `Bearer ${draftSecret}`,
      { 'idempotency-key': 'scope-check-1' },
    );
    expect(draftCantPublish.status).toBe(403);

    const publishCantDraft = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Hello', publishMode: 'draft' },
      `Bearer ${publishSecret}`,
      { 'idempotency-key': 'scope-check-2' },
    );
    expect(publishCantDraft.status).toBe(403);

    // 2. Strict 403 SOCIAL_APPROVAL_POLICY_BLOCKED on fourEyes, clientApproval, and approvalsRequired > 1 for schedule/immediate.
    for (const guardedConn of [ch.fourEyes, ch.clientApproval, ch.twoApprovers]) {
      const blocked = await apiPostJson(
        '/api/v1/social/posts',
        { connectionIds: [guardedConn], body: 'Direct publish attempt', publishMode: 'immediate' },
        `Bearer ${fullSecret}`,
        { 'idempotency-key': `blocked-${guardedConn}` },
      );
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({ code: 'SOCIAL_APPROVAL_POLICY_BLOCKED' });

      // Draft creation is STILL permitted on approval-guarded channels (requires human approval in Ludy before publish).
      const draftOk = await apiPostJson(
        '/api/v1/social/posts',
        { connectionIds: [guardedConn], body: 'Draft for human approval', publishMode: 'draft' },
        `Bearer ${draftSecret}`,
        { 'idempotency-key': `draft-ok-${guardedConn}` },
      );
      expect(draftOk.status).toBe(201);
      const draftBody = (await draftOk.json()) as { postId: string; status: string; variants: Array<{ status: string }> };
      expect(draftBody.status).toBe('draft');
      expect(draftBody.variants[0]?.status).toBe('draft');
    }

    // 3. Restricted key cannot target channels or sets outside allowed_channel_set_ids (403).
    const forbiddenSet = await apiPostJson(
      '/api/v1/social/posts',
      { channelSetId: sets.otherSet, body: 'Out of scope set', publishMode: 'draft' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'restricted-set-1' },
    );
    expect(forbiddenSet.status).toBe(403);
    expect(await forbiddenSet.json()).toMatchObject({ code: 'CHANNEL_SET_NOT_ALLOWED' });

    const forbiddenChan = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fourEyes], body: 'Out of scope chan', publishMode: 'draft' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'restricted-chan-1' },
    );
    expect(forbiddenChan.status).toBe(403);
    expect(await forbiddenChan.json()).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });

    // 4. Multi-channel video post with coverFileId via channelSetId (YouTube + Facebook Page + TikTok):
    //    maps coverFileId -> settings.cover = { fileId } on YouTube & Facebook Page, and safely skips TikTok!
    const multiPayload = {
      channelSetId: sets.videoSet,
      title: 'Product Launch Video',
      body: 'Launching our new release across video channels!',
      mediaFileIds: [video.fileId],
      coverFileId: cover.fileId,
      publishMode: 'immediate',
      perProviderSettings: {
        tiktok: { privacyLevel: 'PUBLIC_TO_EVERYONE' },
      },
    };
    const createdRes = await apiPostJson(
      '/api/v1/social/posts',
      multiPayload,
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'launch-video-1' },
    );
    expect(createdRes.status).toBe(201);
    assertNoStoreHeaders(createdRes);
    const created = (await createdRes.json()) as {
      postId: string;
      status: string;
      variants: Array<{ variantId: string; connectionId: string; provider: string; status: string }>;
    };
    expect(created.status).toBe('scheduled');
    expect(created.variants).toHaveLength(3);
    expect(created.variants.every((v) => v.status === 'scheduled')).toBe(true);

    // Verify per-provider cover mapping in Postgres!
    await admin(async (c) => {
      const rows = await c.query<{ provider: string; settings: Record<string, unknown> }>(
        'SELECT provider, settings FROM ludy_social.post_variant WHERE org_id = $1 AND post_id = $2',
        [orgA.orgId, created.postId],
      );
      const byProvider = new Map(rows.rows.map((r) => [r.provider, r.settings]));
      expect(byProvider.get('youtube')?.cover).toEqual({ fileId: cover.fileId.toLowerCase() });
      expect(byProvider.get('facebook_page')?.cover).toEqual({ fileId: cover.fileId.toLowerCase() });
      expect(byProvider.get('tiktok')?.cover).toBeUndefined();
    });

    // 5. Idempotency replay (200) and conflict on different payload (409 IDEMPOTENCY_CONFLICT).
    const replayRes = await apiPostJson(
      '/api/v1/social/posts',
      multiPayload,
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'launch-video-1' },
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual(created);

    const conflictRes = await apiPostJson(
      '/api/v1/social/posts',
      { ...multiPayload, body: 'Mutated body with same idempotency key' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'launch-video-1' },
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    // 6. Verify social.publish.begin accepts the API-created variant & approval cleanly!
    const ytVariant = created.variants.find((v) => v.provider === 'youtube')!;
    const beginOut = await workerRuntime.execute<{ action: string; reason?: string }>(
      'social.publish.begin',
      { variantId: ytVariant.variantId, provider: 'youtube', safety: 'safe' },
      { actor: asSystem, orgId: orgA.orgId },
    );
    expect(beginOut.action).toBe('call');

    // 7. GET /api/v1/social/posts/:id returns post & variant status; foreign Org B key gets 404.
    const getRes = await apiGet(`/api/v1/social/posts/${created.postId}`, `Bearer ${restrictedSecret}`);
    expect(getRes.status).toBe(200);
    assertNoStoreHeaders(getRes);
    const getBody = (await getRes.json()) as {
      post: { postId: string; status: string; variants: Array<{ variantId: string; status: string }> };
    };
    expect(getBody.post.postId).toBe(created.postId);
    expect(getBody.post.variants.find((v) => v.variantId === ytVariant.variantId)?.status).toBe('publishing');

    const crossOrgGet = await apiGet(`/api/v1/social/posts/${created.postId}`, `Bearer ${orgBSecret}`);
    expect(crossOrgGet.status).toBe(404);

    // Cross-org target channel, media, or cover in POST /posts is refused with 404.
    const crossOrgPost = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.yt], body: 'Org B targeting Org A channel', publishMode: 'draft' },
      `Bearer ${orgBSecret}`,
      { 'idempotency-key': 'cross-org-1' },
    );
    expect(crossOrgPost.status).toBe(404);

    const crossOrgMediaPost = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.orgBChan], body: 'Org B targeting Org A media', mediaFileIds: [video.fileId], publishMode: 'draft' },
      `Bearer ${orgBSecret}`,
      { 'idempotency-key': 'cross-org-media-1' },
    );
    expect(crossOrgMediaPost.status).toBe(404);
    expect(await crossOrgMediaPost.json()).toMatchObject({ code: 'MEDIA_NOT_FOUND' });

    const crossOrgCoverPost = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.orgBChan], body: 'Org B targeting Org A cover', coverFileId: cover.fileId, publishMode: 'draft' },
      `Bearer ${orgBSecret}`,
      { 'idempotency-key': 'cross-org-cover-1' },
    );
    expect(crossOrgCoverPost.status).toBe(404);
    expect(await crossOrgCoverPost.json()).toMatchObject({ code: 'MEDIA_NOT_FOUND' });

    // Unknown or non-target perProviderSettings keys are refused with 422 VALIDATION instead of being silently ignored.
    const badProviderKey = await apiPostJson(
      '/api/v1/social/posts',
      {
        connectionIds: [ch.fb],
        body: 'Wrong provider settings key',
        publishMode: 'draft',
        perProviderSettings: { facebook: { postType: 'reel' } },
      },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'bad-provider-key-1' },
    );
    expect(badProviderKey.status).toBe(422);

    const unmatchedProviderKey = await apiPostJson(
      '/api/v1/social/posts',
      {
        connectionIds: [ch.fb],
        body: 'Provider settings not matching target channel',
        publishMode: 'draft',
        perProviderSettings: { youtube: { visibility: 'unlisted' } },
      },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'unmatched-provider-key-1' },
    );
    expect(unmatchedProviderKey.status).toBe(422);

    // Oversized perProviderSettings (> 16 KB) is refused cleanly with 422 VALIDATION before hitting Postgres check constraints.
    const oversizedSettings = await apiPostJson(
      '/api/v1/social/posts',
      {
        connectionIds: [ch.fb],
        body: 'Oversized settings payload',
        publishMode: 'draft',
        perProviderSettings: { facebook_page: { extra: 'x'.repeat(17_000) } },
      },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'oversized-provider-settings-1' },
    );
    expect(oversizedSettings.status).toBe(422);
    expect(await oversizedSettings.json()).toMatchObject({ code: 'VALIDATION' });

    // Restricted key gets 404 on a post whose variants are all outside allowed_channel_set_ids,
    // 404 MEDIA_NOT_FOUND when referencing media attached only to an out-of-scope variant (via post_media or variant cover settings),
    // while unattached library media remains usable.
    const unattachedImgBytes = makePng(180, 180, 71);
    const unattachedImgForm = new FormData();
    unattachedImgForm.set('file', new File([unattachedImgBytes], 'unattached-library.png', { type: 'image/png' }));
    const unattachedImgRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${fullSecret}`, 'x-forwarded-for': '198.51.100.50' },
      body: unattachedImgForm,
    });
    expect(unattachedImgRes.status).toBe(201);
    const unattachedImg = (await unattachedImgRes.json()) as { fileId: string };

    const restrictedUnattachedOk = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Using unattached library media', mediaFileIds: [unattachedImg.fileId], publishMode: 'draft' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'restricted-unattached-media-ok' },
    );
    expect(restrictedUnattachedOk.status).toBe(201);

    const hiddenImgBytes = makePng(200, 200, 77);
    const hiddenImgForm = new FormData();
    hiddenImgForm.set('file', new File([hiddenImgBytes], 'outside-only.png', { type: 'image/png' }));
    const hiddenImgRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${fullSecret}`, 'x-forwarded-for': '198.51.100.50' },
      body: hiddenImgForm,
    });
    expect(hiddenImgRes.status).toBe(201);
    const hiddenImg = (await hiddenImgRes.json()) as { fileId: string };

    const outsideDraft = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fourEyes], body: 'Outside restricted set', mediaFileIds: [hiddenImg.fileId], publishMode: 'draft' },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'outside-restricted-post' },
    );
    expect(outsideDraft.status).toBe(201);
    const outsidePostId = ((await outsideDraft.json()) as { postId: string }).postId;
    const restrictedReadOutside = await apiGet(`/api/v1/social/posts/${outsidePostId}`, `Bearer ${restrictedSecret}`);
    expect(restrictedReadOutside.status).toBe(404);

    const restrictedHiddenMedia = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Trying to reuse out-of-scope media', mediaFileIds: [hiddenImg.fileId], publishMode: 'draft' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'restricted-hidden-media-1' },
    );
    expect(restrictedHiddenMedia.status).toBe(404);
    expect(await restrictedHiddenMedia.json()).toMatchObject({ code: 'MEDIA_NOT_FOUND' });

    // Out-of-scope cover image attached via post_variant.settings.cover.fileId is also hidden from restricted keys.
    const hiddenCoverBytes = makePng(240, 240, 81);
    const hiddenCoverForm = new FormData();
    hiddenCoverForm.set('file', new File([hiddenCoverBytes], 'outside-cover.png', { type: 'image/png' }));
    const hiddenCoverRes = await app.request('/api/v1/social/media', {
      method: 'POST',
      headers: { authorization: `Bearer ${fullSecret}`, 'x-forwarded-for': '198.51.100.50' },
      body: hiddenCoverForm,
    });
    expect(hiddenCoverRes.status).toBe(201);
    const hiddenCover = (await hiddenCoverRes.json()) as { fileId: string };

    await admin((c) =>
      c.query(
        `UPDATE ludy_social.post_variant
         SET settings = jsonb_set(settings, '{cover}', jsonb_build_object('fileId', $3::text), true)
         WHERE org_id = $1 AND post_id = $2`,
        [orgA.orgId, outsidePostId, hiddenCover.fileId],
      ),
    );
    const restrictedHiddenCover = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Trying to reuse out-of-scope cover', mediaFileIds: [hiddenCover.fileId], publishMode: 'draft' },
      `Bearer ${restrictedSecret}`,
      { 'idempotency-key': 'restricted-hidden-cover-1' },
    );
    expect(restrictedHiddenCover.status).toBe(404);
    expect(await restrictedHiddenCover.json()).toMatchObject({ code: 'MEDIA_NOT_FOUND' });

    // 8. Invalid IANA timeZone -> 422; mandatory review checklist blocks direct publish (403) while allowing drafts;
    //    scheduled future post works with social:publish and idempotently replays even after scheduledAt passes.
    const badTzRes = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Bad timezone', timeZone: 'Not/A_Zone', publishMode: 'draft' },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'bad-tz-1' },
    );
    expect(badTzRes.status).toBe(422);

    // Block-level banned words inside perProviderSettings.<provider>.linkCard.title or .description are refused (422 BANNED_WORDS) on immediate and schedule.
    const bskyConnId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'bluesky', 'did:plc:socialapiv1', 'Bluesky Test', $3)`,
        [orgA.orgId, bskyConnId, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_social.banned_word (org_id, phrase, normalized, level, created_by)
         VALUES ($1, 'forbiddenphrase', 'forbiddenphrase', 'block', $2)`,
        [orgA.orgId, owner.userId],
      );
    });
    try {
      const linkCardTitleBlocked = await apiPostJson(
        '/api/v1/social/posts',
        {
          connectionIds: [bskyConnId],
          body: 'Clean body text',
          linkUrl: 'https://example.com/article',
          publishMode: 'immediate',
          perProviderSettings: {
            bluesky: {
              linkCard: {
                title: 'Contains forbiddenphrase in card title',
                description: 'Clean description',
              },
            },
          },
        },
        `Bearer ${fullSecret}`,
        { 'idempotency-key': 'banned-linkcard-title' },
      );
      expect(linkCardTitleBlocked.status).toBe(422);
      expect(await linkCardTitleBlocked.json()).toMatchObject({ code: 'BANNED_WORDS' });

      const linkCardDescBlocked = await apiPostJson(
        '/api/v1/social/posts',
        {
          connectionIds: [bskyConnId],
          body: 'Clean body text',
          linkUrl: 'https://example.com/article',
          publishMode: 'schedule',
          scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
          perProviderSettings: {
            bluesky: {
              linkCard: {
                title: 'Clean title',
                description: 'Contains forbiddenphrase in card description',
              },
            },
          },
        },
        `Bearer ${fullSecret}`,
        { 'idempotency-key': 'banned-linkcard-desc' },
      );
      expect(linkCardDescBlocked.status).toBe(422);
      expect(await linkCardDescBlocked.json()).toMatchObject({ code: 'BANNED_WORDS' });

      // Malformed linkCard carrying thumbFileId is refused on publishMode: 'draft' with 422 LINK_CARD_INVALID.
      const malformedLinkCardThumbDraft = await apiPostJson(
        '/api/v1/social/posts',
        {
          connectionIds: [bskyConnId],
          body: 'Draft smuggling thumbFileId',
          linkUrl: 'https://example.com/article',
          publishMode: 'draft',
          perProviderSettings: {
            bluesky: {
              linkCard: {
                title: '',
                thumbFileId: randomUUID(),
              },
            },
          },
        },
        `Bearer ${draftSecret}`,
        { 'idempotency-key': 'malformed-linkcard-thumb-draft' },
      );
      expect(malformedLinkCardThumbDraft.status).toBe(422);
      expect(await malformedLinkCardThumbDraft.json()).toMatchObject({ code: 'LINK_CARD_INVALID' });
    } finally {
      await admin(async (c) => {
        await c.query(`DELETE FROM ludy_social.banned_word WHERE org_id = $1 AND normalized = 'forbiddenphrase'`, [orgA.orgId]);
        await c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgA.orgId, bskyConnId]);
      });
    }

    // Channel with a mandatory review checklist item blocks direct schedule/immediate (403 SOCIAL_APPROVAL_POLICY_BLOCKED), while drafts succeed.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.review_check (org_id, channel_connection_id, position, label, created_by)
         VALUES ($1, $2, 0, 'Verify brand disclaimer', $3)`,
        [orgA.orgId, ch.fb, owner.userId],
      ),
    );
    try {
      const checklistBlocked = await apiPostJson(
        '/api/v1/social/posts',
        { connectionIds: [ch.fb], body: 'Checklist bypass attempt', publishMode: 'immediate' },
        `Bearer ${fullSecret}`,
        { 'idempotency-key': 'checklist-block-1' },
      );
      expect(checklistBlocked.status).toBe(403);
      expect(await checklistBlocked.json()).toMatchObject({ code: 'SOCIAL_APPROVAL_POLICY_BLOCKED' });

      const checklistDraft = await apiPostJson(
        '/api/v1/social/posts',
        { connectionIds: [ch.fb], body: 'Checklist draft ok', publishMode: 'draft' },
        `Bearer ${draftSecret}`,
        { 'idempotency-key': 'checklist-draft-1' },
      );
      expect(checklistDraft.status).toBe(201);
    } finally {
      await admin((c) =>
        c.query(`DELETE FROM ludy_social.review_check WHERE org_id = $1 AND channel_connection_id = $2`, [orgA.orgId, ch.fb]),
      );
    }

    const pastRes = await apiPostJson(
      '/api/v1/social/posts',
      { connectionIds: [ch.fb], body: 'Past schedule', publishMode: 'schedule', scheduledAt: new Date(Date.now() - 60_000).toISOString() },
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'sched-past' },
    );
    expect(pastRes.status).toBe(422);
    expect(await pastRes.json()).toMatchObject({ code: 'SCHEDULE_IN_PAST' });

    const futureIso = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const schedPayload = { connectionIds: [ch.fb], body: 'Future scheduled post', publishMode: 'schedule', scheduledAt: futureIso };
    const schedRes = await apiPostJson(
      '/api/v1/social/posts',
      schedPayload,
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'sched-future' },
    );
    expect(schedRes.status).toBe(201);
    const schedBody = (await schedRes.json()) as { postId: string; status: string };
    expect(schedBody.status).toBe('scheduled');

    // Idempotent retry of a scheduled post whose scheduledAt is now in the past still replays 200 (never 422 SCHEDULE_IN_PAST).
    const pastReplayIso = new Date(Date.now() - 10_000).toISOString();
    const pastReplayPayload = { connectionIds: [ch.fb], body: 'Retry after schedule passed', publishMode: 'schedule', scheduledAt: pastReplayIso };
    const pastReqHash = sha256Hex(
      JSON.stringify({
        body: pastReplayPayload.body,
        channelSetId: null,
        connectionIds: pastReplayPayload.connectionIds,
        coverFileId: null,
        linkUrl: null,
        mediaFileIds: null,
        perProviderSettings: null,
        publishMode: pastReplayPayload.publishMode,
        scheduledAt: pastReplayPayload.scheduledAt,
        timeZone: null,
        title: null,
      }),
    );
    const cachedReply = { postId: schedBody.postId, status: 'scheduled', variants: [] };
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
         VALUES ($1, $2, 'sched-retry-after-due', 'social.api_v1.post.create', $3, $4::jsonb, now())`,
        [orgA.orgId, `social_api_key:${fullKeyId}`, pastReqHash, JSON.stringify(cachedReply)],
      ),
    );
    const pastReplayRes = await apiPostJson(
      '/api/v1/social/posts',
      pastReplayPayload,
      `Bearer ${fullSecret}`,
      { 'idempotency-key': 'sched-retry-after-due' },
    );
    expect(pastReplayRes.status).toBe(200);
    expect(await pastReplayRes.json()).toEqual(cachedReply);
  });

  it('enforces per-key rate limits, immediate revocation and expiry cutoffs, and cleans up ludy_social.api_key in org_purge', async () => {
    // Per-key rate limiter returns 429 RATE_LIMITED + Retry-After on second call within 1 minute.
    const r1 = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`, appTightRate, '198.51.100.70');
    expect(r1.status).toBe(200);
    const r2 = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`, appTightRate, '198.51.100.70');
    expect(r2.status).toBe(429);
    expect(r2.headers.get('retry-after')).toBeTruthy();
    expect(await r2.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // Revoking fullKeyId via RPC cuts access immediately (even without fresh MFA).
    const revRes = await rpc('social/apiKeys/revoke', owner, { apiKeyId: fullKeyId });
    expect(revRes.status).toBe(200);
    const afterRevoke = await apiGet('/api/v1/social/channels', `Bearer ${fullSecret}`);
    expect(afterRevoke.status).toBe(401);

    // Expiring readSecret cuts access immediately.
    await admin((c) =>
      c.query(`UPDATE ludy_social.api_key SET expires_at = now() - interval '1 minute' WHERE key_sha256 = $1`, [
        sha256Hex(readSecret),
      ]),
    );
    const afterExpire = await apiGet('/api/v1/social/channels', `Bearer ${readSecret}`);
    expect(afterExpire.status).toBe(401);

    // Verify ludy_kernel.org_purge cleanly removes ludy_social.api_key rows.
    const purgeTarget = await createOrg(runtime, asUser(owner), 'Cong ty Purge Social API Key');
    const nowS = Math.floor(Date.now() / 1000);
    const purgeKeyRes = await rpc<{ apiKey: { id: string } }>(
      'social/apiKeys/create',
      owner,
      { name: 'Purge Test Key', scopes: ['social:read'] },
      purgeTarget.slug,
      { aal: 'aal2', mfaAt: nowS },
    );
    expect(purgeKeyRes.status).toBe(200);

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [purgeTarget.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          purgeTarget.orgId,
          new Date(Date.now() - 40 * dayMs),
          owner.userId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: workerRuntime, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [purgeTarget.orgId, '--reason', 'Owner offboarded social api key test org'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);

    const remaining = await admin(async (c) =>
      Number(
        (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_social.api_key WHERE org_id = $1', [purgeTarget.orgId]))
          .rows[0]!.n,
      ),
    );
    expect(remaining).toBe(0);
  });
});
