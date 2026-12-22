// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 1 (#11763): Comprehensive PG17 DB integration tests for:
//   1. Project BOQ Budget Lines CRUD, bulk_upsert, reorder, batch_assign, locked/archived/code-uniqueness/currency locks
//   2. Zero-Double-Counting Deterministic Variance Engine reconciling 1:1 with loadProjectMarginSummary across
//      expenses, materials (with partial returns), work order accept auto-inherit, cash advance settle auto-inherit,
//      and unallocated + time_entry labor bucket
//   3. Opt-in CRM Quote kickoff (createBudgetLinesFromQuote) with milestone linkage
//   4. Change Order apply (create_new, adjust_existing, negative revised rejection 422 BUDGET_LINE_NEGATIVE_REVISED_AMOUNT)
//   5. Icebox #11606 Item 3: projects.material.sync_finance_costs keyset cursor pagination past 200 rows
//   6. Icebox #11606 Item 4: historical returned_on <= toOn cutoff & post-cutoff void inclusion in
//      projects.portfolio.profitability and projects.retainer.month_end_console.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBudgetLineBatchAssignResult,
  zProjectBudgetLineBulkUpsertResult,
  zProjectBudgetLineDeleteResult,
  zProjectBudgetLineListResult,
  zProjectBudgetLineMutateResult,
  zProjectBudgetLineReorderResult,
  zProjectBudgetLineVarianceSummaryResult,
  zProjectChangeOrderApplyResult,
  zProjectCreateFromCrmQuoteResult,
  zProjectMaterialSyncFinanceCostsResult,
  type ProjectBudgetLineBatchAssignResult,
  type ProjectBudgetLineBulkUpsertResult,
  type ProjectBudgetLineDeleteResult,
  type ProjectBudgetLineListResult,
  type ProjectBudgetLineMutateResult,
  type ProjectBudgetLineReorderResult,
  type ProjectBudgetLineVarianceSummaryResult,
  type ProjectCashAdvanceMutateResult,
  type ProjectCashAdvanceSettleExpenseResult,
  type ProjectChangeOrderApplyResult,
  type ProjectChangeOrderMutateResult,
  type ProjectCreateFromCrmQuoteResult,
  type ProjectExpenseMutateResult,
  type ProjectMaterialIssueMutateResult,
  type ProjectMaterialSyncFinanceCostsResult,
  type ProjectPortfolioProfitabilityResult,
  type ProjectRetainerMonthEndConsoleResult,
  type ProjectWorkOrderAcceptResult,
  type ProjectWorkOrderCreateResult,
  type Quote,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { defineQuery, DomainError, Runtime, type QueryDef, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';
import { z } from 'zod';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 37A Slice 1 (#11763): Project BOQ Budget Lines, Variance Engine, CRM/CO Sync & #11606 Items 3 & 4', () => {
  const dbName = `ludy_w37a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const stubQuotes = new Map<string, Quote>();

  const stubCrmQueries: QueryDef<unknown, unknown>[] = [
    defineQuery({
      name: 'crm.quote.get',
      input: z.object({ quoteId: z.string() }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (_ctx, input) => {
        const q = stubQuotes.get(input.quoteId);
        if (!q) throw new DomainError('QUOTE_NOT_FOUND', 404, 'Not found');
        return q;
      },
    }) as unknown as QueryDef<unknown, unknown>,
    defineQuery({
      name: 'crm.deal.sales_orders',
      input: z.object({ dealId: z.string() }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async () => [],
    }) as unknown as QueryDef<unknown, unknown>,
  ];

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const res = await client.query<T>(text, values);
      return res.rows;
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37a-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function seedClosedStockPeriod(
    orgId: string,
    itemId: string,
    month: string,
    closingQty: string,
    closingValue: string,
    unitCost: string,
  ): Promise<void> {
    const entityRows = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
      [orgId],
    );
    const entityId = entityRows[0]!.id;
    const periodRows = await adminQuery<{ id: string }>(
      'INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, $3, 0) RETURNING id',
      [orgId, entityId, `${month}-01`],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.stock_period_item
        (org_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
       VALUES ($1, $2, $3, 0, 0, $4, $5, 0, 0, $4, $5, $6)`,
      [orgId, periodRows[0]!.id, itemId, closingQty, closingValue, unitCost],
    );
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

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';

    pool = createPool({ connectionString: appU.toString(), max: 8 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects', 'finance', 'crm'] as const;
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      appEnabled: async () => true,
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...financeCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...financeQueries,
        ...stubCrmQueries,
        ...projectsQueries,
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('supports CRUD, bulk_upsert, reorder, batch_assign, locked/archived rules, currency lock, and zero-double-counting 1:1 reconciliation with loadProjectMarginSummary', async () => {
    const owner = await person('owner-boq');
    const member = await person('member-boq');
    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty BOQ Wave37A');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Thi cong noi that A1',
      budgetAmount: '50000000',
      budgetCurrency: 'VND',
      defaultHourlyCostRate: '200000',
    });

    // 1. Create BOQ line with plannedQuantity * plannedUnitRate auto-calculation.
    const l1 = await exec<ProjectBudgetLineMutateResult>(org.orgId, owner.userId, 'projects.budget_line.create', {
      projectId,
      code: 'BOQ-01',
      name: 'Vat tu go MDF',
      category: 'materials',
      unit: 'm2',
      plannedQuantity: '50',
      plannedUnitRate: '300000',
      alertThresholdPct: 80,
    });
    expect(zProjectBudgetLineMutateResult.parse(l1)).toEqual(l1);
    expect(l1.line.plannedAmount).toBe('15000000.0000');
    expect(l1.line.revisedAmount).toBe('15000000.0000');
    expect(l1.line.currency).toBe('VND');

    // Duplicate code (case-insensitive) rejected.
    await expectErrorCode(
      exec(org.orgId, owner.userId, 'projects.budget_line.create', {
        projectId,
        code: 'boq-01',
        name: 'Duplicate',
        category: 'materials',
        plannedAmount: '1000',
      }),
      'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
    );

    // Changing project currency while active budget lines exist is rejected.
    await expectErrorCode(
      exec(org.orgId, owner.userId, 'projects.project.update', {
        projectId,
        budgetCurrency: 'USD',
      }),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

    // 2. Bulk upsert updates BOQ-01 and creates BOQ-02 & BOQ-03.
    const upserted = await exec<ProjectBudgetLineBulkUpsertResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.bulk_upsert',
      {
        projectId,
        items: [
          {
            code: 'BOQ-01',
            name: 'Vat tu go MDF chong am',
            category: 'materials',
            unit: 'm2',
            plannedAmount: '16000000',
            revisedAmount: '16000000',
            sourceKind: 'csv_import',
          },
          {
            code: 'BOQ-02',
            name: 'Thau phu thi cong dien nuoc',
            category: 'subcontractor',
            plannedAmount: '10000000',
            alertThresholdPct: 75,
          },
          {
            code: 'BOQ-03',
            name: 'Chi phi van chuyen & tam ung hien truong',
            category: 'travel',
            plannedAmount: '5000000',
            alertThresholdPct: 80,
          },
        ],
      },
    );
    expect(zProjectBudgetLineBulkUpsertResult.parse(upserted)).toEqual(upserted);
    expect(upserted.createdCount).toBe(2);
    expect(upserted.updatedCount).toBe(1);
    expect(upserted.lines).toHaveLength(3);

    const line1 = upserted.lines.find((l) => l.code === 'BOQ-01')!;
    const line2 = upserted.lines.find((l) => l.code === 'BOQ-02')!;
    const line3 = upserted.lines.find((l) => l.code === 'BOQ-03')!;

    // 3. Reorder lines.
    const reordered = await exec<ProjectBudgetLineReorderResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.reorder',
      {
        projectId,
        orderedIds: [line3.id, line1.id, line2.id],
      },
    );
    expect(zProjectBudgetLineReorderResult.parse(reordered)).toEqual(reordered);
    expect(reordered.lines.map((l) => l.code)).toEqual(['BOQ-03', 'BOQ-01', 'BOQ-02']);

    // 4. Lock line1 -> reject edits & delete until unlocked.
    await exec<ProjectBudgetLineMutateResult>(org.orgId, owner.userId, 'projects.budget_line.update', {
      projectId,
      budgetLineId: line1.id,
      status: 'locked',
    });
    await expectErrorCode(
      exec(org.orgId, owner.userId, 'projects.budget_line.update', {
        projectId,
        budgetLineId: line1.id,
        name: 'Cannot edit while locked',
      }),
      'PROJECT_BUDGET_LINE_LOCKED',
    );
    await expectErrorCode(
      exec(org.orgId, owner.userId, 'projects.budget_line.delete', {
        projectId,
        budgetLineId: line1.id,
      }),
      'PROJECT_BUDGET_LINE_LOCKED',
    );
    await exec<ProjectBudgetLineMutateResult>(org.orgId, owner.userId, 'projects.budget_line.update', {
      projectId,
      budgetLineId: line1.id,
      status: 'active',
    });

    // 4b. Updating qty/rate on an unrevised line recomputes plannedAmount and carries into revisedAmount.
    const qtyRateUpdated = await exec<ProjectBudgetLineMutateResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.update',
      {
        projectId,
        budgetLineId: line1.id,
        plannedQuantity: '12',
        plannedUnitRate: '1000000',
      },
    );
    expect(qtyRateUpdated.line.plannedAmount).toBe('12000000.0000');
    expect(qtyRateUpdated.line.revisedAmount).toBe('12000000.0000');
    // Restore line1 back to 10 x 1,000,000 = 10,000,000 for deterministic reconciliation math below.
    const restoredLine1 = await exec<ProjectBudgetLineMutateResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.update',
      {
        projectId,
        budgetLineId: line1.id,
        plannedQuantity: '10',
        plannedUnitRate: '1000000',
      },
    );
    expect(restoredLine1.line.plannedAmount).toBe('10000000.0000');
    expect(restoredLine1.line.revisedAmount).toBe('10000000.0000');

    // 5. Seed real cost items across ALL 4 cost tables + labor time_entry for Zero-Double-Counting verification!
    // 5a. Labor: 2 hours (120 mins) @ 200,000/hr = 400,000 VND (unallocated bucket).
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-09-01T02:00:00.000Z',
      durationMinutes: 120,
      billable: true,
      note: 'Site supervision',
    });

    // 5b. Expense on line1: 3,000,000 + unallocated expense: 1,200,000.
    const exp1 = await exec<ProjectExpenseMutateResult>(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      budgetLineId: line1.id,
      category: 'other',
      title: 'Phu kien ban le',
      incurredOn: '2026-09-02',
      amount: '3000000',
      billable: false,
    });
    expect(exp1.expense.budgetLineId).toBe(line1.id);

    const expUnalloc = await exec<ProjectExpenseMutateResult>(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'other',
      title: 'Chi phi phat sinh chua gan BOQ',
      incurredOn: '2026-09-02',
      amount: '1200000',
      billable: false,
    });
    expect(expUnalloc.expense.budgetLineId).toBeNull();

    // 5c. Material issue on line1: 20 units @ 500,000 = 10,000,000, partial return 4 units -> net 8,000,000.
    const mat1 = await exec<ProjectMaterialIssueMutateResult>(org.orgId, owner.userId, 'projects.material.issue', {
      projectId,
      budgetLineId: line1.id,
      sourceKind: 'manual',
      itemName: 'Tam MDF 17mm',
      unit: 'tam',
      issuedOn: '2026-09-03',
      quantity: '20',
      unitCost: '500000',
    });
    expect(mat1.issue.budgetLineId).toBe(line1.id);
    await exec(org.orgId, owner.userId, 'projects.material.return', {
      projectId,
      issueId: mat1.issue.id,
      returnKind: 'partial_return',
      returnedOn: '2026-09-04',
      quantity: '4',
    });

    // 5d. Work order on line2: 8,000,000 (status = 'sent' -> Committed = 8,000,000; 80% >= 75% threshold -> warning!).
    const wo1 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        budgetLineId: line2.id,
        vendorName: 'Doi dien nuoc Minh Tuan',
        title: 'Thi cong dien am tuong',
        agreedAmount: '8000000',
        asDraft: false,
      },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(wo1.workOrder.budgetLineId).toBe(line2.id);

    // 5e. Cash advance on line3: 4,500,000 (open -> Committed = 4,500,000; 90% >= 80% -> warning!).
    const adv1 = await exec<ProjectCashAdvanceMutateResult>(org.orgId, owner.userId, 'projects.cash_advance.create', {
      projectId,
      budgetLineId: line3.id,
      recipientName: 'Nguyen Van Hung',
      purpose: 'Tam ung xe tai + boc xep',
      amount: '4500000',
      advanceDate: '2026-09-02',
    });
    expect(adv1.advance.budgetLineId).toBe(line3.id);

    // Check variance_summary BEFORE work order accept & cash advance settle.
    const varBefore = await query<ProjectBudgetLineVarianceSummaryResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.variance_summary',
      { projectId },
    );
    expect(zProjectBudgetLineVarianceSummaryResult.parse(varBefore)).toEqual(varBefore);

    const vLine1Before = varBefore.lines.find((l) => l.id === line1.id)!;
    const vLine2Before = varBefore.lines.find((l) => l.id === line2.id)!;
    const vLine3Before = varBefore.lines.find((l) => l.id === line3.id)!;

    expect(vLine1Before.actualExpenseAmount).toBe('3000000.0000');
    expect(vLine1Before.actualMaterialAmount).toBe('8000000.0000');
    expect(vLine1Before.actualAmount).toBe('11000000.0000');
    expect(vLine1Before.committedAmount).toBe('0.0000');
    expect(vLine1Before.varianceStatus).toBe('healthy');

    expect(vLine2Before.actualAmount).toBe('0.0000');
    expect(vLine2Before.committedWorkOrderAmount).toBe('8000000.0000');
    expect(vLine2Before.varianceStatus).toBe('warning');

    expect(vLine3Before.actualAmount).toBe('0.0000');
    expect(vLine3Before.committedAdvanceAmount).toBe('4500000.0000');
    expect(vLine3Before.varianceStatus).toBe('warning');

    // Exact 1:1 reconciliation with loadProjectMarginSummary BEFORE transitions!
    const sumActualLinesBefore = varBefore.lines.reduce((acc, l) => acc.plus(money(l.actualAmount)), new Decimal(0));
    expect(sumActualLinesBefore.plus(money(varBefore.unallocated.actualAmount)).toFixed(4)).toBe(
      varBefore.marginSummary.totalActualCostAmount,
    );
    expect(varBefore.totals.actualTotal).toBe(varBefore.marginSummary.totalActualCostAmount);
    expect(varBefore.totals.actualExpenseTotal).toBe(varBefore.marginSummary.expenseTotalAmount);
    expect(varBefore.totals.actualMaterialTotal).toBe(varBefore.marginSummary.materialCostAmount);
    expect(varBefore.totals.laborCostTotal).toBe(varBefore.marginSummary.laborCostAmount);
    expect(varBefore.totals.committedAdvanceTotal).toBe(varBefore.marginSummary.openAdvanceAmount);

    // 6. Accept work order wo1 -> MUST auto-inherit line2.id onto created expense, drop Committed 8M -> 0, Actual 0 -> 8M (ZERO double-counting!).
    const woAccepted = await exec<ProjectWorkOrderAcceptResult>(
      org.orgId,
      owner.userId,
      'projects.work_order.accept',
      {
        projectId,
        workOrderId: wo1.workOrder.id,
        incurredOn: '2026-09-05',
        createFinancePayableProposal: false,
      },
    );
    expect(woAccepted.workOrder.status).toBe('accepted');

    // 7. Settle cash advance adv1 partially with 2,500,000 receipt -> MUST auto-inherit line3.id onto created expense,
    // Committed drops 4.5M -> 2.0M, Actual rises 0 -> 2.5M, Total Exposure stays EXACTLY 4.5M (ZERO double-counting!).
    const advSettled = await exec<ProjectCashAdvanceSettleExpenseResult>(
      org.orgId,
      owner.userId,
      'projects.cash_advance.settle_expense',
      {
        projectId,
        advanceId: adv1.advance.id,
        category: 'travel',
        title: 'Hoa don xe tai chuyen 1',
        incurredOn: '2026-09-05',
        amount: '2500000',
      },
    );
    expect(advSettled.expense.budgetLineId).toBe(line3.id);

    const varAfter = await query<ProjectBudgetLineVarianceSummaryResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.variance_summary',
      { projectId },
    );
    const vLine2After = varAfter.lines.find((l) => l.id === line2.id)!;
    const vLine3After = varAfter.lines.find((l) => l.id === line3.id)!;

    expect(vLine2After.committedWorkOrderAmount).toBe('0.0000');
    expect(vLine2After.actualExpenseAmount).toBe('8000000.0000');
    expect(vLine2After.totalExposureAmount).toBe('8000000.0000');

    expect(vLine3After.committedAdvanceAmount).toBe('2000000.0000');
    expect(vLine3After.actualExpenseAmount).toBe('2500000.0000');
    expect(vLine3After.totalExposureAmount).toBe('4500000.0000');

    // Exact 1:1 reconciliation with loadProjectMarginSummary AFTER transitions!
    const sumActualLinesAfter = varAfter.lines.reduce((acc, l) => acc.plus(money(l.actualAmount)), new Decimal(0));
    expect(sumActualLinesAfter.plus(money(varAfter.unallocated.actualAmount)).toFixed(4)).toBe(
      varAfter.marginSummary.totalActualCostAmount,
    );
    expect(varAfter.totals.actualTotal).toBe(varAfter.marginSummary.totalActualCostAmount);
    expect(varAfter.totals.committedAdvanceTotal).toBe(varAfter.marginSummary.openAdvanceAmount);
    expect(varAfter.totals.committedWorkOrderTotal).toBe('0.0000');

    // 8. batch_assign moves expUnalloc onto line3 (pushing line3 exposure to 5.7M > 5.0M -> over_budget!).
    const assigned = await exec<ProjectBudgetLineBatchAssignResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.batch_assign',
      {
        projectId,
        budgetLineId: line3.id,
        items: [{ kind: 'expense', id: expUnalloc.expense.id }],
      },
    );
    expect(zProjectBudgetLineBatchAssignResult.parse(assigned)).toEqual(assigned);
    expect(assigned.updatedCount).toBe(1);
    expect(assigned.updatedByKind.expense).toBe(1);

    const varAfterAssign = await query<ProjectBudgetLineVarianceSummaryResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.variance_summary',
      { projectId },
    );
    const vLine3Over = varAfterAssign.lines.find((l) => l.id === line3.id)!;
    expect(vLine3Over.totalExposureAmount).toBe('5700000.0000');
    expect(vLine3Over.remainingAmount).toBe('-700000.0000');
    expect(vLine3Over.varianceStatus).toBe('over_budget');
    expect(varAfterAssign.totals.overBudgetLineCount).toBe(1);
    expect(varAfterAssign.unallocated.actualExpenseAmount).toBe('0.0000');
    expect(varAfterAssign.unallocated.laborCostAmount).toBe('400000.0000');

    // 9. Delete line3 -> FK ON DELETE SET NULL moves its expenses & advances back to unallocated, reconciliation still 1:1!
    const deleted = await exec<ProjectBudgetLineDeleteResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.delete',
      { projectId, budgetLineId: line3.id },
    );
    expect(zProjectBudgetLineDeleteResult.parse(deleted)).toEqual(deleted);

    const varAfterDel = await query<ProjectBudgetLineVarianceSummaryResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.variance_summary',
      { projectId },
    );
    expect(varAfterDel.lines).toHaveLength(2);
    expect(varAfterDel.unallocated.actualExpenseAmount).toBe('3700000.0000');
    expect(varAfterDel.unallocated.committedAdvanceAmount).toBe('2000000.0000');
    expect(varAfterDel.totals.actualTotal).toBe(varAfterDel.marginSummary.totalActualCostAmount);
    expect(varAfterDel.totals.committedAdvanceTotal).toBe(varAfterDel.marginSummary.openAdvanceAmount);
  }, 60_000);

  it('syncs BOQ lines from opt-in CRM Quote kickoff and Change Order apply (create_new, adjust_existing, negative revised rejection)', async () => {
    const owner = await person('owner-crm-co');
    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty CRM CO Wave37A');

    const partyId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Khach hang ABC')`,
      [org.orgId, partyId],
    );

    const quoteId = randomUUID();
    const dealId = randomUUID();
    const stockItemId = randomUUID();
    stubQuotes.set(quoteId, {
      id: quoteId,
      dealId,
      dealTitle: 'Du an Bao gia BOQ',
      partyId,
      partyName: 'Khach hang ABC',
      number: 'BG-2026-001',
      revision: 1,
      revisesId: null,
      status: 'accepted',
      expired: false,
      validUntil: '2026-12-31',
      currency: 'VND',
      subtotal: '30000000',
      vatAmount: '3000000',
      total: '33000000',
      note: null,
      sentAt: '2026-09-01T00:00:00.000Z',
      acceptedAt: '2026-09-02T00:00:00.000Z',
      declinedAt: null,
      acceptedLineNos: [1, 2],
      tainted: false,
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Cung cap tu dien cong nghiep',
          unit: 'bo',
          quantity: '2',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10%',
          amount: '20000000',
          vatAmount: '2000000',
          stockItemId,
          optional: false,
          selected: true,
        },
        {
          lineNo: 2,
          kind: 'item',
          description: 'Lap dat & chay thu',
          unit: 'goi',
          quantity: '1',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10%',
          amount: '10000000',
          vatAmount: '1000000',
          stockItemId: null,
          optional: false,
          selected: true,
        },
      ],
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-02T00:00:00.000Z',
    } as Quote);

    // 1. CRM kickoff with opt-in createBudgetLinesFromQuote + createMilestonesFromLines.
    const kickoff = await exec<ProjectCreateFromCrmQuoteResult>(
      org.orgId,
      owner.userId,
      'projects.project.create_from_crm_quote',
      {
        quoteId,
        createMilestonesFromLines: true,
        createBudgetLinesFromQuote: true,
      },
    );
    expect(zProjectCreateFromCrmQuoteResult.parse(kickoff)).toEqual(kickoff);
    expect(kickoff.createdMilestonesCount).toBe(2);
    expect(kickoff.createdBudgetLinesCount).toBe(2);

    const boqAfterKickoff = await query<ProjectBudgetLineListResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.list',
      { projectId: kickoff.projectId },
    );
    expect(zProjectBudgetLineListResult.parse(boqAfterKickoff)).toEqual(boqAfterKickoff);
    expect(boqAfterKickoff.lines).toHaveLength(2);
    expect(boqAfterKickoff.lines[0]!.code).toBe('BOQ-01');
    expect(boqAfterKickoff.lines[0]!.category).toBe('materials');
    expect(boqAfterKickoff.lines[0]!.sourceKind).toBe('crm_quote');
    expect(boqAfterKickoff.lines[0]!.sourceQuoteLineNo).toBe(1);
    expect(boqAfterKickoff.lines[0]!.milestoneId).toBeTruthy();
    expect(boqAfterKickoff.lines[1]!.code).toBe('BOQ-02');
    expect(boqAfterKickoff.lines[1]!.category).toBe('other');
    expect(boqAfterKickoff.lines[1]!.milestoneId).toBeTruthy();

    // 2. Change Order #1: create_new BOQ line + milestone.
    const co1 = await exec<ProjectChangeOrderMutateResult>(
      org.orgId,
      owner.userId,
      'projects.change_order.create',
      {
        projectId: kickoff.projectId,
        title: 'Bo sung cam bien nhiet',
        amountDelta: '5000000',
      },
    );
    await exec(org.orgId, owner.userId, 'projects.change_order.record_internal_decision', {
      projectId: kickoff.projectId,
      changeOrderId: co1.changeOrder.id,
      decision: 'approved',
    });
    const co1Apply = await exec<ProjectChangeOrderApplyResult>(
      org.orgId,
      owner.userId,
      'projects.change_order.apply',
      {
        projectId: kickoff.projectId,
        changeOrderId: co1.changeOrder.id,
        createMilestone: true,
        budgetLineAction: {
          mode: 'create_new',
          category: 'equipment',
        },
      },
    );
    expect(zProjectChangeOrderApplyResult.parse(co1Apply)).toEqual(co1Apply);
    expect(co1Apply.appliedMilestoneId).toBeTruthy();
    expect(co1Apply.appliedBudgetLineId).toBeTruthy();

    const boqAfterCo1 = await query<ProjectBudgetLineListResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.list',
      { projectId: kickoff.projectId },
    );
    const co1Line = boqAfterCo1.lines.find((l) => l.id === co1Apply.appliedBudgetLineId)!;
    expect(co1Line.code).toBe('CO-001');
    expect(co1Line.sourceKind).toBe('change_order');
    expect(co1Line.changeOrderId).toBe(co1.changeOrder.id);
    expect(co1Line.milestoneId).toBe(co1Apply.appliedMilestoneId);
    expect(co1Line.revisedAmount).toBe('5000000.0000');

    // 3. Change Order #2: negative delta > revisedAmount -> 422 BUDGET_LINE_NEGATIVE_REVISED_AMOUNT;
    //    then adjust_existing on BOQ-01 (20M - 6M = 14M) succeeds!
    const co2 = await exec<ProjectChangeOrderMutateResult>(
      org.orgId,
      owner.userId,
      'projects.change_order.create',
      {
        projectId: kickoff.projectId,
        title: 'Giam bot hang muc',
        amountDelta: '-6000000',
      },
    );
    await exec(org.orgId, owner.userId, 'projects.change_order.record_internal_decision', {
      projectId: kickoff.projectId,
      changeOrderId: co2.changeOrder.id,
      decision: 'approved',
    });

    await expectErrorCode(
      exec(org.orgId, owner.userId, 'projects.change_order.apply', {
        projectId: kickoff.projectId,
        changeOrderId: co2.changeOrder.id,
        budgetLineAction: {
          mode: 'adjust_existing',
          budgetLineId: co1Line.id, // revised = 5M, delta = -6M => -1M!
        },
      }),
      'BUDGET_LINE_NEGATIVE_REVISED_AMOUNT',
    );

    const co2Apply = await exec<ProjectChangeOrderApplyResult>(
      org.orgId,
      owner.userId,
      'projects.change_order.apply',
      {
        projectId: kickoff.projectId,
        changeOrderId: co2.changeOrder.id,
        budgetLineAction: {
          mode: 'adjust_existing',
          budgetLineId: boqAfterKickoff.lines[0]!.id, // revised = 20M, delta = -6M => 14M
        },
      },
    );
    expect(co2Apply.appliedBudgetLineId).toBe(boqAfterKickoff.lines[0]!.id);

    const boqAfterCo2 = await query<ProjectBudgetLineListResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.list',
      { projectId: kickoff.projectId },
    );
    const updatedLine1 = boqAfterCo2.lines.find((l) => l.id === boqAfterKickoff.lines[0]!.id)!;
    expect(updatedLine1.plannedAmount).toBe('20000000.0000');
    expect(updatedLine1.revisedAmount).toBe('14000000.0000');
    expect(updatedLine1.changeOrderId).toBe(co2.changeOrder.id);

    // Regression: re-importing via bulk_upsert without revisedAmount must NOT clobber applied CO revisedAmount.
    await exec<ProjectBudgetLineMutateResult>(org.orgId, owner.userId, 'projects.budget_line.update', {
      projectId: kickoff.projectId,
      budgetLineId: updatedLine1.id,
      note: 'Ghi chu bao toan',
    });
    const reimported = await exec<ProjectBudgetLineBulkUpsertResult>(
      org.orgId,
      owner.userId,
      'projects.budget_line.bulk_upsert',
      {
        projectId: kickoff.projectId,
        items: [
          {
            code: updatedLine1.code,
            name: updatedLine1.name,
            category: updatedLine1.category,
            plannedAmount: '20000000',
          },
        ],
      },
    );
    const afterReimportLine1 = reimported.lines.find((l) => l.id === updatedLine1.id)!;
    expect(afterReimportLine1.revisedAmount).toBe('14000000.0000');
    expect(afterReimportLine1.note).toBe('Ghi chu bao toan');
  }, 60_000);

  it('paginates projects.material.sync_finance_costs cleanly past 200 provisional rows (#11606 Item 3)', async () => {
    const owner = await person('owner-sync-cursor');
    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty Cursor Sync 11606');

    const stockItem = await exec<{ id: string }>(org.orgId, owner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'BULONG-M10',
      name: 'Bu long M10',
      unit: 'cai',
      stockAccount: '156',
      trade: 'goods',
    });
    // Closed August 2026 period (unitCost = 12,000, finalized), while September 2026 stays open (provisional).
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type)
       VALUES ($1, $2, '2026-08-05', '1000', 'manual')`,
      [org.orgId, stockItem.id],
    );
    await seedClosedStockPeriod(org.orgId, stockItem.id, '2026-08', '1000', '12000000', '12000');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Du an 215 phieu vat tu',
      budgetAmount: '50000000',
      budgetCurrency: 'VND',
    });

    // Seed 215 provisional finance_stock material issues:
    //   - 50 in closed 2026-08 (will finalize to unit_cost=12000, unit_cost_provisional=false)
    //   - 165 in open 2026-09 (will update unit_cost=12000, stay unit_cost_provisional=true)
    const valuesSql: string[] = [];
    const params: unknown[] = [org.orgId, projectId, stockItem.id];
    for (let i = 0; i < 215; i += 1) {
      const issuedOn = i < 50 ? '2026-08-15' : '2026-09-10';
      const pIdx = params.push(issuedOn);
      valuesSql.push(
        `($1, $2, 'finance_stock', $3, 'BULONG-M10', 'Bu long M10', 'cai', $${pIdx}::date, 1, 10000, true, 'VND', 'issued')`,
      );
    }
    await adminQuery(
      `INSERT INTO ludy_projects.project_material_issue (
         org_id, project_id, source_kind, finance_stock_item_id, item_code, item_name, unit,
         issued_on, quantity, unit_cost, unit_cost_provisional, currency, status
       ) VALUES ${valuesSql.join(', ')}`,
      params,
    );

    // Passing both issueIds and cursor must be rejected by contract validation.
    await expect(
      exec(org.orgId, owner.userId, 'projects.material.sync_finance_costs', {
        projectId,
        issueIds: [randomUUID()],
        cursor: { issuedOn: '2026-08-15', id: randomUUID() },
      }),
    ).rejects.toThrow();

    // Page 1: processes oldest 200 rows (all 50 closed Aug rows + 150 open Sep rows).
    const page1 = await exec<ProjectMaterialSyncFinanceCostsResult>(
      org.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId },
    );
    expect(zProjectMaterialSyncFinanceCostsResult.parse(page1)).toEqual(page1);
    expect(page1.processedCount).toBe(200);
    expect(page1.checkedCount).toBe(200);
    expect(page1.finalizedCount).toBe(50);
    expect(page1.stillProvisionalCount).toBe(150);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.nextCursor!.issuedOn).toBe('2026-09-10');
    expect(page1.remainingProvisionalCount).toBe(165);

    // Page 2 with cursor: processes remaining 15 rows with hasMore = false, nextCursor = null.
    const page2 = await exec<ProjectMaterialSyncFinanceCostsResult>(
      org.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId, cursor: page1.nextCursor! },
    );
    expect(zProjectMaterialSyncFinanceCostsResult.parse(page2)).toEqual(page2);
    expect(page2.processedCount).toBe(15);
    expect(page2.checkedCount).toBe(15);
    expect(page2.updatedCount).toBe(15);
    expect(page2.finalizedCount).toBe(0);
    expect(page2.stillProvisionalCount).toBe(15);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.remainingProvisionalCount).toBe(165);
  }, 60_000);

  it('respects historical returned_on <= periodEnd cutoff and includes post-cutoff voids in profitability and retainer month-end console (#11606 Item 4)', async () => {
    const owner = await person('owner-hist-ret');
    const org = await createOrg(rt, asUser(owner.userId), 'Cong ty Historical Cutoff 11606');

    const { projectId: retProjId } = await exec<{ projectId: string }>(
      org.orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Retainer Bao tri Thang',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        budgetAmount: '20000000',
        budgetHours: '40',
      },
    );
    await exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: retProjId,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '20000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
    });

    // Issue #1: 10 units @ 100,000 = 1,000,000 on 2026-01-15.
    //   - Partial return 2 units on 2026-01-25 (within Jan!)
    //   - Partial return 4 units on 2026-02-05 (AFTER Jan cutoff!)
    //   => Jan historical cost = (10 - 2) * 100,000 = 800,000; All-time cost = (10 - 6) * 100,000 = 400,000.
    const issue1 = await exec<ProjectMaterialIssueMutateResult>(org.orgId, owner.userId, 'projects.material.issue', {
      projectId: retProjId,
      sourceKind: 'manual',
      itemName: 'Cap mang Cat6',
      unit: 'cuon',
      issuedOn: '2026-01-15',
      quantity: '10',
      unitCost: '100000',
    });
    await exec(org.orgId, owner.userId, 'projects.material.return', {
      projectId: retProjId,
      issueId: issue1.issue.id,
      returnKind: 'partial_return',
      returnedOn: '2026-01-25',
      quantity: '2',
    });
    await exec(org.orgId, owner.userId, 'projects.material.return', {
      projectId: retProjId,
      issueId: issue1.issue.id,
      returnKind: 'partial_return',
      returnedOn: '2026-02-05',
      quantity: '4',
    });

    // Issue #2: 5 units @ 100,000 = 500,000 on 2026-01-18, VOIDED on 2026-02-03 (AFTER Jan cutoff!).
    //   => Jan historical cost MUST include 500,000 (total Jan = 1,300,000); All-time cost MUST exclude it (total = 400,000).
    const issue2 = await exec<ProjectMaterialIssueMutateResult>(org.orgId, owner.userId, 'projects.material.issue', {
      projectId: retProjId,
      sourceKind: 'manual',
      itemName: 'Bo chia mang 8 port',
      unit: 'cai',
      issuedOn: '2026-01-18',
      quantity: '5',
      unitCost: '100000',
    });
    await exec(org.orgId, owner.userId, 'projects.material.return', {
      projectId: retProjId,
      issueId: issue2.issue.id,
      returnKind: 'void',
      returnedOn: '2026-02-03',
    });

    // Issue #3: 3 units @ 100,000 = 300,000 on 2026-01-20, VOIDED on 2026-01-28 (WITHIN Jan cutoff!).
    //   => Excluded in BOTH Jan historical and all-time.
    const issue3 = await exec<ProjectMaterialIssueMutateResult>(org.orgId, owner.userId, 'projects.material.issue', {
      projectId: retProjId,
      sourceKind: 'manual',
      itemName: 'Hat mang RJ45',
      unit: 'hop',
      issuedOn: '2026-01-20',
      quantity: '3',
      unitCost: '100000',
    });
    await exec(org.orgId, owner.userId, 'projects.material.return', {
      projectId: retProjId,
      issueId: issue3.issue.id,
      returnKind: 'void',
      returnedOn: '2026-01-28',
    });

    // 1. Portfolio profitability WITH Jan window: 800,000 + 500,000 = 1,300,000.
    const profJan = await query<ProjectPortfolioProfitabilityResult>(
      org.orgId,
      owner.userId,
      'projects.portfolio.profitability',
      { fromOn: '2026-01-01', toOn: '2026-01-31' },
    );
    const janRow = profJan.projects.find((p) => p.projectId === retProjId)!;
    expect(money(janRow.totalCostAmount).toFixed(0)).toBe('1300000');

    // 2. Portfolio profitability ALL-TIME (no window): 400,000.
    const profAll = await query<ProjectPortfolioProfitabilityResult>(
      org.orgId,
      owner.userId,
      'projects.portfolio.profitability',
      {},
    );
    const allRow = profAll.projects.find((p) => p.projectId === retProjId)!;
    expect(money(allRow.totalCostAmount).toFixed(0)).toBe('400000');

    // 3. Retainer month-end console for 2026-01 uses per-project current_end_on = '2026-01-31' -> 1,300,000!
    const retConsole = await query<ProjectRetainerMonthEndConsoleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.month_end_console',
      { billingMonth: '2026-01' },
    );
    const retRow = retConsole.rows.find((r) => r.projectId === retProjId)!;
    expect(money(retRow.totalCostAmount!).toFixed(0)).toBe('1300000');
  }, 60_000);
});
