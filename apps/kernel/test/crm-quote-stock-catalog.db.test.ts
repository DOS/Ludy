// SPDX-License-Identifier: AGPL-3.0-only
// PG17 integration tests for CRM Quote Editor live Finance stock catalog picker & stock-linked Dy suggest_source (#11934):
//   - crm.quote.stock_catalog with Finance enabled: active items only, search + SQL wildcard escaping, pagination,
//     live onHand, currency-aware lastSoldPrice, strictly selling-side fields (zero cost/COGS/margin/supplier/stockAccount),
//     cross-org RLS isolation, viewer read access, zero audit rows.
//   - crm.quote.stock_catalog with Finance disabled (uninstalled deployment OR per-org app toggle): graceful empty fallback.
//   - Quote save -> send -> accept -> sales_order.handoff preserves stock_item_id end-to-end.
//   - crm.quote.suggest_source attaches active Finance stockItems (selling-side only) and earlier[].stockItemId when Finance is on.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zQuoteStockCatalogResult,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
  type QuoteStockCatalogResult,
  type SalesOrderHandoff,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type QuoteSuggestSource } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const FORBIDDEN_COST_KEYS = [
  'unitCost',
  'unit_cost',
  'cost',
  'costPrice',
  'purchasePrice',
  'cogs',
  'margin',
  'supplier',
  'supplierId',
  'stockAccount',
  'stock_account',
  'moves',
  'legalEntityId',
];

suite('crm.quote.stock_catalog & stock-linked suggest_source on PostgreSQL (#11934)', () => {
  const dbName = `ludy_test_crm_quote_stock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function adminQuery<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  }

  const person = (tag: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@quote-stock.test`,
      name: `Person ${tag}`,
    });

  async function seedOrg(name: string) {
    const owner = await person('owner');
    const { orgId } = await createOrg(rtFull, asUser(owner), name);
    const member = await person('member');
    const viewer = await person('viewer');
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    const exec = <T>(userId: string, command: string, input: unknown) =>
      rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });
    const query = <T>(userId: string, queryName: string, input: unknown) =>
      rtFull.query<T>(queryName, input, { actor: asUser(userId), orgId });
    const party = async (partyName: string) =>
      (
        await adminQuery<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id",
          [orgId, partyName],
        )
      )[0]!.id;
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    return { orgId, owner, member, viewer, exec, query, party };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'crm', 'finance'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedFull }), ...crmCommands, ...financeCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...crmQueries,
        ...financeQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'crm'] as const;
    rtNoFinance = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoFinance }), ...crmCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoFinance, deployment: shippedNoFinance, entitlements: async () => ['full'] },
        }),
        ...crmQueries,
      ],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists active Finance stock items with live onHand, currency-aware lastSoldPrice, zero cost leakage, search, pagination, and RLS isolation', async () => {
    const orgA = await seedOrg('Org Stock A');
    const orgB = await seedOrg('Org Stock B');

    const item1 = await orgA.exec<{ id: string }>(orgA.owner, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'BANH-01',
      name: 'Bánh trung thu 100%',
      unit: 'hộp',
      stockAccount: '156',
      trade: 'goods',
    });
    const item2 = await orgA.exec<{ id: string }>(orgA.owner, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'TRA-02',
      name: 'Trà sen cao cấp',
      unit: 'hộp',
      stockAccount: '156',
      trade: 'goods',
    });
    const inactiveItem = await orgA.exec<{ id: string }>(orgA.owner, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'OLD-99',
      name: 'Hàng ngừng bán',
      unit: 'cái',
      stockAccount: '156',
      trade: 'goods',
    });
    await adminQuery('UPDATE ludy_finance.stock_item SET active = false WHERE org_id = $1 AND id = $2', [
      orgA.orgId,
      inactiveItem.id,
    ]);

    // Seed stock moves (+12, -4 => onHand = 8) and closed period cost (unit_cost = 65000 must NEVER leak).
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type)
       VALUES ($1, $2, '2026-10-01', '12', 'manual'), ($1, $2, '2026-10-02', '-4', 'manual')`,
      [orgA.orgId, item1.id],
    );
    const entity = (
      await adminQuery<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgA.orgId],
      )
    )[0]!;
    const period = (
      await adminQuery<{ id: string }>(
        "INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, '2026-10-01', 0) RETURNING id",
        [orgA.orgId, entity.id],
      )
    )[0]!;
    await adminQuery(
      `INSERT INTO ludy_finance.stock_period_item
        (org_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
       VALUES ($1, $2, $3, 0, 0, 8, 520000, 0, 0, 8, 520000, 65000)`,
      [orgA.orgId, period.id, item1.id],
    );

    // Seed CRM quotes for lastSoldPrice: VND quote for partyA (120000), and USD quote for partyB (8.50).
    const partyA = await orgA.party('Công ty Hoa Mai');
    const partyB = await orgA.party('Northwind LLC');
    const dealA = await orgA.exec<Deal>(orgA.member, 'crm.deal.create', {
      partyId: partyA,
      title: 'Đơn bánh A',
      amount: '1200000',
      expectedClose: '2026-12-31',
    });
    const dealB = await orgA.exec<Deal>(orgA.member, 'crm.deal.create', {
      partyId: partyB,
      title: 'Export Order',
      amount: '85',
      expectedClose: '2026-12-31',
    });

    const draftVnd = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    const savedVnd = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', {
      quoteId: draftVnd.id,
      version: draftVnd.version,
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Bánh trung thu 100%',
          unit: 'hộp',
          quantity: '10',
          unitPrice: '120000',
          vatRate: '8%',
          stockItemId: item1.id,
        },
      ],
    });
    await orgA.exec<QuoteSent>(orgA.member, 'crm.quote.send', {
      quoteId: savedVnd.id,
      version: savedVnd.version,
      via: 'link',
    });
    // Unsent draft with a different price must NOT override sent/accepted last-quoted price.
    const unsentDraft = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    await orgA.exec<Quote>(orgA.member, 'crm.quote.save', {
      quoteId: unsentDraft.id,
      version: unsentDraft.version,
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Bánh trung thu 100%',
          unit: 'hộp',
          quantity: '1',
          unitPrice: '999999',
          vatRate: '8%',
          stockItemId: item1.id,
        },
      ],
    });
    const draftUsd = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', { dealId: dealB.id, lines: [] });
    const savedUsd = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', {
      quoteId: draftUsd.id,
      version: draftUsd.version,
      currency: 'USD',
      lines: [
        {
          kind: 'item',
          description: 'Bánh trung thu 100%',
          unit: 'hộp',
          quantity: '10',
          unitPrice: '8.5',
          vatRate: '0%',
          stockItemId: item1.id,
        },
      ],
    });
    await orgA.exec<QuoteSent>(orgA.member, 'crm.quote.send', {
      quoteId: savedUsd.id,
      version: savedUsd.version,
      via: 'link',
    });

    // Query as viewer in VND for partyA: returns only active items, matching VND price, live onHand=8, zero cost keys.
    const vndCatalog = await orgA.query<QuoteStockCatalogResult>(orgA.viewer, 'crm.quote.stock_catalog', {
      partyId: partyA,
      currency: 'VND',
    });
    expect(zQuoteStockCatalogResult.parse(vndCatalog)).toEqual(vndCatalog);
    expect(vndCatalog.financeEnabled).toBe(true);
    expect(vndCatalog.items.map((i) => i.sku)).toEqual(['BANH-01', 'TRA-02']);
    const banh = vndCatalog.items.find((i) => i.id === item1.id)!;
    expect(banh).toEqual({
      id: item1.id,
      sku: 'BANH-01',
      name: 'Bánh trung thu 100%',
      unit: 'hộp',
      onHand: '8',
      lastSoldPrice: '120000',
      currency: 'VND',
      provisional: true,
    });
    for (const forbidden of FORBIDDEN_COST_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(banh, forbidden)).toBe(false);
    }
    expect(JSON.stringify(vndCatalog)).not.toContain('65000');

    // Query in USD: prefers the USD last-sold price (8.5 USD).
    const usdCatalog = await orgA.query<QuoteStockCatalogResult>(orgA.member, 'crm.quote.stock_catalog', {
      partyId: partyA,
      currency: 'USD',
    });
    expect(usdCatalog.items.find((i) => i.id === item1.id)).toMatchObject({
      lastSoldPrice: '8.5',
      currency: 'USD',
    });

    // Query in EUR (no EUR quote exists): returns partyA's VND price with currency='VND' so UI detects currency mismatch.
    const eurCatalog = await orgA.query<QuoteStockCatalogResult>(orgA.member, 'crm.quote.stock_catalog', {
      partyId: partyA,
      currency: 'EUR',
    });
    expect(eurCatalog.items.find((i) => i.id === item1.id)).toMatchObject({
      lastSoldPrice: '120000',
      currency: 'VND',
    });

    // Wildcard search ("100%") matches only "Bánh trung thu 100%", not "Trà sen cao cấp", and pagination works.
    const searched = await orgA.query<QuoteStockCatalogResult>(orgA.member, 'crm.quote.stock_catalog', {
      search: '100%',
    });
    expect(searched.items.map((i) => i.sku)).toEqual(['BANH-01']);

    const page1 = await orgA.query<QuoteStockCatalogResult>(orgA.member, 'crm.quote.stock_catalog', {
      limit: 1,
      offset: 0,
    });
    expect(page1.items.map((i) => i.sku)).toEqual(['BANH-01']);
    expect(page1.hasMore).toBe(true);
    const page2 = await orgA.query<QuoteStockCatalogResult>(orgA.member, 'crm.quote.stock_catalog', {
      limit: 1,
      offset: 1,
    });
    expect(page2.items.map((i) => i.sku)).toEqual(['TRA-02']);
    expect(page2.hasMore).toBe(false);

    // Cross-org RLS isolation: orgB sees zero items from orgA.
    const orgBCatalog = await orgB.query<QuoteStockCatalogResult>(orgB.owner, 'crm.quote.stock_catalog', {});
    expect(orgBCatalog.financeEnabled).toBe(true);
    expect(orgBCatalog.items).toEqual([]);

    // Zero audit rows written for read-only catalog lookup.
    const audits = await adminQuery(
      "SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.quote.stock_catalog'",
      [orgA.orgId],
    );
    expect(audits).toEqual([]);

    // Quote save -> send -> accept -> sales_order.handoff preserves stock_item_id end-to-end.
    const freshDraft = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    const saved = await orgA.exec<Quote>(orgA.member, 'crm.quote.save', {
      quoteId: freshDraft.id,
      version: freshDraft.version,
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Bánh trung thu 100%',
          unit: 'hộp',
          quantity: '2',
          unitPrice: '120000',
          vatRate: '8%',
          stockItemId: item1.id,
        },
      ],
    });
    expect(saved.lines[0]?.stockItemId).toBe(item1.id);
    const sent = await orgA.exec<QuoteSent>(orgA.member, 'crm.quote.send', {
      quoteId: saved.id,
      version: saved.version,
      via: 'link',
    });
    const accepted = await orgA.exec<QuoteDecided>(orgA.member, 'crm.quote.accept', {
      quoteId: sent.quote.id,
      version: sent.quote.version,
    });
    expect(accepted.orderId).toBeTruthy();
    const handoff = await orgA.query<SalesOrderHandoff>(orgA.member, 'crm.sales_order.handoff', {
      orderId: accepted.orderId!,
    });
    expect(handoff.lines[0]?.stockItemId).toBe(item1.id);

    // crm.quote.suggest_source includes bounded active stockItems (selling-side only) and earlier[].stockItemId.
    const source = await orgA.query<QuoteSuggestSource>(orgA.owner, 'crm.quote.suggest_source', { dealId: dealA.id });
    expect(source.stockItems).toEqual([
      { id: item1.id, sku: 'BANH-01', name: 'Bánh trung thu 100%', unit: 'hộp', onHand: '8' },
      { id: item2.id, sku: 'TRA-02', name: 'Trà sen cao cấp', unit: 'hộp', onHand: '0' },
    ]);
    expect(source.earlier[0]?.stockItemId).toBe(item1.id);
    for (const s of source.stockItems ?? []) {
      for (const forbidden of FORBIDDEN_COST_KEYS) {
        expect(Object.prototype.hasOwnProperty.call(s, forbidden)).toBe(false);
      }
    }
  });

  it('degrades gracefully when Finance is uninstalled or toggled off for the org', async () => {
    const org = await seedOrg('Org Finance Off');
    const party = await org.party('Khách hàng B');
    const deal = await org.exec<Deal>(org.member, 'crm.deal.create', {
      partyId: party,
      title: 'Deal No Finance',
      amount: '500000',
      expectedClose: '2026-12-31',
    });

    // 1. Deployment without Finance installed.
    const noMod = await rtNoFinance.query<QuoteStockCatalogResult>(
      'crm.quote.stock_catalog',
      {},
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(noMod).toEqual({
      financeEnabled: false,
      orgBaseCurrency: 'VND',
      items: [],
      hasMore: false,
    });

    const sourceNoMod = await rtNoFinance.query<QuoteSuggestSource>(
      'crm.quote.suggest_source',
      { dealId: deal.id },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(sourceNoMod.stockItems).toBeUndefined();

    // 2. Per-org Finance switch turned off.
    await org.exec(org.owner, 'kernel.org.set_app', { module: 'finance', enabled: false });
    const appOff = await org.query<QuoteStockCatalogResult>(org.member, 'crm.quote.stock_catalog', {});
    expect(appOff).toEqual({
      financeEnabled: false,
      orgBaseCurrency: 'VND',
      items: [],
      hasMore: false,
    });

    const sourceAppOff = await org.query<QuoteSuggestSource>(org.member, 'crm.quote.suggest_source', {
      dealId: deal.id,
    });
    expect(sourceAppOff.stockItems).toBeUndefined();
  });

  it('ignores mismatched-unit lastSoldPrice, scopes suggest_source by quoteId issuer entity, and guards Finance handoff unit mismatch', async () => {
    const org = await seedOrg('Org Unit & Entity Guard');
    const party = await org.party('Khách hàng C');
    const dealA = await org.exec<Deal>(org.member, 'crm.deal.create', {
      partyId: party,
      title: 'Deal Main Entity',
      amount: '1000000',
      expectedClose: '2026-12-31',
    });
    const dealB = await org.exec<Deal>(org.member, 'crm.deal.create', {
      partyId: party,
      title: 'Deal Other',
      amount: '500000',
      expectedClose: '2026-12-31',
    });

    // Main entity item in 'chai'
    const mainItem = await org.exec<{ id: string }>(org.owner, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'NUOC-01',
      name: 'Nước suối 500ml',
      unit: 'chai',
      stockAccount: '156',
      trade: 'goods',
    });

    // Second (non-default) legal entity with its own stock item
    const branchRows = await adminQuery<{ id: string }>(
      "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by) VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', false, $2) RETURNING id",
      [org.orgId, org.owner],
    );
    const branchEntityId = branchRows[0]!.id;
    const branchItem = await org.exec<{ id: string }>(org.owner, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: branchEntityId,
      code: 'DN-01',
      name: 'Đặc sản Đà Nẵng',
      unit: 'hộp',
      stockAccount: '156',
      trade: 'goods',
    });

    // Older sent quote with matching unit 'chai' at 10000, newer sent quote with mismatched unit 'thùng' at 240000.
    const oldDraft = await org.exec<Quote>(org.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    const oldSaved = await org.exec<Quote>(org.member, 'crm.quote.save', {
      quoteId: oldDraft.id,
      version: oldDraft.version,
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Nước suối 500ml',
          unit: 'chai',
          quantity: '10',
          unitPrice: '10000',
          vatRate: '8%',
          stockItemId: mainItem.id,
        },
      ],
    });
    await org.exec<QuoteSent>(org.member, 'crm.quote.send', {
      quoteId: oldSaved.id,
      version: oldSaved.version,
      via: 'link',
    });
    const wrongUnitDraft = await org.exec<Quote>(org.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    const wrongUnitSaved = await org.exec<Quote>(org.member, 'crm.quote.save', {
      quoteId: wrongUnitDraft.id,
      version: wrongUnitDraft.version,
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Nước suối 500ml (thùng)',
          unit: 'thùng',
          quantity: '2',
          unitPrice: '240000',
          vatRate: '8%',
          stockItemId: mainItem.id,
        },
      ],
    });
    const wrongSent = await org.exec<QuoteSent>(org.member, 'crm.quote.send', {
      quoteId: wrongUnitSaved.id,
      version: wrongUnitSaved.version,
      via: 'link',
    });

    // Catalog must skip the mismatched 'thùng' price (240000) and return the matching 'chai' price (10000).
    const catalog = await org.query<QuoteStockCatalogResult>(org.member, 'crm.quote.stock_catalog', {
      partyId: party,
      currency: 'VND',
    });
    expect(catalog.items.find((i) => i.id === mainItem.id)).toMatchObject({
      unit: 'chai',
      lastSoldPrice: '10000',
      currency: 'VND',
    });

    // Finance stock handoff must refuse factor-1 delivery when the order line unit ('thùng') differs from item unit ('chai').
    const wrongAccepted = await org.exec<QuoteDecided>(org.member, 'crm.quote.accept', {
      quoteId: wrongSent.quote.id,
      version: wrongSent.quote.version,
    });
    const wrongHandoff = await org.query<SalesOrderHandoff>(org.member, 'crm.sales_order.handoff', {
      orderId: wrongAccepted.orderId!,
    });
    await expect(
      org.exec(org.owner, 'finance.stock.move_from_order_line', {
        handoff: wrongHandoff,
        lineNo: 1,
        date: vietnamToday(new Date()),
      }),
    ).rejects.toMatchObject({ code: 'STOCK_ORDER_LINE_NO_ITEM' });

    // Quote issued by the branch legal entity: crm.quote.suggest_source with quoteId returns the branch entity's stock.
    const branchDraft = await org.exec<Quote>(org.member, 'crm.quote.save', { dealId: dealA.id, lines: [] });
    await adminQuery('UPDATE ludy_crm.quote SET issuer_entity_id = $1 WHERE org_id = $2 AND id = $3', [
      branchEntityId,
      org.orgId,
      branchDraft.id,
    ]);
    const branchSource = await org.query<QuoteSuggestSource>(org.member, 'crm.quote.suggest_source', {
      dealId: dealA.id,
      quoteId: branchDraft.id,
    });
    expect(branchSource.stockItems).toEqual([
      { id: branchItem.id, sku: 'DN-01', name: 'Đặc sản Đà Nẵng', unit: 'hộp', onHand: '0' },
    ]);

    // Cross-deal quoteId is rejected with QUOTE_NOT_FOUND.
    await expect(
      org.query(org.member, 'crm.quote.suggest_source', {
        dealId: dealB.id,
        quoteId: branchDraft.id,
      }),
    ).rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND' });
  });
});
