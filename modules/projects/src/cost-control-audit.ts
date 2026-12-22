// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 3 (#11387): Deterministic read-only Project Cost-Control Audit Source query.
// Strict module boundaries: NEVER imports the Finance module and NEVER queries Finance schema tables.
// Evaluates cash advance aging/exposure, unlinked/pending Finance proposals via ludy_kernel.proposal,
// provisional material costs, material budget overruns, and bounded material-vs-expense duplicate
// candidates using decimal.js arithmetic, manager-only RBAC, and caller RLS. Zero DB writes.
import { sql } from 'kysely';
import {
  PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS,
  PROJECT_COST_CONTROL_DUPLICATE_AMOUNT_TOLERANCE_PCT,
  PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS,
  PROJECT_COST_CONTROL_DUPLICATE_PAIR_LIMIT,
  PROJECT_COST_CONTROL_FLAGGED_MAX,
  PROJECT_COST_CONTROL_MATERIAL_BUDGET_SHARE_PCT,
  PROJECT_COST_CONTROL_MAX_SCAN_ROWS,
  PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS,
  zProjectCostControlAuditInput,
  type ProjectBudgetCurrency,
  type ProjectCostControlAuditFlag,
  type ProjectCostControlAuditMetrics,
  type ProjectCostControlDuplicatePair,
  type ProjectCostControlFlagCode,
  type ProjectCostControlFlaggedAdvance,
  type ProjectCostControlFlaggedMaterial,
  type ProjectCostControlRecommendedAction,
  type ProjectCostControlRiskLevel,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { computeAdvanceOpenRemaining } from './cash-advances.ts';
import { daysBetweenIsoDates } from './expense-cost-audit.ts';
import { loadExpenseProject, toDateString } from './expenses.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  assertCanManage,
  loadProjectMarginSummary,
  userOf,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const MAX_RESUBMIT_CHAIN_DEPTH = 20;
const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const MATERIAL_BUDGET_SHARE_THRESHOLD = new Decimal(PROJECT_COST_CONTROL_MATERIAL_BUDGET_SHARE_PCT);
const DUPLICATE_TOLERANCE_RATIO = new Decimal(PROJECT_COST_CONTROL_DUPLICATE_AMOUNT_TOLERANCE_PCT).div(HUNDRED);
const BUDGET_WARN_PCT = new Decimal(80);
const BUDGET_OVER_PCT = new Decimal(100);

export interface ProjectCostControlAuditSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  financeEnabled: boolean;
  truncated: boolean;
  overallRisk: ProjectCostControlRiskLevel;
  metrics: ProjectCostControlAuditMetrics;
  flags: ProjectCostControlAuditFlag[];
  flaggedAdvances: ProjectCostControlFlaggedAdvance[];
  flaggedMaterials: ProjectCostControlFlaggedMaterial[];
  duplicatePairs: ProjectCostControlDuplicatePair[];
  recommendedActions: ProjectCostControlRecommendedAction[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawOpenAdvanceRow {
  id: string;
  recipient_name: string;
  purpose: string;
  advance_date: Date | string;
  due_date: Date | string | null;
  amount: string;
  settled_expense_amount: string;
  returned_cash_amount: string;
  overspend_reimbursed_amount: string;
  currency: string;
  status: string;
  finance_advance_id: string | null;
  finance_advance_proposal_id: string | null;
}

interface RawAdvanceTotalsRow {
  open_count: number;
  open_amount: string;
  overdue_count: number;
  overdue_amount: string;
}

interface RawActiveMaterialRow {
  id: string;
  item_code: string | null;
  item_name: string;
  unit: string;
  issued_on: Date | string;
  quantity: string;
  returned_quantity: string;
  unit_cost: string;
  unit_cost_provisional: boolean;
  currency: string;
  source_kind: string;
  status: string;
  finance_proposal_id: string | null;
}

interface RawMaterialTotalsRow {
  active_count: number;
  net_material_cost: string;
  provisional_count: number;
  provisional_amount: string;
}

interface RawDuplicatePairRow {
  issue_id: string;
  material_item_name: string;
  material_issued_on: Date | string;
  material_quantity: string;
  material_returned_quantity: string;
  material_unit_cost: string;
  expense_id: string;
  expense_title: string;
  expense_incurred_on: Date | string;
  expense_amount: string;
  currency: string;
}

interface ResolvedPendingProposalRow {
  id: string;
  status: string;
  createdVnDate: string;
}

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

function formatMoney4(value: InstanceType<typeof Decimal>): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function formatQtyDisplay(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  if (rounded.isInteger()) return rounded.toFixed(0);
  return rounded.toFixed(6).replace(/\.?0+$/, '');
}

function formatPct1(value: InstanceType<typeof Decimal>): string {
  return value.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
}

function absDaysBetweenIsoDates(aIso: string, bIso: string): number {
  return Math.max(daysBetweenIsoDates(aIso, bIso), daysBetweenIsoDates(bIso, aIso));
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

async function loadLatestProposalsWithCreatedDate(
  trx: QueryContext['trx'],
  orgId: string,
  rootProposalIds: readonly string[],
): Promise<Map<string, ResolvedPendingProposalRow>> {
  const uniqueIds = [...new Set(rootProposalIds.map(canonicalUuid))];
  const byRoot = new Map<string, ResolvedPendingProposalRow>();
  if (uniqueIds.length === 0) return byRoot;

  // Single batched recursive CTE over ludy_kernel.proposal (RLS enforces org_id and le_scope).
  const { rows } = await sql<{
    root_id: string;
    id: string;
    status: string;
    created_vn_date: string;
  }>`
    WITH RECURSIVE chain AS (
      SELECT
        p.id AS root_id,
        p.id,
        p.status,
        p.created_at,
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
        nxt.created_at,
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
      pg_catalog.to_char((created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS created_vn_date
    FROM chain
    ORDER BY root_id, depth DESC, created_at DESC, id DESC`.execute(trx);

  for (const row of rows) {
    byRoot.set(canonicalUuid(row.root_id), {
      id: row.id,
      status: row.status,
      createdVnDate: row.created_vn_date,
    });
  }
  return byRoot;
}

function buildDeterministicRecommendedActions(
  locale: 'vi' | 'en',
  flags: readonly ProjectCostControlAuditFlag[],
  flaggedAdvances: readonly ProjectCostControlFlaggedAdvance[],
  flaggedMaterials: readonly ProjectCostControlFlaggedMaterial[],
  duplicatePairs: readonly ProjectCostControlDuplicatePair[],
  metrics: ProjectCostControlAuditMetrics,
): ProjectCostControlRecommendedAction[] {
  const actions: ProjectCostControlRecommendedAction[] = [];
  const findFlag = (code: ProjectCostControlFlagCode) => flags.find((f) => f.code === code);
  const citedAdvances = (code: ProjectCostControlFlagCode) =>
    flaggedAdvances
      .filter((a) => a.flagCodes.includes(code))
      .slice(0, 5)
      .map((a) => a.advanceId);
  const citedMaterials = (code: ProjectCostControlFlagCode) =>
    flaggedMaterials
      .filter((m) => m.flagCodes.includes(code))
      .slice(0, 5)
      .map((m) => m.issueId);

  const overdueAdv = findFlag('OVERDUE_CASH_ADVANCE');
  if (overdueAdv) {
    actions.push({
      kind: 'follow_up_overdue_advance',
      priority: 'high',
      flagCode: 'OVERDUE_CASH_ADVANCE',
      citedAdvanceIds: citedAdvances('OVERDUE_CASH_ADVANCE'),
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Follow up overdue TK 141 cash advances for receipts or cash return'
          : 'Đôn đốc hoàn ứng TK 141 quá hạn bằng chứng từ hoặc thu hồi tiền thừa',
      rationale:
        locale === 'en'
          ? `${overdueAdv.count} open cash advances are past due or older than ${PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS} days without full settlement.`
          : `Có ${overdueAdv.count} khoản tạm ứng đang mở đã quá hạn hoặc quá ${PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS} ngày chưa hoàn ứng đầy đủ.`,
    });
  }

  const erosionFlag = findFlag('ADVANCE_EXPOSURE_MARGIN_EROSION');
  if (erosionFlag) {
    actions.push({
      kind: 'review_advance_margin_exposure',
      priority: 'high',
      flagCode: 'ADVANCE_EXPOSURE_MARGIN_EROSION',
      citedAdvanceIds: flaggedAdvances.slice(0, 5).map((a) => a.advanceId),
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Review hidden budget overrun from unsettled cash advance exposure'
          : 'Rà soát nguy cơ vượt ngân sách tiềm ẩn từ số dư tạm ứng chưa quyết toán',
      rationale:
        locale === 'en'
          ? `Actual project cost plus ${metrics.openAdvanceCount} open cash advances exceeds the configured project budget before receipts settle.`
          : `Tổng chi phí thực tế cộng ${metrics.openAdvanceCount} khoản tạm ứng chưa hoàn ứng đã vượt ngân sách dự án ngay cả trước khi chứng từ về đủ.`,
    });
  } else if (metrics.projectedExposureOverBudgetAmount !== null) {
    actions.push({
      kind: 'review_advance_margin_exposure',
      priority: 'high',
      flagCode: null,
      citedAdvanceIds: [],
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Review project budget overrun before approving new advances or material draws'
          : 'Rà soát mức vượt ngân sách dự án trước khi duyệt thêm tạm ứng hoặc xuất vật tư',
      rationale:
        locale === 'en'
          ? 'Total actual cost (labor, expenses, and materials) already exceeds the configured project budget.'
          : 'Tổng chi phí thực tế (nhân công, chi phí trực tiếp và vật tư) hiện đã vượt ngân sách dự án.',
    });
  }

  const matOverrun = findFlag('MATERIAL_BUDGET_OVERRUN');
  if (matOverrun) {
    actions.push({
      kind: 'review_material_budget_overrun',
      priority: matOverrun.severity === 'critical' ? 'high' : 'medium',
      flagCode: 'MATERIAL_BUDGET_OVERRUN',
      citedAdvanceIds: [],
      citedMaterialIssueIds: flaggedMaterials.slice(0, 5).map((m) => m.issueId),
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Audit material consumption against project budget cap'
          : 'Kiểm soát định mức xuất vật tư so với ngân sách dự án',
      rationale:
        locale === 'en'
          ? 'Net material consumption pushes total project burn into warning or overrun territory, or exceeds 60% of the budget.'
          : 'Chi phí vật tư ròng đang đẩy mức tiêu thụ ngân sách vào vùng cảnh báo hoặc vượt định mức, hoặc chiếm trên 60% ngân sách.',
    });
  }

  const dupFlag = findFlag('POTENTIAL_MATERIAL_EXPENSE_DUPLICATE');
  if (dupFlag) {
    actions.push({
      kind: 'check_material_expense_duplicate',
      priority: 'medium',
      flagCode: 'POTENTIAL_MATERIAL_EXPENSE_DUPLICATE',
      citedAdvanceIds: [],
      citedMaterialIssueIds: duplicatePairs.slice(0, 5).map((d) => d.issueId),
      citedExpenseIds: duplicatePairs.slice(0, 5).map((d) => d.expenseId),
      label:
        locale === 'en'
          ? 'Verify potential duplicate entries between material issues and direct expenses'
          : 'Đối chiếu khả năng ghi trùng giữa phiếu xuất vật tư và chi phí trực tiếp',
      rationale:
        locale === 'en'
          ? `${dupFlag.count} material-issue and direct-expense pairs match within ${PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS} days and ${PROJECT_COST_CONTROL_DUPLICATE_AMOUNT_TOLERANCE_PCT}% amount.`
          : `Phát hiện ${dupFlag.count} cặp xuất vật tư và chi phí trực tiếp trùng ngày trong vòng ${PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS} ngày và lệch số tiền không quá ${PROJECT_COST_CONTROL_DUPLICATE_AMOUNT_TOLERANCE_PCT}%.`,
    });
  }

  const provisionalFlag = findFlag('PROVISIONAL_MATERIAL_COST');
  if (provisionalFlag) {
    actions.push({
      kind: 'reconcile_provisional_materials',
      priority: 'medium',
      flagCode: 'PROVISIONAL_MATERIAL_COST',
      citedAdvanceIds: [],
      citedMaterialIssueIds: citedMaterials('PROVISIONAL_MATERIAL_COST'),
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Confirm final unit cost for provisional or zero-cost material issues'
          : 'Cập nhật đơn giá chính thức cho các phiếu xuất vật tư tạm tính hoặc đơn giá 0',
      rationale:
        locale === 'en'
          ? `${provisionalFlag.count} active material issues still carry provisional or zero unit cost, which may understate true project cost.`
          : `Có ${provisionalFlag.count} phiếu xuất vật tư đang mở vẫn dùng đơn giá tạm tính hoặc bằng 0 nên chi phí thực tế có thể đang bị thiếu.`,
    });
  }

  const unlinkedFlag = findFlag('UNLINKED_FINANCE_ADVANCE');
  if (unlinkedFlag) {
    actions.push({
      kind: 'bridge_advance_to_finance',
      priority: 'medium',
      flagCode: 'UNLINKED_FINANCE_ADVANCE',
      citedAdvanceIds: citedAdvances('UNLINKED_FINANCE_ADVANCE'),
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Link, propose, or reset rejected Finance TK 141 bridges for open advances'
          : 'Liên kết, gửi đề xuất hoặc gỡ liên kết bị từ chối cho tạm ứng TK 141',
      rationale:
        locale === 'en'
          ? `${unlinkedFlag.count} open project advances lack an active Finance TK 141 link; reset any rejected/failed link before re-proposing or linking.`
          : `Có ${unlinkedFlag.count} khoản tạm ứng đang mở chưa có liên kết TK 141 hợp lệ; hãy gỡ liên kết bị từ chối/lỗi trước khi gửi lại hoặc nối chứng từ.`,
    });
  }

  const pendingPropFlag = findFlag('PENDING_FINANCE_PROPOSAL');
  if (pendingPropFlag) {
    actions.push({
      kind: 'follow_up_pending_proposal',
      priority: 'medium',
      flagCode: 'PENDING_FINANCE_PROPOSAL',
      citedAdvanceIds: citedAdvances('PENDING_FINANCE_PROPOSAL'),
      citedMaterialIssueIds: citedMaterials('PENDING_FINANCE_PROPOSAL'),
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Follow up stale Finance proposals pending approval'
          : 'Đôn đốc phê duyệt các đề xuất Tài chính đang chờ quá hạn',
      rationale:
        locale === 'en'
          ? `${pendingPropFlag.count} linked Finance proposals have been waiting for approval for more than ${PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS} days.`
          : `Có ${pendingPropFlag.count} đề xuất Tài chính liên kết với tạm ứng hoặc vật tư đã chờ duyệt quá ${PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS} ngày.`,
    });
  }

  if (actions.length === 0) {
    actions.push({
      kind: 'keep_monitoring',
      priority: 'low',
      flagCode: null,
      citedAdvanceIds: [],
      citedMaterialIssueIds: [],
      citedExpenseIds: [],
      label:
        locale === 'en'
          ? 'Continue monthly cash advance and material cost reviews'
          : 'Tiếp tục duy trì kiểm soát tạm ứng và vật tư định kỳ',
      rationale:
        locale === 'en'
          ? 'No overdue advances, provisional material unit costs, budget exposure overruns, or duplicate material expenses were detected.'
          : 'Chưa phát hiện tạm ứng quá hạn, đơn giá vật tư tạm tính, vượt ngưỡng ngân sách hay chi phí vật tư trùng lặp.',
    });
  }

  return actions;
}

export const projectCostControlAuditSource = defineQuery({
  name: 'projects.cost_control.audit_source',
  input: zProjectCostControlAuditInput,
  access: READERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectCostControlAuditSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const currency = project.budget_currency as ProjectBudgetCurrency;

    const [
      marginSummary,
      vyAccess,
      aiMeta,
      financeEnabled,
      advanceTotalsResult,
      openAdvancesResult,
      materialTotalsResult,
      activeMaterialsResult,
      duplicatePairsResult,
    ] = await Promise.all([
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      isFinanceActive(ctx),
      sql<RawAdvanceTotalsRow>`
        SELECT
          pg_catalog.count(*)::int AS open_count,
          COALESCE(
            pg_catalog.sum(
              GREATEST(
                0::numeric,
                pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
              )
            ),
            0
          )::text AS open_amount,
          pg_catalog.count(*) FILTER (
            WHERE GREATEST(
              0::numeric,
              pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
            ) > 0
            AND (
              (pca.due_date IS NOT NULL AND pca.due_date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
              OR ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - pca.advance_date) > ${PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS}
            )
          )::int AS overdue_count,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN GREATEST(
                  0::numeric,
                  pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
                ) > 0
                AND (
                  (pca.due_date IS NOT NULL AND pca.due_date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
                  OR ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - pca.advance_date) > ${PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS}
                )
                THEN GREATEST(
                  0::numeric,
                  pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
                )
                ELSE 0
              END
            ),
            0
          )::text AS overdue_amount
        FROM ludy_projects.project_cash_advance pca
        WHERE pca.org_id = ${ctx.orgId}::uuid
          AND pca.project_id = ${project.id}::uuid
          AND pca.currency = ${currency}
          AND pca.status IN ('open', 'partially_settled')`.execute(ctx.trx),
      sql<RawOpenAdvanceRow>`
        SELECT
          pca.id,
          pca.recipient_name,
          pca.purpose,
          pca.advance_date::text AS advance_date,
          pca.due_date::text AS due_date,
          pca.amount::text AS amount,
          pca.settled_expense_amount::text AS settled_expense_amount,
          pca.returned_cash_amount::text AS returned_cash_amount,
          pca.overspend_reimbursed_amount::text AS overspend_reimbursed_amount,
          pca.currency,
          pca.status,
          pca.finance_advance_id,
          pca.finance_advance_proposal_id
        FROM ludy_projects.project_cash_advance pca
        WHERE pca.org_id = ${ctx.orgId}::uuid
          AND pca.project_id = ${project.id}::uuid
          AND pca.currency = ${currency}
          AND pca.status IN ('open', 'partially_settled')
        ORDER BY
          CASE
            WHEN pca.due_date IS NOT NULL AND pca.due_date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN 0
            ELSE 1
          END ASC,
          pca.advance_date ASC,
          pca.created_at ASC,
          pca.id ASC
        LIMIT ${PROJECT_COST_CONTROL_MAX_SCAN_ROWS}`.execute(ctx.trx),
      sql<RawMaterialTotalsRow>`
        SELECT
          pg_catalog.count(*) FILTER (
            WHERE pmi.status IN ('issued', 'partially_returned')
              AND (pmi.quantity - pmi.returned_quantity) > 0
          )::int AS active_count,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN pmi.status <> 'voided'
                THEN pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
                ELSE 0
              END
            ),
            0
          )::text AS net_material_cost,
          pg_catalog.count(*) FILTER (
            WHERE pmi.status IN ('issued', 'partially_returned')
              AND (pmi.quantity - pmi.returned_quantity) > 0
              AND (pmi.unit_cost_provisional IS TRUE OR pmi.unit_cost <= 0)
          )::int AS provisional_count,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN pmi.status IN ('issued', 'partially_returned')
                 AND (pmi.quantity - pmi.returned_quantity) > 0
                 AND (pmi.unit_cost_provisional IS TRUE OR pmi.unit_cost <= 0)
                THEN pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
                ELSE 0
              END
            ),
            0
          )::text AS provisional_amount
        FROM ludy_projects.project_material_issue pmi
        WHERE pmi.org_id = ${ctx.orgId}::uuid
          AND pmi.project_id = ${project.id}::uuid
          AND pmi.currency = ${currency}`.execute(ctx.trx),
      sql<RawActiveMaterialRow>`
        SELECT
          pmi.id,
          pmi.item_code,
          pmi.item_name,
          pmi.unit,
          pmi.issued_on::text AS issued_on,
          pmi.quantity::text AS quantity,
          pmi.returned_quantity::text AS returned_quantity,
          pmi.unit_cost::text AS unit_cost,
          pmi.unit_cost_provisional,
          pmi.currency,
          pmi.source_kind,
          pmi.status,
          pmi.finance_proposal_id
        FROM ludy_projects.project_material_issue pmi
        WHERE pmi.org_id = ${ctx.orgId}::uuid
          AND pmi.project_id = ${project.id}::uuid
          AND pmi.currency = ${currency}
          AND pmi.status IN ('issued', 'partially_returned')
          AND (pmi.quantity - pmi.returned_quantity) > 0
        ORDER BY pmi.issued_on ASC, pmi.created_at ASC, pmi.id ASC
        LIMIT ${PROJECT_COST_CONTROL_MAX_SCAN_ROWS}`.execute(ctx.trx),
      sql<RawDuplicatePairRow>`
        SELECT
          pmi.id AS issue_id,
          pmi.item_name AS material_item_name,
          pmi.issued_on::text AS material_issued_on,
          pmi.quantity::text AS material_quantity,
          pmi.returned_quantity::text AS material_returned_quantity,
          pmi.unit_cost::text AS material_unit_cost,
          pe.id AS expense_id,
          pe.title AS expense_title,
          pe.incurred_on::text AS expense_incurred_on,
          pe.amount::text AS expense_amount,
          pmi.currency
        FROM ludy_projects.project_material_issue pmi
        JOIN ludy_projects.project_expense pe
          ON pe.org_id = pmi.org_id
         AND pe.project_id = pmi.project_id
         AND pe.currency = pmi.currency
        WHERE pmi.org_id = ${ctx.orgId}::uuid
          AND pmi.project_id = ${project.id}::uuid
          AND pmi.currency = ${currency}
          AND pmi.status IN ('issued', 'partially_returned')
          AND (pmi.quantity - pmi.returned_quantity) > 0
          AND pmi.unit_cost > 0
          AND pg_catalog.abs(pmi.issued_on - pe.incurred_on) <= ${PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS}
          AND pg_catalog.abs(
            pg_catalog.round((pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4) - pe.amount
          ) <= (
            GREATEST(
              pg_catalog.round((pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4),
              pe.amount
            ) * 0.01
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.project_cash_advance_settlement s
            WHERE s.org_id = pe.org_id
              AND s.expense_id = pe.id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.project_work_order wo
            WHERE wo.org_id = pe.org_id
              AND wo.expense_id = pe.id
          )
        ORDER BY
          pg_catalog.abs(pmi.issued_on - pe.incurred_on) ASC,
          pg_catalog.abs(
            pg_catalog.round((pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4) - pe.amount
          ) ASC,
          pmi.id ASC,
          pe.id ASC
        LIMIT ${PROJECT_COST_CONTROL_DUPLICATE_PAIR_LIMIT + 1}`.execute(ctx.trx),
    ]);

    const asOfDate = aiMeta.todayVn;
    const advTotals = advanceTotalsResult.rows[0];
    const openAdvanceCount = Number(advTotals?.open_count ?? 0);
    const openAdvanceDec = money(advTotals?.open_amount ?? '0');
    const exactOverdueAdvanceCount = Number(advTotals?.overdue_count ?? 0);
    const exactOverdueAdvanceDec = money(advTotals?.overdue_amount ?? '0');

    const matTotals = materialTotalsResult.rows[0];
    const activeMaterialIssueCount = Number(matTotals?.active_count ?? 0);
    const directMaterialCostDec = money(matTotals?.net_material_cost ?? '0');
    const provisionalMaterialCountTotal = Number(matTotals?.provisional_count ?? 0);
    const provisionalMaterialAmountTotal = money(matTotals?.provisional_amount ?? '0');

    const scannedAdvances = openAdvancesResult.rows;
    const scannedMaterials = activeMaterialsResult.rows;
    const rawDuplicateRows = duplicatePairsResult.rows;
    const duplicatesTruncated = rawDuplicateRows.length > PROJECT_COST_CONTROL_DUPLICATE_PAIR_LIMIT;
    const boundedDuplicateRows = rawDuplicateRows.slice(0, PROJECT_COST_CONTROL_DUPLICATE_PAIR_LIMIT);
    const truncated =
      openAdvanceCount > scannedAdvances.length ||
      activeMaterialIssueCount > scannedMaterials.length ||
      duplicatesTruncated;

    // Collect proposal root IDs from both advances and active material issues in one batched CTE.
    const proposalRootIds: string[] = [];
    for (const adv of scannedAdvances) {
      if (adv.finance_advance_proposal_id) {
        proposalRootIds.push(adv.finance_advance_proposal_id);
      }
    }
    for (const mat of scannedMaterials) {
      if (mat.finance_proposal_id) {
        proposalRootIds.push(mat.finance_proposal_id);
      }
    }
    const proposalsByRoot = await loadLatestProposalsWithCreatedDate(
      ctx.trx,
      ctx.orgId,
      proposalRootIds,
    );

    // 1 & 2. Evaluate open cash advances for OVERDUE_CASH_ADVANCE, UNLINKED_FINANCE_ADVANCE, PENDING_FINANCE_PROPOSAL.
    let overdueAdvanceCount = 0;
    let overdueAdvanceAmount = ZERO;
    let unlinkedFinanceAdvanceCount = 0;
    let unlinkedFinanceAdvanceAmount = ZERO;
    let pendingFinanceProposalCount = 0;

    const flaggedAdvanceCandidates: Array<{
      item: ProjectCostControlFlaggedAdvance;
      openDec: InstanceType<typeof Decimal>;
      score: number;
    }> = [];

    for (const row of scannedAdvances) {
      const openDec = computeAdvanceOpenRemaining(row);
      if (openDec.lessThanOrEqualTo(ZERO)) continue;

      const advanceDate = toDateString(row.advance_date);
      const dueDate = row.due_date !== null ? toDateString(row.due_date) : null;
      const daysSinceAdvance = daysBetweenIsoDates(advanceDate, asOfDate);
      const daysPastDue = dueDate !== null && dueDate < asOfDate
        ? daysBetweenIsoDates(dueDate, asOfDate)
        : 0;

      const isOverdue =
        daysPastDue > 0 || daysSinceAdvance > PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS;

      const latestProp = row.finance_advance_proposal_id
        ? proposalsByRoot.get(canonicalUuid(row.finance_advance_proposal_id))
        : undefined;
      const proposalFailedOrRejected =
        latestProp !== undefined &&
        (latestProp.status === 'rejected' ||
          latestProp.status === 'cancelled' ||
          latestProp.status === 'failed' ||
          (latestProp.status === 'expired' && row.finance_advance_id === null));
      const hasFinanceLink =
        !proposalFailedOrRejected &&
        (row.finance_advance_id !== null || row.finance_advance_proposal_id !== null);
      const isUnlinkedFinance = financeEnabled && !hasFinanceLink;

      let pendingProposalDays: number | null = null;
      let isPendingProposalStale = false;
      if (latestProp && latestProp.status === 'pending') {
        const ageDays = daysBetweenIsoDates(latestProp.createdVnDate, asOfDate);
        pendingProposalDays = ageDays;
        if (ageDays > PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS) {
          isPendingProposalStale = true;
        }
      }

      const itemFlags: ProjectCostControlFlagCode[] = [];
      let score = 0;
      if (isOverdue) {
        overdueAdvanceCount += 1;
        overdueAdvanceAmount = overdueAdvanceAmount.plus(openDec);
        itemFlags.push('OVERDUE_CASH_ADVANCE');
        score += 100;
      }
      if (isPendingProposalStale) {
        pendingFinanceProposalCount += 1;
        itemFlags.push('PENDING_FINANCE_PROPOSAL');
        score += 60;
      }
      if (isUnlinkedFinance) {
        unlinkedFinanceAdvanceCount += 1;
        unlinkedFinanceAdvanceAmount = unlinkedFinanceAdvanceAmount.plus(openDec);
        itemFlags.push('UNLINKED_FINANCE_ADVANCE');
        score += 40;
      }

      if (itemFlags.length > 0) {
        flaggedAdvanceCandidates.push({
          item: {
            advanceId: row.id,
            recipientName: row.recipient_name,
            purpose: row.purpose,
            advanceDate,
            dueDate,
            daysSinceAdvance,
            daysPastDue,
            openRemainingAmount: formatMoney4(openDec),
            currency: row.currency as ProjectBudgetCurrency,
            status: row.status as 'open' | 'partially_settled',
            hasFinanceLink,
            pendingProposalDays,
            flagCodes: itemFlags,
          },
          openDec,
          score,
        });
      }
    }

    flaggedAdvanceCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.item.daysPastDue !== a.item.daysPastDue) return b.item.daysPastDue - a.item.daysPastDue;
      if (b.item.daysSinceAdvance !== a.item.daysSinceAdvance) {
        return b.item.daysSinceAdvance - a.item.daysSinceAdvance;
      }
      const amtCmp = b.openDec.comparedTo(a.openDec);
      if (amtCmp !== 0) return amtCmp;
      return a.item.advanceId.localeCompare(b.item.advanceId);
    });
    const flaggedAdvances = flaggedAdvanceCandidates
      .slice(0, PROJECT_COST_CONTROL_FLAGGED_MAX)
      .map((entry) => entry.item);

    // 4. Evaluate active material issues for PROVISIONAL_MATERIAL_COST and PENDING_FINANCE_PROPOSAL.
    const flaggedMaterialCandidates: Array<{
      item: ProjectCostControlFlaggedMaterial;
      netCostDec: InstanceType<typeof Decimal>;
      score: number;
    }> = [];

    for (const row of scannedMaterials) {
      const qtyDec = new Decimal(row.quantity);
      const retDec = new Decimal(row.returned_quantity);
      const netQtyDec = qtyDec.minus(retDec);
      if (netQtyDec.lessThanOrEqualTo(ZERO)) continue;

      const unitCostDec = money(row.unit_cost);
      const netCostDec = netQtyDec.mul(unitCostDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const isProvisional = row.unit_cost_provisional || unitCostDec.lessThanOrEqualTo(ZERO);

      const latestProp = row.finance_proposal_id
        ? proposalsByRoot.get(canonicalUuid(row.finance_proposal_id))
        : undefined;
      let pendingProposalDays: number | null = null;
      let isPendingProposalStale = false;
      if (latestProp && latestProp.status === 'pending') {
        const ageDays = daysBetweenIsoDates(latestProp.createdVnDate, asOfDate);
        pendingProposalDays = ageDays;
        if (ageDays > PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS) {
          isPendingProposalStale = true;
        }
      }

      const itemFlags: ProjectCostControlFlagCode[] = [];
      let score = 0;
      if (isProvisional) {
        itemFlags.push('PROVISIONAL_MATERIAL_COST');
        score += 70;
      }
      if (isPendingProposalStale) {
        pendingFinanceProposalCount += 1;
        itemFlags.push('PENDING_FINANCE_PROPOSAL');
        score += 50;
      }

      if (itemFlags.length > 0) {
        flaggedMaterialCandidates.push({
          item: {
            issueId: row.id,
            itemCode: row.item_code,
            itemName: row.item_name,
            issuedOn: toDateString(row.issued_on),
            netQuantity: formatQtyDisplay(netQtyDec),
            unit: row.unit,
            unitCost: formatMoney4(unitCostDec),
            netCostAmount: formatMoney4(netCostDec),
            currency: row.currency as ProjectBudgetCurrency,
            sourceKind: row.source_kind as 'manual' | 'finance_stock',
            unitCostProvisional: isProvisional,
            pendingProposalDays,
            flagCodes: itemFlags,
          },
          netCostDec,
          score,
        });
      }
    }

    flaggedMaterialCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const amtCmp = b.netCostDec.comparedTo(a.netCostDec);
      if (amtCmp !== 0) return amtCmp;
      return a.item.issueId.localeCompare(b.item.issueId);
    });
    const flaggedMaterials = flaggedMaterialCandidates
      .slice(0, PROJECT_COST_CONTROL_FLAGGED_MAX)
      .map((entry) => entry.item);

    // 6. Re-verify potential material-vs-expense duplicates strictly via decimal.js.
    const duplicatePairs: ProjectCostControlDuplicatePair[] = [];
    for (const row of boundedDuplicateRows) {
      const matIssuedOn = toDateString(row.material_issued_on);
      const expIncurredOn = toDateString(row.expense_incurred_on);
      const dateDiffDays = absDaysBetweenIsoDates(matIssuedOn, expIncurredOn);
      if (dateDiffDays > PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS) continue;

      const netQtyDec = new Decimal(row.material_quantity).minus(
        new Decimal(row.material_returned_quantity),
      );
      const unitCostDec = money(row.material_unit_cost);
      if (netQtyDec.lessThanOrEqualTo(ZERO) || unitCostDec.lessThanOrEqualTo(ZERO)) continue;

      const matNetCostDec = netQtyDec.mul(unitCostDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const expAmtDec = money(row.expense_amount);
      if (matNetCostDec.lessThanOrEqualTo(ZERO) || expAmtDec.lessThanOrEqualTo(ZERO)) continue;

      const absDiff = matNetCostDec.minus(expAmtDec).abs();
      const baseAmt = Decimal.max(matNetCostDec, expAmtDec);
      if (absDiff.greaterThan(baseAmt.mul(DUPLICATE_TOLERANCE_RATIO))) continue;

      const amountDiffPct = absDiff.div(baseAmt).mul(HUNDRED);
      duplicatePairs.push({
        issueId: row.issue_id,
        materialItemName: row.material_item_name,
        materialIssuedOn: matIssuedOn,
        materialNetCostAmount: formatMoney4(matNetCostDec),
        expenseId: row.expense_id,
        expenseTitle: row.expense_title,
        expenseIncurredOn: expIncurredOn,
        expenseAmount: formatMoney4(expAmtDec),
        currency: row.currency as ProjectBudgetCurrency,
        dateDiffDays,
        amountDiffPct: formatPct1(amountDiffPct),
      });
    }

    // 3 & 5. Compute unified actual cost + advance exposure + material budget overrun via decimal.js.
    // Works identically before AND after Slice 2 (#11386) wires materialCostAmount into loadProjectMarginSummary.
    const laborCostDec = money(marginSummary.laborCostAmount);
    const expenseTotalDec = money(marginSummary.expenseTotalAmount);
    const marginSummaryMatDec = money(marginSummary.materialCostAmount ?? '0');
    const effectiveMaterialCostDec = Decimal.max(marginSummaryMatDec, directMaterialCostDec);
    const effectiveTotalActualCostDec = laborCostDec
      .plus(expenseTotalDec)
      .plus(effectiveMaterialCostDec);
    const projectedExposureCostDec = effectiveTotalActualCostDec.plus(openAdvanceDec);

    const budgetDec =
      project.budget_amount !== null && money(project.budget_amount).greaterThan(ZERO)
        ? money(project.budget_amount)
        : null;

    const projectedExposureOverBudgetDec =
      budgetDec !== null && projectedExposureCostDec.greaterThan(budgetDec)
        ? projectedExposureCostDec.minus(budgetDec)
        : null;

    const effectiveBudgetUsedPctDec =
      budgetDec !== null
        ? effectiveTotalActualCostDec.div(budgetDec).mul(HUNDRED)
        : null;

    const materialShareOfBudgetPctDec =
      budgetDec !== null
        ? effectiveMaterialCostDec.div(budgetDec).mul(HUNDRED)
        : null;

    const finalOverdueAdvanceCount = Math.max(exactOverdueAdvanceCount, overdueAdvanceCount);
    const finalOverdueAdvanceAmount = Decimal.max(exactOverdueAdvanceDec, overdueAdvanceAmount);

    // Assemble deterministic flags in priority order.
    const flags: ProjectCostControlAuditFlag[] = [];

    if (finalOverdueAdvanceCount > 0) {
      flags.push({
        code: 'OVERDUE_CASH_ADVANCE',
        severity: 'critical',
        count: finalOverdueAdvanceCount,
        amount: formatMoney4(finalOverdueAdvanceAmount),
      });
    }

    if (
      openAdvanceDec.greaterThan(ZERO) &&
      projectedExposureOverBudgetDec !== null
    ) {
      flags.push({
        code: 'ADVANCE_EXPOSURE_MARGIN_EROSION',
        severity: 'critical',
        count: openAdvanceCount,
        amount: formatMoney4(projectedExposureOverBudgetDec),
      });
    }

    const burnWithoutMaterialsPctDec =
      budgetDec !== null
        ? laborCostDec.plus(expenseTotalDec).div(budgetDec).mul(HUNDRED)
        : null;

    const materialCrossesOver100 =
      effectiveMaterialCostDec.greaterThan(ZERO) &&
      effectiveBudgetUsedPctDec !== null &&
      burnWithoutMaterialsPctDec !== null &&
      effectiveBudgetUsedPctDec.greaterThanOrEqualTo(BUDGET_OVER_PCT) &&
      burnWithoutMaterialsPctDec.lessThan(BUDGET_OVER_PCT);
    const materialCrossesWarn80 =
      effectiveMaterialCostDec.greaterThan(ZERO) &&
      effectiveBudgetUsedPctDec !== null &&
      burnWithoutMaterialsPctDec !== null &&
      effectiveBudgetUsedPctDec.greaterThanOrEqualTo(BUDGET_WARN_PCT) &&
      burnWithoutMaterialsPctDec.lessThan(BUDGET_WARN_PCT);
    const materialShareOverLimit =
      effectiveMaterialCostDec.greaterThan(ZERO) &&
      materialShareOfBudgetPctDec !== null &&
      materialShareOfBudgetPctDec.greaterThan(MATERIAL_BUDGET_SHARE_THRESHOLD);

    if (materialCrossesOver100 || materialCrossesWarn80 || materialShareOverLimit) {
      const isOver100 =
        materialCrossesOver100 ||
        (materialShareOverLimit &&
          effectiveBudgetUsedPctDec !== null &&
          effectiveBudgetUsedPctDec.greaterThanOrEqualTo(BUDGET_OVER_PCT));
      flags.push({
        code: 'MATERIAL_BUDGET_OVERRUN',
        severity: isOver100 ? 'critical' : 'warn',
        count: activeMaterialIssueCount > 0 ? activeMaterialIssueCount : 1,
        amount: formatMoney4(effectiveMaterialCostDec),
      });
    }

    if (provisionalMaterialCountTotal > 0) {
      flags.push({
        code: 'PROVISIONAL_MATERIAL_COST',
        severity: 'warn',
        count: provisionalMaterialCountTotal,
        amount: formatMoney4(provisionalMaterialAmountTotal),
      });
    }

    if (duplicatePairs.length > 0) {
      flags.push({
        code: 'POTENTIAL_MATERIAL_EXPENSE_DUPLICATE',
        severity: 'warn',
        count: duplicatePairs.length,
        amount: null,
      });
    }

    if (unlinkedFinanceAdvanceCount > 0) {
      flags.push({
        code: 'UNLINKED_FINANCE_ADVANCE',
        severity: 'warn',
        count: unlinkedFinanceAdvanceCount,
        amount: formatMoney4(unlinkedFinanceAdvanceAmount),
      });
    }

    if (pendingFinanceProposalCount > 0) {
      flags.push({
        code: 'PENDING_FINANCE_PROPOSAL',
        severity: 'warn',
        count: pendingFinanceProposalCount,
        amount: null,
      });
    }

    const overallRisk: ProjectCostControlRiskLevel =
      flags.some((f) => f.severity === 'critical') || projectedExposureOverBudgetDec !== null
        ? 'critical'
        : flags.some((f) => f.severity === 'warn')
          ? 'warn'
          : 'healthy';

    const metrics: ProjectCostControlAuditMetrics = {
      currency,
      budgetAmount: budgetDec !== null ? formatMoney4(budgetDec) : null,
      laborCostAmount: formatMoney4(laborCostDec),
      expenseTotalAmount: formatMoney4(expenseTotalDec),
      materialCostAmount: formatMoney4(effectiveMaterialCostDec),
      totalActualCostAmount: formatMoney4(effectiveTotalActualCostDec),
      openAdvanceCount,
      openAdvanceAmount: formatMoney4(openAdvanceDec),
      projectedExposureCostAmount: formatMoney4(projectedExposureCostDec),
      projectedExposureOverBudgetAmount:
        projectedExposureOverBudgetDec !== null
          ? formatMoney4(projectedExposureOverBudgetDec)
          : null,
      overdueAdvanceCount: finalOverdueAdvanceCount,
      overdueAdvanceAmount: formatMoney4(finalOverdueAdvanceAmount),
      unlinkedFinanceAdvanceCount,
      unlinkedFinanceAdvanceAmount: formatMoney4(unlinkedFinanceAdvanceAmount),
      pendingFinanceProposalCount,
      activeMaterialIssueCount,
      provisionalMaterialCount: provisionalMaterialCountTotal,
      provisionalMaterialAmount: formatMoney4(provisionalMaterialAmountTotal),
      materialShareOfBudgetPct:
        materialShareOfBudgetPctDec !== null ? formatPct1(materialShareOfBudgetPctDec) : null,
      effectiveBudgetUsedPct:
        effectiveBudgetUsedPctDec !== null ? formatPct1(effectiveBudgetUsedPctDec) : null,
      potentialDuplicateCount: duplicatePairs.length,
    };

    const recommendedActions = buildDeterministicRecommendedActions(
      locale,
      flags,
      flaggedAdvances,
      flaggedMaterials,
      duplicatePairs,
      metrics,
    );

    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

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
      flaggedAdvances,
      flaggedMaterials,
      duplicatePairs,
      recommendedActions,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectCostControlAuditQueries = [projectCostControlAuditSource] as const;
