// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12B (S12-2, #6671): Unified HR Approval Hub, Clean Operational Batch Approve,
// Ly AI Triage card, and Out-of-Office Approval Delegation panel inside /hr/attendance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_APPROVAL_HUB_KINDS,
  vietnamToday,
  type HrApprovalHubKind,
  type HrApprovalInboxItem,
  type HrApprovalsInboxResult,
  type HrApprovalTriageResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

const KNOWN_ITEM_STATUSES = [
  'pending',
  'pending_l1',
  'pending_final',
  'submitted',
  'approved',
  'rejected',
  'cancelled',
  'issued',
] as const;
type KnownItemStatus = (typeof KNOWN_ITEM_STATUSES)[number];
const KNOWN_ITEM_STATUS_SET = new Set<string>(KNOWN_ITEM_STATUSES);

function isKnownItemStatus(status: string): status is KnownItemStatus {
  return KNOWN_ITEM_STATUS_SET.has(status);
}

function itemKey(item: Pick<HrApprovalInboxItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function applyOptimisticApprovalHubDecision(
  current: HrApprovalsInboxResult,
  decidedKeys: ReadonlySet<string>,
): HrApprovalsInboxResult {
  if (decidedKeys.size === 0 || current.items.length === 0) return current;
  const removedItems = current.items.filter((item) => decidedKeys.has(itemKey(item)));
  if (removedItems.length === 0) return current;
  const nextItems = current.items.filter((item) => !decidedKeys.has(itemKey(item)));
  const removedClean = removedItems.filter((item) => item.isBatchEligible).length;
  const removedReview = removedItems.filter((item) => !item.isBatchEligible).length;
  const removedMfa = removedItems.filter((item) =>
    item.attentionFlags.includes('mfa_bank_excluded'),
  ).length;
  const removedDelegated = removedItems.filter((item) => item.viaDelegation).length;
  return {
    ...current,
    items: nextItems,
    counts: {
      total: Math.max(0, current.counts.total - removedItems.length),
      batchEligible: Math.max(0, current.counts.batchEligible - removedClean),
      needsReview: Math.max(0, current.counts.needsReview - removedReview),
      mfaExcluded: Math.max(0, current.counts.mfaExcluded - removedMfa),
      delegated: Math.max(0, current.counts.delegated - removedDelegated),
    },
  };
}

function HrApprovalHubInboxSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-hub-inbox-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-4 bg-muted px-3">
        <Skeleton className="h-3.5 w-5" />
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-3.5 w-20" />
        <Skeleton className="h-3.5 flex-1" />
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-3.5 w-28" />
      </div>
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-center gap-4 px-3 py-3">
          <Skeleton className="size-4 rounded" />
          <div className="w-32 space-y-1.5">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
          <Skeleton className="h-5 w-20 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-3/4" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-5 w-24 rounded-full" />
          <div className="flex gap-2">
            <Skeleton className="h-8 w-16 rounded-md" />
            <Skeleton className="h-8 w-16 rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

function HrApprovalDelegationsSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-hub-delegations-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-4 bg-muted px-3">
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="h-3.5 flex-1" />
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-3.5 w-20" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center gap-4 px-3 py-3">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 flex-1" />
          <Skeleton className="h-5 w-24 rounded-full" />
          <Skeleton className="h-8 w-20 rounded-md" />
        </div>
      ))}
    </div>
  );
}

type HubBatchVars = {
  items: Array<{ kind: HrApprovalHubKind; id: string }>;
  decision: 'approve' | 'reject';
  note?: string;
  mode: 'single' | 'batch';
  rowKey?: string;
};

export function HrApprovalHubPanel({
  legalEntityId,
  canManage,
  onChanged,
}: {
  legalEntityId?: string;
  canManage: boolean;
  onChanged?: () => Promise<void>;
}) {
  const t = useTranslations('hrAttendance.approvalHub');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [kindFilter, setKindFilter] = useState<HrApprovalHubKind | ''>('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [batchNote, setBatchNote] = useState('');
  const [batchSummary, setBatchSummary] = useState<string | null>(null);
  const [triageResult, setTriageResult] = useState<HrApprovalTriageResult | null>(null);

  const [delegatorUserId, setDelegatorUserId] = useState('');
  const [delegationEntityId, setDelegationEntityId] = useState('');
  const [delegateUserId, setDelegateUserId] = useState('');
  const [startsOn, setStartsOn] = useState(() => vietnamToday(new Date()));
  const [endsOn, setEndsOn] = useState(() => vietnamToday(new Date()));
  const [delegationNote, setDelegationNote] = useState('');

  const inboxInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(kindFilter ? { kind: kindFilter } : {}),
    limit: 100,
  };
  const inboxQueryOptions = orpc.hr.approvals.inbox.queryOptions({ input: inboxInput });
  const inboxQueryKey = inboxQueryOptions.queryKey;

  const inboxQ = useQuery({
    ...inboxQueryOptions,
    ...ONCE,
  });

  const delegationQ = useQuery({
    ...orpc.hr.approvals.delegation.list.queryOptions({
      input: { status: 'all', limit: 100 },
    }),
    ...ONCE,
  });

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.approvals.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.shifts.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
    ]);
    if (onChanged) await onChanged();
  };

  const batchMut = useMutation({
    mutationFn: (payload: HubBatchVars) =>
      client.hr.approvals.batchDecide({
        items: payload.items,
        decision: payload.decision,
        ...(payload.note ? { note: payload.note } : {}),
      }),
    onMutate: async (vars) => {
      const startedOrg = getCurrentOrg();
      const previousSelectedKeys = selectedKeys;
      const previousBatchNote = batchNote;
      const decidedKeys = new Set(vars.items.map((item) => `${item.kind}:${item.id}`));

      if (vars.mode === 'batch') {
        setSelectedKeys([]);
        setBatchNote('');
      } else {
        setSelectedKeys((prev) => prev.filter((k) => !decidedKeys.has(k)));
      }

      await queryClient.cancelQueries({ queryKey: orpc.hr.approvals.inbox.key() });
      if (getCurrentOrg() !== startedOrg) {
        return {
          previousInbox: undefined as HrApprovalsInboxResult | undefined,
          targetQueryKey: null as typeof inboxQueryKey | null,
          startedOrg,
          previousSelectedKeys,
          previousBatchNote,
        };
      }

      const previousInbox = queryClient.getQueryData<HrApprovalsInboxResult>(inboxQueryKey);
      if (previousInbox) {
        queryClient.setQueryData(
          inboxQueryKey,
          applyOptimisticApprovalHubDecision(previousInbox, decidedKeys),
        );
      }

      return {
        previousInbox,
        targetQueryKey: inboxQueryKey,
        startedOrg,
        previousSelectedKeys,
        previousBatchNote,
      };
    },
    onError: (err, _vars, context) => {
      const sameOrg = !context || context.startedOrg === getCurrentOrg();
      if (
        mountedRef.current &&
        sameOrg &&
        context?.previousInbox !== undefined &&
        context.targetQueryKey
      ) {
        queryClient.setQueryData(context.targetQueryKey, context.previousInbox);
      }
      if (mountedRef.current && sameOrg && context) {
        setSelectedKeys(context.previousSelectedKeys);
        setBatchNote(context.previousBatchNote);
      }
      if (sameOrg) {
        toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
      }
    },
    onSuccess: (res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      const summaryMessage =
        res.decision === 'approve'
          ? t('batchApprovedResult', { count: res.processedCount })
          : t('batchRejectedResult', { count: res.processedCount });
      if (mountedRef.current) {
        if (vars.mode === 'batch') {
          setSelectedKeys([]);
          setBatchNote('');
        }
        setBatchSummary(summaryMessage);
        setTriageResult(null);
      }
      toast(summaryMessage, 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await invalidateAll();
    },
  });

  const triageMut = useMutation({
    mutationFn: () =>
      client.hr.approvals.triage({
        ...(legalEntityId ? { legalEntityId } : {}),
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setTriageResult(res);
      }
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const createDelegationMut = useMutation({
    mutationFn: () =>
      client.hr.approvals.delegation.create({
        ...(effectiveDelegationEntityId ? { legalEntityId: effectiveDelegationEntityId } : {}),
        ...(canManage && delegatorUserId ? { delegatorUserId } : {}),
        delegateUserId,
        startsOn,
        endsOn,
        ...(delegationNote.trim() ? { note: delegationNote.trim() } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setDelegationNote('');
      }
      toast(t('toastDelegationCreated'), 'success');
      await invalidateAll();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const revokeDelegationMut = useMutation({
    mutationFn: (delegationId: string) =>
      client.hr.approvals.delegation.revoke({ delegationId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastDelegationRevoked'), 'success');
      await invalidateAll();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const items = useMemo(() => inboxQ.data?.items ?? [], [inboxQ.data?.items]);
  const inboxHasError = Boolean(inboxQ.isError || inboxQ.error);
  const delegationHasError = Boolean(delegationQ.isError || delegationQ.error);
  const counts = inboxQ.data?.counts ?? {
    total: 0,
    batchEligible: 0,
    needsReview: 0,
    mfaExcluded: 0,
    delegated: 0,
  };
  const cleanItems = useMemo(() => items.filter((item) => item.isBatchEligible), [items]);
  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const selectedItems = useMemo(
    () => cleanItems.filter((item) => selectedSet.has(itemKey(item))),
    [cleanItems, selectedSet],
  );

  useEffect(() => {
    const validCleanKeys = new Set(cleanItems.map(itemKey));
    setSelectedKeys((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((k) => validCleanKeys.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [cleanItems]);

  const memberOptions = useMemo(
    () => delegationQ.data?.memberOptions ?? [],
    [delegationQ.data?.memberOptions],
  );
  const managedEntities = useMemo(
    () => delegationQ.data?.managedEntities ?? [],
    [delegationQ.data?.managedEntities],
  );
  const showDelegationEntitySelect = !legalEntityId && managedEntities.length > 1;
  const effectiveDelegationEntityId =
    legalEntityId ??
    (managedEntities.some((e) => e.id === delegationEntityId)
      ? delegationEntityId
      : (managedEntities[0]?.id ?? ''));
  const delegations = delegationQ.data?.items ?? [];

  useEffect(() => {
    if (memberOptions.length === 0) return;
    if (!delegateUserId || (delegatorUserId && delegateUserId === delegatorUserId)) {
      const candidate = memberOptions.find((m) => m.userId !== delegatorUserId);
      setDelegateUserId(candidate?.userId ?? '');
    }
  }, [memberOptions, delegateUserId, delegatorUserId]);

  const toggleItem = (item: HrApprovalInboxItem) => {
    if (!item.isBatchEligible) return;
    const key = itemKey(item);
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const selectAllClean = () => {
    setSelectedKeys(cleanItems.map(itemKey));
  };

  const handleBatch = (decision: 'approve' | 'reject') => {
    if (selectedItems.length === 0) return;
    const trimmed = batchNote.trim();
    batchMut.mutate({
      items: selectedItems.map((i) => ({ kind: i.kind, id: i.id })),
      decision,
      mode: 'batch',
      ...(trimmed ? { note: trimmed } : {}),
    });
  };

  const handleCreateDelegation = (e: FormEvent) => {
    e.preventDefault();
    if (!delegateUserId) return;
    createDelegationMut.mutate();
  };

  const flagLabel = (flag: string): string => {
    if (flag === 'near_annual_ot_cap') return t('flags.nearAnnualOtCap');
    if (flag === 'exceeds_annual_ot_cap') return t('flags.exceedsAnnualOtCap');
    if (flag === 'exceeds_monthly_ot_cap') return t('flags.exceedsMonthlyOtCap');
    if (flag === 'exceeds_daily_ot_cap') return t('flags.exceedsDailyOtCap');
    if (flag === 'team_overlap') return t('flags.teamOverlap');
    if (flag === 'mfa_bank_excluded') return t('flags.mfaBankExcluded');
    if (flag === 'income_salary_excluded') return t('flags.incomeSalaryExcluded');
    if (flag === 'correction_unmatched') return t('flags.correctionUnmatched');
    return flag;
  };

  const kindLabel = (kind: HrApprovalHubKind): string => t(`kinds.${kind}`);
  const itemStatusLabel = (status: string): string =>
    isKnownItemStatus(status) ? t(`status.${status}`) : status;

  return (
    <div className="space-y-6" data-testid="hr-approval-hub-panel">
      {/* 1. Unified Operational Approval Inbox + Batch Actions */}
      <Card className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{t('title')}</h2>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('countTotal', { count: counts.total })}</Badge>
            <Badge variant="brand">{t('countClean', { count: counts.batchEligible })}</Badge>
            <Badge variant="warning">{t('countReview', { count: counts.needsReview })}</Badge>
            {counts.mfaExcluded > 0 && (
              <Badge variant="destructive">{t('countMfa', { count: counts.mfaExcluded })}</Badge>
            )}
            {counts.delegated > 0 && (
              <Badge variant="secondary">{t('countDelegated', { count: counts.delegated })}</Badge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Label htmlFor="hr-hub-kind-filter" className="text-xs text-muted-foreground">
                {t('kindFilterLabel')}
              </Label>
              <NativeSelect
                id="hr-hub-kind-filter"
                value={kindFilter}
                onChange={(e) => {
                  const next = e.target.value as HrApprovalHubKind | '';
                  startTransition(() => setKindFilter(next));
                }}
                className={`max-w-full ${PHONE_SELECT_TARGET}`}
                data-testid="hr-hub-kind-filter"
              >
                <NativeSelectOption value="">{t('allKinds')}</NativeSelectOption>
                {HR_APPROVAL_HUB_KINDS.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {kindLabel(k)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={cleanItems.length === 0}
              onClick={selectAllClean}
              data-testid="hr-hub-select-clean"
            >
              {t('selectCleanBtn', { count: cleanItems.length })}
            </Button>
            {selectedItems.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setSelectedKeys([])}
              >
                {t('clearSelectionBtn')}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="hr-hub-batch-note" className="sr-only">
              {t('batchNotePlaceholder')}
            </Label>
            <Input
              id="hr-hub-batch-note"
              aria-label={t('batchNotePlaceholder')}
              value={batchNote}
              onChange={(e) => setBatchNote(e.target.value)}
              placeholder={t('batchNotePlaceholder')}
              className={`w-56 ${PHONE_INPUT_TARGET}`}
              data-testid="hr-hub-batch-note"
            />
            <Button
              type="button"
              variant="default"
              size="sm"
              className={PHONE_TARGET}
              loading={batchMut.isPending && batchMut.variables?.mode === 'batch' && batchMut.variables?.decision === 'approve'}
              disabled={selectedItems.length === 0 || batchMut.isPending}
              onClick={() => handleBatch('approve')}
              data-testid="hr-hub-batch-approve"
            >
              {t('batchApproveBtn', { count: selectedItems.length })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={batchMut.isPending && batchMut.variables?.mode === 'batch' && batchMut.variables?.decision === 'reject'}
              disabled={selectedItems.length === 0 || batchMut.isPending}
              onClick={() => handleBatch('reject')}
              data-testid="hr-hub-batch-reject"
            >
              {t('batchRejectBtn', { count: selectedItems.length })}
            </Button>
          </div>
        </div>

        {batchSummary && (
          <p className="text-sm font-medium text-foreground" data-testid="hr-hub-batch-result">
            {batchSummary}
          </p>
        )}
        {batchMut.error && <ErrorText>{errorMessage(batchMut.error)}</ErrorText>}
        {inboxHasError && <LoadError error={inboxQ.error} refetch={inboxQ.refetch} isFetching={inboxQ.isFetching} />}

        {inboxHasError ? null : inboxQ.isLoading ? (
          <HrApprovalHubInboxSkeleton />
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-hub-empty">
            {t('emptyInbox')}
          </p>
        ) : (
          <DataTable
            stacked
            head={[
              t('colSelect'),
              t('colEmployee'),
              t('colKind'),
              t('colSummary'),
              t('colFlags'),
              t('colActions'),
            ]}
          >
            {items.map((item) => {
              const key = itemKey(item);
              const checked = selectedSet.has(key);
              const isMfaBank = item.attentionFlags.includes('mfa_bank_excluded');
              return (
                <TableRow key={key} data-testid={`hr-hub-row-${item.kind}-${item.id}`}>
                  <TableCell data-label={t('colSelect')}>
                    <label className={`inline-flex items-center justify-center max-md:min-w-11 ${PHONE_TARGET}`}>
                      <Checkbox
                        checked={checked}
                        disabled={!item.isBatchEligible}
                        aria-label={t('selectRowAria', { name: item.employeeName })}
                        onCheckedChange={() => toggleItem(item)}
                        data-testid={`hr-hub-check-${item.id}`}
                      />
                    </label>
                  </TableCell>
                  <TableCell data-label={t('colEmployee')} className="font-medium">
                    <div>{item.employeeName}</div>
                    {item.departmentName && (
                      <div className="text-xs text-muted-foreground">{item.departmentName}</div>
                    )}
                    {item.viaDelegation && item.delegatorName && (
                      <Badge variant="secondary" className="mt-1">
                        {t('delegatedBadge', { name: item.delegatorName })}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell data-label={t('colKind')}>
                    <Badge variant="outline">{kindLabel(item.kind)}</Badge>
                    <div className="mt-1 text-xs text-muted-foreground">{itemStatusLabel(item.status)}</div>
                  </TableCell>
                  <TableCell data-label={t('colSummary')} className="text-sm">
                    <div>{item.summary}</div>
                    <div className="text-xs text-muted-foreground">{f.dateTime(item.createdAt)}</div>
                  </TableCell>
                  <TableCell data-label={t('colFlags')}>
                    <div className="flex flex-wrap gap-1">
                      {item.isBatchEligible ? (
                        <Badge variant="brand">{t('cleanBadge')}</Badge>
                      ) : (
                        item.attentionFlags.map((flag) => (
                          <Badge
                            key={flag}
                            variant={flag === 'mfa_bank_excluded' ? 'destructive' : 'warning'}
                          >
                            {flagLabel(flag)}
                          </Badge>
                        ))
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colActions')}>
                    {isMfaBank ? (
                      <span className="text-xs text-muted-foreground">{t('mfaSingleHint')}</span>
                    ) : item.canCallerApprove ? (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={
                            batchMut.isPending &&
                            batchMut.variables?.mode === 'single' &&
                            batchMut.variables?.rowKey === key &&
                            batchMut.variables?.decision === 'approve'
                          }
                          disabled={batchMut.isPending}
                          onClick={() =>
                            batchMut.mutate({
                              items: [{ kind: item.kind, id: item.id }],
                              decision: 'approve',
                              mode: 'single',
                              rowKey: key,
                            })
                          }
                          data-testid={`hr-hub-approve-${item.id}`}
                        >
                          {t('approveBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={
                            batchMut.isPending &&
                            batchMut.variables?.mode === 'single' &&
                            batchMut.variables?.rowKey === key &&
                            batchMut.variables?.decision === 'reject'
                          }
                          disabled={batchMut.isPending}
                          onClick={() =>
                            batchMut.mutate({
                              items: [{ kind: item.kind, id: item.id }],
                              decision: 'reject',
                              mode: 'single',
                              rowKey: key,
                            })
                          }
                          data-testid={`hr-hub-reject-${item.id}`}
                        >
                          {t('rejectBtn')}
                        </Button>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">{t('noActionHint')}</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>
        )}
      </Card>

      {/* 2. Ly AI Triage Summary Card */}
      <Card className="space-y-3 p-4" data-testid="hr-hub-ly-triage-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">{t('lyTriageTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('lyTriageSubtitle')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={triageMut.isPending}
            onClick={() => triageMut.mutate()}
            data-testid="hr-hub-ly-triage-btn"
          >
            {t('lyTriageBtn')}
          </Button>
        </div>

        {triageMut.error && <ErrorText>{errorMessage(triageMut.error)}</ErrorText>}

        {triageResult && (
          <div className="space-y-2 rounded-md bg-muted/30 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{t('lyTaintedBadge')}</Badge>
              <Badge variant="brand">
                {t('countClean', { count: triageResult.cleanGroupCount })}
              </Badge>
              <Badge variant="warning">
                {t('countReview', { count: triageResult.needsReviewCount })}
              </Badge>
            </div>
            <p className="font-medium">{triageResult.summary}</p>
            {triageResult.cleanHighlights.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-muted-foreground">
                {triageResult.cleanHighlights.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
            {triageResult.reviewHighlights.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-muted-foreground">
                {triageResult.reviewHighlights.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>

      {/* 3. Out-of-Office Delegation Card */}
      <Card className="space-y-4 p-4" data-testid="hr-hub-delegation-card">
        <div>
          <h3 className="text-base font-semibold">{t('delegationTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('delegationSubtitle')}</p>
        </div>

        <form onSubmit={handleCreateDelegation} className="grid gap-3 md:grid-cols-5 md:items-end">
          {canManage && (
            <div className="space-y-1">
              <Label htmlFor="hr-del-delegator" className="text-xs">
                {t('delegatorLabel')}
              </Label>
              <NativeSelect
                id="hr-del-delegator"
                value={delegatorUserId}
                onChange={(e) => {
                  const nextDelegator = e.target.value;
                  setDelegatorUserId(nextDelegator);
                  if (nextDelegator && delegateUserId === nextDelegator) {
                    const candidate = memberOptions.find((m) => m.userId !== nextDelegator);
                    setDelegateUserId(candidate?.userId ?? '');
                  }
                }}
                className={`w-full max-w-full ${PHONE_SELECT_TARGET}`}
                data-testid="hr-del-delegator"
              >
                <NativeSelectOption value="">{t('delegatorSelfOption')}</NativeSelectOption>
                {memberOptions.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {m.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {showDelegationEntitySelect && (
            <div className="space-y-1">
              <Label htmlFor="hr-del-entity" className="text-xs">
                {t('delegationEntityLabel')}
              </Label>
              <NativeSelect
                id="hr-del-entity"
                value={effectiveDelegationEntityId}
                onChange={(e) => setDelegationEntityId(e.target.value)}
                className={`w-full max-w-full ${PHONE_SELECT_TARGET}`}
                data-testid="hr-del-entity"
              >
                {managedEntities.map((entity) => (
                  <NativeSelectOption key={entity.id} value={entity.id}>
                    {entity.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="hr-del-delegate" className="text-xs">
              {t('delegateLabel')}
            </Label>
            <NativeSelect
              id="hr-del-delegate"
              value={delegateUserId}
              onChange={(e) => setDelegateUserId(e.target.value)}
              className={`w-full max-w-full ${PHONE_SELECT_TARGET}`}
              data-testid="hr-del-delegate"
            >
              {memberOptions.map((m) => (
                <NativeSelectOption key={m.userId} value={m.userId}>
                  {m.displayName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor="hr-del-starts" className="text-xs">
              {t('startsOnLabel')}
            </Label>
            <Input
              id="hr-del-starts"
              type="date"
              value={startsOn}
              onChange={(e) => setStartsOn(e.target.value)}
              className={PHONE_INPUT_TARGET}
              data-testid="hr-del-starts"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="hr-del-ends" className="text-xs">
              {t('endsOnLabel')}
            </Label>
            <Input
              id="hr-del-ends"
              type="date"
              value={endsOn}
              onChange={(e) => setEndsOn(e.target.value)}
              className={PHONE_INPUT_TARGET}
              data-testid="hr-del-ends"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="hr-del-note" className="text-xs">
              {t('noteLabel')}
            </Label>
            <div className="flex gap-2">
              <Input
                id="hr-del-note"
                value={delegationNote}
                onChange={(e) => setDelegationNote(e.target.value)}
                placeholder={t('notePlaceholder')}
                className={PHONE_INPUT_TARGET}
                data-testid="hr-del-note"
              />
              <Button
                type="submit"
                variant="default"
                className={PHONE_TARGET}
                loading={createDelegationMut.isPending}
                disabled={!delegateUserId || createDelegationMut.isPending}
                data-testid="hr-del-create-btn"
              >
                {t('createDelegationBtn')}
              </Button>
            </div>
          </div>
        </form>

        {createDelegationMut.error && <ErrorText>{errorMessage(createDelegationMut.error)}</ErrorText>}
        {revokeDelegationMut.error && <ErrorText>{errorMessage(revokeDelegationMut.error)}</ErrorText>}
        {delegationHasError && <LoadError error={delegationQ.error} refetch={delegationQ.refetch} isFetching={delegationQ.isFetching} />}

        {delegationHasError ? null : delegationQ.isLoading ? (
          <HrApprovalDelegationsSkeleton />
        ) : delegations.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-del-empty">
            {t('emptyDelegations')}
          </p>
        ) : (
          <DataTable
            stacked
            head={[
              t('colDelegator'),
              t('colDelegate'),
              t('colWindow'),
              t('colStatus'),
              t('colActions'),
            ]}
          >
            {delegations.map((del) => (
              <TableRow key={del.id} data-testid={`hr-del-row-${del.id}`}>
                <TableCell data-label={t('colDelegator')} className="font-medium">{del.delegatorName}</TableCell>
                <TableCell data-label={t('colDelegate')}>{del.delegateName}</TableCell>
                <TableCell data-label={t('colWindow')} className="text-sm">
                  <div>
                    {del.startsOn} - {del.endsOn}
                  </div>
                  {del.note && <div className="text-xs text-muted-foreground">{del.note}</div>}
                </TableCell>
                <TableCell data-label={t('colStatus')}>
                  {del.status === 'revoked' ? (
                    <Badge variant="outline">{t('statusRevoked')}</Badge>
                  ) : del.isActiveToday ? (
                    <Badge variant="brand">{t('statusActiveToday')}</Badge>
                  ) : (
                    <Badge variant="secondary">{t('statusScheduled')}</Badge>
                  )}
                </TableCell>
                <TableCell data-label={t('colActions')}>
                  {del.status === 'active' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={revokeDelegationMut.isPending && revokeDelegationMut.variables === del.id}
                      disabled={revokeDelegationMut.isPending}
                      onClick={() => revokeDelegationMut.mutate(del.id)}
                      data-testid={`hr-del-revoke-${del.id}`}
                    >
                      {t('revokeBtn')}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {del.revokedAt ? f.dateTime(del.revokedAt) : ''}
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </Card>
    </div>
  );
}
