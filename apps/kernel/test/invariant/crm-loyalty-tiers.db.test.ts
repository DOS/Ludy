// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained invariant suite for Wave F5 #12391 (`feat(crm,marketing): Customer Loyalty Tiers and Repeat-Buyer LTV Recognition`):
// - Cross-org RLS isolation on `ludy_crm.loyalty_tier` and `ludy_crm.party_loyalty`.
// - Zero-setup defaults for VN (VND) & Global (USD), owner/admin customization RBAC (member/viewer refused 403).
// - Deterministic NUMERIC/Decimal LTV & order-count rollups on sales order confirmation & cancellation,
//   plus canonical merged-party (`duplicate_of`) aggregation.
// - Owner/admin manual VIP override RBAC (member/viewer refused 403) and zero-PII audit events.
// - `crm.contact.list` `loyalty_tier` filtering + compact `loyalty` summary, and Email Marketing segment
//   filtering (`crm.segment.loyalty_parties` + `email.audience.preview_count`) with merged-party inclusion & org isolation.
// - Zero-PII MCP boundary for `crm.mcp.loyalty_status` and `crm.wake.loyalty` (owner/admin company `ludy.read` only).
// - Full AI kill-switch enforcement on Dy (`suggestLoyaltyMessageForParty`) and Uy (`suggestLoyaltyCampaignForOrg`):
//   global AI kill switch, org kill switch, module kill switch (`crm` / `email`), `conversation_setting.auto_draft = false`,
//   and `DraftBudget`, verifying 0 LLM calls and 100% deterministic fallback parity.
// - PDPL `kernel.personal_data.find` & `kernel.personal_data.erase` redacting `manual_override_reason`, and `ludy_kernel.org_purge` cleanup.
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
  ContactPage,
  CrmSegmentLoyaltyPartiesResult,
  EmailAudiencePreviewCountResult,
  EngageWakeCrmLoyalty,
  LoyaltyTierListResult,
  McpLoyaltyStatusOutput,
  PartyLoyaltySummary,
  SalesOrder,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { loyaltyAi, suggestLoyaltyCampaignForOrg, suggestLoyaltyMessageForParty } from '../../src/loyalty-ai.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const BUYER_CANARY = 'Nguyen Thi VipCanary12391';
const BUYER_EMAIL_CANARY = 'vip-canary-12391@loyalty-inv.test';
const REASON_CANARY = 'VipReasonPiiSecret12391-0909888777';

suite('Customer Loyalty Tiers, Repeat-Buyer LTV, AI Kill Switches & PDPL Invariants (#12391)', () => {
  const dbName = `ludy_test_inv_crm_loyalty_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(label: string, opts: { currency?: 'VND' | 'USD'; pack?: 'vn' | 'global' } = {}) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-loyalty-12391',
      subject: `owner-${label}-${randomUUID()}`,
      email: `${label}-owner-${randomUUID().slice(0, 8)}@loyalty-inv.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-loyalty-12391',
      subject: `admin-${label}-${randomUUID()}`,
      email: `${label}-admin-${randomUUID().slice(0, 8)}@loyalty-inv.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-loyalty-12391',
      subject: `member-${label}-${randomUUID()}`,
      email: `${label}-member-${randomUUID().slice(0, 8)}@loyalty-inv.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-loyalty-12391',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@loyalty-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
      if (opts.currency || opts.pack) {
        await c.query(
          'UPDATE ludy_kernel.tenant SET base_currency = COALESCE($2, base_currency), localization_pack = COALESCE($3, localization_pack) WHERE org_id = $1',
          [orgId, opts.currency ?? null, opts.pack ?? null],
        );
      }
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

    const mcpActor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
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

  it('provides zero-setup VN & Global defaults, enforces RBAC on tier config and manual VIP override, and tracks deterministic Decimal LTV + merged-party rollups', async () => {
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

    // 2. Member and viewer are refused (403) on crm.loyalty.tiers.save.
    for (const actorId of [orgA.member, orgA.viewer]) {
      const err = await refusal(
        rt.execute(
          'crm.loyalty.tiers.save',
          {
            windowMode: 'rolling_12m',
            tiers: [
              { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate' },
              { code: 'vip', name: 'VIP', minSpend: '10000000', accentColor: 'violet' },
            ],
          },
          { actor: asUser(actorId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
      );
      expect(err.status).toBe(403);
    }

    // 3. Create canonical buyer + duplicate party, verify sales order confirmation, cancellation, and merged-party aggregation.
    const { partyId: buyerA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: BUYER_CANARY, email: BUYER_EMAIL_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: dupA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Duplicate Buyer A', email: 'dup-buyer-a@loyalty-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Order 1: 18,000,000 VND (silver, near gold 20,000,000 => 90% >= 85% threshold)
    const order1 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Gói sản phẩm A', unit: 'gói', quantity: '1', unitPrice: '18000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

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

    // Order 2: 5,000,000 VND on dupA, then merge dupA into buyerA via real kernel.party.mark_duplicate ->
    // live loyalty immediately aggregates to 23,000,000 VND, 2 orders, gold + repeat buyer WITHOUT manual recompute.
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

    // Unmarking duplicate immediately splits LTV back to 18M (buyerA) and 5M (dupA) without manual recompute;
    // then re-merge to continue verifying merged cancellation and segment expansion.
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

    // Cancel order2 -> LTV drops back to 18,000,000 VND, 1 order, silver, and tierUpgradedAt is cleared on downgrade.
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

    // Order 3: 4,000,000 VND -> upgrades to gold (22,000,000 VND, 2 orders, repeat buyer).
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Đơn mua lại', unit: 'gói', quantity: '1', unitPrice: '4000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(order1.id).toBeTruthy();

    // 4. Manual VIP override RBAC: member & viewer refused 403; admin succeeds; zero PII in audit_event.
    for (const actorId of [orgA.member, orgA.viewer]) {
      const err = await refusal(
        rt.execute(
          'crm.loyalty.override.set',
          { partyId: buyerA, tierCode: 'vip', reason: REASON_CANARY },
          { actor: asUser(actorId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
      );
      expect(err.status).toBe(403);
    }

    const overridden = await rt.execute<PartyLoyaltySummary>(
      'crm.loyalty.override.set',
      { partyId: buyerA, tierCode: 'vip', reason: REASON_CANARY },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(overridden.tierCode).toBe('vip');
    expect(overridden.computedTierCode).toBe('gold');
    expect(overridden.isManualOverride).toBe(true);
    expect(overridden.manualOverrideReason).toBe(REASON_CANARY);

    // Audit rows never leak override reason or buyer PII.
    const auditRows = await admin((c) =>
      c.query<{ detail: unknown }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA.orgId]).then((r) => r.rows),
    );
    expect(JSON.stringify(auditRows)).not.toContain(REASON_CANARY);
    expect(JSON.stringify(auditRows)).not.toContain(BUYER_CANARY);

    // 5. Contacts list filter (`loyalty_tier` is & in) + compact loyalty object + Email Marketing segment filters + cross-org isolation.
    const listVip = await rt.query<ContactPage>(
      'crm.contact.list',
      {
        limit: 20,
        filters: {
          v: 1,
          all: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }],
        },
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(listVip.items.map((c) => c.id)).toEqual([buyerA]);
    expect(listVip.items[0]?.loyalty?.tierCode).toBe('vip');
    expect(listVip.items[0]?.loyalty?.isRepeatBuyer).toBe(true);

    const listVipIn = await rt.query<ContactPage>(
      'crm.contact.list',
      {
        limit: 20,
        filters: {
          v: 1,
          all: [{ field: 'loyalty_tier', op: 'in', value: ['gold', 'vip'] }],
        },
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(listVipIn.items.map((c) => c.id)).toEqual([buyerA]);

    const segParties = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'], minLtv: '20000000', repeatBuyer: true },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    // Includes both canonical buyerA and merged dupA so email contact points on either are matched.
    expect(segParties.partyIds).toContain(buyerA);
    expect(segParties.partyIds).toContain(dupA);

    const previewA = await rt.query<EmailAudiencePreviewCountResult>(
      'email.audience.preview_count',
      { filter: { loyaltyTiers: ['vip'], minLtv: '20000000', repeatBuyer: true } },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(previewA.totalMatched).toBeGreaterThanOrEqual(1);

    // 6. Owner saves customized tiers (removing the referenced 'gold' tier -> exercises ON DELETE SET NULL (<col>) and keyset unnest org recompute).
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

    // Org-wide manual recompute succeeds cleanly for owner/admin.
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

    // Cross-org isolation: Org Global sees 0 rows from Org A in contact list, segment lookup, and party loyalty get.
    const crossList = await rt.query<ContactPage>(
      'crm.contact.list',
      {
        limit: 20,
        filters: { v: 1, all: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }] },
      },
      { actor: asUser(orgGlobal.owner), orgId: orgGlobal.orgId },
    );
    expect(crossList.items).toEqual([]);

    const crossSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'] },
      { actor: asUser(orgGlobal.owner), orgId: orgGlobal.orgId },
    );
    expect(crossSeg.partyIds).toEqual([]);

    const crossGetErr = await refusal(
      rt.query('crm.loyalty.party.get', { partyId: buyerA }, { actor: asUser(orgGlobal.owner), orgId: orgGlobal.orgId }),
    );
    expect(crossGetErr.status).toBe(404);
  });

  it('enforces zero-PII MCP boundary (crm.mcp.loyalty_status & crm.wake.loyalty), all AI kill switches, PDPL erase, and org_purge', async () => {
    const orgA = await setupOrg('SecA', { currency: 'VND', pack: 'vn' });
    const orgB = await setupOrg('SecB', { currency: 'VND', pack: 'vn' });

    const { partyId: buyerA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: BUYER_CANARY, email: BUYER_EMAIL_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: buyerB } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Buyer B', email: 'buyerb@loyalty-inv.test' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // Confirm a 19,000,000 VND order for buyerA -> upgrades member->silver (upgraded wake) AND is 95% of 20M gold (nearTier wake)!
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Đơn VIP test', unit: 'gói', quantity: '1', unitPrice: '19000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerB,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Đơn Org B', unit: 'gói', quantity: '1', unitPrice: '10000000', vatRate: '0%' }],
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // Set a manual override reason containing PII canary on buyerA, then test MCP/wake zero-PII boundary + PDPL erase.
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: buyerA, tierCode: 'silver', reason: REASON_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 1. MCP boundary checks on crm.mcp.loyalty_status & crm.wake.loyalty:
    // Browser session (no MCP), member-bound grant, and member-role grant are refused.
    for (const queryName of ['crm.mcp.loyalty_status', 'crm.wake.loyalty'] as const) {
      const input = queryName === 'crm.mcp.loyalty_status' ? { partyId: buyerA } : {};
      const browserErr = await refusal(rt.query(queryName, input, { actor: asUser(orgA.owner), orgId: orgA.orgId }));
      expect(browserErr.status).toBe(403);

      const memberBoundId = await orgA.grant(orgA.owner, ['ludy.read'], 'member');
      const memberBoundErr = await refusal(
        rt.query(queryName, input, { actor: orgA.mcpActor(orgA.owner, memberBoundId, ['ludy.read'], 'member'), orgId: orgA.orgId }),
      );
      expect(memberBoundErr.status).toBe(403);

      const memberRoleId = await orgA.grant(orgA.member, ['ludy.read'], 'company');
      const memberRoleErr = await refusal(
        rt.query(queryName, input, { actor: orgA.mcpActor(orgA.member, memberRoleId, ['ludy.read'], 'company'), orgId: orgA.orgId }),
      );
      expect(memberRoleErr.status).toBe(401);
    }

    // Owner company grant holding ludy.read succeeds with zero PII (no buyer name, email, or manual override reason).
    const ownerGrantA = await orgA.grant(orgA.owner, ['ludy.read'], 'company');
    const mcpStatus = await rt.query<McpLoyaltyStatusOutput>(
      'crm.mcp.loyalty_status',
      { partyId: buyerA },
      { actor: orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    expect(mcpStatus.effectiveTierCode).toBe('silver');
    expect(mcpStatus.ltvTotal).toBe('19000000');
    expect(mcpStatus.tainted).toBe(true);
    const mcpStatusJson = JSON.stringify(mcpStatus);
    expect(mcpStatusJson).not.toContain(BUYER_CANARY);
    expect(mcpStatusJson).not.toContain(BUYER_EMAIL_CANARY);
    expect(mcpStatusJson).not.toContain(REASON_CANARY);

    const wakeRead = await rt.query<EngageWakeCrmLoyalty>(
      'crm.wake.loyalty',
      {},
      { actor: orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    expect(wakeRead.upgraded.some((u) => u.partyId === buyerA)).toBe(true);
    expect(wakeRead.nearTier.some((n) => n.partyId === buyerA)).toBe(true);
    const wakeJson = JSON.stringify(wakeRead);
    expect(wakeJson).not.toContain(BUYER_CANARY);
    expect(wakeJson).not.toContain(REASON_CANARY);
    expect(wakeJson).not.toContain(buyerB);

    // 2. AI kill switches on Dy message suggestion & Uy campaign suggestion:
    let llmCalls = 0;
    const fakeReader = {
      loyaltyMessageWords: async () => {
        llmCalls += 1;
        return {
          kind: 'words' as const,
          words: {
            lead: 'Dạ em cảm ơn anh/chị đã luôn ủng hộ cửa hàng ạ.',
            closing: 'Anh/chị cần hỗ trợ ưu tiên cứ nhắn em ngay nhé.',
          },
        };
      },
      loyaltyCampaignWords: async () => {
        llmCalls += 1;
        return {
          kind: 'words' as const,
          words: {
            subject: 'Tri ân khách hàng thân thiết',
            preheader: 'Ưu tiên chăm sóc dành riêng cho anh/chị',
            lead: 'Cảm ơn anh/chị đã luôn đồng hành cùng cửa hàng.',
            closing: 'Anh/chị phản hồi email bất cứ khi nào cần hỗ trợ nhé.',
          },
        };
      },
    };
    const ai = loyaltyAi(fakeReader, new DraftBudget({ perUserPerMinute: 5 }));

    // 2a. Global AI kill switch -> 0 LLM calls, deterministic fallback parity.
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'test')`));
    try {
      const msgGlobalOff = await suggestLoyaltyMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
      const campGlobalOff = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
      expect(msgGlobalOff.ai).toBe('off');
      expect(msgGlobalOff.tainted).toBe(false);
      expect(msgGlobalOff.message).toContain('Bạc');
      expect(campGlobalOff.ai).toBe('off');
      expect(campGlobalOff.tainted).toBe(false);
      expect(campGlobalOff.body).toContain('Bạc');
      expect(llmCalls).toBe(0);
    } finally {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'invariant test done', 'test')`));
    }

    // 2b. Org-wide kill switch -> 0 LLM calls.
    const orgKsId = await admin((c) =>
      c
        .query<{ id: string }>(
          `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'org', '*', 'org ai off', $2) RETURNING id`,
          [orgA.orgId, orgA.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    const msgOrgOff = await suggestLoyaltyMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    const campOrgOff = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
    expect(msgOrgOff.ai).toBe('off');
    expect(campOrgOff.ai).toBe('off');
    expect(llmCalls).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1', [orgKsId, orgA.owner]));

    // 2c. Module kill switch (`crm` blocks both; `email` blocks Uy campaign).
    const crmKsId = await admin((c) =>
      c
        .query<{ id: string }>(
          `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'crm', 'crm ai off', $2) RETURNING id`,
          [orgA.orgId, orgA.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    const msgCrmOff = await suggestLoyaltyMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    const campCrmOff = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
    expect(msgCrmOff.ai).toBe('off');
    expect(msgCrmOff.tainted).toBe(false);
    expect(campCrmOff.ai).toBe('off');
    expect(campCrmOff.tainted).toBe(false);
    expect(llmCalls).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1', [crmKsId, orgA.owner]));

    const emailKsId = await admin((c) =>
      c
        .query<{ id: string }>(
          `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'email', 'email ai off', $2) RETURNING id`,
          [orgA.orgId, orgA.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    const campEmailOff = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
    expect(campEmailOff.ai).toBe('off');
    expect(llmCalls).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1', [emailKsId, orgA.owner]));

    // 2d. `conversation_setting.auto_draft = false` -> 0 LLM calls.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [orgA.orgId],
      ),
    );
    const msgAutoDraftOff = await suggestLoyaltyMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    const campAutoDraftOff = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
    expect(msgAutoDraftOff.ai).toBe('off');
    expect(campAutoDraftOff.ai).toBe('off');
    expect(llmCalls).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [orgA.orgId]));

    // 2e. Enabled path calls LLM once each and marks output tainted.
    const msgUsed = await suggestLoyaltyMessageForParty(rt, ai, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    const campUsed = await suggestLoyaltyCampaignForOrg(rt, ai, orgA.orgId, asUser(orgA.owner), { loyaltyTiers: ['silver'], locale: 'vi' });
    expect(msgUsed.ai).toBe('used');
    expect(msgUsed.tainted).toBe(true);
    expect(campUsed.ai).toBe('used');
    expect(campUsed.tainted).toBe(true);
    expect(llmCalls).toBe(2);

    // 2f. DraftBudget rate-limit exhaustion returns 'busy' deterministic fallback with 0 extra LLM calls;
    //     AiBudgetExhaustedError returns 'budget' deterministic fallback; minLtv-only campaign suggestion does not
    //     falsely restrict to top-2 tiers.
    const tightAi = loyaltyAi(fakeReader, new DraftBudget({ perUserPerMinute: 1 }));
    const firstTight = await suggestLoyaltyMessageForParty(rt, tightAi, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    expect(firstTight.ai).toBe('used');
    expect(llmCalls).toBe(3);
    const secondTight = await suggestLoyaltyMessageForParty(rt, tightAi, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    expect(secondTight.ai).toBe('busy');
    expect(secondTight.tainted).toBe(false);
    expect(secondTight.message).toContain('Bạc');
    expect(llmCalls).toBe(3);

    const budgetExhaustedAi = loyaltyAi(
      {
        loyaltyMessageWords: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
        loyaltyCampaignWords: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      },
      new DraftBudget({ perUserPerMinute: 5 }),
    );
    const msgBudget = await suggestLoyaltyMessageForParty(rt, budgetExhaustedAi, orgA.orgId, asUser(orgA.owner), { partyId: buyerA, locale: 'vi' });
    expect(msgBudget.ai).toBe('budget');
    expect(msgBudget.tainted).toBe(false);
    expect(msgBudget.message).toContain('Bạc');
    const campBudgetMinLtvOnly = await suggestLoyaltyCampaignForOrg(rt, budgetExhaustedAi, orgA.orgId, asUser(orgA.owner), {
      minLtv: '10000000',
      locale: 'vi',
    });
    expect(campBudgetMinLtvOnly.ai).toBe('budget');
    expect(campBudgetMinLtvOnly.tainted).toBe(false);
    expect(campBudgetMinLtvOnly.matchedCount).toBeGreaterThanOrEqual(1);
    expect(campBudgetMinLtvOnly.tierLabels).toEqual([]);
    expect(campBudgetMinLtvOnly.body).not.toContain('hạng VIP');

    // 3. PDPL find & erase redact manual_override_reason cleanly.
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.party_loyalty.manual_override_reason')).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin((c) =>
      c
        .query<{ manual_override_reason: string | null }>(
          'SELECT manual_override_reason FROM ludy_crm.party_loyalty WHERE org_id = $1 AND party_id = $2',
          [orgA.orgId, buyerA],
        )
        .then((r) => r.rows[0]),
    );
    expect(afterErase?.manual_override_reason).toBeNull();

    // 3b. Manual VIP override on a PDPL-erased party is refused with 404 PARTY_NOT_FOUND so new PII cannot be written.
    const erasedOverrideErr = await refusal(
      rt.execute(
        'crm.loyalty.override.set',
        { partyId: buyerA, tierCode: 'vip', reason: 'Post-erasure text must be refused' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(erasedOverrideErr.status).toBe(404);
    expect(erasedOverrideErr.code).toBe('PARTY_NOT_FOUND');

    // 4. ludy_kernel.org_purge deletes Org A loyalty rows while leaving Org B intact.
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
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.party_loyalty']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.loyalty_tier']).toBeGreaterThanOrEqual(1);
      const remA = await wc
        .query<{ tiers: string; loyalties: string }>(
          `SELECT (SELECT count(*)::text FROM ludy_crm.loyalty_tier WHERE org_id = $1) AS tiers,
                  (SELECT count(*)::text FROM ludy_crm.party_loyalty WHERE org_id = $1) AS loyalties`,
          [orgA.orgId],
        )
        .then((r) => r.rows[0]);
      expect(Number(remA?.tiers ?? 1)).toBe(0);
      expect(Number(remA?.loyalties ?? 1)).toBe(0);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }
    const remB = await admin((c) =>
      c
        .query<{ loyalties: string }>('SELECT count(*)::text AS loyalties FROM ludy_crm.party_loyalty WHERE org_id = $1', [orgB.orgId])
        .then((r) => r.rows[0]),
    );
    expect(Number(remB?.loyalties ?? 0)).toBeGreaterThanOrEqual(1);

    // 5. Rejects tier minSpend exceeding numeric(20,4) integer precision (17+ integer digits -> 422, never 22003 500).
    const overflowErr = await refusal(
      rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate' },
            { code: 'mega', name: 'Mega', minSpend: '10000000000000000', accentColor: 'violet' },
          ],
        },
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(overflowErr.status).toBe(422);

    // 6. Concurrent tier removal + sales order + manual override serialize via strict org->party->tiers lock order (zero 40P01 deadlocks).
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: buyerB, tierCode: 'silver', reason: 'Before concurrent tier save' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const concurrentResults = await Promise.all([
      rt.execute(
        'crm.loyalty.tiers.save',
        {
          windowMode: 'rolling_12m',
          tiers: [
            { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate' },
            { code: 'vip', name: 'VIP', minSpend: '2000', accentColor: 'violet' },
          ],
        },
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
      rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId: buyerB,
          currency: 'USD',
          lines: [{ kind: 'item', description: 'Concurrent order', unit: 'item', quantity: '1', unitPrice: '300', vatRate: '0%' }],
        },
        { actor: asUser(orgB.member), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
      rt.execute(
        'crm.loyalty.override.set',
        { partyId: buyerB, tierCode: 'vip', reason: 'Concurrent VIP override' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ]);
    expect(concurrentResults).toHaveLength(3);

    // 7. Concurrent PDPL erase + org-wide loyalty recompute never resurrects erased manual_override_reason.
    const ERASE_RACE_CANARY = 'erase-race-canary-12391@example.com';
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: buyerB, tierCode: 'vip', reason: `VIP note for ${ERASE_RACE_CANARY}` },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await Promise.all([
      rt.execute(
        'kernel.personal_data.erase',
        { value: ERASE_RACE_CANARY },
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
      rt.execute(
        'crm.loyalty.recompute',
        {},
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ]);
    const afterRaceErase = await admin((c) =>
      c
        .query<{ manual_override_reason: string | null }>(
          'SELECT manual_override_reason FROM ludy_crm.party_loyalty WHERE org_id = $1 AND party_id = $2',
          [orgB.orgId, buyerB],
        )
        .then((r) => r.rows[0]),
    );
    expect(afterRaceErase?.manual_override_reason).toBe('VIP note for [đã xóa]');
    expect(afterRaceErase?.manual_override_reason ?? '').not.toContain(ERASE_RACE_CANARY);

    // 8. RBAC + PDPL merge-adoption invariants:
    //    - member is refused 403 when passing adoptDuplicatePartyId to crm.loyalty.recompute
    //    - admin adopting a merged duplicate moves manual_tier_id (without copying PII reason) and clears duplicate's manual_tier_id
    //    - erasing keeper clears manual_override_reason on a merged duplicate that lacks the keeper's email.
    const { partyId: mergeKeep } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Merge Keeper B',
        email: 'merge-keeper-b-12391@example.com',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: mergeDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Merge Dup B',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: mergeDup, tierCode: 'vip', reason: 'Confidential VIP note on duplicate only' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: mergeDup, keepId: mergeKeep },
      { actor: asUser(orgB.admin), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const memberAdoptErr = await refusal(
      rt.execute(
        'crm.loyalty.recompute',
        { partyId: mergeKeep, adoptDuplicatePartyId: mergeDup },
        { actor: asUser(orgB.member), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(memberAdoptErr.status).toBe(403);

    await rt.execute(
      'crm.loyalty.recompute',
      { partyId: mergeKeep, adoptDuplicatePartyId: mergeDup },
      { actor: asUser(orgB.admin), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const keepAfterAdopt = await rt.query<PartyLoyaltySummary>(
      'crm.loyalty.party.get',
      { partyId: mergeKeep },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(keepAfterAdopt.manualTierCode).toBe('vip');
    expect(keepAfterAdopt.manualOverrideReason).toBeNull();

    // Erasing keeper by keeper's email also clears manual_override_reason on the merged duplicate row.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'merge-keeper-b-12391@example.com' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const dupReasonAfterKeeperErase = await admin((c) =>
      c
        .query<{ manual_tier_id: string | null; manual_override_reason: string | null }>(
          'SELECT manual_tier_id, manual_override_reason FROM ludy_crm.party_loyalty WHERE org_id = $1 AND party_id = $2',
          [orgB.orgId, mergeDup],
        )
        .then((r) => r.rows[0]),
    );
    expect(dupReasonAfterKeeperErase?.manual_tier_id).toBeNull();
    expect(dupReasonAfterKeeperErase?.manual_override_reason).toBeNull();
  });
});
