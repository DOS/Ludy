// SPDX-License-Identifier: AGPL-3.0-only
// Inline post-meeting Action Inbox controls mounted per OpenActionCard (#12887):
// - 1-click Complete / Reopen with optimistic status flip and inline Undo (`tasks.setStatus`)
// - Compact inline Due Date / Assignee Quick Edit popover (`tasks.update`)
// - 1-click Push to Projects with linked-project badge and human-confirmed popover (`projects.addTask`)
// - 1-click Push to CRM Follow-Up with human-confirmed dialog (`crm.activities.create`)
// Fail-closed for `viewer` role and `taskHidden === true`; 100% functional with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  ITEM_TITLE_MAX,
  type OpenActionItemRow,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildCrmActivityCreatePayload,
  buildCrmFollowUpDefaults,
  buildCrmFollowUpSummary,
  buildProjectAddTaskPayload,
  buildTaskQuickUpdatePayload,
  findDefaultLinkedCrmTargets,
  findDefaultLinkedProjectId,
  getActionInboxCopy,
  normalizeIsoCalendarDay,
  normalizeUuid,
  type CrmFollowUpKind,
} from '../lib/meeting-action-inbox.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export type ActionInboxTaskOpenStatus = 'todo' | 'in_progress' | 'waiting' | 'in_review';
type ActionInboxTaskStatus = ActionInboxTaskOpenStatus | 'done';

export interface CompletedActionUndoOffer {
  itemId: string;
  taskId: string;
  title: string;
  previousStatus: ActionInboxTaskOpenStatus;
}

export interface MeetingActionInboxDispatchProps {
  slug: string;
  row: OpenActionItemRow;
  canWrite: boolean;
  projectsInstalled: boolean;
  crmInstalled: boolean;
  linkedProject: { id: string; name: string } | null;
  disabled?: boolean | undefined;
  statusResetVersion?: number | undefined;
  onCompletedUndoOffer?: ((offer: CompletedActionUndoOffer) => void) | undefined;
  onStatusReverted?: ((itemId: string) => void) | undefined;
}

const SEAT_KEEP = '__keep__';
const SEAT_UNASSIGNED = '__unassigned__';

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = (len: number) =>
    Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(3)}-${hex(12)}`;
}

function asOpenStatus(status: OpenActionItemRow['taskStatus']): ActionInboxTaskOpenStatus {
  if (status === 'in_progress' || status === 'waiting' || status === 'in_review') {
    return status;
  }
  return 'todo';
}

function invalidateTaskAndMeetingQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.openItems.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.prep.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key() });
}

export function MeetingActionInboxDispatch({
  slug,
  row,
  canWrite,
  projectsInstalled,
  crmInstalled,
  linkedProject,
  disabled = false,
  statusResetVersion = 0,
  onCompletedUndoOffer,
  onStatusReverted,
}: MeetingActionInboxDispatchProps) {
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const copy = getActionInboxCopy(locale);
  const idPrefix = useId();

  // Scope tracking resets all org-scoped and row-scoped local UI state synchronously on org or item switch.
  const [trackedScope, setTrackedScope] = useState({ slug, itemId: row.id });
  const [trackedStatusReset, setTrackedStatusReset] = useState(statusResetVersion);

  // 1-click Complete / Reopen + inline Undo state.
  const [optimisticStatus, setOptimisticStatus] = useState<ActionInboxTaskStatus | null>(null);
  const [undoPreviousStatus, setUndoPreviousStatus] = useState<ActionInboxTaskOpenStatus | null>(null);
  const [statusError, setStatusError] = useState<unknown>(null);

  // Inline Due Date / Assignee Quick Edit popover state (zero-portal inline flow so overflow-hidden cards never clip).
  const [editOpen, setEditOpen] = useState(false);
  const [editDue, setEditDue] = useState(() => normalizeIsoCalendarDay(row.whenDate) ?? '');
  const [editSeat, setEditSeat] = useState<string>(SEAT_KEEP);
  const [editError, setEditError] = useState<unknown>(null);

  // 1-click Push to Projects popover state.
  const [projectOpen, setProjectOpen] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState(() => findDefaultLinkedProjectId(row));
  const [selectedSeatId, setSelectedSeatId] = useState(() =>
    (row.positions?.length ?? 0) === 1 ? normalizeUuid(row.positions?.[0]?.id) : '',
  );
  const [pushTitle, setPushTitle] = useState(() => row.title);
  const [acceptedTaskId, setAcceptedTaskId] = useState('');
  const [attachedProject, setAttachedProject] = useState<{ id: string; name: string } | null>(null);
  const [pendingProjectBadgeFocus, setPendingProjectBadgeFocus] = useState(false);
  const [projectError, setProjectError] = useState<unknown>(null);

  // 1-click Push to CRM Follow-Up dialog state.
  const [crmOpen, setCrmOpen] = useState(false);
  const [crmSearch, setCrmSearch] = useState('');
  const [crmPartyId, setCrmPartyId] = useState('');
  const [crmPartyName, setCrmPartyName] = useState('');
  const [crmKind, setCrmKind] = useState<CrmFollowUpKind>('call');
  const [crmTitle, setCrmTitle] = useState('');
  const [crmNextStep, setCrmNextStep] = useState('');
  const [crmDueOn, setCrmDueOn] = useState('');
  const [crmCreateTask, setCrmCreateTask] = useState(false);
  const [crmSaved, setCrmSaved] = useState(false);
  const [crmError, setCrmError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeSlugRef = useRef(slug);
  const activeItemIdRef = useRef(row.id);
  const acceptedTaskRef = useRef<{ slug: string; itemId: string; taskId: string } | null>(null);
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const editPopoverRef = useRef<HTMLDivElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const projectPopoverRef = useRef<HTMLDivElement>(null);
  const projectBadgeRef = useRef<HTMLSpanElement>(null);

  if (trackedScope.slug !== slug || trackedScope.itemId !== row.id) {
    setTrackedScope({ slug, itemId: row.id });
    setTrackedStatusReset(statusResetVersion);
    setOptimisticStatus(null);
    setUndoPreviousStatus(null);
    setStatusError(null);
    setEditOpen(false);
    setEditDue(normalizeIsoCalendarDay(row.whenDate) ?? '');
    setEditSeat(SEAT_KEEP);
    setEditError(null);
    setProjectOpen(false);
    setSelectedProjectId(findDefaultLinkedProjectId(row));
    setSelectedSeatId((row.positions?.length ?? 0) === 1 ? normalizeUuid(row.positions?.[0]?.id) : '');
    setPushTitle(row.title);
    setAcceptedTaskId('');
    setAttachedProject(null);
    setPendingProjectBadgeFocus(false);
    setProjectError(null);
    setCrmOpen(false);
    setCrmSearch('');
    setCrmPartyId('');
    setCrmPartyName('');
    setCrmKind('call');
    setCrmTitle('');
    setCrmNextStep('');
    setCrmDueOn('');
    setCrmCreateTask(false);
    setCrmSaved(false);
    setCrmError(null);
  } else if (trackedStatusReset !== statusResetVersion) {
    setTrackedStatusReset(statusResetVersion);
    setOptimisticStatus(null);
    setUndoPreviousStatus(null);
    setStatusError(null);
  }

  useEffect(() => {
    activeSlugRef.current = slug;
    activeItemIdRef.current = row.id;
    acceptedTaskRef.current = null;
  }, [slug, row.id]);

  useEffect(() => {
    if (!pendingProjectBadgeFocus || attachedProject === null) return;
    setPendingProjectBadgeFocus(false);
    projectBadgeRef.current?.focus();
  }, [pendingProjectBadgeFocus, attachedProject]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isAllowed = canWrite && row.taskHidden !== true;
  const effectiveTaskId = normalizeUuid(row.taskId) || normalizeUuid(acceptedTaskId);
  const hasReadableTask = (row.assigned || effectiveTaskId !== '') && row.taskHidden !== true && effectiveTaskId !== '';
  const currentStatus: ActionInboxTaskStatus = optimisticStatus ?? asOpenStatus(row.taskStatus);
  const isDone = currentStatus === 'done';
  const effectiveLinkedProject = attachedProject ?? linkedProject;
  const linkedCrmTargets = useMemo(() => findDefaultLinkedCrmTargets(row), [row]);
  const singleRowSeat = (row.positions?.length ?? 0) === 1 ? row.positions?.[0] : undefined;

  const needsChartSeats =
    isAllowed && (editOpen || (projectOpen && !hasReadableTask && singleRowSeat === undefined));
  const chartQuery = useQuery({
    ...orpc.chart.get.queryOptions(),
    enabled: needsChartSeats,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const activeChartSeats = useMemo(() => {
    const raw = chartQuery.data?.positions;
    if (!Array.isArray(raw)) return [];
    return raw.filter((p) => p && typeof p.id === 'string' && p.status !== 'archived');
  }, [chartQuery.data?.positions]);

  const projectSeatOptions = useMemo(() => {
    const offered = Array.isArray(row.positions) ? row.positions : [];
    const seen = new Set<string>();
    const out: Array<{ id: string; title: string }> = [];
    for (const p of offered) {
      const id = normalizeUuid(p.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, title: p.title });
    }
    for (const p of activeChartSeats) {
      const id = normalizeUuid(p.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, title: p.title });
    }
    return out;
  }, [row.positions, activeChartSeats]);

  const projectsListQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'], limit: 100 } }),
    enabled: isAllowed && projectsInstalled && projectOpen && effectiveLinkedProject === null,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const projectOptions = useMemo(() => {
    const raw = projectsListQuery.data?.projects;
    const out: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    if (Array.isArray(raw)) {
      for (const proj of raw) {
        if (!proj || typeof proj !== 'object') continue;
        const id = normalizeUuid(proj.id);
        if (id === '' || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, name: typeof proj.name === 'string' && proj.name.trim() !== '' ? proj.name.trim() : id.slice(0, 8) });
      }
    }
    return out;
  }, [projectsListQuery.data?.projects]);

  const resolvedProjectId = useMemo(() => {
    if (selectedProjectId !== '' && projectOptions.some((p) => p.id === selectedProjectId)) {
      return selectedProjectId;
    }
    const defaultLinked = findDefaultLinkedProjectId(row);
    if (defaultLinked !== '' && projectOptions.some((p) => p.id === defaultLinked)) {
      return defaultLinked;
    }
    return projectOptions.length === 1 ? (projectOptions[0]?.id ?? '') : '';
  }, [selectedProjectId, projectOptions, row]);

  const resolvedProjectSeatId = useMemo(() => {
    if (selectedSeatId !== '' && projectSeatOptions.some((p) => p.id === selectedSeatId)) {
      return selectedSeatId;
    }
    return projectSeatOptions.length === 1 ? (projectSeatOptions[0]?.id ?? '') : selectedSeatId;
  }, [selectedSeatId, projectSeatOptions]);

  const linkedDealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({
      input: { dealId: linkedCrmTargets.dealId ?? '00000000-0000-4000-8000-000000000000' },
    }),
    enabled: isAllowed && crmInstalled && crmOpen && linkedCrmTargets.dealId !== null,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const cleanCrmSearch = Array.from(crmSearch.trim()).slice(0, 100).join('');
  const partySearchQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({ input: { q: cleanCrmSearch, limit: 8 } }),
    enabled: isAllowed && crmInstalled && crmOpen && cleanCrmSearch.length >= 1,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const dealResolvedParty = useMemo(() => {
    const data = linkedDealQuery.data;
    if (!data || typeof data !== 'object') return null;
    const id = normalizeUuid((data as { partyId?: unknown }).partyId as string | undefined);
    if (id === '') return null;
    const rawName = (data as { partyName?: unknown }).partyName;
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : id.slice(0, 8);
    return { id, name };
  }, [linkedDealQuery.data]);

  const effectiveCrmPartyId = crmPartyId !== '' ? crmPartyId : (dealResolvedParty?.id ?? linkedCrmTargets.partyId);

  const crmPartyOptions = useMemo(() => {
    const out: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    const add = (idRaw: string | null | undefined, nameRaw: string | null | undefined) => {
      const id = normalizeUuid(idRaw);
      if (id === '' || seen.has(id)) return;
      seen.add(id);
      const name = typeof nameRaw === 'string' && nameRaw.trim() !== '' ? nameRaw.trim() : id.slice(0, 8);
      out.push({ id, name });
    };
    if (linkedCrmTargets.partyId !== '') {
      add(linkedCrmTargets.partyId, linkedCrmTargets.partyName);
    }
    if (dealResolvedParty !== null) {
      add(dealResolvedParty.id, dealResolvedParty.name);
    }
    if (crmPartyId !== '') {
      add(crmPartyId, crmPartyName);
    }
    const found = partySearchQuery.data;
    if (Array.isArray(found)) {
      for (const party of found) {
        if (!party || typeof party !== 'object') continue;
        add(party.id, party.name);
      }
    }
    return out;
  }, [linkedCrmTargets.partyId, linkedCrmTargets.partyName, dealResolvedParty, crmPartyId, crmPartyName, partySearchQuery.data]);

  // Only pass dealId once the deal's real party is verified and matches the selected customer (prevents 422 ACTIVITY_DEAL_PARTY_MISMATCH).
  const crmDealChecking =
    crmOpen && crmInstalled && linkedCrmTargets.dealId !== null && linkedDealQuery.isPending;

  const effectiveCrmDealId = useMemo(() => {
    if (linkedCrmTargets.dealId === null || effectiveCrmPartyId === '') return null;
    if (dealResolvedParty === null) return null;
    return dealResolvedParty.id === effectiveCrmPartyId ? linkedCrmTargets.dealId : null;
  }, [linkedCrmTargets.dealId, dealResolvedParty, effectiveCrmPartyId]);

  // Escape & outside-click dismissal for the inline popovers (with focus return to trigger).
  useEffect(() => {
    if (!editOpen && !projectOpen) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (editOpen) {
        setEditOpen(false);
        editTriggerRef.current?.focus();
      } else if (projectOpen) {
        setProjectOpen(false);
        projectTriggerRef.current?.focus();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (editOpen) {
        const inside =
          Boolean(editPopoverRef.current?.contains?.(target)) ||
          Boolean(editTriggerRef.current?.contains?.(target));
        if (!inside) setEditOpen(false);
      }
      if (projectOpen) {
        const inside =
          Boolean(projectPopoverRef.current?.contains?.(target)) ||
          Boolean(projectTriggerRef.current?.contains?.(target));
        if (!inside) setProjectOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [editOpen, projectOpen]);

  const setStatusMutation = useMutation({
    mutationFn: async (vars: {
      taskId: string;
      nextStatus: ActionInboxTaskStatus;
      previousStatus: ActionInboxTaskStatus;
      previousUndo: ActionInboxTaskOpenStatus | null;
      mode: 'complete' | 'reopen' | 'undo';
      reqSlug: string;
      reqItemId: string;
    }) =>
      orpc.tasks.setStatus.call({
        id: vars.taskId,
        status: vars.nextStatus,
        idempotencyKey: makeIdempotencyKey(),
      }),
    onMutate: (vars) => {
      setStatusError(null);
      setOptimisticStatus(vars.nextStatus);
      if (vars.mode === 'complete') {
        setUndoPreviousStatus(vars.previousStatus === 'done' ? 'todo' : vars.previousStatus);
      } else {
        setUndoPreviousStatus(null);
      }
    },
    onSuccess: (_res, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      invalidateTaskAndMeetingQueries();
      if (vars.mode === 'complete') {
        const prevOpen: ActionInboxTaskOpenStatus =
          vars.previousStatus === 'done' ? 'todo' : vars.previousStatus;
        onCompletedUndoOffer?.({
          itemId: vars.reqItemId,
          taskId: vars.taskId,
          title: row.title,
          previousStatus: prevOpen,
        });
        toast(copy.completedToast, 'success');
      } else if (vars.mode === 'undo') {
        if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
          setOptimisticStatus(null);
          setUndoPreviousStatus(null);
        }
        onStatusReverted?.(vars.reqItemId);
        toast(copy.undoneToast, 'success');
      } else {
        if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
          setOptimisticStatus(vars.nextStatus === asOpenStatus(row.taskStatus) ? null : vars.nextStatus);
          setUndoPreviousStatus(null);
        }
        onStatusReverted?.(vars.reqItemId);
        toast(copy.reopenedToast, 'success');
      }
    },
    onError: (err, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setOptimisticStatus(vars.previousStatus === asOpenStatus(row.taskStatus) ? null : vars.previousStatus);
        setUndoPreviousStatus(vars.previousUndo);
        setStatusError(err);
      }
      toast(errorMessage(err), 'error');
    },
  });

  const quickEditMutation = useMutation({
    mutationFn: async (vars: {
      payload: NonNullable<ReturnType<typeof buildTaskQuickUpdatePayload>>;
      reqSlug: string;
      reqItemId: string;
    }) => orpc.tasks.update.call(vars.payload),
    onMutate: () => {
      setEditError(null);
    },
    onSuccess: (_res, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      invalidateTaskAndMeetingQueries();
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setEditOpen(false);
        editTriggerRef.current?.focus();
      }
      toast(copy.quickEditSavedToast, 'success');
    },
    onError: (err, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setEditError(err);
      }
      toast(errorMessage(err), 'error');
    },
  });

  const pushProjectMutation = useMutation({
    mutationFn: async (vars: {
      projectId: string;
      projectName: string;
      existingTaskId: string;
      seatId: string;
      title: string;
      reqSlug: string;
      reqItemId: string;
    }) => {
      const scopedAcceptedTaskId =
        acceptedTaskRef.current !== null &&
        acceptedTaskRef.current.slug === vars.reqSlug &&
        acceptedTaskRef.current.itemId === vars.reqItemId
          ? acceptedTaskRef.current.taskId
          : '';
      let taskId = normalizeUuid(vars.existingTaskId) || normalizeUuid(scopedAcceptedTaskId);
      if (taskId === '') {
        const cleanTitle = vars.title.trim();
        const accepted = await orpc.meetings.actionItems.accept.call({
          itemId: vars.reqItemId,
          confirmed: true,
          title: cleanTitle,
          due: normalizeIsoCalendarDay(row.whenDate),
          positionId: vars.seatId,
          ...(row.updatedAt === undefined ? {} : { basedOn: row.updatedAt }),
        });
        taskId = normalizeUuid(accepted.taskId);
        if (taskId === '') {
          throw new Error('TASK_ID_MISSING');
        }
        if (activeSlugRef.current === vars.reqSlug && activeItemIdRef.current === vars.reqItemId) {
          acceptedTaskRef.current = { slug: vars.reqSlug, itemId: vars.reqItemId, taskId };
          if (mountedRef.current) setAcceptedTaskId(taskId);
        }
      }
      const payload = buildProjectAddTaskPayload({
        projectId: vars.projectId,
        taskId,
        idempotencyKey: makeIdempotencyKey(),
      });
      if (payload === null) {
        throw new Error('INVALID_PROJECT_TASK_PAYLOAD');
      }
      await orpc.projects.addTask.call(payload);
      return { projectId: payload.projectId, projectName: vars.projectName, taskId };
    },
    onMutate: () => {
      setProjectError(null);
    },
    onSuccess: (res, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      void queryClient.invalidateQueries({ queryKey: orpc.projects.taskProjects.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.get.key({ input: { id: res.projectId } }) });
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setAttachedProject({ id: res.projectId, name: res.projectName });
        setPendingProjectBadgeFocus(true);
        setProjectOpen(false);
      }
      toast(copy.pushProjectSuccessToast, 'success');
    },
    onError: (err, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setProjectError(err);
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (data, _err, vars) => {
      // Invalidate openList/tasks only after addTask settles (never mid-flight), so unassigned filters
      // cannot unmount the card before addTask completes and partial-failure accepts still refresh cleanly.
      if (activeSlugRef.current !== vars.reqSlug) return;
      const acceptedForItem =
        acceptedTaskRef.current !== null &&
        acceptedTaskRef.current.slug === vars.reqSlug &&
        acceptedTaskRef.current.itemId === vars.reqItemId;
      if (data !== undefined || acceptedForItem) {
        invalidateTaskAndMeetingQueries();
      }
    },
  });

  const pushCrmMutation = useMutation({
    mutationFn: async (vars: {
      payload: NonNullable<ReturnType<typeof buildCrmActivityCreatePayload>>;
      reqSlug: string;
      reqItemId: string;
    }) => orpc.crm.activities.create.call(vars.payload),
    onMutate: () => {
      setCrmError(null);
    },
    onSuccess: (_res, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      void queryClient.invalidateQueries({
        queryKey: orpc.crm.activities.byParty.key({ input: { partyId: vars.payload.partyId } }),
      });
      void queryClient.invalidateQueries({ queryKey: orpc.parties.timeline.key() });
      if (vars.payload.dealId) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
        void queryClient.invalidateQueries({
          queryKey: orpc.crm.deals.get.key({ input: { dealId: vars.payload.dealId } }),
        });
      }
      if (vars.payload.createNextStepTask) {
        void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setCrmSaved(true);
        setCrmOpen(false);
      }
      toast(copy.pushCrmSuccessToast, 'success');
    },
    onError: (err, vars) => {
      if (activeSlugRef.current !== vars.reqSlug) return;
      const message = errorMessage(err);
      if (mountedRef.current && activeItemIdRef.current === vars.reqItemId) {
        setCrmError(message);
      }
      toast(message, 'error');
    },
  });

  // Strict viewer and RLS-hidden fail-closed guard.
  if (!isAllowed) return null;

  // Hide entire toolbar when no dispatch action applies (e.g., unaccepted item with both Projects and CRM off).
  if (!hasReadableTask && !projectsInstalled && !crmInstalled) return null;

  const busy =
    disabled ||
    setStatusMutation.isPending ||
    quickEditMutation.isPending ||
    pushProjectMutation.isPending ||
    pushCrmMutation.isPending;

  const initialDueDay = normalizeIsoCalendarDay(row.whenDate) ?? '';
  const dueChanged = editDue !== initialDueDay;
  const seatChanged = editSeat !== SEAT_KEEP;
  const editPopoverId = `${idPrefix}-quick-edit-popover`;
  const editDueId = `${idPrefix}-quick-edit-due`;
  const editSeatId = `${idPrefix}-quick-edit-seat`;
  const projectPopoverId = `${idPrefix}-push-project-popover`;
  const projectSelectId = `${idPrefix}-push-project-select`;
  const projectSeatId = `${idPrefix}-push-project-seat`;
  const projectTitleId = `${idPrefix}-push-project-title`;
  const isFlaggedUnassigned = !hasReadableTask && row.flags.length > 0;
  const effectivePushTitle = isFlaggedUnassigned ? pushTitle.trim() : row.title.trim();
  const crmSearchId = `${idPrefix}-crm-search`;
  const crmPartySelectId = `${idPrefix}-crm-party`;
  const crmKindId = `${idPrefix}-crm-kind`;
  const crmTitleId = `${idPrefix}-crm-title`;
  const crmNextStepId = `${idPrefix}-crm-next-step`;
  const crmDueId = `${idPrefix}-crm-due`;
  const crmCreateTaskId = `${idPrefix}-crm-create-task`;

  const handleCompleteToggle = () => {
    if (!hasReadableTask || setStatusMutation.isPending || disabled) return;
    const nextStatus: ActionInboxTaskStatus = isDone ? 'todo' : 'done';
    setStatusMutation.mutate({
      taskId: effectiveTaskId,
      nextStatus,
      previousStatus: currentStatus,
      previousUndo: undoPreviousStatus,
      mode: isDone ? 'reopen' : 'complete',
      reqSlug: slug,
      reqItemId: row.id,
    });
  };

  const handleUndoComplete = () => {
    if (!hasReadableTask || undoPreviousStatus === null || setStatusMutation.isPending || disabled) return;
    setStatusMutation.mutate({
      taskId: effectiveTaskId,
      nextStatus: undoPreviousStatus,
      previousStatus: currentStatus,
      previousUndo: undoPreviousStatus,
      mode: 'undo',
      reqSlug: slug,
      reqItemId: row.id,
    });
  };

  const handleOpenQuickEdit = () => {
    setProjectOpen(false);
    setEditError(null);
    if (!editOpen) {
      setEditDue(initialDueDay);
      setEditSeat(SEAT_KEEP);
    }
    setEditOpen((open) => !open);
  };

  const handleQuickEditSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!hasReadableTask || quickEditMutation.isPending || disabled) return;
    if (hasInvalidDate(event.currentTarget)) return;
    if (!dueChanged && !seatChanged) return;
    const payload = buildTaskQuickUpdatePayload({
      taskId: effectiveTaskId,
      includeDue: dueChanged,
      dueOn: editDue === '' ? null : editDue,
      includeAssignee: seatChanged,
      assigneePositionId: editSeat === SEAT_UNASSIGNED ? null : editSeat,
      idempotencyKey: makeIdempotencyKey(),
    });
    if (payload === null) return;
    quickEditMutation.mutate({
      payload,
      reqSlug: slug,
      reqItemId: row.id,
    });
  };

  const handleOpenPushProject = () => {
    setEditOpen(false);
    setProjectError(null);
    if (!projectOpen) {
      setSelectedProjectId(findDefaultLinkedProjectId(row));
      setSelectedSeatId(singleRowSeat ? normalizeUuid(singleRowSeat.id) : '');
      setPushTitle(row.title);
    }
    setProjectOpen((open) => !open);
  };

  const handlePushProjectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pushProjectMutation.isPending || disabled) return;
    const projectId = normalizeUuid(resolvedProjectId);
    if (projectId === '') return;
    const seatId = hasReadableTask ? '' : normalizeUuid(resolvedProjectSeatId);
    if (!hasReadableTask && (seatId === '' || effectivePushTitle === '')) return;
    const chosen = projectOptions.find((p) => p.id === projectId);
    pushProjectMutation.mutate({
      projectId,
      projectName: chosen?.name ?? copy.projectLinkedFallback,
      existingTaskId: effectiveTaskId,
      seatId,
      title: effectivePushTitle,
      reqSlug: slug,
      reqItemId: row.id,
    });
  };

  const handleOpenCrmDialog = () => {
    setEditOpen(false);
    setProjectOpen(false);
    const defaults = buildCrmFollowUpDefaults(row, locale);
    setCrmSearch('');
    setCrmPartyId(defaults.partyId);
    setCrmPartyName(defaults.partyName);
    setCrmKind(defaults.kind);
    setCrmTitle(defaults.title);
    setCrmNextStep(defaults.nextStepText);
    setCrmDueOn(defaults.nextStepDueOn);
    setCrmCreateTask(defaults.createNextStepTask);
    setCrmError(null);
    setCrmOpen(true);
  };

  const handleCrmSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pushCrmMutation.isPending || crmDealChecking || disabled) return;
    if (hasInvalidDate(event.currentTarget)) return;
    if (effectiveCrmPartyId === '') {
      setCrmError(copy.pushCrmPartyRequired);
      return;
    }
    if (crmTitle.trim() === '') {
      setCrmError(copy.pushCrmTitleRequired);
      return;
    }
    const payload = buildCrmActivityCreatePayload({
      partyId: effectiveCrmPartyId,
      dealId: effectiveCrmDealId,
      kind: crmKind,
      title: crmTitle,
      summary: buildCrmFollowUpSummary(row.meetingTitle, crmTitle, locale),
      nextStepText: crmNextStep,
      nextStepDueOn: crmDueOn || null,
      createNextStepTask: crmCreateTask && crmNextStep.trim() !== '',
    });
    if (payload === null) {
      setCrmError(copy.pushCrmTitleRequired);
      return;
    }
    pushCrmMutation.mutate({
      payload,
      reqSlug: slug,
      reqItemId: row.id,
    });
  };

  const canConfirmPushProject =
    !projectsListQuery.isPending &&
    normalizeUuid(resolvedProjectId) !== '' &&
    (hasReadableTask || (normalizeUuid(resolvedProjectSeatId) !== '' && effectivePushTitle !== ''));

  return (
    <div className="space-y-2 pt-1" data-testid="inbox-dispatch-bar" data-item-id={row.id}>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        {hasReadableTask && (
          <>
            <Button
              type="button"
              size="sm"
              variant={isDone ? 'secondary' : 'outline'}
              className={PHONE_TARGET}
              loading={setStatusMutation.isPending}
              disabled={busy}
              onClick={handleCompleteToggle}
              data-testid="inbox-complete-toggle"
            >
              {isDone ? copy.reopenButton : copy.completeButton}
            </Button>
            {isDone && (
              <Badge variant="secondary" data-testid="inbox-completed-badge">
                {copy.completedBadge}
              </Badge>
            )}
            {isDone && undoPreviousStatus !== null && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                disabled={busy}
                onClick={handleUndoComplete}
                data-testid="inbox-complete-undo"
              >
                {copy.undoButton}
              </Button>
            )}
            <Button
              ref={editTriggerRef}
              type="button"
              size="sm"
              variant={editOpen ? 'secondary' : 'ghost'}
              className={PHONE_TARGET}
              aria-expanded={editOpen}
              aria-controls={editOpen ? editPopoverId : undefined}
              disabled={busy}
              onClick={handleOpenQuickEdit}
              data-testid="inbox-quick-edit-toggle"
            >
              {copy.quickEditButton}
            </Button>
          </>
        )}

        {projectsInstalled && (
          effectiveLinkedProject !== null ? (
            <span
              ref={projectBadgeRef}
              tabIndex={-1}
              className="inline-flex max-w-full focus:outline-none"
            >
              <Badge
                variant="outline"
                className="h-auto max-w-full whitespace-normal break-words py-0.5"
                data-testid="inbox-project-linked-badge"
              >
                {effectiveLinkedProject.name !== ''
                  ? `${copy.projectLinkedPrefix}: ${effectiveLinkedProject.name}`
                  : copy.projectLinkedFallback}
              </Badge>
            </span>
          ) : (
            <Button
              ref={projectTriggerRef}
              type="button"
              size="sm"
              variant={projectOpen ? 'secondary' : 'outline'}
              className={PHONE_TARGET}
              aria-expanded={projectOpen}
              aria-controls={projectOpen ? projectPopoverId : undefined}
              disabled={busy}
              onClick={handleOpenPushProject}
              data-testid="inbox-push-project-toggle"
            >
              {copy.pushProjectButton}
            </Button>
          )
        )}

        {crmInstalled && (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={busy}
              onClick={handleOpenCrmDialog}
              data-testid="inbox-push-crm-toggle"
            >
              {copy.pushCrmButton}
            </Button>
            {crmSaved && (
              <Badge variant="secondary" data-testid="inbox-crm-saved-badge">
                {copy.pushCrmSavedBadge}
              </Badge>
            )}
          </>
        )}
      </div>

      {statusError !== null && (
        <div data-testid="inbox-status-error">
          <ErrorText>{errorMessage(statusError)}</ErrorText>
        </div>
      )}

      {editOpen && hasReadableTask && (
        <div
          ref={editPopoverRef}
          id={editPopoverId}
          role="region"
          aria-label={copy.quickEditTitle}
          className="min-w-0 max-w-md rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-sm"
          data-testid="inbox-quick-edit-popover"
        >
          <form onSubmit={handleQuickEditSubmit} className="min-w-0 space-y-3">
            <p className="text-xs font-semibold text-foreground">{copy.quickEditTitle}</p>

            <div className="min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={editDueId}>{copy.quickEditDueLabel}</Label>
                {editDue !== '' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={`h-7 px-2 text-xs ${PHONE_TARGET}`}
                    onClick={() => setEditDue('')}
                    data-testid="inbox-quick-edit-clear-due"
                  >
                    {copy.quickEditClearDue}
                  </Button>
                )}
              </div>
              <DateInput
                id={editDueId}
                value={editDue}
                onChange={setEditDue}
                className="w-full"
                inputClassName="max-md:min-h-11"
                data-testid="inbox-quick-edit-due"
              />
            </div>

            <div className="min-w-0 space-y-1">
              <Label htmlFor={editSeatId}>{copy.quickEditSeatLabel}</Label>
              <NativeSelect
                id={editSeatId}
                value={editSeat}
                onChange={(e) => setEditSeat(e.target.value)}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="inbox-quick-edit-seat"
              >
                <NativeSelectOption value={SEAT_KEEP}>{copy.quickEditKeepSeat}</NativeSelectOption>
                <NativeSelectOption value={SEAT_UNASSIGNED}>{copy.quickEditUnassignSeat}</NativeSelectOption>
                {activeChartSeats.map((seat) => (
                  <NativeSelectOption key={seat.id} value={seat.id}>
                    {seat.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {chartQuery.error && <ErrorText>{errorMessage(chartQuery.error)}</ErrorText>}
            {editError !== null && (
              <div data-testid="inbox-quick-edit-error">
                <ErrorText>{errorMessage(editError)}</ErrorText>
              </div>
            )}

            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={quickEditMutation.isPending}
                disabled={(!dueChanged && !seatChanged) || quickEditMutation.isPending}
                data-testid="inbox-quick-edit-save"
              >
                {copy.quickEditSave}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                disabled={quickEditMutation.isPending}
                onClick={() => {
                  setEditOpen(false);
                  editTriggerRef.current?.focus();
                }}
                data-testid="inbox-quick-edit-cancel"
              >
                {copy.quickEditCancel}
              </Button>
            </div>
          </form>
        </div>
      )}

      {projectOpen && projectsInstalled && effectiveLinkedProject === null && (
        <div
          ref={projectPopoverRef}
          id={projectPopoverId}
          role="region"
          aria-label={copy.pushProjectTitle}
          className="min-w-0 max-w-md rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-sm"
          data-testid="inbox-push-project-popover"
        >
          <form onSubmit={handlePushProjectSubmit} className="min-w-0 space-y-3">
            <p className="text-xs font-semibold text-foreground">{copy.pushProjectTitle}</p>
            {!hasReadableTask && (
              <p className="text-xs text-muted-foreground" data-testid="inbox-push-project-unassigned-hint">
                {isFlaggedUnassigned ? copy.pushProjectHintFlagged : copy.pushProjectHintUnassigned}
              </p>
            )}

            {isFlaggedUnassigned && (
              <div className="min-w-0 space-y-1">
                <Label htmlFor={projectTitleId}>{copy.pushProjectTitleLabel}</Label>
                <Input
                  id={projectTitleId}
                  value={pushTitle}
                  maxLength={ITEM_TITLE_MAX}
                  onChange={(e) => setPushTitle(e.target.value)}
                  className="min-w-0 w-full max-md:min-h-11"
                  data-testid="inbox-push-project-title"
                />
              </div>
            )}

            <div className="min-w-0 space-y-1">
              <Label htmlFor={projectSelectId}>{copy.pushProjectSelectLabel}</Label>
              <NativeSelect
                id={projectSelectId}
                value={resolvedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="inbox-push-project-select"
              >
                <NativeSelectOption value="">{copy.pushProjectPickPlaceholder}</NativeSelectOption>
                {projectOptions.map((project) => (
                  <NativeSelectOption key={project.id} value={project.id}>
                    {project.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {!projectsListQuery.isLoading && projectOptions.length === 0 && (
                <p className="text-xs text-muted-foreground" data-testid="inbox-push-project-empty">
                  {copy.pushProjectEmpty}
                </p>
              )}
            </div>

            {!hasReadableTask && (
              <div className="min-w-0 space-y-1">
                <Label htmlFor={projectSeatId}>{copy.pushProjectSeatLabel}</Label>
                <NativeSelect
                  id={projectSeatId}
                  value={resolvedProjectSeatId}
                  onChange={(e) => setSelectedSeatId(e.target.value)}
                  className="w-full [&_select]:max-md:min-h-11"
                  data-testid="inbox-push-project-seat"
                >
                  <NativeSelectOption value="">{copy.pushProjectSeatPlaceholder}</NativeSelectOption>
                  {projectSeatOptions.map((seat) => (
                    <NativeSelectOption key={seat.id} value={seat.id}>
                      {seat.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            {projectsListQuery.error && <ErrorText>{errorMessage(projectsListQuery.error)}</ErrorText>}
            {projectError !== null && (
              <div data-testid="inbox-push-project-error">
                <ErrorText>{errorMessage(projectError)}</ErrorText>
              </div>
            )}

            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={pushProjectMutation.isPending}
                disabled={!canConfirmPushProject || pushProjectMutation.isPending}
                data-testid="inbox-push-project-confirm"
              >
                {copy.pushProjectConfirm}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                disabled={pushProjectMutation.isPending}
                onClick={() => {
                  setProjectOpen(false);
                  projectTriggerRef.current?.focus();
                }}
                data-testid="inbox-push-project-cancel"
              >
                {copy.pushProjectCancel}
              </Button>
            </div>
          </form>
        </div>
      )}

      {crmInstalled && (
        <Dialog
          open={crmOpen}
          onOpenChange={(nextOpen) => {
            if (!pushCrmMutation.isPending) setCrmOpen(nextOpen);
          }}
        >
          <DialogContent
            closeLabel={copy.closeLabel}
            className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
            data-testid="inbox-crm-dialog"
          >
            <DialogHeader>
              <DialogTitle>{copy.pushCrmDialogTitle}</DialogTitle>
              <DialogDescription>{copy.pushCrmDialogDescription}</DialogDescription>
            </DialogHeader>

            <form onSubmit={handleCrmSubmit} className="min-w-0 space-y-3" data-testid="inbox-crm-form">
              <div className="min-w-0 space-y-1">
                <Label htmlFor={crmSearchId}>{copy.pushCrmSearchLabel}</Label>
                <Input
                  id={crmSearchId}
                  type="search"
                  maxLength={100}
                  value={crmSearch}
                  placeholder={copy.pushCrmSearchPlaceholder}
                  onChange={(e) => setCrmSearch(e.target.value)}
                  className="min-w-0 w-full max-md:min-h-11"
                  data-testid="inbox-crm-search-input"
                />
              </div>

              <div className="min-w-0 space-y-1">
                <Label htmlFor={crmPartySelectId}>{copy.pushCrmPartyLabel}</Label>
                <NativeSelect
                  id={crmPartySelectId}
                  value={effectiveCrmPartyId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    const chosen = crmPartyOptions.find((p) => p.id === nextId);
                    setCrmPartyId(nextId);
                    setCrmPartyName(chosen?.name ?? '');
                    setCrmError(null);
                  }}
                  className="w-full [&_select]:max-md:min-h-11"
                  data-testid="inbox-crm-party-select"
                >
                  <NativeSelectOption value="">{copy.pushCrmPartyPlaceholder}</NativeSelectOption>
                  {crmPartyOptions.map((party) => (
                    <NativeSelectOption key={party.id} value={party.id}>
                      {party.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {effectiveCrmDealId !== null && linkedCrmTargets.dealName && (
                  <p className="text-xs text-muted-foreground" data-testid="inbox-crm-linked-deal">
                    {copy.pushCrmDealLinkedPrefix}: {linkedCrmTargets.dealName}
                  </p>
                )}
              </div>

              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <Label htmlFor={crmKindId}>{copy.pushCrmKindLabel}</Label>
                  <NativeSelect
                    id={crmKindId}
                    value={crmKind}
                    onChange={(e) => setCrmKind(e.target.value === 'note' ? 'note' : 'call')}
                    className="w-full [&_select]:max-md:min-h-11"
                    data-testid="inbox-crm-kind-select"
                  >
                    <NativeSelectOption value="call">{copy.pushCrmKindCall}</NativeSelectOption>
                    <NativeSelectOption value="note">{copy.pushCrmKindNote}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <div className="min-w-0 space-y-1">
                  <Label htmlFor={crmDueId}>{copy.pushCrmDueLabel}</Label>
                  <DateInput
                    id={crmDueId}
                    value={crmDueOn}
                    onChange={setCrmDueOn}
                    className="w-full"
                    inputClassName="max-md:min-h-11"
                    data-testid="inbox-crm-due"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" data-testid="inbox-crm-outcome-badge">
                  {copy.pushCrmOutcomeBadge}
                </Badge>
              </div>

              <div className="min-w-0 space-y-1">
                <Label htmlFor={crmTitleId}>{copy.pushCrmTitleLabel}</Label>
                <Input
                  id={crmTitleId}
                  value={crmTitle}
                  maxLength={CRM_ACTIVITY_TITLE_MAX}
                  onChange={(e) => {
                    setCrmTitle(e.target.value);
                    setCrmError(null);
                  }}
                  className="min-w-0 w-full max-md:min-h-11"
                  data-testid="inbox-crm-title"
                />
              </div>

              <div className="min-w-0 space-y-1">
                <Label htmlFor={crmNextStepId}>{copy.pushCrmNextStepLabel}</Label>
                <Input
                  id={crmNextStepId}
                  value={crmNextStep}
                  maxLength={CRM_ACTIVITY_NEXT_STEP_MAX}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setCrmNextStep(nextVal);
                    if (nextVal.trim() === '') setCrmCreateTask(false);
                  }}
                  className="min-w-0 w-full max-md:min-h-11"
                  data-testid="inbox-crm-next-step"
                />
              </div>

              <div className="space-y-1">
                <div className="flex min-h-8 max-md:min-h-11 items-center gap-2">
                  <Checkbox
                    id={crmCreateTaskId}
                    checked={crmCreateTask && crmNextStep.trim() !== ''}
                    disabled={crmNextStep.trim() === '' || pushCrmMutation.isPending}
                    onCheckedChange={(checked) => setCrmCreateTask(Boolean(checked))}
                    data-testid="inbox-crm-create-task"
                  />
                  <Label htmlFor={crmCreateTaskId} className="cursor-pointer">
                    {copy.pushCrmCreateTaskLabel}
                  </Label>
                </div>
                {row.assigned && (
                  <p className="text-xs text-muted-foreground" data-testid="inbox-crm-already-assigned-hint">
                    {copy.pushCrmAlreadyAssignedHint}
                  </p>
                )}
              </div>

              {partySearchQuery.error && <ErrorText>{errorMessage(partySearchQuery.error)}</ErrorText>}
              {crmError !== null && (
                <div data-testid="inbox-crm-error">
                  <ErrorText>{crmError}</ErrorText>
                </div>
              )}

              <DialogFooter className="gap-2">
                <DialogClose
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      className={PHONE_TARGET}
                      disabled={pushCrmMutation.isPending}
                      data-testid="inbox-crm-cancel"
                    />
                  }
                >
                  {copy.pushCrmCancel}
                </DialogClose>
                <Button
                  type="submit"
                  className={PHONE_TARGET}
                  loading={pushCrmMutation.isPending}
                  disabled={effectiveCrmPartyId === '' || crmTitle.trim() === '' || crmDealChecking || pushCrmMutation.isPending}
                  data-testid="inbox-crm-confirm"
                >
                  {copy.pushCrmConfirm}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
