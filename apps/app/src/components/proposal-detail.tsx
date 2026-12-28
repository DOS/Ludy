// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { BLOCKING_CHECK_IDS, UNCLASSIFIED_ACCOUNT_CODE, isEngageCardKind, isInflow, vietnamToday, type CashVoucherProposal, type InboxJournalVoucherProposal } from '@ludy/kernel-contract';
import { Decimal, highValueThresholdForCurrency } from '@ludy/l10n-vn';
import { Link, useNavigate } from '@tanstack/react-router';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@ludy/ui/components/dialog';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AdsProposalCard } from './ads-proposal-card.tsx';
import { AdvanceRefundProposalCard, AdvanceRequestProposalCard, ExpenseClaimProposalCard } from './employee-advance-proposal-cards.tsx';
import { VyLyDraftProposalCard } from './vy-ly-draft-proposal-card.tsx';
import { CostObjectTagBadge } from './finance/cost-object-tag-input.tsx';
import { MarketplaceProposalNote } from './marketplace-proposal-note.tsx';
import { ENGAGE_ITEM_FLAG_NOTE_ID, ENGAGE_MOVED_NOTE_ID, EngageProposalCard, EngageProposalHiddenCard, engageApproveKey, isEngageItemFlagged } from './engage-proposal-card.tsx';
import { LiveShipmentFeeQuote } from './order-shipping-card.tsx';
import { EInvoiceIssueCard } from './einvoice-issue-card.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { useLegalEntity } from './entity-switcher.tsx';
import { LookupOriginalCard } from './lookup-original-card.tsx';
import { StepUpDialog } from './two-factor.tsx';
import { CardSkeleton, DocumentSkeleton, ErrorText, ListSkeleton, PageHeader, PhoneActionBar, ProposalSkeleton, Spinner } from './ui.tsx';
import { accountLabel, pickableAccounts } from '../lib/accounts.ts';
import { errorMessage, fetchFile, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { AttachedOriginalsCard } from './attached-originals-card.tsx';
import { OriginalDifference } from './original-difference.tsx';
import { OriginalRemedy } from './original-remedy.tsx';
import { PROPOSAL_STATUS_VARIANT } from '../lib/status.ts';
import { isZeroAmount, linesBalance, previewPurchaseJournal, previewSalesJournal } from '../lib/decimal.ts';
import { monthLabel, nextDay, postingDateAllowed } from '../lib/period-lock.ts';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { isAdsManageChange, visibleBidi } from '../lib/ads-change.ts';
import { invoiceCheckMessage } from '../lib/invoice-checks.ts';
import { parseExchangeRate } from '../lib/exchange-rate.ts';
import { reversalErrorMessage } from '../lib/reversal.ts';
import { journalVoucherProblem } from '../lib/journal-voucher.ts';
import { SM_UP, useMediaQuery } from '../lib/media.ts';
import { proposalSource } from '../lib/proposed-by.ts';
import { toast } from '../lib/toast.ts';
import { previewVoucherJournal, voucherProblem } from '../lib/vouchers.ts';
import { partySearch } from '../lib/parties.ts';
import { checksByConcern, isAdsProposalKind, isEInvoiceIssueKind, nextAfterDecision, nextPendingId, previousPendingId } from '../lib/review.ts';
import { useReviewShortcuts, type ReviewHandlers } from '../lib/review-shortcuts.ts';
import { pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { bankMatchTag } from '../lib/proposal-source.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { CoworkerAttribution, ProposalSurface, type ProposalCoworkerKey } from './proposal-surface.tsx';
import { ConfidenceReasonChips, ConfidenceTierBadge } from './proposal-badges.tsx';

const CHECK_TONE = { pass: 'success', warn: 'warning', fail: 'destructive' } as const;
const CHECK_ICON = { pass: '✓', warn: '!', fail: '✕' } as const;

export interface ProposalCardAttribution {
  pending?: boolean | undefined;
  requestedByAgent?: { id: string; name: string } | null | undefined;
  requestedByMcp?: { client: string; host: string; coworker?: ProposalCoworkerKey | null | undefined } | null | undefined;
}

function CardProposalHeader({
  attribution,
  variant,
  matchedBy,
}: {
  attribution?: ProposalCardAttribution | undefined;
  variant: 'reversal' | 'voucher' | 'journal_voucher';
  matchedBy?: CashVoucherProposal['matchedBy'] | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const tp = useTranslations('proposalSurface');
  const pending = attribution?.pending ?? true;
  const agent = attribution?.requestedByAgent ?? null;
  const mcp = attribution?.requestedByMcp ?? null;
  const badgeLabel = pending ? t('proposedNotPosted') : undefined;

  if (mcp) {
    if (mcp.coworker) {
      return (
        <CoworkerAttribution
          coworker={mcp.coworker}
          badgeLabel={badgeLabel}
          source={t('engageCoworkerWhoAsked', { client: mcp.client, host: mcp.host })}
          tag="ai"
        />
      );
    }
    return (
      <CoworkerAttribution
        name={mcp.client}
        role={tp('mcpRole')}
        badgeLabel={badgeLabel}
        source={t('mcpProposed', { client: mcp.client, host: mcp.host })}
        tag="ai"
      />
    );
  }
  if (agent) {
    return (
      <CoworkerAttribution
        name={agent.name}
        role={tp('agentRole')}
        badgeLabel={badgeLabel}
        source={t('agentProposed', { name: agent.name })}
        tag="ai"
      />
    );
  }
  if (variant === 'voucher' && matchedBy?.kind === 'suggested') {
    const reason = matchedBy.reason;
    const source = reason
      ? tp('bankMatchSuggestedWithReason', { reason: tp(`bankMatchReasons.${reason}`) })
      : tp('bankMatchSuggested');
    return <CoworkerAttribution coworker="finance" badgeLabel={badgeLabel} source={source} tag={bankMatchTag(matchedBy)} />;
  }
  const source =
    variant === 'reversal'
      ? pending
        ? tp('reversalPendingSource')
        : tp('reversalDecidedSource')
      : pending
        ? tp('memberSource')
        : tp('memberDecidedSource');
  return <CoworkerAttribution showIcon={false} badgeLabel={badgeLabel} source={source} />;
}

const FILE_URL_REVOKE_MS = 60_000;

function FilePreview({
  fileId,
  contentType,
  filename,
  roleLabel,
  testId,
}: {
  fileId: string;
  contentType: string;
  filename: string;
  roleLabel?: string | undefined;
  testId?: string | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const root = useTranslations();
  const isImage = contentType.startsWith('image/');
  const isPdf = contentType === 'application/pdf';
  const [url, setUrl] = useState<string | null>(null);
  // The error itself, worded at render (issue #215).
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<unknown>(null);
  const revokeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadUrlRef = useRef<string | null>(null);
  const downloadReqRef = useRef(0);
  const mountedRef = useRef(true);
  const clearDownloadObjectUrl = () => {
    if (revokeTimerRef.current !== null) {
      clearTimeout(revokeTimerRef.current);
      revokeTimerRef.current = null;
    }
    if (downloadUrlRef.current !== null) {
      URL.revokeObjectURL(downloadUrlRef.current);
      downloadUrlRef.current = null;
    }
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadReqRef.current += 1;
      clearDownloadObjectUrl();
    };
  }, []);
  useEffect(() => {
    downloadReqRef.current += 1;
    setDownloading(false);
    setUrl(null);
    setPreviewError(null);
    setDownloadError(null);
    clearDownloadObjectUrl();
    if (!isImage && !isPdf) return;
    let revoked: string | null = null;
    let cancelled = false;
    fetchFile(fileId)
      .then((blob) => {
        // Unmounted (or another file) before the bytes came: no object URL to leak.
        if (cancelled) return;
        revoked = URL.createObjectURL(blob);
        setUrl(revoked);
      })
      .catch((e: unknown) => {
        if (!cancelled) setPreviewError(e ?? new Error());
      });
    return () => {
      cancelled = true;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [fileId, isImage, isPdf]);
  const triggerDownload = (href: string) => {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
  };
  const download = async () => {
    if (downloading) return;
    setDownloadError(null);
    if (url) {
      triggerDownload(url);
      return;
    }
    const reqId = downloadReqRef.current + 1;
    downloadReqRef.current = reqId;
    setDownloading(true);
    try {
      const blob = await fetchFile(fileId);
      if (!mountedRef.current || downloadReqRef.current !== reqId) return;
      clearDownloadObjectUrl();
      const blobUrl = URL.createObjectURL(blob);
      downloadUrlRef.current = blobUrl;
      triggerDownload(blobUrl);
      revokeTimerRef.current = setTimeout(() => {
        if (downloadUrlRef.current === blobUrl) {
          URL.revokeObjectURL(blobUrl);
          downloadUrlRef.current = null;
        }
        revokeTimerRef.current = null;
      }, FILE_URL_REVOKE_MS);
    } catch (e) {
      if (mountedRef.current && downloadReqRef.current === reqId) setDownloadError(e ?? new Error());
    } finally {
      if (mountedRef.current && downloadReqRef.current === reqId) setDownloading(false);
    }
  };
  const downloadButton = (
    <Button
      type="button"
      variant="outline"
      className="min-h-11"
      loading={downloading}
      aria-label={`${t('downloadFile')}: ${filename}`}
      onClick={() => void download()}
    >
      {t('downloadFile')}
    </Button>
  );
  if (isImage) {
    return (
      <div className={roleLabel ? 'space-y-2 rounded-lg border bg-muted p-4 text-sm' : 'space-y-3'} data-testid={testId}>
        {roleLabel && <p className="text-xs font-medium text-muted-foreground">{roleLabel}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium break-all text-foreground">{filename}</p>
          {downloadButton}
        </div>
        {downloadError !== null && <ErrorText>{errorMessage(downloadError)}</ErrorText>}
        {previewError ? <ErrorText>{errorMessage(previewError)}</ErrorText> : !url ? <DocumentSkeleton image /> : <img src={url} alt={filename} className="w-full rounded-lg border" />}
      </div>
    );
  }
  if (isPdf) {
    return (
      <div className="space-y-2 rounded-lg border bg-muted p-4 text-sm" data-testid={testId}>
        {roleLabel && <p className="text-xs font-medium text-muted-foreground">{roleLabel}</p>}
        <p className="font-medium break-all text-foreground">{filename}</p>
        <div className="flex flex-wrap items-center gap-3 pt-1">
          {downloadButton}
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${t('openPdf')}: ${filename}`}
              className="inline-flex min-h-11 items-center text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('openPdf')}
            </a>
          ) : !previewError ? (
            <span className="text-xs text-subtle-foreground" role="status">
              {root('common.loading')}
            </span>
          ) : null}
        </div>
        {previewError !== null && <ErrorText>{errorMessage(previewError)}</ErrorText>}
        {downloadError !== null && <ErrorText>{errorMessage(downloadError)}</ErrorText>}
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-lg border bg-muted p-4 text-sm" data-testid={testId}>
      {roleLabel && <p className="text-xs font-medium text-muted-foreground">{roleLabel}</p>}
      <p className="text-foreground">{t('xmlFile')}</p>
      <p className="font-medium break-all text-foreground">{filename}</p>
      <p className="text-xs text-subtle-foreground">{t('xmlHint')}</p>
      <div className="pt-1">{downloadButton}</div>
      {downloadError !== null && <ErrorText>{errorMessage(downloadError)}</ErrorText>}
    </div>
  );
}

// A reversal proposal (#138, #165): the entry it reverses, as the approver will post its mirror, and what else the
// approval does. The entry is read as the caller sees it; the server posts the mirror of every line or refuses.
export function ReversalCard({
  reversal,
  slug,
  attribution,
}: {
  reversal: { entryId: string; entryDate: string; reason: string };
  slug: string;
  attribution?: ProposalCardAttribution | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const f = useFormat();
  const entry = useQuery(orpc.journal.get.queryOptions({ input: { id: reversal.entryId } }));
  const document = entry.data?.document;
  const pending = attribution?.pending ?? true;
  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="reversal-card">
      <CardProposalHeader attribution={attribution} variant="reversal" />
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-subtle-foreground">{t('reversalDate')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">{f.date(reversal.entryDate)}</p>
        </div>
        <div className="sm:col-span-2">
          <p className="text-xs text-subtle-foreground">{t('reason')}</p>
          <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">{reversal.reason}</p>
        </div>
      </div>
      {entry.isLoading ? (
        <CardSkeleton />
      ) : entry.error ? (
        <ErrorText>{errorMessage(entry.error)}</ErrorText>
      ) : entry.data ? (
        <div>
          <p className="text-sm font-medium text-muted-foreground">
            {t('originalEntry', { date: f.date(entry.data.entryDate), description: entry.data.description })}
          </p>
          <p className="mt-1 text-xs text-subtle-foreground">{t('mirrorHint')}</p>
          <Table container={{ className: 'mt-3' }} className="[&_td]:whitespace-normal">
            <TableHeader>
              <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                <TableHead scope="col" className="h-auto py-1.5 px-0 font-medium text-subtle-foreground">{t('account')}</TableHead>
                <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('originalDebit')}</TableHead>
                <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('originalCredit')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entry.data.lines.map((l) => (
                <TableRow key={l.lineNo}>
                  <TableCell className="py-2 px-0 text-foreground">
                    <span className="font-mono">{l.accountCode}</span> <span className="text-subtle-foreground">{l.accountName}</span>
                  </TableCell>
                  <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(l.debit) ? '' : f.money(l.debit)}</TableCell>
                  <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(l.credit) ? '' : f.money(l.credit)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {/* The lines are the ones this viewer may see. A posted entry balances, so visible lines that do not mean some
              are hidden from this viewer; the approval then reverses every line or is refused (partial_mirror). */}
          {(entry.data.lines.length === 0 || !linesBalance(entry.data.lines)) && <p className="mt-3 text-sm text-warning">{t('hiddenLines')}</p>}
          {entry.data.reversedBy && <p className="mt-3 text-sm text-warning">{t('alreadyReversed', { date: f.date(entry.data.reversedBy.entryDate) })}</p>}
          {document && (
            <p className="mt-3 text-sm text-warning">
              {document.direction === 'sale'
                ? t('saleDocument', { document: `${document.series ? `${document.series}-` : ''}${document.number}`, customer: document.partyName })
                : t('purchaseDocument', { document: `${document.series ? `${document.series}-` : ''}${document.number}`, vendor: document.partyName })}{' '}
              {document.voided ? t('documentAlreadyVoided') : t('documentWillVoid')}
            </p>
          )}
          <Link to="/$slug/journal" params={{ slug }} hash={`entry-${entry.data.id}`} className="mt-3 inline-block text-sm text-link hover:underline">
            {t('viewInJournal')}
          </Link>
        </div>
      ) : null}
    </ProposalSurface>
  );
}

// A cash or bank voucher entered by hand (#327): what it says and the entry its approval posts. The number is given
// on approval; code is the one it was given, once approved.
export function VoucherCard({
  voucher,
  code,
  slug,
  accountName,
  attribution,
}: {
  voucher: CashVoucherProposal;
  code: string | null;
  slug: string;
  accountName: (code: string) => string;
  attribution?: ProposalCardAttribution | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const root = useTranslations();
  const bookCurrency = useOrgCurrency();
  const f = useFormat();
  const journal = previewVoucherJournal(voucher, { feeMemo: t('voucherFeeMemo'), currency: bookCurrency });
  const pending = attribution?.pending ?? code === null;
  const fxLines = voucher.lines.flatMap((l) => (l.fxSettlement ? [{ account: l.account, fx: l.fxSettlement }] : []));
  const feeSettlement = voucher.lines.length === 1 ? voucher.feeSettlement : undefined;
  const feeControlAccount = voucher.lines[0]?.account ?? (isInflow(voucher.type) ? '131' : '331');
  const feeFormula = feeSettlement
    ? isInflow(voucher.type)
      ? t('voucherFeeFormulaAr', {
          cashAccount: voucher.cashAccount,
          feeAccount: feeSettlement.feeAccount,
          controlAccount: feeControlAccount,
        })
      : t('voucherFeeFormulaAp', {
          cashAccount: voucher.cashAccount,
          feeAccount: feeSettlement.feeAccount,
          controlAccount: feeControlAccount,
        })
    : null;
  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="voucher-card">
      <CardProposalHeader
        attribution={attribution ? { ...attribution, pending } : { pending }}
        variant="voucher"
        matchedBy={voucher.matchedBy}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <p className="text-xs text-subtle-foreground">{t('voucherCashAccount')}</p>
          <p className="mt-1 text-sm font-medium text-foreground">
            <span className="font-mono">{voucher.cashAccount}</span> <span className="text-subtle-foreground">{accountName(voucher.cashAccount)}</span>
          </p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{t('voucherParty')}</p>
          <p className="mt-1 text-sm text-foreground">{voucher.party ? voucher.party.name : t('notStated')}</p>
          {voucher.party?.taxCode && <p className="text-xs text-muted-foreground">{t('taxCode', { code: voucher.party.taxCode })}</p>}
          {voucher.counterpartyAccountMask && (
            <p className="mt-1 text-xs text-muted-foreground tabular-nums" data-testid="voucher-counterparty-account-mask">
              {t('counterpartyAccountTeach', { mask: voucher.counterpartyAccountMask })}
            </p>
          )}
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{t('voucherTotal')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums">{f.money(voucher.total)}</p>
        </div>
        <div className="sm:col-span-2">
          <p className="text-xs text-subtle-foreground">{t('voucherReason')}</p>
          <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">{voucher.description}</p>
        </div>
        {voucher.personName && (
          <div>
            <p className="text-xs text-subtle-foreground">{t('voucherPerson')}</p>
            <p className="mt-1 text-sm text-foreground">{voucher.personName}</p>
          </div>
        )}
        {voucher.costObject && (
          <div>
            <p className="text-xs text-subtle-foreground">{t('voucherCostObject')}</p>
            <div className="mt-1">
              <CostObjectTagBadge tag={voucher.costObject} testId="voucher-cost-object" />
            </div>
          </div>
        )}
      </div>
      {feeSettlement && feeFormula && (
        <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-3 text-xs" data-testid="voucher-fee-settlement">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-subtle-foreground">{t('voucherFeeTitle')}</p>
            <Badge
              variant="outline"
              className="h-auto max-w-full whitespace-normal text-left font-mono text-xs"
              data-testid="voucher-fee-formula"
            >
              {feeFormula}
            </Badge>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-foreground tabular-nums">
            <span>{t('voucherFeeBankAmount', { amount: f.money(voucher.total) })}</span>
            <span className="font-medium text-warning">
              {t('voucherFeeAmount', {
                account: accountName(feeSettlement.feeAccount)
                  ? `${feeSettlement.feeAccount} ${accountName(feeSettlement.feeAccount)}`
                  : feeSettlement.feeAccount,
                amount: f.money(feeSettlement.feeAmount),
              })}
            </span>
            <span>{t('voucherFeeInvoiceAmount', { amount: f.money(feeSettlement.invoiceOpenAmount) })}</span>
          </div>
          {voucher.lines[0]?.memo && <p className="text-muted-foreground">{voucher.lines[0].memo}</p>}
        </div>
      )}
      {fxLines.length > 0 && (
        <div className="rounded-md border border-border/60 bg-muted/30 p-3 text-xs" data-testid="voucher-fx-settlements">
          <p className="font-medium text-subtle-foreground">{t('voucherFxTitle')}</p>
          <ul className="mt-2 space-y-1.5">
            {fxLines.map(({ fx }, idx) => (
              <li key={`${idx}-${fx.documentId}`} className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                <span>
                  <span className="font-mono font-medium">
                    {fx.invoiceSeries ? `${fx.invoiceSeries}/` : ''}
                    {fx.invoiceNumber}
                  </span>{' '}
                  · {f.money(fx.foreignAmount, fx.currency)} · {t('voucherFxRates', { bookRate: fx.bookRate, settleRate: fx.settlementRate })}
                </span>
                <span className="tabular-nums text-muted-foreground">
                  {t('voucherFxAmounts', { bookVnd: f.money(fx.bookVnd), paidVnd: f.money(fx.paidVnd) })}
                  {fx.fxDiffAccount && !isZeroAmount(fx.fxDiffVnd)
                    ? fx.fxDiffAccount === '515' || fx.fxDiffAccount === '7050'
                      ? ` · ${t('voucherFxGain', { amount: f.money(fx.fxDiffVnd) })}`
                      : ` · ${t('voucherFxLoss', { amount: f.money(fx.fxDiffVnd) })}`
                    : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {voucher.checks && voucher.checks.length > 0 && (
        // The warnings raised when the voucher was asked for (#2419), worded as an invoice's checks are.
        <div data-testid="voucher-checks">
          <p className="text-xs font-medium text-subtle-foreground">{t('checks')}</p>
          <ul className="mt-3 space-y-1.5">
            {voucher.checks.map((c) => (
              <li key={c.id} className="flex items-start gap-2 text-sm">
                <Badge variant={CHECK_TONE[c.status]}>{CHECK_ICON[c.status]}</Badge>
                <span className="text-muted-foreground">{invoiceCheckMessage(c, root, { money: (value) => f.money(value), date: f.date })}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <p className="text-xs font-medium text-subtle-foreground">{t('journal')}</p>
        <Table container={{ className: 'mt-3' }} className="[&_td]:whitespace-normal">
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="h-auto py-1.5 px-0 font-medium text-subtle-foreground">{t('account')}</TableHead>
              <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('debit')}</TableHead>
              <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('credit')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {journal.map((j, i) => (
              <TableRow key={`${i}-${j.accountCode}`}>
                <TableCell className="py-2 px-0 text-foreground">
                  <span className="font-mono">{j.accountCode}</span> <span className="text-subtle-foreground">{accountName(j.accountCode)}</span>
                  {j.memo && <p className="text-xs text-subtle-foreground">{j.memo}</p>}
                  {j.costObject && (
                    <div className="mt-1">
                      <CostObjectTagBadge tag={j.costObject} testId={`voucher-line-cost-object-${i + 1}`} />
                    </div>
                  )}
                </TableCell>
                <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(j.debit) ? '' : f.money(j.debit)}</TableCell>
                <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(j.credit) ? '' : f.money(j.credit)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {code ? (
          <p className="mt-3 text-sm text-foreground">
            {t('voucherNumberGiven')} <span className="font-mono font-medium">{code}</span>
          </p>
        ) : (
          <p className="mt-3 text-xs text-subtle-foreground">{t('voucherNumberLater')}</p>
        )}
        <Link to="/$slug/vouchers" params={{ slug }} className="mt-2 inline-block text-sm text-link hover:underline">
          {t('viewVouchers')}
        </Link>
      </div>
    </ProposalSurface>
  );
}

// A general journal voucher entered by hand (NVK, #888): its reason and the entry its approval posts, line by line with
// each line's party. The number is given on approval; code is the one it was given, once approved.
export function JournalVoucherCard({
  voucher,
  code,
  slug,
  accountName,
  proposalId,
  attribution,
}: {
  voucher: InboxJournalVoucherProposal;
  code: string | null;
  slug: string;
  accountName: (code: string) => string;
  proposalId: string;
  attribution?: ProposalCardAttribution | undefined;
}) {
  const t = useTranslations('inboxDetail');
  const f = useFormat();
  const pending = attribution?.pending ?? code === null;
  return (
    <ProposalSurface proposed={pending} className="space-y-4" data-testid="journal-voucher-card">
      <CardProposalHeader
        attribution={attribution ? { ...attribution, pending } : { pending }}
        variant="journal_voucher"
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <p className="text-xs text-subtle-foreground">{t('voucherReason')}</p>
          <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">{voucher.description}</p>
        </div>
        <div>
          <p className="text-xs text-subtle-foreground">{t('voucherTotal')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums">{f.money(voucher.total)}</p>
        </div>
      </div>
      <div>
        <p className="text-xs font-medium text-subtle-foreground">{t('journal')}</p>
        <Table container={{ className: 'mt-3' }} className="[&_td]:whitespace-normal">
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="h-auto py-1.5 px-0 font-medium text-subtle-foreground">{t('account')}</TableHead>
              <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('debit')}</TableHead>
              <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('credit')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {voucher.lines.map((l, i) => (
              <TableRow key={`${i}-${l.account}`}>
                <TableCell className="py-2 px-0 text-foreground">
                  <span className="font-mono">{l.account}</span> <span className="text-subtle-foreground">{accountName(l.account)}</span>
                  {l.party && <p className="text-xs text-muted-foreground">{l.party.taxCode ? `${l.party.name} (${l.party.taxCode})` : l.party.name}</p>}
                  <p className="text-xs text-subtle-foreground">{l.memo ?? voucher.description}</p>
                  {l.costObject && (
                    <div className="mt-1">
                      <CostObjectTagBadge tag={l.costObject} testId={`journal-voucher-line-cost-object-${i + 1}`} />
                    </div>
                  )}
                </TableCell>
                <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(l.debit) ? '' : f.money(l.debit)}</TableCell>
                <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(l.credit) ? '' : f.money(l.credit)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {code ? (
          <p className="mt-3 text-sm text-foreground">
            {t('voucherNumberGiven')} <span className="font-mono font-medium">{code}</span>
          </p>
        ) : (
          <p className="mt-3 text-xs text-subtle-foreground">{t('voucherNumberLater')}</p>
        )}
        <Link to="/$slug/journal" params={{ slug }} className="mt-2 inline-block text-sm text-link hover:underline">
          {t('viewJournal')}
        </Link>
      </div>
      {voucher.heldBack && voucher.heldBack.length > 0 && (
        <section className="rounded-md border border-warning/60 p-3 text-sm" data-testid="depreciation-held-back" aria-label={t('depreciationHeldBackTitle')}>
          <p className="text-xs font-medium text-warning">{t('depreciationHeldBackTitle')}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t('depreciationHeldBackHint')}</p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-foreground">
            {voucher.heldBack.map((h) => (
              <li key={`${h.assetId}-${h.month}`}>{t('depreciationHeldBackItem', { name: h.name, month: monthLabel(h.month) })}</li>
            ))}
          </ul>
        </section>
      )}
      <MarketplaceProposalNote proposalId={proposalId} />
    </ProposalSurface>
  );
}

export interface ProposalDetailProps {
  slug: string;
  id: string;
  split?: boolean;
  mode?: 'page' | 'embedded';
  onDone?: (completedId: string, nextId: string | null) => void;
  onResubmitted?: (proposalId: string) => void;
}

export function ProposalDetail({ slug, id, split = false, mode = 'page', onDone, onResubmitted }: ProposalDetailProps) {
  const locale = useLocale();
  const navigate = useNavigate();
  const root = useTranslations();
  const t = useTranslations('inboxDetail');
  const ti = useTranslations('inbox');
  const coworkerNames = useCoworkerNames();
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  // While the file is being read again, poll until the new reading (or its failure) arrives; with the invalidation
  // stream up, its extraction hint refreshes the page instead.
  const live = useStreamLive();
  const detail = useQuery({
    ...orpc.inbox.get.queryOptions({ input: { id } }),
    refetchInterval: (query) => (query.state.data?.extraction?.inFlight ? pollEvery(live, 2000) : false),
  });
  // The chart of accounts is the finance module's; without it (LUDY_MODULES) the screen does not ask for it.
  useModulesVersion(); // the apps of the org can change while this screen is open
  const finance = installedModules().includes('finance');
  const accounts = useQuery({ ...orpc.accounts.list.queryOptions(), enabled: finance });
  // The audit log is for owners and admins (kernel.audit.list), so only they get the link to a decision's rows (#1445).
  const org = useQuery(orpc.org.get.queryOptions());
  const orgSlug = org.data?.slug;
  const orgMatchesSlug = orgSlug === undefined || orgSlug === slug;
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency,
  );
  const canReadAudit = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const [whyExpanded, setWhyExpanded] = useState(true);
  const whyPanelId = useId();
  useEffect(() => {
    setWhyExpanded(true);
  }, [slug, id]);
  const [lineAccounts, setLineAccounts] = useState<Record<number, string>>({});
  const [dueDateDraft, setDueDateDraft] = useState<string | null>(null);
  const dueDateInputId = useId();
  const dueDateHintId = useId();
  const dueDateErrorId = useId();
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  // The rate typed for a foreign-currency invoice read without one (#918).
  const [exchangeRate, setExchangeRate] = useState('');
  const enteredRate = parseExchangeRate(exchangeRate);
  const [acceptFailed, setAcceptFailed] = useState(false);
  // An invoice whose digital signature is unverified (#674): the approver confirms they checked the original first.
  // The confirmation holds for the revision it was given on: a new reading of the file (a new revision) asks again.
  const [acceptUnverifiedRevision, setAcceptUnverifiedRevision] = useState<number | null>(null);
  // A purchase invoice dated in a locked month (#478), or on or before the opening balances (#366): the approver may
  // post it on a later date, by choice only (unticked, the approval posts on the invoice date and the kernel refuses
  // it, as before). The date starts at the first day after both.
  const [postLate, setPostLate] = useState(false);
  const [postingDate, setPostingDate] = useState<string | null>(null);
  // The reject dialog and the reason typed in it.
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  const payload = detail.data?.payload ?? null;
  // A request to open the way to spend on an ad platform (ADR-0043 point 1, #2294): it posts nothing, so it has no invoice, no
  // checks and no entry. It is approved as shown, like a voucher, and its card says what changes.
  const ads = detail.data ? isAdsProposalKind(detail.data.kind) : false;
  // A campaign plan is the one ads request that spends: its button, toast and subtitle say what approving does (#3639). The card reads the same query.
  const adsView = useQuery({ ...orpc.ads.proposal.queryOptions({ input: { id } }), enabled: ads });
  const adsLaunch = adsView.data?.change?.change === 'campaign_launch' ? adsView.data.change : null;
  // This server has no launch writer for the plan's account (#3675): approving holds the amount and creates nothing, so the words say that.
  const adsHeldOnly = adsLaunch !== null && adsView.data?.canLaunch === false;
  // A resume, a budget raise or a longer schedule of a running ad (W4, #3835) spends like a launch: it is approved one at a time with the second factor, and its button, toast and
  // subtitle name the largest amount the launch can spend with it.
  const adsManage = adsView.data?.change && isAdsManageChange(adsView.data.change) ? adsView.data.change : null;
  // A request to issue a sales e-invoice (#2502) posts nothing either; its card shows the invoice the approval would send.
  const issue = detail.data ? isEInvoiceIssueKind(detail.data.kind) : false;
  // The invoice the approval would send. Approving waits for it: with no view of the invoice (still loading, or the read failed) nothing can be approved.
  const issueView = useQuery({ ...orpc.einvoice.drafts.issueRequest.queryOptions({ input: { proposalId: id } }), enabled: issue });
  const lineAcct = (l: { account?: string; debitAccount?: string }) => l.account ?? l.debitAccount ?? '';
  const lines = useMemo(
    () => (payload?.lines ?? []).map((l) => ({ ...l, account: lineAccounts[l.lineNo] ?? lineAcct(l) })),
    [payload, lineAccounts],
  );
  // The lines no rule matched, still without an account (#2091): they carry the placeholder until a reviewer picks one,
  // and the kernel refuses to record them.
  const unclassified = lines.filter((l) => l.account === UNCLASSIFIED_ACCOUNT_CODE).length;
  // A sale (issue #313): the org issued the invoice, the buyer is the customer, and the lines go to revenue.
  const sale = payload?.direction === 'sale';
  // The legal entity whose books the invoice goes to (#1542): the proposal's own, which an edit never changes (#1764).
  // Its own months are the ones that may be locked.
  const books = useLegalEntity(slug);
  const entity = { effective: payload ? (detail.data?.legalEntityId ?? null) : null };
  const entityName = (entityId: string | null) => books.entities.find((e) => e.id === entityId)?.name ?? '';
  const lockState = useQuery({
    ...orpc.periodLock.state.queryOptions({ input: { legalEntityId: entity.effective ?? undefined } }),
    enabled: finance && !!payload && !sale && books.settled,
  });
  const lockedThrough = lockState.data?.lockedThrough ?? null;
  const openingDate = lockState.data?.openingDate ?? null;
  const invoiceLocked = !!payload && !sale && lockedThrough !== null && payload.invoice.issueDate <= lockedThrough;
  const invoiceBeforeOpening = !!payload && !sale && openingDate !== null && payload.invoice.issueDate <= openingDate;
  // The last day nothing posts on: the later of the lock and the opening entry.
  const closedThrough = [lockedThrough, openingDate].filter((d): d is string => d !== null).sort().at(-1) ?? null;
  const firstOpenDay = closedThrough ? nextDay(closedThrough) : null;
  const chosenPostingDate = postingDate ?? firstOpenDay;
  const latePosting = (invoiceLocked || invoiceBeforeOpening) && postLate ? chosenPostingDate : null;
  const latePostingValid = latePosting === null || (closedThrough !== null && postingDateAllowed(latePosting, closedThrough, vietnamToday()));
  const journal = useMemo(
    () => (payload ? (payload.direction === 'sale' ? previewSalesJournal(lines, payload.invoice.vatTotal, payload.regime) : previewPurchaseJournal(lines, payload.invoice.vatTotal)) : []),
    [payload, lines],
  );
  const accountName = (code: string) => accounts.data?.find((a) => a.code === code)?.name ?? '';

  const wide = useMediaQuery(SM_UP);
  // The approve button, whichever of its labels the proposal shows: the step-up dialog gives the focus back to it.
  const approveRef = useRef<HTMLButtonElement>(null);
  // The decision is said on the Inbox the reviewer goes back to (#1384), in the verb of its button. The toast shows at
  // once and its time starts when the Inbox is the page (holdUntil), so a slow screen change does not use it up
  // (#1547), and a navigation another one supersedes cannot lose it. The queries refetch in the background: waiting for
  // this page's refetches first is what used to outlast the toast. The shell's counters refetch now.
  // With the list beside the proposal (#1514), the next one waiting opens in its place, as the reviewer moves down the
  // list; without a next one, or on a narrower screen, the Inbox.
  const done = async (said: string) => {
    let target: string | null = null;
    if (mode === 'embedded') {
      toast(said, 'success');
    }
    if (split || mode === 'embedded') {
      const pendingKey = orpc.inbox.list.queryKey({ input: { status: 'pending' } });
      const before = queryClient.getQueryData<{ id: string }[]>(pendingKey) ?? [];
      const after = await queryClient.fetchQuery({ ...orpc.inbox.list.queryOptions({ input: { status: 'pending' } }), staleTime: 0 }).catch(() => null);
      target = after ? nextAfterDecision(before, after, id) : null;
    }
    void queryClient.invalidateQueries();
    if (mode === 'embedded') {
      onDone?.(id, target);
      return;
    }
    const going = target ? navigate({ to: '/$slug/inbox/$id', params: { slug, id: target } }) : navigate({ to: '/$slug/inbox', params: { slug } });
    toast(said, 'success', { holdUntil: going });
    await going;
  };
  const partyName = () => (sale ? payload?.buyer.name : payload?.seller.name) || detail.data?.title || '';
  // An ads request posts nothing, and its title is the server's Vietnamese: its toasts name no one and no entry.
  // A refused approval (a reply on a thread that moved on while the card was open) re-reads the card, so the note and the link to the thread show.
  const approve = useMutation(orpc.inbox.approve.mutationOptions({ onError: () => void queryClient.invalidateQueries(), onSuccess: () => done(adsLaunch ? t(adsHeldOnly ? 'approvedCampaignHeldToast' : 'approvedCampaignToast', { name: visibleBidi(adsLaunch.plan.name), amount: f.money(adsLaunch.amount, adsLaunch.currency), from: f.date(adsLaunch.plan.startOn) }) : adsManage ? t('approvedAdsManageToast', { amount: f.money(adsManage.amount, adsManage.currency) }) : ads ? t('approvedAdsToast') : issue ? t('approvedIssueToast') : engage ? t('approvedEngageToast') : t('approvedToast', { name: partyName() })) }));
  const stepUp = isStepUpRequired(approve.error);
  // The dialog closes as soon as the approval is sent again, while the approve button is disabled and cannot take focus: once the request is over, and the page is
  // still here (an ordinary refusal), focus goes back to the button.
  const askedStepUp = useRef(false);
  useEffect(() => {
    if (stepUp) askedStepUp.current = true;
    else if (!approve.isPending && askedStepUp.current) {
      askedStepUp.current = false;
      approveRef.current?.focus();
    }
  }, [stepUp, approve.isPending]);
  const reject = useMutation(orpc.inbox.reject.mutationOptions({ onSuccess: () => done(ads || issue ? t(ads ? 'rejectedAdsToast' : 'rejectedIssueToast') : engage ? t('rejectedEngageToast') : t('rejectedToast', { name: partyName() })) }));
  useEffect(() => {
    setDueDateDraft(null);
  }, [id]);

  // Saving an edit creates a new revision authored by this user; the page then reloads the server's decision.
  // Clear local drafts only after refetching so the save button stays visible and busy until the new revision commits (#12119).
  const edit = useMutation(
    orpc.inbox.edit.mutationOptions({
      onSuccess: async (_data, variables) => {
        await queryClient.invalidateQueries();
        if (variables.lineAccounts || variables.exchangeRate) setLineAccounts({});
        if (variables.dueDate !== undefined) setDueDateDraft(null);
      },
    }),
  );
  // Reading the file again replaces the content with a new reading (a new revision), or makes a new proposal
  // after a rejected one. Unsaved account changes are dropped once the refetched revision has committed (#12119).
  const reextract = useMutation(
    orpc.files.reextract.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries();
        setLineAccounts({});
        setDueDateDraft(null);
      },
    }),
  );
  // Asking again for an expired proposal (#876) makes a new pending proposal from the same source; the page opens it.
  const resubmit = useMutation(
    orpc.inbox.resubmit.mutationOptions({
      onSuccess: async (created) => {
        await queryClient.invalidateQueries();
        if (mode === 'embedded') {
          onResubmitted?.(created.proposalId);
          return;
        }
        await navigate({ to: '/$slug/inbox/$id', params: { slug, id: created.proposalId } });
      },
    }),
  );
  const accountsDirty = (payload?.lines ?? []).some((l) => {
    const saved = lineAcct(l);
    return (lineAccounts[l.lineNo] ?? saved) !== saved;
  });
  const isPurchase = payload !== null && payload.direction !== 'sale';
  const savedDueDate = isPurchase ? (payload.invoice.dueDate ?? null) : null;
  const dueDateValue = dueDateDraft ?? (savedDueDate ?? '');
  const dueDateNormalized = dueDateValue.trim() === '' ? null : dueDateValue.trim();
  const dueDateDirty = isPurchase && dueDateDraft !== null && dueDateNormalized !== savedDueDate;
  const dueDateValid = !isPurchase || dueDateNormalized === null || (payload !== null && dueDateNormalized >= payload.invoice.issueDate);
  const dirty = accountsDirty || dueDateDirty;
  const busy = approve.isPending || reject.isPending || edit.isPending || reextract.isPending || resubmit.isPending;

  const item = detail.data;
  const pending = item?.status === 'pending';
  const reversal = item?.reversal ?? null;
  // A voucher (#327) is approved as shown, like a reversal: no line accounts, no invoice checks.
  const voucher = item?.voucher ?? null;
  // The code the voucher was given when it was approved (PC00001 and the like).
  const voucherCode = (voucher && item?.status === 'executed' && item.result?.voucherCode) || null;
  // A general journal voucher (NVK, #888) is approved as shown too.
  const journalVoucher = item?.journalVoucher ?? null;
  const journalVoucherCode = (journalVoucher && item?.status === 'executed' && item.result?.voucherCode) || null;
  // Standalone TK 141 employee advance request, cash refund (#11438), & expense claim (#10103, Wave 5C-B2): approved as shown on their own R3 cards.
  const advanceRequest = item?.advanceRequest ?? null;
  const advanceRefund = item?.advanceRefund ?? null;
  const expenseClaim = item?.expenseClaim ?? null;
  // What an AI coworker asks to do in an Engage line (E4 #3863): approved as shown, on its own card, like an ads change.
  const engage = item?.engage ?? null;
  // A member or a viewer who opens one gets no `engage` view from the kernel (only owners and admins read the proposed text); they see a plain card, not the invoice layout.
  const engageHidden = item !== undefined && engage === null && isEngageCardKind(item.kind);
  // A partner-originated bank reconciliation proposal (#11953, ADR-0070): approved as shown on its plain card.
  const partnerReconciliation = item?.kind === 'finance.partner_reconciliation';
  // Vy -> Ly draft-only action proposal (#13376): owner/admin sees itemized preview; approval records acknowledgment only.
  const vyLyDraft = item?.vyLyDraft ?? null;
  const vyLyDraftCard = item?.kind === 'finance.vy_ly_action_draft';
  const plain = reversal !== null || voucher !== null || journalVoucher !== null || advanceRequest !== null || advanceRefund !== null || expenseClaim !== null || ads || issue || engage !== null || engageHidden || partnerReconciliation || vyLyDraftCard;
  const failed = payload?.checks.filter((c) => c.status === 'fail').length ?? 0;
  const blocked = payload?.checks.some((c) => c.status === 'fail' && BLOCKING_CHECK_IDS.includes(c.id)) ?? false;
  // As the kernel decides (kernel.proposal.approve): an XML invoice whose signature is not verified, including one read
  // before #674, which has no verification stored.
  const unverified = item?.signatureStatus === 'unverified';
  const acceptUnverified = item !== undefined && acceptUnverifiedRevision === item.revision;
  const signatureCheck = payload?.checks.find((c) => c.id === 'signature');
  // The approve buttons are enabled exactly when this holds, and the A shortcut uses the same value.
  // A reply on a thread that has moved on, or with an ungrounded item figure / stock-availability promise (#6821): the card says so, and the approve button and the A key are off.
  const engageMoved = pending && !!engage?.about.some((a) => a.label === 'conversationMoved');
  const engageItemFlagged = pending && !!engage && isEngageItemFlagged(engage.about);
  const engageApproveDescribedBy = [engageMoved ? ENGAGE_MOVED_NOTE_ID : null, engageItemFlagged ? ENGAGE_ITEM_FLAG_NOTE_ID : null].filter(Boolean).join(' ') || undefined;
  const approveReady =
    item !== undefined &&
    pending &&
    item.canApprove &&
    !busy &&
    // A reply on a thread that has moved on or flagged by deterministic item figure/promise check is refused: not offered for one-click approval.
    !engageMoved &&
    !engageItemFlagged &&
    (plain ? (!issue || !!issueView.data) && (!ads || !adsView.isPending) && (!vyLyDraftCard || !!vyLyDraft) : !dirty && !!payload && !blocked && unclassified === 0 && (failed === 0 || acceptFailed) && (!unverified || acceptUnverified) && latePostingValid);
  const submitApproval = () => {
    if (!item) return;
    if (plain) {
      approve.mutate({ id, revision: item.revision, idempotencyKey });
      return;
    }
    approve.mutate({
      id,
      revision: item.revision,
      idempotencyKey,
      lineAccounts: lines.map((l) => ({ lineNo: l.lineNo, account: l.account })),
      ...(failed > 0 ? { acceptFailedChecks: acceptFailed } : {}),
      ...(unverified ? { acceptUnverifiedSignature: acceptUnverified } : {}),
      ...(latePosting ? { postingDate: latePosting } : {}),
    });
  };

  // Review shortcuts (issue #315): J or N the next pending proposal, A approve, E the first account to edit, R the reject
  // dialog (#1580, DESIGN.md §5.2). In embedded mode InboxPage owns J/K/N/P over the visible list; this component keeps A/E/R.
  const pendingList = useQuery({ ...orpc.inbox.list.queryOptions({ input: { status: 'pending' } }), enabled: mode === 'page' });
  const linesRef = useRef<HTMLDivElement>(null);
  const nextId = mode === 'page' && pendingList.data ? nextPendingId(pendingList.data, id) : null;
  const previousId = mode === 'page' && pendingList.data ? previousPendingId(pendingList.data, id) : null;
  const handlers: ReviewHandlers = {
    ...(mode === 'page' && nextId && nextId !== id ? { next: () => void navigate({ to: '/$slug/inbox/$id', params: { slug, id: nextId } }) } : {}),
    ...(mode === 'page' && previousId ? { previous: () => void navigate({ to: '/$slug/inbox/$id', params: { slug, id: previousId } }) } : {}),
    ...(approveReady && !stepUp ? { approve: submitApproval } : {}),
    ...(pending && item?.canEdit && !busy && payload
      ? { edit: () => linesRef.current?.querySelector<HTMLSelectElement>('select:not(:disabled)')?.focus() }
      : {}),
    ...(pending && item?.canReject && !busy ? { reject: () => setRejectOpen(true) } : {}),
  };
  useReviewShortcuts(handlers);

  // (#12077) The page is never without its one h1: while the proposal loads, when it fails and when it is not there, the screen is named for assistive technology (and the 360px axe walk, page-has-heading-one); the
  // proposal's own header below is the h1 once it is loaded. Embedded in the Inbox it is an h2 under that page's own h1, so only the page mode names itself here.
  // The placeholder has NO size, not the 1px of `sr-only`: a browser test that waits for the first visible `main h1` (screen-titles.spec.ts) treats a box with no area as not there yet, so it reads the real title and not this placeholder.
  const screenName = mode === 'page' ? <h1 className="absolute size-0 overflow-hidden">{ti('title')}</h1> : null;
  if (detail.isLoading) {
    return (
      <>
        {screenName}
        <ProposalSkeleton />
      </>
    );
  }
  if (detail.error) {
    return (
      <>
        {screenName}
        <ErrorText>{errorMessage(detail.error)}</ErrorText>
      </>
    );
  }
  if (!item) return screenName;
  // A foreign-currency invoice converted at a rate is shown in the org book currency, its amounts as booked (#918, #11184).
  const foreign = payload?.invoice.foreign ?? null;
  const currency = foreign ? bookCurrency : (payload?.invoice.currency ?? bookCurrency);
  // Still in its own currency and waiting for the rate the accountant enters (a new revision).
  const needsRate = !!payload && !foreign && payload.invoice.currency.toUpperCase() !== bookCurrency;
  const money = (value: string | null | undefined) => f.money(value, currency);
  const reading = item.extraction?.inFlight ?? false;
  const fileId = item.file?.id;
  const reextractButton =
    item.canReextract && fileId ? (
      <ConfirmDialog
        render={<Button loading={reextract.isPending} variant="outline" size="lg" />}
        disabled={busy}
        title={t('rereadTitle')}
        description={
          pending ? t('rereadPending') : item.voided ? t('rereadVoided') : item.status === 'expired' ? t('rereadExpired') : t('rereadOther')
        }
        confirm={t('reread')}
        onConfirm={() => reextract.mutate({ fileId, idempotencyKey: crypto.randomUUID() })}
      >
        {t('reread')}
      </ConfirmDialog>
    ) : null;
  const lastRun = item.extraction;
  // A pending run older than REEXTRACT_STALE_MINUTES keeps status 'pending' in the DB while the query returns
  // inFlight: false and STALE_RUN_ERROR, so treat that stale state as a failed run too (#5658).
  const lastRunFailed =
    lastRun !== null &&
    (lastRun.status === 'failed' || (lastRun.status === 'pending' && !lastRun.inFlight && lastRun.error !== null)) &&
    lastRun.version !== lastRun.proposalVersion;
  // After a fresh code the step-up prompt repeats the refused request as sent, not the page as it is now: if someone
  // saved a new revision meanwhile, the kernel answers STALE_REVISION instead of approving what this user never saw.
  // The same idempotency key keeps it one approval.
  const refusedVoucher = voucherProblem(approve.error);
  const refusedJournalVoucher = journalVoucherProblem(approve.error);
  const retryApproval = () => {
    if (approve.variables) approve.mutate(approve.variables);
  };

  // Who proposed it (DESIGN.md §5.1, #3599): the Finance coworker, and what chose the accounts when it was one thing for every line. An AI agent's own proposal says so in its chip.
  // An account the reviewer changed here is theirs, whatever rule chose the first one; putting the original back gives the rule's source again.
  const source = proposalSource(
    (payload?.lines ?? []).map((l) => {
      const chosen = lineAccounts[l.lineNo];
      const saved = lineAcct(l);
      return chosen !== undefined && chosen !== saved ? { account: chosen, accountRule: { source: 'user' } } : l;
    }),
    UNCLASSIFIED_ACCOUNT_CODE,
  );
  const proposedBy = !payload || item.requestedByAgent ? null : source ? t('proposedByWith', { source: t(`proposedBySource.${source}`) }) : t('proposedBy');

  // The account select of a line (#3599): the whole width of the card, under the line's text.
  const accountSelect = (l: (typeof lines)[number]) => (
    <NativeSelect
      size="sm"
      disabled={!item.canEdit || busy}
      aria-label={sale ? t('revenueAccountFor', { line: String(l.lineNo) }) : t('debitAccountFor', { line: String(l.lineNo) })}
      className="w-full min-h-11"
      value={l.account === UNCLASSIFIED_ACCOUNT_CODE ? '' : l.account}
      onChange={(e) => setLineAccounts((prev) => ({ ...prev, [l.lineNo]: e.target.value }))}
    >
      {/* No account is preselected for a line no rule matched (#2091): the reviewer must choose one. */}
      {l.account === UNCLASSIFIED_ACCOUNT_CODE && (
        <NativeSelectOption value="" disabled>
          {t('pickAccount')}
        </NativeSelectOption>
      )}
      {/* Accounts in use that fit the direction (#430), plus the line's own even if it was deactivated since (#319). */}
      {pickableAccounts(accounts.data ?? [], l.account === UNCLASSIFIED_ACCOUNT_CODE ? null : l.account, sale ? 'sale' : 'purchase').map((a) => (
        <NativeSelectOption key={a.code} value={a.code}>
          {accountLabel(a)}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );

  // The proposal's actions (#1409): in the header from sm up; on a phone in page mode, in a bar fixed to the bottom while it is
  // pending, so the reviewer acts where the entry was read. One placement is rendered, so each button is on the page once.
  const headerActions = (
    pending ? (
      <>
        {item.sourceFlowId && (
          <Badge variant="brand" data-testid="proposal-detail-flow-badge">
            {item.sourceFlowName ? t('flowProposedNamed', { name: item.sourceFlowName }) : t('flowProposed')}
          </Badge>
        )}
        {item.requestedByAgent && <Badge variant="proposal">{t('agentProposed', { name: item.requestedByAgent.name })}</Badge>}
        {item.requestedByMcp && (
          <Badge variant="proposal">
            {item.requestedByMcp.coworker
              ? t('mcpCoworkerProposed', { name: coworkerNames[item.requestedByMcp.coworker] })
              : t('mcpProposed', { client: item.requestedByMcp.client, host: item.requestedByMcp.host })}
          </Badge>
        )}
        {reextractButton}
        {item.canReject && (
          // The reason is asked in a dialog (#1512) that stays open until the rejection is done, so a refusal is
          // shown where the reason was typed and the reviewer can try again without typing it twice.
          <Dialog
            open={rejectOpen}
            onOpenChange={(open) => {
              setRejectOpen(open);
              // A refusal shown in the dialog belongs to that attempt: reopening starts without it.
              if (!open) reject.reset();
            }}
          >
            <DialogTrigger render={<Button variant="destructive" size="lg" />} disabled={busy}>
              {t('reject')}
            </DialogTrigger>
            <DialogContent variant="destructive" closeLabel={root('common.close')}>
              <form
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  const reason = rejectReason.trim();
                  reject.mutate({ id, ...(reason ? { reason: reason.slice(0, 500) } : {}) });
                }}
              >
                <DialogHeader>
                  <DialogTitle>{t('rejectTitle')}</DialogTitle>
                  <DialogDescription>{t('rejectDescription')}</DialogDescription>
                </DialogHeader>
                <Label className="flex-col items-stretch gap-1 font-normal">
                  <span className="text-muted-foreground">{t('rejectReason')}</span>
                  <Textarea
                    maxLength={500}
                    placeholder={t('rejectReasonPlaceholder')}
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                  />
                </Label>
                {reject.error && <ErrorText>{errorMessage(reject.error)}</ErrorText>}
                <DialogFooter>
                  <DialogClose render={<Button type="button" variant="outline" />}>{root('common.cancel')}</DialogClose>
                  <Button loading={reject.isPending} type="submit" variant="destructive">
                    {t('reject')}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        )}
        {item.canEdit && dirty && (
          <Button
            loading={edit.isPending}
            variant="outline"
            size="lg"
            disabled={busy || (dueDateDirty && !dueDateValid)}
            onClick={() =>
              edit.mutate({
                id,
                revision: item.revision,
                idempotencyKey: crypto.randomUUID(),
                ...(accountsDirty ? { lineAccounts: lines.map((l) => ({ lineNo: l.lineNo, account: l.account })) } : {}),
                ...(dueDateDirty ? { dueDate: dueDateNormalized } : {}),
              })
            }
          >
            {t('saveEdit')}
          </Button>
        )}
        {item.canApprove && reversal && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveReversal')}
          </Button>
        )}
        {item.canApprove && voucher && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveVoucher')}
          </Button>
        )}
        {item.canApprove && journalVoucher && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveJournalVoucher')}
          </Button>
        )}
        {item.canApprove && advanceRequest && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveAdvanceRequest')}
          </Button>
        )}
        {item.canApprove && advanceRefund && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveAdvanceRefund')}
          </Button>
        )}
        {item.canApprove && expenseClaim && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveExpenseClaim')}
          </Button>
        )}
        {item.canApprove && partnerReconciliation && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approvePartnerReconciliation')}
          </Button>
        )}
        {item.canApprove && vyLyDraft && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveVyLyDraft')}
          </Button>
        )}
        {item.canApprove && ads && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {adsLaunch ? t(adsHeldOnly ? 'approveCampaignHeldOnly' : 'approveCampaignLaunch', { amount: f.money(adsLaunch.amount, adsLaunch.currency) }) : adsManage ? t('approveAdsManage', { amount: f.money(adsManage.amount, adsManage.currency) }) : t('approveAds')}
          </Button>
        )}
        {item.canApprove && engage && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval} {...(engageApproveDescribedBy ? { 'aria-describedby': engageApproveDescribedBy } : {})}>
            {t(engageApproveKey(item.kind))}
          </Button>
        )}
        {item.canApprove && issue && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approveIssue')}
          </Button>
        )}
        {item.canApprove && !plain && (
          <Button ref={approveRef} loading={approve.isPending} size="lg" disabled={!approveReady} onClick={submitApproval}>
            {t('approve')}
          </Button>
        )}
      </>
    ) : (
      <>
        {item.sourceFlowId && (
          <Badge variant="brand" data-testid="proposal-detail-flow-badge">
            {item.sourceFlowName ? t('flowProposedNamed', { name: item.sourceFlowName }) : t('flowProposed')}
          </Badge>
        )}
        {item.requestedByAgent && <Badge variant="proposal">{t('agentProposed', { name: item.requestedByAgent.name })}</Badge>}
        {item.requestedByMcp && (
          <Badge variant="proposal">
            {item.requestedByMcp.coworker
              ? t('mcpCoworkerProposed', { name: coworkerNames[item.requestedByMcp.coworker] })
              : t('mcpProposed', { client: item.requestedByMcp.client, host: item.requestedByMcp.host })}
          </Badge>
        )}
        {reextractButton}
        {item.canResubmit && (
          <ConfirmDialog
            render={<Button loading={resubmit.isPending} size="lg" />}
            disabled={busy}
            title={t('resubmitTitle')}
            description={t('resubmitDescription')}
            confirm={t('resubmit')}
            onConfirm={() => resubmit.mutate({ id, idempotencyKey: crypto.randomUUID() })}
          >
            {t('resubmit')}
          </ConfirmDialog>
        )}
        {/* Every status in words, in its one chip (DESIGN.md §4.4, #2000). */}
        <Badge variant={item.status === 'expired' && item.supersededBy ? 'secondary' : PROPOSAL_STATUS_VARIANT[item.status]}>
          {item.status === 'executed'
            ? t(issue ? 'issueExecutedAt' : 'executedAt', { at: f.dateTime(item.decidedAt) })
            : item.status === 'expired' && item.supersededBy
              ? t('supersededBadge')
              : t(`status.${item.status}`)}
        </Badge>
        {item.voided && <Badge variant="destructive">{t('voidedBadge')}</Badge>}
        {!item.voided && item.confidenceTier && (
          <ConfidenceTierBadge tier={item.confidenceTier} score={item.confidenceScore} />
        )}
        {/* DESIGN.md §5.1: every decision links to its audit log entry. By id alone, the log lists the decision (the
            proposal as object) and what it ran (the rows that name the proposal), as kernel.audit.list matches it. */}
        {canReadAudit && (
          <Link
            to="/$slug/audit"
            params={{ slug }}
            search={{ targetId: id }}
            className="inline-flex min-h-11 items-center text-sm text-link hover:underline"
          >
            {t('auditLink')}
          </Link>
        )}
      </>
    )
  );

  const titleText = (sale ? payload?.buyer.name || null : payload?.seller.name) ?? item.title;
  const subtitleText = payload
    ? [
        payload.invoice.series
          ? t('invoiceWithSeries', { series: payload.invoice.series, number: payload.invoice.number, date: f.date(payload.invoice.issueDate) })
          : t('invoice', { number: payload.invoice.number, date: f.date(payload.invoice.issueDate) }),
        proposedBy,
      ]
        .filter(Boolean)
        .join(' · ')
    : reversal
      ? t('reversalSubtitle')
      : voucher
        ? voucherCode
          ? t('voucherSubtitlePosted', { type: root(`vouchers.types.${voucher.type}`), code: voucherCode, date: f.date(voucher.date) })
          : t('voucherSubtitle', { type: root(`vouchers.types.${voucher.type}`), date: f.date(voucher.date) })
        : journalVoucher
          ? journalVoucherCode
            ? t('journalVoucherSubtitlePosted', { code: journalVoucherCode, date: f.date(journalVoucher.date) })
            : t('journalVoucherSubtitle', { date: f.date(journalVoucher.date) })
          : advanceRequest
            ? t('advanceRequestSubtitle', { name: advanceRequest.partyName, date: f.date(advanceRequest.date) })
          : advanceRefund
            ? t('advanceRefundSubtitle', { name: advanceRefund.partyName, date: f.date(advanceRefund.date) })
            : expenseClaim
              ? t('expenseClaimSubtitle', { name: expenseClaim.partyName, date: f.date(expenseClaim.date) })
              : vyLyDraftCard
                ? t('vyLyDraftSubtitle')
                : ads
            ? t(adsLaunch ? (adsHeldOnly ? 'adsLaunchHeldSubtitle' : 'adsLaunchSubtitle') : adsManage ? 'adsManageSubtitle' : 'adsSubtitle')
            : issue
              ? t('issueSubtitle')
              : engage
                ? t('engageSubtitle')
                : undefined;

  const subtitleInfoText = payload
    ? undefined
    : reversal
      ? t('reversalSubtitleInfo')
      : voucher
        ? voucherCode
          ? undefined
          : t('voucherSubtitleInfo', { type: root(`vouchers.types.${voucher.type}`), date: f.date(voucher.date) })
        : journalVoucher
          ? journalVoucherCode
            ? undefined
            : t('journalVoucherSubtitleInfo', { date: f.date(journalVoucher.date) })
          : undefined;

  const hasDynamicSubtitle = Boolean(
    payload || voucher || journalVoucher || advanceRequest || advanceRefund || expenseClaim,
  );
  const embeddedInfo = subtitleInfoText ?? (!hasDynamicSubtitle ? subtitleText : undefined);
  const embedded = mode === 'embedded';

  return (
    <>
      {embedded ? (
        <header className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b pb-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">{titleText}</h2>
              {embeddedInfo && (
                <InfoPopover label={titleText} side="bottom" align="start">
                  {embeddedInfo}
                </InfoPopover>
              )}
              <Link
                to="/$slug/inbox/$id"
                params={{ slug, id }}
                className="inline-flex min-h-6 items-center text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {ti('preview.openDetail')}
              </Link>
            </div>
            {hasDynamicSubtitle && subtitleText && <p className="mt-1 text-sm text-muted-foreground">{subtitleText}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">{headerActions}</div>
        </header>
      ) : (
        <>
          <Link to="/$slug/inbox" params={{ slug }} className="text-sm text-subtle-foreground hover:text-muted-foreground">
            {t('back')}
          </Link>
          <div className="mt-3">
            <PageHeader
              title={titleText}
              inlineSubtitle={hasDynamicSubtitle ? subtitleText : undefined}
              subtitle={hasDynamicSubtitle ? undefined : subtitleText}
              info={subtitleInfoText}
              actions={wide || !pending ? headerActions : undefined}
            />
          </div>
        </>
      )}
      <StepUpDialog
        open={stepUp}
        action={reversal ? t('stepUpApproveReversal') : voucher ? t('stepUpApproveVoucher') : journalVoucher ? t('stepUpApproveJournalVoucher') : advanceRequest ? t('stepUpApproveAdvanceRequest') : advanceRefund ? t('stepUpApproveAdvanceRefund') : expenseClaim ? t('stepUpApproveExpenseClaim') : vyLyDraftCard ? t('stepUpApproveVyLyDraft') : ads ? t('stepUpApproveAds') : issue ? t('stepUpApproveIssue') : engage ? t('stepUpApproveEngage') : t('stepUpApprove')}
        onVerified={retryApproval}
        onCancel={() => approve.reset()}
        returnFocus={() => approveRef.current}
      />
      {((approve.error && !stepUp) || reject.error || edit.error || reextract.error || resubmit.error) && (
        <div className="mb-4">
          <ErrorText>
            {reversal && approve.error && !stepUp
              ? reversalErrorMessage(approve.error, root, locale)
              : voucher && approve.error && !stepUp && refusedVoucher
                ? root(`vouchers.problems.${refusedVoucher}`)
              : journalVoucher && approve.error && !stepUp && refusedJournalVoucher
                ? root(`journalVoucher.problems.${refusedJournalVoucher}`)
              : errorMessage((stepUp ? null : approve.error) ?? reject.error ?? edit.error ?? reextract.error ?? resubmit.error)}
          </ErrorText>
        </div>
      )}
      {/* An expired proposal (#876): why it expired (or was superseded by a newer proposal, #8317), and what can be done with it. */}
      {item.status === 'expired' && (
        <div className="mb-4 space-y-1 text-sm text-muted-foreground" role="status">
          {item.supersededBy ? (
            <>
              <p>
                {item.kind === 'kernel.conversation_reply'
                  ? t('supersededReplyNotice', { at: f.dateTime(item.decidedAt) })
                  : t('supersededNotice', { at: f.dateTime(item.decidedAt) })}
              </p>
              <p>
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: item.supersededBy }}
                  className="inline-flex min-h-11 items-center text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t('openSupersededBy')}
                </Link>
              </p>
            </>
          ) : (
            <>
              <p>{t('expiredNotice', { days: item.expiredAfterDays ?? 0, at: f.dateTime(item.decidedAt) })}</p>
              {item.resubmittedAs ? (
                <p>
                  {t('resubmittedAs')}{' '}
                  <Link to="/$slug/inbox/$id" params={{ slug, id: item.resubmittedAs }} className="text-link underline">
                    {t('openResubmitted')}
                  </Link>
                </p>
              ) : (
                <p>{item.canResubmit ? t('expiredResubmitHint') : t('expiredAuthorHint')}</p>
              )}
            </>
          )}
        </div>
      )}
      {item.resubmittedFrom && (
        <p className="mb-4 text-sm text-muted-foreground">
          {t('resubmittedFrom')}{' '}
          <Link to="/$slug/inbox/$id" params={{ slug, id: item.resubmittedFrom }} className="text-link underline">
            {t('openExpired')}
          </Link>
        </p>
      )}
      {/* An executed purchase whose document was voided by reversing its entry (#165). */}
      {item.voided && (
        <p className="mb-4 text-sm text-muted-foreground">
          {t('voidedNotice')} {reextractButton ? t('voidedReread') : t('voidedNoReread')}
        </p>
      )}
      {reversal && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('reversalFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('reversalNotEligible')}</p>
          )}
          <ReversalCard
            reversal={reversal}
            slug={slug}
            attribution={{ pending, requestedByAgent: item.requestedByAgent, requestedByMcp: item.requestedByMcp }}
          />
        </div>
      )}
      {voucher && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('voucherFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('voucherNotEligible')}</p>
          )}
          <VoucherCard
            voucher={voucher}
            code={voucherCode}
            slug={slug}
            accountName={accountName}
            attribution={{ pending, requestedByAgent: item.requestedByAgent, requestedByMcp: item.requestedByMcp }}
          />
        </div>
      )}
      {journalVoucher && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t(item.coAuthor ? 'journalCoAuthorFourEyes' : 'voucherFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('voucherNotEligible')}</p>
          )}
          <JournalVoucherCard
            voucher={journalVoucher}
            code={journalVoucherCode}
            slug={slug}
            accountName={accountName}
            proposalId={item.id}
            attribution={{ pending, requestedByAgent: item.requestedByAgent, requestedByMcp: item.requestedByMcp }}
          />
        </div>
      )}
      {advanceRequest && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('voucherFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('voucherNotEligible')}</p>
          )}
          <AdvanceRequestProposalCard advance={advanceRequest} slug={slug} accountName={accountName} pending={pending} />
        </div>
      )}
      {advanceRefund && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('voucherFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('voucherNotEligible')}</p>
          )}
          <AdvanceRefundProposalCard refund={advanceRefund} slug={slug} accountName={accountName} pending={pending} />
        </div>
      )}
      {expenseClaim && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('voucherFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
            <p className="mb-4 text-sm text-subtle-foreground">{t('voucherNotEligible')}</p>
          )}
          <ExpenseClaimProposalCard claim={expenseClaim} slug={slug} accountName={accountName} pending={pending} />
        </div>
      )}
      {vyLyDraftCard && (
        <div className="mb-6">
          {vyLyDraft ? (
            <>
              {pending && !item.canApprove && item.approveReason === 'four_eyes' && (
                <p className="mb-4 text-sm text-muted-foreground">{t('vyLyDraftFourEyes')}</p>
              )}
              {pending && !item.canApprove && item.approveReason === 'not_eligible' && (
                <p className="mb-4 text-sm text-subtle-foreground">{t('vyLyDraftNotEligible')}</p>
              )}
              <VyLyDraftProposalCard draft={vyLyDraft} slug={slug} pending={pending} />
            </>
          ) : (
            <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground" role="note">
              {t('vyLyDraftRestricted')}
            </p>
          )}
        </div>
      )}
      {ads && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('adsFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && <p className="mb-4 text-sm text-subtle-foreground">{t('adsNotEligible')}</p>}
          <AdsProposalCard id={item.id} title={item.title} slug={slug} />
        </div>
      )}
      {engage && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('engageFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && <p className="mb-4 text-sm text-subtle-foreground">{t('engageNotEligible')}</p>}
          <EngageProposalCard engage={engage} kind={item.kind} status={item.status} superseded={Boolean(item.supersededBy)} client={item.requestedByMcp ?? null} slug={slug} />
          {pending && item.kind === 'crm.order_shipment_create' && <LiveShipmentFeeQuote key={item.id} engage={engage} />}
        </div>
      )}
      {engageHidden && (
        <div className="mb-6">
          <EngageProposalHiddenCard status={item.status} superseded={Boolean(item.supersededBy)} client={item.requestedByMcp ?? null} />
        </div>
      )}
      {issue && (
        <div className="mb-6">
          {pending && !item.canApprove && item.approveReason === 'four_eyes' && <p className="mb-4 text-sm text-muted-foreground">{t('issueFourEyes')}</p>}
          {pending && !item.canApprove && item.approveReason === 'not_eligible' && <p className="mb-4 text-sm text-subtle-foreground">{t('issueNotEligible')}</p>}
          <EInvoiceIssueCard view={issueView} title={item.title} slug={slug} pending={pending} />
        </div>
      )}
      {reading && (
        <p className="mb-4 flex items-center gap-2 text-sm text-link">
          <Spinner />
          {t('reading', { version: String(lastRun?.version ?? '') })}
        </p>
      )}
      {!reading && lastRunFailed && (
        <div className="mb-4" data-testid="last-run-failed">
          <ErrorText>
            {t('lastRunFailed', { version: String(lastRun?.version ?? ''), error: lastRun?.error ?? t('lastRunUnknownError') })}
            {pending ? ` ${t('lastRunKept')}` : ''}
          </ErrorText>
        </div>
      )}
      {/* A phone has no keyboard for them (#1409); embedded mode relies on InboxPage's queue legend. */}
      {mode === 'page' && wide && pending && (item.canApprove || item.canEdit || item.canReject) && <p className="mb-4 text-xs text-subtle-foreground">{t('shortcuts')}</p>}
      {pending && !plain && unclassified > 0 && (
        <p className="mb-4 text-sm text-warning" data-testid="unclassified-notice">
          {t('unclassifiedNotice', { count: unclassified })}
        </p>
      )}
      {pending && dirty && (
        <p className="mb-4 text-sm text-muted-foreground">{t('dirty')}</p>
      )}
      {pending && !plain && !dirty && item.approveReason === 'four_eyes' && (
        <p className="mb-4 text-sm text-muted-foreground">{t('fourEyes')}</p>
      )}
      {pending && !plain && !dirty && item.approveReason === 'not_eligible' && (
        <p className="mb-4 text-sm text-subtle-foreground">{t('notEligible')}</p>
      )}
      {pending && blocked && (
        <div className="mb-4">
          <ErrorText>
            {payload?.checks.some((c) => c.status === 'fail' && c.id === 'amount_scale')
              ? t('blockedBelowDong')
              : payload?.extractionMethod === 'einvoice_xml'
                ? t('blockedXml')
                : t('blockedAi')}
          </ErrorText>
        </div>
      )}
      {/* An invoice read from a PDF whose text carried the seller's lookup link and code (#2268): the original XML is a few
          clicks away on the provider's page. Uploaded here it is read like any upload, in this proposal's legal entity. */}
      {!plain && pending && payload && payload.extractionMethod !== 'einvoice_xml' && (payload.lookupHints?.length ?? 0) > 0 && (
        <LookupOriginalCard hints={payload.lookupHints ?? []} sellerTaxCode={payload.seller.taxCode} legalEntityId={detail.data?.legalEntityId ?? undefined} />
      )}
      {/* The original XML that came after this invoice was posted (#2320): evidence beside the posting, which it never changes. */}
      {!plain && (detail.data?.originals?.length ?? 0) > 0 && <AttachedOriginalsCard originals={detail.data?.originals ?? []} />}
      {/* What the original says differently, from the books and the original's own reading, and the coworker's words on it (#2376): a read, with no button. */}
      {!plain && (detail.data?.originals?.length ?? 0) > 0 && <OriginalDifference proposalId={id} originals={detail.data?.originals ?? []} />}
      {/* What a person may do about it (#2376 B2): reverse the posting, then read the original again; each step is an existing command a person presses. */}
      {!plain && (detail.data?.originals?.length ?? 0) > 0 && <OriginalRemedy proposalId={id} slug={slug} role={org.data?.role} originals={detail.data?.originals ?? []} />}
      {!plain && unverified && (
        <Card padding="md" className="mb-4 block space-y-2 border border-destructive/60 ring-0" data-testid="signature-unverified">
          <p className="text-sm font-medium text-foreground">{t('signatureUnverifiedTitle')}</p>
          <p className="text-sm text-muted-foreground">{signatureCheck ? invoiceCheckMessage(signatureCheck, root, { money, date: f.date }) : t('signatureUnverifiedTitle')}</p>
          <p className="text-sm text-muted-foreground">{t('signatureUnverifiedHint')}</p>
          {pending && item.canApprove && (
            <Label className="font-normal text-muted-foreground">
              <Checkbox checked={acceptUnverified} disabled={busy} onCheckedChange={(checked) => setAcceptUnverifiedRevision(checked ? item.revision : null)} />
              {t('acceptUnverified')}
            </Label>
          )}
        </Card>
      )}
      {pending && !blocked && failed > 0 && (
        <div className="mb-4 space-y-2">
          <ErrorText>{t('failedChecks', { count: failed })}</ErrorText>
          <Label className="font-normal text-muted-foreground">
            <Checkbox checked={acceptFailed} disabled={busy} onCheckedChange={(checked) => setAcceptFailed(checked)} />
            {t('acceptFailed')}
          </Label>
        </div>
      )}

      {pending && (invoiceLocked || invoiceBeforeOpening) && payload && firstOpenDay && (
        <Card padding="md" className="mb-4 block space-y-3 border border-warning/60 ring-0" data-testid="late-posting">
          {invoiceLocked && lockedThrough ? (
            <>
              <p className="text-sm font-medium text-foreground">{t('lateTitle', { through: f.date(lockedThrough) })}</p>
              <p className="text-sm text-muted-foreground">{t('lateNotice', { date: f.date(payload.invoice.issueDate) })}</p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-foreground">{t('lateTitleOpening', { date: f.date(openingDate ?? '') })}</p>
              <p className="text-sm text-muted-foreground">{t('lateNoticeOpening', { date: f.date(payload.invoice.issueDate) })}</p>
            </>
          )}
          {item.canApprove && (
            <Label className="font-normal text-muted-foreground">
              <Checkbox checked={postLate} disabled={busy} onCheckedChange={(checked) => setPostLate(checked)} />
              {invoiceLocked ? t('latePost') : t('latePostOpening')}
            </Label>
          )}
          {item.canApprove && postLate && (
            <div className="space-y-1">
              <Label htmlFor="posting-date">{t('lateDate')}</Label>
              <DateInput
                id="posting-date"
                className="w-44"
                min={firstOpenDay}
                max={vietnamToday()}
                disabled={busy}
                value={chosenPostingDate ?? ''}
                onChange={setPostingDate}
              />
              <p className="text-xs text-subtle-foreground">{t('lateHint', { date: f.date(payload.invoice.issueDate) })}</p>
              {!latePostingValid && <p className="text-sm text-destructive">{t('lateDateInvalid', { from: f.date(firstOpenDay) })}</p>}
            </div>
          )}
        </Card>
      )}
      {item.status === 'executed' && payload && item.result?.postingDate && (
        <p className="mb-4 text-sm text-muted-foreground" data-testid="late-posted">
          {t('latePosted', { date: f.date(item.result.postingDate), invoiceDate: f.date(payload.invoice.issueDate) })}
        </p>
      )}
      {sale && <p className="mb-4 text-sm text-muted-foreground">{t('saleNotice')}</p>}
      <div className={embedded ? 'space-y-4' : 'grid gap-6 lg:grid-cols-5'}>
        <div className={embedded ? 'min-w-0 space-y-4' : 'min-w-0 space-y-6 lg:col-span-3'}>
          {payload && (
            <Card padding="md" className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="text-xs text-subtle-foreground">{sale ? t('sellerOwn') : t('seller')}</p>
                <p className="mt-1 text-sm font-medium text-foreground">{payload.seller.name}</p>
                <p className="text-xs text-muted-foreground">{t('taxCode', { code: payload.seller.taxCode ?? t('noTaxCode') })}</p>
                <p className="text-xs text-subtle-foreground">{payload.seller.address}</p>
              </div>
              <div>
                <p className="text-xs text-subtle-foreground">{sale ? t('customer') : t('buyer')}</p>
                <p className="mt-1 text-sm font-medium text-foreground">{payload.buyer.name || t('notStated')}</p>
                <p className="text-xs text-muted-foreground">{t('taxCode', { code: payload.buyer.taxCode ?? t('noTaxCode') })}</p>
                {/* The customer on the customers screen (#670), found by its tax code, else its name. */}
                {sale && partySearch(payload.buyer) && (
                  <Link to="/$slug/customers" params={{ slug }} search={{ q: partySearch(payload.buyer) }} className="mt-1 inline-block text-xs text-link hover:underline">
                    {t('viewCustomer')}
                  </Link>
                )}
              </div>
              {/* With several legal entities, whose books the invoice goes to (#1542): the proposal's own, never moved (#1764);
                  one entity shows nothing. */}
              {books.entities.length > 1 && entity.effective && (
                <div className="sm:col-span-2">
                  <p className="text-xs text-subtle-foreground">{t('entity')}</p>
                  <p className="mt-1 text-sm text-foreground">{entityName(entity.effective)}</p>
                </div>
              )}
              <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                <div>
                  <p className="text-xs text-subtle-foreground">{t('subtotal')}</p>
                  <p className="text-sm text-foreground tabular-nums">{money(payload.invoice.subtotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-subtle-foreground">{t('vat')}</p>
                  <p className="text-sm text-foreground tabular-nums">{money(payload.invoice.vatTotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-subtle-foreground">{t('total')}</p>
                  <p className="text-base font-semibold text-foreground tabular-nums">{money(payload.invoice.total)}</p>
                </div>
                {foreign ? (
                  <p className="text-xs text-subtle-foreground sm:col-span-3">
                    {t(foreign.source === 'entered' ? 'foreignEntered' : 'foreignInvoice', {
                      currency: foreign.currency,
                      baseCurrency: bookCurrency,
                      total: f.money(foreign.total, foreign.currency),
                      rate: f.number(foreign.rate),
                    })}
                  </p>
                ) : (
                  <p className="text-xs text-subtle-foreground sm:col-span-3">{t('currency', { currency })}</p>
                )}
                {needsRate && pending && item?.canEdit && (
                  <form
                    className="flex flex-wrap items-end gap-2 sm:col-span-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!item || !enteredRate) return;
                      edit.mutate({ id, revision: item.revision, idempotencyKey: crypto.randomUUID(), exchangeRate: enteredRate });
                    }}
                  >
                    <Label className="text-xs">
                      {t('exchangeRate', { currency: payload.invoice.currency, baseCurrency: bookCurrency })}
                      <Input className="mt-1 w-40" inputMode="decimal" value={exchangeRate} onChange={(e) => setExchangeRate(e.target.value)} placeholder={bookCurrency === 'VND' ? '25450' : '1.08'} />
                    </Label>
                    <Button type="submit" variant="outline" size="sm" className="min-h-11" disabled={busy || !enteredRate}>
                      {t('saveExchangeRate')}
                    </Button>
                    {exchangeRate.trim() !== '' && (
                      <p className={enteredRate ? 'w-full text-xs text-muted-foreground' : 'w-full text-xs text-destructive'} aria-live="polite">
                        {enteredRate ? t('exchangeRateRead', { rate: f.number(enteredRate), currency: payload.invoice.currency, baseCurrency: bookCurrency }) : t('exchangeRateInvalid')}
                      </p>
                    )}
                    <p className="w-full text-xs text-subtle-foreground">{t('exchangeRateHint', { baseCurrency: bookCurrency })}</p>
                  </form>
                )}
                {!sale && pending && item?.canEdit && (
                  <form
                    className="flex flex-wrap items-end gap-2 border-t pt-3 sm:col-span-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!item || !dueDateDirty || !dueDateValid) return;
                      edit.mutate({ id, revision: item.revision, idempotencyKey: crypto.randomUUID(), dueDate: dueDateNormalized });
                    }}
                  >
                    <div className="space-y-1">
                      <Label htmlFor={dueDateInputId} className="text-xs">
                        {t('dueDate')}
                      </Label>
                      <DateInput
                        id={dueDateInputId}
                        className="w-44"
                        inputClassName="min-h-11"
                        min={payload.invoice.issueDate}
                        disabled={busy}
                        value={dueDateValue}
                        onChange={setDueDateDraft}
                        // The hint is read with the field, and the error too while there is one (#5257).
                        aria-describedby={dueDateValid ? dueDateHintId : `${dueDateHintId} ${dueDateErrorId}`}
                        aria-invalid={!dueDateValid || undefined}
                      />
                    </div>
                    <Button type="submit" variant="outline" className="min-h-11" disabled={busy || !dueDateDirty || !dueDateValid}>
                      {t('saveDueDate')}
                    </Button>
                    {savedDueDate !== null && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-11"
                        disabled={busy}
                        onClick={() => edit.mutate({ id, revision: item.revision, idempotencyKey: crypto.randomUUID(), dueDate: null })}
                      >
                        {t('clearDueDate')}
                      </Button>
                    )}
                    {!dueDateValid && (
                      <p id={dueDateErrorId} className="w-full text-xs text-destructive" aria-live="polite">
                        {t('dueDateInvalid', { date: f.date(payload.invoice.issueDate) })}
                      </p>
                    )}
                    <p id={dueDateHintId} className="w-full text-xs text-subtle-foreground">
                      {t('dueDateHint')}
                    </p>
                  </form>
                )}
                {!sale && (!pending || !item?.canEdit) && (
                  <div className="sm:col-span-3">
                    <p className="text-xs text-subtle-foreground">{t('dueDateReadOnly')}</p>
                    <p className="text-sm tabular-nums text-foreground">
                      {payload.invoice.dueDate ? f.date(payload.invoice.dueDate) : t('dueDateNotSet')}
                    </p>
                  </div>
                )}
              </div>
            </Card>
          )}

          {orgMatchesSlug && item && !item.voided && item.confidenceTier && (item.confidenceReasons?.length ?? 0) > 0 && (() => {
            const reasons = item.confidenceReasons ?? [];
            const isFinanceProposal = item.kind.startsWith('finance.') && !ads && !issue && engage === null && !engageHidden;
            const rawScore = item.confidenceScore?.trim();
            const scorePercent =
              rawScore && /^\d+(\.\d+)?$/.test(rawScore)
                ? new Decimal(rawScore).times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)
                : null;
            // When an unconverted foreign invoice awaits its exchange rate (needsRate), label the server-flagged high_value_amount
            // cap in the invoice's own currency rather than the org book currency so we neither drop the server reason nor misstate the currency.
            const confidenceCurrency = needsRate ? normalizeOrgCurrency(currency) : bookCurrency;
            const rawThreshold = highValueThresholdForCurrency(confidenceCurrency);
            const thresholdFormatted = formatMoney(
              rawThreshold,
              locale === 'en' ? 'en' : 'vi',
              confidenceCurrency,
            );
            const hasHighValueCap = reasons.includes('high_value_amount');
            const hasDuplicateCheckFlag = (payload?.checks ?? []).some(
              (c) => c.id === 'duplicate' && c.status !== 'pass',
            );
            const hasDuplicate =
              Boolean(item.duplicateOf) || reasons.includes('possible_duplicate') || hasDuplicateCheckFlag;
            const hasOverrideHistory = reasons.includes('rule_history_overridden');
            const showDuplicateCheck = (payload !== null && item.extracted) || hasDuplicate;
            const showOverrideCheck = (payload !== null && item.extracted) || hasOverrideHistory;
            const proposedByLy =
              !item.requestedByAgent &&
              !item.requestedByMcp &&
              ((payload !== null && item.extracted) || voucher?.matchedBy?.kind === 'suggested');
            const baseBasis = payload
              ? payload.extractionMethod === 'einvoice_xml'
                ? item.signatureStatus === 'verified'
                  ? t('whyProposed.basis.xmlVerified')
                  : t('whyProposed.basis.xmlUnverified')
                : payload.extractionMethod === 'pdf_text_ai'
                  ? t('whyProposed.basis.pdfAi')
                  : payload.extractionMethod === 'image_ai'
                    ? t('whyProposed.basis.imageAi')
                    : t('whyProposed.basis.invoiceOther')
              : voucher
                ? voucher.matchedBy?.kind === 'suggested'
                  ? voucher.matchedBy.reason
                    ? t('whyProposed.basis.voucherSuggested', {
                        reason: root(`proposalSurface.bankMatchReasons.${voucher.matchedBy.reason}`),
                      })
                    : t('whyProposed.basis.voucherSuggestedGeneric')
                  : voucher.matchedBy?.kind === 'manual'
                    ? t('whyProposed.basis.voucherManual')
                    : t('whyProposed.basis.voucherGeneral')
                : t('whyProposed.basis.nonInvoice');
            const basisText =
              payload && unclassified > 0
                ? t('whyProposed.basisWithUnclassified', { basis: baseBasis, count: unclassified })
                : payload && source
                  ? t('whyProposed.basisWithRule', { basis: baseBasis, rule: t(`proposedBySource.${source}`) })
                  : baseBasis;
            const activeChecks = [...(payload?.checks ?? []), ...(voucher?.checks ?? [])];
            const passCount = activeChecks.filter((c) => c.status === 'pass').length;
            const warnCount = activeChecks.length > 0 ? activeChecks.filter((c) => c.status === 'warn').length : item.warnChecks;
            const failCount = activeChecks.length > 0 ? activeChecks.filter((c) => c.status === 'fail').length : item.failedChecks;
            const anomalyCount = item.anomalyChecks ?? 0;
            const hasCheckSummary = activeChecks.length > 0 || warnCount > 0 || failCount > 0 || anomalyCount > 0;
            const checksSummary = !hasCheckSummary
              ? t('whyProposed.checksNone')
              : anomalyCount > 0
                ? t('whyProposed.checksTallyAnomaly', {
                    pass: passCount,
                    warn: warnCount,
                    fail: failCount,
                    anomaly: anomalyCount,
                  })
                : t('whyProposed.checksTally', { pass: passCount, warn: warnCount, fail: failCount });
            const whyToggleLabel = proposedByLy
              ? t('whyProposed.title', { name: coworkerNames.finance })
              : t('whyProposed.neutralTitle');
            return (
              <Card padding="md" className="block space-y-3" data-testid="confidence-reasons">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium text-muted-foreground">{t('confidenceTitle')}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <ConfidenceTierBadge tier={item.confidenceTier} score={item.confidenceScore} />
                    {item.confidenceScore && (
                      <span className="text-xs text-subtle-foreground tabular-nums">
                        {t('confidenceScoreLabel', { score: item.confidenceScore })}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <ConfidenceReasonChips reasons={reasons} bookCurrency={confidenceCurrency} />
                </div>
                {isFinanceProposal && (
                  <div className="border-t border-border pt-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-auto min-h-11 px-2 text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-expanded={whyExpanded}
                      aria-controls={whyExpanded ? whyPanelId : undefined}
                      aria-label={t('whyProposed.toggleAria', { label: whyToggleLabel, title: titleText })}
                      data-testid="why-proposed-toggle"
                      onClick={() => setWhyExpanded((prev) => !prev)}
                    >
                      {whyToggleLabel}
                    </Button>
                    {whyExpanded && (
                      <div
                        id={whyPanelId}
                        className="mt-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-foreground"
                        data-testid="why-proposed-panel"
                      >
                        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
                          <div className="sm:col-span-2">
                            <dt className="font-medium text-subtle-foreground">{t('whyProposed.basisLabel')}</dt>
                            <dd className="text-foreground" data-testid="why-proposed-basis">{basisText}</dd>
                          </div>
                          {scorePercent && item.confidenceScore && (
                            <div>
                              <dt className="font-medium text-subtle-foreground">{t('whyProposed.scoreLabel')}</dt>
                              <dd className="tabular-nums text-foreground" data-testid="why-proposed-score">
                                {t('whyProposed.scoreValue', {
                                  tier: root(`inbox.confidence.tiers.${item.confidenceTier}`),
                                  percent: scorePercent,
                                  score: item.confidenceScore,
                                })}
                              </dd>
                            </div>
                          )}
                          <div>
                            <dt className="font-medium text-subtle-foreground">{t('whyProposed.checksLabel')}</dt>
                            <dd className="tabular-nums text-foreground" data-testid="why-proposed-checks">{checksSummary}</dd>
                          </div>
                          {hasHighValueCap && (
                            <div className="sm:col-span-2">
                              <dt className="font-medium text-subtle-foreground">{t('whyProposed.highValueLabel')}</dt>
                              <dd className="font-medium text-warning" data-testid="why-proposed-high-value">
                                {t('whyProposed.highValueCapped', { threshold: thresholdFormatted })}
                              </dd>
                            </div>
                          )}
                          {showDuplicateCheck && (
                            <div>
                              <dt className="font-medium text-subtle-foreground">{t('whyProposed.duplicateLabel')}</dt>
                              <dd className={hasDuplicate ? 'font-medium text-warning' : 'text-foreground'} data-testid="why-proposed-duplicate">
                                {hasDuplicate ? t('whyProposed.duplicateFlagged') : t('whyProposed.duplicateClear')}
                              </dd>
                            </div>
                          )}
                          {showOverrideCheck && (
                            <div>
                              <dt className="font-medium text-subtle-foreground">{t('whyProposed.overrideLabel')}</dt>
                              <dd className={hasOverrideHistory ? 'font-medium text-warning' : 'text-foreground'} data-testid="why-proposed-override">
                                {hasOverrideHistory ? t('whyProposed.overrideFlagged') : t('whyProposed.overrideClear')}
                              </dd>
                            </div>
                          )}
                        </dl>
                        <p className="mt-2.5 text-subtle-foreground" data-testid="why-proposed-deterministic-note">
                          {t('whyProposed.deterministicNote')}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </Card>
            );
          })()}

          {payload && (
            <Card padding="md" className="block">
              <p className="text-sm font-medium text-muted-foreground">{t('checks')}</p>
              <ul className="mt-3 space-y-1.5">
                {checksByConcern(payload.checks).map((c) => (
                  <li key={c.id} className="flex items-start gap-2 text-sm">
                    <Badge variant={CHECK_TONE[c.status]}>{CHECK_ICON[c.status]}</Badge>
                    <span className="text-muted-foreground">{invoiceCheckMessage(c, root, { money, date: f.date })}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {payload && (
            // A phone scrolls the lines sideways: the region takes the focus, so the keyboard scrolls it too (#1572).
            <Card
              ref={linesRef}
              tabIndex={0}
              role="region"
              aria-labelledby="invoice-lines-title"
              padding="md" className="block overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <p id="invoice-lines-title" className="text-sm font-medium text-muted-foreground">
                {t('lines')}
              </p>
              {/* The account of a line sits under its text, the whole width of the card (#3599): the card is never wider than about 30 rem (the shell caps the page at 72 rem and the list takes
                  part of it from 84 rem), so a column of its own clipped the account's name, "6422 · Chi ph", and the reviewer could not read or change it. */}
              <Table container={{ className: 'mt-3' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto py-1.5 pr-2 pl-0 font-medium text-subtle-foreground">{t('description')}</TableHead>
                    <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('amount')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lines.map((l) => (
                    <Fragment key={l.lineNo}>
                      <TableRow className="border-b-0 border-t first:border-t-0 hover:bg-transparent">
                        <TableCell className="pt-2 pr-2 pb-1 pl-0 text-foreground">
                          {l.description}
                          {/* What chose the account (#1399): a learned rule, the vendor's default, the built-in keywords or a user. */}
                          <p className="text-xs text-subtle-foreground">
                            {l.accountRule && (
                              <Badge variant={l.account === UNCLASSIFIED_ACCOUNT_CODE ? 'warning' : 'secondary'} className="mr-1.5">
                                {t(`accountRuleSource.${l.account === UNCLASSIFIED_ACCOUNT_CODE ? 'unclassified' : l.accountRule.source === 'unclassified' ? 'user' : l.accountRule.source}`)}
                              </Badge>
                            )}
                            {l.accountRule?.source === 'user' || l.accountRule?.source === 'unclassified' ? null : l.reason}
                          </p>
                          {/* The line's cost tag (#13204): a row of the Inbox with more tags than it can show sends the approver here. */}
                          {l.costObject && (
                            <div className="mt-1">
                              <CostObjectTagBadge tag={l.costObject} testId={`invoice-line-cost-object-${l.lineNo}`} />
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="pt-2 px-0 pb-1 text-right text-foreground tabular-nums">{money(l.amount)}</TableCell>
                      </TableRow>
                      <TableRow className="border-b-0 hover:bg-transparent">
                        <TableCell colSpan={2} className="px-0 pt-0 pb-2">
                          {/* The column's name, now that the account is not a column of its own. */}
                          <p className="mb-1 text-xs text-subtle-foreground" aria-hidden="true">
                            {sale ? t('revenueAccount') : t('debitAccount')}
                          </p>
                          {accountSelect(l)}
                        </TableCell>
                      </TableRow>
                    </Fragment>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}

          {payload && (
            <Card className={pending ? 'block border border-dashed border-proposal/60 p-4 ring-0' : 'block p-4'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-muted-foreground">{t('journal')}</p>
                {pending && <Badge variant="proposal">{t('proposedNotPosted')}</Badge>}
              </div>
              <Table container={{ className: 'mt-3' }} className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="h-auto py-1.5 px-0 font-medium text-subtle-foreground">{t('account')}</TableHead>
                    <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('debit')}</TableHead>
                    <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-subtle-foreground">{t('credit')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {journal.map((j) => (
                    <TableRow key={`${j.accountCode}-${j.debit}-${j.credit}`}>
                      <TableCell className="py-2 px-0 text-foreground">
                        <span className="font-mono">{j.accountCode}</span>{' '}
                        <span className="text-subtle-foreground">{j.accountCode === UNCLASSIFIED_ACCOUNT_CODE ? t('unclassifiedAccount') : accountName(j.accountCode)}</span>
                      </TableCell>
                      <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(j.debit) ? '' : money(j.debit)}</TableCell>
                      <TableCell className="py-2 px-0 text-right text-foreground tabular-nums">{isZeroAmount(j.credit) ? '' : money(j.credit)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}
        </div>
        {/* A reversal or a voucher has no source file; its card above shows what it posts. */}
        {!plain && (
          <div className={embedded ? 'min-w-0' : 'min-w-0 lg:col-span-2'}>
            <Card padding="md" className="block" data-testid="proposal-files-card">
              <p className="mb-3 text-sm font-medium text-muted-foreground">{t('original')}</p>
              {item.readFromFile ? (
                <div className={embedded ? 'grid gap-3 sm:grid-cols-2' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-1'}>
                  <FilePreview
                    key={item.readFromFile.id}
                    fileId={item.readFromFile.id}
                    contentType={item.readFromFile.contentType}
                    filename={item.readFromFile.filename}
                    roleLabel={t('revisedFromFileRole')}
                    testId="proposal-read-from-file"
                  />
                  {item.file && (
                    <FilePreview
                      key={item.file.id}
                      fileId={item.file.id}
                      contentType={item.file.contentType}
                      filename={item.file.filename}
                      roleLabel={t('firstReadingFileRole')}
                      testId="proposal-source-file"
                    />
                  )}
                </div>
              ) : item.file ? (
                <FilePreview
                  key={item.file.id}
                  fileId={item.file.id}
                  contentType={item.file.contentType}
                  filename={item.file.filename}
                  testId="proposal-source-file"
                />
              ) : (
                <p className="text-sm text-subtle-foreground">{t('noFile')}</p>
              )}
            </Card>
          </div>
        )}
      </div>
      <ProposalTimeline id={item.id} documentId={item.status === 'executed' ? (item.result?.documentId ?? null) : null} />
      {mode === 'page' && !wide && pending && (
        <>
          {/* Room for the bar below, so the last of the page is not hidden under it. */}
          <div aria-hidden="true" className="h-20" />
          <PhoneActionBar>{headerActions}</PhoneActionBar>
        </>
      )}
    </>
  );
}

// What happened to the document (#672): received, read, proposed, edited, approved or rejected, recorded, reversed,
// and the exports it went out in (#878), oldest first, with who did it. The stream's proposal hints refresh it with the
// rest of the Inbox.
function ProposalTimeline({ id, documentId }: { id: string; documentId: string | null }) {
  const t = useTranslations('inboxDetail');
  const f = useFormat();
  const timeline = useQuery(orpc.inbox.timeline.queryOptions({ input: { id } }));
  const exports = useQuery({ ...orpc.documents.exports.queryOptions({ input: { documentId: documentId ?? '' } }), enabled: documentId !== null && installedModules().includes('finance') });
  const range = (from: string | null, to: string | null) =>
    from && to ? t('exportRange', { from: f.date(from), to: f.date(to) }) : from ? t('exportFrom', { from: f.date(from) }) : to ? t('exportTo', { to: f.date(to) }) : t('exportAll');
  const items = [
    ...(timeline.data?.items ?? []).map((e) => ({ id: e.id, at: e.at, summary: e.summary, actorType: e.actorType, actorName: e.actorName, actorOrigin: e.actorOrigin })),
    ...(exports.data ?? []).map((e) => ({
      id: `export:${e.id}`,
      at: e.at,
      summary: t('exported', { file: t(`exportFormats.${e.format}`), range: range(e.from, e.to) }),
      actorType: 'user' as const,
      actorName: e.actorName,
      actorOrigin: 'ui' as const,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return (
    <Card padding="md" className="mt-6 block" data-testid="timeline">
      <p className="mb-3 text-sm font-medium text-muted-foreground">{t('timeline')}</p>
      {timeline.isLoading ? (
        <ListSkeleton rows={2} />
      ) : timeline.error ? (
        <ErrorText>{errorMessage(timeline.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('timelineEmpty')}</p>
      ) : (
        <>
          {timeline.data?.more && <p className="mb-2 text-xs text-subtle-foreground">{t('timelineMore')}</p>}
          <ol className="space-y-2 border-l pl-4">
            {items.map((e) => (
              <li key={e.id} className="text-sm">
                <p className="text-foreground">{e.summary}</p>
                <p className="text-xs text-subtle-foreground">
                  {f.dateTime(e.at)} · {e.actorType === 'system' ? t('timelineSystem') : (e.actorName ?? t('timelineFormer'))}
                  {e.actorType === 'agent' ? ` (${t('timelineAgent')})` : ''}
                  <AiWrittenBadge actorOrigin={e.actorOrigin} className="ml-1" />
                </p>
              </li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}
