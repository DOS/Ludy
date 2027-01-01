import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Fragment, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useTranslations } from 'use-intl';
import {
  VOUCHER_MAX_LINES,
  VOUCHER_TYPES,
  cashRootOf,
  defaultCounterAccount,
  isCalendarDate,
  isGlobalPack,
  isInflow,
  vietnamToday,
  type AccountingRegime,
  type BankLineVoucher,
  type CashVoucherView,
  type OpenForeignInvoice,
  type VoucherCursor,
  type VoucherFxSettlement,
  type VoucherType,
} from '@ludy/kernel-contract';
import { highValueThresholdForCurrency } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Menu, MenuChevron, MenuContent, MenuItem, MenuTrigger } from '@ludy/ui/components/menu';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { PartyCombobox } from '../components/party-combobox.tsx';
import { Table, TableBody, TableCell, TableRow } from '@ludy/ui/components/table';
import { AdvanceOpenHint } from '../components/advance-open-hint.tsx';
import { AmountInput } from '../components/amount-input.tsx';
import { BankAccountSuggestion } from '../components/bank-account-suggestion.tsx';
import { CostObjectTagInput, useOptionalActiveProjects } from '../components/finance/cost-object-tag-input.tsx';
import { ConfidenceReasonChips, ConfidenceTierBadge } from '../components/proposal-badges.tsx';
import { DateInput } from '../components/date-input.tsx';
import { MisaCheckPanel } from '../components/misa-check-panel.tsx';
import { ExportTemplateDrawer } from '../components/export-template-drawer.tsx';
import { DuplicateHint, FormPanel } from '../components/form-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DataTable, Empty, ErrorText, fieldControl, FieldError, fieldErrorId, fieldHintId, focusFirstInvalid, LoadError, PageHeader, TableSkeleton, useFieldErrors } from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { normalizeOrgCurrency, useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { apiFetch, client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import { LY_VOUCHER_PREFILL_EVENT, consumeLyVoucherPrefill } from '../lib/ly-action-prefill.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import {
  createHoverPrefetchScheduler,
  defaultJournalGetInput,
  defaultVoucherPrintPayloadInput,
  normalizeVoucherUuid,
  prefetchVoucherDetail,
  scheduleIdleVoucherWarm,
  selectIdleWarmVoucherTargets,
  voucherHoverKey,
  type HoverPrefetchScheduler,
  type VoucherHoverKind,
  type VoucherWarmTarget,
} from '../lib/vouchers-prefetch.ts';
import { accountLabel, pickableAccounts } from '../lib/accounts.ts';
import {
  EMPTY_COST_OBJECT_DRAFT,
  costObjectDraftOf,
  validateCostObjectDraft,
  type CostObjectDraft,
  type CostObjectValidationError,
} from '../lib/costing-project-pnl.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { showDecimal } from '../lib/decimal-input.ts';
import { isPrintableVoucherType } from '../lib/voucher-print.ts';
import { withSearch } from '../lib/search.ts';
import { voucherAdvancePartyIds } from '../lib/staff-advances.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { VoucherPrintSheet } from '../components/voucher-print-sheet.tsx';
import { UnbookedAdInvoicesStrip } from '../components/unbooked-ad-invoices-strip.tsx';
import {
  VOUCHER_DIRECTION_FILTERS,
  buildVouchersCsv,
  countVoucherDirections,
  downloadVouchersCsv,
  filterVouchers,
  summarizeVouchers,
  vouchersCsvFilename,
  type VoucherDirectionFilter,
  type VoucherStatusFilter,
} from '../lib/vouchers-csv.ts';
import {
  addExactAmounts,
  amountUnits,
  canEnterVoucher,
  cashAccountChoices,
  computeFxSettlementPreview,
  findDuplicateVoucher,
  formatRateInput,
  isFxGainAccount,
  matchesFxSettlementAccount,
  maxForeignScaleFor,
  minorUnitsOf,
  nextVoucherCursor,
  normalizeAmount,
  previewVoucherJournal,
  reformatVoucherLineAmount,
  voucherFieldError,
  voucherFormError,
  voucherCopyOf,
  voucherProblem,
  voucherTotal,
  type VoucherCopyStart,
  type VoucherForm,
  type VouchersSearch,
} from '../lib/vouchers.ts';

// How long the foreign invoice search box must stay unchanged before it asks the server (#6332): the box follows every key, the query follows the pause.
const FX_SEARCH_PAUSE_MS = 250;

function isFocusMovingWithin(e: FocusEvent<HTMLElement>): boolean {
  return (
    typeof Node !== 'undefined' &&
    e.relatedTarget instanceof Node &&
    typeof e.currentTarget.contains === 'function' &&
    e.currentTarget.contains(e.relatedTarget)
  );
}

interface Line {
  key: string;
  account: string;
  amount: string;
  // Locale active when `amount` was typed or formatted, so switching locale reformats without re-parsing (#11702).
  amountLocale: Locale;
  memo: string;
  costObjectDraft: CostObjectDraft;
  costObjectOptOut: boolean;
  fxDocumentId: string;
  fxForeignAmount: string;
  fxRateText: string;
}

const newLine = (account: string, amountLocale: Locale): Line => ({
  key: crypto.randomUUID(),
  account,
  amount: '',
  amountLocale,
  memo: '',
  costObjectDraft: { ...EMPTY_COST_OBJECT_DRAFT },
  costObjectOptOut: false,
  fxDocumentId: '',
  fxForeignAmount: '',
  fxRateText: '',
});

// The fields of the voucher form an error sits under; a line by its key, so its error stays with it when one above is removed.
type FormField = 'date' | 'cashAccount' | 'description' | 'party' | `line:${string}`;

// Opens the voucher form with a posted voucher's content (#6882): the counter lines come from the voucher's own entry, read once; a voucher that cannot be copied says why instead. The copy is a new proposal like any other.
function VoucherCopyPanel({ slug, voucher, onClose }: { slug: string; voucher: CashVoucherView; onClose: () => void }) {
  const root = useTranslations();
  const t = useTranslations('vouchers');
  const bookCurrency = useOrgCurrency();
  const entry = useQuery({ ...orpc.journal.get.queryOptions({ input: { id: voucher.journalEntryId ?? '' } }), enabled: Boolean(voucher.journalEntryId) });
  const refuse = (message: string) => (
    <FormPanel
      title={t('copy.title')}
      onClose={onClose}
      footer={
        <Button type="button" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose}>
          {t('form.close')}
        </Button>
      }
    >
      <p className="text-sm text-foreground" role="status" aria-live="polite" data-testid="voucher-copy-refused">
        {message}
      </p>
    </FormPanel>
  );
  if (!voucher.journalEntryId) return refuse(t('copy.complex'));
  if (entry.isError) return refuse(errorMessage(entry.error));
  if (entry.isPending) {
    return (
      <FormPanel
        title={t('copy.title')}
        onClose={onClose}
        footer={
          <Button type="button" variant="ghost" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose}>
            {t('form.close')}
          </Button>
        }
      >
        <p className="text-sm text-foreground" role="status" aria-live="polite" aria-busy="true">
          {root('common.loading')}
        </p>
      </FormPanel>
    );
  }
  if (!entry.data) return refuse(t('copy.complex'));
  const result = voucherCopyOf(voucher, entry.data, bookCurrency);
  if (!result.ok) return refuse(t(result.reason === 'foreign' ? 'copy.foreign' : 'copy.complex'));
  return (
    <VoucherFormPanel
      slug={slug}
      onClose={onClose}
      copy={{ type: voucher.type, cashAccount: voucher.cashAccount, partyId: voucher.party?.id ?? '', personName: voucher.personName ?? '', description: voucher.description, lines: result.lines }}
    />
  );
}

// Enters a phiếu thu, phiếu chi, báo Có or báo Nợ (#327) as a proposal; an owner or admin approves it in the Inbox (R3,
// four-eyes, fresh MFA), which numbers it and posts its entry. From a bank statement line (#326, fromLine: what
// finance.bank.line_voucher answered), the form is a báo Có or báo Nợ whose type, date, bank account and total follow the
// line, with the suggested party chosen; the proposal names the line.
export function VoucherFormPanel({
  slug,
  onClose,
  fromLine,
  initialCounterBankLine,
  copy,
}: {
  slug: string;
  onClose: () => void;
  fromLine?: BankLineVoucher | undefined;
  initialCounterBankLine?: { id: string; bankAccount: string; date: string } | undefined;
  // A new voucher started from a posted one (#6882): what the form opens with. The date is today's, and nothing of a bank line or a foreign-currency settlement comes along.
  copy?: VoucherCopyStart | undefined;
}) {
  const root = useTranslations();
  const t = useTranslations('vouchers');
  const { locale } = useLocaleSetting();
  const uiLocale = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgSlug = org.data?.slug;
  const orgMatchesSlug = orgSlug === undefined || orgSlug === slug;
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency,
  );
  const f = useFormat();
  const formatCanonicalForInput = (canonical: string) =>
    minorUnitsOf(bookCurrency) > 0 ? showDecimal(canonical, locale) : canonical;
  // The voucher goes to the books of the entity chosen in the shell (#1280); one from a statement line is in the
  // line's entity, the one its list was read in.
  const entity = useChosenEntity();
  const prefill = fromLine?.voucher ?? null;
  const [type, setType] = useState<VoucherType>(prefill?.type ?? copy?.type ?? 'cash_payment');
  const [date, setDate] = useState(() => prefill?.date ?? vietnamToday());
  const effectiveDate = isCalendarDate(date) ? date : vietnamToday();
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: effectiveDate },
    }),
    enabled: entity.ready,
    placeholderData: keepPreviousData,
  });
  const regime: AccountingRegime | undefined = booksEffective.data?.regime;
  const accounts = useQuery({
    ...orpc.accounts.list.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: effectiveDate },
    }),
    enabled: entity.ready,
    placeholderData: keepPreviousData,
  });
  const parties = useQuery(orpc.parties.list.queryOptions({ input: { all: true } }));
  const [cashAccount, setCashAccount] = useState(prefill ? (fromLine?.bankAccount ?? '') : (copy?.cashAccount ?? ''));
  const [partyId, setPartyId] = useState(fromLine?.suggested?.party.id ?? copy?.partyId ?? '');
  const [personName, setPersonName] = useState(copy?.personName ?? '');
  const [description, setDescription] = useState(prefill?.description ?? copy?.description ?? '');
  const [costObjectDraft, setCostObjectDraft] = useState<CostObjectDraft>(() => ({ ...EMPTY_COST_OBJECT_DRAFT }));
  const activeProjects = useOptionalActiveProjects(entity.ready && orgMatchesSlug);
  const [lines, setLines] = useState<Line[]>(() =>
    prefill
      ? [{ ...newLine(prefill.counterAccount, locale), amount: formatCanonicalForInput(prefill.amount) }]
      : copy
        ? copy.lines.map((l) => ({ ...newLine(l.account, locale), amount: formatCanonicalForInput(l.amount), costObjectDraft: costObjectDraftOf(l.costObject) }))
        : [newLine(defaultCounterAccount('cash_payment', regime), locale)],
  );
  const prevRegimeRef = useRef<AccountingRegime | undefined>(regime);
  useEffect(() => {
    const prev = prevRegimeRef.current;
    prevRegimeRef.current = regime;
    if (prev === regime || prefill || copy) return;
    const prevDefault = defaultCounterAccount(type, prev);
    const nextDefault = defaultCounterAccount(type, regime);
    if (prevDefault === nextDefault) return;
    setLines((current) => current.map((l) => (l.account === prevDefault ? { ...l, account: nextDefault } : l)));
  }, [regime, type, prefill, copy]);
  useEffect(() => {
    setLines((current) => {
      let changed = false;
      const next = current.map((l) => {
        if (l.amountLocale === locale) return l;
        changed = true;
        const reformatted = reformatVoucherLineAmount(l.amount, l.amountLocale, locale, bookCurrency);
        return { ...l, amount: reformatted.amount, amountLocale: reformatted.amountLocale };
      });
      return changed ? next : current;
    });
  }, [locale, bookCurrency]);
  const [counterBankLine, setCounterBankLine] = useState<{ id: string; bankAccount: string; date: string } | null>(
    () => initialCounterBankLine ?? null,
  );
  const [linkingVoucherId, setLinkingVoucherId] = useState<string | null>(null);
  const [linkVoucherError, setLinkVoucherError] = useState<unknown>(null);

  async function linkExistingVoucher(voucherId: string) {
    if (!fromLine) return;
    setLinkingVoucherId(voucherId);
    setLinkVoucherError(null);
    try {
      await client.bank.linkVoucher({ bankLineId: fromLine.line.id, voucherId });
      await queryClient.invalidateQueries();
      onClose();
    } catch (err) {
      setLinkVoucherError(err);
    } finally {
      setLinkingVoucherId(null);
    }
  }
  const [touched, setTouched] = useState(false);
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  // The vouchers already posted on the date typed, read once the date is a date: the duplicate hint looks in them.
  const dayVouchers = useQuery({
    ...orpc.vouchers.list.queryOptions({ input: { from: date, to: date, legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && isCalendarDate(date),
  });
  const [fxSearch, setFxSearch] = useState('');
  // The query reads the term once typing pauses, so a few keys are one request, not one each; the input and the "is a search active" checks below still read what is typed.
  const fxSearchTerm = useDebounced(fxSearch.trim(), FX_SEARCH_PAUSE_MS);
  // A search is active while either the typed text or the settled term is not empty. Clearing the box empties the text at once but the list still belongs to the old term for one pause: reading only the text would
  // unmount the box (and its focus) in between, when that list is shorter than the 20 that make the box appear.
  const fxSearchActive = fxSearch.trim() !== '' || fxSearchTerm !== '';
  const [selectedFxById, setSelectedFxById] = useState<Record<string, OpenForeignInvoice>>({});
  const inflow = isInflow(type);
  const openForeignQuery = useQuery({
    ...orpc.vouchers.openForeignInvoices.queryOptions({
      input: {
        partyId,
        direction: inflow ? 'sale' : 'purchase',
        search: fxSearchTerm || undefined,
        legalEntityId: entity.legalEntityId,
      },
    }),
    enabled: entity.ready && Boolean(partyId),
  });
  // Details (the name typed for a person, a note on each line) open on request: a bookkeeper rarely needs them.
  const [details, setDetails] = useState(() => Boolean(copy?.personName || copy?.lines.some((l) => l.costObject)));

  const fxInvoiceMap = new Map<string, OpenForeignInvoice>();
  for (const inv of Object.values(selectedFxById)) {
    if (!partyId || inv.partyId === partyId) fxInvoiceMap.set(inv.documentId, inv);
  }
  for (const inv of fromLine?.foreignInvoices ?? []) {
    if (!partyId || inv.partyId === partyId) fxInvoiceMap.set(inv.documentId, inv);
  }
  for (const inv of openForeignQuery.data ?? []) {
    fxInvoiceMap.set(inv.documentId, inv);
  }
  const availableFxInvoices = [...fxInvoiceMap.values()];

  const fxErrorText = (code: 'INVALID_FOREIGN_AMOUNT' | 'INVALID_FX_RATE' | 'OVER_SETTLED' | 'AMOUNT_TOO_SMALL' | 'AMOUNT_TOO_LARGE', lineNum: number) => {
    switch (code) {
      case 'INVALID_FOREIGN_AMOUNT':
        return t('errors.fxAmount', { line: lineNum });
      case 'INVALID_FX_RATE':
        return t('errors.fxRate', { line: lineNum });
      case 'OVER_SETTLED':
        return t('errors.fxOverSettled', { line: lineNum });
      case 'AMOUNT_TOO_SMALL':
        return t('errors.fxTooSmall', { line: lineNum });
      case 'AMOUNT_TOO_LARGE':
        return t('errors.fxTooLarge', { line: lineNum });
    }
  };

  // Tracks in-voucher partial settlement accumulation if multiple lines settle the same foreign invoice (#963).
  const fxAccForeign = new Map<string, string>();
  const fxAccBook = new Map<string, string>();
  const lineComputations = lines.map((l, idx) => {
    const displayed =
      l.amountLocale === locale
        ? { amount: l.amount, amountLocale: l.amountLocale }
        : reformatVoucherLineAmount(l.amount, l.amountLocale, locale, bookCurrency);
    const canFx = matchesFxSettlementAccount(l.account, type, regime);
    if (!canFx || !l.fxDocumentId) {
      return {
        effectiveAmount: displayed.amount,
        effectiveAmountLocale: displayed.amountLocale,
        fxSettlement: undefined as VoucherFxSettlement | undefined,
        fxError: null as string | null,
        invoice: null as OpenForeignInvoice | null,
      };
    }
    const inv = fxInvoiceMap.get(l.fxDocumentId) ?? null;
    if (!inv) {
      return {
        effectiveAmount: displayed.amount,
        effectiveAmountLocale: displayed.amountLocale,
        fxSettlement: undefined,
        fxError: openForeignQuery.isPending ? t('errors.fxLoading', { line: idx + 1 }) : t('errors.fxUnavailable', { line: idx + 1 }),
        invoice: null,
      };
    }
    const prevForeignStr = fxAccForeign.get(inv.documentId) ?? '0';
    const prevBookStr = fxAccBook.get(inv.documentId) ?? '0';
    const res = computeFxSettlementPreview({
      voucherType: type,
      invoice: inv,
      foreignAmountText: l.fxForeignAmount,
      settlementRateText: l.fxRateText,
      extraSettledForeign: prevForeignStr,
      extraSettledBookVnd: prevBookStr,
      baseCurrency: bookCurrency,
      regime,
    });
    if (!res.ok) {
      return {
        effectiveAmount: displayed.amount,
        effectiveAmountLocale: displayed.amountLocale,
        fxSettlement: undefined,
        fxError: fxErrorText(res.code, idx + 1),
        invoice: inv,
      };
    }
    fxAccForeign.set(inv.documentId, addExactAmounts(prevForeignStr, res.settlement.foreignAmount));
    fxAccBook.set(inv.documentId, addExactAmounts(prevBookStr, res.settlement.bookVnd));
    return {
      effectiveAmount: formatCanonicalForInput(res.settlement.paidVnd),
      effectiveAmountLocale: locale,
      fxSettlement: res.settlement,
      fxError: null,
      invoice: inv,
    };
  });

  const chart = accounts.data ?? [];
  // A voucher from a statement line keeps the line's bank account, even one no longer in use.
  const cashChoices = prefill ? chart.filter((a) => a.code === cashAccount) : cashAccountChoices(chart, type, regime);
  // The first cash or bank account in use until the user picks one.
  const cash = prefill ? cashAccount : cashChoices.some((a) => a.code === cashAccount) ? cashAccount : (cashChoices[0]?.code ?? '');
  const form: VoucherForm = {
    type,
    date,
    cashAccount: cash,
    partyId,
    description,
    lines: lines.map((l, idx) => ({
      account: l.account,
      amount: lineComputations[idx]?.effectiveAmount ?? l.amount,
      amountLocale: lineComputations[idx]?.effectiveAmountLocale ?? l.amountLocale,
      fxSettlement: lineComputations[idx]?.fxSettlement,
      fxError: lineComputations[idx]?.fxError,
    })),
  };
  const total = voucherTotal(form.lines, bookCurrency, locale);
  const totalProblem =
    prefill && amountUnits(total, bookCurrency) !== amountUnits(prefill.amount, bookCurrency)
      ? t('form.lineTotal', { amount: f.money(prefill.amount) })
      : null;
  const problem = voucherFormError(form, root, bookCurrency, locale, regime) ?? totalProblem;
  // Each problem sits under its field or its line, checked on leaving it and on submit (DESIGN.md §4.2, #2004); only
  // the count of lines and a total that differs from the statement line stay below them, after a submit.
  const ids = useId();
  const idOf = (field: FormField) => `${ids}-${field.replace(':', '-')}`;
  const fields = useFieldErrors<FormField>((field) =>
    voucherFieldError(
      form,
      field.startsWith('line:') ? lines.findIndex((l) => `line:${l.key}` === field) : (field as Exclude<FormField, `line:${string}`>),
      root,
      bookCurrency,
      locale,
      regime,
    ),
  );
  const control = (field: FormField) => fieldControl(idOf(field), { error: Boolean(fields.of(field)) });
  const formLevel = touched ? (voucherFieldError(form, 'lines', root, bookCurrency, locale, regime) ?? totalProblem) : null;
  const voucherCostObjectValidation = validateCostObjectDraft(costObjectDraft);
  const voucherCostObjectError: CostObjectValidationError | null =
    touched && !voucherCostObjectValidation.ok ? voucherCostObjectValidation.error : null;
  const voucherCostObjectValue = voucherCostObjectValidation.ok ? voucherCostObjectValidation.value : null;
  const lineCostObjectValidations = lines.map((l) =>
    l.costObjectOptOut && voucherCostObjectValue
      ? ({ ok: true as const, value: null })
      : validateCostObjectDraft(l.costObjectDraft),
  );
  const hasCostObjectError =
    !voucherCostObjectValidation.ok || lineCostObjectValidations.some((res) => !res.ok);
  const journal = previewVoucherJournal(
    {
      ...form,
      costObject: voucherCostObjectValue,
      lines: form.lines.map((fl, idx) => {
        const line = lines[idx];
        const lv = lineCostObjectValidations[idx];
        const optOutActive = Boolean(line?.costObjectOptOut && voucherCostObjectValue);
        const lineTag = optOutActive
          ? null
          : lv?.ok && lv.value
            ? lv.value
            : undefined;
        return {
          ...fl,
          ...(lineTag !== undefined ? { costObject: lineTag } : {}),
        };
      }),
    },
    { currency: bookCurrency, locale },
  );
  const duplicate = findDuplicateVoucher(dayVouchers.data?.items ?? [], { type, date, total, partyId, personName }, bookCurrency);
  const advancePartyIds = voucherAdvancePartyIds({ type, partyId, lines }, parties.data);
  const accountName = (code: string) => chart.find((a) => a.code === code)?.name ?? '';
  const refusedProblem = voucherProblem(request.error);

  // A line's error can depend on the cash account and a party's on the lines: changing one hides the others' errors
  // until they are checked again.
  const editLines = (from = 0) => lines.slice(from).forEach((l) => fields.edit(`line:${l.key}`));
  const changeType = (next: VoucherType) => {
    fields.edit('cashAccount');
    fields.edit('party');
    editLines();
    const crossingDirection = isInflow(next) !== isInflow(type);
    if (crossingDirection) {
      setFxSearch('');
      setSelectedFxById({});
    }
    // The usual counter account follows the type while the user has not changed it.
    setLines((current) =>
      current.map((l) => ({
        ...l,
        account: l.account === defaultCounterAccount(type, regime) ? defaultCounterAccount(next, regime) : l.account,
        ...(crossingDirection ? { fxDocumentId: '', fxForeignAmount: '', fxRateText: '' } : {}),
      })),
    );
    setType(next);
  };
  const setLine = (key: string, patch: Partial<Line>) => setLines((current) => current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  // The one line of a voucher made from a bank line that names no party: where a suggested account may go (#5421).
  const onlyLine = lines.length === 1 ? (lines[0] ?? null) : null;

  if (request.data) {
    return (
      <FormPanel
        title={t('new')}
        onClose={onClose}
        footer={
          <>
            {!fromLine && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  request.reset();
                  setIdempotencyKey(crypto.randomUUID());
                  setDescription('');
                  setPersonName('');
                  setCostObjectDraft({ ...EMPTY_COST_OBJECT_DRAFT });
                  setLines([newLine(defaultCounterAccount(type, regime), locale)]);
                  setTouched(false);
                  fields.reset();
                }}
              >
                {t('form.another')}
              </Button>
            )}
            <Button type="button" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose}>
              {t('form.close')}
            </Button>
          </>
        }
      >
        <Alert className="accounting-panel-reveal" role="status" aria-live="polite">
          <AlertDescription>
            {t('form.created', { type: t(`types.${type}`) })}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0">
              {t('form.viewProposal')}
            </Link>
          </AlertDescription>
        </Alert>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={t('new')}
      description={copy ? `${copy.note ?? t('copy.hint')} ${t('form.intro')}` : t('form.intro')}
      wide
      busy={request.isPending}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        const fieldsOk = fields.checkAll(['date', 'cashAccount', 'description', ...lines.map((l) => `line:${l.key}` as const), 'party']);
        flushSync(() => setTouched(true));
        if (!fieldsOk || hasCostObjectError) focusFirstInvalid(event.currentTarget);
        if (problem || hasCostObjectError || !entity.ready) return;
        request.mutate({
          command: 'finance.voucher.record',
          idempotencyKey,
          input: {
            type,
            date,
            cashAccount: cash,
            partyId: partyId || null,
            ...(personName.trim() ? { personName: personName.trim() } : {}),
            description: description.trim(),
            ...(voucherCostObjectValue ? { costObject: voucherCostObjectValue } : {}),
            lines: lines.map((l, idx) => {
              const comp = lineComputations[idx];
              const fx = comp?.fxSettlement;
              const lv = lineCostObjectValidations[idx];
              const optOutActive = l.costObjectOptOut && Boolean(voucherCostObjectValue);
              const lineCostObject = optOutActive
                ? null
                : lv?.ok && lv.value
                  ? lv.value
                  : undefined;
              return {
                account: l.account,
                amount: fx ? fx.paidVnd : normalizeAmount(l.amount, bookCurrency, l.amountLocale),
                ...(l.memo.trim() ? { memo: l.memo.trim() } : {}),
                ...(lineCostObject !== undefined ? { costObject: lineCostObject } : {}),
                ...(fx ? { fxSettlement: { documentId: fx.documentId, foreignAmount: fx.foreignAmount, exchangeRate: fx.settlementRate } } : {}),
              };
            }),
            ...(fromLine ? { bankLineId: fromLine.line.id } : {}),
            ...(fromLine && counterBankLine ? { counterBankLineId: counterBankLine.id } : {}),
            legalEntityId: entity.legalEntityId,
          },
        });
      }}
      footer={
        <>
          <Button type="button" variant="ghost" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose} disabled={request.isPending}>
            {root('common.cancel')}
          </Button>
          <Button loading={request.isPending} className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" type="submit">
            {t('form.submit')}
          </Button>
        </>
      }
    >
      {fromLine && prefill && (
        <p className="text-sm text-foreground">{t('form.fromLine', { date: f.date(prefill.date), amount: f.money(fromLine.line.amount.replace(/^-/, '')) })}</p>
      )}
      {fromLine && fromLine.existingVouchers && fromLine.existingVouchers.length > 0 && (
        <Alert className="border-warning/30 bg-warning/10" data-testid="voucher-existing-bank-warning">
          <AlertTitle>{t('form.existingVoucherTitle')}</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{t('form.existingVoucherHint')}</p>
            {linkVoucherError !== null && <ErrorText>{errorMessage(linkVoucherError)}</ErrorText>}
            <ul className="space-y-1.5">
              {fromLine.existingVouchers.map((v) => (
                <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 p-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <span className="font-mono font-medium text-foreground">{v.code}</span>{' '}
                    <span className="text-muted-foreground tabular-nums">{f.date(v.date)}</span>
                    {v.party ? <span className="text-foreground">{` · ${v.party.name}`}</span> : null}
                    <p className="truncate text-muted-foreground">{v.description}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    loading={linkingVoucherId === v.id}
                    disabled={linkingVoucherId !== null && linkingVoucherId !== v.id}
                    onClick={() => void linkExistingVoucher(v.id)}
                  >
                    {t('form.existingVoucherLink')}
                  </Button>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {fromLine && counterBankLine && (
        <div role="note" className="accounting-panel-reveal flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs text-foreground" data-testid="voucher-counter-bank-line">
          <span>
            {t('form.counterBankLineNotice', {
              account: counterBankLine.bankAccount,
              date: f.date(counterBankLine.date),
            })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setCounterBankLine(null)}
          >
            {t('form.unlinkCounterBankLine')}
          </Button>
        </div>
      )}
      {fromLine && prefill && !counterBankLine && fromLine.internalTransfer && (fromLine.internalTransfer.pairs.length > 0 || fromLine.internalTransfer.cashTransfer) && (
        <div role="note" className="accounting-panel-reveal space-y-1.5 rounded-md border border-border p-2.5 text-xs text-foreground" data-testid="voucher-internal-transfer-suggestions">
          {fromLine.internalTransfer.pairs.map((pair) => (
            <div key={pair.counterBankLineId} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {t('form.internalTransferPairHint', {
                  account: pair.counterBankAccount,
                  name: pair.counterBankAccountName,
                  date: f.date(pair.counterDate),
                })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  setPartyId('');
                  setCounterBankLine({ id: pair.counterBankLineId, bankAccount: pair.counterBankAccount, date: pair.counterDate });
                  setLines([{ ...newLine(pair.counterBankAccount, locale), amount: formatCanonicalForInput(pair.amount) }]);
                  if (!description.trim()) setDescription(t('form.internalTransferDefaultDescription'));
                  fields.edit('party');
                }}
              >
                {t('form.internalTransferUsePair')}
              </Button>
            </div>
          ))}
          {fromLine.internalTransfer.cashTransfer && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {t('form.cashTransferHint', {
                  account: fromLine.internalTransfer.cashTransfer.counterAccount,
                  name: fromLine.internalTransfer.cashTransfer.counterAccountName,
                })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  const cash = fromLine.internalTransfer?.cashTransfer;
                  if (!cash) return;
                  setPartyId('');
                  setCounterBankLine(null);
                  setLines([{ ...newLine(cash.counterAccount, locale), amount: formatCanonicalForInput(cash.amount) }]);
                  fields.edit('party');
                }}
              >
                {t('form.accountSuggestUse', { code: fromLine.internalTransfer.cashTransfer.counterAccount })}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="accounting-entry-reveal grid gap-4 sm:grid-cols-2">
        <div className="text-xs sm:col-span-2">
          <label className="block">
            <span className="text-subtle-foreground">{t('form.party')}</span>
            <PartyCombobox
              value={partyId}
              noneLabel={t('form.noParty')}
              inputProps={fieldControl(idOf('party'), { hint: true, error: Boolean(fields.of('party')) })}
              testId="voucher-party"
              onChange={(nextPartyId) => {
                setPartyId(nextPartyId);
                setFxSearch('');
                setSelectedFxById({});
                setLines((current) => current.map((l) => ({ ...l, fxDocumentId: '', fxForeignAmount: '', fxRateText: '' })));
                fields.edit('party');
                editLines();
              }}
            />
          </label>
          <p id={fieldHintId(idOf('party'))} className="mt-1 text-subtle-foreground">
            {t('form.partyHint')}
          </p>
          <FieldError id={idOf('party')} className="mt-1">
            {fields.of('party')}
          </FieldError>
          {fromLine?.suggested ? (
            <div className="mt-1 space-y-1.5">
              <p className="text-foreground">
                {t('form.suggested', {
                  name: fromLine.suggested.party.name,
                  reason: t(`reasons.${fromLine.suggested.reason}`, { number: fromLine.suggested.invoice?.number ?? '' }),
                })}
              </p>
              {orgMatchesSlug && fromLine.confidenceTier && (
                <div className="space-y-1" data-testid="voucher-line-confidence">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ConfidenceTierBadge
                      tier={fromLine.confidenceTier}
                      score={fromLine.confidenceScore}
                    />
                    <ConfidenceReasonChips reasons={fromLine.confidenceReasons} bookCurrency={bookCurrency} />
                  </div>
                  <p className="text-xs text-subtle-foreground" data-testid="voucher-line-confidence-note">
                    {fromLine.confidenceReasons?.includes('high_value_amount')
                      ? t('form.accountSuggestWhy.matchHighValueNote', {
                          threshold: formatMoney(highValueThresholdForCurrency(bookCurrency), uiLocale, bookCurrency),
                        })
                      : t('form.accountSuggestWhy.matchDeterministicNote')}
                  </p>
                </div>
              )}
            </div>
          ) : fromLine && fromLine.candidates.length > 1 ? (
            <div className="mt-1 space-y-1.5">
              <p className="text-foreground">{t('form.candidates', { names: fromLine.candidates.map((c) => c.party.name).join(', ') })}</p>
              {orgMatchesSlug && fromLine.confidenceTier && (
                <div className="space-y-1" data-testid="voucher-line-confidence">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ConfidenceTierBadge
                      tier={fromLine.confidenceTier}
                      score={fromLine.confidenceScore}
                    />
                    <ConfidenceReasonChips reasons={fromLine.confidenceReasons} bookCurrency={bookCurrency} />
                  </div>
                  <p className="text-xs text-subtle-foreground" data-testid="voucher-line-confidence-note">
                    {fromLine.confidenceReasons?.includes('high_value_amount')
                      ? t('form.accountSuggestWhy.matchHighValueNote', {
                          threshold: formatMoney(highValueThresholdForCurrency(bookCurrency), uiLocale, bookCurrency),
                        })
                      : t('form.accountSuggestWhy.matchDeterministicNote')}
                  </p>
                </div>
              )}
            </div>
          ) : null}
        </div>
        <div className="text-xs sm:col-span-2">
          <label className="block">
            <span className="text-subtle-foreground">{t('form.type')}</span>
            <NativeSelect className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11" value={type} disabled={prefill !== null} onChange={(e) => changeType(e.target.value as VoucherType)}>
              {VOUCHER_TYPES.map((v) => (
                <NativeSelectOption key={v} value={v}>
                  {t(`types.${v}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <p className="mt-1 text-subtle-foreground">{t(`typeHints.${type}`)}</p>
        </div>
        <div className="text-xs">
          <label className="block">
            <span className="text-subtle-foreground">{t('form.date')}</span>
            <DateInput
              {...control('date')}
              required
              value={date}
              disabled={prefill !== null}
              onChange={(next) => {
                setDate(next);
                fields.edit('date');
              }}
              className="mt-1 w-full"
              inputClassName="max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </label>
          <FieldError id={idOf('date')} className="mt-1">
            {fields.of('date')}
          </FieldError>
        </div>
        <div className="text-xs">
          <label className="block">
            <span className="text-subtle-foreground">{type === 'cash_receipt' || type === 'cash_payment' ? t('form.cashAccountCash') : t('form.cashAccountBank')}</span>
            <NativeSelect
              {...control('cashAccount')}
              className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
              value={cash}
              disabled={prefill !== null}
              onChange={(e) => {
                setCashAccount(e.target.value);
                fields.edit('cashAccount');
                editLines();
              }}
            >
              {cashChoices.map((a) => (
                <NativeSelectOption key={a.code} value={a.code}>
                  {accountLabel(a)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          {booksEffective.data && accounts.data && cashChoices.length === 0 && (
            <p className="mt-1 text-warning">{t('form.noCashAccount', { root: cashRootOf(type, regime) })}</p>
          )}
          <FieldError id={idOf('cashAccount')} className="mt-1">
            {fields.of('cashAccount')}
          </FieldError>
        </div>
        <div className="text-xs sm:col-span-2">
          <label className="block">
            <span className="text-subtle-foreground">{inflow ? t('form.descriptionReceipt') : t('form.descriptionPayment')}</span>
            <Input
              {...control('description')}
              maxLength={300}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                fields.edit('description');
              }}
              onBlur={(e) => fields.blur('description', e.target.value)}
              placeholder={t('form.descriptionPlaceholder')}
              className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </label>
          <FieldError id={idOf('description')} className="mt-1">
            {fields.of('description')}
          </FieldError>
        </div>
        <div className="sm:col-span-2">
          <CostObjectTagInput
            idPrefix={`${ids}-voucher-cost-object`}
            testIdPrefix="voucher-cost-object"
            label={t('form.costObjectLabel')}
            value={costObjectDraft}
            onChange={(next) => {
              setCostObjectDraft(next);
              if (next.kind === '') {
                setLines((current) =>
                  current.some((line) => line.costObjectOptOut)
                    ? current.map((line) => (line.costObjectOptOut ? { ...line, costObjectOptOut: false } : line))
                    : current,
                );
              }
            }}
            projects={activeProjects}
            error={voucherCostObjectError}
          />
        </div>
      </div>

      <div>
        <p className="text-xs font-medium text-subtle-foreground">{t('form.lines')}</p>
        {orgMatchesSlug && fromLine && prefill && onlyLine && partyId === '' && !fromLine.suggested && fromLine.candidates.length === 0 && (
          <BankAccountSuggestion
            bankLineId={fromLine.line.id}
            currentAccount={onlyLine.account}
            bookCurrency={bookCurrency}
            onUse={(account) => {
              setLine(onlyLine.key, { account });
              fields.edit(`line:${onlyLine.key}`);
              fields.edit('party');
            }}
          />
        )}
        <div className="mt-2 space-y-2">
          {lines.map((l, i) => {
            const lineField = `line:${l.key}` as const;
            const lineInvalid = Boolean(fields.of(lineField));
            const linked = { 'aria-invalid': lineInvalid || undefined, 'aria-describedby': lineInvalid ? fieldErrorId(idOf(lineField)) : undefined };
            return (
              <Fragment key={l.key}>
                <div className={details ? 'grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,2fr)_auto]' : 'grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto]'}>
                  <NativeSelect
                    {...linked}
                    aria-label={t('form.lineAccountFor', { line: String(i + 1) })}
                    className="w-full max-md:min-h-11 pointer-coarse:min-h-11"
                    value={l.account}
                    onChange={(e) => {
                      const nextAcc = e.target.value;
                      const clearFx = !matchesFxSettlementAccount(nextAcc, type, regime);
                      if (counterBankLine && nextAcc !== counterBankLine.bankAccount) {
                        setCounterBankLine(null);
                      }
                      setLine(l.key, {
                        account: nextAcc,
                        ...(clearFx ? { fxDocumentId: '', fxForeignAmount: '', fxRateText: '' } : {}),
                      });
                      fields.edit(lineField);
                      fields.edit('party');
                    }}
                  >
                    {pickableAccounts(chart, l.account).map((a) => (
                      <NativeSelectOption key={a.code} value={a.code}>
                        {accountLabel(a)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <AmountInput
                    {...linked}
                    currency={bookCurrency}
                    aria-label={t('form.lineAmountFor', { line: String(i + 1) })}
                    placeholder={t('form.lineAmount')}
                    readOnly={Boolean(l.fxDocumentId && matchesFxSettlementAccount(l.account, type, regime))}
                    value={lineComputations[i]?.effectiveAmount ?? l.amount}
                    onChange={(amount) => {
                      setLine(l.key, { amount, amountLocale: locale });
                      fields.edit(lineField);
                    }}
                    onBlur={(e) => fields.blur(lineField, e.target.value)}
                    className="w-full max-md:min-h-11 pointer-coarse:min-h-11 text-right tabular-nums"
                  />
                  {details && (
                    <Input
                      maxLength={300}
                      aria-label={t('form.lineMemoFor', { line: String(i + 1) })}
                      placeholder={t('form.lineMemoPlaceholder')}
                      value={l.memo}
                      onChange={(e) => setLine(l.key, { memo: e.target.value })}
                      className="w-full max-md:min-h-11 pointer-coarse:min-h-11"
                    />
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11 min-w-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-9 md:min-w-9"
                    disabled={lines.length === 1}
                    aria-label={t('form.removeLine', { line: String(i + 1) })}
                    onClick={() => {
                      editLines(i);
                      fields.edit('party');
                      setLines((current) => current.filter((x) => x.key !== l.key));
                    }}
                  >
                    <span aria-hidden="true">✕</span>
                  </Button>
                </div>
                {matchesFxSettlementAccount(l.account, type, regime) && (availableFxInvoices.length > 0 || l.fxDocumentId || fxSearchActive) && (
                  <div className="accounting-panel-reveal ml-2 space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs">
                    {((openForeignQuery.data?.length ?? 0) >= 20 || fxSearchActive) && (
                      <Input
                        aria-label={t('form.fxSearch')}
                        placeholder={t('form.fxSearch')}
                        className="h-8 w-full max-md:min-h-11 pointer-coarse:min-h-11 text-xs"
                        value={fxSearch}
                        onChange={(e) => setFxSearch(e.target.value)}
                      />
                    )}
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
                      <label className="block">
                        <span className="text-subtle-foreground">{t('form.fxInvoice')}</span>
                        <NativeSelect
                          aria-label={t('form.fxInvoiceFor', { line: String(i + 1) })}
                          className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
                          value={l.fxDocumentId}
                          onChange={(e) => {
                            const docId = e.target.value;
                            if (!docId) {
                              setLine(l.key, { fxDocumentId: '', fxForeignAmount: '', fxRateText: '' });
                              fields.edit(lineField);
                              return;
                            }
                            const inv = fxInvoiceMap.get(docId);
                            if (inv) {
                              setSelectedFxById((prev) => ({ ...prev, [inv.documentId]: inv }));
                              if (!partyId) {
                                const partyList = parties.data;
                                const nextPartyId = !partyList || partyList.some((p) => p.id === inv.partyId) ? inv.partyId : (fromLine?.suggested?.party.id ?? '');
                                if (nextPartyId) setPartyId(nextPartyId);
                              }
                            }
                            setLine(l.key, {
                              fxDocumentId: docId,
                              fxForeignAmount: inv ? inv.remainingForeign : '',
                              fxRateText: inv ? formatRateInput(inv.bookRate) : '',
                            });
                            fields.edit(lineField);
                          }}
                        >
                          <NativeSelectOption value="">{t('form.fxNone')}</NativeSelectOption>
                          {availableFxInvoices.map((inv) => (
                            <NativeSelectOption key={inv.documentId} value={inv.documentId}>
                              {`${inv.series ? `${inv.series}/` : ''}${inv.number} · ${inv.currency} ${f.decimal(inv.remainingForeign, maxForeignScaleFor(inv))} (${f.date(inv.issueDate)})`}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </label>
                      {l.fxDocumentId && (
                        <>
                          <label className="block">
                            <span className="text-subtle-foreground">
                              {t('form.fxForeignAmount', { currency: lineComputations[i]?.invoice?.currency ?? 'FX' })}
                            </span>
                            <Input
                              aria-label={t('form.fxForeignAmountFor', { line: String(i + 1) })}
                              className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11 text-right tabular-nums"
                              value={l.fxForeignAmount}
                              onChange={(e) => {
                                setLine(l.key, { fxForeignAmount: e.target.value });
                                fields.edit(lineField);
                              }}
                              onBlur={() => fields.blur(lineField, form.lines[i]?.amount ?? '')}
                            />
                          </label>
                          <label className="block">
                            <span className="text-subtle-foreground">{t('form.fxRate')}</span>
                            <Input
                              aria-label={t('form.fxRateFor', { line: String(i + 1) })}
                              className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11 text-right tabular-nums"
                              value={l.fxRateText}
                              onChange={(e) => {
                                setLine(l.key, { fxRateText: e.target.value });
                                fields.edit(lineField);
                              }}
                              onBlur={() => fields.blur(lineField, form.lines[i]?.amount ?? '')}
                            />
                          </label>
                        </>
                      )}
                    </div>
                    {lineComputations[i]?.fxSettlement && (
                      <p className="text-muted-foreground tabular-nums">
                        {t('form.fxSummary', {
                          bookRate: lineComputations[i]!.fxSettlement!.bookRate,
                          bookVnd: f.money(lineComputations[i]!.fxSettlement!.bookVnd),
                          paidVnd: f.money(lineComputations[i]!.fxSettlement!.paidVnd),
                        })}{' '}
                        {lineComputations[i]!.fxSettlement!.fxDiffAccount && !isZeroAmount(lineComputations[i]!.fxSettlement!.fxDiffVnd) ? (
                          <span className="font-medium text-foreground">
                            {isFxGainAccount(lineComputations[i]!.fxSettlement!.fxDiffAccount)
                              ? t('form.fxGain', { amount: f.money(lineComputations[i]!.fxSettlement!.fxDiffVnd) })
                              : t('form.fxLoss', { amount: f.money(lineComputations[i]!.fxSettlement!.fxDiffVnd) })}
                          </span>
                        ) : (
                          <span>{t('form.fxNoDiff')}</span>
                        )}
                      </p>
                    )}
                  </div>
                )}
                <FieldError id={idOf(lineField)}>{fields.of(lineField)}</FieldError>
                {details && (() => {
                  const optOutActive = l.costObjectOptOut && Boolean(voucherCostObjectValue);
                  return (
                  <div className="ml-2 space-y-1.5 rounded-md border border-border/50 bg-muted/20 p-2">
                    <CostObjectTagInput
                      idPrefix={`${ids}-line-${l.key}-co`}
                      testIdPrefix={`voucher-line-${i + 1}-cost-object`}
                      label={t('form.lineCostObjectLabel', { line: String(i + 1) })}
                      noneLabel={voucherCostObjectValue ? t('form.costObjectInherit') : undefined}
                      value={optOutActive ? EMPTY_COST_OBJECT_DRAFT : l.costObjectDraft}
                      disabled={optOutActive}
                      projects={activeProjects}
                      error={
                        touched && !optOutActive && lineCostObjectValidations[i] && !lineCostObjectValidations[i]!.ok
                          ? lineCostObjectValidations[i]!.error
                          : null
                      }
                      onChange={(next) => setLine(l.key, { costObjectDraft: next, costObjectOptOut: false })}
                    />
                    {voucherCostObjectValue && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
                        aria-pressed={optOutActive}
                        data-testid={`voucher-line-${i + 1}-cost-object-optout`}
                        onClick={() =>
                          setLine(l.key, {
                            costObjectOptOut: !optOutActive,
                            ...(optOutActive ? {} : { costObjectDraft: { ...EMPTY_COST_OBJECT_DRAFT } }),
                          })
                        }
                      >
                        {optOutActive ? t('form.costObjectRestoreDefault') : t('form.costObjectClearForLine')}
                      </Button>
                    )}
                  </div>
                  );
                })()}
              </Fragment>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            disabled={lines.length >= VOUCHER_MAX_LINES}
            onClick={() => {
              setCounterBankLine(null);
              setLines((current) => [...current, newLine(defaultCounterAccount(type, regime), locale)]);
            }}
          >
            {t('form.addLine')}
          </Button>
          <p className="text-sm font-medium text-foreground tabular-nums">{t('form.total', { amount: f.money(total) })}</p>
        </div>
      </div>

      <DuplicateHint testId="voucher-duplicate">
        {duplicate && (
          <>
            {t('form.duplicate', { code: duplicate.code, date: f.date(duplicate.date), amount: f.money(duplicate.amount) })}{' '}
            {duplicate.journalEntryId && (
              <Link to="/$slug/journal" params={{ slug }} hash={`entry-${duplicate.journalEntryId}`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0">
                {t('viewEntry')}
              </Link>
            )}
          </>
        )}
      </DuplicateHint>

      <AdvanceOpenHint partyIds={advancePartyIds} date={date} legalEntityId={entity.legalEntityId} ready={entity.ready} />

      {details ? (
      <label className="block text-xs">
          <span className="text-subtle-foreground">{inflow ? t('form.personPayer') : t('form.personPayee')}</span>
          <Input maxLength={200} value={personName} onChange={(e) => setPersonName(e.target.value)} placeholder={t('form.personHint')} className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11" />
        </label>
      ) : (
        <div>
          <Button type="button" variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-8" onClick={() => setDetails(true)}>
            {t('form.moreDetails')}
          </Button>
        </div>
      )}

      {!problem && (
        <div className="accounting-panel-reveal">
          <p className="text-xs font-medium text-subtle-foreground">{t('form.preview')}</p>
          <div className="accounting-table-region">
            <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
              <TableBody>
                {journal.map((j, i) => (
                  <TableRow key={`${i}-${j.accountCode}`}>
                    <TableCell className="py-1.5 px-0 text-foreground">
                      <span className="font-mono">{j.accountCode}</span> <span className="text-subtle-foreground">{accountName(j.accountCode)}</span>
                    </TableCell>
                    <TableCell className="w-36 py-1.5 px-0 text-right tabular-nums">{isZeroAmount(j.debit) ? '' : f.money(j.debit)}</TableCell>
                    <TableCell className="w-36 py-1.5 px-0 text-right tabular-nums">{isZeroAmount(j.credit) ? '' : f.money(j.credit)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {formLevel && <ErrorText>{formLevel}</ErrorText>}
      {request.error && <ErrorText>{refusedProblem ? t(`problems.${refusedProblem}`) : errorMessage(request.error)}</ErrorText>}
    </FormPanel>
  );
}

// The MISA SME exports of the screen (#657), one button and one file per voucher type: the route's name after
// /api/export/misa/, the button's label and the download's file name (messages of `vouchers`).
const MISA_EXPORTS = {
  receipts: { label: 'exportReceipts', file: 'exportReceiptsFile' },
  payments: { label: 'exportPayments', file: 'exportPaymentsFile' },
  'bank-receipts': { label: 'exportBankCredits', file: 'exportBankCreditsFile' },
  'bank-payments': { label: 'exportBankDebits', file: 'exportBankDebitsFile' },
} as const;
type MisaExportKind = keyof typeof MISA_EXPORTS;

// The cash and bank vouchers of the org (#327): every posted phiếu thu, phiếu chi, báo Có and báo Nợ, newest first.
export function VouchersPage() {
  const t = useTranslations('vouchers');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The filters live in the address (#1513), each left out when not set.
  const search: VouchersSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const setSearch = (next: Parameters<typeof withSearch<VouchersSearch>>[1]) => void navigate({ to: '/$slug/vouchers', params: { slug }, search: withSearch(search, next) });
  const from = search.from ?? '';
  const to = search.to ?? '';
  const type: VoucherType | '' = search.type ?? '';
  const setFrom = (value: string) => setSearch({ from: value || undefined });
  const setTo = (value: string) => setSearch({ to: value || undefined });
  const setType = (value: VoucherType | '') => setSearch({ type: value || undefined });
  const [entering, setEntering] = useState(false);
  const [templateDrawerOpen, setTemplateDrawerOpen] = useState(false);
  const tTemplates = useTranslations('exportTemplates');
  // The posted voucher a new one is being copied from (#6882).
  const [copying, setCopying] = useState<CashVoucherView | null>(null);
  // One-shot prefill handed off by a Ly Draft Action Card (Wave 68a, #8065).
  const [lyPrefill, setLyPrefill] = useState<VoucherCopyStart | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<VoucherStatusFilter>('all');
  const [directionFilter, setDirectionFilter] = useState<VoucherDirectionFilter>('all');
  const [exportAnnouncement, setExportAnnouncement] = useState<string | null>(null);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const effectiveCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : bookCurrency;
  // The vouchers of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  // Reset local filter state on org or legal entity switch so filters never leak across tenants or entities.
  useEffect(() => {
    setSearchQuery('');
    setStatusFilter('all');
    setDirectionFilter('all');
    setExportAnnouncement(null);
  }, [slug, entity.legalEntityId]);
  const filters = { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(type ? { type } : {}), legalEntityId: entity.legalEntityId };
  // A page at a time (the server sends at most VOUCHER_PAGE_SIZE); Load more asks for the vouchers after the last one.
  const vouchers = useInfiniteQuery({
    ...orpc.vouchers.list.infiniteOptions({
      input: (before: VoucherCursor | undefined) => ({ ...filters, ...(before ? { before } : {}) }),
      initialPageParam: undefined as VoucherCursor | undefined,
      getNextPageParam: nextVoucherCursor,
      placeholderData: keepPreviousData,
    }),
    enabled: entity.ready,
  });
  const rawRows = useMemo(
    () => vouchers.data?.pages.flatMap((p) => p.items) ?? [],
    [vouchers.data?.pages],
  );
  // Hide stale rows from a previous org during an org switch while preserving SSR when org.data is still pending.
  const rows = org.data !== undefined && !orgMatchesSlug ? [] : rawRows;
  const hasMore = Boolean(vouchers.hasNextPage) && (org.data === undefined || orgMatchesSlug);
  const directionCounts = useMemo(() => countVoucherDirections(rows), [rows]);
  const filteredVouchers = useMemo(
    () =>
      filterVouchers(rows, {
        query: deferredSearchQuery,
        status: statusFilter,
        direction: directionFilter,
      }),
    [rows, deferredSearchQuery, statusFilter, directionFilter],
  );
  const summary = useMemo(() => summarizeVouchers(filteredVouchers), [filteredVouchers]);
  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    statusFilter !== 'all' ||
    directionFilter !== 'all' ||
    type !== '' ||
    from !== '' ||
    to !== '';
  const exportDisabled =
    org.isPending ||
    !orgMatchesSlug ||
    !entity.ready ||
    vouchers.isPlaceholderData ||
    filteredVouchers.length === 0;
  useEffect(() => {
    setExportAnnouncement(null);
  }, [deferredSearchQuery, statusFilter, directionFilter, type, from, to, rows.length]);
  const resetFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setDirectionFilter('all');
    setExportAnnouncement(null);
    if (type !== '' || from !== '' || to !== '') {
      setSearch({ type: undefined, from: undefined, to: undefined });
    }
  };
  const handleExportCsv = () => {
    if (exportDisabled) return;
    const csv = buildVouchersCsv({
      items: filteredVouchers,
      currency: effectiveCurrency,
      isPartial: hasMore,
      labels: {
        headers: {
          code: t('csv.headers.code'),
          type: t('csv.headers.type'),
          direction: t('csv.headers.direction'),
          date: t('csv.headers.date'),
          party: t('csv.headers.party'),
          partyTaxCode: isGlobalOrg ? t('csv.headers.partyTaxCodeGlobal') : t('csv.headers.partyTaxCode'),
          personName: t('csv.headers.personName'),
          description: t('csv.headers.description'),
          cashAccount: t('csv.headers.cashAccount'),
          currency: t('csv.headers.currency'),
          amount: t('csv.headers.amount'),
          signedAmount: t('csv.headers.signedAmount'),
          status: t('csv.headers.status'),
          reversalDate: t('csv.headers.reversalDate'),
          journalEntryId: t('csv.headers.journalEntryId'),
          notes: t('csv.headers.notes'),
        },
        types: {
          cash_receipt: t('types.cash_receipt'),
          cash_payment: t('types.cash_payment'),
          bank_credit: t('types.bank_credit'),
          bank_debit: t('types.bank_debit'),
        },
        direction: {
          receipt: t('csv.direction.receipt'),
          payment: t('csv.direction.payment'),
        },
        status: {
          posted: t('posted'),
          reversed: t('filters.statusReversed'),
        },
        partialRowLabel: t('csv.partialRowLabel'),
        partialNotice: t('csv.partialNotice', {
          exported: filteredVouchers.length,
          loaded: rows.length,
        }),
      },
    });
    const filename = vouchersCsvFilename({
      orgSlug: slug,
      type,
      direction: directionFilter,
      status: statusFilter,
      from,
      to,
      partial: hasMore,
    });
    if (downloadVouchersCsv(filename, csv)) {
      setExportAnnouncement(
        hasMore
          ? t('summary.exportedPartial', { count: filteredVouchers.length, loaded: rows.length })
          : t('summary.exported', { count: filteredVouchers.length }),
      );
    }
  };
  const liveStatusText = !vouchers.isPending && rows.length > 0
    ? exportAnnouncement
      ?? (hasMore
        ? t('summary.liveStatusPartial', {
            shown: filteredVouchers.length,
            loaded: rows.length,
            receipts: f.money(summary.totalReceipts, effectiveCurrency),
            payments: f.money(summary.totalPayments, effectiveCurrency),
            net: f.money(summary.netMovement, effectiveCurrency),
          })
        : t('summary.liveStatus', {
            shown: filteredVouchers.length,
            total: rows.length,
            receipts: f.money(summary.totalReceipts, effectiveCurrency),
            payments: f.money(summary.totalPayments, effectiveCurrency),
            net: f.money(summary.netMovement, effectiveCurrency),
          }))
    : '';
  const allowed = orgMatchesSlug && canEnterVoucher(org.data?.role);
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;

  const visibleVouchersById = useMemo(() => {
    const map = new Map<string, CashVoucherView>();
    for (const item of filteredVouchers) {
      const normalized = normalizeVoucherUuid(item.id);
      if (normalized && !map.has(normalized)) map.set(normalized, item);
    }
    return map;
  }, [filteredVouchers]);
  const visibleVouchersByIdRef = useRef<ReadonlyMap<string, CashVoucherView>>(visibleVouchersById);
  visibleVouchersByIdRef.current = visibleVouchersById;

  type PendingHoverPrefetch = {
    key: string;
    kind: VoucherHoverKind;
    voucherId: string;
    org: string;
    epoch: number;
  };
  const pendingPrefetchRef = useRef<PendingHoverPrefetch | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const buildGuardDeps = useCallback(
    (expectedOrg: string, expectedEpoch: number) => ({
      queryClient: activeQueryClient,
      orgSlug: expectedOrg,
      getCurrentOrg: () => {
        if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return null;
        return captureCurrentOrg();
      },
      isCancelled: () => {
        if (activeSlugRef.current !== expectedOrg) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return true;
        return captureCurrentOrg() !== expectedOrg;
      },
      getEpoch: () => getCacheEpoch(activeQueryClient),
    }),
    [activeQueryClient],
  );

  const triggerVoucherPrefetch = useCallback(
    (target: VoucherWarmTarget, expectedOrg: string, expectedEpoch: number) => {
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      const baseDeps = buildGuardDeps(expectedOrg, expectedEpoch);
      return prefetchVoucherDetail(
        {
          ...baseDeps,
          getPrintPayloadQueryOptions: (id) =>
            orpc.vouchers.printPayload.queryOptions({ input: defaultVoucherPrintPayloadInput(id) }),
          getJournalGetQueryOptions: (journalEntryId) =>
            orpc.journal.get.queryOptions({ input: defaultJournalGetInput(journalEntryId) }),
        },
        target,
      );
    },
    [activeQueryClient, buildGuardDeps],
  );

  const warmFilterKey = JSON.stringify({
    slug,
    legalEntityId: entity.legalEntityId,
    from,
    to,
    type,
    search: deferredSearchQuery,
    status: statusFilter,
    direction: directionFilter,
  });

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((key) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.key !== key) return;
      if (pending.kind === 'copy' && !allowedRef.current) return;
      const item = visibleVouchersByIdRef.current.get(pending.voucherId);
      if (!item) return;
      const journalEntryId = normalizeVoucherUuid(item.journalEntryId);
      if (!journalEntryId) return;
      const warmPrintPayload = pending.kind === 'print' && isPrintableVoucherType(item.type);
      if (pending.kind === 'print' && !warmPrintPayload) return;
      void triggerVoucherPrefetch(
        {
          voucherId: pending.voucherId,
          journalEntryId,
          warmPrintPayload,
          warmJournal: pending.kind === 'copy',
          expectedVersion: undefined,
          expectedReversed: Boolean(item.reversal),
        },
        pending.org,
        pending.epoch,
      );
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerVoucherPrefetch]);

  useEffect(() => {
    return () => {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    };
  }, [slug, cacheEpoch, warmFilterKey]);

  const scheduleVoucherPrefetch = useCallback(
    (kind: VoucherHoverKind, voucher: CashVoucherView) => {
      if (!orgMatchesSlugRef.current) return;
      if (kind === 'copy' && !allowedRef.current) return;
      if (kind === 'print' && !isPrintableVoucherType(voucher.type)) return;
      const voucherId = normalizeVoucherUuid(voucher.id);
      const journalEntryId = normalizeVoucherUuid(voucher.journalEntryId);
      const key = voucherHoverKey(kind, voucherId);
      if (!key || !voucherId || !journalEntryId || !visibleVouchersByIdRef.current.has(voucherId)) {
        return;
      }
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        key,
        kind,
        voucherId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(key);
    },
    [activeQueryClient],
  );

  const cancelVoucherPrefetch = useCallback((kind?: VoucherHoverKind, id?: string) => {
    const key = kind !== undefined && id !== undefined ? voucherHoverKey(kind, id) : undefined;
    if (kind !== undefined && id !== undefined && !key) return;
    if (key === undefined || pendingPrefetchRef.current?.key === key) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(key ?? undefined);
  }, []);

  const voucherActionHandlers = (kind: VoucherHoverKind, voucher: CashVoucherView) => ({
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'touch') return;
      scheduleVoucherPrefetch(kind, voucher);
    },
    onPointerLeave: () => cancelVoucherPrefetch(kind, voucher.id),
    onFocus: (e: FocusEvent<HTMLElement>) => {
      if (isFocusMovingWithin(e)) return;
      scheduleVoucherPrefetch(kind, voucher);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      if (isFocusMovingWithin(e)) return;
      cancelVoucherPrefetch(kind, voucher.id);
    },
  });

  const listReadyForWarm =
    orgMatchesSlug &&
    entity.ready &&
    !vouchers.isPending &&
    !vouchers.isFetching &&
    !vouchers.isPlaceholderData &&
    !vouchers.error &&
    filteredVouchers.length > 0;
  const idleWarmTargets = useMemo(
    () => selectIdleWarmVoucherTargets(filteredVouchers, { allowCopy: allowed }),
    [filteredVouchers, allowed],
  );
  const idleWarmKey = idleWarmTargets
    .map(
      (target) =>
        `${target.voucherId}:${target.journalEntryId ?? ''}:${target.warmPrintPayload ? 'p' : ''}${target.warmJournal ? 'j' : ''}@${target.expectedVersion ?? ''}:${target.expectedReversed === true ? 'r' : target.expectedReversed === false ? 'u' : ''}`,
    )
    .join(',');
  const idleWarmTargetsRef = useRef(idleWarmTargets);
  idleWarmTargetsRef.current = idleWarmTargets;

  // Idle-warm `vouchers.printPayload` (for VoucherPrintSheet) and `journal.get` (when allowed,
  // for VoucherCopyPanel) for up to 2 visible eligible vouchers.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmTargetsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleVoucherWarm({
      targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (target) => triggerVoucherPrefetch(target, originSlug, originEpoch),
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    warmFilterKey,
    idleWarmKey,
    triggerVoucherPrefetch,
  ]);
  useEffect(() => {
    if (!allowed) return;
    const applyPrefill = () => {
      const prefill = consumeLyVoucherPrefill(slug);
      if (prefill) {
        setEntering(false);
        setCopying(null);
        setLyPrefill(prefill);
      }
    };
    applyPrefill();
    window.addEventListener(LY_VOUCHER_PREFILL_EVENT, applyPrefill);
    return () => window.removeEventListener(LY_VOUCHER_PREFILL_EVENT, applyPrefill);
  }, [allowed, slug]);
  // Cash and bank receipts and payments of the chosen dates in MISA SME's import templates, one file per type (#657).
  const exportMisa = useMutation({
    mutationFn: async (kind: MisaExportKind) => {
      const params = exportQuery({ ...(from ? { from } : {}), ...(to ? { to } : {}) }, entity.legalEntityId);
      const response = await apiFetch(`/api/export/misa/${kind}.xlsx?${params}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t(MISA_EXPORTS[kind].file, { org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  return (
    <>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-10"
              disabled={exportDisabled}
              aria-label={
                hasMore
                  ? t('csv.exportPartialAria', { count: filteredVouchers.length, loaded: rows.length })
                  : t('csv.exportAria', { count: filteredVouchers.length })
              }
              onClick={handleExportCsv}
              data-testid="vouchers-export-csv"
            >
              {hasMore ? t('csv.exportPartial') : t('csv.export')}
            </Button>
            {/* VN orgs get the MISA SME export menu + custom templates; Global orgs see only custom export templates. */}
            {isGlobalOrg ? (
              <Button
                type="button"
                size="lg"
                variant="outline"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-10"
                onClick={() => setTemplateDrawerOpen(true)}
                data-testid="vouchers-export-templates-btn"
              >
                {tTemplates('trigger')}
              </Button>
            ) : (
              <Menu>
                <MenuTrigger render={<Button size="lg" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-10" loading={exportMisa.isPending} disabled={exportMisa.isPending} />}>
                  {t('exportMenu')}
                  <MenuChevron />
                </MenuTrigger>
                <MenuContent>
                  {(Object.keys(MISA_EXPORTS) as MisaExportKind[]).map((kind) => (
                    <MenuItem key={kind} onClick={() => exportMisa.mutate(kind)}>
                      {t(MISA_EXPORTS[kind].label)}
                    </MenuItem>
                  ))}
                  <MenuItem onClick={() => setTemplateDrawerOpen(true)}>{tTemplates('trigger')}</MenuItem>
                </MenuContent>
              </Menu>
            )}
            {allowed && (
              <Button size="lg" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-10" onClick={() => setEntering(true)}>
                {t('new')}
              </Button>
            )}
          </div>
        }
      />
      
      <div className="mb-6 px-3 lg:px-6 xl:px-8">
        <UnbookedAdInvoicesStrip slug={slug} />
      </div>

      {!isGlobalOrg && exportMisa.error && (
        <div className="accounting-panel-reveal mb-4">
          <ErrorText>{errorMessage(exportMisa.error)}</ErrorText>
        </div>
      )}
      {entering && (
        <div className="accounting-panel-reveal">
          <VoucherFormPanel slug={slug} onClose={() => setEntering(false)} />
        </div>
      )}
      {lyPrefill && (
        <div className="accounting-panel-reveal">
          <VoucherFormPanel slug={slug} copy={lyPrefill} onClose={() => setLyPrefill(null)} />
        </div>
      )}
      {copying && (
        <div key={copying.id} className="accounting-panel-reveal">
          <VoucherCopyPanel slug={slug} voucher={copying} onClose={() => setCopying(null)} />
        </div>
      )}
      <ExportTemplateDrawer
        open={templateDrawerOpen}
        onOpenChange={setTemplateDrawerOpen}
        voucherKind="cash"
        canManage={org.data?.role === 'owner' || org.data?.role === 'admin'}
        legalEntityId={entity.legalEntityId}
        from={from || undefined}
        to={to || undefined}
      />
      {!isGlobalOrg && (
        <MisaCheckPanel formats={['misa_sme_cash_receipts', 'misa_sme_cash_payments', 'misa_sme_bank_credits', 'misa_sme_bank_debits']} from={from} to={to} legalEntityId={entity.legalEntityId} />
      )}
      {/* The accounts a voucher is entered against are the chart of accounts of Settings (#3589). */}
      <p className="mb-3 text-sm">
        <Link to="/$slug/settings/accounting" params={{ slug }} hash="chart-of-accounts" className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0">
          {t('accountsLink')}
        </Link>
      </p>
      <div className="mb-4 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-56 flex-1 text-xs sm:max-w-xs">
            <span className="text-subtle-foreground">{t('filters.searchLabel')}</span>
            <Input
              type="search"
              aria-label={t('filters.searchLabel')}
              placeholder={t('filters.searchPlaceholder')}
              className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="vouchers-search-input"
            />
          </label>
          <label className="text-xs">
            <span className="text-subtle-foreground">{t('filters.statusLabel')}</span>
            <NativeSelect
              aria-label={t('filters.statusLabel')}
              className="mt-1 w-40 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:max-md:min-h-11 [&_select]:pointer-coarse:min-h-11"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as VoucherStatusFilter)}
              data-testid="vouchers-status-filter"
            >
              <NativeSelectOption value="all">{t('filters.statusAll')}</NativeSelectOption>
              <NativeSelectOption value="posted">{t('posted')}</NativeSelectOption>
              <NativeSelectOption value="reversed">{t('filters.statusReversed')}</NativeSelectOption>
            </NativeSelect>
          </label>
          <label className="text-xs">
            <span className="text-subtle-foreground">{t('filterType')}</span>
            <NativeSelect
              aria-label={t('filterType')}
              className="mt-1 w-48 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:max-md:min-h-11 [&_select]:pointer-coarse:min-h-11"
              value={type}
              onChange={(e) => setType(e.target.value as VoucherType | '')}
              data-testid="vouchers-type-filter"
            >
              <NativeSelectOption value="">{t('allTypes')}</NativeSelectOption>
              {VOUCHER_TYPES.map((v) => (
                <NativeSelectOption key={v} value={v}>
                  {t(`types.${v}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="text-xs">
            <span className="text-subtle-foreground">{t('from')}</span>
            <DateInput value={from} onChange={setFrom} className="mt-1 w-44" inputClassName="max-md:min-h-11 pointer-coarse:min-h-11" />
          </label>
          <label className="text-xs">
            <span className="text-subtle-foreground">{t('to')}</span>
            <DateInput value={to} onChange={setTo} className="mt-1 w-44" inputClassName="max-md:min-h-11 pointer-coarse:min-h-11" />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('filters.directionLabel')}
            className="flex flex-wrap items-center gap-1.5"
            data-testid="vouchers-direction-chips"
          >
            {VOUCHER_DIRECTION_FILTERS.map((key) => {
              const active = directionFilter === key;
              const label =
                key === 'all'
                  ? t('filters.directionAll', { count: directionCounts.all })
                  : key === 'receipts'
                    ? t('filters.directionReceipts', { count: directionCounts.receipts })
                    : t('filters.directionPayments', { count: directionCounts.payments });
              return (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className="max-md:min-h-11 pointer-coarse:min-h-11 tabular-nums focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setDirectionFilter(key)}
                  data-testid={`vouchers-direction-chip-${key}`}
                >
                  {label}
                </Button>
              );
            })}
          </div>
          {hasActiveFilters && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={resetFilters}
              data-testid="vouchers-reset-filters"
            >
              {t('filters.reset')}
            </Button>
          )}
        </div>
      </div>
      <p className="sr-only" role="status" aria-live="polite" data-testid="vouchers-live-status">
        {liveStatusText}
      </p>
      {!vouchers.isPending && rows.length > 0 && (
        <section
          aria-label={hasMore ? t('summary.partialLabel') : t('summary.label')}
          className="accounting-panel-reveal mb-4 rounded-lg border border-border bg-muted/25 px-4 py-3"
          data-testid="vouchers-summary-strip"
        >
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
              <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.receipts')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="vouchers-summary-receipts">
                    {f.money(summary.totalReceipts, effectiveCurrency)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.payments')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="vouchers-summary-payments">
                    {f.money(summary.totalPayments, effectiveCurrency)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.net')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="vouchers-summary-net">
                    {f.money(summary.netMovement, effectiveCurrency)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.reversedCount')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="vouchers-summary-reversed">
                    {f.number(summary.reversedCount)}
                  </dd>
                </div>
              </dl>
              <p className="text-xs text-subtle-foreground tabular-nums" data-testid="vouchers-summary-showing">
                {hasMore
                  ? t('summary.showingPartial', { shown: filteredVouchers.length, loaded: rows.length })
                  : t('summary.showing', { shown: filteredVouchers.length, total: rows.length })}
              </p>
            </div>
            {summary.reversedCount > 0 && (
              <p className="mt-1.5 text-xs text-subtle-foreground" data-testid="vouchers-summary-reversed-disclosure">
                {t('summary.excludesReversed', { count: summary.reversedCount })}
              </p>
            )}
            {hasMore && (
              <p className="mt-1.5 text-xs text-subtle-foreground" data-testid="vouchers-summary-partial-disclosure">
                {t('summary.partialNote', { loaded: rows.length })}
              </p>
            )}
          </section>
      )}
      {vouchers.isPending ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="vouchers-skeleton">
          <TableSkeleton columns={7} rows={6} rowClassName="min-h-11 py-2" />
        </div>
      ) : vouchers.error && rows.length === 0 ? (
        <div className="accounting-panel-reveal">
          <LoadError error={vouchers.error} refetch={vouchers.refetch} isFetching={vouchers.isFetching} />
        </div>
      ) : rows.length === 0 ? (
        <div className="accounting-entry-reveal">
          <Empty title={t('empty')} hint={t('emptyHint')} />
        </div>
      ) : (
        <div className="accounting-entry-reveal">
          {filteredVouchers.length === 0 ? (
            <div className="accounting-panel-reveal" data-testid="vouchers-filtered-empty">
              <Empty
                title={t('filters.empty')}
                hint={t('filters.emptyHint')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={resetFilters}
                  >
                    {t('filters.reset')}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
              <DataTable
                stacked
                numeric={[5]}
                head={[t('columns.number'), t('columns.date'), t('columns.party'), t('columns.description'), t('columns.account'), t('columns.amount'), t('columns.status')]}
              >
              {filteredVouchers.map((v) => (
                <TableRow key={v.id}>
                  <TableCell data-label={t('columns.number')}>
                    <span className="font-mono font-medium text-foreground">{v.code}</span>
                    <p className="text-xs text-subtle-foreground">{t(`types.${v.type}`)}</p>
                  </TableCell>
                  <TableCell data-label={t('columns.date')} className="text-muted-foreground tabular-nums">{f.date(v.date)}</TableCell>
                  <TableCell data-label={t('columns.party')} className="text-foreground">
                    {v.party?.name ?? ''}
                    {v.personName && <p className="text-xs text-subtle-foreground">{v.personName}</p>}
                  </TableCell>
                  <TableCell data-label={t('columns.description')} className="text-foreground">{v.description}</TableCell>
                  <TableCell data-label={t('columns.account')} className="font-mono text-muted-foreground">{v.cashAccount}</TableCell>
                  <TableCell data-label={t('columns.amount')} className="text-right text-foreground tabular-nums">
                    {f.money(v.amount, effectiveCurrency)}
                    {v.fxSettlements && v.fxSettlements.length > 0 && (
                      <div className="text-xs text-subtle-foreground">
                        {v.fxSettlements.map((fx, idx) => (
                          <p key={`${idx}-${fx.documentId}`}>
                            {f.money(fx.foreignAmount, fx.currency)} · {fx.settlementRate}
                            {fx.fxDiffAccount && !isZeroAmount(fx.fxDiffVnd) ? ` (${fx.fxDiffAccount}: ${f.money(fx.fxDiffVnd, effectiveCurrency)})` : ''}
                          </p>
                        ))}
                      </div>
                    )}
                  </TableCell>
                  <TableCell data-label={t('columns.status')}>
                    {v.reversal ? (
                      <Badge variant="warning" className="accounting-status-badge">{t('reversed', { date: f.date(v.reversal.entryDate) })}</Badge>
                    ) : (
                      <Badge variant="success" className="accounting-status-badge">{t('posted')}</Badge>
                    )}
                    {v.journalEntryId && (
                      <Link to="/$slug/journal" params={{ slug }} hash={`entry-${v.journalEntryId}`} className="mt-1 inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0">
                        {t('viewEntry')}
                      </Link>
                    )}
                    {/* A new voucher from this one (#6882): the same form, pre-filled and dated today; it is a proposal like any other. */}
                    {allowed && v.journalEntryId && (
                      <button
                        type="button"
                        className="mt-1 inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                        onClick={() => {
                          setEntering(false);
                          setCopying(v);
                        }}
                        data-testid="voucher-copy"
                        {...voucherActionHandlers('copy', v)}
                      >
                        {t('copy.action')}
                      </button>
                    )}
                    {/* A paper for the cash vouchers (#6814): the print view opens in its own tab, so the list keeps its filters. */}
                    {isPrintableVoucherType(v.type) && v.journalEntryId && (
                      <div
                        className="mt-1"
                        data-voucher-print-prefetch={v.id}
                        {...voucherActionHandlers('print', v)}
                      >
                        <VoucherPrintSheet id={v.id} label={t('print.open')} />
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              </DataTable>
            </div>
          )}
          {/* A failed page or background refetch keeps the vouchers already shown; its error shows here, by Load more. */}
          {vouchers.error && (
            <div className="accounting-panel-reveal mt-3">
              <LoadError error={vouchers.error} refetch={vouchers.refetch} isFetching={vouchers.isFetching} />
            </div>
          )}
          {hasMore && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p role="status" aria-live="polite" className="text-xs text-muted-foreground">{t('more', { count: rows.length })}</p>
              <Button variant="outline" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-8" disabled={vouchers.isFetchingNextPage} onClick={() => void vouchers.fetchNextPage()}>
                {t('loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
