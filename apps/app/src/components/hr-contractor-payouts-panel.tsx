// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407): Contractor service payouts, live TT111/2013 Art. 25 PIT preview with
// monthly split-payment warning, MFA-gated VietQR drawer, and TT133/TT99 Finance posting trigger.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_CONTRACTOR_POSTING_PAYABLES,
  HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS,
  HR_PAY_FUNCTIONS,
  isGlobalPack,
  vietnamToday,
  type HrContractorPayoutPaymentMethod,
  type HrContractorPayoutStatus,
  type HrContractorPayoutSummary,
  type HrContractorPostingPayable,
  type HrContractorPostingResult,
  type HrContractorSummary,
  type HrContractorVietQrResult,
  type HrContractorVietQrStatus,
  type HrPayFunction,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { computeContractorPit, computeGlobalContractorPayout, money, sum } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { StepUpPrompt } from './two-factor.tsx';
import { CodeText, DataTable, Empty, ErrorText, MoneyText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { normalizeHrCurrencyInput, sanitizeHrMoneyInput, useHrCurrency } from '../lib/hr-currency.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

type PayoutStatusFilter = 'all' | HrContractorPayoutStatus;

const PAYOUT_STATUS_VARIANT: Record<HrContractorPayoutStatus, 'secondary' | 'brand' | 'success' | 'destructive'> = {
  draft: 'secondary',
  approved: 'brand',
  paid: 'success',
  void: 'destructive',
};

const VIETQR_STATUS_VARIANT: Record<HrContractorVietQrStatus, 'success' | 'warning' | 'destructive'> = {
  ready: 'success',
  missing_account: 'destructive',
  missing_bank: 'destructive',
  unsupported_bank_bin: 'warning',
  invalid_account_format: 'warning',
};

function isPositiveWholeVnd(raw: string): boolean {
  return /^[1-9]\d{0,14}$/.test(raw.trim());
}

export function HrContractorPayoutsPanel({
  contractors,
  entities,
  defaultEntityId,
  selectedContractorId,
  initialPayoutsOverride,
  initialVietQrOverride,
  initialPostingOverride,
  initialFormOpenOverride,
  initialGrossAmountOverride,
  isGlobalPack: isGlobalPackProp,
}: {
  contractors: readonly HrContractorSummary[];
  entities: readonly LegalEntity[];
  defaultEntityId: string;
  selectedContractorId?: string | null | undefined;
  initialPayoutsOverride?: readonly HrContractorPayoutSummary[] | undefined;
  initialVietQrOverride?: HrContractorVietQrResult | null | undefined;
  initialPostingOverride?: HrContractorPostingResult | null | undefined;
  initialFormOpenOverride?: boolean | undefined;
  initialGrossAmountOverride?: string | undefined;
  isGlobalPack?: boolean | undefined;
}) {
  const t = useTranslations('hrPayroll.contractors');
  const common = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const orgQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalPackProp === undefined,
    ...ONCE,
  });
  const isGlobalOrg = isGlobalPackProp ?? isGlobalPack(orgQ.data);

  const activeContractors = useMemo(
    () => contractors.filter((c) => c.status === 'active' && !c.erased),
    [contractors],
  );

  const [statusFilter, setStatusFilter] = useState<PayoutStatusFilter>('all');
  const [monthFilter, setMonthFilter] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(initialFormOpenOverride ?? false);
  const [contractorId, setContractorId] = useState(() => selectedContractorId ?? activeContractors[0]?.id ?? '');
  const [payoutDate, setPayoutDate] = useState(() => vietnamToday());
  const [description, setDescription] = useState('');
  const [costFunction, setCostFunction] = useState<HrPayFunction>('admin');
  const [grossAmount, setGrossAmount] = useState(initialGrossAmountOverride ?? '');
  const [paymentMethod, setPaymentMethod] = useState<HrContractorPayoutPaymentMethod>('bank');
  const [notes, setNotes] = useState('');
  const [formValidationError, setFormValidationError] = useState<string | null>(null);

  const [stepUpApproveId, setStepUpApproveId] = useState<string | null>(null);
  const [vietqrPayoutId, setVietqrPayoutId] = useState<string | null>(initialVietQrOverride?.payoutId ?? null);
  const [vietqrData, setVietqrData] = useState<HrContractorVietQrResult | null>(initialVietQrOverride ?? null);
  const [vietqrRevealAccount, setVietqrRevealAccount] = useState(false);

  const [postingMonth, setPostingMonth] = useState(() => vietnamToday().slice(0, 7));
  const [postingEntityId, setPostingEntityId] = useState(() => defaultEntityId);
  const [postingFunction, setPostingFunction] = useState<'' | HrPayFunction>('');
  const [postingPayable, setPostingPayable] = useState<HrContractorPostingPayable>('3388');
  const [postingResult, setPostingResult] = useState<HrContractorPostingResult | null>(
    initialPostingOverride ?? null,
  );

  const resolvedContractorId =
    activeContractors.some((c) => c.id === contractorId)
      ? contractorId
      : activeContractors.some((c) => c.id === selectedContractorId)
        ? (selectedContractorId ?? '')
        : (activeContractors[0]?.id ?? '');

  const resolvedPostingEntityId = postingEntityId || defaultEntityId;

  const listInput = {
    ...(monthFilter ? { payoutMonth: monthFilter } : {}),
    status: statusFilter,
    limit: 100,
  };

  const payoutsQ = useQuery({
    ...orpc.hr.contractors.payoutList.queryOptions({ input: listInput }),
    ...ONCE,
  });

  const payouts = initialPayoutsOverride ?? payoutsQ.data ?? [];
  const previewTargetMonth = /^\d{4}-\d{2}-\d{2}$/.test(payoutDate) ? payoutDate.slice(0, 7) : '';

  const previewPayoutsQ = useQuery({
    ...orpc.hr.contractors.payoutList.queryOptions({
      input: {
        ...(resolvedContractorId ? { contractorId: resolvedContractorId } : {}),
        ...(previewTargetMonth ? { payoutMonth: previewTargetMonth } : {}),
        status: 'all',
        limit: 200,
      },
    }),
    ...ONCE,
    enabled: !initialPayoutsOverride && formOpen && Boolean(resolvedContractorId) && previewTargetMonth !== '',
  });

  const selectedContractor = useMemo(
    () => activeContractors.find((c) => c.id === resolvedContractorId) ?? null,
    [activeContractors, resolvedContractorId],
  );

  const canUseUnfilteredTableList =
    !initialPayoutsOverride &&
    payoutsQ.data !== undefined &&
    statusFilter === 'all' &&
    (monthFilter === '' || monthFilter === previewTargetMonth);
  const previewSourcePayouts =
    initialPayoutsOverride ??
    previewPayoutsQ.data ??
    (canUseUnfilteredTableList ? payouts : null);
  const previewHasRequiredInputs =
    Boolean(selectedContractor) && isPositiveWholeVnd(grossAmount) && previewTargetMonth !== '';
  const previewLoadingUnfiltered =
    !initialPayoutsOverride &&
    !previewPayoutsQ.isError &&
    previewSourcePayouts === null &&
    previewHasRequiredInputs;
  const previewUnfilteredError =
    !initialPayoutsOverride &&
    previewPayoutsQ.isError &&
    previewSourcePayouts === null &&
    previewHasRequiredInputs
      ? previewPayoutsQ.error
      : null;

  const refreshPayouts = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.contractors.key() });
  };

  const normalizedGross = isGlobalOrg
    ? normalizeHrCurrencyInput(grossAmount, orgCurrency, locale)
    : grossAmount.trim();
  const grossValid = isGlobalOrg
    ? normalizedGross !== '' && !/^0+(?:\.0+)?$/.test(normalizedGross)
    : isPositiveWholeVnd(grossAmount);

  const livePreview = useMemo(() => {
    if (!selectedContractor || !grossValid || !/^\d{4}-\d{2}-\d{2}$/.test(payoutDate)) {
      return null;
    }
    if (isGlobalOrg) {
      try {
        const res = computeGlobalContractorPayout({
          grossAmount: normalizedGross,
          currency: orgCurrency,
        });
        return {
          ...res,
          monthlyCumulativeGross: res.grossAmount,
        };
      } catch {
        return null;
      }
    }
    if (previewSourcePayouts === null) {
      return null;
    }
    const targetMonth = payoutDate.slice(0, 7);
    const taxYear = Number(payoutDate.slice(0, 4));
    const existingMonthlyNonVoidGross = sum(
      previewSourcePayouts
        .filter(
          (p) =>
            p.contractorId === selectedContractor.id &&
            p.payoutMonth === targetMonth &&
            p.status !== 'void',
        )
        .map((p) => p.grossAmount),
    ).toFixed(0);
    const hasExemption =
      selectedContractor.residencyStatus === 'resident' &&
      selectedContractor.hasTaxCode &&
      selectedContractor.activeCommitmentYears.includes(taxYear);

    return computeContractorPit({
      grossAmount: normalizedGross,
      residencyStatus: selectedContractor.residencyStatus,
      hasTaxCode: selectedContractor.hasTaxCode,
      activeCommitmentId: hasExemption ? 'preview-08-ck-tncn' : null,
      existingMonthlyNonVoidGross,
    });
  }, [selectedContractor, grossValid, normalizedGross, payoutDate, previewSourcePayouts, isGlobalOrg, orgCurrency]);

  const createM = useMutation({
    mutationFn: () =>
      client.hr.contractors.payoutCreate({
        contractorId: resolvedContractorId,
        payoutDate,
        description: description.trim(),
        costFunction,
        grossAmount: normalizedGross,
        paymentMethod,
        ...(notes.trim() !== '' ? { notes: notes.trim() } : {}),
      }),
    onSuccess: async (res) => {
      setFormValidationError(null);
      setDescription('');
      setGrossAmount('');
      setNotes('');
      setFormOpen(false);
      setNotice(
        res.splitPaymentWarning
          ? t('payouts.createdSplitWarningNotice')
          : t('payouts.createdNotice'),
      );
      await refreshPayouts();
    },
  });

  const approveM = useMutation({
    mutationFn: (payoutId: string) => client.hr.contractors.payoutApprove({ payoutId }),
    onSuccess: async () => {
      setStepUpApproveId(null);
      setNotice(t('payouts.approvedNotice'));
      await refreshPayouts();
    },
    onError: (err, payoutId) => {
      if (isStepUpRequired(err)) {
        setStepUpApproveId(payoutId);
      }
    },
  });

  const markPaidM = useMutation({
    mutationFn: (payout: HrContractorPayoutSummary) =>
      client.hr.contractors.payoutMarkPaid({
        payoutId: payout.id,
        paidOn: vietnamToday(),
        paymentMethod: payout.paymentMethod,
      }),
    onSuccess: async () => {
      setNotice(t('payouts.paidNotice'));
      await refreshPayouts();
    },
  });

  const voidM = useMutation({
    mutationFn: (payoutId: string) => client.hr.contractors.payoutVoid({ payoutId }),
    onSuccess: async () => {
      setNotice(t('payouts.voidedNotice'));
      await refreshPayouts();
    },
  });

  const vietqrM = useMutation({
    mutationFn: (payoutId: string) => client.hr.contractors.payoutVietqr({ payoutId }),
    onSuccess: (res) => {
      setVietqrData(res);
      setVietqrRevealAccount(false);
    },
  });

  const postingM = useMutation({
    mutationFn: () =>
      client.hr.contractors.postingSubmit({
        ...(resolvedPostingEntityId ? { legalEntityId: resolvedPostingEntityId } : {}),
        payoutMonth: postingMonth,
        ...(postingFunction !== '' ? { costFunction: postingFunction } : {}),
        payableAccount: postingPayable,
      }),
    onSuccess: async (res) => {
      setPostingResult(res);
      setNotice(t('payouts.postingSubmittedNotice', { count: String(res.payoutCount) }));
      await refreshPayouts();
    },
  });

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!resolvedContractorId || !description.trim() || !grossValid || !payoutDate) {
      setFormValidationError(t('payouts.invalidInput'));
      return;
    }
    setFormValidationError(null);
    createM.mutate();
  };

  const openVietQr = (payoutId: string) => {
    setVietqrPayoutId(payoutId);
    setVietqrData(null);
    setVietqrRevealAccount(false);
    vietqrM.mutate(payoutId);
  };

  const closeVietQr = () => {
    setVietqrPayoutId(null);
    setVietqrData(null);
    setVietqrRevealAccount(false);
    vietqrM.reset();
  };

  const activeVietQr =
    initialVietQrOverride && initialVietQrOverride.payoutId === vietqrPayoutId
      ? initialVietQrOverride
      : vietqrData;

  const qrSvg = activeVietQr?.qrPayload ? safeQrSvgPath(activeVietQr.qrPayload) : null;

  return (
    <section className="mt-8 border-t border-border pt-6" data-testid="hr-contractor-payouts-panel">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            {isGlobalOrg ? t('payouts.globalTitle') : t('payouts.title')}
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {isGlobalOrg ? t('payouts.globalSubtitle') : t('payouts.subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor="hr-ctv-payout-month-filter" className="sr-only">
            {t('payouts.filterMonth')}
          </Label>
          <Input
            id="hr-ctv-payout-month-filter"
            type="month"
            className={`${PHONE_INPUT_TARGET} w-auto`}
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            data-testid="hr-ctv-payout-month-filter"
          />
          <Label htmlFor="hr-ctv-payout-status-filter" className="sr-only">
            {t('filterStatus')}
          </Label>
          <NativeSelect
            id="hr-ctv-payout-status-filter"
            className={PHONE_SELECT_TARGET}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as PayoutStatusFilter)}
            data-testid="hr-ctv-payout-status-filter"
          >
            <NativeSelectOption value="all">{t('statusAll')}</NativeSelectOption>
            <NativeSelectOption value="draft">{t('payouts.status.draft')}</NativeSelectOption>
            <NativeSelectOption value="approved">{t('payouts.status.approved')}</NativeSelectOption>
            <NativeSelectOption value="paid">{t('payouts.status.paid')}</NativeSelectOption>
            <NativeSelectOption value="void">{t('payouts.status.void')}</NativeSelectOption>
          </NativeSelect>
          <Button
            type="button"
            className={PHONE_TARGET}
            disabled={activeContractors.length === 0}
            onClick={() => setFormOpen((v) => !v)}
            data-testid="hr-ctv-payout-add"
          >
            {t('payouts.addButton')}
          </Button>
        </div>
      </div>

      {notice && (
        <div className="mb-4">
          <Notice>
            <div className="flex items-center justify-between gap-2">
              <span>{notice}</span>
              <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={() => setNotice(null)}>
                {common('close')}
              </Button>
            </div>
          </Notice>
        </div>
      )}

      {formOpen && (
        <Card className="mb-6 block p-4" data-testid="hr-ctv-payout-form">
          <h4 className="text-sm font-semibold text-foreground">{t('payouts.formTitle')}</h4>
          <form className="mt-4 grid gap-4 sm:grid-cols-2" onSubmit={handleCreateSubmit}>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-contractor">{t('payouts.contractorLabel')}</Label>
              <NativeSelect
                id="hr-ctv-payout-contractor"
                className={PHONE_SELECT_TARGET}
                value={resolvedContractorId}
                onChange={(e) => setContractorId(e.target.value)}
                data-testid="hr-ctv-payout-contractor-select"
              >
                {activeContractors.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-date">{t('payouts.payoutDateLabel')}</Label>
              <Input
                id="hr-ctv-payout-date"
                type="date"
                className={PHONE_INPUT_TARGET}
                value={payoutDate}
                onChange={(e) => setPayoutDate(e.target.value)}
                data-testid="hr-ctv-payout-date-input"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="hr-ctv-payout-description">{t('payouts.descriptionLabel')}</Label>
              <Input
                id="hr-ctv-payout-description"
                className={PHONE_INPUT_TARGET}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                data-testid="hr-ctv-payout-description-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-gross">{t('payouts.grossLabel')}</Label>
              <Input
                id="hr-ctv-payout-gross"
                inputMode={isGlobalOrg ? 'decimal' : 'numeric'}
                className={PHONE_INPUT_TARGET}
                value={grossAmount}
                onChange={(e) =>
                  setGrossAmount(isGlobalOrg ? sanitizeHrMoneyInput(e.target.value) : e.target.value)
                }
                data-testid="hr-ctv-payout-gross-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-cost-fn">{t('payouts.costFunctionLabel')}</Label>
              <NativeSelect
                id="hr-ctv-payout-cost-fn"
                className={PHONE_SELECT_TARGET}
                value={costFunction}
                onChange={(e) => setCostFunction(e.target.value as HrPayFunction)}
                data-testid="hr-ctv-payout-cost-fn-select"
              >
                {HR_PAY_FUNCTIONS.map((fn) => (
                  <NativeSelectOption key={fn} value={fn}>
                    {t(`payouts.costFunctions.${fn}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-method">{t('payouts.paymentMethodLabel')}</Label>
              <NativeSelect
                id="hr-ctv-payout-method"
                className={PHONE_SELECT_TARGET}
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as HrContractorPayoutPaymentMethod)}
                data-testid="hr-ctv-payout-method-select"
              >
                {HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS.map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {t(`payouts.paymentMethods.${m}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-payout-notes">{t('notes')}</Label>
              <Input
                id="hr-ctv-payout-notes"
                className={PHONE_INPUT_TARGET}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            {previewLoadingUnfiltered && (
              <div
                role="status"
                className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground sm:col-span-2"
                data-testid="hr-ctv-payout-preview-loading"
              >
                {t('payouts.previewLoadingUnfiltered')}
              </div>
            )}

            {previewUnfilteredError && (
              <div className="sm:col-span-2" data-testid="hr-ctv-payout-preview-error">
                <ErrorText>{errorMessage(previewUnfilteredError)}</ErrorText>
              </div>
            )}

            {livePreview && (
              <div
                className="rounded-lg border border-border bg-muted/30 p-3 text-xs sm:col-span-2"
                data-testid="hr-ctv-payout-live-preview"
              >
                <div className="font-semibold text-foreground">
                  {isGlobalOrg ? t('payouts.globalPreviewTitle') : t('payouts.previewTitle')}
                </div>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  <div>
                    <span className="text-muted-foreground">{t('payouts.pitRateLabel')}: </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {money(livePreview.pitRate).times(100).toFixed(0)}%
                    </span>
                    {livePreview.exemptionCommitmentId && (
                      <Badge className="ml-2" variant="success">
                        08/CK-TNCN
                      </Badge>
                    )}
                  </div>
                  <div>
                    <span className="text-muted-foreground">{t('payouts.pitAmountLabel')}: </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {f.money(livePreview.pitAmount)}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">{t('payouts.netAmountLabel')}: </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {f.money(livePreview.netAmount)}
                    </span>
                  </div>
                </div>
                {livePreview.splitPaymentWarning && (
                  <p
                    className="mt-2 rounded border border-warning/40 bg-warning/10 p-2 text-warning"
                    data-testid="hr-ctv-payout-split-warning-preview"
                  >
                    {t('payouts.splitWarningHint', {
                      cumulative: f.money(livePreview.monthlyCumulativeGross),
                    })}
                  </p>
                )}
              </div>
            )}

            {formValidationError && (
              <div className="sm:col-span-2">
                <ErrorText>{formValidationError}</ErrorText>
              </div>
            )}
            {createM.error && (
              <div className="sm:col-span-2">
                <ErrorText>{errorMessage(createM.error)}</ErrorText>
              </div>
            )}
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={createM.isPending}
                data-testid="hr-ctv-payout-save"
              >
                {createM.isPending ? t('saving') : t('payouts.saveButton')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setFormOpen(false)}
              >
                {t('cancelButton')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {stepUpApproveId && (
        <div className="mb-4" data-testid="hr-ctv-payout-approve-stepup">
          <StepUpPrompt
            action={t('payouts.approveStepUp')}
            onVerified={() => approveM.mutate(stepUpApproveId)}
            onCancel={() => {
              setStepUpApproveId(null);
              approveM.reset();
            }}
          />
        </div>
      )}

      {approveM.error && !isStepUpRequired(approveM.error) && (
        <div className="mb-4">
          <ErrorText>{errorMessage(approveM.error)}</ErrorText>
        </div>
      )}
      {markPaidM.error && (
        <div className="mb-4">
          <ErrorText>{errorMessage(markPaidM.error)}</ErrorText>
        </div>
      )}
      {voidM.error && (
        <div className="mb-4">
          <ErrorText>{errorMessage(voidM.error)}</ErrorText>
        </div>
      )}

      {vietqrPayoutId && (
        <Card className="mb-6 block p-4" data-testid="hr-ctv-vietqr-drawer">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-foreground">{t('payouts.vietqrTitle')}</h4>
              <p className="mt-1 text-xs text-muted-foreground">{t('payouts.vietqrHint')}</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              onClick={closeVietQr}
              data-testid="hr-ctv-vietqr-close"
            >
              {common('close')}
            </Button>
          </div>

          {vietqrM.error &&
            (isStepUpRequired(vietqrM.error) ? (
              <div className="mt-3" data-testid="hr-ctv-vietqr-stepup">
                <StepUpPrompt
                  action={t('payouts.vietqrStepUp')}
                  onVerified={() => vietqrM.mutate(vietqrPayoutId)}
                  onCancel={closeVietQr}
                />
              </div>
            ) : (
              <div className="mt-3">
                <ErrorText>{errorMessage(vietqrM.error)}</ErrorText>
              </div>
            ))}

          {activeVietQr && (
            <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_auto]" data-testid="hr-ctv-vietqr-body">
              <div className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">{activeVietQr.displayName}</span>
                  <Badge variant={VIETQR_STATUS_VARIANT[activeVietQr.status]}>
                    {t(`payouts.vietqrStatus.${activeVietQr.status}`)}
                  </Badge>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('bankCode')}: </span>
                  <span className="font-medium text-foreground">
                    {activeVietQr.bankShortName ?? activeVietQr.bankCode ?? t('missingField')}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('payouts.netAmountLabel')}: </span>
                  <span className="font-semibold tabular-nums text-foreground">
                    {f.money(activeVietQr.amount, 'VND')}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('payouts.vietqrMemoLabel')}: </span>
                  <span className="font-mono font-semibold text-foreground" data-testid="hr-ctv-vietqr-memo">
                    {activeVietQr.memo}
                  </span>
                </div>
                {activeVietQr.maskedAccount && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground">{t('bankAccountLabel')}: </span>
                    <span className="font-mono font-medium text-foreground" data-testid="hr-ctv-vietqr-acct">
                      {vietqrRevealAccount && activeVietQr.accountNumber
                        ? activeVietQr.accountNumber
                        : activeVietQr.maskedAccount}
                    </span>
                    {activeVietQr.accountNumber && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={`${PHONE_TARGET} h-auto px-2 py-1 text-xs`}
                        onClick={() => setVietqrRevealAccount((v) => !v)}
                        data-testid="hr-ctv-vietqr-reveal"
                      >
                        {vietqrRevealAccount ? t('hideSensitive') : t('payouts.showAccount')}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {qrSvg?.ok ? (
                <div className="flex justify-center">
                  <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                    <svg
                      viewBox={qrSvg.viewBox}
                      className="h-36 w-36"
                      role="img"
                      aria-label={t('payouts.vietqrTitle')}
                      shapeRendering="crispEdges"
                      data-testid="hr-ctv-vietqr-svg"
                    >
                      <path d={qrSvg.d} fill="currentColor" />
                    </svg>
                  </div>
                </div>
              ) : (
                <p
                  className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground"
                  data-testid="hr-ctv-vietqr-fallback"
                >
                  {t(`payouts.vietqrStatus.${activeVietQr.status}`)}
                </p>
              )}
            </div>
          )}
        </Card>
      )}

      {!initialPayoutsOverride && payoutsQ.isPending ? (
        <TableSkeleton columns={7} />
      ) : !initialPayoutsOverride && payoutsQ.error ? (
        <ErrorText>{errorMessage(payoutsQ.error)}</ErrorText>
      ) : payouts.length === 0 ? (
        <Empty
          title={t('payouts.emptyTitle')}
          hint={isGlobalOrg ? t('payouts.globalEmptyHint') : t('payouts.emptyHint')}
        />
      ) : (
        <DataTable
          head={[
            t('displayName'),
            t('payouts.descriptionLabel'),
            t('payouts.grossLabel'),
            t('payouts.pitAmountLabel'),
            t('payouts.netAmountLabel'),
            t('filterStatus'),
            '',
          ]}
          stacked
        >
          {payouts.map((p) => (
            <TableRow key={p.id} data-testid={`hr-ctv-payout-row-${p.id}`}>
              <TableCell className="font-medium text-foreground">
                <div>{p.contractorName}</div>
                <div className="text-xs text-muted-foreground">
                  {f.date(p.payoutDate)} · {t(`payouts.costFunctions.${p.costFunction}`)}
                </div>
              </TableCell>
              <TableCell data-label={t('payouts.descriptionLabel')}>
                <div className="text-sm text-foreground">{p.description}</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {p.exemptionCommitmentId && (
                    <Badge variant="success" data-testid={`hr-ctv-payout-exempt-${p.id}`}>
                      08/CK-TNCN
                    </Badge>
                  )}
                  {p.splitPaymentWarning && (
                    <Badge variant="warning" data-testid={`hr-ctv-payout-split-badge-${p.id}`}>
                      {t('payouts.splitWarningBadge')}
                    </Badge>
                  )}
                  {p.financeProposalId && (
                    <Badge variant="outline" data-testid={`hr-ctv-payout-proposal-badge-${p.id}`}>
                      {t('payouts.postedBadge')}
                    </Badge>
                  )}
                </div>
              </TableCell>
              <TableCell className="tabular-nums" data-label={t('payouts.grossLabel')}>
                {f.money(p.grossAmount, p.currency)}
              </TableCell>
              <TableCell className="tabular-nums" data-label={t('payouts.pitAmountLabel')}>
                <div>{f.money(p.pitAmount, p.currency)}</div>
                <div className="text-xs text-muted-foreground">
                  {money(p.pitRate).times(100).toFixed(0)}%
                </div>
              </TableCell>
              <TableCell className="font-semibold tabular-nums" data-label={t('payouts.netAmountLabel')}>
                {f.money(p.netAmount, p.currency)}
              </TableCell>
              <TableCell data-label={t('filterStatus')}>
                <Badge variant={PAYOUT_STATUS_VARIANT[p.status]} data-testid={`hr-ctv-payout-status-${p.id}`}>
                  {t(`payouts.status.${p.status}`)}
                </Badge>
                {p.paidOn && (
                  <div className="mt-1 text-xs text-muted-foreground">{f.date(p.paidOn)}</div>
                )}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex flex-wrap justify-end gap-1.5">
                  {p.status === 'draft' && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={approveM.isPending && approveM.variables === p.id}
                        onClick={() => approveM.mutate(p.id)}
                        data-testid={`hr-ctv-payout-approve-${p.id}`}
                      >
                        {t('payouts.approveButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={voidM.isPending && voidM.variables === p.id}
                        onClick={() => voidM.mutate(p.id)}
                        data-testid={`hr-ctv-payout-void-${p.id}`}
                      >
                        {t('payouts.voidButton')}
                      </Button>
                    </>
                  )}
                  {(p.status === 'approved' || p.status === 'paid') &&
                    (p.localizationPack ?? (isGlobalOrg ? 'global' : 'vn')) === 'vn' &&
                    (p.currency ?? orgCurrency).toUpperCase() === 'VND' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      onClick={() => openVietQr(p.id)}
                      data-testid={`hr-ctv-payout-vietqr-${p.id}`}
                    >
                      VietQR
                    </Button>
                  )}
                  {p.status === 'approved' && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={markPaidM.isPending && markPaidM.variables?.id === p.id}
                        onClick={() => markPaidM.mutate(p)}
                        data-testid={`hr-ctv-payout-mark-paid-${p.id}`}
                      >
                        {t('payouts.markPaidButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={voidM.isPending && voidM.variables === p.id}
                        onClick={() => voidM.mutate(p.id)}
                        data-testid={`hr-ctv-payout-void-${p.id}`}
                      >
                        {t('payouts.voidButton')}
                      </Button>
                    </>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      <Card className="mt-6 block p-4" data-testid="hr-ctv-posting-card">
        <h4 className="text-sm font-semibold text-foreground">{t('payouts.postingTitle')}</h4>
        <p className="mt-1 text-xs text-muted-foreground">{t('payouts.postingHint')}</p>
        <CollapsibleAlertBar
          tone="info"
          title={t('payouts.postingRegulatoryNoteTitle')}
          className="mt-2"
          data-testid="hr-ctv-posting-regulatory-note"
        >
          <p className="text-xs text-muted-foreground">{t('payouts.postingRegulatoryNote')}</p>
        </CollapsibleAlertBar>
        <div className="mt-4 grid gap-3 sm:grid-cols-4">
          {entities.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="hr-ctv-posting-entity">{t('legalEntity')}</Label>
              <NativeSelect
                id="hr-ctv-posting-entity"
                className={PHONE_SELECT_TARGET}
                value={resolvedPostingEntityId}
                onChange={(e) => setPostingEntityId(e.target.value)}
              >
                {entities.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="hr-ctv-posting-month">{t('payouts.postingMonthLabel')}</Label>
            <Input
              id="hr-ctv-posting-month"
              type="month"
              className={PHONE_INPUT_TARGET}
              value={postingMonth}
              onChange={(e) => setPostingMonth(e.target.value)}
              data-testid="hr-ctv-posting-month-input"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-ctv-posting-fn">{t('payouts.costFunctionLabel')}</Label>
            <NativeSelect
              id="hr-ctv-posting-fn"
              className={PHONE_SELECT_TARGET}
              value={postingFunction}
              onChange={(e) => setPostingFunction(e.target.value as '' | HrPayFunction)}
              data-testid="hr-ctv-posting-fn-select"
            >
              <NativeSelectOption value="">{t('payouts.costFunctionPerPayout')}</NativeSelectOption>
              {HR_PAY_FUNCTIONS.map((fn) => (
                <NativeSelectOption key={fn} value={fn}>
                  {t(`payouts.costFunctions.${fn}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-ctv-posting-payable">{t('payouts.payableAccountLabel')}</Label>
            <NativeSelect
              id="hr-ctv-posting-payable"
              className={PHONE_SELECT_TARGET}
              value={postingPayable}
              onChange={(e) => setPostingPayable(e.target.value as HrContractorPostingPayable)}
              data-testid="hr-ctv-posting-payable-select"
            >
              {HR_CONTRACTOR_POSTING_PAYABLES.map((acc) => (
                <NativeSelectOption key={acc} value={acc}>
                  {t(`payouts.payables.${acc}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex items-end">
            <Button
              type="button"
              className={PHONE_TARGET}
              loading={postingM.isPending}
              disabled={!/^\d{4}-(0[1-9]|1[0-2])$/.test(postingMonth)}
              onClick={() => postingM.mutate()}
              data-testid="hr-ctv-posting-submit"
            >
              {t('payouts.postingSubmitButton')}
            </Button>
          </div>
        </div>
        {postingM.error && (
          <div className="mt-3">
            <ErrorText>{errorMessage(postingM.error)}</ErrorText>
          </div>
        )}
        {postingResult && (
          <div
            className="mt-4 rounded-lg border border-border bg-muted/30 p-3 text-xs"
            data-testid="hr-ctv-posting-result"
          >
            <div className="flex flex-wrap items-center gap-2 font-semibold text-foreground">
              <span>{t('payouts.postingProposalCreated', { count: String(postingResult.payoutCount) })}</span>
              <Badge variant="outline">{postingResult.regime.toUpperCase()}</Badge>
              <CodeText className="text-muted-foreground">{postingResult.payableAccount}</CodeText>
            </div>
            <div className="mt-2 space-y-1">
              {postingResult.lines.map((line, idx) => (
                <div key={`${line.account}-${idx}`} className="flex justify-between gap-4">
                  <CodeText>{line.account}</CodeText>
                  <MoneyText>
                    {line.debit !== '0'
                      ? `${t('payouts.debitShort')}: ${f.money(line.debit, postingResult.currency)}`
                      : `${t('payouts.creditShort')}: ${f.money(line.credit, postingResult.currency)}`}
                  </MoneyText>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}
