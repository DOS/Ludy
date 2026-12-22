// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 1 end-to-end OAuth 2.1, audience isolation, expiry, instant revoke,
// and append-only audit log tests (#11699, Refs #11267, ADR-0070) on a real Postgres DB and HTTP server.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { financeQueries } from '@ludy/mod-finance';
import { BlobNotFoundError, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createOauthServer, PARTNER_OFFERED_SCOPES, type OauthServer } from '../src/oauth-server.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-partner-secret-0123456789-abcdef';
const ISSUER = 'ludy-auth-partner';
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

suite('Accounting Partner Connect Slice 1 OAuth 2.1, isolation, revoke and audit (#11699)', () => {
  const dbName = `ludy_test_partner_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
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
    const client = new pg.Client({ connectionString: adminUrl });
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
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@partner.test`, session: randomUUID() };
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

  async function register(name = 'Example Accounting Partner', redirect = 'http://127.0.0.1:39998/callback') {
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

  async function authorize(clientId: string, redirect: string, verifier: string, scope: string, targetResource: string) {
    const url = new URL(`${base}/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      scope,
      resource: targetResource,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: 'st-partner-1',
    }).toString();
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

  async function connectPartner(
    owner = 'ownerA',
    orgId = orgA.orgId,
    opts: {
      requestedScope?: string;
      approvedScopes?: string[];
      duration?: '30d' | 'continuous';
      directoryPartnerId?: string | null;
      clientName?: string;
    } = {},
  ) {
    const reg = await register(opts.clientName ?? 'Example Accounting Partner');
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(
      clientId,
      reg.redirect,
      verifier,
      opts.requestedScope ?? 'finance:partner:read finance:partner:dossier finance:partner:propose',
      partnerResource,
    );
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser(owner, null)), cookie: started.cookie };
    const detailsRes = await fetch(`${base}/oauth/interaction/${uid}/details`, { headers });
    const detailsBody = (await detailsRes.json()) as Record<string, unknown>;
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId,
        partnerScopes: opts.approvedScopes ?? ['finance:partner:read', 'finance:partner:dossier'],
        duration: opts.duration ?? '30d',
        ...(opts.directoryPartnerId !== undefined ? { directoryPartnerId: opts.directoryPartnerId } : {}),
      }),
    });
    const consentBody = (await consentRes.json()) as { redirectTo?: string };
    expect(consentRes.status, JSON.stringify(consentBody)).toBe(200);
    const resumed = await fetch(String(consentBody.redirectTo), {
      redirect: 'manual',
      headers: { cookie: `${started.cookie}; ${cookiesOf(consentRes)}` },
    });
    const loc = new URL(resumed.headers.get('location') ?? 'http://none/', base);
    const code = loc.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(0);
    const tok = await exchangeCode(clientId, reg.redirect, verifier, code, partnerResource);
    expect(tok.status, JSON.stringify(tok.body)).toBe(200);
    return {
      clientId,
      detailsStatus: detailsRes.status,
      detailsBody,
      access: String(tok.body.access_token),
      refresh: String(tok.body.refresh_token),
    };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    const db = createDb(pool);
    const port = await freePort();
    base = `http://localhost:${port}`;
    mcpResource = `${base}/mcp`;
    partnerResource = `${base}/partner/v1`;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'partner-key-1', alg: 'ES256', use: 'sig' };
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
      OAUTH_COOKIE_KEYS: 'partner-cookie-key-0123456789-abcdefghij',
      MCP_GRANT_PER_MINUTE: '60',
      OAUTH_REGISTER_PER_MINUTE: '1000',
      OAUTH_REGISTER_GLOBAL_PER_MINUTE: '1000',
      MCP_ALLOWED_ORIGINS: 'https://allowed.example.com',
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
      name: `Partner Org A ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdA.status).toBe(200);
    orgA = { slug: String(createdA.body.slug), orgId: String(createdA.body.orgId) };

    const createdB = await rpc('org/create', await asBrowser('ownerB', null), {
      name: `Partner Org B ${randomUUID().slice(0, 6)}`,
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

  it('publishes vendor-neutral RFC 9728 metadata at /.well-known/oauth-protected-resource/partner', async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/partner`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBe(partnerResource);
    expect(body.authorization_servers).toEqual([base]);
    expect(body.scopes_supported).toEqual([...PARTNER_OFFERED_SCOPES]);
    expect(body.bearer_methods_supported).toEqual(['header']);
    expect(JSON.stringify(body).toLowerCase()).not.toContain('an nhan');
  });

  it('refuses mixed MCP + Partner scopes and cross-resource scope requests with invalid_scope', async () => {
    const reg = await register('Mixed Scope Probe');
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');

    const mixed = await authorize(clientId, reg.redirect, verifier, 'ludy.read finance:partner:read', partnerResource);
    expect(mixed.status).toBe(303);
    expect(new URL(mixed.location).searchParams.get('error')).toBe('invalid_scope');

    const partnerOnMcp = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read', mcpResource);
    expect(partnerOnMcp.status).toBe(303);
    expect(new URL(partnerOnMcp.location).searchParams.get('error')).toBe('invalid_scope');

    const mcpOnPartner = await authorize(clientId, reg.redirect, verifier, 'ludy.read', partnerResource);
    expect(mcpOnPartner.status).toBe(303);
    expect(new URL(mcpOnPartner.location).searchParams.get('error')).toBe('invalid_scope');

    const badTarget = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read', `${base}/api`);
    expect(badTarget.status).toBe(303);
    expect(new URL(badTarget.location).searchParams.get('error')).toBe('invalid_target');

    const missingBaseline = await authorize(clientId, reg.redirect, verifier, 'finance:partner:dossier', partnerResource);
    expect(missingBaseline.status).toBe(303);
    expect(new URL(missingBaseline.location).searchParams.get('error')).toBe('invalid_scope');
  });

  it('fails closed when partner consent omits explicit partnerScopes or duration or uses member kind', async () => {
    const reg = await register('Legacy Form Probe');
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, 'finance:partner:read', partnerResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser('ownerA', null)), cookie: started.cookie };

    // Legacy MCP consent form without partnerScopes/duration must be refused with 422.
    const missingFields = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve', orgId: orgA.orgId }),
    });
    expect(missingFields.status).toBe(422);

    // Member kind must be refused with 422.
    const memberKind = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId: orgA.orgId,
        kind: 'member',
        partnerScopes: ['finance:partner:read'],
        duration: '30d',
      }),
    });
    expect(memberKind.status).toBe(422);
  });

  it('enforces ES256 audience isolation, narrowed scopes, 30d expiry, and 1-click instant revoke', async () => {
    const conn = await connectPartner('ownerA', orgA.orgId, {
      requestedScope: 'finance:partner:read finance:partner:dossier finance:partner:propose',
      approvedScopes: ['finance:partner:read', 'finance:partner:dossier'],
      duration: '30d',
      directoryPartnerId: 'example-cpa-vn',
    });

    expect(conn.detailsStatus).toBe(200);
    expect(conn.detailsBody.resourceKind).toBe('partner');
    expect(conn.detailsBody.durations).toEqual(['30d', 'continuous']);

    // Partner verifier accepts partner token with narrowed scopes; MCP verifier and /mcp reject it.
    const claims = await sharedOauth.verifyPartnerAccessToken(conn.access);
    expect(claims).not.toBeNull();
    expect(claims?.orgId).toBe(orgA.orgId);
    expect(claims?.scopes).toEqual(['finance:partner:read', 'finance:partner:dossier']);
    expect(await sharedOauth.verifyAccessToken(conn.access)).toBeNull();

    const mcpProbe = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${conn.access}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpProbe.status).toBe(401);

    // Partner token is also rejected by /api/* routes (browser JWT audience only).
    const apiProbe = await fetch(`${base}/api/rpc/org/list`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${conn.access}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(apiProbe.status).toBe(401);

    // Browser Supabase JWT is refused by partner verifier.
    expect(await sharedOauth.verifyPartnerAccessToken(await jwt('ownerA'))).toBeNull();

    // Live DB verify + check succeed before revoke; client-supplied directoryPartnerId is ignored (always null until Slice 3).
    const verified = await sharedRuntime.orgless((db) =>
      sql<{ grant_id: string; org_id: string; directory_partner_id: string | null; expires_at: Date | null }>`
        SELECT grant_id, org_id, directory_partner_id, expires_at FROM ludy_kernel.partner_grant_verify(${claims!.grantId}::uuid, ${conn.clientId}::text)
      `.execute(db),
    );
    expect(verified.rows).toHaveLength(1);
    expect(verified.rows[0]?.org_id).toBe(orgA.orgId);
    expect(verified.rows[0]?.directory_partner_id).toBeNull();
    expect(verified.rows[0]?.expires_at).not.toBeNull();

    // 1-click instant revoke invalidates unexpired access token and refresh token immediately.
    const ownerActor = {
      type: 'user' as const,
      userId: claims!.userId,
      sessionId: accounts.get('ownerA')!.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const revoked = await sharedRuntime.execute(
      'kernel.partner.grant.revoke',
      { grantId: claims!.grantId },
      { actor: ownerActor, orgId: orgA.orgId },
    );
    expect(revoked).toEqual({ grantId: claims!.grantId, revoked: true });

    const afterRevoke = await sharedRuntime.orgless((db) =>
      sql<{ grant_id: string }>`
        SELECT grant_id FROM ludy_kernel.partner_grant_verify(${claims!.grantId}::uuid, ${conn.clientId}::text)
      `.execute(db),
    );
    expect(afterRevoke.rows).toHaveLength(0);

    await expect(
      pool.query(`SELECT ludy_kernel.partner_grant_check($1::uuid, $2::uuid, $3::uuid)`, [
        claims!.grantId,
        claims!.userId,
        orgA.orgId,
      ]),
    ).rejects.toThrow(/PARTNER_GRANT_INVALID/);

    const refreshAfterRevoke = await refreshToken(conn.clientId, conn.refresh, partnerResource);
    expect(refreshAfterRevoke.status).toBe(400);
    expect(refreshAfterRevoke.body.error).toBe('invalid_grant');
  });

  it('enforces expires_at expiration and supports continuous grants', async () => {
    const continuous = await connectPartner('ownerA', orgA.orgId, {
      requestedScope: 'finance:partner:read',
      approvedScopes: ['finance:partner:read'],
      duration: 'continuous',
      clientName: 'Continuous Partner',
    });
    const contClaims = await sharedOauth.verifyPartnerAccessToken(continuous.access);
    expect(contClaims).not.toBeNull();
    const contVerify = await sharedRuntime.orgless((db) =>
      sql<{ expires_at: Date | null }>`
        SELECT expires_at FROM ludy_kernel.partner_grant_verify(${contClaims!.grantId}::uuid, ${continuous.clientId}::text)
      `.execute(db),
    );
    expect(contVerify.rows).toHaveLength(1);
    expect(contVerify.rows[0]?.expires_at).toBeNull();

    // Move both the continuous grant's Grant row and dynamic Client row close to expiry and verify refresh extends both.
    const soonEpoch = Math.floor(Date.now() / 1000) + 300;
    const oauthGrantId = (
      await admin((c) =>
        c.query<{ oauth_grant_id: string }>(`SELECT oauth_grant_id FROM ludy_kernel.partner_grant WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          contClaims!.grantId,
        ]),
      )
    ).rows[0]!.oauth_grant_id;
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.oauth_record
         SET payload = jsonb_set(payload, '{exp}', to_jsonb($1::bigint)),
             expires_at = to_timestamp($1::bigint)
         WHERE model = 'Grant' AND payload ->> 'jti' = $2`,
        [soonEpoch, oauthGrantId],
      ),
    );
    const clientKeyHash = createHash('sha256').update(continuous.clientId, 'utf8').digest();
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.oauth_record SET expires_at = to_timestamp($1::bigint) WHERE model = 'Client' AND key_hash = $2`,
        [soonEpoch, clientKeyHash],
      ),
    );
    const contRefresh = await refreshToken(continuous.clientId, continuous.refresh, partnerResource);
    expect(contRefresh.status, JSON.stringify(contRefresh.body)).toBe(200);
    const renewedGrant = (
      await admin((c) =>
        c.query<{ exp: string; expires_at: Date }>(
          `SELECT payload ->> 'exp' AS exp, expires_at FROM ludy_kernel.oauth_record WHERE model = 'Grant' AND payload ->> 'jti' = $1`,
          [oauthGrantId],
        ),
      )
    ).rows[0];
    expect(renewedGrant).toBeDefined();
    expect(Number(renewedGrant!.exp)).toBeGreaterThan(soonEpoch + 80 * 24 * 3600);
    expect(renewedGrant!.expires_at.getTime()).toBeGreaterThan(Date.now() + 80 * 24 * 3600 * 1000);
    const renewedClient = (
      await admin((c) =>
        c.query<{ expires_at: Date }>(
          `SELECT expires_at FROM ludy_kernel.oauth_record WHERE model = 'Client' AND key_hash = $1`,
          [clientKeyHash],
        ),
      )
    ).rows[0];
    expect(renewedClient).toBeDefined();
    expect(renewedClient!.expires_at.getTime()).toBeGreaterThan(Date.now() + 390 * 24 * 3600 * 1000);

    const timed = await connectPartner('ownerA', orgA.orgId, {
      requestedScope: 'finance:partner:read',
      approvedScopes: ['finance:partner:read'],
      duration: '30d',
      clientName: 'Expiring Partner',
    });
    const timedClaims = await sharedOauth.verifyPartnerAccessToken(timed.access);
    expect(timedClaims).not.toBeNull();

    // Force expires_at into the past and verify immediate refusal on verify, check, and refresh.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.partner_grant SET created_at = now() - interval '31 days', expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, timedClaims!.grantId],
      ),
    );
    const expiredVerify = await sharedRuntime.orgless((db) =>
      sql<{ grant_id: string }>`
        SELECT grant_id FROM ludy_kernel.partner_grant_verify(${timedClaims!.grantId}::uuid, ${timed.clientId}::text)
      `.execute(db),
    );
    expect(expiredVerify.rows).toHaveLength(0);

    const expiredRefresh = await refreshToken(timed.clientId, timed.refresh, partnerResource);
    expect(expiredRefresh.status).toBe(400);
    expect(expiredRefresh.body.error).toBe('invalid_grant');
  });

  it('enforces append-only immutability and cross-tenant RLS on partner_access_audit', async () => {
    const conn = await connectPartner('ownerA', orgA.orgId, {
      requestedScope: 'finance:partner:read',
      approvedScopes: ['finance:partner:read'],
      duration: '30d',
      clientName: 'Audited Partner',
    });
    const claims = await sharedOauth.verifyPartnerAccessToken(conn.access);
    expect(claims).not.toBeNull();

    // Record an audit row for Org A's grant.
    const auditRes = await sharedRuntime.orgless((db) =>
      sql<{ id: string }>`
        SELECT ludy_finance.partner_access_audit_record(
          ${orgA.orgId}::uuid,
          ${claims!.grantId}::uuid,
          ${conn.clientId}::text,
          'finance:partner:read'::text,
          'GET'::text,
          '/partner/v1/org'::text,
          200::integer,
          'req-s1-001'::text
        ) AS id
      `.execute(db),
    );
    const auditId = auditRes.rows[0]?.id;
    expect(auditId).toBeTruthy();

    // Cross-tenant audit insert (Org B claiming Org A's grant) is refused.
    await expect(
      pool.query(
        `SELECT ludy_finance.partner_access_audit_record($1::uuid, $2::uuid, $3::text, 'finance:partner:read'::text, 'GET'::text, '/partner/v1/org'::text, 200::integer, 'req-cross-org'::text)`,
        [orgB.orgId, claims!.grantId, conn.clientId],
      ),
    ).rejects.toThrow(/PARTNER_AUDIT_INVALID/);

    // Owner A sees the audit row; Owner B sees zero rows (RLS isolation).
    const ownerAActor = {
      type: 'user' as const,
      userId: claims!.userId,
      sessionId: accounts.get('ownerA')!.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const orgARows = await sharedRuntime.query<Array<{ id: string; endpoint: string }>>(
      'finance.partner.audit.list',
      { grantId: claims!.grantId },
      { actor: ownerAActor, orgId: orgA.orgId },
    );
    expect(orgARows.some((r) => r.id === auditId && r.endpoint === '/partner/v1/org')).toBe(true);

    const ownerBId = (
      await admin((c) => c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner' LIMIT 1`, [orgB.orgId]))
    ).rows[0]!.user_id;
    const ownerBActor = {
      type: 'user' as const,
      userId: ownerBId,
      sessionId: accounts.get('ownerB')!.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const orgBRows = await sharedRuntime.query<Array<{ id: string }>>(
      'finance.partner.audit.list',
      {},
      { actor: ownerBActor, orgId: orgB.orgId },
    );
    expect(orgBRows).toHaveLength(0);

    // Append-only immutability: UPDATE and DELETE are refused even by superuser trigger.
    await expect(
      admin((c) => c.query(`UPDATE ludy_finance.partner_access_audit SET http_status = 500 WHERE id = $1`, [auditId])),
    ).rejects.toThrow(/append-only/i);
    await expect(
      admin((c) => c.query(`DELETE FROM ludy_finance.partner_access_audit WHERE id = $1`, [auditId])),
    ).rejects.toThrow(/append-only/i);
  });
});
