// SPDX-License-Identifier: AGPL-3.0-only
// VN Tax Compliance & Balance Flux panel inside /accounting (Wave 33-4, Refs #13541).
// - VN Tax Compliance Alerts (VN orgs only, fail-closed on orgMatchesSlug): filterable 7-pair cross-audit
//   findings with severity badges, offline bitemporal legal citations (LegalCitationBadge + LegalArticleDrawer),
//   amounts via formatMoney/<MoneyText>, and direct remediation links.
// - Balance Flux & Unusual Entries Review (all regimes): responsive desktop semantic table (1440px) and
//   mobile stacked cards (375px, zero horizontal overflow) showing prior, current, delta, and % change
//   from decimal strings only, plus audited human mark-reviewed action via finance.unusual_entries.review.
// DESIGN.md 1.1: ZERO "Hỏi Ly" / "Ask Ly" / "Nhờ Ly" buttons, chat drawers, or coworker chat switchers.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  UNUSUAL_NEW_ACCOUNT_MONTHS,
  isGlobalPack,
  vietnamToday,
  type FinanceExpenseVariance,
  type FinanceUnusualEntries,
  type TaxRiskAuditOut,
  type TaxRiskFindingContract,
  type TaxRiskPairKeyContract,
  type TaxRiskSeverityContract,
  type UnusualEntryHit,
  type UnusualEntryRule,
} from '@ludy/kernel-contract';
import type { ResolvedLegalCitation } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../entity-switcher.tsx';
import { LegalArticleDrawer, LegalCitationBadge } from './legal-article-drawer.tsx';
import { VarianceMemoCard } from './variance-memo-card.tsx';
import { CashflowTaxTrendsCard } from './cashflow-tax-trends-card.tsx';
import {
  CardSkeleton,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  RowsSkeleton,
} from '../ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { defaultMonth, pickerMonths } from '../../lib/expense-variance.ts';
import { formatMoney } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';
import { accountText, canReviewEntries, detailKind } from '../../lib/unusual-entries.ts';
import {
  COMPLIANCE_SEVERITY_FILTERS,
  SERVER_FINDING_CODE_ALIASES,
  buildBalanceFluxRows,
  computeDecimalDelta,
  countFindingsBySeverity,
  filterComplianceFindings,
  formatFluxPercent,
  isMonthNotEndedError,
  monthEndIsoDate,
  resolveComplianceCitationDate,
  resolveComplianceCitationId,
  type BalanceFluxRow,
  type ComplianceSeverityFilter,
} from '../../lib/vn-compliance-flux.ts';

const KNOWN_FINDING_CODES = new Set<string>([
  'vat_cut_late_spike',
  'vat_cut_rate_after_end',
  'vat_cut_timing_mismatch',
  'vat_cut_missing_evidence',
  'portal_invoice_mismatch',
  'unfiled_supplementary_sales',
  'sales_number_gaps',
  'rate_split_warnings',
  'portal_list_not_uploaded',
  'vat_133_input_mismatch',
  'vat_3331_output_mismatch',
  'bank_balance_mismatch',
  'negative_cash_days',
  'bank_balance_breaks',
  'unbooked_bank_lines',
  'duplicate_bank_lines',
  'unallocated_ar_ap_lines',
  'open_staff_advances',
  'manual_bank_vouchers',
  'payroll_334_debit_balance',
  'payroll_338_debit_balance',
  'payroll_reversed_unreplaced',
  'payroll_pending_proposals',
  'stock_close_open',
  'stock_negative_closing',
  'stock_156_inventory_mismatch',
  'stock_1381_waiting_shortage',
  'stock_632_cogs_variance',
  'non_cash_invoice_unchecked',
  'cash_voucher_above_threshold',
  'unusual_duplicate_invoice',
  'unusual_control_manual',
  'unusual_amount_outlier',
  'unusual_new_account',
  'unusual_off_day',
  'cit_decree132_interest_cap',
  'cit_decree132_carryforward_expiring',
  'cit_tt96_tk811_penalties',
  'cit_tt96_unpaid_charter_capital',
  'cit_tt96_welfare_cap',
  'cit_provisional_under_80pct',
  'cit_decree441_cash_purchase_review',
  'cit_decree441_cash_payroll_review',
]);

function severityBadgeVariant(
  severity: TaxRiskSeverityContract,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

function riskBandBadgeVariant(
  band: TaxRiskAuditOut['riskBand'],
): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (band === 'no_data') return 'secondary';
  if (band === 'low_risk') return 'success';
  if (band === 'needs_review') return 'warning';
  return 'destructive';
}

function unusualRuleBadgeVariant(rule: UnusualEntryRule): 'destructive' | 'warning' {
  return rule === 'duplicate_invoice' || rule === 'control_manual' ? 'destructive' : 'warning';
}

function formatMonthLabel(month: string): string {
  return `${month.slice(5, 7)}/${month.slice(0, 4)}`;
}

function ComplianceFindingLabel({ finding }: { finding: TaxRiskFindingContract }) {
  const t = useTranslations('vnComplianceFlux');
  const tCodes = useTranslations('financeMonthEndHub.crossAudit.findingCodes');
  if (finding.code === 'payroll_334_unpaid_balance') {
    return <>{t('findingCodes.payroll_334_unpaid_balance', { count: String(finding.count) })}</>;
  }
  if (finding.code === 'payroll_338_outstanding_payable') {
    return (
      <>{t('findingCodes.payroll_338_outstanding_payable', { count: String(finding.count) })}</>
    );
  }
  const mappedCode = SERVER_FINDING_CODE_ALIASES[finding.code] ?? finding.code;
  if (KNOWN_FINDING_CODES.has(mappedCode)) {
    return (
      <>
        {tCodes(mappedCode as Exclude<Parameters<typeof tCodes>[0], 'generic'>, {
          count: String(finding.count),
        })}
      </>
    );
  }
  return <>{tCodes('generic', { code: finding.code, count: String(finding.count) })}</>;
}

function ComplianceFixLink({
  pairKey,
  month,
  slug,
  children,
}: {
  pairKey: TaxRiskPairKeyContract;
  month: string;
  slug: string;
  children: ReactNode;
}) {
  const params = { slug };
  const cls = cn(
    buttonVariants({ variant: 'outline', size: 'sm' }),
    'min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring',
  );
  switch (pairKey) {
    case 'invoices_vat':
      return (
        <Link to="/$slug/portal-invoices" params={params} search={{ period: month }} className={cls}>
          {children}
        </Link>
      );
    case 'vat_ledger':
      return (
        <Link to="/$slug/vat" params={params} search={{ period: month }} className={cls}>
          {children}
        </Link>
      );
    case 'bank_cash_arap':
      return (
        <Link to="/$slug/bank" params={params} search={{ month }} className={cls}>
          {children}
        </Link>
      );
    case 'payroll_ledger':
      return (
        <Link to="/$slug/inbox" params={params} search={{ status: 'pending' }} className={cls}>
          {children}
        </Link>
      );
    case 'stock_ledger':
      return (
        <Link to="/$slug/stock" params={params} className={cls}>
          {children}
        </Link>
      );
    case 'cash_threshold_unusual':
      return (
        <Link to="/$slug/vouchers" params={params} className={cls}>
          {children}
        </Link>
      );
    case 'cit_deductibility_provisional':
      return (
        <Link to="/$slug/accounting/risk-control" params={params} className={cls}>
          {children}
        </Link>
      );
  }
}

function FluxDeltaBadge({
  row,
  locale,
  currency,
}: {
  row: BalanceFluxRow;
  locale: 'vi' | 'en';
  currency: string;
}) {
  const t = useTranslations('vnComplianceFlux');
  const pct = formatFluxPercent(row.percent, row.direction, locale);
  if (row.delta === null) {
    return <span className="text-xs text-muted-foreground">{t('flux.noPrior')}</span>;
  }
  const toneClass =
    row.direction === 'up'
      ? 'text-warning'
      : row.direction === 'down'
        ? 'text-success'
        : 'text-muted-foreground';
  return (
    <div className="flex flex-col items-end gap-0.5">
      <MoneyText className={cn('text-sm font-medium tabular-nums', toneClass)}>
        {row.delta.startsWith('-') || row.delta === '0'
          ? formatMoney(row.delta, locale, currency)
          : `+${formatMoney(row.delta, locale, currency)}`}
      </MoneyText>
      {pct ? (
        <span className={cn('text-xs tabular-nums', toneClass)}>{pct}</span>
      ) : row.isNew ? (
        <Badge variant="warning" className="text-xs">
          {t('flux.newLine')}
        </Badge>
      ) : null}
    </div>
  );
}

function BalanceFluxTable({
  rows,
  locale,
  currency,
  slug,
  month,
}: {
  rows: readonly BalanceFluxRow[];
  locale: 'vi' | 'en';
  currency: string;
  slug: string;
  month: string;
}) {
  const t = useTranslations('vnComplianceFlux');
  const captionId = useId();
  return (
    <>
      {/* Desktop semantic table (1440px / >= 768px) */}
      <div
        role="region"
        tabIndex={0}
        aria-labelledby={captionId}
        className="hidden max-w-full overflow-x-auto rounded-lg border border-border bg-card focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:block"
        data-testid="vn-flux-desktop-table"
      >
        <Table>
          <TableCaption id={captionId} className="sr-only">
            {t('flux.tableCaption', { month: formatMonthLabel(month) })}
          </TableCaption>
          <TableHeader className="sticky top-0 z-10 bg-muted/60 backdrop-blur-xs">
            <TableRow>
              <TableHead scope="col">{t('flux.columns.account')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('flux.columns.prior')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('flux.columns.current')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('flux.columns.delta')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('flux.columns.actions')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.code} data-testid={`vn-flux-row-${row.code}`}>
                <TableHead scope="row" className="font-normal">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-medium text-foreground">
                        {row.code}
                      </span>
                      {row.isNew && (
                        <Badge variant="warning" className="text-xs">
                          {t('flux.newLine')}
                        </Badge>
                      )}
                    </div>
                    {row.name && (
                      <p className="text-xs text-muted-foreground">{row.name}</p>
                    )}
                  </div>
                </TableHead>
                <TableCell className="text-right tabular-nums">
                  {row.prior !== null ? (
                    <MoneyText className="text-sm text-muted-foreground">
                      {formatMoney(row.prior, locale, currency)}
                    </MoneyText>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t('flux.noPrior')}</span>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <MoneyText className="text-sm font-medium text-foreground">
                    {formatMoney(row.current, locale, currency)}
                  </MoneyText>
                </TableCell>
                <TableCell className="text-right">
                  <FluxDeltaBadge row={row} locale={locale} currency={currency} />
                </TableCell>
                <TableCell className="text-right">
                  <Link
                    to="/$slug/ledger"
                    params={{ slug }}
                    search={{ period: month, report: 'generalLedger', account: row.code }}
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'sm' }),
                      'min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring',
                    )}
                    aria-label={t('flux.openLedgerAria', { code: row.code })}
                  >
                    {t('flux.openLedger')}
                  </Link>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* Mobile stacked cards (375px / < 768px, zero horizontal overflow) */}
      <ul className="space-y-2.5 md:hidden" data-testid="vn-flux-mobile-cards">
        {rows.map((row) => {
          const pct = formatFluxPercent(row.percent, row.direction, locale);
          const toneClass =
            row.direction === 'up'
              ? 'text-warning'
              : row.direction === 'down'
                ? 'text-success'
                : 'text-muted-foreground';
          const pctBadgeVariant =
            row.direction === 'up'
              ? 'warning'
              : row.direction === 'down'
                ? 'success'
                : 'outline';
          return (
            <li key={row.code}>
              <Card className="space-y-3 p-3.5" data-testid={`vn-flux-card-${row.code}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        {row.code}
                      </span>
                      {row.isNew && (
                        <Badge variant="warning" className="text-xs">
                          {t('flux.newLine')}
                        </Badge>
                      )}
                    </div>
                    {row.name && (
                      <p className="break-words text-xs text-muted-foreground">{row.name}</p>
                    )}
                  </div>
                  {pct && (
                    <Badge variant={pctBadgeVariant} className="tabular-nums">
                      {pct}
                    </Badge>
                  )}
                </div>

                <dl className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-md bg-muted/40 p-2">
                    <dt className="text-muted-foreground">{t('flux.columns.prior')}</dt>
                    <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                      {row.prior !== null ? (
                        <MoneyText>{formatMoney(row.prior, locale, currency)}</MoneyText>
                      ) : (
                        t('flux.noPrior')
                      )}
                    </dd>
                  </div>
                  <div className="rounded-md bg-muted/40 p-2">
                    <dt className="text-muted-foreground">{t('flux.columns.current')}</dt>
                    <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                      <MoneyText>{formatMoney(row.current, locale, currency)}</MoneyText>
                    </dd>
                  </div>
                  <div className="col-span-2 rounded-md bg-muted/40 p-2">
                    <dt className="text-muted-foreground">{t('flux.columns.delta')}</dt>
                    <dd className={cn('mt-0.5 font-medium tabular-nums', row.delta ? toneClass : 'text-muted-foreground')}>
                      {row.delta !== null ? (
                        <MoneyText>
                          {row.delta.startsWith('-') || row.delta === '0'
                            ? formatMoney(row.delta, locale, currency)
                            : `+${formatMoney(row.delta, locale, currency)}`}
                        </MoneyText>
                      ) : (
                        t('flux.noPrior')
                      )}
                    </dd>
                  </div>
                </dl>

                <Link
                  to="/$slug/ledger"
                  params={{ slug }}
                  search={{ period: month, report: 'generalLedger', account: row.code }}
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 w-full justify-center focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  aria-label={t('flux.openLedgerAria', { code: row.code })}
                >
                  {t('flux.openLedger')}
                </Link>
              </Card>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function UnusualHitReviewRow({
  hit,
  slug,
  month,
  currency,
  legalEntityId,
  canMark,
  busy,
  onMarkReviewed,
  markError,
}: {
  hit: UnusualEntryHit;
  slug: string;
  month: string;
  currency: string;
  legalEntityId: string;
  canMark: boolean;
  busy: boolean;
  onMarkReviewed: (hit: UnusualEntryHit) => void;
  markError: string | null;
}) {
  const t = useTranslations('vnComplianceFlux');
  const tUnusual = useTranslations('financeOverview.unusual');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const delta = computeDecimalDelta(hit.groupAmount ?? hit.amount, hit.usual);
  const kind = detailKind(hit);
  const dateLabel = f.date(hit.entryDate);
  const acct = accountText(hit);

  return (
    <li data-testid={`vn-unusual-hit-${hit.rule}-${hit.entryId}`}>
      <Card className="space-y-2.5 p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={unusualRuleBadgeVariant(hit.rule)}>
                {tUnusual(`rules.${hit.rule}`)}
              </Badge>
              <span className="text-xs text-muted-foreground">{dateLabel}</span>
              {acct && (
                <span className="font-mono text-xs text-subtle-foreground">{acct}</span>
              )}
            </div>
            {hit.partyName && (
              <p className="break-words text-sm font-medium text-foreground">{hit.partyName}</p>
            )}
            {hit.description && (
              <p className="break-words text-xs text-muted-foreground">{hit.description}</p>
            )}
            <p className="text-xs text-subtle-foreground">
              {kind === 'duplicate'
                ? tUnusual('detail.duplicate', {
                    number: hit.invoiceNumber ?? '',
                    date: hit.otherEntryDate ? f.date(hit.otherEntryDate) : '',
                  })
                : kind === 'control'
                  ? tUnusual('detail.control', {
                      account: hit.control ? tUnusual(`control.${hit.control}`) : acct,
                    })
                  : kind === 'amount'
                    ? tUnusual('detail.amount', {
                        groupAmount: f.money(hit.groupAmount ?? '0', currency),
                        account: acct,
                        usual: f.money(hit.usual ?? '0', currency),
                        count: hit.historyCount ?? 0,
                        ratio: f.decimal(hit.ratio ?? '0', 1),
                      })
                    : tUnusual(`detail.${kind}`, {
                        account: acct,
                        months: String(UNUSUAL_NEW_ACCOUNT_MONTHS),
                        date: dateLabel,
                      })}
            </p>
          </div>

          <div className="flex flex-col items-start gap-0.5 text-left sm:items-end sm:text-right">
            <span className="text-xs text-muted-foreground">{t('unusual.amountLabel')}</span>
            <MoneyText className="text-sm font-semibold tabular-nums text-foreground">
              {formatMoney(hit.amount, locale, currency)}
            </MoneyText>
            {delta !== null && (
              <span className="text-xs tabular-nums text-warning">
                {t('unusual.deltaLabel')}:{' '}
                {delta.startsWith('-') || delta === '0'
                  ? formatMoney(delta, locale, currency)
                  : `+${formatMoney(delta, locale, currency)}`}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Link
            to="/$slug/journal"
            params={{ slug }}
            search={{ from: hit.entryDate, to: hit.entryDate }}
            hash={`entry-${hit.entryId}`}
            className={cn(
              buttonVariants({ variant: 'outline', size: 'sm' }),
              'min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring',
            )}
            aria-label={t('unusual.openJournalAria', { date: dateLabel })}
          >
            {t('unusual.openJournal')}
          </Link>
          {hit.accountCode && (
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={{ period: month, report: 'generalLedger', account: hit.accountCode }}
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring',
              )}
              aria-label={t('flux.openLedgerAria', { code: hit.accountCode })}
            >
              {t('flux.openLedger')}
            </Link>
          )}
          {canMark && legalEntityId && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring"
              disabled={busy}
              aria-label={t('unusual.markReviewedAria', { date: dateLabel })}
              onClick={() => onMarkReviewed(hit)}
              data-testid={`vn-unusual-review-btn-${hit.rule}-${hit.entryId}`}
            >
              {busy ? t('unusual.marking') : t('unusual.markReviewed')}
            </Button>
          )}
        </div>
        {markError && <ErrorText>{markError}</ErrorText>}
      </Card>
    </li>
  );
}

export function VnComplianceFluxPanel({
  slug,
  isGlobalOrg = false,
  today = vietnamToday(),
}: {
  slug: string;
  isGlobalOrg?: boolean;
  today?: string;
}) {
  const t = useTranslations('vnComplianceFlux');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const orgCurrency = useOrgCurrency();
  const queryClient = useQueryClient();
  const legalDrawerId = useId();
  const unusualHeadingId = useId();

  const [month, setMonth] = useState(() => defaultMonth(today));
  const [severityFilter, setSeverityFilter] = useState<ComplianceSeverityFilter>('all');
  const [search, setSearch] = useState('');
  const [activeCitation, setActiveCitation] = useState<{
    key: string;
    legalRefId: string;
    asOfDate: string;
  } | null>(null);
  const citationTriggerRef = useRef<HTMLElement | null>(null);
  const [markErrorKey, setMarkErrorKey] = useState<{ hitKey: string; message: string } | null>(null);

  const [seenScope, setSeenScope] = useState(() => ({
    slug,
    legalEntityId: entity.legalEntityId,
  }));
  const scopeKey = `${slug}\0${entity.legalEntityId ?? ''}\0${month}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setMonth(defaultMonth(today));
    setSeverityFilter('all');
    setSearch('');
    setActiveCitation(null);
    setMarkErrorKey(null);
  }

  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;
  const orgFailed = org.isError && !org.data;
  const globalPack = isGlobalOrg || (org.data ? isGlobalPack(org.data) : false);
  const isVnOrg = orgMatchesSlug && !globalPack;
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency,
  );
  const canMark = orgMatchesSlug && canReviewEntries(org.data?.role);

  const scopedInput = {
    month,
    ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
  };

  const crossAuditQuery = useQuery<TaxRiskAuditOut>({
    ...orpc.financeMonthEnd.crossAudit.queryOptions({ input: scopedInput }),
    enabled: entity.ready && isVnOrg,
  });

  const varianceQuery = useQuery<FinanceExpenseVariance>({
    ...orpc.financeExpenseVariance.get.queryOptions({ input: scopedInput }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const unusualQuery = useQuery<FinanceUnusualEntries>({
    ...orpc.financeUnusualEntries.get.queryOptions({ input: scopedInput }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const mutationScopeRef = useRef<string | null>(null);
  const reviewMutation = useMutation(
    orpc.financeUnusualEntries.review.mutationOptions({
      onMutate: () => {
        mutationScopeRef.current = activeScopeRef.current;
        setMarkErrorKey(null);
      },
      onSuccess: async () => {
        if (mutationScopeRef.current === activeScopeRef.current) {
          toast(t('unusual.reviewedToast'), 'success');
          document.getElementById(unusualHeadingId)?.focus();
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.financeUnusualEntries.get.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.crossAudit.key() }),
        ]);
      },
      onError: (err, vars) => {
        if (mutationScopeRef.current === activeScopeRef.current) {
          const hitKey = `${vars.rule}:${vars.entryId}`;
          setMarkErrorKey({ hitKey, message: errorMessage(err) });
          toast(errorMessage(err), 'error');
        }
      },
    }),
  );

  const audit = isVnOrg ? crossAuditQuery.data : undefined;
  const variance = orgMatchesSlug ? varianceQuery.data : undefined;
  const unusual = orgMatchesSlug ? unusualQuery.data : undefined;

  const allFindings = audit?.findings ?? [];
  const severityCounts = useMemo(() => countFindingsBySeverity(allFindings), [allFindings]);
  const filteredFindings = useMemo(
    () => filterComplianceFindings(allFindings, severityFilter, search, month),
    [allFindings, severityFilter, search, month],
  );
  const fluxRows = useMemo(() => buildBalanceFluxRows(variance), [variance]);
  const months = useMemo(() => pickerMonths(today), [today]);

  const resolvedLegalEntityId =
    unusual?.legalEntityId ?? variance?.legalEntityId ?? entity.legalEntityId ?? '';

  const handleOpenCitation = (
    key: string,
    resolved: ResolvedLegalCitation,
    asOfDate: string,
    triggerEl: HTMLElement | null,
  ) => {
    citationTriggerRef.current = triggerEl;
    setActiveCitation({ key, legalRefId: resolved.citation.id, asOfDate });
  };

  const handleMarkReviewed = (hit: UnusualEntryHit) => {
    if (!resolvedLegalEntityId) return;
    reviewMutation.mutate({
      legalEntityId: resolvedLegalEntityId,
      entryId: hit.entryId,
      rule: hit.rule,
    });
  };

  const busyHitKey = reviewMutation.isPending && reviewMutation.variables
    ? `${reviewMutation.variables.rule}:${reviewMutation.variables.entryId}`
    : null;

  return (
    <section
      className="space-y-6 border-t border-border pt-6"
      aria-labelledby="vn-compliance-flux-heading"
      data-testid="vn-compliance-flux-panel"
    >
      {/* Header & period selector */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2
            id="vn-compliance-flux-heading"
            className="text-lg font-semibold text-foreground"
          >
            {isVnOrg ? t('title') : t('titleGlobal')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isVnOrg ? t('subtitle') : t('subtitleGlobal')}
          </p>
        </div>

        <label className="flex min-h-11 items-center gap-2 text-xs text-subtle-foreground">
          <span className="whitespace-nowrap">{t('monthLabel')}</span>
          <NativeSelect
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setActiveCitation(null);
              setMarkErrorKey(null);
            }}
            aria-label={t('monthSelectAria')}
            className="min-h-11 w-32 text-xs focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="vn-compliance-flux-month-select"
          >
            {months.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {formatMonthLabel(m)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>

      {/* Fail-closed error banner when org lookup fails */}
      {orgFailed && (
        <LoadError
          error={org.error}
          refetch={org.refetch}
          isFetching={org.isFetching}
        />
      )}

      {/* Summary KPI strip */}
      <StatStrip columns={isVnOrg ? 4 : 2} data-testid="vn-compliance-flux-stats">
        {isVnOrg && (
          <StatCard
            label={t('metrics.riskScore')}
            value={
              audit
                ? audit.hasData === false || audit.riskBand === 'no_data'
                  ? '--/100'
                  : `${audit.score}/100`
                : '--'
            }
            hint={
              audit
                ? t(`riskBand.${audit.riskBand}`)
                : crossAuditQuery.isError || orgFailed
                  ? t('errorHint')
                  : t('loadingHint')
            }
            className="min-h-[96px]"
            data-testid="vn-compliance-metric-score"
          />
        )}
        {isVnOrg && (
          <StatCard
            label={t('metrics.complianceAlerts')}
            value={
              audit
                ? audit.hasData === false || audit.riskBand === 'no_data'
                  ? '--'
                  : String(severityCounts.all)
                : '--'
            }
            hint={
              audit
                ? audit.hasData === false || audit.riskBand === 'no_data'
                  ? t('riskBand.no_data')
                  : t('metrics.highCountHint', { count: String(severityCounts.high) })
                : crossAuditQuery.isError || orgFailed
                  ? t('errorHint')
                  : t('loadingHint')
            }
            deltaTone={severityCounts.high > 0 ? 'negative' : 'neutral'}
            className="min-h-[96px]"
            data-testid="vn-compliance-metric-alerts"
          />
        )}
        <StatCard
          label={t('metrics.fluxAccounts')}
          value={variance ? String(fluxRows.length + variance.moreFlagged) : '--'}
          hint={
            variance
              ? t('metrics.fluxAgainstHint', { month: formatMonthLabel(variance.previousMonth) })
              : varianceQuery.isError || orgFailed
                ? t('errorHint')
                : t('loadingHint')
          }
          className="min-h-[96px]"
          data-testid="vn-compliance-metric-flux"
        />
        <StatCard
          label={t('metrics.unusualOpen')}
          value={unusual ? String(unusual.hits.length + unusual.moreHits) : '--'}
          hint={
            unusual
              ? t('metrics.reviewedHint', { count: String(unusual.reviewed) })
              : unusualQuery.isError && isMonthNotEndedError(unusualQuery.error)
                ? t('unusual.monthOpenTitle')
                : unusualQuery.isError || orgFailed
                  ? t('errorHint')
                  : t('loadingHint')
          }
          deltaTone={(unusual?.hits.length ?? 0) + (unusual?.moreHits ?? 0) > 0 ? 'neutral' : 'positive'}
          className="min-h-[96px]"
          data-testid="vn-compliance-metric-unusual"
        />
      </StatStrip>

      {/* Section 1: VN Tax Compliance Alerts (VN orgs only) */}
      {isVnOrg && (
        <div className="space-y-3" data-testid="vn-compliance-alerts-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-foreground">{t('alerts.heading')}</h3>
              {audit && (
                <Badge
                  variant={riskBandBadgeVariant(audit.riskBand)}
                  data-testid="vn-compliance-risk-band"
                >
                  {t(`riskBand.${audit.riskBand}`)}
                </Badge>
              )}
            </div>
            <Link
              to="/$slug/accounting/risk-control"
              params={{ slug }}
              className={cn(
                buttonVariants({ variant: 'ghost', size: 'sm' }),
                'min-h-11 px-3 text-link focus-visible:ring-2 focus-visible:ring-ring',
              )}
            >
              {t('alerts.openFullHub')}
            </Link>
          </div>

          {crossAuditQuery.isError && (
            <LoadError
              error={crossAuditQuery.error}
              refetch={crossAuditQuery.refetch}
              isFetching={crossAuditQuery.isFetching}
            />
          )}

          {!audit && !crossAuditQuery.isError && (
            <div className="space-y-3" aria-busy="true" data-testid="vn-compliance-alerts-skeleton">
              <CardSkeleton className="min-h-[88px]" />
              <RowsSkeleton rows={2} />
            </div>
          )}

          {audit && (audit.hasData === false || audit.riskBand === 'no_data') ? (
            <Card className="space-y-4 p-6" data-testid="vn-compliance-no-data">
              <Empty
                title={t('alerts.emptyNoDataTitle')}
                hint={t('alerts.emptyNoDataHint')}
              />
              <div className="flex flex-wrap justify-center gap-2">
                <Link
                  to="/$slug/inbox"
                  params={{ slug }}
                  data-testid="vn-compliance-cta-inbox"
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                >
                  {t('alerts.onboarding.inbox')}
                </Link>
                <Link
                  to="/$slug/bank"
                  params={{ slug }}
                  search={{ month }}
                  data-testid="vn-compliance-cta-bank"
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                >
                  {t('alerts.onboarding.bank')}
                </Link>
                {isVnOrg && (
                  <Link
                    to="/$slug/portal-invoices"
                    params={{ slug }}
                    search={{ period: month }}
                    data-testid="vn-compliance-cta-portal-invoices"
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'sm' }),
                      'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
                    )}
                  >
                    {t('alerts.onboarding.portalInvoices')}
                  </Link>
                )}
              </div>
            </Card>
          ) : audit && (
            <>
              {/* Filter chips + search */}
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('alerts.filterGroupAria')}>
                {COMPLIANCE_SEVERITY_FILTERS.map((filter) => {
                  const selected = severityFilter === filter;
                  const count = severityCounts[filter];
                  return (
                    <Button
                      key={filter}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      className="min-h-11 px-3.5 focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setSeverityFilter(filter)}
                      data-testid={`vn-compliance-filter-${filter}`}
                    >
                      <span>{t(`alerts.filters.${filter}`)}</span>
                      <span className="ml-1.5 tabular-nums opacity-80">({count})</span>
                    </Button>
                  );
                })}
                <div className="min-w-0 flex-1 basis-48 sm:max-w-xs">
                  <Input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t('alerts.searchPlaceholder')}
                    aria-label={t('alerts.searchAria')}
                    className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="vn-compliance-search"
                  />
                </div>
              </div>

              <p role="status" aria-live="polite" className="text-xs text-subtle-foreground">
                {t('alerts.showingCount', {
                  shown: String(filteredFindings.length),
                  total: String(severityCounts.all),
                })}
              </p>

              {filteredFindings.length === 0 ? (
                <Card className="p-6">
                  <Empty
                    title={
                      severityCounts.all === 0
                        ? t('alerts.emptyCleanTitle')
                        : t('alerts.emptyFilteredTitle')
                    }
                    hint={
                      severityCounts.all === 0
                        ? t('alerts.emptyCleanHint')
                        : t('alerts.emptyFilteredHint')
                    }
                  />
                </Card>
              ) : (
                <ul className="space-y-2.5" data-testid="vn-compliance-alerts-list">
                  {filteredFindings.map((finding, idx) => {
                    const findingKey = `${finding.pair}:${finding.code}:${idx}`;
                    const asOfDate = resolveComplianceCitationDate(finding, month);
                    const citationId = resolveComplianceCitationId(finding, asOfDate);
                    return (
                      <li key={findingKey} data-testid={`vn-compliance-finding-${finding.code}`}>
                        <Card className="space-y-2.5 p-3.5">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={severityBadgeVariant(finding.severity)}>
                                  {t(`severity.${finding.severity}`)}
                                </Badge>
                                <Badge variant="outline">
                                  {t(`pairs.${finding.pair}`)}
                                </Badge>
                                {finding.hardBlocker && (
                                  <Badge variant="destructive">{t('alerts.blockerBadge')}</Badge>
                                )}
                              </div>
                              <p className="break-words text-sm font-medium text-foreground">
                                <ComplianceFindingLabel finding={finding} />
                              </p>
                            </div>
                            {finding.amount !== null && (
                              <MoneyText className="text-sm font-semibold tabular-nums text-destructive">
                                {formatMoney(finding.amount, locale, bookCurrency)}
                              </MoneyText>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {citationId && (
                              <LegalCitationBadge
                                legalRefId={citationId}
                                asOfDate={asOfDate}
                                compact
                                isOpen={activeCitation?.key === findingKey}
                                drawerId={legalDrawerId}
                                onOpen={(resolved, triggerEl) =>
                                  handleOpenCitation(findingKey, resolved, asOfDate, triggerEl)
                                }
                              />
                            )}
                            <ComplianceFixLink pairKey={finding.pair} month={month} slug={slug}>
                              {t('alerts.openRemediation')}
                            </ComplianceFixLink>
                          </div>
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      {/* Section 2: Balance Flux (desktop table 1440px / mobile stacked cards 375px) */}
      <div className="space-y-3" data-testid="vn-balance-flux-section">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('flux.heading')}</h3>
            <p className="text-xs text-muted-foreground">
              {t('flux.subtitle', { month: formatMonthLabel(month) })}
            </p>
          </div>
          {variance && (
            <span className="text-xs text-subtle-foreground">
              {t('flux.thresholdHint', {
                amount: formatMoney(variance.thresholds.amount, locale, bookCurrency),
                percent: variance.thresholds.percent,
              })}
            </span>
          )}
        </div>

        {varianceQuery.isError && (
          <LoadError
            error={varianceQuery.error}
            refetch={varianceQuery.refetch}
            isFetching={varianceQuery.isFetching}
          />
        )}

        {!variance && !varianceQuery.isError && !orgFailed && (
          <div className="space-y-2.5" aria-busy="true" data-testid="vn-flux-skeleton">
            <RowsSkeleton rows={4} />
          </div>
        )}

        {variance && fluxRows.length === 0 && (
          <Card className="p-6">
            <Empty title={t('flux.emptyTitle')} hint={t('flux.emptyHint')} />
          </Card>
        )}

        {variance && fluxRows.length > 0 && (
          <>
            <BalanceFluxTable
              rows={fluxRows}
              locale={locale}
              currency={bookCurrency}
              slug={slug}
              month={month}
            />
            {variance.moreFlagged > 0 && (
              <p className="text-xs text-subtle-foreground" data-testid="vn-flux-more-notice">
                {t('flux.moreFlaggedNotice', { count: String(variance.moreFlagged) })}
              </p>
            )}
          </>
        )}
      </div>

      {/* Section 3: Unusual Entries Human Review (finance.unusual_entries.review) */}
      <div className="space-y-3" data-testid="vn-unusual-review-section">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3
              id={unusualHeadingId}
              tabIndex={-1}
              className="text-base font-semibold text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('unusual.heading')}
            </h3>
            <p className="text-xs text-muted-foreground">{t('unusual.subtitle')}</p>
          </div>
          {unusual && (
            <Badge variant="outline" className="tabular-nums">
              {t('unusual.reviewedCount', { count: String(unusual.reviewed) })}
            </Badge>
          )}
        </div>

        {unusualQuery.isError && !isMonthNotEndedError(unusualQuery.error) && (
          <LoadError
            error={unusualQuery.error}
            refetch={unusualQuery.refetch}
            isFetching={unusualQuery.isFetching}
          />
        )}

        {unusualQuery.isError && isMonthNotEndedError(unusualQuery.error) && (
          <Card className="p-5">
            <Empty title={t('unusual.monthOpenTitle')} hint={t('unusual.monthOpenHint')} />
          </Card>
        )}

        {!unusual && !unusualQuery.isError && !orgFailed && (
          <div className="space-y-2.5" aria-busy="true" data-testid="vn-unusual-skeleton">
            <RowsSkeleton rows={3} />
          </div>
        )}

        {unusual && unusual.hits.length === 0 && (
          <Card className="p-6">
            <Empty
              title={
                unusual.empty
                  ? t('unusual.emptyBooksTitle')
                  : t('unusual.emptyTitle')
              }
              hint={
                unusual.empty
                  ? t('unusual.emptyBooksHint')
                  : unusual.reviewed > 0
                    ? t('unusual.emptyWithReviewedHint', { count: String(unusual.reviewed) })
                    : t('unusual.emptyHint')
              }
            />
          </Card>
        )}

        {unusual && unusual.hits.length > 0 && (
          <>
            <ul className="space-y-2.5" data-testid="vn-unusual-hits-list">
              {unusual.hits.map((hit) => {
                const hitKey = `${hit.rule}:${hit.entryId}`;
                return (
                  <UnusualHitReviewRow
                    key={hitKey}
                    hit={hit}
                    slug={slug}
                    month={month}
                    currency={bookCurrency}
                    legalEntityId={resolvedLegalEntityId}
                    canMark={canMark}
                    busy={busyHitKey === hitKey}
                    onMarkReviewed={handleMarkReviewed}
                    markError={markErrorKey?.hitKey === hitKey ? markErrorKey.message : null}
                  />
                );
              })}
            </ul>
            {unusual.moreHits > 0 && (
              <p className="text-xs text-subtle-foreground" data-testid="vn-unusual-more-notice">
                {t('unusual.moreHitsNotice', { count: String(unusual.moreHits) })}
              </p>
            )}
          </>
        )}
      </div>

      {/* Wave 39-3: Variance explanation memo (VN tax forms) & multi-period (3-6 month) cashflow/tax trend alerts (all orgs) */}
      {orgMatchesSlug && (
        <div className="space-y-4">
          {isVnOrg && (
            <VarianceMemoCard
              period={month}
              legalEntityId={entity.legalEntityId}
              enabled={entity.ready && isVnOrg}
            />
          )}
          <CashflowTaxTrendsCard
            period={month}
            legalEntityId={entity.legalEntityId}
            enabled={entity.ready && orgMatchesSlug}
          />
        </div>
      )}

      {/* Offline bitemporal Vietnamese tax law citation drawer */}
      <LegalArticleDrawer
        open={activeCitation !== null}
        onClose={() => setActiveCitation(null)}
        legalRefId={activeCitation?.legalRefId}
        asOfDate={activeCitation?.asOfDate ?? monthEndIsoDate(month)}
        drawerId={legalDrawerId}
        finalFocus={() => citationTriggerRef.current}
        onSelectCitation={(nextId) => {
          setActiveCitation((prev) => (prev ? { ...prev, legalRefId: nextId } : prev));
        }}
      />
    </section>
  );
}
