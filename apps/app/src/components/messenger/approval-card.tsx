// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Inline Approval Card for Ludy Messenger (#9639, #13436, Refs #9274, #13378).
// Hydrates read-only ludy_kernel.proposal metadata embedded in a message and invokes
// Ludy's standard single-item approval/reject RPC flow (strictly respecting SINGLE_APPROVAL_COMMANDS,
// R3 step-up MFA via StepUpDialog, and four-eyes fallback to Inbox detail).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerApprovalCardView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProposalSurface } from '../proposal-surface.tsx';
import { StepUpDialog } from '../two-factor.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import {
  isFourEyesOrNotEligibleError,
  parseApprovalCardRisk,
} from '../../lib/messenger-mentions.ts';
import { PROPOSAL_STATUS_VARIANT } from '../../lib/status.ts';
import { toast } from '../../lib/toast.ts';

export interface MessengerApprovalCardProps {
  slug: string;
  card: MessengerApprovalCardView;
  canApprove: boolean;
  /** True when the current user is an org owner or admin (required for ENGAGE / coworker action proposals). */
  isOrgAdmin?: boolean | undefined;
  coworkerName?: string | undefined;
  onDecided?: ((outcome: 'approved' | 'rejected', title: string) => void) | undefined;
}

export function MessengerApprovalCard({
  slug,
  card,
  canApprove,
  isOrgAdmin,
  coworkerName,
  onDecided,
}: MessengerApprovalCardProps) {
  const t = useTranslations('messenger.approval');
  const approveButtonRef = useRef<HTMLButtonElement>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${card.id}-${card.revision}`,
  );
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const pendingApproveRef = useRef<{ id: string; revision: number; idempotencyKey: string } | null>(null);

  const invalidateRelated = async () => {
    await queryClient.invalidateQueries({
      predicate: (query) => {
        const path = Array.isArray(query.queryKey[0]) ? query.queryKey[0].join('.') : '';
        return (
          path === 'messenger.messageList' ||
          path === 'messenger.channelList' ||
          path === 'inbox.list' ||
          path === 'inbox.get'
        );
      },
    });
  };

  const approve = useMutation(
    orpc.inbox.approve.mutationOptions({
      onSuccess: async () => {
        setStepUpOpen(false);
        toast(t('approvedToast', { title: card.title }), 'success');
        onDecided?.('approved', card.title);
        await invalidateRelated();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpOpen(true);
          return;
        }
        void invalidateRelated();
      },
    }),
  );

  const reject = useMutation(
    orpc.inbox.reject.mutationOptions({
      onSuccess: async () => {
        toast(t('rejectedToast', { title: card.title }), 'success');
        onDecided?.('rejected', card.title);
        await invalidateRelated();
      },
      onError: () => {
        void invalidateRelated();
      },
    }),
  );

  const isPending = card.status === 'pending';
  const busy = approve.isPending || reject.isPending;
  const risk = parseApprovalCardRisk(card);
  const isCoworkerAction = card.kind === 'kernel.messenger_coworker_action';
  const effectiveCanApprove = isCoworkerAction ? canApprove && isOrgAdmin === true : canApprove;
  const fourEyesBlocked = isFourEyesOrNotEligibleError(approve.error);

  const statusVariant = PROPOSAL_STATUS_VARIANT[card.status as keyof typeof PROPOSAL_STATUS_VARIANT] ?? 'outline';
  const statusKey: 'pending' | 'executed' | 'rejected' | 'expired' =
    card.status === 'approved' || card.status === 'executed'
      ? 'executed'
      : card.status === 'rejected'
        ? 'rejected'
        : card.status === 'expired'
          ? 'expired'
          : 'pending';

  const triggerApprove = () => {
    const payload = {
      id: card.id,
      revision: card.revision,
      idempotencyKey,
    };
    pendingApproveRef.current = payload;
    approve.mutate(payload);
  };

  const handleStepUpVerified = () => {
    setStepUpOpen(false);
    // Retry the exact revision & idempotencyKey the approver originally clicked so a background
    // edit while StepUpDialog was open fails with STALE_REVISION instead of silently approving it.
    if (pendingApproveRef.current) {
      approve.mutate(pendingApproveRef.current);
    }
  };

  const handleStepUpCancel = () => {
    setStepUpOpen(false);
    pendingApproveRef.current = null;
    // Fresh key if the approver retries later after cancelling step-up.
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      setIdempotencyKey(crypto.randomUUID());
    }
  };

  const activeError =
    approve.error && !isStepUpRequired(approve.error) && !fourEyesBlocked
      ? approve.error
      : reject.error ?? null;

  return (
    <ProposalSurface
      proposed={isPending}
      className="mt-2 max-w-md p-3"
      data-testid={`messenger-approval-card-${card.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="text-xs">
              {coworkerName ? t('coworkerBadge', { name: coworkerName }) : t('badge')}
            </Badge>
            {risk ? (
              <Badge
                variant={risk === 'R3' ? 'warning' : 'proposal'}
                className="text-xs"
                data-testid={`messenger-approval-risk-${card.id}`}
              >
                {risk === 'R3' ? t('riskR3') : t('riskR2')}
              </Badge>
            ) : null}
            <Badge variant={statusVariant} className="text-xs" data-testid={`messenger-approval-status-${card.id}`}>
              {t(`status.${statusKey}`)}
            </Badge>
          </div>
          <p className="break-words text-sm font-medium text-foreground">{card.title}</p>
        </div>
        <Link
          to="/$slug/inbox/$id"
          params={{ slug, id: card.id }}
          className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
          data-testid={`messenger-approval-detail-${card.id}`}
        >
          {t('openDetail')}
        </Link>
      </div>

      {fourEyesBlocked ? (
        <div
          className="mt-2 space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-foreground"
          data-testid={`messenger-approval-four-eyes-${card.id}`}
        >
          <p>{t('fourEyesHint')}</p>
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: card.id }}
            className="inline-flex min-h-11 items-center rounded-md font-medium text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7"
            data-testid={`messenger-approval-four-eyes-link-${card.id}`}
          >
            {t('openInboxForReview')}
          </Link>
        </div>
      ) : activeError ? (
        <div className="mt-2">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      ) : null}

      {isPending ? (
        effectiveCanApprove ? (
          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                ref={approveButtonRef}
                type="button"
                size="sm"
                loading={approve.isPending}
                disabled={busy}
                onClick={triggerApprove}
                className="min-h-11 px-4 motion-reduce:transition-none md:min-h-8"
                data-testid={`messenger-approval-approve-${card.id}`}
              >
                {approve.isPending ? t('approving') : t('approve')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={reject.isPending}
                disabled={busy}
                onClick={() => reject.mutate({ id: card.id })}
                className="min-h-11 px-4 motion-reduce:transition-none md:min-h-8"
                data-testid={`messenger-approval-reject-${card.id}`}
              >
                {reject.isPending ? t('rejecting') : t('reject')}
              </Button>
            </div>
            {isCoworkerAction ? (
              <p className="text-xs text-muted-foreground">{t('stepUpGovernanceNote')}</p>
            ) : null}
          </div>
        ) : (
          <p
            className="mt-2 text-xs text-muted-foreground"
            data-testid={`messenger-approval-readonly-${card.id}`}
          >
            {isCoworkerAction ? t('adminOnlyHint') : t('readOnlyHint')}
          </p>
        )
      ) : null}

      <StepUpDialog
        open={stepUpOpen}
        action={t('stepUpAction', { title: card.title })}
        onVerified={handleStepUpVerified}
        onCancel={handleStepUpCancel}
        returnFocus={() => approveButtonRef.current}
      />
    </ProposalSurface>
  );
}
