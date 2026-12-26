// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Working Capital (DSO/DPO), Live AR/AP Aging,
// Party Concentration & Credit-Risk Watchlist (Wave 7C-2A, issue #10960).
// Verifies live SQL execution under caller RLS (org_id + ctx_le_scope()), duplicate-party
// consolidation, sale_return COGS offset, partial multi-month stock-period safety,
// 10-decimal stock unit_cost rounding against zFinanceWorkingCapitalOut, and asOf < from guard.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zFinanceWorkingCapitalOut } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeManifest,
  financeQueries,
  type WorkingCapitalWorkbench,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Working Capital Workbench DB integration (Wave 7C-2A, #10960)', () => {
  const dbName = `ludy_test_wc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'wc-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@working-capital.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };

  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Von Luu Dong ${label}`);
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

  async function seedParty(org: OrgCtx, name: string, duplicateOf?: string): Promise<string> {
    const id = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, duplicate_of)
       VALUES ($1::uuid, $2::uuid, 'organization', $3, $4::uuid)`,
      [org.orgId, id, name, duplicateOf ?? null],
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

  async function seedInvoiceAndEntry(
    org: OrgCtx,
    opts: {
      direction: 'sale' | 'purchase';
      partyId: string;
      invoiceNo: string;
      invoiceDate: string;
      dueDate?: string | null;
      subtotal: string;
      itemId?: string;
      qty?: number;
      returnQty?: number;
      returnDate?: string;
      cogsEntryAmount?: string;
    },
  ): Promise<{ docId: string; entryId: string }> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const docId = randomUUID();
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, party_id, invoice_series, invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'C26TWC', $4, $5::date, $6::date, 'VND', $7, 0, $7, $8, $9::uuid)`,
        [
          org.orgId,
          docId,
          opts.partyId,
          opts.invoiceNo,
          opts.invoiceDate,
          opts.dueDate ?? null,
          opts.subtotal,
          opts.direction,
          org.entity,
        ],
      );

      if (opts.direction === 'sale' && opts.itemId && opts.qty) {
        const moveId = randomUUID();
        await client.query(
          `INSERT INTO ludy_finance.purchase_line
             (org_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_amount, credit_account, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, 1, 'Hang hoa', 'cai', $3, $4, $5, 0, '5111', $6::uuid)`,
          [org.orgId, docId, String(opts.qty), String(Number(opts.subtotal) / opts.qty), opts.subtotal, org.entity],
        );
        await client.query(
          `INSERT INTO ludy_finance.stock_move
             (org_id, id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::date, $6, 'document_line', $7::uuid, 1, 1)`,
          [org.orgId, moveId, org.entity, opts.itemId, opts.invoiceDate, String(-opts.qty), docId],
        );
        if (opts.returnQty && opts.returnQty > 0) {
          await client.query(
            `INSERT INTO ludy_finance.stock_move
               (org_id, legal_entity_id, item_id, move_date, quantity, source_type, return_of_move_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5, 'sale_return', $6::uuid)`,
            [org.orgId, org.entity, opts.itemId, opts.returnDate ?? opts.invoiceDate, String(opts.returnQty), moveId],
          );
        }
      }

      await client.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, $4, 'finance.purchase_document', $5::uuid, $6::uuid)`,
        [org.orgId, entryId, opts.invoiceDate, `${opts.direction} ${opts.invoiceNo}`, docId, org.entity],
      );

      if (opts.direction === 'sale') {
        await client.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES
             ($1::uuid, $2::uuid, 1, '131', $3, 0, $4::uuid, $5::uuid),
             ($1::uuid, $2::uuid, 2, '5111', 0, $3, NULL, $5::uuid)`,
          [org.orgId, entryId, opts.subtotal, opts.partyId, org.entity],
        );
      } else {
        await client.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES
             ($1::uuid, $2::uuid, 1, '156', $3, 0, NULL, $5::uuid),
             ($1::uuid, $2::uuid, 2, '331', 0, $3, $4::uuid, $5::uuid)`,
          [org.orgId, entryId, opts.subtotal, opts.partyId, org.entity],
        );
      }

      if (opts.cogsEntryAmount) {
        const cogsEntryId = randomUUID();
        await client.query(
          `INSERT INTO ludy_finance.journal_entry
             (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1::uuid, $2::uuid, $3::date, 'COGS', 'finance.journal_voucher', $4::uuid, $5::uuid)`,
          [org.orgId, cogsEntryId, opts.invoiceDate, randomUUID(), org.entity],
        );
        await client.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES
             ($1::uuid, $2::uuid, 1, '632', $3, 0, NULL, $4::uuid),
             ($1::uuid, $2::uuid, 2, '156', 0, $3, NULL, $4::uuid)`,
          [org.orgId, cogsEntryId, opts.cogsEntryAmount, org.entity],
        );
      }

      await client.query('COMMIT');
      return { docId, entryId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedClosedStockPeriod(
    org: OrgCtx,
    month: string,
    itemId: string,
    unitCost: string,
  ): Promise<void> {
    const periodRows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost)
       VALUES ($1::uuid, $2::uuid, $3::date, 0)
       RETURNING id`,
      [org.orgId, org.entity, `${month}-01`],
    );
    const periodId = periodRows[0]!.id;
    await adminQuery(
      `INSERT INTO ludy_finance.stock_period_item
         (org_id, legal_entity_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 100, 0, 0, 0, 10, 0, 90, 0, $5)`,
      [org.orgId, org.entity, periodId, itemId, unitCost],
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'wc-app-pw', ludy_worker: 'wc-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'wc-app-pw';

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

  it('computes live AR/AP aging, DSO/DPO, concentration, sale-return rounded COGS watchlist, partial-period safety, and enforces RLS', async () => {
    const orgA = await makeOrg('A');
    const orgB = await makeOrg('B');

    const custA = await seedParty(orgA, 'Khach hang An Khang');
    const custADup = await seedParty(orgA, 'Khach hang An Khang (dup)', custA);
    const custB = await seedParty(orgA, 'Khach hang Binh Minh');
    const suppA = await seedParty(orgA, 'NCC Phuong Dong');
    const itemA = await seedStockItem(orgA, 'SKU-WC-1', 'San pham mau');

    // Overdue AR invoice in May (2025-05-01, org default terms 30d -> due 2025-05-31 -> 61d overdue as of 2025-07-31)
    await seedInvoiceAndEntry(orgA, {
      direction: 'sale',
      partyId: custA,
      invoiceNo: 'HD-001',
      invoiceDate: '2025-05-01',
      subtotal: '60000000',
    });

    // Period July sale to duplicate party of custA with 10-decimal unit cost + partial sale_return (sell 10, return 4 => net 6)
    await seedInvoiceAndEntry(orgA, {
      direction: 'sale',
      partyId: custADup,
      invoiceNo: 'HD-002',
      invoiceDate: '2025-07-10',
      subtotal: '20000000',
      itemId: itemA,
      qty: 10,
      returnQty: 4,
      returnDate: '2025-07-15',
      cogsEntryAmount: '18000000',
    });
    // Close July stock period with 10-decimal unit_cost: 3000000.3333333333 * 6 = 18000002.0000 (rounds cleanly to 4dp!)
    await seedClosedStockPeriod(orgA, '2025-07', itemA, '3000000.3333333333');

    // Current AR invoice to custB in July (not due as of 2025-07-31)
    await seedInvoiceAndEntry(orgA, {
      direction: 'sale',
      partyId: custB,
      invoiceNo: 'HD-003',
      invoiceDate: '2025-07-20',
      subtotal: '20000000',
    });

    // Open AP invoice to suppA due 2025-07-15 (16d overdue as of 2025-07-31)
    await seedInvoiceAndEntry(orgA, {
      direction: 'purchase',
      partyId: suppA,
      invoiceNo: 'PM-001',
      invoiceDate: '2025-07-05',
      dueDate: '2025-07-15',
      subtotal: '15000000',
    });

    // Read as read-only viewer for 2025-07 as of 2025-07-31
    const wb = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2025-07', asOf: '2025-07-31' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );

    // Must validate cleanly against the oRPC output contract (including rounded stock COGS)
    expect(() => zFinanceWorkingCapitalOut.parse(wb)).not.toThrow();

    // AR: custA (60M overdue 61d + 20M not_due from merged dup) + custB (20M not_due) = 100M total, 60M overdue
    expect(wb.arAging.totalOpen).toBe('100000000');
    expect(wb.arAging.buckets.not_due).toBe('40000000');
    expect(wb.arAging.buckets.overdue_61_90).toBe('60000000');
    expect(wb.arAging.overdueTotal).toBe('60000000');
    expect(wb.arAging.overdueSharePct).toBe('60.00');
    expect(wb.arAging.openPartyCount).toBe(2);

    // AP: suppA 15M overdue 16d
    expect(wb.apAging.totalOpen).toBe('15000000');
    expect(wb.apAging.buckets.overdue_1_30).toBe('15000000');

    // Period revenue = 40M (20M + 20M), period COGS = 18M, periodDays = 31
    expect(wb.ratios.periodDays).toBe(31);
    expect(wb.ratios.periodRevenue).toBe('40000000');
    expect(wb.ratios.dsoDays).toBe('77.5');
    expect(wb.ratios.dpoDenominatorSource).toBe('cogs');
    expect(wb.ratios.dpoDays).toBe('25.8');
    expect(wb.ratios.netWorkingCapitalGapDays).toBe('51.7');

    // Concentration: custA holds 80% of open AR (>= 50% single-party + >= 75% Top-3)
    expect(wb.concentration.customerAr.top1SharePct).toBe('80.00');
    expect(wb.concentration.customerAr.highConcentration).toBe(true);
    expect(wb.concentration.customerAr.flagReason).toBe('both');

    // Watchlist: custA qualifies (>30d overdue & 75% overdue ratio), net stock COGS = 6 * 3000000.3333333333 = 18000002 -> ~10.00% thin margin -> critical!
    expect(wb.watchlist).toHaveLength(1);
    expect(wb.watchlist[0]!.partyId).toBe(custA);
    expect(wb.watchlist[0]!.partyName).toBe('Khach hang An Khang');
    expect(wb.watchlist[0]!.periodCogs).toBe('18000002');
    expect(wb.watchlist[0]!.marginStatus).toBe('thin');
    expect(wb.watchlist[0]!.riskLevel).toBe('critical');

    // Partial stock closure safety on Q3: add an August outbound move with NO closed August stock_period,
    // PLUS a party-attributed 632 ledger COGS entry for custA in July. Because custA has unclosed stock moves
    // in Q3 (has_stock_moves && !has_stock_cogs), watchlist MUST return periodCogs = null ('unknown') and
    // NEVER fall back to partial 632 ledger COGS!
    await seedInvoiceAndEntry(orgA, {
      direction: 'sale',
      partyId: custA,
      invoiceNo: 'HD-004',
      invoiceDate: '2025-08-05',
      subtotal: '10000000',
      itemId: itemA,
      qty: 5,
    });
    const partial632Entry = randomUUID();
    if (!adminPool) throw new Error('adminPool not initialized');
    const c632 = await adminPool.connect();
    try {
      await c632.query('BEGIN');
      await c632.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, '2025-07-25'::date, 'Partial 632 attributed to custA', 'finance.journal_voucher', $3::uuid, $4::uuid)`,
        [orgA.orgId, partial632Entry, randomUUID(), orgA.entity],
      );
      await c632.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '632', 2000000, 0, $3::uuid, $4::uuid),
           ($1::uuid, $2::uuid, 2, '156', 0, 2000000, NULL, $4::uuid)`,
        [orgA.orgId, partial632Entry, custA, orgA.entity],
      );
      await c632.query('COMMIT');
    } catch (err) {
      await c632.query('ROLLBACK');
      throw err;
    } finally {
      c632.release();
    }
    const wbQ3 = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2025-Q3', asOf: '2025-09-30' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(wbQ3.watchlist[0]!.periodCogs).toBeNull();
    expect(wbQ3.watchlist[0]!.marginStatus).toBe('unknown');
    expect(wbQ3.watchlist[0]!.grossMarginPct).toBeNull();

    // asOf < from guard: reading 2025-08 as of 2025-07-31 must NOT leak August revenue
    const wbBeforeStart = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2025-08', asOf: '2025-07-31' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(wbBeforeStart.ratios.periodRevenue).toBe('0');
    expect(wbBeforeStart.ratios.dsoDays).toBeNull();
    expect(wbBeforeStart.ratios.dpoDays).toBeNull();
    expect(wbBeforeStart.ratios.dioDays).toBeNull();
    expect(wbBeforeStart.ratios.cashConversionCycleDays).toBeNull();
    expect(wbBeforeStart.topSlowPayingCustomers.length).toBeGreaterThan(0);
    expect(wbBeforeStart.topUpcomingSupplierPayables.length).toBeGreaterThan(0);
    expect(() => zFinanceWorkingCapitalOut.parse(wbBeforeStart)).not.toThrow();

    // Cross-org RLS isolation: Org B sees zero balances and cannot read Org A's legal entity
    const wbOrgB = await rt.query<WorkingCapitalWorkbench>(
      'finance.working_capital.workbench',
      { period: '2025-07', asOf: '2025-07-31' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(wbOrgB.arAging.totalOpen).toBe('0');
    expect(wbOrgB.apAging.totalOpen).toBe('0');
    expect(wbOrgB.ratios.closingInventory).toBe('0');
    expect(wbOrgB.ratios.cashConversionCycleDays).toBeNull();
    expect(wbOrgB.watchlist).toEqual([]);
    expect(wbOrgB.topSlowPayingCustomers).toEqual([]);
    expect(wbOrgB.topUpcomingSupplierPayables).toEqual([]);

    await expect(
      rt.query(
        'finance.working_capital.workbench',
        { period: '2025-07', asOf: '2025-07-31', legalEntityId: orgA.entity },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
  });
});
