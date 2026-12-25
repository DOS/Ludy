// SPDX-License-Identifier: AGPL-3.0-only
// Renewal Radar "Pending Confirmation" banner & 1-screen batch review drawer backed by sign.obligation.pending_proposals.list and sign.obligation.batch_confirm (Wave 52B, #12961).
import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { useCoworkerNames } from '../../lib/coworker-names.ts';
import {
  SIGN_OBLIGATION_BATCH_CONFIRM_MAX,
  type SignObligationPendingProposalItem,
} from '@ludy/kernel-contract';
import { signApi } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import {
  buildBulkReviewRowFromProposal,
  mergeReviewRowWithIncoming,
  type BatchConfirmPayloadItem,
  type BulkReviewEditableField,
  type BulkReviewRow,
} from '../../features/sign/bulk-archive-review.ts';
import { BulkArchiveReviewTable } from './bulk-archive-review-table.tsx';

export interface PendingObligationsBannerProps {
  items: readonly SignObligationPendingProposalItem[];
  totalCount: number;
  canWriteSign?: boolean | undefined;
  onOpenEnvelope?: ((envelopeId: string) => void) | undefined;
}

export function PendingObligationsBanner({
  items,
  totalCount,
  canWriteSign = true,
  onOpenEnvelope,
}: PendingObligationsBannerProps) {
  const t = useTranslations('sign.bulkArchiveReview');
  const root = useTranslations();
  const coworkerNames = useCoworkerNames();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [rows, setRows] = useState<BulkReviewRow[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!drawerOpen) return;
    setRows((prev) => {
      const prevById = new Map(prev.map((r) => [r.envelopeId, r]));
      return items.map((item, idx) => {
        const incoming = buildBulkReviewRowFromProposal(item, idx);
        const existing = prevById.get(item.envelope.id);
        return existing ? mergeReviewRowWithIncoming(existing, incoming) : incoming;
      });
    });
  }, [drawerOpen, items]);

  const confirmMutation = useMutation({
    mutationFn: (payload: BatchConfirmPayloadItem[]) =>
      signApi.batchConfirmObligations({ items: payload }),
    onSuccess: async (res, payload) => {
      const confirmedIds = new Set(payload.map((p) => p.envelopeId));
      setSubmitError(null);
      setRows((prev) =>
        prev.map((r) => (confirmedIds.has(r.envelopeId) ? { ...r, confirmed: true, selected: false } : r)),
      );
      toast(t('confirmSuccessToast', { count: String(res.confirmedCount) }), 'success');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sign', 'pending-proposals'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'renewals'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'obligation'] }),
      ]);
      const remaining = items.filter((item) => !confirmedIds.has(item.envelope.id));
      if (remaining.length === 0) {
        setDrawerOpen(false);
      }
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setSubmitError(msg);
      toast(msg, 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'pending-proposals'] });
    },
  });

  if (totalCount <= 0 || items.length === 0) {
    return null;
  }

  const handleOpenDrawer = () => {
    setSubmitError(null);
    setRows((prev) => {
      const prevById = new Map(prev.map((r) => [r.envelopeId, r]));
      return items.map((item, idx) => {
        const incoming = buildBulkReviewRowFromProposal(item, idx);
        const existing = prevById.get(item.envelope.id);
        return existing ? mergeReviewRowWithIncoming(existing, incoming) : incoming;
      });
    });
    setDrawerOpen(true);
  };

  const EDITABLE_REVIEW_KEYS: ReadonlySet<string> = new Set<BulkReviewEditableField>([
    'counterpartyName',
    'counterpartyTaxCode',
    'contractValue',
    'currency',
    'effectiveDate',
    'expiryDate',
    'renewalNoticeDays',
    'autoRenew',
    'obligations',
  ]);

  const handleChangeRow = (envelopeId: string, patch: Partial<BulkReviewRow>) => {
    setSubmitError(null);
    const touchedKeys = (Object.keys(patch) as string[]).filter((k) =>
      EDITABLE_REVIEW_KEYS.has(k),
    ) as BulkReviewEditableField[];
    setRows((prev) =>
      prev.map((r) => {
        if (r.envelopeId !== envelopeId) return r;
        const nextEdited =
          touchedKeys.length > 0
            ? Array.from(new Set([...(r.editedFields ?? []), ...touchedKeys]))
            : r.editedFields;
        return { ...r, ...patch, ...(nextEdited ? { editedFields: nextEdited } : {}) };
      }),
    );
  };

  const handleToggleAll = (selected: boolean) => {
    setSubmitError(null);
    let count = 0;
    setRows((prev) =>
      prev.map((r) => {
        if (r.confirmed) return r;
        if (!selected) return { ...r, selected: false };
        if (count >= SIGN_OBLIGATION_BATCH_CONFIRM_MAX) return { ...r, selected: false };
        count += 1;
        return { ...r, selected: true };
      }),
    );
  };

  return (
    <>
      <ProposalSurface
        as="section"
        proposed
        data-testid="sign-radar-pending-banner"
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <CoworkerAttribution
            coworker="gm"
            showRole={false}
            title={t('pendingBannerTitle', { count: String(totalCount) })}
            titleAs="h2"
            badgeLabel={t('vyProposalBadge')}
            badgeVariant="proposal"
          />
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t('pendingBannerHint', { gm: coworkerNames.gm })}
          </p>
        </div>
        {canWriteSign ? (
          <Button
            type="button"
            variant="default"
            size="sm"
            className="min-h-11 shrink-0 sm:min-h-9"
            onClick={handleOpenDrawer}
            data-testid="sign-radar-pending-open-btn"
          >
            {t('pendingBannerAction', { count: String(totalCount) })}
          </Button>
        ) : null}
      </ProposalSurface>

      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent
          closeLabel={root('common.close')}
          className="sm:max-w-5xl"
          data-testid="sign-radar-pending-drawer"
        >
          <SheetHeader className="border-b border-border px-4 py-3">
            <SheetTitle>{t('pendingDrawerTitle', { count: String(totalCount) })}</SheetTitle>
            <SheetDescription>{t('pendingDrawerDescription')}</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <BulkArchiveReviewTable
              rows={rows}
              onChangeRow={handleChangeRow}
              onToggleAll={handleToggleAll}
              onConfirmSelected={(payload) => confirmMutation.mutate(payload)}
              confirming={confirmMutation.isPending}
              errorText={submitError}
              onOpenEnvelope={
                onOpenEnvelope
                  ? (envelopeId) => {
                      setDrawerOpen(false);
                      onOpenEnvelope(envelopeId);
                    }
                  : undefined
              }
            />
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
