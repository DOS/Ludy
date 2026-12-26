// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Tingee supplier disbursement P1 hardening (Refs #13071, #12946).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CredentialVault,
  parseVaultKey,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  createSandboxDisbursementProvider,
  signTingeeDisbursementPayload,
  vietnamTimestamp,
  type PaymentDisbursementProvider,
} from '@ludy/payment-disbursement';
import { createSessionStatusSource } from '../src/sessions.ts';
import {
  enqueueDueQueuedDisbursementBatches,
  pollDisbursementInFlightItems,
  relayDisbursementHookNotices,
  resolveCanonicalTingeeBankCode,
  runDisbursementDispatch,
} from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

describe('resolveCanonicalTingeeBankCode (Fix 4)', () => {
  it('resolves verified canonical codes, NAPAS BINs, and Vietnamese names deterministically and fails closed on unknown/unverified banks', () => {
    expect(resolveCanonicalTingeeBankCode('VCB')).toBe('VCB');
    expect(resolveCanonicalTingeeBankCode('vcb')).toBe('VCB');
    expect(resolveCanonicalTingeeBankCode('Vietcombank')).toBe('VCB');
    expect(resolveCanonicalTingeeBankCode('970436')).toBe('VCB');
    expect(resolveCanonicalTingeeBankCode('Techcombank')).toBe('TCB');
    expect(resolveCanonicalTingeeBankCode('ACB')).toBe('ACB');
    expect(resolveCanonicalTingeeBankCode('Ngân hàng Thương mại cổ phần Á Châu')).toBe('ACB');
    // Unverified BIN (CIMB has SBV/VietQR conflict), missing real banks (VietBank), or ambiguous/unknown names fail closed.
    expect(resolveCanonicalTingeeBankCode('CIMB')).toBeNull();
    expect(resolveCanonicalTingeeBankCode('VietBank')).toBeNull();
    expect(resolveCanonicalTingeeBankCode('Ngân hàng Thương mại cổ phần Việt Nam Thương Tín')).toBeNull();
    expect(resolveCanonicalTingeeBankCode('Bank')).toBeNull();
    expect(resolveCanonicalTingeeBankCode('Unknown Bank XYZ')).toBeNull();
    expect(resolveCanonicalTingeeBankCode('   ')).toBeNull();
  });
});

const suite = ADMIN ? describe : describe.skip;

suite('Tingee supplier disbursement P1 hardening (#13071)', () => {
  const dbName = `ludy_test_disb_p1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const prevSandbox = process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;
  const prevLive = process.env.TINGEE_DISBURSEMENT_ENABLED;

  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let vault: CredentialVault;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-disb-p1', key: randomBytes(32) };

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
        const res = await fn(c);
        await c.query('COMMIT');
        return res;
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

  async function seedSupplierAndDoc(
    orgId: string,
    ownerId: string,
    opts: { bankName: string; amountVnd: string; supplierId?: string },
  ): Promise<{ supplierId: string; docId: string; paymentId: string; legalEntityId: string }> {
    const supplierId = opts.supplierId ?? randomUUID();
    if (!opts.supplierId) {
      await admin((c) =>
        c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Test')", [
          orgId,
          supplierId,
        ]),
      );
      await rt.execute(
        'finance.supplier_bank_account.add',
        {
          partyId: supplierId,
          bankName: opts.bankName,
          accountHolder: 'NCC TEST LTD',
          accountNumber: '012345678901',
        },
        { orgId, actor: asUser(ownerId), idempotencyKey: randomUUID() },
      );
    }

    const docId = randomUUID();
    const entryId = randomUUID();
    const legalEntityId = await admin(async (c) => {
      const ent = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgId],
      );
      const leId = ent.rows[0]!.id;
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, '2026-10-05', $6::numeric, 0, $6::numeric)`,
        [orgId, docId, leId, supplierId, `HD-${docId.slice(0, 6)}`, opts.amountVnd],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, '2026-10-05', 'Purchase invoice', 'finance.purchase_document', $4)`,
        [orgId, entryId, leId, docId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id)
         VALUES ($1, $2, 1, '6422', $3, 0, NULL), ($1, $2, 2, '331', 0, $3, $4)`,
        [orgId, entryId, opts.amountVnd, supplierId],
      );
      await c.query('COMMIT');
      return leId;
    });

    const req = (await rt.execute(
      'kernel.proposal.request',
      { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: docId } },
      { orgId, actor: asUser(ownerId), idempotencyKey: randomUUID() },
    )) as { proposalId: string };
    await rt.execute(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: 1 },
      { orgId, actor: asUser(ownerId), idempotencyKey: randomUUID() },
    );

    const paymentId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND purchase_document_id = $2',
        [orgId, docId],
      );
      return r.rows[0]!.id;
    });
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND id = $2`,
        [orgId, paymentId],
      ),
    );

    return { supplierId, docId, paymentId, legalEntityId };
  }

  async function approveDisbursementBatch(
    orgId: string,
    ownerId: string,
    provider: 'disbursement_sandbox' | 'disbursement_tingee',
    paymentIds: string[],
  ): Promise<{ batchId: string; idempotencyKey: string }> {
    const req = (await rt.execute(
      'kernel.proposal.request',
      {
        command: 'finance.disbursement_batch.approve_dispatch',
        input: { provider, supplierPaymentIds: paymentIds },
      },
      { orgId, actor: asUser(ownerId), idempotencyKey: randomUUID() },
    )) as { proposalId: string };
    await rt.execute(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: 1 },
      { orgId, actor: asUser(ownerId), idempotencyKey: randomUUID() },
    );
    const row = await admin(async (c) => {
      const r = await c.query<{ batch_id: string; idempotency_key: string }>(
        `SELECT b.id AS batch_id, i.idempotency_key
         FROM ludy_finance.disbursement_batch b
         JOIN ludy_finance.disbursement_batch_item i ON i.org_id = b.org_id AND i.batch_id = b.id
         WHERE b.org_id = $1 AND b.proposal_id = $2
         LIMIT 1`,
        [orgId, req.proposalId],
      );
      return r.rows[0]!;
    });
    return { batchId: row.batch_id, idempotencyKey: row.idempotency_key };
  }

  beforeAll(async () => {
    process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = 'true';
    process.env.TINGEE_DISBURSEMENT_ENABLED = 'true';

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
    workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register(registered);
  });

  afterAll(async () => {
    if (prevSandbox === undefined) delete process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;
    else process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = prevSandbox;
    if (prevLive === undefined) delete process.env.TINGEE_DISBURSEMENT_ENABLED;
    else process.env.TINGEE_DISBURSEMENT_ENABLED = prevLive;

    await pool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end().catch(() => undefined);
      }
    }
  });

  it('Fix 1: manual voucher paying an invoice after batch approval causes mark_submitting to fail closed with PRE_DISPATCH_GUARD', async () => {
    const owner = await seedIdentity('p1-fix1');
    const org = await createOrg(rt, asUser(owner), `Fix1 Org ${randomUUID().slice(0, 6)}`);
    const { supplierId, docId, paymentId, legalEntityId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Vietcombank',
      amountVnd: '1000000',
    });
    const { batchId } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [paymentId]);

    // Pay the invoice manually via a bank_debit voucher with invoiceAllocations AFTER batch approval.
    const manualVoucher = (await rt.execute(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          legalEntityId,
          date: '2026-10-10',
          cashAccount: '1121',
          partyId: supplierId,
          description: 'Manual supplier payment',
          lines: [{ account: '331', amount: '1000000' }],
          invoiceAllocations: [{ documentId: docId, amount: '1000000' }],
        },
      },
      { orgId: org.orgId, actor: asUser(owner), idempotencyKey: randomUUID() },
    )) as { proposalId: string };
    await rt.execute(
      'kernel.proposal.approve',
      { id: manualVoucher.proposalId, revision: 1 },
      { orgId: org.orgId, actor: asUser(owner), idempotencyKey: randomUUID() },
    );

    const mark = (await workerRt.execute(
      'finance.disbursement_batch.mark_submitting',
      { batchId },
      { orgId: org.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { ready: boolean; reason?: string };

    expect(mark).toEqual({ ready: false, reason: 'PRE_DISPATCH_GUARD' });

    const state = await admin(async (c) => {
      const r = await c.query<{ status: string; provider_code: string | null }>(
        'SELECT status, provider_code FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [org.orgId, batchId],
      );
      return r.rows[0];
    });
    expect(state).toEqual({ status: 'failed', provider_code: 'PRE_DISPATCH_GUARD' });
  });

  it('Fix 2: signed webhook reporting mismatched amount on already-succeeded item transitions to ambiguous with AMOUNT_MISMATCH and preserves voucher_proposal_id', async () => {
    const owner = await seedIdentity('p1-fix2');
    const org = await createOrg(rt, asUser(owner), `Fix2 Org ${randomUUID().slice(0, 6)}`);
    const { paymentId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Vietcombank',
      amountVnd: '1500000',
    });
    const { batchId, idempotencyKey } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [
      paymentId,
    ]);

    await workerRt.execute(
      'finance.disbursement_batch.mark_submitting',
      { batchId },
      { orgId: org.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    );

    // First reconcile to succeeded -> creates voucher_proposal_id.
    const first = (await workerRt.execute(
      'finance.disbursement.reconcile_status',
      {
        provider: 'disbursement_sandbox',
        idempotencyKey,
        status: 'succeeded',
        providerTxId: 'TX-POLL-1',
      },
      { orgId: org.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { status: string; voucherProposalId: string | null };
    expect(first.status).toBe('succeeded');
    expect(first.voucherProposalId).toBeTruthy();

    // Now a signed webhook reports a different amount (1,600,000 != 1,500,000).
    const mismatch = (await workerRt.execute(
      'finance.disbursement.reconcile_status',
      {
        provider: 'disbursement_sandbox',
        idempotencyKey,
        status: 'succeeded',
        reportedAmount: '1600000.0000',
        providerTxId: 'TX-HOOK-MISMATCH',
        externalTxId: 'TX-HOOK-MISMATCH',
        signatureSha512: 'a'.repeat(128),
      },
      { orgId: org.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { status: string; voucherProposalId: string | null };
    expect(mismatch.status).toBe('ambiguous');
    expect(mismatch.voucherProposalId).toBe(first.voucherProposalId);

    const rows = await admin(async (c) => {
      const item = await c.query<{ status: string; provider_code: string | null; voucher_proposal_id: string | null }>(
        'SELECT status, provider_code, voucher_proposal_id FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [org.orgId, batchId],
      );
      const batch = await c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.disbursement_batch WHERE org_id = $1 AND id = $2',
        [org.orgId, batchId],
      );
      return { item: item.rows[0], batchStatus: batch.rows[0]?.status };
    });
    expect(rows.item).toEqual({
      status: 'ambiguous',
      provider_code: 'AMOUNT_MISMATCH',
      voucher_proposal_id: first.voucherProposalId,
    });
    expect(rows.batchStatus).toBe('ambiguous');

    // Approving the pending voucher proposal after AMOUNT_MISMATCH MUST be refused (409 DISBURSEMENT_SETTLEMENT_BLOCKED).
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: first.voucherProposalId!, revision: 1 },
        { orgId: org.orgId, actor: asUser(owner), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'DISBURSEMENT_SETTLEMENT_BLOCKED', status: 409 });
  });

  it('Fix 3: transactional webhook claim rolls back on transient error and preserves parked notice for retry', async () => {
    const owner = await seedIdentity('p1-fix3');
    const org = await createOrg(rt, asUser(owner), `Fix3 Org ${randomUUID().slice(0, 6)}`);

    // Seed an active sandbox disbursement connection and hook.
    const connectionId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'disbursement_sandbox', 'sbx-acct-1', 'Sandbox Disb', 'active', $3)`,
        [org.orgId, connectionId, owner],
      ),
    );
    const hookSet = (await rt.execute(
      'finance.disbursement.hook_set',
      { connectionId },
      { orgId: org.orgId, actor: asUser(owner) },
    )) as { key: string };
    const keyHash = createHash('sha256').update(hookSet.key, 'utf8').digest('hex');

    const hookId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_finance.disbursement_webhook_hook WHERE org_id = $1 AND channel_connection_id = $2',
        [org.orgId, connectionId],
      );
      return r.rows[0]!.id;
    });

    const now = new Date();
    const ts = vietnamTimestamp(now, true);
    const body = JSON.stringify({
      transactionId: 'SBX-TX-900',
      clientTransactionId: 'LUDY-aaaaaaaaaaaaaaaaaaaaaaaa',
      status: 'succeeded',
      amount: '500000.0000',
    });
    const sig = signTingeeDisbursementPayload('sandbox-disbursement-secret', ts, body);

    await admin((c) =>
      c.query(
        'SELECT ludy_finance.disbursement_hook_put_notice($1::uuid, $2, $3, $4, $5, $6)',
        [hookId, keyHash, 'req-transient-1', ts, sig, body],
      ),
    );

    const sandboxProvider = createSandboxDisbursementProvider({ now: () => now });
    // Simulate a transient error during runtime.execute inside the transaction.
    const failingRuntime = {
      query: workerRt.query.bind(workerRt),
      execute: async () => {
        throw new Error('transient db timeout');
      },
    } as unknown as Runtime;

    const firstAttempt = await relayDisbursementHookNotices({
      workerDb,
      runtime: failingRuntime,
      broker: vault,
      providers: { disbursement_sandbox: sandboxProvider },
    });
    expect(firstAttempt).toEqual({ processed: 0, hadError: true });

    // Because the claim transaction rolled back, the parked notice MUST still be present and deferred!
    const afterRollback = await admin(async (c) => {
      const r = await c.query<{ cnt: string; attempt_count: number; deferred: boolean }>(
        `SELECT count(*)::text AS cnt,
                coalesce(max(attempt_count), 0)::int AS attempt_count,
                bool_or(next_attempt_at IS NOT NULL) AS deferred
         FROM ludy_finance.disbursement_webhook_notice WHERE org_id = $1`,
        [org.orgId],
      );
      return r.rows[0]!;
    });
    expect(Number(afterRollback.cnt)).toBe(1);
    expect(afterRollback.attempt_count).toBe(1);
    expect(afterRollback.deferred).toBe(true);

    // Simulate 30s backoff elapsed so the deferred notice becomes eligible for retry.
    await unguarded((c) =>
      c.query('UPDATE ludy_finance.disbursement_webhook_notice SET next_attempt_at = NULL WHERE org_id = $1', [
        org.orgId,
      ]),
    );

    // Next attempt with healthy runtime consumes the notice cleanly.
    const secondAttempt = await relayDisbursementHookNotices({
      workerDb,
      runtime: workerRt,
      broker: vault,
      providers: { disbursement_sandbox: sandboxProvider },
    });
    expect(secondAttempt).toEqual({ processed: 1, hadError: false });

    const countAfterCommit = await admin(async (c) => {
      const r = await c.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM ludy_finance.disbursement_webhook_notice WHERE org_id = $1',
        [org.orgId],
      );
      return Number(r.rows[0]?.cnt ?? '0');
    });
    expect(countAfterCommit).toBe(0);
  });

  it('Fixes 4 & 5: unmapped bank fails closed with INVALID_BENEFICIARY_BANK_CODE before mark_submitting; missing Tingee connection fails cleanly with NO_ACTIVE_CONNECTION', async () => {
    const owner = await seedIdentity('p1-fix45');
    const org = await createOrg(rt, asUser(owner), `Fix45 Org ${randomUUID().slice(0, 6)}`);

    // Fix 4: unmapped bank name fails closed before mark_submitting and never calls submitBatch.
    const { paymentId: badBankPayId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Unknown Imaginary Bank 999',
      amountVnd: '500000',
    });
    const { batchId: badBankBatchId } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [
      badBankPayId,
    ]);

    let submitCalled = false;
    const spyProvider: PaymentDisbursementProvider = {
      ...createSandboxDisbursementProvider(),
      async submitBatch() {
        submitCalled = true;
        return [];
      },
    };
    await runDisbursementDispatch(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: spyProvider } },
      { orgId: org.orgId, batchId: badBankBatchId },
    );
    expect(submitCalled).toBe(false);

    const badBankState = await admin(async (c) => {
      const r = await c.query<{ status: string; provider_code: string | null }>(
        'SELECT status, provider_code FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [org.orgId, badBankBatchId],
      );
      return r.rows[0];
    });
    expect(badBankState).toEqual({ status: 'failed', provider_code: 'INVALID_BENEFICIARY_BANK_CODE' });

    // Happy path with real sealed supplier bank account: worker opens sealed account via disbursement_batch_subject_keys
    // and passes canonical bank code ('VCB') + decrypted account number/holder to submitBatch.
    const { paymentId: okPayId, supplierId: okSupplierId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Vietcombank',
      amountVnd: '600000',
    });
    const { batchId: okBatchId } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [okPayId]);
    let capturedItem: { beneficiaryBankCode: string; beneficiaryAccountNumber: string; beneficiaryAccountName: string } | null = null;
    const captureProvider: PaymentDisbursementProvider = {
      ...createSandboxDisbursementProvider(),
      async submitBatch(_secret, req) {
        const first = req.items[0]!;
        capturedItem = {
          beneficiaryBankCode: first.beneficiaryBankCode,
          beneficiaryAccountNumber: first.beneficiaryAccountNumber,
          beneficiaryAccountName: first.beneficiaryAccountName,
        };
        return req.items.map((i) => ({ idempotencyKey: i.idempotencyKey, status: 'submitted', providerTxId: 'SBX-OK-1' }));
      },
    };
    await runDisbursementDispatch(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: captureProvider } },
      { orgId: org.orgId, batchId: okBatchId },
    );
    expect(capturedItem).toEqual({
      beneficiaryBankCode: 'VCB',
      beneficiaryAccountNumber: '012345678901',
      beneficiaryAccountName: 'NCC TEST LTD',
    });

    // PDPL shredded subject key path: fails closed with SUBJECT_KEY_SHREDDED and never calls submitBatch.
    const { paymentId: shreddedPayId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Vietcombank',
      amountVnd: '400000',
      supplierId: okSupplierId,
    });
    const { batchId: shreddedBatchId } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [
      shreddedPayId,
    ]);
    await admin((c) =>
      c.query(`DELETE FROM ludy_kernel.subject_key WHERE org_id = $1 AND ref = $2`, [
        org.orgId,
        `supplier:${okSupplierId}`,
      ]),
    );
    let shreddedSubmitCalled = false;
    await runDisbursementDispatch(
      {
        workerDb,
        runtime: workerRt,
        broker: vault,
        providers: {
          disbursement_sandbox: {
            ...createSandboxDisbursementProvider(),
            async submitBatch() {
              shreddedSubmitCalled = true;
              return [];
            },
          },
        },
      },
      { orgId: org.orgId, batchId: shreddedBatchId },
    );
    expect(shreddedSubmitCalled).toBe(false);
    const shreddedState = await admin(async (c) => {
      const r = await c.query<{ status: string; provider_code: string | null }>(
        'SELECT status, provider_code FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [org.orgId, shreddedBatchId],
      );
      return r.rows[0];
    });
    expect(shreddedState).toEqual({ status: 'failed', provider_code: 'SUBJECT_KEY_SHREDDED' });

    // Fix 5: disbursement_tingee batch with no active connection fails cleanly with NO_ACTIVE_CONNECTION.
    const { paymentId: noConnPayId } = await seedSupplierAndDoc(org.orgId, owner, {
      bankName: 'Vietcombank',
      amountVnd: '500000',
    });
    const { batchId: noConnBatchId } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_tingee', [
      noConnPayId,
    ]);
    await runDisbursementDispatch(
      {
        workerDb,
        runtime: workerRt,
        broker: vault,
        providers: { disbursement_tingee: { ...spyProvider, id: 'disbursement_tingee' } },
      },
      { orgId: org.orgId, batchId: noConnBatchId },
    );
    const noConnState = await admin(async (c) => {
      const r = await c.query<{ status: string; provider_code: string | null }>(
        'SELECT status, provider_code FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND batch_id = $2',
        [org.orgId, noConnBatchId],
      );
      return r.rows[0];
    });
    expect(noConnState).toEqual({ status: 'failed', provider_code: 'NO_ACTIVE_CONNECTION' });
  });

  it('Fixes 6 & 7: retries succeeded item missing voucher_proposal_id without re-polling provider, prevents 50-item Org A starvation of Org B, excludes AMOUNT_MISMATCH, and advances last_polled_at', async () => {
    const ownerA = await seedIdentity('p1-fix67-a');
    const ownerB = await seedIdentity('p1-fix67-b');
    const orgA = await createOrg(rt, asUser(ownerA), `Fix67 Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Fix67 Org B ${randomUUID().slice(0, 6)}`);

    // Seed Org A with a succeeded item that has voucher_proposal_id IS NULL (Fix 6).
    const { paymentId: retryPayId } = await seedSupplierAndDoc(orgA.orgId, ownerA, {
      bankName: 'Vietcombank',
      amountVnd: '750000',
    });
    const { batchId: retryBatchId, idempotencyKey: retryKey } = await approveDisbursementBatch(
      orgA.orgId,
      ownerA,
      'disbursement_sandbox',
      [retryPayId],
    );
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.disbursement_batch_item
         SET status = 'succeeded', voucher_proposal_id = NULL, provider_tx_id = 'TX-RETRY-1'
         WHERE org_id = $1 AND batch_id = $2`,
        [orgA.orgId, retryBatchId],
      ),
    );

    const polledKeys: string[] = [];
    const noPollProvider: PaymentDisbursementProvider = {
      ...createSandboxDisbursementProvider(),
      async getDisbursementStatus(_secret, key) {
        polledKeys.push(key);
        return { idempotencyKey: key, status: 'submitted' };
      },
    };

    await pollDisbursementInFlightItems(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: noPollProvider } },
      50,
    );
    // Must NOT have polled provider HTTP for the already-succeeded item, and MUST have created voucher_proposal_id.
    expect(polledKeys).not.toContain(retryKey);
    const afterRetry = await admin(async (c) => {
      const r = await c.query<{ voucher_proposal_id: string | null }>(
        'SELECT voucher_proposal_id FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND idempotency_key = $2',
        [orgA.orgId, retryKey],
      );
      return r.rows[0]?.voucher_proposal_id ?? null;
    });
    expect(afterRetry).toBeTruthy();

    // Fix 7: Seed 55 stuck submitted items + 1 AMOUNT_MISMATCH item in Org A, and 1 submitted item in Org B.
    const orgASupplier = await seedSupplierAndDoc(orgA.orgId, ownerA, {
      bankName: 'Vietcombank',
      amountVnd: '100000',
    });
    const orgBSupplier = await seedSupplierAndDoc(orgB.orgId, ownerB, {
      bankName: 'ACB',
      amountVnd: '100000',
    });
    const { batchId: orgABatchId } = await approveDisbursementBatch(orgA.orgId, ownerA, 'disbursement_sandbox', [
      orgASupplier.paymentId,
    ]);
    const { batchId: orgBBatchId, idempotencyKey: orgBKey } = await approveDisbursementBatch(
      orgB.orgId,
      ownerB,
      'disbursement_sandbox',
      [orgBSupplier.paymentId],
    );

    const mismatchKey = `LUDY-${'f'.repeat(24)}`;
    await unguarded(async (c) => {
      // Mark Org A's initial item as AMOUNT_MISMATCH (must be excluded from polling).
      await c.query(
        `UPDATE ludy_finance.disbursement_batch_item
         SET status = 'ambiguous', provider_code = 'AMOUNT_MISMATCH', idempotency_key = $3
         WHERE org_id = $1 AND batch_id = $2`,
        [orgA.orgId, orgABatchId, mismatchKey],
      );
      // Mark Org B's item as submitted.
      await c.query(
        `UPDATE ludy_finance.disbursement_batch_item
         SET status = 'submitted'
         WHERE org_id = $1 AND batch_id = $2`,
        [orgB.orgId, orgBBatchId],
      );
      // Insert 55 older submitted items in Org A to attempt to starve Org B.
      for (let idx = 0; idx < 55; idx++) {
        const extraDoc = randomUUID();
        const extraPay = randomUUID();
        const extraBatch = randomUUID();
        const extraProp = randomUUID();
        const extraKey = `LUDY-${idx.toString(16).padStart(24, '0')}`;
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, $5, '2026-10-05', 100000, 0, 100000)`,
          [orgA.orgId, extraDoc, orgASupplier.legalEntityId, orgASupplier.supplierId, `HD-STUCK-${idx}`],
        );
        await c.query(
          `INSERT INTO ludy_finance.supplier_payment (org_id, id, legal_entity_id, party_id, purchase_document_id, bank_account_id, amount, currency, status, number_hash, hash_key_id, proposal_id, approver_step_up_at)
           SELECT org_id, $2, legal_entity_id, party_id, $3, bank_account_id, amount, currency, status, number_hash, hash_key_id, $4, approver_step_up_at
           FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $5`,
          [orgA.orgId, extraPay, extraDoc, extraProp, orgASupplier.paymentId],
        );
        await c.query(
          `INSERT INTO ludy_finance.disbursement_batch (org_id, id, legal_entity_id, provider, proposal_id, approver_step_up_at, total_amount, status)
           VALUES ($1, $2, $3, 'disbursement_sandbox', $4, pg_catalog.now(), 100000, 'submitted')`,
          [orgA.orgId, extraBatch, orgASupplier.legalEntityId, extraProp],
        );
        await c.query(
          `INSERT INTO ludy_finance.disbursement_batch_item (org_id, legal_entity_id, batch_id, supplier_payment_id, purchase_document_id, idempotency_key, amount, status, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 100000, 'submitted', pg_catalog.now() - interval '1 hour')`,
          [orgA.orgId, orgASupplier.legalEntityId, extraBatch, extraPay, extraDoc, extraKey],
        );
      }
    });

    const { rows: polledWindow } = await sql<{
      org_id: string;
      idempotency_key: string;
      item_status: string;
    }>`
      SELECT org_id, idempotency_key, item_status
      FROM ludy_finance.disbursement_in_flight_items_v2(50)
    `.execute(workerDb);

    expect(polledWindow.some((r) => r.idempotency_key === mismatchKey)).toBe(false);
    expect(polledWindow.some((r) => r.org_id === orgB.orgId && r.idempotency_key === orgBKey)).toBe(true);

    // Polling still-submitted items must advance last_polled_at.
    const pendingProvider: PaymentDisbursementProvider = {
      ...createSandboxDisbursementProvider(),
      async getDisbursementStatus(_secret, key) {
        return { idempotencyKey: key, status: 'submitted' };
      },
    };
    const res = await pollDisbursementInFlightItems(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: pendingProvider } },
      50,
    );
    expect(res.stillInFlight).toBe(true);

    const orgBLastPolled = await admin(async (c) => {
      const r = await c.query<{ last_polled_at: Date | null }>(
        'SELECT last_polled_at FROM ludy_finance.disbursement_batch_item WHERE org_id = $1 AND idempotency_key = $2',
        [orgB.orgId, orgBKey],
      );
      return r.rows[0]?.last_polled_at ?? null;
    });
    expect(orgBLastPolled).not.toBeNull();
  });

  it('Issue #13093: aligns approval-time carryover queued cap, prevents mutual deadlock of two queued batches under reduced cap, and sweeps deferred batch once cap clears', async () => {
    const owner = await seedIdentity('p1-13093-cap');
    const org = await createOrg(rt, asUser(owner), `Cap Sweep Org ${randomUUID().slice(0, 6)}`);

    // Set daily cap to 2,000,000 VND and approve two 1,000,000 VND queued batches.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.disbursement_limit_policy (org_id, max_batch_amount_vnd, max_daily_amount_vnd, updated_by)
         VALUES ($1, 2000000, 2000000, $2)`,
        [org.orgId, owner],
      ),
    );
    const p1 = await seedSupplierAndDoc(org.orgId, owner, { bankName: 'Vietcombank', amountVnd: '1000000' });
    const p2 = await seedSupplierAndDoc(org.orgId, owner, { bankName: 'ACB', amountVnd: '1000000' });
    const p3 = await seedSupplierAndDoc(org.orgId, owner, { bankName: 'Techcombank', amountVnd: '1000000' });

    const { batchId: batch1 } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [p1.paymentId]);
    // Simulate batch1 being a carryover queued batch from yesterday (cap_date = yesterday).
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.disbursement_batch_item
         SET cap_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1
         WHERE org_id = $1 AND batch_id = $2`,
        [org.orgId, batch1],
      ),
    );

    // Approving batch2 (1,000,000) succeeds because carryover batch1 (1,000,000) + batch2 (1,000,000) = 2,000,000 <= 2,000,000.
    const { batchId: batch2 } = await approveDisbursementBatch(org.orgId, owner, 'disbursement_sandbox', [p2.paymentId]);

    // Approving batch3 (1,000,000) MUST fail at approval time because dailyDisbursementSpent counts carryover queued batch1 + batch2 = 2,000,000.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.disbursement_batch.approve_dispatch',
          input: { provider: 'disbursement_sandbox', supplierPaymentIds: [p3.paymentId] },
        },
        { orgId: org.orgId, actor: asUser(owner), idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'DISBURSEMENT_CAP_EXCEEDED', status: 422 });

    // Now reduce daily cap (and batch cap to keep daily >= batch) to 1,200,000 VND so batch1 + batch2 (2,000,000) > cap, while each alone (1,000,000) <= cap.
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.disbursement_limit_policy
         SET max_batch_amount_vnd = 1200000, max_daily_amount_vnd = 1200000
         WHERE org_id = $1`,
        [org.orgId],
      ),
    );

    // Batch1 MUST NOT deadlock against queued batch2: it dispatches cleanly!
    const sandboxProvider = createSandboxDisbursementProvider({ now: () => new Date() });
    await runDisbursementDispatch(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: sandboxProvider } },
      { orgId: org.orgId, batchId: batch1 },
    );

    const b1Status = await admin(async (c) => {
      const r = await c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.disbursement_batch WHERE org_id = $1 AND id = $2',
        [org.orgId, batch1],
      );
      return r.rows[0]?.status;
    });
    expect(b1Status).toBe('submitted');

    // Batch2 MUST defer cleanly with DAILY_CAP_EXCEEDED (because batch1 is now dispatched today for 1,000,000) and stay queued.
    const mark2 = (await workerRt.execute(
      'finance.disbursement_batch.mark_submitting',
      { batchId: batch2 },
      { orgId: org.orgId, actor: DISBURSEMENT_SYSTEM, idempotencyKey: randomUUID() },
    )) as { ready: boolean; reason?: string };
    expect(mark2).toEqual({ ready: false, reason: 'DAILY_CAP_EXCEEDED' });

    // Once daily cap clears (e.g. next day or cap raised back to 2,500,000), reconcile sweep re-enqueues batch2 and dispatch succeeds.
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.disbursement_limit_policy SET max_daily_amount_vnd = 2500000 WHERE org_id = $1`,
        [org.orgId],
      ),
    );

    const enqueuedJobs: Array<{ orgId: string; batchId: string; singletonKey: string }> = [];
    const sweep = await enqueueDueQueuedDisbursementBatches(
      workerDb,
      async (data, opts) => {
        enqueuedJobs.push({ ...data, singletonKey: opts.singletonKey });
      },
      50,
      { disbursement_sandbox: sandboxProvider },
    );
    expect(sweep.hadError).toBe(false);
    expect(enqueuedJobs.some((j) => j.orgId === org.orgId && j.batchId === batch2)).toBe(true);

    await runDisbursementDispatch(
      { workerDb, runtime: workerRt, broker: vault, providers: { disbursement_sandbox: sandboxProvider } },
      { orgId: org.orgId, batchId: batch2 },
    );
    const b2Status = await admin(async (c) => {
      const r = await c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.disbursement_batch WHERE org_id = $1 AND id = $2',
        [org.orgId, batch2],
      );
      return r.rows[0]?.status;
    });
    expect(b2Status).toBe('submitted');
  });

  it('Issue #13093: disbursement_due_queued_batches enforces cross-org fairness, hold/payable_after gates, and active tenant/finance-app gates', async () => {
    const ownerA = await seedIdentity('p1-13093-fair-a');
    const ownerB = await seedIdentity('p1-13093-fair-b');
    const ownerOff = await seedIdentity('p1-13093-fair-off');
    const ownerAppOff = await seedIdentity('p1-13093-fair-appoff');

    const orgA = await createOrg(rt, asUser(ownerA), `Fair Org A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Fair Org B ${randomUUID().slice(0, 6)}`);
    const orgOff = await createOrg(rt, asUser(ownerOff), `Offboarding Org ${randomUUID().slice(0, 6)}`);
    const orgAppOff = await createOrg(rt, asUser(ownerAppOff), `FinanceOff Org ${randomUUID().slice(0, 6)}`);

    // Seed 3 ready queued batches in Org A (older) and 1 ready queued batch in Org B (newer).
    const a1 = await seedSupplierAndDoc(orgA.orgId, ownerA, { bankName: 'Vietcombank', amountVnd: '100000' });
    const a2 = await seedSupplierAndDoc(orgA.orgId, ownerA, { bankName: 'Vietcombank', amountVnd: '100000' });
    const aHeld = await seedSupplierAndDoc(orgA.orgId, ownerA, { bankName: 'Vietcombank', amountVnd: '100000' });
    const b1 = await seedSupplierAndDoc(orgB.orgId, ownerB, { bankName: 'ACB', amountVnd: '100000' });
    const off1 = await seedSupplierAndDoc(orgOff.orgId, ownerOff, { bankName: 'VCB', amountVnd: '100000' });
    const appOff1 = await seedSupplierAndDoc(orgAppOff.orgId, ownerAppOff, { bankName: 'VCB', amountVnd: '100000' });

    const { batchId: aBatch1 } = await approveDisbursementBatch(orgA.orgId, ownerA, 'disbursement_sandbox', [a1.paymentId]);
    const { batchId: aBatch2 } = await approveDisbursementBatch(orgA.orgId, ownerA, 'disbursement_sandbox', [a2.paymentId]);
    const { batchId: aBatchHeld } = await approveDisbursementBatch(orgA.orgId, ownerA, 'disbursement_sandbox', [aHeld.paymentId]);
    const { batchId: bBatch1 } = await approveDisbursementBatch(orgB.orgId, ownerB, 'disbursement_sandbox', [b1.paymentId]);
    const { batchId: offBatch } = await approveDisbursementBatch(orgOff.orgId, ownerOff, 'disbursement_sandbox', [off1.paymentId]);
    const { batchId: appOffBatch } = await approveDisbursementBatch(orgAppOff.orgId, ownerAppOff, 'disbursement_sandbox', [
      appOff1.paymentId,
    ]);

    // Make Org A batches strictly older than Org B, hold aBatchHeld via payable_after, and disable orgOff & orgAppOff.
    await unguarded(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET created_at = pg_catalog.now() - interval '2 hours' WHERE org_id = $1 AND id IN ($2, $3)`,
        [orgA.orgId, aBatch1, aBatch2],
      );
      await c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() + interval '2 hours' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, aHeld.paymentId],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgOff.orgId]);
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1`, [orgAppOff.orgId]);
    });

    // Limit 2 must pick rank-1 from Org A AND rank-1 from Org B (not 2 from Org A!), while excluding held/inactive orgs.
    const { rows: fairTop2 } = await sql<{ org_id: string; batch_id: string; provider: string }>`
      SELECT org_id, batch_id, provider
      FROM ludy_finance.disbursement_due_queued_batches(2)
    `.execute(workerDb);
    const fairOrgs = new Set(fairTop2.map((r) => r.org_id));
    expect(fairOrgs.has(orgA.orgId)).toBe(true);
    expect(fairOrgs.has(orgB.orgId)).toBe(true);

    // Full sweep excludes held batch, offboarding tenant, and finance-off tenant.
    const { rows: allDue } = await sql<{ org_id: string; batch_id: string }>`
      SELECT org_id, batch_id
      FROM ludy_finance.disbursement_due_queued_batches(200)
    `.execute(workerDb);
    const dueBatchIds = new Set(allDue.map((r) => r.batch_id));
    expect(dueBatchIds.has(aBatch1)).toBe(true);
    expect(dueBatchIds.has(aBatch2)).toBe(true);
    expect(dueBatchIds.has(bBatch1)).toBe(true);
    expect(dueBatchIds.has(aBatchHeld)).toBe(false);
    expect(dueBatchIds.has(offBatch)).toBe(false);
    expect(dueBatchIds.has(appOffBatch)).toBe(false);
  });
});
