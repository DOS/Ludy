// SPDX-License-Identifier: AGPL-3.0-only
// Inter-warehouse stock transfers (#7041, Refs #2525, #2499; Build 14c) on real PostgreSQL 17:
// create draft -> confirm atomically updates both warehouses while preserving entity-wide quantity, COGS, FIFO layers, and zero GL entries;
// refusals (insufficient source stock, same warehouse, closed period, cross-entity warehouse, cancel confirmed, single-move reversal of transfer move);
// paired reversal of confirmed transfer restores balances and refuses double reversal;
// deterministic finance.stock_transfer.suggest_source returns surplus/shortage pairs.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  StockMove,
  StockReportRow,
  StockTransfer,
  StockTransferSuggestSource,
  StockWarehouseListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('stock transfers (#7041)', () => {
  const dbName = `ludy_test_stocktr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@tr.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entityId: string };

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Chuyen Kho ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    const [le] = await rows<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
    return { orgId, owner, admin: adminUser, member, viewer, entityId: le?.id ?? '' };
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
      name: `Hang ${code}`,
      unit: 'cai',
      stockAccount: '156',
      trade: 'goods',
    });

  async function setupTwoWarehouses(o: Org): Promise<{ mainId: string; branchId: string }> {
    const { id: branchId } = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: o.entityId,
      code: 'KHO-CN1',
      name: 'Kho chi nhanh 1',
      address: '123 Le Loi, Q1',
    });
    const list = await query<StockWarehouseListResult>(o, 'finance.stock_warehouse.list', { legalEntityId: o.entityId });
    const mainId = list.defaultWarehouseId;
    if (!mainId) throw new Error('expected default warehouse id');
    return { mainId, branchId };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const bootstrap = new pg.Client({ connectionString: ADMIN });
    await bootstrap.connect();
    try {
      await bootstrap.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await bootstrap.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-pw', ludy_worker: 'test-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const bootstrap = new pg.Client({ connectionString: ADMIN });
      await bootstrap.connect();
      try {
        await bootstrap.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
        await bootstrap.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await bootstrap.end();
      }
    }
  }, 30_000);

  it('creates, confirms, prints, and reverses a transfer without distorting entity-wide stock or posting GL entries', async () => {
    const o = await org();
    const { mainId, branchId } = await setupTwoWarehouses(o);
    const { id: itemId } = await makeItem(o, 'TR01');

    // Switch costing to FIFO so we also verify FIFO costing stays unchanged by internal transfers.
    await execute(o, 'finance.stock_costing.set', { legalEntityId: o.entityId, fiscalYear: 2026, method: 'fifo' });

    // Record 20 units @ 50,000 VND in main warehouse.
    await execute(o, 'finance.stock.opening.record', {
      legalEntityId: o.entityId,
      warehouseId: mainId,
      openingDate: '2026-10-01',
      lines: [{ itemId, quantity: '20', unitCost: '50000' }],
    });

    const beforeGl = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
    const beforeReport = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: '2026-10' });

    // Create draft transfer of 8 units from main -> branch.
    const draft = await execute<{ id: string; transferNo: string }>(
      o,
      'finance.stock_transfer.create',
      {
        legalEntityId: o.entityId,
        transferDate: '2026-10-10',
        fromWarehouseId: mainId,
        toWarehouseId: branchId,
        note: 'Bo sung hang chi nhanh',
        lines: [{ itemId, quantity: '8' }],
      },
      o.member,
    );
    expect(draft.transferNo).toBe('CK-2026-0001');

    // Confirm transfer.
    const confirmed = await execute<{ id: string; moves: number }>(o, 'finance.stock_transfer.confirm', { transferId: draft.id }, o.member);
    expect(confirmed.moves).toBe(2);

    // Zero GL entries created.
    const afterGl = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
    expect(afterGl[0]?.n).toBe(beforeGl[0]?.n);

    // Per-warehouse reports reflect exact -8 and +8; entity-wide total and closing value are unchanged.
    const entityReport = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: '2026-10' });
    const mainReport = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: '2026-10', warehouseId: mainId });
    const branchReport = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: '2026-10', warehouseId: branchId });

    expect(entityReport[0]?.closingQuantity).toBe(beforeReport[0]?.closingQuantity);
    expect(entityReport[0]?.closingValue).toBe(beforeReport[0]?.closingValue);
    expect(mainReport[0]?.closingQuantity).toBe('12');
    expect(branchReport[0]?.closingQuantity).toBe('8');

    // Detail payload has slip metadata.
    const detail = await query<StockTransfer>(o, 'finance.stock_transfer.get', { transferId: draft.id }, o.viewer);
    expect(detail.status).toBe('confirmed');
    expect(detail.reversed).toBe(false);
    expect(detail.lines).toHaveLength(1);
    expect(detail.fromWarehouseId).toBe(mainId);
    expect(detail.toWarehouseId).toBe(branchId);

    // Cancelling a confirmed transfer is refused.
    await expect(execute(o, 'finance.stock_transfer.cancel', { transferId: draft.id })).rejects.toMatchObject({
      code: 'STOCK_TRANSFER_NOT_DRAFT',
      status: 409,
    });

    // Single-move reversal of a transfer move is refused.
    const moves = await query<StockMove[]>(o, 'finance.stock_move.list', { itemId });
    const transferMove = moves.find((m) => m.source === 'transfer');
    expect(transferMove).toBeDefined();
    await expect(
      execute(o, 'finance.stock_move.reverse', { moveId: transferMove!.id, reason: 'Try single reverse' }),
    ).rejects.toMatchObject({
      code: 'STOCK_MOVE_TRANSFER_USE_REVERSE',
      status: 409,
    });

    // Paired reversal by admin restores both warehouses and refuses double reversal.
    const rev = await execute<{ id: string; moves: number }>(
      o,
      'finance.stock_transfer.reverse',
      { transferId: draft.id, reason: 'Nhap nham so luong' },
      o.admin,
    );
    expect(rev.moves).toBe(2);

    const afterRevMoves = await query<StockMove[]>(o, 'finance.stock_move.list', { itemId });
    const revMove = afterRevMoves.find((m) => m.source === 'reversal');
    expect(revMove).toBeDefined();
    const revMonth = revMove!.date.slice(0, 7);

    const afterRevEntity = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: revMonth });
    const afterRevMain = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: revMonth, warehouseId: mainId });
    const afterRevBranch = await query<StockReportRow[]>(o, 'finance.stock.report', { legalEntityId: o.entityId, month: revMonth, warehouseId: branchId });
    expect(afterRevEntity[0]?.closingQuantity).toBe(beforeReport[0]?.closingQuantity);
    expect(afterRevEntity[0]?.closingValue).toBe(beforeReport[0]?.closingValue);
    expect(afterRevEntity[0]?.outValue).toBe('0');
    expect(afterRevMain[0]?.closingQuantity).toBe('20');
    expect(afterRevBranch[0]?.closingQuantity).toBe('0');

    await expect(
      execute(o, 'finance.stock_transfer.reverse', { transferId: draft.id, reason: 'Double reverse' }, o.admin),
    ).rejects.toMatchObject({
      code: 'STOCK_TRANSFER_ALREADY_REVERSED',
      status: 409,
    });
  });

  it('refuses insufficient source stock, same warehouse, closed period, and cross-entity warehouse, and computes suggest_source', async () => {
    const o = await org();
    const { mainId, branchId } = await setupTwoWarehouses(o);
    const { id: itemId } = await makeItem(o, 'TR02');

    await execute(o, 'finance.stock.opening.record', {
      legalEntityId: o.entityId,
      warehouseId: mainId,
      openingDate: '2026-10-01',
      lines: [{ itemId, quantity: '20', unitCost: '10000' }],
    });

    // Same warehouse refused.
    await expect(
      execute(o, 'finance.stock_transfer.create', {
        legalEntityId: o.entityId,
        transferDate: '2026-10-05',
        fromWarehouseId: mainId,
        toWarehouseId: mainId,
        lines: [{ itemId, quantity: '5' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_TRANSFER_SAME_WAREHOUSE', status: 422 });

    // Insufficient source stock refused on confirm.
    const overDraft = await execute<{ id: string }>(o, 'finance.stock_transfer.create', {
      legalEntityId: o.entityId,
      transferDate: '2026-10-05',
      fromWarehouseId: mainId,
      toWarehouseId: branchId,
      lines: [{ itemId, quantity: '25' }],
    });
    await expect(execute(o, 'finance.stock_transfer.confirm', { transferId: overDraft.id })).rejects.toMatchObject({
      code: 'STOCK_TRANSFER_INSUFFICIENT_STOCK',
      status: 409,
    });
    // Draft can be cancelled cleanly.
    await execute(o, 'finance.stock_transfer.cancel', { transferId: overDraft.id });

    // Cross-entity warehouse refused (always include created_by on 2nd legal_entity INSERT).
    const [otherLe] = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by) VALUES ($1, 'Phap nhan khac', false, $2) RETURNING id::text AS id",
      [o.orgId, o.owner],
    );
    const { id: otherWh } = await execute<{ id: string }>(o, 'finance.stock_warehouse.save', {
      legalEntityId: otherLe!.id,
      code: 'KHO-OTHER',
      name: 'Kho phap nhan 2',
    });
    await expect(
      execute(o, 'finance.stock_transfer.create', {
        legalEntityId: o.entityId,
        transferDate: '2026-10-05',
        fromWarehouseId: mainId,
        toWarehouseId: otherWh,
        lines: [{ itemId, quantity: '5' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_WAREHOUSE_ENTITY_MISMATCH', status: 422 });

    // Closed stock period refuses creating a transfer dated in that closed month.
    await rows(
      "INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost, closed_by) VALUES ($1, $2, '2026-09-01', 0, $3)",
      [o.orgId, o.entityId, o.owner],
    );
    await expect(
      execute(o, 'finance.stock_transfer.create', {
        legalEntityId: o.entityId,
        transferDate: '2026-09-15',
        fromWarehouseId: mainId,
        toWarehouseId: branchId,
        lines: [{ itemId, quantity: '5' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_TRANSFER_CLOSED', status: 409 });

    // Deterministic suggest_source pairs surplus main (20) with empty branch (0) -> move 10.
    const suggested = await query<StockTransferSuggestSource>(o, 'finance.stock_transfer.suggest_source', { legalEntityId: o.entityId });
    expect(suggested.activeWarehouseCount).toBe(2);
    expect(suggested.suggestions).toHaveLength(1);
    expect(suggested.suggestions[0]).toMatchObject({
      itemId,
      fromWarehouseId: mainId,
      toWarehouseId: branchId,
      fromOnHand: '20',
      toOnHand: '0',
      suggestedQuantity: '10',
    });
  });
});
