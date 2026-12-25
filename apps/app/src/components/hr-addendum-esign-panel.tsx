// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-2, #8479): Persistent eSign status badges & 1-click sync bar for contract addendums.
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { HrAddendumEsignSyncResult, HrAddendumView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage } from '../lib/api.ts';

type EsignTerminalState = 'declined' | 'voided' | 'expired';

function isTerminalState(status: HrAddendumView['esignStatus']): status is EsignTerminalState {
  return status === 'declined' || status === 'voided' || status === 'expired';
}

export function vietnamTodayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function isSettledNonPayLinkedAddendum(
  item: Pick<
    HrAddendumView,
    | 'esignStatus'
    | 'syncedEmploymentId'
    | 'signedPdfFileId'
    | 'newPayRate'
    | 'effectiveOn'
    | 'linkedChangeStatus'
    | 'linkedChangeHasPay'
  >,
  todayVn: string = vietnamTodayIso(),
): boolean {
  if (
    item.syncedEmploymentId !== null ||
    item.esignStatus !== 'completed' ||
    item.signedPdfFileId === null ||
    item.newPayRate !== null ||
    item.linkedChangeHasPay !== false
  ) {
    return false;
  }
  return (
    item.linkedChangeStatus === 'applied' ||
    (item.linkedChangeStatus === 'scheduled' && item.effectiveOn > todayVn)
  );
}

export function HrAddendumEsignStatusBadge({
  item,
}: {
  item: Pick<
    HrAddendumView,
    | 'signEnvelopeId'
    | 'esignStatus'
    | 'syncedEmploymentId'
    | 'syncedAt'
    | 'signedPdfFileId'
    | 'newPayRate'
    | 'effectiveOn'
    | 'linkedChangeStatus'
    | 'linkedChangeHasPay'
  >;
}) {
  const t = useTranslations('hrEmployees.addendum');
  const f = useFormat();

  if (item.syncedEmploymentId !== null) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Badge variant="success" data-testid="hr-addendum-esign-sync-badge" data-state="synced">
          {t('esignSynced')}
        </Badge>
        {item.syncedAt && (
          <span className="text-xs text-subtle-foreground tabular-nums">
            {t('esignSyncedAt', { time: f.date(item.syncedAt.slice(0, 10)) })}
          </span>
        )}
      </span>
    );
  }

  if (isSettledNonPayLinkedAddendum(item)) {
    const isApplied = item.linkedChangeStatus === 'applied';
    return (
      <Badge
        variant="success"
        data-testid="hr-addendum-esign-sync-badge"
        data-state={isApplied ? 'completed_no_pay' : 'scheduled_no_pay'}
      >
        {isApplied ? t('esignCompletedNoPaySync') : t('esignCompletedScheduledNoPay')}
      </Badge>
    );
  }

  if (item.esignStatus === 'completed') {
    return (
      <Badge variant="warning" data-testid="hr-addendum-esign-sync-badge" data-state="completed">
        {t('esignCompletedPendingSync')}
      </Badge>
    );
  }

  if (item.esignStatus === 'pending_sign' || (item.signEnvelopeId !== null && item.esignStatus === null)) {
    return (
      <Badge variant="warning" data-testid="hr-addendum-esign-sync-badge" data-state="pending_sign">
        {t('esignPending')}
      </Badge>
    );
  }

  if (isTerminalState(item.esignStatus)) {
    return (
      <Badge
        variant={item.esignStatus === 'declined' ? 'destructive' : 'outline'}
        data-testid="hr-addendum-esign-sync-badge"
        data-state={item.esignStatus}
      >
        {t(`esignStates.${item.esignStatus}`)}
      </Badge>
    );
  }

  return null;
}

export function HrAddendumEsignSyncBar({
  employeeId,
  pendingCount,
  onSynced,
}: {
  employeeId: string;
  pendingCount: number;
  onSynced?: () => Promise<void> | void;
}) {
  const t = useTranslations('hrEmployees.addendum');
  const f = useFormat();
  const [lastResult, setLastResult] = useState<HrAddendumEsignSyncResult | null>(null);

  const syncEsign = useMutation({
    mutationFn: () => client.hr.addendum.esign.sync({ employeeId }),
    onSuccess: async (res) => {
      setLastResult(res);
      await onSynced?.();
    },
  });

  if (pendingCount === 0 && !lastResult && !syncEsign.error) {
    return null;
  }

  return (
    <div
      className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm"
      data-testid="hr-addendum-esign-sync-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-subtle-foreground tabular-nums">
          {t('esignSyncHint', { count: f.number(pendingCount) })}
        </p>
        <Button
          type="button"
          size="sm"
          className="min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal max-sm:py-2 text-center"
          loading={syncEsign.isPending}
          disabled={pendingCount === 0}
          onClick={() => syncEsign.mutate()}
          data-testid="hr-addendum-esign-sync-btn"
        >
          {t('esignSyncBtn')}
        </Button>
      </div>
      {syncEsign.error && <ErrorText>{errorMessage(syncEsign.error)}</ErrorText>}
      {lastResult && (
        <div className="space-y-1 text-xs text-foreground tabular-nums" data-testid="hr-addendum-esign-sync-result">
          <p>
            {t('esignSyncSummary', {
              checked: f.number(lastResult.checkedCount),
              synced: f.number(lastResult.syncedCount),
              declined: f.number(lastResult.declinedCount),
              conflicts: f.number(lastResult.skippedConflictCount),
            })}
          </p>
          {lastResult.items
            .filter((item) => item.outcome === 'skipped_conflict' && item.errorMessage)
            .map((item) => (
              <p key={item.addendumId} className="text-destructive">
                {item.addendumNumber}: {item.errorMessage}
              </p>
            ))}
        </div>
      )}
    </div>
  );
}
