// SPDX-License-Identifier: AGPL-3.0-only
// Internal Booking Deposit VietQR, human-only confirmation, deterministic bank-feed/Tingee match sync,
// email reminder trigger, and Dy reminder draft panel (#12388, Wave F2).
// - Zero setup & 100% AI-off parity: works with or without Finance/Tingee/AI.
// - Strictly human-only payment confirmation; never auto-posts to the Finance ledger.
// - Never adds coworker chat drawers or "Hỏi Dy" buttons; Dy drafts strictly on user click inside ProposalSurface.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isSafeHttpsUrl,
  type BookingDepositReminderDraft,
  type BookingItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDateTime, formatMoney } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ProposalSurface } from './proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

function financeInstalled(): boolean {
  try {
    return installedModules().includes('finance');
  } catch {
    return false;
  }
}

export function BookingDepositPanel({
  booking,
  canEdit,
}: {
  booking: BookingItem;
  canEdit: boolean;
}) {
  const t = useTranslations('bookings');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const withFinance = financeInstalled();

  const infoQuery = useQuery({
    ...orpc.crm.bookings.depositInfo.queryOptions({ input: { bookingId: booking.id } }),
  });

  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [reminderDraft, setReminderDraft] = useState<BookingDepositReminderDraft | null>(null);
  const [confirmManualOpen, setConfirmManualOpen] = useState(false);
  const [remindDialogOpen, setRemindDialogOpen] = useState(false);
  const [remindNote, setRemindNote] = useState('');

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.depositInfo.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.today.key() });
  };

  const syncMutation = useMutation({
    mutationFn: () => client.crm.bookings.syncDepositMatches({ bookingId: booking.id }),
    onSuccess: (res) => {
      if (res.truncated) {
        setStatusNote(t('deposit.syncTruncated'));
      } else if ((res.lateReceived ?? 0) > 0) {
        setStatusNote(t('deposit.syncLateReceived'));
      } else if (res.needsReviewBookingIds?.includes(booking.id)) {
        setStatusNote(t('deposit.syncNeedsReview'));
      } else {
        setStatusNote(res.proposed > 0 ? t('deposit.syncProposed') : t('deposit.syncNone'));
      }
      refresh();
    },
  });

  const confirmMutation = useMutation({
    mutationFn: (mode: 'confirm_proposal' | 'manual') =>
      client.crm.bookings.confirmDeposit({ bookingId: booking.id, mode }),
    onSuccess: () => {
      setConfirmManualOpen(false);
      setStatusNote(t('deposit.paidConfirmed'));
      refresh();
    },
  });

  const dismissMutation = useMutation({
    mutationFn: () => client.crm.bookings.dismissDepositProposal({ bookingId: booking.id }),
    onSuccess: () => {
      setStatusNote(t('deposit.proposalDismissed'));
      refresh();
    },
  });

  const resolveLateMutation = useMutation({
    mutationFn: ({ action, mode = 'matched' }: { action: 'rebook' | 'mark_refund'; mode?: 'matched' | 'manual' }) =>
      client.crm.bookings.resolveLateDeposit({ bookingId: booking.id, action, mode }),
    onSuccess: (_res, { action }) => {
      setStatusNote(action === 'rebook' ? t('deposit.lateRebooked') : t('deposit.lateRefundMarked'));
      refresh();
    },
  });

  const cancelForRefundMutation = useMutation({
    mutationFn: () => client.crm.bookings.cancelDepositForRefund({ bookingId: booking.id }),
    onSuccess: () => {
      setStatusNote(t('deposit.cancelAndRefundDone'));
      refresh();
    },
  });

  const sendReminderMutation = useMutation({
    mutationFn: () =>
      client.crm.bookings.sendDepositReminder({
        bookingId: booking.id,
        ...(remindNote.trim() ? { note: remindNote.trim() } : {}),
      }),
    onSuccess: () => {
      setRemindDialogOpen(false);
      setRemindNote('');
      setStatusNote(t('deposit.reminderSent'));
      refresh();
    },
  });

  const draftReminderMutation = useMutation({
    mutationFn: () =>
      client.crm.bookings.draftDepositReminder({
        bookingId: booking.id,
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (draft) => {
      setReminderDraft(draft);
      setStatusNote(t('deposit.draftReady'));
    },
  });

  const info = infoQuery.data;
  const depositStatus = info?.depositStatus ?? booking.deposit?.status ?? 'none';
  if (depositStatus === 'none') return null;

  const bookingStatus = info?.bookingStatus ?? booking.status;
  const amount = info?.amount ?? booking.deposit?.amount ?? null;
  const currency = info?.currency ?? booking.deposit?.currency ?? 'VND';
  const paymentCode = info?.paymentCode ?? booking.deposit?.paymentCode ?? null;
  const expiresAt = info?.expiresAt ?? booking.deposit?.expiresAt ?? null;
  const paidAt = info?.paidAt ?? booking.deposit?.paidAt ?? null;
  const refundMarkedAt = info?.refundMarkedAt ?? booking.deposit?.refundMarkedAt ?? null;
  const remindedAt = info?.remindedAt ?? booking.deposit?.remindedAt ?? null;
  const isAwaiting = bookingStatus === 'awaiting_deposit';
  const isPending = isAwaiting && depositStatus === 'pending';
  const isProposed = isAwaiting && depositStatus === 'proposed';
  const isPaid = depositStatus === 'paid';
  const isLateReceived = depositStatus === 'late_received';
  const isRefundMarked = depositStatus === 'refund_marked';
  const isExpired = depositStatus === 'expired' || (bookingStatus === 'deposit_expired' && !isLateReceived && !isRefundMarked);
  const hasPartialCollection = info?.hasPartialCollection === true;
  const allReviewCredits = info?.reviewCredits ?? (info?.reviewCredit ? [info.reviewCredit] : []);
  const manualSettlementCredits = allReviewCredits.filter((c) => c.reason === 'manual_settlement_candidate');
  const reviewCredits = allReviewCredits.filter((c) => c.reason !== 'manual_settlement_candidate');
  const reviewCredit = reviewCredits[0] ?? null;
  const refundCredits = info?.refundCredits ?? null;

  const pc = info?.paymentCollection ?? null;
  const pcQrSvg = pc && pc.status === 'pending' && pc.qrData ? safeQrSvgPath(pc.qrData, 2) : null;
  const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
  const vietQr = info?.vietQr ?? null;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const canShowPayPreview = isPending && !hasPartialCollection && !reviewCredit;
  const canSendEmailReminder = canEdit && isPending && remindedAt === null && booking.visitor.email !== null;

  const badgeVariant = isPaid
    ? 'success'
    : isProposed || isPending || isLateReceived
      ? 'warning'
      : 'outline';

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5 text-xs"
      aria-label={t('deposit.heading')}
      data-testid="booking-deposit-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="text-xs font-semibold text-foreground">{t('deposit.heading')}</h3>
          <Badge variant={badgeVariant} data-testid="booking-deposit-status-badge">
            {t(`deposit.status.${depositStatus}`)}
          </Badge>
        </div>
        {amount && (
          <span className="font-semibold tabular-nums text-foreground" data-testid="booking-deposit-amount">
            {formatMoney(amount, locale, currency)}
          </span>
        )}
      </div>

      {paymentCode && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted-foreground" data-testid="booking-deposit-code">
            {t('deposit.transferCode', { code: paymentCode })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            onClick={async () => {
              const ok = await copyTextToClipboard(paymentCode);
              setStatusNote(ok ? t('deposit.copiedCode') : t('deposit.copyFailed'));
            }}
            data-testid="booking-deposit-copy-code"
          >
            {t('deposit.copyCode')}
          </Button>
        </div>
      )}

      {expiresAt && isAwaiting && (
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="booking-deposit-expires">
          {t('deposit.expiresAt', { date: formatDateTime(expiresAt, locale) })}
        </p>
      )}

      {infoQuery.isPending && (
        <div className="py-1">
          <RowsSkeleton rows={2} />
        </div>
      )}
      {infoQuery.error && <ErrorText>{errorMessage(infoQuery.error)}</ErrorText>}

      {statusNote && (
        <p
          role="status"
          aria-live="polite"
          className="rounded border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          data-testid="booking-deposit-status-note"
        >
          {statusNote}
        </p>
      )}

      {/* VietQR / Tingee preview while pending and not partially settled */}
      {info && canShowPayPreview && (
        <>
          {pc && pc.status === 'pending' && (pcQrSvg?.ok || pcPayUrl) ? (
            <div className="flex flex-wrap items-start gap-3 rounded-md border border-border bg-background p-2.5" data-testid="booking-deposit-collection-preview">
              {pcQrSvg && pcQrSvg.ok && (
                <div className="w-fit rounded border border-border bg-image-surface p-1.5 text-foreground dark:text-background">
                  <svg viewBox={pcQrSvg.viewBox} className="h-24 w-24" role="img" aria-label={t('deposit.qrAria')} shapeRendering="crispEdges">
                    <path d={pcQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
              )}
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t('deposit.collectionReady')}</p>
                {pc.bankCode && <p className="text-muted-foreground">{pc.bankCode}</p>}
                {pc.virtualAccountNumber && <p className="font-mono text-foreground">{pc.virtualAccountNumber}</p>}
                {pcPayUrl && (
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center text-link underline ${PHONE_TARGET}`}
                  >
                    {t('deposit.openPayLink')}
                  </a>
                )}
              </div>
            </div>
          ) : vietQr && vietQr.status === 'pending' && vietQrSvg && vietQrSvg.ok ? (
            <div className="flex flex-wrap items-start gap-3 rounded-md border border-border bg-background p-2.5" data-testid="booking-deposit-vietqr-preview">
              <div className="w-fit rounded border border-border bg-image-surface p-1.5 text-foreground dark:text-background">
                <svg viewBox={vietQrSvg.viewBox} className="h-24 w-24" role="img" aria-label={t('deposit.qrAria')} shapeRendering="crispEdges">
                  <path d={vietQrSvg.d} fill="currentColor" />
                </svg>
              </div>
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t('deposit.vietQrReady')}</p>
                {vietQr.bankCode && (
                  <p className="text-muted-foreground">
                    {vietQr.bankCode} · <span className="font-mono text-foreground">{vietQr.accountNumber}</span>
                  </p>
                )}
                <p className="font-mono text-foreground">{vietQr.transferCode}</p>
              </div>
            </div>
          ) : info.bankNote ? (
            <div className="whitespace-pre-line rounded-md border border-border bg-background p-2.5 text-xs text-muted-foreground">
              {info.bankNote}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('deposit.noBankConfigured')}</p>
          )}
        </>
      )}

      {manualSettlementCredits.length > 0 && isPaid && (
        <div className="space-y-1 rounded-md border border-border bg-background p-2.5 text-xs" data-testid="booking-deposit-manual-settlement-note">
          <p className="font-medium text-foreground">{t('deposit.manualSettlementTitle')}</p>
          <p className="text-muted-foreground tabular-nums">
            {t('deposit.manualSettlementHint', {
              amount: formatMoney(manualSettlementCredits[0]!.amount, locale, currency),
              code: paymentCode ?? '',
            })}
          </p>
        </div>
      )}

      {(reviewCredits.length > 0 || (isPending && hasPartialCollection)) && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3 text-xs" data-testid="booking-deposit-partial-note">
          <p className="font-medium text-foreground">
            {isPaid || isProposed || isLateReceived || isRefundMarked ? t('deposit.reviewDuplicateTitle') : t('deposit.reviewCreditTitle')}
          </p>
          {reviewCredits.length > 0 ? (
            <ul className="space-y-1 text-muted-foreground">
              {reviewCredits.map((credit) => (
                <li key={`${credit.source}:${credit.refId}`} className="tabular-nums">
                  {t('deposit.reviewCreditHint', {
                    amount: formatMoney(credit.amount, locale, currency),
                    code: paymentCode ?? '',
                  })}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{t('deposit.partialCollectionNote')}</p>
          )}
          {canEdit && !isPaid && !isRefundMarked && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={cancelForRefundMutation.isPending}
              onClick={() => cancelForRefundMutation.mutate()}
              data-testid="booking-deposit-cancel-for-refund"
            >
              {isAwaiting ? t('deposit.cancelAndRefundButton') : t('deposit.markRefundButton')}
            </Button>
          )}
        </div>
      )}

      {/* Staged bank-feed / Tingee match proposal awaiting strictly human confirmation */}
      {info && isProposed && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3" data-testid="booking-deposit-proposal">
          <p className="font-medium text-foreground">{t('deposit.proposalTitle')}</p>
          <p className="text-muted-foreground">
            {t('deposit.proposalHint', {
              amount: formatMoney(info.proposedAmount ?? amount ?? '0', locale, currency),
              code: paymentCode ?? '',
              source: info.proposedSource === 'payment_collection' ? t('deposit.sourceCollection') : t('deposit.sourceBankFeed'),
            })}
          </p>
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                loading={confirmMutation.isPending}
                onClick={() => confirmMutation.mutate('confirm_proposal')}
                data-testid="booking-deposit-confirm-proposal"
              >
                {t('deposit.confirmPaidButton')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={dismissMutation.isPending}
                onClick={() => dismissMutation.mutate()}
                data-testid="booking-deposit-dismiss-proposal"
              >
                {t('deposit.dismissProposalButton')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Pending deposit actions: Sync bank/Tingee, Manual confirm, Email reminder, Dy reminder draft */}
      {isPending && canEdit && (
        <div className="space-y-2 border-t border-border/70 pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {withFinance && paymentCode && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={syncMutation.isPending}
                onClick={() => syncMutation.mutate()}
                data-testid="booking-deposit-sync-matches"
              >
                {t('deposit.checkBankMatch')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="default"
              className={PHONE_TARGET}
              onClick={() => {
                confirmMutation.reset();
                setConfirmManualOpen(true);
              }}
              data-testid="booking-deposit-manual-confirm-open"
            >
              {t('deposit.markManualPaid')}
            </Button>
            {canSendEmailReminder && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  sendReminderMutation.reset();
                  setRemindNote('');
                  setRemindDialogOpen(true);
                }}
                data-testid="booking-deposit-send-reminder-open"
              >
                {t('deposit.sendReminderButton')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={draftReminderMutation.isPending}
              onClick={() => draftReminderMutation.mutate()}
              data-testid="booking-deposit-draft-reminder"
            >
              {t('deposit.draftReminderButton')}
            </Button>
          </div>
          {remindedAt && (
            <p className="text-xs text-muted-foreground" data-testid="booking-deposit-reminded-at">
              {t('deposit.remindedAt', { date: formatDateTime(remindedAt, locale) })}
            </p>
          )}
        </div>
      )}

      {/* Drafted deposit reminder (Dy tainted or deterministic AI-off fallback) */}
      {reminderDraft && (
        <ProposalSurface proposed={reminderDraft.tainted} className="space-y-2 p-2.5" data-testid="booking-deposit-reminder-draft">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {reminderDraft.ai === 'used' ? t('deposit.draftAiUsed') : t('deposit.draftAiFallback')}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={async () => {
                const ok = await copyTextToClipboard(reminderDraft.message);
                setStatusNote(ok ? t('deposit.copiedDraft') : t('deposit.copyFailed'));
              }}
              data-testid="booking-deposit-copy-draft"
            >
              {t('deposit.copyDraft')}
            </Button>
          </div>
          <p className="whitespace-pre-line rounded border border-border/70 bg-background p-2 text-xs text-foreground">
            {reminderDraft.message}
          </p>
        </ProposalSurface>
      )}

      {isPaid && paidAt && (
        <p className="text-xs text-muted-foreground" data-testid="booking-deposit-paid-at">
          {t('deposit.paidAt', { date: formatDateTime(paidAt, locale) })}
        </p>
      )}

      {/* Late payment received after hold expiry: human-only rebook (if free) or mark for refund */}
      {isLateReceived && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3" data-testid="booking-deposit-late-received">
          <p className="font-medium text-foreground">{t('deposit.lateReceivedTitle')}</p>
          <p className="text-muted-foreground">
            {t('deposit.lateReceivedHint', {
              amount: formatMoney(info?.proposedAmount ?? amount ?? '0', locale, currency),
              code: paymentCode ?? '',
              source: info?.proposedSource === 'payment_collection' ? t('deposit.sourceCollection') : t('deposit.sourceBankFeed'),
            })}
          </p>
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                loading={resolveLateMutation.isPending}
                onClick={() => resolveLateMutation.mutate({ action: 'rebook', mode: 'matched' })}
                data-testid="booking-deposit-late-rebook"
              >
                {t('deposit.rebookLateButton')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={resolveLateMutation.isPending}
                onClick={() => resolveLateMutation.mutate({ action: 'mark_refund', mode: 'matched' })}
                data-testid="booking-deposit-late-refund"
              >
                {t('deposit.markRefundButton')}
              </Button>
            </div>
          )}
        </div>
      )}

      {isRefundMarked && (
        <div className="space-y-1 text-xs text-muted-foreground" data-testid="booking-deposit-refund-marked">
          <p>{t('deposit.refundMarkedNote', { date: refundMarkedAt ? formatDateTime(refundMarkedAt, locale) : '' })}</p>
          {refundCredits && refundCredits.length > 0 && (
            <p className="tabular-nums">
              {t('deposit.refundCreditsList', {
                items: refundCredits.map((c) => formatMoney(c.amount, locale, currency)).join(', '),
              })}
            </p>
          )}
        </div>
      )}

      {(isExpired || (bookingStatus === 'cancelled' && depositStatus === 'pending')) && (
        <div className="space-y-2">
          {isExpired && (
            <p className="text-xs text-muted-foreground" data-testid="booking-deposit-expired-note">
              {t('deposit.expiredNote')}
            </p>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              {withFinance && paymentCode && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={syncMutation.isPending}
                  onClick={() => syncMutation.mutate()}
                  data-testid="booking-deposit-sync-expired"
                >
                  {t('deposit.checkBankMatch')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={resolveLateMutation.isPending}
                onClick={() => resolveLateMutation.mutate({ action: 'rebook', mode: 'manual' })}
                data-testid="booking-deposit-manual-late-rebook"
              >
                {t('deposit.manualLateRebookButton')}
              </Button>
              {reviewCredits.length === 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={resolveLateMutation.isPending}
                  onClick={() => resolveLateMutation.mutate({ action: 'mark_refund', mode: 'manual' })}
                  data-testid="booking-deposit-manual-late-refund"
                >
                  {t('deposit.manualLateRefundButton')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {syncMutation.error && <ErrorText>{errorMessage(syncMutation.error)}</ErrorText>}
      {confirmMutation.error && <ErrorText>{errorMessage(confirmMutation.error)}</ErrorText>}
      {dismissMutation.error && <ErrorText>{errorMessage(dismissMutation.error)}</ErrorText>}
      {resolveLateMutation.error && <ErrorText>{errorMessage(resolveLateMutation.error)}</ErrorText>}
      {cancelForRefundMutation.error && <ErrorText>{errorMessage(cancelForRefundMutation.error)}</ErrorText>}
      {draftReminderMutation.error && <ErrorText>{errorMessage(draftReminderMutation.error)}</ErrorText>}

      {/* Manual deposit paid confirmation dialog */}
      <Dialog open={confirmManualOpen} onOpenChange={(open) => !open && setConfirmManualOpen(false)}>
        <DialogContent closeLabel={tCommon('close')} data-testid="booking-deposit-manual-confirm-dialog">
          <DialogHeader>
            <DialogTitle>{t('deposit.manualConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('deposit.manualConfirmHint', {
                amount: formatMoney(amount ?? '0', locale, currency),
              })}
            </DialogDescription>
          </DialogHeader>
          {confirmMutation.error && <ErrorText>{errorMessage(confirmMutation.error)}</ErrorText>}
          <DialogFooter>
            <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setConfirmManualOpen(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              size="sm"
              variant="default"
              className={PHONE_TARGET}
              loading={confirmMutation.isPending}
              onClick={() => confirmMutation.mutate('manual')}
              data-testid="booking-deposit-manual-confirm-submit"
            >
              {t('deposit.confirmPaidButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send deposit reminder email dialog */}
      <Dialog open={remindDialogOpen} onOpenChange={(open) => !open && setRemindDialogOpen(false)}>
        <DialogContent closeLabel={tCommon('close')} data-testid="booking-deposit-remind-dialog">
          <DialogHeader>
            <DialogTitle>{t('deposit.sendReminderTitle')}</DialogTitle>
            <DialogDescription>
              {t('deposit.sendReminderDesc', { title: booking.eventType.title })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`deposit-remind-note-${booking.id}`}>{t('deposit.sendReminderNote')}</Label>
            <Textarea
              id={`deposit-remind-note-${booking.id}`}
              value={remindNote}
              onChange={(event) => setRemindNote(event.target.value)}
              maxLength={500}
              rows={3}
              placeholder={t('deposit.sendReminderNotePlaceholder')}
              data-testid="booking-deposit-remind-note"
            />
          </div>
          {sendReminderMutation.error && <ErrorText>{errorMessage(sendReminderMutation.error)}</ErrorText>}
          <DialogFooter>
            <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setRemindDialogOpen(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={sendReminderMutation.isPending}
              onClick={() => sendReminderMutation.mutate()}
              data-testid="booking-deposit-remind-submit"
            >
              {t('deposit.sendReminderSubmit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
