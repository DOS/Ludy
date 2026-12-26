// SPDX-License-Identifier: AGPL-3.0-only
// What needs the member in Projects today, for Home's "Hôm nay cần bạn" (#2596, docs/plan/projects.md §5.1).
// One read, projects.today: no write, no model call, and only what the caller can open, since every table it
// reads keeps its tenant and legal-entity scope policy in PostgreSQL.
//
// Titles are message keys with numeric params only (today.items.projects.*), never rendered prose and never any
// free text (no task title, project name or person's name), so nothing a user wrote reaches Vy's Home prompt.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  TODAY_ITEMS_MAX,
  vietnamToday,
  weekdayOf,
  zTodayItems,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectExpenseVoucherHandoffStatus,
  type ProjectHealthStatus,
  type ProjectMarginStatus,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectRetainerBurnStatus,
  type ProjectRetainerCadence,
  type ProjectRetainerRenewalStatus,
  type ProjectRetainerRolloverMode,
  type ProjectTimeApprovalStatus,
  type TodayItem,
  type TodayTitle,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeProjectBudgetSummaryFromTotals,
  computeProjectMarginSummaryFromTotals,
  effectiveProjectBudgetBurnFloorInt,
  money,
} from '@ludy/l10n-vn';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { fetchHrOkrAlignment, hrModuleAvailable } from './okr-bridge.ts';
import { loadPortfolioProfitabilityData } from './profitability.ts';
import { loadActiveRetainerHealthBatch } from './retainer.ts';
import { canManageProject } from './shared.ts';

/**
 * Canonical set of manager-only Projects Today alert keys (financial, margin, budget, retainer,
 * OKR, billing, and approval signals). Non-managing members and viewers must never receive these keys.
 */
export const MANAGER_ONLY_PROJECT_TODAY_KEYS: ReadonlySet<string> = new Set([
  'projects.budgetWarning',
  'projects.budgetExceeded',
  'projects.costBudgetWarning',
  'projects.costBudgetExceeded',
  'projects.marginNegative',
  'projects.marginThin',
  'projects.okrSlippingProjects',
  'projects.milestonePendingAcceptance',
  'projects.milestoneBillingOverdue',
  'projects.retainerHoursCapOver',
  'projects.retainerHoursCapWarning',
  'projects.retainerRenewalDue',
  'projects.expensesMissingVoucher',
  'projects.expensesUnbilledPassthrough',
  'projects.timesheetPendingApproval',
  'projects.timeUnbilledStale',
  'projects.changeOrdersPendingClient',
  'projects.esignUnsignedOverdue',
  'projects.portalCsatRecoveryNeeded',
  'projects.retentionReleaseDueSoon',
  'projects.warrantyExpiringSoon',
  'projects.warrantyDefectSlaBreach',
]);

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY_MS = 86_400_000;
const PROJECT_TODAY_ROW_LIMIT = 500;
const PROJECT_TODAY_BUDGET_LIMIT = 200;
const PROJECT_TODAY_OKR_LIMIT = 200;
const PROJECT_TODAY_MILESTONE_BILLING_LIMIT = 500;
const PROJECT_TODAY_RETAINER_LIMIT = 200;
const PROJECT_TODAY_EXPENSE_ALERT_LIMIT = 500;
const PROJECT_TODAY_PORTAL_DOC_LIMIT = 500;
const PROJECT_TODAY_TIMESHEET_LIMIT = 200;
const PROJECT_TODAY_CHANGE_ORDER_LIMIT = 200;
const PROJECT_TODAY_ESIGN_LINK_LIMIT = 200;
const PROJECT_TODAY_PORTAL_CSAT_LIMIT = 200;
const PROJECT_TODAY_WARRANTY_LIMIT = 200;
const PROJECT_TODAY_SNAG_SLA_LIMIT = 200;
const ACCEPTED_UNBILLED_STALE_DAYS = 7;
export const EXPENSE_MISSING_VOUCHER_STALE_DAYS = 7;
export const TIMESHEET_PENDING_APPROVAL_STALE_DAYS = 3;
export const TIME_UNBILLED_STALE_DAYS = 7;
export const CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS = 3;
export const ESIGN_UNSIGNED_OVERDUE_DAYS = 3;
export const RETENTION_RELEASE_DUE_SOON_DAYS = 14;
export const WARRANTY_EXPIRING_SOON_DAYS = 30;
const TODAY_AMOUNT_RE = /^-?\d{1,16}(\.\d{1,8})?$/;
export const STUCK_WAITING_DAYS = 3;


export interface ProjectTodayPortalCsatRow {
  ratingId: string;
  projectId: string;
  ownerUserId: string | null;
  rating: number;
  recoveryStatus: string;
}

export interface ProjectTodayWarrantyRow {
  warrantyId: string;
  projectId: string;
  ownerUserId: string | null;
  status: string;
  warrantyEndOn: string;
  retentionAmount: string;
  retentionCurrency: ProjectBudgetCurrency;
  retentionStatus: string;
  retentionReleaseDueOn: string | null;
}

export interface ProjectTodaySnagSlaRow {
  snagId: string;
  projectId: string;
  ownerUserId: string | null;
  status: string;
  slaDueAt: Date | string | null;
}

export interface ProjectTodayTimesheetRow {
  entryId: string;
  projectId: string;
  ownerUserId: string | null;
  userId: string | null;
  approvalStatus: ProjectTimeApprovalStatus;
  startedAt: Date | string;
  submittedAt: Date | string | null;
  approvedAt: Date | string | null;
  billable: boolean;
  billedAt: Date | string | null;
  financeDraftId: string | null;
  durationMinutes: number;
  hourlyRate: string | null;
  currency: ProjectBudgetCurrency;
}

export interface ProjectTodayRetainerRow {
  projectId: string;
  ownerUserId: string | null;
  burnStatus: ProjectRetainerBurnStatus;
  renewalStatus: ProjectRetainerRenewalStatus;
}

export interface ProjectTodayPortalDocRequestRow {
  requestId: string;
  projectId: string;
  ownerUserId: string | null;
  linkCreatedBy: string | null;
  status: 'requested' | 'reupload_requested';
  dueOn: string;
}

export interface ProjectTodayChangeOrderRow {
  changeOrderId: string;
  projectId: string;
  ownerUserId: string | null;
  status: 'sent';
  updatedAt: Date | string;
}

export interface ProjectTodayEsignRow {
  envelopeId: string;
  projectId: string;
  ownerUserId: string | null;
  status: 'sent' | 'in_progress';
  sentAt: Date | string | null;
  updatedAt: Date | string;
}

export interface ProjectTodayTriageNotifyRow {
  triageItemId: string;
  projectId: string;
  ownerUserId: string | null;
  triagedBy: string | null;
  assigneeHolderUserId: string | null;
}

export interface ProjectTodayExpenseRow {
  expenseId: string;
  projectId: string;
  ownerUserId: string | null;
  amount: string;
  currency: ProjectBudgetCurrency;
  billable: boolean;
  billedAt: Date | string | null;
  incurredOn: string;
  voucherHandoffStatus: ProjectExpenseVoucherHandoffStatus;
  financeVoucherProposalId: string | null;
  financeInvoiceDraftId: string | null;
  isAdvanceLinked?: boolean | undefined;
}

export interface ProjectTodayMilestoneBillingRow {
  milestoneId: string;
  projectId: string;
  ownerUserId: string | null;
  status: ProjectMilestoneStatus;
  billableAmount: string;
  billingCurrency: ProjectBudgetCurrency;
  billingStatus: ProjectMilestoneBillingStatus;
  billingDueOn: string | null;
  acceptedAt: Date | string | null;
  billedAmount: string | null;
  collectedAmount: string | null;
  taskCount: number;
  doneTaskCount: number;
}

export interface ProjectTodayOkrSlipRow {
  projectId: string;
  ownerUserId: string | null;
  hrOkrObjectiveId: string;
  healthStatus: ProjectHealthStatus | null;
  targetOn: string | null;
  overdueTasks: number;
  slippingMilestones: number;
  billingMode: ProjectBillingMode | null;
  budgetAmount: string | null;
  budgetCurrency: ProjectBudgetCurrency;
  budgetHours: string | null;
  billableMinutes: number;
  spentAmount: string;
}

export interface ProjectTodayProfitabilityRow {
  projectId: string;
  ownerUserId: string | null;
  marginHealth: ProjectMarginStatus;
  recognizedRevenueAmount?: string | undefined;
}

export interface ProjectTodayBudgetRow {
  projectId: string;
  ownerUserId: string | null;
  billingMode: ProjectBillingMode | null;
  budgetAmount: string | null;
  budgetCurrency: ProjectBudgetCurrency;
  budgetHours: string | null;
  billableMinutes: number;
  spentAmount: string;
  defaultHourlyCostRate?: string | null | undefined;
  laborMinutesTotal?: number | undefined;
  laborCostAmount?: string | undefined;
  expenseTotalAmount?: string | undefined;
  expenseCount?: number | undefined;
  materialCostAmount?: string | undefined;
  materialIssueCount?: number | undefined;
  hasProvisionalMaterialCost?: boolean | undefined;
  hasExplicitCostRate?: boolean | undefined;
}

export interface ProjectTodayRow {
  taskId: string;
  projectId: string;
  ownerUserId: string | null;
  status: string;
  due: Date | string | null;
  updatedAt: Date | string;
  createdAt: Date | string;
  assigneePositionId: string | null;
  holderUserId: string | null;
  holderAgentId: string | null;
  positionStatus: string | null;
  blockedCount?: number;
}

interface PrioritizedItem {
  priority: number;
  sortMs: number;
  dedupeKey: string;
  taskId: string;
  projectId: string;
  item: TodayItem;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function vnWeekStartMonday(dateVn: string): string {
  const wd = weekdayOf(dateVn);
  const [y, m, d] = dateVn.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - (wd - 1))).toISOString().slice(0, 10);
}

function overdueTitle(isMine: boolean, overdueDays: number): TodayTitle {
  if (isMine) {
    return overdueDays >= 1
      ? { key: 'projects.taskOverdueDays', params: { days: overdueDays } }
      : { key: 'projects.taskOverdue', params: {} };
  }
  return overdueDays >= 1
    ? { key: 'projects.ownerTaskOverdueDays', params: { days: overdueDays } }
    : { key: 'projects.ownerTaskOverdue', params: {} };
}

/**
 * Pure projection of visible active-project open task rows into Home TodayItems for one actor.
 * Each task emits at most one item for its highest-urgency signal (overdue -> bottleneck blocker -> waiting stuck -> vacant seat -> due today).
 * Viewers cannot manage projects or update task state, so they receive no actionable items.
 */
export function projectsTodayItemsOf(
  rows: readonly ProjectTodayRow[],
  options: {
    userId: string;
    role: MemberRole | null;
    now: Date;
    totalCount?: number | undefined;
    budgetRows?: readonly ProjectTodayBudgetRow[] | undefined;
    profitabilityRows?: readonly ProjectTodayProfitabilityRow[] | undefined;
    okrSlipRows?: readonly ProjectTodayOkrSlipRow[] | undefined;
    milestoneBillingRows?: readonly ProjectTodayMilestoneBillingRow[] | undefined;
    retainerRows?: readonly ProjectTodayRetainerRow[] | undefined;
    expenseRows?: readonly ProjectTodayExpenseRow[] | undefined;
    portalDocRequestRows?: readonly ProjectTodayPortalDocRequestRow[] | undefined;
    timesheetRows?: readonly ProjectTodayTimesheetRow[] | undefined;
    changeOrderRows?: readonly ProjectTodayChangeOrderRow[] | undefined;
    esignUnsignedRows?: readonly ProjectTodayEsignRow[] | undefined;
    portalCsatRows?: readonly ProjectTodayPortalCsatRow[] | undefined;
    warrantyRows?: readonly ProjectTodayWarrantyRow[] | undefined;
    snagSlaRows?: readonly ProjectTodaySnagSlaRow[] | undefined;
    triageNotifyRows?: readonly ProjectTodayTriageNotifyRow[] | undefined;
    triageReadyToNotifyCount?: number | undefined;
    financeActive?: boolean | undefined;
  },
): TodayItem[] {
  const { userId, role, now } = options;
  if (role === null || role === 'viewer') return [];
  const isOwner = role === 'owner';
  const nowMs = now.getTime();
  const todayVn = vietnamToday(now);
  const stuckCutoffMs = nowMs - STUCK_WAITING_DAYS * DAY_MS;

  const prioritized: PrioritizedItem[] = [];
  const negativeMarginProjectIds = new Set<string>();
  const budgetThinMarginProjectIds = new Set<string>();

  for (const budgetRow of options.budgetRows ?? []) {
    if (!canManageProject(role, userId, budgetRow.ownerUserId)) continue;
    const href = `/projects/${budgetRow.projectId}?view=time`;

    // Manager-only internal cost & gross-margin alerts (Wave 25 Slice 2, #9541).
    if (budgetRow.budgetAmount !== null) {
      const marginSummary = computeProjectMarginSummaryFromTotals(
        {
          budgetAmount: budgetRow.budgetAmount,
          budgetCurrency: budgetRow.budgetCurrency,
          defaultHourlyCostRate: budgetRow.defaultHourlyCostRate ?? null,
        },
        {
          laborMinutesTotal: budgetRow.laborMinutesTotal ?? 0,
          laborCostAmount: budgetRow.laborCostAmount ?? '0',
          expenseTotalAmount: budgetRow.expenseTotalAmount ?? '0',
          expenseCount: budgetRow.expenseCount ?? 0,
          materialCostAmount: budgetRow.materialCostAmount ?? '0',
          materialIssueCount: budgetRow.materialIssueCount ?? 0,
          hasProvisionalMaterialCost: budgetRow.hasProvisionalMaterialCost ?? false,
          hasExplicitCostRate: budgetRow.hasExplicitCostRate ?? false,
        },
      );
      if (marginSummary.hasCostData && marginSummary.budgetAmount !== null) {
        const budgetDec = money(marginSummary.budgetAmount);
        if (budgetDec.greaterThan(0)) {
          const rawPctFloor = money(marginSummary.totalActualCostAmount)
            .mul(100)
            .div(budgetDec)
            .floor()
            .toNumber();
          const costBurnPctInt =
            marginSummary.costAlertTier === 'warning_80'
              ? Math.min(99, Math.max(80, rawPctFloor))
              : Math.max(100, rawPctFloor);
          const includeCostMoney = TODAY_AMOUNT_RE.test(marginSummary.totalActualCostAmount);
          if (marginSummary.marginStatus === 'negative') {
            negativeMarginProjectIds.add(budgetRow.projectId);
            prioritized.push({
              priority: -2,
              sortMs: -costBurnPctInt,
              dedupeKey: `budget:${budgetRow.projectId}`,
              taskId: '',
              projectId: budgetRow.projectId,
              item: {
                kind: 'flag',
                app: 'projects',
                id: `margin-negative:${budgetRow.projectId}`,
                title: { key: 'projects.marginNegative', params: { pct: costBurnPctInt } },
                severity: 'block',
                ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                href,
              },
            });
          } else {
            if (marginSummary.marginStatus === 'thin') {
              budgetThinMarginProjectIds.add(budgetRow.projectId);
            }
            if (marginSummary.costAlertTier === 'over_100') {
              prioritized.push({
                priority: -1,
                sortMs: -costBurnPctInt,
                dedupeKey: `budget:${budgetRow.projectId}`,
                taskId: '',
                projectId: budgetRow.projectId,
                item: {
                  kind: 'flag',
                  app: 'projects',
                  id: `cost-over:${budgetRow.projectId}`,
                  title: { key: 'projects.costBudgetExceeded', params: { pct: costBurnPctInt } },
                  severity: 'block',
                  ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                  href,
                },
              });
            } else if (marginSummary.costAlertTier === 'warning_80') {
              prioritized.push({
                priority: 1,
                sortMs: -costBurnPctInt,
                dedupeKey: `budget:${budgetRow.projectId}`,
                taskId: '',
                projectId: budgetRow.projectId,
                item: {
                  kind: 'flag',
                  app: 'projects',
                  id: `cost-warn:${budgetRow.projectId}`,
                  title: { key: 'projects.costBudgetWarning', params: { pct: costBurnPctInt } },
                  severity: 'warn',
                  ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                  href,
                },
              });
            }
          }
        }
      }
    }

    const summary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: budgetRow.billingMode,
        budgetAmount: budgetRow.budgetAmount,
        budgetCurrency: budgetRow.budgetCurrency,
        budgetHours: budgetRow.budgetHours,
      },
      {
        billableMinutes: budgetRow.billableMinutes,
        spentAmount: budgetRow.spentAmount,
      },
    );
    if (summary.status !== 'warning_80' && summary.status !== 'over_100') continue;
    const pct = effectiveProjectBudgetBurnFloorInt(summary);
    if (pct === null) continue;
    const includeMoney = summary.budgetAmount !== null && TODAY_AMOUNT_RE.test(summary.spentAmount);
    if (summary.status === 'over_100') {
      prioritized.push({
        priority: -1,
        sortMs: -pct,
        dedupeKey: `budget:${budgetRow.projectId}`,
        taskId: '',
        projectId: budgetRow.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `budget-over:${budgetRow.projectId}`,
          title: { key: 'projects.budgetExceeded', params: { pct } },
          severity: 'block',
          ...(includeMoney ? { amount: summary.spentAmount, currency: summary.currency } : {}),
          href,
        },
      });
    } else {
      prioritized.push({
        priority: 1,
        sortMs: -pct,
        dedupeKey: `budget:${budgetRow.projectId}`,
        taskId: '',
        projectId: budgetRow.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `budget-warn:${budgetRow.projectId}`,
          title: { key: 'projects.budgetWarning', params: { pct } },
          severity: 'warn',
          ...(includeMoney ? { amount: summary.spentAmount, currency: summary.currency } : {}),
          href,
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free thin-margin alert for managers/project owners (Wave 34B Slice 2, #10648).
  // Emits numeric project count only (zero project or client names) for active managed projects with
  // 0 <= marginPct < 20 that are not already emitting projects.marginNegative.
  {
    const profByProjectId = new Map<string, ProjectTodayProfitabilityRow>();
    const thinMarginProjectIds = new Set<string>();
    for (const profRow of options.profitabilityRows ?? []) {
      if (!canManageProject(role, userId, profRow.ownerUserId)) continue;
      profByProjectId.set(profRow.projectId, profRow);
      if (profRow.marginHealth === 'thin' && !negativeMarginProjectIds.has(profRow.projectId)) {
        thinMarginProjectIds.add(profRow.projectId);
      }
    }
    for (const projectId of budgetThinMarginProjectIds) {
      if (negativeMarginProjectIds.has(projectId)) continue;
      const prof = profByProjectId.get(projectId);
      if (!prof || prof.marginHealth === 'none' || prof.marginHealth === 'thin') {
        thinMarginProjectIds.add(projectId);
        continue;
      }
      // If recognized revenue is still 0 (no invoices/billable time logged yet), keep the budget-based thin warning.
      if (prof.recognizedRevenueAmount !== undefined && money(prof.recognizedRevenueAmount).isZero()) {
        thinMarginProjectIds.add(projectId);
      }
    }
    if (thinMarginProjectIds.size > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -thinMarginProjectIds.size,
        dedupeKey: 'margin-thin',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'margin-thin',
          title: { key: 'projects.marginThin', params: { count: thinMarginProjectIds.size } },
          count: thinMarginProjectIds.size,
          severity: 'warn',
          href: '/projects?view=profitability',
        },
      });
    }
  }

  // Deterministic 0-LLM Company OKR slipping-project alerts for managers/project owners (Wave 27 Slice 3, #9638).
  // Carries objective UUID in id/href and numeric slipping count only (zero project or OKR text).

  // Deterministic 0-LLM PII-free Retainer burn & renewal alerts for managers/project owners (Wave 29D Slice 3, #9793).
  // Ordinary non-managing members and viewers receive zero retainer Today alerts. Emits numeric counts only (zero project/client free text).
  {
    let retainerCapOverCount = 0;
    let retainerCapWarningCount = 0;
    let retainerRenewalDueCount = 0;

    for (const r of options.retainerRows ?? []) {
      if (!canManageProject(role, userId, r.ownerUserId)) continue;
      if (r.burnStatus === 'over_100') {
        retainerCapOverCount += 1;
      } else if (r.burnStatus === 'warning_80') {
        retainerCapWarningCount += 1;
      }
      if (r.renewalStatus === 'expired' || r.renewalStatus === 'urgent_7' || r.renewalStatus === 'upcoming_30') {
        retainerRenewalDueCount += 1;
      }
    }

    if (retainerCapOverCount > 0) {
      prioritized.push({
        priority: 0,
        sortMs: -70,
        dedupeKey: 'retainer-hours-cap-over',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'retainer-hours-cap-over',
          title: { key: 'projects.retainerHoursCapOver', params: { count: retainerCapOverCount } },
          count: retainerCapOverCount,
          severity: 'block',
          href: '/projects?view=portfolio',
        },
      });
    }

    if (retainerCapWarningCount > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -69,
        dedupeKey: 'retainer-hours-cap-warning',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'retainer-hours-cap-warning',
          title: { key: 'projects.retainerHoursCapWarning', params: { count: retainerCapWarningCount } },
          count: retainerCapWarningCount,
          severity: 'warn',
          href: '/projects?view=portfolio',
        },
      });
    }

    if (retainerRenewalDueCount > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -71,
        dedupeKey: 'retainer-renewal-due',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'retainer-renewal-due',
          title: { key: 'projects.retainerRenewalDue', params: { count: retainerRenewalDueCount } },
          count: retainerRenewalDueCount,
          severity: 'warn',
          href: '/projects?view=portfolio',
        },
      });
    }
  }

  const slippingProjectsByOkr = new Map<string, Set<string>>();
  for (const okrRow of options.okrSlipRows ?? []) {
    if (!canManageProject(role, userId, okrRow.ownerUserId)) continue;
    const budgetSummary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: okrRow.billingMode,
        budgetAmount: okrRow.budgetAmount,
        budgetCurrency: okrRow.budgetCurrency,
        budgetHours: okrRow.budgetHours,
      },
      {
        billableMinutes: okrRow.billableMinutes,
        spentAmount: okrRow.spentAmount,
      },
    );
    const isSlipping =
      okrRow.healthStatus === 'at_risk' ||
      okrRow.healthStatus === 'off_track' ||
      okrRow.overdueTasks > 0 ||
      okrRow.slippingMilestones > 0 ||
      budgetSummary.status === 'warning_80' ||
      budgetSummary.status === 'over_100' ||
      (okrRow.targetOn !== null && okrRow.targetOn < todayVn);
    if (!isSlipping) continue;
    const set = slippingProjectsByOkr.get(okrRow.hrOkrObjectiveId) ?? new Set<string>();
    set.add(okrRow.projectId);
    slippingProjectsByOkr.set(okrRow.hrOkrObjectiveId, set);
  }
  for (const [objectiveId, projectIds] of slippingProjectsByOkr) {
    const count = projectIds.size;
    if (count <= 0) continue;
    prioritized.push({
      priority: 1,
      sortMs: -count,
      dedupeKey: `okr-slip:${objectiveId}`,
      taskId: '',
      projectId: objectiveId,
      item: {
        kind: 'flag',
        app: 'projects',
        id: `okr-slip:${objectiveId}`,
        title: { key: 'projects.okrSlippingProjects', params: { count } },
        count,
        severity: 'warn',
        href: `/projects?view=portfolio&okr=${encodeURIComponent(objectiveId)}`,
      },
    });
  }

  // Deterministic 0-LLM PII-free Milestone Cash-Gap alerts for managers/project owners (Wave 28A Slice 3, #9734).
  // Emits counts and single-currency money totals only (never mixes VND/USD/EUR, zero project/milestone free text).
  const acceptedStaleCutoffMs = nowMs - ACCEPTED_UNBILLED_STALE_DAYS * DAY_MS;
  let pendingAcceptanceCount = 0;
  const pendingAcceptanceCurrencies = new Set<ProjectBudgetCurrency>();
  let pendingAcceptanceTotalDec = money('0');
  let billingOverdueCount = 0;
  const billingOverdueCurrencies = new Set<ProjectBudgetCurrency>();
  let billingOverdueTotalDec = money('0');

  for (const msRow of options.milestoneBillingRows ?? []) {
    if (!canManageProject(role, userId, msRow.ownerUserId)) continue;
    if (msRow.status === 'archived') continue;
    const billableDec = money(msRow.billableAmount);
    if (!billableDec.isFinite() || billableDec.lessThanOrEqualTo(0)) continue;

    const isPendingAcceptance =
      (msRow.status === 'completed' || (msRow.taskCount > 0 && msRow.doneTaskCount === msRow.taskCount)) &&
      (msRow.billingStatus === 'none' || msRow.billingStatus === 'ready_for_acceptance');
    if (isPendingAcceptance) {
      pendingAcceptanceCount += 1;
      pendingAcceptanceCurrencies.add(msRow.billingCurrency);
      pendingAcceptanceTotalDec = pendingAcceptanceTotalDec.plus(billableDec);
    }

    const isDueOverdue =
      msRow.billingDueOn !== null && msRow.billingDueOn < todayVn && msRow.billingStatus !== 'collected';
    const acceptedMs = msRow.acceptedAt !== null ? toDate(msRow.acceptedAt).getTime() : null;
    const isAcceptedStale =
      msRow.billingStatus === 'accepted' &&
      acceptedMs !== null &&
      !Number.isNaN(acceptedMs) &&
      acceptedMs < acceptedStaleCutoffMs;
    if (isDueOverdue || isAcceptedStale) {
      const collectedDec = msRow.collectedAmount !== null ? money(msRow.collectedAmount) : money('0');
      const targetDec =
        (msRow.billingStatus === 'invoiced' || msRow.billingStatus === 'partially_collected') &&
        msRow.billedAmount !== null
          ? money(msRow.billedAmount)
          : billableDec;
      const remainingDec = targetDec.greaterThan(collectedDec) ? targetDec.minus(collectedDec) : money('0');
      billingOverdueCount += 1;
      billingOverdueCurrencies.add(msRow.billingCurrency);
      billingOverdueTotalDec = billingOverdueTotalDec.plus(remainingDec);
    }
  }

  if (billingOverdueCount > 0) {
    const singleCurrency =
      billingOverdueCurrencies.size === 1 ? ([...billingOverdueCurrencies][0] ?? null) : null;
    const formattedTotal = billingOverdueTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const includeMoney =
      singleCurrency !== null && billingOverdueTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
    prioritized.push({
      priority: 0,
      sortMs: -billingOverdueCount,
      dedupeKey: 'milestone-billing-overdue',
      taskId: '',
      projectId: '',
      item: {
        kind: 'flag',
        app: 'projects',
        id: 'milestone-billing-overdue',
        title: { key: 'projects.milestoneBillingOverdue', params: { count: billingOverdueCount } },
        count: billingOverdueCount,
        severity: 'warn',
        ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
        href: '/projects?view=portfolio',
      },
    });
  }

  if (pendingAcceptanceCount > 0) {
    const singleCurrency =
      pendingAcceptanceCurrencies.size === 1 ? ([...pendingAcceptanceCurrencies][0] ?? null) : null;
    const formattedTotal = pendingAcceptanceTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const includeMoney =
      singleCurrency !== null && pendingAcceptanceTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
    prioritized.push({
      priority: 1,
      sortMs: -pendingAcceptanceCount,
      dedupeKey: 'milestone-pending-acceptance',
      taskId: '',
      projectId: '',
      item: {
        kind: 'flag',
        app: 'projects',
        id: 'milestone-pending-acceptance',
        title: { key: 'projects.milestonePendingAcceptance', params: { count: pendingAcceptanceCount } },
        count: pendingAcceptanceCount,
        severity: 'warn',
        ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
        href: '/projects?view=portfolio',
      },
    });
  }

  // Deterministic 0-LLM PII-free overdue expense handoff alerts for managers/project owners (Wave 32C Slice 2, #10298).
  // Emits counts and single-currency money totals only (never mixes VND/USD/EUR, zero expense/project free text).
  {
    const financeActive = options.financeActive === true;
    const expenseStaleCutoffVn = vietnamToday(
      new Date(Date.parse(`${todayVn}T00:00:00.000+07:00`) - EXPENSE_MISSING_VOUCHER_STALE_DAYS * DAY_MS),
    );
    let missingVoucherCount = 0;
    const missingVoucherProjectIds = new Set<string>();
    const missingVoucherCurrencies = new Set<ProjectBudgetCurrency>();
    let missingVoucherTotalDec = money('0');

    let unbilledPassthroughCount = 0;
    const unbilledPassthroughProjectIds = new Set<string>();
    const unbilledPassthroughCurrencies = new Set<ProjectBudgetCurrency>();
    let unbilledPassthroughTotalDec = money('0');

    for (const expRow of options.expenseRows ?? []) {
      if (!canManageProject(role, userId, expRow.ownerUserId)) continue;
      if (expRow.incurredOn > expenseStaleCutoffVn) continue;
      const amountDec = money(expRow.amount);
      if (!amountDec.isFinite() || amountDec.lessThanOrEqualTo(0)) continue;

      if (
        financeActive &&
        !expRow.isAdvanceLinked &&
        expRow.voucherHandoffStatus === 'none' &&
        expRow.financeVoucherProposalId === null
      ) {
        missingVoucherCount += 1;
        missingVoucherProjectIds.add(expRow.projectId);
        missingVoucherCurrencies.add(expRow.currency);
        missingVoucherTotalDec = missingVoucherTotalDec.plus(amountDec);
      }

      if (expRow.billable && expRow.billedAt === null && expRow.financeInvoiceDraftId === null) {
        unbilledPassthroughCount += 1;
        unbilledPassthroughProjectIds.add(expRow.projectId);
        unbilledPassthroughCurrencies.add(expRow.currency);
        unbilledPassthroughTotalDec = unbilledPassthroughTotalDec.plus(amountDec);
      }
    }

    if (missingVoucherCount > 0) {
      const singleProjectId =
        missingVoucherProjectIds.size === 1 ? ([...missingVoucherProjectIds][0] ?? null) : null;
      const singleCurrency =
        missingVoucherCurrencies.size === 1 ? ([...missingVoucherCurrencies][0] ?? null) : null;
      const formattedTotal = missingVoucherTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
      const includeMoney =
        singleCurrency !== null && missingVoucherTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
      prioritized.push({
        priority: 1,
        sortMs: -missingVoucherCount,
        dedupeKey: 'expenses-missing-voucher',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'expenses-missing-voucher',
          title: { key: 'projects.expensesMissingVoucher', params: { count: missingVoucherCount } },
          count: missingVoucherCount,
          severity: 'warn',
          ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }

    if (unbilledPassthroughCount > 0) {
      const singleProjectId =
        unbilledPassthroughProjectIds.size === 1 ? ([...unbilledPassthroughProjectIds][0] ?? null) : null;
      const singleCurrency =
        unbilledPassthroughCurrencies.size === 1 ? ([...unbilledPassthroughCurrencies][0] ?? null) : null;
      const formattedTotal = unbilledPassthroughTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
      const includeMoney =
        singleCurrency !== null && unbilledPassthroughTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
      prioritized.push({
        priority: 1,
        sortMs: -unbilledPassthroughCount,
        dedupeKey: 'expenses-unbilled-passthrough',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'expenses-unbilled-passthrough',
          title: { key: 'projects.expensesUnbilledPassthrough', params: { count: unbilledPassthroughCount } },
          count: unbilledPassthroughCount,
          severity: 'warn',
          ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free overdue client portal document request alerts (Wave 32B Slice 3, #10331).
  // Emits counts only (never client names, filenames, or document titles):
  // owner/admin see all visible; member sees projects they own or live portal links they created; viewer sees none.
  {
    const isManager = role === 'owner' || role === 'admin';
    const seenRequestIds = new Set<string>();
    const overdueProjectIds = new Set<string>();
    for (const docRow of options.portalDocRequestRows ?? []) {
      if (docRow.status !== 'requested' && docRow.status !== 'reupload_requested') continue;
      if (!docRow.dueOn || docRow.dueOn >= todayVn) continue;
      const actorCanSee =
        isManager || docRow.ownerUserId === userId || docRow.linkCreatedBy === userId;
      if (!actorCanSee) continue;
      if (seenRequestIds.has(docRow.requestId)) continue;
      seenRequestIds.add(docRow.requestId);
      overdueProjectIds.add(docRow.projectId);
    }

    if (seenRequestIds.size > 0) {
      const singleProjectId =
        overdueProjectIds.size === 1 ? ([...overdueProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -seenRequestIds.size,
        dedupeKey: 'portal-doc-requests-overdue',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'portal-doc-requests-overdue',
          title: { key: 'projects.portalDocRequestsOverdue', params: { count: seenRequestIds.size } },
          count: seenRequestIds.size,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}?view=portal` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free timesheet & unbilled time alerts (Wave 33D Slice 3, #10494).
  // Emits counts and single-currency billable totals only (zero project, task, or member free text):
  // - timesheet-unsubmitted-drafts: member-scoped own completed draft entries from prior VN weeks.
  // - timesheet-pending-approval: manager-scoped submitted entries waiting > 3 days.
  // - time-unbilled-stale: manager-scoped approved billable unbilled entries older than 7 days.
  {
    const currentWeekStartVn = vnWeekStartMonday(todayVn);
    const currentWeekStartMs = Date.parse(`${currentWeekStartVn}T00:00:00.000+07:00`);
    const pendingApprovalCutoffMs = nowMs - TIMESHEET_PENDING_APPROVAL_STALE_DAYS * DAY_MS;
    const unbilledStaleCutoffMs = nowMs - TIME_UNBILLED_STALE_DAYS * DAY_MS;

    const seenEntryIds = new Set<string>();
    let unsubmittedDraftCount = 0;
    const unsubmittedDraftProjectIds = new Set<string>();

    let pendingApprovalCount = 0;
    const pendingApprovalProjectIds = new Set<string>();

    let unbilledStaleCount = 0;
    const unbilledStaleProjectIds = new Set<string>();
    const unbilledStaleCurrencies = new Set<ProjectBudgetCurrency>();
    let unbilledStaleTotalDec = money('0');

    for (const tsRow of options.timesheetRows ?? []) {
      if (seenEntryIds.has(tsRow.entryId)) continue;
      seenEntryIds.add(tsRow.entryId);

      const startedMs = toDate(tsRow.startedAt).getTime();
      if (
        tsRow.approvalStatus === 'draft' &&
        tsRow.userId !== null &&
        tsRow.userId.toLowerCase() === userId.toLowerCase() &&
        !Number.isNaN(startedMs) &&
        startedMs < currentWeekStartMs
      ) {
        unsubmittedDraftCount += 1;
        unsubmittedDraftProjectIds.add(tsRow.projectId);
        continue;
      }

      if (!canManageProject(role, userId, tsRow.ownerUserId)) continue;

      if (tsRow.approvalStatus === 'submitted' && tsRow.submittedAt !== null) {
        const submittedMs = toDate(tsRow.submittedAt).getTime();
        if (!Number.isNaN(submittedMs) && submittedMs < pendingApprovalCutoffMs) {
          pendingApprovalCount += 1;
          pendingApprovalProjectIds.add(tsRow.projectId);
        }
        continue;
      }

      if (
        tsRow.approvalStatus === 'approved' &&
        tsRow.billable &&
        tsRow.billedAt === null &&
        tsRow.financeDraftId === null &&
        tsRow.approvedAt !== null
      ) {
        const approvedMs = toDate(tsRow.approvedAt).getTime();
        if (!Number.isNaN(approvedMs) && approvedMs < unbilledStaleCutoffMs) {
          unbilledStaleCount += 1;
          unbilledStaleProjectIds.add(tsRow.projectId);
          unbilledStaleCurrencies.add(tsRow.currency);
          if (tsRow.durationMinutes > 0 && tsRow.hourlyRate !== null) {
            const rateDec = money(tsRow.hourlyRate);
            if (rateDec.isFinite() && rateDec.greaterThan(0)) {
              const entryAmt = new Decimal(tsRow.durationMinutes)
                .mul(rateDec)
                .div(60)
                .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
              unbilledStaleTotalDec = unbilledStaleTotalDec.plus(entryAmt);
            }
          }
        }
      }
    }

    if (unsubmittedDraftCount > 0) {
      const singleProjectId =
        unsubmittedDraftProjectIds.size === 1 ? ([...unsubmittedDraftProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -unsubmittedDraftCount,
        dedupeKey: 'timesheet-unsubmitted-drafts',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'timesheet-unsubmitted-drafts',
          title: { key: 'projects.timesheetUnsubmittedDrafts', params: { count: unsubmittedDraftCount } },
          count: unsubmittedDraftCount,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }

    if (pendingApprovalCount > 0) {
      const singleProjectId =
        pendingApprovalProjectIds.size === 1 ? ([...pendingApprovalProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -pendingApprovalCount,
        dedupeKey: 'timesheet-pending-approval',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'timesheet-pending-approval',
          title: { key: 'projects.timesheetPendingApproval', params: { count: pendingApprovalCount } },
          count: pendingApprovalCount,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }

    if (unbilledStaleCount > 0) {
      const singleProjectId =
        unbilledStaleProjectIds.size === 1 ? ([...unbilledStaleProjectIds][0] ?? null) : null;
      const singleCurrency =
        unbilledStaleCurrencies.size === 1 ? ([...unbilledStaleCurrencies][0] ?? null) : null;
      const formattedTotal = unbilledStaleTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
      const includeMoney =
        singleCurrency !== null && unbilledStaleTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
      prioritized.push({
        priority: 1,
        sortMs: -unbilledStaleCount,
        dedupeKey: 'time-unbilled-stale',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'time-unbilled-stale',
          title: { key: 'projects.timeUnbilledStale', params: { count: unbilledStaleCount } },
          count: unbilledStaleCount,
          severity: 'warn',
          ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free stale change orders awaiting client decision > 3 days (Wave 33B Slice 2, #10493).
  // Manager-only (org owner/admin or project owner); emits counts only (never change-order titles, amounts, or client names).
  {
    const changeOrderStaleCutoffMs = nowMs - CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS * DAY_MS;
    const seenChangeOrderIds = new Set<string>();
    const pendingProjectIds = new Set<string>();
    for (const coRow of options.changeOrderRows ?? []) {
      if (!canManageProject(role, userId, coRow.ownerUserId)) continue;
      if (coRow.status !== 'sent') continue;
      const updatedMs = toDate(coRow.updatedAt).getTime();
      if (Number.isNaN(updatedMs) || updatedMs >= changeOrderStaleCutoffMs) continue;
      if (seenChangeOrderIds.has(coRow.changeOrderId)) continue;
      seenChangeOrderIds.add(coRow.changeOrderId);
      pendingProjectIds.add(coRow.projectId);
    }

    if (seenChangeOrderIds.size > 0) {
      const singleProjectId =
        pendingProjectIds.size === 1 ? ([...pendingProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -seenChangeOrderIds.size,
        dedupeKey: 'change-orders-pending-client',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'change-orders-pending-client',
          title: { key: 'projects.changeOrdersPendingClient', params: { count: seenChangeOrderIds.size } },
          count: seenChangeOrderIds.size,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}?view=time` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free overdue unsigned project eSign envelopes > 3 days (Wave 34A Slice 2, #10676).
  // Manager-only (org owner/admin or project owner); emits numeric count only (never envelope titles, signer names, or amounts).
  {
    const esignUnsignedCutoffMs = nowMs - ESIGN_UNSIGNED_OVERDUE_DAYS * DAY_MS;
    const seenEnvelopeIds = new Set<string>();
    const overdueProjectIds = new Set<string>();
    for (const esRow of options.esignUnsignedRows ?? []) {
      if (!canManageProject(role, userId, esRow.ownerUserId)) continue;
      if (esRow.status !== 'sent' && esRow.status !== 'in_progress') continue;
      const referenceMs = toDate(esRow.sentAt ?? esRow.updatedAt).getTime();
      if (Number.isNaN(referenceMs) || referenceMs >= esignUnsignedCutoffMs) continue;
      if (seenEnvelopeIds.has(esRow.envelopeId)) continue;
      seenEnvelopeIds.add(esRow.envelopeId);
      overdueProjectIds.add(esRow.projectId);
    }

    if (seenEnvelopeIds.size > 0) {
      const singleProjectId =
        overdueProjectIds.size === 1 ? ([...overdueProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -seenEnvelopeIds.size,
        dedupeKey: 'esign-unsigned-overdue',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'esign-unsigned-overdue',
          title: { key: 'projects.esignUnsignedOverdue', params: { count: seenEnvelopeIds.size } },
          count: seenEnvelopeIds.size,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free low-CSAT recovery alert (Wave 35A Slice 2, #10870).
  // Manager-only (org owner/admin or project owner); emits numeric count only (zero client names, notes, or email hashes).
  {
    const seenRatingIds = new Set<string>();
    const recoveryProjectIds = new Set<string>();
    for (const csatRow of options.portalCsatRows ?? []) {
      if (!canManageProject(role, userId, csatRow.ownerUserId)) continue;
      if (csatRow.rating > 3 || csatRow.recoveryStatus !== 'needs_recovery') continue;
      if (seenRatingIds.has(csatRow.ratingId)) continue;
      seenRatingIds.add(csatRow.ratingId);
      recoveryProjectIds.add(csatRow.projectId);
    }

    if (seenRatingIds.size > 0) {
      const singleProjectId =
        recoveryProjectIds.size === 1 ? ([...recoveryProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -seenRatingIds.size,
        dedupeKey: 'portal-csat-recovery-needed',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'portal-csat-recovery-needed',
          title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: seenRatingIds.size } },
          count: seenRatingIds.size,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}?view=portal` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free warranty & retention alerts (Wave 37C Slice 1, #11829).
  // Manager-only (org owner/admin or project owner); emits numeric count (and single-currency total for retention) only.
  {
    const todayBaseMs = Date.parse(`${todayVn}T00:00:00.000+07:00`);
    const retentionDueCutoffVn = vietnamToday(new Date(todayBaseMs + RETENTION_RELEASE_DUE_SOON_DAYS * DAY_MS));
    const warrantyExpiringCutoffVn = vietnamToday(new Date(todayBaseMs + WARRANTY_EXPIRING_SOON_DAYS * DAY_MS));

    const retentionIds = new Set<string>();
    const retentionProjectIds = new Set<string>();
    const retentionCurrencies = new Set<ProjectBudgetCurrency>();
    let retentionTotal = money('0');

    const expiringIds = new Set<string>();
    const expiringProjectIds = new Set<string>();

    for (const wRow of options.warrantyRows ?? []) {
      if (!canManageProject(role, userId, wRow.ownerUserId)) continue;
      if (wRow.status === 'voided') continue;

      if (
        wRow.retentionStatus === 'held' &&
        wRow.retentionReleaseDueOn !== null &&
        wRow.retentionReleaseDueOn <= retentionDueCutoffVn &&
        !retentionIds.has(wRow.warrantyId)
      ) {
        const amt = money(wRow.retentionAmount);
        if (amt.greaterThan(0)) {
          retentionIds.add(wRow.warrantyId);
          retentionProjectIds.add(wRow.projectId);
          retentionCurrencies.add(wRow.retentionCurrency);
          retentionTotal = retentionTotal.plus(amt);
        }
      }

      if (
        wRow.status === 'active' &&
        wRow.warrantyEndOn >= todayVn &&
        wRow.warrantyEndOn <= warrantyExpiringCutoffVn &&
        !expiringIds.has(wRow.warrantyId)
      ) {
        expiringIds.add(wRow.warrantyId);
        expiringProjectIds.add(wRow.projectId);
      }
    }

    if (retentionIds.size > 0) {
      const singleProjectId =
        retentionProjectIds.size === 1 ? ([...retentionProjectIds][0] ?? null) : null;
      const singleCurrency =
        retentionCurrencies.size === 1 ? ([...retentionCurrencies][0] ?? null) : null;
      const formattedTotal = retentionTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
      const includeAmount = singleCurrency !== null && TODAY_AMOUNT_RE.test(formattedTotal);
      prioritized.push({
        priority: 1,
        sortMs: -retentionIds.size,
        dedupeKey: 'retention-release-due-soon',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'retention-release-due-soon',
          title: { key: 'projects.retentionReleaseDueSoon', params: { count: retentionIds.size } },
          count: retentionIds.size,
          severity: 'warn',
          ...(includeAmount ? { amount: formattedTotal, currency: singleCurrency } : {}),
          href: singleProjectId ? `/projects/${singleProjectId}` : '/projects?view=portfolio',
        },
      });
    }

    if (expiringIds.size > 0) {
      const singleProjectId =
        expiringProjectIds.size === 1 ? ([...expiringProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 1,
        sortMs: -expiringIds.size,
        dedupeKey: 'warranty-expiring-soon',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'warranty-expiring-soon',
          title: { key: 'projects.warrantyExpiringSoon', params: { count: expiringIds.size } },
          count: expiringIds.size,
          severity: 'warn',
          href: singleProjectId ? `/projects/${singleProjectId}` : '/projects?view=portfolio',
        },
      });
    }
  }

  // Deterministic 0-LLM PII-free overdue warranty/snag defect SLA breach alert (Wave 37C Slice 1, #11829).
  // Manager-only (org owner/admin or project owner); emits numeric count only (zero titles, reporter names, or locations).
  {
    const breachedSnagIds = new Set<string>();
    const breachedProjectIds = new Set<string>();
    for (const snagRow of options.snagSlaRows ?? []) {
      if (!canManageProject(role, userId, snagRow.ownerUserId)) continue;
      if (snagRow.status !== 'open' && snagRow.status !== 'in_progress') continue;
      if (snagRow.slaDueAt === null) continue;
      const dueMs = toDate(snagRow.slaDueAt).getTime();
      if (Number.isNaN(dueMs) || dueMs >= nowMs) continue;
      if (breachedSnagIds.has(snagRow.snagId)) continue;
      breachedSnagIds.add(snagRow.snagId);
      breachedProjectIds.add(snagRow.projectId);
    }

    if (breachedSnagIds.size > 0) {
      const singleProjectId =
        breachedProjectIds.size === 1 ? ([...breachedProjectIds][0] ?? null) : null;
      prioritized.push({
        priority: 0,
        sortMs: -breachedSnagIds.size,
        dedupeKey: 'warranty-defect-sla-breach',
        taskId: '',
        projectId: singleProjectId ?? '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'warranty-defect-sla-breach',
          title: { key: 'projects.warrantyDefectSlaBreach', params: { count: breachedSnagIds.size } },
          count: breachedSnagIds.size,
          severity: 'block',
          href: singleProjectId ? `/projects/${singleProjectId}` : '/projects?view=portfolio',
        },
      });
    }
  }

  const triageReadyToNotifyCount =
    options.triageReadyToNotifyCount !== undefined
      ? Math.max(0, Math.trunc(options.triageReadyToNotifyCount))
      : countTriageReadyToNotifyItems(options.triageNotifyRows ?? [], role, userId);
  const triageNotifyItem = buildTriageReadyToNotifyTodayItem(triageReadyToNotifyCount);
  if (triageNotifyItem !== null) {
    prioritized.push(triageNotifyItem);
  }

  for (const row of rows) {
    if (row.status === 'done' || row.status === 'cancelled') continue;

    // A task with no seat (assignee_position_id IS NULL) belongs to the org's owners (docs/plan/projects.md §3).
    const isMySeat =
      row.assigneePositionId !== null && row.holderUserId === userId && row.positionStatus !== 'archived';
    const isMine = isMySeat || (isOwner && row.assigneePositionId === null);
    // Removed project owners leave owner_user_id NULL, which falls back to the org's owners.
    const isProjectOwner = row.ownerUserId === userId || (row.ownerUserId === null && isOwner);
    if (!isMine && !isProjectOwner) continue;

    const href = `/projects/${row.projectId}`;
    const dueDate = row.due === null ? null : toDate(row.due);
    const dueMs = dueDate !== null && !Number.isNaN(dueDate.getTime()) ? dueDate.getTime() : null;
    const updatedMs = toDate(row.updatedAt).getTime();
    const createdMs = toDate(row.createdAt).getTime();

    const blockedCount = row.blockedCount ?? 0;
    const isOverdue = dueDate !== null && dueMs !== null && dueMs < nowMs;
    const isBottleneck = blockedCount > 0;
    const isWaitingStuck =
      isProjectOwner && row.status === 'waiting' && !Number.isNaN(updatedMs) && updatedMs <= stuckCutoffMs;
    // An unassigned root task (assignee_position_id IS NULL) or archived seat is not a vacant seat.
    const isVacant =
      isProjectOwner &&
      row.assigneePositionId !== null &&
      row.positionStatus !== 'archived' &&
      row.holderUserId === null &&
      row.holderAgentId === null;
    const isDueToday =
      isMine && dueDate !== null && dueMs !== null && dueMs >= nowMs && vietnamToday(dueDate) === todayVn;

    if (isOverdue) {
      const overdueDays = Math.floor((nowMs - dueMs) / DAY_MS);
      prioritized.push({
        priority: 0,
        sortMs: dueMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `overdue:${row.taskId}`,
          title: overdueTitle(isMine, overdueDays),
          severity: 'warn',
          dueAt: dueDate.toISOString(),
          href,
        },
      });
    } else if (isBottleneck) {
      prioritized.push({
        priority: 1,
        sortMs: -blockedCount,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `bottleneck:${row.taskId}`,
          title: { key: 'projects.blockingTasks', params: { count: blockedCount } },
          severity: 'warn',
          ...(dueDate && dueMs !== null ? { dueAt: dueDate.toISOString() } : {}),
          href,
        },
      });
    } else if (isWaitingStuck) {
      const waitingDays = Math.floor((nowMs - updatedMs) / DAY_MS);
      prioritized.push({
        priority: 2,
        sortMs: updatedMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `waiting:${row.taskId}`,
          title: { key: 'projects.waitingStuck', params: { days: waitingDays } },
          severity: 'warn',
          href,
        },
      });
    } else if (isVacant) {
      prioritized.push({
        priority: 3,
        sortMs: dueMs ?? (Number.isNaN(createdMs) ? 0 : createdMs),
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `vacant:${row.taskId}`,
          title: { key: 'projects.vacantSeat', params: {} },
          severity: 'warn',
          href,
        },
      });
    } else if (isDueToday) {
      prioritized.push({
        priority: 4,
        sortMs: dueMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'deadline',
          app: 'projects',
          id: `due:${row.taskId}`,
          title: { key: 'projects.taskDueToday', params: {} },
          dueAt: dueDate.toISOString(),
          href,
        },
      });
    }
  }

  prioritized.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.sortMs - b.sortMs ||
      byText(a.taskId, b.taskId) ||
      byText(a.projectId, b.projectId) ||
      byText(a.item.id, b.item.id),
  );

  const deduped: TodayItem[] = [];
  const seenKeys = new Set<string>();
  for (const entry of prioritized) {
    if (seenKeys.has(entry.dedupeKey)) continue;
    seenKeys.add(entry.dedupeKey);
    deduped.push(entry.item);
  }

  const totalCount = Math.max(deduped.length, options.totalCount ?? 0);
  if (totalCount <= TODAY_ITEMS_MAX) {
    return zTodayItems.parse(deduped);
  }

  const headCount = TODAY_ITEMS_MAX - 1;
  const head = deduped.slice(0, headCount);
  const overflow = totalCount - head.length;
  return zTodayItems.parse([
    ...head,
    {
      kind: 'flag',
      app: 'projects',
      id: 'more',
      title: { key: 'projects.more', params: { count: overflow } },
      count: overflow,
      severity: 'warn',
      href: '/projects',
    },
  ]);
}

export const projectsToday = defineQuery({
  name: 'projects.today',
  // `now` is only passed by deterministic tests; Home passes {}.
  input: z.object({ now: z.iso.datetime({ offset: true }).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const userId = ctx.actor.userId;
    const isOwner = ctx.role === 'owner';
    const now = input.now ? new Date(input.now) : new Date();
    const todayVn = vietnamToday(now);
    const vnTomorrowStart = new Date(Date.parse(`${todayVn}T00:00:00.000+07:00`) + DAY_MS);
    const stuckCutoff = new Date(now.getTime() - STUCK_WAITING_DAYS * DAY_MS);

    // Build exact SQL predicates matching projectsTodayItemsOf so non-actionable rows (such as another person's
    // tasks due later today) never enter the window and lower-priority items cannot push overdue or stuck flags past LIMIT.
    const isMySeatExpr = sql<boolean>`t.assignee_position_id IS NOT NULL AND pos.holder_user_id = ${userId} AND pos.status IS DISTINCT FROM 'archived'`;
    const isMineExpr = isOwner
      ? sql<boolean>`((${isMySeatExpr}) OR t.assignee_position_id IS NULL)`
      : isMySeatExpr;
    const isProjectOwnerExpr = isOwner
      ? sql<boolean>`(p.owner_user_id = ${userId} OR p.owner_user_id IS NULL)`
      : sql<boolean>`p.owner_user_id = ${userId}`;
    const isVacantSeatExpr = sql<boolean>`t.assignee_position_id IS NOT NULL AND pos.holder_user_id IS NULL AND pos.holder_agent_id IS NULL AND pos.status IS DISTINCT FROM 'archived'`;

    const isOverdueExpr = sql<boolean>`t.due IS NOT NULL AND t.due < ${now} AND ((${isMineExpr}) OR (${isProjectOwnerExpr}))`;
    const isBottleneckExpr = sql<boolean>`dep.blocked_count > 0 AND ((${isMineExpr}) OR (${isProjectOwnerExpr}))`;
    const isWaitingStuckExpr = sql<boolean>`(${isProjectOwnerExpr}) AND t.status = 'waiting' AND t.updated_at <= ${stuckCutoff}`;
    const isVacantItemExpr = sql<boolean>`(${isProjectOwnerExpr}) AND (${isVacantSeatExpr})`;
    const isDueTodayExpr = sql<boolean>`(${isMineExpr}) AND t.due IS NOT NULL AND t.due >= ${now} AND t.due < ${vnTomorrowStart}`;

    const base = ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pt.org_id').onRef('p.id', '=', 'pt.project_id'),
      )
      // Enforce unique task_pkey (org_id, id) lookup per project_task row under RLS security barriers
      // so stale stats after bulk writes never fall back to a quadratic Nested Loop between pt and task.
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('ludy_kernel.task as tk')
            .select([
              'tk.org_id',
              'tk.id',
              'tk.status',
              'tk.due',
              'tk.updated_at',
              'tk.created_at',
              'tk.assignee_position_id',
            ])
            .whereRef('tk.org_id', '=', 'pt.org_id')
            .whereRef('tk.id', '=', 'pt.task_id')
            .where('tk.status', 'not in', ['done', 'cancelled'])
            .orderBy('tk.org_id', 'asc')
            .orderBy('tk.id', 'asc')
            .limit(1)
            .as('t'),
        (join) => join.onTrue(),
      )
      .leftJoin('ludy_kernel.position as pos', (join) =>
        join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
      )
      .leftJoin(
        sql<{ blocked_count: number }>`LATERAL (
          SELECT pg_catalog.count(*)::int AS blocked_count
            FROM ludy_projects.task_dependency d
            JOIN ludy_kernel.task bt
              ON bt.org_id = d.org_id AND bt.id = d.blocked_task_id
           WHERE d.org_id = pt.org_id
             AND d.project_id = pt.project_id
             AND d.blocker_task_id = t.id
             AND bt.status NOT IN ('done', 'cancelled')
        )`.as('dep'),
        (join) => join.onTrue(),
      )
      .where('pt.org_id', '=', ctx.orgId)
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.status', '=', 'active')
      .where(sql<boolean>`((${isOverdueExpr}) OR (${isBottleneckExpr}) OR (${isWaitingStuckExpr}) OR (${isVacantItemExpr}) OR (${isDueTodayExpr}))`);

    const isBudgetManagerExpr =
      ctx.role === 'owner' || ctx.role === 'admin'
        ? sql<boolean>`TRUE`
        : sql<boolean>`p.owner_user_id = ${userId}`;
    const acceptedStaleCutoff = new Date(now.getTime() - ACCEPTED_UNBILLED_STALE_DAYS * DAY_MS);
    const changeOrderStaleCutoff = new Date(now.getTime() - CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS * DAY_MS);
    const financeActive =
      ctx.installed('finance') && (!ctx.appEnabled || (await ctx.appEnabled('finance')));
    const signActive =
      ctx.installed('sign') && (!ctx.appEnabled || (await ctx.appEnabled('sign')));
    const expenseStaleCutoffVn = vietnamToday(
      new Date(Date.parse(`${todayVn}T00:00:00.000+07:00`) - EXPENSE_MISSING_VOUCHER_STALE_DAYS * DAY_MS),
    );
    const expenseConditionExpr = financeActive
      ? sql<boolean>`(
          (
            pe.voucher_handoff_status = 'none'
            AND pe.finance_voucher_proposal_id IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_projects.project_cash_advance_settlement pcas
              WHERE pcas.org_id = pe.org_id
                AND pcas.expense_id = pe.id
            )
          )
          OR (pe.billable IS TRUE AND pe.billed_at IS NULL AND pe.finance_invoice_draft_id IS NULL)
        )`
      : sql<boolean>`(pe.billable IS TRUE AND pe.billed_at IS NULL AND pe.finance_invoice_draft_id IS NULL)`;

    const isPortalDocScopedExpr =
      ctx.role === 'owner' || ctx.role === 'admin'
        ? sql<boolean>`TRUE`
        : sql<boolean>`(p.owner_user_id = ${userId}::uuid OR pl.created_by = ${userId}::uuid)`;

    const currentWeekStartVn = vnWeekStartMonday(todayVn);
    const currentWeekStart = new Date(Date.parse(`${currentWeekStartVn}T00:00:00.000+07:00`));
    const pendingApprovalCutoff = new Date(now.getTime() - TIMESHEET_PENDING_APPROVAL_STALE_DAYS * DAY_MS);
    const unbilledStaleCutoff = new Date(now.getTime() - TIME_UNBILLED_STALE_DAYS * DAY_MS);
    const todayBaseMs = Date.parse(`${todayVn}T00:00:00.000+07:00`);
    const retentionDueCutoffVn = vietnamToday(new Date(todayBaseMs + RETENTION_RELEASE_DUE_SOON_DAYS * DAY_MS));
    const warrantyExpiringCutoffVn = vietnamToday(new Date(todayBaseMs + WARRANTY_EXPIRING_SOON_DAYS * DAY_MS));

    const [
      rows,
      budgetAggRes,
      okrSlipRes,
      milestoneBillingRes,
      retainerRows,
      expenseAlertRes,
      portalDocRequestRes,
      timesheetAlertRes,
      changeOrderRes,
      profitabilityRes,
      linkedEsignRes,
      portalCsatRes,
      warrantyAlertRes,
      snagSlaAlertRes,
      triageReadyToNotifyCount,
    ] = await Promise.all([
      base
        .select([
          't.id as taskId',
          'pt.project_id as projectId',
          'p.owner_user_id as ownerUserId',
          't.status',
          't.due',
          't.updated_at as updatedAt',
          't.created_at as createdAt',
          't.assignee_position_id as assigneePositionId',
          'pos.holder_user_id as holderUserId',
          'pos.holder_agent_id as holderAgentId',
          'pos.status as positionStatus',
          sql<number>`dep.blocked_count`.as('blockedCount'),
        ])
        .orderBy(
          sql`CASE
            WHEN ${isOverdueExpr} THEN 0
            WHEN ${isBottleneckExpr} THEN 1
            WHEN ${isWaitingStuckExpr} THEN 2
            WHEN ${isVacantItemExpr} THEN 3
            ELSE 4
          END ASC`,
        )
        .orderBy(
          sql`CASE
            WHEN NOT (${isOverdueExpr}) AND (${isBottleneckExpr}) THEN -dep.blocked_count
            ELSE 0
          END ASC`,
        )
        .orderBy(
          sql`CASE
            WHEN ${isOverdueExpr} THEN t.due
            WHEN ${isBottleneckExpr} THEN COALESCE(t.due, t.created_at)
            WHEN ${isWaitingStuckExpr} THEN t.updated_at
            WHEN ${isVacantItemExpr} THEN COALESCE(t.due, t.created_at)
            ELSE t.due
          END ASC`,
        )
        .orderBy('t.id', 'asc')
        .orderBy('pt.project_id', 'asc')
        .limit(PROJECT_TODAY_ROW_LIMIT)
        .execute(),
      sql<{
        project_id: string;
        owner_user_id: string | null;
        billing_mode: string | null;
        budget_amount: string | null;
        budget_currency: string;
        budget_hours: string | null;
        default_hourly_cost_rate: string | null;
        billable_minutes: number;
        spent_amount: string;
        labor_minutes_total: number;
        labor_cost_amount: string;
        has_explicit_cost_rate: boolean;
        expense_count: number;
        expense_total_amount: string;
        material_issue_count: number;
        material_cost_amount: string;
        has_provisional_material_cost: boolean;
      }>`
        SELECT
          p.id AS project_id,
          p.owner_user_id,
          p.billing_mode,
          p.budget_amount::text AS budget_amount,
          p.budget_currency,
          p.budget_hours::text AS budget_hours,
          p.default_hourly_cost_rate::text AS default_hourly_cost_rate,
          COALESCE(agg.billable_minutes, 0)::int AS billable_minutes,
          COALESCE(agg.spent_amount, 0)::text AS spent_amount,
          COALESCE(agg.labor_minutes_total, 0)::int AS labor_minutes_total,
          COALESCE(agg.labor_cost_amount, 0)::text AS labor_cost_amount,
          COALESCE(agg.has_explicit_cost_rate, false) AS has_explicit_cost_rate,
          COALESCE(exp.expense_count, 0)::int AS expense_count,
          COALESCE(exp.expense_total_amount, 0)::text AS expense_total_amount,
          COALESCE(mat.material_issue_count, 0)::int AS material_issue_count,
          COALESCE(mat.material_cost_amount, 0)::text AS material_cost_amount,
          COALESCE(mat.has_provisional_material_cost, false) AS has_provisional_material_cost
        FROM ludy_projects.project p
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END) AS billable_minutes,
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ) AS spent_amount,
            pg_catalog.sum(CASE WHEN te.duration_minutes > 0 THEN te.duration_minutes ELSE 0 END) AS labor_minutes_total,
            pg_catalog.sum(
              CASE
                WHEN te.duration_minutes > 0
                THEN pg_catalog.round(
                  (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                  4
                )
                ELSE 0
              END
            ) AS labor_cost_amount,
            COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false) AS has_explicit_cost_rate
          FROM ludy_projects.time_entry te
          WHERE te.org_id = p.org_id
            AND te.project_id = p.id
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
            )
        ) agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(*)::int AS expense_count,
            COALESCE(pg_catalog.sum(pe.amount), 0) AS expense_total_amount
          FROM ludy_projects.project_expense pe
          WHERE pe.org_id = p.org_id
            AND pe.project_id = p.id
            AND pe.currency = p.budget_currency
        ) exp ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(*)::int AS material_issue_count,
            COALESCE(
              pg_catalog.sum(
                pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
              ),
              0
            ) AS material_cost_amount,
            COALESCE(
              pg_catalog.bool_or(pmi.unit_cost_provisional AND (pmi.quantity - pmi.returned_quantity) > 0),
              false
            ) AS has_provisional_material_cost
          FROM ludy_projects.project_material_issue pmi
          WHERE pmi.org_id = p.org_id
            AND pmi.project_id = p.id
            AND pmi.currency = p.budget_currency
            AND pmi.status <> 'voided'
        ) mat ON TRUE
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND (p.budget_amount IS NOT NULL OR p.budget_hours IS NOT NULL)
          AND ${isBudgetManagerExpr}
        ORDER BY p.updated_at DESC, p.id ASC
        LIMIT ${PROJECT_TODAY_BUDGET_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS: private projects invisible to the caller never enter this read.
      sql<{
        project_id: string;
        owner_user_id: string | null;
        hr_okr_objective_id: string;
        health_status: string | null;
        target_on: string | null;
        billing_mode: string | null;
        budget_amount: string | null;
        budget_currency: string;
        budget_hours: string | null;
        overdue_tasks: number;
        slipping_milestones: number;
        billable_minutes: number;
        spent_amount: string;
      }>`
        SELECT
          p.id AS project_id,
          p.owner_user_id,
          p.hr_okr_objective_id,
          p.health_status,
          p.target_on::text AS target_on,
          p.billing_mode,
          p.budget_amount::text AS budget_amount,
          p.budget_currency,
          p.budget_hours::text AS budget_hours,
          COALESCE(ts.overdue_tasks, 0)::int AS overdue_tasks,
          COALESCE(ms.slipping_milestones, 0)::int AS slipping_milestones,
          COALESCE(te_agg.billable_minutes, 0)::int AS billable_minutes,
          COALESCE(te_agg.spent_amount, 0)::text AS spent_amount
        FROM ludy_projects.project p
        LEFT JOIN LATERAL (
          SELECT pg_catalog.count(t.id)::int AS overdue_tasks
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
          WHERE pt.org_id = p.org_id
            AND pt.project_id = p.id
            AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
            AND t.due IS NOT NULL
            AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${todayVn}::date
        ) ts ON TRUE
        LEFT JOIN LATERAL (
          SELECT pg_catalog.count(*)::int AS slipping_milestones
          FROM ludy_projects.project_milestone pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.status NOT IN ('completed', 'archived')
            AND pm.target_on IS NOT NULL
            AND pm.target_on < ${todayVn}::date
        ) ms ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END) AS billable_minutes,
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ) AS spent_amount
          FROM ludy_projects.time_entry te
          WHERE te.org_id = p.org_id
            AND te.project_id = p.id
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
            )
        ) te_agg ON TRUE
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND p.hr_okr_objective_id IS NOT NULL
          AND ${isBudgetManagerExpr}
        ORDER BY p.updated_at DESC, p.id ASC
        LIMIT ${PROJECT_TODAY_OKR_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only visibility: private projects invisible to the caller never enter this read.
      sql<{
        milestone_id: string;
        project_id: string;
        owner_user_id: string | null;
        status: string;
        billable_amount: string;
        billing_currency: string;
        billing_status: string;
        billing_due_on: string | null;
        accepted_at: Date | string | null;
        billed_amount: string | null;
        collected_amount: string | null;
        task_count: number;
        done_task_count: number;
      }>`
        SELECT
          pm.id AS milestone_id,
          pm.project_id,
          p.owner_user_id,
          pm.status,
          pm.billable_amount::text AS billable_amount,
          pm.billing_currency,
          pm.billing_status,
          pm.billing_due_on::text AS billing_due_on,
          pm.accepted_at,
          pm.billed_amount::text AS billed_amount,
          pm.collected_amount::text AS collected_amount,
          COALESCE(tc.task_count, 0)::int AS task_count,
          COALESCE(tc.done_task_count, 0)::int AS done_task_count
        FROM ludy_projects.project_milestone pm
        JOIN ludy_projects.project p
          ON p.org_id = pm.org_id
         AND p.id = pm.project_id
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(t.id)::int AS task_count,
            pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_task_count
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
          WHERE pt.org_id = pm.org_id
            AND pt.project_id = pm.project_id
            AND pt.milestone_id = pm.id
        ) tc ON TRUE
        WHERE pm.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND pm.status <> 'archived'
          AND pm.billable_amount IS NOT NULL
          AND pm.billable_amount > 0
          AND ${isBudgetManagerExpr}
          AND (
            (
              (
                pm.status = 'completed'
                OR (COALESCE(tc.task_count, 0) > 0 AND COALESCE(tc.done_task_count, 0) = COALESCE(tc.task_count, 0))
              )
              AND pm.billing_status IN ('none', 'ready_for_acceptance')
            )
            OR (
              pm.billing_due_on IS NOT NULL
              AND pm.billing_due_on < ${todayVn}::date
              AND pm.billing_status <> 'collected'
            )
            OR (
              pm.billing_status = 'accepted'
              AND pm.accepted_at IS NOT NULL
              AND pm.accepted_at < ${acceptedStaleCutoff}
            )
          )
        ORDER BY pm.billing_due_on ASC NULLS LAST, pm.id ASC
        LIMIT ${PROJECT_TODAY_MILESTONE_BILLING_LIMIT}`.execute(ctx.trx),

      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 29D Slice 3, #9793).
      // Private projects invisible to the caller never enter this read; non-managing members and viewers receive [].
      (async (): Promise<ProjectTodayRetainerRow[]> => {
        const activeRetainers = await ctx.trx
          .selectFrom('ludy_projects.project as p')
          .select([
            'p.id',
            'p.owner_user_id',
            'p.retainer_cadence',
            'p.retainer_hours_cap',
            'p.retainer_rollover_mode',
            'p.retainer_rollover_cap_hours',
            'p.retainer_renewal_on',
          ])
          .where('p.org_id', '=', ctx.orgId)
          .where('p.is_template', '=', false)
          .where('p.status', '=', 'active')
          .where('p.billing_mode', '=', 'retainer')
          .where(isBudgetManagerExpr)
          .orderBy('p.updated_at', 'desc')
          .orderBy('p.id', 'asc')
          .limit(PROJECT_TODAY_RETAINER_LIMIT)
          .execute();
        if (activeRetainers.length === 0) return [];
        const healthMap = await loadActiveRetainerHealthBatch(
          ctx.trx,
          ctx.orgId,
          activeRetainers.map((r) => ({
            id: r.id,
            retainer_cadence: r.retainer_cadence as ProjectRetainerCadence | null,
            retainer_hours_cap: r.retainer_hours_cap,
            retainer_rollover_mode: r.retainer_rollover_mode as ProjectRetainerRolloverMode,
            retainer_rollover_cap_hours: r.retainer_rollover_cap_hours,
            retainer_renewal_on: r.retainer_renewal_on,
          })),
          todayVn,
        );
        const out: ProjectTodayRetainerRow[] = [];
        for (const r of activeRetainers) {
          const entry = healthMap.get(r.id);
          if (!entry) continue;
          out.push({
            projectId: r.id,
            ownerUserId: r.owner_user_id,
            burnStatus: entry.burn.burnStatus,
            renewalStatus: entry.burn.renewalStatus,
          });
        }
        return out;
      })(),

      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 32C Slice 2, #10298).
      // Private projects invisible to the caller never enter this read; non-managing members and viewers receive [].
      sql<{
        expense_id: string;
        project_id: string;
        owner_user_id: string | null;
        amount: string;
        currency: string;
        billable: boolean;
        billed_at: Date | string | null;
        incurred_on: string;
        voucher_handoff_status: string;
        finance_voucher_proposal_id: string | null;
        finance_invoice_draft_id: string | null;
        is_advance_linked: boolean;
      }>`
        SELECT
          pe.id AS expense_id,
          pe.project_id,
          p.owner_user_id,
          pe.amount::text AS amount,
          pe.currency,
          pe.billable,
          pe.billed_at,
          pe.incurred_on::text AS incurred_on,
          pe.voucher_handoff_status,
          pe.finance_voucher_proposal_id,
          pe.finance_invoice_draft_id,
          EXISTS (
            SELECT 1
            FROM ludy_projects.project_cash_advance_settlement pcas
            WHERE pcas.org_id = pe.org_id
              AND pcas.expense_id = pe.id
          ) AS is_advance_linked
        FROM ludy_projects.project_expense pe
        JOIN ludy_projects.project p
          ON p.org_id = pe.org_id
         AND p.id = pe.project_id
        WHERE pe.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND pe.incurred_on <= ${expenseStaleCutoffVn}::date
          AND ${isBudgetManagerExpr}
          AND ${expenseConditionExpr}
        ORDER BY pe.incurred_on ASC, pe.id ASC
        LIMIT ${PROJECT_TODAY_EXPENSE_ALERT_LIMIT}`.execute(ctx.trx),
      sql<{
        request_id: string;
        project_id: string;
        owner_user_id: string | null;
        link_created_by: string | null;
        status: string;
        due_on: string;
      }>`
        SELECT
          pdr.id AS request_id,
          pdr.project_id,
          p.owner_user_id,
          pl.created_by AS link_created_by,
          pdr.status,
          pdr.due_on::text AS due_on
        FROM ludy_projects.portal_document_request pdr
        JOIN ludy_projects.project p
          ON p.org_id = pdr.org_id
         AND p.id = pdr.project_id
        JOIN ludy_projects.portal_link pl
          ON pl.org_id = pdr.org_id
         AND pl.id = pdr.portal_link_id
        WHERE pdr.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND pl.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now.toISOString()}::timestamptz
          AND pdr.status IN ('requested', 'reupload_requested')
          AND pdr.due_on IS NOT NULL
          AND pdr.due_on < ${todayVn}::date
          AND ${isPortalDocScopedExpr}
        ORDER BY pdr.due_on ASC, pdr.id ASC
        LIMIT ${PROJECT_TODAY_PORTAL_DOC_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS (Wave 33D Slice 3, #10494):
      // private projects invisible to the caller never enter this read; members only see own prior-week draft
      // entries unless they manage the project.
      sql<{
        entry_id: string;
        project_id: string;
        owner_user_id: string | null;
        user_id: string | null;
        approval_status: string;
        started_at: Date | string;
        submitted_at: Date | string | null;
        approved_at: Date | string | null;
        billable: boolean;
        billed_at: Date | string | null;
        finance_draft_id: string | null;
        duration_minutes: number;
        hourly_rate: string | null;
        currency: string;
      }>`
        WITH eligible AS NOT MATERIALIZED (
          SELECT
            te.id AS entry_id,
            te.project_id,
            p.owner_user_id,
            te.user_id,
            te.approval_status,
            te.started_at,
            te.submitted_at,
            te.approved_at,
            te.billable,
            te.billed_at,
            te.finance_draft_id,
            te.duration_minutes::int AS duration_minutes,
            te.hourly_rate::text AS hourly_rate,
            p.budget_currency AS currency,
            (${isBudgetManagerExpr}) AS is_manager
          FROM ludy_projects.time_entry te
          JOIN ludy_projects.project p
            ON p.org_id = te.org_id
           AND p.id = te.project_id
          WHERE te.org_id = ${ctx.orgId}::uuid
            AND p.org_id = ${ctx.orgId}::uuid
            AND NOT p.is_template
            AND p.status = 'active'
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
            )
        )
        (
          SELECT
            entry_id, project_id, owner_user_id, user_id, approval_status,
            started_at, submitted_at, approved_at, billable, billed_at,
            finance_draft_id, duration_minutes, hourly_rate, currency
          FROM eligible
          WHERE user_id = ${userId}::uuid
            AND approval_status = 'draft'
            AND started_at < ${currentWeekStart}
          ORDER BY started_at ASC, entry_id ASC
          LIMIT ${PROJECT_TODAY_TIMESHEET_LIMIT}
        )
        UNION ALL
        (
          SELECT
            entry_id, project_id, owner_user_id, user_id, approval_status,
            started_at, submitted_at, approved_at, billable, billed_at,
            finance_draft_id, duration_minutes, hourly_rate, currency
          FROM eligible
          WHERE is_manager
            AND approval_status = 'submitted'
            AND submitted_at IS NOT NULL
            AND submitted_at < ${pendingApprovalCutoff}
          ORDER BY submitted_at ASC, entry_id ASC
          LIMIT ${PROJECT_TODAY_TIMESHEET_LIMIT}
        )
        UNION ALL
        (
          SELECT
            entry_id, project_id, owner_user_id, user_id, approval_status,
            started_at, submitted_at, approved_at, billable, billed_at,
            finance_draft_id, duration_minutes, hourly_rate, currency
          FROM eligible
          WHERE is_manager
            AND approval_status = 'approved'
            AND billable IS TRUE
            AND billed_at IS NULL
            AND finance_draft_id IS NULL
            AND approved_at IS NOT NULL
            AND approved_at < ${unbilledStaleCutoff}
          ORDER BY approved_at ASC, entry_id ASC
          LIMIT ${PROJECT_TODAY_TIMESHEET_LIMIT}
        )`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 33B Slice 2, #10493).
      // Private projects invisible to the caller never enter this read; non-managing members and viewers receive [].
      sql<{
        change_order_id: string;
        project_id: string;
        owner_user_id: string | null;
        status: string;
        updated_at: Date | string;
      }>`
        SELECT
          pco.id AS change_order_id,
          pco.project_id,
          p.owner_user_id,
          pco.status,
          pco.updated_at
        FROM ludy_projects.project_change_order pco
        JOIN ludy_projects.project p
          ON p.org_id = pco.org_id
         AND p.id = pco.project_id
        WHERE pco.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND pco.status = 'sent'
          AND pco.updated_at < ${changeOrderStaleCutoff}
          AND ${isBudgetManagerExpr}
        ORDER BY pco.updated_at ASC, pco.id ASC
        LIMIT ${PROJECT_TODAY_CHANGE_ORDER_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only profitability rows (Wave 34B Slice 2, #10648).
      // Viewers already returned [] above, so ctx.role is narrowed to owner/admin/member here.
      loadPortfolioProfitabilityData(ctx, { status: ['active'] }, todayVn),
      // Strictly caller ludy_tenant RLS & manager-only non-private active project eSign links (Wave 34A Slice 2, #10676).
      // Skipped entirely when Sign is disabled so zero sign.* queries ever run.
      signActive
        ? sql<{
            envelope_id: string;
            project_id: string;
            owner_user_id: string | null;
          }>`
            SELECT DISTINCT envelope_id, project_id, owner_user_id
            FROM (
              SELECT
                pco.esign_envelope_id::text AS envelope_id,
                pco.project_id,
                p.owner_user_id
              FROM ludy_projects.project_change_order pco
              JOIN ludy_projects.project p
                ON p.org_id = pco.org_id
               AND p.id = pco.project_id
              WHERE pco.org_id = ${ctx.orgId}::uuid
                AND p.org_id = ${ctx.orgId}::uuid
                AND NOT p.is_template
                AND p.status = 'active'
                AND p.visibility <> 'private'
                AND pco.status IN ('draft', 'sent')
                AND pco.esign_envelope_id IS NOT NULL
                AND ${isBudgetManagerExpr}
              UNION ALL
              SELECT
                (hp.snapshot_json -> 'esign' ->> 'envelopeId') AS envelope_id,
                hp.project_id,
                p.owner_user_id
              FROM ludy_projects.project_handover_pack hp
              JOIN ludy_projects.project p
                ON p.org_id = hp.org_id
               AND p.id = hp.project_id
              WHERE hp.org_id = ${ctx.orgId}::uuid
                AND p.org_id = ${ctx.orgId}::uuid
                AND NOT p.is_template
                AND p.status = 'active'
                AND p.visibility <> 'private'
                AND hp.snapshot_json -> 'esign' ->> 'envelopeId' IS NOT NULL
                AND ${isBudgetManagerExpr}
              UNION ALL
              SELECT
                pm.acceptance_envelope_id::text AS envelope_id,
                pm.project_id,
                p.owner_user_id
              FROM ludy_projects.project_milestone pm
              JOIN ludy_projects.project p
                ON p.org_id = pm.org_id
               AND p.id = pm.project_id
              WHERE pm.org_id = ${ctx.orgId}::uuid
                AND p.org_id = ${ctx.orgId}::uuid
                AND NOT p.is_template
                AND p.status = 'active'
                AND p.visibility <> 'private'
                AND pm.status <> 'archived'
                AND pm.acceptance_envelope_id IS NOT NULL
                AND ${isBudgetManagerExpr}
            ) linked
            ORDER BY envelope_id ASC
            LIMIT ${PROJECT_TODAY_ESIGN_LINK_LIMIT}`.execute(ctx.trx)
        : Promise.resolve({
            rows: [] as Array<{ envelope_id: string; project_id: string; owner_user_id: string | null }>,
          }),
      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 35A Slice 2, #10870).
      // Uses portal_csat_rating_project_recovery_idx; bounded to LIMIT 200; excludes archived/template projects.
      sql<{
        rating_id: string;
        project_id: string;
        owner_user_id: string | null;
        rating: number;
        recovery_status: string;
      }>`
        SELECT
          r.id AS rating_id,
          r.project_id,
          p.owner_user_id,
          r.rating::int AS rating,
          r.recovery_status
        FROM ludy_projects.portal_csat_rating r
        JOIN ludy_projects.project p
          ON p.org_id = r.org_id
         AND p.id = r.project_id
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status <> 'archived'
          AND r.rating <= 3
          AND r.recovery_status = 'needs_recovery'
          AND ${isBudgetManagerExpr}
        ORDER BY r.created_at DESC, r.id ASC
        LIMIT ${PROJECT_TODAY_PORTAL_CSAT_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 37C Slice 1, #11829).
      // Bounded LIMIT 200; excludes archived/template projects; includes completed projects in post-handover warranty.
      sql<{
        warranty_id: string;
        project_id: string;
        owner_user_id: string | null;
        status: string;
        warranty_end_on: string;
        retention_amount: string;
        retention_currency: string;
        retention_status: string;
        retention_release_due_on: string | null;
      }>`
        SELECT
          w.id AS warranty_id,
          w.project_id,
          p.owner_user_id,
          w.status,
          w.warranty_end_on::text AS warranty_end_on,
          w.retention_amount::text AS retention_amount,
          w.retention_currency,
          w.retention_status,
          w.retention_release_due_on::text AS retention_release_due_on
        FROM ludy_projects.project_warranty w
        JOIN ludy_projects.project p
          ON p.org_id = w.org_id
         AND p.id = w.project_id
        WHERE w.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status <> 'archived'
          AND w.status <> 'voided'
          AND ${isBudgetManagerExpr}
          AND (
            (
              w.retention_status = 'held'
              AND w.retention_amount > 0
              AND w.retention_release_due_on IS NOT NULL
              AND w.retention_release_due_on <= ${retentionDueCutoffVn}::date
            )
            OR (
              w.status = 'active'
              AND w.warranty_end_on >= ${todayVn}::date
              AND w.warranty_end_on <= ${warrantyExpiringCutoffVn}::date
            )
          )
        ORDER BY w.warranty_end_on ASC, w.id ASC
        LIMIT ${PROJECT_TODAY_WARRANTY_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only visibility (Wave 37C Slice 1, #11829).
      // Bounded LIMIT 200; excludes archived/template projects; returns zero PII.
      sql<{
        snag_id: string;
        project_id: string;
        owner_user_id: string | null;
        status: string;
        sla_due_at: Date | string | null;
      }>`
        SELECT
          s.id AS snag_id,
          s.project_id,
          p.owner_user_id,
          s.status,
          s.sla_due_at
        FROM ludy_projects.project_snag s
        JOIN ludy_projects.project p
          ON p.org_id = s.org_id
         AND p.id = s.project_id
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status <> 'archived'
          AND s.status IN ('open', 'in_progress')
          AND s.sla_due_at IS NOT NULL
          AND s.sla_due_at < ${now.toISOString()}::timestamptz
          AND ${isBudgetManagerExpr}
        ORDER BY s.sla_due_at ASC, s.id ASC
        LIMIT ${PROJECT_TODAY_SNAG_SLA_LIMIT}`.execute(ctx.trx),
      loadTriageReadyToNotifyCount(ctx.trx, ctx.orgId, userId, ctx.role),
    ]);

    const budgetRows: ProjectTodayBudgetRow[] = budgetAggRes.rows.map((r) => ({
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      billingMode: r.billing_mode as ProjectBillingMode | null,
      budgetAmount: r.budget_amount,
      budgetCurrency: r.budget_currency as ProjectBudgetCurrency,
      budgetHours: r.budget_hours,
      billableMinutes: Number(r.billable_minutes ?? 0),
      spentAmount: r.spent_amount ?? '0',
      defaultHourlyCostRate: r.default_hourly_cost_rate,
      laborMinutesTotal: Number(r.labor_minutes_total ?? 0),
      laborCostAmount: r.labor_cost_amount ?? '0',
      expenseTotalAmount: r.expense_total_amount ?? '0',
      expenseCount: Number(r.expense_count ?? 0),
      materialCostAmount: r.material_cost_amount ?? '0',
      materialIssueCount: Number(r.material_issue_count ?? 0),
      hasProvisionalMaterialCost: Boolean(r.has_provisional_material_cost),
      hasExplicitCostRate: Boolean(r.has_explicit_cost_rate),
    }));

    let okrSlipRows: ProjectTodayOkrSlipRow[] = [];
    if (okrSlipRes.rows.length > 0 && (await hrModuleAvailable(ctx))) {
      const objectiveIds = Array.from(new Set(okrSlipRes.rows.map((r) => r.hr_okr_objective_id))).slice(0, 200);
      const { hrAvailable, objectives } = await fetchHrOkrAlignment(ctx, {
        includeArchived: false,
        objectiveIds,
      });
      if (hrAvailable && objectives.length > 0) {
        const activeObjectiveIds = new Set(
          objectives
            .filter((o) => o.scope === 'company' && o.status !== 'completed' && o.status !== 'archived')
            .map((o) => o.id),
        );
        okrSlipRows = okrSlipRes.rows
          .filter((r) => activeObjectiveIds.has(r.hr_okr_objective_id))
          .map((r) => ({
            projectId: r.project_id,
            ownerUserId: r.owner_user_id,
            hrOkrObjectiveId: r.hr_okr_objective_id,
            healthStatus: (r.health_status ?? null) as ProjectHealthStatus | null,
            targetOn: r.target_on,
            overdueTasks: Number(r.overdue_tasks ?? 0),
            slippingMilestones: Number(r.slipping_milestones ?? 0),
            billingMode: r.billing_mode as ProjectBillingMode | null,
            budgetAmount: r.budget_amount,
            budgetCurrency: r.budget_currency as ProjectBudgetCurrency,
            budgetHours: r.budget_hours,
            billableMinutes: Number(r.billable_minutes ?? 0),
            spentAmount: r.spent_amount ?? '0',
          }));
      }
    }

    let totalCount: number | undefined;
    if (rows.length === PROJECT_TODAY_ROW_LIMIT) {
      const countRow = await base.select(sql<string>`count(DISTINCT t.id)::text`.as('total')).executeTakeFirst();
      totalCount = Number(countRow?.total ?? rows.length);
    }

    const milestoneBillingRows: ProjectTodayMilestoneBillingRow[] = milestoneBillingRes.rows.map((r) => ({
      milestoneId: r.milestone_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      status: r.status as ProjectMilestoneStatus,
      billableAmount: r.billable_amount,
      billingCurrency: r.billing_currency as ProjectBudgetCurrency,
      billingStatus: r.billing_status as ProjectMilestoneBillingStatus,
      billingDueOn: r.billing_due_on,
      acceptedAt: r.accepted_at,
      billedAmount: r.billed_amount,
      collectedAmount: r.collected_amount,
      taskCount: Number(r.task_count ?? 0),
      doneTaskCount: Number(r.done_task_count ?? 0),
    }));

    const expenseRows: ProjectTodayExpenseRow[] = expenseAlertRes.rows.map((r) => ({
      expenseId: r.expense_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      amount: r.amount,
      currency: r.currency as ProjectBudgetCurrency,
      billable: Boolean(r.billable),
      billedAt: r.billed_at,
      incurredOn: r.incurred_on,
      voucherHandoffStatus: r.voucher_handoff_status as ProjectExpenseVoucherHandoffStatus,
      financeVoucherProposalId: r.finance_voucher_proposal_id,
      financeInvoiceDraftId: r.finance_invoice_draft_id,
      isAdvanceLinked: Boolean(r.is_advance_linked),
    }));

    const portalDocRequestRows: ProjectTodayPortalDocRequestRow[] = portalDocRequestRes.rows
      .filter((r) => r.status === 'requested' || r.status === 'reupload_requested')
      .map((r) => ({
        requestId: r.request_id,
        projectId: r.project_id,
        ownerUserId: r.owner_user_id,
        linkCreatedBy: r.link_created_by,
        status: r.status as 'requested' | 'reupload_requested',
        dueOn: r.due_on,
      }));

    const timesheetRows: ProjectTodayTimesheetRow[] = timesheetAlertRes.rows.map((r) => ({
      entryId: r.entry_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      userId: r.user_id,
      approvalStatus: r.approval_status as ProjectTimeApprovalStatus,
      startedAt: r.started_at,
      submittedAt: r.submitted_at,
      approvedAt: r.approved_at,
      billable: Boolean(r.billable),
      billedAt: r.billed_at,
      financeDraftId: r.finance_draft_id,
      durationMinutes: Number(r.duration_minutes ?? 0),
      hourlyRate: r.hourly_rate,
      currency: r.currency as ProjectBudgetCurrency,
    }));

    const changeOrderRows: ProjectTodayChangeOrderRow[] = changeOrderRes.rows
      .filter((r) => r.status === 'sent')
      .map((r) => ({
        changeOrderId: r.change_order_id,
        projectId: r.project_id,
        ownerUserId: r.owner_user_id,
        status: 'sent' as const,
        updatedAt: r.updated_at,
      }));

    const profitabilityRows: ProjectTodayProfitabilityRow[] = profitabilityRes.projects.map((p) => ({
      projectId: p.projectId,
      ownerUserId: p.ownerUserId,
      marginHealth: p.marginHealth,
      recognizedRevenueAmount: p.recognizedRevenueAmount,
    }));

    let esignUnsignedRows: ProjectTodayEsignRow[] = [];
    if (signActive && linkedEsignRes.rows.length > 0) {
      const linkedByEnvelopeId = new Map<string, { projectId: string; ownerUserId: string | null }>();
      for (const link of linkedEsignRes.rows) {
        if (!linkedByEnvelopeId.has(link.envelope_id)) {
          linkedByEnvelopeId.set(link.envelope_id, {
            projectId: link.project_id,
            ownerUserId: link.owner_user_id,
          });
        }
      }
      try {
        type SignEnvelopeListItem = {
          id: string;
          status: string;
          sourceId: string | null;
          sentAt: string | null;
          updatedAt: string;
        };
        type SignEnvelopeListResult = {
          items: ReadonlyArray<SignEnvelopeListItem>;
          hasMore?: boolean;
        };
        const ESIGN_PAGE_LIMIT = 100;
        const ESIGN_MAX_PAGES = 10;
        const matchedIds = new Set<string>();
        const fetchOpenStatus = async (status: 'sent' | 'in_progress'): Promise<SignEnvelopeListItem[]> => {
          const collected: SignEnvelopeListItem[] = [];
          for (let page = 0; page < ESIGN_MAX_PAGES; page += 1) {
            if (matchedIds.size >= linkedByEnvelopeId.size) break;
            const res = await ctx.query<SignEnvelopeListResult>('sign.envelope.list', {
              sourceKind: 'project_acceptance',
              status,
              limit: ESIGN_PAGE_LIMIT,
              offset: page * ESIGN_PAGE_LIMIT,
            });
            if (res.status !== 'ok') break;
            for (const env of res.value.items) {
              if (linkedByEnvelopeId.has(env.id)) {
                matchedIds.add(env.id);
                collected.push(env);
              }
            }
            if (!res.value.hasMore || res.value.items.length < ESIGN_PAGE_LIMIT) break;
          }
          return collected;
        };
        // Query only open unsigned statuses ('sent' and 'in_progress'), paginating up to 1,000 per status while stopping early once all linked envelopes are covered.
        const [sentItems, inProgressItems] = await Promise.all([
          fetchOpenStatus('sent'),
          fetchOpenStatus('in_progress'),
        ]);
        const openEnvelopes = [...sentItems, ...inProgressItems];
        esignUnsignedRows = openEnvelopes.flatMap((env) => {
          if (env.status !== 'sent' && env.status !== 'in_progress') return [];
          const linked = linkedByEnvelopeId.get(env.id);
          if (!linked) return [];
          if (env.sourceId !== linked.projectId) return [];
          return [
            {
              envelopeId: env.id,
              projectId: linked.projectId,
              ownerUserId: linked.ownerUserId,
              status: env.status,
              sentAt: env.sentAt,
              updatedAt: env.updatedAt,
            },
          ];
        });
      } catch {
        // Fail closed if Sign became disabled or denied mid-request; never break projects.today.
        esignUnsignedRows = [];
      }
    }

    const portalCsatRows: ProjectTodayPortalCsatRow[] = portalCsatRes.rows.map((r) => ({
      ratingId: r.rating_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      rating: Number(r.rating),
      recoveryStatus: r.recovery_status,
    }));

    const warrantyRows: ProjectTodayWarrantyRow[] = warrantyAlertRes.rows.map((r) => ({
      warrantyId: r.warranty_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      status: r.status,
      warrantyEndOn: r.warranty_end_on,
      retentionAmount: r.retention_amount,
      retentionCurrency: r.retention_currency as ProjectBudgetCurrency,
      retentionStatus: r.retention_status,
      retentionReleaseDueOn: r.retention_release_due_on,
    }));

    const snagSlaRows: ProjectTodaySnagSlaRow[] = snagSlaAlertRes.rows.map((r) => ({
      snagId: r.snag_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      status: r.status,
      slaDueAt: r.sla_due_at,
    }));

    return projectsTodayItemsOf(rows, {
      userId,
      role: ctx.role,
      now,
      budgetRows,
      profitabilityRows,
      okrSlipRows,
      milestoneBillingRows,
      retainerRows,
      expenseRows,
      portalDocRequestRows,
      timesheetRows,
      changeOrderRows,
      esignUnsignedRows,
      portalCsatRows,
      warrantyRows,
      snagSlaRows,
      triageReadyToNotifyCount,
      financeActive,
      ...(totalCount === undefined ? {} : { totalCount }),
    });
  },
});

export interface ProjectsMobileDailyBriefStatus {
  role: MemberRole | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

/**
 * Read-only AI status gate for Wave 31A Slice 3 (@Vy Mobile Daily Brief, #10137).
 * Checks caller role (viewers cannot spend AI budget), org/module/global AI kill switch, and projects AI budget.
 * Emits zero PII and performs zero DB writes.
 */
export const projectsMobileDailyBriefStatus = defineQuery({
  name: 'projects.mobile.daily_brief_status',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ProjectsMobileDailyBriefStatus> => {
    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    if (!aiAllowed) {
      return {
        role: ctx.role,
        aiAllowed: false,
        aiStopped: false,
        aiBudgetSpent: false,
      };
    }

    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'projects'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'projects', NULL::uuid) AS budget_spent`.execute(ctx.trx);
    const gate = aiGateRes.rows[0];
    return {
      role: ctx.role,
      aiAllowed: true,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

// Deterministic 0-LLM PII-free Ready-to-Notify alert for completed conversation triage tickets (Wave 35B S1, #10805).
// Actor-scoped (canManageProject OR triagedBy === userId OR assigned seat holder === userId; viewers return 0).
export function countTriageReadyToNotifyItems(
  rows: readonly ProjectTodayTriageNotifyRow[],
  role: MemberRole | null,
  userId: string,
): number {
  if (role === null || role === 'viewer') return 0;
  const seenIds = new Set<string>();
  for (const r of rows) {
    const inScope =
      canManageProject(role, userId, r.ownerUserId) ||
      r.triagedBy === userId ||
      r.assigneeHolderUserId === userId;
    if (!inScope) continue;
    seenIds.add(r.triageItemId);
  }
  return seenIds.size;
}

function buildTriageReadyToNotifyTodayItem(count: number): PrioritizedItem | null {
  if (count <= 0) return null;
  return {
    priority: 1,
    sortMs: -count,
    dedupeKey: 'triage-ready-to-notify',
    taskId: '',
    projectId: '',
    item: {
      kind: 'flag',
      app: 'projects',
      id: 'triage-ready-to-notify',
      title: { key: 'projects.triageReadyToNotify', params: { count } },
      count,
      severity: 'warn',
      href: '/projects?tab=triage&notify=pending',
    },
  };
}

async function loadTriageReadyToNotifyCount(
  trx: QueryContext['trx'],
  orgId: string,
  userId: string,
  role: MemberRole | null,
): Promise<number> {
  if (role === null || role === 'viewer') return 0;
  const isAdminOrOwner = role === 'owner' || role === 'admin';
  const res = await sql<{ count: number }>`
    SELECT COUNT(DISTINCT pti.id)::int AS count
    FROM ludy_projects.project_triage_item pti
    JOIN ludy_projects.project p
      ON p.org_id = pti.org_id
     AND p.id = pti.project_id
    JOIN ludy_kernel.task t
      ON t.org_id = pti.org_id
     AND t.id = COALESCE(pti.accepted_task_id, pti.merged_into_task_id)
    LEFT JOIN ludy_kernel.position pos
      ON pos.org_id = t.org_id
     AND pos.id = t.assignee_position_id
    WHERE pti.org_id = ${orgId}::uuid
      AND p.org_id = ${orgId}::uuid
      AND NOT p.is_template
      AND p.status = 'active'
      AND pti.source_type = 'kernel.conversation'
      AND pti.source_id IS NOT NULL
      AND pti.client_notified_at IS NULL
      AND (pti.accepted_task_id IS NOT NULL OR pti.merged_into_task_id IS NOT NULL)
      AND t.status = 'done'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.conversation c
        WHERE c.org_id = pti.org_id
          AND c.id = pti.source_id
      )
      AND (
        ${isAdminOrOwner}
        OR p.owner_user_id = ${userId}::uuid
        OR pti.triaged_by = ${userId}::uuid
        OR (pos.status IS NOT NULL AND pos.status <> 'archived' AND pos.holder_user_id = ${userId}::uuid)
      )`.execute(trx);

  return Number(res.rows[0]?.count ?? 0);
}
