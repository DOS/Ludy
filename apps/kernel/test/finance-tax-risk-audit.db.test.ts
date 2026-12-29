// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Pair 6 of finance.tax_risk_audit.period (#8355):
// - 5M/20M cash-payment voucher check matches voucher_type = 'cash_payment' (not 'payment') and folds
//   COALESCE(party.duplicate_of, voucher.party_id) when summing same-day splits per supplier;
// - exact per-rule unreviewed unusual-entry counts are reported even when > UNUSUAL_MAX_PER_RULE (6).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  UNUSUAL_MAX_PER_RULE,
  type FinanceUnusualEntries,
  type VoucherType,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type TaxRiskAuditReport } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('tax risk audit Pair 6 cash threshold and exact unusual-entry counts (#8355)', () => {
  const dbName = `ludy_test_tax_risk_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  let member = '';
  let entityCash = '';
  let entityUnusual = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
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

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@tax-risk-audit.test`,
      name: null,
    });

  async function approveProposal(proposalId: string): Promise<void> {
    const detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
  }

  async function postVoucher(input: {
    type: VoucherType;
    date: string;
    cashAccount: string;
    counterAccount: string;
    amount: string;
    description: string;
    partyId?: string | null;
    legalEntityId: string;
  }): Promise<{ voucherId: string; entryId: string }> {
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: input.type,
          date: input.date,
          cashAccount: input.cashAccount,
          partyId: input.partyId ?? null,
          description: input.description,
          lines: [{ account: input.counterAccount, amount: input.amount }],
          legalEntityId: input.legalEntityId,
        },
      },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(req.proposalId);
    const row = await admin((c) =>
      c.query<{ voucher_id: string; entry_id: string }>(
        `SELECT v.id AS voucher_id, e.id AS entry_id
         FROM ludy_finance.cash_voucher v
         JOIN ludy_finance.journal_entry e
           ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
         WHERE v.org_id = $1 AND v.legal_entity_id = $2 AND v.description = $3
         ORDER BY v.created_at DESC LIMIT 1`,
        [orgId, input.legalEntityId, input.description],
      ),
    );
    return {
      voucherId: row.rows[0]?.voucher_id as string,
      entryId: row.rows[0]?.entry_id as string,
    };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    owner = await person('owner');
    member = await person('member');
    const created = await createOrg(rt, asUser(owner), 'Tax Risk Audit Test Co', randomUUID());
    orgId = created.orgId;

    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        member,
      ]);
      entityCash = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      entityUnusual = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhanh Unusual', 'company', $3)`,
        [orgId, entityUnusual, owner],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('detects single and duplicate-folded same-day split cash_payment vouchers above 5M/20M in Pair 6', async () => {
    const supplierKept = randomUUID();
    const supplierDup = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Chinh'), ($1, $3, 'organization', 'NCC Trung')`,
        [orgId, supplierKept, supplierDup],
      );
      await c.query(`UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2`, [
        orgId,
        supplierDup,
        supplierKept,
      ]);
    });

    // 1. Single cash_payment >= 5M (no party): flagged (6,000,000).
    await postVoucher({
      type: 'cash_payment',
      date: '2026-07-06',
      cashAccount: '111',
      counterAccount: '642',
      amount: '6000000',
      description: 'Chi tien mat le tren 5M',
      legalEntityId: entityCash,
    });

    // 2. Same-day split across duplicate-folded parties: 3,000,000 + 2,500,000 = 5,500,000 >= 5M -> both flagged.
    await postVoucher({
      type: 'cash_payment',
      date: '2026-07-07',
      cashAccount: '111',
      counterAccount: '331',
      amount: '3000000',
      description: 'Chi chia nho lan 1',
      partyId: supplierKept,
      legalEntityId: entityCash,
    });
    await postVoucher({
      type: 'cash_payment',
      date: '2026-07-07',
      cashAccount: '111',
      counterAccount: '331',
      amount: '2500000',
      description: 'Chi chia nho lan 2 (NCC trung)',
      partyId: supplierDup,
      legalEntityId: entityCash,
    });

    // 3. Controls that must NOT be flagged:
    // - cash_receipt >= 5M
    await postVoucher({
      type: 'cash_receipt',
      date: '2026-07-08',
      cashAccount: '111',
      counterAccount: '511',
      amount: '9000000',
      description: 'Thu tien mat 9M',
      legalEntityId: entityCash,
    });
    // - bank_debit >= 5M
    await postVoucher({
      type: 'bank_debit',
      date: '2026-07-08',
      cashAccount: '112',
      counterAccount: '642',
      amount: '8000000',
      description: 'Chi chuyen khoan 8M',
      legalEntityId: entityCash,
    });
    // - cash_payment < 5M on a different day
    await postVoucher({
      type: 'cash_payment',
      date: '2026-07-09',
      cashAccount: '111',
      counterAccount: '331',
      amount: '4999999',
      description: 'Chi duoi nguong 5M',
      partyId: supplierKept,
      legalEntityId: entityCash,
    });
    // - reversed cash_payment >= 5M
    const revVoucher = await postVoucher({
      type: 'cash_payment',
      date: '2026-07-10',
      cashAccount: '111',
      counterAccount: '642',
      amount: '7000000',
      description: 'Chi tien mat bi huy',
      legalEntityId: entityCash,
    });
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: revVoucher.entryId, entryDate: '2026-07-10', reason: 'Nhap nham' },
      },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approveProposal(revReq.proposalId);

    const report = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityCash },
      { actor: asUser(member), orgId },
    );
    const cashFinding = report.findings.find((f) => f.code === 'cash_voucher_above_threshold');
    expect(cashFinding).toMatchObject({
      pair: 'cash_threshold_unusual',
      code: 'cash_voucher_above_threshold',
      severity: 'high',
      count: 3,
      amount: '11500000',
    });

    // Pre-2025-07-01 period uses 20M threshold: 10M is under threshold, 20M is flagged.
    await postVoucher({
      type: 'cash_payment',
      date: '2025-05-10',
      cashAccount: '111',
      counterAccount: '642',
      amount: '10000000',
      description: 'Chi 10M truoc 2025-07',
      legalEntityId: entityCash,
    });
    await postVoucher({
      type: 'cash_payment',
      date: '2025-05-12',
      cashAccount: '111',
      counterAccount: '642',
      amount: '20000000',
      description: 'Chi 20M truoc 2025-07',
      legalEntityId: entityCash,
    });

    const preReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2025-05', legalEntityId: entityCash },
      { actor: asUser(member), orgId },
    );
    const preFinding = preReport.findings.find((f) => f.code === 'cash_voucher_above_threshold');
    expect(preFinding).toMatchObject({
      code: 'cash_voucher_above_threshold',
      count: 1,
      amount: '20000000',
    });
  });

  it('reports exact unreviewed unusual-entry counts in Pair 6 beyond UNUSUAL_MAX_PER_RULE (6)', async () => {
    // Seed 8 weekend cash_payment entries >= 5M in July 2026 (2026-07-04 Sat, 2026-07-05 Sun) on entityUnusual.
    // Each triggers off_day, exceeding UNUSUAL_MAX_PER_RULE (6).
    for (let i = 0; i < 8; i += 1) {
      await postVoucher({
        type: 'cash_payment',
        date: i % 2 === 0 ? '2026-07-04' : '2026-07-05',
        cashAccount: '111',
        counterAccount: '642',
        amount: String(5_000_000 + i * 100_000),
        description: `Chi cuoi tuan #${i + 1}`,
        legalEntityId: entityUnusual,
      });
    }

    const list = await rt.query<FinanceUnusualEntries>(
      'finance.unusual_entries.list',
      { month: '2026-07', legalEntityId: entityUnusual },
      { actor: asUser(member), orgId },
    );
    expect(list.hits).toHaveLength(UNUSUAL_MAX_PER_RULE);
    expect(list.moreHits).toBe(2);

    const auditBefore = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityUnusual },
      { actor: asUser(member), orgId },
    );
    expect(auditBefore.findings.find((f) => f.code === 'unusual_off_day')).toMatchObject({
      pair: 'cash_threshold_unusual',
      code: 'unusual_off_day',
      count: 8,
    });

    // Review one hit: exact count must drop from 8 to 7.
    const firstHit = list.hits[0]!;
    await rt.execute(
      'finance.unusual_entries.review',
      { entryId: firstHit.entryId, rule: firstHit.rule, legalEntityId: entityUnusual },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );

    const auditAfter = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityUnusual },
      { actor: asUser(member), orgId },
    );
    expect(auditAfter.findings.find((f) => f.code === 'unusual_off_day')).toMatchObject({
      pair: 'cash_threshold_unusual',
      code: 'unusual_off_day',
      count: 7,
    });
  });

  it('returns no_data with zero findings and all 7 pairs not_applicable on an empty legal entity', async () => {
    const emptyEntityId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhanh Rong', 'company', $3)`,
        [orgId, emptyEntityId, owner],
      );
    });

    const emptyReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: emptyEntityId },
      { actor: asUser(member), orgId },
    );

    expect(emptyReport.hasData).toBe(false);
    expect(emptyReport.score).toBe(0);
    expect(emptyReport.riskBand).toBe('no_data');
    expect(emptyReport.findings).toEqual([]);
    expect(emptyReport.counts).toEqual({ high: 0, medium: 0, low: 0, hardBlockers: 0 });
    expect(emptyReport.pairs).toHaveLength(7);
    expect(emptyReport.pairs.every((p) => p.status === 'not_applicable')).toBe(true);
  });

  it('never masks prior-month bank mismatch or open stock move hard blockers as no_data', async () => {
    const entityBank = randomUUID();
    const entityStock = randomUUID();
    const importId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh Bank Carry', 'company', $4),
                ($1, $3, 'Chi nhanh Stock Carry', 'company', $4)`,
        [orgId, entityBank, entityStock, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.bank_line
           (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, running_balance, description)
         VALUES ($1, $2, '1121', $3, 1, '2026-06-20', '1500000', '1500000', 'Sao ke thang truoc')`,
        [orgId, entityBank, importId],
      );
      const itemRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account)
         VALUES ($1, $2, 'SKU-PRIOR', 'Prior Move Item', 'pcs', '156') RETURNING id`,
        [orgId, entityStock],
      );
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
         VALUES ($1, $2, $3, '2026-06-15', 5, 'manual')`,
        [orgId, entityStock, itemRes.rows[0]!.id],
      );
    });

    const bankReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityBank },
      { actor: asUser(member), orgId },
    );
    expect(bankReport.hasData).toBe(true);
    expect(bankReport.riskBand).not.toBe('no_data');
    expect(bankReport.counts.hardBlockers).toBeGreaterThanOrEqual(1);
    expect(bankReport.findings.some((f) => f.code === 'bank_112_balance_mismatch')).toBe(true);

    const brief = await rt.query<{ risk: { requiredRiskLevel: string; hardBlockers: number } }>(
      'finance.tax_brief.period',
      { period: '2026-07', legalEntityId: entityBank },
      { actor: asUser(owner), orgId },
    );
    expect(brief.risk.hardBlockers).toBeGreaterThanOrEqual(1);
    expect(brief.risk.requiredRiskLevel).toBe('R3');

    const stockReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityStock },
      { actor: asUser(member), orgId },
    );
    expect(stockReport.hasData).toBe(true);
    expect(stockReport.riskBand).not.toBe('no_data');
    expect(stockReport.counts.hardBlockers).toBeGreaterThanOrEqual(1);
    expect(stockReport.findings.some((f) => f.code === 'stock_close_open')).toBe(true);
  });

  it('keeps no_data when an entity has only a failed portal upload or a bare document request', async () => {
    const entityFailedPortal = randomUUID();
    const entityDocReq = randomUUID();
    const fileId = randomUUID();
    const sha = randomUUID().replaceAll('-', '').repeat(2);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh Failed Portal', 'company', $4),
                ($1, $3, 'Chi nhanh DocReq Only', 'company', $4)`,
        [orgId, entityFailedPortal, entityDocReq, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'failed.xlsx', 'application/octet-stream', 10, 'upload')`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`],
      );
      const failedListRow = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.portal_invoice_list (org_id, legal_entity_id, period, file_id, filename, direction)
           VALUES ($1, $2, '2026-07', $3, 'failed.xlsx', 'purchase') RETURNING id`,
          [orgId, entityFailedPortal, fileId],
        )
      ).rows[0]!;
      await c.query(
        `UPDATE ludy_finance.portal_invoice_list SET status = 'failed', recorded_at = pg_catalog.now(), error = 'parse error' WHERE id = $1`,
        [failedListRow.id],
      );
      await c.query(
        `INSERT INTO ludy_finance.document_request (org_id, legal_entity_id, recipient_name, channel, status, due_date, created_by)
         VALUES ($1, $2, 'NCC Rong', 'link', 'draft', '2026-08-15', $3)`,
        [orgId, entityDocReq, owner],
      );
    });

    const failedPortalReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityFailedPortal },
      { actor: asUser(member), orgId },
    );
    expect(failedPortalReport.hasData).toBe(false);
    expect(failedPortalReport.riskBand).toBe('no_data');
    expect(failedPortalReport.findings).toEqual([]);

    const docReqOnlyReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: '2026-07', legalEntityId: entityDocReq },
      { actor: asUser(member), orgId },
    );
    expect(docReqOnlyReport.hasData).toBe(false);
    expect(docReqOnlyReport.riskBand).toBe('no_data');
    expect(docReqOnlyReport.findings).toEqual([]);
  });
});
