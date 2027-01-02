// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for Cross-Channel Attribution and UTM-to-Revenue Funnel Report (#12390, Wave F4):
// - First-touch immutability vs last-touch updates prior to deal creation.
// - Deal creation snapshot preserves both first-touch and last-touch attribution; subsequent contact touches never mutate deal snapshots.
// - Confirmed sales order revenue rollup keeps distinct currencies separate (VND + USD never mixed) and excludes cancelled/draft orders.
// - Zero-spend and zero-conversion safety (0.0% conversion, null ROAS, zero NaN/Infinity).
// - First-touch vs last-touch model toggle, source-kind filtering, bounded date ranges (30/90/365d), and optional connected ads spend/ROAS via ctx.query.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type AttributionReport,
  type Deal,
  type PipelineStage,
  type Quote,
} from '@ludy/kernel-contract';
import { Runtime, defineQuery, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type AttributionBriefSourceOutput } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM cross-channel attribution & UTM-to-revenue funnel on PostgreSQL (#12390)', () => {
  const dbName = `ludy_test_crm_attr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  let stubbedAdsSpend: {
    hasConnectedAds: boolean;
    accountSpend: Array<{ provider: string; currency: string; spend: string }>;
    campaignSpend: Array<{
      provider: string;
      externalObjectId: string;
      objectName: string;
      currency: string;
      spend: string;
    }>;
    adToCampaign?: Array<{ provider?: string; externalAdId: string; campaignExternalId: string; campaignName: string }>;
  } = { hasConnectedAds: false, accountSpend: [], campaignSpend: [], adToCampaign: [] };

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const SYSTEM: Actor = { type: 'system', component: 'crm.attribution.test' };

  const identity = (prefix: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@crm-attr.example`,
      name: `User ${prefix}`,
    });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const stubAdsSpendQuery = defineQuery({
      name: 'ads.attribution.spend',
      input: z.strictObject({ fromDay: z.string(), toDay: z.string() }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async () => stubbedAdsSpend,
    });

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, stubAdsSpendQuery];
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands,
      queries,
    });
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands,
      queries,
    });
  }, 60_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = createPool({ connectionString: ADMIN, max: 1 });
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  async function seedOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Attr Org ${randomUUID().slice(0, 6)}`);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const entity = (
      await adminPool.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1`, [orgId])
    ).rows[0]!;
    return { orgId, owner, openStage, wonStage, entityId: entity.id };
  }

  async function createConfirmedOrder(opts: {
    orgId: string;
    owner: string;
    dealId: string;
    currency: 'VND' | 'USD';
    unitPrice: string;
  }) {
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: opts.dealId,
        currency: opts.currency,
        validUntil: '2028-12-31',
        lines: [{ kind: 'item', description: 'Gói dịch vụ', unit: 'gói', quantity: '1', unitPrice: opts.unitPrice, vatRate: '0%' }],
      },
      { actor: asUser(opts.owner), orgId: opts.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.quote.send',
      { quoteId: quote.id, via: 'link', version: quote.version },
      { actor: asUser(opts.owner), orgId: opts.orgId, idempotencyKey: randomUUID() },
    );
    const sent = await rt.query<Quote>('crm.quote.get', { quoteId: quote.id }, { actor: asUser(opts.owner), orgId: opts.orgId });
    await rt.execute(
      'crm.quote.accept',
      { quoteId: quote.id, version: sent.version, acceptedVia: 'other' },
      { actor: asUser(opts.owner), orgId: opts.orgId, idempotencyKey: randomUUID() },
    );
  }

  it('keeps first-touch immutable, updates last-touch, snapshots deals at creation, and separates multi-currency confirmed revenue', async () => {
    stubbedAdsSpend = { hasConnectedAds: false, accountSpend: [], campaignSpend: [] };
    const { orgId, owner, openStage, wonStage } = await seedOrg();

    // Contact 1: first-touch landing_page (facebook / tet_2027), then last-touch booking (google / retarget)
    const p1 = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh', email: 'minh@attr.test', phone: '0281112223' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: p1.partyId,
        sourceKind: 'landing_page',
        utm_source: 'facebook',
        utm_medium: 'cpc',
        utm_campaign: 'tet_2027',
        referrer_host: 'l.facebook.com',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: p1.partyId,
        sourceKind: 'booking',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'retarget',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    // Create Deal 1 (VND confirmed order = 20,000,000) and win it.
    const d1 = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: p1.partyId, title: 'Gói VND', amount: '20000000', currency: 'VND', expectedClose: null, stageId: openStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: d1.id, version: d1.version, stageId: wonStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await createConfirmedOrder({ orgId, owner, dealId: d1.id, currency: 'VND', unitPrice: '20000000' });

    // Record a LATER touch on Contact 1 AFTER Deal 1 was created: Deal 1's snapshot must remain unchanged!
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: p1.partyId,
        sourceKind: 'web_chat',
        utm_source: 'zalo',
        utm_medium: 'oa',
        utm_campaign: 'post_sale',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    // Contact 2: same first-touch channel (landing_page / facebook / tet_2027), USD confirmed order = 1,500
    const p2 = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chị Lan', email: 'lan@attr.test', phone: '0284445556' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: p2.partyId,
        sourceKind: 'landing_page',
        utm_source: 'facebook',
        utm_medium: 'cpc',
        utm_campaign: 'tet_2027',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    const d2 = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: p2.partyId, title: 'USD Contract', amount: '1500', currency: 'USD', expectedClose: null, stageId: openStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: d2.id, version: d2.version, stageId: wonStage.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await createConfirmedOrder({ orgId, owner, dealId: d2.id, currency: 'USD', unitPrice: '1500' });

    // Contact 3: bio_page touch with zero deals & zero conversions (safety check: 0.0%, no NaN/Infinity)
    const p3 = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Tú', email: 'tu@attr.test' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: p3.partyId,
        sourceKind: 'bio_page',
        utm_source: 'tiktok',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    // 1. First-touch report: both p1 & p2 (and their VND + USD deals) roll up under landing_page / facebook / tet_2027, currencies separate!
    const firstReport = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );
    expect(firstReport.hasConnectedAds).toBe(false);
    expect(firstReport.totals.leads).toBe(3);
    expect(firstReport.totals.deals).toBe(2);
    expect(firstReport.totals.wonDeals).toBe(2);
    expect(firstReport.totals.revenueByCurrency).toEqual([
      { currency: 'USD', revenue: '1500', wonDeals: 1 },
      { currency: 'VND', revenue: '20000000', wonDeals: 1 },
    ]);

    const lpRow = firstReport.rows.find((r) => r.sourceKind === 'landing_page' && r.utmCampaign === 'tet_2027')!;
    expect(lpRow).toBeDefined();
    expect(lpRow.leads).toBe(2);
    expect(lpRow.deals).toBe(2);
    expect(lpRow.wonDeals).toBe(2);
    expect(lpRow.conversionPct).toBe('100.0');
    expect(lpRow.revenueByCurrency).toEqual([
      { currency: 'USD', revenue: '1500', wonDeals: 1 },
      { currency: 'VND', revenue: '20000000', wonDeals: 1 },
    ]);

    const bioRow = firstReport.rows.find((r) => r.sourceKind === 'bio_page')!;
    expect(bioRow.leads).toBe(1);
    expect(bioRow.deals).toBe(0);
    expect(bioRow.wonDeals).toBe(0);
    expect(bioRow.conversionPct).toBe('0.0');
    expect(bioRow.revenueByCurrency).toEqual([]);

    // 2. Last-touch report: Deal 1's snapshot stayed on booking / google / retarget (NOT mutated to web_chat / zalo)!
    const lastReport = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'last' },
      { actor: asUser(owner), orgId },
    );
    const bookingDealRow = lastReport.rows.find((r) => r.sourceKind === 'booking' && r.utmCampaign === 'retarget')!;
    expect(bookingDealRow).toBeDefined();
    expect(bookingDealRow.deals).toBe(1);
    expect(bookingDealRow.wonDeals).toBe(1);
    expect(bookingDealRow.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '20000000', wonDeals: 1 }]);
    const postSaleRow = lastReport.rows.find((r) => r.sourceKind === 'web_chat' && r.utmCampaign === 'post_sale')!;
    expect(postSaleRow.leads).toBe(1);
    expect(postSaleRow.deals).toBe(0);

    // 3. Source-kind filter scopes rows cleanly
    const filtered = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first', sourceKind: 'bio_page' },
      { actor: asUser(owner), orgId },
    );
    expect(filtered.rows.map((r) => r.sourceKind)).toEqual(['bio_page']);

    // 4. Optional connected ads spend & ROAS (matched by campaign name, safe decimal math, zero-spend yields null ROAS)
    stubbedAdsSpend = {
      hasConnectedAds: true,
      accountSpend: [{ provider: 'meta_ads', currency: 'VND', spend: '5000000' }],
      campaignSpend: [
        { provider: 'meta_ads', externalObjectId: 'camp-1', objectName: 'tet_2027', currency: 'VND', spend: '5000000' },
        { provider: 'tiktok_ads', externalObjectId: 'camp-zero', objectName: 'tiktok_zero', currency: 'VND', spend: '0' },
      ],
    };
    const withAds = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );
    expect(withAds.hasConnectedAds).toBe(true);
    expect(withAds.totals.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    const lpWithAds = withAds.rows.find((r) => r.sourceKind === 'landing_page' && r.utmCampaign === 'tet_2027')!;
    expect(lpWithAds.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    expect(lpWithAds.roasByCurrency).toEqual([{ currency: 'VND', roas: '4.00' }]);

    // 5. Deterministic brief source produces clean VI & EN summaries with zero PII
    const briefSourceVi = await rt.query<AttributionBriefSourceOutput>(
      'crm.attribution.brief_source',
      { days: 30, model: 'first', language: 'vi' },
      { actor: asUser(owner), orgId },
    );
    expect(briefSourceVi.deterministicSummary).toContain('3');
    expect(briefSourceVi.deterministicSummary).not.toContain('minh@attr.test');
    expect(briefSourceVi.allowedFigures).toContain('4');
  });

  it('computes exact per-campaign Meta Ads ROAS across two campaigns and leaves unmapped lead forms without spend/ROAS', async () => {
    const { orgId, owner, openStage, wonStage } = await seedOrg();

    const makeMetaWonDeal = async (label: string, sourceRefId: string, amount: string) => {
      const party = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: `Meta ${label}`, email: `meta-${label.toLowerCase()}@attr.test` },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await workerRt.execute(
        'crm.attribution.record',
        {
          partyId: party.partyId,
          sourceKind: 'meta_ads',
          sourceRefId,
        },
        { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
      );
      const deal = await rt.execute<Deal>(
        'crm.deal.create',
        { partyId: party.partyId, title: `Meta Deal ${label}`, amount, currency: 'VND', expectedClose: null, stageId: openStage.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.deal.move',
        { dealId: deal.id, version: deal.version, stageId: wonStage.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await createConfirmedOrder({ orgId, owner, dealId: deal.id, currency: 'VND', unitPrice: amount });
    };

    await makeMetaWonDeal('A', 'meta-ad-a', '20000000');
    await makeMetaWonDeal('B', 'meta-ad-b', '10000000');
    await makeMetaWonDeal('Unmapped', 'lead-form-999', '5000000');

    stubbedAdsSpend = {
      hasConnectedAds: true,
      accountSpend: [{ provider: 'meta_ads', currency: 'VND', spend: '20000000' }],
      campaignSpend: [
        { provider: 'meta_ads', externalObjectId: 'camp-a', objectName: 'Meta Campaign A', currency: 'VND', spend: '10000000' },
        { provider: 'meta_ads', externalObjectId: 'camp-b', objectName: 'Meta Campaign B', currency: 'VND', spend: '10000000' },
      ],
      adToCampaign: [
        { provider: 'meta_ads', externalAdId: 'meta-ad-a', campaignExternalId: 'camp-a', campaignName: 'Meta Campaign A' },
        { provider: 'meta_ads', externalAdId: 'meta-ad-b', campaignExternalId: 'camp-b', campaignName: 'Meta Campaign B' },
      ],
    };

    const report = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );

    const rowA = report.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === 'Meta Campaign A')!;
    const rowB = report.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === 'Meta Campaign B')!;
    const rowUnmapped = report.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === null)!;

    expect(rowA).toBeDefined();
    expect(rowA.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '20000000', wonDeals: 1 }]);
    expect(rowA.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '10000000' }]);
    expect(rowA.roasByCurrency).toEqual([{ currency: 'VND', roas: '2.00' }]);

    expect(rowB).toBeDefined();
    expect(rowB.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '10000000', wonDeals: 1 }]);
    expect(rowB.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '10000000' }]);
    expect(rowB.roasByCurrency).toEqual([{ currency: 'VND', roas: '1.00' }]);

    expect(rowUnmapped).toBeDefined();
    expect(rowUnmapped.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '5000000', wonDeals: 1 }]);
    expect(rowUnmapped.adSpendByCurrency).toEqual([]);
    expect(rowUnmapped.roasByCurrency).toEqual([]);
  });

  it('preserves web chat UTMs across referrer-only follow-up messages and upgrades referrer-only conversations when explicit UTMs arrive', async () => {
    const { orgId, owner } = await seedOrg();
    const widgetId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.web_chat_widget (org_id, widget_key, enabled, created_by, updated_by)
         VALUES ($1, $2, true, $3, $3) RETURNING id`,
        [orgId, `wc_${randomUUID().replace(/-/g, '')}`, owner],
      )
    ).rows[0]!.id;

    // 1. First message with explicit UTMs -> link contact -> record_from_conversation
    const sessionA = randomUUID();
    const firstMsg = await workerRt.execute<{ stored: number; conversationId: string | null; partyId: string | null; createdConversation: boolean }>(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId: sessionA,
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Xin chào từ chiến dịch Tết',
        sentAt: new Date().toISOString(),
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet_webchat',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(firstMsg.createdConversation).toBe(true);
    expect(firstMsg.conversationId).toBeTruthy();

    const contact = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Hùng', email: 'hung@attr.test' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.conversation.link_contact',
      { conversationId: firstMsg.conversationId!, partyId: contact.partyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.attribution.record_from_conversation',
      { conversationId: firstMsg.conversationId!, partyId: contact.partyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // 2. Follow-up message on another page with ONLY referrerHost (no explicit UTM tags):
    //    createdConversation is false, conversation.attribution keeps tet_webchat, and last-touch stays intact.
    const followUp = await workerRt.execute<{ stored: number; conversationId: string | null; partyId: string | null; createdConversation: boolean }>(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId: sessionA,
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Cho mình hỏi thêm bảng giá',
        sentAt: new Date(Date.now() + 1000).toISOString(),
        referrerHost: 'shop.example.vn',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(followUp.createdConversation).toBe(false);
    expect(followUp.partyId).toBe(contact.partyId);

    const lastTouch = (
      await adminPool.query<{ utm_campaign: string | null; utm_source: string | null }>(
        `SELECT utm_campaign, utm_source FROM ludy_crm.attribution_touch
         WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL AND touch_role = 'last'`,
        [orgId, contact.partyId],
      )
    ).rows[0]!;
    expect(lastTouch.utm_campaign).toBe('tet_webchat');
    expect(lastTouch.utm_source).toBe('facebook');

    // 3. Referrer-only first message is upgraded when a subsequent message carries explicit UTMs.
    const sessionB = randomUUID();
    const refFirst = await workerRt.execute<{ conversationId: string | null }>(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId: sessionB,
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Mình tìm thấy qua Google',
        sentAt: new Date().toISOString(),
        referrerHost: 'google.com',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId: sessionB,
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Quay lại từ link khuyến mãi',
        sentAt: new Date(Date.now() + 1000).toISOString(),
        utmSource: 'zalo',
        utmCampaign: 'flash_sale',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    const convB = (
      await adminPool.query<{ attribution: { utmSource?: string; utmCampaign?: string } | null }>(
        `SELECT attribution FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
        [orgId, refFirst.conversationId],
      )
    ).rows[0]!;
    expect(convB.attribution?.utmSource).toBe('zalo');
    expect(convB.attribution?.utmCampaign).toBe('flash_sale');
  });

  it('allocates campaign spend across paid source kinds filter-invariantly, excludes organic email reuse, and returns null ROAS on cross-currency mismatch', async () => {
    const { orgId, owner, openStage, wonStage } = await seedOrg();

    const makeWonDeal = async (opts: {
      label: string;
      sourceKind: 'landing_page' | 'meta_ads' | 'email_campaign';
      utmSource?: string;
      utmMedium?: string;
      utmCampaign?: string;
      sourceRefId?: string;
      currency: 'VND' | 'USD';
      amount: string;
    }) => {
      const party = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: `Multi ${opts.label}`, email: `multi-${opts.label.toLowerCase()}@attr.test` },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await workerRt.execute(
        'crm.attribution.record',
        {
          partyId: party.partyId,
          sourceKind: opts.sourceKind,
          ...(opts.sourceRefId ? { sourceRefId: opts.sourceRefId } : {}),
          ...(opts.utmSource ? { utmSource: opts.utmSource } : {}),
          ...(opts.utmMedium ? { utmMedium: opts.utmMedium } : {}),
          ...(opts.utmCampaign ? { utmCampaign: opts.utmCampaign } : {}),
        },
        { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
      );
      const deal = await rt.execute<Deal>(
        'crm.deal.create',
        { partyId: party.partyId, title: `Multi Deal ${opts.label}`, amount: opts.amount, currency: opts.currency, expectedClose: null, stageId: openStage.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.deal.move',
        { dealId: deal.id, version: deal.version, stageId: wonStage.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await createConfirmedOrder({ orgId, owner, dealId: deal.id, currency: opts.currency, unitPrice: opts.amount });
    };

    // Campaign `shared_tet` (10M VND spend) drives 20M VND via paid landing_page and 20M VND via meta_ads (total 40M -> 4.00x ROAS, 5M spend each).
    await makeWonDeal({
      label: 'PaidLP',
      sourceKind: 'landing_page',
      utmSource: 'facebook',
      utmMedium: 'cpc',
      utmCampaign: 'shared_tet',
      currency: 'VND',
      amount: '20000000',
    });
    await makeWonDeal({
      label: 'MetaDirect',
      sourceKind: 'meta_ads',
      sourceRefId: 'ad-shared-1',
      currency: 'VND',
      amount: '20000000',
    });
    // Organic email campaign reusing `shared_tet` must NEVER receive Meta ad spend.
    await makeWonDeal({
      label: 'OrganicEmail',
      sourceKind: 'email_campaign',
      utmSource: 'newsletter',
      utmMedium: 'email',
      utmCampaign: 'shared_tet',
      currency: 'VND',
      amount: '50000000',
    });
    // Cross-currency campaign: USD ad spend driving VND revenue must yield null ROAS (not 0.00x).
    await makeWonDeal({
      label: 'CrossCurr',
      sourceKind: 'meta_ads',
      sourceRefId: 'ad-usd-1',
      currency: 'VND',
      amount: '15000000',
    });

    stubbedAdsSpend = {
      hasConnectedAds: true,
      accountSpend: [
        { provider: 'meta_ads', currency: 'USD', spend: '100' },
        { provider: 'meta_ads', currency: 'VND', spend: '10000000' },
        { provider: 'google_ads', currency: 'VND', spend: '20000000' },
      ],
      campaignSpend: [
        { provider: 'meta_ads', externalObjectId: 'camp-shared', objectName: 'shared_tet', currency: 'VND', spend: '10000000' },
        { provider: 'meta_ads', externalObjectId: 'camp-usd', objectName: 'usd_camp', currency: 'USD', spend: '100' },
      ],
      adToCampaign: [
        { provider: 'meta_ads', externalAdId: 'ad-shared-1', campaignExternalId: 'camp-shared', campaignName: 'shared_tet' },
        { provider: 'meta_ads', externalAdId: 'ad-usd-1', campaignExternalId: 'camp-usd', campaignName: 'usd_camp' },
      ],
    };

    const full = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );
    const lpRow = full.rows.find((r) => r.sourceKind === 'landing_page' && r.utmCampaign === 'shared_tet')!;
    const metaRow = full.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === 'shared_tet')!;
    const emailRow = full.rows.find((r) => r.sourceKind === 'email_campaign' && r.utmCampaign === 'shared_tet')!;
    const crossRow = full.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === 'usd_camp')!;

    // Unfiltered total retains all connected ad providers (10M Meta + 20M Google = 30M VND, plus 100 USD).
    expect(full.totals.adSpendByCurrency).toEqual([
      { currency: 'USD', spend: '100' },
      { currency: 'VND', spend: '30000000' },
    ]);
    expect(lpRow.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    expect(lpRow.roasByCurrency).toEqual([{ currency: 'VND', roas: '4.00' }]);
    expect(metaRow.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    expect(metaRow.roasByCurrency).toEqual([{ currency: 'VND', roas: '4.00' }]);
    expect(emailRow.adSpendByCurrency).toEqual([]);
    expect(emailRow.roasByCurrency).toEqual([]);
    expect(crossRow.adSpendByCurrency).toEqual([{ currency: 'USD', spend: '100' }]);
    expect(crossRow.roasByCurrency).toEqual([{ currency: 'USD', roas: null }]);

    // Filter-invariance: filtering by landing_page still allocates only 5M (not full 10M) and keeps 4.00x ROAS.
    const lpOnly = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first', sourceKind: 'landing_page' },
      { actor: asUser(owner), orgId },
    );
    expect(lpOnly.totals.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    expect(lpOnly.rows[0]?.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '5000000' }]);
    expect(lpOnly.rows[0]?.roasByCurrency).toEqual([{ currency: 'VND', roas: '4.00' }]);

    // Meta Ads filter excludes unmatched Google Ads spend (20M) and deducts only Meta spend allocated to landing_page (5M).
    const metaOnly = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first', sourceKind: 'meta_ads' },
      { actor: asUser(owner), orgId },
    );
    expect(metaOnly.totals.adSpendByCurrency).toEqual([
      { currency: 'USD', spend: '100' },
      { currency: 'VND', spend: '5000000' },
    ]);
  });

  it('preserves landing page slug and submission timestamp when crm.deal.create_from_lead runs after worker touch recording', async () => {
    stubbedAdsSpend = { hasConnectedAds: false, accountSpend: [], campaignSpend: [] };
    const { orgId } = await seedOrg();

    const submittedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const ingested = await workerRt.execute<{ conversationId: string | null; partyId: string | null }>(
      'kernel.conversation.landing_page_lead_ingest',
      {
        submissionId: randomUUID(),
        pageId: randomUUID(),
        slug: 'promo-spring-slug',
        pageTitle: 'Trang khuyến mãi mùa xuân',
        name: 'Chị Hương',
        phone: '0283334445',
        email: 'huong-lp@attr.test',
        consentVersion: 'v1',
        consentedAt: submittedAt.toISOString(),
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'spring_lp',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(ingested.conversationId).toBeTruthy();
    expect(ingested.partyId).toBeTruthy();

    // Worker records landing_page touch with slug + consentedAt first, then opens the deal from the lead.
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: ingested.partyId!,
        sourceKind: 'landing_page',
        sourceRefId: 'promo-spring-slug',
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'spring_lp',
        touchedAt: submittedAt.toISOString(),
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    const dealRes = await workerRt.execute<{ dealId: string; created: boolean }>(
      'crm.deal.create_from_lead',
      {
        conversationId: ingested.conversationId!,
        partyId: ingested.partyId!,
        formName: 'Trang khuyến mãi mùa xuân',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(dealRes.created).toBe(true);

    // Both the contact's last touch and the deal's immutable last-touch snapshot keep slug and submission timestamp.
    const rows = (
      await adminPool.query<{ deal_id: string | null; touch_role: string; source_kind: string; source_ref_id: string | null; touched_at: Date }>(
        `SELECT deal_id, touch_role, source_kind, source_ref_id, touched_at
         FROM ludy_crm.attribution_touch
         WHERE org_id = $1 AND party_id = $2
         ORDER BY deal_id NULLS FIRST, touch_role`,
        [orgId, ingested.partyId!],
      )
    ).rows;

    const contactLast = rows.find((r) => r.deal_id === null && r.touch_role === 'last');
    const dealLast = rows.find((r) => r.deal_id === dealRes.dealId && r.touch_role === 'last');
    expect(contactLast?.source_kind).toBe('landing_page');
    expect(contactLast?.source_ref_id).toBe('promo-spring-slug');
    expect(Math.abs(contactLast!.touched_at.getTime() - submittedAt.getTime())).toBeLessThan(1000);
    expect(dealLast?.source_kind).toBe('landing_page');
    expect(dealLast?.source_ref_id).toBe('promo-spring-slug');
    expect(Math.abs(dealLast!.touched_at.getTime() - submittedAt.getTime())).toBeLessThan(1000);
  });

  it('keeps distinct Meta campaign IDs separate during spend allocation when two campaigns share a display name', async () => {
    const { orgId, owner, openStage, wonStage } = await seedOrg();
    stubbedAdsSpend = {
      hasConnectedAds: true,
      accountSpend: [{ provider: 'meta_ads', currency: 'VND', spend: '10000000' }],
      campaignSpend: [
        { provider: 'meta_ads', externalObjectId: 'camp_same_1', objectName: 'Summer Sale', currency: 'VND', spend: '5000000' },
        { provider: 'meta_ads', externalObjectId: 'camp_same_2', objectName: 'Summer Sale', currency: 'VND', spend: '5000000' },
      ],
      adToCampaign: [
        { provider: 'meta_ads', externalAdId: 'ad_same_1', campaignExternalId: 'camp_same_1', campaignName: 'Summer Sale' },
        { provider: 'meta_ads', externalAdId: 'ad_same_2', campaignExternalId: 'camp_same_2', campaignName: 'Summer Sale' },
      ],
    };

    for (const [idx, adId] of ['ad_same_1', 'ad_same_2'].entries()) {
      const p = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: `Khach Meta ${idx + 1}`, email: `same-name-${idx + 1}@attr.test` },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await workerRt.execute(
        'crm.attribution.record',
        { partyId: p.partyId, sourceKind: 'meta_ads', sourceRefId: adId },
        { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
      );
      const d = await rt.execute<Deal>(
        'crm.deal.create',
        { partyId: p.partyId, title: `Deal Same Name ${idx + 1}`, amount: '15000000', currency: 'VND', expectedClose: null, stageId: openStage.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute('crm.deal.move', { dealId: d.id, version: d.version, stageId: wonStage.id }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
      await createConfirmedOrder({ orgId, owner, dealId: d.id, currency: 'VND', unitPrice: '15000000' });
    }

    const report = await rt.query<AttributionReport>('crm.attribution.report', { days: 30, model: 'first' }, { actor: asUser(owner), orgId });
    const row = report.rows.find((r) => r.sourceKind === 'meta_ads' && r.utmCampaign === 'Summer Sale');
    expect(row).toBeDefined();
    expect(row!.leads).toBe(2);
    expect(row!.wonDeals).toBe(2);
    expect(row!.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '30000000', wonDeals: 2 }]);
    expect(row!.adSpendByCurrency).toEqual([{ currency: 'VND', spend: '10000000' }]);
    expect(row!.roasByCurrency).toEqual([{ currency: 'VND', roas: '3.00' }]);
  });

  it('preserves both first-touch and returning last-touch UTMs when an unlinked web chat visitor returns from a second campaign', async () => {
    stubbedAdsSpend = { hasConnectedAds: false, accountSpend: [], campaignSpend: [] };
    const { orgId, owner } = await seedOrg();

    const widgetId = randomUUID();
    const sessionId = randomUUID();
    const widgetKey = `wc_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `INSERT INTO ludy_kernel.web_chat_widget (org_id, id, widget_key, enabled, title, allowed_origins, created_by, updated_by)
       VALUES ($1, $2, $3, true, 'Widget Attr', ARRAY['https://example.test'], $4, $4)`,
      [orgId, widgetId, widgetKey, owner],
    );

    const firstSent = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const secondSent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const firstMsg = await workerRt.execute<{ conversationId: string | null }>(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId,
        visitorName: 'Visitor A',
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Chao shop, minh hoi goi A',
        sentAt: firstSent,
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'camp_a',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(firstMsg.conversationId).toBeTruthy();

    await workerRt.execute(
      'kernel.conversation.web_chat_ingest',
      {
        widgetId,
        sessionId,
        visitorName: 'Visitor A',
        clientMessageId: randomUUID(),
        sourceKind: 'external',
        message: 'Minh quay lai tu chien dich B',
        sentAt: secondSent,
        utmSource: 'google',
        utmMedium: 'cpc',
        utmCampaign: 'camp_b',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khach Web Chat', email: 'webchat-returning@attr.test' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.conversation.link_contact',
      { conversationId: firstMsg.conversationId!, partyId: party.partyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.attribution.record_from_conversation',
      { conversationId: firstMsg.conversationId!, partyId: party.partyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const touches = (
      await adminPool.query<{ touch_role: string; utm_source: string | null; utm_campaign: string | null }>(
        `SELECT touch_role, utm_source, utm_campaign
         FROM ludy_crm.attribution_touch
         WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL
         ORDER BY touch_role`,
        [orgId, party.partyId],
      )
    ).rows;

    expect(touches).toEqual([
      { touch_role: 'first', utm_source: 'facebook', utm_campaign: 'camp_a' },
      { touch_role: 'last', utm_source: 'google', utm_campaign: 'camp_b' },
    ]);
  });

  it('holds click IDs out of canonical attribution on self-service checkout matches to existing contacts (#13167)', async () => {
    const { orgId, owner } = await seedOrg();
    const existingParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Existing Buyer', email: 'existing-checkout-13167@attr.test' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const pageId = randomUUID();
    const existingOrderId = randomUUID();
    const freshOrderId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_crm.sales_order (org_id, id, party_id, issuer_entity_id, number, order_date, status, currency, buyer_name, subtotal, vat_amount, total, source_channel, landing_page_id, created_by)
       VALUES ($1, $2, $3, $4, 'DH-2027-9101', CURRENT_DATE, 'pending_confirmation', 'VND', 'Existing Buyer', 100000, 0, 100000, 'landing_page', $5, $6)`,
      [orgId, existingOrderId, existingParty.partyId, entityId, pageId, owner],
    );

    await workerRt.execute(
      'crm.sales_order.finalize_self_service',
      {
        orderId: existingOrderId,
        pageId,
        pageSlug: 'shop-13167',
        utmSource: 'facebook',
        clickId: 'SPOOFED_CHECKOUT_FBCLID',
        clickIdKind: 'fbclid',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    const existingTouch = (
      await adminPool.query<{ click_id: string | null; click_id_kind: string | null }>(
        `SELECT click_id, click_id_kind FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL ORDER BY touch_role DESC LIMIT 1`,
        [orgId, existingParty.partyId],
      )
    ).rows[0];
    expect(existingTouch?.click_id ?? null).toBeNull();
    expect(existingTouch?.click_id_kind ?? null).toBeNull();

    // Fresh external untrusted party created in the exact same transaction as the order retains clickId.
    const txClient = await adminPool.connect();
    let freshPartyId = '';
    try {
      await txClient.query('BEGIN');
      freshPartyId = (
        await txClient.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, source_trust, actor_origin, tainted)
           VALUES ($1, 'person', 'Fresh Checkout Buyer', 'fresh-checkout-13167@attr.test', 'external', 'ui', true)
           RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      await txClient.query(
        `INSERT INTO ludy_crm.sales_order (org_id, id, party_id, issuer_entity_id, number, order_date, status, currency, buyer_name, subtotal, vat_amount, total, source_channel, landing_page_id, created_by)
         VALUES ($1, $2, $3, $4, 'DH-2027-9102', CURRENT_DATE, 'pending_confirmation', 'VND', 'Fresh Checkout Buyer', 100000, 0, 100000, 'landing_page', $5, $6)`,
        [orgId, freshOrderId, freshPartyId, entityId, pageId, owner],
      );
      await txClient.query('COMMIT');
    } catch (err) {
      await txClient.query('ROLLBACK');
      throw err;
    } finally {
      txClient.release();
    }

    await workerRt.execute(
      'crm.sales_order.finalize_self_service',
      {
        orderId: freshOrderId,
        pageId,
        pageSlug: 'shop-13167',
        utmSource: 'facebook',
        clickId: 'FRESH_CHECKOUT_FBCLID',
        clickIdKind: 'fbclid',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );

    const freshTouch = (
      await adminPool.query<{ click_id: string | null; click_id_kind: string | null }>(
        `SELECT click_id, click_id_kind FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL ORDER BY touch_role DESC LIMIT 1`,
        [orgId, freshPartyId],
      )
    ).rows[0];
    expect(freshTouch).toEqual({ click_id: 'FRESH_CHECKOUT_FBCLID', click_id_kind: 'fbclid' });
  });
});
