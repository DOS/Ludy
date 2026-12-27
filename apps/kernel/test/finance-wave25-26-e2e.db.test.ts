// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end offline sandbox DB integration suite for Waves 25 and 26 (Wave 27-4, Refs #13003).
// Runs against real PostgreSQL 17 with zero external network calls, zero production changes, and zero weakened invariants:
//   1. Tingee sandbox payment-link & VA -> signed webhook settle -> human-approved voucher proposal + tenant isolation.
//   2. Tingee sandbox supplier batch payout -> 24h new-bank-account hold & VND cap guard -> R3 approval ->
//      sandbox dispatch & signed webhook reconcile -> human-approved settlement (zero auto-post) + tenant isolation.
//   3. Global Open Banking sandbox connect & sync (Wise, Stripe, Plaid, GoCardless) + CSRF & tenant isolation.
//   4. Dual Cash + Accrual P&L bridge identity, Recurring Customer Invoice draft generation (human-approved before send),
//      and External Accountant Period Review Hub query/sign-off + tenant isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bankFeedHostedProviders, type Fetch } from '@ludy/bank-feed';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CashBasisPnl,
  FinanceOverview,
  PaymentCollectionIntentView,
  PeriodReviewQueryRow,
  PeriodReviewSignoffView,
  PeriodReviewSummaryOut,
  RecurringSalesInvoice,
  RecurringSalesInvoiceGenerateForMonthResult,
  RecurringSalesInvoiceList,
  VirtualAccountAssignmentView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  parseVaultKey,
  Runtime,
  sha256Hex,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  vietnamTimestamp,
} from '@ludy/payment-collection';
import {
  createSandboxDisbursementProvider,
  signTingeeDisbursementPayload,
  vietnamTimestamp as disbursementVietnamTimestamp,
} from '@ludy/payment-disbursement';
import { createAuthenticator } from '../src/auth.ts';
import { runBankFeedSync } from '../src/bank-feed-sync.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { acceptPaymentCollectionWebhook } from '../src/payment-collection-hook.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-wave25-26-e2e-0123456789';
const JWT_ISSUER = 'ludy-auth';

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

interface HttpAccount {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const suite = ADMIN ? describe : describe.skip;

suite('Waves 25-26 offline sandbox E2E integration (#13003)', () => {
  const dbName = `ludy_test_w25_26_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const prevDisbursementSandbox = process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;

  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let vault: CredentialVault;
  let app: ReturnType<typeof createHttpApp>;
  let hostedBankFeeds: ReturnType<typeof bankFeedHostedProviders>;
  let lastGocardlessRef = '';

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-w25-26-test', key: randomBytes(32) };

  const asUser = (userId: string, freshMfa = true) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: freshMfa ? Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000) - 3600,
  });

  const DISBURSEMENT_SYSTEM = { type: 'system' as const, component: 'finance.disbursement.worker' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function unguarded<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  const seedIdentity = (label: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@example.com`,
      name: `User ${label}`,
    });

  async function tokenFor(who: HttpAccount, mfa = true): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claims = mfa
      ? {
          role: 'authenticated',
          email: who.email,
          session_id: who.session,
          aal: 'aal2',
          amr: [{ method: 'totp', timestamp: now }],
          is_anonymous: false,
        }
      : { role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false };
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(path: string, who: HttpAccount, input: unknown, orgSlug: string | null, mfa = true) {
    const token = await tokenFor(who, mfa);
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(orgSlug ? { 'x-ludy-org': orgSlug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  // Deterministic offline fetch mock for Global Open Banking adapters (Wise, Stripe, Plaid, GoCardless).
  const offlineOpenBankingFetch: Fetch = async (url, init) => {
    if (url.includes('/statement.json')) {
      return jsonResponse({
        transactions: [
          {
            type: 'CREDIT',
            referenceNumber: 'WISE-TX-001',
            date: '2026-10-15T10:00:00Z',
            amount: { value: 250.5, currency: 'USD' },
            details: { description: 'Client retainer USD' },
            runningBalance: { value: 1250.5, currency: 'USD' },
          },
        ],
      });
    }
    if (url.startsWith('https://api.wise.com/2026Q4/profiles/1001/balances')) {
      return jsonResponse([{ id: 2001, currency: 'USD', name: 'Wise USD Main' }]);
    }
    if (url.startsWith('https://api.wise.com/2026Q4/profiles')) {
      return jsonResponse([{ id: 1001, businessName: 'Acme Global', currentState: 'VISIBLE' }]);
    }
    if (url.startsWith('https://api.stripe.com/v1/account')) {
      return jsonResponse({ id: 'acct_sbx_w27_001' });
    }
    if (url.startsWith('https://api.stripe.com/v1/balance_transactions')) {
      return jsonResponse({
        data: [
          {
            id: 'txn_sbx_001',
            created: 1792058400,
            amount: 5000,
            fee: 100,
            net: 4900,
            currency: 'usd',
            description: 'Stripe payout order',
            type: 'charge',
          },
        ],
        has_more: false,
      });
    }
    if (url.startsWith('https://api.stripe.com/v1/balance')) {
      return jsonResponse({ available: [{ currency: 'usd', amount: 4900 }], pending: [] });
    }
    if (url === 'https://sandbox.plaid.com/link/token/create') {
      return jsonResponse({ link_token: 'link-sandbox-w27-1', expiration: '2026-12-30T00:00:00Z' });
    }
    if (url === 'https://sandbox.plaid.com/item/public_token/exchange') {
      return jsonResponse({ access_token: 'access-sandbox-w27-1', item_id: 'item-sandbox-w27-1' });
    }
    if (url === 'https://sandbox.plaid.com/accounts/get') {
      return jsonResponse({
        accounts: [{ account_id: 'plaid-acc-1', name: 'Mercury Checking', mask: '4321', balances: { iso_currency_code: 'USD' } }],
      });
    }
    if (url === 'https://sandbox.plaid.com/transactions/sync') {
      return jsonResponse({ added: [], modified: [], removed: [], next_cursor: 'plaid-cursor-1', has_more: false });
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/token/new/') {
      return jsonResponse({ access: 'gc-jwt-w27-1' });
    }
    if (url.startsWith('https://bankaccountdata.gocardless.com/api/v2/institutions/')) {
      return jsonResponse([{ id: 'REVOLUT_REVOGB21', name: 'Revolut', bic: 'REVOGB21' }]);
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/requisitions/' && init?.method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      lastGocardlessRef = String(body.reference ?? '');
      return jsonResponse(
        { id: '11111111-2222-3333-4444-555555555555', link: 'https://ob.gocardless.com/psd2/start/req/REVOLUT' },
        201,
      );
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/requisitions/11111111-2222-3333-4444-555555555555/') {
      return jsonResponse({
        id: '11111111-2222-3333-4444-555555555555',
        status: 'LN',
        reference: lastGocardlessRef,
        accounts: ['gc-acct-uuid-1'],
      });
    }
    if (url === 'https://bankaccountdata.gocardless.com/api/v2/accounts/gc-acct-uuid-1/details/') {
      return jsonResponse({ account: { iban: 'GB29NWBK60161331926819', currency: 'GBP', name: 'Revolut GBP' } });
    }
    if (url.startsWith('https://bankaccountdata.gocardless.com/api/v2/accounts/gc-acct-uuid-1/transactions/')) {
      return jsonResponse({ transactions: { booked: [] } });
    }
    return jsonResponse({}, 404);
  };

  beforeAll(async () => {
    process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = 'true';

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrlObj.toString(), max: 4 });
    db = createDb(pool);

    vault = new CredentialVault([rootKey]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

    const registered = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register(registered);

    const workerUrlObj = new URL(adminUrl);
    workerUrlObj.username = 'ludy_worker';
    workerUrlObj.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrlObj.toString(), max: 4 });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register(registered);

    const config = loadConfig({
      DATABASE_URL: appUrlObj.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    hostedBankFeeds = bankFeedHostedProviders({
      tingee: false,
      wise: true,
      stripe: true,
      plaid: true,
      plaidSandbox: true,
      plaidClientId: 'plaid-sbx-cid',
      plaidSecret: 'plaid-sbx-sec',
      gocardless: true,
      gocardlessSecretId: 'gc-sbx-id',
      gocardlessSecretKey: 'gc-sbx-key',
      fetchImpl: offlineOpenBankingFetch,
    });

    app = createHttpApp({
      config,
      runtime: rt,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: {
        broker: vault,
        sandbox: false,
        bankFeedHosted: hostedBankFeeds,
        publicUrl: 'https://app.ludy.test',
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (prevDisbursementSandbox === undefined) {
      delete process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;
    } else {
      process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = prevDisbursementSandbox;
    }
    await pool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  }, 30_000);

  it('Journey 1 (Wave 25-1): Tingee sandbox payment-link & VA -> signed webhook settle -> human-approved voucher proposal + tenant isolation', async () => {
    const ownerA = await seedIdentity('paycol-a');
    const ownerB = await seedIdentity('paycol-b');
    const orgA = await createOrg(rt, asUser(ownerA), `PayCol Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `PayCol Org B ${randomUUID().slice(0, 6)}`);

    const vaA = (await rt.execute(
      'finance.payment_collection.assign_va',
      {
        provider: 'sandbox',
        scopeKind: 'invoice',
        referenceId: 'INV-W25-001',
        accountNumber: '99887766554433',
        accountName: 'CONG TY PAYCOL A',
        bankCode: 'MB',
        expectedAmount: '2500000.00',
        currency: 'VND',
      },
      { orgId: orgA.orgId, actor: asUser(ownerA) },
    )) as VirtualAccountAssignmentView;

    const intentA = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-W25-001',
        amount: '2500000.00',
        currency: 'VND',
        description: 'Sandbox invoice payment link',
      },
      { orgId: orgA.orgId, actor: asUser(ownerA) },
    )) as PaymentCollectionIntentView;

    // Cross-tenant isolation: Org B sees zero intents/VAs and cannot cancel Org A's intent.
    const intentsB = (await rt.query(
      'finance.payment_collection.list_intents',
      { limit: 20 },
      { orgId: orgB.orgId, actor: asUser(ownerB) },
    )) as PaymentCollectionIntentView[];
    expect(intentsB).toEqual([]);
    await expect(
      rt.execute('finance.payment_collection.cancel_intent', { intentId: intentA.id }, { orgId: orgB.orgId, actor: asUser(ownerB) }),
    ).rejects.toMatchObject({ status: 404 });

    // Deliver signed offline sandbox webhook matching Org A's VA & intent.
    const now = new Date('2026-10-15T09:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };
    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-SBX-W25-001',
        amount: '2500000.00',
        accountNumber: vaA.accountNumber,
        paidAt: now.toISOString(),
      }),
    );
    const ts = vietnamTimestamp(now, true);
    const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);

    const outcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      { orgId: orgA.orgId, headers: { 'x-request-timestamp': ts, 'x-signature': sig }, body: bodyBytes },
      now.getTime(),
    );
    expect(outcome.status).toBe(200);
    if (outcome.status !== 200) return;
    expect(outcome.result.matched).toBe(true);
    expect(outcome.result.vaAssignmentId).toBe(vaA.id);
    expect(outcome.result.intentId).toBe(intentA.id);
    expect(outcome.result.proposalId).toBeTruthy();

    // Zero auto-post: before human approval, journal_entry count is 0 and proposal is pending.
    const beforeApprove = await admin(async (c) => {
      const je = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [
        orgA.orgId,
      ]);
      const prop = await c.query<{ status: string }>('SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        outcome.result.proposalId,
      ]);
      return { jeCount: Number(je.rows[0]?.cnt ?? '0'), propStatus: prop.rows[0]?.status };
    });
    expect(beforeApprove).toEqual({ jeCount: 0, propStatus: 'pending' });

    // Human approves the voucher proposal -> journal entry is posted only now.
    await rt.execute(
      'kernel.proposal.approve',
      { id: outcome.result.proposalId, revision: 1 },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const afterApprove = await admin(async (c) => {
      const jeA = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [
        orgA.orgId,
      ]);
      const jeB = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [
        orgB.orgId,
      ]);
      return { a: Number(jeA.rows[0]?.cnt ?? '0'), b: Number(jeB.rows[0]?.cnt ?? '0') };
    });
    expect(afterApprove).toEqual({ a: 1, b: 0 });
  });

  it('Journey 2 (Wave 26-1): Tingee sandbox supplier batch payout -> 24h hold & VND cap guard -> R3 approval -> webhook reconcile -> human-approved settlement (zero auto-post)', async () => {
    const ownerA = await seedIdentity('disb-owner-a');
    const ownerB = await seedIdentity('disb-owner-b');
    const orgA = await createOrg(rt, asUser(ownerA), `Disb Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Disb Org B ${randomUUID().slice(0, 6)}`);

    const supplierId = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Sandbox')", [
        orgA.orgId,
        supplierId,
      ]),
    );

    // Add a fresh supplier bank account (single-owner org triggers 24h hold on newly added bank accounts).
    await rt.execute(
      'finance.supplier_bank_account.add',
      {
        partyId: supplierId,
        bankName: 'Vietcombank',
        accountHolder: 'NCC Sandbox Ltd',
        accountNumber: '012345678901',
      },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    async function seedPurchaseDoc(totalVnd: string): Promise<string> {
      const docId = randomUUID();
      const entryId = randomUUID();
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, '2026-10-05', $5::numeric, 0, $5::numeric)`,
          [orgA.orgId, docId, supplierId, `HD-${docId.slice(0, 6)}`, totalVnd],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, '2026-10-05', 'Purchase invoice', 'finance.purchase_document', $3)`,
          [orgA.orgId, entryId, docId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
           VALUES ($1, $2, 1, '6422', $3, 0, NULL), ($1, $2, 2, '331', 0, $3, $4)`,
          [orgA.orgId, entryId, totalVnd, supplierId],
        );
        await c.query('COMMIT');
      });
      return docId;
    }

    async function approveSupplierPayment(docId: string): Promise<{ id: string; payable_after: Date | null }> {
      const req = (await rt.execute(
        'kernel.proposal.request',
        { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: docId } },
        { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
      )) as { proposalId: string };
      await rt.execute(
        'kernel.proposal.approve',
        { id: req.proposalId, revision: 1 },
        { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
      );
      const rows = await admin(async (c) => {
        const r = await c.query<{ id: string; payable_after: Date | null }>(
          'SELECT id, payable_after FROM ludy_finance.supplier_payment WHERE org_id = $1 AND purchase_document_id = $2',
          [orgA.orgId, docId],
        );
        return r.rows;
      });
      return rows[0]!;
    }

    const doc1 = await seedPurchaseDoc('1000000');
    const pay1 = await approveSupplierPayment(doc1);
    expect(pay1.payable_after).not.toBeNull();

    // Layer 2 guard 1: 24-hour hold on new bank account refuses batch prepare.
    await expect(
      rt.execute(
        'finance.disbursement_batch.prepare',
        { provider: 'disbursement_sandbox', supplierPaymentIds: [pay1.id] },
        { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_HELD', status: 409 });

    // Simulate 24h hold elapsed for pay1, and seed an over-cap payment (60,000,000 VND > 50,000,000 VND default batch cap).
    const docOverCap = await seedPurchaseDoc('60000000');
    const payOverCap = await approveSupplierPayment(docOverCap);
    await unguarded(async (c) => {
      await c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA.orgId, [pay1.id, payOverCap.id]],
      );
    });

    // Layer 2 guard 2: VND batch cap refuses over-cap batch.
    await expect(
      rt.execute(
        'finance.disbursement_batch.prepare',
        { provider: 'disbursement_sandbox', supplierPaymentIds: [payOverCap.id] },
        { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'DISBURSEMENT_CAP_EXCEEDED', status: 422 });

    // Cross-tenant guard: Org B cannot prepare a batch using Org A's supplier payment ID.
    await expect(
      rt.execute(
        'finance.disbursement_batch.prepare',
        { provider: 'disbursement_sandbox', supplierPaymentIds: [pay1.id] },
        { orgId: orgB.orgId, actor: asUser(ownerB), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404 });

    // Layer 2 R3 proposal request + fresh MFA approval creates queued disbursement batch.
    const batchReq = (await rt.execute(
      'kernel.proposal.request',
      {
        command: 'finance.disbursement_batch.approve_dispatch',
        input: { provider: 'disbursement_sandbox', supplierPaymentIds: [pay1.id] },
      },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    )) as { proposalId: string };

    // Stale MFA is refused on R3 disbursement approval.
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: batchReq.proposalId, revision: 1 },
        { orgId: orgA.orgId, actor: asUser(ownerA, false), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    await rt.execute(
      'kernel.proposal.approve',
      { id: batchReq.proposalId, revision: 1 },
      { orgId: orgA.orgId, actor: asUser(ownerA, true), idempotencyKey: randomUUID() },
    );

    const [batchRow] = await admin(async (c) => {
      const r = await c.query<{ id: string; status: string }>(
        'SELECT id, status FROM ludy_finance.disbursement_batch WHERE org_id = $1 AND proposal_id = $2',
        [orgA.orgId, batchReq.proposalId],
      );
      return r.rows;
    });
    expect(batchRow?.status).toBe('queued');

    const [itemRow] = await admin(async (c) => {
      const r = await c.query<{ idempotency_key: string; amount: string; status: string }>(
        'SELECT idempotency_key, amount::text, status FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [orgA.orgId, batchRow!.id],
      );
      return r.rows;
    });
    expect(itemRow?.status).toBe('queued');

    // System worker marks batch submitting and dispatches via offline sandbox provider.
    const markRes = (await workerRt.execute(
      'finance.disbursement_batch.mark_submitting',
      { batchId: batchRow!.id },
      { orgId: orgA.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { ready: boolean };
    expect(markRes.ready).toBe(true);

    const now = new Date('2026-10-15T10:00:00.000Z');
    const sandboxProvider = createSandboxDisbursementProvider({ now: () => now });
    const submitted = await sandboxProvider.submitBatch('', {
      batchId: batchRow!.id,
      items: [
        {
          idempotencyKey: itemRow!.idempotency_key,
          amount: '1000000.0000',
          currency: 'VND',
          beneficiaryBankCode: 'VCB',
          beneficiaryAccountNumber: '012345678901',
          beneficiaryAccountName: 'NCC Sandbox Ltd',
          description: 'Sandbox supplier payout',
        },
      ],
    });
    expect(submitted[0]?.status).toBe('submitted');

    // Verify signed sandbox webhook and reconcile status.
    const hookSecret = 'sandbox-disbursement-secret';
    const hookTs = disbursementVietnamTimestamp(now);
    const hookPayload = JSON.stringify({
      transactionId: submitted[0]!.providerTxId!,
      clientTransactionId: itemRow!.idempotency_key,
      status: 'succeeded',
      amount: '1000000.0000',
      settledAt: now.toISOString(),
    });
    const hookSig = signTingeeDisbursementPayload(hookSecret, hookTs, hookPayload);
    const verdict = sandboxProvider.verifyWebhook(hookSecret, {
      timestamp: hookTs,
      signature: hookSig,
      rawBody: hookPayload,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;

    const reconciled = (await workerRt.execute(
      'finance.disbursement.reconcile_status',
      {
        provider: 'disbursement_sandbox',
        idempotencyKey: verdict.event.idempotencyKey,
        status: verdict.event.status,
        providerTxId: verdict.event.externalTxId,
        externalTxId: verdict.event.externalTxId,
        signatureSha512: verdict.event.signatureSha512,
        reportedAmount: verdict.event.amount,
        settledAt: verdict.event.settledAt,
      },
      { orgId: orgA.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { status: string; voucherProposalId: string | null };

    expect(reconciled.status).toBe('succeeded');
    expect(reconciled.voucherProposalId).toBeTruthy();

    // Layer 3 zero auto-post check: supplier_payment is still 'approved' and no cash_voucher exists before human approval.
    const preSettlement = await admin(async (c) => {
      const sp = await c.query<{ status: string }>('SELECT status FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        pay1.id,
      ]);
      const cv = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.cash_voucher WHERE org_id = $1', [
        orgA.orgId,
      ]);
      return { spStatus: sp.rows[0]?.status, voucherCount: Number(cv.rows[0]?.cnt ?? '0') };
    });
    expect(preSettlement).toEqual({ spStatus: 'approved', voucherCount: 0 });

    // Human approves the reconciliation voucher proposal -> bank_debit voucher & journal entry are posted.
    await rt.execute(
      'kernel.proposal.approve',
      { id: reconciled.voucherProposalId!, revision: 1 },
      { orgId: orgA.orgId, actor: asUser(ownerA, true), idempotencyKey: randomUUID() },
    );

    const postSettlement = await admin(async (c) => {
      const cv = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.cash_voucher WHERE org_id = $1', [
        orgA.orgId,
      ]);
      return Number(cv.rows[0]?.cnt ?? '0');
    });
    expect(postSettlement).toBe(1);
  });

  it('Journey 3 (Waves 25-2 & 26-2): Global Open Banking sandbox connect & sync (Wise, Stripe, Plaid, GoCardless) + tenant isolation', async () => {
    const ownerA: HttpAccount = { subject: randomUUID(), email: 'ob-owner-a@example.com', session: randomUUID(), userId: '' };
    const ownerB: HttpAccount = { subject: randomUUID(), email: 'ob-owner-b@example.com', session: randomUUID(), userId: '' };

    for (const who of [ownerA, ownerB]) {
      const me = await rpc('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }

    const createdA = await rpc('org/create', ownerA, { name: 'Global Banking A', idempotencyKey: randomUUID() }, null);
    const createdB = await rpc('org/create', ownerB, { name: 'Global Banking B', idempotencyKey: randomUUID() }, null);
    expect(createdA.status).toBe(200);
    expect(createdB.status).toBe(200);
    const orgIdA = String(createdA.body.orgId);
    const slugA = String(createdA.body.slug);
    const orgIdB = String(createdB.body.orgId);
    const slugB = String(createdB.body.slug);

    // 1. Connect Wise
    const wiseConn = await rpc('bankFeeds/connectWise', ownerA, { apiToken: 'wise-sbx-tok', displayName: 'Wise USD' }, slugA);
    expect(wiseConn.status).toBe(200);
    const wiseConnId = String(wiseConn.body.connectionId);

    // 2. Connect Stripe
    const stripeKey = ['rk', 'test', 'w27sandbox001'].join('_');
    const stripeConn = await rpc('bankFeeds/connectStripe', ownerA, { apiToken: stripeKey, displayName: 'Stripe USD' }, slugA);
    expect(stripeConn.status).toBe(200);
    const stripeConnId = String(stripeConn.body.connectionId);

    // 3. Connect Plaid with CSRF + cross-org guard
    const plaidStart = await rpc('bankFeeds/plaidLinkStart', ownerA, { countryCodes: ['US'] }, slugA);
    expect(plaidStart.status).toBe(200);
    const plaidState = String(plaidStart.body.state);
    const plaidCrossOrg = await rpc(
      'bankFeeds/plaidLinkComplete',
      ownerB,
      { state: plaidState, publicToken: 'public-sandbox-w27' },
      slugB,
    );
    expect(plaidCrossOrg.status).toBe(400);
    const plaidConn = await rpc(
      'bankFeeds/plaidLinkComplete',
      ownerA,
      { state: plaidState, publicToken: 'public-sandbox-w27', displayName: 'Mercury US' },
      slugA,
    );
    expect(plaidConn.status).toBe(200);
    const plaidConnId = String(plaidConn.body.connectionId);

    // 4. Connect GoCardless
    const gcStart = await rpc('bankFeeds/gocardlessStart', ownerA, { institutionId: 'REVOLUT_REVOGB21' }, slugA);
    expect(gcStart.status).toBe(200);
    const gcConn = await rpc(
      'bankFeeds/gocardlessComplete',
      ownerA,
      { state: String(gcStart.body.state), displayName: 'Revolut UK' },
      slugA,
    );
    expect(gcConn.status).toBe(200);
    const gcConnId = String(gcConn.body.connectionId);

    // Run offline bank feed sync across all 4 global providers.
    const syncDeps = { runtime: workerRt, broker: vault, providers: hostedBankFeeds };
    for (const connectionId of [wiseConnId, stripeConnId, plaidConnId, gcConnId]) {
      const syncResult = await runBankFeedSync(syncDeps, { orgId: orgIdA, connectionId });
      expect(syncResult.accounts).toBeGreaterThanOrEqual(1);
    }

    // Tenant isolation: Org B has zero listed bank feed accounts across all providers.
    const listedA = await admin((c) =>
      c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1', [orgIdA]),
    );
    const listedB = await admin((c) =>
      c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1', [orgIdB]),
    );
    expect(Number(listedA.rows[0]?.cnt ?? '0')).toBeGreaterThanOrEqual(4);
    expect(Number(listedB.rows[0]?.cnt ?? '0')).toBe(0);
  });

  it('Journey 4 (Waves 25-3, 25-5, 25-6): Dual Cash+Accrual P&L bridge identity, Recurring Invoice draft generation, and External Accountant Period Review Hub', async () => {
    const ownerA = await seedIdentity('w25-owner-a');
    const ownerB = await seedIdentity('w25-owner-b');
    const extAcc = await seedIdentity('w25-ext-acc');
    const orgA = await createOrg(rt, asUser(ownerA), `Wave25 Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Wave25 Org B ${randomUUID().slice(0, 6)}`);

    const customerPartyId = randomUUID();
    const supplierPartyId = randomUUID();
    let entityA = '';

    await admin(async (c) => {
      const ent = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgA.orgId],
      );
      entityA = ent.rows[0]!.id;

      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [orgA.orgId, extAcc],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, extAcc, entityA, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email) VALUES
          ($1, $2, 'organization', 'Khach hang Dinh ky', '0312345678', 'billing@example.com'),
          ($1, $3, 'organization', 'Nha cung cap Dinh ky', '0398765432', 'ap@example.com')`,
        [orgA.orgId, customerPartyId, supplierPartyId],
      );

      // Seed deterministic 2026-10 accrual + cash journal entries:
      // 1) Credit sale 10,000,000 (DR 131 / CR 5111)
      // 2) Partial cash collection 6,000,000 (DR 1121 / CR 131) -> Delta AR = -4,000,000
      // 3) Expense on account 3,000,000 (DR 6422 / CR 331) -> Delta AP = +3,000,000
      // 4) Non-cash depreciation 1,000,000 (DR 6424 / CR 2141) -> Non-cash Dep = +1,000,000
      const entries: Array<{ id: string; date: string; desc: string; lines: Array<[string, string, string, string | null]> }> = [
        {
          id: randomUUID(),
          date: '2026-10-05',
          desc: 'Credit sale',
          lines: [
            ['131', '10000000', '0', customerPartyId],
            ['5111', '0', '10000000', null],
          ],
        },
        {
          id: randomUUID(),
          date: '2026-10-12',
          desc: 'Partial customer receipt',
          lines: [
            ['1121', '6000000', '0', null],
            ['131', '0', '6000000', customerPartyId],
          ],
        },
        {
          id: randomUUID(),
          date: '2026-10-15',
          desc: 'Supplier expense on account',
          lines: [
            ['6422', '3000000', '0', null],
            ['331', '0', '3000000', supplierPartyId],
          ],
        },
        {
          id: randomUUID(),
          date: '2026-10-28',
          desc: 'Monthly depreciation',
          lines: [
            ['6422', '1000000', '0', null],
            ['2141', '0', '1000000', null],
          ],
        },
      ];
      await c.query('BEGIN');
      try {
        for (const e of entries) {
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
             VALUES ($1, $2, $3, $4, $5, 'manual', $2)`,
            [orgA.orgId, e.id, entityA, e.date, e.desc],
          );
          for (let i = 0; i < e.lines.length; i++) {
            const [acct, debit, credit, party] = e.lines[i]!;
            await c.query(
              `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [orgA.orgId, e.id, i + 1, acct, debit, credit, party],
            );
          }
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // 4a. Dual Cash + Accrual P&L bridge identity
    const cashPnl = await rt.query<CashBasisPnl>(
      'finance.statements.cash_basis_pnl',
      { period: '2026-10', legalEntityId: entityA },
      { orgId: orgA.orgId, actor: asUser(ownerA) },
    );
    const bridge = cashPnl.bridge;
    const bridgeSum = money(bridge.accrualNetProfit)
      .plus(money(bridge.deltaAr))
      .plus(money(bridge.deltaAp))
      .plus(money(bridge.nonCashDepreciation))
      .plus(money(bridge.otherOperatingAdjustments));
    expect(bridgeSum.eq(money(bridge.cashNetOperatingProfit))).toBe(true);
    expect(money(bridge.accrualNetProfit).eq(money('6000000'))).toBe(true);
    expect(money(bridge.cashNetOperatingProfit).eq(money('6000000'))).toBe(true);

    const overviewCash = await rt.query<FinanceOverview>(
      'finance.overview',
      { range: 'this_month', asOf: '2026-10-31', legalEntityId: entityA, basis: 'cash' },
      { orgId: orgA.orgId, actor: asUser(ownerA) },
    );
    expect(overviewCash.empty).toBe(false);
    expect(overviewCash.cashBridge).toBeDefined();

    const overviewOrgB = await rt.query<FinanceOverview>(
      'finance.overview',
      { range: 'this_month', asOf: '2026-10-31', basis: 'cash' },
      { orgId: orgB.orgId, actor: asUser(ownerB) },
    );
    expect(overviewOrgB.empty).toBe(true);

    // 4b. Recurring Sales Invoice draft generation (unissued drafts, idempotent, zero auto-post; unified #13038)
    const tpl = await rt.execute<RecurringSalesInvoice>(
      'finance.recurring_sales_invoice.create',
      {
        name: 'Monthly Retainer Package',
        cadence: 'monthly',
        dayOfMonth: 15,
        startDate: '2026-01-01',
        currency: 'VND',
        attachPaymentLink: true,
        buyer: { kind: 'business', partyId: customerPartyId, name: 'Khach hang A' },
        lines: [{ description: 'Advisory retainer', quantity: '1', unitPrice: '8000000', vatRate: '10%' }],
      },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );

    const gen1 = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { month: '2026-10', scheduleIds: [tpl.id] },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    expect(gen1.created).toHaveLength(1);
    expect(gen1.created[0]?.total).toBe('8800000');

    // Re-running the same month is strictly idempotent.
    const gen2 = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { month: '2026-10', scheduleIds: [tpl.id] },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    expect(gen2.created).toHaveLength(0);
    expect(gen2.skipped[0]?.reason).toBe('already_generated');

    // Org B cannot see Org A's recurring sales invoice schedules.
    const listB = await rt.query<RecurringSalesInvoiceList>(
      'finance.recurring_sales_invoice.list',
      {},
      { orgId: orgB.orgId, actor: asUser(ownerB) },
    );
    expect(listB.items).toEqual([]);

    // 4c. External Accountant Period Review Hub query & sign-off lifecycle
    const reviewQuery = await rt.execute<PeriodReviewQueryRow>(
      'finance.period_review.query_create',
      {
        periodYm: '2026-10',
        legalEntityId: entityA,
        subject: 'Confirm October depreciation schedule',
        question: 'Please confirm asset useful life matches TT45.',
      },
      { orgId: orgA.orgId, actor: asUser(extAcc), idempotencyKey: randomUUID() },
    );
    expect(reviewQuery.status).toBe('open');

    const answered = await rt.execute<PeriodReviewQueryRow>(
      'finance.period_review.query_reply',
      { queryId: reviewQuery.id, legalEntityId: entityA, body: 'Confirmed, matches 36-month schedule.' },
      { orgId: orgA.orgId, actor: asUser(ownerA), idempotencyKey: randomUUID() },
    );
    expect(answered.status).toBe('answered');

    const resolved = await rt.execute<PeriodReviewQueryRow>(
      'finance.period_review.query_resolve',
      { queryId: reviewQuery.id, legalEntityId: entityA },
      { orgId: orgA.orgId, actor: asUser(extAcc), idempotencyKey: randomUUID() },
    );
    expect(resolved.status).toBe('resolved');

    const signoff = await rt.execute<PeriodReviewSignoffView>(
      'finance.period_review.signoff_set',
      { periodYm: '2026-10', legalEntityId: entityA, status: 'ready_for_filing', notes: 'Books verified for October 2026.' },
      { orgId: orgA.orgId, actor: asUser(extAcc), idempotencyKey: randomUUID() },
    );
    expect(signoff.status).toBe('ready_for_filing');

    const summaryA = await rt.query<PeriodReviewSummaryOut>(
      'finance.period_review.summary',
      { periodYm: '2026-10', legalEntityId: entityA, locale: 'vi' },
      { orgId: orgA.orgId, actor: asUser(extAcc) },
    );
    expect(summaryA.signoff?.status).toBe('ready_for_filing');
    expect(summaryA.canSignOff).toBe(true);

    // Org B cannot reply to Org A's period review query.
    await expect(
      rt.execute(
        'finance.period_review.query_reply',
        { queryId: reviewQuery.id, body: 'Cross-tenant hijack attempt' },
        { orgId: orgB.orgId, actor: asUser(ownerB), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
