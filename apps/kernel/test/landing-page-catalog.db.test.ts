// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end product-flow DB tests for Wave G1 Self-Service Mini-Catalog and Direct VietQR Order Checkout (#12504):
//   - Attach quote_preset + custom catalog items -> publish landing page -> AI-off parity;
//   - Public GET /p/:slug renders mini-catalog with pure HTML (zero JS required);
//   - POST /p/:slug/promo-check computes exact NUMERIC subtotal, VAT, Wave F1 promo discount, and total;
//   - POST /p/:slug/checkout creates pending_confirmation Sales Order, atomic Wave F1 promo redemption (maxTotalUses = 1),
//     signed /-/order#<token> readable immediately via POST /api/order/view with VietQR / transfer code;
//   - Worker runConversationIntake records Wave F4 party attribution, links submission,
//     and dispatches zero-PII engage.self_service_order_placed wake with deterministic delivery ID;
//   - Staff lists Sales Orders with pending_confirmation status, landing_page source channel, and confirms with one click.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  SELF_SERVICE_ORDER_WAKE_TYPE,
  type LandingPageCatalogSourcesOutput,
  type LandingPageDetail,
  type OrderPublicDocument,
  type QuotePreset,
  type SalesOrderPage,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../src/config.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { createHttpApp } from '../src/http.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { WindowRateLimiter } from '../src/public-edge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('landing page mini-catalog end-to-end checkout, promo, VietQR, attribution & Dy wake (#12504)', () => {
  const dbName = `ludy_test_lp_cat_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    sessionId: randomUUID(),
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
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
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@lp-cat-e2e.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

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
      store: noBlobs,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      landingPageLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        submits: new RateLimiter({ perMinute: 1000 }),
        perSlug: new RateLimiter({ perMinute: 1000 }),
        perIpPerSlugHour: new WindowRateLimiter({ limit: 1000, windowMs: 3_600_000 }),
      },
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
    const urlFor = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...socialCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('completes catalog setup, promo preview, atomic checkout, /-/order VietQR view, worker attribution + Dy wake, and human confirm', async () => {
    const org = await makeOrg('e2e-flow');
    const slug = `shop-${randomUUID().slice(0, 8)}`;

    // 1. Create a CRM quote preset and a Wave F1 single-use promo code (TET50K: -50,000 VND, min 200,000 VND, maxTotalUses = 1)
    const preset = await rt.execute<QuotePreset>(
      'crm.quote_preset.create',
      {
        name: 'Combo Trà Sen 500g',
        description: 'Hộp quà Tết',
        unit: 'hộp',
        unitPrice: '300000',
        vatRate: '8%',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    await rt.execute(
      'crm.promo_code.create',
      {
        code: 'TET50K',
        name: 'Ưu đãi Tết 50K',
        discountKind: 'fixed',
        discountValue: '50000',
        minOrderAmount: '200000',
        maxTotalUses: 1,
        currency: 'VND',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // 2. Create landing page, verify catalogSources lists the preset, attach preset + custom item, and publish
    const sources = await rt.query<LandingPageCatalogSourcesOutput>(
      'social.landing_page.catalog_sources',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(sources.crmEnabled).toBe(true);
    expect(sources.presets.some((p) => p.sourceId === preset.id)).toBe(true);

    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Quà Tết 2027',
        headline: 'Chọn hộp quà và nhận mã VietQR ngay',
        ctaLabel: 'Đăng ký tư vấn',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt hàng & lấy mã VietQR',
        allowPromoCode: true,
        sourceTag: 'tet-2027-catalog',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'quote_preset',
            sourceId: preset.id,
            displayTitle: 'Combo Trà Sen 500g',
            description: 'Hộp quà Tết',
            unit: 'hộp',
            unitPrice: '300000',
            currency: 'VND',
            vatRate: '8%',
            maxQty: 5,
            mediaFileId: null,
            active: true,
          },
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Thiệp chúc Tết thủ công',
            description: null,
            unit: 'tấm',
            unitPrice: '50000',
            currency: 'VND',
            vatRate: '0%',
            maxQty: 10,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(saved.catalogItems).toHaveLength(2);

    const published = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const presetItem = saved.catalogItems[0]!;
    const customItem = saved.catalogItems[1]!;

    // Register a company MCP wake grant to verify engage.self_service_order_placed delivery
    const dyGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy Wake Test', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [org.orgId, dyGrantId, org.owner, `client-${dyGrantId}`, ['ludy.read', 'ludy.engage.write'], `oauth-${dyGrantId}`],
      );
    });
    const wakeVault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const madeWake = makeWakeSecret(wakeVault, org.orgId, dyGrantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      {
        grantId: dyGrantId,
        url: 'https://hooks.example.com/ludy',
        credential: madeWake.credential,
        schedule: 'off',
        enabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const app = makeApp();

    // 3. GET /p/:slug renders pure HTML mini-catalog without JS
    const pageRes = await app.request(`/p/${slug}`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('Combo Trà Sen 500g');
    expect(html).toContain('Thiệp chúc Tết thủ công');
    expect(html).toContain(`action="/p/${slug}/checkout"`);

    // 4. POST /p/:slug/promo-check computes exact decimal totals: 1 * 300000 (8% VAT = 24000) + 1 * 50000 (0% VAT) - 50000 = 324000
    const promoRes = await app.request(`/p/${slug}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        items: [
          { itemId: presetItem.id, quantity: 1 },
          { itemId: customItem.id, quantity: 1 },
        ],
        promoCode: 'tet50k',
      }),
    });
    expect(promoRes.status).toBe(200);
    expect(await promoRes.json()).toMatchObject({
      valid: true,
      currency: 'VND',
      subtotal: '350000',
      vatAmount: '24000',
      promoCode: 'TET50K',
      discountAmount: '50000',
      total: '324000',
    });

    // 5. POST /p/:slug/checkout places the order atomically
    const checkoutRes = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: published.id,
        pageUpdatedAt: published.updatedAt,
        items: [
          { itemId: presetItem.id, quantity: 1 },
          { itemId: customItem.id, quantity: 1 },
        ],
        promoCode: 'TET50K',
        buyerName: 'Lê Minh Khôi',
        phone: '0912345678',
        email: 'khoi@example.test',
        shippingAddress: '45 Nguyễn Huệ, Quận 1',
        note: 'Giao giờ hành chính, gọi trước 15 phút',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet-2027',
      }),
    });
    expect(checkoutRes.status).toBe(201);
    const createdOrder = (await checkoutRes.json()) as {
      orderNumber: string;
      orderUrl: string;
      status: string;
      total: string;
      promoDiscountAmount: string;
      paymentCode: string;
    };
    expect('orderId' in createdOrder).toBe(false);
    expect('submissionId' in createdOrder).toBe(false);
    expect(createdOrder.status).toBe('pending_confirmation');
    expect(createdOrder.total).toBe('324000');
    expect(createdOrder.promoDiscountAmount).toBe('50000');
    expect(createdOrder.paymentCode).toBeTruthy();

    const orderRow = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.sales_order WHERE org_id = $1 AND number = $2`,
        [org.orgId, createdOrder.orderNumber],
      ),
    );
    expect(orderRow.rows).toHaveLength(1);
    const createdOrderId = orderRow.rows[0]!.id;

    // Buyer note persisted as kind='text' line with vat_rate IS NULL (satisfying sales_order_line_shape_check)
    const noteLines = await admin((c) =>
      c.query<{ kind: string; description: string; vat_rate: string | null }>(
        `SELECT kind, description, vat_rate FROM ludy_crm.sales_order_line WHERE org_id = $1 AND order_id = $2 AND kind = 'text'`,
        [org.orgId, createdOrderId],
      ),
    );
    expect(noteLines.rows).toEqual([
      { kind: 'text', description: 'Giao giờ hành chính, gọi trước 15 phút', vat_rate: null },
    ]);

    // Atomic promo redemption: 2nd checkout with same maxTotalUses=1 promo code fails with 422 PROMO_CODE_INVALID
    const secondPromoCheckout = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: published.id,
        pageUpdatedAt: published.updatedAt,
        items: [{ itemId: presetItem.id, quantity: 1 }],
        promoCode: 'TET50K',
        buyerName: 'Khách Thứ Hai',
        phone: '0912345679',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(secondPromoCheckout.status).toBe(422);
    expect(await secondPromoCheckout.json()).toMatchObject({ code: 'PROMO_CODE_INVALID' });

    // 6. Visitor opens /-/order#<token> via POST /api/order/view immediately -> sees pending_confirmation + totals + paymentCode, zero PII
    const orderToken = createdOrder.orderUrl.split('#')[1]!;
    const viewRes = await app.request('/api/order/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: orderToken }),
    });
    expect(viewRes.status).toBe(200);
    const doc = (await viewRes.json()) as OrderPublicDocument;
    expect(doc.number).toBe(createdOrder.orderNumber);
    expect(doc.status).toBe('pending_confirmation');
    expect(doc.total).toBe('324000');
    expect(doc.promoCode).toBe('TET50K');
    expect(doc.promoDiscountAmount).toBe('50000');
    expect(doc.paymentCode).toBe(createdOrder.paymentCode);
    expect(JSON.stringify(doc)).not.toContain('Lê Minh Khôi');
    expect(JSON.stringify(doc)).not.toContain('0912345678');

    // 7. Worker drains conversation intake -> records Wave F4 party attribution, links submission, and enqueues zero-PII Dy wake
    const handedOver: Array<{ orgId: string; id: string }> = [];
    const intake = await runConversationIntake({
      workerDb,
      runtime: workerRt,
      log: () => {},
      wakeSend: async (job) => {
        handedOver.push(job);
      },
    });
    expect(intake.stored).toBeGreaterThanOrEqual(1);
    expect(intake.dropped).toBe(0);
    expect(handedOver).toHaveLength(1);

    // Verify stored zero-PII Dy wake payload
    const wakeRows = await admin((c) =>
      c.query<{ type: string; body: Record<string, unknown> }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND id = $2`,
        [org.orgId, handedOver[0]!.id],
      ),
    );
    expect(wakeRows.rows).toHaveLength(1);
    expect(wakeRows.rows[0]!.type).toBe(SELF_SERVICE_ORDER_WAKE_TYPE);
    expect(wakeRows.rows[0]!.body).toMatchObject({
      type: SELF_SERVICE_ORDER_WAKE_TYPE,
      data: {
        order_id: createdOrderId,
        page_id: published.id,
        amount: '324000',
        currency: 'vnd',
      },
    });
    expect(JSON.stringify(wakeRows.rows[0]!.body)).not.toContain('Lê Minh Khôi');
    expect(JSON.stringify(wakeRows.rows[0]!.body)).not.toContain('0912345678');

    // Verify CRM Sales Orders list shows pending_confirmation + landing_page sourceChannel + Wave F4 party attribution touch
    const listed = await rt.query<SalesOrderPage>(
      'crm.sales_order.list',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const found = listed.items.find((o) => o.id === createdOrderId);
    expect(found).toBeDefined();
    expect(found?.status).toBe('pending_confirmation');
    expect(found?.sourceChannel).toBe('landing_page');

    const attrRows = await admin((c) =>
      c.query<{ source_kind: string; utm_source: string | null; utm_campaign: string | null }>(
        `SELECT source_kind, utm_source, utm_campaign
         FROM ludy_crm.attribution_touch
         WHERE org_id = $1 AND party_id = $2 AND source_kind = 'landing_page'`,
        [org.orgId, found!.partyId],
      ),
    );
    expect(attrRows.rows[0]).toMatchObject({
      source_kind: 'landing_page',
      utm_source: 'facebook',
      utm_campaign: 'tet-2027',
    });

    // Pending self-service orders MUST NOT appear in HR commission facts (even with includeCancelled: true)
    const pendingFactsNoCancel = await rt.query<{ items: Array<{ orderId: string }> }>(
      'crm.sales_order.commission_facts',
      { orderIds: [createdOrderId], includeCancelled: false },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pendingFactsWithCancel = await rt.query<{ items: Array<{ orderId: string }> }>(
      'crm.sales_order.commission_facts',
      { orderIds: [createdOrderId], includeCancelled: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(pendingFactsNoCancel.items.some((i) => i.orderId === createdOrderId)).toBe(false);
    expect(pendingFactsWithCancel.items.some((i) => i.orderId === createdOrderId)).toBe(false);

    // WhatsApp order_confirmation notice MUST refuse pending_confirmation orders (409 ORDER_NOT_CONFIRMED),
    // and pre-send recheck (template_send_read) MUST return null if an order is not confirmed.
    await rt.execute(
      'crm.whatsapp.config_set',
      { enabled: true, channelConnectionId: null, monthlyCapVnd: '1000.00', defaultUnitCostVnd: '400.00' },
      { actor: asUser(org.owner, true), orgId: org.orgId },
    );
    await rt.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'order_confirmation',
        enabled: true,
        templateName: 'ludy_order_confirm_v1',
        languageCode: 'vi',
        displayName: 'Xác nhận đơn hàng',
        templatePreview: 'Xin chào {{1}}, đơn {{2}} tổng {{3}} ngày {{4}}',
        paramMap: { '1': 'customer_name', '2': 'order_number', '3': 'order_total', '4': 'order_date' },
        unitCostVnd: '400.00',
      },
      { actor: asUser(org.owner, true), orgId: org.orgId },
    );
    await rt.execute(
      'crm.party.confirm_whatsapp_consent',
      { partyId: found!.partyId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await expect(
      rt.execute(
        'crm.whatsapp.template_send',
        { noticeType: 'order_confirmation', orderId: createdOrderId },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_CONFIRMED', status: 409 });

    // 8. Staff confirms pending self-service order with one click -> status becomes confirmed
    const confirmed = await rt.execute<SalesOrderSummary>(
      'crm.sales_order.confirm',
      { orderId: createdOrderId, version: found!.version },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(confirmed.status).toBe('confirmed');

    // Once confirmed, the order becomes eligible in crm.sales_order.commission_facts (with sourceChannel: 'landing_page') and WhatsApp send succeeds
    const confirmedFacts = await rt.query<{ items: Array<{ orderId: string; status: string; sourceChannel?: string | null }> }>(
      'crm.sales_order.commission_facts',
      { orderIds: [createdOrderId], includeCancelled: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const fact = confirmedFacts.items.find((i) => i.orderId === createdOrderId);
    expect(fact?.status).toBe('confirmed');
    expect(fact?.sourceChannel).toBe('landing_page');

    const queuedWa = await rt.execute<{ sendId: string; status: string }>(
      'crm.whatsapp.template_send',
      { noticeType: 'order_confirmation', orderId: createdOrderId, idempotencyKey: 'lp-confirm-1' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(queuedWa.status).toBe('queued');
    // Simulate order reverting to pending_confirmation before worker dispatches -> pre-send recheck returns null
    await admin(async (c) => {
      await c.query(`UPDATE ludy_crm.sales_order SET status = 'pending_confirmation' WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        createdOrderId,
      ]);
    });
    const skippedPayload = await workerRt.query(
      'crm.whatsapp.template_send_read',
      { sendId: queuedWa.sendId },
      { actor: { type: 'system', component: 'test.landing.catalog' }, orgId: org.orgId },
    );
    expect(skippedPayload).toBeNull();
    await admin(async (c) => {
      await c.query(`UPDATE ludy_crm.sales_order SET status = 'confirmed' WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        createdOrderId,
      ]);
    });
  });

  const item = (title: string, unitPrice: string, currency = 'VND') => ({
    sourceKind: 'custom' as const,
    sourceId: null,
    displayTitle: title,
    unitPrice,
    currency,
    vatRate: '0%' as const,
    maxQty: 5,
    active: true,
  });

  it('saves the order switch and the catalog in one command: a refused catalog changes nothing on a live page (#12659)', async () => {
    const org = await makeOrg('atomic-save');
    const as = { actor: asUser(org.owner), orgId: org.orgId };
    const slug = `atomic-${randomUUID().slice(0, 8)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug, title: 'Trà', headline: 'Trà cũ', catalogEnabled: false },
      as,
    );
    await rt.execute('social.landing_page.catalog_save', { pageId: page.id, items: [item('Trà cũ', '100000')] }, as);
    await rt.execute('social.landing_page.publish', { id: page.id, publish: true }, as);

    const stored = () =>
      admin(async (c) => {
        const p = await c.query<{ catalog_enabled: boolean; headline: string }>(
          `SELECT catalog_enabled, headline FROM ludy_social.landing_page WHERE org_id = $1 AND id = $2`,
          [org.orgId, page.id],
        );
        const i = await c.query<{ display_title: string; unit_price: string }>(
          `SELECT display_title, trim_scale(unit_price)::text AS unit_price
           FROM ludy_social.landing_page_catalog_item WHERE org_id = $1 AND page_id = $2 ORDER BY sort_order`,
          [org.orgId, page.id],
        );
        return { page: p.rows[0], items: i.rows };
      });
    const before = {
      page: { catalog_enabled: false, headline: 'Trà cũ' },
      items: [{ display_title: 'Trà cũ', unit_price: '100000' }],
    };
    expect(await stored()).toEqual(before);

    // Refused by the input rule (two currencies) and by the database lookup (unknown currency).
    for (const catalogItems of [
      [item('Trà mới', '200000'), item('Tea', '9', 'USD')],
      [item('Trà mới', '200000', 'ZZZ')],
    ]) {
      await expect(
        rt.execute(
          'social.landing_page.update',
          { id: page.id, headline: 'Trà mới', catalogEnabled: true, catalogItems },
          as,
        ),
      ).rejects.toBeInstanceOf(DomainError);
      expect(await stored()).toEqual(before);
    }

    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.update',
      { id: page.id, headline: 'Trà mới', catalogEnabled: true, catalogItems: [item('Trà mới', '200000')] },
      as,
    );
    expect(saved.catalogItems).toHaveLength(1);
    expect(await stored()).toEqual({
      page: { catalog_enabled: true, headline: 'Trà mới' },
      items: [{ display_title: 'Trà mới', unit_price: '200000' }],
    });

    // An update that does not name the catalog keeps it.
    await rt.execute('social.landing_page.update', { id: page.id, headline: 'Trà mới 2' }, as);
    expect((await stored()).items).toEqual([{ display_title: 'Trà mới', unit_price: '200000' }]);
  });

  it('rewards the referrer once when a self-service order is paid before the worker records the referral (#12659)', async () => {
    const org = await makeOrg('paid-first');
    const as = { actor: asUser(org.owner, true), orgId: org.orgId };
    await rt.execute(
      'crm.referral.program_save',
      {
        enabled: true,
        refereeDiscountKind: 'percent',
        refereeDiscountValue: '10',
        refereeMaxDiscountAmount: '100000',
        referrerRewardKind: 'fixed',
        referrerRewardValue: '100000',
        referrerMaxDiscountAmount: null,
        currency: 'VND',
        minOrderAmount: '200000',
        voucherValidityDays: 90,
        monthlyRewardCapPerReferrer: 10,
      },
      as,
    );
    const { partyId: advocate } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Người giới thiệu', email: `advocate-${randomUUID().slice(0, 8)}@lp-cat-e2e.test` },
      { ...as, idempotencyKey: randomUUID() },
    );
    const ensured = await rt.execute<{ code: string | null }>('crm.referral.code_ensure', { partyId: advocate }, as);
    const slug = `ref-${randomUUID().slice(0, 8)}`;
    const page = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      { slug, title: 'Trà', headline: 'Trà', catalogEnabled: true },
      as,
    );
    const withItems = await rt.execute<LandingPageDetail>(
      'social.landing_page.update',
      { id: page.id, catalogItems: [item('Trà ô long', '250000')] },
      as,
    );
    const published = await rt.execute<LandingPageDetail>('social.landing_page.publish', { id: page.id, publish: true }, as);

    const checkout = async (name: string, phone: string) => {
      const res = await makeApp().request(`/p/${slug}/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: page.id,
          pageUpdatedAt: published.updatedAt,
          items: [{ itemId: withItems.catalogItems[0]!.id, quantity: 1 }],
          buyerName: name,
          phone,
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
          referralCode: ensured.code,
        }),
      });
      expect(res.status).toBe(201);
      const { orderNumber } = (await res.json()) as { orderNumber: string };
      const listed = await rt.query<SalesOrderPage>('crm.sales_order.list', {}, as);
      return listed.items.find((o) => o.number === orderNumber)!;
    };
    const pay = async (order: { id: string; version: number }) => {
      const confirmed = await rt.execute<SalesOrderSummary>(
        'crm.sales_order.confirm',
        { orderId: order.id, version: order.version },
        as,
      );
      await rt.execute(
        'crm.sales_order.confirm_payment',
        { orderId: order.id, version: confirmed.version, mode: 'manual' },
        { ...as, idempotencyKey: randomUUID() },
      );
    };
    const conversions = async (refereePartyId: string) =>
      (
        await admin((c) =>
          c.query<{ status: string; sales_order_id: string | null; rewarded: boolean }>(
            `SELECT status, sales_order_id, reward_promo_code_id IS NOT NULL AS rewarded
             FROM ludy_crm.referral_conversion WHERE org_id = $1 AND referee_party_id = $2`,
            [org.orgId, refereePartyId],
          ),
        )
      ).rows;
    const drain = () => runConversationIntake({ workerDb, runtime: workerRt, log: () => {} });

    // Paid first, worker second.
    const early = await checkout('Khách trả sớm', '0900000001');
    await pay(early);
    expect(await conversions(early.partyId)).toEqual([]);
    // A person cannot name a referrer for an order that is already paid.
    const byHand = await rt.execute<{ attributed: boolean }>(
      'crm.referral.attribute_party',
      { refereePartyId: early.partyId, referralCode: ensured.code, sourceKind: 'manual', salesOrderId: early.id },
      as,
    );
    expect(byHand.attributed).toBe(false);
    expect(await conversions(early.partyId)).toEqual([]);
    await drain();
    const rewarded = [{ status: 'rewarded', sales_order_id: early.id, rewarded: true }];
    expect(await conversions(early.partyId)).toEqual(rewarded);

    // A follow-up step that runs out of retries does not mark the placed order's submission as failed.
    const { rows: subs } = await admin((c) =>
      c.query<{ id: string }>(`SELECT id FROM ludy_social.landing_page_submission WHERE org_id = $1 AND sales_order_id = $2`, [
        org.orgId,
        early.id,
      ]),
    );
    await workerRt.execute(
      'social.landing_page.submission_link',
      { submissionId: subs[0]!.id, status: 'failed' },
      { actor: { type: 'system', component: 'test.landing.catalog' }, orgId: org.orgId },
    );
    const { rows: after } = await admin((c) =>
      c.query<{ status: string }>(`SELECT status FROM ludy_social.landing_page_submission WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        subs[0]!.id,
      ]),
    );
    expect(after).toEqual([{ status: 'processed' }]);

    // The same notice again (a retry after a crash) does not reward twice.
    await workerRt.execute(
      'crm.referral.attribute_party',
      { refereePartyId: early.partyId, referralCode: ensured.code, sourceKind: 'landing_page', salesOrderId: early.id },
      { actor: { type: 'system', component: 'test.landing.catalog' }, orgId: org.orgId },
    );
    expect(await conversions(early.partyId)).toEqual(rewarded);

    // Two orders of one new customer, both paid before the worker runs: the first one paid earns the reward, once.
    const first = await checkout('Khách mua hai lần', '0900000005');
    const second = await checkout('Khách mua hai lần', '0900000005');
    expect(second.partyId).toBe(first.partyId);
    await pay(first);
    await pay(second);
    await drain();
    expect(await conversions(first.partyId)).toEqual([{ status: 'rewarded', sales_order_id: first.id, rewarded: true }]);

    // Worker first, paid second: unchanged.
    const late = await checkout('Khách trả sau', '0900000003');
    await drain();
    expect(await conversions(late.partyId)).toEqual([{ status: 'pending', sales_order_id: late.id, rewarded: false }]);
    await pay(late);
    expect(await conversions(late.partyId)).toEqual([{ status: 'rewarded', sales_order_id: late.id, rewarded: true }]);

    // Order paid, then a quote for the same customer is paid, then the worker runs: the later quote is not a prior
    // purchase, so the referrer is rewarded once (#12681).
    const stages = await rt.execute<Array<{ id: string; kind: string }>>('crm.pipeline.setup', {}, as);
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const withLaterQuote = await checkout('Khách trả báo giá sau', '0900000007');
    await pay(withLaterQuote);
    const quoteDeal = await rt.execute<{ id: string }>(
      'crm.deal.create',
      {
        partyId: withLaterQuote.partyId,
        title: 'Báo giá sau đơn hàng',
        amount: '300000',
        currency: 'VND',
        expectedClose: null,
        stageId: openStage.id,
      },
      as,
    );
    const quoteDraft = await rt.execute<{ id: string; version: number }>(
      'crm.quote.save',
      {
        dealId: quoteDeal.id,
        lines: [{ kind: 'item', description: 'Gói bổ sung', unit: 'gói', quantity: '1', unitPrice: '300000', vatRate: 'KCT' }],
      },
      as,
    );
    const quoteSent = await rt.execute<{ quote: { id: string; version: number } }>(
      'crm.quote.send',
      { quoteId: quoteDraft.id, version: quoteDraft.version, via: 'link' },
      as,
    );
    await rt.execute(
      'crm.quote.confirm_payment',
      { quoteId: quoteSent.quote.id, version: quoteSent.quote.version, mode: 'manual' },
      { ...as, idempotencyKey: randomUUID() },
    );
    await drain();
    expect(await conversions(withLaterQuote.partyId)).toEqual([
      { status: 'rewarded', sales_order_id: withLaterQuote.id, rewarded: true },
    ]);

    // Order paid, then a deal for the same customer is won, then the worker runs: the later won deal is not a prior
    // purchase, so the referrer is rewarded once (#12681).
    const withLaterWonDeal = await checkout('Khách chốt deal sau', '0900000009');
    await pay(withLaterWonDeal);
    const laterDeal = await rt.execute<{ id: string; version: number }>(
      'crm.deal.create',
      {
        partyId: withLaterWonDeal.partyId,
        title: 'Cơ hội chốt sau đơn hàng',
        amount: '400000',
        currency: 'VND',
        expectedClose: null,
        stageId: openStage.id,
      },
      as,
    );
    await rt.execute(
      'crm.deal.move',
      { dealId: laterDeal.id, stageId: wonStage.id, version: laterDeal.version },
      as,
    );
    await drain();
    expect(await conversions(withLaterWonDeal.partyId)).toEqual([
      { status: 'rewarded', sales_order_id: withLaterWonDeal.id, rewarded: true },
    ]);
  });
});
