// SPDX-License-Identifier: AGPL-3.0-only
// Sales Order VietQR, public tracking/payment link (/-/order#<token>), human paid confirmation,
// and Dy payment reminder draft panel (#12303, Wave E1).
// - Zero setup & 100% AI-off parity: works immediately for any confirmed order with or without Finance/Tingee/AI.
// - Never adds coworker chat drawers or "Hỏi Dy" buttons; Dy drafts strictly on user click inside ProposalSurface.
// - Payment confirmation is strictly human-only and never auto-posts to the Finance ledger.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isSafeHttpsUrl,
  type OrderLinkCreated,
  type OrderPaymentReminderDraft,
  type SalesOrderStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDateTime, formatMoney } from '../lib/format.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ProposalSurface } from './proposal-surface.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from './quote-send.tsx';
import { financeModuleInstalled } from './quote-sign-handoff.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

function fullOrderUrl(path: string): string {
  if (typeof window === 'undefined') return path;
  return `${window.location.origin}${path}`;
}

export function OrderPaymentPanel({
  orderId,
  orderNumber,
  orderStatus,
  version,
  canEdit,
  conversationId,
}: {
  orderId: string;
  orderNumber: string;
  orderStatus: SalesOrderStatus;
  version: number;
  canEdit: boolean;
  conversationId?: string | null;
}) {
  const t = useTranslations('quotes.orders.paymentLink');
  const tPay = useTranslations('quotes.payment');
  const { locale } = useLocaleSetting();
  const withFinance = financeModuleInstalled();

  const infoQuery = useQuery({
    ...orpc.crm.salesOrders.paymentInfo.queryOptions({ input: { orderId } }),
  });

  const [freshLink, setFreshLink] = useState<OrderLinkCreated | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [reminderDraft, setReminderDraft] = useState<OrderPaymentReminderDraft | null>(null);
  const [confirmManualOpen, setConfirmManualOpen] = useState(false);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
  };

  const ensureLink = async (rotate = false): Promise<OrderLinkCreated> => {
    if (!rotate && freshLink && infoQuery.data?.links.some((l) => l.id === freshLink.linkId && l.active)) {
      return freshLink;
    }
    const created = await client.crm.salesOrders.createLink({ orderId, ...(rotate ? { rotate: true } : {}) });
    setFreshLink(created);
    refresh();
    return created;
  };

  const copyLinkMutation = useMutation({
    mutationFn: async (rotate: boolean) => {
      const created = await ensureLink(rotate);
      const url = fullOrderUrl(created.path);
      const copied = await copyTextToClipboard(url);
      return { url, copied, rotated: rotate };
    },
    onSuccess: ({ copied, rotated }) => {
      if (rotated) {
        setReminderDraft(null);
        setStatusNote(copied ? t('rotatedAndCopied') : t('rotatedCopyFailed'));
      } else {
        setStatusNote(copied ? t('copiedLink') : t('copyFailed'));
      }
    },
  });

  const revokeLinkMutation = useMutation({
    mutationFn: (linkId: string) => client.crm.salesOrders.revokeLink({ linkId }),
    onSuccess: (_res, linkId) => {
      if (freshLink?.linkId === linkId) setFreshLink(null);
      setReminderDraft(null);
      setStatusNote(t('linkRevoked'));
      refresh();
    },
  });

  const reminderMutation = useMutation({
    mutationFn: async () => {
      const created = await ensureLink(false);
      const publicUrl = fullOrderUrl(created.path);
      const draft = await client.crm.salesOrders.draftPaymentReminder({
        orderId,
        locale: locale === 'en' ? 'en' : 'vi',
        publicUrl,
      });
      if (conversationId) {
        window.dispatchEvent(
          new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, {
            detail: { conversationId, text: draft.message },
          }),
        );
      }
      return draft;
    },
    onSuccess: (draft) => {
      setReminderDraft(draft);
      setStatusNote(conversationId ? t('insertedIntoReply') : t('reminderDraftReady'));
    },
  });

  const syncMutation = useMutation({
    mutationFn: () => client.crm.salesOrders.syncPaymentMatches({ orderId }),
    onSuccess: (res) => {
      setStatusNote(res.proposed > 0 ? tPay('syncProposed') : tPay('syncNone'));
      refresh();
    },
  });

  const confirmPaidMutation = useMutation({
    mutationFn: (mode: 'confirm_proposal' | 'manual') =>
      client.crm.salesOrders.confirmPayment({ orderId, version: infoQuery.data?.version ?? version, mode }),
    onSuccess: () => {
      setConfirmManualOpen(false);
      setStatusNote(t('paidConfirmed'));
      refresh();
    },
  });

  const dismissProposalMutation = useMutation({
    mutationFn: () =>
      client.crm.salesOrders.dismissPaymentProposal({ orderId, version: infoQuery.data?.version ?? version }),
    onSuccess: () => {
      setStatusNote(t('proposalDismissed'));
      refresh();
    },
  });

  const info = infoQuery.data;
  const linkedQuoteSettled =
    info?.linkedQuotePaymentStatus === 'paid' || info?.linkedQuotePaymentStatus === 'proposed';
  const activeLinks = (info?.links ?? []).filter((l) => l.active);
  const vietQr = info?.vietQr ?? null;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const pc = info?.paymentCollection ?? null;
  const pcQrSvg = pc && pc.status === 'pending' && pc.qrData ? safeQrSvgPath(pc.qrData, 2) : null;
  const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
  const currency = info?.currency ?? 'VND';
  const activeStatus = info?.status ?? orderStatus;
  const confirmed = activeStatus === 'confirmed' || activeStatus === 'pending_confirmation';
  const canConfirmPaid = activeStatus === 'confirmed';
  const isZeroTotal = info !== undefined && !/[1-9]/.test(info.total);

  return (
    <section
      className="w-full space-y-3 rounded-lg border border-border bg-muted/20 p-3.5 text-xs"
      aria-label={t('panelTitle', { number: orderNumber })}
      data-testid="order-payment-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <h4 className="text-sm font-medium text-foreground">{t('heading')}</h4>
          {info && (!isZeroTotal || info.paymentStatus !== 'unpaid') && (
            <Badge
              variant={
                info.paymentStatus === 'paid'
                  ? 'success'
                  : info.paymentStatus === 'proposed'
                    ? 'warning'
                    : 'outline'
              }
              data-testid="order-payment-status-badge"
            >
              {info.paymentStatus === 'paid'
                ? tPay('paidBadge')
                : info.paymentStatus === 'proposed'
                  ? tPay('proposedBadge')
                  : t('unpaidBadge')}
            </Badge>
          )}
        </div>
        {info?.paymentCode && (
          <span className="font-mono text-xs text-muted-foreground" data-testid="order-payment-code">
            {tPay('transferCode', { code: info.paymentCode })}
          </span>
        )}
      </div>

      {infoQuery.isPending && (
        <div className="py-2">
          <RowsSkeleton rows={2} />
        </div>
      )}
      {infoQuery.error && <ErrorText>{errorMessage(infoQuery.error)}</ErrorText>}

      {statusNote && (
        <p role="status" aria-live="polite" className="rounded border border-border bg-background px-2.5 py-1.5 text-xs text-foreground" data-testid="order-payment-status-note">
          {statusNote}
        </p>
      )}

      {/* Primary zero-setup link & reminder actions */}
      {confirmed && canEdit && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="default"
            className={PHONE_TARGET}
            loading={copyLinkMutation.isPending && copyLinkMutation.variables === false}
            disabled={copyLinkMutation.isPending || reminderMutation.isPending}
            onClick={() => copyLinkMutation.mutate(false)}
            data-testid="order-copy-link"
          >
            {t('copyLink')}
          </Button>
          {canConfirmPaid && !isZeroTotal && (!info || (info.paymentStatus === 'unpaid' && !linkedQuoteSettled && !info.hasPartialCollection)) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={reminderMutation.isPending}
              disabled={copyLinkMutation.isPending || reminderMutation.isPending}
              onClick={() => reminderMutation.mutate()}
              data-testid="order-draft-reminder"
            >
              {conversationId ? t('insertIntoReply') : t('draftReminder')}
            </Button>
          )}
          {activeLinks.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={copyLinkMutation.isPending && copyLinkMutation.variables === true}
              disabled={copyLinkMutation.isPending}
              onClick={() => copyLinkMutation.mutate(true)}
              data-testid="order-rotate-link"
            >
              {t('rotateLink')}
            </Button>
          )}
          {freshLink && (
            <a
              href={freshLink.path}
              target="_blank"
              rel="noopener noreferrer"
              className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} ${PHONE_TARGET}`}
              data-testid="order-open-public-link"
            >
              {t('previewPublic')}
            </a>
          )}
        </div>
      )}

      {copyLinkMutation.error && <ErrorText>{errorMessage(copyLinkMutation.error)}</ErrorText>}
      {reminderMutation.error && <ErrorText>{errorMessage(reminderMutation.error)}</ErrorText>}

      {/* Drafted payment reminder (Dy tainted or deterministic AI-off fallback) */}
      {reminderDraft && (
        <ProposalSurface proposed={reminderDraft.tainted} className="space-y-2 p-2.5" data-testid="order-reminder-draft">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {reminderDraft.ai === 'used' ? t('reminderAiUsed') : t('reminderAiFallback')}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={async () => {
                const ok = await copyTextToClipboard(reminderDraft.message);
                setStatusNote(ok ? t('copiedReminder') : t('copyFailed'));
              }}
              data-testid="order-copy-reminder"
            >
              {t('copyReminder')}
            </Button>
          </div>
          <p className="whitespace-pre-line rounded border border-border/70 bg-background p-2 text-xs text-foreground">
            {reminderDraft.message}
          </p>
        </ProposalSurface>
      )}

      {/* VietQR / Payment Collection preview */}
      {info && confirmed && !isZeroTotal && info.paymentStatus !== 'paid' && !linkedQuoteSettled && !info.hasPartialCollection && (
        <>
          {pc && pc.status === 'pending' && (pcQrSvg?.ok || pcPayUrl) ? (
            <div className="flex flex-wrap items-start gap-3 rounded-md border border-border bg-background p-3" data-testid="order-payment-collection-preview">
              {pcQrSvg && pcQrSvg.ok && (
                <div className="w-fit rounded border border-border bg-image-surface p-1.5 text-foreground dark:text-background">
                  <svg viewBox={pcQrSvg.viewBox} className="h-28 w-28" role="img" aria-label={t('qrAria')} shapeRendering="crispEdges">
                    <path d={pcQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
              )}
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t('collectionReady')}</p>
                {pc.bankCode && <p className="text-muted-foreground">{pc.bankCode}</p>}
                {pc.virtualAccountNumber && <p className="font-mono text-foreground">{pc.virtualAccountNumber}</p>}
                {pcPayUrl && (
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center text-link underline ${PHONE_TARGET}`}
                  >
                    {t('openPayLink')}
                  </a>
                )}
              </div>
            </div>
          ) : vietQr && vietQr.status === 'pending' && vietQrSvg && vietQrSvg.ok ? (
            <div className="flex flex-wrap items-start gap-3 rounded-md border border-border bg-background p-3" data-testid="order-payment-vietqr-preview">
              <div className="w-fit rounded border border-border bg-image-surface p-1.5 text-foreground dark:text-background">
                <svg viewBox={vietQrSvg.viewBox} className="h-28 w-28" role="img" aria-label={t('qrAria')} shapeRendering="crispEdges">
                  <path d={vietQrSvg.d} fill="currentColor" />
                </svg>
              </div>
              <div className="space-y-1">
                <p className="font-medium text-foreground">{t('vietQrReady')}</p>
                {vietQr.bankCode && (
                  <p className="text-muted-foreground">
                    {vietQr.bankCode} · <span className="font-mono text-foreground">{vietQr.accountNumber}</span>
                  </p>
                )}
                <p className="font-mono text-foreground">{vietQr.transferCode}</p>
                <p className="text-muted-foreground">{formatMoney(vietQr.amount, locale, currency)}</p>
              </div>
            </div>
          ) : info.bankNote ? (
            <div className="rounded-md border border-border bg-background p-2.5 text-xs text-muted-foreground whitespace-pre-line">
              {info.bankNote}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('noBankConfigured')}</p>
          )}
        </>
      )}

      {info && confirmed && info.paymentStatus === 'unpaid' && linkedQuoteSettled && (
        <div
          className="rounded-md border border-border bg-background p-3 text-xs text-muted-foreground"
          data-testid="order-linked-quote-settled-note"
        >
          {t('linkedQuoteSettledNote')}
        </div>
      )}

      {/* Human-only payment match proposal / manual confirmation */}
      {info && confirmed && info.paymentStatus === 'proposed' && (
        <div className="space-y-2 rounded-md border border-border bg-background p-3" data-testid="order-payment-proposal">
          <p className="font-medium text-foreground">{tPay('proposalTitle')}</p>
          <p className="text-muted-foreground">
            {t('proposalHint', {
              amount: formatMoney(info.paymentProposedAmount ?? info.total, locale, currency),
              code: info.paymentCode ?? '',
              source: info.paymentProposedSource === 'payment_collection' ? tPay('sourceCollection') : tPay('sourceBankFeed'),
            })}
          </p>
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              {canConfirmPaid && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className={PHONE_TARGET}
                  loading={confirmPaidMutation.isPending}
                  onClick={() => confirmPaidMutation.mutate('confirm_proposal')}
                  data-testid="order-confirm-paid-proposal"
                >
                  {tPay('confirmPaidButton')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={dismissProposalMutation.isPending}
                onClick={() => dismissProposalMutation.mutate()}
                data-testid="order-dismiss-paid-proposal"
              >
                {tPay('dismissProposalButton')}
              </Button>
            </div>
          )}
        </div>
      )}

      {info && confirmed && !isZeroTotal && info.paymentStatus === 'unpaid' && canEdit && (
        <div className="space-y-2 border-t border-border/70 pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {withFinance && info.paymentCode && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={syncMutation.isPending}
                onClick={() => syncMutation.mutate()}
                data-testid="order-check-bank-match"
              >
                {tPay('checkBankMatch')}
              </Button>
            )}
            {canConfirmPaid &&
              (!confirmManualOpen ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => setConfirmManualOpen(true)}
                  data-testid="order-mark-manual-paid-open"
                >
                  {tPay('markManualPaid')}
                </Button>
              ) : (
                <div className="w-full space-y-2 rounded-md border border-border bg-background p-2.5">
                  <p className="font-medium text-foreground">{t('manualConfirmTitle')}</p>
                  <p className="text-muted-foreground">
                    {t('manualConfirmHint', { total: formatMoney(info.amountDue ?? info.total, locale, currency) })}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      className={PHONE_TARGET}
                      loading={confirmPaidMutation.isPending}
                      onClick={() => confirmPaidMutation.mutate('manual')}
                      data-testid="order-mark-manual-paid-confirm"
                    >
                      {tPay('confirmPaidButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setConfirmManualOpen(false)}
                    >
                      {t('cancel')}
                    </Button>
                  </div>
                </div>
              ))}
          </div>
        </div>
      )}

      {info && info.paymentStatus === 'paid' && info.paymentPaidAt && (
        <p className="text-xs text-muted-foreground" data-testid="order-paid-at">
          {t('paidAt', { date: formatDateTime(info.paymentPaidAt, locale) })}
        </p>
      )}

      {syncMutation.error && <ErrorText>{errorMessage(syncMutation.error)}</ErrorText>}
      {confirmPaidMutation.error && <ErrorText>{errorMessage(confirmPaidMutation.error)}</ErrorText>}
      {dismissProposalMutation.error && <ErrorText>{errorMessage(dismissProposalMutation.error)}</ErrorText>}
      {revokeLinkMutation.error && <ErrorText>{errorMessage(revokeLinkMutation.error)}</ErrorText>}

      {/* Active links management */}
      {activeLinks.length > 0 && (
        <div className="space-y-1.5 border-t border-border/70 pt-2.5" data-testid="order-active-links">
          <p className="font-medium text-foreground">{t('activeLinksTitle', { count: String(activeLinks.length) })}</p>
          <ul className="space-y-1">
            {activeLinks.map((link) => (
              <li
                key={link.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-background px-2.5 py-1.5"
              >
                <span className="text-muted-foreground">
                  {t('linkMeta', {
                    views: String(link.views),
                    expires: formatDateTime(link.expiresAt, locale),
                  })}
                </span>
                {canEdit && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    loading={revokeLinkMutation.isPending && revokeLinkMutation.variables === link.id}
                    onClick={() => revokeLinkMutation.mutate(link.id)}
                    data-testid="order-revoke-link"
                  >
                    {t('revokeLink')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
