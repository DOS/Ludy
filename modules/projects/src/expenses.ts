// SPDX-License-Identifier: AGPL-3.0-only
// Non-labor project expenses & live project cost margin recomputation (Wave 25 Slice 1, #9539, Refs #9538).
// One write path via Runtime.execute() enforcing project_owner_write_allowed + private-project RLS and currency parity.
import { sql } from 'kysely';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  auditValue,
  tableWrite,
  zProjectExpenseCreateInput,
  zProjectExpenseDeleteInput,
  zProjectExpenseListInput,
  zProjectExpenseUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectExpense,
  type ProjectExpenseCategory,
  type ProjectExpenseDeleteResult,
  type ProjectExpenseListResult,
  type ProjectExpenseMutateResult,
  type ProjectExpenseVoucherHandoffStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  formatCostDecimalOutput,
  loadProject,
  loadProjectMarginSummary,
  memberProfilesMap,
  normalizeExpenseAmountInput,
  syncProjectCostAlertState,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_EXPENSE = TABLES.ludy_projects.project_expense;

export interface RawExpenseRow {
  id: string;
  project_id: string;
  budget_line_id: string | null;
  category: string;
  title: string;
  vendor_name: string | null;
  incurred_on: Date | string;
  amount: string;
  currency: string;
  billable: boolean;
  billed_at: Date | string | null;
  invoice_ref: string | null;
  voucher_handoff_status: string;
  finance_voucher_proposal_id: string | null;
  finance_invoice_draft_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

export function toDateString(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  const y = String(value.getUTCFullYear()).padStart(4, '0');
  const m = String(value.getUTCMonth() + 1).padStart(2, '0');
  const d = String(value.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export async function loadExpenseProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean | 'share',
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, lock);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError('PROJECT_TEMPLATE_FORBIDDEN', 409, 'Không thể ghi nhận chi phí trên mẫu dự án');
      }
    }
    throw err;
  }
}

function assertExpenseCurrencyMatchesProject(
  requestedCurrency: ProjectBudgetCurrency | undefined,
  projectCurrency: ProjectBudgetCurrency,
): ProjectBudgetCurrency {
  const effective = requestedCurrency ?? projectCurrency;
  if (effective !== projectCurrency) {
    throw new DomainError(
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ của chi phí phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return effective;
}

export function hydrateExpenses(
  rows: ReadonlyArray<RawExpenseRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
  canManageFlag: boolean,
): ProjectExpense[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      budgetLineId: row.budget_line_id,
      category: row.category as ProjectExpenseCategory,
      title: row.title,
      vendorName: row.vendor_name,
      incurredOn: toDateString(row.incurred_on),
      amount: formatCostDecimalOutput(row.amount) ?? '0.0000',
      currency: row.currency as ProjectBudgetCurrency,
      billable: row.billable,
      billedAt: row.billed_at === null ? null : toIso(row.billed_at),
      invoiceRef: row.invoice_ref,
      voucherHandoffStatus: row.voucher_handoff_status as ProjectExpenseVoucherHandoffStatus,
      financeVoucherProposalId: row.finance_voucher_proposal_id,
      financeInvoiceDraftId: row.finance_invoice_draft_id,
      note: row.note,
      createdBy: row.created_by,
      createdByDisplayName: profile ? profile.displayName ?? profile.email ?? null : null,
      canManage: canManageFlag,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

export async function fetchExpenseRowById(
  trx: Trx,
  orgId: string,
  projectId: string,
  expenseId: string,
  lock: boolean,
): Promise<RawExpenseRow | undefined> {
  const { rows } = await sql<RawExpenseRow>`
    SELECT
      pe.id,
      pe.project_id,
      pe.budget_line_id,
      pe.category,
      pe.title,
      pe.vendor_name,
      pe.incurred_on::text AS incurred_on,
      pe.amount::text AS amount,
      pe.currency,
      pe.billable,
      pe.billed_at,
      pe.invoice_ref,
      pe.voucher_handoff_status,
      pe.finance_voucher_proposal_id,
      pe.finance_invoice_draft_id,
      pe.note,
      pe.created_by,
      pe.created_at,
      pe.updated_at
    FROM ludy_projects.project_expense pe
    WHERE pe.org_id = ${orgId}::uuid
      AND pe.project_id = ${projectId}::uuid
      AND pe.id = ${expenseId}::uuid
    ${lock ? sql`FOR UPDATE OF pe` : sql``}
    LIMIT 1`.execute(trx);
  return rows[0];
}

export const projectExpenseList = defineQuery({
  name: 'projects.expense.list',
  input: zProjectExpenseListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectExpenseListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    const limit = input.limit ?? PROJECT_EXPENSE_LIST_LIMIT;
    const offset = input.offset ?? 0;

    let filterSql = sql`pe.org_id = ${ctx.orgId}::uuid AND pe.project_id = ${project.id}::uuid`;
    if (input.budgetLineId !== undefined) {
      filterSql = sql`${filterSql} AND pe.budget_line_id = ${input.budgetLineId}::uuid`;
    }
    if (input.category !== undefined) {
      filterSql = sql`${filterSql} AND pe.category = ${input.category}`;
    }
    if (input.from !== undefined) {
      filterSql = sql`${filterSql} AND pe.incurred_on >= ${input.from}::date`;
    }
    if (input.to !== undefined) {
      filterSql = sql`${filterSql} AND pe.incurred_on <= ${input.to}::date`;
    }
    if (input.billableOnly === true) {
      filterSql = sql`${filterSql} AND pe.billable = true`;
    }

    const [{ rows: countRows }, { rows: rawRows }, marginSummary] = await Promise.all([
      sql<{ n: number }>`
        SELECT pg_catalog.count(*)::int AS n
        FROM ludy_projects.project_expense pe
        WHERE ${filterSql}`.execute(ctx.trx),
      sql<RawExpenseRow>`
        SELECT
          pe.id,
          pe.project_id,
          pe.budget_line_id,
          pe.category,
          pe.title,
          pe.vendor_name,
          pe.incurred_on::text AS incurred_on,
          pe.amount::text AS amount,
          pe.currency,
          pe.billable,
          pe.billed_at,
          pe.invoice_ref,
          pe.voucher_handoff_status,
          pe.finance_voucher_proposal_id,
          pe.finance_invoice_draft_id,
          pe.note,
          pe.created_by,
          pe.created_at,
          pe.updated_at
        FROM ludy_projects.project_expense pe
        WHERE ${filterSql}
        ORDER BY pe.incurred_on DESC, pe.id DESC
        LIMIT ${limit}
        OFFSET ${offset}`.execute(ctx.trx),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);

    const creatorIds = rawRows.map((r) => r.created_by).filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const canManageProj = canManageProject(ctx.role, userId, project.owner_user_id);
    const canWrite = canWriteProject(ctx.role, project.status);
    const canEditRows = canManageProj && project.status !== 'archived';
    const expenses = hydrateExpenses(rawRows, profiles, canEditRows);
    const totalCount = Number(countRows[0]?.n ?? 0);

    return {
      projectId: project.id,
      projectCurrency: project.budget_currency,
      defaultHourlyCostRate: formatCostDecimalOutput(project.default_hourly_cost_rate),
      expenses,
      totalCount,
      hasMore: offset + expenses.length < totalCount,
      canManageProject: canManageProj,
      canWrite,
      marginSummary,
    };
  },
});

export const projectExpenseCreate = defineCommand({
  name: 'projects.expense.create',
  input: zProjectExpenseCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'org_id',
      'project_id',
      'budget_line_id',
      'category',
      'title',
      'vendor_name',
      'incurred_on',
      'amount',
      'currency',
      'billable',
      'billed_at',
      'invoice_ref',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectExpenseMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = assertExpenseCurrencyMatchesProject(input.currency, project.budget_currency);
    const amount = normalizeExpenseAmountInput(input.amount);
    const vendorName = normalizeOptionalText(input.vendorName) ?? null;
    const note = normalizeOptionalText(input.note) ?? null;
    const budgetLineId = input.budgetLineId ?? null;
    if (budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, budgetLineId);
    }

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_expense')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        budget_line_id: budgetLineId,
        category: input.category,
        title: input.title.trim(),
        vendor_name: vendorName,
        incurred_on: input.incurredOn,
        amount,
        currency,
        billable: input.billable,
        billed_at: null,
        invoice_ref: null,
        note,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const row = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, inserted.id, false);
    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const expense = hydrateExpenses([row!], profiles, true)[0]!;
    const marginSummary = await syncProjectCostAlertState(ctx, project);

    ctx.audit({
      projectId: project.id,
      expenseId: expense.id,
      category: expense.category,
      title: auditValue(PROJECT_EXPENSE, 'title', expense.title),
      vendorName: auditValue(PROJECT_EXPENSE, 'vendor_name', expense.vendorName),
      incurredOn: expense.incurredOn,
      amount: expense.amount,
      currency: expense.currency,
      billable: expense.billable,
      note: auditValue(PROJECT_EXPENSE, 'note', expense.note),
    });
    await ctx.emit('projects.expense.created', {
      projectId: project.id,
      expenseId: expense.id,
      category: expense.category,
      amount: expense.amount,
      currency: expense.currency,
    });
    await ctx.activity('projects.project', project.id, 'projects.expense.created', 'Ghi nhận chi phí dự án');

    return { expense, marginSummary };
  },
});

export const projectExpenseUpdate = defineCommand({
  name: 'projects.expense.update',
  input: zProjectExpenseUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'budget_line_id',
      'category',
      'title',
      'vendor_name',
      'incurred_on',
      'amount',
      'currency',
      'billable',
      'note',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectExpenseMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, input.expenseId, true);
    if (!existing) {
      throw new DomainError('PROJECT_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản chi phí này');
    }
    if (existing.billed_at !== null || existing.finance_invoice_draft_id !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_ALREADY_BILLED',
        409,
        'Khoản chi phí đã gắn hóa đơn nên không thể chỉnh sửa hoặc xóa',
      );
    }
    const linkedWorkOrder = await ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedWorkOrder) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_WORK_ORDER',
        409,
        'Khoản chi phí được tạo từ lệnh giao việc đã nghiệm thu nên không thể chỉnh sửa hoặc xóa',
      );
    }
    const linkedAdvanceSettlement = await ctx.trx
      .selectFrom('ludy_projects.project_cash_advance_settlement')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedAdvanceSettlement) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
        409,
        'Khoản chi phí được tạo từ chứng từ hoàn ứng tạm ứng nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedSubcontractCert = await ctx.trx
      .selectFrom('ludy_projects.project_subcontract_cert')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedSubcontractCert) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_SUBCONTRACT_CERT',
        409,
        'Khoản chi phí được tạo từ biên bản nghiệm thu thầu phụ đã phê duyệt nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedMaterialReceipt = await ctx.trx
      .selectFrom('ludy_projects.project_material_receipt')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedMaterialReceipt) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
        409,
        'Khoản chi phí được tạo từ phiếu nhập vật tư công trường đã phê duyệt nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedEquipmentCheckout = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedEquipmentCheckout) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_EQUIPMENT_CHECKOUT',
        409,
        'Khoản chi phí được tạo từ phiếu mượn trả thiết bị nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    if (existing.voucher_handoff_status !== 'none' || existing.finance_voucher_proposal_id !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_FINANCE_LOCKED',
        409,
        'Khoản chi phí đã gửi đề xuất hoặc đã hạch toán sang Tài chính nên không thể chỉnh sửa hoặc xóa',
      );
    }

    const nextCurrency = assertExpenseCurrencyMatchesProject(
      input.currency ?? (existing.currency as ProjectBudgetCurrency),
      project.budget_currency,
    );
    const nextCategory = input.category ?? (existing.category as ProjectExpenseCategory);
    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
    const nextVendorName =
      input.vendorName !== undefined ? (normalizeOptionalText(input.vendorName) ?? null) : existing.vendor_name;
    const nextIncurredOn = input.incurredOn ?? toDateString(existing.incurred_on);
    const nextAmount =
      input.amount !== undefined ? normalizeExpenseAmountInput(input.amount) : (formatCostDecimalOutput(existing.amount) ?? existing.amount);
    const nextBillable = input.billable ?? existing.billable;
    const nextNote = input.note !== undefined ? (normalizeOptionalText(input.note) ?? null) : existing.note;
    const nextBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    if (nextBudgetLineId !== null && nextBudgetLineId !== existing.budget_line_id) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, nextBudgetLineId);
    }

    await ctx.trx
      .updateTable('ludy_projects.project_expense')
      .set({
        budget_line_id: nextBudgetLineId,
        category: nextCategory,
        title: nextTitle,
        vendor_name: nextVendorName,
        incurred_on: nextIncurredOn,
        amount: nextAmount,
        currency: nextCurrency,
        billable: nextBillable,
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const updated = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, existing.id, false);
    const profiles = updated?.created_by ? await memberProfilesMap(ctx.trx, [updated.created_by]) : new Map();
    const expense = hydrateExpenses([updated!], profiles, true)[0]!;
    const marginSummary = await syncProjectCostAlertState(ctx, project);

    ctx.audit({
      projectId: project.id,
      expenseId: expense.id,
      category: expense.category,
      title: auditValue(PROJECT_EXPENSE, 'title', expense.title),
      vendorName: auditValue(PROJECT_EXPENSE, 'vendor_name', expense.vendorName),
      incurredOn: expense.incurredOn,
      amount: expense.amount,
      currency: expense.currency,
      billable: expense.billable,
      note: auditValue(PROJECT_EXPENSE, 'note', expense.note),
    });
    await ctx.emit('projects.expense.updated', {
      projectId: project.id,
      expenseId: expense.id,
      amount: expense.amount,
      currency: expense.currency,
    });
    await ctx.activity('projects.project', project.id, 'projects.expense.updated', 'Cập nhật chi phí dự án');

    return { expense, marginSummary };
  },
});

export const projectExpenseDelete = defineCommand({
  name: 'projects.expense.delete',
  input: zProjectExpenseDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectExpenseDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, input.expenseId, true);
    if (!existing) {
      throw new DomainError('PROJECT_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản chi phí này');
    }
    if (existing.billed_at !== null || existing.finance_invoice_draft_id !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_ALREADY_BILLED',
        409,
        'Khoản chi phí đã gắn hóa đơn nên không thể chỉnh sửa hoặc xóa',
      );
    }
    const linkedWorkOrder = await ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedWorkOrder) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_WORK_ORDER',
        409,
        'Khoản chi phí được tạo từ lệnh giao việc đã nghiệm thu nên không thể chỉnh sửa hoặc xóa',
      );
    }
    const linkedAdvanceSettlement = await ctx.trx
      .selectFrom('ludy_projects.project_cash_advance_settlement')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedAdvanceSettlement) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
        409,
        'Khoản chi phí được tạo từ chứng từ hoàn ứng tạm ứng nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedSubcontractCert = await ctx.trx
      .selectFrom('ludy_projects.project_subcontract_cert')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedSubcontractCert) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_SUBCONTRACT_CERT',
        409,
        'Khoản chi phí được tạo từ biên bản nghiệm thu thầu phụ đã phê duyệt nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedMaterialReceipt = await ctx.trx
      .selectFrom('ludy_projects.project_material_receipt')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedMaterialReceipt) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
        409,
        'Khoản chi phí được tạo từ phiếu nhập vật tư công trường đã phê duyệt nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    const linkedEquipmentCheckout = await ctx.trx
      .selectFrom('ludy_projects.project_equipment_checkouts')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedEquipmentCheckout) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_EQUIPMENT_CHECKOUT',
        409,
        'Khoản chi phí được tạo từ phiếu mượn trả thiết bị nên không thể chỉnh sửa hoặc xóa trực tiếp',
      );
    }
    if (existing.voucher_handoff_status !== 'none' || existing.finance_voucher_proposal_id !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_FINANCE_LOCKED',
        409,
        'Khoản chi phí đã gửi đề xuất hoặc đã hạch toán sang Tài chính nên không thể chỉnh sửa hoặc xóa',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_expense')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const marginSummary = await syncProjectCostAlertState(ctx, project);

    ctx.audit({
      projectId: project.id,
      expenseId: existing.id,
      amount: formatCostDecimalOutput(existing.amount),
      currency: existing.currency,
    });
    await ctx.emit('projects.expense.deleted', {
      projectId: project.id,
      expenseId: existing.id,
    });
    await ctx.activity('projects.project', project.id, 'projects.expense.deleted', 'Xóa khoản chi phí dự án');

    return {
      deleted: true,
      expenseId: existing.id,
      projectId: project.id,
      marginSummary,
    };
  },
});

export const projectExpenseCommands = [
  projectExpenseCreate,
  projectExpenseUpdate,
  projectExpenseDelete,
] as const;

export const projectExpenseQueries = [projectExpenseList] as const;
