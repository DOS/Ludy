// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-3 (#12891, docs/plan/payroll.md Section 47):
// Unified Exception-First Time, OT & Pre-Payroll Freeze Workbench for /hr/attendance.
// Surfaces all 5 exception buckets (missing_checkout, geofence_kiosk_anomaly, attendance_correction,
// pending_overtime, timesheet_dispute) with inline 1-click actions, safe Batch Approve Clean,
// Ly 4 deterministic checks (llmCost: 0) + optional click-only metered brief (#1210 Vy-only compliant),
// Global (ludy.so) Art. 107 suppression + org timezone awareness, and sticky Pre-Payroll Handoff Strip
// directly into Stage 42 HrGuidedPayrollWizard Step 2.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { startTransition, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_EXCEPTION_BUCKETS,
  HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
  HR_TIMESHEET_NOTE_MAX,
  type HrAdminAttendanceRow,
  type HrAttendanceAdjust,
  type HrAttendanceExceptionBucket,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceWorkbenchAiMode,
  type HrAttendanceWorkbenchCheck,
  type HrAttendanceWorkbenchCheckSeverity,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { scrollAndHighlightTarget } from './hr-scroll-arrival.ts';
import {
  isoToLocalDateTimeInTimeZone,
  localDateTimeInTimeZoneToIso,
} from '../hr-timesheet-freeze-panel.tsx';
import { DataTable, Empty, ErrorText, LoadError } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const WORKBENCH_PHONE_BTN = cn(PHONE_TARGET, 'max-md:min-w-11');
const WORKBENCH_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_MS = 86_400_000;

export type WorkbenchBucketFilter = 'all' | HrAttendanceExceptionBucket;

export interface AttendanceWorkbenchDeepLink {
  viewExceptions: boolean;
  focusFreeze: boolean;
  month: string | null;
}

/** Parses Vy watch deep-link query params (`?view=exceptions&focus=freeze&month=YYYY-MM`). */
export function resolveAttendanceWorkbenchDeepLink(search: string): AttendanceWorkbenchDeepLink {
  const qs = new URLSearchParams(search);
  const rawMonth = qs.get('month')?.trim() ?? '';
  return {
    viewExceptions: qs.get('view') === 'exceptions',
    focusFreeze: qs.get('focus') === 'freeze',
    month: WORKBENCH_MONTH_RE.test(rawMonth) ? rawMonth : null,
  };
}

/** Builds a safe in-app href into Stage 42 `HrGuidedPayrollWizard` Step 2. */
export function buildGuidedPayrollStep2Href(
  slug: string | undefined,
  payrollRunId: string | null | undefined,
  scope?: { month?: string | null | undefined; legalEntityId?: string | null | undefined },
): string {
  const trimmedSlug = slug?.trim() ?? '';
  const basePath = trimmedSlug ? `/${encodeURIComponent(trimmedSlug)}/hr/payroll` : '/hr/payroll';
  const params = new URLSearchParams({ mode: 'guided', step: '2' });
  if (payrollRunId && payrollRunId.trim() !== '') {
    params.set('runId', payrollRunId.trim());
  }
  if (scope?.month && WORKBENCH_MONTH_RE.test(scope.month.trim())) {
    params.set('month', scope.month.trim());
  }
  if (scope?.legalEntityId && scope.legalEntityId.trim() !== '') {
    params.set('legalEntityId', scope.legalEntityId.trim());
  }
  return `${basePath}?${params.toString()}`;
}

/** Formats an ISO timestamp as `HH:mm` in the org's IANA timezone without hardcoded offsets. */
export function formatTimeInTimeZone(
  iso: string | null | undefined,
  timeZone: string,
): string {
  const local = isoToLocalDateTimeInTimeZone(iso, timeZone);
  return local ? local.slice(11, 16) : '';
}

/** Selects clean batch-eligible correction & overtime IDs (capped at server batch max). */
export function selectCleanBatchWorkbenchItems(
  items: readonly HrAttendanceExceptionWorkbenchItem[],
): { correctionIds: string[]; overtimeIds: string[]; total: number } {
  const correctionIds: string[] = [];
  const overtimeIds: string[] = [];
  const seenCorr = new Set<string>();
  const seenOt = new Set<string>();
  for (const item of items) {
    if (correctionIds.length + overtimeIds.length >= HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS) break;
    if (!item.batchEligible || !item.canAct || item.isSelf) continue;
    if (item.bucket === 'attendance_correction' && !seenCorr.has(item.sourceId)) {
      seenCorr.add(item.sourceId);
      correctionIds.push(item.sourceId);
    } else if (item.bucket === 'pending_overtime' && !seenOt.has(item.sourceId)) {
      seenOt.add(item.sourceId);
      overtimeIds.push(item.sourceId);
    }
  }
  return {
    correctionIds,
    overtimeIds,
    total: correctionIds.length + overtimeIds.length,
  };
}

/** Filters workbench items by active bucket pill and free-text query. */
export function filterWorkbenchItems(
  items: readonly HrAttendanceExceptionWorkbenchItem[],
  activeBucket: WorkbenchBucketFilter,
  query: string,
): HrAttendanceExceptionWorkbenchItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (activeBucket !== 'all' && item.bucket !== activeBucket) return false;
    if (!q) return true;
    const haystack = [
      item.employeeName,
      item.departmentName ?? '',
      item.workLocationName ?? '',
      item.workDate ?? '',
      item.status,
      item.anomalyKind ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export type FillCheckoutLogMeta = Pick<
  HrAdminAttendanceRow,
  'checkedInAt' | 'checkInMethod' | 'updatedAt'
>;

/** Resolves a check-out wall-clock HH:MM into a UTC ISO instant in the org's IANA timezone, disambiguating DST fall-back repeated hours before treating earlier wall-clock times as overnight. */
export function resolveCheckoutTimestampInTimeZone(args: {
  baseDate: string;
  checkInHhmm: string;
  checkoutHhmm: string;
  timeZone: string;
  checkedInAtIso?: string | null | undefined;
}): string | null {
  const cleanOut = args.checkoutHhmm.trim();
  if (!args.baseDate || !/^\d{2}:\d{2}$/.test(cleanOut)) return null;
  const checkInHhmm = args.checkInHhmm.trim();
  const nextDayDate = new Date(Date.parse(`${args.baseDate}T12:00:00Z`) + DAY_MS)
    .toISOString()
    .slice(0, 10);
  const inIso = args.checkedInAtIso ?? null;
  const inMs = inIso ? Date.parse(inIso) : Number.NaN;

  // Before treating an earlier wall-clock time as overnight, check if baseDate has a repeated
  // DST fall-back instant (e.g. 01:50 EDT -> 01:10 EST = +20 min on the same calendar day).
  const sameDayWall = `${args.baseDate}T${cleanOut}`;
  const sameDayIso = localDateTimeInTimeZoneToIso(sameDayWall, args.timeZone);
  let checkedOutAt: string | null = null;
  if (sameDayIso && Number.isFinite(inMs)) {
    const sameDayMs = Date.parse(sameDayIso);
    if (Number.isFinite(sameDayMs) && sameDayMs >= inMs) {
      checkedOutAt = sameDayIso;
    } else if (Number.isFinite(sameDayMs)) {
      for (const offsetMinutes of [30, 60]) {
        const candidateIso = new Date(sameDayMs + offsetMinutes * 60_000).toISOString();
        if (
          Date.parse(candidateIso) >= inMs &&
          isoToLocalDateTimeInTimeZone(candidateIso, args.timeZone) === sameDayWall
        ) {
          checkedOutAt = candidateIso;
          break;
        }
      }
    }
  }

  if (!checkedOutAt) {
    const isOvernight = /^\d{2}:\d{2}$/.test(checkInHhmm) && cleanOut < checkInHhmm;
    const targetDate = isOvernight ? nextDayDate : args.baseDate;
    checkedOutAt =
      targetDate === args.baseDate
        ? sameDayIso
        : localDateTimeInTimeZoneToIso(`${targetDate}T${cleanOut}`, args.timeZone);
  }
  if (!checkedOutAt) return null;

  // Guard against sub-minute check-in seconds producing checkedOutAt < checkedInAt.
  if (inIso && Number.isFinite(inMs)) {
    const outMs = Date.parse(checkedOutAt);
    if (Number.isFinite(outMs) && outMs < inMs) {
      if (cleanOut === checkInHhmm) {
        checkedOutAt = inIso;
      } else {
        const nextDayIso = localDateTimeInTimeZoneToIso(`${nextDayDate}T${cleanOut}`, args.timeZone);
        if (nextDayIso && Date.parse(nextDayIso) >= inMs) {
          checkedOutAt = nextDayIso;
        } else {
          return null;
        }
      }
    }
  }

  return checkedOutAt;
}

/** Builds an `hr.attendance.adjust` payload to fill a missing check-out in the org's IANA timezone (overnight-safe). */
export function buildFillCheckoutAdjustInput(args: {
  item: Pick<
    HrAttendanceExceptionWorkbenchItem,
    'employeeId' | 'workDate' | 'checkedInAt'
  >;
  checkoutTime: string;
  note: string;
  timeZone: string;
  existingLog?: FillCheckoutLogMeta | null | undefined;
}): HrAttendanceAdjust | null {
  const workDate = args.item.workDate;
  const cleanOut = args.checkoutTime.trim();
  if (!workDate || !/^\d{2}:\d{2}$/.test(cleanOut)) return null;
  const effectiveCheckedInAt = args.existingLog?.checkedInAt ?? args.item.checkedInAt;
  const checkInLocal = isoToLocalDateTimeInTimeZone(effectiveCheckedInAt, args.timeZone);
  // Server derives work_date in Vietnam time (+07:00), which can be 1 day ahead for Global orgs west of VN.
  // Anchor check-out to the org-local calendar date of check-in whenever a check-in timestamp exists.
  const baseDate = checkInLocal.length >= 10 ? checkInLocal.slice(0, 10) : workDate;
  const checkInHhmm = checkInLocal.length >= 16 ? checkInLocal.slice(11, 16) : '';
  const checkedOutAt = resolveCheckoutTimestampInTimeZone({
    baseDate,
    checkInHhmm,
    checkoutHhmm: cleanOut,
    timeZone: args.timeZone,
    checkedInAtIso: effectiveCheckedInAt,
  });
  if (!checkedOutAt) return null;

  const trimmedNote = args.note.trim();
  return {
    employeeId: args.item.employeeId,
    workDate,
    checkedInAt: effectiveCheckedInAt,
    checkedOutAt,
    checkInMethod: args.existingLog?.checkInMethod ?? 'manual',
    status: 'adjusted',
    // Send optimistic concurrency guard when the log's updatedAt snapshot was loaded.
    ...(args.existingLog?.updatedAt ? { expectedUpdatedAt: args.existingLog.updatedAt } : {}),
    // Omit note when left blank so hr.attendance.adjust never erases an existing log note.
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

function checkSeverityVariant(
  severity: HrAttendanceWorkbenchCheckSeverity,
): 'success' | 'warning' | 'destructive' {
  if (severity === 'block') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'success';
}

function aiModeBadgeVariant(
  mode: HrAttendanceWorkbenchAiMode,
): 'proposal' | 'outline' | 'secondary' | 'warning' {
  if (mode === 'used') return 'proposal';
  if (mode === 'over_budget' || mode === 'rate_limited') return 'warning';
  if (mode === 'not_requested') return 'secondary';
  return 'outline';
}

function bucketBadgeVariant(
  bucket: HrAttendanceExceptionBucket,
): 'destructive' | 'warning' | 'brand' | 'secondary' | 'outline' {
  switch (bucket) {
    case 'missing_checkout':
      return 'destructive';
    case 'geofence_kiosk_anomaly':
      return 'warning';
    case 'attendance_correction':
      return 'secondary';
    case 'pending_overtime':
      return 'brand';
    case 'timesheet_dispute':
      return 'destructive';
  }
}

function WorkbenchSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid="hr-workbench-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap gap-2">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-9 w-28 rounded-full" />
        ))}
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex items-center gap-4 px-3 py-3">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-24 rounded-full" />
            <Skeleton className="h-4 flex-1" />
            <Skeleton className="h-8 w-20 rounded-md" />
          </div>
        ))}
      </div>
    </div>
  );
}

export interface HrAttendanceExceptionWorkbenchPanelProps {
  id?: string | undefined;
  slug?: string | undefined;
  legalEntityId?: string | undefined;
  month: string;
  focusFreeze?: boolean | undefined;
  highlightArrival?: boolean | undefined;
  arrivalHandledRef?: { current: boolean } | undefined;
  attendanceLogs?:
    | ReadonlyArray<
        Pick<
          HrAdminAttendanceRow,
          'id' | 'employeeId' | 'workDate' | 'checkedInAt' | 'checkInMethod' | 'updatedAt'
        >
      >
    | undefined;
  onOpenTimesheetTab?: (() => void) | undefined;
  onWorkbenchData?: ((data: HrAttendanceExceptionWorkbenchReadResult) => void) | undefined;
  onChanged?: (() => Promise<void> | void) | undefined;
}

export function HrAttendanceExceptionWorkbenchPanel({
  id = 'hr-attendance-exception-workbench',
  slug,
  legalEntityId,
  month,
  focusFreeze = false,
  highlightArrival = false,
  arrivalHandledRef: arrivalHandledRefProp,
  attendanceLogs,
  onOpenTimesheetTab,
  onWorkbenchData,
  onChanged,
}: HrAttendanceExceptionWorkbenchPanelProps) {
  const uid = useId();
  const t = useTranslations('hrAttendance.exceptionWorkbench');
  const f = useFormat();
  const lang: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const [activeBucket, setActiveBucket] = useState<WorkbenchBucketFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchResult, setBatchResult] =
    useState<HrAttendanceExceptionWorkbenchBatchApproveCleanResult | null>(null);
  const [lyBriefResult, setLyBriefResult] =
    useState<HrAttendanceExceptionWorkbenchBriefResult | null>(null);

  // Inline Fill Missing Check-out state (captures updatedAt & checkInMethod snapshot keyed by targetId)
  const [fillTargetId, setFillTargetId] = useState<string | null>(null);
  const [fillTargetMetaState, setFillTargetMetaState] = useState<{
    targetId: string;
    meta: FillCheckoutLogMeta;
  } | null>(null);
  const fillTargetMeta =
    fillTargetId !== null && fillTargetMetaState?.targetId === fillTargetId
      ? fillTargetMetaState.meta
      : null;
  const [fillTime, setFillTime] = useState('17:30');
  const [fillNote, setFillNote] = useState('');

  // Inline Resolve Timesheet Dispute state
  const [disputeTargetId, setDisputeTargetId] = useState<string | null>(null);
  const [disputeNote, setDisputeNote] = useState('');
  const [disputeReconfirm, setDisputeReconfirm] = useState(false);
  const [disputeNotifyEmployee, setDisputeNotifyEmployee] = useState(false);

  // Inline Force Lock prompt state on Pre-Payroll Handoff Strip
  const [forceLockPeriodId, setForceLockPeriodId] = useState<string | null>(null);
  const [forceLockNote, setForceLockNote] = useState('');

  const containerRef = useRef<HTMLDivElement>(null);
  const handoffStripRef = useRef<HTMLDivElement>(null);
  const localArrivalHandledRef = useRef(false);
  const effectiveArrivalHandledRef = arrivalHandledRefProp ?? localArrivalHandledRef;

  const scopeKey = `${slug ?? ''}|${legalEntityId ?? ''}|${month}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const briefVersionRef = useRef(0);

  // Reset all transient workbench state on org, entity, or month change.
  useEffect(() => {
    briefVersionRef.current += 1;
    setActiveBucket('all');
    setSearchQuery('');
    setBatchConfirmOpen(false);
    setBatchResult(null);
    setLyBriefResult(null);
    setFillTargetId(null);
    setFillTargetMetaState(null);
    setFillTime('17:30');
    setFillNote('');
    setDisputeTargetId(null);
    setDisputeNote('');
    setDisputeReconfirm(false);
    setDisputeNotifyEmployee(false);
    setForceLockPeriodId(null);
    setForceLockNote('');
  }, [scopeKey]);

  const workbenchQ = useQuery({
    ...orpc.hr.attendance.exceptionWorkbench.read.queryOptions({
      input: {
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const data = workbenchQ.data;
  const onWorkbenchDataRef = useRef(onWorkbenchData);
  onWorkbenchDataRef.current = onWorkbenchData;

  useEffect(() => {
    if (data) {
      onWorkbenchDataRef.current?.(data);
    }
  }, [data]);

  // Handle Vy watch deep-link scroll arrival once per page arrival (never re-stealing focus on month/entity change).
  useEffect(() => {
    if (effectiveArrivalHandledRef.current) return;
    if (focusFreeze && handoffStripRef.current) {
      effectiveArrivalHandledRef.current = true;
      scrollAndHighlightTarget(handoffStripRef.current, { focus: true });
      return;
    }
    if (highlightArrival && !focusFreeze && containerRef.current) {
      effectiveArrivalHandledRef.current = true;
      scrollAndHighlightTarget(containerRef.current, { focus: true });
    }
  }, [highlightArrival, focusFreeze, data !== undefined, effectiveArrivalHandledRef]);

  const aiStatusQ = useQuery({
    ...orpc.hr.attendance.exceptionWorkbench.aiStatus.queryOptions({
      input: {
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: Boolean(data),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // 4 deterministic checks (`checksOnly: true`, `llmCost: 0`) run automatically without any LLM call.
  const deterministicChecksQ = useQuery({
    ...orpc.hr.attendance.exceptionWorkbench.brief.queryOptions({
      input: {
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
        lang,
        checksOnly: true,
      },
    }),
    enabled: Boolean(data),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const invalidateAll = async () => {
    briefVersionRef.current += 1;
    setLyBriefResult(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.overtimeRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.kiosk.offlinePunch.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.timesheetPeriod.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.approvals.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.today.key() }),
      onChanged?.(),
    ]);
  };

  const inlineDecisionMut = useMutation({
    mutationFn: async (vars: {
      item: HrAttendanceExceptionWorkbenchItem;
      decision: 'approve' | 'reject';
    }) => {
      const { item, decision } = vars;
      if (item.bucket === 'attendance_correction') {
        if (decision === 'reject') {
          return client.hr.attendance.corrections.reject({ requestId: item.sourceId });
        }
        if (item.status === 'pending' || item.status === 'pending_l1') {
          return client.hr.attendance.corrections.approveL1({ requestId: item.sourceId });
        }
        return client.hr.attendance.corrections.approveFinal({ requestId: item.sourceId });
      }
      if (item.bucket === 'pending_overtime') {
        if (decision === 'reject') {
          return client.hr.overtimeRequests.reject({ requestId: item.sourceId });
        }
        if (item.status === 'pending' || item.status === 'pending_l1') {
          return client.hr.overtimeRequests.approveL1({ requestId: item.sourceId });
        }
        return client.hr.overtimeRequests.approveFinal({ requestId: item.sourceId });
      }
      if (item.bucket === 'geofence_kiosk_anomaly') {
        if (item.anomalyKind === 'kiosk_offline_pending') {
          return client.hr.kiosk.offlinePunch.decide({
            ids: [item.sourceId],
            decision,
          });
        }
        return client.hr.attendance.decideException({
          logId: item.sourceId,
          decision: decision === 'approve' ? 'approved' : 'rejected',
        });
      }
      throw new Error(`Unsupported inline decision bucket: ${item.bucket}`);
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      const isL1Step =
        vars.decision === 'approve' &&
        (vars.item.bucket === 'attendance_correction' ||
          vars.item.bucket === 'pending_overtime') &&
        (vars.item.status === 'pending' || vars.item.status === 'pending_l1');
      toast(
        vars.decision === 'reject'
          ? t('toasts.rejected', { name: vars.item.employeeName })
          : isL1Step
            ? t('toasts.approvedL1', { name: vars.item.employeeName })
            : t('toasts.approved', { name: vars.item.employeeName }),
        'success',
      );
      await invalidateAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  // Fallback log-metadata lookup when Fill Check-out opens before parent attendanceLogs loaded
  // or when the parent attendanceLogs list does not contain the target row.
  const fillMetaListQ = useQuery({
    ...orpc.hr.attendance.list.queryOptions({
      input: {
        month: data?.month ?? month,
        ...(data?.legalEntityId ? { legalEntityId: data.legalEntityId } : {}),
        anomaliesOnly: false,
      },
    }),
    enabled: Boolean(
      fillTargetId &&
        fillTargetMeta === null &&
        data?.viewerCapability === 'admin',
    ),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Derive matching row synchronously to avoid a 1-frame missing-row error flicker while still
  // capturing the snapshot once in fillTargetMeta so concurrent edits trigger HR_ATTENDANCE_CONFLICT.
  const matchedFillMeta = useMemo<FillCheckoutLogMeta | null>(() => {
    if (!fillTargetId || !data) return null;
    const targetItem = data.items.find((i) => i.id === fillTargetId);
    if (!targetItem) return null;
    const findMatch = (
      rows:
        | ReadonlyArray<
            Pick<
              HrAdminAttendanceRow,
              'id' | 'employeeId' | 'workDate' | 'checkedInAt' | 'checkInMethod' | 'updatedAt'
            >
          >
        | undefined,
    ) =>
      rows?.find(
        (row) =>
          row.id === targetItem.sourceId ||
          (row.employeeId === targetItem.employeeId && row.workDate === targetItem.workDate),
      );
    const matched = findMatch(attendanceLogs) ?? findMatch(fillMetaListQ.data?.logs);
    if (!matched) return null;
    return {
      checkedInAt: matched.checkedInAt,
      checkInMethod: matched.checkInMethod,
      updatedAt: matched.updatedAt,
    };
  }, [attendanceLogs, data, fillMetaListQ.data?.logs, fillTargetId]);

  useEffect(() => {
    if (!fillTargetId || fillTargetMeta !== null || !matchedFillMeta) return;
    setFillTargetMetaState({ targetId: fillTargetId, meta: matchedFillMeta });
  }, [fillTargetId, fillTargetMeta, matchedFillMeta]);

  const effectiveFillMeta = fillTargetMeta ?? matchedFillMeta;
  const fillMetaMissing =
    effectiveFillMeta === null &&
    !fillMetaListQ.isLoading &&
    !fillMetaListQ.isFetching &&
    (fillMetaListQ.isError || fillMetaListQ.isFetched);

  const fillCheckoutMut = useMutation({
    mutationFn: (vars: { item: HrAttendanceExceptionWorkbenchItem; payload: HrAttendanceAdjust }) =>
      client.hr.attendance.adjust(vars.payload),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setFillTargetId(null);
      setFillTargetMetaState(null);
      setFillNote('');
      toast(t('toasts.checkoutFilled', { name: vars.item.employeeName }), 'success');
      await invalidateAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      const code = (err as { code?: string } | null)?.code;
      if (code === 'HR_ATTENDANCE_CONFLICT') {
        setFillTargetId(null);
        setFillTargetMetaState(null);
        toast(t('toasts.checkoutConflict'), 'error');
        void invalidateAll();
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const resolveDisputeMut = useMutation({
    mutationFn: (vars: {
      item: HrAttendanceExceptionWorkbenchItem;
      resolutionNote: string;
      requireReconfirm: boolean;
      notifyEmployee: boolean;
    }) =>
      client.hr.timesheetPeriod.resolveDispute({
        confirmationId: vars.item.sourceId,
        resolutionNote: vars.resolutionNote,
        requireReconfirm: vars.requireReconfirm,
        notifyEmployee: vars.notifyEmployee,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setDisputeTargetId(null);
      setDisputeNote('');
      setDisputeReconfirm(false);
      setDisputeNotifyEmployee(false);
      toast(t('toasts.disputeResolved', { name: vars.item.employeeName }), 'success');
      await invalidateAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const batchApproveMut = useMutation({
    mutationFn: (vars: {
      month: string;
      legalEntityId?: string | undefined;
      correctionIds: string[];
      overtimeIds: string[];
    }) =>
      client.hr.attendance.exceptionWorkbench.batchApproveClean({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        correctionIds: vars.correctionIds,
        overtimeIds: vars.overtimeIds,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg(), scopeKey: scopeKeyRef.current }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx && (ctx.startedOrg !== getCurrentOrg() || ctx.scopeKey !== scopeKeyRef.current)) return;
      setBatchConfirmOpen(false);
      setBatchResult(res);
      const approvedTotal = res.approvedCorrectionIds.length + res.approvedOvertimeIds.length;
      toast(
        t('toasts.batchDone', {
          approved: String(approvedTotal),
          skipped: String(res.skipped.length),
        }),
        'success',
      );
      await invalidateAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const generateBriefMut = useMutation({
    mutationFn: () =>
      client.hr.attendance.exceptionWorkbench.brief({
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
        lang,
        withAi: true,
      }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      scopeKey: scopeKeyRef.current,
      version: briefVersionRef.current,
    }),
    onSuccess: (res, _vars, ctx) => {
      if (
        ctx &&
        (ctx.startedOrg !== getCurrentOrg() ||
          ctx.scopeKey !== scopeKeyRef.current ||
          ctx.version !== briefVersionRef.current)
      ) {
        return;
      }
      setLyBriefResult(res);
    },
    onError: (err, _vars, ctx) => {
      if (
        ctx &&
        (ctx.startedOrg !== getCurrentOrg() ||
          ctx.scopeKey !== scopeKeyRef.current ||
          ctx.version !== briefVersionRef.current)
      ) {
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const publishTimesheetMut = useMutation({
    mutationFn: (vars: { legalEntityId?: string | undefined; month: string }) =>
      client.hr.timesheetPeriod.publish({
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        month: vars.month,
        notifyEmployees: false,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('toasts.timesheetPublished', { month: vars.month }), 'success');
      await invalidateAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const lockTimesheetMut = useMutation({
    mutationFn: (vars: { periodId: string; forceLock: boolean; lockNote?: string | undefined }) =>
      client.hr.timesheetPeriod.lock({
        periodId: vars.periodId,
        forceLock: vars.forceLock,
        ...(vars.lockNote ? { lockNote: vars.lockNote } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg(), scopeKey: scopeKeyRef.current }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && (ctx.startedOrg !== getCurrentOrg() || ctx.scopeKey !== scopeKeyRef.current)) return;
      setForceLockPeriodId(null);
      setForceLockNote('');
      toast(t('toasts.timesheetLocked', { month }), 'success');
      await invalidateAll();
    },
    onError: (err, vars, ctx) => {
      if (ctx && (ctx.startedOrg !== getCurrentOrg() || ctx.scopeKey !== scopeKeyRef.current)) return;
      const code = (err as { code?: string } | null)?.code;
      if (code === 'HR_TIMESHEET_LOCK_BLOCKED') {
        setForceLockPeriodId(vars.periodId);
        toast(t('toasts.forceLockNeeded'), 'error');
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const visibleItems = useMemo(
    () => filterWorkbenchItems(data?.items ?? [], activeBucket, deferredSearch),
    [data?.items, activeBucket, deferredSearch],
  );

  const cleanBatch = useMemo(
    () => selectCleanBatchWorkbenchItems(data?.items ?? []),
    [data?.items],
  );

  const checks: readonly HrAttendanceWorkbenchCheck[] =
    lyBriefResult?.checks ?? deterministicChecksQ.data?.checks ?? [];

  const isGlobalPack = data?.isGlobalPack ?? false;
  const orgTimezone = data?.orgTimezone ?? 'Asia/Ho_Chi_Minh';
  const prePayroll = data?.prePayrollReadiness;
  const isAdmin = data?.viewerCapability === 'admin';

  const pillDefs: ReadonlyArray<{ id: WorkbenchBucketFilter; count: number }> = [
    { id: 'all', count: data?.counts.total ?? 0 },
    ...HR_ATTENDANCE_EXCEPTION_BUCKETS.map((bucket) => ({
      id: bucket,
      count: data?.counts[bucket] ?? 0,
    })),
  ];

  const renderItemStatusLabel = (status: string): string => {
    switch (status) {
      case 'pending':
      case 'pending_l1':
      case 'pending_final':
      case 'missing_checkout':
      case 'disputed':
      case 'out_of_zone':
      case 'unverified':
      case 'adjusted':
      case 'present':
      case 'half_day':
      case 'absent':
      case 'on_leave':
        return t(`item.statuses.${status}`);
      default:
        return status;
    }
  };

  return (
    <section
      ref={containerRef}
      id={id}
      tabIndex={-1}
      className="space-y-4 outline-none print:hidden"
      aria-labelledby={`${uid}-heading`}
      data-testid="hr-attendance-exception-workbench"
      data-localization-pack={data?.localizationPack ?? ''}
    >
      <Card className="block space-y-4 p-4">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={`${uid}-heading`} className="text-base font-semibold text-foreground">
                {t('title')}
              </h2>
              <Badge variant="brand">{t('exceptionsOnlyBadge')}</Badge>
              {data && (
                <Badge variant="outline" data-testid="hr-workbench-timezone-badge">
                  {t('timezoneBadge', { timeZone: orgTimezone })}
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {cleanBatch.total > 0 && (
              <Button
                type="button"
                size="sm"
                className={WORKBENCH_PHONE_BTN}
                disabled={batchApproveMut.isPending}
                onClick={() => setBatchConfirmOpen((prev) => !prev)}
                data-testid="hr-workbench-batch-approve-btn"
              >
                {t('batch.approveCleanBtn', { count: String(cleanBatch.total) })}
              </Button>
            )}
          </div>
        </div>

        {/* Batch Approve Clean Confirmation Strip */}
        {batchConfirmOpen && cleanBatch.total > 0 && data && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-primary/40 bg-primary/5 px-3 py-2.5 text-xs"
            data-testid="hr-workbench-batch-confirm"
          >
            <span className="font-medium text-foreground">
              {t('batch.confirmTitle', { count: String(cleanBatch.total) })}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={WORKBENCH_PHONE_BTN}
                onClick={() => setBatchConfirmOpen(false)}
              >
                {t('batch.cancelBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                className={WORKBENCH_PHONE_BTN}
                loading={batchApproveMut.isPending}
                onClick={() =>
                  batchApproveMut.mutate({
                    month: data.month,
                    legalEntityId: data.legalEntityId,
                    correctionIds: cleanBatch.correctionIds,
                    overtimeIds: cleanBatch.overtimeIds,
                  })
                }
                data-testid="hr-workbench-batch-confirm-btn"
              >
                {t('batch.confirmBtn')}
              </Button>
            </div>
          </div>
        )}

        {/* Batch Approve Clean Feedback */}
        {batchResult && (
          <Alert data-testid="hr-workbench-batch-result">
            <AlertTitle>{t('batch.resultTitle')}</AlertTitle>
            <AlertDescription className="space-y-1.5">
              <p className="tabular-nums">
                {t('batch.resultSummary', {
                  corrections: String(batchResult.approvedCorrectionIds.length),
                  overtime: String(batchResult.approvedOvertimeIds.length),
                  skipped: String(batchResult.skipped.length),
                })}
              </p>
              {batchResult.skipped.length > 0 && (
                <div className="space-y-1">
                  <p className="font-medium text-foreground">{t('batch.skippedHeading')}</p>
                  <ul className="list-disc space-y-0.5 pl-4 text-xs">
                    {batchResult.skipped.map((s) => (
                      <li key={`${s.kind}:${s.id}:${s.reason}`}>
                        {t(`batch.skipReasons.${s.reason}`)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </AlertDescription>
          </Alert>
        )}

        {workbenchQ.isPending && !data ? (
          <WorkbenchSkeleton />
        ) : workbenchQ.error ? (
          <LoadError
            error={workbenchQ.error}
            refetch={workbenchQ.refetch}
            isFetching={workbenchQ.isFetching}
          />
        ) : data ? (
          <>
            {/* 5 Exception Bucket Pill Counters + Search */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div
                role="group"
                aria-label={t('pillsGroupAria')}
                className="flex flex-wrap gap-2"
                data-testid="hr-workbench-pills"
              >
                {pillDefs.map((pill) => {
                  const selected = activeBucket === pill.id;
                  return (
                    <Button
                      key={pill.id}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      className={`gap-1.5 ${WORKBENCH_PHONE_BTN}`}
                      onClick={() => startTransition(() => setActiveBucket(pill.id))}
                      data-testid={`hr-workbench-pill-${pill.id}`}
                    >
                      <span>{t(`pills.${pill.id}`)}</span>
                      <Badge
                        variant={selected ? 'secondary' : pill.count > 0 ? 'warning' : 'outline'}
                        className="tabular-nums"
                      >
                        {f.number(pill.count)}
                      </Badge>
                    </Button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                <Input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchAria')}
                  className={`w-60 max-w-full ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-workbench-search"
                />
                {(activeBucket !== 'all' || searchQuery.trim() !== '') && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={WORKBENCH_PHONE_BTN}
                    onClick={() => {
                      setSearchQuery('');
                      startTransition(() => setActiveBucket('all'));
                    }}
                    data-testid="hr-workbench-clear-filter"
                  >
                    {t('clearFilterBtn')}
                  </Button>
                )}
              </div>
            </div>

            {inlineDecisionMut.error && <ErrorText>{errorMessage(inlineDecisionMut.error)}</ErrorText>}
            {fillCheckoutMut.error && <ErrorText>{errorMessage(fillCheckoutMut.error)}</ErrorText>}
            {resolveDisputeMut.error && <ErrorText>{errorMessage(resolveDisputeMut.error)}</ErrorText>}
            {batchApproveMut.error && <ErrorText>{errorMessage(batchApproveMut.error)}</ErrorText>}
            {publishTimesheetMut.error && <ErrorText>{errorMessage(publishTimesheetMut.error)}</ErrorText>}
            {lockTimesheetMut.error && !forceLockPeriodId && (
              <ErrorText>{errorMessage(lockTimesheetMut.error)}</ErrorText>
            )}

            {/* Filterable Triage Table */}
            {data.items.length === 0 ? (
              prePayroll && prePayroll.blockerCount > 0 ? (
                <div data-testid="hr-workbench-empty-blockers">
                  <Empty
                    title={t('empty.noRowsBlockersTitle', {
                      month: data.month,
                      count: String(prePayroll.blockerCount),
                    })}
                    hint={t('empty.noRowsBlockersBody')}
                  />
                </div>
              ) : (
                <div data-testid="hr-workbench-empty-clear">
                  <Empty
                    title={t('empty.allClearTitle', { month: data.month })}
                    hint={t('empty.allClearBody')}
                  />
                </div>
              )
            ) : visibleItems.length === 0 ? (
              <Empty title={t('empty.filteredTitle')} />
            ) : (
              <DataTable
                stacked
                head={[
                  t('item.colEmployee'),
                  t('item.colBucket'),
                  t('item.colDetails'),
                  t('item.colStatus'),
                  t('item.colActions'),
                ]}
              >
                {visibleItems.map((item) => {
                  const isDecidingThis =
                    inlineDecisionMut.isPending && inlineDecisionMut.variables?.item.id === item.id;
                  const isApprovingThis =
                    isDecidingThis && inlineDecisionMut.variables?.decision === 'approve';
                  const isRejectingThis =
                    isDecidingThis && inlineDecisionMut.variables?.decision === 'reject';
                  const isFillingThis = fillTargetId === item.id;
                  const isResolvingDisputeThis = disputeTargetId === item.id;
                  const checkInLocal = formatTimeInTimeZone(item.checkedInAt, orgTimezone);
                  const checkOutLocal = formatTimeInTimeZone(item.checkedOutAt, orgTimezone);

                  return (
                    <TableRow
                      key={item.id}
                      data-testid={`hr-workbench-row-${item.id}`}
                      data-bucket={item.bucket}
                    >
                      <TableCell data-label={t('item.colEmployee')}>
                        <div className="font-medium text-foreground">{item.employeeName}</div>
                        <div className="text-xs text-muted-foreground">
                          {[item.departmentName, item.workLocationName].filter(Boolean).join(' · ')}
                        </div>
                      </TableCell>

                      <TableCell data-label={t('item.colBucket')}>
                        <Badge variant={bucketBadgeVariant(item.bucket)}>
                          {t(`pills.${item.bucket}`)}
                        </Badge>
                      </TableCell>

                      <TableCell data-label={t('item.colDetails')}>
                        <div className="space-y-1 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                            {item.workDate && (
                              <span className="font-medium text-foreground">{item.workDate}</span>
                            )}
                            {item.hours && (
                              <Badge variant="outline">
                                {t('item.hoursBadge', { hours: item.hours })}
                              </Badge>
                            )}
                            {checkInLocal && (
                              <span className="text-muted-foreground">
                                {t('item.checkInTime', { time: checkInLocal })}
                              </span>
                            )}
                            {checkOutLocal && (
                              <span className="text-muted-foreground">
                                {t('item.checkOutTime', { time: checkOutLocal })}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {item.anomalyKind && (
                              <Badge variant="outline">
                                {t(`item.anomalyKinds.${item.anomalyKind}`)}
                              </Badge>
                            )}
                            {item.dayType &&
                              (item.dayType === 'weekday' ||
                                item.dayType === 'weekend' ||
                                item.dayType === 'holiday') && (
                                <Badge variant="outline">
                                  {t(`item.dayTypes.${item.dayType}`)}
                                </Badge>
                              )}
                            {item.isNight && (
                              <Badge variant="secondary">{t('item.nightBadge')}</Badge>
                            )}
                            {item.creditToCompOff && (
                              <Badge variant="secondary">{t('item.compOffBadge')}</Badge>
                            )}
                            {item.cleanMatch && (
                              <Badge variant="success">{t('item.cleanMatchBadge')}</Badge>
                            )}
                          </div>

                          {/* Inline Fill Missing Check-out Form */}
                          {isFillingThis && item.bucket === 'missing_checkout' && (
                            <form
                              className="mt-2 space-y-2 rounded-md border border-border bg-muted/30 p-2.5"
                              data-testid={`hr-workbench-fill-checkout-form-${item.id}`}
                              onSubmit={(ev) => {
                                ev.preventDefault();
                                if (effectiveFillMeta === null) return;
                                const payload = buildFillCheckoutAdjustInput({
                                  item,
                                  checkoutTime: fillTime,
                                  note: fillNote,
                                  timeZone: orgTimezone,
                                  existingLog: effectiveFillMeta,
                                });
                                if (!payload) {
                                  toast(t('toasts.invalidCheckoutTime'), 'error');
                                  return;
                                }
                                fillCheckoutMut.mutate({ item, payload });
                              }}
                            >
                              <div className="grid gap-2 sm:grid-cols-2">
                                <div className="space-y-1">
                                  <Label
                                    htmlFor={`${uid}-fill-time-${item.id}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {t('item.fillCheckoutTimeLabel', { timeZone: orgTimezone })}
                                  </Label>
                                  <Input
                                    id={`${uid}-fill-time-${item.id}`}
                                    type="time"
                                    required
                                    value={fillTime}
                                    onChange={(e) => setFillTime(e.target.value)}
                                    className={PHONE_INPUT_TARGET}
                                    data-testid={`hr-workbench-fill-time-${item.id}`}
                                  />
                                </div>
                                <div className="space-y-1">
                                  <Label
                                    htmlFor={`${uid}-fill-note-${item.id}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {t('item.fillCheckoutNoteLabel')}
                                  </Label>
                                  <Input
                                    id={`${uid}-fill-note-${item.id}`}
                                    value={fillNote}
                                    maxLength={500}
                                    placeholder={t('item.fillCheckoutNotePlaceholder')}
                                    onChange={(e) => setFillNote(e.target.value)}
                                    className={PHONE_INPUT_TARGET}
                                    data-testid={`hr-workbench-fill-note-${item.id}`}
                                  />
                                </div>
                              </div>
                              {fillMetaMissing && (
                                <div
                                  role="alert"
                                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-xs text-destructive"
                                  data-testid={`hr-workbench-fill-meta-error-${item.id}`}
                                >
                                  <span>{t('item.fillMetaError')}</span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className={WORKBENCH_PHONE_BTN}
                                    onClick={() => void fillMetaListQ.refetch()}
                                    data-testid={`hr-workbench-fill-meta-retry-${item.id}`}
                                  >
                                    {t('item.fillMetaRetryBtn')}
                                  </Button>
                                </div>
                              )}
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  type="submit"
                                  size="sm"
                                  className={WORKBENCH_PHONE_BTN}
                                  loading={
                                    fillCheckoutMut.isPending ||
                                    (effectiveFillMeta === null &&
                                      (fillMetaListQ.isLoading || fillMetaListQ.isFetching))
                                  }
                                  disabled={
                                    !fillTime ||
                                    fillCheckoutMut.isPending ||
                                    effectiveFillMeta === null
                                  }
                                  data-testid={`hr-workbench-fill-checkout-save-${item.id}`}
                                >
                                  {t('item.saveCheckoutBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className={WORKBENCH_PHONE_BTN}
                                  onClick={() => {
                                    setFillTargetId(null);
                                    setFillTargetMetaState(null);
                                  }}
                                >
                                  {t('item.cancelInlineBtn')}
                                </Button>
                              </div>
                            </form>
                          )}

                          {/* Inline Resolve Timesheet Dispute Form */}
                          {isResolvingDisputeThis && item.bucket === 'timesheet_dispute' && (
                            <form
                              className="mt-2 space-y-2 rounded-md border border-border bg-muted/30 p-2.5"
                              data-testid={`hr-workbench-resolve-dispute-form-${item.id}`}
                              onSubmit={(ev) => {
                                ev.preventDefault();
                                if (!disputeNote.trim() || resolveDisputeMut.isPending) return;
                                resolveDisputeMut.mutate({
                                  item,
                                  resolutionNote: disputeNote.trim(),
                                  requireReconfirm: disputeReconfirm,
                                  notifyEmployee: isAdmin ? disputeNotifyEmployee : false,
                                });
                              }}
                            >
                              <div className="space-y-1">
                                <Label
                                  htmlFor={`${uid}-dispute-note-${item.id}`}
                                  className="text-xs text-muted-foreground"
                                >
                                  {t('item.resolveNoteLabel')}
                                </Label>
                                <Textarea
                                  id={`${uid}-dispute-note-${item.id}`}
                                  required
                                  maxLength={HR_TIMESHEET_NOTE_MAX}
                                  value={disputeNote}
                                  placeholder={t('item.resolveNotePlaceholder')}
                                  onChange={(e) => setDisputeNote(e.target.value)}
                                  className={PHONE_INPUT_TARGET}
                                  data-testid={`hr-workbench-dispute-note-${item.id}`}
                                />
                              </div>
                              <div className="flex flex-wrap items-center gap-4">
                                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                                  <Checkbox
                                    checked={disputeReconfirm}
                                    onCheckedChange={(checked) => setDisputeReconfirm(Boolean(checked))}
                                    data-testid={`hr-workbench-dispute-reconfirm-${item.id}`}
                                  />
                                  <span>{t('item.requireReconfirmLabel')}</span>
                                </label>
                                {isAdmin && (
                                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                                    <Checkbox
                                      checked={disputeNotifyEmployee}
                                      onCheckedChange={(checked) =>
                                        setDisputeNotifyEmployee(Boolean(checked))
                                      }
                                      data-testid={`hr-workbench-dispute-notify-${item.id}`}
                                    />
                                    <span>{t('item.notifyEmployeeLabel')}</span>
                                  </label>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  type="submit"
                                  size="sm"
                                  className={WORKBENCH_PHONE_BTN}
                                  loading={resolveDisputeMut.isPending}
                                  disabled={disputeNote.trim().length === 0 || resolveDisputeMut.isPending}
                                  data-testid={`hr-workbench-resolve-dispute-submit-${item.id}`}
                                >
                                  {t('item.submitResolveBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className={WORKBENCH_PHONE_BTN}
                                  onClick={() => setDisputeTargetId(null)}
                                >
                                  {t('item.cancelInlineBtn')}
                                </Button>
                              </div>
                            </form>
                          )}
                        </div>
                      </TableCell>

                      <TableCell data-label={t('item.colStatus')}>
                        <div className="flex flex-wrap gap-1">
                          <Badge variant="outline">{renderItemStatusLabel(item.status)}</Badge>
                          {/* Strictly suppress VN Labor Code Art. 107 badges on Global (ludy.so) orgs. */}
                          {!isGlobalPack && item.capRisk && item.capRiskDetail && (
                            <Badge
                              variant="destructive"
                              className="tabular-nums"
                              data-testid={`hr-workbench-cap-risk-${item.id}`}
                            >
                              {t('item.capRiskBadge', {
                                monthly: item.capRiskDetail.monthlyOtHours,
                                annual: item.capRiskDetail.annualOtHours,
                                cap: String(item.capRiskDetail.annualCapHours),
                              })}
                            </Badge>
                          )}
                          {!isGlobalPack && !item.capRisk && item.capNearRisk && item.capRiskDetail && (
                            <Badge
                              variant="warning"
                              className="tabular-nums"
                              data-testid={`hr-workbench-cap-near-${item.id}`}
                            >
                              {t('item.capNearBadge', {
                                annual: item.capRiskDetail.annualOtHours,
                                cap: String(item.capRiskDetail.annualCapHours),
                              })}
                            </Badge>
                          )}
                          {item.isSelf && (!item.canAct || item.bucket !== 'missing_checkout') && (
                            <Badge
                              variant="secondary"
                              data-testid={`hr-workbench-self-badge-${item.id}`}
                            >
                              {t('item.selfBlockedBadge')}
                            </Badge>
                          )}
                          {!item.isSelf && !item.canAct && (
                            <Badge variant="outline">{t('item.readOnlyBadge')}</Badge>
                          )}
                        </div>
                      </TableCell>

                      <TableCell data-label={t('item.colActions')}>
                        {item.canAct && (!item.isSelf || item.bucket === 'missing_checkout') && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {(item.bucket === 'attendance_correction' ||
                              item.bucket === 'pending_overtime' ||
                              item.bucket === 'geofence_kiosk_anomaly') && (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={WORKBENCH_PHONE_BTN}
                                  loading={isApprovingThis}
                                  disabled={isDecidingThis}
                                  aria-label={t('item.approveAria', { name: item.employeeName })}
                                  onClick={() =>
                                    inlineDecisionMut.mutate({ item, decision: 'approve' })
                                  }
                                  data-testid={`hr-workbench-approve-${item.id}`}
                                >
                                  {t('item.approveBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className={WORKBENCH_PHONE_BTN}
                                  loading={isRejectingThis}
                                  disabled={isDecidingThis}
                                  aria-label={t('item.rejectAria', { name: item.employeeName })}
                                  onClick={() =>
                                    inlineDecisionMut.mutate({ item, decision: 'reject' })
                                  }
                                  data-testid={`hr-workbench-reject-${item.id}`}
                                >
                                  {t('item.rejectBtn')}
                                </Button>
                              </>
                            )}
                            {item.bucket === 'missing_checkout' && item.workDate && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={WORKBENCH_PHONE_BTN}
                                aria-label={t('item.fillCheckoutAria', { name: item.employeeName })}
                                onClick={() => {
                                  if (isFillingThis) {
                                    setFillTargetId(null);
                                    setFillTargetMetaState(null);
                                  } else {
                                    const matched = attendanceLogs?.find(
                                      (row) =>
                                        row.id === item.sourceId ||
                                        (row.employeeId === item.employeeId &&
                                          row.workDate === item.workDate),
                                    );
                                    setFillTargetId(item.id);
                                    setFillTargetMetaState(
                                      matched
                                        ? {
                                            targetId: item.id,
                                            meta: {
                                              checkedInAt: matched.checkedInAt,
                                              checkInMethod: matched.checkInMethod,
                                              updatedAt: matched.updatedAt,
                                            },
                                          }
                                        : null,
                                    );
                                    setFillTime('17:30');
                                    setFillNote('');
                                  }
                                }}
                                data-testid={`hr-workbench-fill-checkout-${item.id}`}
                              >
                                {t('item.fillCheckoutBtn')}
                              </Button>
                            )}
                            {item.bucket === 'timesheet_dispute' && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={WORKBENCH_PHONE_BTN}
                                aria-label={t('item.resolveDisputeAria', {
                                  name: item.employeeName,
                                })}
                                onClick={() => {
                                  if (isResolvingDisputeThis) {
                                    setDisputeTargetId(null);
                                  } else {
                                    setDisputeTargetId(item.id);
                                    setDisputeNote('');
                                    setDisputeReconfirm(false);
                                    setDisputeNotifyEmployee(false);
                                  }
                                }}
                                data-testid={`hr-workbench-resolve-dispute-${item.id}`}
                              >
                                {t('item.resolveDisputeBtn')}
                              </Button>
                            )}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            )}

            {/* Ly 4 Deterministic Checks (llmCost: 0) + Click-Only Task-Framed Metered Brief */}
            <div
              className="space-y-3 border-t border-border pt-4"
              aria-labelledby={`${uid}-ly-heading`}
              data-testid="hr-workbench-ly-section"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-md bg-muted/30 p-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 id={`${uid}-ly-heading`} className="text-sm font-semibold text-foreground">
                      {t('ly.title')}
                    </h3>
                    <Badge variant="secondary">{t('ly.checksOnlyBadge')}</Badge>
                    <Badge variant="outline">{t('ly.privacyBadge')}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('ly.humanNotice')}</p>
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={WORKBENCH_PHONE_BTN}
                  loading={generateBriefMut.isPending}
                  disabled={generateBriefMut.isPending}
                  onClick={() => generateBriefMut.mutate()}
                  data-testid="hr-workbench-ly-brief-btn"
                >
                  {generateBriefMut.isPending ? t('ly.generatingBtn') : t('ly.generateBtn')}
                </Button>
              </div>

              {aiStatusQ.data && (aiStatusQ.data.aiStopped || aiStatusQ.data.aiBudgetSpent) && (
                <p
                  className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                  data-testid="hr-workbench-ai-status-notice"
                >
                  {aiStatusQ.data.aiStopped ? t('ly.aiStoppedNotice') : t('ly.aiBudgetNotice')}
                </p>
              )}

              {checks.length > 0 && (
                <div className="grid gap-2 md:grid-cols-2" data-testid="hr-workbench-ly-checks">
                  {checks.map((chk) => (
                    <div
                      key={chk.code}
                      className="space-y-1 rounded-md border border-border bg-card p-2.5 text-xs"
                      data-testid={`hr-workbench-check-${chk.code}`}
                      data-severity={chk.severity}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-medium text-foreground">
                          {t(`ly.checkCodes.${chk.code}`)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={checkSeverityVariant(chk.severity)}>
                            {t(`ly.severities.${chk.severity}`)}
                          </Badge>
                          <Badge variant="outline" className="tabular-nums">
                            {t('ly.checkCount', { count: String(chk.count) })}
                          </Badge>
                        </div>
                      </div>
                      <p className="text-muted-foreground">
                        {lang === 'en' ? chk.summaryEn : chk.summaryVi}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {generateBriefMut.error && (
                <ErrorText>{errorMessage(generateBriefMut.error)}</ErrorText>
              )}

              {lyBriefResult && (
                <div
                  className="space-y-2 rounded-md border border-border bg-muted/25 p-3 text-xs"
                  data-testid="hr-workbench-ly-brief-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{t('ly.resultHeading')}</span>
                    <Badge
                      variant={aiModeBadgeVariant(lyBriefResult.aiMode)}
                      data-testid="hr-workbench-ly-ai-mode"
                    >
                      {t(`ly.aiModes.${lyBriefResult.aiMode}`)}
                    </Badge>
                  </div>

                  {lyBriefResult.aiMode !== 'used' ? (
                    <Alert data-testid="hr-workbench-ly-fallback">
                      <AlertTitle>{t(`ly.aiModes.${lyBriefResult.aiMode}`)}</AlertTitle>
                      <AlertDescription>
                        {lyBriefResult.deterministicSummary || lyBriefResult.summary}
                      </AlertDescription>
                    </Alert>
                  ) : (
                    <p className="text-sm text-foreground">{lyBriefResult.summary}</p>
                  )}

                  {lyBriefResult.highlights.length > 0 && (
                    <div>
                      <p className="font-medium text-foreground">{t('ly.highlightsTitle')}</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                        {lyBriefResult.highlights.map((h, idx) => (
                          <li key={`${idx}:${h}`}>{h}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {lyBriefResult.nextActions.length > 0 && (
                    <div>
                      <p className="font-medium text-foreground">{t('ly.nextActionsTitle')}</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                        {lyBriefResult.nextActions.map((step, idx) => (
                          <li key={`${idx}:${step}`}>{step}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        ) : null}
      </Card>

      {/* Inline Force-Lock Prompt when Lock Timesheet hits HR_TIMESHEET_LOCK_BLOCKED */}
      {isAdmin &&
        prePayroll?.timesheetPeriodId &&
        forceLockPeriodId === prePayroll.timesheetPeriodId && (
          <Card
            className="block space-y-3 border-warning/40 bg-warning/10 p-4"
            data-testid="hr-workbench-force-lock-panel"
          >
            <p className="text-sm font-medium text-foreground">{t('handoff.forceLockTitle')}</p>
            <Input
              value={forceLockNote}
              maxLength={HR_TIMESHEET_NOTE_MAX}
              placeholder={t('handoff.forceLockPlaceholder')}
              onChange={(e) => setForceLockNote(e.target.value)}
              className={PHONE_INPUT_TARGET}
              data-testid="hr-workbench-force-lock-note"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className={WORKBENCH_PHONE_BTN}
                loading={lockTimesheetMut.isPending}
                disabled={forceLockNote.trim().length < 3 || lockTimesheetMut.isPending}
                onClick={() =>
                  lockTimesheetMut.mutate({
                    periodId: prePayroll.timesheetPeriodId!,
                    forceLock: true,
                    lockNote: forceLockNote.trim(),
                  })
                }
                data-testid="hr-workbench-force-lock-confirm"
              >
                {t('handoff.forceLockConfirmBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={WORKBENCH_PHONE_BTN}
                onClick={() => {
                  setForceLockPeriodId(null);
                  setForceLockNote('');
                }}
              >
                {t('item.cancelInlineBtn')}
              </Button>
            </div>
          </Card>
        )}

      {/* Sticky Pre-Payroll Handoff Strip -> Lock Timesheet & Stage 42 HrGuidedPayrollWizard Step 2 */}
      {data && prePayroll && (
        <StickyActionBar
          ref={handoffStripRef}
          tabIndex={-1}
          role="region"
          aria-label={t('handoff.barAria')}
          placement="sticky"
          className={cn(
            'rounded-xl border border-border outline-none',
            prePayroll.blockerCount > 0 && 'border-warning/50',
          )}
          data-testid="hr-workbench-handoff-strip"
          data-blocker-count={String(prePayroll.blockerCount)}
          status={
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={prePayroll.blockerCount === 0 ? 'success' : 'destructive'}
                className="tabular-nums"
                data-testid="hr-workbench-blocker-count"
              >
                {prePayroll.blockerCount === 0
                  ? t('handoff.readyBadge')
                  : t('handoff.blockersBadge', { count: String(prePayroll.blockerCount) })}
              </Badge>
              <Badge
                variant={prePayroll.timesheetStatus === 'locked' ? 'brand' : 'outline'}
                data-testid="hr-workbench-timesheet-status"
              >
                {t('handoff.timesheetStatusPrefix', {
                  status: t(`handoff.timesheetStatuses.${prePayroll.timesheetStatus}`),
                })}
              </Badge>
              {prePayroll.payrollRunStatus !== 'none' && (
                <Badge variant="secondary">
                  {t('handoff.payrollStatusPrefix', {
                    status: t(`handoff.payrollStatuses.${prePayroll.payrollRunStatus}`),
                  })}
                </Badge>
              )}
              {prePayroll.unconfirmedTimesheetCount > 0 && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('handoff.unconfirmedHint', {
                    count: String(prePayroll.unconfirmedTimesheetCount),
                  })}
                </span>
              )}
            </div>
          }
          actions={
            <>
              {isAdmin &&
                (prePayroll.timesheetStatus === 'not_published' ||
                  prePayroll.timesheetStatus === 'draft') && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={WORKBENCH_PHONE_BTN}
                    loading={publishTimesheetMut.isPending}
                    onClick={() =>
                      publishTimesheetMut.mutate({
                        legalEntityId: data.legalEntityId,
                        month: data.month,
                      })
                    }
                    data-testid="hr-workbench-publish-timesheet-btn"
                  >
                    {t('handoff.publishBtn')}
                  </Button>
                )}

              {isAdmin &&
                prePayroll.timesheetStatus === 'published' &&
                prePayroll.payrollRunStatus !== 'approved' &&
                prePayroll.payrollRunStatus !== 'paid' &&
                prePayroll.payrollRunStatus !== 'closed' &&
                (prePayroll.blockerCount > 0 || !prePayroll.canLockTimesheet) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={WORKBENCH_PHONE_BTN}
                    loading={publishTimesheetMut.isPending}
                    onClick={() =>
                      publishTimesheetMut.mutate({
                        legalEntityId: data.legalEntityId,
                        month: data.month,
                      })
                    }
                    data-testid="hr-workbench-republish-timesheet-btn"
                  >
                    {t('handoff.republishBtn')}
                  </Button>
                )}

              {isAdmin &&
                prePayroll.timesheetStatus === 'published' &&
                prePayroll.timesheetPeriodId &&
                prePayroll.payrollRunStatus !== 'approved' &&
                prePayroll.payrollRunStatus !== 'paid' &&
                prePayroll.payrollRunStatus !== 'closed' && (
                  <Button
                    type="button"
                    size="sm"
                    variant={prePayroll.canLockTimesheet && prePayroll.blockerCount === 0 ? 'default' : 'outline'}
                    className={WORKBENCH_PHONE_BTN}
                    loading={lockTimesheetMut.isPending}
                    onClick={() => {
                      // Require explicit force-lock note whenever readiness reports unresolved blockers (e.g. pending OT or kiosk anomalies).
                      if (!prePayroll.canLockTimesheet) {
                        setForceLockPeriodId(prePayroll.timesheetPeriodId!);
                        return;
                      }
                      lockTimesheetMut.mutate({
                        periodId: prePayroll.timesheetPeriodId!,
                        forceLock: false,
                      });
                    }}
                    data-testid="hr-workbench-lock-timesheet-btn"
                  >
                    {t('handoff.lockBtn')}
                  </Button>
                )}

              {onOpenTimesheetTab && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={WORKBENCH_PHONE_BTN}
                  onClick={onOpenTimesheetTab}
                  data-testid="hr-workbench-open-freeze-tab-btn"
                >
                  {t('handoff.openFreezeTabBtn')}
                </Button>
              )}

              {isAdmin &&
                (slug ? (
                  <Link
                    to="/$slug/hr/payroll"
                    params={{ slug }}
                    search={
                      {
                        mode: 'guided',
                        step: 2,
                        month: data.month,
                        legalEntityId: data.legalEntityId,
                        ...(prePayroll.payrollRunId ? { runId: prePayroll.payrollRunId } : {}),
                      } as never
                    }
                    className={buttonVariants({
                      variant: prePayroll.timesheetStatus === 'locked' ? 'default' : 'outline',
                      size: 'sm',
                      className: WORKBENCH_PHONE_BTN,
                    })}
                    data-testid="hr-workbench-open-payroll-btn"
                  >
                    {t('handoff.openPayrollStep2Btn')}
                  </Link>
                ) : (
                  <a
                    href={buildGuidedPayrollStep2Href(slug, prePayroll.payrollRunId, {
                      month: data.month,
                      legalEntityId: data.legalEntityId,
                    })}
                    className={buttonVariants({
                      variant: prePayroll.timesheetStatus === 'locked' ? 'default' : 'outline',
                      size: 'sm',
                      className: WORKBENCH_PHONE_BTN,
                    })}
                    data-testid="hr-workbench-open-payroll-btn"
                  >
                    {t('handoff.openPayrollStep2Btn')}
                  </a>
                ))}
            </>
          }
        />
      )}
    </section>
  );
}
