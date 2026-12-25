// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave G5 #12509
// (`feat(crm,quotes): Customer-Group and Loyalty-Tier Price Lists and Multi-Line Combo Bundles`):
// - Deterministic price resolution precedence: explicit Contact/Company price_list_id ->
//   Wave F5 loyalty_tier.price_list_id -> default catalog/preset price, including canonical merged-party resolution,
//   currency isolation, archived fallback, min_quantity breaks, and below-floor detection.
// - 1-click Combo Bundle expansion across sum_lines (with customer Price List applied), percent_discount,
//   and fixed_bundle_price (exact Decimal remainder allocation) saved end-to-end into a Quote and Direct Sales Order.
// - Dy quote & chat-order suggestion sources (`crm.quote.suggest_source`) surfacing activePriceList and activeBundles.
// Security, tenancy, RBAC, AI kill-switch, and org_purge invariants stay in `test/invariant/crm-price-lists.db.test.ts`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ItemBundleDetail,
  ItemBundleExpandResult,
  PriceListDetail,
  PriceListResolveForPartyResult,
  Quote,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type QuoteSuggestSource } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Customer-Group & Loyalty-Tier Price Lists and Combo Bundles Product Flows (#12509)', () => {
  const dbName = `ludy_test_crm_price_lists_flows_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'crm-price-lists-flows-12509',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@price-lists-flows.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'crm-price-lists-flows-12509',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@price-lists-flows.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [
        orgId,
        member,
      ]),
    );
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
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('resolves customer price list precedence (explicit contact > loyalty tier > default), qty breaks, merged party, and currency isolation', async () => {
    const org = await setupOrg('Precedence');

    const { partyId: buyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh Sỉ', email: 'minh-si@price-lists-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: dupBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh (Trùng)', email: 'minh-dup@price-lists-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Create two price lists: VIP_TIER (linked to loyalty tier) and DEALER_A (explicit contact override).
    const vipList = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'VIP_TIER', name: 'Bảng giá Hạng VIP', currency: 'VND', defaultDiscountPercent: '10' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const dealerList = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'DEALER_A', name: 'Đại lý cấp 1', currency: 'VND', defaultDiscountPercent: '15' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Add quantity breaks and floor price on DEALER_A.
    await rt.execute(
      'crm.price_list_item.upsert',
      {
        priceListId: dealerList.id,
        targetKind: 'description',
        itemLabel: 'Cà phê hạt rang 1kg',
        minQuantity: '1',
        pricingMode: 'fixed',
        fixedUnitPrice: '280000',
        floorUnitPrice: '260000',
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.price_list_item.upsert',
      {
        priceListId: dealerList.id,
        targetKind: 'description',
        itemLabel: 'Cà phê hạt rang 1kg',
        minQuantity: '20',
        pricingMode: 'fixed',
        fixedUnitPrice: '240000',
        floorUnitPrice: '230000',
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Link VIP_TIER to the 'vip' loyalty tier.
    await rt.execute(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate', priceListId: null },
          { code: 'vip', name: 'VIP', minSpend: '10000000', accentColor: 'violet', priceListId: vipList.id },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Initially buyer is 'member' -> resolves 'default'.
    const defaultRes = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      {
        partyId: buyer,
        currency: 'VND',
        lines: [{ description: 'Cà phê hạt rang 1kg', quantity: '5', baseUnitPrice: '320000' }],
      },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(defaultRes.activePriceList.source).toBe('default');
    expect(defaultRes.resolvedLines[0]?.resolvedUnitPrice).toBe('320000');

    // Promote buyer to VIP via manual override -> resolves loyalty_tier_price_list (10% off 320,000 = 288,000).
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: buyer, tierCode: 'vip', reason: 'Khách sỉ lâu năm' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const tierRes = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      {
        partyId: buyer,
        currency: 'VND',
        lines: [{ description: 'Cà phê hạt rang 1kg', quantity: '5', baseUnitPrice: '320000' }],
      },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(tierRes.activePriceList.source).toBe('loyalty_tier_price_list');
    expect(tierRes.activePriceList.priceListCode).toBe('VIP_TIER');
    expect(tierRes.activePriceList.loyaltyTierCode).toBe('vip');
    expect(tierRes.resolvedLines[0]?.resolvedUnitPrice).toBe('288000');
    expect(tierRes.resolvedLines[0]?.appliedRule).toBe('list_default_discount');

    // Assign explicit Contact Price List (DEALER_A) -> overrides Loyalty Tier + applies qty breaks & floor warning!
    await rt.execute(
      'crm.party.price_list_set',
      { partyId: buyer, priceListId: dealerList.id },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const explicitRes = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      {
        partyId: buyer,
        currency: 'VND',
        lines: [
          { lineKey: 'small', description: 'Cà phê hạt rang 1kg', quantity: '5', baseUnitPrice: '320000', manualUnitPrice: '250000' },
          { lineKey: 'bulk', description: 'Cà phê hạt rang 1kg', quantity: '25', baseUnitPrice: '320000', manualUnitPrice: '235000' },
        ],
      },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(explicitRes.activePriceList.source).toBe('contact_price_list');
    expect(explicitRes.activePriceList.priceListCode).toBe('DEALER_A');
    expect(explicitRes.resolvedLines[0]?.resolvedUnitPrice).toBe('280000');
    expect(explicitRes.resolvedLines[0]?.floorUnitPrice).toBe('260000');
    expect(explicitRes.resolvedLines[0]?.belowFloor).toBe(true);
    expect(explicitRes.resolvedLines[1]?.resolvedUnitPrice).toBe('240000');
    expect(explicitRes.resolvedLines[1]?.matchedMinQuantity).toBe('20');
    expect(explicitRes.resolvedLines[1]?.belowFloor).toBe(false);

    // Merge dupBuyer -> buyer: resolving dupBuyer resolves canonical keeper's DEALER_A!
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupBuyer, keepId: buyer },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const dupRes = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      { partyId: dupBuyer, currency: 'VND' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(dupRes.activePriceList.source).toBe('contact_price_list');
    expect(dupRes.activePriceList.priceListCode).toBe('DEALER_A');

    // Currency isolation: resolving USD for a buyer with a VND price list returns default.
    const usdRes = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      { partyId: buyer, currency: 'USD', lines: [{ description: 'Cà phê hạt rang 1kg', quantity: '5', baseUnitPrice: '15' }] },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(usdRes.activePriceList.source).toBe('default');
    expect(usdRes.resolvedLines[0]?.resolvedUnitPrice).toBe('15');

    // Archiving DEALER_A cleanly falls back to VIP_TIER loyalty price list.
    await rt.execute(
      'crm.price_list.set_status',
      { priceListId: dealerList.id, status: 'archived' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const afterArchive = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      { partyId: buyer, currency: 'VND' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(afterArchive.activePriceList.source).toBe('loyalty_tier_price_list');
    expect(afterArchive.activePriceList.priceListCode).toBe('VIP_TIER');
  });

  it('expands Combo Bundles across all 3 pricing modes, saves Quote & Direct Sales Order, and grounds Dy suggest_source', async () => {
    const org = await setupOrg('Bundles');

    const { partyId: buyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chị Lan Combo', email: 'lan-combo@price-lists-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const pl = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'SI_10', name: 'Giá sỉ 10%', currency: 'VND', defaultDiscountPercent: '10' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.party.price_list_set',
      { partyId: buyer, priceListId: pl.id },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // 1. fixed_bundle_price with 100,000 VND split across 3 equal lines (exact Decimal remainder allocation).
    const fixedBundle = await rt.execute<ItemBundleDetail>(
      'crm.item_bundle.create',
      {
        code: 'COMBO_3IN1',
        name: 'Combo 3 món tiết kiệm',
        currency: 'VND',
        pricingMode: 'fixed_bundle_price',
        bundlePrice: '100000',
        lines: [
          { description: 'Món 1', unit: 'hộp', quantity: '1', unitPrice: '40000', vatRate: '0%' },
          { description: 'Món 2', unit: 'hộp', quantity: '1', unitPrice: '40000', vatRate: '0%' },
          { description: 'Món 3', unit: 'hộp', quantity: '1', unitPrice: '40000', vatRate: '0%' },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const expandedFixed = await rt.query<ItemBundleExpandResult>(
      'crm.item_bundle.expand',
      { bundleId: fixedBundle.id, partyId: buyer, multiplier: '1' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(expandedFixed.subtotal).toBe('100000');
    expect(expandedFixed.lines.map((l) => l.unitPrice)).toEqual(['33333', '33333', '33334']);

    // 2. sum_lines bundle picks up customer's 10% Price List discount automatically!
    const sumBundle = await rt.execute<ItemBundleDetail>(
      'crm.item_bundle.create',
      {
        code: 'COMBO_SUM',
        name: 'Combo Gói Dịch Vụ',
        currency: 'VND',
        pricingMode: 'sum_lines',
        lines: [
          { description: 'Thiết kế', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' },
          { description: 'In ấn', unit: 'bộ', quantity: '2', unitPrice: '500000', vatRate: '10%' },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const expandedSum = await rt.query<ItemBundleExpandResult>(
      'crm.item_bundle.expand',
      { bundleId: sumBundle.id, partyId: buyer, multiplier: '1' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(expandedSum.lines.every((l) => l.appliedPriceSource === 'price_list')).toBe(true);
    expect(expandedSum.subtotal).toBe('1800000');

    // 3. Save a real Quote and a real Direct Sales Order using the expanded bundle lines.
    await rt.execute(
      'crm.pipeline.setup',
      {},
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { id: dealId } = await rt.execute<{ id: string }>(
      'crm.deal.create',
      { title: 'Đơn combo Chị Lan', partyId: buyer, amount: '100000', expectedClose: '2031-12-31' },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId,
        validUntil: '2031-12-31',
        currency: 'VND',
        lines: expandedFixed.lines.map((l) => ({
          kind: 'item' as const,
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          vatRate: l.vatRate,
        })),
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(quote.total).toBe('100000');
    expect(quote.lines).toHaveLength(3);

    const directOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyer,
        currency: 'VND',
        lines: expandedFixed.lines.map((l) => ({
          kind: 'item' as const,
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          vatRate: l.vatRate,
        })),
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(directOrder.total).toBe('100000');
    expect(directOrder.lines).toHaveLength(3);

    // 4. Dy quote suggest_source returns activePriceList and activeBundles for grounding.
    const suggestSource = await rt.query<QuoteSuggestSource>(
      'crm.quote.suggest_source',
      { dealId },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(suggestSource.activePriceList?.info.priceListCode).toBe('SI_10');
    expect(suggestSource.activeBundles?.map((b) => b.code)).toEqual(expect.arrayContaining(['COMBO_3IN1', 'COMBO_SUM']));

    // 5. Archiving a price list linked to a loyalty tier still allows editing/renaming that tier,
    //    while newly assigning a different archived price list still fails 422 PRICE_LIST_ARCHIVED.
    const tierPl = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'TIER_ARCHIVE_KEEP', name: 'Tier Archive Keep', currency: 'VND', defaultDiscountPercent: '5' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const otherArchivedPl = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'TIER_ARCHIVE_NEW', name: 'Tier Archive New', currency: 'VND', defaultDiscountPercent: '5' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'base', name: 'Standard', minSpend: '0', accentColor: 'slate', priceListId: null },
          { code: 'gold', name: 'Gold', minSpend: '1000000', accentColor: 'amber', priceListId: tierPl.id },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.price_list.set_status',
      { priceListId: tierPl.id, status: 'archived' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.price_list.set_status',
      { priceListId: otherArchivedPl.id, status: 'archived' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    // Keeping existing archived priceListId while renaming tier succeeds.
    await expect(
      rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'base', name: 'Standard', minSpend: '0', accentColor: 'slate', priceListId: null },
            { code: 'gold', name: 'Gold Renamed', minSpend: '1000000', accentColor: 'amber', priceListId: tierPl.id },
          ],
        },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).resolves.toBeDefined();
    // Newly assigning a different archived price list still rejects with PRICE_LIST_ARCHIVED.
    await expect(
      rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'base', name: 'Standard', minSpend: '0', accentColor: 'slate', priceListId: null },
            { code: 'gold', name: 'Gold Renamed', minSpend: '1000000', accentColor: 'amber', priceListId: otherArchivedPl.id },
          ],
        },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PRICE_LIST_ARCHIVED', status: 422 });

    // 6. Erased party: resolve_for_party rejects 404 PARTY_NOT_FOUND, while crm.quote.suggest_source
    //    degrades cleanly by omitting activePriceList instead of failing.
    await admin(async (c) => {
      await c.query(
        'UPDATE ludy_kernel.party SET erased_at = pg_catalog.now() WHERE org_id = $1::uuid AND id = $2::uuid',
        [org.orgId, buyer],
      );
    });
    await expect(
      rt.query<PriceListResolveForPartyResult>(
        'crm.price_list.resolve_for_party',
        {
          partyId: buyer,
          currency: 'VND',
          lines: [{ lineKey: 'erased-1', description: 'Coffee', quantity: '1', baseUnitPrice: '100000' }],
        },
        { actor: asUser(org.member), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    const erasedSuggestSource = await rt.query<QuoteSuggestSource>(
      'crm.quote.suggest_source',
      { dealId },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(erasedSuggestSource.activePriceList).toBeUndefined();
    expect(erasedSuggestSource.activeBundles?.map((b) => b.code)).toEqual(expect.arrayContaining(['COMBO_3IN1', 'COMBO_SUM']));
  });
});
