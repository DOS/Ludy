// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7A (#5216): Embedded weekly shift roster, shift template manager,
// 1-step shift swap approval queue, and Ly coverage suggestion panel inside /hr/attendance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrOtCapWarning,
  type HrShiftAssignmentView,
  type HrShiftConflictKind,
  type HrShiftCoverageBranchFloaterCandidate,
  type HrShiftCoverageBranchGap,
  type HrShiftCoverageBrief,
  type HrShiftOpenSlotStatus,
  type HrShiftPublishStatus,
  type HrShiftRosterCopyWeekResult,
  type HrShiftRosterPublishResult,
  type HrShiftSwapStatus,
  type HrShiftTemplateView,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Empty, ErrorText } from './ui.tsx';
import { HrBranchSummaryCard } from './hr-branch-summary-card.tsx';
import { HrOtCapWarningsBanner } from './hr-ot-cap-warnings-banner.tsx';
import { HrShiftScheduleAiPanel } from './hr-shift-schedule-ai-panel.tsx';
import { HrWorkLocationsDrawer } from './hr-work-locations-drawer.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { messengerObjectThreadPath } from '../lib/messenger.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const DAY_MS = 86_400_000;
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export function mondayOfWeekLocal(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = Date.UTC(y!, m! - 1, d!);
  const dow = new Date(utc).getUTCDay();
  const offset = (dow + 6) % 7;
  return new Date(utc - offset * DAY_MS).toISOString().slice(0, 10);
}

export function addDaysLocal(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

export function formatMinuteClock(minute: number): string {
  const h = Math.floor(minute / 60) % 24;
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseClockToMinute(clock: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

const SWAP_BADGE: Record<HrShiftSwapStatus, 'default' | 'secondary' | 'success' | 'warning' | 'destructive'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'secondary',
};

const OPEN_SLOT_BADGE: Record<HrShiftOpenSlotStatus, 'default' | 'secondary' | 'success' | 'warning' | 'destructive'> = {
  open: 'warning',
  filled: 'success',
  closed: 'secondary',
  cancelled: 'secondary',
};

const CONFLICT_BADGE: Record<HrShiftConflictKind, 'default' | 'secondary' | 'success' | 'warning' | 'destructive'> = {
  approved_leave: 'destructive',
  approved_trip: 'warning',
  public_holiday: 'default',
  short_rest: 'destructive',
};

export interface RosterScrollFade {
  start: boolean;
  end: boolean;
}

export function computeRosterScrollFade(metrics: {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}): RosterScrollFade {
  const maxScroll = metrics.scrollWidth - metrics.clientWidth;
  if (maxScroll <= 4) {
    return { start: false, end: false };
  }
  return {
    start: metrics.scrollLeft > 4,
    end: metrics.scrollLeft < maxScroll - 4,
  };
}

export function buildRosterScrollMask(fade: RosterScrollFade): CSSProperties | undefined {
  if (!fade.start && !fade.end) return undefined;
  const startStop = fade.start ? 'transparent 0, var(--foreground) 24px' : 'var(--foreground) 0';
  const endStop = fade.end
    ? 'var(--foreground) calc(100% - 24px), transparent 100%'
    : 'var(--foreground) 100%';
  const mask = `linear-gradient(to right, ${startStop}, ${endStop})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

function HrShiftsRosterSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div aria-busy="true" className="space-y-6" data-testid="hr-shifts-loading-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <Card className="block space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-2">
            <Skeleton className="h-5 w-44" />
            <Skeleton className="h-4 w-56" />
          </div>
          <div className="flex flex-wrap gap-2">
            {[0, 1, 2, 3, 4].map((idx) => (
              <Skeleton key={idx} className="h-8 w-24 rounded-md" />
            ))}
          </div>
        </div>
        <div className="overflow-hidden rounded-xl border bg-card">
          <div className="flex h-9 items-center gap-4 bg-muted px-3">
            <Skeleton className="h-3.5 w-32" />
            {[0, 1, 2, 3, 4, 5, 6].map((day) => (
              <Skeleton key={day} className="h-3.5 flex-1" />
            ))}
          </div>
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="flex items-center gap-4 border-t px-3 py-2.5">
              <div className="w-32 space-y-1">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-3 w-16" />
              </div>
              {[0, 1, 2, 3, 4, 5, 6].map((day) => (
                <Skeleton key={day} className="h-11 flex-1 rounded-md" />
              ))}
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

export function HrShiftsPanel({
  legalEntityId,
  canManageOrgRoster,
}: {
  legalEntityId: string;
  canManageOrgRoster: boolean;
}) {
  const t = useTranslations('hrAttendance.shifts');
  const { locale } = useLocaleSetting();
  const lang = locale === 'en' ? 'en' : 'vi';
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  const [rosterFade, setRosterFade] = useState<RosterScrollFade>({ start: false, end: false });

  const updateRosterScrollFade = useCallback(() => {
    const el = gridContainerRef.current;
    if (!el) return;
    const next = computeRosterScrollFade(el);
    setRosterFade((cur) => (cur.start === next.start && cur.end === next.end ? cur : next));
  }, []);

  const rosterMaskStyle = useMemo(() => buildRosterScrollMask(rosterFade), [rosterFade]);

  const [weekStart, setWeekStart] = useState(() => mondayOfWeekLocal(vietnamToday(new Date())));
  const [departmentId, setDepartmentId] = useState('');
  const [workLocationId, setWorkLocationId] = useState('');
  const [branchDrawerOpen, setBranchDrawerOpen] = useState(false);
  const [branchDrawerTab, setBranchDrawerTab] = useState<'branches' | 'targets'>('branches');
  const [editingCell, setEditingCell] = useState<{
    employeeId: string;
    employeeName: string;
    workDate: string;
    existing: HrShiftAssignmentView | null;
  } | null>(null);
  const [cellTemplateId, setCellTemplateId] = useState('');
  const [cellWorkLocationId, setCellWorkLocationId] = useState('');
  const [cellNote, setCellNote] = useState('');
  const [cellPublishStatus, setCellPublishStatus] = useState<HrShiftPublishStatus>('published');
  const [actionOtWarnings, setActionOtWarnings] = useState<{
    context: 'assign' | 'open_claim' | 'swap';
    warnings: readonly HrOtCapWarning[];
  } | null>(null);
  const [pendingFloaterAssign, setPendingFloaterAssign] = useState<{
    gap: HrShiftCoverageBranchGap;
    candidate: HrShiftCoverageBranchFloaterCandidate;
  } | null>(null);

  const [copyOpen, setCopyOpen] = useState(false);
  const [copySourceWeek, setCopySourceWeek] = useState(() =>
    addDaysLocal(mondayOfWeekLocal(vietnamToday(new Date())), -7),
  );
  const [copyTargetWeek, setCopyTargetWeek] = useState(() => mondayOfWeekLocal(vietnamToday(new Date())));
  const [copyRepeatWeeks, setCopyRepeatWeeks] = useState('1');
  const [copyDepartmentId, setCopyDepartmentId] = useState('');
  const [copyStatus, setCopyStatus] = useState<HrShiftPublishStatus>('draft');
  const [copyResult, setCopyResult] = useState<HrShiftRosterCopyWeekResult | null>(null);

  const [publishOpen, setPublishOpen] = useState(false);
  const [publishNotifyChat, setPublishNotifyChat] = useState(false);
  const [publishResult, setPublishResult] = useState<HrShiftRosterPublishResult | null>(null);

  const [coverageBrief, setCoverageBrief] = useState<HrShiftCoverageBrief | null>(null);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});

  const [openSlotOpen, setOpenSlotOpen] = useState(false);
  const [openSlotTemplateId, setOpenSlotTemplateId] = useState('');
  const [openSlotWorkDate, setOpenSlotWorkDate] = useState(() => vietnamToday(new Date()));
  const [openSlotDeptId, setOpenSlotDeptId] = useState('');
  const [openSlotWorkLocationId, setOpenSlotWorkLocationId] = useState('');
  const [openSlotCrossBranch, setOpenSlotCrossBranch] = useState(false);
  const [openSlotBroadcastFloaters, setOpenSlotBroadcastFloaters] = useState(true);
  const [openSlotCount, setOpenSlotCount] = useState('1');
  const [openSlotNote, setOpenSlotNote] = useState('');
  const [openClaimNotes, setOpenClaimNotes] = useState<Record<string, string>>({});
  const [openClaimNotifyChat, setOpenClaimNotifyChat] = useState(false);

  const [tplOpen, setTplOpen] = useState(false);
  const [editingTpl, setEditingTpl] = useState<HrShiftTemplateView | null>(null);
  const [tplCode, setTplCode] = useState('');
  const [tplName, setTplName] = useState('');
  const [tplStart, setTplStart] = useState('08:00');
  const [tplEnd, setTplEnd] = useState('17:00');
  const [tplBreak, setTplBreak] = useState('60');
  const [tplGraceLate, setTplGraceLate] = useState('15');
  const [tplGraceEarly, setTplGraceEarly] = useState('15');
  const [tplCrossesMidnight, setTplCrossesMidnight] = useState(false);

  const workLocationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        includeArchived: false,
      },
    }),
    staleTime: 30_000,
  });

  const rosterInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    weekStart,
    ...(departmentId ? { departmentId } : {}),
    ...(workLocationId ? { workLocationId } : {}),
  };

  const rosterQ = useQuery({
    ...orpc.hr.shifts.roster.get.queryOptions({ input: rosterInput }),
    staleTime: 15_000,
  });

  const roster = rosterQ.data;
  const workLocations: readonly HrWorkLocationView[] = workLocationsQ.data?.locations ?? [];
  const hasBranches = workLocations.length > 0;
  const isOrgRosterManager = canManageOrgRoster || Boolean(roster?.canManageOrgRoster);
  const manageableDeptIds = roster?.manageableDepartmentIds ?? [];
  const manageableLocationIds = roster?.manageableLocationIds ?? [];
  const canManageAnyBranch = isOrgRosterManager || manageableLocationIds.length > 0;
  const scopedWorkLocations: readonly HrWorkLocationView[] = isOrgRosterManager
    ? workLocations
    : workLocations.filter((loc) => manageableLocationIds.includes(loc.id));
  const hasScopedBranches = scopedWorkLocations.length > 0;
  const isBranchOnlyManager =
    !isOrgRosterManager && manageableDeptIds.length === 0 && hasScopedBranches;
  const isWorkLocationInScope =
    !workLocationId || scopedWorkLocations.some((loc) => loc.id === workLocationId);
  const effectiveWorkLocationId = workLocationId && isWorkLocationInScope ? workLocationId : '';
  const selectedLocation = effectiveWorkLocationId
    ? scopedWorkLocations.find((loc) => loc.id === effectiveWorkLocationId)
    : undefined;
  const isDepartmentInScope =
    !departmentId || isOrgRosterManager || manageableDeptIds.includes(departmentId);
  const effectiveDepartmentId = departmentId && isDepartmentInScope ? departmentId : '';

  useEffect(() => {
    if (workLocationId && roster && workLocationsQ.data && !isWorkLocationInScope) {
      setWorkLocationId('');
    }
  }, [workLocationId, roster, workLocationsQ.data, isWorkLocationInScope]);

  useEffect(() => {
    if (departmentId && roster && !isDepartmentInScope) {
      setDepartmentId('');
    }
  }, [departmentId, roster, isDepartmentInScope]);

  const branchGapsQ = useQuery({
    ...orpc.hr.shifts.coverage.branchGaps.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        weekStart,
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
        ...(effectiveWorkLocationId ? { workLocationId: effectiveWorkLocationId } : {}),
        includeCandidates: true,
      },
    }),
    enabled: hasScopedBranches,
    staleTime: 15_000,
  });

  const swapsQ = useQuery({
    ...orpc.hr.shifts.swaps.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
      },
    }),
    staleTime: 15_000,
  });

  const openSlotsQ = useQuery({
    ...orpc.hr.shifts.openSlots.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        weekStart,
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
        ...(effectiveWorkLocationId ? { workLocationId: effectiveWorkLocationId } : {}),
      },
    }),
    staleTime: 15_000,
  });

  const openClaimsQ = useQuery({
    ...orpc.hr.shifts.openClaims.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        weekStart,
        ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
        ...(effectiveWorkLocationId ? { workLocationId: effectiveWorkLocationId } : {}),
      },
    }),
    staleTime: 15_000,
  });

  const deptsQ = useQuery({
    ...orpc.hr.departments.list.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: canManageOrgRoster,
    staleTime: 30_000,
  });

  const refreshShifts = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.shifts.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.self.shifts.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.workLocations.key() });
  };

  const seedDefaultsMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.templates.seedDefaults>[0]) =>
      client.hr.shifts.templates.seedDefaults(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastSeeded'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const createTplMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.templates.create>[0]) =>
      client.hr.shifts.templates.create(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setTplOpen(false);
      setEditingTpl(null);
      toast(t('toastTemplateSaved'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const updateTplMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.templates.update>[0]) =>
      client.hr.shifts.templates.update(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setTplOpen(false);
      setEditingTpl(null);
      toast(t('toastTemplateSaved'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const archiveTplMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.templates.archive>[0]) =>
      client.hr.shifts.templates.archive(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastTemplateArchived'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const upsertAssignMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.assignments.upsert>[0]) =>
      client.hr.shifts.assignments.upsert(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setEditingCell(null);
      setCellNote('');
      setPendingFloaterAssign(null);
      if (res?.otCapWarnings && res.otCapWarnings.length > 0) {
        setActionOtWarnings({ context: 'assign', warnings: res.otCapWarnings });
      } else {
        setActionOtWarnings((prev) => (prev?.context === 'assign' ? null : prev));
      }
      toast(t('toastCellSaved'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const deleteAssignMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.assignments.delete>[0]) =>
      client.hr.shifts.assignments.delete(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setEditingCell(null);
      setCellNote('');
      toast(t('toastCellDeleted'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const approveSwapMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.swaps.approve>[0]) =>
      client.hr.shifts.swaps.approve(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (res?.otCapWarnings && res.otCapWarnings.length > 0) {
        setActionOtWarnings({ context: 'swap', warnings: res.otCapWarnings });
      } else {
        setActionOtWarnings((prev) => (prev?.context === 'swap' ? null : prev));
      }
      toast(t('toastSwapApproved'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const rejectSwapMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.swaps.reject>[0]) =>
      client.hr.shifts.swaps.reject(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastSwapRejected'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const coverageMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.coverage.suggest>[0]) =>
      client.hr.shifts.coverage.suggest(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (data, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setCoverageBrief(data);
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const copyWeekMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.roster.copyWeek>[0]) =>
      client.hr.shifts.roster.copyWeek(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (data, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setCopyResult(data);
      setCopyOpen(false);
      if (data.createdWeeks[0]) {
        setWeekStart(data.createdWeeks[0]);
      }
      toast(
        t('copyResultNotice', {
          created: String(data.createdCount),
          skipped: String(data.skippedCount),
        }),
        'success',
      );
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const publishWeekMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.roster.publish>[0]) =>
      client.hr.shifts.roster.publish(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (data, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setPublishResult(data);
      setPublishOpen(false);
      toast(
        t('publishResultNotice', {
          published: String(data.publishedCount),
          queued: String(data.queuedChatCount),
        }),
        'success',
      );
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const createOpenSlotMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.openSlots.create>[0]) =>
      client.hr.shifts.openSlots.create(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setOpenSlotOpen(false);
      setOpenSlotNote('');
      setOpenSlotCount('1');
      toast(t('toastOpenSlotCreated'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const closeOpenSlotMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.openSlots.close>[0]) =>
      client.hr.shifts.openSlots.close(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastOpenSlotClosed'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const approveOpenClaimMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.openClaims.approve>[0]) =>
      client.hr.shifts.openClaims.approve(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (res?.otCapWarnings && res.otCapWarnings.length > 0) {
        setActionOtWarnings({ context: 'open_claim', warnings: res.otCapWarnings });
      } else {
        setActionOtWarnings((prev) => (prev?.context === 'open_claim' ? null : prev));
      }
      toast(t('toastOpenClaimApproved'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const rejectOpenClaimMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.openClaims.reject>[0]) =>
      client.hr.shifts.openClaims.reject(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastOpenClaimRejected'), 'success');
      await refreshShifts();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const templates = roster?.templates ?? [];
  const employees = roster?.employees ?? [];
  const assignments = roster?.assignments ?? [];
  const swaps = swapsQ.data?.swaps ?? [];
  const openSlots = openSlotsQ.data?.slots ?? [];
  const openClaims = openClaimsQ.data?.claims ?? [];

  const weekDates = Array.from({ length: 7 }, (_, i) => addDaysLocal(weekStart, i));
  const assignmentByCell = new Map(assignments.map((a) => [`${a.employeeId}:${a.workDate}`, a]));

  useEffect(() => {
    const el = gridContainerRef.current;
    if (!el || templates.length === 0 || employees.length === 0) return;
    updateRosterScrollFade();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateRosterScrollFade);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [templates.length, employees.length, weekStart, departmentId, updateRosterScrollFade]);

  const deptOptions: Array<{ id: string; name: string }> =
    canManageOrgRoster && deptsQ.data
      ? deptsQ.data.filter((d) => d.archivedAt === null).map((d) => ({ id: d.id, name: d.name }))
      : Array.from(
          new Map(
            employees
              .filter((e) => e.departmentId && e.departmentName)
              .map((e) => [e.departmentId!, e.departmentName!]),
          ).entries(),
        ).map(([id, name]) => ({ id, name }));

  const scopedDeptOptions: Array<{ id: string; name: string }> = isOrgRosterManager
    ? deptOptions
    : deptOptions.filter((d) => manageableDeptIds.includes(d.id));

  const openCellEditor = (empId: string, empName: string, workDate: string) => {
    const existing = assignmentByCell.get(`${empId}:${workDate}`) ?? null;
    setEditingCell({ employeeId: empId, employeeName: empName, workDate, existing });
    setCellTemplateId(existing?.shiftTemplateId ?? templates[0]?.id ?? '');
    if (isBranchOnlyManager) {
      const existingAllowed =
        existing?.workLocationId && scopedWorkLocations.some((loc) => loc.id === existing.workLocationId)
          ? existing.workLocationId
          : '';
      setCellWorkLocationId(
        existingAllowed || effectiveWorkLocationId || (scopedWorkLocations[0]?.id ?? ''),
      );
    } else {
      setCellWorkLocationId(existing ? (existing.workLocationId ?? '') : effectiveWorkLocationId);
    }
    setCellNote(existing?.note ?? '');
    setCellPublishStatus(existing?.publishStatus ?? 'published');
  };

  const handleSaveCell = (e: FormEvent) => {
    e.preventDefault();
    if (!editingCell || !cellTemplateId) return;
    const resolvedCellLocationId = isBranchOnlyManager
      ? cellWorkLocationId || (scopedWorkLocations[0]?.id ?? '')
      : cellWorkLocationId;
    upsertAssignMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      employeeId: editingCell.employeeId,
      shiftTemplateId: cellTemplateId,
      workDate: editingCell.workDate,
      ...(hasScopedBranches ? { workLocationId: resolvedCellLocationId || null } : {}),
      note: cellNote.trim() ? cellNote.trim() : null,
      publishStatus: cellPublishStatus,
    });
  };

  const handleCopyWeek = (e: FormEvent) => {
    e.preventDefault();
    if (!copySourceWeek || !copyTargetWeek) return;
    const resolvedCopyDeptId =
      copyDepartmentId && (isOrgRosterManager || manageableDeptIds.includes(copyDepartmentId))
        ? copyDepartmentId
        : '';
    copyWeekMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      sourceWeekStart: copySourceWeek,
      targetWeekStart: copyTargetWeek,
      repeatWeeks: Math.min(4, Math.max(1, Number(copyRepeatWeeks) || 1)),
      ...(resolvedCopyDeptId ? { departmentId: resolvedCopyDeptId } : {}),
      ...(effectiveWorkLocationId ? { workLocationId: effectiveWorkLocationId } : {}),
      publishStatus: copyStatus,
    });
  };

  const handlePublishWeek = (e: FormEvent) => {
    e.preventDefault();
    publishWeekMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      weekStart,
      ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
      ...(effectiveWorkLocationId ? { workLocationId: effectiveWorkLocationId } : {}),
      notifyChat: publishNotifyChat,
    });
  };

  const openNewOpenSlotForm = () => {
    setOpenSlotTemplateId(templates[0]?.id ?? '');
    setOpenSlotWorkDate(weekStart);
    setOpenSlotDeptId(
      effectiveDepartmentId ||
        (!isOrgRosterManager && !hasScopedBranches ? (scopedDeptOptions[0]?.id ?? '') : ''),
    );
    setOpenSlotWorkLocationId(
      effectiveWorkLocationId || (isBranchOnlyManager ? (scopedWorkLocations[0]?.id ?? '') : ''),
    );
    setOpenSlotCrossBranch(false);
    setOpenSlotBroadcastFloaters(true);
    setOpenSlotCount('1');
    setOpenSlotNote('');
    setOpenSlotOpen(true);
  };

  const openCrossBranchGapSlot = (gap: HrShiftCoverageBranchGap) => {
    setOpenSlotTemplateId(gap.shiftTemplateId);
    setOpenSlotWorkDate(gap.workDate);
    setOpenSlotDeptId(
      gap.departmentId && (isOrgRosterManager || manageableDeptIds.includes(gap.departmentId))
        ? gap.departmentId
        : '',
    );
    setOpenSlotWorkLocationId(
      gap.workLocationId && scopedWorkLocations.some((loc) => loc.id === gap.workLocationId)
        ? gap.workLocationId
        : isBranchOnlyManager
          ? (scopedWorkLocations[0]?.id ?? '')
          : '',
    );
    setOpenSlotCount(String(Math.max(1, gap.shortfallMin || gap.shortfallTarget)));
    setOpenSlotCrossBranch(true);
    setOpenSlotBroadcastFloaters(true);
    setOpenSlotNote(
      t('branchGaps.prefillNote', {
        branch: gap.workLocationName ?? gap.workLocationCode ?? t('branches.allBranches'),
      }),
    );
    setOpenSlotOpen(true);
  };

  const confirmFloaterAssignment = () => {
    if (!pendingFloaterAssign) return;
    const { gap, candidate } = pendingFloaterAssign;
    upsertAssignMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      employeeId: candidate.employeeId,
      shiftTemplateId: gap.shiftTemplateId,
      workDate: gap.workDate,
      ...(gap.workLocationId ? { workLocationId: gap.workLocationId } : {}),
      note: t('branchGaps.floaterAssignNote', {
        branch: gap.workLocationName ?? gap.workLocationCode ?? t('branches.allBranches'),
      }),
    });
  };

  const handleCreateOpenSlot = (e: FormEvent) => {
    e.preventDefault();
    if (!openSlotTemplateId || !openSlotWorkDate) return;
    const count = Math.min(50, Math.max(1, Math.floor(Number(openSlotCount)) || 1));
    const resolvedOpenSlotDeptId =
      openSlotDeptId && (isOrgRosterManager || manageableDeptIds.includes(openSlotDeptId))
        ? openSlotDeptId
        : '';
    const resolvedOpenSlotLocationId = isBranchOnlyManager
      ? openSlotWorkLocationId || (scopedWorkLocations[0]?.id ?? '')
      : openSlotWorkLocationId;
    createOpenSlotMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      shiftTemplateId: openSlotTemplateId,
      workDate: openSlotWorkDate,
      ...(resolvedOpenSlotDeptId ? { departmentId: resolvedOpenSlotDeptId } : {}),
      ...(resolvedOpenSlotLocationId ? { workLocationId: resolvedOpenSlotLocationId } : {}),
      ...(hasScopedBranches || openSlotCrossBranch
        ? {
            crossBranchAllowed: openSlotCrossBranch,
            broadcastToFloaters: openSlotCrossBranch ? openSlotBroadcastFloaters : false,
          }
        : {}),
      slotsNeeded: count,
      note: openSlotNote.trim() ? openSlotNote.trim() : null,
    });
  };

  const openNewTemplate = () => {
    setEditingTpl(null);
    setTplCode('');
    setTplName('');
    setTplStart('08:00');
    setTplEnd('17:00');
    setTplBreak('60');
    setTplGraceLate('15');
    setTplGraceEarly('15');
    setTplCrossesMidnight(false);
    setTplOpen(true);
  };

  const openEditTemplate = (tpl: HrShiftTemplateView) => {
    setEditingTpl(tpl);
    setTplCode(tpl.code);
    setTplName(tpl.name);
    setTplStart(formatMinuteClock(tpl.startMinute));
    setTplEnd(formatMinuteClock(tpl.endMinute));
    setTplBreak(String(tpl.breakMinutes));
    setTplGraceLate(String(tpl.graceLateMinutes));
    setTplGraceEarly(String(tpl.graceEarlyMinutes));
    setTplCrossesMidnight(tpl.crossesMidnight);
    setTplOpen(true);
  };

  const handleSaveTemplate = (e: FormEvent) => {
    e.preventDefault();
    const startMinute = parseClockToMinute(tplStart);
    const endMinute = parseClockToMinute(tplEnd);
    if (startMinute === null || endMinute === null) return;
    const breakMinutes = Number(tplBreak) || 0;
    const graceLateMinutes = Number(tplGraceLate) || 0;
    const graceEarlyMinutes = Number(tplGraceEarly) || 0;
    if (editingTpl) {
      updateTplMut.mutate({
        templateId: editingTpl.id,
        code: tplCode,
        name: tplName,
        startMinute,
        endMinute,
        breakMinutes,
        graceLateMinutes,
        graceEarlyMinutes,
        crossesMidnight: tplCrossesMidnight,
      });
    } else {
      createTplMut.mutate({
        ...(legalEntityId ? { legalEntityId } : {}),
        code: tplCode,
        name: tplName,
        startMinute,
        endMinute,
        breakMinutes,
        graceLateMinutes,
        graceEarlyMinutes,
        crossesMidnight: tplCrossesMidnight,
      });
    }
  };

  const applyCoverageSuggestion = (workDate: string, shiftCode: string | null, candidateId: string | null) => {
    if (!candidateId || !shiftCode) return;
    const tpl = templates.find((item) => item.code === shiftCode);
    if (!tpl) return;
    upsertAssignMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      employeeId: candidateId,
      shiftTemplateId: tpl.id,
      workDate,
      note: t('appliedSuggestionNote'),
    });
  };

  if (rosterQ.isLoading && !roster) {
    return <HrShiftsRosterSkeleton />;
  }

  return (
    <div className="space-y-6" data-testid="hr-shifts-panel">
      {/* Toolbar & Weekly Roster Card */}
      <Card className="block space-y-4 p-4" data-testid="hr-shifts-roster-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('rosterTitle')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('weekRangeLabel', { start: weekStart, end: roster?.weekEnd ?? addDaysLocal(weekStart, 6) })}
            </p>
            {roster && (roster.draftCount > 0 || roster.publishedCount > 0) && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="hr-shifts-publish-counts">
                {roster.draftCount > 0 && (
                  <Badge variant="warning">{t('draftCountBadge', { count: String(roster.draftCount) })}</Badge>
                )}
                {roster.publishedCount > 0 && (
                  <Badge variant="success">{t('publishedCountBadge', { count: String(roster.publishedCount) })}</Badge>
                )}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                startTransition(() => setWeekStart((w) => addDaysLocal(w, -7)));
                setCoverageBrief(null);
                setPendingFloaterAssign(null);
                setActionOtWarnings(null);
              }}
              data-testid="hr-shifts-prev-week"
            >
              {t('prevWeekBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                startTransition(() => setWeekStart(mondayOfWeekLocal(vietnamToday(new Date()))));
                setCoverageBrief(null);
                setPendingFloaterAssign(null);
                setActionOtWarnings(null);
              }}
              data-testid="hr-shifts-this-week"
            >
              {t('thisWeekBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                startTransition(() => setWeekStart((w) => addDaysLocal(w, 7)));
                setCoverageBrief(null);
                setPendingFloaterAssign(null);
                setActionOtWarnings(null);
              }}
              data-testid="hr-shifts-next-week"
            >
              {t('nextWeekBtn')}
            </Button>
            {scopedDeptOptions.length > 0 && (
              <div className={PHONE_SELECT}>
                <NativeSelect
                  value={effectiveDepartmentId}
                  onChange={(e) => {
                    const next = e.target.value;
                    startTransition(() => setDepartmentId(next));
                    setCoverageBrief(null);
                    setPendingFloaterAssign(null);
                    setActionOtWarnings(null);
                  }}
                  aria-label={t('departmentFilterLabel')}
                  data-testid="hr-shifts-dept-filter"
                >
                  <NativeSelectOption value="">{t('allDepartments')}</NativeSelectOption>
                  {scopedDeptOptions.map((d) => (
                    <NativeSelectOption key={d.id} value={d.id}>
                      {d.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            {(canManageOrgRoster || roster?.canManageOrgRoster) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={seedDefaultsMut.isPending}
                onClick={() => seedDefaultsMut.mutate(legalEntityId ? { legalEntityId } : {})}
                data-testid="hr-shifts-seed-defaults"
              >
                {t('seedDefaultsBtn')}
              </Button>
            )}
            {!hasBranches && isOrgRosterManager && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => {
                  setBranchDrawerTab('branches');
                  setBranchDrawerOpen(true);
                }}
                data-testid="hr-shifts-add-branch-btn"
              >
                {t('branches.addBranchBtn')}
              </Button>
            )}
            {(() => {
              const orgSlug = getCurrentOrg();
              const rosterObjectId = roster?.legalEntityId || legalEntityId;
              return orgSlug && rosterObjectId ? (
                <Link
                  to={messengerObjectThreadPath(orgSlug, 'hr_shift_roster', rosterObjectId) as never}
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                  data-testid="hr-shifts-messenger-link"
                >
                  {t('discussInMessenger')}
                </Link>
              ) : null;
            })()}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                setCopySourceWeek(weekStart);
                setCopyTargetWeek(addDaysLocal(weekStart, 7));
                setCopyDepartmentId(effectiveDepartmentId);
                setCopyResult(null);
                setPublishOpen(false);
                setCopyOpen((v) => !v);
              }}
              data-testid="hr-shifts-copy-open"
            >
              {t('copyWeekOpenBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={assignments.length === 0}
              onClick={() => {
                setPublishResult(null);
                setCopyOpen(false);
                setPublishOpen((v) => !v);
              }}
              data-testid="hr-shifts-publish-open"
            >
              {t('publishWeekOpenBtn')}
            </Button>
          </div>
        </div>

        {hasScopedBranches && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3"
            data-testid="hr-shifts-branch-filter-bar"
          >
            <div
              role="group"
              aria-label={t('branches.filterAria')}
              className="flex flex-wrap items-center gap-1.5"
            >
              <Button
                type="button"
                size="sm"
                variant={effectiveWorkLocationId === '' ? 'default' : 'outline'}
                aria-pressed={effectiveWorkLocationId === ''}
                className={PHONE_TARGET}
                onClick={() => {
                  startTransition(() => setWorkLocationId(''));
                  setCoverageBrief(null);
                  setPendingFloaterAssign(null);
                  setActionOtWarnings(null);
                }}
                data-testid="hr-shifts-branch-pill-all"
              >
                {t('branches.allBranches')}
              </Button>
              {scopedWorkLocations.map((loc) => (
                <Button
                  key={loc.id}
                  type="button"
                  size="sm"
                  variant={effectiveWorkLocationId === loc.id ? 'default' : 'outline'}
                  aria-pressed={effectiveWorkLocationId === loc.id}
                  className={PHONE_TARGET}
                  onClick={() => {
                    startTransition(() => setWorkLocationId(loc.id));
                    setCoverageBrief(null);
                    setPendingFloaterAssign(null);
                    setActionOtWarnings(null);
                  }}
                  data-testid={`hr-shifts-branch-pill-${loc.id}`}
                >
                  {loc.code} · {loc.name}
                </Button>
              ))}
            </div>
            {canManageAnyBranch && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => {
                  setBranchDrawerTab(isOrgRosterManager ? 'branches' : 'targets');
                  setBranchDrawerOpen(true);
                }}
                data-testid="hr-shifts-manage-branches-btn"
              >
                {t('branches.manageBranchesBtn')}
              </Button>
            )}
          </div>
        )}

        {actionOtWarnings?.context === 'assign' && (
          <HrOtCapWarningsBanner
            warnings={actionOtWarnings.warnings}
            compact
            testId="hr-shifts-assign-ot-warnings"
          />
        )}

        {copyOpen && (
          <form
            onSubmit={handleCopyWeek}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-shifts-copy-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t('copyWeekTitle')}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setCopyOpen(false)}
              >
                {t('cancelBtn')}
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="hr-copy-source">{t('copySourceWeekLabel')}</Label>
                <Input
                  id="hr-copy-source"
                  type="date"
                  value={copySourceWeek}
                  onChange={(e) => setCopySourceWeek(e.target.value)}
                  required
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-copy-source"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-copy-target">{t('copyTargetWeekLabel')}</Label>
                <Input
                  id="hr-copy-target"
                  type="date"
                  value={copyTargetWeek}
                  onChange={(e) => setCopyTargetWeek(e.target.value)}
                  required
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-copy-target"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-copy-repeat">{t('copyRepeatWeeksLabel')}</Label>
                <div className={PHONE_SELECT}>
                  <NativeSelect
                    id="hr-copy-repeat"
                    value={copyRepeatWeeks}
                    onChange={(e) => setCopyRepeatWeeks(e.target.value)}
                    data-testid="hr-shifts-copy-repeat"
                  >
                    {['1', '2', '3', '4'].map((cnt) => (
                      <NativeSelectOption key={cnt} value={cnt}>
                        {t('copyRepeatWeekOption', { count: cnt })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-copy-status">{t('copyPublishStatusLabel')}</Label>
                <div className={PHONE_SELECT}>
                  <NativeSelect
                    id="hr-copy-status"
                    value={copyStatus}
                    onChange={(e) => setCopyStatus(e.target.value === 'published' ? 'published' : 'draft')}
                    data-testid="hr-shifts-copy-status"
                  >
                    <NativeSelectOption value="draft">{t('publishStatuses.draft')}</NativeSelectOption>
                    <NativeSelectOption value="published">{t('publishStatuses.published')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>
              {scopedDeptOptions.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor="hr-copy-dept">{t('departmentFilterLabel')}</Label>
                  <div className={PHONE_SELECT}>
                    <NativeSelect
                      id="hr-copy-dept"
                      value={copyDepartmentId}
                      onChange={(e) => setCopyDepartmentId(e.target.value)}
                      data-testid="hr-shifts-copy-dept"
                    >
                      <NativeSelectOption value="">{t('allDepartments')}</NativeSelectOption>
                      {scopedDeptOptions.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {d.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
              )}
            </div>
            {copyWeekMut.error && <ErrorText>{errorMessage(copyWeekMut.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={copyWeekMut.isPending}
                data-testid="hr-shifts-copy-submit"
              >
                {t('copySubmitBtn')}
              </Button>
            </div>
          </form>
        )}

        {publishOpen && (
          <form
            onSubmit={handlePublishWeek}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-shifts-publish-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t('publishWeekTitle')}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setPublishOpen(false)}
              >
                {t('cancelBtn')}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('publishSummary', {
                start: weekStart,
                end: roster?.weekEnd ?? addDaysLocal(weekStart, 6),
                draftCount: String(roster?.draftCount ?? 0),
              })}
            </p>
            {(canManageOrgRoster || roster?.canManageOrgRoster) && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={publishNotifyChat}
                  onCheckedChange={(checked) => setPublishNotifyChat(Boolean(checked))}
                  data-testid="hr-shifts-publish-notify"
                />
                <span>{t('publishNotifyChatLabel')}</span>
              </label>
            )}
            {publishWeekMut.error && <ErrorText>{errorMessage(publishWeekMut.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={publishWeekMut.isPending}
                data-testid="hr-shifts-publish-submit"
              >
                {t('publishSubmitBtn')}
              </Button>
            </div>
          </form>
        )}

        {copyResult && (
          <div className="space-y-2" data-testid="hr-shifts-copy-result">
            <div className="rounded-md bg-muted/30 px-3 py-2 text-sm text-foreground">
              {t('copyResultNotice', {
                created: String(copyResult.createdCount),
                skipped: String(copyResult.skippedCount),
              })}
            </div>
            {copyResult.otCapWarnings && copyResult.otCapWarnings.length > 0 && (
              <HrOtCapWarningsBanner
                warnings={copyResult.otCapWarnings}
                compact
                testId="hr-shifts-copy-ot-warnings"
              />
            )}
          </div>
        )}

        {publishResult && (
          <div
            className="rounded-md bg-muted/30 px-3 py-2 text-sm text-foreground"
            data-testid="hr-shifts-publish-result"
          >
            {t('publishResultNotice', {
              published: String(publishResult.publishedCount),
              queued: String(publishResult.queuedChatCount),
            })}
          </div>
        )}

        {rosterQ.error && <ErrorText>{errorMessage(rosterQ.error)}</ErrorText>}
        {seedDefaultsMut.error && <ErrorText>{errorMessage(seedDefaultsMut.error)}</ErrorText>}

        {templates.length === 0 ? (
          <Empty
            title={t('noTemplatesTitle')}
            hint={t('noTemplatesBody')}
          />
        ) : employees.length === 0 ? (
          <Empty
            title={t('noEmployeesTitle')}
            hint={t('noEmployeesBody')}
          />
        ) : (
          <div className="rounded-md has-[[data-slot=table-container]:focus-visible]:outline-2 has-[[data-slot=table-container]:focus-visible]:outline-offset-2 has-[[data-slot=table-container]:focus-visible]:outline-ring has-[[data-slot=table-container]:focus-visible]:ring-3 has-[[data-slot=table-container]:focus-visible]:ring-ring/50">
            <Table
              stickyFirstCol
              container={{
                ref: gridContainerRef,
                tabIndex: 0,
                role: 'group',
                'aria-label': t('rosterGridAria'),
                onScroll: updateRosterScrollFade,
                style: rosterMaskStyle,
                className: 'focus-visible:outline-none focus-visible:ring-0',
              }}
              data-testid="hr-shifts-grid"
            >
              <TableHeader>
                <TableRow>
                  <TableHead scope="col" className="min-w-40">{t('colEmployee')}</TableHead>
                  {weekDates.map((d) => (
                    <TableHead key={d} scope="col" className="min-w-28 tabular-nums">
                      {d.slice(5)}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {employees.map((emp) => (
                  <TableRow key={emp.id}>
                    <TableCell className="align-top whitespace-normal">
                      <div className="font-medium text-foreground">{emp.displayName}</div>
                      {emp.departmentName && (
                        <div className="text-xs text-muted-foreground">{emp.departmentName}</div>
                      )}
                    </TableCell>
                    {weekDates.map((d) => {
                      const assign = assignmentByCell.get(`${emp.id}:${d}`);
                      return (
                        <TableCell key={d} className="align-top">
                          <button
                            type="button"
                            onClick={() => openCellEditor(emp.id, emp.displayName, d)}
                            className="flex min-h-11 w-full flex-col items-start justify-center rounded-md bg-muted/30 px-2 py-1 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            data-testid={`hr-shift-cell-${emp.id}-${d}`}
                          >
                            <span className="sr-only">
                              {t('cellAria', { name: emp.displayName, date: d })}{' '}
                            </span>
                            {assign ? (
                              <>
                                <span className="font-medium text-foreground">{assign.shiftCode}</span>
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {formatMinuteClock(assign.startMinute)} - {formatMinuteClock(assign.endMinute)}
                                </span>
                                <Badge
                                  variant={assign.publishStatus === 'draft' ? 'warning' : 'success'}
                                  className="mt-1 text-xs"
                                  data-testid={`hr-shift-status-${assign.id}`}
                                >
                                  {t(`publishStatuses.${assign.publishStatus}`)}
                                </Badge>
                                {assign.workLocationCode && (
                                  <Badge
                                    variant="outline"
                                    className="mt-1 text-xs"
                                    data-testid={`hr-shift-branch-${assign.id}`}
                                  >
                                    {assign.workLocationCode}
                                  </Badge>
                                )}
                                {assign.otCapWarnings && assign.otCapWarnings.length > 0 && (
                                  <Badge
                                    variant={
                                      assign.otCapWarnings.some((w) => w.severity === 'critical')
                                        ? 'destructive'
                                        : 'warning'
                                    }
                                    className="mt-1 text-xs"
                                    data-testid={`hr-shift-ot-badge-${assign.id}`}
                                  >
                                    {t('otCapWarnings.cellBadge')}
                                  </Badge>
                                )}
                              </>
                            ) : (
                              <span className="text-xs text-muted-foreground">{t('assignCellEmpty')}</span>
                            )}
                          </button>
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {editingCell && (
          <form
            onSubmit={handleSaveCell}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-shifts-cell-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-medium text-foreground">
                {t('editCellTitle', { name: editingCell.employeeName, date: editingCell.workDate })}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setEditingCell(null)}
              >
                {t('cancelBtn')}
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="hr-shift-cell-template">{t('templateFieldLabel')}</Label>
                <div className={PHONE_SELECT}>
                  <NativeSelect
                    id="hr-shift-cell-template"
                    value={cellTemplateId}
                    onChange={(e) => setCellTemplateId(e.target.value)}
                    data-testid="hr-shifts-cell-template"
                  >
                    {templates.map((tpl) => (
                      <NativeSelectOption key={tpl.id} value={tpl.id}>
                        {tpl.code} - {tpl.name} ({formatMinuteClock(tpl.startMinute)} - {formatMinuteClock(tpl.endMinute)})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-shift-cell-note">{t('noteFieldLabel')}</Label>
                <Input
                  id="hr-shift-cell-note"
                  value={cellNote}
                  onChange={(e) => setCellNote(e.target.value)}
                  maxLength={500}
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-cell-note"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-shift-cell-publish">{t('publishStatusLabel')}</Label>
                <div className={PHONE_SELECT}>
                  <NativeSelect
                    id="hr-shift-cell-publish"
                    value={cellPublishStatus}
                    onChange={(e) => setCellPublishStatus(e.target.value === 'draft' ? 'draft' : 'published')}
                    data-testid="hr-shifts-cell-publish-status"
                  >
                    <NativeSelectOption value="published">{t('publishStatuses.published')}</NativeSelectOption>
                    <NativeSelectOption value="draft">{t('publishStatuses.draft')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>
              {hasScopedBranches && (
                <div className="space-y-1">
                  <Label htmlFor="hr-shift-cell-branch">{t('branches.branchFieldLabel')}</Label>
                  <div className={PHONE_SELECT}>
                    <NativeSelect
                      id="hr-shift-cell-branch"
                      value={cellWorkLocationId}
                      onChange={(e) => setCellWorkLocationId(e.target.value)}
                      data-testid="hr-shifts-cell-branch"
                    >
                      {!isBranchOnlyManager && (
                        <NativeSelectOption value="">{t('branches.noBranchOption')}</NativeSelectOption>
                      )}
                      {scopedWorkLocations.map((loc) => (
                        <NativeSelectOption key={loc.id} value={loc.id}>
                          {loc.code} - {loc.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
              )}
            </div>
            {editingCell.existing?.otCapWarnings && editingCell.existing.otCapWarnings.length > 0 && (
              <HrOtCapWarningsBanner
                warnings={editingCell.existing.otCapWarnings}
                compact
                testId="hr-shifts-cell-ot-warnings"
              />
            )}
            {(upsertAssignMut.error || deleteAssignMut.error) && (
              <ErrorText>{errorMessage(upsertAssignMut.error ?? deleteAssignMut.error)}</ErrorText>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={
                  upsertAssignMut.isPending &&
                  upsertAssignMut.variables?.employeeId === editingCell.employeeId &&
                  upsertAssignMut.variables?.workDate === editingCell.workDate
                }
                disabled={upsertAssignMut.isPending || deleteAssignMut.isPending || !cellTemplateId}
                data-testid="hr-shifts-cell-save"
              >
                {t('saveCellBtn')}
              </Button>
              {editingCell.existing && (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={deleteAssignMut.isPending}
                  disabled={upsertAssignMut.isPending || deleteAssignMut.isPending}
                  onClick={() => deleteAssignMut.mutate({ assignmentId: editingCell.existing!.id })}
                  data-testid="hr-shifts-cell-delete"
                >
                  {t('deleteCellBtn')}
                </Button>
              )}
            </div>
          </form>
        )}
      </Card>

      {hasScopedBranches && branchGapsQ.data && branchGapsQ.data.totalGaps > 0 && (
        <Card className="block space-y-4 p-4" data-testid="hr-shifts-branch-gaps-card">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-base font-medium text-foreground">{t('branchGaps.title')}</h3>
              <p className="text-sm text-muted-foreground">{t('branchGaps.subtitle')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {branchGapsQ.data.criticalCount > 0 && (
                <Badge variant="destructive" data-testid="hr-branch-gaps-critical-count">
                  {t('branchGaps.criticalBadge', { count: String(branchGapsQ.data.criticalCount) })}
                </Badge>
              )}
              {branchGapsQ.data.warnCount > 0 && (
                <Badge variant="warning" data-testid="hr-branch-gaps-warn-count">
                  {t('branchGaps.warnBadge', { count: String(branchGapsQ.data.warnCount) })}
                </Badge>
              )}
              {canManageAnyBranch && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setBranchDrawerTab('targets');
                    setBranchDrawerOpen(true);
                  }}
                  data-testid="hr-branch-gaps-targets-btn"
                >
                  {t('branchGaps.configureTargetsBtn')}
                </Button>
              )}
            </div>
          </div>

          {pendingFloaterAssign && (
            <div
              className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
              data-testid="hr-branch-gap-floater-confirm"
            >
              <div className="font-medium text-foreground">
                {t('branchGaps.confirmFloaterTitle', {
                  name: pendingFloaterAssign.candidate.displayName,
                  shift: pendingFloaterAssign.gap.shiftCode,
                  date: pendingFloaterAssign.gap.workDate,
                  branch:
                    pendingFloaterAssign.gap.workLocationName ??
                    pendingFloaterAssign.gap.workLocationCode ??
                    t('branches.allBranches'),
                })}
              </div>
              {pendingFloaterAssign.candidate.otCapWarnings.length > 0 && (
                <HrOtCapWarningsBanner
                  warnings={pendingFloaterAssign.candidate.otCapWarnings}
                  compact
                  testId="hr-branch-gap-floater-confirm-ot-warnings"
                />
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={upsertAssignMut.isPending}
                  onClick={confirmFloaterAssignment}
                  data-testid="hr-branch-gap-floater-confirm-btn"
                >
                  {t('branchGaps.confirmFloaterBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setPendingFloaterAssign(null)}
                >
                  {t('cancelBtn')}
                </Button>
              </div>
            </div>
          )}

          <div className="divide-y divide-border rounded-lg bg-muted/30" data-testid="hr-branch-gaps-list">
            {branchGapsQ.data.gaps.map((gap) => (
              <div
                key={`${gap.targetId}:${gap.workDate}`}
                className="space-y-2.5 p-3 text-sm"
                data-testid={`hr-branch-gap-row-${gap.targetId}-${gap.workDate}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                      <Badge variant={gap.severity === 'critical' ? 'destructive' : 'warning'}>
                        {gap.severity === 'critical'
                          ? t('branchGaps.severityCritical')
                          : t('branchGaps.severityWarn')}
                      </Badge>
                      <span>
                        {gap.workDate} · {gap.shiftCode} ({gap.shiftName})
                      </span>
                      {(gap.workLocationCode || gap.workLocationName) && (
                        <Badge variant="outline">
                          {gap.workLocationCode
                            ? gap.workLocationName
                              ? `${gap.workLocationCode} - ${gap.workLocationName}`
                              : gap.workLocationCode
                            : gap.workLocationName}
                        </Badge>
                      )}
                      {gap.departmentName && <Badge variant="secondary">{gap.departmentName}</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {t('branchGaps.headcountStatus', {
                        assigned: String(gap.assignedCount),
                        min: String(gap.minHeadcount),
                        target: String(gap.targetHeadcount),
                      })}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => openCrossBranchGapSlot(gap)}
                    data-testid={`hr-branch-gap-open-slot-${gap.targetId}-${gap.workDate}`}
                  >
                    {t('branchGaps.openCrossBranchSlotBtn')}
                  </Button>
                </div>

                {gap.candidates.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('branchGaps.floaterCandidatesHeading')}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {gap.candidates.slice(0, 5).map((cand) => (
                        <Button
                          key={cand.employeeId}
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          onClick={() => setPendingFloaterAssign({ gap, candidate: cand })}
                          data-testid={`hr-branch-gap-floater-${gap.targetId}-${gap.workDate}-${cand.employeeId}`}
                        >
                          {cand.displayName}
                          {cand.homeLocationCode ? ` (${cand.homeLocationCode})` : ''} ·{' '}
                          {t('branchGaps.candidateMeta', {
                            shifts: String(cand.weeklyShiftCount),
                            otLeft: cand.monthlyOtRemainingHours,
                          })}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {isOrgRosterManager && (
        <HrShiftScheduleAiPanel
          legalEntityId={legalEntityId}
          weekStart={weekStart}
          departmentId={effectiveDepartmentId}
          workLocationId={effectiveWorkLocationId || undefined}
          workLocationName={
            selectedLocation ? `${selectedLocation.code} - ${selectedLocation.name}` : undefined
          }
        />
      )}

      {/* Coverage Conflicts & Ly Coverage Coworker */}
      <Card className="block space-y-4 p-4" data-testid="hr-shifts-coverage-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-medium text-foreground">{t('coverageTitle')}</h3>
            <p className="text-sm text-muted-foreground">{t('coverageHint')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={coverageMut.isPending}
            onClick={() =>
              coverageMut.mutate({
                ...(legalEntityId ? { legalEntityId } : {}),
                weekStart,
                ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
                lang,
              })
            }
            data-testid="hr-shifts-coverage-ask"
          >
            {t('coverageAskBtn')}
          </Button>
        </div>

        {coverageMut.error && <ErrorText>{errorMessage(coverageMut.error)}</ErrorText>}

        {coverageBrief && (
          <div className="space-y-3" data-testid="hr-shifts-coverage-result">
            <div className="space-y-2 rounded-lg bg-muted/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{t('lyCoverageTitle')}</span>
                <Badge variant={coverageBrief.ai.ok ? 'success' : 'secondary'}>
                  {coverageBrief.ai.ok ? t('aiOkBadge') : t('aiFallbackBadge')}
                </Badge>
              </div>
              <p className="text-sm text-foreground">{coverageBrief.summary}</p>
              {coverageBrief.highlights.length > 0 && (
                <ul className="list-disc pl-5 text-sm text-muted-foreground space-y-1">
                  {coverageBrief.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            {coverageBrief.conflicts.length > 0 && (
              <div className="space-y-2">
                <div className="text-sm font-medium text-foreground">{t('conflictsListTitle')}</div>
                <div className="divide-y divide-border rounded-lg bg-muted/30">
                  {coverageBrief.conflicts.map((c) => (
                    <div
                      key={`${c.assignmentId}:${c.kind}`}
                      className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-sm"
                    >
                      <div>
                        <span className="font-medium">{c.employeeName}</span>{' '}
                        <span className="text-muted-foreground">({c.workDate} · {c.shiftCode})</span>
                        <div className="text-xs text-muted-foreground">{c.detail}</div>
                      </div>
                      <Badge variant={CONFLICT_BADGE[c.kind]}>{t(`conflictKinds.${c.kind}`)}</Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {coverageBrief.gaps.length > 0 && (
              <div className="space-y-2">
                <div className="text-sm font-medium text-foreground">{t('suggestionsListTitle')}</div>
                <div className="divide-y divide-border rounded-lg bg-muted/30">
                  {coverageBrief.gaps.map((gap) => (
                    <div
                      key={`${gap.date}:${gap.shiftCode ?? ''}:${gap.departmentId ?? ''}`}
                      className="space-y-2 p-3 text-sm"
                    >
                      <div className="font-medium">
                        {gap.date} · {gap.shiftCode ?? ''} ({gap.departmentName ?? t('noDepartmentLabel')})
                      </div>
                      <div className="text-xs text-muted-foreground">{gap.reason}</div>
                      {gap.candidates.length === 0 ? (
                        <div className="text-xs text-muted-foreground">{t('noCandidatesLabel')}</div>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {gap.candidates.map((cand) => (
                            <Button
                              key={cand.employeeId}
                              type="button"
                              variant="outline"
                              size="sm"
                              className={PHONE_TARGET}
                              loading={
                                upsertAssignMut.isPending &&
                                upsertAssignMut.variables?.employeeId === cand.employeeId &&
                                upsertAssignMut.variables?.workDate === gap.date
                              }
                              disabled={upsertAssignMut.isPending}
                              onClick={() => applyCoverageSuggestion(gap.date, gap.shiftCode, cand.employeeId)}
                            >
                              {t('applyCandidateBtn', { name: cand.employeeName, count: String(cand.weeklyShiftCount) })}
                            </Button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Open Shifts & Self-Pickup Claims */}
      <Card className="block space-y-4 p-4" data-testid="hr-shifts-open-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-medium text-foreground">{t('openShiftsTitle')}</h3>
            <p className="text-sm text-muted-foreground">{t('openShiftsHint')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">
              {t('openSlotPendingBadge', {
                count: String(openClaims.filter((c) => c.status === 'pending').length),
              })}
            </Badge>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={templates.length === 0}
              onClick={openNewOpenSlotForm}
              data-testid="hr-shifts-open-slot-new"
            >
              {t('newOpenSlotBtn')}
            </Button>
          </div>
        </div>

        {openSlotOpen && (
          <form
            onSubmit={handleCreateOpenSlot}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-shifts-open-slot-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t('openSlotFormTitle')}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setOpenSlotOpen(false)}
              >
                {t('cancelBtn')}
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="hr-open-slot-template">{t('templateFieldLabel')}</Label>
                <div className={PHONE_SELECT}>
                  <NativeSelect
                    id="hr-open-slot-template"
                    value={openSlotTemplateId}
                    onChange={(e) => setOpenSlotTemplateId(e.target.value)}
                    data-testid="hr-shifts-open-slot-template"
                  >
                    {templates.map((tpl) => (
                      <NativeSelectOption key={tpl.id} value={tpl.id}>
                        {tpl.code} - {tpl.name} ({formatMinuteClock(tpl.startMinute)} - {formatMinuteClock(tpl.endMinute)})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-open-slot-date">{t('openSlotDateLabel')}</Label>
                <Input
                  id="hr-open-slot-date"
                  type="date"
                  value={openSlotWorkDate}
                  onChange={(e) => setOpenSlotWorkDate(e.target.value)}
                  required
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-open-slot-date"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-open-slot-count">{t('openSlotCountLabel')}</Label>
                <Input
                  id="hr-open-slot-count"
                  type="number"
                  min={1}
                  max={50}
                  value={openSlotCount}
                  onChange={(e) => setOpenSlotCount(e.target.value)}
                  required
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-open-slot-count"
                />
              </div>
              {scopedDeptOptions.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor="hr-open-slot-dept">{t('departmentFilterLabel')}</Label>
                  <div className={PHONE_SELECT}>
                    <NativeSelect
                      id="hr-open-slot-dept"
                      value={openSlotDeptId}
                      onChange={(e) => setOpenSlotDeptId(e.target.value)}
                      data-testid="hr-shifts-open-slot-dept"
                    >
                      {(isOrgRosterManager || hasScopedBranches) && (
                        <NativeSelectOption value="">{t('allDepartments')}</NativeSelectOption>
                      )}
                      {scopedDeptOptions.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {d.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
              )}
              {hasScopedBranches && (
                <div className="space-y-1">
                  <Label htmlFor="hr-open-slot-branch">{t('branches.branchFieldLabel')}</Label>
                  <div className={PHONE_SELECT}>
                    <NativeSelect
                      id="hr-open-slot-branch"
                      value={openSlotWorkLocationId}
                      onChange={(e) => setOpenSlotWorkLocationId(e.target.value)}
                      data-testid="hr-shifts-open-slot-branch"
                    >
                      {!isBranchOnlyManager && (
                        <NativeSelectOption value="">{t('branches.allBranches')}</NativeSelectOption>
                      )}
                      {scopedWorkLocations.map((loc) => (
                        <NativeSelectOption key={loc.id} value={loc.id}>
                          {loc.code} - {loc.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
              )}
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="hr-open-slot-note">{t('noteFieldLabel')}</Label>
                <Input
                  id="hr-open-slot-note"
                  value={openSlotNote}
                  onChange={(e) => setOpenSlotNote(e.target.value)}
                  maxLength={500}
                  className={PHONE_TARGET}
                  data-testid="hr-shifts-open-slot-note"
                />
              </div>
            </div>
            {hasScopedBranches && (
              <div className="flex flex-wrap gap-4">
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={openSlotCrossBranch}
                    onCheckedChange={(checked) => setOpenSlotCrossBranch(Boolean(checked))}
                    data-testid="hr-shifts-open-slot-cross-branch"
                  />
                  <span>{t('branches.crossBranchAllowedLabel')}</span>
                </label>
                {openSlotCrossBranch && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                    <Checkbox
                      checked={openSlotBroadcastFloaters}
                      onCheckedChange={(checked) => setOpenSlotBroadcastFloaters(Boolean(checked))}
                      data-testid="hr-shifts-open-slot-broadcast-floaters"
                    />
                    <span>{t('branches.broadcastFloatersLabel')}</span>
                  </label>
                )}
              </div>
            )}
            {createOpenSlotMut.error && <ErrorText>{errorMessage(createOpenSlotMut.error)}</ErrorText>}
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={createOpenSlotMut.isPending}
              disabled={!openSlotTemplateId}
              data-testid="hr-shifts-open-slot-submit"
            >
              {t('openSlotCreateBtn')}
            </Button>
          </form>
        )}

        {(openSlotsQ.error || openClaimsQ.error || closeOpenSlotMut.error || approveOpenClaimMut.error || rejectOpenClaimMut.error) && (
          <ErrorText>
            {errorMessage(
              openSlotsQ.error ??
                openClaimsQ.error ??
                closeOpenSlotMut.error ??
                approveOpenClaimMut.error ??
                rejectOpenClaimMut.error,
            )}
          </ErrorText>
        )}

        {actionOtWarnings?.context === 'open_claim' && (
          <HrOtCapWarningsBanner
            warnings={actionOtWarnings.warnings}
            compact
            testId="hr-shifts-open-claim-ot-warnings"
          />
        )}

        {openSlots.length === 0 ? (
          <Empty title={t('noOpenSlotsTitle')} hint={t('noOpenSlotsBody')} />
        ) : (
          <div className="divide-y divide-border rounded-lg bg-muted/30" data-testid="hr-shifts-open-slots-list">
            {openSlots.map((slot) => (
              <div
                key={slot.id}
                className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
                data-testid={`hr-open-slot-row-${slot.id}`}
              >
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>
                      {slot.workDate} · {slot.shiftCode} ({slot.shiftName})
                    </span>
                    {slot.workLocationCode && (
                      <Badge variant="outline">{slot.workLocationCode}</Badge>
                    )}
                    {slot.crossBranchAllowed && (
                      <Badge variant="brand">{t('branches.crossBranchTag')}</Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {formatMinuteClock(slot.startMinute)} - {formatMinuteClock(slot.endMinute)} ·{' '}
                    {slot.departmentName ?? t('allDepartments')}
                    {slot.note ? ` · ${slot.note}` : ''}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="tabular-nums">
                    {t('openSlotCapacity', {
                      approved: String(slot.approvedCount),
                      total: String(slot.slotsNeeded),
                    })}
                  </Badge>
                  <Badge variant={OPEN_SLOT_BADGE[slot.status]}>
                    {t(`openSlotStatuses.${slot.status}`)}
                  </Badge>
                  {slot.status === 'open' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={closeOpenSlotMut.isPending && closeOpenSlotMut.variables?.id === slot.id}
                      disabled={closeOpenSlotMut.isPending}
                      onClick={() => closeOpenSlotMut.mutate({ id: slot.id })}
                      data-testid={`hr-open-slot-close-${slot.id}`}
                    >
                      {t('closeOpenSlotBtn')}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {openClaims.length > 0 && (
          <div className="space-y-3 pt-2" data-testid="hr-shifts-open-claims-list">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-medium text-foreground">{t('openClaimsTitle')}</h4>
              {isOrgRosterManager && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={openClaimNotifyChat}
                    onCheckedChange={(checked) => setOpenClaimNotifyChat(Boolean(checked))}
                    data-testid="hr-shifts-open-claim-notify"
                  />
                  <span>{t('openClaimNotifyChatLabel')}</span>
                </label>
              )}
            </div>
            <div className="divide-y divide-border rounded-lg bg-muted/30">
              {openClaims.map((claim) => (
                <div
                  key={claim.id}
                  className="space-y-2 p-3 text-sm"
                  data-testid={`hr-open-claim-row-${claim.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                      <span>
                        {claim.employeeName}
                        {claim.employeeDepartmentName ? ` (${claim.employeeDepartmentName})` : ''} · {claim.workDate} ·{' '}
                        {claim.shiftCode}
                      </span>
                      {claim.workLocationCode && (
                        <Badge variant="outline">{claim.workLocationCode}</Badge>
                      )}
                      {claim.crossBranchAllowed && (
                        <Badge variant="brand">{t('branches.crossBranchTag')}</Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {claim.status === 'pending' && claim.hasRestConflict && (
                        <Badge variant="destructive" data-testid={`hr-open-claim-rest-conflict-${claim.id}`}>
                          {t('openClaimRestConflict')}
                        </Badge>
                      )}
                      {claim.status === 'pending' && claim.hasLeaveConflict && (
                        <Badge variant="destructive" data-testid={`hr-open-claim-leave-conflict-${claim.id}`}>
                          {t('openClaimLeaveConflict')}
                        </Badge>
                      )}
                      <Badge variant={SWAP_BADGE[claim.status]}>{t(`swapStatuses.${claim.status}`)}</Badge>
                    </div>
                  </div>
                  {claim.note && <p className="text-xs text-muted-foreground">{claim.note}</p>}
                  {claim.reviewNote && (
                    <p className="text-xs text-muted-foreground">
                      {t('decisionNotePrefix')}: {claim.reviewNote}
                    </p>
                  )}
                  {claim.status === 'pending' && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Input
                        value={openClaimNotes[claim.id] ?? ''}
                        onChange={(e) =>
                          setOpenClaimNotes((prev) => ({ ...prev, [claim.id]: e.target.value }))
                        }
                        aria-label={t('openClaimReviewPlaceholder')}
                        placeholder={t('openClaimReviewPlaceholder')}
                        maxLength={500}
                        className={`max-w-xs ${PHONE_TARGET}`}
                        data-testid={`hr-open-claim-note-${claim.id}`}
                      />
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={
                          approveOpenClaimMut.isPending &&
                          approveOpenClaimMut.variables?.claimId === claim.id
                        }
                        disabled={approveOpenClaimMut.isPending || rejectOpenClaimMut.isPending}
                        onClick={() =>
                          approveOpenClaimMut.mutate({
                            claimId: claim.id,
                            reviewNote: openClaimNotes[claim.id]?.trim() || null,
                            notifyChat: isOrgRosterManager ? openClaimNotifyChat : false,
                          })
                        }
                        data-testid={`hr-open-claim-approve-${claim.id}`}
                      >
                        {t('approveOpenClaimBtn')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={
                          rejectOpenClaimMut.isPending &&
                          rejectOpenClaimMut.variables?.claimId === claim.id
                        }
                        disabled={approveOpenClaimMut.isPending || rejectOpenClaimMut.isPending}
                        onClick={() =>
                          rejectOpenClaimMut.mutate({
                            claimId: claim.id,
                            reviewNote: openClaimNotes[claim.id]?.trim() || null,
                            notifyChat: isOrgRosterManager ? openClaimNotifyChat : false,
                          })
                        }
                        data-testid={`hr-open-claim-reject-${claim.id}`}
                      >
                        {t('rejectOpenClaimBtn')}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      {/* 1-Step Shift Swap Approval Queue */}
      <Card className="block space-y-4 p-4" data-testid="hr-shifts-swaps-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-medium text-foreground">{t('swapsTitle')}</h3>
            <p className="text-sm text-muted-foreground">{t('swapsHint')}</p>
          </div>
          <Badge variant="outline">
            {t('pendingSwapsCount', { count: String(swaps.filter((s) => s.status === 'pending').length) })}
          </Badge>
        </div>

        {(approveSwapMut.error || rejectSwapMut.error) && (
          <ErrorText>{errorMessage(approveSwapMut.error ?? rejectSwapMut.error)}</ErrorText>
        )}

        {actionOtWarnings?.context === 'swap' && (
          <HrOtCapWarningsBanner
            warnings={actionOtWarnings.warnings}
            compact
            testId="hr-shifts-swap-ot-warnings"
          />
        )}

        {swaps.length === 0 ? (
          <Empty title={t('noSwapsTitle')} hint={t('noSwapsBody')} />
        ) : (
          <div className="divide-y divide-border rounded-lg bg-muted/30">
            {swaps.map((s) => (
              <div
                key={s.id}
                className="space-y-2 p-3 text-sm"
                data-testid={`hr-shift-swap-row-${s.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-foreground">
                    {s.requesterName} ({s.requesterShiftCode}) → {s.targetName} (
                    {s.targetShiftCode ?? t('unscheduledTakeover')}) · {s.workDate}
                  </div>
                  <Badge variant={SWAP_BADGE[s.status]}>{t(`swapStatuses.${s.status}`)}</Badge>
                </div>
                {s.reason && <p className="text-xs text-muted-foreground">{s.reason}</p>}
                {s.decisionNote && (
                  <p className="text-xs text-muted-foreground">
                    {t('decisionNotePrefix')}: {s.decisionNote}
                  </p>
                )}
                {s.otCapWarnings && s.otCapWarnings.length > 0 && (
                  <HrOtCapWarningsBanner
                    warnings={s.otCapWarnings}
                    compact
                    testId={`hr-shift-swap-ot-warnings-${s.id}`}
                  />
                )}
                {s.status === 'pending' && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Input
                      value={decisionNotes[s.id] ?? ''}
                      onChange={(e) => setDecisionNotes((prev) => ({ ...prev, [s.id]: e.target.value }))}
                      aria-label={t('decisionNotePlaceholder')}
                      placeholder={t('decisionNotePlaceholder')}
                      maxLength={1000}
                      className={`max-w-xs ${PHONE_TARGET}`}
                      data-testid={`hr-shift-swap-note-${s.id}`}
                    />
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveSwapMut.isPending && approveSwapMut.variables?.swapId === s.id}
                      disabled={approveSwapMut.isPending || rejectSwapMut.isPending}
                      onClick={() =>
                        approveSwapMut.mutate({
                          swapId: s.id,
                          decisionNote: decisionNotes[s.id]?.trim() || null,
                        })
                      }
                      data-testid={`hr-shift-swap-approve-${s.id}`}
                    >
                      {t('approveSwapBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={rejectSwapMut.isPending && rejectSwapMut.variables?.swapId === s.id}
                      disabled={approveSwapMut.isPending || rejectSwapMut.isPending}
                      onClick={() =>
                        rejectSwapMut.mutate({
                          swapId: s.id,
                          decisionNote: decisionNotes[s.id]?.trim() || null,
                        })
                      }
                      data-testid={`hr-shift-swap-reject-${s.id}`}
                    >
                      {t('rejectSwapBtn')}
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Shift Templates Admin Section */}
      {(canManageOrgRoster || roster?.canManageOrgRoster) && (
        <Card className="block space-y-4 p-4" data-testid="hr-shifts-templates-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-medium text-foreground">{t('templatesTitle')}</h3>
              <p className="text-sm text-muted-foreground">{t('templatesHint')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={openNewTemplate}
              data-testid="hr-shifts-template-new"
            >
              {t('newTemplateBtn')}
            </Button>
          </div>

          {tplOpen && (
            <form
              onSubmit={handleSaveTemplate}
              className="space-y-3 rounded-lg bg-muted/30 p-4"
              data-testid="hr-shifts-template-form"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-code">{t('tplCodeLabel')}</Label>
                  <Input
                    id="hr-tpl-code"
                    value={tplCode}
                    onChange={(e) => setTplCode(e.target.value)}
                    placeholder="CA_TOI"
                    required
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="hr-tpl-name">{t('tplNameLabel')}</Label>
                  <Input
                    id="hr-tpl-name"
                    value={tplName}
                    onChange={(e) => setTplName(e.target.value)}
                    placeholder={t('tplNamePlaceholder')}
                    required
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-start">{t('tplStartLabel')}</Label>
                  <Input
                    id="hr-tpl-start"
                    type="time"
                    value={tplStart}
                    onChange={(e) => setTplStart(e.target.value)}
                    required
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-end">{t('tplEndLabel')}</Label>
                  <Input
                    id="hr-tpl-end"
                    type="time"
                    value={tplEnd}
                    onChange={(e) => setTplEnd(e.target.value)}
                    required
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-break">{t('tplBreakLabel')}</Label>
                  <Input
                    id="hr-tpl-break"
                    type="number"
                    min={0}
                    max={480}
                    value={tplBreak}
                    onChange={(e) => setTplBreak(e.target.value)}
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-late">{t('tplGraceLateLabel')}</Label>
                  <Input
                    id="hr-tpl-late"
                    type="number"
                    min={0}
                    max={120}
                    value={tplGraceLate}
                    onChange={(e) => setTplGraceLate(e.target.value)}
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-tpl-early">{t('tplGraceEarlyLabel')}</Label>
                  <Input
                    id="hr-tpl-early"
                    type="number"
                    min={0}
                    max={120}
                    value={tplGraceEarly}
                    onChange={(e) => setTplGraceEarly(e.target.value)}
                    className={PHONE_TARGET}
                  />
                </div>
                <label className="flex min-h-11 cursor-pointer items-center gap-2 pt-5 text-sm">
                  <Checkbox
                    checked={tplCrossesMidnight}
                    onCheckedChange={(checked) => setTplCrossesMidnight(Boolean(checked))}
                  />
                  <span>{t('tplCrossesMidnightLabel')}</span>
                </label>
              </div>
              {(createTplMut.error || updateTplMut.error) && (
                <ErrorText>{errorMessage(createTplMut.error ?? updateTplMut.error)}</ErrorText>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={createTplMut.isPending || updateTplMut.isPending}
                >
                  {t('saveTemplateBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setTplOpen(false);
                    setEditingTpl(null);
                  }}
                >
                  {t('cancelBtn')}
                </Button>
              </div>
            </form>
          )}

          {templates.length > 0 && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {templates.map((tpl) => (
                <div
                  key={tpl.id}
                  className="flex items-center justify-between gap-2 rounded-md bg-muted/30 p-3 text-sm"
                >
                  <div>
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <span>{tpl.code}</span>
                      <span className="text-muted-foreground">· {tpl.name}</span>
                      {tpl.crossesMidnight && <Badge variant="secondary">{t('overnightBadge')}</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {formatMinuteClock(tpl.startMinute)} - {formatMinuteClock(tpl.endMinute)} · {t('breakSummary', { minutes: String(tpl.breakMinutes) })} · {t('graceSummary', { late: String(tpl.graceLateMinutes), early: String(tpl.graceEarlyMinutes) })}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${PHONE_TARGET} max-md:min-w-11`}
                      onClick={() => openEditTemplate(tpl)}
                    >
                      {t('editBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={archiveTplMut.isPending && archiveTplMut.variables?.templateId === tpl.id}
                      disabled={archiveTplMut.isPending}
                      onClick={() => archiveTplMut.mutate({ templateId: tpl.id })}
                    >
                      {t('archiveBtn')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}
      {hasScopedBranches && canManageAnyBranch && (
        <HrBranchSummaryCard
          legalEntityId={legalEntityId}
          weekStart={weekStart}
          selectedWorkLocationId={effectiveWorkLocationId || undefined}
          isOwnerOrAdmin={canManageOrgRoster}
        />
      )}

      {branchDrawerOpen && canManageAnyBranch && (
        <HrWorkLocationsDrawer
          open={branchDrawerOpen}
          onOpenChange={setBranchDrawerOpen}
          legalEntityId={legalEntityId}
          templates={templates}
          departments={deptOptions}
          canManageOrgRoster={isOrgRosterManager}
          manageableLocationIds={manageableLocationIds}
          initialTab={branchDrawerTab}
          onArchivedLocation={(archivedId) => {
            if (workLocationId === archivedId) {
              setWorkLocationId('');
            }
          }}
          onChanged={refreshShifts}
        />
      )}
    </div>
  );
}
