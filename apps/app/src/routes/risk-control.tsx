// SPDX-License-Identifier: AGPL-3.0-only
// MISA-style Risk Control Hub (/$slug/accounting/risk-control, Wave 70a, Refs #8125; Audit A9, Refs #8259):
// Combines the 6-pair Tax Risk Cross-Audit (finance.tax_risk_audit.period) with deterministic
// Risk Control checks (finance.risk_control.summary): duplicate supplier invoices, high-value
// purchases missing supplier tax code (MST) evaluated in VND against the dated statutory non-cash
// threshold (5M VND from 2025-07-01 under Law on VAT 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26;
// 20M VND prior under Decree 209/2013/ND-CP Art. 9 & Circular 219/2013/TT-BTC Art. 15), and stale pending
// finance proposals (> 7 days), with explicit truncation warnings so truncated scans never appear clean.
// Works 100% deterministically with AI off; optional Vy Drawer trigger when AI is available.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND,
  RISK_CONTROL_LEGACY_HIGH_VALUE_THRESHOLD_VND,
  RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE,
  TAX_RISK_PAIR_KEY_VALUES,
  type Decree441FindingCodeContract,
  type FinanceRiskControlSummary,
  type RiskControlSeverity,
  type RiskControlStatus,
  type TaxRiskAuditOut,
  type TaxRiskFindingContract,
  type TaxRiskPairKeyContract,
  type TaxRiskSeverityContract,
} from '@ludy/kernel-contract';
import {
  resolveNonCashPaymentLegalRefId,
  type LegalCitationId,
  type ResolvedLegalCitation,
} from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CitExpenseEvidencePanel } from '../components/finance/cit-expense-evidence-panel.tsx';
import {
  Decree441ChecklistDialog,
  downloadDecree441ReviewCsv,
  isDecree441FindingCode,
  isVnOrgForDecree441,
} from '../components/finance/decree-441-checklist-dialog.tsx';
import {
  LegalArticleDrawer,
  LegalCitationBadge,
} from '../components/finance/legal-article-drawer.tsx';
import {
  SupplierRiskPanel,
  type LegalCitationSelection,
} from '../components/finance/supplier-risk-panel.tsx';
import { CardSkeleton, Empty, LoadError, MoneyText, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { formatMoney } from '../lib/format.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { closeMonths, defaultCloseMonth } from '../lib/month-close.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../lib/stream-hook.ts';

const LINK_CLASS = 'inline-flex min-h-11 pointer-coarse:min-h-11 max-w-full items-center rounded-sm text-sm font-medium text-link whitespace-normal break-words hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';

const KNOWN_FINDING_CODES = new Set<string>([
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

const VAT_NON_CASH_FINDING_CODES = new Set<string>([
  'non_cash_invoice_unchecked',
]);

function monthEndIsoDate(month: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) return RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE;
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return `${match[1]}-${match[2]}-${String(lastDay).padStart(2, '0')}`;
}

function TaxRiskFindingLabel({ finding }: { finding: TaxRiskFindingContract }) {
  const tCodes = useTranslations('financeMonthEndHub.crossAudit.findingCodes');
  if (KNOWN_FINDING_CODES.has(finding.code)) {
    return (
      <>
        {tCodes(finding.code as Exclude<Parameters<typeof tCodes>[0], 'generic'>, { count: String(finding.count) })}
      </>
    );
  }
  return <>{tCodes('generic', { code: finding.code, count: String(finding.count) })}</>;
}

function statusBadgeVariant(status: RiskControlStatus): 'success' | 'warning' | 'destructive' {
  if (status === 'clean') return 'success';
  if (status === 'attention') return 'warning';
  return 'destructive';
}

function severityBadgeVariant(
  severity: RiskControlSeverity | TaxRiskSeverityContract | null,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

function CrossAuditFixLink({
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
  switch (pairKey) {
    case 'invoices_vat':
      return (
        <Link to="/$slug/portal-invoices" params={params} search={{ period: month }} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'vat_ledger':
      return (
        <Link to="/$slug/vat" params={params} search={{ period: month }} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'bank_cash_arap':
      return (
        <Link to="/$slug/bank" params={params} search={{ month }} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'payroll_ledger':
      return (
        <Link to="/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'stock_ledger':
      return (
        <Link to="/$slug/stock" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'cash_threshold_unusual':
      return (
        <Link to="/$slug/vouchers" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
    case 'cit_deductibility_provisional':
      return (
        <Link to="/$slug/accounting" params={params} className={LINK_CLASS}>
          {children}
        </Link>
      );
  }
}

export function RiskControlView({ slug }: { slug: string }) {
  const t = useTranslations('riskControl');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const today = useMemo(() => new Date(), []);
  const [month, setMonth] = useState<string>(() => defaultCloseMonth(today));
  const months = useMemo(() => closeMonths(today), [today]);
  const entity = useChosenEntity();
  const bookCurrency = useOrgCurrency();
  const ai = useAiAvailability('finance');
  const gmName = useCoworkerNames().gm;
  const baseId = useId();
  const legalDrawerId = `risk-control-legal-drawer-${baseId}`;
  const decree441DrawerId = `risk-control-decree441-drawer-${baseId}`;
  const duplicatesHeadingId = `${baseId}-duplicates-heading`;
  const missingTaxCodeHeadingId = `${baseId}-missing-tax-code-heading`;
  const staleProposalsHeadingId = `${baseId}-stale-proposals-heading`;
  const legalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const decree441TriggerRef = useRef<HTMLButtonElement | null>(null);
  const [activeCitation, setActiveCitation] = useState<LegalCitationSelection | null>(null);
  const [activeDecree441, setActiveDecree441] = useState<{
    key: string;
    code: Decree441FindingCodeContract;
  } | null>(null);

  useEffect(() => {
    setActiveCitation(null);
    setActiveDecree441(null);
  }, [month, entity.legalEntityId]);

  const handleOpenDecree441Checklist = (
    key: string,
    code: Decree441FindingCodeContract,
    triggerEl: HTMLButtonElement | null,
  ) => {
    decree441TriggerRef.current = triggerEl;
    setActiveDecree441({ key, code });
  };

  const handleOpenCitation = (
    key: string,
    resolved: ResolvedLegalCitation,
    asOfDate: string,
    triggerEl: HTMLButtonElement | null,
  ) => {
    legalTriggerRef.current = triggerEl;
    setActiveCitation({
      key,
      legalRefId: resolved.citation.id,
      asOfDate,
    });
  };

  const queryInput = useMemo(
    () => ({
      month,
      ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
    }),
    [month, entity.legalEntityId],
  );

  const live = useStreamLive();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const isVnOrg = isVnOrgForDecree441(orgQuery.data);
  const summaryQuery = useQuery<FinanceRiskControlSummary>({
    ...orpc.financeRiskControl.summary.queryOptions({ input: queryInput }),
    enabled: entity.ready,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const crossAuditQuery = useQuery<TaxRiskAuditOut>({
    ...orpc.financeMonthEnd.crossAudit.queryOptions({ input: queryInput }),
    enabled: entity.ready,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const summary = summaryQuery.data;
  const audit = crossAuditQuery.data;
  const hasSummaryError = summaryQuery.isError;
  const hasAuditError = crossAuditQuery.isError;

  const decree441Findings = useMemo(() => {
    if (!audit || hasAuditError) return [];
    const fromPairs = audit.pairs.flatMap((pair) => pair.findings).filter((f) => isDecree441FindingCode(f.code));
    if (fromPairs.length > 0) return fromPairs;
    return audit.findings.filter((f) => isDecree441FindingCode(f.code));
  }, [audit, hasAuditError]);

  const decree441Candidates = useMemo(
    () => (hasAuditError ? [] : (audit?.decree441Candidates ?? [])),
    [audit, hasAuditError],
  );

  const hasDecree441ReviewItems =
    isVnOrg && (decree441Findings.length > 0 || decree441Candidates.length > 0);
  const decree441Truncated = Boolean(!hasAuditError && audit?.decree441Truncated);
  const activeDecree441Finding = useMemo(
    () => (activeDecree441 ? (decree441Findings.find((f) => f.code === activeDecree441.code) ?? null) : null),
    [activeDecree441, decree441Findings],
  );

  useEffect(() => {
    if (activeDecree441 !== null && activeDecree441Finding === null) {
      setActiveDecree441(null);
    }
  }, [activeDecree441, activeDecree441Finding]);

  const effectiveMonth = summary?.month ?? month;
  const decree441Period = audit?.month ?? effectiveMonth;

  const handleExportDecree441Csv = () => {
    if (!hasDecree441ReviewItems) return;
    downloadDecree441ReviewCsv({
      period: decree441Period,
      locale,
      findings: decree441Findings,
      candidates: decree441Candidates,
      truncated: decree441Truncated,
    });
  };
  const periodAsOfDate = useMemo(() => monthEndIsoDate(effectiveMonth), [effectiveMonth]);
  const thresholdLegalRefId: LegalCitationId = useMemo(
    () => resolveNonCashPaymentLegalRefId(periodAsOfDate),
    [periodAsOfDate],
  );
  const isLegacyPeriod = `${effectiveMonth}-01` < RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE;
  const activeThresholdVnd =
    summary?.highValueThresholdVnd ??
    (isLegacyPeriod ? RISK_CONTROL_LEGACY_HIGH_VALUE_THRESHOLD_VND : RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND);
  // Statutory Vietnam Decree 181/2025/ND-CP non-cash threshold is denominated in VND; never relabel as another currency.
  const formattedThreshold = formatMoney(activeThresholdVnd, locale, 'VND');

  const combinedHighCount =
    !hasSummaryError && !hasAuditError && summary && audit
      ? summary.severityCounts.high + audit.counts.high
      : null;

  const openVyDrawer = () => {
    dispatchOpenVyDrawer({
      prompt: t('askVyPrompt', { month: effectiveMonth }),
    });
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label={t('periodLabel')}
              value={month}
              onChange={(event) => setMonth(event.target.value)}
              className="min-h-11 pointer-coarse:min-h-11"
              data-testid="risk-control-period-select"
            >
              {months.map((m) => (
                <NativeSelectOption key={m} value={m}>
                  {m}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {ai.status === 'ready' ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={openVyDrawer}
                data-testid="risk-control-ask-vy"
              >
                {t('askVy', { name: gmName })}
              </Button>
            ) : null}
          </div>
        }
      />

      <p className="sr-only" role="status" aria-live="polite" data-testid="risk-control-live-status">
        {!summaryQuery.isPending && summary ? t(`status.${summary.status}`) : ''}
      </p>

      <StatStrip columns={4} className="accounting-entry-reveal mb-4" data-testid="risk-control-stat-strip">
        <StatCard
          label={t('kpi.overallStatus')}
          value={
            hasSummaryError ? (
              <Badge variant="destructive" className="accounting-status-badge">{t('kpi.errorValue')}</Badge>
            ) : summaryQuery.isPending ? (
              '...'
            ) : summary ? (
              <Badge variant={statusBadgeVariant(summary.status)} className="accounting-status-badge">{t(`status.${summary.status}`)}</Badge>
            ) : (
              t('kpi.errorValue')
            )
          }
        />
        <StatCard
          label={t('kpi.highRisks')}
          value={
            hasSummaryError || hasAuditError
              ? t('kpi.errorValue')
              : summaryQuery.isPending || crossAuditQuery.isPending
                ? '...'
                : combinedHighCount !== null
                  ? String(combinedHighCount)
                  : t('kpi.errorValue')
          }
        />
        <StatCard
          label={t('kpi.taxRiskScore')}
          value={
            hasAuditError ? (
              t('kpi.errorValue')
            ) : crossAuditQuery.isPending ? (
              '...'
            ) : audit ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="font-mono tabular-nums">
                  {t('kpi.scoreOutOf100', { score: String(audit.score) })}
                </span>
                <Badge
                  className="accounting-status-badge"
                  variant={statusBadgeVariant(
                    audit.riskBand === 'low_risk'
                      ? 'clean'
                      : audit.riskBand === 'needs_review'
                        ? 'attention'
                        : 'critical',
                  )}
                >
                  {t(`riskBand.${audit.riskBand}`)}
                </Badge>
              </span>
            ) : (
              t('kpi.errorValue')
            )
          }
        />
        <StatCard
          label={t('kpi.staleProposals')}
          value={
            hasSummaryError
              ? t('kpi.errorValue')
              : summaryQuery.isPending
                ? '...'
                : summary
                  ? summary.staleProposalsTruncated
                    ? `${summary.scannedStaleProposals}/${summary.totalStaleProposals}`
                    : String(summary.stalePendingProposals.length)
                  : t('kpi.errorValue')
          }
        />
      </StatStrip>

      {!hasSummaryError && summary?.truncated ? (
        <Alert className="accounting-panel-reveal mb-4 border-warning/40 bg-warning/10 text-foreground" data-testid="risk-control-truncated-warning">
          <AlertTitle>{t('truncation.title')}</AlertTitle>
          <AlertDescription className="space-y-1 text-foreground">
            {summary.purchaseInvoicesTruncated ? (
              <p>
                {t('truncation.invoices', {
                  scanned: String(summary.scannedPurchaseInvoices),
                  total: String(summary.totalPurchaseInvoices),
                  skipped: String(Math.max(0, summary.totalPurchaseInvoices - summary.scannedPurchaseInvoices)),
                })}
              </p>
            ) : null}
            {summary.staleProposalsTruncated ? (
              <p>
                {t('truncation.proposals', {
                  scanned: String(summary.scannedStaleProposals),
                  total: String(summary.totalStaleProposals),
                  skipped: String(Math.max(0, summary.totalStaleProposals - summary.scannedStaleProposals)),
                })}
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {hasSummaryError ? (
        <div className="accounting-panel-reveal mb-4">
          <LoadError
            error={summaryQuery.error}
            refetch={() => void summaryQuery.refetch()}
            isFetching={summaryQuery.isFetching}
          />
        </div>
      ) : null}

      {hasAuditError ? (
        <div className="accounting-panel-reveal mb-4">
          <LoadError
            error={crossAuditQuery.error}
            refetch={() => void crossAuditQuery.refetch()}
            isFetching={crossAuditQuery.isFetching}
          />
        </div>
      ) : null}

      <div className="space-y-4">
        {/* Section 0: Wave 7A Supplier Risk & 5M Split-Invoice Scanner */}
        <SupplierRiskPanel
          slug={slug}
          month={month}
          legalEntityId={entity.legalEntityId}
          ready={entity.ready}
          scan={audit?.supplierRisk}
          scanPending={crossAuditQuery.isPending}
          scanError={hasAuditError ? crossAuditQuery.error : null}
          onRetryScan={() => void crossAuditQuery.refetch()}
          scanFetching={crossAuditQuery.isFetching}
          activeCitationKey={activeCitation?.key ?? null}
          drawerId={legalDrawerId}
          onOpenCitation={handleOpenCitation}
        />

        {/* Section 0B: Wave 8A-2 Per-Invoice CIT Deductible Expense Evidence Checklist */}
        <CitExpenseEvidencePanel
          slug={slug}
          month={month}
          legalEntityId={entity.legalEntityId}
          ready={entity.ready}
          activeCitationKey={activeCitation?.key ?? null}
          drawerId={legalDrawerId}
          onOpenCitation={handleOpenCitation}
        />

        {/* Section 1: Duplicate supplier invoices */}
        <Card className="p-4" data-testid="risk-control-duplicates-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 id={duplicatesHeadingId} className="text-base font-semibold text-foreground">{t('sections.duplicates.title')}</h2>
                {!hasSummaryError && summary ? (
                  <Badge
                    variant={
                      summary.duplicateInvoices.length > 0
                        ? 'destructive'
                        : summary.purchaseInvoicesTruncated
                          ? 'warning'
                          : 'success'
                    }
                  >
                    {summary.duplicateInvoices.length === 0 && summary.purchaseInvoicesTruncated
                      ? t('truncation.partialBadge')
                      : t('sections.countBadge', { count: String(summary.duplicateInvoices.length) })}
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 text-sm text-muted-foreground">{t('sections.duplicates.description')}</p>
            </div>
            <Link to="/$slug/documents" params={{ slug }} className={LINK_CLASS} data-testid="risk-control-link-documents">
              {t('actions.openDocuments')}
            </Link>
          </div>
          {summaryQuery.isPending ? (
            <div className="accounting-shimmer">
              <TableSkeleton columns={6} rows={2} />
            </div>
          ) : !hasSummaryError && summary ? (
            summary.duplicateInvoices.length === 0 ? (
              summary.purchaseInvoicesTruncated ? (
                <Empty
                  title={t('sections.duplicates.emptyTruncatedTitle')}
                  hint={t('sections.duplicates.emptyTruncatedBody', {
                    scanned: String(summary.scannedPurchaseInvoices),
                    total: String(summary.totalPurchaseInvoices),
                  })}
                />
              ) : (
                <Empty title={t('sections.duplicates.emptyTitle')} hint={t('sections.duplicates.emptyBody')} />
              )
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{
                  tabIndex: 0,
                  role: 'region',
                  'aria-labelledby': duplicatesHeadingId,
                  className: 'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                }}
                data-testid="risk-control-duplicates-table"
              >
                <TableCaption className="sr-only">{t('sections.duplicates.title')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('table.supplier')}</TableHead>
                    <TableHead>{t('table.invoiceNumber')}</TableHead>
                    <TableHead>{t('table.occurrences')}</TableHead>
                    <TableHead>{t('table.latestDate')}</TableHead>
                    <TableHead className="text-right">{t('table.totalAmount')}</TableHead>
                    <TableHead>{t('table.severity')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary.duplicateInvoices.map((group) => (
                    <TableRow key={`${group.partyId}-${group.normalizedInvoiceNumber}`}>
                      <TableCell className="font-medium">{group.partyName}</TableCell>
                      <TableCell className="font-mono text-xs">{group.invoiceNumberDisplay}</TableCell>
                      <TableCell>{t('table.duplicateCount', { count: String(group.count) })}</TableCell>
                      <TableCell>{group.latestInvoiceDate}</TableCell>
                      <TableCell className="text-right">
                        <MoneyText>{formatMoney(group.totalAmount, locale, bookCurrency)}</MoneyText>
                        {group.hasMissingExchangeRate ? (
                          <div className="text-xs text-warning">{t('table.partialFxTotal')}</div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant={severityBadgeVariant(group.severity)} className="accounting-status-badge">{t(`severity.${group.severity}`)}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            )
          ) : null}
        </Card>

        {/* Section 2: High-value purchases missing tax code (MST) */}
        <Card className="p-4" data-testid="risk-control-missing-mst-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 id={missingTaxCodeHeadingId} className="text-base font-semibold text-foreground">
                  {t('sections.missingTaxCode.title', { threshold: formattedThreshold })}
                </h2>
                {!hasSummaryError && summary ? (
                  <Badge
                    variant={
                      summary.highValueMissingTaxCode.length > 0
                        ? 'destructive'
                        : summary.purchaseInvoicesTruncated
                          ? 'warning'
                          : 'success'
                    }
                  >
                    {summary.highValueMissingTaxCode.length === 0 && summary.purchaseInvoicesTruncated
                      ? t('truncation.partialBadge')
                      : t('sections.countBadge', { count: String(summary.highValueMissingTaxCode.length) })}
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {t('sections.missingTaxCode.description', { threshold: formattedThreshold })}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <p className="text-xs text-muted-foreground" data-testid="risk-control-threshold-citation">
                  {isLegacyPeriod
                    ? t('sections.missingTaxCode.statutoryLegacy')
                    : t('sections.missingTaxCode.statutoryCurrent')}
                </p>
                <LegalCitationBadge
                  legalRefId={thresholdLegalRefId}
                  asOfDate={periodAsOfDate}
                  compact
                  isOpen={activeCitation?.key === 'threshold-statutory'}
                  drawerId={legalDrawerId}
                  onOpen={(resolved, triggerEl) =>
                    handleOpenCitation('threshold-statutory', resolved, periodAsOfDate, triggerEl)
                  }
                  data-testid="risk-control-threshold-legal-badge"
                />
              </div>
            </div>
            <Link to="/$slug/vendors" params={{ slug }} className={LINK_CLASS} data-testid="risk-control-link-vendors">
              {t('actions.openVendors')}
            </Link>
          </div>
          {summaryQuery.isPending ? (
            <div className="accounting-shimmer">
              <TableSkeleton columns={5} rows={2} />
            </div>
          ) : !hasSummaryError && summary ? (
            summary.highValueMissingTaxCode.length === 0 ? (
              summary.purchaseInvoicesTruncated ? (
                <Empty
                  title={t('sections.missingTaxCode.emptyTruncatedTitle')}
                  hint={t('sections.missingTaxCode.emptyTruncatedBody', {
                    scanned: String(summary.scannedPurchaseInvoices),
                    total: String(summary.totalPurchaseInvoices),
                    threshold: formattedThreshold,
                  })}
                />
              ) : (
                <Empty
                  title={t('sections.missingTaxCode.emptyTitle')}
                  hint={t('sections.missingTaxCode.emptyBody', { threshold: formattedThreshold })}
                />
              )
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{
                  tabIndex: 0,
                  role: 'region',
                  'aria-labelledby': missingTaxCodeHeadingId,
                  className: 'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                }}
                data-testid="risk-control-missing-mst-table"
              >
                <TableCaption className="sr-only">
                  {t('sections.missingTaxCode.title', { threshold: formattedThreshold })}
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('table.supplier')}</TableHead>
                    <TableHead>{t('table.invoiceNumber')}</TableHead>
                    <TableHead>{t('table.invoiceDate')}</TableHead>
                    <TableHead className="text-right">{t('table.totalAmount')}</TableHead>
                    <TableHead>{t('table.severity')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary.highValueMissingTaxCode.map((item) => (
                    <TableRow key={item.documentId}>
                      <TableCell className="font-medium">{item.partyName}</TableCell>
                      <TableCell className="font-mono text-xs">{item.invoiceNumber}</TableCell>
                      <TableCell>{item.invoiceDate}</TableCell>
                      <TableCell className="text-right">
                        <MoneyText>
                          {formatMoney(
                            item.currency.toUpperCase() !== bookCurrency ? (item.foreignTotal ?? item.total) : item.total,
                            locale,
                            item.currency,
                          )}
                        </MoneyText>
                        {item.currency.toUpperCase() !== bookCurrency ? (
                          item.missingExchangeRate || item.totalVnd === null ? (
                            <div className="text-xs text-warning">{t('table.missingExchangeRate')}</div>
                          ) : (
                            <div className="text-xs text-muted-foreground">
                              {t('table.vndEquivalent', { amount: formatMoney(item.totalVnd, locale, bookCurrency) })}
                            </div>
                          )
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant={severityBadgeVariant(item.severity)} className="accounting-status-badge">{t(`severity.${item.severity}`)}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            )
          ) : null}
        </Card>

        {/* Section 3: Stale pending finance proposals */}
        <Card className="p-4" data-testid="risk-control-stale-proposals-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 id={staleProposalsHeadingId} className="text-base font-semibold text-foreground">{t('sections.staleProposals.title')}</h2>
                {!hasSummaryError && summary ? (
                  <Badge
                    variant={
                      summary.stalePendingProposals.length > 0 || summary.staleProposalsTruncated
                        ? 'warning'
                        : 'success'
                    }
                  >
                    {summary.stalePendingProposals.length === 0 && summary.staleProposalsTruncated
                      ? t('truncation.partialBadge')
                      : t('sections.countBadge', { count: String(summary.stalePendingProposals.length) })}
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {t('sections.staleProposals.description', {
                  days: String(summary?.staleDays ?? 7),
                })}
              </p>
              {!hasSummaryError && summary?.staleProposalsTruncated ? (
                <p className="mt-1 text-xs text-warning" role="status" aria-live="polite">
                  {t('sections.staleProposals.truncatedNote', {
                    scanned: String(summary.scannedStaleProposals),
                    total: String(summary.totalStaleProposals),
                  })}
                </p>
              ) : null}
            </div>
            <Link
              to="/$slug/inbox"
              params={{ slug }}
              search={{ status: 'pending' }}
              className={LINK_CLASS}
              data-testid="risk-control-link-inbox"
            >
              {t('actions.openApprovals')}
            </Link>
          </div>
          {summaryQuery.isPending ? (
            <div className="accounting-shimmer">
              <TableSkeleton columns={4} rows={2} />
            </div>
          ) : !hasSummaryError && summary ? (
            summary.stalePendingProposals.length === 0 ? (
              <Empty title={t('sections.staleProposals.emptyTitle')} hint={t('sections.staleProposals.emptyBody')} />
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{
                  tabIndex: 0,
                  role: 'region',
                  'aria-labelledby': staleProposalsHeadingId,
                  className: 'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                }}
                data-testid="risk-control-stale-proposals-table"
              >
                <TableCaption className="sr-only">{t('sections.staleProposals.title')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('table.proposalTitle')}</TableHead>
                    <TableHead>{t('table.command')}</TableHead>
                    <TableHead>{t('table.age')}</TableHead>
                    <TableHead>{t('table.severity')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary.stalePendingProposals.map((item) => (
                    <TableRow key={item.proposalId}>
                      <TableCell className="font-medium">{item.title}</TableCell>
                      <TableCell className="font-mono text-xs">{item.command}</TableCell>
                      <TableCell>{t('table.daysOld', { days: String(item.ageDays) })}</TableCell>
                      <TableCell>
                        <Badge variant={severityBadgeVariant(item.severity)} className="accounting-status-badge">{t(`severity.${item.severity}`)}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            )
          ) : null}
        </Card>

        {/* Section 4: 6-pair Tax Risk Cross-Audit */}
        <Card className="accounting-below-fold p-4" data-testid="risk-control-cross-audit-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">{t('sections.crossAudit.title')}</h2>
                {!hasAuditError && audit ? (
                  <Badge
                    variant={statusBadgeVariant(
                      audit.riskBand === 'low_risk'
                        ? 'clean'
                        : audit.riskBand === 'needs_review'
                          ? 'attention'
                          : 'critical',
                    )}
                  >
                    {t('kpi.scoreOutOf100', { score: String(audit.score) })}
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 text-sm text-muted-foreground">{t('sections.crossAudit.description')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasDecree441ReviewItems ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={handleExportDecree441Csv}
                  data-testid="risk-control-decree441-export-csv"
                >
                  {t('sections.crossAudit.decree441ExportCsv')}
                </Button>
              ) : null}
              <Link to="/$slug/accounting/month-end" params={{ slug }} className={LINK_CLASS} data-testid="risk-control-link-month-end">
                {t('actions.openMonthEnd')}
              </Link>
            </div>
          </div>
          {crossAuditQuery.isPending ? (
            <div className="accounting-shimmer grid gap-3 md:grid-cols-2" data-testid="risk-control-cross-audit-skeleton">
              {TAX_RISK_PAIR_KEY_VALUES.map((key) => (
                <CardSkeleton key={key} className="min-h-[102px]" />
              ))}
            </div>
          ) : !hasAuditError && audit ? (
            <div className="grid gap-3 md:grid-cols-2">
              {audit.pairs.map((pair) => {
                const count = pair.findings.length;
                const pairDecree441Truncated =
                  isVnOrg && pair.key === 'cit_deductibility_provisional' && decree441Truncated;
                return (
                  <div
                    key={pair.key}
                    className="flex flex-col justify-between gap-2 rounded-lg border border-border p-3"
                    data-testid={`risk-control-pair-${pair.key}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{t(`pairs.${pair.key}`)}</h3>
                      <Badge
                        variant={
                          pair.status === 'not_applicable'
                            ? 'secondary'
                            : count === 0 && pairDecree441Truncated
                              ? 'warning'
                              : pair.status === 'clean'
                                ? 'success'
                                : severityBadgeVariant(pair.highestSeverity)
                        }
                      >
                        {pair.status === 'not_applicable'
                          ? t('sections.crossAudit.notApplicablePair')
                          : count === 0 && pairDecree441Truncated
                            ? t('truncation.partialBadge')
                            : pair.status === 'clean'
                              ? t('sections.crossAudit.cleanPair')
                              : t('sections.countBadge', { count: String(count) })}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="text-xs text-muted-foreground">
                        {count === 0
                          ? pairDecree441Truncated
                            ? t('sections.crossAudit.decree441TruncatedSummary')
                            : t('sections.crossAudit.noFindings')
                          : t('sections.crossAudit.findingsSummary', { count: String(count) })}
                      </span>
                      <CrossAuditFixLink pairKey={pair.key} month={month} slug={slug}>
                        {t('actions.inspectPair')}
                      </CrossAuditFixLink>
                    </div>
                    {pairDecree441Truncated ? (
                      <p
                        className="accounting-panel-reveal rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
                        role="status"
                        aria-live="polite"
                        data-testid="risk-control-decree441-truncated-note"
                      >
                        {t('sections.crossAudit.decree441TruncatedNote')}
                      </p>
                    ) : null}
                    {pair.findings.length > 0 ? (
                      <ul
                        className="space-y-2 border-t border-border pt-2"
                        data-testid={`risk-control-pair-findings-${pair.key}`}
                      >
                        {pair.findings.map((finding, idx) => {
                          const findingKey = `cross-audit:${pair.key}:${finding.code}:${idx}`;
                          const findingAsOf = finding.asOfDate ?? periodAsOfDate;
                          return (
                            <li
                              key={findingKey}
                              className="rounded-md bg-muted/30 p-2.5 space-y-2 text-xs"
                              data-testid={`risk-control-finding-${finding.code}`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="min-w-0 flex-1 break-words font-medium text-foreground">
                                  <TaxRiskFindingLabel finding={finding} />
                                </span>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge
                                    variant={severityBadgeVariant(finding.severity)}
                                    className={WRAP_BADGE_CLASS}
                                  >
                                    {t(`severity.${finding.severity}`)}
                                  </Badge>
                                  {finding.amount !== null ? (
                                    <MoneyText className="font-medium text-destructive">
                                      {formatMoney(finding.amount, locale, bookCurrency)}
                                    </MoneyText>
                                  ) : null}
                                </div>
                              </div>
                              {VAT_NON_CASH_FINDING_CODES.has(finding.code) ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge
                                    variant="secondary"
                                    className={WRAP_BADGE_CLASS}
                                    data-testid="risk-control-vat-scope-badge"
                                  >
                                    {t('sections.crossAudit.vatScopeBadge')}
                                  </Badge>
                                </div>
                              ) : null}
                              {isVnOrg && isDecree441FindingCode(finding.code) ? (
                                <div className="space-y-1.5">
                                  <Badge
                                    variant="warning"
                                    className={WRAP_BADGE_CLASS}
                                    data-testid="risk-control-decree441-verify-badge"
                                  >
                                    {t('sections.crossAudit.decree441VerifyBadge')}
                                  </Badge>
                                  <p
                                    className="text-xs text-muted-foreground"
                                    data-testid="risk-control-decree441-no-auto-note"
                                  >
                                    {t('sections.crossAudit.decree441NoAutoApproveNote')}
                                  </p>
                                  <div className="pt-0.5">
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      aria-expanded={activeDecree441?.key === findingKey && activeDecree441Finding !== null}
                                      aria-controls={
                                        activeDecree441?.key === findingKey && activeDecree441Finding !== null
                                          ? decree441DrawerId
                                          : undefined
                                      }
                                      aria-label={t('sections.crossAudit.decree441InspectChecklistAria', {
                                        category:
                                          finding.code === 'cit_decree441_cash_payroll_review'
                                            ? t('decree441Drawer.categoryShortPayroll')
                                            : t('decree441Drawer.categoryShortPurchase'),
                                      })}
                                      className="h-auto min-h-11 pointer-coarse:min-h-11 max-w-full whitespace-normal py-2 text-left text-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                                      onClick={(event) => {
                                        if (isDecree441FindingCode(finding.code)) {
                                          handleOpenDecree441Checklist(findingKey, finding.code, event.currentTarget);
                                        }
                                      }}
                                      data-testid={`risk-control-decree441-checklist-btn-${finding.code}`}
                                    >
                                      {t('sections.crossAudit.decree441InspectChecklist')}
                                    </Button>
                                  </div>
                                </div>
                              ) : null}
                              {finding.legalRefId ? (
                                <div className="flex flex-wrap items-center gap-2">
                                  <LegalCitationBadge
                                    legalRefId={finding.legalRefId}
                                    asOfDate={findingAsOf}
                                    compact
                                    isOpen={activeCitation?.key === findingKey}
                                    drawerId={legalDrawerId}
                                    onOpen={(resolved, triggerEl) =>
                                      handleOpenCitation(findingKey, resolved, findingAsOf, triggerEl)
                                    }
                                    data-testid={`risk-control-finding-legal-badge-${finding.code}`}
                                  />
                                </div>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </Card>
      </div>

      <LegalArticleDrawer
        open={activeCitation !== null}
        onClose={() => setActiveCitation(null)}
        legalRefId={activeCitation?.legalRefId ?? null}
        asOfDate={activeCitation?.asOfDate ?? periodAsOfDate}
        drawerId={legalDrawerId}
        finalFocus={legalTriggerRef}
        onSelectCitation={(nextId) =>
          setActiveCitation((prev) => (prev ? { ...prev, legalRefId: nextId } : prev))
        }
        data-testid="risk-control-legal-drawer"
      />

      {isVnOrg ? (
        <Decree441ChecklistDialog
          open={activeDecree441Finding !== null}
          onClose={() => setActiveDecree441(null)}
          finding={activeDecree441Finding}
          candidates={decree441Candidates}
          truncated={decree441Truncated}
          period={decree441Period}
          slug={slug}
          drawerId={decree441DrawerId}
          finalFocus={decree441TriggerRef}
          onExportCsv={hasDecree441ReviewItems ? handleExportDecree441Csv : undefined}
          data-testid="risk-control-decree441-drawer"
        />
      ) : null}
    </PageCanvas>
  );
}

export function RiskControlPage() {
  const { slug } = useParams({ from: '/$slug/accounting/risk-control' });
  return <RiskControlView slug={slug} />;
}
