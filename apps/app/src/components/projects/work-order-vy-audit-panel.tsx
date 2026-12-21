// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 3 (#11108): Self-contained Vy-only UI components for Subcontractor Brief Drafter
// and Pre-Acceptance Delivery Auditor.
// Strictly Vy (gm) only, zero auto-spend on mount, read-only RPC calls with full
// org/project/workOrder/submission/cache-epoch/request-seq staleness fencing, deterministic risk
// badges visible even when AI is off, explicit human-approval notices, accessible keyboard/ARIA
// semantics, and >= 44px (min-h-11) mobile touch targets.
import { useMutation } from '@tanstack/react-query';
import { money } from '@ludy/l10n-vn';
import {
  PROJECT_WORK_ORDER_AUDIT_BRIEF_PROMPT_MAX,
  PROJECT_WORK_ORDER_SCOPE_MD_MAX,
  isCalendarDate,
  type ProjectWorkOrderAuditAiState,
  type ProjectWorkOrderAuditFlagCode,
  type ProjectWorkOrderAuditFlagSeverity,
  type ProjectWorkOrderAuditRiskLevel,
  type ProjectWorkOrderAuditSubmissionResult,
  type ProjectWorkOrderCurrency,
  type ProjectWorkOrderDraftBriefPayload,
  type ProjectWorkOrderDraftBriefResult,
  type ProjectWorkOrderVendorKind,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { isValidWorkOrderAmountInput } from '../../lib/project-work-orders.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface WorkOrderVyBriefButtonProps {
  projectId: string;
  taskId?: string | null | undefined;
  milestoneId?: string | null | undefined;
  vendorName?: string | null | undefined;
  vendorKind?: ProjectWorkOrderVendorKind | undefined;
  agreedAmount?: string | null | undefined;
  currency?: ProjectWorkOrderCurrency | undefined;
  dueOn?: string | null | undefined;
  defaultPrompt?: string | undefined;
  disabled?: boolean | undefined;
  initialResult?: ProjectWorkOrderDraftBriefResult | null | undefined;
  onApplyDraft?: ((draft: ProjectWorkOrderDraftBriefPayload) => void) | undefined;
}

export interface WorkOrderVyAuditPanelProps {
  projectId: string;
  workOrderId: string;
  submissionId?: string | undefined;
  disabled?: boolean | undefined;
  initialResult?: ProjectWorkOrderAuditSubmissionResult | null | undefined;
}

type AuditNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable';

function aiStateNoticeKey(aiState: ProjectWorkOrderAuditAiState): AuditNoticeKey | null {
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

function overallRiskBadgeVariant(
  risk: ProjectWorkOrderAuditRiskLevel,
): 'destructive' | 'warning' | 'secondary' {
  if (risk === 'critical') return 'destructive';
  if (risk === 'warn') return 'warning';
  return 'secondary';
}

function flagSeverityBadgeVariant(
  severity: ProjectWorkOrderAuditFlagSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

const FLAG_LABEL_KEYS: Record<
  ProjectWorkOrderAuditFlagCode,
  `flags.${ProjectWorkOrderAuditFlagCode}`
> = {
  claimed_amount_mismatch: 'flags.claimed_amount_mismatch',
  missing_deliverables: 'flags.missing_deliverables',
  individual_pit_reminder: 'flags.individual_pit_reminder',
  late_submission: 'flags.late_submission',
  scope_short_or_empty: 'flags.scope_short_or_empty',
};

function formatAuditMoney(raw: string, currency: string, locale: 'vi' | 'en'): string {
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

export function formatWorkOrderVyBriefMarkdown(
  draft: ProjectWorkOrderDraftBriefPayload,
  labels: { checklist: string; deliverables: string },
): string {
  const sections: string[] = [];
  const scope = draft.scopeMd.trim();
  if (scope.length > 0) sections.push(scope);
  if (draft.acceptanceChecklist.length > 0) {
    sections.push(
      `### ${labels.checklist}\n${draft.acceptanceChecklist.map((item) => `- [ ] ${item}`).join('\n')}`,
    );
  }
  if (draft.suggestedDeliverables.length > 0) {
    sections.push(
      `### ${labels.deliverables}\n${draft.suggestedDeliverables.map((item) => `- ${item}`).join('\n')}`,
    );
  }
  return sections.join('\n\n').slice(0, PROJECT_WORK_ORDER_SCOPE_MD_MAX);
}

export function WorkOrderVyBriefButton({
  projectId,
  taskId = null,
  milestoneId = null,
  vendorName = null,
  vendorKind = 'person',
  agreedAmount = null,
  currency = 'VND',
  dueOn = null,
  defaultPrompt = '',
  disabled = false,
  initialResult = null,
  onApplyDraft,
}: WorkOrderVyBriefButtonProps) {
  const t = useTranslations('projects.workOrderAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const promptInputId = useId();
  const panelId = useId();

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const requestSeqRef = useRef(0);

  const [open, setOpen] = useState<boolean>(initialResult !== null);
  const [prompt, setPrompt] = useState<string>(defaultPrompt);
  const [result, setResult] = useState<ProjectWorkOrderDraftBriefResult | null>(initialResult);
  const [actionError, setActionError] = useState<string | null>(null);
  const [applied, setApplied] = useState<boolean>(false);

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    requestSeqRef.current += 1;
    setResult(null);
    setActionError(null);
    setApplied(false);
  }, [projectId]);

  const runDraftBrief = useMutation(
    orpc.projects.workOrders.draftBrief.mutationOptions({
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
        setActionError(null);
        setApplied(false);
        setResult(res);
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

  const handleGenerate = () => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setActionError(t('briefPromptRequired'));
      return;
    }
    setActionError(null);
    setApplied(false);
    const trimmedAmount = agreedAmount?.trim() ?? '';
    const validAgreedAmount =
      trimmedAmount && isValidWorkOrderAmountInput(trimmedAmount) ? trimmedAmount : undefined;
    const trimmedDueOn = dueOn?.trim() ?? '';
    const validDueOn = trimmedDueOn && isCalendarDate(trimmedDueOn) ? trimmedDueOn : undefined;
    runDraftBrief.mutate({
      projectId,
      prompt: trimmed.slice(0, PROJECT_WORK_ORDER_AUDIT_BRIEF_PROMPT_MAX),
      ...(taskId ? { taskId } : {}),
      ...(milestoneId ? { milestoneId } : {}),
      ...(vendorName && vendorName.trim() ? { vendorName: vendorName.trim() } : {}),
      vendorKind,
      ...(validAgreedAmount ? { agreedAmount: validAgreedAmount } : {}),
      currency,
      ...(validDueOn ? { dueOn: validDueOn } : {}),
      locale,
    });
  };

  const handleApply = () => {
    if (!result) return;
    onApplyDraft?.(result.draft);
    setApplied(true);
  };

  const noticeKey = result && result.aiUnavailable ? aiStateNoticeKey(result.aiState) : null;

  return (
    <div className={open ? 'w-full space-y-3' : 'space-y-3'} data-testid="work-order-vy-brief">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 gap-1.5"
          aria-expanded={open}
          aria-controls={panelId}
          disabled={disabled}
          onClick={() => {
            if (!open && prompt.trim() === '' && defaultPrompt.trim() !== '') {
              setPrompt(defaultPrompt);
            }
            setOpen((prev) => !prev);
          }}
          data-testid="work-order-vy-brief-toggle"
        >
          <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
          <span>{t('briefTriggerBtn')}</span>
        </Button>
      </div>

      {open && (
        <Card
          id={panelId}
          role="region"
          className="space-y-3 border-border bg-card p-4"
          aria-label={t('briefPanelAria')}
        >
          <div className="space-y-1.5">
            <Label htmlFor={promptInputId}>{t('briefPromptLabel')}</Label>
            <Textarea
              id={promptInputId}
              rows={3}
              maxLength={PROJECT_WORK_ORDER_AUDIT_BRIEF_PROMPT_MAX}
              placeholder={t('briefPromptPlaceholder')}
              value={prompt}
              disabled={disabled || runDraftBrief.isPending}
              onChange={(e) => {
                setPrompt(e.target.value);
                if (actionError) setActionError(null);
              }}
              data-testid="work-order-vy-brief-prompt"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t('briefApprovalDisclaimer')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                onClick={() => setOpen(false)}
              >
                {t('closeBtn')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                className="min-h-11 gap-1.5"
                disabled={disabled || runDraftBrief.isPending}
                onClick={handleGenerate}
                data-testid="work-order-vy-brief-run"
              >
                <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
                <span>
                  {runDraftBrief.isPending
                    ? t('briefLoadingBtn')
                    : result
                      ? t('briefRefreshBtn')
                      : t('briefGenerateBtn')}
                </span>
              </Button>
            </div>
          </div>

          {actionError && <ErrorText>{actionError}</ErrorText>}
          {runDraftBrief.isPending && <RowsSkeleton rows={3} />}

          {result && !runDraftBrief.isPending && (
            <ProposalSurface proposed={result.source === 'ai'}>
              <div className="space-y-3">
                <CoworkerAttribution
                  coworker="gm"
                  title={t('briefSurfaceTitle')}
                  titleAs="h3"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.source === 'ai' ? 'default' : 'secondary'}>
                    {result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {t('asOfLabel', { date: result.asOfDate })}
                  </span>
                </div>

                {noticeKey && (
                  <Alert data-testid="work-order-vy-brief-fallback-alert">
                    <AlertDescription>{t(noticeKey)}</AlertDescription>
                  </Alert>
                )}

                <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                  <div>
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('briefDraftTitleLabel')}
                    </div>
                    <div className="text-sm font-semibold text-foreground">{result.draft.title}</div>
                  </div>

                  <div>
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('briefDraftScopeLabel')}
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-foreground">
                      {result.draft.scopeMd}
                    </p>
                  </div>

                  {result.draft.acceptanceChecklist.length > 0 && (
                    <div>
                      <div className="text-xs font-medium text-muted-foreground">
                        {t('briefChecklistLabel')}
                      </div>
                      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-foreground">
                        {result.draft.acceptanceChecklist.map((item, idx) => (
                          <li key={`chk-${idx}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {result.draft.suggestedDeliverables.length > 0 && (
                    <div>
                      <div className="text-xs font-medium text-muted-foreground">
                        {t('briefDeliverablesLabel')}
                      </div>
                      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-foreground">
                        {result.draft.suggestedDeliverables.map((item, idx) => (
                          <li key={`deliv-${idx}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  {applied ? (
                    <Badge variant="secondary" data-testid="work-order-vy-brief-applied">
                      {t('briefAppliedBadge')}
                    </Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t('briefApplyHint')}
                    </span>
                  )}
                  {onApplyDraft && (
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      className="min-h-11"
                      onClick={handleApply}
                      data-testid="work-order-vy-brief-apply"
                    >
                      {t('briefApplyBtn')}
                    </Button>
                  )}
                </div>
              </div>
            </ProposalSurface>
          )}
        </Card>
      )}
    </div>
  );
}

export function WorkOrderVyAuditPanel({
  projectId,
  workOrderId,
  submissionId,
  disabled = false,
  initialResult = null,
}: WorkOrderVyAuditPanelProps) {
  const t = useTranslations('projects.workOrderAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeContextRef = useRef({ projectId, workOrderId, submissionId });
  activeContextRef.current = { projectId, workOrderId, submissionId };
  const prevContextRef = useRef({ projectId, workOrderId, submissionId });
  const requestSeqRef = useRef(0);

  const [result, setResult] = useState<ProjectWorkOrderAuditSubmissionResult | null>(initialResult);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const prev = prevContextRef.current;
    if (
      prev.projectId === projectId &&
      prev.workOrderId === workOrderId &&
      prev.submissionId === submissionId
    ) {
      return;
    }
    prevContextRef.current = { projectId, workOrderId, submissionId };
    requestSeqRef.current += 1;
    setResult(null);
    setActionError(null);
  }, [projectId, workOrderId, submissionId]);

  const runAudit = useMutation(
    orpc.projects.workOrders.auditSubmission.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: activeContextRef.current.projectId,
          originWorkOrderId: activeContextRef.current.workOrderId,
          originSubmissionId: activeContextRef.current.submissionId,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        const cur = activeContextRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          cur.projectId !== context?.originProjectId ||
          cur.workOrderId !== context?.originWorkOrderId ||
          cur.submissionId !== context?.originSubmissionId ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setActionError(null);
        setResult(res);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        const cur = activeContextRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          cur.projectId !== context?.originProjectId ||
          cur.workOrderId !== context?.originWorkOrderId ||
          cur.submissionId !== context?.originSubmissionId ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const handleRunAudit = () => {
    setActionError(null);
    runAudit.mutate({
      projectId,
      workOrderId,
      ...(submissionId ? { submissionId } : {}),
      locale,
    });
  };

  const noticeKey = result && result.aiUnavailable ? aiStateNoticeKey(result.aiState) : null;

  return (
    <Card
      role="region"
      className="space-y-3 border-border bg-card p-4"
      aria-label={t('auditPanelAria')}
      data-testid="work-order-vy-audit-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-foreground">{t('auditTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('auditSubtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 gap-1.5"
          disabled={disabled || runAudit.isPending}
          onClick={handleRunAudit}
          data-testid="work-order-vy-audit-run"
        >
          <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
          <span>
            {runAudit.isPending
              ? t('auditLoadingBtn')
              : result
                ? t('auditRefreshBtn')
                : t('auditRunBtn')}
          </span>
        </Button>
      </div>

      {!result && !runAudit.isPending && !actionError && (
        <p className="text-xs text-muted-foreground">{t('auditIdleHint')}</p>
      )}

      {actionError && <ErrorText>{actionError}</ErrorText>}
      {runAudit.isPending && <RowsSkeleton rows={3} />}

      {result && !runAudit.isPending && (
        <ProposalSurface proposed={result.source === 'ai'}>
          <div className="space-y-3">
            <CoworkerAttribution
              coworker="gm"
              title={t('auditSurfaceTitle')}
              titleAs="h3"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={overallRiskBadgeVariant(result.overallRisk)}
                data-testid="work-order-vy-audit-risk-badge"
              >
                {t(`risk.${result.overallRisk}`)}
              </Badge>
              <Badge variant={result.source === 'ai' ? 'default' : 'secondary'}>
                {result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
              </Badge>
              <Badge variant="outline">{t('roundLabel', { round: result.roundNo })}</Badge>
              <span className="text-xs text-muted-foreground">
                {t('asOfLabel', { date: result.asOfDate })}
              </span>
            </div>

            {noticeKey && (
              <Alert data-testid="work-order-vy-audit-fallback-alert">
                <AlertDescription>{t(noticeKey)}</AlertDescription>
              </Alert>
            )}

            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded-md border border-border bg-muted/30 p-2.5">
                <div className="text-xs text-muted-foreground">{t('metricAgreedClaimed')}</div>
                <div className="mt-0.5 text-sm font-semibold text-foreground">
                  {formatAuditMoney(result.metrics.claimedAmount, result.metrics.currency, locale)}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t('metricAgreedRef', {
                    agreed: formatAuditMoney(
                      result.metrics.agreedAmount,
                      result.metrics.currency,
                      locale,
                    ),
                  })}
                </div>
              </div>

              <div className="rounded-md border border-border bg-muted/30 p-2.5">
                <div className="text-xs text-muted-foreground">{t('metricDeliverables')}</div>
                <div className="mt-0.5 text-sm font-semibold text-foreground">
                  {t('metricDeliverablesValue', {
                    links: result.metrics.deliverableUrlCount,
                    files: result.metrics.attachmentCount,
                  })}
                </div>
                <div className="text-xs text-muted-foreground">
                  {result.metrics.hasBankInfo ? t('bankInfoPresent') : t('bankInfoMissing')}
                </div>
              </div>

              <div className="rounded-md border border-border bg-muted/30 p-2.5">
                <div className="text-xs text-muted-foreground">{t('metricSchedule')}</div>
                <div className="mt-0.5 text-sm font-semibold text-foreground">
                  {result.metrics.daysLate > 0
                    ? t('metricLateDays', { days: result.metrics.daysLate })
                    : t('metricOnTime')}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t('metricSubmittedOn', { date: result.metrics.submittedOn })}
                </div>
              </div>
            </div>

            <div className="space-y-2" data-testid="work-order-vy-audit-flags">
              <div className="text-xs font-medium text-muted-foreground">{t('flagsHeading')}</div>
              {result.flags.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('flagsNone')}</p>
              ) : (
                <ul className="space-y-1.5">
                  {result.flags.map((flag) => (
                    <li
                      key={flag.code}
                      className="flex flex-wrap items-start gap-2 rounded-md border border-border bg-muted/20 p-2 text-xs"
                      data-testid={`work-order-audit-flag-${flag.code}`}
                    >
                      <Badge variant={flagSeverityBadgeVariant(flag.severity)}>
                        {t(FLAG_LABEL_KEYS[flag.code])}
                      </Badge>
                      <span className="flex-1 text-foreground">{flag.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="text-sm text-foreground">{result.summary}</p>
              {result.highlights.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
                  {result.highlights.map((item, idx) => (
                    <li key={`hl-${idx}`}>{item}</li>
                  ))}
                </ul>
              )}
              {result.checklistFindings.length > 0 && (
                <div className="pt-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('checklistFindingsHeading')}
                  </div>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-foreground">
                    {result.checklistFindings.map((item, idx) => (
                      <li key={`cf-${idx}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <p className="text-xs text-muted-foreground">{t('auditApprovalDisclaimer')}</p>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
