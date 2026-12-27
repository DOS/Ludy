// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, concurrency, price-window, dual-module opaque 404, zero-PII MCP/wake, PDPL erasure,
// and org_purge invariants for Time-Boxed Flash Sales, Limited-Quantity Drops & Restock Waitlist (#12849, Wave I5).
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  LANDING_PAGE_CONSENT_VERSION,
  type LandingPageDetail,
  type PersonalDataErasure,
  type RestockWaitlistListResult,
  type RestockWaitlistMcpResult,
  type RestockWaitlistWakeResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { WindowRateLimiter } from '../../src/public-edge.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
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

const CANARY_NAME = 'WaitlistSecretBuyer12849';
const CANARY_EMAIL = 'waitlist-secret-12849@example.test';
const CANARY_PHONE = '0900000001';

suite('Flash Sales, Limited-Quantity Drops & Restock Waitlist Security Invariants (#12849)', () => {
  const dbName = `ludy_test_inv_flash_12849_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string, aal: 'aal1' | 'aal2' = 'aal1'): UserActor => ({
    type: 'user',
    userId,
    aal,
    sessionId: randomUUID(),
    ...(aal === 'aal2' ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  const asMcpCompany = (userId: string, grantId: string, scopes: string[]): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Dy Flash Invariant',
      scopes,
      kind: 'company',
    },
  });

  const asMcpMember = (userId: string, grantId: string, scopes: string[]): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP',
      scopes,
      kind: 'member',
    },
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'inv-flash-12849',
      subject: `owner-${tag}-${randomUUID()}`,
      email: `owner-${tag}-${randomUUID().slice(0, 8)}@flash-inv.test`,
      name: `Owner ${tag}`,
    });
    const member = await upsertIdentity(appDb, {
      issuer: 'inv-flash-12849',
      subject: `member-${tag}-${randomUUID()}`,
      email: `member-${tag}-${randomUUID().slice(0, 8)}@flash-inv.test`,
      name: `Member ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${tag}`);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
        [orgId, member],
      );
    });
    return { orgId, owner, member };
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
        promoChecks: new RateLimiter({ perMinute: 1000 }),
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds!.roleName(role);
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 8 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    appDb = createDb(appPool);

    const registry = {
      commands: [...kernelCommands, ...socialCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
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

  it('pins SECURITY DEFINER, search_path = pg_catalog, pg_temp, and ludy_app-only EXECUTE on landing_page_restock_waitlist_join', async () => {
    const fn = 'ludy_social.landing_page_restock_waitlist_join(text,jsonb)';
    const { rows } = await withAdmin((c) =>
      c.query<{ secdef: boolean; config: string[] | null }>(
        `SELECT prosecdef AS secdef, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn],
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.secdef).toBe(true);
    expect(rows[0]!.config).toContain('search_path=pg_catalog, pg_temp');
    const { rows: roleRows } = await withAdmin((c) => auditRoleFunctionExecute(c, dbIds, fn, ['ludy_app']));
    expect(roleRows.length).toBeGreaterThan(0);
    for (const row of roleRows) {
      expect(row.ok, `role ${row.rolname}`).toBe(row.expected);
    }
    const { rows: pubPriv } = await withAdmin((c) =>
      c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`, [fn]),
    );
    expect(pubPriv[0]!.ok).toBe(false);
  });

  it('prevents concurrent overselling under parallel checkouts and releases reserved slots when an unpaid order is cancelled', async () => {
    const org = await makeOrg('race');
    const slug = `flash-race-${randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Drop giới hạn 2 suất',
        headline: 'Flash Sale giới hạn số lượng',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt ngay',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Hộp Cà Phê Đặc Sản',
            description: 'Bản giới hạn',
            unit: 'hộp',
            unitPrice: '300000',
            flashPriceAmount: '199000',
            flashStartsAt: new Date(now - 60_000).toISOString(),
            flashEndsAt: new Date(now + 3_600_000).toISOString(),
            quantityCap: 2,
            outOfStock: false,
            currency: 'VND',
            vatRate: '0%',
            maxQty: 2,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const item = saved.catalogItems[0]!;
    const app = makeApp();

    // Launch 5 parallel checkouts of qty=1 against quantityCap=2.
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        app.request(`/p/${slug}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            pageId: pub.id,
            pageUpdatedAt: pub.updatedAt,
            name: `Buyer ${i}`,
            phone: `090000000${i}`,
            email: `buyer-${i}@flash-inv.test`,
            consent: true,
            consentVersion: LANDING_PAGE_CONSENT_VERSION,
            items: [{ itemId: item.id, quantity: 1 }],
          }),
        }),
      ),
    );
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(3);

    const dbItem = await withAdmin((c) =>
      c.query<{ quantity_sold: number }>('SELECT quantity_sold FROM ludy_social.landing_page_catalog_item WHERE id = $1::uuid', [item.id]),
    );
    expect(dbItem.rows[0]!.quantity_sold).toBe(2);

    // Every created order used the active flash price (199000) and recorded catalog_item_id.
    const orders = await withAdmin((c) =>
      c.query<{ id: string; total: string; version: number }>(
        'SELECT id, total::text, version FROM ludy_crm.sales_order WHERE org_id = $1::uuid ORDER BY created_at ASC',
        [org.orgId],
      ),
    );
    expect(orders.rows).toHaveLength(2);
    for (const o of orders.rows) {
      expect(Number(o.total)).toBe(199000);
    }

    // Direct call to social.catalog_item.release_reservation (outside crm.sales_order.cancel) must be forbidden even for owner/member.
    await expect(
      rt.execute(
        'social.catalog_item.release_reservation',
        { pageId: pub.id, items: [{ catalogItemId: item.id, quantity: 1 }] },
        { actor: asUser(org.member), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Cancel one unpaid pending order -> reserved quantity releases back to 1 and emits 1 restocked outbox event.
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: orders.rows[0]!.id, version: orders.rows[0]!.version, reason: 'Khách đổi ý trước khi thanh toán' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const afterCancel = await withAdmin((c) =>
      c.query<{ quantity_sold: number }>('SELECT quantity_sold FROM ludy_social.landing_page_catalog_item WHERE id = $1::uuid', [item.id]),
    );
    expect(afterCancel.rows[0]!.quantity_sold).toBe(1);
    const cancelRestockEvents = await withAdmin((c) =>
      c.query<{ payload: { pageId?: string; catalogItemId?: string } }>(
        `SELECT payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1::uuid AND type = 'social.catalog_item.restocked'`,
        [org.orgId],
      ),
    );
    expect(cancelRestockEvents.rows).toHaveLength(1);
    expect(cancelRestockEvents.rows[0]!.payload.catalogItemId).toBe(item.id);

    // Next checkout succeeds cleanly on the released slot.
    const nextRes = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        name: 'Buyer Released Slot',
        phone: CANARY_PHONE,
        email: 'released@flash-inv.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        items: [{ itemId: item.id, quantity: 1 }],
      }),
    });
    expect(nextRes.status).toBe(201);
  });

  it('reverts to unitPrice outside [flash_starts_at, flash_ends_at] and gates /p/:slug/restock-waitlist with dual-module opaque 404', async () => {
    const org = await makeOrg('window');
    const slug = `flash-win-${randomUUID().slice(0, 6)}`;
    const pastStart = new Date(Date.now() - 7_200_000).toISOString();
    const pastEnd = new Date(Date.now() - 3_600_000).toISOString();
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Hết giờ Flash Sale',
        headline: 'Kiểm tra khung giờ',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Trà Ô Long',
            description: null,
            unit: 'hộp',
            unitPrice: '250000',
            flashPriceAmount: '150000',
            flashStartsAt: pastStart,
            flashEndsAt: pastEnd,
            quantityCap: null,
            outOfStock: false,
            currency: 'VND',
            vatRate: '0%',
            maxQty: 5,
            mediaFileId: null,
            active: true,
          },
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Trà Sen Hết Hàng',
            description: null,
            unit: 'hộp',
            unitPrice: '220000',
            flashPriceAmount: null,
            flashStartsAt: null,
            flashEndsAt: null,
            quantityCap: 1,
            outOfStock: true,
            currency: 'VND',
            vatRate: '0%',
            maxQty: 2,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const expiredItem = saved.catalogItems[0]!;
    const soldOutItem = saved.catalogItems[1]!;
    expect(expiredItem.flashActive).toBe(false);
    expect(expiredItem.effectivePrice).toBe('250000');

    const app = makeApp();
    // Stale expectedUnitPrice on promo-check (buyer saw flash price 150000 before window closed) -> 409 LANDING_PAGE_STALE, never 500.
    const stalePromoRes = await app.request(`/p/${slug}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        items: [{ itemId: expiredItem.id, quantity: 1, expectedUnitPrice: '150000' }],
      }),
    });
    expect(stalePromoRes.status).toBe(409);

    // Stale expectedUnitPrice on checkout (buyer saw flash price 150000 before window closed) -> 409 LANDING_PAGE_STALE.
    const stalePriceRes = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        name: 'Stale Flash Buyer',
        phone: '0900000003',
        email: 'stale-price@flash-inv.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        items: [{ itemId: expiredItem.id, quantity: 1, expectedUnitPrice: '150000' }],
      }),
    });
    expect(stalePriceRes.status).toBe(409);

    // Expired flash window charges full unitPrice (250000), never flashPriceAmount (150000).
    const orderRes = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        name: 'Window Buyer',
        phone: '0900000003',
        email: 'window-buyer@flash-inv.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        items: [{ itemId: expiredItem.id, quantity: 1 }],
      }),
    });
    expect(orderRes.status).toBe(201);
    const latestOrder = await withAdmin((c) =>
      c.query<{ total: string }>('SELECT total::text FROM ludy_crm.sales_order WHERE org_id = $1::uuid ORDER BY created_at DESC LIMIT 1', [org.orgId]),
    );
    expect(Number(latestOrder.rows[0]!.total)).toBe(250000);

    // Uniform anti-enumeration waitlist join (202 { accepted: true }, no-store, no-referrer, identical on duplicate).
    const joinPayload = {
      pageId: pub.id,
      pageUpdatedAt: pub.updatedAt,
      catalogItemId: soldOutItem.id,
      name: CANARY_NAME,
      email: CANARY_EMAIL,
      phone: CANARY_PHONE,
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
    };
    const j1 = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(joinPayload),
    });
    expect(j1.status).toBe(202);
    expect(j1.headers.get('cache-control')).toContain('no-store');
    expect(j1.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await j1.json()).toEqual({ accepted: true });

    const j2 = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(joinPayload),
    });
    expect(j2.status).toBe(202);
    expect(await j2.json()).toEqual({ accepted: true });

    // Dual-module opaque 404: CRM off -> 404; CRM on + Social off -> 404.
    await rt.execute('kernel.org.set_app', { module: 'crm', enabled: false }, { actor: asUser(org.owner, 'aal2'), orgId: org.orgId });
    const crmOff = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(joinPayload),
    });
    expect(crmOff.status).toBe(404);

    await rt.execute('kernel.org.set_app', { module: 'crm', enabled: true }, { actor: asUser(org.owner, 'aal2'), orgId: org.orgId });
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: asUser(org.owner, 'aal2'), orgId: org.orgId });
    const socialOff = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(joinPayload),
    });
    expect(socialOff.status).toBe(404);
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: true }, { actor: asUser(org.owner, 'aal2'), orgId: org.orgId });
  });

  it('enforces zero-PII MCP/wake reads, PDPL erasure + proposal fail-closed, and full org_purge cleanup', async () => {
    const org = await makeOrg('pdpl');
    const slug = `flash-pdpl-${randomUUID().slice(0, 6)}`;
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Trang PDPL',
        headline: 'Kiểm tra PDPL & MCP',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Bình Giữ Nhiệt',
            description: null,
            unit: 'cái',
            unitPrice: '350000',
            flashPriceAmount: null,
            flashStartsAt: null,
            flashEndsAt: null,
            quantityCap: 1,
            outOfStock: true,
            currency: 'VND',
            vatRate: '0%',
            maxQty: 1,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const pub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const item = saved.catalogItems[0]!;
    const app = makeApp();

    // Anti-hijack invariant: an existing phone-only customer party must NEVER have its email mutated by an unauthenticated waitlist join.
    const existingPhoneOnlyPartyId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone, phone_trust, email, source_trust)
         VALUES ($1::uuid, $2::uuid, 'person', 'Phone Only VIP', '0900000004', NULL, NULL, 'user')`,
        [org.orgId, existingPhoneOnlyPartyId],
      ),
    );
    const spoofRes = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        catalogItemId: item.id,
        name: 'Spoof Attempt',
        phone: '0900000004',
        email: 'attacker-spoof@example.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(spoofRes.status).toBe(202);
    const vipCheck = await withAdmin((c) =>
      c.query<{ email: string | null }>('SELECT email FROM ludy_kernel.party WHERE org_id = $1::uuid AND id = $2::uuid', [
        org.orgId,
        existingPhoneOnlyPartyId,
      ]),
    );
    expect(vipCheck.rows[0]!.email).toBeNull();
    // Remove the spoof waitlist row so the remaining test assertions operate strictly on the CANARY entry.
    await withAdmin((c) =>
      c.query('DELETE FROM ludy_crm.restock_waitlist WHERE org_id = $1::uuid AND catalog_item_id = $2::uuid', [
        org.orgId,
        item.id,
      ]),
    );

    const joined = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        catalogItemId: item.id,
        name: CANARY_NAME,
        email: CANARY_EMAIL,
        phone: CANARY_PHONE,
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(joined.status).toBe(202);

    const list = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(list.items).toHaveLength(1);
    const entry = list.items[0]!;

    // Seed an active company MCP grant and an active member-bound MCP grant owned by org.owner in ludy_kernel.agent_grant.
    // Binding the member grant to org.owner ensures enter_mcp_member_context succeeds (even when tenant.mcp_member_grants is off)
    // and proves requireCompanyMcp refuses even an owner's member-bound grant with 403.
    const grantId = randomUUID();
    const memberGrantId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy Flash Invariant', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL),
                ($1, $7, $3, $8, 'Member MCP', 'client.example.com', $9::text[], $10, now(), now() + interval '30 days', $3, 'member', $3)`,
        [
          org.orgId,
          grantId,
          org.owner,
          `client-${grantId}`,
          ['ludy.read', 'ludy.engage.write'],
          `oauth-${grantId}`,
          memberGrantId,
          `client-${memberGrantId}`,
          ['ludy.read', 'ludy.member.read'],
          `oauth-${memberGrantId}`,
        ],
      ),
    );
    const companyMcp = asMcpCompany(org.owner, grantId, ['ludy.read', 'ludy.engage.write']);
    const memberMcp = asMcpMember(org.owner, memberGrantId, ['ludy.read', 'ludy.member.read']);

    // Zero-PII MCP & wake reads succeed for owner company grant, leak zero PII, and refuse member grants.
    const mcpRead = await rt.query<RestockWaitlistMcpResult>(
      'crm.mcp.restock_waitlist',
      { pageId: pub.id },
      { actor: companyMcp, orgId: org.orgId },
    );
    expect(mcpRead.items).toHaveLength(1);
    expect(mcpRead.byCatalogItem[0]!.waitingCount).toBe(1);
    const mcpText = JSON.stringify(mcpRead);
    expect(mcpText).not.toContain(CANARY_NAME);
    expect(mcpText).not.toContain(CANARY_EMAIL);
    expect(mcpText).not.toContain(CANARY_PHONE);

    const wakeRead = await rt.query<RestockWaitlistWakeResult>(
      'crm.wake.restock_waitlist',
      { catalogItemId: item.id },
      { actor: companyMcp, orgId: org.orgId },
    );
    expect(wakeRead.items).toHaveLength(1);
    expect(wakeRead.items[0]!.waitingCount).toBe(1);
    const wakeText = JSON.stringify(wakeRead);
    expect(wakeText).not.toContain(CANARY_NAME);
    expect(wakeText).not.toContain(CANARY_EMAIL);
    expect(wakeText).not.toContain(CANARY_PHONE);

    await expect(
      rt.query('crm.mcp.restock_waitlist', { pageId: pub.id }, { actor: memberMcp, orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('crm.wake.restock_waitlist', { catalogItemId: item.id }, { actor: memberMcp, orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Restock item, raise R2 proposal for send_notice_approved, then run PDPL erasure BEFORE approval -> approval fails closed.
    await rt.execute(
      'social.catalog_item.restock',
      { pageId: pub.id, catalogItemId: item.id, addQuantity: 5, clearOutOfStock: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const proposed = await rt.execute<{ proposalId: string; status: string }>(
      'crm.restock_waitlist.send_notice_approved',
      { payload: { waitlistId: entry.id } },
      { actor: companyMcp, orgId: org.orgId },
    );
    expect(proposed.status).toBe('pending');

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: CANARY_EMAIL },
      { actor: asUser(org.owner, 'aal2'), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.length).toBeGreaterThan(0);

    // Default list omits erased entries; explicit status='erased' filter shows zero PII.
    const afterErase = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(afterErase.items).toHaveLength(0);
    expect(afterErase.waitingCount).toBe(0);

    const erasedRows = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id, status: 'erased' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(erasedRows.items).toHaveLength(1);
    expect(erasedRows.items[0]!.status).toBe('erased');
    expect(erasedRows.items[0]!.partyErased).toBe(true);
    expect(erasedRows.items[0]!.partyName).toBe('');
    expect(erasedRows.items[0]!.partyEmail).toBeNull();
    expect(erasedRows.items[0]!.partyPhone).toBeNull();

    // Pending send-notice proposal carries zero PII and is automatically rejected by engage_proposal_erase_gone() on PDPL erasure,
    // so approving it afterwards fails closed with 409 PROPOSAL_DECIDED and queues zero emails.
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: proposed.proposalId, revision: 1 },
        { actor: asUser(org.owner, 'aal2'), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROPOSAL_DECIDED', status: 409 });

    const sentAfterErase = await withAdmin((c) =>
      c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND source = 'crm.restock_waitlist.send_notice'`,
        [org.orgId],
      ),
    );
    expect(Number(sentAfterErase.rows[0]!.cnt)).toBe(0);

    // Full org_purge removes restock_waitlist cleanly after offboarding retention window.
    const DAY = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [org.orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', org.owner, 36, {}],
        ['kernel.org.export.record', 'system', null, 31, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [org.orgId, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });
    const purged = await purgeOrg(workerRt, 30, { ref: org.orgId, reason: 'wave i5 restock waitlist invariant purge check' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: org.orgId });
    const remaining = await withAdmin((c) =>
      c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_crm.restock_waitlist WHERE org_id = $1::uuid', [org.orgId]),
    );
    expect(Number(remaining.rows[0]!.cnt)).toBe(0);
  });
});
