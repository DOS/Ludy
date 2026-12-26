// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 1 (#11385): Project Cash Advance (TK 141) Engine, Atomic Settlement into Live Margin
// (Zero Double-Counting), and Human-Approved Finance Bridge.
// Strict module boundaries: NEVER imports modules/finance and NEVER queries Finance tables directly.
// All cross-module Finance & Kernel proposal calls route through ctx.run / ctx.query gated by module status.
import { sql } from 'kysely';
import {
  ADVANCE_REQUEST_COMMAND,
  CURRENCY_MINOR_UNITS,
  EMPLOYEE_ADVANCE_LINE_MAX,
  EXPENSE_CLAIM_COMMAND,
  PROJECT_CASH_ADVANCE_LIST_LIMIT,
  auditValue,
  tableWrite,
  zProjectCashAdvanceCancelInput,
  zProjectCashAdvanceCreateInput,
  zProjectCashAdvanceGetInput,
  zProjectCashAdvanceLinkFinanceAdvanceInput,
  zProjectCashAdvanceListInput,
  zProjectCashAdvanceLiveFinanceStatusInput,
  zProjectCashAdvanceProposeFinanceAdvanceInput,
  zProjectCashAdvanceProposeFinanceSettlementInput,
  zProjectCashAdvanceRecordCashReturnInput,
  zProjectCashAdvanceResetFinanceLinkInput,
  zProjectCashAdvanceSettleExpenseInput,
  zProjectCashAdvanceUpdateInput,
  type EmployeeAdvanceView,
  type ExpenseClaimDeltaModeContract,
  type ExpenseClaimDetailView,
  type ProjectBudgetCurrency,
  type ProjectCashAdvance,
  type ProjectCashAdvanceGetResult,
  type ProjectCashAdvanceLinkFinanceAdvanceResult,
  type ProjectCashAdvanceListResult,
  type ProjectCashAdvanceLiveFinanceStatusItem,
  type ProjectCashAdvanceLiveFinanceStatusResult,
  type ProjectCashAdvanceMutateResult,
  type ProjectCashAdvanceProposalStatus,
  type ProjectCashAdvanceProposeFinanceAdvanceResult,
  type ProjectCashAdvanceProposeFinanceSettlementResult,
  type ProjectCashAdvanceRecordCashReturnResult,
  type ProjectCashAdvanceResetFinanceLinkResult,
  type ProjectCashAdvanceSettleExpenseResult,
  type ProjectCashAdvanceSettlement,
  type ProjectCashAdvanceSettlementClaimStatus,
  type ProjectCashAdvanceSettlementKindContract,
  type ProjectCashAdvanceStatusContract,
  type ProjectExpenseCategory,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  fetchExpenseRowById,
  hydrateExpenses,
  loadExpenseProject,
  toDateString,
  toIso,
} from './expenses.ts';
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
  syncProjectCostAlertState,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_CASH_ADVANCE = TABLES.ludy_projects.project_cash_advance;
const PROJECT_CASH_ADVANCE_SETTLEMENT = TABLES.ludy_projects.project_cash_advance_settlement;
const PROJECT_EXPENSE = TABLES.ludy_projects.project_expense;

const ZERO = new Decimal(0);
const BOOK_AMOUNT_MAX_DIGITS = 15;
const MAX_RESUBMIT_CHAIN_DEPTH = 20;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out.trimEnd();
}

function sanitizeFinanceText(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    out += cp <= 0x1f || cp === 0x7f ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function trimDecimalDisplay(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value;
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

function normalizeAdvanceAmountInput(value: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_CASH_ADVANCE_INVALID_AMOUNT', 422, 'Số tiền tạm ứng không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_CASH_ADVANCE_INVALID_AMOUNT', 422, 'Số tiền tạm ứng phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function assertAdvanceCurrencyMatchesProject(
  requestedCurrency: ProjectBudgetCurrency | undefined,
  projectCurrency: ProjectBudgetCurrency,
): ProjectBudgetCurrency {
  const effective = requestedCurrency ?? projectCurrency;
  if (effective !== projectCurrency) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ tạm ứng phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return effective;
}

export function convertAdvanceAmountToBookCurrency(
  amount: string,
  sourceCurrency: ProjectBudgetCurrency,
  bookCurrency: string,
  exchangeRate: string | null | undefined,
): { bookAmount: string; appliedRate: string | null; originalAmount: string } {
  const amountDec = money(amount);
  const originalAmount = formatCostDecimalOutput(amount) ?? amount;
  if (!amountDec.isFinite() || amountDec.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_CASH_ADVANCE_INVALID_AMOUNT', 422, 'Số tiền tạm ứng phải lớn hơn 0');
  }
  const decimals = CURRENCY_MINOR_UNITS[bookCurrency.trim().toUpperCase()] ?? 2;

  if (sourceCurrency === bookCurrency) {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_UNEXPECTED_RATE',
        422,
        'Khoản tạm ứng cùng đồng tiền sổ sách không sử dụng tỷ giá quy đổi',
      );
    }
    const rounded = amountDec.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
    if (rounded.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_INVALID_AMOUNT',
        422,
        'Số tiền quy đổi sang đồng tiền sổ sách phải lớn hơn 0',
      );
    }
    const bookAmount = decimals === 0 ? rounded.toFixed(0) : trimDecimalDisplay(rounded.toFixed(decimals));
    const intDigits = bookAmount.split('.')[0]?.length ?? 0;
    if (intDigits > BOOK_AMOUNT_MAX_DIGITS) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_INVALID_AMOUNT',
        422,
        'Số tiền quy đổi vượt quá giới hạn chứng từ kế toán',
      );
    }
    return { bookAmount, appliedRate: null, originalAmount };
  }

  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_RATE_REQUIRED',
      422,
      'Dự án dùng ngoại tệ khác đồng tiền sổ sách bắt buộc nhập tỷ giá quy đổi do người dùng xác nhận',
    );
  }
  const rateDec = money(exchangeRate);
  if (!rateDec.isFinite() || rateDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang đồng tiền sổ sách phải lớn hơn 0',
    );
  }
  const converted = amountDec.mul(rateDec).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  if (converted.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_INVALID_AMOUNT',
      422,
      'Số tiền quy đổi sang đồng tiền sổ sách phải lớn hơn 0',
    );
  }
  const bookAmount = decimals === 0 ? converted.toFixed(0) : trimDecimalDisplay(converted.toFixed(decimals));
  const intDigits = bookAmount.split('.')[0]?.length ?? 0;
  if (intDigits > BOOK_AMOUNT_MAX_DIGITS) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_INVALID_AMOUNT',
      422,
      'Số tiền quy đổi vượt quá giới hạn chứng từ kế toán',
    );
  }
  return { bookAmount, appliedRate: exchangeRate, originalAmount };
}

function appendFxSuffix(
  base: string,
  currency: ProjectBudgetCurrency,
  originalAmount: string,
  exchangeRate: string | null,
  maxLen: number,
): string {
  const cleaned = base.trim();
  if (exchangeRate === null) {
    return sliceUtf16Safe(cleaned, maxLen);
  }
  const suffix = ` [FX ${trimDecimalDisplay(originalAmount)} ${currency} x ${exchangeRate}]`;
  if (suffix.length >= maxLen) {
    return sliceUtf16Safe(suffix.trim(), maxLen);
  }
  return `${sliceUtf16Safe(cleaned, maxLen - suffix.length)}${suffix}`;
}

export function computeAdvanceOpenRemaining(row: {
  amount: string;
  settled_expense_amount: string;
  returned_cash_amount: string;
  overspend_reimbursed_amount: string;
  status: string;
}): InstanceType<typeof Decimal> {
  if (row.status === 'cancelled' || row.status === 'settled') {
    return ZERO;
  }
  const amount = money(row.amount);
  const settledApplied = money(row.settled_expense_amount).minus(
    money(row.overspend_reimbursed_amount),
  );
  const returned = money(row.returned_cash_amount);
  const open = amount.minus(settledApplied).minus(returned);
  return open.greaterThan(ZERO) ? open.toDecimalPlaces(4, Decimal.ROUND_HALF_UP) : ZERO;
}

interface RawAdvanceRow {
  id: string;
  project_id: string;
  task_id: string | null;
  milestone_id: string | null;
  budget_line_id: string | null;
  recipient_user_id: string | null;
  recipient_party_id: string | null;
  recipient_name: string;
  advance_date: Date | string;
  due_date: Date | string | null;
  amount: string;
  settled_expense_amount: string;
  returned_cash_amount: string;
  overspend_reimbursed_amount: string;
  currency: string;
  purpose: string;
  note: string | null;
  status: string;
  finance_advance_id: string | null;
  finance_advance_proposal_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  settlement_count: number;
  unbridged_receipt_count: number;
  unbridged_cash_return_count: number;
}

interface RawSettlementRow {
  id: string;
  project_id: string;
  advance_id: string;
  settlement_kind: string;
  expense_id: string | null;
  expense_title: string | null;
  expense_category: string | null;
  settled_on: Date | string;
  amount: string;
  applied_to_advance_amount: string;
  overspend_amount: string;
  finance_claim_id: string | null;
  finance_claim_proposal_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

async function databaseTodayVn(trx: Trx): Promise<string> {
  const { rows } = await sql<{ today_vn: string }>`
    SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`.execute(trx);
  return rows[0]?.today_vn ?? new Date().toISOString().slice(0, 10);
}

function hydrateAdvances(
  rows: ReadonlyArray<RawAdvanceRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
  todayVn: string,
  canManageFlag: boolean,
): ProjectCashAdvance[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    const dueDate = row.due_date === null ? null : toDateString(row.due_date);
    const openRemaining = computeAdvanceOpenRemaining(row);
    const isOverdue =
      (row.status === 'open' || row.status === 'partially_settled') &&
      openRemaining.greaterThan(ZERO) &&
      dueDate !== null &&
      dueDate < todayVn;
    return {
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      milestoneId: row.milestone_id,
      budgetLineId: row.budget_line_id,
      recipientUserId: row.recipient_user_id,
      recipientPartyId: row.recipient_party_id,
      recipientName: row.recipient_name,
      advanceDate: toDateString(row.advance_date),
      dueDate,
      amount: formatCostDecimalOutput(row.amount) ?? '0.0000',
      settledExpenseAmount: formatCostDecimalOutput(row.settled_expense_amount) ?? '0.0000',
      returnedCashAmount: formatCostDecimalOutput(row.returned_cash_amount) ?? '0.0000',
      overspendReimbursedAmount: formatCostDecimalOutput(row.overspend_reimbursed_amount) ?? '0.0000',
      openRemainingAmount: openRemaining.toFixed(4),
      currency: row.currency as ProjectBudgetCurrency,
      purpose: row.purpose,
      note: row.note,
      status: row.status as ProjectCashAdvanceStatusContract,
      isOverdue,
      financeAdvanceId: row.finance_advance_id,
      financeAdvanceProposalId: row.finance_advance_proposal_id,
      settlementCount: Number(row.settlement_count ?? 0),
      unbridgedReceiptCount: Number(row.unbridged_receipt_count ?? 0),
      unbridgedCashReturnCount: Number(row.unbridged_cash_return_count ?? 0),
      createdBy: row.created_by,
      createdByDisplayName: profile ? profile.displayName ?? profile.email ?? null : null,
      canManage: canManageFlag,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

function hydrateSettlements(
  rows: ReadonlyArray<RawSettlementRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectCashAdvanceSettlement[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      advanceId: row.advance_id,
      settlementKind: row.settlement_kind as ProjectCashAdvanceSettlementKindContract,
      expenseId: row.expense_id,
      expenseTitle: row.expense_title,
      expenseCategory: row.expense_category as ProjectExpenseCategory | null,
      settledOn: toDateString(row.settled_on),
      amount: formatCostDecimalOutput(row.amount) ?? '0.0000',
      appliedToAdvanceAmount: formatCostDecimalOutput(row.applied_to_advance_amount) ?? '0.0000',
      overspendAmount: formatCostDecimalOutput(row.overspend_amount) ?? '0.0000',
      financeClaimId: row.finance_claim_id,
      financeClaimProposalId: row.finance_claim_proposal_id,
      note: row.note,
      createdBy: row.created_by,
      createdByDisplayName: profile ? profile.displayName ?? profile.email ?? null : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

async function fetchAdvanceRowById(
  trx: Trx,
  orgId: string,
  projectId: string,
  advanceId: string,
  lock: boolean,
): Promise<RawAdvanceRow | undefined> {
  if (lock) {
    // Lock the bare advance row first (PostgreSQL forbids FOR UPDATE on queries with aggregate subqueries).
    const { rows: lockRows } = await sql<{ id: string }>`
      SELECT pca.id
      FROM ludy_projects.project_cash_advance pca
      WHERE pca.org_id = ${orgId}::uuid
        AND pca.project_id = ${projectId}::uuid
        AND pca.id = ${advanceId}::uuid
      FOR UPDATE OF pca
      LIMIT 1`.execute(trx);
    if (lockRows.length === 0) return undefined;
  }

  const { rows } = await sql<RawAdvanceRow>`
    SELECT
      pca.id,
      pca.project_id,
      pca.task_id,
      pca.milestone_id,
      pca.budget_line_id,
      pca.recipient_user_id,
      pca.recipient_party_id,
      pca.recipient_name,
      pca.advance_date::text AS advance_date,
      pca.due_date::text AS due_date,
      pca.amount::text AS amount,
      pca.settled_expense_amount::text AS settled_expense_amount,
      pca.returned_cash_amount::text AS returned_cash_amount,
      pca.overspend_reimbursed_amount::text AS overspend_reimbursed_amount,
      pca.currency,
      pca.purpose,
      pca.note,
      pca.status,
      pca.finance_advance_id,
      pca.finance_advance_proposal_id,
      pca.created_by,
      pca.created_at,
      pca.updated_at,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_projects.project_cash_advance_settlement s
        WHERE s.org_id = pca.org_id
          AND s.project_id = pca.project_id
          AND s.advance_id = pca.id
      ) AS settlement_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_projects.project_cash_advance_settlement s
        WHERE s.org_id = pca.org_id
          AND s.project_id = pca.project_id
          AND s.advance_id = pca.id
          AND s.settlement_kind = 'expense_receipt'
          AND s.finance_claim_id IS NULL
      ) AS unbridged_receipt_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_projects.project_cash_advance_settlement s
        WHERE s.org_id = pca.org_id
          AND s.advance_id = pca.id
          AND s.settlement_kind = 'cash_return'
          AND s.finance_claim_id IS NULL
      ) AS unbridged_cash_return_count
    FROM ludy_projects.project_cash_advance pca
    WHERE pca.org_id = ${orgId}::uuid
      AND pca.project_id = ${projectId}::uuid
      AND pca.id = ${advanceId}::uuid
    LIMIT 1`.execute(trx);
  return rows[0];
}

async function fetchSettlementsByAdvanceId(
  trx: Trx,
  orgId: string,
  projectId: string,
  advanceId: string,
): Promise<RawSettlementRow[]> {
  const { rows } = await sql<RawSettlementRow>`
    SELECT
      s.id,
      s.project_id,
      s.advance_id,
      s.settlement_kind,
      s.expense_id,
      pe.title AS expense_title,
      pe.category AS expense_category,
      s.settled_on::text AS settled_on,
      s.amount::text AS amount,
      s.applied_to_advance_amount::text AS applied_to_advance_amount,
      s.overspend_amount::text AS overspend_amount,
      s.finance_claim_id,
      s.finance_claim_proposal_id,
      s.note,
      s.created_by,
      s.created_at,
      s.updated_at
    FROM ludy_projects.project_cash_advance_settlement s
    LEFT JOIN ludy_projects.project_expense pe
      ON pe.org_id = s.org_id
     AND pe.id = s.expense_id
    WHERE s.org_id = ${orgId}::uuid
      AND s.project_id = ${projectId}::uuid
      AND s.advance_id = ${advanceId}::uuid
    ORDER BY s.settled_on DESC, s.created_at DESC, s.id DESC`.execute(trx);
  return rows;
}

async function assertTaskBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_task')
    .select('task_id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('task_id', '=', taskId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc này trong dự án');
  }
}

async function assertMilestoneBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PROJECT_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');
  }
}

async function resolveRecipientDetails(
  trx: Trx,
  orgId: string,
  opts: {
    recipientUserId: string | null;
    recipientPartyId: string | null;
    recipientName: string | undefined;
  },
): Promise<{
  recipientUserId: string | null;
  recipientPartyId: string | null;
  recipientName: string;
}> {
  let resolvedName = opts.recipientName?.trim() ?? '';

  if (opts.recipientUserId !== null) {
    const member = await trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', orgId)
      .where('user_id', '=', opts.recipientUserId)
      .executeTakeFirst();
    if (!member) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_RECIPIENT_NOT_FOUND',
        404,
        'Không tìm thấy thành viên nhận tạm ứng trong tổ chức này',
      );
    }
    if (resolvedName === '') {
      const profiles = await memberProfilesMap(trx, [opts.recipientUserId]);
      const prof = profiles.get(opts.recipientUserId);
      resolvedName = (prof?.displayName ?? prof?.email ?? '').trim();
    }
  }

  if (opts.recipientPartyId !== null) {
    const party = await trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name'])
      .where('org_id', '=', orgId)
      .where('id', '=', opts.recipientPartyId)
      .executeTakeFirst();
    if (!party) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_PARTY_NOT_FOUND',
        404,
        'Không tìm thấy đối tượng nhận tạm ứng trong danh bạ tổ chức',
      );
    }
    if (resolvedName === '') {
      resolvedName = party.name.trim();
    }
  }

  if (resolvedName.length === 0) {
    throw new DomainError(
      'PROJECT_CASH_ADVANCE_RECIPIENT_REQUIRED',
      422,
      'Vui lòng nhập tên người nhận tạm ứng hoặc chọn thành viên / đối tượng',
    );
  }

  return {
    recipientUserId: opts.recipientUserId,
    recipientPartyId: opts.recipientPartyId,
    recipientName: sliceUtf16Safe(resolvedName, 120),
  };
}

interface ResolvedProposalInfo {
  id: string;
  status: ProjectCashAdvanceProposalStatus;
  decisionNote: string | null;
}

async function loadLatestProposalsByRootId(
  trx: Trx,
  orgId: string,
  rootProposalIds: readonly string[],
): Promise<Map<string, ResolvedProposalInfo>> {
  const uniqueIds = [...new Set(rootProposalIds.map(canonicalUuid))];
  const byRoot = new Map<string, ResolvedProposalInfo>();
  if (uniqueIds.length === 0) return byRoot;

  const { rows } = await sql<{
    root_id: string;
    id: string;
    status: string;
    decision_note: string | null;
  }>`
    WITH RECURSIVE chain AS (
      SELECT
        p.id AS root_id,
        p.id,
        p.status,
        p.decision_note,
        0 AS depth,
        ARRAY[p.id] AS path
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${orgId}::uuid
        AND p.id = ANY(${uniqueIds}::uuid[])
      UNION ALL
      SELECT
        c.root_id,
        nxt.id,
        nxt.status,
        nxt.decision_note,
        c.depth + 1 AS depth,
        c.path || nxt.id AS path
      FROM chain c
      JOIN ludy_kernel.proposal nxt
        ON nxt.org_id = ${orgId}::uuid
       AND nxt.resubmitted_from = c.id
      WHERE c.depth < ${MAX_RESUBMIT_CHAIN_DEPTH}
        AND NOT (nxt.id = ANY(c.path))
    )
    SELECT DISTINCT ON (root_id)
      root_id,
      id,
      status,
      decision_note
    FROM chain
    ORDER BY root_id, depth DESC`.execute(trx);

  for (const row of rows) {
    byRoot.set(canonicalUuid(row.root_id), {
      id: row.id,
      status: row.status as ProjectCashAdvanceProposalStatus,
      decisionNote: row.decision_note,
    });
  }
  return byRoot;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectCashAdvanceList = defineQuery({
  name: 'projects.cash_advance.list',
  input: zProjectCashAdvanceListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCashAdvanceListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const limit = input.limit ?? PROJECT_CASH_ADVANCE_LIST_LIMIT;
    const offset = input.offset ?? 0;

    let filterSql = sql`pca.org_id = ${ctx.orgId}::uuid AND pca.project_id = ${project.id}::uuid`;
    if (input.budgetLineId !== undefined) {
      filterSql = sql`${filterSql} AND pca.budget_line_id = ${input.budgetLineId}::uuid`;
    }
    if (input.status !== undefined) {
      filterSql = sql`${filterSql} AND pca.status = ${input.status}`;
    }

    const [
      todayVn,
      { rows: countRows },
      { rows: rawRows },
      { rows: summaryRows },
      { rows: linkedExpenseRows },
      marginSummary,
    ] = await Promise.all([
      databaseTodayVn(ctx.trx),
      sql<{ n: number }>`
        SELECT pg_catalog.count(*)::int AS n
        FROM ludy_projects.project_cash_advance pca
        WHERE ${filterSql}`.execute(ctx.trx),
      sql<RawAdvanceRow>`
        SELECT
          pca.id,
          pca.project_id,
          pca.task_id,
          pca.milestone_id,
          pca.budget_line_id,
          pca.recipient_user_id,
          pca.recipient_party_id,
          pca.recipient_name,
          pca.advance_date::text AS advance_date,
          pca.due_date::text AS due_date,
          pca.amount::text AS amount,
          pca.settled_expense_amount::text AS settled_expense_amount,
          pca.returned_cash_amount::text AS returned_cash_amount,
          pca.overspend_reimbursed_amount::text AS overspend_reimbursed_amount,
          pca.currency,
          pca.purpose,
          pca.note,
          pca.status,
          pca.finance_advance_id,
          pca.finance_advance_proposal_id,
          pca.created_by,
          pca.created_at,
          pca.updated_at,
          (
            SELECT pg_catalog.count(*)::int
            FROM ludy_projects.project_cash_advance_settlement s
            WHERE s.org_id = pca.org_id
              AND s.project_id = pca.project_id
              AND s.advance_id = pca.id
          ) AS settlement_count,
          (
            SELECT pg_catalog.count(*)::int
            FROM ludy_projects.project_cash_advance_settlement s
            WHERE s.org_id = pca.org_id
              AND s.project_id = pca.project_id
              AND s.advance_id = pca.id
              AND s.settlement_kind = 'expense_receipt'
              AND s.finance_claim_id IS NULL
          ) AS unbridged_receipt_count,
          (
            SELECT pg_catalog.count(*)::int
            FROM ludy_projects.project_cash_advance_settlement s
            WHERE s.org_id = pca.org_id
              AND s.advance_id = pca.id
              AND s.settlement_kind = 'cash_return'
              AND s.finance_claim_id IS NULL
          ) AS unbridged_cash_return_count
        FROM ludy_projects.project_cash_advance pca
        WHERE ${filterSql}
        ORDER BY pca.advance_date DESC, pca.created_at DESC, pca.id DESC
        LIMIT ${limit}
        OFFSET ${offset}`.execute(ctx.trx),
      sql<{
        total_advanced: string;
        total_settled: string;
        total_returned: string;
        total_overspend: string;
        open_amount: string;
        open_count: number;
        overdue_open_count: number;
      }>`
        SELECT
          COALESCE(pg_catalog.sum(CASE WHEN pca.status <> 'cancelled' THEN pca.amount ELSE 0 END), 0)::text AS total_advanced,
          COALESCE(pg_catalog.sum(CASE WHEN pca.status <> 'cancelled' THEN pca.settled_expense_amount ELSE 0 END), 0)::text AS total_settled,
          COALESCE(pg_catalog.sum(CASE WHEN pca.status <> 'cancelled' THEN pca.returned_cash_amount ELSE 0 END), 0)::text AS total_returned,
          COALESCE(pg_catalog.sum(CASE WHEN pca.status <> 'cancelled' THEN pca.overspend_reimbursed_amount ELSE 0 END), 0)::text AS total_overspend,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN pca.status IN ('open', 'partially_settled')
                THEN GREATEST(
                  0::numeric,
                  pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
                )
                ELSE 0
              END
            ),
            0
          )::text AS open_amount,
          pg_catalog.count(*) FILTER (WHERE pca.status IN ('open', 'partially_settled'))::int AS open_count,
          pg_catalog.count(*) FILTER (
            WHERE pca.status IN ('open', 'partially_settled')
              AND pca.due_date IS NOT NULL
              AND pca.due_date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
          )::int AS overdue_open_count
        FROM ludy_projects.project_cash_advance pca
        WHERE pca.org_id = ${ctx.orgId}::uuid
          AND pca.project_id = ${project.id}::uuid`.execute(ctx.trx),
      sql<{ expense_id: string }>`
        SELECT s.expense_id
        FROM ludy_projects.project_cash_advance_settlement s
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND s.project_id = ${project.id}::uuid
          AND s.expense_id IS NOT NULL`.execute(ctx.trx),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);

    const creatorIds = rawRows
      .map((r) => r.created_by)
      .filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const canManageProj = canManageProject(ctx.role, userId, project.owner_user_id);
    const canWrite = canWriteProject(ctx.role, project.status);
    const canEditRows = canManageProj && project.status !== 'archived';
    const items = hydrateAdvances(rawRows, profiles, todayVn, canEditRows);
    const totalCount = Number(countRows[0]?.n ?? 0);
    const s = summaryRows[0];

    return {
      projectId: project.id,
      projectCurrency: project.budget_currency,
      items,
      totalCount,
      hasMore: offset + items.length < totalCount,
      summary: {
        totalAdvancedAmount: formatCostDecimalOutput(s?.total_advanced ?? '0') ?? '0.0000',
        totalSettledExpenseAmount: formatCostDecimalOutput(s?.total_settled ?? '0') ?? '0.0000',
        totalReturnedCashAmount: formatCostDecimalOutput(s?.total_returned ?? '0') ?? '0.0000',
        totalOverspendAmount: formatCostDecimalOutput(s?.total_overspend ?? '0') ?? '0.0000',
        openAdvanceAmount: formatCostDecimalOutput(s?.open_amount ?? '0') ?? '0.0000',
        openAdvanceCount: Number(s?.open_count ?? 0),
        overdueOpenCount: Number(s?.overdue_open_count ?? 0),
      },
      linkedExpenseIds: linkedExpenseRows.map((r) => r.expense_id),
      canManageProject: canManageProj,
      canWrite,
      marginSummary,
    };
  },
});

export const projectCashAdvanceGet = defineQuery({
  name: 'projects.cash_advance.get',
  input: zProjectCashAdvanceGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCashAdvanceGetResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const [todayVn, rawAdvance, rawSettlements, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, false),
      fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, input.advanceId),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    if (!rawAdvance) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }

    const userIds = [
      ...(rawAdvance.created_by ? [rawAdvance.created_by] : []),
      ...rawSettlements
        .map((s) => s.created_by)
        .filter((id): id is string => id !== null),
    ];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const canEdit = canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';
    const advance = hydrateAdvances([rawAdvance], profiles, todayVn, canEdit)[0]!;
    const settlements = hydrateSettlements(rawSettlements, profiles);

    return { advance, settlements, marginSummary };
  },
});

export const projectCashAdvanceLiveFinanceStatus = defineQuery({
  name: 'projects.cash_advance.live_finance_status',
  input: zProjectCashAdvanceLiveFinanceStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCashAdvanceLiveFinanceStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const financeEnabled = await isFinanceActive(ctx);
    if (!financeEnabled) {
      return { projectId: project.id, financeEnabled: false, items: [] };
    }

    const uniqueAdvanceIds = [...new Set(input.advanceIds.map(canonicalUuid))];
    const [advRows, settleRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_cash_advance')
        .select(['id', 'finance_advance_id', 'finance_advance_proposal_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', uniqueAdvanceIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_cash_advance_settlement')
        .select(['id', 'advance_id', 'finance_claim_id', 'finance_claim_proposal_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('advance_id', 'in', uniqueAdvanceIds)
        .where((eb) =>
          eb.or([
            eb('finance_claim_id', 'is not', null),
            eb('finance_claim_proposal_id', 'is not', null),
          ]),
        )
        .execute(),
    ]);

    const rootProposalIds: string[] = [];
    for (const a of advRows) {
      if (a.finance_advance_proposal_id) rootProposalIds.push(a.finance_advance_proposal_id);
    }
    for (const s of settleRows) {
      if (s.finance_claim_proposal_id) rootProposalIds.push(s.finance_claim_proposal_id);
    }
    const proposalsByRoot = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, rootProposalIds);

    const finAdvanceById = new Map<string, EmployeeAdvanceView | null>();
    const finAdvanceIds = [
      ...new Set(
        advRows
          .map((a) => a.finance_advance_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    for (const finAdvId of finAdvanceIds) {
      try {
        const res = await ctx.query<EmployeeAdvanceView | null>('finance.advance_request.get', {
          advanceId: finAdvId,
        });
        finAdvanceById.set(finAdvId, res.status === 'ok' ? res.value : null);
      } catch (err) {
        if (err instanceof DomainError && (err.status === 403 || err.status === 404)) {
          finAdvanceById.set(finAdvId, null);
        } else {
          throw err;
        }
      }
    }

    const finClaimById = new Map<string, ExpenseClaimDetailView | null>();
    const finClaimIds = [
      ...new Set(
        settleRows
          .map((s) => s.finance_claim_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    for (const claimId of finClaimIds) {
      try {
        const res = await ctx.query<ExpenseClaimDetailView | null>('finance.expense_claim.get', {
          claimId,
        });
        finClaimById.set(claimId, res.status === 'ok' ? res.value : null);
      } catch (err) {
        if (err instanceof DomainError && (err.status === 403 || err.status === 404)) {
          finClaimById.set(claimId, null);
        } else {
          throw err;
        }
      }
    }

    const settlementsByAdvance = new Map<string, typeof settleRows>();
    for (const s of settleRows) {
      const key = canonicalUuid(s.advance_id);
      const list = settlementsByAdvance.get(key) ?? [];
      list.push(s);
      settlementsByAdvance.set(key, list);
    }

    const items: ProjectCashAdvanceLiveFinanceStatusItem[] = advRows.map((a) => {
      const finAdv = a.finance_advance_id
        ? (finAdvanceById.get(canonicalUuid(a.finance_advance_id)) ?? null)
        : null;
      const advProp = a.finance_advance_proposal_id
        ? (proposalsByRoot.get(canonicalUuid(a.finance_advance_proposal_id)) ?? null)
        : null;
      const sRows = settlementsByAdvance.get(canonicalUuid(a.id)) ?? [];
      const settlementClaims: ProjectCashAdvanceSettlementClaimStatus[] = sRows.map((s) => {
        const finClaim = s.finance_claim_id
          ? (finClaimById.get(canonicalUuid(s.finance_claim_id)) ?? null)
          : null;
        const claimProp = s.finance_claim_proposal_id
          ? (proposalsByRoot.get(canonicalUuid(s.finance_claim_proposal_id)) ?? null)
          : null;
        return {
          settlementId: s.id,
          financeClaimId: s.finance_claim_id,
          financeClaimStatus: finClaim?.status ?? null,
          financeClaimProposalId: claimProp?.id ?? s.finance_claim_proposal_id,
          financeClaimProposalStatus: claimProp?.status ?? null,
          financeClaimDecisionNote: claimProp?.decisionNote ?? null,
          settlementJournalEntryId: finClaim?.settlementJournalEntryId ?? null,
          deltaVoucherId: finClaim?.deltaVoucherId ?? null,
        };
      });

      return {
        advanceId: a.id,
        financeAdvanceId: a.finance_advance_id,
        financeAdvanceStatus: finAdv?.status ?? null,
        financeAdvanceAmount: finAdv?.amount ?? null,
        financeAdvanceSettledAmount: finAdv?.settledAmount ?? null,
        financeAdvanceRemainingAmount: finAdv?.remainingAmount ?? null,
        financeAdvanceCurrency: finAdv?.currency ?? null,
        financeAdvanceProposalId: advProp?.id ?? a.finance_advance_proposal_id,
        financeAdvanceProposalStatus: advProp?.status ?? null,
        financeAdvanceDecisionNote: advProp?.decisionNote ?? null,
        financePayoutVoucherId: finAdv?.payoutVoucherId ?? null,
        financePayoutJournalEntryId: finAdv?.payoutJournalEntryId ?? null,
        settlementClaims,
      };
    });

    return { projectId: project.id, financeEnabled: true, items };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const projectCashAdvanceCreate = defineCommand({
  name: 'projects.cash_advance.create',
  input: zProjectCashAdvanceCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', [
      'org_id',
      'project_id',
      'task_id',
      'milestone_id',
      'budget_line_id',
      'recipient_user_id',
      'recipient_party_id',
      'recipient_name',
      'advance_date',
      'due_date',
      'amount',
      'settled_expense_amount',
      'returned_cash_amount',
      'overspend_reimbursed_amount',
      'currency',
      'purpose',
      'note',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = assertAdvanceCurrencyMatchesProject(input.currency, project.budget_currency);
    const amount = normalizeAdvanceAmountInput(input.amount);
    const dueDate = input.dueDate ?? null;
    if (dueDate !== null && dueDate < input.advanceDate) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_INVALID_DATES',
        422,
        'Hạn hoàn ứng không được sớm hơn ngày tạm ứng',
      );
    }

    const taskId = input.taskId ?? null;
    if (taskId !== null) {
      await assertTaskBelongsToProject(ctx.trx, ctx.orgId, project.id, taskId);
    }
    const milestoneId = input.milestoneId ?? null;
    if (milestoneId !== null) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, milestoneId);
    }
    const budgetLineId = input.budgetLineId ?? null;
    if (budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, budgetLineId);
    }

    const recipient = await resolveRecipientDetails(ctx.trx, ctx.orgId, {
      recipientUserId: input.recipientUserId ?? null,
      recipientPartyId: input.recipientPartyId ?? null,
      recipientName: input.recipientName,
    });
    const purpose = input.purpose.trim();
    const note = normalizeOptionalText(input.note) ?? null;

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_cash_advance')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: taskId,
        milestone_id: milestoneId,
        budget_line_id: budgetLineId,
        recipient_user_id: recipient.recipientUserId,
        recipient_party_id: recipient.recipientPartyId,
        recipient_name: recipient.recipientName,
        advance_date: input.advanceDate,
        due_date: dueDate,
        amount,
        settled_expense_amount: '0.0000',
        returned_cash_amount: '0.0000',
        overspend_reimbursed_amount: '0.0000',
        currency,
        purpose,
        note,
        status: 'open',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const [todayVn, rawRow, profiles, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, inserted.id, false),
      memberProfilesMap(ctx.trx, [userId]),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const advance = hydrateAdvances([rawRow!], profiles, todayVn, true)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      recipientName: auditValue(PROJECT_CASH_ADVANCE, 'recipient_name', advance.recipientName),
      advanceDate: advance.advanceDate,
      dueDate: advance.dueDate,
      amount: advance.amount,
      currency: advance.currency,
      purpose: auditValue(PROJECT_CASH_ADVANCE, 'purpose', advance.purpose),
      note: auditValue(PROJECT_CASH_ADVANCE, 'note', advance.note),
    });
    await ctx.emit('projects.cash_advance.created', {
      projectId: project.id,
      advanceId: advance.id,
      amount: advance.amount,
      currency: advance.currency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.created',
      'Ghi nhận khoản tạm ứng dự án',
    );

    return { advance, marginSummary };
  },
});

export const projectCashAdvanceUpdate = defineCommand({
  name: 'projects.cash_advance.update',
  input: zProjectCashAdvanceUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', [
      'task_id',
      'milestone_id',
      'budget_line_id',
      'recipient_user_id',
      'recipient_party_id',
      'recipient_name',
      'advance_date',
      'due_date',
      'amount',
      'purpose',
      'note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status === 'cancelled' || existing.status === 'settled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_LOCKED',
        409,
        'Khoản tạm ứng đã quyết toán hết hoặc đã hủy nên không thể chỉnh sửa',
      );
    }

    const hasSettlements =
      Number(existing.settlement_count) > 0 ||
      money(existing.settled_expense_amount).greaterThan(ZERO) ||
      money(existing.returned_cash_amount).greaterThan(ZERO);
    const isFinanceLinked =
      existing.finance_advance_id !== null || existing.finance_advance_proposal_id !== null;
    const isAmountLocked = hasSettlements || isFinanceLinked;

    const existingAmount = formatCostDecimalOutput(existing.amount) ?? existing.amount;
    const nextAmount =
      input.amount !== undefined ? normalizeAdvanceAmountInput(input.amount) : existingAmount;
    const existingAdvanceDate = toDateString(existing.advance_date);
    const nextAdvanceDate = input.advanceDate ?? existingAdvanceDate;
    const nextRecipientPartyId =
      input.recipientPartyId !== undefined ? input.recipientPartyId : existing.recipient_party_id;

    if (
      isAmountLocked &&
      (nextAmount !== existingAmount ||
        nextAdvanceDate !== existingAdvanceDate ||
        nextRecipientPartyId !== existing.recipient_party_id)
    ) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_AMOUNT_LOCKED',
        409,
        'Khoản tạm ứng đã phát sinh hoàn ứng hoặc đã liên kết Tài chính nên không thể đổi số tiền, ngày tạm ứng hoặc đối tượng',
      );
    }

    const nextDueDate =
      input.dueDate !== undefined
        ? input.dueDate
        : existing.due_date === null
          ? null
          : toDateString(existing.due_date);
    if (nextDueDate !== null && nextDueDate < nextAdvanceDate) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_INVALID_DATES',
        422,
        'Hạn hoàn ứng không được sớm hơn ngày tạm ứng',
      );
    }

    const nextTaskId = input.taskId !== undefined ? input.taskId : existing.task_id;
    if (nextTaskId !== null && nextTaskId !== existing.task_id) {
      await assertTaskBelongsToProject(ctx.trx, ctx.orgId, project.id, nextTaskId);
    }
    const nextMilestoneId =
      input.milestoneId !== undefined ? input.milestoneId : existing.milestone_id;
    if (nextMilestoneId !== null && nextMilestoneId !== existing.milestone_id) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, nextMilestoneId);
    }
    const nextBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    if (nextBudgetLineId !== null && nextBudgetLineId !== existing.budget_line_id) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, nextBudgetLineId);
    }

    const nextRecipientUserId =
      input.recipientUserId !== undefined ? input.recipientUserId : existing.recipient_user_id;
    const recipient = await resolveRecipientDetails(ctx.trx, ctx.orgId, {
      recipientUserId: nextRecipientUserId,
      recipientPartyId: nextRecipientPartyId,
      recipientName: input.recipientName ?? existing.recipient_name,
    });
    const nextPurpose = input.purpose !== undefined ? input.purpose.trim() : existing.purpose;
    const nextNote =
      input.note !== undefined ? (normalizeOptionalText(input.note) ?? null) : existing.note;

    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        task_id: nextTaskId,
        milestone_id: nextMilestoneId,
        budget_line_id: nextBudgetLineId,
        recipient_user_id: recipient.recipientUserId,
        recipient_party_id: recipient.recipientPartyId,
        recipient_name: recipient.recipientName,
        advance_date: nextAdvanceDate,
        due_date: nextDueDate,
        amount: nextAmount,
        purpose: nextPurpose,
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [todayVn, updatedRow, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const advance = hydrateAdvances([updatedRow!], profiles, todayVn, true)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      recipientName: auditValue(PROJECT_CASH_ADVANCE, 'recipient_name', advance.recipientName),
      advanceDate: advance.advanceDate,
      dueDate: advance.dueDate,
      amount: advance.amount,
      purpose: auditValue(PROJECT_CASH_ADVANCE, 'purpose', advance.purpose),
      note: auditValue(PROJECT_CASH_ADVANCE, 'note', advance.note),
    });
    await ctx.emit('projects.cash_advance.updated', {
      projectId: project.id,
      advanceId: advance.id,
      amount: advance.amount,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.updated',
      'Cập nhật khoản tạm ứng dự án',
    );

    return { advance, marginSummary };
  },
});

export const projectCashAdvanceCancel = defineCommand({
  name: 'projects.cash_advance.cancel',
  input: zProjectCashAdvanceCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', ['status', 'note', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_ALREADY_CANCELLED',
        409,
        'Khoản tạm ứng này đã được hủy trước đó',
      );
    }
    if (
      Number(existing.settlement_count) > 0 ||
      money(existing.settled_expense_amount).greaterThan(ZERO) ||
      money(existing.returned_cash_amount).greaterThan(ZERO)
    ) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_HAS_SETTLEMENTS',
        409,
        'Khoản tạm ứng đã có chứng từ hoàn ứng hoặc nộp lại tiền nên không thể hủy',
      );
    }

    let linkedFinAdvForCancel: EmployeeAdvanceView | null = null;
    if (existing.finance_advance_id !== null) {
      if (!(await isFinanceActive(ctx))) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_FINANCE_LINKED',
          409,
          'Khoản tạm ứng đã liên kết với Tài chính nên không thể hủy khi ứng dụng Tài chính đang tắt',
        );
      }
      const res = await ctx.query<EmployeeAdvanceView | null>('finance.advance_request.get', {
        advanceId: existing.finance_advance_id,
      });
      linkedFinAdvForCancel = res.status === 'ok' ? res.value : null;
      if (!linkedFinAdvForCancel || linkedFinAdvForCancel.status !== 'cancelled') {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_FINANCE_LINKED',
          409,
          'Khoản tạm ứng bên Tài chính chưa ở trạng thái hủy nên không thể hủy khoản tạm ứng dự án',
        );
      }
    }
    if (existing.finance_advance_proposal_id !== null) {
      const proposals = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, [
        existing.finance_advance_proposal_id,
      ]);
      const latest = proposals.get(canonicalUuid(existing.finance_advance_proposal_id));
      const financeCancelled = linkedFinAdvForCancel?.status === 'cancelled';
      const proposalTerminal =
        latest !== undefined &&
        (latest.status === 'rejected' ||
          latest.status === 'cancelled' ||
          latest.status === 'failed' ||
          (latest.status === 'expired' && financeCancelled));
      if (!proposalTerminal) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_FINANCE_LINKED',
          409,
          'Khoản tạm ứng đang có đề xuất hoặc đã giải ngân bên Tài chính nên không thể hủy trực tiếp',
        );
      }
    }

    const reasonText = normalizeOptionalText(input.reason) ?? null;
    const nextNote =
      reasonText !== null
        ? sliceUtf16Safe(existing.note ? `${existing.note}\n[Hủy] ${reasonText}` : `[Hủy] ${reasonText}`, 2000)
        : existing.note;

    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        status: 'cancelled',
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [todayVn, updatedRow, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const advance = hydrateAdvances([updatedRow!], profiles, todayVn, true)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      status: 'cancelled',
    });
    await ctx.emit('projects.cash_advance.cancelled', {
      projectId: project.id,
      advanceId: advance.id,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.cancelled',
      'Hủy khoản tạm ứng dự án',
    );

    return { advance, marginSummary };
  },
});

export const projectCashAdvanceSettleExpense = defineCommand({
  name: 'projects.cash_advance.settle_expense',
  input: zProjectCashAdvanceSettleExpenseInput,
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
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance_settlement', [
      'org_id',
      'project_id',
      'advance_id',
      'settlement_kind',
      'expense_id',
      'settled_on',
      'amount',
      'applied_to_advance_amount',
      'overspend_amount',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', [
      'settled_expense_amount',
      'overspend_reimbursed_amount',
      'status',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceSettleExpenseResult> => {
    const userId = userOf(ctx.actor);
    // Canonical lock order: project FOR UPDATE first, then cash advance FOR UPDATE.
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status !== 'open' && existing.status !== 'partially_settled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_NOT_OPEN',
        409,
        'Khoản tạm ứng không còn số dư mở để hoàn ứng chứng từ',
      );
    }

    const advanceDate = toDateString(existing.advance_date);
    if (input.incurredOn < advanceDate) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_SETTLE_BEFORE_ADVANCE',
        422,
        'Ngày phát sinh chứng từ hoàn ứng không được sớm hơn ngày tạm ứng',
      );
    }

    const receiptDec = money(normalizeAdvanceAmountInput(input.amount));
    const openRemaining = computeAdvanceOpenRemaining(existing);
    const appliedDec = receiptDec.greaterThan(openRemaining) ? openRemaining : receiptDec;
    const overspendDec = receiptDec.greaterThan(openRemaining)
      ? receiptDec.minus(openRemaining).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      : ZERO;
    const nextSettledExpense = money(existing.settled_expense_amount)
      .plus(receiptDec)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const nextOverspend = money(existing.overspend_reimbursed_amount)
      .plus(overspendDec)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const nextOpen = openRemaining.minus(appliedDec);
    const nextStatus: ProjectCashAdvanceStatusContract = nextOpen.lessThanOrEqualTo(ZERO)
      ? 'settled'
      : 'partially_settled';

    const vendorName = normalizeOptionalText(input.vendorName) ?? null;
    const note = normalizeOptionalText(input.note) ?? null;
    const title = input.title.trim();

    // 1. Insert the linked project_expense row (actual cost increases by receiptDec; openAdvance drops by appliedDec),
    // auto-inheriting budget_line_id from the advance unless explicitly overridden.
    const expenseBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    if (
      input.budgetLineId !== undefined &&
      input.budgetLineId !== null &&
      input.budgetLineId !== existing.budget_line_id
    ) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    const insertedExpense = await ctx.trx
      .insertInto('ludy_projects.project_expense')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        budget_line_id: expenseBudgetLineId,
        category: input.category,
        title,
        vendor_name: vendorName,
        incurred_on: input.incurredOn,
        amount: receiptDec.toFixed(4),
        currency: existing.currency as ProjectBudgetCurrency,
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

    // 2. Insert the settlement record linking the advance and the new project_expense row.
    const insertedSettlement = await ctx.trx
      .insertInto('ludy_projects.project_cash_advance_settlement')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        advance_id: existing.id,
        settlement_kind: 'expense_receipt',
        expense_id: insertedExpense.id,
        settled_on: input.incurredOn,
        amount: receiptDec.toFixed(4),
        applied_to_advance_amount: appliedDec.toFixed(4),
        overspend_amount: overspendDec.toFixed(4),
        note,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    // 3. Update parent advance balances and status atomically.
    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        settled_expense_amount: nextSettledExpense.toFixed(4),
        overspend_reimbursed_amount: nextOverspend.toFixed(4),
        status: nextStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    // 4. Recompute cost alerts (persistProjectCostAlertTransition) and live margin summary.
    const marginSummary = await syncProjectCostAlertState(ctx, project);

    const [todayVn, updatedAdvanceRow, expenseRow, settlementRows, profiles] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, insertedExpense.id, false),
      fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id),
      memberProfilesMap(ctx.trx, [
        userId,
        ...(existing.created_by ? [existing.created_by] : []),
      ]),
    ]);

    const advance = hydrateAdvances([updatedAdvanceRow!], profiles, todayVn, true)[0]!;
    const expense = hydrateExpenses([expenseRow!], profiles, true)[0]!;
    const settlementRow = settlementRows.find((s) => s.id === insertedSettlement.id)!;
    const settlement = hydrateSettlements([settlementRow], profiles)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      settlementId: settlement.id,
      expenseId: expense.id,
      amount: receiptDec.toFixed(4),
      appliedToAdvanceAmount: appliedDec.toFixed(4),
      overspendAmount: overspendDec.toFixed(4),
      nextStatus,
      title: auditValue(PROJECT_EXPENSE, 'title', expense.title),
      vendorName: auditValue(PROJECT_EXPENSE, 'vendor_name', expense.vendorName),
      note: auditValue(PROJECT_CASH_ADVANCE_SETTLEMENT, 'note', settlement.note),
    });
    await ctx.emit('projects.cash_advance.expense_settled', {
      projectId: project.id,
      advanceId: advance.id,
      settlementId: settlement.id,
      expenseId: expense.id,
      amount: receiptDec.toFixed(4),
      appliedToAdvanceAmount: appliedDec.toFixed(4),
      overspendAmount: overspendDec.toFixed(4),
      status: nextStatus,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.expense_settled',
      'Hoàn ứng chứng từ chi phí dự án',
    );

    return { advance, settlement, expense, marginSummary };
  },
});

export const projectCashAdvanceRecordCashReturn = defineCommand({
  name: 'projects.cash_advance.record_cash_return',
  input: zProjectCashAdvanceRecordCashReturnInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance_settlement', [
      'org_id',
      'project_id',
      'advance_id',
      'settlement_kind',
      'expense_id',
      'settled_on',
      'amount',
      'applied_to_advance_amount',
      'overspend_amount',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', [
      'returned_cash_amount',
      'status',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceRecordCashReturnResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status !== 'open' && existing.status !== 'partially_settled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_NOT_OPEN',
        409,
        'Khoản tạm ứng không còn số dư mở để ghi nhận nộp lại tiền thừa',
      );
    }

    const advanceDate = toDateString(existing.advance_date);
    if (input.returnedOn < advanceDate) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_SETTLE_BEFORE_ADVANCE',
        422,
        'Ngày nộp lại tiền thừa không được sớm hơn ngày tạm ứng',
      );
    }

    const returnDec = money(normalizeAdvanceAmountInput(input.amount));
    const openRemaining = computeAdvanceOpenRemaining(existing);
    if (returnDec.greaterThan(openRemaining)) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_RETURN_EXCEEDS_OPEN',
        422,
        'Số tiền nộp lại vượt quá số dư tạm ứng chưa quyết toán',
      );
    }

    const nextReturnedCash = money(existing.returned_cash_amount)
      .plus(returnDec)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const nextOpen = openRemaining.minus(returnDec);
    const nextStatus: ProjectCashAdvanceStatusContract = nextOpen.lessThanOrEqualTo(ZERO)
      ? 'settled'
      : 'partially_settled';
    const note = normalizeOptionalText(input.note) ?? null;

    const insertedSettlement = await ctx.trx
      .insertInto('ludy_projects.project_cash_advance_settlement')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        advance_id: existing.id,
        settlement_kind: 'cash_return',
        expense_id: null,
        settled_on: input.returnedOn,
        amount: returnDec.toFixed(4),
        applied_to_advance_amount: returnDec.toFixed(4),
        overspend_amount: '0.0000',
        note,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        returned_cash_amount: nextReturnedCash.toFixed(4),
        status: nextStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [todayVn, updatedAdvanceRow, settlementRows, profiles, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id),
      memberProfilesMap(ctx.trx, [
        userId,
        ...(existing.created_by ? [existing.created_by] : []),
      ]),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);

    const advance = hydrateAdvances([updatedAdvanceRow!], profiles, todayVn, true)[0]!;
    const settlementRow = settlementRows.find((s) => s.id === insertedSettlement.id)!;
    const settlement = hydrateSettlements([settlementRow], profiles)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      settlementId: settlement.id,
      amount: returnDec.toFixed(4),
      nextStatus,
      note: auditValue(PROJECT_CASH_ADVANCE_SETTLEMENT, 'note', settlement.note),
    });
    await ctx.emit('projects.cash_advance.cash_returned', {
      projectId: project.id,
      advanceId: advance.id,
      settlementId: settlement.id,
      amount: returnDec.toFixed(4),
      status: nextStatus,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.cash_returned',
      'Ghi nhận nộp lại tiền thừa tạm ứng dự án',
    );

    return { advance, settlement, marginSummary };
  },
});

export const projectCashAdvanceProposeFinanceAdvance = defineCommand({
  name: 'projects.cash_advance.propose_finance_advance',
  input: zProjectCashAdvanceProposeFinanceAdvanceInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: calls nested `ctx.run('finance.advance_request.create', ...)` and
  // `ctx.run('kernel.proposal.request', ...)`, matching modules/projects/src/expense-finance-handoff.ts.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceProposeFinanceAdvanceResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status === 'cancelled' || existing.status === 'settled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_NOT_OPEN',
        409,
        'Chỉ có thể đề xuất chi tạm ứng TK 141 cho khoản tạm ứng đang mở',
      );
    }
    if (existing.finance_advance_id !== null || existing.finance_advance_proposal_id !== null) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_ALREADY_BRIDGED',
        409,
        'Khoản tạm ứng này đã liên kết hoặc đã gửi đề xuất chi tạm ứng sang Tài chính',
      );
    }

    const partyId = input.partyId ?? existing.recipient_party_id;
    if (!partyId) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_PARTY_REQUIRED',
        422,
        'Gửi đề xuất chi tạm ứng TK 141 sang Tài chính bắt buộc chọn đối tượng (partyId)',
      );
    }
    const partyRow = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .executeTakeFirst();
    if (!partyRow) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_PARTY_NOT_FOUND',
        404,
        'Không tìm thấy đối tượng nhận tạm ứng trong tổ chức này',
      );
    }

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const bookCurrency = tenantLocale.base_currency;
    const sourceCurrency = existing.currency as ProjectBudgetCurrency;
    const { bookAmount, appliedRate, originalAmount } = convertAdvanceAmountToBookCurrency(
      existing.amount,
      sourceCurrency,
      bookCurrency,
      input.exchangeRate,
    );

    const financePurpose = appendFxSuffix(
      sanitizeFinanceText(`Tạm ứng dự án ${project.name}: ${existing.purpose}`),
      sourceCurrency,
      originalAmount,
      appliedRate,
      500,
    );

    const finAdvance = await ctx.run<EmployeeAdvanceView>('finance.advance_request.create', {
      partyId: partyRow.id,
      advanceDate: toDateString(existing.advance_date),
      dueDate: existing.due_date === null ? null : toDateString(existing.due_date),
      amount: bookAmount,
      payoutAccount: input.payoutAccount,
      purpose: financePurpose,
      ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
    });

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: ADVANCE_REQUEST_COMMAND,
      input: { advanceId: finAdvance.id },
    });

    const stamped = await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        recipient_party_id: partyRow.id,
        finance_advance_id: finAdvance.id,
        finance_advance_proposal_id: proposalRes.proposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .where('finance_advance_id', 'is', null)
      .where('finance_advance_proposal_id', 'is', null)
      .returning('id')
      .executeTakeFirst();

    if (!stamped) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_ALREADY_BRIDGED',
        409,
        'Khoản tạm ứng này đã gửi đề xuất sang Tài chính',
      );
    }

    const [todayVn, updatedRow, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const advance = hydrateAdvances([updatedRow!], profiles, todayVn, true)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      financeAdvanceId: finAdvance.id,
      proposalId: proposalRes.proposalId,
      bookAmount,
      bookCurrency,
      ...(appliedRate !== null ? { appliedExchangeRate: appliedRate } : {}),
    });
    await ctx.emit('projects.cash_advance.finance_advance_proposed', {
      projectId: project.id,
      advanceId: advance.id,
      financeAdvanceId: finAdvance.id,
      proposalId: proposalRes.proposalId,
      bookAmount,
      bookCurrency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.finance_advance_proposed',
      'Gửi đề xuất chi tạm ứng TK 141 sang Tài chính',
    );

    return {
      advance,
      financeAdvanceId: finAdvance.id,
      proposalId: proposalRes.proposalId,
      bookAmount,
      bookCurrency,
      exchangeRate: appliedRate,
      marginSummary,
    };
  },
});

export const projectCashAdvanceLinkFinanceAdvance = defineCommand({
  name: 'projects.cash_advance.link_finance_advance',
  input: zProjectCashAdvanceLinkFinanceAdvanceInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', [
      'recipient_party_id',
      'finance_advance_id',
      'finance_advance_proposal_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceLinkFinanceAdvanceResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_LOCKED',
        409,
        'Không thể liên kết khoản tạm ứng dự án đã hủy',
      );
    }
    if (
      existing.finance_advance_id !== null &&
      canonicalUuid(existing.finance_advance_id) !== canonicalUuid(input.financeAdvanceId)
    ) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_ALREADY_BRIDGED',
        409,
        'Khoản tạm ứng dự án này đã gắn với một phiếu tạm ứng TK 141 khác',
      );
    }

    const finLookup = await ctx.query<EmployeeAdvanceView | null>('finance.advance_request.get', {
      advanceId: input.financeAdvanceId,
    });
    const finAdvance = finLookup.status === 'ok' ? finLookup.value : null;
    if (!finAdvance) {
      throw new DomainError(
        'ADVANCE_NOT_FOUND',
        404,
        'Không tìm thấy khoản tạm ứng TK 141 tương ứng bên Tài chính',
      );
    }
    if (finAdvance.status === 'cancelled') {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_FINANCE_CANCELLED',
        409,
        'Không thể liên kết với phiếu tạm ứng TK 141 đã hủy bên Tài chính',
      );
    }
    if (existing.recipient_party_id !== null) {
      const partyRows = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'duplicate_of'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', [existing.recipient_party_id, finAdvance.partyId])
        .execute();
      const canonicalOf = (id: string): string => {
        const visited = new Set<string>();
        let curr = canonicalUuid(id);
        while (!visited.has(curr)) {
          visited.add(curr);
          const row = partyRows.find((r) => canonicalUuid(r.id) === curr);
          if (!row?.duplicate_of) break;
          curr = canonicalUuid(row.duplicate_of);
        }
        return curr;
      };
      if (canonicalOf(existing.recipient_party_id) !== canonicalOf(finAdvance.partyId)) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_PARTY_MISMATCH',
          409,
          'Đối tượng nhận tạm ứng của phiếu TK 141 không khớp với người nhận trên dự án',
        );
      }
    }
    if (existing.currency === finAdvance.currency) {
      if (input.exchangeRate !== undefined && input.exchangeRate !== null) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_UNEXPECTED_RATE',
          422,
          'Khoản tạm ứng cùng đồng tiền sổ sách không sử dụng tỷ giá quy đổi',
        );
      }
      const decimals = CURRENCY_MINOR_UNITS[finAdvance.currency.trim().toUpperCase()] ?? 2;
      const expectedRounded = money(existing.amount).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
      const financeAmountDec = money(finAdvance.amount);
      if (!expectedRounded.equals(financeAmountDec)) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_AMOUNT_MISMATCH',
          422,
          'Số tiền phiếu tạm ứng TK 141 không khớp với số tiền tạm ứng trên dự án',
        );
      }
    } else {
      const converted = convertAdvanceAmountToBookCurrency(
        existing.amount,
        existing.currency as ProjectBudgetCurrency,
        finAdvance.currency,
        input.exchangeRate,
      );
      if (!money(converted.bookAmount).equals(money(finAdvance.amount))) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_AMOUNT_MISMATCH',
          422,
          'Số tiền quy đổi sang đồng tiền sổ sách không khớp với số tiền phiếu tạm ứng TK 141',
        );
      }
    }

    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`projects.cash_advance.link:${ctx.orgId}:${canonicalUuid(finAdvance.id)}`}, 0))`.execute(
      ctx.trx,
    );

    const duplicate = await ctx.trx
      .selectFrom('ludy_projects.project_cash_advance')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('finance_advance_id', '=', finAdvance.id)
      .where('id', '<>', existing.id)
      .executeTakeFirst();
    if (duplicate) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_FINANCE_ALREADY_LINKED',
        409,
        'Phiếu tạm ứng TK 141 này đã được liên kết với một khoản tạm ứng dự án khác',
      );
    }

    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance')
      .set({
        recipient_party_id: existing.recipient_party_id ?? finAdvance.partyId,
        finance_advance_id: finAdvance.id,
        finance_advance_proposal_id:
          finAdvance.proposalId ?? existing.finance_advance_proposal_id,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [todayVn, updatedRow, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const advance = hydrateAdvances([updatedRow!], profiles, todayVn, true)[0]!;

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      financeAdvanceId: finAdvance.id,
    });
    await ctx.emit('projects.cash_advance.finance_advance_linked', {
      projectId: project.id,
      advanceId: advance.id,
      financeAdvanceId: finAdvance.id,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.finance_advance_linked',
      'Liên kết khoản tạm ứng dự án với phiếu tạm ứng TK 141 bên Tài chính',
    );

    return { advance, financeAdvance: finAdvance, marginSummary };
  },
});

export const projectCashAdvanceProposeFinanceSettlement = defineCommand({
  name: 'projects.cash_advance.propose_finance_settlement',
  input: zProjectCashAdvanceProposeFinanceSettlementInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: calls nested `ctx.run('finance.expense_claim.create', ...)` and
  // `ctx.run('kernel.proposal.request', ...)`, matching modules/projects/src/expense-finance-handoff.ts.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceProposeFinanceSettlementResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }
    if (existing.finance_advance_id === null) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_NOT_BRIDGED',
        409,
        'Cần gửi đề xuất hoặc liên kết khoản tạm ứng TK 141 bên Tài chính trước khi đề xuất quyết toán',
      );
    }

    const finLookup = await ctx.query<EmployeeAdvanceView | null>('finance.advance_request.get', {
      advanceId: existing.finance_advance_id,
    });
    const finAdvance = finLookup.status === 'ok' ? finLookup.value : null;
    if (!finAdvance) {
      throw new DomainError(
        'ADVANCE_NOT_FOUND',
        404,
        'Không tìm thấy khoản tạm ứng TK 141 tương ứng bên Tài chính',
      );
    }
    if (finAdvance.status !== 'disbursed' && finAdvance.status !== 'partially_settled') {
      throw new DomainError(
        'ADVANCE_NOT_OPEN',
        409,
        'Phiếu tạm ứng TK 141 bên Tài chính chưa được giải ngân hoặc đã quyết toán hết',
      );
    }

    const allSettlements = await fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id);
    // Sort non-overspend receipts before overspend receipts, then oldest-first (created_at, settled_on, id),
    // so auto-batching never places a backdated overspend receipt into the first 50 ahead of earlier receipts.
    const allUnbridgedReceipts = allSettlements
      .filter((s) => s.settlement_kind === 'expense_receipt' && s.finance_claim_id === null)
      .sort((a, b) => {
        const aOver = money(a.overspend_amount).greaterThan(ZERO) ? 1 : 0;
        const bOver = money(b.overspend_amount).greaterThan(ZERO) ? 1 : 0;
        if (aOver !== bOver) return aOver - bOver;
        const ca = toIso(a.created_at);
        const cb = toIso(b.created_at);
        if (ca !== cb) return ca < cb ? -1 : 1;
        const da = toDateString(a.settled_on);
        const db = toDateString(b.settled_on);
        if (da !== db) return da < db ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    const unbridgedCashReturns = allSettlements.filter(
      (s) => s.settlement_kind === 'cash_return' && s.finance_claim_id === null,
    );
    const requestedSet =
      input.settlementIds !== undefined
        ? new Set(input.settlementIds.map(canonicalUuid))
        : null;
    const matched =
      requestedSet === null
        ? allUnbridgedReceipts.slice(0, EMPLOYEE_ADVANCE_LINE_MAX)
        : allUnbridgedReceipts.filter((s) => requestedSet.has(canonicalUuid(s.id)));
    if (matched.length === 0) {
      if (requestedSet === null && unbridgedCashReturns.length > 0) {
        // Cross-line boundary (#11438, line:accounting): Finance's expense-claim command enforces
        // total_amount > 0 and lines.min(1) and has no return-only TK 141 refund command yet.
        // Projects intentionally fails closed (409) instead of fabricating dummy expense lines or
        // silently pretending Finance TK 141 settled; receipts + cash returns settled together
        // reconcile atomically via deltaMode='refund_now'.
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_RETURN_ONLY_FINANCE_REQUIRES_RECEIPT',
          409,
          'Phiếu quyết toán TK 141 bên Tài chính cần ít nhất một chứng từ chi phí (hoàn quỹ chỉ tiền mặt chưa có lệnh riêng, xem #11438); vui lòng lập phiếu thu hoàn ứng (Nợ 111/112, Có 141) tại Tài chính hoặc quyết toán cùng chứng từ chi phí',
        );
      }
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_NO_UNBRIDGED_SETTLEMENTS',
        409,
        'Không có chứng từ hoàn ứng nào chưa gửi sang Tài chính để lập đề xuất quyết toán',
      );
    }
    if (requestedSet !== null && matched.length !== requestedSet.size) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_INVALID_SETTLEMENT_SELECTION',
        409,
        'Một số chứng từ được chọn không tồn tại, là khoản nộp tiền thừa, hoặc đã được gửi quyết toán trước đó',
      );
    }
    const eligible = matched;

    const bookCurrency = finAdvance.currency;
    const sourceCurrency = existing.currency as ProjectBudgetCurrency;
    const bookDecimals = CURRENCY_MINOR_UNITS[bookCurrency.trim().toUpperCase()] ?? 2;
    const formatBookVal = (d: InstanceType<typeof Decimal>): string =>
      bookDecimals === 0 ? d.toFixed(0) : trimDecimalDisplay(d.toFixed(bookDecimals));

    const projectAdvanceAmountDec = money(existing.amount);
    const finAdvanceAmountDec = money(finAdvance.amount);
    const finRemainingDec = money(finAdvance.remainingAmount);
    const batchAppliedDec = eligible.reduce(
      (acc, s) => acc.plus(money(s.applied_to_advance_amount)),
      ZERO,
    );
    const batchOverspendDec = eligible.reduce(
      (acc, s) => acc.plus(money(s.overspend_amount)),
      ZERO,
    );
    const unbridgedReturnDec = unbridgedCashReturns.reduce(
      (acc, s) => acc.plus(money(s.amount)),
      ZERO,
    );
    const projectOpenRemainingDec = computeAdvanceOpenRemaining(existing);
    const allReceiptsInThisBatch = eligible.length === allUnbridgedReceipts.length;
    // Check prior Finance settlement claims for this advance before preparing a new claim:
    // 1. Always block truly active/pending prior claims (draft or pending_approval whose proposal
    //    is not rejected/cancelled/failed) so Finance never queues overlapping settlement batches.
    // 2. For overspend batches, also require every prior receipt's Finance claim to be approved
    //    so a rejected/cancelled earlier receipt is never stranded behind an overspend claim.
    const priorClaimProposalsByClaimId = new Map<string, Set<string>>();
    for (const s of allSettlements) {
      if (s.settlement_kind !== 'expense_receipt' || s.finance_claim_id === null) continue;
      const key = canonicalUuid(s.finance_claim_id);
      let set = priorClaimProposalsByClaimId.get(key);
      if (!set) {
        set = new Set<string>();
        priorClaimProposalsByClaimId.set(key, set);
      }
      if (s.finance_claim_proposal_id !== null) {
        set.add(canonicalUuid(s.finance_claim_proposal_id));
      }
    }
    const priorProposalIds = [...priorClaimProposalsByClaimId.values()].flatMap((set) => [...set]);
    const priorProposalMap = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, priorProposalIds);
    const approvedPriorClaimIds = new Set<string>();
    for (const [priorClaimId, proposalRoots] of priorClaimProposalsByClaimId.entries()) {
      const priorClaimRes = await ctx.query<ExpenseClaimDetailView | null>('finance.expense_claim.get', {
        claimId: priorClaimId,
      });
      const priorClaim = priorClaimRes.status === 'ok' ? priorClaimRes.value : null;
      if (priorClaim && priorClaim.status === 'approved') {
        approvedPriorClaimIds.add(priorClaimId);
      }
      const proposalStatuses = [...proposalRoots]
        .map((rootId) => priorProposalMap.get(rootId)?.status ?? null)
        .filter((status): status is ProjectCashAdvanceProposalStatus => status !== null);
      const allProposalsTerminalFailed =
        proposalStatuses.length > 0 &&
        proposalStatuses.every((st) => st === 'rejected' || st === 'cancelled' || st === 'failed');
      if (
        priorClaim &&
        (priorClaim.status === 'draft' || priorClaim.status === 'pending_approval') &&
        !allProposalsTerminalFailed
      ) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_PROPOSAL_ACTIVE',
          409,
          'Khoản tạm ứng đang có đề xuất quyết toán TK 141 chờ duyệt tại Tài chính; hãy duyệt hoặc hủy đề xuất trước khi gửi thêm lô mới',
        );
      }
      if (batchOverspendDec.greaterThan(ZERO) && (!priorClaim || priorClaim.status !== 'approved')) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_OVERSPEND_REQUIRES_ALL_RECEIPTS',
          409,
          'Các chứng từ trước đó đang chờ duyệt hoặc đã bị từ chối/hủy; hãy duyệt hoặc gỡ liên kết và gửi cùng lô trước khi quyết toán chứng từ chi vượt',
        );
      }
    }
    if (batchOverspendDec.greaterThan(ZERO) && !allReceiptsInThisBatch) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_OVERSPEND_REQUIRES_ALL_RECEIPTS',
        409,
        'Cần quyết toán hết các chứng từ trước đó trước hoặc cùng lô với chứng từ chi vượt tạm ứng',
      );
    }
    // Every prior bridged settlement must be approved before this batch can be treated as final
    // advance closure; otherwise a rejected/cancelled prior receipt would be silently absorbed as dust.
    const hasUnapprovedPriorSettlement = allSettlements.some(
      (s) =>
        s.finance_claim_id !== null &&
        !approvedPriorClaimIds.has(canonicalUuid(s.finance_claim_id)),
    );
    const projectAdvanceClosed =
      allReceiptsInThisBatch &&
      !hasUnapprovedPriorSettlement &&
      projectOpenRemainingDec.equals(ZERO);
    const projectClosedWithoutReturns = projectAdvanceClosed && unbridgedCashReturns.length === 0;
    const projectClosedWithCashReturn =
      projectAdvanceClosed && unbridgedCashReturns.length > 0 && unbridgedReturnDec.greaterThan(ZERO);

    let claimDate = finAdvance.advanceDate;
    let appliedRate: string | null = null;
    let totalAppliedBookDec = ZERO;
    let totalOverspendBookDec = ZERO;

    if (sourceCurrency === bookCurrency) {
      if (input.exchangeRate !== undefined && input.exchangeRate !== null) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_UNEXPECTED_RATE',
          422,
          'Khoản tạm ứng cùng đồng tiền sổ sách không sử dụng tỷ giá quy đổi',
        );
      }
    } else if (batchOverspendDec.greaterThan(ZERO)) {
      if (input.exchangeRate === undefined || input.exchangeRate === null) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_RATE_REQUIRED',
          422,
          'Khoản chi vượt tạm ứng bằng ngoại tệ bắt buộc nhập tỷ giá quy đổi để chi bổ sung',
        );
      }
      appliedRate = input.exchangeRate;
    } else if (input.exchangeRate !== undefined && input.exchangeRate !== null) {
      // Foreign-currency settlement without overspend clears TK 141 at the advance's fixed
      // disbursement carrying basis so FX differences are never booked as cash payouts.
      // Allow at most 1 book-currency minor unit of rounding difference when the caller re-enters
      // the exact disbursement rate (e.g. 100.01 USD * 25450.5 rounded to whole VND), while still
      // posting the carrying value.
      const enteredRateDec = money(input.exchangeRate);
      const enteredConverted = batchAppliedDec
        .mul(enteredRateDec)
        .toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
      const carryingConverted = batchAppliedDec
        .mul(finAdvanceAmountDec)
        .div(projectAdvanceAmountDec)
        .toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
      const oneMinorUnit = new Decimal(1).div(new Decimal(10).pow(bookDecimals));
      if (enteredConverted.minus(carryingConverted).abs().greaterThan(oneMinorUnit)) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_FX_RATE_MISMATCH',
          422,
          'Quyết toán phần đối trừ tạm ứng ngoại tệ TK 141 phải giữ đúng tỷ giá ghi sổ khi giải ngân để không hạch toán chênh lệch tỷ giá thành chi tiền mặt',
        );
      }
      appliedRate = input.exchangeRate;
    }

    // Reconcile prior approved settlement batches against Finance's actual remaining TK 141 balance
    // (#11659): compute the exact book-currency amount Projects posted for every prior approved
    // applied receipt so we only absorb true cumulative FX/decimal conversion rounding dust (bounded
    // by floor(N / 2) minor units) and NEVER mask a real external Finance settlement discrepancy
    // (even 1 minor unit when lines convert cleanly).
    const convertAppliedToBook = (
      appliedPart: InstanceType<typeof Decimal>,
    ): InstanceType<typeof Decimal> => {
      if (appliedPart.equals(ZERO)) return ZERO;
      if (sourceCurrency === bookCurrency) {
        return appliedPart.toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
      }
      return appliedPart
        .mul(finAdvanceAmountDec)
        .div(projectAdvanceAmountDec)
        .toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
    };
    const priorApprovedAppliedReceipts = allSettlements.filter(
      (s) =>
        s.settlement_kind === 'expense_receipt' &&
        s.finance_claim_id !== null &&
        approvedPriorClaimIds.has(canonicalUuid(s.finance_claim_id)) &&
        money(s.applied_to_advance_amount).greaterThan(ZERO),
    );
    const priorExpectedBookSum = priorApprovedAppliedReceipts.reduce(
      (acc, s) => acc.plus(convertAppliedToBook(money(s.applied_to_advance_amount))),
      ZERO,
    );
    const priorApprovedAppliedProjectSum = priorApprovedAppliedReceipts.reduce(
      (acc, s) => acc.plus(money(s.applied_to_advance_amount)),
      ZERO,
    );
    const projectConservesAdvance = priorApprovedAppliedProjectSum
      .plus(batchAppliedDec)
      .plus(unbridgedReturnDec)
      .equals(projectAdvanceAmountDec);
    const expectedFinRemainingBeforeBatch = finAdvanceAmountDec.minus(priorExpectedBookSum);
    const finMatchesExpectedPrior = finRemainingDec.equals(expectedFinRemainingBeforeBatch);

    const currentAppliedReceiptCount = eligible.filter((s) =>
      money(s.applied_to_advance_amount).greaterThan(ZERO),
    ).length;
    const totalAppliedReceiptLines = priorApprovedAppliedReceipts.length + currentAppliedReceiptCount;
    const minorUnit = new Decimal(1).div(new Decimal(10).pow(bookDecimals));

    const lineAppliedBooks = eligible.map((s) =>
      convertAppliedToBook(money(s.applied_to_advance_amount)),
    );
    const expectedReturnBookDec =
      unbridgedReturnDec.equals(ZERO)
        ? ZERO
        : sourceCurrency === bookCurrency
          ? unbridgedReturnDec.toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP)
          : unbridgedReturnDec
              .mul(finAdvanceAmountDec)
              .div(projectAdvanceAmountDec)
              .toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
    const expectedOverspendBooks = eligible.map((s) => {
      const overspendPart = money(s.overspend_amount);
      if (overspendPart.equals(ZERO)) return ZERO;
      if (sourceCurrency === bookCurrency) {
        return overspendPart.toDecimalPlaces(bookDecimals, Decimal.ROUND_HALF_UP);
      }
      const convOver = convertAdvanceAmountToBookCurrency(
        s.overspend_amount,
        sourceCurrency,
        bookCurrency,
        input.exchangeRate,
      );
      return money(convOver.bookAmount);
    });
    const batchOverspendBookSum = expectedOverspendBooks.reduce((a, b) => a.plus(b), ZERO);

    const absorbDustOnLastAppliedLine = (dust: InstanceType<typeof Decimal>): void => {
      for (let idx = lineAppliedBooks.length - 1; idx >= 0; idx -= 1) {
        // Skip pure-overspend lines (applied_to_advance_amount === 0), while still allowing a
        // positive applied line that rounded down to 0 to absorb positive rounding dust.
        if (!money(eligible[idx]!.applied_to_advance_amount).greaterThan(ZERO)) continue;
        const candidate = lineAppliedBooks[idx]!.plus(dust);
        if (candidate.greaterThan(ZERO)) {
          lineAppliedBooks[idx] = candidate;
          break;
        }
      }
    };

    // When this batch clears the final open balance of the project advance (no cash returns left),
    // every prior settlement is approved (projectConservesAdvance), and Finance's remaining TK 141
    // matches Projects' prior approved batches exactly, absorb the exact cumulative rounding dust
    // on the last applied line so TK 141 closes cleanly to 0 without masking any real mismatch.
    if (
      projectClosedWithoutReturns &&
      projectConservesAdvance &&
      finMatchesExpectedPrior &&
      lineAppliedBooks.length > 0
    ) {
      const sumBeforeAdj = lineAppliedBooks.reduce((a, b) => a.plus(b), ZERO);
      const diff = finRemainingDec.minus(sumBeforeAdj);
      const maxRoundingDust = new Decimal(Math.max(1, Math.floor(totalAppliedReceiptLines / 2))).mul(
        minorUnit,
      );
      if (!diff.equals(ZERO) && diff.abs().lessThanOrEqualTo(maxRoundingDust)) {
        absorbDustOnLastAppliedLine(diff);
      }
    } else if (
      projectClosedWithCashReturn &&
      projectConservesAdvance &&
      finMatchesExpectedPrior &&
      lineAppliedBooks.length > 0
    ) {
      // When closing with a cash return whose netted delta is 0 (return == overspend) or where a
      // tiny cash return leaves unadjusted applied lines above finRemainingDec, absorb the exact
      // cumulative rounding dust on the last applied line so TK 141 closes cleanly without 409.
      const sumBeforeAdj = lineAppliedBooks.reduce((a, b) => a.plus(b), ZERO);
      const closingReturnDust = finRemainingDec.minus(sumBeforeAdj).minus(expectedReturnBookDec);
      const maxReturnRoundingDust = new Decimal(
        Math.max(1, Math.floor((totalAppliedReceiptLines + 1) / 2)),
      ).mul(minorUnit);
      if (
        !closingReturnDust.equals(ZERO) &&
        closingReturnDust.abs().lessThanOrEqualTo(maxReturnRoundingDust) &&
        (expectedReturnBookDec.equals(batchOverspendBookSum) || sumBeforeAdj.greaterThan(finRemainingDec))
      ) {
        absorbDustOnLastAppliedLine(closingReturnDust);
      }
    }

    const lines = eligible.map((s, idx) => {
      const settledOn = toDateString(s.settled_on);
      if (settledOn > claimDate) claimDate = settledOn;

      const appliedBook = lineAppliedBooks[idx]!;
      const overspendBook = expectedOverspendBooks[idx]!;

      const lineBookDec = appliedBook.plus(overspendBook);
      if (lineBookDec.lessThanOrEqualTo(ZERO)) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_INVALID_AMOUNT',
          422,
          'Số tiền chứng từ quy đổi sang đồng tiền sổ sách phải lớn hơn 0',
        );
      }
      totalAppliedBookDec = totalAppliedBookDec.plus(appliedBook);
      totalOverspendBookDec = totalOverspendBookDec.plus(overspendBook);

      const lineBookStr = formatBookVal(lineBookDec);
      const baseDesc = sanitizeFinanceText(`${s.expense_title ?? existing.purpose} [${project.name}]`);
      const origAmt = formatCostDecimalOutput(s.amount) ?? s.amount;
      const effectiveRateLabel =
        sourceCurrency === bookCurrency
          ? null
          : appliedRate ??
            trimDecimalDisplay(
              finAdvanceAmountDec.div(projectAdvanceAmountDec).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6),
            );
      return {
        expenseDate: settledOn,
        description: appendFxSuffix(baseDesc, sourceCurrency, origAmt, effectiveRateLabel, 500),
        expenseAccount: input.expenseAccount,
        amountNet: lineBookStr,
        vatAmount: '0',
        vatDeductible: false,
        paymentMethod: input.paymentMethod,
      };
    });

    const totalClaimBookDec = totalAppliedBookDec.plus(totalOverspendBookDec);

    // Exact closing rounding dust when Finance's remaining TK 141 matches Projects' prior approved
    // batches and all prior settlements are approved (projectConservesAdvance): 0 for exact-converting
    // lines or non-closing batches, and bounded by floor((N + 1) / 2) minor units when closing with
    // cash returns. Never masks an external Finance settlement mismatch or a rejected prior receipt.
    const expectedClosingReturnDust = expectedFinRemainingBeforeBatch
      .minus(totalAppliedBookDec)
      .minus(expectedReturnBookDec);
    const maxReturnRoundingDust = new Decimal(
      Math.max(1, Math.floor((totalAppliedReceiptLines + 1) / 2)),
    ).mul(minorUnit);
    const maxDust =
      finMatchesExpectedPrior &&
      projectConservesAdvance &&
      projectClosedWithCashReturn &&
      expectedClosingReturnDust.abs().lessThanOrEqualTo(maxReturnRoundingDust)
        ? expectedClosingReturnDust.abs()
        : ZERO;

    // Always enforce that the applied-to-advance portion never exceeds Finance's actual remaining TK 141 balance,
    // even when overspend is present (prevents overpayment against partially settled linked Finance advances).
    if (totalAppliedBookDec.minus(finRemainingDec).greaterThan(maxDust)) {
      throw new DomainError(
        'PROJECT_CASH_ADVANCE_EXCEEDS_FINANCE_REMAINING',
        409,
        'Tổng chứng từ đối trừ vượt quá số dư còn lại trên phiếu tạm ứng TK 141 bên Tài chính',
      );
    }

    // Net closing reconciliation:
    //   finDelta = totalClaimBookDec - finRemainingDec
    //   recordedNetDelta = totalOverspendBookDec - expectedReturnBookDec (when projectAdvanceClosed)
    // Covers all 3 netted return+overspend cases:
    //   - return > overspend => finDelta < 0, refund_now equals (expectedReturnBook - totalOverspendBook)
    //   - return == overspend => finDelta == 0, deltaMode = 'none', stamps unbridged returns as bridged
    //   - return < overspend => finDelta > 0, payout_now equals (totalOverspendBook - expectedReturnBook)
    const remainingAfterClaimBookDec = finRemainingDec.minus(totalClaimBookDec);
    const expectedNetRefundDec = expectedReturnBookDec.minus(totalOverspendBookDec);
    const expectedNetPayoutDec = totalOverspendBookDec.minus(expectedReturnBookDec);
    const refundMatchesRecordedReturn =
      projectClosedWithCashReturn &&
      remainingAfterClaimBookDec.greaterThan(ZERO) &&
      expectedNetRefundDec.greaterThan(ZERO) &&
      remainingAfterClaimBookDec.minus(expectedNetRefundDec).abs().lessThanOrEqualTo(maxDust);

    let deltaMode: ExpenseClaimDeltaModeContract;
    let payoutAccount: string | null = input.payoutAccount ?? null;
    let bridgedCashReturnIds: string[] = [];

    if (totalClaimBookDec.equals(finRemainingDec)) {
      if (input.deltaMode === 'refund_now') {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_REFUND_MISMATCH',
          409,
          'Không còn số dư TK 141 để lập phiếu thu hoàn quỹ',
        );
      }
      deltaMode = 'none';
      payoutAccount = null;
      if (projectClosedWithCashReturn && expectedNetRefundDec.abs().lessThanOrEqualTo(maxDust)) {
        bridgedCashReturnIds = unbridgedCashReturns.map((r) => r.id);
        for (const ret of unbridgedCashReturns) {
          const retDate = toDateString(ret.settled_on);
          if (retDate > claimDate) claimDate = retDate;
        }
      }
    } else if (totalClaimBookDec.lessThan(finRemainingDec)) {
      if (input.deltaMode === 'refund_now') {
        if (!refundMatchesRecordedReturn) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_REFUND_MISMATCH',
            409,
            'Chỉ được chọn thu hoàn quỹ (refund_now) khi toàn bộ chứng từ đã chọn khớp đủ và số tiền dư TK 141 khớp khoản hoàn quỹ ròng đã ghi nhận trên dự án',
          );
        }
        deltaMode = 'refund_now';
      } else if (input.deltaMode === 'keep_open') {
        deltaMode = 'keep_open';
      } else {
        deltaMode = refundMatchesRecordedReturn ? 'refund_now' : 'keep_open';
      }

      if (deltaMode === 'refund_now') {
        payoutAccount = payoutAccount ?? finAdvance.payoutAccount ?? '1111';
        bridgedCashReturnIds = unbridgedCashReturns.map((r) => r.id);
        for (const ret of unbridgedCashReturns) {
          const retDate = toDateString(ret.settled_on);
          if (retDate > claimDate) claimDate = retDate;
        }
      } else {
        payoutAccount = null;
      }
    } else {
      const actualPayoutDec = totalClaimBookDec.minus(finRemainingDec);
      if (
        totalOverspendBookDec.equals(ZERO) ||
        !expectedNetPayoutDec.greaterThan(ZERO) ||
        actualPayoutDec.minus(expectedNetPayoutDec).abs().greaterThan(maxDust)
      ) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_EXCEEDS_FINANCE_REMAINING',
          409,
          'Khoản chi bổ sung (payout_now) không khớp với số tiền chi vượt ròng đã ghi nhận trên dự án',
        );
      }
      deltaMode = 'payout_now';
      payoutAccount = payoutAccount ?? finAdvance.payoutAccount ?? '1111';
      if (projectClosedWithCashReturn) {
        bridgedCashReturnIds = unbridgedCashReturns.map((r) => r.id);
        for (const ret of unbridgedCashReturns) {
          const retDate = toDateString(ret.settled_on);
          if (retDate > claimDate) claimDate = retDate;
        }
      }
    }

    const claimTitle = sliceUtf16Safe(
      sanitizeFinanceText(`Quyết toán tạm ứng dự án ${project.name}: ${existing.purpose}`),
      300,
    );

    const claim = await ctx.run<ExpenseClaimDetailView>('finance.expense_claim.create', {
      partyId: finAdvance.partyId,
      kind: 'advance_settlement',
      advanceId: finAdvance.id,
      claimDate,
      title: claimTitle,
      deltaMode,
      payoutAccount,
      lines,
      legalEntityId: input.legalEntityId ?? finAdvance.legalEntityId,
    });

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: EXPENSE_CLAIM_COMMAND,
      input: {
        claimId: claim.id,
        acknowledgeNonCashVatRisk: input.acknowledgeNonCashVatRisk,
      },
    });

    const targetSettlementIds = [...eligible.map((s) => s.id), ...bridgedCashReturnIds];
    await ctx.trx
      .updateTable('ludy_projects.project_cash_advance_settlement')
      .set({
        finance_claim_id: claim.id,
        finance_claim_proposal_id: proposalRes.proposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('advance_id', '=', existing.id)
      .where('id', 'in', targetSettlementIds)
      .where('finance_claim_id', 'is', null)
      .execute();

    const [todayVn, updatedAdvanceRow, updatedSettlementRows, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const userIds = [
      ...(updatedAdvanceRow?.created_by ? [updatedAdvanceRow.created_by] : []),
      ...updatedSettlementRows
        .map((s) => s.created_by)
        .filter((id): id is string => id !== null),
    ];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const advance = hydrateAdvances([updatedAdvanceRow!], profiles, todayVn, true)[0]!;
    const settlements = hydrateSettlements(updatedSettlementRows, profiles);

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      claimId: claim.id,
      proposalId: proposalRes.proposalId,
      settlementCount: targetSettlementIds.length,
      bookAmount: claim.totalAmount,
      bookCurrency,
      ...(appliedRate !== null ? { appliedExchangeRate: appliedRate } : {}),
    });
    await ctx.emit('projects.cash_advance.finance_settlement_proposed', {
      projectId: project.id,
      advanceId: advance.id,
      claimId: claim.id,
      proposalId: proposalRes.proposalId,
      bookAmount: claim.totalAmount,
      bookCurrency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.cash_advance.finance_settlement_proposed',
      'Gửi đề xuất quyết toán tạm ứng TK 141 sang Tài chính',
    );

    return {
      advance,
      settlements,
      claimId: claim.id,
      proposalId: proposalRes.proposalId,
      bookAmount: claim.totalAmount,
      bookCurrency,
      exchangeRate: appliedRate,
      marginSummary,
    };
  },
});

export const projectCashAdvanceResetFinanceLink = defineCommand({
  name: 'projects.cash_advance.reset_finance_link',
  input: zProjectCashAdvanceResetFinanceLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: may cancel a draft Finance advance/claim via ctx.run before clearing links.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCashAdvanceResetFinanceLinkResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, input.advanceId, true);
    if (!existing) {
      throw new DomainError('PROJECT_CASH_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy khoản tạm ứng này');
    }

    const isTerminalResettable = (
      status: ProjectCashAdvanceProposalStatus | null,
      financeRecordCancelled: boolean,
    ): boolean =>
      status === null ||
      status === 'rejected' ||
      status === 'cancelled' ||
      status === 'failed' ||
      (status === 'expired' && financeRecordCancelled);

    let clearedCount = 0;

    if (input.target === 'advance') {
      if (existing.finance_advance_id === null && existing.finance_advance_proposal_id === null) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_NOT_BRIDGED',
          409,
          'Khoản tạm ứng chưa có liên kết với Tài chính để đặt lại',
        );
      }

      const existingSettlements = await fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id);
      if (existingSettlements.some((s) => s.finance_claim_id !== null || s.finance_claim_proposal_id !== null)) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_SETTLEMENT_LINKED',
          409,
          'Cần đặt lại các đề xuất quyết toán đã hủy trước khi gỡ liên kết phiếu tạm ứng TK 141',
        );
      }

      let finAdv: EmployeeAdvanceView | null = null;
      if (existing.finance_advance_id !== null) {
        const finRes = await ctx.query<EmployeeAdvanceView | null>('finance.advance_request.get', {
          advanceId: existing.finance_advance_id,
        });
        finAdv = finRes.status === 'ok' ? finRes.value : null;
        // Fail closed when a linked Finance advance cannot be read (e.g. hidden by legal-entity le_scope RLS):
        // Finance advance records are never hard-deleted, so null must never be treated as cancelled.
        if (!finAdv) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_FINANCE_UNVERIFIED',
            409,
            'Không thể xác minh trạng thái phiếu tạm ứng TK 141 bên Tài chính trong phạm vi pháp nhân hiện tại nên không thể gỡ liên kết',
          );
        }
      }
      const finAdvCancelled = finAdv !== null && finAdv.status === 'cancelled';

      let proposalStatus: ProjectCashAdvanceProposalStatus | null = null;
      if (existing.finance_advance_proposal_id !== null) {
        const proposals = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, [
          existing.finance_advance_proposal_id,
        ]);
        const latest = proposals.get(canonicalUuid(existing.finance_advance_proposal_id));
        proposalStatus = latest?.status ?? null;
        if (!latest || !isTerminalResettable(proposalStatus, finAdvCancelled)) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_PROPOSAL_ACTIVE',
            409,
            'Đề xuất tạm ứng TK 141 đang hoạt động hoặc đã ghi sổ nên không thể gỡ liên kết',
          );
        }
      }

      if (finAdv) {
        if (finAdv.status === 'draft' && proposalStatus !== null && isTerminalResettable(proposalStatus, false)) {
          await ctx.run('finance.advance_request.cancel', { advanceId: finAdv.id });
        } else if (finAdv.status !== 'cancelled') {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_FINANCE_ACTIVE',
            409,
            'Phiếu tạm ứng TK 141 bên Tài chính chưa bị hủy nên không thể gỡ liên kết',
          );
        }
      }

      await ctx.trx
        .updateTable('ludy_projects.project_cash_advance')
        .set({
          finance_advance_id: null,
          finance_advance_proposal_id: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .execute();
      clearedCount = 1;
    } else {
      const allSettlements = await fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id);
      const allLinked = allSettlements.filter(
        (s) => s.finance_claim_id !== null || s.finance_claim_proposal_id !== null,
      );
      let linked = allLinked;
      if (input.settlementId !== undefined) {
        const selected = allLinked.find((s) => canonicalUuid(s.id) === canonicalUuid(input.settlementId!));
        if (!selected) {
          linked = [];
        } else if (selected.finance_claim_id !== null) {
          // Cancelling a batched Finance claim cancels the entire claim, so expand to all rows sharing it.
          linked = allLinked.filter((s) => s.finance_claim_id === selected.finance_claim_id);
        } else {
          linked = [selected];
        }
      }
      if (linked.length === 0) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_NO_RESETTABLE_CLAIMS',
          409,
          'Không có chứng từ quyết toán nào đang liên kết với Tài chính để đặt lại',
        );
      }

      const rootProposalIds = [
        ...new Set(
          linked
            .map((s) => s.finance_claim_proposal_id)
            .filter((id): id is string => id !== null),
        ),
      ];
      const proposalsByRoot =
        rootProposalIds.length > 0
          ? await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, rootProposalIds)
          : new Map();

      const claimIds = [
        ...new Set(
          linked.map((s) => s.finance_claim_id).filter((id): id is string => id !== null),
        ),
      ];
      const resettableClaimIds = new Set<string>();
      for (const claimId of claimIds) {
        const rowsForClaim = linked.filter((s) => s.finance_claim_id === claimId);
        const proposalIdsForClaim = [
          ...new Set(
            rowsForClaim
              .map((s) => s.finance_claim_proposal_id)
              .filter((id): id is string => id !== null),
          ),
        ];
        const claimRes = await ctx.query<ExpenseClaimDetailView | null>('finance.expense_claim.get', {
          claimId,
        });
        const finClaim = claimRes.status === 'ok' ? claimRes.value : null;
        // Fail closed if the linked Finance claim is invisible under caller's legal-entity le_scope RLS.
        if (!finClaim) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_FINANCE_UNVERIFIED',
            409,
            'Không thể xác minh trạng thái phiếu quyết toán bên Tài chính trong phạm vi pháp nhân hiện tại nên không thể đặt lại',
          );
        }
        const finClaimCancelledOrRejected =
          finClaim.status === 'cancelled' || finClaim.status === 'rejected';

        const allProposalsTerminal = proposalIdsForClaim.every((pid) => {
          const latest = proposalsByRoot.get(canonicalUuid(pid));
          return latest !== undefined && isTerminalResettable(latest.status, finClaimCancelledOrRejected);
        });
        if (!allProposalsTerminal) {
          if (input.settlementId !== undefined) {
            throw new DomainError(
              'PROJECT_CASH_ADVANCE_PROPOSAL_ACTIVE',
              409,
              'Đề xuất quyết toán đang hoạt động hoặc đã ghi sổ nên không thể đặt lại',
            );
          }
          continue;
        }

        if (finClaimCancelledOrRejected) {
          resettableClaimIds.add(claimId);
        } else if (finClaim.status === 'draft' && proposalIdsForClaim.length > 0) {
          await ctx.run('finance.expense_claim.cancel', { claimId: finClaim.id });
          resettableClaimIds.add(claimId);
        } else if (input.settlementId !== undefined) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_FINANCE_ACTIVE',
            409,
            'Phiếu quyết toán bên Tài chính chưa bị hủy hoặc từ chối nên không thể đặt lại',
          );
        }
      }

      const clearIds = linked
        .filter((s) => s.finance_claim_id !== null && resettableClaimIds.has(s.finance_claim_id))
        .map((s) => s.id);
      if (clearIds.length === 0) {
        throw new DomainError(
          'PROJECT_CASH_ADVANCE_NO_RESETTABLE_CLAIMS',
          409,
          'Không có phiếu quyết toán đã hủy hoặc bị từ chối nào để đặt lại',
        );
      }

      await ctx.trx
        .updateTable('ludy_projects.project_cash_advance_settlement')
        .set({
          finance_claim_id: null,
          finance_claim_proposal_id: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('advance_id', '=', existing.id)
        .where('id', 'in', clearIds)
        .execute();
      clearedCount = clearIds.length;
    }

    const [todayVn, updatedAdvanceRow, updatedSettlementRows, marginSummary] = await Promise.all([
      databaseTodayVn(ctx.trx),
      fetchAdvanceRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      fetchSettlementsByAdvanceId(ctx.trx, ctx.orgId, project.id, existing.id),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    const userIds = [
      ...(updatedAdvanceRow?.created_by ? [updatedAdvanceRow.created_by] : []),
      ...updatedSettlementRows.map((s) => s.created_by).filter((id): id is string => id !== null),
    ];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const advance = hydrateAdvances([updatedAdvanceRow!], profiles, todayVn, true)[0]!;
    const settlements = hydrateSettlements(updatedSettlementRows, profiles);

    ctx.audit({
      projectId: project.id,
      advanceId: advance.id,
      target: input.target,
      clearedCount,
    });
    await ctx.emit('projects.cash_advance.finance_link_reset', {
      projectId: project.id,
      advanceId: advance.id,
      target: input.target,
      clearedCount,
    });

    return { advance, settlements, clearedCount, marginSummary };
  },
});

export const projectCashAdvanceCommands = [
  projectCashAdvanceCreate,
  projectCashAdvanceUpdate,
  projectCashAdvanceCancel,
  projectCashAdvanceSettleExpense,
  projectCashAdvanceRecordCashReturn,
  projectCashAdvanceProposeFinanceAdvance,
  projectCashAdvanceLinkFinanceAdvance,
  projectCashAdvanceProposeFinanceSettlement,
  projectCashAdvanceResetFinanceLink,
] as const;

export const projectCashAdvanceQueries = [
  projectCashAdvanceList,
  projectCashAdvanceGet,
  projectCashAdvanceLiveFinanceStatus,
] as const;
