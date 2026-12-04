// SPDX-License-Identifier: AGPL-3.0-only
// Self-service attendance correction requests & department L1 review queue on /o/$slug/hr/my (#6009 Stage 9A).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_CORRECTION_KINDS,
  vietnamToday,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionKind,
  type HrAttendanceCorrectionStatus,
  type HrAttendanceCorrectionView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { formatVietnamTime, toVnIsoTimestamp, toVnOutTimestamp } from './hr-attendance-checkin-card.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false } as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const STATUS_BADGE: Record<HrAttendanceCorrectionStatus, 'secondary' | 'warning' | 'brand' | 'destructive' | 'outline'> = {
  pending: 'warning',
  pending_l1: 'warning',
  pending_final: 'secondary',
  approved: 'brand',
  rejected: 'destructive',
  cancelled: 'outline',
};

export interface HrAttendanceCorrectionPrefill {
  version: number;
  attendanceDate: string;
  kind: HrAttendanceCorrectionKind;
  requestedCheckIn: string;
  requestedCheckOut: string;
  reason: string;
  aiDrafted?: boolean;
}

export function HrAttendanceCorrectionCard({
  linked = true,
  managesTeam = false,
  prefill = null,
}: {
  linked?: boolean;
  managesTeam?: boolean;
  prefill?: HrAttendanceCorrectionPrefill | null;
}) {
  const t = useTranslations('hrMy.attendance.corrections');
  const f = useFormat();
  const today = vietnamToday();
  const [formOpen, setFormOpen] = useState(Boolean(prefill));
  const [attendanceDate, setAttendanceDate] = useState(prefill?.attendanceDate ?? today);
  const [kind, setKind] = useState<HrAttendanceCorrectionKind>(prefill?.kind ?? 'missed_checkout');
  const [requestedCheckIn, setRequestedCheckIn] = useState(prefill?.requestedCheckIn ?? '08:30');
  const [requestedCheckOut, setRequestedCheckOut] = useState(prefill?.requestedCheckOut ?? '17:30');
  const [reason, setReason] = useState(prefill?.reason ?? '');
  const [aiDrafted, setAiDrafted] = useState(Boolean(prefill?.aiDrafted));
  const [lastSubmit, setLastSubmit] = useState<HrAttendanceCorrectionActionResult | null>(null);
  const [teamNotes, setTeamNotes] = useState<Record<string, string>>({});
  const appliedPrefillRef = useRef(prefill?.version ?? 0);

  useEffect(() => {
    if (!prefill || prefill.version === appliedPrefillRef.current) return;
    appliedPrefillRef.current = prefill.version;
    setAttendanceDate(prefill.attendanceDate);
    setKind(prefill.kind);
    setRequestedCheckIn(prefill.requestedCheckIn);
    setRequestedCheckOut(prefill.requestedCheckOut);
    setReason(prefill.reason);
    setAiDrafted(Boolean(prefill.aiDrafted));
    setFormOpen(true);
  }, [prefill]);

  const listQ = useQuery({
    ...orpc.hr.self.attendance.corrections.list.queryOptions({ input: { scope: 'all', limit: 100 } }),
    ...ONCE,
    enabled: linked || managesTeam,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
    ]);

  const submitMut = useMutation({
    mutationFn: () => {
      const checkInIso = toVnIsoTimestamp(attendanceDate, requestedCheckIn);
      const checkOutIso = toVnOutTimestamp(attendanceDate, requestedCheckIn, requestedCheckOut);
      return client.hr.self.attendance.corrections.submit({
        attendanceDate,
        kind,
        ...(checkInIso ? { requestedCheckIn: checkInIso } : {}),
        ...(checkOutIso ? { requestedCheckOut: checkOutIso } : {}),
        reason: reason.trim(),
      });
    },
    onSuccess: async (res) => {
      setLastSubmit(res);
      setReason('');
      setAiDrafted(false);
      await refresh();
    },
  });

  const cancelMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.attendance.corrections.cancel({ requestId }),
    onSuccess: refresh,
  });

  const approveL1Mut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.attendance.corrections.approveL1({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refresh,
  });

  const rejectMut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.attendance.corrections.reject({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refresh,
  });

  const checkInIso = toVnIsoTimestamp(attendanceDate, requestedCheckIn);
  const checkOutIso = toVnOutTimestamp(attendanceDate, requestedCheckIn, requestedCheckOut);
  const hasValidTimePair =
    (checkInIso !== null || checkOutIso !== null) &&
    (checkInIso === null || checkOutIso === null || Date.parse(checkOutIso) >= Date.parse(checkInIso));
  const canSubmit = linked && /^\d{4}-\d{2}-\d{2}$/.test(attendanceDate) && hasValidTimePair && reason.trim().length > 0;

  const onSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canSubmit || submitMut.isPending) return;
    submitMut.mutate();
  };

  const myRequests: readonly HrAttendanceCorrectionView[] = listQ.data?.requests ?? [];
  const teamPending: readonly HrAttendanceCorrectionView[] = listQ.data?.teamPending ?? [];

  return (
    <>
      {linked && (
        <Card className="mb-6 block space-y-4 p-4" id="hr-my-correction-card" data-testid="hr-my-correction-card">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
              <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant={formOpen ? 'ghost' : 'outline'}
              className={PHONE_TARGET}
              onClick={() => setFormOpen((v) => !v)}
              data-testid="hr-my-correction-toggle"
            >
              {formOpen ? t('closeFormBtn') : t('addBtn')}
            </Button>
          </div>

          {formOpen && (
            <form
              id="hr-my-correction-form"
              className="space-y-3 rounded-md border border-border p-3"
              onSubmit={onSubmit}
              data-testid="hr-my-correction-form"
            >
              {aiDrafted && (
                <Badge variant="proposal" data-testid="hr-my-correction-ai-draft-badge">
                  {t('aiDraftBadge')}
                </Badge>
              )}
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="hr-my-corr-date">{t('dateLabel')}</Label>
                  <Input
                    id="hr-my-corr-date"
                    type="date"
                    className={PHONE_INPUT_TARGET}
                    value={attendanceDate}
                    onChange={(e) => setAttendanceDate(e.target.value)}
                    data-testid="hr-my-corr-date"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-corr-kind">{t('kindLabel')}</Label>
                  <NativeSelect
                    id="hr-my-corr-kind"
                    className={`w-full ${PHONE_SELECT_TARGET}`}
                    value={kind}
                    onChange={(e) => setKind(e.target.value as HrAttendanceCorrectionKind)}
                    data-testid="hr-my-corr-kind"
                  >
                    {HR_ATTENDANCE_CORRECTION_KINDS.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {t(`kinds.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-corr-in">{t('checkInLabel')}</Label>
                  <Input
                    id="hr-my-corr-in"
                    type="time"
                    className={PHONE_INPUT_TARGET}
                    value={requestedCheckIn}
                    onChange={(e) => setRequestedCheckIn(e.target.value)}
                    data-testid="hr-my-corr-in"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-corr-out">{t('checkOutLabel')}</Label>
                  <Input
                    id="hr-my-corr-out"
                    type="time"
                    className={PHONE_INPUT_TARGET}
                    value={requestedCheckOut}
                    onChange={(e) => setRequestedCheckOut(e.target.value)}
                    data-testid="hr-my-corr-out"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-60 flex-1 space-y-1">
                  <Label htmlFor="hr-my-corr-reason">{t('reasonLabel')}</Label>
                  <Input
                    id="hr-my-corr-reason"
                    className={PHONE_INPUT_TARGET}
                    maxLength={500}
                    placeholder={t('reasonPlaceholder')}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    data-testid="hr-my-corr-reason"
                  />
                </div>
                <Button
                  type="submit"
                  className={PHONE_TARGET}
                  disabled={!canSubmit}
                  loading={submitMut.isPending}
                  data-testid="hr-my-corr-submit"
                >
                  {t('submitBtn')}
                </Button>
              </div>
              {submitMut.error && <ErrorText>{errorMessage(submitMut.error)}</ErrorText>}
              {lastSubmit && (
                <p className="text-xs text-foreground" data-testid="hr-my-corr-submitted">
                  {t('submittedBadge', { status: t(`statuses.${lastSubmit.status}`) })}
                </p>
              )}
            </form>
          )}

          {listQ.error && <ErrorText>{errorMessage(listQ.error)}</ErrorText>}
          {cancelMut.error && <ErrorText>{errorMessage(cancelMut.error)}</ErrorText>}

          <div>
            <h3 className="text-sm font-medium text-foreground">{t('myTitle')}</h3>
            {myRequests.length === 0 ? (
              <p className="mt-1 text-xs text-subtle-foreground" data-testid="hr-my-corr-empty">
                {t('myEmpty')}
              </p>
            ) : (
              <div className="mt-2 space-y-2">
                {myRequests.map((r) => {
                  const canCancel = r.status === 'pending' || r.status === 'pending_l1' || r.status === 'pending_final';
                  const inLabel = formatVietnamTime(r.requestedCheckIn) || '--:--';
                  const outLabel = formatVietnamTime(r.requestedCheckOut) || '--:--';
                  return (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-xs"
                      data-testid="hr-my-corr-row"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground tabular-nums">{f.date(r.attendanceDate)}</span>
                          <Badge variant="outline">{t(`kinds.${r.kind}`)}</Badge>
                          <span className="tabular-nums text-muted-foreground">
                            {inLabel} - {outLabel}
                          </span>
                          <Badge variant={STATUS_BADGE[r.status]}>{t(`statuses.${r.status}`)}</Badge>
                          {r.cleanMatch && <Badge variant="secondary">{t('cleanMatchBadge')}</Badge>}
                        </div>
                        {r.reason && <p className="text-subtle-foreground">{r.reason}</p>}
                        {r.decisionNote && <p className="text-muted-foreground">{r.decisionNote}</p>}
                      </div>
                      {canCancel && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={cancelMut.isPending && cancelMut.variables === r.id}
                          onClick={() => cancelMut.mutate(r.id)}
                          data-testid="hr-my-corr-cancel"
                        >
                          {t('cancelBtn')}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Card>
      )}

      {teamPending.length > 0 && (
        <Card className="mb-6 block space-y-3 p-4" data-testid="hr-my-corr-team-queue">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('teamTitle')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">{t('teamSubtitle')}</p>
          </div>
          {(approveL1Mut.error || rejectMut.error) && (
            <ErrorText>{errorMessage(approveL1Mut.error ?? rejectMut.error)}</ErrorText>
          )}
          <div className="space-y-2">
            {teamPending.map((r) => {
              const note = teamNotes[r.id]?.trim() || undefined;
              const inLabel = formatVietnamTime(r.requestedCheckIn) || '--:--';
              const outLabel = formatVietnamTime(r.requestedCheckOut) || '--:--';
              return (
                <div key={r.id} className="space-y-2 rounded-md border border-border p-3 text-xs" data-testid="hr-my-corr-team-row">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{r.employeeName}</span>
                      <span className="tabular-nums">{f.date(r.attendanceDate)}</span>
                      <Badge variant="outline">{t(`kinds.${r.kind}`)}</Badge>
                      <span className="tabular-nums text-muted-foreground">
                        {inLabel} - {outLabel}
                      </span>
                      {r.cleanMatch && <Badge variant="secondary">{t('cleanMatchBadge')}</Badge>}
                    </div>
                    <Badge variant={STATUS_BADGE[r.status]}>{t(`statuses.${r.status}`)}</Badge>
                  </div>
                  {r.reason && <p className="text-subtle-foreground">{r.reason}</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className={`max-w-xs ${PHONE_INPUT_TARGET}`}
                      aria-label={t('notePlaceholder')}
                      placeholder={t('notePlaceholder')}
                      maxLength={500}
                      value={teamNotes[r.id] ?? ''}
                      onChange={(e) => setTeamNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                    />
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveL1Mut.isPending && approveL1Mut.variables?.requestId === r.id}
                      disabled={approveL1Mut.isPending || rejectMut.isPending}
                      onClick={() => approveL1Mut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-my-corr-approve-l1"
                    >
                      {t('approveL1')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={rejectMut.isPending && rejectMut.variables?.requestId === r.id}
                      disabled={approveL1Mut.isPending || rejectMut.isPending}
                      onClick={() => rejectMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-my-corr-reject"
                    >
                      {t('reject')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </>
  );
}
