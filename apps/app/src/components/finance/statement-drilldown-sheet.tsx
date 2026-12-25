// SPDX-License-Identifier: AGPL-3.0-only
// Wave 7C-1B (#10959): Accessible GL/voucher drilldown PeekSheet (finance.statement.line_drilldown),
// variance trend badge, and autonomous Ly variance commentary card (DESIGN.md 1.1 / #1210: domain
// CoworkerAttribution card only, zero conversational chat controls, 100% deterministic AI-off fallback).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  STATEMENT_DRILLDOWN_LIMIT_DEFAULT,
  isInternationalRegime,
  type AccountingRegime,
  type StatementKind,
  type StatementLineDrilldown,
  type StatementsVariance,
  type StatementTopMover,
  type StatementVarianceCommentaryOut,
  type VarianceDirection,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { orpc } from '../../lib/api.ts';
import { formatMoney } from '../../lib/format.ts';
import {
  formatDeltaMoney,
  formatDeltaPct,
  statementVarianceFingerprint,
  varianceAmountToneClass,
  varianceBadgeVariant,
} from '../../lib/statement-variance.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import {
  CodeText,
  DataTable,
  Empty,
  LoadError,
  MoneyText,
  PeekSheet,
  TableSkeleton,
  type PeekSheetProps,
} from '../ui.tsx';

const NUM = 'text-right tabular-nums';
const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

export function VariancePctBadge({
  deltaPct,
  direction,
  testId,
}: {
  deltaPct: string | null;
  direction: VarianceDirection;
  testId?: string | undefined;
}) {
  const t = useTranslations('ledger');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const formatted = formatDeltaPct(deltaPct, locale);
  if (formatted === null) {
    if (direction === 'flat') {
      return (
        <span
          className="text-xs text-muted-foreground tabular-nums"
          aria-label={t('variance.priorZeroAria')}
          data-testid={testId}
        >
          {t('variance.notAvailable')}
        </span>
      );
    }
    return (
      <Badge
        variant="outline"
        className="tabular-nums"
        aria-label={t('variance.priorZeroAria')}
        data-testid={testId}
      >
        {t('variance.notAvailable')}
      </Badge>
    );
  }
  return (
    <Badge
      variant={varianceBadgeVariant(direction)}
      className="tabular-nums"
      data-testid={testId}
    >
      {formatted}
    </Badge>
  );
}

export interface StatementDrilldownTarget {
  statement: StatementKind;
  lineCode: string;
  lineLabel: string;
  fromDate: string;
  toDate: string;
  compareFromDate?: string | undefined;
  compareToDate?: string | undefined;
  compareLabel?: string | undefined;
  regime?: AccountingRegime | undefined;
  currency?: string | undefined;
}

export interface StatementDrilldownSheetProps {
  open: boolean;
  onClose: () => void;
  slug: string;
  period: string;
  legalEntityId?: string | undefined;
  orgMatchesSlug?: boolean | undefined;
  target: StatementDrilldownTarget | null;
  sheetId: string;
  finalFocus?: PeekSheetProps['finalFocus'];
}

export function StatementDrilldownSheet({
  open,
  onClose,
  slug,
  period,
  legalEntityId,
  orgMatchesSlug = true,
  target,
  sheetId,
  finalFocus,
}: StatementDrilldownSheetProps) {
  const t = useTranslations('ledger');
  const tc = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const bookCurrency = target?.currency ?? orgCurrency;
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const canOpen = open && orgMatchesSlug && target !== null;

  const queryInput = useMemo(
    () =>
      target
        ? {
            ...(legalEntityId ? { legalEntityId } : {}),
            statement: target.statement,
            lineCode: target.lineCode,
            fromDate: target.fromDate,
            toDate: target.toDate,
            ...(target.compareFromDate ? { compareFromDate: target.compareFromDate } : {}),
            ...(target.compareToDate ? { compareToDate: target.compareToDate } : {}),
            limit: STATEMENT_DRILLDOWN_LIMIT_DEFAULT,
          }
        : {
            statement: 'b01' as const,
            lineCode: '110',
            fromDate: '2026-01-01',
            toDate: '2026-01-31',
            limit: STATEMENT_DRILLDOWN_LIMIT_DEFAULT,
          },
    [legalEntityId, target],
  );

  const drilldownQuery = useQuery<StatementLineDrilldown>({
    ...orpc.ledger.statementLineDrilldown.queryOptions({ input: queryInput }),
    enabled: canOpen,
  });

  const data =
    canOpen &&
    drilldownQuery.data &&
    drilldownQuery.data.statement === target.statement &&
    drilldownQuery.data.lineCode === target.lineCode &&
    drilldownQuery.data.fromDate === target.fromDate &&
    drilldownQuery.data.toDate === target.toDate &&
    (!legalEntityId || drilldownQuery.data.legalEntityId === legalEntityId)
      ? drilldownQuery.data
      : undefined;

  const effectiveRegime = data?.regime ?? target?.regime;
  const isIntl = effectiveRegime !== undefined && isInternationalRegime(effectiveRegime);
  const statementCodeLabel = target
    ? isIntl
      ? t(`drilldown.intlStatementBadge.${target.statement}`)
      : target.statement.toUpperCase()
    : '';
  const deltaAmountLabel = isIntl ? t('drilldown.deltaAmount', { currency: bookCurrency }) : t('columns.deltaVnd');
  const hasComparison = data !== undefined && data.lineTotal.prior !== null;

  const rangeDescription = target
    ? target.statement === 'b01'
      ? t('drilldown.asOfRange', { date: f.date(target.toDate) })
      : t('drilldown.periodRange', { from: f.date(target.fromDate), to: f.date(target.toDate) })
    : undefined;

  return (
    <PeekSheet
      open={canOpen}
      onClose={onClose}
      peekId={sheetId}
      size="wide"
      finalFocus={finalFocus}
      data-testid="statement-drilldown-sheet"
      badges={
        target ? (
          <>
            <Badge variant="brand" className={WRAP_BADGE_CLASS} data-testid="statement-drilldown-statement-badge">
              {statementCodeLabel}
            </Badge>
            <Badge variant="outline" className={cn(WRAP_BADGE_CLASS, 'font-mono')}>
              {t('drilldown.lineCodeBadge', { code: target.lineCode })}
            </Badge>
            {effectiveRegime ? (
              <Badge variant="secondary" className={WRAP_BADGE_CLASS} data-testid="statement-drilldown-regime-badge">
                {ACCOUNTING_STANDARD_META[effectiveRegime].shortLabel}
              </Badge>
            ) : null}
            {isIntl ? (
              <Badge
                variant="outline"
                className={cn(WRAP_BADGE_CLASS, 'font-mono')}
                data-testid="statement-drilldown-currency-badge"
              >
                {bookCurrency}
              </Badge>
            ) : null}
          </>
        ) : null
      }
      title={target ? target.lineLabel : t('drilldown.title')}
      description={
        target
          ? target.compareLabel
            ? `${rangeDescription} · ${target.compareLabel}`
            : rangeDescription
          : undefined
      }
      actions={
        <>
          {target ? (
            <Link
              to="/$slug/journal"
              params={{ slug }}
              search={{ from: target.fromDate, to: target.toDate }}
              onClick={onClose}
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'h-auto min-h-11 max-w-full whitespace-normal py-2',
              )}
              data-testid="statement-drilldown-open-journal"
            >
              {t('drilldown.openPeriodJournal')}
            </Link>
          ) : null}
          <Button type="button" variant="secondary" size="sm" className="min-h-11" onClick={onClose}>
            {tc('close')}
          </Button>
        </>
      }
    >
      <div id={sheetId} className="space-y-5">
        {drilldownQuery.isPending ? (
          <div data-testid="statement-drilldown-loading">
            <TableSkeleton columns={4} rows={4} />
          </div>
        ) : drilldownQuery.error ? (
          <LoadError
            error={drilldownQuery.error}
            refetch={drilldownQuery.refetch}
            isFetching={drilldownQuery.isFetching}
          />
        ) : data ? (
          <>
            {/* Summary KPI Strip */}
            <div
              className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
              data-testid="statement-drilldown-summary"
            >
              <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('drilldown.summaryCurrent')}</p>
                <p className="mt-1 text-sm font-semibold text-foreground" data-testid="statement-drilldown-current">
                  <MoneyText>{formatMoney(data.lineTotal.current, locale, bookCurrency)}</MoneyText>
                </p>
              </div>
              {hasComparison && data.lineTotal.prior !== null ? (
                <>
                  <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
                    <p className="text-xs text-muted-foreground">{t('drilldown.summaryPrior')}</p>
                    <p className="mt-1 text-sm font-semibold text-foreground" data-testid="statement-drilldown-prior">
                      <MoneyText>{formatMoney(data.lineTotal.prior, locale, bookCurrency)}</MoneyText>
                    </p>
                  </div>
                  <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
                    <p className="text-xs text-muted-foreground">{deltaAmountLabel}</p>
                    <p
                      className={cn(
                        'mt-1 text-sm font-semibold',
                        varianceAmountToneClass(data.lineTotal.direction ?? 'flat'),
                      )}
                      data-testid="statement-drilldown-delta-vnd"
                    >
                      <MoneyText>{formatDeltaMoney(data.lineTotal.deltaVnd ?? '0', locale, bookCurrency)}</MoneyText>
                    </p>
                  </div>
                  <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
                    <p className="text-xs text-muted-foreground">{t('columns.deltaPct')}</p>
                    <div className="mt-1">
                      <VariancePctBadge
                        deltaPct={data.lineTotal.deltaPct}
                        direction={data.lineTotal.direction ?? 'flat'}
                        testId="statement-drilldown-delta-pct"
                      />
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            {/* Contributing GL Accounts */}
            <section className="space-y-2.5" aria-labelledby={`${sheetId}-accounts-heading`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={`${sheetId}-accounts-heading`} className="text-sm font-semibold text-foreground">
                  {t('drilldown.accountsTitle')}
                </h3>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('drilldown.accountsCount', { count: String(data.accounts.length) })}
                </span>
              </div>
              {data.accounts.length === 0 ? (
                <Empty title={t('drilldown.accountsEmpty')} hint={t('drilldown.accountsEmptyHint')} />
              ) : (
                <DataTable
                  stacked
                  fit
                  numeric={hasComparison ? [2, 3, 4, 5] : [2]}
                  head={[
                    t('columns.code'),
                    t('columns.name'),
                    t('drilldown.summaryCurrent'),
                    ...(hasComparison
                      ? [t('drilldown.summaryPrior'), deltaAmountLabel, t('columns.deltaPct')]
                      : []),
                  ]}
                >
                  {data.accounts.map((acc) => (
                    <TableRow key={acc.accountCode} data-testid={`statement-drilldown-account-${acc.accountCode}`}>
                      <TableCell data-label={t('columns.code')} className="font-mono text-xs">
                        <Link
                          to="/$slug/ledger"
                          params={{ slug }}
                          search={{ period, report: 'generalLedger', account: acc.accountCode }}
                          onClick={onClose}
                          className="inline-flex min-h-11 items-center text-link underline-offset-4 hover:underline"
                          aria-label={t('openAccountLedger', { code: acc.accountCode })}
                        >
                          <CodeText>{acc.accountCode}</CodeText>
                        </Link>
                      </TableCell>
                      <TableCell data-label={t('columns.name')} className="text-foreground break-words">
                        {acc.accountName}
                      </TableCell>
                      <TableCell data-label={t('drilldown.summaryCurrent')} className={NUM}>
                        <MoneyText>{formatMoney(acc.current, locale, bookCurrency)}</MoneyText>
                      </TableCell>
                      {hasComparison ? (
                        <>
                          <TableCell data-label={t('drilldown.summaryPrior')} className={NUM}>
                            <MoneyText>{formatMoney(acc.prior ?? '0', locale, bookCurrency)}</MoneyText>
                          </TableCell>
                          <TableCell
                            data-label={deltaAmountLabel}
                            className={cn(NUM, varianceAmountToneClass(acc.direction ?? 'flat'))}
                          >
                            <MoneyText>{formatDeltaMoney(acc.deltaVnd ?? '0', locale, bookCurrency)}</MoneyText>
                          </TableCell>
                          <TableCell data-label={t('columns.deltaPct')} className={NUM}>
                            <VariancePctBadge
                              deltaPct={acc.deltaPct}
                              direction={acc.direction ?? 'flat'}
                            />
                          </TableCell>
                        </>
                      ) : null}
                    </TableRow>
                  ))}
                </DataTable>
              )}
            </section>

            {/* Top Contributing Vouchers (NEVER displays raw Postgres UUIDs) */}
            <section className="space-y-2.5" aria-labelledby={`${sheetId}-vouchers-heading`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={`${sheetId}-vouchers-heading`} className="text-sm font-semibold text-foreground">
                  {t('drilldown.vouchersTitle')}
                </h3>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('drilldown.vouchersCount', { count: String(data.vouchers.length) })}
                </span>
              </div>
              {data.truncated ? (
                <p className="text-xs text-muted-foreground" data-testid="statement-drilldown-truncated">
                  {t('drilldown.truncatedHint', { count: String(data.vouchers.length) })}
                </p>
              ) : null}
              {data.vouchers.length === 0 ? (
                <Empty title={t('drilldown.vouchersEmpty')} hint={t('drilldown.vouchersEmptyHint')} />
              ) : (
                <ul className="space-y-2" data-testid="statement-drilldown-vouchers">
                  {data.vouchers.map((voucher, index) => (
                    <li
                      key={voucher.entryId}
                      className="rounded-lg border border-border bg-card p-3 space-y-2"
                      data-testid={`statement-drilldown-voucher-${index}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <CodeText className="text-xs font-semibold text-foreground">
                              {voucher.voucherLabel}
                            </CodeText>
                            <Badge variant="secondary" className={WRAP_BADGE_CLASS}>
                              {t(`drilldown.sourceKinds.${voucher.sourceKind}`)}
                            </Badge>
                            {voucher.reversal ? (
                              <Badge variant="warning" className={WRAP_BADGE_CLASS}>
                                {t('reversalBadge')}
                              </Badge>
                            ) : null}
                          </div>
                          <p className="text-sm text-foreground break-words">{voucher.description}</p>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                            <span className="tabular-nums">{f.date(voucher.entryDate)}</span>
                            {voucher.partyName ? (
                              <span className="min-w-0 break-words">{voucher.partyName}</span>
                            ) : null}
                            {voucher.accountCodes.length > 0 ? (
                              <CodeText className="text-xs">
                                {t('drilldown.voucherAccounts', { codes: voucher.accountCodes.join(', ') })}
                              </CodeText>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-2">
                          <MoneyText className="text-sm font-semibold text-foreground">
                            {formatMoney(voucher.amountVnd, locale, bookCurrency)}
                          </MoneyText>
                          <Link
                            to="/$slug/journal"
                            params={{ slug }}
                            search={{ from: voucher.entryDate, to: voucher.entryDate }}
                            hash={`entry-${voucher.entryId}`}
                            onClick={onClose}
                            className={ACTION_LINK_CLASS}
                            aria-label={t('drilldown.openVoucherAria', { label: voucher.voucherLabel })}
                            data-testid={`statement-drilldown-voucher-link-${index}`}
                          >
                            {t('drilldown.openVoucher')}
                          </Link>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </PeekSheet>
  );
}

export interface StatementVarianceCommentaryCardProps {
  period: string;
  legalEntityId?: string | undefined;
  regime: AccountingRegime;
  currency?: string | undefined;
  orgMatchesSlug?: boolean | undefined;
  b01Balanced: boolean;
  compareB02Period: string | null;
  compareB01AsOf: string | null;
  variance?: StatementsVariance | undefined;
}

function buildDeterministicHighlight(
  mover: StatementTopMover,
  locale: 'vi' | 'en',
  t: ReturnType<typeof useTranslations<'ledger'>>,
  currency: string = 'VND',
  isIntl: boolean = false,
): string {
  const statementCode = isIntl
    ? t(`drilldown.intlStatementBadge.${mover.statement}`)
    : mover.statement.toUpperCase();
  const deltaVnd = formatDeltaMoney(mover.deltaVnd, locale, currency);
  const deltaPct = formatDeltaPct(mover.deltaPct, locale);
  if (isIntl) {
    if (deltaPct === null) {
      return t('commentary.deterministicItemIntlNew', {
        statement: statementCode,
        label: mover.label,
        deltaVnd,
      });
    }
    return t('commentary.deterministicItemIntl', {
      statement: statementCode,
      label: mover.label,
      deltaVnd,
      deltaPct,
    });
  }
  if (deltaPct === null) {
    return t('commentary.deterministicItemNew', {
      statement: statementCode,
      code: mover.code,
      label: mover.label,
      deltaVnd,
    });
  }
  return t('commentary.deterministicItem', {
    statement: statementCode,
    code: mover.code,
    label: mover.label,
    deltaVnd,
    deltaPct,
  });
}

/**
 * Autonomous Ly comparative variance commentary card ("Điểm biến động chính kỳ này").
 * Displays 100% deterministic variance highlights immediately (works fully with AI off/capped),
 * and supports opt-in fingerprinted AI narrative enrichment via CoworkerAttribution ({finance})
 * with a strict stale-scope guard across entity, period, comparison, and variance figures.
 * Strictly zero coworker chat buttons or drawers (DESIGN.md 1.1 / #1210).
 */
export function StatementVarianceCommentaryCard({
  period,
  legalEntityId,
  regime,
  currency,
  orgMatchesSlug = true,
  b01Balanced,
  compareB02Period,
  compareB01AsOf,
  variance,
}: StatementVarianceCommentaryCardProps) {
  const t = useTranslations('ledger');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const bookCurrency = currency ?? orgCurrency;
  const isIntl = isInternationalRegime(regime);
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const ai = useAiAvailability('finance', { enabled: orgMatchesSlug });
  const [requestedFingerprint, setRequestedFingerprint] = useState<string | null>(null);

  const movers = useMemo(() => (variance?.topMovers.combined ?? []).slice(0, 5), [variance]);
  const hasMovers = movers.length > 0;
  const b02Basis = variance?.topMovers.b02Basis ?? null;

  const basisSummary = useMemo(() => {
    const parts: string[] = [];
    if (compareB01AsOf) {
      parts.push(
        t(isIntl ? 'commentary.basisIntlBs' : 'commentary.basisB01', { date: f.date(compareB01AsOf) }),
      );
    }
    if (compareB02Period) {
      parts.push(
        t(isIntl ? 'commentary.basisIntlIs' : 'commentary.basisB02', { period: compareB02Period }),
      );
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [compareB01AsOf, compareB02Period, f, isIntl, t]);

  const fingerprint = useMemo(
    () =>
      statementVarianceFingerprint({
        legalEntityId,
        period,
        regime,
        currency: bookCurrency,
        b01Balanced,
        b02Basis,
        compareB02Period,
        compareB01AsOf,
        locale,
        variance,
      }),
    [legalEntityId, period, regime, bookCurrency, b01Balanced, b02Basis, compareB02Period, compareB01AsOf, locale, variance],
  );

  // Stale-scope & fail-closed slug guard: only queries and displays AI commentary when the active scope matches.
  const optedInForScope = orgMatchesSlug && requestedFingerprint === fingerprint;

  const baseOptions = orpc.ledger.statementVarianceCommentary.queryOptions({
    input: {
      period,
      ...(legalEntityId ? { legalEntityId } : {}),
      lang: locale,
    },
  });

  const commentaryQuery = useQuery<StatementVarianceCommentaryOut>({
    ...baseOptions,
    queryKey: [...baseOptions.queryKey, fingerprint],
    enabled: optedInForScope && hasMovers,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const activeData =
    optedInForScope && !commentaryQuery.isFetching && !commentaryQuery.isError
      ? commentaryQuery.data
      : undefined;
  const aiUsed = activeData?.ai === 'used' && activeData.fallback === false;

  const deterministic = useMemo(() => {
    if (!hasMovers) {
      return {
        headline: t('commentary.quietHeadline', { period }),
        highlights: [t(isIntl ? 'commentary.quietHintIntl' : 'commentary.quietHint')],
      };
    }
    return {
      headline: t('commentary.deterministicHeadline', { count: String(movers.length), period }),
      highlights: movers.map((mover) => buildDeterministicHighlight(mover, locale, t, bookCurrency, isIntl)),
    };
  }, [hasMovers, movers, period, locale, t, bookCurrency, isIntl]);

  const headline = activeData?.headline.trim() ? activeData.headline : deterministic.headline;
  const highlights =
    activeData && activeData.highlights.length > 0 ? activeData.highlights : deterministic.highlights;

  const fallbackStateNote = useMemo(() => {
    if (!optedInForScope || commentaryQuery.isFetching) return null;
    if (commentaryQuery.isError) return t('commentary.aiState.failed');
    if (activeData && activeData.ai !== 'used') {
      return t(`commentary.aiState.${activeData.ai}`);
    }
    return null;
  }, [optedInForScope, commentaryQuery.isFetching, commentaryQuery.isError, activeData, t]);

  const canTriggerAi =
    orgMatchesSlug &&
    ai.status === 'ready' &&
    hasMovers &&
    !aiUsed &&
    !(optedInForScope && (activeData?.ai === 'off' || activeData?.ai === 'quiet'));

  return (
    <ProposalSurface
      as="section"
      proposed={aiUsed}
      data-testid="statement-variance-commentary"
      data-ai-mode={aiUsed ? 'ai' : 'fallback'}
      data-scope-fingerprint={fingerprint}
    >
      <CoworkerAttribution
        coworker="finance"
        title={t('commentary.title')}
        titleAs="h2"
        badgeLabel={aiUsed ? t('commentary.aiBadge') : t('commentary.fallbackBadge')}
        badgeVariant={aiUsed ? 'proposal' : 'secondary'}
        source={aiUsed ? t('commentary.aiSource') : t('commentary.fallbackSource')}
        tag={aiUsed ? 'ai' : 'rule'}
        aside={
          canTriggerAi ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
              loading={commentaryQuery.isFetching}
              onClick={() => {
                if (optedInForScope) {
                  void commentaryQuery.refetch();
                } else {
                  setRequestedFingerprint(fingerprint);
                }
              }}
              data-testid="statement-commentary-ai-trigger"
            >
              {t('commentary.generateAi')}
            </Button>
          ) : null
        }
      />
      {basisSummary ? (
        <p className="mt-1.5 text-xs text-muted-foreground" data-testid="statement-commentary-basis">
          {t('commentary.basisLabel', { basis: basisSummary })}
        </p>
      ) : null}
      <p
        className="mt-2 text-sm font-medium leading-relaxed text-foreground break-words"
        data-testid="statement-commentary-headline"
      >
        {headline}
      </p>
      {highlights.length > 0 ? (
        <ul
          className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground"
          data-testid="statement-commentary-highlights"
        >
          {highlights.map((item, idx) => (
            <li key={`${idx}-${item.slice(0, 24)}`} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      ) : null}
      {fallbackStateNote ? (
        <p
          className="mt-2 text-xs text-subtle-foreground"
          role="status"
          data-testid="statement-commentary-state-note"
        >
          {fallbackStateNote}
        </p>
      ) : null}
    </ProposalSurface>
  );
}
