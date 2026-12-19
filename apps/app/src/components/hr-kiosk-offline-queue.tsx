// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38B Slice 3 (#10096): Manager & HR Offline Kiosk Punch Review Queue + deterministic
// kiosk anomaly flags (zero "Hỏi Ly" buttons or chat drawers per #1210).
import {
  HR_KIOSK_OFFLINE_DECIDE_MAX_ITEMS,
  HR_KIOSK_REVIEW_NOTE_MAX,
  type HrKioskAnomalyItem,
  type HrKioskOfflineReviewStatus,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { ErrorText, LoadError } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

type FilterStatus = HrKioskOfflineReviewStatus | 'all';

export function HrKioskOfflineQueue({
  legalEntityId,
  workLocations = [],
  kioskAnomalies = [],
  onChanged,
}: {
  legalEntityId: string;
  workLocations?: readonly HrWorkLocationView[];
  kioskAnomalies?: readonly HrKioskAnomalyItem[];
  onChanged?: () => Promise<void>;
}) {
  const t = useTranslations('hrAttendance.kiosk.offlineQueue');
  const f = useFormat();

  const [statusFilter, setStatusFilter] = useState<FilterStatus>('pending');
  const [branchFilter, setBranchFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [decisionNote, setDecisionNote] = useState('');

  useEffect(() => {
    setSelectedIds([]);
    setDecisionNote('');
  }, [legalEntityId, statusFilter, branchFilter]);

  const queueQ = useQuery({
    ...orpc.hr.kiosk.offlinePunch.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(branchFilter ? { workLocationId: branchFilter } : {}),
        ...(statusFilter === 'all' ? {} : { reviewStatus: statusFilter }),
        limit: 100,
      },
    }),
    retry: false,
  });

  const decideMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.kiosk.offlinePunch.decide>[0]) =>
      client.hr.kiosk.offlinePunch.decide(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setSelectedIds([]);
      setDecisionNote('');
      toast(
        res.decision === 'approve'
          ? t('toastApproved', { count: String(res.processedCount) })
          : t('toastRejected', { count: String(res.processedCount) }),
        'success',
      );
      await queryClient.invalidateQueries({ queryKey: orpc.hr.kiosk.offlinePunch.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() });
      if (onChanged) await onChanged();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const items = queueQ.data?.items ?? [];
  const pendingCount = queueQ.data?.pendingCount ?? 0;

  const selectablePendingIds = useMemo(
    () => items.filter((item) => item.reviewStatus === 'pending').map((item) => item.id),
    [items],
  );
  const selectablePendingSet = useMemo(() => new Set(selectablePendingIds), [selectablePendingIds]);
  // Prune any previously selected IDs that are no longer pending in the latest poll result.
  const activeSelectedIds = useMemo(
    () => selectedIds.filter((id) => selectablePendingSet.has(id)),
    [selectedIds, selectablePendingSet],
  );
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const selectableBatchIds = useMemo(
    () => selectablePendingIds.slice(0, HR_KIOSK_OFFLINE_DECIDE_MAX_ITEMS),
    [selectablePendingIds],
  );
  const allPendingSelected =
    selectableBatchIds.length > 0 && selectableBatchIds.every((id) => selectedSet.has(id));

  const toggleAllPending = (checked: boolean) => {
    if (!checked) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(selectableBatchIds);
  };

  const toggleRow = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      if (checked) {
        if (prev.includes(id) || prev.length >= HR_KIOSK_OFFLINE_DECIDE_MAX_ITEMS) return prev;
        return [...prev, id];
      }
      return prev.filter((cur) => cur !== id);
    });
  };

  const submitDecision = (ids: string[], decision: 'approve' | 'reject') => {
    if (ids.length === 0 || decideMut.isPending) return;
    const trimmedNote = decisionNote.trim();
    decideMut.mutate({
      ids,
      decision,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
  };

  return (
    <div className="space-y-4" data-testid="hr-kiosk-offline-queue-section">
      {/* Deterministic Kiosk Anomaly Flags (read-only operational alerts; #1210 compliant) */}
      {kioskAnomalies.length > 0 && (
        <Card className="block space-y-3 p-4" data-testid="hr-kiosk-anomalies-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {t('anomalies.title', { count: String(kioskAnomalies.length) })}
            </h2>
            <Badge variant="warning">{t('anomalies.reviewBadge')}</Badge>
          </div>
          <ul className="space-y-2" data-testid="hr-kiosk-anomalies-list">
            {kioskAnomalies.map((anomaly, idx) => (
              <li
                key={`${anomaly.kind}:${anomaly.employeeId ?? anomaly.deviceId ?? idx}:${anomaly.workDate ?? ''}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-sm"
                data-testid={`hr-kiosk-anomaly-${anomaly.kind}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={anomaly.severity === 'high' ? 'destructive' : 'warning'}>
                    {t(`anomalies.kinds.${anomaly.kind}`)}
                  </Badge>
                  {anomaly.employeeName && <span className="font-medium">{anomaly.employeeName}</span>}
                  {anomaly.deviceName && (
                    <span className="text-xs text-muted-foreground">{anomaly.deviceName}</span>
                  )}
                  {anomaly.workDate && (
                    <span className="text-xs text-muted-foreground tabular-nums">{anomaly.workDate}</span>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">{anomaly.detail}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Offline Punch Approval Queue */}
      <Card className="block space-y-4 p-4" data-testid="hr-kiosk-offline-queue-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant={pendingCount > 0 ? 'warning' : 'outline'} data-testid="hr-kiosk-pending-count">
                {t('pendingBadge', { count: String(pendingCount) })}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="hr-kiosk-queue-status" className="sr-only">
              {t('statusFilterLabel')}
            </Label>
            <NativeSelect
              id="hr-kiosk-queue-status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as FilterStatus)}
              className={`w-40 ${PHONE_SELECT_TARGET}`}
              data-testid="hr-kiosk-queue-status-filter"
            >
              <NativeSelectOption value="pending">{t('statuses.pending')}</NativeSelectOption>
              <NativeSelectOption value="approved">{t('statuses.approved')}</NativeSelectOption>
              <NativeSelectOption value="rejected">{t('statuses.rejected')}</NativeSelectOption>
              <NativeSelectOption value="all">{t('statuses.all')}</NativeSelectOption>
            </NativeSelect>
            {workLocations.length > 0 && (
              <>
                <Label htmlFor="hr-kiosk-queue-branch" className="sr-only">
                  {t('branchFilterLabel')}
                </Label>
                <NativeSelect
                  id="hr-kiosk-queue-branch"
                  value={branchFilter}
                  onChange={(e) => setBranchFilter(e.target.value)}
                  className={`w-48 ${PHONE_SELECT_TARGET}`}
                  data-testid="hr-kiosk-queue-branch-filter"
                >
                  <NativeSelectOption value="">{t('allBranchesOption')}</NativeSelectOption>
                  {workLocations.map((loc) => (
                    <NativeSelectOption key={loc.id} value={loc.id}>
                      {loc.name} ({loc.code})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </>
            )}
          </div>
        </div>

        {/* Shared review note & batch approval toolbar */}
        {selectablePendingIds.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-3 rounded-lg bg-muted/30 p-3"
            data-testid="hr-kiosk-offline-batch-bar"
          >
            <div className="min-w-52 flex-1">
              <Label htmlFor="hr-kiosk-decision-note" className="sr-only">
                {t('noteLabel')}
              </Label>
              <Input
                id="hr-kiosk-decision-note"
                value={decisionNote}
                maxLength={HR_KIOSK_REVIEW_NOTE_MAX}
                onChange={(e) => setDecisionNote(e.target.value)}
                placeholder={t('notePlaceholder')}
                className={PHONE_INPUT_TARGET}
                data-testid="hr-kiosk-decision-note-input"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                loading={decideMut.isPending && decideMut.variables?.decision === 'approve'}
                disabled={activeSelectedIds.length === 0 || decideMut.isPending}
                onClick={() => submitDecision(activeSelectedIds, 'approve')}
                data-testid="hr-kiosk-batch-approve-btn"
              >
                {t('batchApproveBtn', { count: String(activeSelectedIds.length) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={decideMut.isPending && decideMut.variables?.decision === 'reject'}
                disabled={activeSelectedIds.length === 0 || decideMut.isPending}
                onClick={() => submitDecision(activeSelectedIds, 'reject')}
                data-testid="hr-kiosk-batch-reject-btn"
              >
                {t('batchRejectBtn', { count: String(activeSelectedIds.length) })}
              </Button>
            </div>
          </div>
        )}

        {decideMut.error && (
          <div role="alert" data-testid="hr-kiosk-decide-error">
            <ErrorText>{errorMessage(decideMut.error)}</ErrorText>
          </div>
        )}
        {queueQ.isError && (
          <LoadError error={queueQ.error} refetch={queueQ.refetch} isFetching={queueQ.isFetching} />
        )}

        {!queueQ.isError && items.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-kiosk-offline-queue-empty">
            {t('empty')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table data-testid="hr-kiosk-offline-queue-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    {selectablePendingIds.length > 0 && (
                      <Checkbox
                        checked={allPendingSelected}
                        onCheckedChange={(checked) => toggleAllPending(Boolean(checked))}
                        aria-label={t('selectAllAria')}
                        data-testid="hr-kiosk-queue-select-all"
                      />
                    )}
                  </TableHead>
                  <TableHead>{t('colEmployee')}</TableHead>
                  <TableHead>{t('colPunch')}</TableHead>
                  <TableHead>{t('colDevice')}</TableHead>
                  <TableHead>{t('colFlags')}</TableHead>
                  <TableHead>{t('colStatus')}</TableHead>
                  <TableHead className="text-right">{t('colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => {
                  const isPending = item.reviewStatus === 'pending';
                  const isSelected = selectedSet.has(item.id);
                  return (
                    <TableRow key={item.id} data-testid={`hr-kiosk-offline-row-${item.id}`}>
                      <TableCell>
                        {isPending && (
                          <Checkbox
                            checked={isSelected}
                            onCheckedChange={(checked) => toggleRow(item.id, Boolean(checked))}
                            aria-label={t('selectRowAria', { name: item.employeeName })}
                            data-testid={`hr-kiosk-queue-select-${item.id}`}
                          />
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-foreground">{item.employeeName}</div>
                        <div className="text-xs text-muted-foreground">
                          {[item.kioskCode, item.workLocationName].filter(Boolean).join(' · ')}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">
                            {item.punchKind === 'check_in' ? t('kindCheckIn') : t('kindCheckOut')}
                          </Badge>
                          <span className="text-xs tabular-nums">{f.dateTime(item.deviceRecordedAt)}</span>
                        </div>
                        <div className="text-xs text-muted-foreground tabular-nums">{item.workDate}</div>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{item.deviceName}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {!item.pinVerified && (
                            <Badge variant="warning" data-testid={`hr-kiosk-unverified-pin-${item.id}`}>
                              {t('flagUnverifiedPin')}
                            </Badge>
                          )}
                          {item.highClockSkew && (
                            <Badge variant="destructive" data-testid={`hr-kiosk-clock-skew-${item.id}`}>
                              {t('flagClockSkew', { seconds: String(Math.abs(item.clockSkewSeconds)) })}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            item.reviewStatus === 'approved'
                              ? 'default'
                              : item.reviewStatus === 'rejected'
                                ? 'destructive'
                                : 'secondary'
                          }
                        >
                          {t(`statuses.${item.reviewStatus}`)}
                        </Badge>
                        {item.reviewNote && (
                          <p className="mt-1 max-w-44 truncate text-xs text-muted-foreground">
                            {item.reviewNote}
                          </p>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {isPending && (
                          <div className="flex justify-end gap-2">
                            <Button
                              type="button"
                              size="sm"
                              className={PHONE_TARGET}
                              disabled={decideMut.isPending}
                              onClick={() => submitDecision([item.id], 'approve')}
                              data-testid={`hr-kiosk-row-approve-${item.id}`}
                            >
                              {t('approveBtn')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              disabled={decideMut.isPending}
                              onClick={() => submitDecision([item.id], 'reject')}
                              data-testid={`hr-kiosk-row-reject-${item.id}`}
                            >
                              {t('rejectBtn')}
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        {queueQ.data?.hasMore && (
          <p className="text-xs text-muted-foreground" data-testid="hr-kiosk-offline-queue-has-more">
            {t('hasMoreHint', { shown: String(items.length) })}
          </p>
        )}
      </Card>
    </div>
  );
}
