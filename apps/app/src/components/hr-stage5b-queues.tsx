// SPDX-License-Identifier: AGPL-3.0-only
// Owner/admin HR review queues for employee onboarding confirmations and 2-level overtime (OT) requests (#4448, Stage 5B).
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ONBOARDING_STATUSES,
  HR_OVERTIME_STATUSES,
  type HrOnboardingStatus,
  type HrOnboardingSubmissionView,
  type HrOtCapWarning,
  type HrOvertimeRequestView,
  type HrOvertimeStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from './hr/hr-optimistic-queue.ts';
import { QueueCardsSkeleton } from './hr/hr-skeletons.tsx';
import { HrApprovalPeekSheet } from './hr-approval-peek.tsx';
import { HrOtCapWarningsBanner } from './hr-ot-cap-warnings-banner.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useListPeekNav } from '../lib/list-peek-nav.ts';
import { toast } from '../lib/toast.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';

// Terminal rows keep their totals but show no cap warning badge: the caps describe active requests (#4877).
const isTerminalOvertime = (status: string): boolean => status === 'cancelled' || status === 'rejected';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const refreshHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export function HrOnboardingReviewQueue() {
  const t = useTranslations('hrEmployees.onboardingQueue');
  const th = useTranslations('hrEmployees');
  const f = useFormat();
  const [statusFilter, setStatusFilter] = useState<HrOnboardingStatus | ''>('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const mountedRef = useMountedRef();

  const onboardingListOptions = orpc.hr.onboarding.list.queryOptions({
    input: {
      limit: 100,
      ...(statusFilter ? { status: statusFilter } : {}),
    },
  });

  const q = useQuery({
    ...onboardingListOptions,
    ...ONCE,
  });

  const restoreOnboardingNote = (submissionId: string, note: string) => {
    setNotes((cur) => ({ ...cur, [submissionId]: note }));
  };

  const clearOnboardingNote = (submissionId: string) => {
    setNotes((cur) => {
      if (!(submissionId in cur)) return cur;
      const next = { ...cur };
      delete next[submissionId];
      return next;
    });
  };

  const approve = useMutation({
    mutationFn: ({ submissionId, note }: { submissionId: string; note?: string }) =>
      client.hr.onboarding.approve({ submissionId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrOnboardingSubmissionView>({
        itemId: vars.submissionId,
        cancelPrefixKey: orpc.hr.onboarding.list.key(),
        queryKey: onboardingListOptions.queryKey,
        statusFilter,
        nextStatus: 'approved',
        previousNote: notes[vars.submissionId],
        clearNote: () => clearOnboardingNote(vars.submissionId),
        updateRow: (row) => ({
          ...row,
          status: 'approved',
          decisionNote: vars.note ?? row.decisionNote,
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreOnboardingNote,
        formatRollbackToast: (message) => th('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(th('toast.onboardingApproved'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshHr();
    },
  });
  const reject = useMutation({
    mutationFn: ({ submissionId, note }: { submissionId: string; note?: string }) =>
      client.hr.onboarding.reject({ submissionId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrOnboardingSubmissionView>({
        itemId: vars.submissionId,
        cancelPrefixKey: orpc.hr.onboarding.list.key(),
        queryKey: onboardingListOptions.queryKey,
        statusFilter,
        nextStatus: 'rejected',
        previousNote: notes[vars.submissionId],
        clearNote: () => clearOnboardingNote(vars.submissionId),
        updateRow: (row) => ({
          ...row,
          status: 'rejected',
          decisionNote: vars.note ?? row.decisionNote,
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreOnboardingNote,
        formatRollbackToast: (message) => th('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(th('toast.onboardingRejected'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshHr();
    },
  });

  const rows: readonly HrOnboardingSubmissionView[] = q.data ?? [];
  const peek = useListPeekNav({
    items: rows,
    getId: (row) => row.id,
    containerRef: listRef,
    resetKey: statusFilter,
  });
  const activeRow = peek.activeItem;

  useEffect(() => {
    if (!approve.isPending) approve.reset?.();
    if (!reject.isPending) reject.reset?.();
  }, [activeRow?.id]);

  const describeOnboarding = (r: HrOnboardingSubmissionView) => {
    const confirmedItems = [
      r.contactConfirmed ? t('itemContact') : null,
      r.idConfirmed ? t('itemId') : null,
      r.bankConfirmed ? t('itemBank') : null,
      r.handbookConfirmed ? t('itemHandbook') : null,
    ].filter(Boolean);
    const updatedFields = [
      r.address ? `${t('fieldAddress')}: ${r.address}` : null,
      r.birthDate ? `${t('fieldBirthDate')}: ${f.date(r.birthDate)}` : null,
      r.hasIdentityNumber ? t('fieldIdentity') : null,
      r.bankCode ? `${t('fieldBank')}: ${r.bankCode}` : null,
      r.bankAccountMasked
        ? t('fieldAccountMasked', { masked: r.bankAccountMasked })
        : r.hasBankAccount
          ? t('fieldAccount')
          : null,
      r.hasTaxCode ? t('fieldTaxCode') : null,
      r.hasInsuranceNumber ? t('fieldInsurance') : null,
    ].filter(Boolean);
    return { confirmedItems, updatedFields };
  };

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-onboarding-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <NativeSelect
          className={PHONE_SELECT_TARGET}
          aria-label={t('filterLabel')}
          value={statusFilter}
          onChange={(ev) => {
            const nextStatus = (ev.target.value || '') as HrOnboardingStatus | '';
            startTransition(() => setStatusFilter(nextStatus));
          }}
          data-testid="hr-onboarding-queue-filter"
        >
          <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
          {HR_ONBOARDING_STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {t(`statuses.${s}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {approve.error && <ErrorText>{errorMessage(approve.error)}</ErrorText>}
      {reject.error && <ErrorText>{errorMessage(reject.error)}</ErrorText>}
      {q.isPending ? (
        <QueueCardsSkeleton rows={2} testId="hr-onboarding-queue-skeleton" />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-onboarding-queue-empty">
          {t('empty')}
        </p>
      ) : (
        <div ref={listRef} className="divide-y divide-border rounded-md bg-muted/30">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const { confirmedItems, updatedFields } = describeOnboarding(r);
            const selected = peek.selectedId === r.id;
            return (
              <div
                key={r.id}
                data-peek-row={r.id}
                data-selected={selected ? 'true' : undefined}
                onClick={(event) => peek.onRowClick(r.id, event)}
                className={cn(
                  'cursor-pointer space-y-2 p-3 text-sm transition-colors',
                  selected ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : 'hover:bg-muted/50',
                )}
                data-testid="hr-onboarding-queue-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <Badge variant={r.status === 'approved' ? 'success' : r.status === 'rejected' ? 'destructive' : 'secondary'}>
                      {t(`statuses.${r.status}`)}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">{f.dateTime(r.createdAt)}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className={PHONE_TARGET}
                      data-peek-trigger={r.id}
                      data-testid="hr-onboarding-queue-peek-btn"
                      aria-label={th('peek.inspectOf', { name: r.employeeName })}
                      onClick={() => peek.openPeek(r.id)}
                    >
                      {th('peek.inspect')}
                    </Button>
                  </div>
                </div>
                {confirmedItems.length > 0 && (
                  <p className="text-xs text-muted-foreground">{t('itemsConfirmed', { items: confirmedItems.join(', ') })}</p>
                )}
                <p className="text-xs text-foreground">
                  {updatedFields.length > 0
                    ? t('pendingFields', { fields: updatedFields.join(' · ') })
                    : t('noFieldsHint')}
                </p>
                {r.note && <p className="text-xs text-muted-foreground">{r.note}</p>}
                {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                {r.status === 'pending' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className={`min-w-48 flex-1 ${PHONE_TARGET}`}
                      aria-label={t('notePlaceholder')}
                      placeholder={t('notePlaceholder')}
                      value={notes[r.id] ?? ''}
                      onChange={(ev) => setNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                      data-testid="hr-onboarding-queue-note"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approve.isPending && approve.variables?.submissionId === r.id}
                      disabled={approve.isPending || reject.isPending}
                      onClick={() => approve.mutate({ submissionId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-onboarding-queue-approve"
                    >
                      {t('approve')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={reject.isPending && reject.variables?.submissionId === r.id}
                      disabled={approve.isPending || reject.isPending}
                      onClick={() => reject.mutate({ submissionId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-onboarding-queue-reject"
                    >
                      {t('reject')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {activeRow ? (() => {
        const { confirmedItems, updatedFields } = describeOnboarding(activeRow);
        const note = notes[activeRow.id]?.trim() || undefined;
        return (
          <HrApprovalPeekSheet
            peek={peek}
            testId="hr-onboarding-peek-sheet"
            title={activeRow.employeeName}
            description={activeRow.departmentName}
            badges={
              <Badge variant={activeRow.status === 'approved' ? 'success' : activeRow.status === 'rejected' ? 'destructive' : 'secondary'}>
                {t(`statuses.${activeRow.status}`)}
              </Badge>
            }
            fields={[
              { label: th('peek.employee'), value: activeRow.employeeName },
              ...(activeRow.departmentName ? [{ label: th('peek.department'), value: activeRow.departmentName }] : []),
              { label: th('peek.status'), value: t(`statuses.${activeRow.status}`) },
              { label: th('peek.submittedAt'), value: f.dateTime(activeRow.createdAt), mono: true },
              {
                label: t('title'),
                value: updatedFields.length > 0 ? updatedFields.join(' · ') : t('noFieldsHint'),
                span2: true,
              },
              ...(confirmedItems.length > 0
                ? [{ label: th('peek.details'), value: t('itemsConfirmed', { items: confirmedItems.join(', ') }), span2: true }]
                : []),
              ...(activeRow.note ? [{ label: th('peek.reason'), value: activeRow.note, span2: true }] : []),
              ...(activeRow.decisionNote ? [{ label: th('peek.decisionNote'), value: activeRow.decisionNote, span2: true }] : []),
            ]}
            noteSection={
              activeRow.status === 'pending'
                ? {
                    id: `hr-onboarding-peek-note-${activeRow.id}`,
                    value: notes[activeRow.id] ?? '',
                    placeholder: t('notePlaceholder'),
                    onChange: (next) => setNotes((cur) => ({ ...cur, [activeRow.id]: next })),
                    testId: 'hr-onboarding-peek-note',
                  }
                : null
            }
            errorMessage={
              approve.error || reject.error ? errorMessage(approve.error ?? reject.error) : null
            }
            actions={
              activeRow.status === 'pending'
                ? [
                    {
                      label: t('reject'),
                      variant: 'outline',
                      disabled: approve.isPending || reject.isPending,
                      loading: reject.isPending && reject.variables?.submissionId === activeRow.id,
                      onClick: () => reject.mutate({ submissionId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-onboarding-peek-reject',
                    },
                    {
                      label: t('approve'),
                      variant: 'default',
                      disabled: approve.isPending || reject.isPending,
                      loading: approve.isPending && approve.variables?.submissionId === activeRow.id,
                      onClick: () => approve.mutate({ submissionId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-onboarding-peek-approve',
                    },
                  ]
                : []
            }
          />
        );
      })() : null}
    </Card>
  );
}

export function HrOvertimeReviewQueue() {
  const t = useTranslations('hrEmployees.overtimeQueue');
  const th = useTranslations('hrEmployees');
  const tm = useTranslations('hrMy.overtime');
  const tc = useTranslations('hrAttendance.compOff');
  const f = useFormat();
  const [statusFilter, setStatusFilter] = useState<HrOvertimeStatus | ''>('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [approvalOtWarnings, setApprovalOtWarnings] = useState<readonly HrOtCapWarning[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const mountedRef = useMountedRef();

  const overtimeListOptions = orpc.hr.overtimeRequests.list.queryOptions({
    input: {
      limit: 100,
      ...(statusFilter ? { status: statusFilter } : {}),
    },
  });

  const q = useQuery({
    ...overtimeListOptions,
    ...ONCE,
  });

  const settingsQ = useQuery({
    ...orpc.hr.overtimeRequests.settings.get.queryOptions({ input: {} }),
    ...ONCE,
  });
  const requireL1 = settingsQ.data?.requireL1 ?? false;

  const restoreOvertimeNote = (requestId: string, note: string) => {
    setNotes((cur) => ({ ...cur, [requestId]: note }));
  };

  const clearOvertimeNote = (requestId: string) => {
    setNotes((cur) => {
      if (!(requestId in cur)) return cur;
      const next = { ...cur };
      delete next[requestId];
      return next;
    });
  };

  const setRequireL1 = useMutation({
    mutationFn: (next: boolean) => client.hr.overtimeRequests.settings.set({ requireL1: next }),
    onSuccess: async () => {
      await refreshHr();
      toast(th('toast.overtimeRuleUpdated'), 'success');
    },
    onError: (err) => {
      toast(th('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const approveL1 = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.overtimeRequests.approveL1({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrOvertimeRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.overtimeRequests.list.key(),
        queryKey: overtimeListOptions.queryKey,
        statusFilter,
        nextStatus: 'pending_final',
        previousNote: notes[vars.requestId],
        clearNote: () => clearOvertimeNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'pending_final',
          decisionNote: vars.note ?? row.decisionNote,
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreOvertimeNote,
        formatRollbackToast: (message) => th('toast.rollbackFailed', { message }),
      }),
    onSuccess: (res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      setApprovalOtWarnings(res?.otCapWarnings ?? []);
      toast(th('toast.overtimeL1Approved'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshHr();
    },
  });
  const approveFinal = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.overtimeRequests.approveFinal({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrOvertimeRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.overtimeRequests.list.key(),
        queryKey: overtimeListOptions.queryKey,
        statusFilter,
        nextStatus: 'approved',
        previousNote: notes[vars.requestId],
        clearNote: () => clearOvertimeNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'approved',
          decisionNote: vars.note ?? row.decisionNote,
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreOvertimeNote,
        formatRollbackToast: (message) => th('toast.rollbackFailed', { message }),
      }),
    onSuccess: (res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      setApprovalOtWarnings(res?.otCapWarnings ?? []);
      toast(th('toast.overtimeApproved'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshHr();
    },
  });
  const reject = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.overtimeRequests.reject({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrOvertimeRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.overtimeRequests.list.key(),
        queryKey: overtimeListOptions.queryKey,
        statusFilter,
        nextStatus: 'rejected',
        previousNote: notes[vars.requestId],
        clearNote: () => clearOvertimeNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'rejected',
          decisionNote: vars.note ?? row.decisionNote,
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreOvertimeNote,
        formatRollbackToast: (message) => th('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(th('toast.overtimeRejected'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshHr();
    },
  });
  const creditCompOff = useMutation({
    mutationFn: ({ requestId }: { requestId: string }) =>
      client.hr.overtimeRequests.creditCompOff({ requestId }),
    onSuccess: async () => {
      await refreshHr();
      toast(th('toast.compOffCredited'), 'success');
    },
    onError: (err) => {
      toast(th('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const rows: readonly HrOvertimeRequestView[] = q.data ?? [];
  const peek = useListPeekNav({
    items: rows,
    getId: (row) => row.id,
    containerRef: listRef,
    resetKey: statusFilter,
  });
  const activeRow = peek.activeItem;

  useEffect(() => {
    if (!approveL1.isPending) approveL1.reset?.();
    if (!approveFinal.isPending) approveFinal.reset?.();
    if (!reject.isPending) reject.reset?.();
  }, [activeRow?.id]);

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-overtime-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={requireL1 ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={requireL1}
            loading={setRequireL1.isPending}
            disabled={settingsQ.isPending || setRequireL1.isPending}
            onClick={() => setRequireL1.mutate(!requireL1)}
            data-testid="hr-overtime-require-l1-toggle"
          >
            {t('requireL1Label')}: {requireL1 ? t('requireL1On') : t('requireL1Off')}
          </Button>
          <NativeSelect
            className={PHONE_SELECT_TARGET}
            aria-label={t('filterLabel')}
            value={statusFilter}
            onChange={(ev) => {
              const nextStatus = (ev.target.value || '') as HrOvertimeStatus | '';
              startTransition(() => setStatusFilter(nextStatus));
            }}
            data-testid="hr-overtime-queue-filter"
          >
            <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
            {HR_OVERTIME_STATUSES.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {t(`statuses.${s}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      <p className="text-xs text-muted-foreground" data-testid="hr-overtime-require-l1-hint">
        {t('requireL1Hint')}
      </p>
      {setRequireL1.error && <ErrorText>{errorMessage(setRequireL1.error)}</ErrorText>}
      {approveL1.error && <ErrorText>{errorMessage(approveL1.error)}</ErrorText>}
      {approveFinal.error && <ErrorText>{errorMessage(approveFinal.error)}</ErrorText>}
      {reject.error && <ErrorText>{errorMessage(reject.error)}</ErrorText>}
      {creditCompOff.error && <ErrorText>{errorMessage(creditCompOff.error)}</ErrorText>}
      {approvalOtWarnings.length > 0 && (
        <HrOtCapWarningsBanner
          warnings={approvalOtWarnings}
          compact
          testId="hr-overtime-queue-approval-ot-warnings"
        />
      )}
      {q.isPending ? (
        <QueueCardsSkeleton rows={2} testId="hr-overtime-queue-skeleton" />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-overtime-queue-empty">
          {t('empty')}
        </p>
      ) : (
        <div ref={listRef} className="divide-y divide-border rounded-md bg-muted/30">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const pending = r.status === 'pending_l1' || r.status === 'pending_final';
            const selected = peek.selectedId === r.id;
            return (
              <div
                key={r.id}
                data-peek-row={r.id}
                data-selected={selected ? 'true' : undefined}
                onClick={(event) => peek.onRowClick(r.id, event)}
                className={cn(
                  'cursor-pointer space-y-2 p-3 text-sm transition-colors',
                  selected ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : 'hover:bg-muted/50',
                )}
                data-testid="hr-overtime-queue-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <span>
                      {f.date(r.workDate)} · {tm('hoursUnit', { hours: r.hours })}
                    </span>
                    <Badge variant="outline">{tm(`dayTypes.${r.dayType}`)}</Badge>
                    <Badge variant="warning" data-testid="hr-overtime-commentary-badge">
                      {t('commentaryBadge', { percent: String(r.multiplierPercent) })}
                    </Badge>
                    {!isTerminalOvertime(r.status) && r.exceedsMonthlyCap && (
                      <Badge variant="warning" data-testid="hr-overtime-monthly-cap-badge">
                        {t('monthlyCapBadge', { month: r.month, total: r.monthHoursTotal })}
                      </Badge>
                    )}
                    {!isTerminalOvertime(r.status) && r.exceedsDailyCap && (
                      <Badge variant="destructive" data-testid="hr-overtime-daily-cap-badge">
                        {t('dailyCapBadge', { total: r.dayHoursTotal })}
                      </Badge>
                    )}
                    {!isTerminalOvertime(r.status) && r.exceedsAnnualCap && (
                      <Badge variant="destructive" data-testid="hr-overtime-annual-cap-exceeded-badge">
                        {t('annualCapExceededBadge', {
                          total: r.yearHoursTotal ?? r.monthHoursTotal,
                          cap: String(r.annualCapHours ?? 200),
                        })}
                      </Badge>
                    )}
                    {!isTerminalOvertime(r.status) && !r.exceedsAnnualCap && r.nearAnnualCap && (
                      <Badge variant="warning" data-testid="hr-overtime-annual-cap-near-badge">
                        {t('annualCapNearBadge', {
                          total: r.yearHoursTotal ?? r.monthHoursTotal,
                          cap: String(r.annualCapHours ?? 200),
                        })}
                      </Badge>
                    )}
                    <Badge variant={r.status === 'approved' ? 'success' : r.status === 'rejected' ? 'destructive' : 'secondary'}>
                      {t(`statuses.${r.status}`)}
                    </Badge>
                    {r.creditToCompOff && (
                      <Badge variant="brand" data-testid="hr-overtime-compoff-badge">
                        {tm('compOffBadge')}
                      </Badge>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className={PHONE_TARGET}
                    data-peek-trigger={r.id}
                    data-testid="hr-overtime-queue-peek-btn"
                    aria-label={th('peek.inspectOf', { name: r.employeeName })}
                    onClick={() => peek.openPeek(r.id)}
                  >
                    {th('peek.inspect')}
                  </Button>
                </div>
                {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                {!isTerminalOvertime(r.status) && r.otCapWarnings && r.otCapWarnings.length > 0 && (
                  <HrOtCapWarningsBanner
                    warnings={r.otCapWarnings}
                    compact
                    testId={`hr-overtime-row-ot-warnings-${r.id}`}
                  />
                )}
                {pending && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className={`min-w-48 flex-1 ${PHONE_TARGET}`}
                      aria-label={t('notePlaceholder')}
                      placeholder={t('notePlaceholder')}
                      value={notes[r.id] ?? ''}
                      onChange={(ev) => setNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                      data-testid="hr-overtime-queue-note"
                    />
                    {r.status === 'pending_l1' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={approveL1.isPending && approveL1.variables?.requestId === r.id}
                        disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                        onClick={() => approveL1.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                        data-testid="hr-overtime-queue-approve-l1"
                      >
                        {t('approveL1')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveFinal.isPending && approveFinal.variables?.requestId === r.id}
                      disabled={
                        approveL1.isPending ||
                        approveFinal.isPending ||
                        reject.isPending ||
                        ((requireL1 || settingsQ.isPending) && r.status === 'pending_l1')
                      }
                      onClick={() => approveFinal.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-overtime-queue-approve-final"
                    >
                      {t('approveFinal')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={reject.isPending && reject.variables?.requestId === r.id}
                      disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                      onClick={() => reject.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-overtime-queue-reject"
                    >
                      {t('reject')}
                    </Button>
                  </div>
                )}
                {r.status === 'approved' && !r.creditToCompOff && (r.dayType === 'weekend' || r.dayType === 'holiday') && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={creditCompOff.isPending && creditCompOff.variables?.requestId === r.id}
                      disabled={creditCompOff.isPending}
                      onClick={() => creditCompOff.mutate({ requestId: r.id })}
                      data-testid="hr-overtime-queue-credit-compoff"
                    >
                      {tc('creditOtBtn')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {activeRow ? (() => {
        const pending = activeRow.status === 'pending_l1' || activeRow.status === 'pending_final';
        const note = notes[activeRow.id]?.trim() || undefined;
        return (
          <HrApprovalPeekSheet
            peek={peek}
            testId="hr-overtime-peek-sheet"
            title={activeRow.employeeName}
            description={`${f.date(activeRow.workDate)} · ${tm('hoursUnit', { hours: activeRow.hours })}`}
            badges={
              <>
                <Badge variant="outline">{tm(`dayTypes.${activeRow.dayType}`)}</Badge>
                <Badge variant="warning">{t('commentaryBadge', { percent: String(activeRow.multiplierPercent) })}</Badge>
                {!isTerminalOvertime(activeRow.status) && activeRow.exceedsMonthlyCap && (
                  <Badge variant="warning" data-testid="hr-overtime-peek-monthly-cap-badge">
                    {t('monthlyCapBadge', { month: activeRow.month, total: activeRow.monthHoursTotal })}
                  </Badge>
                )}
                {!isTerminalOvertime(activeRow.status) && activeRow.exceedsDailyCap && (
                  <Badge variant="destructive" data-testid="hr-overtime-peek-daily-cap-badge">
                    {t('dailyCapBadge', { total: activeRow.dayHoursTotal })}
                  </Badge>
                )}
                {!isTerminalOvertime(activeRow.status) && activeRow.exceedsAnnualCap && (
                  <Badge variant="destructive" data-testid="hr-overtime-peek-annual-cap-exceeded-badge">
                    {t('annualCapExceededBadge', {
                      total: activeRow.yearHoursTotal ?? activeRow.monthHoursTotal,
                      cap: String(activeRow.annualCapHours ?? 200),
                    })}
                  </Badge>
                )}
                {!isTerminalOvertime(activeRow.status) && !activeRow.exceedsAnnualCap && activeRow.nearAnnualCap && (
                  <Badge variant="warning" data-testid="hr-overtime-peek-annual-cap-near-badge">
                    {t('annualCapNearBadge', {
                      total: activeRow.yearHoursTotal ?? activeRow.monthHoursTotal,
                      cap: String(activeRow.annualCapHours ?? 200),
                    })}
                  </Badge>
                )}
                <Badge variant={activeRow.status === 'approved' ? 'success' : activeRow.status === 'rejected' ? 'destructive' : 'secondary'}>
                  {t(`statuses.${activeRow.status}`)}
                </Badge>
              </>
            }
            fields={[
              { label: th('peek.employee'), value: activeRow.employeeName },
              ...(activeRow.departmentName ? [{ label: th('peek.department'), value: activeRow.departmentName }] : []),
              { label: th('peek.status'), value: t(`statuses.${activeRow.status}`) },
              {
                label: tm('hours'),
                value: `${f.date(activeRow.workDate)} · ${tm('hoursUnit', { hours: activeRow.hours })}`,
                mono: true,
              },
              ...(activeRow.reason ? [{ label: th('peek.reason'), value: activeRow.reason, span2: true }] : []),
              ...(activeRow.decisionNote ? [{ label: th('peek.decisionNote'), value: activeRow.decisionNote, span2: true }] : []),
            ]}
            extraContent={
              !isTerminalOvertime(activeRow.status) && activeRow.otCapWarnings && activeRow.otCapWarnings.length > 0 ? (
                <HrOtCapWarningsBanner
                  warnings={activeRow.otCapWarnings}
                  testId="hr-overtime-peek-ot-warnings"
                />
              ) : undefined
            }
            noteSection={
              pending
                ? {
                    id: `hr-overtime-peek-note-${activeRow.id}`,
                    value: notes[activeRow.id] ?? '',
                    placeholder: t('notePlaceholder'),
                    onChange: (next) => setNotes((cur) => ({ ...cur, [activeRow.id]: next })),
                    testId: 'hr-overtime-peek-note',
                  }
                : null
            }
            errorMessage={
              approveL1.error || approveFinal.error || reject.error
                ? errorMessage(approveL1.error ?? approveFinal.error ?? reject.error)
                : null
            }
            actions={
              pending
                ? [
                    ...(activeRow.status === 'pending_l1'
                      ? [
                          {
                            label: t('approveL1'),
                            variant: 'outline' as const,
                            disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                            loading: approveL1.isPending && approveL1.variables?.requestId === activeRow.id,
                            onClick: () => approveL1.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                            testId: 'hr-overtime-peek-approve-l1',
                          },
                        ]
                      : []),
                    {
                      label: t('reject'),
                      variant: 'outline',
                      disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                      loading: reject.isPending && reject.variables?.requestId === activeRow.id,
                      onClick: () => reject.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-overtime-peek-reject',
                    },
                    {
                      label: t('approveFinal'),
                      variant: 'default',
                      disabled:
                        approveL1.isPending ||
                        approveFinal.isPending ||
                        reject.isPending ||
                        ((requireL1 || settingsQ.isPending) && activeRow.status === 'pending_l1'),
                      loading: approveFinal.isPending && approveFinal.variables?.requestId === activeRow.id,
                      onClick: () => approveFinal.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-overtime-peek-approve-final',
                    },
                  ]
                : []
            }
          />
        );
      })() : null}
    </Card>
  );
}
