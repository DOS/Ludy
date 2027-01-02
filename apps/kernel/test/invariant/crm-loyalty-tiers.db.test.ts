// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariant suite for Wave F5 #12391 (`feat(crm,marketing): Customer Loyalty Tiers and Repeat-Buyer LTV Recognition`):
// - Cross-org RLS & query isolation on `ludy_crm.loyalty_tier` and `ludy_crm.party_loyalty`.
// - Owner/admin RBAC on tier configuration (`crm.loyalty.tiers.save`), manual VIP override (`crm.loyalty.override.set`),
//   and org-wide / merge-adoption recompute (`crm.loyalty.recompute`), plus zero-PII audit events.
// - Zero-PII MCP boundary for `crm.mcp.loyalty_status` (`tainted: true`) and `crm.wake.loyalty` (owner/admin company `ludy.read` only).
// - Full AI kill-switch enforcement on Dy (`suggestLoyaltyMessageForParty`) and Uy (`suggestLoyaltyCampaignForOrg`):
//   global AI kill switch, org kill switch, module kill switch (`crm` / `email`), `conversation_setting.auto_draft = false`,
//   `DraftBudget`, and `AiBudgetExhaustedError`, verifying 0 LLM calls and deterministic `tainted: false` fallback.
// - PDPL `kernel.personal_data.find` & `kernel.personal_data.erase` redacting `manual_override_reason` across canonical merge
//   clusters (both keeper->duplicate and duplicate->keeper), post-erasure 404 override refusal, concurrent erase+recompute race safety,
//   `ludy_kernel.org_purge` cleanup, `numeric(20,4)` overflow rejection (422), and strict lock-order concurrency (zero 40P01 deadlocks).
// Product-flow assertions (default thresholds, LTV transitions, segment counts) live in `apps/kernel/test/crm-loyalty-tiers.db.test.ts`.
// Part of the invariant suite: imports only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE } from '@ludy/kernel-contract';
import type {
  ContactPage,
  CrmSegmentLoyaltyPartiesResult,
  EngageWakeCrmLoyalty,
  McpLoyaltyStatusOutput,
  PartyLoyaltySummary,
  SalesOrder,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { loyaltyAi, suggestLoyaltyCampaignForOrg, suggestLoyaltyMessageForParty } from '../../src/loyalty-ai.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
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

  it('enforces RBAC on tier config and manual VIP override, zero-PII audit events, and cross-org isolation', async () => {
    const orgA = await setupOrg('RbacA', { currency: 'VND', pack: 'vn' });
    const orgOther = await setupOrg('RbacB', { currency: 'USD', pack: 'global' });

    // 1. Member and viewer are refused (403) on crm.loyalty.tiers.save and org-wide crm.loyalty.recompute.
    for (const actorId of [orgA.member, orgA.viewer]) {
      const saveErr = await refusal(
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
      expect(saveErr.status).toBe(403);

      const recErr = await refusal(
        rt.execute('crm.loyalty.recompute', {}, { actor: asUser(actorId), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
      );
      expect(recErr.status).toBe(403);
    }

    // Save explicit test tiers on orgA so this invariant never couples to default threshold values.
    await rt.execute(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Bạc', minSpend: '5000000', accentColor: 'sky' },
          { code: 'vip', name: 'VIP', minSpend: '20000000', accentColor: 'violet' },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const { partyId: buyerA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: BUYER_CANARY, email: BUYER_EMAIL_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 2. Manual VIP override RBAC: member & viewer refused 403; admin succeeds; zero PII in audit_event.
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
    expect(overridden.isManualOverride).toBe(true);

    // Audit rows never leak override reason or buyer PII.
    const auditRows = await admin((c) =>
      c.query<{ detail: unknown }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA.orgId]).then((r) => r.rows),
    );
    expect(JSON.stringify(auditRows)).not.toContain(REASON_CANARY);
    expect(JSON.stringify(auditRows)).not.toContain(BUYER_CANARY);

    // 3. Cross-org isolation: Org B sees 0 rows from Org A in contact list, segment lookup, and party loyalty get.
    const crossList = await rt.query<ContactPage>(
      'crm.contact.list',
      {
        limit: 20,
        filters: { v: 1, all: [{ field: 'loyalty_tier', op: 'is', value: 'vip' }] },
      },
      { actor: asUser(orgOther.owner), orgId: orgOther.orgId },
    );
    expect(crossList.items).toEqual([]);

    const crossSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'] },
      { actor: asUser(orgOther.owner), orgId: orgOther.orgId },
    );
    expect(crossSeg.partyIds).toEqual([]);

    const crossGetErr = await refusal(
      rt.query('crm.loyalty.party.get', { partyId: buyerA }, { actor: asUser(orgOther.owner), orgId: orgOther.orgId }),
    );
    expect(crossGetErr.status).toBe(404);
  });

  it('enforces zero-PII MCP boundary (crm.mcp.loyalty_status & crm.wake.loyalty), all AI kill switches, PDPL erase, and org_purge', async () => {
    const orgA = await setupOrg('SecA', { currency: 'VND', pack: 'vn' });
    const orgB = await setupOrg('SecB', { currency: 'VND', pack: 'vn' });

    // Pin explicit test tiers on orgA so MCP/wake/AI security assertions do not couple to default threshold constants.
    await rt.execute(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Bạc', minSpend: '5000000', accentColor: 'sky' },
          { code: 'gold', name: 'Vàng', minSpend: '20000000', accentColor: 'amber' },
          { code: 'vip', name: 'VIP', minSpend: '50000000', accentColor: 'violet' },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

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

    // 9. Duplicate-to-keeper PDPL find & erase: erasing a merged duplicate by its own email also finds and clears
    //    a generic manual_override_reason stored on the canonical keeper row (even when the reason contains no email/name).
    const { partyId: dupEraseKeep } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Canonical Keeper C',
        email: 'canonical-keeper-c-12391@example.com',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const DUP_ONLY_EMAIL = 'merged-dup-only-c-12391@example.com';
    const { partyId: dupEraseDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Merged Dup C',
        email: DUP_ONLY_EMAIL,
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.loyalty.override.set',
      { partyId: dupEraseKeep, tierCode: 'vip', reason: 'VIP manual review note on keeper' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupEraseDup, keepId: dupEraseKeep },
      { actor: asUser(orgB.admin), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const foundViaDup = await rt.execute<{ matches: Array<{ column: string; row?: Record<string, unknown> }> }>(
      'kernel.personal_data.find',
      { value: DUP_ONLY_EMAIL },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    expect(
      foundViaDup.matches.some(
        (m) => m.column === 'ludy_crm.party_loyalty.manual_override_reason' && m.row?.party_id === dupEraseKeep,
      ),
    ).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: DUP_ONLY_EMAIL },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const keeperReasonAfterDupErase = await admin((c) =>
      c
        .query<{ manual_override_reason: string | null }>(
          'SELECT manual_override_reason FROM ludy_crm.party_loyalty WHERE org_id = $1 AND party_id = $2',
          [orgB.orgId, dupEraseKeep],
        )
        .then((r) => r.rows[0]),
    );
    expect(keeperReasonAfterDupErase?.manual_override_reason).toBeNull();
  });

  it('scopes crm.segment.loyalty_parties to owner/admin company MCP grants, preserves human member preview, excludes erased duplicates, and masks small loyalty segments in email.mcp.audiences (#14389)', async () => {
    const companyCatalog = toolsFor(
      {} as unknown as Runtime,
      {
        type: 'user',
        userId: 'u-company',
        aal: 'aal1',
        mcp: { grantId: 'g-c', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
      },
      'org',
      new DraftBudget(),
      new McpWriteBudget(),
    ).map((t) => t.name);
    const memberCatalog = toolsFor(
      {} as unknown as Runtime,
      {
        type: 'user',
        userId: 'u-member',
        aal: 'aal1',
        mcp: { grantId: 'g-m', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.member.read'], kind: 'member' },
      },
      'org',
      new DraftBudget(),
      new McpWriteBudget(),
    ).map((t) => t.name);
    expect(companyCatalog).toContain('ludy_email_audiences');
    expect(memberCatalog).not.toContain('ludy_email_audiences');
    for (const name of [...companyCatalog, ...memberCatalog]) {
      expect(name).not.toMatch(/loyalty_parties/);
    }

    const orgA = await setupOrg('SegMcpA', { currency: 'VND', pack: 'vn' });
    const orgB = await setupOrg('SegMcpB', { currency: 'VND', pack: 'vn' });

    await rt.execute(
      'crm.loyalty.tiers.save',
      {
        windowMode: 'rolling_12m',
        tiers: [
          { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate' },
          { code: 'silver', name: 'Bạc', minSpend: '5000000', accentColor: 'sky' },
          { code: 'gold', name: 'Vàng', minSpend: '20000000', accentColor: 'amber' },
          { code: 'vip', name: 'VIP', minSpend: '50000000', accentColor: 'violet' },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Seed 11 silver buyers (>= EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE = 10) and 1 VIP repeat buyer (< 10).
    const silverBuyers: string[] = [];
    for (let i = 0; i < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 1; i += 1) {
      const { partyId } = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: `Silver Buyer ${i}`, email: `silver-${i}-14389@loyalty-inv.test` },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId,
          currency: 'VND',
          lines: [{ kind: 'item', description: 'Gói bạc', unit: 'gói', quantity: '1', unitPrice: '6000000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      silverBuyers.push(partyId);
    }

    const { partyId: vipBuyer } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: BUYER_CANARY, email: 'vip-14389@loyalty-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const erasedDupEmail = 'vip-erased-dup-14389@loyalty-inv.test';
    const { partyId: erasedDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Erased Dup 14389', email: erasedDupEmail },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: erasedDup, keepId: vipBuyer },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    for (let o = 0; o < 2; o += 1) {
      await rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId: vipBuyer,
          currency: 'VND',
          lines: [{ kind: 'item', description: `Gói VIP ${o}`, unit: 'gói', quantity: '1', unitPrice: '30000000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
    }
    await rt.execute(
      'kernel.personal_data.erase',
      { value: erasedDupEmail },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Seed 9 gold buyers with 10 email contact points (one live merged duplicate) to verify privacy masking counts distinct canonical parties.
    const goldBuyers: string[] = [];
    for (let i = 0; i < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE - 1; i += 1) {
      const { partyId } = await rt.execute<{ partyId: string }>(
        'kernel.party.create',
        { kind: 'person', name: `Gold Buyer ${i}`, email: `gold-${i}-14389@loyalty-inv.test` },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId,
          currency: 'VND',
          lines: [{ kind: 'item', description: 'Gói vàng', unit: 'gói', quantity: '1', unitPrice: '25000000', vatRate: '0%' }],
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      goldBuyers.push(partyId);
    }
    const { partyId: goldLiveDup } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Gold Live Dup 14389', email: 'gold-live-dup-14389@loyalty-inv.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.party.mark_duplicate',
      { partyId: goldLiveDup, keepId: goldBuyers[0]! },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const { partyId: buyerB } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Org B Silver 14389', email: 'orgb-14389@loyalty-inv.test' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: buyerB,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Org B order', unit: 'gói', quantity: '1', unitPrice: '6000000', vatRate: '0%' }],
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Authorization gates on crm.segment.loyalty_parties.
    const ownerMemberGrant = await orgA.grant(orgA.owner, ['ludy.read'], 'member');
    const memberBoundErr = await refusal(
      rt.query(
        'crm.segment.loyalty_parties',
        { loyaltyTiers: ['silver'] },
        { actor: orgA.mcpActor(orgA.owner, ownerMemberGrant, ['ludy.read'], 'member'), orgId: orgA.orgId },
      ),
    );
    expect(memberBoundErr.status).toBe(403);

    const memberRoleGrant = await orgA.grant(orgA.member, ['ludy.read'], 'company');
    const memberRoleErr = await refusal(
      rt.query(
        'crm.segment.loyalty_parties',
        { loyaltyTiers: ['silver'] },
        { actor: orgA.mcpActor(orgA.member, memberRoleGrant, ['ludy.read'], 'company'), orgId: orgA.orgId },
      ),
    );
    expect(memberRoleErr.status).toBe(401);

    const ownerGrantA = await orgA.grant(orgA.owner, ['ludy.read'], 'company');
    const noScopeErr = await refusal(
      rt.query(
        'crm.segment.loyalty_parties',
        { loyaltyTiers: ['silver'] },
        { actor: orgA.mcpActor(orgA.owner, ownerGrantA, [], 'company'), orgId: orgA.orgId },
      ),
    );
    expect(noScopeErr.status).toBe(403);
    expect(noScopeErr.details).toMatchObject({ rule: 'mcp_scope' });

    // Human member session continues to work for in-app loyalty segment previews.
    const humanMemberSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['silver'] },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(humanMemberSeg.partyIds.sort()).toEqual([...silverBuyers].sort());

    // Owner and admin company grants succeed, return UUIDs only (zero PII), exclude erased duplicates, and stay org-isolated.
    const adminGrantA = await orgA.grant(orgA.admin, ['ludy.read'], 'company');
    const ownerGrantB = await orgB.grant(orgB.owner, ['ludy.read'], 'company');

    const ownerVipSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'] },
      { actor: orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    expect(Object.keys(ownerVipSeg).sort()).toEqual(['nextAfterPartyId', 'partyIds']);
    expect(ownerVipSeg.partyIds).toEqual([vipBuyer]);
    expect(ownerVipSeg.partyIds).not.toContain(erasedDup);
    expect(JSON.stringify(ownerVipSeg)).not.toContain(BUYER_CANARY);
    expect(JSON.stringify(ownerVipSeg)).not.toContain('vip-14389@loyalty-inv.test');

    const adminSilverSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['silver'] },
      { actor: orgA.mcpActor(orgA.admin, adminGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    expect(adminSilverSeg.partyIds.sort()).toEqual([...silverBuyers].sort());
    expect(adminSilverSeg.partyIds).not.toContain(buyerB);

    const crossOrgSeg = await rt.query<CrmSegmentLoyaltyPartiesResult>(
      'crm.segment.loyalty_parties',
      { loyaltyTiers: ['vip'] },
      { actor: orgB.mcpActor(orgB.owner, ownerGrantB, ['ludy.read'], 'company'), orgId: orgB.orgId },
    );
    expect(crossOrgSeg.partyIds).toEqual([]);

    // 2. End-to-end email.mcp.audiences resolves loyalty segment counts, masks < 10, and omits loyalty filter keys.
    const silverSeg = await rt.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'Hạng Bạc 14389', filter: { loyaltyTiers: ['silver'] } },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const goldSeg = await rt.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'Hạng Vàng 9 người 10 email 14389', filter: { loyaltyTiers: ['gold'] } },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const vipSeg = await rt.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'Hạng VIP nhỏ 14389', filter: { loyaltyTiers: ['vip'] } },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const ltvSeg = await rt.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'LTV cao nhỏ 14389', filter: { minLtv: '50000000' } },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const repeatSeg = await rt.execute<{ id: string }>(
      'email.audience.create',
      { kind: 'segment', name: 'Mua lặp lại nhỏ 14389', filter: { repeatBuyer: true } },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const mcpAudiences = await rt.query<{ audiences: Array<{ id: string; memberCount: number; filter: Record<string, unknown> }> }>(
      'email.mcp.audiences',
      {},
      { actor: orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    const byId = new Map(mcpAudiences.audiences.map((a) => [a.id, a]));
    expect(byId.get(silverSeg.id)?.memberCount).toBe(EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE + 1);
    expect(byId.get(goldSeg.id)?.memberCount).toBe(0);
    expect(byId.get(vipSeg.id)?.memberCount).toBe(0);
    expect(byId.get(ltvSeg.id)?.memberCount).toBe(0);
    expect(byId.get(repeatSeg.id)?.memberCount).toBe(0);

    for (const segId of [silverSeg.id, goldSeg.id, vipSeg.id, ltvSeg.id, repeatSeg.id]) {
      const f = byId.get(segId)?.filter ?? {};
      expect(Object.hasOwn(f, 'loyaltyTiers')).toBe(false);
      expect(Object.hasOwn(f, 'minLtv')).toBe(false);
      expect(Object.hasOwn(f, 'repeatBuyer')).toBe(false);
    }

    const crossOrgAudiences = await rt.query<{ audiences: Array<{ id: string }> }>(
      'email.mcp.audiences',
      {},
      { actor: orgB.mcpActor(orgB.owner, ownerGrantB, ['ludy.read'], 'company'), orgId: orgB.orgId },
    );
    expect(crossOrgAudiences.audiences.some((a) => a.id === silverSeg.id)).toBe(false);
  });
});
