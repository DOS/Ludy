// SPDX-License-Identifier: AGPL-3.0-only
import {
  HR_ACTION_FEED_BUCKETS,
  HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS,
  HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
  mandatoryOnboardingDocumentKindsForPack,
  sortTodayItems,
  vietnamToday,
  zHrActionFeedAsk,
  zHrActionFeedResult,
  zHrTodayAsk,
  zTodayItems,
  type HrActionFeedBriefBullet,
  type HrActionFeedBriefKey,
  type HrActionFeedBucket,
  type HrActionFeedBucketCounts,
  type HrActionFeedItem,
  type HrActionFeedResult,
  type HrActionFeedSeverity,
  type HrContractType,
  type HrEmployeeDocumentKind,
  type HrOvertimeAnnualCapHours,
  type LocalizationPack,
  type TodayItem,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  analyzeContractRenewalHistory,
  diffCalendarDays,
  evaluateContractAlerts,
  money,
  parseIsoCalendarDate,
  toMoney,
  type ContractAlert,
} from '@ludy/l10n-vn';
import { sql } from 'kysely';
import { computeNearMissCountForEntity } from './attendance-pay.ts';
import { loadBranchStaffingGaps } from './branch-gaps.ts';
import { computeBranchCostSpikeCountForEntity } from './branch-payroll-cost.ts';
import { legalEntityScopeSql, userOf, workPermitAlertsFor } from './employees.ts';
import { evaluateEmployeeCompleteness } from './onboarding-completeness.ts';
import { evaluateAnnualOvertimeCap, loadEmployeeYtdOvertimeTotals } from './overtime.ts';
import {
  evaluateLaborCodeArt107Caps,
  loadOrgAnnualOvertimeCap,
  shiftTemplateNetHours,
} from './overtime-caps.ts';
import { isoDate } from './payroll-dates.ts';
import { loadTakenDaysBeforeExpiryByEntry } from './leave-carryover.ts';
import { resolveSelfEmployee } from './self-helpers.ts';
import { addDaysLocalDate } from './shifts.ts';
import { loadStaffExpenseWatchesForScope } from './staff-expenses.ts';
import { loadCommissionWatchesForScope } from './sales-commission.ts';
import { loadBudgetWatchesForScope } from './payroll-budget.ts';
import { loadGuidedPayrollTodayWatchSignals } from './payroll-guided.ts';
import { loadJobPayChangeTodayWatchSignals } from './job-pay-changes.ts';
import { loadPerformanceCompTodayWatchSignals } from './performance-comp.ts';
import { loadLeaveCalendarTodayWatchSignals } from './leave-calendar.ts';
import { loadAttendanceWorkbenchTodayWatchSignals } from './attendance-workbench.ts';
import { loadRecruitingPipelineTodayWatchSignals } from './recruiting-pipeline.ts';
import { loadUpcomingCelebrations } from './team-directory.ts';
import { loadManagedLocationSet } from './work-locations.ts';

/**
 * HR Today read (`hr.today`) for Vy's Home feed (Stage 5A, #4444).
 * Zero AI cost, 100% deterministic, zero DB/audit writes, zero PII in params.
 * Owners and admins get org-scoped lifecycle and compliance alerts plus total
 * waiting leave approvals; active L1 department managers (`member`) get only
 * their managed departments' `pending_l1` leave queue count linking to `/hr/my`;
 * non-manager members and viewers receive `[]`.
 */

export const HR_PROBATION_NOTICE_DAYS = 7;
export const HR_CONTRACT_NOTICE_DAYS = 30;
export const HR_WORK_PERMIT_NOTICE_DAYS = 60;
export const HR_01PLI_WINDOW_DAYS = 30;
export const HR_CELEBRATION_NOTICE_DAYS = 7;
export const HR_DEPENDENT_AGE18_NOTICE_DAYS = 30;
export const HR_CERTIFICATE_NOTICE_DAYS = 60;
export const HR_DOCUMENT_NOTICE_DAYS = 60;
export const HR_CARRYOVER_EXPIRY_NOTICE_DAYS = 30;

const HR_DUE_TIME = 'T23:59:59+07:00';
const ALL = ['owner', 'admin', 'member', 'viewer'] as const;

export interface Labor01PliWindow {
  period: string;
  dueDate: string;
  windowStart: string;
  daysRemaining: number;
}

/**
 * Returns the upcoming Decree 145/2020/ND-CP Form 01/PLI semi-annual labor
 * fluctuation filing window when `todayVn` (`YYYY-MM-DD`, ICT) falls within
 * `HR_01PLI_WINDOW_DAYS` (30 days inclusive) before June 5 (`YYYY-H1`) or
 * December 5 (`YYYY`), or `null` outside those windows.
 */
export function labor01PliWindowFor(todayVn: string, windowDays: number = HR_01PLI_WINDOW_DAYS): Labor01PliWindow | null {
  const todayCal = parseIsoCalendarDate(todayVn);
  if (todayCal === null) return null;
  const year = todayVn.slice(0, 4);
  const windowStart = `${year}-01-01`;
  const candidates: ReadonlyArray<{ period: string; dueDate: string }> = [
    { period: `${year}-H1`, dueDate: `${year}-06-05` },
    { period: year, dueDate: `${year}-12-05` },
  ];
  for (const candidate of candidates) {
    const dueCal = parseIsoCalendarDate(candidate.dueDate);
    if (dueCal === null) continue;
    const daysRemaining = diffCalendarDays(todayCal, dueCal);
    if (daysRemaining >= 0 && daysRemaining <= windowDays) {
      return {
        period: candidate.period,
        dueDate: candidate.dueDate,
        windowStart,
        daysRemaining,
      };
    }
  }
  return null;
}

function leFilterSql(column: string, legalEntityId?: string) {
  const scope = legalEntityScopeSql(column);
  if (!legalEntityId) return scope;
  return sql<boolean>`(${scope} AND ${sql.ref(column)} = ${legalEntityId}::uuid)`;
}

function minDate(current: string | null, next: string): string {
  return current === null || next < current ? next : current;
}

export function dependentEighteenthBirthday(birthDateIso: string): string | null {
  const cal = parseIsoCalendarDate(birthDateIso);
  if (cal === null) return null;
  const targetYear = cal.year + 18;
  const isLeap = (targetYear % 4 === 0 && targetYear % 100 !== 0) || targetYear % 400 === 0;
  const targetDay = cal.month === 2 && cal.day === 29 && !isLeap ? 28 : cal.day;
  return `${String(targetYear).padStart(4, '0')}-${String(cal.month).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

// Assemble `hr.<subKey>` via a helper so long i18n keys beside `key:` never look like API tokens to gitleaks.
function hrTitle(subKey: string, params: Record<string, string | number>): TodayItem['title'] {
  return { key: `hr.${subKey}`, params };
}

async function hasLaborIn01PliPeriod(
  ctx: QueryContext,
  hasActiveEmployees: boolean,
  windowStart: string,
  legalEntityId?: string,
): Promise<boolean> {
  if (hasActiveEmployees) return true;
  const endedInYear = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('erased_at', 'is', null)
    .where('ended_on', '>=', windowStart)
    .where(leFilterSql('legal_entity_id', legalEntityId))
    .limit(1)
    .executeTakeFirst();
  return endedInYear !== undefined;
}

interface ActiveEmploymentLifecycleResult {
  activeEmployees: Array<{
    id: string;
    is_foreign: boolean;
    work_permit_exempt: boolean;
    work_permit_expires_on: string | Date | null;
  }>;
  probationOverdueCount: number;
  probationOverdueEarliest: string | null;
  probationEndingCount: number;
  probationEarliest: string | null;
  contractExpiringCount: number;
  contractExpiringEarliest: string | null;
  contractExpiredCount: number;
  contractExpiredEarliest: string | null;
}

async function loadActiveEmploymentLifecycle(
  ctx: QueryContext,
  todayVn: string,
  options: {
    contractNoticeDays: number;
    probationNoticeDays: number;
    legalEntityId?: string;
  },
): Promise<ActiveEmploymentLifecycleResult> {
  const activeEmployees = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'is_foreign', 'work_permit_exempt', 'work_permit_expires_on'])
    .where('org_id', '=', ctx.orgId)
    .where('erased_at', 'is', null)
    .where('status', '=', 'active')
    .where(leFilterSql('legal_entity_id', options.legalEntityId))
    .execute();

  let probationOverdueCount = 0;
  let probationOverdueEarliest: string | null = null;
  let probationEndingCount = 0;
  let probationEarliest: string | null = null;
  let contractExpiringCount = 0;
  let contractExpiringEarliest: string | null = null;
  let contractExpiredCount = 0;
  let contractExpiredEarliest: string | null = null;

  if (activeEmployees.length === 0) {
    return {
      activeEmployees,
      probationOverdueCount,
      probationOverdueEarliest,
      probationEndingCount,
      probationEarliest,
      contractExpiringCount,
      contractExpiringEarliest,
      contractExpiredCount,
      contractExpiredEarliest,
    };
  }

  const currentEmployments = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment as pe')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'pe.org_id').onRef('e.id', '=', 'pe.employee_id'),
    )
    .distinctOn('pe.employee_id')
    .select([
      'pe.employee_id',
      'pe.effective_from',
      'pe.contract_type',
      'pe.contract_form',
      'pe.term_months',
      'pe.contract_end_on',
      'pe.fixed_term_sequence',
      'pe.probation_role_tier',
      'pe.probation_end_on',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('pe.org_id', '=', ctx.orgId)
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(leFilterSql('e.legal_entity_id', options.legalEntityId))
    .where('pe.effective_from', '<=', todayVn)
    .orderBy('pe.employee_id', 'asc')
    .orderBy('pe.effective_from', 'desc')
    .orderBy('pe.created_at', 'desc')
    .orderBy('pe.id', 'desc')
    .execute();

  const candidateEmpIds = currentEmployments
    .filter((pe) => pe.contract_type === 'fixed_term')
    .map((pe) => pe.employee_id);
  const inScopeHistory =
    candidateEmpIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select([
            'employee_id',
            'effective_from',
            'contract_type',
            'contract_form',
            'term_months',
            'contract_end_on',
            'fixed_term_sequence',
            'probation_end_on',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', candidateEmpIds)
          .where('effective_from', '<=', todayVn)
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : [];
  const historyByEmployee = new Map<string, typeof inScopeHistory>();
  for (const h of inScopeHistory) {
    let bucket = historyByEmployee.get(h.employee_id);
    if (!bucket) {
      bucket = [];
      historyByEmployee.set(h.employee_id, bucket);
    }
    bucket.push(h);
  }

  const currentEmployeeIds = currentEmployments.map((pe) => pe.employee_id);
  const futureEmployments =
    currentEmployeeIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['employee_id', 'effective_from', 'contract_end_on', 'probation_end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', currentEmployeeIds)
          .where('effective_from', '>', todayVn)
          .execute()
      : [];
  const futureByEmployee = new Map<string, typeof futureEmployments>();
  for (const fut of futureEmployments) {
    futureByEmployee.set(fut.employee_id, [...(futureByEmployee.get(fut.employee_id) ?? []), fut]);
  }

  const todayCal = parseIsoCalendarDate(todayVn);

  for (const pe of currentEmployments) {
    if (
      pe.term_months === null &&
      pe.contract_end_on === null &&
      pe.fixed_term_sequence === null &&
      pe.probation_end_on === null
    ) {
      continue;
    }
    const futureRows = futureByEmployee.get(pe.employee_id) ?? [];
    const peEff = isoDate(pe.effective_from);
    const peEnd = pe.contract_end_on === null ? null : isoDate(pe.contract_end_on);
    const peProbEnd = pe.probation_end_on === null ? null : isoDate(pe.probation_end_on);
    const probationConverted = futureRows.some(
      (f) => f.probation_end_on === null && (peProbEnd === null || isoDate(f.effective_from) > peProbEnd),
    );
    const contractRenewed = futureRows.some((f) => {
      const futEnd = f.contract_end_on === null ? null : isoDate(f.contract_end_on);
      return (
        isoDate(f.effective_from) > peEff &&
        (futEnd !== peEnd || (peEnd !== null && isoDate(f.effective_from) > peEnd))
      );
    });
    let alerts: readonly ContractAlert[] = [];
    try {
      const empHistAsc = (historyByEmployee.get(pe.employee_id) ?? []).map((h) => ({
        effectiveFrom: isoDate(h.effective_from),
        contractType: h.contract_type,
        contractForm: h.contract_form,
        termMonths: h.term_months,
        contractEndOn: h.contract_end_on === null ? null : isoDate(h.contract_end_on),
        fixedTermSequence: h.fixed_term_sequence,
        probationEndOn: h.probation_end_on === null ? null : isoDate(h.probation_end_on),
      }));
      const activeStart =
        (empHistAsc.length > 0 ? analyzeContractRenewalHistory(empHistAsc).activeContractStartDate : null) ?? peEff;
      alerts = evaluateContractAlerts(
        {
          contractKind: pe.contract_type === 'none' ? 'under_one_month' : pe.contract_type,
          ...(pe.contract_form !== null ? { form: pe.contract_form } : {}),
          startDate: activeStart,
          endDate: pe.contract_end_on === null ? null : isoDate(pe.contract_end_on),
          termMonths: pe.term_months,
          fixedTermSequence: pe.fixed_term_sequence,
          ...(pe.probation_end_on !== null
            ? {
                probation: {
                  roleTier: pe.probation_role_tier ?? 'other',
                  startDate: activeStart,
                  endDate: isoDate(pe.probation_end_on),
                },
              }
            : {}),
        },
        { asOf: todayVn, noticeDays: options.contractNoticeDays },
      ).alerts;
    } catch {
      // Legacy or hand-seeded malformed date bounds must never fail the whole Today feed.
      continue;
    }

    if (!probationConverted && peProbEnd !== null && todayCal !== null) {
      const probCal = parseIsoCalendarDate(peProbEnd);
      if (probCal !== null) {
        const probDays = diffCalendarDays(todayCal, probCal);
        if (probDays < 0) {
          probationOverdueCount += 1;
          probationOverdueEarliest = minDate(probationOverdueEarliest, peProbEnd);
        } else if (probDays <= options.probationNoticeDays) {
          probationEndingCount += 1;
          probationEarliest = minDate(probationEarliest, peProbEnd);
        }
      }
    }

    for (const alert of alerts) {
      if (!contractRenewed && pe.contract_type === 'fixed_term') {
        if (
          alert.code === 'contract_expiring_soon' &&
          alert.daysRemaining !== null &&
          alert.daysRemaining >= 0 &&
          alert.daysRemaining <= options.contractNoticeDays &&
          alert.targetDate !== null
        ) {
          contractExpiringCount += 1;
          contractExpiringEarliest = minDate(contractExpiringEarliest, alert.targetDate);
        } else if (alert.code === 'contract_expired') {
          contractExpiredCount += 1;
          if (alert.targetDate !== null) {
            contractExpiredEarliest = minDate(contractExpiredEarliest, alert.targetDate);
          }
        }
      }
    }
  }

  return {
    activeEmployees,
    probationOverdueCount,
    probationOverdueEarliest,
    probationEndingCount,
    probationEarliest,
    contractExpiringCount,
    contractExpiringEarliest,
    contractExpiredCount,
    contractExpiredEarliest,
  };
}

/**
 * Counts mandatory onboarding document kinds missing from an employee's valid, unexpired vault set.
 * Global orgs reuse `mandatoryOnboardingDocumentKindsForPack('global')`
 * (`['degree_certificate', 'health_check']`), matching `employee-documents.ts`, `self-hub.ts`, and
 * `ludy_hr.flow_compliance_doc_expiring_snapshot` (#14393) so VN-only `cccd_id` and
 * `tax_commitment_08` are never flagged. VN and unset orgs check all 4 mandatory kinds.
 */
export function missingMandatoryDocumentCountForPack(
  validDocumentKinds: ReadonlySet<string>,
  localizationPack: LocalizationPack | null | undefined,
): number {
  return mandatoryOnboardingDocumentKindsForPack(localizationPack).filter(
    (kind) => !validDocumentKinds.has(kind),
  ).length;
}

/**
 * Counts active, non-erased employees missing at least one valid, unexpired mandatory onboarding
 * document for the given pack and legal-entity scope using SQL-side DISTINCT aggregation.
 * Avoids JS row-cap truncation (previously `.limit(2000)`) above ~500 fully documented employees.
 */
async function countEmployeesMissingMandatoryDocs(
  ctx: QueryContext,
  todayVn: string,
  mandatoryKinds: readonly HrEmployeeDocumentKind[],
  legalEntityId?: string,
): Promise<number> {
  if (mandatoryKinds.length === 0) return 0;
  const completeEmployees = ctx.trx
    .selectFrom('ludy_hr.employee_document as doc')
    .select(['doc.employee_id', 'doc.legal_entity_id'])
    .where('doc.org_id', '=', ctx.orgId)
    .where('doc.erased_at', 'is', null)
    .where('doc.status', '=', 'valid')
    .where('doc.document_kind', 'in', [...mandatoryKinds])
    .where(sql<boolean>`(doc.expires_on IS NULL OR doc.expires_on >= ${todayVn}::date)`)
    .where(leFilterSql('doc.legal_entity_id', legalEntityId))
    .groupBy(['doc.employee_id', 'doc.legal_entity_id'])
    .having(sql<boolean>`pg_catalog.count(DISTINCT doc.document_kind) >= ${mandatoryKinds.length}::int`);

  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin(completeEmployees.as('complete_emp'), (join) =>
      join
        .onRef('complete_emp.employee_id', '=', 'e.id')
        .onRef('complete_emp.legal_entity_id', '=', 'e.legal_entity_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('missing_count'))
    .where('e.org_id', '=', ctx.orgId)
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(leFilterSql('e.legal_entity_id', legalEntityId))
    .where('complete_emp.employee_id', 'is', null)
    .executeTakeFirst();
  return Number(row?.missing_count ?? 0);
}

/** Builds deterministic HR Home Today alerts for org `owner` and `admin` roles. */
export async function hrTodayItemsForManager(
  ctx: QueryContext,
  todayVn: string,
  annualCapHours: HrOvertimeAnnualCapHours = HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
  now: Date = new Date(),
  localizationPack: LocalizationPack = 'vn',
): Promise<TodayItem[]> {
  const items: TodayItem[] = [];

  const lifecycle = await loadActiveEmploymentLifecycle(ctx, todayVn, {
    contractNoticeDays: HR_CONTRACT_NOTICE_DAYS,
    probationNoticeDays: HR_PROBATION_NOTICE_DAYS,
  });
  const {
    activeEmployees,
    probationEndingCount,
    probationEarliest,
    contractExpiringCount,
    contractExpiringEarliest,
    contractExpiredCount,
  } = lifecycle;

  let wpExpiringCount = 0;
  let wpExpiringEarliest: string | null = null;
  let wpExpiredCount = 0;

  for (const emp of activeEmployees) {
    const alerts = workPermitAlertsFor(
      {
        status: 'active',
        erased: false,
        isForeign: emp.is_foreign,
        workPermitExempt: emp.work_permit_exempt,
        workPermitExpiresOn: emp.work_permit_expires_on === null ? null : isoDate(emp.work_permit_expires_on),
      },
      todayVn,
      HR_WORK_PERMIT_NOTICE_DAYS,
    );
    for (const alert of alerts) {
      if (alert.code === 'work_permit_expiring_soon' && alert.targetDate !== null) {
        wpExpiringCount += 1;
        wpExpiringEarliest = minDate(wpExpiringEarliest, alert.targetDate);
      } else if (alert.code === 'work_permit_expired') {
        wpExpiredCount += 1;
      }
    }
  }

  if (probationEndingCount > 0 && probationEarliest !== null) {
    items.push({
      app: 'hr',
      kind: 'deadline',
      id: 'probation-ending',
      title: hrTitle('probationEnding', { count: probationEndingCount }),
      count: probationEndingCount,
      dueAt: `${probationEarliest}${HR_DUE_TIME}`,
      severity: 'warn',
      href: '/hr/employees',
    });
  }

  if (contractExpiringCount > 0 && contractExpiringEarliest !== null) {
    items.push({
      app: 'hr',
      kind: 'deadline',
      id: 'contracts-expiring',
      title: hrTitle('contractsExpiring', { count: contractExpiringCount }),
      count: contractExpiringCount,
      dueAt: `${contractExpiringEarliest}${HR_DUE_TIME}`,
      severity: 'warn',
      href: '/hr/employees',
    });
  }

  if (contractExpiredCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'contracts-expired',
      title: hrTitle('contractsExpired', { count: contractExpiredCount }),
      count: contractExpiredCount,
      severity: 'block',
      href: '/hr/employees',
    });
  }

  if (wpExpiringCount > 0 && wpExpiringEarliest !== null) {
    items.push({
      app: 'hr',
      kind: 'deadline',
      id: 'work-permits-expiring',
      title: hrTitle('workPermitsExpiring', { count: wpExpiringCount }),
      count: wpExpiringCount,
      dueAt: `${wpExpiringEarliest}${HR_DUE_TIME}`,
      severity: 'warn',
      href: '/hr/employees',
    });
  }

  if (wpExpiredCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'work-permits-expired',
      title: hrTitle('workPermitsExpired', { count: wpExpiredCount }),
      count: wpExpiredCount,
      severity: 'block',
      href: '/hr/employees',
    });
  }

  const overdueAssetsAgg = await ctx.trx
    .selectFrom('ludy_hr.employee_asset_handover as a')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
    )
    .select([
      sql<number>`pg_catalog.count(*)::int`.as('total'),
      sql<string | null>`pg_catalog.min(a.return_due_on)::text`.as('earliest_due'),
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.status', '=', 'assigned')
    .where('a.return_due_on', 'is not', null)
    .where('a.return_due_on', '<', todayVn)
    .where('e.erased_at', 'is', null)
    .where(legalEntityScopeSql('a.legal_entity_id'))
    .executeTakeFirst();
  const overdueAssetsCount = Number(overdueAssetsAgg?.total ?? 0);
  if (overdueAssetsCount > 0) {
    const earliestDue = overdueAssetsAgg?.earliest_due ?? null;
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'assets-overdue-return',
      title: hrTitle('assetsOverdueReturn', { count: overdueAssetsCount }),
      count: overdueAssetsCount,
      ...(earliestDue ? { dueAt: `${earliestDue}${HR_DUE_TIME}` } : {}),
      severity: 'block',
      href: '/hr/employees',
    });
  }

  if (activeEmployees.length > 0 && parseIsoCalendarDate(todayVn) !== null) {
    const todayCal = parseIsoCalendarDate(todayVn)!;
    const horizonIso = addDaysLocalDate(todayVn, HR_CERTIFICATE_NOTICE_DAYS);
    const certRows = await ctx.trx
      .selectFrom('ludy_hr.employee_certificate as c')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select(['c.expires_on', 'c.renewal_reminder_days'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'valid')
      .where('c.expires_on', 'is not', null)
      .where('c.expires_on', '<=', horizonIso)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('c.legal_entity_id'))
      .orderBy('c.expires_on', 'asc')
      .limit(500)
      .execute();

    let certExpiringCount = 0;
    let certExpiringEarliest: string | null = null;
    let certExpiredCount = 0;

    for (const cert of certRows) {
      if (cert.expires_on === null) continue;
      const expIso = isoDate(cert.expires_on);
      if (expIso < todayVn) {
        certExpiredCount += 1;
        continue;
      }
      const expCal = parseIsoCalendarDate(expIso);
      if (expCal === null) continue;
      const daysRemaining = diffCalendarDays(todayCal, expCal);
      const noticeWindow = Math.min(HR_CERTIFICATE_NOTICE_DAYS, Math.max(1, cert.renewal_reminder_days));
      if (daysRemaining >= 0 && daysRemaining <= noticeWindow) {
        certExpiringCount += 1;
        certExpiringEarliest = minDate(certExpiringEarliest, expIso);
      }
    }

    if (certExpiringCount > 0 && certExpiringEarliest !== null) {
      items.push({
        app: 'hr',
        kind: 'deadline',
        id: 'certificates-expiring',
        title: hrTitle('certificatesExpiring', { count: certExpiringCount }),
        count: certExpiringCount,
        dueAt: `${certExpiringEarliest}${HR_DUE_TIME}`,
        severity: 'warn',
        href: '/hr/employees',
      });
    }
    if (certExpiredCount > 0) {
      items.push({
        app: 'hr',
        kind: 'flag',
        id: 'certificates-expired',
        title: hrTitle('certificatesExpired', { count: certExpiredCount }),
        count: certExpiredCount,
        severity: 'block',
        href: '/hr/employees',
      });
    }

    const docHorizonIso = addDaysLocalDate(todayVn, HR_DOCUMENT_NOTICE_DAYS);
    const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
    const [anyOrgDoc, docExpiryAgg] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.employee_document')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('erased_at', 'is', null)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.employee_document as doc')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'doc.org_id').onRef('e.id', '=', 'doc.employee_id'),
        )
        .select([
          sql<number>`pg_catalog.count(*) FILTER (WHERE doc.status = 'expired' OR (doc.status = 'valid' AND doc.expires_on IS NOT NULL AND doc.expires_on < ${todayVn}::date))::int`.as('expired_count'),
          sql<number>`pg_catalog.count(*) FILTER (WHERE doc.status = 'valid' AND doc.expires_on IS NOT NULL AND doc.expires_on >= ${todayVn}::date AND doc.expires_on <= ${docHorizonIso}::date)::int`.as('expiring_count'),
          sql<string | null>`pg_catalog.min(doc.expires_on) FILTER (WHERE doc.status = 'valid' AND doc.expires_on IS NOT NULL AND doc.expires_on >= ${todayVn}::date AND doc.expires_on <= ${docHorizonIso}::date)::text`.as('expiring_earliest'),
        ])
        .where('doc.org_id', '=', ctx.orgId)
        .where('doc.erased_at', 'is', null)
        .where('doc.status', '!=', 'revoked')
        .where('e.erased_at', 'is', null)
        .where('e.status', '=', 'active')
        .where(legalEntityScopeSql('doc.legal_entity_id'))
        .executeTakeFirst(),
    ]);

    const docExpiringCount = Number(docExpiryAgg?.expiring_count ?? 0);
    const docExpiringEarliest = docExpiryAgg?.expiring_earliest ?? null;
    const docExpiredCount = Number(docExpiryAgg?.expired_count ?? 0);

    if (anyOrgDoc !== undefined) {
      const missingMandatoryEmployees = await countEmployeesMissingMandatoryDocs(
        ctx,
        todayVn,
        mandatoryKinds,
      );
      if (missingMandatoryEmployees > 0) {
        items.push({
          app: 'hr',
          kind: 'flag',
          id: 'documents-missing-mandatory',
          title: hrTitle('documentsMissingMandatory', { count: missingMandatoryEmployees }),
          count: missingMandatoryEmployees,
          severity: 'warn',
          href: '/hr/employees',
        });
      }
    }

    if (docExpiringCount > 0 && docExpiringEarliest !== null) {
      items.push({
        app: 'hr',
        kind: 'deadline',
        id: 'documents-expiring',
        title: hrTitle('documentsExpiring', { count: docExpiringCount }),
        count: docExpiringCount,
        dueAt: `${docExpiringEarliest}${HR_DUE_TIME}`,
        severity: 'warn',
        href: '/hr/employees',
      });
    }
    if (docExpiredCount > 0) {
      items.push({
        app: 'hr',
        kind: 'flag',
        id: 'documents-expired',
        title: hrTitle('documentsExpired', { count: docExpiredCount }),
        count: docExpiredCount,
        severity: 'block',
        href: '/hr/employees',
      });
    }
  }

  if (parseIsoCalendarDate(todayVn) !== null) {
    const expungeHorizonIso = addDaysLocalDate(todayVn, HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS);
    const expungeAgg = await ctx.trx
      .selectFrom('ludy_hr.employee_recognition_discipline as rd')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'rd.org_id').onRef('e.id', '=', 'rd.employee_id'),
      )
      .select([
        sql<number>`pg_catalog.count(*)::int`.as('total'),
        sql<string | null>`pg_catalog.min(rd.expunged_after_on)::text`.as('earliest_due'),
      ])
      .where('rd.org_id', '=', ctx.orgId)
      .where('rd.entry_kind', '=', 'discipline')
      .where('rd.status', '=', 'active')
      .where('rd.expunged_after_on', 'is not', null)
      .where('rd.expunged_after_on', '<=', expungeHorizonIso)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('rd.legal_entity_id'))
      .executeTakeFirst();

    const expungeDueCount = Number(expungeAgg?.total ?? 0);
    if (expungeDueCount > 0) {
      const earliestExpunge = expungeAgg?.earliest_due ?? null;
      items.push({
        app: 'hr',
        kind: 'deadline',
        id: 'discipline-expungement-due',
        title: hrTitle('disciplineExpungementDue', { count: expungeDueCount }),
        count: expungeDueCount,
        ...(earliestExpunge ? { dueAt: `${earliestExpunge}${HR_DUE_TIME}` } : {}),
        severity: earliestExpunge && earliestExpunge <= todayVn ? 'warn' : 'info',
        href: '/hr/employees',
      });
    }

    const horizonIso = addDaysLocalDate(todayVn, HR_CARRYOVER_EXPIRY_NOTICE_DAYS);
    const carryoverRows = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
      )
      .select([
        'lce.id',
        'lce.employee_id',
        'lce.to_year',
        'lce.carried_days',
        'lce.expires_on',
      ])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.status', '=', 'committed')
      .where(sql<boolean>`lce.carried_days > 0`)
      .where('lce.expires_on', '<=', horizonIso)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('lce.legal_entity_id'))
      .orderBy('lce.expires_on', 'asc')
      .limit(500)
      .execute();

    if (carryoverRows.length > 0) {
      const takenMap = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, carryoverRows);
      let expiringCount = 0;
      let expiringEarliest: string | null = null;
      let expiredCount = 0;

      for (const row of carryoverRows) {
        const takenQ1 = takenMap.get(row.id) ?? '0';
        const remaining = money(row.carried_days).minus(money(takenQ1));
        if (!remaining.gt(0)) continue;
        const expIso = isoDate(row.expires_on);
        if (expIso < todayVn) {
          expiredCount += 1;
        } else {
          expiringCount += 1;
          expiringEarliest = minDate(expiringEarliest, expIso);
        }
      }

      if (expiringCount > 0 && expiringEarliest !== null) {
        items.push({
          app: 'hr',
          kind: 'deadline',
          id: 'leave-carryover-expiring',
          title: hrTitle('leaveCarryoverExpiring', { count: expiringCount }),
          count: expiringCount,
          dueAt: `${expiringEarliest}${HR_DUE_TIME}`,
          severity: 'warn',
          href: '/hr/attendance',
        });
      }
      if (expiredCount > 0) {
        items.push({
          app: 'hr',
          kind: 'flag',
          id: 'leave-carryover-expired',
          title: hrTitle('leaveCarryoverExpired', { count: expiredCount }),
          count: expiredCount,
          severity: 'warn',
          href: '/hr/attendance',
        });
      }
    }
  }

  const pliWindow = labor01PliWindowFor(todayVn);
  if (pliWindow !== null && (await hasLaborIn01PliPeriod(ctx, activeEmployees.length > 0, pliWindow.windowStart))) {
    items.push({
      app: 'hr',
      kind: 'deadline',
      id: `pli-01:${pliWindow.period}`,
      title: hrTitle('laborReport01Pli', { period: pliWindow.period, date: pliWindow.dueDate }),
      dueAt: `${pliWindow.dueDate}${HR_DUE_TIME}`,
      severity: pliWindow.daysRemaining <= 7 ? 'warn' : 'info',
      href: '/hr/declarations',
    });
  }

  const leaveCountRow = await ctx.trx
    .selectFrom('ludy_hr.leave_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('r.org_id', '=', ctx.orgId)
    .where('r.status', 'in', ['pending_l1', 'pending_final'])
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
  const pendingLeaveCount = Number(leaveCountRow?.total ?? 0);
  if (pendingLeaveCount > 0) {
    items.push({
      app: 'hr',
      kind: 'proposal',
      id: 'leave-approvals',
      title: hrTitle('leaveApprovalsPending', { count: pendingLeaveCount }),
      count: pendingLeaveCount,
      href: '/hr/employees',
    });
  }

  const advFinalRow = await ctx.trx
    .selectFrom('ludy_hr.salary_advance_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('r.org_id', '=', ctx.orgId)
    .where('r.status', '=', 'pending_final')
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
  const pendingAdvanceFinalCount = Number(advFinalRow?.total ?? 0);
  if (pendingAdvanceFinalCount > 0) {
    items.push({
      app: 'hr',
      kind: 'proposal',
      id: 'salary-advance-approvals',
      title: hrTitle('salaryAdvancePendingFinal', { count: pendingAdvanceFinalCount }),
      count: pendingAdvanceFinalCount,
      href: '/hr/employees',
    });
  }

  const tripFinalRow = await ctx.trx
    .selectFrom('ludy_hr.business_trip_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('r.org_id', '=', ctx.orgId)
    .where('r.status', '=', 'pending_final')
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
  const pendingTripFinalCount = Number(tripFinalRow?.total ?? 0);
  if (pendingTripFinalCount > 0) {
    items.push({
      app: 'hr',
      kind: 'proposal',
      id: 'business-trip-approvals',
      title: hrTitle('businessTripPendingFinal', { count: pendingTripFinalCount }),
      count: pendingTripFinalCount,
      href: '/hr/employees',
    });
  }

  const adjPendingRow = await ctx.trx
    .selectFrom('ludy_hr.payroll_adjustment_item as a')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('a.org_id', '=', ctx.orgId)
    .where('a.status', '=', 'pending')
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
  const pendingAdjustmentsCount = Number(adjPendingRow?.total ?? 0);
  if (pendingAdjustmentsCount > 0) {
    items.push({
      app: 'hr',
      kind: 'proposal',
      id: 'payroll-adjustments-pending',
      title: hrTitle('payrollAdjustmentsPending', { count: pendingAdjustmentsCount }),
      count: pendingAdjustmentsCount,
      href: '/hr/payroll',
    });
  }

  const depPendingRow = await ctx.trx
    .selectFrom('ludy_hr.dependent_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('r.org_id', '=', ctx.orgId)
    .where('r.status', '=', 'pending')
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
  const pendingDependentCount = Number(depPendingRow?.total ?? 0);
  if (pendingDependentCount > 0) {
    items.push({
      app: 'hr',
      kind: 'proposal',
      id: 'dependent-approvals',
      title: hrTitle('dependentApprovalsPending', { count: pendingDependentCount }),
      count: pendingDependentCount,
      href: '/hr/employees',
    });
  }

  const todayCal = parseIsoCalendarDate(todayVn);
  if (todayCal !== null) {
    const windowEndIso = new Date(
      Date.UTC(todayCal.year, todayCal.month - 1, todayCal.day + HR_DEPENDENT_AGE18_NOTICE_DAYS),
    )
      .toISOString()
      .slice(0, 10);
    // Include +1 day before subtracting 18 years so a Feb-29 birthday turning 18 on Feb-28 is never missed by the coarse cutoff.
    const coarseBirthUpper = new Date(
      Date.UTC(todayCal.year - 18, todayCal.month - 1, todayCal.day + HR_DEPENDENT_AGE18_NOTICE_DAYS + 1),
    )
      .toISOString()
      .slice(0, 10);
    const bday18Expr = sql<string>`pg_catalog.make_date(
      EXTRACT(YEAR FROM d.birth_date)::int + 18,
      EXTRACT(MONTH FROM d.birth_date)::int,
      CASE
        WHEN EXTRACT(MONTH FROM d.birth_date)::int = 2
         AND EXTRACT(DAY FROM d.birth_date)::int = 29
         AND NOT (
           ((EXTRACT(YEAR FROM d.birth_date)::int + 18) % 4 = 0 AND (EXTRACT(YEAR FROM d.birth_date)::int + 18) % 100 <> 0)
           OR (EXTRACT(YEAR FROM d.birth_date)::int + 18) % 400 = 0
         )
        THEN 28
        ELSE EXTRACT(DAY FROM d.birth_date)::int
      END
    )`;
    const ageAgg = await sql<{
      turned_18_count: number;
      turning_18_count: number;
      earliest_turning_18: string | null;
    }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE b.bday18 <= ${todayVn}::date)::int AS turned_18_count,
        pg_catalog.count(*) FILTER (WHERE b.bday18 > ${todayVn}::date AND b.bday18 <= ${windowEndIso}::date)::int AS turning_18_count,
        pg_catalog.min(b.bday18) FILTER (WHERE b.bday18 > ${todayVn}::date AND b.bday18 <= ${windowEndIso}::date)::text AS earliest_turning_18
      FROM (
        SELECT ${bday18Expr} AS bday18
        FROM ludy_hr.payroll_dependent d
        JOIN ludy_hr.payroll_employee e
          ON e.org_id = d.org_id
         AND e.id = d.employee_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.relation = 'child'
          AND d.ended_on IS NULL
          AND d.birth_date IS NOT NULL
          AND d.birth_date <= ${coarseBirthUpper}::date
          AND e.erased_at IS NULL
          AND e.status = 'active'
      ) b
    `.execute(ctx.trx);

    const aggRow = ageAgg.rows[0];
    const turning18Count = Number(aggRow?.turning_18_count ?? 0);
    const turning18Earliest = aggRow?.earliest_turning_18 ?? null;
    const turned18Count = Number(aggRow?.turned_18_count ?? 0);

    if (turning18Count > 0 && turning18Earliest !== null) {
      items.push({
        app: 'hr',
        kind: 'deadline',
        id: 'dependents-turning-18',
        title: hrTitle('dependentsTurning18', { count: turning18Count }),
        count: turning18Count,
        dueAt: `${turning18Earliest}${HR_DUE_TIME}`,
        severity: 'warn',
        href: '/hr/employees',
      });
    }
    if (turned18Count > 0) {
      items.push({
        app: 'hr',
        kind: 'flag',
        id: 'dependents-turned-18',
        title: hrTitle('dependentsTurned18', { count: turned18Count }),
        count: turned18Count,
        severity: 'block',
        href: '/hr/employees',
      });
    }
  }

  items.push(...(await hrTodayCelebrationItems(ctx, todayVn, '/hr/employees')));

  const year = todayVn.slice(0, 4);
  const otRows = await ctx.trx
    .selectFrom('ludy_hr.overtime_request as o')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.employee_id'),
    )
    .select(['o.employee_id', 'o.hours'])
    .where('o.org_id', '=', ctx.orgId)
    .where('o.month', '>=', `${year}-01`)
    .where('o.month', '<=', `${year}-12`)
    .where('o.status', 'in', ['pending_l1', 'pending_final', 'approved'])
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(legalEntityScopeSql('o.legal_entity_id'))
    .execute();

  const ytdByEmp = new Map<string, ReturnType<typeof money>>();
  for (const r of otRows) {
    const prev = ytdByEmp.get(r.employee_id) ?? money(0);
    ytdByEmp.set(r.employee_id, prev.plus(r.hours));
  }
  let otNearCapCount = 0;
  let otExceededCount = 0;
  for (const total of ytdByEmp.values()) {
    const evalCap = evaluateAnnualOvertimeCap(total, annualCapHours);
    if (evalCap.exceedsAnnualCap) {
      otExceededCount += 1;
    } else if (evalCap.nearAnnualCap) {
      otNearCapCount += 1;
    }
  }
  if (otExceededCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'overtime-annual-cap-exceeded',
      title: hrTitle('overtimeAnnualCapExceeded', { count: otExceededCount, cap: annualCapHours }),
      count: otExceededCount,
      severity: 'block',
      href: '/hr/attendance',
    });
  }
  if (otNearCapCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'overtime-annual-cap-near',
      title: hrTitle('overtimeAnnualCapNear', { count: otNearCapCount, cap: annualCapHours }),
      count: otNearCapCount,
      severity: 'warn',
      href: '/hr/attendance',
    });
  }

  const openTimesheetPeriods = await ctx.trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['id', 'deadline_at'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'published')
    .execute();

  if (openTimesheetPeriods.length > 0) {
    const openPeriodIds = openTimesheetPeriods.map((p) => p.id);
    const confirmations = await ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation as tc')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
      )
      .select(['tc.period_id', 'tc.status'])
      .where('tc.org_id', '=', ctx.orgId)
      .where('tc.period_id', 'in', openPeriodIds)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .execute();

    let openDisputesCount = 0;
    const pendingByPeriod = new Map<string, number>();
    for (const c of confirmations) {
      if (c.status === 'disputed') {
        openDisputesCount += 1;
      } else if (c.status === 'pending') {
        pendingByPeriod.set(c.period_id, (pendingByPeriod.get(c.period_id) ?? 0) + 1);
      }
    }

    if (openDisputesCount > 0) {
      items.push({
        app: 'hr',
        kind: 'flag',
        id: 'timesheet-disputes-open',
        title: hrTitle('timesheetDisputesOpen', { count: openDisputesCount }),
        count: openDisputesCount,
        severity: 'block',
        href: '/hr/attendance',
      });
    }

    const cutoffMs = now.getTime() + 24 * 60 * 60 * 1000;
    let unconfirmedDeadlineCount = 0;
    let earliestDeadline: Date | null = null;
    let anyPastDeadline = false;
    for (const p of openTimesheetPeriods) {
      if (!p.deadline_at) continue;
      const deadline = new Date(p.deadline_at);
      if (deadline.getTime() > cutoffMs) continue;
      const pending = pendingByPeriod.get(p.id) ?? 0;
      if (pending <= 0) continue;
      unconfirmedDeadlineCount += pending;
      if (deadline.getTime() < now.getTime()) anyPastDeadline = true;
      if (!earliestDeadline || deadline.getTime() < earliestDeadline.getTime()) {
        earliestDeadline = deadline;
      }
    }

    if (unconfirmedDeadlineCount > 0 && earliestDeadline) {
      items.push({
        app: 'hr',
        kind: 'deadline',
        id: 'timesheet-unconfirmed-deadline',
        title: hrTitle('timesheetUnconfirmedDeadline', { count: unconfirmedDeadlineCount }),
        count: unconfirmedDeadlineCount,
        severity: anyPastDeadline ? 'block' : 'warn',
        dueAt: earliestDeadline.toISOString(),
        href: '/hr/attendance',
      });
    }
  }

  // Stage 42 S42-2 (#12351): 2 content-free Vy guided payroll watches (zero employee names, zero salary amounts, zero PII).
  const guidedWatches = await loadGuidedPayrollTodayWatchSignals(ctx);
  if (guidedWatches.readyToReview) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-guided-payroll-ready-to-review',
      title: hrTitle('guidedPayrollReadyToReview', {
        count: guidedWatches.readyToReview.count,
        month: guidedWatches.readyToReview.month,
      }),
      count: guidedWatches.readyToReview.count,
      severity: guidedWatches.readyToReview.hasBlocking ? 'block' : 'warn',
      href: `/hr/payroll?mode=guided&step=2&runId=${guidedWatches.readyToReview.runId}`,
    });
  }
  if (guidedWatches.payslipsUnpublished) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-guided-payroll-payslips-unpublished',
      title: hrTitle('guidedPayrollPayslipsUnpublished', {
        count: guidedWatches.payslipsUnpublished.count,
        month: guidedWatches.payslipsUnpublished.month,
      }),
      count: guidedWatches.payslipsUnpublished.count,
      severity: 'warn',
      href: `/hr/payroll?mode=guided&step=3&runId=${guidedWatches.payslipsUnpublished.runId}`,
    });
  }

  // Stage 43 S43-2 (#12519): 2 content-free Vy watches on job and pay changes (counts and one date, no name, title or amount).
  const changeWatches = await loadJobPayChangeTodayWatchSignals(ctx, todayVn);
  if (changeWatches.pendingApprovalCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-job-pay-change-pending-approval',
      title: hrTitle('jobPayChangePendingApproval', { count: changeWatches.pendingApprovalCount }),
      count: changeWatches.pendingApprovalCount,
      severity: 'warn',
      href: '/hr/employees?tab=approvals&section=job_pay_changes',
    });
  }
  if (changeWatches.scheduledDueCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-job-pay-change-scheduled-due',
      title: hrTitle('jobPayChangeScheduledDue', { count: changeWatches.scheduledDueCount }),
      count: changeWatches.scheduledDueCount,
      severity: 'warn',
      ...(changeWatches.scheduledDueSince !== null
        ? { dueAt: `${changeWatches.scheduledDueSince}${HR_DUE_TIME}` }
        : {}),
      href: '/hr/employees?tab=directory&filter=scheduled_changes',
    });
  }

  // Stage 47 S47-2 (#13211): 2 content-free Vy watches for performance-linked compensation proposals and unsigned addenda.
  const perfCompWatches = await loadPerformanceCompTodayWatchSignals(ctx);
  if (perfCompWatches.pendingProposalCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-perf-comp-pending-proposal',
      title: hrTitle('perfCompPendingProposal', { count: perfCompWatches.pendingProposalCount }),
      count: perfCompWatches.pendingProposalCount,
      severity: 'warn',
      href: '/hr/employees?tab=approvals&section=job_pay_changes',
    });
  }
  if (perfCompWatches.unsignedAddendumCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-perf-comp-unsigned-addendum',
      title: hrTitle('perfCompUnsignedAddendum', { count: perfCompWatches.unsignedAddendumCount }),
      count: perfCompWatches.unsignedAddendumCount,
      severity: 'warn',
      href: '/hr/employees?tab=directory&filter=scheduled_changes',
    });
  }

  // Stage 44 S44-2 (#12704): 2 content-free Vy leave calendar watches (counts + earliest date only; zero names/reasons/PII).
  const leaveCalWatches = await loadLeaveCalendarTodayWatchSignals(ctx, todayVn, now, 'hr_admin');
  if (leaveCalWatches.overlapRiskDepartmentCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-leave-overlap-risk',
      title: hrTitle('leaveOverlapRisk', { count: leaveCalWatches.overlapRiskDepartmentCount }),
      count: leaveCalWatches.overlapRiskDepartmentCount,
      severity: 'warn',
      ...(leaveCalWatches.overlapRiskEarliestDate !== null
        ? { dueAt: `${leaveCalWatches.overlapRiskEarliestDate}${HR_DUE_TIME}` }
        : {}),
      href: '/hr/attendance?tab=approvals&view=leave-calendar',
    });
  }
  if (leaveCalWatches.pendingOverdueCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-leave-pending-overdue',
      title: hrTitle('leavePendingOverdue', { count: leaveCalWatches.pendingOverdueCount }),
      count: leaveCalWatches.pendingOverdueCount,
      severity: 'warn',
      ...(leaveCalWatches.pendingOverdueEarliestDate !== null
        ? { dueAt: `${leaveCalWatches.pendingOverdueEarliestDate}${HR_DUE_TIME}` }
        : {}),
      href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
    });
  }

  // Stage 45 S45-2 (#12890): 2 content-free Vy attendance exception & pre-payroll freeze watches (counts + month only; zero PII).
  const attendanceWorkbenchWatches = await loadAttendanceWorkbenchTodayWatchSignals(
    ctx,
    todayVn,
    now,
    'hr_admin',
  );
  if (attendanceWorkbenchWatches.exceptionsPendingCount > 0) {
    const exceptionsHref =
      attendanceWorkbenchWatches.exceptionsMonth !== attendanceWorkbenchWatches.currentMonth
        ? `/hr/attendance?view=exceptions&month=${attendanceWorkbenchWatches.exceptionsMonth}`
        : '/hr/attendance?view=exceptions';
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-attendance-exceptions-pending',
      title: hrTitle('attendanceExceptionsPending', {
        count: attendanceWorkbenchWatches.exceptionsPendingCount,
      }),
      count: attendanceWorkbenchWatches.exceptionsPendingCount,
      severity: 'warn',
      href: exceptionsHref,
    });
  }
  if (attendanceWorkbenchWatches.prePayrollUnfrozenCount > 0) {
    const freezeHref =
      attendanceWorkbenchWatches.prePayrollMonth !== attendanceWorkbenchWatches.currentMonth
        ? `/hr/attendance?view=exceptions&focus=freeze&month=${attendanceWorkbenchWatches.prePayrollMonth}`
        : '/hr/attendance?view=exceptions&focus=freeze';
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-attendance-pre-payroll-unfrozen',
      title: hrTitle('attendancePrePayrollUnfrozen', {
        count: attendanceWorkbenchWatches.prePayrollUnfrozenCount,
        month: attendanceWorkbenchWatches.prePayrollMonth,
      }),
      count: attendanceWorkbenchWatches.prePayrollUnfrozenCount,
      severity: attendanceWorkbenchWatches.prePayrollHasBlockers ? 'block' : 'warn',
      href: freezeHref,
    });
  }

  // Stage 46 S46-2 (#13064): 2 strictly content-free Vy recruiting pipeline watches (owner/admin only; zero PII).
  const recruitingPipelineWatches = await loadRecruitingPipelineTodayWatchSignals(ctx, now);
  if (recruitingPipelineWatches.slaBottleneckCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-recruiting-sla-bottleneck',
      title: hrTitle('recruitingSlaBottleneck', {
        count: recruitingPipelineWatches.slaBottleneckCount,
      }),
      count: recruitingPipelineWatches.slaBottleneckCount,
      severity: 'warn',
      href: '/hr/recruiting?view=board&focus=bottleneck',
    });
  }
  if (recruitingPipelineWatches.offerReadyToHireCount > 0) {
    items.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-recruiting-offer-ready-to-hire',
      title: hrTitle('recruitingOfferReadyToHire', {
        count: recruitingPipelineWatches.offerReadyToHireCount,
      }),
      count: recruitingPipelineWatches.offerReadyToHireCount,
      severity: recruitingPipelineWatches.offerReadyHasBlocker ? 'block' : 'warn',
      href: '/hr/recruiting?view=board&stage=offer',
    });
  }

  return items;
}

async function hrTodayCelebrationItems(
  ctx: QueryContext,
  todayVn: string,
  href: '/hr/employees' | '/hr/my',
): Promise<TodayItem[]> {
  const celebrations = await loadUpcomingCelebrations(ctx.trx, ctx.orgId, todayVn, HR_CELEBRATION_NOTICE_DAYS);
  if (celebrations.length === 0) return [];

  const birthdays = celebrations.filter((c) => c.kind === 'birthday');
  const anniversaries = celebrations.filter((c) => c.kind === 'anniversary');
  const out: TodayItem[] = [];

  if (birthdays.length > 0) {
    const earliest = birthdays[0]!;
    out.push({
      app: 'hr',
      kind: 'deadline',
      id: 'team-birthdays',
      title: hrTitle('teamBirthdays', { count: birthdays.length, date: earliest.dayMonth }),
      count: birthdays.length,
      dueAt: `${earliest.occurrenceDate}${HR_DUE_TIME}`,
      severity: 'info',
      href,
    });
  }

  if (anniversaries.length > 0) {
    const earliest = anniversaries[0]!;
    out.push({
      app: 'hr',
      kind: 'deadline',
      id: 'team-anniversaries',
      title: hrTitle('teamAnniversaries', { count: anniversaries.length, date: earliest.dayMonth }),
      count: anniversaries.length,
      dueAt: `${earliest.occurrenceDate}${HR_DUE_TIME}`,
      severity: 'info',
      href,
    });
  }

  return out;
}

/**
 * Builds Today alerts for a `member` who manages at least one active department:
 * only waiting `pending_l1` leave, advance, and business trip requests in their managed department(s),
 * excluding their own linked employee requests and erased employees.
 */
export async function hrTodayItemsForL1Manager(
  ctx: QueryContext,
  todayVn: string = vietnamToday(new Date()),
  now: Date = new Date(),
): Promise<TodayItem[]> {
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (userId === null) return [];

  const managedDepts = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('manager_user_id', '=', userId)
    .where('archived_at', 'is', null)
    .execute();

  const out: TodayItem[] = [];
  if (managedDepts.length > 0) {
    const managedDeptIds = managedDepts.map((d) => d.id);

    const countRow = await ctx.trx
      .selectFrom('ludy_hr.leave_request as r')
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('r.org_id', '=', ctx.orgId)
      .where('r.department_id', 'in', managedDeptIds)
      .where('r.status', '=', 'pending_l1')
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(r.org_id, r.employee_id)`)
      .where(sql<boolean>`ludy_hr.leave_request_employee_name(r.org_id, r.id) IS NOT NULL`)
      .executeTakeFirst();
    const pendingL1Count = Number(countRow?.total ?? 0);
    if (pendingL1Count > 0) {
      out.push({
        app: 'hr',
        kind: 'proposal',
        id: 'leave-approvals-l1',
        title: hrTitle('deptLeave', { count: pendingL1Count }),
        count: pendingL1Count,
        href: '/hr/my',
      });
    }

    const advL1Row = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request as r')
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('r.org_id', '=', ctx.orgId)
      .where('r.department_id', 'in', managedDeptIds)
      .where('r.status', '=', 'pending_l1')
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(r.org_id, r.employee_id)`)
      .where(sql<boolean>`ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'salary_advance', r.id) IS NOT NULL`)
      .executeTakeFirst();
    const pendingAdvL1Count = Number(advL1Row?.total ?? 0);
    if (pendingAdvL1Count > 0) {
      out.push({
        app: 'hr',
        kind: 'proposal',
        id: 'salary-advance-approvals-l1',
        title: hrTitle('deptSalaryAdvances', { count: pendingAdvL1Count }),
        count: pendingAdvL1Count,
        href: '/hr/my',
      });
    }

    const tripL1Row = await ctx.trx
      .selectFrom('ludy_hr.business_trip_request as r')
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('r.org_id', '=', ctx.orgId)
      .where('r.department_id', 'in', managedDeptIds)
      .where('r.status', '=', 'pending_l1')
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(r.org_id, r.employee_id)`)
      .where(sql<boolean>`ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'business_trip', r.id) IS NOT NULL`)
      .executeTakeFirst();
    const pendingTripL1Count = Number(tripL1Row?.total ?? 0);
    if (pendingTripL1Count > 0) {
      out.push({
        app: 'hr',
        kind: 'proposal',
        id: 'business-trip-approvals-l1',
        title: hrTitle('deptBusinessTrips', { count: pendingTripL1Count }),
        count: pendingTripL1Count,
        href: '/hr/my',
      });
    }
  }

  // Fast-path plain staff members (no managed department and no active hr_operational delegation)
  // before running Stage 44 leave calendar watch queries.
  if (managedDepts.length === 0) {
    const activeDelegation = await ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('delegate_user_id', '=', userId)
      .where('status', '=', 'active')
      .where('scope', '=', 'hr_operational')
      .where('starts_on', '<=', todayVn)
      .where('ends_on', '>=', todayVn)
      .limit(1)
      .executeTakeFirst();
    if (!activeDelegation) {
      return out;
    }
  }

  // Stage 44 S44-2 (#12704) + Stage 45 S45-2 (#12890): L1 manager + active hr_operational delegate content-free watches.
  const [leaveCalWatches, attendanceWorkbenchWatches] = await Promise.all([
    loadLeaveCalendarTodayWatchSignals(ctx, todayVn, now, 'l1_manager'),
    loadAttendanceWorkbenchTodayWatchSignals(ctx, todayVn, now, 'l1_manager'),
  ]);
  if (leaveCalWatches.overlapRiskDepartmentCount > 0) {
    out.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-leave-overlap-risk',
      title: hrTitle('leaveOverlapRisk', { count: leaveCalWatches.overlapRiskDepartmentCount }),
      count: leaveCalWatches.overlapRiskDepartmentCount,
      severity: 'warn',
      ...(leaveCalWatches.overlapRiskEarliestDate !== null
        ? { dueAt: `${leaveCalWatches.overlapRiskEarliestDate}${HR_DUE_TIME}` }
        : {}),
      href: '/hr/attendance?tab=approvals&view=leave-calendar',
    });
  }
  if (leaveCalWatches.pendingOverdueCount > 0) {
    out.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-leave-pending-overdue',
      title: hrTitle('leavePendingOverdue', { count: leaveCalWatches.pendingOverdueCount }),
      count: leaveCalWatches.pendingOverdueCount,
      severity: 'warn',
      ...(leaveCalWatches.pendingOverdueEarliestDate !== null
        ? { dueAt: `${leaveCalWatches.pendingOverdueEarliestDate}${HR_DUE_TIME}` }
        : {}),
      href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
    });
  }
  if (attendanceWorkbenchWatches.exceptionsPendingCount > 0) {
    const exceptionsHref =
      attendanceWorkbenchWatches.exceptionsMonth !== attendanceWorkbenchWatches.currentMonth
        ? `/hr/attendance?view=exceptions&month=${attendanceWorkbenchWatches.exceptionsMonth}`
        : '/hr/attendance?view=exceptions';
    out.push({
      app: 'hr',
      kind: 'flag',
      id: 'hr-attendance-exceptions-pending',
      title: hrTitle('attendanceExceptionsPending', {
        count: attendanceWorkbenchWatches.exceptionsPendingCount,
      }),
      count: attendanceWorkbenchWatches.exceptionsPendingCount,
      severity: 'warn',
      href: exceptionsHref,
    });
  }

  return out;
}

// Not `sensitive: true`: `kernel.today` invokes this via `ctx.query(...)`, which rejects `sensitive: true` queries,
// and every alert returned here carries only counts, dates, and periods with zero employee PII or salaries.
async function hrTodaySelfCertificateItems(ctx: QueryContext, todayVn: string): Promise<TodayItem[]> {
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const todayCal = parseIsoCalendarDate(todayVn);
  if (userId === null || todayCal === null) return [];

  const horizonIso = addDaysLocalDate(todayVn, HR_CERTIFICATE_NOTICE_DAYS);
  const certRows = await ctx.trx
    .selectFrom('ludy_hr.employee_certificate as c')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
    )
    .select(['c.expires_on', 'c.renewal_reminder_days'])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.status', '=', 'valid')
    .where('c.expires_on', 'is not', null)
    .where('c.expires_on', '<=', horizonIso)
    .where('e.org_id', '=', ctx.orgId)
    .where('e.user_id', '=', userId)
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(legalEntityScopeSql('c.legal_entity_id'))
    .orderBy('c.expires_on', 'asc')
    .limit(500)
    .execute();

  let expiringCount = 0;
  let expiringEarliest: string | null = null;
  let expiredCount = 0;

  for (const cert of certRows) {
    if (cert.expires_on === null) continue;
    const expIso = isoDate(cert.expires_on);
    if (expIso < todayVn) {
      expiredCount += 1;
      continue;
    }
    const expCal = parseIsoCalendarDate(expIso);
    if (expCal === null) continue;
    const daysRemaining = diffCalendarDays(todayCal, expCal);
    const noticeWindow = Math.min(HR_CERTIFICATE_NOTICE_DAYS, Math.max(1, cert.renewal_reminder_days));
    if (daysRemaining >= 0 && daysRemaining <= noticeWindow) {
      expiringCount += 1;
      expiringEarliest = minDate(expiringEarliest, expIso);
    }
  }

  const out: TodayItem[] = [];
  if (expiringCount > 0 && expiringEarliest !== null) {
    out.push({
      app: 'hr',
      kind: 'deadline',
      id: 'self-certificates-expiring',
      title: hrTitle('selfCertificatesExpiring', { count: expiringCount }),
      count: expiringCount,
      dueAt: `${expiringEarliest}${HR_DUE_TIME}`,
      severity: 'warn',
      href: '/hr/my',
    });
  }
  if (expiredCount > 0) {
    out.push({
      app: 'hr',
      kind: 'flag',
      id: 'self-certificates-expired',
      title: hrTitle('selfCertificatesExpired', { count: expiredCount }),
      count: expiredCount,
      severity: 'block',
      href: '/hr/my',
    });
  }
  return out;
}

async function hrTodaySelfDocumentItems(
  ctx: QueryContext,
  todayVn: string,
  localizationPack: LocalizationPack = 'vn',
): Promise<TodayItem[]> {
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const todayCal = parseIsoCalendarDate(todayVn);
  if (userId === null || todayCal === null) return [];

  const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userId);
  if (!selfEmp || selfEmp.status !== 'active') return [];

  const horizonIso = addDaysLocalDate(todayVn, HR_DOCUMENT_NOTICE_DAYS);
  const [anyOrgDoc, docRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.employee_document')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null)
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.employee_document')
      .select(['document_kind', 'status', 'expires_on'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id)
      .where('erased_at', 'is', null)
      .where('status', '!=', 'revoked')
      .where(legalEntityScopeSql('legal_entity_id'))
      .limit(500)
      .execute(),
  ]);

  const validKinds = new Set<string>();
  let expiringCount = 0;
  let expiringEarliest: string | null = null;
  let expiredCount = 0;

  for (const doc of docRows) {
    const expIso = doc.expires_on === null ? null : isoDate(doc.expires_on);
    if (doc.status === 'expired' || (doc.status === 'valid' && expIso !== null && expIso < todayVn)) {
      expiredCount += 1;
      continue;
    }
    if (doc.status === 'valid') {
      validKinds.add(doc.document_kind);
      if (expIso !== null && expIso >= todayVn && expIso <= horizonIso) {
        expiringCount += 1;
        expiringEarliest = minDate(expiringEarliest, expIso);
      }
    }
  }

  const out: TodayItem[] = [];
  if (anyOrgDoc !== undefined) {
    const missingCount = missingMandatoryDocumentCountForPack(validKinds, localizationPack);
    if (missingCount > 0) {
      out.push({
        app: 'hr',
        kind: 'flag',
        id: 'self-documents-missing-mandatory',
        title: hrTitle('selfDocumentsMissingMandatory', { count: missingCount }),
        count: missingCount,
        severity: 'warn',
        href: '/hr/my',
      });
    }
  }
  if (expiringCount > 0 && expiringEarliest !== null) {
    out.push({
      app: 'hr',
      kind: 'deadline',
      id: 'self-documents-expiring',
      title: hrTitle('selfDocumentsExpiring', { count: expiringCount }),
      count: expiringCount,
      dueAt: `${expiringEarliest}${HR_DUE_TIME}`,
      severity: 'warn',
      href: '/hr/my',
    });
  }
  if (expiredCount > 0) {
    out.push({
      app: 'hr',
      kind: 'flag',
      id: 'self-documents-expired',
      title: hrTitle('selfDocumentsExpired', { count: expiredCount }),
      count: expiredCount,
      severity: 'block',
      href: '/hr/my',
    });
  }
  return out;
}

async function hrTodaySelfOvertimeCapItems(
  ctx: QueryContext,
  todayVn: string,
  annualCapHours: HrOvertimeAnnualCapHours,
): Promise<TodayItem[]> {
  if (ctx.actor.type !== 'user') return [];
  const callerUserId = userOf(ctx.actor);
  const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
  if (!emp || emp.status !== 'active') return [];

  const totals = await loadEmployeeYtdOvertimeTotals(ctx.trx, ctx.orgId, emp.id, todayVn.slice(0, 4));
  const evalCap = evaluateAnnualOvertimeCap(totals.activeHours, annualCapHours);
  const hoursStr = toMoney(totals.activeHours);
  if (evalCap.exceedsAnnualCap) {
    return [
      {
        app: 'hr',
        kind: 'flag',
        id: 'self-overtime-annual-cap-exceeded',
        title: hrTitle('selfOvertimeAnnualCapExceeded', { hours: hoursStr, cap: annualCapHours }),
        count: 1,
        severity: 'block',
        href: '/hr/my',
      },
    ];
  }
  if (evalCap.nearAnnualCap) {
    return [
      {
        app: 'hr',
        kind: 'flag',
        id: 'self-overtime-annual-cap-near',
        title: hrTitle('selfOvertimeAnnualCapNear', { hours: hoursStr, cap: annualCapHours }),
        count: 1,
        severity: 'warn',
        href: '/hr/my',
      },
    ];
  }
  return [];
}

export const hrToday = defineQuery({
  name: 'hr.today',
  input: zHrTodayAsk,
  access: ALL,
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') {
      return [];
    }

    // Read `apps_off` directly on `ludy_kernel.tenant` (readable under both `ludy_app` and `ludy_tenant`),
    // failing closed if the tenant row is unreadable, inactive, or has disabled `'hr'`.
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['status', 'apps_off', 'hr_overtime_annual_cap_hours', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!tenant || tenant.status !== 'active' || tenant.apps_off.includes('hr')) {
      return [];
    }
    const annualCapHours: HrOvertimeAnnualCapHours =
      tenant.hr_overtime_annual_cap_hours === 300 ? 300 : HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS;
    const localizationPack: LocalizationPack = tenant.localization_pack === 'global' ? 'global' : 'vn';

    if (ctx.role === 'owner' || ctx.role === 'admin') {
      const now = input.now ? new Date(input.now) : new Date();
      const todayVn = vietnamToday(now);
      return zTodayItems.parse(
        sortTodayItems(await hrTodayItemsForManager(ctx, todayVn, annualCapHours, now, localizationPack)),
      );
    }

    if (ctx.role === 'member') {
      const now = input.now ? new Date(input.now) : new Date();
      const todayVn = vietnamToday(now);
      const [l1Items, celebrationItems, selfCertItems, selfDocItems, selfOtItems] = await Promise.all([
        hrTodayItemsForL1Manager(ctx, todayVn, now),
        hrTodayCelebrationItems(ctx, todayVn, '/hr/my'),
        hrTodaySelfCertificateItems(ctx, todayVn),
        hrTodaySelfDocumentItems(ctx, todayVn, localizationPack),
        hrTodaySelfOvertimeCapItems(ctx, todayVn, annualCapHours),
      ]);
      return zTodayItems.parse(
        sortTodayItems([...l1Items, ...celebrationItems, ...selfCertItems, ...selfDocItems, ...selfOtItems]),
      );
    }

    return [];
  },
});

const ACTION_FEED_SEVERITY_RANK: Record<HrActionFeedSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
};

function classifyActionFeedBucket(daysRemaining: number | null, windowDays: number): HrActionFeedBucket {
  if (daysRemaining === null) return 'attention';
  if (daysRemaining < 0) return 'overdue';
  if (daysRemaining > windowDays) return 'attention';
  if (daysRemaining <= 7) return 'within_7d';
  if (daysRemaining <= 15) return 'days_8_15';
  if (daysRemaining <= 30) return 'days_16_30';
  return 'attention';
}

function severityForActionFeedBucket(bucket: HrActionFeedBucket): HrActionFeedSeverity {
  if (bucket === 'overdue') return 'critical';
  if (bucket === 'within_7d' || bucket === 'days_8_15' || bucket === 'attention') return 'warn';
  return 'info';
}

function daysRemainingFromToday(todayVn: string, targetDate: string | null): number | null {
  if (targetDate === null) return null;
  const todayCal = parseIsoCalendarDate(todayVn);
  const targetCal = parseIsoCalendarDate(targetDate);
  if (todayCal === null || targetCal === null) return null;
  return diffCalendarDays(todayCal, targetCal);
}

function sortActionFeedItems(items: readonly HrActionFeedItem[]): HrActionFeedItem[] {
  return [...items].sort(
    (a, b) =>
      HR_ACTION_FEED_BUCKETS.indexOf(a.bucket) - HR_ACTION_FEED_BUCKETS.indexOf(b.bucket) ||
      ACTION_FEED_SEVERITY_RANK[a.severity] - ACTION_FEED_SEVERITY_RANK[b.severity] ||
      (a.dueDate === b.dueDate ? 0 : a.dueDate === null ? 1 : b.dueDate === null ? -1 : a.dueDate < b.dueDate ? -1 : 1) ||
      b.count - a.count ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

function computeActionFeedBucketCounts(items: readonly HrActionFeedItem[]): HrActionFeedBucketCounts {
  const counts: HrActionFeedBucketCounts = {
    total: 0,
    overdue: 0,
    within_7d: 0,
    days_8_15: 0,
    days_16_30: 0,
    attention: 0,
  };
  for (const item of items) {
    counts[item.bucket] += item.count;
    counts.total += item.count;
  }
  return counts;
}

const BRIEF_KEY_BY_ITEM_ID: Record<HrActionFeedItem['id'], HrActionFeedBriefKey> = {
  'probation-overdue': 'probationOverdue',
  'probation-upcoming': 'probationUpcoming',
  'contract-renewal-overdue': 'contractRenewalOverdue',
  'contract-renewal-upcoming': 'contractRenewalUpcoming',
  'certificates-overdue': 'certificatesOverdue',
  'certificates-upcoming': 'certificatesUpcoming',
  'work-permits-overdue': 'workPermitsOverdue',
  'work-permits-upcoming': 'workPermitsUpcoming',
  'leave-carryover-overdue': 'leaveCarryoverOverdue',
  'leave-carryover-upcoming': 'leaveCarryoverUpcoming',
  'pending-approvals': 'pendingApprovals',
  'pending-approvals-l1': 'pendingApprovalsL1',
  'draft-payroll-runs': 'draftPayrollRuns',
  'open-appraisal-cycles': 'openAppraisalCycles',
  'missing-onboarding-docs': 'missingOnboardingDocs',
  'unreturned-offboarding-assets': 'unreturnedOffboardingAssets',
  'pending-pit-forms': 'pendingPitForms',
  'pli-01-window': 'pli01Window',
  'shift-understaffed': 'shiftUnderstaffed',
  'overtime-cap-risk': 'overtimeCapRisk',
  'kiosk-offline-pending': 'kioskOfflinePending',
  'kiosk-anomaly-review': 'kioskAnomalyReview',
  'chuyen-can-near-miss': 'chuyenCanNearMiss',
  'branch-cost-spike': 'branchCostSpike',
  'staff-expense-pending': 'staffExpensePending',
  'petty-cash-cap-warning': 'pettyCashCapWarning',
  'commission-pending-approval': 'commissionPendingApproval',
  'commission-clawback-review': 'commissionClawbackReview',
  'payroll-budget-overrun': 'payrollBudgetOverrun',
  'hiring-budget-alert': 'hiringBudgetAlert',
  'global-payroll-draft-open': 'globalPayrollDraftOpen',
  'global-payroll-missing-payout-details': 'globalPayrollMissingPayoutDetails',
  'hr-onboarding-missing-payroll-fields': 'hrOnboardingMissingPayrollFields',
  'hr-self-onboarding-pending-review': 'hrSelfOnboardingPendingReview',
};

function buildActionFeedBrief(
  items: readonly HrActionFeedItem[],
  pliPeriod?: string | null,
): HrActionFeedBriefBullet[] {
  return items.slice(0, 5).map((item) => {
    const params: Record<string, string | number> = { count: item.count };
    if (item.dueDate !== null) params.date = item.dueDate;
    if (item.daysRemaining !== null) params.days = Math.abs(item.daysRemaining);
    if (item.id === 'pli-01-window' && pliPeriod) params.period = pliPeriod;
    return {
      key: BRIEF_KEY_BY_ITEM_ID[item.id],
      category: item.category,
      bucket: item.bucket,
      params,
    };
  });
}

function emptyActionFeedResult(
  todayVn: string,
  windowDays: number,
  callerRole: 'owner' | 'admin' | 'member' | 'viewer',
): HrActionFeedResult {
  return {
    todayVn,
    windowDays,
    callerRole,
    isL1Manager: false,
    llmCost: 0,
    items: [],
    bucketCounts: {
      total: 0,
      overdue: 0,
      within_7d: 0,
      days_8_15: 0,
      days_16_30: 0,
      attention: 0,
    },
    weeklyBrief: [],
  };
}

function appendLifecycleActionItems(
  items: HrActionFeedItem[],
  todayVn: string,
  windowDays: number,
  lifecycle: Omit<ActiveEmploymentLifecycleResult, 'activeEmployees'>,
  hrefs: { probation: string; contract: string },
): void {
  if (lifecycle.probationOverdueCount > 0) {
    const days = daysRemainingFromToday(todayVn, lifecycle.probationOverdueEarliest);
    items.push({
      id: 'probation-overdue',
      category: 'probation',
      bucket: 'overdue',
      count: lifecycle.probationOverdueCount,
      dueDate: lifecycle.probationOverdueEarliest,
      daysRemaining: days,
      href: hrefs.probation,
      tabHint: 'probation',
      severity: 'critical',
    });
  }
  if (lifecycle.probationEndingCount > 0 && lifecycle.probationEarliest !== null) {
    const days = daysRemainingFromToday(todayVn, lifecycle.probationEarliest);
    const bucket = classifyActionFeedBucket(days, windowDays);
    items.push({
      id: 'probation-upcoming',
      category: 'probation',
      bucket,
      count: lifecycle.probationEndingCount,
      dueDate: lifecycle.probationEarliest,
      daysRemaining: days,
      href: hrefs.probation,
      tabHint: 'probation',
      severity: severityForActionFeedBucket(bucket),
    });
  }
  if (lifecycle.contractExpiredCount > 0) {
    const days = daysRemainingFromToday(todayVn, lifecycle.contractExpiredEarliest);
    items.push({
      id: 'contract-renewal-overdue',
      category: 'contract_renewal',
      bucket: 'overdue',
      count: lifecycle.contractExpiredCount,
      dueDate: lifecycle.contractExpiredEarliest,
      daysRemaining: days,
      href: hrefs.contract,
      tabHint: 'contracts',
      severity: 'critical',
    });
  }
  if (lifecycle.contractExpiringCount > 0 && lifecycle.contractExpiringEarliest !== null) {
    const days = daysRemainingFromToday(todayVn, lifecycle.contractExpiringEarliest);
    const bucket = classifyActionFeedBucket(days, windowDays);
    items.push({
      id: 'contract-renewal-upcoming',
      category: 'contract_renewal',
      bucket,
      count: lifecycle.contractExpiringCount,
      dueDate: lifecycle.contractExpiringEarliest,
      daysRemaining: days,
      href: hrefs.contract,
      tabHint: 'contracts',
      severity: severityForActionFeedBucket(bucket),
    });
  }
}

type OrgPendingTable =
  | 'ludy_hr.leave_request'
  | 'ludy_hr.overtime_request'
  | 'ludy_hr.attendance_correction_request'
  | 'ludy_hr.salary_advance_request'
  | 'ludy_hr.business_trip_request'
  | 'ludy_hr.shift_swap_request'
  | 'ludy_hr.dependent_request'
  | 'ludy_hr.onboarding_submission'
  | 'ludy_hr.employee_profile_change_request'
  | 'ludy_hr.employment_letter_request'
  | 'ludy_hr.payroll_adjustment_item'
  | 'ludy_hr.kpi_commission_entry';

type L1DeptPendingTable =
  | 'ludy_hr.leave_request'
  | 'ludy_hr.overtime_request'
  | 'ludy_hr.attendance_correction_request'
  | 'ludy_hr.salary_advance_request'
  | 'ludy_hr.business_trip_request'
  | 'ludy_hr.shift_swap_request';

async function countPendingRows(
  ctx: QueryContext,
  table: OrgPendingTable,
  statuses: readonly string[],
  legalEntityId?: string,
): Promise<number> {
  if (statuses.length === 0) return 0;
  const empCol = table === 'ludy_hr.shift_swap_request' ? 'requester_employee_id' : 'employee_id';
  const statusList = sql.join(statuses.map((s) => sql`${s}`));
  const { rows } = await sql<{ total: number }>`
    SELECT pg_catalog.count(*)::int AS total
    FROM ${sql.table(table)} r
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = r.org_id
     AND e.id = r.${sql.id(empCol)}
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.status IN (${statusList})
      AND e.erased_at IS NULL
      AND ${leFilterSql('r.legal_entity_id', legalEntityId)}
  `.execute(ctx.trx);
  return Number(rows[0]?.total ?? 0);
}

function l1NonErasedSql(table: L1DeptPendingTable) {
  switch (table) {
    case 'ludy_hr.leave_request':
      return sql`AND ludy_hr.leave_request_employee_name(r.org_id, r.id) IS NOT NULL`;
    case 'ludy_hr.overtime_request':
      return sql`AND ludy_hr.overtime_request_employee_name(r.org_id, r.id) IS NOT NULL`;
    case 'ludy_hr.attendance_correction_request':
      return sql`AND ludy_hr.attendance_correction_employee_name(r.org_id, r.id) IS NOT NULL`;
    case 'ludy_hr.salary_advance_request':
      return sql`AND ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'salary_advance', r.id) IS NOT NULL`;
    case 'ludy_hr.business_trip_request':
      return sql`AND ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'business_trip', r.id) IS NOT NULL`;
    case 'ludy_hr.shift_swap_request':
      return sql`AND ludy_hr.shift_swap_employees_active(r.org_id, r.id)`;
  }
}

async function countL1DeptPendingRows(
  ctx: QueryContext,
  table: L1DeptPendingTable,
  statuses: readonly string[],
  legalEntityId: string | undefined,
  departmentIds: readonly string[],
): Promise<number> {
  if (statuses.length === 0 || departmentIds.length === 0) return 0;
  const empCol = table === 'ludy_hr.shift_swap_request' ? 'requester_employee_id' : 'employee_id';
  const statusList = sql.join(statuses.map((s) => sql`${s}`));
  const deptList = sql.join(departmentIds.map((id) => sql`${id}::uuid`));
  const targetExclusionSql =
    table === 'ludy_hr.shift_swap_request'
      ? sql`AND (r.target_employee_id IS NULL OR NOT ludy_hr.is_self_employee(r.org_id, r.target_employee_id))`
      : sql``;
  const { rows } = await sql<{ total: number }>`
    SELECT pg_catalog.count(*)::int AS total
    FROM ${sql.table(table)} r
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.department_id IN (${deptList})
      AND r.status IN (${statusList})
      AND NOT ludy_hr.is_self_employee(r.org_id, r.${sql.id(empCol)})
      ${targetExclusionSql}
      ${l1NonErasedSql(table)}
      AND ${leFilterSql('r.legal_entity_id', legalEntityId)}
  `.execute(ctx.trx);
  return Number(rows[0]?.total ?? 0);
}

async function hrActionFeedForManager(
  ctx: QueryContext,
  todayVn: string,
  windowDays: number,
  legalEntityId?: string,
  localizationPack: 'vn' | 'global' = 'vn',
): Promise<{ items: HrActionFeedItem[]; pliPeriod: string | null }> {
  const items: HrActionFeedItem[] = [];
  const todayCal = parseIsoCalendarDate(todayVn);
  const horizonIso = todayCal !== null ? addDaysLocalDate(todayVn, windowDays) : todayVn;

  const lifecycle = await loadActiveEmploymentLifecycle(ctx, todayVn, {
    contractNoticeDays: windowDays,
    probationNoticeDays: windowDays,
    ...(legalEntityId ? { legalEntityId } : {}),
  });
  appendLifecycleActionItems(items, todayVn, windowDays, lifecycle, {
    probation: '/hr/employees?focus=probation',
    contract: '/hr/employees?focus=expiring',
  });

  // Work permits (foreign non-exempt active employees)
  let wpExpiringCount = 0;
  let wpExpiringEarliest: string | null = null;
  let wpExpiredCount = 0;
  let wpExpiredEarliest: string | null = null;
  for (const emp of lifecycle.activeEmployees) {
    const alerts = workPermitAlertsFor(
      {
        status: 'active',
        erased: false,
        isForeign: emp.is_foreign,
        workPermitExempt: emp.work_permit_exempt,
        workPermitExpiresOn: emp.work_permit_expires_on === null ? null : isoDate(emp.work_permit_expires_on),
      },
      todayVn,
      windowDays,
    );
    for (const alert of alerts) {
      if (alert.code === 'work_permit_expiring_soon' && alert.targetDate !== null) {
        wpExpiringCount += 1;
        wpExpiringEarliest = minDate(wpExpiringEarliest, alert.targetDate);
      } else if (alert.code === 'work_permit_expired') {
        wpExpiredCount += 1;
        if (alert.targetDate !== null) wpExpiredEarliest = minDate(wpExpiredEarliest, alert.targetDate);
      }
    }
  }
  if (wpExpiredCount > 0) {
    items.push({
      id: 'work-permits-overdue',
      category: 'work_permits',
      bucket: 'overdue',
      count: wpExpiredCount,
      dueDate: wpExpiredEarliest,
      daysRemaining: daysRemainingFromToday(todayVn, wpExpiredEarliest),
      href: '/hr/employees',
      tabHint: 'work_permits',
      severity: 'critical',
    });
  }
  if (wpExpiringCount > 0 && wpExpiringEarliest !== null) {
    const days = daysRemainingFromToday(todayVn, wpExpiringEarliest);
    const bucket = classifyActionFeedBucket(days, windowDays);
    items.push({
      id: 'work-permits-upcoming',
      category: 'work_permits',
      bucket,
      count: wpExpiringCount,
      dueDate: wpExpiringEarliest,
      daysRemaining: days,
      href: '/hr/employees',
      tabHint: 'work_permits',
      severity: severityForActionFeedBucket(bucket),
    });
  }

  // Certificates & mandatory onboarding documents
  if (lifecycle.activeEmployees.length > 0 && todayCal !== null) {
    const certRows = await ctx.trx
      .selectFrom('ludy_hr.employee_certificate as c')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select(['c.expires_on', 'c.renewal_reminder_days'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'valid')
      .where('c.expires_on', 'is not', null)
      .where('c.expires_on', '<=', horizonIso)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(leFilterSql('c.legal_entity_id', legalEntityId))
      .orderBy('c.expires_on', 'asc')
      .limit(500)
      .execute();

    let certExpiringCount = 0;
    let certExpiringEarliest: string | null = null;
    let certExpiredCount = 0;
    let certExpiredEarliest: string | null = null;
    for (const cert of certRows) {
      if (cert.expires_on === null) continue;
      const expIso = isoDate(cert.expires_on);
      if (expIso < todayVn) {
        certExpiredCount += 1;
        certExpiredEarliest = minDate(certExpiredEarliest, expIso);
        continue;
      }
      const expCal = parseIsoCalendarDate(expIso);
      if (expCal === null) continue;
      const daysRemaining = diffCalendarDays(todayCal, expCal);
      const noticeWindow = Math.min(windowDays, Math.max(1, cert.renewal_reminder_days));
      if (daysRemaining >= 0 && daysRemaining <= noticeWindow) {
        certExpiringCount += 1;
        certExpiringEarliest = minDate(certExpiringEarliest, expIso);
      }
    }
    if (certExpiredCount > 0) {
      items.push({
        id: 'certificates-overdue',
        category: 'certificates',
        bucket: 'overdue',
        count: certExpiredCount,
        dueDate: certExpiredEarliest,
        daysRemaining: daysRemainingFromToday(todayVn, certExpiredEarliest),
        href: '/hr/employees',
        tabHint: 'certificates',
        severity: 'critical',
      });
    }
    if (certExpiringCount > 0 && certExpiringEarliest !== null) {
      const days = daysRemainingFromToday(todayVn, certExpiringEarliest);
      const bucket = classifyActionFeedBucket(days, windowDays);
      items.push({
        id: 'certificates-upcoming',
        category: 'certificates',
        bucket,
        count: certExpiringCount,
        dueDate: certExpiringEarliest,
        daysRemaining: days,
        href: '/hr/employees',
        tabHint: 'certificates',
        severity: severityForActionFeedBucket(bucket),
      });
    }

    // Global orgs check ['degree_certificate', 'health_check'] via mandatoryOnboardingDocumentKindsForPack
    // (consistent with employee-documents.ts, self-hub.ts, and #14393) so VN-only cccd_id and
    // tax_commitment_08 are never flagged; VN orgs check all 4 mandatory onboarding kinds.
    const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
    const anyScopedDoc = await ctx.trx
      .selectFrom('ludy_hr.employee_document')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null)
      .where(leFilterSql('legal_entity_id', legalEntityId))
      .limit(1)
      .executeTakeFirst();

    if (anyScopedDoc !== undefined) {
      const missingMandatoryEmployees = await countEmployeesMissingMandatoryDocs(
        ctx,
        todayVn,
        mandatoryKinds,
        legalEntityId,
      );
      if (missingMandatoryEmployees > 0) {
        items.push({
          id: 'missing-onboarding-docs',
          category: 'missing_onboarding_docs',
          bucket: 'attention',
          count: missingMandatoryEmployees,
          dueDate: null,
          daysRemaining: null,
          href: '/hr/employees',
          tabHint: 'documents',
          severity: 'warn',
        });
      }
    }
  }

  // Q1 leave carryover expiry
  if (todayCal !== null) {
    const carryoverRows = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
      )
      .select(['lce.id', 'lce.employee_id', 'lce.to_year', 'lce.carried_days', 'lce.expires_on'])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.status', '=', 'committed')
      .where(sql<boolean>`lce.carried_days > 0`)
      .where('lce.expires_on', '<=', horizonIso)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(leFilterSql('lce.legal_entity_id', legalEntityId))
      .orderBy('lce.expires_on', 'asc')
      .limit(500)
      .execute();

    if (carryoverRows.length > 0) {
      const takenMap = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, carryoverRows);
      let expiredCount = 0;
      let expiredEarliest: string | null = null;
      let expiringCount = 0;
      let expiringEarliest: string | null = null;
      for (const row of carryoverRows) {
        const takenQ1 = takenMap.get(row.id) ?? '0';
        if (!money(row.carried_days).minus(money(takenQ1)).gt(0)) continue;
        const expIso = isoDate(row.expires_on);
        if (expIso < todayVn) {
          expiredCount += 1;
          expiredEarliest = minDate(expiredEarliest, expIso);
        } else {
          expiringCount += 1;
          expiringEarliest = minDate(expiringEarliest, expIso);
        }
      }
      if (expiredCount > 0) {
        items.push({
          id: 'leave-carryover-overdue',
          category: 'leave_carryover',
          bucket: 'overdue',
          count: expiredCount,
          dueDate: expiredEarliest,
          daysRemaining: daysRemainingFromToday(todayVn, expiredEarliest),
          href: '/hr/attendance',
          tabHint: 'carryover',
          severity: 'critical',
        });
      }
      if (expiringCount > 0 && expiringEarliest !== null) {
        const days = daysRemainingFromToday(todayVn, expiringEarliest);
        const bucket = classifyActionFeedBucket(days, windowDays);
        items.push({
          id: 'leave-carryover-upcoming',
          category: 'leave_carryover',
          bucket,
          count: expiringCount,
          dueDate: expiringEarliest,
          daysRemaining: days,
          href: '/hr/attendance',
          tabHint: 'carryover',
          severity: severityForActionFeedBucket(bucket),
        });
      }
    }
  }

  // Pending approvals across HR queues
  const approvalCounts = await Promise.all([
    countPendingRows(ctx, 'ludy_hr.leave_request', ['pending_l1', 'pending_final'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.overtime_request', ['pending_l1', 'pending_final'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.attendance_correction_request', ['pending', 'pending_l1', 'pending_final'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.shift_swap_request', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.salary_advance_request', ['pending_l1', 'pending_final'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.business_trip_request', ['pending_l1', 'pending_final'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.dependent_request', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.onboarding_submission', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.employee_profile_change_request', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.employment_letter_request', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.payroll_adjustment_item', ['pending'], legalEntityId),
    countPendingRows(ctx, 'ludy_hr.kpi_commission_entry', ['draft'], legalEntityId),
  ]);
  const totalApprovals = approvalCounts.reduce((acc, n) => acc + n, 0);
  if (totalApprovals > 0) {
    items.push({
      id: 'pending-approvals',
      category: 'pending_approvals',
      bucket: 'attention',
      count: totalApprovals,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/attendance',
      tabHint: 'approvals',
      severity: 'warn',
    });
  }

  // Unlocked draft payroll runs (VN orgs; Global orgs emit dedicated `global-payroll-draft-open` watch)
  if (localizationPack !== 'global') {
    const draftPayrollRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'draft')
      .where(leFilterSql('legal_entity_id', legalEntityId))
      .executeTakeFirst();
    const draftPayrollCount = Number(draftPayrollRow?.total ?? 0);
    if (draftPayrollCount > 0) {
      items.push({
        id: 'draft-payroll-runs',
        category: 'draft_payroll_runs',
        bucket: 'attention',
        count: draftPayrollCount,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/payroll',
        tabHint: 'payroll_runs',
        severity: 'warn',
      });
    }
  }

  // Open appraisal cycles
  const openCycleRow = await ctx.trx
    .selectFrom('ludy_hr.review_cycle')
    .select([
      sql<number>`pg_catalog.count(*)::int`.as('total'),
      sql<string | null>`pg_catalog.min(COALESCE(manager_due_on, ends_on))::text`.as('earliest_due'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'open')
    .where(leFilterSql('legal_entity_id', legalEntityId))
    .executeTakeFirst();
  const openCycleCount = Number(openCycleRow?.total ?? 0);
  if (openCycleCount > 0) {
    const earliestDue =
      openCycleRow?.earliest_due !== null && openCycleRow?.earliest_due !== undefined
        ? isoDate(openCycleRow.earliest_due)
        : null;
    const days = daysRemainingFromToday(todayVn, earliestDue);
    const bucket = classifyActionFeedBucket(days, windowDays);
    items.push({
      id: 'open-appraisal-cycles',
      category: 'open_appraisal_cycles',
      bucket,
      count: openCycleCount,
      dueDate: earliestDue,
      daysRemaining: days,
      href: '/hr/employees',
      tabHint: 'appraisal',
      severity: severityForActionFeedBucket(bucket),
    });
  }

  // Unreturned offboarding / overdue assigned assets
  const assetRows = await ctx.trx
    .selectFrom('ludy_hr.employee_asset_handover as a')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
    )
    .select(['a.return_due_on', 'e.status as employee_status', 'e.ended_on'])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.status', '=', 'assigned')
    .where('e.erased_at', 'is', null)
    .where(leFilterSql('a.legal_entity_id', legalEntityId))
    .where((eb) =>
      eb.or([
        eb('e.status', '=', 'ended'),
        eb.and([eb('a.return_due_on', 'is not', null), eb('a.return_due_on', '<=', horizonIso)]),
      ]),
    )
    .limit(1000)
    .execute();
  if (assetRows.length > 0) {
    let earliestAssetDue: string | null = null;
    let minAssetDays: number | null = null;
    for (const row of assetRows) {
      const candidateDate =
        row.employee_status === 'ended'
          ? row.ended_on !== null
            ? isoDate(row.ended_on)
            : row.return_due_on !== null
              ? isoDate(row.return_due_on)
              : todayVn
          : row.return_due_on !== null
            ? isoDate(row.return_due_on)
            : row.ended_on !== null
              ? isoDate(row.ended_on)
              : todayVn;
      earliestAssetDue = minDate(earliestAssetDue, candidateDate);
      const rawDays = daysRemainingFromToday(todayVn, candidateDate);
      const effectiveDays =
        row.employee_status === 'ended' && rawDays !== null
          ? Math.min(-1, rawDays)
          : rawDays;
      if (effectiveDays !== null && (minAssetDays === null || effectiveDays < minAssetDays)) {
        minAssetDays = effectiveDays;
      }
    }
    const bucket = classifyActionFeedBucket(minAssetDays, windowDays);
    items.push({
      id: 'unreturned-offboarding-assets',
      category: 'unreturned_offboarding_assets',
      bucket,
      count: assetRows.length,
      dueDate: earliestAssetDue,
      daysRemaining: minAssetDays,
      href: '/hr/employees',
      tabHint: 'assets',
      severity: bucket === 'overdue' ? 'critical' : severityForActionFeedBucket(bucket),
    });
  }

  // Pending PIT 08/UQ-QTT-TNCN finalization forms
  const pitAgg = await ctx.trx
    .selectFrom('ludy_hr.pit_finalization_item as p')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.employee_id'),
    )
    .select([
      sql<number>`pg_catalog.count(*)::int`.as('total'),
      sql<number | null>`pg_catalog.min(p.tax_year)::int`.as('min_tax_year'),
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.erased_at', 'is', null)
    .where('e.erased_at', 'is', null)
    .where(leFilterSql('p.legal_entity_id', legalEntityId))
    .where((eb) =>
      eb.or([
        eb('p.authorization_status', 'in', ['pending_employee', 'pending_sign']),
        eb.and([eb('p.eligibility_status', '=', 'eligible'), eb('p.authorization_status', '=', 'not_requested')]),
      ]),
    )
    .executeTakeFirst();
  const pitPendingCount = Number(pitAgg?.total ?? 0);
  if (pitPendingCount > 0 && pitAgg?.min_tax_year !== null && pitAgg?.min_tax_year !== undefined) {
    const earliestPitDue = `${String(pitAgg.min_tax_year + 1)}-03-31`;
    const days = daysRemainingFromToday(todayVn, earliestPitDue);
    const bucket = classifyActionFeedBucket(days, windowDays);
    items.push({
      id: 'pending-pit-forms',
      category: 'pending_pit_forms',
      bucket,
      count: pitPendingCount,
      dueDate: earliestPitDue,
      daysRemaining: bucket === 'attention' ? null : days,
      href: '/hr/declarations',
      tabHint: 'pit_finalization',
      severity: severityForActionFeedBucket(bucket),
    });
  }

  // 01/PLI filing window
  const pliWindow = labor01PliWindowFor(todayVn, windowDays);
  let pliPeriod: string | null = null;
  if (
    pliWindow !== null &&
    (await hasLaborIn01PliPeriod(ctx, lifecycle.activeEmployees.length > 0, pliWindow.windowStart, legalEntityId))
  ) {
    pliPeriod = pliWindow.period;
    const bucket = classifyActionFeedBucket(pliWindow.daysRemaining, windowDays);
    items.push({
      id: 'pli-01-window',
      category: 'pli_01_window',
      bucket,
      count: 1,
      dueDate: pliWindow.dueDate,
      daysRemaining: pliWindow.daysRemaining,
      href: '/hr/declarations',
      tabHint: '01_pli',
      severity: pliWindow.daysRemaining <= 7 ? 'warn' : 'info',
    });
  }

  // Stage 38A S38A-2 (#9862) + Stage 38B S38B-2 (#10095): Deterministic branch understaffing (next 7d),
  // Art. 107 OT cap risk, and kiosk offline queue / anomaly watches (llmCost: 0).
  await Promise.all([
    appendBranchUnderstaffingWatch(ctx, items, todayVn, {
      isAdmin: true,
      managedLocationIds: new Set<string>(),
      legalEntityId,
    }),
    appendOvertimeCapRiskWatch(ctx, items, todayVn, legalEntityId),
    appendKioskOperationalWatches(ctx, items, todayVn, {
      isAdmin: true,
      managedLocationIds: new Set<string>(),
      legalEntityId,
    }),
    // Stage 39A S39A-2 (#10360): Owner/admin-only deterministic attendance bonus near-miss & branch payroll cost spike watches (llmCost: 0).
    appendAttendancePayAndBranchCostWatches(ctx, items, todayVn, legalEntityId),
    // Stage 39B S39B-2 (#10651): Deterministic staff expense pending & branch petty-cash soft-cap watches (llmCost: 0).
    appendStaffExpenseWatches(ctx, items, todayVn, {
      isAdmin: true,
      managedLocationIds: new Set<string>(),
      legalEntityId,
    }),
    // Stage 39C S39C-2 (#10856): Deterministic content-free commission approval & clawback review watches (llmCost: 0).
    appendCommissionWatches(ctx, items, {
      isAdmin: true,
      managedDepartmentIds: new Set<string>(),
      legalEntityId,
    }),
    // Stage 39D S39D-2 (#11136): Deterministic content-free payroll budget overrun & hiring headcount-slot alerts (llmCost: 0).
    appendBudgetWatches(ctx, items, todayVn, {
      isAdmin: true,
      managedDepartmentIds: new Set<string>(),
      managedLocationIds: new Set<string>(),
      legalEntityId,
    }),
    // Stage 40 S40-2 (#11626): Deterministic content-free Global Mode payroll watches (emitted ONLY for `global` orgs; zero amounts/PII, llmCost: 0),
    // followed by Stage 41 S41-2 (#11945) onboarding completeness & self-onboarding review watches deduplicated against Global payout watches.
    (async () => {
      const globalPayoutWatchEmployeeIds =
        localizationPack === 'global'
          ? await appendGlobalPayrollWatches(ctx, items, legalEntityId)
          : new Set<string>();
      await appendOnboardingWatches(
        ctx,
        items,
        todayVn,
        localizationPack,
        globalPayoutWatchEmployeeIds,
        legalEntityId,
      );
    })(),
  ]);

  return { items, pliPeriod };
}

async function appendBranchUnderstaffingWatch(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<void> {
  if (!opts.isAdmin && opts.managedLocationIds.size === 0) return;

  let entityQ = ctx.trx
    .selectFrom('ludy_hr.shift_staffing_target')
    .select('legal_entity_id')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('archived_at', 'is', null)
    .where(leFilterSql('legal_entity_id', opts.legalEntityId));
  if (!opts.isAdmin) {
    entityQ = entityQ.where('work_location_id', 'in', [...opts.managedLocationIds]);
  }
  const entityRows = await entityQ.limit(20).execute();
  if (entityRows.length === 0) return;

  const dateTo = addDaysLocalDate(todayVn, 6);
  const gapResults = await Promise.all(
    entityRows.map((row) =>
      loadBranchStaffingGaps(ctx.trx, ctx.orgId, {
        legalEntityId: row.legal_entity_id,
        isAdmin: opts.isAdmin,
        managedLocationIds: opts.managedLocationIds,
        managedDeptIds: new Set<string>(),
        dateFrom: todayVn,
        dateTo,
        includeCandidates: false,
      }),
    ),
  );

  let totalGaps = 0;
  let criticalCount = 0;
  let earliestGapDate: string | null = null;
  for (const res of gapResults) {
    totalGaps += res.totalGaps;
    criticalCount += res.criticalCount;
    for (const gap of res.gaps) {
      earliestGapDate = minDate(earliestGapDate, gap.workDate);
    }
  }
  if (totalGaps === 0) return;

  const days = daysRemainingFromToday(todayVn, earliestGapDate);
  items.push({
    id: 'shift-understaffed',
    category: 'shift_understaffed',
    bucket: 'within_7d',
    count: totalGaps,
    dueDate: earliestGapDate,
    daysRemaining: days,
    href: opts.isAdmin ? '/hr/attendance' : '/hr/my',
    tabHint: 'shifts',
    severity: criticalCount > 0 ? 'critical' : 'warn',
  });
}

async function appendOvertimeCapRiskWatch(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  legalEntityId?: string,
): Promise<void> {
  const year = todayVn.slice(0, 4);
  const month = todayVn.slice(0, 7);
  const fromMonth = `${year}-01`;
  const toMonth = `${year}-12`;

  const [annualCapHours, { rows: otRows }] = await Promise.all([
    loadOrgAnnualOvertimeCap(ctx.trx, ctx.orgId),
    sql<{
      employee_id: string;
      month_hours: string;
      ytd_hours: string;
    }>`
      SELECT
        ot.employee_id,
        COALESCE(SUM(CASE WHEN ot.month = ${month} THEN ot.hours::numeric ELSE 0 END), 0)::text AS month_hours,
        COALESCE(SUM(ot.hours::numeric), 0)::text AS ytd_hours
      FROM ludy_hr.overtime_request ot
      JOIN ludy_hr.payroll_employee e
        ON e.org_id = ot.org_id
       AND e.id = ot.employee_id
      WHERE ot.org_id = ${ctx.orgId}::uuid
        AND ot.month >= ${fromMonth}
        AND ot.month <= ${toMonth}
        AND ot.status IN ('pending_l1', 'pending_final', 'approved')
        AND e.erased_at IS NULL
        AND e.status = 'active'
        AND ${leFilterSql('ot.legal_entity_id', legalEntityId)}
      GROUP BY ot.employee_id
      LIMIT 1000
    `.execute(ctx.trx),
  ]);

  if (otRows.length === 0) return;

  const atRiskEmpIds = new Set<string>();
  let hasExceeded = false;
  const monthActiveEmpIds: string[] = [];

  for (const row of otRows) {
    if (money(row.month_hours || '0').gt(0)) {
      monthActiveEmpIds.push(row.employee_id);
    }
    const capEval = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: '0',
      existingDailyOtHours: '0',
      additionalOtHours: '0',
      existingMonthlyOtHours: row.month_hours || '0',
      existingAnnualOtHours: row.ytd_hours || '0',
      annualCapHours,
    });
    if (capEval.exceedsMonthlyCap || capEval.exceedsAnnualCap) {
      hasExceeded = true;
      atRiskEmpIds.add(row.employee_id);
    } else if (capEval.nearMonthlyCap || capEval.nearAnnualCap) {
      atRiskEmpIds.add(row.employee_id);
    }
  }

  // Also check daily combined normal shift + OT > 12h (Art. 107(2)(b)) in current month.
  if (monthActiveEmpIds.length > 0) {
    const dailyOtRows = await ctx.trx
      .selectFrom('ludy_hr.overtime_request as ot')
      .select([
        'ot.employee_id',
        'ot.work_date',
        sql<string>`COALESCE(SUM(ot.hours::numeric), 0)::text`.as('day_ot_hours'),
      ])
      .where('ot.org_id', '=', ctx.orgId)
      .where('ot.month', '=', month)
      .where('ot.status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .where('ot.employee_id', 'in', monthActiveEmpIds)
      .where(leFilterSql('ot.legal_entity_id', legalEntityId))
      .groupBy(['ot.employee_id', 'ot.work_date'])
      .limit(2000)
      .execute();

    if (dailyOtRows.length > 0) {
      const workDates = [...new Set(dailyOtRows.map((r) => isoDate(r.work_date)))];
      const shiftRows = await ctx.trx
        .selectFrom('ludy_hr.shift_assignment as a')
        .innerJoin('ludy_hr.shift_template as t', (join) =>
          join
            .onRef('t.org_id', '=', 'a.org_id')
            .onRef('t.legal_entity_id', '=', 'a.legal_entity_id')
            .onRef('t.id', '=', 'a.shift_template_id'),
        )
        .select([
          'a.employee_id',
          'a.work_date',
          't.start_minute',
          't.end_minute',
          't.break_minutes',
          't.crosses_midnight',
        ])
        .where('a.org_id', '=', ctx.orgId)
        .where('a.employee_id', 'in', monthActiveEmpIds)
        .where('a.work_date', 'in', workDates)
        .where(leFilterSql('a.legal_entity_id', legalEntityId))
        .limit(20000)
        .execute();

      const shiftHoursByEmpDate = new Map<string, ReturnType<typeof money>>();
      for (const s of shiftRows) {
        const key = `${s.employee_id}|${isoDate(s.work_date)}`;
        const net = shiftTemplateNetHours(s);
        const prev = shiftHoursByEmpDate.get(key) ?? money(0);
        shiftHoursByEmpDate.set(key, prev.plus(net));
      }

      for (const d of dailyOtRows) {
        const key = `${d.employee_id}|${isoDate(d.work_date)}`;
        const normalH = shiftHoursByEmpDate.get(key) ?? money(0);
        const dailyEval = evaluateLaborCodeArt107Caps({
          normalShiftHoursToday: normalH,
          existingDailyOtHours: d.day_ot_hours || '0',
          additionalOtHours: '0',
          existingMonthlyOtHours: '0',
          existingAnnualOtHours: '0',
          annualCapHours,
        });
        if (dailyEval.exceedsDailyCombinedCap) {
          hasExceeded = true;
          atRiskEmpIds.add(d.employee_id);
        }
      }
    }
  }

  if (atRiskEmpIds.size === 0) return;

  items.push({
    id: 'overtime-cap-risk',
    category: 'overtime_cap_risk',
    bucket: hasExceeded ? 'overdue' : 'attention',
    count: atRiskEmpIds.size,
    dueDate: null,
    daysRemaining: null,
    href: '/hr/attendance',
    tabHint: 'overtime',
    severity: hasExceeded ? 'critical' : 'warn',
  });
}

async function appendKioskOperationalWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<void> {
  if (!opts.isAdmin && opts.managedLocationIds.size === 0) return;

  let entityQ = ctx.trx
    .selectFrom('ludy_hr.kiosk_device')
    .select('legal_entity_id')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where(leFilterSql('legal_entity_id', opts.legalEntityId));
  if (!opts.isAdmin) {
    entityQ = entityQ.where('work_location_id', 'in', [...opts.managedLocationIds]);
  }
  const entityRows = await entityQ.limit(20).execute();
  if (entityRows.length === 0) return;

  let pendingQ = ctx.trx
    .selectFrom('ludy_hr.kiosk_offline_punch as op')
    .innerJoin('ludy_hr.kiosk_device as d', (join) =>
      join
        .onRef('d.org_id', '=', 'op.org_id')
        .onRef('d.legal_entity_id', '=', 'op.legal_entity_id')
        .onRef('d.id', '=', 'op.kiosk_device_id'),
    )
    .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
    .where('op.org_id', '=', ctx.orgId)
    .where('op.review_status', '=', 'pending')
    .where(leFilterSql('op.legal_entity_id', opts.legalEntityId));
  if (!opts.isAdmin) {
    pendingQ = pendingQ.where('d.work_location_id', 'in', [...opts.managedLocationIds]);
  }

  const fromDate = addDaysLocalDate(todayVn, -30);
  let lockedTotal = 0;
  let anomalyTotal = 0;
  let pendingTotal = 0;

  if (opts.isAdmin) {
    const [pendingRow, statsList] = await Promise.all([
      pendingQ.executeTakeFirst(),
      Promise.all(
        entityRows.map((row) =>
          sql<{
            locked_count: number;
            elevated_failure_count: number;
            offline_high_skew_count: number;
          }>`
            SELECT locked_count, elevated_failure_count, offline_high_skew_count
              FROM ludy_hr.kiosk_pin_anomaly_stats(
                ${ctx.orgId}::uuid,
                ${row.legal_entity_id}::uuid,
                ${fromDate}::date,
                ${todayVn}::date
              )
          `.execute(ctx.trx),
        ),
      ),
    ]);
    pendingTotal = Number(pendingRow?.total ?? 0);
    for (const res of statsList) {
      const row = res.rows[0];
      if (!row) continue;
      const locked = Number(row.locked_count ?? 0);
      const elevated = Number(row.elevated_failure_count ?? 0);
      const skew = Number(row.offline_high_skew_count ?? 0);
      lockedTotal += locked;
      anomalyTotal += Math.max(locked, elevated) + skew;
    }
  } else {
    // Non-admin branch managers see anomaly counts strictly scoped to their managed branches.
    const branchSkewQ = ctx.trx
      .selectFrom('ludy_hr.kiosk_offline_punch as op')
      .innerJoin('ludy_hr.kiosk_device as d', (join) =>
        join
          .onRef('d.org_id', '=', 'op.org_id')
          .onRef('d.legal_entity_id', '=', 'op.legal_entity_id')
          .onRef('d.id', '=', 'op.kiosk_device_id'),
      )
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('op.org_id', '=', ctx.orgId)
      .where('op.review_status', '<>', 'rejected')
      .where(leFilterSql('op.legal_entity_id', opts.legalEntityId))
      .where('d.work_location_id', 'in', [...opts.managedLocationIds])
      .where(sql<boolean>`pg_catalog.abs(op.clock_skew_seconds) > 300`)
      .where(sql<boolean>`(op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${fromDate}::date`)
      .where(sql<boolean>`(op.device_recorded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${todayVn}::date`);

    const [pendingRow, branchSkewRow] = await Promise.all([
      pendingQ.executeTakeFirst(),
      branchSkewQ.executeTakeFirst(),
    ]);
    pendingTotal = Number(pendingRow?.total ?? 0);
    anomalyTotal = Number(branchSkewRow?.total ?? 0);
  }

  if (pendingTotal > 0) {
    items.push({
      id: 'kiosk-offline-pending',
      category: 'kiosk_offline_pending',
      bucket: 'attention',
      count: pendingTotal,
      dueDate: null,
      daysRemaining: null,
      href: opts.isAdmin ? '/hr/attendance' : '/hr/my',
      tabHint: 'kiosk_offline',
      severity: 'warn',
    });
  }

  if (anomalyTotal > 0) {
    items.push({
      id: 'kiosk-anomaly-review',
      category: 'kiosk_anomaly_review',
      bucket: 'attention',
      count: anomalyTotal,
      dueDate: null,
      daysRemaining: null,
      href: opts.isAdmin ? '/hr/attendance' : '/hr/my',
      tabHint: 'kiosk_anomalies',
      severity: lockedTotal > 0 ? 'critical' : 'warn',
    });
  }
}

function priorMonthOfYm(month: string): string {
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr ?? '2026', 10);
  const m = Number.parseInt(mStr ?? '1', 10);
  if (m <= 1) return `${String(y - 1).padStart(4, '0')}-12`;
  return `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

async function appendAttendancePayAndBranchCostWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  legalEntityId?: string,
): Promise<void> {
  const month = todayVn.slice(0, 7);
  const prevMonth = priorMonthOfYm(month);

  // 1. Chuyen can near-miss watch: only inspect entities with both an active policy and a draft run for this month.
  // 2. Branch cost spike watch: only inspect entities with active branches, a current run, and a prior non-draft run.
  // Cap per-request fanout at 5 entities on the Home path.
  const [policyEntities, branchRunEntities] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .innerJoin('ludy_hr.attendance_bonus_policy as p', (join) =>
        join.onRef('p.org_id', '=', 'r.org_id').onRef('p.legal_entity_id', '=', 'r.legal_entity_id'),
      )
      .select('r.legal_entity_id')
      .distinct()
      .where('r.org_id', '=', ctx.orgId)
      .where('r.month', '=', month)
      .where('r.status', '=', 'draft')
      .where('p.active', '=', true)
      .where(leFilterSql('r.legal_entity_id', legalEntityId))
      .limit(5)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .innerJoin('ludy_hr.work_location as wl', (join) =>
        join.onRef('wl.org_id', '=', 'r.org_id').onRef('wl.legal_entity_id', '=', 'r.legal_entity_id'),
      )
      .innerJoin('ludy_hr.payroll_run as prev', (join) =>
        join.onRef('prev.org_id', '=', 'r.org_id').onRef('prev.legal_entity_id', '=', 'r.legal_entity_id'),
      )
      .select('r.legal_entity_id')
      .distinct()
      .where('r.org_id', '=', ctx.orgId)
      .where('r.month', '=', month)
      .where('wl.archived_at', 'is', null)
      .where('prev.month', '=', prevMonth)
      .where('prev.status', '<>', 'draft')
      .where(leFilterSql('r.legal_entity_id', legalEntityId))
      .limit(5)
      .execute(),
  ]);

  const [nearMissCounts, branchSpikeCounts] = await Promise.all([
    policyEntities.length > 0
      ? Promise.all(policyEntities.map((row) => computeNearMissCountForEntity(ctx, row.legal_entity_id, month)))
      : Promise.resolve([]),
    branchRunEntities.length > 0
      ? Promise.all(branchRunEntities.map((row) => computeBranchCostSpikeCountForEntity(ctx, row.legal_entity_id, month)))
      : Promise.resolve([]),
  ]);

  const nearMissTotal = nearMissCounts.reduce((acc, n) => acc + n, 0);
  if (nearMissTotal > 0) {
    items.push({
      id: 'chuyen-can-near-miss',
      category: 'chuyen_can_near_miss',
      bucket: 'attention',
      count: nearMissTotal,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'attendance_pay',
      severity: 'warn',
    });
  }

  const branchSpikeTotal = branchSpikeCounts.reduce((acc, n) => acc + n, 0);
  if (branchSpikeTotal > 0) {
    items.push({
      id: 'branch-cost-spike',
      category: 'branch_cost_spike',
      bucket: 'attention',
      count: branchSpikeTotal,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'branch_cost',
      severity: 'warn',
    });
  }
}

async function appendStaffExpenseWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<void> {
  const watches = await loadStaffExpenseWatchesForScope(ctx, todayVn, opts);
  const href = opts.isAdmin ? '/hr/employees' : '/hr/my';

  if (watches.pendingCount > 0) {
    items.push({
      id: 'staff-expense-pending',
      category: 'staff_expense_pending',
      bucket: 'attention',
      count: watches.pendingCount,
      dueDate: null,
      daysRemaining: null,
      href,
      tabHint: 'staff_expenses',
      severity: 'warn',
    });
  }

  if (watches.softCapAlertCount > 0) {
    items.push({
      id: 'petty-cash-cap-warning',
      category: 'petty_cash_cap_warning',
      bucket: 'attention',
      count: watches.softCapAlertCount,
      dueDate: null,
      daysRemaining: null,
      href,
      tabHint: 'staff_expenses',
      severity: watches.softCapExceededCount > 0 ? 'critical' : 'warn',
    });
  }
}

async function appendCommissionWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  opts: {
    isAdmin: boolean;
    managedDepartmentIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<void> {
  const watches = await loadCommissionWatchesForScope(ctx, opts);
  const href = opts.isAdmin ? '/hr/employees' : '/hr/my';

  if (watches.pendingApprovalCount > 0) {
    items.push({
      id: 'commission-pending-approval',
      category: 'commission_pending_approval',
      bucket: 'attention',
      count: watches.pendingApprovalCount,
      dueDate: null,
      daysRemaining: null,
      href,
      tabHint: 'commissions',
      severity: 'warn',
    });
  }

  if (watches.clawbackReviewCount > 0) {
    items.push({
      id: 'commission-clawback-review',
      category: 'commission_clawback_review',
      bucket: 'attention',
      count: watches.clawbackReviewCount,
      dueDate: null,
      daysRemaining: null,
      href,
      tabHint: 'commissions',
      severity: 'warn',
    });
  }
}

async function appendBudgetWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedDepartmentIds: ReadonlySet<string>;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<void> {
  const watches = await loadBudgetWatchesForScope(ctx, todayVn, opts);

  // Payroll money alerts strictly for owner / admin (zero VND, zero PII in feed payload).
  if (opts.isAdmin && watches.payrollBudgetOverrunCount > 0) {
    items.push({
      id: 'payroll-budget-overrun',
      category: 'payroll_budget_overrun',
      bucket: 'attention',
      count: watches.payrollBudgetOverrunCount,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'budget',
      severity: watches.payrollBudgetExceededCount > 0 ? 'critical' : 'warn',
    });
  }

  // Headcount-slot alerts for owner/admin and active L1/branch managers (strictly zero VND/PII).
  if (watches.hiringBudgetAlertCount > 0) {
    items.push({
      id: 'hiring-budget-alert',
      category: 'hiring_budget_alert',
      bucket: 'attention',
      count: watches.hiringBudgetAlertCount,
      dueDate: null,
      daysRemaining: null,
      href: opts.isAdmin ? '/hr/payroll' : '/hr/my',
      tabHint: opts.isAdmin ? 'budget' : 'headcount_slots',
      severity: watches.hiringBudgetExceededCount > 0 ? 'critical' : 'warn',
    });
  }
}

const ONBOARDING_WATCH_EMPLOYEE_LIMIT = 2000;
const EMPTY_DOC_KINDS: ReadonlySet<HrEmployeeDocumentKind> = new Set();

async function appendGlobalPayrollWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  legalEntityId?: string,
): Promise<Set<string>> {
  // Strictly content-free presence & count queries (llmCost: 0, zero amounts, zero PII, zero ctx.openMany).
  const [draftRow, missingPayoutRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('org_id', '=', ctx.orgId)
      .where('localization_pack', '=', 'global')
      .where('status', '=', 'draft')
      .where(leFilterSql('legal_entity_id', legalEntityId))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .innerJoin('ludy_hr.payroll_line as l', (j) =>
        j.onRef('l.org_id', '=', 'r.org_id').onRef('l.run_id', '=', 'r.id'),
      )
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
      )
      .select('l.employee_id')
      .distinct()
      .where('r.org_id', '=', ctx.orgId)
      .where('r.localization_pack', '=', 'global')
      .where('r.status', 'in', ['draft', 'approved'])
      .where('l.kind', '=', 'pay')
      .where('l.status', '=', 'calculated')
      .where('l.net', '>', '0')
      .where((eb) =>
        eb.or([eb('e.erased_at', 'is not', null), eb('e.bank_account_sealed', 'is', null)]),
      )
      .where(leFilterSql('r.legal_entity_id', legalEntityId))
      .limit(ONBOARDING_WATCH_EMPLOYEE_LIMIT)
      .execute(),
  ]);

  const draftCount = Number(draftRow?.total ?? 0);
  if (draftCount > 0) {
    items.push({
      id: 'global-payroll-draft-open',
      category: 'global_payroll_draft_open',
      bucket: 'attention',
      count: draftCount,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'global_close',
      severity: 'warn',
    });
  }

  const missingPayoutEmployeeIds = new Set(missingPayoutRows.map((r) => r.employee_id));
  if (missingPayoutEmployeeIds.size > 0) {
    items.push({
      id: 'global-payroll-missing-payout-details',
      category: 'global_payroll_missing_payout_details',
      bucket: 'attention',
      count: missingPayoutEmployeeIds.size,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees',
      severity: 'warn',
    });
  }
  return missingPayoutEmployeeIds;
}

async function appendOnboardingWatches(
  ctx: QueryContext,
  items: HrActionFeedItem[],
  todayVn: string,
  localizationPack: LocalizationPack,
  globalPayoutWatchEmployeeIds: ReadonlySet<string>,
  legalEntityId?: string,
): Promise<void> {
  // Stage 41 S41-2 (#11945): Strictly content-free presence & count queries (llmCost: 0, zero PII, zero ctx.openMany).
  const [empRows, submittedRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select([
        'e.id',
        'e.birth_date',
        'e.phone',
        'e.address',
        'e.emergency_contact',
        'e.bank_code',
        sql<boolean>`e.national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`e.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`e.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`e.bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null)
      .where(leFilterSql('e.legal_entity_id', legalEntityId))
      .limit(ONBOARDING_WATCH_EMPLOYEE_LIMIT)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.preboarding_invite as pi')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'pi.org_id').onRef('e.id', '=', 'pi.employee_id'),
      )
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('pi.org_id', '=', ctx.orgId)
      .where('pi.invite_kind', '=', 'employee_self_onboarding')
      .where('pi.status', '=', 'submitted')
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null)
      .where(leFilterSql('pi.legal_entity_id', legalEntityId))
      .executeTakeFirst(),
  ]);

  const contractByEmp = new Map<string, HrContractType>();
  if (empRows.length > 0 && localizationPack !== 'global') {
    const empIds = empRows.map((e) => e.id);
    const termsRes = await sql<{ employee_id: string; contract_type: HrContractType }>`
      SELECT DISTINCT ON (employee_id) employee_id, contract_type
        FROM ludy_hr.payroll_employment
       WHERE org_id = ${ctx.orgId}::uuid
         AND employee_id = ANY(${empIds}::uuid[])
         AND effective_from <= ${todayVn}::date
       ORDER BY employee_id, effective_from DESC, created_at DESC, id DESC
    `.execute(ctx.trx);
    for (const row of termsRes.rows) {
      contractByEmp.set(row.employee_id, row.contract_type);
    }
  }

  let missingPayrollCount = 0;
  for (const emp of empRows) {
    const comp = evaluateEmployeeCompleteness({
      localizationPack,
      erased: false,
      contractType: contractByEmp.get(emp.id) ?? null,
      hasBirthDate: emp.birth_date !== null,
      hasPhone: emp.phone !== null && emp.phone.trim() !== '',
      hasAddress: emp.address !== null && emp.address.trim() !== '',
      hasEmergencyContact: emp.emergency_contact !== null && emp.emergency_contact.trim() !== '',
      hasNationalId: emp.has_national_id,
      hasTaxCode: emp.has_tax_code,
      hasInsuranceNumber: emp.has_insurance_number,
      hasBankCode: emp.bank_code !== null && emp.bank_code.trim() !== '',
      hasBankAccount: emp.has_bank_account,
      validDocumentKinds: EMPTY_DOC_KINDS,
    });
    if (comp.payrollBlockingMissing.length === 0) continue;
    // Deduplicate with Stage 40's global-payroll-missing-payout-details watch: on Global orgs,
    // if an employee is already surfaced for missing payout details in an active run and bankPayout
    // is their only payroll blocker, do not emit a redundant second watch for the same gap.
    if (
      localizationPack === 'global' &&
      globalPayoutWatchEmployeeIds.has(emp.id) &&
      comp.payrollBlockingMissing.length === 1 &&
      comp.payrollBlockingMissing[0] === 'bankPayout'
    ) {
      continue;
    }
    missingPayrollCount += 1;
  }

  if (missingPayrollCount > 0) {
    items.push({
      id: 'hr-onboarding-missing-payroll-fields',
      category: 'onboarding_missing_payroll_fields',
      bucket: 'attention',
      count: missingPayrollCount,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees?missing=payroll_blocking',
      severity: 'warn',
    });
  }

  const submittedSelfCount = Number(submittedRow?.total ?? 0);
  if (submittedSelfCount > 0) {
    items.push({
      id: 'hr-self-onboarding-pending-review',
      category: 'self_onboarding_pending_review',
      bucket: 'attention',
      count: submittedSelfCount,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/employees?onboarding=submitted',
      severity: 'warn',
    });
  }
}

async function hrActionFeedForL1Manager(
  ctx: QueryContext,
  userId: string,
  todayVn: string,
  windowDays: number,
  legalEntityId?: string,
): Promise<{ isL1Manager: boolean; items: HrActionFeedItem[] }> {
  const [managedDepts, managedLocationRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', userId)
      .where('archived_at', 'is', null)
      .where(leFilterSql('legal_entity_id', legalEntityId))
      .execute(),
    loadManagedLocationSet(ctx.trx, ctx.orgId, userId),
  ]);
  const managedLocationIds = new Set(
    managedLocationRows
      .filter((loc) => !legalEntityId || loc.legal_entity_id === legalEntityId)
      .map((loc) => loc.id),
  );
  if (managedDepts.length === 0 && managedLocationIds.size === 0) {
    return { isL1Manager: false, items: [] };
  }

  const managedDeptIds = managedDepts.map((d) => d.id);
  const items: HrActionFeedItem[] = [];

  if (managedDeptIds.length > 0) {
    // Query each operational approval table directly via SECURITY DEFINER non-erased helpers
    // and managed-department probation/contract deadlines via SECURITY DEFINER aggregate summary
    // so member L1 managers never hit owner/admin-only RLS on payroll_employee or payroll_employment.
    const [l1Counts, lifecycleSummaryRes] = await Promise.all([
      Promise.all([
        countL1DeptPendingRows(ctx, 'ludy_hr.leave_request', ['pending_l1'], legalEntityId, managedDeptIds),
        countL1DeptPendingRows(ctx, 'ludy_hr.overtime_request', ['pending_l1'], legalEntityId, managedDeptIds),
        countL1DeptPendingRows(
          ctx,
          'ludy_hr.attendance_correction_request',
          ['pending', 'pending_l1'],
          legalEntityId,
          managedDeptIds,
        ),
        countL1DeptPendingRows(ctx, 'ludy_hr.shift_swap_request', ['pending'], legalEntityId, managedDeptIds),
        countL1DeptPendingRows(ctx, 'ludy_hr.salary_advance_request', ['pending_l1'], legalEntityId, managedDeptIds),
        countL1DeptPendingRows(ctx, 'ludy_hr.business_trip_request', ['pending_l1'], legalEntityId, managedDeptIds),
      ]),
      sql<{
        probation_overdue_count: number;
        probation_overdue_earliest: Date | string | null;
        probation_upcoming_count: number;
        probation_upcoming_earliest: Date | string | null;
        contract_expired_count: number;
        contract_expired_earliest: Date | string | null;
        contract_upcoming_count: number;
        contract_upcoming_earliest: Date | string | null;
      }>`
        SELECT
          probation_overdue_count,
          probation_overdue_earliest,
          probation_upcoming_count,
          probation_upcoming_earliest,
          contract_expired_count,
          contract_expired_earliest,
          contract_upcoming_count,
          contract_upcoming_earliest
        FROM ludy_hr.l1_managed_probation_contract_summary(
          ${ctx.orgId}::uuid,
          ${legalEntityId ?? null}::uuid,
          ${todayVn}::date,
          ${windowDays}::int
        )
      `.execute(ctx.trx),
    ]);

    const lifecycleSummary = lifecycleSummaryRes.rows[0];
    if (lifecycleSummary) {
      const toOptIso = (d: Date | string | null | undefined): string | null =>
        d === null || d === undefined ? null : isoDate(d);
      appendLifecycleActionItems(
        items,
        todayVn,
        windowDays,
        {
          probationOverdueCount: Number(lifecycleSummary.probation_overdue_count ?? 0),
          probationOverdueEarliest: toOptIso(lifecycleSummary.probation_overdue_earliest),
          probationEndingCount: Number(lifecycleSummary.probation_upcoming_count ?? 0),
          probationEarliest: toOptIso(lifecycleSummary.probation_upcoming_earliest),
          contractExpiredCount: Number(lifecycleSummary.contract_expired_count ?? 0),
          contractExpiredEarliest: toOptIso(lifecycleSummary.contract_expired_earliest),
          contractExpiringCount: Number(lifecycleSummary.contract_upcoming_count ?? 0),
          contractExpiringEarliest: toOptIso(lifecycleSummary.contract_upcoming_earliest),
        },
        { probation: '/hr/my', contract: '/hr/my' },
      );
    }

    const totalL1Approvals = l1Counts.reduce((acc, n) => acc + n, 0);
    if (totalL1Approvals > 0) {
      items.push({
        id: 'pending-approvals-l1',
        category: 'pending_approvals',
        bucket: 'attention',
        count: totalL1Approvals,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/my',
        tabHint: 'my_approvals',
        severity: 'warn',
      });
    }

    // Stage 39C S39C-2 (#10856): L1 department managers see content-free commission approval
    // and clawback review watches strictly for their managed departments (zero salary/VND data).
    await appendCommissionWatches(ctx, items, {
      isAdmin: false,
      managedDepartmentIds: new Set(managedDeptIds),
      legalEntityId,
    });
  }

  // Stage 38A S38A-2 (#9862) + Stage 38B S38B-2 (#10095): Branch managers see understaffing
  // and kiosk operational watches strictly for their active managed branches.
  if (managedLocationIds.size > 0) {
    await Promise.all([
      appendBranchUnderstaffingWatch(ctx, items, todayVn, {
        isAdmin: false,
        managedLocationIds,
        legalEntityId,
      }),
      appendKioskOperationalWatches(ctx, items, todayVn, {
        isAdmin: false,
        managedLocationIds,
        legalEntityId,
      }),
      // Stage 39B S39B-2 (#10651): Branch managers see expense pending & petty-cash cap watches strictly for their managed branches (zero salary/payroll watches).
      appendStaffExpenseWatches(ctx, items, todayVn, {
        isAdmin: false,
        managedLocationIds,
        legalEntityId,
      }),
    ]);
  }

  // Stage 39D S39D-2 (#11136): Active L1 department & branch managers see strictly non-monetary
  // headcount-slot alerts (`hiring-budget-alert`, ZERO VND/PII, NEVER `payroll-budget-overrun`).
  await appendBudgetWatches(ctx, items, todayVn, {
    isAdmin: false,
    managedDepartmentIds: new Set(managedDeptIds),
    managedLocationIds,
    legalEntityId,
  });

  return { isL1Manager: true, items };
}

export const hrActionFeed = defineQuery({
  name: 'hr.action_feed',
  input: zHrActionFeedAsk,
  access: ALL,
  handler: async (ctx, input): Promise<HrActionFeedResult> => {
    const now = input.now ? new Date(input.now) : new Date();
    const todayVn = vietnamToday(now);
    const windowDays = input.windowDays;
    const role = ctx.role ?? 'viewer';

    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') {
      return zHrActionFeedResult.parse(emptyActionFeedResult(todayVn, windowDays, role));
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['status', 'apps_off', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!tenant || tenant.status !== 'active' || tenant.apps_off.includes('hr')) {
      return zHrActionFeedResult.parse(emptyActionFeedResult(todayVn, windowDays, role));
    }

    if (ctx.role === 'owner' || ctx.role === 'admin') {
      const { items, pliPeriod } = await hrActionFeedForManager(
        ctx,
        todayVn,
        windowDays,
        input.legalEntityId,
        tenant.localization_pack === 'global' ? 'global' : 'vn',
      );
      const sorted = sortActionFeedItems(items);
      return zHrActionFeedResult.parse({
        todayVn,
        windowDays,
        callerRole: ctx.role,
        isL1Manager: false,
        llmCost: 0,
        items: sorted,
        bucketCounts: computeActionFeedBucketCounts(sorted),
        weeklyBrief: buildActionFeedBrief(sorted, pliPeriod),
      });
    }

    if (ctx.role === 'member') {
      const { isL1Manager, items } = await hrActionFeedForL1Manager(
        ctx,
        userOf(ctx.actor),
        todayVn,
        windowDays,
        input.legalEntityId,
      );
      const sorted = sortActionFeedItems(items);
      return zHrActionFeedResult.parse({
        todayVn,
        windowDays,
        callerRole: 'member',
        isL1Manager,
        llmCost: 0,
        items: sorted,
        bucketCounts: computeActionFeedBucketCounts(sorted),
        weeklyBrief: buildActionFeedBrief(sorted),
      });
    }

    return zHrActionFeedResult.parse(emptyActionFeedResult(todayVn, windowDays, role));
  },
});

export const hrTodayQueries = [hrToday, hrActionFeed];
