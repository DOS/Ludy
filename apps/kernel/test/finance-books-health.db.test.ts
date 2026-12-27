// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import type { FinanceBooksHealthResult } from '@ludy/kernel-contract';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.books_health.summary', () => {
  const dbName = `ludy_test_health_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@health.test`,
      name: null,
    });

  const portalList = async (orgId: string, period: string, direction: 'purchase' | 'sale', numbers: string[]) => {
    const root = new pg.Client({ connectionString: adminUrl });
    await root.connect();
    try {
      const fileId = randomUUID();
      const sha = randomUUID().replaceAll('-', '').repeat(2);
      await root.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'ds.xlsx', 'application/octet-stream', 10, 'upload')`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`],
      );
      const entityRow = (
        await root.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
          [orgId],
        )
      ).rows[0];
      if (!entityRow) throw new Error('No legal entity found');
      const defaultEntity = entityRow.id;
      const listRow = (
        await root.query<{ id: string }>(
          `INSERT INTO ludy_finance.portal_invoice_list (org_id, period, file_id, filename, direction, legal_entity_id) VALUES ($1, $2, $3, 'ds.xlsx', $4, $5) RETURNING id`,
          [orgId, period, fileId, direction, defaultEntity],
        )
      ).rows[0];
      if (!listRow) throw new Error('Failed to insert list');
      const id = String(listRow.id);
      const quarter = /^(\d{4})-Q(\d)$/.exec(period);
      const issued = quarter
        ? `${quarter[1]}-${String((Number(quarter[2]) - 1) * 3 + 1).padStart(2, '0')}-10`
        : `${period}-10`;
      for (const [i, number] of numbers.entries()) {
        await root.query(
          `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, seller_name, buyer_tax_code, template, series, number, issue_date, subtotal, vat_amount, total, status) VALUES ($1, $2, $3, '0101234564', 'Vendor A', $4, '1', 'C26TAA', $5, $6, 1000000, 100000, 1100000, 'original')`,
          [orgId, id, i + 1, direction === 'sale' ? '0301234567' : null, number, issued],
        );
      }
      await root.query(`UPDATE ludy_finance.portal_invoice_list SET status = 'done', row_count = $2 WHERE id = $1`, [
        id,
        numbers.length,
      ]);
    } finally {
      await root.end();
    }
  };

  async function seedBankLines(
    orgId: string,
    legalEntityId: string,
    bankAccount: string,
    valueDate: string,
    count: number,
  ): Promise<string[]> {
    const importId = randomUUID();
    const root = new pg.Client({ connectionString: adminUrl });
    await root.connect();
    try {
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const res = await root.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
           VALUES ($1, $2, $3, $4, $5, $6, '-125.50', $7)
           RETURNING id`,
          [orgId, legalEntityId, bankAccount, importId, i + 1, valueDate, `Bank line ${i + 1}`],
        );
        ids.push(res.rows[0]!.id);
      }
      return ids;
    } finally {
      await root.end();
    }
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

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner };
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns graduated summary for completed past month and 100/100 for future/in-progress month on Vietnam org', async () => {
    const result = (await rt.query(
      'finance.books_health.summary',
      { month: '2025-10' },
      { orgId: o.orgId, actor: asUser(o.owner) },
    )) as FinanceBooksHealthResult;

    // Completed past month on VN org has 2 open month-close items (vat, lock) -> round(14 * 2 / 5) = 6 -> score 94.
    expect(result.score).toBe(94);
    expect(result.band).toBe('healthy');
    expect(result.localizationPack).toBe('vn');
    expect(result.bookCurrency).toBe('VND');
    expect(result.priorityHint.kind).toBe('deterministic');
    expect(result.priorityHint.topKey).toBe('month_close_readiness');
    expect(result.priorityHint.hintCode).toBe('month_close_readiness');
    expect(result.month).toBe('2025-10');
    expect(result.purchasePeriod).toBeNull();
    expect(result.items.reduce((sum, item) => sum + (item.maxWeight ?? 0), 0)).toBe(100);
    expect(result.items.reduce((sum, item) => sum + (item.recoverablePoints ?? 0), 0)).toBe(100 - result.score);
    expect(result.items.map((item) => item.key)).toEqual([
      'missing_purchase_invoices',
      'unmatched_bank_lines',
      'tax_risk_blockers',
      'month_close_readiness',
      'bank_balance_breaks',
      'negative_cash_days',
      'overdue_doc_requests',
      'pending_proposals',
    ]);

    // In-progress/future month: period-end lock & VAT return are not yet due, so clean org reaches 100/100.
    const inProgress = (await rt.query(
      'finance.books_health.summary',
      { month: '2099-10' },
      { orgId: o.orgId, actor: asUser(o.owner) },
    )) as FinanceBooksHealthResult;
    expect(inProgress.score).toBe(100);
    expect(inProgress.band).toBe('healthy');
    expect(inProgress.priorityHint.hintCode).toBe('healthy');
  });

  it('reads quarterly portal list for missing purchase invoices with graduated deduction', async () => {
    await rt.execute(
      'kernel.org.set_vat_filing_period',
      { vatFilingPeriod: 'quarter' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    await portalList(o.orgId, '2026-Q4', 'purchase', ['Q1', 'Q2']);

    const result12 = (await rt.query(
      'finance.books_health.summary',
      { month: '2026-12' },
      { orgId: o.orgId, actor: asUser(o.owner) },
    )) as FinanceBooksHealthResult;

    const missingItems = result12.items.find((i) => i.key === 'missing_purchase_invoices');
    expect(missingItems?.count).toBe(2);
    expect(missingItems?.maxWeight).toBe(20);
    expect(missingItems?.weightDeducted).toBe(4);
    expect(missingItems?.recoverablePoints).toBe(4);
    expect(missingItems?.severity).toBe('warning');
    expect(result12.purchasePeriod).toBe('2026-Q4');

    const result11 = (await rt.query(
      'finance.books_health.summary',
      { month: '2026-11' },
      { orgId: o.orgId, actor: asUser(o.owner) },
    )) as FinanceBooksHealthResult;

    const missingItems11 = result11.items.find((i) => i.key === 'missing_purchase_invoices');
    expect(missingItems11?.count).toBe(0);
    expect(missingItems11?.recoverablePoints).toBe(0);
    expect(result11.purchasePeriod).toBeNull();
  });

  it('scores Global pack (us_gaap / USD) across 0-100 rubric, skips VN portal & tax-risk queries, and emits English hints', async () => {
    const globalOwner = await person('global-owner');
    const { orgId: globalOrgId } = await createOrg(rt, asUser(globalOwner), `Global Org ${randomUUID().slice(0, 6)}`);

    const root = new pg.Client({ connectionString: adminUrl });
    await root.connect();
    let entityId = '';
    try {
      await root.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrgId],
      );
      entityId = (
        await root.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
          [globalOrgId],
        )
      ).rows[0]!.id;
    } finally {
      await root.end();
    }

    await rt.execute(
      'finance.books.configure_global',
      { legalEntityId: entityId, regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asUser(globalOwner), orgId: globalOrgId, idempotencyKey: randomUUID() },
    );

    // Even if a GDT portal list exists in DB, Global pack must skip portalCheck and exclude VN-only signals.
    await portalList(globalOrgId, '2025-10', 'purchase', ['G1', 'G2', 'G3']);

    const clean = (await rt.query(
      'finance.books_health.summary',
      { month: '2025-10', legalEntityId: entityId },
      { orgId: globalOrgId, actor: asUser(globalOwner) },
    )) as FinanceBooksHealthResult;

    expect(clean.localizationPack).toBe('global');
    expect(clean.bookCurrency).toBe('USD');
    expect(clean.purchasePeriod).toBeNull();
    expect(clean.items.map((i) => i.key)).toEqual([
      'unmatched_bank_lines',
      'month_close_readiness',
      'bank_balance_breaks',
      'negative_cash_days',
      'overdue_doc_requests',
      'pending_proposals',
    ]);
    expect(clean.items.reduce((sum, item) => sum + (item.maxWeight ?? 0), 0)).toBe(100);
    // Completed past month: only 'lock' is open (VAT and marketplace are excluded on Global) -> count 1 -> round(20 * 1 / 5) = 4 -> score 96.
    expect(clean.score).toBe(96);
    expect(clean.band).toBe('healthy');
    expect(clean.priorityHint.hintCode).toBe('month_close_readiness');
    expect(clean.priorityHint.text).toBe('Prioritize completing month-close steps.');

    // In-progress/future month on clean Global org reaches full 100/100 with English healthy hint.
    const cleanInProgress = (await rt.query(
      'finance.books_health.summary',
      { month: '2099-10', legalEntityId: entityId },
      { orgId: globalOrgId, actor: asUser(globalOwner) },
    )) as FinanceBooksHealthResult;
    expect(cleanInProgress.score).toBe(100);
    expect(cleanInProgress.band).toBe('healthy');
    expect(cleanInProgress.priorityHint.text).toBe('All indicators are healthy.');

    // Seed 10 unmatched bank lines and 1 overdue document request -> score drops well below 70 (proving no 70 floor).
    const bankLineIds = await seedBankLines(globalOrgId, entityId, '1010', '2025-10-15', 10);
    await rt.execute(
      'finance.document_request.create',
      {
        legalEntityId: entityId,
        bankLineIds: bankLineIds.slice(0, 2),
        recipientName: 'Acme Supplier LLC',
        channel: 'link',
        dueDate: '2025-01-10',
      },
      { actor: asUser(globalOwner), orgId: globalOrgId },
    );

    const degraded = (await rt.query(
      'finance.books_health.summary',
      { month: '2025-10', legalEntityId: entityId },
      { orgId: globalOrgId, actor: asUser(globalOwner) },
    )) as FinanceBooksHealthResult;

    const bankItem = degraded.items.find((i) => i.key === 'unmatched_bank_lines');
    const overdueItem = degraded.items.find((i) => i.key === 'overdue_doc_requests');
    expect(bankItem).toMatchObject({ count: 10, maxWeight: 28, weightDeducted: 28, recoverablePoints: 28, severity: 'critical' });
    expect(overdueItem).toMatchObject({ count: 1, maxWeight: 12, weightDeducted: 2, recoverablePoints: 2, severity: 'warning' });
    expect(degraded.overdueCount).toBe(1);
    expect(degraded.score).toBe(66); // 100 - 28 (bank) - 4 (lock) - 2 (overdue) = 66 (< 70 floor!)
    expect(degraded.band).toBe('attention');
    expect(degraded.priorityHint.topKey).toBe('unmatched_bank_lines');
    expect(degraded.priorityHint.text).toBe('Prioritize matching bank statements.');
    expect(degraded.items.reduce((sum, item) => sum + (item.recoverablePoints ?? 0), 0)).toBe(100 - degraded.score);
  });
});
