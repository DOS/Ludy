// SPDX-License-Identifier: AGPL-3.0-only
// Inbox R3 human-approval cards for standalone TK 141 employee advances (finance.advance_request) and
// multi-line expense claims (finance.expense_claim; #10103, Wave 5C-B2; Refs #10099).
// Deterministic Ly risk flags render strictly via CoworkerAttribution/ProposalSurface (zero coworker chat UI per #1210).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  isAccountingRegime,
  isInternationalRegime,
  type ExpenseClaimLineView,
  type InboxAdvanceRefundPreview,
  type InboxAdvanceRequestPreview,
  type InboxExpenseClaimPreview,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { previewAdvanceJournalLines, previewAdvanceRefundJournalLines } from '../lib/accounting-advances.ts';
import { orpc } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { CostObjectTagBadge } from './finance/cost-object-tag-input.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { LoadError } from './ui.tsx';

export function AdvanceRequestProposalCard({
  advance,
  slug,
  accountName,
  pending = true,
}: {
  advance: InboxAdvanceRequestPreview;
  slug: string;
  accountName: (code: string) => string;
  pending?: boolean | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const ta = useTranslations('accountingAdvances');
  const f = useFormat();
  const regime = advance.regime && isAccountingRegime(advance.regime) ? advance.regime : undefined;
  const isIntl = regime !== undefined && isInternationalRegime(regime);
  const lines = previewAdvanceJournalLines(advance, regime);

  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="advance-request-proposal-card">
      <CoworkerAttribution
        showIcon={false}
        badgeLabel={pending ? t('proposedNotPosted') : undefined}
        source={isIntl ? t('intlAdvanceRequestCardSource') : t('advanceRequestCardSource')}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.employee')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">{advance.partyName}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.advanceDate')}</p>
          <p className="mt-1 text-sm font-medium text-foreground tabular-nums">{f.date(advance.date)}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.dueDate')}</p>
          <p className="mt-1 text-sm font-medium text-foreground tabular-nums">
            {advance.dueDate ? f.date(advance.dueDate) : ta('common.none')}
          </p>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <p className="text-xs text-subtle-foreground">{ta('fields.purpose')}</p>
          <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">{advance.purpose}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.amount')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums">{f.money(advance.amount, advance.currency)}</p>
        </div>
      </div>
      <div>
        <p className="text-xs font-medium text-muted-foreground">{t('advanceRequestPostingPreview')}</p>
        <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                {t('account')}
              </TableHead>
              <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                {t('debit')}
              </TableHead>
              <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                {t('credit')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {lines.map((line) => (
              <TableRow key={line.account}>
                <TableCell className="px-0 py-2 text-foreground">
                  <span className="font-mono">{line.account}</span>{' '}
                  <span className="text-subtle-foreground">{accountName(line.account)}</span>
                </TableCell>
                <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                  {isZeroAmount(line.debit) ? '' : f.money(line.debit, advance.currency)}
                </TableCell>
                <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                  {isZeroAmount(line.credit) ? '' : f.money(line.credit, advance.currency)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <span className="text-xs text-subtle-foreground">
          {isIntl ? ta('intl.fields.payoutAccount') : ta('fields.payoutAccount')}:{' '}
          <span className="font-mono text-foreground">{advance.payoutAccount}</span>
        </span>
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {isIntl ? ta('intl.actions.openAdvancesWorkspace') : ta('actions.openAdvancesWorkspace')}
        </Link>
      </div>
    </ProposalSurface>
  );
}

export function AdvanceRefundProposalCard({
  refund,
  slug,
  accountName,
  pending = true,
}: {
  refund: InboxAdvanceRefundPreview;
  slug: string;
  accountName: (code: string) => string;
  pending?: boolean | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const ta = useTranslations('accountingAdvances');
  const f = useFormat();
  const regime = refund.regime && isAccountingRegime(refund.regime) ? refund.regime : undefined;
  const isIntl = regime !== undefined && isInternationalRegime(regime);
  const lines = previewAdvanceRefundJournalLines(refund, regime);

  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="advance-refund-proposal-card">
      <CoworkerAttribution
        showIcon={false}
        badgeLabel={pending ? t('proposedNotPosted') : undefined}
        source={isIntl ? t('intlAdvanceRefundCardSource') : t('advanceRefundCardSource')}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.employee')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">{refund.partyName}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{t('advanceRefundDateLabel')}</p>
          <p className="mt-1 text-sm font-medium text-foreground tabular-nums">{f.date(refund.date)}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.amount')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums">{f.money(refund.amount, refund.currency)}</p>
        </div>
      </div>
      <div>
        <p className="text-xs text-subtle-foreground">{t('advanceRefundNoteLabel')}</p>
        <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">{refund.note}</p>
      </div>
      <div>
        <p className="text-xs font-medium text-muted-foreground">{t('advanceRequestPostingPreview')}</p>
        <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                {t('account')}
              </TableHead>
              <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                {t('debit')}
              </TableHead>
              <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                {t('credit')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {lines.map((line) => (
              <TableRow key={line.account}>
                <TableCell className="px-0 py-2 text-foreground">
                  <span className="font-mono">{line.account}</span>{' '}
                  <span className="text-subtle-foreground">{accountName(line.account)}</span>
                </TableCell>
                <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                  {isZeroAmount(line.debit) ? '' : f.money(line.debit, refund.currency)}
                </TableCell>
                <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                  {isZeroAmount(line.credit) ? '' : f.money(line.credit, refund.currency)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <span className="text-xs text-subtle-foreground">
          {t('advanceRefundReceiptAccountLabel')}: <span className="font-mono text-foreground">{refund.receiptAccount}</span>
        </span>
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {isIntl ? ta('intl.actions.openAdvancesWorkspace') : ta('actions.openAdvancesWorkspace')}
        </Link>
      </div>
    </ProposalSurface>
  );
}

export function ExpenseClaimProposalCard({
  claim,
  slug,
  accountName,
  pending = true,
  linesOverride,
}: {
  claim: InboxExpenseClaimPreview;
  slug: string;
  accountName: (code: string) => string;
  pending?: boolean | undefined;
  linesOverride?: readonly ExpenseClaimLineView[] | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const ta = useTranslations('accountingAdvances');
  const f = useFormat();

  const detailQuery = useQuery({
    ...orpc.expenseClaims.get.queryOptions({ input: { claimId: claim.claimId } }),
    enabled: linesOverride === undefined,
    staleTime: 60_000,
  });

  const regime = claim.regime && isAccountingRegime(claim.regime) ? claim.regime : undefined;
  const isIntl = regime !== undefined && isInternationalRegime(regime);
  const lines = linesOverride ?? detailQuery.data?.lines ?? [];
  const visibleFlags = isIntl ? claim.lyFlags.filter((flag) => flag.code !== 'non_cash_vat_risk_5m') : claim.lyFlags;
  const showVatNonCashRisk = !isIntl && claim.hasVatNonCashRisk;
  const hasFlags = showVatNonCashRisk || claim.hasMissingInvoice || visibleFlags.length > 0;
  const nonCashFlag = showVatNonCashRisk ? visibleFlags.find((flag) => flag.code === 'non_cash_vat_risk_5m') : undefined;
  const missingInvoiceFlag = visibleFlags.find((flag) => flag.code === 'missing_vat_invoice');

  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="expense-claim-proposal-card">
      <CoworkerAttribution
        showIcon={false}
        badgeLabel={pending ? t('proposedNotPosted') : undefined}
        source={t('expenseClaimCardSource')}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">
          {isIntl && claim.kind === 'advance_settlement'
            ? ta('intl.claimKinds.advance_settlement')
            : ta(`claimKinds.${claim.kind}`)}
        </Badge>
        <Badge variant="outline">{ta('claims.lineCount', { count: String(claim.lineCount) })}</Badge>
        {showVatNonCashRisk && <Badge variant="warning">{ta('flags.nonCashVatRiskShort')}</Badge>}
        {claim.hasMissingInvoice && <Badge variant="warning">{ta('flags.missingVatInvoiceShort')}</Badge>}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.employee')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">{claim.partyName}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.claimDate')}</p>
          <p className="mt-1 text-sm font-medium text-foreground tabular-nums">{f.date(claim.date)}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{ta('fields.title')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">{claim.title}</p>
        </div>
      </div>

      <div className="grid gap-3 rounded-lg border bg-muted/40 p-3 sm:grid-cols-4">
        <div className="min-w-0">
          <p className="text-xs text-subtle-foreground">{ta('fields.totalNet')}</p>
          <p className="mt-0.5 text-sm font-medium text-foreground tabular-nums">{f.money(claim.totalNet)}</p>
        </div>
        <div className="min-w-0">
          <p className="text-xs text-subtle-foreground">{ta('fields.totalVat')}</p>
          <p className="mt-0.5 text-sm font-medium text-foreground tabular-nums">{f.money(claim.totalVat)}</p>
        </div>
        <div className="min-w-0">
          <p className="text-xs text-subtle-foreground">{ta('fields.totalAmount')}</p>
          <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">{f.money(claim.totalAmount)}</p>
        </div>
        <div className="min-w-0">
          <p className="text-xs text-subtle-foreground">{ta('fields.deltaVoucher')}</p>
          <p className="mt-0.5 text-sm font-medium text-foreground tabular-nums">
            {isIntl && claim.deltaMode === 'keep_open'
              ? ta('intl.deltaModes.keep_open')
              : ta(`deltaModes.${claim.deltaMode}`)}
            {!isZeroAmount(claim.deltaAmount) ? ` · ${f.money(claim.deltaAmount)}` : ''}
          </p>
          {claim.payoutAccount && (
            <p className="text-xs text-subtle-foreground">
              {isIntl ? ta('intl.fields.payoutAccount') : ta('fields.payoutAccount')}:{' '}
              <span className="font-mono">{claim.payoutAccount}</span>
            </p>
          )}
        </div>
      </div>

      {hasFlags && (
        <div
          role="alert"
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
          data-testid="expense-claim-proposal-ly-flags"
        >
          <CoworkerAttribution
            coworker="finance"
            badgeLabel={ta('flags.badge')}
            badgeVariant="secondary"
            source={isIntl ? ta('intl.flags.deterministicSource') : ta('flags.deterministicSource')}
          />
          <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
            {(showVatNonCashRisk || nonCashFlag) && (
              <li>
                {nonCashFlag?.lineNos && nonCashFlag.lineNos.length > 0
                  ? ta('flags.nonCashVatRiskLines', { lines: nonCashFlag.lineNos.join(', ') })
                  : ta('flags.nonCashVatRiskGeneric')}
                {claim.acknowledgeNonCashVatRisk ? ` (${ta('flags.acknowledgedByRequester')})` : ''}
              </li>
            )}
            {(claim.hasMissingInvoice || missingInvoiceFlag) && (
              <li>
                {missingInvoiceFlag?.lineNos && missingInvoiceFlag.lineNos.length > 0
                  ? ta('flags.missingVatInvoiceLines', { lines: missingInvoiceFlag.lineNos.join(', ') })
                  : ta('flags.missingVatInvoiceGeneric')}
              </li>
            )}
          </ul>
        </div>
      )}

      {linesOverride === undefined && detailQuery.isError && (
        <LoadError
          error={detailQuery.error}
          refetch={() => void detailQuery.refetch()}
          isFetching={detailQuery.isFetching}
        />
      )}

      {lines.length > 0 && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('expenseClaimLinesHeading')}</p>
          <Table container={{ className: 'mt-2' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                  {ta('fields.description')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {t('account')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-2 py-1.5 font-medium text-subtle-foreground">
                  {ta('fields.paymentMethod')}
                </TableHead>
                <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                  {ta('fields.totalAmount')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((line) => (
                <TableRow key={line.id}>
                  <TableCell className="px-0 py-2 text-foreground">
                    <div className="font-medium">{line.description}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-subtle-foreground">
                      <span className="tabular-nums">{f.date(line.expenseDate)}</span>
                      {line.invoiceNumber && (
                        <span>
                          · {line.invoiceSeries ? `${line.invoiceSeries}-` : ''}
                          {line.invoiceNumber}
                        </span>
                      )}
                      {!isIntl && line.vatNonCashRisk && <Badge variant="warning">{ta('flags.nonCashVatRiskShort')}</Badge>}
                      {line.missingVatInvoice && <Badge variant="warning">{ta('flags.missingVatInvoiceShort')}</Badge>}
                      {!line.purchaseDocumentId && (
                        <CostObjectTagBadge
                          tag={line.costObject}
                          testId={`expense-claim-line-cost-object-${line.lineNo}`}
                        />
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="px-2 py-2 text-foreground">
                    <span className="font-mono">{line.expenseAccount}</span>{' '}
                    <span className="text-xs text-subtle-foreground">{accountName(line.expenseAccount)}</span>
                  </TableCell>
                  <TableCell className="px-2 py-2 text-xs text-muted-foreground">
                    {ta(`paymentMethods.${line.paymentMethod}`)}
                  </TableCell>
                  <TableCell className="px-0 py-2 text-right text-foreground tabular-nums">
                    <div>{f.money(line.total)}</div>
                    {!isZeroAmount(line.vatAmount) && (
                      <div className="text-xs text-subtle-foreground">
                        {ta('claims.vatLineNote', { amount: f.money(line.vatAmount) })}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end border-t pt-3">
        <Link
          to="/$slug/accounting/advances"
          params={{ slug }}
          className="inline-flex min-h-11 items-center text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {isIntl ? ta('intl.actions.openAdvancesWorkspace') : ta('actions.openAdvancesWorkspace')}
        </Link>
      </div>
    </ProposalSurface>
  );
}
