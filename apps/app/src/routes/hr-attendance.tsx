// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 5C (#4447): Admin monthly attendance sheet, office QR poster management,
// deterministic anomalies + Ly narration, manual adjustment, and 1-click rollup into draft payroll.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { startTransition, useCallback, useDeferredValue, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_METHODS,
  isGlobalPack,
  localDateInTimeZone,
  localMonthInTimeZone,
  resolveOrgTimezone,
  type HrAdminAttendanceRow,
  type HrAttendanceAdjust,
  type HrAttendanceAnomaliesBrief,
  type HrAttendanceCorrectionView,
  type HrAttendanceExceptionDecide,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceListResult,
  type HrAttendanceMethod,
  type HrAttendanceQrRotateResult,
  type HrAttendanceRollupResult,
  type HrEmployeeSummary,
  type HrRunSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { formatMinutesLabel } from '../components/hr-attendance-checkin-card.tsx';
import { HrAttendanceImportPanel } from '../components/hr-attendance-import-panel.tsx';
import { HrGeofencePanel } from '../components/hr-geofence-panel.tsx';
import { HrKioskOfflineQueue } from '../components/hr-kiosk-offline-queue.tsx';
import { HrKioskPanel, filterManagedWorkLocations } from '../components/hr-kiosk-panel.tsx';
import { HrApprovalHubPanel } from '../components/hr-approval-hub-panel.tsx';
import {
  HrTeamLeaveCalendarPanel,
  resolveLeaveCalendarDeepLink,
} from '../components/hr/HrTeamLeaveCalendarPanel.tsx';
import {
  HrAttendanceExceptionWorkbenchPanel,
  formatTimeInTimeZone,
  resolveAttendanceWorkbenchDeepLink,
} from '../components/hr/hr-attendance-exception-workbench.tsx';
import { HrChatSettingsPanel } from '../components/hr-chat-settings-panel.tsx';
import { HrLeaveCarryoverPanel } from '../components/hr-leave-carryover-panel.tsx';
import { HrShiftsPanel } from '../components/hr-shifts-panel.tsx';
import {
  HrTimesheetFreezePanel,
  isoToLocalDateTimeInTimeZone,
  localDateTimeInTimeZoneToIso,
} from '../components/hr-timesheet-freeze-panel.tsx';
import {
  HrAttendanceCorrectionsQueuePanel,
  HrCompOffLedgerPanel,
} from '../components/hr-stage9a-attendance-panels.tsx';
import {
  HrAnnualOvertimeCapPanel,
  HrHolidayCalendarPanel,
} from '../components/hr-stage11a-holiday-ot-panels.tsx';
import { DataTable, ErrorText, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { encodeQrMatrix, qrSvgPath } from '../lib/qr-svg.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const DEFAULT_HR_TIMEZONE = 'Asia/Ho_Chi_Minh';
const VALID_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_MS = 86_400_000;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

function toLocalIsoTimestamp(
  workDate: string,
  hhmm: string,
  timeZone = DEFAULT_HR_TIMEZONE,
): string | null {
  const clean = hhmm.trim();
  if (!clean) return null;
  if (!/^\d{2}:\d{2}$/.test(clean)) return null;
  return localDateTimeInTimeZoneToIso(`${workDate}T${clean}`, timeZone);
}

function toLocalOutTimestamp(
  workDate: string,
  inHhmm: string,
  outHhmm: string,
  timeZone = DEFAULT_HR_TIMEZONE,
): string | null {
  const outClean = outHhmm.trim();
  if (!outClean) return null;
  const inClean = inHhmm.trim();
  const isOvernight = /^\d{2}:\d{2}$/.test(inClean) && /^\d{2}:\d{2}$/.test(outClean) && outClean < inClean;
  const targetDate = isOvernight
    ? new Date(Date.parse(`${workDate}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
    : workDate;
  return toLocalIsoTimestamp(targetDate, outClean, timeZone);
}

function buildSafeQrSvg(primaryText: string, fallbackText: string): ReturnType<typeof qrSvgPath> | null {
  if (!primaryText) return null;
  try {
    return qrSvgPath(encodeQrMatrix(primaryText));
  } catch {
    if (fallbackText && fallbackText !== primaryText) {
      try {
        return qrSvgPath(encodeQrMatrix(fallbackText));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function toLocalTimeInput(
  iso: string | null | undefined,
  timeZone = DEFAULT_HR_TIMEZONE,
): string {
  const local = isoToLocalDateTimeInTimeZone(iso, timeZone);
  return local.length >= 16 ? local.slice(11, 16) : '';
}

type RotatedQrBanner = HrAttendanceQrRotateResult & {
  previousConfigId: string | null;
};

/** Accepts an async QR rotation response only when the page is still focused on that legal entity. */
export function shouldApplyRotatedQr(currentEntityId: string, rotatedEntityId: string): boolean {
  return !currentEntityId || currentEntityId === rotatedEntityId;
}

/** Hides the rotated QR poster once the server confirms a newer active QR config replaced it. */
export function shouldShowRotatedQr(args: {
  currentEntityId: string;
  rotatedQr: Pick<RotatedQrBanner, 'configId' | 'legalEntityId' | 'previousConfigId'> | null;
  qrConfig: { configured: boolean; activeConfigId: string | null; legalEntityId: string } | null | undefined;
  isRefreshing?: boolean;
}): boolean {
  const { rotatedQr, qrConfig } = args;
  if (!rotatedQr || !shouldApplyRotatedQr(args.currentEntityId, rotatedQr.legalEntityId)) {
    return false;
  }
  if (!qrConfig || qrConfig.legalEntityId !== rotatedQr.legalEntityId) {
    return true;
  }
  if (!qrConfig.configured) {
    // Keep a newly created poster visible only while its initial post-rotation query refresh is still pending.
    return rotatedQr.previousConfigId === null && Boolean(args.isRefreshing);
  }
  if (
    qrConfig.activeConfigId &&
    qrConfig.activeConfigId !== rotatedQr.configId &&
    qrConfig.activeConfigId !== rotatedQr.previousConfigId
  ) {
    return false;
  }
  return true;
}

/** Resets entity-scoped transient admin panel state whenever the active legal entity selector changes. */
export function entitySwitchResetState(nextEntityId: string) {
  return {
    selectedEntityId: nextEntityId,
    rotatedQr: null as RotatedQrBanner | null,
    copiedUrl: false,
    lyBrief: null as HrAttendanceAnomaliesBrief | null,
    rollupResult: null as HrAttendanceRollupResult | null,
    adjustOpen: false,
    editingRow: null as HrAdminAttendanceRow | null,
    adjNote: '',
    adjEmpId: '',
  };
}

/** Resolves submit timestamps for manager adjustment, preserving exact row instants only while unchanged. */
export function resolveAdjustmentTimestamps(args: {
  editingRow: Pick<HrAdminAttendanceRow, 'employeeId' | 'workDate' | 'checkedInAt' | 'checkedOutAt'> | null;
  employeeId: string;
  workDate: string;
  checkedInTime: string;
  checkedOutTime: string;
  timeZone?: string | undefined;
}): { checkedInAt: string | null; checkedOutAt: string | null } {
  const tz = args.timeZone ?? DEFAULT_HR_TIMEZONE;
  const sameTarget =
    args.editingRow !== null &&
    args.editingRow.employeeId === args.employeeId &&
    args.editingRow.workDate === args.workDate
      ? args.editingRow
      : null;
  const checkInLocal = sameTarget?.checkedInAt
    ? isoToLocalDateTimeInTimeZone(sameTarget.checkedInAt, tz)
    : '';
  // Server derives work_date in Vietnam time (Asia/Ho_Chi_Minh), which can be 1 day ahead for Global orgs west of VN.
  // Anchor edits of an existing row to the org-local date of its original check-in timestamp.
  const baseDate = checkInLocal.length >= 10 ? checkInLocal.slice(0, 10) : args.workDate;
  const isInUnchanged =
    sameTarget !== null && args.checkedInTime.trim() === toLocalTimeInput(sameTarget.checkedInAt, tz);
  const checkedInAt = isInUnchanged
    ? sameTarget.checkedInAt
    : toLocalIsoTimestamp(baseDate, args.checkedInTime, tz);
  const checkedOutAt =
    isInUnchanged && args.checkedOutTime.trim() === toLocalTimeInput(sameTarget.checkedOutAt, tz)
      ? sameTarget.checkedOutAt
      : toLocalOutTimestamp(baseDate, args.checkedInTime, args.checkedOutTime, tz);
  return { checkedInAt, checkedOutAt };
}

/** Builds an adjustment submit payload with `expectedUpdatedAt` when editing an existing row. */
export function buildAttendanceAdjustInput(args: {
  editingRow: Pick<HrAdminAttendanceRow, 'employeeId' | 'workDate' | 'checkedInAt' | 'checkedOutAt' | 'updatedAt'> | null;
  employeeId: string;
  workDate: string;
  checkedInTime: string;
  checkedOutTime: string;
  checkInMethod: HrAttendanceMethod;
  status: 'present' | 'half_day' | 'adjusted';
  note: string;
  timeZone?: string | undefined;
}): HrAttendanceAdjust {
  const { checkedInAt, checkedOutAt } = resolveAdjustmentTimestamps(args);
  const sameTarget =
    args.editingRow !== null &&
    args.editingRow.employeeId === args.employeeId &&
    args.editingRow.workDate === args.workDate
      ? args.editingRow
      : null;
  const trimmedNote = args.note.trim();
  return {
    employeeId: args.employeeId,
    workDate: args.workDate,
    checkedInAt,
    checkedOutAt,
    checkInMethod: args.checkInMethod,
    status: args.status,
    note: trimmedNote ? trimmedNote : null,
    ...(sameTarget ? { expectedUpdatedAt: sameTarget.updatedAt } : {}),
  };
}

/** True when a non-empty check-in or check-out input could not convert to a valid instant (for example, a DST spring-forward gap). */
export function hasInvalidAdjustmentTime(args: {
  checkedInTime: string;
  checkedOutTime: string;
  checkedInAt: string | null | undefined;
  checkedOutAt: string | null | undefined;
}): boolean {
  return (
    (args.checkedInTime.trim() !== '' && args.checkedInAt == null) ||
    (args.checkedOutTime.trim() !== '' && args.checkedOutAt == null)
  );
}

/** Optimistically applies an out-of-zone exception decision to a cached monthly attendance result. */
export function applyOptimisticExceptionDecision(
  current: HrAttendanceListResult | undefined,
  logId: string,
  decision: 'approved' | 'rejected',
): HrAttendanceListResult | undefined {
  if (!current) return current;
  return {
    ...current,
    logs: current.logs.map((row) =>
      row.id === logId
        ? {
            ...row,
            exceptionStatus: decision,
          }
        : row,
    ),
    anomalies: current.anomalies.map((anomaly) =>
      anomaly.logId === logId && anomaly.kind === 'out_of_zone'
        ? {
            ...anomaly,
            exceptionStatus: decision,
          }
        : anomaly,
    ),
  };
}

// Preserve explicit tab id / aria-selected / active-only aria-controls ordering across SSR and client hydration (#5234).
function renderTabTriggerButton(
  id: string,
  controlsId: string,
  isActive: boolean,
  testId: string,
) {
  return (props: ComponentProps<'button'>) => {
    const {
      id: _ignoredId,
      'aria-selected': ariaSelected,
      'aria-controls': _ignoredControls,
      type: _ignoredType,
      className,
      ...rest
    } = props;
    return (
      <button
        {...rest}
        type="button"
        id={id}
        aria-selected={ariaSelected ?? isActive}
        aria-controls={isActive ? controlsId : undefined}
        data-testid={testId}
        className={className}
      />
    );
  };
}

function HrAttendanceBodySkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div aria-busy="true" className="space-y-6" data-testid="hr-attendance-body-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="space-y-2 rounded-xl border border-border bg-card px-3 py-2.5">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-6 w-16" />
          </div>
        ))}
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        <div className="flex h-9 items-center gap-4 bg-muted px-3">
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 flex-1" />
        </div>
        {[0, 1, 2, 3, 4].map((idx) => (
          <div key={idx} className="flex h-9 items-center gap-4 px-3">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3.5 w-16" />
            <Skeleton className="h-3.5 w-16" />
            <Skeleton className="h-5 w-24 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

function HrAttendanceSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div aria-busy="true" className="space-y-6" data-testid="hr-attendance-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex gap-3 border-b border-border pb-2">
        <Skeleton className="h-7 w-24" />
        <Skeleton className="h-7 w-24" />
        <Skeleton className="h-7 w-28" />
        <Skeleton className="h-7 w-28" />
      </div>
      <HrAttendanceBodySkeleton />
    </div>
  );
}

export function HrAttendancePage() {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const t = useTranslations('hrAttendance');
  const ta = useTranslations('hrMy.attendance');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const leaveCalendarDeepLink =
    typeof window !== 'undefined'
      ? resolveLeaveCalendarDeepLink(window.location?.search ?? '')
      : { viewLeaveCalendar: false, filterOverdue: false };

  const workbenchDeepLink =
    typeof window !== 'undefined'
      ? resolveAttendanceWorkbenchDeepLink(window.location?.search ?? '')
      : { viewExceptions: false, focusFreeze: false, month: null };

  const orgDetailQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: Boolean(slug),
    retry: false,
    staleTime: Infinity,
  });

  const [workbenchMeta, setWorkbenchMeta] = useState<{
    slug: string | undefined;
    isGlobalPack: boolean;
    orgTimezone: string;
  } | null>(null);

  const scopedWorkbenchMeta =
    workbenchMeta && workbenchMeta.slug === slug ? workbenchMeta : null;
  const orgMatchesSlug =
    orgDetailQ.data !== undefined && (!slug || orgDetailQ.data.slug === slug);
  const orgPackResolved = Boolean(
    (orgMatchesSlug && orgDetailQ.data?.localizationPack) || scopedWorkbenchMeta,
  );
  const isGlobalOrg = scopedWorkbenchMeta
    ? scopedWorkbenchMeta.isGlobalPack
    : orgMatchesSlug && orgDetailQ.data?.localizationPack
      ? isGlobalPack(orgDetailQ.data.localizationPack)
      : false;
  const resolvedOrgTimezone =
    scopedWorkbenchMeta?.orgTimezone ??
    (orgMatchesSlug && orgDetailQ.data
      ? resolveOrgTimezone(orgDetailQ.data)
      : DEFAULT_HR_TIMEZONE);

  const monthTouchedRef = useRef(Boolean(workbenchDeepLink.month));
  const adjDateTouchedRef = useRef(false);
  const workbenchArrivalHandledRef = useRef(false);
  const [l1ExceptionsAccessSlug, setL1ExceptionsAccessSlug] = useState<string | null>(null);

  const [month, setMonth] = useState(
    () => workbenchDeepLink.month ?? localMonthInTimeZone(new Date(), resolvedOrgTimezone),
  );
  const [activeTab, setActiveTab] = useState<
    'attendance' | 'exceptions' | 'shifts' | 'approvals' | 'timesheet' | 'kiosk'
  >(() => {
    if (typeof window !== 'undefined') {
      const qs = new URLSearchParams(window.location?.search ?? '');
      const tabParam = qs.get('tab');
      if (
        tabParam === 'attendance' ||
        tabParam === 'exceptions' ||
        tabParam === 'shifts' ||
        tabParam === 'approvals' ||
        tabParam === 'timesheet' ||
        tabParam === 'kiosk'
      ) {
        return tabParam;
      }
      if (qs.get('view') === 'leave-calendar') {
        return 'approvals';
      }
      if (qs.get('view') === 'exceptions') {
        return 'exceptions';
      }
      const hash = window.location?.hash ?? '';
      if (hash === '#hr-attendance-tabpanel-approvals') return 'approvals';
      if (hash === '#hr-attendance-tabpanel-timesheet') return 'timesheet';
      if (hash === '#hr-attendance-tabpanel-shifts') return 'shifts';
      if (hash === '#hr-attendance-tabpanel-kiosk') return 'kiosk';
    }
    return 'attendance';
  });
  const [selectedEntityId, setSelectedEntityId] = useState('');
  const [anomaliesOnly, setAnomaliesOnly] = useState(false);
  const [rotatedQr, setRotatedQr] = useState<RotatedQrBanner | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [lyBrief, setLyBrief] = useState<HrAttendanceAnomaliesBrief | null>(null);
  const [selectedRunId, setSelectedRunId] = useState('');
  const [allowIncomplete, setAllowIncomplete] = useState(false);
  const [rollupResult, setRollupResult] = useState<HrAttendanceRollupResult | null>(null);

  const [adjustOpen, setAdjustOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editingRow, setEditingRow] = useState<HrAdminAttendanceRow | null>(null);
  const [adjEmpId, setAdjEmpId] = useState('');
  const [adjDate, setAdjDate] = useState(() => localDateInTimeZone(new Date(), resolvedOrgTimezone));
  const [adjIn, setAdjIn] = useState('08:30');
  const [adjOut, setAdjOut] = useState('17:30');
  const [adjMethod, setAdjMethod] = useState<HrAttendanceMethod>('manual');
  const [adjStatus, setAdjStatus] = useState<'adjusted' | 'present' | 'half_day'>('adjusted');
  const [adjNote, setAdjNote] = useState('');
  const [logSearch, setLogSearch] = useState('');
  const deferredLogSearch = useDeferredValue(logSearch);
  const [logStatusFilter, setLogStatusFilter] = useState('');
  const mountedRef = useRef(true);
  const prevSlugRef = useRef(slug);

  const handleWorkbenchData = useCallback(
    (wbData: HrAttendanceExceptionWorkbenchReadResult) => {
      setWorkbenchMeta((prev) => {
        if (
          prev &&
          prev.slug === slug &&
          prev.isGlobalPack === wbData.isGlobalPack &&
          prev.orgTimezone === wbData.orgTimezone
        ) {
          return prev;
        }
        return {
          slug,
          isGlobalPack: wbData.isGlobalPack,
          orgTimezone: wbData.orgTimezone,
        };
      });
    },
    [slug],
  );

  // Sync default month and adjust date once org timezone resolves, unless user or deep-link chose one.
  useEffect(() => {
    if (!orgPackResolved) return;
    if (!monthTouchedRef.current) {
      const tzMonth = localMonthInTimeZone(new Date(), resolvedOrgTimezone);
      setMonth((prev) => (prev === tzMonth ? prev : tzMonth));
    }
    if (!adjDateTouchedRef.current && !adjustOpen) {
      const tzToday = localDateInTimeZone(new Date(), resolvedOrgTimezone);
      setAdjDate((prev) => (prev === tzToday ? prev : tzToday));
    }
  }, [orgPackResolved, resolvedOrgTimezone, adjustOpen]);

  // Reset org-scoped transient state cleanly across organization switches.
  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    const reset = entitySwitchResetState('');
    setSelectedEntityId(reset.selectedEntityId);
    setRotatedQr(reset.rotatedQr);
    setCopiedUrl(reset.copiedUrl);
    setLyBrief(reset.lyBrief);
    setRollupResult(reset.rollupResult);
    setAdjustOpen(reset.adjustOpen);
    setEditingRow(reset.editingRow);
    setAdjNote(reset.adjNote);
    setAdjEmpId(reset.adjEmpId);
    setSelectedRunId('');
    setImportOpen(false);
    setLogSearch('');
    setLogStatusFilter('');
    setWorkbenchMeta(null);
    setL1ExceptionsAccessSlug(null);
    monthTouchedRef.current = false;
    adjDateTouchedRef.current = false;
    workbenchArrivalHandledRef.current = false;
  }, [slug]);

  const handleTabChange = (
    next: 'attendance' | 'exceptions' | 'shifts' | 'approvals' | 'timesheet' | 'kiosk',
  ) => {
    setActiveTab(next);
    if (typeof window !== 'undefined' && window.location?.hash?.startsWith('#hr-attendance-tabpanel-')) {
      window.history?.replaceState?.(
        null,
        '',
        `${window.location.pathname ?? ''}${window.location.search ?? ''}`,
      );
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHashChange = () => {
      const hash = window.location?.hash ?? '';
      if (hash === '#hr-attendance-tabpanel-approvals') setActiveTab('approvals');
      else if (hash === '#hr-attendance-tabpanel-timesheet') setActiveTab('timesheet');
      else if (hash === '#hr-attendance-tabpanel-shifts') setActiveTab('shifts');
      else if (hash === '#hr-attendance-tabpanel-kiosk') setActiveTab('kiosk');
      else if (hash === '#hr-attendance-tabpanel-attendance') setActiveTab('attendance');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const meQ = useQuery(orpc.me.get.queryOptions());
  const roleHere = meQ.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = roleHere === 'owner' || roleHere === 'admin';

  const l1RosterQ = useQuery({
    ...orpc.hr.shifts.roster.get.queryOptions({ input: {} }),
    enabled: !canManage && roleHere === 'member',
    retry: false,
    staleTime: 15_000,
  });

  const l1ApprovalsQ = useQuery({
    ...orpc.hr.approvals.inbox.queryOptions({ input: { limit: 1 } }),
    enabled: !canManage && roleHere === 'member',
    retry: false,
    staleTime: 15_000,
  });

  const l1TimesheetQ = useQuery({
    ...orpc.hr.timesheetPeriod.get.queryOptions({ input: { month } }),
    enabled: !canManage && roleHere === 'member',
    retry: false,
    staleTime: 15_000,
  });

  const l1KioskOfflineQ = useQuery({
    ...orpc.hr.kiosk.offlinePunch.list.queryOptions({ input: { limit: 1 } }),
    enabled: !canManage && roleHere === 'member',
    retry: false,
    staleTime: 15_000,
  });

  const l1WorkbenchQ = useQuery({
    ...orpc.hr.attendance.exceptionWorkbench.read.queryOptions({ input: { month } }),
    enabled: !canManage && roleHere === 'member',
    retry: false,
    staleTime: 15_000,
  });

  // Latch L1 workbench access per org slug so switching to an uncached month never unmounts the tab or month picker.
  const memberAccessKey = slug ?? '__default__';
  useEffect(() => {
    if (!canManage && roleHere === 'member' && l1WorkbenchQ.data) {
      setL1ExceptionsAccessSlug(memberAccessKey);
    }
  }, [canManage, roleHere, l1WorkbenchQ.data, memberAccessKey]);

  const entitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    enabled: canManage,
    staleTime: 30_000,
  });

  const listQ = useQuery({
    ...orpc.hr.attendance.list.queryOptions({
      input: { month, anomaliesOnly, ...(selectedEntityId ? { legalEntityId: selectedEntityId } : {}) },
    }),
    enabled: canManage,
  });

  const employeesQ = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: {} }),
    enabled: canManage,
    staleTime: 30_000,
  });

  const runsQ = useQuery({
    ...orpc.hr.payroll.runs.list.queryOptions({ input: { limit: 60 } }),
    enabled: canManage,
  });

  const refreshAttendance = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.timesheetPeriod.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.leaveCalendar.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.absences.key() }),
    ]);
  };

  const activeEntityIdRef = useRef('');
  const qrConfigRef = useRef<{ legalEntityId: string; activeConfigId: string | null } | null>(null);

  const rotateQr = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.qr.rotate>[0]) =>
      client.hr.attendance.qr.rotate(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (rotated, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        if (shouldApplyRotatedQr(activeEntityIdRef.current, rotated.legalEntityId)) {
          const previousConfigId =
            qrConfigRef.current?.legalEntityId === rotated.legalEntityId
              ? qrConfigRef.current.activeConfigId
              : null;
          setRotatedQr({ ...rotated, previousConfigId });
          setCopiedUrl(false);
        }
        toast(t('toastQrRotated'), 'success');
      }
      await refreshAttendance();
    },
    onError: (err, _vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const askLy = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.anomaliesBrief>[0]) =>
      client.hr.attendance.anomaliesBrief(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (briefData, _vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      setLyBrief(briefData);
    },
    onError: (err, _vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const saveAdjust = useMutation({
    mutationFn: (vars: HrAttendanceAdjust) => client.hr.attendance.adjust(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setAdjustOpen(false);
        setEditingRow(null);
        setAdjNote('');
        toast(t('toastAdjustSaved'), 'success');
      }
      await refreshAttendance();
    },
    onError: (err, _vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const decideExceptionMut = useMutation({
    mutationFn: (vars: HrAttendanceExceptionDecide) => client.hr.attendance.decideException(vars),
    onMutate: async (vars) => {
      const startedOrg = getCurrentOrg();
      await queryClient.cancelQueries({ queryKey: orpc.hr.attendance.list.key() });
      if (getCurrentOrg() !== startedOrg) {
        return {
          startedOrg,
          previousLists: [] as Array<readonly [readonly unknown[], HrAttendanceListResult | undefined]>,
        };
      }
      const previousLists = queryClient.getQueriesData<HrAttendanceListResult>({
        queryKey: orpc.hr.attendance.list.key(),
      });
      queryClient.setQueriesData<HrAttendanceListResult>(
        { queryKey: orpc.hr.attendance.list.key() },
        (old) => applyOptimisticExceptionDecision(old, vars.logId, vars.decision),
      );
      return { startedOrg, previousLists };
    },
    onError: (err, _vars, ctx) => {
      const sameOrg = !ctx || ctx.startedOrg === getCurrentOrg();
      if (sameOrg && ctx) {
        for (const [key, prev] of ctx.previousLists) {
          queryClient.setQueryData(key, prev);
        }
      }
      if (!mountedRef.current || !sameOrg) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
    onSuccess: (_res, vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      toast(
        vars.decision === 'approved' ? t('toastExceptionApproved') : t('toastExceptionRejected'),
        'success',
      );
    },
    onSettled: async (_res, _err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      await refreshAttendance();
    },
  });

  const rollupMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.rollupToPayroll>[0]) =>
      client.hr.attendance.rollupToPayroll(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (rollupRes, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setRollupResult(rollupRes);
        toast(
          t('rollupDone', {
            updated: String(rollupRes.updatedCount),
            skipped: String(rollupRes.skippedEmployeeCount),
          }),
          'success',
        );
      }
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.key() });
    },
    onError: (err, _vars, ctx) => {
      if (!mountedRef.current || (ctx && ctx.startedOrg !== getCurrentOrg())) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const data = listQ.data;
  const entities = entitiesQ.data ?? [];
  const activeEntityId = selectedEntityId || data?.legalEntityId || '';
  activeEntityIdRef.current = activeEntityId;
  qrConfigRef.current = data
    ? { legalEntityId: data.legalEntityId, activeConfigId: data.qrConfig.activeConfigId }
    : null;
  const correctionsSummaryQ = useQuery({
    ...orpc.hr.attendance.corrections.list.queryOptions({
      input: {
        month,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
        limit: 100,
      },
    }),
    enabled: canManage && (activeTab === 'attendance' || !listQ.isPending),
    retry: false,
    staleTime: 15_000,
  });
  const workLocationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({
      input: {
        ...(activeEntityId
          ? { legalEntityId: activeEntityId }
          : l1KioskOfflineQ.data?.legalEntityId
            ? { legalEntityId: l1KioskOfflineQ.data.legalEntityId }
            : {}),
        includeArchived: false,
      },
    }),
    enabled: canManage || Boolean(l1KioskOfflineQ.data),
    retry: false,
    staleTime: 30_000,
  });
  const scopedEmployees: readonly HrEmployeeSummary[] = (employeesQ.data ?? []).filter(
    (e) => (e.status === 'active' || e.id === adjEmpId) && (!activeEntityId || e.legalEntityId === activeEntityId),
  );
  const draftRunsForMonth: readonly HrRunSummary[] = (runsQ.data ?? []).filter(
    (r) => r.month === month && r.status === 'draft' && (!activeEntityId || r.legalEntityId === activeEntityId),
  );

  useEffect(() => {
    if (draftRunsForMonth.length > 0 && !draftRunsForMonth.some((r) => r.id === selectedRunId)) {
      setSelectedRunId(draftRunsForMonth[0]!.id);
    } else if (draftRunsForMonth.length === 0) {
      setSelectedRunId('');
    }
  }, [draftRunsForMonth, selectedRunId]);

  useEffect(() => {
    if (!scopedEmployees.some((e) => e.id === adjEmpId)) {
      setAdjEmpId(scopedEmployees[0]?.id ?? '');
    }
  }, [scopedEmployees, adjEmpId]);

  if (meQ.isError || meQ.error) {
    return (
      <PageCanvas>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <LoadError error={meQ.error} refetch={meQ.refetch} isFetching={meQ.isFetching} />
      </PageCanvas>
    );
  }

  if (meQ.isPending) {
    return (
      <PageCanvas>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <HrAttendanceSkeleton />
      </PageCanvas>
    );
  }

  if (!canManage) {
    const hasL1Approvals = Boolean(
      l1ApprovalsQ.data &&
        (l1ApprovalsQ.data.counts.total > 0 ||
          l1ApprovalsQ.data.activeDelegationsAsDelegate.length > 0 ||
          leaveCalendarDeepLink.viewLeaveCalendar),
    );
    const showShifts = Boolean(l1RosterQ.data);
    const showTimesheet = Boolean(l1TimesheetQ.data || l1RosterQ.data);
    const showKiosk = Boolean(l1KioskOfflineQ.data);
    const showExceptions = Boolean(l1WorkbenchQ.data || l1ExceptionsAccessSlug === memberAccessKey);
    const memberManagedLocations = filterManagedWorkLocations(
      workLocationsQ.data?.locations ?? [],
      meQ.data?.userId,
    );
    if (l1RosterQ.data || hasL1Approvals || l1TimesheetQ.data || showKiosk || showExceptions) {
      const hasMemberApprovalsTab = Boolean(hasL1Approvals || l1RosterQ.data || l1TimesheetQ.data);
      const effectiveMemberTab =
        activeTab === 'exceptions' && showExceptions
          ? 'exceptions'
          : activeTab === 'approvals' && hasMemberApprovalsTab
            ? 'approvals'
            : activeTab === 'shifts' && showShifts
              ? 'shifts'
              : activeTab === 'timesheet' && showTimesheet
                ? 'timesheet'
                : activeTab === 'kiosk' && showKiosk
                  ? 'kiosk'
                  : workbenchDeepLink.viewExceptions && showExceptions
                    ? 'exceptions'
                    : hasMemberApprovalsTab
                      ? 'approvals'
                      : showExceptions
                        ? 'exceptions'
                        : 'kiosk';
      return (
        <PageCanvas>
          <PageHeader
            title={t('title')}
            subtitle={t('subtitle')}
            actions={
              showExceptions || showTimesheet ? (
                <div className="flex items-center gap-2">
                  <Label htmlFor="hr-attendance-member-month" className="text-xs text-muted-foreground">
                    {t('monthLabel')}
                  </Label>
                  <Input
                    id="hr-attendance-member-month"
                    type="month"
                    value={month}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (!VALID_MONTH_RE.test(next)) return;
                      monthTouchedRef.current = true;
                      setMonth(next);
                    }}
                    className={`w-40 ${PHONE_INPUT_TARGET}`}
                    data-testid="hr-attendance-member-month"
                  />
                </div>
              ) : undefined
            }
          />
          <Tabs
            value={effectiveMemberTab}
            onValueChange={(next) =>
              handleTabChange(next as 'exceptions' | 'approvals' | 'shifts' | 'timesheet' | 'kiosk')
            }
            className="space-y-6"
            data-testid="hr-attendance-member-tabs"
          >
            <div className="-mb-1 overflow-x-auto pb-1 print:hidden">
              <TabsList
                variant="line"
                aria-label={t('title')}
                className="w-max min-w-full justify-start border-b border-border"
              >
                {showExceptions && (
                  <TabsTrigger
                    id="hr-attendance-member-tab-exceptions"
                    value="exceptions"
                    className={`flex-none px-3 ${PHONE_TARGET}`}
                    render={renderTabTriggerButton(
                      'hr-attendance-member-tab-exceptions',
                      'hr-attendance-member-tabpanel-exceptions',
                      effectiveMemberTab === 'exceptions',
                      'hr-attendance-tab-exceptions',
                    )}
                  >
                    {t('exceptionsTab')}
                  </TabsTrigger>
                )}
                <TabsTrigger
                  id="hr-attendance-member-tab-approvals"
                  value="approvals"
                  className={`flex-none px-3 ${PHONE_TARGET}`}
                  render={renderTabTriggerButton(
                    'hr-attendance-member-tab-approvals',
                    'hr-attendance-member-tabpanel-approvals',
                    effectiveMemberTab === 'approvals',
                    'hr-attendance-tab-approvals',
                  )}
                >
                  {t('approvalsTab')}
                </TabsTrigger>
                {showShifts && (
                  <TabsTrigger
                    id="hr-attendance-member-tab-shifts"
                    value="shifts"
                    className={`flex-none px-3 ${PHONE_TARGET}`}
                    render={renderTabTriggerButton(
                      'hr-attendance-member-tab-shifts',
                      'hr-attendance-member-tabpanel-shifts',
                      effectiveMemberTab === 'shifts',
                      'hr-attendance-tab-shifts',
                    )}
                  >
                    {t('shiftsTab')}
                  </TabsTrigger>
                )}
                {showTimesheet && (
                  <TabsTrigger
                    id="hr-attendance-member-tab-timesheet"
                    value="timesheet"
                    className={`flex-none px-3 ${PHONE_TARGET}`}
                    render={renderTabTriggerButton(
                      'hr-attendance-member-tab-timesheet',
                      'hr-attendance-member-tabpanel-timesheet',
                      effectiveMemberTab === 'timesheet',
                      'hr-attendance-tab-timesheet',
                    )}
                  >
                    {t('timesheetFreezeTab')}
                  </TabsTrigger>
                )}
                {showKiosk && (
                  <TabsTrigger
                    id="hr-attendance-member-tab-kiosk"
                    value="kiosk"
                    className={`flex-none px-3 ${PHONE_TARGET}`}
                    render={renderTabTriggerButton(
                      'hr-attendance-member-tab-kiosk',
                      'hr-attendance-member-tabpanel-kiosk',
                      effectiveMemberTab === 'kiosk',
                      'hr-attendance-tab-kiosk',
                    )}
                  >
                    {t('kioskTab')}
                  </TabsTrigger>
                )}
              </TabsList>
            </div>
            {showExceptions && (
              <TabsContent
                id="hr-attendance-member-tabpanel-exceptions"
                value="exceptions"
                className="space-y-6"
              >
                <HrAttendanceExceptionWorkbenchPanel
                  key={`member:${slug ?? 'org'}`}
                  id="hr-attendance-member-exception-workbench"
                  slug={slug}
                  month={month}
                  focusFreeze={workbenchDeepLink.focusFreeze}
                  highlightArrival={workbenchDeepLink.viewExceptions}
                  arrivalHandledRef={workbenchArrivalHandledRef}
                  onOpenTimesheetTab={showTimesheet ? () => handleTabChange('timesheet') : undefined}
                  onWorkbenchData={handleWorkbenchData}
                  onChanged={refreshAttendance}
                />
              </TabsContent>
            )}
            <TabsContent id="hr-attendance-member-tabpanel-approvals" value="approvals" className="space-y-6">
              <HrTeamLeaveCalendarPanel
                id="hr-attendance-leave-calendar"
                canRequestLeave={true}
                initialFilter={leaveCalendarDeepLink.filterOverdue ? 'overdue' : 'all'}
                highlightArrival={leaveCalendarDeepLink.viewLeaveCalendar}
                onChanged={refreshAttendance}
              />
              <HrApprovalHubPanel canManage={false} onChanged={refreshAttendance} />
            </TabsContent>
            {showShifts && l1RosterQ.data && (
              <TabsContent id="hr-attendance-member-tabpanel-shifts" value="shifts">
                <HrShiftsPanel legalEntityId={l1RosterQ.data.legalEntityId} canManageOrgRoster={false} />
              </TabsContent>
            )}
            {showTimesheet && (
              <TabsContent id="hr-attendance-member-tabpanel-timesheet" value="timesheet">
                <HrTimesheetFreezePanel
                  legalEntityId={l1TimesheetQ.data?.legalEntityId ?? l1RosterQ.data?.legalEntityId}
                  month={month}
                  isAdmin={false}
                  orgTimezone={orgPackResolved ? resolvedOrgTimezone : undefined}
                  onMonthChange={(nextMonth) => {
                    monthTouchedRef.current = true;
                    setMonth(nextMonth);
                  }}
                />
              </TabsContent>
            )}
            {showKiosk && l1KioskOfflineQ.data && (
              <TabsContent id="hr-attendance-member-tabpanel-kiosk" value="kiosk" className="space-y-6">
                <HrKioskOfflineQueue
                  key={`member-offline-${l1KioskOfflineQ.data.legalEntityId}`}
                  legalEntityId={l1KioskOfflineQ.data.legalEntityId}
                  workLocations={memberManagedLocations}
                />
                <HrKioskPanel
                  key={`member-kiosk-${l1KioskOfflineQ.data.legalEntityId}`}
                  legalEntityId={l1KioskOfflineQ.data.legalEntityId}
                  workLocations={memberManagedLocations}
                  canManage={false}
                />
              </TabsContent>
            )}
          </Tabs>
        </PageCanvas>
      );
    }
    return (
      <PageCanvas>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <div data-testid="hr-attendance-forbidden">
          <ErrorText>{t('forbidden')}</ErrorText>
        </div>
      </PageCanvas>
    );
  }

  if (listQ.isError && !data) {
    return (
      <PageCanvas>
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />
      </PageCanvas>
    );
  }

  const visibleRotatedQr = shouldShowRotatedQr({
    currentEntityId: activeEntityId,
    rotatedQr,
    qrConfig: data?.qrConfig,
    isRefreshing: rotateQr.isPending || listQ.isFetching,
  })
    ? rotatedQr
    : null;

  const checkInLink =
    visibleRotatedQr && slug && typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/${slug}/hr/my#qr=${encodeURIComponent(visibleRotatedQr.secret)}`
      : visibleRotatedQr?.secret ?? '';

  const qrSvg = visibleRotatedQr ? buildSafeQrSvg(checkInLink, visibleRotatedQr.secret) : null;

  const openNewAdjust = () => {
    if (adjustOpen && editingRow === null) {
      setAdjustOpen(false);
      return;
    }
    setEditingRow(null);
    setAdjEmpId(scopedEmployees[0]?.id ?? '');
    setAdjDate(localDateInTimeZone(new Date(), resolvedOrgTimezone));
    setAdjIn('08:30');
    setAdjOut('17:30');
    setAdjMethod('manual');
    setAdjStatus('adjusted');
    setAdjNote('');
    setAdjustOpen(true);
  };

  const openEditRow = (row: HrAdminAttendanceRow) => {
    setEditingRow(row);
    setAdjEmpId(row.employeeId);
    setAdjDate(row.workDate);
    setAdjIn(toLocalTimeInput(row.checkedInAt, resolvedOrgTimezone));
    setAdjOut(toLocalTimeInput(row.checkedOutAt, resolvedOrgTimezone));
    setAdjMethod(row.checkInMethod);
    setAdjStatus(row.status === 'missing_checkout' ? 'adjusted' : row.status);
    setAdjNote(row.note ?? '');
    setAdjustOpen(true);
  };

  const adminActiveTab = activeTab === 'exceptions' ? 'attendance' : activeTab;

  const logs = data?.logs ?? [];
  const anomalies = data?.anomalies ?? [];
  const correctionRows: readonly HrAttendanceCorrectionView[] = correctionsSummaryQ.data ?? [];
  const pendingCorrectionsCount = correctionRows.filter(
    (c) => c.status === 'pending' || c.status === 'pending_l1' || c.status === 'pending_final',
  ).length;
  const currentMonthRollup =
    rollupResult && rollupResult.month === month ? rollupResult : null;

  return (
    <PageCanvas>
      <div className="print:hidden">
        <PageHeader
          title={t('title')}
          subtitle={t('subtitle')}
          info={t('subtitleInfo')}
          actions={
            <div className="flex flex-wrap items-center gap-3">
              {entities.length > 1 && (
                <div className="flex items-center gap-2">
                  <Label htmlFor="hr-attendance-entity" className="text-xs text-muted-foreground">
                    {t('entityLabel')}
                  </Label>
                  <NativeSelect
                    id="hr-attendance-entity"
                    value={activeEntityId}
                    onChange={(e) => {
                      const next = entitySwitchResetState(e.target.value);
                      setSelectedEntityId(next.selectedEntityId);
                      setRotatedQr(next.rotatedQr);
                      setCopiedUrl(next.copiedUrl);
                      setLyBrief(next.lyBrief);
                      setRollupResult(next.rollupResult);
                      setAdjustOpen(next.adjustOpen);
                      setEditingRow(next.editingRow);
                      setAdjNote(next.adjNote);
                      setAdjEmpId(next.adjEmpId);
                    }}
                    className={PHONE_SELECT_TARGET}
                    data-testid="hr-attendance-entity"
                  >
                    {entities.map((ent) => (
                      <NativeSelectOption key={ent.id} value={ent.id}>
                        {ent.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
              <div className="flex items-center gap-2">
                <Label htmlFor="hr-attendance-month" className="text-xs text-muted-foreground">
                  {t('monthLabel')}
                </Label>
                <Input
                  id="hr-attendance-month"
                  type="month"
                  value={month}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (!VALID_MONTH_RE.test(next)) return;
                    monthTouchedRef.current = true;
                    setMonth(next);
                    setLyBrief(null);
                    setRollupResult(null);
                  }}
                  className={`w-40 ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-attendance-month"
                />
              </div>
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={anomaliesOnly}
                  onCheckedChange={(checked) => startTransition(() => setAnomaliesOnly(Boolean(checked)))}
                  data-testid="hr-attendance-anomalies-only"
                />
                <span>{t('anomaliesOnly')}</span>
              </label>
            </div>
          }
        />
      </div>

      {entitiesQ.isError && <LoadError error={entitiesQ.error} refetch={entitiesQ.refetch} isFetching={entitiesQ.isFetching} />}

      <Tabs
        value={adminActiveTab}
        onValueChange={(next) => handleTabChange(next as 'attendance' | 'shifts' | 'approvals' | 'timesheet' | 'kiosk')}
        className="space-y-6"
        data-testid="hr-attendance-tabs"
      >
        <div className="-mb-1 overflow-x-auto pb-1 print:hidden">
          <TabsList
            variant="line"
            aria-label={t('title')}
            className="w-max min-w-full justify-start border-b border-border"
          >
            <TabsTrigger
              id="hr-attendance-tab-attendance"
              value="attendance"
              className={`flex-none px-3 ${PHONE_TARGET}`}
              render={renderTabTriggerButton(
                'hr-attendance-tab-attendance',
                'hr-attendance-tabpanel-attendance',
                adminActiveTab === 'attendance',
                'hr-attendance-tab-attendance',
              )}
            >
              {t('attendanceTab')}
            </TabsTrigger>
            <TabsTrigger
              id="hr-attendance-tab-shifts"
              value="shifts"
              className={`flex-none px-3 ${PHONE_TARGET}`}
              render={renderTabTriggerButton(
                'hr-attendance-tab-shifts',
                'hr-attendance-tabpanel-shifts',
                adminActiveTab === 'shifts',
                'hr-attendance-tab-shifts',
              )}
            >
              {t('shiftsTab')}
            </TabsTrigger>
            <TabsTrigger
              id="hr-attendance-tab-approvals"
              value="approvals"
              className={`flex-none px-3 ${PHONE_TARGET}`}
              render={renderTabTriggerButton(
                'hr-attendance-tab-approvals',
                'hr-attendance-tabpanel-approvals',
                adminActiveTab === 'approvals',
                'hr-attendance-tab-approvals',
              )}
            >
              {t('approvalsTab')}
            </TabsTrigger>
            <TabsTrigger
              id="hr-attendance-tab-timesheet"
              value="timesheet"
              className={`flex-none px-3 ${PHONE_TARGET}`}
              render={renderTabTriggerButton(
                'hr-attendance-tab-timesheet',
                'hr-attendance-tabpanel-timesheet',
                adminActiveTab === 'timesheet',
                'hr-attendance-tab-timesheet',
              )}
            >
              {t('timesheetFreezeTab')}
            </TabsTrigger>
            <TabsTrigger
              id="hr-attendance-tab-kiosk"
              value="kiosk"
              className={`flex-none px-3 ${PHONE_TARGET}`}
              render={renderTabTriggerButton(
                'hr-attendance-tab-kiosk',
                'hr-attendance-tabpanel-kiosk',
                adminActiveTab === 'kiosk',
                'hr-attendance-tab-kiosk',
              )}
            >
              {t('kioskTab')}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent id="hr-attendance-tabpanel-kiosk" value="kiosk" className="space-y-6">
          <HrKioskOfflineQueue
            key={`offline-${activeEntityId || 'default'}`}
            legalEntityId={activeEntityId}
            workLocations={workLocationsQ.data?.locations ?? []}
            kioskAnomalies={lyBrief?.kioskAnomalies ?? []}
            onChanged={refreshAttendance}
          />
          <HrKioskPanel
            key={`kiosk-${activeEntityId || 'default'}`}
            legalEntityId={activeEntityId}
            workLocations={workLocationsQ.data?.locations ?? []}
            canManage={true}
            onChanged={refreshAttendance}
          />
        </TabsContent>

        <TabsContent id="hr-attendance-tabpanel-approvals" value="approvals" className="space-y-6">
          <HrTeamLeaveCalendarPanel
            id="hr-attendance-leave-calendar"
            legalEntityId={activeEntityId || undefined}
            canRequestLeave={false}
            initialFilter={leaveCalendarDeepLink.filterOverdue ? 'overdue' : 'all'}
            highlightArrival={leaveCalendarDeepLink.viewLeaveCalendar}
            onChanged={refreshAttendance}
          />
          <HrApprovalHubPanel
            legalEntityId={activeEntityId}
            canManage={true}
            onChanged={refreshAttendance}
          />
          <HrChatSettingsPanel canManage={true} />
        </TabsContent>

        <TabsContent id="hr-attendance-tabpanel-shifts" value="shifts">
          <HrShiftsPanel
            key={activeEntityId || 'default'}
            legalEntityId={activeEntityId}
            canManageOrgRoster={true}
          />
        </TabsContent>

        <TabsContent id="hr-attendance-tabpanel-timesheet" value="timesheet">
          <HrTimesheetFreezePanel
            legalEntityId={activeEntityId}
            month={month}
            isAdmin={true}
            orgTimezone={orgPackResolved ? resolvedOrgTimezone : undefined}
            onMonthChange={(nextMonth) => {
              monthTouchedRef.current = true;
              setMonth(nextMonth);
            }}
          />
        </TabsContent>

        <TabsContent id="hr-attendance-tabpanel-attendance" value="attendance" className="space-y-6">
          {/* Stage 45: Unified Exception-First Time/OT Workbench & Pre-Payroll Handoff Strip */}
          <HrAttendanceExceptionWorkbenchPanel
            key={`admin:${slug ?? 'org'}`}
            id="hr-attendance-exception-workbench"
            slug={slug}
            legalEntityId={selectedEntityId || undefined}
            month={month}
            focusFreeze={workbenchDeepLink.focusFreeze}
            highlightArrival={workbenchDeepLink.viewExceptions}
            arrivalHandledRef={workbenchArrivalHandledRef}
            attendanceLogs={data ? logs : undefined}
            onOpenTimesheetTab={() => handleTabChange('timesheet')}
            onWorkbenchData={handleWorkbenchData}
            onChanged={refreshAttendance}
          />

          {listQ.isLoading && !data ? (
            <HrAttendanceBodySkeleton />
          ) : (
            <StatStrip columns={4} className="print:hidden" data-testid="hr-attendance-stat-strip">
              <StatCard
                density="compact"
                label={t('stats.logs')}
                value={f.number(logs.length)}
              />
              <StatCard
                density="compact"
                label={t('stats.anomalies')}
                value={f.number(anomalies.length)}
                delta={anomalies.length > 0 ? t('stats.needsReview') : t('stats.allClear')}
                deltaTone={anomalies.length > 0 ? 'negative' : 'positive'}
                active={anomaliesOnly}
                onClick={() => startTransition(() => setAnomaliesOnly((prev) => !prev))}
              />
              <StatCard
                density="compact"
                label={t('stats.pendingCorrections')}
                value={correctionsSummaryQ.data ? f.number(pendingCorrectionsCount) : '-'}
              />
              <StatCard
                density="compact"
                label={t('stats.rollupStatus')}
                value={
                  draftRunsForMonth.length > 0
                    ? t('stats.draftRunsCount', { count: draftRunsForMonth.length })
                    : t('stats.noDraftRun')
                }
                delta={
                  currentMonthRollup
                    ? t('stats.lastRollupUpdated', { count: currentMonthRollup.updatedCount })
                    : undefined
                }
                deltaTone={currentMonthRollup ? 'positive' : 'neutral'}
              />
            </StatStrip>
          )}
          {listQ.isError && <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />}

          {/* Secondary Section 1: Office QR, Geofence, Comp-Off, Legacy Brief & Rollup */}
          <DisclosureCard
            key={`setup:${workbenchDeepLink.viewExceptions ? 'exc' : 'def'}`}
            title={t('sections.setupTitle')}
            summary={t('sections.setupSummary')}
            defaultOpen={false}
            keepMounted={true}
            className="print:border-0"
            data-testid="hr-attendance-section-setup"
          >
            <div className="space-y-6">
              {/* Office QR Management */}
              <Card className="block space-y-4 p-4 print:border-0 print:p-0" data-testid="hr-attendance-qr-card">
        <div className="flex flex-wrap items-start justify-between gap-3 print:hidden">
          <div>
            <h2 className="text-base font-semibold">{t('qrTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('qrPrivacyNote')}</p>
            {data?.qrConfig.configured && data.qrConfig.rotatedAt ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('qrConfigured', { time: f.dateTime(data.qrConfig.rotatedAt) })}
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">{t('qrNotConfigured')}</p>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            loading={rotateQr.isPending}
            className={PHONE_TARGET}
            onClick={() => rotateQr.mutate(activeEntityId ? { legalEntityId: activeEntityId } : {})}
            data-testid="hr-attendance-qr-rotate"
          >
            {t('qrRotateBtn')}
          </Button>
        </div>

        {rotateQr.error && <ErrorText>{errorMessage(rotateQr.error)}</ErrorText>}

        {visibleRotatedQr && qrSvg && (
          <div
            className="flex flex-wrap items-center gap-6 rounded-lg bg-muted/30 p-4 print:bg-transparent print:p-0"
            data-testid="hr-attendance-qr-poster"
          >
            <div className="rounded-lg bg-image-surface p-3 text-foreground dark:text-background">
              <svg
                viewBox={qrSvg.viewBox}
                className="h-44 w-44"
                role="img"
                aria-label={t('qrPosterTitle')}
                shapeRendering="crispEdges"
              >
                <path d={qrSvg.d} fill="currentColor" />
              </svg>
            </div>
            <div className="flex-1 min-w-60 space-y-2">
              <h3 className="text-sm font-semibold">{t('qrPosterTitle')}</h3>
              <div>
                <div className="text-xs text-muted-foreground">{t('qrSecretLabel')}</div>
                <code className="block break-all rounded bg-muted px-2 py-1 text-xs" data-testid="hr-attendance-qr-secret">
                  {visibleRotatedQr.secret}
                </code>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">{t('qrLinkLabel')}</div>
                <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{checkInLink}</code>
              </div>
              <div className="flex flex-wrap gap-2 pt-1 print:hidden">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={async () => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      try {
                        await navigator.clipboard.writeText(checkInLink);
                        setCopiedUrl(true);
                        toast(t('toastQrCopied'), 'success');
                      } catch {
                        // Ignore denied clipboard permissions cleanly.
                      }
                    }
                  }}
                >
                  {copiedUrl ? t('qrCopied') : t('qrCopyLink')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => {
                    if (typeof window !== 'undefined') window.print();
                  }}
                >
                  {t('qrPrintBtn')}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Card>

      {/* Opt-in Workplace GPS / WiFi Geofencing */}
      <HrGeofencePanel
        key={activeEntityId || 'default'}
        legalEntityId={activeEntityId}
        geofences={data?.geofences ?? []}
        workLocations={workLocationsQ.data?.locations ?? []}
        onChanged={refreshAttendance}
      />

      {/* Deterministic Anomalies & Optional Ly Brief */}
      <Card className="block space-y-3 p-4 print:hidden" data-testid="hr-attendance-anomalies-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">
            {t('anomaliesTitle')} ({anomalies.length})
          </h2>
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={askLy.isPending}
            className={PHONE_TARGET}
            onClick={() =>
              askLy.mutate({
                month,
                ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
                lang: locale === 'en' ? 'en' : 'vi',
              })
            }
            data-testid="hr-attendance-anomalies-ask"
          >
            {t('anomaliesAskLy')}
          </Button>
        </div>

        {askLy.error && <ErrorText>{errorMessage(askLy.error)}</ErrorText>}

        {anomalies.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('anomaliesEmpty', { month })}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {anomalies.slice(0, 12).map((a) => (
              <Badge key={`${a.logId}:${a.kind}`} variant="outline">
                {a.employeeName} · {a.workDate}: {ta(`anomalies.${a.kind}`)}
              </Badge>
            ))}
          </div>
        )}

        {lyBrief && (
          <div className="space-y-1 rounded-md bg-muted/30 p-3 text-sm" data-testid="hr-attendance-ly-brief">
            {lyBrief.summary && <p className="font-medium">{lyBrief.summary}</p>}
            {(lyBrief.pendingCorrections?.length ?? 0) > 0 && (
              <p className="text-xs font-medium text-foreground" data-testid="hr-attendance-ly-corrections-summary">
                {t('lyPendingCorrections', {
                  count: String(lyBrief.pendingCorrections?.length ?? 0),
                  clean: String(lyBrief.cleanCorrectionCount ?? 0),
                })}
              </p>
            )}
            {lyBrief.highlights.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-0.5">
                {lyBrief.highlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            )}
            {orgPackResolved && !isGlobalOrg && (lyBrief.ytdOvertimeAlerts?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1" data-testid="hr-attendance-ly-ytd-ot-alerts">
                {lyBrief.ytdOvertimeAlerts?.map((alert) => (
                  <Badge
                    key={alert.employeeId}
                    variant={alert.level === 'exceeded' ? 'destructive' : 'warning'}
                  >
                    {t('lyYtdOvertimeBadge', {
                      name: alert.employeeName,
                      hours: alert.ytdHours,
                      cap: String(alert.annualCapHours),
                      percent: String(alert.percentOfCap),
                    })}
                  </Badge>
                ))}
              </div>
            )}
            {(lyBrief.compensatoryWorkdayOverlaps?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1" data-testid="hr-attendance-ly-comp-overlaps">
                {lyBrief.compensatoryWorkdayOverlaps?.map((ov) => (
                  <Badge key={`${ov.employeeId}:${ov.workDate}:${ov.source}`} variant="warning">
                    {t('lyCompOverlapBadge', {
                      name: ov.employeeName,
                      date: ov.workDate,
                      label: ov.label,
                    })}
                  </Badge>
                ))}
              </div>
            )}
            {(lyBrief.kioskAnomalies?.length ?? 0) > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="hr-attendance-ly-kiosk-anomalies">
                {lyBrief.kioskAnomalies?.map((ka, idx) => (
                  <Badge
                    key={`${ka.kind}:${ka.employeeId ?? ka.deviceId ?? idx}:${ka.workDate ?? ''}`}
                    variant={ka.severity === 'high' ? 'destructive' : 'warning'}
                  >
                    {t(`kiosk.offlineQueue.anomalies.kinds.${ka.kind}`)}
                    {ka.employeeName ? ` · ${ka.employeeName}` : ''}
                    {ka.deviceName ? ` · ${ka.deviceName}` : ''}
                    {`: ${ka.detail}`}
                  </Badge>
                ))}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => handleTabChange('kiosk')}
                  data-testid="hr-attendance-open-kiosk-tab-btn"
                >
                  {t('kiosk.openKioskTabBtn')}
                </Button>
              </div>
            )}
            {!lyBrief.ai.ok && <p className="text-xs text-muted-foreground">{t('anomaliesAiOff')}</p>}
          </div>
        )}
      </Card>

      {/* Keep layout/paint containment without content-visibility size locking so expanded forms/tables never overflow siblings at 360px (#9372). */}
      <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
        <HrCompOffLedgerPanel
          legalEntityId={activeEntityId}
          employees={scopedEmployees}
        />
      </div>

      {/* Monthly Rollup to Draft Payroll */}
      <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
      <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-rollup-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{t('rollupTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('rollupSubtitle')}</p>
          </div>
          {slug && (
            <Link
              to="/$slug/hr/payroll"
              params={{ slug }}
              className={`inline-flex items-center text-sm font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
            >
              {t('openPayrollLink')}
            </Link>
          )}
        </div>

        {runsQ.isError ? (
          <LoadError error={runsQ.error} refetch={runsQ.refetch} isFetching={runsQ.isFetching} />
        ) : draftRunsForMonth.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-attendance-no-draft-run">
            {t('rollupNoDraftRun', { month })}
          </p>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-56">
                <Label htmlFor="hr-attendance-rollup-run" className="text-xs text-muted-foreground">
                  {t('rollupRunLabel')}
                </Label>
                <NativeSelect
                  id="hr-attendance-rollup-run"
                  value={selectedRunId}
                  onChange={(e) => setSelectedRunId(e.target.value)}
                  className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                  data-testid="hr-attendance-rollup-run"
                >
                  {draftRunsForMonth.map((r) => (
                    <NativeSelectOption key={r.id} value={r.id}>
                      {r.month} ({r.workingDays}d · {r.lines})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Button
                type="button"
                loading={rollupMut.isPending}
                disabled={!selectedRunId}
                className={PHONE_TARGET}
                onClick={() => rollupMut.mutate({ runId: selectedRunId, allowIncomplete })}
                data-testid="hr-attendance-rollup-btn"
              >
                {t('rollupBtn')}
              </Button>
            </div>

            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={allowIncomplete}
                onCheckedChange={(checked) => setAllowIncomplete(Boolean(checked))}
                data-testid="hr-attendance-allow-incomplete"
              />
              <span>{t('rollupAllowIncomplete')}</span>
            </label>
          </div>
        )}

        {rollupMut.error && <ErrorText>{errorMessage(rollupMut.error)}</ErrorText>}

        {rollupResult && rollupResult.runId === selectedRunId && rollupResult.month === month && (
          <div className="space-y-3" data-testid="hr-attendance-rollup-result">
            <p className="text-sm font-medium">
              {t('rollupDone', { updated: String(rollupResult.updatedCount), skipped: String(rollupResult.skippedEmployeeCount) })}
            </p>
            {rollupResult.rows.length > 0 && (
              <DataTable
                stacked
                head={[
                  t('rollupTableEmployee'),
                  t('rollupTableWorkedDays'),
                  t('rollupTablePaidLeave'),
                  t('rollupTableUnpaidLeave'),
                  t('rollupTableWorkedHours'),
                  t('rollupTableOtHours'),
                  t('rollupTableNightHours'),
                ]}
                numeric={[1, 2, 3, 4, 5, 6]}
              >
                {rollupResult.rows.map((r) => (
                  <TableRow key={r.lineId}>
                    <TableCell data-label={t('rollupTableEmployee')} className="font-medium">{r.employeeName}</TableCell>
                    <TableCell data-label={t('rollupTableWorkedDays')} className="text-right tabular-nums">{r.workedDays}</TableCell>
                    <TableCell data-label={t('rollupTablePaidLeave')} className="text-right tabular-nums">{r.paidLeaveDays}</TableCell>
                    <TableCell data-label={t('rollupTableUnpaidLeave')} className="text-right tabular-nums">{r.unpaidLeaveDays}</TableCell>
                    <TableCell data-label={t('rollupTableWorkedHours')} className="text-right tabular-nums">{r.workedHours ?? '-'}</TableCell>
                    <TableCell data-label={t('rollupTableOtHours')} className="text-right tabular-nums">{r.overtimeHours}</TableCell>
                    <TableCell data-label={t('rollupTableNightHours')} className="text-right tabular-nums">{r.nightHours}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </div>
        )}
      </Card>
      </div>
            </div>
          </DisclosureCard>

          {/* Secondary Section 2: Holiday Calendar, VN OT Cap (VN-only) & Leave Carryover */}
          <DisclosureCard
            key={`cal:${workbenchDeepLink.viewExceptions ? 'exc' : 'def'}`}
            title={
              orgPackResolved && !isGlobalOrg
                ? t('sections.calendarsTitle')
                : t('sections.calendarsTitleGlobal')
            }
            summary={
              orgPackResolved && !isGlobalOrg
                ? t('sections.calendarsSummary')
                : t('sections.calendarsSummaryGlobal')
            }
            defaultOpen={!workbenchDeepLink.viewExceptions}
            keepMounted={true}
            className="print:hidden"
            data-testid="hr-attendance-section-calendars"
          >
            <div className="space-y-6">
              {/* Stage 11A: Org Holiday & Compensatory Calendar + VN-only Annual 200h/300h Overtime Cap Tracker */}
              <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
                <HrHolidayCalendarPanel
                  key={`holiday:${activeEntityId || 'default'}`}
                  legalEntityId={activeEntityId}
                  year={Number(month.slice(0, 4))}
                  isGlobalPack={orgPackResolved ? isGlobalOrg : undefined}
                  orgTimezone={orgPackResolved ? resolvedOrgTimezone : undefined}
                  onChanged={refreshAttendance}
                />
              </div>
              {orgPackResolved && !isGlobalOrg && (
                <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
                  <HrAnnualOvertimeCapPanel
                    key={`otcap:${activeEntityId || 'default'}`}
                    legalEntityId={activeEntityId}
                    year={Number(month.slice(0, 4))}
                    isGlobalPack={false}
                    onChanged={refreshAttendance}
                  />
                </div>
              )}

              {/* Year-End Leave Carry-Over, Q1 Expiry & Payout Settlement (Stage 11B) */}
              <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
                <HrLeaveCarryoverPanel legalEntityId={activeEntityId || undefined} />
              </div>
            </div>
          </DisclosureCard>

          {/* Secondary Section 3: Corrections Queue, Import & Raw Attendance Logs */}
          <DisclosureCard
            key={`logs:${workbenchDeepLink.viewExceptions ? 'exc' : 'def'}`}
            title={t('sections.logsTitle')}
            summary={t('sections.logsSummary')}
            badge={
              <Badge variant="outline" className="tabular-nums">
                {f.number(logs.length)}
              </Badge>
            }
            defaultOpen={!workbenchDeepLink.viewExceptions}
            keepMounted={true}
            className="print:hidden"
            data-testid="hr-attendance-section-logs"
          >
            <div className="space-y-6">
              {/* Self-service Attendance Corrections Queue */}
              <HrAttendanceCorrectionsQueuePanel
                month={month}
                legalEntityId={activeEntityId}
                onChanged={refreshAttendance}
              />

              {/* Attendance Logs & Manual Adjustment */}
              {importOpen && (
                <HrAttendanceImportPanel
                  legalEntityId={activeEntityId}
                  onCommitted={refreshAttendance}
                  onClose={() => setImportOpen(false)}
                />
              )}

              <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-logs-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-base font-semibold">{t('logsTitle', { count: String(logs.length) })}</h2>
                      <p className="text-xs text-muted-foreground">
                        {orgPackResolved && !isGlobalOrg
                          ? t('noLateFineNote')
                          : t('noLateFineNoteGlobal')}
                      </p>
                    </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setImportOpen((prev) => !prev)}
              data-testid="hr-attendance-open-import"
            >
              {t('import.openBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={openNewAdjust}
              data-testid="hr-attendance-add-adjust"
            >
              {t('addAdjustBtn')}
            </Button>
          </div>
        </div>

        {employeesQ.isError && <LoadError error={employeesQ.error} refetch={employeesQ.refetch} isFetching={employeesQ.isFetching} />}

        {adjustOpen && (
          <form
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!adjEmpId || !adjDate) return;
              const payload = buildAttendanceAdjustInput({
                editingRow,
                employeeId: adjEmpId,
                workDate: adjDate,
                checkedInTime: adjIn,
                checkedOutTime: adjOut,
                checkInMethod: adjMethod,
                status: adjStatus,
                note: adjNote,
                timeZone: resolvedOrgTimezone,
              });
              if (
                hasInvalidAdjustmentTime({
                  checkedInTime: adjIn,
                  checkedOutTime: adjOut,
                  checkedInAt: payload.checkedInAt,
                  checkedOutAt: payload.checkedOutAt,
                })
              ) {
                toast(t('toastInvalidTime'), 'error');
                return;
              }
              saveAdjust.mutate(payload);
            }}
            data-testid="hr-attendance-adjust-form"
          >
            <h3 className="text-sm font-semibold">{t('adjustTitle')}</h3>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <Label htmlFor="adj-emp" className="text-xs text-muted-foreground">
                  {t('adjustEmployee')}
                </Label>
                <NativeSelect
                  id="adj-emp"
                  value={adjEmpId}
                  onChange={(e) => setAdjEmpId(e.target.value)}
                  className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                  data-testid="hr-attendance-adj-employee"
                >
                  {scopedEmployees.map((emp) => (
                    <NativeSelectOption key={emp.id} value={emp.id}>
                      {emp.displayName}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div>
                <Label htmlFor="adj-date" className="text-xs text-muted-foreground">
                  {t('adjustDate')}
                </Label>
                <Input
                  id="adj-date"
                  type="date"
                  value={adjDate}
                  onChange={(e) => {
                    adjDateTouchedRef.current = true;
                    setAdjDate(e.target.value);
                  }}
                  className={`mt-1 ${PHONE_INPUT_TARGET}`}
                  required
                  data-testid="hr-attendance-adj-date"
                />
              </div>
              <div>
                <Label htmlFor="adj-status" className="text-xs text-muted-foreground">
                  {t('adjustStatus')}
                </Label>
                <NativeSelect
                  id="adj-status"
                  value={adjStatus}
                  onChange={(e) => setAdjStatus(e.target.value as 'adjusted' | 'present' | 'half_day')}
                  className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                >
                  <NativeSelectOption value="adjusted">{ta('statuses.adjusted')}</NativeSelectOption>
                  <NativeSelectOption value="present">{ta('statuses.present')}</NativeSelectOption>
                  <NativeSelectOption value="half_day">{ta('statuses.half_day')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div>
                <Label htmlFor="adj-in" className="text-xs text-muted-foreground">
                  {t('adjustIn')}
                </Label>
                <Input
                  id="adj-in"
                  type="time"
                  value={adjIn}
                  onChange={(e) => setAdjIn(e.target.value)}
                  className={`mt-1 ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-attendance-adj-in"
                />
              </div>
              <div>
                <Label htmlFor="adj-out" className="text-xs text-muted-foreground">
                  {t('adjustOut')}
                </Label>
                <Input
                  id="adj-out"
                  type="time"
                  value={adjOut}
                  onChange={(e) => setAdjOut(e.target.value)}
                  className={`mt-1 ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-attendance-adj-out"
                />
              </div>
              <div>
                <Label htmlFor="adj-method" className="text-xs text-muted-foreground">
                  {t('adjustMethod')}
                </Label>
                <NativeSelect
                  id="adj-method"
                  value={adjMethod}
                  onChange={(e) => setAdjMethod(e.target.value as HrAttendanceMethod)}
                  className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                >
                  {HR_ATTENDANCE_METHODS.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {ta(`methods.${m}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
            <div>
              <Label htmlFor="adj-note" className="text-xs text-muted-foreground">
                {t('adjustNote')}
              </Label>
              <Input
                id="adj-note"
                value={adjNote}
                onChange={(e) => setAdjNote(e.target.value)}
                maxLength={500}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-adj-note"
              />
            </div>
            {saveAdjust.error && <ErrorText>{errorMessage(saveAdjust.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                loading={saveAdjust.isPending}
                disabled={!adjEmpId}
                className={PHONE_TARGET}
                data-testid="hr-attendance-adj-save"
              >
                {t('adjustSave')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => {
                  setAdjustOpen(false);
                  setEditingRow(null);
                }}
              >
                {t('adjustCancel')}
              </Button>
            </div>
          </form>
        )}

        {decideExceptionMut.error && <ErrorText>{errorMessage(decideExceptionMut.error)}</ErrorText>}

        {logs.length > 0 && (() => {
          const availableStatuses = Array.from(new Set(logs.map((row) => row.status)));
          const effectiveStatusFilter = logStatusFilter !== '' && availableStatuses.includes(logStatusFilter as typeof logs[number]['status']) ? logStatusFilter : '';
          return (
            <FilterBar
              variant="embedded"
              className="-mx-4 border-t border-border"
              data-testid="hr-attendance-logs-filter"
              search={
                <Input
                  type="search"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder={t('filter.searchEmployee')}
                  aria-label={t('filter.searchEmployee')}
                  className={`w-56 max-w-full ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-attendance-logs-search"
                />
              }
              filters={
                <NativeSelect
                  value={effectiveStatusFilter}
                  onChange={(e) => {
                    const next = e.target.value;
                    startTransition(() => setLogStatusFilter(next));
                  }}
                  aria-label={t('colStatus')}
                  className={PHONE_SELECT_TARGET}
                  data-testid="hr-attendance-logs-status-filter"
                >
                  <NativeSelectOption value="">{t('filter.statusAll')}</NativeSelectOption>
                  {availableStatuses.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {ta(`statuses.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              }
              hasActiveFilters={logSearch.trim() !== '' || effectiveStatusFilter !== ''}
              onClearAll={() => {
                setLogSearch('');
                startTransition(() => setLogStatusFilter(''));
              }}
              clearLabel={t('filter.clearFilters')}
            />
          );
        })()}

        {logs.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        ) : (() => {
          const availableStatuses = Array.from(new Set(logs.map((row) => row.status)));
          const effectiveStatusFilter = logStatusFilter !== '' && availableStatuses.includes(logStatusFilter as typeof logs[number]['status']) ? logStatusFilter : '';
          const filteredLogs = logs.filter((row) => {
            if (effectiveStatusFilter !== '' && row.status !== effectiveStatusFilter) return false;
            const q = deferredLogSearch.trim().toLowerCase();
            if (q !== '' && !row.employeeName.toLowerCase().includes(q)) return false;
            return true;
          });
          return filteredLogs.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('empty')}</p>
          ) : (
            <DataTable
              stacked
              head={[
                t('colEmployee'),
                t('colDate'),
                t('colIn'),
                t('colOut'),
                t('colDuration'),
                t('colMethod'),
                t('colStatus'),
                t('colNote'),
                t('colActions'),
              ]}
            >
              {filteredLogs.map((row) => (
              <TableRow key={row.id} data-testid={`hr-attendance-row-${row.id}`}>
                <TableCell data-label={t('colEmployee')} className="font-medium">{row.employeeName}</TableCell>
                <TableCell data-label={t('colDate')} className="tabular-nums">{row.workDate}</TableCell>
                <TableCell data-label={t('colIn')} className="tabular-nums">{formatTimeInTimeZone(row.checkedInAt, resolvedOrgTimezone) || '-'}</TableCell>
                <TableCell data-label={t('colOut')} className="tabular-nums">{formatTimeInTimeZone(row.checkedOutAt, resolvedOrgTimezone) || '-'}</TableCell>
                <TableCell data-label={t('colDuration')} className="tabular-nums">{formatMinutesLabel(row.workedMinutes)}</TableCell>
                <TableCell data-label={t('colMethod')}>{ta(`methods.${row.checkInMethod}`)}</TableCell>
                <TableCell data-label={t('colStatus')}>
                  <div className="flex flex-wrap gap-1">
                    <Badge
                      variant={
                        row.status === 'missing_checkout' && row.workDate < (data?.today ?? '')
                          ? 'destructive'
                          : row.status === 'present'
                            ? 'brand'
                            : 'secondary'
                      }
                    >
                      {ta(`statuses.${row.status}`)}
                    </Badge>
                    {row.geofenceStatus === 'verified' && (
                      <Badge variant="secondary">
                        {typeof row.geofenceDistanceMeters === 'number'
                          ? ta('geofenceBadges.verifiedDistance', { meters: String(row.geofenceDistanceMeters) })
                          : ta('geofenceBadges.verified')}
                      </Badge>
                    )}
                    {row.geofenceStatus === 'out_of_zone' && (
                      <Badge variant="warning">
                        {typeof row.geofenceDistanceMeters === 'number'
                          ? ta('geofenceBadges.outOfZoneDistance', { meters: String(row.geofenceDistanceMeters) })
                          : ta('geofenceBadges.out_of_zone')}
                      </Badge>
                    )}
                    {row.geofenceStatus === 'unverified' && (
                      <Badge variant="outline">{ta('geofenceBadges.unverified')}</Badge>
                    )}
                    {row.wifiVerified === true && (
                      <Badge variant="secondary">{ta('geofenceBadges.wifiOk')}</Badge>
                    )}
                    {row.checkoutGeofenceStatus === 'verified' && (
                      <Badge variant="secondary">
                        {typeof row.checkoutDistanceMeters === 'number'
                          ? ta('geofenceBadges.checkoutVerifiedDistance', { meters: String(row.checkoutDistanceMeters) })
                          : ta('geofenceBadges.checkoutVerified')}
                      </Badge>
                    )}
                    {row.checkoutGeofenceStatus === 'out_of_zone' && (
                      <Badge variant="warning">
                        {typeof row.checkoutDistanceMeters === 'number'
                          ? ta('geofenceBadges.checkoutOutOfZoneDistance', { meters: String(row.checkoutDistanceMeters) })
                          : ta('geofenceBadges.checkoutOutOfZone')}
                      </Badge>
                    )}
                    {row.checkoutGeofenceStatus === 'unverified' && (
                      <Badge variant="outline">{ta('geofenceBadges.checkoutUnverified')}</Badge>
                    )}
                    {row.exceptionStatus === 'pending' && (
                      <Badge variant="outline">
                        {row.exceptionDecidedAt &&
                        (row.checkoutGeofenceStatus === 'out_of_zone' || row.checkoutGeofenceStatus === 'unverified')
                          ? ta('geofenceBadges.exceptionReopenedCheckout')
                          : ta('geofenceBadges.exceptionPending')}
                      </Badge>
                    )}
                    {row.exceptionStatus === 'approved' && (
                      <Badge variant="brand">{ta('geofenceBadges.exceptionApproved')}</Badge>
                    )}
                    {row.exceptionStatus === 'rejected' && (
                      <Badge variant="destructive">{ta('geofenceBadges.exceptionRejected')}</Badge>
                    )}
                    {row.anomalies.map((kind) => (
                      <Badge key={kind} variant="outline">
                        {ta(`anomalies.${kind}`)}
                      </Badge>
                    ))}
                    {row.shiftTemplateCode && (
                      <Badge variant="outline">{row.shiftTemplateCode}</Badge>
                    )}
                    {(row.lateMinutes ?? 0) > 0 && (
                      <Badge variant="warning">{t('lateMinutesBadge', { minutes: String(row.lateMinutes) })}</Badge>
                    )}
                    {(row.earlyLeaveMinutes ?? 0) > 0 && (
                      <Badge variant="warning">{t('earlyLeaveMinutesBadge', { minutes: String(row.earlyLeaveMinutes) })}</Badge>
                    )}
                    {(row.nightMinutes ?? 0) > 0 && (
                      <Badge variant="secondary">{t('nightMinutesBadge', { minutes: String(row.nightMinutes) })}</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell data-label={t('colNote')} className="text-sm text-muted-foreground">{row.note ?? ''}</TableCell>
                <TableCell data-label={t('colActions')}>
                  <div className="flex flex-wrap items-center gap-1">
                    {row.exceptionStatus === 'pending' && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          loading={
                            decideExceptionMut.isPending &&
                            decideExceptionMut.variables?.logId === row.id &&
                            decideExceptionMut.variables?.decision === 'approved'
                          }
                          disabled={
                            decideExceptionMut.isPending &&
                            decideExceptionMut.variables?.logId === row.id
                          }
                          className={PHONE_TARGET}
                          aria-label={t('approveExceptionAria', { name: row.employeeName, date: row.workDate })}
                          onClick={() => decideExceptionMut.mutate({ logId: row.id, decision: 'approved' })}
                          data-testid={`hr-attendance-approve-exc-${row.id}`}
                        >
                          {t('approveExceptionBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          loading={
                            decideExceptionMut.isPending &&
                            decideExceptionMut.variables?.logId === row.id &&
                            decideExceptionMut.variables?.decision === 'rejected'
                          }
                          disabled={
                            decideExceptionMut.isPending &&
                            decideExceptionMut.variables?.logId === row.id
                          }
                          className={PHONE_TARGET}
                          aria-label={t('rejectExceptionAria', { name: row.employeeName, date: row.workDate })}
                          onClick={() => decideExceptionMut.mutate({ logId: row.id, decision: 'rejected' })}
                          data-testid={`hr-attendance-reject-exc-${row.id}`}
                        >
                          {t('rejectExceptionBtn')}
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      aria-label={t('editRowAria', { name: row.employeeName, date: row.workDate })}
                      onClick={() => openEditRow(row)}
                      data-testid={`hr-attendance-edit-${row.id}`}
                    >
                      {t('editBtn')}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
          );
        })()}
      </Card>
            </div>
          </DisclosureCard>
        </TabsContent>
      </Tabs>
    </PageCanvas>
  );
}
