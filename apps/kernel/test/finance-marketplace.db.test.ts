// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace order reports as files (#2515, ADR-0045 points 4, 5 and 7), on a real PostgreSQL 17 and the real parsing sandbox: a Shopee report is read and STAGED with nothing stored, a
// member confirms it and the orders are stored once (a stage only moves forward, a re-upload is idempotent), the lines that name a stock item move stock at shipment and again on a return,
// a file that is no report or has rows the profile cannot read stores nothing, and no buyer data of the report appears in any stored row. The files are made in code with made-up buyers.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, marketplaceOrdersCsv, parseMarketplaceOrderPage, readMarketplaceFile } from '@ludy/mod-finance';
import { fileURLToPath } from 'node:url';
import { buildXlsx, type XlsxCell } from '../../extract/test/xlsx-fixture.ts';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { LAZADA_HOSTS, lazadaMarketplace } from '../src/marketplace-lazada.ts';
import { SHOPEE_HOSTS, shopeeCaller } from '../src/marketplace-shopee.ts';
import { shopeeMarketplace } from '../src/marketplace-shopee-orders.ts';
import { TIKTOK_HOSTS } from '../src/marketplace-tiktok.ts';
import { tiktokMarketplace } from '../src/marketplace-tiktok-orders.ts';
import { inProcessExtract } from './extract-service.ts';
import { fakeLazada, fakeOrder as fakeLazadaOrder } from './fake-lazada.ts';
import { fakeShopee, fakeShopeeOrder } from './fake-shopee.ts';
import { fakeLine as fakeTiktokLine, fakeOrder as fakeTiktokOrder, fakeReturn as fakeTiktokReturn, fakeShop as fakeTiktokShop, fakeTiktok } from './fake-tiktok.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// What the report carries about the buyer, which must be nowhere in what is stored.
const BUYER = { name: 'Lê Thị Mua Thử', phone: '0900000003', email: 'mua.thu3@example.com', address: '3 Phố Thử, Quận Thử, Hà Nội' };
const HEAD: XlsxCell[] = ['Mã đơn hàng', 'Ngày đặt hàng', 'Trạng Thái Đơn Hàng', 'Người Mua', 'Số điện thoại', 'Địa chỉ nhận hàng', 'Email', 'SKU phân loại hàng', 'Tên sản phẩm', 'Giá ưu đãi', 'Số lượng', 'Tổng giá bán (sản phẩm)'];
const row = (order: string, status: string, sku: string, qty: number, price = 50000): XlsxCell[] => [order, '2026-10-30 14:05', status, BUYER.name, BUYER.phone, BUYER.address, BUYER.email, sku, `Sản phẩm ${sku}`, price, qty, price * qty];
const report = (...rows: XlsxCell[][]) => buildXlsx([['Báo cáo đơn hàng'], HEAD, ...rows]);

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('marketplace order reports (#2515)', () => {
  const dbName = `ludy_test_marketplace_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  let extract: ExtractClient;
  const store = new MemoryStore();
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const rows = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, values)).rows;
    } finally {
      await client.end();
    }
  };
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@market.test`, name: null });
  type Org = { orgId: string; owner: string; member: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Bán sàn ${randomUUID().slice(0, 6)}`);
    const [member, viewer] = await Promise.all([identity('member'), identity('viewer')]);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]);
    return { orgId, owner, member, viewer };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const makeItem = (o: Org, code: string, extra: Record<string, unknown> = {}) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', { itemId: null, legalEntityId: null, code, name: `Hàng ${code}`, unit: 'gói', stockAccount: '156', trade: 'goods', ...extra }).then((r) => r.id);
  const onHand = async (o: Org, itemId: string) => (await query<Array<{ id: string; onHand: string }>>(o, 'finance.stock_item.list', {})).find((i) => i.id === itemId)?.onHand;
  const moves = (o: Org, itemId: string) => rows<{ order_move: string; quantity: string }>("SELECT order_move, quantity::text FROM ludy_finance.stock_move WHERE org_id = $1 AND item_id = $2 AND source_type = 'order_line' ORDER BY created_at, order_move", [o.orgId, itemId]);
  const orderRows = (o: Org) => rows<{ order_no: string; stage: string; quantity: string }>('SELECT o.order_no, l.stage, l.quantity::text FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 ORDER BY o.order_no, l.line_key', [o.orgId]);
  const lineOf = async (o: Org, orderNo: string) =>
    (await rows<{ id: string }>('SELECT l.id::text AS id FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no = $2', [o.orgId, orderNo]))[0]?.id as string;
  async function ingest(o: Org, bytes: Uint8Array, filename = 'don-hang.xlsx', contentType = 'application/zip') {
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(o.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename, contentType, sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    return fileId;
  }
  // The worker's side: the file is read as an order report; handled is false for a file that is none.
  async function read(o: Org, bytes: Uint8Array, filename = 'don-hang.xlsx', contentType = 'application/zip') {
    const fileId = await ingest(o, bytes, filename, contentType);
    const result = await readMarketplaceFile({ runtime: worker, store, extract }, o.orgId, fileId);
    return { fileId, ...result };
  }
  const confirm = (o: Org, fileId: string, user = o.member) => execute<{ newLines: number; updatedLines: number; duplicateLines: number; stockMoves: number }>(o, 'finance.marketplace.confirm', { fileId }, user);

  beforeAll(async () => {
    extract = inProcessExtract();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const register = (target: Db) => new Runtime(target, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    rt = register(db);
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stages a report and stores nothing until a member confirms, with no buyer value in the read', async () => {
    const o = await org();
    const bytes = report(row('A1', 'Đang giao', 'QC-1', 2), row('A2', 'Đã hủy', 'QC-2', 1), row('A3', 'Hoàn thành', 'QC-1', 1));
    const { fileId, handled } = await read(o, bytes);
    expect(handled).toBe(true);
    const run = (await rows<{ result: { kind: string; summary: Record<string, unknown> } }>('SELECT result FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version DESC LIMIT 1', [o.orgId, fileId]))[0]?.result;
    expect(run).toMatchObject({ kind: 'marketplace_orders', summary: { state: 'staged', platform: 'shopee', orders: 3, lines: 3, profileConfirmed: false, stages: { shipped: 1, completed: 1, cancelled: 1, placed: 0, returned: 0, unknown: 0 } } });
    // Nothing is stored as an order or as stock, and no buyer value was kept anywhere in the read.
    expect(await orderRows(o)).toEqual([]);
    for (const value of Object.values(BUYER)) expect(JSON.stringify(run)).not.toContain(value);
    const staged = await query<Array<{ fileId: string; summary: { platform: string; lines: number } }>>(o, 'finance.marketplace.staged', {}, o.member);
    expect(staged).toEqual([expect.objectContaining({ fileId, summary: expect.objectContaining({ platform: 'shopee', lines: 3 }) })]);
    // A viewer neither lists nor confirms.
    await expect(query(o, 'finance.marketplace.staged', {}, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(confirm(o, fileId, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await orderRows(o)).toEqual([]);
  });

  it('stores the orders once on confirm, moves stock for the lines that name an item, and treats a re-upload as nothing new', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    const first = await read(o, report(row('A1', 'Đang giao', 'QC-1', 2), row('A2', 'Đã hủy', 'QC-2', 1), row('A3', 'Hoàn thành', 'QC-1', 1), row('A9', 'Đang giao', 'LẠ-1', 4)));
    // How it stands before the decision: three lines move stock, two of them name the item, one a SKU no item has yet.
    expect(await query(o, 'finance.marketplace.preview', { fileId: first.fileId }, o.member)).toEqual({ newLines: 4, knownLines: 0, advancedLines: 0, matchedLines: 2, unmatchedLines: 1 });
    expect(await confirm(o, first.fileId)).toEqual({ newLines: 4, updatedLines: 0, duplicateLines: 0, stockMoves: 2 });
    expect(await onHand(o, item)).toBe('-3');
    expect((await orderRows(o)).map((r) => [r.order_no, r.stage])).toEqual([
      ['A1', 'shipped'],
      ['A2', 'cancelled'],
      ['A3', 'completed'],
      ['A9', 'shipped'],
    ]);
    // Decided once.
    await expect(confirm(o, first.fileId)).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_STAGED' });
    // An overlapping report: A1 has got to completed (a stage moves forward), A3 is as it was, A4 is new. Only the new line and the advanced one count, and the shipped stock is not moved twice.
    const second = await read(o, report(row('A1', 'Hoàn thành', 'QC-1', 2), row('A3', 'Hoàn thành', 'QC-1', 1), row('A4', 'Đang giao', 'QC-1', 5)));
    expect(await confirm(o, second.fileId)).toEqual({ newLines: 1, updatedLines: 1, duplicateLines: 1, stockMoves: 1 });
    expect(await onHand(o, item)).toBe('-8');
    expect((await moves(o, item)).map((m) => [m.order_move, m.quantity])).toEqual([
      ['ship', '-2.000000'],
      ['ship', '-1.000000'],
      ['ship', '-5.000000'],
    ]);
    // A report showing an earlier stage than the org holds changes nothing (never backwards).
    const third = await read(o, report(row('A1', 'Đang giao', 'QC-1', 2), row('A44', 'Chờ xác nhận', 'QC-1', 1)));
    expect(await confirm(o, third.fileId)).toEqual({ newLines: 1, updatedLines: 0, duplicateLines: 1, stockMoves: 0 });
    expect((await orderRows(o)).find((r) => r.order_no === 'A1')?.stage).toBe('completed');
    expect(await onHand(o, item)).toBe('-8');
  });

  it('a returned order line moves nothing by itself: it waits for the answer, and "back" takes it into stock once, through the item the shipment moved (#4355)', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('R1', 'Đang giao', 'QC-1', 2)))).fileId);
    expect(await onHand(o, item)).toBe('-2');
    // The report says returned: the line moves forward, its goods do not move until a person says they are back.
    expect(await confirm(o, (await read(o, report(row('R1', 'Đã hoàn trả', 'QC-1', 2)))).fileId)).toEqual({ newLines: 0, updatedLines: 1, duplicateLines: 0, stockMoves: 0 });
    expect(await onHand(o, item)).toBe('-2');
    expect((await moves(o, item)).map((m) => m.order_move)).toEqual(['ship']);
    // A report that still says returned changes nothing; a line first seen already returned ships only, and the question comes after.
    expect(await confirm(o, (await read(o, report(row('R1', 'Đã hoàn trả', 'QC-1', 2), row('R2', 'Chờ xác nhận', 'QC-1', 1)))).fileId)).toEqual({ newLines: 1, updatedLines: 0, duplicateLines: 1, stockMoves: 0 });
    expect(await confirm(o, (await read(o, report(row('R3', 'Đã hoàn trả', 'QC-1', 3)))).fileId)).toMatchObject({ newLines: 1, stockMoves: 1 });
    expect(await onHand(o, item)).toBe('-5');
    // The person answers "back" for R1: the return is written, once.
    const decided = await execute<{ moveId: string | null }>(o, 'finance.marketplace_return.decide', { orderLineId: await lineOf(o, 'R1'), decision: 'back' }, o.member);
    expect(decided.moveId).not.toBeNull();
    expect(await onHand(o, item)).toBe('-3');
    expect((await moves(o, item)).map((m) => m.order_move).sort()).toEqual(['return', 'ship', 'ship']);
  });

  it('a line cancelled after it shipped keeps its shipment and waits for the answer; one cancelled before shipping moves nothing and has nothing to answer (#4355)', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('C1', 'Đang giao', 'QC-1', 2), row('C2', 'Chờ xác nhận', 'QC-1', 1)))).fileId);
    expect(await onHand(o, item)).toBe('-2');
    // C1 failed delivery (cancelled after it shipped): its shipment stands until a person says the goods are back. C2 was cancelled before it shipped: nothing moved.
    expect(await confirm(o, (await read(o, report(row('C1', 'Đã hủy', 'QC-1', 2), row('C2', 'Đã hủy', 'QC-1', 1)))).fileId)).toEqual({ newLines: 0, updatedLines: 2, duplicateLines: 0, stockMoves: 0 });
    expect(await onHand(o, item)).toBe('-2');
    expect((await moves(o, item)).map((m) => m.order_move)).toEqual(['ship']);
    expect((await orderRows(o)).map((r) => [r.order_no, r.stage])).toEqual([
      ['C1', 'cancelled'],
      ['C2', 'cancelled'],
    ]);
    // Again: nothing more. A line first seen cancelled moved nothing.
    expect(await confirm(o, (await read(o, report(row('C1', 'Đã hủy', 'QC-1', 2), row('C3', 'Đã hủy', 'QC-1', 4)))).fileId)).toEqual({ newLines: 1, updatedLines: 0, duplicateLines: 1, stockMoves: 0 });
    expect(await onHand(o, item)).toBe('-2');
    // The person's answer takes C1's goods back; C2 never shipped, so it has nothing to answer.
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: await lineOf(o, 'C1'), decision: 'back' }, o.member);
    expect(await onHand(o, item)).toBe('0');
    expect((await moves(o, item)).map((m) => m.order_move).sort()).toEqual(['return', 'ship']);
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: await lineOf(o, 'C2'), decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_NOT_OFFERED' });
  });

  it('lists the lines that wait for the answer, keeps "not back" from moving anything, takes one answer per line, and holds the answer in the table (#4355)', async () => {
    const o = await org();
    const other = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('N1', 'Đang giao', 'QC-1', 2), row('N2', 'Đang giao', 'QC-1', 1), row('N3', 'Đang giao', 'QC-1', 4), row('N4', 'Đang giao', 'QC-1', 1)))).fileId);
    await confirm(o, (await read(o, report(row('N1', 'Đã hoàn trả', 'QC-1', 2), row('N2', 'Đã hoàn trả', 'QC-1', 1), row('N3', 'Đang giao', 'QC-1', 4), row('N4', 'Đã hoàn trả', 'QC-1', 1)))).fileId);
    const waiting = async () => (await query<{ returns: Array<{ orderNo: string; quantity: string; itemCode: string; stage: string }> }>(o, 'finance.marketplace.worklist', {}, o.viewer)).returns;
    // N1, N2 and N4 came back; N3 is still on its way and is not asked. The quantity is the shipment's, as a plain number.
    expect((await waiting()).map((r) => [r.orderNo, r.quantity, r.itemCode, r.stage]).sort()).toEqual([
      ['N1', '2', 'QC-1', 'returned'],
      ['N2', '1', 'QC-1', 'returned'],
      ['N4', '1', 'QC-1', 'returned'],
    ]);
    const n1 = await lineOf(o, 'N1');
    const n2 = await lineOf(o, 'N2');
    const n3 = await lineOf(o, 'N3');
    // Who may answer: not a viewer, not a line of another organization, not a line that has not come back.
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: n1, decision: 'back' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(execute(other, 'finance.marketplace_return.decide', { orderLineId: n1, decision: 'back' })).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_NOT_FOUND' });
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: n3, decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_NOT_OFFERED' });
    expect(await onHand(o, item)).toBe('-8');
    // "Not back": nothing moves, the line leaves the list, and the answer cannot be given again or changed to "back".
    const no = await execute<{ decision: string; moveId: string | null }>(o, 'finance.marketplace_return.decide', { orderLineId: n1, decision: 'not_back' }, o.member);
    expect(no).toMatchObject({ decision: 'not_back', moveId: null });
    expect(await onHand(o, item)).toBe('-8');
    expect((await waiting()).map((r) => r.orderNo)).toEqual(['N2', 'N4']);
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: n1, decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_DECIDED' });
    expect((await moves(o, item)).map((m) => m.order_move)).toEqual(['ship', 'ship', 'ship', 'ship']);
    // An agent is not a person: refused, with nothing written.
    await expect(rt.execute('finance.marketplace_return.decide', { orderLineId: n2, decision: 'back' }, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A line with an automatic return move from before this change is not offered and its answer is refused as decided (a move written straight into the table stands for it).
    const legacy = await lineOf(o, 'N4');
    await rows("INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) SELECT org_id, legal_entity_id, item_id, move_date, -quantity, 'order_line', order_line_id, 'return', order_attempt FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'ship'", [o.orgId, legacy]);
    expect((await waiting()).map((r) => r.orderNo)).toEqual(['N2']);
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: legacy, decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_DECIDED' });
    // "Back": one return move, of the shipment's quantity, dated today; a second answer is refused and writes nothing.
    const yes = await execute<{ moveId: string | null }>(o, 'finance.marketplace_return.decide', { orderLineId: n2, decision: 'back' }, o.member);
    expect(yes.moveId).not.toBeNull();
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: n2, decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_DECIDED' });
    // databaseToday() resolves today in Asia/Ho_Chi_Minh, which diverges from UTC CURRENT_DATE between 17:00 and 24:00 UTC.
    const back = await rows<{ one: boolean; today: boolean; order_attempt: number }>(
      "SELECT (quantity = 1) AS one, (move_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS today, order_attempt FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'return'",
      [o.orgId, n2],
    );
    expect(back).toEqual([{ one: true, today: true, order_attempt: 1 }]);
    expect(await onHand(o, item)).toBe('-6');
    expect(await waiting()).toEqual([]);
    // The answer is stored with the member and the time, and the table holds it: no change, no clearing, no answer on a line that has not come back.
    const stored = await rows<{ goods_back: string; by_member: boolean; at_set: boolean }>(
      'SELECT goods_back, (goods_back_by = $2) AS by_member, (goods_back_at IS NOT NULL) AS at_set FROM ludy_finance.channel_order_line WHERE org_id = $1 AND id = $3',
      [o.orgId, o.member, n1],
    );
    expect(stored).toEqual([{ goods_back: 'not_back', by_member: true, at_set: true }]);
    await expect(rows("UPDATE ludy_finance.channel_order_line SET goods_back = 'back' WHERE org_id = $1 AND id = $2", [o.orgId, n1])).rejects.toThrow(/CHANNEL_ORDER_RETURN/);
    await expect(
      rows('UPDATE ludy_finance.channel_order_line SET goods_back = NULL, goods_back_attempt = NULL, goods_back_by = NULL, goods_back_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, n1]),
    ).rejects.toThrow(/CHANNEL_ORDER_RETURN/);
    await expect(
      rows("UPDATE ludy_finance.channel_order_line SET goods_back = 'back', goods_back_attempt = attempt, goods_back_by = $3, goods_back_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, n3, o.member]),
    ).rejects.toThrow(/CHANNEL_ORDER_RETURN/);
  });

  it('refuses to reverse a move of an order line, in the app and in the database, and refuses one of another legal entity', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('G1', 'Đang giao', 'QC-1', 2)))).fileId);
    const [ship] = await rows<{ id: string; order_line_id: string }>("SELECT id, order_line_id FROM ludy_finance.stock_move WHERE org_id = $1 AND order_move = 'ship'", [o.orgId]);
    await expect(execute(o, 'finance.stock_move.reverse', { moveId: ship?.id, reason: 'Nhập nhầm' })).rejects.toMatchObject({ code: 'STOCK_MOVE_ORDER_LINE' });
    // Not even a row written straight to the table gets past the guard.
    await expect(
      rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-11-01', 2, 'reversal', $3)", [o.orgId, item, ship?.id]),
    ).rejects.toThrow(/STOCK_ORDER_REVERSAL/);
    expect(await onHand(o, item)).toBe('-2');
    // A move of an order line is of the line's own legal entity: an item of another entity is refused by the table.
    const other = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, created_by) VALUES ($1, 'Pháp nhân phụ', $2) RETURNING id", [o.orgId, o.owner]))[0]?.id;
    const foreign = await makeItem(o, 'QC-9', { legalEntityId: other });
    await expect(
      rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_line_id, order_move) VALUES ($1, $2, '2026-11-01', -1, 'order_line', $3, 'ship')", [o.orgId, foreign, ship?.order_line_id]),
    ).rejects.toThrow(/STOCK_ORDER_ENTITY/);
  });

  it('assigns a line without teaching its SKU unless asked, so a wrong choice is not repeated by the next report', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('T1', 'Đang giao', 'MA-SAI', 2)))).fileId);
    const [open] = await query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member);
    expect(await execute(o, 'finance.marketplace.assign', { lineId: open?.lineId, itemId: item, factor: '3' }, o.member)).toEqual({ moves: 1 });
    expect(await onHand(o, item)).toBe('-6');
    expect(await rows("SELECT 1 FROM ludy_finance.stock_alias WHERE org_id = $1 AND source = 'shopee'", [o.orgId])).toEqual([]);
    // The next report with the same SKU is not moved by itself: it waits to be assigned again.
    expect(await confirm(o, (await read(o, report(row('T2', 'Đang giao', 'MA-SAI', 1)))).fileId)).toMatchObject({ newLines: 1, stockMoves: 0 });
    expect((await query<unknown[]>(o, 'finance.marketplace.unassigned', {}, o.member)).length).toBe(1);
  });

  it('holds the stage of a line in the table: a shipment only for a line that shipped, a return only for one that came back', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    await confirm(o, (await read(o, report(row('S1', 'Chờ xác nhận', 'QC-1', 1), row('S2', 'Đang giao', 'QC-1', 2), row('S3', 'Đã hủy', 'QC-1', 1)))).fileId);
    const lineOf = async (order: string) => (await rows<{ id: string }>('SELECT l.id FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no = $2', [o.orgId, order]))[0]?.id;
    const insert = (line: string | undefined, move: 'ship' | 'return', quantity: string) =>
      rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_line_id, order_move) VALUES ($1, $2, '2026-11-01', $3, 'order_line', $4, $5)", [o.orgId, item, quantity, line, move]);
    // A placed line and a line cancelled before it shipped move no shipment.
    await expect(insert(await lineOf('S1'), 'ship', '-1')).rejects.toThrow(/STOCK_ORDER_STAGE/);
    await expect(insert(await lineOf('S3'), 'ship', '-1')).rejects.toThrow(/STOCK_ORDER_STAGE/);
    // A shipped line has not come back: no return, whatever its shipment (S2 moved by itself: its SKU is the item's code).
    await expect(insert(await lineOf('S2'), 'return', '2')).rejects.toThrow(/STOCK_ORDER_STAGE/);
    // A line cancelled without shipping passes the stage and is still refused a return with no shipment behind it.
    await expect(insert(await lineOf('S3'), 'return', '1')).rejects.toThrow(/STOCK_ORDER_RETURN/);
    // The ways stock really moves still work: the shipment of S2 exists, and a line cancelled after it shipped brings it back once a person says the goods are back (#4355).
    expect((await moves(o, item)).map((m) => m.order_move)).toEqual(['ship']);
    expect(await confirm(o, (await read(o, report(row('S2', 'Đã hủy', 'QC-1', 2)))).fileId)).toMatchObject({ updatedLines: 1, stockMoves: 0 });
    expect(await onHand(o, item)).toBe('-2');
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: await lineOf('S2'), decision: 'back' }, o.member);
    expect(await onHand(o, item)).toBe('0');
  });

  it('takes a line back from the item it was given: the stock comes back, the line waits again, and a new assignment moves it once more', async () => {
    const o = await org();
    const wrong = await makeItem(o, 'QC-A');
    const right = await makeItem(o, 'QC-B');
    await confirm(o, (await read(o, report(row('X1', 'Đang giao', 'MA-LA', 3)))).fileId);
    const unassigned = () => query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member);
    const [open] = await unassigned();
    const line = open?.lineId as string;
    // A wrong item at a wrong factor, remembered for the platform.
    await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: wrong, factor: '2', teach: true }, o.member);
    expect(await onHand(o, wrong)).toBe('-6');
    const aliases = () => rows("SELECT 1 FROM ludy_finance.stock_alias WHERE org_id = $1 AND source = 'shopee'", [o.orgId]);
    expect(await aliases()).toHaveLength(1);
    const itemOf = async () => (await query<Array<{ orderNo: string; lines: Array<{ itemCode: string | null }> }>>(o, 'finance.marketplace.orders', {}, o.viewer)).find((r) => r.orderNo === 'X1')?.lines[0]?.itemCode;
    expect(await itemOf()).toBe('QC-A');
    // A viewer cannot, and a line with no item has nothing to take back.
    await expect(execute(o, 'finance.marketplace.unassign', { lineId: line }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Unassigned: the stock is what it was, the history stays (the shipment and its reversal), the line waits again and the remembered name stays unless asked to go.
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: line }, o.member)).toEqual({ moves: 1, forgot: false });
    expect(await onHand(o, wrong)).toBe('0');
    expect((await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.stock_move WHERE org_id = $1 AND item_id = $2', [o.orgId, wrong]))[0]?.n).toBe(2);
    expect((await unassigned()).map((l) => l.lineId)).toEqual([line]);
    expect(await itemOf()).toBeNull();
    expect(await aliases()).toHaveLength(1);
    await expect(execute(o, 'finance.marketplace.unassign', { lineId: line }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_LINE_NOT_ASSIGNED' });
    // The right item, once: the stock moves at the new attempt and the line is assigned again.
    expect(await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: right }, o.member)).toEqual({ moves: 1 });
    expect(await onHand(o, right)).toBe('-3');
    expect(await itemOf()).toBe('QC-B');
    await expect(execute(o, 'finance.marketplace.assign', { lineId: line, itemId: right }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_LINE_ASSIGNED' });
    // Taken back again with "forget": the remembered name is A's, not the right item's, so it stays for the lines that carry it.
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: line, forget: true }, o.member)).toEqual({ moves: 1, forgot: false });
    expect(await onHand(o, right)).toBe('0');
    expect(await aliases()).toHaveLength(1);
    // Given to A at the factor it was taught at and taken back with "forget": that name is the one that put the line there, so it goes.
    await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: wrong, factor: '2' }, o.member);
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: line, forget: true }, o.member)).toEqual({ moves: 1, forgot: true });
    expect(await aliases()).toHaveLength(0);
  });

  it('takes back a line that came back too: both of its moves are reversed, a new item takes its shipment, and the question is asked again for the new attempt (#4355)', async () => {
    const o = await org();
    const wrong = await makeItem(o, 'QC-A');
    const right = await makeItem(o, 'QC-B');
    await confirm(o, (await read(o, report(row('Y1', 'Đang giao', 'MA-LA', 2)))).fileId);
    const [open] = await query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member);
    const line = open?.lineId as string;
    await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: wrong }, o.member);
    expect(await confirm(o, (await read(o, report(row('Y1', 'Đã hoàn trả', 'MA-LA', 2)))).fileId)).toMatchObject({ updatedLines: 1, stockMoves: 0 });
    // The person says the goods are back: the shipment and the return are both in the wrong item's book.
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: line, decision: 'back' }, o.member);
    expect(await onHand(o, wrong)).toBe('0');
    // The shipment, its return and their two reversals stay in the book of the wrong item, which ends where it began.
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: line }, o.member)).toEqual({ moves: 2, forgot: false });
    expect(await onHand(o, wrong)).toBe('0');
    expect((await rows<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.stock_move WHERE org_id = $1 AND item_id = $2', [o.orgId, wrong]))[0]?.n).toBe(4);
    // The line is a returned one: the new item takes its shipment only, and the answer is asked again for the new attempt; "back" then returns it.
    expect(await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: right }, o.member)).toEqual({ moves: 1 });
    expect((await moves(o, right)).map((m) => m.order_move)).toEqual(['ship']);
    expect(await onHand(o, right)).toBe('-2');
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: line, decision: 'back' }, o.member);
    expect((await moves(o, right)).map((m) => m.order_move).sort()).toEqual(['return', 'ship']);
    expect(await onHand(o, right)).toBe('0');
  });

  it('does not put a line taken back on the same item by the next report, and forgets only the name that put it there', async () => {
    const o = await org();
    const a = await makeItem(o, 'QC-A');
    const b = await makeItem(o, 'QC-B');
    await confirm(o, (await read(o, report(row('W1', 'Đang giao', 'MA-LA', 3)))).fileId);
    const [open] = await query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member);
    const line = open?.lineId as string;
    // Assigned to A and remembered; taken back without forgetting. Reports overlap: the next one names the same order, and the remembered name must not move the line again.
    await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: a, factor: '2', teach: true }, o.member);
    await execute(o, 'finance.marketplace.unassign', { lineId: line }, o.member);
    expect(await confirm(o, (await read(o, report(row('W1', 'Đang giao', 'MA-LA', 3), row('W2', 'Đang giao', 'MA-LA', 1)))).fileId)).toMatchObject({ newLines: 1, duplicateLines: 1, stockMoves: 1 });
    // W2 is new and takes the remembered name (attempt 1); W1 waits for a person.
    expect(await onHand(o, a)).toBe('-2');
    expect((await query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member)).map((l) => l.lineId)).toEqual([line]);
    // Assigned to B by hand without teaching: the remembered name belongs to A, so forgetting it with this unassign is not done.
    await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: b, factor: '1' }, o.member);
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: line, forget: true }, o.member)).toEqual({ moves: 1, forgot: false });
    expect(await rows("SELECT 1 FROM ludy_finance.stock_alias WHERE org_id = $1 AND source = 'shopee'", [o.orgId])).toHaveLength(1);
  });

  it('forgets the name that put a line on its item even when the factor does not divide back from the rounded quantity', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-A');
    await confirm(o, (await read(o, report(row('R1', 'Đang giao', 'MA-LA', 0.5)))).fileId);
    const [open] = await query<Array<{ lineId: string }>>(o, 'finance.marketplace.unassigned', {}, o.member);
    // A third of a unit per unit of the report: half a unit goes out as 0.166667 (rounded), which divided by 0.5 is not 0.333333.
    await execute(o, 'finance.marketplace.assign', { lineId: open?.lineId, itemId: item, factor: '0.333333', teach: true }, o.member);
    expect(await onHand(o, item)).toBe('-0.166667');
    expect(await execute(o, 'finance.marketplace.unassign', { lineId: open?.lineId, forget: true }, o.member)).toEqual({ moves: 1, forgot: true });
    expect(await rows("SELECT 1 FROM ludy_finance.stock_alias WHERE org_id = $1 AND source = 'shopee'", [o.orgId])).toHaveLength(0);
  });

  it('has nothing to take back from a line cancelled after it shipped: its goods are the answer of "goods back?", not an assignment (#4355)', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-A');
    await confirm(o, (await read(o, report(row('V1', 'Đang giao', 'QC-A', 2)))).fileId);
    await confirm(o, (await read(o, report(row('V1', 'Đã hủy', 'QC-A', 2)))).fileId);
    expect(await onHand(o, item)).toBe('-2');
    const [v1] = await rows<{ id: string }>("SELECT l.id FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no = 'V1'", [o.orgId]);
    await expect(execute(o, 'finance.marketplace.unassign', { lineId: v1?.id }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_LINE_CANCELLED' });
  });

  it('holds the attempt of a line in the table: no reversal of live stock by itself, no jump of the attempt, no raise without the reversals, no move at a stale attempt', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-A');
    await confirm(o, (await read(o, report(row('Z1', 'Đang giao', 'MA-LA', 3), row('Z2', 'Đang giao', 'MA-KHAC', 1)))).fileId);
    const lineOf = async (order: string) => (await rows<{ id: string }>('SELECT l.id FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no = $2', [o.orgId, order]))[0]?.id as string;
    const assigned = await lineOf('Z1');
    const waiting = await lineOf('Z2');
    await execute(o, 'finance.marketplace.assign', { lineId: assigned, itemId: item }, o.member);
    const [ship] = await rows<{ id: string }>("SELECT id FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'ship'", [o.orgId, assigned]);
    // A reversal of the live shipment, by the app and by the table.
    await expect(execute(o, 'finance.stock_move.reverse', { moveId: ship?.id, reason: 'Nhập nhầm' }, o.member)).rejects.toMatchObject({ code: 'STOCK_MOVE_ORDER_LINE' });
    await expect(rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-11-01', 3, 'reversal', $3)", [o.orgId, item, ship?.id])).rejects.toThrow(/STOCK_ORDER_REVERSAL/);
    // The attempt goes up by one, and only while the live attempt has a shipment.
    await expect(rows('UPDATE ludy_finance.channel_order_line SET attempt = 2 WHERE org_id = $1 AND id = $2', [o.orgId, waiting])).rejects.toThrow(/CHANNEL_ORDER_ATTEMPT/);
    await expect(rows('UPDATE ludy_finance.channel_order_line SET attempt = 3 WHERE org_id = $1 AND id = $2', [o.orgId, assigned])).rejects.toThrow(/CHANNEL_ORDER_ATTEMPT/);
    // Raised alone, without the reversals of the attempt it leaves, it does not commit.
    await expect(rows('UPDATE ludy_finance.channel_order_line SET attempt = 2 WHERE org_id = $1 AND id = $2', [o.orgId, assigned])).rejects.toThrow(/CHANNEL_ORDER_ATTEMPT/);
    expect((await rows<{ attempt: number }>('SELECT attempt FROM ludy_finance.channel_order_line WHERE org_id = $1 AND id = $2', [o.orgId, assigned]))[0]?.attempt).toBe(1);
    // A move at an attempt the line is not at, and a second shipment at the live one.
    await expect(rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) VALUES ($1, $2, '2026-11-01', -1, 'order_line', $3, 'ship', 2)", [o.orgId, item, waiting])).rejects.toThrow(/STOCK_ORDER_ATTEMPT/);
    await expect(rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) VALUES ($1, $2, '2026-11-01', -3, 'order_line', $3, 'ship', 1)", [o.orgId, item, assigned])).rejects.toThrow(/stock_move_order_attempt_uq/);
    // Only a move of an order line carries an attempt above 1.
    await expect(rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_attempt) VALUES ($1, $2, '2026-11-01', 1, 'manual', 2)", [o.orgId, item])).rejects.toThrow(/stock_move_source_ck/);
  });

  it('reads the attempt of a line with its row held: a return at the attempt an uncommitted raise is leaving waits, then fails, and no stock is left over', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-RACE');
    await confirm(o, (await read(o, report(row('R1', 'Đang giao', 'MA-RACE', 3)))).fileId);
    const [line] = await rows<{ id: string }>('SELECT id FROM ludy_finance.channel_order_line WHERE org_id = $1', [o.orgId]);
    await execute(o, 'finance.marketplace.assign', { lineId: line?.id, itemId: item }, o.member);
    const [ship] = await rows<{ id: string; back: string }>("SELECT id, (-quantity)::text AS back FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'ship'", [o.orgId, line?.id]);
    // The line came back and its return is not stored yet.
    await rows("UPDATE ludy_finance.channel_order_line SET stage = 'returned' WHERE org_id = $1 AND id = $2", [o.orgId, line?.id]);
    const connect = async () => {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      return c;
    };
    const t1 = await connect();
    const t2 = await connect();
    try {
      // T1 raises the attempt and reverses the shipment, and does not commit yet.
      await t1.query('BEGIN');
      await t1.query('UPDATE ludy_finance.channel_order_line SET attempt = 2 WHERE org_id = $1 AND id = $2', [o.orgId, line?.id]);
      await t1.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, '2026-11-01', $3, 'reversal', $4)", [o.orgId, item, ship?.back, ship?.id]);
      // T2 stores the return at the old attempt: it must wait for T1.
      await t2.query('BEGIN');
      const pid = (await t2.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const late = t2
        .query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) VALUES ($1, $2, '2026-11-02', $3, 'order_line', $4, 'return', 1)", [o.orgId, item, ship?.back, line?.id])
        .then(() => null, (e: Error) => e);
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        waiting = (await rows<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid]))[0]?.n === '1';
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(waiting).toBe(true);
      await t1.query('COMMIT');
      expect((await late)?.message).toMatch(/STOCK_ORDER_ATTEMPT/);
      await t2.query('ROLLBACK');
    } finally {
      await t1.end();
      await t2.end();
    }
    // The shipment and its reversal cancel out: no return of the attempt that was left.
    expect((await rows<{ zero: boolean }>('SELECT COALESCE(sum(quantity), 0) = 0 AS zero FROM ludy_finance.stock_move WHERE org_id = $1 AND item_id = $2', [o.orgId, item]))[0]?.zero).toBe(true);
    expect((await rows<{ n: string }>("SELECT count(*)::text AS n FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'return'", [o.orgId, line?.id]))[0]?.n).toBe('0');
  });

  it('writes the shipment of a line whose day is in a closed month on today, in the open month', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-CL');
    await confirm(o, (await read(o, report(row('K1', 'Đang giao', 'MA-CL', 3)))).fileId);
    // October, the month of the order, is closed before the line is assigned (the rows a close leaves are written by the database owner).
    const [entity] = await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [o.orgId]);
    await rows('INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, $3, 0)', [o.orgId, entity?.id, '2026-10-01']);
    const [line] = await rows<{ id: string }>('SELECT id FROM ludy_finance.channel_order_line WHERE org_id = $1', [o.orgId]);
    await execute(o, 'finance.marketplace.assign', { lineId: line?.id, itemId: item }, o.member);
    const [ship] = await rows<{ move_date: string; today: string }>(
      "SELECT move_date::text AS move_date, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today FROM ludy_finance.stock_move WHERE org_id = $1 AND order_line_id = $2 AND order_move = 'ship'",
      [o.orgId, line?.id],
    );
    expect(ship?.move_date).toBe(ship?.today);
  });

  it('lists the confirmed orders for every role, and the shipped lines that name no item, and assigns one: the shipment, the return, the SKU taught for the platform', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    const first = await read(o, report(row('U1', 'Đang giao', 'LẠ-7', 3), row('U2', 'Hoàn thành', 'QC-1', 1), row('U3', 'Chờ xác nhận', 'LẠ-8', 1)));
    await confirm(o, first.fileId);
    // The orders: every role reads them, newest first, with the item a shipped line moved and no buyer value.
    const orders = await query<Array<{ orderNo: string; platform: string; stage: string; lines: Array<{ id: string; sku: string | null; itemCode: string | null; stage: string }> }>>(o, 'finance.marketplace.orders', {}, o.viewer);
    expect(orders.map((r) => [r.orderNo, r.stage]).sort()).toEqual([
      ['U1', 'shipped'],
      ['U2', 'completed'],
      ['U3', 'placed'],
    ]);
    expect(orders.find((r) => r.orderNo === 'U2')?.lines[0]).toMatchObject({ sku: 'QC-1', itemCode: 'QC-1' });
    for (const value of Object.values(BUYER)) expect(JSON.stringify(orders)).not.toContain(value);
    expect((await query<unknown[]>(o, 'finance.marketplace.orders', { stage: 'placed' }, o.viewer)).length).toBe(1);
    expect((await query<unknown[]>(o, 'finance.marketplace.orders', { platform: 'lazada' }, o.viewer)).length).toBe(0);
    // The shipped line that names no item waits; the placed one is not listed (it moves nothing yet).
    const open = await query<Array<{ lineId: string; sku: string | null; stage: string; quantity: string }>>(o, 'finance.marketplace.unassigned', {}, o.viewer);
    expect(open.map((l) => [l.sku, l.stage, l.quantity])).toEqual([['LẠ-7', 'shipped', '3']]);
    const line = open[0]?.lineId as string;
    await expect(execute(o, 'finance.marketplace.assign', { lineId: line, itemId: item, factor: '2' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A line that has not shipped has nothing to move.
    const placed = orders.find((r) => r.orderNo === 'U3')?.lines[0]?.id as string;
    await expect(execute(o, 'finance.marketplace.assign', { lineId: placed, itemId: item }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_LINE_NOT_SHIPPED' });
    // Assigned at a factor of two bottles to the unit: three units are six, taken out once, and the SKU is taught for the platform.
    // The SKU is taught only when asked (a wrong one cannot be undone yet, #2633): this one is, so the next report with it moves by itself.
    expect(await execute(o, 'finance.marketplace.assign', { lineId: line, itemId: item, factor: '2', teach: true }, o.member)).toEqual({ moves: 1 });
    expect(await onHand(o, item)).toBe('-7');
    expect(await query(o, 'finance.marketplace.unassigned', {}, o.member)).toEqual([]);
    await expect(execute(o, 'finance.marketplace.assign', { lineId: line, itemId: item }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_LINE_ASSIGNED' });
    // Next time the same SKU moves by itself, at the same factor.
    const second = await read(o, report(row('U4', 'Đang giao', 'LẠ-7', 1)));
    expect(await confirm(o, second.fileId)).toMatchObject({ newLines: 1, stockMoves: 1 });
    expect(await onHand(o, item)).toBe('-9');
    // A return of the assigned line moves nothing by itself; the person's answer brings back what the shipment took, through the same item (#4355).
    expect(await confirm(o, (await read(o, report(row('U1', 'Đã hoàn trả', 'LẠ-7', 3)))).fileId)).toMatchObject({ updatedLines: 1, stockMoves: 0 });
    expect(await onHand(o, item)).toBe('-9');
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: line, decision: 'back' }, o.member);
    expect(await onHand(o, item)).toBe('-3');
  });

  it('reads for the coworker only the product name and the SKU of the unassigned lines of the entity, and the entity\'s active items (#2686)', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-1');
    const inactive = await makeItem(o, 'QC-OLD');
    await execute(o, 'finance.stock_item.set_active', { itemId: inactive, active: false }, o.owner);
    // S1 shipped and unnamed: unassigned. S2 shipped with a SKU that is an item code: moved by itself, not unassigned. S3 only placed, S4 cancelled: nothing to move.
    await confirm(o, (await read(o, report(row('S1', 'Đang giao', 'LẠ-7', 3), row('S2', 'Hoàn thành', 'QC-1', 1), row('S3', 'Chờ xác nhận', 'LẠ-8', 1), row('S4', 'Đã hủy', 'LẠ-9', 1)))).fileId);
    const lineIdOf = async (org: Org, orderNo: string) =>
      (await rows<{ id: string }>('SELECT l.id FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no = $2', [org.orgId, orderNo]))[0]?.id as string;
    const [s1, s2, s3, s4] = [await lineIdOf(o, 'S1'), await lineIdOf(o, 'S2'), await lineIdOf(o, 'S3'), await lineIdOf(o, 'S4')];
    const [entity] = await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [o.orgId]);
    const ask = (lineIds: string[], user = o.member) => query<{ lines: Array<{ lineId: string; text: string }>; items: Array<{ id: string; code: string; name: string; unit: string }> }>(o, 'finance.marketplace.suggest_source', { legalEntityId: entity?.id, lineIds }, user);
    // Only the unassigned line is read, with its product name and SKU as one text; the assigned, placed and cancelled ones are left out, never read.
    const source = await ask([s1, s2, s3, s4]);
    expect(source.lines).toEqual([{ lineId: s1, text: 'Sản phẩm LẠ-7 SKU LẠ-7' }]);
    // The items are the entity's active ones.
    expect(source.items.map((i) => i.id)).toContain(item);
    expect(source.items.map((i) => i.id)).not.toContain(inactive);
    // Nothing of the order or the buyer is in what the model may see: no order number, buyer, phone, address, email, date, price or amount.
    const text = JSON.stringify(source);
    for (const value of [...Object.values(BUYER), 'S1', 'S2', '2026-10-30']) expect(text).not.toContain(value);
    expect(Object.keys(source).sort()).toEqual(['items', 'lines']);
    expect(Object.keys(source.lines[0] ?? {}).sort()).toEqual(['lineId', 'text']);
    // A line of another org is not found; one that was assigned meanwhile drops out.
    const other = await org();
    await confirm(other, (await read(other, report(row('X1', 'Đang giao', 'LẠ-7', 1)))).fileId);
    const foreign = await lineIdOf(other, 'X1');
    expect((await ask([foreign])).lines).toEqual([]);
    await execute(o, 'finance.marketplace.assign', { lineId: s1, itemId: item, factor: '1' }, o.member);
    expect((await ask([s1])).lines).toEqual([]);
    // Another legal entity's lines are not read through this entity.
    const second = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, created_by) VALUES ($1, 'Pháp nhân phụ', $2) RETURNING id", [o.orgId, o.owner]))[0]?.id;
    await confirm(o, (await read(o, report(row('S5', 'Đang giao', 'LẠ-5', 1)))).fileId);
    const s5 = await lineIdOf(o, 'S5');
    const viaSecond = await query<{ lines: unknown[] }>(o, 'finance.marketplace.suggest_source', { legalEntityId: second, lineIds: [s5] }, o.member);
    expect(viaSecond.lines).toEqual([]);
    // A viewer may not ask; more than ten lines or none is refused by the input.
    await expect(ask([s5], o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(ask([])).rejects.toBeDefined();
    await expect(ask(Array.from({ length: 11 }, () => randomUUID()))).rejects.toBeDefined();
  });

  it('applies the factor of a name taught for the platform, and reads a SKU as an item code without case', async () => {
    const o = await org();
    const item = await makeItem(o, 'Nuoc-Chai', { unit: 'chai' });
    await execute(o, 'finance.stock_alias.teach', { itemId: item, source: 'shopee', key: 'NUOC-THUNG', factor: '12' });
    const read1 = await read(o, report(row('F1', 'Đang giao', 'nuoc-chai', 3), row('F2', 'Đang giao', 'NUOC-THUNG', 2)));
    expect(await confirm(o, read1.fileId)).toMatchObject({ newLines: 2, stockMoves: 2 });
    // Three bottles by the code and two cartons of twelve by the taught name.
    expect(await onHand(o, item)).toBe('-27');
  });

  it('stores nothing when a member skips the report, and nothing for a file that is no report or has rows it cannot read', async () => {
    const o = await org();
    const skipped = await read(o, report(row('S1', 'Đang giao', 'QC-1', 1)));
    await execute(o, 'finance.marketplace.reject', { fileId: skipped.fileId }, o.member);
    expect(await orderRows(o)).toEqual([]);
    await expect(confirm(o, skipped.fileId)).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_STAGED' });
    // A generic sheet is not handled: the worker goes on to the other readers, and no run is recorded here.
    const none = await read(o, buildXlsx([['nothing', 'here'], ['a', 'b']]));
    expect(none.handled).toBe(false);
    expect(await rows('SELECT 1 FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2', [o.orgId, none.fileId])).toEqual([]);
    // A row with a quantity that is not one stops the file: a failed read that names the row, and nothing staged.
    const bad = await read(o, report(row('B1', 'Đang giao', 'QC-1', 1), row('B2', 'Đang giao', 'QC-1', 0)));
    expect(bad.handled).toBe(true);
    const failed = (await rows<{ status: string; error: string }>('SELECT status, error FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version DESC LIMIT 1', [o.orgId, bad.fileId]))[0];
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('dòng 4') });
    expect(await orderRows(o)).toEqual([]);
  });

  it('keeps one entity\'s orders apart from another\'s and holds no buyer value in any stored row', async () => {
    const o = await org();
    const only = await read(o, report(row('E1', 'Đang giao', 'QC-1', 1)));
    expect(only.handled).toBe(true);
    await confirm(o, only.fileId);
    const stored = await rows<{ t: string }>(
      `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) FROM ludy_finance.channel_order_line l WHERE l.org_id = $1)::text || (SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) FROM ludy_finance.channel_order c WHERE c.org_id = $1)::text AS t`,
      [o.orgId],
    );
    for (const value of Object.values(BUYER)) expect(stored[0]?.t).not.toContain(value);
    // The audit rows and the activity of the file carry no buyer value either.
    const audit = await rows<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.marketplace.confirm'`, [o.orgId]);
    for (const value of Object.values(BUYER)) expect(JSON.stringify(audit)).not.toContain(value);
    // Another org sees none of it.
    const other = await org();
    expect(await orderRows(other)).toEqual([]);
    expect(await query(other, 'finance.marketplace.staged', {}, other.member)).toEqual([]);
  });

  it('flags TikTok system-cancelled post-collection parcels as lostParcel, never restocks until a return arrives, and enforces SQL/return guards', async () => {
    const o = await org();
    const lostSku = 'TT-LOST-SKU';
    const okSku = 'TT-OK-SKU';
    const lostItem = await makeItem(o, lostSku);
    const okItem = await makeItem(o, okSku);

    const TT_KEY = { appKey: '123abc', appSecret: 'helloworld', accessToken: 'TTP_access_token_1' };
    const TT_CIPHER = 'GCP_XF90igAAAABh00qsWgtvOiGFNqyubMt3';
    const TT_SECRET = JSON.stringify({ ...TT_KEY, shopCipher: TT_CIPHER, shopId: '7000714532876273420' });
    const TT_NOW = Date.parse('2026-11-21T08:00:00Z');
    const sec = Math.floor(TT_NOW / 1000) - 3600;

    const lostLine = fakeTiktokLine({ seller_sku: lostSku, display_status: 'CANCELLED', cancel_user: 'SYSTEM' });
    const lostOrder = fakeTiktokOrder({ id: '576461413038710001', status: 'CANCELLED', update_time: sec + 10, collection_time: sec - 500, rts_time: sec - 900, line_items: [lostLine] });
    const okOrder = fakeTiktokOrder({ id: '576461413038710002', status: 'IN_TRANSIT', update_time: sec + 20, collection_time: sec - 400, rts_time: sec - 800, line_items: [fakeTiktokLine({ seller_sku: okSku, display_status: 'IN_TRANSIT' })] });
    const preOrder = fakeTiktokOrder({ id: '576461413038710003', status: 'CANCELLED', update_time: sec + 30, line_items: [fakeTiktokLine({ seller_sku: lostSku, display_status: 'CANCELLED', cancel_user: 'SYSTEM' })] });

    const fake1 = fakeTiktok({ ...TT_KEY, shops: [fakeTiktokShop()], now: () => TT_NOW, orders: [lostOrder, okOrder, preOrder] });
    const provider1 = tiktokMarketplace({ fetch: hostBoundFetch(TIKTOK_HOSTS, fake1.fetch), now: () => new Date(TT_NOW), sleep: async () => undefined });
    const page1 = parseMarketplaceOrderPage(await provider1.listOrders(TT_SECRET, 'tiktok_shop', null));
    expect(page1).not.toBeNull();
    const csv1 = marketplaceOrdersCsv('tiktok_shop', page1!.orders, '0192a000-0000-7000-8000-000000000001');

    const read1 = await read(o, new TextEncoder().encode(csv1), 'tiktok-poll-1.csv', 'text/csv');
    expect(read1.handled).toBe(true);
    const staged1 = await query<Array<{ fileId: string; summary: { lostParcels?: number } }>>(o, 'finance.marketplace.staged', {}, o.member);
    expect(staged1[0]?.summary.lostParcels).toBe(1);
    expect(await confirm(o, read1.fileId)).toMatchObject({ newLines: 3, stockMoves: 2 });

    expect(await onHand(o, lostItem)).toBe('-1');
    expect(await onHand(o, okItem)).toBe('-1');
    expect(await moves(o, lostItem)).toEqual([{ order_move: 'ship', quantity: '-1.000000' }]);

    const orders1 = await query<Array<{ orderNo: string; stage: string; lines: Array<{ id: string; stage: string; lostParcel: boolean }> }>>(o, 'finance.marketplace.orders', { platform: 'tiktok_shop' }, o.member);
    const lostRow = orders1.find((ord) => ord.orderNo === '576461413038710001')?.lines[0];
    const okRow = orders1.find((ord) => ord.orderNo === '576461413038710002')?.lines[0];
    const preRow = orders1.find((ord) => ord.orderNo === '576461413038710003')?.lines[0];
    expect(lostRow).toMatchObject({ stage: 'shipped', lostParcel: true });
    expect(okRow).toMatchObject({ stage: 'shipped', lostParcel: false });
    expect(preRow).toMatchObject({ stage: 'cancelled', lostParcel: false });

    // Lost parcel is never offered for return-to-stock and decide refuses it.
    const worklist1 = await query<{ returns: Array<{ orderLineId: string }> }>(o, 'finance.marketplace.worklist', {}, o.member);
    expect(worklist1.returns.map((r) => r.orderLineId)).not.toContain(lostRow!.id);
    await expect(execute(o, 'finance.marketplace_return.decide', { orderLineId: lostRow!.id, decision: 'back' }, o.member)).rejects.toMatchObject({ code: 'MARKETPLACE_RETURN_NOT_OFFERED' });

    // Database guards refuse cancelling a lost line or writing a return stock move while lost_parcel is true.
    await expect(rows("UPDATE ludy_finance.channel_order_line SET stage = 'cancelled' WHERE org_id = $1 AND id = $2", [o.orgId, lostRow!.id])).rejects.toThrow(/CHANNEL_ORDER_STAGE/);
    await expect(
      rows(
        "INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, order_line_id, order_move, order_attempt) SELECT org_id, legal_entity_id, $3, '2026-11-21'::date, 1, 'order_line', id, 'return', attempt FROM ludy_finance.channel_order_line WHERE org_id = $1 AND id = $2",
        [o.orgId, lostRow!.id, lostItem],
      ),
    ).rejects.toThrow(/STOCK_ORDER_STAGE/);

    // A later report with Cancelled for the same order does not overwrite lost_parcel or restock.
    const staleCsv = marketplaceOrdersCsv(
      'tiktok_shop',
      [{ orderNo: '576461413038710001', orderedAt: '2026-11-20', shippedAt: null, deliveredAt: null, stage: 'cancelled', lines: [{ lineKey: String(lostLine.id), sku: lostSku, itemName: 'Áo thun mẫu', quantity: '1', unitPrice: '180000', amount: '150000' }] }],
      '0192a000-0000-7000-8000-000000000002',
    );
    const readStale = await read(o, new TextEncoder().encode(staleCsv), 'tiktok-stale.csv', 'text/csv');
    expect(await confirm(o, readStale.fileId)).toMatchObject({ newLines: 0, updatedLines: 0, duplicateLines: 1, stockMoves: 0 });
    expect(await onHand(o, lostItem)).toBe('-1');

    // A later RETURN_AND_REFUND (goods back) from TikTok moves stage to returned and clears lost_parcel, allowing a person to decide goods_back.
    const fake2 = fakeTiktok({
      ...TT_KEY,
      shops: [fakeTiktokShop()],
      now: () => TT_NOW,
      orders: [lostOrder],
      returns: [fakeTiktokReturn({ order_id: lostOrder.id, update_time: sec + 50, return_line_items: [{ order_line_item_id: lostLine.id }] })],
    });
    const provider2 = tiktokMarketplace({ fetch: hostBoundFetch(TIKTOK_HOSTS, fake2.fetch), now: () => new Date(TT_NOW), sleep: async () => undefined });
    const page2 = parseMarketplaceOrderPage(await provider2.listOrders(TT_SECRET, 'tiktok_shop', null));
    const csv2 = marketplaceOrdersCsv('tiktok_shop', page2!.orders, '0192a000-0000-7000-8000-000000000003');
    const read2 = await read(o, new TextEncoder().encode(csv2), 'tiktok-poll-2.csv', 'text/csv');
    expect(await confirm(o, read2.fileId)).toMatchObject({ newLines: 0, updatedLines: 1, stockMoves: 0 });

    const orders2 = await query<Array<{ orderNo: string; stage: string; lines: Array<{ id: string; stage: string; lostParcel: boolean }> }>>(o, 'finance.marketplace.orders', { platform: 'tiktok_shop' }, o.member);
    expect(orders2.find((ord) => ord.orderNo === '576461413038710001')?.lines[0]).toMatchObject({ stage: 'returned', lostParcel: false });

    const worklist2 = await query<{ returns: Array<{ orderLineId: string }> }>(o, 'finance.marketplace.worklist', {}, o.member);
    expect(worklist2.returns.map((r) => r.orderLineId)).toContain(lostRow!.id);
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: lostRow!.id, decision: 'back' }, o.member);
    expect(await onHand(o, lostItem)).toBe('0');

    // Zero buyer/reason free text stored anywhere in orders, extractions, or audits.
    const dump = await rows<{ t: string }>(
      `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) FROM ludy_finance.channel_order_line l WHERE l.org_id = $1)::text || (SELECT coalesce(jsonb_agg(e.result), '[]'::jsonb) FROM ludy_kernel.extraction e WHERE e.org_id = $1)::text AS t`,
      [o.orgId],
    );
    expect(dump[0]?.t).not.toContain('Nguyễn Văn Thử');
    expect(dump[0]?.t).not.toContain('Không vừa');
  });

  it('flags Lazada lost/damaged/scrapped parcels across poll updates with zero duplicate ship move, zero restock, and clears on shipped_back_success', async () => {
    const o = await org();
    const skuA = 'LZ-SKU-1';
    const skuB = 'LZ-SKU-2';
    const itemA = await makeItem(o, skuA);
    const itemB = await makeItem(o, skuB);

    const LZ_KEY = { appKey: '123456', appSecret: 'helloworld', accessToken: '50000000001abcDEF' };
    const LZ_SECRET = JSON.stringify(LZ_KEY);
    const LZ_NOW = Date.parse('2026-11-10T03:00:00Z');
    const LZ_CONN = '0192a000-0000-7000-8000-000000000009';

    // Poll 1: order 1 starts shipping (not yet lost), order 2 arrives directly as package_scrapped, order 3 arrives as lost_by_3pl.
    const fake1 = fakeLazada({
      ...LZ_KEY,
      orders: [
        fakeLazadaOrder({ id: '9001', number: '9109000001', updatedAt: '2026-11-09T10:00:00+07:00' }, [{ id: '900101', sku: skuA, status: 'shipping' }]),
        fakeLazadaOrder({ id: '9002', number: '9109000002', updatedAt: '2026-11-09T10:05:00+07:00' }, [{ id: '900201', sku: skuB, status: 'package_scrapped' }]),
        fakeLazadaOrder({ id: '9003', number: '9109000003', updatedAt: '2026-11-09T10:06:00+07:00' }, [{ id: '900301', sku: skuB, status: 'lost_by_3pl' }]),
      ],
    });
    const lp1 = parseMarketplaceOrderPage(await lazadaMarketplace({ fetch: hostBoundFetch(LAZADA_HOSTS, fake1.fetch), now: () => new Date(LZ_NOW), sleep: async () => undefined }).listOrders(LZ_SECRET, 'lazada', null));
    const csv1 = marketplaceOrdersCsv('lazada', lp1!.orders, LZ_CONN);
    const r1 = await read(o, new TextEncoder().encode(csv1), 'lazada-poll-1.csv', 'text/csv');
    expect(await confirm(o, r1.fileId)).toMatchObject({ newLines: 3, stockMoves: 3 });
    expect(await onHand(o, itemA)).toBe('-1');
    expect(await onHand(o, itemB)).toBe('-2');

    // Poll 2: order 1 updates from shipping to damaged_by_3pl (same stage `shipped`, now flagged lostParcel: true); bytes differ only via preamble row.
    const fake2 = fakeLazada({
      ...LZ_KEY,
      orders: [fakeLazadaOrder({ id: '9001', number: '9109000001', updatedAt: '2026-11-09T12:00:00+07:00' }, [{ id: '900101', sku: skuA, status: 'damaged_by_3pl' }])],
    });
    const lp2 = parseMarketplaceOrderPage(await lazadaMarketplace({ fetch: hostBoundFetch(LAZADA_HOSTS, fake2.fetch), now: () => new Date(LZ_NOW), sleep: async () => undefined }).listOrders(LZ_SECRET, 'lazada', null));
    const csv2 = marketplaceOrdersCsv('lazada', lp2!.orders, LZ_CONN);
    const r2 = await read(o, new TextEncoder().encode(csv2), 'lazada-poll-2.csv', 'text/csv');
    expect(await confirm(o, r2.fileId)).toMatchObject({ newLines: 0, updatedLines: 1, stockMoves: 0 });
    expect(await onHand(o, itemA)).toBe('-1');

    const listed = await query<Array<{ orderNo: string; lines: Array<{ id: string; stage: string; lostParcel: boolean }> }>>(o, 'finance.marketplace.orders', { platform: 'lazada' }, o.member);
    expect(listed.find((x) => x.orderNo === '9109000001')?.lines[0]).toMatchObject({ stage: 'shipped', lostParcel: true });
    expect(listed.find((x) => x.orderNo === '9109000002')?.lines[0]).toMatchObject({ stage: 'shipped', lostParcel: true });
    expect(listed.find((x) => x.orderNo === '9109000003')?.lines[0]).toMatchObject({ stage: 'shipped', lostParcel: true });
    expect(await moves(o, itemA)).toEqual([{ order_move: 'ship', quantity: '-1.000000' }]);

    // Poll 3: order 2 returns via shipped_back_success (stage returned) and order 3 ends delivered (stage completed); both clear lost_parcel to false.
    const fake3 = fakeLazada({
      ...LZ_KEY,
      orders: [
        fakeLazadaOrder({ id: '9002', number: '9109000002', updatedAt: '2026-11-09T14:00:00+07:00' }, [{ id: '900201', sku: skuB, status: 'shipped_back_success' }]),
        fakeLazadaOrder({ id: '9003', number: '9109000003', updatedAt: '2026-11-09T14:05:00+07:00' }, [{ id: '900301', sku: skuB, status: 'delivered' }]),
      ],
    });
    const lp3 = parseMarketplaceOrderPage(await lazadaMarketplace({ fetch: hostBoundFetch(LAZADA_HOSTS, fake3.fetch), now: () => new Date(LZ_NOW), sleep: async () => undefined }).listOrders(LZ_SECRET, 'lazada', null));
    const csv3 = marketplaceOrdersCsv('lazada', lp3!.orders, LZ_CONN);
    const r3 = await read(o, new TextEncoder().encode(csv3), 'lazada-poll-3.csv', 'text/csv');
    expect(await confirm(o, r3.fileId)).toMatchObject({ newLines: 0, updatedLines: 2, stockMoves: 0 });

    const listedAfter = await query<Array<{ orderNo: string; lines: Array<{ id: string; stage: string; lostParcel: boolean }> }>>(o, 'finance.marketplace.orders', { platform: 'lazada' }, o.member);
    expect(listedAfter.find((x) => x.orderNo === '9109000002')?.lines[0]).toMatchObject({ stage: 'returned', lostParcel: false });
    expect(listedAfter.find((x) => x.orderNo === '9109000003')?.lines[0]).toMatchObject({ stage: 'completed', lostParcel: false });
    expect(await onHand(o, itemB)).toBe('-2');

    // Buyer details planted in fakeLazada never reach stored DB rows.
    const stored = await rows<{ t: string }>(
      `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) FROM ludy_finance.channel_order_line l WHERE l.org_id = $1)::text || (SELECT coalesce(jsonb_agg(c), '[]'::jsonb) FROM ludy_finance.channel_order c WHERE c.org_id = $1)::text AS t`,
      [o.orgId],
    );
    expect(stored[0]?.t).not.toContain('Nguyễn Văn Thử');
    expect(stored[0]?.t).not.toContain('0912345678');
  });

  it('keeps both stored quantities and moves 2 units when a Shopee order with two lines of one SKU returns only the quantity-2 line (#4288)', async () => {
    const o = await org();
    const sku = 'QC-SAME';
    const item = await makeItem(o, sku);

    const SHP_KEY = { partnerId: '1000012', partnerKey: 'test-only-partner-key', shopId: '77777', accessToken: 'SHP_access' };
    const SHP_SECRET = JSON.stringify(SHP_KEY);
    const SHP_NOW = Date.parse('2026-11-21T08:00:00Z');
    const SHP_CONN = '0192a000-0000-7000-8000-000000000010';
    const DAY = 86_400_000;
    const HOUR = 3_600_000;

    const shopeeOrder = fakeShopeeOrder({
      sn: '2611A0001',
      status: 'COMPLETED',
      createdMs: SHP_NOW - 5 * DAY,
      updatedMs: SHP_NOW - 2 * HOUR,
      pickupDoneMs: SHP_NOW - 4 * DAY,
      items: [
        { itemId: 2600144043, modelId: 5074620257, name: 'Áo thun mẫu', modelName: 'Size S', itemSku: sku, modelSku: sku, quantity: 1, original: '100000', discounted: '100000' },
        { itemId: 2600144045, modelId: 5074620259, name: 'Áo thun mẫu', modelName: 'Size L', itemSku: sku, modelSku: sku, quantity: 2, original: '100000', discounted: '100000' },
      ],
    });

    // Poll 1: both lines arrive completed (row 1 qty 1, row 2 qty 2).
    const fake1 = fakeShopee({ ...SHP_KEY, raws: [shopeeOrder], returns: [], now: () => SHP_NOW });
    const opts1 = { fetch: hostBoundFetch(SHOPEE_HOSTS, fake1.fetch), now: () => new Date(SHP_NOW), spacingMs: 0 };
    const page1 = parseMarketplaceOrderPage(await shopeeMarketplace(opts1, shopeeCaller(opts1)).listOrders(SHP_SECRET, 'shopee', null));
    expect(page1).not.toBeNull();
    const csv1 = marketplaceOrdersCsv('shopee', page1!.orders, SHP_CONN);
    const read1 = await read(o, new TextEncoder().encode(csv1), 'shopee-poll-1.csv', 'text/csv');
    expect(read1.handled).toBe(true);
    expect(await confirm(o, read1.fileId)).toMatchObject({ newLines: 2, updatedLines: 0, duplicateLines: 0, stockMoves: 2 });
    expect(await onHand(o, item)).toBe('-3');

    // Poll 2: only the quantity-2 line returns; the adapter writes returned lines first (reversing CSV row order).
    const fake2 = fakeShopee({
      ...SHP_KEY,
      raws: [shopeeOrder],
      returns: [
        {
          returnSn: 'R2611A0001',
          orderSn: '2611A0001',
          status: 'CLOSED',
          updatedMs: SHP_NOW - HOUR,
          solution: 0,
          items: [{ itemId: 2600144045, modelId: 5074620259, amount: 2 }],
          reverseStatus: 'LOGISTICS_DELIVERY_DONE',
          validation: 'seller_validation',
        },
      ],
      now: () => SHP_NOW,
    });
    const opts2 = { fetch: hostBoundFetch(SHOPEE_HOSTS, fake2.fetch), now: () => new Date(SHP_NOW), spacingMs: 0 };
    const page2 = parseMarketplaceOrderPage(await shopeeMarketplace(opts2, shopeeCaller(opts2)).listOrders(SHP_SECRET, 'shopee', null));
    expect(page2).not.toBeNull();
    expect(page2!.orders.map((ord) => [ord.stage, ord.lines.map((l) => l.lineKey)])).toEqual([
      ['returned', ['2600144045-5074620259']],
      ['completed', ['2600144043-5074620257']],
    ]);
    const csv2 = marketplaceOrdersCsv('shopee', page2!.orders, SHP_CONN);
    const read2 = await read(o, new TextEncoder().encode(csv2), 'shopee-poll-2.csv', 'text/csv');
    expect(read2.handled).toBe(true);
    expect(await confirm(o, read2.fileId)).toEqual({ newLines: 0, updatedLines: 1, duplicateLines: 1, stockMoves: 0 });

    // Both stored quantities remain 1 and 2, and only the quantity-2 line moved to returned.
    const listed = await query<Array<{ orderNo: string; lines: Array<{ id: string; lineKey: string; quantity: string; stage: string }> }>>(o, 'finance.marketplace.orders', { platform: 'shopee' }, o.member);
    const lines = listed.find((ord) => ord.orderNo === '2611A0001')?.lines ?? [];
    expect(lines.map((l) => [l.lineKey, l.quantity, l.stage])).toEqual([
      ['2600144043-5074620257', '1', 'completed'],
      ['2600144045-5074620259', '2', 'returned'],
    ]);

    // Only the quantity-2 returned line enters the return worklist, and confirming goods back moves 2 units.
    const worklist = await query<{ returns: Array<{ orderLineId: string; quantity: string; stage: string }> }>(o, 'finance.marketplace.worklist', {}, o.member);
    const qty2Line = lines.find((l) => l.lineKey === '2600144045-5074620259')!;
    expect(worklist.returns).toEqual([expect.objectContaining({ orderLineId: qty2Line.id, quantity: '2', stage: 'returned' })]);
    await execute(o, 'finance.marketplace_return.decide', { orderLineId: qty2Line.id, decision: 'back' }, o.member);
    expect(await onHand(o, item)).toBe('-1');
    expect((await moves(o, item)).map((m) => `${m.order_move}:${m.quantity}`).sort()).toEqual(['return:2.000000', 'ship:-1.000000', 'ship:-2.000000']);

    // Zero buyer free text stored anywhere in orders, extractions, or audits.
    const stored = await rows<{ t: string }>(
      `SELECT (SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) FROM ludy_finance.channel_order_line l WHERE l.org_id = $1)::text || (SELECT coalesce(jsonb_agg(e.result), '[]'::jsonb) FROM ludy_kernel.extraction e WHERE e.org_id = $1)::text AS t`,
      [o.orgId],
    );
    expect(stored[0]?.t).not.toContain('nguyenvanthu_buyer');
    expect(stored[0]?.t).not.toContain('Nguyễn Văn Thử');
    expect(stored[0]?.t).not.toContain('0901234567');
  });

  it('confirms overlapping reports concurrently without deadlocking or regressing line stages (#5454, #2635)', async () => {
    const o = await org();
    const item = await makeItem(o, 'QC-LOCK');

    // Initial confirm creates placed lines so later overlapping confirms contend on existing channel_order_line rows.
    const initial = await read(
      o,
      report(
        row('L1', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L2', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L3', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L4', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L5', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L6', 'Chờ xác nhận', 'QC-LOCK', 1),
      ),
    );
    expect(await confirm(o, initial.fileId)).toEqual({ newLines: 6, updatedLines: 0, duplicateLines: 0, stockMoves: 0 });

    // 1) Mixed advance + unchanged across two reports in opposite row order: locking all matched lines up front avoids deadlock with final touched locking.
    const fwdMixed = await read(
      o,
      report(
        row('L1', 'Đang giao', 'QC-LOCK', 1),
        row('L2', 'Đang giao', 'QC-LOCK', 1),
        row('L3', 'Đang giao', 'QC-LOCK', 1),
        row('L4', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L5', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L6', 'Chờ xác nhận', 'QC-LOCK', 1),
      ),
    );
    const revMixed = await read(
      o,
      report(
        row('L6', 'Đang giao', 'QC-LOCK', 1),
        row('L5', 'Đang giao', 'QC-LOCK', 1),
        row('L4', 'Đang giao', 'QC-LOCK', 1),
        row('L3', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L2', 'Chờ xác nhận', 'QC-LOCK', 1),
        row('L1', 'Chờ xác nhận', 'QC-LOCK', 1),
      ),
    );
    const [resA, resB] = await Promise.all([confirm(o, fwdMixed.fileId, o.member), confirm(o, revMixed.fileId, o.owner)]);
    expect(resA).toEqual({ newLines: 0, updatedLines: 3, duplicateLines: 3, stockMoves: 3 });
    expect(resB).toEqual({ newLines: 0, updatedLines: 3, duplicateLines: 3, stockMoves: 3 });
    expect(await onHand(o, item)).toBe('-6');

    // 2) Concurrent overlapping advances to different target stages (completed with deliveredAt vs returned) in opposite row order:
    // regardless of lock winner, stages only move forward, delivered_at is set once, and no CHANNEL_ORDER_STAGE error or deadlock occurs.
    const headWithDelivered: XlsxCell[] = [
      'Mã đơn hàng',
      'Ngày đặt hàng',
      'Thời gian hoàn thành đơn hàng',
      'Trạng Thái Đơn Hàng',
      'SKU phân loại hàng',
      'Tên sản phẩm',
      'Giá ưu đãi',
      'Số lượng',
      'Tổng giá bán (sản phẩm)',
    ];
    const rowDelivered = (order: string, delivered: string, status: string): XlsxCell[] => [order, '2026-10-30 14:05', delivered, status, 'QC-LOCK', 'Sản phẩm QC-LOCK', 50000, 1, 50000];
    const rDone = await read(
      o,
      buildXlsx([
        headWithDelivered,
        rowDelivered('L1', '2026-11-05', 'Hoàn thành'),
        rowDelivered('L2', '2026-11-05', 'Hoàn thành'),
        rowDelivered('L3', '2026-11-05', 'Hoàn thành'),
        rowDelivered('L4', '2026-11-05', 'Hoàn thành'),
        rowDelivered('L5', '2026-11-05', 'Hoàn thành'),
        rowDelivered('L6', '2026-11-05', 'Hoàn thành'),
      ]),
    );
    const rRet = await read(
      o,
      buildXlsx([
        headWithDelivered,
        rowDelivered('L6', '2026-11-06', 'Đã hoàn trả'),
        rowDelivered('L5', '2026-11-06', 'Đã hoàn trả'),
        rowDelivered('L4', '2026-11-06', 'Đã hoàn trả'),
        rowDelivered('L3', '2026-11-06', 'Đã hoàn trả'),
        rowDelivered('L2', '2026-11-06', 'Đã hoàn trả'),
        rowDelivered('L1', '2026-11-06', 'Đã hoàn trả'),
      ]),
    );
    const [doneRes, retRes] = await Promise.all([confirm(o, rDone.fileId, o.member), confirm(o, rRet.fileId, o.owner)]);
    expect(retRes).toEqual({ newLines: 0, updatedLines: 6, duplicateLines: 0, stockMoves: 0 });
    expect(doneRes.newLines).toBe(0);
    expect(doneRes.updatedLines + doneRes.duplicateLines).toBe(6);
    expect(doneRes.stockMoves).toBe(0);

    // 3) Concurrent delivered_at backfill on completed lines without delivery date, in opposite row order: only one sets delivered_at without conflict.
    const initCompleted = await read(
      o,
      report(
        row('C1', 'Hoàn thành', 'QC-LOCK', 1),
        row('C2', 'Hoàn thành', 'QC-LOCK', 1),
        row('C3', 'Hoàn thành', 'QC-LOCK', 1),
        row('C4', 'Hoàn thành', 'QC-LOCK', 1),
      ),
    );
    expect(await confirm(o, initCompleted.fileId)).toEqual({ newLines: 4, updatedLines: 0, duplicateLines: 0, stockMoves: 4 });
    const backfillA = await read(
      o,
      buildXlsx([
        headWithDelivered,
        rowDelivered('C1', '2026-11-08', 'Hoàn thành'),
        rowDelivered('C2', '2026-11-08', 'Hoàn thành'),
        rowDelivered('C3', '2026-11-08', 'Hoàn thành'),
        rowDelivered('C4', '2026-11-08', 'Hoàn thành'),
      ]),
    );
    const backfillB = await read(
      o,
      buildXlsx([
        headWithDelivered,
        rowDelivered('C4', '2026-11-09', 'Hoàn thành'),
        rowDelivered('C3', '2026-11-09', 'Hoàn thành'),
        rowDelivered('C2', '2026-11-09', 'Hoàn thành'),
        rowDelivered('C1', '2026-11-09', 'Hoàn thành'),
      ]),
    );
    const [bfA, bfB] = await Promise.all([confirm(o, backfillA.fileId, o.member), confirm(o, backfillB.fileId, o.owner)]);
    expect(bfA.updatedLines + bfB.updatedLines).toBe(4);
    expect(bfA.duplicateLines + bfB.duplicateLines).toBe(4);

    const finalRows = await rows<{ order_no: string; stage: string; delivered_at: string | null }>(
      "SELECT o.order_no, l.stage, l.delivered_at::text AS delivered_at FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 AND o.order_no ~ '^[LC][0-9]+$' ORDER BY o.order_no",
      [o.orgId],
    );
    expect(finalRows.filter((r) => r.order_no.startsWith('L')).every((r) => r.stage === 'returned')).toBe(true);
    expect(finalRows.filter((r) => r.order_no.startsWith('C')).every((r) => r.stage === 'completed' && (r.delivered_at === '2026-11-08' || r.delivered_at === '2026-11-09'))).toBe(true);
    expect(await onHand(o, item)).toBe('-10');
    expect(await moves(o, item)).toHaveLength(10);
  });

  it('confirms overlapping brand-new orders and lines concurrently in opposite row orders without deadlocking (Refs #5600)', async () => {
    const o = await org();
    const itemA = await makeItem(o, 'QC-A');
    const itemB = await makeItem(o, 'QC-B');
    const itemBase = await makeItem(o, 'QC-BASE');

    const settleWithRetry = async (pairs: ReadonlyArray<readonly [fileId: string, user: string]>) => {
      const settled = await Promise.allSettled(pairs.map(([fileId, user]) => confirm(o, fileId, user)));
      const outcomes: Array<{ newLines: number; updatedLines: number; duplicateLines: number; stockMoves: number }> = [];
      for (const [index, result] of settled.entries()) {
        if (result.status === 'fulfilled') {
          outcomes.push(result.value);
          continue;
        }
        expect(result.reason).toMatchObject({ code: 'MARKETPLACE_BUSY', status: 409 });
        const [fileId, user] = pairs[index]!;
        outcomes.push(await confirm(o, fileId, user));
      }
      return outcomes.sort((a, b) => b.newLines - a.newLines);
    };

    // 1) Initial confirms for shared brand-new orders (N1, N2) and multi-line order N1 in opposite row orders:
    // canonical (orderNo, lineKey) ordering avoids 40P01 deadlocks on channel_order_no_uq and channel_order_line_key_uq.
    const fwdNew = await read(
      o,
      report(row('N1', 'Đang giao', 'QC-A', 1), row('N1', 'Đang giao', 'QC-B', 1), row('N2', 'Đang giao', 'QC-A', 2)),
    );
    const revNew = await read(
      o,
      report(row('N2', 'Đang giao', 'QC-A', 2), row('N1', 'Đang giao', 'QC-B', 1), row('N1', 'Đang giao', 'QC-A', 1)),
    );
    expect(await settleWithRetry([[fwdNew.fileId, o.member], [revNew.fileId, o.owner]])).toEqual([
      { newLines: 3, updatedLines: 0, duplicateLines: 0, stockMoves: 3 },
      { newLines: 0, updatedLines: 0, duplicateLines: 3, stockMoves: 0 },
    ]);

    // 2) Concurrent confirms for shared brand-new orders (N5, N6) with disjoint line keys in opposite row order:
    // canonical orderNo ordering serializes ensureOrder(N5) cleanly so both confirms succeed with zero MARKETPLACE_BUSY or 40P01.
    const disjointFwd = await read(o, report(row('N5', 'Đang giao', 'QC-A', 1), row('N6', 'Đang giao', 'QC-B', 1)));
    const disjointRev = await read(o, report(row('N6', 'Đang giao', 'QC-A', 1), row('N5', 'Đang giao', 'QC-B', 1)));
    const [disjointResA, disjointResB] = await Promise.all([confirm(o, disjointFwd.fileId, o.member), confirm(o, disjointRev.fileId, o.owner)]);
    expect(disjointResA).toEqual({ newLines: 2, updatedLines: 0, duplicateLines: 0, stockMoves: 2 });
    expect(disjointResB).toEqual({ newLines: 2, updatedLines: 0, duplicateLines: 0, stockMoves: 2 });

    // 3) Existing parent order (N3) with concurrent brand-new overlapping lines only (no shared existing line in these reports):
    // canonical (orderNo, lineKey) ordering contends directly on channel_order_line_key_uq in deterministic QC-A -> QC-B order.
    const seed = await read(o, report(row('N3', 'Chờ xác nhận', 'QC-BASE', 1)));
    expect(await confirm(o, seed.fileId)).toEqual({ newLines: 1, updatedLines: 0, duplicateLines: 0, stockMoves: 0 });
    const sameOrderFwd = await read(o, report(row('N3', 'Đang giao', 'QC-A', 1), row('N3', 'Đang giao', 'QC-B', 1)));
    const sameOrderRev = await read(o, report(row('N3', 'Đang giao', 'QC-B', 1), row('N3', 'Đang giao', 'QC-A', 1)));
    expect(await settleWithRetry([[sameOrderFwd.fileId, o.member], [sameOrderRev.fileId, o.owner]])).toEqual([
      { newLines: 2, updatedLines: 0, duplicateLines: 0, stockMoves: 2 },
      { newLines: 0, updatedLines: 0, duplicateLines: 2, stockMoves: 0 },
    ]);

    // 4) Mixed existing (N3/QC-BASE) + brand-new order/lines (N4/QC-A, N4/QC-B) in opposite row orders:
    // upfront FOR UPDATE on N3/QC-BASE plus canonical (orderNo, lineKey) new inserts settle cleanly without 40P01.
    const mixedFwd = await read(
      o,
      report(row('N3', 'Đang giao', 'QC-BASE', 1), row('N4', 'Đang giao', 'QC-A', 1), row('N4', 'Đang giao', 'QC-B', 1)),
    );
    const mixedRev = await read(
      o,
      report(row('N4', 'Đang giao', 'QC-B', 1), row('N4', 'Đang giao', 'QC-A', 1), row('N3', 'Đang giao', 'QC-BASE', 1)),
    );
    expect(await settleWithRetry([[mixedFwd.fileId, o.member], [mixedRev.fileId, o.owner]])).toEqual([
      { newLines: 2, updatedLines: 1, duplicateLines: 0, stockMoves: 3 },
      { newLines: 0, updatedLines: 0, duplicateLines: 3, stockMoves: 0 },
    ]);

    const stored = await rows<{ order_no: string; line_key: string; stage: string; quantity: string }>(
      'SELECT o.order_no, l.line_key, l.stage, l.quantity::text FROM ludy_finance.channel_order_line l JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id WHERE l.org_id = $1 ORDER BY o.order_no, l.line_key',
      [o.orgId],
    );
    expect(stored).toEqual([
      { order_no: 'N1', line_key: 'QC-A', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N1', line_key: 'QC-B', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N2', line_key: 'QC-A', stage: 'shipped', quantity: '2.000000' },
      { order_no: 'N3', line_key: 'QC-A', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N3', line_key: 'QC-B', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N3', line_key: 'QC-BASE', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N4', line_key: 'QC-A', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N4', line_key: 'QC-B', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N5', line_key: 'QC-A', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N5', line_key: 'QC-B', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N6', line_key: 'QC-A', stage: 'shipped', quantity: '1.000000' },
      { order_no: 'N6', line_key: 'QC-B', stage: 'shipped', quantity: '1.000000' },
    ]);
    expect(await onHand(o, itemA)).toBe('-7');
    expect(await onHand(o, itemB)).toBe('-5');
    expect(await onHand(o, itemBase)).toBe('-1');
    expect(await moves(o, itemA)).toHaveLength(6);
    expect(await moves(o, itemB)).toHaveLength(5);
    expect(await moves(o, itemBase)).toHaveLength(1);
  });
});
