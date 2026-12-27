// SPDX-License-Identifier: AGPL-3.0-only
// Embedded proposal approval card for the Vy Workspace v2 Right-Side Lifecycle Drawer (#13279).
// Calls the exact server-side kernel.proposal.approve / reject and externalMcp.decideProposal endpoints,
// strictly preserving R2/R3 step-up MFA (StepUpDialog), four-eyes, unverified-signature, and failed-checks gates.
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { ExternalMcpProposalView, InboxDetail } from '@ludy/kernel-contract';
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
  onDecided?: (() => void) | undefined;
}

function toNamedCoworker(
  key: VyEmbeddedProposalCardProps['coworkerKey'],
): 'gm' | 'finance' | 'sales' | 'marketing' | 'analytics' {
  if (key === 'finance' || key === 'sales' || key === 'marketing' || key === 'analytics') return key;
  return 'gm';
}

function resolveProposalCurrency(proposal: InboxDetail): string {
  return (
    proposal.payload?.currency ??
    proposal.voucher?.currency ??
    proposal.supplierPayment?.currency ??
    proposal.advanceRequest?.currency ??
    proposal.advanceRefund?.currency ??
    'VND'
  );
}

export function VyEmbeddedProposalCard({
  slug,
  coworkerKey,
  coworkerName,
  proposal,
  externalMcpProposal,
  onDecided,
}: VyEmbeddedProposalCardProps) {
  const t = useTranslations('vyWorkspace.embeddedProposal');
  const f = useFormat();
  const qc = useQueryClient();

  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [acceptUnverifiedSignature, setAcceptUnverifiedSignature] = useState(false);
  const [acceptFailedChecks, setAcceptFailedChecks] = useState(false);
  const approveRef = useRef<HTMLButtonElement>(null);
  const mcpApproveRef = useRef<HTMLButtonElement>(null);
  const askedStepUp = useRef(false);

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.queryKey({ input: {} }) });
    void qc.invalidateQueries({ queryKey: ['vy'] });
    void qc.invalidateQueries({ queryKey: orpc.inbox.list.queryKey({ input: { status: 'pending' } }) });
    void qc.invalidateQueries({ queryKey: orpc.today.list.queryKey() });
    void qc.invalidateQueries({ queryKey: orpc.tasks.list.queryKey({ input: {} }) });
    void qc.invalidateQueries();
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
        toast(
          variables.decision === 'approve' ? t('externalMcpApprovedToast') : t('externalMcpRejectedToast'),
          'success',
        );
        invalidateAll();
      },
    }),
  );

  const proposalStepUp = isStepUpRequired(approveProposal.error);
  const mcpStepUp = isStepUpRequired(decideExternalMcp.error);
  const stepUpOpen = proposalStepUp || mcpStepUp;

  useEffect(() => {
    if (stepUpOpen) {
      askedStepUp.current = true;
    } else if (!approveProposal.isPending && !decideExternalMcp.isPending && askedStepUp.current) {
      askedStepUp.current = false;
      (proposal ? approveRef.current : mcpApproveRef.current)?.focus();
    }
  }, [stepUpOpen, approveProposal.isPending, decideExternalMcp.isPending, proposal]);

  if (proposal) {
    const isPending = proposal.status === 'pending';
    const warnChecks = proposal.warnChecks;
    const failedChecks = proposal.failedChecks;
    const proposalCurrency = resolveProposalCurrency(proposal);
    const needsUnverifiedSignature = proposal.signatureStatus === 'unverified';
    const canSubmitApprove =
      isPending &&
      proposal.canApprove &&
      (!needsUnverifiedSignature || acceptUnverifiedSignature) &&
      (failedChecks === 0 || acceptFailedChecks);

    const sendApprove = () => {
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

          {failedChecks > 0 || warnChecks > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {warnChecks > 0 ? (
                <Badge variant="warning">{t('checksWarn', { count: warnChecks })}</Badge>
              ) : null}
              {failedChecks > 0 ? (
                <Badge variant="destructive">{t('checksFail', { count: failedChecks })}</Badge>
              ) : null}
            </div>
          ) : null}
        </div>

        {isPending ? (
          <div className="space-y-2.5">
            {!proposal.canApprove ? (
              <p
                data-testid="vy-embedded-proposal-ineligible"
                className="rounded-md bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {proposal.approveReason === 'four_eyes' ? t('fourEyesNotice') : t('notEligibleNotice')}
              </p>
            ) : (
              <>
                {needsUnverifiedSignature ? (
                  <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={acceptUnverifiedSignature}
                      onCheckedChange={(next) => setAcceptUnverifiedSignature(Boolean(next))}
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
                      onCheckedChange={(next) => setAcceptFailedChecks(Boolean(next))}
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
                    disabled={rejectProposal.isPending}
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
                {proposal.canApprove ? (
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
                {proposal.canReject ? (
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
          <ErrorText data-testid="vy-embedded-proposal-error">
            {errorMessage((proposalStepUp ? null : approveProposal.error) ?? rejectProposal.error)}
          </ErrorText>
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
    const sendMcpDecision = (decision: 'approve' | 'reject') => {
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
        <div className="space-y-1">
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
        </div>

        {isPending ? (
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
              onClick={() => sendMcpDecision('reject')}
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
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('alreadyDecided', { status: externalMcpProposal.status })}
          </p>
        )}

        {decideExternalMcp.error && !mcpStepUp ? (
          <ErrorText>{errorMessage(decideExternalMcp.error)}</ErrorText>
        ) : null}

        <StepUpDialog
          open={mcpStepUp}
          action={t('stepUpAction')}
          onVerified={() => sendMcpDecision('approve')}
          onCancel={() => decideExternalMcp.reset()}
          returnFocus={() => mcpApproveRef.current}
        />
      </ProposalSurface>
    );
  }

  return null;
}
