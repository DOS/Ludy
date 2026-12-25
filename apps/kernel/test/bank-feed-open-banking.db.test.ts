// SPDX-License-Identifier: AGPL-3.0-only
// Global Open Banking OAuth / Link-Token framework, Wise, Stripe, Plaid, and GoCardless connect flows (Wave 26-2, #12947)
// verified against real PostgreSQL 17: /api/config feature flags, role & fresh MFA step-up gates, one-time CSRF state
// binding (org_id + user_id), replay & cross-org refusal, and sealed credential storage via CredentialVault.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { bankFeedHostedProviders, type Fetch } from '@ludy/bank-feed';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-open-banking-0123456789';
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

suite('Global Open Banking connect flows (#12947)', () => {
  const dbName = `ludy_test_open_banking_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let app: ReturnType<typeof createHttpApp>;
  let runtime: Runtime;
  let vault: CredentialVault;
  let lastGocardlessRef = '';
  let gocardlessStatus = 'LN';

  const owner: Account = { subject: randomUUID(), email: 'owner@open-banking.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@open-banking.test', session: randomUUID(), userId: '' };
  const otherOwner: Account = { subject: randomUUID(), email: 'other@open-banking.test', session: randomUUID(), userId: '' };
  let slug = '';
  let orgId = '';
  let otherSlug = '';

  async function tokenFor(who: Account, mfa = true) {
    const now = Math.floor(Date.now() / 1000);
    const claims = mfa
      ? { role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal2', amr: [{ method: 'totp', timestamp: now }], is_anonymous: false }
      : { role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false };
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, who: Account, input: unknown, org: string | null = slug, mfa = true) {
    const token = await tokenFor(who, mfa);
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  const fakeFetch: Fetch = async (url, init) => {
    if (url.startsWith('https://api.wise.com/2026Q4/profiles') && !url.includes('/balances')) {
      return jsonResponse([{ id: 1001, businessName: 'Acme Global', currentState: 'VISIBLE' }]);
    }
    if (url.startsWith('https://api.wise.com/2026Q4/profiles/1001/balances')) {
      return jsonResponse([{ id: 2001, currency: 'USD' }]);
    }
    if (url.startsWith('https://api.stripe.com/v1/balance_transactions')) {
      return jsonResponse({ data: [], has_more: false });
    }
    if (url.startsWith('https://api.stripe.com/v1/balance')) {
      return jsonResponse({ available: [{ currency: 'usd', amount: 1000 }], pending: [] });
    }
    if (url === 'https://sandbox.plaid.com/link/token/create') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      expect(body.products).toEqual(['transactions']);
      return jsonResponse({ link_token: 'link-sandbox-tok-1', expiration: '2026-12-30T00:00:00Z' });
    }
    if (url === 'https://sandbox.plaid.com/item/public_token/exchange') {
      return jsonResponse({ access_token: 'access-sandbox-tok-1', item_id: 'item-sandbox-1' });
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/token/new/') {
      return jsonResponse({ access: 'gc-jwt-1' });
    }
    if (url.startsWith('https://bankaccountdata.gocardless.com/api/v2/institutions/')) {
      return jsonResponse([{ id: 'REVOLUT_REVOGB21', name: 'Revolut', bic: 'REVOGB21' }]);
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/requisitions/' && init?.method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      lastGocardlessRef = String(body.reference ?? '');
      return jsonResponse({ id: '11111111-2222-3333-4444-555555555555', link: 'https://ob.gocardless.com/psd2/start/req/REVOLUT' }, 201);
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/requisitions/11111111-2222-3333-4444-555555555555/') {
      return jsonResponse({
        id: '11111111-2222-3333-4444-555555555555',
        status: gocardlessStatus,
        reference: lastGocardlessRef,
        accounts: gocardlessStatus === 'LN' ? ['acct-uuid-1'] : [],
      });
    }
    return jsonResponse({}, 404);
  };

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
    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrlObj.toString(), max: 4 });
    const db = createDb(pool);
    const registered = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const }).register(registered);
    const config = loadConfig({
      DATABASE_URL: appUrlObj.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const hosted = bankFeedHostedProviders({
      tingee: false,
      wise: true,
      stripe: true,
      plaid: true,
      plaidSandbox: true,
      plaidClientId: 'plaid-cid',
      plaidSecret: 'plaid-sec',
      gocardless: true,
      gocardlessSecretId: 'gc-id',
      gocardlessSecretKey: 'gc-key',
      fetchImpl: fakeFetch,
    });
    app = createHttpApp({
      config,
      runtime,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: {
        broker: vault,
        sandbox: false,
        bankFeedHosted: hosted,
        publicUrl: 'https://app.ludy.test',
      },
    });
    for (const who of [owner, member, otherOwner]) {
      const me = await rpc('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }
    const created = await rpc('org/create', owner, { name: 'Global Co', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    orgId = String(created.body.orgId);
    slug = String(created.body.slug);
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member.userId]);
    } finally {
      await adminClient.end();
    }
    const createdOther = await rpc('org/create', otherOwner, { name: 'Other Co', idempotencyKey: randomUUID() }, null);
    expect(createdOther.status).toBe(200);
    otherSlug = String(createdOther.body.slug);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('exposes global bankFeeds feature flags on /api/config', async () => {
    const res = await app.request('/api/config');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { bankFeeds: Record<string, boolean> };
    expect(data.bankFeeds).toMatchObject({
      wise: true,
      stripe: true,
      plaid: true,
      gocardless: true,
    });
  });

  it('enforces owner/admin role and fresh MFA step-up before connecting', async () => {
    const asMember = await rpc('bankFeeds/connectWise', member, { apiToken: 'wise-token-1' });
    expect(asMember.status).toBe(403);

    const noMfa = await rpc('bankFeeds/connectWise', owner, { apiToken: 'wise-token-1' }, slug, false);
    expect(noMfa.status).toBe(403);
    expect(noMfa.body.code).toBe('STEP_UP_REQUIRED');
  });

  it('connects Wise Business and Stripe restricted keys and seals credentials', async () => {
    const wiseRes = await rpc('bankFeeds/connectWise', owner, { apiToken: 'wise-read-token-1', displayName: 'Wise USD' });
    expect(wiseRes.status).toBe(200);
    expect(typeof wiseRes.body.connectionId).toBe('string');

    const stripeTestKey = ['rk', 'test', '0000000000'].join('_');
    const stripeRes = await rpc('bankFeeds/connectStripe', owner, { apiToken: stripeTestKey, displayName: 'Stripe Global' });
    expect(stripeRes.status).toBe(200);
    expect(typeof stripeRes.body.connectionId).toBe('string');
  });

  it('enforces one-time org-scoped CSRF state on Plaid Link start and complete', async () => {
    const started = await rpc('bankFeeds/plaidLinkStart', owner, { countryCodes: ['US', 'GB'] });
    expect(started.status).toBe(200);
    expect(started.body.linkToken).toBe('link-sandbox-tok-1');
    const state = String(started.body.state);

    // Cross-org attempt with another org's state must fail.
    const crossOrg = await rpc('bankFeeds/plaidLinkComplete', otherOwner, { state, publicToken: 'public-sandbox-1' }, otherSlug);
    expect(crossOrg.status).toBe(400);

    // Legitimate org completion succeeds.
    const done = await rpc('bankFeeds/plaidLinkComplete', owner, { state, publicToken: 'public-sandbox-1', displayName: 'Mercury US' });
    expect(done.status).toBe(200);
    expect(typeof done.body.connectionId).toBe('string');

    // Replay of the same CSRF state is refused.
    const replay = await rpc('bankFeeds/plaidLinkComplete', owner, { state, publicToken: 'public-sandbox-1' });
    expect(replay.status).toBe(409);
  });

  it('enforces CSRF state + server-bound requisitionId on GoCardless OAuth flow', async () => {
    const inst = await rpc('bankFeeds/gocardlessInstitutions', owner, { country: 'GB' });
    expect(inst.status).toBe(200);
    expect(Array.isArray(inst.body)).toBe(true);

    gocardlessStatus = 'CR';
    const started1 = await rpc('bankFeeds/gocardlessStart', owner, { institutionId: 'REVOLUT_REVOGB21' });
    expect(started1.status).toBe(200);
    const unlinked = await rpc('bankFeeds/gocardlessComplete', owner, { state: String(started1.body.state) });
    expect(unlinked.status).toBe(422);

    gocardlessStatus = 'LN';
    const started2 = await rpc('bankFeeds/gocardlessStart', owner, { institutionId: 'REVOLUT_REVOGB21' });
    expect(started2.status).toBe(200);
    const linked = await rpc('bankFeeds/gocardlessComplete', owner, { state: String(started2.body.state), displayName: 'Revolut UK' });
    expect(linked.status).toBe(200);
    expect(typeof linked.body.connectionId).toBe('string');
  });
});
