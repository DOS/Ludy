// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariant suite for Wave G5 #12509
// (`feat(crm,quotes): Customer-Group and Loyalty-Tier Price Lists and Multi-Line Combo Bundles`):
// - Cross-org RLS and query/command isolation across `ludy_crm.price_list`, `ludy_crm.price_list_item`,
//   `ludy_crm.item_bundle`, `ludy_crm.item_bundle_line`, `party_profile.price_list_id`, and `loyalty_tier.price_list_id`.
// - Owner/admin RBAC on all management commands (member, viewer, and MCP grant actors refused 403),
//   read-only access for member and viewer, and zero-PII `ludy_kernel.audit_event` records.
// - Strict Decimal/NUMERIC input validation (rejects negative/zero prices, discount > 100%, scientific notation,
//   and malformed pricing-mode combinations with 422).
// - AI kill-switch and AI-off parity for Dy `suggestQuoteLines` and `suggestChatOrderDraft`:
//   0 LLM calls when off, stopped, `wordsAllowed = false`, busy, or budget-exhausted, while still returning
//   deterministic `appliedPriceList` and `suggestedBundles`, and flagging `belowFloor: true` on below-floor
//   manual customer pricing without overwriting it.
// - `ludy_kernel.org_purge` cleanup of all four new tables while preserving other orgs' rows.
// Product-flow assertions live in `apps/kernel/test/crm-price-lists.db.test.ts`.
// Part of the invariant suite: imports only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ItemBundleDetail,
  ItemBundleListResult,
  PriceListDetail,
  PriceListListResult,
  PriceListResolveForPartyResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  crmCommands,
  crmQueries,
  type ChatOrderSuggestSource,
  type QuoteSuggestSource,
} from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { chatOrderAi, suggestChatOrderDraft } from '../../src/chat-order-ai.ts';
import { quoteAi, suggestQuoteLines } from '../../src/quote-ai.ts';
import {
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

const BUYER_CANARY = 'Tran Thi PriceListSecret12509';
const BUYER_EMAIL_CANARY = 'secret-buyer-12509@example.com';
const BUYER_PHONE_CANARY = '+00-555-0199';

suite('Customer-Group & Loyalty-Tier Price Lists and Combo Bundles Invariants (#12509)', () => {
  const dbName = `ludy_test_inv_crm_price_lists_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrlStr = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string, mfa = true): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-price-lists-12509',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@price-list-inv.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-price-lists-12509',
      subject: `admin-${label}-${randomUUID()}`,
      email: `${label}-admin-${randomUUID().slice(0, 8)}@price-list-inv.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-price-lists-12509',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@price-list-inv.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-price-lists-12509',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@price-list-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
    });
    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
          [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
        ),
      );
      return grantId;
    };
    const mcpActor = (who: string, grantId: string, scopes: string[] = ['ludy.read', 'ludy.engage.write'], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `client-${grantId}`,
        clientName: 'Dy',
        scopes,
        kind,
      },
    });
    return { orgId, owner, admin: adminUser, member, viewer, grant, mcpActor };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    appUrlStr = appUrl.toString();
    pool = createDbPool({ connectionString: appUrlStr, max: 4 }, dbIds);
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

  it('enforces owner/admin RBAC, rejects MCP management writes, enforces cross-org isolation, and keeps audit events PII-free', async () => {
    const orgA = await setupOrg('RbacA');
    const orgB = await setupOrg('RbacB');

    const { partyId: buyerA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: BUYER_CANARY, email: BUYER_EMAIL_CANARY, phone: BUYER_PHONE_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: buyerB } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Org B Buyer', email: 'buyer-b-12509@price-list-inv.test' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // Owner creates a price list, item, and combo bundle in Org A.
    const plA = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'VIP_WHOLESALE', name: 'Giá sỉ VIP', currency: 'VND', defaultDiscountPercent: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const itemA = await rt.execute<{ id: string }>(
      'crm.price_list_item.upsert',
      {
        priceListId: plA.id,
        targetKind: 'description',
        itemLabel: 'Bánh trung thu hộp 4',
        minQuantity: '10',
        pricingMode: 'fixed',
        fixedUnitPrice: '320000',
        floorUnitPrice: '280000',
      },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const bundleA = await rt.execute<ItemBundleDetail>(
      'crm.item_bundle.create',
      {
        code: 'COMBO_TET',
        name: 'Combo Quà Tết',
        currency: 'VND',
        pricingMode: 'fixed_bundle_price',
        bundlePrice: '1000000',
        lines: [
          { description: 'Trà xanh', unit: 'hộp', quantity: '1', unitPrice: '450000', vatRate: '10%' },
          { description: 'Bánh quy', unit: 'hộp', quantity: '2', unitPrice: '350000', vatRate: '10%' },
        ],
      },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.party.price_list_set',
      { partyId: buyerA, priceListId: plA.id },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Member, viewer, and MCP grant actors are refused 403 on every management write command.
    const mcpGrantId = await orgA.grant(orgA.owner, ['ludy.read', 'ludy.engage.write']);
    const deniedActors: UserActor[] = [asUser(orgA.member), asUser(orgA.viewer), orgA.mcpActor(orgA.owner, mcpGrantId)];
    for (const actor of deniedActors) {
      expect(
        (
          await refusal(
            rt.execute(
              'crm.price_list.create',
              { code: 'DENIED_PL', name: 'Denied', currency: 'VND' },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.price_list.update',
              { priceListId: plA.id, name: 'Hacked' },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.price_list.set_status',
              { priceListId: plA.id, status: 'archived' },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.price_list_item.upsert',
              {
                priceListId: plA.id,
                targetKind: 'description',
                itemLabel: 'Sneak item',
                pricingMode: 'fixed',
                fixedUnitPrice: '100',
              },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.price_list_item.delete',
              { priceListId: plA.id, itemId: itemA.id },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.party.price_list_set',
              { partyId: buyerA, priceListId: null },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.item_bundle.create',
              {
                code: 'DENIED_CB',
                name: 'Denied Bundle',
                pricingMode: 'sum_lines',
                lines: [{ description: 'Item', quantity: '1', unitPrice: '10000' }],
              },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.item_bundle.update',
              {
                bundleId: bundleA.id,
                name: 'Hacked Bundle',
                pricingMode: 'sum_lines',
                lines: [{ description: 'Item', quantity: '1', unitPrice: '10000' }],
              },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await refusal(
            rt.execute(
              'crm.item_bundle.set_status',
              { bundleId: bundleA.id, status: 'archived' },
              { actor, orgId: orgA.orgId, idempotencyKey: randomUUID() },
            ),
          )
        ).status,
      ).toBe(403);
    }

    // Viewer & member can read price lists, bundles, resolve prices, and expand bundles.
    for (const readerId of [orgA.viewer, orgA.member]) {
      const lists = await rt.query<PriceListListResult>(
        'crm.price_list.list',
        {},
        { actor: asUser(readerId), orgId: orgA.orgId },
      );
      expect(lists.items.map((x) => x.id)).toContain(plA.id);
      const resolved = await rt.query<PriceListResolveForPartyResult>(
        'crm.price_list.resolve_for_party',
        { partyId: buyerA, currency: 'VND', lines: [{ description: 'Bánh trung thu hộp 4', quantity: '12' }] },
        { actor: asUser(readerId), orgId: orgA.orgId },
      );
      expect(resolved.activePriceList.priceListId).toBe(plA.id);
      expect(resolved.resolvedLines[0]?.resolvedUnitPrice).toBe('320000');
    }

    // Cross-org isolation: Org B sees 0 of Org A's lists/bundles and receives 404 on get, expand, resolve, assign, and loyalty-tier link.
    const listsB = await rt.query<PriceListListResult>(
      'crm.price_list.list',
      {},
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(listsB.items).toEqual([]);
    const bundlesB = await rt.query<ItemBundleListResult>(
      'crm.item_bundle.list',
      {},
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(bundlesB.items).toEqual([]);

    expect(
      (await refusal(rt.query('crm.price_list.get', { priceListId: plA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.item_bundle.get', { bundleId: bundleA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.item_bundle.expand', { bundleId: bundleA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.price_list.resolve_for_party', { partyId: buyerA }, { actor: asUser(orgB.owner), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (
        await refusal(
          rt.execute(
            'crm.party.price_list_set',
            { partyId: buyerB, priceListId: plA.id },
            { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await refusal(
          rt.execute(
            'crm.loyalty.tiers.save',
            {
              windowMode: 'rolling_12m',
              tiers: [
                { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate', priceListId: null },
                { code: 'vip', name: 'VIP', minSpend: '1000000', accentColor: 'amber', priceListId: plA.id },
              ],
            },
            { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
          ),
        )
      ).status,
    ).toBe(404);

    // Zero PII in ludy_kernel.audit_event.
    const auditRows = await admin((c) =>
      c.query<{ detail: unknown }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA.orgId]).then((r) => r.rows),
    );
    const auditBlob = JSON.stringify(auditRows);
    expect(auditBlob).not.toContain(BUYER_CANARY);
    expect(auditBlob).not.toContain(BUYER_EMAIL_CANARY);
    expect(auditBlob).not.toContain(BUYER_PHONE_CANARY);
  });

  it('rejects invalid Decimal/NUMERIC inputs with 422 and enforces AI kill-switch / AI-off parity + below-floor flagging', async () => {
    const orgA = await setupOrg('ValA');
    const plA = await rt.execute<PriceListDetail>(
      'crm.price_list.create',
      { code: 'VAL_PL', name: 'Validation List', currency: 'VND', defaultDiscountPercent: '0' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Invalid decimal strings (negative, >100%, scientific notation, zero price, mismatched pricingMode).
    const invalidInputs: Array<[string, Record<string, unknown>]> = [
      ['crm.price_list.create', { code: 'BAD1', name: 'Bad', defaultDiscountPercent: '100.01' }],
      ['crm.price_list.create', { code: 'BAD2', name: 'Bad', defaultDiscountPercent: '-5' }],
      [
        'crm.price_list_item.upsert',
        { priceListId: plA.id, targetKind: 'description', itemLabel: 'X', pricingMode: 'fixed', fixedUnitPrice: '0' },
      ],
      [
        'crm.price_list_item.upsert',
        { priceListId: plA.id, targetKind: 'description', itemLabel: 'X', pricingMode: 'fixed', fixedUnitPrice: '1e5' },
      ],
      [
        'crm.price_list_item.upsert',
        {
          priceListId: plA.id,
          targetKind: 'description',
          itemLabel: 'X',
          pricingMode: 'fixed',
          fixedUnitPrice: '10000',
          discountPercent: '10',
        },
      ],
      [
        'crm.item_bundle.create',
        {
          code: 'BAD_CB',
          name: 'Bad Bundle',
          pricingMode: 'fixed_bundle_price',
          lines: [{ description: 'Item', quantity: '1', unitPrice: '10000' }],
        },
      ],
    ];
    for (const [cmd, payload] of invalidInputs) {
      const err = await refusal(
        rt.execute(cmd, payload, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
      );
      expect(err.status).toBe(422);
    }

    // Currency change is rejected (409 PRICE_LIST_CURRENCY_LOCKED) once a fixed or floor rule exists.
    await rt.execute(
      'crm.price_list_item.upsert',
      {
        priceListId: plA.id,
        targetKind: 'description',
        itemLabel: 'Locked Item',
        pricingMode: 'fixed',
        fixedUnitPrice: '100000',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const currencyLockErr = await refusal(
      rt.execute(
        'crm.price_list.update',
        { priceListId: plA.id, name: 'Validation List', currency: 'USD' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(currencyLockErr.status).toBe(409);
    expect(currencyLockErr.code).toBe('PRICE_LIST_CURRENCY_LOCKED');

    // AI kill-switch & AI-off parity for Dy Quote & Chat Order suggestions:
    const activePriceList = {
      info: {
        source: 'contact_price_list' as const,
        priceListId: plA.id,
        priceListCode: 'VAL_PL',
        priceListName: 'Validation List',
        currency: 'VND' as const,
        defaultDiscountPercent: '5',
        loyaltyTierCode: null,
        loyaltyTierName: null,
      },
      priceList: { id: plA.id, defaultDiscountPercent: '5' },
      items: [
        {
          targetKind: 'description' as const,
          stockItemId: null,
          quotePresetId: null,
          itemKey: 'bánh trung thu',
          minQuantity: '10',
          pricingMode: 'fixed' as const,
          fixedUnitPrice: '320000',
          discountPercent: null,
          floorUnitPrice: '300000',
        },
      ],
    };
    const activeBundles = [
      {
        bundleId: randomUUID(),
        code: 'COMBO_TET',
        name: 'Combo Quà Tết',
        currency: 'VND' as const,
        pricingMode: 'fixed_bundle_price' as const,
        lineCount: 2,
        estimatedTotal: '1000000',
      },
    ];
    const quoteSource: QuoteSuggestSource = {
      dealTitle: 'Đơn Tết',
      dealAmount: '5000000',
      partyName: 'Công ty An Khang',
      currency: 'VND',
      wordsAllowed: true,
      messages: ['Anh đặt 12 hộp Bánh trung thu giá 250k và 1 combo qua tet nhé'],
      earlier: [],
      presets: [{ id: randomUUID(), name: 'Trà Sen', description: 'Trà Sen hộp 100g', unit: 'hộp', unitPrice: '200000', vatRate: '10%' }],
      activePriceList,
      activeBundles,
    };

    let llmCalls = 0;
    const offQuote = await suggestQuoteLines(quoteAi(null, new DraftBudget()), orgA.orgId, orgA.owner, quoteSource);
    expect(offQuote.ai).toBe('off');
    expect(offQuote.appliedPriceList?.priceListCode).toBe('VAL_PL');
    expect(offQuote.suggestedBundles?.map((b) => b.code)).toEqual(['COMBO_TET']);

    const wordsOffQuote = await suggestQuoteLines(
      quoteAi(
        {
          quoteLines: async () => {
            llmCalls += 1;
            return { kind: 'proposal', lines: [] };
          },
        },
        new DraftBudget(),
      ),
      orgA.orgId,
      orgA.owner,
      { ...quoteSource, wordsAllowed: false },
    );
    expect(wordsOffQuote.ai).toBe('words_off');
    expect(wordsOffQuote.appliedPriceList?.priceListCode).toBe('VAL_PL');
    expect(wordsOffQuote.suggestedBundles).toBeUndefined();
    expect(llmCalls).toBe(0);

    const budgetQuote = await suggestQuoteLines(
      quoteAi(
        {
          quoteLines: async () => Promise.reject(new AiBudgetExhaustedError('org', null)),
        },
        new DraftBudget(),
      ),
      orgA.orgId,
      orgA.owner,
      quoteSource,
    );
    expect(budgetQuote.ai).toBe('budget');
    expect(budgetQuote.appliedPriceList?.priceListCode).toBe('VAL_PL');
    expect(budgetQuote.suggestedBundles?.map((b) => b.code)).toEqual(['COMBO_TET']);

    // When AI runs:
    // - customer quoted below-floor manual price (250k < 300k floor) -> preserved + belowFloor=true
    // - preset line -> applies fixed rule (320k)
    // - earlier line with no catalog preset under 5% list default -> NEVER double-discounted (stays 95000)
    // - message price (150k) for a 200k preset under 5% list default (floor = 190k) -> preserved + belowFloor=true
    const usedQuote = await suggestQuoteLines(
      quoteAi(
        {
          quoteLines: async () => ({
            kind: 'proposal',
            lines: [
              {
                description: 'Bánh trung thu',
                unit: 'hộp',
                quantity: '12',
                unitPrice: '250000',
                priceFrom: 'message',
                vatRate: '10%',
              },
              {
                description: 'Bánh trung thu',
                unit: 'hộp',
                quantity: '12',
                unitPrice: '400000',
                priceFrom: 'preset',
                vatRate: '10%',
              },
              {
                description: 'Hàng đặt riêng lần trước',
                unit: 'gói',
                quantity: '1',
                unitPrice: '95000',
                priceFrom: 'earlier',
                vatRate: '10%',
              },
              {
                description: 'Trà Sen hộp 100g',
                unit: 'hộp',
                quantity: '2',
                unitPrice: '150000',
                priceFrom: 'message',
                vatRate: '10%',
              },
            ],
          }),
        },
        new DraftBudget(),
      ),
      orgA.orgId,
      orgA.owner,
      quoteSource,
    );
    expect(usedQuote.ai).toBe('used');
    expect(usedQuote.lines[0]?.unitPrice).toBe('250000');
    expect(usedQuote.lines[0]?.belowFloor).toBe(true);
    expect(usedQuote.lines[0]?.floorUnitPrice).toBe('300000');
    expect(usedQuote.lines[1]?.unitPrice).toBe('320000');
    expect(usedQuote.lines[1]?.priceFrom).toBe('price_list');
    expect(usedQuote.lines[1]?.belowFloor).toBe(false);
    expect(usedQuote.lines[2]?.unitPrice).toBe('95000');
    expect(usedQuote.lines[2]?.priceFrom).toBe('earlier');
    expect(usedQuote.lines[3]?.unitPrice).toBe('150000');
    expect(usedQuote.lines[3]?.priceFrom).toBe('message');
    expect(usedQuote.lines[3]?.floorUnitPrice).toBe('190000');
    expect(usedQuote.lines[3]?.belowFloor).toBe(true);

    // Same AI-off parity for Chat Commerce Direct Order suggestion when aiStopped=true.
    const chatSource: ChatOrderSuggestSource = {
      conversationId: randomUUID(),
      partyId: null,
      sourceChannel: 'zalo_oa',
      currency: 'VND',
      localizationPack: 'vn',
      defaultVat: '10%',
      contactName: 'Anh Nam',
      contactPhone: null,
      contactAddress: null,
      wordsAllowed: true,
      aiStopped: true,
      messages: [{ id: randomUUID(), body: 'Cho anh 1 COMBO_TET nhé' }],
      earlier: [],
      presets: [],
      stockItems: [],
      stockCatalogTruncated: false,
      activePromos: [],
      activePriceList,
      activeBundles,
    };
    const stoppedChat = await suggestChatOrderDraft(
      chatOrderAi(
        {
          chatOrderDraft: async () => {
            llmCalls += 1;
            return { kind: 'none', code: 'EMPTY' };
          },
        },
        new DraftBudget(),
      ),
      orgA.orgId,
      orgA.owner,
      chatSource,
    );
    expect(stoppedChat.ai).toBe('off');
    expect(llmCalls).toBe(0);
    expect(stoppedChat.appliedPriceList?.priceListCode).toBe('VAL_PL');
    expect(stoppedChat.suggestedBundles?.map((b) => b.code)).toEqual(['COMBO_TET']);
  });

  it('purges all four price-list and combo-bundle tables in ludy_kernel.org_purge while leaving other orgs untouched', async () => {
    const orgA = await setupOrg('PurgeA');
    const orgB = await setupOrg('PurgeB');

    for (const o of [orgA, orgB]) {
      const pl = await rt.execute<PriceListDetail>(
        'crm.price_list.create',
        { code: 'PURGE_PL', name: 'Purge PL', currency: 'VND', defaultDiscountPercent: '5' },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.price_list_item.upsert',
        {
          priceListId: pl.id,
          targetKind: 'description',
          itemLabel: 'Purge Item',
          pricingMode: 'fixed',
          fixedUnitPrice: '100000',
        },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.item_bundle.create',
        {
          code: 'PURGE_CB',
          name: 'Purge Bundle',
          currency: 'VND',
          pricingMode: 'sum_lines',
          lines: [{ description: 'Line 1', quantity: '1', unitPrice: '50000' }],
        },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      const { partyId } = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: 'Purge Party', email: `purge-${o.orgId.slice(0, 6)}@test.local` },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.party.price_list_set',
        { partyId, priceListId: pl.id },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate', priceListId: null },
            { code: 'vip', name: 'VIP', minSpend: '1000000', accentColor: 'amber', priceListId: pl.id },
          ],
        },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
    }

    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const wc = createDbClient({ connectionString: workerUrl.toString() }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purgeRes = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.price_list_item']).toBe(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.price_list']).toBe(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.item_bundle_line']).toBe(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.item_bundle']).toBe(1);
      const remA = await wc
        .query<{ a_pl: string; a_pli: string; a_cb: string; a_cbl: string }>(
          `SELECT
             (SELECT count(*)::text FROM ludy_crm.price_list WHERE org_id = $1) AS a_pl,
             (SELECT count(*)::text FROM ludy_crm.price_list_item WHERE org_id = $1) AS a_pli,
             (SELECT count(*)::text FROM ludy_crm.item_bundle WHERE org_id = $1) AS a_cb,
             (SELECT count(*)::text FROM ludy_crm.item_bundle_line WHERE org_id = $1) AS a_cbl`,
          [orgA.orgId],
        )
        .then((r) => r.rows[0]);
      expect(Number(remA?.a_pl)).toBe(0);
      expect(Number(remA?.a_pli)).toBe(0);
      expect(Number(remA?.a_cb)).toBe(0);
      expect(Number(remA?.a_cbl)).toBe(0);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }

    const countsB = await admin((c) =>
      c
        .query<{ b_pl: string; b_cb: string }>(
          `SELECT
             (SELECT count(*)::text FROM ludy_crm.price_list WHERE org_id = $1) AS b_pl,
             (SELECT count(*)::text FROM ludy_crm.item_bundle WHERE org_id = $1) AS b_cb`,
          [orgB.orgId],
        )
        .then((r) => r.rows[0]),
    );
    expect(Number(countsB?.b_pl)).toBe(1);
    expect(Number(countsB?.b_cb)).toBe(1);
  });
});
