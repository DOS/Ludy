// SPDX-License-Identifier: AGPL-3.0-only
// Opening stock on hand when the books begin (#6762) on a real PostgreSQL 17:
// - finance.stock.opening.record (R2, owners and admins, human user only, audited) writes manual opening stock moves
//   with ZERO journal entries, allowed once per legal entity before any other stock move exists for those items.
// - Subsequent stock counts see the exact opening quantity and unit cost, producing zero false surplus.
// - Duplicate opening for the same entity, items with prior moves, and reversals of opening moves are refused at both
//   command and database trigger levels.
// - finance.stock.opening.check compares opening stock value per stock account against the entity's opening balance
//   entry (non-blocking difference).
// - Strict org_id + legal_entity_id scoping: cross-org and cross-entity items are rejected, while separate legal
//   entities in the same org can each record their own opening stock.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { StockOpeningCheck, StockOpeningRecordResult, StockReportRow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('opening stock on hand (#6762)', () => {
  const dbName = `ludy_test_stockopen_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@open.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Tồn đầu kỳ ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    return { orgId, owner, admin: adminUser, member, viewer };
  }

  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asMfa(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  const makeItem = (o: Org, code: string, legalEntityId: string | null = null) =>
    execute<{ id: string }>(
      o,
      'finance.stock_item.save',
      { itemId: null, legalEntityId, code, name: `Hàng ${code}`, unit: 'cái', stockAccount: '156', trade: 'goods' },
      o.owner,
    ).then((r) => r.id);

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

  it('records opening stock with zero journal entries and prevents false surplus on the first stock count', async () => {
    const o = await org();
    const itemA = await makeItem(o, 'SP-A');
    const itemB = await makeItem(o, 'SP-B');

    const result = await execute<StockOpeningRecordResult>(o, 'finance.stock.opening.record', {
      openingDate: '2026-01-01',
      lines: [
        { itemId: itemA, quantity: '100', unitCost: '500000' },
        { itemId: itemB, quantity: '50', unitCost: '1000000' },
      ],
    });
    expect(result).toMatchObject({
      openingDate: '2026-01-01',
      items: 2,
      totalValue: '100000000',
    });

    // Zero journal entries posted.
    const entries = await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
    expect(entries[0]?.n).toBe(0);

    // Moves are manual, is_opening = true, carrying their opening value.
    const dbMoves = await rows<{ item_id: string; source_type: string; is_opening: boolean; quantity: string; amount: string }>(
      'SELECT item_id::text, source_type, is_opening, quantity::text, amount::text FROM ludy_finance.stock_move WHERE org_id = $1 ORDER BY item_id',
      [o.orgId],
    );
    expect(dbMoves).toHaveLength(2);
    for (const m of dbMoves) {
      expect(m.source_type).toBe('manual');
      expect(m.is_opening).toBe(true);
    }

    // Report sees exact quantity, value, and weighted-average unit cost.
    const report = await query<StockReportRow[]>(o, 'finance.stock.report', { month: '2026-01' });
    const rowA = report.find((r) => r.itemId === itemA);
    const rowB = report.find((r) => r.itemId === itemB);
    expect(rowA).toMatchObject({ closingQuantity: '100', closingValue: '50000000', unitCost: '500000' });
    expect(rowB).toMatchObject({ closingQuantity: '50', closingValue: '50000000', unitCost: '1000000' });

    // First stock count matching the opening quantities sees zero difference and confirms empty with zero false surplus.
    const count = await execute<{ id: string }>(
      o,
      'finance.stock_count.create',
      {
        countDate: '2026-01-15',
        lossNormPercent: '0',
        lines: [
          { itemId: itemA, countedQuantity: '100' },
          { itemId: itemB, countedQuantity: '50' },
        ],
      },
      o.member,
    );
    await expect(execute(o, 'finance.stock_count.confirm_empty', { countId: count.id }, o.member)).resolves.toMatchObject({ id: count.id });
    const entriesAfterCount = await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
    expect(entriesAfterCount[0]?.n).toBe(0);

    // Opening stock moves cannot be reversed (command and DB trigger).
    const moveId = (await query<Array<{ id: string; isOpening: boolean }>>(o, 'finance.stock_move.list', { itemId: itemA }))[0]?.id as string;
    await expect(
      execute(o, 'finance.stock_move.reverse', { moveId, reason: 'Thử đảo tồn đầu kỳ' }, o.owner),
    ).rejects.toMatchObject({ code: 'STOCK_MOVE_OPENING', status: 409 });
  });

  it('refuses duplicate opening stock for the same entity and refuses items with prior stock moves', async () => {
    const o = await org();
    const itemA = await makeItem(o, 'DUP-A');
    const itemB = await makeItem(o, 'DUP-B');

    await execute(o, 'finance.stock.opening.record', {
      openingDate: '2026-01-01',
      lines: [{ itemId: itemA, quantity: '10', unitCost: '10000' }],
    });

    // Duplicate opening for the same legal entity is refused even for a different item.
    await expect(
      execute(o, 'finance.stock.opening.record', {
        openingDate: '2026-01-01',
        lines: [{ itemId: itemB, quantity: '5', unitCost: '20000' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_OPENING_ALREADY_RECORDED', status: 409 });

    // An entity whose item already has a prior move cannot record opening stock for that item.
    const o2 = await org();
    const movedItem = await makeItem(o2, 'MOVED-1');
    await rows(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-01-02', 5, 'manual')",
      [o2.orgId, movedItem],
    );
    await expect(
      execute(o2, 'finance.stock.opening.record', {
        openingDate: '2026-01-01',
        lines: [{ itemId: movedItem, quantity: '10', unitCost: '10000' }],
      }),
    ).rejects.toMatchObject({ code: 'STOCK_OPENING_ITEM_HAS_MOVES', status: 409 });

    // DB trigger also refuses raw SQL insert of an opening move for an item that already has a move.
    await expect(
      rows(
        "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, is_opening, amount) VALUES ($1, $2, '2026-01-01', 10, 'manual', true, 100000)",
        [o2.orgId, movedItem],
      ),
    ).rejects.toThrow(/STOCK_OPENING_ITEM_HAS_MOVES/);
  });

  it('reconciles opening stock against the active opening balance entry without blocking differences', async () => {
    const o = await org();
    const item = await makeItem(o, 'REC-1');

    // Post opening balance entry with Dr 156 = 100,000,000 / Cr 411 = 100,000,000.
    await execute(o, 'finance.opening_balance.post', {
      asOf: '2025-12-31',
      rows: [
        { rowNo: 2, accountCode: '156', accountName: 'Hàng hóa', debit: '100000000', credit: '' },
        { rowNo: 3, accountCode: '4111', accountName: 'Vốn góp của chủ sở hữu', debit: '', credit: '100000000' },
      ],
    });

    // Before recording opening stock: check shows opening balance 156 = 100,000,000, stockValue = 0, difference = -100,000,000.
    const before = await query<StockOpeningCheck>(o, 'finance.stock.opening.check', {});
    expect(before).toMatchObject({
      recorded: false,
      hasOpeningBalance: true,
      openingBalanceDate: '2025-12-31',
      totalStockValue: '0',
      accounts: [{ accountCode: '156', stockValue: '0', openingBalance: '100000000', difference: '-100000000' }],
    });

    // Record opening stock worth 95,000,000 (5,000,000 difference is allowed, non-blocking).
    await execute(o, 'finance.stock.opening.record', {
      openingDate: '2025-12-31',
      lines: [{ itemId: item, quantity: '95', unitCost: '1000000' }],
    });

    const after = await query<StockOpeningCheck>(o, 'finance.stock.opening.check', {});
    expect(after).toMatchObject({
      recorded: true,
      openingDate: '2025-12-31',
      itemCount: 1,
      totalStockValue: '95000000',
      hasOpeningBalance: true,
      accounts: [{ accountCode: '156', stockValue: '95000000', openingBalance: '100000000', difference: '-5000000' }],
    });
  });

  it('enforces owner/admin roles and strict org_id + legal_entity_id scoping', async () => {
    const o1 = await org();
    const o2 = await org();
    const item1 = await makeItem(o1, 'ORG1-A');
    const item2 = await makeItem(o2, 'ORG2-A');

    // Member and viewer cannot record opening stock.
    await expect(
      execute(o1, 'finance.stock.opening.record', { openingDate: '2026-01-01', lines: [{ itemId: item1, quantity: '5', unitCost: '10000' }] }, o1.member),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      execute(o1, 'finance.stock.opening.record', { openingDate: '2026-01-01', lines: [{ itemId: item1, quantity: '5', unitCost: '10000' }] }, o1.viewer),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-org item is rejected as not found.
    await expect(
      execute(o1, 'finance.stock.opening.record', { openingDate: '2026-01-01', lines: [{ itemId: item2, quantity: '5', unitCost: '10000' }] }, o1.owner),
    ).rejects.toMatchObject({ code: 'STOCK_ITEM_NOT_FOUND', status: 404 });

    // Second legal entity in the same org: cross-entity item rejected, and each entity records its own opening stock independently.
    const branch = await execute<{ id: string }>(
      o1,
      'kernel.legal_entity.create',
      { name: 'Chi nhánh Hà Nội', kind: 'branch', taxCode: null, parentId: null },
      o1.owner,
    );
    const branchItem = await makeItem(o1, 'BR-A', branch.id);

    // Passing branchItem under default entity is refused.
    await expect(
      execute(o1, 'finance.stock.opening.record', { openingDate: '2026-01-01', lines: [{ itemId: branchItem, quantity: '5', unitCost: '10000' }] }, o1.owner),
    ).rejects.toMatchObject({ code: 'STOCK_OPENING_ITEM_ENTITY', status: 422 });

    // Record default entity and branch entity independently (admin also allowed).
    await execute(o1, 'finance.stock.opening.record', { openingDate: '2026-01-01', lines: [{ itemId: item1, quantity: '10', unitCost: '50000' }] }, o1.owner);
    await execute(
      o1,
      'finance.stock.opening.record',
      { legalEntityId: branch.id, openingDate: '2026-01-01', lines: [{ itemId: branchItem, quantity: '20', unitCost: '30000' }] },
      o1.admin,
    );

    const checkDefault = await query<StockOpeningCheck>(o1, 'finance.stock.opening.check', {});
    const checkBranch = await query<StockOpeningCheck>(o1, 'finance.stock.opening.check', { legalEntityId: branch.id });
    expect(checkDefault).toMatchObject({ recorded: true, itemCount: 1, totalStockValue: '500000' });
    expect(checkBranch).toMatchObject({ recorded: true, itemCount: 1, totalStockValue: '600000' });
  });
});
