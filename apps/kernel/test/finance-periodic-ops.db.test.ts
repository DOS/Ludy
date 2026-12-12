// SPDX-License-Identifier: AGPL-3.0-only
// Unified Batch Periodic Operations Checklist (Wave 69b; Refs #8103) on PostgreSQL 17:
// - Read-only finance.periodic.checklist query across fixed assets (TK 214), prepaid/CCDC (TK 242),
//   recurring fixed-expense templates, and open bank lines.
// - Strict org_id and legal_entity_id tenant isolation + viewer read access.
// - Proposal-only safety invariant: preparing depreciation via kernel.proposal.request and generating
//   recurring drafts via finance.recurring_expense.generate_drafts updates checklist flags cleanly
//   WITHOUT posting any journal_entry or cash_voucher.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEPRECIATION_COMMAND,
  type FinancePeriodicChecklist,
  type FinanceRecurringExpenseGenerateDraftsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('unified batch periodic operations checklist (Wave 69b)', () => {
  const dbName = `ludy_test_periodic_ops_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@periodic-ops.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Định Kỳ ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [orgId, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
          .rows[0]?.id as string,
    );
    return { orgId, owner, viewer, entity, secondEntity };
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

  it('summarizes periodic items, enforces org/entity isolation, and tracks proposal-only preparation without auto-posting', async () => {
    const org1 = await makeOrg();
    const org2 = await makeOrg();
    const month = '2026-08';

    // Empty entity checklist
    const empty = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(empty.legalEntityId).toBe(org1.entity);
    expect(empty.canRunBatch).toBe(false);
    expect(empty.canPrepareDepreciation).toBe(false);
    expect(empty.canGenerateRecurring).toBe(false);
    expect(empty.depreciationPendingProposalId).toBeNull();
    expect(empty.steps.map((s) => [s.key, s.status])).toEqual([
      ['depreciation_fixed_assets', 'not_applicable'],
      ['allocation_prepaid_tools', 'not_applicable'],
      ['recurring_expenses', 'not_applicable'],
      ['bank_and_fx_review', 'done'],
    ]);

    // Seed 1 fixed asset (36,000,000 / 36 = 1,000,000/mo), 1 prepaid cost (6,000,000 / 12 = 500,000/mo), 1 recurring template (15,000,000)
    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Máy chủ nội bộ',
        cost: '36000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 36,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'prepaid_cost',
        name: 'Bộ công cụ văn phòng',
        cost: '6000000',
        assetAccount: '242',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 12,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const rentTemplate = await rt.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '15000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 25,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    // Checklist on org1 default entity shows all 3 actionable steps with exact decimal.js amounts
    const active = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(active.canRunBatch).toBe(true);
    expect(active.canPrepareDepreciation).toBe(true);
    expect(active.canGenerateRecurring).toBe(true);
    expect(active.actionNeededCount).toBe(3);
    expect(active.doneCount).toBe(1);
    expect(active.steps).toEqual([
      { key: 'depreciation_fixed_assets', status: 'action_needed', count: 1, estimatedAmount: '1000000' },
      { key: 'allocation_prepaid_tools', status: 'action_needed', count: 1, estimatedAmount: '500000' },
      { key: 'recurring_expenses', status: 'action_needed', count: 1, estimatedAmount: '15000000' },
      { key: 'bank_and_fx_review', status: 'done', count: 0, estimatedAmount: null },
    ]);

    // Legal entity isolation: secondEntity of org1 must not see entity 1's assets or recurring rules
    const otherEntity = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month, legalEntityId: org1.secondEntity },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(otherEntity.legalEntityId).toBe(org1.secondEntity);
    expect(otherEntity.canRunBatch).toBe(false);
    expect(otherEntity.steps[0]?.status).toBe('not_applicable');
    expect(otherEntity.steps[1]?.status).toBe('not_applicable');
    expect(otherEntity.steps[2]?.status).toBe('not_applicable');

    // Cross-org isolation: org2 must not see org1's assets or recurring rules
    const otherOrg = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org2.owner), orgId: org2.orgId },
    );
    expect(otherOrg.canRunBatch).toBe(false);
    expect(otherOrg.steps[0]?.status).toBe('not_applicable');

    // Proposal-only preparation: request depreciation proposal + generate recurring drafts
    const depProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: DEPRECIATION_COMMAND,
        input: { month, legalEntityId: org1.entity },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const recDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(recDrafts.created.length).toBe(1);

    // Checklist now blocks duplicate proposal creation and shows pending depreciation proposal ID,
    // while keeping recurring_expenses action_needed until the draft is actually executed/posted.
    const afterPrep = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterPrep.depreciationPendingProposalId).toBe(depProposal.proposalId);
    expect(afterPrep.canPrepareDepreciation).toBe(false);
    expect(afterPrep.canGenerateRecurring).toBe(false);
    expect(afterPrep.canRunBatch).toBe(false);
    expect(afterPrep.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '15000000',
    });

    // Safety invariant: ZERO journal entries or cash vouchers were posted automatically
    const ledgerCounts = await admin(async (c) => {
      const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [org1.orgId]);
      const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [org1.orgId]);
      return { journalEntries: Number(je.rows[0]?.n ?? 0), cashVouchers: Number(cv.rows[0]?.n ?? 0) };
    });
    expect(ledgerCounts).toEqual({ journalEntries: 0, cashVouchers: 0 });

    // Editing the template amount to 18M for future months must keep the pending 15M draft amount on this month's checklist.
    await rt.execute(
      'finance.recurring_expense_template.set',
      {
        id: rentTemplate.id,
        label: 'Thuê văn phòng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '18000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 25,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const afterTemplateEdit = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterTemplateEdit.canGenerateRecurring).toBe(false);
    expect(afterTemplateEdit.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '15000000',
    });

    // Rejecting the recurring draft re-enables generation using the updated template amount (18M) and never marks done.
    const firstProposalId = recDrafts.created[0]?.proposalId as string;
    await rt.execute(
      'kernel.proposal.reject',
      { id: firstProposalId, reason: 'Cần cập nhật lại hóa đơn thuê' },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const afterReject = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterReject.canGenerateRecurring).toBe(true);
    expect(afterReject.canRunBatch).toBe(true);
    expect(afterReject.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '18000000',
    });

    // Regenerate -> simulate 'failed' -> still action_needed and regeneratable.
    const secondDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(secondDrafts.created).toHaveLength(1);
    const failedProposalId = secondDrafts.created[0]?.proposalId as string;
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'failed' WHERE org_id = $1 AND id = $2`, [org1.orgId, failedProposalId]),
    );
    const afterFail = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterFail.canGenerateRecurring).toBe(true);
    expect(afterFail.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '18000000',
    });

    // Regenerate a third time and approve -> DB status 'executed' -> recurring_expenses becomes done with count=1 (no fan-out).
    const thirdDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(thirdDrafts.created).toHaveLength(1);
    const finalProposalId = thirdDrafts.created[0]?.proposalId as string;
    const finalDetail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: finalProposalId },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: finalProposalId, revision: finalDetail.revision },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const afterExecute = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterExecute.canGenerateRecurring).toBe(false);
    expect(afterExecute.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'done',
      count: 1,
      estimatedAmount: null,
    });
  });
});
