// SPDX-License-Identifier: AGPL-3.0-only
// Unified Month-End Close Hub (Wave 64c, Refs #7891):
// Period selector, KPI StatStrip, non-collapsible Hard Blocker strip, Ly executive brief
// (with deterministic AI-off fallback), 4-step keyboard-navigable workbench (Checklist,
// 6-Pair Tax Risk Cross-Audit, Managerial P&L, and append-only Tax Filing Receipt Archive).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  TAX_FILING_RETURN_KIND_VALUES,
  vietnamToday,
  type FinanceMonthEndSummaryOut,
  type ManagerialPnlChannelRow,
  type ManagerialPnlCustomerRow,
  type ManagerialPnlOut,
  type ManagerialPnlSkuRow,
  type MonthCloseItem,
  type TaxFilingLifecycleState,
  type TaxFilingReceiptListOut,
  type TaxRiskAuditOut,
  type TaxRiskBandContract,
  type TaxRiskFindingContract,
  type TaxRiskPairKeyContract,
  type TaxRiskPairSummaryContract,
  type TaxRiskSeverityContract,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { PeriodicOpsPanel } from '../components/periodic-ops-panel.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  CardSkeleton,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
} from '../components/ui.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { syncTabToUrl } from '../lib/finance-nav-prefs.ts';
import { formatMoney } from '../lib/format.ts';
import { COUNTED_ITEMS, closeMonths, defaultCloseMonth } from '../lib/month-close.ts';
import {
  MANAGERIAL_PNL_DIMENSIONS,
  MANAGERIAL_PNL_SORT_KEYS,
  MONTH_END_HUB_TABS,
  buildDeterministicMonthEndActions,
  computeFileSha256Hex,
  decodeBase64ToBlob,
  filterManagerialPnlRows,
  pairTotalDiffAmount,
  resolveMonthEndHubTab,
  resolveReceiptContentType,
  shortSha256,
  sortManagerialPnlRows,
  type ManagerialPnlDimension,
  type ManagerialPnlSortKey,
  type MonthEndActionKey,
  type MonthEndHubTab,
  type SortDirection,
} from '../lib/month-end-hub.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { canMarkFiled } from '../lib/vat.ts';

type TaxFilingReturnKind = (typeof TAX_FILING_RETURN_KIND_VALUES)[number];

const LINK_CLASS = 'inline-flex min-h-11 items-center text-sm font-medium text-link hover:underline';

function riskBandVariant(band: TaxRiskBandContract): 'success' | 'warning' | 'destructive' {
  if (band === 'low_risk') return 'success';
  if (band === 'needs_review') return 'warning';
  return 'destructive';
}

function severityVariant(severity: TaxRiskSeverityContract | null): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

function filingStatusVariant(status: TaxFilingLifecycleState | null): 'success' | 'warning' | 'secondary' {
  if (status === 'receipt_stored') return 'success';
  if (status === 'filed') return 'warning';
  return 'secondary';
}

function ActionFixLink({
  actionKey,
  month,
  slug,
  children,
  testId,
  onSelectTab,
}: {
  actionKey: MonthEndActionKey;
  month: string;
  slug: string;
  children: ReactNode;
  testId?: string | undefined;
  onSelectTab?: ((tab: MonthEndHubTab) => void) | undefined;
}) {
  const params = { slug };
  switch (actionKey) {
    case 'invoices_vat':
      return (
        <Link to="/o/$slug/portal-invoices" params={params} search={{ period: month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'vat_ledger':
    case 'file_vat_return':
      return (
        <Link to="/o/$slug/vat" params={params} search={{ period: month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'bank_cash_arap':
      return (
        <Link to="/o/$slug/bank" params={params} search={{ month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'payroll_ledger':
      return (
        <Link to="/o/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'stock_ledger':
      return (
        <Link to="/o/$slug/stock" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'cash_threshold_unusual':
      return (
        <Link to="/o/$slug/vouchers" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'cit_deductibility_provisional':
      return (
        <Link to="/o/$slug/accounting" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'upload_filing_receipt':
      if (onSelectTab) {
        return (
          <button
            type="button"
            onClick={() => onSelectTab('receipts')}
            className={LINK_CLASS}
            data-testid={testId}
          >
            {children}
          </button>
        );
      }
      return (
        <Link to="/o/$slug/accounting/month-end" params={params} hash="receipts" className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'lock_period':
      return (
        <Link to="/o/$slug/ledger" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
  }
}

function ChecklistItemLink({ item, month, slug, children }: { item: MonthCloseItem; month: string; slug: string; children: ReactNode }) {
  const params = { slug };
  switch (item.key) {
    case 'proposals':
      return <Link to="/o/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS}>{children}</Link>;
    case 'invoices':
      return (
        <Link
          to="/o/$slug/portal-invoices"
          params={params}
          search={item.period ? { period: item.period, ...(item.direction === 'sale' ? { direction: 'sale' as const } : {}) } : {}}
          className={LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'bank':
      return <Link to="/o/$slug/bank" params={params} search={{ month }} className={LINK_CLASS}>{children}</Link>;
    case 'cash':
      return <Link to="/o/$slug/vouchers" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'advances':
      return <Link to="/o/$slug/accounting" params={params} hash="overview-staff-advances" className={LINK_CLASS}>{children}</Link>;
    case 'marketplace':
      return <Link to="/o/$slug/marketplace" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'stock':
      return <Link to="/o/$slug/stock" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'vat':
      return <Link to="/o/$slug/vat" params={params} search={item.period ? { period: item.period } : {}} className={LINK_CLASS}>{children}</Link>;
    case 'depreciation':
    case 'opening_depreciation':
      return <Link to="/o/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'lock':
      return <Link to="/o/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
  }
}

const KNOWN_FINDING_CODES = new Set([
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
]);

function FindingLabel({ finding }: { finding: TaxRiskFindingContract }) {
  const t = useTranslations('financeMonthEndHub.crossAudit.findingCodes');
  if (KNOWN_FINDING_CODES.has(finding.code)) {
    return <>{t(finding.code as 'portal_invoice_mismatch', { count: String(finding.count) })}</>;
  }
  return <>{t('generic', { code: finding.code, count: String(finding.count) })}</>;
}

function HardBlockerStrip({
  audit,
  month,
  slug,
}: {
  audit: TaxRiskAuditOut;
  month: string;
  slug: string;
}) {
  const t = useTranslations('financeMonthEndHub.hardBlockers');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const blockers = audit.findings.filter((f) => f.hardBlocker);
  if (blockers.length === 0) return null;

  return (
    <section
      aria-label={t('title', { count: String(blockers.length) })}
      className="mb-4 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-destructive"
      data-testid="month-end-hard-blockers"
    >
      <div className="flex items-start gap-2.5">
        <NavIcon name="alerts" className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">
            {t('title', { count: String(blockers.length) })}
          </h2>
          <p className="mt-0.5 text-xs text-destructive/90">{t('hint')}</p>
          <ul className="mt-2.5 space-y-1.5">
            {blockers.map((finding) => (
              <li
                key={`${finding.pair}-${finding.code}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/20 bg-background/80 px-3 py-1.5 text-sm text-foreground"
                data-testid={`hard-blocker-${finding.code}`}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-medium">
                    <FindingLabel finding={finding} />
                  </span>
                  {finding.amount !== null && (
                    <MoneyText className="text-xs font-medium text-destructive">
                      {formatMoney(finding.amount, locale, 'VND')}
                    </MoneyText>
                  )}
                </div>
                <ActionFixLink actionKey={finding.pair} month={month} slug={slug}>
                  {t('fixNow')}
                </ActionFixLink>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

function LySummaryCard({
  audit,
  filingStatus,
  summaryData,
  aiStatus,
  month,
  slug,
  onSelectTab,
}: {
  audit: TaxRiskAuditOut | undefined;
  filingStatus: TaxFilingLifecycleState | null;
  summaryData: FinanceMonthEndSummaryOut | undefined;
  aiStatus: 'unknown' | 'ready' | 'off' | 'budgetStop';
  month: string;
  slug: string;
  onSelectTab: (tab: MonthEndHubTab) => void;
}) {
  const t = useTranslations('financeMonthEndHub.ly');
  const aiUsed = summaryData?.ai === 'used' && !summaryData.fallback;

  const fallbackActions = useMemo(
    () => buildDeterministicMonthEndActions(audit, filingStatus),
    [audit, filingStatus],
  );

  const sourceText = aiUsed
    ? t('aiUsedSource')
    : aiStatus === 'off'
      ? t('aiOffSource')
      : aiStatus === 'budgetStop'
        ? t('budgetStopSource')
        : t('fallbackSource');

  const summaryText = aiUsed
    ? summaryData.summary
    : summaryData && summaryData.summary.trim().length > 0
      ? summaryData.summary
      : !audit || (audit.counts.high === 0 && audit.counts.medium === 0 && audit.counts.low === 0)
        ? t('fallbackSummaryClean')
        : t('fallbackSummaryIssues', {
            high: String(audit.counts.high),
            medium: String(audit.counts.medium),
            low: String(audit.counts.low),
          });

  const renderedActions: ReadonlyArray<{ actionKey: MonthEndActionKey; reason: string }> =
    summaryData && summaryData.topActions.length > 0
      ? summaryData.topActions
      : fallbackActions.map((a) => ({
          actionKey: a.actionKey,
          reason: t(`actionLabels.${a.actionKey}`),
        }));

  return (
    <ProposalSurface
      as="section"
      proposed={aiUsed}
      className="mb-4"
      data-testid="month-end-ly-summary"
      data-ai-mode={aiUsed ? 'ai' : 'fallback'}
    >
      <CoworkerAttribution
        coworker="finance"
        title={t('title')}
        titleAs="h2"
        badgeLabel={aiUsed ? t('aiBadge') : t('fallbackBadge')}
        badgeVariant={aiUsed ? 'proposal' : 'secondary'}
        source={sourceText}
        tag={aiUsed ? 'ai' : 'rule'}
      />
      <p className="mt-2.5 text-sm leading-relaxed text-foreground" data-testid="month-end-ly-summary-text">
        {summaryText}
      </p>
      <div className="mt-3 border-t border-border/70 pt-3">
        <p className="text-xs font-medium text-muted-foreground">{t('topActionsTitle')}</p>
        <ol className="mt-1.5 space-y-1.5">
          {renderedActions.map((action, index) => (
            <li
              key={`${action.actionKey}-${index}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-1.5 text-sm"
              data-testid={`month-end-top-action-${action.actionKey}`}
            >
              <span className="min-w-0 flex-1 text-foreground">
                <span className="mr-2 font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                  {index + 1}.
                </span>
                {action.reason}
              </span>
              <ActionFixLink actionKey={action.actionKey} month={month} slug={slug} onSelectTab={onSelectTab}>
                {t('actionLink')}
              </ActionFixLink>
            </li>
          ))}
        </ol>
      </div>
    </ProposalSurface>
  );
}

function CrossAuditPanel({
  audit,
  month,
  slug,
}: {
  audit: TaxRiskAuditOut;
  month: string;
  slug: string;
}) {
  const t = useTranslations('financeMonthEndHub.crossAudit');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const togglePair = (key: TaxRiskPairKeyContract) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <Card className="p-4" data-testid="month-end-cross-audit-panel">
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
      </div>
      <ul className="divide-y divide-border">
        {audit.pairs.map((pair: TaxRiskPairSummaryContract) => {
          const diff = pairTotalDiffAmount(pair);
          const isOpen = Boolean(expanded[pair.key]);
          const pairName = t(`pairs.${pair.key}.name`);
          const pairHelp = t(`pairs.${pair.key}.help`);
          const linkLabel = t(`pairs.${pair.key}.linkLabel`);
          const hasBlockers = pair.findings.some((f) => f.hardBlocker);

          return (
            <li key={pair.key} className="py-3 first:pt-0 last:pb-0" data-testid={`cross-audit-pair-${pair.key}`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="text-sm font-medium text-foreground">{pairName}</span>
                  <InfoPopover label={t('infoLabel', { pair: pairName })} side="bottom" align="start">
                    <p className="text-xs leading-relaxed text-foreground">{pairHelp}</p>
                  </InfoPopover>
                  {pair.status === 'clean' && (
                    <Badge variant="success" data-testid={`pair-status-${pair.key}`}>
                      {t('statusClean')}
                    </Badge>
                  )}
                  {pair.status === 'not_applicable' && (
                    <Badge variant="secondary" data-testid={`pair-status-${pair.key}`}>
                      {t('statusNotApplicable')}
                    </Badge>
                  )}
                  {pair.status === 'finding' && (
                    <Badge variant={severityVariant(pair.highestSeverity)} data-testid={`pair-status-${pair.key}`}>
                      {pair.highestSeverity === 'high'
                        ? t('severityHigh')
                        : pair.highestSeverity === 'medium'
                          ? t('severityMedium')
                          : t('severityLow')}
                    </Badge>
                  )}
                  {hasBlockers && <Badge variant="destructive">{t('hardBlockerTag')}</Badge>}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="text-right">
                    <span className="block text-xs text-muted-foreground">{t('diffAmount')}</span>
                    <MoneyText
                      className={cn(
                        'text-sm font-medium',
                        diff !== null ? 'text-destructive' : 'text-muted-foreground',
                      )}
                      data-testid={`pair-diff-${pair.key}`}
                    >
                      {diff !== null ? formatMoney(diff, locale, 'VND') : t('noDiff')}
                    </MoneyText>
                  </div>

                  {pair.findings.length > 0 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      onClick={() => togglePair(pair.key)}
                      aria-expanded={isOpen}
                      data-testid={`pair-toggle-${pair.key}`}
                    >
                      <span>{t('findingsCount', { count: String(pair.findings.length) })}</span>
                      <NavIcon name="expand" className={cn('size-4 transition-transform', isOpen && 'rotate-180')} />
                    </Button>
                  )}

                  <ActionFixLink
                    actionKey={pair.key}
                    month={month}
                    slug={slug}
                    testId={`pair-link-${pair.key}`}
                  >
                    {linkLabel}
                  </ActionFixLink>
                </div>
              </div>

              {isOpen && pair.findings.length > 0 && (
                <ul className="mt-2.5 space-y-1.5 rounded-lg bg-muted/40 p-3" data-testid={`pair-findings-${pair.key}`}>
                  {pair.findings.map((finding) => (
                    <li
                      key={`${pair.key}-${finding.code}`}
                      className="flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={severityVariant(finding.severity)}>
                          {finding.severity === 'high'
                            ? t('severityHigh')
                            : finding.severity === 'medium'
                              ? t('severityMedium')
                              : t('severityLow')}
                        </Badge>
                        <span className="text-foreground">
                          <FindingLabel finding={finding} />
                        </span>
                      </div>
                      {finding.amount !== null && (
                        <MoneyText className="font-medium text-foreground">
                          {formatMoney(finding.amount, locale, 'VND')}
                        </MoneyText>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function ManagerialPnlPanel({ pnl }: { pnl: ManagerialPnlOut }) {
  const t = useTranslations('financeMonthEndHub.managerialPnl');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [dimension, setDimension] = useState<ManagerialPnlDimension>('channel');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<ManagerialPnlSortKey>('netRevenue');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');

  const channelLabel = (channel: ManagerialPnlChannelRow['channel']) => t(`channels.${channel}`);

  const filteredChannels = useMemo(
    () => sortManagerialPnlRows(filterManagerialPnlRows(pnl.byChannel, search, channelLabel), sortKey, sortDir),
    [pnl.byChannel, search, sortKey, sortDir],
  );
  const filteredSkus = useMemo(
    () => sortManagerialPnlRows(filterManagerialPnlRows(pnl.bySku, search), sortKey, sortDir),
    [pnl.bySku, search, sortKey, sortDir],
  );
  const filteredCustomers = useMemo(
    () => sortManagerialPnlRows(filterManagerialPnlRows(pnl.byCustomer, search), sortKey, sortDir),
    [pnl.byCustomer, search, sortKey, sortDir],
  );

  const toggleSortDir = () => setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));

  const waterfallRows: ReadonlyArray<{ key: string; label: string; amount: string; emphasis?: boolean; hint?: string }> = [
    { key: 'grossRevenue', label: t('waterfall.grossRevenue'), amount: pnl.summary.grossRevenue },
    { key: 'revenueDeductions', label: t('waterfall.revenueDeductions'), amount: pnl.summary.revenueDeductions },
    { key: 'netRevenue', label: t('waterfall.netRevenue'), amount: pnl.summary.netRevenue, emphasis: true },
    { key: 'cogs', label: t('waterfall.cogs'), amount: pnl.summary.cogs },
    { key: 'grossProfit', label: t('waterfall.grossProfit'), amount: pnl.summary.grossProfit, emphasis: true },
    { key: 'sellingExpenses', label: t('waterfall.sellingExpenses'), amount: pnl.summary.sellingExpenses },
    { key: 'adminExpenses', label: t('waterfall.adminExpenses'), amount: pnl.summary.adminExpenses },
    {
      key: 'operatingContribution',
      label: t('waterfall.operatingContribution'),
      amount: pnl.summary.operatingContribution,
      emphasis: true,
      hint: t('waterfall.operatingContributionHint'),
    },
  ];

  return (
    <div className="space-y-4" data-testid="month-end-managerial-pnl-panel">
      {pnl.stockClosePending && <Notice>{t('stockClosePendingNotice')}</Notice>}

      <Card className="p-4">
        <div className="mb-3">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <dl className="divide-y divide-border rounded-lg border border-border bg-muted/20 px-3">
          {waterfallRows.map((row) => (
            <div key={row.key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <dt className={cn(row.emphasis ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
                <span>{row.label}</span>
                {row.hint && <span className="ml-2 text-xs font-normal text-subtle-foreground">({row.hint})</span>}
              </dt>
              <dd>
                <MoneyText className={cn(row.emphasis ? 'font-semibold text-foreground' : 'text-foreground')}>
                  {formatMoney(row.amount, locale, 'VND')}
                </MoneyText>
              </dd>
            </div>
          ))}
        </dl>
      </Card>

      <Card className="p-4">
        <FilterBar
          variant="embedded"
          className="mb-4"
          search={
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('searchPlaceholder')}
              className="min-h-11 w-full sm:w-64"
              data-testid="managerial-pnl-search"
            />
          }
          viewSwitch={
            <div className="inline-flex flex-wrap gap-1 rounded-lg bg-muted p-1" role="group" aria-label={t('title')}>
              {MANAGERIAL_PNL_DIMENSIONS.map((dim) => (
                <Button
                  key={dim}
                  type="button"
                  size="sm"
                  variant={dimension === dim ? 'default' : 'ghost'}
                  className="min-h-11"
                  onClick={() => setDimension(dim)}
                  data-testid={`pnl-dimension-${dim}`}
                >
                  {t(`dimensions.${dim}`)}
                </Button>
              ))}
            </div>
          }
          filters={
            <div className="flex items-center gap-2">
              <label className="sr-only" htmlFor="pnl-sort-select">
                {t('sortByLabel')}
              </label>
              <NativeSelect
                id="pnl-sort-select"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as ManagerialPnlSortKey)}
                className="w-40 [&_select]:min-h-11"
                data-testid="managerial-pnl-sort"
              >
                {MANAGERIAL_PNL_SORT_KEYS.map((key) => (
                  <NativeSelectOption key={key} value={key}>
                    {t(`columns.${key}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 min-w-11"
                onClick={toggleSortDir}
                aria-label={sortDir === 'desc' ? t('sortDirectionDesc') : t('sortDirectionAsc')}
                data-testid="managerial-pnl-sort-dir"
              >
                <NavIcon name="expand" className={cn('size-4 transition-transform', sortDir === 'asc' && 'rotate-180')} />
              </Button>
            </div>
          }
          hasActiveFilters={search.trim().length > 0}
          onClearAll={() => setSearch('')}
        />

        {dimension === 'channel' && (
          <div>
            {filteredChannels.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <Table data-testid="managerial-pnl-table-channel">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('columns.name')}</TableHead>
                    <TableHead className="text-right">{t('columns.netRevenue')}</TableHead>
                    <TableHead className="text-right">{t('columns.cogs')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossProfit')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossMarginPct')}</TableHead>
                    <TableHead className="text-right">{t('columns.platformFees')}</TableHead>
                    <TableHead className="text-right">{t('columns.contributionAfterFees')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredChannels.map((row: ManagerialPnlChannelRow) => (
                    <TableRow
                      key={row.channel}
                      className={cn(row.channel === 'unattributed' && 'bg-muted/30')}
                      data-testid={`pnl-channel-row-${row.channel}`}
                    >
                      <TableCell className="font-medium text-foreground">{channelLabel(row.channel)}</TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.grossMarginPct !== null ? `${row.grossMarginPct}%` : '-'}
                      </TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.platformFees, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right font-medium"><MoneyText>{formatMoney(row.contributionAfterFees, locale, 'VND')}</MoneyText></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        {dimension === 'sku' && (
          <div>
            {filteredSkus.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <Table data-testid="managerial-pnl-table-sku">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('columns.name')}</TableHead>
                    <TableHead className="text-right">{t('columns.netRevenue')}</TableHead>
                    <TableHead className="text-right">{t('columns.cogs')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossProfit')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossMarginPct')}</TableHead>
                    <TableHead className="text-right">{t('columns.sharePct')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredSkus.map((row: ManagerialPnlSkuRow, idx) => (
                    <TableRow
                      key={row.itemId ?? `${row.kind}-${idx}`}
                      className={cn(row.kind !== 'item' && 'bg-muted/30')}
                    >
                      <TableCell className="font-medium text-foreground">
                        {row.kind === 'item'
                          ? row.skuCode
                            ? `${row.skuCode} - ${row.itemName}`
                            : row.itemName
                          : t(`rowKinds.${row.kind}`)}
                      </TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.grossMarginPct !== null ? `${row.grossMarginPct}%` : '-'}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.revenueSharePct !== null ? `${row.revenueSharePct}%` : '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}

        {dimension === 'customer' && (
          <div>
            {filteredCustomers.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <Table data-testid="managerial-pnl-table-customer">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('columns.name')}</TableHead>
                    <TableHead className="text-right">{t('columns.netRevenue')}</TableHead>
                    <TableHead className="text-right">{t('columns.cogs')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossProfit')}</TableHead>
                    <TableHead className="text-right">{t('columns.grossMarginPct')}</TableHead>
                    <TableHead className="text-right">{t('columns.sharePct')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredCustomers.map((row: ManagerialPnlCustomerRow, idx) => (
                    <TableRow
                      key={row.partyId ?? `${row.kind}-${idx}`}
                      className={cn(row.kind !== 'customer' && 'bg-muted/30')}
                    >
                      <TableCell className="font-medium text-foreground">
                        {row.kind === 'customer' ? row.customerName : t(`rowKinds.${row.kind}`)}
                      </TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, 'VND')}</MoneyText></TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.grossMarginPct !== null ? `${row.grossMarginPct}%` : '-'}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.revenueSharePct !== null ? `${row.revenueSharePct}%` : '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

function TaxFilingReceiptsPanel({
  receiptsData,
  month,
  legalEntityId,
  slug,
  canFile,
  today,
}: {
  receiptsData: TaxFilingReceiptListOut;
  month: string;
  legalEntityId?: string | undefined;
  slug: string;
  canFile: boolean;
  today: Date;
}) {
  const t = useTranslations('financeMonthEndHub.receipts');
  const tStatus = useTranslations('financeMonthEndHub.filingStatus');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [computedSha256, setComputedSha256] = useState<string | null>(null);
  const [hashing, setHashing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [returnKind, setReturnKind] = useState<TaxFilingReturnKind>('vat_01_gtgt');
  const [receiptNumber, setReceiptNumber] = useState('');
  const [submittedOn, setSubmittedOn] = useState(() => vietnamToday(today));
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFileChange = async (file: File | null) => {
    setUploadNotice(null);
    setFileError(null);
    setComputedSha256(null);
    setSelectedFile(null);
    if (!file) return;
    const contentType = resolveReceiptContentType(file);
    if (!contentType) {
      setFileError(t('invalidFileType'));
      return;
    }
    setSelectedFile(file);
    setHashing(true);
    try {
      const hex = await computeFileSha256Hex(file);
      setComputedSha256(hex);
    } catch {
      setFileError(t('invalidFileType'));
    } finally {
      setHashing(false);
    }
  };

  const recordMutation = useMutation({
    mutationFn: async () => {
      if (!selectedFile || !computedSha256) throw new Error('missing_file');
      const contentType = resolveReceiptContentType(selectedFile);
      if (!contentType) throw new Error(t('invalidFileType'));
      const uploaded = await uploadFiles([selectedFile], 'document', slug);
      const stored = uploaded.files[0];
      if (!stored) throw new Error('upload_failed');
      return client.financeMonthEnd.taxFilingReceipts.record({
        ...(legalEntityId ? { legalEntityId } : {}),
        period: month,
        returnKind,
        fileId: stored.fileId,
        fileSha256: computedSha256,
        fileName: selectedFile.name,
        contentType,
        receiptNumber: receiptNumber.trim() ? receiptNumber.trim() : null,
        submittedOn,
      });
    },
    onSuccess: () => {
      setSelectedFile(null);
      setComputedSha256(null);
      setReceiptNumber('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      setUploadNotice(t('uploadSuccess'));
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxFilingReceipts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.summary.key() });
    },
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canFile || !selectedFile || !computedSha256 || hashing || recordMutation.isPending) return;
    recordMutation.mutate();
  };

  const handleDownload = async (receiptId: string) => {
    setDownloadErr(null);
    setDownloadingId(receiptId);
    try {
      const res = await client.financeMonthEnd.taxFilingReceipts.download({ receiptId });
      const blob = decodeBase64ToBlob(res.contentBase64, res.contentType);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDownloadErr(t('downloadError'));
    } finally {
      setDownloadingId(null);
    }
  };

  const status = receiptsData.filingStatus ?? 'not_filed';

  return (
    <div className="space-y-4" data-testid="month-end-receipts-panel">
      <Card className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{t('lifecycleTitle')}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={filingStatusVariant(status)} data-testid="receipt-lifecycle-badge">
              {tStatus(status)}
            </Badge>
            <Badge variant="outline" data-testid="receipt-immutable-badge">
              <NavIcon name="signVerify" className="size-3.5" />
              <span>{t('immutableBadge')}</span>
            </Badge>
          </div>
        </div>

        <ol className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(['not_filed', 'filed', 'receipt_stored'] as const).map((step, index) => {
            const reached =
              (step === 'not_filed') ||
              (step === 'filed' && (status === 'filed' || status === 'receipt_stored')) ||
              (step === 'receipt_stored' && status === 'receipt_stored');
            return (
              <li
                key={step}
                className={cn(
                  'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium',
                  reached ? 'border-success/30 bg-success/10 text-success' : 'border-border bg-muted/30 text-muted-foreground',
                )}
              >
                <NavIcon name="portalList" className="size-4 shrink-0" />
                <span>
                  {index === 0 ? t('stepNotFiled') : index === 1 ? t('stepFiled') : t('stepReceiptStored')}
                </span>
              </li>
            );
          })}
        </ol>

        <div className="mt-3 flex flex-wrap items-center justify-end gap-4 border-t border-border pt-3">
          <Link to="/o/$slug/accounting/fct" params={{ slug }} className={LINK_CLASS} data-testid="month-end-fct-link">
            <NavIcon name="vat" className="mr-1.5 size-4" />
            {t('fctLink')}
          </Link>
          <Link to="/o/$slug/ledger" params={{ slug }} className={LINK_CLASS} data-testid="receipt-lock-period-link">
            <NavIcon name="settingsSecurity" className="mr-1.5 size-4" />
            {t('lockPeriodLink')}
          </Link>
        </div>
      </Card>

      <Card className="p-4">
        <h3 className="text-sm font-semibold text-foreground">{t('uploadTitle')}</h3>
        {!canFile ? (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="receipt-no-permission">
            {t('noPermissionHint')}
          </p>
        ) : (
          <form onSubmit={handleSubmit} className="mt-3 space-y-3" data-testid="receipt-upload-form">
            {uploadNotice && <Notice>{uploadNotice}</Notice>}
            {fileError && <ErrorText>{fileError}</ErrorText>}
            {recordMutation.isError && <ErrorText>{errorMessage(recordMutation.error)}</ErrorText>}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="block text-xs font-medium text-foreground">
                <span>{t('returnKindLabel')}</span>
                <NativeSelect
                  value={returnKind}
                  onChange={(e) => setReturnKind(e.target.value as TaxFilingReturnKind)}
                  className="mt-1 w-full [&_select]:min-h-11"
                  data-testid="receipt-return-kind"
                >
                  {TAX_FILING_RETURN_KIND_VALUES.map((kind) => (
                    <NativeSelectOption key={kind} value={kind}>
                      {t(`returnKinds.${kind}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>

              <label className="block text-xs font-medium text-foreground">
                <span>{t('submittedOnLabel')}</span>
                <DateInput
                  value={submittedOn}
                  onChange={setSubmittedOn}
                  className="mt-1"
                  inputClassName="min-h-11"
                  required
                  data-testid="receipt-submitted-on"
                />
              </label>

              <label className="block text-xs font-medium text-foreground">
                <span>{t('receiptNumberLabel')}</span>
                <Input
                  value={receiptNumber}
                  onChange={(e) => setReceiptNumber(e.target.value)}
                  placeholder={t('receiptNumberPlaceholder')}
                  maxLength={120}
                  className="mt-1 min-h-11"
                  data-testid="receipt-number-input"
                />
              </label>
            </div>

            <div>
              <label className="block text-xs font-medium text-foreground" htmlFor="tax-receipt-file-input">
                {t('fileLabel')}
              </label>
              <input
                ref={fileInputRef}
                id="tax-receipt-file-input"
                type="file"
                accept=".pdf,.xml,application/pdf,application/xml,text/xml"
                onChange={(e) => void handleFileChange(e.target.files?.[0] ?? null)}
                className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground"
                data-testid="receipt-file-input"
              />
              <p className="mt-1 text-xs text-muted-foreground">{t('fileHint')}</p>
            </div>

            {hashing && (
              <p className="text-xs text-muted-foreground" role="status">
                {t('computingHash')}
              </p>
            )}

            {computedSha256 && (
              <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="receipt-sha256-preview">
                <span className="font-medium text-muted-foreground">{t('sha256Label')}: </span>
                <code className="break-all font-mono text-foreground">{computedSha256}</code>
              </div>
            )}

            <Button
              type="submit"
              className="min-h-11"
              disabled={!selectedFile || !computedSha256 || hashing || recordMutation.isPending}
              data-testid="receipt-submit-button"
            >
              <NavIcon name="add" className="size-4" />
              <span>{recordMutation.isPending ? t('submitting') : t('submitButton')}</span>
            </Button>
          </form>
        )}
      </Card>

      <Card className="p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <Badge variant="secondary">{t('immutableBadge')}</Badge>
        </div>

        {downloadErr && (
          <div className="mb-3">
            <ErrorText>{downloadErr}</ErrorText>
          </div>
        )}

        {receiptsData.receipts.length === 0 ? (
          <Empty title={t('empty')} />
        ) : (
          <ul className="divide-y divide-border" data-testid="receipt-archive-list">
            {receiptsData.receipts.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                data-testid={`receipt-row-${row.id}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <NavIcon name="portalList" className="size-4 shrink-0 text-success" />
                    <span className="truncate text-sm font-medium text-foreground">{row.fileName}</span>
                    <Badge variant="outline">{t(`returnKinds.${row.returnKind}`)}</Badge>
                    {row.supersededByReceiptId && <Badge variant="secondary">{t('supersededBadge')}</Badge>}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span>{row.submittedOn}</span>
                    {row.receiptNumber && <span className="font-mono">{row.receiptNumber}</span>}
                    <span className="font-mono" data-testid={`receipt-sha256-${row.id}`}>
                      {t('sha256Label')}: {shortSha256(row.fileSha256)}
                    </span>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  disabled={downloadingId === row.id}
                  onClick={() => void handleDownload(row.id)}
                  data-testid={`receipt-download-${row.id}`}
                >
                  <NavIcon name="signVerify" className="size-4" />
                  <span>{downloadingId === row.id ? t('downloading') : t('verifiedDownload')}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export function MonthEndHubView({
  slug,
  today = new Date(),
  initialTab,
}: {
  slug: string;
  today?: Date | undefined;
  initialTab?: MonthEndHubTab | undefined;
}) {
  const t = useTranslations('financeMonthEndHub');
  const tChecklist = useTranslations('financeOverview.monthClose');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const location = useLocation();
  const [month, setMonth] = useState(() => defaultCloseMonth(today));
  const [activeTab, setActiveTab] = useState<MonthEndHubTab>(
    () => initialTab ?? resolveMonthEndHubTab(location.searchStr, location.hash),
  );
  const live = useStreamLive();
  const ai = useAiAvailability('finance');

  const input = { month, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions({ input: {} }),
    staleTime: 60_000,
  });

  const checklistQuery = useQuery({
    ...orpc.financeMonthClose.get.queryOptions({ input }),
    enabled: entity.ready && activeTab === 'checklist',
    refetchInterval: activeTab === 'checklist' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const crossAuditQuery = useQuery({
    ...orpc.financeMonthEnd.crossAudit.queryOptions({ input }),
    enabled: entity.ready,
    refetchInterval: activeTab === 'cross_audit' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const managerialPnlQuery = useQuery({
    ...orpc.financeMonthEnd.managerialPnl.queryOptions({ input }),
    enabled: entity.ready && activeTab === 'managerial_pnl',
    refetchInterval: activeTab === 'managerial_pnl' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const receiptsQuery = useQuery({
    ...orpc.financeMonthEnd.taxFilingReceipts.list.queryOptions({
      input: {
        period: month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && activeTab === 'receipts',
    refetchInterval: activeTab === 'receipts' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const shouldQuerySummary = entity.ready && (ai.status === 'ready' || ai.status === 'unknown');
  const summaryQuery = useQuery({
    ...orpc.financeMonthEnd.summary.queryOptions({
      input: {
        ...input,
        lang: locale,
      },
    }),
    enabled: shouldQuerySummary,
    staleTime: 5 * 60_000,
    retry: false,
  });

  // Keep activeTab in sync with in-app navigation (e.g. #receipts deep link or browser Back).
  useEffect(() => {
    if (initialTab !== undefined) return;
    setActiveTab(resolveMonthEndHubTab(location.searchStr, location.hash));
  }, [initialTab, location.searchStr, location.hash]);

  // Keep URL query parameter in sync when switching tabs and clear stale tab hashes.
  useEffect(() => {
    syncTabToUrl(activeTab, 'cross_audit', MONTH_END_HUB_TABS);
  }, [activeTab]);

  const audit = crossAuditQuery.data;
  const pnl = managerialPnlQuery.data;
  const receipts = receiptsQuery.data;
  const checklist = checklistQuery.data;

  const regime = audit?.regime ?? pnl?.regime ?? 'tt133';
  const checklistTotal = checklist?.items.length ?? 0;
  const checklistDone = checklist ? checklist.items.filter((i) => i.count === 0).length : 0;
  const checklistOpen = checklistTotal - checklistDone;
  const filingStatus = receipts?.filingStatus ?? null;
  const canFile = canMarkFiled(orgQuery.data?.role);
  const canRunPeriodicBatch =
    orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin' || orgQuery.data?.role === 'member';

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5">
              <span className="text-xs text-muted-foreground">{t('regimeLabel')}:</span>
              <Badge variant="outline" data-testid="month-end-regime-badge">
                {regime.toUpperCase()}
              </Badge>
              <InfoPopover label={t('regimeInfoLabel')} side="bottom" align="end">
                <p className="text-xs leading-relaxed text-foreground">
                  {regime === 'tt99' ? t('regimeInfoTt99') : t('regimeInfoTt133')}
                </p>
              </InfoPopover>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="whitespace-nowrap">{t('monthLabel')}</span>
              <NativeSelect
                className="w-40 [&_select]:min-h-11"
                value={month}
                onChange={(e) => setMonth(e.target.value)}
                data-testid="month-end-period-select"
              >
                {closeMonths(today).map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {t('monthOption', { month: String(Number(m.slice(5))), year: m.slice(0, 4) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          </div>
        }
      />

      {audit && <HardBlockerStrip audit={audit} month={month} slug={slug} />}

      <StatStrip columns={4} className="mb-4" data-testid="month-end-stat-strip">
        <StatCard
          label={t('stats.riskScore')}
          value={
            audit ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="font-mono tabular-nums" data-testid="stat-risk-score">
                  {t('stats.riskScoreValue', { score: String(audit.score) })}
                </span>
                <Badge variant={riskBandVariant(audit.riskBand)} data-testid="stat-risk-band">
                  {t(`riskBand.${audit.riskBand}`)}
                </Badge>
              </span>
            ) : (
              '...'
            )
          }
          hint={
            audit
              ? t('stats.riskCounts', {
                  high: String(audit.counts.high),
                  medium: String(audit.counts.medium),
                  low: String(audit.counts.low),
                })
              : undefined
          }
          onClick={() => setActiveTab('cross_audit')}
          active={activeTab === 'cross_audit'}
        />

        <StatCard
          label={t('stats.managerialMargin')}
          value={
            pnl ? (
              pnl.summary.grossMarginPct !== null ? (
                <span className="font-mono tabular-nums" data-testid="stat-managerial-margin">
                  {t('stats.marginPct', { pct: pnl.summary.grossMarginPct })}
                </span>
              ) : (
                <span className="text-base font-medium text-muted-foreground" data-testid="stat-managerial-margin">
                  {t('stats.marginUnavailable')}
                </span>
              )
            ) : (
              '...'
            )
          }
          hint={
            pnl ? (
              <MoneyText>
                {t('stats.netRevenueLabel', { amount: formatMoney(pnl.summary.netRevenue, locale, 'VND') })}
              </MoneyText>
            ) : undefined
          }
          onClick={() => setActiveTab('managerial_pnl')}
          active={activeTab === 'managerial_pnl'}
        />

        <StatCard
          label={t('stats.filedReceipts')}
          value={
            receipts ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="font-mono tabular-nums" data-testid="stat-receipt-count">
                  {t('stats.receiptCount', { count: String(receipts.receipts.length) })}
                </span>
                {filingStatus && (
                  <Badge variant={filingStatusVariant(filingStatus)}>{t(`filingStatus.${filingStatus}`)}</Badge>
                )}
              </span>
            ) : (
              '...'
            )
          }
          onClick={() => setActiveTab('receipts')}
          active={activeTab === 'receipts'}
        />

        <StatCard
          label={t('stats.checklistProgress')}
          value={
            checklist ? (
              <span className="font-mono tabular-nums" data-testid="stat-checklist-progress">
                {t('stats.checklistRatio', { done: String(checklistDone), total: String(checklistTotal) })}
              </span>
            ) : (
              '...'
            )
          }
          onClick={() => setActiveTab('checklist')}
          active={activeTab === 'checklist'}
        />
      </StatStrip>

      <LySummaryCard
        audit={audit}
        filingStatus={filingStatus}
        summaryData={summaryQuery.data}
        aiStatus={ai.status}
        month={month}
        slug={slug}
        onSelectTab={setActiveTab}
      />

      <Tabs
        className="gap-4"
        value={activeTab}
        onValueChange={(next) => {
          if (next === 'checklist' || next === 'cross_audit' || next === 'managerial_pnl' || next === 'receipts') {
            setActiveTab(next);
          }
        }}
      >
        <div className="overflow-x-auto pb-1">
          <TabsList
            aria-label={t('tabs.label')}
            className="h-auto w-max min-w-full flex-wrap justify-start"
            data-testid="month-end-stepper-tabs"
          >
            {MONTH_END_HUB_TABS.map((tab) => {
              const selected = activeTab === tab;
              const labelKey =
                tab === 'checklist'
                  ? 'tabs.checklist'
                  : tab === 'cross_audit'
                    ? 'tabs.crossAudit'
                    : tab === 'managerial_pnl'
                      ? 'tabs.managerialPnl'
                      : 'tabs.receipts';
              return (
                <TabsTrigger
                  key={tab}
                  id={`month-end-tab-${tab}`}
                  value={tab}
                  aria-controls={selected ? `month-end-tabpanel-${tab}` : undefined}
                  className="min-h-11 flex-none px-4 md:min-h-8"
                  data-testid={`month-end-tab-${tab}`}
                >
                  {t(labelKey)}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        <TabsContent
          id="month-end-tabpanel-checklist"
          value="checklist"
          aria-labelledby="month-end-tab-checklist"
          data-testid="month-end-tabpanel-checklist"
        >
          {activeTab === 'checklist' && (
            <div className="space-y-4">
              <PeriodicOpsPanel
                month={month}
                legalEntityId={entity.legalEntityId}
                slug={slug}
                canRun={canRunPeriodicBatch}
              />
              <Card className="p-4" data-testid="month-end-checklist-panel">
                <div className="mb-3">
                  <h2 className="text-sm font-semibold text-foreground">{t('checklist.title')}</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">{t('checklist.subtitle')}</p>
                </div>
                {checklistQuery.isError && (
                  <LoadError
                    error={checklistQuery.error}
                    refetch={checklistQuery.refetch}
                    isFetching={checklistQuery.isFetching}
                  />
                )}
                {!checklist && !checklistQuery.isError && <CardSkeleton />}
                {checklist && (
                  <>
                    <p className="mb-2 text-xs text-muted-foreground" role="status">
                      {checklistOpen === 0
                        ? t('checklist.allDone')
                        : t('checklist.openSummary', { open: String(checklistOpen), total: String(checklistTotal) })}
                    </p>
                    <ul className="divide-y divide-border">
                      {checklist.items.map((item) => {
                        const open = item.count > 0;
                        const counted = COUNTED_ITEMS.includes(item.key);
                        const bankMismatch = item.key === 'bank' ? item.bankBalanceMismatch : undefined;
                        return (
                          <li key={item.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                            <span
                              className={cn(
                                'inline-flex min-h-11 min-w-16 items-center justify-center rounded-md px-2 text-xs font-medium',
                                open || bankMismatch ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success',
                              )}
                            >
                              {counted && open ? (
                                <span className="font-mono text-sm tabular-nums">{item.count}</span>
                              ) : open || bankMismatch ? (
                                tChecklist('status.open')
                              ) : (
                                tChecklist('status.done')
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <span className="text-sm text-foreground">
                                {open
                                  ? tChecklist(`items.${item.key}.open`, { count: item.count })
                                  : tChecklist(`items.${item.key}.done`)}
                              </span>
                            </div>
                            {(open || bankMismatch) && (
                              <ChecklistItemLink item={item} month={month} slug={slug}>
                                {tChecklist(`items.${item.key}.link`)}
                              </ChecklistItemLink>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </Card>
            </div>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-cross_audit"
          value="cross_audit"
          aria-labelledby="month-end-tab-cross_audit"
          data-testid="month-end-tabpanel-cross_audit"
        >
          {activeTab === 'cross_audit' && (
            <>
              {crossAuditQuery.isError && (
                <LoadError
                  error={crossAuditQuery.error}
                  refetch={crossAuditQuery.refetch}
                  isFetching={crossAuditQuery.isFetching}
                />
              )}
              {!audit && !crossAuditQuery.isError && <CardSkeleton />}
              {audit && <CrossAuditPanel audit={audit} month={month} slug={slug} />}
            </>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-managerial_pnl"
          value="managerial_pnl"
          aria-labelledby="month-end-tab-managerial_pnl"
          data-testid="month-end-tabpanel-managerial_pnl"
        >
          {activeTab === 'managerial_pnl' && (
            <>
              {managerialPnlQuery.isError && (
                <LoadError
                  error={managerialPnlQuery.error}
                  refetch={managerialPnlQuery.refetch}
                  isFetching={managerialPnlQuery.isFetching}
                />
              )}
              {!pnl && !managerialPnlQuery.isError && <CardSkeleton />}
              {pnl && <ManagerialPnlPanel pnl={pnl} />}
            </>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-receipts"
          value="receipts"
          aria-labelledby="month-end-tab-receipts"
          data-testid="month-end-tabpanel-receipts"
        >
          {activeTab === 'receipts' && (
            <>
              {receiptsQuery.isError && (
                <LoadError
                  error={receiptsQuery.error}
                  refetch={receiptsQuery.refetch}
                  isFetching={receiptsQuery.isFetching}
                />
              )}
              {!receipts && !receiptsQuery.isError && <CardSkeleton />}
              {receipts && (
                <TaxFilingReceiptsPanel
                  receiptsData={receipts}
                  month={month}
                  legalEntityId={entity.legalEntityId}
                  slug={slug}
                  canFile={canFile}
                  today={today}
                />
              )}
            </>
          )}
        </TabsContent>
      </Tabs>
    </PageCanvas>
  );
}

export function MonthEndHubPage() {
  const { slug } = useParams({ from: '/o/$slug/accounting/month-end' });
  return <MonthEndHubView slug={slug} />;
}
