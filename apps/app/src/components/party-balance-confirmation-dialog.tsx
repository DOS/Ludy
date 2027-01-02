// SPDX-License-Identifier: AGPL-3.0-only
// Print-ready balance confirmation letter dialog (bien ban doi chieu cong no, #6815)
// plus Wave 5B-2 (#9889) online shareable balance confirmation links, lifecycle tracking,
// rotate/revoke controls, and Ly Discrepancy Triage card (CoworkerAttribution only, no chat UI per #1210).
import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  vietnamToday,
  type BalanceConfirmationRow,
  type BalanceConfirmationStatus,
  type BalanceConfirmationTriageMatch,
  type PartyBalanceConfirmation,
  type PartyBalanceConfirmationAccount,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { balanceConfirmShareUrl } from '../lib/balance-confirm-link.ts';
import { balanceSide } from '../lib/ledger.ts';
import {
  buildPartyStatementCsv,
  downloadPartyStatementCsv,
  partyStatementCsvFilename,
  statementAccountCode,
  summarizePartyStatement,
} from '../lib/party-balance-confirmation-csv.ts';
import { copyTextWithFallback } from '../lib/project-calendar-ics.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

function formatExpiryIsoDate(expiresAt: string, isGlobal: boolean): string {
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return expiresAt.slice(0, 10);
  return isGlobal ? parsed.toISOString().slice(0, 10) : vietnamToday(parsed);
}

function defaultYearRange(): { fromDate: string; asOfDate: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return {
    fromDate: `${year}-01-01`,
    asOfDate: `${year}-${month}-${day}`,
  };
}

function SignedBalance({ value, currency }: { value: string; currency: string }) {
  const t = useTranslations('balanceConfirmation');
  const f = useFormat();
  const { side, amount } = balanceSide(value);
  if (side === null) return <>{f.money('0', currency)}</>;
  return (
    <>
      {side === 'debit'
        ? t('balanceDebit', { amount: f.money(amount, currency) })
        : t('balanceCredit', { amount: f.money(amount, currency) })}
    </>
  );
}

// Formats a reconciliation variance (bookClosingBalance - claimedAmount) strictly as a signed +/- amount,
// never as a Debit/Credit balance side.
function SignedVariance({ value, currency }: { value: string; currency: string }) {
  const f = useFormat();
  const trimmed = value.trim();
  if (/^-?0(?:\.0+)?$/.test(trimmed)) return <>{f.money('0', currency)}</>;
  const negative = trimmed.startsWith('-');
  const abs = negative ? trimmed.slice(1) : trimmed;
  return <>{`${negative ? '-' : '+'}${f.money(abs, currency)}`}</>;
}

export function balanceConfirmationStatusVariant(
  status: BalanceConfirmationStatus,
): 'outline' | 'secondary' | 'warning' | 'success' | 'destructive' {
  switch (status) {
    case 'confirmed':
      return 'success';
    case 'disputed':
      return 'destructive';
    case 'viewed':
      return 'warning';
    case 'sent':
      return 'secondary';
    case 'cancelled':
    case 'draft':
    default:
      return 'outline';
  }
}

export interface ActiveBalanceConfirmLink {
  requestId: string;
  url: string;
  expiresAt: string | null;
  fromDate: string;
  asOfDate: string;
  direction: PartyBalanceConfirmationAccount;
  isDraft: boolean;
}

export interface BalanceConfirmationLyTriageCardProps {
  row: BalanceConfirmationRow;
  orgSlug?: string | undefined;
  retrying?: boolean | undefined;
  onRetryTriage?: ((requestId: string) => void) | undefined;
}

// Domain-only Ly Discrepancy Triage card (CoworkerAttribution, zero chat UI per #1210 / DESIGN.md 1.1).
export function BalanceConfirmationLyTriageCard({
  row,
  orgSlug,
  retrying,
  onRetryTriage,
}: BalanceConfirmationLyTriageCardProps) {
  const t = useTranslations('balanceConfirmation');
  const f = useFormat();
  const triage = row.triageResult;
  const claimed = triage?.claimedAmount ?? row.disputeClaimedAmount;

  const sourceLabel = (source: BalanceConfirmationTriageMatch['source']): string => {
    switch (source) {
      case 'bank_line':
        return t('triageSourceBankLine');
      case 'intake_item':
        return t('triageSourceIntakeItem');
      case 'proposal':
      default:
        return t('triageSourceProposal');
    }
  };

  const reasonLabel = (reason: BalanceConfirmationTriageMatch['matchReason']): string => {
    switch (reason) {
      case 'exact_delta':
        return t('triageReasonExactDelta');
      case 'invoice_number':
        return t('triageReasonInvoiceNumber');
      case 'party_name':
      default:
        return t('triageReasonPartyName');
    }
  };

  const renderMatchLink = (match: BalanceConfirmationTriageMatch) => {
    if (!orgSlug) return null;
    if (match.source === 'bank_line') {
      return (
        <Link
          to="/$slug/bank"
          params={{ slug: orgSlug }}
          className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-xs font-medium text-link hover:bg-muted/50"
          data-testid="balance-confirmation-triage-link-bank"
        >
          {t('triageOpenBank')}
        </Link>
      );
    }
    if (match.source === 'intake_item') {
      return (
        <Link
          to="/$slug/intake"
          params={{ slug: orgSlug }}
          className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-xs font-medium text-link hover:bg-muted/50"
          data-testid="balance-confirmation-triage-link-intake"
        >
          {t('triageOpenIntake')}
        </Link>
      );
    }
    return (
      <Link
        to="/$slug/inbox/$id"
        params={{ slug: orgSlug, id: match.id }}
        className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-xs font-medium text-link hover:bg-muted/50"
        data-testid="balance-confirmation-triage-link-proposal"
      >
        {t('triageOpenProposal')}
      </Link>
    );
  };

  return (
    <ProposalSurface
      proposed={false}
      className="accounting-panel-reveal space-y-3 bg-muted/20"
      data-testid="balance-confirmation-ly-triage"
    >
      <CoworkerAttribution
        coworker="finance"
        title={t('triageHeading')}
        titleAs="p"
        tag={triage ? (triage.aiUsed ? 'ai' : 'rule') : undefined}
        badgeLabel={
          row.triageStatus === 'pending'
            ? t('triageStatusPending')
            : row.triageStatus === 'failed'
              ? t('triageStatusFailed')
              : undefined
        }
        badgeVariant={row.triageStatus === 'failed' ? 'outline' : 'secondary'}
      />

      <dl className="grid gap-2 rounded-md border border-border bg-background p-3 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">{t('triageBookBalance')}</dt>
          <dd className="font-semibold tabular-nums text-foreground">
            <SignedBalance value={triage?.bookClosingBalance ?? row.closingBalance} currency={row.currency} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('triageClaimedAmount')}</dt>
          <dd className="font-semibold tabular-nums text-foreground" data-testid="balance-confirmation-triage-claimed">
            {claimed ? <SignedBalance value={claimed} currency={row.currency} /> : t('triageNotProvided')}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('triageDelta')}</dt>
          <dd className="font-semibold tabular-nums text-destructive" data-testid="balance-confirmation-triage-delta">
            {triage?.delta ? <SignedVariance value={triage.delta} currency={row.currency} /> : t('triageNotProvided')}
          </dd>
        </div>
      </dl>

      {row.triageStatus === 'pending' && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
          {t('triagePendingNotice')}
        </p>
      )}

      {row.triageStatus === 'failed' && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive" role="alert">
          <span>{t('triageFailedNotice')}</span>
          {onRetryTriage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              disabled={retrying}
              onClick={() => onRetryTriage(row.id)}
            >
              {retrying ? t('triageRetrying') : t('triageRetry')}
            </Button>
          )}
        </div>
      )}

      {triage && (
        <div className="space-y-3">
          <p className="break-words text-xs text-foreground" data-testid="balance-confirmation-triage-summary">
            {triage.aiSummary ?? triage.deterministicSummary}
          </p>

          {triage.matches.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('triageNoMatches')}</p>
          ) : (
            <ul role="list" className="space-y-2" data-testid="balance-confirmation-triage-matches">
              {triage.matches.map((match) => (
                <li
                  key={`${match.source}-${match.id}`}
                  className="flex flex-col gap-2 rounded-md border border-border bg-background p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                  data-testid="balance-confirmation-triage-match"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary">{sourceLabel(match.source)}</Badge>
                      <Badge variant="outline">{reasonLabel(match.matchReason)}</Badge>
                      {match.date && (
                        <span className="tabular-nums text-muted-foreground">{f.date(match.date)}</span>
                      )}
                      {match.amount && (
                        <span className="font-semibold tabular-nums text-foreground">
                          {f.money(match.amount, row.currency)}
                        </span>
                      )}
                    </div>
                    <p className="break-words text-foreground">{match.label}</p>
                  </div>
                  <div className="shrink-0">{renderMatchLink(match)}</div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </ProposalSurface>
  );
}

export interface PartyStatementPanelProps {
  data: PartyBalanceConfirmation;
  orgSlug?: string | undefined;
  isGlobal: boolean;
}

// Reconciliation strip and CSV export of the loaded letter. The dialog keys it by scope and period, so the export
// status never outlives the statement it was about.
export function PartyStatementPanel({ data, orgSlug, isGlobal }: PartyStatementPanelProps) {
  const t = useTranslations('balanceConfirmation');
  const f = useFormat();
  const [csvStatus, setCsvStatus] = useState<'idle' | 'done' | 'failed'>('idle');
  const summary = summarizePartyStatement(data);
  if (!summary) {
    return (
      <div className="print:hidden">
        <ErrorText>{t('statementUnreadable')}</ErrorText>
      </div>
    );
  }

  const accountCode = statementAccountCode(data, isGlobal);
  const money = (value: string) => f.money(value, data.currency);

  const handleExport = () => {
    let saved = false;
    try {
      const csv = buildPartyStatementCsv({
        data,
        accountCode,
        labels: {
          title: data.wording.title,
          entity: isGlobal ? t('sideAGlobal') : t('sideA'),
          counterparty: isGlobal ? t('sideBGlobal') : t('sideB'),
          taxCode: isGlobal ? t('taxCodeGlobal') : t('taxCode'),
          address: t('address'),
          account: t('account'),
          fromDate: t('fromDate'),
          asOfDate: t('asOfDate'),
          currency: t('csvCurrency'),
          item: t('summaryItem'),
          amount: t('summaryAmount'),
          side: t('csvSide'),
          debit: t('csvDebit'),
          credit: t('csvCredit'),
          openingBalance: t('statementOpening'),
          periodDebit: t('periodDebit'),
          periodCredit: t('periodCredit'),
          netMovement: t('statementMovement'),
          closingBalance: t('statementClosing'),
          openInvoices: t('statementOpenInvoices'),
          overdue: t('csvOverdue'),
          unlinked: t('csvUnlinked'),
          aging: t('csvAging'),
          invoiceCount: t('csvInvoiceCount'),
          invoice: t('colInvoice'),
          invoiceDate: t('colDate'),
          dueDate: t('colDueDate'),
          dueDateEstimated: t('csvDueDateEstimated'),
          total: t('colTotal'),
          settled: t('colSettled'),
          remaining: t('colRemaining'),
          daysOverdue: t('csvDaysOverdue'),
          yes: t('csvYes'),
          no: t('csvNo'),
          noOpenInvoices: t('noOpenInvoices'),
          buckets: {
            not_due: t('csvAgingNotDue'),
            d1_30: t('csvAging1To30'),
            d31_60: t('csvAging31To60'),
            d61_90: t('csvAging61To90'),
            d90_plus: t('csvAgingOver90'),
          },
        },
      });
      saved =
        csv !== null &&
        downloadPartyStatementCsv(
          partyStatementCsvFilename({ orgSlug, partyName: data.party.name, accountCode, asOfDate: data.asOfDate }),
          csv,
        );
    } catch {
      saved = false;
    }
    setCsvStatus(saved ? 'done' : 'failed');
  };

  return (
    <section className="space-y-3 print:hidden" aria-label={t('statementHeading')} data-testid="balance-confirmation-statement">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('statementHeading')}</h3>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          aria-label={t('csvExportAria', { name: data.party.name })}
          onClick={handleExport}
          data-testid="balance-confirmation-export-csv"
        >
          {t('csvExport')}
        </Button>
      </div>
      <StatStrip columns={4} className="grid-cols-1 gap-3 sm:grid-cols-2">
        <StatCard
          density="compact"
          label={t('statementOpening')}
          value={<SignedBalance value={summary.openingBalance} currency={data.currency} />}
        />
        <StatCard
          density="compact"
          label={t('statementMovement')}
          value={<SignedBalance value={summary.netMovement} currency={data.currency} />}
          hint={t('statementMovementHint', { debit: money(summary.periodDebit), credit: money(summary.periodCredit) })}
        />
        <StatCard
          density="compact"
          label={t('statementClosing')}
          value={<SignedBalance value={summary.closingBalance} currency={data.currency} />}
        />
        <StatCard
          density="compact"
          label={t('statementOpenInvoices')}
          value={money(summary.openInvoiceRemaining)}
          hint={t('statementOpenInvoicesHint', {
            count: String(summary.openInvoiceCount),
            overdue: money(summary.overdueRemaining),
          })}
        />
      </StatStrip>
      <p
        className={csvStatus === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
        role="status"
        aria-live="polite"
        data-testid="balance-confirmation-csv-status"
      >
        {csvStatus === 'done'
          ? t('csvExported', { from: f.date(data.fromDate), to: f.date(data.asOfDate) })
          : csvStatus === 'failed'
            ? t('csvExportFailed')
            : ''}
      </p>
    </section>
  );
}

export interface PartyBalanceConfirmationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  partyId: string;
  partyName: string;
  legalEntityId?: string | undefined;
  defaultAccountCode?: PartyBalanceConfirmationAccount | undefined;
  defaultFromDate?: string | undefined;
  defaultAsOfDate?: string | undefined;
  initialActiveLink?: ActiveBalanceConfirmLink | null | undefined;
  isGlobalPack?: boolean | undefined;
}

export function PartyBalanceConfirmationDialog({
  open,
  onOpenChange,
  partyId,
  partyName,
  legalEntityId,
  defaultAccountCode = '131',
  defaultFromDate,
  defaultAsOfDate,
  initialActiveLink,
  isGlobalPack: isGlobalPackProp,
}: PartyBalanceConfirmationDialogProps) {
  const t = useTranslations('balanceConfirmation');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const orgSlug = params?.slug;
  const org = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: open,
  });
  // Fail-closed slug guard: until org.get answers for the route's org, no pack is assumed and no call is made.
  const orgMatchesSlug = Boolean(orgSlug) && org.data?.slug === orgSlug;
  const isGlobal = isGlobalPackProp ?? (orgMatchesSlug && isGlobalPack(org.data));
  const chosenEntity = useChosenEntity();
  const effectiveLegalEntityId = legalEntityId ?? chosenEntity.legalEntityId;
  const entityReady = legalEntityId !== undefined || chosenEntity.ready !== false;
  const fallback = defaultYearRange();
  const fromDateId = useId();
  const asOfDateId = useId();
  const accountId = useId();
  const linkInputId = useId();

  const [fromDate, setFromDate] = useState(defaultFromDate ?? fallback.fromDate);
  const [asOfDate, setAsOfDate] = useState(defaultAsOfDate ?? fallback.asOfDate);
  const [accountCode, setAccountCode] = useState<PartyBalanceConfirmationAccount>(defaultAccountCode);

  const [activeLink, setActiveLink] = useState<ActiveBalanceConfirmLink | null>(initialActiveLink ?? null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedMessage, setCopiedMessage] = useState(false);
  const [confirmRotateRow, setConfirmRotateRow] = useState<BalanceConfirmationRow | null>(null);
  const [confirmRevokeRow, setConfirmRevokeRow] = useState<BalanceConfirmationRow | null>(null);
  const [confirmCancelRow, setConfirmCancelRow] = useState<BalanceConfirmationRow | null>(null);

  const activeLinkBannerRef = useRef<HTMLDivElement | null>(null);
  const rotateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const copiedLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didMountResetRef = useRef(false);
  const fromDateRef = useRef(fromDate);
  fromDateRef.current = fromDate;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;
  const accountCodeRef = useRef(accountCode);
  accountCodeRef.current = accountCode;
  const pendingAccountSyncRef = useRef(false);
  // An answer that arrives after the org, entity, party or account changed belongs to the earlier scope.
  const scopeKey = [orgSlug ?? '', effectiveLegalEntityId ?? '', partyId, accountCode].join('|');
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const captureScope = () => ({ scope: scopeKeyRef.current });

  const clearCopyTimers = () => {
    if (copiedLinkTimerRef.current !== null) {
      clearTimeout(copiedLinkTimerRef.current);
      copiedLinkTimerRef.current = null;
    }
    if (copiedMessageTimerRef.current !== null) {
      clearTimeout(copiedMessageTimerRef.current);
      copiedMessageTimerRef.current = null;
    }
  };

  useEffect(() => () => clearCopyTimers(), []);

  const load = useMutation(orpc.parties.balanceConfirmation.mutationOptions());
  const mutateRef = useRef(load.mutate);
  mutateRef.current = load.mutate;
  const resetLoadRef = useRef(load.reset);
  resetLoadRef.current = load.reset;

  const historyQuery = useQuery({
    ...orpc.financeBalanceConfirmations.list.queryOptions({
      input: {
        partyId,
        direction: accountCode,
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        limit: 20,
      },
    }),
    enabled: open && entityReady && orgMatchesSlug,
  });

  // Reset transient online-link, copy timers, statement preview, and confirm-dialog state cleanly whenever
  // dialog opens/closes or the org, legal entity, party, or account changes (skip initial mount so initialActiveLink is preserved).
  useEffect(() => {
    if (!didMountResetRef.current) {
      didMountResetRef.current = true;
      return;
    }
    clearCopyTimers();
    resetLoadRef.current();
    setActiveLink(null);
    setCopiedLink(false);
    setCopiedMessage(false);
    setConfirmRotateRow(null);
    setConfirmRevokeRow(null);
    setConfirmCancelRow(null);
  }, [open, orgSlug, partyId, effectiveLegalEntityId, accountCode]);

  useEffect(() => {
    if (!open) return;
    const nextFrom = defaultFromDate ?? fallback.fromDate;
    const nextTo = defaultAsOfDate ?? fallback.asOfDate;
    setFromDate(nextFrom);
    setAsOfDate(nextTo);
    fromDateRef.current = nextFrom;
    asOfDateRef.current = nextTo;
    if (accountCodeRef.current !== defaultAccountCode) {
      pendingAccountSyncRef.current = true;
      setAccountCode(defaultAccountCode);
    }
  }, [open, orgSlug, partyId, effectiveLegalEntityId, defaultAccountCode, defaultFromDate, defaultAsOfDate, fallback.fromDate, fallback.asOfDate]);

  useEffect(() => {
    if (pendingAccountSyncRef.current) {
      pendingAccountSyncRef.current = false;
      return;
    }
    if (!open || !entityReady || !orgMatchesSlug) return;
    const curFrom = fromDateRef.current;
    const curTo = asOfDateRef.current;
    if (curFrom > curTo) return;
    mutateRef.current({
      partyId,
      accountCode,
      fromDate: curFrom,
      asOfDate: curTo,
      ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
    });
  }, [open, orgSlug, orgMatchesSlug, partyId, effectiveLegalEntityId, accountCode, entityReady, defaultAccountCode, defaultFromDate, defaultAsOfDate]);

  useEffect(() => {
    if (activeLink && activeLinkBannerRef.current) {
      activeLinkBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      activeLinkBannerRef.current.focus?.({ preventScroll: true });
    }
  }, [activeLink]);

  const invalidRange = fromDate > asOfDate;
  // The letter shows only for the scope it was asked for, also in the render before the reset effect runs.
  const loadedFor = load.variables;
  const data =
    orgMatchesSlug &&
    loadedFor?.partyId === partyId &&
    loadedFor.accountCode === accountCode &&
    loadedFor.legalEntityId === effectiveLegalEntityId
      ? load.data
      : undefined;
  // Once the server snapshot resolves the entity's effective books regime, let the queried account code
  // in wording.subtitle take precedence so a Global org on legacy TT133/TT99 books shows 131/331 rather than 1100/2000.
  const useIntlAccountLabels =
    data !== undefined
      ? /\((?:Account|Tài khoản)\s+(?:1100|2000)\)/.test(data.wording.subtitle)
      : isGlobal;

  const createOnlineLink = useMutation({
    mutationFn: (vars: { fromDate: string; asOfDate: string; direction: PartyBalanceConfirmationAccount }) =>
      client.financeBalanceConfirmations.create({
        partyId,
        direction: vars.direction,
        fromDate: vars.fromDate,
        asOfDate: vars.asOfDate,
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
      }),
    onMutate: captureScope,
    onSuccess: (res, vars, ctx) => {
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
      if (ctx.scope !== scopeKeyRef.current) {
        toast(t('onlineLinkOtherScope'), 'success');
        return;
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      setActiveLink({
        requestId: res.id,
        url: balanceConfirmShareUrl(origin, res.confirmToken),
        expiresAt: res.linkExpiresAt,
        fromDate: vars.fromDate,
        asOfDate: vars.asOfDate,
        direction: vars.direction,
        isDraft: true,
      });
      clearCopyTimers();
      setCopiedLink(false);
      setCopiedMessage(false);
      toast(t('onlineLinkCreated'), 'success');
    },
    onError: (err) => {
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const markSentMutation = useMutation({
    mutationFn: (requestId: string) => client.financeBalanceConfirmations.markSent({ requestId }),
    onSuccess: (_res, requestId) => {
      setActiveLink((prev) => (prev && prev.requestId === requestId ? { ...prev, isDraft: false } : prev));
      toast(t('onlineMarkedSent'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
    },
    onError: (err) => {
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const rotateLinkMutation = useMutation({
    mutationFn: (row: BalanceConfirmationRow) => client.financeBalanceConfirmations.linkRotate({ requestId: row.id }),
    onMutate: captureScope,
    onSuccess: (res, row, ctx) => {
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
      if (ctx.scope !== scopeKeyRef.current) {
        toast(t('onlineLinkOtherScope'), 'success');
        return;
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      setActiveLink({
        requestId: res.requestId,
        url: balanceConfirmShareUrl(origin, res.confirmToken),
        expiresAt: res.linkExpiresAt,
        fromDate: row.fromDate,
        asOfDate: row.asOfDate,
        direction: row.direction,
        isDraft: row.status === 'draft',
      });
      clearCopyTimers();
      setCopiedLink(false);
      setCopiedMessage(false);
      setConfirmRotateRow(null);
      toast(t('onlineLinkRotated'), 'success');
    },
    onError: (err) => {
      setConfirmRotateRow(null);
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const revokeLinkMutation = useMutation({
    mutationFn: (row: BalanceConfirmationRow) => client.financeBalanceConfirmations.linkRevoke({ requestId: row.id }),
    onSuccess: (res) => {
      setActiveLink((prev) => (prev?.requestId === res.requestId ? null : prev));
      setConfirmRevokeRow(null);
      toast(t('onlineLinkRevoked'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
    },
    onError: (err) => {
      setConfirmRevokeRow(null);
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (row: BalanceConfirmationRow) => client.financeBalanceConfirmations.cancel({ requestId: row.id }),
    onSuccess: (_res, row) => {
      setActiveLink((prev) => (prev?.requestId === row.id ? null : prev));
      setConfirmCancelRow(null);
      toast(t('onlineCancelled'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
    },
    onError: (err) => {
      setConfirmCancelRow(null);
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const triageMutation = useMutation({
    mutationFn: (requestId: string) => client.financeBalanceConfirmations.triageDispute({ requestId }),
    onSuccess: () => {
      toast(t('triageCompletedToast'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeBalanceConfirmations.list.key() });
    },
    onError: (err) => {
      toast(`${t('onlineActionFailed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const scopeReady = entityReady && orgMatchesSlug;

  const handleRefresh = () => {
    if (invalidRange || !scopeReady) return;
    load.mutate({
      partyId,
      accountCode,
      fromDate,
      asOfDate,
      ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
    });
  };

  const buildShareMessage = (link: ActiveBalanceConfirmLink): string =>
    t('onlineShareMessageBody', {
      party: partyName,
      from: f.date(link.fromDate),
      to: f.date(link.asOfDate),
      url: link.url,
    });

  const handleCopyLink = async () => {
    if (!activeLink) return;
    const scope = scopeKeyRef.current;
    const ok = await copyTextWithFallback(activeLink.url);
    if (scope !== scopeKeyRef.current) return;
    if (ok) {
      if (copiedLinkTimerRef.current !== null) clearTimeout(copiedLinkTimerRef.current);
      setCopiedLink(true);
      copiedLinkTimerRef.current = setTimeout(() => {
        copiedLinkTimerRef.current = null;
        setCopiedLink(false);
      }, 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const handleCopyMessage = async () => {
    if (!activeLink) return;
    const scope = scopeKeyRef.current;
    const ok = await copyTextWithFallback(buildShareMessage(activeLink));
    if (scope !== scopeKeyRef.current) return;
    if (ok) {
      if (copiedMessageTimerRef.current !== null) clearTimeout(copiedMessageTimerRef.current);
      setCopiedMessage(true);
      copiedMessageTimerRef.current = setTimeout(() => {
        copiedMessageTimerRef.current = null;
        setCopiedMessage(false);
      }, 2000);
    } else {
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const statusLabel = (status: BalanceConfirmationStatus): string => {
    switch (status) {
      case 'sent':
        return t('statusSent');
      case 'viewed':
        return t('statusViewed');
      case 'confirmed':
        return t('statusConfirmed');
      case 'disputed':
        return t('statusDisputed');
      case 'cancelled':
        return t('statusCancelled');
      case 'draft':
      default:
        return t('statusDraft');
    }
  };

  // A disabled query still returns cached rows: none are shown or actionable until the route's org is confirmed.
  const historyRows = scopeReady ? (historyQuery.data ?? []) : [];

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          closeLabel={tCommon('close')}
          className="max-h-[90dvh] max-w-4xl overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
          data-testid="balance-confirmation-dialog"
        >
          <DialogHeader className="print:hidden">
            <DialogTitle>{t('dialogTitle', { name: partyName })}</DialogTitle>
            <DialogDescription>{t('dialogDescription')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/30 p-3 print:hidden">
              <div className="space-y-1 text-xs">
                <Label htmlFor={fromDateId} className="text-xs text-subtle-foreground">
                  {t('fromDate')}
                </Label>
                <DateInput
                  id={fromDateId}
                  className="w-40"
                  inputClassName="min-h-11"
                  value={fromDate}
                  onChange={setFromDate}
                  aria-label={t('fromDate')}
                />
              </div>
              <div className="space-y-1 text-xs">
                <Label htmlFor={asOfDateId} className="text-xs text-subtle-foreground">
                  {t('asOfDate')}
                </Label>
                <DateInput
                  id={asOfDateId}
                  className="w-40"
                  inputClassName="min-h-11"
                  value={asOfDate}
                  onChange={setAsOfDate}
                  aria-label={t('asOfDate')}
                />
              </div>
              <div className="space-y-1 text-xs">
                <Label htmlFor={accountId} className="text-xs text-subtle-foreground">
                  {t('account')}
                </Label>
                <NativeSelect
                  id={accountId}
                  className="min-h-11 w-52"
                  value={accountCode}
                  onChange={(e) => setAccountCode(e.target.value as PartyBalanceConfirmationAccount)}
                  aria-label={t('account')}
                >
                  <NativeSelectOption value="131">{useIntlAccountLabels ? t('account1100') : t('account131')}</NativeSelectOption>
                  <NativeSelectOption value="331">{useIntlAccountLabels ? t('account2000') : t('account331')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={load.isPending || invalidRange || !scopeReady}
                  onClick={handleRefresh}
                >
                  {t('refresh')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={load.isPending || !data}
                  onClick={() => window.print()}
                  data-testid="balance-confirmation-print"
                >
                  {t('print')}
                </Button>
                <Button
                  type="button"
                  className="min-h-11"
                  disabled={createOnlineLink.isPending || invalidRange || !scopeReady}
                  onClick={() => createOnlineLink.mutate({ fromDate, asOfDate, direction: accountCode })}
                  data-testid="balance-confirmation-create-link"
                >
                  {createOnlineLink.isPending ? t('onlineCreatingLink') : t('onlineCreateLink')}
                </Button>
              </div>
            </div>

            {activeLink && (
              <div
                ref={activeLinkBannerRef}
                tabIndex={-1}
                className="accounting-panel-reveal space-y-3 rounded-lg border border-border bg-muted/40 p-4 print:hidden"
                role="status"
                aria-live="polite"
                data-testid="balance-confirmation-link-banner"
              >
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground">{t('onlineLinkReadyTitle')}</p>
                  <p className="text-xs text-muted-foreground">{t('onlineLinkOnceNotice')}</p>
                  {activeLink.expiresAt && (
                    <p className="text-xs text-muted-foreground">
                      {t('onlineLinkExpires', {
                        date: f.date(formatExpiryIsoDate(activeLink.expiresAt, isGlobal)),
                      })}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={linkInputId} className="text-xs text-muted-foreground">
                    {t('onlineLinkInputLabel')}
                  </Label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      id={linkInputId}
                      readOnly
                      value={activeLink.url}
                      className="min-h-11 font-mono text-xs"
                      onFocus={(e) => e.currentTarget.select()}
                      data-testid="balance-confirmation-link-input"
                    />
                    <Button
                      type="button"
                      className="min-h-11 shrink-0"
                      onClick={() => void handleCopyLink()}
                      data-testid="balance-confirmation-copy-link"
                    >
                      {copiedLink ? (
                        <ProjectIcon name="check" className="mr-2 h-4 w-4" />
                      ) : (
                        <ProjectIcon name="template" className="mr-2 h-4 w-4" />
                      )}
                      {copiedLink ? t('onlineCopied') : t('onlineCopyLink')}
                    </Button>
                  </div>
                </div>

                <div className="rounded-md border border-border bg-background p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {isGlobal ? t('onlineShareMessageTitleGlobal') : t('onlineShareMessageTitle')}
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        onClick={() => void handleCopyMessage()}
                        data-testid="balance-confirmation-copy-message"
                      >
                        {copiedMessage ? (
                          <ProjectIcon name="check" className="mr-2 h-4 w-4" />
                        ) : (
                          <ProjectIcon name="template" className="mr-2 h-4 w-4" />
                        )}
                        {copiedMessage ? t('onlineCopied') : t('onlineCopyMessage')}
                      </Button>
                      {activeLink.isDraft && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          className="min-h-11"
                          disabled={markSentMutation.isPending}
                          onClick={() => markSentMutation.mutate(activeLink.requestId)}
                          data-testid="balance-confirmation-mark-sent-banner"
                        >
                          {t('onlineMarkSent')}
                        </Button>
                      )}
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {buildShareMessage(activeLink)}
                  </p>
                </div>
              </div>
            )}

            <section
              className="space-y-3 rounded-lg border border-border bg-card p-4 print:hidden"
              aria-labelledby="balance-confirmation-history-heading"
              data-testid="balance-confirmation-online-history"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="balance-confirmation-history-heading" className="text-sm font-semibold text-foreground">
                  {t('onlineHistoryHeading')}
                </h3>
                {scopeReady && (
                  <span className="text-xs text-muted-foreground">
                    {t('onlineHistoryCount', { count: String(historyRows.length) })}
                  </span>
                )}
              </div>

              {(historyQuery.isLoading || (!scopeReady && !org.error)) && <RowsSkeleton rows={2} />}
              {historyQuery.error && <ErrorText>{errorMessage(historyQuery.error)}</ErrorText>}
              {scopeReady && !historyQuery.isLoading && !historyQuery.error && historyRows.length === 0 && (
                <p className="text-xs text-muted-foreground">{t('onlineHistoryEmpty')}</p>
              )}

              {historyRows.length > 0 && (
                <ul role="list" className="space-y-3">
                  {historyRows.map((row) => {
                    const isOpenLifecycle =
                      row.status === 'draft' || row.status === 'sent' || row.status === 'viewed';
                    return (
                      <li key={row.id} data-testid="balance-confirmation-history-row">
                        <Card className="space-y-3 p-3 sm:p-4">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge variant={balanceConfirmationStatusVariant(row.status)}>
                                  {statusLabel(row.status)}
                                </Badge>
                                <span className="text-xs font-medium tabular-nums text-foreground">
                                  {f.date(row.fromDate)} - {f.date(row.asOfDate)}
                                </span>
                                <span className="text-xs font-semibold tabular-nums text-foreground">
                                  <SignedBalance value={row.closingBalance} currency={row.currency} />
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                <span>{t('onlineCreatedAt', { date: f.dateTime(row.createdAt) })}</span>
                                {row.viewedAt && (
                                  <span>{t('onlineViewedAt', { date: f.dateTime(row.viewedAt) })}</span>
                                )}
                                {row.respondedAt && (
                                  <span>
                                    {t('onlineRespondedAt', {
                                      name: row.responderName ?? '-',
                                      date: f.dateTime(row.respondedAt),
                                    })}
                                  </span>
                                )}
                              </div>
                              {row.status === 'disputed' && row.disputeNote && (
                                <p className="break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                                  {t('onlineDisputeNotePrefix')}: {row.disputeNote}
                                </p>
                              )}
                            </div>

                            {isOpenLifecycle && (
                              <div className="flex flex-wrap gap-2">
                                {row.status === 'draft' && (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    className="min-h-11"
                                    disabled={markSentMutation.isPending}
                                    onClick={() => markSentMutation.mutate(row.id)}
                                  >
                                    {t('onlineMarkSent')}
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11"
                                  disabled={rotateLinkMutation.isPending}
                                  onClick={(e) => {
                                    rotateTriggerRef.current = e.currentTarget;
                                    setConfirmRotateRow(row);
                                  }}
                                  data-testid="balance-confirmation-rotate-link"
                                >
                                  {row.hasActiveLink ? t('onlineRotateLink') : t('onlineRegenerateLink')}
                                </Button>
                                {row.hasActiveLink && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11"
                                    disabled={revokeLinkMutation.isPending}
                                    onClick={(e) => {
                                      revokeTriggerRef.current = e.currentTarget;
                                      setConfirmRevokeRow(row);
                                    }}
                                    data-testid="balance-confirmation-revoke-link"
                                  >
                                    {t('onlineRevokeLink')}
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="min-h-11 text-destructive hover:text-destructive"
                                  disabled={cancelMutation.isPending}
                                  onClick={(e) => {
                                    cancelTriggerRef.current = e.currentTarget;
                                    setConfirmCancelRow(row);
                                  }}
                                  data-testid="balance-confirmation-cancel-request"
                                >
                                  {t('onlineCancelRequest')}
                                </Button>
                              </div>
                            )}
                          </div>

                          {row.status === 'disputed' && (
                            <BalanceConfirmationLyTriageCard
                              row={row}
                              orgSlug={orgSlug}
                              retrying={triageMutation.isPending && triageMutation.variables === row.id}
                              onRetryTriage={(requestId) => triageMutation.mutate(requestId)}
                            />
                          )}
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <p
              className="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground print:hidden"
              data-testid="balance-confirmation-ly-note"
            >
              {t('lyNote')}
            </p>

            {invalidRange && <ErrorText>{t('invalidDateRange')}</ErrorText>}
            {!orgMatchesSlug && org.error && <ErrorText>{errorMessage(org.error)}</ErrorText>}
            {load.error && <ErrorText>{errorMessage(load.error)}</ErrorText>}
            {(load.isPending || (open && !orgMatchesSlug && !org.error)) && (
              <div className="py-4 print:hidden">
                <RowsSkeleton rows={5} />
              </div>
            )}

            {data && !load.isPending && (
              <PartyStatementPanel
                key={`${scopeKey}|${data.fromDate}|${data.asOfDate}`}
                data={data}
                orgSlug={orgSlug}
                isGlobal={isGlobal}
              />
            )}

            {data && !load.isPending && (
              <article
                className="balance-confirmation-sheet accounting-panel-reveal space-y-5 rounded-lg border border-border bg-background p-6 text-sm text-foreground print:rounded-none print:border-0 print:p-0 print:transition-none"
                aria-label={data.wording.title}
                data-testid="balance-confirmation-sheet"
              >
                <header className="space-y-1 text-center">
                  {!isGlobal && (
                    <>
                      <p className="text-xs font-semibold">{t('nationalMottoTop')}</p>
                      <p className="text-xs font-medium">{t('nationalMottoBottom')}</p>
                    </>
                  )}
                  <h2 className="pt-2 text-lg font-bold tracking-tight">{data.wording.title}</h2>
                  <p className="text-xs text-muted-foreground">{data.wording.subtitle}</p>
                </header>

                <section className="grid gap-4 border-y border-border py-3 sm:grid-cols-2 print:grid-cols-2">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-muted-foreground">
                      {isGlobal ? t('sideAGlobal') : t('sideA')}
                    </p>
                    <p className="font-semibold text-foreground">{data.entity.name}</p>
                    {data.entity.taxCode && (
                      <p className="text-xs text-muted-foreground">
                        {isGlobal ? t('taxCodeGlobal') : t('taxCode')}: <span className="font-mono">{data.entity.taxCode}</span>
                      </p>
                    )}
                    {data.entity.address && (
                      <p className="text-xs text-muted-foreground">
                        {t('address')}: {data.entity.address}
                      </p>
                    )}
                  </div>
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-muted-foreground">
                      {isGlobal ? t('sideBGlobal') : t('sideB')}
                    </p>
                    <p className="font-semibold text-foreground">{data.party.name}</p>
                    {data.party.taxCode && (
                      <p className="text-xs text-muted-foreground">
                        {isGlobal ? t('taxCodeGlobal') : t('taxCode')}: <span className="font-mono">{data.party.taxCode}</span>
                      </p>
                    )}
                    {data.party.address && (
                      <p className="text-xs text-muted-foreground">
                        {t('address')}: {data.party.address}
                      </p>
                    )}
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('summaryHeading')}</h3>
                  <Table container={{ className: 'print:overflow-visible' }} className="border-collapse [&_td]:whitespace-normal">
                    <TableHeader>
                      <TableRow className="text-xs text-muted-foreground hover:bg-transparent">
                        <TableHead scope="col" className="py-2 pr-4 pl-0 text-left font-medium text-muted-foreground">
                          {t('summaryItem')}
                        </TableHead>
                        <TableHead scope="col" className="py-2 px-0 text-right font-medium text-muted-foreground">
                          {t('summaryAmount')} ({data.currency})
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      <TableRow>
                        <TableCell className="py-2 pr-4 pl-0">{t('openingBalance', { date: f.date(data.fromDate) })}</TableCell>
                        <TableCell className="py-2 px-0 text-right tabular-nums">
                          <SignedBalance value={data.summary.openingBalance} currency={data.currency} />
                        </TableCell>
                      </TableRow>
                      <TableRow>
                        <TableCell className="py-2 pr-4 pl-0">{t('periodDebit')}</TableCell>
                        <TableCell className="py-2 px-0 text-right tabular-nums">{f.money(data.summary.periodDebit, data.currency)}</TableCell>
                      </TableRow>
                      <TableRow>
                        <TableCell className="py-2 pr-4 pl-0">{t('periodCredit')}</TableCell>
                        <TableCell className="py-2 px-0 text-right tabular-nums">{f.money(data.summary.periodCredit, data.currency)}</TableCell>
                      </TableRow>
                      <TableRow className="font-semibold">
                        <TableCell className="py-2 pr-4 pl-0">{t('closingBalance', { date: f.date(data.asOfDate) })}</TableCell>
                        <TableCell className="py-2 px-0 text-right tabular-nums">
                          <SignedBalance value={data.summary.closingBalance} currency={data.currency} />
                        </TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </section>

                <section className="space-y-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('openInvoicesHeading', { date: f.date(data.asOfDate) })}</h3>
                  {data.openInvoices.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('noOpenInvoices')}</p>
                  ) : (
                    <Table container={{ className: 'print:overflow-visible' }} className="border-collapse text-xs [&_td]:text-xs [&_td]:whitespace-normal">
                      <TableHeader>
                        <TableRow className="text-muted-foreground hover:bg-transparent">
                          <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                            {t('colInvoice')}
                          </TableHead>
                          <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                            {t('colDate')}
                          </TableHead>
                          <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                            {t('colDueDate')}
                          </TableHead>
                          <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-right font-medium text-muted-foreground">
                            {t('colTotal')}
                          </TableHead>
                          <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-right font-medium text-muted-foreground">
                            {t('colSettled')}
                          </TableHead>
                          <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-muted-foreground">
                            {t('colRemaining')}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.openInvoices.map((inv) => (
                          <TableRow key={inv.id} className="print:break-inside-avoid">
                            <TableCell className="py-1.5 pr-3 pl-0 font-mono">
                              {[inv.series, inv.number].filter(Boolean).join(' / ') || inv.id.slice(0, 8)}
                            </TableCell>
                            <TableCell className="py-1.5 pr-3 pl-0 tabular-nums">{f.date(inv.date)}</TableCell>
                            <TableCell className="py-1.5 pr-3 pl-0 tabular-nums">{f.date(inv.dueDate)}</TableCell>
                            <TableCell className="py-1.5 pr-3 pl-0 text-right tabular-nums">{f.money(inv.total, data.currency)}</TableCell>
                            <TableCell className="py-1.5 pr-3 pl-0 text-right tabular-nums">{f.money(inv.settled, data.currency)}</TableCell>
                            <TableCell className="py-1.5 px-0 text-right font-medium tabular-nums">{f.money(inv.remaining, data.currency)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                  {balanceSide(data.summary.unlinkedBalance).side !== null && (
                    <p className="text-xs text-muted-foreground">
                      {t('unlinkedBalanceNote', { amount: f.money(data.summary.unlinkedBalance, data.currency) })}
                    </p>
                  )}
                </section>

                <p className="text-xs leading-relaxed text-foreground">{data.wording.confirmationStatement}</p>

                <section className="grid grid-cols-2 gap-8 pt-4 text-center print:break-inside-avoid">
                  <div className="space-y-1">
                    <p className="text-xs font-semibold">{data.signatures.entitySide.title}</p>
                    <p className="text-xs font-medium">{data.signatures.entitySide.partyName}</p>
                    <p className="text-xs text-muted-foreground italic">{data.signatures.entitySide.roleLabel}</p>
                    <div className="h-20" aria-hidden="true" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-semibold">{data.signatures.counterpartySide.title}</p>
                    <p className="text-xs font-medium">{data.signatures.counterpartySide.partyName}</p>
                    <p className="text-xs text-muted-foreground italic">{data.signatures.counterpartySide.roleLabel}</p>
                    <div className="h-20" aria-hidden="true" />
                  </div>
                </section>

                <footer className="border-t border-border pt-2 text-xs text-subtle-foreground">
                  {data.wording.practiceNote}
                </footer>
              </article>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmRotateRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRotateRow(null);
        }}
        finalFocus={() => (rotateTriggerRef.current?.isConnected ? rotateTriggerRef.current : true)}
        title={confirmRotateRow?.hasActiveLink ? t('onlineRotateConfirmTitle') : t('onlineRegenerateConfirmTitle')}
        description={
          confirmRotateRow?.hasActiveLink
            ? t('onlineRotateConfirmDesc', { party: partyName })
            : t('onlineRegenerateConfirmDesc', { party: partyName })
        }
        confirm={confirmRotateRow?.hasActiveLink ? t('onlineRotateLink') : t('onlineRegenerateLink')}
        onConfirm={() => {
          if (confirmRotateRow) rotateLinkMutation.mutate(confirmRotateRow);
        }}
      />

      <ConfirmDialog
        open={confirmRevokeRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRevokeRow(null);
        }}
        finalFocus={() => (revokeTriggerRef.current?.isConnected ? revokeTriggerRef.current : true)}
        destructive
        title={t('onlineRevokeConfirmTitle')}
        description={t('onlineRevokeConfirmDesc', { party: partyName })}
        confirm={t('onlineRevokeLink')}
        onConfirm={() => {
          if (confirmRevokeRow) revokeLinkMutation.mutate(confirmRevokeRow);
        }}
      />

      <ConfirmDialog
        open={confirmCancelRow !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmCancelRow(null);
        }}
        finalFocus={() => (cancelTriggerRef.current?.isConnected ? cancelTriggerRef.current : true)}
        destructive
        title={t('onlineCancelConfirmTitle')}
        description={t('onlineCancelConfirmDesc', { party: partyName })}
        confirm={t('onlineCancelRequest')}
        onConfirm={() => {
          if (confirmCancelRow) cancelMutation.mutate(confirmCancelRow);
        }}
      />
    </>
  );
}
