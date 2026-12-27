// SPDX-License-Identifier: AGPL-3.0-only
// Query-plan and functional-parity DB tests for #12652:
// - Verifies `buildCanonicalPartyClustersQuery` uses `party_pkey` + `party_duplicate_of_idx` (no Seq Scan on `party`).
// - Verifies `buildCompactLoyaltyQuery` for a page of 50 contacts uses `sales_order_party_idx` under real `ludy_app`
//   RLS context with natural cost-based planning (`enable_seqscan` left ON) on a large seeded `sales_order` table.
// - Verifies exact parity of totals/tiers for merged duplicates (`duplicate_of`), cancelled orders, the rolling
//   12-month window vs `lifetime` mode, manual VIP tiers, loyalty-linked price lists, and merged service packs.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  Contact,
  ContactPage,
  CustomerServicePackView,
  LoyaltyTierListResult,
  PartyLoyaltySummary,
  PriceListDetail,
  PriceListResolveForPartyResult,
  SalesOrderPage,
  ServicePackListResult,
  ServicePackTemplateView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  buildCanonicalPartyClustersQuery,
  buildCompactLoyaltyQuery,
  crmCommands,
  crmQueries,
  type PartyClusterMember,
} from '@ludy/mod-crm';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface ExplainNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: ExplainNode[];
}

interface ExplainEntry {
  Plan: ExplainNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}

function collectPlanNodes(root: ExplainNode): ExplainNode[] {
  const nodes: ExplainNode[] = [];
  const walk = (node: ExplainNode) => {
    nodes.push(node);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(root);
  return nodes;
}

suite('CRM Loyalty Cluster Index & Query Plan (#12652)', () => {
  const dbName = `ludy_test_crm_loyalty_perf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function explainAsApp(
    userId: string,
    orgId: string,
    sqlText: string,
    params: readonly unknown[],
  ): Promise<ExplainEntry> {
    const c = await pool!.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const roleRow = (
        await c.query<{ cur: string; sess: string; rls: string; seqscan: string }>(
          "SELECT current_user AS cur, session_user AS sess, pg_catalog.current_setting('row_security') AS rls, pg_catalog.current_setting('enable_seqscan') AS seqscan",
        )
      ).rows[0];
      expect(roleRow).toEqual({ cur: 'ludy_app', sess: 'ludy_app', rls: 'on', seqscan: 'on' });
      const res = await c.query<{ 'QUERY PLAN': ExplainEntry[] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sqlText}`,
        [...params],
      );
      const entry = res.rows[0]?.['QUERY PLAN']?.[0];
      expect(entry).toBeDefined();
      return entry!;
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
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

  it('uses sales_order_party_idx for a page of 50 contacts and preserves exact totals across duplicates, cancellations, rolling 12m, lifetime, and manual tiers', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'crm-loyalty-perf-12652',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@loyalty-perf.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Shop Perf Loyalty');

    // Look up the default legal entity created with the org.
    const issuerEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1',
        [orgId],
      );
      return r.rows[0]!.id;
    });

    // Seed 3,000 background contacts and 6,000 confirmed background orders (~2 per contact) in bulk,
    // plus 50 page contacts with known order patterns (including merged duplicates, >365d orders, and cancelled orders).
    const now = new Date();
    const recentAt = new Date(now.getTime() - 30 * 86_400_000);
    const oldAt = new Date(now.getTime() - 420 * 86_400_000);

    const seeded = await admin(async (c) => {
      // 1. Insert 5,000 background parties created earlier so the 50 target contacts appear on page 1 when sorted by created DESC.
      const bgPartiesRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, created_at, updated_at)
         SELECT
           $1::uuid,
           'person',
           'BG Customer ' || g,
           'bg-' || g || '@loyalty-perf.test',
           $2::timestamptz + (g * interval '1 second'),
           $2::timestamptz + (g * interval '1 second')
         FROM pg_catalog.generate_series(1, 5000) AS g
         RETURNING id`,
        [orgId, new Date(now.getTime() - 600 * 86_400_000)],
      );
      const bgIds = bgPartiesRes.rows.map((r) => r.id);

      // 2. Insert 10,000 background confirmed orders (2 per background party) with realistic buyer_address width.
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, buyer_address, subtotal, vat_amount, total,
           confirmed_at, created_by, currency
         )
         SELECT
           $1::uuid,
           p.id,
           $2::uuid,
           'DH-BG-' || pg_catalog.lpad(((p.ord - 1) * 2 + k)::text, 6, '0'),
           ($4::timestamptz)::date,
           'confirmed',
           'BG Buyer ' || p.ord,
           '123 Nguyen Trai, Phuong Ben Thanh, Quan 1, Thanh pho Ho Chi Minh, Viet Nam - Khu vuc giao hang so ' || p.ord,
           1000000::numeric(20,4),
           0::numeric(20,4),
           1000000::numeric(20,4),
           $4::timestamptz,
           $3::uuid,
           'VND'
         FROM unnest($5::uuid[]) WITH ORDINALITY AS p(id, ord)
         CROSS JOIN pg_catalog.generate_series(1, 2) AS k`,
        [orgId, issuerEntityId, owner, recentAt, bgIds],
      );

      // 3. Insert 50 target page contacts (newest created_at so contactList(limit: 50) returns them on page 1).
      const pagePartiesRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, created_at, updated_at)
         SELECT
           $1::uuid,
           'person',
           'Page Contact ' || pg_catalog.lpad(g::text, 2, '0'),
           'page-' || g || '@loyalty-perf.test',
           $2::timestamptz + (g * interval '1 second'),
           $2::timestamptz + (g * interval '1 second')
         FROM pg_catalog.generate_series(1, 50) AS g
         RETURNING id`,
        [orgId, new Date(now.getTime() - 10 * 86_400_000)],
      );
      const pageIds = pagePartiesRes.rows.map((r) => r.id);

      // Give 48 of the page contacts 1 recent confirmed order (6,000,000 VND -> default silver).
      // Reserve index 0 for the complex merged-duplicate + rolling-12m + cancelled test case,
      // and index 1 for the manual VIP override test case.
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, buyer_address, subtotal, vat_amount, total,
           confirmed_at, created_by, currency
         )
         SELECT
           $1::uuid,
           p.id,
           $2::uuid,
           'DH-PG-' || pg_catalog.lpad(p.ord::text, 4, '0'),
           ($4::timestamptz)::date,
           'confirmed',
           'Page Buyer ' || p.ord,
           '456 Le Loi, Phuong Ben Nghe, Quan 1, Thanh pho Ho Chi Minh, Viet Nam - Don hang trang 1 so ' || p.ord,
           6000000::numeric(20,4),
           0::numeric(20,4),
           6000000::numeric(20,4),
           $4::timestamptz,
           $3::uuid,
           'VND'
         FROM unnest($5::uuid[]) WITH ORDINALITY AS p(id, ord)`,
        [orgId, issuerEntityId, owner, recentAt, pageIds.slice(2)],
      );

      // Complex cluster on keeper = pageIds[0]: two duplicates dup1 & dup2 pointing at keeper.
      const keeperId = pageIds[0]!;
      const manualVipId = pageIds[1]!;
      const dupRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, duplicate_of, created_at, updated_at)
         VALUES
           ($1::uuid, 'person', 'Merged Dup 1', 'dup1@loyalty-perf.test', $2::uuid, $3::timestamptz, $3::timestamptz),
           ($1::uuid, 'person', 'Merged Dup 2', 'dup2@loyalty-perf.test', $2::uuid, $3::timestamptz, $3::timestamptz)
         RETURNING id`,
        [orgId, keeperId, recentAt],
      );
      const dup1Id = dupRes.rows[0]!.id;
      const dup2Id = dupRes.rows[1]!.id;

      // Orders across keeper + dup1 + dup2:
      // - keeper: 10,000,000 VND recent (in rolling_12m & lifetime)
      // - dup1:   12,000,000 VND recent (in rolling_12m & lifetime) -> rolling_12m sum = 22,000,000 (gold, 2 orders)
      // - dup1:   15,000,000 VND CANCELLED (must be excluded from both!)
      // - dup2:   30,000,000 VND old (>365d ago) -> lifetime sum = 52,000,000 (vip, 3 orders), rolling_12m stays 22,000,000 (gold, 2 orders)
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, subtotal, vat_amount, total, confirmed_at, cancelled_at, cancel_reason, created_by, currency
         )
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'DH-CL-0001', ($6::timestamptz)::date, 'confirmed', 'Keeper Recent', 10000000, 0, 10000000, $6::timestamptz, NULL, NULL, $4::uuid, 'VND'),
           ($1::uuid, $5::uuid, $3::uuid, 'DH-CL-0002', ($6::timestamptz)::date, 'confirmed', 'Dup1 Recent', 12000000, 0, 12000000, $6::timestamptz, NULL, NULL, $4::uuid, 'VND'),
           ($1::uuid, $5::uuid, $3::uuid, 'DH-CL-0003', ($6::timestamptz)::date, 'cancelled', 'Dup1 Cancelled', 15000000, 0, 15000000, $6::timestamptz, $6::timestamptz, 'Huy don', $4::uuid, 'VND'),
           ($1::uuid, $7::uuid, $3::uuid, 'DH-CL-0004', ($8::timestamptz)::date, 'confirmed', 'Dup2 Old', 30000000, 0, 30000000, $8::timestamptz, NULL, NULL, $4::uuid, 'VND'),
           ($1::uuid, $9::uuid, $3::uuid, 'DH-CL-0005', ($6::timestamptz)::date, 'confirmed', 'Manual VIP Base', 1000000, 0, 1000000, $6::timestamptz, NULL, NULL, $4::uuid, 'VND')`,
        [orgId, keeperId, issuerEntityId, owner, dup1Id, recentAt, dup2Id, oldAt, manualVipId],
      );

      // Update planner statistics so PostgreSQL's cost-based optimizer reflects the real table sizes.
      await c.query('ANALYZE ludy_kernel.party');
      await c.query('ANALYZE ludy_crm.sales_order');
      await c.query('ANALYZE ludy_crm.party_loyalty');

      return { pageIds, keeperId, manualVipId, dup1Id, dup2Id };
    });

    // 1. EXPLAIN verification for the 50-contact page cluster resolution and compact loyalty query
    //    under real ludy_app RLS context with enable_seqscan=on.
    const windowCutoff = new Date(now.getTime() - 365 * 86_400_000);
    const clusterCompiled = buildCanonicalPartyClustersQuery(orgId, seeded.pageIds).compile(db);
    const clusterExplain = await explainAsApp(owner, orgId, clusterCompiled.sql, clusterCompiled.parameters);
    const clusterNodes = collectPlanNodes(clusterExplain.Plan);
    const partySeqScans = clusterNodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'party',
    );
    const clusterIndexes = new Set(
      clusterNodes.map((n) => n['Index Name']).filter((v): v is string => typeof v === 'string'),
    );
    expect(partySeqScans).toEqual([]);
    expect(clusterIndexes.has('party_pkey')).toBe(true);
    expect(clusterIndexes.has('party_duplicate_of_idx')).toBe(true);

    const clusterMembers: PartyClusterMember[] = [
      ...seeded.pageIds.map((id) => ({ memberId: id, canonicalId: id })),
      { memberId: seeded.dup1Id, canonicalId: seeded.keeperId },
      { memberId: seeded.dup2Id, canonicalId: seeded.keeperId },
    ];
    const compactCompiled = buildCompactLoyaltyQuery(
      orgId,
      { currency: 'VND', windowMode: 'rolling_12m' },
      seeded.pageIds,
      clusterMembers,
      windowCutoff,
    ).compile(db);
    const compactExplain = await explainAsApp(owner, orgId, compactCompiled.sql, compactCompiled.parameters);
    const compactNodes = collectPlanNodes(compactExplain.Plan);
    const salesOrderSeqScans = compactNodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'sales_order',
    );
    const compactIndexes = new Set(
      compactNodes.map((n) => n['Index Name']).filter((v): v is string => typeof v === 'string'),
    );
    expect(salesOrderSeqScans).toEqual([]);
    expect(compactIndexes.has('sales_order_party_idx')).toBe(true);

    // 2. Functional parity under zero-setup defaults (isDefault: true, rolling_12m) on page of 50 contacts.
    const defaultList = await rt.query<ContactPage>(
      'crm.contact.list',
      { limit: 50, sort: { field: 'created', dir: 'desc' } },
      { actor: asUser(owner), orgId },
    );
    expect(defaultList.items).toHaveLength(50);

    const keeperInList = defaultList.items.find((c) => c.id === seeded.keeperId);
    expect(keeperInList).toBeDefined();
    expect(keeperInList?.loyalty).toMatchObject({
      tierCode: 'gold',
      ltvTotal: '52000000',
      windowSpend: '22000000',
      orderCount: 3,
      windowOrderCount: 2,
      isRepeatBuyer: true,
      isManualOverride: false,
    });

    // Contact detail and single-party loyalty query agree with the batch page query.
    const keeperDetail = await rt.query<Contact>(
      'crm.contact.get',
      { partyId: seeded.keeperId },
      { actor: asUser(owner), orgId },
    );
    expect(keeperDetail.loyalty).toEqual(keeperInList?.loyalty);

    const keeperSummary = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: seeded.keeperId },
      { actor: asUser(owner), orgId },
    );
    expect(keeperSummary).toMatchObject({
      partyId: seeded.keeperId,
      tierCode: 'gold',
      computedTierCode: 'gold',
      ltvTotal: '52000000',
      windowSpend: '22000000',
      orderCount: 3,
      windowOrderCount: 2,
      isManualOverride: false,
      windowMode: 'rolling_12m',
    });

    // Querying via a duplicate partyId resolves to the same canonical keeper summary.
    const viaDupSummary = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: seeded.dup1Id },
      { actor: asUser(owner), orgId },
    );
    expect(viaDupSummary).toMatchObject({
      partyId: seeded.keeperId,
      tierCode: 'gold',
      ltvTotal: '52000000',
      windowSpend: '22000000',
      orderCount: 3,
      windowOrderCount: 2,
    });

    // Sales order list also returns the keeper's compact loyalty badge on its orders.
    const orderPage = await rt.query<SalesOrderPage>(
      'crm.sales_order.list',
      { partyId: seeded.keeperId, limit: 10 },
      { actor: asUser(owner), orgId },
    );
    expect(orderPage.items).toHaveLength(1);
    expect(orderPage.items[0]?.partyLoyalty).toMatchObject({
      tierCode: 'gold',
      ltvTotal: '52000000',
      windowSpend: '22000000',
      orderCount: 3,
      windowOrderCount: 2,
    });

    // 3. Manual VIP tier override preserves base LTV/spend while overriding effective tier.
    const manualSummary = await rt.execute<PartyLoyaltySummary>(
      'crm.loyalty.override.set',
      { partyId: seeded.manualVipId, tierCode: 'vip', reason: 'VIP doi tac' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(manualSummary).toMatchObject({
      tierCode: 'vip',
      computedTierCode: 'member',
      ltvTotal: '1000000',
      windowSpend: '1000000',
      orderCount: 1,
      isManualOverride: true,
    });

    const listAfterOverride = await rt.query<ContactPage>(
      'crm.contact.list',
      { limit: 50, sort: { field: 'created', dir: 'desc' } },
      { actor: asUser(owner), orgId },
    );
    const manualInList = listAfterOverride.items.find((c) => c.id === seeded.manualVipId);
    expect(manualInList).toBeDefined();
    expect(manualInList?.loyalty).toMatchObject({
      tierCode: 'vip',
      ltvTotal: '1000000',
      windowSpend: '1000000',
      orderCount: 1,
      isManualOverride: true,
    });

    // 4. Switch to `lifetime` mode with a VIP-linked price list: keeper's >365d duplicate order (30M)
    //    now qualifies, promoting keeper from gold (22M rolling) to vip (52M lifetime) and unlocking VIP price list.
    const vipPriceList = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'VIP_LIFE', name: 'Bang gia VIP', currency: 'VND', defaultDiscountPercent: '10' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const savedTiers = await rt.execute<LoyaltyTierListResult>(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'lifetime',
        tiers: [
          { code: 'member', name: 'Thanh vien', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Bac', minSpend: '5000000', accentColor: 'sky' },
          { code: 'gold', name: 'Vang', minSpend: '20000000', accentColor: 'amber' },
          { code: 'vip', name: 'VIP', minSpend: '50000000', accentColor: 'violet', priceListId: vipPriceList.id },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(savedTiers.windowMode).toBe('lifetime');

    const recomputed = await rt.execute<{ recomputedCount: number }>(
      'crm.loyalty.recompute',
      { partyId: seeded.keeperId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(recomputed.recomputedCount).toBe(1);

    const keeperLifetime = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: seeded.keeperId },
      { actor: asUser(owner), orgId },
    );
    expect(keeperLifetime).toMatchObject({
      tierCode: 'vip',
      computedTierCode: 'vip',
      ltvTotal: '52000000',
      windowSpend: '52000000',
      orderCount: 3,
      windowOrderCount: 3,
      windowMode: 'lifetime',
    });

    // Price list resolution uses the cluster-indexed spend lookup (price-lists.ts) and unlocks VIP_LIFE.
    const resolvedPrice = await rt.query<PriceListResolveForPartyResult>(
      'crm.price_list.resolve_for_party',
      {
        partyId: seeded.keeperId,
        currency: 'VND',
        lines: [{ description: 'Dich vu cham soc', quantity: '1', baseUnitPrice: '1000000' }],
      },
      { actor: asUser(owner), orgId },
    );
    expect(resolvedPrice.activePriceList.source).toBe('loyalty_tier_price_list');
    expect(resolvedPrice.activePriceList.priceListId).toBe(vipPriceList.id);
    expect(resolvedPrice.resolvedLines[0]?.resolvedUnitPrice).toBe('900000');

    // 5. Service pack list resolves packs granted on a party before it was merged as a duplicate (service-packs.ts).
    const { partyId: preMergePackPartyId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Pre-Merge Pack Dup', email: 'pack-dup@loyalty-perf.test' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const tpl = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Goi 5 buoi', totalSessions: 5, price: '2000000', currency: 'VND', validityDays: 60 },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const granted = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: preMergePackPartyId, templateId: tpl.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: preMergePackPartyId, keepId: seeded.keeperId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const packsForKeeper = await rt.query<ServicePackListResult>(
      'crm.service_pack.list',
      { partyId: seeded.keeperId },
      { actor: asUser(owner), orgId },
    );
    expect(packsForKeeper.packs.map((p) => p.id)).toContain(granted.id);
  }, 60_000);
});
