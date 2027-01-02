// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40-4 Vy -> HR PDPL-safe operational dispatch surface inside Vy Workspace v2 (#13968).
// Hard DESIGN.md 1.1 rule: Vy (gm) is the sole conversational interface. Zero "Hoi Ly" buttons
// and zero separate HR chat drawer. Strictly gated to owner/admin in the UI and server-side.
import { useRef, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  HR_VY_OPS_DISPATCH_KINDS,
  type HrVyOpsBhxhGlReconcilePack,
  type HrVyOpsCertificatesDisciplinePack,
  type HrVyOpsContractorsRecruitingPack,
  type HrVyOpsDispatchKind,
  type HrVyOpsDispatchResult,
  type HrVyOpsOffboardingExpensesCommissionPack,
  type HrVyOpsPayrollBudgetDeptCostPack,
  type HrVyOpsPayrollVarianceReviewPack,
  type HrVyOpsPitAnnualReconcilePack,
  type HrVyOpsTimesheetSignoffExceptionsPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export interface VyHrOpsDispatchPanelProps {
  orgId: string;
  slug: string;
  canManage: boolean;
}

const PACK_LINKS: Readonly<Record<HrVyOpsDispatchKind, string>> = {
  payroll_close_readiness_pack: '/$slug/hr/payroll',
  probation_contract_renewal_pack: '/$slug/hr/employees',
  onboarding_offboarding_gaps_pack: '/$slug/hr/employees',
  attendance_approval_triage_pack: '/$slug/hr/attendance',
  bhxh_gl_reconcile_pack: '/$slug/hr/payroll',
  payroll_variance_review_pack: '/$slug/hr/payroll',
  timesheet_signoff_and_exceptions_pack: '/$slug/hr/attendance',
  pit_annual_reconcile_pack: '/$slug/hr/payroll',
  payroll_budget_and_dept_cost_pack: '/$slug/hr/payroll',
  contractors_and_recruiting_pipeline_pack: '/$slug/hr/recruiting',
  offboarding_expenses_and_commission_pack: '/$slug/hr/payroll',
  certificates_and_discipline_compliance_pack: '/$slug/hr/employees',
};

function BhxhGlBadges({ pack }: { pack: HrVyOpsBhxhGlReconcilePack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  const mismatchCodes = new Set(pack.accounts.filter((a) => a.status === 'mismatch').map((a) => a.accountCode));
  const unpostedCodes = new Set(
    pack.accounts
      .filter((a) => a.status === 'unposted' && !mismatchCodes.has(a.accountCode))
      .map((a) => a.accountCode),
  );
  const matchedCodes = new Set(
    pack.accounts
      .filter((a) => a.status === 'matched' && !mismatchCodes.has(a.accountCode) && !unpostedCodes.has(a.accountCode))
      .map((a) => a.accountCode),
  );

  return (
    <div
      role="group"
      aria-label={t('bhxhGl.badgesLabel')}
      data-testid="vy-hr-ops-bhxh-gl-badges"
      className="flex flex-wrap gap-1.5"
    >
      {!pack.glAvailable ? (
        <Badge variant="warning">{t('bhxhGl.glUnavailable')}</Badge>
      ) : pack.frozenRunCount === 0 ? (
        <Badge variant="secondary">{t('bhxhGl.noFrozenRun')}</Badge>
      ) : (
        <>
          <Badge variant="outline" className="tabular-nums">
            {t('bhxhGl.glBadge', {
              matched: String(matchedCodes.size),
              mismatch: String(mismatchCodes.size),
              unposted: String(unpostedCodes.size),
            })}
          </Badge>
          <Badge
            variant={
              pack.pitTieOut.status === 'mismatch'
                ? 'destructive'
                : pack.pitTieOut.status === 'unposted'
                  ? 'warning'
                  : 'outline'
            }
          >
            {t('bhxhGl.pitBadge', {
              status: t(`bhxhGl.statuses.${pack.pitTieOut.status}`),
            })}
          </Badge>
          {pack.regime === 'tt133' || pack.regime === 'tt99' ? (
            <Badge variant="outline" className="tabular-nums">
              {t('bhxhGl.bhxhBadge', {
                mismatch: String(pack.funds.filter((f) => f.status === 'mismatch').length),
                unposted: String(pack.funds.filter((f) => f.status === 'unposted').length),
              })}
            </Badge>
          ) : null}
        </>
      )}
      <Badge variant="outline" className="tabular-nums">
        {pack.c12.imported
          ? t('bhxhGl.c12Imported', {
              missing: String(pack.c12.missingCount),
              extra: String(pack.c12.extraCount),
              diff: String(pack.c12.diffCount),
            })
          : t('bhxhGl.c12NotImported')}
      </Badge>
      <Badge variant="outline" className="tabular-nums">
        {t('bhxhGl.d02Badge', { total: String(pack.movements.d02Total) })}
      </Badge>
      <Badge
        variant={pack.tk1ts.missingInsuranceCount > 0 ? 'warning' : 'outline'}
        className="tabular-nums"
      >
        {t('bhxhGl.tk1tsBadge', {
          missing: String(pack.tk1ts.missingInsuranceCount),
        })}
      </Badge>
    </div>
  );
}

function formatSignedDecimal(raw: string): string {
  if (/^-?0(?:\.0+)?$/.test(raw)) return raw.replace(/^-/, '');
  return raw.startsWith('-') ? raw : `+${raw}`;
}

function PayrollVarianceBadges({ pack }: { pack: HrVyOpsPayrollVarianceReviewPack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  return (
    <div
      role="group"
      aria-label={t('payrollVariance.badgesLabel')}
      data-testid="vy-hr-ops-variance-badges"
      className="flex flex-wrap gap-1.5"
    >
      {!pack.hasRun ? (
        <Badge variant="secondary">{t('payrollVariance.noRun')}</Badge>
      ) : (
        <>
          <Badge variant="outline" className="tabular-nums">
            {t('payrollVariance.headcountBadge', {
              current: String(pack.headcount.current),
              baseline: String(pack.headcount.baseline),
            })}
          </Badge>
          {pack.headcount.current === 0 ? (
            <Badge variant="secondary">{t('payrollVariance.noLinesYet')}</Badge>
          ) : !pack.hasBaseline ? (
            <Badge variant="secondary">{t('payrollVariance.noBaseline')}</Badge>
          ) : pack.totalsSuppressed || pack.totals.net.deltaAmount === null ? (
            <Badge variant="warning">{t('payrollVariance.totalsSuppressed')}</Badge>
          ) : (
            <Badge variant="outline" className="tabular-nums">
              {t('payrollVariance.netDeltaBadge', {
                delta: formatSignedDecimal(pack.totals.net.deltaAmount),
                pct: pack.totals.net.deltaPercent !== null ? ` (${formatSignedDecimal(pack.totals.net.deltaPercent)}%)` : '',
              })}
            </Badge>
          )}
          <Badge
            variant={pack.headcount.flaggedCount > 0 ? 'warning' : 'outline'}
            className="tabular-nums"
          >
            {t('payrollVariance.flaggedBadge', {
              count: String(pack.headcount.flaggedCount),
            })}
          </Badge>
          {pack.hasBaseline && pack.suppressedDepartmentCount > 0 ? (
            <Badge variant="secondary" className="tabular-nums">
              {t('payrollVariance.suppressedDeptsBadge', {
                count: String(pack.suppressedDepartmentCount),
              })}
            </Badge>
          ) : null}
          {pack.hasBaseline
            ? pack.departments.slice(0, 6).map((dept) => (
                <Badge
                  key={dept.alias}
                  variant={dept.suppressed ? 'secondary' : 'outline'}
                  className="tabular-nums"
                >
                  {dept.suppressed || dept.deltaNet === null
                    ? t('payrollVariance.deptSuppressed', { alias: dept.alias })
                    : t('payrollVariance.deptDelta', {
                        alias: dept.alias,
                        delta: formatSignedDecimal(dept.deltaNet),
                        pct: dept.deltaPercent !== null ? ` (${formatSignedDecimal(dept.deltaPercent)}%)` : '',
                      })}
                </Badge>
              ))
            : null}
          {pack.hasBaseline && pack.departments.length > 6 ? (
            <Badge variant="outline" className="tabular-nums">
              +{String(pack.departments.length - 6)}
            </Badge>
          ) : null}
          {[...pack.reasonCounts]
            .sort((a, b) => {
              const rank = (r: string) =>
                r === 'refused_line' ? 0 : r === 'net_jump_over_20pct' ? 1 : 2;
              return rank(a.reason) - rank(b.reason);
            })
            .map((item) => (
              <Badge
                key={item.reason}
                variant={
                  item.reason === 'refused_line'
                    ? 'destructive'
                    : item.reason === 'net_jump_over_20pct'
                      ? 'warning'
                      : 'outline'
                }
                className="tabular-nums"
              >
                {t(`payrollVariance.reasons.${item.reason}`)}: {String(item.count)}
              </Badge>
            ))}
          {pack.movers.slice(0, 12).map((mover) => (
            <Badge key={mover.alias} variant="outline" className="tabular-nums">
              {mover.alias}
              {mover.departmentAlias ? ` (${mover.departmentAlias})` : ''}
              {mover.reasons.length > 0
                ? `: ${mover.reasons.map((r) => t(`payrollVariance.reasons.${r}`)).join(', ')}`
                : ''}
            </Badge>
          ))}
          {pack.totalMoverCount > 12 ? (
            <Badge variant="outline" className="tabular-nums">
              +{String(pack.totalMoverCount - 12)}
            </Badge>
          ) : null}
        </>
      )}
    </div>
  );
}

function TimesheetSignoffBadges({ pack }: { pack: HrVyOpsTimesheetSignoffExceptionsPack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  return (
    <div
      role="group"
      aria-label={t('timesheetExceptions.badgesLabel')}
      data-testid="vy-hr-ops-timesheet-badges"
      className="flex flex-wrap gap-1.5"
    >
      <Badge variant="outline">
        {t('timesheetExceptions.periodBadge', {
          status: t(`timesheetExceptions.periodStatuses.${pack.periodStatus}`),
        })}
      </Badge>
      <Badge variant={pack.signoff.disputed > 0 ? 'destructive' : pack.signoff.pending > 0 ? 'warning' : 'outline'} className="tabular-nums">
        {t('timesheetExceptions.signoffBadge', {
          pending: String(pack.signoff.pending),
          disputed: String(pack.signoff.disputed),
          confirmed: String(pack.signoff.confirmed),
        })}
      </Badge>
      <Badge variant={pack.exceptions.missingCheckoutCount > 0 ? 'warning' : 'outline'} className="tabular-nums">
        {t('timesheetExceptions.missingCheckoutBadge', {
          count: String(pack.exceptions.missingCheckoutCount),
        })}
      </Badge>
      {pack.exceptions.snapshotMissingCheckoutCount > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('timesheetExceptions.snapshotMissingCheckoutBadge', {
            count: String(pack.exceptions.snapshotMissingCheckoutCount),
          })}
        </Badge>
      ) : null}
      {pack.truncated ? (
        <Badge variant="secondary">{t('timesheetExceptions.truncatedBadge')}</Badge>
      ) : null}
      <Badge variant="outline" className="tabular-nums">
        {t('timesheetExceptions.lateEarlyBadge', {
          late: String(pack.exceptions.lateCount),
          early: String(pack.exceptions.earlyLeaveCount),
        })}
      </Badge>
      <Badge variant={pack.exceptions.geofenceKioskAnomalyCount > 0 ? 'warning' : 'outline'} className="tabular-nums">
        {t('timesheetExceptions.anomalyBadge', {
          count: String(pack.exceptions.geofenceKioskAnomalyCount),
        })}
      </Badge>
      {!pack.isGlobalPack
        ? pack.art107Warnings.map((w) => (
            <Badge
              key={w.code}
              variant={w.code.endsWith('exceeded') ? 'destructive' : 'warning'}
              className="tabular-nums"
            >
              {t(`timesheetExceptions.art107.${w.code}`)}: {String(w.count)}
            </Badge>
          ))
        : null}
      {pack.suppressedDepartmentCount > 0 ? (
        <Badge variant="secondary" className="tabular-nums">
          {t('timesheetExceptions.suppressedDeptsBadge', {
            count: String(pack.suppressedDepartmentCount),
          })}
        </Badge>
      ) : null}
      {pack.departments.slice(0, 6).map((dept) => (
        <Badge
          key={dept.alias}
          variant={dept.suppressed ? 'secondary' : 'outline'}
          className="tabular-nums"
        >
          {dept.suppressed || dept.pendingCount === null || dept.disputedCount === null || dept.missingCheckoutCount === null
            ? t('timesheetExceptions.deptSuppressed', { alias: dept.alias })
            : t('timesheetExceptions.deptSummary', {
                alias: dept.alias,
                pending: String(dept.pendingCount),
                disputed: String(dept.disputedCount),
                missing: String(dept.missingCheckoutCount),
              })}
        </Badge>
      ))}
      {pack.departments.length > 6 ? (
        <Badge variant="outline" className="tabular-nums">
          +{String(pack.departments.length - 6)}
        </Badge>
      ) : null}
    </div>
  );
}

function PitAnnualReconcileBadges({ pack }: { pack: HrVyOpsPitAnnualReconcilePack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  return (
    <div
      role="group"
      aria-label={t('pitAnnual.badgesLabel')}
      data-testid="vy-hr-ops-pit-annual-badges"
      className="flex flex-wrap gap-1.5"
    >
      <Badge variant="outline" className="tabular-nums">
        {pack.glAvailable
          ? t('pitAnnual.yearStatusBadge', {
              year: String(pack.taxYear),
              status: t(`pitAnnual.statuses.${pack.status}`),
            })
          : t('pitAnnual.yearUncheckedBadge', {
              year: String(pack.taxYear),
            })}
      </Badge>
      {!pack.glAvailable ? (
        <Badge variant="warning">{t('pitAnnual.glUnavailable')}</Badge>
      ) : null}
      {pack.totalsSuppressed ? (
        <Badge variant="warning">{t('pitAnnual.totalsSuppressed')}</Badge>
      ) : pack.totals.expectedTotalPit !== null ? (
        <Badge variant="outline" className="tabular-nums">
          {t('pitAnnual.expectedTotalBadge', { amount: pack.totals.expectedTotalPit })}
        </Badge>
      ) : null}
      {pack.glAvailable ? (
        <Badge
          variant={
            pack.discrepancies.mismatchMonths > 0
              ? 'destructive'
              : pack.discrepancies.unpostedMonths > 0
                ? 'warning'
                : 'outline'
          }
          className="tabular-nums"
        >
          {t('pitAnnual.monthsBadge', {
            mismatch: String(pack.discrepancies.mismatchMonths),
            unposted: String(pack.discrepancies.unpostedMonths),
            partial: String(pack.discrepancies.partialPaymentMonths),
          })}
        </Badge>
      ) : (
        <Badge variant="outline" className="tabular-nums">
          {t('pitAnnual.monthsUncheckedBadge', {
            count: String(pack.discrepancies.frozenRunCount),
          })}
        </Badge>
      )}
      <Badge
        variant={pack.checklist.missing03Tncn > 0 ? 'warning' : 'outline'}
        className="tabular-nums"
      >
        {t('pitAnnual.missing03Badge', { count: String(pack.checklist.missing03Tncn) })}
      </Badge>
      <Badge variant="outline" className="tabular-nums">
        {t('pitAnnual.pendingAuthBadge', { count: String(pack.checklist.pendingAuth) })}
      </Badge>
      {pack.suppressedMonthCount > 0 ? (
        <Badge variant="secondary" className="tabular-nums">
          {t('pitAnnual.suppressedMonthsBadge', { count: String(pack.suppressedMonthCount) })}
        </Badge>
      ) : null}
    </div>
  );
}

function BudgetDeptCostBadges({ pack }: { pack: HrVyOpsPayrollBudgetDeptCostPack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  return (
    <div
      role="group"
      aria-label={t('budgetCost.badgesLabel')}
      data-testid="vy-hr-ops-budget-cost-badges"
      className="flex flex-wrap gap-1.5"
    >
      {!pack.budgetAvailable ? (
        <Badge variant="warning">{t('budgetCost.budgetUnavailable')}</Badge>
      ) : pack.budgetTotalsSuppressed ? (
        <Badge variant="warning">{t('budgetCost.totalsSuppressed')}</Badge>
      ) : (
        <>
          {pack.committedOffersSuppressed ? (
            <Badge variant="secondary">{t('budgetCost.statusSuppressed')}</Badge>
          ) : (
            <Badge
              variant={
                pack.budgetOrg.status === 'over_budget'
                  ? 'destructive'
                  : pack.budgetOrg.status === 'near_cap'
                    ? 'warning'
                    : 'outline'
              }
            >
              {t('budgetCost.statusBadge', {
                status: t(`budgetCost.statuses.${pack.budgetOrg.status}`),
              })}
            </Badge>
          )}
          {pack.budgetOrg.varianceVsActual !== null ? (
            <Badge variant="outline" className="tabular-nums">
              {t('budgetCost.varianceBadge', {
                amount: formatSignedDecimal(pack.budgetOrg.varianceVsActual),
                currency: pack.currency,
              })}
            </Badge>
          ) : null}
        </>
      )}
      {pack.budgetAvailable && pack.committedOffersSuppressed ? (
        <Badge variant="secondary">{t('budgetCost.offersSuppressed')}</Badge>
      ) : null}
      {pack.budgetAvailable ? (
        pack.cashCliffsSuppressed ? (
          <Badge variant="secondary">{t('budgetCost.cashCliffSuppressed')}</Badge>
        ) : (
          <Badge variant={pack.cashCliffCount60d > 0 ? 'warning' : 'outline'} className="tabular-nums">
            {t('budgetCost.cashCliffBadge', { count: String(pack.cashCliffCount60d) })}
          </Badge>
        )
      ) : null}
      {pack.budgetAvailable && (pack.overBudgetScopeCount > 0 || pack.nearCapScopeCount > 0) ? (
        <Badge variant={pack.overBudgetScopeCount > 0 ? 'destructive' : 'warning'} className="tabular-nums">
          {t('budgetCost.scopesAlertBadge', {
            over: String(pack.overBudgetScopeCount),
            near: String(pack.nearCapScopeCount),
          })}
        </Badge>
      ) : null}
      {pack.deptCost.totalsSuppressed ? (
        <Badge variant="warning">{t('budgetCost.costTotalsSuppressed')}</Badge>
      ) : pack.deptCost.hasLockedRun && pack.deptCost.employerCost !== null ? (
        <Badge variant="outline" className="tabular-nums">
          {t('budgetCost.employerCostBadge', {
            amount: pack.deptCost.employerCost,
            currency: pack.currency,
          })}
        </Badge>
      ) : (
        <Badge variant="secondary">{t('budgetCost.noLockedRun')}</Badge>
      )}
      {pack.deptCost.accountAllocations.map((fn) => (
        <Badge
          key={fn.payFunction}
          variant={fn.suppressed ? 'secondary' : 'outline'}
          className="tabular-nums"
        >
          {fn.suppressed || fn.totalPersonnelCost === null
            ? t('budgetCost.fnSuppressed', { code: fn.accountCode })
            : t('budgetCost.fnCost', {
                code: fn.accountCode,
                amount: fn.totalPersonnelCost,
              })}
        </Badge>
      ))}
      {pack.suppressedBudgetDepartmentCount + pack.suppressedBudgetBranchCount + pack.deptCost.suppressedDepartmentCount > 0 ? (
        <Badge variant="secondary" className="tabular-nums">
          {t('budgetCost.suppressedScopesBadge', {
            count: String(
              pack.suppressedBudgetDepartmentCount +
                pack.suppressedBudgetBranchCount +
                pack.deptCost.suppressedDepartmentCount,
            ),
          })}
        </Badge>
      ) : null}
      {pack.truncated ? (
        <Badge variant="secondary">{t('budgetCost.truncatedBadge')}</Badge>
      ) : null}
    </div>
  );
}

function ContractorsRecruitingBadges({ pack }: { pack: HrVyOpsContractorsRecruitingPack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  const { contractors, recruiting } = pack;
  return (
    <div
      role="group"
      aria-label={t('contractorsRecruiting.badgesLabel')}
      data-testid="vy-hr-ops-contractors-recruiting-badges"
      className="flex flex-wrap gap-1.5"
    >
      <Badge variant="outline" className="tabular-nums">
        {t('contractorsRecruiting.activeContractorsBadge', {
          count: String(contractors.activeContractorsCount),
        })}
      </Badge>
      {!pack.isGlobalPack ? (
        <Badge
          variant={contractors.missingCommitment08Count > 0 ? 'warning' : 'outline'}
          className="tabular-nums"
        >
          {t('contractorsRecruiting.missing08Badge', {
            count: String(contractors.missingCommitment08Count),
          })}
        </Badge>
      ) : null}
      {contractors.missingTaxCodeCount > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('contractorsRecruiting.missingTaxCodeBadge', {
            count: String(contractors.missingTaxCodeCount),
          })}
        </Badge>
      ) : null}
      {contractors.payouts.pending.suppressed ? (
        <Badge variant="warning">{t('contractorsRecruiting.pendingSuppressed')}</Badge>
      ) : (
        <Badge variant="outline" className="tabular-nums">
          {t('contractorsRecruiting.pendingBadge', {
            count: String(contractors.payouts.pending.payoutCount),
            amount: contractors.payouts.pending.netAmount ?? '0',
            currency: pack.currency,
          })}
        </Badge>
      )}
      {contractors.payouts.approvedUnpaid.suppressed ? (
        <Badge variant="warning">{t('contractorsRecruiting.approvedSuppressed')}</Badge>
      ) : (
        <Badge
          variant={contractors.payouts.approvedUnpaid.payoutCount > 0 ? 'warning' : 'outline'}
          className="tabular-nums"
        >
          {t('contractorsRecruiting.approvedBadge', {
            count: String(contractors.payouts.approvedUnpaid.payoutCount),
            amount: contractors.payouts.approvedUnpaid.netAmount ?? '0',
            currency: pack.currency,
          })}
        </Badge>
      )}
      {contractors.payouts.totalUnpaid.suppressed ? (
        <Badge variant="secondary">{t('contractorsRecruiting.totalSuppressed')}</Badge>
      ) : null}
      {contractors.splitPaymentWarningPayoutCount > 0 ? (
        <Badge variant="destructive" className="tabular-nums">
          {t('contractorsRecruiting.splitWarningBadge', {
            count: String(contractors.splitPaymentWarningPayoutCount),
          })}
        </Badge>
      ) : null}
      <Badge variant="outline" className="tabular-nums">
        {t('contractorsRecruiting.openRolesBadge', {
          count: String(recruiting.openRolesCount),
        })}
      </Badge>
      <Badge
        variant={recruiting.slaOverdueStagesCount > 0 ? 'warning' : 'outline'}
        className="tabular-nums"
      >
        {t('contractorsRecruiting.slaOverdueBadge', {
          count: String(recruiting.slaOverdueStagesCount),
        })}
      </Badge>
      <Badge
        variant={recruiting.overdueScorecardsCount > 0 ? 'warning' : 'outline'}
        className="tabular-nums"
      >
        {t('contractorsRecruiting.overdueScorecardsBadge', {
          count: String(recruiting.overdueScorecardsCount),
        })}
      </Badge>
      <Badge
        variant={recruiting.expiringOffersCount > 0 ? 'destructive' : 'outline'}
        className="tabular-nums"
      >
        {t('contractorsRecruiting.expiringOffersBadge', {
          count: String(recruiting.expiringOffersCount),
        })}
      </Badge>
      {recruiting.timeToHire.suppressed ? (
        <Badge variant="secondary">{t('contractorsRecruiting.timeToHireSuppressed')}</Badge>
      ) : recruiting.timeToHire.avgDays !== null ? (
        <Badge variant="outline" className="tabular-nums">
          {t('contractorsRecruiting.timeToHireBadge', {
            days: recruiting.timeToHire.avgDays,
          })}
        </Badge>
      ) : null}
      {pack.truncated ? (
        <Badge variant="secondary">{t('contractorsRecruiting.truncatedBadge')}</Badge>
      ) : null}
    </div>
  );
}

function OffboardingExpensesCommissionBadges({
  pack,
}: {
  pack: HrVyOpsOffboardingExpensesCommissionPack;
}) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  const { offboarding, staffExpenses, salesCommissions } = pack;
  return (
    <div
      role="group"
      aria-label={t('offboardingExpensesCommission.badgesLabel')}
      data-testid="vy-hr-ops-offboarding-expenses-badges"
      className="flex flex-wrap gap-1.5"
    >
      <Badge variant="outline" className="tabular-nums">
        {t('offboardingExpensesCommission.offboardingCountBadge', {
          count: String(offboarding.employeeCount),
          blocked: String(offboarding.blockedCount),
        })}
      </Badge>
      {offboarding.settlementSuppressed ? (
        <Badge variant="warning">{t('offboardingExpensesCommission.settlementSuppressed')}</Badge>
      ) : (
        <Badge variant="outline" className="tabular-nums">
          {t('offboardingExpensesCommission.settlementBadge', {
            amount: offboarding.estimatedFinalPayNet ?? '0',
            currency: pack.currency,
          })}
        </Badge>
      )}
      {!pack.isGlobalPack && (offboarding.cert03MissingTaxCodeCount > 0 || offboarding.d02NeedsInsuranceNoCount > 0) ? (
        <Badge variant="warning" className="tabular-nums">
          {t('offboardingExpensesCommission.statutoryGapsBadge', {
            cert03: String(offboarding.cert03MissingTaxCodeCount),
            d02: String(offboarding.d02NeedsInsuranceNoCount),
          })}
        </Badge>
      ) : null}
      {staffExpenses.buckets.totalActive.suppressed ? (
        <Badge variant="warning">{t('offboardingExpensesCommission.expensesSuppressed')}</Badge>
      ) : (
        <Badge variant="outline" className="tabular-nums">
          {t('offboardingExpensesCommission.expensesTotalBadge', {
            count: String(staffExpenses.buckets.totalActive.claimCount),
            amount: staffExpenses.buckets.totalActive.amount ?? '0',
            currency: pack.currency,
          })}
        </Badge>
      )}
      {staffExpenses.softCapsSuppressed ? (
        <Badge variant="secondary">{t('offboardingExpensesCommission.softCapsSuppressed')}</Badge>
      ) : staffExpenses.softCapAlertCount > 0 || staffExpenses.softCapExceededCount > 0 ? (
        <Badge
          variant={staffExpenses.softCapExceededCount > 0 ? 'destructive' : 'warning'}
          className="tabular-nums"
        >
          {t('offboardingExpensesCommission.softCapBadge', {
            alert: String(staffExpenses.softCapAlertCount),
            exceeded: String(staffExpenses.softCapExceededCount),
          })}
        </Badge>
      ) : null}
      {staffExpenses.duplicateFlaggedCount > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('offboardingExpensesCommission.duplicateBadge', {
            count: String(staffExpenses.duplicateFlaggedCount),
          })}
        </Badge>
      ) : null}
      {!pack.isGlobalPack && staffExpenses.missingVatAboveThresholdCount > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('offboardingExpensesCommission.missingVatBadge', {
            count: String(staffExpenses.missingVatAboveThresholdCount),
          })}
        </Badge>
      ) : null}
      {salesCommissions.buckets.totalApproved.suppressed ? (
        <Badge variant="warning">{t('offboardingExpensesCommission.commissionsSuppressed')}</Badge>
      ) : (
        <Badge variant="outline" className="tabular-nums">
          {t('offboardingExpensesCommission.commissionsApprovedBadge', {
            count: String(salesCommissions.buckets.totalApproved.lineCount),
            amount: salesCommissions.buckets.totalApproved.amount ?? '0',
            currency: 'VND',
          })}
        </Badge>
      )}
      {salesCommissions.clawbackDraftCount > 0 || salesCommissions.clawbackApprovedCount > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('offboardingExpensesCommission.clawbackBadge', {
            draft: String(salesCommissions.clawbackDraftCount),
            approved: String(salesCommissions.clawbackApprovedCount),
          })}
        </Badge>
      ) : null}
      {pack.truncated ? (
        <Badge variant="secondary">{t('offboardingExpensesCommission.truncatedBadge')}</Badge>
      ) : null}
    </div>
  );
}

function CertificatesDisciplineBadges({ pack }: { pack: HrVyOpsCertificatesDisciplinePack }) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  const { certificates, discipline } = pack;
  return (
    <div
      role="group"
      aria-label={t('certificatesDiscipline.badgesLabel')}
      data-testid="vy-hr-ops-certs-discipline-badges"
      className="flex flex-wrap gap-1.5"
    >
      {certificates.expired.suppressed ? (
        <Badge variant="warning">{t('certificatesDiscipline.expiredSuppressed')}</Badge>
      ) : (
        <Badge
          variant={(certificates.expired.recordCount ?? 0) > 0 ? 'destructive' : 'outline'}
          className="tabular-nums"
        >
          {t('certificatesDiscipline.expiredBadge', {
            count: String(certificates.expired.recordCount ?? 0),
          })}
        </Badge>
      )}
      {certificates.expiringWithinHorizon.suppressed ? (
        <Badge variant="warning">{t('certificatesDiscipline.expiringSuppressed')}</Badge>
      ) : (
        <Badge
          variant={(certificates.expiringWithinHorizon.recordCount ?? 0) > 0 ? 'warning' : 'outline'}
          className="tabular-nums"
        >
          {t('certificatesDiscipline.expiringBadge', {
            days: String(pack.horizonDays),
            count: String(certificates.expiringWithinHorizon.recordCount ?? 0),
          })}
        </Badge>
      )}
      {certificates.missingEvidence.suppressed ? (
        <Badge variant="warning">{t('certificatesDiscipline.missingEvidenceSuppressed')}</Badge>
      ) : (
        <Badge
          variant={(certificates.missingEvidence.recordCount ?? 0) > 0 ? 'warning' : 'outline'}
          className="tabular-nums"
        >
          {t('certificatesDiscipline.missingEvidenceBadge', {
            count: String(certificates.missingEvidence.recordCount ?? 0),
          })}
        </Badge>
      )}
      {certificates.employeesWithoutValidCert.suppressed ? (
        <Badge variant="secondary">{t('certificatesDiscipline.noCertEmployeesSuppressed')}</Badge>
      ) : (certificates.employeesWithoutValidCert.recordCount ?? 0) > 0 ? (
        <Badge variant="outline" className="tabular-nums">
          {t('certificatesDiscipline.noCertEmployeesBadge', {
            count: String(certificates.employeesWithoutValidCert.recordCount ?? 0),
          })}
        </Badge>
      ) : null}
      {certificates.suppressedCategoryCount > 0 ? (
        <Badge variant="secondary" className="tabular-nums">
          {t('certificatesDiscipline.suppressedCategoriesBadge', {
            count: String(certificates.suppressedCategoryCount),
          })}
        </Badge>
      ) : null}
      {discipline.suppressed || discipline.expungementDueNow.suppressed ? (
        <Badge variant="warning">{t('certificatesDiscipline.expungementDueSuppressed')}</Badge>
      ) : (
        <Badge
          variant={(discipline.expungementDueNow.recordCount ?? 0) > 0 ? 'warning' : 'outline'}
          className="tabular-nums"
        >
          {t('certificatesDiscipline.expungementDueBadge', {
            count: String(discipline.expungementDueNow.recordCount ?? 0),
          })}
        </Badge>
      )}
      {!discipline.suppressed && discipline.expungementUpcoming.suppressed ? (
        <Badge variant="secondary">{t('certificatesDiscipline.expungementUpcomingSuppressed')}</Badge>
      ) : !discipline.suppressed && (discipline.expungementUpcoming.recordCount ?? 0) > 0 ? (
        <Badge variant="outline" className="tabular-nums">
          {t('certificatesDiscipline.expungementUpcomingBadge', {
            days: String(pack.horizonDays),
            count: String(discipline.expungementUpcoming.recordCount ?? 0),
          })}
        </Badge>
      ) : null}
      {!discipline.suppressed && discipline.missingHearingMetadata.suppressed ? (
        <Badge variant="secondary">{t('certificatesDiscipline.missingHearingSuppressed')}</Badge>
      ) : !discipline.suppressed && (discipline.missingHearingMetadata.recordCount ?? 0) > 0 ? (
        <Badge variant="warning" className="tabular-nums">
          {t('certificatesDiscipline.missingHearingBadge', {
            count: String(discipline.missingHearingMetadata.recordCount ?? 0),
          })}
        </Badge>
      ) : null}
      {discipline.suppressedFormCount > 0 ? (
        <Badge variant="secondary" className="tabular-nums">
          {t('certificatesDiscipline.suppressedFormsBadge', {
            count: String(discipline.suppressedFormCount),
          })}
        </Badge>
      ) : null}
      {pack.truncated ? (
        <Badge variant="secondary">{t('certificatesDiscipline.truncatedBadge')}</Badge>
      ) : null}
    </div>
  );
}

export function VyHrOpsDispatchPanel({ orgId, slug, canManage }: VyHrOpsDispatchPanelProps) {
  const t = useTranslations('vyWorkspace.hrOpsDispatch');
  const { locale } = useLocaleSetting();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const [selectedKind, setSelectedKind] = useState<HrVyOpsDispatchKind>('payroll_close_readiness_pack');
  const [taskText, setTaskText] = useState('');
  const [stageTasks, setStageTasks] = useState(false);
  const [lastResult, setLastResult] = useState<HrVyOpsDispatchResult | null>(null);
  const pendingKeyRef = useRef<{ sig: string; key: string } | null>(null);

  const readiness = useQuery({
    ...orpc.hr.vyOps.readiness.queryOptions({ input: {} }),
    enabled: canManage && Boolean(orgId),
    retry: false,
  });

  const dispatchMutation = useMutation(
    orpc.hr.vyOps.dispatch.mutationOptions({
      onSuccess: (data) => {
        pendingKeyRef.current = null;
        setLastResult(data);
      },
    }),
  );

  if (!canManage) return null;

  const hrUnavailable =
    readiness.isError || (readiness.data !== undefined && !readiness.data.appEnabled);

  const resolveIdempotencyKey = (sig: string): string => {
    if (pendingKeyRef.current?.sig === sig) {
      return pendingKeyRef.current.key;
    }
    let nonce: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      nonce = crypto.randomUUID();
    } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      nonce = `${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
    }
    const idempotencyKey = `hr-vy-${nonce}`;
    pendingKeyRef.current = { sig, key: idempotencyKey };
    return idempotencyKey;
  };

  const handleRunSelected = () => {
    const idempotencyKey = resolveIdempotencyKey(
      `pack:${orgId}:${selectedKind}:${stageTasks ? '1' : '0'}:${language}`,
    );
    dispatchMutation.mutate({
      kind: selectedKind,
      stageTasks,
      language,
      horizonDays: 30,
      journeyFilter: 'all',
      idempotencyKey,
    });
  };

  const handleRunPrompt = () => {
    const trimmed = taskText.trim();
    if (!trimmed) return;
    const idempotencyKey = resolveIdempotencyKey(
      `prompt:${orgId}:${trimmed}:${stageTasks ? '1' : '0'}:${language}`,
    );
    // Omit horizonDays and journeyFilter so extracted natural-language values are preserved.
    dispatchMutation.mutate({
      taskText: trimmed,
      stageTasks,
      language,
      idempotencyKey,
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (taskText.trim().length > 0) {
      handleRunPrompt();
    } else {
      handleRunSelected();
    }
  };

  return (
    <section
      data-testid="vy-hr-ops-dispatch-panel"
      aria-labelledby="vy-hr-ops-dispatch-heading"
      className="space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2
            id="vy-hr-ops-dispatch-heading"
            className="text-sm font-semibold text-foreground"
          >
            {t('heading')}
          </h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{t('pdplBadge')}</Badge>
          <Badge variant="secondary">{t('adminOnlyBadge')}</Badge>
        </div>
      </div>

      {hrUnavailable ? (
        <Card className="p-3.5 text-xs text-muted-foreground">
          {language === 'en'
            ? (readiness.data?.actionHintEn ?? t('hrUnavailable'))
            : (readiness.data?.actionHintVi ?? t('hrUnavailable'))}
        </Card>
      ) : (
        <Card className="space-y-3 p-3.5">
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {HR_VY_OPS_DISPATCH_KINDS.map((kind) => {
                const active = selectedKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedKind(kind)}
                    data-testid={`vy-hr-ops-pack-${kind}`}
                    className={cn(
                      'flex min-h-11 w-full flex-col items-start justify-center rounded-md border px-3 py-2 text-left transition-colors',
                      active
                        ? 'border-primary bg-accent text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                    )}
                  >
                    <span className="text-xs font-medium text-foreground">{t(`packs.${kind}.title`)}</span>
                    <span className="text-xs text-muted-foreground">{t(`packs.${kind}.hint`)}</span>
                  </button>
                );
              })}
            </div>

            <div className="space-y-2">
              <label htmlFor="vy-hr-ops-task-input" className="block text-xs font-medium text-foreground">
                {t('promptLabel')}
              </label>
              <input
                id="vy-hr-ops-task-input"
                type="text"
                value={taskText}
                onChange={(e) => setTaskText(e.target.value)}
                maxLength={600}
                placeholder={t('promptPlaceholder')}
                data-testid="vy-hr-ops-task-input"
                className="min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <label
              htmlFor="vy-hr-ops-stage-tasks"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
            >
              <Checkbox
                id="vy-hr-ops-stage-tasks"
                checked={stageTasks}
                onCheckedChange={(checked) => setStageTasks(checked === true)}
                data-testid="vy-hr-ops-stage-tasks"
              />
              <span>{t('stageTasksLabel')}</span>
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={dispatchMutation.isPending}
                onClick={handleRunSelected}
                data-testid="vy-hr-ops-run-selected"
                className={cn('min-h-11 px-3 text-xs', PHONE_TARGET)}
              >
                {dispatchMutation.isPending ? t('running') : t('runSelected')}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={dispatchMutation.isPending || taskText.trim().length === 0}
                data-testid="vy-hr-ops-run-prompt"
                className={cn('min-h-11 px-3 text-xs', PHONE_TARGET)}
              >
                {t('runPrompt')}
              </Button>
            </div>
          </form>

          {dispatchMutation.isError ? (
            <ErrorText>{errorMessage(dispatchMutation.error)}</ErrorText>
          ) : null}

          {lastResult ? (
            <div
              data-testid="vy-hr-ops-result"
              className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{t(`packs.${lastResult.kind}.title`)}</Badge>
                  <Badge variant="secondary">{t(`aiStates.${lastResult.ai}`)}</Badge>
                  <Badge variant="warning">{t('reviewOnlyBadge')}</Badge>
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">{lastResult.asOf}</span>
              </div>

              <p className="text-xs text-foreground">
                {language === 'en' ? lastResult.summaryEn : lastResult.summaryVi}
              </p>

              {lastResult.rationale ? (
                <p className="text-xs text-muted-foreground">{lastResult.rationale}</p>
              ) : null}

              {lastResult.pack.kind === 'probation_contract_renewal_pack' &&
              lastResult.pack.alerts.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {lastResult.pack.alerts.slice(0, 12).map((alert, idx) => (
                    <Badge key={`${alert.alias}-${alert.kind}-${idx}`} variant="outline" className="tabular-nums">
                      {alert.alias}: {t(`alertKinds.${alert.kind}`)} ({t(`dayBuckets.${alert.dayBucket}`)})
                    </Badge>
                  ))}
                </div>
              ) : null}

              {lastResult.pack.kind === 'bhxh_gl_reconcile_pack' ? (
                <BhxhGlBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'payroll_variance_review_pack' ? (
                <PayrollVarianceBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'timesheet_signoff_and_exceptions_pack' ? (
                <TimesheetSignoffBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'pit_annual_reconcile_pack' ? (
                <PitAnnualReconcileBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'payroll_budget_and_dept_cost_pack' ? (
                <BudgetDeptCostBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'contractors_and_recruiting_pipeline_pack' ? (
                <ContractorsRecruitingBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'offboarding_expenses_and_commission_pack' ? (
                <OffboardingExpensesCommissionBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.pack.kind === 'certificates_and_discipline_compliance_pack' ? (
                <CertificatesDisciplineBadges pack={lastResult.pack} />
              ) : null}

              {lastResult.draftTasks.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('draftTasksHeading')}</p>
                  <ul className="space-y-1 text-xs text-foreground">
                    {lastResult.draftTasks.map((task) => (
                      <li key={task.key} className="flex flex-wrap items-center justify-between gap-1">
                        <span>{language === 'en' ? task.titleEn : task.titleVi}</span>
                        <Badge variant="outline">{t(`priorities.${task.priority}`)}</Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {lastResult.stagedTaskIds.length > 0 ? (
                <p className="text-xs font-medium text-foreground tabular-nums">
                  {t('stagedTasksNote', { count: String(lastResult.stagedTaskIds.length) })}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground">{t('noSideEffectsNote')}</span>
                <Link
                  to={PACK_LINKS[lastResult.kind]}
                  params={{ slug }}
                  className={cn('text-xs font-medium text-primary underline underline-offset-4', PHONE_TARGET)}
                >
                  {t('openHrScreen')}
                </Link>
              </div>
            </div>
          ) : null}
        </Card>
      )}
    </section>
  );
}
