// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 3 (#10308): On-demand metered @Vy Project Expense Cost & Receipt Auditor card.
// Mounted inside ProjectTimePanel strictly for project managers (owner / admin / project owner).
// Strictly Vy (gm) only, zero auto-spend on mount, zero DB writes, cross-org/project/epoch staleness guarded,
// decimal.js money formatting, OKLCH semantic tokens, >= 44px mobile touch targets, focusable table scroll region.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectExpenseCostAuditActionKind,
  ProjectExpenseCostAuditAiState,
  ProjectExpenseCostAuditFlagCode,
  ProjectExpenseCostAuditResult,
  ProjectExpenseCostAuditRiskLevel,
  ProjectExpenseCostAuditSeverity,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectExpenseVyAuditorCardProps {
  projectId: string;
  initialAudit?: ProjectExpenseCostAuditResult | null | undefined;
}

const ZERO = money('0');

function formatSignedMoneyAmount(raw: string, currency: string, locale: 'vi' | 'en'): string {
  const trimmed = raw.trim();
  if (!trimmed) return `0 ${currency}`;
  try {
    const val = money(trimmed);
    const sign = val.isNegative() ? '-' : '';
    const absStr = val.abs().toFixed(currency === 'VND' ? 0 : 2);
    return `${sign}${formatDecimalMoney(absStr, locale)} ${currency}`;
  } catch {
    return `${trimmed} ${currency}`;
  }
}

function formatPctDisplay(raw: string | null, locale: 'vi' | 'en'): string {
  if (!raw) return '-';
  const trimmed = raw.trim();
  const formatted = locale === 'vi' ? trimmed.replace('.', ',') : trimmed;
  return `${formatted}%`;
}

function riskBadgeVariant(risk: ProjectExpenseCostAuditRiskLevel): 'destructive' | 'warning' | 'success' {
  if (risk === 'critical') return 'destructive';
  if (risk === 'warn') return 'warning';
  return 'success';
}

function flagSeverityBadgeVariant(severity: ProjectExpenseCostAuditSeverity): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function actionPriorityBadgeVariant(priority: 'high' | 'medium' | 'low'): 'destructive' | 'warning' | 'secondary' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'secondary';
}

function voucherBadgeVariant(
  status: ProjectExpenseCostAuditResult['flaggedItems'][number]['effectiveVoucherStatus'],
  voucherVoided: boolean,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (voucherVoided) return 'destructive';
  if (status === 'posted') return 'success';
  if (status === 'pending' || status === 'approved') return 'warning';
  if (status === 'rejected' || status === 'failed' || status === 'expired') return 'destructive';
  return 'secondary';
}

type AiNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable';

function aiStateNoticeKey(aiState: ProjectExpenseCostAuditAiState): AiNoticeKey | null {
  switch (aiState) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'refused':
      return 'stateRefused';
    case 'unavailable':
      return 'stateUnavailable';
    default:
      return null;
  }
}

const FLAG_LABEL_KEYS: Record<ProjectExpenseCostAuditFlagCode, `flags.${ProjectExpenseCostAuditFlagCode}`> = {
  OVERDUE_UNBOOKED_VOUCHER: 'flags.OVERDUE_UNBOOKED_VOUCHER',
  OVERDUE_UNBILLED_PASSTHROUGH: 'flags.OVERDUE_UNBILLED_PASSTHROUGH',
  REJECTED_OR_FAILED_VOUCHER: 'flags.REJECTED_OR_FAILED_VOUCHER',
  UNBOOKED_EXPENSES_PENDING: 'flags.UNBOOKED_EXPENSES_PENDING',
  UNBILLED_PASSTHROUGH_PENDING: 'flags.UNBILLED_PASSTHROUGH_PENDING',
  BUDGET_OVER_100: 'flags.BUDGET_OVER_100',
  BUDGET_WARNING_80: 'flags.BUDGET_WARNING_80',
  NEGATIVE_MARGIN: 'flags.NEGATIVE_MARGIN',
  MISSING_VENDOR_OR_NOTE: 'flags.MISSING_VENDOR_OR_NOTE',
  UNCONFIGURED_COST_RATE: 'flags.UNCONFIGURED_COST_RATE',
};

const ACTION_KIND_KEYS: Record<ProjectExpenseCostAuditActionKind, `actionKinds.${ProjectExpenseCostAuditActionKind}`> = {
  propose_finance_voucher: 'actionKinds.propose_finance_voucher',
  reset_rejected_proposal: 'actionKinds.reset_rejected_proposal',
  create_passthrough_invoice: 'actionKinds.create_passthrough_invoice',
  review_budget_margin: 'actionKinds.review_budget_margin',
  complete_expense_details: 'actionKinds.complete_expense_details',
  configure_cost_rate: 'actionKinds.configure_cost_rate',
  keep_monitoring: 'actionKinds.keep_monitoring',
};

const VOUCHER_STATUS_KEYS: Record<
  ProjectExpenseCostAuditResult['flaggedItems'][number]['effectiveVoucherStatus'],
  `voucherStatus.${ProjectExpenseCostAuditResult['flaggedItems'][number]['effectiveVoucherStatus']}`
> = {
  none: 'voucherStatus.none',
  pending: 'voucherStatus.pending',
  approved: 'voucherStatus.approved',
  posted: 'voucherStatus.posted',
  rejected: 'voucherStatus.rejected',
  expired: 'voucherStatus.expired',
  failed: 'voucherStatus.failed',
  unknown: 'voucherStatus.unknown',
};

export function ProjectExpenseVyAuditorCard({
  projectId,
  initialAudit = null,
}: ProjectExpenseVyAuditorCardProps) {
  const t = useTranslations('projects.expenseCostAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const requestSeqRef = useRef(0);

  const [audit, setAudit] = useState<ProjectExpenseCostAuditResult | null>(initialAudit);
  const [actionError, setActionError] = useState<string | null>(null);

  const runAudit = useMutation(
    orpc.projects.expenses.vyCostAudit.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: activeProjectIdRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setAudit(res);
        setActionError(null);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      requestSeqRef.current += 1;
      setAudit(null);
      setActionError(null);
    }
  }, [projectId]);

  const handleRunAudit = () => {
    setActionError(null);
    runAudit.mutate({ projectId, locale });
  };

  const noticeKey = audit ? aiStateNoticeKey(audit.aiState) : null;
  const currency = audit?.metrics.currency ?? 'VND';
  const netMarginNegative =
    audit?.metrics.netMarginAmount != null && money(audit.metrics.netMarginAmount).lt(ZERO);

  return (
    <Card
      padding="md"
      className="space-y-4"
      data-testid="project-expense-vy-auditor-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {audit && (
              <Badge variant={riskBadgeVariant(audit.overallRisk)} data-testid="project-expense-vy-audit-risk">
                {t(`risk.${audit.overallRisk}`)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          size="sm"
          variant={audit ? 'outline' : 'default'}
          className="min-h-11 shrink-0 gap-1.5 px-3"
          disabled={runAudit.isPending}
          onClick={handleRunAudit}
          data-testid={audit ? 'project-expense-vy-audit-refresh' : 'project-expense-vy-audit-run'}
        >
          <ProjectIcon name="sparkles" />
          <span>{runAudit.isPending ? t('loadingBtn') : audit ? t('refreshBtn') : t('runBtn')}</span>
        </Button>
      </div>

      {actionError && <ErrorText data-testid="project-expense-vy-audit-error">{actionError}</ErrorText>}

      {runAudit.isPending && !audit && (
        <div data-testid="project-expense-vy-audit-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {!audit && !runAudit.isPending && (
        <p className="text-xs text-muted-foreground" data-testid="project-expense-vy-audit-idle">
          {t('idleHint')}
        </p>
      )}

      {audit && (
        <ProposalSurface
          as="section"
          proposed={audit.source === 'ai'}
          className="space-y-4"
          data-testid="project-expense-vy-audit-surface"
          data-audit-source={audit.source}
          data-audit-ai-state={audit.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="h3"
            badgeLabel={audit.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={audit.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-expense-vy-audit-source-badge"
            source={t('humanApprovalNote')}
            aside={
              <Badge variant="outline" className="tabular-nums">
                {t('asOfLabel', { date: audit.asOfDate })}
              </Badge>
            }
          />

          {noticeKey && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-expense-vy-audit-ai-notice"
            >
              {t(noticeKey)}
            </div>
          )}

          {audit.truncated && (
            <div
              role="status"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              data-testid="project-expense-vy-audit-truncated"
            >
              {t('truncatedNotice', {
                scanned: String(audit.metrics.scannedExpenseCount),
                total: String(audit.metrics.totalExpenseCount),
              })}
            </div>
          )}

          {!audit.financeEnabled && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-expense-vy-audit-finance-off"
            >
              {t('financeOffNotice')}
            </div>
          )}

          <div className="space-y-2">
            <p className="text-sm leading-relaxed text-foreground" data-testid="project-expense-vy-audit-summary">
              {audit.summary}
            </p>
            {audit.highlights.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="project-expense-vy-audit-highlights">
                {audit.highlights.map((item, idx) => (
                  <li key={`${idx}-${item.slice(0, 24)}`}>{item}</li>
                ))}
              </ul>
            )}
          </div>

          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="project-expense-vy-audit-kpis">
            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiTotalExpenses')}</dt>
              <dd className="mt-1 text-base font-semibold text-foreground tabular-nums">
                {formatSignedMoneyAmount(audit.metrics.totalExpenseAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiCountSub', { count: String(audit.metrics.totalExpenseCount) })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiUnbookedVouchers')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  audit.metrics.overdueUnbookedCount > 0 ? 'text-destructive' : 'text-foreground',
                )}
              >
                {formatSignedMoneyAmount(audit.metrics.unbookedAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiOverdueSub', {
                  count: String(audit.metrics.unbookedCount),
                  overdue: String(audit.metrics.overdueUnbookedCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiUnbilledPassthrough')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  audit.metrics.overdueUnbilledPassthroughCount > 0 ? 'text-warning' : 'text-foreground',
                )}
              >
                {formatSignedMoneyAmount(audit.metrics.unbilledPassthroughAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiOverdueSub', {
                  count: String(audit.metrics.unbilledPassthroughCount),
                  overdue: String(audit.metrics.overdueUnbilledPassthroughCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiBudgetAndMargin')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  netMarginNegative ? 'text-destructive' : 'text-foreground',
                )}
              >
                {audit.metrics.netMarginAmount != null
                  ? formatSignedMoneyAmount(audit.metrics.netMarginAmount, currency, locale)
                  : formatPctDisplay(audit.metrics.budgetUsedPct, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {audit.metrics.budgetUsedPct != null
                  ? t('kpiBudgetUsedSub', { pct: formatPctDisplay(audit.metrics.budgetUsedPct, locale) })
                  : audit.metrics.hasUnconfiguredCostRate
                    ? t('kpiUnratedHoursSub', { hours: audit.metrics.loggedHoursWithoutCostRate })
                    : t('kpiNoBudgetSub')}
              </dd>
            </div>
          </dl>

          {audit.flags.length > 0 && (
            <div className="space-y-2" data-testid="project-expense-vy-audit-flags">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('flagsHeading', { count: String(audit.flags.length) })}
              </h4>
              <ul className="flex flex-wrap gap-2">
                {audit.flags.map((flag) => (
                  <li key={flag.code}>
                    <Badge variant={flagSeverityBadgeVariant(flag.severity)} className="h-auto py-1 text-xs">
                      <span>{t(FLAG_LABEL_KEYS[flag.code])}</span>
                      <span className="tabular-nums opacity-80">({flag.count})</span>
                      {flag.amount && (
                        <span className="tabular-nums opacity-90">
                          {formatSignedMoneyAmount(flag.amount, currency, locale)}
                        </span>
                      )}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-muted-foreground">
              {t('flaggedTableHeading', { count: String(audit.flaggedItems.length) })}
            </h4>
            {audit.flaggedItems.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="project-expense-vy-audit-empty-flagged">
                {t('emptyFlagged')}
              </p>
            ) : (
              <div
                className="rounded-lg border border-border bg-background/80"
                data-testid="project-expense-vy-audit-table-region"
              >
                <Table
                  className="min-w-[640px] text-xs"
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': t('flaggedTableAria'),
                  }}
                >
                  <TableHeader>
                    <TableRow className="bg-muted/40 text-muted-foreground">
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colExpense')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colIncurred')}</TableHead>
                      <TableHead className="px-3 py-2 text-right text-xs font-medium">{t('colAmount')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colVoucher')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colPassthrough')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colFlags')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {audit.flaggedItems.map((item) => (
                      <TableRow key={item.expenseId} className="align-top">
                        <TableCell className="px-3 py-2 whitespace-normal">
                          <div className="font-medium text-foreground">{item.title}</div>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {item.vendorName ? item.vendorName : t('missingVendor')}
                            {!item.hasNote ? ` / ${t('missingNote')}` : ''}
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                          <div>{item.incurredOn}</div>
                          <div className="text-xs">{t('daysOld', { days: String(item.daysSinceIncurred) })}</div>
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right font-medium whitespace-nowrap tabular-nums text-foreground">
                          {formatSignedMoneyAmount(item.amount, item.currency, locale)}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          <Badge variant={voucherBadgeVariant(item.effectiveVoucherStatus, item.voucherVoided)}>
                            {item.voucherVoided
                              ? t('voucherStatus.voided')
                              : t(VOUCHER_STATUS_KEYS[item.effectiveVoucherStatus])}
                          </Badge>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          {item.billableToClient ? (
                            <Badge variant={item.billedAt !== null ? 'success' : 'warning'}>
                              {item.billedAt !== null ? t('passthroughBilled') : t('passthroughUnbilled')}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground">{t('passthroughInternal')}</span>
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-normal">
                          <div className="flex flex-wrap gap-1">
                            {item.flagCodes.map((code) => (
                              <Badge key={code} variant="outline" className="text-xs">
                                {t(FLAG_LABEL_KEYS[code])}
                              </Badge>
                            ))}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          {audit.recommendedActions.length > 0 && (
            <div className="space-y-2" data-testid="project-expense-vy-audit-actions">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('actionsHeading')}
              </h4>
              <ul className="space-y-2">
                {audit.recommendedActions.map((act, idx) => (
                  <li
                    key={`${act.kind}-${act.flagCode}-${idx}`}
                    className="rounded-lg border border-border bg-background/80 p-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={actionPriorityBadgeVariant(act.priority)}>
                        {t(`severity.${act.priority}`)}
                      </Badge>
                      <Badge variant="outline">{t(ACTION_KIND_KEYS[act.kind])}</Badge>
                      <span className="text-xs font-medium text-foreground">{act.label}</span>
                      {act.citedExpenseIds.length > 0 && (
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t('citedCount', { count: String(act.citedExpenseIds.length) })}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{act.rationale}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </ProposalSurface>
      )}
    </Card>
  );
}
