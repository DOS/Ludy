// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave G3 #12507 (`feat(crm,marketing): Customer Referral Codes, Shareable Links, and Automated Reward Vouchers`):
// - Zero-setup VN (VND) & Global (USD) defaults and one-toggle program activation.
// - Deterministic referral code ensure & shareable link resolution (`/p/<slug>?ref=<code>` and `/b/<slug>?ref=<code>`).
// - End-to-end referral flow: landing page `?ref=` attribution -> `'referral'` attribution_touch -> referee welcome
//   discount preview & order application -> qualifying paid sales order automatically issues single-use `RW-` voucher
//   -> advocate redeems personal voucher on next order -> Referral ROI appears in `crm.referral.roi_summary` and `crm.attribution.report`.
// - Won Deal (without sales order) auto-reward path.
// - Dy & Uy deterministic AI-off message and campaign drafts.
// Security, tenancy, RBAC, anti-fraud, MCP, AI kill-switch, PDPL, and `org_purge` invariants stay in `test/invariant/crm-referral-rewards.db.test.ts`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  type AttributionReport,
  type Deal,
  type LandingPageDetail,
  type PipelineStage,
  type PromoCodePreviewResult,
  type ReferralPartySummary,
  type ReferralProgramView,
  type ReferralRoiSummary,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  landingPageCheckout,
  landingPageView,
  normalizeLandingCatalogPayload,
  renderLandingPage,
} from '../src/landing-page-http.ts';
import { referralAi, suggestReferralCampaignForOrg, suggestReferralMessageForParty } from '../src/referral-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Customer Referral Codes & Automated Reward Vouchers Product Flows (#12507)', () => {
  const dbName = `ludy_test_crm_referrals_flows_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(label: string, opts: { currency?: 'VND' | 'USD'; pack?: 'vn' | 'global' } = {}) {
    const owner = await upsertIdentity(db, {
      issuer: 'crm-referrals-flows-12507',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@referrals-flows.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'crm-referrals-flows-12507',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@referrals-flows.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')",
        [orgId, member],
      );
      if (opts.currency || opts.pack) {
        await c.query(
          'UPDATE ludy_kernel.tenant SET base_currency = COALESCE($2, base_currency), localization_pack = COALESCE($3, localization_pack) WHERE org_id = $1',
          [orgId, opts.currency ?? null, opts.pack ?? null],
        );
      }
    });
    return { orgId, owner, member };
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
      commands: [...kernelCommands, ...crmCommands, ...emailCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries, ...socialQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('delivers VN & Global defaults, ?ref= attribution, auto-reward vouchers, voucher redemption, ROI attribution, and AI-off drafts', async () => {
    const orgVn = await setupOrg('VN', { currency: 'VND', pack: 'vn' });
    const orgGlobal = await setupOrg('Global', { currency: 'USD', pack: 'global' });

    // 1. Zero-setup defaults (VN VND vs Global USD).
    const vnDef = await rt.query<ReferralProgramView>(
      'crm.referral.program_get',
      {},
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    expect(vnDef.isDefault).toBe(true);
    expect(vnDef.enabled).toBe(false);
    expect(vnDef.currency).toBe('VND');
    expect(vnDef.refereeDiscountKind).toBe('percent');
    expect(vnDef.refereeDiscountValue).toBe('10');
    expect(vnDef.referrerRewardKind).toBe('fixed');
    expect(vnDef.referrerRewardValue).toBe('50000');
    expect(vnDef.minOrderAmount).toBe('200000');

    const glDef = await rt.query<ReferralProgramView>(
      'crm.referral.program_get',
      {},
      { actor: asUser(orgGlobal.owner), orgId: orgGlobal.orgId },
    );
    expect(glDef.isDefault).toBe(true);
    expect(glDef.currency).toBe('USD');
    expect(glDef.referrerRewardValue).toBe('10');
    expect(glDef.minOrderAmount).toBe('50');

    // 2. Publish a landing page so shareable link auto-resolves to `/p/<slug>?ref=<code>`.
    const lpId = randomUUID();
    const lpSlug = `offer-vn-${randomUUID().slice(0, 8)}`;
    const lpUpdatedAt = await admin(async (c) => {
      const { rows } = await c.query<{ updated_at: string }>(
        `INSERT INTO ludy_social.landing_page (org_id, id, slug, title, headline, status, created_by)
         VALUES ($1, $2, $3, 'Trang ưu đãi VN', 'Ưu đãi khách hàng mới', 'published', $4)
         RETURNING pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at`,
        [orgVn.orgId, lpId, lpSlug, orgVn.owner],
      );
      return rows[0]!.updated_at;
    });

    const enabledProg = await rt.execute<ReferralProgramView>(
      'crm.referral.program_save',
      { enabled: true },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    expect(enabledProg.enabled).toBe(true);
    expect(enabledProg.resolvedShareBasePath).toBe(`/p/${lpSlug}`);

    // 3. Ensure deterministic code for advocate & verify share path.
    const { partyId: advocate } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Van Advocate', email: 'advocate-flow@referrals-flows.test' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    const ensured = await rt.execute<ReferralPartySummary>(
      'crm.referral.code_ensure',
      { partyId: advocate },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    expect(ensured.code).toMatch(/^REF-/);
    expect(ensured.sharePath).toBe(`/p/${lpSlug}?ref=${ensured.code}`);

    // 4. Friend submits landing page with `?ref=<code>` and verifies referralCode is queued cleanly in inbound payload,
    //    then attributes friend via crm.referral.attribute_party (which writes pending conversion & 'referral' attribution_touch).
    const queuedSubId = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `SELECT ludy_social.landing_page_submit($1, $2::jsonb) AS id`,
        [
          lpSlug,
          JSON.stringify({
            pageId: lpId,
            pageUpdatedAt: lpUpdatedAt,
            name: 'Le Thi Friend',
            email: 'friend-flow@referrals-flows.test',
            phone: '0912345678',
            consentVersion: 'lp-v1',
            utmSource: 'zalo',
            referralCode: ensured.code,
          }),
        ],
      );
      return res.rows[0]!.id;
    });
    expect(queuedSubId).toBeTruthy();
    const queuedBody = await admin((c) =>
      c
        .query<{ body: Buffer }>(
          `SELECT body FROM ludy_kernel.conversation_inbound_pending WHERE provider = 'landing_page' ORDER BY seq DESC LIMIT 1`,
        )
        .then((r) => JSON.parse(r.rows[0]!.body.toString('utf8')) as { referralCode?: string; submissionId?: string }),
    );
    expect(queuedBody.submissionId).toBe(queuedSubId);
    expect(queuedBody.referralCode).toBe(ensured.code);

    const { partyId: friendId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Le Thi Friend', email: 'friend-flow@referrals-flows.test', phone: '0912345678' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.attribute_party',
      { refereePartyId: friendId, referralCode: ensured.code!, sourceKind: 'landing_page', sourceRefId: lpSlug },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );

    // 5. Friend previews & applies advocate's referral code as 10% welcome discount on a 500,000 VND order.
    const preview = await rt.query<PromoCodePreviewResult>(
      'crm.promo_code.preview',
      { code: ensured.code!, currency: 'VND', subtotal: '500000', partyId: friendId },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId },
    );
    expect(preview.valid).toBe(true);
    expect(preview.discountAmount).toBe('50000');
    expect(preview.netSubtotal).toBe('450000');

    const friendOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: friendId,
        currency: 'VND',
        promoCode: ensured.code!,
        lines: [{ kind: 'item', description: 'Gói khởi động', unit: 'gói', quantity: '1', unitPrice: '500000', vatRate: '0%' }],
      },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    expect(friendOrder.total).toBe('450000');

    // Confirming payment issues a single-use RW- reward voucher (50,000 VND) restricted to advocate.
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: friendOrder.id, version: friendOrder.version, mode: 'manual' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );

    const advAfterReward = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: advocate },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId },
    );
    expect(advAfterReward.totalSuccessfulReferrals).toBe(1);
    expect(advAfterReward.isAdvocate).toBe(true);
    expect(advAfterReward.earnedVouchers).toHaveLength(1);
    const rewardVoucher = advAfterReward.earnedVouchers[0]!;
    expect(rewardVoucher.code).toMatch(/^RW-/);
    expect(rewardVoucher.status).toBe('available');
    expect(rewardVoucher.discountValue).toBe('50000');

    // 6. Advocate redeems their personal single-use reward voucher on their own next order.
    const advOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: advocate,
        currency: 'VND',
        promoCode: rewardVoucher.code,
        lines: [{ kind: 'item', description: 'Đơn mua lại của người giới thiệu', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: '0%' }],
      },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    expect(advOrder.total).toBe('250000');

    const advAfterRedeem = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: advocate },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId },
    );
    expect(advAfterRedeem.earnedVouchers[0]?.status).toBe('redeemed');

    // 7. Won Deal (without sales order) auto-reward path for a second friend.
    const { partyId: friend2 } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pham Minh DealFriend', email: 'friend2-deal@referrals-flows.test' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    const stages = await rt.execute<PipelineStage[]>(
      'crm.pipeline.setup',
      {},
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: friend2, title: 'Gói tư vấn giới thiệu', amount: '1000000', currency: 'VND', expectedClose: null, stageId: openStage.id },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.referral.attribute_party',
      { refereePartyId: friend2, referralCode: ensured.code!, sourceKind: 'deal', dealId: deal.id },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: deal.id, stageId: wonStage.id, version: deal.version },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );

    const roi = await rt.query<ReferralRoiSummary>(
      'crm.referral.roi_summary',
      { days: 90 },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    expect(roi.rewardedConversions).toBe(2);
    expect(roi.vouchersIssued).toBe(2);
    expect(roi.vouchersRedeemed).toBe(1);
    const vndRoi = roi.byCurrency.find((r) => r.currency === 'VND');
    expect(vndRoi?.referredRevenue).toBe('1500000');
    expect(vndRoi?.rewardCost).toBe('100000');

    // 7b. Exact min_order_amount boundary: a 200,000 VND order with 10% referee discount (net 180,000 VND)
    //     still qualifies on pre-discount subtotal (200,000 VND >= 200,000 VND) and issues a reward voucher.
    const { partyId: friendBoundary } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Hoang Boundary Friend', email: 'friend-boundary@referrals-flows.test' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    const boundaryOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: friendBoundary,
        currency: 'VND',
        promoCode: ensured.code!,
        lines: [{ kind: 'item', description: 'Gói cơ bản', unit: 'gói', quantity: '1', unitPrice: '200000', vatRate: '0%' }],
      },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    expect(boundaryOrder.total).toBe('180000');
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: boundaryOrder.id, version: boundaryOrder.version, mode: 'manual' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId, idempotencyKey: randomUUID() },
    );
    const advAfterBoundary = await rt.query<ReferralPartySummary>(
      'crm.referral.party_summary',
      { partyId: advocate },
      { actor: asUser(orgVn.member), orgId: orgVn.orgId },
    );
    expect(advAfterBoundary.totalSuccessfulReferrals).toBe(3);

    // 8. Wave F4 Attribution report includes Referral ROI summary and `'referral'` source rows.
    const attrReport = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 90, model: 'first' },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    expect(attrReport.referralRoi?.rewardedConversions).toBe(3);
    expect(attrReport.rows.some((r) => r.sourceKind === 'referral')).toBe(true);

    // 9. Dy & Uy work 100% deterministically with AI off (null reader).
    const aiOff = referralAi(null, new DraftBudget({ perUserPerMinute: 5 }));
    const dyDraft = await suggestReferralMessageForParty(rt, aiOff, orgVn.orgId, asUser(orgVn.owner), {
      partyId: advocate,
      locale: 'vi',
    });
    expect(dyDraft.ai).toBe('off');
    expect(dyDraft.tainted).toBe(false);
    expect(dyDraft.referralCode).toBe(ensured.code);
    expect(dyDraft.message).toContain(ensured.code!);

    const uyDraft = await suggestReferralCampaignForOrg(rt, aiOff, orgVn.orgId, asUser(orgVn.owner), {
      locale: 'vi',
    });
    expect(uyDraft.ai).toBe('off');
    expect(uyDraft.tainted).toBe(false);
    expect(uyDraft.subject.length).toBeGreaterThan(0);
    expect(uyDraft.bodyText).toContain('10%');

    // 10. Mini-Catalog checkout opened via ?ref=<code> link accepts hidden referralCode and JSON ref without HTTP 422.
    const catSlug = `cat-ref-${randomUUID().slice(0, 8)}`;
    const catPage = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: catSlug,
        title: 'Mini-Catalog Referral Flow',
        headline: 'Đặt hàng nhanh qua liên kết giới thiệu',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt hàng ngay',
        allowPromoCode: true,
      },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    const catSaved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: catPage.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Gói Trà Ô Long',
            description: 'Hộp 250g',
            unit: 'hộp',
            unitPrice: '250000',
            currency: 'VND',
            vatRate: '0%',
            maxQty: 5,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    const catPub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: catPage.id, publish: true },
      { actor: asUser(orgVn.owner), orgId: orgVn.orgId },
    );
    const catItem = catSaved.catalogItems[0]!;
    const catPublicView = await landingPageView(rt, catSlug);
    expect(catPublicView).toBeTruthy();
    const catHtml = renderLandingPage(catSlug, catPublicView!, 'Ludy', { referralCode: ensured.code! });
    expect(catHtml).toContain(`<input type="hidden" name="referralCode" value="${ensured.code!}">`);

    const { payload: formCheckoutPayload } = normalizeLandingCatalogPayload({
      pageId: catPub.id,
      pageUpdatedAt: catPub.updatedAt,
      [`qty_${catItem.id}`]: '1',
      buyerName: 'Nguyen Van MiniCatalog',
      phone: '0900000001',
      consent: 'on',
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
      referralCode: ensured.code!,
    });
    const formCheckoutResult = await landingPageCheckout(rt, catSlug, formCheckoutPayload);
    expect(formCheckoutResult?.accepted).toBe(true);
    expect(formCheckoutResult?.status).toBe('pending_confirmation');
    expect(formCheckoutResult?.orderNumber).toMatch(/^DH-/);

    const jsonRefCheckoutResult = await landingPageCheckout(rt, catSlug, {
      pageId: catPub.id,
      pageUpdatedAt: catPub.updatedAt,
      items: [{ itemId: catItem.id, quantity: 1 }],
      buyerName: 'Tran Thi JsonRef',
      phone: '0900000003',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
      ref: ensured.code!,
    });
    expect(jsonRefCheckoutResult?.accepted).toBe(true);
    expect(jsonRefCheckoutResult?.status).toBe('pending_confirmation');
  });
});
