// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Sales Order VietQR, public tracking/payment link (/-/order#<token>),
// human-only paid confirmation, and Dy payment-link proposal (Issue #12303, Wave E1):
//   - Capability token link view/rotate/revoke: immediate uniform opaque null/404 after rotate/revoke or CRM off;
//     zero buyer PII, zero recipient PII, and zero internal UUIDs in orderView JSON.
//   - Cross-org isolation on ludy_crm.sales_order_link and ludy_crm.sales_order_link_view.
//   - Finance-off gating hides vietQr and paymentCollection cleanly while keeping order view & bankNote working.
//   - Human-only paid confirmation enforced at BOTH command level (`crm.sales_order.confirm_payment`) and SQL trigger
//     level (`ludy_crm.sales_order_guard`: `ORDER_PAYMENT_HUMAN_ONLY` / `ORDER_PAYMENT_INVALID`); never auto-posts to Finance ledger.
//   - MCP proposal twin `crm.sales_order.send_payment_link_approved`: creates tainted pending proposal, refuses AI-linked
//     conversations, and approving creates active link + sends reply without leaking raw token or PII in proposal result.
//   - `crm.wake.facts` emits zero-PII `ordersUnpaid` for confirmed unpaid orders older than 24h.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ORDER_PAYMENT_CODE_PATTERN,
  type EngageWakeCrm,
  type OrderLinkCreated,
  type OrderPaymentInfo,
  type OrderPublicDocument,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { orderView } from '../../src/order-link.ts';
import { draftOrderPaymentReminderForOrder, orderPaymentAi } from '../../src/order-payment-ai.ts';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'invariant.crm.order_payment_link' };
const BUYER_CANARY = 'BuyerSecretOrder12303';
const BUYER_EMAIL_CANARY = 'buyer-secret-12303@example.com';
const BUYER_TAX_CANARY = '0319991230';
const BUYER_ADDR_CANARY = '99 Nguyen Hue, Q1';
const SELLER_CANARY = 'SellerShopOrder12303';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Sales Order VietQR, public link & human-only paid confirmation invariants (#12303)', () => {
  const dbName = `ludy_test_inv_order_vietqr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({ commands, queries });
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

  async function seedOrgWithOrder(currency: 'VND' | 'USD' = 'VND') {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-order-12303',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@inv-order.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-order-12303',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@inv-order.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), SELLER_CANARY);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [orgId])
        .then((r) => r.rows[0]!.id),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1121', '0071009998888', 'VCB')`,
        [orgId, legalEntityId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.quote_setting (org_id, bank_note)
         VALUES ($1, 'VCB 0071009998888 - Manual fallback note')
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
    const order = await rt.execute<SalesOrder>(
      'crm.sales_order.create_direct',
      {
        partyId,
        currency,
        lines: [{ kind: 'item', description: 'Goi dich vu Wave E1', unit: 'goi', quantity: '2', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(member), orgId },
    );
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    return { orgId, owner, member, legalEntityId, partyId, order, grantId };
  }

  it('serves zero-PII zero-UUID public order page with VND VietQR, gates Finance-off, and invalidates rotated/revoked links immediately', async () => {
    const s = await seedOrgWithOrder('VND');
    expect(s.order.paymentCode).toMatch(ORDER_PAYMENT_CODE_PATTERN);
    expect(s.order.paymentStatus).toBe('unpaid');

    const link1 = await rt.execute<OrderLinkCreated>('crm.sales_order.link_create', { orderId: s.order.id }, { actor: asUser(s.member), orgId: s.orgId });
    const doc = (await orderView(rt, { token: link1.token })) as OrderPublicDocument;
    expect(doc).not.toBeNull();
    expect(doc.number).toBe(s.order.number);
    expect(doc.paymentStatus).toBe('unpaid');
    expect(doc.vietQr?.status).toBe('pending');
    expect(doc.vietQr?.transferCode).toBe(s.order.paymentCode);
    expect(doc.vietQr?.qrData).toContain(s.order.paymentCode!);
    expect(doc.seller.bankNote).toContain('Manual fallback note');

    const serialized = JSON.stringify(doc);
    for (const canary of [BUYER_CANARY, BUYER_EMAIL_CANARY, BUYER_TAX_CANARY, BUYER_ADDR_CANARY, s.orgId, s.order.id, s.partyId, s.legalEntityId]) {
      expect(serialized, canary).not.toContain(canary);
    }
    expect(UUID_RE.test(serialized)).toBe(false);

    // Turning Finance off strips VietQR and paymentCollection while keeping order view + bankNote working.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1", [s.orgId]));
    const financeOffDoc = (await orderView(rt, { token: link1.token })) as OrderPublicDocument;
    expect(financeOffDoc).not.toBeNull();
    expect(financeOffDoc.vietQr).toBeNull();
    expect(financeOffDoc.paymentCollection).toBeNull();
    expect(financeOffDoc.seller.bankNote).toContain('Manual fallback note');

    // Turning CRM off returns uniform null (opaque 404).
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm'] WHERE org_id = $1", [s.orgId]));
    expect(await orderView(rt, { token: link1.token })).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1", [s.orgId]));

    // Rotating the link immediately invalidates link1 and activates link2.
    const link2 = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: s.order.id, rotate: true },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(await orderView(rt, { token: link1.token })).toBeNull();
    expect(await orderView(rt, { token: link2.token })).not.toBeNull();

    // Revoking link2 immediately returns null, and sales_order_link_guard forbids un-revoking it.
    await rt.execute('crm.sales_order.link_revoke', { linkId: link2.linkId }, { actor: asUser(s.member), orgId: s.orgId });
    expect(await orderView(rt, { token: link2.token })).toBeNull();
    const linkClient = await pool!.connect();
    try {
      await linkClient.query('BEGIN');
      await enterUser(linkClient, s.member, s.orgId);
      await expect(
        linkClient.query('UPDATE ludy_crm.sales_order_link SET revoked_at = NULL, revoked_by = NULL WHERE org_id = $1 AND id = $2', [s.orgId, link2.linkId]),
      ).rejects.toThrow(/ORDER_LINK_IMMUTABLE/);
      await linkClient.query('ROLLBACK');
    } finally {
      await linkClient.query('ROLLBACK').catch(() => undefined);
      linkClient.release();
    }

    // Paid linked quote suppresses order payment instructions so a settled quote never double-charges.
    const settledStageId = randomUUID();
    const settledDealId = randomUUID();
    const settledQuoteId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, 'Won 12303', 'won', 99)`,
        [s.orgId, settledStageId],
      );
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by)
         VALUES ($1, $2, $3, 'Deal Settled 12303', 2200000, $4, 'z0', $5, $5)`,
        [s.orgId, settledDealId, s.partyId, settledStageId, s.member],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, buyer_name, currency, payment_status, payment_paid_at, payment_paid_by, payment_paid_source, payment_paid_amount, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, current_date + 7, $5, 'accepted', 'BG-SETTLED-12303', now(), 'link', $6, $7, 'VND', 'paid', now(), $5, 'manual', 2200000, 2000000, 200000, 2200000)`,
        [s.orgId, settledQuoteId, settledDealId, s.partyId, s.member, s.legalEntityId, BUYER_CANARY],
      );
      await c.query('UPDATE ludy_crm.sales_order SET deal_id = $3, quote_id = $4 WHERE org_id = $1 AND id = $2', [
        s.orgId,
        s.order.id,
        settledDealId,
        settledQuoteId,
      ]);
    });
    const linkAfterSettledQuote = await rt.execute<OrderLinkCreated>(
      'crm.sales_order.link_create',
      { orderId: s.order.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    const settledDoc = (await orderView(rt, { token: linkAfterSettledQuote.token })) as OrderPublicDocument;
    expect(settledDoc.paymentStatus).toBe('proposed');
    expect(settledDoc.vietQr).toBeNull();
    expect(settledDoc.paymentCollection).toBeNull();
    expect(settledDoc.seller.bankNote).toBeNull();
    // Seller payment_info keeps stored paymentStatus='unpaid' alongside linkedQuotePaymentStatus='paid' so human manual confirm works cleanly.
    const settledPaymentInfo = await rt.query<OrderPaymentInfo>(
      'crm.sales_order.payment_info',
      { orderId: s.order.id },
      { actor: asUser(s.member), orgId: s.orgId },
    );
    expect(settledPaymentInfo.paymentStatus).toBe('unpaid');
    expect(settledPaymentInfo.linkedQuotePaymentStatus).toBe('paid');
    expect(settledPaymentInfo.vietQr).toBeNull();
    expect(settledPaymentInfo.paymentCollection).toBeNull();
    expect(settledPaymentInfo.bankNote).toBeNull();
    await admin((c) => c.query('UPDATE ludy_crm.sales_order SET quote_id = NULL, deal_id = NULL WHERE org_id = $1 AND id = $2', [s.orgId, s.order.id]));

    // Sandbox payment_collection_intent rows must NEVER hijack public payment instructions or suppress real VietQR (#5041482167).
    const sandboxIntentId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, currency, status, description, virtual_account_number, bank_code, qr_data, payment_url)
         VALUES ($1, $2, $3, 'sandbox', 'sales_order', $4, 2200000, 'VND', 'pending', 'Thu tien don hang', '8888111222', 'MB', 'FAKEQR', 'https://sandbox.invalid/pay')`,
        [s.orgId, sandboxIntentId, s.legalEntityId, s.order.id],
      ),
    );
    const afterSandboxDoc = (await orderView(rt, { token: linkAfterSettledQuote.token })) as OrderPublicDocument;
    expect(afterSandboxDoc.paymentCollection).toBeNull();
    expect(afterSandboxDoc.vietQr?.status).toBe('pending');
    expect(afterSandboxDoc.vietQr?.transferCode).toBe(s.order.paymentCode);
    await admin((c) => c.query('DELETE FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2', [s.orgId, sandboxIntentId]));

    // AI kill switches (org kill_switch & conversation_setting.auto_draft = false) suppress LLM calls in draftOrderPaymentReminderForOrder.
    let aiCalled = 0;
    const fakeAi = orderPaymentAi(
      {
        orderPaymentReminderWords: async () => {
          aiCalled += 1;
          return { kind: 'words', words: { lead: 'Da em gui don hang a.', closing: 'Cam on anh/chi a.' } };
        },
      },
      new DraftBudget(),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'crm', 'test ai kill switch', $2)`,
        [s.orgId, s.owner],
      ),
    );
    const killedDraft = await draftOrderPaymentReminderForOrder(rt, fakeAi, s.orgId, asUser(s.member), { orderId: s.order.id });
    expect(killedDraft.ai).toBe('off');
    expect(killedDraft.tainted).toBe(false);
    expect(aiCalled).toBe(0);
    await admin((c) => c.query("DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1 AND scope = 'module' AND target = 'crm'", [s.orgId]));

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [s.orgId],
      ),
    );
    const autoDraftOff = await draftOrderPaymentReminderForOrder(rt, fakeAi, s.orgId, asUser(s.member), { orderId: s.order.id });
    expect(autoDraftOff.ai).toBe('off');
    expect(autoDraftOff.tainted).toBe(false);
    expect(aiCalled).toBe(0);
    await admin((c) => c.query('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [s.orgId]));

    // Non-VND orders never receive VND paymentCode or VietQR.
    const usd = await seedOrgWithOrder('USD');
    expect(usd.order.paymentCode).toBeNull();
    const usdLink = await rt.execute<OrderLinkCreated>('crm.sales_order.link_create', { orderId: usd.order.id }, { actor: asUser(usd.member), orgId: usd.orgId });
    const usdDoc = (await orderView(rt, { token: usdLink.token })) as OrderPublicDocument;
    expect(usdDoc.vietQr).toBeNull();
  });

  it('enforces cross-org isolation on ludy_crm.sales_order_link and human-only paid confirmation in TS and SQL trigger', async () => {
    const orgA = await seedOrgWithOrder('VND');
    const orgB = await seedOrgWithOrder('VND');
    const linkA = await rt.execute<OrderLinkCreated>('crm.sales_order.link_create', { orderId: orgA.order.id }, { actor: asUser(orgA.member), orgId: orgA.orgId });

    // Org B cannot see or revoke Org A's link.
    await expect(
      rt.execute('crm.sales_order.link_revoke', { linkId: linkA.linkId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'ORDER_LINK_NOT_FOUND' });

    // System and MCP actors are refused at command level for confirm_payment.
    await expect(
      worker.execute(
        'crm.sales_order.confirm_payment',
        { orderId: orgA.order.id, version: orgA.order.version, mode: 'manual' },
        { actor: SYSTEM, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const mcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId: orgA.grantId, clientId: 'inv-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    await expect(
      rt.execute(
        'crm.sales_order.confirm_payment',
        { orderId: orgA.order.id, version: orgA.order.version, mode: 'manual' },
        { actor: mcpActor, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Direct SQL under system context is refused by ludy_crm.sales_order_guard().
    const sysClient = await workerPool!.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
      await expect(
        sysClient.query(
          "UPDATE ludy_crm.sales_order SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [orgA.orgId, orgA.order.id, orgA.owner],
        ),
      ).rejects.toThrow(/ORDER_PAYMENT_HUMAN_ONLY/);
      await sysClient.query('ROLLBACK');
    } finally {
      await sysClient.query('ROLLBACK').catch(() => undefined);
      sysClient.release();
    }

    // Direct SQL under human context rejects spoofed payment_paid_by and mismatched amount.
    const userClient = await pool!.connect();
    try {
      await userClient.query('BEGIN');
      await enterUser(userClient, orgA.member, orgA.orgId);
      await expect(
        userClient.query(
          "UPDATE ludy_crm.sales_order SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [orgA.orgId, orgA.order.id, orgA.owner],
        ),
      ).rejects.toThrow(/ORDER_PAYMENT_INVALID/);
      await userClient.query('ROLLBACK');

      await userClient.query('BEGIN');
      await enterUser(userClient, orgA.member, orgA.orgId);
      await expect(
        userClient.query(
          "UPDATE ludy_crm.sales_order SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = 1 WHERE org_id = $1 AND id = $2",
          [orgA.orgId, orgA.order.id, orgA.member],
        ),
      ).rejects.toThrow(/ORDER_PAYMENT_INVALID/);
      await userClient.query('ROLLBACK');
    } finally {
      await userClient.query('ROLLBACK').catch(() => undefined);
      userClient.release();
    }

    // Direct human confirmation succeeds and never posts a journal entry to Finance.
    const confirmed = await rt.execute<SalesOrder>(
      'crm.sales_order.confirm_payment',
      { orderId: orgA.order.id, version: orgA.order.version, mode: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(confirmed.paymentStatus).toBe('paid');
    const paidBy = await admin((c) =>
      c
        .query<{ payment_paid_by: string | null }>('SELECT payment_paid_by FROM ludy_crm.sales_order WHERE org_id = $1 AND id = $2', [orgA.orgId, orgA.order.id])
        .then((r) => r.rows[0]?.payment_paid_by ?? null),
    );
    expect(paidBy).toBe(orgA.member);
    const journalCount = await admin((c) =>
      c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA.orgId]).then((r) => Number(r.rows[0]!.n)),
    );
    expect(journalCount).toBe(0);

    // Reverse double-payment protection: once the sales order is paid, a linked accepted overdue quote's
    // public quote_link_view withholds VietQR/bankNote and crm.wake.facts excludes it from quotesOverdue.
    const revStageId = randomUUID();
    const revDealId = randomUUID();
    const revQuoteId = randomUUID();
    const revToken = randomBytes(32).toString('base64url');
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Won Rev', 'won', 98)`, [
        orgA.orgId,
        revStageId,
      ]);
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by)
         VALUES ($1, $2, $3, 'Deal Rev 12303', 2200000, $4, 'z1', $5, $5)`,
        [orgA.orgId, revDealId, orgA.partyId, revStageId, orgA.member],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, buyer_name, currency, payment_code, payment_status, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, current_date - 2, $5, 'accepted', 'BG-REV-12303', now() - interval '3 days', 'link', $6, $7, 'VND', 'LDYQ99887766', 'unpaid', 2000000, 200000, 2200000)`,
        [orgA.orgId, revQuoteId, revDealId, orgA.partyId, orgA.member, orgA.legalEntityId, BUYER_CANARY],
      );
      await c.query('UPDATE ludy_crm.sales_order SET deal_id = $3, quote_id = $4 WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        orgA.order.id,
        revDealId,
        revQuoteId,
      ]);
      await c.query(
        `INSERT INTO ludy_crm.quote_link (org_id, quote_id, token_sha256, expires_at, created_by)
         VALUES ($1, $2, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to($3, 'UTF8')), 'hex'), now() + interval '7 days', $4)`,
        [orgA.orgId, revQuoteId, revToken, orgA.member],
      );
    });
    const revQuoteView = await pool!
      .query<{ doc: { paymentStatus?: string; vietQr?: unknown; paymentCollection?: unknown; seller?: { bankNote?: string | null } } | null }>(
        'SELECT ludy_crm.quote_link_view($1) AS doc',
        [revToken],
      )
      .then((r) => r.rows[0]?.doc ?? null);
    expect(revQuoteView?.paymentStatus).toBe('paid');
    expect(revQuoteView?.vietQr).toBeNull();
    expect(revQuoteView?.paymentCollection).toBeNull();
    expect(revQuoteView?.seller?.bankNote ?? null).toBeNull();
    const revWakeFacts = await rt.query<EngageWakeCrm>('crm.wake.facts', {}, { actor: mcpActor, orgId: orgA.orgId });
    expect(revWakeFacts.quotesOverdue?.some((item) => item.quoteId === revQuoteId)).toBe(false);
  });

  it('enforces crm.sales_order.send_payment_link_approved guardrails and emits zero-PII ordersUnpaid wake facts', async () => {
    const s = await seedOrgWithOrder('VND');
    // Seed a channel connection and two conversations: one grant-linked (must fail), one person-linked (must succeed).
    const connId = randomUUID();
    const aiConvId = randomUUID();
    const humanConvId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', 'oa-order-12303', 'Zalo OA 12303', 'active', $3)`,
        [s.orgId, connId, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, last_inbound_at, reply_window_until)
         VALUES ($1, $2, $4, 'direct', 'thread-ai-12303', $3, 'grant', now(), now() + interval '48 hours'),
                ($1, $5, $4, 'direct', 'thread-human-12303', $3, 'person', now(), now() + interval '48 hours')`,
        [s.orgId, aiConvId, s.partyId, connId, humanConvId],
      );
      // Age the order > 24h so crm.wake.facts emits it in ordersUnpaid.
      await c.query("UPDATE ludy_crm.sales_order SET confirmed_at = now() - interval '36 hours' WHERE org_id = $1 AND id = $2", [s.orgId, s.order.id]);
    });

    const mcpActor: UserActor = {
      type: 'user',
      userId: s.owner,
      aal: 'aal1',
      mcp: { grantId: s.grantId, clientId: 'inv-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    // Wake facts returns zero-PII ordersUnpaid.
    const facts = await rt.query<EngageWakeCrm>('crm.wake.facts', {}, { actor: mcpActor, orgId: s.orgId });
    expect(facts.ordersUnpaid?.some((item) => item.orderId === s.order.id)).toBe(true);
    expect(JSON.stringify(facts.ordersUnpaid)).not.toContain(BUYER_CANARY);

    const prevAppUrl = process.env.APP_URL;
    const prevPublicUrl = process.env.PUBLIC_URL;
    process.env.APP_URL = 'https://app.ludy.test';
    process.env.PUBLIC_URL = 'https://api.ludy.test';
    try {
      // Creating a proposal via MCP creates a pending tainted proposal without sending anything.
      const aiProposal = await rt.execute<{ proposalId: string }>(
        'crm.sales_order.send_payment_link_approved',
        { payload: { orderId: s.order.id, conversationId: aiConvId, message: 'Dạ em gửi anh/chị liên kết thanh toán đơn hàng ạ.' } },
        { actor: mcpActor, orgId: s.orgId },
      );
      await expect(
        rt.execute('kernel.proposal.approve', { id: aiProposal.proposalId, revision: 1 }, { actor: asUser(s.owner, true), orgId: s.orgId }),
      ).rejects.toMatchObject({ code: 'CONVERSATION_PARTY_UNVERIFIED' });

      // External URL in reminder copy is rejected immediately at proposal creation time.
      await expect(
        rt.execute(
          'crm.sales_order.send_payment_link_approved',
          { payload: { orderId: s.order.id, conversationId: humanConvId, message: 'Anh/chị xem tại https://evil.example/pay nhé.' } },
          { actor: mcpActor, orgId: s.orgId },
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION' });

      // Official order number (e.g. DH-2027-0001) is allowed in reminder copy while invented account digits are rejected.
      const humanProposal = await rt.execute<{ proposalId: string }>(
        'crm.sales_order.send_payment_link_approved',
        { payload: { orderId: s.order.id, conversationId: humanConvId, message: `Dạ em gửi anh/chị liên kết thanh toán đơn ${s.order.number} ạ.` } },
        { actor: mcpActor, orgId: s.orgId },
      );
      await rt.execute(
        'kernel.proposal.approve',
        { id: humanProposal.proposalId, revision: 1 },
        { actor: asUser(s.owner, true), orgId: s.orgId },
      );
      const done = await admin((c) =>
        c
          .query<{ status: string; result: Record<string, unknown> | null }>(
            'SELECT status, result FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
            [s.orgId, humanProposal.proposalId],
          )
          .then((r) => r.rows[0]),
      );
      expect(done?.status).toBe('executed');
      expect(done?.result).toMatchObject({
        orderId: s.order.id,
        conversationId: humanConvId,
        linkId: expect.any(String),
        messageId: expect.any(String),
      });
      // Proposal result must NEVER leak the raw capability token or buyer PII.
      const resultJson = JSON.stringify(done?.result ?? {});
      expect(resultJson).not.toContain('/-/order#');
      expect(resultJson).not.toContain(BUYER_CANARY);

      // Outbound reply uses APP_URL (SPA origin) rather than API PUBLIC_URL.
      const sentBody = await admin((c) =>
        c
          .query<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [
            s.orgId,
            done?.result?.messageId,
          ])
          .then((r) => r.rows[0]?.body ?? ''),
      );
      expect(sentBody).toContain('https://app.ludy.test/-/order#');
      expect(sentBody).not.toContain('https://api.ludy.test');
    } finally {
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
      if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = prevPublicUrl;
    }
  });

  it('never reads "nothing collected" from a collection the caller may not see (#12423)', async () => {
    const s = await seedOrgWithOrder('VND');
    const other = await seedOrgWithOrder('VND');
    const branch = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh 12423', 'branch', $2) RETURNING id",
          [s.orgId, s.owner],
        )
        .then((r) => r.rows[0]!.id),
    );
    const scoped = await upsertIdentity(db, {
      issuer: 'inv-order-12303',
      subject: `scoped-${randomUUID()}`,
      email: `scoped-${randomUUID().slice(0, 8)}@inv-order.test`,
      name: null,
    });
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [s.orgId, scoped]);
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [s.orgId, scoped, branch, s.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
           (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status)
         VALUES ($1, $2, $3, 'tingee', 'sales_order', $4, 2200000, 500000, 'VND', 'partial')`,
        [s.orgId, randomUUID(), s.legalEntityId, s.order.id],
      );
    });

    const collectedAs = async (userId: string, orgId: string): Promise<boolean | null> => {
      const client = await pool!.connect();
      try {
        await client.query('BEGIN');
        await enterUser(client, userId, orgId);
        const { rows } = await client.query<{ collected: boolean | null }>('SELECT ludy_crm.sales_order_has_collection($1, $2) AS collected', [
          s.orgId,
          s.order.id,
        ]);
        return rows[0]!.collected;
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    expect(await collectedAs(s.member, s.orgId)).toBe(true);
    // Another org, and a member limited to another legal entity, get "cannot tell", never "nothing collected".
    expect(await collectedAs(other.member, other.orgId)).toBeNull();
    expect(await collectedAs(scoped, s.orgId)).toBeNull();

    // So the limited member sees no payment instructions and cannot draft a reminder, with Finance on and off.
    for (const appsOff of [[], ['finance']]) {
      await admin((c) => c.query('UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1', [s.orgId, appsOff]));
      const info = await rt.query<OrderPaymentInfo>('crm.sales_order.payment_info', { orderId: s.order.id }, { actor: asUser(scoped), orgId: s.orgId });
      expect(info.bankNote).toBeNull();
      expect(info.vietQr).toBeNull();
      expect(info.paymentCollection).toBeNull();
      await expect(
        rt.query('crm.sales_order.payment_reminder_source', { orderId: s.order.id }, { actor: asUser(scoped), orgId: s.orgId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        rt.query('crm.sales_order.payment_reminder_source', { orderId: s.order.id }, { actor: asUser(s.member), orgId: s.orgId }),
      ).rejects.toMatchObject({ code: 'ORDER_PAYMENT_PROPOSED' });
    }
  });
});
