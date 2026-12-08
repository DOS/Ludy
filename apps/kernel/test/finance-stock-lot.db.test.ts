// SPDX-License-Identifier: AGPL-3.0-only
// Optional lot and expiry tracking, FEFO, and expiry warnings (#7042, Refs #2525, #2499; Build 14d) on real PostgreSQL 17:
// - track_lots defaults to false (zero friction); enabling track_lots locks once lot moves exist;
// - lot CRUD, duplicate code refusal, invalid date refusal, fixed code refusal;
// - stock_move_lot_guard enforces lot_id required for tracked items and forbidden for untracked items;
// - FEFO plan orders earliest-expiring non-expired lots first, excludes expired lots by default, and scopes per warehouse;
// - expiring lots query + expiryWarnDays setting preserving leadDays;
// - inter-warehouse transfers carry and reverse lot_id cleanly;
// - cross-org and cross-item lot_id references rejected by composite FK and RLS.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  StockItem,
  StockLot,
  StockLotExpiringResult,
  StockLotFefoPlan,
  StockMove,
  StockSetting,
  StockTransfer,
  StockWarehouseListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('stock lots, FEFO, and expiry warnings (#7042)', () => {
  const dbName = `ludy_test_stocklot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@lot.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entityId: string };

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Lo Han ${randomUUID().slice(0, 6)}`);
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

  const makeItem = (o: Org, code: string, trackLots?: boolean) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: o.entityId,
      code,
      name: `Hang ${code}`,
      unit: 'hop',
      stockAccount: '156',
      trade: 'goods',
      ...(trackLots !== undefined ? { trackLots } : {}),
    });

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
    const appPassword = `app_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: appPassword });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPassword;
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const bootstrap = new pg.Client({ connectionString: ADMIN });
    await bootstrap.connect();
    try {
      await bootstrap.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await bootstrap.end();
    }
  });

  it('defaults track_lots to false with zero friction, and locks track_lots once lot moves exist', async () => {
    const o = await org();
    const { id: plainItemId } = await makeItem(o, 'PLAIN-1');
    const items = await query<StockItem[]>(o, 'finance.stock_item.list', { legalEntityId: o.entityId });
    expect(items.find((i) => i.id === plainItemId)?.trackLots).toBe(false);

    // Manual move without lot works seamlessly for untracked item.
    const move = await execute<{ id: string }>(o, 'finance.stock_move.record', {
      itemId: plainItemId,
      date: '2026-10-01',
      quantity: '10',
    });
    expect(move.id).toBeTruthy();

    // Creating a lot for an untracked item is refused.
    await expect(
      execute(o, 'finance.stock_lot.save', { itemId: plainItemId, lotCode: 'LO-01' }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_NOT_TRACKED' });

    // Enable track_lots on a new item, create a lot, record a move, then refuse turning track_lots off.
    const { id: trackedItemId } = await makeItem(o, 'LOT-1', true);
    const { id: lotId } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId: trackedItemId,
      lotCode: 'LO-2026-01',
      manufactureDate: '2026-09-01',
      expiryDate: '2026-11-01',
      note: 'First batch',
    });

    // Moving a lot-tracked item without lotId is refused.
    await expect(
      execute(o, 'finance.stock_move.record', { itemId: trackedItemId, date: '2026-10-01', quantity: '5' }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_REQUIRED' });

    // Duplicate lot code (case-insensitive) and invalid dates are refused.
    await expect(
      execute(o, 'finance.stock_lot.save', { itemId: trackedItemId, lotCode: 'lo-2026-01' }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_CODE_EXISTS' });
    await expect(
      execute(o, 'finance.stock_lot.save', {
        itemId: trackedItemId,
        lotCode: 'LO-BAD',
        manufactureDate: '2026-11-01',
        expiryDate: '2026-10-01',
      }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_DATES_INVALID' });

    // Recording a move with lotId succeeds and locks track_lots.
    const { id: moveId } = await execute<{ id: string }>(o, 'finance.stock_move.record', {
      itemId: trackedItemId,
      date: '2026-10-01',
      quantity: '8',
      lotId,
    });
    await expect(
      execute(o, 'finance.stock_item.save', {
        itemId: trackedItemId,
        legalEntityId: o.entityId,
        code: 'LOT-1',
        name: 'Hang LOT-1',
        unit: 'hop',
        stockAccount: '156',
        trade: 'goods',
        trackLots: false,
      }),
    ).rejects.toMatchObject({ code: 'STOCK_ITEM_TRACK_LOTS_LOCKED' });

    // Reversing a lot move copies lot_id cleanly.
    const { id: revId } = await execute<{ id: string }>(o, 'finance.stock_move.reverse', {
      moveId,
      reason: 'Nhap nham so luong',
    });
    const moves = await query<StockMove[]>(o, 'finance.stock_move.list', { itemId: trackedItemId });
    expect(moves.find((m) => m.id === revId)?.lotId).toBe(lotId);
  });

  it('computes FEFO plan excluding expired lots, flags expiring lots, and preserves leadDays on setting update', async () => {
    const o = await org();
    const { id: itemId } = await makeItem(o, 'MILK-1', true);
    const { id: expiredLot } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId,
      lotCode: 'EXP-01',
      expiryDate: '2026-09-25',
    });
    const { id: soonLot } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId,
      lotCode: 'SOON-01',
      expiryDate: '2026-10-15',
    });
    const { id: laterLot } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId,
      lotCode: 'LATER-01',
      expiryDate: '2026-12-20',
    });

    await execute(o, 'finance.stock_move.record', { itemId, date: '2026-09-01', quantity: '4', lotId: expiredLot });
    await execute(o, 'finance.stock_move.record', { itemId, date: '2026-09-10', quantity: '6', lotId: soonLot });
    await execute(o, 'finance.stock_move.record', { itemId, date: '2026-09-15', quantity: '10', lotId: laterLot });

    const lots = await query<StockLot[]>(o, 'finance.stock_lot.list', { itemId });
    expect(lots.map((l) => [l.lotCode, l.onHand])).toEqual([
      ['EXP-01', '4'],
      ['SOON-01', '6'],
      ['LATER-01', '10'],
    ]);

    const fefo = await query<StockLotFefoPlan>(o, 'finance.stock_lot.fefo_plan', {
      itemId,
      quantity: '9',
      asOfDate: '2026-10-01',
    });
    expect(fefo.shortfall).toBe('0');
    expect(fefo.allocations.map((a) => [a.lotCode, a.allocated])).toEqual([
      ['SOON-01', '6'],
      ['LATER-01', '3'],
    ]);
    expect(fefo.expiredLots.map((e) => [e.lotCode, e.available])).toEqual([['EXP-01', '4']]);

    // Expiring query with default 30-day window includes EXP-01 (expired) and SOON-01 (14d left), not LATER-01.
    const exp = await query<StockLotExpiringResult>(o, 'finance.stock_lot.expiring', {
      legalEntityId: o.entityId,
      asOfDate: '2026-10-01',
    });
    expect(exp.warnDays).toBe(30);
    expect(exp.expiredCount).toBe(1);
    expect(exp.expiringCount).toBe(1);
    expect(exp.lots.map((l) => [l.lotCode, l.status, l.daysLeft])).toEqual([
      ['EXP-01', 'expired', -6],
      ['SOON-01', 'expiring', 14],
    ]);

    // Updating expiryWarnDays preserves leadDays, and updating leadDays preserves expiryWarnDays.
    const s1 = await execute<StockSetting>(o, 'finance.stock_setting.set', { leadDays: 10 });
    expect(s1).toEqual({ leadDays: 10, expiryWarnDays: 30 });
    const s2 = await execute<StockSetting>(o, 'finance.stock_setting.set', { expiryWarnDays: 7 });
    expect(s2).toEqual({ leadDays: 10, expiryWarnDays: 7 });
    const expShort = await query<StockLotExpiringResult>(o, 'finance.stock_lot.expiring', {
      legalEntityId: o.entityId,
      asOfDate: '2026-10-01',
    });
    expect(expShort.warnDays).toBe(7);
    expect(expShort.expiredCount).toBe(1);
    expect(expShort.expiringCount).toBe(0);
  });

  it('carries lot_id across inter-warehouse transfers and enforces cross-item and cross-org isolation', async () => {
    const a = await org();
    const b = await org();

    const { id: branchId } = await execute<{ id: string }>(a, 'finance.stock_warehouse.save', {
      legalEntityId: a.entityId,
      code: 'KHO-CN1',
      name: 'Kho chi nhanh 1',
    });
    const whList = await query<StockWarehouseListResult>(a, 'finance.stock_warehouse.list', { legalEntityId: a.entityId });
    const mainId = whList.defaultWarehouseId as string;

    const { id: itemA1 } = await makeItem(a, 'TR-LOT-1', true);
    const { id: itemA2 } = await makeItem(a, 'TR-LOT-2', true);
    const { id: lotA1 } = await execute<{ id: string }>(a, 'finance.stock_lot.save', {
      itemId: itemA1,
      lotCode: 'L-A1',
      expiryDate: '2026-12-01',
    });
    const { id: lotA2 } = await execute<{ id: string }>(a, 'finance.stock_lot.save', {
      itemId: itemA2,
      lotCode: 'L-A2',
      expiryDate: '2026-12-01',
    });

    // Cross-item lot reference is rejected.
    await expect(
      execute(a, 'finance.stock_move.record', { itemId: itemA1, date: '2026-10-01', quantity: '5', warehouseId: mainId, lotId: lotA2 }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_ITEM_MISMATCH' });

    // Cross-org lot reference is rejected (RLS hides org A's lot from org B).
    const { id: itemB1 } = await makeItem(b, 'B-LOT-1', true);
    await expect(
      execute(b, 'finance.stock_move.record', { itemId: itemB1, date: '2026-10-01', quantity: '5', lotId: lotA1 }),
    ).rejects.toMatchObject({ code: 'STOCK_LOT_NOT_FOUND' });

    // Stock main warehouse, transfer 4 units of lotA1 to branch, verify per-warehouse lot balances, then reverse.
    await execute(a, 'finance.stock_move.record', { itemId: itemA1, date: '2026-10-01', quantity: '10', warehouseId: mainId, lotId: lotA1 });
    const draft = await execute<{ id: string; transferNo: string }>(a, 'finance.stock_transfer.create', {
      legalEntityId: a.entityId,
      transferDate: '2026-10-02',
      fromWarehouseId: mainId,
      toWarehouseId: branchId,
      lines: [{ itemId: itemA1, quantity: '4', lotId: lotA1 }],
    });
    await execute(a, 'finance.stock_transfer.confirm', { transferId: draft.id });

    const transfer = await query<StockTransfer>(a, 'finance.stock_transfer.get', { transferId: draft.id });
    expect(transfer.lines[0]?.lotId).toBe(lotA1);
    expect(transfer.lines[0]?.lotCode).toBe('L-A1');

    const mainLots = await query<StockLot[]>(a, 'finance.stock_lot.list', { itemId: itemA1, warehouseId: mainId });
    const branchLots = await query<StockLot[]>(a, 'finance.stock_lot.list', { itemId: itemA1, warehouseId: branchId });
    expect(mainLots[0]?.onHand).toBe('6');
    expect(branchLots[0]?.onHand).toBe('4');

    await execute(a, 'finance.stock_transfer.reverse', { transferId: draft.id, reason: 'Chuyen nham lo' });
    const mainAfter = await query<StockLot[]>(a, 'finance.stock_lot.list', { itemId: itemA1, warehouseId: mainId });
    const branchAfter = await query<StockLot[]>(a, 'finance.stock_lot.list', { itemId: itemA1, warehouseId: branchId });
    expect(mainAfter[0]?.onHand).toBe('10');
    expect(branchAfter[0]?.onHand).toBe('0');
  });

  it('scopes stock counts per lot for both confirm_empty and proposal adjustment confirmation', async () => {
    const o = await org();
    const { id: itemId } = await makeItem(o, 'CNT-LOT-1', true);
    const { id: lot1 } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId,
      lotCode: 'CNT-L1',
      expiryDate: '2026-12-01',
    });
    const { id: lot2 } = await execute<{ id: string }>(o, 'finance.stock_lot.save', {
      itemId,
      lotCode: 'CNT-L2',
      expiryDate: '2027-01-15',
    });

    await execute(o, 'finance.stock_move.record', { itemId, date: '2026-10-01', quantity: '5', lotId: lot1 });
    await execute(o, 'finance.stock_move.record', { itemId, date: '2026-10-01', quantity: '8', lotId: lot2 });

    // 1. Both lots match books -> confirm_empty succeeds.
    const { id: emptyCountId } = await execute<{ id: string }>(
      o,
      'finance.stock_count.create',
      {
        legalEntityId: o.entityId,
        countDate: '2026-10-02',
        lossNormPercent: '0',
        lines: [
          { itemId, lotId: lot1, countedQuantity: '5' },
          { itemId, lotId: lot2, countedQuantity: '8' },
        ],
      },
      o.member,
    );
    await expect(execute(o, 'finance.stock_count.confirm_empty', { countId: emptyCountId }, o.member)).resolves.toEqual({
      id: emptyCountId,
    });

    // 2. One lot has a shortage (-2), the other matches books (0) -> confirm via proposal adjusts only lot1.
    const { id: diffCountId } = await execute<{ id: string }>(
      o,
      'finance.stock_count.create',
      {
        legalEntityId: o.entityId,
        countDate: '2026-10-03',
        lossNormPercent: '0',
        lines: [
          { itemId, lotId: lot1, countedQuantity: '3', unitCost: '10000' },
          { itemId, lotId: lot2, countedQuantity: '8', unitCost: '10000' },
        ],
      },
      o.member,
    );
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.stock.count_confirm', input: { countId: diffCountId } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const lotsAfter = await query<StockLot[]>(o, 'finance.stock_lot.list', { itemId });
    expect(lotsAfter.find((l) => l.id === lot1)?.onHand).toBe('3');
    expect(lotsAfter.find((l) => l.id === lot2)?.onHand).toBe('8');
  });
});
