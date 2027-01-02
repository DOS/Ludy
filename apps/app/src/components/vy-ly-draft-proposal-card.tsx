// SPDX-License-Identifier: AGPL-3.0-only
// Inbox R3 review-only card for Vy -> Ly draft action proposals (kind finance.vy_ly_action_draft, #13376).
// Approving records human review/acknowledgment only: ZERO ledger postings, ZERO outbound Email/Zalo/SMS sends,
// and ZERO bank transfers. Zero coworker chat buttons or switchers (DESIGN.md 1.1).
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { ACCOUNTING_STANDARD_META, type InboxVyLyDraftPreview } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { isZeroAmount } from '../lib/decimal.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';

function stageKey(stage: 'pre_due_3d' | 'due' | 'overdue') {
  if (stage === 'pre_due_3d') return 'vyLyDraftStagePreDue';
  if (stage === 'due') return 'vyLyDraftStageDue';
  return 'vyLyDraftStageOverdue';
}

function riskBandKey(band: 'low_risk' | 'needs_review' | 'high_risk' | 'no_data') {
  if (band === 'high_risk') return 'vyLyDraftRiskBandHigh';
  if (band === 'needs_review') return 'vyLyDraftRiskBandReview';
  if (band === 'no_data') return 'vyLyDraftRiskBandNoData';
  return 'vyLyDraftRiskBandLow';
}

function varianceStatusKey(status: 'missing_bill' | 'price_spike' | 'on_track' | 'inactive') {
  if (status === 'missing_bill') return 'vyLyDraftRecurringMissing';
  if (status === 'price_spike') return 'vyLyDraftRecurringSpike';
  if (status === 'on_track') return 'vyLyDraftRecurringOnTrack';
  return 'vyLyDraftRecurringInactive';
}

function severityLabelKey(severity: 'high' | 'medium' | 'low') {
  if (severity === 'high') return 'vyLyDraftSeverityHigh';
  if (severity === 'medium') return 'vyLyDraftSeverityMedium';
  return 'vyLyDraftSeverityLow';
}

export function VyLyDraftProposalCard({
  draft,
  slug,
  pending = true,
}: {
  draft: InboxVyLyDraftPreview;
  slug: string;
  pending?: boolean | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const tVat = useTranslations('vat');
  const tBooksHealth = useTranslations('booksHealth');
  const tCitEvidence = useTranslations('citEvidence');
  const tUnusualRules = useTranslations('financeOverview.unusual.intelligence.filters');
  const tAgingBand = useTranslations('financeOverview.receivableReview.band');
  const f = useFormat();
  const isAr = draft.draftType === 'ar_reminder_drafts';
  const isAp = draft.draftType === 'ap_payout_batch_draft';
  const isTaxRisk = draft.draftType === 'tax_risk_audit_brief';
  const isRecurring = draft.draftType === 'recurring_expense_draft_pack';
  const isVatTie = draft.draftType === 'vat_tie_audit_brief';
  const isBankTriage = draft.draftType === 'bank_unmatched_triage_pack';
  const isBooksHealth = draft.draftType === 'books_health_and_unusual_entries_pack';
  const isBadDebtCash = draft.draftType === 'bad_debt_and_cash_forecast_pack';
  const isCitExpense = draft.draftType === 'cit_evidence_and_expense_variance_pack';
  const isWcInventory = draft.draftType === 'working_capital_and_inventory_health_pack';
  const isTaxFiling = draft.draftType === 'tax_filing_and_purchase_reconcile_pack';
  const isCloseIntel = draft.draftType === 'close_intelligence_and_cap_guard_pack';
  const isReconcileSync = draft.draftType === 'reconciliation_requests_and_sync_health_pack';

  const sourceLabel = isAr
    ? t('vyLyDraftArCardSource')
    : isAp
      ? t('vyLyDraftApCardSource')
      : isTaxRisk
        ? t('vyLyDraftTaxRiskCardSource')
        : isVatTie
          ? t('vyLyDraftVatTieCardSource')
          : isBankTriage
            ? t('vyLyDraftBankTriageCardSource')
            : isBooksHealth
              ? t('vyLyDraftBooksHealthCardSource')
              : isBadDebtCash
                ? t('vyLyDraftBadDebtCashCardSource')
                : isCitExpense
                  ? t('vyLyDraftCitExpenseCardSource')
                  : isWcInventory
                    ? t('vyLyDraftWcInventoryCardSource')
                    : isTaxFiling
                      ? t('vyLyDraftTaxFilingCardSource')
                      : isCloseIntel
                        ? t('vyLyDraftCloseIntelCardSource')
                        : isReconcileSync
                          ? t('vyLyDraftReconcileSyncCardSource')
                          : t('vyLyDraftRecurringCardSource');
  const noSideEffectsLabel = isAr
    ? t('vyLyDraftArNoSideEffects')
    : isAp
      ? t('vyLyDraftApNoSideEffects')
      : isTaxRisk
        ? t('vyLyDraftTaxRiskNoSideEffects')
        : isVatTie
          ? t('vyLyDraftVatTieNoSideEffects')
          : isBankTriage
            ? t('vyLyDraftBankTriageNoSideEffects')
            : isBooksHealth
              ? t('vyLyDraftBooksHealthNoSideEffects')
              : isBadDebtCash
                ? t('vyLyDraftBadDebtCashNoSideEffects')
                : isCitExpense
                  ? t('vyLyDraftCitExpenseNoSideEffects')
                  : isWcInventory
                    ? t('vyLyDraftWcInventoryNoSideEffects')
                    : isTaxFiling
                      ? t('vyLyDraftTaxFilingNoSideEffects')
                      : isCloseIntel
                        ? t('vyLyDraftCloseIntelNoSideEffects')
                        : isReconcileSync
                          ? t('vyLyDraftReconcileSyncNoSideEffects')
                          : t('vyLyDraftRecurringNoSideEffects');

  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="vy-ly-draft-proposal-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CoworkerAttribution
          showIcon={false}
          badgeLabel={pending ? t('vyLyDraftAckOnlyBadge') : undefined}
          source={sourceLabel}
        />
        {draft.taintedAiInput && (
          <Badge variant="outline" data-testid="vy-ly-draft-tainted-badge">
            {t('vyLyDraftAiTainted')}
          </Badge>
        )}
      </div>

      <p
        className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-foreground"
        role="note"
        data-testid="vy-ly-draft-no-side-effects-note"
      >
        {noSideEffectsLabel}
      </p>

      <dl className="grid gap-4 sm:grid-cols-4">
        <div>
          <dt className="text-xs text-subtle-foreground">{t('vyLyDraftAsOfDate')}</dt>
          <dd className="mt-1 text-sm font-medium text-foreground tabular-nums">{f.date(draft.asOfDate)}</dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">{t('vyLyDraftItemCount')}</dt>
          <dd className="mt-1 text-sm font-medium text-foreground tabular-nums">
            {isBankTriage && draft.totalOpenCount !== undefined && draft.totalOpenCount > draft.itemCount
              ? `${draft.itemCount}/${draft.totalOpenCount}`
              : isBooksHealth && draft.unusualMoreHits > 0
                ? `${draft.itemCount}/${draft.itemCount + draft.unusualMoreHits}`
                : draft.itemCount}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">
            {isTaxRisk
              ? t('vyLyDraftTaxRiskScoreLabel')
              : isBooksHealth
                ? t('vyLyDraftBooksHealthScoreLabel')
                : isVatTie
                  ? t('vyLyDraftVatTieDiffLabel')
                  : isBadDebtCash
                    ? t('vyLyDraftBadDebtExposureLabel')
                    : isCitExpense
                      ? t('vyLyDraftCitExpenseExposureLabel')
                      : isWcInventory
                        ? t('vyLyDraftWcInventoryExposureLabel')
                        : isTaxFiling
                          ? t('vyLyDraftTaxFilingExposureLabel')
                          : isCloseIntel
                            ? t('vyLyDraftCloseIntelExposureLabel')
                            : isReconcileSync
                              ? t('vyLyDraftReconcileSyncScopeLabel')
                              : t('vyLyDraftTotalAmount')}
          </dt>
          <dd className="mt-1 text-base font-semibold text-foreground tabular-nums">
            {isTaxRisk
              ? draft.hasData && draft.riskBand !== 'no_data'
                ? `${draft.score}/100`
                : '-/100'
              : isBooksHealth
                ? draft.hasData && draft.band !== 'no_data'
                  ? `${draft.score}/100`
                  : '-/100'
                : isReconcileSync
                  ? ACCOUNTING_STANDARD_META[draft.regime].shortLabel
                  : f.money(draft.totalAmount, draft.currency)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">
            {isAr
              ? t('vyLyDraftStageLabel')
              : isTaxRisk
                ? t('vyLyDraftRiskBandLabel')
                : isBooksHealth
                  ? t('vyLyDraftBooksHealthBandLabel')
                  : isBadDebtCash
                    ? t('vyLyDraftBadDebtAccountsLabel')
                    : isCitExpense
                      ? t('vyLyDraftPeriodLabel')
                      : isWcInventory
                        ? t('vyLyDraftPeriodLabel')
                        : isTaxFiling
                          ? t('vyLyDraftPeriodLabel')
                          : isCloseIntel
                            ? t('vyLyDraftMonthLabel')
                            : isReconcileSync
                              ? t('vyLyDraftDispatchKey')
                              : isRecurring
                    ? t('vyLyDraftMonthLabel')
                    : isVatTie
                      ? t('vyLyDraftPeriodLabel')
                      : isBankTriage
                        ? t('vyLyDraftSuggestedCountLabel')
                        : t('vyLyDraftDispatchKey')}
          </dt>
          <dd className="mt-1 text-sm font-medium text-foreground break-all">
            {isAr
              ? t(stageKey(draft.stage))
              : isTaxRisk
                ? t(riskBandKey(draft.riskBand))
                : isBooksHealth
                  ? tBooksHealth(`bands.${draft.band}`)
                  : isBadDebtCash
                    ? `${ACCOUNTING_STANDARD_META[draft.regime].shortLabel} · ${draft.badDebt.provisionAccount}/${draft.badDebt.expenseAccount}`
                    : isCitExpense
                      ? `${draft.period} · ${ACCOUNTING_STANDARD_META[draft.regime].shortLabel}`
                      : isWcInventory
                        ? `${draft.period} · ${ACCOUNTING_STANDARD_META[draft.regime].shortLabel}`
                        : isTaxFiling
                          ? `${draft.period} · ${ACCOUNTING_STANDARD_META[draft.regime].shortLabel}`
                          : isCloseIntel
                            ? `${draft.month} · ${ACCOUNTING_STANDARD_META[draft.regime].shortLabel}`
                            : isReconcileSync
                              ? draft.dispatchKey
                              : isRecurring
                    ? draft.month
                    : isVatTie
                      ? draft.period
                      : isBankTriage
                        ? String(draft.suggestedCount)
                        : draft.dispatchKey}
          </dd>
        </div>
      </dl>

      {isAr && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftArItemsHeading')}</p>
          <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftCustomerCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftStageLabel')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftInvoicesCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftAmountCol')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {draft.items.map((item) => (
                <TableRow key={item.partyId}>
                  <TableCell className="px-0 py-2 text-foreground">
                    <div className="font-medium">{item.partyName ?? item.partyId}</div>
                    {item.note && <div className="mt-0.5 text-xs text-subtle-foreground">{item.note}</div>}
                  </TableCell>
                  <TableCell className="px-2 py-2 text-muted-foreground">
                    {t(stageKey(item.stage))} · {t('vyLyDraftNoticeLevel', { level: String(item.level) })}
                  </TableCell>
                  <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                    {item.invoiceCount}
                  </TableCell>
                  <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                    {f.money(item.total, item.currency)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {isAp && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftApItemsHeading')}</p>
          <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftVendorCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftInvoiceNumberCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftDueDateCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftAmountCol')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {draft.items.map((item) => (
                <TableRow key={item.supplierPaymentId}>
                  <TableCell className="px-0 py-2 font-medium text-foreground">
                    {item.partyName ?? item.partyId}
                  </TableCell>
                  <TableCell className="px-2 py-2 font-mono text-xs text-foreground">
                    {item.invoiceNumber}
                  </TableCell>
                  <TableCell className="px-2 py-2 text-muted-foreground tabular-nums">
                    {item.dueDate ? f.date(item.dueDate) : t('vyLyDraftNoDueDate')}
                  </TableCell>
                  <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                    {f.money(item.amount, item.currency)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {isTaxRisk && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftTaxRiskItemsHeading')}</p>
          {draft.items.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">{t('vyLyDraftTaxRiskNoFindings')}</p>
          ) : (
            <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
              <TableHeader>
                <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                  <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftFindingCodeCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftSeverityCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                    {t('vyLyDraftCountCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                    {t('vyLyDraftAmountCol')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {draft.items.map((item) => (
                  <TableRow key={`${item.pair}-${item.code}`}>
                    <TableCell className="px-0 py-2 text-foreground">
                      <div className="font-mono text-xs font-medium">{item.code}</div>
                      {item.explanationDraft && (
                        <div className="mt-1 text-xs text-subtle-foreground">{item.explanationDraft}</div>
                      )}
                    </TableCell>
                    <TableCell className="px-2 py-2 text-muted-foreground">
                      <Badge variant={item.severity === 'high' ? 'destructive' : item.severity === 'medium' ? 'warning' : 'outline'}>
                        {t(severityLabelKey(item.severity))}
                      </Badge>
                    </TableCell>
                    <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                      {item.count}
                    </TableCell>
                    <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                      {item.amount ? f.money(item.amount, draft.currency) : '-'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      )}

      {isRecurring && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftRecurringItemsHeading')}</p>
          <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftAccountCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftStatusCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftExpectedCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftPostedCol')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {draft.items.map((item) => (
                <TableRow key={item.templateId}>
                  <TableCell className="px-0 py-2 font-mono text-xs text-foreground">
                    {item.expenseAccount} / {item.cashAccount}
                  </TableCell>
                  <TableCell className="px-2 py-2 text-muted-foreground">
                    <Badge variant={item.varianceStatus === 'missing_bill' ? 'warning' : 'outline'}>
                      {t(varianceStatusKey(item.varianceStatus))}
                    </Badge>
                  </TableCell>
                  <TableCell className="px-2 py-2 text-right font-medium text-foreground tabular-nums">
                    {f.money(item.expectedAmount, item.currency)}
                  </TableCell>
                  <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                    {f.money(item.postedAmount, item.currency)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {isVatTie && (
        <div className="space-y-3">
          <dl className="grid gap-3 rounded-md border border-border p-3 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-subtle-foreground">{t('vyLyDraftVatIndicator22')}</dt>
              <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                {f.money(draft.indicator22, draft.currency)}
              </dd>
            </div>
            <div>
              <dt className="text-subtle-foreground">{t('vyLyDraftVatIndicator24')}</dt>
              <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                {f.money(draft.indicator24, draft.currency)}
              </dd>
            </div>
            <div>
              <dt className="text-subtle-foreground">{t('vyLyDraftVatIndicator35')}</dt>
              <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                {f.money(draft.indicator35, draft.currency)}
              </dd>
            </div>
          </dl>
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-md border border-border px-3 py-2">
              <div className="font-medium text-foreground">{t('vyLyDraftVatInputTie')}</div>
              <div className="mt-1 text-muted-foreground tabular-nums">
                {t('vyLyDraftVatTieRow', {
                  working: f.money(draft.inputTie.working, draft.currency),
                  ledger: f.money(draft.inputTie.ledger, draft.currency),
                  diff: f.money(draft.inputTie.difference, draft.currency),
                })}
              </div>
            </div>
            <div className="rounded-md border border-border px-3 py-2">
              <div className="font-medium text-foreground">{t('vyLyDraftVatOutputTie')}</div>
              <div className="mt-1 text-muted-foreground tabular-nums">
                {t('vyLyDraftVatTieRow', {
                  working: f.money(draft.outputTie.working, draft.currency),
                  ledger: f.money(draft.outputTie.ledger, draft.currency),
                  diff: f.money(draft.outputTie.difference, draft.currency),
                })}
              </div>
            </div>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftVatFlaggedHeading')}</p>
            {draft.items.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">{t('vyLyDraftVatNoFlagged')}</p>
            ) : (
              <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftInvoiceNumberCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftDirectionCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftWarningsCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftAmountCol')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.items.map((item) => (
                    <TableRow key={item.documentId}>
                      <TableCell className="px-0 py-2 font-mono text-xs text-foreground">
                        {item.series} {item.number}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-muted-foreground">
                        {item.direction === 'purchase' ? t('vyLyDraftDirPurchase') : t('vyLyDraftDirSale')}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-xs text-muted-foreground">
                        <div className="flex flex-wrap gap-1">
                          {item.warnings.map((w) => (
                            <Badge key={w} variant="warning" className="h-auto whitespace-normal text-left leading-snug">
                              {tVat(`warnings.${w}`)}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                        {f.money(item.vatAmount, draft.currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      )}

      {isBankTriage && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftBankTriageHeading')}</p>
          <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftDateCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftAccountCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('vyLyDraftSuggestedAccountCol')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                  {t('vyLyDraftAmountCol')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {draft.items.map((item) => (
                <TableRow key={item.bankLineId}>
                  <TableCell className="px-0 py-2 text-foreground tabular-nums">
                    {f.date(item.date)}
                  </TableCell>
                  <TableCell className="px-2 py-2 font-mono text-xs text-foreground">
                    {item.bankAccount} · {item.direction === 'in' ? t('vyLyDraftDirIn') : t('vyLyDraftDirOut')}
                  </TableCell>
                  <TableCell className="px-2 py-2 text-xs text-foreground">
                    {item.suggestedAccountCode ? (
                      <span className="font-mono">
                        {item.suggestedAccountCode}
                        {item.suggestedAccountName ? ` - ${item.suggestedAccountName}` : ''}
                      </span>
                    ) : item.suggestionSource === 'party_match' ? (
                      <span className="text-muted-foreground">{t('vyLyDraftPartyMatchHint')}</span>
                    ) : (
                      <span className="text-muted-foreground">{t('vyLyDraftNoSuggestion')}</span>
                    )}
                  </TableCell>
                  <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                    {f.money(item.amount, item.currency)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {isBooksHealth && (
        <div className="space-y-3">
          {draft.priorityHintText && (
            <p className="text-xs text-muted-foreground">{draft.priorityHintText}</p>
          )}
          <div>
            <p className="text-xs font-medium text-muted-foreground">
              {t('vyLyDraftBooksHealthChecksHeading', { month: draft.month })}
            </p>
            <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
              <TableHeader>
                <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                  <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftBooksHealthCheckCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftSeverityCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                    {t('vyLyDraftCountCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                    {t('vyLyDraftBooksHealthPointsCol')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {draft.checks.map((check) => (
                  <TableRow key={check.key}>
                    <TableCell className="px-0 py-2 text-foreground">
                      {tBooksHealth(`items.${check.key}`)}
                    </TableCell>
                    <TableCell className="px-2 py-2">
                      <Badge
                        variant={
                          check.severity === 'critical'
                            ? 'destructive'
                            : check.severity === 'warning'
                              ? 'warning'
                              : 'outline'
                        }
                      >
                        {check.severity === 'critical'
                          ? t('vyLyDraftSeverityHigh')
                          : check.severity === 'warning'
                            ? t('vyLyDraftSeverityMedium')
                            : t('vyLyDraftBooksHealthOk')}
                      </Badge>
                    </TableCell>
                    <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                      {check.count}
                    </TableCell>
                    <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                      {check.weightDeducted > 0 ? `-${check.weightDeducted}` : '0'}/{check.maxWeight}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">
              {t('vyLyDraftBooksHealthUnusualHeading')}
            </p>
            {draft.items.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">
                {draft.unusualReviewedCount > 0
                  ? t('vyLyDraftBooksHealthAllReviewed')
                  : t('vyLyDraftBooksHealthNoUnusual')}
              </p>
            ) : (
              <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftDateCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftBooksHealthRuleCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftAccountCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftAmountCol')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.items.map((item) => (
                    <TableRow key={`${item.rule}-${item.entryId}`}>
                      <TableCell className="px-0 py-2 text-foreground tabular-nums">
                        {f.date(item.entryDate)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-xs text-foreground">
                        {tUnusualRules(item.rule)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-xs text-foreground">
                        {item.accountCode ? (
                          <>
                            <span className="font-mono">{item.accountCode}</span>
                            {item.accountName ? ` - ${item.accountName}` : ''}
                          </>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                        {f.money(item.amount, draft.currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {draft.unusualMoreHits > 0 && (
              <p className="mt-2 text-xs text-subtle-foreground">
                {t('vyLyDraftBooksHealthMoreHits', { count: String(draft.unusualMoreHits) })}
              </p>
            )}
            {draft.unusualReviewedCount > 0 && (
              <p className="mt-1 text-xs text-subtle-foreground">
                {t('vyLyDraftBooksHealthReviewedCount', { count: String(draft.unusualReviewedCount) })}
              </p>
            )}
          </div>
        </div>
      )}

      {isBadDebtCash && (
        <div className="space-y-3">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}
          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftBadDebtSummaryHeading', {
                  provision: draft.badDebt.provisionAccount,
                  expense: draft.badDebt.expenseAccount,
                })}
              </span>
              <div className="flex flex-wrap gap-1">
                <Badge
                  variant={
                    draft.badDebt.provisionKind === 'top_up'
                      ? 'warning'
                      : draft.badDebt.provisionKind === 'release'
                        ? 'secondary'
                        : 'outline'
                  }
                >
                  {draft.badDebt.provisionKind === 'top_up'
                    ? t('vyLyDraftBadDebtKindTopUp')
                    : draft.badDebt.provisionKind === 'release'
                      ? t('vyLyDraftBadDebtKindRelease')
                      : t('vyLyDraftBadDebtKindNone')}
                </Badge>
                {draft.badDebt.ruleExpired && (
                  <Badge variant="warning">{t('vyLyDraftBadDebtRuleExpired')}</Badge>
                )}
              </div>
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftBadDebtRequiredLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.badDebt.requiredProvision, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftBadDebtBookedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.badDebt.bookedProvision, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftBadDebtDiffLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.badDebt.provisionDifference, draft.currency)}
                </dd>
              </div>
            </dl>
            <p className="text-subtle-foreground">{draft.badDebt.ruleSource}</p>
            {!isZeroAmount(draft.badDebt.undatedReceivables) && (
              <p className="text-warning" data-testid="vy-ly-bad-debt-undated">
                {t('vyLyDraftBadDebtUndated', {
                  amount: f.money(draft.badDebt.undatedReceivables, draft.currency),
                })}
              </p>
            )}
            {draft.badDebt.truncated && (
              <p className="text-warning">{t('vyLyDraftBadDebtTruncated')}</p>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftBadDebtBucketsHeading')}</p>
            {draft.badDebt.buckets.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">{t('vyLyDraftBadDebtNoBuckets')}</p>
            ) : (
              <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftBadDebtBandCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCountCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftAmountCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftBadDebtRateCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftBadDebtRequiredLabel')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.badDebt.buckets.map((bucket) => (
                    <TableRow key={bucket.band}>
                      <TableCell className="px-0 py-2 text-foreground">
                        {tAgingBand(bucket.band)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                        {bucket.invoiceCount}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                        {f.money(bucket.amountDue, draft.currency)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right text-muted-foreground tabular-nums">
                        {bucket.referencePercent ? `${bucket.referencePercent}%` : '-'}
                      </TableCell>
                      <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                        {f.money(bucket.requiredProvision, draft.currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t('vyLyDraftCashForecastHeading')}</span>
              {draft.cashForecast.hasDipAlert && (
                <Badge variant="destructive">{t('vyLyDraftCashDipBadge')}</Badge>
              )}
            </div>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCashOpeningLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.cashForecast.openingCash, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCashDay30Label')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.cashForecast.day30Balance, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCashDay90Label')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.cashForecast.day90Balance, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCashLowLabel', { date: f.date(draft.cashForecast.lowDate) })}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.cashForecast.lowBalance, draft.currency)}
                </dd>
              </div>
            </dl>
            {!isZeroAmount(draft.cashForecast.overdueReceiptsNotCounted) && (
              <p className="text-warning" data-testid="vy-ly-cash-overdue-excluded">
                {t('vyLyDraftCashOverdueNotCounted', {
                  amount: f.money(draft.cashForecast.overdueReceiptsNotCounted, draft.currency),
                })}
              </p>
            )}
            {!isZeroAmount(draft.cashForecast.unlinkedReceivablesNotCounted) && (
              <p className="text-warning" data-testid="vy-ly-cash-unlinked-excluded">
                {t('vyLyDraftCashUnlinkedNotCounted', {
                  amount: f.money(draft.cashForecast.unlinkedReceivablesNotCounted, draft.currency),
                })}
              </p>
            )}
            {draft.cashForecast.truncated && (
              <p className="text-warning">{t('vyLyDraftCashTruncated')}</p>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('vyLyDraftCashShortfallWeeksHeading')}</p>
            {draft.cashForecast.shortfallWeeks.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">{t('vyLyDraftCashNoShortfall')}</p>
            ) : (
              <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftCashWeekCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftDateCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCashMinBalanceCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCashShortfallCol')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.cashForecast.shortfallWeeks.map((week) => (
                    <TableRow key={week.week}>
                      <TableCell className="px-0 py-2 font-medium text-foreground tabular-nums">
                        {t('vyLyDraftCashWeekValue', { week: String(week.week) })}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-muted-foreground tabular-nums">
                        {f.date(week.minDate)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right text-destructive tabular-nums">
                        {f.money(week.minBalance, draft.currency)}
                      </TableCell>
                      <TableCell className="px-0 py-2 text-right font-medium text-foreground tabular-nums">
                        {f.money(week.shortfall, draft.currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      )}

      {isCitExpense && (
        <div className="space-y-3">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}
          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftCitEvidenceSummaryHeading', { period: draft.period })}
              </span>
              {draft.citEvidence.sourceTruncated && (
                <Badge variant="warning">{t('vyLyDraftCitEvidenceTruncated')}</Badge>
              )}
            </div>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCitEvidenceScannedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.citEvidence.scannedDocumentCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCitEvidenceFlaggedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.citEvidence.flaggedInvoiceCount} ({draft.citEvidence.incompleteInvoiceCount})
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCitEvidenceMissingItemsLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.citEvidence.missingItemCount}/{draft.citEvidence.totalRequiredItems}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCitEvidenceExposureLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.citEvidence.totalCitExposure, draft.currency)}
                </dd>
              </div>
            </dl>
            {draft.currency !== 'VND' ? (
              <p className="text-subtle-foreground" data-testid="vy-ly-cit-skipped-non-vnd">
                {t('vyLyDraftCitEvidenceSkippedNonVnd', { currency: draft.currency })}
              </p>
            ) : draft.citEvidence.categories.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {draft.citEvidence.categories.map((cat) => (
                  <Badge key={cat.category} variant="outline" className="tabular-nums">
                    {tCitEvidence(`categories.${cat.category}`)}: {cat.invoiceCount}
                  </Badge>
                ))}
              </div>
            ) : draft.citEvidence.sourceTruncated ? (
              <p className="text-subtle-foreground">{t('vyLyDraftCitEvidenceTruncatedNoMatches')}</p>
            ) : (
              <p className="text-subtle-foreground">{t('vyLyDraftCitEvidenceClean')}</p>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">
              {t('vyLyDraftExpenseVarianceHeading', { month: draft.expenseVariance.month })}
            </p>
            {draft.expenseVariance.missingPrevious && draft.expenseVariance.missingAverage ? (
              <p className="mt-2 text-sm text-warning" data-testid="vy-ly-expense-variance-no-basis">
                {t('vyLyDraftExpenseVarianceNoBasis')}
              </p>
            ) : (
              <>
                {(draft.expenseVariance.missingPrevious || draft.expenseVariance.missingAverage) && (
                  <p className="mt-1 text-xs text-warning" data-testid="vy-ly-expense-variance-partial-basis">
                    {t('vyLyDraftExpenseVariancePartialBasis')}
                  </p>
                )}
                {draft.expenseVariance.lines.length === 0 ? (
                  <p className="mt-2 text-sm text-muted-foreground">
                    {t('vyLyDraftExpenseVarianceEmpty')}
                  </p>
                ) : (
              <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                      {t('vyLyDraftAccountCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftExpenseActualCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftExpenseChangeCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftExpensePercentCol')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.expenseVariance.lines.map((line) => (
                    <TableRow key={line.accountCode}>
                      <TableCell className="px-0 py-2 text-xs text-foreground">
                        <span className="font-mono">{line.accountCode}</span>
                        {line.accountName ? ` - ${line.accountName}` : ''}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right font-medium text-foreground tabular-nums">
                        {f.money(line.amount, draft.currency)}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right text-foreground tabular-nums">
                        {line.changeAmount !== null ? f.money(line.changeAmount, draft.currency) : '-'}
                      </TableCell>
                      <TableCell className="px-0 py-2 text-right text-muted-foreground tabular-nums">
                        {line.percent !== null
                          ? `${line.direction === 'up' ? '+' : '-'}${line.percent}%`
                          : line.isNew
                            ? t('vyLyDraftExpenseNewBadge')
                            : '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
              </>
            )}
            {draft.expenseVariance.moreFlagged > 0 && (
              <p className="mt-2 text-xs text-subtle-foreground">
                {t('vyLyDraftExpenseVarianceMore', { count: String(draft.expenseVariance.moreFlagged) })}
              </p>
            )}
          </div>
        </div>
      )}

      {isWcInventory && (
        <div className="space-y-3" data-testid="vy-ly-wc-inventory-section">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}
          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftWcHeading', { period: draft.period })}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {draft.workingCapital.concentration.anyHighConcentration && (
                  <Badge variant="warning">{t('vyLyDraftWcHighConcentrationBadge')}</Badge>
                )}
                {draft.workingCapital.truncated && (
                  <Badge variant="warning">{t('vyLyDraftWcTruncated')}</Badge>
                )}
              </div>
            </div>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcDsoLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.dsoDays !== null ? `${draft.workingCapital.dsoDays}d` : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcDpoLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.dpoDays !== null ? `${draft.workingCapital.dpoDays}d` : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcDioLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.dioDays !== null
                    ? `${draft.workingCapital.dioDays}d`
                    : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcCccLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.cashConversionCycleDays !== null
                    ? `${draft.workingCapital.cashConversionCycleDays}d`
                    : '-'}
                </dd>
              </div>
            </dl>
            <dl className="grid gap-3 border-t pt-2 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcTop3ArLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.concentration.customerArTop3SharePct}%
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcTop3ApLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.concentration.supplierApTop3SharePct}%
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcWatchlistLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.workingCapital.watchlist.totalCount} ({draft.workingCapital.watchlist.criticalCount})
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftWcOverdueArLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.workingCapital.arOverdueTotal, draft.currency)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftInvHeading', { tag: draft.inventoryHealth.provision.proposalTag })}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {draft.inventoryHealth.glSubledgerMismatch && (
                  <Badge variant="warning">{t('vyLyDraftInvMismatchBadge')}</Badge>
                )}
                {draft.inventoryHealth.provision.hasPendingProposal && (
                  <Badge variant="outline">{t('vyLyDraftInvPendingProposalBadge')}</Badge>
                )}
                {draft.inventoryHealth.itemsTruncated && (
                  <Badge variant="warning">{t('vyLyDraftInvTruncated')}</Badge>
                )}
              </div>
            </div>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftInvSlowDeadLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.inventoryHealth.slowDeadTotalCount} · {f.money(draft.inventoryHealth.slowDeadTotalValue, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftInvDead180Label')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.inventoryHealth.dead180PlusCount} · {f.money(draft.inventoryHealth.dead180PlusValue, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">
                  {t('vyLyDraftInvProvisionLabel', { account: draft.inventoryHealth.provision.provisionAccount })}
                </dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.inventoryHealth.provision.existingBalance, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftInvAnomaliesLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.inventoryHealth.negativeStockCount}/{draft.inventoryHealth.unpricedCount}
                </dd>
              </div>
            </dl>
            <p className="text-subtle-foreground">
              {draft.inventoryHealth.provision.readyForProposal
                ? t('vyLyDraftInvProvisionReady', {
                    expense: draft.inventoryHealth.provision.expenseAccount,
                    provision: draft.inventoryHealth.provision.provisionAccount,
                  })
                : t('vyLyDraftInvProvisionBlocked')}
            </p>
          </div>
        </div>
      )}

      {isTaxFiling && (
        <div className="space-y-3" data-testid="vy-ly-tax-filing-section">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftTaxFilingMissingHeading', { period: draft.period })}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {draft.missingInvoices.periodsSkippedTooLarge > 0 && (
                  <Badge variant="warning">
                    {t('vyLyDraftTaxFilingPeriodsSkippedBadge', {
                      count: String(draft.missingInvoices.periodsSkippedTooLarge),
                    })}
                  </Badge>
                )}
                {draft.missingInvoices.missingTotalUnknownCount > 0 && (
                  <Badge variant="outline">
                    {t('vyLyDraftTaxFilingUnknownTotalBadge', {
                      count: String(draft.missingInvoices.missingTotalUnknownCount),
                    })}
                  </Badge>
                )}
              </div>
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingListsDoneLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.missingInvoices.listDoneCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingMissingCountLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.missingInvoices.missingCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingMissingTotalLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.missingInvoices.missingTotal, draft.currency)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftTaxFilingCitHeading', { quarter: draft.citQuarter })}
              </span>
              {draft.citEstimate.skippedReason !== null ? (
                <Badge variant="outline">
                  {t(`vyLyDraftTaxFilingCitSkip.${draft.citEstimate.skippedReason}`)}
                </Badge>
              ) : draft.citEstimate.quarterEnded === false ? (
                <Badge variant="outline">{t('vyLyDraftTaxFilingQuarterInProgress')}</Badge>
              ) : null}
            </div>
            {draft.citEstimate.skippedReason === null && (
              <dl className="grid gap-3 sm:grid-cols-4">
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingCitEstYtdLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {f.money(draft.citEstimate.estimateYtd ?? '0', draft.currency)}
                    {draft.citEstimate.ratePercent ? ` (${draft.citEstimate.ratePercent}%)` : ''}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingCitBooked3334Label')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {f.money(draft.citEstimate.booked3334YearCredit ?? '0', draft.currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingCitToBookLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {f.money(draft.citEstimate.toBook ?? '0', draft.currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingCitProfitYtdLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {f.money(draft.citEstimate.profitYtd ?? '0', draft.currency)}
                  </dd>
                </div>
              </dl>
            )}
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftTaxFilingFctHeading')}
              </span>
              <Badge variant={draft.fct.filingStatus === 'receipt_stored' ? 'default' : 'outline'}>
                {t(`vyLyDraftTaxFilingStatus.${draft.fct.filingStatus}`)}
              </Badge>
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingFctAssessedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.fct.assessedTaxTotal, draft.currency)} ({draft.fct.draftCount}/{draft.fct.postedCount})
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingFctUnassessedCountLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.fct.unassessedCandidateCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftTaxFilingFctUnassessedTotalLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.fct.unassessedCandidateTotal, draft.currency)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftTaxFilingReceiptsHeading', {
                  stored: String(draft.receipts.storedKindCount),
                  total: String(draft.receipts.totalKindCount),
                })}
              </span>
            </div>
            <Table className="[&_td]:whitespace-normal">
              <TableHeader>
                <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                  <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftTaxFilingReturnKindCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftPeriodLabel')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                    {t('vyLyDraftTaxFilingStatusCol')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                    {t('vyLyDraftTaxFilingLatestDateCol')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {draft.receipts.statuses.map((row) => (
                  <TableRow key={row.returnKind}>
                    <TableCell className="px-0 py-1.5 font-medium text-foreground">
                      {t(`vyLyDraftTaxFilingReturnKinds.${row.returnKind}`)}
                    </TableCell>
                    <TableCell className="px-2 py-1.5 text-muted-foreground tabular-nums">
                      {row.basisPeriod}
                    </TableCell>
                    <TableCell className="px-2 py-1.5">
                      <Badge variant={row.status === 'receipt_stored' ? 'default' : 'outline'}>
                        {t(`vyLyDraftTaxFilingStatus.${row.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell className="px-0 py-1.5 text-right text-muted-foreground tabular-nums">
                      {row.latestSubmittedOn ? f.date(row.latestSubmittedOn) : '-'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {isCloseIntel && (
        <div className="space-y-3" data-testid="vy-ly-close-intel-section">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}

          {draft.stockClose1381.applies && (
            <div
              role="note"
              data-testid="vy-ly-close-intel-1381-warning"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs"
            >
              <span className="font-medium text-foreground">
                {t('vyLyDraftCloseIntel1381WarningLabel')}
              </span>
              <Badge variant="warning" className="tabular-nums">
                {f.money(draft.stockClose1381.balance1381, draft.currency)}
              </Badge>
            </div>
          )}

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftCloseIntelVarianceHeading')}
              </span>
              {draft.varianceMemo.skippedReason !== null ? (
                <Badge variant="warning">{t('vyLyDraftCloseIntelSkippedTooLarge')}</Badge>
              ) : (
                <Badge variant={draft.varianceMemo.materialCount > 0 ? 'warning' : 'outline'}>
                  {t('vyLyDraftCloseIntelVarianceCounts', {
                    material: String(draft.varianceMemo.materialCount),
                    moderate: String(draft.varianceMemo.moderateCount),
                    aligned: String(draft.varianceMemo.alignedCount),
                  })}
                </Badge>
              )}
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelVarianceMaxDeltaLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.varianceMemo.maxAbsDeltaAmount, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelVarianceZeroBaseLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.varianceMemo.zeroBaselineCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelMissingSourcesLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.varianceMemo.missingSourceCount}
                </dd>
              </div>
            </dl>
            {draft.varianceMemo.flaggedItems.length > 0 && (
              <Table className="[&_td]:whitespace-normal" data-testid="vy-ly-close-intel-flagged-items">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto px-0 py-1 font-medium text-subtle-foreground">
                      {t('vyLyDraftCloseIntelCategoryCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCloseIntelBaselineCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-2 py-1 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCloseIntelCurrentCol')}
                    </TableHead>
                    <TableHead scope="col" className="h-auto px-0 py-1 text-right font-medium text-subtle-foreground">
                      {t('vyLyDraftCloseIntelDeltaCol')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.varianceMemo.flaggedItems.map((item, idx) => (
                    <TableRow key={`${item.lineKey}-${idx}`}>
                      <TableCell className="px-0 py-1 font-medium text-foreground">
                        {t(`vyLyDraftCloseIntelVarianceCategories.${item.lineKey}`)}
                      </TableCell>
                      <TableCell className="px-2 py-1 text-right text-muted-foreground tabular-nums">
                        {item.taxOrBaselineAmount !== null ? f.money(item.taxOrBaselineAmount, draft.currency) : '-'}
                      </TableCell>
                      <TableCell className="px-2 py-1 text-right text-muted-foreground tabular-nums">
                        {item.glOrCurrentAmount !== null ? f.money(item.glOrCurrentAmount, draft.currency) : '-'}
                      </TableCell>
                      <TableCell className="px-0 py-1 text-right font-medium text-foreground tabular-nums">
                        {item.deltaAmount !== null ? f.money(item.deltaAmount, draft.currency) : '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftCloseIntelTrendsHeading', {
                  months: String(draft.cashflowTaxTrends.lookbackMonths),
                })}
              </span>
              <Badge variant={draft.cashflowTaxTrends.highCount > 0 ? 'warning' : 'outline'}>
                {t('vyLyDraftCloseIntelTrendsAlerts', {
                  high: String(draft.cashflowTaxTrends.highCount),
                  medium: String(draft.cashflowTaxTrends.mediumCount),
                  low: String(draft.cashflowTaxTrends.lowCount),
                })}
              </Badge>
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelNetCashflowLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.cashflowTaxTrends.totalNetCashflow !== null
                    ? f.money(draft.cashflowTaxTrends.totalNetCashflow, draft.currency)
                    : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelNegStreakLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.cashflowTaxTrends.currentNegativeNetStreak} / {draft.cashflowTaxTrends.maxNegativeNetStreak}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelDsoDpoLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.cashflowTaxTrends.latestDsoDays ?? '-'} / {draft.cashflowTaxTrends.latestDpoDays ?? '-'}
                </dd>
              </div>
            </dl>
            {draft.cashflowTaxTrends.alertCodes.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1" data-testid="vy-ly-close-intel-alert-codes">
                {draft.cashflowTaxTrends.alertCodes.map((code) => (
                  <Badge key={code} variant="outline">
                    {t(`vyLyDraftCloseIntelAlertCodes.${code}`)}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftCloseIntelSummaryHeading')}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {draft.closeSummary.skippedReason !== null ? (
                  <Badge variant="warning">{t('vyLyDraftCloseIntelSkippedTooLarge')}</Badge>
                ) : (
                  <>
                    <Badge variant="outline">
                      {t(riskBandKey(draft.closeSummary.riskBand))}
                    </Badge>
                    <Badge variant={draft.closeSummary.periodLocked ? 'default' : 'outline'}>
                      {draft.closeSummary.periodLocked
                        ? t('vyLyDraftCloseIntelLocked')
                        : t('vyLyDraftCloseIntelUnlocked')}
                    </Badge>
                  </>
                )}
              </div>
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelRevenueLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.closeSummary.revenueTotal !== null
                    ? f.money(draft.closeSummary.revenueTotal, draft.currency)
                    : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelProfitLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.closeSummary.interimProfitLoss !== null
                    ? f.money(draft.closeSummary.interimProfitLoss, draft.currency)
                    : '-'}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelTotalTaxLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.closeSummary.totalTaxPayable !== null
                    ? f.money(draft.closeSummary.totalTaxPayable, draft.currency)
                    : '-'}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('vyLyDraftCloseIntelCapGuardHeading')}
              </span>
              {draft.capitalizationGuard.truncated && (
                <Badge variant="warning">{t('vyLyDraftCloseIntelTruncated')}</Badge>
              )}
            </div>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelCapCandidatesLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.capitalizationGuard.totalCandidates} ({draft.capitalizationGuard.tscdCount}/{draft.capitalizationGuard.prepaidCount})
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelCapAtRiskLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {f.money(draft.capitalizationGuard.totalAtRisk, draft.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftCloseIntelTbAttentionLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.tbRollForward.attentionRequiredCount}/{draft.tbRollForward.trackedAccountCount}
                </dd>
              </div>
            </dl>
            {draft.tbRollForward.attentionAccounts.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {draft.tbRollForward.attentionAccounts.map((acc) => (
                  <Badge key={acc.accountCode} variant="outline" className="font-mono tabular-nums">
                    {acc.displayAccountCode}: {f.money(acc.currentClosingNet, draft.currency)}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {isReconcileSync && (
        <div className="space-y-3" data-testid="vy-ly-reconcile-sync-section">
          {draft.reviewBrief && (
            <p className="text-xs text-muted-foreground">{draft.reviewBrief}</p>
          )}

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <span className="font-medium text-foreground">
              {t('vyLyDraftReconcileSyncBcHeading')}
            </span>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncTotalLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.balanceConfirmations.totalCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncAged7dLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.balanceConfirmations.agedOver7dCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncDisputedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.balanceConfirmations.disputedCount} ({draft.balanceConfirmations.triagePendingCount})
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncConfirmedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.balanceConfirmations.confirmedCount}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <span className="font-medium text-foreground">
              {t('vyLyDraftReconcileSyncDocHeading')}
            </span>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncOpenLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.documentRequests.openCount}/{draft.documentRequests.totalCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncOverdueLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.documentRequests.overdueCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncReceivedReviewLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.documentRequests.receivedPendingReviewCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncRemindDueLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.documentRequests.reminderDueCount}
                </dd>
              </div>
            </dl>
          </div>

          {draft.einvoiceNotices.applies && (
            <div
              className="space-y-2 rounded-md border border-border p-3 text-xs"
              data-testid="vy-ly-reconcile-sync-einvoice-section"
            >
              <span className="font-medium text-foreground">
                {t('vyLyDraftReconcileSyncEinvoiceHeading')}
              </span>
              <dl className="grid gap-3 sm:grid-cols-4">
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncPendingAnyLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {draft.einvoiceNotices.pendingAnyCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncBuyerTodoLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {draft.einvoiceNotices.buyerNoticeTodoCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncFormTodoLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {draft.einvoiceNotices.formTodoCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncCompletedLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {draft.einvoiceNotices.completedCount}
                  </dd>
                </div>
              </dl>
            </div>
          )}

          <div className="space-y-2 rounded-md border border-border p-3 text-xs">
            <span className="font-medium text-foreground">
              {t('vyLyDraftReconcileSyncMisaHeading')}
            </span>
            <dl className="grid gap-3 sm:grid-cols-4">
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncMisaQueuedSentLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.misaAmisSync.queuedCount + draft.misaAmisSync.sendingCount}/{draft.misaAmisSync.sentCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncMisaAcceptedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.misaAmisSync.acceptedCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncMisaRefusedFailedLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.misaAmisSync.refusedCount}/{draft.misaAmisSync.failedCount}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('vyLyDraftReconcileSyncMisaAmbiguousLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                  {draft.misaAmisSync.ambiguousCount} ({draft.misaAmisSync.agedAmbiguousOver3dCount})
                </dd>
              </div>
            </dl>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <span className="text-xs text-subtle-foreground font-mono">
          {t('vyLyDraftDispatchKey')}: {draft.dispatchKey}
        </span>
        {isAr && (
          <Link
            to="/$slug/payment-reminders"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenArScreen')}
          </Link>
        )}
        {isAp && (
          <Link
            to="/$slug/vendors"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenApScreen')}
          </Link>
        )}
        {isTaxRisk && (
          <Link
            to="/$slug/accounting/risk-control"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenTaxRiskScreen')}
          </Link>
        )}
        {isRecurring && (
          <Link
            to="/$slug/budgets"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenRecurringScreen')}
          </Link>
        )}
        {isVatTie && (
          <Link
            to="/$slug/vat"
            params={{ slug }}
            search={{ period: draft.period }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenVatScreen')}
          </Link>
        )}
        {isBankTriage && (
          <Link
            to="/$slug/bank"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenBankScreen')}
          </Link>
        )}
        {(isBooksHealth || isBadDebtCash || isCitExpense || isWcInventory) && (
          <Link
            to="/$slug/accounting"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenAccountingScreen')}
          </Link>
        )}
        {isWcInventory && (
          <Link
            to="/$slug/stock"
            params={{ slug }}
            className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('vyLyDraftOpenStockScreen')}
          </Link>
        )}
        {isTaxFiling && (() => {
          const period = draft.period?.trim();
          const legalEntityId = draft.legalEntityId?.trim();
          const taxFilingSearch = {
            ...(period ? { period } : {}),
            ...(legalEntityId ? { legalEntityId } : {}),
          };
          return (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/$slug/portal-invoices"
                params={{ slug }}
                search={taxFilingSearch}
                className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('vyLyDraftOpenPortalListScreen')}
              </Link>
              <Link
                to="/$slug/accounting/fct"
                params={{ slug }}
                search={taxFilingSearch}
                className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('vyLyDraftOpenFctScreen')}
              </Link>
              <Link
                to="/$slug/accounting/tax-calendar"
                params={{ slug }}
                search={taxFilingSearch}
                className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('vyLyDraftOpenTaxCalendarScreen')}
              </Link>
            </div>
          );
        })()}
        {isCloseIntel && (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/accounting/month-end"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenMonthEndScreen')}
            </Link>
            <Link
              to="/$slug/fixed-assets"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenFixedAssetsScreen')}
            </Link>
            <Link
              to="/$slug/stock"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenStockScreen')}
            </Link>
          </div>
        )}
        {isReconcileSync && (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/customers"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenCustomersScreen')}
            </Link>
            <Link
              to="/$slug/vendors"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenVendorsScreen')}
            </Link>
            <Link
              to="/$slug/bank"
              params={{ slug }}
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenBankScreen')}
            </Link>
            {draft.einvoiceNotices.applies && (
              <Link
                to="/$slug/sales-invoices"
                params={{ slug }}
                className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('vyLyDraftOpenSalesInvoicesScreen')}
              </Link>
            )}
            <Link
              to="/$slug/settings/connections"
              params={{ slug }}
              hash="integrations"
              className="inline-flex min-h-11 items-center rounded-sm px-2 text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('vyLyDraftOpenIntegrationsScreen')}
            </Link>
          </div>
        )}
      </div>
    </ProposalSurface>
  );
}
