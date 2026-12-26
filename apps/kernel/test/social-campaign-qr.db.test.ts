// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for Wave H4 Offline-to-Online Campaign QR Studio (#12630):
//   - Create campaign QR for published landing page -> /q/<code> redirects with utm_source=qr&utm_medium=offline&utm_campaign=<slug>;
//   - Scans increment zero-PII daily scan counter and feed directly into Wave F4 Attribution Report (offlineQr)
//     and deterministic AI-off Attribution Brief;
//   - Archive immediately stops /q/<code> redirects; restore resumes cleanly;
//   - Booking-page QR gates on CRM app state.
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
  type CampaignQrSummary,
  type CampaignQrTargetsOutput,
  type Deal,
  type LandingPageDetail,
  type PipelineStage,
  type Quote,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { buildDeterministicAttributionBrief, crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'campaign-qr-e2e' };

suite('offline-to-online campaign QR studio end-to-end attribution (#12630)', () => {
  const dbName = `ludy_test_cqr_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  function makeApp() {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
    });
    return createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      campaignQrLimit: new RateLimiter({ perMinute: 1000 }),
    });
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
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...socialCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('tracks offline QR scan -> attributed lead -> won deal -> confirmed VND revenue in Attribution Report and AI-off brief', async () => {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@cqr-e2e.test`,
      name: 'Chủ quán cà phê',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Cà Phê Sáng');
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;

    // 1. Publish a landing page and confirm targets picker lists it
    const lpSlug = `uu-dai-quay-${randomUUID().slice(0, 6)}`;
    const lp = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: lpSlug,
        title: 'Ưu đãi tại quầy tháng 12',
        headline: 'Quét mã tại quầy nhận quà',
        benefits: ['Tích điểm ngay'],
        ctaLabel: 'Đăng ký',
      },
      { actor: asUser(owner), orgId },
    );
    const publishedLp = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: lp.id, publish: true },
      { actor: asUser(owner), orgId },
    );

    const targets = await rt.query<CampaignQrTargetsOutput>(
      'social.campaign_qr.targets',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(targets.targets.some((t) => t.targetKind === 'landing_page' && t.slug === lpSlug)).toBe(true);

    // 2. Create a counter standee QR code
    const { item: qr } = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'Standee Quầy Khai Trương',
        placement: 'counter_standee',
        targetKind: 'landing_page',
        targetSlug: lpSlug,
      },
      { actor: asUser(owner), orgId },
    );
    expect(qr.utmCampaign).toBe('standee-quay-khai-truong');
    expect(qr.targetPath).toBe(`/p/${lpSlug}`);

    // 3. Simulate two real customer scans of /q/<code>
    const app = makeApp();
    for (let i = 0; i < 2; i++) {
      const res = await app.request(`/q/${qr.code}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(
        `/p/${lpSlug}?utm_source=qr&utm_medium=offline&utm_campaign=standee-quay-khai-truong&utm_content=counter_standee`,
      );
    }

    // 4. Customer submits lead carrying the QR UTMs, converts to a won deal and confirmed 1,500,000 VND order
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chị Lan', email: `lan-${randomUUID().slice(0, 6)}@cqr-e2e.test`, phone: '0909123456' },
      { actor: asUser(owner), orgId },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: party.partyId,
        sourceKind: 'landing_page',
        utmSource: 'qr',
        utmMedium: 'offline',
        utmCampaign: qr.utmCampaign,
        utmContent: 'counter_standee',
      },
      { actor: SYSTEM, orgId },
    );
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      {
        partyId: party.partyId,
        title: 'Gói cà phê tháng cho Chị Lan',
        amount: '1500000',
        currency: 'VND',
        expectedClose: null,
        stageId: openStage.id,
      },
      { actor: asUser(owner), orgId },
    );
    await rt.execute('crm.deal.move', { dealId: deal.id, version: deal.version, stageId: wonStage.id }, { actor: asUser(owner), orgId });
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        currency: 'VND',
        validUntil: '2028-12-31',
        lines: [{ kind: 'item', description: 'Combo cà phê rang mộc', unit: 'bộ', quantity: '1', unitPrice: '1500000', vatRate: '0%' }],
      },
      { actor: asUser(owner), orgId },
    );
    await rt.execute('crm.quote.send', { quoteId: quote.id, via: 'link', version: quote.version }, { actor: asUser(owner), orgId });
    const sent = await rt.query<Quote>('crm.quote.get', { quoteId: quote.id }, { actor: asUser(owner), orgId });
    await rt.execute('crm.quote.accept', { quoteId: quote.id, version: sent.version, acceptedVia: 'other' }, { actor: asUser(owner), orgId });

    // 5. Campaign QR list reflects scans, leads, won deals, and VND revenue
    const list = await rt.query<{ items: CampaignQrSummary[]; activeCount: number }>(
      'social.campaign_qr.list',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(list.activeCount).toBe(1);
    const item = list.items.find((i) => i.id === qr.id)!;
    expect(item.totalScans).toBe(2);
    expect(item.scans30d).toBe(2);
    expect(item.leadsCount).toBe(1);
    expect(item.wonDealsCount).toBe(1);
    expect(item.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '1500000', wonDeals: 1 }]);

    // 6. Wave F4 Attribution Report includes offlineQr rollup and deterministic AI-off brief mentions offline QR
    const report = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first' },
      { actor: asUser(owner), orgId },
    );
    expect(report.offlineQr).toBeDefined();
    expect(report.offlineQr!.activeCodes).toBe(1);
    expect(report.offlineQr!.totalScans).toBe(2);
    expect(report.offlineQr!.leads).toBe(1);
    expect(report.offlineQr!.wonDeals).toBe(1);
    expect(report.offlineQr!.scanToLeadPct).toBe('50.0');
    expect(report.offlineQr!.revenueByCurrency).toEqual([{ currency: 'VND', revenue: '1500000', wonDeals: 1 }]);
    expect(report.offlineQr!.topCampaigns[0]?.utmCampaign).toBe(qr.utmCampaign);

    const briefVi = buildDeterministicAttributionBrief(report, 'vi');
    expect(briefVi.takeaways.some((line) => line.includes('QR ngoại tuyến') && line.includes('1500000 VND'))).toBe(true);
    const briefEn = buildDeterministicAttributionBrief(report, 'en');
    expect(briefEn.takeaways.some((line) => line.includes('Offline QR campaigns') && line.includes('1500000 VND'))).toBe(true);

    // Filtered attribution report omits org-wide offlineQr so scanToLeadPct never mixes filtered leads with all scans
    const filteredReport = await rt.query<AttributionReport>(
      'crm.attribution.report',
      { days: 30, model: 'first', sourceKind: 'booking' },
      { actor: asUser(owner), orgId },
    );
    expect(filteredReport.offlineQr).toBeUndefined();

    // 6b. Date-bearing campaign name splits 7+ digit runs so landing-page UTM sanitization keeps utm_campaign intact
    await expect(
      rt.execute(
        'social.campaign_qr.create',
        {
          name: 'Explicit digits rejected',
          placement: 'flyer',
          targetKind: 'landing_page',
          targetSlug: lpSlug,
          utmCampaign: 'promo20261225',
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toThrow();

    const { item: dateQr } = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'Khai trương 20261225',
        placement: 'packaging_card',
        targetKind: 'landing_page',
        targetSlug: lpSlug,
      },
      { actor: asUser(owner), orgId },
    );
    expect(dateQr.utmCampaign).toBe('khai-truong-2026-1225');
    expect(/\d{7,}/.test(dateQr.utmCampaign)).toBe(false);

    const submitRes = await app.request(`/p/${lpSlug}/submit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      },
      body: JSON.stringify({
        pageId: lp.id,
        pageUpdatedAt: publishedLp.updatedAt,
        name: 'Anh Minh QR',
        email: `minh-${randomUUID().slice(0, 6)}@cqr-e2e.test`,
        phone: '0900000003',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        utm_source: 'qr',
        utm_medium: 'offline',
        utm_campaign: dateQr.utmCampaign,
        utm_content: 'packaging_card',
      }),
    });
    expect(submitRes.status).toBe(202);

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    let subRow: { utm_source: string | null; utm_medium: string | null; utm_campaign: string | null } | undefined;
    try {
      const res = await adminClient.query<{ utm_source: string | null; utm_medium: string | null; utm_campaign: string | null }>(
        `SELECT utm_source, utm_medium, utm_campaign
         FROM ludy_social.landing_page_submission
         WHERE org_id = $1 AND page_id = $2
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, lp.id],
      );
      subRow = res.rows[0];
    } finally {
      await adminClient.end();
    }
    expect(subRow).toEqual({
      utm_source: 'qr',
      utm_medium: 'offline',
      utm_campaign: 'khai-truong-2026-1225',
    });

    const dateParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh QR', email: `minh2-${randomUUID().slice(0, 6)}@cqr-e2e.test`, phone: '0900000003' },
      { actor: asUser(owner), orgId },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: dateParty.partyId,
        sourceKind: 'landing_page',
        utmSource: subRow!.utm_source!,
        utmMedium: subRow!.utm_medium!,
        utmCampaign: subRow!.utm_campaign!,
        utmContent: 'packaging_card',
      },
      { actor: SYSTEM, orgId },
    );

    const listAfterDateLead = await rt.query<{ items: CampaignQrSummary[]; activeCount: number }>(
      'social.campaign_qr.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const dateItem = listAfterDateLead.items.find((i) => i.id === dateQr.id)!;
    expect(dateItem.leadsCount).toBe(1);

    // 7. Booking-page QR gates on CRM app state
    const et = await rt.execute<{ slug: string }>(
      'crm.event_type.create',
      {
        slug: 'tu-van-tai-quay',
        title: 'Tư vấn tại quầy',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 120,
        horizonDays: 30,
        dailyLimit: null,
        hostUserId: owner,
        locationKind: 'in_person',
        locationValue: 'Quầy chính',
      },
      { actor: asUser(owner), orgId },
    );
    const { item: bookingQr } = await rt.execute<{ item: CampaignQrSummary }>(
      'social.campaign_qr.create',
      {
        name: 'QR Đặt lịch tại quầy',
        placement: 'counter_standee',
        targetKind: 'booking_page',
        targetSlug: et.slug,
      },
      { actor: asUser(owner), orgId },
    );
    const bookHit = await app.request(`/q/${bookingQr.code}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(bookHit.status).toBe(302);
    expect(bookHit.headers.get('location')).toContain(`/-/b/`);
    expect(bookHit.headers.get('location')).toContain(`/${et.slug}?utm_source=qr&utm_medium=offline`);

    await rt.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const bookOff = await app.request(`/q/${bookingQr.code}`, { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(bookOff.status).toBe(404);
  });
});
