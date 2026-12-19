// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 3 (#10308): Deterministic read-only Project Expense Cost & Receipt Auditor source query.
// Strict module boundaries: NEVER imports modules/finance and NEVER queries Finance schema tables directly.
// Uses 100% decimal.js (money()) arithmetic, manager-only RBAC via assertCanManage, LIMIT 500 + exact SQL totals,
// and a single batched recursive CTE over ludy_kernel.proposal for live effective voucher statuses.
import { sql } from 'kysely';
import {
  EXPENSE_AUDIT_OVERDUE_DAYS,
  PROJECT_EXPENSE_COST_AUDIT_FLAGGED_MAX,
  PROJECT_EXPENSE_COST_AUDIT_MAX_ROWS,
  zProjectExpenseCostAuditInput,
  zVoucherCode,
  type ProjectBudgetCurrency,
  type ProjectExpenseCategory,
  type ProjectExpenseCostAuditFlag,
  type ProjectExpenseCostAuditFlagCode,
  type ProjectExpenseCostAuditFlaggedItem,
  type ProjectExpenseCostAuditMetrics,
  type ProjectExpenseCostAuditRecommendedAction,
  type ProjectExpenseCostAuditRiskLevel,
  type ProjectExpenseLiveFinanceStatusItem,
  type ProjectExpenseVoucherHandoffStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { loadExpenseProject, toDateString, toIso, type RawExpenseRow } from './expenses.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  assertCanManage,
  loadProjectBudgetSummary,
  loadProjectMarginSummary,
  userOf,
} from './shared.ts';

export { EXPENSE_AUDIT_OVERDUE_DAYS };

const MAX_RESUBMIT_CHAIN_DEPTH = 20;

export interface ProjectExpenseCostAuditSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  financeEnabled: boolean;
  truncated: boolean;
  overallRisk: ProjectExpenseCostAuditRiskLevel;
  metrics: ProjectExpenseCostAuditMetrics;
  flags: ProjectExpenseCostAuditFlag[];
  flaggedItems: ProjectExpenseCostAuditFlaggedItem[];
  recommendedActions: ProjectExpenseCostAuditRecommendedAction[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface ResolvedProposalRow {
  id: string;
  status: string;
  command: string;
  decidedAt: string | null;
  decisionNote: string | null;
  journalEntryId: string | null;
  voucherId: string | null;
  voucherCode: string | null;
}

interface RawExpenseTotalsRow {
  total_count: number;
  total_amount: string;
  billable_count: number;
  billable_amount: string;
  unbilled_count: number;
  unbilled_amount: string;
  billed_count: number;
  billed_amount: string;
  missing_vendor_or_note_count: number;
}

type MoneyValue = ReturnType<typeof money>;

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

function formatMoney4(value: MoneyValue): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function parseIsoCalendarUtcMs(isoDate: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return Date.UTC(year, month - 1, day);
}

export function daysBetweenIsoDates(fromIso: string, toIsoDate: string): number {
  const fromMs = parseIsoCalendarUtcMs(fromIso);
  const toMs = parseIsoCalendarUtcMs(toIsoDate);
  if (fromMs === null || toMs === null) return 0;
  const diffDays = Math.floor((toMs - fromMs) / 86_400_000);
  return diffDays > 0 ? diffDays : 0;
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

async function loadLatestProposalsByRootId(
  trx: QueryContext['trx'],
  orgId: string,
  rootProposalIds: readonly string[],
): Promise<Map<string, ResolvedProposalRow>> {
  const uniqueIds = [...new Set(rootProposalIds.map(canonicalUuid))];
  const byRoot = new Map<string, ResolvedProposalRow>();
  if (uniqueIds.length === 0) return byRoot;

  // Single batched recursive CTE over ludy_kernel.proposal (RLS enforces org_id and le_scope).
  const { rows } = await sql<{
    root_id: string;
    id: string;
    status: string;
    command: string;
    decided_at: Date | string | null;
    decision_note: string | null;
    result: unknown;
  }>`
    WITH RECURSIVE chain AS (
      SELECT
        p.id AS root_id,
        p.id,
        p.status,
        p.command,
        p.decided_at,
        p.decision_note,
        p.result,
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
        nxt.command,
        nxt.decided_at,
        nxt.decision_note,
        nxt.result,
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
      command,
      decided_at,
      decision_note,
      result
    FROM chain
    ORDER BY root_id, depth DESC`.execute(trx);

  for (const row of rows) {
    const rawResult =
      row.result !== null && typeof row.result === 'object'
        ? (row.result as { journalEntryId?: unknown; voucherId?: unknown; code?: unknown })
        : null;
    const journalEntryId =
      typeof rawResult?.journalEntryId === 'string' ? rawResult.journalEntryId : null;
    const voucherId =
      typeof rawResult?.voucherId === 'string' ? rawResult.voucherId : null;
    const voucherCode =
      voucherId !== null && zVoucherCode.safeParse(rawResult?.code).success
        ? (rawResult?.code as string)
        : null;
    byRoot.set(canonicalUuid(row.root_id), {
      id: row.id,
      status: row.status,
      command: row.command,
      decidedAt: row.decided_at === null ? null : toIso(row.decided_at),
      decisionNote: row.decision_note,
      journalEntryId,
      voucherId,
      voucherCode,
    });
  }

  return byRoot;
}

async function loadVoidedProposalIds(
  ctx: Pick<QueryContext, 'query' | 'installed' | 'appEnabled'>,
  executedProposalIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(executedProposalIds.map(canonicalUuid))];
  if (uniqueIds.length === 0 || !(await isFinanceActive(ctx))) {
    return new Set();
  }
  try {
    const lookup = await ctx.query<string[]>('finance.documents.voided_proposals', {
      proposalIds: uniqueIds,
    });
    return new Set(lookup.status === 'ok' ? lookup.value.map(canonicalUuid) : []);
  } catch (err) {
    if (err instanceof DomainError && (err.status === 404 || err.status === 403)) {
      return new Set();
    }
    throw err;
  }
}

function resolveEffectiveVoucherStatus(
  expense: RawExpenseRow,
  proposal: ResolvedProposalRow | undefined,
): ProjectExpenseLiveFinanceStatusItem['effectiveVoucherStatus'] {
  const storedStatus = expense.voucher_handoff_status as ProjectExpenseVoucherHandoffStatus;
  if (expense.finance_voucher_proposal_id === null && storedStatus === 'none') {
    return 'none';
  }
  if (proposal) {
    switch (proposal.status) {
      case 'executed':
        return 'posted';
      case 'pending':
        return 'pending';
      case 'approved':
        return 'approved';
      case 'rejected':
        return 'rejected';
      case 'expired':
        return 'expired';
      case 'failed':
        return 'failed';
      default:
        return 'unknown';
    }
  }
  if (storedStatus === 'posted') {
    return 'posted';
  }
  return 'unknown';
}

function flagPriorityScore(flagCodes: readonly ProjectExpenseCostAuditFlagCode[]): number {
  let score = 0;
  for (const code of flagCodes) {
    if (code === 'OVERDUE_UNBOOKED_VOUCHER') score += 100;
    else if (code === 'OVERDUE_UNBILLED_PASSTHROUGH') score += 90;
    else if (code === 'REJECTED_OR_FAILED_VOUCHER') score += 80;
    else if (code === 'UNBOOKED_EXPENSES_PENDING') score += 40;
    else if (code === 'UNBILLED_PASSTHROUGH_PENDING') score += 35;
    else if (code === 'MISSING_VENDOR_OR_NOTE') score += 10;
  }
  return score;
}

function buildDeterministicRecommendedActions(
  locale: 'vi' | 'en',
  flags: readonly ProjectExpenseCostAuditFlag[],
  flaggedItems: readonly ProjectExpenseCostAuditFlaggedItem[],
  financeEnabled: boolean,
): ProjectExpenseCostAuditRecommendedAction[] {
  const actions: ProjectExpenseCostAuditRecommendedAction[] = [];
  const hasFlag = (code: ProjectExpenseCostAuditFlagCode) => flags.find((f) => f.code === code);
  const citedFor = (codes: readonly ProjectExpenseCostAuditFlagCode[], max = 5): string[] =>
    flaggedItems
      .filter((item) => item.flagCodes.some((c) => codes.includes(c)))
      .slice(0, max)
      .map((item) => item.expenseId);

  const rejectedFlag = hasFlag('REJECTED_OR_FAILED_VOUCHER');
  if (rejectedFlag) {
    actions.push({
      kind: 'reset_rejected_proposal',
      priority: 'high',
      flagCode: 'REJECTED_OR_FAILED_VOUCHER',
      citedExpenseIds: citedFor(['REJECTED_OR_FAILED_VOUCHER']),
      label:
        locale === 'en'
          ? 'Reset and resubmit rejected or failed voucher proposals'
          : 'Gỡ liên kết và gửi lại đề xuất phiếu chi bị từ chối hoặc lỗi',
      rationale:
        locale === 'en'
          ? `${rejectedFlag.count} expense voucher proposals were rejected, failed, expired, or voided and need manual review before re-proposing.`
          : `Có ${rejectedFlag.count} khoản chi phí có đề xuất phiếu chi bị từ chối, lỗi, hết hạn hoặc đã hủy chứng từ cần kiểm tra lại trước khi gửi lại.`,
    });
  }

  const overdueUnbooked = hasFlag('OVERDUE_UNBOOKED_VOUCHER');
  const pendingUnbooked = hasFlag('UNBOOKED_EXPENSES_PENDING');
  if (overdueUnbooked || pendingUnbooked) {
    const flagCode: ProjectExpenseCostAuditFlagCode = overdueUnbooked
      ? 'OVERDUE_UNBOOKED_VOUCHER'
      : 'UNBOOKED_EXPENSES_PENDING';
    const count = (overdueUnbooked?.count ?? 0) + (pendingUnbooked?.count ?? 0);
    actions.push({
      kind: 'propose_finance_voucher',
      priority: overdueUnbooked ? 'high' : 'medium',
      flagCode,
      citedExpenseIds: citedFor(['OVERDUE_UNBOOKED_VOUCHER', 'UNBOOKED_EXPENSES_PENDING']),
      label:
        locale === 'en'
          ? financeEnabled
            ? 'Propose Finance vouchers for unbooked expenses'
            : 'Verify receipts and enable Finance voucher booking'
          : financeEnabled
            ? 'Gửi đề xuất phiếu chi sang Tài chính cho các khoản chưa hạch toán'
            : 'Kiểm tra chứng từ đầu vào cho các khoản chi phí chưa hạch toán',
      rationale:
        locale === 'en'
          ? overdueUnbooked
            ? `${overdueUnbooked.count} unbooked expenses are older than ${EXPENSE_AUDIT_OVERDUE_DAYS} days (${count} unbooked in total); review receipts and submit for human approval.`
            : `${count} project expenses have no Finance voucher proposal yet; review and submit when receipts are ready.`
          : overdueUnbooked
            ? `Có ${overdueUnbooked.count} khoản chi phí chưa gửi phiếu chi đã quá ${EXPENSE_AUDIT_OVERDUE_DAYS} ngày (tổng ${count} khoản chưa hạch toán); cần kiểm tra chứng từ và gửi duyệt.`
            : `Có ${count} khoản chi phí dự án chưa gửi đề xuất phiếu chi; cần rà soát chứng từ để hạch toán đúng kỳ.`,
    });
  }

  const overduePassthrough = hasFlag('OVERDUE_UNBILLED_PASSTHROUGH');
  const pendingPassthrough = hasFlag('UNBILLED_PASSTHROUGH_PENDING');
  if (overduePassthrough || pendingPassthrough) {
    const flagCode: ProjectExpenseCostAuditFlagCode = overduePassthrough
      ? 'OVERDUE_UNBILLED_PASSTHROUGH'
      : 'UNBILLED_PASSTHROUGH_PENDING';
    const count = (overduePassthrough?.count ?? 0) + (pendingPassthrough?.count ?? 0);
    actions.push({
      kind: 'create_passthrough_invoice',
      priority: overduePassthrough ? 'high' : 'medium',
      flagCode,
      citedExpenseIds: citedFor(['OVERDUE_UNBILLED_PASSTHROUGH', 'UNBILLED_PASSTHROUGH_PENDING']),
      label:
        locale === 'en'
          ? 'Review unbilled pass-through costs and draft client invoice'
          : 'Rà soát chi phí thu hộ chưa lập hóa đơn để xuất bản nháp cho khách',
      rationale:
        locale === 'en'
          ? overduePassthrough
            ? `${overduePassthrough.count} billable pass-through expenses are unbilled for more than ${EXPENSE_AUDIT_OVERDUE_DAYS} days (${count} unbilled in total).`
            : `${count} billable pass-through expenses are ready to bundle into a client invoice draft.`
          : overduePassthrough
            ? `Có ${overduePassthrough.count} khoản chi phí thu hộ quá ${EXPENSE_AUDIT_OVERDUE_DAYS} ngày chưa lập hóa đơn (tổng ${count} khoản chờ thu hộ).`
            : `Có ${count} khoản chi phí thu hộ đã sẵn sàng tổng hợp vào bản nháp hóa đơn cho khách hàng.`,
    });
  }

  const budgetOver = hasFlag('BUDGET_OVER_100');
  const budgetWarn = hasFlag('BUDGET_WARNING_80');
  const negativeMargin = hasFlag('NEGATIVE_MARGIN');
  if (budgetOver || negativeMargin || budgetWarn) {
    const flagCode: ProjectExpenseCostAuditFlagCode = negativeMargin
      ? 'NEGATIVE_MARGIN'
      : budgetOver
        ? 'BUDGET_OVER_100'
        : 'BUDGET_WARNING_80';
    actions.push({
      kind: 'review_budget_margin',
      priority: negativeMargin || budgetOver ? 'high' : 'medium',
      flagCode,
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Review project budget cap and gross margin drift'
          : 'Rà soát định mức ngân sách và biên lợi nhuận gộp của dự án',
      rationale:
        locale === 'en'
          ? negativeMargin
            ? 'Actual project cost exceeds budget and gross margin is negative; review scope and change orders with the owner.'
            : budgetOver
              ? 'Project actual cost has reached or exceeded 100% of the configured budget.'
              : 'Project actual cost has reached 80% or more of the configured budget.'
          : negativeMargin
            ? 'Tổng chi phí thực tế đã vượt ngân sách làm biên lợi nhuận gộp âm; cần rà soát phạm vi và phát sinh với chủ dự án.'
            : budgetOver
              ? 'Chi phí thực tế của dự án đã chạm hoặc vượt 100% ngân sách đã thiết lập.'
              : 'Chi phí thực tế của dự án đã chạm ngưỡng cảnh báo từ 80% ngân sách trở lên.',
    });
  }

  const missingDetails = hasFlag('MISSING_VENDOR_OR_NOTE');
  if (missingDetails) {
    actions.push({
      kind: 'complete_expense_details',
      priority: 'low',
      flagCode: 'MISSING_VENDOR_OR_NOTE',
      citedExpenseIds: citedFor(['MISSING_VENDOR_OR_NOTE']),
      label:
        locale === 'en'
          ? 'Complete missing vendor names or receipt notes'
          : 'Bổ sung tên nhà cung cấp hoặc ghi chú chứng từ còn thiếu',
      rationale:
        locale === 'en'
          ? `${missingDetails.count} expenses are missing a vendor name or receipt note needed for clean accounting review.`
          : `Có ${missingDetails.count} khoản chi phí chưa điền đủ tên nhà cung cấp hoặc ghi chú chứng từ để đối chiếu kế toán.`,
    });
  }

  const unconfiguredRate = hasFlag('UNCONFIGURED_COST_RATE');
  if (unconfiguredRate) {
    actions.push({
      kind: 'configure_cost_rate',
      priority: 'low',
      flagCode: 'UNCONFIGURED_COST_RATE',
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Configure internal hourly cost rate for accurate margin'
          : 'Cấu hình đơn giá chi phí giờ công nội bộ để tính biên lợi nhuận chính xác',
      rationale:
        locale === 'en'
          ? 'Some logged time entries have no internal cost rate, so labor cost and margin may be understated.'
          : 'Một số giờ công đã ghi nhận chưa có đơn giá chi phí nội bộ nên chi phí nhân sự và biên lợi nhuận có thể chưa đầy đủ.',
    });
  }

  if (actions.length === 0) {
    actions.push({
      kind: 'keep_monitoring',
      priority: 'low',
      flagCode: null,
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Continue monthly expense and receipt checks'
          : 'Tiếp tục duy trì kiểm tra chi phí và chứng từ định kỳ',
      rationale:
        locale === 'en'
          ? 'No overdue unbooked vouchers, unbilled pass-through gaps, or budget overruns were detected.'
          : 'Chưa phát hiện khoản chi quá hạn hạch toán, chi phí thu hộ bị quên hoặc vượt ngân sách.',
    });
  }

  return actions;
}

export const projectExpenseCostAuditSource = defineQuery({
  name: 'projects.expense.cost_audit_source',
  input: zProjectExpenseCostAuditInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectExpenseCostAuditSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';

    const [
      budgetSummary,
      marginSummary,
      aiMeta,
      financeEnabled,
      totalsResult,
      rowsResult,
      unratedResult,
    ] = await Promise.all([
      loadProjectBudgetSummary(ctx.trx, ctx.orgId, project),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      isFinanceActive(ctx),
      sql<RawExpenseTotalsRow>`
        SELECT
          pg_catalog.count(*)::int AS total_count,
          COALESCE(pg_catalog.sum(amount), 0)::text AS total_amount,
          pg_catalog.count(*) FILTER (WHERE billable)::int AS billable_count,
          COALESCE(pg_catalog.sum(amount) FILTER (WHERE billable), 0)::text AS billable_amount,
          pg_catalog.count(*) FILTER (WHERE billable AND billed_at IS NULL)::int AS unbilled_count,
          COALESCE(pg_catalog.sum(amount) FILTER (WHERE billable AND billed_at IS NULL), 0)::text AS unbilled_amount,
          pg_catalog.count(*) FILTER (WHERE billable AND billed_at IS NOT NULL)::int AS billed_count,
          COALESCE(pg_catalog.sum(amount) FILTER (WHERE billable AND billed_at IS NOT NULL), 0)::text AS billed_amount,
          pg_catalog.count(*) FILTER (
            WHERE vendor_name IS NULL
               OR pg_catalog.btrim(vendor_name) = ''
               OR note IS NULL
               OR pg_catalog.btrim(note) = ''
          )::int AS missing_vendor_or_note_count
        FROM ludy_projects.project_expense
        WHERE org_id = ${ctx.orgId}::uuid
          AND project_id = ${project.id}::uuid`.execute(ctx.trx),
      sql<RawExpenseRow>`
        SELECT
          id,
          project_id,
          category,
          title,
          vendor_name,
          incurred_on,
          amount::text AS amount,
          currency,
          billable,
          billed_at,
          invoice_ref,
          voucher_handoff_status,
          finance_voucher_proposal_id,
          finance_invoice_draft_id,
          note,
          created_by,
          created_at,
          updated_at
        FROM ludy_projects.project_expense
        WHERE org_id = ${ctx.orgId}::uuid
          AND project_id = ${project.id}::uuid
        ORDER BY incurred_on ASC, created_at ASC, id ASC
        LIMIT ${PROJECT_EXPENSE_COST_AUDIT_MAX_ROWS}`.execute(ctx.trx),
      sql<{ unrated_minutes: number }>`
        SELECT
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN te.cost_rate IS NULL AND p.default_hourly_cost_rate IS NULL
                THEN te.duration_minutes
                ELSE 0
              END
            ),
            0
          )::int AS unrated_minutes
        FROM ludy_projects.time_entry te
        JOIN ludy_projects.project p
          ON p.org_id = te.org_id
         AND p.id = te.project_id
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
          AND (
            te.task_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.task t
              WHERE t.org_id = te.org_id
                AND t.id = te.task_id
            )
          )`.execute(ctx.trx),
    ]);

    const totals = totalsResult.rows[0];
    const totalExpenseCount = Number(totals?.total_count ?? 0);
    const scannedRows = rowsResult.rows;
    const truncated = totalExpenseCount > scannedRows.length;
    const asOfDate = aiMeta.todayVn;

    const proposalIds = [
      ...new Set(
        scannedRows
          .map((e) => e.finance_voucher_proposal_id)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];
    const proposalByRootId = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, proposalIds);
    const executedProposalIds = [...proposalByRootId.values()]
      .filter((p) => p.status === 'executed')
      .map((p) => p.id);
    const voidedProposalIds = financeEnabled
      ? await loadVoidedProposalIds(ctx, executedProposalIds)
      : new Set<string>();

    let unbookedCount = 0;
    let unbookedAmount = money(0);
    let overdueUnbookedCount = 0;
    let overdueUnbookedAmount = money(0);
    let recentUnbookedCount = 0;
    let recentUnbookedAmount = money(0);
    let pendingApprovalCount = 0;
    let pendingApprovalAmount = money(0);
    let postedCount = 0;
    let postedAmount = money(0);
    let rejectedOrFailedCount = 0;
    let rejectedOrFailedAmount = money(0);
    let overdueUnbilledPassthroughCount = 0;
    let overdueUnbilledPassthroughAmount = money(0);
    let recentUnbilledPassthroughCount = 0;
    let recentUnbilledPassthroughAmount = money(0);

    const flaggedCandidates: Array<{
      item: ProjectExpenseCostAuditFlaggedItem;
      amountDec: MoneyValue;
      score: number;
    }> = [];

    for (const row of scannedRows) {
      const amountDec = money(row.amount);
      const incurredOn = toDateString(row.incurred_on);
      const daysSinceIncurred = daysBetweenIsoDates(incurredOn, asOfDate);
      const proposal = row.finance_voucher_proposal_id
        ? proposalByRootId.get(canonicalUuid(row.finance_voucher_proposal_id))
        : undefined;
      const effectiveVoucherStatus = resolveEffectiveVoucherStatus(row, proposal);
      const voucherVoided =
        proposal !== undefined &&
        proposal.status === 'executed' &&
        voidedProposalIds.has(canonicalUuid(proposal.id));

      const hasVendor = row.vendor_name !== null && row.vendor_name.trim() !== '';
      const hasNote = row.note !== null && row.note.trim() !== '';
      const itemFlags: ProjectExpenseCostAuditFlagCode[] = [];

      const isRejectedOrFailed =
        effectiveVoucherStatus === 'rejected' ||
        effectiveVoucherStatus === 'failed' ||
        effectiveVoucherStatus === 'expired' ||
        effectiveVoucherStatus === 'unknown' ||
        voucherVoided;

      if (isRejectedOrFailed) {
        rejectedOrFailedCount += 1;
        rejectedOrFailedAmount = rejectedOrFailedAmount.plus(amountDec);
        itemFlags.push('REJECTED_OR_FAILED_VOUCHER');
      } else if (effectiveVoucherStatus === 'posted') {
        postedCount += 1;
        postedAmount = postedAmount.plus(amountDec);
      } else if (effectiveVoucherStatus === 'pending' || effectiveVoucherStatus === 'approved') {
        pendingApprovalCount += 1;
        pendingApprovalAmount = pendingApprovalAmount.plus(amountDec);
      } else if (effectiveVoucherStatus === 'none') {
        unbookedCount += 1;
        unbookedAmount = unbookedAmount.plus(amountDec);
        if (daysSinceIncurred > EXPENSE_AUDIT_OVERDUE_DAYS) {
          overdueUnbookedCount += 1;
          overdueUnbookedAmount = overdueUnbookedAmount.plus(amountDec);
          itemFlags.push('OVERDUE_UNBOOKED_VOUCHER');
        } else {
          recentUnbookedCount += 1;
          recentUnbookedAmount = recentUnbookedAmount.plus(amountDec);
          itemFlags.push('UNBOOKED_EXPENSES_PENDING');
        }
      }

      if (row.billable && row.billed_at === null) {
        if (daysSinceIncurred > EXPENSE_AUDIT_OVERDUE_DAYS) {
          overdueUnbilledPassthroughCount += 1;
          overdueUnbilledPassthroughAmount = overdueUnbilledPassthroughAmount.plus(amountDec);
          itemFlags.push('OVERDUE_UNBILLED_PASSTHROUGH');
        } else {
          recentUnbilledPassthroughCount += 1;
          recentUnbilledPassthroughAmount = recentUnbilledPassthroughAmount.plus(amountDec);
          itemFlags.push('UNBILLED_PASSTHROUGH_PENDING');
        }
      }

      if (!hasVendor || !hasNote) {
        itemFlags.push('MISSING_VENDOR_OR_NOTE');
      }

      if (itemFlags.length > 0) {
        flaggedCandidates.push({
          item: {
            expenseId: row.id,
            title: row.title,
            category: row.category as ProjectExpenseCategory,
            amount: formatMoney4(amountDec),
            currency: row.currency as ProjectBudgetCurrency,
            incurredOn,
            daysSinceIncurred,
            vendorName: hasVendor ? row.vendor_name!.trim() : null,
            hasNote,
            billableToClient: row.billable,
            billedAt: row.billed_at === null ? null : toIso(row.billed_at),
            effectiveVoucherStatus,
            voucherVoided,
            flagCodes: itemFlags,
          },
          amountDec,
          score: flagPriorityScore(itemFlags),
        });
      }
    }

    flaggedCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.item.daysSinceIncurred !== a.item.daysSinceIncurred) {
        return b.item.daysSinceIncurred - a.item.daysSinceIncurred;
      }
      const amtCmp = b.amountDec.comparedTo(a.amountDec);
      if (amtCmp !== 0) return amtCmp;
      return a.item.expenseId.localeCompare(b.item.expenseId);
    });

    const flaggedItems = flaggedCandidates
      .slice(0, PROJECT_EXPENSE_COST_AUDIT_FLAGGED_MAX)
      .map((entry) => entry.item);

    const unratedMinutes = Number(unratedResult.rows[0]?.unrated_minutes ?? 0);
    const loggedHoursWithoutCostRate = new Decimal(unratedMinutes)
      .div(60)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toFixed(2);
    const hasUnconfiguredCostRate = unratedMinutes > 0;

    const budgetUsedPct =
      marginSummary.costBurnPct ?? budgetSummary.burnPct ?? budgetSummary.hoursBurnPct ?? null;
    const budgetUsedPctDec = budgetUsedPct !== null ? new Decimal(budgetUsedPct) : null;
    const netMarginAmount = marginSummary.grossMarginAmount;
    const netMarginDec = netMarginAmount !== null ? money(netMarginAmount) : null;

    const totalExpenseAmount = formatMoney4(money(totals?.total_amount ?? '0'));
    const billableCount = Number(totals?.billable_count ?? 0);
    const billableAmount = formatMoney4(money(totals?.billable_amount ?? '0'));
    const unbilledPassthroughCount = Number(totals?.unbilled_count ?? 0);
    const unbilledPassthroughAmount = formatMoney4(money(totals?.unbilled_amount ?? '0'));
    const billedPassthroughCount = Number(totals?.billed_count ?? 0);
    const billedPassthroughAmount = formatMoney4(money(totals?.billed_amount ?? '0'));
    const missingVendorOrNoteCount = Number(totals?.missing_vendor_or_note_count ?? 0);

    const flags: ProjectExpenseCostAuditFlag[] = [];
    if (overdueUnbookedCount > 0) {
      flags.push({
        code: 'OVERDUE_UNBOOKED_VOUCHER',
        severity: 'critical',
        count: overdueUnbookedCount,
        amount: formatMoney4(overdueUnbookedAmount),
      });
    }
    if (overdueUnbilledPassthroughCount > 0) {
      flags.push({
        code: 'OVERDUE_UNBILLED_PASSTHROUGH',
        severity: 'critical',
        count: overdueUnbilledPassthroughCount,
        amount: formatMoney4(overdueUnbilledPassthroughAmount),
      });
    }
    if (rejectedOrFailedCount > 0) {
      flags.push({
        code: 'REJECTED_OR_FAILED_VOUCHER',
        severity: 'critical',
        count: rejectedOrFailedCount,
        amount: formatMoney4(rejectedOrFailedAmount),
      });
    }
    if (netMarginDec !== null && netMarginDec.lessThan(0)) {
      flags.push({
        code: 'NEGATIVE_MARGIN',
        severity: 'critical',
        count: 1,
        amount: netMarginAmount,
      });
    }
    if (budgetUsedPctDec !== null && budgetUsedPctDec.greaterThanOrEqualTo(100)) {
      flags.push({
        code: 'BUDGET_OVER_100',
        severity: 'critical',
        count: 1,
        amount: marginSummary.totalActualCostAmount,
      });
    } else if (budgetUsedPctDec !== null && budgetUsedPctDec.greaterThanOrEqualTo(80)) {
      flags.push({
        code: 'BUDGET_WARNING_80',
        severity: 'warn',
        count: 1,
        amount: marginSummary.totalActualCostAmount,
      });
    }
    if (recentUnbookedCount > 0) {
      flags.push({
        code: 'UNBOOKED_EXPENSES_PENDING',
        severity: 'warn',
        count: recentUnbookedCount,
        amount: formatMoney4(recentUnbookedAmount),
      });
    }
    if (recentUnbilledPassthroughCount > 0) {
      flags.push({
        code: 'UNBILLED_PASSTHROUGH_PENDING',
        severity: 'warn',
        count: recentUnbilledPassthroughCount,
        amount: formatMoney4(recentUnbilledPassthroughAmount),
      });
    }
    if (missingVendorOrNoteCount > 0) {
      flags.push({
        code: 'MISSING_VENDOR_OR_NOTE',
        severity: 'info',
        count: missingVendorOrNoteCount,
        amount: null,
      });
    }
    if (hasUnconfiguredCostRate) {
      flags.push({
        code: 'UNCONFIGURED_COST_RATE',
        severity: 'info',
        count: 1,
        amount: null,
      });
    }

    const overallRisk: ProjectExpenseCostAuditRiskLevel = flags.some((f) => f.severity === 'critical')
      ? 'critical'
      : flags.some((f) => f.severity === 'warn')
        ? 'warn'
        : 'healthy';

    const metrics: ProjectExpenseCostAuditMetrics = {
      currency: marginSummary.currency,
      totalExpenseCount,
      scannedExpenseCount: scannedRows.length,
      totalExpenseAmount,
      unbookedCount,
      unbookedAmount: formatMoney4(unbookedAmount),
      overdueUnbookedCount,
      overdueUnbookedAmount: formatMoney4(overdueUnbookedAmount),
      pendingApprovalCount,
      pendingApprovalAmount: formatMoney4(pendingApprovalAmount),
      postedCount,
      postedAmount: formatMoney4(postedAmount),
      rejectedOrFailedCount,
      rejectedOrFailedAmount: formatMoney4(rejectedOrFailedAmount),
      billableCount,
      billableAmount,
      unbilledPassthroughCount,
      unbilledPassthroughAmount,
      overdueUnbilledPassthroughCount,
      overdueUnbilledPassthroughAmount: formatMoney4(overdueUnbilledPassthroughAmount),
      billedPassthroughCount,
      billedPassthroughAmount,
      missingVendorOrNoteCount,
      billingMode: budgetSummary.billingMode,
      budgetAmount: budgetSummary.budgetAmount,
      budgetHours: budgetSummary.budgetHours,
      budgetUsedPct,
      laborCostAmount: marginSummary.laborCostAmount,
      totalActualCostAmount: marginSummary.totalActualCostAmount,
      netMarginAmount,
      marginPct: marginSummary.grossMarginPct,
      loggedHoursWithoutCostRate,
      hasUnconfiguredCostRate,
    };

    const recommendedActions = buildDeterministicRecommendedActions(
      locale,
      flags,
      flaggedItems,
      financeEnabled,
    );

    return {
      projectId: project.id,
      projectName: project.name,
      asOfDate,
      locale,
      financeEnabled,
      truncated,
      overallRisk,
      metrics,
      flags,
      flaggedItems,
      recommendedActions,
      aiAllowed: true,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectExpenseCostAuditQueries = [projectExpenseCostAuditSource] as const;
