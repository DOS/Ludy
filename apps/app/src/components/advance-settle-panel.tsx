// SPDX-License-Identifier: AGPL-3.0-only
// Staff advance settlement candidate review & Ly proposal panel (#6927, slice 2).
// - Loads deterministic candidate purchase documents via financeStaffAdvances.settleCandidates so the core
//   workflow works cleanly with AI off.
// - Lets the bookkeeper ask Ly (finance coworker) to propose a batch <= open 141 balance via
//   financeStaffAdvances.proposeSettle (out-of-transaction metered call).
// - Never posts anything: approving the selected batch opens the existing JournalVoucherFormPanel pre-filled
//   with Dr 331 (per selected supplier) / Cr 141 (employee) for human review and R3 approval.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ADVANCE_SETTLE_SELECTED_MAX,
  type AdvanceSettleCandidate,
  type AdvanceSettleCandidates,
  type AdvanceSettleProposal,
  type AdvanceSettleWarning,
  type StaffAdvance,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { AiActionButton, useAiBlock } from './ai-action-button.tsx';
import { DataTable, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

function computeSelectedTotal(candidates: readonly AdvanceSettleCandidate[], selected: ReadonlySet<string>): InstanceType<typeof Decimal> {
  let sum: InstanceType<typeof Decimal> = new Decimal(0);
  for (const c of candidates) {
    if (selected.has(c.documentId)) {
      sum = sum.plus(c.total);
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
}: AdvanceSettlePanelViewProps) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() =>
    proposal?.aiStatus === 'ok' ? new Set(proposal.selectedIds) : new Set(),
  );
  const lastProposalRef = useRef<AdvanceSettleProposal | null>(proposal);

  // Sync Ly's newly returned proposed selection into checkboxes via effect (never setState during render).
  useEffect(() => {
    if (proposal !== null && proposal !== lastProposalRef.current) {
      lastProposalRef.current = proposal;
      if (proposal.aiStatus === 'ok') {
        setSelectedIds(new Set(proposal.selectedIds));
      }
    }
  }, [proposal]);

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
  const cap: InstanceType<typeof Decimal> = new Decimal(data.openBalance);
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
          <p className="mt-1 text-xs text-muted-foreground">
            {t('proposePanelSubtitle', { amount: f.money(data.openBalance) })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">{t('humanApprovalBadge')}</Badge>
          <Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-0" onClick={onClose}>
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
          {t('noCandidates')}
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
              className="min-h-11"
              data-testid="advance-settle-ask-ly-btn"
            >
              {t('askLyPropose')}
            </AiActionButton>
            <Button
              type="button"
              variant="outline"
              disabled={selectedIds.size === 0}
              onClick={() => setSelectedIds(new Set())}
              className="min-h-11"
            >
              {t('clearSelection')}
            </Button>
          </div>

          {proposeError !== null && proposeError !== undefined && <ErrorText>{errorMessage(proposeError)}</ErrorText>}

          {proposal?.aiStatus === 'ok' && proposal.note !== null && (
            <div data-testid="advance-settle-ly-note">
              <Notice>{proposal.note}</Notice>
            </div>
          )}

          {proposal && proposal.warnings.length > 0 && (
            <Alert data-testid="advance-settle-warnings">
              <AlertDescription>
                <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {proposal.warnings.map((w, idx) => (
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
                    <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center md:min-h-0 md:min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(doc.documentId)}
                        aria-label={t('pickDocumentAria', { invoice: invLabel, supplier: doc.supplierName })}
                        className="h-4 w-4 rounded border-input"
                      />
                    </label>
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
                    {f.money(doc.total)}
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
                {t('selectedTotal', { amount: f.money(selectedTotal.toFixed(0)), count: String(selectedDocs.length) })}
              </span>
              {exceedsBalance && (
                <span className="text-xs text-destructive" data-testid="advance-settle-exceeds-balance">
                  {t('selectedExceedsBalance', { amount: f.money(data.openBalance) })}
                </span>
              )}
            </div>
            <Button
              type="button"
              disabled={selectedDocs.length === 0 || exceedsBalance}
              onClick={() => onApprove(selectedDocs)}
              className="min-h-11"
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
  onApprove,
  onClose,
}: {
  person: StaffAdvance;
  legalEntityId?: string | undefined;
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
        <ErrorText>
          {errorMessage(candidatesQuery.error)}{' '}
          <button type="button" className="min-h-11 underline md:min-h-8" onClick={() => void candidatesQuery.refetch()}>
            {t('retry')}
          </button>
        </ErrorText>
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
