// SPDX-License-Identifier: AGPL-3.0-only
import {
  HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS,
  HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
  HR_TODAY_MANDATORY_DOCUMENT_KINDS,
  sortTodayItems,
  vietnamToday,
  zHrTodayAsk,
  zTodayItems,
  type HrOvertimeAnnualCapHours,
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
import { legalEntityScopeSql, userOf, workPermitAlertsFor } from './employees.ts';
import { evaluateAnnualOvertimeCap, loadEmployeeYtdOvertimeTotals } from './overtime.ts';
import { isoDate } from './payroll-dates.ts';
import { loadTakenDaysBeforeExpiryByEntry } from './leave-carryover.ts';
import { resolveSelfEmployee } from './self-helpers.ts';
import { addDaysLocalDate } from './shifts.ts';
import { loadUpcomingCelebrations } from './team-directory.ts';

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
export function labor01PliWindowFor(todayVn: string): Labor01PliWindow | null {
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
    if (daysRemaining >= 0 && daysRemaining <= HR_01PLI_WINDOW_DAYS) {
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
): Promise<boolean> {
  if (hasActiveEmployees) return true;
  const endedInYear = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('erased_at', 'is', null)
    .where('ended_on', '>=', windowStart)
    .limit(1)
    .executeTakeFirst();
  return endedInYear !== undefined;
}

/** Builds deterministic HR Home Today alerts for org `owner` and `admin` roles. */
export async function hrTodayItemsForManager(
  ctx: QueryContext,
  todayVn: string,
  annualCapHours: HrOvertimeAnnualCapHours = HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
): Promise<TodayItem[]> {
  const items: TodayItem[] = [];

  // Select only non-PII status and foreign work-permit metadata; never names, IDs, or wages.
  const activeEmployees = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'is_foreign', 'work_permit_exempt', 'work_permit_expires_on'])
    .where('org_id', '=', ctx.orgId)
    .where('erased_at', 'is', null)
    .where('status', '=', 'active')
    .where(legalEntityScopeSql('legal_entity_id'))
    .execute();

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

  let probationEndingCount = 0;
  let probationEarliest: string | null = null;
  let contractExpiringCount = 0;
  let contractExpiringEarliest: string | null = null;
  let contractExpiredCount = 0;

  if (activeEmployees.length > 0) {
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
      .where(legalEntityScopeSql('e.legal_entity_id'))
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

    const futureEmployments =
      currentEmployments.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.payroll_employment')
            .select(['employee_id', 'effective_from', 'contract_end_on', 'probation_end_on'])
            .where('org_id', '=', ctx.orgId)
            .where('effective_from', '>', todayVn)
            .execute()
        : [];
    const futureByEmployee = new Map<string, typeof futureEmployments>();
    for (const fut of futureEmployments) {
      futureByEmployee.set(fut.employee_id, [...(futureByEmployee.get(fut.employee_id) ?? []), fut]);
    }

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
          { asOf: todayVn, noticeDays: HR_CONTRACT_NOTICE_DAYS },
        ).alerts;
      } catch {
        // Legacy or hand-seeded malformed date bounds must never fail the whole Today feed.
        continue;
      }

      for (const alert of alerts) {
        if (
          !probationConverted &&
          alert.code === 'probation_ending_soon' &&
          alert.daysRemaining !== null &&
          alert.daysRemaining >= 0 &&
          alert.daysRemaining <= HR_PROBATION_NOTICE_DAYS &&
          alert.targetDate !== null
        ) {
          probationEndingCount += 1;
          probationEarliest = minDate(probationEarliest, alert.targetDate);
        } else if (!contractRenewed && pe.contract_type === 'fixed_term') {
          if (
            alert.code === 'contract_expiring_soon' &&
            alert.daysRemaining !== null &&
            alert.daysRemaining >= 0 &&
            alert.daysRemaining <= HR_CONTRACT_NOTICE_DAYS &&
            alert.targetDate !== null
          ) {
            contractExpiringCount += 1;
            contractExpiringEarliest = minDate(contractExpiringEarliest, alert.targetDate);
          } else if (alert.code === 'contract_expired') {
            contractExpiredCount += 1;
          }
        }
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
    const [anyOrgDoc, docRows] = await Promise.all([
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
        .select(['doc.employee_id', 'doc.document_kind', 'doc.status', 'doc.expires_on'])
        .where('doc.org_id', '=', ctx.orgId)
        .where('doc.erased_at', 'is', null)
        .where('doc.status', '!=', 'revoked')
        .where('e.erased_at', 'is', null)
        .where('e.status', '=', 'active')
        .where(legalEntityScopeSql('doc.legal_entity_id'))
        .limit(2000)
        .execute(),
    ]);

    const validMandatoryByEmp = new Map<string, Set<string>>();
    let docExpiringCount = 0;
    let docExpiringEarliest: string | null = null;
    let docExpiredCount = 0;

    for (const doc of docRows) {
      const expIso = doc.expires_on === null ? null : isoDate(doc.expires_on);
      if (doc.status === 'expired' || (doc.status === 'valid' && expIso !== null && expIso < todayVn)) {
        docExpiredCount += 1;
        continue;
      }
      if (doc.status === 'valid') {
        let kinds = validMandatoryByEmp.get(doc.employee_id);
        if (!kinds) {
          kinds = new Set<string>();
          validMandatoryByEmp.set(doc.employee_id, kinds);
        }
        kinds.add(doc.document_kind);
        if (expIso !== null && expIso >= todayVn && expIso <= docHorizonIso) {
          docExpiringCount += 1;
          docExpiringEarliest = minDate(docExpiringEarliest, expIso);
        }
      }
    }

    if (anyOrgDoc !== undefined) {
      let missingMandatoryEmployees = 0;
      for (const emp of activeEmployees) {
        const held = validMandatoryByEmp.get(emp.id);
        const missing = HR_TODAY_MANDATORY_DOCUMENT_KINDS.some((k) => !held?.has(k));
        if (missing) missingMandatoryEmployees += 1;
      }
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
      .where('lce.carried_days', '>', '0')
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
export async function hrTodayItemsForL1Manager(ctx: QueryContext): Promise<TodayItem[]> {
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (userId === null) return [];

  const managedDepts = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('manager_user_id', '=', userId)
    .where('archived_at', 'is', null)
    .execute();
  if (managedDepts.length === 0) return [];

  const managedDeptIds = managedDepts.map((d) => d.id);
  const out: TodayItem[] = [];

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

async function hrTodaySelfDocumentItems(ctx: QueryContext, todayVn: string): Promise<TodayItem[]> {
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
    const missingCount = HR_TODAY_MANDATORY_DOCUMENT_KINDS.filter((k) => !validKinds.has(k)).length;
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
      .select(['status', 'apps_off', 'hr_overtime_annual_cap_hours'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!tenant || tenant.status !== 'active' || tenant.apps_off.includes('hr')) {
      return [];
    }
    const annualCapHours: HrOvertimeAnnualCapHours =
      tenant.hr_overtime_annual_cap_hours === 300 ? 300 : HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS;

    if (ctx.role === 'owner' || ctx.role === 'admin') {
      const now = input.now ? new Date(input.now) : new Date();
      const todayVn = vietnamToday(now);
      return zTodayItems.parse(sortTodayItems(await hrTodayItemsForManager(ctx, todayVn, annualCapHours)));
    }

    if (ctx.role === 'member') {
      const now = input.now ? new Date(input.now) : new Date();
      const todayVn = vietnamToday(now);
      const [l1Items, celebrationItems, selfCertItems, selfDocItems, selfOtItems] = await Promise.all([
        hrTodayItemsForL1Manager(ctx),
        hrTodayCelebrationItems(ctx, todayVn, '/hr/my'),
        hrTodaySelfCertificateItems(ctx, todayVn),
        hrTodaySelfDocumentItems(ctx, todayVn),
        hrTodaySelfOvertimeCapItems(ctx, todayVn, annualCapHours),
      ]);
      return zTodayItems.parse(
        sortTodayItems([...l1Items, ...celebrationItems, ...selfCertItems, ...selfDocItems, ...selfOtItems]),
      );
    }

    return [];
  },
});

export const hrTodayQueries = [hrToday];
