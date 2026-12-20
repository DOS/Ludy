// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 2 (#10463): Lazy-mounted manager-only HR Contractor (CTV) Payout dialog
// enforcing single-user batching, exact decimal.js gross VND preview, TT111/2013 note,
// and authoritative HR server receipt (gross/PIT/net/08-CK-TNCN/split-payment warning).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_TIMESHEET_BATCH_MAX,
  PROJECT_TIME_HR_COST_FUNCTIONS,
  PROJECT_TIME_HR_PAYMENT_METHODS,
  PROJECT_TIME_HR_RATE_SOURCES,
  type ProjectBudgetCurrency,
  type ProjectTimeEntry,
  type ProjectTimeHandoffHrContractorPayoutResult,
  type ProjectTimeHrCostFunction,
  type ProjectTimeHrPaymentMethod,
  type ProjectTimeHrRateSource,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled } from '../../lib/cross-app-modules.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalHours,
  formatDecimalMoney,
} from '../../lib/projects-time.ts';
import {
  checkHrPayoutSingleUserBatch,
  isTimeEntryEligibleForHrPayout,
  previewHrContractorPayout,
  todayInTimeZone,
} from '../../lib/projects-timesheet.ts';

export interface ProjectTimeHrPayoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  canManageProject: boolean;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  defaultProjectCostRate?: string | null | undefined;
  entries: readonly ProjectTimeEntry[];
  onCompleted?: (() => void) | undefined;
}

function invalidateHrPayoutQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

function formatPitRatePercent(pitRateRaw: string): string {
  try {
    const pct = money(pitRateRaw).mul(100);
    return `${pct.toFixed(0)}%`;
  } catch {
    return pitRateRaw;
  }
}

function HrContractorSelectField({
  id,
  value,
  invalid,
  onChange,
  label,
  placeholder,
  requiredError,
  requiredErrorText,
  residencyLabel,
}: {
  id: string;
  value: string;
  invalid: boolean;
  onChange: (next: string) => void;
  label: string;
  placeholder: string;
  requiredError: boolean;
  requiredErrorText: string;
  residencyLabel: (status: 'resident' | 'non_resident') => string;
}) {
  const contractorsQuery = useQuery({
    ...orpc.hr.contractors.list.queryOptions({
      input: { status: 'active', limit: 200 },
    }),
    retry: false,
  });
  const contractors = contractorsQuery.data ?? [];
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!value && contractors.length === 1) {
      onChangeRef.current(contractors[0]!.id);
    }
  }, [contractors, value]);

  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      {contractorsQuery.error && <ErrorText>{errorMessage(contractorsQuery.error)}</ErrorText>}
      {contractorsQuery.isPending ? (
        <RowsSkeleton rows={1} />
      ) : (
        <NativeSelect
          id={id}
          value={value}
          aria-invalid={invalid || undefined}
          onChange={(e) => onChange(e.target.value)}
          className="w-full text-xs [&>select]:min-h-11"
          data-testid="hr-contractor-select"
        >
          <NativeSelectOption value="">{placeholder}</NativeSelectOption>
          {contractors.map((c) => (
            <NativeSelectOption key={c.id} value={c.id}>
              {c.displayName} ({residencyLabel(c.residencyStatus)})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
      {requiredError && <ErrorText>{requiredErrorText}</ErrorText>}
    </div>
  );
}

function ProjectTimeHrPayoutDialogContent({
  onOpenChange,
  slug,
  projectId,
  canManageProject,
  projectCurrency = 'VND',
  defaultProjectCostRate = null,
  entries,
  onCompleted,
}: Omit<ProjectTimeHrPayoutDialogProps, 'open'>) {
  const t = useTranslations('projects.time.hrDialog');
  const tTime = useTranslations('projects.time');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const timeZone = browserTimeZone();

  const hrEnabled = useCrossAppModuleEnabled('hr', canManageProject);

  // Auto-close on projectId or org slug change while open.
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

  const eligibleEntries = useMemo(
    () => entries.filter(isTimeEntryEligibleForHrPayout).slice(0, PROJECT_TIMESHEET_BATCH_MAX),
    [entries],
  );

  const distinctUsers = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of eligibleEntries) {
      if (entry.userId && !map.has(entry.userId)) {
        map.set(entry.userId, entry.userDisplayName ?? tTime('formerMember'));
      }
    }
    return [...map.entries()].map(([userId, displayName]) => ({ userId, displayName }));
  }, [eligibleEntries, tTime]);

  const [selectedIds, setSelectedIds] = useState<readonly string[]>(() => {
    if (eligibleEntries.length === 0) return [];
    const firstUser = eligibleEntries[0]?.userId;
    if (!firstUser) return [];
    return eligibleEntries
      .filter((e) => e.userId?.toLowerCase() === firstUser.toLowerCase())
      .map((e) => e.id);
  });
  const [contractorId, setContractorId] = useState<string>('');
  const [payoutDate, setPayoutDate] = useState<string>(() => todayInTimeZone(timeZone));
  const [rateSource, setRateSource] = useState<ProjectTimeHrRateSource>('cost_rate');
  const [overrideHourlyRate, setOverrideHourlyRate] = useState<string>('');
  const [exchangeRate, setExchangeRate] = useState<string>('');
  const [costFunction, setCostFunction] = useState<ProjectTimeHrCostFunction>('production');
  const [paymentMethod, setPaymentMethod] = useState<ProjectTimeHrPaymentMethod>('bank');
  const [description, setDescription] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [contractorRequiredError, setContractorRequiredError] = useState(false);
  const [receipt, setReceipt] = useState<ProjectTimeHandoffHrContractorPayoutResult | null>(null);

  const handoffIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const eligibleIdsKey = useMemo(() => eligibleEntries.map((e) => e.id).join(','), [eligibleEntries]);
  const prevEligibleIdsKeyRef = useRef(eligibleIdsKey);

  useEffect(() => {
    if (prevEligibleIdsKeyRef.current === eligibleIdsKey) return;
    const wasEmpty = prevEligibleIdsKeyRef.current === '';
    prevEligibleIdsKeyRef.current = eligibleIdsKey;
    const validSet = new Set(eligibleEntries.map((e) => e.id));
    setSelectedIds((prev) => {
      if (wasEmpty && prev.length === 0 && eligibleEntries.length > 0) {
        const firstUser = eligibleEntries[0]?.userId;
        if (!firstUser) return [];
        return eligibleEntries
          .filter((e) => e.userId?.toLowerCase() === firstUser.toLowerCase())
          .map((e) => e.id);
      }
      return prev.filter((id) => validSet.has(id));
    });
  }, [eligibleIdsKey, eligibleEntries]);

  const selectedEntries = useMemo(() => {
    const idSet = new Set(selectedIds);
    return eligibleEntries.filter((e) => idSet.has(e.id));
  }, [eligibleEntries, selectedIds]);

  const singleUserCheck = useMemo(
    () => checkHrPayoutSingleUserBatch(selectedEntries),
    [selectedEntries],
  );

  const preview = useMemo(
    () =>
      previewHrContractorPayout({
        entries: selectedEntries,
        defaultProjectCostRate,
        rateSource,
        overrideHourlyRate: rateSource === 'override' ? overrideHourlyRate : null,
        currency: projectCurrency,
        exchangeRate: projectCurrency !== 'VND' ? exchangeRate : null,
      }),
    [
      selectedEntries,
      defaultProjectCostRate,
      rateSource,
      overrideHourlyRate,
      projectCurrency,
      exchangeRate,
    ],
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

  const handoffMutation = useMutation(
    orpc.projects.timesheet.handoffHrContractorPayout.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        handoffIdemRef.current.rotate();
        setReceipt(res);
        invalidateHrPayoutQueries();
        onCompleted?.();
      },
    }),
  );

  const toggleEntry = (id: string, checked: boolean) => {
    handoffIdemRef.current.rotate();
    setSelectedIds((prev) =>
      checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id),
    );
  };

  const selectOnlyUser = (targetUserId: string) => {
    handoffIdemRef.current.rotate();
    setSelectedIds(
      eligibleEntries
        .filter((e) => e.userId?.toLowerCase() === targetUserId.toLowerCase())
        .map((e) => e.id),
    );
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageProject || !hrEnabled || handoffMutation.isPending) return;
    if (hasInvalidDate(event.currentTarget)) return;
    if (!contractorId) {
      setContractorRequiredError(true);
      return;
    }
    setContractorRequiredError(false);
    if (!singleUserCheck.ok || !preview.ok) return;

    const trimmedDesc = description.trim();
    const trimmedNotes = notes.trim();
    const trimmedOverride = overrideHourlyRate.trim();
    const trimmedFx = exchangeRate.trim();

    handoffMutation.mutate({
      projectId,
      entryIds: selectedEntries.map((e) => e.id),
      contractorId,
      ...(payoutDate ? { payoutDate } : {}),
      costFunction,
      paymentMethod,
      rateSource,
      ...(rateSource === 'override' ? { overrideHourlyRate: trimmedOverride } : {}),
      ...(projectCurrency !== 'VND' ? { exchangeRate: trimmedFx } : {}),
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
      idempotencyKey: handoffIdemRef.current.current(),
    });
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="project-time-hr-payout-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {!canManageProject ? (
          <div className="space-y-4">
            <Alert className="border-border bg-muted/30" data-testid="hr-dialog-manager-only">
              <AlertDescription className="text-xs text-muted-foreground">
                {t('managerOnlyNotice')}
              </AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : !hrEnabled ? (
          <div className="space-y-4" data-testid="hr-dialog-off-state">
            <Alert className="border-border bg-muted/30">
              <AlertDescription className="text-xs text-muted-foreground">
                {t('hrOffNotice')}
              </AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : receipt ? (
          <div className="space-y-4" data-testid="hr-dialog-receipt">
            <Alert className="border-success/40 bg-success/10">
              <AlertDescription className="text-xs font-medium text-foreground">
                {t('receiptTitle')}
              </AlertDescription>
            </Alert>

            {receipt.splitPaymentWarning && (
              <Alert className="border-warning/40 bg-warning/10" data-testid="hr-receipt-split-warning">
                <AlertDescription className="text-xs text-foreground">
                  {t('receiptSplitPaymentWarning')}
                </AlertDescription>
              </Alert>
            )}

            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/20 p-3 text-xs sm:grid-cols-4">
              <div>
                <dt className="text-muted-foreground">{t('receiptGrossLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-receipt-gross">
                  {formatDecimalMoney(receipt.grossAmount, locale)} VND
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptPitRateLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-receipt-pit-rate">
                  {formatPitRatePercent(receipt.pitRate)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptPitAmountLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums" data-testid="hr-receipt-pit-amount">
                  {formatDecimalMoney(receipt.pitAmount, locale)} VND
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('receiptNetLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-primary tabular-nums" data-testid="hr-receipt-net">
                  {formatDecimalMoney(receipt.netAmount, locale)} VND
                </dd>
              </div>
            </dl>

            {receipt.exemptionCommitmentId && (
              <div className="flex items-center gap-2 text-xs" data-testid="hr-receipt-exemption-badge">
                <Badge variant="success">{t('receiptExemptionAppliedBadge')}</Badge>
              </div>
            )}

            <DialogFooter className="gap-2 sm:gap-2">
              {slug && (
                <Link
                  to="/$slug/hr/payroll"
                  params={{ slug }}
                  className={buttonVariants({ className: 'min-h-11' })}
                  data-testid="hr-receipt-open-payroll-link"
                >
                  {t('openHrPayrollLink')}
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
        ) : eligibleEntries.length === 0 ? (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground" data-testid="hr-dialog-empty">
              {t('emptyApprovedEntries')}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="space-y-4" data-testid="hr-dialog-form">
            {handoffMutation.error && <ErrorText>{errorMessage(handoffMutation.error)}</ErrorText>}

            {/* Entry selection + quick single-user filter when multiple users exist */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {t('selectEntriesLabel', {
                    selected: String(selectedEntries.length),
                    total: String(eligibleEntries.length),
                  })}
                </span>
                {distinctUsers.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-muted-foreground">{t('pickSingleUserHint')}</span>
                    {distinctUsers.map((u) => (
                      <Button
                        key={u.userId}
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => selectOnlyUser(u.userId)}
                        data-testid={`hr-select-user-${u.userId}`}
                      >
                        {u.displayName}
                      </Button>
                    ))}
                  </div>
                )}
              </div>

              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
                {eligibleEntries.map((entry) => (
                  <label
                    key={entry.id}
                    className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded px-2 text-xs hover:bg-muted/40"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={selectedIds.includes(entry.id)}
                        onCheckedChange={(checked) => toggleEntry(entry.id, checked === true)}
                        data-testid={`hr-entry-check-${entry.id}`}
                      />
                      <span className="truncate text-foreground">
                        {entry.taskTitle ?? tTime('projectGeneralOption')}
                      </span>
                      <span className="shrink-0 text-muted-foreground">
                        · {entry.userDisplayName ?? tTime('formerMember')}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {entry.durationMinutes} {t('minutesUnit')}
                    </span>
                  </label>
                ))}
              </div>

              {!singleUserCheck.ok && singleUserCheck.reason === 'mixed_users' && (
                <ErrorText>
                  <span data-testid="hr-payout-mixed-users-error">
                    {t('mixedUsersError')}
                  </span>
                </ErrorText>
              )}
            </div>

            {/* Contractor selector */}
            <div className="grid gap-3 sm:grid-cols-2">
              <HrContractorSelectField
                id={`${idPrefix}-contractor`}
                value={contractorId}
                invalid={contractorRequiredError}
                onChange={(next) => {
                  setContractorId(next);
                  handoffIdemRef.current.rotate();
                  if (contractorRequiredError) setContractorRequiredError(false);
                }}
                label={t('contractorLabel')}
                placeholder={t('contractorPlaceholder')}
                requiredError={contractorRequiredError}
                requiredErrorText={t('contractorRequiredError')}
                residencyLabel={(status) => t(`residency.${status}`)}
              />

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-payout-date`} className="text-xs">
                  {t('payoutDateLabel')}
                </Label>
                <DateInput
                  id={`${idPrefix}-payout-date`}
                  value={payoutDate}
                  inputClassName="min-h-11"
                  onChange={(nextDate) => {
                    setPayoutDate(nextDate);
                    handoffIdemRef.current.rotate();
                  }}
                  data-testid="hr-payout-date-input"
                />
              </div>
            </div>

            {/* Rate source, cost function, payment method */}
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-rate-source`} className="text-xs">
                  {t('rateSourceLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-rate-source`}
                  value={rateSource}
                  onChange={(e) => {
                    setRateSource(e.target.value as ProjectTimeHrRateSource);
                    handoffIdemRef.current.rotate();
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="hr-rate-source-select"
                >
                  {PROJECT_TIME_HR_RATE_SOURCES.map((src) => (
                    <NativeSelectOption key={src} value={src}>
                      {t(`rateSources.${src}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-cost-fn`} className="text-xs">
                  {t('costFunctionLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-cost-fn`}
                  value={costFunction}
                  onChange={(e) => {
                    setCostFunction(e.target.value as ProjectTimeHrCostFunction);
                    handoffIdemRef.current.rotate();
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="hr-cost-function-select"
                >
                  {PROJECT_TIME_HR_COST_FUNCTIONS.map((fn) => (
                    <NativeSelectOption key={fn} value={fn}>
                      {t(`costFunctions.${fn}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-pay-method`} className="text-xs">
                  {t('paymentMethodLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-pay-method`}
                  value={paymentMethod}
                  onChange={(e) => {
                    setPaymentMethod(e.target.value as ProjectTimeHrPaymentMethod);
                    handoffIdemRef.current.rotate();
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="hr-payment-method-select"
                >
                  {PROJECT_TIME_HR_PAYMENT_METHODS.map((pm) => (
                    <NativeSelectOption key={pm} value={pm}>
                      {t(`paymentMethods.${pm}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {rateSource === 'override' && (
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-override-rate`} className="text-xs">
                  {t('overrideRateLabel', { currency: projectCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-override-rate`}
                  type="text"
                  inputMode="decimal"
                  value={overrideHourlyRate}
                  placeholder={t('overrideRatePlaceholder')}
                  onChange={(e) => {
                    setOverrideHourlyRate(e.target.value);
                    handoffIdemRef.current.rotate();
                  }}
                  className="min-h-11 tabular-nums"
                  data-testid="hr-override-rate-input"
                />
              </div>
            )}

            {projectCurrency !== 'VND' && (
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-fx`} className="text-xs">
                  {t('exchangeRateLabel', { currency: projectCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-fx`}
                  type="text"
                  inputMode="decimal"
                  value={exchangeRate}
                  placeholder={t('exchangeRatePlaceholder')}
                  onChange={(e) => {
                    setExchangeRate(e.target.value);
                    handoffIdemRef.current.rotate();
                  }}
                  className="min-h-11 tabular-nums"
                  data-testid="hr-exchange-rate-input"
                />
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-desc`} className="text-xs">
                  {t('descriptionLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-desc`}
                  value={description}
                  maxLength={300}
                  placeholder={t('descriptionPlaceholder')}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    handoffIdemRef.current.rotate();
                  }}
                  className="min-h-11"
                  data-testid="hr-description-input"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-notes`} className="text-xs">
                  {t('notesLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-notes`}
                  rows={2}
                  maxLength={1000}
                  value={notes}
                  placeholder={t('notesPlaceholder')}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    handoffIdemRef.current.rotate();
                  }}
                  className="text-xs"
                  data-testid="hr-notes-input"
                />
              </div>
            </div>

            {/* Exact decimal.js Gross VND preview + TT111/2013 note */}
            {preview.ok ? (
              <div
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
                data-testid="hr-payout-preview"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">{t('previewGrossLabel')}</span>
                  <span
                    className="text-base font-semibold text-primary tabular-nums"
                    data-testid="hr-preview-gross-vnd"
                  >
                    {formatDecimalMoney(preview.grossVnd, locale)} VND
                  </span>
                </div>
                <p className="text-muted-foreground tabular-nums">
                  {t('previewMetaLine', {
                    entries: String(preview.entryCount),
                    hours: formatDecimalHours(preview.totalHours, locale),
                  })}
                  {preview.appliedExchangeRate && (
                    <span>
                      {' '}
                      · {formatDecimalMoney(preview.totalNativeAmount, locale)} {preview.currency}
                    </span>
                  )}
                </p>
                <p className="border-t border-border/60 pt-2 text-muted-foreground" data-testid="hr-tt111-note">
                  {preview.reachesPitThreshold ? t('tt111AboveThresholdNote') : t('tt111BelowThresholdNote')}
                </p>
              </div>
            ) : (
              <ErrorText>
                <span data-testid="hr-preview-error">
                  {t(`previewErrors.${preview.errorCode}`)}
                </span>
              </ErrorText>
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
                disabled={!singleUserCheck.ok || !preview.ok || !contractorId || handoffMutation.isPending}
                loading={handoffMutation.isPending}
                data-testid="hr-payout-submit-btn"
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
export function ProjectTimeHrPayoutDialog({ open, ...rest }: ProjectTimeHrPayoutDialogProps) {
  if (!open) return null;
  return <ProjectTimeHrPayoutDialogContent {...rest} />;
}
