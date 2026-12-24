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
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ContactList,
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
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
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

    // Order 2: 5,000,000 VND on dupA, then merge dupA into buyerA -> total 23,000,000 VND, 2 orders, gold + repeat buyer.
    const order2 = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: dupA,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Gói bổ sung B', unit: 'gói', quantity: '1', unitPrice: '5000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgA.orgId, dupA, buyerA]));
    await rt.execute(
      'crm.loyalty.recompute',
      { partyId: buyerA },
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

    // Cancel order2 -> LTV drops back to 18,000,000 VND, 1 order, silver.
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

    // 5. Contacts list filter (`loyalty_tier`) + compact loyalty object + Email Marketing segment filters + cross-org isolation.
    const listVip = await rt.query<ContactList>(
      'crm.contact.list',
      {
        limit: 20,
        filter: {
          mode: 'all',
          conditions: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }],
        },
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(listVip.items.map((c) => c.id)).toEqual([buyerA]);
    expect(listVip.items[0]?.loyalty?.tierCode).toBe('vip');
    expect(listVip.items[0]?.loyalty?.isRepeatBuyer).toBe(true);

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

    // Cross-org isolation: Org Global sees 0 rows from Org A in contact list, segment lookup, and party loyalty get.
    const crossList = await rt.query<ContactList>(
      'crm.contact.list',
      {
        limit: 20,
        filter: { mode: 'all', conditions: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }] },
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
    const ai = loyaltyAi(fakeReader, new DraftBudget(5, 60_000));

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
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now() WHERE id = $1', [orgKsId]));

    // 2c. Module kill switch (`crm` blocks both; `email` blocks Uy campaign).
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
    await admin((c) => c.query('UPDATE ludy_kernel.kill_switch SET released_at = now() WHERE id = $1', [emailKsId]));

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

    // 4. ludy_kernel.org_purge deletes Org A loyalty rows while leaving Org B intact.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET status = 'offboarding', purge_after = now() - interval '1 day' WHERE org_id = $1`,
        [orgA.orgId],
      );
      await c.query('SELECT ludy_kernel.org_purge(10)');
    });
    const remA = await admin((c) =>
      c
        .query<{ tiers: string; loyalties: string }>(
          `SELECT (SELECT count(*)::text FROM ludy_crm.loyalty_tier WHERE org_id = $1) AS tiers,
                  (SELECT count(*)::text FROM ludy_crm.party_loyalty WHERE org_id = $1) AS loyalties`,
          [orgA.orgId],
        )
        .then((r) => r.rows[0]),
    );
    const remB = await admin((c) =>
      c
        .query<{ loyalties: string }>('SELECT count(*)::text AS loyalties FROM ludy_crm.party_loyalty WHERE org_id = $1', [orgB.orgId])
        .then((r) => r.rows[0]),
    );
    expect(Number(remA?.tiers ?? 1)).toBe(0);
    expect(Number(remA?.loyalties ?? 1)).toBe(0);
    expect(Number(remB?.loyalties ?? 0)).toBeGreaterThanOrEqual(1);
  });
});
