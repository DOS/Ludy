// SPDX-License-Identifier: AGPL-3.0-only
// Unified Month-End Close Hub (Wave 64c, Refs #7891):
// Period selector, KPI StatStrip, non-collapsible Hard Blocker strip, Ly executive brief
// (with deterministic AI-off fallback), 4-step keyboard-navigable workbench (Checklist,
// 7-Pair Tax Risk Cross-Audit, Managerial P&L, and append-only Tax Filing Receipt Archive).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { Fragment, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  TAX_FILING_RETURN_KIND_VALUES,
  TAX_RISK_EXPLANATION_DISPOSITION_VALUES,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type Decree441FindingCodeContract,
  type FinanceMonthEndSummaryOut,
  type InternationalAccountingRegime,
  type ManagerialPnlChannelRow,
  type ManagerialPnlCustomerRow,
  type ManagerialPnlOut,
  type ManagerialPnlSkuRow,
  type MonthClose,
  type MonthCloseItem,
  type TaxFilingLifecycleState,
  type TaxFilingReceiptListOut,
  type TaxFilingReceiptParseOut,
  type TaxRiskAuditOut,
  type TaxRiskBandContract,
  type TaxRiskExplanationDispositionContract,
  type TaxRiskExplanationDraftOut,
  type TaxRiskExplanationHistoryItemContract,
  type TaxRiskFindingContract,
  type TaxRiskPairKeyContract,
  type TaxRiskPairSummaryContract,
  type TaxRiskSeverityContract,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Stepper, type StepperStep } from '@ludy/ui/components/stepper';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { CarryForwardPanel } from '../components/carry-forward-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CAPITALIZATION_GUARD_ANCHOR_ID } from '../components/finance/capitalization-guard-panel.tsx';
import { VatCutFindingReview, isVatCutFindingCode } from '../components/finance/vat-cut-finding-review.tsx';
import {
  Decree441ChecklistDialog,
  downloadDecree441ReviewCsv,
  isDecree441FindingCode,
} from '../components/finance/decree-441-checklist-dialog.tsx';
import { ChecklistInfoPopover } from '../components/finance/checklist-info-popover.tsx';
import { PartnerDiscoveryBanner } from '../components/finance/partner-discovery-banner.tsx';
import { ExternalAccountantReviewHub } from '../components/finance/external-accountant-review-hub.tsx';
import { TbSupportingDossierPanel } from '../components/finance/tb-supporting-dossier-panel.tsx';
import { OwnerTaxBriefCard } from '../components/owner-tax-brief-card.tsx';
import { ClosingDossierPdfCard } from '../components/finance/closing-dossier-pdf-card.tsx';
import { CloseSummaryDraftCard } from '../components/finance/close-summary-draft-card.tsx';
import { PeriodicOpsPanel } from '../components/periodic-ops-panel.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  GntReceiptAutoPrefill,
  buildGntPrefillPatch,
  isValidTaxFilingPeriodClient,
  resetUnmodifiedGntField,
} from '../components/tax-receipt-gnt-prefill.tsx';
import { WormVerifierPanel } from '../components/worm-verifier-panel.tsx';
import {
  CardSkeleton,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  RowsSkeleton,
  TableSkeleton,
} from '../components/ui.tsx';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { apiFetch, client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { syncTabToUrl } from '../lib/finance-nav-prefs.ts';
import { formatMoney } from '../lib/format.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import {
  COUNTED_ITEMS,
  closeMonths,
  defaultCloseMonth,
  filterMonthCloseItems,
  monthClosePhaseStates,
  orderItems,
} from '../lib/month-close.ts';
import {
  MANAGERIAL_PNL_DIMENSIONS,
  MANAGERIAL_PNL_SORT_KEYS,
  MONTH_END_HUB_TABS,
  buildDeterministicMonthEndActions,
  computeFileSha256Hex,
  decodeBase64ToBlob,
  filterManagerialPnlRows,
  isAuditDecree441Truncated,
  pairTotalDiffAmount,
  resolveMonthEndHubMonth,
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
import { canEnterVoucher } from '../lib/vouchers.ts';

type TaxFilingReturnKind = (typeof TAX_FILING_RETURN_KIND_VALUES)[number];

const LINK_CLASS = 'inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function riskBandVariant(band: TaxRiskBandContract): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (band === 'no_data') return 'secondary';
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
        <Link to="/$slug/portal-invoices" params={params} search={{ period: month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'vat_ledger':
    case 'file_vat_return':
      return (
        <Link to="/$slug/vat" params={params} search={{ period: month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'bank_cash_arap':
      return (
        <Link to="/$slug/bank" params={params} search={{ month }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'payroll_ledger':
      return (
        <Link to="/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'stock_ledger':
      return (
        <Link to="/$slug/stock" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'cash_threshold_unusual':
      return (
        <Link to="/$slug/vouchers" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'cit_deductibility_provisional':
      return (
        <Link to="/$slug/accounting" params={params} className={LINK_CLASS} data-testid={testId}>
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
        <Link to="/$slug/accounting/month-end" params={params} hash="receipts" className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
    case 'lock_period':
      return (
        <Link to="/$slug/ledger" params={params} className={LINK_CLASS} data-testid={testId}>
          {children}
        </Link>
      );
  }
}

function ChecklistItemLink({ item, month, slug, children }: { item: MonthCloseItem; month: string; slug: string; children: ReactNode }) {
  const params = { slug };
  switch (item.key) {
    case 'proposals':
      return <Link to="/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS}>{children}</Link>;
    case 'invoices':
      return (
        <Link
          to="/$slug/portal-invoices"
          params={params}
          search={item.period ? { period: item.period, ...(item.direction === 'sale' ? { direction: 'sale' as const } : {}) } : {}}
          className={LINK_CLASS}
        >
          {children}
        </Link>
      );
    case 'bank':
      return <Link to="/$slug/bank" params={params} search={{ month }} className={LINK_CLASS}>{children}</Link>;
    case 'cash':
      return <Link to="/$slug/vouchers" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'advances':
      return <Link to="/$slug/accounting" params={params} search={{ tab: 'books' }} hash="overview-staff-advances" className={LINK_CLASS}>{children}</Link>;
    case 'marketplace':
      return <Link to="/$slug/marketplace" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'stock':
      return <Link to="/$slug/stock" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'vat':
      return <Link to="/$slug/vat" params={params} search={item.period ? { period: item.period } : {}} className={LINK_CLASS}>{children}</Link>;
    case 'depreciation':
    case 'opening_depreciation':
      return <Link to="/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'lock':
      return <Link to="/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
  }
}

const KNOWN_FINDING_CODES = new Set([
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

export function TaxRiskExplanationBadge({ finding }: { finding: TaxRiskFindingContract }) {
  const t = useTranslations('financeMonthEndHub.crossAudit.explanation');
  const state = finding.explanationState ?? 'unexplained';
  if (state === 'explained') {
    return (
      <Badge variant="success" className="accounting-status-badge" data-testid={`finding-explanation-badge-${finding.code}`} data-explanation-state="explained">
        {t('badgeExplained', { version: String(finding.latestVersion ?? 1) })}
      </Badge>
    );
  }
  if (state === 'reopened') {
    return (
      <Badge variant="warning" className="accounting-status-badge" data-testid={`finding-explanation-badge-${finding.code}`} data-explanation-state="reopened">
        {t('badgeReopened')}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="accounting-status-badge" data-testid={`finding-explanation-badge-${finding.code}`} data-explanation-state="unexplained">
      {t('badgeUnexplained')}
    </Badge>
  );
}

export function TaxRiskExplanationDrawerContent({
  finding,
  month,
  legalEntityId,
  canWrite = false,
  orgLoaded = false,
  historyItems,
  historyLoading,
  draftResult,
  draftPending,
  draftError,
  disposition,
  explanation,
  attachmentInputKey = 0,
  attachmentName,
  attachmentUploading,
  attachmentError,
  savePending,
  saveError,
  savedVersion,
  onRequestDraft,
  onDispositionChange,
  onExplanationChange,
  onAttachmentSelect,
  onAttachmentClear,
  onSubmit,
}: {
  finding: TaxRiskFindingContract;
  month: string;
  legalEntityId?: string | undefined;
  canWrite?: boolean | undefined;
  orgLoaded?: boolean | undefined;
  historyItems: readonly TaxRiskExplanationHistoryItemContract[];
  historyLoading: boolean;
  draftResult: TaxRiskExplanationDraftOut | null;
  draftPending: boolean;
  draftError: string | null;
  disposition: TaxRiskExplanationDispositionContract;
  explanation: string;
  attachmentInputKey?: number | undefined;
  attachmentName: string | null;
  attachmentUploading: boolean;
  attachmentError: string | null;
  savePending: boolean;
  saveError: string | null;
  savedVersion: number | null;
  onRequestDraft: () => void;
  onDispositionChange: (next: TaxRiskExplanationDispositionContract) => void;
  onExplanationChange: (next: string) => void;
  onAttachmentSelect: (file: File | null) => void;
  onAttachmentClear: () => void;
  onSubmit: (event: FormEvent) => void;
}) {
  const t = useTranslations('financeMonthEndHub.crossAudit');
  const te = useTranslations('financeMonthEndHub.crossAudit.explanation');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const bookCurrency = useOrgCurrency();
  const isReopened = finding.explanationState === 'reopened';
  const prevSnap = finding.previousSnapshot ?? null;
  const currSnap = finding.currentSnapshot ?? {
    code: finding.code,
    count: finding.count,
    amount: finding.amount,
    metrics: {},
  };

  return (
    <div className="space-y-4" data-testid="tax-risk-explanation-drawer-body" data-period={month} data-entity={legalEntityId ?? ''}>
      <div className="rounded-lg border border-border bg-muted/30 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={severityVariant(finding.severity)}>
            {finding.severity === 'high'
              ? t('severityHigh')
              : finding.severity === 'medium'
                ? t('severityMedium')
                : t('severityLow')}
          </Badge>
          <TaxRiskExplanationBadge finding={finding} />
          {finding.amount !== null && (
            <MoneyText className="ml-auto text-sm font-semibold text-foreground">
              {formatMoney(finding.amount, locale, bookCurrency)}
            </MoneyText>
          )}
        </div>
        <p className="mt-2 text-sm font-medium text-foreground">
          <FindingLabel finding={finding} />
        </p>
      </div>

      {isReopened && (
        <div
          className="accounting-panel-reveal rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
          role="status"
          aria-live="polite"
          data-testid="explanation-reopened-banner"
        >
          <p className="font-medium text-warning">{te('reopenedBanner')}</p>
          {prevSnap && (
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="explanation-snapshot-diff">
              <div className="rounded-md border border-border bg-background/80 p-2">
                <span className="block text-muted-foreground">
                  {te('snapshotPrevious', { version: String(finding.latestVersion ?? 1) })}
                </span>
                <span className="mt-0.5 block font-mono font-medium tabular-nums">
                  {prevSnap.amount !== null ? formatMoney(prevSnap.amount, locale, bookCurrency) : te('snapshotCount', { count: String(prevSnap.count) })}
                </span>
              </div>
              <div className="rounded-md border border-warning/40 bg-background p-2">
                <span className="block text-muted-foreground">{te('snapshotCurrent')}</span>
                <span className="mt-0.5 block font-mono font-semibold text-warning tabular-nums">
                  {currSnap.amount !== null ? formatMoney(currSnap.amount, locale, bookCurrency) : te('snapshotCount', { count: String(currSnap.count) })}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {canWrite ? (
        <>
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 w-full justify-center"
              disabled={draftPending}
              loading={draftPending}
              onClick={onRequestDraft}
              data-testid="explanation-ly-draft-btn"
            >
              {draftPending ? te('lyLoading') : te('lyButton')}
            </Button>
            {draftError && <ErrorText>{draftError}</ErrorText>}
            {draftResult && (
              <ProposalSurface
                as="section"
                proposed={draftResult.ai === 'used' && !draftResult.fallback}
                data-testid="explanation-ly-surface"
                data-ai-mode={draftResult.ai === 'used' && !draftResult.fallback ? 'ai' : 'fallback'}
              >
                <CoworkerAttribution
                  coworker="finance"
                  title={te('lyTitle')}
                  titleAs="h3"
                  badgeLabel={draftResult.ai === 'used' && !draftResult.fallback ? te('lyAiBadge') : te('lyFallbackBadge')}
                  badgeVariant={draftResult.ai === 'used' && !draftResult.fallback ? 'proposal' : 'secondary'}
                  source={draftResult.ai === 'used' && !draftResult.fallback ? te('lyAiSource') : te('lyFallbackSource')}
                  tag={draftResult.ai === 'used' && !draftResult.fallback ? 'ai' : 'rule'}
                />
                <div className="mt-2.5 border-t border-border/70 pt-2">
                  <p className="text-xs font-medium text-muted-foreground">{te('lyChecklistTitle')}</p>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground" data-testid="explanation-ly-checklist">
                    {draftResult.checklist.map((item, idx) => (
                      <li key={`${idx}-${item}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              </ProposalSurface>
            )}
          </div>

          <form onSubmit={onSubmit} className="space-y-3" data-testid="explanation-record-form">
            <div className="space-y-1">
              <Label htmlFor="tax-risk-disposition">{te('dispositionLabel')}</Label>
              <NativeSelect
                id="tax-risk-disposition"
                value={disposition}
                onChange={(e) => onDispositionChange(e.target.value as TaxRiskExplanationDispositionContract)}
                className="w-full [&_select]:min-h-11"
                data-testid="explanation-disposition-select"
              >
                {TAX_RISK_EXPLANATION_DISPOSITION_VALUES.map((val) => (
                  <NativeSelectOption key={val} value={val}>
                    {te(`dispositions.${val}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="tax-risk-explanation-text">{te('textareaLabel')}</Label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {te('charCount', { count: String(explanation.length) })}
                </span>
              </div>
              <Textarea
                id="tax-risk-explanation-text"
                value={explanation}
                onChange={(e) => onExplanationChange(e.target.value)}
                placeholder={te('textareaPlaceholder')}
                maxLength={2000}
                rows={5}
                className="min-h-28"
                required
                data-testid="explanation-textarea"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="tax-risk-attachment-input">{te('attachmentLabel')}</Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  key={attachmentInputKey}
                  id="tax-risk-attachment-input"
                  type="file"
                  accept=".pdf,.xml,.png,.jpg,.jpeg,application/pdf,application/xml,text/xml,image/*"
                  disabled={attachmentUploading}
                  onChange={(e) => onAttachmentSelect(e.target.files?.[0] ?? null)}
                  className="min-h-11 flex-1"
                  data-testid="explanation-attachment-input"
                />
                {attachmentName && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    onClick={onAttachmentClear}
                    data-testid="explanation-attachment-clear"
                  >
                    {te('attachmentClear')}
                  </Button>
                )}
              </div>
              {attachmentUploading && <p className="text-xs text-muted-foreground">{te('attachmentUploading')}</p>}
              {attachmentName && !attachmentUploading && (
                <p className="text-xs text-success" data-testid="explanation-attachment-name">
                  {te('attachmentAttached', { name: attachmentName })}
                </p>
              )}
              {attachmentError && <ErrorText>{attachmentError}</ErrorText>}
            </div>

            {saveError && <ErrorText>{saveError}</ErrorText>}
            {savedVersion !== null && (
              <p className="text-xs text-success" role="status" aria-live="polite" data-testid="explanation-save-success">
                {te('saveSuccess', { version: String(savedVersion) })}
              </p>
            )}

            <Button
              type="submit"
              className="min-h-11 w-full sm:w-auto"
              disabled={savePending || attachmentUploading || explanation.trim().length === 0}
              loading={savePending}
              data-testid="explanation-save-btn"
            >
              {savePending ? te('savingButton') : te('saveButton')}
            </Button>
          </form>
        </>
      ) : orgLoaded ? (
        <p
          className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
          role="status"
          aria-live="polite"
          data-testid="explanation-readonly-notice"
        >
          {te('readOnlyHint')}
        </p>
      ) : null}

      <div className="border-t border-border pt-3">
        <h3 className="text-xs font-semibold text-muted-foreground">
          {te('historyTitle')}
        </h3>
        {historyLoading && <p className="mt-2 text-xs text-muted-foreground">{te('historyLoading')}</p>}
        {!historyLoading && historyItems.length === 0 && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="explanation-history-empty">
            {te('historyEmpty')}
          </p>
        )}
        {!historyLoading && historyItems.length > 0 && (
          <ol className="mt-2 space-y-2" data-testid="explanation-history-timeline">
            {historyItems.map((item) => (
              <li
                key={item.id}
                className="rounded-lg border border-border bg-muted/20 p-3 text-xs"
                data-testid={`explanation-history-v${item.version}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="secondary">{te('historyVersion', { version: String(item.version) })}</Badge>
                    <Badge variant="outline">{te(`dispositions.${item.disposition}`)}</Badge>
                    {item.attachmentFileId && <Badge variant="outline">{te('historyHasAttachment')}</Badge>}
                  </div>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {item.createdAt.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                <p className="mt-1.5 whitespace-pre-wrap text-sm text-foreground">{item.explanation}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                  {item.recordedByName && <span>{te('historyBy', { name: item.recordedByName })}</span>}
                  {item.evidenceSnapshot.amount !== null ? (
                    <span className="font-mono tabular-nums">
                      {te('historySnapshotAmount', { amount: formatMoney(item.evidenceSnapshot.amount, locale, bookCurrency) })}
                    </span>
                  ) : (
                    <span className="font-mono tabular-nums">
                      {te('historySnapshotCount', { count: String(item.evidenceSnapshot.count) })}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

function TaxRiskExplanationDrawer({
  finding,
  month,
  legalEntityId,
  canWrite,
  orgLoaded,
  onClose,
}: {
  finding: TaxRiskFindingContract | null;
  month: string;
  legalEntityId?: string | undefined;
  canWrite: boolean;
  orgLoaded: boolean;
  onClose: () => void;
}) {
  const te = useTranslations('financeMonthEndHub.crossAudit.explanation');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const findingKey = finding ? (finding.findingKey ?? `${finding.pair}:${finding.code}`) : '';

  const [disposition, setDisposition] = useState<TaxRiskExplanationDispositionContract>('explained');
  const [explanation, setExplanation] = useState('');
  const [attachmentFileId, setAttachmentFileId] = useState<string | null>(null);
  const [attachmentName, setAttachmentName] = useState<string | null>(null);
  const [attachmentInputKey, setAttachmentInputKey] = useState(0);
  const [attachmentUploading, setAttachmentUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [draftResult, setDraftResult] = useState<TaxRiskExplanationDraftOut | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [savedVersion, setSavedVersion] = useState<number | null>(null);

  const historyQuery = useQuery({
    ...orpc.financeMonthEnd.taxRiskExplanationHistory.queryOptions({
      input: {
        period: month,
        ...(legalEntityId ? { legalEntityId } : {}),
        findingKey,
      },
    }),
    enabled: finding !== null && findingKey.length > 0,
  });

  const draftMutation = useMutation({
    mutationFn: () =>
      client.financeMonthEnd.draftExplanation({
        period: month,
        ...(legalEntityId ? { legalEntityId } : {}),
        findingKey,
        lang: locale,
      }),
    onSuccess: (res) => {
      setDraftResult(res);
      setDraftError(null);
      setExplanation(res.draft);
    },
    onError: (err) => {
      setDraftError(errorMessage(err));
    },
  });

  const recordMutation = useMutation({
    mutationFn: () =>
      client.financeMonthEnd.recordTaxRiskExplanation({
        period: month,
        ...(legalEntityId ? { legalEntityId } : {}),
        findingKey,
        disposition,
        explanation: explanation.trim(),
        ...(attachmentFileId ? { attachmentFileId } : {}),
      }),
    onSuccess: (res) => {
      setSavedVersion(res.version);
      setExplanation('');
      setAttachmentFileId(null);
      setAttachmentName(null);
      setAttachmentInputKey((k) => k + 1);
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.crossAudit.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxRiskExplanationHistory.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.tbSupportingRollForward.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxAuditDossierPreview.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeClosingDossier.preview.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeCloseIntelligence.closeSummaryDraft.key() });
    },
  });

  const resetDraftMutation = draftMutation.reset;
  const resetRecordMutation = recordMutation.reset;
  useEffect(() => {
    setDisposition(finding?.latestDisposition ?? 'explained');
    setExplanation('');
    setAttachmentFileId(null);
    setAttachmentName(null);
    setAttachmentInputKey((k) => k + 1);
    setAttachmentError(null);
    setDraftResult(null);
    setDraftError(null);
    setSavedVersion(null);
    resetDraftMutation();
    resetRecordMutation();
  }, [findingKey, month, legalEntityId, resetDraftMutation, resetRecordMutation]);

  const handleAttachmentSelect = async (file: File | null) => {
    if (!canWrite || !file) return;
    setAttachmentUploading(true);
    setAttachmentError(null);
    try {
      const uploaded = await uploadFiles([file]);
      const first = uploaded.files[0];
      if (!first) {
        setAttachmentError(te('attachmentError'));
        return;
      }
      setAttachmentFileId(first.fileId);
      setAttachmentName(file.name);
    } catch {
      setAttachmentError(te('attachmentError'));
    } finally {
      setAttachmentUploading(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || !finding || explanation.trim().length === 0) return;
    setSavedVersion(null);
    recordMutation.mutate();
  };

  return (
    <Sheet open={finding !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent closeLabel={te('closeDrawer')} className="sm:max-w-lg" data-testid="tax-risk-explanation-drawer">
        <SheetHeader>
          <SheetTitle>{te('drawerTitle')}</SheetTitle>
          <SheetDescription>{te('drawerSubtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          {finding && (
            <TaxRiskExplanationDrawerContent
              finding={finding}
              month={month}
              legalEntityId={legalEntityId}
              canWrite={canWrite}
              orgLoaded={orgLoaded}
              historyItems={historyQuery.data?.items ?? []}
              historyLoading={historyQuery.isLoading}
              draftResult={draftResult}
              draftPending={draftMutation.isPending}
              draftError={draftError}
              disposition={disposition}
              explanation={explanation}
              attachmentInputKey={attachmentInputKey}
              attachmentName={attachmentName}
              attachmentUploading={attachmentUploading}
              attachmentError={attachmentError}
              savePending={recordMutation.isPending}
              saveError={recordMutation.isError ? errorMessage(recordMutation.error) : null}
              savedVersion={savedVersion}
              onRequestDraft={() => {
                if (!canWrite) return;
                draftMutation.mutate();
              }}
              onDispositionChange={(next) => {
                setDisposition(next);
                recordMutation.reset();
              }}
              onExplanationChange={(next) => {
                setExplanation(next);
                recordMutation.reset();
              }}
              onAttachmentSelect={(file) => void handleAttachmentSelect(file)}
              onAttachmentClear={() => {
                setAttachmentFileId(null);
                setAttachmentName(null);
                setAttachmentInputKey((k) => k + 1);
                setAttachmentError(null);
              }}
              onSubmit={handleSubmit}
            />
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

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
  const bookCurrency = useOrgCurrency();
  const blockers = audit.findings.filter((f) => f.hardBlocker);
  if (blockers.length === 0) return null;

  return (
    <section
      aria-label={t('title', { count: String(blockers.length) })}
      className="accounting-panel-reveal mb-4 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-destructive"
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
                      {formatMoney(finding.amount, locale, bookCurrency)}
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
  decree441Truncated = false,
  filingStatus,
  summaryData,
  aiStatus,
  isGlobalOrg = false,
  month,
  slug,
  onSelectTab,
}: {
  audit: TaxRiskAuditOut | undefined;
  decree441Truncated?: boolean | undefined;
  filingStatus: TaxFilingLifecycleState | null;
  summaryData: FinanceMonthEndSummaryOut | undefined;
  aiStatus: 'unknown' | 'ready' | 'off' | 'budgetStop';
  isGlobalOrg?: boolean | undefined;
  month: string;
  slug: string;
  onSelectTab: (tab: MonthEndHubTab) => void;
}) {
  const t = useTranslations('financeMonthEndHub.ly');
  const isNoData = Boolean(audit && (audit.hasData === false || audit.riskBand === 'no_data'));
  const hasFindings = Boolean(
    !isNoData && audit && (audit.counts.high > 0 || audit.counts.medium > 0 || audit.counts.low > 0),
  );
  // Suppress server summaries when a zero-finding scan is truncated or empty so the brief never claims the period is clean or ready to lock.
  const partialScanClean = !isNoData && decree441Truncated && !hasFindings;
  const aiAllowed = aiStatus !== 'off' && aiStatus !== 'budgetStop' && !partialScanClean && !isNoData;
  const effectiveSummary = aiAllowed ? summaryData : undefined;
  const aiUsed = effectiveSummary?.ai === 'used' && !effectiveSummary.fallback;

  const fallbackActions = useMemo(
    () => buildDeterministicMonthEndActions(audit, filingStatus, { isGlobalOrg }),
    [audit, filingStatus, isGlobalOrg],
  );

  const sourceText = aiUsed
    ? t('aiUsedSource')
    : aiStatus === 'off'
      ? t('aiOffSource')
      : aiStatus === 'budgetStop'
        ? t('budgetStopSource')
        : t('fallbackSource');

  const baseSummaryText = isNoData
    ? t('fallbackSummaryNoData')
    : partialScanClean
      ? t('fallbackSummaryPartialScan')
      : aiUsed
        ? effectiveSummary.summary
        : effectiveSummary && effectiveSummary.summary.trim().length > 0
          ? effectiveSummary.summary
          : !hasFindings
            ? t('fallbackSummaryClean')
            : t('fallbackSummaryIssues', {
                high: String(audit?.counts.high ?? 0),
                medium: String(audit?.counts.medium ?? 0),
                low: String(audit?.counts.low ?? 0),
              });

  const summaryText =
    decree441Truncated && hasFindings
      ? `${baseSummaryText} ${t('partialScanSuffix')}`
      : baseSummaryText;

  const serverActionsSafe =
    effectiveSummary &&
    effectiveSummary.topActions.length > 0 &&
    !(
      decree441Truncated &&
      (effectiveSummary.topActions.some((a) => a.actionKey === 'lock_period') ||
        !effectiveSummary.topActions.some((a) => a.actionKey === 'cit_deductibility_provisional'))
    );

  const renderedActions: ReadonlyArray<{
    actionKey: MonthEndActionKey;
    reason: string;
    partialScanRiskControlLink?: boolean;
  }> = serverActionsSafe
    ? effectiveSummary.topActions
    : fallbackActions.map((a) => {
        const isPartialScanAction =
          a.actionKey === 'cit_deductibility_provisional' && decree441Truncated && a.findingCount === 0;
        return {
          actionKey: a.actionKey,
          reason: isNoData
            ? a.actionKey === 'bank_cash_arap'
              ? t('actionLabels.no_data_bank')
              : a.actionKey === 'invoices_vat'
                ? t('actionLabels.no_data_invoices')
                : t(`actionLabels.${a.actionKey}`)
            : isPartialScanAction
              ? t('actionLabels.cit_decree441_partial_scan')
              : t(`actionLabels.${a.actionKey}`),
          ...(isPartialScanAction ? { partialScanRiskControlLink: true } : {}),
        };
      });

  return (
    <ProposalSurface
      as="section"
      proposed={aiUsed}
      className="accounting-panel-reveal mb-4"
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
              {action.partialScanRiskControlLink ? (
                <Link to="/$slug/accounting/risk-control" params={{ slug }} className={LINK_CLASS}>
                  {t('actionLink')}
                </Link>
              ) : (
                <ActionFixLink actionKey={action.actionKey} month={month} slug={slug} onSelectTab={onSelectTab}>
                  {t('actionLink')}
                </ActionFixLink>
              )}
            </li>
          ))}
        </ol>
      </div>
    </ProposalSurface>
  );
}

export function CrossAuditPanel({
  audit,
  month,
  slug,
  legalEntityId,
  initialExpanded,
  canWrite = false,
  orgLoaded = false,
  isGlobalOrg = false,
}: {
  audit: TaxRiskAuditOut;
  month: string;
  slug: string;
  legalEntityId?: string | undefined;
  initialExpanded?: Record<string, boolean> | undefined;
  canWrite?: boolean | undefined;
  orgLoaded?: boolean | undefined;
  isGlobalOrg?: boolean | undefined;
}) {
  const t = useTranslations('financeMonthEndHub.crossAudit');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const bookCurrency = useOrgCurrency();
  const baseId = useId();
  const decree441DrawerId = `month-end-decree441-drawer-${baseId}`;
  const decree441TriggerRef = useRef<HTMLButtonElement | null>(null);
  const pairDetailTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => initialExpanded ?? {});
  const [activeFindingKey, setActiveFindingKey] = useState<string | null>(null);
  const [detailPairKey, setDetailPairKey] = useState<TaxRiskPairKeyContract | null>(null);
  const [activeDecree441, setActiveDecree441] = useState<{
    key: string;
    code: Decree441FindingCodeContract;
  } | null>(null);

  const decree441Findings = useMemo(() => {
    const fromPairs = audit.pairs
      .flatMap((pair) => pair.findings)
      .filter((f) => isDecree441FindingCode(f.code));
    if (fromPairs.length > 0) return fromPairs;
    return audit.findings.filter((f) => isDecree441FindingCode(f.code));
  }, [audit.pairs, audit.findings]);

  const decree441Candidates = useMemo(
    () => audit.decree441Candidates ?? [],
    [audit.decree441Candidates],
  );

  const decree441Truncated = Boolean(
    !isGlobalOrg && (audit.decree441Truncated || audit.decree441Scan?.truncated),
  );
  const hasDecree441ReviewItems =
    !isGlobalOrg && (decree441Findings.length > 0 || decree441Candidates.length > 0);
  const decree441Period = audit.month || month;

  const activeDecree441Finding = useMemo(
    () =>
      activeDecree441 && !isGlobalOrg
        ? (decree441Findings.find((f) => f.code === activeDecree441.code) ?? null)
        : null,
    [activeDecree441, decree441Findings, isGlobalOrg],
  );

  useEffect(() => {
    setActiveFindingKey(null);
    setDetailPairKey(null);
    setActiveDecree441(null);
    decree441TriggerRef.current = null;
  }, [month, legalEntityId]);

  useEffect(() => {
    if (isGlobalOrg || (activeDecree441 !== null && activeDecree441Finding === null)) {
      setActiveDecree441(null);
      if (isGlobalOrg) {
        decree441TriggerRef.current = null;
      }
    }
  }, [activeDecree441, activeDecree441Finding, isGlobalOrg]);

  const activeFinding = useMemo(() => {
    if (!activeFindingKey) return null;
    return audit.findings.find((f) => (f.findingKey ?? `${f.pair}:${f.code}`) === activeFindingKey) ?? null;
  }, [audit.findings, activeFindingKey]);

  const activeDetailPair = useMemo(() => {
    if (!detailPairKey) return null;
    return audit.pairs.find((p) => p.key === detailPairKey) ?? null;
  }, [audit.pairs, detailPairKey]);

  const handleOpenDecree441Checklist = (
    key: string,
    code: Decree441FindingCodeContract,
    triggerEl: HTMLButtonElement | null,
  ) => {
    decree441TriggerRef.current = triggerEl;
    setActiveFindingKey(null);
    setActiveDecree441({ key, code });
  };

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

  const togglePair = (key: TaxRiskPairKeyContract) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <>
      <Card className="p-4" data-testid="month-end-cross-audit-panel">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {hasDecree441ReviewItems && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
            onClick={handleExportDecree441Csv}
            data-testid="cross-audit-decree441-export-csv"
          >
            {t('decree441ExportCsv')}
          </Button>
        )}
      </div>
      {audit.hasData === false || audit.riskBand === 'no_data' ? (
        <div
          className="space-y-4 rounded-lg border border-border bg-muted/30 p-5"
          data-testid="cross-audit-no-data"
        >
          <Empty title={t('noDataTitle')} hint={t('noDataBody')} />
          <div className="flex flex-wrap justify-center gap-2">
            <Link
              to="/$slug/inbox"
              params={{ slug }}
              data-testid="cross-audit-cta-inbox"
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
              )}
            >
              {t('onboarding.inbox')}
            </Link>
            <Link
              to="/$slug/bank"
              params={{ slug }}
              search={{ month }}
              data-testid="cross-audit-cta-bank"
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
              )}
            >
              {t('onboarding.bank')}
            </Link>
            {!isGlobalOrg && (
              <Link
                to="/$slug/portal-invoices"
                params={{ slug }}
                search={{ period: month }}
                data-testid="cross-audit-cta-portal-invoices"
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'sm' }),
                  'min-h-11 px-4 focus-visible:ring-2 focus-visible:ring-ring',
                )}
              >
                {t('onboarding.portalInvoices')}
              </Link>
            )}
          </div>
        </div>
      ) : (
      <div className="accounting-table-region">
      <Table
        container={{ tabIndex: 0, role: 'region', 'aria-label': t('tableCaption') }}
        data-testid="cross-audit-horizontal-table"
      >
        <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>{t('colGroup')}</TableHead>
            <TableHead>{t('colStatus')}</TableHead>
            <TableHead className="text-right">{t('colDiff')}</TableHead>
            <TableHead className="text-right">{t('colActions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
        {audit.pairs.map((pair: TaxRiskPairSummaryContract) => {
          const diff = pairTotalDiffAmount(pair);
          const isOpen = Boolean(expanded[pair.key]);
          const pairName = t(`pairs.${pair.key}.name`);
          const pairHelp = t(`pairs.${pair.key}.help`);
          const linkLabel = t(`pairs.${pair.key}.linkLabel`);
          const hasBlockers = pair.findings.some((f) => f.hardBlocker);
          const pairDecree441Truncated =
            !isGlobalOrg &&
            pair.key === 'cit_deductibility_provisional' &&
            pair.status !== 'not_applicable' &&
            Boolean(audit.decree441Truncated || audit.decree441Scan?.truncated);

          return (
            <Fragment key={pair.key}>
            <TableRow data-testid={`cross-audit-pair-${pair.key}`}>
              <TableCell className="min-w-48 align-top">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium text-foreground">{pairName}</span>
                  <ChecklistInfoPopover label={t('infoLabel', { pair: pairName })} title={pairName} side="bottom" align="start">
                    <p className="text-xs leading-relaxed text-foreground">{pairHelp}</p>
                  </ChecklistInfoPopover>
                  {hasBlockers && <Badge variant="destructive">{t('hardBlockerTag')}</Badge>}
                </div>

                {pairDecree441Truncated && (
                  <div
                    className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                    role="status"
                    aria-live="polite"
                    data-testid="cross-audit-decree441-truncated-note"
                  >
                    <p className="min-w-0 flex-1 leading-relaxed">{t('decree441TruncatedNote')}</p>
                    <Link
                      to="/$slug/accounting/risk-control"
                      params={{ slug }}
                      className={LINK_CLASS}
                      data-testid="cross-audit-decree441-risk-control-link"
                    >
                      {t('decree441OpenRiskControl')}
                    </Link>
                  </div>
                )}
              </TableCell>

              <TableCell className="align-top">
                <div className="flex flex-wrap items-center gap-1.5">
                  {pair.status === 'clean' && !pairDecree441Truncated && (
                    <Badge variant="success" className="accounting-status-badge" data-testid={`pair-status-${pair.key}`}>
                      {t('statusClean')}
                    </Badge>
                  )}
                  {pair.status === 'clean' && pairDecree441Truncated && (
                    <Badge
                      variant="warning"
                      className="accounting-status-badge"
                      data-testid={`pair-status-${pair.key}`}
                      data-partial-scan="true"
                    >
                      {t('statusPartialScan')}
                    </Badge>
                  )}
                  {pair.status === 'not_applicable' && (
                    <Badge variant="secondary" className="accounting-status-badge" data-testid={`pair-status-${pair.key}`}>
                      {t('statusNotApplicable')}
                    </Badge>
                  )}
                  {pair.status === 'finding' && (
                    <Badge variant={severityVariant(pair.highestSeverity)} className="accounting-status-badge" data-testid={`pair-status-${pair.key}`}>
                      {pair.highestSeverity === 'high'
                        ? t('severityHigh')
                        : pair.highestSeverity === 'medium'
                          ? t('severityMedium')
                          : t('severityLow')}
                    </Badge>
                  )}
                  {pair.status === 'finding' && pairDecree441Truncated && (
                    <Badge
                      variant="warning"
                      className="accounting-status-badge"
                      data-testid="cross-audit-decree441-partial-badge"
                      data-partial-scan="true"
                    >
                      {t('statusPartialScan')}
                    </Badge>
                  )}
                </div>
              </TableCell>

              <TableCell className="text-right align-top">
                <MoneyText
                  className={cn(
                    'text-sm font-medium',
                    diff !== null ? 'text-destructive' : 'text-muted-foreground',
                  )}
                  data-testid={`pair-diff-${pair.key}`}
                >
                  {diff !== null ? formatMoney(diff, locale, bookCurrency) : t('noDiff')}
                </MoneyText>
              </TableCell>

              <TableCell className="align-top text-right">
                <div className="flex flex-wrap items-center justify-end gap-2">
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
                      <span>{t('findingsCount', { count: pair.findings.length })}</span>
                      <NavIcon name="expand" className={cn('size-4 motion-safe:transition-transform motion-reduce:transition-none', isOpen && 'rotate-180')} />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    ref={(el) => { pairDetailTriggerRefs.current[pair.key] = el; }}
                    aria-label={t('openDetailAria', { pair: pairName })}
                    onClick={() => setDetailPairKey(pair.key)}
                    data-testid={`pair-detail-btn-${pair.key}`}
                  >
                    {t('openDetail')}
                  </Button>
                  <ActionFixLink
                    actionKey={pair.key}
                    month={month}
                    slug={slug}
                    testId={`pair-link-${pair.key}`}
                  >
                    {linkLabel}
                  </ActionFixLink>
                </div>
              </TableCell>
            </TableRow>
            {isOpen && pair.findings.length > 0 && (
              <TableRow data-testid={`pair-findings-row-${pair.key}`}>
                <TableCell colSpan={4} className="bg-muted/30 p-3">
                  <ul className="accounting-panel-reveal space-y-2" data-testid={`pair-findings-${pair.key}`}>
                    {pair.findings.map((finding) => {
                      const isPair7Decree441 =
                        !isGlobalOrg &&
                        pair.key === 'cit_deductibility_provisional' &&
                        isDecree441FindingCode(finding.code);
                      const decree441Key = `month-end-cross-audit:${pair.key}:${finding.code}`;
                      const isDecree441DrawerOpen =
                        activeDecree441?.key === decree441Key && activeDecree441Finding !== null;
                      const decree441CategoryLabel =
                        finding.code === 'cit_decree441_cash_payroll_review'
                          ? t('decree441CategoryPayroll')
                          : t('decree441CategoryPurchase');

                      return (
                        <li
                          key={`${pair.key}-${finding.code}`}
                          className="space-y-2 text-xs"
                          data-testid={`pair-finding-${finding.code}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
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
                              <TaxRiskExplanationBadge finding={finding} />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {finding.amount !== null && (
                                <MoneyText className="font-medium text-foreground">
                                  {formatMoney(finding.amount, locale, bookCurrency)}
                                </MoneyText>
                              )}
                              {isPair7Decree441 && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  aria-expanded={isDecree441DrawerOpen}
                                  aria-controls={isDecree441DrawerOpen ? decree441DrawerId : undefined}
                                  aria-label={t('decree441InspectChecklistAria', { category: decree441CategoryLabel })}
                                  className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left text-xs"
                                  onClick={(event) => {
                                    if (isDecree441FindingCode(finding.code)) {
                                      handleOpenDecree441Checklist(decree441Key, finding.code, event.currentTarget);
                                    }
                                  }}
                                  data-testid={`cross-audit-decree441-checklist-btn-${finding.code}`}
                                >
                                  {t('decree441InspectChecklist')}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11"
                                onClick={() => {
                                  setActiveDecree441(null);
                                  setActiveFindingKey(finding.findingKey ?? `${finding.pair}:${finding.code}`);
                                }}
                                data-testid={`finding-explain-btn-${finding.code}`}
                              >
                                {t('explanation.openDrawer')}
                              </Button>
                            </div>
                          </div>
                          {isPair7Decree441 && (
                            <div className="space-y-1.5 pl-0.5">
                              <Badge
                                variant="warning"
                                className="h-auto max-w-full whitespace-normal text-left leading-snug"
                                data-testid="cross-audit-decree441-verify-badge"
                              >
                                {t('decree441VerifyBadge')}
                              </Badge>
                              <p
                                className="text-xs text-muted-foreground"
                                data-testid="cross-audit-decree441-no-auto-note"
                              >
                                {t('decree441NoAutoApproveNote')}
                              </p>
                            </div>
                          )}
                          {!isGlobalOrg && isVatCutFindingCode(finding.code) ? (
                            <VatCutFindingReview
                              code={finding.code}
                              count={finding.count}
                              transition={audit.vatCutTransition}
                              slug={slug}
                              bookCurrency={bookCurrency}
                            />
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </TableCell>
              </TableRow>
            )}
            </Fragment>
          );
        })}
        </TableBody>
      </Table>
      </div>
      )}
    </Card>
    <Sheet open={activeDetailPair !== null} onOpenChange={(nextOpen) => { if (!nextOpen) setDetailPairKey(null); }}>
      <SheetContent
        side="right"
        closeLabel={t('detailDrawerClose')}
        className="w-full max-w-full overflow-x-hidden sm:max-w-lg"
        data-testid="cross-audit-detail-drawer"
      >
        <SheetHeader className="pr-14">
          <SheetTitle>
            {activeDetailPair ? t(`pairs.${activeDetailPair.key}.name`) : t('detailDrawerTitle')}
          </SheetTitle>
          {activeDetailPair ? (
            <SheetDescription>{t(`pairs.${activeDetailPair.key}.help`)}</SheetDescription>
          ) : null}
        </SheetHeader>
        <SheetBody className="space-y-4">
          {activeDetailPair ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3">
                <span className="text-xs text-muted-foreground">{t('diffAmount')}</span>
                <MoneyText className="text-sm font-semibold text-foreground">
                  {pairTotalDiffAmount(activeDetailPair) !== null
                    ? formatMoney(pairTotalDiffAmount(activeDetailPair)!, locale, bookCurrency)
                    : t('noDiff')}
                </MoneyText>
              </div>
              {!isGlobalOrg &&
                activeDetailPair.key === 'cit_deductibility_provisional' &&
                activeDetailPair.status !== 'not_applicable' &&
                Boolean(audit.decree441Truncated || audit.decree441Scan?.truncated) && (
                  <div
                    className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
                    role="status"
                  >
                    <p className="leading-relaxed">{t('decree441TruncatedNote')}</p>
                    <Link to="/$slug/accounting/risk-control" params={{ slug }} className={LINK_CLASS}>
                      {t('decree441OpenRiskControl')}
                    </Link>
                  </div>
                )}
              {activeDetailPair.findings.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {activeDetailPair.status === 'not_applicable'
                    ? t('detailNotApplicableNote')
                    : !isGlobalOrg &&
                        activeDetailPair.key === 'cit_deductibility_provisional' &&
                        Boolean(audit.decree441Truncated || audit.decree441Scan?.truncated)
                      ? t('statusPartialScan')
                      : t('detailCleanNote')}
                </p>
              ) : (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-muted-foreground">{t('detailFindingsTitle')}</h3>
                  <ul className="space-y-2">
                    {activeDetailPair.findings.map((finding) => {
                      const isPair7Decree441 =
                        !isGlobalOrg &&
                        activeDetailPair.key === 'cit_deductibility_provisional' &&
                        isDecree441FindingCode(finding.code);
                      const decree441Key = `month-end-cross-audit:${activeDetailPair.key}:${finding.code}`;
                      const decree441CategoryLabel =
                        finding.code === 'cit_decree441_cash_payroll_review'
                          ? t('decree441CategoryPayroll')
                          : t('decree441CategoryPurchase');
                      return (
                        <li key={`${activeDetailPair.key}-drawer-${finding.code}`} className="space-y-2 rounded-lg border border-border p-3 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={severityVariant(finding.severity)}>
                              {finding.severity === 'high'
                                ? t('severityHigh')
                                : finding.severity === 'medium'
                                  ? t('severityMedium')
                                  : t('severityLow')}
                            </Badge>
                            <span className="text-foreground"><FindingLabel finding={finding} /></span>
                          </div>
                          {isPair7Decree441 && (
                            <div className="space-y-1.5">
                              <Badge variant="warning" className="h-auto max-w-full whitespace-normal text-left leading-snug">
                                {t('decree441VerifyBadge')}
                              </Badge>
                              <p className="text-xs text-muted-foreground">{t('decree441NoAutoApproveNote')}</p>
                            </div>
                          )}
                          {!isGlobalOrg && isVatCutFindingCode(finding.code) ? (
                            <VatCutFindingReview
                              code={finding.code}
                              count={finding.count}
                              transition={audit.vatCutTransition}
                              slug={slug}
                              bookCurrency={bookCurrency}
                            />
                          ) : null}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            {finding.amount !== null ? (
                              <MoneyText className="font-medium text-foreground">
                                {formatMoney(finding.amount, locale, bookCurrency)}
                              </MoneyText>
                            ) : <span />}
                            <div className="flex flex-wrap items-center gap-2">
                              {isPair7Decree441 && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  aria-label={t('decree441InspectChecklistAria', { category: decree441CategoryLabel })}
                                  className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left text-xs"
                                  onClick={() => {
                                    // Anchor finalFocus on the persistent table row trigger, not the unmounting drawer button.
                                    const persistentTrigger = pairDetailTriggerRefs.current[activeDetailPair.key] ?? null;
                                    setDetailPairKey(null);
                                    const findingCode = finding.code;
                                    if (isDecree441FindingCode(findingCode)) {
                                      setTimeout(() => {
                                        handleOpenDecree441Checklist(decree441Key, findingCode, persistentTrigger);
                                      }, 0);
                                    }
                                  }}
                                >
                                  {t('decree441InspectChecklist')}
                                </Button>
                              )}
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11"
                                onClick={() => {
                                  const nextKey = finding.findingKey ?? `${finding.pair}:${finding.code}`;
                                  setDetailPairKey(null);
                                  setActiveDecree441(null);
                                  // Defer opening the second Base UI Sheet until the first unmounts to avoid competing focus return.
                                  setTimeout(() => {
                                    setActiveFindingKey(nextKey);
                                  }, 0);
                                }}
                              >
                                {t('explanation.openDrawer')}
                              </Button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              <div className="pt-2">
                <ActionFixLink actionKey={activeDetailPair.key} month={month} slug={slug}>
                  {t(`pairs.${activeDetailPair.key}.linkLabel`)}
                </ActionFixLink>
              </div>
            </>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
    <TaxRiskExplanationDrawer
      finding={activeFinding}
      month={month}
      legalEntityId={legalEntityId}
      canWrite={canWrite}
      orgLoaded={orgLoaded}
      onClose={() => setActiveFindingKey(null)}
    />
    {!isGlobalOrg && (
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
        data-testid="month-end-decree441-drawer"
      />
    )}
    </>
  );
}

function ManagerialPnlPanel({ pnl }: { pnl: ManagerialPnlOut }) {
  const t = useTranslations('financeMonthEndHub.managerialPnl');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const bookCurrency = useOrgCurrency();
  const pnlBaseId = useId();
  const channelHeadingId = `${pnlBaseId}-channel-heading`;
  const skuHeadingId = `${pnlBaseId}-sku-heading`;
  const customerHeadingId = `${pnlBaseId}-customer-heading`;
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
                  {formatMoney(row.amount, locale, bookCurrency)}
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
                className="w-auto min-w-44 [&_select]:min-h-11"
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
                <NavIcon name="expand" className={cn('size-4 motion-safe:transition-transform motion-reduce:transition-none', sortDir === 'asc' && 'rotate-180')} />
              </Button>
            </div>
          }
          hasActiveFilters={search.trim().length > 0}
          onClearAll={() => setSearch('')}
        />

        {dimension === 'channel' && (
          <div>
            <h3 id={channelHeadingId} className="sr-only">
              {`${t('title')} - ${t('dimensions.channel')}`}
            </h3>
            {filteredChannels.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{ tabIndex: 0, role: 'region', 'aria-labelledby': channelHeadingId }}
                data-testid="managerial-pnl-table-channel"
              >
                <TableCaption className="sr-only">{`${t('title')} - ${t('dimensions.channel')}`}</TableCaption>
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
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.grossMarginPct !== null ? `${row.grossMarginPct}%` : '-'}
                      </TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.platformFees, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right font-medium"><MoneyText>{formatMoney(row.contributionAfterFees, locale, bookCurrency)}</MoneyText></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            )}
          </div>
        )}

        {dimension === 'sku' && (
          <div>
            <h3 id={skuHeadingId} className="sr-only">
              {`${t('title')} - ${t('dimensions.sku')}`}
            </h3>
            {filteredSkus.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{ tabIndex: 0, role: 'region', 'aria-labelledby': skuHeadingId }}
                data-testid="managerial-pnl-table-sku"
              >
                <TableCaption className="sr-only">{`${t('title')} - ${t('dimensions.sku')}`}</TableCaption>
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
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, bookCurrency)}</MoneyText></TableCell>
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
              </div>
            )}
          </div>
        )}

        {dimension === 'customer' && (
          <div>
            <h3 id={customerHeadingId} className="sr-only">
              {`${t('title')} - ${t('dimensions.customer')}`}
            </h3>
            {filteredCustomers.length === 0 ? (
              <Empty title={t('empty')} />
            ) : (
              <div className="accounting-table-region">
              <Table
                container={{ tabIndex: 0, role: 'region', 'aria-labelledby': customerHeadingId }}
                data-testid="managerial-pnl-table-customer"
              >
                <TableCaption className="sr-only">{`${t('title')} - ${t('dimensions.customer')}`}</TableCaption>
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
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.netRevenue, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.cogs, locale, bookCurrency)}</MoneyText></TableCell>
                      <TableCell className="text-right"><MoneyText>{formatMoney(row.grossProfit, locale, bookCurrency)}</MoneyText></TableCell>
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
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

export function TaxFilingReceiptsPanel({
  receiptsData,
  month,
  archivePeriod,
  onArchivePeriodChange,
  legalEntityId,
  slug,
  canFile,
  today,
}: {
  receiptsData: TaxFilingReceiptListOut;
  month: string;
  archivePeriod?: string | undefined;
  onArchivePeriodChange?: ((period: string) => void) | undefined;
  legalEntityId?: string | undefined;
  slug: string;
  canFile: boolean;
  today: Date;
}) {
  const t = useTranslations('financeMonthEndHub.receipts');
  const tStatus = useTranslations('financeMonthEndHub.filingStatus');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [computedSha256, setComputedSha256] = useState<string | null>(null);
  const [uploadedPrefill, setUploadedPrefill] = useState<{
    fileId: string;
    fileSha256: string;
    fileName: string;
    contentType: TaxFilingReceiptParseOut['contentType'];
  } | null>(null);
  const [gntParsed, setGntParsed] = useState<TaxFilingReceiptParseOut | null>(null);
  const [hashing, setHashing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [returnKind, setReturnKind] = useState<TaxFilingReturnKind>('vat_01_gtgt');
  const [receiptPeriod, setReceiptPeriod] = useState(month);
  const [receiptNumber, setReceiptNumber] = useState('');
  const [submittedOn, setSubmittedOn] = useState(() => vietnamToday(today));
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadErr, setDownloadErr] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileSeqRef = useRef(0);
  // Bumped on every manual file pick so an in-flight GNT parse cannot overwrite the newer file (#10993).
  const [manualPickCount, setManualPickCount] = useState(0);
  const defaultSubmittedOnRef = useRef(vietnamToday(today));
  defaultSubmittedOnRef.current = vietnamToday(today);
  const gntParsedRef = useRef<TaxFilingReceiptParseOut | null>(null);

  const resetUnmodifiedPrefillFields = (prevParsed: TaxFilingReceiptParseOut | null) => {
    if (!prevParsed) return;
    const prevPatch = buildGntPrefillPatch(prevParsed);
    setReceiptNumber((curr) => resetUnmodifiedGntField(curr, prevPatch.receiptNumber, ''));
    setSubmittedOn((curr) =>
      resetUnmodifiedGntField(curr, prevPatch.submittedOn, defaultSubmittedOnRef.current),
    );
    setReturnKind((curr) => resetUnmodifiedGntField(curr, prevPatch.returnKind, 'vat_01_gtgt'));
    setReceiptPeriod((curr) => resetUnmodifiedGntField(curr, prevPatch.period, month));
  };

  // Clear uploaded/prefilled receipt state and cancel pending hashes when switching period or legal entity.
  useEffect(() => {
    fileSeqRef.current += 1;
    setSelectedFile(null);
    setComputedSha256(null);
    setUploadedPrefill(null);
    gntParsedRef.current = null;
    setGntParsed(null);
    setReceiptNumber('');
    setSubmittedOn(defaultSubmittedOnRef.current);
    setReceiptPeriod(month);
    setHashing(false);
    setFileError(null);
    setUploadNotice(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [month, legalEntityId]);

  const handleFileChange = async (file: File | null) => {
    const seq = ++fileSeqRef.current;
    setManualPickCount((n) => n + 1);
    setUploadNotice(null);
    setFileError(null);
    setComputedSha256(null);
    setUploadedPrefill(null);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = null;
    setGntParsed(null);
    setSelectedFile(null);
    setHashing(false);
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
      if (seq !== fileSeqRef.current) return;
      setComputedSha256(hex);
    } catch {
      if (seq === fileSeqRef.current) setFileError(t('invalidFileType'));
    } finally {
      if (seq === fileSeqRef.current) setHashing(false);
    }
  };

  const handleGntPrefilled = (result: TaxFilingReceiptParseOut, file: File) => {
    fileSeqRef.current += 1;
    setHashing(false);
    setUploadNotice(null);
    setFileError(null);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = result;
    setGntParsed(result);
    setSelectedFile(file);
    setComputedSha256(result.fileSha256);
    setUploadedPrefill({
      fileId: result.fileId,
      fileSha256: result.fileSha256,
      fileName: result.fileName,
      contentType: result.contentType,
    });
    const patch = buildGntPrefillPatch(result);
    if (patch.receiptNumber !== undefined) setReceiptNumber(patch.receiptNumber);
    if (patch.submittedOn !== undefined) setSubmittedOn(patch.submittedOn);
    if (patch.returnKind !== undefined) setReturnKind(patch.returnKind);
    if (patch.period !== undefined) setReceiptPeriod(patch.period);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClearGntPrefill = () => {
    fileSeqRef.current += 1;
    setHashing(false);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = null;
    setGntParsed(null);
    setUploadedPrefill(null);
    setSelectedFile(null);
    setComputedSha256(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const normalizedPeriod = receiptPeriod.trim() || month;
  const periodValid = isValidTaxFilingPeriodClient(normalizedPeriod);

  const recordMutation = useMutation({
    mutationFn: async () => {
      if (!periodValid) throw new Error(t('periodInvalid'));
      if (uploadedPrefill) {
        return client.financeMonthEnd.taxFilingReceipts.record({
          ...(legalEntityId ? { legalEntityId } : {}),
          period: normalizedPeriod,
          returnKind,
          fileId: uploadedPrefill.fileId,
          fileSha256: uploadedPrefill.fileSha256,
          fileName: uploadedPrefill.fileName,
          contentType: uploadedPrefill.contentType,
          receiptNumber: receiptNumber.trim() ? receiptNumber.trim() : null,
          submittedOn,
        });
      }
      if (!selectedFile || !computedSha256) throw new Error('missing_file');
      const contentType = resolveReceiptContentType(selectedFile);
      if (!contentType) throw new Error(t('invalidFileType'));
      const uploaded = await uploadFiles([selectedFile], 'document', slug);
      const stored = uploaded.files[0];
      if (!stored) throw new Error('upload_failed');
      return client.financeMonthEnd.taxFilingReceipts.record({
        ...(legalEntityId ? { legalEntityId } : {}),
        period: normalizedPeriod,
        returnKind,
        fileId: stored.fileId,
        fileSha256: computedSha256,
        fileName: selectedFile.name,
        contentType,
        receiptNumber: receiptNumber.trim() ? receiptNumber.trim() : null,
        submittedOn,
      });
    },
    onSuccess: (recorded) => {
      setSelectedFile(null);
      setComputedSha256(null);
      setUploadedPrefill(null);
      gntParsedRef.current = null;
      setGntParsed(null);
      setReceiptNumber('');
      setSubmittedOn(defaultSubmittedOnRef.current);
      setReturnKind('vat_01_gtgt');
      setReceiptPeriod(month);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setUploadNotice(t('uploadSuccess'));
      if (onArchivePeriodChange && recorded.period !== (archivePeriod ?? month)) {
        onArchivePeriodChange(recorded.period);
      }
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxFilingReceipts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxAuditDossierPreview.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.summary.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeClosingDossier.preview.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeCloseIntelligence.closeSummaryDraft.key() });
    },
  });

  const hasReadyFile = Boolean(uploadedPrefill || (selectedFile && computedSha256));

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canFile || !hasReadyFile || !periodValid || hashing || recordMutation.isPending) return;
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
            <Badge variant={filingStatusVariant(status)} className="accounting-status-badge" data-testid="receipt-lifecycle-badge">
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
          <Link to="/$slug/accounting/fct" params={{ slug }} className={LINK_CLASS} data-testid="month-end-fct-link">
            <NavIcon name="vat" className="mr-1.5 size-4" />
            {t('fctLink')}
          </Link>
          <Link to="/$slug/ledger" params={{ slug }} className={LINK_CLASS} data-testid="receipt-lock-period-link">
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

            <GntReceiptAutoPrefill
              canFile={canFile}
              slug={slug}
              legalEntityId={legalEntityId}
              resetKey={`${month}:${manualPickCount}`}
              parsedResult={gntParsed}
              onPrefilled={handleGntPrefilled}
              onClear={handleClearGntPrefill}
            />

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
                <span>{t('periodLabel')}</span>
                <Input
                  value={receiptPeriod}
                  onChange={(e) => setReceiptPeriod(e.target.value)}
                  placeholder={t('periodPlaceholder')}
                  maxLength={10}
                  aria-invalid={!periodValid}
                  className="mt-1 min-h-11 font-mono tabular-nums"
                  data-testid="receipt-period-input"
                />
                {!periodValid && (
                  <span className="mt-1 block text-xs text-destructive" role="alert">
                    {t('periodInvalid')}
                  </span>
                )}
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
              <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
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
              disabled={!hasReadyFile || !periodValid || hashing || recordMutation.isPending}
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
          <div className="flex flex-wrap items-center gap-2">
            {onArchivePeriodChange && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="whitespace-nowrap">{t('archivePeriodLabel')}</span>
                <NativeSelect
                  value={archivePeriod ?? month}
                  onChange={(e) => onArchivePeriodChange(e.target.value)}
                  className="w-auto min-w-40 [&_select]:min-h-11"
                  data-testid="receipt-archive-period-filter"
                >
                  {(() => {
                    const year = month.slice(0, 4);
                    const monthNum = Number(month.slice(5, 7)) || 1;
                    const quarter = `${year}-Q${Math.floor((monthNum - 1) / 3) + 1}`;
                    const current = archivePeriod ?? month;
                    const presets = [month, quarter, year];
                    const options = current !== 'all' && !presets.includes(current) ? [current, ...presets] : presets;
                    return (
                      <>
                        {options.map((opt) => (
                          <NativeSelectOption key={opt} value={opt}>
                            {opt}
                          </NativeSelectOption>
                        ))}
                        <NativeSelectOption value="all">{t('archivePeriodAll')}</NativeSelectOption>
                      </>
                    );
                  })()}
                </NativeSelect>
              </label>
            )}
            <Badge variant="secondary">{t('immutableBadge')}</Badge>
          </div>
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
                    <span className="font-mono">{row.period}</span>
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

      <WormVerifierPanel testId="month-end-worm-verifier" />
    </div>
  );
}

const INTL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
type IntlMonthNum = (typeof INTL_MONTHS)[number];

export const INTL_MONTH_END_TABS = ['checklist', 'carry_forward', 'dossier', 'period_review'] as const;
export type IntlMonthEndTab = (typeof INTL_MONTH_END_TABS)[number];

export function resolveIntlMonthEndTab(searchStr?: string, hashStr?: string): IntlMonthEndTab {
  const rawHash =
    hashStr !== undefined ? hashStr : typeof window !== 'undefined' ? window.location.hash : '';
  const cleanHash = rawHash.replace(/^#/, '').trim();
  if (cleanHash && (INTL_MONTH_END_TABS as readonly string[]).includes(cleanHash)) {
    return cleanHash as IntlMonthEndTab;
  }
  const search =
    searchStr !== undefined ? searchStr : typeof window !== 'undefined' ? window.location.search : '';
  if (search) {
    const candidate = new URLSearchParams(search).get('tab')?.trim();
    if (candidate && (INTL_MONTH_END_TABS as readonly string[]).includes(candidate)) {
      return candidate as IntlMonthEndTab;
    }
  }
  return 'checklist';
}

function toIntlMonthKey(month: number): `months.m${IntlMonthNum}` {
  const safe = (month >= 1 && month <= 12 ? Math.trunc(month) : 12) as IntlMonthNum;
  return `months.m${safe}`;
}

export function InternationalMonthEndHubView({
  slug,
  month,
  monthOptions,
  onMonthChange,
  countryCode,
  baseCurrency,
  regime,
  fiscalYearEndMonth,
  chartVersion,
  legalEntityId,
  ready = false,
  orgMatchesSlug = false,
  canResolveCarryForward = false,
  activeTab,
  onTabChange,
  checklist,
  checklistLoading = false,
  checklistError = null,
  checklistFetching = false,
  onRetryChecklist,
  onExportExcel,
  isExportingExcel = false,
  exportExcelError = null,
  periodicOps = null,
}: {
  slug: string;
  month: string;
  monthOptions: readonly string[];
  onMonthChange: (nextMonth: string) => void;
  countryCode?: string | null | undefined;
  baseCurrency?: string | null | undefined;
  regime: InternationalAccountingRegime | null;
  fiscalYearEndMonth: number;
  chartVersion?: string | null | undefined;
  legalEntityId?: string | undefined;
  ready?: boolean | undefined;
  orgMatchesSlug?: boolean | undefined;
  canResolveCarryForward?: boolean | undefined;
  activeTab?: IntlMonthEndTab | undefined;
  onTabChange?: ((nextTab: IntlMonthEndTab) => void) | undefined;
  checklist?: MonthClose | undefined;
  checklistLoading?: boolean | undefined;
  checklistError?: unknown;
  checklistFetching?: boolean | undefined;
  onRetryChecklist?: (() => void) | undefined;
  onExportExcel?: (() => void) | undefined;
  isExportingExcel?: boolean | undefined;
  exportExcelError?: string | null | undefined;
  /** The Periodic Operations panel, shown under the live checklist. */
  periodicOps?: ReactNode;
}) {
  const t = useTranslations('financeMonthEndHub');
  const tg = useTranslations('globalBooks');
  const tChecklist = useTranslations('financeOverview.monthClose');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeOrgCurrency(baseCurrency?.trim() ? baseCurrency : orgCurrency);
  const [internalTab, setInternalTab] = useState<IntlMonthEndTab>(activeTab ?? 'checklist');
  useEffect(() => {
    if (activeTab !== undefined) return;
    setInternalTab('checklist');
  }, [slug, legalEntityId, activeTab]);
  const currentTab: IntlMonthEndTab = activeTab ?? internalTab;
  const handleTabChange = (next: string) => {
    if (next !== 'checklist' && next !== 'carry_forward' && next !== 'dossier' && next !== 'period_review') return;
    if (onTabChange) onTabChange(next);
    else setInternalTab(next);
  };
  const periodSelectId = useId();
  const checklistHeadingId = useId();
  const toolsHeadingId = useId();
  const normalizedCountry = (countryCode ?? '').trim().toUpperCase();
  const meta = regime ? ACCOUNTING_STANDARD_META[regime] : null;
  const statementsSearch = { report: 'statements' as const, period: month };
  const trialBalanceSearch = { report: 'trialBalance' as const, period: month };
  const liveItems = checklist
    ? orderItems(filterMonthCloseItems(checklist.items, { isGlobal: true }), [])
    : [];
  const openCount = liveItems.filter(
    (item) => item.count > 0 || (item.key === 'bank' && Boolean(item.bankBalanceMismatch)),
  ).length;
  const stepperSteps: StepperStep[] = checklist
    ? monthClosePhaseStates(liveItems, { isGlobal: true }).map((phase) => ({
        id: phase.id,
        label: phase.id === 'taxAssets' ? tChecklist('stepper.stockAssets') : tChecklist(`stepper.${phase.id}`),
        status: phase.status,
      }))
    : [];

  return (
    <PageCanvas>
      <div data-testid="intl-month-end-hub">
        <PageHeader
          title={t('intl.title')}
          subtitle={t('intl.subtitle')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Label htmlFor={periodSelectId} className="whitespace-nowrap text-xs text-muted-foreground">
                  {t('intl.periodLabel')}
                </Label>
                <NativeSelect
                  id={periodSelectId}
                  className="w-auto min-w-44 [&_select]:min-h-11"
                  value={month}
                  onChange={(e) => onMonthChange(e.target.value)}
                  data-testid="intl-month-end-period-select"
                >
                  {monthOptions.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {t('monthOption', { month: String(Number(m.slice(5))), year: m.slice(0, 4) })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={statementsSearch}
                className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-statements-link"
              >
                {t('intl.openStatementsAction')}
              </Link>
              {regime && onExportExcel && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  disabled={isExportingExcel}
                  loading={isExportingExcel}
                  onClick={onExportExcel}
                  data-testid="intl-month-end-export-xlsx"
                >
                  {isExportingExcel ? t('intl.exportingExcelAction') : t('intl.exportExcelAction')}
                </Button>
              )}
            </div>
          }
        />

        {exportExcelError && (
          <div className="mb-4">
            <ErrorText>{exportExcelError}</ErrorText>
          </div>
        )}

        <Card className="mb-6 space-y-3 p-4" data-testid="intl-month-end-summary">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" data-testid="intl-month-end-standard-badge">
                {meta ? meta.displayLabel : t('intl.standardNotConfigured')}
              </Badge>
              {normalizedCountry && (
                <Badge variant="outline" data-testid="intl-month-end-country-badge">
                  {normalizedCountry}
                </Badge>
              )}
              {baseCurrency && (
                <Badge variant="outline" className="font-mono text-xs">
                  {baseCurrency}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/$slug/accounting/tax-calendar"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-filing-reminders-link"
              >
                {t('intl.openFilingRemindersAction')}
              </Link>
              {!meta && (
                <Link
                  to="/$slug/settings/accounting"
                  params={{ slug }}
                  hash="books-regime"
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                  data-testid="intl-month-end-configure-standard-link"
                >
                  {t('intl.configureStandardAction')}
                </Link>
              )}
            </div>
          </div>

          <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-muted-foreground">{tg('fields.fiscalYearEnd')}</dt>
              <dd className="font-medium text-foreground">{tg(toIntlMonthKey(fiscalYearEndMonth))}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('intl.coaReferenceLabel')}</dt>
              <dd className="font-mono text-xs font-medium text-foreground" data-testid="intl-month-end-coa-hints">
                1000/1010 · 1100 · 2000 · 4000 · 5000
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('intl.chartVersionLabel')}</dt>
              <dd className="font-mono text-xs text-foreground">{chartVersion ?? meta?.chartVersion ?? '2026.1'}</dd>
            </div>
          </dl>
        </Card>

        <Tabs className="gap-4" value={currentTab} onValueChange={handleTabChange}>
          <div className="overflow-x-auto pb-1">
            <TabsList
              aria-label={t('intl.tabs.label')}
              className="h-auto w-max min-w-full flex-nowrap justify-start"
              data-testid="intl-month-end-tabs"
            >
              {INTL_MONTH_END_TABS.map((tab) => {
                const selected = currentTab === tab;
                const labelKey =
                  tab === 'checklist'
                    ? 'intl.tabs.checklist'
                    : tab === 'carry_forward'
                      ? 'intl.tabs.carryForward'
                      : tab === 'dossier'
                        ? 'intl.tabs.dossier'
                        : 'intl.tabs.periodReview';
                return (
                  <TabsTrigger
                    key={tab}
                    id={`intl-month-end-tab-${tab}`}
                    value={tab}
                    aria-controls={selected ? `intl-month-end-tabpanel-${tab}` : undefined}
                    className="min-h-11 flex-none px-4"
                    data-testid={`intl-month-end-tab-${tab}`}
                  >
                    {t(labelKey)}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </div>

          <TabsContent
            id="intl-month-end-tabpanel-checklist"
            value="checklist"
            className="accounting-entry-reveal"
            aria-labelledby="intl-month-end-tab-checklist"
            data-testid="intl-month-end-tabpanel-checklist"
          >
            {currentTab === 'checklist' && (
              <section aria-labelledby={checklistHeadingId} className="space-y-4" data-testid="intl-month-end-checklist">
          <Card className="p-4" data-testid="intl-month-end-live-checklist">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 id={checklistHeadingId} className="text-sm font-semibold text-foreground">
                  {t('intl.checklistTitle')}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('intl.checklistSubtitle')}</p>
              </div>
              {checklist && (
                <Badge
                  variant={openCount === 0 ? 'success' : 'warning'}
                  className="font-mono tabular-nums"
                  data-testid="intl-month-end-checklist-ratio"
                >
                  {t('stats.checklistRatio', {
                    done: String(liveItems.length - openCount),
                    total: String(liveItems.length),
                  })}
                </Badge>
              )}
            </div>

            {Boolean(checklistError) && (
              <LoadError
                error={checklistError}
                refetch={onRetryChecklist ?? (() => undefined)}
                isFetching={checklistFetching}
              />
            )}

            {!checklist && checklistLoading && !checklistError && (
              <div aria-busy="true" className="mt-2" data-testid="intl-month-end-checklist-skeleton">
                <RowsSkeleton rows={5} />
              </div>
            )}

            {/* Always mounted so screen readers announce checklist counts once data loads. */}
            <p
              className="text-xs text-subtle-foreground"
              role="status"
              aria-live="polite"
              data-testid="intl-month-end-checklist-status"
            >
              {checklist
                ? openCount === 0
                  ? tChecklist('allDone')
                  : tChecklist('summary', { open: String(openCount), total: String(liveItems.length) })
                : ''}
            </p>

            {checklist && stepperSteps.length > 0 && (
              <Stepper
                tabIndex={0}
                className="mt-3"
                steps={stepperSteps}
                ariaLabel={tChecklist('stepper.label')}
                completedLabel={tChecklist('stepper.completed')}
                data-testid="intl-month-end-stepper"
              />
            )}

            {checklist && (
              <ul className="mt-2 divide-y divide-border" data-testid="intl-month-end-live-items">
                {liveItems.map((item) => {
                  const open = item.count > 0;
                  const counted = COUNTED_ITEMS.includes(item.key);
                  const bankMismatch = item.key === 'bank' ? item.bankBalanceMismatch : undefined;
                  const label = open
                    ? item.key === 'cash' || item.key === 'advances' || item.key === 'opening_depreciation'
                      ? tChecklist(`items.${item.key}.openGlobal`, { count: item.count })
                      : tChecklist(`items.${item.key}.open`, { count: item.count })
                    : tChecklist(`items.${item.key}.done`);
                  return (
                    <li
                      key={item.key}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
                      data-testid={`intl-month-close-item-${item.key}`}
                      data-open={open || Boolean(bankMismatch) ? 'true' : 'false'}
                    >
                      <span
                        className={cn(
                          'inline-flex min-h-11 min-w-16 items-center justify-center rounded-md px-2 text-xs font-medium',
                          open || bankMismatch ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success',
                        )}
                      >
                        {counted && open ? (
                          <span className="font-mono text-sm tabular-nums" data-testid={`intl-month-close-count-${item.key}`}>
                            {item.count}
                          </span>
                        ) : open || bankMismatch ? (
                          tChecklist('status.open')
                        ) : (
                          tChecklist('status.done')
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <span className="text-sm text-foreground">{label}</span>
                        {bankMismatch && (
                          <p className="mt-0.5 text-xs text-warning" data-testid="intl-month-close-bank-balance-mismatch">
                            {tChecklist('items.bank.balanceMismatch', {
                              count: bankMismatch.count,
                              difference: formatMoney(bankMismatch.difference, locale, resolvedCurrency),
                            })}
                          </p>
                        )}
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
            )}
          </Card>

          {periodicOps}

          <Card
            role="region"
            className="space-y-3 p-4"
            aria-labelledby={toolsHeadingId}
            data-testid="intl-month-end-close-tools"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 id={toolsHeadingId} className="text-sm font-semibold text-foreground">
                  {t('intl.closeToolsTitle')}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {meta
                    ? t('intl.closeToolsSubtitle', {
                        balanceSheet: meta.statementTitles.balanceSheet,
                        incomeStatement: meta.statementTitles.incomeStatement,
                        cashFlow: meta.statementTitles.cashFlow,
                        period: month,
                      })
                    : t('intl.closeToolsSubtitleGeneric', { period: month })}
                </p>
              </div>
              <Badge variant="outline" className="font-mono text-xs">
                {meta ? meta.shortLabel : 'BS · IS · CF'}
              </Badge>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/$slug/bank"
                params={{ slug }}
                search={{ month }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-bank"
              >
                {t('intl.steps.bank.action')}
              </Link>
              <Link
                to="/$slug/accounting"
                params={{ slug }}
                hash="books"
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-fx"
              >
                {t('intl.steps.fx.actionFx')}
              </Link>
              <Link
                to="/$slug/fixed-assets"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-assets"
              >
                {t('intl.steps.fx.actionAssets')}
              </Link>
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={trialBalanceSearch}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-trial-balance"
              >
                {t('intl.steps.trialBalance.action')}
              </Link>
              <Link
                to="/$slug/ledger"
                params={{ slug }}
                search={statementsSearch}
                className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-statements"
              >
                {t('intl.steps.statements.actionStatements')}
              </Link>
              <Link
                to="/$slug/accounting/reports"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                data-testid="intl-month-end-step-reports"
              >
                {t('intl.steps.statements.actionReports')}
              </Link>
            </div>
          </Card>
        </section>
            )}
          </TabsContent>

          <TabsContent
            id="intl-month-end-tabpanel-carry_forward"
            value="carry_forward"
            className="accounting-entry-reveal"
            aria-labelledby="intl-month-end-tab-carry_forward"
            data-testid="intl-month-end-tabpanel-carry_forward"
          >
            {currentTab === 'carry_forward' && (
              <CarryForwardPanel
                month={month}
                legalEntityId={legalEntityId}
                slug={slug}
                bookCurrency={resolvedCurrency}
                isGlobal={true}
                ready={ready && currentTab === 'carry_forward'}
                canResolve={canResolveCarryForward}
              />
            )}
          </TabsContent>

          <TabsContent
            id="intl-month-end-tabpanel-dossier"
            value="dossier"
            className="accounting-entry-reveal"
            aria-labelledby="intl-month-end-tab-dossier"
            data-testid="intl-month-end-tabpanel-dossier"
          >
            {currentTab === 'dossier' && (
              <TbSupportingDossierPanel
                slug={slug}
                month={month}
                legalEntityId={legalEntityId}
                ready={ready && currentTab === 'dossier'}
              />
            )}
          </TabsContent>

          <TabsContent
            id="intl-month-end-tabpanel-period_review"
            value="period_review"
            className="accounting-entry-reveal"
            aria-labelledby="intl-month-end-tab-period_review"
            data-testid="intl-month-end-tabpanel-period_review"
          >
            {currentTab === 'period_review' && (
              <ExternalAccountantReviewHub
                key={`${slug}-${legalEntityId ?? ''}-${month}`}
                slug={slug}
                month={month}
                legalEntityId={legalEntityId}
                ready={ready && currentTab === 'period_review'}
                orgMatchesSlug={orgMatchesSlug}
              />
            )}
          </TabsContent>
        </Tabs>

        <p className="mt-4 text-xs text-subtle-foreground" data-testid="intl-month-end-ai-off-note">
          {t('intl.aiOffNote')}
        </p>
      </div>
    </PageCanvas>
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
  const tg = useTranslations('globalBooks');
  const tChecklist = useTranslations('financeOverview.monthClose');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const entity = useChosenEntity();
  const location = useLocation();
  const [month, setMonth] = useState(() => resolveMonthEndHubMonth(location.searchStr) ?? defaultCloseMonth(today));
  const [receiptArchivePeriod, setReceiptArchivePeriod] = useState<string>(month);
  const [activeTab, setActiveTab] = useState<MonthEndHubTab>(
    () => initialTab ?? resolveMonthEndHubTab(location.searchStr, location.hash),
  );
  const [intlTab, setIntlTab] = useState<IntlMonthEndTab>(() => {
    if (initialTab === 'checklist' || initialTab === 'dossier') return initialTab;
    return resolveIntlMonthEndTab(location.searchStr, location.hash);
  });
  // Reset selected period & tab state immediately when switching tenant or legal entity.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId: entity.legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    const resetMonth = resolveMonthEndHubMonth(location.searchStr) ?? defaultCloseMonth(today);
    const resetIntlTab: IntlMonthEndTab =
      initialTab === 'checklist' || initialTab === 'dossier'
        ? initialTab
        : resolveIntlMonthEndTab(location.searchStr, location.hash);
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setMonth(resetMonth);
    setReceiptArchivePeriod(resetMonth);
    setIntlTab(resetIntlTab);
  }
  useEffect(() => {
    setReceiptArchivePeriod(month);
  }, [month]);
  const monthOptions = useMemo(() => {
    const base = closeMonths(today);
    return base.includes(month) ? base : [month, ...base];
  }, [today, month]);
  const live = useStreamLive();
  const ai = useAiAvailability('finance');

  const input = { month, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions({ input: {} }),
    staleTime: 60_000,
  });

  const orgMatchesSlug = orgQuery.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(orgQuery.data);
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && orgQuery.data?.baseCurrency ? orgQuery.data.baseCurrency : orgCurrency,
  );
  const queriesEnabled = entity.ready && !orgQuery.isPending && orgMatchesSlug && !isGlobalOrg;
  const intlChecklistEnabled =
    entity.ready && !orgQuery.isPending && orgMatchesSlug && isGlobalOrg && intlTab === 'checklist';

  const booksEffectiveQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
    staleTime: 60_000,
  });

  const exportIntlXlsx = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(
        `/api/export/statements.xlsx?${exportQuery({ period: month }, entity.legalEntityId)}`,
      );
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = tg('statements.exportFile', { period: month, org: slug || 'org' });
      anchor.click();
      URL.revokeObjectURL(url);
    },
  });
  const prevExportScopeRef = useRef({ slug, legalEntityId: entity.legalEntityId });
  const resetExportIntlXlsx = exportIntlXlsx.reset;
  useEffect(() => {
    if (prevExportScopeRef.current.slug !== slug || prevExportScopeRef.current.legalEntityId !== entity.legalEntityId) {
      prevExportScopeRef.current = { slug, legalEntityId: entity.legalEntityId };
      resetExportIntlXlsx();
    }
  }, [slug, entity.legalEntityId, resetExportIntlXlsx]);

  const checklistQuery = useQuery({
    ...orpc.financeMonthClose.get.queryOptions({ input }),
    enabled: (queriesEnabled && activeTab === 'checklist') || intlChecklistEnabled,
    refetchInterval:
      (queriesEnabled && activeTab === 'checklist') || intlChecklistEnabled
        ? pollEvery(live, 60_000, SAFETY_POLL_MS)
        : false,
  });

  const crossAuditQuery = useQuery({
    ...orpc.financeMonthEnd.crossAudit.queryOptions({ input }),
    enabled: queriesEnabled,
    refetchInterval: !isGlobalOrg && activeTab === 'cross_audit' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const managerialPnlQuery = useQuery({
    ...orpc.financeMonthEnd.managerialPnl.queryOptions({ input }),
    enabled: queriesEnabled && activeTab === 'managerial_pnl',
    refetchInterval: !isGlobalOrg && activeTab === 'managerial_pnl' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const receiptsQuery = useQuery({
    ...orpc.financeMonthEnd.taxFilingReceipts.list.queryOptions({
      input: {
        ...(receiptArchivePeriod !== 'all' ? { period: receiptArchivePeriod } : {}),
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: queriesEnabled && activeTab === 'receipts',
    refetchInterval: !isGlobalOrg && activeTab === 'receipts' ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });

  const shouldQuerySummary = queriesEnabled && (ai.status === 'ready' || ai.status === 'unknown');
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

  const booksHealthQuery = useQuery({
    ...orpc.financeBooksHealth.summary.queryOptions({ input }),
    enabled: queriesEnabled,
    staleTime: 60_000,
  });

  // Lightweight deterministic TT45 capitalization guard check for the selected month (includeAi: false, zero AI tokens).
  const capGuardQuery = useQuery({
    ...orpc.fixedAssets.capitalizationGuard.queryOptions({
      input: {
        period: month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        includeAi: false,
        language: locale,
      },
    }),
    enabled: queriesEnabled,
    staleTime: 60_000,
  });

  // Keep activeTab, intlTab, and month in sync with in-app navigation (e.g. #receipts, #dossier, or ?month=YYYY-MM deep links).
  useEffect(() => {
    if (initialTab !== undefined) return;
    setActiveTab(resolveMonthEndHubTab(location.searchStr, location.hash));
    setIntlTab(resolveIntlMonthEndTab(location.searchStr, location.hash));
  }, [initialTab, location.searchStr, location.hash]);

  const urlMonth = resolveMonthEndHubMonth(location.searchStr);
  useEffect(() => {
    if (urlMonth) setMonth(urlMonth);
  }, [urlMonth]);

  // Keep URL query parameter in sync when switching tabs and clear stale tab hashes.
  useEffect(() => {
    if (orgQuery.isPending || !orgMatchesSlug || isGlobalOrg) return;
    syncTabToUrl(activeTab, 'cross_audit', MONTH_END_HUB_TABS);
  }, [activeTab, isGlobalOrg, orgMatchesSlug, orgQuery.isPending]);

  useEffect(() => {
    if (orgQuery.isPending || !orgMatchesSlug || !isGlobalOrg) return;
    syncTabToUrl(intlTab, 'checklist', INTL_MONTH_END_TABS);
  }, [intlTab, isGlobalOrg, orgMatchesSlug, orgQuery.isPending]);

  const audit = crossAuditQuery.data;
  const auditDecree441Truncated = !isGlobalOrg && isAuditDecree441Truncated(audit);
  const pnl = managerialPnlQuery.data;
  const receipts = receiptsQuery.data;
  const checklist = checklistQuery.data;

  const regime = audit?.regime ?? pnl?.regime ?? 'tt133';
  const checklistTotal = checklist?.items.length ?? 0;
  const checklistDone = checklist
    ? checklist.items.filter((i) => i.count === 0 && !(i.key === 'bank' && Boolean(i.bankBalanceMismatch))).length
    : 0;
  const checklistOpen = checklistTotal - checklistDone;
  const filingStatus = receipts?.filingStatus ?? null;
  const orgLoaded = orgQuery.isSuccess && Boolean(orgQuery.data);
  const canWriteExplanation = orgLoaded && canEnterVoucher(orgQuery.data?.role);
  const canFile = canMarkFiled(orgQuery.data?.role);
  const isOwner = orgQuery.data?.role === 'owner';
  const canResolveCarryForward = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const isPeriodUnlocked = checklist
    ? (checklist.items.find((i) => i.key === 'lock')?.count ?? 0) > 0
    : undefined;
  const canRunPeriodicBatch =
    orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin' || orgQuery.data?.role === 'member';

  if (orgQuery.isError && !orgQuery.data) {
    return (
      <PageCanvas>
        <LoadError error={orgQuery.error} refetch={() => void orgQuery.refetch()} isFetching={orgQuery.isFetching} />
      </PageCanvas>
    );
  }

  if (orgQuery.isPending || !orgMatchesSlug) {
    return (
      <PageCanvas>
        <CardSkeleton />
      </PageCanvas>
    );
  }

  if (isGlobalOrg) {
    if (booksEffectiveQuery.isError) {
      return (
        <PageCanvas>
          <LoadError
            error={booksEffectiveQuery.error}
            refetch={() => void booksEffectiveQuery.refetch()}
            isFetching={booksEffectiveQuery.isFetching}
          />
        </PageCanvas>
      );
    }
    if (!entity.ready || booksEffectiveQuery.isPending) {
      return (
        <PageCanvas>
          <CardSkeleton />
        </PageCanvas>
      );
    }
    const activeIntlRegime: InternationalAccountingRegime | null =
      booksEffectiveQuery.data && isInternationalRegime(booksEffectiveQuery.data.regime)
        ? booksEffectiveQuery.data.regime
        : null;
    const fyEndMonth =
      booksEffectiveQuery.data?.fiscalYearEndMonth ??
      (activeIntlRegime ? ACCOUNTING_STANDARD_META[activeIntlRegime].defaultFiscalYearEndMonth : 12);
    return (
      <InternationalMonthEndHubView
        slug={slug}
        month={month}
        monthOptions={monthOptions}
        onMonthChange={setMonth}
        countryCode={orgQuery.data?.countryCode ?? booksEffectiveQuery.data?.countryPreset.countryCode}
        baseCurrency={orgQuery.data?.baseCurrency?.trim() || booksEffectiveQuery.data?.countryPreset.defaultCurrency}
        regime={activeIntlRegime}
        fiscalYearEndMonth={fyEndMonth}
        chartVersion={booksEffectiveQuery.data?.version}
        legalEntityId={entity.legalEntityId}
        ready={entity.ready && !orgQuery.isPending && orgMatchesSlug}
        orgMatchesSlug={orgMatchesSlug}
        canResolveCarryForward={orgMatchesSlug && canResolveCarryForward}
        activeTab={intlTab}
        onTabChange={setIntlTab}
        checklist={checklistQuery.data}
        checklistLoading={checklistQuery.isPending}
        checklistError={checklistQuery.isError ? checklistQuery.error : null}
        checklistFetching={checklistQuery.isFetching}
        onRetryChecklist={() => void checklistQuery.refetch()}
        onExportExcel={() => exportIntlXlsx.mutate()}
        isExportingExcel={exportIntlXlsx.isPending}
        exportExcelError={exportIntlXlsx.isError ? errorMessage(exportIntlXlsx.error) : null}
        periodicOps={
          <PeriodicOpsPanel
            month={month}
            legalEntityId={entity.legalEntityId}
            slug={slug}
            canRun={canRunPeriodicBatch}
          />
        }
      />
    );
  }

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
                className="w-auto min-w-44 [&_select]:min-h-11"
                value={month}
                onChange={(e) => setMonth(e.target.value)}
                data-testid="month-end-period-select"
              >
                {monthOptions.map((m) => (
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

      {booksHealthQuery.data &&
        (booksHealthQuery.data.receivedPendingReview > 0 || booksHealthQuery.data.overdueCount > 0) && (
          <div
            className="mb-4 flex flex-wrap items-center gap-2"
            role="region"
            aria-label={t('docRequests.label')}
            data-testid="month-end-doc-req-badges"
          >
            {booksHealthQuery.data.receivedPendingReview > 0 && (
              <Link
                to="/$slug/bank"
                params={{ slug }}
                search={{ month, docRequests: 'open' }}
                data-testid="month-end-doc-req-received"
                className="inline-flex min-h-11 items-center justify-center rounded-md border border-warning/30 bg-warning/10 px-4 text-sm font-medium text-warning transition-colors hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-warning/40 dark:bg-warning/15 dark:text-foreground dark:hover:bg-warning/20"
              >
                {t('docRequests.receivedPendingReview')}
                <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                  {booksHealthQuery.data.receivedPendingReview}
                </span>
              </Link>
            )}
            {booksHealthQuery.data.overdueCount > 0 && (
              <Link
                to="/$slug/bank"
                params={{ slug }}
                search={{ month, docRequests: 'open' }}
                data-testid="month-end-doc-req-overdue"
                className="inline-flex min-h-11 items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 px-4 text-sm font-medium text-destructive transition-colors hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-destructive/40 dark:bg-destructive/15 dark:text-foreground dark:hover:bg-destructive/25"
              >
                {t('docRequests.overdueCount')}
                <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">
                  {booksHealthQuery.data.overdueCount}
                </span>
              </Link>
            )}
          </div>
        )}

      {capGuardQuery.data && capGuardQuery.data.summary.totalCandidates > 0 && (
        <div
          className={cn(
            'mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-sm',
            capGuardQuery.data.summary.tscdCount > 0
              ? 'border-destructive/30 bg-destructive/10'
              : 'border-warning/40 bg-warning/10',
          )}
          role="region"
          aria-label={t('capitalizationGuard.regionLabel')}
          data-testid="month-end-cap-guard-alert"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{t('capitalizationGuard.title')}</span>
              {capGuardQuery.data.summary.tscdCount > 0 && (
                <Badge variant="destructive" className="h-auto max-w-full whitespace-normal text-left tabular-nums">
                  {t('capitalizationGuard.highCount', {
                    count: String(capGuardQuery.data.summary.tscdCount),
                  })}
                </Badge>
              )}
              {capGuardQuery.data.summary.prepaidCount > 0 && (
                <Badge variant="warning" className="h-auto max-w-full whitespace-normal text-left tabular-nums">
                  {t('capitalizationGuard.mediumCount', {
                    count: String(capGuardQuery.data.summary.prepaidCount),
                  })}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('capitalizationGuard.summary', {
                total: String(capGuardQuery.data.summary.totalCandidates),
                amount: formatMoney(capGuardQuery.data.summary.totalAtRiskVnd, locale, bookCurrency),
              })}
            </p>
          </div>
          <Link
            to="/$slug/fixed-assets"
            params={{ slug }}
            search={{ period: month }}
            hash={CAPITALIZATION_GUARD_ANCHOR_ID}
            data-testid="month-end-cap-guard-link"
            className="inline-flex min-h-11 max-w-full items-center justify-center rounded-md border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground whitespace-normal transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {t('capitalizationGuard.reviewLink')}
          </Link>
        </div>
      )}

      <StatStrip columns={4} className="mb-4" data-testid="month-end-stat-strip">
        <StatCard
          className="accounting-card-hover"
          label={t('stats.riskScore')}
          value={
            audit ? (
              audit.hasData === false || audit.riskBand === 'no_data' ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="font-mono tabular-nums text-muted-foreground" data-testid="stat-risk-score">
                    {t('stats.riskScoreValue', { score: '--' })}
                  </span>
                  <Badge variant="secondary" className="accounting-status-badge" data-testid="stat-risk-band">
                    {t('riskBand.no_data')}
                  </Badge>
                </span>
              ) : (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span className="font-mono tabular-nums" data-testid="stat-risk-score">
                    {t('stats.riskScoreValue', { score: String(audit.score) })}
                  </span>
                  {auditDecree441Truncated && audit.riskBand === 'low_risk' ? (
                    <Badge
                      variant="warning"
                      className="accounting-status-badge"
                      data-testid="stat-risk-band"
                      data-partial-scan="true"
                    >
                      {t('crossAudit.statusPartialScan')}
                    </Badge>
                  ) : (
                    <>
                      <Badge variant={riskBandVariant(audit.riskBand)} className="accounting-status-badge" data-testid="stat-risk-band">
                        {t(`riskBand.${audit.riskBand}`)}
                      </Badge>
                      {auditDecree441Truncated && (
                        <Badge
                          variant="warning"
                          className="accounting-status-badge"
                          data-testid="stat-risk-partial-scan"
                          data-partial-scan="true"
                        >
                          {t('crossAudit.statusPartialScan')}
                        </Badge>
                      )}
                    </>
                  )}
                </span>
              )
            ) : (
              '...'
            )
          }
          hint={
            audit
              ? audit.hasData === false || audit.riskBand === 'no_data'
                ? t('stats.riskNoDataHint')
                : t('stats.riskCounts', {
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
          className="accounting-card-hover"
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
                {t('stats.netRevenueLabel', { amount: formatMoney(pnl.summary.netRevenue, locale, bookCurrency) })}
              </MoneyText>
            ) : undefined
          }
          onClick={() => setActiveTab('managerial_pnl')}
          active={activeTab === 'managerial_pnl'}
        />

        <StatCard
          className="accounting-card-hover"
          label={t('stats.filedReceipts')}
          value={
            receipts ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="font-mono tabular-nums" data-testid="stat-receipt-count">
                  {t('stats.receiptCount', { count: String(receipts.receipts.length) })}
                </span>
                {filingStatus && (
                  <Badge variant={filingStatusVariant(filingStatus)} className="accounting-status-badge">{t(`filingStatus.${filingStatus}`)}</Badge>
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
          className="accounting-card-hover"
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
        decree441Truncated={auditDecree441Truncated}
        filingStatus={filingStatus}
        summaryData={shouldQuerySummary && !summaryQuery.isFetching && !summaryQuery.isError ? summaryQuery.data : undefined}
        aiStatus={ai.status}
        isGlobalOrg={isGlobalOrg}
        month={month}
        slug={slug}
        onSelectTab={setActiveTab}
      />

      <OwnerTaxBriefCard
        month={month}
        legalEntityId={entity.legalEntityId}
        ready={entity.ready}
        isOwner={isOwner}
        isPeriodUnlocked={isPeriodUnlocked}
      />

      <ClosingDossierPdfCard
        slug={slug}
        period={month}
        legalEntityId={entity.legalEntityId}
        ready={entity.ready && orgMatchesSlug && Boolean(orgQuery.data)}
        isOwner={orgMatchesSlug && orgQuery.data ? orgQuery.data.role === 'owner' : true}
        className="mb-4"
      />

      <CloseSummaryDraftCard
        period={month}
        legalEntityId={entity.legalEntityId}
        ready={entity.ready && orgMatchesSlug && Boolean(orgQuery.data)}
        className="mb-4"
      />

      <Tabs
        className="gap-4"
        value={activeTab}
        onValueChange={(next) => {
          if (
            next === 'checklist' ||
            next === 'cross_audit' ||
            next === 'managerial_pnl' ||
            next === 'receipts' ||
            next === 'dossier' ||
            next === 'period_review'
          ) {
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
                      : tab === 'receipts'
                        ? 'tabs.receipts'
                        : tab === 'dossier'
                          ? 'tabs.dossier'
                          : 'tabs.periodReview';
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
          className="accounting-entry-reveal"
          aria-labelledby="month-end-tab-checklist"
          data-testid="month-end-tabpanel-checklist"
        >
          {activeTab === 'checklist' && (
            <div className="space-y-4">
              <CarryForwardPanel
                month={month}
                legalEntityId={entity.legalEntityId}
                slug={slug}
                ready={entity.ready && activeTab === 'checklist'}
                canResolve={canResolveCarryForward}
                onSelectCrossAudit={() => setActiveTab('cross_audit')}
              />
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
                {!checklist && !checklistQuery.isError && <RowsSkeleton rows={8} />}
                {checklist && (
                  <>
                    <p className="mb-2 text-xs text-muted-foreground" role="status" aria-live="polite">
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
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-sm font-medium text-foreground">
                                  {t(`checklist.shortLabels.${item.key}`)}
                                </span>
                                <ChecklistInfoPopover
                                  label={t('checklist.infoLabel', { item: t(`checklist.shortLabels.${item.key}`) })}
                                  title={t(`checklist.shortLabels.${item.key}`)}
                                  side="top"
                                  align="start"
                                  testId={`checklist-info-${item.key}`}
                                >
                                  <p className="text-xs leading-relaxed text-foreground">
                                    {t(`checklist.examples.${item.key}`)}
                                  </p>
                                </ChecklistInfoPopover>
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {open
                                  ? tChecklist(`items.${item.key}.open`, { count: item.count })
                                  : tChecklist(`items.${item.key}.done`)}
                              </p>
                              {bankMismatch && (
                                <p className="mt-0.5 text-xs text-warning">
                                  {tChecklist('items.bank.balanceMismatch', {
                                    count: bankMismatch.count,
                                    difference: formatMoney(bankMismatch.difference, locale, bookCurrency),
                                  })}
                                </p>
                              )}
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
          className="accounting-entry-reveal"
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
              {!audit && !crossAuditQuery.isError && (
                <Card className="p-4">
                  <RowsSkeleton rows={7} className="mt-0" />
                </Card>
              )}
              {audit && (
                <CrossAuditPanel
                  audit={audit}
                  month={month}
                  slug={slug}
                  legalEntityId={entity.legalEntityId}
                  canWrite={canWriteExplanation}
                  orgLoaded={orgLoaded}
                  isGlobalOrg={isGlobalOrg}
                />
              )}
            </>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-managerial_pnl"
          value="managerial_pnl"
          className="accounting-entry-reveal"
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
              {!pnl && !managerialPnlQuery.isError && (
                <div className="space-y-4">
                  <Card className="p-4">
                    <RowsSkeleton rows={6} className="mt-0" />
                  </Card>
                  <TableSkeleton columns={7} rows={6} />
                </div>
              )}
              {pnl && <ManagerialPnlPanel pnl={pnl} />}
            </>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-receipts"
          value="receipts"
          className="accounting-entry-reveal"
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
              {!receipts && !receiptsQuery.isError && (
                <div className="space-y-4">
                  <CardSkeleton className="min-h-36" />
                  <Card className="p-4">
                    <RowsSkeleton rows={4} className="mt-0" />
                  </Card>
                </div>
              )}
              {receipts && (
                <TaxFilingReceiptsPanel
                  receiptsData={receipts}
                  month={month}
                  archivePeriod={receiptArchivePeriod}
                  onArchivePeriodChange={setReceiptArchivePeriod}
                  legalEntityId={entity.legalEntityId}
                  slug={slug}
                  canFile={canFile}
                  today={today}
                />
              )}
            </>
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-dossier"
          value="dossier"
          className="accounting-entry-reveal"
          aria-labelledby="month-end-tab-dossier"
          data-testid="month-end-tabpanel-dossier"
        >
          {activeTab === 'dossier' && (
            <TbSupportingDossierPanel
              slug={slug}
              month={month}
              legalEntityId={entity.legalEntityId}
              ready={entity.ready}
            />
          )}
        </TabsContent>

        <TabsContent
          id="month-end-tabpanel-period_review"
          value="period_review"
          className="accounting-entry-reveal"
          aria-labelledby="month-end-tab-period_review"
          data-testid="month-end-tabpanel-period_review"
        >
          {activeTab === 'period_review' && (
            <ExternalAccountantReviewHub
              key={`${slug}-${entity.legalEntityId ?? ''}-${month}`}
              slug={slug}
              month={month}
              legalEntityId={entity.legalEntityId}
              ready={entity.ready && activeTab === 'period_review'}
              orgMatchesSlug={orgMatchesSlug}
              onSelectCrossAudit={() => setActiveTab('cross_audit')}
            />
          )}
        </TabsContent>
      </Tabs>

      {activeTab !== 'dossier' && (
        <PartnerDiscoveryBanner
          touchpoint="month-end"
          slug={slug}
          role={orgQuery.data?.role}
          localizationPack={orgQuery.data?.localizationPack}
          countryCode={orgQuery.data?.countryCode}
          className="mt-4"
        />
      )}
    </PageCanvas>
  );
}

export function MonthEndHubPage() {
  const { slug } = useParams({ from: '/$slug/accounting/month-end' });
  return <MonthEndHubView slug={slug} />;
}
