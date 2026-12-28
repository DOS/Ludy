// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Fixed-Expense Templates & Draft Voucher Generator (Wave 65b; Refs #7892) on PostgreSQL 17:
// - Template CRUD (set create/update, list, remove), RBAC (owner/admin write, member/viewer read), user-only guard,
//   PII safety (label never in audit_event or save receipt), and legal-entity / org isolation.
// - finance.recurring_expense.generate_drafts: creates unposted ludy_kernel.proposal targeting finance.voucher.record
//   (NEVER posts journal_entry or cash_voucher), strict idempotency on repeat + concurrent calls, per-template failure
//   isolation, and status transition to approved after human proposal approval.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  FinanceRecurringExpenseGenerateDraftsResult,
  FinanceRecurringExpenseTemplateRemoved,
  FinanceRecurringExpenseTemplateSaved,
  FinanceRecurringExpenseTemplatesList,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('recurring fixed-expense templates & draft generator (Wave 65b)', () => {
  const dbName = `ludy_test_recurring_exp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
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

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@recurring.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; adminUser: string; member: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Định Kỳ ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string,
    );
    return { orgId, owner, adminUser, member, viewer, entity, secondEntity };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports template CRUD with PII-free audit/receipts and RBAC enforcement', async () => {
    const o = await makeOrg();
    const saved = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng anh Minh',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '15000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 31,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(saved).toEqual({ id: saved.id, legalEntityId: o.entity });
    expect('label' in saved).toBe(false);

    // Audit event must NOT contain the PII label.
    const auditRows = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.recurring_expense_template.set'`,
        [o.orgId],
      ),
    );
    expect(auditRows.rows.length).toBe(1);
    expect(JSON.stringify(auditRows.rows[0]?.detail ?? {})).not.toContain('anh Minh');

    // Member cannot create templates; viewer can list them.
    await expect(
      rt.execute(
        'finance.recurring_expense_template.set',
        {
          label: 'Internet',
          category: 'utilities',
          voucherType: 'cash_payment',
          amount: '500000',
          expenseAccount: '6422',
          cashAccount: '1111',
          dayOfMonth: 5,
        },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const listed = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-02' },
      { actor: asUser(o.viewer), orgId: o.orgId },
    );
    expect(listed.templates).toHaveLength(1);
    expect(listed.templates[0]?.voucherDate).toBe('2026-02-28');
    expect(listed.templates[0]?.generationStatus).toBe('not_generated');

    const removed = await rt.execute<FinanceRecurringExpenseTemplateRemoved>(
      'finance.recurring_expense_template.remove',
      { id: saved.id },
      { actor: asUser(o.adminUser), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(removed).toEqual({ id: saved.id });
  });

  it('generates unposted voucher proposals idempotently (including concurrent calls) and never auto-posts', async () => {
    const o = await makeOrg();
    const t1 = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Tiền thuê mặt bằng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '20000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 5,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const t2 = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Phần mềm kế toán',
        category: 'saas_software',
        voucherType: 'cash_payment',
        amount: '1500000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 10,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Concurrent calls for the same entity & month must create exactly 2 proposals total (zero duplicates).
    const [r1, r2] = await Promise.all([
      rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
        'finance.recurring_expense.generate_drafts',
        { month: '2026-10' },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
      rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
        'finance.recurring_expense.generate_drafts',
        { month: '2026-10' },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ]);

    const totalCreated = r1.created.length + r2.created.length;
    const totalSkipped = r1.skipped.length + r2.skipped.length;
    expect(totalCreated).toBe(2);
    expect(totalSkipped).toBe(2);
    expect(r1.failed).toHaveLength(0);
    expect(r2.failed).toHaveLength(0);

    // Verify ZERO journal entries and ZERO cash vouchers were auto-posted.
    const counts = await admin(async (c) => {
      const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
      const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [o.orgId]);
      const pr = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'finance.voucher.record' AND status = 'pending'`,
        [o.orgId],
      );
      return { je: Number(je.rows[0]?.n ?? 0), cv: Number(cv.rows[0]?.n ?? 0), pr: Number(pr.rows[0]?.n ?? 0) };
    });
    expect(counts).toEqual({ je: 0, cv: 0, pr: 2 });

    // List reflects pending_approval with linked proposalId for both templates.
    const listed = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-10' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const byId = new Map(listed.templates.map((t) => [t.id, t]));
    expect(byId.get(t1.id)?.generationStatus).toBe('pending_approval');
    expect(byId.get(t2.id)?.generationStatus).toBe('pending_approval');
    expect(byId.get(t1.id)?.proposalId).toBeTruthy();

    // Repeat call skips both cleanly.
    const r3 = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month: '2026-10' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(r3.created).toHaveLength(0);
    expect(r3.skipped).toHaveLength(2);
    expect(r3.skipped.every((s) => s.reason === 'already_generated' && s.proposalId !== null)).toBe(true);
  });

  it('shows executed drafts as approved, blocks duplicate posting, and regenerates rejected or failed drafts (Issue #8255)', async () => {
    const o = await makeOrg();
    const month = '2026-11';

    const rent = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng tháng 11',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '25000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 5,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const internet = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Internet cáp quang',
        category: 'utilities',
        voucherType: 'cash_payment',
        amount: '900000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 10,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const saas = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Phần mềm hóa đơn điện tử',
        category: 'saas_software',
        voucherType: 'cash_payment',
        amount: '1200000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 12,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const inFlight = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Phí bảo trì máy in',
        category: 'office_other',
        voucherType: 'cash_payment',
        amount: '600000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 15,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const initial = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(initial.created).toHaveLength(4);
    const proposalOf = (templateId: string) => {
      const item = initial.created.find((c) => c.templateId === templateId);
      if (!item) throw new Error(`missing proposal for ${templateId}`);
      return item.proposalId;
    };

    const rentProposalId = proposalOf(rent.id);
    const internetProposalId = proposalOf(internet.id);
    const saasProposalId = proposalOf(saas.id);
    const inFlightProposalId = proposalOf(inFlight.id);

    // 1. Approve rent proposal -> DB status becomes 'executed' and posts voucher + journal entry.
    const rentDetail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: rentProposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: rentProposalId, revision: rentDetail.revision },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // 2. Reject internet proposal via kernel command -> DB status becomes 'rejected'.
    await rt.execute(
      'kernel.proposal.reject',
      { id: internetProposalId, reason: 'Sai số tiền hợp đồng mới' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // 3. Simulate a 'failed' proposal on saas and an in-flight 'approved' proposal on inFlight.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'failed' WHERE org_id = $1 AND id = $2`, [o.orgId, saasProposalId]);
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'approved' WHERE org_id = $1 AND id = $2`, [o.orgId, inFlightProposalId]);
    });

    // Confirm real DB proposal status on rent is 'executed' (never 'approved').
    const rentDbStatus = await admin(
      async (c) => (await c.query<{ status: string }>('SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, rentProposalId])).rows[0]?.status,
    );
    expect(rentDbStatus).toBe('executed');

    // List must map 'executed' and 'approved' -> 'approved' (never 'rejected'), and 'rejected'/'failed' -> 'rejected'.
    const listedBeforeRetry = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(listedBeforeRetry.templates).toHaveLength(4);
    const beforeById = new Map(listedBeforeRetry.templates.map((t) => [t.id, t]));
    expect(beforeById.get(rent.id)?.generationStatus).toBe('approved');
    expect(beforeById.get(inFlight.id)?.generationStatus).toBe('approved');
    expect(beforeById.get(internet.id)?.generationStatus).toBe('rejected');
    expect(beforeById.get(saas.id)?.generationStatus).toBe('rejected');

    // Regenerate: only rejected (internet) and failed (saas) must be recreated; executed (rent) and approved (inFlight) must be skipped.
    const retried = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(retried.failed).toHaveLength(0);
    expect(retried.created.map((c) => c.templateId).sort()).toEqual([internet.id, saas.id].sort());
    expect(retried.skipped).toEqual(
      expect.arrayContaining([
        { templateId: rent.id, reason: 'already_generated', proposalId: rentProposalId },
        { templateId: inFlight.id, reason: 'already_generated', proposalId: inFlightProposalId },
      ]),
    );
    expect(retried.skipped).toHaveLength(2);

    const newInternetProposalId = retried.created.find((c) => c.templateId === internet.id)?.proposalId as string;
    const newSaasProposalId = retried.created.find((c) => c.templateId === saas.id)?.proposalId as string;
    expect(newInternetProposalId).not.toBe(internetProposalId);
    expect(newSaasProposalId).not.toBe(saasProposalId);

    // List must still return exactly 4 rows (no row duplication from append-only retry log) with latest proposalId + status.
    const listedAfterRetry = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(listedAfterRetry.templates).toHaveLength(4);
    const afterById = new Map(listedAfterRetry.templates.map((t) => [t.id, t]));
    expect(afterById.get(rent.id)?.generationStatus).toBe('approved');
    expect(afterById.get(rent.id)?.proposalId).toBe(rentProposalId);
    expect(afterById.get(internet.id)?.generationStatus).toBe('pending_approval');
    expect(afterById.get(internet.id)?.proposalId).toBe(newInternetProposalId);
    expect(afterById.get(saas.id)?.generationStatus).toBe('pending_approval');
    expect(afterById.get(saas.id)?.proposalId).toBe(newSaasProposalId);

    // Approving the regenerated internet draft posts it and blocks any subsequent regeneration.
    const internetDetail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: newInternetProposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: newInternetProposalId, revision: internetDetail.revision },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const afterApproveRetry = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(afterApproveRetry.created).toHaveLength(0);
    expect(afterApproveRetry.skipped).toHaveLength(4);

    // Exactly 2 posted vouchers/entries total (rent + regenerated internet), zero duplicates.
    const postedCounts = await admin(async (c) => {
      const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
      const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [o.orgId]);
      return { je: Number(je.rows[0]?.n ?? 0), cv: Number(cv.rows[0]?.n ?? 0) };
    });
    expect(postedCounts).toEqual({ je: 2, cv: 2 });
  });

  it('prevents duplicate drafts across kernel.proposal.resubmit and generate_drafts in both orders (Issue #8255)', async () => {
    const o = await makeOrg();
    const month = '2026-12';

    const tResubmitFirst = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê kho gửi lại trước',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '10000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 5,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const tGenerateFirst = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê xe tạo nháp lại trước',
        category: 'logistics',
        voucherType: 'bank_debit',
        amount: '8000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 6,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const firstRun = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(firstRun.created).toHaveLength(2);
    const pResubmitFirst = firstRun.created.find((c) => c.templateId === tResubmitFirst.id)?.proposalId as string;
    const pGenerateFirst = firstRun.created.find((c) => c.templateId === tGenerateFirst.id)?.proposalId as string;

    // Expire both initial proposals (proposal_status_guard requires decided_at IS NOT NULL for expired sources).
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = ANY($2::uuid[])`, [
        o.orgId,
        [pResubmitFirst, pGenerateFirst],
      ]);
    });

    // Order A: Resubmit from Inbox first -> registers new proposal in generation log -> generate_drafts must skip it.
    const resubmitted = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.resubmit',
      { id: pResubmitFirst },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(resubmitted.proposalId).not.toBe(pResubmitFirst);

    const afterResubmitGen = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, templateIds: [tResubmitFirst.id] },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(afterResubmitGen.created).toHaveLength(0);
    expect(afterResubmitGen.skipped).toEqual([
      { templateId: tResubmitFirst.id, reason: 'already_generated', proposalId: resubmitted.proposalId },
    ]);

    const listAfterOrderA = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const aRow = listAfterOrderA.templates.find((t) => t.id === tResubmitFirst.id);
    expect(aRow?.generationStatus).toBe('pending_approval');
    expect(aRow?.proposalId).toBe(resubmitted.proposalId);

    // Order B: Regenerate via generate_drafts first -> Inbox canResubmit becomes false and kernel.proposal.resubmit refuses 409.
    const regenerated = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, templateIds: [tGenerateFirst.id] },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(regenerated.created).toHaveLength(1);
    const regeneratedProposalId = regenerated.created[0]?.proposalId as string;

    const expiredDetail = await rt.query<{ canResubmit: boolean }>(
      'kernel.inbox.get',
      { id: pGenerateFirst },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(expiredDetail.canResubmit).toBe(false);

    await expect(
      rt.execute(
        'kernel.proposal.resubmit',
        { id: pGenerateFirst },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PROPOSAL_SUPERSEDED', status: 409 });

    // Approving both active proposals posts exactly 2 vouchers total.
    for (const proposalId of [resubmitted.proposalId, regeneratedProposalId]) {
      const d = await rt.query<{ revision: number }>(
        'kernel.inbox.get',
        { id: proposalId },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
      await rt.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: d.revision },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
    }

    const finalCounts = await admin(async (c) => {
      const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]);
      const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [o.orgId]);
      return { je: Number(je.rows[0]?.n ?? 0), cv: Number(cv.rows[0]?.n ?? 0) };
    });
    expect(finalCounts).toEqual({ je: 2, cv: 2 });
  });

  it('fails fast with PERIOD_LOCKED and creates no proposals when generating drafts in a locked month (#8547)', async () => {
    const o = await makeOrg();
    const tpl = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng tháng bị khóa',
        category: 'rent',
        voucherType: 'cash_payment',
        amount: '15000000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 10,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.period.lock',
      { month: '2026-01', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const lockedRun = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month: '2026-01', legalEntityId: o.entity },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(lockedRun.created).toHaveLength(0);
    expect(lockedRun.skipped).toHaveLength(0);
    expect(lockedRun.failed).toEqual([
      expect.objectContaining({
        templateId: tpl.id,
        code: 'PERIOD_LOCKED',
      }),
    ]);

    const proposals = await admin(async (c) =>
      Number((await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.proposal WHERE org_id = $1', [o.orgId])).rows[0]?.n ?? 0),
    );
    expect(proposals).toBe(0);
  });

  it('computes org + legal_entity scoped recurring expense variance summary (missing bills, >20% spikes) and proposal-only accrual handoff (#13051)', async () => {
    const o = await makeOrg();
    const otherOrg = await makeOrg();
    const month = '2026-08';

    // Create two supplier parties in o.orgId.
    const landlordId = randomUUID();
    const cloudVendorId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Landlord A'),
                ($1, $3, 'organization', 'Cloud SaaS B')`,
        [o.orgId, landlordId, cloudVendorId],
      );
    });

    // 3 active templates in o.entity: rent (on_track), cloud (price_spike >20%), utilities (missing_bill).
    const tRent = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '15000000',
        partyId: landlordId,
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 5,
        legalEntityId: o.entity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const tCloud = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Hạ tầng Cloud',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '1000000',
        partyId: cloudVendorId,
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 10,
        legalEntityId: o.entity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const tUtilities = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        label: 'Điện nước văn phòng',
        category: 'utilities',
        voucherType: 'cash_payment',
        amount: '2000000',
        expenseAccount: '6421',
        cashAccount: '1111',
        dayOfMonth: 20,
        legalEntityId: o.entity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Post bills in o.entity:
    // - Landlord A: 15,000,000 on 6422 (exact match -> on_track)
    // - Cloud SaaS B: 1,300,000 on 6422 (+30% -> price_spike; disambiguated by partyId on same 6422 account)
    // - Utilities (6421): NOT posted in o.entity -> missing_bill
    // Also post 9,000,000 on 6421 in o.secondEntity AND in otherOrg.entity to verify strict tenant + legal_entity isolation!
    await admin(async (c) => {
      const e1 = randomUUID();
      const e2 = randomUUID();
      const eSecondEntity = randomUUID();
      const eOtherOrg = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id, created_by)
         VALUES ($1, $2, $3, '2026-08-05', 'Rent Aug', 'finance.journal_voucher', $4, $5),
                ($1, $6, $3, '2026-08-10', 'Cloud Aug', 'finance.journal_voucher', $7, $5),
                ($1, $8, $9, '2026-08-20', 'Branch 2 Utilities', 'finance.journal_voucher', $10, $5)`,
        [o.orgId, e1, o.entity, randomUUID(), o.owner, e2, randomUUID(), eSecondEntity, o.secondEntity, randomUUID()],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 15000000, 0, NULL, $3),
                ($1, $2, 2, '1121', 0, 15000000, $4, $3),
                ($1, $5, 1, '6422', 1300000, 0, $6, $3),
                ($1, $5, 2, '1121', 0, 1300000, $6, $3),
                ($1, $7, 1, '6421', 9000000, 0, NULL, $8),
                ($1, $7, 2, '1111', 0, 9000000, NULL, $8)`,
        [o.orgId, e1, o.entity, landlordId, e2, cloudVendorId, eSecondEntity, o.secondEntity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id, created_by)
         VALUES ($1, $2, $3, '2026-08-20', 'Other org utilities', 'finance.journal_voucher', $4, $5)`,
        [otherOrg.orgId, eOtherOrg, otherOrg.entity, randomUUID(), otherOrg.owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6421', 9000000, 0, NULL, $3),
                ($1, $2, 2, '1111', 0, 9000000, NULL, $3)`,
        [otherOrg.orgId, eOtherOrg, otherOrg.entity],
      );
      await c.query('COMMIT');
    });

    const listed = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month, legalEntityId: o.entity },
      { actor: asUser(o.viewer), orgId: o.orgId },
    );
    const summary = listed.varianceSummary;
    expect(summary).toBeDefined();
    expect(summary?.activeCount).toBe(3);
    expect(summary?.missingBillCount).toBe(1);
    expect(summary?.priceSpikeCount).toBe(1);
    expect(summary?.onTrackCount).toBe(1);
    expect(summary?.actionableAccrualCount).toBe(1);
    expect(summary?.totalExpectedAmount).toBe('18000000');
    expect(summary?.totalPostedAmount).toBe('16300000');
    expect(summary?.totalMissingAmount).toBe('2000000');
    expect(summary?.totalSpikeExcessAmount).toBe('300000');

    const byId = new Map(summary!.items.map((item) => [item.templateId, item]));
    expect(byId.get(tRent.id)?.status).toBe('on_track');
    expect(byId.get(tCloud.id)?.status).toBe('price_spike');
    expect(byId.get(tCloud.id)?.variancePercent).toBe('30.0');
    expect(byId.get(tUtilities.id)?.status).toBe('missing_bill');
    expect(byId.get(tUtilities.id)?.accrualNeeded).toBe(true);

    // 1-click accrual draft handoff for missing bill creates an unposted proposal (zero auto-posting).
    const generated = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: o.entity, templateIds: [tUtilities.id] },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(generated.created).toHaveLength(1);
    expect(generated.created[0]?.templateId).toBe(tUtilities.id);

    const jeCountAfterDraft = await admin(async (c) =>
      Number((await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2', [o.orgId, o.entity])).rows[0]?.n ?? 0),
    );
    expect(jeCountAfterDraft).toBe(2);

    const listedAfterDraft = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month, legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(listedAfterDraft.varianceSummary?.actionableAccrualCount).toBe(0);
    const updatedUtilities = listedAfterDraft.varianceSummary?.items.find((i) => i.templateId === tUtilities.id);
    expect(updatedUtilities?.generationStatus).toBe('pending_approval');
  });

  it('stores costObject on templates, propagates it into voucher proposals and posted ledger lines, and keeps untagged templates unchanged (Wave 30-1, #13356)', async () => {
    const o = await makeOrg();
    const otherOrg = await makeOrg();
    const tagged = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: o.entity,
        label: 'Cloud hosting for Alpha',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '4500000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 12,
        costObject: { kind: 'project', code: '  prj-alpha ' },
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const untagged = await rt.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: o.entity,
        label: 'General office water',
        category: 'utilities',
        voucherType: 'cash_payment',
        amount: '300000',
        expenseAccount: '6422',
        cashAccount: '1111',
        dayOfMonth: 15,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    // Audit records structural cost_object_kind/code without leaking PII label.
    const auditRows = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'finance.recurring_expense_template.set'
            AND detail->>'template_id' = $2`,
        [o.orgId, tagged.id],
      ),
    );
    expect(auditRows.rows[0]?.detail).toMatchObject({
      cost_object_kind: 'project',
      cost_object_code: 'PRJ-ALPHA',
    });
    expect(JSON.stringify(auditRows.rows[0]?.detail ?? {})).not.toContain('Alpha');

    // List returns normalized uppercase costObject on tagged template and omits it on untagged template.
    const listed = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-11', legalEntityId: o.entity },
      { actor: asUser(o.viewer), orgId: o.orgId },
    );
    const taggedView = listed.templates.find((t) => t.id === tagged.id);
    const untaggedView = listed.templates.find((t) => t.id === untagged.id);
    expect(taggedView?.costObject).toEqual({ kind: 'project', code: 'PRJ-ALPHA' });
    expect(untaggedView && 'costObject' in untaggedView).toBe(false);

    // Cross-tenant and cross-entity isolation.
    const secondEntityList = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-11', legalEntityId: o.secondEntity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(secondEntityList.templates).toHaveLength(0);
    await expect(
      rt.execute(
        'finance.recurring_expense_template.set',
        {
          id: tagged.id,
          label: 'Tamper',
          category: 'saas_software',
          voucherType: 'bank_debit',
          amount: '100',
          expenseAccount: '6422',
          cashAccount: '1121',
          dayOfMonth: 12,
        },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Updating without costObject preserves the existing tag.
    await rt.execute(
      'finance.recurring_expense_template.set',
      {
        id: tagged.id,
        legalEntityId: o.entity,
        label: 'Cloud hosting for Alpha v2',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '4500000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 12,
      },
      { actor: asUser(o.adminUser), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterPreserve = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-11', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(afterPreserve.templates.find((t) => t.id === tagged.id)?.costObject).toEqual({
      kind: 'project',
      code: 'PRJ-ALPHA',
    });

    // Generate drafts propagates exact costObject to tagged voucher proposal and leaves untagged proposal clean.
    const generated = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month: '2026-11', legalEntityId: o.entity },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(generated.created).toHaveLength(2);
    expect(generated.failed).toHaveLength(0);

    const taggedProposalId = generated.created.find((c) => c.templateId === tagged.id)!.proposalId;
    const untaggedProposalId = generated.created.find((c) => c.templateId === untagged.id)!.proposalId;
    const proposals = await admin((c) =>
      c.query<{ id: string; payload: { costObject?: unknown; lines: Array<{ costObject?: unknown }> } }>(
        `SELECT id, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [o.orgId, [taggedProposalId, untaggedProposalId]],
      ),
    );
    const taggedPayload = proposals.rows.find((p) => p.id === taggedProposalId)!.payload;
    const untaggedPayload = proposals.rows.find((p) => p.id === untaggedProposalId)!.payload;
    expect(taggedPayload.costObject).toEqual({ kind: 'project', code: 'PRJ-ALPHA' });
    expect(taggedPayload.lines[0]?.costObject).toEqual({ kind: 'project', code: 'PRJ-ALPHA' });
    expect('costObject' in untaggedPayload).toBe(false);
    expect('costObject' in (untaggedPayload.lines[0] ?? {})).toBe(false);

    // Approving the tagged proposal persists cost_object_kind/code onto cash_voucher and journal_line.
    await rt.execute(
      'kernel.proposal.approve',
      { id: taggedProposalId, revision: 1 },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const posted = await admin(async (c) => {
      const cv = await c.query<{ id: string; cost_object_kind: string | null; cost_object_code: string | null }>(
        `SELECT id, cost_object_kind, cost_object_code FROM ludy_finance.cash_voucher WHERE org_id = $1 AND proposal_id = $2`,
        [o.orgId, taggedProposalId],
      );
      const jl = await c.query<{ account_code: string; cost_object_kind: string | null; cost_object_code: string | null }>(
        `SELECT jl.account_code, jl.cost_object_kind, jl.cost_object_code
           FROM ludy_finance.journal_line jl
           JOIN ludy_finance.journal_entry je ON je.org_id = jl.org_id AND je.id = jl.entry_id
          WHERE je.org_id = $1 AND je.source_type = 'finance.cash_voucher' AND je.source_id = $2
          ORDER BY jl.line_no`,
        [o.orgId, cv.rows[0]!.id],
      );
      return { cv: cv.rows[0], jl: jl.rows };
    });
    expect(posted.cv).toMatchObject({ cost_object_kind: 'project', cost_object_code: 'PRJ-ALPHA' });
    // buildVoucherJournalEntries tags the expense line (6422) and leaves the cash/bank line (1121) untagged.
    expect(posted.jl).toHaveLength(2);
    expect(posted.jl.find((l) => l.account_code === '6422')).toMatchObject({
      cost_object_kind: 'project',
      cost_object_code: 'PRJ-ALPHA',
    });
    expect(posted.jl.find((l) => l.account_code === '1121')).toMatchObject({
      cost_object_kind: null,
      cost_object_code: null,
    });

    // Explicit null clears costObject on update.
    await rt.execute(
      'finance.recurring_expense_template.set',
      {
        id: tagged.id,
        legalEntityId: o.entity,
        label: 'Cloud hosting general',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '4500000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 12,
        costObject: null,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterClear = await rt.query<FinanceRecurringExpenseTemplatesList>(
      'finance.recurring_expense_templates.list',
      { month: '2026-11', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const clearedView = afterClear.templates.find((t) => t.id === tagged.id);
    expect(clearedView && 'costObject' in clearedView).toBe(false);

    // DB CHECK constraints enforce pairing, valid kind, normalized uppercase code, and reject reserved sentinels.
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.recurring_expense_template
             (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, cost_object_kind, cost_object_code)
           VALUES ($1, $2, 'Bad kind', 'rent', 'bank_debit', 1000, '6422', '1121', 1, 'region', 'NORTH')`,
          [o.orgId, o.entity],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.recurring_expense_template
             (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, cost_object_kind, cost_object_code)
           VALUES ($1, $2, 'Unpaired', 'rent', 'bank_debit', 1000, '6422', '1121', 1, 'project', NULL)`,
          [o.orgId, o.entity],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.recurring_expense_template
             (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, cost_object_kind, cost_object_code)
           VALUES ($1, $2, 'Lowercase', 'rent', 'bank_debit', 1000, '6422', '1121', 1, 'project', 'prj-1')`,
          [o.orgId, o.entity],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.recurring_expense_template
             (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, cost_object_kind, cost_object_code)
           VALUES ($1, $2, 'Reserved', 'rent', 'bank_debit', 1000, '6422', '1121', 1, 'project', 'UNASSIGNED')`,
          [o.orgId, o.entity],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
