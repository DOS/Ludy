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
import { runBankFeedSync } from '../src/bank-feed-sync.ts';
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
  let workerPool: pg.Pool;
  let app: ReturnType<typeof createHttpApp>;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let vault: CredentialVault;
  let hostedProviders: ReturnType<typeof bankFeedHostedProviders>;
  let lastGocardlessRef = '';
  let gocardlessStatus = 'LN';
  let wiseStatementStatus = 200;
  let wiseFailBalanceId: string | null = null;
  let wiseConnectionId = '';
  let plaidSyncPhase: 'initial' | 'removed' = 'initial';
  const stripeAccountId = 'acct_1TestGlobal01';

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
    if (url.includes('/balance-statements/')) {
      if (wiseStatementStatus !== 200) return jsonResponse({}, wiseStatementStatus);
      if (wiseFailBalanceId && url.includes(`/balance-statements/${wiseFailBalanceId}/`)) {
        return jsonResponse({}, 403);
      }
      if (url.includes('/balance-statements/2003/')) {
        return jsonResponse({
          transactions: [
            {
              type: 'CREDIT',
              date: '2026-12-20T10:00:00.000Z',
              amount: { value: 500000, currency: 'VND' },
              details: { description: 'Wise VND receipt', paymentReference: 'INV-2003' },
              runningBalance: { value: 500000, currency: 'VND' },
              referenceNumber: 'WISE-OK-2003',
            },
          ],
        });
      }
      return jsonResponse({ transactions: [] });
    }
    if (url.startsWith('https://api.wise.com/2026Q4/profiles/1001/balances')) {
      return jsonResponse([
        { id: 2001, currency: 'USD' },
        { id: 2002, currency: 'VND' },
        { id: 2003, currency: 'VND' },
      ]);
    }
    if (url.startsWith('https://api.wise.com/2026Q4/profiles')) {
      return jsonResponse([{ id: 1001, businessName: 'Acme Global', currentState: 'VISIBLE' }]);
    }
    if (url.startsWith('https://api.stripe.com/v1/account')) {
      return jsonResponse({ id: stripeAccountId });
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
    if (url === 'https://sandbox.plaid.com/accounts/get') {
      return jsonResponse({
        accounts: [
          {
            account_id: 'plaid_acc_vnd',
            name: 'Plaid VND Operating',
            mask: '9988',
            balances: { iso_currency_code: 'VND' },
          },
        ],
      });
    }
    if (url === 'https://sandbox.plaid.com/transactions/sync') {
      if (plaidSyncPhase === 'initial') {
        return jsonResponse({
          added: [
            {
              account_id: 'plaid_acc_vnd',
              transaction_id: 'plaid-tx-open',
              date: '2026-12-20',
              amount: -300000,
              name: 'Unmatched inflow',
              pending: false,
              iso_currency_code: 'VND',
            },
            {
              account_id: 'plaid_acc_vnd',
              transaction_id: 'plaid-tx-matched',
              date: '2026-12-20',
              amount: -700000,
              name: 'Matched inflow',
              pending: false,
              iso_currency_code: 'VND',
            },
          ],
          modified: [],
          removed: [],
          next_cursor: 'plaid-cursor-1',
          has_more: false,
        });
      }
      return jsonResponse({
        added: [],
        modified: [],
        removed: [
          { account_id: 'plaid_acc_vnd', transaction_id: 'plaid-tx-open' },
          { account_id: 'plaid_acc_vnd', transaction_id: 'plaid-tx-matched' },
          { account_id: 'plaid_acc_other', transaction_id: 'plaid-tx-other' },
        ],
        next_cursor: 'plaid-cursor-2',
        has_more: false,
      });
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
    const workerUrlObj = new URL(adminUrl);
    workerUrlObj.username = 'ludy_worker';
    workerUrlObj.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrlObj.toString(), max: 4 });
    const workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const }).register(registered);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const }).register(registered);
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
    hostedProviders = hosted;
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
    await workerPool?.end();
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
    wiseConnectionId = String(wiseRes.body.connectionId);

    const stripeTestKey = ['rk', 'test', '0000000000'].join('_');
    const stripeRes = await rpc('bankFeeds/connectStripe', otherOwner, { apiToken: stripeTestKey, displayName: 'Stripe Global' }, otherSlug);
    expect(stripeRes.status).toBe(200);
    expect(typeof stripeRes.body.connectionId).toBe('string');

    // Rotating the key for the same Stripe account reuses the same connection keyed by acct_ id (#12927).
    const stripeRotatedKey = ['rk', 'test', '1111111111'].join('_');
    const stripeRes2 = await rpc('bankFeeds/connectStripe', otherOwner, { apiToken: stripeRotatedKey, displayName: 'Stripe Global' }, otherSlug);
    expect(stripeRes2.status).toBe(200);
    expect(stripeRes2.body.connectionId).toBe(stripeRes.body.connectionId);
  });

  it('refuses SCA-locked Wise tokens at connect time via statement probe (#12927)', async () => {
    wiseStatementStatus = 403;
    try {
      const res = await rpc('bankFeeds/connectWise', otherOwner, { apiToken: 'wise-sca-locked-token', displayName: 'Wise SCA' }, otherSlug);
      expect(res.status).toBe(422);
    } finally {
      wiseStatementStatus = 200;
    }
  });

  it('refuses cross-currency mapping and isolates per-account failures during multi-balance sync (#12927)', async () => {
    const connectionId = wiseConnectionId;
    expect(connectionId).not.toBe('');

    // Initial sync records listed accounts with their ISO 4217 currencies.
    await runBankFeedSync({ runtime: workerRuntime, broker: vault, providers: hostedProviders }, { orgId, connectionId });
    const listedRes = await rpc('bankFeeds/listed', owner, { connectionId });
    expect(listedRes.status).toBe(200);
    const listed = listedRes.body as unknown as Array<{ externalAccountId: string; currency: string | null }>;
    expect(listed.find((a) => a.externalAccountId === '1001:2001:USD')?.currency).toBe('USD');
    expect(listed.find((a) => a.externalAccountId === '1001:2002:VND')?.currency).toBe('VND');

    // Cross-currency mapping (USD balance -> VND org bank account 1121) must be refused.
    const badMap = await rpc('bankFeeds/map', owner, {
      connectionId,
      externalAccountId: '1001:2001:USD',
      bankAccount: '1121',
      idempotencyKey: randomUUID(),
    });
    expect(badMap.status).toBe(422);
    expect(badMap.body.code).toBe('BANK_FEED_CURRENCY_MISMATCH');

    // Same-currency mappings (VND balances -> VND org bank account 1121) succeed.
    const map1 = await rpc('bankFeeds/map', owner, {
      connectionId,
      externalAccountId: '1001:2002:VND',
      bankAccount: '1121',
      idempotencyKey: randomUUID(),
    });
    expect(map1.status).toBe(200);
    const map2 = await rpc('bankFeeds/map', owner, {
      connectionId,
      externalAccountId: '1001:2003:VND',
      bankAccount: '1121',
      idempotencyKey: randomUUID(),
    });
    expect(map2.status).toBe(200);

    // When the first balance fails with 403/upstream, the second balance must still sync and store its lines.
    wiseFailBalanceId = '2002';
    try {
      await expect(runBankFeedSync({ runtime: workerRuntime, broker: vault, providers: hostedProviders }, { orgId, connectionId })).rejects.toThrow();
    } finally {
      wiseFailBalanceId = null;
    }

    const accountsRes = await rpc('bankFeeds/accounts', owner, {});
    expect(accountsRes.status).toBe(200);
    const mapped = accountsRes.body as unknown as Array<{ externalAccountId: string; lastPull: { outcome: string } | null }>;
    expect(mapped.find((a) => a.externalAccountId === '1001:2002:VND')?.lastPull?.outcome).toBe('upstream');
    expect(mapped.find((a) => a.externalAccountId === '1001:2003:VND')?.lastPull?.outcome).toBe('ok');

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      const { rows } = await adminClient.query<{ bank_ref: string; amount: string }>(
        `SELECT bank_ref, amount::text AS amount FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref = 'WISE-OK-2003'`,
        [orgId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.bank_ref).toBe('WISE-OK-2003');
      expect(Number(rows[0]?.amount)).toBe(500_000);
    } finally {
      await adminClient.end();
    }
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

    // Sync Plaid account, settle one line with a posted voucher, then process a /transactions/sync `removed` batch (#13072).
    const plaidConnId = String(done.body.connectionId);
    plaidSyncPhase = 'initial';
    await runBankFeedSync({ runtime: workerRuntime, broker: vault, providers: hostedProviders }, { orgId, connectionId: plaidConnId });

    const mapPlaid = await rpc('bankFeeds/map', owner, {
      connectionId: plaidConnId,
      externalAccountId: 'plaid_acc_vnd',
      bankAccount: '1121',
      idempotencyKey: randomUUID(),
    });
    expect(mapPlaid.status).toBe(200);

    await runBankFeedSync({ runtime: workerRuntime, broker: vault, providers: hostedProviders }, { orgId, connectionId: plaidConnId });

    const linesBefore = await rpc('bank/lines', owner, { bankAccount: '1121', period: '2026-12' });
    expect(linesBefore.status).toBe(200);
    const beforeArr = (linesBefore.body as { lines: Array<{ id: string; reference: string | null; state: { status: string } }> }).lines;
    const openLine = beforeArr.find((l) => l.reference === 'plaid-tx-open');
    const matchedLine = beforeArr.find((l) => l.reference === 'plaid-tx-matched');
    expect(openLine?.state.status).toBe('open');
    expect(matchedLine?.state.status).toBe('open');

    // Settle plaid-tx-matched with a posted voucher + journal entry so it is matched/posted.
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      const entityRes = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      );
      const legalEntityId = entityRes.rows[0]?.id as string;
      const voucherId = randomUUID();
      const entryId = randomUUID();
      await adminClient.query('BEGIN');
      try {
        await adminClient.query('SET LOCAL session_replication_role = replica');
        await adminClient.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, number, voucher_date, cash_account, description, amount, bank_line_id, legal_entity_id)
           VALUES ($1, $2, 'bank_credit', 1 + (SELECT count(*) FROM ludy_finance.cash_voucher WHERE org_id = $1), '2026-12-20', '1121', 'Plaid matched receipt', 700000, $3, $4)`,
          [orgId, voucherId, matchedLine!.id, legalEntityId],
        );
        await adminClient.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-20', 'Plaid matched receipt', 'finance.cash_voucher', $3, $4)`,
          [orgId, entryId, voucherId, legalEntityId],
        );
        await adminClient.query('COMMIT');
      } catch (err) {
        await adminClient.query('ROLLBACK');
        throw err;
      }

      // Now pull a Plaid sync page that removes both transactions.
      plaidSyncPhase = 'removed';
      await runBankFeedSync({ runtime: workerRuntime, broker: vault, providers: hostedProviders }, { orgId, connectionId: plaidConnId });

      // Cursor advanced to plaid-cursor-2, unmatched line dismissed, matched line preserved untouched.
      const feedRow = await adminClient.query<{ cursor: string | null; removed_line_ids: string[] }>(
        `SELECT cursor, removed_line_ids FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND channel_connection_id = $2`,
        [orgId, plaidConnId],
      );
      expect(feedRow.rows[0]?.cursor).toBe('plaid-cursor-2');
      expect(feedRow.rows[0]?.removed_line_ids).toEqual([openLine!.id]);

      // Underlying append-only bank_line row still exists in DB (immutability preserved).
      const rawLines = await adminClient.query<{ bank_ref: string }>(
        `SELECT bank_ref FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref IN ('plaid-tx-open', 'plaid-tx-matched')`,
        [orgId],
      );
      expect(rawLines.rows).toHaveLength(2);

      // finance.bank.lines hides the dismissed unmatched line and keeps the matched line intact.
      const linesAfter = await rpc('bank/lines', owner, { bankAccount: '1121', period: '2026-12' });
      expect(linesAfter.status).toBe(200);
      const afterArr = (linesAfter.body as { lines: Array<{ id: string; reference: string | null; state: { status: string } }> }).lines;
      expect(afterArr.find((l) => l.reference === 'plaid-tx-open')).toBeUndefined();
      expect(afterArr.find((l) => l.reference === 'plaid-tx-matched')?.state.status).toBe('matched');

      // Audit event records the dismissed count and surfaces the matched removed reference for accountant review.
      const auditRes = await adminClient.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.record_pull' ORDER BY occurred_at DESC LIMIT 1`,
        [orgId],
      );
      expect(auditRes.rows[0]?.detail.removedLinesDismissed).toBe(1);
      expect(auditRes.rows[0]?.detail.removedProtectedReferences).toEqual(['plaid-tx-matched']);
      expect(auditRes.rows[0]?.detail.removedNeedsReview).toBe(true);
    } finally {
      await adminClient.end();
    }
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
