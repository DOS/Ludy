// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7A (#5216): Embedded weekly shift viewer and 1-step shift swap submission card inside /hr/my.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type HrOtCapWarning, type HrShiftSwapStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Empty, ErrorText } from './ui.tsx';
import { HrOtCapWarningsBanner } from './hr-ot-cap-warnings-banner.tsx';
import { addDaysLocal, formatMinuteClock, mondayOfWeekLocal } from './hr-shifts-panel.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const SWAP_BADGE: Record<HrShiftSwapStatus, 'default' | 'secondary' | 'success' | 'warning' | 'destructive'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'secondary',
};

export function HrSelfShiftsCard({ enabled = true }: { enabled?: boolean }) {
  const t = useTranslations('hrMy.shifts');
  const [weekStart, setWeekStart] = useState(() => mondayOfWeekLocal(vietnamToday(new Date())));
  const [swapAssignmentId, setSwapAssignmentId] = useState<string | null>(null);
  const [targetEmployeeId, setTargetEmployeeId] = useState('');
  const [reason, setReason] = useState('');
  const [claimOtWarnings, setClaimOtWarnings] = useState<readonly HrOtCapWarning[]>([]);

  const shiftsQ = useQuery({
    ...orpc.hr.self.shifts.list.queryOptions({ input: { weekStart } }),
    enabled,
    staleTime: 15_000,
  });

  const openSlotsQ = useQuery({
    ...orpc.hr.self.shifts.openSlots.list.queryOptions({ input: { weekStart } }),
    enabled,
    staleTime: 15_000,
  });

  const refreshSelfShifts = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.self.shifts.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.shifts.key() });
  };

  const submitSwapMut = useMutation({
    ...orpc.hr.self.shifts.swapSubmit.mutationOptions(),
    onSuccess: async () => {
      setSwapAssignmentId(null);
      setTargetEmployeeId('');
      setReason('');
      await refreshSelfShifts();
    },
  });

  const cancelSwapMut = useMutation({
    ...orpc.hr.self.shifts.swapCancel.mutationOptions(),
    onSuccess: refreshSelfShifts,
  });

  const submitOpenClaimMut = useMutation({
    ...orpc.hr.self.shifts.openClaims.submit.mutationOptions(),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setClaimOtWarnings(res?.otCapWarnings ?? []);
      await refreshSelfShifts();
    },
  });

  const cancelOpenClaimMut = useMutation({
    ...orpc.hr.self.shifts.openClaims.cancel.mutationOptions(),
    onSuccess: refreshSelfShifts,
  });

  if (!enabled) return null;

  const data = shiftsQ.data;
  const assignments = data?.assignments ?? [];
  const peers = data?.peerCandidates ?? [];
  const swaps = data?.swaps ?? [];
  const openSlots = openSlotsQ.data?.slots ?? [];

  const handleSubmitSwap = (e: FormEvent) => {
    e.preventDefault();
    if (!swapAssignmentId || !targetEmployeeId) return;
    submitSwapMut.mutate({
      requesterAssignmentId: swapAssignmentId,
      targetEmployeeId,
      reason: reason.trim() ? reason.trim() : null,
    });
  };

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="hr-my-shifts-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('weekLabel', { start: weekStart, end: data?.weekEnd ?? addDaysLocal(weekStart, 6) })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => {
              setWeekStart((w) => addDaysLocal(w, -7));
              setClaimOtWarnings([]);
            }}
            data-testid="hr-my-shifts-prev"
          >
            {t('prevWeekBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => {
              setWeekStart(mondayOfWeekLocal(vietnamToday(new Date())));
              setClaimOtWarnings([]);
            }}
            data-testid="hr-my-shifts-today"
          >
            {t('thisWeekBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => {
              setWeekStart((w) => addDaysLocal(w, 7));
              setClaimOtWarnings([]);
            }}
            data-testid="hr-my-shifts-next"
          >
            {t('nextWeekBtn')}
          </Button>
        </div>
      </div>

      {shiftsQ.error && <ErrorText>{errorMessage(shiftsQ.error)}</ErrorText>}
      {cancelSwapMut.error && <ErrorText>{errorMessage(cancelSwapMut.error)}</ErrorText>}

      {!shiftsQ.isLoading && assignments.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
      ) : (
        <div className="space-y-2">
          {assignments.map((a) => (
            <div
              key={a.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm"
              data-testid={`hr-my-shift-row-${a.workDate}`}
            >
              <div>
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                  <span>
                    {a.workDate} · {a.shiftCode} ({a.shiftName})
                  </span>
                  {(a.workLocationCode || a.workLocationName) && (
                    <Badge variant="outline" data-testid={`hr-my-shift-branch-${a.id}`}>
                      {a.workLocationCode
                        ? a.workLocationName
                          ? `${a.workLocationCode} - ${a.workLocationName}`
                          : a.workLocationCode
                        : a.workLocationName}
                    </Badge>
                  )}
                </div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  {formatMinuteClock(a.startMinute)} - {formatMinuteClock(a.endMinute)} · {t('breakLabel', { minutes: String(a.breakMinutes) })}
                  {a.note ? ` · ${a.note}` : ''}
                </div>
                {a.otCapWarnings && a.otCapWarnings.length > 0 && (
                  <div className="mt-2">
                    <HrOtCapWarningsBanner
                      warnings={a.otCapWarnings}
                      compact
                      testId={`hr-my-shift-ot-warnings-${a.id}`}
                    />
                  </div>
                )}
              </div>
              {peers.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setSwapAssignmentId(a.id);
                    setTargetEmployeeId(peers[0]?.id ?? '');
                  }}
                  data-testid={`hr-my-shift-swap-open-${a.id}`}
                >
                  {t('requestSwapBtn')}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {swapAssignmentId && (
        <form
          onSubmit={handleSubmitSwap}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
          data-testid="hr-my-shift-swap-form"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t('swapFormTitle')}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setSwapAssignmentId(null)}
            >
              {t('cancelFormBtn')}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="hr-my-swap-peer">{t('targetPeerLabel')}</Label>
              <div className={PHONE_SELECT}>
                <NativeSelect
                  id="hr-my-swap-peer"
                  value={targetEmployeeId}
                  onChange={(e) => setTargetEmployeeId(e.target.value)}
                  data-testid="hr-my-swap-peer"
                >
                  {peers.map((p) => (
                    <NativeSelectOption key={p.id} value={p.id}>
                      {p.displayName}{p.departmentName ? ` (${p.departmentName})` : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-my-swap-reason">{t('reasonLabel')}</Label>
              <Input
                id="hr-my-swap-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={1000}
                className={PHONE_TARGET}
                data-testid="hr-my-swap-reason"
              />
            </div>
          </div>
          {submitSwapMut.error && <ErrorText>{errorMessage(submitSwapMut.error)}</ErrorText>}
          <Button
            type="submit"
            size="sm"
            className={PHONE_TARGET}
            disabled={submitSwapMut.isPending || !targetEmployeeId}
            data-testid="hr-my-swap-submit"
          >
            {t('submitSwapBtn')}
          </Button>
        </form>
      )}

      <div className="space-y-2 pt-2" data-testid="hr-my-open-slots-list">
        <h3 className="text-sm font-medium text-foreground">{t('openSlotsTitle')}</h3>
        {(openSlotsQ.error || submitOpenClaimMut.error || cancelOpenClaimMut.error) && (
          <ErrorText>
            {errorMessage(openSlotsQ.error ?? submitOpenClaimMut.error ?? cancelOpenClaimMut.error)}
          </ErrorText>
        )}
        {claimOtWarnings.length > 0 && (
          <HrOtCapWarningsBanner
            warnings={claimOtWarnings}
            compact
            testId="hr-my-open-claim-ot-warnings"
          />
        )}
        {!openSlotsQ.isLoading && openSlots.length === 0 ? (
          <Empty title={t('openSlotsEmptyTitle')} hint={t('openSlotsEmptyBody')} />
        ) : (
          <div className="space-y-2">
            {openSlots.map((slot) => (
              <div
                key={slot.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm"
                data-testid={`hr-my-open-slot-row-${slot.id}`}
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>
                      {slot.workDate} · {slot.shiftCode} ({slot.shiftName})
                    </span>
                    {(slot.workLocationCode || slot.workLocationName) && (
                      <Badge variant="outline" data-testid={`hr-my-open-slot-branch-${slot.id}`}>
                        {slot.workLocationCode
                          ? slot.workLocationName
                            ? `${slot.workLocationCode} - ${slot.workLocationName}`
                            : slot.workLocationCode
                          : slot.workLocationName}
                      </Badge>
                    )}
                    {(slot.isCrossBranch || slot.crossBranchAllowed) && (
                      <Badge variant="brand" data-testid={`hr-my-open-slot-cross-branch-${slot.id}`}>
                        {slot.isCrossBranch ? t('crossBranchBadge') : t('crossBranchAllowedBadge')}
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {formatMinuteClock(slot.startMinute)} - {formatMinuteClock(slot.endMinute)} ·{' '}
                    {slot.departmentName ?? t('openSlotAllDepts')} ·{' '}
                    {t('openSlotRemaining', {
                      remaining: String(slot.remainingSlots),
                      total: String(slot.slotsNeeded),
                    })}
                    {slot.note ? ` · ${slot.note}` : ''}
                  </div>
                  {slot.otCapWarnings && slot.otCapWarnings.length > 0 && (
                    <HrOtCapWarningsBanner
                      warnings={slot.otCapWarnings}
                      compact
                      testId={`hr-my-open-slot-ot-warnings-${slot.id}`}
                    />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {slot.claimStatus && (
                    <Badge variant={SWAP_BADGE[slot.claimStatus]} data-testid={`hr-my-open-slot-status-${slot.id}`}>
                      {t(`swapStatuses.${slot.claimStatus}`)}
                    </Badge>
                  )}
                  {!slot.claimStatus && !slot.eligible && slot.ineligibleReason && (
                    <Badge variant="secondary" data-testid={`hr-my-open-slot-ineligible-${slot.id}`}>
                      {t(`openIneligible.${slot.ineligibleReason}`)}
                    </Badge>
                  )}
                  {slot.eligible &&
                    (!slot.claimStatus || slot.claimStatus === 'rejected' || slot.claimStatus === 'cancelled') && (
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={submitOpenClaimMut.isPending}
                        onClick={() => submitOpenClaimMut.mutate({ openSlotId: slot.id })}
                        data-testid={`hr-my-open-slot-claim-${slot.id}`}
                      >
                        {t('claimOpenSlotBtn')}
                      </Button>
                    )}
                  {slot.claimStatus === 'pending' && slot.claimId && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      disabled={cancelOpenClaimMut.isPending}
                      onClick={() => cancelOpenClaimMut.mutate({ claimId: slot.claimId! })}
                      data-testid={`hr-my-open-slot-cancel-${slot.claimId}`}
                    >
                      {t('cancelOpenClaimBtn')}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {swaps.length > 0 && (
        <div className="space-y-2 pt-2" data-testid="hr-my-swaps-list">
          <h3 className="text-sm font-medium text-foreground">{t('swapsHistoryTitle')}</h3>
          {swaps.map((s) => (
            <div
              key={s.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-sm"
              data-testid={`hr-my-swap-row-${s.id}`}
            >
              <div>
                <div className="font-medium text-foreground">
                  {s.workDate}: {s.requesterName} ({s.requesterShiftCode}) → {s.targetName} (
                  {s.targetShiftCode ?? t('coverShiftLabel')})
                </div>
                {s.reason && <div className="text-xs text-muted-foreground">{s.reason}</div>}
                {s.decisionNote && (
                  <div className="text-xs text-muted-foreground">
                    {t('decisionNoteLabel')}: {s.decisionNote}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={SWAP_BADGE[s.status]}>{t(`swapStatuses.${s.status}`)}</Badge>
                {s.status === 'pending' && s.requesterEmployeeId === data?.employeeId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={cancelSwapMut.isPending}
                    onClick={() => cancelSwapMut.mutate({ swapId: s.id })}
                    data-testid={`hr-my-swap-cancel-${s.id}`}
                  >
                    {t('cancelSwapBtn')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
