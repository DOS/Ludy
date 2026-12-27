// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Wave I4 Unified Multi-Channel Campaign Workspace (#12848):
//   - Campaign CRUD with Vietnamese occasion presets, canonical utm_campaign normalization,
//     duplicate active UTM refusal, date validation, archive/restore;
//   - Cross-channel asset linking & unlinking across Social posts, Email campaigns, Ads,
//     Landing Pages, Campaign QRs, and Promo codes;
//   - Deterministic pre-launch readiness checklist (unapproved social posts, missing landing page /
//     promo code, UTM mismatch, schedule outside campaign window);
//   - Combined currency-safe ROI board (strict per-currency grouping for VND & USD, confirmed order
//     deduplication across landing page + promo code + UTM, QR scans, email recipients/opens,
//     promo redemptions, and decimal.js ROAS).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  buildDeterministicCampaignKit,
  type CampaignQrSummary,
  type LandingPageDetail,
  type MarketingCampaignAssetOptionsOutput,
  type MarketingCampaignDetail,
  type MarketingCampaignSummary,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { socialCommands, socialQueries, type CampaignRoiBriefSourceOutput } from '@ludy/mod-social';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-for-campaigns-0123456789';
const JWT_ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

function vietnamTodayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const dt = new Date(`${isoDay}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

suite('unified multi-channel campaign workspace end-to-end (#12848)', () => {
  const dbName = `ludy_test_mkt_camp_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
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

    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    appPool = createPool({ connectionString: appUrl, max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...socialCommands, ...crmCommands, ...emailCommands, ...adsCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...socialQueries,
        ...crmQueries,
        ...emailQueries,
        ...adsQueries,
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('manages campaign lifecycle, readiness checklist warnings, and currency-safe combined ROI with deduplicated confirmed orders', async () => {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@camp-e2e.test`,
      name: 'Chủ Shop 10.10',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Shop Mỹ Phẩm Hoa Sen');
    const actor = asUser(owner);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const wonStage = stages.find((s) => s.kind === 'won')!;

    // 1. Create campaign with Vietnamese 10/10 preset and canonical UTM normalization
    const { item: campaign } = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.create',
      {
        name: 'Sale Ngày Đôi 10/10 2026',
        occasionPreset: 'sale_10_10',
        utmCampaign: 'sale_10_10_2026',
        startsAt: '2026-03-01T00:00:00+07:00',
        endsAt: '2026-03-15T23:59:59+07:00',
        goalSummary: 'Tăng đơn hàng trực tiếp dịp 10.10',
        budgetAmount: '5000000',
        currency: 'VND',
      },
      { actor, orgId },
    );
    expect(campaign.utmCampaign).toBe('sale_10_10_2026');
    expect(campaign.status).toBe('draft');

    // Duplicate active UTM is refused (409 CAMPAIGN_UTM_TAKEN)
    await expect(
      rt.execute(
        'social.campaign.create',
        { name: 'Trùng UTM', utmCampaign: 'SALE_10_10_2026' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_UTM_TAKEN', status: 409 });

    // Invalid dates refused (422 CAMPAIGN_DATES_INVALID)
    await expect(
      rt.execute(
        'social.campaign.create',
        {
          name: 'Ngày ngược',
          startsAt: '2026-03-20T00:00:00+07:00',
          endsAt: '2026-03-10T00:00:00+07:00',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_DATES_INVALID', status: 422 });

    // 2. Create multi-channel assets: Social channel + unapproved draft post, published Landing Page,
    //    Campaign QR (with mismatched UTM first), Email campaign, and Promo Code
    const channelId = randomUUID();
    const adAccountId = randomUUID();
    const partyId = randomUUID();
    const dealId = randomUUID();
    const promoId = randomUUID();
    const orderVndId = randomUUID();
    const orderUsdId = randomUUID();
    const emailTopicId = randomUUID();
    const emailAudienceId = randomUUID();
    const emailCampaignId = randomUUID();

    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      const legalEntityId = entityRes.rows[0]?.id;
      if (!legalEntityId) throw new Error('missing default legal entity');

      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'sandbox', 'sb-1', 'Fanpage Hoa Sen', 'active', $3)`,
        [orgId, channelId, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'person', 'Khách Hàng 10.10')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, stage_id, sort_key, title, currency, amount, closed_at, created_by)
         VALUES ($1, $2, $3, $4, 'a', 'Đơn combo 10.10', 'VND', '1200000', '2026-03-05T10:00:00+07:00', $5)`,
        [orgId, dealId, partyId, wonStage.id, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.promo_code (org_id, id, code, name, discount_kind, discount_value, currency, redemption_count, status, created_by, updated_by)
         VALUES ($1, $2, 'SALE1010', 'Ưu đãi 10.10', 'percent', '10', 'VND', 1, 'active', $3, $3)`,
        [orgId, promoId, owner],
      );
      await c.query(
        `INSERT INTO ludy_email.topic (org_id, id, name, preference_text, created_by)
         VALUES ($1, $2, 'Ưu đãi tháng', 'Nhận thông báo ưu đãi hằng tháng', $3)`,
        [orgId, emailTopicId, owner],
      );
      await c.query(
        `INSERT INTO ludy_email.audience (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Khách đăng ký nhận tin', 'list', $3)`,
        [orgId, emailAudienceId, owner],
      );
      await c.query(
        `INSERT INTO ludy_email.campaign (org_id, id, name, topic_id, audience_id, subject, preheader, blocks, content_hash, status, started_at, sent_at, utm_enabled, utm_campaign, total_recipients, queued_count, open_count, created_by)
         VALUES ($1, $2, 'Email mở bán 10.10', $3, $4, 'Ưu đãi 10.10', 'Giảm 10%', '[{"type":"text","text":"Xin chào"}]'::jsonb, $10, 'sent', '2026-03-05T08:30:00+07:00', '2026-03-05T09:00:00+07:00', true, 'sale_10_10_2026', 200, 200, 75, $5),
                ($1, $6, 'Email warm-up tạm dừng 10.10', $3, $4, 'Ưu đãi 10.10 đợt 2', 'Giảm 10%', '[{"type":"text","text":"Xin chào"}]'::jsonb, $11, 'paused', '2026-03-06T09:00:00+07:00', NULL, true, 'sale_10_10_2026', 500, 80, 20, $5),
                ($1, $7, 'Email tạm dừng chưa chạy 10.10', $3, $4, 'Chưa gửi', 'Giảm 10%', '[{"type":"text","text":"Xin chào"}]'::jsonb, $12, 'paused', NULL, NULL, true, 'sale_10_10_2026', 300, 0, 0, $5),
                ($1, $8, 'Email hủy giữa chừng 10.10', $3, $4, 'Ưu đãi đợt 3', 'Giảm 10%', '[{"type":"text","text":"Xin chào"}]'::jsonb, $13, 'cancelled', '2026-03-07T09:00:00+07:00', NULL, true, 'sale_10_10_2026', 150, 30, 10, $5),
                ($1, $9, 'Email hủy trước khi gửi 10.10', $3, $4, 'Chưa chạy', 'Giảm 10%', '[{"type":"text","text":"Xin chào"}]'::jsonb, $14, 'cancelled', NULL, NULL, true, 'sale_10_10_2026', 100, 0, 0, $5)`,
        [
          orgId,
          emailCampaignId,
          emailTopicId,
          emailAudienceId,
          owner,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          '1'.repeat(64),
          '2'.repeat(64),
          '3'.repeat(64),
          '4'.repeat(64),
          '5'.repeat(64),
        ],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, currency, backfill_from, created_by)
         VALUES ($1, $2, $3, $4, 'meta', 'act_1010', 'TK QC Hoa Sen', 'VND', '2026-02-01', $5)`,
        [orgId, adAccountId, legalEntityId, channelId, owner],
      );
      // Seed ad spend in VND and USD (two currencies to assert strict per-currency grouping)
      // plus prefix-collision and loose-word rows that MUST NOT be claimed by 'sale_10_10_2026'.
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks)
         VALUES ($1, $2, $3, 'campaign', 'camp_vnd_1', 'sale_10_10_2026', '2026-03-05', 'VND', '1000000', '5000', '120'),
                ($1, $2, $3, 'campaign', 'camp_usd_1', 'Meta [utm_campaign=sale_10_10_2026] USD', '2026-03-06', 'USD', '50.00', '1000', '30'),
                ($1, $2, $3, 'campaign', 'camp_prefix_collision', 'Meta utm_campaign=sale_10_10_2026_extended', '2026-03-06', 'VND', '9999999', '9000', '200'),
                ($1, $2, $3, 'campaign', 'camp_loose_word', 'Summer sale_10_10_2026 promo', '2026-03-06', 'VND', '8888888', '8000', '150')`,
        [orgId, adAccountId, legalEntityId],
      );
    });

    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `sale-10-10-${randomUUID().slice(0, 6)}`,
        title: 'Trang ưu đãi 10.10',
        headline: 'Sale ngày đôi 10.10',
        allowPromoCode: true,
        sourceTag: 'sale_10_10_2026',
        ctaLabel: 'Đặt ngay',
      },
      { actor, orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lp.id, publish: true }, { actor, orgId });

    const qr = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'QR Quầy 10.10',
        placement: 'counter_standee',
        targetKind: 'landing_page',
        targetSlug: lp.slug,
        utmCampaign: 'wrong_utm_tag',
      },
      { actor, orgId },
    );

    const post = await rt.execute<{ postId: string }>(
      'social.post.create',
      {
        title: 'Bài mở bán 10.10',
        body: 'Chương trình sale 10.10 chính thức khởi động!',
        channels: [{ connectionId: channelId }],
      },
      { actor, orgId },
    );

    // Seed QR scans, attribution touch, confirmed VND order (matched by BOTH landing_page AND promo_code to verify dedup!),
    // confirmed USD order, and promo redemption
    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      const issuerEntityId = entityRes.rows[0]?.id;
      if (!issuerEntityId) throw new Error('missing default legal entity');

      await c.query(
        `INSERT INTO ludy_social.campaign_qr_scan_daily (org_id, campaign_qr_id, scan_date, scan_count)
         VALUES ($1, $2, '2026-03-05', 33)`,
        [orgId, qr.item.id],
      );
      await c.query(
        `INSERT INTO ludy_crm.attribution_touch (org_id, id, party_id, touch_role, source_kind, utm_source, utm_medium, utm_campaign, touched_at)
         VALUES ($1, $2, $3, 'first', 'landing_page', 'qr', 'offline', 'sale_10_10_2026', '2026-03-05T08:00:00+07:00')`,
        [orgId, randomUUID(), partyId],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, number, party_id, issuer_entity_id, buyer_name, deal_id, landing_page_id, promo_code_id, promo_code, promo_discount_amount, status, currency, subtotal, vat_amount, total, order_date, created_by)
         VALUES ($1, $2, 'SO-1010-VND', $3, $4, 'Khách Hàng 10.10', $5, $6, $7, 'SALE1010', '400000', 'confirmed', 'VND', '4400000', '0', '4000000', '2026-03-06', $8),
                ($1, $9, 'SO-1010-USD', $3, $4, 'Khách Hàng 10.10', $5, $6, NULL, NULL, '0', 'confirmed', 'USD', '200.00', '0', '200.00', '2026-03-07', $8)`,
        [orgId, orderVndId, partyId, issuerEntityId, dealId, lp.id, promoId, owner, orderUsdId],
      );
      await c.query(
        `INSERT INTO ludy_crm.promo_redemption (org_id, id, promo_code_id, target_kind, sales_order_id, party_id, currency, order_subtotal, discount_amount, status, applied_by, applied_at)
         VALUES ($1, $2, $3, 'sales_order', $4, $5, 'VND', '4000000', '400000', 'applied', $6, '2026-03-06T12:00:00+07:00')`,
        [orgId, randomUUID(), promoId, orderVndId, partyId, owner],
      );
    });

    // Link all assets to the campaign
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaign.id, assetKind: 'social_post', assetId: post.postId },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaign.id, assetKind: 'landing_page', assetId: lp.id },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaign.id, assetKind: 'campaign_qr', assetId: qr.item.id },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaign.id, assetKind: 'email_campaign', assetId: emailCampaignId },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: campaign.id, assetKind: 'promo_code', assetId: promoId },
      { actor, orgId },
    );

    // Duplicate link refused (409 CAMPAIGN_ITEM_ALREADY_LINKED)
    await expect(
      rt.execute(
        'social.campaign.link_item',
        { campaignId: campaign.id, assetKind: 'promo_code', assetId: promoId },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_ITEM_ALREADY_LINKED', status: 409 });

    // Asset options picker returns all asset pools + channels + email topics/audiences
    const options = await rt.query<MarketingCampaignAssetOptionsOutput>(
      'social.campaign.asset_options',
      {},
      { actor, orgId },
    );
    expect(options.socialPosts.some((p) => p.assetId === post.postId)).toBe(true);
    expect(options.landingPages.some((p) => p.assetId === lp.id)).toBe(true);
    expect(options.campaignQrs.some((q) => q.assetId === qr.item.id)).toBe(true);
    expect(options.emailCampaigns.some((e) => e.assetId === emailCampaignId)).toBe(true);
    expect(options.promoCodes.some((p) => p.assetId === promoId)).toBe(true);
    expect(options.socialChannels.some((ch) => ch.id === channelId)).toBe(true);
    expect(options.emailTopics.some((tp) => tp.id === emailTopicId)).toBe(true);
    expect(options.emailAudiences.some((au) => au.id === emailAudienceId)).toBe(true);

    // 3. Inspect detail: readiness checklist catches unapproved social post + QR UTM mismatch,
    //    and combined ROI board reports strictly per-currency figures with zero double-counting!
    const { item: detail } = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: campaign.id },
      { actor, orgId },
    );
    expect(detail.assetCounts.total).toBe(5);
    expect(detail.unapprovedCount).toBeGreaterThanOrEqual(1);
    expect(detail.checklist.find((c) => c.key === 'unapproved_social_posts')?.severity).toBe('warning');
    expect(detail.checklist.find((c) => c.key === 'utm_mismatch')?.severity).toBe('warning');
    expect(detail.checklist.some((c) => c.key === 'missing_landing_page' || c.key === 'unpublished_landing_page')).toBe(false);
    expect(detail.checklist.some((c) => c.key === 'missing_promo_code' || c.key === 'inactive_promo_code')).toBe(false);

    // ROI numbers
    expect(detail.roi.qrScans).toBe(33);
    expect(detail.roi.leads).toBe(1);
    expect(detail.roi.confirmedOrders).toBe(2); // 1 VND + 1 USD (VND order NOT double-counted across landing_page + promo_code + deal!)
    expect(detail.roi.emailRecipients).toBe(310); // 200 sent + 80 paused mid-send + 30 cancelled mid-send (excludes unstarted)
    expect(detail.roi.emailOpens).toBe(105); // 75 sent + 20 paused mid-send + 10 cancelled mid-send
    expect(detail.roi.promoRedemptions).toBe(1);

    // Strictly grouped per currency (never summed across VND and USD!)
    const vndRev = detail.roi.revenueByCurrency.find((r) => r.currency === 'VND');
    const usdRev = detail.roi.revenueByCurrency.find((r) => r.currency === 'USD');
    expect(vndRev).toMatchObject({ currency: 'VND', amount: '4000000', count: 1 });
    expect(usdRev).toMatchObject({ currency: 'USD', amount: '200', count: 1 });

    // ROAS per currency via decimal.js: 4,000,000 / 1,000,000 = 4.00x (VND), 200 / 50 = 4.00x (USD)
    const vndRoas = detail.roi.roasByCurrency.find((r) => r.currency === 'VND');
    const usdRoas = detail.roi.roasByCurrency.find((r) => r.currency === 'USD');
    expect(vndRoas).toMatchObject({ currency: 'VND', spend: '1000000', revenue: '4000000', roas: '4.00' });
    expect(usdRoas).toMatchObject({ currency: 'USD', spend: '50', revenue: '200', roas: '4.00' });

    // Archive and restore flow
    await rt.execute('social.campaign.archive', { id: campaign.id, archived: true }, { actor, orgId });
    await expect(
      rt.execute('social.campaign.update', { id: campaign.id, name: 'Blocked' }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_ARCHIVED', status: 409 });

    const { item: restored } = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.archive',
      { id: campaign.id, archived: false },
      { actor, orgId },
    );
    expect(restored.status).toBe('draft');
  });

  it('clamps far-future ROI windows to today and uses a lookback when startsAt is null with endsAt before created_at', async () => {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-win-${randomUUID().slice(0, 8)}@camp-e2e.test`,
      name: 'Chủ Shop Cửa Sổ ROI',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Shop Cửa Sổ ROI');
    const actor = asUser(owner);
    const today = vietnamTodayIso();
    const twoDaysAgo = shiftIsoDay(today, -2);
    const twoYearsAhead = shiftIsoDay(today, 730);
    const fifteenDaysAgo = shiftIsoDay(today, -15);
    const twentyDaysAgo = shiftIsoDay(today, -20);
    const eighteenDaysAgo = shiftIsoDay(today, -18);

    // 1. Running campaign ending more than 1 year in the future: toDay clamps to today so today's metrics are counted.
    const { item: longRun } = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.create',
      {
        name: 'Chiến dịch dài hạn 2 năm',
        utmCampaign: 'evergreen_2y',
        startsAt: `${twoDaysAgo}T00:00:00+07:00`,
        endsAt: `${twoYearsAhead}T23:59:59+07:00`,
      },
      { actor, orgId },
    );

    const lpLong = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `evergreen-${randomUUID().slice(0, 6)}`,
        title: 'Trang ưu đãi dài hạn',
        headline: 'Ưu đãi cả năm',
        sourceTag: 'evergreen_2y',
        ctaLabel: 'Đặt ngay',
      },
      { actor, orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lpLong.id, publish: true }, { actor, orgId });
    const qrLong = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'QR Dài Hạn',
        placement: 'counter_standee',
        targetKind: 'landing_page',
        targetSlug: lpLong.slug,
        utmCampaign: 'evergreen_2y',
      },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: longRun.id, assetKind: 'landing_page', assetId: lpLong.id },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: longRun.id, assetKind: 'campaign_qr', assetId: qrLong.item.id },
      { actor, orgId },
    );

    // 2. Retroactive past campaign with startsAt = null and endsAt before created_at.
    const { item: retro } = await rt.execute<{ item: MarketingCampaignSummary }>(
      'social.campaign.create',
      {
        name: 'Chiến dịch quá khứ không có ngày bắt đầu',
        utmCampaign: 'retro_past_camp',
        endsAt: `${fifteenDaysAgo}T23:59:59+07:00`,
      },
      { actor, orgId },
    );
    const lpRetro = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: `retro-${randomUUID().slice(0, 6)}`,
        title: 'Trang ưu đãi quá khứ',
        headline: 'Tổng kết đợt cũ',
        sourceTag: 'retro_past_camp',
        ctaLabel: 'Xem lại',
      },
      { actor, orgId },
    );
    await rt.execute('social.landing_page.publish', { id: lpRetro.id, publish: true }, { actor, orgId });
    const qrRetro = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'QR Đợt Cũ',
        placement: 'counter_standee',
        targetKind: 'landing_page',
        targetSlug: lpRetro.slug,
        utmCampaign: 'retro_past_camp',
      },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: retro.id, assetKind: 'landing_page', assetId: lpRetro.id },
      { actor, orgId },
    );
    await rt.execute(
      'social.campaign.link_item',
      { campaignId: retro.id, assetKind: 'campaign_qr', assetId: qrRetro.item.id },
      { actor, orgId },
    );

    const partyId = randomUUID();
    const channelId = randomUUID();
    const adAccountId = randomUUID();
    await withAdmin(async (c) => {
      const entityRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      const legalEntityId = entityRes.rows[0]?.id;
      if (!legalEntityId) throw new Error('missing default legal entity');

      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'sandbox', 'sb-win', 'Fanpage ROI', 'active', $3)`,
        [orgId, channelId, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'person', 'Khách ROI')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, currency, backfill_from, created_by)
         VALUES ($1, $2, $3, $4, 'meta', 'act_win', 'TK QC ROI', 'VND', $5, $6)`,
        [orgId, adAccountId, legalEntityId, channelId, shiftIsoDay(today, -60), owner],
      );
      // Today's metrics for the 2-year running campaign
      await c.query(
        `INSERT INTO ludy_social.campaign_qr_scan_daily (org_id, campaign_qr_id, scan_date, scan_count)
         VALUES ($1, $2, $3, 19), ($1, $4, $5, 12)`,
        [orgId, qrLong.item.id, today, qrRetro.item.id, twentyDaysAgo],
      );
      await c.query(
        `INSERT INTO ludy_crm.attribution_touch (org_id, id, party_id, touch_role, source_kind, utm_source, utm_medium, utm_campaign, touched_at)
         VALUES ($1, $2, $3, 'first', 'landing_page', 'qr', 'offline', 'evergreen_2y', $4)`,
        [orgId, randomUUID(), partyId, `${today}T08:00:00+07:00`],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, number, party_id, issuer_entity_id, buyer_name, landing_page_id, status, currency, subtotal, vat_amount, total, order_date, created_by)
         VALUES ($1, $2, 'SO-LONG-1', $3, $4, 'Khách ROI', $5, 'confirmed', 'VND', '2500000', '0', '2500000', $6, $7),
                ($1, $8, 'SO-RETRO-1', $3, $4, 'Khách ROI', $9, 'confirmed', 'VND', '900000', '0', '900000', $10, $7)`,
        [orgId, randomUUID(), partyId, legalEntityId, lpLong.id, today, owner, randomUUID(), lpRetro.id, eighteenDaysAgo],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_spend_day (org_id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks)
         VALUES ($1, $2, $3, 'campaign', 'camp_win_1', 'Meta [utm_campaign=evergreen_2y]', $4, 'VND', '500000', '2000', '60')`,
        [orgId, adAccountId, legalEntityId, today],
      );
    });

    const { item: longDetail } = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: longRun.id },
      { actor, orgId },
    );
    expect(longDetail.roi.fromDay).toBe(twoDaysAgo);
    expect(longDetail.roi.toDay).toBe(today);
    expect(longDetail.roi.qrScans).toBe(19);
    expect(longDetail.roi.leads).toBe(1);
    expect(longDetail.roi.confirmedOrders).toBe(1);
    expect(longDetail.roi.revenueByCurrency).toEqual([{ currency: 'VND', amount: '2500000', count: 1 }]);
    expect(longDetail.roi.adSpendByCurrency).toEqual([{ currency: 'VND', amount: '500000', count: 1 }]);
    expect(longDetail.roi.roasByCurrency).toEqual([{ currency: 'VND', spend: '500000', revenue: '2500000', roas: '5.00' }]);

    const briefSource = await rt.query<CampaignRoiBriefSourceOutput>(
      'social.campaign.roi_brief_source',
      { campaignId: longRun.id, language: 'vi' },
      { actor, orgId },
    );
    expect(briefSource.roi.toDay).toBe(today);
    expect(briefSource.roi.qrScans).toBe(19);
    expect(briefSource.roi.confirmedOrders).toBe(1);

    const { item: retroDetail } = await rt.query<{ item: MarketingCampaignDetail }>(
      'social.campaign.get',
      { id: retro.id },
      { actor, orgId },
    );
    expect(retroDetail.roi.toDay).toBe(fifteenDaysAgo);
    expect(retroDetail.roi.fromDay).toBe(shiftIsoDay(fifteenDaysAgo, -29));
    expect(retroDetail.roi.qrScans).toBe(12);
    expect(retroDetail.roi.confirmedOrders).toBe(1);
    expect(retroDetail.roi.revenueByCurrency).toEqual([{ currency: 'VND', amount: '900000', count: 1 }]);
  });

  it('enforces server-derived AI origin, email CTA button, idempotent retry near capacity, over-capacity refusal, and member LP gate on saveKitDrafts RPC', async () => {
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const app = createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, appDb),
      pool: appPool,
      aiEnabled: false,
      channels: { broker: vault, sandbox: true, publicUrl: 'https://campaigns.ludy.test' },
    });

    interface Account {
      subject: string;
      email: string;
      session: string;
      userId: string;
    }
    const ownerAcct: Account = {
      subject: randomUUID(),
      email: `owner-kit-${randomUUID().slice(0, 8)}@camp-e2e.test`,
      session: randomUUID(),
      userId: '',
    };
    const memberAcct: Account = {
      subject: randomUUID(),
      email: `member-kit-${randomUUID().slice(0, 8)}@camp-e2e.test`,
      session: randomUUID(),
      userId: '',
    };

    async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
      const now = Math.floor(Date.now() / 1000);
      const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
      return new SignJWT({
        role: 'authenticated',
        email: who.email,
        session_id: who.session,
        aal: 'aal1',
        is_anonymous: false,
        ...mfa,
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(who.subject)
        .setIssuer(JWT_ISSUER)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(new TextEncoder().encode(JWT_SECRET));
    }

    let orgSlug = '';
    let orgId = '';
    async function rpc(path: string, token: string, input: unknown, slug: string | null = orgSlug) {
      const response = await app.request(`/api/rpc/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(slug ? { 'x-ludy-org': slug } : {}),
        },
        body: JSON.stringify(input === undefined ? {} : { json: input }),
      });
      const raw = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
      return { status: response.status, body: (raw && 'json' in raw ? raw.json : raw) as Record<string, any> };
    }

    const ownerToken = await tokenFor(ownerAcct);
    const memberToken = await tokenFor(memberAcct);
    for (const [acct, tok] of [
      [ownerAcct, ownerToken],
      [memberAcct, memberToken],
    ] as const) {
      const me = await rpc('me/get', tok, undefined, null);
      expect(me.status).toBe(200);
      acct.userId = String(me.body?.userId);
    }

    const orgRes = await rpc('org/create', ownerToken, { name: 'Shop Bộ Bản Nháp', idempotencyKey: randomUUID() }, null);
    expect(orgRes.status).toBe(200);
    orgSlug = String(orgRes.body?.slug);
    orgId = String(orgRes.body?.orgId);

    const invRes = await rpc('org/invite', await tokenFor(ownerAcct, { mfa: true }), {
      email: memberAcct.email,
      role: 'member',
    });
    expect(invRes.status).toBe(200);
    const accRes = await rpc(
      'invites/accept',
      memberToken,
      { token: String(invRes.body?.acceptPath).split('#')[1] },
      null,
    );
    expect(accRes.status).toBe(200);

    const channelId = randomUUID();
    const emailTopicId = randomUUID();
    const emailAudienceId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'sandbox', 'sb-kit', 'Fanpage Bộ Nháp', 'active', $3)`,
        [orgId, channelId, ownerAcct.userId],
      );
      await c.query(
        `INSERT INTO ludy_email.topic (org_id, id, name, preference_text, created_by)
         VALUES ($1, $2, 'Tin khuyến mãi', 'Nhận ưu đãi chiến dịch', $3)`,
        [orgId, emailTopicId, ownerAcct.userId],
      );
      await c.query(
        `INSERT INTO ludy_email.audience (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Khách hàng chiến dịch', 'list', $3)`,
        [orgId, emailAudienceId, ownerAcct.userId],
      );
    });

    // 1. Altered kit sent with originAi=false MUST still be marked AI on landing page, social posts, and email.
    const campAiRes = await rpc('social/campaigns/create', ownerToken, {
      name: 'Chiến dịch Kit AI',
      occasionPreset: 'sale_10_10',
      utmCampaign: 'kit_ai_check',
      goalSummary: 'Đẩy đơn hàng tháng 10',
    });
    expect(campAiRes.status).toBe(200);
    const campAi = campAiRes.body.item as MarketingCampaignSummary;
    const baseAiKit = buildDeterministicCampaignKit({
      campaignName: campAi.name,
      utmCampaign: campAi.utmCampaign,
      occasionPreset: campAi.occasionPreset,
      goalSummary: campAi.goalSummary,
      offerHint: 'Giảm 15%',
      language: 'vi',
    });
    const alteredKit = {
      ...baseAiKit,
      landingPage: { ...baseAiKit.landingPage, headline: 'Tiêu đề tự sửa khác mẫu hệ thống' },
    };
    const saveAlteredRes = await rpc('social/campaigns/saveKitDrafts', ownerToken, {
      campaignId: campAi.id,
      kit: alteredKit,
      offerHint: 'Giảm 15%',
      language: 'vi',
      originAi: false,
      requestId: 'req-altered-kit-1',
      createLandingPage: true,
      socialChannelIds: [channelId],
      emailTopicId,
      emailAudienceId,
    });
    expect(saveAlteredRes.status).toBe(200);
    expect(saveAlteredRes.body.createdLandingPageId).toBeTruthy();
    expect(saveAlteredRes.body.createdSocialPostIds).toHaveLength(3);
    expect(saveAlteredRes.body.createdEmailCampaignId).toBeTruthy();

    await withAdmin(async (c) => {
      const lpRow = await c.query<{ tainted: boolean; status: string }>(
        `SELECT tainted, status FROM ludy_social.landing_page WHERE org_id = $1 AND id = $2`,
        [orgId, saveAlteredRes.body.createdLandingPageId],
      );
      expect(lpRow.rows[0]).toEqual({ tainted: true, status: 'draft' });

      const postRows = await c.query<{ origin: string; status: string }>(
        `SELECT origin, status FROM ludy_social.post WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, saveAlteredRes.body.createdSocialPostIds],
      );
      expect(postRows.rows).toHaveLength(3);
      for (const r of postRows.rows) {
        expect(r).toEqual({ origin: 'ai', status: 'draft' });
      }

      const emailRow = await c.query<{ ai_drafted: boolean; status: string }>(
        `SELECT ai_drafted, status FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`,
        [orgId, saveAlteredRes.body.createdEmailCampaignId],
      );
      expect(emailRow.rows[0]).toEqual({ ai_drafted: true, status: 'draft' });
    });

    // 2. Exact deterministic kit with originAi=false is marked human AND attaches the CTA button pointing to /p/<slug>.
    const campHumanRes = await rpc('social/campaigns/create', ownerToken, {
      name: 'Chiến dịch Kit Mẫu',
      occasionPreset: 'tet',
      utmCampaign: 'kit_human_check',
      goalSummary: 'Tăng lịch hẹn dịp Tết',
    });
    expect(campHumanRes.status).toBe(200);
    const campHuman = campHumanRes.body.item as MarketingCampaignSummary;
    const exactKit = buildDeterministicCampaignKit({
      campaignName: campHuman.name,
      utmCampaign: campHuman.utmCampaign,
      occasionPreset: campHuman.occasionPreset,
      goalSummary: campHuman.goalSummary,
      offerHint: 'Tặng kèm quà Tết',
      language: 'vi',
    });
    const humanPayload = {
      campaignId: campHuman.id,
      kit: exactKit,
      offerHint: 'Tặng kèm quà Tết',
      language: 'vi' as const,
      originAi: false,
      requestId: 'req-human-kit-1',
      createLandingPage: true,
      socialChannelIds: [channelId],
      emailTopicId,
      emailAudienceId,
    };
    const saveHumanRes = await rpc('social/campaigns/saveKitDrafts', ownerToken, humanPayload);
    expect(saveHumanRes.status).toBe(200);
    expect(saveHumanRes.body.createdLandingPageId).toBeTruthy();
    expect(saveHumanRes.body.createdSocialPostIds).toHaveLength(3);
    expect(saveHumanRes.body.createdEmailCampaignId).toBeTruthy();

    await withAdmin(async (c) => {
      const lpRow = await c.query<{ slug: string; tainted: boolean; status: string }>(
        `SELECT slug, tainted, status FROM ludy_social.landing_page WHERE org_id = $1 AND id = $2`,
        [orgId, saveHumanRes.body.createdLandingPageId],
      );
      expect(lpRow.rows[0]?.tainted).toBe(false);
      expect(lpRow.rows[0]?.status).toBe('draft');
      const lpSlug = lpRow.rows[0]?.slug;
      expect(lpSlug).toBeTruthy();

      const postRows = await c.query<{ origin: string; status: string; link_url: string | null }>(
        `SELECT origin, status, link_url FROM ludy_social.post WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, saveHumanRes.body.createdSocialPostIds],
      );
      expect(postRows.rows).toHaveLength(3);
      for (const r of postRows.rows) {
        expect(r).toEqual({
          origin: 'human',
          status: 'draft',
          link_url: `https://campaigns.ludy.test/p/${lpSlug}?utm_campaign=${campHuman.utmCampaign}`,
        });
      }

      const emailRow = await c.query<{ ai_drafted: boolean; status: string; blocks: Array<Record<string, unknown>> }>(
        `SELECT ai_drafted, status, blocks FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`,
        [orgId, saveHumanRes.body.createdEmailCampaignId],
      );
      expect(emailRow.rows[0]?.ai_drafted).toBe(false);
      expect(emailRow.rows[0]?.status).toBe('draft');
      expect(emailRow.rows[0]?.blocks).toContainEqual({
        type: 'button',
        label: exactKit.email.ctaLabel,
        url: `https://campaigns.ludy.test/p/${lpSlug}`,
        promotional: true,
      });
    });

    // 3. Retry with the same requestId creates ZERO duplicates.
    const retryHumanRes = await rpc('social/campaigns/saveKitDrafts', ownerToken, humanPayload);
    expect(retryHumanRes.status).toBe(200);
    expect(retryHumanRes.body.createdLandingPageId).toBe(saveHumanRes.body.createdLandingPageId);
    expect(retryHumanRes.body.createdSocialPostIds).toEqual(saveHumanRes.body.createdSocialPostIds);
    expect(retryHumanRes.body.createdEmailCampaignId).toBe(saveHumanRes.body.createdEmailCampaignId);
    const humanDetail = await rpc('social/campaigns/get', ownerToken, { id: campHuman.id });
    expect(humanDetail.status).toBe(200);
    expect(humanDetail.body.item.assetCounts.total).toBe(5);

    // 4. Member cannot create the landing page (skipped cleanly while social posts + email are still drafted).
    const memberSaveRes = await rpc('social/campaigns/saveKitDrafts', memberToken, {
      ...humanPayload,
      requestId: 'req-member-kit-1',
    });
    expect(memberSaveRes.status).toBe(200);
    expect(memberSaveRes.body.createdLandingPageId).toBeNull();
    expect(memberSaveRes.body.createdSocialPostIds).toHaveLength(3);
    expect(memberSaveRes.body.createdEmailCampaignId).toBeTruthy();
    expect(
      (memberSaveRes.body.skippedReasons as string[]).some((reason) => reason.includes('Trang đích')),
    ).toBe(true);

    // 5. Over-capacity kit writes NOTHING (96 existing + 5 planned > 100 => 422 CAMPAIGN_ITEMS_LIMIT_REACHED).
    const campCapRes = await rpc('social/campaigns/create', ownerToken, {
      name: 'Chiến dịch Giới Hạn 100',
      utmCampaign: 'kit_cap_check',
    });
    expect(campCapRes.status).toBe(200);
    const campCap = campCapRes.body.item as MarketingCampaignSummary;
    const capKit = buildDeterministicCampaignKit({
      campaignName: campCap.name,
      utmCampaign: campCap.utmCampaign,
      occasionPreset: campCap.occasionPreset,
      goalSummary: campCap.goalSummary,
      offerHint: null,
      language: 'vi',
    });

    const dummyItemIds: string[] = [];
    await withAdmin(async (c) => {
      for (let i = 0; i < 96; i += 1) {
        const id = randomUUID();
        dummyItemIds.push(id);
        await c.query(
          `INSERT INTO ludy_social.marketing_campaign_item (org_id, id, campaign_id, asset_kind, asset_id, linked_by)
           VALUES ($1, $2, $3, 'promo_code', $4, $5)`,
          [orgId, id, campCap.id, randomUUID(), ownerAcct.userId],
        );
      }
    });

    const countOrgDrafts = () =>
      withAdmin(async (c) => {
        const lp = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_social.landing_page WHERE org_id = $1`, [orgId]);
        const post = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_social.post WHERE org_id = $1`, [orgId]);
        const email = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_email.campaign WHERE org_id = $1`, [orgId]);
        const items = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_social.marketing_campaign_item WHERE org_id = $1 AND campaign_id = $2`,
          [orgId, campCap.id],
        );
        return {
          lp: Number(lp.rows[0]?.n ?? 0),
          post: Number(post.rows[0]?.n ?? 0),
          email: Number(email.rows[0]?.n ?? 0),
          items: Number(items.rows[0]?.n ?? 0),
        };
      });

    const beforeOverCap = await countOrgDrafts();
    const overCapRes = await rpc('social/campaigns/saveKitDrafts', ownerToken, {
      campaignId: campCap.id,
      kit: capKit,
      language: 'vi',
      originAi: false,
      requestId: 'req-over-cap-1',
      createLandingPage: true,
      socialChannelIds: [channelId],
      emailTopicId,
      emailAudienceId,
    });
    expect(overCapRes.status).toBe(422);
    expect(overCapRes.body).toMatchObject({ code: 'CAMPAIGN_ITEMS_LIMIT_REACHED' });
    expect(await countOrgDrafts()).toEqual(beforeOverCap);

    // 6. Retry near the 100-item capacity limit with the same requestId succeeds (95 + 5 = 100, retry at 100 replays cleanly).
    await withAdmin(async (c) => {
      await c.query(
        `DELETE FROM ludy_social.marketing_campaign_item WHERE org_id = $1 AND id = $2`,
        [orgId, dummyItemIds[0]],
      );
    });
    const atCapPayload = {
      campaignId: campCap.id,
      kit: capKit,
      language: 'vi' as const,
      originAi: false,
      requestId: 'req-at-cap-1',
      createLandingPage: true,
      socialChannelIds: [channelId],
      emailTopicId,
      emailAudienceId,
    };
    const atCapFirst = await rpc('social/campaigns/saveKitDrafts', ownerToken, atCapPayload);
    expect(atCapFirst.status).toBe(200);
    expect(atCapFirst.body.createdLandingPageId).toBeTruthy();
    expect(atCapFirst.body.createdSocialPostIds).toHaveLength(3);
    expect(atCapFirst.body.createdEmailCampaignId).toBeTruthy();
    expect((await countOrgDrafts()).items).toBe(100);

    // Retrying the exact same requestId at 100 items MUST NOT fail with 100 + 5 > 100.
    const atCapRetry = await rpc('social/campaigns/saveKitDrafts', ownerToken, atCapPayload);
    expect(atCapRetry.status).toBe(200);
    expect(atCapRetry.body.createdLandingPageId).toBe(atCapFirst.body.createdLandingPageId);
    expect(atCapRetry.body.createdSocialPostIds).toEqual(atCapFirst.body.createdSocialPostIds);
    expect(atCapRetry.body.createdEmailCampaignId).toBe(atCapFirst.body.createdEmailCampaignId);
    expect((await countOrgDrafts()).items).toBe(100);
  });
});
