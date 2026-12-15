// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 5C (#4447): Admin monthly attendance sheet, office QR poster management,
// deterministic anomalies + Ly narration, manual adjustment, and 1-click rollup into draft payroll.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_METHODS,
  vietnamMonth,
  vietnamToday,
  type HrAdminAttendanceRow,
  type HrAttendanceAdjust,
  type HrAttendanceAnomaliesBrief,
  type HrAttendanceMethod,
  type HrAttendanceQrRotateResult,
  type HrAttendanceRollupResult,
  type HrEmployeeSummary,
  type HrRunSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { formatMinutesLabel, formatVietnamTime } from '../components/hr-attendance-checkin-card.tsx';
import { HrAttendanceImportPanel } from '../components/hr-attendance-import-panel.tsx';
import { HrGeofencePanel } from '../components/hr-geofence-panel.tsx';
import { HrApprovalHubPanel } from '../components/hr-approval-hub-panel.tsx';
import { HrChatSettingsPanel } from '../components/hr-chat-settings-panel.tsx';
import { HrLeaveCarryoverPanel } from '../components/hr-leave-carryover-panel.tsx';
import { HrShiftsPanel } from '../components/hr-shifts-panel.tsx';
import { HrTimesheetFreezePanel } from '../components/hr-timesheet-freeze-panel.tsx';
import {
  HrAttendanceCorrectionsQueuePanel,
  HrCompOffLedgerPanel,
} from '../components/hr-stage9a-attendance-panels.tsx';
import {
  HrAnnualOvertimeCapPanel,
  HrHolidayCalendarPanel,
} from '../components/hr-stage11a-holiday-ot-panels.tsx';
import { DataTable, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { encodeQrMatrix, qrSvgPath } from '../lib/qr-svg.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

function toVnIsoTimestamp(workDate: string, hhmm: string): string | null {
  const clean = hhmm.trim();
  if (!clean) return null;
  if (!/^\d{2}:\d{2}$/.test(clean)) return null;
  const parsed = Date.parse(`${workDate}T${clean}:00+07:00`);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function toVnOutTimestamp(workDate: string, inHhmm: string, outHhmm: string): string | null {
  const outClean = outHhmm.trim();
  if (!outClean) return null;
  const inClean = inHhmm.trim();
  const isOvernight = /^\d{2}:\d{2}$/.test(inClean) && /^\d{2}:\d{2}$/.test(outClean) && outClean < inClean;
  const targetDate = isOvernight
    ? new Date(Date.parse(`${workDate}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
    : workDate;
  return toVnIsoTimestamp(targetDate, outClean);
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

function toVnTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(11, 16);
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
}): { checkedInAt: string | null; checkedOutAt: string | null } {
  const sameTarget =
    args.editingRow !== null &&
    args.editingRow.employeeId === args.employeeId &&
    args.editingRow.workDate === args.workDate
      ? args.editingRow
      : null;
  const isInUnchanged = sameTarget !== null && args.checkedInTime.trim() === toVnTimeInput(sameTarget.checkedInAt);
  const checkedInAt = isInUnchanged ? sameTarget.checkedInAt : toVnIsoTimestamp(args.workDate, args.checkedInTime);
  const checkedOutAt =
    isInUnchanged && args.checkedOutTime.trim() === toVnTimeInput(sameTarget.checkedOutAt)
      ? sameTarget.checkedOutAt
      : toVnOutTimestamp(args.workDate, args.checkedInTime, args.checkedOutTime);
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

export function HrAttendancePage() {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const t = useTranslations('hrAttendance');
  const ta = useTranslations('hrMy.attendance');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [month, setMonth] = useState(() => vietnamMonth(new Date()));
  const [activeTab, setActiveTab] = useState<'attendance' | 'shifts' | 'approvals' | 'timesheet'>(() => {
    if (typeof window !== 'undefined') {
      const tabParam = new URLSearchParams(window.location.search).get('tab');
      if (tabParam === 'attendance' || tabParam === 'shifts' || tabParam === 'approvals' || tabParam === 'timesheet') {
        return tabParam;
      }
      const hash = window.location.hash;
      if (hash === '#hr-attendance-tabpanel-approvals') return 'approvals';
      if (hash === '#hr-attendance-tabpanel-timesheet') return 'timesheet';
      if (hash === '#hr-attendance-tabpanel-shifts') return 'shifts';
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
  const [adjDate, setAdjDate] = useState(() => vietnamToday(new Date()));
  const [adjIn, setAdjIn] = useState('08:30');
  const [adjOut, setAdjOut] = useState('17:30');
  const [adjMethod, setAdjMethod] = useState<'manual' | 'web' | 'qr'>('manual');
  const [adjStatus, setAdjStatus] = useState<'adjusted' | 'present' | 'half_day'>('adjusted');
  const [adjNote, setAdjNote] = useState('');
  const [logSearch, setLogSearch] = useState('');
  const [logStatusFilter, setLogStatusFilter] = useState('');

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
    await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.self.attendance.key() });
  };

  const activeEntityIdRef = useRef('');
  const qrConfigRef = useRef<{ legalEntityId: string; activeConfigId: string | null } | null>(null);
  const attendanceTabRef = useRef<HTMLButtonElement>(null);
  const shiftsTabRef = useRef<HTMLButtonElement>(null);
  const approvalsTabRef = useRef<HTMLButtonElement>(null);
  const timesheetTabRef = useRef<HTMLButtonElement>(null);
  const memberApprovalsTabRef = useRef<HTMLButtonElement>(null);
  const memberShiftsTabRef = useRef<HTMLButtonElement>(null);
  const memberTimesheetTabRef = useRef<HTMLButtonElement>(null);

  const onTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    current: 'attendance' | 'shifts' | 'approvals' | 'timesheet',
  ) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const order: readonly ('attendance' | 'shifts' | 'approvals' | 'timesheet')[] = [
      'attendance',
      'shifts',
      'approvals',
      'timesheet',
    ];
    const idx = order.indexOf(current);
    const next: 'attendance' | 'shifts' | 'approvals' | 'timesheet' =
      e.key === 'Home'
        ? 'attendance'
        : e.key === 'End'
          ? 'timesheet'
          : e.key === 'ArrowRight'
            ? order[(idx + 1) % order.length]!
            : order[(idx - 1 + order.length) % order.length]!;
    setActiveTab(next);
    const refMap = {
      attendance: attendanceTabRef,
      shifts: shiftsTabRef,
      approvals: approvalsTabRef,
      timesheet: timesheetTabRef,
    } as const;
    refMap[next].current?.focus();
  };

  const onMemberTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    current: 'approvals' | 'shifts' | 'timesheet',
    showShifts: boolean,
    showTimesheet: boolean,
  ) => {
    const order: ('approvals' | 'shifts' | 'timesheet')[] = ['approvals'];
    if (showShifts) order.push('shifts');
    if (showTimesheet) order.push('timesheet');
    if (order.length <= 1) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const idx = order.indexOf(current);
    const next =
      e.key === 'Home'
        ? order[0]!
        : e.key === 'End'
          ? order[order.length - 1]!
          : e.key === 'ArrowRight'
            ? order[(idx + 1) % order.length]!
            : order[(idx - 1 + order.length) % order.length]!;
    setActiveTab(next);
    const refMap = {
      approvals: memberApprovalsTabRef,
      shifts: memberShiftsTabRef,
      timesheet: memberTimesheetTabRef,
    } as const;
    refMap[next].current?.focus();
  };

  const rotateQr = useMutation({
    ...orpc.hr.attendance.qr.rotate.mutationOptions(),
    onSuccess: async (rotated) => {
      if (shouldApplyRotatedQr(activeEntityIdRef.current, rotated.legalEntityId)) {
        const previousConfigId =
          qrConfigRef.current?.legalEntityId === rotated.legalEntityId
            ? qrConfigRef.current.activeConfigId
            : null;
        setRotatedQr({ ...rotated, previousConfigId });
        setCopiedUrl(false);
      }
      await refreshAttendance();
    },
  });

  const askLy = useMutation({
    ...orpc.hr.attendance.anomaliesBrief.mutationOptions(),
    onSuccess: (data) => {
      setLyBrief(data);
    },
  });

  const saveAdjust = useMutation({
    ...orpc.hr.attendance.adjust.mutationOptions(),
    onSuccess: async () => {
      setAdjustOpen(false);
      setEditingRow(null);
      setAdjNote('');
      await refreshAttendance();
    },
  });

  const decideExceptionMut = useMutation({
    ...orpc.hr.attendance.decideException.mutationOptions(),
    onSuccess: async () => {
      await refreshAttendance();
    },
  });

  const rollupMut = useMutation({
    ...orpc.hr.attendance.rollupToPayroll.mutationOptions(),
    onSuccess: async (data) => {
      setRollupResult(data);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.key() });
    },
  });

  const data = listQ.data;
  const entities = entitiesQ.data ?? [];
  const activeEntityId = selectedEntityId || data?.legalEntityId || '';
  activeEntityIdRef.current = activeEntityId;
  qrConfigRef.current = data
    ? { legalEntityId: data.legalEntityId, activeConfigId: data.qrConfig.activeConfigId }
    : null;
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
      <div className="space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <LoadError error={meQ.error} refetch={meQ.refetch} isFetching={meQ.isFetching} />
      </div>
    );
  }

  if (meQ.isPending) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <TableSkeleton rows={5} columns={6} />
      </div>
    );
  }

  if (!canManage) {
    const hasL1Approvals = Boolean(
      l1ApprovalsQ.data &&
        (l1ApprovalsQ.data.counts.total > 0 || l1ApprovalsQ.data.activeDelegationsAsDelegate.length > 0),
    );
    const showShifts = Boolean(l1RosterQ.data);
    const showTimesheet = Boolean(l1TimesheetQ.data || l1RosterQ.data);
    if (l1RosterQ.data || hasL1Approvals || l1TimesheetQ.data) {
      const effectiveMemberTab =
        activeTab === 'shifts' && showShifts
          ? 'shifts'
          : activeTab === 'timesheet' && showTimesheet
            ? 'timesheet'
            : 'approvals';
      return (
        <div className="space-y-6">
          <PageHeader title={t('title')} subtitle={t('subtitle')} />
          <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('title')}>
            <Button
              ref={memberApprovalsTabRef}
              id="hr-attendance-member-tab-approvals"
              type="button"
              role="tab"
              aria-selected={effectiveMemberTab === 'approvals'}
              aria-controls={effectiveMemberTab === 'approvals' ? 'hr-attendance-member-tabpanel-approvals' : undefined}
              tabIndex={effectiveMemberTab === 'approvals' ? 0 : -1}
              variant={effectiveMemberTab === 'approvals' ? 'default' : 'outline'}
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setActiveTab('approvals')}
              onKeyDown={(e) => onMemberTabKeyDown(e, 'approvals', showShifts, showTimesheet)}
              data-testid="hr-attendance-tab-approvals"
            >
              {t('approvalsTab')}
            </Button>
            {showShifts && (
              <Button
                ref={memberShiftsTabRef}
                id="hr-attendance-member-tab-shifts"
                type="button"
                role="tab"
                aria-selected={effectiveMemberTab === 'shifts'}
                aria-controls={effectiveMemberTab === 'shifts' ? 'hr-attendance-member-tabpanel-shifts' : undefined}
                tabIndex={effectiveMemberTab === 'shifts' ? 0 : -1}
                variant={effectiveMemberTab === 'shifts' ? 'default' : 'outline'}
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setActiveTab('shifts')}
                onKeyDown={(e) => onMemberTabKeyDown(e, 'shifts', showShifts, showTimesheet)}
                data-testid="hr-attendance-tab-shifts"
              >
                {t('shiftsTab')}
              </Button>
            )}
            {showTimesheet && (
              <Button
                ref={memberTimesheetTabRef}
                id="hr-attendance-member-tab-timesheet"
                type="button"
                role="tab"
                aria-selected={effectiveMemberTab === 'timesheet'}
                aria-controls={effectiveMemberTab === 'timesheet' ? 'hr-attendance-member-tabpanel-timesheet' : undefined}
                tabIndex={effectiveMemberTab === 'timesheet' ? 0 : -1}
                variant={effectiveMemberTab === 'timesheet' ? 'default' : 'outline'}
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setActiveTab('timesheet')}
                onKeyDown={(e) => onMemberTabKeyDown(e, 'timesheet', showShifts, showTimesheet)}
                data-testid="hr-attendance-tab-timesheet"
              >
                {t('timesheetFreezeTab')}
              </Button>
            )}
          </div>
          {effectiveMemberTab === 'shifts' && l1RosterQ.data ? (
            <div
              id="hr-attendance-member-tabpanel-shifts"
              role="tabpanel"
              aria-labelledby="hr-attendance-member-tab-shifts"
            >
              <HrShiftsPanel legalEntityId={l1RosterQ.data.legalEntityId} canManageOrgRoster={false} />
            </div>
          ) : effectiveMemberTab === 'timesheet' && showTimesheet ? (
            <div
              id="hr-attendance-member-tabpanel-timesheet"
              role="tabpanel"
              aria-labelledby="hr-attendance-member-tab-timesheet"
            >
              <HrTimesheetFreezePanel
                legalEntityId={l1TimesheetQ.data?.legalEntityId ?? l1RosterQ.data?.legalEntityId}
                month={month}
                isAdmin={false}
                onMonthChange={setMonth}
              />
            </div>
          ) : (
            <div
              id="hr-attendance-member-tabpanel-approvals"
              role="tabpanel"
              aria-labelledby="hr-attendance-member-tab-approvals"
            >
              <HrApprovalHubPanel canManage={false} />
            </div>
          )}
        </div>
      );
    }
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <div data-testid="hr-attendance-forbidden">
          <ErrorText>{t('forbidden')}</ErrorText>
        </div>
      </div>
    );
  }

  if (listQ.isError && !data) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />
      </div>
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
    visibleRotatedQr && slug && typeof window !== 'undefined'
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
    setAdjDate(data?.today ?? vietnamToday(new Date()));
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
    setAdjIn(toVnTimeInput(row.checkedInAt));
    setAdjOut(toVnTimeInput(row.checkedOutAt));
    setAdjMethod(row.checkInMethod);
    setAdjStatus(row.status === 'missing_checkout' ? 'adjusted' : row.status);
    setAdjNote(row.note ?? '');
    setAdjustOpen(true);
  };

  const logs = data?.logs ?? [];
  const anomalies = data?.anomalies ?? [];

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
                    setMonth(e.target.value);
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
                  onCheckedChange={(checked) => setAnomaliesOnly(Boolean(checked))}
                  data-testid="hr-attendance-anomalies-only"
                />
                <span>{t('anomaliesOnly')}</span>
              </label>
            </div>
          }
        />
      </div>

      {entitiesQ.isError && <LoadError error={entitiesQ.error} refetch={entitiesQ.refetch} isFetching={entitiesQ.isFetching} />}

      <div className="flex flex-wrap gap-2 print:hidden" role="tablist" aria-label={t('title')}>
        <Button
          ref={attendanceTabRef}
          id="hr-attendance-tab-attendance"
          type="button"
          role="tab"
          aria-selected={activeTab === 'attendance'}
          aria-controls={activeTab === 'attendance' ? 'hr-attendance-tabpanel-attendance' : undefined}
          tabIndex={activeTab === 'attendance' ? 0 : -1}
          variant={activeTab === 'attendance' ? 'default' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setActiveTab('attendance')}
          onKeyDown={(e) => onTabKeyDown(e, 'attendance')}
          data-testid="hr-attendance-tab-attendance"
        >
          {t('attendanceTab')}
        </Button>
        <Button
          ref={shiftsTabRef}
          id="hr-attendance-tab-shifts"
          type="button"
          role="tab"
          aria-selected={activeTab === 'shifts'}
          aria-controls={activeTab === 'shifts' ? 'hr-attendance-tabpanel-shifts' : undefined}
          tabIndex={activeTab === 'shifts' ? 0 : -1}
          variant={activeTab === 'shifts' ? 'default' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setActiveTab('shifts')}
          onKeyDown={(e) => onTabKeyDown(e, 'shifts')}
          data-testid="hr-attendance-tab-shifts"
        >
          {t('shiftsTab')}
        </Button>
        <Button
          ref={approvalsTabRef}
          id="hr-attendance-tab-approvals"
          type="button"
          role="tab"
          aria-selected={activeTab === 'approvals'}
          aria-controls={activeTab === 'approvals' ? 'hr-attendance-tabpanel-approvals' : undefined}
          tabIndex={activeTab === 'approvals' ? 0 : -1}
          variant={activeTab === 'approvals' ? 'default' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setActiveTab('approvals')}
          onKeyDown={(e) => onTabKeyDown(e, 'approvals')}
          data-testid="hr-attendance-tab-approvals"
        >
          {t('approvalsTab')}
        </Button>
        <Button
          ref={timesheetTabRef}
          id="hr-attendance-tab-timesheet"
          type="button"
          role="tab"
          aria-selected={activeTab === 'timesheet'}
          aria-controls={activeTab === 'timesheet' ? 'hr-attendance-tabpanel-timesheet' : undefined}
          tabIndex={activeTab === 'timesheet' ? 0 : -1}
          variant={activeTab === 'timesheet' ? 'default' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setActiveTab('timesheet')}
          onKeyDown={(e) => onTabKeyDown(e, 'timesheet')}
          data-testid="hr-attendance-tab-timesheet"
        >
          {t('timesheetFreezeTab')}
        </Button>
      </div>

      {activeTab === 'approvals' ? (
        <div
          id="hr-attendance-tabpanel-approvals"
          role="tabpanel"
          aria-labelledby="hr-attendance-tab-approvals"
          className="space-y-6"
        >
          <HrApprovalHubPanel
            legalEntityId={activeEntityId}
            canManage={true}
            onChanged={refreshAttendance}
          />
          <HrChatSettingsPanel canManage={true} />
        </div>
      ) : activeTab === 'shifts' ? (
        <div
          id="hr-attendance-tabpanel-shifts"
          role="tabpanel"
          aria-labelledby="hr-attendance-tab-shifts"
        >
          <HrShiftsPanel legalEntityId={activeEntityId} canManageOrgRoster={true} />
        </div>
      ) : activeTab === 'timesheet' ? (
        <div
          id="hr-attendance-tabpanel-timesheet"
          role="tabpanel"
          aria-labelledby="hr-attendance-tab-timesheet"
        >
          <HrTimesheetFreezePanel
            legalEntityId={activeEntityId}
            month={month}
            isAdmin={true}
            onMonthChange={setMonth}
          />
        </div>
      ) : (
        <div
          id="hr-attendance-tabpanel-attendance"
          role="tabpanel"
          aria-labelledby="hr-attendance-tab-attendance"
          className="space-y-6"
        >
          {listQ.isLoading && <TableSkeleton rows={5} columns={6} />}
          {listQ.isError && <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />}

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
            className="flex flex-wrap items-center gap-6 rounded-lg border border-border bg-muted/20 p-4 print:border-0 print:bg-transparent print:p-0"
            data-testid="hr-attendance-qr-poster"
          >
            <div className="rounded-lg border border-border bg-image-surface p-3 text-foreground dark:text-background">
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
          <div className="rounded-md border border-border bg-muted/20 p-3 text-sm space-y-1" data-testid="hr-attendance-ly-brief">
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
            {(lyBrief.ytdOvertimeAlerts?.length ?? 0) > 0 && (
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
            {!lyBrief.ai.ok && <p className="text-xs text-muted-foreground">{t('anomaliesAiOff')}</p>}
          </div>
        )}
      </Card>

      {/* Self-service Attendance Corrections Queue & Comp-Off Ledger */}
      <HrAttendanceCorrectionsQueuePanel
        month={month}
        legalEntityId={activeEntityId}
        onChanged={refreshAttendance}
      />
      <HrCompOffLedgerPanel
        legalEntityId={activeEntityId}
        employees={scopedEmployees}
      />

      {/* Stage 11A: Org Holiday & Compensatory Calendar + Annual 200h/300h Overtime Cap Tracker */}
      <HrHolidayCalendarPanel
        key={`holiday:${activeEntityId || 'default'}`}
        legalEntityId={activeEntityId}
        year={Number(month.slice(0, 4))}
        onChanged={refreshAttendance}
      />
      <HrAnnualOvertimeCapPanel
        key={`otcap:${activeEntityId || 'default'}`}
        legalEntityId={activeEntityId}
        year={Number(month.slice(0, 4))}
        onChanged={refreshAttendance}
      />

      {/* Year-End Leave Carry-Over, Q1 Expiry & Payout Settlement (Stage 11B) */}
      <HrLeaveCarryoverPanel legalEntityId={activeEntityId || undefined} />

      {/* Monthly Rollup to Draft Payroll */}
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
              <p className="text-xs text-muted-foreground">{t('noLateFineNote')}</p>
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
            className="rounded-lg border border-border bg-muted/20 p-4 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!adjEmpId || !adjDate) return;
              saveAdjust.mutate(
                buildAttendanceAdjustInput({
                  editingRow,
                  employeeId: adjEmpId,
                  workDate: adjDate,
                  checkedInTime: adjIn,
                  checkedOutTime: adjOut,
                  checkInMethod: adjMethod,
                  status: adjStatus,
                  note: adjNote,
                }),
              );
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
                  onChange={(e) => setAdjDate(e.target.value)}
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
                  onChange={(e) => setAdjMethod(e.target.value as 'manual' | 'web' | 'qr')}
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
                  onChange={(e) => setLogStatusFilter(e.target.value)}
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
                setLogStatusFilter('');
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
            const q = logSearch.trim().toLowerCase();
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
                <TableCell data-label={t('colIn')} className="tabular-nums">{formatVietnamTime(row.checkedInAt)}</TableCell>
                <TableCell data-label={t('colOut')} className="tabular-nums">{formatVietnamTime(row.checkedOutAt)}</TableCell>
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
                          loading={decideExceptionMut.isPending}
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
                          loading={decideExceptionMut.isPending}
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
      )}
    </PageCanvas>
  );
}
