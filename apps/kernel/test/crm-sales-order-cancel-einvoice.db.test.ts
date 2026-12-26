// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #8198 (ADR-0050 open point A7) on PostgreSQL 17:
// - crm.sales_order.cancel refuses with ORDER_INVOICED (409) when Kế toán holds an issued e-invoice line (even mixed
//   with a draft or after an issued correction invoice), and with ORDER_HAS_INVOICE_DRAFT (409) when Kế toán holds a
//   draft, submitting, pending, rejected, or failed e-invoice line; deleting the draft unblocks cancelling that same order.
// - Approval twin crm.sales_order.cancel_approved hits the same ORDER_INVOICED refusal when approved with MFA.
// - Cancel succeeds when no e-invoice exists, when Finance app is disabled for the org, or when Finance is not installed.
// - Fail-closed whole-org legal-entity scope ('*'): partial-scope members cannot bypass Finance le_scope RLS to cancel
//   an order (even when an invoice sits in another entity created while CRM was off).
// - Cross-org isolation: with CRM enabled, forging another org's orderId in draft_from_order fails with ORDER_NOT_FOUND,
//   and another org's standalone draft referencing the same orderId never blocks cancelling this org's order.
// - Finance-side handoff guard and shared advisory lock serialize concurrent cancel vs finance.einvoice.draft_from_order
//   so both never succeed.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type Deal,
  type EInvoiceDraft,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
  type SalesOrder,
  type SalesOrderHandoff,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const BUYER_TAX_PREFIX = '010010910';
const BUYER_TAX_CODE = `${BUYER_TAX_PREFIX}${enterpriseCheckDigit(BUYER_TAX_PREFIX)}`;
const REASON = 'Khách thay đổi kế hoạch mua hàng';

const itemLine = (description: string) => ({
  kind: 'item' as const,
  description,
  unit: 'gói',
  quantity: '1',
  unitPrice: '2000000',
  vatRate: '10%',
});

suite('crm.sales_order.cancel e-invoice guard and ADR-0050 A7 (#8198)', () => {
  const dbName = `ludy_test_crm_cancel_einvoice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtNoFinance: Runtime;
  let rtNoCrm: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asSystemJob(orgId: string, statements: Array<[string, unknown[]]>) {
    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      for (const [text, params] of statements) await client.query(text, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function moveDraftToSubmitting(orgId: string, draftId: string) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(
          "UPDATE ludy_finance.einvoice_draft SET state = 'submitting', submitted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2 AND state = 'draft'",
          [orgId, draftId],
        );
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  }

  async function issueDraft(orgId: string, draftId: string, issuedNumber: string) {
    await moveDraftToSubmitting(orgId, draftId);
    await asSystemJob(orgId, [
      [
        "UPDATE ludy_finance.einvoice_draft SET state = 'issued', provider_ref = $3, issued_number = $4, issued_at = pg_catalog.now() WHERE org_id = $1 AND id = $2",
        [orgId, draftId, `sbx-${issuedNumber}`, issuedNumber],
      ],
    ]);
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@cancel-guard.test`,
      name: null,
    });

  async function setupOrg() {
    const [owner, member] = await Promise.all([person('owner'), person('member')]);
    const { orgId } = await createOrg(rt, asUser(owner, true), `Công ty Hóa Đơn ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    const defaultEntity = (
      await admin((c) =>
        c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1', [orgId]),
      )
    ).rows[0]!.id;
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_finance.einvoice_series (org_id, legal_entity_id, provider, template_no, symbol, is_default) VALUES ($1, $2, 'sandbox', '1', 'C26TAA', true)",
        [orgId, defaultEntity],
      ),
    );
    const exec = <T>(user: string, command: string, input: unknown, opts: { mfa?: boolean; runtime?: Runtime; key?: string } = {}) =>
      (opts.runtime ?? rt).execute<T>(command, input, {
        actor: asUser(user, opts.mfa ?? false),
        orgId,
        ...(opts.key ? { idempotencyKey: opts.key } : {}),
      });
    const query = <T>(user: string, name: string, input: unknown, runtime: Runtime = rt) =>
      runtime.query<T>(name, input, { actor: asUser(user), orgId });

    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});

    let taxAssigned = false;
    const makeParty = (name: string) =>
      admin((c) =>
        c
          .query<{ id: string }>(
            "INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, $2, 'organization', $3, '12 Lê Lợi, Quận 1') RETURNING id",
            [orgId, name, taxAssigned ? null : ((taxAssigned = true), BUYER_TAX_CODE)],
          )
          .then((r) => r.rows[0]!.id),
      );

    const makeOrder = async (
      lines: Array<ReturnType<typeof itemLine>> = [itemLine('Gói dịch vụ A'), itemLine('Gói dịch vụ B')],
    ): Promise<{ order: SalesOrder; handoff: SalesOrderHandoff }> => {
      const partyId = await makeParty(`Khách ${randomUUID().slice(0, 6)}`);
      const deal = await exec<Deal>(member, 'crm.deal.create', {
        partyId,
        title: `Deal ${randomUUID().slice(0, 6)}`,
        amount: '4000000',
        expectedClose: '2027-12-31',
      });
      const draftQuote = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines });
      const sent = await exec<QuoteSent>(member, 'crm.quote.send', {
        quoteId: draftQuote.id,
        version: draftQuote.version,
        via: 'link',
      });
      const decided = await exec<QuoteDecided>(member, 'crm.quote.accept', {
        quoteId: sent.quote.id,
        version: sent.quote.version,
        acceptedVia: 'chat',
      });
      const order = await query<SalesOrder>(owner, 'crm.sales_order.get', { orderId: decided.orderId });
      const handoff = await query<SalesOrderHandoff>(owner, 'crm.sales_order.handoff', { orderId: decided.orderId });
      return { order, handoff };
    };

    return { orgId, owner, member, defaultEntity, exec, query, makeOrder };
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

    const roleUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(appPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      absentModules: ['finance'],
    }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    rtNoCrm = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      absentModules: ['crm'],
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('refuses cancel with ORDER_INVOICED when e-invoice is issued (including mixed with draft, after correction, and via cancel_approved)', async () => {
    const o = await setupOrg();
    const { order, handoff } = await o.makeOrder();

    const draft1 = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff, lineNos: [1] });
    await issueDraft(o.orgId, draft1.id, '0000101');
    // Line 2 also has a draft: issued state must still take precedence over draft.
    await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff, lineNos: [2] });

    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON }),
    ).rejects.toMatchObject({
      code: 'ORDER_INVOICED',
      status: 409,
      message: expect.stringMatching(/không thể hủy.*hóa đơn điều chỉnh hoặc thay thế/),
    });

    // Even when a replacement e-invoice is issued for draft1, the original issued invoice keeps its source links and
    // the order remains permanently non-cancellable while Finance is enabled.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (org_id, id, legal_entity_id, created_by, series_id, invoice_date, currency, buyer_kind, buyer_name, subtotal, vat_amount, total, state, provider_ref, issued_number, issued_at, submitted_at, original_draft_id, correction_kind, reason_code)
           SELECT org_id, $3::uuid, legal_entity_id, created_by, series_id, invoice_date, currency, buyer_kind, buyer_name, subtotal, vat_amount, total, 'issued', 'sbx-replace-101', '0000102', pg_catalog.now(), pg_catalog.now(), id, 'replacement', 'test-replace'
           FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2`,
          [o.orgId, draft1.id, randomUUID()],
        );
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_INVOICED', status: 409 });

    // Approval twin crm.sales_order.cancel_approved (Dy proposal -> owner MFA approve) hits the exact same refusal.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.org', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company')`,
        [o.orgId, grantId, o.owner, `client-${grantId}`, `oauth-${grantId}`],
      ),
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const prop = await rt.execute<{ proposalId: string; status: string }>(
      'crm.sales_order.cancel_approved',
      { payload: { orderId: order.id, version: order.version, reason: REASON } },
      { actor: dyActor, orgId: o.orgId },
    );
    expect(prop.status).toBe('pending');
    await expect(
      o.exec(o.owner, 'kernel.proposal.approve', { id: prop.proposalId, revision: 1 }, { mfa: true }),
    ).rejects.toMatchObject({ code: 'ORDER_INVOICED', status: 409 });

    const stillConfirmed = await o.query<SalesOrder>(o.owner, 'crm.sales_order.get', { orderId: order.id });
    expect(stillConfirmed.status).toBe('confirmed');
  });

  it('refuses cancel with ORDER_HAS_INVOICE_DRAFT for draft/submitting/pending/rejected/failed states and succeeds on the same order once its draft is deleted', async () => {
    const o = await setupOrg();

    // 1. Draft blocks cancel, and deleting that draft immediately unblocks cancelling the SAME order.
    const deletable = await o.makeOrder([itemLine('Sản phẩm xóa nháp')]);
    const draft1 = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: deletable.handoff });
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: deletable.order.id, version: deletable.order.version, reason: REASON }),
    ).rejects.toMatchObject({
      code: 'ORDER_HAS_INVOICE_DRAFT',
      status: 409,
      message: expect.stringContaining('nháp hóa đơn'),
    });
    await o.exec(o.owner, 'finance.einvoice_draft.delete', { draftId: draft1.id });
    const cancelledAfterDelete = await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
      orderId: deletable.order.id,
      version: deletable.order.version,
      reason: REASON,
    });
    expect(cancelledAfterDelete.status).toBe('cancelled');

    // 2. Submitting state blocks cancel with ORDER_HAS_INVOICE_DRAFT.
    const ordSubmitting = await o.makeOrder([itemLine('Sản phẩm đang gửi')]);
    const draftSubmitting = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: ordSubmitting.handoff });
    await moveDraftToSubmitting(o.orgId, draftSubmitting.id);
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: ordSubmitting.order.id, version: ordSubmitting.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });

    // 3. Pending state blocks cancel with ORDER_HAS_INVOICE_DRAFT.
    const ordPending = await o.makeOrder([itemLine('Sản phẩm chờ xử lý')]);
    const draftPending = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: ordPending.handoff });
    await moveDraftToSubmitting(o.orgId, draftPending.id);
    await asSystemJob(o.orgId, [
      [
        "UPDATE ludy_finance.einvoice_draft SET state = 'pending', provider_ref = 'sbx-pending' WHERE org_id = $1 AND id = $2",
        [o.orgId, draftPending.id],
      ],
    ]);
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: ordPending.order.id, version: ordPending.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });

    // 4. Rejected state blocks cancel with ORDER_HAS_INVOICE_DRAFT until returned to draft and deleted.
    const ordRejected = await o.makeOrder([itemLine('Sản phẩm bị từ chối')]);
    const draftRejected = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: ordRejected.handoff });
    await moveDraftToSubmitting(o.orgId, draftRejected.id);
    await asSystemJob(o.orgId, [
      [
        "UPDATE ludy_finance.einvoice_draft SET state = 'rejected', provider_ref = 'sbx-rejected', error_code = 'INVALID_DATA' WHERE org_id = $1 AND id = $2",
        [o.orgId, draftRejected.id],
      ],
    ]);
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: ordRejected.order.id, version: ordRejected.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });

    // 5. Failed state (e.g. STATUS_UNKNOWN while provider outcome is unresolved) blocks cancel with ORDER_HAS_INVOICE_DRAFT.
    const ordFailed = await o.makeOrder([itemLine('Sản phẩm lỗi gửi hóa đơn')]);
    const draftFailed = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: ordFailed.handoff });
    await moveDraftToSubmitting(o.orgId, draftFailed.id);
    await asSystemJob(o.orgId, [
      [
        "UPDATE ludy_finance.einvoice_draft SET state = 'failed', error_code = 'STATUS_UNKNOWN' WHERE org_id = $1 AND id = $2",
        [o.orgId, draftFailed.id],
      ],
    ]);
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: ordFailed.order.id, version: ordFailed.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });

    // 6. An un-invoiced order cancels cleanly.
    const clean = await o.makeOrder([itemLine('Dịch vụ không hóa đơn')]);
    const cancelledClean = await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
      orderId: clean.order.id,
      version: clean.order.version,
      reason: REASON,
    });
    expect(cancelledClean.status).toBe('cancelled');
  });

  it('allows cancel when Finance is disabled for the org or not installed in the Runtime', async () => {
    const o = await setupOrg();
    const { order: orderOff, handoff: handoffOff } = await o.makeOrder([itemLine('Dịch vụ tắt Kế toán')]);
    const draft = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: handoffOff });
    await issueDraft(o.orgId, draft.id, '0000103');

    // Sanity check: refused while Finance is enabled.
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: orderOff.id, version: orderOff.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_INVOICED', status: 409 });

    // Turn Finance off for the org -> cancel succeeds.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'finance', enabled: false }, { mfa: true, key: randomUUID() });
    const cancelledOff = await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
      orderId: orderOff.id,
      version: orderOff.version,
      reason: REASON,
    });
    expect(cancelledOff.status).toBe('cancelled');

    // Re-enable Finance for org, then test a Runtime without Finance installed at all.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'finance', enabled: true }, { mfa: true, key: randomUUID() });
    const { order: orderAbsent, handoff: handoffAbsent } = await o.makeOrder([itemLine('Dịch vụ không cài Kế toán')]);
    await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: handoffAbsent });
    const cancelledAbsent = await o.exec<SalesOrderSummary>(
      o.member,
      'crm.sales_order.cancel',
      { orderId: orderAbsent.id, version: orderAbsent.version, reason: REASON },
      { runtime: rtNoFinance },
    );
    expect(cancelledAbsent.status).toBe('cancelled');
  });

  it('requires whole-org legal-entity scope while Finance is enabled so partial-scope callers cannot bypass Finance RLS across entities', async () => {
    const o = await setupOrg();
    const branchId = (
      await admin((c) =>
        c.query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id",
          [o.orgId, o.owner],
        ),
      )
    ).rows[0]!.id;
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_finance.einvoice_series (org_id, legal_entity_id, provider, template_no, symbol, is_default) VALUES ($1, $2, 'sandbox', '1', 'C26TBB', true)",
        [o.orgId, branchId],
      ),
    );
    const [defaultScopedMember, branchScopedMember] = await Promise.all([person('default-scoped'), person('branch-scoped')]);
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
        [o.orgId, defaultScopedMember, branchScopedMember],
      );
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4), ($1, $5, 'external_accountant', $6, $4)",
        [o.orgId, defaultScopedMember, o.defaultEntity, o.owner, branchScopedMember, branchId],
      );
    });

    // Scenario A: order belongs to defaultEntity, and its issued invoice also belongs to defaultEntity.
    // branchScopedMember cannot see defaultEntity's Finance rows -> refused with 403 FORBIDDEN.
    const defaultOrd = await o.makeOrder([itemLine('Đơn trụ sở chính')]);
    const defaultDraft = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: defaultOrd.handoff });
    await issueDraft(o.orgId, defaultDraft.id, '0000104');
    await expect(
      o.exec(branchScopedMember, 'crm.sales_order.cancel', { orderId: defaultOrd.order.id, version: defaultOrd.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Scenario B: order belongs to defaultEntity, while a legacy/CRM-was-off issued e-invoice for the same orderId
    // sits in branchId (created when CRM was not installed/enabled). Even defaultScopedMember (scoped to defaultEntity)
    // lacks whole-org scope '*' and cannot bypass Finance RLS to cancel it; whole-org member sees the branch invoice
    // and gets 409 ORDER_INVOICED.
    const crossEntityOrd = await o.makeOrder([itemLine('Đơn có hóa đơn ở chi nhánh')]);
    const crossEntityDraft = await o.exec<EInvoiceDraft>(
      o.owner,
      'finance.einvoice.draft_from_order',
      { handoff: { ...crossEntityOrd.handoff, legalEntityId: branchId } },
      { runtime: rtNoCrm },
    );
    await issueDraft(o.orgId, crossEntityDraft.id, '0000105');

    await expect(
      o.exec(defaultScopedMember, 'crm.sales_order.cancel', { orderId: crossEntityOrd.order.id, version: crossEntityOrd.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: crossEntityOrd.order.id, version: crossEntityOrd.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_INVOICED', status: 409 });
    expect((await o.query<SalesOrder>(o.owner, 'crm.sales_order.get', { orderId: crossEntityOrd.order.id })).status).toBe('confirmed');
  });

  it('keeps e-invoice guard strictly isolated per org', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();
    const { order: orderA, handoff: handoffA } = await orgA.makeOrder([itemLine('Đơn Org A')]);

    // With CRM enabled, Org B attempting to draft from Org A's orderId is refused with 404 ORDER_NOT_FOUND.
    const forgedB: SalesOrderHandoff = { ...handoffA, legalEntityId: orgB.defaultEntity };
    await expect(
      orgB.exec<EInvoiceDraft>(orgB.owner, 'finance.einvoice.draft_from_order', { handoff: forgedB }),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND', status: 404 });

    // Even when Org B has a standalone Finance draft referencing Org A's orderId, Org A's order cancels cleanly.
    await orgB.exec<EInvoiceDraft>(orgB.owner, 'finance.einvoice.draft_from_order', { handoff: forgedB }, { runtime: rtNoCrm });
    const cancelledA = await orgA.exec<SalesOrderSummary>(orgA.member, 'crm.sales_order.cancel', {
      orderId: orderA.id,
      version: orderA.version,
      reason: REASON,
    });
    expect(cancelledA.status).toBe('cancelled');
  });

  it('refuses finance.einvoice.draft_from_order on a cancelled or entity-mismatched order and serializes concurrent cancel vs draft', async () => {
    const o = await setupOrg();
    const branchId = (
      await admin((c) =>
        c.query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Hai', 'branch', $2) RETURNING id",
          [o.orgId, o.owner],
        ),
      )
    ).rows[0]!.id;

    // 1. Stale handoff after cancel is refused by finance.einvoice.draft_from_order with ORDER_CANCELLED.
    const first = await o.makeOrder([itemLine('Đơn đã hủy')]);
    await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
      orderId: first.order.id,
      version: first.order.version,
      reason: REASON,
    });
    await expect(
      o.exec(o.owner, 'finance.einvoice.draft_from_order', { handoff: first.handoff }),
    ).rejects.toMatchObject({ code: 'ORDER_CANCELLED', status: 409 });

    // 2. Forged legalEntityId on a real order is refused with ORDER_PAYLOAD_MISMATCH.
    const second = await o.makeOrder([itemLine('Đơn kiểm tra pháp nhân')]);
    await expect(
      o.exec(o.owner, 'finance.einvoice.draft_from_order', {
        handoff: { ...second.handoff, legalEntityId: branchId },
      }),
    ).rejects.toMatchObject({ code: 'ORDER_PAYLOAD_MISMATCH', status: 422 });

    // 3. Concurrent cancel and draft_from_order on the same confirmed order: strictly one wins, never both.
    const racing = await o.makeOrder([itemLine('Đơn đua song song')]);
    const [cancelResult, draftResult] = await Promise.allSettled([
      o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
        orderId: racing.order.id,
        version: racing.order.version,
        reason: REASON,
      }),
      o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: racing.handoff }),
    ]);

    const succeeded = [cancelResult, draftResult].filter((r) => r.status === 'fulfilled');
    expect(succeeded).toHaveLength(1);
    if (cancelResult.status === 'fulfilled') {
      expect(draftResult.status).toBe('rejected');
      expect((draftResult as PromiseRejectedResult).reason).toMatchObject({ code: 'ORDER_CANCELLED', status: 409 });
    } else {
      expect(draftResult.status).toBe('fulfilled');
      expect(cancelResult.reason).toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });
    }
  });
});
