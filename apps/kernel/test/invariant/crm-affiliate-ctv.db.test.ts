// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy, concurrency, RBAC, append-only ledger, anti-self-purchase,
// Customer Hub zero-PII/zero-UUID, MCP/R2, PDPL, and org_purge invariants for
// External Collaborator (CTV / KOC) Affiliate Tracking Links and Monthly Commission Statements (#12847, Wave I3).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  currentVietnamMonth,
  type AffiliateAttributeOrderResult,
  type AffiliatePartnerView,
  type AffiliateSettleMonthResult,
  type CustomerPortalLinkCreated,
  type EngageWakeAffiliateSettlements,
  type PersonalDataErasure,
  type PersonalDataResult,
  type PipelineStage,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type McpAffiliatesResult } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { customerPortalView } from '../../src/customer-portal-link.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { enterUser } from './fixtures/context-token.ts';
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

const NOTE_CANARY = 'AffiliateStaffSecretNote12847';
const HANDOFF_CANARY = 'FinanceHandoffSecret12847';
const BUYER_NAME_CANARY = 'AffiliateBuyerSecret12847';
const BUYER_EMAIL_CANARY = 'aff-buyer-secret-12847@example.test';
const BUYER_PHONE_CANARY = '0908812847';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('External Collaborator (CTV / KOC) Affiliate Commissions Security Invariants (#12847)', () => {
  const dbName = `ludy_test_inv_affiliate_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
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

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-affiliate-12847',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-affiliate-12847',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Member ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-affiliate-12847',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Studio ${label}`);
    const ctvEmail = `${label}-ctv-12847@example.test`.toLowerCase();
    const { ctvPartyId, buyerPartyId } = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgId, member, viewer],
      );
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901112847')
         RETURNING id`,
        [orgId, `CTV Partner ${label}`, ctvEmail],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, $4)
         RETURNING id`,
        [orgId, `${BUYER_NAME_CANARY}-${label}`, `${label}-${BUYER_EMAIL_CANARY}`, BUYER_PHONE_CANARY],
      );
      return { ctvPartyId: p1.rows[0]!.id, buyerPartyId: p2.rows[0]!.id };
    });
    return { orgId, owner, member, viewer, ctvPartyId, buyerPartyId, ctvEmail };
  }

  async function createPaidOrder(
    orgId: string,
    owner: string,
    buyerPartyId: string,
    unitPrice = '1000000',
    affiliatePartnerId?: string,
  ): Promise<SalesOrder> {
    const actor = asUser(owner);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor, orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const deal = await rt.execute<{ id: string }>(
      'crm.deal.create',
      {
        title: `Order Deal ${randomUUID().slice(0, 6)}`,
        stageId: openStage.id,
        partyId: buyerPartyId,
        amount: unitPrice,
        currency: 'VND',
        expectedClose: '2027-07-01',
      },
      { actor, orgId },
    );
    const created = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        dealId: deal.id,
        partyId: buyerPartyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Combo San Pham', unit: 'bo', quantity: '1', unitPrice, vatRate: '0%' }],
      },
      { actor, orgId },
    );
    if (affiliatePartnerId) {
      await rt.execute<AffiliateAttributeOrderResult>(
        'crm.affiliate.attribute_order',
        { salesOrderId: created.id, affiliatePartnerId },
        { actor, orgId },
      );
    }
    const fresh = await rt.query<SalesOrder>('crm.sales_order.get', { orderId: created.id }, { actor, orgId });
    await rt.execute(
      'crm.sales_order.confirm_payment',
      { orderId: created.id, version: fresh.version, mode: 'manual' },
      { actor, orgId },
    );
    return rt.query<SalesOrder>('crm.sales_order.get', { orderId: created.id }, { actor, orgId });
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
    pool = createDbPool({ connectionString: appUrl.toString(), max: 10 }, dbIds);
    db = createDb(pool);

    const wUrl = new URL(adminUrl);
    wUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces owner/admin RBAC, cross-org RLS isolation, anti-self-purchase, append-only ledger, and partner immutability', async () => {
    const orgA = await seedOrg('rbac-a');
    const orgB = await seedOrg('rbac-b');

    // Member and viewer cannot register an affiliate partner (owner/admin only).
    await expect(
      rt.execute(
        'crm.affiliate.partner_register',
        { partyId: orgA.ctvPartyId, code: 'CTVMEM', rateKind: 'percent', rateValue: '10' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.affiliate.partner_register',
        { partyId: orgA.ctvPartyId, code: 'CTVVIEW', rateKind: 'percent', rateValue: '10' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const partnerA = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: orgA.ctvPartyId,
        code: 'ctv_lan_01',
        rateKind: 'percent',
        rateValue: '10',
        note: NOTE_CANARY,
        financeHandoffNote: HANDOFF_CANARY,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(partnerA.code).toBe('CTV_LAN_01');

    // Member and viewer cannot update, pause, or settle.
    await expect(
      rt.execute(
        'crm.affiliate.partner_update',
        { affiliatePartnerId: partnerA.id, rateKind: 'percent', rateValue: '12' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.affiliate.partner_set_status',
        { affiliatePartnerId: partnerA.id, status: 'paused' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.affiliate.settle_month',
        {
          affiliatePartnerId: partnerA.id,
          statementMonth: currentVietnamMonth(),
          expectedNetPayableVnd: '100000',
          payoutRef: 'REF-FORBIDDEN',
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org isolation: Org B cannot read or mutate Org A's partner.
    await expect(
      rt.query('crm.affiliate.partner_get', { affiliatePartnerId: partnerA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'AFFILIATE_PARTNER_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.affiliate.partner_set_status',
        { affiliatePartnerId: partnerA.id, status: 'paused' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_PARTNER_NOT_FOUND', status: 404 });

    // Anti-self-purchase: CTV cannot earn commission on their own order.
    const selfOrder = await createPaidOrder(orgA.orgId, orgA.owner, orgA.ctvPartyId, '500000');
    await expect(
      rt.execute(
        'crm.affiliate.attribute_order',
        { salesOrderId: selfOrder.id, affiliatePartnerId: partnerA.id },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'AFFILIATE_SELF_PURCHASE_FORBIDDEN', status: 422 });

    // Create a legitimate attributed paid order so a ledger row exists for SQL privilege checks.
    await createPaidOrder(orgA.orgId, orgA.owner, orgA.buyerPartyId, '1000000', partnerA.id);

    // Direct SQL under ludy_app in user context refuses DELETE on affiliate_partner,
    // UPDATE/DELETE on affiliate_commission_ledger, and immutable partner column edits.
    const appClient = await pool!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query('DELETE FROM ludy_crm.affiliate_partner WHERE org_id = $1::uuid AND id = $2::uuid', [orgA.orgId, partnerA.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query("UPDATE ludy_crm.affiliate_commission_ledger SET note = 'tampered' WHERE org_id = $1::uuid AND affiliate_partner_id = $2::uuid", [orgA.orgId, partnerA.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query('DELETE FROM ludy_crm.affiliate_commission_ledger WHERE org_id = $1::uuid AND affiliate_partner_id = $2::uuid', [orgA.orgId, partnerA.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query("UPDATE ludy_crm.affiliate_partner SET code = 'HACKED', code_norm = 'HACKED' WHERE org_id = $1::uuid AND id = $2::uuid", [orgA.orgId, partnerA.id]),
      ).rejects.toThrow(/AFFILIATE_PARTNER_IMMUTABLE/);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }
  });

  it('prevents double monthly settlement under concurrent settle_month calls via FOR UPDATE lock and partial unique index', async () => {
    const org = await seedOrg('concurrent');
    const partner = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      { partyId: org.ctvPartyId, code: 'CTVRACE', rateKind: 'percent', rateValue: '10' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await createPaidOrder(org.orgId, org.owner, org.buyerPartyId, '2000000', partner.id);
    const month = currentVietnamMonth();

    // Fire 4 concurrent settle_month calls: strictly 1 succeeds, 3 fail with AFFILIATE_MONTH_ALREADY_SETTLED.
    const attempts = Array.from({ length: 4 }, (_, i) =>
      rt.execute<AffiliateSettleMonthResult>(
        'crm.affiliate.settle_month',
        {
          affiliatePartnerId: partner.id,
          statementMonth: month,
          expectedNetPayableVnd: '200000',
          payoutRef: `VCB-RACE-${i}`,
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    );
    const settled = await Promise.allSettled(attempts);
    const succeeded = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(3);

    const rows = await admin((c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM ludy_crm.affiliate_commission_ledger
         WHERE org_id = $1::uuid AND affiliate_partner_id = $2::uuid AND statement_month = $3 AND entry_kind = 'settlement'`,
        [org.orgId, partner.id, month],
      ),
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
  });

  it('enforces zero buyer PII & zero UUIDs on Customer Hub CTV card, zero-PII MCP/wake, R2 proposal gate, PDPL erasure, and org_purge', async () => {
    const orgA = await seedOrg('hub-mcp-a');
    const orgB = await seedOrg('hub-mcp-b');

    const partnerA = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      {
        partyId: orgA.ctvPartyId,
        code: 'CTV_HUB_A',
        rateKind: 'percent',
        rateValue: '10',
        note: NOTE_CANARY,
        financeHandoffNote: HANDOFF_CANARY,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const partnerB = await rt.execute<AffiliatePartnerView>(
      'crm.affiliate.partner_register',
      { partyId: orgB.ctvPartyId, code: 'CTV_HUB_B', rateKind: 'fixed_vnd', rateValue: '50000' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    await createPaidOrder(orgA.orgId, orgA.owner, orgA.buyerPartyId, '1500000', partnerA.id);
    const month = currentVietnamMonth();

    // 1. Customer Hub CTV card exposes zero buyer PII, zero staff notes, and zero internal UUIDs.
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: orgA.ctvPartyId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const hub = await customerPortalView(rt, { token: portalLink.token });
    expect(hub).not.toBeNull();
    expect(hub?.affiliate).not.toBeNull();
    expect(hub?.affiliate?.code).toBe('CTV_HUB_A');
    expect(hub?.affiliate?.currentMonthOrders).toBe(1);
    expect(hub?.affiliate?.currentMonthNet).toBe('150000');

    const hubSerialized = JSON.stringify(hub?.affiliate);
    expect(hubSerialized).not.toContain(BUYER_NAME_CANARY);
    expect(hubSerialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(hubSerialized).not.toContain(BUYER_PHONE_CANARY);
    expect(hubSerialized).not.toContain(NOTE_CANARY);
    expect(hubSerialized).not.toContain(HANDOFF_CANARY);
    expect(hubSerialized).not.toContain(orgA.orgId);
    expect(hubSerialized).not.toContain(orgA.ctvPartyId);
    expect(hubSerialized).not.toContain(orgA.buyerPartyId);
    expect(hubSerialized).not.toContain(partnerA.id);
    expect(hubSerialized).not.toMatch(UUID_RE);

    // 2. Zero-PII MCP read & wake read (owner/admin company grant only) + R2 Dy proposal tool.
    const grantId = randomUUID();
    const oauthGrantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'c-aff', 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4::uuid, now(), now() + interval '30 days', $3::uuid, 'company', NULL)`,
        [orgA.orgId, grantId, orgA.owner, oauthGrantId],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'c-aff', clientName: 'Dy', kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'] },
    };

    const mcpRead = await rt.query<McpAffiliatesResult>('crm.mcp.affiliates', { statementMonth: month }, { actor: mcpActor, orgId: orgA.orgId });
    expect(mcpRead.tainted).toBe(true);
    expect(mcpRead.partners).toHaveLength(1);
    expect(mcpRead.partners[0]?.affiliatePartnerId).toBe(partnerA.id);
    const mcpSerialized = JSON.stringify(mcpRead);
    expect(mcpSerialized).not.toContain(BUYER_NAME_CANARY);
    expect(mcpSerialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(mcpSerialized).not.toContain(orgA.ctvEmail);
    expect(mcpSerialized).not.toContain(NOTE_CANARY);
    expect(mcpSerialized).not.toContain(HANDOFF_CANARY);

    // Wake ignores the still-open current month and only surfaces closed past months with positive net payable.
    const wakeOpenMonth = await rt.query<EngageWakeAffiliateSettlements>('crm.wake.affiliates', {}, { actor: mcpActor, orgId: orgA.orgId });
    expect(wakeOpenMonth.due).toEqual([]);

    const year = Number.parseInt(month.slice(0, 4), 10);
    const mNum = Number.parseInt(month.slice(5, 7), 10);
    const prevMonth =
      mNum === 1 ? `${String(year - 1).padStart(4, '0')}-12` : `${String(year).padStart(4, '0')}-${String(mNum - 1).padStart(2, '0')}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.affiliate_commission_ledger
           (org_id, affiliate_partner_id, statement_month, entry_kind, amount, currency, order_net_base, rate_kind, rate_value, note, actor_user_id)
         VALUES ($1::uuid, $2::uuid, $3, 'accrual', 150000.0000, 'VND', 1500000.0000, 'percent', 10.0000, 'Closed prior month accrual for wake test', $4::uuid)`,
        [orgA.orgId, partnerA.id, prevMonth, orgA.owner],
      ),
    );
    const wakeRead = await rt.query<EngageWakeAffiliateSettlements>('crm.wake.affiliates', {}, { actor: mcpActor, orgId: orgA.orgId });
    expect(wakeRead.due).toHaveLength(1);
    expect(wakeRead.due[0]?.affiliatePartnerId).toBe(partnerA.id);
    expect(wakeRead.due[0]?.periodStart).toBe(`${prevMonth}-01`);
    expect(JSON.stringify(wakeRead)).not.toContain(orgA.ctvEmail);
    expect(JSON.stringify(wakeRead)).not.toContain('CTV_HUB_A');

    // Dy proposal tool creates a pending R2 proposal (never sends directly).
    const tool = toolsFor(rt, mcpActor, orgA.orgId, new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_crm_affiliate_send_settlement_notice',
    );
    expect(tool).toBeDefined();
    const proposed = (await tool!.read({ affiliatePartnerId: partnerA.id, statementMonth: month })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    // 3. PDPL find & erase scrubs partner notes, pauses partner, sets erased_at, and preserves append-only ledger FK.
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: orgA.ctvEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.affiliate_partner.note')).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_crm.affiliate_partner.finance_handoff_note')).toBe(true);

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: orgA.ctvEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.affiliate_partner.note' && e.rows >= 1)).toBe(true);

    const afterErase = await admin((c) =>
      c.query<{ status: string; note: string | null; finance_handoff_note: string | null; erased_at: Date | null }>(
        `SELECT status, note, finance_handoff_note, erased_at FROM ludy_crm.affiliate_partner WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA.orgId, partnerA.id],
      ),
    );
    expect(afterErase.rows[0]?.status).toBe('paused');
    expect(afterErase.rows[0]?.note).toBeNull();
    expect(afterErase.rows[0]?.finance_handoff_note).toBeNull();
    expect(afterErase.rows[0]?.erased_at).not.toBeNull();

    // 4. org_purge(30) under ludy_worker deletes Org A's affiliate ledger (including self-referencing clawbacks) and partner while keeping Org B intact.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_crm.affiliate_commission_ledger
           (org_id, affiliate_partner_id, statement_month, entry_kind, amount, currency, source_ledger_id, note)
         SELECT org_id, affiliate_partner_id, statement_month, 'clawback', -10000.0000, 'VND', id, 'Self-ref clawback for org_purge test'
         FROM ludy_crm.affiliate_commission_ledger
         WHERE org_id = $1::uuid AND affiliate_partner_id = $2::uuid AND entry_kind = 'accrual'
         LIMIT 1`,
        [orgA.orgId, partnerA.id],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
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
    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purged = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.affiliate_commission_ledger'] ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.affiliate_partner'] ?? 0)).toBe(1);
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      await workerClient.end();
    }

    const remaining = await admin((c) =>
      c.query<{ a: string; b: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.affiliate_partner WHERE org_id = $1::uuid) AS a,
                (SELECT count(*)::text FROM ludy_crm.affiliate_partner WHERE org_id = $2::uuid) AS b`,
        [orgA.orgId, orgB.orgId],
      ),
    );
    expect(Number(remaining.rows[0]!.a)).toBe(0);
    expect(Number(remaining.rows[0]!.b)).toBe(1);
    expect(partnerB.id).toBeTruthy();
  });
});
