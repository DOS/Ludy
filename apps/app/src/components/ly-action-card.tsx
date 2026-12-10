// SPDX-License-Identifier: AGPL-3.0-only
// Human-approved Confirmation Action Cards inside <ProposalSurface> for the Interactive Ly Finance
// Operations Drawer (Wave 67b, #7934). Zero autonomous mutations: every write either creates an R3
// Inbox proposal via existing Runtime.execute() flows or navigates to a human-reviewed draft screen.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import type { LyOpsCardState } from '../lib/ly-ops.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

function nextIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `ly-ops-${crypto.randomUUID()}`
    : `ly-ops-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function LyActionCard({
  slug,
  item,
  onDismiss,
  onConfirmed,
  onNavigate,
}: {
  readonly slug: string;
  readonly item: LyOpsCardState;
  readonly onDismiss: (cardId: string) => void;
  readonly onConfirmed: (cardId: string, proposalId?: string) => void;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('lyOps');
  const f = useFormat();
  const queryClient = useQueryClient();
  const [idempotencyKey] = useState(nextIdempotencyKey);
  const { card, dismissed, confirmedProposalId } = item;
  const confirmed = Boolean(confirmedProposalId);

  const requestSupplierPayment = useMutation({
    mutationFn: async () => {
      if (!card.purchaseDocumentId) {
        throw new Error(t('actionMissingRef'));
      }
      return client.inbox.request({
        command: 'finance.supplier_payment.record',
        idempotencyKey,
        input: { purchaseDocumentId: card.purchaseDocumentId },
      });
    },
    onSuccess: (res) => {
      const proposalId = (res as { id?: string } | null)?.id;
      onConfirmed(card.id, proposalId);
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() }),
      ]);
    },
  });

  if (dismissed) return null;

  return (
    <ProposalSurface
      proposed={!confirmed}
      className="space-y-2.5 p-3.5"
      data-testid={`ly-action-card-${card.kind}`}
      data-confirmed={confirmed ? 'true' : 'false'}
    >
      <CoworkerAttribution
        coworker="finance"
        tag={confirmed ? null : 'ai'}
        badgeLabel={confirmed ? t('actionSubmittedBadge') : t('actionNeedsConfirmBadge')}
        badgeVariant={confirmed ? 'secondary' : 'proposal'}
      />

      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{card.title}</p>
        <p className="text-xs text-muted-foreground">{card.reason}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {card.amount && (
          <Badge variant="outline" className="font-mono text-xs tabular-nums text-foreground">
            {f.money(card.amount)}
          </Badge>
        )}
        {card.invoiceRef && (
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            {card.invoiceRef}
          </Badge>
        )}
        {card.overdueCount !== undefined && card.overdueCount > 0 && (
          <Badge variant="outline" className="text-xs tabular-nums">
            {t('actionOverdueCount', { count: String(card.overdueCount) })}
          </Badge>
        )}
        {card.month && (
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            {card.month}
          </Badge>
        )}
      </div>

      {requestSupplierPayment.isError && <ErrorText>{errorMessage(requestSupplierPayment.error)}</ErrorText>}

      {confirmed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-xs font-medium text-success">{t('actionCreatedNotice')}</span>
          <Link
            to="/o/$slug/inbox"
            params={{ slug }}
            onClick={onNavigate}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), PHONE_TARGET)}
          >
            {t('actionOpenInbox')}
          </Link>
        </div>
      ) : !card.canExecute || card.roleRestricted ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-xs text-muted-foreground">{t('actionRoleRestricted')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => onDismiss(card.id)}
          >
            {t('actionDismiss')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {card.kind === 'prepare_supplier_payment' && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={requestSupplierPayment.isPending}
              onClick={() => requestSupplierPayment.mutate()}
              data-testid="ly-action-confirm-supplier-payment"
            >
              {t('actionCta.prepare_supplier_payment')}
            </Button>
          )}
          {card.kind === 'draft_payment_reminder' && (
            <Link
              to="/o/$slug/payment-reminders"
              params={{ slug }}
              onClick={() => {
                onConfirmed(card.id);
                onNavigate?.();
              }}
              className={cn(buttonVariants({ size: 'sm' }), PHONE_TARGET)}
              data-testid="ly-action-open-payment-reminder"
            >
              {t('actionCta.draft_payment_reminder')}
            </Link>
          )}
          {card.kind === 'draft_journal_voucher' && (
            <Link
              to="/o/$slug/journal"
              params={{ slug }}
              onClick={() => {
                onConfirmed(card.id);
                onNavigate?.();
              }}
              className={cn(buttonVariants({ size: 'sm' }), PHONE_TARGET)}
              data-testid="ly-action-open-journal-voucher"
            >
              {t('actionCta.draft_journal_voucher')}
            </Link>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => onDismiss(card.id)}
            data-testid="ly-action-dismiss"
          >
            {t('actionDismiss')}
          </Button>
        </div>
      )}
    </ProposalSurface>
  );
}
