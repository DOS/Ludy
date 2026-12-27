// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-3 (#12705, docs/plan/payroll.md Section 46):
// Visual Month & 2-Week Team Out-of-Office Calendar with Who is Out Today / Next 14 Days strip,
// public holiday & compensatory-workday shading, privacy-safe peer view, inline 1-click
// Manager/HR approval popover with coverage delta, batch approve clean requests,
// Ly 4 deterministic checks + optional metered brief, and sanitized RFC 5545 `.ics` export.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrEffectiveHolidayItem,
  type HrLeaveCalendarAiMode,
  type HrLeaveCalendarCheck,
  type HrLeaveCalendarCheckSeverity,
  type HrLeaveRequestKind,
  type HrTeamLeaveCalendarBriefResult,
  type HrTeamLeaveCalendarEntry,
  type HrTeamLeaveCalendarReadResult,
  type HrTeamLeaveCalendarViewMode,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@ludy/ui/components/popover';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import {
  HrLeaveRequestDrawer,
  formatLeaveKindLabel,
} from './HrLeaveRequestDrawer.tsx';
import {
  buildLeaveCalendarIcs,
  downloadLeaveCalendarIcs,
} from './hr-leave-calendar-ics.ts';
import { scrollAndHighlightTarget } from './hr-scroll-arrival.ts';
import { Empty, ErrorText, LoadError } from '../ui.tsx';
import { brandFileName } from '../../i18n/brand.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

export type LeaveCalendarStatusFilter = 'all' | 'approved' | 'pending' | 'overdue';

export interface LeaveCalendarDeepLink {
  viewLeaveCalendar: boolean;
  filterOverdue: boolean;
}

/** Parses Vy watch deep-link query params (`?view=leave-calendar&filter=overdue`). */
export function resolveLeaveCalendarDeepLink(search: string): LeaveCalendarDeepLink {
  const qs = new URLSearchParams(search);
  return {
    viewLeaveCalendar: qs.get('view') === 'leave-calendar',
    filterOverdue: qs.get('filter') === 'overdue',
  };
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function shiftMonthIso(isoDate: string, deltaMonths: number): string {
  const [y, m] = isoDate.split('-').map(Number) as [number, number];
  const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  return dt.toISOString().slice(0, 10);
}

function mondayOfWeekIso(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  return addDaysIso(isoDate, offset);
}

function sundayOfWeekIso(isoDate: string): string {
  return addDaysIso(mondayOfWeekIso(isoDate), 6);
}

/** Computes API query range (`<= 31` days) and Mon..Sun visual grid bounds for `two_week` or `month`. */
export function computeLeaveCalendarRange(
  anchorDate: string,
  viewMode: HrTeamLeaveCalendarViewMode,
): { startOn: string; endOn: string; gridStart: string; gridEnd: string } {
  if (viewMode === 'two_week') {
    const startOn = mondayOfWeekIso(anchorDate);
    const endOn = addDaysIso(startOn, 13);
    return { startOn, endOn, gridStart: startOn, gridEnd: endOn };
  }
  const [y, m] = anchorDate.split('-').map(Number) as [number, number];
  const startOn = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return {
    startOn,
    endOn: lastDay,
    gridStart: mondayOfWeekIso(startOn),
    gridEnd: sundayOfWeekIso(lastDay),
  };
}

/** Enumerates ISO calendar dates inclusively from `gridStart` to `gridEnd`. */
export function buildCalendarGridDays(gridStart: string, gridEnd: string): string[] {
  const out: string[] = [];
  let cursor = gridStart;
  let guard = 0;
  while (cursor <= gridEnd && guard < 42) {
    out.push(cursor);
    cursor = addDaysIso(cursor, 1);
    guard += 1;
  }
  return out;
}

export function isPendingEntry(entry: HrTeamLeaveCalendarEntry): boolean {
  return entry.status === 'pending_l1' || entry.status === 'pending_final';
}

/** Returns true when a pending leave entry starts within 3 days (urgent SLA attention). */
export function isUrgentPendingEntry(entry: HrTeamLeaveCalendarEntry, todayIso: string): boolean {
  if (!isPendingEntry(entry)) return false;
  return entry.startOn <= addDaysIso(todayIso, 3);
}

/** Returns true when a pending leave entry is eligible for 1-click Clean Batch Approve. */
export function isCleanBatchEligibleEntry(entry: HrTeamLeaveCalendarEntry): boolean {
  return (
    entry.source === 'leave' &&
    isPendingEntry(entry) &&
    entry.canApprove &&
    !entry.isSelfBlocked &&
    entry.teammateOverlaps.length === 0 &&
    (entry.coverageAfterPct === null || entry.coverageAfterPct > 60)
  );
}

/**
 * Selects up to 100 clean pending leave requests safe for 1-click batch approval.
 * Excludes entries that overlap any other pending request in the same department so
 * batching cannot drop cumulative department coverage below the 60% safety threshold.
 */
export function selectCleanBatchEntries(
  entries: readonly HrTeamLeaveCalendarEntry[],
): HrTeamLeaveCalendarEntry[] {
  const pendingLeaveEntries = entries.filter(
    (entry) => entry.source === 'leave' && isPendingEntry(entry),
  );
  return pendingLeaveEntries
    .filter((candidate) => {
      if (!isCleanBatchEligibleEntry(candidate)) return false;
      const overlapsSiblingPending = pendingLeaveEntries.some(
        (other) =>
          other.id !== candidate.id &&
          other.departmentId === candidate.departmentId &&
          other.startOn <= candidate.endOn &&
          candidate.startOn <= other.endOn,
      );
      return !overlapsSiblingPending;
    })
    .slice(0, 100);
}

/** Filters calendar entries by status filter while keeping overdue pending items prioritized. */
export function filterLeaveCalendarEntries(
  entries: readonly HrTeamLeaveCalendarEntry[],
  statusFilter: LeaveCalendarStatusFilter,
  todayIso: string,
): HrTeamLeaveCalendarEntry[] {
  if (statusFilter === 'approved') {
    return entries.filter((e) => e.status === 'approved');
  }
  if (statusFilter === 'pending') {
    return entries.filter(isPendingEntry);
  }
  if (statusFilter === 'overdue') {
    // Keep all pending items actionable (including 48h+ pending requests starting later), sorted with <=3d urgent first.
    return entries
      .filter(isPendingEntry)
      .slice()
      .sort((a, b) => {
        const aUrgent = isUrgentPendingEntry(a, todayIso) ? 0 : 1;
        const bUrgent = isUrgentPendingEntry(b, todayIso) ? 0 : 1;
        if (aUrgent !== bUrgent) return aUrgent - bUrgent;
        return a.startOn.localeCompare(b.startOn) || a.id.localeCompare(b.id);
      });
  }
  return entries.slice();
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function coverageRiskBorderClass(riskLevel: 'normal' | 'watch' | 'risk'): string {
  if (riskLevel === 'risk') return 'border-l-4 border-l-destructive border-destructive/40';
  if (riskLevel === 'watch') return 'border-l-4 border-l-warning border-warning/40';
  return 'border-border';
}

function checkSeverityVariant(
  severity: HrLeaveCalendarCheckSeverity,
): 'success' | 'warning' | 'destructive' {
  if (severity === 'block') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'success';
}

function aiModeBadgeVariant(
  mode: HrLeaveCalendarAiMode,
): 'proposal' | 'outline' | 'secondary' | 'warning' {
  if (mode === 'used') return 'proposal';
  if (mode === 'over_budget' || mode === 'rate_limited') return 'warning';
  if (mode === 'not_requested') return 'secondary';
  return 'outline';
}

function managerBarToneClass(
  kind: HrLeaveRequestKind | null,
  source: 'leave' | 'trip',
  pending: boolean,
): string {
  const borderStyle = pending ? 'border-dashed' : 'border-solid';
  if (source === 'trip') {
    return `${borderStyle} border-border bg-accent/60 text-accent-foreground`;
  }
  switch (kind) {
    case 'annual_leave':
      return `${borderStyle} border-primary/40 bg-primary/15 text-foreground`;
    case 'unpaid_leave':
      return `${borderStyle} border-warning/50 bg-warning/15 text-foreground`;
    case 'sickness_bhxh':
    case 'maternity_bhxh':
      return `${borderStyle} border-destructive/40 bg-destructive/10 text-foreground`;
    case 'comp_off':
    case 'personal_paid':
      return `${borderStyle} border-border bg-secondary text-secondary-foreground`;
    default:
      return `${borderStyle} border-border bg-muted text-foreground`;
  }
}

function CalendarSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid="hr-leave-calendar-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap gap-2">
        <Skeleton className="h-9 w-28" />
        <Skeleton className="h-9 w-28" />
        <Skeleton className="h-9 w-36" />
      </div>
      <div className="grid grid-cols-7 gap-2">
        {Array.from({ length: 14 }, (_, idx) => (
          <Skeleton key={idx} className="h-20 w-full rounded-md" />
        ))}
      </div>
    </div>
  );
}

export interface HrTeamLeaveCalendarPanelProps {
  id?: string;
  legalEntityId?: string | undefined;
  departmentId?: string | undefined;
  canRequestLeave?: boolean | undefined;
  initialViewMode?: HrTeamLeaveCalendarViewMode | undefined;
  initialFilter?: LeaveCalendarStatusFilter | undefined;
  todayIso?: string | undefined;
  highlightArrival?: boolean | undefined;
  onChanged?: () => void;
}

export function HrTeamLeaveCalendarPanel({
  id = 'hr-team-leave-calendar',
  legalEntityId,
  departmentId: externalDeptId,
  canRequestLeave = true,
  initialViewMode = 'two_week',
  initialFilter = 'all',
  todayIso,
  highlightArrival = false,
  onChanged,
}: HrTeamLeaveCalendarPanelProps) {
  const uid = useId();
  const t = useTranslations('hrTeam.leaveCalendar');
  const tLeave = useTranslations('hrMy.leave');
  const f = useFormat();
  const lang: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const resolvedToday = todayIso ?? vietnamToday();
  const [viewMode, setViewMode] = useState<HrTeamLeaveCalendarViewMode>(initialViewMode);
  const [anchorDate, setAnchorDate] = useState<string>(resolvedToday);
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>(externalDeptId ?? '');
  const [selectedWorkLocationId, setSelectedWorkLocationId] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<LeaveCalendarStatusFilter>(initialFilter);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [openPopoverKey, setOpenPopoverKey] = useState<string | null>(null);
  const [popoverNotes, setPopoverNotes] = useState<Record<string, string>>({});
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [lyBriefResult, setLyBriefResult] = useState<HrTeamLeaveCalendarBriefResult | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);

  // Sync external department filter when parent workspace changes it.
  useEffect(() => {
    if (externalDeptId !== undefined) {
      setSelectedDepartmentId(externalDeptId);
    }
  }, [externalDeptId]);

  // Reset entity-scoped filters & popovers when legalEntityId switches.
  useEffect(() => {
    setSelectedWorkLocationId('');
    if (externalDeptId === undefined) {
      setSelectedDepartmentId('');
    }
    setOpenPopoverKey(null);
    setBatchConfirmOpen(false);
  }, [legalEntityId, externalDeptId]);

  useEffect(() => {
    if (!highlightArrival || !containerRef.current) return;
    scrollAndHighlightTarget(containerRef.current, { focus: true });
  }, [highlightArrival]);

  const range = useMemo(
    () => computeLeaveCalendarRange(anchorDate, viewMode),
    [anchorDate, viewMode],
  );
  const gridDays = useMemo(
    () => buildCalendarGridDays(range.gridStart, range.gridEnd),
    [range.gridStart, range.gridEnd],
  );

  const effectiveDeptId = selectedDepartmentId || undefined;
  const effectiveLocationId = selectedWorkLocationId || undefined;

  const calendarQ = useQuery({
    ...orpc.hr.team.leaveCalendar.read.queryOptions({
      input: {
        startOn: range.startOn,
        endOn: range.endOn,
        viewMode,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveDeptId ? { departmentId: effectiveDeptId } : {}),
        ...(effectiveLocationId ? { workLocationId: effectiveLocationId } : {}),
        includePending: statusFilter !== 'approved',
      },
    }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const data: HrTeamLeaveCalendarReadResult | undefined = calendarQ.data;
  const isManagerOrAdmin =
    data?.viewerCapability === 'l1_manager' || data?.viewerCapability === 'hr_admin';
  const isPeerOnly = !isManagerOrAdmin;
  const isGlobalOrg = data?.localizationPack === 'global';
  const activeToday = data?.today ?? resolvedToday;
  const isSelectedDeptManaged =
    !effectiveDeptId ||
    data?.viewerCapability === 'hr_admin' ||
    Boolean(data?.departments.find((d) => d.id === effectiveDeptId)?.isManaged);
  const canLoadLyChecks = isManagerOrAdmin && isSelectedDeptManaged;

  const aiStatusQ = useQuery({
    ...orpc.hr.team.leaveCalendar.aiStatus.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveDeptId ? { departmentId: effectiveDeptId } : {}),
        ...(effectiveLocationId ? { workLocationId: effectiveLocationId } : {}),
      },
    }),
    enabled: canLoadLyChecks,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Deterministic 4 checks (`checksOnly: true`, `llmCost: 0`) loaded automatically for managers/admins.
  const deterministicChecksQ = useQuery({
    ...orpc.hr.team.leaveCalendar.brief.queryOptions({
      input: {
        startOn: range.startOn,
        endOn: range.endOn,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveDeptId ? { departmentId: effectiveDeptId } : {}),
        ...(effectiveLocationId ? { workLocationId: effectiveLocationId } : {}),
        lang,
        checksOnly: true,
      },
    }),
    enabled: canLoadLyChecks,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const briefScopeKey = [
    range.startOn,
    range.endOn,
    legalEntityId ?? '',
    effectiveDeptId ?? '',
    effectiveLocationId ?? '',
    lang,
  ].join('|');
  const briefScopeRef = useRef(briefScopeKey);
  briefScopeRef.current = briefScopeKey;
  const briefVersionRef = useRef(0);

  // Reset user-triggered metered brief when scope or date range changes.
  useEffect(() => {
    briefVersionRef.current += 1;
    setLyBriefResult(null);
  }, [briefScopeKey]);

  const refreshCalendar = async () => {
    briefVersionRef.current += 1;
    setLyBriefResult(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.leaveCalendar.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.absences.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.managerConsole.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.leaveRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.approvals.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
    ]);
    onChanged?.();
  };

  const decideSingleMut = useMutation({
    mutationFn: async (vars: {
      entry: HrTeamLeaveCalendarEntry;
      decision: 'approve' | 'reject';
      note?: string;
    }) => {
      const payload = {
        requestId: vars.entry.id,
        ...(vars.note ? { note: vars.note } : {}),
      };
      if (vars.decision === 'reject') {
        return client.hr.leaveRequests.reject(payload);
      }
      if (vars.entry.approvalStage === 'l1') {
        return client.hr.leaveRequests.approveL1(payload);
      }
      return client.hr.leaveRequests.approveFinal(payload);
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setOpenPopoverKey(null);
      toast(
        vars.decision === 'approve'
          ? t('popover.approvedToast', { name: vars.entry.employeeName })
          : t('popover.rejectedToast', { name: vars.entry.employeeName }),
        'success',
      );
      await refreshCalendar();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const cancelOwnMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.leave.cancel({ requestId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _id, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setOpenPopoverKey(null);
      toast(t('popover.cancelledToast'), 'success');
      await refreshCalendar();
    },
    onError: (err, _id, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const batchApproveMut = useMutation({
    mutationFn: (items: Array<{ kind: 'leave_request'; id: string }>) =>
      client.hr.approvals.batchDecide({ items, decision: 'approve' }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setBatchConfirmOpen(false);
      toast(t('batchSuccessToast', { count: String(res.processedCount) }), 'success');
      await refreshCalendar();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const generateBriefMut = useMutation({
    mutationFn: () =>
      client.hr.team.leaveCalendar.brief({
        startOn: range.startOn,
        endOn: range.endOn,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveDeptId ? { departmentId: effectiveDeptId } : {}),
        ...(effectiveLocationId ? { workLocationId: effectiveLocationId } : {}),
        lang,
        withAi: true,
      }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      scopeKey: briefScopeRef.current,
      version: briefVersionRef.current,
    }),
    onSuccess: (res, _vars, ctx) => {
      if (
        ctx &&
        (ctx.startedOrg !== getCurrentOrg() ||
          ctx.scopeKey !== briefScopeRef.current ||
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
          ctx.scopeKey !== briefScopeRef.current ||
          ctx.version !== briefVersionRef.current)
      ) {
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const visibleEntries = useMemo(() => {
    const raw = data?.entries ?? [];
    if (!isManagerOrAdmin) {
      // Defensive peer privacy guard: peers only ever see approved OOO blocks plus their own pending requests.
      return raw.filter((e) => !isPendingEntry(e) || e.isSelf);
    }
    return filterLeaveCalendarEntries(raw, statusFilter, activeToday);
  }, [data?.entries, isManagerOrAdmin, statusFilter, activeToday]);

  const cleanBatchEntries = useMemo(
    () => (isManagerOrAdmin ? selectCleanBatchEntries(visibleEntries) : []),
    [isManagerOrAdmin, visibleEntries],
  );

  const holidaysByDate = useMemo(() => {
    const map = new Map<string, HrEffectiveHolidayItem>();
    for (const h of data?.holidays ?? []) {
      map.set(h.date, h);
    }
    return map;
  }, [data?.holidays]);

  const entriesByDate = useMemo(() => {
    const map = new Map<string, HrTeamLeaveCalendarEntry[]>();
    for (const day of gridDays) {
      map.set(day, []);
    }
    for (const entry of visibleEntries) {
      for (const day of gridDays) {
        if (entry.startOn <= day && entry.endOn >= day) {
          map.get(day)?.push(entry);
        }
      }
    }
    return map;
  }, [gridDays, visibleEntries]);

  const checks: readonly HrLeaveCalendarCheck[] =
    lyBriefResult?.checks ?? deterministicChecksQ.data?.checks ?? [];

  const handleNavigate = (dir: -1 | 0 | 1) => {
    setOpenPopoverKey(null);
    if (dir === 0) {
      setAnchorDate(activeToday);
      return;
    }
    setAnchorDate((cur) =>
      viewMode === 'two_week' ? addDaysIso(cur, dir * 14) : shiftMonthIso(cur, dir),
    );
  };

  const handleExportIcs = () => {
    const ics = buildLeaveCalendarIcs({
      entries: data?.entries ?? [],
      lang,
    });
    downloadLeaveCalendarIcs(
      ics,
      brandFileName(`ludy-team-ooo-${range.startOn}-${range.endOn}.ics`),
    );
    toast(t('exportedIcsToast'), 'success');
  };

  const weekdayKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

  const renderEntryPopover = (entry: HrTeamLeaveCalendarEntry, cellKey: string, pillLabel: string) => {
    const pending = isPendingEntry(entry);
    const note = popoverNotes[entry.id] ?? '';
    const isMutatingThis =
      (decideSingleMut.isPending && decideSingleMut.variables?.entry.id === entry.id) ||
      (cancelOwnMut.isPending && cancelOwnMut.variables === entry.id);

    const canOpenPeerSelfCancel = isPeerOnly && entry.isSelf && entry.canCancel;
    const canOpenManagerPopover = isManagerOrAdmin && pending;

    if (!canOpenManagerPopover && !canOpenPeerSelfCancel) {
      return (
        <div
          key={cellKey}
          className={cn(
            'truncate rounded border px-1.5 py-0.5 text-xs',
            isPeerOnly
              ? 'border-border bg-muted/60 text-foreground'
              : managerBarToneClass(entry.kind, entry.source, false),
          )}
          data-testid={`hr-leave-calendar-bar-${entry.id}`}
          data-status={entry.status}
        >
          <span className="font-medium">{entry.employeeName}</span>
          <span className="ml-1 text-muted-foreground">{pillLabel}</span>
        </div>
      );
    }

    const isOpen = openPopoverKey === cellKey;
    return (
      <Popover
        key={cellKey}
        open={isOpen}
        onOpenChange={(next) => setOpenPopoverKey(next ? cellKey : null)}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              className={cn(
                'block w-full truncate rounded border px-1.5 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                PHONE_TARGET,
                isPeerOnly
                  ? 'border-dashed border-primary/50 bg-primary/10 text-foreground hover:bg-primary/20'
                  : managerBarToneClass(entry.kind, entry.source, true),
              )}
              data-testid={`hr-leave-calendar-pending-bar-${entry.id}`}
              data-status={entry.status}
            />
          }
        >
          <span className="font-medium">{entry.employeeName}</span>{' '}
          <span className="text-muted-foreground">{pillLabel}</span>
          <span className="sr-only">{` (${t('popover.openLabel', { name: entry.employeeName })})`}</span>
        </PopoverTrigger>

        <PopoverContent
          align="start"
          className="w-80 space-y-3"
          data-testid={`hr-leave-calendar-popover-${entry.id}`}
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <PopoverTitle>
                {canOpenPeerSelfCancel ? t('popover.selfTitle') : t('popover.title')}
              </PopoverTitle>
              <Badge variant="secondary">
                {entry.approvalStage
                  ? t(`stages.${entry.approvalStage}`)
                  : t('pendingBadge')}
              </Badge>
            </div>
            <p className="text-sm font-medium text-foreground">{entry.employeeName}</p>
          </div>

          <dl className="space-y-1.5 text-xs">
            {entry.departmentName && (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{t('popover.departmentLabel')}</dt>
                <dd className="font-medium text-foreground">{entry.departmentName}</dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('popover.datesLabel')}</dt>
              <dd className="tabular-nums text-foreground">
                {f.date(entry.startOn)} - {f.date(entry.endOn)} ({entry.days})
              </dd>
            </div>
            {isManagerOrAdmin && entry.kind && (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">{t('popover.kindLabel')}</dt>
                <dd className="font-medium text-foreground">
                  {formatLeaveKindLabel(entry.kind, isGlobalOrg, tLeave)}
                </dd>
              </div>
            )}
            {isManagerOrAdmin && entry.reason && (
              <div className="space-y-0.5 pt-1">
                <dt className="text-muted-foreground">{t('popover.reasonLabel')}</dt>
                <dd className="rounded bg-muted/40 p-1.5 text-foreground">{entry.reason}</dd>
              </div>
            )}
          </dl>

          {/* Before -> After Department Coverage Delta */}
          {isManagerOrAdmin &&
            entry.coverageBeforePct !== null &&
            entry.coverageAfterPct !== null && (
              <div
                className="space-y-1 rounded-md border border-border bg-muted/30 p-2 text-xs"
                data-testid={`hr-leave-calendar-coverage-delta-${entry.id}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t('popover.coverageLabel')}</span>
                  <Badge
                    variant={
                      entry.coverageAfterPct <= 60
                        ? 'destructive'
                        : entry.coverageAfterPct < 80
                          ? 'warning'
                          : 'success'
                    }
                    className="tabular-nums"
                  >
                    {t('popover.coverageDelta', {
                      before: String(entry.coverageBeforePct),
                      after: String(entry.coverageAfterPct),
                    })}
                  </Badge>
                </div>
                {entry.teammateOverlaps.length > 0 && (
                  <div className="space-y-0.5 pt-1">
                    <p className="font-medium text-warning">
                      {t('popover.overlapsLabel', {
                        count: String(entry.teammateOverlaps.length),
                      })}
                    </p>
                    <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                      {entry.teammateOverlaps.map((ov) => (
                        <li key={`${ov.employeeId}:${ov.startOn}:${ov.endOn}`}>
                          {ov.employeeName} ({f.date(ov.startOn)} - {f.date(ov.endOn)})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

          {canOpenPeerSelfCancel ? (
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setOpenPopoverKey(null)}
              >
                {t('popover.closeBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className={PHONE_TARGET}
                loading={isMutatingThis}
                disabled={isMutatingThis}
                onClick={() => cancelOwnMut.mutate(entry.id)}
                data-testid={`hr-leave-calendar-cancel-own-${entry.id}`}
              >
                {t('popover.cancelOwnBtn')}
              </Button>
            </div>
          ) : entry.isSelfBlocked ? (
            <div className="space-y-2">
              <Alert data-testid={`hr-leave-calendar-self-blocked-${entry.id}`}>
                <AlertDescription>{t('popover.selfBlockedNotice')}</AlertDescription>
              </Alert>
              {entry.canCancel && (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className={PHONE_TARGET}
                    loading={isMutatingThis}
                    disabled={isMutatingThis}
                    onClick={() => cancelOwnMut.mutate(entry.id)}
                    data-testid={`hr-leave-calendar-cancel-own-${entry.id}`}
                  >
                    {t('popover.cancelOwnBtn')}
                  </Button>
                </div>
              )}
            </div>
          ) : !entry.canApprove && !entry.canReject ? (
            <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-2">
              {entry.canCancel && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className={PHONE_TARGET}
                  loading={isMutatingThis}
                  disabled={isMutatingThis}
                  onClick={() => cancelOwnMut.mutate(entry.id)}
                  data-testid={`hr-leave-calendar-cancel-own-${entry.id}`}
                >
                  {t('popover.cancelOwnBtn')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setOpenPopoverKey(null)}
              >
                {t('popover.closeBtn')}
              </Button>
            </div>
          ) : (
            <div className="space-y-2 border-t border-border pt-2">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-note-${entry.id}`} className="text-xs">
                  {t('popover.noteLabel')}
                </Label>
                <Input
                  id={`${uid}-note-${entry.id}`}
                  className={PHONE_INPUT_TARGET}
                  placeholder={t('popover.notePlaceholder')}
                  value={note}
                  onChange={(ev) =>
                    setPopoverNotes((cur) => ({ ...cur, [entry.id]: ev.target.value }))
                  }
                  data-testid={`hr-leave-calendar-popover-note-${entry.id}`}
                />
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                {entry.canReject && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    loading={
                      decideSingleMut.isPending &&
                      decideSingleMut.variables?.entry.id === entry.id &&
                      decideSingleMut.variables?.decision === 'reject'
                    }
                    disabled={isMutatingThis}
                    onClick={() =>
                      decideSingleMut.mutate({
                        entry,
                        decision: 'reject',
                        ...(note.trim() ? { note: note.trim() } : {}),
                      })
                    }
                    data-testid={`hr-leave-calendar-reject-${entry.id}`}
                  >
                    {t('popover.rejectBtn')}
                  </Button>
                )}
                {entry.canApprove && (
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={
                      decideSingleMut.isPending &&
                      decideSingleMut.variables?.entry.id === entry.id &&
                      decideSingleMut.variables?.decision === 'approve'
                    }
                    disabled={isMutatingThis}
                    onClick={() =>
                      decideSingleMut.mutate({
                        entry,
                        decision: 'approve',
                        ...(note.trim() ? { note: note.trim() } : {}),
                      })
                    }
                    data-testid={`hr-leave-calendar-approve-${entry.id}`}
                  >
                    {t('popover.approveBtn')}
                  </Button>
                )}
              </div>
            </div>
          )}
        </PopoverContent>
      </Popover>
    );
  };

  return (
    <Card
      ref={containerRef}
      id={id}
      tabIndex={-1}
      className="block space-y-4 p-4 outline-none"
      data-testid="hr-team-leave-calendar-panel"
    >
      {/* Header & Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h3 className="text-base font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Month / 2-Week toggle */}
          <div
            role="group"
            aria-label={t('viewModes.label')}
            className="inline-flex rounded-md border border-border bg-muted/30 p-0.5"
          >
            <Button
              type="button"
              size="sm"
              variant={viewMode === 'two_week' ? 'default' : 'ghost'}
              aria-pressed={viewMode === 'two_week'}
              className={PHONE_TARGET}
              onClick={() => startTransition(() => setViewMode('two_week'))}
              data-testid="hr-leave-calendar-view-two-week"
            >
              {t('viewModes.two_week')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={viewMode === 'month' ? 'default' : 'ghost'}
              aria-pressed={viewMode === 'month'}
              className={PHONE_TARGET}
              onClick={() => startTransition(() => setViewMode('month'))}
              data-testid="hr-leave-calendar-view-month"
            >
              {t('viewModes.month')}
            </Button>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => handleNavigate(-1)}
            data-testid="hr-leave-calendar-nav-prev"
          >
            {t('nav.prev')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => handleNavigate(0)}
            data-testid="hr-leave-calendar-nav-today"
          >
            {t('nav.today')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => handleNavigate(1)}
            data-testid="hr-leave-calendar-nav-next"
          >
            {t('nav.next')}
          </Button>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!data}
            onClick={handleExportIcs}
            data-testid="hr-leave-calendar-export-ics"
          >
            {t('exportIcsBtn')}
          </Button>

          {canRequestLeave && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setDrawerOpen(true)}
              data-testid="hr-leave-calendar-request-btn"
            >
              {t('requestTimeOffBtn')}
            </Button>
          )}
        </div>
      </div>

      {/* Range label & Filters */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-t border-border pt-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <span className="text-xs font-medium text-foreground tabular-nums" data-testid="hr-leave-calendar-range-label">
              {f.date(range.startOn)} - {f.date(range.endOn)}
            </span>
          </div>

          {data && data.departments.length > 0 && (
            <div className="space-y-1">
              <Label htmlFor={`${uid}-dept`} className="text-xs text-muted-foreground">
                {t('filters.department')}
              </Label>
              <NativeSelect
                id={`${uid}-dept`}
                className={PHONE_SELECT_TARGET}
                value={selectedDepartmentId}
                onChange={(ev) => {
                  const next = ev.target.value;
                  startTransition(() => setSelectedDepartmentId(next));
                }}
                data-testid="hr-leave-calendar-dept-filter"
              >
                <NativeSelectOption value="">{t('filters.allDepartments')}</NativeSelectOption>
                {data.departments.map((dept) => (
                  <NativeSelectOption key={dept.id} value={dept.id}>
                    {dept.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {isManagerOrAdmin && data && data.workLocations.length > 0 && (
            <div className="space-y-1">
              <Label htmlFor={`${uid}-loc`} className="text-xs text-muted-foreground">
                {t('filters.workLocation')}
              </Label>
              <NativeSelect
                id={`${uid}-loc`}
                className={PHONE_SELECT_TARGET}
                value={selectedWorkLocationId}
                onChange={(ev) => {
                  const next = ev.target.value;
                  startTransition(() => setSelectedWorkLocationId(next));
                }}
                data-testid="hr-leave-calendar-location-filter"
              >
                <NativeSelectOption value="">{t('filters.allWorkLocations')}</NativeSelectOption>
                {data.workLocations.map((loc) => (
                  <NativeSelectOption key={loc.id} value={loc.id}>
                    {loc.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {isManagerOrAdmin && (
            <div className="space-y-1">
              <Label htmlFor={`${uid}-status`} className="text-xs text-muted-foreground">
                {t('filters.status')}
              </Label>
              <NativeSelect
                id={`${uid}-status`}
                className={PHONE_SELECT_TARGET}
                value={statusFilter}
                onChange={(ev) => {
                  const next = ev.target.value as LeaveCalendarStatusFilter;
                  startTransition(() => setStatusFilter(next));
                }}
                data-testid="hr-leave-calendar-status-filter"
              >
                <NativeSelectOption value="all">{t('filters.statuses.all')}</NativeSelectOption>
                <NativeSelectOption value="approved">{t('filters.statuses.approved')}</NativeSelectOption>
                <NativeSelectOption value="pending">{t('filters.statuses.pending')}</NativeSelectOption>
                <NativeSelectOption value="overdue">{t('filters.statuses.overdue')}</NativeSelectOption>
              </NativeSelect>
            </div>
          )}
        </div>

        {/* Batch Approve Clean Requests CTA for Managers/HR */}
        {isManagerOrAdmin && cleanBatchEntries.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className={PHONE_TARGET}
            disabled={batchApproveMut.isPending}
            onClick={() => setBatchConfirmOpen((prev) => !prev)}
            data-testid="hr-leave-calendar-batch-approve-btn"
          >
            {t('batchApproveBtn', { count: String(cleanBatchEntries.length) })}
          </Button>
        )}
      </div>

      {/* Overdue Deep-Link Filter Banner */}
      {isManagerOrAdmin && statusFilter === 'overdue' && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          data-testid="hr-leave-calendar-overdue-banner"
        >
          <span>{t('overdueBanner')}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => setStatusFilter('all')}
            data-testid="hr-leave-calendar-clear-overdue"
          >
            {t('clearOverdueBtn')}
          </Button>
        </div>
      )}

      {/* Batch Approve Confirmation Strip */}
      {batchConfirmOpen && cleanBatchEntries.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/40 bg-primary/5 px-3 py-2.5 text-xs"
          data-testid="hr-leave-calendar-batch-confirm"
        >
          <span className="font-medium text-foreground">
            {t('batchConfirmTitle', { count: String(cleanBatchEntries.length) })}
          </span>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setBatchConfirmOpen(false)}
            >
              {t('batchCancelBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={batchApproveMut.isPending}
              onClick={() =>
                batchApproveMut.mutate(
                  cleanBatchEntries.map((entry) => ({ kind: 'leave_request', id: entry.id })),
                )
              }
              data-testid="hr-leave-calendar-batch-confirm-btn"
            >
              {t('batchConfirmBtn')}
            </Button>
          </div>
        </div>
      )}

      {calendarQ.isPending && !data && <CalendarSkeleton />}
      {calendarQ.error && (
        <LoadError
          error={calendarQ.error}
          refetch={calendarQ.refetch}
          isFetching={calendarQ.isFetching}
        />
      )}

      {data && (
        <>
          {/* Who is Out Today Strip */}
          <section
            className="space-y-2 rounded-md bg-muted/25 p-3"
            data-testid="hr-leave-calendar-who-is-out-today"
          >
            <h4 className="text-xs font-semibold text-muted-foreground">
              {t('whoIsOutTodayTitle')}
            </h4>
            {data.whoIsOutToday.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('whoIsOutTodayEmpty')}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {data.whoIsOutToday.map((item) => (
                  <div
                    key={`${item.source}:${item.requestId}`}
                    className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-2.5 py-1 text-xs"
                    data-testid="hr-leave-calendar-out-today-pill"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex size-5 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-foreground"
                    >
                      {initialsOf(item.employeeName)}
                    </span>
                    <span className="font-medium text-foreground">{item.employeeName}</span>
                    {item.isSelf && <Badge variant="brand">{t('youBadge')}</Badge>}
                    <Badge variant="outline">
                      {item.source === 'trip' ? t('peerNeutralTrip') : t('peerNeutralLeave')}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Next 14 Days Coverage Strip */}
          {data.next14DaysStrip.length > 0 && (
            <section
              className="space-y-2"
              data-testid="hr-leave-calendar-next-14-strip"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('next14DaysTitle')}
              </h4>
              <div
                tabIndex={0}
                role="region"
                aria-label={t('next14DaysTitle')}
                className="flex gap-2 overflow-x-auto rounded-md pb-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {data.next14DaysStrip.map((day) => (
                  <div
                    key={day.date}
                    className={cn(
                      'min-w-28 shrink-0 space-y-1 rounded-md border bg-card p-2 text-xs',
                      coverageRiskBorderClass(day.riskLevel),
                    )}
                    data-testid={`hr-leave-calendar-strip-day-${day.date}`}
                    data-risk-level={day.riskLevel}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-medium text-foreground tabular-nums">
                        {f.weekdayShort(day.date)} {day.date.slice(8, 10)}
                      </span>
                      {day.isHoliday && (
                        <Badge variant="outline">{t('holidayBadge')}</Badge>
                      )}
                      {day.isCompensatoryWorkday && (
                        <Badge variant="secondary">{t('compWorkdayBadge')}</Badge>
                      )}
                    </div>
                    <p className="font-semibold text-foreground tabular-nums">
                      {t('coveragePctLabel', { pct: String(day.coveragePct) })}
                    </p>
                    <div className="flex flex-wrap gap-1 text-muted-foreground tabular-nums">
                      {day.approvedCount > 0 && (
                        <span>{t('outCountShort', { count: String(day.approvedCount) })}</span>
                      )}
                      {day.pendingCount > 0 && (
                        <span>
                          {t('pendingCountShort', { count: String(day.pendingCount) })}
                          {' · '}
                          {t('projectedCoverageLabel', {
                            pct: String(day.projectedCoveragePct),
                          })}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Visual Month / 2-Week Grid */}
          <div
            tabIndex={0}
            role="region"
            aria-label={t('title')}
            className="overflow-x-auto rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div
              className="min-w-[44rem] space-y-1"
              data-testid="hr-leave-calendar-grid"
              data-view-mode={viewMode}
            >
              <div className="grid grid-cols-7 gap-1 text-center text-xs font-medium text-muted-foreground">
                {weekdayKeys.map((wk) => (
                  <div key={wk} className="py-1">
                    {t(`weekdays.${wk}`)}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-1">
                {gridDays.map((day) => {
                  const inCurrentRange = day >= range.startOn && day <= range.endOn;
                  const isToday = day === activeToday;
                  const holiday = holidaysByDate.get(day);
                  const isCompWorkday = holiday?.kind === 'compensatory_workday';
                  const isHolidayDay = Boolean(holiday && !isCompWorkday);
                  const dayEntries = entriesByDate.get(day) ?? [];

                  return (
                    <div
                      key={day}
                      className={cn(
                        'min-h-24 space-y-1 rounded-md border p-1.5 text-xs',
                        inCurrentRange ? 'bg-card border-border' : 'bg-muted/20 border-border/50 text-muted-foreground',
                        isHolidayDay && 'bg-muted/60',
                        isCompWorkday && 'bg-accent/30',
                        isToday && 'ring-2 ring-primary/50',
                      )}
                      data-testid={`hr-leave-calendar-day-${day}`}
                      data-holiday-kind={
                        isCompWorkday ? 'compensatory_workday' : isHolidayDay ? 'holiday' : undefined
                      }
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span
                          className={cn(
                            'font-medium tabular-nums',
                            isToday ? 'text-primary font-semibold' : 'text-foreground',
                          )}
                        >
                          {day.slice(8, 10)}
                        </span>
                        {holiday && (
                          <Badge
                            variant={isCompWorkday ? 'secondary' : 'outline'}
                            className="max-w-full truncate"
                            data-testid={`hr-leave-calendar-holiday-${day}`}
                          >
                            {holiday.name}
                          </Badge>
                        )}
                      </div>

                      <div className="space-y-1">
                        {dayEntries.map((entry) => {
                          const cellKey = `${day}:${entry.id}`;
                          const pillLabel = isPeerOnly
                            ? entry.source === 'trip'
                              ? t('peerNeutralTrip')
                              : t('peerNeutralLeave')
                            : entry.source === 'trip'
                              ? t('peerNeutralTrip')
                              : entry.kind
                                ? formatLeaveKindLabel(entry.kind, isGlobalOrg, tLeave)
                                : t('peerNeutralLeave');
                          return renderEntryPopover(entry, cellKey, pillLabel);
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {visibleEntries.length === 0 && (
            <Empty title={t('gridEmpty')} />
          )}

          {/* Ly 4 Deterministic Checks & Optional Task-Framed Brief (Managers / HR Admins Only) */}
          {canLoadLyChecks && (
            <section
              className="space-y-3 border-t border-border pt-4"
              aria-labelledby={`${uid}-ly-heading`}
              data-testid="hr-leave-calendar-ly-section"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-md bg-muted/30 p-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 id={`${uid}-ly-heading`} className="text-sm font-semibold text-foreground">
                      {t('ly.title')}
                    </h4>
                    <Badge variant="secondary">{t('ly.checksOnlyBadge')}</Badge>
                    <Badge variant="outline">{t('ly.privacyBadge')}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('ly.humanNotice')}</p>
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={generateBriefMut.isPending}
                  disabled={generateBriefMut.isPending}
                  onClick={() => generateBriefMut.mutate()}
                  data-testid="hr-leave-calendar-ly-brief-btn"
                >
                  {generateBriefMut.isPending ? t('ly.generatingBtn') : t('ly.generateBtn')}
                </Button>
              </div>

              {aiStatusQ.data && (aiStatusQ.data.aiStopped || aiStatusQ.data.aiBudgetSpent) && (
                <p
                  className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                  data-testid="hr-leave-calendar-ai-status-notice"
                >
                  {aiStatusQ.data.aiStopped ? t('ly.aiStoppedNotice') : t('ly.aiBudgetNotice')}
                </p>
              )}

              {/* 4 Deterministic Risk Badges (llmCost: 0) */}
              {checks.length > 0 && (
                <div
                  className="grid gap-2 md:grid-cols-2"
                  data-testid="hr-leave-calendar-ly-checks"
                >
                  {checks.map((chk) => (
                    <div
                      key={chk.code}
                      className="space-y-1 rounded-md border border-border bg-card p-2.5 text-xs"
                      data-testid={`hr-leave-calendar-check-${chk.code}`}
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
                  data-testid="hr-leave-calendar-ly-brief-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{t('ly.resultHeading')}</span>
                    <Badge
                      variant={aiModeBadgeVariant(lyBriefResult.aiMode)}
                      data-testid="hr-leave-calendar-ly-ai-mode"
                    >
                      {t(`ly.aiModes.${lyBriefResult.aiMode}`)}
                    </Badge>
                  </div>

                  {lyBriefResult.aiMode !== 'used' ? (
                    <Alert data-testid="hr-leave-calendar-ly-fallback">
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
            </section>
          )}
        </>
      )}

      {canRequestLeave && (
        <HrLeaveRequestDrawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          isGlobalOrg={data ? isGlobalOrg : undefined}
          todayIso={activeToday}
          onSubmitted={() => {
            void refreshCalendar();
          }}
        />
      )}
    </Card>
  );
}
