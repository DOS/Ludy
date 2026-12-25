// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Sales Order Returns, Exchanges & Warranty Claims (Issue #12631, Wave H5):
//   - Cross-org RLS isolation: Org B cannot read, decide, close, or create replacement drafts for Org A's claims.
//   - Guard trigger ludy_crm.order_return_claim_guard: blocks mutating immutable columns while permitting valid updates & no-op UPDATE.
//   - Strict RBAC: viewer gets 403 FORBIDDEN on create, decide, close, create_replacement_draft, and draftTriageForOrderReturn.
//   - Delivered-order check, quantity <= delivered, warranty_months required for warranty claims, single open claim per line.
//   - Public Order Page (/-/order#<token>) and Customer Hub (/-/customer#<token>): zero raw UUIDs and zero buyer PII in public views,
//     XOR-masked targetRef rejects forged/wrong-order refs with opaque null, uniform opaque null on invalid/revoked/CRM-off/PDPL-erased tokens.
//   - Zero Finance ledger side effects: approving refund_pending or creating a replacement draft NEVER inserts journal_entry rows.
//   - PDPL find & erase: scrubs reason to redacted text, clears evidence_note/resolution_note, stamps erased_at, hides from queue & public views.
//   - org_purge(30) under ludy_worker cleanly deletes Org A's order_return_claim rows without touching Org B.
//   - Zero-PII crm.wake.order_return_claims + crmOrderReturnClaimItems (engage.order_return_claim_received),
//     owner/admin company-grant scoping on crm.mcp.order_return_claims, and AI kill switches on draftTriageForOrderReturn.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerPortalLinkCreated,
  EngageWakeCrmOrderReturnClaims,
  McpOrderReturnClaimsResult,
  OrderLinkCreated,
  OrderReturnClaimItem,
  OrderReturnClaimListResult,
  OrderReturnClaimReplacementCreated,
  SalesOrder,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { crmOrderReturnAi, draftTriageForOrderReturn } from '../../src/crm-order-return-ai.ts';
import { customerPortalReturnClaimSubmit, customerPortalView } from '../../src/customer-portal-link.ts';
import { crmOrderReturnClaimItems } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { orderReturnClaimSubmit, orderView } from '../../src/order-link.ts';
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

const BUYER_EMAIL_CANARY = 'returns-secret-12631@example.com';
const BUYER_PHONE_CANARY = '0909123456';
const BUYER_ADDR_CANARY = '88 Le Loi, Q1';
const REASON_CANARY = 'REASON-SECRET-12631-CRACKED-SCREEN';
const EVIDENCE_CANARY = 'EVIDENCE-SECRET-12631-SERIAL-XYZ';
const RESOLUTION_CANARY = 'RESOLUTION-SECRET-12631-INTERNAL-NOTE';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DAY = 86_400_000;

suite('Sales Order Returns, Exchanges & Warranty Claims security invariants (#12631)', () => {
  const dbName = `ludy_test_inv_returns_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let db!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string, opts: { mfa?: boolean; sessionId?: string } = {}): UserActor => ({
    type: 'user',
    userId,
    aal: opts.mfa ? 'aal2' : 'aal1',
    ...(opts.mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    workerUrl = login('ludy_worker', 'test-worker-pw');
    db = createDb(appPool);

    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-returns-12631',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@inv-returns.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-returns-12631',
      subject: `admin-${label}-${randomUUID()}`,
      email: `admin-${label}-${randomUUID().slice(0, 8)}@inv-returns.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-returns-12631',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@inv-returns.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-returns-12631',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@inv-returns.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Returns Shop ${label}`);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );

    const partyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, address)
         VALUES ($1, $2, 'person', 'Nguyen Bao Han', $3, $4, $5)`,
        [orgId, partyId, BUYER_EMAIL_CANARY, BUYER_PHONE_CANARY, BUYER_ADDR_CANARY],
      ),
    );

    const createOrder = async (opts: { desc: string; quantity?: string; warrantyMonths?: number | null }) =>
      rt.execute<SalesOrder>(
        'crm.sales_order.create_direct',
        {
          partyId,
          currency: 'VND',
          lines: [
            {
              kind: 'item',
              description: opts.desc,
              unit: 'cai',
              quantity: opts.quantity ?? '2',
              unitPrice: '1200000',
              vatRate: '10%',
              ...(opts.warrantyMonths !== undefined ? { warrantyMonths: opts.warrantyMonths } : {}),
            },
          ],
        },
        { actor: asUser(member), orgId },
      );

    const deliverLine = async (orderId: string, lineNo: number, quantity?: string) =>
      rt.execute(
        'crm.sales_order.deliver',
        { orderId, lineNo, ...(quantity ? { quantity } : {}) },
        { actor: asUser(member), orgId },
      );

    return { orgId, owner, admin: adminUser, member, viewer, partyId, createOrder, deliverLine };
  }

  it('enforces delivered-order gate, RBAC, guard trigger, zero-UUID/zero-PII public surfaces, XOR targetRef, zero Finance auto-posting, and PDPL erasure', async () => {
    const s = await seedOrg('A');
    const orderWarranty = await s.createOrder({ desc: 'May pha ca phe Mini', quantity: '2', warrantyMonths: 12 });
    const orderNoWarranty = await s.createOrder({ desc: 'Ly su trang', quantity: '1', warrantyMonths: null });

    const orderLink = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: orderWarranty.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const noWarrantyLink = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: orderNoWarranty.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const portalLink = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: s.partyId },
      { actor: asUser(s.member), orgId: s.orgId },
    );

    // 1. Undelivered order lines are rejected on both internal create and public order/portal submit.
    await expect(
      rt.execute(
        'crm.order_return_claim.create',
        { salesOrderId: orderWarranty.id, lineNo: 1, claimType: 'warranty', quantity: '1', reason: 'Not delivered yet' },
        { actor: asUser(s.member), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_LINE_NOT_DELIVERED' });

    await expect(
      orderReturnClaimSubmit(rt, {
        token: orderLink.token,
        lineNo: 1,
        claimType: 'warranty',
        quantity: '1',
        reason: 'Not delivered yet',
      }),
    ).rejects.toMatchObject({ code: 'ORDER_LINE_NOT_DELIVERED' });

    // Deliver both orders.
    await s.deliverLine(orderWarranty.id, 1, '1');
    await s.deliverLine(orderNoWarranty.id, 1, '1');

    // 2. Over-delivered quantity and warranty claim on non-warranty line are rejected.
    await expect(
      orderReturnClaimSubmit(rt, {
        token: orderLink.token,
        lineNo: 1,
        claimType: 'exchange',
        quantity: '2',
        reason: 'Requested more than delivered',
      }),
    ).rejects.toMatchObject({ code: 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' });

    await expect(
      orderReturnClaimSubmit(rt, {
        token: noWarrantyLink.token,
        lineNo: 1,
        claimType: 'warranty',
        quantity: '1',
        reason: 'Warranty on null-warranty line',
      }),
    ).rejects.toMatchObject({ code: 'WARRANTY_NOT_CONFIGURED' });

    // 3. Viewer is refused (403 FORBIDDEN) on create.
    await expect(
      rt.execute(
        'crm.order_return_claim.create',
        { salesOrderId: orderWarranty.id, lineNo: 1, claimType: 'warranty', quantity: '1', reason: 'Viewer attempt' },
        { actor: asUser(s.viewer), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 4. Public Order Page submission succeeds, exposes zero UUIDs / zero buyer PII in orderView, and is idempotent on open claim.
    const submitted = await orderReturnClaimSubmit(rt, {
      token: orderLink.token,
      lineNo: 1,
      claimType: 'warranty',
      quantity: '1',
      reason: REASON_CANARY,
      evidenceNote: EVIDENCE_CANARY,
    });
    expect(submitted).not.toBeNull();
    expect(submitted?.status).toBe('submitted');
    expect(submitted?.warrantyMonths).toBe(12);
    expect(submitted?.warrantyValidAtClaim).toBe(true);

    const dupPublic = await orderReturnClaimSubmit(rt, {
      token: orderLink.token,
      lineNo: 1,
      claimType: 'warranty',
      quantity: '1',
      reason: 'Second open attempt on same line',
    });
    expect(dupPublic?.status).toBe('already_open');

    // Internal duplicate open claim on same line -> 409 ORDER_RETURN_CLAIM_ALREADY_OPEN.
    await expect(
      rt.execute(
        'crm.order_return_claim.create',
        { salesOrderId: orderWarranty.id, lineNo: 1, claimType: 'exchange', quantity: '1', reason: 'Internal dup' },
        { actor: asUser(s.member), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_ALREADY_OPEN' });

    // Public orderView and customerPortalView expose ZERO raw UUIDs, ZERO buyer PII, ZERO internal notes/reasons.
    const pubOrder = await orderView(rt, { token: orderLink.token });
    expect(pubOrder).not.toBeNull();
    expect(pubOrder?.returnClaims).toHaveLength(1);
    const pubOrderStr = JSON.stringify(pubOrder);
    expect(pubOrderStr).not.toMatch(UUID_RE);
    expect(pubOrderStr).not.toContain(BUYER_EMAIL_CANARY);
    expect(pubOrderStr).not.toContain(BUYER_PHONE_CANARY);
    expect(pubOrderStr).not.toContain(BUYER_ADDR_CANARY);
    expect(pubOrderStr).not.toContain(REASON_CANARY);
    expect(pubOrderStr).not.toContain(EVIDENCE_CANARY);

    const pubPortal = await customerPortalView(rt, { token: portalLink.token });
    expect(pubPortal).not.toBeNull();
    const pubPortalStr = JSON.stringify(pubPortal);
    expect(pubPortalStr).not.toMatch(UUID_RE);
    expect(pubPortalStr).not.toContain(BUYER_EMAIL_CANARY);
    expect(pubPortalStr).not.toContain(BUYER_PHONE_CANARY);
    expect(pubPortalStr).not.toContain(REASON_CANARY);

    // Forged 32-hex targetRef on Customer Hub returns uniform opaque null (404).
    const forgedPortal = await customerPortalReturnClaimSubmit(rt, {
      token: portalLink.token,
      targetRef: 'f'.repeat(32),
      lineNo: 1,
      claimType: 'return',
      quantity: '1',
      reason: 'Forged target ref',
    });
    expect(forgedPortal).toBeNull();

    // Load claim ID via authenticated queue.
    const queue = await rt.query<OrderReturnClaimListResult>(
      'crm.order_return_claim.list',
      { status: 'open', limit: 20, offset: 0 },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(queue.items).toHaveLength(1);
    const claimId = queue.items[0]!.id;

    // 5. Viewer is refused on decide, close, create_replacement_draft, and draftTriageForOrderReturn.
    await expect(
      rt.execute(
        'crm.order_return_claim.decide',
        { claimId, status: 'approved_exchange', resolutionNote: 'nope' },
        { actor: asUser(s.viewer), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('crm.order_return_claim.close', { claimId }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('crm.order_return_claim.create_replacement_draft', { claimId }, { actor: asUser(s.viewer), orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      draftTriageForOrderReturn(rt, crmOrderReturnAi({ draftOrderReturnTriage: null }, new DraftBudget()), s.orgId, asUser(s.viewer), {
        claimId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 6. Column-level GRANT blocks immutable column edits (permission denied), and SQL guard trigger
    // ludy_crm.order_return_claim_guard blocks tampering with PDPL-granted reason while allowing no-op UPDATE.
    const appClient = createDbClient({ connectionString: new URL(adminUrl).toString().replace(/\/\/[^@]+@/, `//${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}:test-app-pw@`) }, dbIds);
    await appClient.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, s.owner, s.orgId);
      await expect(
        appClient.query("UPDATE ludy_crm.order_return_claim SET claim_type = 'return' WHERE org_id = $1 AND id = $2", [s.orgId, claimId]),
      ).rejects.toThrow(/permission denied/i);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, s.owner, s.orgId);
      await expect(
        appClient.query('UPDATE ludy_crm.order_return_claim SET quantity = 99 WHERE org_id = $1 AND id = $2', [s.orgId, claimId]),
      ).rejects.toThrow(/permission denied/i);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, s.owner, s.orgId);
      await expect(
        appClient.query("UPDATE ludy_crm.order_return_claim SET reason = 'tampered' WHERE org_id = $1 AND id = $2", [s.orgId, claimId]),
      ).rejects.toThrow(/ORDER_RETURN_CLAIM_IMMUTABLE/i);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, s.owner, s.orgId);
      // No-op UPDATE must succeed cleanly (required for migration/admin idempotency).
      await appClient.query('UPDATE ludy_crm.order_return_claim SET status = status WHERE org_id = $1 AND id = $2', [s.orgId, claimId]);
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.end();
    }

    // 7. Approving approved_refund_pending & creating a replacement draft NEVER inserts Finance journal_entry rows.
    const journalBefore = await admin(async (c) => {
      const r = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [s.orgId]);
      return Number(r.rows[0]!.n);
    });

    await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.decide',
      { claimId, status: 'approved_refund_pending', resolutionNote: RESOLUTION_CANARY },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.decide',
      { claimId, status: 'approved_exchange', resolutionNote: RESOLUTION_CANARY },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const replacement = await rt.execute<OrderReturnClaimReplacementCreated>(
      'crm.order_return_claim.create_replacement_draft',
      { claimId },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(replacement.replacementOrderStatus).toBe('pending_confirmation');

    // While a non-cancelled replacement order is linked, switching the claim to refund/credit/rejected is refused.
    await expect(
      rt.execute(
        'crm.order_return_claim.decide',
        { claimId, status: 'approved_refund_pending', resolutionNote: 'double dip attempt' },
        { actor: asUser(s.member), orgId: s.orgId },
      ),
    ).rejects.toMatchObject({ code: 'REPLACEMENT_ORDER_ALREADY_CREATED' });

    const journalAfter = await admin(async (c) => {
      const r = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [s.orgId]);
      return Number(r.rows[0]!.n);
    });
    expect(journalAfter).toBe(journalBefore);

    // 8. PDPL find locates the claim and PDPL erase scrubs reason/evidence_note/resolution_note, stamps erased_at,
    // and hides it from both the queue and public order/portal views.
    const found = await rt.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(s.owner), orgId: s.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.order_return_claim.reason' && m.rowId === claimId)).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: BUYER_EMAIL_CANARY },
      { actor: asUser(s.owner, { mfa: true, sessionId: randomUUID() }), orgId: s.orgId, idempotencyKey: randomUUID() },
    );

    const erasedRow = await admin((c) =>
      c
        .query<{ reason: string; evidence_note: string | null; resolution_note: string | null; erased_at: Date | null }>(
          'SELECT reason, evidence_note, resolution_note, erased_at FROM ludy_crm.order_return_claim WHERE org_id = $1 AND id = $2',
          [s.orgId, claimId],
        )
        .then((r) => r.rows[0]!),
    );
    expect(erasedRow.reason).toBe('[đã xóa theo yêu cầu chủ thể dữ liệu]');
    expect(erasedRow.reason).not.toContain(REASON_CANARY);
    expect(erasedRow.evidence_note).toBeNull();
    expect(erasedRow.resolution_note).toBeNull();
    expect(erasedRow.erased_at).not.toBeNull();

    const queueAfterErase = await rt.query<OrderReturnClaimListResult>(
      'crm.order_return_claim.list',
      { status: 'all', limit: 20, offset: 0 },
      { actor: asUser(s.owner), orgId: s.orgId },
    );
    expect(queueAfterErase.items).toEqual([]);
    expect(await orderView(rt, { token: orderLink.token })).toBeNull();
    expect(await customerPortalView(rt, { token: portalLink.token })).toBeNull();
    expect(
      await orderReturnClaimSubmit(rt, {
        token: orderLink.token,
        lineNo: 1,
        claimType: 'return',
        quantity: '1',
        reason: 'After PDPL erase',
      }),
    ).toBeNull();
  });

  it('enforces cross-org RLS isolation, zero-PII wake/MCP grant scoping, AI kill switches, CRM app-off gating, and org_purge(30)', async () => {
    const orgA = await seedOrg('OrgA');
    const orgB = await seedOrg('OrgB');

    const orderA = await orgA.createOrder({ desc: 'Den ban LED A', quantity: '1', warrantyMonths: 6 });
    const orderB = await orgB.createOrder({ desc: 'Den ban LED B', quantity: '1', warrantyMonths: 6 });
    await orgA.deliverLine(orderA.id, 1, '1');
    await orgB.deliverLine(orderB.id, 1, '1');

    const claimA = await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: orderA.id,
        lineNo: 1,
        claimType: 'warranty',
        quantity: '1',
        reason: REASON_CANARY,
        evidenceNote: EVIDENCE_CANARY,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    await rt.execute<OrderReturnClaimItem>(
      'crm.order_return_claim.create',
      {
        salesOrderId: orderB.id,
        lineNo: 1,
        claimType: 'return',
        quantity: '1',
        reason: 'Org B return reason',
      },
      { actor: asUser(orgB.member), orgId: orgB.orgId },
    );

    // 1. Cross-org RLS: Org B cannot read, decide, close, or create replacement draft for Org A's claim.
    await expect(
      rt.query('crm.order_return_claim.get', { claimId: claimA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_NOT_FOUND' });
    await expect(
      rt.execute(
        'crm.order_return_claim.decide',
        { claimId: claimA.id, status: 'rejected', resolutionNote: 'cross org' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_NOT_FOUND' });
    await expect(
      rt.execute('crm.order_return_claim.close', { claimId: claimA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_NOT_FOUND' });
    await expect(
      rt.execute('crm.order_return_claim.create_replacement_draft', { claimId: claimA.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_RETURN_CLAIM_NOT_FOUND' });

    // 2. Zero-PII crm.wake.order_return_claims and crm.mcp.order_return_claims grant scoping.
    const makeGrant = async (orgId: string, ownerId: string, kind: 'company' | 'member') => {
      const grantId = randomUUID();
      const scopes = kind === 'member' ? ['ludy.member.read'] : ['ludy.read', 'ludy.engage.write'];
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
          [orgId, grantId, ownerId, `client-${grantId}`, scopes, `oauth-${grantId}`, kind, kind === 'member' ? ownerId : null],
        ),
      );
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute(
          'kernel.mcp.wake.set',
          { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true },
          { actor: asUser(ownerId), orgId },
        );
      }
      return {
        grantId,
        actor: {
          type: 'user' as const,
          userId: ownerId,
          aal: 'aal1' as const,
          mcp: {
            grantId,
            clientId: `client-${grantId}`,
            clientName: 'Dy',
            scopes,
            ...(kind === 'member' ? { kind: 'member' as const } : {}),
          },
        },
      };
    };

    const companyGrantA = await makeGrant(orgA.orgId, orgA.owner, 'company');
    const memberGrantA = await makeGrant(orgA.orgId, orgA.owner, 'member');

    // Browser session & member grant refused on wake and MCP queries.
    await expect(
      rt.query('crm.wake.order_return_claims', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      workerRt.query('crm.wake.order_return_claims', {}, { actor: memberGrantA.actor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.query('crm.mcp.order_return_claims', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.query('crm.mcp.order_return_claims', {}, { actor: memberGrantA.actor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const wakeA = await workerRt.query<EngageWakeCrmOrderReturnClaims>(
      'crm.wake.order_return_claims',
      {},
      { actor: companyGrantA.actor, orgId: orgA.orgId },
    );
    expect(wakeA.items).toHaveLength(1);
    expect(wakeA.items[0]).toMatchObject({
      claimId: claimA.id,
      orderId: orderA.id,
      partyId: orgA.partyId,
      claimType: 'warranty',
      warrantyState: 'valid',
    });
    const wakeItems = crmOrderReturnClaimItems(wakeA);
    expect(wakeItems).toHaveLength(1);
    expect(wakeItems[0]?.type).toBe('engage.order_return_claim_received');
    expect(wakeItems[0]?.data).toMatchObject({
      claim_id: claimA.id,
      order_id: orderA.id,
      party_id: orgA.partyId,
      claim_type: 'warranty',
      warranty_state: 'valid',
    });
    const wakeStr = JSON.stringify(wakeItems);
    expect(wakeStr).not.toContain(REASON_CANARY);
    expect(wakeStr).not.toContain(EVIDENCE_CANARY);
    expect(wakeStr).not.toContain(BUYER_EMAIL_CANARY);
    expect(wakeStr).not.toContain(BUYER_PHONE_CANARY);

    const mcpRes = await rt.query<McpOrderReturnClaimsResult>(
      'crm.mcp.order_return_claims',
      { bucket: 'open', limit: 20 },
      { actor: companyGrantA.actor, orgId: orgA.orgId },
    );
    expect(mcpRes.tainted).toBe(true);
    expect(mcpRes.items).toHaveLength(1);
    expect(mcpRes.items[0]).toMatchObject({
      id: claimA.id,
      salesOrderId: orderA.id,
      partyId: orgA.partyId,
      claimType: 'warranty',
      warrantyState: 'valid',
    });
    const mcpStr = JSON.stringify(mcpRes);
    expect(mcpStr).not.toContain(REASON_CANARY);
    expect(mcpStr).not.toContain(EVIDENCE_CANARY);
    expect(mcpStr).not.toContain(BUYER_EMAIL_CANARY);
    expect(mcpStr).not.toContain(BUYER_PHONE_CANARY);

    // 3. AI kill switch on draftTriageForOrderReturn returns deterministic warranty + checklist + fallback reply with ai='off'.
    let aiCalls = 0;
    const fakeAi = crmOrderReturnAi(
      {
        draftOrderReturnTriage: async () => {
          aiCalls += 1;
          return {
            kind: 'ok',
            reply: 'Da em xin loi anh/chi vi su bat tien nay, ben em dang kiem tra thong tin bao hanh a.',
            tainted: true,
          };
        },
      },
      new DraftBudget(),
    );

    const aiOnRes = await draftTriageForOrderReturn(rt, fakeAi, orgA.orgId, asUser(orgA.member), { claimId: claimA.id });
    expect(aiOnRes.ai).toBe('used');
    expect(aiOnRes.tainted).toBe(true);
    expect(aiOnRes.warrantyState).toBe('valid');
    expect(aiOnRes.recommendedAction).toBe('warranty_repair');
    expect(aiCalls).toBe(1);

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
         VALUES ('ai', true, 'test global ai kill switch #12631', 'invariant')`,
      ),
    );
    try {
      const aiOffRes = await draftTriageForOrderReturn(rt, fakeAi, orgA.orgId, asUser(orgA.member), { claimId: claimA.id });
      expect(aiOffRes.ai).toBe('off');
      expect(aiOffRes.tainted).toBe(false);
      expect(aiOffRes.warrantyState).toBe('valid');
      expect(aiOffRes.recommendedAction).toBe('warranty_repair');
      expect(aiOffRes.checklist.length).toBeGreaterThan(0);
      expect(aiOffRes.replyDraft).toContain(orderA.number);
      expect(aiCalls).toBe(1);
    } finally {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.global_kill_switch (key, engaged, reason, changed_by)
           VALUES ('ai', false, 'release global ai kill switch #12631', 'invariant')`,
        ),
      );
    }

    // 4. CRM app-off returns uniform opaque null on public orderView and orderReturnClaimSubmit.
    const linkA = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: orderA.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm'] WHERE org_id = $1", [orgA.orgId]));
    try {
      expect(await orderView(rt, { token: linkA.token })).toBeNull();
      expect(
        await orderReturnClaimSubmit(rt, {
          token: linkA.token,
          lineNo: 1,
          claimType: 'return',
          quantity: '1',
          reason: 'CRM app off',
        }),
      ).toBeNull();
    } finally {
      await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1", [orgA.orgId]));
    }

    // 5. org_purge(30) under ludy_worker deletes Org A's order_return_claim rows cleanly while keeping Org B intact.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * DAY),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 35 * DAY),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
      const purged = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.order_return_claim'] ?? 0)).toBe(1);
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      await workerClient.query('ROLLBACK').catch(() => undefined);
      await workerClient.end();
    }

    const remaining = await admin(async (c) => {
      const { rows } = await c.query<{ a: string; b: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.order_return_claim WHERE org_id = $1) AS a,
                (SELECT count(*)::text FROM ludy_crm.order_return_claim WHERE org_id = $2) AS b`,
        [orgA.orgId, orgB.orgId],
      );
      return { a: Number(rows[0]!.a), b: Number(rows[0]!.b) };
    });
    expect(remaining).toEqual({ a: 0, b: 1 });
  });
});
