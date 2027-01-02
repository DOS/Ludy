// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end product-flow DB tests for Wave I5 Time-Boxed Flash Sales, Limited-Quantity Drops,
// and Restock Waitlist Alerts on Mini-Catalog (#12849).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CATALOG_RESTOCKED_WAKE_TYPE,
  LANDING_PAGE_CONSENT_VERSION,
  type LandingPageCatalogRestockOutput,
  type LandingPageDetail,
  type RestockWaitlistListResult,
  type RestockWaitlistSendNoticeResult,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { wakeCatalogRestocked } from '../src/mcp-wake-restock.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { restockWaitlistMailTemplate } from '../src/restock-waitlist-mail.ts';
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

suite('Time-boxed flash sales, limited-quantity drops & restock waitlist end-to-end (#12849)', () => {
  const dbName = `ludy_test_flash_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'test-flash-12849',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@flash-e2e.test`,
      name: `Owner ${tag}`,
    });
    const adminUser = await upsertIdentity(appDb, {
      issuer: 'test-flash-12849',
      subject: randomUUID(),
      email: `${tag}-admin-${randomUUID().slice(0, 8)}@flash-e2e.test`,
      name: `Admin ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Cửa hàng ${tag}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'admin')`,
        [orgId, adminUser],
      ),
    );
    return { orgId, owner, adminUser };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const loginUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 });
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

  it('runs full flow: flash drop -> sold out -> public waitlist -> restock wake -> AI-off send + Dy R2 proposal approval', async () => {
    const org = await makeOrg('e2e');
    const slug = `flash-e2e-${randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Flash Sale Cà Phê',
        headline: 'Mở bán Flash Sale 1 suất duy nhất',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
        checkoutCtaLabel: 'Đặt ngay',
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Validation: flashPriceAmount >= unitPrice is refused with FLASH_PRICE_INVALID.
    await expect(
      rt.execute(
        'social.landing_page.catalog_save',
        {
          pageId: created.id,
          items: [
            {
              sourceKind: 'custom',
              sourceId: null,
              displayTitle: 'Combo Cà Phê',
              description: null,
              unit: 'hộp',
              unitPrice: '200000',
              flashPriceAmount: '250000',
              flashStartsAt: new Date(now - 60_000).toISOString(),
              flashEndsAt: new Date(now + 3_600_000).toISOString(),
              quantityCap: 1,
              outOfStock: false,
              currency: 'VND',
              vatRate: '0%',
              maxQty: 1,
              mediaFileId: null,
              active: true,
            },
          ],
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FLASH_PRICE_INVALID', status: 422 });

    // Valid flash item with quantityCap = 1.
    const saved = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          {
            sourceKind: 'custom',
            sourceId: null,
            displayTitle: 'Combo Cà Phê Phin',
            description: 'Bản Flash Sale giới hạn',
            unit: 'hộp',
            unitPrice: '250000',
            flashPriceAmount: '199000',
            flashStartsAt: new Date(now - 60_000).toISOString(),
            flashEndsAt: new Date(now + 3_600_000).toISOString(),
            quantityCap: 1,
            outOfStock: false,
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
    expect(item.flashActive).toBe(true);
    expect(item.effectivePrice).toBe('199000');
    expect(item.remainingQuantity).toBe(1);

    const app = makeApp();
    // Public HTML renders flash badge and remaining count.
    const htmlBefore = await (await app.request(`/p/${slug}`)).text();
    expect(htmlBefore).toContain('Flash Sale');
    expect(htmlBefore).toContain('Combo Cà Phê Phin');

    // Joining waitlist while still in stock is refused with CATALOG_ITEM_IN_STOCK (409).
    const earlyWaitlist = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        catalogItemId: item.id,
        name: 'Khách sớm',
        email: 'early@flash-e2e.test',
        phone: '0900000001',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(earlyWaitlist.status).toBe(409);

    // Buy the 1 available slot -> item becomes sold out.
    const buy = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        name: 'Người mua đầu tiên',
        phone: '0900000001',
        email: 'first-buyer@flash-e2e.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        items: [{ itemId: item.id, quantity: 1 }],
      }),
    });
    expect(buy.status).toBe(201);

    // Public HTML now shows sold-out state and restock waitlist form.
    const htmlSoldOut = await (await app.request(`/p/${slug}`)).text();
    expect(htmlSoldOut).toContain('restock-waitlist');
    expect(htmlSoldOut).toContain('Báo tôi khi có hàng');

    // Two contacts join the restock waitlist.
    const { page: latestPub } = await rt.query<{ page: LandingPageDetail }>('social.landing_page.get', { id: pub.id }, { actor: asUser(org.owner), orgId: org.orgId });
    for (const [name, email, phone] of [
      ['Chị Lan', 'lan@flash-e2e.test', '0900000003'],
      ['Anh Minh', 'minh@flash-e2e.test', '0900000004'],
    ] as const) {
      const res = await app.request(`/p/${slug}/restock-waitlist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          pageId: latestPub.id,
          pageUpdatedAt: latestPub.updatedAt,
          catalogItemId: item.id,
          name,
          email,
          phone,
          consent: true,
          consentVersion: LANDING_PAGE_CONSENT_VERSION,
        }),
      });
      expect(res.status).toBe(202);
    }

    // Also verify joining with optional name omitted succeeds (202, not 422).
    const noNameRes = await app.request(`/p/${slug}/restock-waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: latestPub.id,
        pageUpdatedAt: latestPub.updatedAt,
        catalogItemId: item.id,
        email: 'noname@flash-e2e.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
      }),
    });
    expect(noNameRes.status).toBe(202);

    // Set up an active company MCP wake grant via ludy_kernel.agent_grant + kernel.mcp.wake.set.
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const grantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [org.orgId, grantId, org.owner, `dy-e2e-${grantId}`, ['ludy.read', 'ludy.engage.write'], `oauth-${grantId}`],
      );
    });
    const madeWake = makeWakeSecret(vault, org.orgId, grantId);
    await rt.execute(
      'kernel.mcp.wake.set',
      {
        grantId,
        url: 'https://wake.example.test/hook',
        credential: madeWake.credential,
        schedule: 'off',
        enabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Restock +5 slots -> emits social.catalog_item.restocked outbox event.
    const restocked = await rt.execute<LandingPageCatalogRestockOutput>(
      'social.catalog_item.restock',
      { pageId: pub.id, catalogItemId: item.id, addQuantity: 5, clearOutOfStock: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(restocked.wasSoldOut).toBe(true);
    expect(restocked.nowSoldOut).toBe(false);
    expect(restocked.restockedEventEmitted).toBe(true);
    expect(restocked.item.quantityCap).toBe(6);

    const outboxRow = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1::uuid AND type = 'social.catalog_item.restocked' ORDER BY created_at DESC LIMIT 1`,
        [org.orgId],
      ),
    );
    expect(outboxRow.rows).toHaveLength(1);

    const handedOver: Array<{ orgId: string; id: string }> = [];
    const wakeRes = await wakeCatalogRestocked(
      {
        runtime: workerRt,
        send: async (job) => {
          handedOver.push(job);
        },
      },
      { orgId: org.orgId, eventId: outboxRow.rows[0]!.id },
    );
    expect(wakeRes.stored).toBe(1);
    expect(wakeRes.handedOver).toBe(1);
    expect(handedOver).toHaveLength(1);

    const wakeDelivery = await admin((c) =>
      c.query<{ type: string; body: Record<string, unknown> }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, handedOver[0]!.id],
      ),
    );
    expect(wakeDelivery.rows).toHaveLength(1);
    expect(wakeDelivery.rows[0]!.type).toBe(CATALOG_RESTOCKED_WAKE_TYPE);
    expect(wakeDelivery.rows[0]!.body).toMatchObject({
      type: CATALOG_RESTOCKED_WAKE_TYPE,
      data: { page_id: pub.id, catalog_item_id: item.id },
    });
    const wakeBodyText = JSON.stringify(wakeDelivery.rows[0]!.body);
    expect(wakeBodyText).not.toContain('Chị Lan');
    expect(wakeBodyText).not.toContain('lan@flash-e2e.test');

    // Waitlist list supports offset pagination and catalogItemId filtering across all 3 waiting contacts (#13091).
    const waitlistPage1 = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id, limit: 2, offset: 0 },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlistPage1.waitingCount).toBe(3);
    expect(waitlistPage1.items).toHaveLength(2);
    expect(waitlistPage1.hasMore).toBe(true);

    const waitlistPage2 = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id, limit: 2, offset: 2 },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlistPage2.waitingCount).toBe(3);
    expect(waitlistPage2.items).toHaveLength(1);
    expect(waitlistPage2.hasMore).toBe(false);
    expect(waitlistPage1.items.map((row) => row.id)).not.toContain(waitlistPage2.items[0]!.id);

    const waitlistByItem = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id, catalogItemId: item.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlistByItem.waitingCount).toBe(3);
    expect(waitlistByItem.items).toHaveLength(3);
    expect(waitlistByItem.hasMore).toBe(false);

    const waitlistOtherItem = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id, catalogItemId: '00000000-0000-7000-8000-000000000001' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlistOtherItem.waitingCount).toBe(0);
    expect(waitlistOtherItem.items).toHaveLength(0);
    expect(waitlistOtherItem.hasMore).toBe(false);

    // Waitlist list shows all 3 waiting contacts (including the no-name signup).
    const waitlist = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlist.waitingCount).toBe(3);
    expect(waitlist.hasMore).toBe(false);
    const [firstEntry, secondEntry] = waitlist.items;

    // 1. Staff sends notice directly with AI off (deterministic default template).
    const sent = await rt.execute<RestockWaitlistSendNoticeResult>(
      'crm.restock_waitlist.send_notice',
      { waitlistId: firstEntry!.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(sent.status).toBe('notified');
    expect(sent.mailId).toBeTruthy();

    // Verify rendered restock email includes absolute public catalog URL (never bare relative /p/...).
    const queuedMail = await admin((c) =>
      c.query<{ subject: string | null; payload: Record<string, unknown> }>(
        `SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, sent.mailId],
      ),
    );
    expect(queuedMail.rows).toHaveLength(1);
    const rendered = await restockWaitlistMailTemplate.render({
      messageId: sent.mailId,
      subject: queuedMail.rows[0]!.subject,
      payload: queuedMail.rows[0]!.payload,
      publicUrl: 'https://shop.ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: async () => {
        throw new Error('not used');
      },
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.text).toContain(`https://shop.ludy.test/p/${slug}`);
    expect(rendered!.html).toContain(`href="https://shop.ludy.test/p/${slug}"`);

    // 2. Dy proposes sending notice to the second waiting contact via R2 proposal twin -> admin approves -> email queued!
    const dyActor: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `dy-e2e-${grantId}`,
        clientName: 'Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };
    const prop = await rt.execute<{ proposalId: string; status: string }>(
      'crm.restock_waitlist.send_notice_approved',
      { payload: { waitlistId: secondEntry!.id } },
      { actor: dyActor, orgId: org.orgId },
    );
    expect(prop.status).toBe('pending');
    const approved = await rt.execute<RestockWaitlistSendNoticeResult>(
      'kernel.proposal.approve',
      { id: prop.proposalId, revision: 1 },
      { actor: asUser(org.adminUser, true), orgId: org.orgId },
    );
    expect(approved.status).toBe('notified');

    const finalList = await rt.query<RestockWaitlistListResult>(
      'crm.restock_waitlist.list',
      { pageId: pub.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(finalList.waitingCount).toBe(1);
    expect(finalList.items.filter((row) => row.status === 'notified')).toHaveLength(2);
  });

  it('reorders kept items without 23505 and archives removed sold items on a full 12-item catalog', async () => {
    const org = await makeOrg('reorder');
    const slug = `flash-reorder-${randomUUID().slice(0, 6)}`;
    const created = await rt.execute<LandingPageDetail>(
      'social.landing_page.create',
      {
        slug,
        title: 'Kiểm tra sắp xếp & lưu trữ',
        headline: 'Danh mục 12 sản phẩm',
        ctaLabel: 'Đăng ký',
        catalogEnabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const makeItem = (title: string, id?: string) => ({
      ...(id ? { id } : {}),
      sourceKind: 'custom' as const,
      sourceId: null,
      displayTitle: title,
      description: null,
      unit: 'hộp',
      unitPrice: '100000',
      flashPriceAmount: null,
      flashStartsAt: null,
      flashEndsAt: null,
      quantityCap: 5,
      outOfStock: false,
      currency: 'VND',
      vatRate: '0%' as const,
      maxQty: 2,
      mediaFileId: null,
      active: true,
    });

    // Save two items [A, B], then swap to [B, A], then insert C ahead -> [C, B, A] (zero 23505).
    const initial = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      { pageId: created.id, items: [makeItem('Item A'), makeItem('Item B')] },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const [itemA, itemB] = initial.catalogItems;
    const swapped = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      { pageId: created.id, items: [makeItem('Item B', itemB!.id), makeItem('Item A', itemA!.id)] },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(swapped.catalogItems.map((i) => i.id)).toEqual([itemB!.id, itemA!.id]);

    const prepended = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [makeItem('Item C'), makeItem('Item B', itemB!.id), makeItem('Item A', itemA!.id)],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(prepended.catalogItems.map((i) => i.displayTitle)).toEqual(['Item C', 'Item B', 'Item A']);
    expect(prepended.catalogItems[1]!.id).toBe(itemB!.id);
    expect(prepended.catalogItems[2]!.id).toBe(itemA!.id);

    // Fill catalog to all 12 slots, publish, buy 1 unit of Item A, then replace Item A with a 13th product.
    const full12 = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [
          ...prepended.catalogItems.map((i) => makeItem(i.displayTitle, i.id)),
          ...Array.from({ length: 9 }, (_, n) => makeItem(`Item Extra ${n + 4}`)),
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(full12.catalogItems).toHaveLength(12);
    const pub = await rt.execute<LandingPageDetail>(
      'social.landing_page.publish',
      { id: created.id, publish: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const app = makeApp();
    const buy = await app.request(`/p/${slug}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        pageId: pub.id,
        pageUpdatedAt: pub.updatedAt,
        name: 'Buyer Full Catalog',
        phone: '0900000001',
        email: 'full12@flash-e2e.test',
        consent: true,
        consentVersion: LANDING_PAGE_CONSENT_VERSION,
        items: [{ itemId: itemA!.id, quantity: 1 }],
      }),
    });
    expect(buy.status).toBe(201);

    // Replace sold Item A with Item Replacement 13 on the full 12-item page.
    const kept11 = full12.catalogItems.filter((i) => i.id !== itemA!.id);
    const replaced = await rt.execute<LandingPageDetail>(
      'social.landing_page.catalog_save',
      {
        pageId: created.id,
        items: [...kept11.map((i) => makeItem(i.displayTitle, i.id)), makeItem('Item Replacement 13')],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(replaced.catalogItems).toHaveLength(12);
    expect(replaced.catalogItems.some((i) => i.id === itemA!.id)).toBe(false);
    expect(replaced.catalogItems.some((i) => i.displayTitle === 'Item Replacement 13')).toBe(true);

    // Archived Item A still exists in DB with archived_at IS NOT NULL, sort_order IS NULL, active = false, quantity_sold = 1.
    const archivedRow = await admin((c) =>
      c.query<{ archived_at: Date | null; sort_order: number | null; active: boolean; quantity_sold: number }>(
        `SELECT archived_at, sort_order, active, quantity_sold FROM ludy_social.landing_page_catalog_item WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, itemA!.id],
      ),
    );
    expect(archivedRow.rows).toHaveLength(1);
    expect(archivedRow.rows[0]!.archived_at).not.toBeNull();
    expect(archivedRow.rows[0]!.sort_order).toBeNull();
    expect(archivedRow.rows[0]!.active).toBe(false);
    expect(archivedRow.rows[0]!.quantity_sold).toBe(1);
  });
});
