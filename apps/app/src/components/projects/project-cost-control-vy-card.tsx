// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 3 (#11387): Deterministic Cost Control & On-Demand Metered @Vy Auditor card.
// Mounted inside ProjectTimePanel strictly for project managers (owner / admin / project owner).
// Deterministic risk pills and KPIs render immediately via read-only summary query (zero AI spend
// on mount); optional 1-click @Vy executive brief runs strictly on demand under 'projects.cost_control_audit'.
// Strictly Vy (gm) only, zero DB writes, cross-org/project/epoch staleness guarded, decimal.js
// formatting, semantic theme tokens, >= 44px mobile touch targets, focusable table scroll regions.
import { useMutation, useQuery } from '@tanstack/react-query';
import type {
  ProjectCostControlActionKind,
  ProjectCostControlActionPriority,
  ProjectCostControlAiState,
  ProjectCostControlAuditResult,
  ProjectCostControlFlagCode,
  ProjectCostControlRiskLevel,
  ProjectCostControlSeverity,
  ProjectCostControlSummaryResult,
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

export interface ProjectCostControlVyCardProps {
  projectId: string;
  initialSummary?: ProjectCostControlSummaryResult | null | undefined;
  initialAudit?: ProjectCostControlAuditResult | null | undefined;
}

function formatMoneyAmount(raw: string, currency: string, locale: 'vi' | 'en'): string {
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

function riskBadgeVariant(risk: ProjectCostControlRiskLevel): 'destructive' | 'warning' | 'success' {
  if (risk === 'critical') return 'destructive';
  if (risk === 'warn') return 'warning';
  return 'success';
}

function flagSeverityBadgeVariant(
  severity: ProjectCostControlSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function actionPriorityBadgeVariant(
  priority: ProjectCostControlActionPriority,
): 'destructive' | 'warning' | 'secondary' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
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

function aiStateNoticeKey(aiState: ProjectCostControlAiState): AiNoticeKey | null {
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

const FLAG_LABEL_KEYS: Record<ProjectCostControlFlagCode, `flags.${ProjectCostControlFlagCode}`> = {
  OVERDUE_CASH_ADVANCE: 'flags.OVERDUE_CASH_ADVANCE',
  UNLINKED_FINANCE_ADVANCE: 'flags.UNLINKED_FINANCE_ADVANCE',
  PENDING_FINANCE_PROPOSAL: 'flags.PENDING_FINANCE_PROPOSAL',
  ADVANCE_EXPOSURE_MARGIN_EROSION: 'flags.ADVANCE_EXPOSURE_MARGIN_EROSION',
  PROVISIONAL_MATERIAL_COST: 'flags.PROVISIONAL_MATERIAL_COST',
  MATERIAL_BUDGET_OVERRUN: 'flags.MATERIAL_BUDGET_OVERRUN',
  POTENTIAL_MATERIAL_EXPENSE_DUPLICATE: 'flags.POTENTIAL_MATERIAL_EXPENSE_DUPLICATE',
};

const ACTION_KIND_KEYS: Record<
  ProjectCostControlActionKind,
  `actionKinds.${ProjectCostControlActionKind}`
> = {
  follow_up_overdue_advance: 'actionKinds.follow_up_overdue_advance',
  bridge_advance_to_finance: 'actionKinds.bridge_advance_to_finance',
  follow_up_pending_proposal: 'actionKinds.follow_up_pending_proposal',
  review_advance_margin_exposure: 'actionKinds.review_advance_margin_exposure',
  reconcile_provisional_materials: 'actionKinds.reconcile_provisional_materials',
  review_material_budget_overrun: 'actionKinds.review_material_budget_overrun',
  check_material_expense_duplicate: 'actionKinds.check_material_expense_duplicate',
  keep_monitoring: 'actionKinds.keep_monitoring',
};

function summarySignature(data: ProjectCostControlSummaryResult): string {
  return [
    data.locale,
    data.overallRisk,
    data.metrics.openAdvanceAmount,
    data.metrics.materialCostAmount,
    data.metrics.totalActualCostAmount,
    data.metrics.projectedExposureOverBudgetAmount ?? '',
    data.flags.map((f) => `${f.code}:${f.count}:${f.amount ?? ''}`).join(','),
  ].join('|');
}

export function ProjectCostControlVyCard({
  projectId,
  initialSummary = null,
  initialAudit = null,
}: ProjectCostControlVyCardProps) {
  const t = useTranslations('projects.costControlAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const requestSeqRef = useRef(0);

  const [audit, setAudit] = useState<ProjectCostControlAuditResult | null>(initialAudit);
  const [actionError, setActionError] = useState<string | null>(null);

  const summaryQuery = useQuery({
    ...orpc.projects.costControl.summary.queryOptions({
      input: { projectId, locale },
    }),
    ...(initialSummary ? { initialData: initialSummary } : {}),
  });

  const runAudit = useMutation(
    orpc.projects.costControl.vyAudit.mutationOptions({
      onMutate: (vars) => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        const summaryKey = orpc.projects.costControl.summary.queryOptions({
          input: { projectId: vars.projectId, locale: vars.locale ?? locale },
        }).queryKey;
        const originSummaryUpdatedAt = queryClient.getQueryState(summaryKey)?.dataUpdatedAt ?? 0;
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: activeProjectIdRef.current,
          originEpoch: getCacheEpoch(queryClient),
          originSummaryUpdatedAt,
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const originSummaryUpdatedAt = context?.originSummaryUpdatedAt ?? 0;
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
        // Sync live summary cache with the freshly read DB snapshot returned by vyAudit ONLY
        // if no fresher summary fetch completed while vyAudit was in flight (prevents reverting
        // concurrent advance settlements or expense edits made during AI generation).
        const summaryKey = orpc.projects.costControl.summary.queryOptions({
          input: { projectId: res.projectId, locale: res.locale },
        }).queryKey;
        const currentSummaryUpdatedAt = queryClient.getQueryState(summaryKey)?.dataUpdatedAt ?? 0;
        if (currentSummaryUpdatedAt === originSummaryUpdatedAt) {
          const summarySnapshot: ProjectCostControlSummaryResult = {
            projectId: res.projectId,
            projectName: res.projectName,
            asOfDate: res.asOfDate,
            locale: res.locale,
            financeEnabled: res.financeEnabled,
            truncated: res.truncated,
            overallRisk: res.overallRisk,
            metrics: res.metrics,
            flags: res.flags,
            flaggedAdvances: res.flaggedAdvances,
            flaggedMaterials: res.flaggedMaterials,
            duplicatePairs: res.duplicatePairs,
            recommendedActions: res.recommendedActions,
          };
          queryClient.setQueryData(summaryKey, summarySnapshot);
        }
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

  const activeAudit =
    audit && audit.projectId === projectId && audit.locale === locale ? audit : null;
  const queriedSummary =
    summaryQuery.data &&
    summaryQuery.data.projectId === projectId &&
    summaryQuery.data.locale === locale
      ? summaryQuery.data
      : null;
  // Live deterministic summary always drives pills, KPIs, and tables so refetches after
  // settlements or edits never freeze behind an older @Vy narrative snapshot.
  const activeData: ProjectCostControlSummaryResult | null = queriedSummary ?? activeAudit;
  const isAuditStale =
    activeAudit !== null &&
    queriedSummary !== null &&
    summarySignature(queriedSummary) !== summarySignature(activeAudit);

  const noticeKey = activeAudit ? aiStateNoticeKey(activeAudit.aiState) : null;
  const currency = activeData?.metrics.currency ?? 'VND';

  return (
    <Card
      padding="md"
      className="space-y-4"
      data-testid="project-cost-control-vy-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {activeData && (
              <Badge
                variant={riskBadgeVariant(activeData.overallRisk)}
                data-testid="project-cost-control-risk"
              >
                {t(`risk.${activeData.overallRisk}`)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          size="sm"
          variant={activeAudit ? 'outline' : 'default'}
          className="min-h-11 shrink-0 gap-1.5 px-3"
          disabled={runAudit.isPending}
          onClick={handleRunAudit}
          data-testid={
            activeAudit ? 'project-cost-control-vy-refresh' : 'project-cost-control-vy-run'
          }
        >
          <ProjectIcon name="sparkles" />
          <span>
            {runAudit.isPending
              ? t('loadingBtn')
              : activeAudit
                ? t('refreshBtn')
                : t('runBtn')}
          </span>
        </Button>
      </div>

      {actionError && (
        <ErrorText data-testid="project-cost-control-vy-error">{actionError}</ErrorText>
      )}
      {!actionError && summaryQuery.isError && !activeData && (
        <ErrorText data-testid="project-cost-control-summary-error">
          {errorMessage(summaryQuery.error)}
        </ErrorText>
      )}

      {summaryQuery.isPending && !activeData && (
        <div data-testid="project-cost-control-loading">
          <RowsSkeleton rows={2} />
        </div>
      )}

      {activeData && (
        <div className="space-y-4" data-testid="project-cost-control-deterministic-body">
          <div className="space-y-2" data-testid="project-cost-control-flags">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('flagsHeading', { count: String(activeData.flags.length) })}
              </h4>
              <Badge variant="outline" className="tabular-nums text-xs">
                {t('asOfLabel', { date: activeData.asOfDate })}
              </Badge>
            </div>
            {activeData.flags.length === 0 ? (
              activeData.metrics.projectedExposureOverBudgetAmount !== null ? (
                <p
                  className="text-xs text-destructive"
                  data-testid="project-cost-control-over-budget-notice"
                >
                  {t('overBudgetNotice', {
                    amount: formatMoneyAmount(
                      activeData.metrics.projectedExposureOverBudgetAmount,
                      currency,
                      locale,
                    ),
                  })}
                </p>
              ) : (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="project-cost-control-healthy"
                >
                  {t('healthyNotice')}
                </p>
              )
            ) : (
              <ul className="flex flex-wrap gap-2">
                {activeData.flags.map((flag) => (
                  <li key={flag.code}>
                    <Badge
                      variant={flagSeverityBadgeVariant(flag.severity)}
                      className="h-auto py-1 text-xs"
                      data-testid={`project-cost-control-flag-${flag.code}`}
                    >
                      <span>{t(FLAG_LABEL_KEYS[flag.code])}</span>
                      <span className="tabular-nums opacity-80">({flag.count})</span>
                      {flag.amount && (
                        <span className="tabular-nums opacity-90">
                          {formatMoneyAmount(flag.amount, currency, locale)}
                        </span>
                      )}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <dl
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
            data-testid="project-cost-control-kpis"
          >
            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiOpenAdvances')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  activeData.metrics.overdueAdvanceCount > 0
                    ? 'text-destructive'
                    : 'text-foreground',
                )}
              >
                {formatMoneyAmount(activeData.metrics.openAdvanceAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiOpenAdvancesSub', {
                  count: String(activeData.metrics.openAdvanceCount),
                  overdue: String(activeData.metrics.overdueAdvanceCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiMaterialCost')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  activeData.metrics.provisionalMaterialCount > 0
                    ? 'text-warning'
                    : 'text-foreground',
                )}
              >
                {formatMoneyAmount(activeData.metrics.materialCostAmount, currency, locale)}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiMaterialCostSub', {
                  count: String(activeData.metrics.activeMaterialIssueCount),
                  provisional: String(activeData.metrics.provisionalMaterialCount),
                })}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiProjectedExposure')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  activeData.metrics.projectedExposureOverBudgetAmount !== null
                    ? 'text-destructive'
                    : 'text-foreground',
                )}
              >
                {formatMoneyAmount(
                  activeData.metrics.projectedExposureCostAmount,
                  currency,
                  locale,
                )}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {activeData.metrics.projectedExposureOverBudgetAmount !== null
                  ? t('kpiOverBudgetSub', {
                      amount: formatMoneyAmount(
                        activeData.metrics.projectedExposureOverBudgetAmount,
                        currency,
                        locale,
                      ),
                    })
                  : activeData.metrics.effectiveBudgetUsedPct !== null
                    ? t('kpiBudgetUsedSub', {
                        pct: formatPctDisplay(activeData.metrics.effectiveBudgetUsedPct, locale),
                      })
                    : t('kpiNoBudgetSub')}
              </dd>
            </div>

            <div className="rounded-lg border border-border bg-background/80 p-3">
              <dt className="text-xs text-muted-foreground">{t('kpiDuplicatesAndProposals')}</dt>
              <dd
                className={cn(
                  'mt-1 text-base font-semibold tabular-nums',
                  activeData.metrics.potentialDuplicateCount > 0 ||
                    activeData.metrics.pendingFinanceProposalCount > 0
                    ? 'text-warning'
                    : 'text-foreground',
                )}
              >
                {activeData.metrics.potentialDuplicateCount}
              </dd>
              <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {t('kpiPendingProposalsSub', {
                  count: String(activeData.metrics.pendingFinanceProposalCount),
                })}
              </dd>
            </div>
          </dl>

          {activeData.truncated && (
            <div
              role="status"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              data-testid="project-cost-control-truncated"
            >
              {t('truncatedNotice')}
            </div>
          )}

          {!activeData.financeEnabled && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-cost-control-finance-off"
            >
              {t('financeOffNotice')}
            </div>
          )}

          {!activeAudit && !runAudit.isPending && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="project-cost-control-vy-idle"
            >
              {t('idleHint')}
            </p>
          )}
        </div>
      )}

      {runAudit.isPending && !activeAudit && (
        <div data-testid="project-cost-control-vy-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {activeAudit && (
        <ProposalSurface
          as="section"
          proposed={activeAudit.source === 'ai'}
          className="space-y-4"
          data-testid="project-cost-control-vy-surface"
          data-audit-source={activeAudit.source}
          data-audit-ai-state={activeAudit.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="h3"
            badgeLabel={activeAudit.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={activeAudit.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-cost-control-vy-source-badge"
            source={t('humanApprovalNote')}
          />

          {isAuditStale && (
            <div
              role="status"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              data-testid="project-cost-control-vy-stale"
            >
              {t('staleBriefNotice')}
            </div>
          )}

          {noticeKey && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-cost-control-vy-ai-notice"
            >
              {t(noticeKey)}
            </div>
          )}

          <div className="space-y-2">
            <p
              className="text-sm leading-relaxed text-foreground"
              data-testid="project-cost-control-vy-summary"
            >
              {activeAudit.summary}
            </p>
            {activeAudit.highlights.length > 0 && (
              <ul
                className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                data-testid="project-cost-control-vy-highlights"
              >
                {activeAudit.highlights.map((item, idx) => (
                  <li key={`${idx}-${item.slice(0, 24)}`}>{item}</li>
                ))}
              </ul>
            )}
          </div>

          {activeAudit.recommendedActions.length > 0 && (
            <div className="space-y-2" data-testid="project-cost-control-vy-actions">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('actionsHeading')}
              </h4>
              <ul className="space-y-2">
                {activeAudit.recommendedActions.map((act, idx) => (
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
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{act.rationale}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </ProposalSurface>
      )}

      {activeData && activeData.flaggedAdvances.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-muted-foreground">
            {t('advancesTableHeading', { count: String(activeData.flaggedAdvances.length) })}
          </h4>
          <div
            className="rounded-lg border border-border bg-background/80"
            data-testid="project-cost-control-advances-table"
          >
            <Table
              className="min-w-[600px] text-xs"
              container={{
                tabIndex: 0,
                role: 'region',
                'aria-label': t('advancesTableAria'),
              }}
            >
              <TableHeader>
                <TableRow className="bg-muted/40 text-muted-foreground">
                  <TableHead className="px-3 py-2 text-xs font-medium">
                    {t('colRecipientPurpose')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">{t('colDates')}</TableHead>
                  <TableHead className="px-3 py-2 text-right text-xs font-medium">
                    {t('colOpenAmount')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">{t('colFlags')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activeData.flaggedAdvances.map((adv) => (
                  <TableRow key={adv.advanceId} className="align-top">
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="font-medium text-foreground">{adv.recipientName}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground">{adv.purpose}</div>
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      <div>{adv.advanceDate}</div>
                      <div className="text-xs">
                        {adv.daysPastDue > 0
                          ? t('daysPastDue', { days: String(adv.daysPastDue) })
                          : t('daysOpen', { days: String(adv.daysSinceAdvance) })}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right font-medium whitespace-nowrap tabular-nums text-foreground">
                      {formatMoneyAmount(adv.openRemainingAmount, adv.currency, locale)}
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="flex flex-wrap gap-1">
                        {adv.flagCodes.map((code) => (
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
        </div>
      )}

      {activeData && activeData.flaggedMaterials.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-muted-foreground">
            {t('materialsTableHeading', { count: String(activeData.flaggedMaterials.length) })}
          </h4>
          <div
            className="rounded-lg border border-border bg-background/80"
            data-testid="project-cost-control-materials-table"
          >
            <Table
              className="min-w-[600px] text-xs"
              container={{
                tabIndex: 0,
                role: 'region',
                'aria-label': t('materialsTableAria'),
              }}
            >
              <TableHeader>
                <TableRow className="bg-muted/40 text-muted-foreground">
                  <TableHead className="px-3 py-2 text-xs font-medium">
                    {t('colMaterialItem')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">
                    {t('colIssuedQty')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-right text-xs font-medium">
                    {t('colMaterialCost')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">{t('colFlags')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activeData.flaggedMaterials.map((mat) => (
                  <TableRow key={mat.issueId} className="align-top">
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="font-medium text-foreground">{mat.itemName}</div>
                      {mat.itemCode && (
                        <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                          {mat.itemCode}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      <div>{mat.issuedOn}</div>
                      <div className="text-xs">
                        {mat.netQuantity} {mat.unit}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right whitespace-nowrap tabular-nums">
                      <div className="font-medium text-foreground">
                        {formatMoneyAmount(mat.netCostAmount, mat.currency, locale)}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {formatMoneyAmount(mat.unitCost, mat.currency, locale)}/{mat.unit}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="flex flex-wrap gap-1">
                        {mat.flagCodes.map((code) => (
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
        </div>
      )}

      {activeData && activeData.duplicatePairs.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-muted-foreground">
            {t('duplicatesTableHeading', { count: String(activeData.duplicatePairs.length) })}
          </h4>
          <div
            className="rounded-lg border border-border bg-background/80"
            data-testid="project-cost-control-duplicates-table"
          >
            <Table
              className="min-w-[600px] text-xs"
              container={{
                tabIndex: 0,
                role: 'region',
                'aria-label': t('duplicatesTableAria'),
              }}
            >
              <TableHeader>
                <TableRow className="bg-muted/40 text-muted-foreground">
                  <TableHead className="px-3 py-2 text-xs font-medium">
                    {t('colMaterialIssue')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">
                    {t('colDirectExpense')}
                  </TableHead>
                  <TableHead className="px-3 py-2 text-xs font-medium">{t('colVariance')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activeData.duplicatePairs.map((dup) => (
                  <TableRow key={`${dup.issueId}-${dup.expenseId}`} className="align-top">
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="font-medium text-foreground">{dup.materialItemName}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                        {dup.materialIssuedOn} ·{' '}
                        {formatMoneyAmount(dup.materialNetCostAmount, dup.currency, locale)}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-normal">
                      <div className="font-medium text-foreground">{dup.expenseTitle}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                        {dup.expenseIncurredOn} ·{' '}
                        {formatMoneyAmount(dup.expenseAmount, dup.currency, locale)}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">
                      {t('duplicateVariance', {
                        days: String(dup.dateDiffDays),
                        pct: formatPctDisplay(dup.amountDiffPct, locale),
                      })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </Card>
  );
}
