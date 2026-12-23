// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 3 integration tests (#11761, Refs #11267, ADR-0070):
// verifies server-side directory_partner_id derivation on /oauth/interaction/:uid/{details,consent}
// and financePartnerConnect oRPC endpoints (partnerDirectory, partnerGrantList, partnerGrantRevoke, partnerAuditList).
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
import { createOauthServer } from '../src/oauth-server.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-partner-s3-secret-0123456789-abcdef';
const ISSUER = 'ludy-auth-partner-s3';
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

suite('Accounting Partner Connect Slice 3 directory derivation and oRPC wiring (#11761)', () => {
  const dbName = `ludy_test_partner_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let server: Server;
  let base = '';
  let partnerResource = '';
  let sharedRuntime: Runtime;
  let sharedConfig: ReturnType<typeof loadConfig>;
  let sharedOauth: Awaited<ReturnType<typeof createOauthServer>>;
  let sharedDb: ReturnType<typeof createDb>;
  let prevDirEnv: string | undefined;
  let matchedClientId = '';
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  let orgA = { slug: '', orgId: '' };

  async function jwt(name: string) {
    let who = accounts.get(name);
    if (!who) {
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@partner-s3.test`, session: randomUUID() };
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
    const body = (await response.json()) as { json?: unknown };
    return { status: response.status, body: body.json ?? body };
  }

  const cookiesOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

  beforeAll(async () => {
    prevDirEnv = process.env.ACCOUNTING_PARTNER_DIRECTORY_JSON;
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
    partnerResource = `${base}/partner/v1`;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = { ...(await exportJWK(pair.privateKey)), kid: 'partner-s3-key', alg: 'ES256', use: 'sig' };

    // Pre-seed a DCR client id into ACCOUNTING_PARTNER_DIRECTORY_JSON after registering it,
    // or use a deterministic opaque client id by updating config.accountingPartnerDirectory.partners in memory.
    const directoryJson = JSON.stringify({
      version: 1,
      partners: [
        {
          id: 'verified-cpa-01',
          name: 'Verified Example CPA',
          tagline: 'Monthly bookkeeping and review',
          description: 'Independent test partner for Slice 3 derivation.',
          logoUrl: 'https://cdn.example.com/partners/verified-cpa.svg',
          websiteUrl: 'https://partner.example.com',
          privacyUrl: 'https://partner.example.com/privacy',
          supportUrl: 'https://partner.example.com/support',
          oauthClientId: 'placeholder-client-id',
          authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
          localizationPacks: ['vn'],
          countryCodes: ['VN'],
          recommendedScopes: ['finance:partner:read', 'finance:partner:dossier'],
          defaultDuration: '30d',
          recommended: true,
        },
      ],
    });
    process.env.ACCOUNTING_PARTNER_DIRECTORY_JSON = directoryJson;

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
      OAUTH_COOKIE_KEYS: 'partner-s3-cookie-key-0123456789-abcdefgh',
      MCP_GRANT_PER_MINUTE: '60',
      OAUTH_REGISTER_PER_MINUTE: '1000',
      OAUTH_REGISTER_GLOBAL_PER_MINUTE: '1000',
      ACCOUNTING_PARTNER_DIRECTORY_JSON: directoryJson,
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
    sharedConfig = config;
    sharedDb = db;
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

    // Register a DCR client and bind its generated client_id to the configured directory entry.
    const reg = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Self Declared Name',
        redirect_uris: ['http://127.0.0.1:39997/callback'],
        application_type: 'native',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    const regBody = (await reg.json()) as { client_id: string };
    matchedClientId = regBody.client_id;
    if (config.accountingPartnerDirectory.partners[0]) {
      config.accountingPartnerDirectory.partners[0].oauthClientId = matchedClientId;
    }

    const createdA = await rpc('org/create', await asBrowser('ownerA', null), {
      name: `Partner S3 Org ${randomUUID().slice(0, 6)}`,
      idempotencyKey: randomUUID(),
    });
    expect(createdA.status).toBe(200);
    const bodyA = createdA.body as { slug: string; orgId: string };
    orgA = { slug: bodyA.slug, orgId: bodyA.orgId };
  }, 120_000);

  afterAll(async () => {
    if (prevDirEnv === undefined) {
      delete process.env.ACCOUNTING_PARTNER_DIRECTORY_JSON;
    } else {
      process.env.ACCOUNTING_PARTNER_DIRECTORY_JSON = prevDirEnv;
    }
    server?.close();
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('derives directory_partner_id server-side and exposes partner directory, grants, audit, and revoke over oRPC', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const url = new URL(`${base}/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: matchedClientId,
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:39997/callback',
      scope: 'finance:partner:read finance:partner:dossier',
      resource: partnerResource,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state: 'st-s3-1',
    }).toString();
    const started = await fetch(url, { redirect: 'manual' });
    expect(started.status).toBe(303);
    const uid = new URL(started.headers.get('location') ?? '', base).pathname.split('/').pop() as string;
    const headers = { ...(await asBrowser('ownerA', null)), cookie: cookiesOf(started) };

    const detailsRes = await fetch(`${base}/oauth/interaction/${uid}/details`, { headers });
    expect(detailsRes.status).toBe(200);
    const details = (await detailsRes.json()) as {
      resourceKind: string;
      client: { name: string; selfDeclared: boolean };
      directoryPartner: { id: string; name: string } | null;
    };
    expect(details.resourceKind).toBe('partner');
    expect(details.client.selfDeclared).toBe(false);
    expect(details.client.name).toBe('Verified Example CPA');
    expect(details.directoryPartner?.id).toBe('verified-cpa-01');

    // Client attempts to spoof directoryPartnerId; server must reject fail-closed with 422 (#11955).
    const spoofedConsentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId: orgA.orgId,
        partnerScopes: ['finance:partner:read', 'finance:partner:dossier'],
        duration: '30d',
        directoryPartnerId: 'spoofed-id',
      }),
    });
    expect(spoofedConsentRes.status).toBe(422);

    // Valid consent derives directoryPartnerId ('verified-cpa-01') server-side from ACCOUNTING_PARTNER_DIRECTORY_JSON.
    const consentRes = await fetch(`${base}/oauth/interaction/${uid}/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId: orgA.orgId,
        partnerScopes: ['finance:partner:read', 'finance:partner:dossier'],
        duration: '30d',
      }),
    });
    expect(consentRes.status).toBe(200);

    // 1. oRPC partnerDirectory returns configured entries.
    const dirRes = await rpc('financePartnerConnect/partnerDirectory', await asBrowser('ownerA'), {});
    expect(dirRes.status).toBe(200);
    const dirBody = dirRes.body as { version: number; partners: Array<{ id: string }> };
    expect(dirBody.version).toBe(1);
    expect(dirBody.partners[0]?.id).toBe('verified-cpa-01');

    // 2. oRPC partnerGrantList returns the approved grant with server-derived directoryPartnerId.
    const listRes = await rpc('financePartnerConnect/partnerGrantList', await asBrowser('ownerA'), {});
    expect(listRes.status).toBe(200);
    const grants = listRes.body as Array<{ id: string; directoryPartnerId: string | null; clientName: string }>;
    expect(grants).toHaveLength(1);
    expect(grants[0]?.directoryPartnerId).toBe('verified-cpa-01');
    expect(grants[0]?.clientName).toBe('Verified Example CPA');
    const grantId = grants[0]?.id as string;

    // 3. Record an audit row and read it via oRPC partnerAuditList.
    await sharedRuntime.orgless((db) =>
      sql`
        SELECT ludy_finance.partner_access_audit_record(
          ${orgA.orgId}::uuid,
          ${grantId}::uuid,
          ${matchedClientId}::text,
          'finance:partner:read'::text,
          'GET'::text,
          '/partner/v1/org'::text,
          200::integer,
          'req-s3-1'::text
        )
      `.execute(db),
    );
    const auditRes = await rpc('financePartnerConnect/partnerAuditList', await asBrowser('ownerA'), { grantId, limit: 20 });
    expect(auditRes.status).toBe(200);
    const auditRows = auditRes.body as Array<{ grantId: string; endpoint: string; httpStatus: number }>;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.endpoint).toBe('/partner/v1/org');
    expect(auditRows[0]?.httpStatus).toBe(200);

    // 4. oRPC partnerGrantRevoke revokes the grant in 1 click.
    const revokeRes = await rpc('financePartnerConnect/partnerGrantRevoke', await asBrowser('ownerA'), { grantId });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body).toEqual({ grantId, revoked: true });
  });

  it('keeps partnerGrantList and partnerGrantRevoke working when Finance is disabled (org-level and deployment-level) and fails closed on new consent (#11800)', async () => {
    // Helper to start a partner OAuth authorization interaction.
    const startPartnerInteraction = async (targetBase: string, targetResource: string, state: string) => {
      const verifier = randomBytes(32).toString('base64url');
      const url = new URL(`${targetBase}/oauth/authorize`);
      url.search = new URLSearchParams({
        client_id: matchedClientId,
        response_type: 'code',
        redirect_uri: 'http://127.0.0.1:39997/callback',
        scope: 'finance:partner:read',
        resource: targetResource,
        code_challenge: challengeOf(verifier),
        code_challenge_method: 'S256',
        state,
      }).toString();
      const started = await fetch(url, { redirect: 'manual' });
      expect(started.status).toBe(303);
      const uid = new URL(started.headers.get('location') ?? '', targetBase).pathname.split('/').pop() as string;
      const headers = { ...(await asBrowser('ownerA', null)), cookie: cookiesOf(started) };
      return { uid, headers };
    };

    // 1. Approve a partner grant while Finance is enabled for orgA.
    const first = await startPartnerInteraction(base, partnerResource, 'st-11800-1');
    const approveRes = await fetch(`${base}/oauth/interaction/${first.uid}/consent`, {
      method: 'POST',
      headers: first.headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId: orgA.orgId,
        partnerScopes: ['finance:partner:read'],
        duration: '30d',
      }),
    });
    expect(approveRes.status).toBe(200);

    const beforeDisableList = await rpc('financePartnerConnect/partnerGrantList', await asBrowser('ownerA'), {});
    expect(beforeDisableList.status).toBe(200);
    const activeGrant = (beforeDisableList.body as Array<{ id: string; revokedAt: string | null }>).find((g) => g.revokedAt === null);
    expect(activeGrant?.id).toBeTruthy();
    const activeGrantId = activeGrant!.id;

    // 2. Disable Finance app for orgA at the org level.
    const disableRes = await rpc('org/setApp', await asBrowser('ownerA'), { module: 'finance', enabled: false });
    expect(disableRes.status).toBe(200);

    // 3. New partner consent must fail closed when Finance is disabled for orgA (and /details omits orgA).
    const second = await startPartnerInteraction(base, partnerResource, 'st-11800-2');
    const detailsWhenOff = await fetch(`${base}/oauth/interaction/${second.uid}/details`, { headers: second.headers });
    expect(detailsWhenOff.status).toBe(200);
    const detailsBody = (await detailsWhenOff.json()) as { orgs: Array<{ orgId: string }> };
    expect(detailsBody.orgs.some((o) => o.orgId === orgA.orgId)).toBe(false);

    const blockedConsent = await fetch(`${base}/oauth/interaction/${second.uid}/consent`, {
      method: 'POST',
      headers: second.headers,
      body: JSON.stringify({
        decision: 'approve',
        orgId: orgA.orgId,
        partnerScopes: ['finance:partner:read'],
        duration: '30d',
      }),
    });
    expect(blockedConsent.status).toBe(403);

    // 4. Org admin can still list and revoke existing partner grants even when Finance is disabled at deployment level (!runtime.installed('finance')).
    const noFinanceRuntime = new Runtime(sharedDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    expect(noFinanceRuntime.installed('finance')).toBe(false);
    const noFinanceApp = createHttpApp({
      config: sharedConfig,
      oauth: sharedOauth,
      runtime: noFinanceRuntime,
      store: new MemoryStore(),
      authenticate: createAuthenticator(sharedConfig, sharedDb),
      pool,
      aiEnabled: false,
    });

    const listWhenOffRes = await noFinanceApp.fetch(
      new Request(`${base}/api/rpc/financePartnerConnect/partnerGrantList`, {
        method: 'POST',
        headers: await asBrowser('ownerA'),
        body: JSON.stringify({ json: {} }),
      }),
    );
    expect(listWhenOffRes.status).toBe(200);
    const listWhenOffBody = (await listWhenOffRes.json()) as { json?: Array<{ id: string; revokedAt: string | null }> };
    const grantsWhenOff = listWhenOffBody.json ?? [];
    expect(grantsWhenOff.some((g) => g.id === activeGrantId && g.revokedAt === null)).toBe(true);

    const revokeWhenOffRes = await noFinanceApp.fetch(
      new Request(`${base}/api/rpc/financePartnerConnect/partnerGrantRevoke`, {
        method: 'POST',
        headers: await asBrowser('ownerA'),
        body: JSON.stringify({ json: { grantId: activeGrantId } }),
      }),
    );
    expect(revokeWhenOffRes.status).toBe(200);
    const revokeWhenOffBody = (await revokeWhenOffRes.json()) as { json?: { grantId: string; revoked: boolean } };
    expect(revokeWhenOffBody.json).toEqual({ grantId: activeGrantId, revoked: true });

    // 5. Re-enable Finance for orgA so suite state stays clean.
    const reenableRes = await rpc('org/setApp', await asBrowser('ownerA'), { module: 'finance', enabled: true });
    expect(reenableRes.status).toBe(200);
  });
});
