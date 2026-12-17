// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Inline Approval Card for Ludy Messenger (#9639, Refs #9274).
// Hydrates read-only ludy_kernel.proposal metadata embedded in a message and invokes
// Ludy's standard human approval/reject RPC flow (respecting 2FA step-up when required).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerApprovalCardView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { StepUpDialog } from '../two-factor.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { PROPOSAL_STATUS_VARIANT } from '../../lib/status.ts';
import { toast } from '../../lib/toast.ts';

export interface MessengerApprovalCardProps {
  slug: string;
  card: MessengerApprovalCardView;
  canApprove: boolean;
  onDecided?: ((outcome: 'approved' | 'rejected', title: string) => void) | undefined;
}

export function MessengerApprovalCard({ slug, card, canApprove, onDecided }: MessengerApprovalCardProps) {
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
    approve.error && !isStepUpRequired(approve.error) ? approve.error : reject.error ?? null;

  return (
    <Card
      className="mt-2 max-w-md border-border/80 bg-muted/20 p-3 shadow-xs"
      data-testid={`messenger-approval-card-${card.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="text-xs">
              {t('badge')}
            </Badge>
            <Badge variant={statusVariant} className="text-xs" data-testid={`messenger-approval-status-${card.id}`}>
              {t(`status.${statusKey}`)}
            </Badge>
          </div>
          <p className="truncate text-sm font-medium text-foreground">{card.title}</p>
        </div>
        <Link
          to="/$slug/inbox/$id"
          params={{ slug, id: card.id }}
          className="inline-flex min-h-11 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
        >
          {t('openDetail')}
        </Link>
      </div>

      {activeError ? (
        <div className="mt-2">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      ) : null}

      {isPending ? (
        canApprove ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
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
        ) : (
          <p
            className="mt-2 text-xs text-muted-foreground"
            data-testid={`messenger-approval-readonly-${card.id}`}
          >
            {t('readOnlyHint')}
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
    </Card>
  );
}
