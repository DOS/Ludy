// SPDX-License-Identifier: AGPL-3.0-only
// Staff advance settlement candidate review & Ly proposal panel (#6927, slice 2; Global & multi-currency precision #12693).
// - Loads deterministic candidate purchase documents via financeStaffAdvances.settleCandidates so the core
//   workflow works cleanly with AI off.
// - Lets the bookkeeper request a batch proposal <= open advance balance (141 for VN, 1130 for Global) via
//   financeStaffAdvances.proposeSettle (out-of-transaction metered call).
// - Never posts anything: approving the selected batch opens the existing JournalVoucherFormPanel pre-filled
//   with Dr 331/2000 (per selected supplier) / Cr 141/1130 (employee) for human review and R3 approval.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ADVANCE_SETTLE_SELECTED_MAX,
  isInternationalRegime,
  type AccountingRegime,
  type AdvanceSettleCandidate,
  type AdvanceSettleCandidates,
  type AdvanceSettleProposal,
  type AdvanceSettleWarning,
  type StaffAdvance,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { AiActionButton, useAiBlock } from './ai-action-button.tsx';
import { DataTable, ErrorText, LoadError, Notice } from './ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { advanceAccountFor, parseStaffAdvanceDecimal, staffAdvanceMinorUnits } from '../lib/staff-advances.ts';

function computeSelectedTotal(candidates: readonly AdvanceSettleCandidate[], selected: ReadonlySet<string>): DecimalValue {
  let sum: DecimalValue = new Decimal(0);
  for (const c of candidates) {
    if (selected.has(c.documentId)) {
      const amt = parseStaffAdvanceDecimal(c.total);
      if (amt && amt.greaterThan(0)) {
        sum = sum.plus(amt);
      }
    }
  }
  return sum;
}

export interface AdvanceSettlePanelViewProps {
  data: AdvanceSettleCandidates;
  aiBlock: { kind: 'off' | 'budgetStop' | null; reason: string | null };
  onAskLy: () => void;
  proposePending: boolean;
  proposal: AdvanceSettleProposal | null;
  proposeError: unknown;
  onApprove: (selected: AdvanceSettleCandidate[]) => void;
  onClose: () => void;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
  isGlobalOrg?: boolean | undefined;
}

export function AdvanceSettlePanelView({
  data,
  aiBlock,
  onAskLy,
  proposePending,
  proposal,
  proposeError,
  onApprove,
  onClose,
  regime,
  bookCurrency,
  isGlobalOrg,
}: AdvanceSettlePanelViewProps) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeOrgCurrency(bookCurrency ?? orgCurrency);
  const isGlobal = isGlobalOrg ?? (regime !== undefined && isInternationalRegime(regime));
  const advanceAccount = advanceAccountFor(regime ?? (isGlobal ? 'us_gaap' : undefined));
  const minor = staffAdvanceMinorUnits(resolvedCurrency, regime);
  const formatMoney = (value: string) => f.money(value, resolvedCurrency);

  const matchingProposal =
    proposal !== null && proposal.partyId === data.partyId && proposal.legalEntityId === data.legalEntityId
      ? proposal
      : null;

  const scopeKey = `${data.legalEntityId}:${data.partyId}`;
  const [seenScopeKey, setSeenScopeKey] = useState(scopeKey);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() =>
    matchingProposal?.aiStatus === 'ok' ? new Set(matchingProposal.selectedIds) : new Set(),
  );
  if (seenScopeKey !== scopeKey) {
    setSeenScopeKey(scopeKey);
    setSelectedIds(matchingProposal?.aiStatus === 'ok' ? new Set(matchingProposal.selectedIds) : new Set());
  }
  const lastProposalRef = useRef<AdvanceSettleProposal | null>(matchingProposal);

  // Sync newly returned proposed selection into checkboxes when a matching proposal arrives.
  useEffect(() => {
    if (matchingProposal !== null && matchingProposal !== lastProposalRef.current) {
      lastProposalRef.current = matchingProposal;
      if (matchingProposal.aiStatus === 'ok') {
        setSelectedIds(new Set(matchingProposal.selectedIds));
      }
    }
  }, [matchingProposal]);

  const toggle = (documentId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(documentId)) {
        next.delete(documentId);
      } else if (next.size < ADVANCE_SETTLE_SELECTED_MAX) {
        next.add(documentId);
      }
      return next;
    });
  };

  const selectedTotal = computeSelectedTotal(data.candidates, selectedIds);
  const selectedTotalFormatted = selectedTotal.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP).toFixed(minor);
  const cap = parseStaffAdvanceDecimal(data.openBalance) ?? new Decimal(0);
  const exceedsBalance = selectedTotal.greaterThan(cap);
  const selectedDocs = data.candidates.filter((c) => selectedIds.has(c.documentId));

  const matchReasonLabel = (reason: AdvanceSettleCandidate['matchReason']): string => {
    switch (reason) {
      case 'named_party':
        return t('matchNamedParty');
      case 'uploader':
        return t('matchUploader');
      case 'creator':
        return t('matchCreator');
    }
  };

  const formatWarning = (w: AdvanceSettleWarning): string => {
    switch (w.code) {
      case 'ai_off':
        return t('warningAiOff');
      case 'budget_exceeded':
        return t('warningBudgetExceeded');
      case 'ai_failed':
      case 'parse_failed':
        return t('warningAiFailed');
      case 'unknown_document':
        return t('warningUnknownDocument');
      case 'exceeds_balance':
        return t('warningExceedsBalance');
      case 'too_many_selected':
        return t('warningTooManySelected', { max: String(ADVANCE_SETTLE_SELECTED_MAX) });
      case 'note_dropped':
        return t('warningNoteDropped');
    }
  };

  return (
    <Card className="mt-4 block p-4" data-testid="advance-settle-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {t('proposePanelTitle', { name: data.partyName })}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="advance-settle-panel-subtitle">
            {isGlobal
              ? t('global.proposePanelSubtitle', { account: advanceAccount, amount: formatMoney(data.openBalance) })
              : t('proposePanelSubtitle', { amount: formatMoney(data.openBalance) })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">{t('humanApprovalBadge')}</Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onClose}
          >
            {t('closePanel')}
          </Button>
        </div>
      </div>

      {aiBlock.kind !== null && (
        <div className="mt-3" data-testid="advance-settle-ai-off-notice">
          <Notice>
            {aiBlock.kind === 'budgetStop' ? t('aiBudgetNote') : t('aiOffNote')}
          </Notice>
        </div>
      )}

      {data.candidates.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="advance-settle-no-candidates">
          {isGlobal || resolvedCurrency !== 'VND'
            ? t('global.noCandidates', { currency: resolvedCurrency })
            : t('noCandidates')}
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <AiActionButton
              type="button"
              aiModule="finance"
              blockedReason={aiBlock.reason}
              loading={proposePending}
              disabled={proposePending}
              onClick={onAskLy}
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="advance-settle-ask-ly-btn"
            >
              {t('askLyPropose')}
            </AiActionButton>
            <Button
              type="button"
              variant="outline"
              disabled={selectedIds.size === 0}
              onClick={() => setSelectedIds(new Set())}
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('clearSelection')}
            </Button>
          </div>

          {proposeError !== null && proposeError !== undefined && <ErrorText>{errorMessage(proposeError)}</ErrorText>}

          {matchingProposal?.aiStatus === 'ok' && matchingProposal.note !== null && (
            <div data-testid="advance-settle-ly-note">
              <Notice>{matchingProposal.note}</Notice>
            </div>
          )}

          {matchingProposal && matchingProposal.warnings.length > 0 && (
            <Alert data-testid="advance-settle-warnings">
              <AlertDescription>
                <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {matchingProposal.warnings.map((w, idx) => (
                    <li key={`${w.code}-${idx}`}>{formatWarning(w)}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <DataTable
            head={[
              t('colPick'),
              t('colInvoice'),
              t('colDate'),
              t('colSupplier'),
              t('colMatch'),
              t('colAmount'),
            ]}
            stacked
          >
            {data.candidates.map((doc) => {
              const checked = selectedIds.has(doc.documentId);
              const invLabel = doc.invoiceSeries ? `${doc.invoiceSeries}/${doc.invoiceNumber}` : doc.invoiceNumber;
              return (
                <TableRow key={doc.documentId} data-testid="advance-settle-candidate-row">
                  <TableCell data-label={t('colPick')}>
                    <div className="inline-flex min-h-11 min-w-11 items-center justify-center md:min-h-0 md:min-w-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggle(doc.documentId)}
                        aria-label={t('pickDocumentAria', { invoice: invLabel, supplier: doc.supplierName })}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="font-medium tabular-nums" data-label={t('colInvoice')}>
                    {invLabel}
                  </TableCell>
                  <TableCell className="tabular-nums text-muted-foreground" data-label={t('colDate')}>
                    {f.date(doc.invoiceDate)}
                  </TableCell>
                  <TableCell data-label={t('colSupplier')}>
                    <div>{doc.supplierName}</div>
                    {doc.summary !== '' && <div className="text-xs text-muted-foreground">{doc.summary}</div>}
                  </TableCell>
                  <TableCell data-label={t('colMatch')}>
                    <Badge variant="outline">{matchReasonLabel(doc.matchReason)}</Badge>
                  </TableCell>
                  <TableCell className="tabular-nums" data-label={t('colAmount')}>
                    {formatMoney(doc.total)}
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>

          {data.truncated && (
            <p className="text-xs text-warning" data-testid="advance-settle-truncated">
              {t('candidatesTruncated')}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <span className={exceedsBalance ? 'font-medium text-destructive' : 'text-foreground'} data-testid="advance-settle-selected-total">
                {t('selectedTotal', { amount: formatMoney(selectedTotalFormatted), count: String(selectedDocs.length) })}
              </span>
              {exceedsBalance && (
                <span className="text-xs text-destructive" data-testid="advance-settle-exceeds-balance">
                  {t('selectedExceedsBalance', { amount: formatMoney(data.openBalance) })}
                </span>
              )}
            </div>
            <Button
              type="button"
              disabled={selectedDocs.length === 0 || exceedsBalance}
              onClick={() => onApprove(selectedDocs)}
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="advance-settle-approve-btn"
            >
              {t('approveBatchToVoucher')}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

export function AdvanceSettlePanel({
  person,
  legalEntityId,
  regime,
  bookCurrency,
  isGlobalOrg,
  onApprove,
  onClose,
}: {
  person: StaffAdvance;
  legalEntityId?: string | undefined;
  regime?: AccountingRegime | undefined;
  bookCurrency?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  onApprove: (selected: AdvanceSettleCandidate[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations('financeOverview.staffAdvances');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const aiBlock = useAiBlock('finance');
  const candidatesQuery = useQuery(
    orpc.financeStaffAdvances.settleCandidates.queryOptions({
      input: {
        partyId: person.partyId,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
  );
  const propose = useMutation(orpc.financeStaffAdvances.proposeSettle.mutationOptions());

  if (candidatesQuery.isError) {
    return (
      <Card className="mt-4 block p-4">
        <LoadError error={candidatesQuery.error} refetch={candidatesQuery.refetch} isFetching={candidatesQuery.isFetching} />
      </Card>
    );
  }

  if (!candidatesQuery.data) {
    return (
      <Card className="mt-4 block p-4">
        <p className="text-sm text-muted-foreground" role="status" aria-busy="true">
          {t('loadingCandidates')}
        </p>
      </Card>
    );
  }

  return (
    <AdvanceSettlePanelView
      data={candidatesQuery.data}
      aiBlock={aiBlock}
      regime={regime}
      bookCurrency={bookCurrency}
      isGlobalOrg={isGlobalOrg}
      onAskLy={() =>
        propose.mutate({
          partyId: person.partyId,
          ...(legalEntityId ? { legalEntityId } : {}),
          language: locale,
        })
      }
      proposePending={propose.isPending}
      proposal={propose.data ?? null}
      proposeError={propose.error ?? null}
      onApprove={onApprove}
      onClose={onClose}
    />
  );
}
