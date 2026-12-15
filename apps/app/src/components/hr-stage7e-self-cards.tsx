// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7E (#5382): Staff payslip confirmation/dispute bar and policy/handbook read-acknowledgement card on /hr/my.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrPayslipReceiptStatus,
  HrSelfPayslipReceiptView,
  HrSelfPolicyAcknowledgementView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Empty, ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export function receiptStatusVariant(status: HrPayslipReceiptStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'confirmed') return 'default';
  if (status === 'disputed') return 'destructive';
  if (status === 'viewed') return 'secondary';
  return 'outline';
}

export function HrSelfPayslipReceiptBar({ receipt }: { receipt: HrSelfPayslipReceiptView }) {
  const t = useTranslations('hrMy');
  const f = useFormat();
  const [disputing, setDisputing] = useState(false);
  const [reason, setReason] = useState('');
  const markedViewedRef = useRef<string | null>(null);

  const invalidatePayslipsAndHub = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.payslips.key() }),
      ...(typeof orpc.hr?.self?.hub?.key === 'function'
        ? [queryClient.invalidateQueries({ queryKey: orpc.hr.self.hub.key() })]
        : []),
    ]);

  const viewMut = useMutation({
    mutationFn: (receiptId: string) => client.hr.self.payslips.markViewed({ receiptId }),
    onSuccess: async () => {
      await invalidatePayslipsAndHub();
    },
  });

  const confirmMut = useMutation({
    mutationFn: () => client.hr.self.payslips.confirm({ receiptId: receipt.id }),
    onSuccess: async () => {
      await invalidatePayslipsAndHub();
    },
  });

  const disputeMut = useMutation({
    mutationFn: () => client.hr.self.payslips.dispute({ receiptId: receipt.id, reason: reason.trim() }),
    onSuccess: async () => {
      setDisputing(false);
      setReason('');
      await invalidatePayslipsAndHub();
    },
  });

  useEffect(() => {
    if (receipt.status === 'published' && markedViewedRef.current !== receipt.id) {
      markedViewedRef.current = receipt.id;
      viewMut.mutate(receipt.id);
    }
  }, [receipt.id, receipt.status]);

  const canAct = receipt.status === 'published' || receipt.status === 'viewed';

  return (
    <div className="mt-4 space-y-2 rounded-md border p-3 text-sm print:hidden" data-testid="hr-my-payslip-receipt-bar">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant={receiptStatusVariant(receipt.status)} data-testid="hr-my-payslip-receipt-status">
          {t(`payslips.receiptStatus.${receipt.status}`)}
        </Badge>
        {canAct && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={confirmMut.isPending}
              disabled={confirmMut.isPending || disputeMut.isPending}
              onClick={() => confirmMut.mutate()}
              data-testid="hr-my-payslip-confirm"
            >
              {t('payslips.confirmBtn')}
            </Button>
            {!disputing && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setDisputing(true)}
                data-testid="hr-my-payslip-dispute-toggle"
              >
                {t('payslips.disputeToggleBtn')}
              </Button>
            )}
          </div>
        )}
      </div>

      {confirmMut.error && <ErrorText>{errorMessage(confirmMut.error)}</ErrorText>}
      {disputeMut.error && <ErrorText>{errorMessage(disputeMut.error)}</ErrorText>}

      {disputing && canAct && (
        <div className="space-y-2 border-t pt-2" data-testid="hr-my-payslip-dispute-form">
          <p className="text-xs text-muted-foreground">{t('payslips.disputeHint')}</p>
          <div className="space-y-1">
            <Label htmlFor={`hr-my-dispute-${receipt.id}`}>{t('payslips.disputeLabel')}</Label>
            <Input
              id={`hr-my-dispute-${receipt.id}`}
              className="max-md:min-h-11"
              maxLength={1000}
              placeholder={t('payslips.disputePlaceholder')}
              value={reason}
              onChange={(ev) => setReason(ev.target.value)}
              data-testid="hr-my-payslip-dispute-reason"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={disputeMut.isPending}
              disabled={reason.trim().length === 0 || disputeMut.isPending}
              onClick={() => disputeMut.mutate()}
              data-testid="hr-my-payslip-dispute-submit"
            >
              {t('payslips.disputeSubmitBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => {
                setDisputing(false);
                setReason('');
              }}
            >
              {t('payslips.disputeCancelBtn')}
            </Button>
          </div>
        </div>
      )}

      {receipt.status === 'confirmed' && receipt.confirmedAt && !receipt.resolutionNote && (
        <p className="text-xs text-muted-foreground" data-testid="hr-my-payslip-confirmed-at">
          {t('payslips.confirmedAtLabel', { at: f.dateTime(receipt.confirmedAt) })}
        </p>
      )}
      {receipt.status === 'disputed' && receipt.disputedAt && (
        <p className="text-xs text-foreground" data-testid="hr-my-payslip-disputed-at">
          {t('payslips.disputedAtLabel', {
            at: f.dateTime(receipt.disputedAt),
            reason: receipt.disputeReason ?? '',
          })}
        </p>
      )}
      {receipt.resolvedAt && receipt.resolutionNote && (
        <p className="text-xs text-muted-foreground" data-testid="hr-my-payslip-resolved-at">
          {t('payslips.resolvedAtLabel', {
            at: f.dateTime(receipt.resolvedAt),
            note: receipt.resolutionNote,
          })}
        </p>
      )}
    </div>
  );
}

export function HrSelfPoliciesCard() {
  const t = useTranslations('hrMy');
  const f = useFormat();

  const policiesQ = useQuery({
    ...orpc.hr.self.policies.list.queryOptions({ input: { limit: 100 } }),
    ...ONCE,
    gcTime: 0,
  });

  const ackMut = useMutation({
    mutationFn: (acknowledgementId: string) => client.hr.self.policies.acknowledge({ acknowledgementId }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.self.policies.key() }),
        ...(typeof orpc.hr?.self?.hub?.key === 'function'
          ? [queryClient.invalidateQueries({ queryKey: orpc.hr.self.hub.key() })]
          : []),
      ]);
    },
  });

  const policies: readonly HrSelfPolicyAcknowledgementView[] = policiesQ.data ?? [];

  return (
    <Card className="mb-6 block space-y-3 p-4" data-testid="hr-my-policies">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('policies.title')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">{t('policies.subtitle')}</p>
      </div>

      {ackMut.error && <ErrorText>{errorMessage(ackMut.error)}</ErrorText>}

      {policiesQ.isPending ? (
        <TableSkeleton columns={2} rows={2} />
      ) : policiesQ.error ? (
        <ErrorText>{errorMessage(policiesQ.error)}</ErrorText>
      ) : policies.length === 0 ? (
        <Empty title={t('policies.empty')} />
      ) : (
        <ul className="space-y-3">
          {policies.map((p) => (
            <li key={p.id} className="space-y-2 rounded-md border p-3 text-sm" data-testid="hr-my-policy-row">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{p.policyTitle}</span>
                  <Badge variant="outline">{t('policies.versionBadge', { version: p.policyVersion })}</Badge>
                  <Badge variant={p.status === 'acknowledged' ? 'default' : 'secondary'} data-testid="hr-my-policy-status">
                    {t(`policies.statuses.${p.status}`)}
                  </Badge>
                </div>
                {p.status === 'pending' && (
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={ackMut.isPending && ackMut.variables === p.id}
                    disabled={ackMut.isPending}
                    onClick={() => ackMut.mutate(p.id)}
                    data-testid="hr-my-policy-ack-btn"
                  >
                    {t('policies.ackBtn')}
                  </Button>
                )}
              </div>

              {p.noteBody ? (
                <div className="whitespace-pre-wrap rounded bg-muted/40 p-2.5 text-xs text-foreground" data-testid="hr-my-policy-body">
                  {p.noteBody}
                </div>
              ) : p.noteId ? (
                <p className="text-xs text-muted-foreground">{t('policies.noteUnavailable')}</p>
              ) : null}

              {p.status === 'acknowledged' && p.acknowledgedAt && (
                <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-my-policy-acked-at">
                  {t('policies.ackedAtLabel', { at: f.dateTime(p.acknowledgedAt) })}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
