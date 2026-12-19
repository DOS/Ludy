// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 2 (#10463): Keyboard-first Mon-Sun Weekly Timesheet Matrix with 1-click
// batch submit (self drafts), manager batch approve / reject with note, inline quick duration
// edit (1.5 / 1:30 / 90m), and deleted Finance draft recovery.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_TIMESHEET_BATCH_MAX,
  PROJECT_TIME_REJECTION_NOTE_MAX,
  type ProjectBoard,
  type ProjectBudgetCurrency,
  type ProjectTaskCard,
  type ProjectTimeApprovalStatus,
  type ProjectTimeWeeklyGridEntry,
  type ProjectTimeWeeklyGridRow,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalHours,
  formatDecimalMoney,
} from '../../lib/projects-time.ts';
import {
  addCalendarDays,
  buildEntryStartedAtIso,
  buildWeekDates,
  formatCellMinutes,
  formatShortDayMonth,
  isFinanceDraftMissingOrDeleted,
  isTimeEntryLockedForEdit,
  mondayOfWeek,
  moveTimesheetCell,
  parseTimesheetDurationToMinutes,
  shiftWeekStart,
  todayInTimeZone,
} from '../../lib/projects-timesheet.ts';
import { taskTitleText } from '../../lib/task-title.ts';

type StatusFilter = 'all' | ProjectTimeApprovalStatus;

interface EditingCellState {
  rowIndex: number;
  dayIndex: number;
  taskId: string | null;
  dayDate: string;
  targetEntryId: string | null;
  initialMinutes: number | null;
  draft: string;
  errorKey: 'invalidDuration' | 'outOfRangeDuration' | null;
}

interface AddedTaskRow {
  taskId: string | null;
  taskTitle: string | null;
}

export interface ProjectWeeklyTimesheetCardProps {
  slug?: string | undefined;
  projectId: string;
  projectName?: string | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  canWrite: boolean;
  canManageProject: boolean;
  currentUserId?: string | null | undefined;
  tasks: readonly ProjectTaskCard[];
  members: ProjectBoard['members'];
  onEntriesMutated?: (() => void) | undefined;
  onOpenFinanceDraft?: ((entries?: readonly ProjectTimeWeeklyGridEntry[]) => void) | undefined;
  onOpenHrPayout?: ((entries?: readonly ProjectTimeWeeklyGridEntry[]) => void) | undefined;
}

function invalidateTimesheetQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

function sameUuid(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

function dayHeaderKey(dayIndex: number): 'dayMon' | 'dayTue' | 'dayWed' | 'dayThu' | 'dayFri' | 'daySat' | 'daySun' {
  const keys = ['dayMon', 'dayTue', 'dayWed', 'dayThu', 'dayFri', 'daySat', 'daySun'] as const;
  return keys[dayIndex] ?? 'dayMon';
}

function approvalBadgeVariant(status: ProjectTimeApprovalStatus): 'outline' | 'warning' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'submitted') return 'warning';
  return 'outline';
}

export function ProjectWeeklyTimesheetCard({
  slug,
  projectId,
  projectName,
  projectCurrency = 'VND',
  canWrite,
  canManageProject,
  currentUserId,
  tasks,
  members,
  onEntriesMutated,
  onOpenFinanceDraft,
  onOpenHrPayout,
}: ProjectWeeklyTimesheetCardProps) {
  const t = useTranslations('projects.time.timesheet');
  const tTime = useTranslations('projects.time');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const timeZone = browserTimeZone();

  const [weekStartOn, setWeekStartOn] = useState<string>(() =>
    mondayOfWeek(todayInTimeZone(timeZone)),
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [addedRows, setAddedRows] = useState<readonly AddedTaskRow[]>([]);
  const [addRowTaskId, setAddRowTaskId] = useState<string>('__project__');
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectionNote, setRejectionNote] = useState('');
  const [rejectionNoteError, setRejectionNoteError] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const contextKey = `${slug ?? ''}:${projectId}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  const cellButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const skipNextBlurRef = useRef(false);
  const cellSubmitInFlightRef = useRef(false);
  const cellEditIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const batchSubmitIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const batchApproveIdemRef = useRef(createTimeEntryIdempotencyTracker());
  const unmarkDraftIdemRef = useRef(createTimeEntryIdempotencyTracker());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSelectedUserId('');
    setStatusFilter('all');
    setAddedRows([]);
    setAddRowTaskId('__project__');
    setEditingCell(null);
    skipNextBlurRef.current = false;
    cellSubmitInFlightRef.current = false;
    setRejectOpen(false);
    setRejectionNote('');
    setRejectionNoteError(false);
    setActionNotice(null);
    cellEditIdemRef.current.rotate();
    batchSubmitIdemRef.current.rotate();
    batchApproveIdemRef.current.rotate();
    unmarkDraftIdemRef.current.rotate();
  }, [slug, projectId]);

  useEffect(() => {
    setEditingCell(null);
    skipNextBlurRef.current = false;
    cellSubmitInFlightRef.current = false;
    setRejectOpen(false);
    setRejectionNote('');
    setRejectionNoteError(false);
    batchSubmitIdemRef.current.rotate();
    batchApproveIdemRef.current.rotate();
  }, [weekStartOn, selectedUserId, statusFilter]);

  const effectiveSelectedUserId = canManageProject && selectedUserId ? selectedUserId : undefined;
  const keepPrevious = useMemo(
    () => (slug ? createOrgScopedKeepPreviousData(queryClient, slug, captureCurrentOrg) : undefined),
    [slug],
  );

  const gridQuery = useQuery({
    ...orpc.projects.timesheet.weeklyGrid.queryOptions({
      input: {
        weekStartOn,
        projectId,
        ...(effectiveSelectedUserId ? { userId: effectiveSelectedUserId } : {}),
        ...(statusFilter !== 'all' ? { approvalStatus: statusFilter } : {}),
        timeZone,
      },
    }),
    ...(keepPrevious ? { placeholderData: keepPrevious } : {}),
  });

  const gridData = gridQuery.data;
  const weekDates = useMemo(
    () => (gridData?.days.length === 7 ? gridData.days : buildWeekDates(weekStartOn)),
    [gridData?.days, weekStartOn],
  );
  const weekEndOn = gridData?.weekEndOn ?? addCalendarDays(weekStartOn, 6);

  const isViewingSelf =
    !canManageProject ||
    !selectedUserId ||
    sameUuid(selectedUserId, currentUserId);

  const mutationGuard = () => ({
    originOrg: captureCurrentOrg(),
    originContext: contextRef.current,
    originEpoch: getCacheEpoch(queryClient),
  });

  const isGuardValid = (
    ctx: { originOrg: string | null; originContext: string; originEpoch: number } | undefined,
  ): boolean => {
    if (!mountedRef.current || !ctx) return false;
    return (
      isSameOrgContext(ctx.originOrg) &&
      ctx.originContext === contextRef.current &&
      ctx.originEpoch === getCacheEpoch(queryClient)
    );
  };

  const logTimeMutation = useMutation(
    orpc.projects.logTime.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (_res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        cellEditIdemRef.current.rotate();
        setEditingCell(null);
        setActionNotice(null);
        invalidateTimesheetQueries();
        onEntriesMutated?.();
      },
      onSettled: () => {
        cellSubmitInFlightRef.current = false;
      },
    }),
  );

  const updateTimeMutation = useMutation(
    orpc.projects.updateTimeEntry.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (_res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        cellEditIdemRef.current.rotate();
        setEditingCell(null);
        setActionNotice(null);
        invalidateTimesheetQueries();
        onEntriesMutated?.();
      },
      onSettled: () => {
        cellSubmitInFlightRef.current = false;
      },
    }),
  );

  const batchSubmitMutation = useMutation(
    orpc.projects.timesheet.batchSubmit.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        batchSubmitIdemRef.current.rotate();
        setActionNotice(t('submitSuccessNotice', { count: String(res.submittedCount) }));
        invalidateTimesheetQueries();
        onEntriesMutated?.();
      },
    }),
  );

  const batchApproveMutation = useMutation(
    orpc.projects.timesheet.batchApprove.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        batchApproveIdemRef.current.rotate();
        setRejectOpen(false);
        setRejectionNote('');
        setRejectionNoteError(false);
        setActionNotice(
          res.decision === 'approve'
            ? t('approveSuccessNotice', { count: String(res.updatedCount) })
            : t('rejectSuccessNotice', { count: String(res.updatedCount) }),
        );
        invalidateTimesheetQueries();
        onEntriesMutated?.();
      },
    }),
  );

  const unmarkDraftMutation = useMutation(
    orpc.projects.timesheet.unmarkFinanceDraft.mutationOptions({
      onMutate: mutationGuard,
      onSuccess: (res, _vars, ctx) => {
        if (!isGuardValid(ctx)) return;
        unmarkDraftIdemRef.current.rotate();
        setActionNotice(t('deletedDraftRecoveredNotice', { count: String(res.unmarkedCount) }));
        invalidateTimesheetQueries();
        onEntriesMutated?.();
      },
    }),
  );

  // Combine server rows with any locally added empty task rows not yet returned by the server.
  const displayRows = useMemo<readonly ProjectTimeWeeklyGridRow[]>(() => {
    const serverRows = gridData?.rows ?? [];
    const presentKeys = new Set(serverRows.map((r) => `${r.projectId}:${r.taskId ?? '__project__'}`));
    const synthetic: ProjectTimeWeeklyGridRow[] = [];
    for (const extra of addedRows) {
      const key = `${projectId}:${extra.taskId ?? '__project__'}`;
      if (presentKeys.has(key)) continue;
      presentKeys.add(key);
      synthetic.push({
        projectId,
        projectName: projectName ?? '',
        projectCurrency,
        taskId: extra.taskId,
        taskTitle: extra.taskTitle,
        canManageProject,
        days: weekDates.map((date) => ({
          date,
          totalMinutes: 0,
          billableMinutes: 0,
          entryCount: 0,
          entries: [],
        })),
        totalMinutes: 0,
        billableMinutes: 0,
        totalHours: '0.00',
        billableHours: '0.00',
        billableAmount: '0.00',
        laborCostAmount: null,
      });
    }
    return [...serverRows, ...synthetic];
  }, [gridData?.rows, addedRows, projectId, projectName, projectCurrency, canManageProject, weekDates]);

  const allGridEntries = useMemo<readonly ProjectTimeWeeklyGridEntry[]>(() => {
    const items: ProjectTimeWeeklyGridEntry[] = [];
    for (const row of gridData?.rows ?? []) {
      for (const cell of row.days) {
        for (const entry of cell.entries) {
          items.push(entry);
        }
      }
    }
    return items;
  }, [gridData?.rows]);

  const approvableEntryIds = useMemo(
    () =>
      allGridEntries
        .filter(
          (e) =>
            e.approvalStatus === 'submitted' &&
            !e.running &&
            e.billedAt === null &&
            e.financeDraftId === null &&
            e.hrContractorPayoutId === null,
        )
        .slice(0, PROJECT_TIMESHEET_BATCH_MAX)
        .map((e) => e.id),
    [allGridEntries],
  );

  const rejectableEntryIds = useMemo(
    () =>
      allGridEntries
        .filter(
          (e) =>
            (e.approvalStatus === 'submitted' || e.approvalStatus === 'approved') &&
            !e.running &&
            e.billedAt === null &&
            e.financeDraftId === null &&
            e.hrContractorPayoutId === null,
        )
        .slice(0, PROJECT_TIMESHEET_BATCH_MAX)
        .map((e) => e.id),
    [allGridEntries],
  );

  const deletedDraftWeekEntries = useMemo(
    () =>
      gridData
        ? allGridEntries
            .filter((e) => isFinanceDraftMissingOrDeleted(e, gridData.financeEnabled))
            .slice(0, PROJECT_TIMESHEET_BATCH_MAX)
        : [],
    [allGridEntries, gridData],
  );

  const deletedDraftEntryIds = useMemo(
    () => deletedDraftWeekEntries.map((e) => e.id),
    [deletedDraftWeekEntries],
  );

  const approvedBillableUnbilledWeekEntries = useMemo(
    () =>
      allGridEntries.filter(
        (e) =>
          !e.running &&
          e.billable &&
          e.approvalStatus === 'approved' &&
          e.billedAt === null &&
          e.financeDraftId === null,
      ),
    [allGridEntries],
  );

  const financeDialogWeekEntries = useMemo(() => {
    if (deletedDraftWeekEntries.length === 0) return approvedBillableUnbilledWeekEntries;
    const seen = new Set(approvedBillableUnbilledWeekEntries.map((e) => e.id));
    return [
      ...approvedBillableUnbilledWeekEntries,
      ...deletedDraftWeekEntries.filter((e) => !seen.has(e.id)),
    ];
  }, [approvedBillableUnbilledWeekEntries, deletedDraftWeekEntries]);

  const approvedHrEligibleWeekEntries = useMemo(
    () =>
      allGridEntries.filter(
        (e) =>
          !e.running &&
          e.approvalStatus === 'approved' &&
          e.hrContractorPayoutId === null &&
          e.userId !== null,
      ),
    [allGridEntries],
  );

  const cellBusy = logTimeMutation.isPending || updateTimeMutation.isPending;
  const anyMutationError =
    logTimeMutation.error ??
    updateTimeMutation.error ??
    batchSubmitMutation.error ??
    batchApproveMutation.error ??
    unmarkDraftMutation.error;

  const focusCellButton = (rowIndex: number, dayIndex: number) => {
    const btn = cellButtonRefs.current.get(`${rowIndex}:${dayIndex}`);
    if (btn) btn.focus();
  };

  const canInlineEditCell = (entries: readonly ProjectTimeWeeklyGridEntry[]): boolean => {
    if (!canWrite || !isViewingSelf) return false;
    if (entries.length === 0) return true;
    if (entries.length === 1) {
      const single = entries[0]!;
      return !single.running && single.canManage && !isTimeEntryLockedForEdit(single);
    }
    // Multiple entries on the same day: allow quick-adding another entry if user can write.
    return true;
  };

  const openInlineEdit = (rowIndex: number, dayIndex: number, row: ProjectTimeWeeklyGridRow) => {
    const cell = row.days[dayIndex];
    if (!cell || !canInlineEditCell(cell.entries)) return;
    skipNextBlurRef.current = false;
    cellSubmitInFlightRef.current = false;
    cellEditIdemRef.current.rotate();
    const singleDraft =
      cell.entries.length === 1 && !cell.entries[0]!.running && !isTimeEntryLockedForEdit(cell.entries[0]!)
        ? cell.entries[0]!
        : null;
    setEditingCell({
      rowIndex,
      dayIndex,
      taskId: row.taskId,
      dayDate: cell.date,
      targetEntryId: singleDraft?.id ?? null,
      initialMinutes: singleDraft?.durationMinutes ?? null,
      draft: singleDraft && singleDraft.durationMinutes !== null ? formatCellMinutes(singleDraft.durationMinutes, locale) : '',
      errorKey: null,
    });
  };

  const handleCellButtonKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    rowIndex: number,
    dayIndex: number,
    row: ProjectTimeWeeklyGridRow,
  ) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openInlineEdit(rowIndex, dayIndex, row);
      return;
    }
    if (
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'Tab'
    ) {
      const next = moveTimesheetCell(
        { rowIndex, dayIndex },
        event.key,
        { rowCount: displayRows.length, dayCount: weekDates.length, shiftKey: event.shiftKey },
      );
      if (next) {
        event.preventDefault();
        focusCellButton(next.rowIndex, next.dayIndex);
      }
    }
  };

  const commitInlineEdit = () => {
    if (!editingCell || cellBusy || cellSubmitInFlightRef.current || !canWrite || gridQuery.isPlaceholderData) return;
    const parsed = parseTimesheetDurationToMinutes(editingCell.draft);
    if (!parsed.ok) {
      if (parsed.reason === 'empty') {
        setEditingCell(null);
        return;
      }
      setEditingCell((prev) =>
        prev
          ? {
              ...prev,
              errorKey: parsed.reason === 'out_of_range' ? 'outOfRangeDuration' : 'invalidDuration',
            }
          : null,
      );
      return;
    }

    if (editingCell.targetEntryId && editingCell.initialMinutes === parsed.minutes) {
      setEditingCell(null);
      return;
    }

    cellSubmitInFlightRef.current = true;
    const idempotencyKey = cellEditIdemRef.current.current();
    if (editingCell.targetEntryId) {
      updateTimeMutation.mutate({
        projectId,
        entryId: editingCell.targetEntryId,
        durationMinutes: parsed.minutes,
        idempotencyKey,
      });
    } else {
      logTimeMutation.mutate({
        projectId,
        taskId: editingCell.taskId,
        startedAt: buildEntryStartedAtIso(editingCell.dayDate, timeZone),
        durationMinutes: parsed.minutes,
        billable: true,
        idempotencyKey,
      });
    }
  };

  const handleInlineInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      skipNextBlurRef.current = true;
      const target = editingCell;
      setEditingCell(null);
      if (target) {
        queueMicrotask(() => focusCellButton(target.rowIndex, target.dayIndex));
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      commitInlineEdit();
    }
  };

  const handleAddTaskRow = () => {
    if (!canWrite || !isViewingSelf) return;
    if (addRowTaskId === '__project__') {
      setAddedRows((prev) =>
        prev.some((r) => r.taskId === null) ? prev : [...prev, { taskId: null, taskTitle: null }],
      );
      return;
    }
    const found = tasks.find((task) => task.id === addRowTaskId);
    if (!found) return;
    setAddedRows((prev) =>
      prev.some((r) => r.taskId === found.id)
        ? prev
        : [...prev, { taskId: found.id, taskTitle: taskTitleText(found) }],
    );
  };

  const handleBatchSubmit = () => {
    if (!canWrite || !isViewingSelf || batchSubmitMutation.isPending || gridQuery.isPlaceholderData) return;
    if ((gridData?.totals.draftCount ?? 0) === 0 || (gridData?.totals.runningCount ?? 0) > 0) return;
    batchSubmitMutation.mutate({
      weekStartOn,
      projectId,
      timeZone,
      idempotencyKey: batchSubmitIdemRef.current.current(),
    });
  };

  const handleBatchApprove = () => {
    if (
      !canManageProject ||
      !canWrite ||
      approvableEntryIds.length === 0 ||
      batchApproveMutation.isPending ||
      gridQuery.isPlaceholderData
    ) {
      return;
    }
    batchApproveMutation.mutate({
      entryIds: approvableEntryIds,
      decision: 'approve',
      idempotencyKey: batchApproveIdemRef.current.current(),
    });
  };

  const handleBatchRejectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !canManageProject ||
      !canWrite ||
      rejectableEntryIds.length === 0 ||
      batchApproveMutation.isPending ||
      gridQuery.isPlaceholderData
    ) {
      return;
    }
    const trimmed = rejectionNote.trim();
    if (trimmed.length === 0 || trimmed.length > PROJECT_TIME_REJECTION_NOTE_MAX) {
      setRejectionNoteError(true);
      return;
    }
    setRejectionNoteError(false);
    batchApproveMutation.mutate({
      entryIds: rejectableEntryIds,
      decision: 'reject_to_draft',
      note: trimmed,
      idempotencyKey: batchApproveIdemRef.current.current(),
    });
  };

  const draftCount = gridData?.totals.draftCount ?? 0;
  const submittedCount = gridData?.totals.submittedCount ?? 0;
  const approvedCount = gridData?.totals.approvedCount ?? 0;
  const runningCount = gridData?.totals.runningCount ?? 0;

  return (
    <Card className="space-y-4 p-4" data-testid="project-weekly-timesheet-card">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="calendar" className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            <Badge variant="outline" className="text-xs tabular-nums" data-testid="timesheet-week-range">
              {formatShortDayMonth(weekStartOn)} - {formatShortDayMonth(weekEndOn)}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            onClick={() => setWeekStartOn((prev) => shiftWeekStart(prev, -1))}
            data-testid="timesheet-prev-week"
          >
            {t('prevWeekBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            onClick={() => setWeekStartOn(mondayOfWeek(todayInTimeZone(timeZone)))}
            data-testid="timesheet-this-week"
          >
            {t('thisWeekBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            onClick={() => setWeekStartOn((prev) => shiftWeekStart(prev, 1))}
            data-testid="timesheet-next-week"
          >
            {t('nextWeekBtn')}
          </Button>
        </div>
      </div>

      {/* Filters & quick row add */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-status`} className="text-xs">
            {t('statusFilterLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-status`}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            className="w-full text-xs [&>select]:min-h-11"
            data-testid="timesheet-status-filter"
          >
            <NativeSelectOption value="all">{t('statusAll')}</NativeSelectOption>
            <NativeSelectOption value="draft">{t('statusDraft')}</NativeSelectOption>
            <NativeSelectOption value="submitted">{t('statusSubmitted')}</NativeSelectOption>
            <NativeSelectOption value="approved">{t('statusApproved')}</NativeSelectOption>
          </NativeSelect>
        </div>

        {canManageProject && (
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-member`} className="text-xs">
              {t('memberFilterLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-member`}
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(e.target.value)}
              className="w-full text-xs [&>select]:min-h-11"
              data-testid="timesheet-member-filter"
            >
              <NativeSelectOption value="">{t('memberSelfOption')}</NativeSelectOption>
              {members.map((m) => (
                <NativeSelectOption key={m.userId} value={m.userId}>
                  {m.displayName ?? m.email}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        {canWrite && isViewingSelf && (
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${idPrefix}-add-task`} className="text-xs">
              {t('addRowLabel')}
            </Label>
            <div className="flex items-center gap-2">
              <NativeSelect
                id={`${idPrefix}-add-task`}
                value={addRowTaskId}
                onChange={(e) => setAddRowTaskId(e.target.value)}
                className="min-w-0 flex-1 text-xs [&>select]:min-h-11"
                data-testid="timesheet-add-row-select"
              >
                <NativeSelectOption value="__project__">{tTime('projectGeneralOption')}</NativeSelectOption>
                {tasks.map((task) => (
                  <NativeSelectOption key={task.id} value={task.id}>
                    {taskTitleText(task)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 shrink-0 text-xs"
                onClick={handleAddTaskRow}
                data-testid="timesheet-add-row-btn"
              >
                {t('addRowBtn')}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Status summary strip */}
      {gridData && (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="timesheet-status-counts">
          <Badge variant="outline" className="tabular-nums">
            {t('draftCountBadge', { count: String(draftCount) })}
          </Badge>
          <Badge variant="warning" className="tabular-nums">
            {t('submittedCountBadge', { count: String(submittedCount) })}
          </Badge>
          <Badge variant="success" className="tabular-nums">
            {t('approvedCountBadge', { count: String(approvedCount) })}
          </Badge>
          {gridData.totals.billedCount > 0 && (
            <Badge variant="brand" className="tabular-nums">
              {t('billedCountBadge', { count: String(gridData.totals.billedCount) })}
            </Badge>
          )}
          {gridData.totals.hrHandedOffCount > 0 && (
            <Badge variant="secondary" className="tabular-nums">
              {t('hrPayoutCountBadge', { count: String(gridData.totals.hrHandedOffCount) })}
            </Badge>
          )}
          {gridData.truncated && (
            <span className="text-warning">{t('truncatedNotice')}</span>
          )}
        </div>
      )}

      {/* Action notices & errors */}
      {actionNotice && (
        <Alert className="border-success/40 bg-success/10" data-testid="timesheet-action-notice">
          <AlertDescription className="text-xs text-foreground">{actionNotice}</AlertDescription>
        </Alert>
      )}

      {canManageProject && canWrite && deletedDraftEntryIds.length > 0 && (
        <Alert className="border-warning/40 bg-warning/10" data-testid="timesheet-deleted-draft-banner">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
            <span>{t('deletedDraftBanner', { count: String(deletedDraftEntryIds.length) })}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0"
              disabled={unmarkDraftMutation.isPending || gridQuery.isPlaceholderData}
              loading={unmarkDraftMutation.isPending}
              onClick={() => {
                if (unmarkDraftMutation.isPending || gridQuery.isPlaceholderData) return;
                unmarkDraftMutation.mutate({
                  projectId,
                  entryIds: deletedDraftEntryIds,
                  idempotencyKey: unmarkDraftIdemRef.current.current(),
                });
              }}
              data-testid="timesheet-recover-deleted-draft-btn"
            >
              {t('recoverDeletedDraftBtn')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {anyMutationError && <ErrorText>{errorMessage(anyMutationError)}</ErrorText>}

      {gridQuery.error && (
        <ErrorText>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs" data-testid="timesheet-grid-error">
            <span>{t('loadError')}: {errorMessage(gridQuery.error)}</span>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-xs"
              onClick={() => void gridQuery.refetch()}
            >
              {tTime('retryLoadBtn')}
            </Button>
          </div>
        </ErrorText>
      )}

      {/* Weekly Mon-Sun Matrix Table */}
      {gridQuery.isPending && !gridData ? (
        <RowsSkeleton rows={3} />
      ) : displayRows.length === 0 ? (
        <p
          className="rounded-lg border border-border bg-muted/20 p-4 text-xs text-muted-foreground"
          data-testid="timesheet-empty"
        >
          {t('emptyWeek')}
        </p>
      ) : (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t('keyboardHint')}</p>
          <Table
            stickyFirstCol
            container={{
              tabIndex: 0,
              role: 'region',
              'aria-label': t('matrixScrollAria'),
              className: 'rounded-lg border border-border',
            }}
            data-testid="timesheet-matrix-table"
          >
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-44">{t('colTask')}</TableHead>
                {weekDates.map((date, dayIndex) => (
                  <TableHead key={date} className="min-w-24 text-center tabular-nums">
                    <div className="flex flex-col items-center">
                      <span>{t(dayHeaderKey(dayIndex))}</span>
                      <span className="text-xs font-normal text-muted-foreground">
                        {formatShortDayMonth(date)}
                      </span>
                    </div>
                  </TableHead>
                ))}
                <TableHead className="min-w-24 text-right tabular-nums">{t('colRowTotal')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayRows.map((row, rowIndex) => {
                const rowLabel = row.taskTitle ?? tTime('projectGeneralOption');
                return (
                  <TableRow key={`${row.projectId}:${row.taskId ?? '__project__'}`} data-testid={`timesheet-row-${rowIndex}`}>
                    <TableCell className="max-w-56 whitespace-normal font-medium text-foreground">
                      <span className="line-clamp-2 text-xs">{rowLabel}</span>
                    </TableCell>
                    {row.days.map((cell, dayIndex) => {
                      const isEditing =
                        editingCell !== null &&
                        editingCell.rowIndex === rowIndex &&
                        editingCell.dayIndex === dayIndex;
                      const editable = canInlineEditCell(cell.entries);
                      const cellStatus =
                        cell.entries.length > 0 ? cell.entries[0]!.approvalStatus : null;
                      const hasLocked = cell.entries.some((e) => isTimeEntryLockedForEdit(e));
                      const displayVal =
                        cell.totalMinutes > 0 ? formatCellMinutes(cell.totalMinutes, locale) : '0';

                      return (
                        <TableCell key={cell.date} className="p-1 text-center">
                          {isEditing ? (
                            <div className="flex flex-col items-center gap-1">
                              <Input
                                autoFocus
                                type="text"
                                inputMode="text"
                                value={editingCell.draft}
                                disabled={cellBusy}
                                placeholder={t('durationInputPlaceholder')}
                                aria-label={t('cellEditInputAria', {
                                  task: rowLabel,
                                  date: formatShortDayMonth(cell.date),
                                })}
                                aria-invalid={editingCell.errorKey !== null || undefined}
                                onChange={(e) => {
                                  cellEditIdemRef.current.rotate();
                                  setEditingCell((prev) =>
                                    prev ? { ...prev, draft: e.target.value, errorKey: null } : null,
                                  );
                                }}
                                onKeyDown={handleInlineInputKeyDown}
                                onBlur={() => {
                                  if (skipNextBlurRef.current) {
                                    skipNextBlurRef.current = false;
                                    return;
                                  }
                                  if (!cellBusy && !cellSubmitInFlightRef.current) {
                                    commitInlineEdit();
                                  }
                                }}
                                className="min-h-11 w-20 px-1.5 text-center text-xs tabular-nums"
                                data-testid={`timesheet-cell-input-${rowIndex}-${dayIndex}`}
                              />
                              {editingCell.errorKey && (
                                <span
                                  className="text-xs text-destructive"
                                  role="alert"
                                  data-testid="timesheet-cell-input-error"
                                >
                                  {t(editingCell.errorKey)}
                                </span>
                              )}
                            </div>
                          ) : (
                            <Button
                              ref={(el) => {
                                const key = `${rowIndex}:${dayIndex}`;
                                if (el) cellButtonRefs.current.set(key, el);
                                else cellButtonRefs.current.delete(key);
                              }}
                              type="button"
                              variant={cell.totalMinutes > 0 ? 'outline' : 'ghost'}
                              size="sm"
                              onClick={() => openInlineEdit(rowIndex, dayIndex, row)}
                              onKeyDown={(e) => handleCellButtonKeyDown(e, rowIndex, dayIndex, row)}
                              className="min-h-11 w-full flex-col gap-0.5 px-2 text-xs tabular-nums"
                              data-row={rowIndex}
                              data-day={dayIndex}
                              data-editable={editable ? 'true' : 'false'}
                              data-testid={`timesheet-cell-${rowIndex}-${dayIndex}`}
                            >
                              <span className={cell.totalMinutes > 0 ? 'font-semibold text-foreground' : 'text-muted-foreground'}>
                                {displayVal}
                              </span>
                              {cellStatus && (
                                <Badge
                                  variant={approvalBadgeVariant(cellStatus)}
                                  className="h-4 px-1 text-xs leading-none"
                                >
                                  {t(`statusShort.${cellStatus}`)}
                                </Badge>
                              )}
                              <span className="sr-only">
                                {rowLabel} {formatShortDayMonth(cell.date)}
                                {hasLocked ? ` ${t('lockedCellSr')}` : ''}
                              </span>
                            </Button>
                          )}
                        </TableCell>
                      );
                    })}
                    <TableCell className="text-right text-xs font-semibold tabular-nums text-foreground">
                      <div>{formatDecimalHours(row.totalHours, locale)} h</div>
                      {row.billableAmount !== '0.00' && (
                        <div className="font-normal text-muted-foreground">
                          {formatDecimalMoney(row.billableAmount, locale)} {row.projectCurrency}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
            {gridData && (
              <TableFooter>
                <TableRow data-testid="timesheet-day-totals-row">
                  <TableCell className="text-xs font-semibold text-foreground">{t('rowDayTotals')}</TableCell>
                  {gridData.dayTotals.map((dayTot) => (
                    <TableCell key={dayTot.date} className="text-center text-xs font-semibold tabular-nums text-foreground">
                      {formatDecimalHours(dayTot.totalHours, locale)} h
                    </TableCell>
                  ))}
                  <TableCell className="text-right text-xs font-semibold tabular-nums text-primary" data-testid="timesheet-week-total-hours">
                    {formatDecimalHours(gridData.totals.totalHours, locale)} h
                  </TableCell>
                </TableRow>
              </TableFooter>
            )}
          </Table>
        </div>
      )}

      {/* Batch submit / manager batch approve & reject / handoff footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && isViewingSelf && (
            <Button
              type="button"
              className="min-h-11"
              disabled={
                draftCount === 0 ||
                runningCount > 0 ||
                batchSubmitMutation.isPending ||
                gridQuery.isPlaceholderData
              }
              loading={batchSubmitMutation.isPending}
              onClick={handleBatchSubmit}
              data-testid="timesheet-batch-submit-btn"
            >
              {t('submitWeekBtn', { count: String(draftCount) })}
            </Button>
          )}
          {runningCount > 0 && isViewingSelf && (
            <span className="text-xs text-warning" data-testid="timesheet-running-warning">
              {t('stopRunningBeforeSubmit')}
            </span>
          )}

          {canManageProject && canWrite && approvableEntryIds.length > 0 && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={batchApproveMutation.isPending || gridQuery.isPlaceholderData}
              loading={batchApproveMutation.isPending && !rejectOpen}
              onClick={handleBatchApprove}
              data-testid="timesheet-batch-approve-btn"
            >
              {t('batchApproveBtn', { count: String(approvableEntryIds.length) })}
            </Button>
          )}

          {canManageProject && canWrite && rejectableEntryIds.length > 0 && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-destructive"
              disabled={batchApproveMutation.isPending || gridQuery.isPlaceholderData}
              onClick={() => {
                setRejectOpen((prev) => !prev);
                setRejectionNoteError(false);
              }}
              data-testid="timesheet-batch-reject-toggle-btn"
            >
              {t('batchRejectBtn', { count: String(rejectableEntryIds.length) })}
            </Button>
          )}
        </div>

        {canManageProject && canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            {onOpenFinanceDraft && financeDialogWeekEntries.length > 0 && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 text-xs"
                disabled={gridQuery.isPlaceholderData}
                onClick={() => onOpenFinanceDraft(financeDialogWeekEntries)}
                data-testid="timesheet-open-finance-draft-btn"
              >
                {t('openFinanceDraftBtn', {
                  count: String(
                    approvedBillableUnbilledWeekEntries.length > 0
                      ? approvedBillableUnbilledWeekEntries.length
                      : deletedDraftWeekEntries.length,
                  ),
                })}
              </Button>
            )}
            {onOpenHrPayout && approvedHrEligibleWeekEntries.length > 0 && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 text-xs"
                disabled={gridQuery.isPlaceholderData}
                onClick={() => onOpenHrPayout(approvedHrEligibleWeekEntries)}
                data-testid="timesheet-open-hr-payout-btn"
              >
                {t('openHrPayoutBtn', { count: String(approvedHrEligibleWeekEntries.length) })}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Inline rejection note form for manager batch reject */}
      {canManageProject && canWrite && rejectOpen && rejectableEntryIds.length > 0 && (
        <form
          onSubmit={handleBatchRejectSubmit}
          noValidate
          className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3"
          data-testid="timesheet-batch-reject-form"
        >
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${idPrefix}-reject-note`} className="text-xs font-medium text-foreground">
              {t('rejectNoteLabel')}
            </Label>
            <span className="text-xs tabular-nums text-muted-foreground">
              {rejectionNote.length}/{PROJECT_TIME_REJECTION_NOTE_MAX}
            </span>
          </div>
          <Textarea
            id={`${idPrefix}-reject-note`}
            rows={2}
            maxLength={PROJECT_TIME_REJECTION_NOTE_MAX}
            value={rejectionNote}
            placeholder={t('rejectNotePlaceholder')}
            aria-invalid={rejectionNoteError || undefined}
            onChange={(e) => {
              setRejectionNote(e.target.value);
              batchApproveIdemRef.current.rotate();
              if (rejectionNoteError) setRejectionNoteError(false);
            }}
            className="text-xs"
            data-testid="timesheet-reject-note-input"
          />
          {rejectionNoteError && <ErrorText>{t('rejectNoteRequired')}</ErrorText>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setRejectOpen(false);
                setRejectionNote('');
                setRejectionNoteError(false);
              }}
            >
              {tTime('cancelBtn')}
            </Button>
            <Button
              type="submit"
              variant="destructive"
              className="min-h-11"
              loading={batchApproveMutation.isPending}
              disabled={batchApproveMutation.isPending}
              data-testid="timesheet-confirm-reject-btn"
            >
              {t('confirmRejectBtn')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
