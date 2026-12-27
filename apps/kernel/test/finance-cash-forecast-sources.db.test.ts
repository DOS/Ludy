// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for 90-day cash flow forecast integration with recurring customer invoices
// and scheduled Tingee disbursement batches (Wave 28-3; Refs #13049):
// - Active recurring_sales_invoice schedules project 90-day inflows and strictly deduplicate against
//   recurring_sales_invoice_run so already-billed periods are never double-counted;
// - Queued disbursement_batch_item rows project as scheduled_disbursement outflows without
//   double-counting the underlying supplier_payment or open AP 331 purchase_document;
// - Optional source toggles (includeRecurringAr, includeScheduledDisbursements, includeManualItems,
//   includeOpenArAp) filter cleanly and stay backward-compatible when omitted;
// - Low-cash troughWarning accurately reports date, shortfall, severity, and primaryOutflowSource;
// - Strict (org_id, legal_entity_id) tenant isolation and 100% AI-off operation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashForecast, RecurringSalesInvoiceGenerateForMonthResult } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const AS_OF = '2026-01-15';

suite('cash-flow forecast recurring AR & scheduled disbursement sources (#13049)', () => {
  const dbName = `ludy_test_cf_sources_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const prevDisbSandbox = process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-cf-sources-1', key: randomBytes(32) };

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@cf-sources.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; entity: string; customerId: string; supplierId: string };

  async function setupOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Forecast ${randomUUID().slice(0, 6)}`);
    const entity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgId],
          )
        ).rows[0]?.id as string,
    );
    const customerId = randomUUID();
    const supplierId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', 'Khach hang Dinh ky', '0312345678', 'billing@cf-sources.test'),
                ($1, $3, 'organization', 'NCC Chi ho', '0398765432', 'ap@cf-sources.test')`,
        [orgId, customerId, supplierId],
      );
    });
    return { orgId, owner, entity, customerId, supplierId };
  }

  async function addSecondEntity(o: Org): Promise<string> {
    return admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh 2', 'branch', $2) RETURNING id",
            [o.orgId, o.owner],
          )
        ).rows[0]?.id as string,
    );
  }

  async function seedOpeningCash(o: Org, entity: string, date: string, amount: string): Promise<void> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3::date, 'Opening cash', 'finance.opening_balance', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, $4), ($1, $2, 2, '411', 0, $3, $4)`,
        [o.orgId, entryId, amount, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  async function seedQueuedDisbursement(
    o: Org,
    entity: string,
    opts: { amount: string; invoiceDate: string; dueDate: string; capDate: string },
  ): Promise<{ batchId: string; itemId: string; paymentId: string; documentId: string }> {
    const documentId = randomUUID();
    const entryId = randomUUID();
    const proposalId = randomUUID();
    const paymentId = randomUUID();
    const batchProposalId = randomUUID();
    const batchId = randomUUID();
    const itemId = randomUUID();
    const bankAccountId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8::numeric, 0, $8::numeric)`,
        [o.orgId, documentId, entity, o.supplierId, `AP-${randomUUID().slice(0, 6)}`, opts.invoiceDate, opts.dueDate, opts.amount],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry
          (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4::date, 'AP bill for disbursement', 'finance.purchase_document', $5)`,
        [o.orgId, entryId, entity, opts.invoiceDate, documentId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line
          (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', $3, 0, NULL, $5), ($1, $2, 2, '331', 0, $3, $4, $5)`,
        [o.orgId, entryId, opts.amount, o.supplierId, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      const numberHash = randomBytes(32).toString('hex');
      const idempotencyKey = `LUDY-${randomBytes(12).toString('hex')}`;
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account
          (org_id, id, party_id, bank_name, account_holder_sealed, number_sealed, number_hash, hash_key_id, last4, status, created_by, created_at)
         VALUES ($1, $2, $3, 'VCB', 'crove:s1:test-holder', 'crove:s1:test-number', $4, $5, '1234', 'active', $6, '2026-01-01T00:00:00Z'::timestamptz)`,
        [o.orgId, bankAccountId, o.supplierId, numberHash, hashRoot.id, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account_change
          (org_id, id, party_id, account_id, kind, new_number_hash, changed_by, step_up_at)
         VALUES ($1, $2, $3, $4, 'added', $5, $6, '2026-01-01T00:00:00Z'::timestamptz)`,
        [o.orgId, randomUUID(), o.supplierId, bankAccountId, numberHash, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_payment
          (org_id, id, legal_entity_id, party_id, purchase_document_id, bank_account_id, number_hash, hash_key_id, proposal_id, amount, currency, status, approved_by, approver_step_up_at, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric, 'VND', 'approved', $11, '2026-01-10T00:00:00Z'::timestamptz, '2026-01-10T00:00:00Z'::timestamptz)`,
        [o.orgId, paymentId, entity, o.supplierId, documentId, bankAccountId, numberHash, hashRoot.id, proposalId, opts.amount, o.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.disbursement_batch
          (org_id, id, legal_entity_id, provider, proposal_id, approved_by, approver_step_up_at, total_amount, currency, status)
         VALUES ($1, $2, $3, 'disbursement_sandbox', $4, $5, '2026-01-10T00:00:00Z'::timestamptz, $6::numeric, 'VND', 'queued')`,
        [o.orgId, batchId, entity, batchProposalId, o.owner, opts.amount],
      );
      await c.query(
        `INSERT INTO ludy_finance.disbursement_batch_item
          (org_id, id, legal_entity_id, batch_id, supplier_payment_id, purchase_document_id, idempotency_key, amount, status, cap_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, 'queued', $9::date)`,
        [o.orgId, itemId, entity, batchId, paymentId, documentId, idempotencyKey, opts.amount, opts.capDate],
      );
      await c.query('COMMIT');
    });

    return { batchId, itemId, paymentId, documentId };
  }

  beforeAll(async () => {
    process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = 'true';
    const base = new URL(ADMIN as string);
    const server = new URL(base.toString());
    server.pathname = '/postgres';
    const adminClient = new pg.Client({ connectionString: server.toString() });
    await adminClient.connect();
    try {
      await adminClient.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await adminClient.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 60_000);

  afterAll(async () => {
    if (prevDisbSandbox === undefined) delete process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED;
    else process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED = prevDisbSandbox;
    await pool?.end();
    if (ADMIN) {
      const server = new URL(ADMIN);
      server.pathname = '/postgres';
      const c = new pg.Client({ connectionString: server.toString() });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await c.end();
      }
    }
  }, 30_000);

  it('projects recurring AR (deduping generated drafts), projects scheduled disbursements without AP double-counting, and computes troughWarning', async () => {
    const org = await setupOrg();
    await seedOpeningCash(org, org.entity, '2026-01-01', '50000000');

    // Create a monthly recurring sales invoice schedule (10M + 10% VAT = 11M, day 31 -> Jan 31, Feb 28, Mar 31)
    const { id: tplId } = await rt.execute<{ id: string }>(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: org.entity,
        name: 'Goi dich vu hang thang',
        cadence: 'monthly',
        dayOfMonth: 31,
        startDate: '2026-01-01',
        currency: 'VND',
        buyer: { kind: 'business', partyId: org.customerId, name: 'Khach hang A' },
        lines: [{ description: 'Dich vu tu van', quantity: '1', unitPrice: '10000000', vatRate: '10%' }],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Generate draft for 2026-01 so 2026-01 MUST be deduplicated and never double-counted
    const gen = await rt.execute<RecurringSalesInvoiceGenerateForMonthResult>(
      'finance.recurring_sales_invoice.generate_for_month',
      { legalEntityId: org.entity, month: '2026-01', scheduleIds: [tplId] },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(gen.created).toHaveLength(1);

    // Seed a queued 60M Tingee disbursement batch item scheduled on 2026-01-20 backed by an AP 331 bill
    await seedQueuedDisbursement(org, org.entity, {
      amount: '60000000',
      invoiceDate: '2026-01-10',
      dueDate: '2026-01-25',
      capDate: '2026-01-20',
    });

    // Query with omitted toggles (backward-compatible defaults: all sources enabled, AI off)
    const forecast = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { legalEntityId: org.entity, asOf: AS_OF },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Recurring AR: 2026-01 excluded (generated), leaving 2026-02-28 (11M) and 2026-03-31 (11M) = 22M
    expect(forecast.recurringAr?.excludedGeneratedCount).toBe(1);
    expect(forecast.recurringAr?.itemCount).toBe(2);
    expect(forecast.recurringAr?.items.map((i) => [i.period, i.dueDate, i.amount])).toEqual([
      ['2026-02', '2026-02-28', '11000000'],
      ['2026-03', '2026-03-31', '11000000'],
    ]);
    expect(forecast.recurringAr?.total90).toBe('22000000');

    // Scheduled disbursement: 60M counted ONCE (NOT double-counted as open AP 331 or approved_payment)
    expect(forecast.scheduledDisbursements?.itemCount).toBe(1);
    expect(forecast.scheduledDisbursements?.total30).toBe('60000000');
    expect(forecast.checkpoints[0]?.payments).toBe('60000000');

    // Trough warning: on 2026-01-20 cash drops to 50M - 60M = -10M
    expect(forecast.low).toEqual({ date: '2026-01-20', balance: '-10000000' });
    expect(forecast.troughWarning).toEqual({
      date: '2026-01-20',
      projectedBalance: '-10000000',
      dayIndex: 5,
      belowZero: true,
      shortfall: '10000000',
      severity: 'critical',
      primaryOutflowSource: 'scheduled_disbursement',
    });
    // Day 90 balance: 50M - 60M + 22M = 12M
    expect(forecast.checkpoints[2]?.balance).toBe('12000000');

    // Toggling off recurring AR & scheduled disbursements removes their cash impact cleanly
    const toggled = await rt.query<CashForecast>(
      'finance.cash_forecast',
      {
        legalEntityId: org.entity,
        asOf: AS_OF,
        includeRecurringAr: false,
        includeScheduledDisbursements: false,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(toggled.checkpoints[2]?.balance).toBe('50000000');
    expect(toggled.troughWarning?.severity).toBe('healthy');
    expect(toggled.sourceToggles).toEqual({
      openArAp: true,
      recurringAr: false,
      scheduledDisbursements: false,
      manual: true,
    });
  });

  it('enforces strict (org_id, legal_entity_id) isolation across entities and organizations', async () => {
    const orgA = await setupOrg();
    const entityA2 = await addSecondEntity(orgA);
    const orgB = await setupOrg();

    await seedOpeningCash(orgA, orgA.entity, '2026-01-01', '40000000');
    await seedOpeningCash(orgA, entityA2, '2026-01-01', '40000000');
    await seedOpeningCash(orgB, orgB.entity, '2026-01-01', '40000000');

    await rt.execute(
      'finance.recurring_sales_invoice.create',
      {
        legalEntityId: orgA.entity,
        name: 'Entity 1 Retainer',
        cadence: 'monthly',
        dayOfMonth: 20,
        startDate: '2026-01-01',
        currency: 'VND',
        buyer: { kind: 'business', partyId: orgA.customerId, name: 'Entity 1 Customer' },
        lines: [{ description: 'Retainer', quantity: '1', unitPrice: '15000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await seedQueuedDisbursement(orgA, orgA.entity, {
      amount: '25000000',
      invoiceDate: '2026-01-10',
      dueDate: '2026-01-20',
      capDate: '2026-01-18',
    });

    const forecastA2 = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { legalEntityId: entityA2, asOf: AS_OF },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(forecastA2.recurringAr?.itemCount).toBe(0);
    expect(forecastA2.scheduledDisbursements?.itemCount).toBe(0);
    expect(forecastA2.checkpoints[2]?.balance).toBe('40000000');

    const forecastB = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { legalEntityId: orgB.entity, asOf: AS_OF },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(forecastB.recurringAr?.itemCount).toBe(0);
    expect(forecastB.scheduledDisbursements?.itemCount).toBe(0);
    expect(forecastB.checkpoints[2]?.balance).toBe('40000000');
  });

  it('Batch 101 P1-3 (#13038): 60 monthly schedules with full prior-year run history do not evict current-window dedup runs', async () => {
    const org = await setupOrg();
    await seedOpeningCash(org, org.entity, '2026-01-01', '100000000');

    const scheduleCount = 60;
    const linesJson = JSON.stringify([
      { description: 'Monthly retainer', unit: null, quantity: '1', unitPrice: '1000000', vatRate: '0%' },
    ]);

    // Seed 60 active monthly schedules (day 20), each with 12 prior-year runs (720 rows > DEDUP_ROWS_MAX=500)
    // plus a current-window 2026-01 generated run backed by an einvoice_draft.
    await admin(async (c) => {
      await c.query('BEGIN');
      const draftId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft
          (org_id, id, legal_entity_id, invoice_date, currency, buyer_kind, buyer_party_id, buyer_name, subtotal, vat_amount, total, created_by)
         VALUES ($1, $2, $3, '2026-01-20'::date, 'VND', 'business', $4, 'Khach hang Dinh ky', 1000000, 0, 1000000, $5)`,
        [org.orgId, draftId, org.entity, org.customerId, org.owner],
      );
      for (let i = 0; i < scheduleCount; i += 1) {
        const scheduleId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.recurring_sales_invoice
            (org_id, id, legal_entity_id, name, status, cadence, day_of_month, start_date, next_run_on, last_run_on, currency, buyer_kind, buyer_party_id, buyer_name, lines, created_by)
           VALUES ($1, $2, $3, $4, 'active', 'monthly', 20, '2025-01-01'::date, '2026-02-20'::date, '2026-01-20'::date, 'VND', 'business', $5, 'Khach hang Dinh ky', $6::jsonb, $7)`,
          [org.orgId, scheduleId, org.entity, `Monthly Schedule ${i + 1}`, org.customerId, linesJson, org.owner],
        );
        // 12 prior-year runs (2025-01..2025-12) + 1 current-window run (2026-01)
        for (let m = 1; m <= 12; m += 1) {
          const mm = String(m).padStart(2, '0');
          await c.query(
            `INSERT INTO ludy_finance.recurring_sales_invoice_run
              (org_id, legal_entity_id, schedule_id, billing_period, run_date, trigger_kind, status, einvoice_draft_id, created_by)
             VALUES ($1, $2, $3, $4, $5::date, 'scheduled', 'generated', $6, $7)`,
            [org.orgId, org.entity, scheduleId, `2025-${mm}`, `2025-${mm}-20`, draftId, org.owner],
          );
        }
        await c.query(
          `INSERT INTO ludy_finance.recurring_sales_invoice_run
            (org_id, legal_entity_id, schedule_id, billing_period, run_date, trigger_kind, status, einvoice_draft_id, created_by)
           VALUES ($1, $2, $3, '2026-01', '2026-01-20'::date, 'scheduled', 'generated', $4, $5)`,
          [org.orgId, org.entity, scheduleId, draftId, org.owner],
        );
      }
      await c.query('COMMIT');
    });

    const forecast = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { legalEntityId: org.entity, asOf: AS_OF },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // All 60 generated 2026-01 runs MUST be excluded (no prior-year eviction / no double-counting).
    expect(forecast.truncated).toBe(false);
    expect(forecast.recurringAr?.truncated).toBe(false);
    expect(forecast.recurringAr?.excludedGeneratedCount).toBe(scheduleCount);
    expect(forecast.recurringAr?.items.some((item) => item.period === '2026-01')).toBe(false);
    // Only 2026-02 and 2026-03 remain in the 90-day window (2026-01-15 .. 2026-04-15): 60 * 2 = 120 items.
    expect(forecast.recurringAr?.itemCount).toBe(scheduleCount * 2);
    expect(forecast.recurringAr?.total30).toBe('0');
    expect(forecast.recurringAr?.total90).toBe(String(scheduleCount * 2 * 1_000_000));
  });
});
