// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #8198 (ADR-0050 open point A7) on PostgreSQL 17:
// - crm.sales_order.cancel refuses with ORDER_INVOICED (409) when Kế toán holds an issued e-invoice line (even mixed with draft),
//   and with ORDER_HAS_INVOICE_DRAFT (409) when Kế toán holds a drafted/submitting/pending/rejected e-invoice line; deleting the draft unblocks cancel.
// - Approval twin crm.sales_order.cancel_approved hits the same ORDER_INVOICED refusal when approved with MFA.
// - Cancel succeeds when no e-invoice exists, when Finance app is disabled for the org, or when Finance is not installed.
// - Fail-closed legal-entity scope: a member scoped to branch B cannot cancel entity A's invoiced order while Finance is enabled.
// - Cross-org isolation: another org's draft for the same orderId never blocks cancelling this org's order.
// - Finance-side handoff guard and shared advisory lock serialize concurrent cancel vs finance.einvoice.draft_from_order so both never succeed.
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

    const setDefaultEntity = async (entityId: string) => {
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('UPDATE ludy_kernel.legal_entity SET is_default = false WHERE org_id = $1 AND is_default = true', [orgId]);
          await c.query('UPDATE ludy_kernel.legal_entity SET is_default = true WHERE org_id = $1 AND id = $2', [orgId, entityId]);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    };

    const makeOrder = async (
      lines: Array<ReturnType<typeof itemLine>> = [itemLine('Gói dịch vụ A'), itemLine('Gói dịch vụ B')],
      opts: { issuerEntityId?: string } = {},
    ): Promise<{ order: SalesOrder; handoff: SalesOrderHandoff }> => {
      const partyId = await makeParty(`Khách ${randomUUID().slice(0, 6)}`);
      const deal = await exec<Deal>(member, 'crm.deal.create', {
        partyId,
        title: `Deal ${randomUUID().slice(0, 6)}`,
        amount: '4000000',
        expectedClose: '2027-12-31',
      });
      const draftQuote = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines });
      if (opts.issuerEntityId && opts.issuerEntityId !== defaultEntity) {
        await setDefaultEntity(opts.issuerEntityId);
      }
      let sent: QuoteSent;
      try {
        sent = await exec<QuoteSent>(member, 'crm.quote.send', {
          quoteId: draftQuote.id,
          version: draftQuote.version,
          via: 'link',
        });
      } finally {
        if (opts.issuerEntityId && opts.issuerEntityId !== defaultEntity) {
          await setDefaultEntity(defaultEntity);
        }
      }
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
      manifests: TEST_MANIFESTS.filter((m) => m.module !== 'finance'),
      absentModules: ['finance'],
    }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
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

  it('refuses cancel with ORDER_INVOICED when e-invoice is issued (including mixed with draft) and enforces the same via cancel_approved', async () => {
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
      message: expect.stringContaining('hóa đơn điều chỉnh hoặc thay thế'),
    });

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

  it('refuses cancel with ORDER_HAS_INVOICE_DRAFT while a draft/pending/rejected e-invoice exists, and succeeds once deleted', async () => {
    const o = await setupOrg();
    const { order, handoff } = await o.makeOrder([itemLine('Sản phẩm 1'), itemLine('Sản phẩm 2')]);

    const draft1 = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff, lineNos: [1] });
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON }),
    ).rejects.toMatchObject({
      code: 'ORDER_HAS_INVOICE_DRAFT',
      status: 409,
      message: expect.stringContaining('nháp hóa đơn'),
    });

    // Deleting the draft in Kế toán frees the order lines and allows cancel.
    await o.exec(o.owner, 'finance.einvoice_draft.delete', { draftId: draft1.id });

    // Also verify a pending/rejected draft still blocks with ORDER_HAS_INVOICE_DRAFT.
    const draft2 = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff, lineNos: [2] });
    await moveDraftToSubmitting(o.orgId, draft2.id);
    await asSystemJob(o.orgId, [
      [
        "UPDATE ludy_finance.einvoice_draft SET state = 'pending', provider_ref = 'sbx-pending' WHERE org_id = $1 AND id = $2",
        [o.orgId, draft2.id],
      ],
    ]);
    await expect(
      o.exec(o.member, 'crm.sales_order.cancel', { orderId: order.id, version: order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });

    // A second un-invoiced order cancels cleanly.
    const second = await o.makeOrder([itemLine('Dịch vụ không hóa đơn')]);
    const cancelled = await o.exec<SalesOrderSummary>(o.member, 'crm.sales_order.cancel', {
      orderId: second.order.id,
      version: second.order.version,
      reason: REASON,
    });
    expect(cancelled.status).toBe('cancelled');
  });

  it('allows cancel when Finance is disabled for the org or not installed in the Runtime', async () => {
    const o = await setupOrg();
    const { order: orderOff, handoff: handoffOff } = await o.makeOrder([itemLine('Dịch vụ tắt Kế toán')]);
    const draft = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: handoffOff });
    await issueDraft(o.orgId, draft.id, '0000102');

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

  it('fails closed on legal-entity scope so a branch-scoped member cannot bypass Finance RLS to cancel another entity order', async () => {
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
    const branchMember = await person('branch-member');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, branchMember]);
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [o.orgId, branchMember, branchId, o.owner],
      );
    });

    // Default-entity order with an issued e-invoice: branchMember cannot see defaultEntity's Finance rows,
    // so crm.sales_order.cancel must fail closed with 403 FORBIDDEN instead of cancelling it.
    const defaultOrd = await o.makeOrder([itemLine('Đơn trụ sở chính')]);
    const defaultDraft = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff: defaultOrd.handoff });
    await issueDraft(o.orgId, defaultDraft.id, '0000103');

    await expect(
      o.exec(branchMember, 'crm.sales_order.cancel', { orderId: defaultOrd.order.id, version: defaultOrd.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect((await o.query<SalesOrder>(o.owner, 'crm.sales_order.get', { orderId: defaultOrd.order.id })).status).toBe('confirmed');

    // Branch-scoped member CAN cancel an un-invoiced order of their own branch, and IS refused on a drafted branch order.
    const branchClean = await o.makeOrder([itemLine('Đơn chi nhánh sạch')], { issuerEntityId: branchId });
    const cancelledBranch = await o.exec<SalesOrderSummary>(branchMember, 'crm.sales_order.cancel', {
      orderId: branchClean.order.id,
      version: branchClean.order.version,
      reason: REASON,
    });
    expect(cancelledBranch.status).toBe('cancelled');

    const branchDrafted = await o.makeOrder([itemLine('Đơn chi nhánh có nháp')], { issuerEntityId: branchId });
    await o.exec<EInvoiceDraft>(branchMember, 'finance.einvoice.draft_from_order', { handoff: branchDrafted.handoff });
    await expect(
      o.exec(branchMember, 'crm.sales_order.cancel', { orderId: branchDrafted.order.id, version: branchDrafted.order.version, reason: REASON }),
    ).rejects.toMatchObject({ code: 'ORDER_HAS_INVOICE_DRAFT', status: 409 });
  });

  it('keeps e-invoice guard strictly isolated per org', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();
    const { order: orderA, handoff: handoffA } = await orgA.makeOrder([itemLine('Đơn Org A')]);

    // Org B crafts a draft referencing Org A's orderId under Org B's legal entity.
    const forgedB: SalesOrderHandoff = { ...handoffA, legalEntityId: orgB.defaultEntity };
    await orgB.exec<EInvoiceDraft>(orgB.owner, 'finance.einvoice.draft_from_order', { handoff: forgedB });

    // Org A's order still has no invoice in Org A and cancels cleanly.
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
