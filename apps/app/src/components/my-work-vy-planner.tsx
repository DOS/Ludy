// SPDX-License-Identifier: AGPL-3.0-only
// Member-scoped @Vy daily & weekly focus planner for My Work (Notes v2 T4b #3563, Wave 29A Slice 3 #9784, ADR-0049):
// proposes daily focus/reschedules and weekly capacity-aware focus blocks (100% deterministic with AI off) without
// automatic writes. Human edits or confirms every change before saving.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  TODO_DURATION_PRESETS,
  todoLocalTime,
  zonedDate,
  type MyWorkDayCapacity,
  type TodoPlanResult,
  type TodoPriority,
  type TodoTimeblockBatchItemInput,
  type TodoTimeblockBatchTaskFocusBlockInput,
  type WeeklyFocusPlanBlock,
  type WeeklyFocusPlanResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, orpc, queryClient } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../lib/project-optimistic.ts';
import { toast } from '../lib/toast.ts';
import { DateInput } from './date-input.tsx';
import { TimeInput } from './time-input.tsx';
import { errorCodeOf, noteVyBlocked, noteVyErrorKey } from './note-vy-panel.tsx';
import { refreshNotes } from './notes-panel.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

export type MyWorkVyPlannerMode = 'daily' | 'weekly';

interface FocusRowDraft {
  priority: TodoPriority;
  dueOn: string;
  proposedTime: string;
  proposedDurationMinutes: number | null;
  edited: boolean;
  applied: boolean;
  error: string | null;
}

interface RescheduleRowDraft {
  dueOn: string;
  edited: boolean;
  applied: boolean;
  error: string | null;
}

export interface WeeklyBlockDraft {
  selected: boolean;
  day: string;
  startTime: string;
  durationMinutes: number;
  edited: boolean;
  applied: boolean;
  error: string | null;
}

export interface ProjectedDayCapacity {
  addedMinutes: number;
  basePct: number;
  projectedPct: number;
  overloaded: boolean;
}

const PRIORITIES: readonly TodoPriority[] = [1, 2, 3, 4];

export function weeklyBlockKey(block: Pick<WeeklyFocusPlanBlock, 'kind' | 'id'>): string {
  return `${block.kind}:${block.id}`;
}

export function buildFocusDrafts(plan: TodoPlanResult | null): Record<string, FocusRowDraft> {
  if (!plan || plan.state !== 'ready') return {};
  const nextFocus: Record<string, FocusRowDraft> = {};
  for (const item of plan.focus) {
    nextFocus[item.todoId] = {
      priority: item.priority,
      dueOn: item.dueOn && item.dueOn >= plan.today ? item.dueOn : plan.today,
      proposedTime: item.proposedTime ?? '',
      proposedDurationMinutes: item.proposedDurationMinutes ?? item.durationMinutes ?? null,
      edited: false,
      applied: false,
      error: null,
    };
  }
  return nextFocus;
}

export function buildRescheduleDrafts(plan: TodoPlanResult | null): Record<string, RescheduleRowDraft> {
  if (!plan || plan.state !== 'ready') return {};
  const nextReschedules: Record<string, RescheduleRowDraft> = {};
  for (const item of plan.reschedules) {
    nextReschedules[item.todoId] = {
      dueOn: item.dueOn,
      edited: false,
      applied: false,
      error: null,
    };
  }
  return nextReschedules;
}

export function buildWeeklyBlockDrafts(plan: WeeklyFocusPlanResult | null): Record<string, WeeklyBlockDraft> {
  if (!plan) return {};
  const next: Record<string, WeeklyBlockDraft> = {};
  for (const block of plan.blocks) {
    next[weeklyBlockKey(block)] = {
      selected: true,
      day: block.day,
      startTime: block.startTime,
      durationMinutes: block.durationMinutes,
      edited: false,
      applied: false,
      error: null,
    };
  }
  return next;
}

export function buildWeeklyRescheduleDrafts(plan: WeeklyFocusPlanResult | null): Record<string, RescheduleRowDraft> {
  if (!plan) return {};
  const next: Record<string, RescheduleRowDraft> = {};
  for (const item of plan.reschedules) {
    next[item.todoId] = {
      dueOn: item.dueOn,
      edited: false,
      applied: false,
      error: null,
    };
  }
  return next;
}

export function computeProjectedDayCapacity(
  day: MyWorkDayCapacity | undefined,
  blocks: readonly WeeklyFocusPlanBlock[],
  drafts: Readonly<Record<string, WeeklyBlockDraft>>,
): ProjectedDayCapacity {
  let addedMinutes = 0;
  for (const block of blocks) {
    const draft = drafts[weeklyBlockKey(block)];
    if (!draft || !draft.selected || draft.applied) continue;
    if (day && draft.day === day.day) {
      addedMinutes += draft.durationMinutes;
    }
  }
  if (!day || day.workingMinutes <= 0) {
    return {
      addedMinutes,
      basePct: day?.utilizationPct ?? 0,
      projectedPct: day?.utilizationPct ?? 0,
      overloaded: addedMinutes > 0 && Boolean(day && day.workingMinutes === 0),
    };
  }
  const baseLoad = day.externalBusyMinutes + day.plannedTodoMinutes;
  const projectedLoad = baseLoad + addedMinutes;
  const overloaded = projectedLoad > day.workingMinutes;
  const rawPct = Math.round((projectedLoad / day.workingMinutes) * 100);
  const projectedPct = overloaded ? Math.max(101, rawPct) : rawPct;
  return {
    addedMinutes,
    basePct: day.utilizationPct,
    projectedPct,
    overloaded,
  };
}

export function MyWorkVyPlannerTrigger({
  slug,
  open,
  onToggle,
  buttonRef,
}: {
  slug: string;
  open: boolean;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('myWork.vyPlanner');
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  if (!role || role === 'viewer') return null;
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="outline"
      size="sm"
      className="gap-1.5 max-md:min-h-11"
      aria-expanded={open}
      onClick={onToggle}
      data-testid="my-work-vy-plan-btn"
    >
      <NavIcon name="appAi" className="text-proposal" />
      <span>{t('button')}</span>
    </Button>
  );
}

export function MyWorkVyPlannerPanel({
  slug,
  open,
  viewerTz,
  triggerRef,
  onClose,
  initialResult = null,
  defaultMode = 'daily',
  initialWeeklyResult = null,
}: {
  slug: string;
  open: boolean;
  viewerTz: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  initialResult?: TodoPlanResult | null;
  defaultMode?: MyWorkVyPlannerMode;
  initialWeeklyResult?: WeeklyFocusPlanResult | null;
}) {
  const t = useTranslations('myWork.vyPlanner');
  const tv = useTranslations('notes.vy');
  const tt = useTranslations('myWork');
  const common = useTranslations('common');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const apiRef = useRef<{ slug: string; client: ReturnType<typeof clientForOrg> }>({
    slug,
    client: clientForOrg(slug),
  });
  if (apiRef.current.slug !== slug) {
    apiRef.current = { slug, client: clientForOrg(slug) };
  }
  const api = apiRef.current.client;

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const prevSlugRef = useRef(slug);

  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const isViewer = role === 'viewer';

  const status = useQuery({
    ...orpc.notes.vyStatus.queryOptions({ input: {} }),
    enabled: open && !isViewer,
    staleTime: 30_000,
  });
  const ai = useAiAvailability('notes', { enabled: open && !isViewer });
  const blocked = noteVyBlocked(status.data, ai.status);
  const statusReady = status.isSuccess && ai.status !== 'unknown';

  const [mode, setMode] = useState<MyWorkVyPlannerMode>(defaultMode);
  const [result, setResult] = useState<TodoPlanResult | null>(initialResult);
  const [focusDrafts, setFocusDrafts] = useState<Record<string, FocusRowDraft>>(() => buildFocusDrafts(initialResult));
  const [rescheduleDrafts, setRescheduleDrafts] = useState<Record<string, RescheduleRowDraft>>(() =>
    buildRescheduleDrafts(initialResult),
  );
  const [weeklyResult, setWeeklyResult] = useState<WeeklyFocusPlanResult | null>(initialWeeklyResult);
  const [weeklyDrafts, setWeeklyDrafts] = useState<Record<string, WeeklyBlockDraft>>(() =>
    buildWeeklyBlockDrafts(initialWeeklyResult),
  );
  const [weeklyRescheduleDrafts, setWeeklyRescheduleDrafts] = useState<Record<string, RescheduleRowDraft>>(() =>
    buildWeeklyRescheduleDrafts(initialWeeklyResult),
  );
  const lastTriggerRef = useRef(initialResult !== null);
  const lastWeeklyTriggerRef = useRef(initialWeeklyResult !== null);
  const batchOriginRef = useRef<{ originSlug: string; originOrg: string | null; originEpoch: number } | null>(null);

  const syncDrafts = (plan: TodoPlanResult) => {
    setFocusDrafts(buildFocusDrafts(plan));
    setRescheduleDrafts(buildRescheduleDrafts(plan));
  };

  const syncWeeklyDrafts = (plan: WeeklyFocusPlanResult) => {
    setWeeklyDrafts(buildWeeklyBlockDrafts(plan));
    setWeeklyRescheduleDrafts(buildWeeklyRescheduleDrafts(plan));
  };

  const guardStillCurrent = (originSlug: string, originOrg: string | null, originEpoch: number): boolean =>
    activeSlugRef.current === originSlug && isSameOrgContext(originOrg) && getCacheEpoch(queryClient) === originEpoch;

  // Mutation indices 0..3 preserve exact hook ordering for existing unit-test drivers.
  const planMutation = useMutation({
    mutationFn: async () => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const data = await api.notes.todoPlan({ timeZone: viewerTz, language: locale });
      return { data, originSlug, originOrg, originEpoch };
    },
    onMutate: () => {
      const clearErrors = <T extends { error: string | null }>(prev: Record<string, T>) => {
        let changed = false;
        const next: Record<string, T> = {};
        for (const [id, d] of Object.entries(prev)) {
          if (d.error !== null) {
            changed = true;
            next[id] = { ...d, error: null };
          } else {
            next[id] = d;
          }
        }
        return changed ? next : prev;
      };
      setFocusDrafts(clearErrors);
      setRescheduleDrafts(clearErrors);
    },
    onSuccess: ({ data, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      setResult(data);
      syncDrafts(data);
    },
  });

  const handleClose = () => {
    onClose();
    window.setTimeout(() => {
      if (triggerRef.current?.isConnected) triggerRef.current.focus();
    }, 0);
  };

  const applyFocus = useMutation({
    mutationFn: async (item: TodoPlanResult['focus'][number]) => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const draft = focusDrafts[item.todoId] ?? {
        priority: item.priority,
        dueOn: item.dueOn && result && item.dueOn >= result.today ? item.dueOn : (result?.today ?? ''),
        proposedTime: item.proposedTime ?? '',
        proposedDurationMinutes: item.proposedDurationMinutes ?? item.durationMinutes ?? null,
        edited: false,
        applied: false,
        error: null,
      };
      const nextDueOn = draft.dueOn || null;
      if (nextDueOn !== null && result && nextDueOn < result.today) {
        throw Object.assign(new Error('TODO_NOT_CHANGEABLE'), { code: 'TODO_NOT_CHANGEABLE' });
      }
      const dateChanged = nextDueOn !== item.dueOn;
      const priorityChanged = draft.priority !== item.priority;
      const wantsTimeblock = draft.proposedTime !== '' && draft.proposedDurationMinutes !== null && nextDueOn !== null;

      if (!dateChanged && !priorityChanged && !wantsTimeblock) {
        return { todoId: item.todoId, timeblockedAt: null as string | null, originSlug, originOrg, originEpoch };
      }

      let currentRevision = item.revision;
      if (priorityChanged) {
        const full = await api.notes.todos.get({ todoId: item.todoId });
        if (full.deletedAt !== null) {
          throw Object.assign(new Error('TODO_IN_TRASH'), { code: 'TODO_IN_TRASH' });
        }
        if (full.status !== 'open') {
          throw Object.assign(new Error('TODO_NOT_CHANGEABLE'), { code: 'TODO_NOT_CHANGEABLE' });
        }
        if (full.revision !== item.revision) {
          throw Object.assign(new Error('TODO_REVISION_CONFLICT'), { code: 'TODO_REVISION_CONFLICT' });
        }

        const updated = await api.notes.todos.update({
          todoId: full.id,
          revision: item.revision,
          title: full.title,
          details: full.details,
          checklist: full.checklist,
          priority: draft.priority,
          tags: full.tags,
          listId: full.listId,
          sectionId: full.sectionId,
          dueOn: nextDueOn,
          dueTime: nextDueOn ? full.dueTime : null,
          timeZone: full.timeZone,
        });
        currentRevision = updated.revision;
      }

      if (wantsTimeblock && draft.proposedDurationMinutes !== null && nextDueOn !== null) {
        await api.notes.todos.timeblock({
          todoId: item.todoId,
          revision: currentRevision,
          dueOn: nextDueOn,
          dueTime: draft.proposedTime,
          durationMinutes: draft.proposedDurationMinutes,
          timeZone: viewerTz,
        });
        return { todoId: item.todoId, timeblockedAt: draft.proposedTime, originSlug, originOrg, originEpoch };
      }

      if (!priorityChanged && dateChanged && nextDueOn !== null) {
        await api.notes.todos.reschedule({
          todoIds: [item.todoId],
          dueOn: nextDueOn,
          expectedRevision: item.revision,
        });
      }
      return { todoId: item.todoId, timeblockedAt: null as string | null, originSlug, originOrg, originEpoch };
    },
    onSuccess: ({ todoId, timeblockedAt, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      setFocusDrafts((prev) => {
        const cur = prev[todoId];
        return cur ? { ...prev, [todoId]: { ...cur, applied: true, error: null } } : prev;
      });
      void refreshNotes();
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      toast(timeblockedAt ? t('applyWithTimeblockToast', { time: timeblockedAt }) : t('focusAppliedToast'), 'success');
    },
    onError: (err, item) => {
      const key = noteVyErrorKey(errorCodeOf(err));
      setFocusDrafts((prev) => {
        const cur = prev[item.todoId];
        return cur ? { ...prev, [item.todoId]: { ...cur, error: tv(`errors.${key}`) } } : prev;
      });
    },
  });

  const applyOneReschedule = useMutation({
    mutationFn: async (item: TodoPlanResult['reschedules'][number]) => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const draft = rescheduleDrafts[item.todoId];
      const dueOn = draft ? draft.dueOn : item.dueOn;
      if (!dueOn || (result && dueOn < result.today)) {
        throw Object.assign(new Error('TODO_NOT_CHANGEABLE'), { code: 'TODO_NOT_CHANGEABLE' });
      }
      await api.notes.todos.reschedule({
        todoIds: [item.todoId],
        dueOn,
        expectedRevision: item.revision,
      });
      return { todoId: item.todoId, dueOn, originSlug, originOrg, originEpoch };
    },
    onSuccess: ({ todoId, dueOn, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      setRescheduleDrafts((prev) => {
        const cur = prev[todoId];
        return cur ? { ...prev, [todoId]: { ...cur, applied: true, error: null } } : prev;
      });
      void refreshNotes();
      toast(t('rescheduleAppliedToast', { due: f.date(dueOn) }), 'success');
    },
    onError: (err, item) => {
      const key = noteVyErrorKey(errorCodeOf(err));
      setRescheduleDrafts((prev) => {
        const cur = prev[item.todoId];
        return cur ? { ...prev, [item.todoId]: { ...cur, error: tv(`errors.${key}`) } } : prev;
      });
    },
  });

  const applyAllReschedules = useMutation({
    mutationFn: async () => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      if (!result) return { appliedIds: [] as string[], errors: new Map<string, string>(), originSlug, originOrg, originEpoch };
      const appliedIds: string[] = [];
      const errors = new Map<string, string>();
      for (const item of result.reschedules) {
        const draft = rescheduleDrafts[item.todoId];
        if (draft?.applied) continue;
        const targetDate = draft ? draft.dueOn : item.dueOn;
        if (!targetDate || targetDate < result.today) continue;
        try {
          const res = await api.notes.todos.reschedule({
            todoIds: [item.todoId],
            dueOn: targetDate,
            expectedRevision: item.revision,
          });
          appliedIds.push(...res.todoIds);
        } catch (err) {
          errors.set(item.todoId, tv(`errors.${noteVyErrorKey(errorCodeOf(err))}`));
        }
      }
      return { appliedIds, errors, originSlug, originOrg, originEpoch };
    },
    onSuccess: ({ appliedIds, errors, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      const done = new Set(appliedIds);
      setRescheduleDrafts((prev) => {
        const next = { ...prev };
        for (const id of done) {
          const cur = next[id];
          if (cur) next[id] = { ...cur, applied: true, error: null };
        }
        for (const [id, msg] of errors) {
          const cur = next[id];
          if (cur) next[id] = { ...cur, error: msg };
        }
        return next;
      });
      if (appliedIds.length > 0) {
        void refreshNotes();
        toast(t('reschedulesAppliedAllToast', { count: appliedIds.length }), 'success');
      }
    },
  });

  // Weekly Focus Planner mutations (indices 4..6).
  const weeklyPlanMutation = useMutation({
    mutationFn: async () => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const data = await api.notes.weeklyFocusPlan({
        days: 7,
        timeZone: viewerTz,
        language: locale,
        skipVietnamHolidays: true,
      });
      return { data, originSlug, originOrg, originEpoch };
    },
    onMutate: () => {
      setWeeklyDrafts((prev) => {
        let changed = false;
        const next: Record<string, WeeklyBlockDraft> = {};
        for (const [key, d] of Object.entries(prev)) {
          if (d.error !== null) {
            changed = true;
            next[key] = { ...d, error: null };
          } else {
            next[key] = d;
          }
        }
        return changed ? next : prev;
      });
    },
    onSuccess: ({ data, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      setWeeklyResult(data);
      syncWeeklyDrafts(data);
    },
  });

  const applyWeeklyBatch = useMutation({
    mutationFn: async () => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      batchOriginRef.current = { originSlug, originOrg, originEpoch };
      if (!weeklyResult) {
        return {
          appliedKeys: [] as string[],
          appliedTodoIds: [] as string[],
          skippedByKey: new Map<string, string>(),
          originSlug,
          originOrg,
          originEpoch,
        };
      }

      const items: TodoTimeblockBatchItemInput[] = [];
      const taskFocusBlocks: TodoTimeblockBatchTaskFocusBlockInput[] = [];
      const idToKey = new Map<string, string>();
      const now = new Date();
      const liveToday = zonedDate(viewerTz, now.getTime());
      const liveTime = todoLocalTime(now, viewerTz);

      for (const block of weeklyResult.blocks) {
        const key = weeklyBlockKey(block);
        const draft = weeklyDrafts[key];
        if (!draft || !draft.selected || draft.applied) continue;
        if (!draft.day || !draft.startTime || draft.day < weeklyResult.today) continue;
        if (draft.day === liveToday && draft.startTime < liveTime) continue;
        if (block.kind === 'todo') {
          idToKey.set(block.id, key);
          items.push({
            todoId: block.id,
            ...(block.revision !== null ? { revision: block.revision } : {}),
            dueOn: draft.day,
            dueTime: draft.startTime,
            durationMinutes: draft.durationMinutes,
            timeZone: viewerTz,
          });
        } else {
          idToKey.set(block.id, key);
          taskFocusBlocks.push({
            taskId: block.id,
            title: block.title,
            dueOn: draft.day,
            dueTime: draft.startTime,
            durationMinutes: draft.durationMinutes,
            timeZone: viewerTz,
          });
        }
      }

      if (items.length === 0 && taskFocusBlocks.length === 0) {
        return {
          appliedKeys: [] as string[],
          appliedTodoIds: [] as string[],
          skippedByKey: new Map<string, string>(),
          originSlug,
          originOrg,
          originEpoch,
        };
      }

      const batchRes = await api.notes.todos.timeblockBatch({ items, taskFocusBlocks });
      const appliedKeys: string[] = [];
      const appliedTodoIds: string[] = [];
      for (const a of batchRes.applied) {
        appliedTodoIds.push(a.todoId);
        const key = idToKey.get(a.todoId);
        if (key) appliedKeys.push(key);
      }
      for (const created of batchRes.createdFocusTodos) {
        const key = idToKey.get(created.taskId);
        if (key) appliedKeys.push(key);
      }
      const skippedByKey = new Map<string, string>();
      for (const sk of batchRes.skipped) {
        const key = idToKey.get(sk.id);
        if (key) skippedByKey.set(key, sk.code);
      }
      return { appliedKeys, appliedTodoIds, skippedByKey, originSlug, originOrg, originEpoch };
    },
    onSuccess: ({ appliedKeys, appliedTodoIds, skippedByKey, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      const appliedSet = new Set(appliedKeys);
      setWeeklyDrafts((prev) => {
        const next = { ...prev };
        for (const key of appliedSet) {
          const cur = next[key];
          if (cur) next[key] = { ...cur, applied: true, selected: false, error: null };
        }
        for (const [key, code] of skippedByKey) {
          const cur = next[key];
          if (cur) {
            const msg =
              code === 'NOT_FOUND' ||
              code === 'IN_TRASH' ||
              code === 'NOT_OPEN' ||
              code === 'REVISION_CONFLICT' ||
              code === 'TASK_NOT_FOUND'
                ? t(`weekly.skipCodes.${code}`)
                : tv('errors.default');
            next[key] = { ...cur, error: msg };
          }
        }
        return next;
      });
      if (appliedTodoIds.length > 0) {
        const appliedTodoSet = new Set(appliedTodoIds);
        setWeeklyRescheduleDrafts((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const id of appliedTodoSet) {
            const cur = next[id];
            if (cur && !cur.applied) {
              changed = true;
              next[id] = { ...cur, applied: true, error: null };
            }
          }
          return changed ? next : prev;
        });
      }
      if (appliedKeys.length > 0) {
        void refreshNotes();
        void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.weekCapacity.key() });
        if (skippedByKey.size > 0) {
          toast(
            t('weekly.batchPartialToast', {
              applied: String(appliedKeys.length),
              skipped: String(skippedByKey.size),
            }),
            'success',
          );
        } else {
          toast(t('weekly.batchAppliedToast', { count: String(appliedKeys.length) }), 'success');
        }
      }
    },
    onError: (err) => {
      const origin = batchOriginRef.current;
      if (origin && !guardStillCurrent(origin.originSlug, origin.originOrg, origin.originEpoch)) return;
      const key = noteVyErrorKey(errorCodeOf(err));
      toast(tv(`errors.${key}`), 'error');
    },
  });

  const applyWeeklyReschedules = useMutation({
    mutationFn: async () => {
      const originSlug = slug;
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      if (!weeklyResult) {
        return { appliedIds: [] as string[], errors: new Map<string, string>(), originSlug, originOrg, originEpoch };
      }
      const appliedIds: string[] = [];
      const errors = new Map<string, string>();
      for (const item of weeklyResult.reschedules) {
        const draft = weeklyRescheduleDrafts[item.todoId];
        if (draft?.applied) continue;
        const targetDate = draft ? draft.dueOn : item.dueOn;
        if (!targetDate || targetDate < weeklyResult.today) continue;
        try {
          const res = await api.notes.todos.reschedule({
            todoIds: [item.todoId],
            dueOn: targetDate,
            expectedRevision: item.revision,
          });
          appliedIds.push(...res.todoIds);
        } catch (err) {
          errors.set(item.todoId, tv(`errors.${noteVyErrorKey(errorCodeOf(err))}`));
        }
      }
      return { appliedIds, errors, originSlug, originOrg, originEpoch };
    },
    onSuccess: ({ appliedIds, errors, originSlug, originOrg, originEpoch }) => {
      if (!guardStillCurrent(originSlug, originOrg, originEpoch)) return;
      const done = new Set(appliedIds);
      setWeeklyRescheduleDrafts((prev) => {
        const next = { ...prev };
        for (const id of done) {
          const cur = next[id];
          if (cur) next[id] = { ...cur, applied: true, error: null };
        }
        for (const [id, msg] of errors) {
          const cur = next[id];
          if (cur) next[id] = { ...cur, error: msg };
        }
        return next;
      });
      if (appliedIds.length > 0) {
        void refreshNotes();
        toast(t('reschedulesAppliedAllToast', { count: appliedIds.length }), 'success');
      }
    },
  });

  const isApplying =
    applyFocus.isPending ||
    applyOneReschedule.isPending ||
    applyAllReschedules.isPending ||
    applyWeeklyBatch.isPending ||
    applyWeeklyReschedules.isPending;

  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    setResult(null);
    setFocusDrafts({});
    setRescheduleDrafts({});
    setWeeklyResult(null);
    setWeeklyDrafts({});
    setWeeklyRescheduleDrafts({});
    lastTriggerRef.current = false;
    lastWeeklyTriggerRef.current = false;
  }, [slug]);

  useEffect(() => {
    if (!open) {
      lastTriggerRef.current = false;
      lastWeeklyTriggerRef.current = false;
      return;
    }
    if (mode === 'daily' && !lastTriggerRef.current && statusReady && blocked === null && !isViewer && !isApplying) {
      lastTriggerRef.current = true;
      planMutation.mutate();
    }
    if (mode === 'weekly' && !lastWeeklyTriggerRef.current && !isViewer && !isApplying) {
      lastWeeklyTriggerRef.current = true;
      weeklyPlanMutation.mutate();
    }
  }, [open, mode, statusReady, blocked, isViewer, isApplying]);

  if (!open || isViewer) return null;

  const resetOn = status.data?.resetOn ?? null;
  const blockedMessage =
    blocked === 'budget'
      ? resetOn
        ? tv('blocked.budget', { resetOn: f.date(resetOn) })
        : tv('blocked.budgetNoDate')
      : blocked
        ? tv(`blocked.${blocked}`)
        : null;

  const runErrorCode =
    planMutation.isError
      ? noteVyErrorKey(errorCodeOf(planMutation.error))
      : result?.state === 'failed'
        ? noteVyErrorKey(result.errorCode)
        : null;

  const weeklyErrorCode = weeklyPlanMutation.isError ? noteVyErrorKey(errorCodeOf(weeklyPlanMutation.error)) : null;

  const remainingReschedules = result
    ? result.reschedules.filter((r) => {
        const draft = rescheduleDrafts[r.todoId];
        if (draft?.applied) return false;
        const targetDate = draft ? draft.dueOn : r.dueOn;
        return Boolean(targetDate) && targetDate >= result.today;
      }).length
    : 0;

  const isWeeklyDeterministic = mode === 'weekly' && weeklyResult !== null && weeklyResult.ai !== 'vy';
  const showWeeklyAiOffBadge = isWeeklyDeterministic || (mode === 'weekly' && blocked !== null);

  const liveNow = new Date();
  const liveTodayIso = zonedDate(viewerTz, liveNow.getTime());
  const liveNowTime = todoLocalTime(liveNow, viewerTz);

  const selectedWeeklyCount = weeklyResult
    ? weeklyResult.blocks.filter((b) => {
        const draft = weeklyDrafts[weeklyBlockKey(b)];
        if (!draft || !draft.selected || draft.applied || !draft.day || !draft.startTime) return false;
        if (draft.day < weeklyResult.today) return false;
        if (draft.day === liveTodayIso && draft.startTime < liveNowTime) return false;
        return true;
      }).length
    : 0;

  const unappliedWeeklyCount = weeklyResult
    ? weeklyResult.blocks.filter((b) => !weeklyDrafts[weeklyBlockKey(b)]?.applied).length
    : 0;

  const remainingWeeklyReschedules = weeklyResult
    ? weeklyResult.reschedules.filter((r) => {
        const draft = weeklyRescheduleDrafts[r.todoId];
        if (draft?.applied) return false;
        const targetDate = draft ? draft.dueOn : r.dueOn;
        return Boolean(targetDate) && targetDate >= weeklyResult.today;
      }).length
    : 0;

  const weeklyDayMap = new Map((weeklyResult?.days ?? []).map((d) => [d.day, d]));
  const groupedWeeklyDays: Array<{ dayIso: string; dayInfo: MyWorkDayCapacity | undefined; blocks: WeeklyFocusPlanBlock[] }> = [];
  if (weeklyResult) {
    const byDay = new Map<string, WeeklyFocusPlanBlock[]>();
    for (const block of weeklyResult.blocks) {
      const draft = weeklyDrafts[weeklyBlockKey(block)];
      const dayIso = draft?.day || block.day;
      const list = byDay.get(dayIso) ?? [];
      list.push(block);
      byDay.set(dayIso, list);
    }
    const orderedDayIsos = Array.from(byDay.keys()).sort((a, b) => a.localeCompare(b));
    for (const dayIso of orderedDayIsos) {
      const dayBlocks = byDay.get(dayIso) ?? [];
      dayBlocks.sort((a, b) => {
        const ta = weeklyDrafts[weeklyBlockKey(a)]?.startTime || a.startTime;
        const tb = weeklyDrafts[weeklyBlockKey(b)]?.startTime || b.startTime;
        return ta.localeCompare(tb) || a.id.localeCompare(b.id);
      });
      groupedWeeklyDays.push({ dayIso, dayInfo: weeklyDayMap.get(dayIso), blocks: dayBlocks });
    }
  }

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <SheetContent closeLabel={t('close')} className="sm:max-w-xl" data-testid="my-work-vy-planner">
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <CoworkerAttribution
            coworker="gm"
            badgeLabel={showWeeklyAiOffBadge ? t('weekly.aiOffBadge') : t('aiBadge')}
            badgeVariant={showWeeklyAiOffBadge ? 'secondary' : 'proposal'}
            badgeTestId={showWeeklyAiOffBadge ? 'my-work-vy-ai-off-badge' : 'my-work-vy-ai-badge'}
          />
          <SheetDescription>{t('hint')}</SheetDescription>
        </SheetHeader>

        <SheetBody>
          <section role="region" aria-label={t('title')} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl
                value={mode}
                onValueChange={(next) => setMode(next)}
                aria-label={t('modeLabel')}
                data-testid="my-work-vy-mode-toggle"
              >
                <SegmentedControlItem value="daily" data-testid="my-work-vy-mode-daily">
                  {t('modeDaily')}
                </SegmentedControlItem>
                <SegmentedControlItem value="weekly" data-testid="my-work-vy-mode-weekly">
                  {t('modeWeekly')}
                </SegmentedControlItem>
              </SegmentedControl>
            </div>

            {mode === 'daily' ? (
              <>
                {blockedMessage && (
                  <div
                    role="status"
                    data-testid="my-work-vy-blocked"
                    className="rounded-md border border-dashed bg-background px-3 py-2 text-xs text-subtle-foreground"
                  >
                    {blockedMessage}
                  </div>
                )}

                {runErrorCode && <ErrorText data-testid="my-work-vy-error">{tv(`errors.${runErrorCode}`)}</ErrorText>}

                {planMutation.isPending && (
                  <p role="status" data-testid="my-work-vy-loading" className="text-xs text-subtle-foreground">
                    {t('running')}
                  </p>
                )}

                {!planMutation.isPending && result?.state === 'ready' && (
                  <div className="space-y-4">
                    {result.dropped > 0 && (
                      <p className="text-xs text-subtle-foreground" data-testid="my-work-vy-dropped">
                        {t('droppedHint', { count: result.dropped })}
                      </p>
                    )}

                    {result.focus.length === 0 && result.reschedules.length === 0 ? (
                      <p role="status" data-testid="my-work-vy-empty" className="text-xs text-subtle-foreground">
                        {t('empty')}
                      </p>
                    ) : (
                      <div className="space-y-4">
                        {result.freeWindows && (
                          <div
                            data-testid="my-work-vy-free-windows"
                            className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                          >
                            <span className="font-medium text-foreground">{t('freeWindowsHeading')}: </span>
                            {result.freeWindows.length === 0 ? (
                              <span>{t('noFreeWindows')}</span>
                            ) : (
                              <span className="tabular-nums">
                                {result.freeWindows.map((w) => `${w.startTime}-${w.endTime}`).join(', ')}
                              </span>
                            )}
                          </div>
                        )}
                        <div className="space-y-2 rounded-lg border border-border bg-card p-3">
                          <h3 className="text-xs font-semibold text-foreground">{t('focusHeading')}</h3>
                          {result.focus.length === 0 ? (
                            <p className="text-xs text-subtle-foreground">{t('emptyFocus')}</p>
                          ) : (
                            <ul className="space-y-2" data-testid="my-work-vy-focus-list">
                              {result.focus.map((item) => {
                                const draft = focusDrafts[item.todoId] ?? {
                                  priority: item.priority,
                                  dueOn: item.dueOn && item.dueOn >= result.today ? item.dueOn : result.today,
                                  proposedTime: item.proposedTime ?? '',
                                  proposedDurationMinutes: item.proposedDurationMinutes ?? item.durationMinutes ?? null,
                                  edited: false,
                                  applied: false,
                                  error: null,
                                };
                                const showProposal = !draft.edited && !draft.applied;
                                const isPastDate = draft.dueOn !== '' && draft.dueOn < result.today;
                                const hasSlotDraft = draft.proposedTime !== '' && draft.proposedDurationMinutes !== null;
                                return (
                                  <ProposalSurface
                                    as="li"
                                    key={item.todoId}
                                    proposed={!draft.applied}
                                    data-testid={`my-work-vy-focus-item-${item.todoId}`}
                                    className="space-y-2 rounded-lg p-3"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="font-medium text-foreground">{item.title}</span>
                                      {showProposal ? (
                                        <Badge variant="proposal" data-testid={`my-work-vy-focus-proposal-badge-${item.todoId}`}>
                                          {t('proposalMark')}
                                        </Badge>
                                      ) : draft.applied ? (
                                        <Badge variant="outline" data-testid={`my-work-vy-focus-applied-badge-${item.todoId}`}>
                                          {t('applied')}
                                        </Badge>
                                      ) : null}
                                    </div>
                                    {item.reason && <p className="text-xs text-muted-foreground">{item.reason}</p>}
                                    {item.proposedTime && item.proposedDurationMinutes && (
                                      <p
                                        className="text-xs font-medium text-proposal tabular-nums"
                                        data-testid={`my-work-vy-focus-slot-${item.todoId}`}
                                      >
                                        {t('proposedSlot', { time: item.proposedTime, minutes: item.proposedDurationMinutes })}
                                      </p>
                                    )}
                                    <div className="flex flex-wrap items-center gap-2">
                                      <NativeSelect
                                        size="sm"
                                        aria-label={t('priorityLabel', { title: item.title })}
                                        value={String(draft.priority)}
                                        disabled={draft.applied || applyFocus.isPending}
                                        onChange={(e) => {
                                          const nextP = Number(e.target.value) as TodoPriority;
                                          setFocusDrafts((prev) => ({
                                            ...prev,
                                            [item.todoId]: { ...draft, priority: nextP, edited: true },
                                          }));
                                        }}
                                      >
                                        {PRIORITIES.map((p) => (
                                          <NativeSelectOption key={p} value={p}>
                                            {tt('priorityShort', { level: String(p) })}
                                          </NativeSelectOption>
                                        ))}
                                      </NativeSelect>
                                      <DateInput
                                        aria-label={t('focusDateLabel', { title: item.title })}
                                        value={draft.dueOn}
                                        min={result.today}
                                        disabled={draft.applied || planMutation.isPending || applyFocus.isPending}
                                        inputClassName="text-xs max-md:min-h-11"
                                        onChange={(nextDueOn) =>
                                          setFocusDrafts((prev) => ({
                                            ...prev,
                                            [item.todoId]: { ...draft, dueOn: nextDueOn, edited: true },
                                          }))
                                        }
                                      />
                                      <TimeInput
                                        aria-label={t('slotTimeLabel', { title: item.title })}
                                        value={draft.proposedTime}
                                        disabled={draft.applied || planMutation.isPending || applyFocus.isPending}
                                        className="w-28"
                                        inputClassName="text-xs max-md:min-h-11"
                                        onChange={(nextTime) =>
                                          setFocusDrafts((prev) => ({
                                            ...prev,
                                            [item.todoId]: {
                                              ...draft,
                                              proposedTime: nextTime,
                                              proposedDurationMinutes:
                                                nextTime === '' ? null : (draft.proposedDurationMinutes ?? 30),
                                              edited: true,
                                            },
                                          }))
                                        }
                                      />
                                      <NativeSelect
                                        size="sm"
                                        aria-label={t('slotDurationLabel', { title: item.title })}
                                        value={draft.proposedDurationMinutes ? String(draft.proposedDurationMinutes) : ''}
                                        disabled={draft.applied || planMutation.isPending || applyFocus.isPending}
                                        className="max-md:min-h-11"
                                        onChange={(e) => {
                                          const raw = e.target.value;
                                          const mins = raw ? Number(raw) : null;
                                          setFocusDrafts((prev) => ({
                                            ...prev,
                                            [item.todoId]: {
                                              ...draft,
                                              proposedDurationMinutes: mins,
                                              proposedTime: mins === null ? '' : draft.proposedTime,
                                              edited: true,
                                            },
                                          }));
                                        }}
                                      >
                                        <NativeSelectOption value="">{t('slotDurationNone')}</NativeSelectOption>
                                        {TODO_DURATION_PRESETS.map((m) => (
                                          <NativeSelectOption key={m} value={m}>
                                            {tt('timeblock.presetMinutes', { minutes: m })}
                                          </NativeSelectOption>
                                        ))}
                                      </NativeSelect>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant={draft.applied ? 'outline' : hasSlotDraft ? 'default' : 'secondary'}
                                        className="ml-auto max-md:min-h-11"
                                        disabled={draft.applied || isPastDate || planMutation.isPending || applyFocus.isPending}
                                        loading={applyFocus.isPending && applyFocus.variables?.todoId === item.todoId}
                                        onClick={() => applyFocus.mutate(item)}
                                        data-testid={`my-work-vy-focus-apply-${item.todoId}`}
                                      >
                                        {draft.applied ? t('applied') : t('applyFocus')}
                                      </Button>
                                    </div>
                                    {draft.error && <ErrorText>{draft.error}</ErrorText>}
                                  </ProposalSurface>
                                );
                              })}
                            </ul>
                          )}
                        </div>

                        <div className="space-y-2 rounded-lg border border-border bg-card p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-xs font-semibold text-foreground">{t('reschedulesHeading')}</h3>
                            {remainingReschedules > 1 && (
                              <Button
                                type="button"
                                size="sm"
                                className="max-md:min-h-11"
                                loading={applyAllReschedules.isPending}
                                disabled={planMutation.isPending || applyAllReschedules.isPending || applyOneReschedule.isPending}
                                onClick={() => applyAllReschedules.mutate()}
                                data-testid="my-work-vy-reschedule-apply-all"
                              >
                                {t('applyAllReschedules', { count: remainingReschedules })}
                              </Button>
                            )}
                          </div>
                          {result.reschedules.length === 0 ? (
                            <p className="text-xs text-subtle-foreground">{t('emptyReschedules')}</p>
                          ) : (
                            <ul className="space-y-2" data-testid="my-work-vy-reschedule-list">
                              {result.reschedules.map((item) => {
                                const draft = rescheduleDrafts[item.todoId] ?? {
                                  dueOn: item.dueOn,
                                  edited: false,
                                  applied: false,
                                  error: null,
                                };
                                const showProposal = !draft.edited && !draft.applied;
                                return (
                                  <ProposalSurface
                                    as="li"
                                    key={item.todoId}
                                    proposed={!draft.applied}
                                    data-testid={`my-work-vy-reschedule-item-${item.todoId}`}
                                    className="space-y-2 rounded-lg p-3"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="font-medium text-foreground">{item.title}</span>
                                      {showProposal ? (
                                        <Badge variant="proposal" data-testid={`my-work-vy-reschedule-proposal-badge-${item.todoId}`}>
                                          {t('proposalMark')}
                                        </Badge>
                                      ) : draft.applied ? (
                                        <Badge variant="outline" data-testid={`my-work-vy-reschedule-applied-badge-${item.todoId}`}>
                                          {t('applied')}
                                        </Badge>
                                      ) : null}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                      {item.currentDueOn && <span>{t('previousDue', { due: f.date(item.currentDueOn) })}</span>}
                                      {item.reason && <span>{item.reason}</span>}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <DateInput
                                        aria-label={t('newDateLabel', { title: item.title })}
                                        value={draft.dueOn}
                                        min={result.today}
                                        disabled={draft.applied || applyOneReschedule.isPending || applyAllReschedules.isPending}
                                        inputClassName="text-xs max-md:min-h-11"
                                        onChange={(nextDueOn) =>
                                          setRescheduleDrafts((prev) => ({
                                            ...prev,
                                            [item.todoId]: { ...draft, dueOn: nextDueOn, edited: true },
                                          }))
                                        }
                                      />
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant={draft.applied ? 'outline' : 'default'}
                                        className="ml-auto max-md:min-h-11"
                                        disabled={
                                          draft.applied ||
                                          !draft.dueOn ||
                                          draft.dueOn < result.today ||
                                          planMutation.isPending ||
                                          applyOneReschedule.isPending ||
                                          applyAllReschedules.isPending
                                        }
                                        loading={applyOneReschedule.isPending && applyOneReschedule.variables?.todoId === item.todoId}
                                        onClick={() => applyOneReschedule.mutate(item)}
                                        data-testid={`my-work-vy-reschedule-apply-${item.todoId}`}
                                      >
                                        {draft.applied ? t('applied') : t('applyReschedule')}
                                      </Button>
                                    </div>
                                    {draft.error && <ErrorText>{draft.error}</ErrorText>}
                                  </ProposalSurface>
                                );
                              })}
                            </ul>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="space-y-4" data-testid="my-work-weekly-planner">
                {weeklyResult && weeklyResult.ai === 'budget' && (
                  <div
                    role="status"
                    data-testid="my-work-weekly-budget-notice"
                    className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                  >
                    {t('weekly.aiBudgetNotice')}
                  </div>
                )}
                {weeklyResult && weeklyResult.ai === 'unavailable' && (
                  <div
                    role="status"
                    data-testid="my-work-weekly-unavailable-notice"
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                  >
                    {t('weekly.aiUnavailableNotice')}
                  </div>
                )}

                {weeklyErrorCode && (
                  <ErrorText data-testid="my-work-weekly-error">{tv(`errors.${weeklyErrorCode}`)}</ErrorText>
                )}

                {weeklyPlanMutation.isPending && (
                  <p role="status" data-testid="my-work-weekly-loading" className="text-xs text-subtle-foreground">
                    {t('weekly.running')}
                  </p>
                )}

                {!weeklyPlanMutation.isPending && weeklyResult && (
                  <div className="space-y-4">
                    {weeklyResult.summary && (
                      <p className="text-xs text-muted-foreground" data-testid="my-work-weekly-summary">
                        {weeklyResult.summary}
                      </p>
                    )}

                    {weeklyResult.dropped > 0 && (
                      <p className="text-xs text-subtle-foreground" data-testid="my-work-weekly-dropped">
                        {t('droppedHint', { count: weeklyResult.dropped })}
                      </p>
                    )}

                    {weeklyResult.blocks.length === 0 && weeklyResult.reschedules.length === 0 ? (
                      <p role="status" data-testid="my-work-weekly-empty" className="text-xs text-subtle-foreground">
                        {t('weekly.empty')}
                      </p>
                    ) : (
                      <div className="space-y-4">
                        {weeklyResult.blocks.length > 0 && (
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                                {t('weekly.selectedCount', { count: String(selectedWeeklyCount) })}
                              </span>
                              {unappliedWeeklyCount > 0 && (
                                <div className="flex items-center gap-1.5">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="max-md:min-h-11"
                                    disabled={applyWeeklyBatch.isPending}
                                    onClick={() =>
                                      setWeeklyDrafts((prev) => {
                                        const next = { ...prev };
                                        for (const [k, d] of Object.entries(next)) {
                                          if (!d.applied) next[k] = { ...d, selected: true };
                                        }
                                        return next;
                                      })
                                    }
                                    data-testid="my-work-weekly-select-all"
                                  >
                                    {t('weekly.selectAll')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="max-md:min-h-11"
                                    disabled={applyWeeklyBatch.isPending}
                                    onClick={() =>
                                      setWeeklyDrafts((prev) => {
                                        const next = { ...prev };
                                        for (const [k, d] of Object.entries(next)) {
                                          if (!d.applied) next[k] = { ...d, selected: false };
                                        }
                                        return next;
                                      })
                                    }
                                    data-testid="my-work-weekly-clear-selection"
                                  >
                                    {t('weekly.clearSelection')}
                                  </Button>
                                </div>
                              )}
                            </div>

                            {groupedWeeklyDays.map(({ dayIso, dayInfo, blocks }) => {
                              const impact = computeProjectedDayCapacity(dayInfo, weeklyResult.blocks, weeklyDrafts);
                              const capacityTone = impact.overloaded
                                ? 'border-destructive/40 bg-destructive/10 text-destructive'
                                : impact.projectedPct >= 85
                                  ? 'border-warning/40 bg-warning/10 text-warning'
                                  : 'border-success/30 bg-success/10 text-success';
                              return (
                                <div
                                  key={dayIso}
                                  data-testid={`my-work-weekly-day-${dayIso}`}
                                  className="space-y-2 rounded-lg border border-border bg-card p-3"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <h3 className="text-xs font-semibold text-foreground">{f.date(dayIso)}</h3>
                                      {dayInfo?.holidayName && (
                                        <Badge variant="outline">{dayInfo.holidayName}</Badge>
                                      )}
                                    </div>
                                    <span
                                      data-testid={`my-work-weekly-day-capacity-${dayIso}`}
                                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums ${capacityTone}`}
                                    >
                                      {impact.overloaded
                                        ? t('weekly.dayCapacityOverload', {
                                            projectedPct: String(impact.projectedPct),
                                          })
                                        : impact.addedMinutes > 0
                                          ? t('weekly.dayCapacityImpact', {
                                              basePct: String(impact.basePct),
                                              projectedPct: String(impact.projectedPct),
                                              added: String(impact.addedMinutes),
                                            })
                                          : t('weekly.dayCapacityCurrent', {
                                              basePct: String(impact.basePct),
                                            })}
                                    </span>
                                  </div>

                                  <ul className="space-y-2">
                                    {blocks.map((block) => {
                                      const key = weeklyBlockKey(block);
                                      const draft = weeklyDrafts[key] ?? {
                                        selected: true,
                                        day: block.day,
                                        startTime: block.startTime,
                                        durationMinutes: block.durationMinutes,
                                        edited: false,
                                        applied: false,
                                        error: null,
                                      };
                                      const durationOptions: number[] = TODO_DURATION_PRESETS.includes(
                                        draft.durationMinutes as (typeof TODO_DURATION_PRESETS)[number],
                                      )
                                        ? [...TODO_DURATION_PRESETS]
                                        : [...TODO_DURATION_PRESETS, draft.durationMinutes].sort((a, b) => a - b);

                                      return (
                                        <ProposalSurface
                                          as="li"
                                          key={key}
                                          proposed={!draft.applied}
                                          data-testid={`my-work-weekly-block-${key}`}
                                          className="space-y-2 rounded-lg p-3"
                                        >
                                          <div className="flex items-start gap-2">
                                            <div className="flex min-h-11 min-w-11 shrink-0 items-center justify-center">
                                              <Checkbox
                                                checked={draft.selected}
                                                disabled={draft.applied || applyWeeklyBatch.isPending}
                                                aria-label={t('weekly.selectBlockLabel', { title: block.title })}
                                                data-testid={`my-work-weekly-block-check-${key}`}
                                                onCheckedChange={(checked) =>
                                                  setWeeklyDrafts((prev) => ({
                                                    ...prev,
                                                    [key]: { ...(prev[key] ?? draft), selected: Boolean(checked) },
                                                  }))
                                                }
                                              />
                                            </div>
                                            <div className="min-w-0 flex-1 space-y-1.5">
                                              <div className="flex flex-wrap items-center justify-between gap-2">
                                                <span className="font-medium text-foreground">{block.title}</span>
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                  <Badge
                                                    variant={block.kind === 'task' ? 'secondary' : 'outline'}
                                                    data-testid={`my-work-weekly-block-kind-${key}`}
                                                  >
                                                    {block.kind === 'task'
                                                      ? block.projectName
                                                        ? t('weekly.teamTaskWithProject', { project: block.projectName })
                                                        : t('weekly.teamTask')
                                                      : t('weekly.personalTodo')}
                                                  </Badge>
                                                  {draft.applied ? (
                                                    <Badge variant="outline" data-testid={`my-work-weekly-block-applied-${key}`}>
                                                      {t('applied')}
                                                    </Badge>
                                                  ) : !draft.edited ? (
                                                    <Badge variant={weeklyResult.ai === 'vy' ? 'proposal' : 'secondary'}>
                                                      {t('proposalMark')}
                                                    </Badge>
                                                  ) : null}
                                                </div>
                                              </div>
                                              {block.reason && (
                                                <p className="text-xs text-muted-foreground">{block.reason}</p>
                                              )}
                                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                                <DateInput
                                                  aria-label={t('weekly.blockDayLabel', { title: block.title })}
                                                  value={draft.day}
                                                  min={weeklyResult.today}
                                                  disabled={draft.applied || applyWeeklyBatch.isPending}
                                                  inputClassName="text-xs max-md:min-h-11"
                                                  onChange={(nextDay) =>
                                                    setWeeklyDrafts((prev) => ({
                                                      ...prev,
                                                      [key]: { ...(prev[key] ?? draft), day: nextDay, edited: true, error: null },
                                                    }))
                                                  }
                                                />
                                                <TimeInput
                                                  aria-label={t('weekly.blockTimeLabel', { title: block.title })}
                                                  value={draft.startTime}
                                                  disabled={draft.applied || applyWeeklyBatch.isPending}
                                                  className="w-28"
                                                  inputClassName="text-xs max-md:min-h-11"
                                                  onChange={(nextTime) =>
                                                    setWeeklyDrafts((prev) => ({
                                                      ...prev,
                                                      [key]: { ...(prev[key] ?? draft), startTime: nextTime, edited: true, error: null },
                                                    }))
                                                  }
                                                />
                                                <NativeSelect
                                                  size="sm"
                                                  aria-label={t('weekly.blockDurationLabel', { title: block.title })}
                                                  value={String(draft.durationMinutes)}
                                                  disabled={draft.applied || applyWeeklyBatch.isPending}
                                                  className="max-md:min-h-11"
                                                  data-testid={`my-work-weekly-block-duration-${key}`}
                                                  onChange={(e) => {
                                                    const mins = Number(e.target.value);
                                                    if (!Number.isFinite(mins)) return;
                                                    setWeeklyDrafts((prev) => ({
                                                      ...prev,
                                                      [key]: { ...(prev[key] ?? draft), durationMinutes: mins, edited: true, error: null },
                                                    }));
                                                  }}
                                                >
                                                  {durationOptions.map((m) => (
                                                    <NativeSelectOption key={m} value={m}>
                                                      {tt('timeblock.presetMinutes', { minutes: m })}
                                                    </NativeSelectOption>
                                                  ))}
                                                </NativeSelect>
                                              </div>
                                              {draft.error && <ErrorText>{draft.error}</ErrorText>}
                                            </div>
                                          </div>
                                        </ProposalSurface>
                                      );
                                    })}
                                  </ul>
                                </div>
                              );
                            })}

                            <div className="flex justify-end">
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11 w-full sm:w-auto"
                                loading={applyWeeklyBatch.isPending}
                                disabled={
                                  selectedWeeklyCount === 0 ||
                                  weeklyPlanMutation.isPending ||
                                  applyWeeklyBatch.isPending
                                }
                                onClick={() => applyWeeklyBatch.mutate()}
                                data-testid="my-work-weekly-apply-batch"
                              >
                                {applyWeeklyBatch.isPending
                                  ? t('weekly.applyingSelected')
                                  : selectedWeeklyCount > 0
                                    ? t('weekly.applySelected', { count: String(selectedWeeklyCount) })
                                    : t('weekly.applySelectedEmpty')}
                              </Button>
                            </div>
                          </div>
                        )}

                        {weeklyResult.reschedules.length > 0 && (
                          <div className="space-y-2 rounded-lg border border-border bg-card p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h3 className="text-xs font-semibold text-foreground">{t('weekly.reschedulesHeading')}</h3>
                              {remainingWeeklyReschedules > 0 && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  className="min-h-11"
                                  loading={applyWeeklyReschedules.isPending}
                                  disabled={weeklyPlanMutation.isPending || applyWeeklyReschedules.isPending}
                                  onClick={() => applyWeeklyReschedules.mutate()}
                                  data-testid="my-work-weekly-reschedule-apply-all"
                                >
                                  {t('weekly.applyAllReschedules', { count: String(remainingWeeklyReschedules) })}
                                </Button>
                              )}
                            </div>
                            <ul className="space-y-2" data-testid="my-work-weekly-reschedule-list">
                              {weeklyResult.reschedules.map((item) => {
                                const draft = weeklyRescheduleDrafts[item.todoId] ?? {
                                  dueOn: item.dueOn,
                                  edited: false,
                                  applied: false,
                                  error: null,
                                };
                                return (
                                  <ProposalSurface
                                    as="li"
                                    key={item.todoId}
                                    proposed={!draft.applied}
                                    data-testid={`my-work-weekly-reschedule-${item.todoId}`}
                                    className="space-y-2 rounded-lg p-3"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="font-medium text-foreground">{item.title}</span>
                                      {draft.applied ? (
                                        <Badge variant="outline">{t('applied')}</Badge>
                                      ) : (
                                        <Badge variant={weeklyResult.ai === 'vy' ? 'proposal' : 'secondary'}>
                                          {t('proposalMark')}
                                        </Badge>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                      {item.currentDueOn && (
                                        <span>{t('previousDue', { due: f.date(item.currentDueOn) })}</span>
                                      )}
                                      {item.reason && <span>{item.reason}</span>}
                                    </div>
                                    <DateInput
                                      aria-label={t('newDateLabel', { title: item.title })}
                                      value={draft.dueOn}
                                      min={weeklyResult.today}
                                      disabled={draft.applied || applyWeeklyReschedules.isPending}
                                      inputClassName="text-xs max-md:min-h-11"
                                      onChange={(nextDueOn) =>
                                        setWeeklyRescheduleDrafts((prev) => ({
                                          ...prev,
                                          [item.todoId]: { ...(prev[item.todoId] ?? draft), dueOn: nextDueOn, edited: true },
                                        }))
                                      }
                                    />
                                    {draft.error && <ErrorText>{draft.error}</ErrorText>}
                                  </ProposalSurface>
                                );
                              })}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            aria-label={t('close')}
            onClick={handleClose}
            data-testid="my-work-vy-close-btn"
          >
            {common('close')}
          </Button>
          {mode === 'daily' && statusReady && blocked === null && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={planMutation.isPending}
              disabled={planMutation.isPending || isApplying}
              onClick={() => planMutation.mutate()}
              data-testid="my-work-vy-rerun-btn"
            >
              {t('rerun')}
            </Button>
          )}
          {mode === 'weekly' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={weeklyPlanMutation.isPending}
              disabled={weeklyPlanMutation.isPending || isApplying}
              onClick={() => weeklyPlanMutation.mutate()}
              data-testid="my-work-weekly-rerun-btn"
            >
              {t('rerun')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
