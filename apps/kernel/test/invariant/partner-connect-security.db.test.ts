// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #11699, Refs #11267, ADR-0070): Accounting Partner Connect security invariants.
// Proves ES256 audience isolation (/partner/v1 vs /mcp vs /api), mixed-scope & missing-baseline-scope refusal,
// fail-closed partner consent, expires_at enforcement, 1-click instant revoke, cross-tenant RLS isolation,
// and append-only immutability on ludy_finance.partner_access_audit.
// Self-contained under test/invariant/: imports only code under test and local ./fixtures/*.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { financeQueries } from '@ludy/mod-finance';
import { BlobNotFoundError, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createOauthServer, type OauthServer } from '../../src/oauth-server.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-partner-inv-secret-0123456789-ab';
const ISSUER = 'ludy-auth-partner-inv';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly storage = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array): Promise<string> {
    this.storage.set(key, new Uint8Array(bytes));
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string): Promise<Uint8Array> {
    const bytes = this.storage.get(key);
    if (!bytes) throw new BlobNotFoundError(key);
    return bytes;
  }
  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    return (await this.get(key)).subarray(start, end + 1);
  }
  async delete(key: string): Promise<void> {
    this.storage.delete(key);
  }
}

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

suite('Accounting Partner Connect security invariants (#11699, ADR-0070)', () => {
  const dbName = `ludy_test_partner_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let server: Server;
  let base = '';
  let mcpResource = '';
  let partnerResource = '';
  let sharedRuntime: Runtime;
  let sharedOauth: OauthServer;
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  let orgA = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function jwt(name: string) {
    let who = accounts.get(name);
    if (!who) {
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@partner-inv.test`, session: randomUUID() };
      accounts.set(name, who);
    }
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      is_anonymous: false,
      aal: 'aal2',
      amr: [{ method: 'totp', timestamp: now }],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  const asBrowser = async (name: string, org: string | null = orgA.slug) => ({
    authorization: `Bearer ${await jwt(name)}`,
    'content-type': 'application/json',
    ...(org ? { 'x-ludy-org': org } : {}),
  });

  async function rpc(path: string, headers: Record<string, string>, input: unknown) {
    const response = await fetch(`${base}/api/rpc/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json()) as { json?: Record<string, unknown> };
    return { status: response.status, body: (body.json ?? body) as Record<string, unknown> };
  }

  const cookiesOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

  async function register(name = 'Invariant Partner Client', redirect = 'http://127.0.0.1:39997/callback') {
    const response = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [redirect],
        application_type: 'native',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, redirect };
  }

  async function authorize(clientId: string, redirect: string, verifier: string, scope: string | null, targetResource: string) {
    const url = new URL(`${base}/oauth/authorize`);
    const params: Record<string, string> = {
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      resource: targetResource,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: 'st-inv-1',
    };
    if (scope !== null) params.scope = scope;
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, { redirect: 'manual' });
    return { status: response.status, location: response.headers.get('location') ?? '', cookie: cookiesOf(response) };
  }

  async function exchangeCode(clientId: string, redirect: string, verifier: string, code: string, targetResource: string) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
        client_id: clientId,
        resource: targetResource,
      }).toString(),
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  }

  async function refreshToken(clientId: string, refresh: string, targetResource: string) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refresh,
        client_id: clientId,
        resource: targetResource,
      }).toString(),
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  }

  async function connectPartner(owner = 'ownerA', orgId = orgA.orgId, duration: '30d' | 'continuous' = '30d') {
    const reg = await register();
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read finance:partner:dossier', partnerResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser(owner, null)), cookie: started.cookie };
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId,
        partnerScopes: ['finance:partner:read'],
        duration,
      }),
    });
    const consentBody = (await consentRes.json()) as { redirectTo?: string };
    expect(consentRes.status, JSON.stringify(consentBody)).toBe(200);
    const resumed = await fetch(String(consentBody.redirectTo), {
      redirect: 'manual',
      headers: { cookie: `${started.cookie}; ${cookiesOf(consentRes)}` },
    });
    const code = new URL(resumed.headers.get('location') ?? 'http://none/', base).searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(0);
    const tok = await exchangeCode(clientId, reg.redirect, verifier, code, partnerResource);
    expect(tok.status).toBe(200);
    return { clientId, access: String(tok.body.access_token), refresh: String(tok.body.refresh_token) };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const dbBase = new URL(ADMIN as string);
    dbBase.pathname = `/${dbName}`;
    adminUrl = dbBase.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
    const db = createDb(pool);
    const port = await freePort();
    base = `http://localhost:${port}`;
    mcpResource = `${base}/mcp`;
    partnerResource = `${base}/partner/v1`;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'partner-inv-key-1', alg: 'ES256', use: 'sig' };
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: base,
      OAUTH_SERVER: 'on',
      OAUTH_JWKS: JSON.stringify({ keys: [jwk] }),
      OAUTH_COOKIE_KEYS: 'partner-inv-cookie-0123456789-abcdefghij',
      MCP_GRANT_PER_MINUTE: '60',
      OAUTH_REGISTER_PER_MINUTE: '1000',
      OAUTH_REGISTER_GLOBAL_PER_MINUTE: '1000',
      MCP_ALLOWED_ORIGINS: 'https://allowed.example.com',
      ACCOUNTING_PARTNER_DIRECTORY_JSON: JSON.stringify({
        version: 1,
        partners: [
          {
            id: 'verified-inv-cpa',
            name: 'Verified Invariant CPA',
            tagline: 'Invariant directory partner fixture',
            description: 'Self-contained directory entry for directoryPartnerId spoof invariant test.',
            logoUrl: 'https://cdn.example.com/partners/verified-inv-cpa.svg',
            websiteUrl: 'https://partner.example.com',
            privacyUrl: 'https://partner.example.com/privacy',
            supportUrl: 'https://partner.example.com/support',
            oauthClientId: 'inv-registered-partner-client',
            authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
            localizationPacks: ['vn'],
            countryCodes: ['VN'],
            recommendedScopes: ['finance:partner:read'],
            defaultDuration: '30d',
            recommended: false,
          },
        ],
      }),
    });
    const runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    sharedRuntime = runtime;
    const oauth = await createOauthServer(config, (fn) => runtime.orgless(fn));
    sharedOauth = oauth;
    const app = createHttpApp({
      config,
      oauth,
      runtime,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
    server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }) as unknown as Server;
    await new Promise((resolve) => setTimeout(resolve, 100));

    const createdA = await rpc('org/create', await asBrowser('ownerA', null), {
      name: `Partner Inv Org A ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdA.status).toBe(200);
    orgA = { slug: String(createdA.body.slug), orgId: String(createdA.body.orgId) };

    const createdB = await rpc('org/create', await asBrowser('ownerB', null), {
      name: `Partner Inv Org B ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdB.status).toBe(200);
    orgB = { slug: String(createdB.body.slug), orgId: String(createdB.body.orgId) };
  }, 120_000);

  afterAll(async () => {
    server?.close();
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('rejects mixed MCP + Partner scopes, cross-resource scopes, empty scope, and invalid resource', async () => {
    const reg = await register('Scope Boundary Probe');
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');

    for (const [scope, target, expectedError] of [
      ['ludy.read finance:partner:read', partnerResource, 'invalid_scope'],
      ['finance:partner:read', mcpResource, 'invalid_scope'],
      ['ludy.read', partnerResource, 'invalid_scope'],
      ['finance:partner:dossier', partnerResource, 'invalid_scope'],
      [null, partnerResource, 'invalid_scope'],
      ['finance:partner:read', `${base}/api`, 'invalid_target'],
    ] as const) {
      const res = await authorize(clientId, reg.redirect, verifier, scope, target);
      expect(res.status, `${String(scope)} -> ${target}`).toBe(303);
      expect(new URL(res.location).searchParams.get('error'), `${String(scope)} -> ${target}`).toBe(expectedError);
    }
  });

  it('fails closed on partner consent missing explicit scopes, duration, orgId, or using member kind', async () => {
    const reg = await register('Fail-Closed Consent Probe');
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read', partnerResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser('ownerA', null)), cookie: started.cookie };

    for (const body of [
      { decision: 'approve' },
      { decision: 'approve', orgId: orgA.orgId },
      { decision: 'approve', orgId: orgA.orgId, kind: 'member', partnerScopes: ['finance:partner:read'], duration: '30d' },
    ]) {
      const res = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(422);
    }
  });

  it('fails closed on spoofed or unknown directoryPartnerId in partner consent (#11955)', async () => {
    const reg = await register('Spoofed Directory Partner Probe');
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read', partnerResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser('ownerA', null)), cookie: started.cookie };

    // Both a mismatched registered directory partner ID and an unknown directory partner ID must be rejected fail-closed.
    for (const spoofedId of ['verified-inv-cpa', 'unknown-partner-id']) {
      const res = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          decision: 'approve',
          orgId: orgA.orgId,
          partnerScopes: ['finance:partner:read'],
          duration: '30d',
          directoryPartnerId: spoofedId,
        }),
      });
      expect(res.status, `spoofed directoryPartnerId=${spoofedId}`).toBe(422);
    }

    const leaked = await admin((c) =>
      c.query<{ id: string }>(`SELECT id FROM ludy_kernel.partner_grant WHERE org_id = $1 AND client_id = $2`, [orgA.orgId, clientId]),
    );
    expect(leaked.rows).toHaveLength(0);
  });

  it('enforces ES256 audience isolation (/partner/v1 vs /mcp vs /api) and instant revoke', async () => {
    const conn = await connectPartner('ownerA', orgA.orgId, '30d');
    const claims = await sharedOauth.verifyPartnerAccessToken(conn.access);
    expect(claims).not.toBeNull();
    expect(claims?.orgId).toBe(orgA.orgId);

    // /mcp verifier, /mcp edge, and /api/* all reject the partner token; partner verifier rejects browser JWT.
    expect(await sharedOauth.verifyAccessToken(conn.access)).toBeNull();
    expect(await sharedOauth.verifyPartnerAccessToken(await jwt('ownerA'))).toBeNull();

    const mcpProbe = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${conn.access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpProbe.status).toBe(401);

    const apiProbe = await fetch(`${base}/api/rpc/org/list`, {
      method: 'POST',
      headers: { authorization: `Bearer ${conn.access}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(apiProbe.status).toBe(401);

    // 1-click instant revoke invalidates unexpired ES256 access token & refresh token immediately.
    const ownerActor = {
      type: 'user' as const,
      userId: claims!.userId,
      sessionId: accounts.get('ownerA')!.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const revoked = await sharedRuntime.execute('kernel.partner.grant.revoke', { grantId: claims!.grantId }, { actor: ownerActor, orgId: orgA.orgId });
    expect(revoked).toEqual({ grantId: claims!.grantId, revoked: true });

    const afterRevoke = await sharedRuntime.orgless((db) =>
      sql<{ grant_id: string }>`SELECT grant_id FROM ludy_kernel.partner_grant_verify(${claims!.grantId}::uuid, ${conn.clientId}::text)`.execute(db),
    );
    expect(afterRevoke.rows).toHaveLength(0);

    await expect(
      pool.query(`SELECT ludy_kernel.partner_grant_check($1::uuid, $2::uuid, $3::uuid)`, [claims!.grantId, claims!.userId, orgA.orgId]),
    ).rejects.toThrow(/PARTNER_GRANT_INVALID/);

    const refreshAfterRevoke = await refreshToken(conn.clientId, conn.refresh, partnerResource);
    expect(refreshAfterRevoke.status).toBe(400);
    expect(refreshAfterRevoke.body.error).toBe('invalid_grant');
  });

  it('enforces expires_at expiration, cross-tenant audit RLS, and append-only immutability', async () => {
    const conn = await connectPartner('ownerA', orgA.orgId, '30d');
    const claims = await sharedOauth.verifyPartnerAccessToken(conn.access);
    expect(claims).not.toBeNull();

    // Record audit row in Org A; refuse cross-org (Org B) audit insert.
    const auditRes = await sharedRuntime.orgless((db) =>
      sql<{ id: string }>`
        SELECT ludy_finance.partner_access_audit_record(
          ${orgA.orgId}::uuid, ${claims!.grantId}::uuid, ${conn.clientId}::text,
          'finance:partner:read'::text, 'GET'::text, '/partner/v1/org'::text, 200::integer, 'req-inv-1'::text
        ) AS id
      `.execute(db),
    );
    const auditId = auditRes.rows[0]!.id;

    await expect(
      pool.query(
        `SELECT ludy_finance.partner_access_audit_record($1::uuid, $2::uuid, $3::text, 'finance:partner:read'::text, 'GET'::text, '/partner/v1/org'::text, 200::integer, 'req-inv-cross'::text)`,
        [orgB.orgId, claims!.grantId, conn.clientId],
      ),
    ).rejects.toThrow(/PARTNER_AUDIT_INVALID/);

    // Owner B cannot read Org A's audit rows via tenant RLS.
    const ownerBId = (
      await admin((c) => c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner' LIMIT 1`, [orgB.orgId]))
    ).rows[0]!.user_id;
    const orgBRows = await sharedRuntime.query<Array<{ id: string }>>(
      'finance.partner.audit.list',
      {},
      { actor: { type: 'user', userId: ownerBId, sessionId: accounts.get('ownerB')!.session, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) }, orgId: orgB.orgId },
    );
    expect(orgBRows).toHaveLength(0);

    // Append-only immutability refuses UPDATE and DELETE.
    await expect(admin((c) => c.query(`UPDATE ludy_finance.partner_access_audit SET http_status = 500 WHERE id = $1`, [auditId]))).rejects.toThrow(/append-only/i);
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.partner_access_audit WHERE id = $1`, [auditId]))).rejects.toThrow(/append-only/i);

    // Force expires_at into the past and prove verify + refresh fail immediately.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.partner_grant SET created_at = now() - interval '31 days', expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, claims!.grantId],
      ),
    );
    const expiredVerify = await sharedRuntime.orgless((db) =>
      sql<{ grant_id: string }>`SELECT grant_id FROM ludy_kernel.partner_grant_verify(${claims!.grantId}::uuid, ${conn.clientId}::text)`.execute(db),
    );
    expect(expiredVerify.rows).toHaveLength(0);
    const expiredRefresh = await refreshToken(conn.clientId, conn.refresh, partnerResource);
    expect(expiredRefresh.status).toBe(400);
    expect(expiredRefresh.body.error).toBe('invalid_grant');
  });
});
