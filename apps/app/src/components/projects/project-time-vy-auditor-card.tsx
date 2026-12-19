// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 3 (#10494): On-demand metered @Vy Unbilled Time & Timesheet Auditor card.
// Mounted inside ProjectTimePanel strictly for project managers (owner / admin / project owner).
// Strictly Vy (gm) only, zero auto-spend on mount, zero DB writes, cross-org/project/epoch staleness guarded,
// decimal.js money formatting, OKLCH semantic tokens, >= 44px mobile touch targets, focusable table scroll region.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectTimeBillingAuditActionKind,
  ProjectTimeBillingAuditAiState,
  ProjectTimeBillingAuditFlagCode,
  ProjectTimeBillingAuditResult,
  ProjectTimeBillingAuditRiskLevel,
  ProjectTimeBillingAuditSeverity,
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
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectTimeVyAuditorCardProps {
  projectId: string;
  initialAudit?: ProjectTimeBillingAuditResult | null | undefined;
}

function formatMoneyDisplay(raw: string, currency: string, locale: 'vi' | 'en'): string {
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

function riskBadgeVariant(risk: ProjectTimeBillingAuditRiskLevel): 'destructive' | 'warning' | 'success' {
  if (risk === 'critical') return 'destructive';
  if (risk === 'warn') return 'warning';
  return 'success';
}

function flagSeverityBadgeVariant(severity: ProjectTimeBillingAuditSeverity): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function actionPriorityBadgeVariant(priority: 'high' | 'medium' | 'low'): 'destructive' | 'warning' | 'secondary' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'secondary';
}

function approvalStatusBadgeVariant(
  status: ProjectTimeBillingAuditResult['flaggedItems'][number]['approvalStatus'],
): 'success' | 'warning' | 'secondary' {
  if (status === 'approved') return 'success';
  if (status === 'submitted') return 'warning';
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

function aiStateNoticeKey(aiState: ProjectTimeBillingAuditAiState): AiNoticeKey | null {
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

const FLAG_LABEL_KEYS: Record<ProjectTimeBillingAuditFlagCode, `flags.${ProjectTimeBillingAuditFlagCode}`> = {
  MISSING_TIMESHEET_DAYS: 'flags.MISSING_TIMESHEET_DAYS',
  STALE_UNSUBMITTED_DRAFTS: 'flags.STALE_UNSUBMITTED_DRAFTS',
  STALE_PENDING_APPROVAL: 'flags.STALE_PENDING_APPROVAL',
  STALE_UNBILLED_BILLABLE_HOURS: 'flags.STALE_UNBILLED_BILLABLE_HOURS',
  APPROVED_BILLABLE_MISSING_RATE: 'flags.APPROVED_BILLABLE_MISSING_RATE',
  HR_CTV_PAYOUT_BOTTLENECK: 'flags.HR_CTV_PAYOUT_BOTTLENECK',
  ORPHANED_FINANCE_DRAFT: 'flags.ORPHANED_FINANCE_DRAFT',
};

const ACTION_KIND_KEYS: Record<ProjectTimeBillingAuditActionKind, `actionKinds.${ProjectTimeBillingAuditActionKind}`> = {
  remind_missing_timesheet: 'actionKinds.remind_missing_timesheet',
  nudge_unsubmitted_drafts: 'actionKinds.nudge_unsubmitted_drafts',
  approve_pending_timesheets: 'actionKinds.approve_pending_timesheets',
  create_finance_invoice_draft: 'actionKinds.create_finance_invoice_draft',
  configure_hourly_rates: 'actionKinds.configure_hourly_rates',
  follow_up_hr_payout: 'actionKinds.follow_up_hr_payout',
  unmark_orphaned_finance_draft: 'actionKinds.unmark_orphaned_finance_draft',
  keep_monitoring: 'actionKinds.keep_monitoring',
};

const APPROVAL_STATUS_KEYS: Record<
  ProjectTimeBillingAuditResult['flaggedItems'][number]['approvalStatus'],
  `approvalStatus.${ProjectTimeBillingAuditResult['flaggedItems'][number]['approvalStatus']}`
> = {
  draft: 'approvalStatus.draft',
  submitted: 'approvalStatus.submitted',
  approved: 'approvalStatus.approved',
};

export function ProjectTimeVyAuditorCard({
  projectId,
  initialAudit = null,
}: ProjectTimeVyAuditorCardProps) {
  const t = useTranslations('projects.timeBillingAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const requestSeqRef = useRef(0);

  const [audit, setAudit] = useState<ProjectTimeBillingAuditResult | null>(initialAudit);
  const [actionError, setActionError] = useState<string | null>(null);

  const runAudit = useMutation(
    orpc.projects.timesheet.vyBillingAudit.mutationOptions({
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
  const linkIssuesCount =
    (audit?.metrics.orphanedFinanceDraftCount ?? 0) +
    (audit?.metrics.hrPayoutBottleneckCount ?? 0);

  return (
    <Card
      padding="md"
      className="space-y-4"
      data-testid="project-time-vy-auditor-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {audit && (
              <Badge variant={riskBadgeVariant(audit.overallRisk)} data-testid="project-time-vy-audit-risk">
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
          data-testid={audit ? 'project-time-vy-audit-refresh' : 'project-time-vy-audit-run'}
        >
          <ProjectIcon name="sparkles" />
          <span>{runAudit.isPending ? t('loadingBtn') : audit ? t('refreshBtn') : t('runBtn')}</span>
        </Button>
      </div>

      {actionError && <ErrorText data-testid="project-time-vy-audit-error">{actionError}</ErrorText>}

      {runAudit.isPending && !audit && (
        <div data-testid="project-time-vy-audit-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {!audit && !runAudit.isPending && (
        <p className="text-xs text-muted-foreground" data-testid="project-time-vy-audit-idle">
          {t('idleHint')}
        </p>
      )}

      {audit && (
        <ProposalSurface
          as="section"
          proposed={audit.source === 'ai'}
          className="space-y-4"
          data-testid="project-time-vy-audit-surface"
          data-audit-source={audit.source}
          data-audit-ai-state={audit.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="h3"
            badgeLabel={audit.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={audit.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-time-vy-audit-source-badge"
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
              data-testid="project-time-vy-audit-ai-notice"
            >
              {t(noticeKey)}
            </div>
          )}

          {audit.truncated && (
            <div
              role="status"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              data-testid="project-time-vy-audit-truncated"
            >
              {t('truncatedNotice', {
                scanned: String(audit.metrics.scannedEntryCount),
                total: String(audit.metrics.totalEntryCount),
              })}
            </div>
          )}

          {!audit.financeEnabled && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-time-vy-audit-finance-off"
            >
              {t('financeOffNotice')}
            </div>
          )}

          {!audit.hrEnabled && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-time-vy-audit-hr-off"
            >
              {t('hrOffNotice')}
            </div>
          )}

          <div className="space-y-2">
            <p className="text-sm leading-relaxed text-foreground" data-testid="project-time-vy-audit-summary">
              {audit.summary}
            </p>
            {audit.highlights.length > 0 && (
              <ul
                className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                data-testid="project-time-vy-audit-highlights"
              >
                {audit.highlights.map((item, idx) => (
                  <li key={`${idx}-${item.slice(0, 24)}`}>{item}</li>
                ))}
              </ul>
            )}
          </div>

          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="project-time-vy-audit-kpis">
            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiUnbilledBillable')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  audit.metrics.staleUnbilledBillableCount > 0 ? 'text-destructive' : 'text-foreground',
                )}
              >
                {formatMoneyDisplay(audit.metrics.unbilledBillableAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiUnbilledSub', {
                  hours: formatDecimalHours(audit.metrics.unbilledBillableHours, locale),
                  stale: String(audit.metrics.staleUnbilledBillableCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiPendingApproval')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  audit.metrics.stalePendingApprovalCount > 0 ? 'text-warning' : 'text-foreground',
                )}
              >
                {formatDecimalHours(audit.metrics.stalePendingApprovalHours, locale)} h
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiPendingSub', {
                  pending: String(audit.metrics.stalePendingApprovalCount),
                  drafts: String(audit.metrics.staleUnsubmittedDraftCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiMissingTimesheets')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  audit.metrics.missingTimesheetDayCount > 0 ? 'text-warning' : 'text-foreground',
                )}
              >
                {t('kpiMissingDaysValue', { days: String(audit.metrics.missingTimesheetDayCount) })}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiMissingSub', {
                  members: String(audit.metrics.missingTimesheetMemberCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiLinkHealth')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  linkIssuesCount > 0 ? 'text-destructive' : 'text-foreground',
                )}
              >
                {t('kpiLinkIssuesValue', { count: String(linkIssuesCount) })}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiLinkSub', {
                  financeCount: String(audit.metrics.orphanedFinanceDraftCount),
                  hrCount: String(audit.metrics.hrPayoutBottleneckCount),
                })}
              </dd>
            </div>
          </dl>

          {audit.flags.length > 0 && (
            <div className="space-y-2" data-testid="project-time-vy-audit-flags">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('flagsHeading', { count: String(audit.flags.length) })}
              </h4>
              <ul className="flex flex-wrap gap-2">
                {audit.flags.map((flag) => (
                  <li key={flag.code}>
                    <Badge variant={flagSeverityBadgeVariant(flag.severity)} className="h-auto py-1 text-xs">
                      <span>{t(FLAG_LABEL_KEYS[flag.code])}</span>
                      <span className="tabular-nums opacity-80">({flag.count})</span>
                      {flag.hours && (
                        <span className="tabular-nums opacity-90">
                          {formatDecimalHours(flag.hours, locale)} h
                        </span>
                      )}
                      {flag.amount && (
                        <span className="tabular-nums opacity-90">
                          {formatMoneyDisplay(flag.amount, currency, locale)}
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
              <p className="text-xs text-muted-foreground" data-testid="project-time-vy-audit-empty-flagged">
                {t('emptyFlagged')}
              </p>
            ) : (
              <div
                className="rounded-lg border border-border bg-background/80"
                data-testid="project-time-vy-audit-table-region"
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
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colMemberTask')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colWorkDate')}</TableHead>
                      <TableHead className="px-3 py-2 text-right text-xs font-medium">{t('colHoursAmount')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colApproval')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colFlags')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {audit.flaggedItems.map((item) => (
                      <TableRow key={item.entryId} className="align-top">
                        <TableCell className="px-3 py-2 whitespace-normal">
                          <div className="font-medium text-foreground">
                            {item.userDisplayName ?? t('unknownMember')}
                          </div>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {item.taskTitle ?? t('unassignedTask')}
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                          <div>{item.workDate}</div>
                          {item.daysPending > 0 && (
                            <div className="text-xs">{t('daysPending', { days: String(item.daysPending) })}</div>
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right whitespace-nowrap tabular-nums">
                          <div className="font-medium text-foreground">
                            {formatDecimalHours(item.hours, locale)} h
                          </div>
                          {item.billableAmount ? (
                            <div className="text-xs text-muted-foreground">
                              {formatMoneyDisplay(item.billableAmount, item.currency, locale)}
                            </div>
                          ) : item.billable ? (
                            <div className="text-xs text-warning">{t('missingRate')}</div>
                          ) : (
                            <div className="text-xs text-muted-foreground">{t('nonBillable')}</div>
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          <Badge variant={approvalStatusBadgeVariant(item.approvalStatus)}>
                            {t(APPROVAL_STATUS_KEYS[item.approvalStatus])}
                          </Badge>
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
            <div className="space-y-2" data-testid="project-time-vy-audit-actions">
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
                      {act.citedEntryIds.length > 0 && (
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t('citedCount', { count: String(act.citedEntryIds.length) })}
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
