// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for SME Costing & Profitability Hub (Wave 70b, Refs #8126):
// - Computes per-SKU, per-Customer, and per-Channel revenue, COGS, gross profit, gross margin %,
//   MoM margin delta, and loss/thin status flags over posted ledger entries.
// - Excludes 911% closing entries and reversed/reversing entries.
// - Enforces strict cross-org RLS isolation and read-only viewer access.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeManifest,
  financeQueries,
  type CostingProfitabilityReport,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('SME Costing & Profitability Hub (Wave 70b, #8126)', () => {
  const dbName = `ludy_test_costing_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'costing-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@costing.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };
  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Gia Thanh ${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [orgId, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, viewer, entity };
  }

  async function seedParty(org: OrgCtx, name: string): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES ($1::uuid, $2::uuid, 'organization', $3)`,
      [org.orgId, id, name],
    );
    return id;
  }

  async function seedStockItem(org: OrgCtx, code: string, name: string): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account, trade)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'cai', '156', 'goods')`,
      [org.orgId, id, org.entity, code, name],
    );
    return id;
  }

  async function seedJournalEntry(
    org: OrgCtx,
    opts: {
      date: string;
      description: string;
      sourceType: string;
      sourceId: string;
      reversesEntryId?: string | null;
      voidDocumentId?: string | null;
      lines: ReadonlyArray<{ account: string; debit: string; credit: string; partyId?: string | null }>;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
        [
          org.orgId,
          entryId,
          opts.date,
          opts.description,
          opts.sourceType,
          opts.sourceId,
          opts.reversesEntryId ?? null,
          org.entity,
        ],
      );
      let lineNo = 1;
      for (const line of opts.lines) {
        await client.query(
          `INSERT INTO ludy_finance.journal_line
             (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8::uuid)`,
          [org.orgId, entryId, lineNo, line.account, line.debit, line.credit, line.partyId ?? null, org.entity],
        );
        lineNo += 1;
      }
      if (opts.voidDocumentId) {
        await client.query(
          `INSERT INTO ludy_finance.purchase_document_void
             (org_id, document_id, reversal_entry_id, reason)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4)`,
          [org.orgId, opts.voidDocumentId, entryId, 'Cross-month reversal test'],
        );
      }
      await client.query('COMMIT');
      return entryId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedSaleWithStock(
    org: OrgCtx,
    opts: {
      date: string;
      invoiceNo: string;
      customerId: string;
      items: ReadonlyArray<{ itemId: string; desc: string; qty: number; amount: string }>;
      cogsTotal: string;
    },
  ): Promise<{ docId: string; entryId: string }> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const entryId = randomUUID();
    const totalRev = opts.items.reduce((acc, i) => acc + Number(i.amount), 0);
    const totalRevStr = String(totalRev);

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'C26TAA', $4, $5::date, 'VND', $6, 0, $6, 'sale', $7::uuid)`,
        [org.orgId, docId, opts.customerId, opts.invoiceNo, opts.date, totalRevStr, org.entity],
      );

      let lineNo = 1;
      for (const item of opts.items) {
        await client.query(
          `INSERT INTO ludy_finance.purchase_line
             (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, credit_account, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3, $4, 'cai', $5, $6, $7, 0, '5111', $8::uuid)`,
          [
            org.orgId,
            docId,
            lineNo,
            item.desc,
            String(item.qty),
            String(Number(item.amount) / item.qty),
            item.amount,
            org.entity,
          ],
        );
        await client.query(
          `INSERT INTO ludy_finance.stock_move
             (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, 'document_line', $6::uuid, $7, 1)`,
          [org.orgId, org.entity, item.itemId, opts.date, String(-item.qty), docId, lineNo],
        );
        lineNo += 1;
      }

      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, 'Sale invoice', 'finance.purchase_document', $4::uuid, $5::uuid)`,
        [org.orgId, entryId, opts.date, docId, org.entity],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '131', $3, 0, $4::uuid, $5::uuid),
           ($1::uuid, $2::uuid, 2, '5111', 0, $3, NULL, $5::uuid)`,
        [org.orgId, entryId, totalRevStr, opts.customerId, org.entity],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    await seedJournalEntry(org, {
      date: opts.date,
      description: 'COGS posting',
      sourceType: 'finance.journal_voucher',
      sourceId: randomUUID(),
      lines: [
        { account: '632', debit: opts.cogsTotal, credit: '0' },
        { account: '156', debit: '0', credit: opts.cogsTotal },
      ],
    });

    return { docId, entryId };
  }

  async function seedClosedStockPeriod(
    org: OrgCtx,
    month: string,
    items: ReadonlyArray<{ itemId: string; outQty: string; outValue: string; unitCost: string }>,
  ): Promise<string> {
    const periodRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost)
       VALUES ($1::uuid, $2::uuid, $3::date, 0)
       RETURNING id`,
      [org.orgId, org.entity, `${month}-01`],
    );
    const periodId = periodRows[0]?.id as string;
    for (const item of items) {
      await adminQuery(
        `INSERT INTO ludy_finance.stock_period_item
           (org_id, legal_entity_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 100, 0, 0, 0, $5, $6, 90, 0, $7)`,
        [org.orgId, org.entity, periodId, item.itemId, item.outQty, item.outValue, item.unitCost],
      );
    }
    return periodId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'costing-app-pw', ludy_worker: 'costing-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'costing-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes SKU, customer, and channel margins with MoM delta, excludes 911/reversed entries, and isolates tenants', async () => {
    const orgA = await makeOrg('A');
    const orgB = await makeOrg('B');

    const custA = await seedParty(orgA, 'Khach hang Minh Anh');
    const skuHealthy = await seedStockItem(orgA, 'SKU-A', 'Ca phe dac san');
    const skuLoss = await seedStockItem(orgA, 'SKU-B', 'Tra sua dong chai');

    // Prior month (2026-09):
    // SKU-A: rev 10,000,000, COGS 8,000,000 (20.00% margin)
    // SKU-B: rev 5,000,000, COGS 4,500,000 (10.00% margin)
    await seedSaleWithStock(orgA, {
      date: '2026-09-15',
      invoiceNo: '0000001',
      customerId: custA,
      items: [
        { itemId: skuHealthy, desc: 'Ca phe dac san', qty: 10, amount: '10000000' },
        { itemId: skuLoss, desc: 'Tra sua dong chai', qty: 10, amount: '5000000' },
      ],
      cogsTotal: '12500000',
    });
    await seedClosedStockPeriod(orgA, '2026-09', [
      { itemId: skuHealthy, outQty: '10', outValue: '8000000', unitCost: '800000' },
      { itemId: skuLoss, outQty: '10', outValue: '4500000', unitCost: '450000' },
    ]);

    // Current month (2026-10):
    // SKU-A: rev 20,000,000, COGS 14,000,000 (30.00% margin, +10.00pp MoM -> healthy)
    // SKU-B: rev 10,000,000, COGS 11,000,000 (-10.00% margin, -20.00pp MoM -> loss)
    await seedSaleWithStock(orgA, {
      date: '2026-10-12',
      invoiceNo: '0000002',
      customerId: custA,
      items: [
        { itemId: skuHealthy, desc: 'Ca phe dac san', qty: 20, amount: '20000000' },
        { itemId: skuLoss, desc: 'Tra sua dong chai', qty: 20, amount: '10000000' },
      ],
      cogsTotal: '25000000',
    });
    await seedClosedStockPeriod(orgA, '2026-10', [
      { itemId: skuHealthy, outQty: '20', outValue: '14000000', unitCost: '700000' },
      { itemId: skuLoss, outQty: '20', outValue: '11000000', unitCost: '550000' },
    ]);

    // Seed a 911 closing entry in 2026-10 (MUST be excluded from totals).
    await seedJournalEntry(orgA, {
      date: '2026-10-31',
      description: 'Closing 911',
      sourceType: 'finance.year_closing',
      sourceId: randomUUID(),
      lines: [
        { account: '5111', debit: '30000000', credit: '0' },
        { account: '911', debit: '0', credit: '30000000' },
      ],
    });

    // Seed a reversed entry + its reversal in 2026-10 (MUST be excluded).
    const origRevId = await seedJournalEntry(orgA, {
      date: '2026-10-20',
      description: 'Mistaken revenue',
      sourceType: 'finance.journal_voucher',
      sourceId: randomUUID(),
      lines: [
        { account: '131', debit: '99000000', credit: '0' },
        { account: '5111', debit: '0', credit: '99000000' },
      ],
    });
    await seedJournalEntry(orgA, {
      date: '2026-10-20',
      description: 'Reversal',
      sourceType: 'finance.journal_reversal',
      sourceId: randomUUID(),
      reversesEntryId: origRevId,
      lines: [
        { account: '131', debit: '0', credit: '99000000' },
        { account: '5111', debit: '99000000', credit: '0' },
      ],
    });

    const report = await rt.query<CostingProfitabilityReport>(
      'finance.costing.profitability',
      { month: '2026-10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    expect(report.month).toBe('2026-10');
    expect(report.priorMonth).toBe('2026-09');
    expect(report.stockClosePending).toBe(false);
    expect(report.totals.totalRevenue).toBe('30000000');
    expect(report.totals.totalCogs).toBe('25000000');
    expect(report.totals.totalGrossProfit).toBe('5000000');
    expect(report.totals.overallMarginPct).toBe('16.67');
    expect(report.totals.priorOverallMarginPct).toBe('16.67');
    expect(report.totals.overallMarginDeltaPct).toBe('0.00');
    expect(report.totals.lossItemCount).toBe(1);

    expect(report.bySku).toHaveLength(2);
    expect(report.bySku[0]).toMatchObject({
      key: skuHealthy,
      code: 'SKU-A',
      revenue: '20000000',
      cogs: '14000000',
      grossProfit: '6000000',
      grossMarginPct: '30.00',
      priorGrossMarginPct: '20.00',
      marginDeltaPct: '10.00',
      status: 'healthy',
    });
    expect(report.bySku[1]).toMatchObject({
      key: skuLoss,
      code: 'SKU-B',
      revenue: '10000000',
      cogs: '11000000',
      grossProfit: '-1000000',
      grossMarginPct: '-10.00',
      priorGrossMarginPct: '10.00',
      marginDeltaPct: '-20.00',
      status: 'loss',
    });

    expect(report.byCustomer).toHaveLength(1);
    expect(report.byCustomer[0]).toMatchObject({
      key: custA,
      label: 'Khach hang Minh Anh',
      revenue: '30000000',
      cogs: '25000000',
      grossProfit: '5000000',
      grossMarginPct: '16.67',
      priorGrossMarginPct: '16.67',
      marginDeltaPct: '0.00',
      status: 'healthy',
    });

    expect(report.byChannel).toHaveLength(1);
    expect(report.byChannel[0]).toMatchObject({
      key: 'direct',
      revenue: '30000000',
      cogs: '25000000',
      grossProfit: '5000000',
      grossMarginPct: '16.67',
      priorGrossMarginPct: '16.67',
      marginDeltaPct: '0.00',
      status: 'healthy',
    });

    // Viewer role has read-only access.
    const viewerReport = await rt.query<CostingProfitabilityReport>(
      'finance.costing.profitability',
      { month: '2026-10' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerReport.totals.totalRevenue).toBe('30000000');

    // Cross-org RLS isolation: orgB sees zero rows and cannot read orgA's data.
    const orgBReport = await rt.query<CostingProfitabilityReport>(
      'finance.costing.profitability',
      { month: '2026-10' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBReport.totals.totalRevenue).toBe('0');
    expect(orgBReport.totals.totalCogs).toBe('0');
    expect(orgBReport.bySku).toHaveLength(0);
    expect(orgBReport.byCustomer).toHaveLength(0);
    expect(orgBReport.byChannel).toHaveLength(0);
  });

  it('reconciles cross-month reversals with Trial Balance / B02-DNN per month (#8441)', async () => {
    const org = await makeOrg('CrossMonth');
    const cust = await seedParty(org, 'Khach hang Dao Thang');
    const sku = await seedStockItem(org, 'SKU-CM', 'San pham X');

    // Sale posted in 2026-09 (10,000,000 revenue, 6,000,000 COGS).
    const sale = await seedSaleWithStock(org, {
      date: '2026-09-25',
      invoiceNo: '0000101',
      customerId: cust,
      items: [{ itemId: sku, desc: 'San pham X', qty: 10, amount: '10000000' }],
      cogsTotal: '6000000',
    });

    // Reversal of that September sale posted in 2026-10 (cross-month reversal).
    await seedJournalEntry(org, {
      date: '2026-10-05',
      description: 'Cross-month reversal of September sale',
      sourceType: 'finance.journal_reversal',
      sourceId: randomUUID(),
      reversesEntryId: sale.entryId,
      voidDocumentId: sale.docId,
      lines: [
        { account: '131', debit: '0', credit: '10000000', partyId: cust },
        { account: '5111', debit: '10000000', credit: '0' },
      ],
    });

    // September must retain its posted revenue (not retroactively erased by October reversal).
    const sepReport = await rt.query<CostingProfitabilityReport>(
      'finance.costing.profitability',
      { month: '2026-09' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(sepReport.totals.totalRevenue).toBe('10000000');
    expect(sepReport.totals.totalCogs).toBe('6000000');
    expect(sepReport.byCustomer).toHaveLength(1);
    expect(sepReport.byCustomer[0]).toMatchObject({ key: cust, revenue: '10000000' });
    expect(sepReport.byChannel).toHaveLength(1);
    expect(sepReport.byChannel[0]).toMatchObject({ key: 'direct', revenue: '10000000' });

    // October must reflect the -10,000,000 reversal in totals, customer, and channel.
    const octReport = await rt.query<CostingProfitabilityReport>(
      'finance.costing.profitability',
      { month: '2026-10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(octReport.totals.totalRevenue).toBe('-10000000');
    expect(octReport.totals.totalCogs).toBe('0');
    expect(octReport.byCustomer).toHaveLength(1);
    expect(octReport.byCustomer[0]).toMatchObject({ key: cust, revenue: '-10000000' });
    expect(octReport.byChannel).toHaveLength(1);
    expect(octReport.byChannel[0]).toMatchObject({ key: 'direct', revenue: '-10000000' });
  });
});
