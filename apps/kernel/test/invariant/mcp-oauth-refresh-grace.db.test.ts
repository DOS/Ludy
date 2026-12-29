// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for the 30-second concurrent-refresh grace window on the embedded OAuth 2.1 server
// (ADR-0032 2026-12-29 amendment, issue #13664). Self-contained inside test/invariant/: no imports from outside
// this directory except the code under test.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, ServerResponse, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { BlobNotFoundError, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createOauthServer, REFRESH_GRACE_SECONDS, type RefreshGraceLeader } from '../../src/oauth-server.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-inv-refresh-grace-secret-0123456789';
const ISSUER = 'ludy-inv-refresh-grace';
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
const cookiesOf = (response: Response) => response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

suite('MCP OAuth 30s refresh grace security invariants (#13664)', () => {
  const dbName = `ludy_test_inv_grace_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let server: Server;
  let runtime: Runtime;
  let oauthConfig: ReturnType<typeof loadConfig>;
  let base = '';
  let resource = '';
  let clockMs = Date.now();
  let slug = '';
  let orgId = '';
  let ownerSub = '';
  const ownerEmail = `owner-${randomUUID().slice(0, 8)}@inv-grace.test`;
  const ownerSession = randomUUID();

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function ownerJwt() {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: 'authenticated',
      email: ownerEmail,
      session_id: ownerSession,
      is_anonymous: false,
      aal: 'aal2',
      amr: [{ method: 'totp', timestamp: now }],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(ownerSub)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function asOwner(org: string | null = slug) {
    return {
      authorization: `Bearer ${await ownerJwt()}`,
      'content-type': 'application/json',
      ...(org ? { 'x-ludy-org': org } : {}),
    };
  }

  async function rpc(path: string, input: unknown, org: string | null = slug) {
    const response = await fetch(`${base}/api/rpc/${path}`, {
      method: 'POST',
      headers: await asOwner(org),
      body: JSON.stringify({ json: input }),
    });
    const body = (await response.json()) as { json?: Record<string, unknown> };
    return { status: response.status, body: (body.json ?? body) as Record<string, unknown> };
  }

  async function register(name: string) {
    const redirect = 'http://127.0.0.1:39999/callback';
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
    expect(response.status).toBe(201);
    return { clientId: String(((await response.json()) as Record<string, unknown>).client_id), redirect };
  }

  async function connectClient(name = 'Inv Grace Client') {
    const reg = await register(name);
    const verifier = randomBytes(32).toString('base64url');
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.search = new URLSearchParams({
      client_id: reg.clientId,
      response_type: 'code',
      redirect_uri: reg.redirect,
      scope: 'ludy.read',
      resource,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: `st-${randomUUID().slice(0, 6)}`,
    }).toString();
    const started = await fetch(authUrl, { redirect: 'manual' });
    expect(started.status).toBe(303);
    const uid = new URL(started.headers.get('location') ?? '', base).pathname.split('/').pop() as string;
    const startCookie = cookiesOf(started);
    const approved = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers: { ...(await asOwner(null)), cookie: startCookie },
      body: JSON.stringify({ decision: 'approve', orgId }),
    });
    expect(approved.status).toBe(200);
    const { redirectTo } = (await approved.json()) as { redirectTo: string };
    const resumed = await fetch(redirectTo, { redirect: 'manual', headers: { cookie: `${startCookie}; ${cookiesOf(approved)}` } });
    const code = new URL(resumed.headers.get('location') ?? 'http://none/', base).searchParams.get('code') ?? '';
    expect(code).not.toBe('');
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: reg.redirect,
        code_verifier: verifier,
        client_id: reg.clientId,
        resource,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    expect(tokRes.headers.get('cache-control')).toContain('no-store');
    const tok = (await tokRes.json()) as Record<string, unknown>;
    return { clientId: reg.clientId, access: String(tok.access_token), refresh: String(tok.refresh_token), expiresIn: Number(tok.expires_in) };
  }

  async function refreshWith(clientId: string, refreshToken: string, targetResource = resource) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        resource: targetResource,
      }).toString(),
    });
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control') ?? '',
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  async function aboutStatus(access: string) {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${access}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'ludy_about',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ludy_about', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
      }),
    });
    return response.status;
  }

  beforeAll(async () => {
    ownerSub = randomUUID();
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
    resource = `${base}/mcp`;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'inv-grace-key-1', alg: 'ES256', use: 'sig' };
    oauthConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: base,
      OAUTH_SERVER: 'on',
      OAUTH_JWKS: JSON.stringify({ keys: [jwk] }),
      OAUTH_COOKIE_KEYS: 'inv-grace-cookie-key-0123456789-abcdef',
      MCP_GRANT_PER_MINUTE: '60',
      OAUTH_REGISTER_PER_MINUTE: '1000',
      OAUTH_REGISTER_GLOBAL_PER_MINUTE: '1000',
      MCP_ALLOWED_ORIGINS: 'https://allowed.example.com',
    });
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
    const oauth = await createOauthServer(oauthConfig, (fn) => runtime.orgless(fn), { now: () => clockMs });
    const app = createHttpApp({ config: oauthConfig, oauth, runtime, store: new MemoryStore(), authenticate: createAuthenticator(oauthConfig, db), pool, aiEnabled: false });
    server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }) as unknown as Server;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const created = await rpc('org/create', { name: `Inv Grace Org ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    slug = String(created.body.slug);
    orgId = String(created.body.orgId);
  }, 120_000);

  afterAll(async () => {
    server?.close();
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('blocks grace-cached refreshes immediately on org kill switch and explicit grant revoke, and persists zero plaintext tokens', async () => {
    const c = await connectClient();
    expect(c.expiresIn).toBe(3600);
    const rotated = await refreshWith(c.clientId, c.refresh);
    expect(rotated.status).toBe(200);
    expect(rotated.cacheControl).toContain('no-store');
    expect(rotated.body.expires_in).toBe(3600);

    // Zero plaintext tokens persisted in PostgreSQL even after a grace-window rotation.
    const dump = await admin(async (client) => (await client.query<{ blob: string }>(`SELECT pg_catalog.string_agg(payload::text || encode(key_hash, 'hex') || coalesce(grant_id, '') || coalesce(uid, ''), ' ') AS blob FROM ludy_kernel.oauth_record`)).rows[0]?.blob ?? '');
    for (const secret of [c.access, c.refresh, String(rotated.body.access_token), String(rotated.body.refresh_token)]) {
      expect(dump).not.toContain(secret);
    }

    // Org kill switch fails closed immediately on grace-cached replay and /mcp.
    await admin((client) => client.query(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2)`, [orgId, ownerSub]));
    try {
      const blocked = await refreshWith(c.clientId, c.refresh);
      expect(blocked.status).toBe(400);
      expect(blocked.cacheControl).toContain('no-store');
      expect(blocked.body.error).toBe('invalid_grant');
      expect(await aboutStatus(String(rotated.body.access_token))).toBe(401);
    } finally {
      await admin((client) => client.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND released_at IS NULL`, [orgId]));
    }

    // Explicit revoke via RPC fails closed immediately on a warm grace entry and /mcp.
    const c2 = await connectClient('Inv Revoke Client');
    const r2 = await refreshWith(c2.clientId, c2.refresh);
    expect(r2.status).toBe(200);
    const grants = (await rpc('mcp/grant/list', {})).body as unknown as Array<{ id: string; clientId: string; revokedAt: string | null }>;
    const target = grants.find((g) => g.clientId === c2.clientId && !g.revokedAt);
    expect(target).toBeDefined();
    expect((await rpc('mcp/grant/revoke', { grantId: target!.id })).status).toBe(200);
    const afterRevoke = await refreshWith(c2.clientId, c2.refresh);
    expect(afterRevoke.status).toBe(400);
    expect(afterRevoke.cacheControl).toContain('no-store');
    expect(afterRevoke.body.error).toBe('invalid_grant');
    expect(await aboutStatus(String(r2.body.access_token))).toBe(401);
  });

  it('bypasses grace cache for mismatched client_id or resource, and revokes the entire grant on replay after 30s', async () => {
    const c = await connectClient('Inv Expiry Client');
    const other = await register('Inv Attacker Client');
    const next = await refreshWith(c.clientId, c.refresh);
    expect(next.status).toBe(200);

    const wrongClient = await refreshWith(other.clientId, c.refresh);
    expect(wrongClient.status).toBe(400);
    expect(wrongClient.cacheControl).toContain('no-store');
    expect(wrongClient.body.error).toBe('invalid_grant');
    expect(wrongClient.body.access_token).toBeUndefined();
    expect(await aboutStatus(String(next.body.access_token))).toBe(200);

    const wrongResource = await refreshWith(c.clientId, c.refresh, 'https://other.example.com/mcp');
    expect(wrongResource.status).toBe(400);
    expect(wrongResource.cacheControl).toContain('no-store');
    expect(wrongResource.body.access_token).toBeUndefined();

    // Advance past 30s: replay triggers reuse detection and revokes the entire grant.
    clockMs += REFRESH_GRACE_SECONDS * 1000 + 1000;
    const lateReplay = await refreshWith(c.clientId, c.refresh);
    expect(lateReplay.status).toBe(400);
    expect(lateReplay.cacheControl).toContain('no-store');
    expect(lateReplay.body.error).toBe('invalid_grant');
    expect(await aboutStatus(String(next.body.access_token))).toBe(401);
    expect((await refreshWith(c.clientId, String(next.body.refresh_token))).status).toBe(400);
  });

  it('waits and never returns a stale refresh token when a concurrent rotation starts during the DB standing check (#13693)', async () => {
    let interceptStandingOnce: (() => Promise<void>) | null = null;
    const isolatedOauth = await createOauthServer(
      oauthConfig,
      async (fn) => {
        const result = await runtime.orgless(fn);
        if (interceptStandingOnce) {
          const hook = interceptStandingOnce;
          interceptStandingOnce = null;
          await hook();
        }
        return result;
      },
      { now: () => clockMs },
    );

    const runTokenRotation = async (clientId: string, refreshToken: string, leader: RefreshGraceLeader, scope?: string) => {
      const params: Record<string, string> = {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        resource,
      };
      if (scope !== undefined) params.scope = scope;
      const rawBody = Buffer.from(new URLSearchParams(params).toString(), 'utf8');
      const fakeReq = Readable.from([rawBody], { objectMode: false }) as unknown as IncomingMessage;
      Object.defineProperties(fakeReq, {
        method: { value: 'POST', configurable: true },
        url: { value: '/oauth/token', configurable: true },
        httpVersion: { value: '1.1', configurable: true },
        httpVersionMajor: { value: 1, configurable: true },
        httpVersionMinor: { value: 1, configurable: true },
        headers: { value: { host: new URL(base).host, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(rawBody.byteLength) }, configurable: true },
        rawHeaders: { value: ['host', new URL(base).host, 'content-type', 'application/x-www-form-urlencoded', 'content-length', String(rawBody.byteLength)], configurable: true },
        socket: { value: { encrypted: false, remoteAddress: '127.0.0.1', writable: false, destroyed: true }, configurable: true },
        complete: { value: true, configurable: true },
      });
      const fakeRes = new ServerResponse(fakeReq);
      fakeRes.on('error', () => undefined);
      fakeRes.destroy();
      const captured: { body: Record<string, unknown> | null } = { body: null };
      const origOnSuccess = leader.capture.onSuccess;
      leader.capture.onSuccess = (grant, body, expiresIn) => {
        captured.body = body;
        return origOnSuccess ? origOnSuccess(grant, body, expiresIn) : true;
      };
      isolatedOauth.refreshGrace.bindRequest(fakeReq, leader.capture);
      try {
        await isolatedOauth.provider.callback()(fakeReq, fakeRes);
      } finally {
        isolatedOauth.refreshGrace.unbindRequest(fakeReq);
        leader.release();
      }
      if (!captured.body) throw new Error('expected rotated token body');
      return captured.body;
    };

    const c = await connectClient('Inv Standing Race Client');
    const r0 = c.refresh;
    const graceResource = `\x01${resource}`;

    // Warm the isolated grace cache with R0 -> R1.
    const claim1 = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' });
    expect(claim1.kind).toBe('leader');
    if (claim1.kind !== 'leader') return;
    const body1 = await runTokenRotation(c.clientId, r0, claim1.leader);
    const r1 = String(body1.refresh_token);
    expect(r1).not.toBe(r0);

    // Case 1: same resource/scope R1 -> R2 rotation starts while standing check for R1 returns ok.
    let leaderB!: RefreshGraceLeader;
    let r1ClaimedResolve!: () => void;
    const r1Claimed = new Promise<void>((resolve) => {
      r1ClaimedResolve = resolve;
    });
    interceptStandingOnce = async () => {
      const claimB = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r1, requestedResource: graceResource, requestedScope: '' });
      if (claimB.kind !== 'leader') throw new Error(`expected leader claim for R1, got ${claimB.kind}`);
      leaderB = claimB.leader;
      r1ClaimedResolve();
    };
    let retryAResolved = false;
    const retryAPromise = isolatedOauth.refreshGrace
      .claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' })
      .then((res) => {
        retryAResolved = true;
        return res;
      });
    await r1Claimed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(retryAResolved).toBe(false);

    const body2 = await runTokenRotation(c.clientId, r1, leaderB);
    const r2 = String(body2.refresh_token);
    expect(r2).not.toBe(r1);
    const retryA = await retryAPromise;
    expect(retryA.kind).toBe('hit');
    if (retryA.kind === 'hit') {
      expect(retryA.outcome.kind).toBe('ok');
      if (retryA.outcome.kind === 'ok') {
        expect(String(retryA.outcome.body.refresh_token)).toBe(r2);
        expect(await aboutStatus(String(retryA.outcome.body.access_token))).toBe(200);
      }
    }

    // Case 2: concurrent scope-explicit R2 -> R3 rotation drops the predecessor and must bypass instead of returning stale R2.
    let leaderC!: RefreshGraceLeader;
    let r2ClaimedResolve!: () => void;
    const r2Claimed = new Promise<void>((resolve) => {
      r2ClaimedResolve = resolve;
    });
    interceptStandingOnce = async () => {
      const claimC = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r2, requestedResource: graceResource, requestedScope: '\x01ludy.read' });
      if (claimC.kind !== 'leader') throw new Error(`expected leader claim for R2, got ${claimC.kind}`);
      leaderC = claimC.leader;
      r2ClaimedResolve();
    };
    let retryA2Resolved = false;
    const retryA2Promise = isolatedOauth.refreshGrace
      .claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' })
      .then((res) => {
        retryA2Resolved = true;
        return res;
      });
    await r2Claimed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(retryA2Resolved).toBe(false);

    const body3 = await runTokenRotation(c.clientId, r2, leaderC, 'ludy.read');
    const r3 = String(body3.refresh_token);
    expect(r3).not.toBe(r2);
    const retryA2 = await retryA2Promise;
    expect(retryA2.kind).toBe('hit');
    if (retryA2.kind === 'hit') {
      expect(retryA2.outcome.kind).toBe('bypass');
    }
    expect(await aboutStatus(String(body3.access_token))).toBe(200);
  });

  it('returns unavailable and preserves the grace entry when contention exhausts retry attempts (#13693)', async () => {
    const queue: Array<() => Promise<void>> = [];
    const isStandingQuery = (res: unknown): boolean => {
      const rows = (res as { rows?: unknown[] } | null)?.rows;
      const first = Array.isArray(rows) ? rows[0] : null;
      return Boolean(first && typeof first === 'object' && 'refresh_present' in first && 'refresh_consumed_at' in first);
    };
    const isolatedOauth = await createOauthServer(
      oauthConfig,
      async (fn) => {
        const result = await runtime.orgless(fn);
        if (isStandingQuery(result)) {
          const hook = queue.shift();
          if (hook) await hook();
        }
        return result;
      },
      { now: () => clockMs },
    );

    let currentToken = '';
    const runTokenRotation = async (clientId: string, refreshToken: string, leader: RefreshGraceLeader) => {
      const rawBody = Buffer.from(
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
          resource,
        }).toString(),
        'utf8',
      );
      const fakeReq = Readable.from([rawBody], { objectMode: false }) as unknown as IncomingMessage;
      Object.defineProperties(fakeReq, {
        method: { value: 'POST', configurable: true },
        url: { value: '/oauth/token', configurable: true },
        httpVersion: { value: '1.1', configurable: true },
        httpVersionMajor: { value: 1, configurable: true },
        httpVersionMinor: { value: 1, configurable: true },
        headers: { value: { host: new URL(base).host, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(rawBody.byteLength) }, configurable: true },
        rawHeaders: { value: ['host', new URL(base).host, 'content-type', 'application/x-www-form-urlencoded', 'content-length', String(rawBody.byteLength)], configurable: true },
        socket: { value: { encrypted: false, remoteAddress: '127.0.0.1', writable: false, destroyed: true }, configurable: true },
        complete: { value: true, configurable: true },
      });
      const fakeRes = new ServerResponse(fakeReq);
      fakeRes.on('error', () => undefined);
      fakeRes.destroy();
      const captured: { body: Record<string, unknown> | null } = { body: null };
      const origOnSuccess = leader.capture.onSuccess;
      leader.capture.onSuccess = (grant, body, expiresIn) => {
        captured.body = body;
        currentToken = String(body.refresh_token);
        return origOnSuccess ? origOnSuccess(grant, body, expiresIn) : true;
      };
      isolatedOauth.refreshGrace.bindRequest(fakeReq, leader.capture);
      try {
        await isolatedOauth.provider.callback()(fakeReq, fakeRes);
      } finally {
        isolatedOauth.refreshGrace.unbindRequest(fakeReq);
        leader.release();
      }
      if (!captured.body) throw new Error('expected rotated token body');
      return captured.body;
    };

    const c = await connectClient('Inv Contention Client');
    const r0 = c.refresh;
    const graceResource = `\x01${resource}`;

    // Warm the grace cache with R0 -> R1.
    const claim0 = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' });
    expect(claim0.kind).toBe('leader');
    if (claim0.kind !== 'leader') return;
    currentToken = String((await runTokenRotation(c.clientId, r0, claim0.leader)).refresh_token);

    // Three consecutive rotations start during the standing check across all three attempts.
    const rotationHolders: Array<{ token: string; leader: RefreshGraceLeader }> = [];
    const claimedEvents: Array<Promise<void>> = [];
    for (let i = 0; i < 3; i += 1) {
      let resolveClaimed!: () => void;
      claimedEvents.push(new Promise<void>((resolve) => {
        resolveClaimed = resolve;
      }));
      queue.push(async () => {
        const claim = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: currentToken, requestedResource: graceResource, requestedScope: '' });
        if (claim.kind !== 'leader') throw new Error(`expected leader claim on step ${i}, got ${claim.kind}`);
        rotationHolders.push({ token: currentToken, leader: claim.leader });
        resolveClaimed();
      });
    }

    const retryPromise = isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' });

    // Step through attempts 0 -> 1 -> 2, advancing each rotation after the next flight is claimed.
    await claimedEvents[0];
    currentToken = String((await runTokenRotation(c.clientId, rotationHolders[0]!.token, rotationHolders[0]!.leader)).refresh_token);
    await claimedEvents[1];
    currentToken = String((await runTokenRotation(c.clientId, rotationHolders[1]!.token, rotationHolders[1]!.leader)).refresh_token);
    await claimedEvents[2];

    const exhausted = await retryPromise;
    expect(exhausted.kind).toBe('hit');
    if (exhausted.kind === 'hit') {
      expect(exhausted.outcome.kind).toBe('unavailable');
    }

    // Complete the 3rd rotation and confirm the grace entry was kept (returns latest token instead of bypassing to reuse detection).
    const finalBody = await runTokenRotation(c.clientId, rotationHolders[2]!.token, rotationHolders[2]!.leader);
    const finalToken = String(finalBody.refresh_token);
    const followUp = await isolatedOauth.refreshGrace.claim({ clientId: c.clientId, refreshToken: r0, requestedResource: graceResource, requestedScope: '' });
    expect(followUp.kind).toBe('hit');
    if (followUp.kind === 'hit') {
      expect(followUp.outcome.kind).toBe('ok');
      if (followUp.outcome.kind === 'ok') {
        expect(String(followUp.outcome.body.refresh_token)).toBe(finalToken);
      }
    }
    expect(await aboutStatus(String(finalBody.access_token))).toBe(200);
  });
});
