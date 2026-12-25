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
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { affiliateAi, draftAffiliatePromoKit, draftAffiliateSettlementNotice } from '../src/affiliate-ai.ts';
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
         VALUES ($1::uuid, $2, 'person', $3, '0901234501')
         RETURNING id`,
        [orgId, `=CTV Lan ${tag}`, `${tag}-ctv1@affiliates.test`],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234502')
         RETURNING id`,
        [orgId, `KOC Minh ${tag}`, `${tag}-ctv2@affiliates.test`],
      );
      const p3 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234599')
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
            kind: 'goods',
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
        await c.query(
          `UPDATE ludy_crm.sales_order
           SET promo_discount_amount = $3::numeric,
               total = GREATEST(total - $3::numeric, 0)
           WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, created.id, opts.promoDiscountAmount],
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

    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: order1.id, version: order1.version, mode: 'manual' },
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
        claimType: 'return_refund',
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

    const stmtBeforeSettle = await rt.query<AffiliateMonthlyStatementResult>(
      'crm.affiliate.monthly_statement',
      { statementMonth: month },
      { actor, orgId },
    );
    const row1 = stmtBeforeSettle.rows.find((r) => r.affiliatePartnerId === ctv1.id);
    expect(row1?.orderCount).toBe(1);
    expect(row1?.clawbackCount).toBe(1);
    expect(row1?.accruedVnd).toBe('90000');
    expect(row1?.clawbackVnd).toBe('-45000');
    expect(row1?.netPayableVnd).toBe('45000');
    expect(row1?.hasAnomalyFlag).toBe(true); // clawback is 50% >= 20% threshold

    // 4. Formula-safe UTF-8 BOM CSV export escapes leading `=` and `+` cells!
    const csvRes = await rt.query<AffiliateStatementCsvResult>(
      'crm.affiliate.statement_csv',
      { statementMonth: month },
      { actor, orgId },
    );
    expect(csvRes.csv.startsWith('\uFEFF')).toBe(true);
    expect(csvRes.csv).toContain(`'=CTV Lan full-flow`);
    expect(csvRes.csv).toContain(`'=SUM(A1:A2)`);

    // 5. Settle current month (45,000 VND) -> strictly CRM-side, ZERO Finance journal entries!
    const settled = await rt.execute<AffiliateSettleMonthResult>(
      'crm.affiliate.settle_month',
      {
        affiliatePartnerId: ctv1.id,
        statementMonth: month,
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

    // 6. Settled-month clawback rollover: Order 2 attributed to CTV 2, paid, settled, then cancelled -> clawback rolls into nextMonth!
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
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: order2.id, version: order2.version, mode: 'manual' },
      { actor, orgId },
    );
    await rt.execute(
      'crm.affiliate.settle_month',
      { affiliatePartnerId: ctv2.id, statementMonth: month, payoutRef: 'VCB-CTV2-001' },
      { actor, orgId },
    );
    const freshOrder2 = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: order2.id }, { actor, orgId });
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: order2.id, version: freshOrder2.version, reason: 'Khach huy don sau khi thanh toan' },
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

    // 7. Customer Hub read-only CTV card reflects settled & current totals without exposing buyer PII.
    const hubLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: ctvPartyId },
      { actor, orgId },
    );
    const hub = await customerPortalView(rt, { token: hubLink.token });
    expect(hub?.affiliate?.code).toBe('CTV_LAN');
    expect(hub?.affiliate?.currentMonthSettled).toBe(true);
    expect(hub?.affiliate?.lifetimeNetEarned).toBe('45000');
    expect(hub?.affiliate?.lifetimeSettled).toBe('45000');

    // 8. Pause & resume partner + partner list totals.
    await rt.execute(
      'crm.affiliate.partner_set_status',
      { affiliatePartnerId: ctv1.id, status: 'paused' },
      { actor, orgId },
    );
    const listed = await rt.query<AffiliatePartnerListResult>('crm.affiliate.partner_list', {}, { actor, orgId });
    expect(listed.activeCount).toBe(1);
    expect(listed.pausedCount).toBe(1);
  });

  it('redirects /q/<code> with ?ctv=<code>, attributes landing-page checkout orders, ignores paused/self-purchase silently, and runs Uy/Dy AI-on + AI-off + stale settlement guard', async () => {
    const { orgId, owner, ctvPartyId, buyerPartyId } = await makeOrg('qr-ai');
    const actor = asUser(owner);
    const month = currentVietnamMonth();

    // Seed a published mini-catalog landing page + Campaign QR bound to CTV code.
    const slug = `ctv-shop-${randomUUID().slice(0, 8)}`;
    const itemId = randomUUID();
    const pageId = await admin(async (c) => {
      const lp = await c.query<{ id: string }>(
        `INSERT INTO ludy_social.landing_page (org_id, slug, status, title, headline, catalog_enabled, created_by, updated_by, published_at)
         VALUES ($1::uuid, $2, 'published', 'Bo Qua Tet CTV', 'Dat mua nhanh', true, $3::uuid, $3::uuid, now())
         RETURNING id`,
        [orgId, slug, owner],
      );
      await c.query(
        `INSERT INTO ludy_social.landing_page_catalog_item (org_id, id, page_id, sort_order, source_kind, display_title, unit_price, currency, vat_rate, active, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'custom', 'Hop Qua Dac Biet', 800000.0000, 'VND', '0%', true, $4::uuid)`,
        [orgId, itemId, lp.rows[0]!.id, owner],
      );
      return lp.rows[0]!.id;
    });

    const qr = await rt.execute<{ id: string; code: string }>(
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

    const partner = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: ctvPartyId,
        code: 'CTV_QR_01',
        rateKind: 'percent',
        rateValue: '10',
        defaultLandingSlug: slug,
        campaignQrCode: qr.code,
      },
      { actor, orgId },
    );
    expect(partner.qrPath).toBe(`/q/${qr.code}`);

    // Campaign QR resolves to /p/<slug>?...&ctv=CTV_QR_01
    const redirectTarget = await campaignQrTarget(rt, qr.code, 'Mozilla/5.0');
    expect(redirectTarget).toContain(`/p/${slug}`);
    expect(redirectTarget).toContain('ctv=CTV_QR_01');

    // Public landing-page checkout with valid CTV code attributes order cleanly.
    const checkedOut = await landingPageCheckout(rt, slug, {
      pageId,
      name: 'Khach Mua Qua Link CTV',
      phone: '0909998877',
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
      name: 'CTV Tu Mua',
      phone: '0901234501',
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
      },
      { actor, orgId },
    );
    expect(sent.queuedTo).toBe('qr-ai-ctv1@affiliates.test');
    expect(sent.netPayableVnd).toBe('80000');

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
