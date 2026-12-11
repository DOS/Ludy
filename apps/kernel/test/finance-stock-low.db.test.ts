// SPDX-License-Identifier: AGPL-3.0-only
// The reads behind the finance coworker on stock (#2514), on a real PostgreSQL 17: which items will not last the lead days at the pace of the last eight weeks (and from whom they were last
// bought), what the model may see of the unassigned goods lines a person asks about, the facts of a reorder message, and Home's "Hàng sắp hết" item. Nothing here writes.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, buildLowStockItemsQuery } from '@ludy/mod-finance';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Low {
  itemId: string;
  code: string;
  onHand: string;
  dailyOut: string;
  coverDays: number;
  suggestedQuantity: string;
  supplier: { partyId: string; name: string; email: string | null } | null;
}
interface TodayItem {
  id: string;
  kind: string;
  count?: number;
  href: string;
  title: { key: string; params: Record<string, unknown> };
}

suite('the finance coworker on stock: low items, the lines and the reorder facts (#2514)', () => {
  const dbName = `ludy_test_stocklow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@low.test`, name: null });
  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Kho ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]));
    const [entity] = await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
    return { orgId, owner, admin: adminUser, member, viewer, entity: entity?.id ?? '' };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const auditOf = (o: Org, command: string) =>
    rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY occurred_at", [o.orgId, command]).then((r) => r.map((x) => x.detail));
  const makeItem = (o: Org, code: string, extra: Record<string, unknown> = {}) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', { itemId: null, legalEntityId: null, code, name: `Hàng ${code}`, unit: 'cái', stockAccount: '156', trade: 'goods', ...extra }).then((r) => r.id);
  const party = (o: Org, name: string, email: string | null = null) =>
    rows<{ id: string }>('INSERT INTO ludy_kernel.party (org_id, name, email) VALUES ($1, $2, $3) RETURNING id', [o.orgId, name, email]).then((r) => r[0]?.id as string);
  let serial = 0;
  // A posted document with one goods line and, unless `moved` is false, its move (signed: a sale is negative), dated `daysAgo` days before today.
  async function line(o: Org, item: string | null, partyId: string, direction: 'purchase' | 'sale', daysAgo: number, quantity: string, options: { moved?: boolean; description?: string; unit?: string } = {}) {
    serial += 1;
    // The books insist that a document is posted with its entry, which these reads do not look at: the rows are written by the database owner with triggers off.
    return admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'AA', $4, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - $5::int, 100, 0, 100, $6) RETURNING id`,
          [o.orgId, o.entity, partyId, String(serial).padStart(6, '0'), daysAgo, direction],
        )
      ).rows[0];
      const documentId = doc?.id as string;
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, unit, quantity, amount, ${direction === 'sale' ? 'credit_account' : 'debit_account'})
         VALUES ($1, $2, 1, $3, $4, $5, 100, $6)`,
        [o.orgId, documentId, options.description ?? 'Hàng hóa', options.unit ?? 'cái', quantity.replace('-', ''), direction === 'sale' ? '5111' : '156'],
      );
      if (options.moved === false || item === null) return { documentId, moveId: null };
      const move = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1, $2, $3, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - $4::int, $5, 'document_line', $6, 1, 1) RETURNING id`,
          [o.orgId, o.entity, item, daysAgo, quantity, documentId],
        )
      ).rows[0];
      return { documentId, moveId: move?.id as string };
    });
  }
  // A move of a marketplace order line (`ship` is negative, `return` positive), written by the database owner with triggers off like `line`.
  const orderMove = (o: Org, item: string, daysAgo: number, quantity: string, move: 'ship' | 'return', lineId: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt)
         VALUES ($1, $2, $3, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - $4::int, $5, 'order_line', $6, $7, 1)`,
        [o.orgId, o.entity, item, daysAgo, quantity, lineId, move],
      );
    });
  const low = (o: Org, input: Record<string, unknown> = {}, user = o.owner) => query<Low[]>(o, 'finance.stock.low', input, user);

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // The shared set: A1 (66 bought 60 days ago from a supplier, 56 sold in two sales: 10 left, a day's cover of ten), E1 (58 in, 56 sold: 2 left), B1 (plenty left), C1 (never sold),
  // D1 (sold, but not in use) and F1 (only sold before the last eight weeks).
  async function stocked() {
    const o = await org();
    const supplier = await party(o, 'Nhà cung cấp Phương Nam', 'ncc@phuongnam.example');
    const customer = await party(o, 'Khách lẻ');
    const [a, e, b, c, d, f] = await Promise.all(['A1', 'E1', 'B1', 'C1', 'D1', 'F1'].map((code) => makeItem(o, code)));
    const sales: Record<string, string | null> = {};
    await line(o, a as string, supplier, 'purchase', 60, '66');
    sales.first = (await line(o, a as string, customer, 'sale', 20, '-30')).moveId;
    await line(o, a as string, customer, 'sale', 10, '-26');
    await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 58, 58, 'manual')", [o.orgId, e]);
    await line(o, e as string, customer, 'sale', 15, '-56');
    await line(o, b as string, supplier, 'purchase', 60, '200');
    await line(o, b as string, customer, 'sale', 10, '-56');
    await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 5, 5, 'manual')", [o.orgId, c]);
    await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 30, 80, 'manual')", [o.orgId, d]);
    await line(o, d as string, customer, 'sale', 10, '-56');
    await execute(o, 'finance.stock_item.set_active', { itemId: d, active: false });
    await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 100, 90, 'manual')", [o.orgId, f]);
    await line(o, f as string, customer, 'sale', 80, '-60');
    return { o, supplier, customer, items: { a: a as string, e: e as string, b: b as string, c: c as string, d: d as string, f: f as string }, firstSale: sales.first as string };
  }

  it('lists the items that will not last the lead days at the pace of the last eight weeks, shortest cover first, with their supplier and a quantity for two lead times', async () => {
    const { o, supplier, items } = await stocked();
    const found = await low(o);
    // A1 sold 56 in 56 days (a day): 10 left is ten days of cover, short of the 14. Two lead times is 28 units, less the 10 on hand. E1 has two left; the rest are fine, unsold, out of use or sold only earlier.
    expect(found.map((i) => i.code)).toEqual(['E1', 'A1']);
    expect(found[1]).toMatchObject({ itemId: items.a, onHand: '10', dailyOut: '1', coverDays: 10, suggestedQuantity: '18' });
    expect(found[0]).toMatchObject({ itemId: items.e, onHand: '2', dailyOut: '1', coverDays: 2, suggestedQuantity: '26' });
    // A1 was bought through a posted purchase, from the supplier; E1 came in by a manual entry, so it has none.
    expect(found[1]?.supplier).toEqual({ partyId: supplier, name: 'Nhà cung cấp Phương Nam', email: 'ncc@phuongnam.example' });
    expect(found[0]?.supplier).toBeNull();
    // A shorter lead time drops the items whose cover is longer than it; the limit keeps the shortest covers.
    expect((await low(o, { leadDays: 5 })).map((i) => i.code)).toEqual(['E1']);
    expect((await low(o, { limit: 1 })).map((i) => i.code)).toEqual(['E1']);
  });

  it('leaves a reversed sale out of the pace, on the date of the sale it undoes', async () => {
    const { o, items, firstSale } = await stocked();
    expect((await low(o)).map((i) => i.code)).toContain('A1');
    await execute(o, 'finance.stock_move.reverse', { moveId: firstSale, reason: 'Nhập nhầm' });
    // 30 of the 56 came back: 26 sold in the window is under half a unit a day, and 40 on hand lasts well past the 14 days.
    expect((await low(o)).map((i) => i.itemId)).not.toContain(items.a);
  });

  it('reads the window to the day, counts a marketplace shipment, and dates a return by the shipment it undoes', async () => {
    const o = await org();
    const customer = await party(o, 'Khách lẻ');
    const item = await makeItem(o, 'M1');
    await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 60, 100, 'manual')", [o.orgId, item]);
    // The window is today and the 55 days before it: a sale 55 days ago counts and one 56 days ago does not.
    await line(o, item, customer, 'sale', 55, '-30');
    await line(o, item, customer, 'sale', 56, '-50');
    // A shipment of an order five days ago counts; one 70 days ago does not, and neither does the return of it that came back today (it undoes a shipment outside the window).
    await orderMove(o, item, 5, '-20', 'ship', randomUUID());
    const old = randomUUID();
    await orderMove(o, item, 70, '-30', 'ship', old);
    await orderMove(o, item, 0, '30', 'return', old);
    // 30 + 20 sold in the window over 56 days; nothing is left (100 - 30 - 50 - 20 - 30 + 30). A return counted on its own date would have read 20 sold, a sale of the 56th day 100.
    const [found] = await low(o);
    expect(found).toMatchObject({ code: 'M1', onHand: '0', dailyOut: '0.893', coverDays: 0, suggestedQuantity: '25' });
  });

  it('gives a supplier address only when it is one plain address, so a seller\'s e-mail cannot add a recipient or a body to the mail link', async () => {
    const o = await org();
    const odd = await party(o, 'Nhà cung cấp lạ', 'a@example.com?bcc=x%40evil.example&body=hi');
    const customer = await party(o, 'Khách lẻ');
    const item = await makeItem(o, 'Z1');
    await line(o, item, odd, 'purchase', 20, '30');
    await line(o, item, customer, 'sale', 10, '-56');
    const [found] = await low(o);
    expect(found?.supplier).toEqual({ partyId: odd, name: 'Nhà cung cấp lạ', email: null });
  });

  it('is read by every role, and by one entity only when asked', async () => {
    const { o } = await stocked();
    expect((await low(o, {}, o.viewer)).length).toBe(2);
    expect((await low(o, { legalEntityId: o.entity }, o.member)).length).toBe(2);
    expect(await low(o, { legalEntityId: randomUUID() })).toEqual([]);
  });

  it('gives Home one flag per entity with how many items are low, to the people who can act and not to a viewer', async () => {
    const { o } = await stocked();
    const flags = async (user: string) => (await query<TodayItem[]>(o, 'finance.today', {}, user)).filter((i) => i.title.key === 'financeStockLow');
    expect(await flags(o.owner)).toEqual([expect.objectContaining({ kind: 'message', count: 2, href: '/stock', title: { key: 'financeStockLow', params: { count: 2 } } })]);
    expect(await flags(o.member)).toHaveLength(1);
    expect(await flags(o.viewer)).toEqual([]);
    const quiet = await org();
    expect(await query<TodayItem[]>(quiet, 'finance.today', {}).then((all) => all.filter((i) => i.title.key === 'financeStockLow'))).toEqual([]);
  });

  describe('finance.stock.suggest_source', () => {
    it('gives the unassigned lines that were asked about and the active items of their entity, and nothing of the books besides', async () => {
      const o = await org();
      const customer = await party(o, 'Người bán');
      const shirt = await makeItem(o, 'AO02', { name: 'Áo thun cổ tròn đen L' });
      const gone = await makeItem(o, 'CU01', { name: 'Hàng cũ' });
      await execute(o, 'finance.stock_item.set_active', { itemId: gone, active: false });
      const wanted = await line(o, null, customer, 'purchase', 3, '3', { moved: false, description: 'Ao thun co tron den L', unit: 'cai' });
      const other = await line(o, null, customer, 'purchase', 3, '2', { moved: false, description: 'Một dòng khác' });
      const blank = await line(o, null, customer, 'purchase', 3, '1', { moved: false, description: '   ' });
      const source = await query<{ lines: Array<Record<string, unknown>>; items: Array<Record<string, unknown>> }>(o, 'finance.stock.suggest_source', {
        legalEntityId: o.entity,
        lines: [{ documentId: wanted.documentId, lineNo: 1 }, { documentId: blank.documentId, lineNo: 1 }, { documentId: randomUUID(), lineNo: 1 }],
      }, o.member);
      // Only the readable line that was asked about, with its text and unit; the other line of the entity, the blank one and the one that does not exist are left out.
      expect(source.lines).toEqual([{ documentId: wanted.documentId, lineNo: 1, description: 'Ao thun co tron den L', unit: 'cai' }]);
      expect(source.items).toEqual([{ id: shirt, code: 'AO02', name: 'Áo thun cổ tròn đen L', unit: 'cái' }]);
      expect(other.documentId).not.toBe(wanted.documentId);
    });

    it('leaves a line that has an item already, offers at most 60 items with those that share words first, and is for people who can write', async () => {
      const o = await org();
      const customer = await party(o, 'Người bán');
      const item = await makeItem(o, 'ZZ99', { name: 'Áo thun cổ tròn đen L' });
      await rows(
        `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade)
         SELECT $1, $2, 'K' || lpad(g::text, 3, '0'), 'Mặt hàng ' || g, 'cái', '156', 'goods' FROM generate_series(1, 70) AS g`,
        [o.orgId, o.entity],
      );
      const moved = await line(o, item, customer, 'purchase', 3, '4', { description: 'Áo thun đã gán' });
      const open = await line(o, null, customer, 'purchase', 3, '2', { moved: false, description: 'Ao thun co tron den' });
      const source = await query<{ lines: unknown[]; items: Array<{ code: string }> }>(o, 'finance.stock.suggest_source', {
        legalEntityId: o.entity,
        lines: [{ documentId: moved.documentId, lineNo: 1 }, { documentId: open.documentId, lineNo: 1 }],
      });
      expect(source.lines).toHaveLength(1);
      expect(source.items).toHaveLength(60);
      // 71 items, the one whose name shares words with the line comes first although its code sorts last.
      expect(source.items[0]?.code).toBe('ZZ99');
      const asked = { legalEntityId: o.entity, lines: [{ documentId: open.documentId, lineNo: 1 }] };
      await expect(query(o, 'finance.stock.suggest_source', asked, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(query(o, 'finance.stock.suggest_source', { ...asked, legalEntityId: randomUUID() }, o.member)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    });
  });

  describe('finance.stock.reorder_source', () => {
    it('gives the names, units and quantities from the books, the supplier, the business name and the fixed template', async () => {
      const o = await org();
      const supplier = await party(o, 'Nhà cung cấp Phương Nam', 'ncc@phuongnam.example');
      const a = await makeItem(o, 'A1', { name: 'Áo thun trắng M' });
      const b = await makeItem(o, 'B1', { name: 'Nước suối 500ml', unit: 'thùng' });
      const [entityRow] = await rows<{ name: string }>('SELECT name FROM ludy_kernel.legal_entity WHERE org_id = $1 AND id = $2', [o.orgId, o.entity]);
      const source = await query<{ orgName: string; supplier: unknown; items: unknown[]; template: string }>(o, 'finance.stock.reorder_source', {
        legalEntityId: o.entity,
        supplierPartyId: supplier,
        items: [{ itemId: a, quantity: '40' }, { itemId: b, quantity: '12.500000' }],
        lang: 'vi',
      }, o.member);
      expect(source.orgName).toBe(entityRow?.name);
      expect(source.supplier).toEqual({ partyId: supplier, name: 'Nhà cung cấp Phương Nam', email: 'ncc@phuongnam.example' });
      expect(source.items).toEqual([
        { itemId: a, name: 'Áo thun trắng M', unit: 'cái', quantity: '40' },
        { itemId: b, name: 'Nước suối 500ml', unit: 'thùng', quantity: '12.5' },
      ]);
      expect(source.template).toBe(`Chào Nhà cung cấp Phương Nam,\n\n${entityRow?.name} muốn đặt thêm các mặt hàng dưới đây. Xin anh chị xác nhận số lượng có thể giao:\n- Áo thun trắng M: 40 cái\n- Nước suối 500ml: 12.5 thùng\n\nXin cảm ơn.\n${entityRow?.name}`);
      // With no supplier named and in English the template greets "Supplier".
      const plain = await query<{ supplier: unknown; template: string }>(o, 'finance.stock.reorder_source', { legalEntityId: o.entity, items: [{ itemId: a, quantity: '1' }], lang: 'en' });
      expect(plain.supplier).toBeNull();
      expect(plain.template).toMatch(/^Hello Supplier,/);
    });

    it('refuses a duplicate item, a quantity that is not above zero, an item of another org, a supplier that is not there, and a viewer', async () => {
      const o = await org();
      const a = await makeItem(o, 'A1');
      const stranger = await org();
      const foreign = await makeItem(stranger, 'A1');
      const ask = (items: unknown, extra: Record<string, unknown> = {}, user = o.owner) => query(o, 'finance.stock.reorder_source', { legalEntityId: o.entity, items, ...extra }, user);
      await expect(ask([{ itemId: a, quantity: '1' }, { itemId: a, quantity: '2' }])).rejects.toMatchObject({ code: 'STOCK_REORDER_DUPLICATE' });
      await expect(ask([{ itemId: a, quantity: '0' }])).rejects.toMatchObject({ code: 'STOCK_REORDER_QUANTITY' });
      await expect(ask([{ itemId: foreign, quantity: '1' }])).rejects.toMatchObject({ code: 'STOCK_ITEM_NOT_FOUND' });
      // An item switched off since the list was loaded.
      const off = await makeItem(o, 'OFF1');
      await execute(o, 'finance.stock_item.set_active', { itemId: off, active: false });
      await expect(ask([{ itemId: off, quantity: '1' }])).rejects.toMatchObject({ code: 'STOCK_ITEM_INACTIVE' });
      await expect(ask([{ itemId: a, quantity: '1' }], { supplierPartyId: randomUUID() })).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
      await expect(ask([{ itemId: a, quantity: '1' }], {}, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  describe('finance.stock_setting (#2685)', () => {
    it('defaults to 14 days with no row made by reading, and is set by owner or admin with only leadDays audited', async () => {
      const o = await org();
      for (const user of [o.owner, o.admin, o.member, o.viewer]) {
        expect(await query<{ leadDays: number; expiryWarnDays: number }>(o, 'finance.stock_setting.get', {}, user)).toEqual({ leadDays: 14, expiryWarnDays: 30 });
      }
      expect(await rows('SELECT 1 FROM ludy_finance.collection_setting WHERE org_id = $1', [o.orgId])).toEqual([]);

      expect(await execute<{ leadDays: number; expiryWarnDays: number }>(o, 'finance.stock_setting.set', { leadDays: 7 })).toEqual({ leadDays: 7, expiryWarnDays: 30 });
      expect(await execute<{ leadDays: number; expiryWarnDays: number }>(o, 'finance.stock_setting.set', { leadDays: 21 }, o.admin)).toEqual({ leadDays: 21, expiryWarnDays: 30 });
      for (const user of [o.owner, o.admin, o.member, o.viewer]) {
        expect(await query<{ leadDays: number; expiryWarnDays: number }>(o, 'finance.stock_setting.get', {}, user)).toEqual({ leadDays: 21, expiryWarnDays: 30 });
      }
      await expect(execute(o, 'finance.stock_setting.set', { leadDays: 10 }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(execute(o, 'finance.stock_setting.set', { leadDays: 10 }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      for (const leadDays of [0, 91, 1.5, -1]) {
        await expect(execute(o, 'finance.stock_setting.set', { leadDays })).rejects.toMatchObject({ code: 'VALIDATION' });
      }
      expect(await query<{ leadDays: number; expiryWarnDays: number }>(o, 'finance.stock_setting.get', {})).toEqual({ leadDays: 21, expiryWarnDays: 30 });

      const audit = await auditOf(o, 'finance.stock_setting.set');
      expect(audit).toEqual([{ leadDays: 7 }, { leadDays: 21 }]);
    });

    it('shortens finance.stock.low and Home when set to 7, while an explicit leadDays parameter overrides it', async () => {
      const { o } = await stocked();
      const flags = async (user = o.owner) => (await query<TodayItem[]>(o, 'finance.today', {}, user)).filter((i) => i.title.key === 'financeStockLow');

      expect((await low(o)).map((i) => i.code)).toEqual(['E1', 'A1']);
      expect(await flags()).toEqual([expect.objectContaining({ count: 2, title: { key: 'financeStockLow', params: { count: 2 } } })]);

      await execute(o, 'finance.stock_setting.set', { leadDays: 7 });
      // A1 (10 days of cover) drops out and E1 suggests 2 * 7 - 2 = 12 units, matching finance.stock.low({ leadDays: 7 }).
      const shortened = await low(o);
      expect(shortened).toEqual(await low(o, { leadDays: 7 }));
      expect(shortened.map((i) => i.code)).toEqual(['E1']);
      expect(shortened[0]).toMatchObject({ code: 'E1', coverDays: 2, suggestedQuantity: '12' });
      expect(await flags()).toEqual([expect.objectContaining({ count: 1, title: { key: 'financeStockLow', params: { count: 1 } } })]);

      // Passing leadDays explicitly overrides the org setting; setting leadDays to 1 clears E1 (coverDays: 2) from both.
      expect((await low(o, { leadDays: 14 })).map((i) => i.code)).toEqual(['E1', 'A1']);
      await execute(o, 'finance.stock_setting.set', { leadDays: 1 });
      expect(await low(o)).toEqual([]);
      expect(await flags()).toEqual([]);
    });

    it('holds SQL row policies, column grants, CHECK bounds, org isolation, and coexists with collection_setting', async () => {
      const a = await org();
      const b = await org();
      await execute(a, 'finance.collection_setting.set', { termsDays: 45, weeklyItem: true });
      await execute(a, 'finance.stock_setting.set', { leadDays: 7 });
      expect(await query<{ termsDays: number; weeklyItem: boolean }>(a, 'finance.collection_setting.get', {})).toMatchObject({ termsDays: 45, weeklyItem: true });
      expect(await query<{ leadDays: number; expiryWarnDays: number }>(b, 'finance.stock_setting.get', {})).toEqual({ leadDays: 14, expiryWarnDays: 30 });
      // Updating collection_setting preserves stock_lead_days, and updating stock_setting preserves terms_days and weekly_item.
      await execute(a, 'finance.collection_setting.set', { termsDays: 60, weeklyItem: false });
      expect(await query<{ leadDays: number; expiryWarnDays: number }>(a, 'finance.stock_setting.get', {})).toEqual({ leadDays: 7, expiryWarnDays: 30 });

      async function inContext<T>(who: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await enterUser(c, who, a.orgId);
          return await fn(c);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release();
        }
      }
      const refused = (who: string, sqlText: string, params: unknown[], code: string) =>
        inContext(who, (c) => expect(c.query(sqlText, params)).rejects.toMatchObject({ code }));
      const changed = (who: string, sqlText: string, params: unknown[]) =>
        inContext(who, async (c) => (await c.query(sqlText, params)).rowCount);

      for (const who of [a.owner, a.admin]) {
        expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET stock_lead_days = 10, set_by = $2 WHERE org_id = $1', [a.orgId, who]), who).toBe(1);
      }
      for (const who of [a.member, a.viewer]) {
        expect(await changed(who, 'UPDATE ludy_finance.collection_setting SET stock_lead_days = 10 WHERE org_id = $1', [a.orgId]), who).toBe(0);
        await refused(who, 'INSERT INTO ludy_finance.collection_setting (org_id, stock_lead_days) VALUES ($1, 10)', [a.orgId], '42501');
      }
      await refused(a.owner, 'UPDATE ludy_finance.collection_setting SET stock_lead_days = 0 WHERE org_id = $1', [a.orgId], '23514');
      await refused(a.owner, 'UPDATE ludy_finance.collection_setting SET stock_lead_days = 91 WHERE org_id = $1', [a.orgId], '23514');
      await refused(a.owner, 'UPDATE ludy_finance.collection_setting SET org_id = org_id WHERE org_id = $1', [a.orgId], '42501');
      await refused(a.owner, 'DELETE FROM ludy_finance.collection_setting WHERE org_id = $1', [a.orgId], '42501');
    });
  });

  describe('query plan and index usage with multi-year history (#2687)', () => {
    interface ExplainNode {
      'Node Type': string;
      'Relation Name'?: string;
      'Alias'?: string;
      'Index Name'?: string;
      'Actual Rows'?: number;
      'Actual Loops'?: number;
      'Shared Hit Blocks'?: number;
      'Shared Read Blocks'?: number;
      Plans?: ExplainNode[];
    }

    interface ExplainEntry {
      Plan: ExplainNode;
      'Planning Time'?: number;
      'Execution Time'?: number;
    }

    it('uses partial and item-keyed indexes instead of sequential scanning historical moves while preserving exact sales, returns, reversals, and leadDays parity', async () => {
      const o = await org();
      const supplier = await party(o, 'Nhà cung cấp Phương Nam', 'ncc@phuongnam.example');
      const customer = await party(o, 'Khách lẻ');
      const [r1, m1, p1, z1] = await Promise.all(['R1', 'M1', 'P1', 'Z1'].map((code) => makeItem(o, code)));
      const todayRow = (await rows<{ today: string }>("SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today"))[0];
      if (!todayRow) throw new Error('expected database today row');
      const { today } = todayRow;

      // Seed 6,050 out-of-window historical moves across 50 dormant items plus 300 historical out-of-window moves on R1 and M1.
      await admin(async (c) => {
        await c.query('SET session_replication_role = replica');
        await c.query(
          `WITH items AS (
             INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account, trade)
             SELECT $1, $2, 'H' || pg_catalog.lpad(g::text, 3, '0'), 'Hàng lịch sử ' || g, 'cái', '156', 'goods'
             FROM pg_catalog.generate_series(1, 50) AS g
             RETURNING id
           )
           INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
           SELECT $1, $2, id, $3::date - 1100, 1000, 'manual' FROM items`,
          [o.orgId, o.entity, today],
        );
        await c.query(
          `WITH hist_items AS (
             SELECT id, row_number() OVER (ORDER BY id) AS idx
             FROM ludy_finance.stock_item
             WHERE org_id = $1 AND code LIKE 'H%'
           )
           INSERT INTO ludy_finance.stock_move (
             org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
           )
           SELECT $1, $2, hi.id, $3::date - (90 + (g % 1000)), -1, 'document_line', ludy_kernel.uuid_v7(), 1, 1
           FROM pg_catalog.generate_series(1, 3000) AS g
           JOIN hist_items hi ON hi.idx = ((g - 1) % 50) + 1`,
          [o.orgId, o.entity, today],
        );
        await c.query(
          `WITH hist_items AS (
             SELECT id, row_number() OVER (ORDER BY id) AS idx
             FROM ludy_finance.stock_item
             WHERE org_id = $1 AND code LIKE 'H%'
           )
           INSERT INTO ludy_finance.stock_move (
             org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt
           )
           SELECT $1, $2, hi.id, $3::date - (90 + (g % 1000)), -1, 'order_line', ludy_kernel.uuid_v7(), 'ship', 1
           FROM pg_catalog.generate_series(1, 3000) AS g
           JOIN hist_items hi ON hi.idx = ((g - 1) % 50) + 1`,
          [o.orgId, o.entity, today],
        );
        await c.query(
          `INSERT INTO ludy_finance.stock_move (
             org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt
           )
           SELECT $1, $2, $3, $4::date - (100 + (g * 2)), -1, 'document_line', ludy_kernel.uuid_v7(), 1, 1
           FROM pg_catalog.generate_series(1, 200) AS g`,
          [o.orgId, o.entity, r1, today],
        );
        await c.query(
          `INSERT INTO ludy_finance.stock_move (
             org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt
           )
           SELECT $1, $2, $3, $4::date - (100 + (g * 3)), -1, 'order_line', ludy_kernel.uuid_v7(), 'ship', 1
           FROM pg_catalog.generate_series(1, 100) AS g`,
          [o.orgId, o.entity, m1, today],
        );
      });

      // R1: 200 opening + 122 purchase - 200 historical sales = 122 entering window; 112 net sold in window (56 + 56, plus a reversed 30-unit sale, a reversed 25-unit purchase, and a reversed 15-unit manual move) => 10 on hand, 2/day, 5 days cover.
      await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3::date - 600, 200, 'manual')", [o.orgId, r1, today]);
      await line(o, r1 as string, supplier, 'purchase', 80, '122');
      await line(o, r1 as string, customer, 'sale', 20, '-56');
      await line(o, r1 as string, customer, 'sale', 10, '-56');
      const r1Reversed = await line(o, r1 as string, customer, 'sale', 5, '-30');
      await execute(o, 'finance.stock_move.reverse', { moveId: r1Reversed.moveId, reason: 'Nhập nhầm' });
      // Reversals of non-sale moves (a purchase document_line with quantity > 0 and a manual stock_move) stay excluded from out_moves.
      const r1PurchaseReversed = await line(o, r1 as string, supplier, 'purchase', 4, '25');
      await execute(o, 'finance.stock_move.reverse', { moveId: r1PurchaseReversed.moveId, reason: 'Nhập nhầm' });
      const [r1ManualReversed] = await rows<{ id: string }>(
        "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3::date - 3, 15, 'manual') RETURNING id",
        [o.orgId, r1, today],
      );
      if (!r1ManualReversed) throw new Error('expected manual stock_move row');
      await execute(o, 'finance.stock_move.reverse', { moveId: r1ManualReversed.id, reason: 'Nhập nhầm' });

      // M1: 162 opening - 100 historical ships = 62 entering window; old 70d ship + today return stay out of window; recent 15d ship (-80) + today return (+24) => 56 net sold, 6 on hand, 1/day, 6 days cover.
      await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3::date - 600, 162, 'manual')", [o.orgId, m1, today]);
      const oldOrderLine = randomUUID();
      await orderMove(o, m1 as string, 70, '-10', 'ship', oldOrderLine);
      await orderMove(o, m1 as string, 0, '10', 'return', oldOrderLine);
      const recentOrderLine = randomUUID();
      await orderMove(o, m1 as string, 15, '-80', 'ship', recentOrderLine);
      await orderMove(o, m1 as string, 0, '24', 'return', recentOrderLine);

      // P1: plenty of stock on hand (500 - 56 = 444); Z1: only a sale from 80 days ago reversed today (effective_date stays out of window).
      await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3::date - 600, 500, 'manual')", [o.orgId, p1, today]);
      await line(o, p1 as string, customer, 'sale', 10, '-56');
      await rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3::date - 600, 50, 'manual')", [o.orgId, z1, today]);
      const z1OldSale = await line(o, z1 as string, customer, 'sale', 80, '-40');
      await execute(o, 'finance.stock_move.reverse', { moveId: z1OldSale.moveId, reason: 'Nhập nhầm' });

      await rows('ANALYZE ludy_finance.stock_move');
      await rows('ANALYZE ludy_finance.stock_item');

      // Functional parity across default leadDays (14), entity filter, and shorter leadDays (6 drops M1 at 6 days cover).
      const found = await low(o);
      expect(found.map((i) => i.code)).toEqual(['R1', 'M1']);
      expect(found[0]).toMatchObject({ itemId: r1, onHand: '10', dailyOut: '2', coverDays: 5, suggestedQuantity: '46' });
      expect(found[0]?.supplier).toEqual({ partyId: supplier, name: 'Nhà cung cấp Phương Nam', email: 'ncc@phuongnam.example' });
      expect(found[1]).toMatchObject({ itemId: m1, onHand: '6', dailyOut: '1', coverDays: 6, suggestedQuantity: '22', supplier: null });
      expect(await low(o, { legalEntityId: o.entity })).toEqual(found);
      const shortened = await low(o, { leadDays: 6 });
      expect(shortened.map((i) => i.code)).toEqual(['R1']);
      expect(shortened[0]).toMatchObject({ itemId: r1, onHand: '10', dailyOut: '2', coverDays: 5, suggestedQuantity: '14' });

      // Query plan verification under real ludy_app RLS context with natural cost-based planner (enable_seqscan left ON).
      const compiled = buildLowStockItemsQuery(o.orgId, today, null).compile(db);
      const c = await pool.connect();
      let entry: ExplainEntry | undefined;
      try {
        await c.query('BEGIN');
        await enterUser(c, o.owner, o.orgId);
        const roleRow = (
          await c.query<{ cur: string; sess: string; rls: string }>(
            "SELECT current_user AS cur, session_user AS sess, pg_catalog.current_setting('row_security') AS rls",
          )
        ).rows[0];
        expect(roleRow).toEqual({ cur: 'ludy_app', sess: 'ludy_app', rls: 'on' });
        const explainRes = await c.query<{ 'QUERY PLAN': ExplainEntry[] }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
          [...compiled.parameters],
        );
        entry = explainRes.rows[0]?.['QUERY PLAN']?.[0];
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }

      expect(entry).toBeDefined();
      const rootPlan = entry!.Plan;
      const nodes: ExplainNode[] = [];
      const walk = (node: ExplainNode) => {
        nodes.push(node);
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(rootPlan);

      const stockMoveSeqScans = nodes.filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'stock_move');
      const indexNodes = nodes.filter((n) => typeof n['Index Name'] === 'string');
      const usedIndexes = new Set(indexNodes.map((n) => n['Index Name'] as string));
      const rowsForIndex = (name: string) =>
        indexNodes
          .filter((n) => n['Index Name'] === name)
          .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      const stockMoveBuffers = nodes
        .filter((n) => n['Relation Name'] === 'stock_move')
        .reduce((sum, n) => sum + (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0), 0);

      console.log(
        'stock.low EXPLAIN summary (#2687):',
        JSON.stringify({
          planningTimeMs: entry!['Planning Time'],
          executionTimeMs: entry!['Execution Time'],
          rootSharedBlocks: (rootPlan['Shared Hit Blocks'] ?? 0) + (rootPlan['Shared Read Blocks'] ?? 0),
          stockMoveBuffers,
          usedIndexes: [...usedIndexes].sort(),
          partialRows: {
            docSale: rowsForIndex('stock_move_low_doc_sale_idx'),
            orderShip: rowsForIndex('stock_move_low_order_ship_idx'),
            orderReturn: rowsForIndex('stock_move_low_order_return_idx'),
            reversal: rowsForIndex('stock_move_low_reversal_idx'),
            orgItemDate: rowsForIndex('stock_move_org_item_date_idx'),
          },
          plan: rootPlan,
        }),
      );

      expect(stockMoveSeqScans).toEqual([]);
      expect(usedIndexes).toContain('stock_move_low_doc_sale_idx');
      expect(usedIndexes).toContain('stock_move_low_order_ship_idx');
      expect(usedIndexes).toContain('stock_move_low_order_return_idx');
      expect(usedIndexes).toContain('stock_move_low_reversal_idx');
      expect(usedIndexes).toContain('stock_move_org_item_date_idx');

      // Each partial index reads only the in-window / return / reversal rows, never the 6,300+ historical rows.
      expect(rowsForIndex('stock_move_low_doc_sale_idx')).toBeLessThanOrEqual(10);
      expect(rowsForIndex('stock_move_low_order_ship_idx')).toBeLessThanOrEqual(10);
      expect(rowsForIndex('stock_move_low_order_return_idx')).toBeLessThanOrEqual(10);
      expect(rowsForIndex('stock_move_low_reversal_idx')).toBeLessThanOrEqual(10);
      // Item balance lookup reads only the sold items (R1, M1, P1), skipping the 6,050 historical rows of H001..H050.
      expect(rowsForIndex('stock_move_org_item_date_idx')).toBeLessThanOrEqual(400);
      expect(stockMoveBuffers).toBeLessThanOrEqual(400);
    });
  });
});
