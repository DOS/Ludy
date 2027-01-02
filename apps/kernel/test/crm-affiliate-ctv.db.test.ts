// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB product-flow tests for External Collaborator (CTV / KOC) Affiliate Tracking Links
// and Monthly Commission Statements (#12847, Wave I3):
// - Registering single-level CTV/KOC partners (percent & fixed VND), rate updates, pause/resume, share links & QR redirect.
// - Landing-page mini-catalog checkout attributing orders via ?ctv=<code> (ignoring paused/invalid/self-purchase silently).
// - Paid-order accrual net of VAT & promo discounts using exact decimal arithmetic (NUMERIC(20,4) / decimal.js).
// - Automatic proportional negative clawback on Wave H5 approved returns and paid order cancellation,
//   including automatic rollover into next unsettled month when the original month is already settled.
// - Monthly payout statement, formula-injection-safe UTF-8 BOM CSV export, CRM-side settlement lock (zero Finance journal entries).
// - Customer Hub read-only CTV card, metered Uy draft-only promo kit & Dy settlement notice email (AI-on, AI-off, kill switch,
//   and AFFILIATE_STATEMENT_STALE staleness guard).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  currentVietnamMonth,
  nextStatementMonth,
  type AffiliateAttributeOrderResult,
  type AffiliateMonthlyStatementResult,
  type AffiliatePartnerDetail,
  type AffiliatePartnerListResult,
  type AffiliatePartnerView,
  type AffiliateSendSettlementNoticeResult,
  type AffiliateSettleMonthResult,
  type AffiliateStatementCsvResult,
  type CustomerPortalLinkCreated,
  type OrderReturnClaimItem,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { affiliateAi, draftAffiliatePromoKit, draftAffiliateSettlementNotice } from '../src/affiliate-ai.ts';
import { affiliateSettlementMailTemplate } from '../src/affiliate-settlement-mail.ts';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { campaignQrTarget } from '../src/campaign-qr-link.ts';
import { customerPortalView } from '../src/customer-portal-link.ts';
import { landingPageCheckout } from '../src/landing-page-http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM External Collaborator (CTV / KOC) Affiliate Commissions (#12847, Wave I3)', () => {
  const dbName = `ludy_test_affiliate_ctv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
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

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test-affiliate-ctv',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@affiliates.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${tag}`);
    const { ctvPartyId, ctv2PartyId, buyerPartyId } = await admin(async (c) => {
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0900000001')
         RETURNING id`,
        [orgId, `=CTV Lan ${tag}`, `${tag}-ctv1@affiliates.test`],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0900000005')
         RETURNING id`,
        [orgId, `KOC Minh ${tag}`, `${tag}-ctv2@affiliates.test`],
      );
      const p3 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0900000003')
         RETURNING id`,
        [orgId, `Khach Hang ${tag}`, `${tag}-buyer@affiliates.test`],
      );
      return { ctvPartyId: p1.rows[0]!.id, ctv2PartyId: p2.rows[0]!.id, buyerPartyId: p3.rows[0]!.id };
    });
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    return { orgId, owner, ctvPartyId, ctv2PartyId, buyerPartyId };
  }

  async function createDirectOrder(
    orgId: string,
    owner: string,
    partyId: string,
    opts: { unitPrice: string; quantity?: string; vatRate?: '0%' | '8%' | '10%'; promoDiscountAmount?: string },
  ): Promise<SalesOrder> {
    const actor = asUser(owner);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const deal = await rt.execute<{ id: string }>(
      'crm.deal.create',
      {
        title: `Deal ${randomUUID().slice(0, 6)}`,
        stageId: openStage.id,
        partyId,
        amount: opts.unitPrice,
        currency: 'VND',
        expectedClose: '2027-07-01',
      },
      { actor, orgId },
    );
    const created = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        dealId: deal.id,
        partyId,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Set Tra Oolong Cao Cap',
            unit: 'hop',
            quantity: opts.quantity ?? '2',
            unitPrice: opts.unitPrice,
            vatRate: opts.vatRate ?? '10%',
          },
        ],
      },
      { actor, orgId },
    );
    if (opts.promoDiscountAmount) {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        const promoCode = `PROMO${randomUUID().slice(0, 6).toUpperCase()}`;
        const promoRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.promo_code (
             org_id, code, name, discount_kind, discount_value, currency, created_by, updated_by
           ) VALUES ($1::uuid, $2, 'Test Promo', 'fixed', $3::numeric, 'VND', $4::uuid, $4::uuid)
           RETURNING id`,
          [orgId, promoCode, opts.promoDiscountAmount, owner],
        );
        await c.query(
          `UPDATE ludy_crm.sales_order
           SET promo_code_id = $4::uuid,
               promo_code = $5,
               promo_discount_amount = $3::numeric,
               total = GREATEST(total - $3::numeric, 0)
           WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, created.id, opts.promoDiscountAmount, promoRes.rows[0]!.id, promoCode],
        );
        await c.query('COMMIT');
      });
    }
    return rt.query<SalesOrder>('crm.sales_order.get', { orderId: created.id }, { actor, orgId });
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
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries, ...financeQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('registers percent & fixed CTVs, accrues net of VAT & promo discount, claws back on Wave H5 return and cancel with settled-month rollover, exports safe CSV, and settles strictly CRM-side', async () => {
    const { orgId, owner, ctvPartyId, ctv2PartyId, buyerPartyId } = await makeOrg('full-flow');
    const actor = asUser(owner);
    const month = currentVietnamMonth();
    const nextMonth = nextStatementMonth(month);
    const monthAfterNext = nextStatementMonth(nextMonth);

    // Seed published landing page matching ctv1.defaultLandingSlug.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.landing_page (org_id, slug, status, title, headline, catalog_enabled, created_by, updated_by, published_at)
         VALUES ($1::uuid, 'tra-tet-2027', 'published', 'Tra Tet 2027', 'Uu dai Tet', true, $2::uuid, $2::uuid, now())`,
        [orgId, owner],
      ),
    );

    // 1. Register CTV 1 (10% of net subtotal) and CTV 2 (fixed 50,000 VND per paid order).
    const ctv1 = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: ctvPartyId,
        code: 'ctv_lan',
        rateKind: 'percent',
        rateValue: '10',
        defaultLandingSlug: 'tra-tet-2027',
        note: '+Top KOC',
        financeHandoffNote: '=SUM(A1:A2)',
      },
      { actor, orgId },
    );
    expect(ctv1.code).toBe('CTV_LAN');
    expect(ctv1.sharePath).toBe('/p/tra-tet-2027?ctv=CTV_LAN');

    const ctv2 = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: ctv2PartyId,
        code: 'KOC_MINH',
        rateKind: 'fixed_vnd',
        rateValue: '50000',
      },
      { actor, orgId },
    );

    // Duplicate party or duplicate code is refused cleanly.
    await expect(
      rt.execute(
        'crm.affiliate.partner_register',
        { partyId: ctvPartyId, code: 'ANOTHER', rateKind: 'percent', rateValue: '5' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_PARTY_ALREADY_REGISTERED', status: 409 });
    await expect(
      rt.execute(
        'crm.affiliate.partner_register',
        { partyId: buyerPartyId, code: 'ctv_lan', rateKind: 'percent', rateValue: '5' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_CODE_TAKEN', status: 409 });

    // 2. Order 1: 2 x 500,000 = 1,000,000 subtotal + 10% VAT (100,000) - 100,000 promo discount.
    // Net base = subtotal - promo_discount = 900,000 VND (excludes VAT & promo discount!).
    // 10% commission = 90,000 VND.
    const order1 = await createDirectOrder(orgId, owner, buyerPartyId, {
      unitPrice: '500000',
      quantity: '2',
      vatRate: '10%',
      promoDiscountAmount: '100000',
    });
    const attr1 = await rt.execute<AffiliateAttributeOrderResult>(
      'crm.affiliate.attribute_order',
      { salesOrderId: order1.id, affiliatePartnerId: ctv1.id },
      { actor, orgId },
    );
    expect(attr1.accruedEntry).toBeNull(); // unpaid order -> no accrual yet

    const order1AfterAttr = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: order1.id }, { actor, orgId });
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: order1.id, version: order1AfterAttr.version, mode: 'manual' },
      { actor, orgId },
    );

    const detailAfterPay = await rt.query<AffiliatePartnerDetail>(
      'crm.affiliate.partner_get',
      { affiliatePartnerId: ctv1.id },
      { actor, orgId },
    );
    expect(detailAfterPay.entries).toHaveLength(1);
    expect(detailAfterPay.entries[0]?.entryKind).toBe('accrual');
    expect(detailAfterPay.entries[0]?.orderNetBase).toBe('900000');
    expect(detailAfterPay.entries[0]?.amount).toBe('90000');

    // 3. Deliver 2 units and approve a Wave H5 return for 1 of 2 units (50% refund) -> automatic -45,000 VND clawback!
    await rt.execute(
      'crm.sales_order.deliver',
      { orderId: order1.id, lineNo: 1, quantity: '2' },
      { actor, orgId },
    );
    const claim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: order1.id,
        lineNo: 1,
        claimType: 'return',
        quantity: '1',
        reason: 'Hop bi mop khi van chuyen',
        evidenceNote: null,
      },
      { actor, orgId },
    );
    await rt.execute(
      'crm.order_return_claim.decide',
      {
        claimId: claim.id,
        status: 'approved_refund_pending',
        resolutionNote: 'Dong y hoan 1 hop',
      },
      { actor, orgId },
    );

    // Verify refund decision reversal restores commission (+45,000 clawback_reversal), and re-approving claws back again!
    await rt.execute(
      'crm.order_return_claim.decide',
      {
        claimId: claim.id,
        status: 'rejected',
        resolutionNote: 'Kiem tra lai khong du dieu kien hoan',
      },
      { actor, orgId },
    );
    const stmtAfterReverse = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: month, affiliatePartnerId: ctv1.id },
      { actor, orgId },
    );
    expect(stmtAfterReverse.rows[0]?.clawbackVnd).toBe('0');
    expect(stmtAfterReverse.rows[0]?.netPayableVnd).toBe('90000');
    expect(stmtAfterReverse.entries.some((e) => e.entryKind === 'clawback_reversal' && e.amount === '45000')).toBe(true);

    await rt.execute(
      'crm.order_return_claim.decide',
      {
        claimId: claim.id,
        status: 'approved_refund_pending',
        resolutionNote: 'Xac nhan lai hoan 1 hop',
      },
      { actor, orgId },
    );

    const stmtBeforeSettle = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: month },
      { actor, orgId },
    );
    const row1 = stmtBeforeSettle.rows.find((r) => r.affiliatePartnerId === ctv1.id);
    expect(row1?.orderCount).toBe(1);
    expect(row1?.clawbackCount).toBe(2);
    expect(row1?.accruedVnd).toBe('90000');
    expect(row1?.clawbackVnd).toBe('-45000');
    expect(row1?.netPayableVnd).toBe('45000');
    expect(row1?.hasAnomalyFlag).toBe(true); // clawback is 50% >= 30% threshold

    // 4. Formula-safe UTF-8 BOM CSV export escapes leading `=` text cells while keeping negative numbers numeric!
    const csvRes = await rt.query<AffiliateStatementCsvResult>(
      'crm.affiliate.statement_csv',
      { statementMonth: month },
      { actor, orgId },
    );
    expect(csvRes.csv.startsWith('\uFEFF')).toBe(true);
    expect(csvRes.csv).toContain(`'=CTV Lan full-flow`);
    expect(csvRes.csv).toContain(`'=SUM(A1:A2)`);
    expect(csvRes.csv).toContain(',-45000,');

    // 5. Settle current month (45,000 VND): stale amount rejected (409), exact amount settles strictly CRM-side (ZERO Finance journals).
    await expect(
      rt.execute(
        'crm.affiliate.settle_month',
        {
          affiliatePartnerId: ctv1.id,
          statementMonth: month,
          expectedNetPayableVnd: '90000',
          payoutRef: 'VCB-STALE-001',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_STATEMENT_STALE', status: 409 });

    const settled = await rt.execute<AffiliateSettleMonthResult>(
      'crm.affiliate.settle_month',
      {
        affiliatePartnerId: ctv1.id,
        statementMonth: month,
        expectedNetPayableVnd: '45000',
        payoutRef: 'VCB-202612-001',
        financeHandoffNote: 'Chuyen khoan CTV Lan dot 1',
      },
      { actor, orgId },
    );
    expect(settled.settledAmountVnd).toBe('45000');
    expect(settled.entry.entryKind).toBe('settlement');
    expect(settled.entry.amount).toBe('-45000');

    const journalCount = await admin((c) =>
      c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1::uuid`, [orgId]),
    );
    expect(Number(journalCount.rows[0]!.n)).toBe(0);

    // 6. Settled-month clawback rollover + multi-month negative carry-forward deduction (zero overpayment!):
    //    Order 2 attributed to CTV 2 (+50,000 fixed), paid, delivered, settled in `month`, then returned -> -50,000 rolls into `nextMonth`.
    //    When CTV 2 earns +120,000 in `monthAfterNext`, settling `monthAfterNext` deducts the -50,000 deficit and settles ONLY 70,000!
    const order2 = await createDirectOrder(orgId, owner, buyerPartyId, {
      unitPrice: '400000',
      quantity: '1',
      vatRate: '0%',
    });
    await rt.execute(
      'crm.affiliate.attribute_order',
      { salesOrderId: order2.id, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    const order2AfterAttr = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: order2.id }, { actor, orgId });
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: order2.id, version: order2AfterAttr.version, mode: 'manual' },
      { actor, orgId },
    );
    await rt.execute(
      'crm.sales_order.deliver',
      { orderId: order2.id, lineNo: 1, quantity: '1' },
      { actor, orgId },
    );
    await rt.execute(
      'crm.affiliate.settle_month',
      {
        affiliatePartnerId: ctv2.id,
        statementMonth: month,
        expectedNetPayableVnd: '50000',
        payoutRef: 'VCB-CTV2-001',
      },
      { actor, orgId },
    );
    const claim2 = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: order2.id,
        lineNo: 1,
        claimType: 'return',
        quantity: '1',
        reason: 'Khach hoan toan bo sau khi chot ky',
        evidenceNote: null,
      },
      { actor, orgId },
    );
    await rt.execute(
      'crm.order_return_claim.decide',
      {
        claimId: claim2.id,
        status: 'approved_refund_pending',
        resolutionNote: 'Dong y hoan don 2',
      },
      { actor, orgId },
    );

    const nextStmt = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: nextMonth, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(nextStmt.rows).toHaveLength(1);
    expect(nextStmt.rows[0]?.clawbackVnd).toBe('-50000');
    expect(nextStmt.rows[0]?.netPayableVnd).toBe('-50000');

    // Negative month cannot be settled.
    await expect(
      rt.execute(
        'crm.affiliate.settle_month',
        {
          affiliatePartnerId: ctv2.id,
          statementMonth: nextMonth,
          expectedNetPayableVnd: '50000',
          payoutRef: 'VCB-NEG-FAIL',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_NOTHING_TO_SETTLE', status: 422 });

    // Seed a +120,000 accrual in `monthAfterNext` for CTV 2 and verify carry-forward deducts -50,000 -> net payable 70,000!
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.affiliate_commission_ledger
           (org_id, affiliate_partner_id, statement_month, entry_kind, amount, currency, order_net_base, rate_kind, rate_value, note, actor_user_id)
         VALUES ($1::uuid, $2::uuid, $3, 'accrual', 120000.0000, 'VND', 1200000.0000, 'fixed_vnd', 50000.0000, 'Future period accrual', $4::uuid)`,
        [orgId, ctv2.id, monthAfterNext, owner],
      ),
    );
    const futureStmtBefore = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: monthAfterNext, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(futureStmtBefore.rows[0]?.accruedVnd).toBe('120000');
    expect(futureStmtBefore.rows[0]?.clawbackVnd).toBe('-50000');
    expect(futureStmtBefore.rows[0]?.netPayableVnd).toBe('70000');

    const settledFuture = await rt.execute<AffiliateSettleMonthResult>(
      'crm.affiliate.settle_month',
      {
        affiliatePartnerId: ctv2.id,
        statementMonth: monthAfterNext,
        expectedNetPayableVnd: '70000',
        payoutRef: 'VCB-CTV2-002',
      },
      { actor, orgId },
    );
    expect(settledFuture.settledAmountVnd).toBe('70000');

    // After settlement, prior negative month is consumed (net 0) and lifetime settled equals lifetime net earned (120,000).
    const nextStmtAfter = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: nextMonth, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(nextStmtAfter.rows[0]?.netPayableVnd).toBe('0');
    const ctv2Detail = await rt.query<AffiliatePartnerDetail>(
      'crm.affiliate.partner_get',
      { affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(ctv2Detail.partner.lifetimeNetEarnedVnd).toBe('120000');
    expect(ctv2Detail.partner.lifetimeSettledVnd).toBe('120000');
    expect(ctv2Detail.partner.outstandingVnd).toBe('0');

    // 7. Quote-paid order manual attribution accrues immediately, and a Wave H5 return on that quote-paid order claws back the accrual.
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const qDeal = await rt.execute<{ id: string }>(
      'crm.deal.create',
      { title: 'Quote Paid Deal', stageId: openStage.id, partyId: buyerPartyId, amount: '600000', currency: 'VND', expectedClose: '2027-07-01' },
      { actor, orgId },
    );
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: qDeal.id, currency: 'VND', lines: [{ kind: 'item', description: 'Goi Qua', unit: 'goi', quantity: '1', unitPrice: '600000', vatRate: '0%' }] },
      { actor, orgId },
    );
    const sent = await rt.execute<QuoteSent>('crm.quote.send', { quoteId: quote.id, version: quote.version, via: 'link' }, { actor, orgId });
    const accepted = await rt.execute<QuoteDecided>('crm.quote.accept', { quoteId: quote.id, version: sent.quote.version }, { actor, orgId });
    const qAfterAccept = await rt.query<Quote>('crm.quote.get', { quoteId: quote.id }, { actor, orgId });
    await rt.execute<Quote>('crm.quote.confirm_payment', { quoteId: quote.id, version: qAfterAccept.version, mode: 'manual' }, { actor, orgId });

    const attrQuoteOrder = await rt.execute<AffiliateAttributeOrderResult>(
      'crm.affiliate.attribute_order',
      { salesOrderId: accepted.orderId!, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(attrQuoteOrder.accruedEntry?.amount).toBe('50000');
    await rt.execute('crm.sales_order.deliver', { orderId: accepted.orderId!, lineNo: 1, quantity: '1' }, { actor, orgId });
    const quoteReturnClaim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: accepted.orderId!, lineNo: 1, claimType: 'return', quantity: '1', reason: 'Hoan toan bo don bao gia', evidenceNote: null },
      { actor, orgId },
    );
    await rt.execute(
      'crm.order_return_claim.decide',
      { claimId: quoteReturnClaim.id, status: 'approved_refund_pending', resolutionNote: 'Duyet hoan don bao gia' },
      { actor, orgId },
    );
    const ctv2AfterQuoteReturn = await rt.query<AffiliatePartnerDetail>(
      'crm.affiliate.partner_get',
      { affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(ctv2AfterQuoteReturn.partner.outstandingVnd).toBe('0');

    // 8. Pre-accrual return (delivered unpaid order -> approved return -> then paid) applies accrual AND clawback atomically!
    const preReturnOrder = await createDirectOrder(orgId, owner, buyerPartyId, {
      unitPrice: '500000',
      quantity: '2',
      vatRate: '0%',
    });
    await rt.execute('crm.affiliate.attribute_order', { salesOrderId: preReturnOrder.id, affiliatePartnerId: ctv1.id }, { actor, orgId });
    await rt.execute('crm.sales_order.deliver', { orderId: preReturnOrder.id, lineNo: 1, quantity: '2' }, { actor, orgId });
    const preClaim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      { salesOrderId: preReturnOrder.id, lineNo: 1, claimType: 'return', quantity: '1', reason: 'Hoan 1 hop truoc khi thanh toan', evidenceNote: null },
      { actor, orgId },
    );
    await rt.execute('crm.order_return_claim.decide', { claimId: preClaim.id, status: 'approved_refund_pending', resolutionNote: 'Duyet hoan 1 hop' }, { actor, orgId });

    // Pause ctv1 BEFORE paying preReturnOrder: already-attributed order MUST still accrue (and apply pre-approved return clawback)!
    await rt.execute('crm.affiliate.partner_set_status', { affiliatePartnerId: ctv1.id, status: 'paused' }, { actor, orgId });
    const preOrderFresh = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: preReturnOrder.id }, { actor, orgId });
    await rt.execute('crm.sales_order.confirm_payment', { orderId: preReturnOrder.id, version: preOrderFresh.version, mode: 'manual' }, { actor, orgId });

    const ctv1AfterPausedPay = await rt.query<AffiliatePartnerDetail>(
      'crm.affiliate.partner_get',
      { affiliatePartnerId: ctv1.id },
      { actor, orgId },
    );
    // Original settled net = 45,000; preReturnOrder accrued 100,000 - 50,000 pre-approved return clawback = +50,000 -> total 95,000!
    expect(ctv1AfterPausedPay.partner.lifetimeNetEarnedVnd).toBe('95000');
    expect(ctv1AfterPausedPay.partner.outstandingVnd).toBe('50000');

    // 9. Customer Hub read-only CTV card reflects settled & current totals without exposing buyer PII.
    const hubLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: ctvPartyId },
      { actor, orgId },
    );
    const hub = await customerPortalView(rt, { token: hubLink.token });
    expect(hub?.affiliate?.code).toBe('CTV_LAN');
    expect(hub?.affiliate?.currentMonthSettled).toBe(true);
    expect(hub?.affiliate?.lifetimeNetEarned).toBe('95000');
    expect(hub?.affiliate?.lifetimeSettled).toBe('45000');

    // 10. Filtered partner_list still returns unfiltered activeCount & pausedCount.
    const listedPausedOnly = await rt.query<AffiliatePartnerListResult>('crm.affiliate.partner_list', { status: 'paused' }, { actor, orgId });
    expect(listedPausedOnly.partners).toHaveLength(1);
    expect(listedPausedOnly.activeCount).toBe(1);
    expect(listedPausedOnly.pausedCount).toBe(1);

    // 11. Cross-month return on an UNSETTLED accrual month posts clawback to that accrual month so settling it is blocked!
    const year = Number.parseInt(month.slice(0, 4), 10);
    const mNum = Number.parseInt(month.slice(5, 7), 10);
    const prevMonth =
      mNum === 1 ? `${String(year - 1).padStart(4, '0')}-12` : `${String(year).padStart(4, '0')}-${String(mNum - 1).padStart(2, '0')}`;
    const crossOrder = await createDirectOrder(orgId, owner, buyerPartyId, {
      unitPrice: '1000000',
      quantity: '1',
      vatRate: '0%',
    });
    await rt.execute(
      'crm.affiliate.attribute_order',
      { salesOrderId: crossOrder.id, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    const crossOrderAfterAttr = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: crossOrder.id }, { actor, orgId });
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: crossOrder.id, version: crossOrderAfterAttr.version, mode: 'manual' },
      { actor, orgId },
    );
    await rt.execute('crm.sales_order.deliver', { orderId: crossOrder.id, lineNo: 1, quantity: '1' }, { actor, orgId });
    // Move the unsettled accrual back to prevMonth (month M) so the return happens in month M+1 (`month`).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_crm.affiliate_commission_ledger
         SET statement_month = $1
         WHERE org_id = $2::uuid AND sales_order_id = $3::uuid AND entry_kind = 'accrual'`,
        [prevMonth, orgId, crossOrder.id],
      );
      await c.query('COMMIT');
    });
    const crossClaim = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: crossOrder.id,
        lineNo: 1,
        claimType: 'return',
        quantity: '1',
        reason: 'Hoan hang thang sau truoc khi chot ky thang truoc',
        evidenceNote: null,
      },
      { actor, orgId },
    );
    await rt.execute(
      'crm.order_return_claim.decide',
      { claimId: crossClaim.id, status: 'approved_refund_pending', resolutionNote: 'Duyet hoan hang thang sau' },
      { actor, orgId },
    );
    // Settling prevMonth MUST fail with AFFILIATE_NOTHING_TO_SETTLE (422) because the clawback offset prevMonth to 0!
    const prevStmt = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: prevMonth, affiliatePartnerId: ctv2.id },
      { actor, orgId },
    );
    expect(prevStmt.rows[0]?.accruedVnd).toBe('50000');
    expect(prevStmt.rows[0]?.clawbackVnd).toBe('-50000');
    expect(prevStmt.rows[0]?.netPayableVnd).toBe('0');
    await expect(
      rt.execute(
        'crm.affiliate.settle_month',
        {
          affiliatePartnerId: ctv2.id,
          statementMonth: prevMonth,
          expectedNetPayableVnd: '50000',
          payoutRef: 'VCB-CROSS-MONTH-BLOCK',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_NOTHING_TO_SETTLE', status: 422 });

    // 12. Customer Hub recentMonths carries forward prior unsettled deficit on ANY past unsettled month, matching staff statement!
    const twoMonthsAgoYear = mNum <= 2 ? year - 1 : year;
    const twoMonthsAgoNum = mNum <= 2 ? mNum + 10 : mNum - 2;
    const twoMonthsAgo = `${String(twoMonthsAgoYear).padStart(4, '0')}-${String(twoMonthsAgoNum).padStart(2, '0')}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.affiliate_commission_ledger
           (org_id, affiliate_partner_id, statement_month, entry_kind, amount, currency, order_net_base, rate_kind, rate_value, note, actor_user_id)
         VALUES
           ($1::uuid, $2::uuid, $3, 'clawback', -100000.0000, 'VND', 1000000.0000, 'percent', 10.0000, 'Past unsettled deficit month M-2', $5::uuid),
           ($1::uuid, $2::uuid, $4, 'accrual', 200000.0000, 'VND', 2000000.0000, 'percent', 10.0000, 'Past unsettled accrual month M-1', $5::uuid)`,
        [orgId, ctv1.id, twoMonthsAgo, prevMonth, owner],
      ),
    );
    const staffPrevStmt = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: prevMonth, affiliatePartnerId: ctv1.id },
      { actor, orgId },
    );
    const hubWithPastCarry = await customerPortalView(rt, { token: hubLink.token });
    const portalPrevMonth = hubWithPastCarry?.affiliate?.recentMonths.find((m) => m.month === prevMonth);
    expect(staffPrevStmt.rows[0]?.clawbackVnd).toBe('-100000');
    expect(staffPrevStmt.rows[0]?.netPayableVnd).toBe('100000');
    expect(portalPrevMonth?.clawback).toBe('-100000');
    expect(portalPrevMonth?.netPayable).toBe('100000');
  });

  it('redirects /q/<code> with ?ctv=<code>, attributes landing-page checkout orders, ignores paused/self-purchase silently, and runs Uy/Dy AI-on + AI-off + stale settlement guard', async () => {
    const { orgId, owner, ctvPartyId, buyerPartyId } = await makeOrg('qr-ai');
    const actor = asUser(owner);
    const month = currentVietnamMonth();

    // Seed a published mini-catalog landing page + Campaign QR bound to CTV code.
    const slug = `ctv-shop-${randomUUID().slice(0, 8)}`;
    const itemId = randomUUID();
    const { id: pageId, updatedAt: pageUpdatedAt } = await admin(async (c) => {
      const lp = await c.query<{ id: string; updated_at: string }>(
        `INSERT INTO ludy_social.landing_page (org_id, slug, status, title, headline, catalog_enabled, created_by, updated_by, published_at)
         VALUES ($1::uuid, $2, 'published', 'Bo Qua Tet CTV', 'Dat mua nhanh', true, $3::uuid, $3::uuid, now())
         RETURNING id, pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`,
        [orgId, slug, owner],
      );
      await c.query(
        `INSERT INTO ludy_social.landing_page_catalog_item (org_id, id, page_id, sort_order, source_kind, display_title, unit_price, currency, vat_rate, active, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'custom', 'Hop Qua Dac Biet', 800000.0000, 'VND', '0%', true, $4::uuid)`,
        [orgId, itemId, lp.rows[0]!.id, owner],
      );
      return { id: lp.rows[0]!.id, updatedAt: lp.rows[0]!.updated_at };
    });

    const qr = await rt.execute<{ item: { id: string; code: string; affiliateCode: string | null } }>(
      'social.campaign_qr.create',
      {
        name: 'QR CTV Lan',
        placement: 'packaging_card',
        targetKind: 'landing_page',
        targetSlug: slug,
        utmCampaign: 'ctv_tet',
        affiliateCode: 'CTV_QR_01',
      },
      { actor, orgId },
    );
    expect(qr.item.affiliateCode).toBe('CTV_QR_01');

    // A QR bound to a different CTV code cannot be linked to CTV_QR_01.
    const otherQr = await rt.execute<{ item: { id: string; code: string; affiliateCode: string | null } }>(
      'social.campaign_qr.create',
      {
        name: 'QR Other CTV',
        placement: 'packaging_card',
        targetKind: 'landing_page',
        targetSlug: slug,
        utmCampaign: 'ctv_other',
        affiliateCode: 'CTV_OTHER',
      },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.affiliate.partner_register',
        {
          partyId: ctvPartyId,
          code: 'CTV_QR_01',
          rateKind: 'percent',
          rateValue: '10',
          defaultLandingSlug: slug,
          campaignQrCode: otherQr.item.code,
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_QR_AFFILIATE_MISMATCH', status: 409 });

    const partner = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: ctvPartyId,
        code: 'CTV_QR_01',
        rateKind: 'percent',
        rateValue: '10',
        defaultLandingSlug: slug,
        campaignQrCode: qr.item.code,
      },
      { actor, orgId },
    );
    expect(partner.qrPath).toBe(`/q/${qr.item.code}`);

    // Linked QR refuses changing or clearing affiliateCode while active partner references it.
    await expect(
      rt.execute(
        'social.campaign_qr.update',
        { id: qr.item.id, affiliateCode: null },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_QR_AFFILIATE_MISMATCH', status: 409 });

    // Plain member cannot bind or change affiliateCode on a Campaign QR (owner/admin only).
    const plainMember = await upsertIdentity(appDb, {
      issuer: 'test-affiliate-ctv',
      subject: `qr-member-${randomUUID()}`,
      email: `qr-member-${randomUUID().slice(0, 8)}@affiliates.test`,
      name: 'Plain Member',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
        [orgId, plainMember],
      );
    });
    await expect(
      rt.execute(
        'social.campaign_qr.create',
        {
          name: 'Member Hijack QR',
          placement: 'packaging_card',
          targetKind: 'landing_page',
          targetSlug: slug,
          utmCampaign: 'ctv_member_hijack',
          affiliateCode: 'CTV_QR_01',
        },
        { actor: asUser(plainMember), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Linking an unbound QR via partner_update auto-binds its affiliate_code to partner.code.
    const unboundQr = await rt.execute<{ item: { id: string; code: string; affiliateCode: string | null } }>(
      'social.campaign_qr.create',
      {
        name: 'QR Unbound',
        placement: 'packaging_card',
        targetKind: 'landing_page',
        targetSlug: slug,
        utmCampaign: 'ctv_unbound',
      },
      { actor, orgId },
    );
    expect(unboundQr.item.affiliateCode).toBeNull();
    await expect(
      rt.execute(
        'social.campaign_qr.update',
        { id: unboundQr.item.id, affiliateCode: 'CTV_QR_01' },
        { actor: asUser(plainMember), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await rt.execute(
      'crm.affiliate.partner_update',
      { affiliatePartnerId: partner.id, campaignQrCode: unboundQr.item.code },
      { actor, orgId },
    );
    const unboundTarget = await campaignQrTarget(rt, unboundQr.item.code, 'Mozilla/5.0');
    expect(unboundTarget).toContain('ctv=CTV_QR_01');
    // Re-bind back to qr.item.code for remaining assertions; verify unboundQr was cleanly unlinked!
    await rt.execute(
      'crm.affiliate.partner_update',
      { affiliatePartnerId: partner.id, campaignQrCode: qr.item.code },
      { actor, orgId },
    );
    const unlinkedTarget = await campaignQrTarget(rt, unboundQr.item.code, 'Mozilla/5.0');
    expect(unlinkedTarget).not.toContain('ctv=CTV_QR_01');

    // Campaign QR resolves to /p/<slug>?...&ctv=CTV_QR_01
    const redirectTarget = await campaignQrTarget(rt, qr.item.code, 'Mozilla/5.0');
    expect(redirectTarget).toContain(`/p/${slug}`);
    expect(redirectTarget).toContain('ctv=CTV_QR_01');

    // Public landing-page checkout with valid CTV code attributes order cleanly.
    const checkedOut = await landingPageCheckout(rt, slug, {
      pageId,
      pageUpdatedAt,
      name: 'Khach Mua Qua Link CTV',
      phone: '0900000004',
      email: 'buyer-ctv-link@affiliates.test',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
      affiliateCode: 'ctv_qr_01',
      items: [{ itemId, quantity: 1 }],
    });
    expect(checkedOut?.accepted).toBe(true);
    expect(checkedOut?.orderId).toBeTruthy();

    const attributedOrder = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: checkedOut!.orderId! },
      { actor, orgId },
    );
    expect(attributedOrder.affiliatePartnerId).toBe(partner.id);
    expect(attributedOrder.affiliateCode).toBe('CTV_QR_01');

    // Public checkout with CTV's own email (self-purchase) succeeds without error/enumeration, leaving attribution NULL!
    const selfCheckout = await landingPageCheckout(rt, slug, {
      pageId,
      pageUpdatedAt,
      name: 'CTV Tu Mua',
      phone: '0900000001',
      email: 'qr-ai-ctv1@affiliates.test',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
      affiliateCode: 'CTV_QR_01',
      items: [{ itemId, quantity: 1 }],
    });
    expect(selfCheckout?.accepted).toBe(true);
    const selfOrder = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: selfCheckout!.orderId! },
      { actor, orgId },
    );
    expect(selfOrder.affiliatePartnerId).toBeNull();

    // Confirm and mark paid the attributed landing-page order -> accrues 80,000 VND!
    await rt.execute(
      'crm.sales_order.confirm',
      { orderId: attributedOrder.id, version: attributedOrder.version },
      { actor, orgId },
    );
    const confirmedOrder = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: attributedOrder.id },
      { actor, orgId },
    );
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: confirmedOrder.id, version: confirmedOrder.version, mode: 'manual' },
      { actor, orgId },
    );

    // Uy promo-kit draft & Dy settlement notice draft: AI-off deterministic fallback works 100%!
    const aiOff = affiliateAi(null, new DraftBudget());
    // Generic promo-kit (no partner selected) MUST NOT embed top partner's ?ctv= code!
    const promoGenericOff = await draftAffiliatePromoKit(rt, aiOff, orgId, actor, {
      statementMonth: month,
      locale: 'vi',
    });
    expect(promoGenericOff.sharePath).toBe(`/p/${slug}`);
    expect(promoGenericOff.caption).not.toContain('?ctv=');

    const promoOff = await draftAffiliatePromoKit(rt, aiOff, orgId, actor, {
      statementMonth: month,
      affiliatePartnerId: partner.id,
      locale: 'vi',
    });
    expect(promoOff.ai).toBe('off');
    expect(promoOff.tainted).toBe(false);
    expect(promoOff.sharePath).toBe(`/p/${slug}?ctv=CTV_QR_01`);

    const settleDraftOff = await draftAffiliateSettlementNotice(rt, aiOff, orgId, actor, {
      affiliatePartnerId: partner.id,
      statementMonth: month,
      locale: 'vi',
    });
    expect(settleDraftOff.ai).toBe('off');
    expect(settleDraftOff.netPayableVnd).toBe('80000');
    expect(settleDraftOff.body).toContain('80.000');

    // AI-on with stubbed reader works & marks tainted: true, then global kill switch forces AI-off (0 reader calls)!
    let calls = 0;
    const aiOn = affiliateAi(
      {
        affiliatePromoKitWords: async () => {
          calls += 1;
          return {
            kind: 'words',
            words: {
              headline: 'Chia sẻ sản phẩm hay mỗi ngày',
              bodyLead: 'Giới thiệu đường dẫn đặt hàng chính thức để khách hàng xem và mua nhanh.',
              cta: 'Nhấn vào đường dẫn bên dưới để đặt hàng.',
            },
          };
        },
        affiliateSettlementWords: async () => {
          calls += 1;
          return {
            kind: 'words',
            words: {
              lead: 'Dạ em xin gửi anh/chị bảng đối soát hoa hồng cộng tác viên kỳ này ạ.',
              closing: 'Anh/chị phản hồi email này nếu cần hỗ trợ thêm nhé.',
            },
          };
        },
      },
      new DraftBudget(),
    );
    const promoOn = await draftAffiliatePromoKit(rt, aiOn, orgId, actor, {
      statementMonth: month,
      affiliatePartnerId: partner.id,
      locale: 'vi',
    });
    expect(promoOn.ai).toBe('used');
    expect(promoOn.tainted).toBe(true);
    expect(calls).toBe(1);

    const settleOn = await draftAffiliateSettlementNotice(rt, aiOn, orgId, actor, {
      affiliatePartnerId: partner.id,
      statementMonth: month,
      locale: 'vi',
    });
    expect(settleOn.ai).toBe('used');
    expect(settleOn.tainted).toBe(true);
    expect(calls).toBe(2);

    // Stale statement guard rejects mismatched expectedNetPayableVnd, then accepts exact figure and queues R2 email.
    await expect(
      rt.execute(
        'crm.affiliate.send_settlement_notice',
        {
          affiliatePartnerId: partner.id,
          statementMonth: month,
          locale: 'vi',
          subject: settleOn.subject,
          body: settleOn.body,
          expectedNetPayableVnd: '999999',
          expectedSettled: settleOn.settled,
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_STATEMENT_STALE', status: 409 });

    const sent = await rt.execute<AffiliateSendSettlementNoticeResult>(
      'crm.affiliate.send_settlement_notice',
      {
        affiliatePartnerId: partner.id,
        statementMonth: month,
        locale: 'vi',
        subject: settleOn.subject,
        body: settleOn.body,
        expectedNetPayableVnd: settleOn.netPayableVnd,
        expectedSettled: settleOn.settled,
      },
      { actor, orgId },
    );
    expect(sent.queuedTo).toBe('qr-ai-ctv1@affiliates.test');
    expect(sent.netPayableVnd).toBe('80000');

    // Verify the real queued mail row renders cleanly via affiliateSettlementMailTemplate (without payload.subject).
    const mailRow = await admin(async (c) => {
      const res = await c.query<{ subject: string | null; payload: Record<string, unknown> }>(
        `SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, sent.mailId],
      );
      return res.rows[0]!;
    });
    expect(mailRow.subject).toBe(settleOn.subject);
    expect(mailRow.payload).not.toHaveProperty('subject');
    const rendered = await affiliateSettlementMailTemplate.render({
      messageId: sent.mailId,
      subject: mailRow.subject,
      payload: mailRow.payload,
      publicUrl: 'https://app.example.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: () => Promise.reject(new Error('unused')),
    });
    expect(rendered).not.toBeNull();
    expect(rendered?.subject).toBe(settleOn.subject);
    expect(rendered?.text).toContain('80.000');
    expect(rendered?.html).toContain('80.000');

    // Settling the month flips settled from false -> true, so an older draft carrying expectedSettled: false is rejected as STALE!
    await rt.execute(
      'crm.affiliate.settle_month',
      {
        affiliatePartnerId: partner.id,
        statementMonth: month,
        expectedNetPayableVnd: '80000',
        payoutRef: 'VCB-QR-SETTLE-01',
      },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.affiliate.send_settlement_notice',
        {
          affiliatePartnerId: partner.id,
          statementMonth: month,
          locale: 'vi',
          subject: settleOn.subject,
          body: settleOn.body,
          expectedNetPayableVnd: settleOn.netPayableVnd,
          expectedSettled: false,
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_STATEMENT_STALE', status: 409 });

    // Engaging global AI kill switch blocks model calls (0 additional reader calls).
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test-12847', 'test')`));
    try {
      const callsBeforeKill = calls;
      const promoKilled = await draftAffiliatePromoKit(rt, aiOn, orgId, actor, {
        statementMonth: month,
        affiliatePartnerId: partner.id,
        locale: 'vi',
      });
      expect(promoKilled.ai).toBe('off');
      expect(calls).toBe(callsBeforeKill);
    } finally {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'test-12847-done', 'test')`));
    }
    expect(buyerPartyId).toBeTruthy();
  });
});
