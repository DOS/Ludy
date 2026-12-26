// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #11760, Refs #11267, ADR-0070): Accounting Partner Connect Slice 2
// /partner/v1/* security invariants. Proves:
// 1. Missing/malformed tokens, browser Supabase JWTs, and MCP OAuth tokens are rejected (401).
// 2. Missing partner scopes are rejected (403 insufficient_scope).
// 3. Revoked and expired partner grants are rejected immediately (401) even with unexpired JWTs.
// 4. Orgs with Finance app disabled fail closed (403 finance_app_disabled).
// 5. Strict cross-tenant isolation across Org A and Org B.
// 6. Zero direct ledger posting: partner proposals land in ludy_kernel.proposal (pending, tainted)
//    and partner actors are refused deny-by-default on R3 ledger commands.
// 7. Synchronous append-only audit row recorded in ludy_finance.partner_access_audit on every call.
// Self-contained under test/invariant/: imports only code under test and local ./fixtures/*.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { BlobNotFoundError, DomainError, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createOauthServer } from '../../src/oauth-server.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-partner-api-s2-inv-secret-0123456789';
const ISSUER = 'ludy-auth-partner-s2-inv';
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

suite('Accounting Partner Connect Slice 2 /partner/v1/* security invariants (#11760, ADR-0070)', () => {
  const dbName = `ludy_test_partner_s2_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let server: Server;
  let base = '';
  let mcpResource = '';
  let partnerResource = '';
  let sharedRuntime: Runtime;
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  let orgA = { slug: '', orgId: '', legalEntityId: '' };
  let orgB = { slug: '', orgId: '', legalEntityId: '' };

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
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@partner-s2-inv.test`, session: randomUUID() };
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

  async function register(name = 'Partner S2 Security Client', redirect = 'http://127.0.0.1:39995/callback') {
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
      resource: targetResource,
      scope,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: 'st-s2-inv',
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
    return { status: response.status, body: JSON.parse(await response.text()) as Record<string, unknown> };
  }

  async function connectPartner(
    owner: string,
    orgId: string,
    scopes: string[],
    duration: '30d' | 'continuous' = '30d',
  ) {
    const reg = await register(`Partner ${randomUUID().slice(0, 6)}`);
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, scopes.join(' '), partnerResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser(owner, null)), cookie: started.cookie };
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId,
        partnerScopes: scopes,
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
    const grantId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.partner_grant WHERE org_id = $1 AND client_id = $2 AND revoked_at IS NULL`,
        [orgId, clientId],
      );
      return r.rows[0]?.id ?? '';
    });
    expect(grantId.length).toBeGreaterThan(0);
    return { clientId, grantId, access: String(tok.body.access_token) };
  }

  async function connectMcp(owner: string, orgId: string) {
    const reg = await register(`MCP ${randomUUID().slice(0, 6)}`);
    expect(reg.status).toBe(201);
    const clientId = String(reg.body.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const started = await authorize(clientId, reg.redirect, verifier, 'ludy.read', mcpResource);
    expect(started.status).toBe(303);
    const uid = new URL(started.location, base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser(owner, null)), cookie: started.cookie };
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve', orgId }),
    });
    const consentBody = (await consentRes.json()) as { redirectTo?: string };
    expect(consentRes.status, JSON.stringify(consentBody)).toBe(200);
    const resumed = await fetch(String(consentBody.redirectTo), {
      redirect: 'manual',
      headers: { cookie: `${started.cookie}; ${cookiesOf(consentRes)}` },
    });
    const code = new URL(resumed.headers.get('location') ?? 'http://none/', base).searchParams.get('code') ?? '';
    const tok = await exchangeCode(clientId, reg.redirect, verifier, code, mcpResource);
    expect(tok.status).toBe(200);
    return String(tok.body.access_token);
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
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'partner-s2-inv-key-1', alg: 'ES256', use: 'sig' };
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
      OAUTH_COOKIE_KEYS: 'partner-s2-inv-cookie-0123456789-abcdef',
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
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    sharedRuntime = runtime;
    const oauth = await createOauthServer(config, (fn) => runtime.orgless(fn));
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
      name: `Partner S2 Org A ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdA.status).toBe(200);
    const leA = await admin(async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [createdA.body.orgId]);
      return r.rows[0]?.id ?? '';
    });
    orgA = { slug: String(createdA.body.slug), orgId: String(createdA.body.orgId), legalEntityId: leA };

    const createdB = await rpc('org/create', await asBrowser('ownerB', null), {
      name: `Partner S2 Org B ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdB.status).toBe(200);
    const leB = await admin(async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [createdB.body.orgId]);
      return r.rows[0]?.id ?? '';
    });
    orgB = { slug: String(createdB.body.slug), orgId: String(createdB.body.orgId), legalEntityId: leB };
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

  it('rejects missing bearer, browser Supabase JWT, and MCP OAuth token with 401', async () => {
    const browserToken = await jwt('ownerA');
    const mcpToken = await connectMcp('ownerA', orgA.orgId);

    for (const headers of [
      {},
      { authorization: 'Bearer not-a-jwt' },
      { authorization: `Bearer ${browserToken}` },
      { authorization: `Bearer ${mcpToken}` },
    ] as Record<string, string>[]) {
      const res = await fetch(`${base}/partner/v1/org`, { headers });
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('enforces exact per-endpoint scopes and records audit rows on scope refusals', async () => {
    const readOnly = await connectPartner('ownerA', orgA.orgId, ['finance:partner:read']);
    const auth = { authorization: `Bearer ${readOnly.access}` };

    const orgRes = await fetch(`${base}/partner/v1/org`, { headers: auth });
    expect(orgRes.status).toBe(200);

    for (const [method, path, body] of [
      ['GET', '/partner/v1/dossiers', undefined],
      ['GET', '/partner/v1/document-requests', undefined],
      ['POST', '/partner/v1/document-requests', JSON.stringify({ idempotencyKey: 'k1' })],
      ['POST', '/partner/v1/proposals/journal', JSON.stringify({ idempotencyKey: 'k2' })],
      ['POST', '/partner/v1/proposals/reconciliation', JSON.stringify({ idempotencyKey: 'k3' })],
      ['GET', '/partner/v1/proposals', undefined],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      const json = (await res.json()) as { error?: string };
      expect(json.error).toBe('insufficient_scope');
    }

    const auditCount = await admin(async (c) => {
      const r = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_finance.partner_access_audit WHERE org_id = $1 AND grant_id = $2`,
        [orgA.orgId, readOnly.grantId],
      );
      return r.rows[0]?.n ?? 0;
    });
    expect(auditCount).toBe(7);
  });

  it('rejects revoked and expired partner grants immediately with 401 and records audit rows', async () => {
    const live = await connectPartner('ownerA', orgA.orgId, ['finance:partner:read']);
    const auth = { authorization: `Bearer ${live.access}` };
    expect((await fetch(`${base}/partner/v1/org`, { headers: auth })).status).toBe(200);

    // Revoke grant in DB immediately
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.partner_grant SET revoked_at = clock_timestamp() WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        live.grantId,
      ]);
    });
    const afterRevoke = await fetch(`${base}/partner/v1/org`, { headers: auth });
    expect(afterRevoke.status).toBe(401);

    // Expired grant
    const exp = await connectPartner('ownerA', orgA.orgId, ['finance:partner:read'], '30d');
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.partner_grant SET created_at = clock_timestamp() - interval '40 days', expires_at = clock_timestamp() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, exp.grantId],
      );
    });
    const afterExpiry = await fetch(`${base}/partner/v1/org`, {
      headers: { authorization: `Bearer ${exp.access}` },
    });
    expect(afterExpiry.status).toBe(401);

    const revokeAudit = await admin(async (c) => {
      const r = await c.query<{ http_status: number }>(
        `SELECT http_status FROM ludy_finance.partner_access_audit WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgA.orgId, live.grantId],
      );
      return r.rows[0]?.http_status;
    });
    expect(revokeAudit).toBe(401);
  });

  it('fails closed with 403 when Finance app is disabled for the org', async () => {
    const conn = await connectPartner('ownerB', orgB.orgId, ['finance:partner:read']);
    const auth = { authorization: `Bearer ${conn.access}` };
    expect((await fetch(`${base}/partner/v1/org`, { headers: auth })).status).toBe(200);

    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'finance') WHERE org_id = $1`, [orgB.orgId]);
    });
    try {
      const res = await fetch(`${base}/partner/v1/org`, { headers: auth });
      expect(res.status).toBe(403);
      const json = (await res.json()) as { error?: string };
      expect(json.error).toBe('finance_app_disabled');
    } finally {
      await admin(async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'finance') WHERE org_id = $1`, [orgB.orgId]);
      });
    }
  });

  it('enforces strict cross-tenant isolation and zero direct ledger posting on proposals', async () => {
    const connA = await connectPartner('ownerA', orgA.orgId, [
      'finance:partner:read',
      'finance:partner:propose',
      'finance:partner:doc-request',
    ]);
    const authA = { authorization: `Bearer ${connA.access}`, 'content-type': 'application/json' };

    // Org A token cannot target Org B's legalEntityId
    const crossTb = await fetch(
      `${base}/partner/v1/ledger/trial-balance?fromDate=2026-01-01&toDate=2026-12-31&legalEntityId=${orgB.legalEntityId}`,
      { headers: authA },
    );
    expect([403, 404, 422]).toContain(crossTb.status);

    // Submit a journal proposal via /partner/v1/proposals/journal -> lands in ludy_kernel.proposal (pending, tainted), ZERO ledger rows
    const propRes = await fetch(`${base}/partner/v1/proposals/journal`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        idempotencyKey: `inv-journal-${randomUUID()}`,
        legalEntityId: orgA.legalEntityId,
        entryDate: '2026-06-15',
        currency: 'VND',
        description: 'Partner draft adjustment entry',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '500000', credit: '0', memo: 'Office supplies' },
          { lineNo: 2, accountCode: '111', debit: '0', credit: '500000', memo: 'Cash payment' },
        ],
      }),
    });
    const propJson = (await propRes.json()) as { proposal: { id: string; status: string } };
    expect(propRes.status, JSON.stringify(propJson)).toBe(201);
    expect(propJson.proposal.status).toBe('pending_approval');

    // Verify ZERO rows in journal_entry and journal_voucher for Org A
    const counts = await admin(async (c) => {
      const je = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.journal_entry WHERE org_id = $1`, [orgA.orgId]);
      const jv = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`, [orgA.orgId]);
      const prop = await c.query<{ status: string; tainted: boolean }>(
        `SELECT status, tainted FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, propJson.proposal.id],
      );
      return { je: je.rows[0]?.n ?? -1, jv: jv.rows[0]?.n ?? -1, prop: prop.rows[0] };
    });
    expect(counts.je).toBe(0);
    expect(counts.jv).toBe(0);
    expect(counts.prop).toEqual({ status: 'pending', tainted: true });

    // Verify deny-by-default on R3 / non-partner commands via Runtime.execute()
    const ownerUserId = await admin(async (c) => {
      const r = await c.query<{ consented_by: string }>(`SELECT consented_by FROM ludy_kernel.partner_grant WHERE id = $1`, [connA.grantId]);
      return r.rows[0]?.consented_by ?? '';
    });
    const partnerActor: UserActor = {
      type: 'user',
      userId: ownerUserId,
      aal: 'aal1',
      partner: {
        grantId: connA.grantId,
        orgId: orgA.orgId,
        clientId: connA.clientId,
        scopes: ['finance:partner:read', 'finance:partner:propose', 'finance:partner:doc-request'],
      },
    };
    let refusedRule: unknown = null;
    try {
      await sharedRuntime.execute(
        'finance.journal_voucher.record',
        {
          payload: {
            date: '2026-06-15',
            description: 'Direct ledger write attempt',
            lines: [
              { account: '6422', party: null, debit: '500000', credit: '0' },
              { account: '111', party: null, debit: '0', credit: '500000' },
            ],
            total: '500000',
            legalEntityId: orgA.legalEntityId,
          },
        },
        { actor: partnerActor, orgId: orgA.orgId },
      );
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).status).toBe(403);
      refusedRule = (err as DomainError).details?.rule;
    }
    expect(refusedRule).toBe('partner_scope');
  });
});
