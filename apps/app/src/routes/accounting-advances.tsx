// SPDX-License-Identifier: AGPL-3.0-only
// Standalone TK 141 Employee Advances & Multi-line Expense Claims workspace (/$slug/accounting/advances; #10103, Wave 5C-B2; Refs #10099).
// - Zero ludy_hr dependency: employee/founder parties come from ludy_kernel.party.
// - Works 100% with AI off; deterministic Ly risk flags (5M VND non-cash VAT gate, missing VAT invoice, overdue 141 advances)
//   render strictly via <CoworkerAttribution coworker="finance"> / <ProposalSurface> with zero coworker chat UI (#1210).
// - All ledger postings flow through R3 proposals (inbox.request -> human approval in Finance Inbox).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useTranslations } from 'use-intl';
import {
  ADVANCE_REFUND_COMMAND,
  EMPLOYEE_ADVANCE_LINE_MAX,
  EMPLOYEE_ADVANCE_LIST_MAX,
  EXPENSE_RECEIPT_TYPES,
  MAX_UPLOAD_BYTES,
  cashRootOf,
  isCalendarDate,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type AccountingRegime,
  type EmployeeAdvanceStatusContract,
  type EmployeeAdvanceView,
  type ExpenseClaimDeltaModeContract,
  type ExpenseClaimKindContract,
  type ExpenseClaimLinePaymentMethodContract,
  type ExpenseClaimStatusContract,
  type ExpenseClaimView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  DataTable,
  Empty,
  ErrorText,
  LoadError,
  Notice,
  PageCanvas,
  PageHeader,
  TableSkeleton,
  focusFirstInvalid,
} from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import {
  ADVANCE_AGING_FILTERS,
  ADVANCE_STATUS_ORDER,
  ADVANCE_STATUS_VARIANT,
  CLAIM_STATUS_ORDER,
  CLAIM_STATUS_VARIANT,
  advancesCsvFilename,
  buildAdvancesCsv,
  buildExpenseClaimsCsv,
  claimsCsvFilename,
  collectWorkspaceLyFlags,
  computeAdvanceDaysOpen,
  computeAdvancesKpis,
  computeClaimDeltaPreview,
  downloadAdvancesCsv,
  evaluateDraftClaimLines,
  filterAdvancesByAging,
  filterEligibleClaimPurchaseDocs,
  formatClaimAmountForInput,
  formatRefundDefaultAmount,
  isAdvanceOverdue30d,
  isCashOrBankPayoutAccount,
  isClaimExpenseAccount,
  isNonNegativeBookAmount,
  isOpenAdvanceStatus,
  isPositiveBookAmount,
  mergeAdvancesById,
  normalizeRefundAmount,
  previewAdvanceRefundJournalLines,
  resolveDefaultClaimExpenseAccount,
  safeReceiptFileHref,
  summarizeAdvanceAging,
  validateAdvanceRefundInput,
  type AdvanceAgingFilter,
  type AdvanceRefundErrorCode,
  type ClaimPurchaseDocumentOption,
  type DraftExpenseClaimLine,
} from '../lib/accounting-advances.ts';
import { client, errorMessage, fetchFile, getCurrentOrg, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import {
  EMPTY_COST_OBJECT_DRAFT,
  validateCostObjectDraft,
  type CostObjectDraft,
  type CostObjectValidationError,
} from '../lib/costing-project-pnl.ts';
import { CostObjectTagInput, useOptionalActiveProjects } from '../components/finance/cost-object-tag-input.tsx';
import { canEnterVoucher, isVoucherAmount, minorUnitsOf, normalizeAmount, reformatVoucherLineAmount } from '../lib/vouchers.ts';

type WorkspaceTab = 'advances' | 'claims';

interface AccountOption {
  code: string;
  name: string;
}

interface PartyOption {
  id: string;
  name: string;
}

function createEmptyClaimLine(
  defaultDate: string,
  defaultExpenseAccount: string,
  locale?: Locale,
): DraftExpenseClaimLine {
  return {
    localId: crypto.randomUUID(),
    expenseDate: defaultDate,
    description: '',
    expenseAccount: defaultExpenseAccount,
    amountNet: '',
    ...(locale ? { amountNetLocale: locale } : {}),
    vatAmount: '0',
    ...(locale ? { vatAmountLocale: locale } : {}),
    vatDeductible: true,
    paymentMethod: 'bank',
    vendorName: '',
    vendorTaxCode: '',
    invoiceSeries: '',
    invoiceNumber: '',
    invoiceDate: '',
    purchaseDocumentId: '',
    receiptFileId: '',
    receiptFilename: '',
    receiptFromDoc: false,
  };
}

async function openStoredReceiptFile(
  fileId: string,
  filename?: string,
  isStale?: () => boolean,
): Promise<void> {
  if (!safeReceiptFileHref(fileId)) return;
  // Open the blank tab synchronously inside the click gesture before awaiting fetchFile:
  // window.open(url, '_blank', 'noopener,noreferrer') returns null by spec even when a tab opens,
  // which would otherwise trigger both a new tab and a duplicate download.
  const win = window.open('', '_blank');
  if (win) {
    win.opener = null;
  }
  let blob: Blob;
  try {
    blob = await fetchFile(fileId);
  } catch (err) {
    win?.close();
    throw err;
  }
  if (isStale?.()) {
    win?.close();
    return;
  }
  const url = URL.createObjectURL(blob);
  if (win && !win.closed) {
    win.location.href = url;
  } else {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename || `receipt-${fileId.slice(0, 8)}`;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.parentNode?.removeChild(anchor);
    }
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function AdvancesLyFlagsPanel({
  advances,
  claims,
  isGlobalOrg = false,
}: {
  advances: readonly EmployeeAdvanceView[];
  claims: readonly ExpenseClaimView[];
  isGlobalOrg?: boolean | undefined;
}) {
  const t = useTranslations('accountingAdvances');
  const summary = useMemo(
    () => collectWorkspaceLyFlags(advances, claims, { isGlobalPack: isGlobalOrg }),
    [advances, claims, isGlobalOrg],
  );
  if (summary.totalFlaggedCount === 0) return null;

  return (
    <ProposalSurface
      as="section"
      proposed={false}
      className="mb-6 space-y-2.5"
      aria-label={t('flags.panelAria')}
      data-testid="advances-ly-flags-panel"
    >
      <CoworkerAttribution
        coworker="finance"
        badgeLabel={t('flags.badge')}
        badgeVariant="secondary"
        source={isGlobalOrg ? t('intl.flags.deterministicSource') : t('flags.deterministicSource')}
      />
      <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
        {summary.overdueAdvancesCount > 0 && (
          <li data-testid="ly-flag-overdue-141">
            {t(isGlobalOrg ? 'intl.flags.overdueSummary' : 'flags.overdueSummary', {
              count: String(summary.overdueAdvancesCount),
              days: String(summary.maxDaysOverdue),
            })}
          </li>
        )}
        {!isGlobalOrg && summary.nonCashVatRiskClaimsCount > 0 && (
          <li data-testid="ly-flag-non-cash-5m">
            {t('flags.nonCashVatRiskSummary', { count: String(summary.nonCashVatRiskClaimsCount) })}
          </li>
        )}
        {summary.missingInvoiceClaimsCount > 0 && (
          <li data-testid="ly-flag-missing-invoice">
            {t('flags.missingVatInvoiceSummary', { count: String(summary.missingInvoiceClaimsCount) })}
          </li>
        )}
      </ul>
    </ProposalSurface>
  );
}

export function NewAdvanceSheet({
  open,
  onOpenChange,
  parties,
  cashBankAccounts,
  accountsLoading = false,
  regime,
  bookCurrency: bookCurrencyProp,
  isGlobalOrg = false,
  legalEntityId,
  defaultDate,
  onDateChange,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  parties: readonly PartyOption[];
  cashBankAccounts: readonly AccountOption[];
  accountsLoading?: boolean | undefined;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  legalEntityId?: string | undefined;
  defaultDate: string;
  onDateChange?: ((date: string) => void) | undefined;
  onCompleted: (message: string) => void;
}) {
  const t = useTranslations('accountingAdvances');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale: Locale = rawLocale === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const bookCurrency = bookCurrencyProp ?? orgCurrency;
  const minorUnits = minorUnitsOf(bookCurrency);
  const fieldPrefix = useId();

  const fallbackPayout =
    regime !== undefined && isInternationalRegime(regime) ? cashRootOf('cash_receipt', regime) : '1111';
  const defaultPayout = cashBankAccounts[0]?.code ?? fallbackPayout;
  const [partyId, setPartyId] = useState('');
  const [advanceDate, setAdvanceDate] = useState(defaultDate);
  const [dueDate, setDueDate] = useState('');
  const [amountState, setAmountState] = useState<{ amount: string; amountLocale: Locale }>({
    amount: '',
    amountLocale: locale,
  });
  const [payoutAccount, setPayoutAccount] = useState(defaultPayout);
  const [purpose, setPurpose] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittingMode, setSubmittingMode] = useState<'draft' | 'approve' | null>(null);
  const wasOpenRef = useRef(false);
  const formRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setPartyId('');
    setAdvanceDate(defaultDate);
    onDateChange?.(defaultDate);
    setDueDate('');
    setAmountState({ amount: '', amountLocale: locale });
    setPayoutAccount(cashBankAccounts[0]?.code ?? fallbackPayout);
    setPurpose('');
    setFieldErrors({});
    setSubmitError(null);
    setSubmittingMode(null);
  }, [open, defaultDate, cashBankAccounts, fallbackPayout, locale, onDateChange]);

  useEffect(() => {
    if (!open) return;
    setAmountState((current) => {
      if (current.amountLocale === locale) return current;
      const next = reformatVoucherLineAmount(current.amount, current.amountLocale, locale, bookCurrency);
      return next.amount === current.amount && next.amountLocale === current.amountLocale ? current : next;
    });
  }, [open, locale, bookCurrency]);

  useEffect(() => {
    if (!open || accountsLoading || cashBankAccounts.length === 0 || (isGlobalOrg && regime === undefined)) return;
    if (!cashBankAccounts.some((acc) => acc.code === payoutAccount)) {
      setPayoutAccount(cashBankAccounts[0]!.code);
    }
  }, [open, accountsLoading, cashBankAccounts, payoutAccount, isGlobalOrg, regime]);

  const validate = (): boolean => {
    const errors: Record<string, string> = {};
    if (!partyId) errors.partyId = t('validation.employeeRequired');
    if (!advanceDate) errors.advanceDate = t('validation.dateRequired');
    if (dueDate && advanceDate && dueDate < advanceDate) errors.dueDate = t('validation.dueBeforeAdvance');
    if (!isPositiveBookAmount(amountState.amount, bookCurrency, amountState.amountLocale)) {
      errors.amount =
        isGlobalOrg || minorUnits > 0
          ? t('validation.amountPositiveCurrency', { currency: bookCurrency })
          : t('validation.amountPositiveVnd');
    }
    if (!payoutAccount || !isCashOrBankPayoutAccount(payoutAccount, regime)) {
      errors.payoutAccount = isGlobalOrg
        ? t('validation.receiptAccountRequired')
        : t('validation.payoutAccountRequired');
    }
    if (!purpose.trim()) errors.purpose = t('validation.purposeRequired');
    flushSync(() => setFieldErrors(errors));
    if (Object.keys(errors).length > 0) {
      focusFirstInvalid(formRef.current);
      return false;
    }
    return true;
  };

  const handleSave = async (submitForApproval: boolean) => {
    if (accountsLoading) return;
    setSubmitError(null);
    if (!validate()) return;
    setSubmittingMode(submitForApproval ? 'approve' : 'draft');
    let createdId: string | null = null;
    try {
      const created = await client.advanceRequests.create({
        partyId,
        advanceDate,
        dueDate: dueDate || null,
        amount: normalizeAmount(amountState.amount, bookCurrency, amountState.amountLocale),
        payoutAccount,
        purpose: purpose.trim(),
        ...(legalEntityId ? { legalEntityId } : {}),
      });
      createdId = created.id;
      if (submitForApproval) {
        await client.inbox.request({
          command: 'finance.advance_request.approve',
          input: { advanceId: created.id },
          idempotencyKey: crypto.randomUUID(),
        });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
      ]);
      onOpenChange(false);
      onCompleted(
        submitForApproval
          ? t('feedback.advanceSubmitted')
          : isGlobalOrg
            ? t('intl.feedback.advanceDraftCreated')
            : t('feedback.advanceDraftCreated'),
      );
    } catch (err) {
      if (createdId) {
        // Draft was already persisted; close sheet and refresh so the user submits the saved draft without duplicates or stale edits.
        await queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() });
        onOpenChange(false);
        const draftMsg = isGlobalOrg ? t('intl.feedback.advanceDraftCreated') : t('feedback.advanceDraftCreated');
        onCompleted(`${draftMsg} (${errorMessage(err)})`);
      } else {
        setSubmitError(errorMessage(err));
      }
    } finally {
      setSubmittingMode(null);
    }
  };

  const partyFieldId = `${fieldPrefix}-party`;
  const partyErrId = `${fieldPrefix}-party-err`;
  const dateFieldId = `${fieldPrefix}-date`;
  const dateErrId = `${fieldPrefix}-date-err`;
  const dueFieldId = `${fieldPrefix}-due`;
  const dueErrId = `${fieldPrefix}-due-err`;
  const amountFieldId = `${fieldPrefix}-amount`;
  const amountErrId = `${fieldPrefix}-amount-err`;
  const payoutFieldId = `${fieldPrefix}-payout`;
  const payoutErrId = `${fieldPrefix}-payout-err`;
  const purposeFieldId = `${fieldPrefix}-purpose`;
  const purposeErrId = `${fieldPrefix}-purpose-err`;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="new-advance-sheet">
        <SheetHeader>
          <SheetTitle>{isGlobalOrg ? t('intl.newAdvance.title') : t('newAdvance.title')}</SheetTitle>
          <SheetDescription>{t('newAdvance.description')}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <div ref={formRef} className="space-y-4">
          {submitError && <ErrorText>{submitError}</ErrorText>}
          <div className="space-y-1.5">
            <Label htmlFor={partyFieldId}>{t('fields.employee')}</Label>
            <NativeSelect
              id={partyFieldId}
              className="w-full min-h-11"
              value={partyId}
              onChange={(e) => setPartyId(e.target.value)}
              aria-invalid={Boolean(fieldErrors.partyId)}
              aria-describedby={fieldErrors.partyId ? partyErrId : undefined}
              data-testid="advance-party-select"
            >
              <NativeSelectOption value="">{t('placeholders.selectEmployee')}</NativeSelectOption>
              {parties.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {fieldErrors.partyId && (
              <p id={partyErrId} className="text-xs text-destructive" role="alert">
                {fieldErrors.partyId}
              </p>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={dateFieldId}>{t('fields.advanceDate')}</Label>
              <Input
                id={dateFieldId}
                type="date"
                className="min-h-11"
                value={advanceDate}
                onChange={(e) => {
                  const nextDate = e.target.value;
                  setAdvanceDate(nextDate);
                  if (isCalendarDate(nextDate)) onDateChange?.(nextDate);
                }}
                aria-invalid={Boolean(fieldErrors.advanceDate)}
                aria-describedby={fieldErrors.advanceDate ? dateErrId : undefined}
              />
              {fieldErrors.advanceDate && (
                <p id={dateErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.advanceDate}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={dueFieldId}>{t('fields.dueDateOptional')}</Label>
              <Input
                id={dueFieldId}
                type="date"
                className="min-h-11"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                aria-invalid={Boolean(fieldErrors.dueDate)}
                aria-describedby={fieldErrors.dueDate ? dueErrId : undefined}
              />
              {fieldErrors.dueDate && (
                <p id={dueErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.dueDate}
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={amountFieldId}>
                {isGlobalOrg || bookCurrency !== 'VND'
                  ? t('intl.fields.amountCurrency', { currency: bookCurrency })
                  : t('fields.amountVnd')}
              </Label>
              <Input
                id={amountFieldId}
                inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                className="min-h-11 tabular-nums"
                placeholder={minorUnits > 0 ? '250.00' : '5000000'}
                value={amountState.amount}
                onChange={(e) => {
                  setAmountState({ amount: e.target.value, amountLocale: locale });
                }}
                aria-invalid={Boolean(fieldErrors.amount)}
                aria-describedby={fieldErrors.amount ? amountErrId : undefined}
                data-testid="advance-amount-input"
              />
              {fieldErrors.amount && (
                <p id={amountErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.amount}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={payoutFieldId}>
                {isGlobalOrg ? t('intl.fields.payoutAccount') : t('fields.payoutAccount')}
              </Label>
              <NativeSelect
                id={payoutFieldId}
                className="w-full min-h-11"
                value={payoutAccount}
                onChange={(e) => setPayoutAccount(e.target.value)}
                aria-invalid={Boolean(fieldErrors.payoutAccount)}
                aria-describedby={fieldErrors.payoutAccount ? payoutErrId : undefined}
              >
                {cashBankAccounts.map((acc) => (
                  <NativeSelectOption key={acc.code} value={acc.code}>
                    {acc.code} · {acc.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {fieldErrors.payoutAccount && (
                <p id={payoutErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.payoutAccount}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={purposeFieldId}>{t('fields.purpose')}</Label>
            <Textarea
              id={purposeFieldId}
              rows={3}
              maxLength={500}
              placeholder={isGlobalOrg ? t('intl.placeholders.purpose') : t('placeholders.purpose')}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              aria-invalid={Boolean(fieldErrors.purpose)}
              aria-describedby={fieldErrors.purpose ? purposeErrId : undefined}
              data-testid="advance-purpose-input"
            />
            {fieldErrors.purpose && (
              <p id={purposeErrId} className="text-xs text-destructive" role="alert">
                {fieldErrors.purpose}
              </p>
            )}
          </div>
          </div>
        </SheetBody>
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={submittingMode !== null}
            onClick={() => onOpenChange(false)}
          >
            {common('cancel')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="min-h-11"
            loading={submittingMode === 'draft'}
            disabled={submittingMode !== null || accountsLoading}
            onClick={() => void handleSave(false)}
            data-testid="advance-save-draft"
          >
            {t('actions.saveDraft')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={submittingMode === 'approve'}
            disabled={submittingMode !== null || accountsLoading}
            onClick={() => void handleSave(true)}
            data-testid="advance-submit-approval"
          >
            {t('actions.createAndSubmit')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
export function NewExpenseClaimSheet({
  open,
  onOpenChange,
  initialKind,
  initialAdvance,
  openAdvances,
  parties,
  cashBankAccounts,
  expenseAccounts,
  accountsLoading = false,
  regime,
  bookCurrency: bookCurrencyProp,
  isGlobalOrg = false,
  orgVerified = true,
  legalEntityId,
  defaultDate,
  onDateChange,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialKind: ExpenseClaimKindContract;
  initialAdvance: EmployeeAdvanceView | null;
  openAdvances: readonly EmployeeAdvanceView[];
  parties: readonly PartyOption[];
  cashBankAccounts: readonly AccountOption[];
  expenseAccounts: readonly AccountOption[];
  accountsLoading?: boolean | undefined;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  orgVerified?: boolean | undefined;
  legalEntityId?: string | undefined;
  defaultDate: string;
  onDateChange?: ((date: string) => void) | undefined;
  onCompleted: (message: string) => void;
}) {
  const t = useTranslations('accountingAdvances');
  const common = useTranslations('common');
  const f = useFormat();
  const rawLocale = useLocale();
  const locale: Locale = rawLocale === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const bookCurrency = bookCurrencyProp ?? orgCurrency;
  const minorUnits = minorUnitsOf(bookCurrency);
  const fieldPrefix = useId();

  const fallbackPayout =
    regime !== undefined && isInternationalRegime(regime) ? cashRootOf('cash_receipt', regime) : '1111';
  const defaultExpenseAccount = resolveDefaultClaimExpenseAccount(expenseAccounts, regime);
  const defaultPayout = cashBankAccounts[0]?.code ?? fallbackPayout;

  const [kind, setKind] = useState<ExpenseClaimKindContract>(initialKind);
  const [advanceId, setAdvanceId] = useState<string>(initialAdvance?.id ?? '');
  const [partyId, setPartyId] = useState<string>(initialAdvance?.partyId ?? '');
  const [claimDate, setClaimDate] = useState(defaultDate);
  const [title, setTitle] = useState('');
  const [deltaMode, setDeltaMode] = useState<ExpenseClaimDeltaModeContract>('keep_open');
  const [payoutAccount, setPayoutAccount] = useState(defaultPayout);
  const [lines, setLines] = useState<DraftExpenseClaimLine[]>(() => [
    createEmptyClaimLine(defaultDate, defaultExpenseAccount, locale),
  ]);
  const [lineCostObjects, setLineCostObjects] = useState<Record<string, CostObjectDraft>>({});
  const [costObjectErrors, setCostObjectErrors] = useState<Record<string, CostObjectValidationError>>({});
  const activeProjects = useOptionalActiveProjects(open && orgVerified);
  const [acknowledgeNonCashVatRisk, setAcknowledgeNonCashVatRisk] = useState(false);
  const [receiptErrors, setReceiptErrors] = useState<Record<string, string>>({});
  const [uploadingLineIds, setUploadingLineIds] = useState<Record<string, boolean>>({});
  const [draggingLineId, setDraggingLineId] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittingMode, setSubmittingMode] = useState<'draft' | 'approve' | null>(null);
  const wasOpenRef = useRef(false);
  const sheetSessionRef = useRef(0);
  const editedAccountLineIdsRef = useRef<Set<string>>(new Set());
  const activeLineIdsRef = useRef<Set<string>>(new Set());
  const receiptInputRefs = useRef<Map<string, HTMLInputElement | null>>(new Map());
  const receiptUploadGenRef = useRef<Map<string, number>>(new Map());
  const claimFormRef = useRef<HTMLDivElement | null>(null);
  const isAnyReceiptUploading = Object.values(uploadingLineIds).some(Boolean);

  useEffect(() => {
    activeLineIdsRef.current = new Set(lines.map((line) => line.localId));
  }, [lines]);

  const documentsQuery = useQuery({
    // Tuple key with [pathParts, { type, input }] matches pathOf() in lib/stream.ts for realtime invalidations.
    queryKey: [
      ['documents', 'listPage'],
      { type: 'query', input: { picker: 'claim', legalEntityId: legalEntityId ?? 'default' } },
    ],
    queryFn: async () => {
      const MAX_PAGES = 5;
      const PAGE_LIMIT = 500;
      const items: ClaimPurchaseDocumentOption[] = [];
      let before: string | undefined;
      let truncated = false;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const res = await client.documents.listPage({
          ...(legalEntityId ? { legalEntityId } : {}),
          ...(before ? { before } : {}),
          limit: PAGE_LIMIT,
        });
        if (!res || !Array.isArray(res.items)) break;
        items.push(...res.items);
        if (!res.truncated || !res.nextCursor) {
          truncated = false;
          break;
        }
        before = res.nextCursor;
        truncated = true;
      }
      return { items, truncated };
    },
    enabled: open,
    staleTime: 60_000,
  });
  const purchaseDocsTruncated = documentsQuery.data?.truncated === true;
  const purchaseDocs = useMemo<readonly ClaimPurchaseDocumentOption[]>(
    () => (Array.isArray(documentsQuery.data?.items) ? documentsQuery.data.items : []),
    [documentsQuery.data?.items],
  );

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    wasOpenRef.current = open;
    if (justClosed) {
      sheetSessionRef.current += 1;
      receiptUploadGenRef.current.clear();
      setUploadingLineIds({});
      setDraggingLineId(null);
      return;
    }
    if (!justOpened) return;
    sheetSessionRef.current += 1;
    editedAccountLineIdsRef.current.clear();
    receiptUploadGenRef.current.clear();
    setKind(initialKind);
    setAdvanceId(initialAdvance?.id ?? '');
    setPartyId(initialAdvance?.partyId ?? '');
    setClaimDate(defaultDate);
    onDateChange?.(defaultDate);
    setTitle(initialAdvance ? t('newClaim.defaultSettleTitle', { name: initialAdvance.partyName }) : '');
    setPayoutAccount(cashBankAccounts[0]?.code ?? fallbackPayout);
    setLines([createEmptyClaimLine(defaultDate, defaultExpenseAccount, locale)]);
    setLineCostObjects({});
    setCostObjectErrors({});
    setAcknowledgeNonCashVatRisk(false);
    setReceiptErrors({});
    setUploadingLineIds({});
    setDraggingLineId(null);
    setFieldErrors({});
    setSubmitError(null);
    setSubmittingMode(null);
  }, [
    open,
    initialKind,
    initialAdvance,
    defaultDate,
    cashBankAccounts,
    defaultExpenseAccount,
    fallbackPayout,
    locale,
    onDateChange,
    t,
  ]);

  useEffect(() => {
    if (!open) return;
    setLines((prev) => {
      let changed = false;
      const next = prev.map((line) => {
        const curNetLocale = line.amountNetLocale ?? locale;
        const curVatLocale = line.vatAmountLocale ?? locale;
        const nextNet =
          curNetLocale === locale
            ? { amount: line.amountNet, amountLocale: curNetLocale }
            : reformatVoucherLineAmount(line.amountNet, curNetLocale, locale, bookCurrency);
        const nextVat =
          curVatLocale === locale
            ? { amount: line.vatAmount, amountLocale: curVatLocale }
            : reformatVoucherLineAmount(line.vatAmount, curVatLocale, locale, bookCurrency);
        if (
          nextNet.amount === line.amountNet &&
          nextNet.amountLocale === line.amountNetLocale &&
          nextVat.amount === line.vatAmount &&
          nextVat.amountLocale === line.vatAmountLocale
        ) {
          return line;
        }
        changed = true;
        return {
          ...line,
          amountNet: nextNet.amount,
          amountNetLocale: nextNet.amountLocale,
          vatAmount: nextVat.amount,
          vatAmountLocale: nextVat.amountLocale,
        };
      });
      return changed ? next : prev;
    });
  }, [open, locale, bookCurrency]);

  useEffect(() => {
    if (!open || accountsLoading || cashBankAccounts.length === 0 || (isGlobalOrg && regime === undefined)) return;
    if (!cashBankAccounts.some((acc) => acc.code === payoutAccount)) {
      setPayoutAccount(cashBankAccounts[0]!.code);
    }
  }, [open, accountsLoading, cashBankAccounts, payoutAccount, isGlobalOrg, regime]);

  useEffect(() => {
    if (!open || accountsLoading || expenseAccounts.length === 0 || (isGlobalOrg && regime === undefined)) return;
    setLines((prev) => {
      let changed = false;
      const next = prev.map((line) => {
        const isStillPresent = expenseAccounts.some((acc) => acc.code === line.expenseAccount);
        const wasUserEdited = editedAccountLineIdsRef.current.has(line.localId);
        if (isStillPresent && (wasUserEdited || line.expenseAccount === defaultExpenseAccount)) return line;
        changed = true;
        return { ...line, expenseAccount: defaultExpenseAccount };
      });
      return changed ? next : prev;
    });
  }, [open, accountsLoading, expenseAccounts, defaultExpenseAccount, isGlobalOrg, regime]);

  const selectedAdvance = useMemo(
    () => openAdvances.find((adv) => adv.id === advanceId) ?? null,
    [openAdvances, advanceId],
  );

  const evaluation = useMemo(
    () => evaluateDraftClaimLines(lines, { isGlobalPack: isGlobalOrg, currency: bookCurrency, locale }),
    [lines, isGlobalOrg, bookCurrency, locale],
  );
  const deltaPreview = useMemo(
    () => computeClaimDeltaPreview(kind, evaluation.totalAmount, selectedAdvance?.remainingAmount ?? null),
    [kind, evaluation.totalAmount, selectedAdvance?.remainingAmount],
  );

  useEffect(() => {
    setDeltaMode((current) => {
      if (kind === 'direct_reimbursement') return 'payout_now';
      if (deltaPreview.direction === 'exact') return 'none';
      if (deltaPreview.direction === 'refund') {
        return current === 'refund_now' || current === 'keep_open' ? current : deltaPreview.suggestedDeltaMode;
      }
      return 'payout_now';
    });
  }, [kind, deltaPreview.direction, deltaPreview.suggestedDeltaMode]);

  const needsPayoutAccount =
    kind === 'direct_reimbursement' || deltaMode === 'refund_now' || deltaMode === 'payout_now';

  const updateLine = (localId: string, patch: Partial<DraftExpenseClaimLine>) => {
    const stampedPatch: Partial<DraftExpenseClaimLine> = {
      ...patch,
      ...(patch.amountNet !== undefined ? { amountNetLocale: locale } : {}),
      ...(patch.vatAmount !== undefined ? { vatAmountLocale: locale } : {}),
    };
    if (patch.expenseAccount !== undefined) {
      editedAccountLineIdsRef.current.add(localId);
    }
    setLines((prev) => prev.map((line) => (line.localId === localId ? { ...line, ...stampedPatch } : line)));
  };

  const addLine = () => {
    if (lines.length >= EMPLOYEE_ADVANCE_LINE_MAX) return;
    setLines((prev) => [...prev, createEmptyClaimLine(claimDate || defaultDate, defaultExpenseAccount, locale)]);
  };

  const removeLine = (localId: string) => {
    if (lines.length <= 1) return;
    activeLineIdsRef.current.delete(localId);
    editedAccountLineIdsRef.current.delete(localId);
    receiptUploadGenRef.current.delete(localId);
    receiptInputRefs.current.delete(localId);
    setUploadingLineIds((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setDraggingLineId((curr) => (curr === localId ? null : curr));
    setReceiptErrors((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setLineCostObjects((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setCostObjectErrors((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setLines((prev) => prev.filter((line) => line.localId !== localId));
  };

  const bumpReceiptUploadGen = (localId: string): number => {
    const next = (receiptUploadGenRef.current.get(localId) ?? 0) + 1;
    receiptUploadGenRef.current.set(localId, next);
    return next;
  };

  const handleSelectPurchaseDoc = (localId: string, nextDocId: string) => {
    const existingLine = lines.find((line) => line.localId === localId);
    bumpReceiptUploadGen(localId);
    setUploadingLineIds((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setReceiptErrors((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    if (!nextDocId) {
      updateLine(localId, {
        purchaseDocumentId: '',
        vendorName: '',
        vendorTaxCode: '',
        invoiceSeries: '',
        invoiceNumber: '',
        invoiceDate: '',
        amountNet: '',
        vatAmount: '0',
        ...(existingLine?.receiptFromDoc
          ? { receiptFileId: '', receiptFilename: '', receiptFromDoc: false }
          : {}),
      });
      return;
    }
    const doc = purchaseDocs.find((item) => item.id === nextDocId);
    if (!doc) {
      updateLine(localId, { purchaseDocumentId: '' });
      return;
    }
    const invLabel = [doc.series, doc.number].filter(Boolean).join('-');
    // Posted purchase bills settle supplier payable without line costObject; clear any draft tag on link.
    setLineCostObjects((prev) => {
      if (!(localId in prev)) return prev;
      const copy = { ...prev };
      delete copy[localId];
      return copy;
    });
    setCostObjectErrors((prev) => {
      if (!(localId in prev)) return prev;
      const copy = { ...prev };
      delete copy[localId];
      return copy;
    });
    updateLine(localId, {
      purchaseDocumentId: doc.id,
      vendorName: doc.partyName,
      vendorTaxCode: '',
      invoiceSeries: doc.series,
      invoiceNumber: doc.number,
      invoiceDate: doc.issueDate,
      expenseDate: doc.issueDate,
      amountNet: formatClaimAmountForInput(doc.subtotal, bookCurrency, locale),
      vatAmount: formatClaimAmountForInput(doc.vatAmount, bookCurrency, locale),
      ...(doc.sourceFileId
        ? {
            receiptFileId: doc.sourceFileId,
            receiptFilename: invLabel || doc.partyName,
            receiptFromDoc: true,
          }
        : existingLine?.receiptFromDoc
          ? { receiptFileId: '', receiptFilename: '', receiptFromDoc: false }
          : {}),
    });
  };

  const handlePreviewReceipt = async (localId: string, fileId: string, filename?: string) => {
    const session = sheetSessionRef.current;
    try {
      await openStoredReceiptFile(
        fileId,
        filename,
        () => sheetSessionRef.current !== session || !activeLineIdsRef.current.has(localId),
      );
    } catch {
      if (sheetSessionRef.current !== session || !activeLineIdsRef.current.has(localId)) return;
      setReceiptErrors((prev) => ({ ...prev, [localId]: t('claims.receiptOpenError') }));
    }
  };

  const handleUploadReceipt = async (localId: string, file: File | null) => {
    if (!file) return;
    setReceiptErrors((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    if (file.size > MAX_UPLOAD_BYTES) {
      setReceiptErrors((prev) => ({ ...prev, [localId]: t('claims.receiptTooLarge') }));
      return;
    }
    if (file.type && !EXPENSE_RECEIPT_TYPES.includes(file.type)) {
      setReceiptErrors((prev) => ({ ...prev, [localId]: t('claims.receiptInvalidType') }));
      return;
    }
    const gen = bumpReceiptUploadGen(localId);
    const session = sheetSessionRef.current;
    const orgSlug = getCurrentOrg();
    setUploadingLineIds((prev) => ({ ...prev, [localId]: true }));
    try {
      const { files } = await uploadFiles([file], 'expense_receipt', orgSlug);
      if (
        sheetSessionRef.current !== session ||
        getCurrentOrg() !== orgSlug ||
        !activeLineIdsRef.current.has(localId) ||
        receiptUploadGenRef.current.get(localId) !== gen
      ) {
        return;
      }
      const first = files[0];
      if (!first?.fileId) {
        setReceiptErrors((prev) => ({ ...prev, [localId]: t('claims.receiptUploadError') }));
        return;
      }
      updateLine(localId, {
        receiptFileId: first.fileId,
        receiptFilename: file.name,
        receiptFromDoc: false,
      });
    } catch (err) {
      if (
        sheetSessionRef.current !== session ||
        getCurrentOrg() !== orgSlug ||
        !activeLineIdsRef.current.has(localId) ||
        receiptUploadGenRef.current.get(localId) !== gen
      ) {
        return;
      }
      setReceiptErrors((prev) => ({
        ...prev,
        [localId]: errorMessage(err) || t('claims.receiptUploadError'),
      }));
    } finally {
      if (sheetSessionRef.current === session && receiptUploadGenRef.current.get(localId) === gen) {
        setUploadingLineIds((prev) => {
          if (!(localId in prev)) return prev;
          const next = { ...prev };
          delete next[localId];
          return next;
        });
      }
    }
  };

  const validate = (submitForApproval: boolean): boolean => {
    const errors: Record<string, string> = {};
    if (kind === 'advance_settlement' && !advanceId) {
      errors.advanceId = isGlobalOrg ? t('intl.validation.advanceRequired') : t('validation.advanceRequired');
    }
    const effectivePartyId = kind === 'advance_settlement' ? (selectedAdvance?.partyId ?? '') : partyId;
    if (!effectivePartyId) {
      errors.partyId = t('validation.employeeRequired');
    }
    if (!claimDate) errors.claimDate = t('validation.dateRequired');
    if (!title.trim()) errors.title = t('validation.titleRequired');
    if (needsPayoutAccount && (!payoutAccount || !isCashOrBankPayoutAccount(payoutAccount, regime))) {
      errors.payoutAccount = isGlobalOrg
        ? t('validation.receiptAccountRequired')
        : t('validation.payoutAccountRequired');
    }
    const nonNegError =
      isGlobalOrg || minorUnits > 0
        ? t('intl.validation.amountNonNegativeCurrency', { currency: bookCurrency })
        : t('validation.amountNonNegativeVnd');
    const nextCoErrors: Record<string, CostObjectValidationError> = {};
    lines.forEach((line, idx) => {
      if (!line.description.trim()) errors[`line-${idx}-desc`] = t('validation.lineDescriptionRequired');
      if (!line.expenseAccount) errors[`line-${idx}-account`] = t('validation.expenseAccountRequired');
      if (!isNonNegativeBookAmount(line.amountNet, bookCurrency, line.amountNetLocale ?? locale)) {
        errors[`line-${idx}-net`] = nonNegError;
      }
      if (!isNonNegativeBookAmount(line.vatAmount, bookCurrency, line.vatAmountLocale ?? locale)) {
        errors[`line-${idx}-vat`] = nonNegError;
      }
      if (!line.purchaseDocumentId) {
        const coCheck = validateCostObjectDraft(lineCostObjects[line.localId]);
        if (!coCheck.ok) {
          nextCoErrors[line.localId] = coCheck.error;
          errors[`line-${idx}-cost-object`] = coCheck.error;
        }
      }
    });
    setCostObjectErrors(nextCoErrors);
    if (!isPositiveBookAmount(evaluation.totalAmount, bookCurrency)) {
      errors.total = t('validation.claimTotalPositive');
    }
    if (!isGlobalOrg && submitForApproval && evaluation.hasVatNonCashRisk && !acknowledgeNonCashVatRisk) {
      errors.acknowledge = t('validation.acknowledgeVatRiskRequired');
    }
    flushSync(() => setFieldErrors(errors));
    if (Object.keys(errors).length > 0) {
      focusFirstInvalid(claimFormRef.current);
      return false;
    }
    return true;
  };

  const handleSave = async (submitForApproval: boolean) => {
    if (accountsLoading || isAnyReceiptUploading) return;
    setSubmitError(null);
    if (!validate(submitForApproval)) return;
    const effectivePartyId = kind === 'advance_settlement' ? (selectedAdvance?.partyId ?? partyId) : partyId;
    setSubmittingMode(submitForApproval ? 'approve' : 'draft');
    let createdId: string | null = null;
    try {
      const created = await client.expenseClaims.create({
        partyId: effectivePartyId,
        kind,
        advanceId: kind === 'advance_settlement' ? advanceId : null,
        claimDate,
        title: title.trim(),
        deltaMode,
        payoutAccount: needsPayoutAccount ? payoutAccount : null,
        lines: lines.map((line) => {
          const isLinkedBill = Boolean(line.purchaseDocumentId?.trim());
          const coCheck = isLinkedBill ? null : validateCostObjectDraft(lineCostObjects[line.localId]);
          const costObject = coCheck && coCheck.ok && coCheck.value ? coCheck.value : null;
          return {
            expenseDate: line.expenseDate || claimDate,
            description: line.description.trim(),
            expenseAccount: line.expenseAccount,
            amountNet: normalizeAmount(line.amountNet || '0', bookCurrency, line.amountNetLocale ?? locale),
            vatAmount: normalizeAmount(line.vatAmount || '0', bookCurrency, line.vatAmountLocale ?? locale),
            vatDeductible: line.vatDeductible,
            paymentMethod: line.paymentMethod,
            vendorName: line.vendorName.trim() || null,
            vendorTaxCode: line.vendorTaxCode.trim() || null,
            invoiceSeries: line.invoiceSeries.trim() || null,
            invoiceNumber: line.invoiceNumber.trim() || null,
            invoiceDate: line.invoiceDate.trim() || null,
            purchaseDocumentId: line.purchaseDocumentId?.trim() || null,
            receiptFileId: line.receiptFileId?.trim() || null,
            ...(costObject ? { costObject } : {}),
          };
        }),
        ...(legalEntityId ? { legalEntityId } : {}),
      });
      createdId = created.id;
      if (submitForApproval) {
        await client.inbox.request({
          command: 'finance.expense_claim.approve',
          input: {
            claimId: created.id,
            acknowledgeNonCashVatRisk: !isGlobalOrg && evaluation.hasVatNonCashRisk ? acknowledgeNonCashVatRisk : false,
          },
          idempotencyKey: crypto.randomUUID(),
        });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
      ]);
      onOpenChange(false);
      onCompleted(submitForApproval ? t('feedback.claimSubmitted') : t('feedback.claimDraftCreated'));
    } catch (err) {
      if (createdId) {
        // Draft was already persisted; close sheet and refresh so the user submits the saved draft without duplicates or stale edits.
        await queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.list.key() });
        onOpenChange(false);
        onCompleted(`${t('feedback.claimDraftCreated')} (${errorMessage(err)})`);
      } else {
        setSubmitError(errorMessage(err));
      }
    } finally {
      setSubmittingMode(null);
    }
  };

  const kindId = `${fieldPrefix}-kind`;
  const advanceSelectId = `${fieldPrefix}-advance`;
  const advanceErrId = `${fieldPrefix}-advance-err`;
  const partySelectId = `${fieldPrefix}-party`;
  const partyErrId = `${fieldPrefix}-party-err`;
  const dateId = `${fieldPrefix}-date`;
  const dateErrId = `${fieldPrefix}-date-err`;
  const titleId = `${fieldPrefix}-title`;
  const titleErrId = `${fieldPrefix}-title-err`;
  const deltaModeId = `${fieldPrefix}-delta-mode`;
  const payoutId = `${fieldPrefix}-payout`;
  const payoutErrId = `${fieldPrefix}-payout-err`;
  const ackId = `${fieldPrefix}-ack-vat`;
  const ackErrId = `${fieldPrefix}-ack-vat-err`;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="new-claim-sheet">
        <SheetHeader>
          <SheetTitle>{t('newClaim.title')}</SheetTitle>
          <SheetDescription>
            {isGlobalOrg ? t('intl.newClaim.description') : t('newClaim.description')}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <div ref={claimFormRef} className="space-y-4">
          {submitError && <ErrorText>{submitError}</ErrorText>}
          {fieldErrors.total && (
            <p className="text-xs text-destructive" role="alert">
              {fieldErrors.total}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={kindId}>{t('fields.claimKind')}</Label>
              <NativeSelect
                id={kindId}
                className="w-full min-h-11"
                value={kind}
                onChange={(e) => {
                  const nextKind = e.target.value as ExpenseClaimKindContract;
                  setKind(nextKind);
                  if (nextKind === 'direct_reimbursement') {
                    setAdvanceId('');
                  }
                }}
                data-testid="claim-kind-select"
              >
                <NativeSelectOption value="advance_settlement">
                  {isGlobalOrg ? t('intl.claimKinds.advance_settlement') : t('claimKinds.advance_settlement')}
                </NativeSelectOption>
                <NativeSelectOption value="direct_reimbursement">{t('claimKinds.direct_reimbursement')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={dateId}>{t('fields.claimDate')}</Label>
              <Input
                id={dateId}
                type="date"
                className="min-h-11"
                value={claimDate}
                onChange={(e) => {
                  const nextDate = e.target.value;
                  setClaimDate(nextDate);
                  if (isCalendarDate(nextDate)) onDateChange?.(nextDate);
                }}
                aria-invalid={Boolean(fieldErrors.claimDate)}
                aria-describedby={fieldErrors.claimDate ? dateErrId : undefined}
              />
              {fieldErrors.claimDate && (
                <p id={dateErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.claimDate}
                </p>
              )}
            </div>
          </div>

          {kind === 'advance_settlement' ? (
            <div className="space-y-1.5">
              <Label htmlFor={advanceSelectId}>
                {isGlobalOrg ? t('intl.fields.linkedAdvance') : t('fields.linkedAdvance')}
              </Label>
              <NativeSelect
                id={advanceSelectId}
                className="w-full min-h-11"
                value={advanceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setAdvanceId(nextId);
                  const found = openAdvances.find((a) => a.id === nextId);
                  if (found) setPartyId(found.partyId);
                }}
                aria-invalid={Boolean(fieldErrors.advanceId)}
                aria-describedby={fieldErrors.advanceId ? advanceErrId : undefined}
                data-testid="claim-advance-select"
              >
                <NativeSelectOption value="">
                  {isGlobalOrg ? t('intl.placeholders.selectOpenAdvance') : t('placeholders.selectOpenAdvance')}
                </NativeSelectOption>
                {openAdvances.map((adv) => (
                  <NativeSelectOption key={adv.id} value={adv.id}>
                    {adv.partyName} · {f.date(adv.advanceDate)} · {t('fields.remainingShort')}: {f.money(adv.remainingAmount, adv.currency)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {fieldErrors.advanceId && (
                <p id={advanceErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.advanceId}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor={partySelectId}>{t('fields.employee')}</Label>
              <NativeSelect
                id={partySelectId}
                className="w-full min-h-11"
                value={partyId}
                onChange={(e) => setPartyId(e.target.value)}
                aria-invalid={Boolean(fieldErrors.partyId)}
                aria-describedby={fieldErrors.partyId ? partyErrId : undefined}
                data-testid="claim-party-select"
              >
                <NativeSelectOption value="">{t('placeholders.selectEmployee')}</NativeSelectOption>
                {parties.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {fieldErrors.partyId && (
                <p id={partyErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.partyId}
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={titleId}>{t('fields.title')}</Label>
            <Input
              id={titleId}
              className="min-h-11"
              maxLength={300}
              placeholder={t('placeholders.claimTitle')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-invalid={Boolean(fieldErrors.title)}
              aria-describedby={fieldErrors.title ? titleErrId : undefined}
              data-testid="claim-title-input"
            />
            {fieldErrors.title && (
              <p id={titleErrId} className="text-xs text-destructive" role="alert">
                {fieldErrors.title}
              </p>
            )}
          </div>

          {/* Live 5M VND non-cash VAT deductibility warning banner (Decree 181/2025/ND-CP Art. 26; VN orgs only) */}
          {!isGlobalOrg && evaluation.hasVatNonCashRisk && (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
              data-testid="claim-live-5m-vat-alert"
            >
              <CoworkerAttribution
                coworker="finance"
                badgeLabel={t('flags.nonCashVatRiskShort')}
                badgeVariant="secondary"
                source={t('flags.deterministicSource')}
              />
              <p className="text-xs text-foreground">
                {t('flags.nonCashVatRiskLines', { lines: evaluation.nonCashVatRiskLineNos.join(', ') })}
              </p>
              <div className="flex items-start gap-2 pt-1">
                <Checkbox
                  id={ackId}
                  checked={acknowledgeNonCashVatRisk}
                  onCheckedChange={(checked) => setAcknowledgeNonCashVatRisk(checked === true)}
                  aria-invalid={Boolean(fieldErrors.acknowledge)}
                  aria-describedby={fieldErrors.acknowledge ? ackErrId : undefined}
                />
                <Label htmlFor={ackId} className="text-xs font-normal leading-snug">
                  {t('newClaim.acknowledgeVatRiskLabel')}
                </Label>
              </div>
              {fieldErrors.acknowledge && (
                <p id={ackErrId} className="text-xs text-destructive" role="alert">
                  {fieldErrors.acknowledge}
                </p>
              )}
            </div>
          )}

          {evaluation.hasMissingInvoice && (
            <div
              role="status"
              className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-xs text-foreground"
              data-testid="claim-live-missing-invoice-notice"
            >
              {t('flags.missingVatInvoiceLines', { lines: evaluation.missingVatInvoiceLineNos.join(', ') })}
            </div>
          )}

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">{t('newClaim.linesHeading')}</h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-0"
                disabled={lines.length >= EMPLOYEE_ADVANCE_LINE_MAX}
                onClick={addLine}
                data-testid="claim-add-line"
              >
                {t('actions.addLine')}
              </Button>
            </div>

            {lines.map((line, idx) => {
              const descId = `${fieldPrefix}-l${idx}-desc`;
              const descErrId = `${fieldPrefix}-l${idx}-desc-err`;
              const acctId = `${fieldPrefix}-l${idx}-acct`;
              const acctErrId = `${fieldPrefix}-l${idx}-acct-err`;
              const methodId = `${fieldPrefix}-l${idx}-method`;
              const netId = `${fieldPrefix}-l${idx}-net`;
              const netErrId = `${fieldPrefix}-l${idx}-net-err`;
              const vatId = `${fieldPrefix}-l${idx}-vat`;
              const vatErrId = `${fieldPrefix}-l${idx}-vat-err`;
              const dedId = `${fieldPrefix}-l${idx}-ded`;
              const invNoId = `${fieldPrefix}-l${idx}-inv-no`;
              const invSeriesId = `${fieldPrefix}-l${idx}-inv-series`;
              const invDateId = `${fieldPrefix}-l${idx}-inv-date`;
              const vendorId = `${fieldPrefix}-l${idx}-vendor`;
              const vendorTaxId = `${fieldPrefix}-l${idx}-vendor-tax`;
              const purchaseDocId = `${fieldPrefix}-l${idx}-purchase-doc`;
              const receiptBtnId = `${fieldPrefix}-l${idx}-receipt-btn`;
              const receiptHintId = `${fieldPrefix}-l${idx}-receipt-hint`;
              const receiptErrId = `${fieldPrefix}-l${idx}-receipt-err`;
              const receiptErr = receiptErrors[line.localId];
              const isUploadingLine = Boolean(uploadingLineIds[line.localId]);
              const isDraggingLine = draggingLineId === line.localId;
              const receiptHref = safeReceiptFileHref(line.receiptFileId);
              const otherSelectedDocIds = new Set(
                lines
                  .filter((other) => other.localId !== line.localId && other.purchaseDocumentId)
                  .map((other) => other.purchaseDocumentId!.toLowerCase()),
              );
              const eligiblePurchaseDocs = filterEligibleClaimPurchaseDocs(
                purchaseDocs,
                line.purchaseDocumentId,
                otherSelectedDocIds,
              );
              const lineNumber = idx + 1;
              const isNonCashFlagged = evaluation.nonCashVatRiskLineNos.includes(lineNumber);
              const isMissingInvFlagged = evaluation.missingVatInvoiceLineNos.includes(lineNumber);

              return (
                <div
                  key={line.localId}
                  className="space-y-3 rounded-xl border bg-muted/20 p-3"
                  data-testid={`claim-line-${lineNumber}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-muted-foreground">
                        {t('newClaim.lineLabel', { index: String(lineNumber) })}
                      </span>
                      {!isGlobalOrg && isNonCashFlagged && <Badge variant="warning">{t('flags.nonCashVatRiskShort')}</Badge>}
                      {isMissingInvFlagged && <Badge variant="warning">{t('flags.missingVatInvoiceShort')}</Badge>}
                    </div>
                    {lines.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 text-destructive md:min-h-0"
                        aria-label={t('actions.removeLineAria', { index: String(lineNumber) })}
                        onClick={() => removeLine(line.localId)}
                      >
                        {t('actions.removeLine')}
                      </Button>
                    )}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={descId}>{t('fields.description')}</Label>
                      <Input
                        id={descId}
                        className="min-h-11"
                        placeholder={t('placeholders.lineDescription')}
                        value={line.description}
                        onChange={(e) => updateLine(line.localId, { description: e.target.value })}
                        aria-invalid={Boolean(fieldErrors[`line-${idx}-desc`])}
                        aria-describedby={fieldErrors[`line-${idx}-desc`] ? descErrId : undefined}
                      />
                      {fieldErrors[`line-${idx}-desc`] && (
                        <p id={descErrId} className="text-xs text-destructive" role="alert">
                          {fieldErrors[`line-${idx}-desc`]}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={acctId}>{t('fields.expenseAccount')}</Label>
                      <NativeSelect
                        id={acctId}
                        className="w-full min-h-11"
                        value={line.expenseAccount}
                        onChange={(e) => updateLine(line.localId, { expenseAccount: e.target.value })}
                        aria-invalid={Boolean(fieldErrors[`line-${idx}-account`])}
                        aria-describedby={fieldErrors[`line-${idx}-account`] ? acctErrId : undefined}
                      >
                        {expenseAccounts.map((acc) => (
                          <NativeSelectOption key={acc.code} value={acc.code}>
                            {acc.code} · {acc.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {fieldErrors[`line-${idx}-account`] && (
                        <p id={acctErrId} className="text-xs text-destructive" role="alert">
                          {fieldErrors[`line-${idx}-account`]}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={netId}>
                        {isGlobalOrg || bookCurrency !== 'VND'
                          ? t('intl.fields.amountNetCurrency', { currency: bookCurrency })
                          : t('fields.amountNet')}
                      </Label>
                      <Input
                        id={netId}
                        inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                        className="min-h-11 tabular-nums"
                        placeholder={minorUnits > 0 ? '0.00' : '0'}
                        value={line.amountNet}
                        onChange={(e) => updateLine(line.localId, { amountNet: e.target.value })}
                        aria-invalid={Boolean(fieldErrors[`line-${idx}-net`])}
                        aria-describedby={fieldErrors[`line-${idx}-net`] ? netErrId : undefined}
                      />
                      {fieldErrors[`line-${idx}-net`] && (
                        <p id={netErrId} className="text-xs text-destructive" role="alert">
                          {fieldErrors[`line-${idx}-net`]}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={vatId}>
                        {isGlobalOrg || bookCurrency !== 'VND'
                          ? t('intl.fields.vatAmountCurrency', { currency: bookCurrency })
                          : t('fields.vatAmount')}
                      </Label>
                      <Input
                        id={vatId}
                        inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                        className="min-h-11 tabular-nums"
                        placeholder={minorUnits > 0 ? '0.00' : '0'}
                        value={line.vatAmount}
                        onChange={(e) => updateLine(line.localId, { vatAmount: e.target.value })}
                        aria-invalid={Boolean(fieldErrors[`line-${idx}-vat`])}
                        aria-describedby={fieldErrors[`line-${idx}-vat`] ? vatErrId : undefined}
                      />
                      {fieldErrors[`line-${idx}-vat`] && (
                        <p id={vatErrId} className="text-xs text-destructive" role="alert">
                          {fieldErrors[`line-${idx}-vat`]}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={methodId}>{t('fields.paymentMethod')}</Label>
                      <NativeSelect
                        id={methodId}
                        className="w-full min-h-11"
                        value={line.paymentMethod}
                        onChange={(e) =>
                          updateLine(line.localId, {
                            paymentMethod: e.target.value as ExpenseClaimLinePaymentMethodContract,
                          })
                        }
                      >
                        <NativeSelectOption value="bank">{t('paymentMethods.bank')}</NativeSelectOption>
                        <NativeSelectOption value="cash">{t('paymentMethods.cash')}</NativeSelectOption>
                      </NativeSelect>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <CostObjectTagInput
                      idPrefix={`${fieldPrefix}-l${idx}-co`}
                      testIdPrefix={`claim-line-${lineNumber}-cost-object`}
                      label={t('fields.costObjectOptional')}
                      value={line.purchaseDocumentId ? EMPTY_COST_OBJECT_DRAFT : (lineCostObjects[line.localId] ?? EMPTY_COST_OBJECT_DRAFT)}
                      disabled={Boolean(line.purchaseDocumentId)}
                      projects={activeProjects}
                      error={line.purchaseDocumentId ? null : (costObjectErrors[line.localId] ?? null)}
                      onChange={(next) => {
                        setLineCostObjects((prev) => ({ ...prev, [line.localId]: next }));
                        setCostObjectErrors((prev) => {
                          if (!(line.localId in prev)) return prev;
                          const copy = { ...prev };
                          delete copy[line.localId];
                          return copy;
                        });
                      }}
                    />
                    {line.purchaseDocumentId && (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid={`claim-line-${lineNumber}-cost-object-linked-hint`}
                      >
                        {t('fields.costObjectLinkedBillHint')}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={purchaseDocId}>{t('fields.purchaseDocumentOptional')}</Label>
                    <NativeSelect
                      id={purchaseDocId}
                      className="w-full min-h-11"
                      value={line.purchaseDocumentId ?? ''}
                      onChange={(e) => handleSelectPurchaseDoc(line.localId, e.target.value)}
                      data-testid={`claim-line-${lineNumber}-purchase-doc`}
                    >
                      <NativeSelectOption value="">{t('placeholders.selectPurchaseDocument')}</NativeSelectOption>
                      {eligiblePurchaseDocs.map((doc) => {
                        const invRef = doc.series ? `${doc.series}-${doc.number}` : doc.number;
                        return (
                          <NativeSelectOption key={doc.id} value={doc.id}>
                            {invRef || doc.id.slice(0, 8)} · {doc.partyName} · {f.date(doc.issueDate)} · {f.money(doc.total, bookCurrency)}
                          </NativeSelectOption>
                        );
                      })}
                    </NativeSelect>
                    {documentsQuery.isError && (
                      <p className="text-xs text-subtle-foreground">{t('claims.purchaseDocsLoadError')}</p>
                    )}
                    {purchaseDocsTruncated && !documentsQuery.isError && (
                      <p className="text-xs text-subtle-foreground" data-testid={`claim-line-${lineNumber}-purchase-doc-truncated`}>
                        {t('claims.purchaseDocsTruncatedNotice')}
                      </p>
                    )}
                    {line.purchaseDocumentId && (
                      <p className="text-xs text-muted-foreground" data-testid={`claim-line-${lineNumber}-purchase-doc-hint`}>
                        {t(isGlobalOrg ? 'intl.claims.linkedPurchaseDocHint' : 'claims.linkedPurchaseDocHint')}
                      </p>
                    )}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={vendorTaxId}>{t('fields.vendorTaxCodeOptional')}</Label>
                      <Input
                        id={vendorTaxId}
                        className="min-h-11"
                        maxLength={32}
                        placeholder="0312345678"
                        value={line.vendorTaxCode}
                        onChange={(e) => updateLine(line.localId, { vendorTaxCode: e.target.value })}
                        data-testid={`claim-line-${lineNumber}-vendor-tax`}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={vendorId}>{t('fields.vendorNameOptional')}</Label>
                      <Input
                        id={vendorId}
                        className="min-h-11"
                        maxLength={300}
                        placeholder={t('placeholders.vendorName')}
                        value={line.vendorName}
                        onChange={(e) => updateLine(line.localId, { vendorName: e.target.value })}
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={invSeriesId}>{t('fields.invoiceSeriesOptional')}</Label>
                      <Input
                        id={invSeriesId}
                        className="min-h-11"
                        maxLength={40}
                        placeholder="1C26TAA"
                        value={line.invoiceSeries}
                        onChange={(e) => updateLine(line.localId, { invoiceSeries: e.target.value })}
                        data-testid={`claim-line-${lineNumber}-invoice-series`}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={invNoId}>{t('fields.invoiceNumberOptional')}</Label>
                      <Input
                        id={invNoId}
                        className="min-h-11"
                        maxLength={80}
                        placeholder="0001234"
                        value={line.invoiceNumber}
                        onChange={(e) => updateLine(line.localId, { invoiceNumber: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={invDateId}>{t('fields.invoiceDateOptional')}</Label>
                      <Input
                        id={invDateId}
                        type="date"
                        className="min-h-11"
                        value={line.invoiceDate}
                        onChange={(e) => updateLine(line.localId, { invoiceDate: e.target.value })}
                        data-testid={`claim-line-${lineNumber}-invoice-date`}
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={receiptBtnId}>{t('fields.receiptAttachmentOptional')}</Label>
                    <div
                      className={`rounded-lg border border-dashed p-3 transition-colors ${
                        isDraggingLine
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-background/60'
                      }`}
                      onDragOver={(e: DragEvent<HTMLDivElement>) => {
                        e.preventDefault();
                        if (!isUploadingLine) setDraggingLineId(line.localId);
                      }}
                      onDragLeave={(e: DragEvent<HTMLDivElement>) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDraggingLineId((curr) => (curr === line.localId ? null : curr));
                        }
                      }}
                      onDrop={(e: DragEvent<HTMLDivElement>) => {
                        e.preventDefault();
                        setDraggingLineId((curr) => (curr === line.localId ? null : curr));
                        if (isUploadingLine) return;
                        const dropped = e.dataTransfer?.files?.[0] ?? null;
                        void handleUploadReceipt(line.localId, dropped);
                      }}
                      data-testid={`claim-line-${lineNumber}-receipt-dropzone`}
                    >
                      <input
                        ref={(el) => {
                          if (el) {
                            receiptInputRefs.current.set(line.localId, el);
                          } else {
                            receiptInputRefs.current.delete(line.localId);
                          }
                        }}
                        type="file"
                        accept="application/pdf,image/jpeg,image/png,image/webp"
                        className="sr-only"
                        tabIndex={-1}
                        aria-hidden="true"
                        disabled={isUploadingLine}
                        onChange={(e) => {
                          const picked = e.target.files?.[0] ?? null;
                          e.target.value = '';
                          void handleUploadReceipt(line.localId, picked);
                        }}
                        data-testid={`claim-line-${lineNumber}-receipt-input`}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          id={receiptBtnId}
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11"
                          loading={isUploadingLine}
                          disabled={isUploadingLine}
                          aria-describedby={receiptErr ? receiptErrId : receiptHref && line.receiptFileId ? undefined : receiptHintId}
                          onClick={() => receiptInputRefs.current.get(line.localId)?.click()}
                          data-testid={`claim-line-${lineNumber}-upload-receipt-btn`}
                        >
                          {isUploadingLine
                            ? t('claims.receiptUploading')
                            : receiptHref && line.receiptFileId
                              ? t('actions.replaceReceipt')
                              : t('actions.uploadReceipt')}
                        </Button>
                        {receiptHref && line.receiptFileId ? (
                          <>
                            <a
                              href={receiptHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex min-h-11 min-w-0 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
                              onClick={(e) => {
                                e.preventDefault();
                                void handlePreviewReceipt(line.localId, line.receiptFileId!, line.receiptFilename);
                              }}
                              data-testid={`claim-line-${lineNumber}-receipt-link`}
                            >
                              {line.receiptFilename || t('claims.receiptUploaded')}
                            </a>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-h-11 text-destructive"
                              disabled={isUploadingLine}
                              onClick={() => {
                                bumpReceiptUploadGen(line.localId);
                                updateLine(line.localId, {
                                  receiptFileId: '',
                                  receiptFilename: '',
                                  receiptFromDoc: false,
                                });
                                setReceiptErrors((prev) => {
                                  if (!(line.localId in prev)) return prev;
                                  const next = { ...prev };
                                  delete next[line.localId];
                                  return next;
                                });
                              }}
                              data-testid={`claim-line-${lineNumber}-remove-receipt-btn`}
                            >
                              {t('actions.removeReceipt')}
                            </Button>
                          </>
                        ) : (
                          <span id={receiptHintId} className="text-xs text-subtle-foreground">
                            {t('claims.receiptDropHint')}
                          </span>
                        )}
                      </div>
                    </div>
                    {receiptErr && (
                      <p
                        id={receiptErrId}
                        className="text-xs text-destructive"
                        role="alert"
                        data-testid={`claim-line-${lineNumber}-receipt-error`}
                      >
                        {receiptErr}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={dedId}
                      checked={line.vatDeductible}
                      onCheckedChange={(checked) => updateLine(line.localId, { vatDeductible: checked === true })}
                    />
                    <Label htmlFor={dedId} className="text-xs font-normal">
                      {isGlobalOrg ? t('intl.fields.vatDeductible') : t('fields.vatDeductible')}
                    </Label>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="space-y-3 rounded-xl border bg-muted/30 p-3">
            <div className="grid gap-2 text-sm sm:grid-cols-3">
              <div>
                <p className="text-xs text-subtle-foreground">{t('fields.totalNet')}</p>
                <p className="font-medium tabular-nums">{f.money(evaluation.totalNet, bookCurrency)}</p>
              </div>
              <div>
                <p className="text-xs text-subtle-foreground">{t('fields.totalVat')}</p>
                <p className="font-medium tabular-nums">{f.money(evaluation.totalVat, bookCurrency)}</p>
              </div>
              <div>
                <p className="text-xs text-subtle-foreground">{t('fields.totalAmount')}</p>
                <p className="font-semibold tabular-nums">{f.money(evaluation.totalAmount, bookCurrency)}</p>
              </div>
            </div>

            <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={deltaModeId}>{t('fields.deltaMode')}</Label>
                <NativeSelect
                  id={deltaModeId}
                  className="w-full min-h-11"
                  value={deltaMode}
                  onChange={(e) => setDeltaMode(e.target.value as ExpenseClaimDeltaModeContract)}
                >
                  {kind === 'direct_reimbursement' ? (
                    <NativeSelectOption value="payout_now">{t('deltaModes.payout_now')}</NativeSelectOption>
                  ) : deltaPreview.direction === 'exact' ? (
                    <NativeSelectOption value="none">{t('deltaModes.none')}</NativeSelectOption>
                  ) : deltaPreview.direction === 'refund' ? (
                    <>
                      <NativeSelectOption value="keep_open">
                        {isGlobalOrg ? t('intl.deltaModes.keep_open') : t('deltaModes.keep_open')}
                      </NativeSelectOption>
                      <NativeSelectOption value="refund_now">{t('deltaModes.refund_now')}</NativeSelectOption>
                    </>
                  ) : (
                    <NativeSelectOption value="payout_now">{t('deltaModes.payout_now')}</NativeSelectOption>
                  )}
                </NativeSelect>
                <p className="text-xs text-subtle-foreground tabular-nums">
                  {t('newClaim.deltaPreviewHint', { amount: f.money(deltaPreview.absDeltaAmount, bookCurrency) })}
                </p>
              </div>

              {needsPayoutAccount && (
                <div className="space-y-1">
                  <Label htmlFor={payoutId}>
                    {isGlobalOrg ? t('intl.fields.payoutAccount') : t('fields.payoutAccount')}
                  </Label>
                  <NativeSelect
                    id={payoutId}
                    className="w-full min-h-11"
                    value={payoutAccount}
                    onChange={(e) => setPayoutAccount(e.target.value)}
                    aria-invalid={Boolean(fieldErrors.payoutAccount)}
                    aria-describedby={fieldErrors.payoutAccount ? payoutErrId : undefined}
                  >
                    {cashBankAccounts.map((acc) => (
                      <NativeSelectOption key={acc.code} value={acc.code}>
                        {acc.code} · {acc.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {fieldErrors.payoutAccount && (
                    <p id={payoutErrId} className="text-xs text-destructive" role="alert">
                      {fieldErrors.payoutAccount}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
          </div>
        </SheetBody>
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={submittingMode !== null}
            onClick={() => onOpenChange(false)}
          >
            {common('cancel')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="min-h-11"
            loading={submittingMode === 'draft'}
            disabled={submittingMode !== null || accountsLoading || isAnyReceiptUploading}
            onClick={() => void handleSave(false)}
            data-testid="claim-save-draft"
          >
            {t('actions.saveDraft')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={submittingMode === 'approve'}
            disabled={submittingMode !== null || accountsLoading || isAnyReceiptUploading}
            onClick={() => void handleSave(true)}
            data-testid="claim-submit-approval"
          >
            {t('actions.createAndSubmit')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function resolveDefaultReceiptAccount(
  adv: EmployeeAdvanceView | null,
  accounts: readonly AccountOption[],
  regime?: AccountingRegime,
): string {
  if (adv?.payoutAccount && accounts.some((a) => a.code === adv.payoutAccount)) {
    return adv.payoutAccount;
  }
  if (accounts[0]?.code) return accounts[0].code;
  return regime !== undefined && isInternationalRegime(regime)
    ? cashRootOf('cash_receipt', regime)
    : '1111';
}

export function ReturnCashRefundSheet({
  open,
  onOpenChange,
  advance,
  cashBankAccounts,
  accountsLoading = false,
  regime,
  bookCurrency: bookCurrencyProp,
  isGlobalOrg = false,
  defaultDate,
  onDateChange,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  advance: EmployeeAdvanceView | null;
  cashBankAccounts: readonly AccountOption[];
  accountsLoading?: boolean | undefined;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  defaultDate: string;
  onDateChange?: ((date: string) => void) | undefined;
  onCompleted: (result: { advanceId: string; proposalId: string; remainingAmount: string; message: string }) => void;
}) {
  const t = useTranslations('accountingAdvances');
  const common = useTranslations('common');
  const ti = useTranslations('inboxDetail');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const rawLocale = useLocale();
  const locale: Locale = rawLocale === 'en' ? 'en' : 'vi';
  const fieldPrefix = useId();

  const [refundDate, setRefundDate] = useState(defaultDate);
  const [amountState, setAmountState] = useState<{ amount: string; amountLocale: Locale }>({
    amount: '',
    amountLocale: locale,
  });
  const [receiptAccount, setReceiptAccount] = useState(() =>
    resolveDefaultReceiptAccount(advance, cashBankAccounts, regime),
  );
  const [note, setNote] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const wasOpenRef = useRef(false);
  const userEditedReceiptAccountRef = useRef(false);
  const sessionIdRef = useRef(0);
  const formRef = useRef<HTMLFormElement | null>(null);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    wasOpenRef.current = open;
    if (justClosed) {
      sessionIdRef.current += 1;
      return;
    }
    if (!justOpened || !advance) return;
    sessionIdRef.current += 1;
    userEditedReceiptAccountRef.current = false;
    const initialDate = defaultDate >= advance.advanceDate ? defaultDate : advance.advanceDate;
    setRefundDate(initialDate);
    onDateChange?.(initialDate);
    setAmountState({
      amount: formatRefundDefaultAmount(advance.remainingAmount, advance.currency, locale),
      amountLocale: locale,
    });
    setReceiptAccount(resolveDefaultReceiptAccount(advance, cashBankAccounts, regime));
    setNote('');
    setFieldErrors({});
    setSubmitError(null);
    setSubmitting(false);
    idempotencyKeyRef.current = crypto.randomUUID();
  }, [open, advance, defaultDate, cashBankAccounts, locale, regime, onDateChange]);

  const currency = advance?.currency ?? bookCurrencyProp ?? orgCurrency;

  useEffect(() => {
    if (!open) return;
    setAmountState((current) => {
      if (current.amountLocale === locale) return current;
      const next = reformatVoucherLineAmount(current.amount, current.amountLocale, locale, currency);
      return next.amount === current.amount && next.amountLocale === current.amountLocale ? current : next;
    });
  }, [open, locale, currency]);

  useEffect(() => {
    if (!open || accountsLoading || cashBankAccounts.length === 0 || (isGlobalOrg && regime === undefined)) return;
    const selectedStillPresent = cashBankAccounts.some((acc) => acc.code === receiptAccount);
    if (!userEditedReceiptAccountRef.current || !selectedStillPresent) {
      const nextDefault = resolveDefaultReceiptAccount(advance, cashBankAccounts, regime);
      if (nextDefault !== receiptAccount) {
        setReceiptAccount(nextDefault);
      }
    }
  }, [open, accountsLoading, cashBankAccounts, receiptAccount, advance, isGlobalOrg, regime]);

  const minorUnits = minorUnitsOf(currency);

  const previewLines = useMemo(() => {
    if (!advance || !receiptAccount) return [];
    const normalized = normalizeRefundAmount(amountState.amount, currency, amountState.amountLocale);
    if (!isVoucherAmount(normalized, currency)) return [];
    return previewAdvanceRefundJournalLines({ amount: normalized, receiptAccount }, regime);
  }, [advance, amountState.amount, amountState.amountLocale, currency, receiptAccount, regime]);

  const accountNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of cashBankAccounts) {
      map.set(acc.code, acc.name);
    }
    return map;
  }, [cashBankAccounts]);

  const mapErrorCode = (code: AdvanceRefundErrorCode): string => {
    switch (code) {
      case 'dateRequired':
        return t('validation.dateRequired');
      case 'refundBeforeAdvance':
        return t('validation.refundBeforeAdvance');
      case 'amountPositiveCurrency':
        return t('validation.amountPositiveCurrency', { currency });
      case 'refundExceedsRemaining':
        return t('validation.refundExceedsRemaining', {
          remaining: f.money(advance?.remainingAmount ?? '0', currency),
        });
      case 'receiptAccountRequired':
        return t('validation.receiptAccountRequired');
      case 'noteInvalid':
        return t('validation.noteInvalid');
    }
  };

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!advance || submitting || accountsLoading) return;
    setSubmitError(null);

    const validation = validateAdvanceRefundInput({
      refundDate,
      advanceDate: advance.advanceDate,
      amount: amountState.amount,
      remainingAmount: advance.remainingAmount,
      currency,
      receiptAccount,
      note,
      locale: amountState.amountLocale,
      regime,
    });

    if (!validation.ok) {
      const mapped: Record<string, string> = {};
      for (const [field, code] of Object.entries(validation.errors)) {
        if (code) mapped[field] = mapErrorCode(code);
      }
      flushSync(() => setFieldErrors(mapped));
      focusFirstInvalid(formRef.current);
      return;
    }

    const requestSessionId = sessionIdRef.current;
    setSubmitting(true);
    try {
      const res = await client.inbox.request({
        command: ADVANCE_REFUND_COMMAND,
        input: {
          advanceId: advance.id,
          refundDate,
          amount: validation.normalizedAmount,
          receiptAccount,
          ...(validation.trimmedNote ? { note: validation.trimmedNote } : {}),
        },
        idempotencyKey: idempotencyKeyRef.current,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
      ]);
      if (sessionIdRef.current !== requestSessionId) return;
      onOpenChange(false);
      onCompleted({
        advanceId: advance.id,
        proposalId: res.proposalId,
        remainingAmount: advance.remainingAmount,
        message: isGlobalOrg ? t('intl.feedback.refundSubmitted') : t('feedback.refundSubmitted'),
      });
    } catch (err) {
      if (sessionIdRef.current !== requestSessionId) return;
      setSubmitError(errorMessage(err));
    } finally {
      if (sessionIdRef.current === requestSessionId) {
        setSubmitting(false);
      }
    }
  };

  const dateFieldId = `${fieldPrefix}-refund-date`;
  const dateErrId = `${fieldPrefix}-refund-date-err`;
  const amountFieldId = `${fieldPrefix}-refund-amount`;
  const amountHintId = `${fieldPrefix}-refund-amount-hint`;
  const amountErrId = `${fieldPrefix}-refund-amount-err`;
  const accountFieldId = `${fieldPrefix}-refund-account`;
  const accountErrId = `${fieldPrefix}-refund-account-err`;
  const noteFieldId = `${fieldPrefix}-refund-note`;
  const noteErrId = `${fieldPrefix}-refund-note-err`;

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <SheetContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="return-cash-refund-sheet">
        <SheetHeader>
          <SheetTitle>{isGlobalOrg ? t('intl.returnRefund.title') : t('returnRefund.title')}</SheetTitle>
          <SheetDescription>{t('returnRefund.description')}</SheetDescription>
        </SheetHeader>
        <form
          ref={formRef}
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <SheetBody>
            <div className="space-y-4">
              {submitError && <ErrorText>{submitError}</ErrorText>}

              {advance && (
                <div
                  className="space-y-1.5 rounded-xl border bg-muted/30 p-3 text-sm"
                  data-testid="refund-advance-summary"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{advance.partyName}</span>
                    <span className="text-xs text-subtle-foreground tabular-nums">
                      {f.date(advance.advanceDate)}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground break-words">{advance.purpose}</p>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs tabular-nums">
                    <span className="text-subtle-foreground">
                      {t('fields.amount')}: <span className="font-medium text-foreground">{f.money(advance.amount, currency)}</span>
                    </span>
                    <span className="text-subtle-foreground">
                      {t('fields.remainingShort')}:{' '}
                      <span className="font-semibold text-foreground">{f.money(advance.remainingAmount, currency)}</span>
                    </span>
                  </div>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={dateFieldId}>{t('fields.refundDate')}</Label>
                  <Input
                    id={dateFieldId}
                    name="refundDate"
                    type="date"
                    required
                    className="min-h-11"
                    value={refundDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      setRefundDate(nextDate);
                      if (isCalendarDate(nextDate)) onDateChange?.(nextDate);
                      idempotencyKeyRef.current = crypto.randomUUID();
                      clearFieldError('refundDate');
                    }}
                    aria-invalid={Boolean(fieldErrors.refundDate)}
                    aria-describedby={fieldErrors.refundDate ? dateErrId : undefined}
                    data-testid="refund-date-input"
                  />
                  {fieldErrors.refundDate && (
                    <p id={dateErrId} className="text-xs text-destructive" role="alert">
                      {fieldErrors.refundDate}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={amountFieldId}>{t('fields.refundAmount', { currency })}</Label>
                  <Input
                    id={amountFieldId}
                    name="amount"
                    type="text"
                    inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                    required
                    className="min-h-11 tabular-nums"
                    value={amountState.amount}
                    onChange={(e) => {
                      setAmountState({ amount: e.target.value, amountLocale: locale });
                      idempotencyKeyRef.current = crypto.randomUUID();
                      clearFieldError('amount');
                    }}
                    aria-invalid={Boolean(fieldErrors.amount)}
                    aria-describedby={
                      fieldErrors.amount ? `${amountHintId} ${amountErrId}` : amountHintId
                    }
                    data-testid="refund-amount-input"
                  />
                  <p id={amountHintId} className="text-xs text-subtle-foreground tabular-nums">
                    {t('returnRefund.remainingBalanceHint', {
                      amount: f.money(advance?.remainingAmount ?? '0', currency),
                    })}
                  </p>
                  {fieldErrors.amount && (
                    <p id={amountErrId} className="text-xs text-destructive" role="alert">
                      {fieldErrors.amount}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={accountFieldId}>{t('fields.receiptAccount')}</Label>
                <NativeSelect
                  id={accountFieldId}
                  name="receiptAccount"
                  required
                  className="w-full min-h-11"
                  value={receiptAccount}
                  onChange={(e) => {
                    userEditedReceiptAccountRef.current = true;
                    setReceiptAccount(e.target.value);
                    idempotencyKeyRef.current = crypto.randomUUID();
                    clearFieldError('receiptAccount');
                  }}
                  aria-invalid={Boolean(fieldErrors.receiptAccount)}
                  aria-describedby={fieldErrors.receiptAccount ? accountErrId : undefined}
                  data-testid="refund-receipt-account-select"
                >
                  {cashBankAccounts.map((acc) => (
                    <NativeSelectOption key={acc.code} value={acc.code}>
                      {acc.code} · {acc.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {fieldErrors.receiptAccount && (
                  <p id={accountErrId} className="text-xs text-destructive" role="alert">
                    {fieldErrors.receiptAccount}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={noteFieldId}>{t('fields.refundNoteOptional')}</Label>
                <Textarea
                  id={noteFieldId}
                  name="note"
                  rows={3}
                  maxLength={300}
                  placeholder={t('placeholders.refundNote')}
                  value={note}
                  onChange={(e) => {
                    setNote(e.target.value);
                    idempotencyKeyRef.current = crypto.randomUUID();
                    clearFieldError('note');
                  }}
                  aria-invalid={Boolean(fieldErrors.note)}
                  aria-describedby={fieldErrors.note ? noteErrId : undefined}
                  data-testid="refund-note-input"
                />
                {fieldErrors.note && (
                  <p id={noteErrId} className="text-xs text-destructive" role="alert">
                    {fieldErrors.note}
                  </p>
                )}
              </div>

              {previewLines.length > 0 && (
                <div
                  className="space-y-1.5 rounded-xl border bg-muted/20 p-3"
                  data-testid="refund-journal-preview"
                >
                  <p className="text-xs font-medium text-muted-foreground">
                    {isGlobalOrg ? t('intl.returnRefund.postingPreviewHeading') : t('returnRefund.postingPreviewHeading')}
                  </p>
                  <Table className="[&_td]:whitespace-normal">
                    <TableHeader>
                      <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                        <TableHead scope="col" className="h-auto px-0 py-1 font-medium text-subtle-foreground">
                          {ti('account')}
                        </TableHead>
                        <TableHead scope="col" className="h-auto px-0 py-1 text-right font-medium text-subtle-foreground">
                          {ti('debit')}
                        </TableHead>
                        <TableHead scope="col" className="h-auto px-0 py-1 text-right font-medium text-subtle-foreground">
                          {ti('credit')}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {previewLines.map((line) => (
                        <TableRow key={line.account}>
                          <TableCell className="px-0 py-1.5 text-xs text-foreground">
                            <span className="font-mono">{line.account}</span>
                            {accountNameByCode.get(line.account) ? (
                              <span className="ml-1.5 text-subtle-foreground">
                                {accountNameByCode.get(line.account)}
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="px-0 py-1.5 text-right text-xs text-foreground tabular-nums">
                            {isZeroAmount(line.debit) ? '' : f.money(line.debit, currency)}
                          </TableCell>
                          <TableCell className="px-0 py-1.5 text-right text-xs text-foreground tabular-nums">
                            {isZeroAmount(line.credit) ? '' : f.money(line.credit, currency)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </SheetBody>
          <SheetFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {common('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={submitting}
              disabled={submitting || accountsLoading || !advance}
              data-testid="refund-submit-approval"
            >
              {t('actions.submitRefundApproval')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

export function ExpenseClaimDetailSheet({
  open,
  onOpenChange,
  claimId,
  slug,
  advances,
  bookCurrency,
  isGlobalOrg = false,
  canEdit = false,
  onSubmitDraft,
  onCancelDraft,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  claimId: string | null;
  slug: string;
  advances: readonly EmployeeAdvanceView[];
  bookCurrency: string;
  isGlobalOrg?: boolean | undefined;
  canEdit?: boolean | undefined;
  onSubmitDraft?: ((claim: ExpenseClaimView) => void) | undefined;
  onCancelDraft?: ((claim: ExpenseClaimView) => void) | undefined;
}) {
  const t = useTranslations('accountingAdvances');
  const common = useTranslations('common');
  const f = useFormat();
  const [fileError, setFileError] = useState<string | null>(null);
  const [openingFileId, setOpeningFileId] = useState<string | null>(null);
  const fileActionReqRef = useRef(0);

  useEffect(() => {
    fileActionReqRef.current += 1;
    setFileError(null);
    setOpeningFileId(null);
  }, [claimId, open]);

  useEffect(() => {
    return () => {
      fileActionReqRef.current += 1;
    };
  }, []);

  const detailQuery = useQuery({
    ...orpc.expenseClaims.get.queryOptions({
      input: { claimId: claimId ?? '00000000-0000-4000-8000-000000000000' },
    }),
    enabled: open && claimId !== null,
    // Always fetch fresh claim status and linked journal/voucher IDs on open (Inbox approvals do not push a stream hint).
    staleTime: 0,
  });

  const detail = detailQuery.data ?? null;
  const linkedAdvance = useMemo(
    () => (detail?.advanceId ? (advances.find((a) => a.id === detail.advanceId) ?? null) : null),
    [detail?.advanceId, advances],
  );
  const showNonCashRisk = Boolean(detail && !isGlobalOrg && detail.hasVatNonCashRisk);
  const showMissingInvoice = Boolean(detail && detail.hasMissingInvoice);
  const nonCashFlag = detail?.lyFlags.find((flag) => flag.code === 'non_cash_vat_risk_5m');
  const missingInvoiceFlag = detail?.lyFlags.find((flag) => flag.code === 'missing_vat_invoice');

  const handleOpenReceipt = async (fileId: string) => {
    if (openingFileId !== null) return;
    const reqId = fileActionReqRef.current + 1;
    fileActionReqRef.current = reqId;
    setFileError(null);
    setOpeningFileId(fileId);
    try {
      await openStoredReceiptFile(fileId, undefined, () => fileActionReqRef.current !== reqId);
    } catch {
      if (fileActionReqRef.current !== reqId) return;
      setFileError(t('claims.receiptOpenError'));
    } finally {
      if (fileActionReqRef.current === reqId) {
        setOpeningFileId(null);
      }
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={common('close')}
        className="sm:max-w-2xl"
        data-testid="claim-detail-sheet"
      >
        <SheetHeader>
          <SheetTitle className="min-w-0 [overflow-wrap:anywhere]">
            {detail?.title ?? t('claims.detailTitle')}
          </SheetTitle>
          <SheetDescription>{t('claims.detailDescription')}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          {detailQuery.isError ? (
            <LoadError
              error={detailQuery.error}
              refetch={() => void detailQuery.refetch()}
              isFetching={detailQuery.isFetching}
            />
          ) : detailQuery.isPending ? (
            <TableSkeleton columns={4} rows={4} rowClassName="min-h-11 py-2" />
          ) : !detail ? (
            <Empty title={t('claims.detailNotFound')} />
          ) : (
            <div className="space-y-4">
              {fileError && <ErrorText>{fileError}</ErrorText>}

              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={CLAIM_STATUS_VARIANT[detail.status]} className="accounting-status-badge">
                  {t(`claimStatus.${detail.status}`)}
                </Badge>
                <Badge variant="secondary">
                  {isGlobalOrg && detail.kind === 'advance_settlement'
                    ? t('intl.claimKinds.advance_settlement')
                    : t(`claimKinds.${detail.kind}`)}
                </Badge>
                <Badge variant="outline">{t('claims.lineCount', { count: String(detail.lines.length) })}</Badge>
              </div>

              <dl className="grid gap-3 rounded-xl border bg-muted/20 p-3 text-sm sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.employee')}</dt>
                  <dd className="font-medium text-foreground [overflow-wrap:anywhere]">{detail.partyName}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.claimDate')}</dt>
                  <dd className="tabular-nums text-foreground">{f.date(detail.claimDate)}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.totalNet')}</dt>
                  <dd className="font-medium tabular-nums text-foreground">{f.money(detail.totalNet, bookCurrency)}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.totalVat')}</dt>
                  <dd className="font-medium tabular-nums text-foreground">{f.money(detail.totalVat, bookCurrency)}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.totalAmount')}</dt>
                  <dd className="text-base font-semibold tabular-nums text-foreground">
                    {f.money(detail.totalAmount, bookCurrency)}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-xs text-subtle-foreground">{t('fields.deltaVoucher')}</dt>
                  <dd className="tabular-nums text-foreground [overflow-wrap:anywhere]">
                    {isGlobalOrg && detail.deltaMode === 'keep_open'
                      ? t('intl.deltaModes.keep_open')
                      : t(`deltaModes.${detail.deltaMode}`)}
                    {!isZeroAmount(detail.deltaAmount) ? ` · ${f.money(detail.deltaAmount, bookCurrency)}` : ''}
                  </dd>
                  {detail.payoutAccount && (
                    <dd className="font-mono text-xs text-subtle-foreground">{detail.payoutAccount}</dd>
                  )}
                </div>
              </dl>

              {(showNonCashRisk || showMissingInvoice) && (
                <ProposalSurface
                  as="section"
                  proposed={false}
                  role="alert"
                  className="space-y-2 border-warning/40 bg-warning/10"
                  data-testid="claim-detail-risk-flags"
                >
                  <CoworkerAttribution
                    coworker="finance"
                    badgeLabel={t('flags.badge')}
                    badgeVariant="secondary"
                    source={isGlobalOrg ? t('intl.flags.deterministicSource') : t('flags.deterministicSource')}
                  />
                  <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
                    {showNonCashRisk && (
                      <li data-testid="claim-detail-flag-non-cash">
                        {nonCashFlag?.lineNos && nonCashFlag.lineNos.length > 0
                          ? t('flags.nonCashVatRiskLines', { lines: nonCashFlag.lineNos.join(', ') })
                          : t('flags.nonCashVatRiskGeneric')}
                      </li>
                    )}
                    {showMissingInvoice && (
                      <li data-testid="claim-detail-flag-missing-invoice">
                        {missingInvoiceFlag?.lineNos && missingInvoiceFlag.lineNos.length > 0
                          ? t('flags.missingVatInvoiceLines', { lines: missingInvoiceFlag.lineNos.join(', ') })
                          : t('flags.missingVatInvoiceGeneric')}
                      </li>
                    )}
                  </ul>
                </ProposalSurface>
              )}

              {detail.advanceId && (
                <div className="space-y-1 rounded-xl border bg-muted/20 p-3 text-sm" data-testid="claim-detail-linked-advance">
                  <p className="text-xs font-medium text-muted-foreground">{t('claims.detailLinkedAdvanceHeading')}</p>
                  {linkedAdvance ? (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{linkedAdvance.partyName}</span>
                        <Badge variant={ADVANCE_STATUS_VARIANT[linkedAdvance.status]}>
                          {t(`advanceStatus.${linkedAdvance.status}`)}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{linkedAdvance.purpose}</p>
                      <p className="text-xs text-subtle-foreground tabular-nums">
                        {f.date(linkedAdvance.advanceDate)} · {t('fields.amount')}:{' '}
                        {f.money(linkedAdvance.amount, linkedAdvance.currency)} · {t('fields.remainingShort')}:{' '}
                        {f.money(linkedAdvance.remainingAmount, linkedAdvance.currency)}
                      </p>
                    </div>
                  ) : (
                    <p className="font-mono text-xs text-subtle-foreground">{detail.advanceId.slice(0, 8)}</p>
                  )}
                </div>
              )}

              {(detail.proposalId || detail.settlementJournalEntryId || detail.deltaVoucherId) && (
                <div className="space-y-2 rounded-xl border bg-muted/20 p-3 text-sm" data-testid="claim-detail-posting-links">
                  <p className="text-xs font-medium text-muted-foreground">{t('claims.detailPostingLinksHeading')}</p>
                  <div className="flex flex-wrap items-center gap-3">
                    {detail.proposalId && (
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: detail.proposalId }}
                        className="inline-flex min-h-11 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                        data-testid="claim-detail-proposal-link"
                      >
                        {t('actions.openProposal')}
                      </Link>
                    )}
                    {detail.settlementJournalEntryId && (
                      <Link
                        to="/$slug/ledger"
                        params={{ slug }}
                        className="inline-flex min-h-11 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                        data-testid="claim-detail-ledger-link"
                      >
                        {t('claims.detailSettlementJournal')} ({detail.settlementJournalEntryId.slice(0, 8)}) · {t('claims.detailViewLedger')}
                      </Link>
                    )}
                    {detail.deltaVoucherId && (
                      <Link
                        to="/$slug/vouchers"
                        params={{ slug }}
                        className="inline-flex min-h-11 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                        data-testid="claim-detail-voucher-link"
                      >
                        {t('claims.detailDeltaVoucher')} ({detail.deltaVoucherId.slice(0, 8)}) · {t('claims.detailViewVouchers')}
                      </Link>
                    )}
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('claims.detailLinesHeading', { count: String(detail.lines.length) })}
                </h3>
                <div className="space-y-2.5" data-testid="claim-detail-lines">
                  {detail.lines.map((line) => {
                    const receiptHref = safeReceiptFileHref(line.receiptFileId);
                    const invoiceLabel = [line.invoiceSeries, line.invoiceNumber].filter(Boolean).join('-');
                    return (
                      <div
                        key={line.id}
                        className="space-y-2 rounded-xl border bg-card p-3 text-sm"
                        data-testid={`claim-detail-line-${line.lineNo}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-muted-foreground">
                                {t('claims.detailLineNo', { index: String(line.lineNo) })}
                              </span>
                              <span className="font-mono text-xs text-subtle-foreground">{line.expenseAccount}</span>
                              <Badge variant="outline">{t(`paymentMethods.${line.paymentMethod}`)}</Badge>
                              <Badge variant="secondary">
                                {line.vatDeductible ? t('claims.detailVatDeductibleYes') : t('claims.detailVatDeductibleNo')}
                              </Badge>
                              {!isGlobalOrg && line.vatNonCashRisk && (
                                <Badge variant="warning">{t('flags.nonCashVatRiskShort')}</Badge>
                              )}
                              {line.missingVatInvoice && (
                                <Badge variant="warning">{t('flags.missingVatInvoiceShort')}</Badge>
                              )}
                              {line.purchaseDocumentId && (
                                <Badge variant="outline">
                                  {t('claims.linkedPurchaseDocBadge', { ref: line.purchaseDocumentId.slice(0, 8) })}
                                </Badge>
                              )}
                            </div>
                            <p className="font-medium text-foreground [overflow-wrap:anywhere]">{line.description}</p>
                            <p className="text-xs text-subtle-foreground tabular-nums">{f.date(line.expenseDate)}</p>
                          </div>
                          <div className="text-right tabular-nums">
                            <p className="font-semibold text-foreground">{f.money(line.total, bookCurrency)}</p>
                            <p className="text-xs text-subtle-foreground">
                              {t('fields.totalNet')}: {f.money(line.amountNet, bookCurrency)}
                            </p>
                            {!isZeroAmount(line.vatAmount) && (
                              <p className="text-xs text-subtle-foreground">
                                {t('fields.totalVat')}: {f.money(line.vatAmount, bookCurrency)}
                              </p>
                            )}
                          </div>
                        </div>

                        {(line.vendorName || line.vendorTaxCode || invoiceLabel || line.invoiceDate) && (
                          <div className="flex flex-wrap gap-x-4 gap-y-1 border-t pt-2 text-xs text-muted-foreground">
                            {(line.vendorName || line.vendorTaxCode) && (
                              <span className="min-w-0 [overflow-wrap:anywhere]">
                                {t('claims.detailVendorMeta')}:{' '}
                                {[line.vendorName, line.vendorTaxCode].filter(Boolean).join(' · ')}
                              </span>
                            )}
                            {(invoiceLabel || line.invoiceDate) && (
                              <span className="tabular-nums [overflow-wrap:anywhere]">
                                {t('claims.detailInvoiceMeta')}:{' '}
                                {[invoiceLabel, line.invoiceDate ? f.date(line.invoiceDate) : null]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
                          {receiptHref && line.receiptFileId ? (
                            <a
                              href={receiptHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-busy={openingFileId === line.receiptFileId}
                              className="inline-flex min-h-11 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                              onClick={(e) => {
                                e.preventDefault();
                                void handleOpenReceipt(line.receiptFileId!);
                              }}
                              data-testid={`claim-detail-line-${line.lineNo}-receipt-link`}
                            >
                              {openingFileId === line.receiptFileId ? common('loading') : t('actions.openReceipt')}
                            </a>
                          ) : (
                            <span className="text-xs text-subtle-foreground">{t('claims.detailNoReceipt')}</span>
                          )}
                          {line.purchaseDocumentId && (
                            <Link
                              to="/$slug/documents"
                              params={{ slug }}
                              className="inline-flex min-h-11 items-center text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                              data-testid={`claim-detail-line-${line.lineNo}-doc-link`}
                            >
                              {t('claims.detailViewDocuments')}
                            </Link>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </SheetBody>
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {common('close')}
          </Button>
          {canEdit && detail?.status === 'draft' && onCancelDraft && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                onOpenChange(false);
                onCancelDraft(detail);
              }}
            >
              {t('actions.cancelItem')}
            </Button>
          )}
          {canEdit && detail?.status === 'draft' && onSubmitDraft && (
            <Button
              type="button"
              className="min-h-11"
              onClick={() => {
                onOpenChange(false);
                onSubmitDraft(detail);
              }}
            >
              {t('actions.submitApproval')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

export function AccountingAdvancesPage() {
  const t = useTranslations('accountingAdvances');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();
  const today = useMemo(() => vietnamToday(), []);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('advances');
  const [advanceAgingFilter, setAdvanceAgingFilter] = useState<AdvanceAgingFilter>('all');
  const [advanceStatusFilter, setAdvanceStatusFilter] = useState<EmployeeAdvanceStatusContract | 'all'>('all');
  const [claimStatusFilter, setClaimStatusFilter] = useState<ExpenseClaimStatusContract | 'all'>('all');

  const [newAdvanceOpen, setNewAdvanceOpen] = useState(false);
  const [claimSheetState, setClaimSheetState] = useState<{
    open: boolean;
    kind: ExpenseClaimKindContract;
    advance: EmployeeAdvanceView | null;
  }>({ open: false, kind: 'advance_settlement', advance: null });
  const [refundSheetState, setRefundSheetState] = useState<{
    open: boolean;
    advance: EmployeeAdvanceView | null;
  }>({ open: false, advance: null });
  const [detailClaimId, setDetailClaimId] = useState<string | null>(null);
  const [advanceEffectiveDate, setAdvanceEffectiveDate] = useState(today);
  const [claimEffectiveDate, setClaimEffectiveDate] = useState(today);
  const [refundEffectiveDate, setRefundEffectiveDate] = useState(today);
  const [pendingRefundByAdvance, setPendingRefundByAdvance] = useState<
    Record<string, { proposalId: string; remainingAmount: string }>
  >({});

  const [cancelTarget, setCancelTarget] = useState<
    | { kind: 'advance'; id: string; label: string }
    | { kind: 'claim'; id: string; label: string }
    | null
  >(null);
  const [riskSubmitClaim, setRiskSubmitClaim] = useState<ExpenseClaimView | null>(null);

  const [feedbackNotice, setFeedbackNotice] = useState<{ message: string; proposalId?: string | null } | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const noticeRef = useRef<HTMLDivElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const newAdvanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const newClaimBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastCancelKindRef = useRef<'advance' | 'claim'>('advance');

  const openCancelDialog = (target: { kind: 'advance' | 'claim'; id: string; label: string }) => {
    lastCancelKindRef.current = target.kind;
    setCancelTarget(target);
  };

  const advanceFilterId = useId();
  const claimFilterId = useId();

  const orgCurrency = useOrgCurrency();
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    staleTime: 60_000,
  });
  const orgMatchesSlug = orgQuery.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(orgQuery.data);
  const bookCurrency =
    orgMatchesSlug && orgQuery.data?.baseCurrency
      ? normalizeOrgCurrency(orgQuery.data.baseCurrency)
      : orgCurrency;
  const canEdit = canEnterVoucher(orgQuery.data?.role);

  const advancesInput = useMemo(
    () => ({
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      limit: EMPLOYEE_ADVANCE_LIST_MAX,
    }),
    [entity.legalEntityId],
  );

  const openDisbursedInput = useMemo(
    () => ({
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      status: 'disbursed' as const,
      limit: EMPLOYEE_ADVANCE_LIST_MAX,
    }),
    [entity.legalEntityId],
  );

  const openPartialInput = useMemo(
    () => ({
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      status: 'partially_settled' as const,
      limit: EMPLOYEE_ADVANCE_LIST_MAX,
    }),
    [entity.legalEntityId],
  );

  const claimsInput = useMemo(
    () => ({
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      limit: EMPLOYEE_ADVANCE_LIST_MAX,
    }),
    [entity.legalEntityId],
  );

  const advancesQuery = useQuery({
    ...orpc.advanceRequests.list.queryOptions({ input: advancesInput }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const primaryAdvancesHitLimit = (advancesQuery.data?.items.length ?? 0) >= EMPLOYEE_ADVANCE_LIST_MAX;

  // When the general 200-row list hits the server cap, fetch open statuses separately so long-open
  // disbursed/partially_settled advances are not hidden behind newer settled/cancelled records.
  const openDisbursedQuery = useQuery({
    ...orpc.advanceRequests.list.queryOptions({ input: openDisbursedInput }),
    enabled: entity.ready && primaryAdvancesHitLimit,
    staleTime: 60_000,
  });

  const openPartialQuery = useQuery({
    ...orpc.advanceRequests.list.queryOptions({ input: openPartialInput }),
    enabled: entity.ready && primaryAdvancesHitLimit,
    staleTime: 60_000,
  });

  const claimsQuery = useQuery({
    ...orpc.expenseClaims.list.queryOptions({ input: claimsInput }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const anySheetOpen = newAdvanceOpen || claimSheetState.open || refundSheetState.open;

  const partiesQuery = useQuery({
    ...orpc.parties.pick.queryOptions({ input: { all: true } }),
    enabled: entity.ready && canEdit && anySheetOpen,
    staleTime: 60_000,
  });

  const activeSheetDate =
    refundSheetState.open && isCalendarDate(refundEffectiveDate)
      ? refundEffectiveDate
      : claimSheetState.open && isCalendarDate(claimEffectiveDate)
        ? claimEffectiveDate
        : newAdvanceOpen && isCalendarDate(advanceEffectiveDate)
          ? advanceEffectiveDate
          : today;

  const booksRegimeQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: { ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}), date: activeSheetDate },
    }),
    enabled: entity.ready && canEdit && anySheetOpen,
    staleTime: 60_000,
  });
  const regime: AccountingRegime | undefined = booksRegimeQuery.data?.regime;

  const accountsQuery = useQuery({
    ...orpc.accounts.list.queryOptions({
      input: { ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}), date: activeSheetDate },
    }),
    enabled: entity.ready && canEdit && anySheetOpen,
    staleTime: 60_000,
  });

  const submitKeysRef = useRef<Map<string, string>>(new Map());
  const getSubmitKey = (scope: string): string => {
    const existing = submitKeysRef.current.get(scope);
    if (existing) return existing;
    const created = crypto.randomUUID();
    submitKeysRef.current.set(scope, created);
    return created;
  };

  const submitAdvanceMutation = useMutation({
    mutationFn: async (advanceId: string) =>
      client.inbox.request({
        command: 'finance.advance_request.approve',
        input: { advanceId },
        idempotencyKey: getSubmitKey(`advance:${advanceId}`),
      }),
    onSuccess: async (_data, advanceId) => {
      submitKeysRef.current.delete(`advance:${advanceId}`);
      setFeedbackError(null);
      setFeedbackNotice({ message: t('feedback.advanceSubmitted') });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
      ]);
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(errorMessage(err));
    },
  });

  const cancelAdvanceMutation = useMutation({
    mutationFn: async (advanceId: string) => client.advanceRequests.cancel({ advanceId }),
    onSuccess: async () => {
      setFeedbackError(null);
      setFeedbackNotice({ message: t('feedback.advanceCancelled') });
      await queryClient.invalidateQueries({ queryKey: orpc.advanceRequests.list.key() });
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(errorMessage(err));
    },
  });

  const submitClaimMutation = useMutation({
    mutationFn: async (vars: { claimId: string; acknowledgeNonCashVatRisk: boolean }) =>
      client.inbox.request({
        command: 'finance.expense_claim.approve',
        input: vars,
        idempotencyKey: getSubmitKey(`claim:${vars.claimId}:${vars.acknowledgeNonCashVatRisk ? 'ack' : 'noack'}`),
      }),
    onSuccess: async (_data, vars) => {
      submitKeysRef.current.delete(`claim:${vars.claimId}:${vars.acknowledgeNonCashVatRisk ? 'ack' : 'noack'}`);
      setFeedbackError(null);
      setFeedbackNotice({ message: t('feedback.claimSubmitted') });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.get.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
      ]);
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(errorMessage(err));
    },
  });

  const cancelClaimMutation = useMutation({
    mutationFn: async (claimId: string) => client.expenseClaims.cancel({ claimId }),
    onSuccess: async () => {
      setFeedbackError(null);
      setFeedbackNotice({ message: t('feedback.claimCancelled') });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.expenseClaims.get.key() }),
      ]);
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(errorMessage(err));
    },
  });

  const resetMutationsRef = useRef(() => {
    submitAdvanceMutation.reset();
    cancelAdvanceMutation.reset();
    submitClaimMutation.reset();
    cancelClaimMutation.reset();
  });
  resetMutationsRef.current = () => {
    submitAdvanceMutation.reset();
    cancelAdvanceMutation.reset();
    submitClaimMutation.reset();
    cancelClaimMutation.reset();
  };

  // Clean state reset when switching legal entity (#10103).
  useEffect(() => {
    setAdvanceAgingFilter('all');
    setAdvanceStatusFilter('all');
    setClaimStatusFilter('all');
    setNewAdvanceOpen(false);
    setClaimSheetState({ open: false, kind: 'advance_settlement', advance: null });
    setRefundSheetState({ open: false, advance: null });
    setDetailClaimId(null);
    setPendingRefundByAdvance({});
    setCancelTarget(null);
    setRiskSubmitClaim(null);
    setFeedbackNotice(null);
    setFeedbackError(null);
    resetMutationsRef.current();
  }, [entity.legalEntityId]);

  useEffect(() => {
    if (feedbackNotice && noticeRef.current) {
      noticeRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      noticeRef.current.focus?.({ preventScroll: true });
    }
  }, [feedbackNotice]);

  useEffect(() => {
    if (feedbackError && errorRef.current) {
      errorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      errorRef.current.focus?.({ preventScroll: true });
    }
  }, [feedbackError]);

  const advances = useMemo(() => {
    const base = advancesQuery.data?.items ?? [];
    if (!primaryAdvancesHitLimit) return base;
    return mergeAdvancesById(
      base,
      openDisbursedQuery.data?.items ?? [],
      openPartialQuery.data?.items ?? [],
    );
  }, [
    advancesQuery.data?.items,
    primaryAdvancesHitLimit,
    openDisbursedQuery.data?.items,
    openPartialQuery.data?.items,
  ]);
  const openSupplementLoading =
    primaryAdvancesHitLimit && (openDisbursedQuery.isPending || openPartialQuery.isPending);
  const openSupplementError = primaryAdvancesHitLimit
    ? (openDisbursedQuery.error ?? openPartialQuery.error ?? null)
    : null;
  const openSupplementFetching = openDisbursedQuery.isFetching || openPartialQuery.isFetching;
  const refetchFailedOpenSupplements = () => {
    const tasks: Array<Promise<unknown>> = [];
    if (openDisbursedQuery.isError) tasks.push(openDisbursedQuery.refetch());
    if (openPartialQuery.isError) tasks.push(openPartialQuery.refetch());
    return Promise.all(tasks);
  };
  const openAdvancesTruncated =
    (openDisbursedQuery.data?.items.length ?? 0) >= EMPLOYEE_ADVANCE_LIST_MAX ||
    (openPartialQuery.data?.items.length ?? 0) >= EMPLOYEE_ADVANCE_LIST_MAX;
  const activeViewMayBeTruncated =
    !openSupplementLoading &&
    !openSupplementError &&
    (advanceAgingFilter === 'all' && (advanceStatusFilter === 'all' || !isOpenAdvanceStatus(advanceStatusFilter))
      ? primaryAdvancesHitLimit
      : openAdvancesTruncated);
  const claims = useMemo(() => claimsQuery.data?.items ?? [], [claimsQuery.data?.items]);
  const claimsHitLimit = claims.length >= EMPLOYEE_ADVANCE_LIST_MAX;

  const openAdvances = useMemo(
    () => advances.filter((adv) => isOpenAdvanceStatus(adv.status)),
    [advances],
  );

  const agingSummary = useMemo(
    () => summarizeAdvanceAging(advances, today),
    [advances, today],
  );

  const filteredAdvances = useMemo(() => {
    const aged = filterAdvancesByAging(advances, advanceAgingFilter, today);
    if (advanceStatusFilter === 'all') return aged;
    return aged.filter((adv) => adv.status === advanceStatusFilter);
  }, [advances, advanceAgingFilter, advanceStatusFilter, today]);

  const hasActiveAdvanceFilters = advanceAgingFilter !== 'all' || advanceStatusFilter !== 'all';

  const handleSelectAgingFilter = (nextFilter: AdvanceAgingFilter) => {
    setAdvanceAgingFilter(nextFilter);
    if (
      nextFilter !== 'all' &&
      advanceStatusFilter !== 'all' &&
      !isOpenAdvanceStatus(advanceStatusFilter)
    ) {
      setAdvanceStatusFilter('all');
    }
  };

  const handleSelectStatusFilter = (nextStatus: EmployeeAdvanceStatusContract | 'all') => {
    setAdvanceStatusFilter(nextStatus);
    if (
      nextStatus !== 'all' &&
      !isOpenAdvanceStatus(nextStatus) &&
      advanceAgingFilter !== 'all'
    ) {
      setAdvanceAgingFilter('all');
    }
  };

  const handleExportAdvancesCsv = () => {
    const csv = buildAdvancesCsv(filteredAdvances, {
      asOfDate: today,
      labels: {
        headers: {
          reference: t('csv.headers.reference'),
          employee: t('csv.headers.employee'),
          advanceDate: t('csv.headers.advanceDate'),
          dueDate: t('csv.headers.dueDate'),
          purpose: t('csv.headers.purpose'),
          currency: t('csv.headers.currency'),
          requestedAmount: t('csv.headers.requestedAmount'),
          disbursedAmount: t('csv.headers.disbursedAmount'),
          settledAmount: t('csv.headers.settledAmount'),
          remainingBalance: t('csv.headers.remainingBalance'),
          status: t('csv.headers.status'),
          refundStatus: t('csv.headers.refundStatus'),
          daysOpen: t('csv.headers.daysOpen'),
          overdue: t('csv.headers.overdue'),
        },
        statusLabels: {
          draft: t('advanceStatus.draft'),
          pending_approval: t('advanceStatus.pending_approval'),
          disbursed: t('advanceStatus.disbursed'),
          partially_settled: t('advanceStatus.partially_settled'),
          settled: t('advanceStatus.settled'),
          cancelled: t('advanceStatus.cancelled'),
        },
        refundStatusLabels: {
          not_applicable: t('csv.refundStatus.not_applicable'),
          unrefunded: t('csv.refundStatus.unrefunded'),
          partially_settled_or_refunded: t('csv.refundStatus.partially_settled_or_refunded'),
          settled_or_refunded: t('csv.refundStatus.settled_or_refunded'),
        },
        yesLabel: t('csv.yes'),
        noLabel: t('csv.no'),
      },
    });
    downloadAdvancesCsv(advancesCsvFilename(advanceAgingFilter, slug, today, advanceStatusFilter, isGlobalOrg), csv);
  };

  const handleExportClaimsCsv = () => {
    const csv = buildExpenseClaimsCsv(filteredClaims, {
      currency: bookCurrency,
      isGlobalPack: isGlobalOrg,
      labels: {
        headers: {
          reference: t('csv.claimsHeaders.reference'),
          title: t('csv.claimsHeaders.title'),
          employee: t('csv.claimsHeaders.employee'),
          kind: t('csv.claimsHeaders.kind'),
          claimDate: t('csv.claimsHeaders.claimDate'),
          linkedAdvance: t('csv.claimsHeaders.linkedAdvance'),
          currency: t('csv.claimsHeaders.currency'),
          totalNet: t('csv.claimsHeaders.totalNet'),
          totalVat: t('csv.claimsHeaders.totalVat'),
          totalAmount: t('csv.claimsHeaders.totalAmount'),
          deltaAmount: t('csv.claimsHeaders.deltaAmount'),
          deltaMode: t('csv.claimsHeaders.deltaMode'),
          payoutAccount: t('csv.claimsHeaders.payoutAccount'),
          vatNonCashRisk: t('csv.claimsHeaders.vatNonCashRisk'),
          missingInvoice: t('csv.claimsHeaders.missingInvoice'),
          status: t('csv.claimsHeaders.status'),
        },
        kindLabels: {
          advance_settlement: isGlobalOrg
            ? t('intl.claimKinds.advance_settlement')
            : t('claimKinds.advance_settlement'),
          direct_reimbursement: t('claimKinds.direct_reimbursement'),
        },
        deltaModeLabels: {
          none: t('deltaModes.none'),
          keep_open: isGlobalOrg ? t('intl.deltaModes.keep_open') : t('deltaModes.keep_open'),
          refund_now: t('deltaModes.refund_now'),
          payout_now: t('deltaModes.payout_now'),
        },
        statusLabels: {
          draft: t('claimStatus.draft'),
          pending_approval: t('claimStatus.pending_approval'),
          approved: t('claimStatus.approved'),
          rejected: t('claimStatus.rejected'),
          cancelled: t('claimStatus.cancelled'),
        },
        yesLabel: t('csv.yes'),
        noLabel: t('csv.no'),
      },
    });
    downloadAdvancesCsv(claimsCsvFilename(claimStatusFilter, slug, today, isGlobalOrg), csv);
  };

  const filteredClaims = useMemo(
    () =>
      claimStatusFilter === 'all' ? claims : claims.filter((claim) => claim.status === claimStatusFilter),
    [claims, claimStatusFilter],
  );

  const kpis = useMemo(
    () => computeAdvancesKpis(advances, claims, { isGlobalPack: isGlobalOrg }),
    [advances, claims, isGlobalOrg],
  );

  const accountsLoading = accountsQuery.isPending || booksRegimeQuery.isPending;

  const cashBankAccounts = useMemo<AccountOption[]>(() => {
    if (accountsQuery.isPending || (regime === undefined && booksRegimeQuery.isPending)) {
      return [];
    }
    const list = (accountsQuery.data ?? [])
      .filter((a) => a.active && isCashOrBankPayoutAccount(a.code, regime))
      .map((a) => ({ code: a.code, name: a.name }));
    if (list.length > 0) return list;
    if (regime !== undefined && isInternationalRegime(regime)) {
      return [
        { code: cashRootOf('cash_receipt', regime), name: t('defaults.intlCashAccount') },
        { code: cashRootOf('bank_credit', regime), name: t('defaults.intlBankAccount') },
      ];
    }
    if (isGlobalOrg && regime === undefined) {
      return [
        { code: '1000', name: t('defaults.intlCashAccount') },
        { code: '1010', name: t('defaults.intlBankAccount') },
      ];
    }
    return [
      { code: '1111', name: t('defaults.cashAccount') },
      { code: '1121', name: t('defaults.bankAccount') },
    ];
  }, [accountsQuery.data, accountsQuery.isPending, booksRegimeQuery.isPending, isGlobalOrg, regime, t]);

  const expenseAccounts = useMemo<AccountOption[]>(() => {
    if (accountsQuery.isPending || (regime === undefined && booksRegimeQuery.isPending)) {
      return [];
    }
    const list = (accountsQuery.data ?? [])
      .filter((a) => a.active && isClaimExpenseAccount(a.code, regime))
      .map((a) => ({ code: a.code, name: a.name }));
    if (list.length > 0) return list;
    if (regime !== undefined && isInternationalRegime(regime)) {
      return [
        { code: '6200', name: t('defaults.adminExpenseAccount') },
        { code: '6100', name: t('defaults.salesExpenseAccount') },
        { code: '6300', name: t('defaults.intlOperatingExpenseAccount') },
      ];
    }
    if (isGlobalOrg && regime === undefined) {
      return [
        { code: '6200', name: t('defaults.adminExpenseAccount') },
        { code: '6100', name: t('defaults.salesExpenseAccount') },
        { code: '6300', name: t('defaults.intlOperatingExpenseAccount') },
      ];
    }
    return [
      { code: '6422', name: t('defaults.adminExpenseAccount') },
      { code: '6421', name: t('defaults.salesExpenseAccount') },
    ];
  }, [accountsQuery.data, accountsQuery.isPending, booksRegimeQuery.isPending, isGlobalOrg, regime, t]);

  const parties = useMemo<PartyOption[]>(
    () => (partiesQuery.data?.items ?? []).map((p) => ({ id: p.id, name: p.name })),
    [partiesQuery.data?.items],
  );

  const advancesHead = [
    t('fields.employee'),
    t('fields.advanceDate'),
    t('fields.purpose'),
    t('fields.amountAndRemaining'),
    t('fields.status'),
    t('fields.actions'),
  ];

  const claimsHead = [
    t('fields.employeeAndTitle'),
    t('fields.claimKind'),
    t('fields.totalAndDelta'),
    t('fields.riskFlags'),
    t('fields.status'),
    t('fields.actions'),
  ];

  return (
    <PageCanvas>
      <PageHeader
        title={isGlobalOrg ? t('intl.title') : t('title')}
        subtitle={t('subtitle')}
        actions={
          canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                ref={newAdvanceBtnRef}
                type="button"
                className="min-h-11"
                onClick={() => setNewAdvanceOpen(true)}
                data-testid="open-new-advance-btn"
              >
                {t('actions.newAdvance')}
              </Button>
              <Button
                ref={newClaimBtnRef}
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() =>
                  setClaimSheetState({ open: true, kind: 'direct_reimbursement', advance: null })
                }
                data-testid="open-new-claim-btn"
              >
                {t('actions.newClaim')}
              </Button>
            </div>
          ) : undefined
        }
      />

      {feedbackNotice && (
        <div ref={noticeRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-none" data-testid="advances-feedback-notice">
          <Notice>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{feedbackNotice.message}</span>
              {feedbackNotice.proposalId && (
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: feedbackNotice.proposalId }}
                  className="inline-flex min-h-11 items-center font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                  data-testid="feedback-proposal-link"
                >
                  {t('actions.openProposal')}
                </Link>
              )}
            </div>
          </Notice>
        </div>
      )}
      {feedbackError && (
        <div ref={errorRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-none" data-testid="advances-feedback-error">
          <ErrorText>{feedbackError}</ErrorText>
        </div>
      )}

      <StatStrip columns={isGlobalOrg ? 3 : 4} className="mb-6" data-testid="advances-kpi-strip">
        <StatCard
          className="min-w-0 accounting-card-hover"
          label={isGlobalOrg ? t('intl.kpis.openAdvances') : t('kpis.openAdvances')}
          value={
            <span className="block break-words text-base sm:text-xl lg:text-2xl">
              {f.money(kpis.openAdvanceTotal, bookCurrency)}
            </span>
          }
          hint={t('kpis.openAdvancesHint', { count: String(kpis.openAdvanceCount) })}
          data-testid="kpi-open-141"
        />
        <StatCard
          className="min-w-0 accounting-card-hover"
          label={t('kpis.overdue')}
          value={<span className="block text-base sm:text-xl lg:text-2xl">{kpis.overdueCount}</span>}
          hint={isGlobalOrg ? t('intl.kpis.overdueHint') : t('kpis.overdueHint')}
          data-testid="kpi-overdue-141"
        />
        <StatCard
          className="min-w-0 accounting-card-hover"
          label={t('kpis.pendingClaims')}
          value={<span className="block text-base sm:text-xl lg:text-2xl">{kpis.pendingClaimsCount}</span>}
          hint={t('kpis.pendingClaimsHint')}
          data-testid="kpi-pending-claims"
        />
        {!isGlobalOrg && (
          <StatCard
            className="min-w-0 accounting-card-hover"
            label={t('kpis.vatRisk')}
            value={<span className="block text-base sm:text-xl lg:text-2xl">{kpis.vatRiskCount}</span>}
            hint={t('kpis.vatRiskHint')}
            data-testid="kpi-vat-risk-5m"
          />
        )}
      </StatStrip>

      <AdvancesLyFlagsPanel advances={advances} claims={claims} isGlobalOrg={isGlobalOrg} />

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as WorkspaceTab)}
        className="space-y-4"
      >
        <TabsList>
          <TabsTrigger value="advances" className="min-h-11 md:min-h-0" data-testid="tab-advances">
            {t(isGlobalOrg ? 'intl.tabs.advances' : 'tabs.advances', { count: String(advances.length) })}
          </TabsTrigger>
          <TabsTrigger value="claims" className="min-h-11 md:min-h-0" data-testid="tab-claims">
            {t('tabs.claims', { count: String(claims.length) })}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="advances" className="space-y-4 accounting-entry-reveal">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <div
                role="group"
                aria-label={t('filters.agingGroupLabel')}
                className="flex flex-wrap items-center gap-1.5"
                data-testid="advances-aging-filters"
              >
                {ADVANCE_AGING_FILTERS.map((key) => {
                  const active = advanceAgingFilter === key;
                  return (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={active ? 'default' : 'outline'}
                      aria-pressed={active}
                      className="min-h-11"
                      onClick={() => handleSelectAgingFilter(key)}
                      data-testid={`advances-aging-filter-${key}`}
                    >
                      {key === 'all' &&
                        (openSupplementLoading || openSupplementError
                          ? t('filters.agingAllLoading')
                          : t('filters.agingAll', { count: String(agingSummary.all) }))}
                      {key === 'open' &&
                        (openSupplementLoading || openSupplementError
                          ? t('filters.agingOpenLoading')
                          : t('filters.agingOpen', { count: String(agingSummary.open) }))}
                      {key === 'overdue_30d' && (
                        <>
                          <span>{t('filters.agingOverdue30d')}</span>
                          {!openSupplementLoading && !openSupplementError && (
                            <Badge
                              variant={active ? 'secondary' : agingSummary.overdue30d > 0 ? 'warning' : 'secondary'}
                              className="ml-1.5 tabular-nums"
                              data-testid="advances-overdue-count-badge"
                            >
                              {agingSummary.overdue30d}
                            </Badge>
                          )}
                        </>
                      )}
                    </Button>
                  );
                })}
              </div>

              <div className="w-full max-w-xs space-y-1 sm:w-56">
                <Label htmlFor={advanceFilterId}>{t('filters.statusLabel')}</Label>
                <NativeSelect
                  id={advanceFilterId}
                  className="w-full min-h-11"
                  value={advanceStatusFilter}
                  onChange={(e) =>
                    handleSelectStatusFilter(e.target.value as EmployeeAdvanceStatusContract | 'all')
                  }
                >
                  <NativeSelectOption value="all">{t('filters.allStatuses')}</NativeSelectOption>
                  {ADVANCE_STATUS_ORDER.map((status) => (
                    <NativeSelectOption key={status} value={status}>
                      {t(`advanceStatus.${status}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {advances.length > 0 && !openSupplementLoading && !openSupplementError && (
                <p
                  className="text-xs text-subtle-foreground tabular-nums"
                  aria-live="polite"
                  data-testid="advances-showing-count"
                >
                  {t('filters.showingCount', {
                    shown: String(filteredAdvances.length),
                    total: String(advances.length),
                  })}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={
                  advancesQuery.isPending ||
                  openSupplementLoading ||
                  openSupplementError !== null ||
                  filteredAdvances.length === 0
                }
                aria-label={t(isGlobalOrg ? 'intl.actions.exportCsvAria' : 'actions.exportCsvAria', { count: String(filteredAdvances.length) })}
                onClick={handleExportAdvancesCsv}
                data-testid="advances-export-csv-btn"
              >
                {t('actions.exportCsv')}
              </Button>
            </div>
          </div>

          {activeViewMayBeTruncated && (
            <div data-testid="advances-truncated-notice">
              <Notice>{t('filters.truncatedNotice', { limit: String(EMPLOYEE_ADVANCE_LIST_MAX) })}</Notice>
            </div>
          )}

          {advancesQuery.isError ? (
            <LoadError
              error={advancesQuery.error}
              refetch={advancesQuery.refetch}
              isFetching={advancesQuery.isFetching}
            />
          ) : openSupplementError ? (
            <div data-testid="advances-supplement-error">
              <LoadError
                error={openSupplementError}
                refetch={refetchFailedOpenSupplements}
                isFetching={openSupplementFetching}
              />
            </div>
          ) : advancesQuery.isPending || openSupplementLoading ? (
            <TableSkeleton columns={6} rows={5} rowClassName="min-h-11 py-2" />
          ) : filteredAdvances.length === 0 ? (
            <Empty
              title={
                hasActiveAdvanceFilters
                  ? t('empty.advancesFilteredTitle')
                  : isGlobalOrg
                    ? t('intl.empty.advancesTitle')
                    : t('empty.advancesTitle')
              }
              hint={
                hasActiveAdvanceFilters
                  ? t('empty.advancesFilteredDescription')
                  : isGlobalOrg
                    ? t('intl.empty.advancesDescription')
                    : t('empty.advancesDescription')
              }
              action={
                hasActiveAdvanceFilters ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setAdvanceAgingFilter('all');
                      setAdvanceStatusFilter('all');
                    }}
                    data-testid="advances-clear-filters-btn"
                  >
                    {t('filters.clearFilters')}
                  </Button>
                ) : canEdit ? (
                  <Button type="button" className="min-h-11" onClick={() => setNewAdvanceOpen(true)}>
                    {t('actions.newAdvance')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
            <DataTable head={advancesHead} stacked>
              {filteredAdvances.map((adv) => {
                const canSettle = isOpenAdvanceStatus(adv.status);
                const overdueFlag = canSettle
                  ? adv.lyFlags.find((flag) => flag.code === 'overdue_advance_141')
                  : undefined;
                const daysOpen = canSettle ? computeAdvanceDaysOpen(adv.advanceDate, today) : 0;
                const isOverdue30d = isAdvanceOverdue30d(adv, today);
                const pendingEntry = canSettle ? pendingRefundByAdvance[adv.id] : undefined;
                const pendingRefundProposalId =
                  pendingEntry && pendingEntry.remainingAmount === adv.remainingAmount
                    ? pendingEntry.proposalId
                    : undefined;
                return (
                  <TableRow key={adv.id} data-testid="advance-row">
                    <TableCell className="font-medium" data-label={t('fields.employee')}>
                      {adv.partyName}
                    </TableCell>
                    <TableCell className="tabular-nums" data-label={t('fields.advanceDate')}>
                      <div>{f.date(adv.advanceDate)}</div>
                      {adv.dueDate && (
                        <div className="text-xs text-subtle-foreground">
                          {t('fields.dueShort', { date: f.date(adv.dueDate) })}
                        </div>
                      )}
                      {canSettle && (
                        <div className="text-xs text-subtle-foreground" data-testid="advance-days-open">
                          {t('fields.daysOpenShort', { days: String(daysOpen) })}
                        </div>
                      )}
                    </TableCell>
                    <TableCell data-label={t('fields.purpose')}>
                      <div className="max-w-xs break-words">{adv.purpose}</div>
                      <div className="text-xs text-subtle-foreground font-mono">{adv.payoutAccount}</div>
                    </TableCell>
                    <TableCell className="tabular-nums" data-label={t('fields.amountAndRemaining')}>
                      <div className="font-medium">{f.money(adv.amount, adv.currency)}</div>
                      <div className="text-xs text-subtle-foreground">
                        {t('fields.remainingShort')}: {f.money(adv.remainingAmount, adv.currency)}
                      </div>
                      {!isZeroAmount(adv.settledAmount) && (
                        <div className="text-xs text-subtle-foreground">
                          {t('fields.settledShort')}: {f.money(adv.settledAmount, adv.currency)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell data-label={t('fields.status')}>
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge variant={ADVANCE_STATUS_VARIANT[adv.status]} className="accounting-status-badge">
                          {t(`advanceStatus.${adv.status}`)}
                        </Badge>
                        {pendingRefundProposalId && (
                          <Badge variant="warning" data-testid="advance-refund-pending-badge">
                            {t('returnRefund.pendingBadge')}
                          </Badge>
                        )}
                        {overdueFlag ? (
                          <Badge
                            variant="warning"
                            className="accounting-status-badge"
                            data-testid="advance-overdue-badge"
                          >
                            {t('flags.overdueBadge', { days: String(overdueFlag.daysOverdue ?? 0) })}
                          </Badge>
                        ) : isOverdue30d ? (
                          <Badge
                            variant="warning"
                            className="accounting-status-badge"
                            data-testid="advance-overdue-badge"
                          >
                            {t('flags.overdue30dBadge', { days: String(daysOpen) })}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell data-label={t('fields.actions')}>
                      <div className="flex flex-wrap items-center gap-2">
                        {canEdit && adv.status === 'draft' && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 md:min-h-0"
                              loading={submitAdvanceMutation.isPending && submitAdvanceMutation.variables === adv.id}
                              aria-label={t('actions.scopedLabel', {
                                action: t('actions.submitApproval'),
                                target: adv.partyName,
                              })}
                              onClick={() => submitAdvanceMutation.mutate(adv.id)}
                              data-testid="advance-submit-btn"
                            >
                              {t('actions.submitApproval')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 md:min-h-0"
                              aria-label={t('actions.scopedLabel', {
                                action: t('actions.cancelItem'),
                                target: adv.partyName,
                              })}
                              onClick={() =>
                                openCancelDialog({ kind: 'advance', id: adv.id, label: adv.partyName })
                              }
                            >
                              {t('actions.cancelItem')}
                            </Button>
                          </>
                        )}
                        {adv.status === 'pending_approval' && adv.proposalId && (
                          <Link
                            to="/$slug/inbox/$id"
                            params={{ slug, id: adv.proposalId }}
                            aria-label={t('actions.scopedLabel', {
                              action: t('actions.openProposal'),
                              target: adv.partyName,
                            })}
                            className={buttonVariants({
                              variant: 'outline',
                              size: 'sm',
                              className: 'min-h-11 md:min-h-0',
                            })}
                          >
                            {t('actions.openProposal')}
                          </Link>
                        )}
                        {canEdit && canSettle && (
                          <>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 md:min-h-0"
                              aria-label={t('actions.scopedLabel', {
                                action: t('actions.settleAdvance'),
                                target: adv.partyName,
                              })}
                              onClick={() =>
                                setClaimSheetState({ open: true, kind: 'advance_settlement', advance: adv })
                              }
                              data-testid="advance-settle-btn"
                            >
                              {t('actions.settleAdvance')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 md:min-h-0"
                              aria-label={t('actions.scopedLabel', {
                                action: t('actions.returnCashRefund'),
                                target: adv.partyName,
                              })}
                              onClick={() => setRefundSheetState({ open: true, advance: adv })}
                              data-testid="advance-refund-btn"
                            >
                              {t('actions.returnCashRefund')}
                            </Button>
                            {pendingRefundProposalId && (
                              <Link
                                to="/$slug/inbox/$id"
                                params={{ slug, id: pendingRefundProposalId }}
                                aria-label={t('actions.scopedLabel', {
                                  action: t('actions.openProposal'),
                                  target: adv.partyName,
                                })}
                                className={buttonVariants({
                                  variant: 'outline',
                                  size: 'sm',
                                  className: 'min-h-11 md:min-h-0',
                                })}
                                data-testid="advance-refund-proposal-link"
                              >
                                {t('actions.openProposal')}
                              </Link>
                            )}
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
            </div>
          )}
        </TabsContent>

        <TabsContent value="claims" className="space-y-4 accounting-entry-reveal">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="w-full max-w-xs space-y-1">
              <Label htmlFor={claimFilterId}>{t('filters.statusLabel')}</Label>
              <NativeSelect
                id={claimFilterId}
                className="w-full min-h-11"
                value={claimStatusFilter}
                onChange={(e) =>
                  setClaimStatusFilter(e.target.value as ExpenseClaimStatusContract | 'all')
                }
              >
                <NativeSelectOption value="all">{t('filters.allStatuses')}</NativeSelectOption>
                {CLAIM_STATUS_ORDER.map((status) => (
                  <NativeSelectOption key={status} value={status}>
                    {t(`claimStatus.${status}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {claims.length > 0 && !claimsQuery.isPending && (
                <p
                  className="text-xs text-subtle-foreground tabular-nums"
                  aria-live="polite"
                  data-testid="claims-showing-count"
                >
                  {t('claims.showingCount', {
                    shown: String(filteredClaims.length),
                    total: String(claims.length),
                  })}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={claimsQuery.isPending || filteredClaims.length === 0}
                aria-label={t(isGlobalOrg ? 'intl.actions.exportClaimsCsvAria' : 'actions.exportClaimsCsvAria', {
                  count: String(filteredClaims.length),
                })}
                onClick={handleExportClaimsCsv}
                data-testid="claims-export-csv-btn"
              >
                {t('actions.exportClaimsCsv')}
              </Button>
            </div>
          </div>

          {claimsHitLimit && (
            <div data-testid="claims-truncated-notice">
              <Notice>{t('claims.truncatedNotice', { limit: String(EMPLOYEE_ADVANCE_LIST_MAX) })}</Notice>
            </div>
          )}

          {claimsQuery.isError ? (
            <LoadError
              error={claimsQuery.error}
              refetch={claimsQuery.refetch}
              isFetching={claimsQuery.isFetching}
            />
          ) : claimsQuery.isPending ? (
            <TableSkeleton columns={6} rows={5} rowClassName="min-h-11 py-2" />
          ) : filteredClaims.length === 0 ? (
            <Empty
              title={t('empty.claimsTitle')}
              hint={isGlobalOrg ? t('intl.empty.claimsDescription') : t('empty.claimsDescription')}
              action={
                canEdit ? (
                  <Button
                    type="button"
                    className="min-h-11"
                    onClick={() =>
                      setClaimSheetState({ open: true, kind: 'direct_reimbursement', advance: null })
                    }
                  >
                    {t('actions.newClaim')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
            <DataTable head={claimsHead} stacked>
              {filteredClaims.map((claim) => (
                <TableRow key={claim.id} data-testid="claim-row">
                  <TableCell className="min-w-0" data-label={t('fields.employeeAndTitle')}>
                    <button
                      type="button"
                      className="min-h-11 text-left font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 [overflow-wrap:anywhere]"
                      onClick={() => setDetailClaimId(claim.id)}
                      data-testid="claim-title-btn"
                    >
                      {claim.title}
                    </button>
                    <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                      {claim.partyName} · <span className="tabular-nums">{f.date(claim.claimDate)}</span>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('fields.claimKind')}>
                    <Badge variant="secondary">
                      {isGlobalOrg && claim.kind === 'advance_settlement'
                        ? t('intl.claimKinds.advance_settlement')
                        : t(`claimKinds.${claim.kind}`)}
                    </Badge>
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('fields.totalAndDelta')}>
                    <div className="font-medium">{f.money(claim.totalAmount, bookCurrency)}</div>
                    <div className="text-xs text-subtle-foreground">
                      {isGlobalOrg && claim.deltaMode === 'keep_open'
                        ? t('intl.deltaModes.keep_open')
                        : t(`deltaModes.${claim.deltaMode}`)}{' '}
                      · {f.money(claim.deltaAmount, bookCurrency)}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('fields.riskFlags')}>
                    <div className="flex flex-wrap items-center gap-1">
                      {!isGlobalOrg && claim.hasVatNonCashRisk && (
                        <Badge variant="warning">{t('flags.nonCashVatRiskShort')}</Badge>
                      )}
                      {claim.hasMissingInvoice && (
                        <Badge variant="warning">{t('flags.missingVatInvoiceShort')}</Badge>
                      )}
                      {(isGlobalOrg || !claim.hasVatNonCashRisk) && !claim.hasMissingInvoice && (
                        <span className="text-xs text-subtle-foreground">{t('common.none')}</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('fields.status')}>
                    <Badge variant={CLAIM_STATUS_VARIANT[claim.status]} className="accounting-status-badge">
                      {t(`claimStatus.${claim.status}`)}
                    </Badge>
                  </TableCell>
                  <TableCell data-label={t('fields.actions')}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-0"
                        aria-label={t('actions.scopedLabel', {
                          action: t('actions.viewClaimDetail'),
                          target: claim.title,
                        })}
                        onClick={() => setDetailClaimId(claim.id)}
                        data-testid="claim-view-btn"
                      >
                        {t('actions.viewClaimDetail')}
                      </Button>
                      {canEdit && claim.status === 'draft' && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11 md:min-h-0"
                            loading={
                              submitClaimMutation.isPending &&
                              submitClaimMutation.variables?.claimId === claim.id
                            }
                            aria-label={t('actions.scopedLabel', {
                              action: t('actions.submitApproval'),
                              target: claim.title,
                            })}
                            onClick={() => {
                              if (!isGlobalOrg && claim.hasVatNonCashRisk) {
                                setRiskSubmitClaim(claim);
                              } else {
                                submitClaimMutation.mutate({
                                  claimId: claim.id,
                                  acknowledgeNonCashVatRisk: false,
                                });
                              }
                            }}
                            data-testid="claim-submit-btn"
                          >
                            {t('actions.submitApproval')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 md:min-h-0"
                            aria-label={t('actions.scopedLabel', {
                              action: t('actions.cancelItem'),
                              target: claim.title,
                            })}
                            onClick={() =>
                              openCancelDialog({ kind: 'claim', id: claim.id, label: claim.title })
                            }
                          >
                            {t('actions.cancelItem')}
                          </Button>
                        </>
                      )}
                      {claim.status === 'pending_approval' && claim.proposalId && (
                        <Link
                          to="/$slug/inbox/$id"
                          params={{ slug, id: claim.proposalId }}
                          aria-label={t('actions.scopedLabel', {
                            action: t('actions.openProposal'),
                            target: claim.title,
                          })}
                          className={buttonVariants({
                            variant: 'outline',
                            size: 'sm',
                            className: 'min-h-11 md:min-h-0',
                          })}
                        >
                          {t('actions.openProposal')}
                        </Link>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
            </div>
          )}
        </TabsContent>
      </Tabs>

      <NewAdvanceSheet
        open={newAdvanceOpen}
        onOpenChange={setNewAdvanceOpen}
        parties={parties}
        cashBankAccounts={cashBankAccounts}
        accountsLoading={accountsLoading}
        regime={regime}
        bookCurrency={bookCurrency}
        isGlobalOrg={isGlobalOrg}
        legalEntityId={entity.legalEntityId}
        defaultDate={today}
        onDateChange={setAdvanceEffectiveDate}
        onCompleted={(msg) => {
          setFeedbackError(null);
          setFeedbackNotice({ message: msg });
        }}
      />

      <NewExpenseClaimSheet
        open={claimSheetState.open}
        onOpenChange={(open) => setClaimSheetState((prev) => ({ ...prev, open }))}
        initialKind={claimSheetState.kind}
        initialAdvance={claimSheetState.advance}
        openAdvances={openAdvances}
        parties={parties}
        cashBankAccounts={cashBankAccounts}
        expenseAccounts={expenseAccounts}
        accountsLoading={accountsLoading}
        regime={regime}
        bookCurrency={bookCurrency}
        isGlobalOrg={isGlobalOrg}
        orgVerified={orgMatchesSlug}
        legalEntityId={entity.legalEntityId}
        defaultDate={today}
        onDateChange={setClaimEffectiveDate}
        onCompleted={(msg) => {
          setFeedbackError(null);
          setFeedbackNotice({ message: msg });
        }}
      />

      <ReturnCashRefundSheet
        open={refundSheetState.open}
        onOpenChange={(open) => setRefundSheetState((prev) => ({ ...prev, open }))}
        advance={refundSheetState.advance}
        cashBankAccounts={cashBankAccounts}
        accountsLoading={accountsLoading}
        regime={regime}
        bookCurrency={bookCurrency}
        isGlobalOrg={isGlobalOrg}
        defaultDate={today}
        onDateChange={setRefundEffectiveDate}
        onCompleted={({ advanceId, proposalId, remainingAmount, message }) => {
          setFeedbackError(null);
          setFeedbackNotice({ message, proposalId });
          setPendingRefundByAdvance((prev) => ({
            ...prev,
            [advanceId]: { proposalId, remainingAmount },
          }));
        }}
      />

      <ExpenseClaimDetailSheet
        open={detailClaimId !== null}
        onOpenChange={(open) => {
          if (!open) setDetailClaimId(null);
        }}
        claimId={detailClaimId}
        slug={slug}
        advances={advances}
        bookCurrency={bookCurrency}
        isGlobalOrg={isGlobalOrg}
        canEdit={canEdit}
        onSubmitDraft={(claim) => {
          if (!isGlobalOrg && claim.hasVatNonCashRisk) {
            setRiskSubmitClaim(claim);
          } else {
            submitClaimMutation.mutate({
              claimId: claim.id,
              acknowledgeNonCashVatRisk: false,
            });
          }
        }}
        onCancelDraft={(claim) =>
          openCancelDialog({ kind: 'claim', id: claim.id, label: claim.title })
        }
      />

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
        finalFocus={() =>
          lastCancelKindRef.current === 'claim' ? newClaimBtnRef.current : newAdvanceBtnRef.current
        }
        destructive
        title={
          cancelTarget?.kind === 'claim'
            ? t('dialogs.cancelClaimTitle')
            : t('dialogs.cancelAdvanceTitle')
        }
        description={t('dialogs.cancelDescription', { name: cancelTarget?.label ?? '' })}
        confirm={t('actions.cancelItem')}
        onConfirm={() => {
          if (!cancelTarget) return;
          if (cancelTarget.kind === 'advance') {
            cancelAdvanceMutation.mutate(cancelTarget.id);
          } else {
            cancelClaimMutation.mutate(cancelTarget.id);
          }
          setCancelTarget(null);
        }}
      />

      <ConfirmDialog
        open={riskSubmitClaim !== null}
        onOpenChange={(open) => {
          if (!open) setRiskSubmitClaim(null);
        }}
        finalFocus={() => newClaimBtnRef.current}
        title={t('dialogs.vatRiskSubmitTitle')}
        description={t('dialogs.vatRiskSubmitDescription', { title: riskSubmitClaim?.title ?? '' })}
        confirm={t('actions.acknowledgeAndSubmit')}
        onConfirm={() => {
          if (!riskSubmitClaim) return;
          submitClaimMutation.mutate({
            claimId: riskSubmitClaim.id,
            acknowledgeNonCashVatRisk: true,
          });
          setRiskSubmitClaim(null);
        }}
      />
    </PageCanvas>
  );
}
