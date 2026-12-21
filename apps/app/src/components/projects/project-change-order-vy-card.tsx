// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33B Slice 3 (#10549): On-demand metered @Vy Scope Creep Detector & Change-Order Drafter card.
// Mounted inside ProjectChangeOrdersPanel strictly for project managers (owner / admin / project owner).
// Strictly Vy (gm) only, zero auto-spend on mount, read-only vyDraft with org/project/cache-epoch/request-seq
// staleness fencing, editable draft fields with strict decimal.js money/hours validation, and explicit manager
// save as draft ONLY via S1 projects.change_order.create (NEVER auto-sends or auto-applies).
import { useMutation } from '@tanstack/react-query';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS,
  PROJECT_CHANGE_ORDER_DESCRIPTION_MAX,
  PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
  PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN,
  PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX,
  PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN,
  PROJECT_CHANGE_ORDER_TITLE_MAX,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderDraftAiState,
  type ProjectChangeOrderDraftSignalCode,
  type ProjectChangeOrderDraftSignalSeverity,
  type ProjectChangeOrderVyDraftResult,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectChangeOrderVyCardProps {
  projectId: string;
  currency?: ProjectBudgetCurrency | undefined;
  limitReached?: boolean | undefined;
  onDraftSaved?: (() => void) | undefined;
  initialResult?: ProjectChangeOrderVyDraftResult | null | undefined;
}

type AiNoticeKey =
  | 'stateEmpty'
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable';

function aiStateNoticeKey(aiState: ProjectChangeOrderDraftAiState): AiNoticeKey | null {
  switch (aiState) {
    case 'empty':
      return 'stateEmpty';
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

function signalBadgeVariant(
  severity: ProjectChangeOrderDraftSignalSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

const SIGNAL_LABEL_KEYS: Record<
  ProjectChangeOrderDraftSignalCode,
  `signals.${ProjectChangeOrderDraftSignalCode}`
> = {
  HOURS_OVERRUN: 'signals.HOURS_OVERRUN',
  UNESTIMATED_SCOPE_TASKS: 'signals.UNESTIMATED_SCOPE_TASKS',
  MILESTONE_SLIP: 'signals.MILESTONE_SLIP',
  PORTAL_CHANGE_REQUESTS: 'signals.PORTAL_CHANGE_REQUESTS',
};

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

function formatMinutesAsHoursInput(minutes: number): string {
  if (minutes === 0) return '0';
  const hrs = money(String(minutes)).div(60).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return hrs.toFixed(2).replace(/\.?0+$/, '');
}

function parseHoursInputToMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(trimmed)) return null;
  try {
    const mins = money(trimmed).times(60).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
    if (
      !Number.isInteger(mins) ||
      mins < PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN ||
      mins > PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX
    ) {
      return null;
    }
    return mins;
  } catch {
    return null;
  }
}

function parseAmountInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '0.00';
  const normalized = trimmed.startsWith('+') ? trimmed.slice(1).trim() : trimmed;
  if (!/^-?\d{1,16}(?:\.\d{1,2})?$/.test(normalized)) return null;
  try {
    const val = money(normalized);
    const maxAbs = money(PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS);
    if (!val.isFinite() || val.abs().greaterThan(maxAbs)) return null;
    if (val.isZero()) return '0.00';
    return val.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  } catch {
    return null;
  }
}

function parseDaysInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^-?\d+$/.test(trimmed)) return null;
  const days = Number(trimmed);
  if (
    !Number.isInteger(days) ||
    days < PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN ||
    days > PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX
  ) {
    return null;
  }
  return days;
}

export function ProjectChangeOrderVyCard({
  projectId,
  currency = 'VND',
  limitReached = false,
  onDraftSaved,
  initialResult = null,
}: ProjectChangeOrderVyCardProps) {
  const t = useTranslations('projects.changeOrderVy');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const titleInputId = useId();
  const descInputId = useId();
  const amountInputId = useId();
  const hoursInputId = useId();
  const daysInputId = useId();

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const draftSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const formVersionRef = useRef(0);
  const saveKeyRef = useRef<string | null>(null);

  const [result, setResult] = useState<ProjectChangeOrderVyDraftResult | null>(initialResult);
  const [title, setTitle] = useState<string>(initialResult?.draft?.title ?? '');
  const [description, setDescription] = useState<string>(initialResult?.draft?.description ?? '');
  const [amountInput, setAmountInput] = useState<string>(
    initialResult?.draft?.suggestedAmountDelta ?? '',
  );
  const [hoursInput, setHoursInput] = useState<string>(
    initialResult?.draft
      ? formatMinutesAsHoursInput(initialResult.draft.suggestedHoursDeltaMinutes)
      : '0',
  );
  const [daysInput, setDaysInput] = useState<string>(
    initialResult?.draft ? String(initialResult.draft.suggestedScheduleDeltaDays) : '0',
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedCode, setSavedCode] = useState<string | null>(null);

  const applyDraftToForm = (res: ProjectChangeOrderVyDraftResult) => {
    formVersionRef.current += 1;
    setResult(res);
    setActionError(null);
    setSaveError(null);
    setSavedCode(null);
    saveKeyRef.current = null;
    if (res.draft) {
      setTitle(res.draft.title);
      setDescription(res.draft.description);
      setAmountInput(res.draft.suggestedAmountDelta ?? '');
      setHoursInput(formatMinutesAsHoursInput(res.draft.suggestedHoursDeltaMinutes));
      setDaysInput(String(res.draft.suggestedScheduleDeltaDays));
    } else {
      setTitle('');
      setDescription('');
      setAmountInput('');
      setHoursInput('0');
      setDaysInput('0');
    }
  };

  const runDraft = useMutation(
    orpc.projects.changeOrders.vyDraft.mutationOptions({
      onMutate: () => {
        const seq = draftSeqRef.current + 1;
        draftSeqRef.current = seq;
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
        const seq = context?.seq ?? draftSeqRef.current;
        if (
          draftSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        applyDraftToForm(res);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? draftSeqRef.current;
        if (
          draftSeqRef.current !== seq ||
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

  const markFormEdited = () => {
    formVersionRef.current += 1;
    saveKeyRef.current = null;
    setSavedCode(null);
  };

  const saveDraft = useMutation(
    orpc.projects.changeOrders.create.mutationOptions({
      onMutate: () => {
        const seq = saveSeqRef.current + 1;
        saveSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: activeProjectIdRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
          formVersion: formVersionRef.current,
        };
      },
      onSuccess: (created, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? saveSeqRef.current;
        if (!isSameOrgContext(originOrg)) {
          return;
        }
        // Always refresh change-order list for the originating org since the draft was persisted.
        if (originProjectId === '' || activeProjectIdRef.current === originProjectId) {
          onDraftSaved?.();
        }
        if (
          saveSeqRef.current !== seq ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch ||
          (context?.formVersion !== undefined && formVersionRef.current !== context.formVersion)
        ) {
          return;
        }
        setSaveError(null);
        setSavedCode(created.changeOrder.code);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? saveSeqRef.current;
        if (
          saveSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setSaveError(errorMessage(err));
      },
    }),
  );

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      draftSeqRef.current += 1;
      saveSeqRef.current += 1;
      formVersionRef.current += 1;
      saveKeyRef.current = null;
      setResult(null);
      setTitle('');
      setDescription('');
      setAmountInput('');
      setHoursInput('0');
      setDaysInput('0');
      setActionError(null);
      setSaveError(null);
      setSavedCode(null);
    }
  }, [projectId]);

  const handleRunDraft = () => {
    setActionError(null);
    setSaveError(null);
    runDraft.mutate({ projectId, locale });
  };

  const handleSaveDraft = () => {
    if (limitReached || saveDraft.isPending || savedCode !== null) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle || trimmedTitle.length > PROJECT_CHANGE_ORDER_TITLE_MAX) {
      setSaveError(t('validationTitle'));
      return;
    }
    const trimmedDesc = description.trim();
    if (trimmedDesc.length > PROJECT_CHANGE_ORDER_DESCRIPTION_MAX) {
      setSaveError(t('validationDescription'));
      return;
    }
    const parsedAmount = parseAmountInput(amountInput);
    if (parsedAmount === null) {
      setSaveError(t('validationAmount'));
      return;
    }
    const parsedMinutes = parseHoursInputToMinutes(hoursInput);
    if (parsedMinutes === null) {
      setSaveError(t('validationHours'));
      return;
    }
    const parsedDays = parseDaysInput(daysInput);
    if (parsedDays === null) {
      setSaveError(t('validationDays'));
      return;
    }
    setSaveError(null);
    if (!saveKeyRef.current) {
      saveKeyRef.current = crypto.randomUUID();
    }
    saveDraft.mutate({
      projectId,
      title: trimmedTitle,
      description: trimmedDesc ? trimmedDesc : null,
      amountDelta: parsedAmount,
      hoursDeltaMinutes: parsedMinutes,
      scheduleDeltaDays: parsedDays,
      idempotencyKey: saveKeyRef.current,
    });
  };

  const noticeKey = result ? aiStateNoticeKey(result.aiState) : null;
  const resolvedCurrency = result?.currency ?? currency;

  return (
    <Card
      padding="sm"
      className="space-y-3 border-border/80 bg-muted/20"
      data-testid="project-change-order-vy-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h4 className="text-sm font-semibold text-foreground">{t('title')}</h4>
            {result && result.signals.length > 0 && (
              <Badge variant="warning" className="tabular-nums" data-testid="project-change-order-vy-signal-count">
                {t('signalCountBadge', { count: result.signals.length })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          size="sm"
          variant={result ? 'outline' : 'default'}
          className="min-h-11 shrink-0 gap-1.5 px-3"
          disabled={runDraft.isPending || saveDraft.isPending}
          onClick={handleRunDraft}
          data-testid={result ? 'project-change-order-vy-refresh' : 'project-change-order-vy-run'}
        >
          <ProjectIcon name="sparkles" />
          <span>{runDraft.isPending ? t('loadingBtn') : result ? t('refreshBtn') : t('runBtn')}</span>
        </Button>
      </div>

      {actionError && (
        <div data-testid="project-change-order-vy-error">
          <ErrorText>{actionError}</ErrorText>
        </div>
      )}

      {runDraft.isPending && !result && (
        <div data-testid="project-change-order-vy-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {result && (
        <ProposalSurface
          proposed={result.source === 'ai' && result.draft !== null}
          className="space-y-3"
          data-testid="project-change-order-vy-surface"
        >
          <CoworkerAttribution
            coworker="gm"
            badgeLabel={result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-change-order-vy-source-badge"
          />

          {noticeKey && (
            <Alert data-testid="project-change-order-vy-ai-notice">
              <AlertDescription className="text-xs">{t(noticeKey)}</AlertDescription>
            </Alert>
          )}

          <p className="text-sm text-foreground" data-testid="project-change-order-vy-summary">
            {result.summary}
          </p>

          {result.signals.length > 0 && (
            <div className="flex flex-wrap gap-1.5" data-testid="project-change-order-vy-signals">
              {result.signals.map((sig) => (
                <Badge
                  key={sig.code}
                  variant={signalBadgeVariant(sig.severity)}
                  className="tabular-nums"
                  data-testid={`project-change-order-vy-signal-${sig.code}`}
                >
                  {t(SIGNAL_LABEL_KEYS[sig.code], { count: sig.count })}
                </Badge>
              ))}
            </div>
          )}

          {result.metrics.groundedHourlyRate !== null ? (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="project-change-order-vy-rate-grounded">
              {t('groundedRateHint', {
                rate: formatMoneyDisplay(result.metrics.groundedHourlyRate, resolvedCurrency, locale),
              })}
            </p>
          ) : result.draft !== null ? (
            <p className="text-xs text-muted-foreground" data-testid="project-change-order-vy-rate-unpriced">
              {t('unpricedRateHint')}
            </p>
          ) : null}

          {result.draft && (
            <div className="space-y-3 border-t border-border/60 pt-3" data-testid="project-change-order-vy-form">
              <p className="text-xs text-muted-foreground" data-testid="project-change-order-vy-rationale">
                {result.draft.rationale}
              </p>

              <div className="space-y-1.5">
                <Label htmlFor={titleInputId} className="text-xs">
                  {t('fieldTitle')}
                </Label>
                <Input
                  id={titleInputId}
                  value={title}
                  maxLength={PROJECT_CHANGE_ORDER_TITLE_MAX}
                  className="min-h-11"
                  onChange={(e) => {
                    markFormEdited();
                    setTitle(e.target.value);
                  }}
                  data-testid="project-change-order-vy-input-title"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={descInputId} className="text-xs">
                  {t('fieldDescription')}
                </Label>
                <Textarea
                  id={descInputId}
                  value={description}
                  maxLength={PROJECT_CHANGE_ORDER_DESCRIPTION_MAX}
                  rows={3}
                  onChange={(e) => {
                    markFormEdited();
                    setDescription(e.target.value);
                  }}
                  data-testid="project-change-order-vy-input-description"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor={amountInputId} className="text-xs">
                    {t('fieldAmount', { currency: resolvedCurrency })}
                  </Label>
                  <Input
                    id={amountInputId}
                    type="text"
                    inputMode="decimal"
                    value={amountInput}
                    placeholder={t('amountPlaceholder')}
                    className="min-h-11 tabular-nums"
                    onChange={(e) => {
                      markFormEdited();
                      setAmountInput(e.target.value);
                    }}
                    data-testid="project-change-order-vy-input-amount"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={hoursInputId} className="text-xs">
                    {t('fieldHours')}
                  </Label>
                  <Input
                    id={hoursInputId}
                    type="text"
                    inputMode="decimal"
                    value={hoursInput}
                    className="min-h-11 tabular-nums"
                    onChange={(e) => {
                      markFormEdited();
                      setHoursInput(e.target.value);
                    }}
                    data-testid="project-change-order-vy-input-hours"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={daysInputId} className="text-xs">
                    {t('fieldDays')}
                  </Label>
                  <Input
                    id={daysInputId}
                    type="text"
                    inputMode="numeric"
                    value={daysInput}
                    className="min-h-11 tabular-nums"
                    onChange={(e) => {
                      markFormEdited();
                      setDaysInput(e.target.value);
                    }}
                    data-testid="project-change-order-vy-input-days"
                  />
                </div>
              </div>

              {saveError && (
                <div data-testid="project-change-order-vy-save-error">
                  <ErrorText>{saveError}</ErrorText>
                </div>
              )}

              {savedCode && (
                <Alert data-testid="project-change-order-vy-saved-banner">
                  <AlertDescription className="text-xs">
                    {t('savedDraftSuccess', { code: savedCode })}
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-xs text-muted-foreground" data-testid="project-change-order-vy-approval-hint">
                  {t('humanApprovalHint')}
                </p>

                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 shrink-0 gap-1.5 px-3"
                  disabled={limitReached || saveDraft.isPending || savedCode !== null}
                  onClick={handleSaveDraft}
                  data-testid="project-change-order-vy-save-btn"
                >
                  <ProjectIcon name="plus" className="size-4" />
                  <span>{saveDraft.isPending ? t('savingBtn') : t('saveDraftBtn')}</span>
                </Button>
              </div>
            </div>
          )}
        </ProposalSurface>
      )}
    </Card>
  );
}
