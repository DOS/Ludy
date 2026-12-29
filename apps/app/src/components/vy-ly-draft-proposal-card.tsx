// SPDX-License-Identifier: AGPL-3.0-only
// Inbox R3 review-only card for Vy -> Ly draft action proposals (kind finance.vy_ly_action_draft, #13376).
// Approving records human review/acknowledgment only: ZERO ledger postings, ZERO outbound Email/Zalo/SMS sends,
// and ZERO bank transfers. Zero coworker chat buttons or switchers (DESIGN.md 1.1).
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { InboxVyLyDraftPreview } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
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
  const f = useFormat();
  const isAr = draft.draftType === 'ar_reminder_drafts';
  const isAp = draft.draftType === 'ap_payout_batch_draft';
  const isTaxRisk = draft.draftType === 'tax_risk_audit_brief';
  const isRecurring = draft.draftType === 'recurring_expense_draft_pack';

  const sourceLabel = isAr
    ? t('vyLyDraftArCardSource')
    : isAp
      ? t('vyLyDraftApCardSource')
      : isTaxRisk
        ? t('vyLyDraftTaxRiskCardSource')
        : t('vyLyDraftRecurringCardSource');
  const noSideEffectsLabel = isAr
    ? t('vyLyDraftArNoSideEffects')
    : isAp
      ? t('vyLyDraftApNoSideEffects')
      : isTaxRisk
        ? t('vyLyDraftTaxRiskNoSideEffects')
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
          <dd className="mt-1 text-sm font-medium text-foreground tabular-nums">{draft.itemCount}</dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">
            {isTaxRisk ? t('vyLyDraftTaxRiskScoreLabel') : t('vyLyDraftTotalAmount')}
          </dt>
          <dd className="mt-1 text-base font-semibold text-foreground tabular-nums">
            {isTaxRisk
              ? draft.hasData && draft.riskBand !== 'no_data'
                ? `${draft.score}/100`
                : '-/100'
              : f.money(draft.totalAmount, draft.currency)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">
            {isAr
              ? t('vyLyDraftStageLabel')
              : isTaxRisk
                ? t('vyLyDraftRiskBandLabel')
                : isRecurring
                  ? t('vyLyDraftMonthLabel')
                  : t('vyLyDraftDispatchKey')}
          </dt>
          <dd className="mt-1 text-sm font-medium text-foreground break-all">
            {isAr
              ? t(stageKey(draft.stage))
              : isTaxRisk
                ? t(riskBandKey(draft.riskBand))
                : isRecurring
                  ? draft.month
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
      </div>
    </ProposalSurface>
  );
}
