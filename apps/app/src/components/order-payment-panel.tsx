// SPDX-License-Identifier: AGPL-3.0-only
// Sales Order VietQR, public tracking/payment link (/-/order#<token>), human paid confirmation,
// and Dy payment reminder draft panel (#12303, Wave E1).
// - Zero setup & 100% AI-off parity: works immediately for any confirmed order with or without Finance/Tingee/AI.
// - Never adds coworker chat drawers or "Hỏi Dy" buttons; Dy drafts strictly on user click inside ProposalSurface.
// - Payment confirmation is strictly human-only and never auto-posts to the Finance ledger.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isSafeHttpsUrl,
  vietnamToday,
  type OrderLinkCreated,
  type OrderPaymentReminderDraft,
  type SalesOrderPaymentMilestone,
  type SalesOrderPaymentMilestoneInput,
  type SalesOrderStatus,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatDateTime, formatMoney } from '../lib/format.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { PaymentMilestoneEditor } from './payment-milestone-editor.tsx';
import { ProposalSurface } from './proposal-surface.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from './quote-send.tsx';
import { financeModuleInstalled } from './quote-sign-handoff.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

const REMINDER_STALE_ERROR_CODES = new Set([
  'ORDER_NOT_CONFIRMED',
  'ORDER_CANCELLED',
  'ORDER_ALREADY_PAID',
  'ORDER_PAYMENT_PROPOSED',
  'ORDER_PAYMENT_NOT_ALLOWED',
  'ORDER_NOTHING_DUE',
  'ORDER_MILESTONE_NOT_FOUND',
  'MILESTONE_ALREADY_SETTLED',
  'ORDER_MILESTONE_INVALID',
  'MILESTONE_PROPOSAL_PENDING',
]);

function sameMoney(a: string, b: string): boolean {
  if (a.trim() === '' || b.trim() === '') return false;
  try {
    return money(a).equals(money(b));
  } catch {
    return false;
  }
}

function fullOrderUrl(path: string): string {
  if (typeof window === 'undefined') return path;
  return `${window.location.origin}${path}`;
}

type ReminderDraftSnapshot = {
  orderId: string;
  loaded: boolean;
  paymentCode: string | null;
  codeAllocated: boolean;
  total: string | null;
  amountDue: string | null;
  hasMilestones: boolean;
  milestoneId: string | null;
  milestonePaymentCode: string | null;
  milestoneAmount: string | null;
};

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
  const tMs = useTranslations('quotes.orders.milestones');
  const { locale } = useLocaleSetting();
  const withFinance = financeModuleInstalled();

  const infoQuery = useQuery({
    ...orpc.crm.salesOrders.paymentInfo.queryOptions({ input: { orderId } }),
  });

  const [freshLink, setFreshLink] = useState<OrderLinkCreated | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [reminderDraftState, setReminderDraftState] = useState<{
    snapshot: ReminderDraftSnapshot;
    draft: OrderPaymentReminderDraft;
  } | null>(null);
  const [confirmManualOpen, setConfirmManualOpen] = useState(false);
  const [confirmMilestoneAction, setConfirmMilestoneAction] = useState<{
    milestoneId: string;
    kind: 'paid' | 'waive';
  } | null>(null);

  const reminderSeqRef = useRef(0);
  const activeOrderIdRef = useRef(orderId);
  const canDraftReminderRef = useRef(false);
  const isDraftEligibleRef = useRef<(draft: OrderPaymentReminderDraft, snapshot: ReminderDraftSnapshot) => boolean>(() => false);
  const captureSnapshotRef = useRef<(milestoneId?: string) => ReminderDraftSnapshot>((milestoneId) => ({
    orderId,
    loaded: false,
    paymentCode: null,
    codeAllocated: false,
    total: null,
    amountDue: null,
    hasMilestones: false,
    milestoneId: milestoneId ?? null,
    milestonePaymentCode: null,
    milestoneAmount: null,
  }));
  activeOrderIdRef.current = orderId;

  const clearReminderDraft = () => {
    reminderSeqRef.current += 1;
    setReminderDraftState(null);
  };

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
        clearReminderDraft();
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
      clearReminderDraft();
      setStatusNote(t('linkRevoked'));
      refresh();
    },
  });

  const reminderMutation = useMutation({
    mutationFn: async (milestoneId?: string) => {
      const seq = ++reminderSeqRef.current;
      const snapshot = captureSnapshotRef.current(milestoneId);
      if (!canDraftReminderRef.current) {
        return { stale: true as const, mismatch: false as const };
      }
      try {
        const created = await ensureLink(false);
        if (seq !== reminderSeqRef.current || !canDraftReminderRef.current || snapshot.orderId !== activeOrderIdRef.current) {
          return { stale: true as const, mismatch: false as const };
        }
        // Legacy confirmed VND orders may have payment_code = null until createLink allocates one.
        // Record the allocated code even if initial paymentInfo had not loaded yet, so a stale
        // null response from an in-flight load/refetch does not drop the valid draft.
        if (snapshot.paymentCode === null && created.paymentCode !== null) {
          snapshot.paymentCode = created.paymentCode;
          snapshot.codeAllocated = true;
        }
        const publicUrl = fullOrderUrl(created.path);
        const draft = await client.crm.salesOrders.draftPaymentReminder({
          orderId: snapshot.orderId,
          ...(milestoneId ? { milestoneId } : {}),
          locale: locale === 'en' ? 'en' : 'vi',
          publicUrl,
        });
        if (seq !== reminderSeqRef.current) {
          return { stale: true as const, mismatch: false as const };
        }
        if (!isDraftEligibleRef.current(draft, snapshot)) {
          return { stale: true as const, mismatch: true as const, seq, orderId: snapshot.orderId };
        }
        return { stale: false as const, seq, snapshot, draft };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (
          typeof code === 'string' &&
          REMINDER_STALE_ERROR_CODES.has(code) &&
          seq === reminderSeqRef.current &&
          snapshot.orderId === activeOrderIdRef.current
        ) {
          setReminderDraftState(null);
          setStatusNote(null);
          refresh();
        }
        throw error;
      }
    },
    onSuccess: (result) => {
      if (result.stale) {
        if (
          result.mismatch &&
          result.seq === reminderSeqRef.current &&
          result.orderId === activeOrderIdRef.current &&
          canDraftReminderRef.current
        ) {
          setReminderDraftState(null);
          setStatusNote(t('reminderPaymentChanged'));
          refresh();
        }
        return;
      }
      if (result.seq !== reminderSeqRef.current || !isDraftEligibleRef.current(result.draft, result.snapshot)) {
        if (
          result.seq === reminderSeqRef.current &&
          result.snapshot.orderId === activeOrderIdRef.current &&
          canDraftReminderRef.current
        ) {
          setReminderDraftState(null);
          setStatusNote(t('reminderPaymentChanged'));
          refresh();
        }
        return;
      }
      if (conversationId) {
        window.dispatchEvent(
          new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, {
            detail: { conversationId, text: result.draft.message },
          }),
        );
      }
      setReminderDraftState({ snapshot: result.snapshot, draft: result.draft });
      setStatusNote(conversationId ? t('insertedIntoReply') : t('reminderDraftReady'));
    },
  });

  const setMilestonesMutation = useMutation({
    mutationFn: (milestones: SalesOrderPaymentMilestoneInput[]) =>
      client.crm.salesOrders.setMilestones({
        orderId,
        version: infoQuery.data?.version ?? version,
        milestones,
      }),
    onSuccess: () => {
      clearReminderDraft();
      setStatusNote(tMs('scheduleSaved'));
      refresh();
    },
  });

  const markMilestonePaidMutation = useMutation({
    mutationFn: (milestoneId: string) =>
      client.crm.salesOrders.markMilestonePaid({
        orderId,
        milestoneId,
        version: infoQuery.data?.version ?? version,
      }),
    onSuccess: () => {
      setConfirmMilestoneAction(null);
      clearReminderDraft();
      setStatusNote(tMs('milestonePaidNotice'));
      refresh();
    },
  });

  const waiveMilestoneMutation = useMutation({
    mutationFn: (milestoneId: string) =>
      client.crm.salesOrders.waiveMilestone({
        orderId,
        milestoneId,
        version: infoQuery.data?.version ?? version,
      }),
    onSuccess: () => {
      setConfirmMilestoneAction(null);
      clearReminderDraft();
      setStatusNote(tMs('milestoneWaivedNotice'));
      refresh();
    },
  });

  const dismissMilestoneProposalMutation = useMutation({
    mutationFn: (milestoneId: string) =>
      client.crm.salesOrders.dismissMilestoneProposal({
        orderId,
        milestoneId,
        version: infoQuery.data?.version ?? version,
      }),
    onSuccess: () => {
      setStatusNote(tMs('milestoneProposalDismissed'));
      refresh();
    },
  });

  const syncMutation = useMutation({
    mutationFn: () => client.crm.salesOrders.syncPaymentMatches({ orderId }),
    onSuccess: (res) => {
      if (res.proposed > 0) {
        clearReminderDraft();
      }
      setStatusNote(res.proposed > 0 ? tPay('syncProposed') : tPay('syncNone'));
      refresh();
    },
  });

  const confirmPaidMutation = useMutation({
    mutationFn: (mode: 'confirm_proposal' | 'manual') =>
      client.crm.salesOrders.confirmPayment({ orderId, version: infoQuery.data?.version ?? version, mode }),
    onSuccess: () => {
      setConfirmManualOpen(false);
      clearReminderDraft();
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
  const isZeroAmountDue = info !== undefined && !/[1-9]/.test(info.amountDue ?? info.total);
  const milestones: readonly SalesOrderPaymentMilestone[] = info?.milestones ?? [];
  const milestoneSummary = info?.milestoneSummary ?? null;
  const hasMilestones = milestones.length > 0 && milestoneSummary !== null;
  const canDraftReminder =
    canConfirmPaid &&
    !isZeroTotal &&
    !isZeroAmountDue &&
    (!info ||
      (info.paymentStatus === 'unpaid' &&
        !linkedQuoteSettled &&
        !info.hasPartialCollection &&
        (!hasMilestones || milestoneSummary.nextUnpaidPosition !== null)));

  const captureReminderSnapshot = (milestoneId?: string): ReminderDraftSnapshot => {
    const targetMilestone = milestoneId
      ? milestones.find((m) => m.id === milestoneId)
      : hasMilestones && milestoneSummary.nextUnpaidPosition !== null
        ? milestones.find((m) => m.position === milestoneSummary.nextUnpaidPosition)
        : undefined;
    return {
      orderId,
      loaded: info !== undefined,
      paymentCode: info?.paymentCode ?? null,
      codeAllocated: false,
      total: info?.total ?? null,
      amountDue: info ? (info.amountDue ?? info.total) : null,
      hasMilestones,
      milestoneId: targetMilestone?.id ?? milestoneId ?? null,
      milestonePaymentCode: targetMilestone?.paymentCode ?? null,
      milestoneAmount: targetMilestone?.amount ?? null,
    };
  };

  const isDraftEligibleForState = (draft: OrderPaymentReminderDraft, snapshot: ReminderDraftSnapshot): boolean => {
    if (snapshot.orderId !== orderId || !canDraftReminder) return false;
    if (info && draft.currency !== currency) return false;
    if (info && snapshot.loaded) {
      if (info.paymentCode !== snapshot.paymentCode && !(snapshot.codeAllocated && info.paymentCode === null)) {
        return false;
      }
      if (snapshot.total !== null && !sameMoney(info.total, snapshot.total)) return false;
      if (snapshot.amountDue !== null && !sameMoney(info.amountDue ?? info.total, snapshot.amountDue)) return false;
      if (hasMilestones !== snapshot.hasMilestones) return false;
    }
    if (snapshot.milestoneId !== null) {
      if (!hasMilestones) return !info;
      const target = milestones.find((m) => m.id === snapshot.milestoneId);
      if (!target || target.status !== 'pending' || target.proposedRefId !== null) return false;
      if (snapshot.milestoneAmount !== null && !sameMoney(target.amount, snapshot.milestoneAmount)) return false;
      if (!sameMoney(draft.total, target.amount)) return false;
      if (
        draft.milestonePosition === null ||
        (draft.milestonePosition !== undefined && draft.milestonePosition !== target.position)
      ) {
        return false;
      }
      if (draft.paymentCode !== null && (target.paymentCode ?? info?.paymentCode ?? null) !== draft.paymentCode) {
        return false;
      }
      if (target.paymentCode !== snapshot.milestonePaymentCode) return false;
      if (milestoneSummary.nextUnpaidPosition !== null && target.position !== milestoneSummary.nextUnpaidPosition) {
        return false;
      }
    } else if (draft.milestonePosition != null && info) {
      if (!hasMilestones) return false;
      const target = milestones.find((m) => m.position === draft.milestonePosition);
      if (!target || target.status !== 'pending' || target.proposedRefId !== null) return false;
      if (!sameMoney(draft.total, target.amount)) return false;
      if (draft.paymentCode !== null && (target.paymentCode ?? info.paymentCode) !== draft.paymentCode) return false;
      if (milestoneSummary.nextUnpaidPosition !== null && target.position !== milestoneSummary.nextUnpaidPosition) {
        return false;
      }
    } else if (info) {
      if (hasMilestones) return false;
      if (
        draft.paymentCode !== null &&
        info.paymentCode !== draft.paymentCode &&
        !(snapshot.codeAllocated && info.paymentCode === null && snapshot.paymentCode === draft.paymentCode)
      ) {
        return false;
      }
      if (!sameMoney(draft.total, info.amountDue ?? info.total)) return false;
    }
    return true;
  };

  canDraftReminderRef.current = canDraftReminder;
  isDraftEligibleRef.current = isDraftEligibleForState;
  captureSnapshotRef.current = captureReminderSnapshot;

  const rawReminderDraft = reminderDraftState?.snapshot.orderId === orderId ? reminderDraftState : null;
  const reminderDraft =
    rawReminderDraft && isDraftEligibleForState(rawReminderDraft.draft, rawReminderDraft.snapshot)
      ? rawReminderDraft.draft
      : null;

  useEffect(() => {
    return () => {
      reminderSeqRef.current += 1;
    };
  }, [orderId]);

  useEffect(() => {
    if (!canDraftReminder) {
      reminderSeqRef.current += 1;
    }
    if (reminderDraftState && reminderDraftState.snapshot.orderId !== orderId) {
      setReminderDraftState(null);
    } else if (rawReminderDraft && !reminderDraft) {
      reminderSeqRef.current += 1;
      setReminderDraftState(null);
    }
  }, [canDraftReminder, orderId, reminderDraftState, rawReminderDraft, reminderDraft]);
  const canEditSchedule =
    canEdit &&
    confirmed &&
    !isZeroTotal &&
    info?.paymentStatus === 'unpaid' &&
    !linkedQuoteSettled &&
    !info?.hasPartialCollection &&
    milestones.every((m) => m.status === 'pending' && m.proposedRefId === null);
  const todayVn = vietnamToday(new Date());
  const nextMilestoneQr = hasMilestones
    ? milestones.find((m) => m.status === 'pending' && m.vietQr?.status === 'pending' && m.vietQr.qrData)
    : undefined;
  const nextMilestoneQrSvg =
    nextMilestoneQr?.vietQr?.qrData ? safeQrSvgPath(nextMilestoneQr.vietQr.qrData, 2) : null;
  const hasAnyMilestonePaymentCode = milestones.some((m) => m.paymentCode !== null);
  const milestoneProgressPct =
    hasMilestones && info
      ? (() => {
          try {
            const totalDec = money(info.total);
            if (totalDec.lessThanOrEqualTo(0)) return 0;
            const settled = money(milestoneSummary.paidAmount).plus(money(milestoneSummary.waivedAmount));
            return Math.min(100, Math.max(0, Math.round(settled.dividedBy(totalDec).times(100).toNumber())));
          } catch {
            return 0;
          }
        })()
      : 0;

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
          {canDraftReminder && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={reminderMutation.isPending}
              disabled={copyLinkMutation.isPending || reminderMutation.isPending}
              onClick={() => reminderMutation.mutate(undefined)}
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

      {/* Split-milestone payment schedule (#12627, Wave H1) */}
      {info && hasMilestones && (
        <div className="space-y-2.5 rounded-md border border-border bg-background p-3" data-testid="order-milestones-panel">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {tMs('progressSummary', {
                  paid: formatMoney(milestoneSummary.paidAmount, locale, currency),
                  total: formatMoney(info.total, locale, currency),
                  paidCount: String(milestoneSummary.paidCount),
                  count: String(milestoneSummary.count),
                })}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {tMs('remainingLabel', { amount: formatMoney(milestoneSummary.remainingAmount, locale, currency) })}
              </span>
            </div>
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label={tMs('progressSummary', {
                paid: formatMoney(milestoneSummary.paidAmount, locale, currency),
                total: formatMoney(info.total, locale, currency),
                paidCount: String(milestoneSummary.paidCount),
                count: String(milestoneSummary.count),
              })}
              aria-valuenow={milestoneProgressPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="h-full bg-primary transition-all motion-reduce:transition-none" style={{ width: `${milestoneProgressPct}%` }} />
            </div>
          </div>

          {nextMilestoneQr && nextMilestoneQr.vietQr && nextMilestoneQrSvg && nextMilestoneQrSvg.ok && !linkedQuoteSettled && !info.hasPartialCollection && (
            <div className="flex flex-wrap items-start gap-3 rounded-md border border-border bg-muted/20 p-2.5" data-testid="order-milestone-next-vietqr">
              <div className="w-fit rounded border border-border bg-image-surface p-1.5 text-foreground dark:text-background">
                <svg viewBox={nextMilestoneQrSvg.viewBox} className="h-28 w-28" role="img" aria-label={t('qrAria')} shapeRendering="crispEdges">
                  <path d={nextMilestoneQrSvg.d} fill="currentColor" />
                </svg>
              </div>
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  {tMs('nextTrancheQrTitle', { n: String(nextMilestoneQr.position), label: nextMilestoneQr.label })}
                </p>
                {nextMilestoneQr.vietQr.bankCode && (
                  <p className="text-muted-foreground">
                    {nextMilestoneQr.vietQr.bankCode} · <span className="font-mono text-foreground">{nextMilestoneQr.vietQr.accountNumber}</span>
                  </p>
                )}
                <p className="font-mono text-foreground" data-testid="order-milestone-next-code">{nextMilestoneQr.vietQr.transferCode}</p>
                <p className="font-semibold tabular-nums text-foreground">{formatMoney(nextMilestoneQr.vietQr.amount, locale, currency)}</p>
              </div>
            </div>
          )}

          <ul className="space-y-2">
            {milestones.map((m) => {
              const isOverdue = m.status === 'pending' && m.dueDate !== null && m.dueDate < todayVn;
              const isProposed = m.status === 'pending' && m.proposedRefId !== null;
              const confirmActive = confirmMilestoneAction?.milestoneId === m.id ? confirmMilestoneAction.kind : null;
              return (
                <li
                  key={m.id}
                  className="space-y-2 rounded-md border border-border/80 bg-muted/10 p-2.5"
                  data-testid={`order-milestone-item-${m.position}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">
                          #{m.position} · {m.label}
                        </span>
                        {m.percent && <span className="text-muted-foreground">({m.percent}%)</span>}
                        <Badge
                          variant={
                            m.status === 'paid'
                              ? 'success'
                              : m.status === 'waived'
                                ? 'secondary'
                                : isProposed
                                  ? 'warning'
                                  : 'outline'
                          }
                          data-testid={`order-milestone-status-${m.position}`}
                        >
                          {m.status === 'paid'
                            ? tMs('statusPaid')
                            : m.status === 'waived'
                              ? tMs('statusWaived')
                              : isProposed
                                ? tMs('statusProposed')
                                : tMs('statusPending')}
                        </Badge>
                        {isOverdue && (
                          <Badge variant="destructive" data-testid={`order-milestone-overdue-${m.position}`}>
                            {tMs('overdueBadge')}
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                        {m.dueDate && <span>{tMs('dueOn', { date: formatDate(m.dueDate, locale) })}</span>}
                        {m.paymentCode && <span className="font-mono">{m.paymentCode}</span>}
                      </div>
                    </div>
                    <span className="font-semibold tabular-nums text-foreground">
                      {formatMoney(m.amount, locale, currency)}
                    </span>
                  </div>

                  {isProposed && (
                    <div className="space-y-1.5 rounded border border-border bg-background p-2" data-testid={`order-milestone-proposal-${m.position}`}>
                      <p className="text-foreground">
                        {tMs('proposalBanner', {
                          amount: formatMoney(m.proposedAmount ?? m.amount, locale, currency),
                          code: m.paymentCode ?? '',
                        })}
                      </p>
                      {canEdit && (
                        <div className="flex flex-wrap gap-1.5">
                          {canConfirmPaid && (
                            <Button
                              type="button"
                              size="sm"
                              variant="default"
                              className={PHONE_TARGET}
                              loading={markMilestonePaidMutation.isPending && markMilestonePaidMutation.variables === m.id}
                              onClick={() => markMilestonePaidMutation.mutate(m.id)}
                              data-testid={`order-milestone-confirm-proposal-${m.position}`}
                            >
                              {tMs('confirmPaidAction')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={dismissMilestoneProposalMutation.isPending && dismissMilestoneProposalMutation.variables === m.id}
                            onClick={() => dismissMilestoneProposalMutation.mutate(m.id)}
                            data-testid={`order-milestone-dismiss-proposal-${m.position}`}
                          >
                            {tMs('dismissProposalButton')}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {m.status === 'pending' && !isProposed && canEdit && canConfirmPaid && (
                    <div className="space-y-2">
                      {confirmActive === null ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className={PHONE_TARGET}
                            onClick={() => setConfirmMilestoneAction({ milestoneId: m.id, kind: 'paid' })}
                            data-testid={`order-milestone-mark-paid-${m.position}`}
                          >
                            {tMs('markPaidButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => setConfirmMilestoneAction({ milestoneId: m.id, kind: 'waive' })}
                            data-testid={`order-milestone-waive-${m.position}`}
                          >
                            {tMs('waiveButton')}
                          </Button>
                          {canDraftReminder && m.position === milestoneSummary?.nextUnpaidPosition && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={PHONE_TARGET}
                              loading={reminderMutation.isPending && reminderMutation.variables === m.id}
                              onClick={() => reminderMutation.mutate(m.id)}
                              data-testid={`order-milestone-draft-reminder-${m.position}`}
                            >
                              {tMs('draftReminderButton')}
                            </Button>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1.5 rounded border border-border bg-background p-2">
                          <p className="text-foreground">
                            {confirmActive === 'paid'
                              ? tMs('markPaidConfirmHint', {
                                  n: String(m.position),
                                  amount: formatMoney(m.amount, locale, currency),
                                })
                              : tMs('waiveConfirmHint', {
                                  n: String(m.position),
                                  amount: formatMoney(m.amount, locale, currency),
                                })}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant={confirmActive === 'paid' ? 'default' : 'destructive'}
                              className={PHONE_TARGET}
                              loading={
                                (confirmActive === 'paid' && markMilestonePaidMutation.isPending) ||
                                (confirmActive === 'waive' && waiveMilestoneMutation.isPending)
                              }
                              onClick={() => {
                                if (confirmActive === 'paid') {
                                  markMilestonePaidMutation.mutate(m.id);
                                } else {
                                  waiveMilestoneMutation.mutate(m.id);
                                }
                              }}
                              data-testid={`order-milestone-confirm-${confirmActive}-${m.position}`}
                            >
                              {confirmActive === 'paid' ? tMs('confirmPaidAction') : tMs('confirmWaiveAction')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={PHONE_TARGET}
                              onClick={() => setConfirmMilestoneAction(null)}
                            >
                              {t('cancel')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {markMilestonePaidMutation.error && <ErrorText>{errorMessage(markMilestonePaidMutation.error)}</ErrorText>}
          {waiveMilestoneMutation.error && <ErrorText>{errorMessage(waiveMilestoneMutation.error)}</ErrorText>}
          {dismissMilestoneProposalMutation.error && <ErrorText>{errorMessage(dismissMilestoneProposalMutation.error)}</ErrorText>}
        </div>
      )}

      {/* Optional milestone schedule setup/editing on unpaid orders with no settled/proposed milestones */}
      {info && canEditSchedule && (
        <PaymentMilestoneEditor
          mode="order"
          total={info.total}
          currency={currency}
          existing={milestones}
          saving={setMilestonesMutation.isPending}
          error={setMilestonesMutation.error ? errorMessage(setMilestonesMutation.error) : null}
          onSave={(items) => setMilestonesMutation.mutate(items)}
          testIdPrefix="order-milestone"
        />
      )}

      {/* VietQR / Payment Collection preview (single-payment orders only) */}
      {info && confirmed && !isZeroTotal && !hasMilestones && info.paymentStatus !== 'paid' && !linkedQuoteSettled && !info.hasPartialCollection && (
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
            {withFinance && (info.paymentCode || hasAnyMilestonePaymentCode) && (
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
            {canConfirmPaid && !hasMilestones &&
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
