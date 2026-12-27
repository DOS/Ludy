import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { JOURNAL_VOUCHER_MAX_LINES, isCalendarDate, isGlobalPack, needsParty, type AccountingRegime } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { PartyCombobox } from '../components/party-combobox.tsx';
import { AdvanceOpenHint } from '../components/advance-open-hint.tsx';
import { AmountInput } from '../components/amount-input.tsx';
import { DateInput } from '../components/date-input.tsx';
import { CostObjectTagInput, useOptionalActiveProjects } from '../components/finance/cost-object-tag-input.tsx';
import { FormPanel } from '../components/form-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ErrorText, FieldError, fieldControl, fieldErrorId, focusFirstInvalid } from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { accountLabel, detectChartStyle, pickableAccounts } from '../lib/accounts.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  EMPTY_COST_OBJECT_DRAFT,
  costObjectDraftOf,
  validateCostObjectDraft,
  type CostObjectDraft,
} from '../lib/costing-project-pnl.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { showDecimal } from '../lib/decimal-input.ts';
import {
  applyJournalAutoBalance,
  defaultJournalVoucherDate,
  journalAmount,
  journalFormProblem,
  journalImbalance,
  journalLineProblem,
  journalVoucherProblem,
  planJournalAutoBalance,
  type JournalBalanceSide,
  type JournalCopy,
} from '../lib/journal-voucher.ts';
import { journalAdvancePartyIds } from '../lib/staff-advances.ts';
import { minorUnitsOf, reformatVoucherLineAmount } from '../lib/vouchers.ts';

interface Line {
  key: string;
  account: string;
  partyId: string;
  debit: string;
  credit: string;
  amountLocale: Locale;
  memo: string;
  costObjectDraft: CostObjectDraft;
}

const newLine = (locale: Locale, account = ''): Line => ({
  key: crypto.randomUUID(),
  account,
  partyId: '',
  debit: '',
  credit: '',
  amountLocale: locale,
  memo: '',
  costObjectDraft: { ...EMPTY_COST_OBJECT_DRAFT },
});

const formatCopyAmount = (value: string, locale: Locale, currency: string): string => {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const canonical = trimmed.includes('.') ? trimmed.replace(/\.?0+$/, '') : trimmed;
  return minorUnitsOf(currency) > 0 ? showDecimal(canonical, locale) : canonical;
};

// Enters a phiếu kế toán khác, NVK (#888): a balanced entry by hand, for accruals, salaries, depreciation and the like.
// It becomes a proposal; an owner or admin approves it in the Inbox (R3, four-eyes, fresh MFA), which numbers it
// NVK00001 ... and posts its entry.
// A new one can start from a posted journal voucher (#6882): its description and lines, dated today; it is a proposal like any other.
export function JournalVoucherFormPanel({ slug, onClose, copyFrom }: { slug: string; onClose: () => void; copyFrom?: JournalCopy | undefined }) {
  const root = useTranslations();
  const t = useTranslations('journalVoucher');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const orgCurrency = useOrgCurrency();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency;
  // The voucher goes to the books of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const scopeKey = `${slug}\u0000${entity.legalEntityId ?? ''}`;
  const defaultDate = defaultJournalVoucherDate({ isGlobalOrg });
  const [seenSlug, setSeenSlug] = useState(slug);
  const [seenEntityReady, setSeenEntityReady] = useState(entity.ready);
  const [seenEntityId, setSeenEntityId] = useState(entity.legalEntityId);
  const [seenIsGlobalOrg, setSeenIsGlobalOrg] = useState(isGlobalOrg);
  const [date, setDate] = useState(() => copyFrom?.date ?? defaultDate);
  const [dateDirty, setDateDirty] = useState(() => Boolean(copyFrom?.date));
  const [description, setDescription] = useState(copyFrom?.description ?? '');
  const [lines, setLines] = useState<Line[]>(() =>
    copyFrom
      ? copyFrom.lines.map((l) => ({
          ...newLine(locale, l.account),
          debit: formatCopyAmount(l.debit, locale, bookCurrency),
          credit: formatCopyAmount(l.credit, locale, bookCurrency),
          partyId: l.partyId ?? '',
          memo: l.memo ?? '',
          costObjectDraft: costObjectDraftOf(l.costObject),
        }))
      : [newLine(locale), newLine(locale)],
  );
  const [touched, setTouched] = useState(false);
  // A note on each line opens on request, or right away when a pre-fill carries line memos (#6934).
  const [details, setDetails] = useState(() => Boolean(copyFrom?.lines.some((l) => Boolean(l.memo))));
  // Lines whose amounts the user left with something typed: their problem shows under them before the submit (#1515).
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [autoBalanceNotice, setAutoBalanceNotice] = useState<{
    canonicalAmount: string;
    side: JournalBalanceSide;
    line: string;
  } | null>(null);
  const [submittedScopeKey, setSubmittedScopeKey] = useState<string | null>(null);
  const ids = useId();
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  // Synchronously clear draft state whenever org slug switches or legalEntityId changes after initial entity
  // settlement, so stale lines can never be submitted to another tenant or branch while initial ready:false->true
  // settlement for the same slug preserves copyFrom pre-fill.
  const slugChanged = seenSlug !== slug;
  const entitySwitched = seenEntityReady && seenEntityId !== entity.legalEntityId;
  if (slugChanged || entitySwitched) {
    setSeenSlug(slug);
    setSeenEntityReady(entity.ready);
    setSeenEntityId(entity.legalEntityId);
    setSeenIsGlobalOrg(isGlobalOrg);
    setDate(defaultDate);
    setDateDirty(false);
    setDescription('');
    setLines([newLine(locale), newLine(locale)]);
    setDetails(false);
    setTouched(false);
    setChecked(new Set());
    setAutoBalanceNotice(null);
    setSubmittedScopeKey(null);
    setIdempotencyKey(crypto.randomUUID());
  } else {
    if (!seenEntityReady && entity.ready) {
      setSeenEntityReady(true);
      setSeenEntityId(entity.legalEntityId);
    }
    if (seenIsGlobalOrg !== isGlobalOrg) {
      setSeenIsGlobalOrg(isGlobalOrg);
      if (!dateDirty) {
        setDate(defaultDate);
      }
    }
  }

  const effectiveDate = isCalendarDate(date) ? date : defaultDate;
  const canQueryTenant = entity.ready && orgMatchesSlug;
  const activeProjects = useOptionalActiveProjects(canQueryTenant);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: effectiveDate },
    }),
    enabled: canQueryTenant,
  });
  const accounts = useQuery({
    ...orpc.accounts.list.queryOptions({
      input: { legalEntityId: entity.legalEntityId, date: effectiveDate },
    }),
    enabled: canQueryTenant,
  });
  const parties = useQuery({
    ...orpc.parties.list.queryOptions({ input: { all: true } }),
    enabled: orgMatchesSlug,
  });
  // Reformat line amounts when UI locale switches mid-edit so decimal vs thousands separators never flip (#11702, #12342).
  useEffect(() => {
    setLines((current) => {
      if (current.every((l) => l.amountLocale === locale)) return current;
      return current.map((l) => {
        if (l.amountLocale === locale) return l;
        const nextDebit = reformatVoucherLineAmount(l.debit, l.amountLocale, locale, bookCurrency);
        const nextCredit = reformatVoucherLineAmount(l.credit, l.amountLocale, locale, bookCurrency);
        return {
          ...l,
          debit: nextDebit.amount,
          credit: nextCredit.amount,
          amountLocale: nextDebit.amountLocale === locale && nextCredit.amountLocale === locale ? locale : l.amountLocale,
        };
      });
    });
  }, [locale, bookCurrency]);
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const { reset: resetRequest } = request;
  const prevEffectScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevEffectScopeRef.current === scopeKey) return;
    prevEffectScopeRef.current = scopeKey;
    resetRequest();
  }, [scopeKey, resetRequest]);

  const chart = orgMatchesSlug ? (accounts.data ?? []) : [];
  const activeParties = orgMatchesSlug ? parties.data : undefined;
  const effectiveRegime = orgMatchesSlug ? booksEffective.data?.regime : undefined;
  const chartRegime: AccountingRegime | undefined =
    effectiveRegime ?? (detectChartStyle(chart) === 'global' ? 'us_gaap' : undefined);
  // The first account of the chart until the user picks one.
  const account = (l: Line) => l.account || chart[0]?.code || '';
  const form = {
    date,
    description,
    lines: lines.map((l) => ({ account: account(l), partyId: l.partyId, debit: l.debit, credit: l.credit, amountLocale: l.amountLocale })),
  };
  const problem = journalFormProblem(form, bookCurrency, locale, chartRegime);
  const lineCostObjectValidations = lines.map((l) => validateCostObjectDraft(l.costObjectDraft));
  const hasCostObjectError = lineCostObjectValidations.some((res) => !res.ok);
  const imbalance = journalImbalance(form.lines, bookCurrency, locale);
  const autoBalancePlan = orgMatchesSlug ? planJournalAutoBalance(form.lines, bookCurrency, locale) : null;
  const advancePartyIds = orgMatchesSlug
    ? journalAdvancePartyIds(form.lines, activeParties, { regime: chartRegime, currency: bookCurrency })
    : [];
  const activeRequestError = orgMatchesSlug && submittedScopeKey === scopeKey ? request.error : null;
  const activeRequestData = orgMatchesSlug && submittedScopeKey === scopeKey ? request.data : null;
  const isSubmittingCurrentScope = request.isPending && submittedScopeKey === scopeKey;
  const refused = journalVoucherProblem(activeRequestError);
  const setLine = (key: string, patch: Partial<Line>) => setLines((current) => current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const check = (key: string, on: boolean) =>
    setChecked((current) => {
      if (current.has(key) === on) return current;
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const handleAutoBalance = () => {
    if (!orgMatchesSlug) return;
    const applied = applyJournalAutoBalance(lines, () => newLine(locale), bookCurrency, locale);
    if (!applied) return;
    const targetLine = applied.lines[applied.plan.targetIndex];
    setLines(applied.lines);
    if (targetLine) {
      check(targetLine.key, false);
    }
    setAutoBalanceNotice({
      canonicalAmount: applied.plan.canonicalAmount,
      side: applied.plan.side,
      line: String(applied.plan.targetIndex + 1),
    });
  };
  // Each problem sits under the field or the line it is about; only the count of lines and the totals stay below them.
  const descriptionId = `${ids}-description`;
  const descriptionInvalid = touched && problem === 'description';
  const formLevel = touched && (problem === 'lines' || problem === 'unbalanced') ? problem : null;

  if (activeRequestData) {
    return (
      <FormPanel
        title={t('title')}
        onClose={onClose}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                request.reset();
                setSubmittedScopeKey(null);
                setIdempotencyKey(crypto.randomUUID());
                setDate(defaultDate);
                setDateDirty(false);
                setDescription('');
                setLines([newLine(locale), newLine(locale)]);
                setDetails(false);
                setTouched(false);
                setChecked(new Set());
                setAutoBalanceNotice(null);
              }}
            >
              {t('another')}
            </Button>
            <Button type="button" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose}>
              {root('common.close')}
            </Button>
          </>
        }
      >
        <Alert className="accounting-panel-reveal" role="status" aria-live="polite">
          <AlertDescription>
            {t('created')}{' '}
            <Link to="/$slug/inbox/$id" params={{ slug, id: activeRequestData.proposalId }} className="inline-flex min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
              {t('viewProposal')}
            </Link>
          </AlertDescription>
        </Alert>
      </FormPanel>
    );
  }

  return (
    <FormPanel
      title={t('title')}
      description={copyFrom ? `${copyFrom.note ?? t('copied')} ${t('intro')}` : t('intro')}
      wide
      busy={isSubmittingCurrentScope}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        flushSync(() => setTouched(true));
        if (problem || hasCostObjectError) focusFirstInvalid(event.currentTarget);
        if (problem || hasCostObjectError || !canQueryTenant) return;
        setSubmittedScopeKey(scopeKey);
        request.mutate({
          command: 'finance.journal_voucher.record',
          idempotencyKey,
          input: {
            date,
            description: description.trim(),
            lines: lines.map((l, idx) => {
              const lv = lineCostObjectValidations[idx];
              const costObject = lv?.ok && lv.value ? lv.value : null;
              return {
                account: account(l),
                partyId: l.partyId || null,
                debit: journalAmount(l.debit, bookCurrency, l.amountLocale),
                credit: journalAmount(l.credit, bookCurrency, l.amountLocale),
                ...(l.memo.trim() ? { memo: l.memo.trim() } : {}),
                ...(costObject ? { costObject } : {}),
              };
            }),
            legalEntityId: entity.legalEntityId,
          },
        });
      }}
      footer={
        <>
          <Button type="button" variant="ghost" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose} disabled={isSubmittingCurrentScope}>
            {root('common.cancel')}
          </Button>
          <Button loading={isSubmittingCurrentScope} disabled={!canQueryTenant} type="submit" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
            {t('submit')}
          </Button>
        </>
      }
    >
      <div className="accounting-entry-reveal grid gap-4">
        <div>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('description')}</span>
            <Input
              {...fieldControl(descriptionId, { error: descriptionInvalid })}
              required
              maxLength={300}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('descriptionPlaceholder')}
              className="mt-1 w-full min-h-11 md:min-h-8 pointer-coarse:min-h-11"
            />
          </label>
          <FieldError id={descriptionId} className="mt-1">
            {descriptionInvalid ? t('formProblems.description') : null}
          </FieldError>
        </div>
        <label className="block text-xs sm:w-48">
          <span className="text-subtle-foreground">{t('date')}</span>
          <DateInput
            required
            value={date}
            onChange={(nextDate) => {
              setDate(nextDate);
              setDateDirty(true);
            }}
            className="mt-1 w-full"
            inputClassName="min-h-11 md:min-h-8 pointer-coarse:min-h-11"
          />
        </label>
      </div>

      <div>
        <p className="text-xs font-medium text-subtle-foreground">{t('lines')}</p>
        <div className="mt-2 space-y-2">
          {lines.map((l, i) => {
            const line = String(i + 1);
            const lineId = `${ids}-line-${l.key}`;
            const lineProblem = touched || checked.has(l.key) ? journalLineProblem(form.lines[i] ?? l, bookCurrency, l.amountLocale, chartRegime) : null;
            const amountInvalid = lineProblem === 'amount' || lineProblem === 'side';
            const linked = (invalid: boolean) => ({ 'aria-invalid': invalid || undefined, 'aria-describedby': invalid ? fieldErrorId(lineId) : undefined });
            return (
              <Fragment key={l.key}>
                <div className="grid gap-2 rounded-md border border-border p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <NativeSelect aria-label={t('lineAccount', { line })} className="w-full min-h-11 md:min-h-8 pointer-coarse:[&_select]:min-h-11" value={account(l)} onChange={(e) => setLine(l.key, { account: e.target.value })}>
                    {pickableAccounts(chart, account(l)).map((a) => (
                      <NativeSelectOption key={a.code} value={a.code}>
                        {accountLabel(a)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {orgMatchesSlug ? (
                    <PartyCombobox
                      key={scopeKey}
                      value={l.partyId}
                      noneLabel={needsParty(account(l), chartRegime) ? t('chooseParty') : t('noParty')}
                      inputProps={{ ...linked(lineProblem === 'party'), 'aria-label': t('lineParty', { line }), className: 'min-h-11 md:min-h-8 pointer-coarse:min-h-11' }}
                      onChange={(partyId) => setLine(l.key, { partyId })}
                    />
                  ) : (
                    <Input
                      readOnly
                      disabled
                      data-testid="journal-voucher-party-locked"
                      aria-label={t('lineParty', { line })}
                      placeholder={t('noParty')}
                      value=""
                      className="mt-1 w-full min-h-11 md:min-h-8 pointer-coarse:min-h-11"
                    />
                  )}
                  <AmountInput
                    {...linked(amountInvalid)}
                    currency={bookCurrency}
                    aria-label={t('lineDebit', { line })}
                    placeholder={t('debit')}
                    value={l.debit}
                    onChange={(debit) => {
                      setLine(l.key, { debit, amountLocale: locale });
                      check(l.key, false);
                      setAutoBalanceNotice(null);
                    }}
                    onBlur={(e) => e.target.value.trim() && check(l.key, true)}
                    className="w-full min-h-11 text-right tabular-nums md:min-h-8 pointer-coarse:min-h-11"
                  />
                  <AmountInput
                    {...linked(amountInvalid)}
                    currency={bookCurrency}
                    aria-label={t('lineCredit', { line })}
                    placeholder={t('credit')}
                    value={l.credit}
                    onChange={(credit) => {
                      setLine(l.key, { credit, amountLocale: locale });
                      check(l.key, false);
                      setAutoBalanceNotice(null);
                    }}
                    onBlur={(e) => e.target.value.trim() && check(l.key, true)}
                    className="w-full min-h-11 text-right tabular-nums md:min-h-8 pointer-coarse:min-h-11"
                  />
                  {details && (
                    <div className="accounting-panel-reveal sm:col-span-3">
                      <Input
                        maxLength={300}
                        aria-label={t('lineMemo', { line })}
                        placeholder={t('memoPlaceholder')}
                        value={l.memo}
                        onChange={(e) => setLine(l.key, { memo: e.target.value })}
                        className="w-full min-h-11 md:min-h-8 pointer-coarse:min-h-11"
                      />
                    </div>
                  )}
                  <div className="min-w-0 sm:col-span-3">
                    <CostObjectTagInput
                      idPrefix={`${lineId}-co`}
                      testIdPrefix={`journal-line-${line}-cost-object`}
                      value={l.costObjectDraft}
                      projects={activeProjects}
                      error={
                        touched && lineCostObjectValidations[i] && !lineCostObjectValidations[i]!.ok
                          ? lineCostObjectValidations[i]!.error
                          : null
                      }
                      onChange={(next) => setLine(l.key, { costObjectDraft: next })}
                    />
                  </div>
                  <div className="order-last flex justify-end sm:order-none sm:col-start-3 sm:row-start-1">
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11 min-w-11 md:min-h-8 md:min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={lines.length <= 2}
                      aria-label={t('removeLine', { line })}
                      onClick={() => {
                        setLines((current) => current.filter((x) => x.key !== l.key));
                        setAutoBalanceNotice(null);
                      }}
                    >
                      ✕
                    </Button>
                  </div>
                </div>
                <FieldError id={lineId}>{lineProblem ? t(`formProblems.${lineProblem}`) : null}</FieldError>
              </Fragment>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={lines.length >= JOURNAL_VOUCHER_MAX_LINES}
            onClick={() => {
              setLines((current) => [...current, newLine(locale)]);
              setAutoBalanceNotice(null);
            }}
          >
            {t('addLine')}
          </Button>
          <p role="status" aria-live="polite" data-testid="journal-voucher-live-totals" className="min-w-0 break-words text-sm font-medium text-foreground tabular-nums">
            {t('totals', { debit: f.money(imbalance.debit, bookCurrency), credit: f.money(imbalance.credit, bookCurrency) })}
          </p>
        </div>
        {(!imbalance.balanced || !isZeroAmount(imbalance.debit)) && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2" data-testid="journal-voucher-balance-bar">
            <Badge
              variant={imbalance.balanced ? 'success' : 'warning'}
              data-testid="journal-voucher-imbalance-badge"
              className="h-auto max-w-full min-w-0 whitespace-normal py-1 text-left tabular-nums"
            >
              {imbalance.balanced
                ? t('imbalance.balanced')
                : imbalance.missingSide === 'debit'
                  ? t('imbalance.shortDebit', { amount: f.money(imbalance.absDifference, bookCurrency) })
                  : t('imbalance.shortCredit', { amount: f.money(imbalance.absDifference, bookCurrency) })}
            </Badge>
            {!imbalance.balanced && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="journal-voucher-auto-balance"
                className="h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-left md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                disabled={!orgMatchesSlug || autoBalancePlan === null}
                aria-label={
                  autoBalancePlan
                    ? t('autoBalance.buttonAria', {
                        amount: f.money(autoBalancePlan.canonicalAmount, bookCurrency),
                        side: autoBalancePlan.side === 'debit' ? t('debit') : t('credit'),
                        line: String(autoBalancePlan.targetIndex + 1),
                      })
                    : t('autoBalance.button')
                }
                onClick={handleAutoBalance}
              >
                {t('autoBalance.button')}
              </Button>
            )}
          </div>
        )}
        <div role="status" aria-live="polite" className="empty:hidden">
          {autoBalanceNotice ? (
            <p data-testid="journal-voucher-auto-balance-notice" className="mt-1.5 text-xs text-subtle-foreground tabular-nums">
              {t('autoBalance.filled', {
                amount: f.money(autoBalanceNotice.canonicalAmount, bookCurrency),
                side: autoBalanceNotice.side === 'debit' ? t('debit') : t('credit'),
                line: autoBalanceNotice.line,
              })}
            </p>
          ) : null}
        </div>
      </div>

      <AdvanceOpenHint partyIds={advancePartyIds} date={date} legalEntityId={entity.legalEntityId} ready={canQueryTenant} />

      {!details && (
        <div>
          <Button type="button" variant="ghost" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setDetails(true)}>
            {t('moreDetails')}
          </Button>
        </div>
      )}

      {formLevel && (
        <div className="accounting-panel-reveal">
          <ErrorText>{t(`formProblems.${formLevel}`)}</ErrorText>
        </div>
      )}
      {activeRequestError && (
        <div className="accounting-panel-reveal">
          <ErrorText>{refused ? t(`problems.${refused}`) : errorMessage(activeRequestError)}</ErrorText>
        </div>
      )}
    </FormPanel>
  );
}
