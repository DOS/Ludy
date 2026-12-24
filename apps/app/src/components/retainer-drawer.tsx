// SPDX-License-Identifier: AGPL-3.0-only
// Recurring retainer setup/edit dialog and source-level card/trigger (#12304, Wave E2).
// Works on any Won Deal or Confirmed Sales Order with zero setup (monthly/quarterly/annual,
// next renewal date auto-filled via advanceRetainerDate, leadDays default 14, optional target
// pipeline/stage). Dy drafts renewal quotes + check-ins autonomously into the Inbox approval
// queue during the daily sweep; zero "Hỏi Dy" buttons or chat triggers exist here.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  RETAINER_CADENCES,
  RETAINER_DEFAULT_LEAD_DAYS,
  RETAINER_LEAD_DAYS_MAX,
  RETAINER_NOTES_MAX,
  RETAINER_TITLE_MAX,
  advanceRetainerDate,
  vietnamToday,
  type PipelineStage,
  type RetainerCadence,
  type RetainerSourceKind,
  type RetainerStatus,
  type RetainerView,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { AmountInput } from './amount-input.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { ErrorText, Field, MoneyText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { parseDealAmountInput } from '../lib/deal-board.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { activePipelinesOf, normalizePipelines, stagesForPipeline } from '../lib/pipelines.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function refreshRetainerQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.retainers.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
}

export function retainerCycleStatusKey(cycle: { status: string; proposalStatus: string | null }): 'open' | 'proposal_pending' | 'proposal_rejected' | 'proposal_expired' | 'quoted' | 'won' | 'lost' | 'skipped' {
  if (cycle.status === 'proposal_pending') {
    if (cycle.proposalStatus === 'rejected') return 'proposal_rejected';
    if (cycle.proposalStatus === 'expired') return 'proposal_expired';
  }
  return cycle.status as 'open' | 'proposal_pending' | 'quoted' | 'won' | 'lost' | 'skipped';
}

export function retainerStatusVariant(status: RetainerStatus): 'success' | 'warning' | 'outline' {
  if (status === 'active') return 'success';
  if (status === 'paused') return 'warning';
  return 'outline';
}

export function defaultNextRenewalDate(cadence: RetainerCadence, today: string = vietnamToday()): string {
  return advanceRetainerDate(today, cadence);
}

export interface RetainerSetupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing?: RetainerView | null | undefined;
  sourceKind: RetainerSourceKind;
  sourceDealId?: string | undefined;
  sourceOrderId?: string | undefined;
  defaultTitle: string;
  defaultAmount: string;
  defaultCurrency: string;
  pipelines?: readonly SalesPipeline[] | undefined;
  allStages?: readonly PipelineStage[] | undefined;
}

export function RetainerSetupDialog({
  open,
  onOpenChange,
  existing,
  sourceKind,
  sourceDealId,
  sourceOrderId,
  defaultTitle,
  defaultAmount,
  defaultCurrency,
  pipelines: propPipelines,
  allStages: propAllStages,
}: RetainerSetupDialogProps) {
  const t = useTranslations('deals.retainers');
  const tCommon = useTranslations('common');
  const { sales } = useCoworkerNames();
  const isEdit = Boolean(existing);

  const pipelinesQuery = useQuery({
    ...orpc.crm.pipeline.list.queryOptions({ input: {} }),
    enabled: open && !propPipelines,
  });
  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: open && !propAllStages,
  });
  const pipelinesReady = Boolean(propPipelines) || pipelinesQuery.isSuccess;
  const stagesReady = Boolean(propAllStages) || stagesQuery.isSuccess;
  const pipelines = activePipelinesOf(normalizePipelines(propPipelines ?? pipelinesQuery.data));
  const allStages = propAllStages ?? stagesQuery.data ?? [];

  const [title, setTitle] = useState(existing?.title ?? defaultTitle);
  const [cadence, setCadence] = useState<RetainerCadence>(existing?.cadence ?? 'monthly');
  const [nextRenewalDate, setNextRenewalDate] = useState(
    existing?.nextRenewalDate ?? defaultNextRenewalDate(existing?.cadence ?? 'monthly'),
  );
  const [dateTouched, setDateTouched] = useState(Boolean(existing));
  const [amountTouched, setAmountTouched] = useState(false);
  const [pipelineTouched, setPipelineTouched] = useState(false);
  const [stageTouched, setStageTouched] = useState(false);
  const [leadDays, setLeadDays] = useState(String(existing?.leadDays ?? RETAINER_DEFAULT_LEAD_DAYS));
  const [amount, setAmount] = useState(existing?.amount ?? defaultAmount);
  const [targetPipelineId, setTargetPipelineId] = useState(existing?.targetPipelineId ?? '');
  const [targetStageId, setTargetStageId] = useState(existing?.targetStageId ?? '');
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const initCadence: RetainerCadence = existing?.cadence ?? 'monthly';
    setTitle(existing?.title ?? defaultTitle);
    setCadence(initCadence);
    setNextRenewalDate(existing?.nextRenewalDate ?? defaultNextRenewalDate(initCadence));
    setDateTouched(Boolean(existing));
    setAmountTouched(false);
    setPipelineTouched(false);
    setStageTouched(false);
    setLeadDays(String(existing?.leadDays ?? RETAINER_DEFAULT_LEAD_DAYS));
    setAmount(existing?.amount ?? defaultAmount);
    setTargetPipelineId(existing?.targetPipelineId ?? '');
    setTargetStageId(existing?.targetStageId ?? '');
    setNotes(existing?.notes ?? '');
    setValidationError(null);
  }, [open, existing, defaultTitle, defaultAmount]);

  const openStages = (targetPipelineId ? stagesForPipeline(allStages, targetPipelineId) : allStages).filter(
    (s) => s.kind === 'open',
  );

  const create = useMutation(
    orpc.crm.retainers.create.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastCreated'));
        onOpenChange(false);
      },
    }),
  );

  const update = useMutation(
    orpc.crm.retainers.update.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastUpdated'));
        onOpenChange(false);
      },
    }),
  );

  const isPending = create.isPending || update.isPending;
  const serverError = create.error ?? update.error;

  const handleCadenceChange = (next: RetainerCadence) => {
    setCadence(next);
    if (!isEdit && !dateTouched) {
      setNextRenewalDate(defaultNextRenewalDate(next));
    }
  };

  const handlePipelineChange = (nextPipelineId: string) => {
    setTargetPipelineId(nextPipelineId);
    setPipelineTouched(true);
    if (targetStageId) {
      const stillValid = stagesForPipeline(allStages, nextPipelineId).some(
        (s) => s.id === targetStageId && s.kind === 'open',
      );
      if (!stillValid) {
        setTargetStageId('');
        setStageTouched(true);
      }
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setValidationError(t('errorTitleRequired'));
      return;
    }
    if (!nextRenewalDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextRenewalDate) || hasInvalidDate(e.currentTarget)) {
      setValidationError(t('errorDateInvalid'));
      return;
    }
    const parsedLead = Number.parseInt(leadDays.trim(), 10);
    if (!Number.isInteger(parsedLead) || parsedLead < 0 || parsedLead > RETAINER_LEAD_DAYS_MAX) {
      setValidationError(t('errorLeadDays', { max: String(RETAINER_LEAD_DAYS_MAX) }));
      return;
    }
    const effectiveCurrency = (existing?.currency ?? defaultCurrency).toUpperCase();
    const trimmedAmount = amount.trim();
    const parsedAmount = !amountTouched
      ? (existing?.amount ?? defaultAmount)
      : (CURRENCY_MINOR_UNITS[effectiveCurrency] ?? 0) >= 3 && /^\d+\.\d{3}$/.test(trimmedAmount)
        ? trimmedAmount
        : parseDealAmountInput(trimmedAmount);
    const trimmedNotes = notes.trim();
    const resolvedStageId = stagesReady
      ? targetStageId && openStages.some((s) => s.id === targetStageId)
        ? targetStageId
        : null
      : undefined;

    if (existing) {
      update.mutate({
        retainerId: existing.id,
        version: existing.version,
        title: trimmedTitle,
        cadence,
        nextRenewalDate,
        leadDays: parsedLead,
        amount: parsedAmount,
        ...(pipelinesReady && pipelineTouched ? { targetPipelineId: targetPipelineId || null } : {}),
        ...(resolvedStageId !== undefined && (stageTouched || pipelineTouched)
          ? { targetStageId: resolvedStageId }
          : {}),
        notes: trimmedNotes || null,
      });
    } else {
      create.mutate({
        sourceKind,
        ...(sourceKind === 'deal' ? { sourceDealId } : { sourceOrderId }),
        title: trimmedTitle,
        cadence,
        nextRenewalDate,
        leadDays: parsedLead,
        amount: parsedAmount,
        currency: defaultCurrency,
        targetPipelineId: targetPipelineId || null,
        targetStageId: resolvedStageId ?? null,
        notes: trimmedNotes || null,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" closeLabel={tCommon('close')} data-testid="retainer-setup-dialog">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('dialogEditTitle') : t('dialogCreateTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription', { sales })}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
          <Field label={t('fields.title')}>
            {(c) => (
              <Input
                {...c}
                maxLength={RETAINER_TITLE_MAX}
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                data-testid="retainer-title-input"
              />
            )}
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('fields.cadence')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  className="w-full"
                  value={cadence}
                  onChange={(e) => handleCadenceChange(e.target.value as RetainerCadence)}
                  data-testid="retainer-cadence-select"
                >
                  {RETAINER_CADENCES.map((item) => (
                    <option key={item} value={item}>
                      {t(`cadence.${item}`)}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </Field>

            <Field label={t('fields.nextRenewalDate')}>
              {(c) => (
                <DateInput
                  {...c}
                  required
                  value={nextRenewalDate}
                  onChange={(value) => {
                    setNextRenewalDate(value);
                    setDateTouched(true);
                  }}
                  data-testid="retainer-next-date-input"
                />
              )}
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('fields.amount', { currency: existing?.currency ?? defaultCurrency })}>
              {(c) => (
                <AmountInput
                  {...c}
                  currency={existing?.currency ?? defaultCurrency}
                  value={amount}
                  onChange={(value) => {
                    setAmount(value);
                    setAmountTouched(true);
                  }}
                  data-testid="retainer-amount-input"
                />
              )}
            </Field>

            <Field label={t('fields.leadDays')} hint={t('fields.leadDaysHint')}>
              {(c) => (
                <Input
                  {...c}
                  type="number"
                  min={0}
                  max={RETAINER_LEAD_DAYS_MAX}
                  step={1}
                  value={leadDays}
                  onChange={(e) => setLeadDays(e.target.value)}
                  data-testid="retainer-lead-days-input"
                />
              )}
            </Field>
          </div>

          {pipelines.length > 0 && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('fields.targetPipeline')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="w-full"
                    value={targetPipelineId}
                    onChange={(e) => handlePipelineChange(e.target.value)}
                    data-testid="retainer-pipeline-select"
                  >
                    <option value="">{t('fields.defaultPipeline')}</option>
                    {pipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </Field>

              <Field label={t('fields.targetStage')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="w-full"
                    value={targetStageId}
                    onChange={(e) => {
                      setTargetStageId(e.target.value);
                      setStageTouched(true);
                    }}
                    data-testid="retainer-stage-select"
                  >
                    <option value="">{t('fields.defaultStage')}</option>
                    {openStages.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
          )}

          <Field label={t('fields.notes')}>
            {(c) => (
              <Textarea
                {...c}
                rows={2}
                maxLength={RETAINER_NOTES_MAX}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t('fields.notesPlaceholder')}
                data-testid="retainer-notes-input"
              />
            )}
          </Field>

          {validationError && <ErrorText>{validationError}</ErrorText>}
          {serverError && <ErrorText>{errorMessage(serverError)}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              disabled={isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('actions.close')}
            </Button>
            <Button
              type="submit"
              className={PHONE_TARGET}
              loading={isPending}
              data-testid="retainer-submit-btn"
            >
              {isEdit ? t('actions.save') : t('actions.enable')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RetainerCard({
  slug,
  dealId,
  dealTitle,
  dealAmount,
  dealCurrency,
  stageKind,
  canEdit,
  pipelines,
  allStages,
}: {
  slug: string;
  dealId: string;
  dealTitle: string;
  dealAmount: string;
  dealCurrency: string;
  stageKind: 'open' | 'won' | 'lost';
  canEdit: boolean;
  pipelines?: readonly SalesPipeline[] | undefined;
  allStages?: readonly PipelineStage[] | undefined;
}) {
  const t = useTranslations('deals.retainers');
  const { sales } = useCoworkerNames();
  const { locale } = useLocaleSetting();
  const [dialogOpen, setDialogOpen] = useState(false);

  const retainerQuery = useQuery({
    ...orpc.crm.retainers.bySource.queryOptions({
      input: { sourceKind: 'deal', sourceDealId: dealId },
    }),
    enabled: stageKind === 'won',
    retry: false,
  });

  const pause = useMutation(
    orpc.crm.retainers.pause.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastPaused'));
      },
    }),
  );

  const resume = useMutation(
    orpc.crm.retainers.resume.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastResumed'));
      },
    }),
  );

  const cancel = useMutation(
    orpc.crm.retainers.cancel.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastCancelled'));
      },
    }),
  );

  const retainer = retainerQuery.data ?? null;
  if (stageKind !== 'won' && !retainer) return null;
  if (!retainer && !canEdit) return null;

  const actionError = pause.error ?? resume.error ?? cancel.error;

  return (
    <>
      <Card className="p-4" data-testid="deal-retainer-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">{t('cardTitle')}</h2>
              {retainer && (
                <>
                  <Badge variant={retainerStatusVariant(retainer.status)} data-testid="retainer-status-badge">
                    {t(`status.${retainer.status}`)}
                  </Badge>
                  <Badge variant="outline" data-testid="retainer-cadence-badge">
                    {t(`cadence.${retainer.cadence}`)}
                  </Badge>
                </>
              )}
            </div>
            {retainer ? (
              <p className="text-xs text-muted-foreground">
                {t('cardSummary', {
                  nextDate: formatDate(retainer.nextRenewalDate, locale),
                  leadDays: String(retainer.leadDays),
                  cycles: String(retainer.cycleCount),
                })}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{t('cardEmptyHint', { sales })}</p>
            )}
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center gap-1.5">
              {!retainer || retainer.status === 'cancelled' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => setDialogOpen(true)}
                  data-testid="retainer-enable-btn"
                >
                  {t('actions.setup')}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => setDialogOpen(true)}
                    data-testid="retainer-edit-btn"
                  >
                    {t('actions.edit')}
                  </Button>
                  {retainer.status === 'active' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={pause.isPending}
                      onClick={() => pause.mutate({ retainerId: retainer.id, version: retainer.version })}
                      data-testid="retainer-pause-btn"
                    >
                      {t('actions.pause')}
                    </Button>
                  )}
                  {retainer.status === 'paused' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={resume.isPending}
                      onClick={() => resume.mutate({ retainerId: retainer.id, version: retainer.version })}
                      data-testid="retainer-resume-btn"
                    >
                      {t('actions.resume')}
                    </Button>
                  )}
                  <ConfirmDialog
                    title={t('cancelDialog.title')}
                    description={t('cancelDialog.description', { title: retainer.title })}
                    confirm={t('cancelDialog.confirm')}
                    destructive
                    onConfirm={() =>
                      cancel.mutate({
                        retainerId: retainer.id,
                        version: retainer.version,
                      })
                    }
                    render={
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={`text-destructive hover:text-destructive ${PHONE_TARGET}`}
                        data-testid="retainer-cancel-btn"
                      />
                    }
                  >
                    {t('actions.cancel')}
                  </ConfirmDialog>
                </>
              )}
            </div>
          )}
        </div>

        {retainer && (
          <div className="mt-3 space-y-2 border-t border-border/60 pt-3 text-sm">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span>
                {t('labels.recurringAmount')}:{' '}
                <MoneyText className="font-semibold text-foreground">
                  {formatMoney(retainer.amount, locale, retainer.currency)}
                </MoneyText>
              </span>
              {retainer.targetPipelineName && (
                <span>
                  {t('labels.targetPipeline')}: <span className="text-foreground">{retainer.targetPipelineName}</span>
                  {retainer.targetStageName ? ` · ${retainer.targetStageName}` : ''}
                </span>
              )}
            </div>

            {retainer.notes && (
              <p className="whitespace-pre-wrap text-xs text-muted-foreground">{retainer.notes}</p>
            )}

            {retainer.latestCycle && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                data-testid="retainer-latest-cycle"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">
                      {t('cycle.label', {
                        no: String(retainer.latestCycle.cycleNo),
                        date: formatDate(retainer.latestCycle.renewalDate, locale),
                      })}
                    </span>
                    <Badge variant="outline">{t(`cycle.status.${retainerCycleStatusKey(retainer.latestCycle)}`)}</Badge>
                    <Badge variant="outline">
                      {retainer.latestCycle.aiOrigin === 'ai'
                        ? t('cycle.origin.ai', { sales })
                        : t('cycle.origin.deterministic')}
                    </Badge>
                  </div>
                  {retainer.latestCycle.renewalDealTitle && (
                    <Link
                      to="/$slug/deals/$dealId"
                      params={{ slug, dealId: retainer.latestCycle.renewalDealId }}
                      search={{}}
                      className="inline-flex min-h-11 items-center text-link hover:underline md:min-h-0"
                      data-testid="retainer-latest-deal-link"
                    >
                      {retainer.latestCycle.renewalDealTitle}
                    </Link>
                  )}
                </div>
                {retainer.latestCycle.proposalId && (
                  <Link
                    to="/$slug/inbox/$id"
                    params={{ slug, id: retainer.latestCycle.proposalId }}
                    className="inline-flex min-h-11 items-center text-link hover:underline md:min-h-0"
                    data-testid="retainer-latest-proposal-link"
                  >
                    {retainer.latestCycle.proposalStatus === 'pending'
                      ? t('cycle.reviewProposal', { sales })
                      : t('cycle.openProposal')}
                  </Link>
                )}
              </div>
            )}

            {retainer.status === 'cancelled' && retainer.cancelReason && (
              <p className="text-xs text-muted-foreground">
                {t('labels.cancelReason', { reason: retainer.cancelReason })}
              </p>
            )}
          </div>
        )}

        {actionError && (
          <div className="mt-2">
            <ErrorText>{errorMessage(actionError)}</ErrorText>
          </div>
        )}
      </Card>

      <RetainerSetupDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        existing={retainer && retainer.status !== 'cancelled' ? retainer : null}
        sourceKind="deal"
        sourceDealId={dealId}
        defaultTitle={dealTitle}
        defaultAmount={dealAmount}
        defaultCurrency={dealCurrency}
        pipelines={pipelines}
        allStages={allStages}
      />
    </>
  );
}

export function OrderRetainerTrigger({
  orderId,
  orderNumber,
  orderSubtotal,
  orderCurrency,
  retainer,
  canEdit,
}: {
  orderId: string;
  orderNumber: string;
  orderSubtotal: string;
  orderCurrency: string;
  retainer: RetainerView | null;
  canEdit: boolean;
}) {
  const t = useTranslations('deals.retainers');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [open, setOpen] = useState(false);

  if (!retainer && !canEdit) return null;

  return (
    <>
      {retainer ? (
        <div className="inline-flex flex-wrap items-center gap-1.5" data-testid="order-retainer-badge-wrap">
          <Link
            to="/$slug/deals"
            params={{ slug }}
            search={{ tab: 'renewals' }}
            className="inline-flex min-h-11 items-center md:min-h-0"
            data-testid="order-retainer-link"
          >
            <Badge variant={retainerStatusVariant(retainer.status)}>
              {t('orderBadge', {
                cadence: t(`cadence.${retainer.cadence}`),
                date: formatDate(retainer.nextRenewalDate, locale),
              })}
            </Badge>
          </Link>
          {canEdit && (
            retainer.status !== 'cancelled' ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => setOpen(true)}
                data-testid="order-retainer-edit-btn"
              >
                {t('actions.editShort')}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setOpen(true)}
                data-testid="order-retainer-setup-btn"
              >
                {t('actions.setupShort')}
              </Button>
            )
          )}
        </div>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          onClick={() => setOpen(true)}
          data-testid="order-retainer-setup-btn"
        >
          {t('actions.setupShort')}
        </Button>
      )}

      {canEdit && (
        <RetainerSetupDialog
          open={open}
          onOpenChange={setOpen}
          existing={retainer && retainer.status !== 'cancelled' ? retainer : null}
          sourceKind="sales_order"
          sourceOrderId={orderId}
          defaultTitle={t('defaultOrderTitle', { number: orderNumber })}
          defaultAmount={orderSubtotal}
          defaultCurrency={orderCurrency}
        />
      )}
    </>
  );
}
