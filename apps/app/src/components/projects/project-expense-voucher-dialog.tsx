// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 2 (#10298): Lazy-mounted Project Expense -> Finance Voucher Proposal Dialog.
// Enforces strict lazy mount (zero Finance queries when closed or Finance OFF), decimal.js FX conversion,
// TT133 account validation (expense !== cash/credit, 331 requires supplier), and org/cache-epoch guards.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_EXPENSE_CASH_VOUCHER_TYPES,
  PROJECT_EXPENSE_VOUCHER_MODES,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectExpense,
  type ProjectExpenseCashVoucherType,
  type ProjectExpenseProposeFinanceVoucherResult,
  type ProjectExpenseVoucherMode,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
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
import { accountLabel, pickableAccounts, type ChartAccount } from '../../lib/accounts.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { parseExchangeRate } from '../../lib/exchange-rate.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker, formatDecimalMoney } from '../../lib/projects-time.ts';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { ErrorText, focusFirstInvalid } from '../ui.tsx';

const VOUCHER_VND_MAX_DIGITS = 15;
const VOUCHER_DESCRIPTION_MAX = 300;
const VOUCHER_PERSON_NAME_MAX = 200;

const FALLBACK_CASH_ACCOUNTS: readonly ChartAccount[] = [
  { code: '1121', name: 'Tiền Việt Nam (Ngân hàng)', parentCode: '112', rootCode: '112', active: true, custom: false },
  { code: '1111', name: 'Tiền Việt Nam (Quỹ)', parentCode: '111', rootCode: '111', active: true, custom: false },
];

const FALLBACK_EXPENSE_ACCOUNTS: readonly ChartAccount[] = [
  { code: '6422', name: 'Chi phí quản lý doanh nghiệp', parentCode: '642', rootCode: '642', active: true, custom: false },
  { code: '6421', name: 'Chi phí bán hàng', parentCode: '642', rootCode: '642', active: true, custom: false },
  { code: '154', name: 'Chi phí sản xuất, kinh doanh dở dang', parentCode: null, rootCode: '154', active: true, custom: false },
];

const FALLBACK_CREDIT_ACCOUNTS: readonly ChartAccount[] = [
  { code: '3388', name: 'Phải trả, phải nộp khác', parentCode: '338', rootCode: '338', active: true, custom: false },
  { code: '331', name: 'Phải trả cho người bán', parentCode: null, rootCode: '331', active: true, custom: false },
];

export type ExpenseVndPreviewErrorKey = 'rateRequiredError' | 'rateInvalidError' | 'vndOutOfRangeError';

export type ExpenseVndPreviewResult =
  | { ok: true; vndAmount: string; parsedRate: string | null }
  | { ok: false; errorKey: ExpenseVndPreviewErrorKey };

export function computeExpenseVndPreview(
  amount: string,
  currency: ProjectBudgetCurrency,
  rawExchangeRate: string,
): ExpenseVndPreviewResult {
  let amountDec: ReturnType<typeof money>;
  try {
    amountDec = money(amount);
  } catch {
    return { ok: false, errorKey: 'vndOutOfRangeError' };
  }
  if (amountDec.lessThanOrEqualTo(0)) {
    return { ok: false, errorKey: 'vndOutOfRangeError' };
  }

  if (currency === 'VND') {
    const rounded = amountDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const vndAmount = rounded.toFixed(0);
    if (rounded.lessThanOrEqualTo(0) || vndAmount.length > VOUCHER_VND_MAX_DIGITS) {
      return { ok: false, errorKey: 'vndOutOfRangeError' };
    }
    return { ok: true, vndAmount, parsedRate: null };
  }

  const trimmedRate = rawExchangeRate.trim();
  if (trimmedRate === '') {
    return { ok: false, errorKey: 'rateRequiredError' };
  }
  const parsedRate = parseExchangeRate(trimmedRate);
  if (parsedRate === null) {
    return { ok: false, errorKey: 'rateInvalidError' };
  }
  let converted: ReturnType<typeof money>;
  try {
    converted = amountDec.mul(money(parsedRate)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  } catch {
    return { ok: false, errorKey: 'rateInvalidError' };
  }
  const vndAmount = converted.toFixed(0);
  if (converted.lessThanOrEqualTo(0) || vndAmount.length > VOUCHER_VND_MAX_DIGITS) {
    return { ok: false, errorKey: 'vndOutOfRangeError' };
  }
  return { ok: true, vndAmount, parsedRate };
}

export interface ProjectExpenseVoucherDraft {
  mode: ProjectExpenseVoucherMode;
  voucherType: ProjectExpenseCashVoucherType;
  cashAccount: string;
  expenseAccount: string;
  creditAccount: string;
  partyId: string;
  supplierPartyId: string;
  personName: string;
  voucherDate: string;
  description: string;
  exchangeRate: string;
  legalEntityId: string;
}

export type ProjectExpenseVoucherValidationError =
  | ExpenseVndPreviewErrorKey
  | 'voucherDateInvalidError'
  | 'voucherDescriptionRequiredError'
  | 'voucherAccountRequiredError'
  | 'voucherSameAccountError'
  | 'voucherSupplierRequiredError';

export function initialVoucherDraft(expense: ProjectExpense, projectName?: string | undefined): ProjectExpenseVoucherDraft {
  const vendorPart = expense.vendorName ? ` (${expense.vendorName})` : '';
  const defaultDesc = projectName
    ? `Chi phí dự án ${projectName}: ${expense.title}${vendorPart}`
    : `${expense.title}${vendorPart}`;
  return {
    mode: 'cash_voucher',
    voucherType: 'bank_debit',
    cashAccount: '1121',
    expenseAccount: '6422',
    creditAccount: '3388',
    partyId: '',
    supplierPartyId: '',
    personName: expense.vendorName ?? '',
    voucherDate: expense.incurredOn,
    description: defaultDesc.slice(0, VOUCHER_DESCRIPTION_MAX),
    exchangeRate: '',
    legalEntityId: '',
  };
}

export function validateVoucherDraft(
  draft: ProjectExpenseVoucherDraft,
  currency: ProjectBudgetCurrency,
  amount: string,
): ProjectExpenseVoucherValidationError | null {
  if (!isCalendarDate(draft.voucherDate.trim())) {
    return 'voucherDateInvalidError';
  }
  if (draft.description.trim().length === 0) {
    return 'voucherDescriptionRequiredError';
  }
  const expAcct = draft.expenseAccount.trim();
  if (draft.mode === 'cash_voucher') {
    const cashAcct = draft.cashAccount.trim();
    if (expAcct === '' || cashAcct === '') return 'voucherAccountRequiredError';
    if (expAcct === cashAcct) return 'voucherSameAccountError';
  } else {
    const creditAcct = draft.creditAccount.trim();
    if (expAcct === '' || creditAcct === '') return 'voucherAccountRequiredError';
    if (expAcct === creditAcct) return 'voucherSameAccountError';
    if (creditAcct.startsWith('331') && draft.supplierPartyId.trim() === '') {
      return 'voucherSupplierRequiredError';
    }
  }
  const preview = computeExpenseVndPreview(amount, currency, draft.exchangeRate);
  if (!preview.ok) {
    return preview.errorKey;
  }
  return null;
}

export interface ProjectExpenseVoucherDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  projectName?: string | undefined;
  expense: ProjectExpense | null;
  financeEnabled: boolean;
  onProposed?: (() => void) | undefined;
}

function ProjectExpenseVoucherDialogContent({
  onOpenChange,
  slug,
  projectId,
  projectName,
  expense,
  onProposed,
}: Omit<ProjectExpenseVoucherDialogProps, 'open' | 'expense' | 'financeEnabled'> & {
  expense: ProjectExpense;
}) {
  const t = useTranslations('projects.expenses');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const mountedRef = useRef(true);
  const idempotencyTrackerRef = useRef(createTimeEntryIdempotencyTracker());

  const [draft, setDraft] = useState<ProjectExpenseVoucherDraft>(() => initialVoucherDraft(expense, projectName));
  const [validationError, setValidationError] = useState<{
    key: ProjectExpenseVoucherValidationError;
    seq: number;
  } | null>(null);
  const [submitted, setSubmitted] = useState<ProjectExpenseProposeFinanceVoucherResult | null>(null);
  const validationSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    idempotencyTrackerRef.current.rotate();
    setDraft(initialVoucherDraft(expense, projectName));
    setValidationError(null);
    setSubmitted(null);
  }, [projectId, expense, projectName]);

  useEffect(() => {
    if (validationError) {
      focusFirstInvalid(formRef.current);
    }
  }, [validationError]);

  const accountsQuery = useQuery({
    ...orpc.accounts.list.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });

  const entitiesQuery = useQuery({
    ...orpc.bookEntities.list.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });

  const proposeMutation = useMutation(orpc.projects.expenses.proposeFinanceVoucher.mutationOptions());

  const allAccounts: readonly ChartAccount[] = accountsQuery.data ?? [];
  const cashAccountChoices = useMemo(() => {
    if (allAccounts.length === 0) return pickableAccounts(FALLBACK_CASH_ACCOUNTS, draft.cashAccount);
    const filtered = pickableAccounts(allAccounts, draft.cashAccount).filter(
      (a) => a.code.startsWith('111') || a.code.startsWith('112') || a.code === draft.cashAccount,
    );
    return filtered.length > 0 ? filtered : pickableAccounts(FALLBACK_CASH_ACCOUNTS, draft.cashAccount);
  }, [allAccounts, draft.cashAccount]);

  const expenseAccountChoices = useMemo(() => {
    if (allAccounts.length === 0) return pickableAccounts(FALLBACK_EXPENSE_ACCOUNTS, draft.expenseAccount);
    const filtered = pickableAccounts(allAccounts, draft.expenseAccount).filter(
      (a) => (!a.code.startsWith('111') && !a.code.startsWith('112')) || a.code === draft.expenseAccount,
    );
    return filtered.length > 0 ? filtered : pickableAccounts(FALLBACK_EXPENSE_ACCOUNTS, draft.expenseAccount);
  }, [allAccounts, draft.expenseAccount]);

  const creditAccountChoices = useMemo(() => {
    if (allAccounts.length === 0) return pickableAccounts(FALLBACK_CREDIT_ACCOUNTS, draft.creditAccount);
    const filtered = pickableAccounts(allAccounts, draft.creditAccount);
    return filtered.length > 0 ? filtered : pickableAccounts(FALLBACK_CREDIT_ACCOUNTS, draft.creditAccount);
  }, [allAccounts, draft.creditAccount]);

  const entities = entitiesQuery.data ?? [];
  const isForeignCurrency = expense.currency !== 'VND';
  const vndPreview = useMemo(
    () => computeExpenseVndPreview(expense.amount, expense.currency, draft.exchangeRate),
    [expense.amount, expense.currency, draft.exchangeRate],
  );
  const supplierRequired = draft.mode === 'journal_voucher' && draft.creditAccount.trim().startsWith('331');

  const updateDraft = (updater: (prev: ProjectExpenseVoucherDraft) => ProjectExpenseVoucherDraft) => {
    idempotencyTrackerRef.current.rotate();
    setValidationError(null);
    setDraft(updater);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (proposeMutation.isPending || hasInvalidDate(event.currentTarget)) return;

    const err = validateVoucherDraft(draft, expense.currency, expense.amount);
    if (err) {
      setValidationError({ key: err, seq: ++validationSeqRef.current });
      return;
    }

    const preview = computeExpenseVndPreview(expense.amount, expense.currency, draft.exchangeRate);
    if (!preview.ok) {
      setValidationError({ key: preview.errorKey, seq: ++validationSeqRef.current });
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    const basePayload = {
      projectId,
      expenseId: expense.id,
      mode: draft.mode,
      expenseAccount: draft.expenseAccount.trim(),
      voucherDate: draft.voucherDate.trim(),
      description: draft.description.trim(),
      ...(isForeignCurrency && preview.parsedRate !== null ? { exchangeRate: preview.parsedRate } : {}),
      ...(draft.legalEntityId !== '' ? { legalEntityId: draft.legalEntityId } : {}),
      idempotencyKey: idempotencyTrackerRef.current.current(),
    };

    const payload =
      draft.mode === 'cash_voucher'
        ? {
            ...basePayload,
            voucherType: draft.voucherType,
            cashAccount: draft.cashAccount.trim(),
            partyId: draft.partyId !== '' ? draft.partyId : null,
            personName: draft.personName.trim() !== '' ? draft.personName.trim() : null,
          }
        : {
            ...basePayload,
            creditAccount: draft.creditAccount.trim(),
            supplierPartyId: draft.supplierPartyId !== '' ? draft.supplierPartyId : null,
          };

    proposeMutation.mutate(payload, {
      onSuccess: (res) => {
        if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) {
          if (mountedRef.current) onOpenChange(false);
          return;
        }
        idempotencyTrackerRef.current.rotate();
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
        void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
        void queryClient.invalidateQueries({ queryKey: orpc.inbox.key() });
        onProposed?.();
        if (mountedRef.current) {
          setSubmitted(res);
        }
      },
    });
  };

  const errId = `${idPrefix}-voucher-error`;
  const errKey = validationError?.key ?? null;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        data-testid="project-expense-voucher-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('voucherDialogTitle')}</DialogTitle>
          <DialogDescription>{t('voucherDialogDesc')}</DialogDescription>
        </DialogHeader>

        {submitted ? (
          <div className="space-y-4" data-testid="expense-voucher-success">
            <Alert className="border-success/40 bg-success/10">
              <AlertDescription className="space-y-1 text-xs text-foreground">
                <p className="font-medium">{t('voucherSuccessTitle')}</p>
                <p className="tabular-nums">
                  {t('voucherSuccessAmount', {
                    amount: formatDecimalMoney(submitted.vndAmount, locale),
                  })}
                </p>
              </AlertDescription>
            </Alert>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
              {slug && (
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: submitted.proposalId }}
                  className={buttonVariants({ variant: 'default', className: 'min-h-11' })}
                  data-testid="expense-voucher-inbox-link"
                >
                  {t('openInboxProposalLink')}
                </Link>
              )}
            </DialogFooter>
          </div>
        ) : (
          <form ref={formRef} noValidate onSubmit={handleSubmit} className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <div className="col-span-2">
                <dt className="text-subtle-foreground">{t('titleLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">{expense.title}</dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('voucherOriginalAmountLabel')}</dt>
                <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                  {formatDecimalMoney(expense.amount, locale)} {expense.currency}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('dateLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">{expense.incurredOn}</dd>
              </div>
            </dl>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-mode`} className="text-xs">
                {t('voucherModeLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-mode`}
                value={draft.mode}
                onChange={(e) => {
                  const nextMode = e.target.value as ProjectExpenseVoucherMode;
                  updateDraft((prev) => ({ ...prev, mode: nextMode }));
                }}
                className="w-full text-xs [&>select]:min-h-11"
                data-testid="expense-voucher-mode-select"
              >
                {PROJECT_EXPENSE_VOUCHER_MODES.map((mode) => (
                  <NativeSelectOption key={mode} value={mode}>
                    {t(`voucherModes.${mode}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {draft.mode === 'cash_voucher' ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-voucher-type`} className="text-xs">
                    {t('voucherTypeLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-voucher-type`}
                    value={draft.voucherType}
                    onChange={(e) => {
                      const nextType = e.target.value as ProjectExpenseCashVoucherType;
                      updateDraft((prev) => ({
                        ...prev,
                        voucherType: nextType,
                        cashAccount:
                          prev.cashAccount === '1111' || prev.cashAccount === '1121'
                            ? nextType === 'cash_payment'
                              ? '1111'
                              : '1121'
                            : prev.cashAccount,
                      }));
                    }}
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-type-select"
                  >
                    {PROJECT_EXPENSE_CASH_VOUCHER_TYPES.map((vt) => (
                      <NativeSelectOption key={vt} value={vt}>
                        {t(`voucherTypes.${vt}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-cash-account`} className="text-xs">
                    {t('voucherCashAccountLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-cash-account`}
                    value={draft.cashAccount}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, cashAccount: e.target.value }))}
                    aria-invalid={errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError' || undefined}
                    aria-describedby={
                      errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError'
                        ? errId
                        : undefined
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-cash-account"
                  >
                    {cashAccountChoices.map((acct) => (
                      <NativeSelectOption key={acct.code} value={acct.code}>
                        {accountLabel(acct)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-expense-account`} className="text-xs">
                    {t('voucherExpenseAccountLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-expense-account`}
                    value={draft.expenseAccount}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, expenseAccount: e.target.value }))}
                    aria-invalid={errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError' || undefined}
                    aria-describedby={
                      errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError'
                        ? errId
                        : undefined
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-expense-account"
                  >
                    {expenseAccountChoices.map((acct) => (
                      <NativeSelectOption key={acct.code} value={acct.code}>
                        {accountLabel(acct)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-party`} className="text-xs">
                    {t('voucherPartyOptionalLabel')}
                  </Label>
                  <PartyCombobox
                    value={draft.partyId}
                    onChange={(partyId) => updateDraft((prev) => ({ ...prev, partyId }))}
                    noneLabel={t('voucherNoParty')}
                    inputProps={{
                      id: `${idPrefix}-party`,
                      className: 'min-h-11 text-xs',
                    }}
                    testId="expense-voucher-party-picker"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-person`} className="text-xs">
                    {t('voucherPersonNameLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-person`}
                    type="text"
                    maxLength={VOUCHER_PERSON_NAME_MAX}
                    value={draft.personName}
                    placeholder={t('voucherPersonNamePlaceholder')}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, personName: e.target.value }))}
                    className="min-h-11 text-xs"
                    data-testid="expense-voucher-person-input"
                  />
                </div>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-jv-expense-account`} className="text-xs">
                    {t('voucherExpenseAccountLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-jv-expense-account`}
                    value={draft.expenseAccount}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, expenseAccount: e.target.value }))}
                    aria-invalid={errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError' || undefined}
                    aria-describedby={
                      errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError'
                        ? errId
                        : undefined
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-expense-account"
                  >
                    {expenseAccountChoices.map((acct) => (
                      <NativeSelectOption key={acct.code} value={acct.code}>
                        {accountLabel(acct)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-credit-account`} className="text-xs">
                    {t('voucherCreditAccountLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-credit-account`}
                    value={draft.creditAccount}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, creditAccount: e.target.value }))}
                    aria-invalid={errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError' || undefined}
                    aria-describedby={
                      errKey === 'voucherSameAccountError' || errKey === 'voucherAccountRequiredError'
                        ? errId
                        : undefined
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-credit-account"
                  >
                    {creditAccountChoices.map((acct) => (
                      <NativeSelectOption key={acct.code} value={acct.code}>
                        {accountLabel(acct)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-supplier`} className="text-xs">
                    {supplierRequired ? t('voucherSupplierRequiredLabel') : t('voucherSupplierOptionalLabel')}
                  </Label>
                  <PartyCombobox
                    value={draft.supplierPartyId}
                    onChange={(supplierPartyId) => updateDraft((prev) => ({ ...prev, supplierPartyId }))}
                    noneLabel={t('voucherNoParty')}
                    inputProps={{
                      id: `${idPrefix}-supplier`,
                      'aria-invalid': errKey === 'voucherSupplierRequiredError' || undefined,
                      'aria-describedby': errKey === 'voucherSupplierRequiredError' ? errId : undefined,
                      className: 'min-h-11 text-xs',
                    }}
                    testId="expense-voucher-supplier-picker"
                  />
                </div>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-voucher-date`} className="text-xs">
                  {t('voucherDateLabel')}
                </Label>
                <DateInput
                  id={`${idPrefix}-voucher-date`}
                  value={draft.voucherDate}
                  inputClassName="min-h-11"
                  aria-invalid={errKey === 'voucherDateInvalidError' || undefined}
                  aria-describedby={errKey === 'voucherDateInvalidError' ? errId : undefined}
                  onChange={(nextDate) => updateDraft((prev) => ({ ...prev, voucherDate: nextDate }))}
                  data-testid="expense-voucher-date-input"
                />
              </div>

              {entities.length > 1 && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-entity`} className="text-xs">
                    {t('legalEntityLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-entity`}
                    value={draft.legalEntityId}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, legalEntityId: e.target.value }))}
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="expense-voucher-entity-select"
                  >
                    <NativeSelectOption value="">{t('legalEntityDefault')}</NativeSelectOption>
                    {entities.map((ent) => (
                      <NativeSelectOption key={ent.id} value={ent.id}>
                        {ent.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-description`} className="text-xs">
                {t('voucherDescriptionLabel')}
              </Label>
              <Input
                id={`${idPrefix}-description`}
                type="text"
                maxLength={VOUCHER_DESCRIPTION_MAX}
                value={draft.description}
                aria-invalid={errKey === 'voucherDescriptionRequiredError' || undefined}
                aria-describedby={errKey === 'voucherDescriptionRequiredError' ? errId : undefined}
                onChange={(e) => updateDraft((prev) => ({ ...prev, description: e.target.value }))}
                className="min-h-11 text-xs"
                data-testid="expense-voucher-description-input"
              />
            </div>

            {isForeignCurrency && (
              <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-fx-rate`} className="text-xs">
                    {t('exchangeRateLabel', { currency: expense.currency })}
                  </Label>
                  <Input
                    id={`${idPrefix}-fx-rate`}
                    type="text"
                    inputMode="decimal"
                    value={draft.exchangeRate}
                    placeholder={t('exchangeRatePlaceholder')}
                    aria-invalid={
                      errKey === 'rateRequiredError' ||
                      errKey === 'rateInvalidError' ||
                      errKey === 'vndOutOfRangeError' ||
                      undefined
                    }
                    aria-describedby={
                      errKey === 'rateRequiredError' ||
                      errKey === 'rateInvalidError' ||
                      errKey === 'vndOutOfRangeError'
                        ? errId
                        : undefined
                    }
                    onChange={(e) => updateDraft((prev) => ({ ...prev, exchangeRate: e.target.value }))}
                    className="min-h-11 bg-background text-xs tabular-nums"
                    data-testid="expense-voucher-fx-input"
                  />
                </div>
                {vndPreview.ok ? (
                  <p className="text-xs font-medium text-foreground tabular-nums" data-testid="expense-voucher-vnd-preview">
                    {t('vndPreviewText', {
                      amount: formatDecimalMoney(vndPreview.vndAmount, locale),
                    })}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('exchangeRateHint')}</p>
                )}
              </div>
            )}

            {errKey && <ErrorText id={errId}>{t(errKey)}</ErrorText>}
            {proposeMutation.error && <ErrorText>{errorMessage(proposeMutation.error)}</ErrorText>}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={proposeMutation.isPending}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={proposeMutation.isPending}
                loading={proposeMutation.isPending}
                data-testid="expense-voucher-submit-btn"
              >
                {proposeMutation.isPending ? t('proposingVoucherBtn') : t('proposeVoucherConfirmBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ProjectExpenseVoucherDialog(props: ProjectExpenseVoucherDialogProps) {
  if (!props.open || !props.expense || !props.financeEnabled) {
    return null;
  }
  return (
    <ProjectExpenseVoucherDialogContent
      onOpenChange={props.onOpenChange}
      slug={props.slug}
      projectId={props.projectId}
      projectName={props.projectName}
      expense={props.expense}
      onProposed={props.onProposed}
    />
  );
}
