// SPDX-License-Identifier: AGPL-3.0-only
// Multiple warehouses and per-warehouse stock reports (#7040, Refs #2525, #2499; Build 14b) on real PostgreSQL 17:
// 1-warehouse zero-setup + legacy NULL resolution, warehouse CRUD (auto-seed KHO-CHINH, duplicate code 409, rename,
// switch default, refuse deactivating default or warehouse with stock, allow deactivating empty non-default),
// per-warehouse opening stock, per-warehouse assign/count/report/card/move list summing to entity-wide totals,
// per-warehouse byWarehouse context in stock.low / reorder_source, and cross-entity warehouse rejection.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  StockCard,
  StockCountPreviewRow,
  StockLowItem,
  StockMove,
  StockReportRow,
  StockWarehouseListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type ReorderSource } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('stock warehouses (#7040)', () => {
  const dbName = `ludy_test_stockwh_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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

  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@wh.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entityId: string; supplierId: string };
  let invoiceSeq = 0;

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Kho Hàng ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    const [le] = await rows<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
    const [supplier] = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'NCC Kho', 'organization') RETURNING id::text AS id",
      [orgId],
    );
    return { orgId, owner, admin: adminUser, member, viewer, entityId: le?.id ?? '', supplierId: supplier?.id ?? '' };
  }

  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asMfa(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  const makeItem = (o: Org, code: string) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: o.entityId,
      code,
      name: `Hàng ${code}`,
      unit: 'cái',
      stockAccount: '156',
      trade: 'goods',
    }).then((r) => r.id);

  const seedUnassignedPurchaseDoc = (o: Org, date: string, quantity: string, amount: string, description = 'Hàng chưa gán') =>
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
           VALUES ($1, $2, $3, 1, $4, 'cái', $5, $6, '156')`,
          [o.orgId, o.entityId, docId, description, quantity, amount],
        );
        await c.query('COMMIT');
        return docId;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

  const seedSaleDocMove = (o: Org, itemId: string, date: string, quantity: string, warehouseId: string | null) =>
    admin(async (c) => {
      invoiceSeq += 1;
      const invNo = String(invoiceSeq).padStart(6, '0');
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const { rows: docs } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'BB', $4, $5, 100000, 0, 100000, 'sale') RETURNING id::text AS id`,
          [o.orgId, o.entityId, o.supplierId, invNo, date],
        );
        const docId = docs[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, unit, quantity, amount, credit_account)
           VALUES ($1, $2, $3, 1, 'Hàng bán', 'cái', $4, 100000, '5111')`,
          [o.orgId, o.entityId, docId, quantity],
        );
        const { rows: moves } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, warehouse_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1, $2, $3, $4, $5, $6, 'document_line', $7, 1, 1) RETURNING id::text AS id`,
          [o.orgId, o.entityId, itemId, warehouseId, date, `-${quantity}`, docId],
        );
        await c.query('COMMIT');
        return moves[0]?.id as string;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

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
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 30_000);

  it('supports 1-warehouse zero-setup, CRUD, default switching, and deactivation guards', async () => {
    const o = await org();
    const itemId = await makeItem(o, 'SP01');

    // Read-only list before any write returns a single virtual default warehouse and writes nothing to DB.
    const initial = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId }, o.viewer);
    expect(initial.defaultWarehouseId).toBeNull();
    expect(initial.warehouses).toHaveLength(1);
    expect(initial.warehouses[0]).toMatchObject({
      id: null,
      code: 'KHO-CHINH',
      name: 'Kho chính',
      isDefault: true,
      active: true,
      persisted: false,
    });
    const dbCount = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.stock_warehouse WHERE org_id = $1', [o.orgId]);
    expect(dbCount[0]?.n).toBe('0');

    // Member cannot create a warehouse.
    await expect(
      execute(o, 'finance.stock_warehouse.save', { legalEntityId: o.entityId, code: 'KHO-2', name: 'Kho 2' }, o.member),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owner creates 2nd warehouse: auto-seeds KHO-CHINH as default.
    const wh2 = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: o.entityId,
      code: 'KHO-2',
      name: 'Kho Quận 7',
      address: 'Quận 7, TP.HCM',
    });
    const listed = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId });
    expect(listed.warehouses).toHaveLength(2);
    const defaultWh = listed.warehouses.find((w) => w.isDefault);
    expect(defaultWh?.code).toBe('KHO-CHINH');
    expect(defaultWh?.persisted).toBe(true);
    const defaultId = defaultWh?.id as string;
    expect(listed.defaultWarehouseId).toBe(defaultId);

    // Case-insensitive duplicate code returns 409.
    await expect(
      execute(o, 'finance.stock_warehouse.save', { legalEntityId: o.entityId, code: 'kho-2', name: 'Trùng mã' }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_CODE_EXISTS', status: 409 });

    // Rename wh2.
    await execute(o, 'finance.stock_warehouse.save', {
      warehouseId: wh2.id,
      code: 'KHO-Q7',
      name: 'Kho chi nhánh Q7',
      address: 'Nguyễn Thị Thập, Q7',
    });
    const afterRename = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId });
    expect(afterRename.warehouses.find((w) => w.id === wh2.id)).toMatchObject({
      code: 'KHO-Q7',
      name: 'Kho chi nhánh Q7',
      address: 'Nguyễn Thị Thập, Q7',
    });

    // Cannot deactivate default warehouse.
    await expect(
      execute(o, 'finance.stock_warehouse.set_active', { warehouseId: defaultId, active: false }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_DEFAULT_PROTECTED', status: 409 });

    // Put stock into wh2, then try to deactivate wh2 -> refused with STOCK_WAREHOUSE_HAS_STOCK.
    const doc = await seedUnassignedPurchaseDoc(o, '2026-06-05', '10', '1000000', 'Mua vào Q7');
    await execute(o, 'finance.stock.assign', { documentId: doc, lineNo: 1, itemId, factor: '1', teach: false, warehouseId: wh2.id });
    await expect(
      execute(o, 'finance.stock_warehouse.set_active', { warehouseId: wh2.id, active: false }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_HAS_STOCK', status: 409 });

    // Switch default to wh2, then back to defaultId.
    await execute(o, 'finance.stock_warehouse.set_default', { warehouseId: wh2.id });
    const switched = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId });
    expect(switched.defaultWarehouseId).toBe(wh2.id);
    await execute(o, 'finance.stock_warehouse.set_default', { warehouseId: defaultId });

    // Create an empty 3rd warehouse, deactivate it, then verify setting inactive warehouse as default is refused.
    const wh3 = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: o.entityId,
      code: 'KHO-3',
      name: 'Kho tạm',
    });
    const deactivated = await execute<{ active: boolean }>(o, 'finance.stock_warehouse.set_active', { warehouseId: wh3.id, active: false });
    expect(deactivated.active).toBe(false);
    await expect(
      execute(o, 'finance.stock_warehouse.set_default', { warehouseId: wh3.id }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_INACTIVE', status: 409 });
  });

  it('tracks per-warehouse opening stock, assign, counts, report, card, move list, and low-stock byWarehouse', async () => {
    const o = await org();
    const itemId = await makeItem(o, 'SP02');

    // Legacy move with warehouse_id IS NULL (before any warehouse was created).
    const docLegacy = await seedUnassignedPurchaseDoc(o, '2026-05-10', '20', '2000000', 'Nhập cũ');
    await execute(o, 'finance.stock.assign', { documentId: docLegacy, lineNo: 1, itemId, factor: '1', teach: false });

    // Create 2nd warehouse (auto-seeds KHO-CHINH).
    const wh2 = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: o.entityId,
      code: 'KHO-HN',
      name: 'Kho Hà Nội',
    });
    const whList = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId });
    const defaultId = whList.defaultWarehouseId as string;

    // Opening stock on default warehouse is refused because legacy NULL move belongs to default warehouse.
    await expect(
      execute(o, 'finance.stock.opening.record', {
        legalEntityId: o.entityId,
        warehouseId: defaultId,
        openingDate: '2026-05-01',
        lines: [{ itemId, quantity: '5', unitCost: '100000' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_OPENING_ITEM_HAS_MOVES', status: 409 });

    // Opening stock on 2nd warehouse succeeds for the same item!
    const openingWh2 = await execute<{ items: number; totalValue: string }>(o, 'finance.stock.opening.record', {
      legalEntityId: o.entityId,
      warehouseId: wh2.id,
      openingDate: '2026-05-01',
      lines: [{ itemId, quantity: '15', unitCost: '100000' }],
    });
    expect(openingWh2.items).toBe(1);
    expect(openingWh2.totalValue).toBe('1500000');

    // Assign a purchase to wh2 in June and sell from default warehouse in June.
    const docWh2 = await seedUnassignedPurchaseDoc(o, '2026-06-02', '10', '1000000', 'Nhập HN');
    await execute(o, 'finance.stock.assign', { documentId: docWh2, lineNo: 1, itemId, factor: '1', teach: false, warehouseId: wh2.id });
    await seedSaleDocMove(o, itemId, '2026-06-10', '6', defaultId);

    // Report entity-wide vs per-warehouse: per-warehouse quantities sum identically to entity-wide totals.
    const reportAll = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-06', legalEntityId: o.entityId });
    const reportDef = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-06', legalEntityId: o.entityId, warehouseId: defaultId });
    const reportWh2 = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-06', legalEntityId: o.entityId, warehouseId: wh2.id });
    expect(reportAll[0]).toMatchObject({ openingQuantity: '35', inQuantity: '10', outQuantity: '6', closingQuantity: '39' });
    expect(reportDef[0]).toMatchObject({ openingQuantity: '20', inQuantity: '0', outQuantity: '6', closingQuantity: '14' });
    expect(reportWh2[0]).toMatchObject({ openingQuantity: '15', inQuantity: '10', outQuantity: '0', closingQuantity: '25' });

    // Stock card & move list per warehouse.
    const cardDef = await query<StockCard>(o, 'finance.stock.card', { itemId, month: '2026-06', warehouseId: defaultId });
    expect(cardDef.openingQuantity).toBe('20');
    expect(cardDef.closingQuantity).toBe('14');
    expect(cardDef.moves).toHaveLength(1);

    const cardWh2 = await query<StockCard>(o, 'finance.stock.card', { itemId, month: '2026-06', warehouseId: wh2.id });
    expect(cardWh2.openingQuantity).toBe('15');
    expect(cardWh2.closingQuantity).toBe('25');
    expect(cardWh2.moves).toHaveLength(1);

    const movesDef = await query<StockMove[]>(o, 'finance.stock_move.list', { itemId, warehouseId: defaultId });
    expect(movesDef).toHaveLength(2);
    const movesWh2 = await query<StockMove[]>(o, 'finance.stock_move.list', { itemId, warehouseId: wh2.id });
    expect(movesWh2).toHaveLength(2);

    // Per-warehouse stock count preview and confirm_empty.
    const previewWh2 = await query<StockCountPreviewRow[]>(o, 'finance.stock_count.preview', {
      countDate: '2026-06-15',
      legalEntityId: o.entityId,
      warehouseId: wh2.id,
    });
    expect(previewWh2[0]?.bookQuantity).toBe('25');
    const countWh2 = await execute<{ id: string }>(o, 'finance.stock_count.create', {
      legalEntityId: o.entityId,
      warehouseId: wh2.id,
      countDate: '2026-06-15',
      lossNormPercent: '0',
      lines: [{ itemId, countedQuantity: '25' }],
    });
    await execute(o, 'finance.stock_count.confirm_empty', { countId: countWh2.id });

    // Low-stock & reorder_source include deterministic byWarehouse when > 1 active warehouse.
    const today = (await rows<{ d: string }>("SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS d"))[0]?.d as string;
    await seedSaleDocMove(o, itemId, today, '38', defaultId);
    const low = await query<StockLowItem[]>(o, 'finance.stock.low', { legalEntityId: o.entityId, leadDays: 14 });
    expect(low).toHaveLength(1);
    expect(low[0]?.byWarehouse).toEqual([
      { warehouseId: defaultId, code: 'KHO-CHINH', name: 'Kho chính', onHand: '-24' },
      { warehouseId: wh2.id, code: 'KHO-HN', name: 'Kho Hà Nội', onHand: '25' },
    ]);

    const reorder = await query<ReorderSource>(o, 'finance.stock.reorder_source', {
      legalEntityId: o.entityId,
      items: [{ itemId, quantity: '50' }],
      lang: 'vi',
    });
    expect(reorder.items[0]?.byWarehouse).toHaveLength(2);
  });

  it('rejects cross-entity warehouse references', async () => {
    const o = await org();
    const [le2] = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by) VALUES ($1, 'Chi nhánh 2', 'company', false, $2) RETURNING id::text AS id",
      [o.orgId, o.owner],
    );
    const entity2Id = le2?.id as string;
    const whLe2 = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: entity2Id,
      code: 'KHO-CN2',
      name: 'Kho chi nhánh 2',
    });
    const itemLe1 = await makeItem(o, 'SP-E1');
    const docLe1 = await seedUnassignedPurchaseDoc(o, '2026-06-05', '5', '500000', 'Mua E1');

    await expect(
      execute(o, 'finance.stock.assign', {
        documentId: docLe1,
        lineNo: 1,
        itemId: itemLe1,
        factor: '1',
        teach: false,
        warehouseId: whLe2.id,
      }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_ENTITY_MISMATCH', status: 422 });

    await expect(
      query(o, 'finance.stock.report', { month: '2026-06', legalEntityId: o.entityId, warehouseId: whLe2.id }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_ENTITY_MISMATCH', status: 422 });
  });
});
