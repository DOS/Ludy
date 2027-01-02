// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 55-1 (#14500):
//   - Scheduled trigger finance.disbursement_batch.attention_needed and starter template
//     disbursement_batch_attention_review (54 -> 55 templates)
//   - Reuses ludy_finance.disbursement_batch, disbursement_batch_item, and supplier_payment
//     using existing indexes via read-only finance.flow.disbursement_batch_attention_eval query
//   - Status buckets in priority order: ambiguous -> failed -> partial -> stuck_queued_or_submitting
//   - Entry times come from causing items (max(i.updated_at)), never batch.updated_at, so sibling
//     reconcile_status polling never rotates runKey or resets maxHoursWaiting
//   - Excludes resolved failed/partial batches once repaid via a newer batch, while retaining
//     LATE_*_DUPLICATE items requiring manual reconciliation
//   - partialTotalVnd sums ONLY unresolved failed items, never already-paid items on partial batches
//   - Exact decimal-string VND totals computed via decimal.js (zero JS float arithmetic)
//   - Excludes submitted, succeeded, cancelled, fresh submitting (<30m), held queued (future
//     hold_until), and recently runnable queued (<60m past GREATEST(created_at, hold_until))
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Rejects stale preferredBucket on dispatch and caps spoofed future asOfDate to dbToday
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero
//     dispatch/cancel/JE mutations and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Security invariants (FORBIDDEN, cross-org, MODULE_OFF, nested R0 audit, PII scrubbing)
//     live in apps/kernel/test/invariant/finance-disbursement-batch-flow-security.db.test.ts
//   - Uses fresh owner users per org (well under org_create_per_day = 5)
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactDisbursementBatchAttentionRunKey,
  financeCommands,
  financeQueries,
  type FlowDisbursementBatchAttentionCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 55-1 finance.disbursement_batch.attention_needed (#14500)', () => {
  const dbName = `ludy_test_flows_w55_disb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const hashKeyId = 'k-w55-disb-1';
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgMany = '';
  let ownerA = '';
  let ownerMany = '';
  let entityA1 = '';
  let supplierA = '';
  let bankAccountA = '';
  let bankHashA = '';
  let supplierMany = '';
  let bankAccountMany = '';
  let bankHashMany = '';
  let todayIso = '';
  let periodYm = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedSupplierWithBank(
    c: pg.Client,
    orgId: string,
    ownerId: string,
    name: string,
  ): Promise<{ supplierId: string; bankAccountId: string; numberHash: string }> {
    const supplierId = randomUUID();
    const bankAccountId = randomUUID();
    const numberHash = randomBytes(32).toString('hex');
    await c.query('BEGIN');
    try {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', $3, $4, 'ap@w55-disb.test')`,
        [orgId, supplierId, name, `03${Math.floor(10000000 + Math.random() * 89999999)}`],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account
          (org_id, id, party_id, bank_name, account_holder_sealed, number_sealed, number_hash, hash_key_id, last4, status, created_by, created_at)
         VALUES ($1, $2, $3, 'VCB', 'ludy:s1:test-holder', 'ludy:s1:test-number', $4, $5, '1234', 'active', $6, pg_catalog.now() - interval '45 days')`,
        [orgId, bankAccountId, supplierId, numberHash, hashKeyId, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account_change
          (org_id, id, party_id, account_id, kind, new_number_hash, changed_by, step_up_at)
         VALUES ($1, $2, $3, $4, 'added', $5, $6, pg_catalog.now())`,
        [orgId, randomUUID(), supplierId, bankAccountId, numberHash, ownerId],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
    return { supplierId, bankAccountId, numberHash };
  }

  async function seedPaymentDoc(opts: {
    orgId: string;
    legalEntityId: string;
    supplierId: string;
    bankAccountId: string;
    numberHash: string;
    ownerId: string;
    amount: string;
  }): Promise<{ documentId: string; paymentId: string; entryId: string }> {
    const documentId = randomUUID();
    const entryId = randomUUID();
    const paymentId = randomUUID();
    const proposalId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document
            (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, $7::numeric(19, 4), 0, $7::numeric(19, 4))`,
          [opts.orgId, documentId, opts.legalEntityId, opts.supplierId, `AP-${randomUUID().slice(0, 8)}`, todayIso, opts.amount],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry
            (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, $4::date, 'AP bill for disbursement flow test', 'finance.purchase_document', $5)`,
          [opts.orgId, entryId, opts.legalEntityId, todayIso, documentId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line
            (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3::numeric(19, 4), 0, NULL, $5), ($1, $2, 2, '331', 0, $3::numeric(19, 4), $4, $5)`,
          [opts.orgId, entryId, opts.amount, opts.supplierId, opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.supplier_payment
            (org_id, id, legal_entity_id, party_id, purchase_document_id, bank_account_id, number_hash, hash_key_id,
             proposal_id, amount, currency, status, approved_by, approver_step_up_at, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10::numeric(19, 4), 'VND', 'approved', $11, pg_catalog.now() - interval '2 days', pg_catalog.now() - interval '2 days')`,
          [
            opts.orgId,
            paymentId,
            opts.legalEntityId,
            opts.supplierId,
            documentId,
            opts.bankAccountId,
            opts.numberHash,
            hashKeyId,
            proposalId,
            opts.amount,
            opts.ownerId,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return { documentId, paymentId, entryId };
  }

  async function seedBatchWithItems(opts: {
    orgId: string;
    legalEntityId: string;
    status:
      | 'queued'
      | 'submitting'
      | 'submitted'
      | 'partial'
      | 'succeeded'
      | 'failed'
      | 'ambiguous'
      | 'cancelled';
    totalAmount: string;
    provider?: 'disbursement_tingee' | 'disbursement_sandbox';
    approvedBy?: string | null;
    cancelledBy?: string | null;
    cancelReason?: string | null;
    holdUntilSql?: string;
    createdAtSql?: string;
    updatedAtSql?: string;
    items?: Array<{
      supplierPaymentId: string;
      purchaseDocumentId: string;
      amount: string;
      status: 'queued' | 'submitting' | 'submitted' | 'succeeded' | 'failed' | 'ambiguous' | 'cancelled';
      providerCode?: string | null;
      submittingAtSql?: string;
      settledAtSql?: string;
      updatedAtSql?: string;
    }>;
  }): Promise<{ id: string; proposalId: string }> {
    const id = randomUUID();
    const proposalId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.disbursement_batch (
           org_id, id, legal_entity_id, provider, proposal_id, approved_by, approver_step_up_at,
           total_amount, currency, hold_until, status, cancelled_by, cancelled_at, cancel_reason,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, pg_catalog.now() - interval '4 hours',
           $7::numeric(19, 4), 'VND', ${opts.holdUntilSql ?? 'NULL'}, $8, $9,
           CASE WHEN $8::text = 'cancelled' THEN pg_catalog.now() ELSE NULL END,
           $10,
           ${opts.createdAtSql ?? 'pg_catalog.now()'},
           ${opts.updatedAtSql ?? 'pg_catalog.now()'}
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.provider ?? 'disbursement_tingee',
          proposalId,
          opts.approvedBy ?? null,
          opts.totalAmount,
          opts.status,
          opts.cancelledBy ?? null,
          opts.cancelReason ?? null,
        ],
      );
      for (const item of opts.items ?? []) {
        await c.query(
          `INSERT INTO ludy_finance.disbursement_batch_item (
             org_id, id, legal_entity_id, batch_id, supplier_payment_id, purchase_document_id,
             idempotency_key, amount, status, provider_code, submitting_at, settled_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8::numeric(19, 4), $9, $10,
             ${item.submittingAtSql ?? 'NULL'},
             ${item.settledAtSql ?? 'NULL'},
             ${opts.createdAtSql ?? 'pg_catalog.now()'},
             ${item.updatedAtSql ?? opts.updatedAtSql ?? 'pg_catalog.now()'}
           )`,
          [
            opts.orgId,
            randomUUID(),
            opts.legalEntityId,
            id,
            item.supplierPaymentId,
            item.purchaseDocumentId,
            `LUDY-${randomBytes(12).toString('hex')}`,
            item.amount,
            item.status,
            item.providerCode ?? null,
          ],
        );
      }
    });
    return { id, proposalId };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    // One fresh owner user per org (well under org_create_per_day = 5).
    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-a@example.com',
      name: 'Owner A',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Disbursement Flow Org A')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Disbursement Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      const getDefaultEntity = async (oid: string) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [oid],
          )
        ).rows[0]!.id;

      entityA1 = await getDefaultEntity(orgA);

      const sA = await seedSupplierWithBank(c, orgA, ownerA, 'Private Vendor A');
      supplierA = sA.supplierId;
      bankAccountA = sA.bankAccountId;
      bankHashA = sA.numberHash;

      const sMany = await seedSupplierWithBank(c, orgMany, ownerMany, 'Private Vendor Many');
      supplierMany = sMany.supplierId;
      bankAccountMany = sMany.bankAccountId;
      bankHashMany = sMany.numberHash;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('registers finance.disbursement_batch.attention_needed, tracks unresolved items with exact decimal VND totals, ignores sibling batch.updated_at bumps, drops repaid/voided/settled/exported failed batches while keeping LATE_*_DUPLICATE and stale, handles P/Q partial transitions, falls back safely with AI off, and paginates past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.disbursement_batch.attention_needed');

    // Empty org returns [].
    const emptyEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toEqual([]);

    const payAmb = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '10000000.2500',
    });
    const payFail = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '2500000.5000',
    });
    const payRepaid = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '8000000.0000',
    });
    const payLateDup = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '300000.0000',
    });
    const payStale = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '600000.0000',
    });
    const payExported = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '700000.0000',
    });
    const payVoided = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '450000.0000',
    });
    const payStaleSettled = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '350000.0000',
    });
    const payAmbFail = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '400000.0000',
    });
    const paySubLateDup = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '200000.0000',
    });
    const payPartPaid = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '99000000.0000',
    });
    const payPartFail = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '1000000.0000',
    });

    const syntheticCancelReason = 'Private bank err note 765432';

    // Included:
    //   - ambiguous: 10000000.25 (item updated 3h ago)
    //   - failed (unresolved): 2500000.50 (item updated 2h ago)
    //   - failed (LATE_SUCCESS_DUPLICATE, even with newer succeeded batch on same invoice): 300000
    //   - partial (99M succeeded + 1M failed -> reports 1M at risk, NOT 100M!)
    //   - stuck queued (no hold_until, created 90m ago): 1000000.25
    //   - stuck queued (hold_until 75m ago, created 3h ago): 500000
    //   - stuck submitting (submitting_at 45m ago): 750000
    // Excluded:
    //   - failed batch repaid by a later succeeded batch (payRepaid)
    //   - fresh submitting (updated 10m ago)
    //   - queued with future hold_until (+2h)
    //   - queued with hold_until 20m ago (<60m runnable)
    //   - submitted, succeeded, cancelled
    const bAmb = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'ambiguous',
      totalAmount: '10400000.2500',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
      items: [
        {
          supplierPaymentId: payAmb.paymentId,
          purchaseDocumentId: payAmb.documentId,
          amount: '10000000.2500',
          status: 'ambiguous',
          updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
        },
        {
          supplierPaymentId: payAmbFail.paymentId,
          purchaseDocumentId: payAmbFail.documentId,
          amount: '400000.0000',
          status: 'failed',
          updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
        },
      ],
    });
    // Earlier failed attempt on payFail -> superseded by newer failed retry bFail (must NOT double-count!).
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '2500000.5000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '6 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '5 hours'`,
      items: [{
        supplierPaymentId: payFail.paymentId,
        purchaseDocumentId: payFail.documentId,
        amount: '2500000.5000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '5 hours'`,
      }],
    });
    const bFail = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '2500000.5000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payFail.paymentId,
        purchaseDocumentId: payFail.documentId,
        amount: '2500000.5000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    // Failed batch repaid in a newer succeeded batch -> MUST be excluded!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '8000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '6 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '5 hours'`,
      items: [{
        supplierPaymentId: payRepaid.paymentId,
        purchaseDocumentId: payRepaid.documentId,
        amount: '8000000.0000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '5 hours'`,
      }],
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'succeeded',
      totalAmount: '8000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '4 hours'`,
      items: [{
        supplierPaymentId: payRepaid.paymentId,
        purchaseDocumentId: payRepaid.documentId,
        amount: '8000000.0000',
        status: 'succeeded',
        updatedAtSql: `pg_catalog.now() - interval '4 hours'`,
      }],
    });
    // Failed item with LATE_SUCCESS_DUPLICATE -> MUST stay included even if a newer retry failed with SUPERSEDED_BY_LATE_SUCCESS (counted ONCE!).
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '300000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
      items: [{
        supplierPaymentId: payLateDup.paymentId,
        purchaseDocumentId: payLateDup.documentId,
        amount: '300000.0000',
        status: 'failed',
        providerCode: 'LATE_SUCCESS_DUPLICATE',
        updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
      }],
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '300000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payLateDup.paymentId,
        purchaseDocumentId: payLateDup.documentId,
        amount: '300000.0000',
        status: 'failed',
        providerCode: 'SUPERSEDED_BY_LATE_SUCCESS',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    // Submitted batch carrying durable LATE_IN_FLIGHT_DUPLICATE -> MUST be included under failed bucket!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitted',
      totalAmount: '200000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: paySubLateDup.paymentId,
        purchaseDocumentId: paySubLateDup.documentId,
        amount: '200000.0000',
        status: 'failed',
        providerCode: 'LATE_IN_FLIGHT_DUPLICATE',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    // Failed item whose invoice was voided via purchase_document_void -> MUST be excluded!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '450000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payVoided.paymentId,
        purchaseDocumentId: payVoided.documentId,
        amount: '450000.0000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const rev = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id
           ) VALUES ($1, $2::date, 'Void AP doc', 'finance.reversal', $3, $4, $5) RETURNING id`,
          [orgA, todayIso, randomUUID(), payVoided.entryId, entityA1],
        );
        const revId = rev.rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 0, 450000, NULL, $4), ($1, $2, 2, '331', 450000, 0, $3, $4)`,
          [orgA, revId, supplierA, entityA1],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, voided_by)
           VALUES ($1, $2, $3, 'Voided invoice test', $4)`,
          [orgA, payVoided.documentId, revId, ownerA],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    // Failed item with stale payment whose invoice was settled via manual cash_voucher -> MUST be excluded!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '350000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payStaleSettled.paymentId,
        purchaseDocumentId: payStaleSettled.documentId,
        amount: '350000.0000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `UPDATE ludy_finance.supplier_payment SET status = 'stale' WHERE org_id = $1 AND id = $2`,
          [orgA, payStaleSettled.paymentId],
        );
        const propId = randomUUID();
        const cvId = randomUUID();
        const jeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, legal_entity_id, decided_by, decided_at)
           VALUES ($1, $2, 'finance.voucher.record', 'finance.voucher.record', 'executed', 'Manual settlement test', $3::jsonb, $4, $5, pg_catalog.now())`,
          [orgA, propId, JSON.stringify({ invoiceAllocations: [{ documentId: payStaleSettled.documentId, amount: '350000' }] }), entityA1, ownerA],
        );
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, voucher_date, cash_account, party_id, proposal_id, description, amount, created_by)
           VALUES ($1, $2, $3, 'bank_debit', $4::date, '1121', $5, $6, 'Manual settle stale invoice', 350000, $7)`,
          [orgA, cvId, entityA1, todayIso, supplierA, propId, ownerA],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Manual settle stale invoice', 'finance.cash_voucher', $4, $5)`,
          [orgA, jeId, todayIso, cvId, entityA1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', 350000, 0, $3, $4), ($1, $2, 2, '1121', 0, 350000, NULL, $4)`,
          [orgA, jeId, supplierA, entityA1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    // Failed item with stale payment (bank account changed while queued, no replacement payment) -> MUST stay included!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '600000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payStale.paymentId,
        purchaseDocumentId: payStale.documentId,
        amount: '600000.0000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.supplier_payment SET status = 'stale' WHERE org_id = $1 AND id = $2`,
        [orgA, payStale.paymentId],
      );
    });
    // Failed item handed off to manual bank-file/VietQR rail (export_count > 0) -> MUST be excluded!
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '700000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      items: [{
        supplierPaymentId: payExported.paymentId,
        purchaseDocumentId: payExported.documentId,
        amount: '700000.0000',
        status: 'failed',
        updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
      }],
    });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.supplier_payment SET export_count = 1, exported_by = $3 WHERE org_id = $1 AND id = $2`,
        [orgA, payExported.paymentId, ownerA],
      );
    });
    // Partial batch: 99M succeeded + 1M unresolved failed -> MUST report 1M, NOT 100M!
    const bPart = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'partial',
      totalAmount: '100000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '1 hour'`,
      items: [
        {
          supplierPaymentId: payPartPaid.paymentId,
          purchaseDocumentId: payPartPaid.documentId,
          amount: '99000000.0000',
          status: 'succeeded',
          updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
        },
        {
          supplierPaymentId: payPartFail.paymentId,
          purchaseDocumentId: payPartFail.documentId,
          amount: '1000000.0000',
          status: 'failed',
          updatedAtSql: `pg_catalog.now() - interval '1 hour'`,
        },
      ],
    });
    const bStuckQ1 = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '1000000.2500',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '90 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '90 minutes'`,
    });
    const bStuckQ2 = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '500000.0000',
      approvedBy: ownerA,
      holdUntilSql: `pg_catalog.now() - interval '75 minutes'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    const bStuckSub = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitting',
      totalAmount: '750000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '2 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '45 minutes'`,
    });

    // Excluded healthy/held/terminal batches.
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitting',
      totalAmount: '999999.0000',
      createdAtSql: `pg_catalog.now() - interval '20 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '10 minutes'`,
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '888888.0000',
      holdUntilSql: `pg_catalog.now() + interval '2 hours'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '777777.0000',
      holdUntilSql: `pg_catalog.now() - interval '20 minutes'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitted',
      totalAmount: '666666.0000',
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'cancelled',
      totalAmount: '444444.0000',
      cancelledBy: ownerA,
      cancelReason: syntheticCancelReason,
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
    });

    // Security invariants (nested R0 audit, PII scrubbing, cross-org, MODULE_OFF) are in test/invariant/finance-disbursement-batch-flow-security.db.test.ts.
    const evalRows = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.bucket).toBe('ambiguous');
    expect(c0.matchingBuckets).toEqual([
      'ambiguous',
      'failed',
      'partial',
      'stuck_queued_or_submitting',
    ]);
    // 1 ambiguous (10000000.25 + 400000 failed) + 4 failed (1 unresolved + 1 LATE_SUCCESS_DUPLICATE + 1 stale w/ no replacement + 1 submitted LATE_IN_FLIGHT_DUPLICATE) + 1 partial + 3 stuck = 9
    expect(c0.attentionTotalCount).toBe(9);
    // 10400000.25 + 3600000.50 + 1000000 + 2250000.25 = 17250001
    expect(c0.attentionTotalVnd).toBe('17250001');
    expect(c0.ambiguousCount).toBe(1);
    expect(c0.ambiguousTotalVnd).toBe('10400000.25');
    expect(c0.failedCount).toBe(4);
    expect(c0.failedTotalVnd).toBe('3600000.5');
    expect(c0.partialCount).toBe(1);
    expect(c0.partialTotalVnd).toBe('1000000');
    expect(c0.stuckQueuedCount).toBe(2);
    expect(c0.stuckSubmittingCount).toBe(1);
    expect(c0.stuckTotalCount).toBe(3);
    expect(c0.stuckTotalVnd).toBe('2250000.25');
    expect(c0.maxHoursWaiting).toBeGreaterThanOrEqual(3);
    expect(c0.runKey.length).toBeLessThanOrEqual(80);

    const evalJson = JSON.stringify(c0);
    for (const secret of [
      bAmb.id,
      bAmb.proposalId,
      bFail.id,
      bFail.proposalId,
      bPart.id,
      bPart.proposalId,
      bStuckQ1.id,
      bStuckQ2.id,
      bStuckSub.id,
      ownerA,
      supplierA,
      'Private Vendor A',
      'disbursement_tingee',
      syntheticCancelReason,
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // Sibling reconcile_status polling bumps ONLY batch.updated_at -> runKey & maxHoursWaiting MUST stay unchanged!
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET updated_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
        [orgA, bAmb.id],
      );
    });
    const evalAfterBatchBump = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterBatchBump[0]?.runKey).toBe(c0.runKey);
    expect(evalAfterBatchBump[0]?.maxHoursWaiting).toBeGreaterThanOrEqual(3);

    // Adding a newer ambiguous batch rotates the runKey immediately.
    const payAmb2 = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '1000000.0000',
    });
    const bAmb2 = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'ambiguous',
      totalAmount: '1000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '15 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '5 minutes'`,
      items: [{
        supplierPaymentId: payAmb2.paymentId,
        purchaseDocumentId: payAmb2.documentId,
        amount: '1000000.0000',
        status: 'ambiguous',
        updatedAtSql: `pg_catalog.now() - interval '5 minutes'`,
      }],
    });
    const evalAfterNewAmb = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterNewAmb[0]?.ambiguousCount).toBe(2);
    expect(evalAfterNewAmb[0]?.ambiguousTotalVnd).toBe('11400000.25');
    expect(evalAfterNewAmb[0]?.runKey).not.toBe(c0.runKey);
    expect(JSON.stringify(evalAfterNewAmb[0])).not.toContain(bAmb2.id);

    // Spoofed future asOfDate and period are capped to databaseToday (cannot flag fresh batches early).
    const futureEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1, asOfDate: '2099-12-31', period: '2099-12' },
      { orgId: orgA, actor: asSystem },
    );
    expect(futureEval[0]?.asOfDate).toBe(todayIso);
    expect(futureEval[0]?.period).toBe(periodYm);
    expect(futureEval[0]?.attentionTotalCount).toBe(10);

    // Install zero-setup disbursement_batch_attention_review template and enable it.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'disbursement_batch_attention_review',
        name: 'Disbursement batch attention review test',
        enable: false,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':disb:');
    expect(cand.idempotencyKey).toContain(`:ambiguous:${periodYm}:`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'ambiguous',
    });

    // Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-VENDOR-123',
          bankAccountNumber: '1903000111222',
          reference: 'LUDY-spoofedref1234567890',
          cancelReason: 'SPOOFED-ERROR-TEXT',
          attentionTotalCount: 987654,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-PREFLIGHT-VENDOR',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('disbursementBatch.legalEntityId');
    expect(Object.keys(facts)).not.toContain('disbursementBatch.runKey');
    expect(facts['disbursementBatch.bucket']).toBe('ambiguous');
    expect(facts['disbursementBatch.attentionTotalCount']).toBe(10);
    expect(facts['disbursementBatch.ambiguousCount']).toBe(2);
    expect(facts['disbursementBatch.ambiguousTotalVnd']).toBe('11400000.25');
    expect(facts['disbursementBatch.partialTotalVnd']).toBe('1000000');
    expect(facts['disbursementBatch.stuckTotalCount']).toBe(3);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      ownerA,
      supplierA,
      evalAfterNewAmb[0]!.runKey,
      bAmb.id,
      bAmb.proposalId,
      bAmb2.id,
      bAmb2.proposalId,
      'Private Vendor A',
      'disbursement_tingee',
      'SPOOFED-VENDOR-123',
      'SPOOFED-PREFLIGHT-VENDOR',
      '1903000111222',
      'LUDY-spoofedref1234567890',
      'SPOOFED-ERROR-TEXT',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Trạng thái mơ hồ');
    expect(preflight.request.fallbackText).toContain('11400000.25 VND');

    // Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    // link-only notice, zero dispatch/cancel/JE mutations.
    const statusSnapshotBefore = await admin(async (c) =>
      (
        await c.query<{ status: string; n: string }>(
          `SELECT status, pg_catalog.count(*)::text AS n
           FROM ludy_finance.disbursement_batch
           WHERE org_id = $1
           GROUP BY status
           ORDER BY status`,
          [orgA],
        )
      ).rows,
    );
    const vouchersBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );

    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:disb:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toBe('Rà soát lô chi hộ nhà cung cấp cần chú ý');
    expect(tasks[0]!.description).toContain('Chi hộ nhà cung cấp');
    expect(tasks[0]!.description).toContain('không tự động gửi lại, hủy hay ghi nhận bút toán');
    expect(tasks[0]!.description).not.toContain('11400000.25');
    expect(tasks[0]!.description).not.toContain('Trạng thái mơ hồ');

    const statusSnapshotAfter = await admin(async (c) =>
      (
        await c.query<{ status: string; n: string }>(
          `SELECT status, pg_catalog.count(*)::text AS n
           FROM ludy_finance.disbursement_batch
           WHERE org_id = $1
           GROUP BY status
           ORDER BY status`,
          [orgA],
        )
      ).rows,
    );
    const vouchersAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(statusSnapshotAfter).toEqual(statusSnapshotBefore);
    expect(vouchersAfter).toBe(vouchersBefore);

    // P/Q partial entry-time sequence: batch P had an earlier failure (-4h) while its sibling was still
    // submitted; after batch Q entered partial (-2h), P's sibling settles (-10m) and P enters partial ->
    // partial runKey MUST rotate immediately so P is never silently masked by Q.
    const partialBeforeP = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1, preferredBucket: 'partial' },
      { orgId: orgA, actor: asSystem },
    );
    const payPPaid = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '500000.0000',
    });
    const payPFail = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entityA1, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '100000.0000',
    });
    const bPartP = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'partial',
      totalAmount: '600000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '10 minutes'`,
      items: [
        {
          supplierPaymentId: payPPaid.paymentId,
          purchaseDocumentId: payPPaid.documentId,
          amount: '500000.0000',
          status: 'succeeded',
          providerCode: 'MANUAL_RECONCILE_REQUIRED',
          settledAtSql: `pg_catalog.now() - interval '3 hours'`,
          updatedAtSql: `pg_catalog.now() - interval '10 minutes'`,
        },
        {
          supplierPaymentId: payPFail.paymentId,
          purchaseDocumentId: payPFail.documentId,
          amount: '100000.0000',
          status: 'failed',
          updatedAtSql: `pg_catalog.now() - interval '4 hours'`,
        },
      ],
    });
    const partialAfterP = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1, preferredBucket: 'partial' },
      { orgId: orgA, actor: asSystem },
    );
    expect(partialBeforeP[0]?.runKey).toBeTruthy();
    expect(partialAfterP[0]?.partialCount).toBe(2);
    expect(partialAfterP[0]?.runKey).not.toBe(partialBeforeP[0]?.runKey);
    // Clean up bPartP so subsequent assertions stay scoped to the original fixture counts.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET status = 'succeeded' WHERE org_id = $1 AND id = $2`,
        [orgA, bPartP.id],
      );
    });

    // Reject stale preferredBucket on dispatch (after resolving partial batch so partial is inactive).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET status = 'succeeded' WHERE org_id = $1 AND id = $2`,
        [orgA, bPart.id],
      );
    });
    const staleBucketDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${flow.id}:disb:stale-bucket-test`,
        rawPayload: {
          legalEntityId: entityA1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'partial',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleBucketDispatch.status).toBe('blocked');

    // Per-bucket condition evaluation does not let higher-priority ambiguous mask stuck_queued_or_submitting.
    await app.execute(
      'kernel.flow.update',
      {
        flowId: flow.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'disbursementBatch.bucket', op: 'eq', value: 'stuck_queued_or_submitting' }],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.rawPayload.bucket).toBe('stuck_queued_or_submitting');

    // Resolving the older ambiguous batch keeps the newest-entrant runKey unchanged (zero re-alert).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET status = 'succeeded' WHERE org_id = $1 AND id = $2`,
        [orgA, bAmb.id],
      );
    });
    const evalAfterResolveOlder = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterResolveOlder[0]?.ambiguousCount).toBe(1);
    expect(evalAfterResolveOlder[0]?.runKey).toBe(evalAfterNewAmb[0]!.runKey);

    // Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Disbursement Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Disbursement Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const payMany = await seedPaymentDoc({
      orgId: orgMany, legalEntityId: activeEntity, supplierId: supplierMany,
      bankAccountId: bankAccountMany, numberHash: bankHashMany, ownerId: ownerMany,
      amount: '3000000.0000',
    });
    await seedBatchWithItems({
      orgId: orgMany,
      legalEntityId: activeEntity,
      status: 'failed',
      totalAmount: '3000000.0000',
      approvedBy: ownerMany,
      items: [{
        supplierPaymentId: payMany.paymentId,
        purchaseDocumentId: payMany.documentId,
        amount: '3000000.0000',
        status: 'failed',
      }],
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'disbursement_batch_attention_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'failed',
    });

    // Helper produces deterministic run keys <= 80 chars.
    const sampleKey = compactDisbursementBatchAttentionRunKey(
      activeEntity,
      'stuck_queued_or_submitting',
      periodYm,
      'abcdef012345',
    );
    expect(sampleKey.length).toBeLessThanOrEqual(80);
  });

  it('detects LATE_*_DUPLICATE while batch is still submitting (before and after 30m stuck threshold) and blocks disbursement totals in calendar leave_block_add titles (#14533)', async () => {
    const entitySub = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Submitting Late Dup Branch', 'branch', $3)`,
        [orgA, entitySub, ownerA],
      );
    });

    const payLate1 = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entitySub, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '275000.5000',
    });
    const paySub1 = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entitySub, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '500000.0000',
    });
    const bSubFresh = await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entitySub,
      status: 'submitting',
      totalAmount: '775000.5000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '25 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '5 minutes'`,
      items: [
        {
          supplierPaymentId: payLate1.paymentId,
          purchaseDocumentId: payLate1.documentId,
          amount: '275000.5000',
          status: 'failed',
          providerCode: 'LATE_IN_FLIGHT_DUPLICATE',
          updatedAtSql: `pg_catalog.now() - interval '20 minutes'`,
        },
        {
          supplierPaymentId: paySub1.paymentId,
          purchaseDocumentId: paySub1.documentId,
          amount: '500000.0000',
          status: 'submitting',
          submittingAtSql: `pg_catalog.now() - interval '5 minutes'`,
          updatedAtSql: `pg_catalog.now() - interval '5 minutes'`,
        },
      ],
    });

    // Fresh submitting batch (< 30m) carrying LATE_IN_FLIGHT_DUPLICATE must surface immediately in failed bucket.
    const freshEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entitySub },
      { orgId: orgA, actor: asSystem },
    );
    expect(freshEval).toHaveLength(1);
    const fresh = freshEval[0]!;
    expect(fresh.bucket).toBe('failed');
    expect(fresh.matchingBuckets).toEqual(['failed']);
    expect(fresh.attentionTotalCount).toBe(1);
    expect(fresh.failedCount).toBe(1);
    expect(fresh.stuckSubmittingCount).toBe(0);
    expect(fresh.stuckTotalCount).toBe(0);
    expect(fresh.failedTotalVnd).toBe('275000.5');
    expect(fresh.attentionTotalVnd).toBe('275000.5');

    // Sibling batch.updated_at bump must not rotate runKey while still < 30m.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET updated_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
        [orgA, bSubFresh.id],
      );
    });
    const freshAfterBump = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entitySub },
      { orgId: orgA, actor: asSystem },
    );
    expect(freshAfterBump[0]?.runKey).toBe(fresh.runKey);

    // Once the submitting sibling crosses 30m stuck (submitting_at + 30m = -15m > late_dup_entry_at = -20m),
    // failedTotalVnd adds the stuck submitting item amount and runKey rotates without double-counting stuckSubmittingCount.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch_item
         SET submitting_at = pg_catalog.now() - interval '45 minutes',
             updated_at = pg_catalog.now() - interval '45 minutes'
         WHERE org_id = $1 AND batch_id = $2 AND status = 'submitting'`,
        [orgA, bSubFresh.id],
      );
    });
    const stuckSameBatch = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entitySub },
      { orgId: orgA, actor: asSystem },
    );
    expect(stuckSameBatch).toHaveLength(1);
    expect(stuckSameBatch[0]!.bucket).toBe('failed');
    expect(stuckSameBatch[0]!.attentionTotalCount).toBe(1);
    expect(stuckSameBatch[0]!.failedCount).toBe(1);
    expect(stuckSameBatch[0]!.stuckSubmittingCount).toBe(0);
    expect(stuckSameBatch[0]!.failedTotalVnd).toBe('775000.5');
    expect(stuckSameBatch[0]!.attentionTotalVnd).toBe('775000.5');
    expect(stuckSameBatch[0]!.runKey).not.toBe(fresh.runKey);

    // Adding a second stuck submitting batch with LATE_SUCCESS_DUPLICATE aggregates both without inflating stuck counts.
    const payLate2 = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entitySub, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '125000.2500',
    });
    const paySub2 = await seedPaymentDoc({
      orgId: orgA, legalEntityId: entitySub, supplierId: supplierA,
      bankAccountId: bankAccountA, numberHash: bankHashA, ownerId: ownerA,
      amount: '800000.2500',
    });
    await seedBatchWithItems({
      orgId: orgA,
      legalEntityId: entitySub,
      status: 'submitting',
      totalAmount: '925000.5000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '60 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '45 minutes'`,
      items: [
        {
          supplierPaymentId: payLate2.paymentId,
          purchaseDocumentId: payLate2.documentId,
          amount: '125000.2500',
          status: 'failed',
          providerCode: 'LATE_SUCCESS_DUPLICATE',
          updatedAtSql: `pg_catalog.now() - interval '1 minute'`,
        },
        {
          supplierPaymentId: paySub2.paymentId,
          purchaseDocumentId: paySub2.documentId,
          amount: '800000.2500',
          status: 'submitting',
          submittingAtSql: `pg_catalog.now() - interval '45 minutes'`,
          updatedAtSql: `pg_catalog.now() - interval '45 minutes'`,
        },
      ],
    });
    const bothEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entitySub },
      { orgId: orgA, actor: asSystem },
    );
    expect(bothEval).toHaveLength(1);
    expect(bothEval[0]!.attentionTotalCount).toBe(2);
    expect(bothEval[0]!.failedCount).toBe(2);
    expect(bothEval[0]!.stuckSubmittingCount).toBe(0);
    expect(bothEval[0]!.failedTotalVnd).toBe('1700001');
    expect(bothEval[0]!.attentionTotalVnd).toBe('1700001');
    expect(bothEval[0]!.runKey).not.toBe(stuckSameBatch[0]!.runKey);

    const rawPayload = {
      legalEntityId: entitySub,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'failed',
    };

    // Calendar leave_block_add sink guard: direct trigger interpolation is blocked.
    const calLeakCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Disbursement calendar title leak test',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'cal_leak',
            kind: 'action',
            actionType: 'kernel.calendar.leave_block_add',
            config: {
              userId: ownerA,
              startsAt: `${todayIso}T09:00:00+07:00`,
              endsAt: `${todayIso}T10:00:00+07:00`,
              title: 'Disb {{trigger.disbursementBatch.attentionTotalVnd}}',
              allDay: false,
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calLeakFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: calLeakCreated.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calLeakRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: calLeakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${calLeakFlow.id}:disb:cal-leak-test`,
        rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(calLeakRes.status).toBe('failed');
    expect(calLeakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    // Calendar leave_block_add sink guard: ai_fallback summary interpolation is blocked (treatAiFallbackAsDerived = true).
    const calFallbackLeakCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Disbursement calendar AI fallback leak test',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { coworkerKey: 'finance', language: 'vi' },
          },
          {
            id: 'cal_fallback_leak',
            kind: 'action',
            actionType: 'kernel.calendar.leave_block_add',
            config: {
              userId: ownerA,
              startsAt: `${todayIso}T10:00:00+07:00`,
              endsAt: `${todayIso}T11:00:00+07:00`,
              title: '{{steps.ai_sum.summary}}',
              allDay: false,
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calFallbackLeakFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: calFallbackLeakCreated.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calFallbackLeakRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: calFallbackLeakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${calFallbackLeakFlow.id}:disb:cal-fallback-leak-test`,
        rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(calFallbackLeakRes.status).toBe('partial');
    expect(calFallbackLeakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    const leakedCalCount = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.calendar_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(leakedCalCount).toBe(0);

    // Static title (zero trigger/derived interpolation) remains allowed.
    const calStaticCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Disbursement calendar static title test',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'cal_static',
            kind: 'action',
            actionType: 'kernel.calendar.leave_block_add',
            config: {
              userId: ownerA,
              startsAt: `${todayIso}T11:00:00+07:00`,
              endsAt: `${todayIso}T12:00:00+07:00`,
              title: 'Rà soát lô chi hộ',
              allDay: false,
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calStaticFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: calStaticCreated.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const calStaticRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: calStaticFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${calStaticFlow.id}:disb:cal-static-test`,
        rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(calStaticRes.status).toBe('succeeded');

    const staticCalEvents = await admin(async (c) =>
      (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND user_id = $2`,
          [orgA, ownerA],
        )
      ).rows,
    );
    expect(staticCalEvents).toEqual([{ title: 'Rà soát lô chi hộ' }]);
  });
});
