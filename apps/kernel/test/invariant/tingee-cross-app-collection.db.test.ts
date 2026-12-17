// SPDX-License-Identifier: AGPL-3.0-only
// Security and integration invariants for Tingee payment collection Slice 3 (#9534, #6822):
//   1. CRM public quote resolution (quoteView) attaches live Tingee/sandbox paymentCollection when active,
//      falls back cleanly when absent, strips non-https URLs, never leaks orgId/internal IDs/secrets,
//      and enforces strict cross-tenant isolation.
//   2. eSign public deposit/installment resolver (ludy_sign.public_deposit_payment_collection) returns ONLY
//      payment collections belonging to the token's own envelope, blocks cross-envelope & cross-org probing,
//      and refuses confidential hr_contract envelopes.
//   3. Verified webhook arrival updates quote & eSign deposit intents to paid (immediately reflected on
//      public resolvers), emits finance.payment_collection.received to ludy_kernel.outbox_pending, and
//      queues ONLY a pending receipt-voucher proposal with ZERO auto-posted journal_entry rows.
// Keep this directory self-contained: import only package/app code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PAYMENT_COLLECTION_RECEIVED_EVENT,
  type Deal,
  type PaymentCollectionIntentView,
  type PipelineStage,
  type Quote,
  type QuoteLinkCreated,
  type QuoteSent,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  vietnamTimestamp,
} from '@ludy/payment-collection';
import { acceptPaymentCollectionWebhook } from '../../src/payment-collection-hook.ts';
import { quoteView } from '../../src/quote-link.ts';
import { runSignView, type SignBilling } from '../../src/sign-link.ts';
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
const suite = ADMIN ? describe : describe.skip;

const QUOTE_ITEM = {
  kind: 'item' as const,
  description: 'Goi dich vu ke toan',
  unit: 'goi',
  quantity: '1',
  unitPrice: '1000000',
  vatRate: '10%',
};

suite('Tingee payment collection cross-app integration invariants (#9534, #6822)', () => {
  const dbName = `ludy_test_tingee_xapp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrgWithSentQuote(label: string): Promise<{
    orgId: string;
    ownerId: string;
    quoteId: string;
    quoteNumber: string;
    quoteToken: string;
  }> {
    const ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@inv9534.test`,
      name: `Owner ${label}`,
    });
    const created = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    const orgId = created.orgId;
    const exec = <T>(cmd: string, input: unknown) =>
      rt.execute(cmd, input, { orgId, actor: asUser(ownerId) }) as Promise<T>;
    const query = <T>(q: string, input: unknown) =>
      rt.query(q, input, { orgId, actor: asUser(ownerId) }) as Promise<T>;

    const party = await exec<{ id: string }>('kernel.party.create', {
      kind: 'customer',
      name: `Customer ${label}`,
    });
    const stages = await query<PipelineStage[]>('crm.pipeline_stage.list', {});
    const stageId = stages[0]?.id;
    if (!stageId) throw new Error('Expected default CRM pipeline stage');
    const deal = await exec<Deal>('crm.deal.create', {
      partyId: party.id,
      stageId,
      title: `Deal ${label}`,
    });
    const draft = await exec<Quote>('crm.quote.save', { dealId: deal.id, lines: [] });
    const filled = await exec<Quote>('crm.quote.save', {
      quoteId: draft.id,
      version: draft.version,
      lines: [QUOTE_ITEM],
    });
    const sent = await exec<QuoteSent>('crm.quote.send', {
      quoteId: filled.id,
      version: filled.version,
      via: 'link',
    });
    const link = await exec<QuoteLinkCreated>('crm.quote.create_link', { quoteId: filled.id });
    return {
      orgId,
      ownerId,
      quoteId: filled.id,
      quoteNumber: sent.quote.number ?? '',
      quoteToken: link.token,
    };
  }

  async function seedSignEnvelopeWithDeposit(params: {
    orgId: string;
    ownerId: string;
    sourceKind: 'standalone' | 'hr_contract';
    memoToken: string;
    amount: string;
  }): Promise<{ envelopeId: string; rawToken: string }> {
    const fileId = randomUUID();
    const fileSha256 = sha256Hex(`pdf-${fileId}`);
    const storageKey = `org/${params.orgId}/sign/${fileId}.pdf`;
    const generation = `gen-${fileId}`;
    const envelopeId = randomUUID();
    const signerId = randomUUID();
    const tokenId = randomUUID();
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const depositId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, 'contract.pdf', 'application/pdf', 128, 'sign_document', $6)`,
        [params.orgId, fileId, fileSha256, storageKey, generation, params.ownerId],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, source_kind,
           source_file_id, source_storage_key, source_generation, source_sha256, created_by
         ) VALUES ($1, $2, $3, 'completed', $4, $5, $6, $7, $8, $9)`,
        [
          params.orgId,
          envelopeId,
          `Contract ${params.memoToken}`,
          params.sourceKind,
          fileId,
          storageKey,
          generation,
          fileSha256,
          params.ownerId,
        ],
      );
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, name, email, role_label, routing_order, status)
         VALUES ($1, $2, $3, 'Signer A', 'signer@inv9534.test', 'Ben B', 1, 'signed')`,
        [params.orgId, signerId, envelopeId],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, id, envelope_id, signer_id, token_sha256, expires_at, used_at, created_by)
         VALUES ($1, $2, $3, $4, $5, pg_catalog.now() + interval '7 days', pg_catalog.now(), $6)`,
        [params.orgId, tokenId, envelopeId, signerId, tokenHash, params.ownerId],
      );
      if (params.sourceKind !== 'hr_contract') {
        await c.query(
          `INSERT INTO ludy_sign.envelope_deposit (
             org_id, id, envelope_id, amount, amount_mode, currency, memo_token,
             snapshot_frozen_at, snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder
           ) VALUES (
             $1, $2, $3, $4, 'fixed', 'VND', $5,
             pg_catalog.now(), 'MB', 'MBBank', '0123456789', 'CONG TY TEST'
           )`,
          [params.orgId, depositId, envelopeId, params.amount, params.memoToken],
        );
      }
    });

    return { envelopeId, rawToken };
  }

  beforeAll(async () => {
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });

    const worker = new URL(adminUrl);
    worker.username = dbIds.roleName('ludy_worker');
    worker.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: worker.toString(), max: 4 }, dbIds);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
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
  });

  it('attaches safe paymentCollection on public CRM quote, enforces cross-tenant isolation, and syncs paid status + outbox + pending proposal on webhook', async () => {
    const orgA = await seedOrgWithSentQuote('quote-a');
    const orgB = await seedOrgWithSentQuote('quote-b');

    // 1. Before any collection intent exists, quoteView falls back cleanly with no paymentCollection.
    const beforeDoc = await quoteView(rt, { token: orgA.quoteToken });
    expect(beforeDoc).not.toBeNull();
    expect(beforeDoc?.paymentCollection).toBeUndefined();

    // 2. Create a sandbox payment collection intent for Org A's quote.
    const intentA = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'quote',
        referenceId: orgA.quoteId,
        amount: '1100000.00',
        currency: 'VND',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/quote-a',
        qrData: '00020101021238540010A00000072701240006970422011088880000110208QRIBFTTA5303704540711000005802VN6304ABCD',
        virtualAccountNumber: '8888000011',
        bankCode: 'MB',
        description: `Quote ${orgA.quoteNumber}`,
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as PaymentCollectionIntentView;

    // 3. Public quoteView for Org A exposes ONLY minimal safe checkout fields (never orgId/intentId).
    const activeDocA = await quoteView(rt, { token: orgA.quoteToken });
    expect(activeDocA?.paymentCollection).toEqual({
      provider: 'sandbox',
      status: 'pending',
      amount: '1100000',
      currency: 'VND',
      paymentUrl: 'https://sandbox.tingee.invalid/pay/quote-a',
      qrData: '00020101021238540010A00000072701240006970422011088880000110208QRIBFTTA5303704540711000005802VN6304ABCD',
      virtualAccountNumber: '8888000011',
      bankCode: 'MB',
      expiresAt: null,
      paidAt: null,
    });
    expect(Object.keys(activeDocA?.paymentCollection ?? {}).sort()).toEqual([
      'amount',
      'bankCode',
      'currency',
      'expiresAt',
      'paidAt',
      'paymentUrl',
      'provider',
      'qrData',
      'status',
      'virtualAccountNumber',
    ]);

    // 4. Org B's public quote NEVER sees Org A's payment collection intent.
    const docB = await quoteView(rt, { token: orgB.quoteToken });
    expect(docB?.paymentCollection).toBeUndefined();

    // 5. Verified webhook marks Org A's quote intent paid, emits outbox event, creates pending proposal, zero journals.
    const now = new Date('2026-12-17T08:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };
    const ts = vietnamTimestamp(now, true);
    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-QUOTE-9534-001',
        amount: '1100000.00',
        referenceId: orgA.quoteId,
        accountNumber: '8888000011',
        paidAt: now.toISOString(),
      }),
    );
    const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);
    const outcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': ts, 'x-signature': sig },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(outcome.status).toBe(200);
    if (outcome.status !== 200) return;
    expect(outcome.result.matched).toBe(true);
    expect(outcome.result.intentId).toBe(intentA.id);
    expect(outcome.result.proposalId).toBeTruthy();

    // 6. Public quoteView immediately reflects status: 'paid' and paidAt.
    const paidDocA = await quoteView(rt, { token: orgA.quoteToken });
    expect(paidDocA?.paymentCollection?.status).toBe('paid');
    expect(paidDocA?.paymentCollection?.paidAt).toBeTruthy();

    // 7. Outbox contains finance.payment_collection.received; proposal is pending; ZERO auto-posted journals.
    const dbState = await admin(async (c) => {
      const outbox = await c.query<{ topic: string; payload: Record<string, unknown> }>(
        'SELECT topic, payload FROM ludy_kernel.outbox_pending WHERE org_id = $1 AND topic = $2',
        [orgA.orgId, PAYMENT_COLLECTION_RECEIVED_EVENT],
      );
      const proposals = await c.query<{ id: string; status: string; command: string }>(
        'SELECT id, status, command FROM ludy_kernel.proposal WHERE org_id = $1',
        [orgA.orgId],
      );
      const journals = await c.query<{ id: string }>(
        'SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1',
        [orgA.orgId],
      );
      return { outbox: outbox.rows, proposals: proposals.rows, journalCount: journals.rows.length };
    });
    expect(dbState.outbox).toHaveLength(1);
    expect(dbState.outbox[0]?.payload).toMatchObject({
      provider: 'sandbox',
      intentId: intentA.id,
      referenceKind: 'quote',
      referenceId: orgA.quoteId,
      proposalId: outcome.result.proposalId,
    });
    expect(dbState.proposals).toHaveLength(1);
    expect(dbState.proposals[0]).toMatchObject({
      id: outcome.result.proposalId,
      status: 'pending',
      command: 'finance.voucher.record',
    });
    expect(dbState.journalCount).toBe(0);
  });

  it('enforces eSign envelope ownership, confidential hr_contract denial, https-only URLs, and deposit webhook sync', async () => {
    const orgA = await seedOrgWithSentQuote('sign-a');
    const orgB = await seedOrgWithSentQuote('sign-b');

    const envA1 = await seedSignEnvelopeWithDeposit({
      orgId: orgA.orgId,
      ownerId: orgA.ownerId,
      sourceKind: 'standalone',
      memoToken: 'CK-ENVA1111',
      amount: '5000000',
    });
    const envA2 = await seedSignEnvelopeWithDeposit({
      orgId: orgA.orgId,
      ownerId: orgA.ownerId,
      sourceKind: 'standalone',
      memoToken: 'CK-ENVA2222',
      amount: '2500000',
    });
    const envHr = await seedSignEnvelopeWithDeposit({
      orgId: orgA.orgId,
      ownerId: orgA.ownerId,
      sourceKind: 'hr_contract',
      memoToken: 'CK-HRSECRET',
      amount: '3000000',
    });
    const envB = await seedSignEnvelopeWithDeposit({
      orgId: orgB.orgId,
      ownerId: orgB.ownerId,
      sourceKind: 'standalone',
      memoToken: 'CK-ENVB3333',
      amount: '4000000',
    });

    await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'deposit',
        referenceId: 'CK-ENVA1111',
        amount: '5000000.00',
        currency: 'VND',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/deposit-a1',
        qrData: 'VIETQR-DEP-A1',
        virtualAccountNumber: '9999000011',
        bankCode: 'VCB',
        description: 'Deposit CK-ENVA1111',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    );
    await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'deposit',
        referenceId: 'CK-ENVA2222',
        amount: '2500000.00',
        currency: 'VND',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/deposit-a2',
        qrData: 'VIETQR-DEP-A2',
        virtualAccountNumber: '9999000022',
        bankCode: 'VCB',
        description: 'Deposit CK-ENVA2222',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    );
    await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'deposit',
        referenceId: 'CK-HRSECRET',
        amount: '3000000.00',
        currency: 'VND',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/hr-secret',
        description: 'HR deposit',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    );

    const signBilling: SignBilling = { entitlements: async () => ['sign'] };
    const loadCompletedDeposit = async (rawToken: string) => {
      const res = await runSignView(rt, signBilling, { token: rawToken }, { ip: null, userAgent: null });
      if (res.status !== 'ok' || res.view.state !== 'already_completed') return null;
      return res.view.deposit;
    };

    // 1. Token for Envelope A1 resolves ONLY its own deposit paymentCollection (never Envelope A2 or Org B).
    const depA1 = await loadCompletedDeposit(envA1.rawToken);
    expect(depA1?.memoToken).toBe('CK-ENVA1111');
    expect(depA1?.paymentCollection).toMatchObject({
      provider: 'sandbox',
      status: 'pending',
      amount: '5000000',
      paymentUrl: 'https://sandbox.tingee.invalid/pay/deposit-a1',
      virtualAccountNumber: '9999000011',
    });

    // 2. Confidential hr_contract token returns null deposit / not_found.
    const depHr = await loadCompletedDeposit(envHr.rawToken);
    expect(depHr).toBeNull();

    // 3. Org B token sees zero paymentCollection from Org A.
    const depB = await loadCompletedDeposit(envB.rawToken);
    expect(depB?.memoToken).toBe('CK-ENVB3333');
    expect(depB?.paymentCollection).toBeUndefined();

    // 4. Non-https paymentUrl stored directly in DB is stripped to null by the SQL resolver,
    //    and a deposit intent whose amount does not match envelope_deposit.amount is excluded.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.payment_collection_intent SET payment_url = 'javascript:alert(1)' WHERE org_id = $1 AND reference_id = 'CK-ENVA2222'`,
        [orgA.orgId],
      );
    });
    const depA2 = await loadCompletedDeposit(envA2.rawToken);
    expect(depA2?.paymentCollection?.paymentUrl).toBeNull();

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.payment_collection_intent SET amount = 999999 WHERE org_id = $1 AND reference_id = 'CK-ENVA2222'`,
        [orgA.orgId],
      );
    });
    const depA2Mismatch = await loadCompletedDeposit(envA2.rawToken);
    expect(depA2Mismatch?.paymentCollection).toBeUndefined();

    // 5. Verified webhook for CK-ENVA1111 transitions deposit paymentCollection to paid with zero auto-posted journals.
    const now = new Date('2026-12-17T09:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };
    const ts = vietnamTimestamp(now, true);
    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-SIGN-DEPOSIT-9534-001',
        amount: '5000000.00',
        referenceId: 'CK-ENVA1111',
        accountNumber: '9999000011',
        paidAt: now.toISOString(),
      }),
    );
    const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);
    const outcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': ts, 'x-signature': sig },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(outcome.status).toBe(200);
    if (outcome.status !== 200) return;
    expect(outcome.result.matched).toBe(true);
    expect(outcome.result.proposalId).toBeTruthy();

    const depA1Paid = await loadCompletedDeposit(envA1.rawToken);
    expect(depA1Paid?.paymentCollection?.status).toBe('paid');
    expect(depA1Paid?.paymentCollection?.paidAt).toBeTruthy();

    // 5b. eSign installment paymentCollection is also resolved on public runSignView with exact amount match.
    const instId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.envelope_installment (
           org_id, id, envelope_id, seq, label, amount, currency, memo_token, status, created_by
         ) VALUES ($1, $2, $3, 1, 'Dot 1 - Dat coc', 1500000, 'VND', 'CK-INST9534', 'pending', $4)`,
        [orgA.orgId, instId, envA1.envelopeId, orgA.ownerId],
      );
    });
    await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'deposit',
        referenceId: 'CK-INST9534',
        amount: '1500000.00',
        currency: 'VND',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/inst-9534',
        qrData: 'VIETQR-INST-9534',
        virtualAccountNumber: '9999000055',
        bankCode: 'MB',
        description: 'Installment CK-INST9534',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    );
    const viewWithInst = await runSignView(rt, signBilling, { token: envA1.rawToken }, { ip: null, userAgent: null });
    expect(viewWithInst.status).toBe('ok');
    if (viewWithInst.status === 'ok' && viewWithInst.view.state === 'already_completed') {
      expect(viewWithInst.view.installments).toHaveLength(1);
      expect(viewWithInst.view.installments?.[0]?.paymentCollection).toMatchObject({
        provider: 'sandbox',
        status: 'pending',
        amount: '1500000',
        paymentUrl: 'https://sandbox.tingee.invalid/pay/inst-9534',
        virtualAccountNumber: '9999000055',
      });
    }

    const journals = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA.orgId]),
    );
    expect(journals.rows).toHaveLength(0);

    // 6. Free-text webhook referenceId (with spaces/Vietnamese text) must NEVER fail ctx.emit or return 500.
    const freeTextBody = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-FREETEXT-9534-002',
        amount: '150000.00',
        referenceId: 'CK-ABC thanh toan hop dong',
        paidAt: now.toISOString(),
      }),
    );
    const freeTextSig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, freeTextBody);
    const freeTextOutcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': ts, 'x-signature': freeTextSig },
        body: freeTextBody,
      },
      now.getTime(),
    );
    expect(freeTextOutcome.status).toBe(200);
    if (freeTextOutcome.status !== 200) return;
    expect(freeTextOutcome.result.proposalId).toBeTruthy();

    const freeTextOutbox = await admin((c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_pending WHERE org_id = $1 AND topic = $2 AND payload->>'eventId' = $3`,
        [orgA.orgId, PAYMENT_COLLECTION_RECEIVED_EVENT, freeTextOutcome.result.eventId],
      ),
    );
    expect(freeTextOutbox.rows).toHaveLength(1);
    expect(freeTextOutbox.rows[0]?.payload.referenceId).toBeNull();

    // 7. Unmatched webhook with a CODE-shaped payer memo (e.g. name+phone) must NEVER leak to the 400-day outbox.
    const unmatchedMemoBody = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-UNMATCHED-MEMO-9534-003',
        amount: '200000.00',
        referenceId: 'NGUYENVANA0901234567',
        paidAt: now.toISOString(),
      }),
    );
    const unmatchedMemoSig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, unmatchedMemoBody);
    const unmatchedMemoOutcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': ts, 'x-signature': unmatchedMemoSig },
        body: unmatchedMemoBody,
      },
      now.getTime(),
    );
    expect(unmatchedMemoOutcome.status).toBe(200);
    if (unmatchedMemoOutcome.status !== 200) return;

    const unmatchedMemoOutbox = await admin((c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_pending WHERE org_id = $1 AND topic = $2 AND payload->>'eventId' = $3`,
        [orgA.orgId, PAYMENT_COLLECTION_RECEIVED_EVENT, unmatchedMemoOutcome.result.eventId],
      ),
    );
    expect(unmatchedMemoOutbox.rows).toHaveLength(1);
    expect(unmatchedMemoOutbox.rows[0]?.payload.referenceId).toBeNull();
  });
});
