// SPDX-License-Identifier: AGPL-3.0-only
// Embedded proposal approval card for the Vy Workspace v2 Right-Side Lifecycle Drawer (#13279).
// Calls the exact server-side kernel.proposal.approve / reject and externalMcp.decideProposal endpoints,
// strictly preserving R2/R3 step-up MFA (StepUpDialog), four-eyes, unverified-signature, and failed-checks gates.
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  BLOCKING_CHECK_IDS,
  UNCLASSIFIED_ACCOUNT_CODE,
  type ExternalMcpProposalView,
  type InboxDetail,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc } from '../../lib/api.ts';
import { createIdempotencyKey } from '../../lib/coworker-chat.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { StepUpDialog } from '../two-factor.tsx';
import { ErrorText } from '../ui.tsx';

export interface VyEmbeddedProposalCardProps {
  slug: string;
  coworkerKey?: 'gm' | 'finance' | 'sales' | 'marketing' | 'analytics' | 'system' | null | undefined;
  coworkerName?: string | null | undefined;
  proposal: InboxDetail | null;
  externalMcpProposal: ExternalMcpProposalView | null;
  /** Only org owners and admins may decide external MCP action proposals (apps/kernel/src/rpc.ts). */
  canDecideExternalMcp?: boolean | undefined;
  /** Org book currency (e.g. 'VND', 'USD') used when a proposal has no explicit foreign currency or is already converted. */
  orgBookCurrency?: string | undefined;
  onDecided?: (() => void) | undefined;
}

interface PreviewFact {
  key: string;
  label: string;
  value: string;
}

function toNamedCoworker(
  key: VyEmbeddedProposalCardProps['coworkerKey'],
): 'gm' | 'finance' | 'sales' | 'marketing' | 'analytics' {
  if (key === 'finance' || key === 'sales' || key === 'marketing' || key === 'analytics') return key;
  return 'gm';
}

function resolveProposalCurrency(proposal: InboxDetail, orgBookCurrency: string): string {
  if (proposal.payload) {
    if (proposal.payload.invoice.foreign) return orgBookCurrency;
    return proposal.payload.invoice.currency || orgBookCurrency;
  }
  return (
    proposal.supplierPayment?.currency ??
    proposal.advanceRequest?.currency ??
    proposal.advanceRefund?.currency ??
    orgBookCurrency
  );
}

function formatCostObjectTag(tag: { kind: string; code: string } | null | undefined): string | null {
  return tag ? `${tag.kind}:${tag.code}` : null;
}

function buildProposalPreviewFacts(
  proposal: InboxDetail,
  currency: string,
  t: (key: string, values?: Record<string, string | number>) => string,
  formatDate: (iso: string) => string,
  formatMoney: (amount: string, currency?: string) => string,
): { facts: PreviewFact[]; hasStructuredPreview: boolean } {
  const facts: PreviewFact[] = [];

  if (proposal.payload) {
    const isSale = proposal.payload.direction === 'sale';
    const party = isSale ? proposal.payload.buyer : proposal.payload.seller;
    if (party?.name) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: party.name });
    }
    const ref = [proposal.payload.invoice.series, proposal.payload.invoice.number].filter(Boolean).join('-');
    facts.push({
      key: 'invoice',
      label: t('previewDate'),
      value: ref ? `${formatDate(proposal.payload.invoice.issueDate)} · ${ref}` : formatDate(proposal.payload.invoice.issueDate),
    });
    const lines = proposal.payload.lines;
    if (lines.length <= 6) {
      for (const [idx, line] of lines.entries()) {
        const acct = line.account;
        const costTag = formatCostObjectTag(line.costObject);
        const parts = [
          acct,
          line.description?.trim() ?? '',
          formatMoney(line.amount, currency),
          line.vatRate ? `VAT ${line.vatRate}` : null,
          costTag,
        ].filter(Boolean);
        facts.push({
          key: `inv-line:${idx}`,
          label: t('previewLineLabel', { index: String(idx + 1) }),
          value: parts.join(' · '),
        });
      }
      return { facts, hasStructuredPreview: lines.length > 0 };
    }
    facts.push({
      key: 'lines',
      label: t('previewLines', { count: String(lines.length) }),
      value: lines[0]?.description?.slice(0, 120) ?? '',
    });
    return { facts, hasStructuredPreview: false };
  }

  if (proposal.voucher) {
    if (proposal.voucher.party?.name) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: proposal.voucher.party.name });
    }
    facts.push({ key: 'date', label: t('previewDate'), value: formatDate(proposal.voucher.date) });
    facts.push({
      key: 'account',
      label: t('previewVoucherAccount'),
      value: `${proposal.voucher.cashAccount} · ${t('previewLines', { count: String(proposal.voucher.lines.length) })}`,
    });
    facts.push({ key: 'desc', label: t('previewReason'), value: (proposal.voucher.description ?? '').slice(0, 160) });
    const voucherCost = formatCostObjectTag(proposal.voucher.costObject);
    if (voucherCost) {
      facts.push({ key: 'cost', label: t('previewCostObject'), value: voucherCost });
    }
    const hasComplexExtras = Boolean(
      proposal.voucher.invoiceAllocations?.length ||
        proposal.voucher.feeSettlement ||
        proposal.voucher.lines.some((line) => Boolean(line.fxSettlement)),
    );
    if (!hasComplexExtras && proposal.voucher.lines.length <= 6) {
      for (const [idx, line] of proposal.voucher.lines.entries()) {
        const parts = [
          line.account,
          formatMoney(line.amount, currency),
          line.memo?.trim() || null,
          formatCostObjectTag(line.costObject),
        ].filter(Boolean);
        facts.push({
          key: `voucher-line:${idx}`,
          label: t('previewLineLabel', { index: String(idx + 1) }),
          value: parts.join(' · '),
        });
      }
      return { facts, hasStructuredPreview: proposal.voucher.lines.length > 0 };
    }
    return { facts, hasStructuredPreview: false };
  }

  if (proposal.journalVoucher) {
    facts.push({
      key: 'date',
      label: t('previewDate'),
      value: `${formatDate(proposal.journalVoucher.date)} · ${t('previewLines', { count: String(proposal.journalVoucher.lines.length) })}`,
    });
    facts.push({ key: 'desc', label: t('previewReason'), value: (proposal.journalVoucher.description ?? '').slice(0, 160) });
    const voucherCost = formatCostObjectTag(proposal.journalVoucher.costObject);
    if (voucherCost) {
      facts.push({ key: 'cost', label: t('previewCostObject'), value: voucherCost });
    }
    // Never allow inline journal approval unless every posting line (account, debit/credit, party, memo, cost object)
    // is rendered in full and no complex sub-panels (fixed-asset disposal, held-back assets, stock surplus) exist.
    const hasComplexExtras = Boolean(
      proposal.journalVoucher.fixedAssetEnd ||
        proposal.journalVoucher.heldBack?.length ||
        proposal.journalVoucher.surplusCountId,
    );
    if (!hasComplexExtras && proposal.journalVoucher.lines.length <= 10) {
      for (const [idx, line] of proposal.journalVoucher.lines.entries()) {
        const parts: string[] = [line.account];
        if (line.debit && line.debit !== '0') {
          parts.push(`${t('previewDebit')} ${formatMoney(line.debit, currency)}`);
        }
        if (line.credit && line.credit !== '0') {
          parts.push(`${t('previewCredit')} ${formatMoney(line.credit, currency)}`);
        }
        if (line.party?.name) {
          parts.push(line.party.name);
        }
        if (line.memo?.trim()) {
          parts.push(line.memo.trim());
        }
        const lineCost = formatCostObjectTag(line.costObject);
        if (lineCost) {
          parts.push(lineCost);
        }
        facts.push({
          key: `jv-line:${idx}`,
          label: t('previewLineLabel', { index: String(idx + 1) }),
          value: parts.join(' · '),
        });
      }
      return { facts, hasStructuredPreview: proposal.journalVoucher.lines.length > 0 };
    }
    return { facts, hasStructuredPreview: false };
  }

  if (proposal.reversal) {
    facts.push({ key: 'date', label: t('previewDate'), value: formatDate(proposal.reversal.entryDate) });
    facts.push({ key: 'reason', label: t('previewReason'), value: (proposal.reversal.reason ?? '').slice(0, 160) });
    // Reversal proposals omit the original entry's total and Debit/Credit lines here; require opening the full detail screen.
    return { facts, hasStructuredPreview: false };
  }

  if (proposal.supplierPayment) {
    if (proposal.supplierPayment.partyName) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: proposal.supplierPayment.partyName });
    }
    facts.push({
      key: 'bank',
      label: t('previewBank'),
      value: `${proposal.supplierPayment.bankName} ••••${proposal.supplierPayment.last4}`,
    });
    return { facts, hasStructuredPreview: true };
  }

  if (proposal.advanceRequest) {
    if (proposal.advanceRequest.partyName) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: proposal.advanceRequest.partyName });
    }
    facts.push({ key: 'date', label: t('previewDate'), value: formatDate(proposal.advanceRequest.date) });
    facts.push({ key: 'purpose', label: t('previewReason'), value: (proposal.advanceRequest.purpose ?? '').slice(0, 160) });
    return { facts, hasStructuredPreview: true };
  }

  if (proposal.advanceRefund) {
    if (proposal.advanceRefund.partyName) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: proposal.advanceRefund.partyName });
    }
    facts.push({ key: 'date', label: t('previewDate'), value: formatDate(proposal.advanceRefund.date) });
    facts.push({ key: 'note', label: t('previewReason'), value: (proposal.advanceRefund.note ?? '').slice(0, 160) });
    return { facts, hasStructuredPreview: true };
  }

  if (proposal.expenseClaim) {
    if (proposal.expenseClaim.partyName) {
      facts.push({ key: 'party', label: t('previewCounterparty'), value: proposal.expenseClaim.partyName });
    }
    facts.push({
      key: 'date',
      label: t('previewDate'),
      value: `${formatDate(proposal.expenseClaim.date)} · ${t('previewLines', { count: String(proposal.expenseClaim.lineCount) })}`,
    });
    facts.push({ key: 'title', label: t('previewReason'), value: (proposal.expenseClaim.title ?? '').slice(0, 160) });
    // Expense claim preview omits individual receipt lines and VAT flags; require opening the full detail screen.
    return { facts, hasStructuredPreview: false };
  }

  if (proposal.engage) {
    const aboutItems = proposal.engage.about ?? [];
    const fieldItems = proposal.engage.fields ?? [];
    // Never silently omit or clip engage fields when enabling inline Approve (external sends, audience, cost, caps):
    // render all fields completely if within a bounded readable size, otherwise force opening the full inbox screen.
    const totalCount = aboutItems.length + fieldItems.length;
    let hasLongField = false;
    for (const [idx, item] of aboutItems.entries()) {
      const value = item.value ?? '';
      if (value.length > 400) hasLongField = true;
      facts.push({ key: `about:${idx}:${item.label}`, label: item.label, value });
    }
    for (const [idx, field] of fieldItems.entries()) {
      const value = field.value ?? '';
      if (value.length > 400) hasLongField = true;
      facts.push({ key: `field:${idx}:${field.key}`, label: field.key, value });
    }
    const completePreview = totalCount > 0 && totalCount <= 10 && !hasLongField;
    return { facts, hasStructuredPreview: completePreview };
  }

  return { facts, hasStructuredPreview: false };
}

export function VyEmbeddedProposalCard({
  slug,
  coworkerKey,
  coworkerName,
  proposal,
  externalMcpProposal,
  canDecideExternalMcp = false,
  orgBookCurrency = 'VND',
  onDecided,
}: VyEmbeddedProposalCardProps) {
  const t = useTranslations('vyWorkspace.embeddedProposal');
  const f = useFormat();
  const qc = useQueryClient();

  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [pendingMcpDecision, setPendingMcpDecision] = useState<'approve' | 'reject' | null>(null);
  const [confirmedSignatureKey, setConfirmedSignatureKey] = useState<string | null>(null);
  const [confirmedFailedChecksKey, setConfirmedFailedChecksKey] = useState<string | null>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const mcpApproveRef = useRef<HTMLButtonElement>(null);
  const mcpRejectRef = useRef<HTMLButtonElement>(null);
  const askedStepUp = useRef(false);

  const proposalPreview = proposal
    ? buildProposalPreviewFacts(
        proposal,
        resolveProposalCurrency(proposal, orgBookCurrency),
        (key, values) => t(key as never, values as never),
        (iso) => f.date(iso),
        (amount, curr) => f.money(amount, curr),
      )
    : null;
  const proposalConfirmKey = proposal ? `${proposal.id}:${proposal.revision}` : null;
  const proposalAcceptSignature = proposalConfirmKey !== null && confirmedSignatureKey === proposalConfirmKey;
  const proposalAcceptFailedChecks = proposalConfirmKey !== null && confirmedFailedChecksKey === proposalConfirmKey;
  const proposalIsPending = proposal?.status === 'pending';
  const proposalExtractionInFlight = Boolean(proposal?.extraction?.inFlight);
  const proposalIsReversal = Boolean(proposal && (proposal.reversal || proposal.kind === 'finance.journal_reversal'));
  const proposalPayloadFailedChecks = proposal?.payload
    ? proposal.payload.checks.filter((c) => c.status === 'fail')
    : [];
  const proposalHasBlockingCheck = proposalPayloadFailedChecks.some((c) => BLOCKING_CHECK_IDS.includes(c.id));
  const proposalPayloadUnclassifiedCount = proposal?.payload
    ? proposal.payload.lines.filter(
        (l) => l.account === UNCLASSIFIED_ACCOUNT_CODE || l.accountRule?.source === 'unclassified',
      ).length
    : 0;
  const proposalUnclassifiedCount = proposal
    ? Math.max(proposalPayloadUnclassifiedCount, proposal.unclassifiedLines)
    : 0;
  const proposalFailedChecks = proposal
    ? proposal.payload
      ? Math.max(proposalPayloadFailedChecks.length, proposal.failedChecks)
      : proposal.failedChecks
    : 0;
  const proposalNeedsUnverifiedSignature = proposal?.signatureStatus === 'unverified';
  const proposalCanInlineApprove = Boolean(
    proposal &&
      proposal.canApprove &&
      !proposalIsReversal &&
      proposalPreview?.hasStructuredPreview &&
      !proposalExtractionInFlight &&
      !proposalHasBlockingCheck &&
      proposalUnclassifiedCount === 0,
  );
  const proposalCanSubmitApprove = Boolean(
    proposalIsPending &&
      proposalCanInlineApprove &&
      (!proposalNeedsUnverifiedSignature || proposalAcceptSignature) &&
      (proposalFailedChecks === 0 || proposalAcceptFailedChecks),
  );

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.detail.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.inbox.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.today.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.tasks.list.key() });
    onDecided?.();
  };

  const approveProposal = useMutation(
    orpc.inbox.approve.mutationOptions({
      onSuccess: () => {
        toast(t('approvedToast'), 'success');
        invalidateAll();
      },
    }),
  );

  const rejectProposal = useMutation(
    orpc.inbox.reject.mutationOptions({
      onSuccess: () => {
        setRejectOpen(false);
        setRejectReason('');
        toast(t('rejectedToast'), 'success');
        invalidateAll();
      },
    }),
  );

  const decideExternalMcp = useMutation(
    orpc.externalMcp.decideProposal.mutationOptions({
      onSuccess: (_data, variables) => {
        setRejectOpen(false);
        setRejectReason('');
        setPendingMcpDecision(null);
        toast(
          variables.decision === 'approve' ? t('externalMcpApprovedToast') : t('externalMcpRejectedToast'),
          'success',
        );
        invalidateAll();
      },
    }),
  );

  const rawProposalStepUp = isStepUpRequired(approveProposal.error);
  const proposalStepUp = rawProposalStepUp && proposalCanSubmitApprove;
  const mcpStepUp = isStepUpRequired(decideExternalMcp.error);
  const stepUpOpen = proposalStepUp || mcpStepUp;
  const resetApprove = approveProposal.reset;

  useEffect(() => {
    // If the proposal became ineligible (e.g. decided by another user, blocked, or reclassified) while waiting for 2FA,
    // clear the stale STEP_UP_REQUIRED error so StepUpDialog closes without resending approve.
    if (rawProposalStepUp && !proposalCanSubmitApprove) {
      askedStepUp.current = false;
      resetApprove();
    }
  }, [rawProposalStepUp, proposalCanSubmitApprove, resetApprove]);

  useEffect(() => {
    if (stepUpOpen) {
      askedStepUp.current = true;
    } else if (!approveProposal.isPending && !decideExternalMcp.isPending && askedStepUp.current) {
      askedStepUp.current = false;
      if (proposal) {
        approveRef.current?.focus();
      } else {
        (pendingMcpDecision === 'reject' ? mcpRejectRef.current ?? mcpApproveRef.current : mcpApproveRef.current)?.focus();
      }
    }
  }, [stepUpOpen, approveProposal.isPending, decideExternalMcp.isPending, proposal, pendingMcpDecision]);

  if (proposal) {
    const confirmKey = proposalConfirmKey!;
    const acceptUnverifiedSignature = proposalAcceptSignature;
    const acceptFailedChecks = proposalAcceptFailedChecks;
    const isPending = proposalIsPending;
    const extractionInFlight = proposalExtractionInFlight;
    const isReversal = proposalIsReversal;
    const warnChecks = proposal.warnChecks;
    const hasBlockingCheck = proposalHasBlockingCheck;
    const unclassifiedCount = proposalUnclassifiedCount;
    const failedChecks = proposalFailedChecks;
    const proposalCurrency = resolveProposalCurrency(proposal, orgBookCurrency);
    const needsUnverifiedSignature = proposalNeedsUnverifiedSignature;
    const { facts: previewFacts, hasStructuredPreview } = proposalPreview!;
    const canInlineApprove = proposalCanInlineApprove;
    const canSubmitApprove = proposalCanSubmitApprove;

    const sendApprove = () => {
      if (!canSubmitApprove) {
        resetApprove();
        return;
      }
      approveProposal.mutate({
        id: proposal.id,
        revision: proposal.revision,
        ...(failedChecks > 0 && acceptFailedChecks ? { acceptFailedChecks: true } : {}),
        ...(needsUnverifiedSignature && acceptUnverifiedSignature ? { acceptUnverifiedSignature: true } : {}),
        idempotencyKey: createIdempotencyKey(),
      });
    };

    const sendReject = () => {
      rejectProposal.mutate({
        id: proposal.id,
        ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
      });
    };

    return (
      <ProposalSurface
        proposed={isPending}
        data-testid="vy-embedded-proposal-card"
        className="space-y-3 p-3"
      >
        <div className="space-y-1.5">
          <CoworkerAttribution
            coworker={toNamedCoworker(coworkerKey)}
            badgeLabel={t('badge')}
            source={coworkerName ? `${coworkerName} · ${t('heading')}` : t('heading')}
          />
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{proposal.title}</p>
            {proposal.total ? (
              <span
                data-testid="vy-embedded-proposal-amount"
                className="shrink-0 font-mono text-sm font-semibold text-foreground tabular-nums"
              >
                {f.money(proposal.total, proposalCurrency)}
              </span>
            ) : null}
          </div>

          {previewFacts.length > 0 ? (
            <dl
              data-testid="vy-embedded-proposal-preview"
              className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border/60 bg-background/70 px-2.5 py-2 text-xs"
            >
              {previewFacts.map((fact) => (
                <div key={fact.key} className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-muted-foreground">{fact.label}</dt>
                  <dd className="min-w-0 break-words text-right text-foreground">{fact.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}

          {failedChecks > 0 || warnChecks > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {warnChecks > 0 ? (
                <Badge variant="warning">{t('checksWarn', { count: String(warnChecks) })}</Badge>
              ) : null}
              {failedChecks > 0 ? (
                <Badge variant="destructive">{t('checksFail', { count: String(failedChecks) })}</Badge>
              ) : null}
            </div>
          ) : null}
        </div>

        {isPending ? (
          <div className="space-y-2.5">
            {extractionInFlight ? (
              <p
                data-testid="vy-embedded-proposal-inflight"
                className="rounded-md bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {t('extractionInFlightNotice')}
              </p>
            ) : !proposal.canApprove ? (
              <p
                data-testid="vy-embedded-proposal-ineligible"
                className="rounded-md bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {proposal.approveReason === 'four_eyes' ? t('fourEyesNotice') : t('notEligibleNotice')}
              </p>
            ) : hasBlockingCheck || unclassifiedCount > 0 ? (
              <div className="space-y-1.5">
                {hasBlockingCheck ? (
                  <p
                    role="alert"
                    data-testid="vy-embedded-proposal-blocked-notice"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-foreground"
                  >
                    {t('blockedInvoiceNotice')}
                  </p>
                ) : null}
                {unclassifiedCount > 0 ? (
                  <p
                    role="status"
                    data-testid="vy-embedded-proposal-unclassified-notice"
                    className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
                  >
                    {t('unclassifiedInvoiceNotice', { count: unclassifiedCount })}
                  </p>
                ) : null}
              </div>
            ) : isReversal || !hasStructuredPreview ? (
              <p
                data-testid="vy-embedded-proposal-open-full-notice"
                className="rounded-md bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {isReversal ? t('openFullReversalNotice') : t('openFullToApproveNotice')}
              </p>
            ) : (
              <>
                {needsUnverifiedSignature ? (
                  <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={acceptUnverifiedSignature}
                      onCheckedChange={(next) => setConfirmedSignatureKey(next ? confirmKey : null)}
                      data-testid="vy-embedded-proposal-signature-check"
                      className="mt-0.5"
                    />
                    <span>{t('unverifiedSignatureLabel')}</span>
                  </label>
                ) : null}
                {failedChecks > 0 ? (
                  <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={acceptFailedChecks}
                      onCheckedChange={(next) => setConfirmedFailedChecksKey(next ? confirmKey : null)}
                      data-testid="vy-embedded-proposal-failed-check"
                      className="mt-0.5"
                    />
                    <span>{t('acceptFailedChecksLabel')}</span>
                  </label>
                ) : null}
              </>
            )}

            {rejectOpen ? (
              <div className="space-y-2 rounded-md border border-border bg-background p-2.5">
                <Input
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                  placeholder={t('rejectReasonPlaceholder')}
                  maxLength={500}
                  data-testid="vy-embedded-proposal-reject-reason"
                  className={cn('h-9 text-xs', PHONE_TARGET)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={rejectProposal.isPending || extractionInFlight}
                    onClick={sendReject}
                    data-testid="vy-embedded-proposal-reject-confirm"
                    className={PHONE_TARGET}
                  >
                    {rejectProposal.isPending ? t('rejecting') : t('confirmReject')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={rejectProposal.isPending}
                    onClick={() => {
                      setRejectOpen(false);
                      setRejectReason('');
                    }}
                    className={PHONE_TARGET}
                  >
                    {t('cancelReject')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {canInlineApprove ? (
                  <Button
                    ref={approveRef}
                    type="button"
                    size="sm"
                    disabled={!canSubmitApprove || approveProposal.isPending || rejectProposal.isPending}
                    onClick={sendApprove}
                    data-testid="vy-embedded-proposal-approve"
                    className={PHONE_TARGET}
                  >
                    {approveProposal.isPending ? t('approving') : t('approve')}
                  </Button>
                ) : null}
                {proposal.canReject && !extractionInFlight ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={approveProposal.isPending || rejectProposal.isPending}
                    onClick={() => setRejectOpen(true)}
                    data-testid="vy-embedded-proposal-reject"
                    className={PHONE_TARGET}
                  >
                    {t('reject')}
                  </Button>
                ) : null}
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: proposal.id }}
                  data-testid="vy-embedded-proposal-full-link"
                  className={cn(
                    'inline-flex items-center text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    PHONE_TARGET,
                  )}
                >
                  {t('openFullDetail')}
                </Link>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t('alreadyDecided', { status: proposal.status })}</span>
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: proposal.id }}
              data-testid="vy-embedded-proposal-full-link"
              className="font-medium text-primary underline-offset-4 hover:underline"
            >
              {t('openFullDetail')}
            </Link>
          </div>
        )}

        {(approveProposal.error && !proposalStepUp) || rejectProposal.error ? (
          <div data-testid="vy-embedded-proposal-error">
            <ErrorText>
              {errorMessage((proposalStepUp ? null : approveProposal.error) ?? rejectProposal.error)}
            </ErrorText>
          </div>
        ) : null}

        <StepUpDialog
          open={proposalStepUp}
          action={t('stepUpAction')}
          onVerified={sendApprove}
          onCancel={() => approveProposal.reset()}
          returnFocus={() => approveRef.current}
        />
      </ProposalSurface>
    );
  }

  if (externalMcpProposal) {
    const isPending = externalMcpProposal.status === 'pending';
    const hasArguments =
      externalMcpProposal.arguments !== null &&
      typeof externalMcpProposal.arguments === 'object' &&
      Object.keys(externalMcpProposal.arguments).length > 0;
    const serializedArgs = hasArguments ? JSON.stringify(externalMcpProposal.arguments, null, 2) : null;

    const sendMcpDecision = (decision: 'approve' | 'reject') => {
      setPendingMcpDecision(decision);
      decideExternalMcp.mutate({
        proposalId: externalMcpProposal.id,
        decision,
        ...(decision === 'reject' && rejectReason.trim() ? { note: rejectReason.trim() } : {}),
      });
    };

    return (
      <ProposalSurface
        proposed={isPending}
        data-testid="vy-embedded-mcp-proposal-card"
        className="space-y-3 p-3"
      >
        <div className="space-y-1.5">
          <CoworkerAttribution
            coworker="gm"
            badgeLabel={t('badge')}
            source={t('externalMcpHeading')}
          />
          <p className="text-sm font-medium text-foreground">{externalMcpProposal.summary}</p>
          <p className="font-mono text-xs text-muted-foreground">
            {t('externalMcpTool', {
              tool: externalMcpProposal.serverName
                ? `${externalMcpProposal.serverName} / ${externalMcpProposal.toolName}`
                : externalMcpProposal.toolName,
            })}
          </p>
          <p className="rounded-md bg-warning/10 px-2.5 py-1.5 text-xs text-foreground">
            {t('externalMcpTaintedNotice')}
          </p>
          {serializedArgs ? (
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                {t('externalMcpArgumentsHeading')}
              </p>
              <pre
                data-testid="vy-embedded-mcp-arguments"
                className="max-h-36 overflow-auto rounded-md border border-border/70 bg-background p-2 font-mono text-xs whitespace-pre-wrap break-all text-foreground"
              >
                {serializedArgs}
              </pre>
            </div>
          ) : null}
        </div>

        {isPending ? (
          canDecideExternalMcp ? (
            rejectOpen ? (
              <div className="space-y-2 rounded-md border border-border bg-background p-2.5">
                <Input
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                  placeholder={t('rejectReasonPlaceholder')}
                  maxLength={500}
                  data-testid="vy-embedded-mcp-reject-reason"
                  className={cn('h-9 text-xs', PHONE_TARGET)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    ref={mcpRejectRef}
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={decideExternalMcp.isPending}
                    onClick={() => sendMcpDecision('reject')}
                    data-testid="vy-embedded-mcp-reject-confirm"
                    className={PHONE_TARGET}
                  >
                    {decideExternalMcp.isPending ? t('rejecting') : t('confirmReject')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={decideExternalMcp.isPending}
                    onClick={() => {
                      setRejectOpen(false);
                      setRejectReason('');
                    }}
                    className={PHONE_TARGET}
                  >
                    {t('cancelReject')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  ref={mcpApproveRef}
                  type="button"
                  size="sm"
                  disabled={decideExternalMcp.isPending}
                  onClick={() => sendMcpDecision('approve')}
                  data-testid="vy-embedded-mcp-approve"
                  className={PHONE_TARGET}
                >
                  {decideExternalMcp.isPending ? t('approving') : t('externalMcpApprove')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={decideExternalMcp.isPending}
                  onClick={() => setRejectOpen(true)}
                  data-testid="vy-embedded-mcp-reject"
                  className={PHONE_TARGET}
                >
                  {t('externalMcpReject')}
                </Button>
                <Link
                  to="/$slug/ai-connections"
                  params={{ slug }}
                  className={cn(
                    'inline-flex items-center text-xs font-medium text-primary underline-offset-4 hover:underline',
                    PHONE_TARGET,
                  )}
                >
                  {t('externalMcpOpenSettings')}
                </Link>
              </div>
            )
          ) : (
            <div className="space-y-2">
              <p
                data-testid="vy-embedded-mcp-admin-only"
                className="rounded-md bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {t('externalMcpAdminOnlyNotice')}
              </p>
              <Link
                to="/$slug/ai-connections"
                params={{ slug }}
                className={cn(
                  'inline-flex items-center text-xs font-medium text-primary underline-offset-4 hover:underline',
                  PHONE_TARGET,
                )}
              >
                {t('externalMcpOpenSettings')}
              </Link>
            </div>
          )
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('alreadyDecided', { status: externalMcpProposal.status })}
          </p>
        )}

        {decideExternalMcp.error && !mcpStepUp ? (
          <div data-testid="vy-embedded-mcp-error">
            <ErrorText>{errorMessage(decideExternalMcp.error)}</ErrorText>
          </div>
        ) : null}

        <StepUpDialog
          open={mcpStepUp}
          action={pendingMcpDecision === 'reject' ? t('stepUpRejectAction') : t('stepUpAction')}
          onVerified={() => sendMcpDecision(pendingMcpDecision ?? 'approve')}
          onCancel={() => {
            setPendingMcpDecision(null);
            decideExternalMcp.reset();
          }}
          returnFocus={() => (pendingMcpDecision === 'reject' ? mcpRejectRef.current ?? mcpApproveRef.current : mcpApproveRef.current)}
        />
      </ProposalSurface>
    );
  }

  return null;
}
