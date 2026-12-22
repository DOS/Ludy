// SPDX-License-Identifier: AGPL-3.0-only
// Per-entity fiscal-year stock costing methods (#7039, Refs #2525, #2499; Build 14a) on real PostgreSQL 17:
// default monthly_weighted_average, role enforcement (owner/admin vs member/viewer), FIFO month-1 close persisting
// stock_period.costing_method and stock_period_layer + GL 632/156, fiscal-year lock in both command and SQL trigger
// (STOCK_COSTING_YEAR_LOCKED), next fiscal year unlocked, FIFO month-2 carry-over + report + Excel export, and cross-org isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { StockCard, StockCostingView, StockPeriod, StockReportRow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { buildStockWorkbook, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('stock costing methods (#7039)', () => {
  const dbName = `ludy_test_stockcosting_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => admin(async (c) => (await c.query<T>(text, values)).rows);
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@costing.test`, name: null });
  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entityId: string; supplierId: string };
  let invoiceSeq = 0;
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Giá Vốn ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]));
    const [le] = await rows<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
    const [supplier] = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'NCC Giá Vốn', 'organization') RETURNING id::text AS id",
      [orgId],
    );
    return { orgId, owner, admin: adminUser, member, viewer, entityId: le?.id ?? '', supplierId: supplier?.id ?? '' };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asMfa(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const makeItem = (o: Org, code: string) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', { itemId: null, legalEntityId: o.entityId, code, name: `Hàng ${code}`, unit: 'cái', stockAccount: '156', trade: 'goods' }).then((r) => r.id);
  const valuedMove = (o: Org, itemId: string, date: string, quantity: string, amount: string) =>
    admin(async (c) => {
      invoiceSeq += 1;
      const invNo = String(invoiceSeq).padStart(6, '0');
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const { rows: docs } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'AA', $4, $5, $6, 0, $6, 'purchase') RETURNING id::text AS id`,
          [o.orgId, o.entityId, o.supplierId, invNo, date, amount],
        );
        const docId = docs[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, unit, quantity, amount, debit_account)
           VALUES ($1, $2, $3, 1, 'Hàng nhập kho', 'cái', $4, $5, '156')`,
          [o.orgId, o.entityId, docId, quantity, amount],
        );
        const { rows: moves } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1, $2, $3, $4, $5, 'document_line', $6, 1, 1) RETURNING id::text AS id`,
          [o.orgId, o.entityId, itemId, date, quantity, docId],
        );
        await c.query('COMMIT');
        return moves[0]?.id as string;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  const outMove = (o: Org, itemId: string, date: string, quantity: string) =>
    rows<{ id: string }>(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3, $4, 'manual') RETURNING id::text AS id",
      [o.orgId, itemId, date, `-${quantity}`],
    ).then((r) => r[0]?.id as string);
  const askClose = (o: Org, month: string, user = o.member) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.stock.close_period', input: { month, legalEntityId: o.entityId } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function approveClose(o: Org, proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; periodId: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(user), orgId: o.orgId });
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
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

  it('defaults to monthly_weighted_average and enforces owner/admin write access', async () => {
    const o = await org();
    const initial = await query<StockCostingView>(o, 'finance.stock_costing.get', { fiscalYear: 2026 }, o.viewer);
    expect(initial).toMatchObject({
      legalEntityId: o.entityId,
      fiscalYear: 2026,
      method: 'monthly_weighted_average',
      locked: false,
      closedMonthsCount: 0,
      firstClosedMonth: null,
    });

    // Member and viewer cannot change costing policy.
    await expect(execute(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(execute(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Admin and owner can update while unlocked.
    const byAdmin = await execute<StockCostingView>(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'moving_average' }, o.admin);
    expect(byAdmin.method).toBe('moving_average');
    const byOwner = await execute<StockCostingView>(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' }, o.owner);
    expect(byOwner.method).toBe('fifo');
  });

  it('closes month 1 under FIFO, locks fiscal year in command and SQL trigger, carries layers to month 2, and exports workbook', async () => {
    const o = await org();
    await execute<StockCostingView>(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' });
    const item = await makeItem(o, 'FIFO1');

    // Month 1 (2026-01): buy 5 @ 100,000 (500,000), buy 5 @ 140,000 (700,000), sell 7.
    // FIFO COGS = 5*100,000 + 2*140,000 = 780,000; closing = 3 @ 140,000 = 420,000.
    await valuedMove(o, item, '2026-01-02', '5', '500000');
    const p2 = await valuedMove(o, item, '2026-01-05', '5', '700000');
    await outMove(o, item, '2026-01-10', '7');

    const { proposalId: prop1 } = await askClose(o, '2026-01');
    const closed1 = await approveClose(o, prop1);

    // Check GL 632 / 156 lines match FIFO COGS 780,000.
    const gl1 = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [o.orgId, closed1.journalEntryId],
    );
    expect(gl1).toEqual([
      { account_code: '156', debit: '0', credit: '780000' },
      { account_code: '632', debit: '780000', credit: '0' },
    ]);

    // Check stock_period.costing_method and persisted stock_period_layer.
    const [periodRow] = await rows<{ costing_method: string }>('SELECT costing_method FROM ludy_finance.stock_period WHERE org_id = $1 AND id = $2', [o.orgId, closed1.periodId]);
    expect(periodRow?.costing_method).toBe('fifo');
    const layerRows = await rows<{ layer_seq: number; source_move_id: string | null; remaining_quantity: string; remaining_value: string }>(
      'SELECT layer_seq, source_move_id::text AS source_move_id, remaining_quantity::text AS remaining_quantity, remaining_value::text AS remaining_value FROM ludy_finance.stock_period_layer WHERE org_id = $1 AND period_id = $2 ORDER BY layer_seq',
      [o.orgId, closed1.periodId],
    );
    expect(layerRows).toHaveLength(1);
    expect(layerRows[0]).toMatchObject({ layer_seq: 1, source_move_id: p2 });
    expect(Number(layerRows[0]?.remaining_quantity)).toBe(3);
    expect(Number(layerRows[0]?.remaining_value)).toBe(420000);

    // Fiscal year 2026 is now locked in both command and raw SQL trigger.
    const lockedView = await query<StockCostingView>(o, 'finance.stock_costing.get', { fiscalYear: 2026 });
    expect(lockedView).toMatchObject({ locked: true, closedMonthsCount: 1, firstClosedMonth: '2026-01', method: 'fifo' });
    await expect(execute(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'moving_average' })).rejects.toMatchObject({ code: 'STOCK_COSTING_YEAR_LOCKED', status: 409 });
    await expect(
      rows("UPDATE ludy_finance.stock_costing_policy SET method = 'moving_average' WHERE org_id = $1 AND legal_entity_id = $2 AND fiscal_year = 2026", [o.orgId, o.entityId]),
    ).rejects.toThrow(/STOCK_COSTING_YEAR_LOCKED/);

    // Next fiscal year (2027) remains unlocked and independently configurable.
    const nextYear = await execute<StockCostingView>(o, 'finance.stock_costing.set', { fiscalYear: 2027, method: 'moving_average' });
    expect(nextYear).toMatchObject({ fiscalYear: 2027, method: 'moving_average', locked: false });

    // Month 2 (2026-02): buy 4 @ 200,000 (800,000), sell 5 -> consumes 3 @ 140,000 + 2 @ 200,000 = 820,000.
    await valuedMove(o, item, '2026-02-03', '4', '800000');
    await outMove(o, item, '2026-02-12', '5');

    const report2 = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-02', legalEntityId: o.entityId });
    expect(report2[0]).toMatchObject({
      openingQuantity: '3',
      openingValue: '420000',
      inQuantity: '4',
      inValue: '800000',
      outQuantity: '5',
      outValue: '820000',
      closingQuantity: '2',
      closingValue: '400000',
      closed: false,
      costingMethod: 'fifo',
    });

    const periods = await query<StockPeriod[]>(o, 'finance.stock.periods', { legalEntityId: o.entityId });
    expect(periods[0]).toMatchObject({ month: '2026-01', costingMethod: 'fifo' });

    // Stock count preview respects FIFO costing and closed-month openingLayers (#8440).
    const preview = await query<Array<{ itemId: string; bookQuantity: string; averageCost: string | null }>>(o, 'finance.stock_count.preview', {
      legalEntityId: o.entityId,
      countDate: '2026-02-20',
    });
    expect(preview[0]).toMatchObject({
      itemId: item,
      bookQuantity: '2',
      averageCost: report2[0]?.unitCost,
    });
    expect(preview[0]?.averageCost).not.toBe('174285.714286');

    // Stock card on a closed month keeps its in-month moves; on an open month scans from the closed cutoff (#8440).
    const card1 = await query<{ openingQuantity: string; closingQuantity: string; provisional: boolean; moves: unknown[] }>(o, 'finance.stock.card', {
      itemId: item,
      month: '2026-01',
    });
    expect(card1.provisional).toBe(false);
    expect(card1.closingQuantity).toBe('3');
    expect(card1.moves.length).toBeGreaterThan(0);

    const card2 = await query<{ openingQuantity: string; closingQuantity: string; provisional: boolean; moves: unknown[] }>(o, 'finance.stock.card', {
      itemId: item,
      month: '2026-02',
    });
    expect(card2.provisional).toBe(true);
    expect(card2.openingQuantity).toBe('3');
    expect(card2.closingQuantity).toBe('2');
    expect(card2.moves).toHaveLength(2);

    // Excel export produces a valid XLSX (ZIP magic bytes 'PK') with costing method metadata.
    const bytes = await buildStockWorkbook('2026-02', report2, null, 'demo');
    expect(bytes.byteLength).toBeGreaterThan(100);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });

  it('returns exact per-move FIFO unitCost on open/closed stock cards and closes cross-period returns after an exhausted closed month (#11700)', async () => {
    const o = await org();
    await execute<StockCostingView>(o, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' });
    const item = await makeItem(o, 'FIFO-M11700');

    // Month 1 (2026-01): buy 10 @ 100,000 (1,000,000) and buy 10 @ 150,000 (1,500,000).
    // Two distinct outbound moves exhaust stock: moveA draws 10 @ 100,000; moveB draws 10 @ 150,000.
    await valuedMove(o, item, '2026-01-02', '10', '1000000');
    await valuedMove(o, item, '2026-01-04', '10', '1500000');
    const moveA = await outMove(o, item, '2026-01-10', '10');
    const moveB = await outMove(o, item, '2026-01-12', '10');

    // Open-month stock card carries monthly average 125,000 AND exact per-move FIFO unit costs 100,000 / 150,000.
    const openCard = await query<StockCard>(o, 'finance.stock.card', { itemId: item, month: '2026-01' });
    expect(openCard.provisional).toBe(true);
    expect(openCard.unitCost).toBe('125000');
    expect(openCard.moves.find((m) => m.id === moveA)?.unitCost).toBe('100000');
    expect(openCard.moves.find((m) => m.id === moveB)?.unitCost).toBe('150000');

    // Close Month 1 (closing_quantity = 0, exhausted stock).
    const { proposalId: prop1 } = await askClose(o, '2026-01');
    await approveClose(o, prop1);

    // Closed-month stock card STILL exposes exact per-move FIFO unit costs (100,000 / 150,000), not blended 125,000.
    const closedCard = await query<StockCard>(o, 'finance.stock.card', { itemId: item, month: '2026-01' });
    expect(closedCard.provisional).toBe(false);
    expect(closedCard.unitCost).toBe('125000');
    expect(closedCard.closingQuantity).toBe('0');
    expect(closedCard.moves.find((m) => m.id === moveA)?.unitCost).toBe('100000');
    expect(closedCard.moves.find((m) => m.id === moveB)?.unitCost).toBe('150000');

    // Month 2 (2026-02): prior month exhausted stock and closed with 0 on hand.
    // Reversing moveA in Month 2 returns 10 units priced at moveA's exact 100,000 FIFO cost (not 125,000 and no STOCK_CLOSE_UNPRICED).
    const [revA] = await rows<{ id: string }>(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '10', 'reversal', $3) RETURNING id::text AS id",
      [o.orgId, item, moveA],
    );
    const report2 = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-02', legalEntityId: o.entityId });
    expect(report2.find((r) => r.itemId === item)).toMatchObject({
      openingQuantity: '0',
      openingValue: '0',
      outQuantity: '-10',
      outValue: '-1000000',
      closingQuantity: '10',
      closingValue: '1000000',
      unitCost: '100000',
    });

    const { proposalId: prop2 } = await askClose(o, '2026-02');
    const closed2 = await approveClose(o, prop2);
    const gl2 = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [o.orgId, closed2.journalEntryId],
    );
    expect(gl2).toEqual([
      { account_code: '156', debit: '1000000', credit: '0' },
      { account_code: '632', debit: '0', credit: '1000000' },
    ]);
    const layers2 = await rows<{ source_move_id: string | null; remaining_quantity: string; remaining_value: string }>(
      'SELECT source_move_id::text AS source_move_id, remaining_quantity::text AS remaining_quantity, remaining_value::text AS remaining_value FROM ludy_finance.stock_period_layer WHERE org_id = $1 AND period_id = $2',
      [o.orgId, closed2.periodId],
    );
    expect(layers2).toHaveLength(1);
    expect(layers2[0]?.source_move_id).toBe(revA?.id);
    expect(Number(layers2[0]?.remaining_quantity)).toBe(10);
    expect(Number(layers2[0]?.remaining_value)).toBe(1000000);

    // Same cross-period return after exhausted closed month under monthly_weighted_average (sale_return).
    const oWavg = await org();
    const wItem = await makeItem(oWavg, 'WAVG-M11700');
    await valuedMove(oWavg, wItem, '2026-01-02', '10', '1000000');
    const [saleMove] = await rows<{ id: string }>(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, crm_order_id, crm_order_line_no) VALUES ($1, $2, '2026-01-10', '-10', 'crm_order_line', $3, 1) RETURNING id::text AS id",
      [oWavg.orgId, wItem, randomUUID()],
    );
    const { proposalId: wProp1 } = await askClose(oWavg, '2026-01');
    await approveClose(oWavg, wProp1);
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, return_of_move_id) VALUES ($1, $2, '2026-02-05', '4', 'sale_return', $3)",
      [oWavg.orgId, wItem, saleMove?.id],
    );
    const { proposalId: wProp2 } = await askClose(oWavg, '2026-02');
    const wClosed2 = await approveClose(oWavg, wProp2);
    const wGl2 = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [oWavg.orgId, wClosed2.journalEntryId],
    );
    expect(wGl2).toEqual([
      { account_code: '156', debit: '400000', credit: '0' },
      { account_code: '632', debit: '0', credit: '400000' },
    ]);

    // Weighted-average full precision on large repeating-decimal return (3,000,000 units for 4,000,000 VND -> exact 4,000,000 restored).
    const oPrec = await org();
    const pItem = await makeItem(oPrec, 'WAVG-PREC');
    await valuedMove(oPrec, pItem, '2026-01-02', '3000000', '4000000');
    const pOut = await outMove(oPrec, pItem, '2026-01-10', '3000000');
    const { proposalId: pProp1 } = await askClose(oPrec, '2026-01');
    await approveClose(oPrec, pProp1);
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '3000000', 'reversal', $3)",
      [oPrec.orgId, pItem, pOut],
    );
    const { proposalId: pProp2 } = await askClose(oPrec, '2026-02');
    const pClosed2 = await approveClose(oPrec, pProp2);
    const pGl2 = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [oPrec.orgId, pClosed2.journalEntryId],
    );
    expect(pGl2).toEqual([
      { account_code: '156', debit: '4000000', credit: '0' },
      { account_code: '632', debit: '0', credit: '4000000' },
    ]);

    // Stock count after a cross-period FIFO return whose cost differs from current stock uses on-hand
    // average cost (90,000 / 9 = 10,000), never the distorted net ratio 1,910,000.
    const oCount = await org();
    await execute<StockCostingView>(oCount, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' });
    const cItem = await makeItem(oCount, 'FIFO-COUNT');
    await valuedMove(oCount, cItem, '2026-01-02', '9', '90000');
    const cheapOut = await outMove(oCount, cItem, '2026-01-05', '9');
    await valuedMove(oCount, cItem, '2026-01-20', '10', '2000000');
    const { proposalId: cProp1 } = await askClose(oCount, '2026-01');
    await approveClose(oCount, cProp1);

    // Month 2: issue the 10 @ 200,000, then return the 9 @ 10,000 from closed Month 1.
    await outMove(oCount, cItem, '2026-02-02', '10');
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '9', 'reversal', $3)",
      [oCount.orgId, cItem, cheapOut],
    );
    const cReport2 = await query<StockReportRow[]>(oCount, 'finance.stock.report', { month: '2026-02', legalEntityId: oCount.entityId });
    expect(cReport2.find((r) => r.itemId === cItem)).toMatchObject({
      closingQuantity: '9',
      closingValue: '90000',
      unitCost: '200000',
    });
    const cPreview = await query<Array<{ itemId: string; bookQuantity: string; averageCost: string | null }>>(
      oCount,
      'finance.stock_count.preview',
      { legalEntityId: oCount.entityId, countDate: '2026-02-10' },
    );
    expect(cPreview.find((r) => r.itemId === cItem)).toMatchObject({
      bookQuantity: '9',
      averageCost: '10000',
    });

    // Open-prior-month variant: January NOT closed yet; February issues 10 @ 200,000 and returns 9 @ 10,000 from Jan.
    // Stock count preview still prices on-hand stock at 10,000 (90,000 / 9), never 200,000.
    const oOpenCount = await org();
    await execute<StockCostingView>(oOpenCount, 'finance.stock_costing.set', { fiscalYear: 2026, method: 'fifo' });
    const ocItem = await makeItem(oOpenCount, 'FIFO-OPEN-COUNT');
    await valuedMove(oOpenCount, ocItem, '2026-01-02', '9', '90000');
    const ocCheapOut = await outMove(oOpenCount, ocItem, '2026-01-05', '9');
    await valuedMove(oOpenCount, ocItem, '2026-01-20', '10', '2000000');
    await outMove(oOpenCount, ocItem, '2026-02-02', '10');
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '9', 'reversal', $3)",
      [oOpenCount.orgId, ocItem, ocCheapOut],
    );
    const ocPreview = await query<Array<{ itemId: string; bookQuantity: string; averageCost: string | null }>>(
      oOpenCount,
      'finance.stock_count.preview',
      { legalEntityId: oOpenCount.entityId, countDate: '2026-02-10' },
    );
    expect(ocPreview.find((r) => r.itemId === ocItem)).toMatchObject({
      bookQuantity: '9',
      averageCost: '10000',
    });

    // Unvalued manual receipt (+10) + linked prior-period return (+5 @ 100) after exhausted closed month:
    // fold is unpriced (unitCost === null), so stock_count.preview MUST keep averageCost === null (never override
    // with 500/15 = 33.333333) and let the user's typed unitCost apply under both FIFO and moving_average.
    for (const method of ['fifo', 'moving_average'] as const) {
      const oUnp = await org();
      await execute<StockCostingView>(oUnp, 'finance.stock_costing.set', { fiscalYear: 2026, method });
      const uItem = await makeItem(oUnp, `UNP-${method.toUpperCase()}`);
      await valuedMove(oUnp, uItem, '2026-01-02', '5', '500');
      const uOut = await outMove(oUnp, uItem, '2026-01-10', '5');
      const { proposalId: uProp1 } = await askClose(oUnp, '2026-01');
      await approveClose(oUnp, uProp1);

      await rows(
        "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-02-02', '10', 'manual')",
        [oUnp.orgId, uItem],
      );
      await rows(
        "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '5', 'reversal', $3)",
        [oUnp.orgId, uItem, uOut],
      );
      const uPreview = await query<Array<{ itemId: string; bookQuantity: string; averageCost: string | null }>>(
        oUnp,
        'finance.stock_count.preview',
        { legalEntityId: oUnp.entityId, countDate: '2026-02-10' },
      );
      expect(uPreview.find((r) => r.itemId === uItem)).toMatchObject({
        bookQuantity: '15',
        averageCost: null,
      });
    }

    // Return in Month 3 against a closed Month 2 weighted-average period that had both a count shortage
    // and a linked prior-period return honors Month 2's stored snap.unit_cost (70), not in_value/in_qty (130).
    const oCase1 = await org();
    const c1Item = await makeItem(oCase1, 'WAVG-CASE1');
    await valuedMove(oCase1, c1Item, '2026-01-02', '5', '50');
    const c1JanOut = await outMove(oCase1, c1Item, '2026-01-10', '5');
    const { proposalId: c1Prop1 } = await askClose(oCase1, '2026-01');
    await approveClose(oCase1, c1Prop1);

    await valuedMove(oCase1, c1Item, '2026-02-01', '10', '1000');
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-02-05', '5', 'reversal', $3)",
      [oCase1.orgId, c1Item, c1JanOut],
    );
    // Unified weighted-average basis prices the -5 shortage at (1000 + 50) / 15 = 70 (-350),
    // so after issuing 10, Month 2 closes with snap.unit_cost = 70 (while in_value/in_qty = 650/5 = 130).
    const c1Count = await execute<{ id: string }>(oCase1, 'finance.stock_count.create', {
      legalEntityId: oCase1.entityId,
      countDate: '2026-02-10',
      lossNormPercent: '0',
      lines: [{ itemId: c1Item, countedQuantity: '10' }],
    });
    const { proposalId: c1CntProp } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.stock.count_confirm', input: { countId: c1Count.id } },
      { actor: asUser(oCase1.member), orgId: oCase1.orgId, idempotencyKey: randomUUID() },
    );
    await approveClose(oCase1, c1CntProp);
    const c1FebOut = await outMove(oCase1, c1Item, '2026-02-20', '10');
    const { proposalId: c1Prop2 } = await askClose(oCase1, '2026-02');
    await approveClose(oCase1, c1Prop2);

    // Month 3 (2026-03): reverse c1FebOut (10 units) -> must restore exact 700 (10 * 70), not 1300 (10 * 130).
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-03-05', '10', 'reversal', $3)",
      [oCase1.orgId, c1Item, c1FebOut],
    );
    const { proposalId: c1Prop3 } = await askClose(oCase1, '2026-03');
    const c1Closed3 = await approveClose(oCase1, c1Prop3);
    const c1Gl3 = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [oCase1.orgId, c1Closed3.journalEntryId],
    );
    expect(c1Gl3).toEqual([
      { account_code: '156', debit: '700', credit: '0' },
      { account_code: '632', debit: '0', credit: '700' },
    ]);

    // Deep >12-month FIFO return chain (14 consecutive closed months: 2024-11 .. 2025-12 -> 2026-01):
    // verifies termination by strictly-earlier month preserves exact 100,000 FIFO cost with zero cap fallback.
    const oChain = await org();
    for (const fy of [2024, 2025, 2026]) {
      await execute<StockCostingView>(oChain, 'finance.stock_costing.set', { fiscalYear: fy, method: 'fifo' });
    }
    const chItem = await makeItem(oChain, 'FIFO-CHAIN14');
    const chainMonths = [
      '2024-11', '2024-12',
      '2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06',
      '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12',
    ];
    await valuedMove(oChain, chItem, '2024-11-01', '1', '100000');
    await valuedMove(oChain, chItem, '2024-11-02', '1', '500000');
    let prevOut = await outMove(oChain, chItem, '2024-11-10', '1');
    await outMove(oChain, chItem, '2024-11-15', '1');
    const { proposalId: chProp0 } = await askClose(oChain, '2024-11');
    await approveClose(oChain, chProp0);

    for (let idx = 1; idx < chainMonths.length; idx += 1) {
      const m = chainMonths[idx]!;
      await rows(
        'INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, $3, \'1\', \'reversal\', $4)',
        [oChain.orgId, chItem, `${m}-05`, prevOut],
      );
      await valuedMove(oChain, chItem, `${m}-10`, '1', '500000');
      prevOut = await outMove(oChain, chItem, `${m}-15`, '1');
      await outMove(oChain, chItem, `${m}-20`, '1');
      const { proposalId: p } = await askClose(oChain, m);
      await approveClose(oChain, p);
    }

    // Month 15 (2026-01): reverse 2025-12's first outbound move -> must restore exact 100,000 (not 300,000 blended avg).
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-01-05', '1', 'reversal', $3)",
      [oChain.orgId, chItem, prevOut],
    );
    const { proposalId: chPropFinal } = await askClose(oChain, '2026-01');
    const chClosedFinal = await approveClose(oChain, chPropFinal);
    const chGlFinal = await rows<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [oChain.orgId, chClosedFinal.journalEntryId],
    );
    expect(chGlFinal).toEqual([
      { account_code: '156', debit: '100000', credit: '0' },
      { account_code: '632', debit: '0', credit: '100000' },
    ]);
  });

  it('enforces cross-org tenant isolation on legalEntityId', async () => {
    const a = await org();
    const b = await org();
    await expect(query(b, 'finance.stock_costing.get', { legalEntityId: a.entityId, fiscalYear: 2026 })).rejects.toMatchObject({
      code: 'LEGAL_ENTITY_NOT_ALLOWED',
      status: 403,
    });
    await expect(execute(b, 'finance.stock_costing.set', { legalEntityId: a.entityId, fiscalYear: 2026, method: 'fifo' })).rejects.toMatchObject({
      code: 'LEGAL_ENTITY_NOT_ALLOWED',
      status: 403,
    });
  });
});
