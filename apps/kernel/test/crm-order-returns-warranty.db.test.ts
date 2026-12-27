// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave H5 #12631 (Sales Order Returns, Exchanges & Warranty Claims):
// - Quote line optional warrantyMonths propagates to Sales Order on acceptance and direct order creation.
// - Public Order Page (/-/order#<token>) displays active digital warranty badge & accepts return/exchange/warranty claims.
// - Customer Hub (/-/customer#<token>) exposes warrantyLines & XOR-masked returnClaimTargetRef and accepts inline claims.
// - Human decision (approved_exchange), 1-click 0-payable replacement Sales Order draft (pending_confirmation, 100% discount),
//   duplicate replacement guard, claim close, and 30-day SKU defect/return spike detection (>= 3 claims).
// - Dy grounded triage works with AI off (deterministic fallback) and AI on (mocked Dy generator).
// Security, RLS, RBAC, PDPL, org_purge, wake, and AI kill-switch invariants stay in test/invariant/crm-order-returns-warranty.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerPortalLinkCreated,
  CustomerPortalPublicHub,
  EngageWakeCrm,
  OrderLinkCreated,
  OrderReturnClaimItem,
  OrderReturnClaimListResult,
  OrderReturnClaimReplacementCreated,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { crmOrderReturnAi, draftTriageForOrderReturn } from '../src/crm-order-return-ai.ts';
import { customerPortalReturnClaimSubmit, customerPortalView } from '../src/customer-portal-link.ts';
import { orderReturnClaimSubmit, orderView } from '../src/order-link.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Sales Order Returns, Exchanges & Warranty Claims product flows (#12631)', () => {
  const dbName = `ludy_test_returns_flows_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('runs end-to-end warranty propagation, Order Page & Customer Hub claims, human decision, 0-payable replacement order, SKU spike, and Dy triage', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'returns-flows-12631',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@returns-flows.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'returns-flows-12631',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@returns-flows.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Cua Hang Gia Dung Flow');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );

    const { partyId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Minh Chau', email: 'minhchau@returns-flows.test', phone: '0909123456' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Create three delivered orders for the same product description so we can verify public Order Page,
    // Customer Hub inline claim, replacement order draft, and 30-day SKU defect spike (>= 3 claims).
    const makeDeliveredOrder = async (warrantyMonths: number | null) => {
      const order = await rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId,
          currency: 'VND',
          lines: [
            {
              kind: 'item',
              description: 'Noi chien khong dau Aero 5L',
              unit: 'cai',
              quantity: '2',
              unitPrice: '1800000',
              vatRate: '10%',
              warrantyMonths,
            },
          ],
        },
        { actor: asUser(member), orgId },
      );
      expect(order.lines[0]?.warrantyMonths).toBe(warrantyMonths);
      await rt.execute(
        'crm.sales_order.deliver',
        { orderId: order.id, lineNo: 1, quantity: '2' },
        { actor: asUser(member), orgId },
      );
      return order;
    };

    const order1 = await makeDeliveredOrder(12);
    const order2 = await makeDeliveredOrder(12);
    const order3 = await makeDeliveredOrder(12);

    // 2. Public Order Page (/-/order#<token>) shows active 12-month warranty and accepts self-service claim.
    const orderLink1 = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: order1.id },
      { actor: asUser(member), orgId },
    );
    const pubOrderBefore = await orderView(rt, { token: orderLink1.token });
    expect(pubOrderBefore).not.toBeNull();
    expect(pubOrderBefore?.lines[0]?.warrantyMonths).toBe(12);
    expect(pubOrderBefore?.lines[0]?.warrantyStatus).toBe('active');
    expect(pubOrderBefore?.lines[0]?.warrantyExpiresOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(pubOrderBefore?.returnClaims).toEqual([]);

    const submit1 = await orderReturnClaimSubmit(rt, {
      token: orderLink1.token,
      lineNo: 1,
      claimType: 'exchange',
      quantity: '1',
      reason: 'Nut cam ung bi liet mot ben khi mo hop',
      evidenceNote: 'Serial AF-001',
    });
    expect(submit1).toMatchObject({
      status: 'submitted',
      claimType: 'exchange',
      claimStatus: 'submitted',
      lineNo: 1,
      quantity: '1',
      warrantyMonths: 12,
      warrantyValidAtClaim: true,
    });

    // Public orderView reflects the newly submitted claim.
    const pubOrderAfter = await orderView(rt, { token: orderLink1.token });
    expect(pubOrderAfter?.returnClaims).toHaveLength(1);
    expect(pubOrderAfter?.returnClaims?.[0]?.status).toBe('submitted');

    // 3. Customer Hub (/-/customer#<token>) exposes warrantyLines & XOR-masked returnClaimTargetRef and accepts inline claim on order2.
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId },
      { actor: asUser(member), orgId },
    );
    const hubBefore = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub | null;
    expect(hubBefore).not.toBeNull();
    const hubOrder2 = hubBefore?.orders.find((o) => o.number === order2.number);
    expect(hubOrder2).toBeDefined();
    expect(hubOrder2?.returnClaimTargetRef).toMatch(/^[0-9a-f]{32}$/);
    expect(hubOrder2?.warrantyLines).toHaveLength(1);
    expect(hubOrder2?.warrantyLines?.[0]?.warrantyStatus).toBe('active');
    expect(hubOrder2?.warrantyLines?.[0]?.hasOpenClaim).toBe(false);

    const submit2 = await customerPortalReturnClaimSubmit(rt, {
      token: portalLink.token,
      targetRef: hubOrder2!.returnClaimTargetRef!,
      lineNo: 1,
      claimType: 'warranty',
      quantity: '1',
      reason: 'Quat gio keu to khi chay o nhiet do cao',
    });
    expect(submit2).toMatchObject({
      status: 'submitted',
      claimType: 'warranty',
      claimStatus: 'submitted',
      warrantyValidAtClaim: true,
    });

    // 4. Third claim on order3 pushes the same SKU to 3 claims in 30 days -> triggers SKU defect spike!
    const claim3 = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: order3.id,
        lineNo: 1,
        claimType: 'warranty',
        quantity: '1',
        reason: 'Loi cam bien nhiet do tren lo san pham moi',
      },
      { actor: asUser(member), orgId },
    );
    expect(claim3.skuClaimCount30d).toBe(3);
    expect(claim3.skuDefectSpike).toBe(true);

    // 5. Queue list shows summary counts and SKU defect spike list.
    const queue = await rt.query<OrderReturnClaimListResult>(
      'crm.order_return_claim.list',
      { status: 'open', limit: 20, offset: 0 },
      { actor: asUser(member), orgId },
    );
    expect(queue.items).toHaveLength(3);
    expect(queue.summary.openCount).toBe(3);
    expect(queue.summary.spikeCount).toBe(1);
    expect(queue.skuSpikes).toHaveLength(1);
    expect(queue.skuSpikes[0]).toMatchObject({
      label: 'Noi chien khong dau Aero 5L',
      claimCount30d: 3,
      openCount: 3,
      isSpike: true,
    });

    // Locate claim 1 (exchange on order1).
    const claim1 = queue.items.find((i) => i.salesOrderId === order1.id)!;
    expect(claim1).toBeDefined();

    // 6. Replacement draft is blocked before human approval.
    await expect(
      rt.execute('crm.order_return_claim.create_replacement_draft', { claimId: claim1.id }, { actor: asUser(member), orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_NOT_APPROVED_FOR_REPLACEMENT' });

    // Human approves exchange -> 1-click replacement order draft succeeds (pending_confirmation, total = '0', discount = '100').
    const decided1 = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.decide',
      { claimId: claim1.id, status: 'approved_exchange', resolutionNote: 'Duyet doi moi 1-1' },
      { actor: asUser(member), orgId },
    );
    expect(decided1.status).toBe('approved_exchange');
    expect(decided1.decidedBy).toBe(member);

    const repl = await rt.execute<OrderReturnClaimReplacementCreated>(
      'crm.order_return_claim.create_replacement_draft',
      { claimId: claim1.id },
      { actor: asUser(member), orgId },
    );
    expect(repl.replacementOrderStatus).toBe('pending_confirmation');
    expect(repl.claim.replacementOrderId).toBe(repl.replacementOrderId);

    const replOrder = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: repl.replacementOrderId },
      { actor: asUser(member), orgId },
    );
    expect(replOrder.status).toBe('pending_confirmation');
    expect(replOrder.total).toBe('0');
    expect(replOrder.subtotal).toBe('0');
    expect(replOrder.vatAmount).toBe('0');
    expect(replOrder.lines[0]?.quantity).toBe('1');
    expect(replOrder.lines[0]?.discountPercent).toBe('100');
    expect(replOrder.lines[0]?.warrantyMonths).toBe(12);

    // Second replacement draft for same claim is refused.
    await expect(
      rt.execute('crm.order_return_claim.create_replacement_draft', { claimId: claim1.id }, { actor: asUser(member), orgId }),
    ).rejects.toMatchObject({ code: 'REPLACEMENT_ORDER_ALREADY_CREATED' });

    // 7. Human closes claim1; re-closing or re-deciding a closed claim is refused.
    const closed1 = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.close',
      { claimId: claim1.id, resolutionNote: 'Da tao don doi hang' },
      { actor: asUser(member), orgId },
    );
    expect(closed1.status).toBe('closed');
    expect(closed1.closedBy).toBe(member);
    await expect(
      rt.execute('crm.order_return_claim.decide', { claimId: claim1.id, status: 'rejected' }, { actor: asUser(member), orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_CLOSED' });

    // 8. Dy triage works with AI off (deterministic checklist + SKU spike alert + fallback reply) and AI on.
    const triageOff = await draftTriageForOrderReturn(
      rt,
      crmOrderReturnAi({ draftOrderReturnTriage: null }, new DraftBudget()),
      orgId,
      asUser(member),
      { claimId: claim3.id, locale: 'vi' },
    );
    expect(triageOff.ai).toBe('off');
    expect(triageOff.tainted).toBe(false);
    expect(triageOff.warrantyState).toBe('valid');
    expect(triageOff.skuDefectSpike).toBe(true);
    expect(triageOff.skuClaimCount30d).toBe(3);
    expect(triageOff.recommendedAction).toBe('warranty_repair');
    expect(triageOff.checklist.length).toBeGreaterThanOrEqual(3);
    expect(triageOff.replyDraft).toContain(order3.number);

    const triageOn = await draftTriageForOrderReturn(
      rt,
      crmOrderReturnAi(
        {
          draftOrderReturnTriage: async () => ({
            kind: 'ok',
            reply: `Da em xin loi anh/chi ve don ${order3.number} a. Ben em da ghi nhan bao hanh va se lien he kiem tra ngay nhe.`,
            tainted: true,
          }),
        },
        new DraftBudget(),
      ),
      orgId,
      asUser(member),
      { claimId: claim3.id, locale: 'vi' },
    );
    expect(triageOn.ai).toBe('used');
    expect(triageOn.tainted).toBe(true);
    expect(triageOn.replyDraft).toContain(order3.number);

    // 9. Cumulative quantity guard prevents double-compensation across both rejected->re-approved and warranty-refunded->return sequences.
    const orderCap = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Binh giu nhiet 1L',
            unit: 'cai',
            quantity: '1',
            unitPrice: '300000',
            vatRate: '10%',
            warrantyMonths: 6,
          },
        ],
      },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.sales_order.deliver', { orderId: orderCap.id, lineNo: 1, quantity: '1' }, { actor: asUser(member), orgId });

    // Sequence A: claim A rejected, claim B (warranty) approved for refund -> re-approving claim A must fail with CLAIM_QUANTITY_EXCEEDS_DELIVERED.
    const claimCapA = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: orderCap.id, lineNo: 1, claimType: 'return', quantity: '1', reason: 'First attempt rejected' },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.order_return_claim.decide', { claimId: claimCapA.id, status: 'rejected' }, { actor: asUser(member), orgId });

    const claimCapB = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: orderCap.id, lineNo: 1, claimType: 'warranty', quantity: '1', reason: 'Warranty converted to refund' },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.order_return_claim.decide', { claimId: claimCapB.id, status: 'approved_refund_pending' }, { actor: asUser(member), orgId });

    await expect(
      rt.execute('crm.order_return_claim.decide', { claimId: claimCapA.id, status: 'approved_credit' }, { actor: asUser(member), orgId }),
    ).rejects.toMatchObject({ code: 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' });

    // Sequence B: after warranty claim B is approved for refund, creating a new return claim for the same 1 unit is refused,
    // and creating a warranty replacement draft on a new warranty claim for the already-refunded unit is also refused.
    await expect(
      rt.execute(
        'crm.order_return_claim.create',
        { salesOrderId: orderCap.id, lineNo: 1, claimType: 'return', quantity: '1', reason: 'Second refund attempt' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' });

    const claimCapWarranty = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: orderCap.id, lineNo: 1, claimType: 'warranty', quantity: '1', reason: 'Warranty after refund' },
      { actor: asUser(member), orgId },
    );
    await rt.execute(
      'crm.order_return_claim.decide',
      { claimId: claimCapWarranty.id, status: 'warranty_repair' },
      { actor: asUser(member), orgId },
    );
    await expect(
      rt.execute(
        'crm.order_return_claim.create_replacement_draft',
        { claimId: claimCapWarranty.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' });

    // Sequence C: exchange with an active replacement order switched to warranty_repair still counts against delivered quantity.
    const orderCapSwap = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Binh giu nhiet 2L',
            unit: 'cai',
            quantity: '1',
            unitPrice: '350000',
            vatRate: '10%',
            warrantyMonths: 6,
          },
        ],
      },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.sales_order.deliver', { orderId: orderCapSwap.id, lineNo: 1, quantity: '1' }, { actor: asUser(member), orgId });
    const claimSwap1 = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: orderCapSwap.id, lineNo: 1, claimType: 'exchange', quantity: '1', reason: 'Exchange first' },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.order_return_claim.decide', { claimId: claimSwap1.id, status: 'approved_exchange' }, { actor: asUser(member), orgId });
    await rt.execute('crm.order_return_claim.create_replacement_draft', { claimId: claimSwap1.id }, { actor: asUser(member), orgId });
    await rt.execute('crm.order_return_claim.decide', { claimId: claimSwap1.id, status: 'warranty_repair' }, { actor: asUser(member), orgId });
    await expect(
      rt.execute(
        'crm.order_return_claim.create',
        { salesOrderId: orderCapSwap.id, lineNo: 1, claimType: 'return', quantity: '1', reason: 'Double compensation via switch' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' });

    // 10. Public order link works on a 0-total VND replacement order both before and after confirmation
    // without triggering ORDER_FROZEN or allocating a payment code; confirming it never triggers
    // engage.order_unpaid (>24h), and rejects manual payment confirmation & payment reminders.
    const replLinkPending = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: repl.replacementOrderId },
      { actor: asUser(member), orgId },
    );
    expect(replLinkPending.paymentCode).toBeNull();

    const confirmedRepl = await rt.execute<{ status: string; version: number }>(
      'crm.sales_order.confirm',
      { orderId: repl.replacementOrderId, version: replOrder.version },
      { actor: asUser(member), orgId },
    );
    expect(confirmedRepl.status).toBe('confirmed');

    const replLinkConfirmed = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: repl.replacementOrderId, rotate: true },
      { actor: asUser(member), orgId },
    );
    expect(replLinkConfirmed.paymentCode).toBeNull();
    await expect(
      rt.execute(
        'crm.sales_order.confirm_payment',
        { orderId: repl.replacementOrderId, version: confirmedRepl.version, mode: 'manual' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_NOT_ALLOWED' });
    await expect(
      rt.query(
        'crm.sales_order.payment_reminder_source',
        { orderId: repl.replacementOrderId },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_NOT_ALLOWED' });

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.sales_order SET confirmed_at = pg_catalog.now() - interval '25 hours' WHERE org_id = $1 AND id = $2`,
        [orgId, repl.replacementOrderId],
      );
    });
    const wakeFacts = await rt.query<EngageWakeCrm>(
      'crm.wake.facts',
      {},
      { actor: asUser(owner), orgId },
    );
    expect((wakeFacts.ordersUnpaid ?? []).some((row) => row.orderId === repl.replacementOrderId)).toBe(false);

    // 11. Undelivering a line with an active return/exchange claim is refused with ORDER_LINE_HAS_RETURN_CLAIM.
    await expect(
      rt.execute(
        'crm.sales_order.undeliver',
        { orderId: orderCapSwap.id, lineNo: 1 },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_LINE_HAS_RETURN_CLAIM' });

    // 12. Staff can create a return claim on an order whose original party was later merged into a canonical contact.
    const { partyId: dupPartyId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Minh Chau (Old)' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const mergedOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: dupPartyId,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Am sieu toc',
            unit: 'cai',
            quantity: '1',
            unitPrice: '450000',
            vatRate: '10%',
            warrantyMonths: 12,
          },
        ],
      },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.sales_order.deliver', { orderId: mergedOrder.id, lineNo: 1, quantity: '1' }, { actor: asUser(member), orgId });
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupPartyId, keepId: partyId },
      { actor: asUser(owner), orgId },
    );
    const mergedClaim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: mergedOrder.id, lineNo: 1, claimType: 'warranty', quantity: '1', reason: 'Warranty claim after party merge' },
      { actor: asUser(member), orgId },
    );
    expect(mergedClaim.partyId).toBe(partyId);

    // 13. Cancelling a 0-total replacement draft that inherits the original deal_id must NOT revoke
    // the deal-won referral reward or archive its active voucher.
    await rt.execute(
      'crm.referral.program_save',
      { enabled: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: advocateId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Thi Advocate' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: refereeId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pham Van Referee' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.code_ensure',
      { partyId: advocateId },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    const stages = await rt.execute<{ id: string; kind: string }[]>(
      'crm.pipeline.setup',
      {},
      { actor: asUser(owner), orgId },
    );
    const wonStage = stages.find((s) => s.kind === 'won');
    expect(wonStage).toBeDefined();
    const refDeal = await rt.execute<{ id: string; version: number }>(
      'crm.deal.create',
      { partyId: refereeId, referredByPartyId: advocateId, title: 'Don gioi thieu bao hanh', amount: '500000', expectedClose: null },
      { actor: asUser(owner), orgId },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: refDeal.id, version: refDeal.version, stageId: wonStage!.id },
      { actor: asUser(owner), orgId },
    );
    const beforeCancel = await admin((c) =>
      c.query<{ status: string; voucher_status: string | null }>(
        `SELECT rc.status, pc.status AS voucher_status
         FROM ludy_crm.referral_conversion rc
         LEFT JOIN ludy_crm.promo_code pc ON pc.org_id = rc.org_id AND pc.id = rc.reward_promo_code_id
         WHERE rc.org_id = $1 AND rc.deal_id = $2`,
        [orgId, refDeal.id],
      ),
    );
    expect(beforeCancel.rows[0]?.status).toBe('rewarded');
    expect(beforeCancel.rows[0]?.voucher_status).toBe('active');

    const refOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: refereeId,
        dealId: refDeal.id,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'May xay sinh to',
            unit: 'cai',
            quantity: '1',
            unitPrice: '500000',
            vatRate: '10%',
            warrantyMonths: 12,
          },
        ],
      },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.sales_order.deliver', { orderId: refOrder.id, lineNo: 1, quantity: '1' }, { actor: asUser(member), orgId });
    const refClaim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: refOrder.id, lineNo: 1, claimType: 'exchange', quantity: '1', reason: 'Exchange then cancel draft' },
      { actor: asUser(member), orgId },
    );
    await rt.execute('crm.order_return_claim.decide', { claimId: refClaim.id, status: 'approved_exchange' }, { actor: asUser(member), orgId });
    const refRepl = await rt.execute<OrderReturnClaimReplacementCreated>(
      'crm.order_return_claim.create_replacement_draft',
      { claimId: refClaim.id },
      { actor: asUser(member), orgId },
    );
    const refReplOrder = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: refRepl.replacementOrderId }, { actor: asUser(member), orgId });
    expect(refReplOrder.dealId).toBe(refDeal.id);
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: refRepl.replacementOrderId, version: refReplOrder.version, reason: 'Khach doi y giu hang' },
      { actor: asUser(member), orgId },
    );
    const afterCancel = await admin((c) =>
      c.query<{ status: string; voucher_status: string | null }>(
        `SELECT rc.status, pc.status AS voucher_status
         FROM ludy_crm.referral_conversion rc
         LEFT JOIN ludy_crm.promo_code pc ON pc.org_id = rc.org_id AND pc.id = rc.reward_promo_code_id
         WHERE rc.org_id = $1 AND rc.deal_id = $2`,
        [orgId, refDeal.id],
      ),
    );
    expect(afterCancel.rows[0]?.status).toBe('rewarded');
    expect(afterCancel.rows[0]?.voucher_status).toBe('active');
  });
});
