// SPDX-License-Identifier: AGPL-3.0-only
// The duplicate-payment guard of a sales order on PostgreSQL 17 (#12423, follow-up of #12303):
// - a paid sandbox intent never proposes a payment for a real order, while a paid Tingee intent does;
// - an older partial collection still blocks a new QR after more than 20 newer unpaid intents;
// - with Finance off, a collected payment still hides the bank note on the public page and the seller's screen, and refuses the reminder
//   and the approved payment link; it reads nothing across orgs;
// - quotes that failed or were cancelled before a carrier took the parcel do not push a real shipment off the public page.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { createOrg } from '@ludy/kernel';
import { defineQuery } from '@ludy/kernel-runtime';
import type { OrderLinkCreated, OrderPaymentInfo, OrderPublicDocument, OrderSyncPaymentMatchesResult, SalesOrder } from '@ludy/kernel-contract';
import { financeQueries } from '@ludy/mod-finance';
import { orderView } from '../src/order-link.ts';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const BANK_NOTE = 'VCB 0071009998888 - ghi chu chuyen khoan';
const TOTAL = '2200000';

// The guard function as a caller of `orgId` runs it, for an order of any org.
const collectionProbe = defineQuery({
  name: 'kernel.partial_guard_test.has_collection',
  input: z.strictObject({ orgId: z.uuid(), orderId: z.uuid() }),
  access: ['owner'],
  handler: async (ctx, input) => {
    const { rows } = await sql<{ collected: boolean }>`
      SELECT ludy_crm.sales_order_has_collection(${input.orgId}::uuid, ${input.orderId}::uuid) AS collected`.execute(ctx.trx);
    return rows[0]?.collected ?? null;
  },
});

suite('sales order duplicate-payment guard (#12423)', () => {
  let h: Harness;
  let partyId = '';
  let entityId = '';

  beforeAll(async () => {
    h = await startHarness('crm_order_partial_guard', { queries: [...financeQueries, collectionProbe] });
    entityId = (await h.q<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [h.orgId])).rows[0]?.id as string;
    partyId = (
      await h.q<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách kiểm thử', 'person') RETURNING id`, [h.orgId])
    ).rows[0]?.id as string;
    await h.q(
      `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
       VALUES ($1, $2, '1121', '0071009998888', 'VCB')`,
      [h.orgId, entityId],
    );
    await h.q(
      `INSERT INTO ludy_crm.quote_setting (org_id, bank_note) VALUES ($1, $2)
       ON CONFLICT (org_id) DO UPDATE SET bank_note = EXCLUDED.bank_note`,
      [h.orgId, BANK_NOTE],
    );
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });
  const query = <O = unknown>(name: string, input: unknown) => h.runtime.query<O>(name, input, { actor: h.person(h.owner), orgId: h.orgId });
  const appsOff = (apps: string[]) => h.q(`UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1`, [h.orgId, apps]);

  const newOrder = () =>
    exec<SalesOrder>('crm.sales_order.create_direct', {
      partyId,
      currency: 'VND',
      lines: [{ kind: 'item', description: 'Gói dịch vụ', unit: 'gói', quantity: '2', unitPrice: '1000000', vatRate: '10%' }],
    });

  async function intent(orderId: string, over: { provider?: string; status?: string; paid?: string; minutesAgo?: number } = {}): Promise<void> {
    const status = over.status ?? 'pending';
    await h.q(
      `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, paid_at, qr_data, created_at)
       VALUES ($1, $2, $3, $4, 'sales_order', $5, $6, $7, 'VND', $8, CASE WHEN $8 = 'paid' THEN now() END, 'QRDATA', now() - make_interval(mins => $9))`,
      [h.orgId, randomUUID(), entityId, over.provider ?? 'tingee', orderId, TOTAL, over.paid ?? '0', status, over.minutesAgo ?? 0],
    );
  }

  async function publicPage(orderId: string): Promise<OrderPublicDocument> {
    const link = await exec<OrderLinkCreated>('crm.sales_order.link_create', { orderId });
    const doc = await orderView(h.runtime, { token: link.token });
    expect(doc).not.toBeNull();
    return doc as OrderPublicDocument;
  }

  it('ignores a paid sandbox intent and proposes a paid Tingee one', async () => {
    const order = await newOrder();
    await intent(order.id, { provider: 'sandbox', status: 'paid', paid: TOTAL });
    const sandbox = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', { orderId: order.id });
    expect(sandbox.proposed).toBe(0);
    const before = await query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: order.id });
    expect(before.paymentStatus).toBe('unpaid');
    expect(before.hasPartialCollection).toBe(false);
    expect(before.vietQr?.status).toBe('pending');

    await intent(order.id, { status: 'paid', paid: TOTAL });
    const real = await exec<OrderSyncPaymentMatchesResult>('crm.sales_order.sync_payment_matches', { orderId: order.id });
    expect(real.proposedOrderIds).toEqual([order.id]);
  });

  it('keeps the partial collection guard behind more than 20 newer unpaid intents', async () => {
    const order = await newOrder();
    await intent(order.id, { status: 'partial', paid: '500000', minutesAgo: 600 });
    for (let i = 0; i < 21; i += 1) await intent(order.id, { minutesAgo: 100 - i });

    const info = await query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: order.id });
    expect(info.hasPartialCollection).toBe(true);
    expect(info.vietQr).toBeNull();
    expect(info.paymentCollection).toBeNull();
    expect(info.bankNote).toBeNull();
    await expect(query('crm.sales_order.payment_reminder_source', { orderId: order.id })).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED' });
  });

  it('keeps blocking a second transfer after Finance is turned off', async () => {
    const collected = await newOrder();
    const untouched = await newOrder();
    await intent(collected.id, { status: 'partial', paid: '500000' });
    const connectionId = randomUUID();
    const conversationId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, 'Zalo OA', $4)`,
      [h.orgId, connectionId, `oa-${connectionId.slice(0, 8)}`, h.owner],
    );
    await h.q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, last_inbound_at, reply_window_until)
       VALUES ($1, $2, $3, 'direct', $4, $5, 'person', now(), now() + interval '48 hours')`,
      [h.orgId, conversationId, connectionId, `thread-${conversationId.slice(0, 8)}`, partyId],
    );
    const { actor } = await h.grant();
    const asked = await h.propose(actor, 'crm.sales_order.send_payment_link_approved', {
      orderId: collected.id,
      conversationId,
      message: 'Dạ em gửi anh/chị liên kết thanh toán đơn hàng ạ.',
    });

    await appsOff(['finance']);
    try {
      const doc = await publicPage(collected.id);
      expect(doc.hasPartialCollection).toBe(true);
      expect(doc.seller.bankNote).toBeNull();
      expect(doc.vietQr).toBeNull();
      expect(doc.paymentCollection).toBeNull();

      const info = await query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: collected.id });
      expect(info.hasPartialCollection).toBe(true);
      expect(info.bankNote).toBeNull();
      await expect(query('crm.sales_order.payment_reminder_source', { orderId: collected.id })).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED' });
      await expect(h.approve(asked.proposalId)).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED' });

      // An order with no money collected keeps its bank note and its reminder.
      expect((await publicPage(untouched.id)).seller.bankNote).toBe(BANK_NOTE);
      await expect(query('crm.sales_order.payment_reminder_source', { orderId: untouched.id })).resolves.toMatchObject({ hasVietQr: false, bankNote: BANK_NOTE });
    } finally {
      await appsOff([]);
    }

    // The guard function runs under the caller's row security: another org learns nothing.
    const probe = { orgId: h.orgId, orderId: collected.id };
    expect(await query('kernel.partial_guard_test.has_collection', probe)).toBe(true);
    const other = await createOrg(h.runtime, h.person(h.owner), 'Other org 12423');
    expect(await h.runtime.query('kernel.partial_guard_test.has_collection', probe, { actor: h.person(h.owner), orgId: other.orgId })).toBe(false);
  });

  it('shows a real shipment behind five newer quotes that never reached a carrier', async () => {
    const order = await newOrder();
    const connectionId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, 'Carrier stand-in', $4)`,
      [h.orgId, connectionId, `carrier-${connectionId.slice(0, 8)}`, h.owner],
    );
    const shipment = (status: string, tracking: string | null, minutesAgo: number) =>
      h.q(
        `INSERT INTO ludy_crm.sales_order_shipment
           (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, tracking_code, created_at, created_by)
         VALUES ($1, $2, $3, $4, 'ghn', $5, 30000, 500, 'Người nhận', '0900000000', '1 Đường A', 1442, '20109', $6, now() - make_interval(mins => $7), $8)`,
        [h.orgId, randomUUID(), order.id, connectionId, status, tracking, minutesAgo, h.owner],
      );
    await shipment('delivered', 'GHN12423A', 600);
    await shipment('cancelled', 'GHN12423B', 500);
    for (let i = 0; i < 5; i += 1) await shipment(i % 2 === 0 ? 'failed' : 'cancelled', null, 10 + i);

    const doc = await publicPage(order.id);
    expect(doc.fulfillment.shipments.map((s) => s.trackingCode)).toEqual(['GHN12423B', 'GHN12423A']);
  });
});
