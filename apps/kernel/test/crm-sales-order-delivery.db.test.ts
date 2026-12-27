// SPDX-License-Identifier: AGPL-3.0-only
// The delivery of a sales order line (#2697, #11937, ADR-0050 point 4, docs/plan/crm-quotes.md step Q4b & §8) on PostgreSQL 17: a person marks a goods line delivered (full remaining
// quantity by default, or partial quantities up to the line quantity); concurrent deliveries are serialized by the database guard and can never over-deliver; a service line, a missing
// line, a non-positive quantity, a future date and a date before the order are refused; a specific delivery batch is taken back by a reversing row (once per delivery) and the freed
// quantity can be re-delivered; an order with any active delivery is not cancelled (by the command, and by the database when a member goes around it); a cancelled order takes none;
// the append-only table, its keys and its policy hold as the runtime's own login; cross-org isolation; and audit rows hold ids only. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SALES_ORDER_LINE_DELIVERIES_MAX,
  vietnamToday,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
  type SalesOrder,
  type SalesOrderDeliveryChanged,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'item', description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });
const REASON = 'Khách đổi ý vì giá';

suite('crm sales order delivery on PostgreSQL (#2697)', () => {
  const dbName = `ludy_test_crm_sales_order_delivery_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@order.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]));
    let partySeq = 0;
    const party = (name: string) => {
      const taxCode = String(312345678 + partySeq++).padStart(10, '0');
      return admin((c) =>
        c
          .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, $2, 'organization', $3, '12 Lê Lợi, Quận 1') RETURNING id", [orgId, name, taxCode])
          .then((r) => r.rows[0]!.id),
      );
    };
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) => rt.query<T>(command, input, { actor: asUser(user), orgId });
    const newDeal = async (partyId: string) => {
      await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
      return exec<Deal>(member, 'crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' });
    };
    // A quote of a new deal, with its lines, sent by link as a person sends it (Q2): ready to be accepted or declined.
    const sentQuote = async (partyId: string, lines: unknown[] = [item()]): Promise<{ deal: Deal; quote: Quote }> => {
      const deal = await newDeal(partyId);
      const q = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines: [] });
      const ready = await exec<Quote>(member, 'crm.quote.save', { quoteId: q.id, version: q.version, lines });
      const sent = await exec<QuoteSent>(member, 'crm.quote.send', { quoteId: ready.id, version: ready.version, via: 'link' });
      return { deal, quote: sent.quote };
    };
    const accept = (user: string, quote: Quote, extra: Record<string, unknown> = {}) => exec<QuoteDecided>(user, 'crm.quote.accept', { quoteId: quote.id, version: quote.version, ...extra });
    const orderCount = (quoteId?: string) =>
      admin((c) => c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.sales_order WHERE org_id = $1${quoteId ? ' AND quote_id = $2' : ''}`, quoteId ? [orgId, quoteId] : [orgId]).then((r) => Number(r.rows[0]!.n)));
    return { orgId, owner, member, viewer, party, exec, query, newDeal, sentQuote, accept, orderCount };
  }

  async function as<T>(orgId: string, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, user, orgId);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // An accepted order with an item line (1) and a note line (2) unless other lines are given, and the order as read.
  async function acceptedOrder(o: Awaited<ReturnType<typeof org>>, lines: unknown[] = [item(), { kind: 'text', description: 'Giao trong 3 ngày' }]) {
    const { quote } = await o.sentQuote(await o.party('Công ty ABC'), lines);
    const decided = await o.accept(o.member, quote);
    const order = await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: decided.orderId! });
    return order;
  }
  const deliver = (o: Awaited<ReturnType<typeof org>>, user: string, orderId: string, lineNo: number, extra: Record<string, unknown> = {}) =>
    o.exec<SalesOrderDeliveryChanged>(user, 'crm.sales_order.deliver', { orderId, lineNo, ...extra });
  const undeliver = (o: Awaited<ReturnType<typeof org>>, user: string, orderId: string, lineNo: number, extra: Record<string, unknown> = {}) =>
    o.exec<SalesOrderDeliveryChanged>(user, 'crm.sales_order.undeliver', { orderId, lineNo, ...extra });
  const rows = (orgId: string, orderId: string) =>
    admin((c) =>
      c
        .query<{ id: string; kind: string; line_no: number; quantity: string; reverses_id: string | null }>(
          'SELECT id, kind, line_no, quantity::text, reverses_id FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2 ORDER BY created_at, kind, id',
          [orgId, orderId],
        )
        .then((r) => r.rows),
    );

  it('marks a goods line delivered once by default (full remaining quantity), shows it on the order, and a second mark makes no second row', async () => {
    const o = await org();
    const order = await acceptedOrder(o);
    expect(order.deliveries).toEqual([]);
    await expect(deliver(o, o.viewer, order.id, 1)).rejects.toMatchObject({ status: 403 });
    const done = await deliver(o, o.member, order.id, 1);
    expect(done).toEqual({
      orderId: order.id,
      lineNo: 1,
      delivery: { id: expect.any(String), lineNo: 1, quantity: '2', deliveredOn: vietnamToday(), reversed: false },
      deliveredQuantity: '2',
      remainingQuantity: '0',
    });
    expect((await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: order.id })).deliveries).toEqual([
      { id: done.delivery.id, lineNo: 1, quantity: '2', deliveredOn: vietnamToday(), reversed: false },
    ]);
    await expect(deliver(o, o.owner, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_LINE_ALREADY_DELIVERED', status: 409 });
    expect(await rows(o.orgId, order.id)).toHaveLength(1);
    // A delivery moves nothing in the order itself, and no stock table is touched (the CRM module reaches only its own and the kernel's).
    expect((await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: order.id })).status).toBe('confirmed');
  });

  it('supports partial-quantity deliveries with exact decimal math and refuses over-delivery (#11937)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '100' }), item({ description: 'Gói phụ', quantity: '2.5' })]);
    const batch1 = await deliver(o, o.member, order.id, 1, { quantity: '60' });
    expect(batch1.delivery.quantity).toBe('60');
    expect(batch1.deliveredQuantity).toBe('60');
    expect(batch1.remainingQuantity).toBe('40');

    // Over-delivery exceeding remaining 40 is refused cleanly.
    await expect(deliver(o, o.member, order.id, 1, { quantity: '40.000001' })).rejects.toMatchObject({ code: 'ORDER_LINE_OVER_DELIVERY', status: 422 });
    await expect(deliver(o, o.member, order.id, 1, { quantity: '41' })).rejects.toMatchObject({ code: 'ORDER_LINE_OVER_DELIVERY', status: 422 });

    // Omitting quantity delivers the exact remaining 40.
    const batch2 = await deliver(o, o.member, order.id, 1);
    expect(batch2.delivery.quantity).toBe('40');
    expect(batch2.deliveredQuantity).toBe('100');
    expect(batch2.remainingQuantity).toBe('0');

    // Fractional decimal quantities stay exact without floating-point drift.
    const dec1 = await deliver(o, o.member, order.id, 2, { quantity: '0.1' });
    const dec2 = await deliver(o, o.member, order.id, 2, { quantity: '0.2' });
    expect(dec1.remainingQuantity).toBe('2.4');
    expect(dec2.deliveredQuantity).toBe('0.3');
    expect(dec2.remainingQuantity).toBe('2.2');
    const dec3 = await deliver(o, o.member, order.id, 2, { quantity: '2.2' });
    expect(dec3.deliveredQuantity).toBe('2.5');
    expect(dec3.remainingQuantity).toBe('0');
    await expect(deliver(o, o.member, order.id, 2, { quantity: '0.000001' })).rejects.toMatchObject({ code: 'ORDER_LINE_ALREADY_DELIVERED', status: 409 });
  });

  it('serializes concurrent deliveries at the database guard so parallel callers can never over-deliver (#11937)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '100' })]);

    // Two concurrent command executions racing to deliver 60 each on a 100-unit line: exactly one succeeds, one fails.
    const cmdResults = await Promise.allSettled([
      deliver(o, o.member, order.id, 1, { quantity: '60' }),
      deliver(o, o.owner, order.id, 1, { quantity: '60' }),
    ]);
    const cmdFulfilled = cmdResults.filter((r) => r.status === 'fulfilled');
    const cmdRejected = cmdResults.filter((r) => r.status === 'rejected');
    expect(cmdFulfilled).toHaveLength(1);
    expect(cmdRejected).toHaveLength(1);
    expect((cmdRejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'ORDER_LINE_OVER_DELIVERY', status: 422 });

    // Even direct concurrent SQL inserts under ludy_app racing on the remaining 40 (30 + 30) are serialized by the DB trigger.
    const today = vietnamToday();
    const rawInsert = (user: string, qty: string) =>
      as(o.orgId, user, async (c) => {
        await c.query(
          "INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, created_by) VALUES ($1, $2, 1, 'delivery', $3, $4, $5)",
          [o.orgId, order.id, qty, today, user],
        );
        await c.query('COMMIT');
      });
    const rawResults = await Promise.allSettled([rawInsert(o.member, '30'), rawInsert(o.owner, '30')]);
    const rawFulfilled = rawResults.filter((r) => r.status === 'fulfilled');
    const rawRejected = rawResults.filter((r) => r.status === 'rejected');
    expect(rawFulfilled).toHaveLength(1);
    expect(rawRejected).toHaveLength(1);
    expect((rawRejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: '23514' });

    const fetched = await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: order.id });
    const activeTotal = fetched.deliveries.filter((d) => !d.reversed).reduce((sum, d) => sum.plus(money(d.quantity)), money('0'));
    expect(activeTotal.toFixed()).toBe('90');

    // Concurrent REPEATABLE READ transactions sharing a snapshot are also serialized by the guard's parent row update.
    const rrOrder = await acceptedOrder(o, [item({ quantity: '100' })]);
    let arrived = 0;
    let releaseBarrier = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const rrInsert = async (user: string, qty: string) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await enterUser(c, user, o.orgId);
        // Establish the REPEATABLE READ snapshot before either transaction writes.
        await c.query('SELECT status FROM ludy_crm.sales_order WHERE org_id = $1 AND id = $2', [o.orgId, rrOrder.id]);
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await barrier;
        await c.query(
          "INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, created_by) VALUES ($1, $2, 1, 'delivery', $3, $4, $5)",
          [o.orgId, rrOrder.id, qty, today, user],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    };
    const rrResults = await Promise.allSettled([rrInsert(o.member, '60'), rrInsert(o.owner, '60')]);
    const rrFulfilled = rrResults.filter((r) => r.status === 'fulfilled');
    const rrRejected = rrResults.filter((r) => r.status === 'rejected');
    expect(rrFulfilled).toHaveLength(1);
    expect(rrRejected).toHaveLength(1);
    expect(['40001', '23514']).toContain(((rrRejected[0] as PromiseRejectedResult).reason as { code?: string })?.code);
    const rrFetched = await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: rrOrder.id });
    const rrTotal = rrFetched.deliveries.filter((d) => !d.reversed).reduce((sum, d) => sum.plus(money(d.quantity)), money('0'));
    expect(rrTotal.toFixed()).toBe('60');
  });

  it('refuses a note line, a line the order does not have, a future date, a date before the order and a bad date', async () => {
    const o = await org();
    const order = await acceptedOrder(o);
    await expect(deliver(o, o.member, order.id, 2)).rejects.toMatchObject({ code: 'ORDER_LINE_NOT_DELIVERABLE', status: 422 });
    await expect(deliver(o, o.member, order.id, 9)).rejects.toMatchObject({ code: 'ORDER_LINE_NOT_FOUND', status: 404 });
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    await expect(deliver(o, o.member, order.id, 1, { deliveredOn: tomorrow })).rejects.toMatchObject({ code: 'ORDER_DELIVERY_DATE_FUTURE' });
    await expect(deliver(o, o.member, order.id, 1, { deliveredOn: '2020-01-01' })).rejects.toMatchObject({ code: 'ORDER_DELIVERY_DATE_BEFORE_ORDER' });
    await expect(deliver(o, o.member, order.id, 1, { deliveredOn: '2026-02-30' })).rejects.toBeDefined();
    await expect(deliver(o, o.member, order.id, 1, { quantity: '0' })).rejects.toBeDefined();
    await expect(deliver(o, o.member, order.id, 1, { quantity: '-1' })).rejects.toBeDefined();
    await expect(deliver(o, o.member, randomUUID(), 1)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });
    expect(await rows(o.orgId, order.id)).toEqual([]);
  });

  it('reverses a specific delivery batch once and allows re-delivery up to the remaining quantity (#11937)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '100' })]);
    await expect(undeliver(o, o.member, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_LINE_NOT_DELIVERED', status: 409 });

    const b1 = await deliver(o, o.member, order.id, 1, { quantity: '40' });
    const b2 = await deliver(o, o.member, order.id, 1, { quantity: '35' });
    expect(b2.deliveredQuantity).toBe('75');
    expect(b2.remainingQuantity).toBe('25');
    await expect(undeliver(o, o.viewer, order.id, 1, { deliveryId: b1.delivery.id })).rejects.toMatchObject({ status: 403 });
    // With two active batches, omitting deliveryId is refused so callers cannot reverse an ambiguous batch.
    await expect(undeliver(o, o.member, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_LINE_MULTIPLE_ACTIVE_DELIVERIES', status: 409 });
    // Non-existent deliveryId is 404.
    await expect(undeliver(o, o.member, order.id, 1, { deliveryId: randomUUID() })).rejects.toMatchObject({ code: 'ORDER_LINE_DELIVERY_NOT_FOUND', status: 404 });

    // Reverse batch 1 specifically: delivered drops from 75 to 35, remaining becomes 65.
    const back1 = await undeliver(o, o.member, order.id, 1, { deliveryId: b1.delivery.id });
    expect(back1).toEqual({
      orderId: order.id,
      lineNo: 1,
      delivery: { id: b1.delivery.id, lineNo: 1, quantity: '40', deliveredOn: vietnamToday(), reversed: true },
      deliveredQuantity: '35',
      remainingQuantity: '65',
      everFullyDelivered: false,
    });
    // Cannot reverse the same batch twice.
    await expect(undeliver(o, o.member, order.id, 1, { deliveryId: b1.delivery.id })).rejects.toMatchObject({ code: 'ORDER_LINE_DELIVERY_REVERSED', status: 409 });

    // Re-deliver after reversal: cannot exceed remaining 65, can deliver 65 to finish the line.
    await expect(deliver(o, o.member, order.id, 1, { quantity: '66' })).rejects.toMatchObject({ code: 'ORDER_LINE_OVER_DELIVERY', status: 422 });
    const b3 = await deliver(o, o.member, order.id, 1, { quantity: '65' });
    expect(b3.deliveredQuantity).toBe('100');
    expect(b3.remainingQuantity).toBe('0');
    // Uppercase UUID deliveryId matches the stored delivery cleanly.
    const back3 = await undeliver(o, o.member, order.id, 1, { deliveryId: b3.delivery.id.toUpperCase() });
    expect(back3.delivery).toEqual({ id: b3.delivery.id, lineNo: 1, quantity: '65', deliveredOn: vietnamToday(), reversed: true });
    expect(back3.deliveredQuantity).toBe('35');
    expect(back3.remainingQuantity).toBe('65');

    // Reversing a single active delivery without deliveryId still works for backward compatibility.
    const singleOrder = await acceptedOrder(o);
    const single = await deliver(o, o.member, singleOrder.id, 1);
    const singleBack = await undeliver(o, o.member, singleOrder.id, 1);
    expect(singleBack.delivery).toEqual({ id: single.delivery.id, lineNo: 1, quantity: '2', deliveredOn: vietnamToday(), reversed: true });
    expect(singleBack.deliveredQuantity).toBe('0');
    expect(singleBack.remainingQuantity).toBe('2');
    await expect(undeliver(o, o.member, singleOrder.id, 1)).rejects.toMatchObject({ code: 'ORDER_LINE_DELIVERY_REVERSED', status: 409 });
    // After reversing, singleOrder line 1 can be re-delivered cleanly.
    const redelivered = await deliver(o, o.member, singleOrder.id, 1);
    expect(redelivered.delivery.id).not.toBe(single.delivery.id);
    expect(redelivered.deliveredQuantity).toBe('2');
    expect(redelivered.remainingQuantity).toBe('0');
    expect(await rows(o.orgId, singleOrder.id)).toHaveLength(3);
  });

  it('remembers on the server that a line was fully delivered, so the last reversal says so whatever the browser saw (#12061)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '10' }), item({ description: 'Gói hóa đơn', quantity: '10' }), { kind: 'text', description: 'Giao trong 3 ngày' }]);
    const read = async () => (await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: order.id })).deliveryTotals;
    const none = { deliveredQuantity: '0', remainingQuantity: '10', reversedQuantity: '0', deliveryCount: 0, everFullyDelivered: false };
    expect(await read()).toEqual([{ lineNo: 1, ...none }, { lineNo: 2, ...none }]);

    const b1 = await deliver(o, o.member, order.id, 1, { quantity: '4' });
    expect((await read())[0]).toMatchObject({ deliveredQuantity: '4', remainingQuantity: '6', everFullyDelivered: false });
    const b2 = await deliver(o, o.member, order.id, 1, { quantity: '6' });
    expect((await read())[0]).toMatchObject({ deliveredQuantity: '10', remainingQuantity: '0', everFullyDelivered: true });
    expect(await undeliver(o, o.member, order.id, 1, { deliveryId: b1.delivery.id })).toMatchObject({ deliveredQuantity: '6', remainingQuantity: '4', everFullyDelivered: true });
    expect(await undeliver(o, o.member, order.id, 1, { deliveryId: b2.delivery.id })).toMatchObject({ deliveredQuantity: '0', remainingQuantity: '10', everFullyDelivered: true });
    expect(await read()).toEqual([
      { lineNo: 1, deliveredQuantity: '0', remainingQuantity: '10', reversedQuantity: '10', deliveryCount: 2, everFullyDelivered: true },
      { lineNo: 2, ...none },
    ]);

    // Line 2: batches that add up to more than the line, but never all active at once, are not a full delivery.
    for (const quantity of ['6', '6']) {
      const batch = await deliver(o, o.member, order.id, 2, { quantity });
      expect(await undeliver(o, o.member, order.id, 2, { deliveryId: batch.delivery.id })).toMatchObject({ deliveredQuantity: '0', everFullyDelivered: false });
    }
    expect((await read())[1]).toEqual({ lineNo: 2, deliveredQuantity: '0', remainingQuantity: '10', reversedQuantity: '12', deliveryCount: 2, everFullyDelivered: false });
  });

  it('stamps a delivery when it is written, after waiting for the order lock, so batches sort in the order they took effect (#12061)', async () => {
    const o = await org();
    const order = await acceptedOrder(o);
    const { waiting, released } = await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM ludy_crm.sales_order WHERE org_id = $1 AND id = $2 FOR UPDATE', [o.orgId, order.id]);
      const pending = deliver(o, o.member, order.id, 1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const at = (await c.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at;
      await c.query('COMMIT');
      return { waiting: pending, released: at };
    }).then(async (r) => ({ waiting: await r.waiting, released: r.released }));
    const row = await admin((c) => c.query<{ created_at: Date }>('SELECT created_at FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND id = $2', [o.orgId, waiting.delivery.id]));
    expect(row.rows[0]!.created_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
  });

  it('lists a bounded number of batches per line, active ones first, while the totals and MCP read count them all (#12061)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '100' })]);
    const first = await deliver(o, o.member, order.id, 1, { quantity: '0.1' });
    const extra = 3;
    for (let i = 0; i < SALES_ORDER_LINE_DELIVERIES_MAX + extra; i += 1) {
      const batch = await deliver(o, o.member, order.id, 1, { quantity: '0.2' });
      await undeliver(o, o.member, order.id, 1, { deliveryId: batch.delivery.id });
    }
    const last = await deliver(o, o.member, order.id, 1, { quantity: '0.3' });
    const got = await o.query<SalesOrder>(o.viewer, 'crm.sales_order.get', { orderId: order.id });
    expect(got.deliveries).toHaveLength(SALES_ORDER_LINE_DELIVERIES_MAX);
    // The oldest batch is still active, so it is listed (and first, being the oldest); only reversed ones are left out.
    expect(got.deliveries[0]).toEqual({ id: first.delivery.id, lineNo: 1, quantity: '0.1', deliveredOn: vietnamToday(), reversed: false });
    expect(got.deliveries.at(-1)).toEqual({ id: last.delivery.id, lineNo: 1, quantity: '0.3', deliveredOn: vietnamToday(), reversed: false });
    expect(got.deliveries.filter((d) => !d.reversed)).toHaveLength(2);
    expect(got.deliveryTotals).toEqual([
      { lineNo: 1, deliveredQuantity: '0.4', remainingQuantity: '99.6', reversedQuantity: '4.6', deliveryCount: SALES_ORDER_LINE_DELIVERIES_MAX + extra + 2, everFullyDelivered: false },
    ]);

    // Dy MCP read (`crm.mcp.sales_order`) returns the same bounded delivery list with exact SQL-computed line totals.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [o.orgId, grantId, o.owner, `oauth-${grantId}`, `client-${grantId}`, ['ludy.read']],
      ),
    );
    const mcpOrder = await rt.query<{
      deliveries: SalesOrder['deliveries'];
      lines: Array<{ lineNo: number; deliveredQuantity: string | null; remainingQuantity: string | null }>;
      deliveredLineCount: number;
    }>(
      'crm.mcp.sales_order',
      { orderId: order.id },
      {
        actor: {
          type: 'user',
          userId: o.owner,
          aal: 'aal1',
          mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' },
        },
        orgId: o.orgId,
      },
    );
    expect(mcpOrder.deliveries).toEqual(got.deliveries);
    expect(mcpOrder.lines[0]).toMatchObject({ lineNo: 1, deliveredQuantity: '0.4', remainingQuantity: '99.6' });
    expect(mcpOrder.deliveredLineCount).toBe(0);
  });

  it('does not cancel an order with any active partial or full delivery, and a cancelled order takes no delivery', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '10' })]);
    const b1 = await deliver(o, o.member, order.id, 1, { quantity: '4' });
    await expect(o.exec(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON })).rejects.toMatchObject({ code: 'ORDER_DELIVERED', status: 409 });
    // A member going around the command meets the guard.
    await expect(
      as(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_crm.sales_order SET status = 'cancelled', cancelled_at = now(), cancel_reason = $3, version = version + 1 WHERE org_id = $1 AND id = $2", [o.orgId, order.id, REASON]),
      ),
    ).rejects.toThrow(/ORDER_DELIVERED/);
    // Taken back, the order may be cancelled; then it takes no delivery.
    await undeliver(o, o.member, order.id, 1, { deliveryId: b1.delivery.id });
    const cancelled = await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON });
    expect(cancelled.status).toBe('cancelled');
    await expect(deliver(o, o.member, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_CANCELLED', status: 409 });
  });

  it('holds the table as the runtime\'s own login: append-only, serialized over-delivery guard, one reversal per delivery, a reversal of its own line only, and only people who write orders insert', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item(), item({ description: 'Gói hóa đơn' }), { kind: 'text', description: 'Giao trong 3 ngày' }]);
    await deliver(o, o.member, order.id, 1);
    const delivery = (await rows(o.orgId, order.id))[0]!;
    expect(delivery.kind).toBe('delivery');
    // Nothing updates or deletes a delivery.
    for (const sql of ["UPDATE ludy_crm.sales_order_delivery SET delivered_on = '2020-01-01' WHERE org_id = $1 AND order_id = $2", 'DELETE FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2']) {
      await expect(as(o.orgId, o.member, (c) => c.query(sql, [o.orgId, order.id]))).rejects.toMatchObject({ code: '42501' });
    }
    const insert = (user: string, kind: string, lineNo: number, reverses: string | null, on: string | null, qty: string | null = null) =>
      as(o.orgId, user, (c) =>
        c.query(
          'INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, reverses_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [o.orgId, order.id, lineNo, kind, qty, on, reverses, user],
        ),
      );
    const today = vietnamToday();
    // Over-delivering an already fully delivered line is refused by the DB guard trigger (23514); non-positive quantity is refused by CHECK (23514);
    // a delivery of a note line, or by a viewer, or for another person, is refused by the policy (42501).
    await expect(insert(o.member, 'delivery', 1, null, today, '1')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(o.member, 'delivery', 2, null, today, '0')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(o.member, 'delivery', 3, null, today, '1')).rejects.toMatchObject({ code: '42501' });
    await expect(insert(o.viewer, 'delivery', 1, null, today, '1')).rejects.toMatchObject({ code: '42501' });
    await expect(
      as(o.orgId, o.member, (c) => c.query("INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, created_by) VALUES ($1, $2, 1, 'delivery', 1, $4, $3)", [o.orgId, order.id, o.owner, today])),
    ).rejects.toMatchObject({ code: '42501' });
    // The day (F2): not after today in Vietnam's calendar, not before the order's day, and one is needed. Line 2 is free, so only the policy can refuse these.
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    await expect(insert(o.member, 'delivery', 2, null, tomorrow, '1')).rejects.toMatchObject({ code: '42501' });
    await expect(insert(o.member, 'delivery', 2, null, '2020-01-01', '1')).rejects.toMatchObject({ code: '42501' });
    await expect(insert(o.member, 'delivery', 2, null, null, '1')).rejects.toMatchObject({ code: '42501' });
    // The time (F4): a row is made now, not backdated or later.
    for (const when of ["now() - interval '1 day'", "now() + interval '1 day'"]) {
      await expect(
        as(o.orgId, o.member, (c) =>
          c.query(`INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, created_by, created_at) VALUES ($1, $2, 2, 'delivery', 1, $4, $3, ${when})`, [o.orgId, order.id, o.member, today]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
    // The shape (the table's own check, which the policy hides from a tenant role): a delivery has a day and no reversed row, a reversal the opposite, never itself.
    const raw = (values: string) => admin((c) => c.query(`INSERT INTO ludy_crm.sales_order_delivery (org_id, order_id, line_no, kind, quantity, delivered_on, reverses_id, created_by, id) VALUES ${values}`));
    const me = randomUUID();
    await expect(raw(`('${o.orgId}', '${order.id}', 2, 'delivery', 1, NULL, NULL, '${o.member}', '${randomUUID()}')`)).rejects.toMatchObject({ code: '23514' });
    await expect(raw(`('${o.orgId}', '${order.id}', 2, 'reversal', 1, NULL, '${me}', '${o.member}', '${me}')`)).rejects.toMatchObject({ code: '23514' });
    const id = (await admin((c) => c.query<{ id: string }>("SELECT id FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2 AND kind = 'delivery'", [o.orgId, order.id]))).rows[0]!.id;
    // A reversal names a delivery of its own line (F1): none at all and a delivery of another line are foreign key violations, itself a check violation, mismatched quantity a check violation.
    await expect(insert(o.member, 'reversal', 1, randomUUID(), null, '2')).rejects.toMatchObject({ code: '23503' });
    await expect(insert(o.member, 'reversal', 2, id, null, '2')).rejects.toMatchObject({ code: '23503' });
    await expect(insert(o.member, 'reversal', 1, id, null, '1')).rejects.toMatchObject({ code: '23514' });
    await expect(
      as(o.orgId, o.member, (c) => c.query("INSERT INTO ludy_crm.sales_order_delivery (org_id, id, order_id, line_no, kind, quantity, reverses_id, created_by) VALUES ($1, $2, $3, 1, 'reversal', 2, $2, $4)", [o.orgId, me, order.id, o.member])),
    ).rejects.toMatchObject({ code: '23514' });
    // One reversal per delivery; and a reversal is not reversed in its turn (F1: it names a delivery, never a reversal).
    await undeliver(o, o.member, order.id, 1, { deliveryId: id });
    await expect(insert(o.member, 'reversal', 1, id, null, '2')).rejects.toMatchObject({ code: '23505' });
    const reversal = (await admin((c) => c.query<{ id: string }>("SELECT id FROM ludy_crm.sales_order_delivery WHERE org_id = $1 AND order_id = $2 AND kind = 'reversal'", [o.orgId, order.id]))).rows[0]!.id;
    await expect(insert(o.member, 'reversal', 1, reversal, null, '2')).rejects.toMatchObject({ code: '23503' });
  });

  it('emits order_delivered ZNS auto-trigger only once every goods line reaches full quantity (#11937)', async () => {
    const o = await org();
    const order = await acceptedOrder(o, [item({ quantity: '10' })]);
    const countZnsEvents = () =>
      admin((c) =>
        c
          .query<{ n: string }>(
            "SELECT count(*)::text AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.order.zns_auto_trigger' AND payload->>'orderId' = $2 AND payload->>'noticeType' = 'order_delivered'",
            [o.orgId, order.id],
          )
          .then((r) => Number(r.rows[0]!.n)),
      );
    await deliver(o, o.member, order.id, 1, { quantity: '6' });
    expect(await countZnsEvents()).toBe(0);
    await deliver(o, o.member, order.id, 1, { quantity: '4' });
    expect(await countZnsEvents()).toBe(1);
  });

  it('keeps another org out: it cannot deliver or take back, and reads nothing', async () => {
    const a = await org();
    const b = await org();
    const order = await acceptedOrder(a);
    await deliver(a, a.member, order.id, 1);
    await expect(deliver(b, b.owner, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });
    await expect(undeliver(b, b.owner, order.id, 1)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });
    await expect(b.query(b.member, 'crm.sales_order.get', { orderId: order.id })).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });
    expect(await as(b.orgId, b.member, async (c) => (await c.query('SELECT 1 FROM ludy_crm.sales_order_delivery')).rowCount)).toBe(0);
  });

  it('writes audit rows with ids only', async () => {
    const o = await org();
    const order = await acceptedOrder(o);
    await deliver(o, o.member, order.id, 1);
    await undeliver(o, o.member, order.id, 1);
    const audit = await admin((c) =>
      c.query<{ command: string; detail: unknown }>("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'crm.sales_order.%deliver' AND outcome = 'ok' ORDER BY id", [o.orgId]),
    );
    expect(audit.rows.map((r) => r.command)).toEqual(['crm.sales_order.deliver', 'crm.sales_order.undeliver']);
    const text = JSON.stringify(audit.rows);
    for (const needle of ['Công ty ABC', 'Gói kế toán', '0312345678', 'Lê Lợi']) expect(text, needle).not.toContain(needle);
  });
});
