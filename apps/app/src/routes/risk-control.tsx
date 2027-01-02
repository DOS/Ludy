// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Risk Control & Internal Controls Hub (/$slug/accounting/risk-control, Wave 70a #8125;
// Audit A9 #8259; Wave 19-5 Global parity #12644):
// - Global packs (us_gaap, uk_gaap, ifrs_sme): fail-closed orgMatchesSlug guard skips VN-only
//   crossAudit/SupplierRisk/CIT/Missing-MST queries & panels and renders Internal Controls KPIs,
//   Duplicate Supplier Invoices, Stale Pending Proposals, live Unusual Posted Entries
//   (finance.unusual_entries.list) in bookCurrency, and formula-safe CSV export.
// - Vietnam packs: preserves 100% of 7-pair Tax Risk Cross-Audit, Decree 441, Supplier Risk,
//   CIT Expense Evidence, and dated 5M/20M VND Missing-MST controls plus formula-safe CSV export.
// Works 100% deterministically with AI off; optional Vy Drawer trigger only when AI is available.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND,
  RISK_CONTROL_LEGACY_HIGH_VALUE_THRESHOLD_VND,
  RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE,
  TAX_RISK_PAIR_KEY_VALUES,
  isGlobalPack,
  isInternationalRegime,
  vietnamMonth,
  type Decree441FindingCodeContract,
  type FinanceRiskControlSummary,
  type FinanceUnusualEntries,
  type RiskControlSeverity,
  type RiskControlStatus,
  type TaxRiskAuditOut,
  type TaxRiskFindingContract,
  type TaxRiskPairKeyContract,
  type TaxRiskSeverityContract,
  type UnusualEntryHit,
  type UnusualEntryRule,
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
import { VatCutFindingReview, isVatCutFindingCode } from '../components/finance/vat-cut-finding-review.tsx';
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
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { formatDecimal, formatMoney } from '../lib/format.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { closeMonths, defaultCloseMonth } from '../lib/month-close.ts';
import {
  buildRiskControlExceptionsCsv,
  countRiskControlCsvExceptions,
  downloadRiskControlCsv,
  riskControlExceptionsCsvFilename,
  type RiskControlCsvLabels,
} from '../lib/risk-control-csv.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../lib/stream-hook.ts';
import { accountText, detailKind } from '../lib/unusual-entries.ts';

const LINK_CLASS = 'inline-flex min-h-11 pointer-coarse:min-h-11 max-w-full items-center rounded-sm text-sm font-medium text-link whitespace-normal break-words hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';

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

function unusualRuleBadgeVariant(rule: UnusualEntryRule): 'destructive' | 'warning' {
  return rule === 'duplicate_invoice' || rule === 'control_manual' ? 'destructive' : 'warning';
}

function isMonthNotEndedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; data?: { code?: unknown }; message?: unknown };
  if (record.code === 'MONTH_NOT_ENDED' || record.data?.code === 'MONTH_NOT_ENDED') return true;
  if (typeof record.message === 'string' && record.message.includes('MONTH_NOT_ENDED')) return true;
  return false;
}

function formatUnusualEntryDetail(
  hit: UnusualEntryHit,
  t: ReturnType<typeof useTranslations<'riskControl'>>,
  locale: 'vi' | 'en',
  bookCurrency: string,
): string {
  const kind = detailKind(hit);
  switch (kind) {
    case 'duplicate':
      return t('global.unusualDetail.duplicate', {
        number: hit.invoiceNumber ?? '',
        date: hit.otherEntryDate ?? '',
      });
    case 'control':
      return t('global.unusualDetail.control', {
        account: hit.control ? t(`global.unusualControls.${hit.control}`) : accountText(hit),
      });
    case 'amount':
      return t('global.unusualDetail.amount', {
        groupAmount: formatMoney(hit.groupAmount ?? '0', locale, bookCurrency),
        usual: formatMoney(hit.usual ?? '0', locale, bookCurrency),
        ratio: formatDecimal(hit.ratio ?? '0', locale, 1),
        count: String(hit.historyCount ?? 0),
      });
    case 'newParty':
      return t('global.unusualDetail.newParty', { account: accountText(hit) });
    case 'newKind':
      return t('global.unusualDetail.newKind', { account: accountText(hit) });
    case 'weekend':
      return t('global.unusualDetail.weekend', { date: hit.entryDate });
    case 'holiday':
      return t('global.unusualDetail.holiday', { date: hit.entryDate });
  }
}

export function RiskControlView({ slug }: { slug: string }) {
  const t = useTranslations('riskControl');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const today = useMemo(() => new Date(), []);
  const currentCalendarMonth = useMemo(() => vietnamMonth(today), [today]);
  const [month, setMonth] = useState<string>(() => defaultCloseMonth(today));
  const months = useMemo(() => closeMonths(today), [today]);
  const entity = useChosenEntity();
  const contextCurrency = useOrgCurrency();
  const ai = useAiAvailability('finance');
  const gmName = useCoworkerNames().gm;
  const baseId = useId();
  const legalDrawerId = `risk-control-legal-drawer-${baseId}`;
  const decree441DrawerId = `risk-control-decree441-drawer-${baseId}`;
  const duplicatesHeadingId = `${baseId}-duplicates-heading`;
  const missingTaxCodeHeadingId = `${baseId}-missing-tax-code-heading`;
  const staleProposalsHeadingId = `${baseId}-stale-proposals-heading`;
  const unusualEntriesHeadingId = `${baseId}-unusual-entries-heading`;
  const legalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const decree441TriggerRef = useRef<HTMLButtonElement | null>(null);
  const [activeCitation, setActiveCitation] = useState<LegalCitationSelection | null>(null);
  const [activeDecree441, setActiveDecree441] = useState<{
    key: string;
    code: Decree441FindingCodeContract;
  } | null>(null);
  const [exportAnnouncement, setExportAnnouncement] = useState<string | null>(null);

  const [seenScope, setSeenScope] = useState(() => ({
    slug,
    legalEntityId: entity.legalEntityId,
  }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setMonth(defaultCloseMonth(today));
    setActiveCitation(null);
    setActiveDecree441(null);
    setExportAnnouncement(null);
  }

  useEffect(() => {
    legalTriggerRef.current = null;
    decree441TriggerRef.current = null;
  }, [slug, month, entity.legalEntityId]);

  useEffect(() => {
    if (exportAnnouncement === null) return;
    const timer = setTimeout(() => {
      setExportAnnouncement(null);
    }, 5_000);
    return () => clearTimeout(timer);
  }, [exportAnnouncement]);

  const handleMonthChange = (nextMonth: string) => {
    setMonth(nextMonth);
    setActiveCitation(null);
    setActiveDecree441(null);
    setExportAnnouncement(null);
  };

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
  // Fail-closed org slug guard: in live browser runtime require exact org.data.slug === slug;
  // permit legacy SSR test fixtures lacking org.get or org.slug only when typeof window === 'undefined'.
  const isServerRender = typeof window === 'undefined';
  const orgMismatchedSlug =
    !slug ||
    (orgQuery.data !== undefined &&
      (isServerRender
        ? orgQuery.data.slug !== undefined && orgQuery.data.slug !== slug
        : orgQuery.data.slug !== slug));
  const orgVerified = orgQuery.data !== undefined && !orgMismatchedSlug;
  const isGlobalOrg = orgVerified && isGlobalPack(orgQuery.data);
  const isVnOrgStrict = orgVerified && isVnOrgForDecree441(orgQuery.data);
  const bookCurrency =
    orgVerified && orgQuery.data?.baseCurrency
      ? normalizeOrgCurrency(orgQuery.data.baseCurrency)
      : contextCurrency;

  // finance.unusual_entries.list reviews ended calendar months only (Vietnam clock, matching closeMonths).
  const isMonthInProgress = month >= currentCalendarMonth;

  const summaryQuery = useQuery<FinanceRiskControlSummary>({
    ...orpc.financeRiskControl.summary.queryOptions({ input: queryInput }),
    enabled: entity.ready && orgVerified,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  // Skip VN-only 7-pair tax cross-audit RPC on Global orgs and before org.get verifies the active slug.
  const crossAuditQuery = useQuery<TaxRiskAuditOut>({
    ...orpc.financeMonthEnd.crossAudit.queryOptions({ input: queryInput }),
    enabled: entity.ready && orgVerified && isVnOrgStrict,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const unusualEntriesQuery = useQuery<FinanceUnusualEntries>({
    ...orpc.financeUnusualEntries.get.queryOptions({ input: queryInput }),
    enabled: entity.ready && orgVerified && isGlobalOrg && !isMonthInProgress,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  // Preserve SSR unit-test compatibility where summary/audit cache is pre-seeded without org.get while
  // failing closed in live browser runtime whenever org.get is pending or belongs to a different slug.
  const hasLegacySsrSeed =
    isServerRender &&
    Boolean(slug) &&
    orgQuery.data === undefined &&
    (summaryQuery.data !== undefined || crossAuditQuery.data !== undefined);
  const scopeReady = orgVerified || hasLegacySsrSeed;
  const isVnOrg = isVnOrgStrict || hasLegacySsrSeed;

  const summary = scopeReady ? summaryQuery.data : undefined;
  const audit = scopeReady && isVnOrg ? crossAuditQuery.data : undefined;
  const unusualClockInProgress =
    isMonthInProgress || (unusualEntriesQuery.isError && isMonthNotEndedError(unusualEntriesQuery.error));
  const unusualActive = scopeReady && isGlobalOrg && !unusualClockInProgress;
  const unusualEntries = unusualActive ? unusualEntriesQuery.data : undefined;
  const hasSummaryError = scopeReady && summaryQuery.isError;
  const hasAuditError = scopeReady && isVnOrg && crossAuditQuery.isError;
  const hasUnusualError = unusualActive && unusualEntriesQuery.isError;
  const isUnusualPending = unusualActive && unusualEntriesQuery.isPending && !unusualEntries;

  const decree441Findings = useMemo(() => {
    if (!isVnOrg || !audit || hasAuditError) return [];
    const fromPairs = audit.pairs.flatMap((pair) => pair.findings).filter((f) => isDecree441FindingCode(f.code));
    if (fromPairs.length > 0) return fromPairs;
    return audit.findings.filter((f) => isDecree441FindingCode(f.code));
  }, [isVnOrg, audit, hasAuditError]);

  const decree441Candidates = useMemo(
    () => (!isVnOrg || hasAuditError ? [] : (audit?.decree441Candidates ?? [])),
    [isVnOrg, audit, hasAuditError],
  );

  const hasDecree441ReviewItems =
    isVnOrg && (decree441Findings.length > 0 || decree441Candidates.length > 0);
  const decree441Truncated = Boolean(isVnOrg && !hasAuditError && audit?.decree441Truncated);
  const activeDecree441Finding = useMemo(
    () =>
      isVnOrg && activeDecree441
        ? (decree441Findings.find((f) => f.code === activeDecree441.code) ?? null)
        : null,
    [isVnOrg, activeDecree441, decree441Findings],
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
    summary?.highValueThresholdVnd && summary.highValueThresholdVnd !== '0'
      ? summary.highValueThresholdVnd
      : isLegacyPeriod
        ? RISK_CONTROL_LEGACY_HIGH_VALUE_THRESHOLD_VND
        : RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND;
  // Statutory Vietnam Decree 181/2025/ND-CP non-cash threshold is denominated in VND; never relabel as another currency.
  const formattedThreshold = formatMoney(activeThresholdVnd, locale, 'VND');

  const isAuditNoData = Boolean(
    isVnOrg && !hasAuditError && audit && (audit.hasData === false || audit.riskBand === 'no_data'),
  );
  const combinedHighCount =
    isVnOrg && !hasSummaryError && !hasAuditError && summary && audit
      ? summary.severityCounts.high + audit.counts.high
      : null;

  const unusualOpenShown = unusualEntries ? unusualEntries.hits.length : 0;
  const unusualOpenTotal = unusualEntries ? unusualEntries.hits.length + unusualEntries.moreHits : 0;
  const unusualTruncated = Boolean(unusualEntries && unusualEntries.moreHits > 0);
  const hasHighUnusualHit = Boolean(
    unusualEntries?.hits.some((h) => h.rule === 'duplicate_invoice' || h.rule === 'control_manual'),
  );
  const overallStatusPending = summaryQuery.isPending || isUnusualPending;
  const overallStatusError =
    hasSummaryError || (hasUnusualError && summary?.status !== 'critical');
  const effectiveOverallStatus: RiskControlStatus | null =
    !summary || overallStatusPending || overallStatusError
      ? null
      : isGlobalOrg
        ? summary.status === 'critical' || (unusualActive && hasHighUnusualHit)
          ? 'critical'
          : summary.status === 'attention' || (unusualActive && unusualOpenTotal > 0)
            ? 'attention'
            : 'clean'
        : summary.status;

  const isTruncatedForCsv = Boolean(
    summary?.truncated ||
      (unusualActive && unusualTruncated) ||
      (isGlobalOrg && unusualClockInProgress),
  );
  const csvExceptionCount = countRiskControlCsvExceptions({
    summary,
    unusualEntries: unusualActive ? unusualEntries : null,
    isGlobalPack: isGlobalOrg,
  });
  const csvDisabled =
    !scopeReady ||
    !summary ||
    hasSummaryError ||
    (unusualActive && (isUnusualPending || hasUnusualError || !unusualEntries)) ||
    (csvExceptionCount === 0 && !isTruncatedForCsv);

  const handleExportExceptionsCsv = () => {
    if (csvDisabled || !summary) return;
    const labels: RiskControlCsvLabels = {
      headers: {
        period: t('csv.headers.period'),
        category: t('csv.headers.category'),
        severity: t('csv.headers.severity'),
        reference: t('csv.headers.reference'),
        date: t('csv.headers.date'),
        counterparty: t('csv.headers.counterparty'),
        amount: t('csv.headers.amount'),
        currency: t('csv.headers.currency'),
        details: t('csv.headers.details'),
      },
      categories: {
        duplicateInvoice: t('csv.categories.duplicateInvoice'),
        missingTaxCode: t('csv.categories.missingTaxCode'),
        staleProposal: t('csv.categories.staleProposal'),
        unusualEntry: t('csv.categories.unusualEntry'),
        truncationNotice: t('csv.categories.truncationNotice'),
      },
      severities: {
        high: t('severity.high'),
        medium: t('severity.medium'),
        low: t('severity.low'),
      },
      unusualRules: {
        duplicate_invoice: t('global.unusualRules.duplicate_invoice'),
        control_manual: t('global.unusualRules.control_manual'),
        amount_outlier: t('global.unusualRules.amount_outlier'),
        new_account: t('global.unusualRules.new_account'),
        off_day: t('global.unusualRules.off_day'),
      },
      duplicateDetail: (count, hasMissingFx) =>
        hasMissingFx
          ? t('csv.duplicateDetailMissingFx', { count: String(count) })
          : t('csv.duplicateDetail', { count: String(count) }),
      missingTaxCodeDetail: ({ missingExchangeRate, bookEquivalent, bookCurrency: bCur, docCurrency }) =>
        missingExchangeRate
          ? t('csv.missingTaxCodeDetailMissingFx', { docCurrency, bookCurrency: bCur })
          : bookEquivalent !== null
            ? t('csv.missingTaxCodeDetailFxEquiv', { bookCurrency: bCur, amount: bookEquivalent })
            : t('csv.missingTaxCodeDetailSameCurrency'),
      staleProposalDetail: (ageDays) => t('csv.staleProposalDetail', { days: String(ageDays) }),
      unusualEntryDetail: (hit) => formatUnusualEntryDetail(hit, t, locale, bookCurrency),
      truncationInvoicesDetail: (scanned, total) =>
        t('csv.truncationInvoicesDetail', { scanned: String(scanned), total: String(total) }),
      truncationProposalsDetail: (scanned, total) =>
        t('csv.truncationProposalsDetail', { scanned: String(scanned), total: String(total) }),
      truncationUnusualDetail: (shown, total) =>
        t('csv.truncationUnusualDetail', { shown: String(shown), total: String(total) }),
      unusualMonthInProgressDetail: (periodMonth) =>
        t('csv.unusualMonthInProgressDetail', { month: periodMonth }),
    };

    const csv = buildRiskControlExceptionsCsv({
      summary,
      unusualEntries: unusualActive ? unusualEntries : null,
      unusualEntriesMonthInProgress: isGlobalOrg && unusualClockInProgress,
      bookCurrency,
      isGlobalPack: isGlobalOrg,
      labels,
    });
    const filename = riskControlExceptionsCsvFilename({
      orgSlug: slug,
      month: effectiveMonth,
      isGlobalPack: isGlobalOrg,
      partial: isTruncatedForCsv,
    });
    if (downloadRiskControlCsv(filename, csv)) {
      setExportAnnouncement(
        isTruncatedForCsv
          ? t('csv.exportedPartialStatus', { count: String(csvExceptionCount), month: effectiveMonth })
          : t('csv.exportedStatus', { count: String(csvExceptionCount), month: effectiveMonth }),
      );
    }
  };

  const openVyDrawer = () => {
    dispatchOpenVyDrawer({
      prompt: isGlobalOrg
        ? t('global.askVyPrompt', { month: effectiveMonth })
        : t('askVyPrompt', { month: effectiveMonth }),
    });
  };

  const pageTitle = isGlobalOrg ? t('global.title') : t('title');
  const pageSubtitle = !scopeReady
    ? t('global.loadingSubtitle')
    : isGlobalOrg
      ? t('global.subtitle')
      : t('subtitle');

  const csvButtonText = isTruncatedForCsv ? t('csv.exportPartialButton') : t('csv.exportButton');
  const csvButtonAria = isTruncatedForCsv
    ? t('csv.exportPartialButtonAria', { month: effectiveMonth, count: String(csvExceptionCount) })
    : t('csv.exportButtonAria', { month: effectiveMonth, count: String(csvExceptionCount) });

  const unusualRegimeLabel =
    unusualEntries && isInternationalRegime(unusualEntries.regime)
      ? ACCOUNTING_STANDARD_META[unusualEntries.regime].shortLabel
      : null;

  if (orgQuery.isError && !orgQuery.data) {
    return (
      <PageCanvas>
        <PageHeader title={t('title')} subtitle={t('global.loadingSubtitle')} />
        <LoadError
          error={orgQuery.error}
          refetch={() => void orgQuery.refetch()}
          isFetching={orgQuery.isFetching}
        />
      </PageCanvas>
    );
  }

  return (
    <PageCanvas>
      <PageHeader
        title={pageTitle}
        subtitle={pageSubtitle}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label={t('periodLabel')}
              value={month}
              disabled={!scopeReady}
              onChange={(event) => handleMonthChange(event.target.value)}
              className="min-h-11 pointer-coarse:min-h-11"
              data-testid="risk-control-period-select"
            >
              {months.map((m) => (
                <NativeSelectOption key={m} value={m}>
                  {m}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              type="button"
              variant="outline"
              disabled={csvDisabled}
              aria-label={csvButtonAria}
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={handleExportExceptionsCsv}
              data-testid="risk-control-export-csv"
            >
              {csvButtonText}
            </Button>
            {scopeReady && ai.status === 'ready' ? (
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
        {scopeReady && !overallStatusPending && effectiveOverallStatus
          ? isAuditNoData && effectiveOverallStatus === 'clean'
            ? t('riskBand.no_data')
            : t(`status.${effectiveOverallStatus}`)
          : ''}
      </p>
      <p className="sr-only" role="status" aria-live="polite" data-testid="risk-control-export-status">
        {exportAnnouncement ?? ''}
      </p>

      {!scopeReady ? (
        <div
          aria-busy="true"
          className="accounting-shimmer space-y-4"
          data-testid="risk-control-scope-loading"
        >
          <StatStrip columns={4} className="accounting-entry-reveal mb-4" data-testid="risk-control-stat-strip">
            <StatCard label={t('kpi.overallStatus')} value="..." />
            <StatCard label={t('global.kpi.duplicateInvoices')} value="..." />
            <StatCard label={t('global.kpi.unusualEntries')} value="..." />
            <StatCard label={t('kpi.staleProposals')} value="..." />
          </StatStrip>
          <CardSkeleton className="min-h-[140px]" />
          <CardSkeleton className="min-h-[140px]" />
        </div>
      ) : (
        <>
          <StatStrip columns={4} className="accounting-entry-reveal mb-4" data-testid="risk-control-stat-strip">
            <StatCard
              label={t('kpi.overallStatus')}
              value={
                overallStatusError ? (
                  <Badge variant="destructive" className="accounting-status-badge">{t('kpi.errorValue')}</Badge>
                ) : overallStatusPending ? (
                  '...'
                ) : isAuditNoData && effectiveOverallStatus === 'clean' ? (
                  <Badge variant="secondary" className="accounting-status-badge" data-testid="risk-control-overall-no-data">
                    {t('riskBand.no_data')}
                  </Badge>
                ) : effectiveOverallStatus ? (
                  <Badge variant={statusBadgeVariant(effectiveOverallStatus)} className="accounting-status-badge">
                    {t(`status.${effectiveOverallStatus}`)}
                  </Badge>
                ) : (
                  t('kpi.errorValue')
                )
              }
            />
            {isGlobalOrg ? (
              <>
                <StatCard
                  label={t('global.kpi.duplicateInvoices')}
                  value={
                    hasSummaryError
                      ? t('kpi.errorValue')
                      : summaryQuery.isPending
                        ? '...'
                        : summary
                          ? String(summary.duplicateInvoices.length)
                          : t('kpi.errorValue')
                  }
                />
                <StatCard
                  label={t('global.kpi.unusualEntries')}
                  value={
                    unusualClockInProgress
                      ? t('global.kpi.pendingMonthEnd')
                      : hasUnusualError
                        ? t('kpi.errorValue')
                        : isUnusualPending
                          ? '...'
                          : unusualEntries
                            ? unusualTruncated
                              ? `${unusualOpenShown}/${unusualOpenTotal}`
                              : String(unusualOpenShown)
                            : t('kpi.errorValue')
                  }
                />
              </>
            ) : (
              <>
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
                      audit.hasData === false || audit.riskBand === 'no_data' ? (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <span className="font-mono tabular-nums text-muted-foreground">
                            {t('kpi.scoreOutOf100', { score: '--' })}
                          </span>
                          <Badge className="accounting-status-badge" variant="secondary">
                            {t('riskBand.no_data')}
                          </Badge>
                        </span>
                      ) : (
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
                      )
                    ) : (
                      t('kpi.errorValue')
                    )
                  }
                />
              </>
            )}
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
            {/* Section 0 (VN only): Wave 7A Supplier Risk & 5M Split-Invoice Scanner */}
            {isVnOrg ? (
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
            ) : null}

            {/* Section 0B (VN only): Wave 8A-2 Per-Invoice CIT Deductible Expense Evidence Checklist */}
            {isVnOrg ? (
              <CitExpenseEvidencePanel
                slug={slug}
                month={month}
                legalEntityId={entity.legalEntityId}
                ready={entity.ready}
                activeCitationKey={activeCitation?.key ?? null}
                drawerId={legalDrawerId}
                onOpenCitation={handleOpenCitation}
              />
            ) : null}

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

        {/* Section 2 (VN only): High-value purchases missing tax code (MST) */}
        {isVnOrg ? (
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
        ) : null}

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

        {/* Section 4 (Global): Live Unusual Posted Entries */}
        {isGlobalOrg ? (
          <Card className="p-4" data-testid="risk-control-unusual-entries-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id={unusualEntriesHeadingId} className="text-base font-semibold text-foreground">
                    {t('global.sections.unusualEntries.title')}
                  </h2>
                  {unusualRegimeLabel ? (
                    <Badge variant="secondary" data-testid="risk-control-unusual-regime-badge">
                      {unusualRegimeLabel}
                    </Badge>
                  ) : null}
                  {unusualClockInProgress ? (
                    <Badge variant="secondary" data-testid="risk-control-unusual-in-progress-badge">
                      {t('global.sections.unusualEntries.monthInProgressBadge')}
                    </Badge>
                  ) : !hasUnusualError && unusualEntries ? (
                    <Badge
                      variant={
                        unusualOpenTotal > 0 ? 'warning' : 'success'
                      }
                    >
                      {unusualTruncated
                        ? `${unusualOpenShown}/${unusualOpenTotal}`
                        : t('sections.countBadge', { count: String(unusualOpenShown) })}
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {t('global.sections.unusualEntries.description', { currency: bookCurrency })}
                </p>
                {!unusualClockInProgress && !hasUnusualError && unusualEntries && unusualTruncated ? (
                  <p
                    className="mt-1 text-xs text-warning"
                    role="status"
                    aria-live="polite"
                    data-testid="risk-control-unusual-truncated-note"
                  >
                    {t('global.sections.unusualEntries.moreNote', {
                      shown: String(unusualOpenShown),
                      total: String(unusualOpenTotal),
                      more: String(unusualEntries.moreHits),
                    })}
                  </p>
                ) : null}
              </div>
              <Link
                to="/$slug/journal"
                params={{ slug }}
                className={LINK_CLASS}
                data-testid="risk-control-link-journal"
              >
                {t('global.actions.openJournal')}
              </Link>
            </div>
            {unusualClockInProgress ? (
              <Empty
                title={t('global.sections.unusualEntries.monthInProgressTitle')}
                hint={t('global.sections.unusualEntries.monthInProgressBody', { month })}
              />
            ) : hasUnusualError ? (
              <LoadError
                error={unusualEntriesQuery.error}
                refetch={() => void unusualEntriesQuery.refetch()}
                isFetching={unusualEntriesQuery.isFetching}
              />
            ) : isUnusualPending ? (
              <div className="accounting-shimmer">
                <TableSkeleton columns={6} rows={2} />
              </div>
            ) : unusualEntries ? (
              unusualEntries.empty ? (
                <Empty
                  title={t('global.sections.unusualEntries.emptyBooksTitle')}
                  hint={t('global.sections.unusualEntries.emptyBooksBody')}
                />
              ) : unusualEntries.hits.length === 0 ? (
                <Empty
                  title={t('global.sections.unusualEntries.emptyTitle')}
                  hint={t('global.sections.unusualEntries.emptyBody')}
                />
              ) : (
                <div className="accounting-table-region">
                  <Table
                    container={{
                      tabIndex: 0,
                      role: 'region',
                      'aria-labelledby': unusualEntriesHeadingId,
                      className: 'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                    }}
                    data-testid="risk-control-unusual-entries-table"
                  >
                    <TableCaption className="sr-only">{t('global.sections.unusualEntries.title')}</TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('global.table.rule')}</TableHead>
                        <TableHead>{t('global.table.entryDate')}</TableHead>
                        <TableHead>{t('global.table.accountOrParty')}</TableHead>
                        <TableHead>{t('global.table.detail')}</TableHead>
                        <TableHead className="text-right">{t('table.totalAmount')}</TableHead>
                        <TableHead>{t('global.table.action')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {unusualEntries.hits.map((hit) => {
                        const ruleLabel = t(`global.unusualRules.${hit.rule}`);
                        const acct = accountText(hit);
                        const secondary = hit.partyName ?? hit.description ?? '';
                        return (
                          <TableRow key={`${hit.rule}:${hit.entryId}`} data-testid={`risk-control-unusual-row-${hit.rule}-${hit.entryId}`}>
                            <TableCell>
                              <Badge variant={unusualRuleBadgeVariant(hit.rule)} className={WRAP_BADGE_CLASS}>
                                {ruleLabel}
                              </Badge>
                            </TableCell>
                            <TableCell className="whitespace-nowrap">{hit.entryDate}</TableCell>
                            <TableCell>
                              <div className="font-medium text-foreground">{acct || secondary || ruleLabel}</div>
                              {acct && secondary ? (
                                <div className="text-xs text-muted-foreground">{secondary}</div>
                              ) : null}
                            </TableCell>
                            <TableCell className="text-sm text-foreground">
                              {formatUnusualEntryDetail(hit, t, locale, bookCurrency)}
                            </TableCell>
                            <TableCell className="text-right">
                              <MoneyText>{formatMoney(hit.amount, locale, bookCurrency)}</MoneyText>
                            </TableCell>
                            <TableCell>
                              <Link
                                to="/$slug/journal"
                                params={{ slug }}
                                search={{ from: hit.entryDate, to: hit.entryDate }}
                                hash={`entry-${hit.entryId}`}
                                aria-label={t('global.actions.inspectEntryAria', {
                                  rule: ruleLabel,
                                  date: hit.entryDate,
                                })}
                                className={LINK_CLASS}
                                data-testid={`risk-control-unusual-link-${hit.rule}-${hit.entryId}`}
                              >
                                {t('global.actions.inspectEntry')}
                              </Link>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )
            ) : null}
            {!hasUnusualError && unusualEntries && unusualEntries.reviewed > 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('global.sections.unusualEntries.reviewedNote', { count: String(unusualEntries.reviewed) })}
              </p>
            ) : null}
          </Card>
        ) : null}

        {/* Section 4 (VN only): 7-pair Tax Risk Cross-Audit */}
        {isVnOrg ? (
        <Card className="accounting-below-fold p-4" data-testid="risk-control-cross-audit-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">{t('sections.crossAudit.title')}</h2>
                {!hasAuditError && audit ? (
                  audit.hasData === false || audit.riskBand === 'no_data' ? (
                    <Badge variant="secondary" className="text-muted-foreground">
                      {t('kpi.scoreOutOf100', { score: '--' })}
                    </Badge>
                  ) : (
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
                  )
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
          ) : !hasAuditError && audit && (audit.hasData === false || audit.riskBand === 'no_data') ? (
            <div
              className="space-y-4 rounded-lg border border-border bg-muted/30 p-5"
              data-testid="risk-control-cross-audit-no-data"
            >
              <Empty
                title={t('sections.crossAudit.noDataTitle')}
                hint={t('sections.crossAudit.noDataBody')}
              />
              <div className="flex flex-wrap justify-center gap-2">
                <Link
                  to="/$slug/inbox"
                  params={{ slug }}
                  data-testid="risk-control-cta-inbox"
                  className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {t('sections.crossAudit.onboarding.inbox')}
                </Link>
                <Link
                  to="/$slug/bank"
                  params={{ slug }}
                  search={{ month }}
                  data-testid="risk-control-cta-bank"
                  className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {t('sections.crossAudit.onboarding.bank')}
                </Link>
                <Link
                  to="/$slug/portal-invoices"
                  params={{ slug }}
                  search={{ period: month }}
                  data-testid="risk-control-cta-portal-invoices"
                  className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {t('sections.crossAudit.onboarding.portalInvoices')}
                </Link>
              </div>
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
                              {isVnOrg && isVatCutFindingCode(finding.code) ? (
                                <VatCutFindingReview
                                  code={finding.code}
                                  count={finding.count}
                                  transition={audit.vatCutTransition}
                                  slug={slug}
                                  bookCurrency={bookCurrency}
                                />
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
        ) : null}
      </div>

      {isVnOrg ? (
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
      ) : null}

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
        </>
      )}
    </PageCanvas>
  );
}

export function RiskControlPage() {
  const { slug } = useParams({ from: '/$slug/accounting/risk-control' });
  return <RiskControlView slug={slug} />;
}
