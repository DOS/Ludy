// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave F5 #12391 (`feat(crm,marketing): Customer Loyalty Tiers and Repeat-Buyer LTV Recognition`):
// - Zero-setup defaults for VN (VND) & Global (USD).
// - Deterministic NUMERIC/Decimal LTV & order-count rollups on sales order confirmation & cancellation,
//   plus canonical merged-party (`duplicate_of`) aggregation, unmerge split, and downgrade `tierUpgradedAt` clearing.
// - `crm.contact.list` `loyalty_tier` filtering (`is` & `in`) + compact `loyalty` summary.
// - Email Marketing segment filtering (`crm.segment.loyalty_parties` + `email.audience.preview_count`)
//   with merged-party inclusion (`matchMode: 'all'` and `matchMode: 'any'`).
// - Saving customized tiers (including removing a referenced tier via `ON DELETE SET NULL (<col>)`) and org-wide `lifetime` recompute.
// Security, tenancy, RBAC, MCP, AI kill-switch, PDPL, and `org_purge` invariants stay in `test/invariant/crm-loyalty-tiers.db.test.ts`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ContactPage,
  CrmSegmentLoyaltyPartiesResult,
  EmailAudiencePreviewCountResult,
  EngageWakeCrmLoyalty,
  LoyaltyTierListResult,
  PartyLoyaltySummary,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  buildEffectiveTierSql,
  crmCommands,
  crmQueries,
  selectHomogeneousLoyaltyTiers,
  type LoyaltyCampaignSuggestSource,
} from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Customer Loyalty Tiers & Repeat-Buyer LTV Product Flows (#12391)', () => {
  const dbName = `ludy_test_crm_loyalty_flows_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'crm-loyalty-flows-12391',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@loyalty-flows.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'crm-loyalty-flows-12391',
      subject: `admin-${label}-${randomUUID()}`,
      email: `${label}-admin-${randomUUID().slice(0, 8)}@loyalty-flows.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'crm-loyalty-flows-12391',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@loyalty-flows.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'crm-loyalty-flows-12391',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@loyalty-flows.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      if (opts.currency || opts.pack) {
        await c.query(
          'UPDATE ludy_kernel.tenant SET base_currency = COALESCE($2, base_currency), localization_pack = COALESCE($3, localization_pack) WHERE org_id = $1',
          [orgId, opts.currency ?? null, opts.pack ?? null],
        );
      }
    });
    return { orgId, owner, admin: adminUser, member, viewer };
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
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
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

  it('provides zero-setup VN & Global defaults, tracks deterministic Decimal LTV + merged-party rollups, and filters Contacts & Email Segments', async () => {
    const orgA = await setupOrg('VN', { currency: 'VND', pack: 'vn' });
    const orgGlobal = await setupOrg('Global', { currency: 'USD', pack: 'global' });

    // 1. Zero-setup defaults work immediately without any DB rows.
    const vnDefaults = await rt.query<LoyaltyTierListResult>(
      'crm.loyalty.tiers.list',
      {},
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(vnDefaults.isDefault).toBe(true);
    expect(vnDefaults.currency).toBe('VND');
    expect(vnDefaults.tiers.map((t) => [t.code, t.minSpend])).toEqual([
      ['member', '0'],
      ['silver', '5000000'],
      ['gold', '20000000'],
      ['vip', '50000000'],
    ]);

    const globalDefaults = await rt.query<LoyaltyTierListResult>(
      'crm.loyalty.tiers.list',
      {},
      { actor: asUser(orgGlobal.owner), orgId: orgGlobal.orgId },
    );
    expect(globalDefaults.isDefault).toBe(true);
    expect(globalDefaults.currency).toBe('USD');
    expect(globalDefaults.tiers.map((t) => [t.code, t.minSpend])).toEqual([
      ['member', '0'],
      ['silver', '200'],
      ['gold', '800'],
      ['vip', '2000'],
    ]);

    // 2. Canonical buyer + duplicate party: order confirmation, merge, unmerge, cancel, and repeat-buyer recognition.
    const { partyId: buyerA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Thi Flow Buyer', email: 'flow-buyer-12391@loyalty-flows.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: dupA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Duplicate Flow Buyer', email: 'dup-flow-buyer@loyalty-flows.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const order1 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Gói sản phẩm A', unit: 'gói', quantity: '1', unitPrice: '18000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(order1.id).toBeTruthy();

    const after1 = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: buyerA },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(after1.tierCode).toBe('silver');
    expect(after1.ltvTotal).toBe('18000000');
    expect(after1.orderCount).toBe(1);
    expect(after1.isRepeatBuyer).toBe(false);
    expect(after1.nextTierCode).toBe('gold');
    expect(after1.amountToNextTier).toBe('2000000');

    // Order 2 on dupA + real merge immediately aggregates to 23M VND, 2 orders, gold + repeat buyer.
    const order2 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: dupA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Gói bổ sung B', unit: 'gói', quantity: '1', unitPrice: '5000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupA, keepId: buyerA },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const afterMerge = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: buyerA },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterMerge.tierCode).toBe('gold');
    expect(afterMerge.ltvTotal).toBe('23000000');
    expect(afterMerge.orderCount).toBe(2);
    expect(afterMerge.isRepeatBuyer).toBe(true);

    // Unmerge immediately splits LTV back to 18M (buyerA) and 5M (dupA).
    await rt.execute(
      'kernel.party.unmark_duplicate',
      { partyId: dupA },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterUnmerge = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: buyerA },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterUnmerge.tierCode).toBe('silver');
    expect(afterUnmerge.ltvTotal).toBe('18000000');
    expect(afterUnmerge.orderCount).toBe(1);

    // Re-merge, persist gold via recompute, then cancel order2 -> downgrades gold->silver and clears tierUpgradedAt.
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupA, keepId: buyerA },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.loyalty.recompute',
      { partyId: buyerA },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: order2.id, version: order2.version, reason: 'Khách đổi kế hoạch' },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterCancel = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: buyerA },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterCancel.tierCode).toBe('silver');
    expect(afterCancel.ltvTotal).toBe('18000000');
    expect(afterCancel.orderCount).toBe(1);
    expect(afterCancel.isRepeatBuyer).toBe(false);
    expect(afterCancel.tierUpgradedAt).toBeNull();

    // Order 3: 4,000,000 VND -> upgrades to gold (22M, 2 orders, repeat buyer), then override to VIP.
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Đơn mua lại', unit: 'gói', quantity: '1', unitPrice: '4000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const overridden = await rt.execute<PartyLoyaltySummary>(
      'crm.loyalty.override.set',
      { partyId: buyerA, tierCode: 'vip', reason: 'VIP thân thiết' },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(overridden.tierCode).toBe('vip');
    expect(overridden.computedTierCode).toBe('gold');
    expect(overridden.isManualOverride).toBe(true);

    // 3. Contacts list `loyalty_tier` filter (`is` & `in`) + compact summary + Email Marketing segment filters.
    const listVip = await rt.query<ContactPage>(
      'crm.contact.list',
      { limit: 20, filters: { v: 1, all: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }] } },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(listVip.items.map((c) => c.id)).toEqual([buyerA]);
    expect(listVip.items[0]?.loyalty?.tierCode).toBe('vip');
    expect(listVip.items[0]?.loyalty?.isRepeatBuyer).toBe(true);

    const listVipIn = await rt.query<ContactPage>(
      'crm.contact.list',
      { limit: 20, filters: { v: 1, all: [{ field: 'loyalty_tier', op: 'in', value: ['gold', 'vip'] }] } },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(listVipIn.items.map((c) => c.id)).toEqual([buyerA]);

    const segParties = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'], minLtv: '20000000', repeatBuyer: true },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(segParties.partyIds).toContain(buyerA);
    expect(segParties.partyIds).toContain(dupA);

    const previewAll = await rt.query<EmailAudiencePreviewCountResult>(
      'email.audience.preview_count',
      { filter: { loyaltyTiers: ['vip'], minLtv: '20000000', repeatBuyer: true } },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(previewAll.totalMatched).toBeGreaterThanOrEqual(1);

    const previewAny = await rt.query<EmailAudiencePreviewCountResult>(
      'email.audience.preview_count',
      { filter: { matchMode: 'any', loyaltyTiers: ['silver'], repeatBuyer: true } },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(previewAny.totalMatched).toBeGreaterThanOrEqual(1);

    // 4. Owner saves customized tiers (removing 'gold' -> exercises ON DELETE SET NULL (<col>) & lifetime org recompute).
    const savedTiers = await rt.execute<LoyaltyTierListResult>(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'lifetime',
        tiers: [
          { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Bạc', minSpend: '10000000', accentColor: 'sky' },
          { code: 'vip', name: 'VIP', minSpend: '20000000', accentColor: 'violet' },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(savedTiers.isDefault).toBe(false);
    expect(savedTiers.windowMode).toBe('lifetime');
    expect(savedTiers.tiers.map((t) => t.code)).toEqual(['member', 'silver', 'vip']);

    const orgRec = await rt.execute<{ recomputedCount: number }>(
      'crm.loyalty.recompute',
      {},
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(orgRec.recomputedCount).toBeGreaterThanOrEqual(1);

    const afterTierEdit = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: buyerA },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterTierEdit.computedTierCode).toBe('vip');
    expect(afterTierEdit.tierCode).toBe('vip');
    expect(afterTierEdit.windowMode).toBe('lifetime');
  });

  it('re-checks live rolling_12m spend on crm.wake.loyalty, honors matchMode any in suggest_campaign_source, and keeps currency handling consistent (#12499)', async () => {
    const org = await setupOrg('Followup12499', { currency: 'VND', pack: 'vn' });
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', ARRAY['ludy.read']::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [org.orgId, grantId, org.owner, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' },
    };

    // 1. Unit guards on selectHomogeneousLoyaltyTiers and buildEffectiveTierSql.
    const mixedTierRows = [
      { id: null, code: 'member', name: 'Member', minSpend: '0', currency: 'VND', windowMode: 'rolling_12m' as const, accentColor: 'slate' as const, position: 0, priceListId: null, priceListName: null },
      { id: null, code: 'silver', name: 'Silver', minSpend: '5000000', currency: 'VND', windowMode: 'rolling_12m' as const, accentColor: 'sky' as const, position: 1, priceListId: null, priceListName: null },
      { id: null, code: 'usd_vip', name: 'USD VIP', minSpend: '2000', currency: 'USD', windowMode: 'rolling_12m' as const, accentColor: 'violet' as const, position: 2, priceListId: null, priceListName: null },
    ];
    expect(selectHomogeneousLoyaltyTiers(mixedTierRows, 'VND').rows.map((r) => r.code)).toEqual(['member', 'silver']);
    // Base-less USD slice (missing 0-spend tier) must NOT be chosen lest 0-spend buyers become VIP.
    expect(selectHomogeneousLoyaltyTiers(mixedTierRows, 'USD')).toEqual({
      currency: 'VND',
      rows: mixedTierRows.slice(0, 2),
    });
    expect(selectHomogeneousLoyaltyTiers(mixedTierRows, 'EUR')).toEqual({
      currency: 'VND',
      rows: mixedTierRows.slice(0, 2),
    });
    expect(() => selectHomogeneousLoyaltyTiers([mixedTierRows[2]!], 'USD')).toThrow(/0-spend base tier/);
    expect(() => buildEffectiveTierSql(mixedTierRows, sql`0`, sql`NULL`)).toThrow(/mixed loyalty tier currencies/);
    expect(() => buildEffectiveTierSql(mixedTierRows.slice(0, 2), sql`0`, sql`NULL`, 'USD')).toThrow(/no loyalty tiers match currency USD/);
    expect(() => buildEffectiveTierSql([mixedTierRows[2]!], sql`0`, sql`NULL`, 'USD')).toThrow(/0-spend base tier/);

    // 2. Rolling 12m wake recheck on crm.wake.loyalty:
    // - expiredBuyer: upgraded to gold via an order that then aged past 365 days -> MUST NOT emit upgraded wake.
    // - liveBuyer: upgraded to vip via a recent order -> MUST emit upgraded wake with live LTV.
    // - overrideBuyer: manual VIP override with zero spend -> MUST still emit upgraded wake.
    // - staleCurrencyBuyer: stale party_loyalty.currency = 'USD' on a VND org -> MUST NOT emit upgraded wake.
    const { partyId: expiredBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Expired Rolling Buyer', email: 'expired-12499@loyalty-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: liveBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Live Rolling Buyer', email: 'live-12499@loyalty-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: overrideBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Override VIP Buyer', email: 'override-12499@loyalty-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: staleCurrencyBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Stale Currency Buyer', email: 'stale-curr-12499@loyalty-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: repeatSilverBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Repeat Silver Buyer', email: 'repeat-silver-12499@loyalty-flows.test' },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const expiredOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: expiredBuyer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Old Gold order', unit: 'gói', quantity: '1', unitPrice: '25000000', vatRate: '0%' }],
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: liveBuyer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Live VIP order', unit: 'gói', quantity: '1', unitPrice: '55000000', vatRate: '0%' }],
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<PartyLoyaltySummary>(
      'crm.loyalty.override.set',
      { partyId: overrideBuyer, tierCode: 'vip', reason: 'Strategic account' },
      { actor: asUser(org.admin), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: staleCurrencyBuyer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Recent Gold order', unit: 'gói', quantity: '1', unitPrice: '22000000', vatRate: '0%' }],
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    // Repeat silver buyer: 2 confirmed orders totaling 6M VND (silver + repeatBuyer=true).
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: repeatSilverBuyer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Silver order 1', unit: 'gói', quantity: '1', unitPrice: '3000000', vatRate: '0%' }],
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: repeatSilverBuyer,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Silver order 2', unit: 'gói', quantity: '1', unitPrice: '3000000', vatRate: '0%' }],
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Backdate expiredBuyer's order past 365 days (while keeping tier_upgraded_at recent) and mark staleCurrencyBuyer's cached row as USD.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.sales_order SET confirmed_at = now() - interval '400 days' WHERE org_id = $1 AND id = $2`,
        [org.orgId, expiredOrder.id],
      );
      await c.query(
        `UPDATE ludy_crm.party_loyalty SET currency = 'USD' WHERE org_id = $1 AND party_id = $2`,
        [org.orgId, staleCurrencyBuyer],
      );
    });

    const wake = await rt.query<EngageWakeCrmLoyalty>(
      'crm.wake.loyalty',
      { offset: 0 },
      { actor: mcpActor, orgId: org.orgId },
    );
    const wokenIds = wake.upgraded.map((u) => u.partyId);
    expect(wokenIds).toContain(liveBuyer);
    expect(wokenIds).toContain(overrideBuyer);
    expect(wokenIds).not.toContain(expiredBuyer);
    expect(wokenIds).not.toContain(staleCurrencyBuyer);

    // loadPartyLoyaltySummary (shared by Dy suggest_message_source and MCP loyalty_status) also clears stale tierUpgradedAt.
    const expiredSummary = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: expiredBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(expiredSummary.tierUpgradedAt).toBeNull();
    const staleCurrencySummary = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: staleCurrencyBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(staleCurrencySummary.tierUpgradedAt).toBeNull();

    // 3. Uy campaign suggest honors matchMode: 'any' vs 'all' and returns matchMode for draft wording.
    const allMatch = await rt.query<LoyaltyCampaignSuggestSource>(
      'crm.loyalty.suggest_campaign_source',
      { loyaltyTiers: ['vip'], repeatBuyer: true, matchMode: 'all' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    const anyMatch = await rt.query<LoyaltyCampaignSuggestSource>(
      'crm.loyalty.suggest_campaign_source',
      { loyaltyTiers: ['vip'], repeatBuyer: true, matchMode: 'any' },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(allMatch.matchedCount).toBe(0);
    expect(allMatch.matchMode).toBe('all');
    // liveBuyer (vip, 1 order) + overrideBuyer (vip, 0 orders) + repeatSilverBuyer (silver, 2 orders) = 3.
    expect(anyMatch.matchedCount).toBe(3);
    expect(anyMatch.matchMode).toBe('any');
    // Only staleCurrencyBuyer (22M, recent) qualifies for gold; expiredBuyer (25M, 400 days ago) is excluded by DB-side rolling_12m cutoff (#14339).
    const goldMatch = await rt.query<LoyaltyCampaignSuggestSource>(
      'crm.loyalty.suggest_campaign_source',
      { loyaltyTiers: ['gold'] },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(goldMatch.matchedCount).toBe(1);

    // 4. Org base_currency change re-evaluation: stale VND tiers stay consistent in VND while base_currency shifts to USD;
    //    mixed-currency USD orders are ignored until owner re-saves tiers in USD, which clears stale VND tier_upgraded_at.
    const issuerEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1',
        [org.orgId],
      );
      return r.rows[0]!.id;
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, subtotal, vat_amount, total, confirmed_at, created_by, currency
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'DH-USD-12499', now()::date, 'confirmed',
           'Mixed USD Buyer', 5000, 0, 5000, now(), $4::uuid, 'USD'
         )`,
        [org.orgId, repeatSilverBuyer, issuerEntityId, org.owner],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`, [org.orgId]);
    });

    const tiersWhileVnd = await rt.query<LoyaltyTierListResult>(
      'crm.loyalty.tiers.list',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(tiersWhileVnd.currency).toBe('VND');
    const summaryWhileVnd = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: repeatSilverBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    // USD 5,000 order is NOT summed into VND LTV (6,000,000 VND).
    expect(summaryWhileVnd.currency).toBe('VND');
    expect(summaryWhileVnd.ltvTotal).toBe('6000000');

    // Saving tiers re-aligns currency to USD and recomputes from USD orders only, clearing stale VND upgrade timestamps.
    const savedUsd = await rt.execute<LoyaltyTierListResult>(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Silver', minSpend: '200', accentColor: 'sky' },
          { code: 'gold', name: 'Gold', minSpend: '800', accentColor: 'amber' },
          { code: 'vip', name: 'VIP', minSpend: '2000', accentColor: 'violet' },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(savedUsd.currency).toBe('USD');
    const summaryAfterUsd = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: repeatSilverBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(summaryAfterUsd.currency).toBe('USD');
    expect(summaryAfterUsd.ltvTotal).toBe('5000');
    expect(summaryAfterUsd.tierCode).toBe('vip');
    const liveAfterUsd = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: liveBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(liveAfterUsd.currency).toBe('USD');
    expect(liveAfterUsd.ltvTotal).toBe('0');
    expect(liveAfterUsd.tierCode).toBe('member');
    expect(liveAfterUsd.tierUpgradedAt).toBeNull();
    const overrideAfterUsd = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: overrideBuyer },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(overrideAfterUsd.currency).toBe('USD');
    expect(overrideAfterUsd.tierCode).toBe('vip');
    expect(overrideAfterUsd.tierUpgradedAt).toBeNull();

    // Mixed-currency saved tiers are refused on save (prevents silently deleting hidden foreign-currency rows).
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.loyalty_tier (
           org_id, id, code, name, min_spend, currency, window_mode, accent_color, position
         ) VALUES ($1::uuid, $2::uuid, 'legacy_eur', 'Legacy EUR', 1000, 'EUR', 'rolling_12m', 'rose', 99)`,
        [org.orgId, randomUUID()],
      ),
    );
    await expect(
      rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate' },
            { code: 'vip', name: 'VIP', minSpend: '2000', accentColor: 'violet' },
          ],
        },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});
