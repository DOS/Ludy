// SPDX-License-Identifier: AGPL-3.0-only
// Mutual AR/AP Debt Offset panel (VN 131/331 and Global 1100/2000):
// - Deterministic decimal.js Netting KPI strip (open AR, open AP, max offsetable, cash conserved)
// - Bounded partial-offset amount input in (0, offsetable] respecting CURRENCY_MINOR_UNITS
// - Formula-safe UTF-8 BOM RFC 4180 CRLF audit CSV export
// - Fail-closed orgMatchesSlug guard and [slug, legalEntityId] state reset
// - Works 100% with AI off; prepares a journal voucher draft for human review in Approval Inbox.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  isGlobalPack,
  type AccountingRegime,
  type DebtOffsetCandidate,
  type JournalVoucherRequest,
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
import { Label } from '@ludy/ui/components/label';
import { Skeleton } from '@ludy/ui/components/skeleton';
import type { Locale } from '../i18n/locale.ts';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  buildDebtOffsetCandidatesCsv,
  debtOffsetCsvFilename,
  debtOffsetMinorUnits,
  downloadDebtOffsetCsv,
  formatInitialOffsetAmount,
  reformatOffsetAmountOnLocaleChange,
  resolveDebtOffsetAccounts,
  summarizeDebtOffsetCandidates,
  validatePartialOffsetAmount,
  type DebtOffsetCsvLabels,
} from '../lib/debt-offset-csv.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';

export interface DebtOffsetAdvancePanelProps {
  slug: string;
  legalEntityId?: string | undefined;
  ready?: boolean | undefined;
  isGlobalPack?: boolean | undefined;
  bookCurrency?: string | undefined;
  regime?: AccountingRegime | undefined;
}

function toJournalCopy(proposal: JournalVoucherRequest): JournalCopy {
  return {
    description: proposal.description,
    date: proposal.date,
    lines: proposal.lines.map((line) => ({
      account: line.account,
      debit: line.debit,
      credit: line.credit,
      ...(line.partyId ? { partyId: line.partyId } : {}),
      ...(line.memo ? { memo: line.memo } : {}),
    })),
  };
}

export function DebtOffsetAdvancePanel({
  slug,
  legalEntityId,
  ready = false,
  isGlobalPack: isGlobalPackProp,
  bookCurrency: bookCurrencyProp,
  regime: regimeProp,
}: DebtOffsetAdvancePanelProps) {
  const t = useTranslations('financeDebtOffset');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const contextCurrency = useOrgCurrency();
  const live = useStreamLive();

  const headingId = useId();
  const amountInputId = useId();
  const amountHintId = useId();
  const amountErrorId = useId();

  // Always read org.get (deduplicated by TanStack Query) so tenant switches fail closed immediately.
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug) && orgQuery.data?.slug === slug;
  const orgMismatchedSlug = orgQuery.data != null && orgQuery.data.slug !== slug;

  const effectiveIsGlobal = orgMatchesSlug
    ? (isGlobalPackProp ?? isGlobalPack(orgQuery.data))
    : orgMismatchedSlug
      ? false
      : Boolean(isGlobalPackProp);

  const booksEffectiveInput = useMemo(
    () => (legalEntityId ? { legalEntityId } : {}),
    [legalEntityId],
  );
  const booksEffectiveQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({ input: booksEffectiveInput }),
    enabled: Boolean(ready) && orgMatchesSlug && effectiveIsGlobal && regimeProp === undefined,
  });

  const activeRegime: AccountingRegime | undefined =
    regimeProp ?? (orgMatchesSlug ? booksEffectiveQuery.data?.regime : undefined);

  const accounts = useMemo(
    () => resolveDebtOffsetAccounts({ regime: activeRegime, isGlobalPack: effectiveIsGlobal }),
    [activeRegime, effectiveIsGlobal],
  );

  const bookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(bookCurrencyProp ?? orgQuery.data?.baseCurrency ?? contextCurrency)
    : bookCurrencyProp
      ? normalizeOrgCurrency(bookCurrencyProp)
      : effectiveIsGlobal
        ? 'USD'
        : 'VND';

  const minorUnits = debtOffsetMinorUnits(bookCurrency);

  const scopeKey = `${slug}|${legalEntityId ?? ''}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const proposeSeqRef = useRef(0);

  const [seenScopeKey, setSeenScopeKey] = useState(scopeKey);
  const [selectedCandidate, setSelectedCandidate] = useState<DebtOffsetCandidate | null>(null);
  const [amountDraft, setAmountDraft] = useState<{ readonly text: string; readonly locale: Locale }>({
    text: '',
    locale,
  });
  const [voucherOpen, setVoucherOpen] = useState<{ readonly copy: JournalCopy } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  if (seenScopeKey !== scopeKey) {
    proposeSeqRef.current += 1;
    setSeenScopeKey(scopeKey);
    setSelectedCandidate(null);
    setAmountDraft({ text: '', locale });
    setVoucherOpen(null);
    setLiveAnnouncement('');
  }

  const candidatesInput = useMemo(
    () => (legalEntityId ? { legalEntityId } : {}),
    [legalEntityId],
  );

  const debtQuery = useQuery({
    ...orpc.financeDebtOffset.candidates.queryOptions({ input: candidatesInput }),
    enabled: Boolean(ready) && orgMatchesSlug,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const proposeMutation = useMutation(orpc.financeDebtOffset.propose.mutationOptions());
  const { reset: resetPropose } = proposeMutation;

  useEffect(() => {
    proposeSeqRef.current += 1;
    resetPropose();
    if (!orgMatchesSlug) {
      setSelectedCandidate(null);
      setAmountDraft({ text: '', locale: localeRef.current });
      setVoucherOpen(null);
      setLiveAnnouncement('');
    }
  }, [slug, legalEntityId, orgMatchesSlug, resetPropose]);

  useEffect(() => {
    setAmountDraft((prev) => {
      if (prev.locale === locale) return prev;
      if (!selectedCandidate) return { text: prev.text, locale };
      return reformatOffsetAmountOnLocaleChange(prev.text, prev.locale, locale, bookCurrency);
    });
  }, [locale, bookCurrency, selectedCandidate]);

  // Fail closed: never display cached candidates from another org during a slug transition.
  const scopedData = orgMatchesSlug ? debtQuery.data : undefined;
  const candidates = scopedData?.candidates ?? [];
  const kpi = useMemo(() => summarizeDebtOffsetCandidates(candidates), [candidates]);

  const activeCandidate = orgMatchesSlug ? selectedCandidate : null;

  const amountValidation = useMemo(() => {
    if (!activeCandidate) return null;
    return validatePartialOffsetAmount({
      rawInput: amountDraft.text,
      candidate: activeCandidate,
      currency: bookCurrency,
      locale: amountDraft.locale,
    });
  }, [activeCandidate, amountDraft, bookCurrency]);

  const openCandidateDialog = (candidate: DebtOffsetCandidate) => {
    if (!orgMatchesSlug) return;
    proposeSeqRef.current += 1;
    resetPropose();
    setSelectedCandidate(candidate);
    setAmountDraft({
      text: formatInitialOffsetAmount(candidate.offsetable, bookCurrency, locale),
      locale,
    });
  };

  const closeCandidateDialog = () => {
    proposeSeqRef.current += 1;
    setSelectedCandidate(null);
    setAmountDraft({ text: '', locale });
    resetPropose();
  };

  const handleUseMaximum = () => {
    if (!activeCandidate) return;
    setAmountDraft({
      text: formatInitialOffsetAmount(activeCandidate.offsetable, bookCurrency, locale),
      locale,
    });
  };

  const handleProposeSubmit = () => {
    if (!orgMatchesSlug || !activeCandidate || !amountValidation || !amountValidation.ok) return;
    const submittedScope = scopeKey;
    const submitSeq = proposeSeqRef.current + 1;
    proposeSeqRef.current = submitSeq;
    proposeMutation.mutate(
      {
        partyId: activeCandidate.partyId,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(scopedData?.asOf ? { asOf: scopedData.asOf } : {}),
        amount: amountValidation.canonical,
      },
      {
        onSuccess: (proposal) => {
          if (
            proposeSeqRef.current !== submitSeq ||
            activeScopeRef.current !== submittedScope ||
            !orgMatchesSlugRef.current
          ) {
            return;
          }
          setVoucherOpen({ copy: toJournalCopy(proposal) });
          setSelectedCandidate(null);
          setAmountDraft({ text: '', locale: localeRef.current });
        },
        onError: (err) => {
          if (
            proposeSeqRef.current !== submitSeq ||
            activeScopeRef.current !== submittedScope ||
            !orgMatchesSlugRef.current
          ) {
            return;
          }
          const message = errorMessage(err);
          toast(message || t('dialog.proposeError'), 'error');
        },
      },
    );
  };

  const handleExportCsv = () => {
    if (!canExportCsv || !scopedData) return;
    const labels: DebtOffsetCsvLabels = {
      headers: {
        asOf: t('csv.headers.asOf'),
        partyId: t('csv.headers.partyId'),
        partyName: t('csv.headers.partyName'),
        receivableAccount: t('csv.headers.receivableAccount'),
        openReceivable: t('csv.headers.openReceivable'),
        payableAccount: t('csv.headers.payableAccount'),
        openPayable: t('csv.headers.openPayable'),
        maxOffsetable: t('csv.headers.maxOffsetable'),
        remainingReceivable: t('csv.headers.remainingReceivable'),
        remainingPayable: t('csv.headers.remainingPayable'),
        currency: t('csv.headers.currency'),
        notes: t('csv.headers.notes'),
      },
      truncatedRowLabel: t('csv.truncatedRowLabel'),
      truncatedNote: t('csv.truncatedNote', { count: String(scopedData.candidates.length) }),
    };
    const csv = buildDebtOffsetCandidatesCsv({
      data: scopedData,
      accounts,
      currency: bookCurrency,
      labels,
    });
    const filename = debtOffsetCsvFilename({
      orgSlug: slug,
      asOf: scopedData.asOf,
      currency: bookCurrency,
    });
    downloadDebtOffsetCsv(filename, csv);
    const doneMessage = t('exportCsvDone', { count: String(scopedData.candidates.length) });
    setLiveAnnouncement(doneMessage);
    toast(doneMessage, 'success');
  };

  const validationErrorMessage = useMemo(() => {
    if (!activeCandidate || !amountValidation || amountValidation.ok) return null;
    switch (amountValidation.reason) {
      case 'empty':
        return t('validation.empty');
      case 'invalid_format':
        return t('validation.invalidFormat');
      case 'must_be_positive':
        return t('validation.mustBePositive');
      case 'exceeds_max':
        return t('validation.exceedsMax', {
          max: formatMoney(activeCandidate.offsetable, locale, bookCurrency),
        });
      case 'too_many_decimals':
        return minorUnits === 0
          ? t('validation.wholeOnly', { currency: bookCurrency })
          : t('validation.tooManyDecimals', {
              currency: bookCurrency,
              maxDecimals: String(minorUnits),
            });
    }
  }, [activeCandidate, amountValidation, bookCurrency, locale, minorUnits, t]);

  const needsRegimeLookup = effectiveIsGlobal && regimeProp === undefined;
  const regimeResolved = !needsRegimeLookup || booksEffectiveQuery.data !== undefined;
  const regimeError = orgMatchesSlug && needsRegimeLookup && booksEffectiveQuery.isError;
  const isLoading =
    orgMismatchedSlug ||
    (Boolean(ready) &&
      (orgQuery.isLoading ||
        (orgMatchesSlug && (debtQuery.isLoading || (needsRegimeLookup && booksEffectiveQuery.isLoading)))));
  const canExportCsv = orgMatchesSlug && regimeResolved && Boolean(scopedData) && candidates.length > 0;
  const exportLabel = t('exportCsv');
  const proposeLabel = t('row.propose');
  const useMaxLabel = t('dialog.useMax');
  const activeMaxFormatted = activeCandidate
    ? formatMoney(activeCandidate.offsetable, locale, bookCurrency)
    : '';

  return (
    <Card className="p-4" data-testid="debt-offset-panel">
      <section aria-labelledby={headingId} className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h3>
              <Badge variant="secondary" className="tabular-nums" data-testid="debt-offset-coa-badge">
                {t('coaBadge', { arAccount: accounts.receivable, apAccount: accounts.payable })}
              </Badge>
              {scopedData?.asOf && (
                <Badge variant="outline" className="tabular-nums" data-testid="debt-offset-as-of">
                  {t('asOfLabel', { date: formatDate(scopedData.asOf, locale) })}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('subtitle', { arAccount: accounts.receivable, apAccount: accounts.payable })}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canExportCsv}
            onClick={handleExportCsv}
            className="min-h-11 w-full shrink-0 sm:w-auto"
            aria-label={t('exportCsvAria', { label: exportLabel, count: String(candidates.length) })}
            data-testid="debt-offset-export-csv"
          >
            {exportLabel}
          </Button>
        </div>

        <p
          role="status"
          aria-live="polite"
          className="sr-only"
          data-testid="debt-offset-live-status"
        >
          {liveAnnouncement ||
            (scopedData
              ? t('statusSummary', {
                  count: String(candidates.length),
                  arAccount: accounts.receivable,
                  apAccount: accounts.payable,
                })
              : '')}
        </p>

        {orgMatchesSlug && (debtQuery.isError || regimeError) ? (
          <div className="flex flex-col items-start gap-2" data-testid="debt-offset-error">
            <p role="alert" className="text-sm text-destructive">{t('loadError')}</p>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (debtQuery.isError) void debtQuery.refetch();
                if (regimeError) void booksEffectiveQuery.refetch();
              }}
              className="min-h-11"
              data-testid="debt-offset-retry"
            >
              {t('retry')}
            </Button>
          </div>
        ) : isLoading ? (
          <div
            aria-busy="true"
            aria-label={t('loadingLabel')}
            className="space-y-3"
            data-testid="debt-offset-loading"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Skeleton className="h-16 rounded-lg" />
              <Skeleton className="h-16 rounded-lg" />
              <Skeleton className="h-16 rounded-lg" />
              <Skeleton className="h-16 rounded-lg" />
            </div>
            <Skeleton className="h-14 rounded-lg" />
          </div>
        ) : scopedData && candidates.length > 0 ? (
          <>
            <div
              className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
              data-testid="debt-offset-kpi-strip"
            >
              <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="debt-offset-kpi-ar">
                <p className="text-xs text-muted-foreground">
                  {t('kpi.openAr', { account: accounts.receivable })}
                </p>
                <p className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {formatMoney(kpi.totalOpenReceivable, locale, bookCurrency)}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="debt-offset-kpi-ap">
                <p className="text-xs text-muted-foreground">
                  {t('kpi.openAp', { account: accounts.payable })}
                </p>
                <p className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {formatMoney(kpi.totalOpenPayable, locale, bookCurrency)}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="debt-offset-kpi-max">
                <p className="text-xs text-muted-foreground">{t('kpi.maxOffsetable')}</p>
                <p className="mt-1 text-sm font-semibold text-success tabular-nums">
                  {formatMoney(kpi.totalMaxOffsetable, locale, bookCurrency)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {t('kpi.counterpartyCount', { count: String(kpi.candidateCount) })}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="debt-offset-kpi-cash">
                <p className="text-xs text-muted-foreground">{t('kpi.cashConserved')}</p>
                <p className="mt-1 text-sm font-semibold text-primary tabular-nums">
                  {formatMoney(kpi.cashConserved, locale, bookCurrency)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('kpi.cashConservedHint')}</p>
              </div>
            </div>

            {scopedData.truncated && (
              <p
                role="status"
                className="text-xs text-warning"
                data-testid="debt-offset-truncated"
              >
                {t('truncatedNotice', { count: String(candidates.length) })}
              </p>
            )}

            <div className="flex flex-col gap-2" data-testid="debt-offset-candidates-list">
              {candidates.map((candidate) => (
                <div
                  key={candidate.partyId}
                  className="flex flex-col gap-3 rounded-lg border border-border p-3 motion-safe:transition-colors hover:bg-muted/50 sm:flex-row sm:items-center sm:justify-between"
                  data-testid={`debt-offset-row-${candidate.partyId}`}
                >
                  <div className="min-w-0 space-y-1">
                    <p className="break-words font-medium text-foreground">{candidate.partyName}</p>
                    <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                      <span>
                        {t('row.openAr', {
                          account: accounts.receivable,
                          amount: formatMoney(candidate.open131, locale, bookCurrency),
                        })}
                      </span>
                      <span>
                        {t('row.openAp', {
                          account: accounts.payable,
                          amount: formatMoney(candidate.open331, locale, bookCurrency),
                        })}
                      </span>
                    </p>
                  </div>
                  <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-3">
                    <span className="text-sm font-medium text-success tabular-nums">
                      {t('row.maxOffsetable', {
                        amount: formatMoney(candidate.offsetable, locale, bookCurrency),
                      })}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => openCandidateDialog(candidate)}
                      className="min-h-11 w-full shrink-0 sm:w-auto"
                      aria-label={t('row.proposeAria', {
                        label: proposeLabel,
                        party: candidate.partyName,
                      })}
                      data-testid={`debt-offset-propose-${candidate.partyId}`}
                    >
                      {proposeLabel}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : scopedData ? (
          <p className="text-sm text-muted-foreground" data-testid="debt-offset-empty">
            {t('empty', { arAccount: accounts.receivable, apAccount: accounts.payable })}
          </p>
        ) : null}
      </section>

      <Dialog open={activeCandidate !== null} onOpenChange={(open) => !open && closeCandidateDialog()}>
        <DialogContent showCloseButton={false} data-testid="debt-offset-dialog">
          <DialogHeader>
            <DialogTitle>{t('dialog.title')}</DialogTitle>
            <DialogDescription>
              {activeCandidate
                ? t('dialog.description', {
                    apAccount: accounts.payable,
                    arAccount: accounts.receivable,
                    party: activeCandidate.partyName,
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>

          {activeCandidate && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs sm:grid-cols-3">
                <div>
                  <p className="text-muted-foreground">
                    {t('dialog.openArLabel', { account: accounts.receivable })}
                  </p>
                  <p className="mt-0.5 font-medium text-foreground tabular-nums">
                    {formatMoney(activeCandidate.open131, locale, bookCurrency)}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">
                    {t('dialog.openApLabel', { account: accounts.payable })}
                  </p>
                  <p className="mt-0.5 font-medium text-foreground tabular-nums">
                    {formatMoney(activeCandidate.open331, locale, bookCurrency)}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">{t('dialog.maxOffsetableLabel')}</p>
                  <p className="mt-0.5 font-semibold text-success tabular-nums">
                    {activeMaxFormatted}
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor={amountInputId} className="text-sm font-medium text-foreground">
                    {t('dialog.amountLabel', { currency: bookCurrency })}
                  </Label>
                  {amountValidation?.ok && (
                    <Badge
                      variant={amountValidation.isFullOffset ? 'secondary' : 'outline'}
                      data-testid="debt-offset-mode-badge"
                    >
                      {amountValidation.isFullOffset
                        ? t('dialog.modeFull')
                        : t('dialog.modePartial')}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id={amountInputId}
                    type="text"
                    inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                    value={amountDraft.text}
                    onChange={(event) =>
                      setAmountDraft({ text: event.target.value, locale })
                    }
                    aria-invalid={validationErrorMessage !== null}
                    aria-describedby={
                      validationErrorMessage ? `${amountHintId} ${amountErrorId}` : amountHintId
                    }
                    className="min-h-11 flex-1 tabular-nums"
                    data-testid="debt-offset-amount-input"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleUseMaximum}
                    className="min-h-11 shrink-0"
                    aria-label={t('dialog.useMaxAria', {
                      label: useMaxLabel,
                      max: activeMaxFormatted,
                    })}
                    data-testid="debt-offset-use-max"
                  >
                    {useMaxLabel}
                  </Button>
                </div>

                <p id={amountHintId} className="text-xs text-muted-foreground">
                  {minorUnits === 0
                    ? t('dialog.amountHintWhole', {
                        max: activeMaxFormatted,
                        currency: bookCurrency,
                      })
                    : t('dialog.amountHint', {
                        max: activeMaxFormatted,
                        decimals: String(minorUnits),
                      })}
                </p>

                {validationErrorMessage && (
                  <p
                    id={amountErrorId}
                    role="alert"
                    className="text-xs text-destructive"
                    data-testid="debt-offset-amount-error"
                  >
                    {validationErrorMessage}
                  </p>
                )}
              </div>

              {amountValidation?.ok && (
                <div
                  className="rounded-lg border border-border bg-background p-3 text-xs"
                  data-testid="debt-offset-preview"
                >
                  <p className="font-medium text-foreground">{t('dialog.previewTitle')}</p>
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">
                        {t('dialog.remainingAr', { account: accounts.receivable })}
                      </span>
                      <span
                        className="font-medium text-foreground tabular-nums"
                        data-testid="debt-offset-preview-ar"
                      >
                        {formatMoney(amountValidation.remainingReceivable, locale, bookCurrency)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">
                        {t('dialog.remainingAp', { account: accounts.payable })}
                      </span>
                      <span
                        className="font-medium text-foreground tabular-nums"
                        data-testid="debt-offset-preview-ap"
                      >
                        {formatMoney(amountValidation.remainingPayable, locale, bookCurrency)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={closeCandidateDialog}
              className="min-h-11"
              data-testid="debt-offset-dialog-cancel"
            >
              {t('dialog.cancel')}
            </Button>
            <Button
              type="button"
              disabled={
                !orgMatchesSlug ||
                !activeCandidate ||
                !amountValidation?.ok ||
                proposeMutation.isPending
              }
              onClick={handleProposeSubmit}
              className="min-h-11"
              data-testid="debt-offset-dialog-submit"
            >
              {proposeMutation.isPending ? t('dialog.submitting') : t('dialog.submit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {orgMatchesSlug && voucherOpen && (
        <JournalVoucherFormPanel
          slug={slug}
          onClose={() => setVoucherOpen(null)}
          copyFrom={voucherOpen.copy}
        />
      )}
    </Card>
  );
}
