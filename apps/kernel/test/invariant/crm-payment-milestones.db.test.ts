// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Split-Milestone & Deposit VietQR Payment Schedules on Quotes and Sales Orders
// (Issue #12627, Wave H1):
//   - Deferred DB constraint triggers enforce 2..4 tranches, contiguous positions 1..N, and sum === parent total on
//     both ludy_crm.quote_payment_milestone and ludy_crm.sales_order_payment_milestone.
//   - Human-only paid/waived enforcement at BOTH command level (crm.sales_order.mark_milestone_paid,
//     crm.sales_order.waive_milestone, crm.sales_order.dismiss_milestone_proposal) and SQL trigger level
//     (ludy_crm.sales_order_payment_milestone_guard: ORDER_MILESTONE_HUMAN_ONLY / ORDER_MILESTONE_FROZEN);
//     never auto-posts to Finance ledger.
//   - Order cancellation is refused when any milestone is paid or has an active bank-feed proposal.
//   - Cross-org RLS isolation on ludy_crm.quote_payment_milestone and ludy_crm.sales_order_payment_milestone.
//   - Zero-PII, zero-UUID, zero-internal-note public views on quoteView (/-/quote), orderView (/-/order), and
//     customerPortalView (/-/customer), with deterministic EMVCo VietQR (LDYM...) only on the next unpaid tranche,
//     Finance-off gating, and #12423 partial-collection gating.
//   - Read-only MCP tool crm.mcp.order_milestones: owner/admin company grant succeeds with zero PII and tainted=true;
//     member-bound grant is refused 403.
//   - Zero-PII Dy wake crm.wake.order_milestones + engageWakeFeed fail-closed mail_suppression post-filter.
//   - ludy_kernel.org_purge(integer) deletes both milestone tables before their parent quote/order tables.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  MILESTONE_PAYMENT_CODE_PATTERN,
  vietnamToday,
  type CustomerPortalLinkCreated,
  type CustomerPortalPublicHub,
  type Deal,
  type EngageWakeOrderMilestones,
  type McpOrderMilestonesResult,
  type OrderLinkCreated,
  type OrderPublicDocument,
  type PipelineStage,
  type Quote,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { customerPortalView } from '../../src/customer-portal-link.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { orderView } from '../../src/order-link.ts';
import { quoteView } from '../../src/quote-link.ts';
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

const SYSTEM = { type: 'system' as const, component: 'invariant.crm.payment_milestones' };
const BUYER_CANARY = 'BuyerSecretMilestone12627';
const BUYER_EMAIL_CANARY = 'buyer-secret-12627@example.com';
const BUYER_TAX_CANARY = '0319991262';
const BUYER_ADDR_CANARY = '126 Le Loi, Q1';
const PAID_NOTE_CANARY = 'InternalPaidNoteSecret12627';
const WAIVED_NOTE_CANARY = 'InternalWaivedNoteSecret12627';
const SELLER_CANARY = 'SellerShopMilestone12627';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Split-Milestone & Deposit VietQR Payment Schedules invariants (#12627)', () => {
  const dbName = `ludy_test_inv_milestones_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let worker!: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

    const commands = [...kernelCommands, ...crmCommands, ...financeCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({
      commands,
      queries,
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg() {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-milestone-12627',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@inv-milestone.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-milestone-12627',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@inv-milestone.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), SELLER_CANARY);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [
        orgId,
        member,
      ]),
    );
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1',
          [orgId],
        )
        .then((r) => r.rows[0]!.id),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1121', '0071001262700', 'VCB')`,
        [orgId, legalEntityId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.quote_setting (org_id, bank_note)
         VALUES ($1, 'VCB 0071001262700 - Ghi chu chuyen khoan')
         ON CONFLICT (org_id) DO UPDATE SET bank_note = EXCLUDED.bank_note`,
        [orgId],
      ),
    );
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, $2, 'organization', $3, $4, $5) RETURNING id",
          [orgId, BUYER_CANARY, BUYER_EMAIL_CANARY, BUYER_TAX_CANARY, BUYER_ADDR_CANARY],
        )
        .then((r) => r.rows[0]!.id),
    );

    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant_wake (org_id, grant_id, url, enabled, secret_sealed, secret_hint, schedule, created_by)
         VALUES ($1, $2, 'https://hooks.example.com/ludy', true, '{"keyId":"test","envelope":"test"}'::jsonb, 'whk_00000001', 'off', $3)`,
        [orgId, companyGrantId, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'MemberClient', 'client.example.com', ARRAY['ludy.read']::text[], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
        [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
      );
    });

    const companyMcp: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: {
        grantId: companyGrantId,
        clientId: `client-${companyGrantId}`,
        clientName: 'Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };
    const memberMcp: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: {
        grantId: memberGrantId,
        clientId: `client-${memberGrantId}`,
        clientName: 'MemberClient',
        scopes: ['ludy.read'],
        kind: 'member',
      },
    };

    const order = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency: 'VND',
        lines: [
          {
            kind: 'item',
            description: 'Goi trien khai Wave H1',
            unit: 'goi',
            quantity: '2',
            unitPrice: '1000000',
            vatRate: '10%',
          },
        ],
        milestones: [
          { label: 'Dat coc 50%', percent: '50', amount: '1100000', dueDate: vietnamToday() },
          { label: 'Nghiem thu 50%', percent: '50', amount: '1100000', dueDate: '2027-07-01' },
        ],
      },
      { actor: asUser(member), orgId },
    );

    return { orgId, owner, member, legalEntityId, partyId, order, companyGrantId, companyMcp, memberMcp };
  }

  it('enforces deferred DB constraint triggers for count (2..4), contiguous positions, and sum === total on quotes and orders', async () => {
    const s = await seedOrg();
    const today = vietnamToday();

    // 1. Order with only 1 milestone (count < 2) rejected at commit.
    const rawOrder = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId: s.partyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Goi DB trigger', unit: 'goi', quantity: '1', unitPrice: '1000000', vatRate: 'KCT' }],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );

    const runOrderSql = async (fn: (c: pg.PoolClient) => Promise<void>) => {
      const c = await pool!.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, s.member, s.orgId);
        await fn(c);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    };

    await expect(
      runOrderSql(async (c) => {
        await c.query(
          `INSERT INTO ludy_crm.sales_order_payment_milestone (org_id, order_id, position, label, amount, due_date)
           VALUES ($1, $2, 1, 'Single only', 1000000, $3)`,
          [s.orgId, rawOrder.id, today],
        );
      }),
    ).rejects.toThrow(/MILESTONE_COUNT_INVALID/);

    // 2. Order with sum != total rejected at commit.
    await expect(
      runOrderSql(async (c) => {
        await c.query(
          `INSERT INTO ludy_crm.sales_order_payment_milestone (org_id, order_id, position, label, amount, due_date)
           VALUES ($1, $2, 1, 'Dot 1', 400000, $3),
                  ($1, $2, 2, 'Dot 2', 500000, $3)`,
          [s.orgId, rawOrder.id, today],
        );
      }),
    ).rejects.toThrow(/MILESTONE_SUM_MISMATCH/);

    // 3. Order with non-contiguous positions (1 and 3) rejected at commit.
    await expect(
      runOrderSql(async (c) => {
        await c.query(
          `INSERT INTO ludy_crm.sales_order_payment_milestone (org_id, order_id, position, label, amount, due_date)
           VALUES ($1, $2, 1, 'Dot 1', 500000, $3),
                  ($1, $2, 3, 'Dot 3', 500000, $3)`,
          [s.orgId, rawOrder.id, today],
        );
      }),
    ).rejects.toThrow(/MILESTONE_POSITION_INVALID/);

    // 4. Quote milestone constraint triggers enforce count and sum === total.
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(s.owner), orgId: s.orgId });
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: s.partyId, title: 'Deal Trigger 12627', amount: '1000000', expectedClose: '2027-07-01' },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const quote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        lines: [{ kind: 'item', description: 'Goi bao gia', unit: 'goi', quantity: '1', unitPrice: '1000000', vatRate: 'KCT' }],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await expect(
      runOrderSql(async (c) => {
        await c.query(
          `INSERT INTO ludy_crm.quote_payment_milestone (org_id, quote_id, position, label, amount, due_kind)
           VALUES ($1, $2, 1, 'Dot 1', 300000, 'on_acceptance'),
                  ($1, $2, 2, 'Dot 2', 300000, 'on_acceptance')`,
          [s.orgId, quote.id],
        );
      }),
    ).rejects.toThrow(/MILESTONE_SUM_MISMATCH/);
  });

  it('enforces human-only paid/waived transitions, immutability, zero Finance auto-posting, cancel guards, and cross-org RLS', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();
    const m1 = orgA.order.milestones![0]!;
    const m2 = orgA.order.milestones![1]!;

    // 1. Cross-org RLS: Org B cannot mutate Org A's order milestones.
    await expect(
      rt.execute(
        'crm.sales_order.mark_milestone_paid',
        { orderId: orgA.order.id, milestoneId: m1.id, version: orgA.order.version },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });

    // 2. System and MCP actors are refused at command level for mark_milestone_paid, waive_milestone, dismiss_milestone_proposal.
    for (const cmd of [
      'crm.sales_order.mark_milestone_paid',
      'crm.sales_order.waive_milestone',
      'crm.sales_order.dismiss_milestone_proposal',
    ] as const) {
      await expect(
        worker.execute(
          cmd,
          { orderId: orgA.order.id, milestoneId: m1.id, version: orgA.order.version },
          { actor: SYSTEM, orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        rt.execute(
          cmd,
          { orderId: orgA.order.id, milestoneId: m1.id, version: orgA.order.version },
          { actor: orgA.companyMcp, orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // 3. Direct SQL under system context is refused by sales_order_payment_milestone_guard().
    const sysClient = await workerPool!.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
      await expect(
        sysClient.query(
          `UPDATE ludy_crm.sales_order_payment_milestone
           SET status = 'paid', paid_at = now(), paid_by = $3
           WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, m1.id, orgA.owner],
        ),
      ).rejects.toThrow(/ORDER_MILESTONE_HUMAN_ONLY/);
      await sysClient.query('ROLLBACK');
    } finally {
      await sysClient.query('ROLLBACK').catch(() => undefined);
      sysClient.release();
    }

    // 4. Direct SQL under human context rejects spoofed paid_by.
    const userClient = await pool!.connect();
    try {
      await userClient.query('BEGIN');
      await enterUser(userClient, orgA.member, orgA.orgId);
      await expect(
        userClient.query(
          `UPDATE ludy_crm.sales_order_payment_milestone
           SET status = 'paid', paid_at = now(), paid_by = $3
           WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, m1.id, orgA.owner],
        ),
      ).rejects.toThrow(/ORDER_MILESTONE_INVALID/);
      await userClient.query('ROLLBACK');
    } finally {
      await userClient.query('ROLLBACK').catch(() => undefined);
      userClient.release();
    }

    // 5. Direct human marks milestone 1 paid with internal note; Finance ledger remains untouched; cancel is blocked.
    const afterPaid1 = await rt.execute<SalesOrder>(
      'crm.sales_order.mark_milestone_paid',
      { orderId: orgA.order.id, milestoneId: m1.id, version: orgA.order.version, note: PAID_NOTE_CANARY },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterPaid1.paymentStatus).toBe('unpaid');
    expect(afterPaid1.milestoneSummary?.paidCount).toBe(1);
    expect(afterPaid1.milestoneSummary?.remainingAmount).toBe('1100000');

    const journalCount = await admin((c) =>
      c
        .query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA.orgId])
        .then((r) => Number(r.rows[0]!.n)),
    );
    expect(journalCount).toBe(0);

    // Paid milestone is frozen against SQL edits or deletion.
    const freezeClient = await pool!.connect();
    try {
      await freezeClient.query('BEGIN');
      await enterUser(freezeClient, orgA.member, orgA.orgId);
      await expect(
        freezeClient.query(
          `UPDATE ludy_crm.sales_order_payment_milestone SET status = 'pending', paid_at = NULL, paid_by = NULL WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, m1.id],
        ),
      ).rejects.toThrow(/ORDER_MILESTONE_FROZEN/);
      await freezeClient.query('ROLLBACK');
    } finally {
      await freezeClient.query('ROLLBACK').catch(() => undefined);
      freezeClient.release();
    }

    // Order cancel is refused once any milestone is paid.
    await expect(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: orgA.order.id, version: afterPaid1.version, reason: 'Khach doi y' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_MILESTONE_ALREADY_PAID' });

    // Order cancel is also refused on an unpaid order when any milestone has an active bank-feed proposal.
    const mB1 = orgB.order.milestones![0]!;
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order_payment_milestone
         SET proposed_source = 'bank_feed', proposed_ref_id = $3, proposed_amount = amount, proposed_at = now()
         WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, mB1.id, randomUUID()],
      ),
    );
    await expect(
      rt.execute(
        'crm.sales_order.cancel',
        { orderId: orgB.order.id, version: orgB.order.version, reason: 'Huy khi dang co de xuat' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSAL_PENDING' });

    // Waiving m2 writes waivedNote and sets remainingAmount to 0 without marking order paid.
    const afterWaive2 = await rt.execute<SalesOrder>(
      'crm.sales_order.waive_milestone',
      { orderId: orgA.order.id, milestoneId: m2.id, version: afterPaid1.version, note: WAIVED_NOTE_CANARY },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterWaive2.paymentStatus).toBe('unpaid');
    expect(afterWaive2.milestoneSummary?.waivedCount).toBe(1);
    expect(afterWaive2.milestoneSummary?.remainingAmount).toBe('0');
  });

  it('keeps public quote, order, and customer portal views zero-PII, zero-UUID, zero-note, with deterministic next-unpaid VietQR and Finance/partial gating', async () => {
    const s = await seedOrg();
    const m1 = s.order.milestones![0]!;
    const m2 = s.order.milestones![1]!;
    expect(m1.paymentCode).toMatch(MILESTONE_PAYMENT_CODE_PATTERN);
    expect(m2.paymentCode).toMatch(MILESTONE_PAYMENT_CODE_PATTERN);

    // Mark m1 paid with an internal note so m2 becomes the next unpaid tranche.
    await rt.execute<SalesOrder>(
      'crm.sales_order.mark_milestone_paid',
      { orderId: s.order.id, milestoneId: m1.id, version: s.order.version, note: PAID_NOTE_CANARY },
      { actor: asUser(s.member), orgId: s.orgId },
    );

    // 1. Order public page (/-/order#<token>).
    const orderLink = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: s.order.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const orderDoc = (await orderView(rt, { token: orderLink.token })) as OrderPublicDocument;
    expect(orderDoc).not.toBeNull();
    expect(orderDoc.milestones?.length).toBe(2);
    expect(orderDoc.milestones?.[0]?.status).toBe('paid');
    expect(orderDoc.milestones?.[0]?.vietQr?.status).toBe('paid');
    expect(orderDoc.milestones?.[1]?.status).toBe('pending');
    expect(orderDoc.milestones?.[1]?.vietQr?.status).toBe('pending');
    expect(orderDoc.milestones?.[1]?.vietQr?.transferCode).toBe(m2.paymentCode);
    expect(orderDoc.milestones?.[1]?.vietQr?.qrData).toContain(m2.paymentCode!);
    expect(orderDoc.milestoneSummary?.paidCount).toBe(1);
    expect(orderDoc.milestoneSummary?.remainingAmount).toBe('1100000');

    const orderJson = JSON.stringify(orderDoc);
    for (const canary of [
      BUYER_CANARY,
      BUYER_EMAIL_CANARY,
      BUYER_TAX_CANARY,
      BUYER_ADDR_CANARY,
      PAID_NOTE_CANARY,
      s.orgId,
      s.order.id,
      m1.id,
      m2.id,
      s.partyId,
    ]) {
      expect(orderJson, canary).not.toContain(canary);
    }
    expect(UUID_RE.test(orderJson)).toBe(false);

    // 2. Customer Hub (/-/customer#<token>).
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const portalHub = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    expect(portalHub).not.toBeNull();
    const portalOrder = portalHub.orders.find((o) => o.number === s.order.number);
    expect(portalOrder?.milestones?.length).toBe(2);
    expect(portalOrder?.milestones?.[1]?.vietQr?.transferCode).toBe(m2.paymentCode);
    const portalJson = JSON.stringify(portalHub);
    expect(portalJson).not.toContain(PAID_NOTE_CANARY);
    expect(portalJson).not.toContain(BUYER_EMAIL_CANARY);
    expect(UUID_RE.test(portalJson)).toBe(false);

    // 3. Sent quote public page (/-/quote#<token>) with milestones.
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(s.owner), orgId: s.orgId });
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: s.partyId, title: 'Deal Public Quote 12627', amount: '2200000', expectedClose: '2027-07-01' },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const quoteDraft = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        lines: [{ kind: 'item', description: 'Goi bao gia H1', unit: 'goi', quantity: '2', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const quoteWithMs = await rt.execute<Quote>(
      'crm.quote.set_milestones',
      {
        quoteId: quoteDraft.id,
        version: quoteDraft.version,
        milestones: [
          { label: 'Dat coc 30%', percent: '30', amount: '660000', dueKind: 'on_acceptance' },
          { label: 'Thanh toan 70%', percent: '70', amount: '1540000', dueKind: 'days_after_order', dueDays: 14 },
        ],
      },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const sentQuote = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: quoteWithMs.id, version: quoteWithMs.version, via: 'link' },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const quoteLink = await rt.execute<QuoteLinkCreated>(
      'crm.quote.create_link',
      { quoteId: sentQuote.quote.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const quoteDoc = (await quoteView(rt, { token: quoteLink.token })) as QuoteDocument;
    expect(quoteDoc).not.toBeNull();
    expect(quoteDoc.milestones?.length).toBe(2);
    expect(quoteDoc.milestones?.[0]?.vietQr?.status).toBe('pending');
    expect(quoteDoc.milestones?.[0]?.vietQr?.transferCode).toMatch(MILESTONE_PAYMENT_CODE_PATTERN);
    expect(quoteDoc.milestones?.[1]?.vietQr).toBeNull();
    expect(UUID_RE.test(JSON.stringify(quoteDoc.milestones))).toBe(false);

    // 4. Finance-off hides milestone VietQR on quote, order, and portal while preserving schedule metadata.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1", [s.orgId]));
    const finOffOrder = (await orderView(rt, { token: orderLink.token })) as OrderPublicDocument;
    expect(finOffOrder.milestones?.every((m) => m.vietQr === null)).toBe(true);
    const finOffPortal = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    expect(finOffPortal.orders.find((o) => o.number === s.order.number)?.milestones?.every((m) => m.vietQr === null)).toBe(true);
    const finOffQuote = (await quoteView(rt, { token: quoteLink.token })) as QuoteDocument;
    expect(finOffQuote.milestones?.every((m) => m.vietQr === null)).toBe(true);
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1", [s.orgId]));

    // 5. Pending bank-feed proposal on a milestone withholds pending VietQR & bankNote on orderView, portalView, and accepted quoteView.
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order_payment_milestone
         SET proposed_source = 'bank_feed', proposed_ref_id = $3, proposed_amount = amount, proposed_at = now()
         WHERE org_id = $1 AND id = $2`,
        [s.orgId, m2.id, randomUUID()],
      ),
    );
    const proposedOrderDoc = (await orderView(rt, { token: orderLink.token })) as OrderPublicDocument;
    expect(proposedOrderDoc.milestones?.[1]?.vietQr).toBeNull();
    expect(proposedOrderDoc.seller.bankNote).toBeNull();
    const proposedPortal = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    expect(proposedPortal.orders.find((o) => o.number === s.order.number)?.milestones?.[1]?.vietQr).toBeNull();
    expect(proposedPortal.seller.bankNote).toBeNull();
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order_payment_milestone
         SET proposed_source = NULL, proposed_ref_id = NULL, proposed_amount = NULL, proposed_at = NULL
         WHERE org_id = $1 AND id = $2`,
        [s.orgId, m2.id],
      ),
    );

    // 6. Partial payment_collection_intent (#12423) hides pending milestone VietQR.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status)
         VALUES ($1, $2, $3, 'tingee', 'sales_order', $4, 2200000, 500000, 'VND', 'partial')`,
        [s.orgId, randomUUID(), s.legalEntityId, s.order.id],
      ),
    );
    const partialOrderDoc = (await orderView(rt, { token: orderLink.token })) as OrderPublicDocument;
    expect(partialOrderDoc.hasPartialCollection).toBe(true);
    expect(partialOrderDoc.milestones?.[1]?.vietQr).toBeNull();
    const partialPortal = (await customerPortalView(rt, { token: portalLink.token })) as CustomerPortalPublicHub;
    expect(partialPortal.orders.find((o) => o.number === s.order.number)?.milestones?.[1]?.vietQr).toBeNull();

    // Also verify accepted quoteView linked to a sales order with a proposed milestone withholds VietQR & bankNote.
    const acceptedFromQuote = await rt.execute<{ orderId: string | null }>(
      'crm.quote.accept',
      { quoteId: sentQuote.quote.id, version: sentQuote.quote.version, acceptedOn: vietnamToday(), acceptedVia: 'in_person' },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const acceptedOrder = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: acceptedFromQuote.orderId! },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_crm.sales_order_payment_milestone
         SET proposed_source = 'bank_feed', proposed_ref_id = $3, proposed_amount = amount, proposed_at = now()
         WHERE org_id = $1 AND id = $2`,
        [s.orgId, acceptedOrder.milestones![0]!.id, randomUUID()],
      ),
    );
    const proposedQuoteDoc = (await quoteView(rt, { token: quoteLink.token })) as QuoteDocument;
    expect(proposedQuoteDoc.milestones?.every((m) => m.vietQr === null)).toBe(true);
    expect(proposedQuoteDoc.seller.bankNote).toBeNull();
  });

  it('scopes crm.mcp.order_milestones, enforces fail-closed mail_suppression on engage.order_milestone_due, and wires org_purge order', async () => {
    const s = await seedOrg();
    const m1 = s.order.milestones![0]!;

    // 1. Read-only MCP tool crm.mcp.order_milestones: company grant succeeds with zero PII & tainted=true; member grant refused 403.
    const mcpResult = await rt.query<McpOrderMilestonesResult>(
      'crm.mcp.order_milestones',
      { orderId: s.order.id },
      { actor: s.companyMcp, orgId: s.orgId },
    );
    expect(mcpResult.tainted).toBe(true);
    expect(mcpResult.milestones.length).toBe(2);
    expect(JSON.stringify(mcpResult)).not.toContain(BUYER_CANARY);
    expect(JSON.stringify(mcpResult)).not.toContain(BUYER_EMAIL_CANARY);

    await expect(
      rt.query('crm.mcp.order_milestones', { orderId: s.order.id }, { actor: s.memberMcp, orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 2. Wake query crm.wake.order_milestones returns due_soon/overdue zero-PII items.
    const wakeRead = await rt.query<EngageWakeOrderMilestones>(
      'crm.wake.order_milestones',
      {},
      { actor: s.companyMcp, orgId: s.orgId },
    );
    expect(wakeRead.milestones.some((item) => item.milestoneId === m1.id)).toBe(true);
    expect(JSON.stringify(wakeRead)).not.toContain(BUYER_CANARY);
    expect(JSON.stringify(wakeRead)).not.toContain(BUYER_EMAIL_CANARY);

    // 3. engageWakeFeed post-filters partyIds through SYSTEM-only kernel.mail.suppressed_parties (fail-closed).
    const wakeFeed = engageWakeFeed(worker);
    const wakeGrant = { orgId: s.orgId, grantId: s.companyGrantId, userId: s.owner };
    const wakePlan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: [] as string[],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const beforeSuppress = await wakeFeed.read(wakeGrant, wakePlan);
    const matchedEvent = beforeSuppress.find(
      (ev) => ev.type === 'engage.order_milestone_due' && ev.data.milestone_id === m1.id,
    );
    expect(matchedEvent).toBeDefined();
    expect(JSON.stringify(matchedEvent)).not.toContain(BUYER_CANARY);
    expect(JSON.stringify(matchedEvent)).not.toContain(BUYER_EMAIL_CANARY);

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, id, to_hash, scope, reason)
         VALUES ($1, $2, ludy_kernel.mail_address_hash($3), 'marketing', 'unsubscribe_all')`,
        [s.orgId, randomUUID(), BUYER_EMAIL_CANARY],
      ),
    );
    const afterSuppress = await wakeFeed.read(wakeGrant, wakePlan);
    expect(
      afterSuppress.some((ev) => ev.type === 'engage.order_milestone_due' && ev.data.milestone_id === m1.id),
    ).toBe(false);

    // 4. Verify ludy_kernel.org_purge(integer) deletes both milestone child tables BEFORE their parents.
    const purgeDef = await admin((c) =>
      c
        .query<{ def: string }>("SELECT pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) AS def")
        .then((r) => r.rows[0]?.def ?? ''),
    );
    const delOrderMs = purgeDef.indexOf("'ludy_crm.sales_order_payment_milestone'");
    const delOrder = purgeDef.indexOf("'ludy_crm.sales_order'");
    const delQuoteMs = purgeDef.indexOf("'ludy_crm.quote_payment_milestone'");
    const delQuote = purgeDef.indexOf("'ludy_crm.quote'");
    expect(delOrderMs).toBeGreaterThan(-1);
    expect(delOrder).toBeGreaterThan(delOrderMs);
    expect(delQuoteMs).toBeGreaterThan(-1);
    expect(delQuote).toBeGreaterThan(delQuoteMs);
  });

  it('fails closed on crm.sales_order.set_milestones when caller lacks legal-entity collection visibility (#12627)', async () => {
    const s = await seedOrg();
    const branchId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh Inv 12627', 'branch', $2) RETURNING id",
          [s.orgId, s.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    const scopedMember = await upsertIdentity(db, {
      issuer: 'inv-milestone-12627',
      subject: `scoped-${randomUUID()}`,
      email: `scoped-${randomUUID().slice(0, 8)}@inv-milestone.test`,
      name: null,
    });
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [
        s.orgId,
        scopedMember,
      ]);
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [s.orgId, scopedMember, branchId, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status)
         VALUES ($1, $2, $3, 'tingee', 'sales_order', $4, 2200000, 500000, 'VND', 'partial')`,
        [s.orgId, randomUUID(), s.legalEntityId, s.order.id],
      );
    });

    // Legal-entity-scoped member receives NULL from sales_order_has_collection and must be refused 403 FORBIDDEN.
    await expect(
      rt.execute(
        'crm.sales_order.set_milestones',
        {
          orderId: s.order.id,
          version: s.order.version,
          milestones: [
            { label: 'Overwrite 1', percent: '40', amount: '880000', dueDate: vietnamToday() },
            { label: 'Overwrite 2', percent: '60', amount: '1320000', dueDate: '2027-07-15' },
          ],
        },
        { actor: asUser(scopedMember), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner with collection visibility sees partial collection and is refused 409 ORDER_PAYMENT_PROPOSED.
    await expect(
      rt.execute(
        'crm.sales_order.set_milestones',
        {
          orderId: s.order.id,
          version: s.order.version,
          milestones: [],
        },
        { actor: asUser(s.owner), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED', status: 409 });

    // Existing milestones remain untouched.
    const unchanged = await rt.query<SalesOrder>(
      'crm.sales_order.get',
      { orderId: s.order.id },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(unchanged.milestones?.map((m) => m.amount)).toEqual(['1100000', '1100000']);
  });
});
