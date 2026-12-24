// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Landing Page Mini-Catalog & Direct VietQR Order Checkout (#12504, Wave G1):
//   - pg_proc SECURITY DEFINER, search_path = pg_catalog, pg_temp, and ludy_app-only EXECUTE on
//     ludy_social.landing_page_promo_preview(text,jsonb) and ludy_social.landing_page_checkout(text,jsonb,text);
//   - cross-org RLS isolation and max-12 constraint on ludy_social.landing_page_catalog_item;
//   - dual-module opaque 404 gate: EITHER social off/unentitled OR crm off/unentitled -> uniform opaque 404 on
//     /p/:slug/promo-check and /p/:slug/checkout, and GET /p/:slug hides catalog when crm is off/unentitled;
//   - abuse & anti-enumeration guards: honeypot silent drop (zero DB writes), rate-limit non-refund on invalid promo,
//     uniform PROMO_CODE_INVALID for missing/inactive/min-order-unmet codes, max_qty and inactive-item refusal;
//   - pending-only non-ledger checkout: creates ONLY pending_confirmation sales_order + SHA-256-only order link
//     (raw token never stored in DB or audit_event) + Referrer-Policy: no-referrer & Cache-Control: no-store;
//   - RBAC on crm.sales_order.confirm: viewer refused (403);
//   - zero-PII audit_event, landing_page_submission, and crm.wake.self_service_orders (owner/admin company grant only);
//   - full org_purge cleanup removing landing_page_catalog_item and sales_order rows cleanly while leaving other orgs intact.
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
  type EngageWakeSelfServiceOrders,
  type LandingPageDetail,
  type SalesOrderSummary,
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
const DAY_MS = 24 * 60 * 60 * 1000;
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

suite('landing page mini-catalog & direct VietQR checkout security invariants (#12504)', () => {
  const dbName = `ludy_test_lp_cat_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  });

  const asMcpCompany = (userId: string, grantId: string, scopes: string[]): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Dy Invariant Test',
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
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@lp-cat-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    return { orgId, owner };
  }

  function makeApp(opts?: {
    submits?: RateLimiter;
    promoChecks?: RateLimiter;
    perSlug?: RateLimiter;
    perIpPerSlugHour?: WindowRateLimiter;
    runtime?: Runtime;
  }) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '0',
    });
    return createHttpApp({
      config,
      runtime: opts?.runtime ?? rt,
      store: noBlobs,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
      landingPageLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        ...(opts?.submits ? { submits: opts.submits } : { submits: new RateLimiter({ perMinute: 1000 }) }),
        ...(opts?.promoChecks ? { promoChecks: opts.promoChecks } : { promoChecks: new RateLimiter({ perMinute: 1000 }) }),
        ...(opts?.perSlug ? { perSlug: opts.perSlug } : { perSlug: new RateLimiter({ perMinute: 1000 }) }),
        ...(opts?.perIpPerSlugHour
          ? { perIpPerSlugHour: opts.perIpPerSlugHour }
          : { perIpPerSlugHour: new WindowRateLimiter({ limit: 1000, windowMs: 3_600_000 }) }),
      },
    });
  }

  async function publishCatalogPage(org: { orgId: string; owner: string }, slug: string) {
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: `Trang ${slug}`,
        headline: 'Đặt hàng nhanh với VietQR',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt hàng ngay',
        allowPromoCode: true,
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
            displayTitle: 'Gói Cà Phê Rang Mộc 500g',
            description: 'Nguyên chất Cầu Đất',
            unit: 'gói',
            unitPrice: '200000',
            currency: 'VND',
            vatRate: '8%',
            maxQty: 3,
            mediaFileId: null,
            active: true,
          },
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Mục tạm ngừng bán',
            description: null,
            unit: 'gói',
            unitPrice: '150000',
            currency: 'VND',
            vatRate: '0%',
            maxQty: 2,
            mediaFileId: null,
            active: false,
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
    return { page: pub, activeItem: saved.catalogItems[0]!, inactiveItem: saved.catalogItems[1]! };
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
    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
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

  it('pins SECURITY DEFINER, search_path = pg_catalog, pg_temp, and ludy_app-only EXECUTE on checkout definers', async () => {
    const fns = [
      'ludy_social.landing_page_promo_preview(text,jsonb)',
      'ludy_social.landing_page_checkout(text,jsonb,text)',
    ];
    await withAdmin(async (c) => {
      for (const sig of fns) {
        const { rows } = await c.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean }>(
          `SELECT prosecdef,
                  proconfig,
                  pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS public_exec
           FROM pg_catalog.pg_proc
           WHERE oid = $1::regprocedure`,
          [sig],
        );
        expect(rows[0]?.prosecdef, `${sig} must be SECURITY DEFINER`).toBe(true);
        expect(rows[0]?.proconfig, `${sig} must pin search_path = pg_catalog, pg_temp`).toContain(
          'search_path=pg_catalog, pg_temp',
        );
        expect(rows[0]?.public_exec, `${sig} must revoke PUBLIC`).toBe(false);

        const exec = await auditRoleFunctionExecute(c, dbIds, sig, ['ludy_app']);
        expect(exec.rows.length).toBeGreaterThan(0);
        expect(exec.rows.every((r) => r.ok === r.expected), `${sig} EXECUTE matrix mismatch`).toBe(true);
      }
    });
  });

  it('enforces dual-module social+crm opaque 404 on promo-check & checkout and hides catalog when crm is off/unentitled', async () => {
    const org = await makeOrg('dual-gate');
    const slug = `dual-gate-${randomUUID().slice(0, 8)}`;
    const { page, activeItem } = await publishCatalogPage(org, slug);

    const promoBody = JSON.stringify({ items: [{ itemId: activeItem.id, quantity: 1 }] });
    const checkoutBody = JSON.stringify({
      pageId: page.id,
      pageUpdatedAt: page.updatedAt,
      items: [{ itemId: activeItem.id, quantity: 1 }],
      buyerName: 'Nguyễn Văn A',
      phone: '0901234567',
      consent: true,
      consentVersion: LANDING_PAGE_CONSENT_VERSION,
    });

    // 1. Both social & crm on -> promo-check succeeds (200)
    const appOn = makeApp();
    const okPromo = await appOn.request(`/p/${slug}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: promoBody,
    });
    expect(okPromo.status).toBe(200);
    expect(okPromo.headers.get('cache-control')).toContain('no-store');
    expect(okPromo.headers.get('referrer-policy')).toBe('no-referrer');

    const makeFreshApp = (entitlements?: (orgId: string) => Promise<readonly string[]>) => {
      const freshRt = new Runtime(appDb, {
        manifests: TEST_MANIFESTS,
        ...(entitlements ? { entitlements } : {}),
      }).register({
        commands: [...kernelCommands, ...socialCommands, ...crmCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries, ...crmQueries],
      });
      return makeApp({ runtime: freshRt });
    };

    // 2. CRM switched off -> promo-check and checkout return uniform opaque 404; GET /p/:slug hides catalog
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm']::text[] WHERE org_id = $1`, [org.orgId]);
    });
    const appCrmOff = makeFreshApp();
    const crmOffPromo = await appCrmOff.request(`/p/${slug}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: promoBody,
    });
    const crmOffCheckout = await appCrmOff.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: checkoutBody,
    });
    const unknownCheckout = await appCrmOff.request(`/p/nonexistent-slug-xyz/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: checkoutBody,
    });
    expect(crmOffPromo.status).toBe(404);
    expect(crmOffCheckout.status).toBe(404);
    expect(await crmOffCheckout.text()).toBe(await unknownCheckout.text());

    const htmlCrmOff = await appCrmOff.request(`/p/${slug}`);
    expect(htmlCrmOff.status).toBe(200);
    expect(await htmlCrmOff.text()).not.toContain('Gói Cà Phê Rang Mộc 500g');

    // Re-enable CRM, disable Social -> opaque 404 on checkout
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['social']::text[] WHERE org_id = $1`, [org.orgId]);
    });
    const appSocialOff = makeFreshApp();
    expect(
      (
        await appSocialOff.request(`/p/${slug}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: checkoutBody,
        })
      ).status,
    ).toBe(404);
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`, [org.orgId]);
    });

    // 3. CRM unentitled via billing gate -> opaque 404 even when apps_off is empty
    const appCrmDenied = makeFreshApp(async () => ['social']);
    expect(
      (
        await appCrmDenied.request(`/p/${slug}/promo-check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: promoBody,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await appCrmDenied.request(`/p/${slug}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: checkoutBody,
        })
      ).status,
    ).toBe(404);
  });

  it('enforces max-12 catalog bound, honeypot drop, quantity/active bounds, anti-enumeration promo limit, RBAC, zero-PII wake, and org_purge', async () => {
    const orgA = await makeOrg('bounds-a');
    const orgB = await makeOrg('bounds-b');
    const slugA = `bounds-a-${randomUUID().slice(0, 8)}`;
    const slugB = `bounds-b-${randomUUID().slice(0, 8)}`;
    const { page, activeItem, inactiveItem } = await publishCatalogPage(orgA, slugA);
    await publishCatalogPage(orgB, slugB);

    // Cross-org RLS: orgB cannot read orgA's landing page or catalog
    await expect(
      rt.query('social.landing_page.get', { id: page.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toThrow();

    // Max-12 items enforced by contract validation
    const thirteenItems = Array.from({ length: 13 }, (_, idx) => ({
      sourceKind: 'custom' as const,
      sourceId: null,
      displayTitle: `Item ${idx + 1}`,
      description: null,
      unit: 'cái',
      unitPrice: '10000',
      currency: 'VND',
      vatRate: '0%' as const,
      maxQty: 5,
      mediaFileId: null,
      active: true,
    }));
    await expect(
      rt.execute(
        'social.landing_page.catalog_save',
        { pageId: page.id, items: thirteenItems },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toThrow();

    // Tight rate limiter (1 slot/min on promoChecks) to prove invalid promo does NOT refund rate-limit slot
    const tightPromoLimit = new RateLimiter({ perMinute: 1 });
    const app = makeApp({ promoChecks: tightPromoLimit, perSlug: new RateLimiter({ perMinute: 50 }) });

    // Honeypot silently succeeds (202) without creating any order or submission
    const hpRes = await app.request(`/p/${slugA}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: page.updatedAt,
        website: 'https://bot.spam',
        items: [{ itemId: activeItem.id, quantity: 1 }],
        buyerName: 'Spam Bot',
        phone: '0901234567',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(hpRes.status).toBe(202);
    const afterHp = await withAdmin((c) =>
      c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.sales_order WHERE org_id = $1`, [orgA.orgId]),
    );
    expect(afterHp.rows[0]?.n).toBe('0');

    // Invalid promo consumes slot #1 and returns uniform 422 PROMO_CODE_INVALID
    const badPromo = await app.request(`/p/${slugA}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ items: [{ itemId: activeItem.id, quantity: 1 }], promoCode: 'NO_SUCH_CODE' }),
    });
    expect(badPromo.status).toBe(422);
    expect((await badPromo.json()) as { code: string }).toMatchObject({ code: 'PROMO_CODE_INVALID' });

    // 2nd request hits 429 because invalid promo did NOT refund the slot
    const throttled = await app.request(`/p/${slugA}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ items: [{ itemId: activeItem.id, quantity: 1 }] }),
    });
    expect(throttled.status).toBe(429);

    // Fresh app for quantity/inactive/checkout checks
    const app2 = makeApp();
    // Exceeding maxQty (3) refused with 422
    expect(
      (
        await app2.request(`/p/${slugA}/promo-check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ items: [{ itemId: activeItem.id, quantity: 4 }] }),
        })
      ).status,
    ).toBe(422);

    // Inactive catalog item refused with 422
    expect(
      (
        await app2.request(`/p/${slugA}/promo-check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ items: [{ itemId: inactiveItem.id, quantity: 1 }] }),
        })
      ).status,
    ).toBe(422);

    // Valid checkout creates pending_confirmation Sales Order ONLY, never stores raw token in DB, zero PII in landing_page_submission or audit_event
    const piiName = 'Trần Thị Bí Mật';
    const piiPhone = '0987654321';
    const piiEmail = 'bimat@example.test';
    const okCheckout = await app2.request(`/p/${slugA}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: page.updatedAt,
        items: [{ itemId: activeItem.id, quantity: 2 }],
        buyerName: piiName,
        phone: piiPhone,
        email: piiEmail,
        shippingAddress: '123 Lê Lợi, Quận 1, TP.HCM',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(okCheckout.status).toBe(201);
    expect(okCheckout.headers.get('referrer-policy')).toBe('no-referrer');
    expect(okCheckout.headers.get('cache-control')).toContain('no-store');
    expect(okCheckout.headers.get('x-content-type-options')).toBe('nosniff');

    const checkoutJson = (await okCheckout.json()) as {
      orderNumber: string;
      orderUrl: string;
      status: string;
      subtotal: string;
      vatAmount: string;
      total: string;
    };
    expect('orderId' in checkoutJson).toBe(false);
    expect('submissionId' in checkoutJson).toBe(false);
    expect(checkoutJson.orderNumber).toBeTruthy();
    expect(checkoutJson.status).toBe('pending_confirmation');
    expect(checkoutJson.orderUrl).toMatch(/^\/-\/order#[A-Za-z0-9_-]{43}$/);
    const rawToken = checkoutJson.orderUrl.split('#')[1]!;
    expect(checkoutJson.subtotal).toBe('400000');
    expect(checkoutJson.vatAmount).toBe('32000');
    expect(checkoutJson.total).toBe('432000');

    let checkoutOrderId = '';
    // Verify DB invariants: raw token never stored, zero PII in landing_page_submission & audit_event
    await withAdmin(async (c) => {
      const orderRows = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.sales_order WHERE org_id = $1 AND number = $2`,
        [orgA.orgId, checkoutJson.orderNumber],
      );
      expect(orderRows.rows).toHaveLength(1);
      checkoutOrderId = orderRows.rows[0]!.id;

      const linkRows = await c.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM ludy_crm.sales_order_link WHERE org_id = $1 AND order_id = $2`,
        [orgA.orgId, checkoutOrderId],
      );
      expect(linkRows.rows).toHaveLength(1);
      expect(linkRows.rows[0]!.token_sha256).not.toBe(rawToken);
      expect(linkRows.rows[0]!.token_sha256).toMatch(/^[0-9a-f]{64}$/);

      const subRows = await c.query(
        `SELECT * FROM ludy_social.landing_page_submission WHERE org_id = $1 AND sales_order_id = $2`,
        [orgA.orgId, checkoutOrderId],
      );
      expect(subRows.rows).toHaveLength(1);
      const subText = JSON.stringify(subRows.rows[0]);
      expect(subText).not.toContain(piiName);
      expect(subText).not.toContain(piiPhone);
      expect(subText).not.toContain(piiEmail);
      expect(subText).not.toContain(rawToken);

      const auditRows = await c.query(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1`,
        [orgA.orgId],
      );
      const auditText = JSON.stringify(auditRows.rows);
      expect(auditText).not.toContain(piiName);
      expect(auditText).not.toContain(piiPhone);
      expect(auditText).not.toContain(piiEmail);
      expect(auditText).not.toContain(rawToken);

      // Anonymous public checkout must mark new party contact channels as unverified (anti-PDPL-hijack)
      const partyRows = await c.query<{ phone_trust: string | null; email_trust: string | null }>(
        `SELECT p.phone_trust, p.email_trust
         FROM ludy_kernel.party p
         JOIN ludy_crm.sales_order o ON o.org_id = p.org_id AND o.party_id = p.id
         WHERE o.org_id = $1 AND o.id = $2`,
        [orgA.orgId, checkoutOrderId],
      );
      expect(partyRows.rows[0]).toEqual({ phone_trust: 'unverified', email_trust: 'unverified' });
    });

    // Existing email-only party must NOT get its phone overwritten by anonymous public checkout
    const existingEmail = `verified-only-${randomUUID().slice(0, 8)}@example.test`;
    let emailOnlyPartyId = '';
    await withAdmin(async (c) => {
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, source_trust)
         VALUES ($1, 'person', 'Khách Cũ Đã Xác Minh', $2, 'user')
         RETURNING id`,
        [orgA.orgId, existingEmail],
      );
      emailOnlyPartyId = inserted.rows[0]!.id;
    });
    const emailMatchCheckout = await app2.request(`/p/${slugA}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        pageUpdatedAt: page.updatedAt,
        items: [{ itemId: activeItem.id, quantity: 1 }],
        buyerName: 'Người Khác',
        email: existingEmail,
        phone: '0900001111',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(emailMatchCheckout.status).toBe(201);
    await withAdmin(async (c) => {
      const checkParty = await c.query<{ phone: string | null }>(
        `SELECT phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, emailOnlyPartyId],
      );
      expect(checkParty.rows[0]?.phone).toBeNull();
    });

    // When allowPromoCode is disabled on a landing page, direct POST with an active org promo code gets zero discount & zero redemptions
    await rt.execute(
      'crm.promo_code.create',
      {
        code: 'SECRET20',
        name: 'Ưu đãi nội bộ',
        discountKind: 'fixed',
        discountValue: '50000',
        currency: 'VND',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const noPromoSlug = `no-promo-${randomUUID().slice(0, 8)}`;
    const noPromoCreated = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug: noPromoSlug,
        title: 'Trang tắt mã ưu đãi',
        headline: 'Không nhận mã ưu đãi',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt ngay',
        allowPromoCode: false,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const noPromoSaved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: noPromoCreated.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Gói tiêu chuẩn',
            description: null,
            unit: 'gói',
            unitPrice: '200000',
            currency: 'VND',
            vatRate: '0%',
            maxQty: 5,
            mediaFileId: null,
            active: true,
          },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const noPromoPage = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: noPromoCreated.id, publish: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const noPromoItem = noPromoSaved.catalogItems[0]!;
    const noPromoPreview = await app2.request(`/p/${noPromoSlug}/promo-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ items: [{ itemId: noPromoItem.id, quantity: 1 }], promoCode: 'SECRET20' }),
    });
    expect(noPromoPreview.status).toBe(200);
    expect(await noPromoPreview.json()).toMatchObject({
      promoCode: null,
      discountAmount: '0',
      total: '200000',
    });
    const noPromoOrder = await app2.request(`/p/${noPromoSlug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: noPromoPage.id,
        pageUpdatedAt: noPromoPage.updatedAt,
        items: [{ itemId: noPromoItem.id, quantity: 1 }],
        buyerName: 'Khách Thường',
        phone: '0900002222',
        promoCode: 'SECRET20',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(noPromoOrder.status).toBe(201);
    expect(await noPromoOrder.json()).toMatchObject({
      promoCode: null,
      promoDiscountAmount: '0',
      total: '200000',
    });
    await withAdmin(async (c) => {
      const redemptions = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_crm.promo_redemption WHERE org_id = $1`,
        [orgA.orgId],
      );
      expect(redemptions.rows[0]?.n).toBe('0');
    });

    // Zero-PII crm.wake.self_service_orders: refuses browser & member MCP grant (403); owner company grant gets zero-PII rows
    await expect(
      rt.query('crm.wake.self_service_orders', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId }),
    ).rejects.toThrow();

    const memberGrantId = randomUUID();
    const companyGrantId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3),
                ($1, $6, $3, $7, 'Dy Company', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write'], $8, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [
          orgA.orgId,
          memberGrantId,
          orgA.owner,
          `client-${memberGrantId}`,
          `oauth-${memberGrantId}`,
          companyGrantId,
          `client-${companyGrantId}`,
          `oauth-${companyGrantId}`,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant_wake
           (org_id, grant_id, url, enabled, secret_sealed, secret_hint, schedule, created_by)
         VALUES ($1, $2, 'https://hooks.example.com/ludy', true, '{"keyId":"test","envelope":"test"}'::jsonb, 'whk_00000001', 'off', $3)`,
        [orgA.orgId, companyGrantId, orgA.owner],
      );
    });
    await expect(
      workerRt.query(
        'crm.wake.self_service_orders',
        {},
        { actor: asMcpMember(orgA.owner, memberGrantId, ['ludy.read']), orgId: orgA.orgId },
      ),
    ).rejects.toThrow();

    const wakeData = await workerRt.query<EngageWakeSelfServiceOrders>(
      'crm.wake.self_service_orders',
      {},
      { actor: asMcpCompany(orgA.owner, companyGrantId, ['ludy.read']), orgId: orgA.orgId },
    );
    expect(wakeData.orders.some((item) => item.orderId === checkoutOrderId)).toBe(true);
    const wakeText = JSON.stringify(wakeData);
    expect(wakeText).not.toContain(piiName);
    expect(wakeText).not.toContain(piiPhone);
    expect(wakeText).not.toContain(piiEmail);
    expect(wakeText).not.toContain('Lê Lợi');

    // RBAC on crm.sales_order.confirm: viewer refused (403)
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-${randomUUID().slice(0, 8)}@lp-cat-inv.test`,
      name: null,
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
        [orgA.orgId, viewer],
      );
    });
    await expect(
      rt.execute(
        'crm.sales_order.confirm',
        { orderId: checkoutOrderId, version: 1 },
        { actor: asUser(viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner confirms order directly (human-only) -> status becomes confirmed
    const confirmed = await rt.execute<SalesOrderSummary>(
      'crm.sales_order.confirm',
      { orderId: checkoutOrderId, version: 1 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(confirmed.status).toBe('confirmed');

    // org_purge cleans up ludy_social.landing_page_catalog_item and sales_order for orgA while leaving orgB intact
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event
           (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * DAY_MS),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * DAY_MS),
          randomUUID(),
        ],
      );
    });
    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Wave G1 invariant org_purge' });
    expect(purged.kind).toBe('purged');

    await withAdmin(async (c) => {
      const catA = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.landing_page_catalog_item WHERE org_id = $1`,
        [orgA.orgId],
      );
      const orderA = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_crm.sales_order WHERE org_id = $1`,
        [orgA.orgId],
      );
      const catB = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_social.landing_page_catalog_item WHERE org_id = $1`,
        [orgB.orgId],
      );
      expect(catA.rows[0]?.n).toBe('0');
      expect(orderA.rows[0]?.n).toBe('0');
      expect(Number(catB.rows[0]?.n)).toBeGreaterThan(0);
    });
  });
});
