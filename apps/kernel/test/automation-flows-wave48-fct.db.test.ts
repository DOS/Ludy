// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 48-1 (#14297):
//   - Scheduled trigger finance.fct.unassessed_due and starter template fct_unassessed_due_review
//   - Reuses loadFctPeriodReport (modules/finance/src/fct.ts) via read-only *_eval query
//   - Strictly returns non-PII aggregate counts and canonical decimal.js VND totals (zero supplier
//     names, tax codes, invoice numbers, invoice IDs, or free text)
//   - Evaluates previous closed month (due on 20th, including missing_receipt), current open month
//     (unassessed + draft_assessments only), and quarterly YYYY-Qn assessments
//   - Ignores VND-only invoices, voided foreign-currency purchase docs, voided assessments, open
//     current-month posted-without-receipt assessments, and closed periods with fct_01_ntnn receipt
//   - Zero nested R0 audit_event writes from finance.flow.fct_unassessed_candidates_eval (#14104)
//   - Evaluates flow.conditions per (period, bucket) before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates across buckets/periods
//   - Strict preferredBucket + explicit period pinning on dispatch hydration (midnight rollover safe)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-posting,
//     zero auto-filing, and zero monetary totals in either preflight request or fallbackText
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and legal-entity (blocked) isolation
import { createHash, randomUUID } from 'node:crypto';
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
  compactFctUnassessedRunKey,
  financeCommands,
  financeQueries,
  type FlowFctUnassessedDueCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function previousMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function previousQuarterKey(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  const q = Math.ceil(m / 3);
  return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
}

function quarterOfMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  return `${y}-Q${Math.ceil(m / 3)}`;
}

suite('Ludy Flows Wave 48-1 finance.fct.unassessed_due (#14297)', () => {
  const dbName = `ludy_test_flows_w48_fct_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';
  let periodYm = '';
  let prevPeriodYm = '';
  let prevPeriodDate = '';
  let prevQuarter = '';
  let currentQuarter = '';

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

  async function seedParty(opts: {
    orgId: string;
    name: string;
    taxCode: string;
  }): Promise<string> {
    return admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code)
         VALUES ($1, 'organization', $2, $3) RETURNING id`,
        [opts.orgId, opts.name, opts.taxCode],
      );
      return res.rows[0]!.id;
    });
  }

  async function seedPurchaseDoc(opts: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    invoiceSeries?: string;
    invoiceNumber: string;
    invoiceDate: string;
    currency: string;
    baseCurrency?: string;
    debitAccount?: string;
    creditAccount?: string;
    totalVnd: string;
    foreignTotal?: string;
    exchangeRate?: string;
    voided?: boolean;
    createdBy: string;
  }): Promise<{ docId: string; entryId: string }> {
    const docId = randomUUID();
    const isForeign = opts.currency.toUpperCase() !== (opts.baseCurrency ?? 'VND').toUpperCase();
    const debitAccount = opts.debitAccount ?? '6422';
    const creditAccount = opts.creditAccount ?? '331';
    let entryId = '';
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, currency, subtotal, vat_amount, total,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             direction, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::date, $8, $9::numeric, 0, $9::numeric,
             $10::numeric, $11, $12::numeric, $13::numeric, $14::numeric,
             'purchase', $15
           )`,
          [
            opts.orgId,
            docId,
            opts.legalEntityId,
            opts.partyId,
            opts.invoiceSeries ?? 'INV',
            opts.invoiceNumber,
            opts.invoiceDate,
            opts.currency,
            opts.totalVnd,
            isForeign ? (opts.exchangeRate ?? '25000') : null,
            isForeign ? 'entered' : null,
            isForeign ? (opts.foreignTotal ?? '1000') : null,
            isForeign ? '0' : null,
            isForeign ? (opts.foreignTotal ?? '1000') : null,
            opts.createdBy,
          ],
        );
        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES (
             $1, $2::date, 'Confidential foreign cloud invoice', 'finance.purchase_document', $3, $4
           ) RETURNING id`,
          [opts.orgId, opts.invoiceDate, docId, opts.legalEntityId],
        );
        entryId = je.rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, $6, $3::numeric, 0, NULL, $4),
             ($1, $2, 2, $7, 0, $3::numeric, $5, $4)`,
          [opts.orgId, entryId, opts.totalVnd, opts.legalEntityId, opts.partyId, debitAccount, creditAccount],
        );
        if (opts.voided) {
          const rev = await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (
               org_id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id
             ) VALUES (
               $1, $2::date, 'Void foreign invoice', 'finance.reversal', $3, $4, $5
             ) RETURNING id`,
            [opts.orgId, opts.invoiceDate, randomUUID(), entryId, opts.legalEntityId],
          );
          const revId = rev.rows[0]!.id;
          await c.query(
            `INSERT INTO ludy_finance.journal_line (
               org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
             ) VALUES
               ($1, $2, 1, $6, 0, $3::numeric, NULL, $4),
               ($1, $2, 2, $7, $3::numeric, 0, $5, $4)`,
            [opts.orgId, revId, opts.totalVnd, opts.legalEntityId, opts.partyId, debitAccount, creditAccount],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document_void (
               org_id, document_id, reversal_entry_id, reason, voided_by
             ) VALUES ($1, $2, $3, 'Voided for duplicate upload', $4)`,
            [opts.orgId, docId, revId, opts.createdBy],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return { docId, entryId };
  }

  async function seedFctAssessment(opts: {
    orgId: string;
    legalEntityId: string;
    period: string;
    purchaseDocumentId: string | null;
    partyId: string;
    status: 'draft' | 'posted' | 'voided';
    baseVnd?: string;
    citAmountVnd?: string;
    vatAmountVnd?: string;
    createdBy: string;
  }): Promise<string> {
    const id = randomUUID();
    const baseVnd = opts.baseVnd ?? '25000000';
    const citAmountVnd = opts.citAmountVnd ?? '1315789';
    const vatAmountVnd = opts.vatAmountVnd ?? '1385042';
    const totalTaxVnd = String(BigInt(citAmountVnd) + BigInt(vatAmountVnd));
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        let jeId: string | null = null;
        if (opts.status === 'posted') {
          const je = await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (
               org_id, entry_date, description, source_type, source_id, legal_entity_id
             ) VALUES (
               $1, $2::date, $3, 'finance.journal_voucher', $4, $5
             ) RETURNING id`,
            [opts.orgId, todayIso, `Hach toan thue nha thau [fct:${id}]`, randomUUID(), opts.legalEntityId],
          );
          jeId = je.rows[0]!.id;
          await c.query(
            `INSERT INTO ludy_finance.journal_line (
               org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
             ) VALUES
               ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
               ($1, $2, 2, '33382', 0, $3::numeric, NULL, $4)`,
            [opts.orgId, jeId, totalTaxVnd, opts.legalEntityId],
          );
        }
        await c.query(
          `INSERT INTO ludy_finance.fct_assessment (
             org_id, id, legal_entity_id, period, purchase_document_id, party_id,
             contract_mode, service_category, currency, foreign_amount, exchange_rate,
             base_vnd, cit_rate, vat_rate, cit_taxable_vnd, cit_amount_vnd,
             vat_taxable_vnd, vat_amount_vnd, status, journal_entry_id, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             'net', 'services_saas', 'USD', 1000, 25000,
             $7::numeric, 0.05, 0.05, 26315789, $8::numeric,
             27700831, $9::numeric, $10, $11, $12
           )`,
          [
            opts.orgId,
            id,
            opts.legalEntityId,
            opts.period,
            opts.purchaseDocumentId,
            opts.partyId,
            baseVnd,
            citAmountVnd,
            vatAmountVnd,
            opts.status,
            jeId,
            opts.createdBy,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return id;
  }

  async function seedFctReceipt(opts: {
    orgId: string;
    legalEntityId: string;
    period: string;
    createdBy: string;
  }): Promise<void> {
    const fileId = randomUUID();
    const receiptId = randomUUID();
    const sha256 = createHash('sha256').update(`${receiptId}:fct-01ntnn.pdf`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.file (
             org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
           ) VALUES ($1, $2, $3, $4, 'fct-01ntnn.pdf', 'application/pdf', 512, 'upload', $5)`,
          [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.createdBy],
        );
        await c.query(
          `INSERT INTO ludy_finance.tax_filing_receipt (
             org_id, id, legal_entity_id, return_kind, period, file_id, file_sha256,
             file_name, content_type, receipt_number, submitted_on, recorded_by
           ) VALUES (
             $1, $2, $3, 'fct_01_ntnn', $4, $5, $6,
             'fct-01ntnn.pdf', 'application/pdf', 'SECRET-FCT-RCPT-901', $7::date, $8
           )`,
          [opts.orgId, receiptId, opts.legalEntityId, opts.period, fileId, sha256, todayIso, opts.createdBy],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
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

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w48-fct-test',
      subject: randomUUID(),
      email: 'fct-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w48-fct-test',
      subject: randomUUID(),
      email: 'fct-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w48-fct-test',
      subject: randomUUID(),
      email: 'fct-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'FCT Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'FCT Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'FCT Flow Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);
      prevPeriodYm = previousMonthYm(periodYm);
      prevPeriodDate = `${prevPeriodYm}-15`;
      prevQuarter = previousQuarterKey(periodYm);
      currentQuarter = quarterOfMonthYm(periodYm);

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'FCT Org A Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.fct.unassessed_due, enforces system access, rejects cross-org entities, checks closed vs open periods, and emits zero nested R0 audit writes', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.fct.unassessed_due');

    await expect(
      worker.query(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      worker.query(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const partyA = await seedParty({
      orgId: orgA,
      name: 'Secret Cloud Provider Pte. Ltd.',
      taxCode: '9988776655',
    });

    // VND-only invoice, voided USD invoice, and voided assessment must NOT trigger.
    await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA,
      invoiceNumber: 'VND-001',
      invoiceDate: todayIso,
      currency: 'VND',
      totalVnd: '10000000',
      createdBy: ownerA,
    });
    const voidedUsd = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA,
      invoiceNumber: 'USD-VOID-001',
      invoiceDate: todayIso,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      voided: true,
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA2,
      period: periodYm,
      purchaseDocumentId: voidedUsd.docId,
      partyId: partyA,
      status: 'voided',
      createdBy: ownerA,
    });

    // Posted assessment in OPEN current month without a receipt must NOT trigger missing_receipt yet.
    const openPostedUsd = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA,
      invoiceNumber: 'USD-OPEN-POSTED-001',
      invoiceDate: todayIso,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA2,
      period: periodYm,
      purchaseDocumentId: openPostedUsd.docId,
      partyId: partyA,
      status: 'posted',
      createdBy: ownerA,
    });

    // Closed previous month fully assessed + posted + fct_01_ntnn receipt stored must NOT trigger.
    const settledPrevUsd = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA,
      invoiceNumber: 'USD-PREV-FILED-001',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA2,
      period: prevPeriodYm,
      purchaseDocumentId: settledPrevUsd.docId,
      partyId: partyA,
      status: 'posted',
      createdBy: ownerA,
    });
    await seedFctReceipt({
      orgId: orgA,
      legalEntityId: entityA2,
      period: prevPeriodYm,
      createdBy: ownerA,
    });

    const emptyCheck = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: entityA2 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyCheck).toEqual([]);

    // Seed entityA1 with:
    // - previous closed month: 1 unassessed USD invoice + 1 draft assessment + 1 posted assessment (no receipt)
    // - previous closed quarter: 1 posted assessment (no receipt)
    // - current open quarter: 1 draft assessment
    const unassessedPrevDoc = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: partyA,
      invoiceNumber: 'SECRET-INV-9001',
      invoiceSeries: 'SG-99',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '50000000',
      foreignTotal: '2000',
      createdBy: ownerA,
    });
    const assessedDraftPrevDoc = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: partyA,
      invoiceNumber: 'SECRET-INV-9002',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA1,
      period: prevPeriodYm,
      purchaseDocumentId: assessedDraftPrevDoc.docId,
      partyId: partyA,
      status: 'draft',
      baseVnd: '25000000',
      citAmountVnd: '1315789',
      vatAmountVnd: '1385042',
      createdBy: ownerA,
    });
    const assessedPostedPrevDoc = await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: partyA,
      invoiceNumber: 'SECRET-INV-9003',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA1,
      period: prevPeriodYm,
      purchaseDocumentId: assessedPostedPrevDoc.docId,
      partyId: partyA,
      status: 'posted',
      baseVnd: '25000000',
      citAmountVnd: '1315789',
      vatAmountVnd: '1385042',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA1,
      period: prevQuarter,
      purchaseDocumentId: null,
      partyId: partyA,
      status: 'posted',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA1,
      period: currentQuarter,
      purchaseDocumentId: null,
      partyId: partyA,
      status: 'draft',
      createdBy: ownerA,
    });

    const auditCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.fct_unassessed_candidates%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    const rows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );

    const auditCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.fct_unassessed_candidates%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditCountAfter).toBe(auditCountBefore);

    expect(rows).toHaveLength(1);
    const candidate = rows[0]!;
    expect(candidate.hasData).toBe(true);
    expect(candidate.period).toBe(prevPeriodYm);
    expect(candidate.currency).toBe('VND');
    expect(candidate.liabilityAccount).toBe('33382');
    expect(candidate.bucket).toBe('unassessed');
    expect(candidate.matchingBuckets).toEqual(['unassessed', 'draft_assessments', 'missing_receipt']);
    expect(candidate.matchingEntries.map((e) => `${e.period}:${e.bucket}`)).toEqual([
      `${prevPeriodYm}:unassessed`,
      `${prevPeriodYm}:draft_assessments`,
      `${prevPeriodYm}:missing_receipt`,
      `${prevQuarter}:missing_receipt`,
      `${currentQuarter}:draft_assessments`,
    ]);
    expect(candidate.unassessedCount).toBe(1);
    expect(candidate.unassessedTotalVnd).toBe('50000000');
    expect(candidate.draftCount).toBe(1);
    expect(candidate.postedCount).toBe(1);
    expect(candidate.voidedCount).toBe(0);
    expect(candidate.assessmentCount).toBe(2);
    expect(candidate.assessedBaseVnd).toBe('50000000');
    expect(candidate.citAmountVnd).toBe('2631578');
    expect(candidate.vatAmountVnd).toBe('2770084');
    expect(candidate.totalTaxVnd).toBe('5401662');
    expect(candidate.filingLifecycle).toBe('not_filed');
    expect(candidate.hasReceipt).toBe(false);
    expect(candidate.truncated).toBe(false);
    expect(candidate.runKey).toBe(
      compactFctUnassessedRunKey(entityA1, 'unassessed', prevPeriodYm, 'closed'),
    );

    const serialized = JSON.stringify(candidate);
    for (const secret of [
      'Secret Cloud Provider Pte. Ltd.',
      '9988776655',
      'SECRET-INV-9001',
      'SECRET-INV-9002',
      'SECRET-INV-9003',
      'SG-99',
      unassessedPrevDoc.docId,
      assessedDraftPrevDoc.docId,
      assessedPostedPrevDoc.docId,
      partyA,
      'Confidential foreign cloud invoice',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Strict preferredBucket + period pinning returns null when that bucket is not active in that period.
    const stalePinned = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: entityA2, period: periodYm, preferredBucket: 'missing_receipt' },
      { orgId: orgA, actor: asSystem },
    );
    expect(stalePinned).toEqual([]);

    // Explicit period lookup survives midnight/month rollover cleanly.
    const explicitPrev = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: entityA1, period: prevPeriodYm, asOfDate: todayIso, preferredBucket: 'missing_receipt' },
      { orgId: orgA, actor: asSystem },
    );
    expect(explicitPrev).toHaveLength(1);
    expect(explicitPrev[0]!.period).toBe(prevPeriodYm);
    expect(explicitPrev[0]!.bucket).toBe('missing_receipt');

    // Explicit quarterly lookup returns quarterly draft without double-counting monthly unassessed invoices.
    const explicitQuarter = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: entityA1, period: currentQuarter, asOfDate: todayIso, preferredBucket: 'draft_assessments' },
      { orgId: orgA, actor: asSystem },
    );
    expect(explicitQuarter).toHaveLength(1);
    expect(explicitQuarter[0]!.period).toBe(currentQuarter);
    expect(explicitQuarter[0]!.unassessedCount).toBe(0);
    expect(explicitQuarter[0]!.draftCount).toBe(1);
  });

  it('installs template, verifies strict LLM allowlist + zero totals in fallback, creates R1 review task with zero auto-posting, evaluates per-bucket conditions, and paginates past 50 entities', async () => {
    // 1. Install zero-setup template and enable.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fct_unassessed_due_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const jeCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const receiptCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.tax_filing_receipt WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    // 2. Schedule sweep yields entityA1 previous closed month unassessed bucket first.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(`:unassessed:${prevPeriodYm}`);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'unassessed',
    });

    // 3. Dispatch with AI deferred -> verify strict LLM allowlist + zero totals in fallback + fallbackTainted parity.
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.fct.unassessed_due',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          partyName: 'SPOOFED_VENDOR',
          unassessedCount: 999,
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
          partyName: 'PREFLIGHT_SPOOF',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      expect(preflight.fallbackTainted).toBe(false);
      const facts = preflight.request.facts;
      expect(Object.keys(facts)).not.toContain('fct.legalEntityId');
      expect(Object.keys(facts)).not.toContain('fct.unassessedTotalVnd');
      expect(Object.keys(facts)).not.toContain('fct.assessedBaseVnd');
      expect(Object.keys(facts)).not.toContain('fct.citAmountVnd');
      expect(Object.keys(facts)).not.toContain('fct.vatAmountVnd');
      expect(Object.keys(facts)).not.toContain('fct.totalTaxVnd');
      expect(facts['fct.liabilityAccount']).toBe('33382');
      expect(facts['fct.unassessedCount']).toBe(1);
      expect(facts['fct.period']).toBe(prevPeriodYm);

      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
      });
      const fullSerialized = JSON.stringify(preflight.request);
      for (const secret of [
        entityA1,
        '50000000',
        '5401662',
        '2700831',
        'Secret Cloud Provider',
        'SECRET-INV-9001',
        'SPOOFED_VENDOR',
        'PREFLIGHT_SPOOF',
        '999',
      ]) {
        expect(reqSerialized).not.toContain(secret);
        expect(fullSerialized).not.toContain(secret);
      }
      expect(preflight.request.fallbackText).toContain('01/NTNN');
      expect(preflight.request.fallbackText).toContain('33382');
      expect(preflight.request.fallbackText).toContain(prevPeriodYm);
    }

    // 4. Separate non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 review task + zero mutations.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.fct.unassessed_due',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:fct:ai-off-fallback-${prevPeriodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');
    expect(completed.runId).toBeTruthy();

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain(prevPeriodYm);
    expect(tasks[0]!.description).toContain('33382');
    expect(tasks[0]!.description).toContain('không tự động hạch toán');
    expect(tasks[0]!.description).not.toContain('50000000');
    expect(tasks[0]!.description).not.toContain('5401662');

    const jeCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const receiptCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.tax_filing_receipt WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(jeCountAfter).toBe(jeCountBefore);
    expect(receiptCountAfter).toBe(receiptCountBefore);

    // 5. Dedup escalates to draft_assessments on the next sweep once unassessed is already run.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:draft_assessments:${prevPeriodYm}:closed`);

    // 5b. Open -> closed transition MUST fire again for month and quarter boundaries (different phase key).
    const openToClosedOrg = (await createOrg(app, asUser(ownerA), 'FCT Phase Transition Org')).orgId;
    const openToClosedEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [openToClosedOrg],
        )
      ).rows[0]!.id,
    );
    const otcParty = await seedParty({ orgId: openToClosedOrg, name: 'Phase Vendor Pte Ltd', taxCode: '9333444555' });
    const otcDoc = await seedPurchaseDoc({
      orgId: openToClosedOrg,
      legalEntityId: openToClosedEntity,
      partyId: otcParty,
      invoiceNumber: 'OTC-M-001',
      invoiceDate: '2027-01-05',
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    const otcDraftDoc = await seedPurchaseDoc({
      orgId: openToClosedOrg,
      legalEntityId: openToClosedEntity,
      partyId: otcParty,
      invoiceNumber: 'OTC-M-002',
      invoiceDate: '2027-01-06',
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: openToClosedOrg,
      legalEntityId: openToClosedEntity,
      period: '2027-01',
      purchaseDocumentId: otcDraftDoc.docId,
      partyId: otcParty,
      status: 'draft',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: openToClosedOrg,
      legalEntityId: openToClosedEntity,
      period: '2027-Q1',
      purchaseDocumentId: null,
      partyId: otcParty,
      status: 'draft',
      createdBy: ownerA,
    });
    expect(otcDoc.docId).toBeTruthy();

    // While 2027-01 and 2027-Q1 are open:
    const openRows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: openToClosedEntity, asOfDate: '2027-01-10' },
      { orgId: openToClosedOrg, actor: asSystem },
    );
    expect(openRows).toHaveLength(1);
    const openKeys = openRows[0]!.matchingEntries.map((e) => e.runKey);
    expect(openKeys).toEqual([
      compactFctUnassessedRunKey(openToClosedEntity, 'unassessed', '2027-01', 'open'),
      compactFctUnassessedRunKey(openToClosedEntity, 'draft_assessments', '2027-01', 'open'),
      compactFctUnassessedRunKey(openToClosedEntity, 'draft_assessments', '2027-Q1', 'open'),
    ]);

    // When 2027-01 closes (asOfDate in 2027-02), open keys MUST NOT suppress closed deadline alerts:
    const monthClosedRows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: openToClosedEntity, asOfDate: '2027-02-05', excludeRunKeys: openKeys },
      { orgId: openToClosedOrg, actor: asSystem },
    );
    expect(monthClosedRows).toHaveLength(1);
    expect(monthClosedRows[0]!.matchingEntries.map((e) => e.runKey)).toEqual([
      compactFctUnassessedRunKey(openToClosedEntity, 'unassessed', '2027-01', 'closed'),
      compactFctUnassessedRunKey(openToClosedEntity, 'draft_assessments', '2027-01', 'closed'),
    ]);

    // When 2027-Q1 closes (asOfDate in 2027-04), the open Q1 draft key MUST NOT suppress the closed Q1 alert:
    const quarterClosedRows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: openToClosedEntity, asOfDate: '2027-04-05', excludeRunKeys: openKeys },
      { orgId: openToClosedOrg, actor: asSystem },
    );
    expect(quarterClosedRows).toHaveLength(1);
    expect(quarterClosedRows[0]!.matchingEntries.map((e) => e.runKey)).toEqual([
      compactFctUnassessedRunKey(openToClosedEntity, 'draft_assessments', '2027-Q1', 'closed'),
    ]);

    // 6. Per-bucket condition evaluation matches draft_assessments even behind unassessed (fresh org).
    const bcOrg = (await createOrg(app, asUser(ownerA), 'FCT Bucket Condition Org')).orgId;
    const bcEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [bcOrg],
        )
      ).rows[0]!.id,
    );
    const bcParty = await seedParty({ orgId: bcOrg, name: 'Ads Pte Ltd', taxCode: '9111222333' });
    await seedPurchaseDoc({
      orgId: bcOrg,
      legalEntityId: bcEntity,
      partyId: bcParty,
      invoiceNumber: 'BC-UNASSESSED',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    const bcDraftDoc = await seedPurchaseDoc({
      orgId: bcOrg,
      legalEntityId: bcEntity,
      partyId: bcParty,
      invoiceNumber: 'BC-DRAFT',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerA,
    });
    await seedFctAssessment({
      orgId: bcOrg,
      legalEntityId: bcEntity,
      period: prevPeriodYm,
      purchaseDocumentId: bcDraftDoc.docId,
      partyId: bcParty,
      status: 'draft',
      createdBy: ownerA,
    });
    const bcInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fct_unassessed_due_review', enable: false, legalEntityId: bcEntity },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: bcInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'fct.bucket', op: 'eq', value: 'draft_assessments' }],
        },
      },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    const bcFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: bcInstalled.id },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    const bcSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: bcFlow.id, limit: 10 },
      { orgId: bcOrg, actor: asSystem },
    );
    expect(bcSweep.candidates).toHaveLength(1);
    expect(bcSweep.candidates[0]!.idempotencyKey).toContain(`:draft_assessments:${prevPeriodYm}`);
    expect(bcSweep.candidates[0]!.rawPayload).toEqual({
      legalEntityId: bcEntity,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'draft_assessments',
    });

    // 7. Cross-org isolation on dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.fct.unassessed_due',
        idempotencyKey: `sched:${flow.id}:fct:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: prevPeriodYm,
          bucket: 'unassessed',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 8. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty FCT Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active FCT Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const partyMany = await seedParty({
      orgId: orgMany,
      name: 'Many Entities SaaS Vendor',
      taxCode: '9222333444',
    });
    await seedPurchaseDoc({
      orgId: orgMany,
      legalEntityId: activeEntity,
      partyId: partyMany,
      invoiceNumber: 'MANY-56-USD',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerMany,
    });
    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fct_unassessed_due_review', enable: false },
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
      period: prevPeriodYm,
      bucket: 'unassessed',
    });
  });

  it('returns empty for global/USD orgs with domestic USD invoices and skips non-TT133/TT99 entities on VN/VND orgs', async () => {
    // 1. Global / USD org configured on us_gaap with a domestic USD purchase invoice must NOT trigger FCT 01/NTNN.
    // Use ownerB (1 prior org) to stay within the org_create_per_day (5/24h) limit.
    const globalOrg = (await createOrg(app, asUser(ownerB), 'FCT Global USD Org')).orgId;
    const globalEntity = await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrg],
      );
      return (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [globalOrg],
        )
      ).rows[0]!.id;
    });
    await app.execute(
      'finance.books.configure_global',
      { legalEntityId: globalEntity, regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { orgId: globalOrg, actor: asUser(ownerB) },
    );
    const globalParty = await seedParty({
      orgId: globalOrg,
      name: 'US Domestic SaaS Inc.',
      taxCode: 'US-1234567',
    });
    await seedPurchaseDoc({
      orgId: globalOrg,
      legalEntityId: globalEntity,
      partyId: globalParty,
      invoiceNumber: 'US-DOM-001',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      baseCurrency: 'USD',
      debitAccount: '6200',
      creditAccount: '2000',
      totalVnd: '1000',
      createdBy: ownerB,
    });

    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: globalEntity },
        { orgId: globalOrg, actor: asSystem },
      ),
    ).toEqual([]);
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: globalEntity, period: prevPeriodYm, asOfDate: todayIso },
        { orgId: globalOrg, actor: asSystem },
      ),
    ).toEqual([]);
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        {},
        { orgId: globalOrg, actor: asSystem },
      ),
    ).toEqual([]);

    const globalInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fct_unassessed_due_review', enable: false },
      { orgId: globalOrg, actor: asUser(ownerB) },
    );
    const globalFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: globalInstalled.id },
      { orgId: globalOrg, actor: asUser(ownerB) },
    );
    const globalSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: globalFlow.id, limit: 10 },
      { orgId: globalOrg, actor: asSystem },
    );
    expect(globalSweep.candidates).toEqual([]);

    // 1b. Global / USD org WITHOUT configure_global (effective_books() falls back to tt133)
    // isolates the orgLocale guard so removing it would fail this test.
    const globalFallbackOrg = (await createOrg(app, asUser(ownerB), 'FCT Global USD Fallback Org')).orgId;
    const globalFallbackEntity = await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalFallbackOrg],
      );
      return (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [globalFallbackOrg],
        )
      ).rows[0]!.id;
    });
    const globalFallbackParty = await seedParty({
      orgId: globalFallbackOrg,
      name: 'US Fallback SaaS Inc.',
      taxCode: 'US-7654321',
    });
    await seedPurchaseDoc({
      orgId: globalFallbackOrg,
      legalEntityId: globalFallbackEntity,
      partyId: globalFallbackParty,
      invoiceNumber: 'US-FB-001',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      baseCurrency: 'USD',
      totalVnd: '1000',
      createdBy: ownerB,
    });
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: globalFallbackEntity },
        { orgId: globalFallbackOrg, actor: asSystem },
      ),
    ).toEqual([]);
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: globalFallbackEntity, period: prevPeriodYm, asOfDate: todayIso },
        { orgId: globalFallbackOrg, actor: asSystem },
      ),
    ).toEqual([]);
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        {},
        { orgId: globalFallbackOrg, actor: asSystem },
      ),
    ).toEqual([]);

    // 2. VN / VND org: skip an entity on a non-TT133/TT99 regime while keeping sibling TT133 entity active.
    const mixedOrg = (await createOrg(app, asUser(ownerB), 'FCT Mixed Regime Org')).orgId;
    const usGaapEntity = randomUUID();
    const tt133Entity = await admin(async (c) => {
      const defId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [mixedOrg],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Non-VN Regime Branch', 'branch', $3)`,
        [mixedOrg, usGaapEntity, ownerB],
      );
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'us_gaap', '2026.1', '1900-01-01')`,
        [mixedOrg, usGaapEntity],
      );
      return defId;
    });
    const mixedParty = await seedParty({
      orgId: mixedOrg,
      name: 'Foreign Vendor Pte. Ltd.',
      taxCode: '9444555667',
    });
    await seedPurchaseDoc({
      orgId: mixedOrg,
      legalEntityId: usGaapEntity,
      partyId: mixedParty,
      invoiceNumber: 'MIXED-USGAAP-USD',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      debitAccount: '6200',
      creditAccount: '2000',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerB,
    });
    await seedPurchaseDoc({
      orgId: mixedOrg,
      legalEntityId: tt133Entity,
      partyId: mixedParty,
      invoiceNumber: 'MIXED-TT133-USD',
      invoiceDate: prevPeriodDate,
      currency: 'USD',
      totalVnd: '25000000',
      foreignTotal: '1000',
      createdBy: ownerB,
    });

    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: usGaapEntity },
        { orgId: mixedOrg, actor: asSystem },
      ),
    ).toEqual([]);
    expect(
      await worker.query<FlowFctUnassessedDueCandidate[]>(
        'finance.flow.fct_unassessed_candidates_eval',
        { legalEntityId: usGaapEntity, period: prevPeriodYm, asOfDate: todayIso },
        { orgId: mixedOrg, actor: asSystem },
      ),
    ).toEqual([]);

    const mixedSweep = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      {},
      { orgId: mixedOrg, actor: asSystem },
    );
    expect(mixedSweep).toHaveLength(1);
    expect(mixedSweep[0]!.legalEntityId).toBe(tt133Entity);
  });

  it('computes full-period SQL counts and decimal totals when unassessed docs exceed 200 or assessments exceed 500', async () => {
    // 1. 201 unassessed foreign-currency purchase docs (> FCT_CANDIDATE_LIMIT = 200).
    const candOrg = (await createOrg(app, asUser(ownerA), 'FCT Over 200 Candidates Org')).orgId;
    const candEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [candOrg],
        )
      ).rows[0]!.id,
    );
    const candParty = await seedParty({
      orgId: candOrg,
      name: 'Bulk Foreign SaaS Vendor',
      taxCode: 'US-2010001',
    });
    // 200 rows * 1,000,000 VND + 1 row * 2,500,000 VND = 202,500,000 VND exact.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `WITH docs AS (
             INSERT INTO ludy_finance.purchase_document (
               org_id, legal_entity_id, party_id, invoice_series, invoice_number,
               invoice_date, currency, subtotal, vat_amount, total,
               exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
               direction, created_by
             )
             SELECT
               $1::uuid, $2::uuid, $3::uuid, 'FCT201', 'BULK-' || g::text,
               $4::date, 'USD',
               CASE WHEN g = 201 THEN 2500000::numeric ELSE 1000000::numeric END,
               0,
               CASE WHEN g = 201 THEN 2500000::numeric ELSE 1000000::numeric END,
               25000::numeric, 'entered',
               CASE WHEN g = 201 THEN 100::numeric ELSE 40::numeric END,
               0,
               CASE WHEN g = 201 THEN 100::numeric ELSE 40::numeric END,
               'purchase', $5::uuid
             FROM pg_catalog.generate_series(1, 201) AS g
             RETURNING org_id, id, invoice_date, total, legal_entity_id, party_id
           ),
           jes AS (
             INSERT INTO ludy_finance.journal_entry (
               org_id, entry_date, description, source_type, source_id, legal_entity_id
             )
             SELECT
               d.org_id, d.invoice_date, 'Bulk foreign invoice for FCT >200 test',
               'finance.purchase_document', d.id, d.legal_entity_id
             FROM docs d
             RETURNING org_id, id, source_id, legal_entity_id
           )
           INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           )
           SELECT j.org_id, j.id, 1, '6422', d.total, 0, NULL, j.legal_entity_id
           FROM jes j
           JOIN docs d ON d.org_id = j.org_id AND d.id = j.source_id
           UNION ALL
           SELECT j.org_id, j.id, 2, '331', 0, d.total, d.party_id, j.legal_entity_id
           FROM jes j
           JOIN docs d ON d.org_id = j.org_id AND d.id = j.source_id`,
          [candOrg, candEntity, candParty, prevPeriodDate, ownerA],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const candRows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: candEntity, asOfDate: todayIso },
      { orgId: candOrg, actor: asSystem },
    );
    expect(candRows).toHaveLength(1);
    expect(candRows[0]!.period).toBe(prevPeriodYm);
    expect(candRows[0]!.bucket).toBe('unassessed');
    expect(candRows[0]!.unassessedCount).toBe(201);
    expect(candRows[0]!.unassessedTotalVnd).toBe('202500000');
    expect(candRows[0]!.truncated).toBe(true);

    // Condition fct.unassessedCount > 200 MUST match in schedule_candidates.
    const candInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fct_unassessed_due_review', enable: false, legalEntityId: candEntity },
      { orgId: candOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: candInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'fct.unassessedCount', op: 'gt', value: 200 }],
        },
      },
      { orgId: candOrg, actor: asUser(ownerA) },
    );
    const candFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: candInstalled.id },
      { orgId: candOrg, actor: asUser(ownerA) },
    );
    const candSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: candFlow.id, limit: 10 },
      { orgId: candOrg, actor: asSystem },
    );
    expect(candSweep.candidates).toHaveLength(1);
    expect(candSweep.candidates[0]!.rawPayload).toEqual({
      legalEntityId: candEntity,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'unassessed',
    });

    // 2. 502 assessments (> FCT_ASSESSMENT_LIMIT = 500):
    //    - 1 oldest posted row (falls past LIMIT 500 DESC) with base=10,000,000, cit=500,000, vat=600,000
    //    - 500 newer draft rows each with base=1,000,000, cit=50,000, vat=40,000
    //    - 1 newest voided row (excluded from active counts/totals) with base=99,000,000, cit=9,000,000, vat=9,000,000
    //    Expected active totals: draft=500, posted=1, voided=1, assessment=501,
    //    base=510,000,000, cit=25,500,000, vat=20,600,000, totalTax=46,100,000.
    const assOrg = (await createOrg(app, asUser(ownerA), 'FCT Over 500 Assessments Org')).orgId;
    const assEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [assOrg],
        )
      ).rows[0]!.id,
    );
    const assParty = await seedParty({
      orgId: assOrg,
      name: 'Bulk Assessed Foreign Vendor',
      taxCode: 'US-5010001',
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES (
             $1, $2::date, 'Oldest posted FCT beyond 500 limit', 'finance.journal_voucher', $3, $4
           ) RETURNING id`,
          [assOrg, prevPeriodDate, randomUUID(), assEntity],
        );
        const jeId = je.rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '6422', 1100000, 0, NULL, $3),
             ($1, $2, 2, '33382', 0, 1100000, NULL, $3)`,
          [assOrg, jeId, assEntity],
        );
        await c.query(
          `INSERT INTO ludy_finance.fct_assessment (
             org_id, legal_entity_id, period, party_id,
             contract_mode, service_category, currency, foreign_amount, exchange_rate,
             base_vnd, cit_rate, vat_rate, cit_taxable_vnd, cit_amount_vnd,
             vat_taxable_vnd, vat_amount_vnd, status, journal_entry_id, created_by, created_at
           )
           SELECT
             $1::uuid, $2::uuid, $3, $4::uuid,
             'net', 'services_saas', 'USD', 40, 25000,
             CASE WHEN g = 1 THEN 10000000::numeric WHEN g = 502 THEN 99000000::numeric ELSE 1000000::numeric END,
             0.05, 0.05, 1000000,
             CASE WHEN g = 1 THEN 500000::numeric WHEN g = 502 THEN 9000000::numeric ELSE 50000::numeric END,
             1000000,
             CASE WHEN g = 1 THEN 600000::numeric WHEN g = 502 THEN 9000000::numeric ELSE 40000::numeric END,
             CASE WHEN g = 1 THEN 'posted' WHEN g = 502 THEN 'voided' ELSE 'draft' END,
             CASE WHEN g = 1 THEN $5::uuid ELSE NULL END,
             $6::uuid,
             TIMESTAMPTZ '2026-01-01T00:00:00Z' + (g * interval '1 second')
           FROM pg_catalog.generate_series(1, 502) AS g`,
          [assOrg, assEntity, prevPeriodYm, assParty, jeId, ownerA],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const assRows = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      { legalEntityId: assEntity, asOfDate: todayIso },
      { orgId: assOrg, actor: asSystem },
    );
    expect(assRows).toHaveLength(1);
    expect(assRows[0]!.period).toBe(prevPeriodYm);
    expect(assRows[0]!.draftCount).toBe(500);
    expect(assRows[0]!.postedCount).toBe(1);
    expect(assRows[0]!.voidedCount).toBe(1);
    expect(assRows[0]!.assessmentCount).toBe(501);
    expect(assRows[0]!.assessedBaseVnd).toBe('510000000');
    expect(assRows[0]!.citAmountVnd).toBe('25500000');
    expect(assRows[0]!.vatAmountVnd).toBe('20600000');
    expect(assRows[0]!.totalTaxVnd).toBe('46100000');
    expect(assRows[0]!.truncated).toBe(true);
    expect(assRows[0]!.matchingBuckets).toEqual(['draft_assessments', 'missing_receipt']);

    // Pinned preferredBucket='missing_receipt' must also preserve full-period SQL totals.
    const pinnedReceipt = await worker.query<FlowFctUnassessedDueCandidate[]>(
      'finance.flow.fct_unassessed_candidates_eval',
      {
        legalEntityId: assEntity,
        asOfDate: todayIso,
        period: prevPeriodYm,
        preferredBucket: 'missing_receipt',
      },
      { orgId: assOrg, actor: asSystem },
    );
    expect(pinnedReceipt).toHaveLength(1);
    expect(pinnedReceipt[0]!.bucket).toBe('missing_receipt');
    expect(pinnedReceipt[0]!.postedCount).toBe(1);
    expect(pinnedReceipt[0]!.assessmentCount).toBe(501);
    expect(pinnedReceipt[0]!.assessedBaseVnd).toBe('510000000');
    expect(pinnedReceipt[0]!.totalTaxVnd).toBe('46100000');
  }, 60_000);
});
