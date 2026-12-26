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
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ContactPage,
  CrmSegmentLoyaltyPartiesResult,
  EmailAudiencePreviewCountResult,
  LoyaltyTierListResult,
  PartyLoyaltySummary,
  SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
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
});
