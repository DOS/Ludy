// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 2 (#10463): Lazy-mounted 1-click Finance Invoice Draft dialog with exact decimal.js
// VND/FX preview, deleted-draft recovery (unmarkFinanceDraft), and Finance-OFF legacy fallback.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_TIMESHEET_BATCH_MAX,
  PROJECT_TIME_INVOICE_GROUP_MODES,
  PROJECT_TIME_INVOICE_REF_MAX,
  isCalendarDate,
  isGlobalPack,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectMilestoneVatRate,
  type ProjectTimeCreateFinanceInvoiceDraftResult,
  type ProjectTimeEntry,
  type ProjectTimeInvoiceGroupMode,
} from '@ludy/kernel-contract';
import { defaultSalesVatRate, reducedRateApplies } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled } from '../../lib/cross-app-modules.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX, projectVatRateOptions } from '../../lib/projects.ts';
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalHours,
  formatDecimalMoney,
} from '../../lib/projects-time.ts';
import {
  isTimeEntryEligibleForFinanceDraft,
  previewFinanceInvoiceDraft,
} from '../../lib/projects-timesheet.ts';

export interface ProjectTimeFinanceInvoiceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  defaultClientPartyId?: string | null | undefined;
  entries: readonly ProjectTimeEntry[];
  recoverableDraftEntries?: readonly ProjectTimeEntry[] | undefined;
  onCompleted?: (() => void) | undefined;
}

function invalidateBillingQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

function LegalEntitySelectField({
  id,
  value,
  onChange,
  label,
  defaultOptionLabel,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  label: string;
  defaultOptionLabel: string;
}) {
  const legalEntitiesQuery = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    retry: false,
  });
  const legalEntities = legalEntitiesQuery.data ?? [];
  if (legalEntities.length <= 1) return null;

  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <NativeSelect
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full text-xs [&>select]:min-h-11"
        data-testid="finance-draft-entity-select"
      >
        <NativeSelectOption value="">{defaultOptionLabel}</NativeSelectOption>
        {legalEntities.map((ent) => (
          <NativeSelectOption key={ent.id} value={ent.id}>
            {ent.name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}

function ProjectTimeFinanceInvoiceDialogContent({
  onOpenChange,
  slug,
  projectId,
  projectCurrency = 'VND',
  defaultClientPartyId,
  entries,
  recoverableDraftEntries = [],
  onCompleted,
}: Omit<ProjectTimeFinanceInvoiceDialogProps, 'open'>) {
  const t = useTranslations('projects.time.financeDialog');
  const tTime = useTranslations('projects.time');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const financeEnabled = useCrossAppModuleEnabled('finance', true);

  // Auto-close if projectId or org slug changes while dialog is mounted.
  const contextKey = `${slug ?? ''}:${projectId}`;
  const initialContextRef = useRef(contextKey);
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialContextRef.current !== contextKey) {
      onOpenChange(false);
    }
  }, [contextKey, onOpenChange]);

  const eligibleFinanceEntries = useMemo(
    () => entries.filter(isTimeEntryEligibleForFinanceDraft).slice(0, PROJECT_TIMESHEET_BATCH_MAX),
    [entries],
  );

  const eligibleLegacyEntries = useMemo(
    () =>
      entries
        .filter(
          (e) =>
            !e.running &&
            e.durationMinutes !== null &&
            e.durationMinutes > 0 &&
            e.billable &&
            e.billedAt === null &&
            (e.financeDraftId ?? null) === null,
        )
        .slice(0, PROJECT_TIMESHEET_BATCH_MAX),
    [entries],
  );

  const activeCandidates = financeEnabled ? eligibleFinanceEntries : eligibleLegacyEntries;

  const [selectedIds, setSelectedIds] = useState<readonly string[]>(() =>
    activeCandidates.map((e) => e.id),
  );
  const [clientPartyId, setClientPartyId] = useState<string>(defaultClientPartyId ?? '');
  const [invoiceDate, setInvoiceDate] = useState<string>(() => vietnamToday());
  const [vatRateDraft, setVatRateDraft] = useState<ProjectMilestoneVatRate | null>(null);
  const [groupBy, setGroupBy] = useState<ProjectTimeInvoiceGroupMode>('task');
  const [invoiceRef, setInvoiceRef] = useState<string>('');
  const [legalEntityId, setLegalEntityId] = useState<string>('');
  const [exchangeRate, setExchangeRate] = useState<string>('');
  const [legacyRefError, setLegacyRefError] = useState(false);
  const [receipt, setReceipt] = useState<ProjectTimeCreateFinanceInvoiceDraftResult | null>(null);
  const [recoveredCount, setRecoveredCount] = useState<number | null>(null);
  const [unmarkedIds, setUnmarkedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [legacyDoneCount, setLegacyDoneCount] = useState<number | null>(null);

  const createDraftIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const legacyMarkIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const unmarkDraftIdemRef = useRef(createTimeEntryIdempotencyTracker());

  const candidateIdsKey = useMemo(() => activeCandidates.map((e) => e.id).join(','), [activeCandidates]);
  const prevSelectionScopeRef = useRef({ financeEnabled, candidateIdsKey });

  useEffect(() => {
    const prev = prevSelectionScopeRef.current;
    if (prev.financeEnabled === financeEnabled && prev.candidateIdsKey === candidateIdsKey) {
      return;
    }
    const modeChanged = prev.financeEnabled !== financeEnabled;
    const wasEmpty = prev.candidateIdsKey === '';
    prevSelectionScopeRef.current = { financeEnabled, candidateIdsKey };

    if (modeChanged || wasEmpty) {
      setSelectedIds(activeCandidates.map((e) => e.id));
      createDraftIdemRef.current.rotate();
      legacyMarkIdemRef.current.rotate();
      return;
    }

    const validSet = new Set(activeCandidates.map((e) => e.id));
    setSelectedIds((curr) => {
      const pruned = curr.filter((id) => validSet.has(id));
      if (pruned.length !== curr.length) {
        createDraftIdemRef.current.rotate();
        legacyMarkIdemRef.current.rotate();
      }
      return pruned;
    });
  }, [financeEnabled, candidateIdsKey, activeCandidates]);

  const selectedEntries = useMemo(() => {
    const idSet = new Set(selectedIds);
    return activeCandidates.filter((e) => idSet.has(e.id));
  }, [activeCandidates, selectedIds]);

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: financeEnabled && Boolean(slug),
    retry: false,
    staleTime: 60_000,
  });
  const orgLocalizationPack =
    slug && orgQuery.data?.slug === slug ? orgQuery.data.localizationPack : undefined;
  const isGlobalOrg = isGlobalPack(orgLocalizationPack);

  const effectiveVatDate = isCalendarDate(invoiceDate) ? invoiceDate : vietnamToday();
  const vatRate: ProjectMilestoneVatRate = vatRateDraft ?? defaultSalesVatRate(effectiveVatDate);
  const vatRateOptions = projectVatRateOptions(effectiveVatDate, vatRate, orgLocalizationPack);
  const selectedVatExpired = !isGlobalOrg && vatRate === '8%' && !reducedRateApplies(effectiveVatDate);
  const vatWarningId = `${idPrefix}-vat-warning`;

  const preview = useMemo(
    () =>
      financeEnabled
        ? previewFinanceInvoiceDraft({
            entries: selectedEntries,
            currency: projectCurrency,
            vatRate,
            groupBy,
            exchangeRate: projectCurrency !== 'VND' ? exchangeRate : null,
          })
        : null,
    [financeEnabled, selectedEntries, projectCurrency, vatRate, groupBy, exchangeRate],
  );

  const mutationGuard = () => ({
    originOrg: captureCurrentOrg(),
    originContext: contextRef.current,
    originEpoch: getCacheEpoch(queryClient),
  });

  const isGuardValid = (
    ctx: { originOrg: string | null; originContext: string; originEpoch: number } | undefined,
  ): boolean => {
    if (!mountedRef.current || !ctx) return false;
    return (
      isSameOrgContext(ctx.originOrg) &&
      ctx.originContext === contextRef.current &&
      ctx.originEpoch === getCacheEpoch(queryClient)
    );
  };

  const createDraftMutation = useMutation(
    orpc.projects.timesheet.createFinanceInvoiceDraft.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        createDraftIdemRef.current.rotate();
        setReceipt(res);
        invalidateBillingQueries();
        onCompleted?.();
      },
    }),
  );

  const unmarkDraftMutation = useMutation(
    orpc.projects.timesheet.unmarkFinanceDraft.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        unmarkDraftIdemRef.current.rotate();
        setRecoveredCount(res.unmarkedCount);
        setUnmarkedIds((prev) => {
          const next = new Set(prev);
          for (const id of res.entryIds) next.add(id);
          return next;
        });
        invalidateBillingQueries();
        onCompleted?.();
      },
    }),
  );

  const legacyMarkBilledMutation = useMutation(
    orpc.projects.markTimeBilled.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (_res, vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        legacyMarkIdemRef.current.rotate();
        setLegacyDoneCount(vars.entryIds.length);
        invalidateBillingQueries();
        onCompleted?.();
      },
    }),
  );

  const toggleEntry = (id: string, checked: boolean) => {
    createDraftIdemRef.current.rotate();
    legacyMarkIdemRef.current.rotate();
    setSelectedIds((prev) =>
      checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id),
    );
  };

  const handleSubmitFinance = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!financeEnabled || !preview?.ok || createDraftMutation.isPending) return;
    if (hasInvalidDate(event.currentTarget)) return;
    const trimmedRef = invoiceRef.trim();
    const trimmedFx = exchangeRate.trim();
    createDraftMutation.mutate({
      projectId,
      entryIds: selectedEntries.map((e) => e.id),
      vatRate,
      groupBy,
      ...(invoiceDate ? { invoiceDate } : {}),
      clientPartyId: clientPartyId ? clientPartyId : null,
      ...(trimmedRef ? { invoiceRef: trimmedRef } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(projectCurrency !== 'VND' ? { exchangeRate: trimmedFx } : {}),
      idempotencyKey: createDraftIdemRef.current.current(),
    });
  };

  const handleSubmitLegacy = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (financeEnabled || selectedEntries.length === 0 || legacyMarkBilledMutation.isPending) return;
    const trimmedRef = invoiceRef.trim();
    if (!trimmedRef) {
      setLegacyRefError(true);
      return;
    }
    setLegacyRefError(false);
    legacyMarkBilledMutation.mutate({
      projectId,
      entryIds: selectedEntries.map((e) => e.id),
      invoiceRef: trimmedRef,
      idempotencyKey: legacyMarkIdemRef.current.current(),
    });
  };

  const recoverableIds = recoverableDraftEntries
    .filter(
      (e) =>
        e.financeDraftId !== undefined &&
        e.financeDraftId !== null &&
        !unmarkedIds.has(e.id),
    )
    .slice(0, PROJECT_TIMESHEET_BATCH_MAX)
    .map((e) => e.id);

  const activeError =
    createDraftMutation.error ?? unmarkDraftMutation.error ?? legacyMarkBilledMutation.error;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="project-time-finance-invoice-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {recoveredCount !== null && (
          <Alert className="border-success/40 bg-success/10" data-testid="finance-dialog-recovered-notice">
            <AlertDescription className="text-xs text-foreground">
              {t('recoveredNotice', { count: String(recoveredCount) })}
            </AlertDescription>
          </Alert>
        )}

        {financeEnabled && recoverableIds.length > 0 && !receipt && (
          <Alert className="border-warning/40 bg-warning/10" data-testid="finance-dialog-recovery-section">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
              <span>{t('deletedDraftRecoveryHint', { count: String(recoverableIds.length) })}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 shrink-0"
                loading={unmarkDraftMutation.isPending}
                onClick={() =>
                  unmarkDraftMutation.mutate({
                    projectId,
                    entryIds: recoverableIds,
                    idempotencyKey: unmarkDraftIdemRef.current.current(),
                  })
                }
                data-testid="finance-dialog-unmark-deleted-btn"
              >
                {t('unmarkDeletedDraftBtn')}
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

        {receipt ? (
          <div className="space-y-4" data-testid="finance-dialog-receipt">
            <Alert className="border-success/40 bg-success/10">
              <AlertDescription className="text-xs font-medium text-foreground">
                {t('receiptTitle', { ref: receipt.invoiceRef })}
              </AlertDescription>
            </Alert>
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <div>
                <dt className="text-muted-foreground">{t('receiptEntriesLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                  {t('receiptEntriesValue', {
                    entries: String(receipt.entryCount),
                    lines: String(receipt.lineCount),
                  })}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptHoursLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                  {formatDecimalHours(receipt.totalHours, locale)} {tTime('invoiceHandoffUnit')}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptSubtotalVndLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                  {formatDecimalMoney(receipt.totalVndAmount, locale)} VND
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptDraftTotalLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-primary tabular-nums" data-testid="finance-receipt-total">
                  {formatDecimalMoney(receipt.financeDraftTotal, locale)} VND
                </dd>
              </div>
              {receipt.appliedExchangeRate && (
                <div className="col-span-2 border-t border-border pt-2">
                  <dt className="text-muted-foreground">{t('receiptFxLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {formatDecimalMoney(receipt.totalNativeAmount, locale)} {receipt.currency} ×{' '}
                    {formatDecimalMoney(receipt.appliedExchangeRate, locale)}
                  </dd>
                </div>
              )}
            </dl>
            <DialogFooter className="gap-2 sm:gap-2">
              {slug && (
                <Link
                  to="/$slug/sales-invoices"
                  params={{ slug }}
                  className={buttonVariants({ className: 'min-h-11' })}
                  data-testid="finance-receipt-open-invoices-link"
                >
                  {t('openSalesInvoicesLink')}
                </Link>
              )}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : legacyDoneCount !== null ? (
          <div className="space-y-4" data-testid="finance-dialog-legacy-receipt">
            <Alert className="border-success/40 bg-success/10">
              <AlertDescription className="text-xs text-foreground">
                {t('legacyMarkedSuccess', { count: String(legacyDoneCount) })}
              </AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" className="min-h-11" onClick={() => onOpenChange(false)}>
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : !financeEnabled ? (
          <form onSubmit={handleSubmitLegacy} noValidate className="space-y-4" data-testid="finance-dialog-off-form">
            <Alert className="border-border bg-muted/30" data-testid="finance-dialog-off-notice">
              <AlertDescription className="text-xs text-muted-foreground">
                {t('financeOffFallbackNotice')}
              </AlertDescription>
            </Alert>

            {eligibleLegacyEntries.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="finance-dialog-empty">
                {t('emptyLegacyEntries')}
              </p>
            ) : (
              <>
                <div className="max-h-44 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2">
                  {eligibleLegacyEntries.map((entry) => (
                    <label
                      key={entry.id}
                      className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded px-2 text-xs hover:bg-muted/40"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Checkbox
                          checked={selectedIds.includes(entry.id)}
                          onCheckedChange={(checked) => toggleEntry(entry.id, checked === true)}
                        />
                        <span className="truncate text-foreground">
                          {entry.taskTitle ?? tTime('projectGeneralOption')}
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {entry.durationMinutes} {t('minutesUnit')}
                      </span>
                    </label>
                  ))}
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-legacy-ref`} className="text-xs">
                    {tTime('invoiceHandoffRefLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-legacy-ref`}
                    value={invoiceRef}
                    maxLength={PROJECT_TIME_INVOICE_REF_MAX}
                    aria-invalid={legacyRefError || undefined}
                    onChange={(e) => {
                      setInvoiceRef(e.target.value);
                      legacyMarkIdemRef.current.rotate();
                      if (legacyRefError) setLegacyRefError(false);
                    }}
                    className="min-h-11"
                    data-testid="finance-legacy-ref-input"
                  />
                  {legacyRefError && <ErrorText>{tTime('invoiceHandoffRefRequired')}</ErrorText>}
                </div>
              </>
            )}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {tTime('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={selectedEntries.length === 0 || legacyMarkBilledMutation.isPending}
                loading={legacyMarkBilledMutation.isPending}
                data-testid="finance-legacy-submit-btn"
              >
                {tTime('invoiceHandoffMarkOnlyBtn')}
              </Button>
            </DialogFooter>
          </form>
        ) : eligibleFinanceEntries.length === 0 ? (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground" data-testid="finance-dialog-empty">
              {t('emptyApprovedEntries')}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleSubmitFinance} noValidate className="space-y-4" data-testid="finance-dialog-form">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">
                  {t('selectEntriesLabel', {
                    selected: String(selectedEntries.length),
                    total: String(eligibleFinanceEntries.length),
                  })}
                </span>
                <Badge variant="outline" className="tabular-nums">
                  {projectCurrency}
                </Badge>
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
                {eligibleFinanceEntries.map((entry) => (
                  <label
                    key={entry.id}
                    className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded px-2 text-xs hover:bg-muted/40"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={selectedIds.includes(entry.id)}
                        onCheckedChange={(checked) => toggleEntry(entry.id, checked === true)}
                        data-testid={`finance-entry-check-${entry.id}`}
                      />
                      <span className="truncate text-foreground">
                        {entry.taskTitle ?? tTime('projectGeneralOption')}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {entry.durationMinutes} {t('minutesUnit')} ·{' '}
                      {entry.billableAmount
                        ? `${formatDecimalMoney(entry.billableAmount, locale)} ${projectCurrency}`
                        : ''}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-party`} className="text-xs">
                {t('clientPartyLabel')}
              </Label>
              <PartyCombobox
                value={clientPartyId}
                onChange={(nextId) => {
                  setClientPartyId(nextId);
                  createDraftIdemRef.current.rotate();
                }}
                noneLabel={t('noClientPartyOption')}
                inputProps={{ id: `${idPrefix}-party`, className: 'min-h-11' }}
                testId="finance-draft-party-combobox"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vat`} className="text-xs">
                  {t('vatRateLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-vat`}
                  value={vatRate}
                  aria-describedby={selectedVatExpired ? vatWarningId : undefined}
                  onChange={(e) => {
                    setVatRateDraft(e.target.value as ProjectMilestoneVatRate);
                    createDraftIdemRef.current.rotate();
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="finance-draft-vat-select"
                >
                  {vatRateOptions.map((rate) => (
                    <NativeSelectOption key={rate} value={rate}>
                      {rate}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {selectedVatExpired && (
                  <p id={vatWarningId} className="text-xs text-destructive" data-testid="finance-draft-vat-warning">
                    {t('vatReducedExpiredWarning', { date: effectiveVatDate })}
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-groupby`} className="text-xs">
                  {t('groupByLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-groupby`}
                  value={groupBy}
                  onChange={(e) => {
                    setGroupBy(e.target.value as ProjectTimeInvoiceGroupMode);
                    createDraftIdemRef.current.rotate();
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="finance-draft-groupby-select"
                >
                  {PROJECT_TIME_INVOICE_GROUP_MODES.map((mode) => (
                    <NativeSelectOption key={mode} value={mode}>
                      {t(`groupByOptions.${mode}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-date`} className="text-xs">
                  {t('invoiceDateLabel')}
                </Label>
                <DateInput
                  id={`${idPrefix}-date`}
                  value={invoiceDate}
                  inputClassName="min-h-11"
                  onChange={(nextDate) => {
                    setInvoiceDate(nextDate);
                    createDraftIdemRef.current.rotate();
                  }}
                  data-testid="finance-draft-date-input"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-ref`} className="text-xs">
                  {t('invoiceRefOptionalLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-ref`}
                  value={invoiceRef}
                  maxLength={PROJECT_TIME_INVOICE_REF_MAX}
                  placeholder={t('invoiceRefPlaceholder')}
                  onChange={(e) => {
                    setInvoiceRef(e.target.value);
                    createDraftIdemRef.current.rotate();
                  }}
                  className="min-h-11"
                  data-testid="finance-draft-ref-input"
                />
              </div>

              <LegalEntitySelectField
                id={`${idPrefix}-entity`}
                value={legalEntityId}
                onChange={(next) => {
                  setLegalEntityId(next);
                  createDraftIdemRef.current.rotate();
                }}
                label={t('legalEntityLabel')}
                defaultOptionLabel={t('legalEntityDefaultOption')}
              />

              {projectCurrency !== 'VND' && (
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-fx`} className="text-xs">
                    {t('exchangeRateLabel', { currency: projectCurrency })}
                  </Label>
                  <Input
                    id={`${idPrefix}-fx`}
                    type="text"
                    inputMode="decimal"
                    value={exchangeRate}
                    placeholder={t('exchangeRatePlaceholder')}
                    aria-invalid={
                      preview !== null &&
                      !preview.ok &&
                      (preview.errorCode === 'exchange_rate_required' ||
                        preview.errorCode === 'invalid_exchange_rate')
                        ? true
                        : undefined
                    }
                    onChange={(e) => {
                      setExchangeRate(e.target.value);
                      createDraftIdemRef.current.rotate();
                    }}
                    className="min-h-11 tabular-nums"
                    data-testid="finance-draft-exchange-rate-input"
                  />
                </div>
              )}
            </div>

            {/* Exact decimal.js VND/FX Subtotal / VAT / Total preview */}
            {preview && preview.ok ? (
              <dl
                className="grid grid-cols-2 gap-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs sm:grid-cols-3"
                data-testid="finance-draft-preview"
              >
                <div>
                  <dt className="text-muted-foreground">{t('previewSubtotalLabel')}</dt>
                  <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="finance-preview-subtotal">
                    {formatDecimalMoney(preview.subtotalVnd, locale)} VND
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('previewVatLabel', { rate: vatRate })}</dt>
                  <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="finance-preview-vat">
                    {formatDecimalMoney(preview.vatVnd, locale)} VND
                  </dd>
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <dt className="text-muted-foreground">{t('previewTotalLabel')}</dt>
                  <dd className="mt-0.5 text-sm font-semibold text-primary tabular-nums" data-testid="finance-preview-total">
                    {formatDecimalMoney(preview.totalVnd, locale)} VND
                  </dd>
                </div>
                <div className="col-span-2 border-t border-border/60 pt-2 text-muted-foreground tabular-nums sm:col-span-3">
                  {t('previewMetaLine', {
                    entries: String(preview.entryCount),
                    lines: String(preview.lineCount),
                    hours: formatDecimalHours(preview.totalHours, locale),
                  })}
                  {preview.appliedExchangeRate && (
                    <span>
                      {' '}
                      · {formatDecimalMoney(preview.totalNativeAmount, locale)} {preview.currency}
                    </span>
                  )}
                </div>
              </dl>
            ) : preview && !preview.ok ? (
              <ErrorText>
                <span data-testid="finance-preview-error">
                  {t(`previewErrors.${preview.errorCode}`)}
                </span>
              </ErrorText>
            ) : null}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {tTime('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={!preview?.ok || createDraftMutation.isPending}
                loading={createDraftMutation.isPending}
                data-testid="finance-draft-submit-btn"
              >
                {t('submitBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted wrapper: renders null and fires zero queries when closed. */
export function ProjectTimeFinanceInvoiceDialog({
  open,
  ...rest
}: ProjectTimeFinanceInvoiceDialogProps) {
  if (!open) return null;
  return <ProjectTimeFinanceInvoiceDialogContent {...rest} />;
}
