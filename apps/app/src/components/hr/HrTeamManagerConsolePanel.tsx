// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 29 (S29-2, #9077): Unified L1 Team Manager Console UI panel on /hr/my
// (department switcher + delegation badge, 4 KPIs, 14-day coverage risk strip,
// filterable unified L1 queue with clean-group batch approve + single approve/reject,
// OT cap watch >= 80%, and inline zero-PII metered Ly coverage advisor).
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  startTransition,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_TEAM_MANAGER_QUEUE_KINDS,
  type HrApprovalHubKind,
  type HrTeamManagerAiMode,
  type HrTeamManagerConsoleAiStatusResult,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerCoverageAdviseResult,
  type HrTeamManagerCoverageRiskLevel,
  type HrTeamManagerDepartmentMeta,
  type HrTeamManagerOtWatchStatus,
  type HrTeamManagerQueueItem,
  type HrTeamManagerQueueKind,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText, LoadError, Notice } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const MAX_BATCH_DECIDE_ITEMS = 100;

const STACKED_TABLE_CLASS =
  'min-w-0 md:min-w-[680px] [&_td]:whitespace-normal ' +
  'max-md:[&_thead]:hidden max-md:[&_tbody]:block max-md:[&_tbody]:space-y-2.5 ' +
  'max-md:[&_tr]:block max-md:[&_tr]:rounded-lg max-md:[&_tr]:border max-md:[&_tr]:border-border max-md:[&_tr]:bg-card max-md:[&_tr]:p-3 ' +
  'max-md:[&_tbody_tr:last-child]:border-b ' +
  'max-md:[&_td]:block max-md:[&_td]:px-0 max-md:[&_td]:py-1 max-md:[&_td]:text-left ' +
  'max-md:[&_td[data-label]:not(:empty)]:before:mb-0.5 max-md:[&_td[data-label]:not(:empty)]:before:block max-md:[&_td[data-label]:not(:empty)]:before:text-xs max-md:[&_td[data-label]:not(:empty)]:before:font-medium max-md:[&_td[data-label]:not(:empty)]:before:text-muted-foreground max-md:[&_td[data-label]:not(:empty)]:before:content-[attr(data-label)]';

export type TeamQueueCategoryFilter = 'all' | HrTeamManagerQueueKind;
export type TeamQueueReadinessFilter = 'all' | 'clean' | 'review';

const CATEGORY_FILTER_OPTIONS: readonly TeamQueueCategoryFilter[] = [
  'all',
  ...HR_TEAM_MANAGER_QUEUE_KINDS,
];

const READINESS_FILTER_OPTIONS: readonly TeamQueueReadinessFilter[] = [
  'all',
  'clean',
  'review',
];

const RISK_BADGE_VARIANT: Record<
  HrTeamManagerCoverageRiskLevel,
  'success' | 'warning' | 'destructive'
> = {
  normal: 'success',
  watch: 'warning',
  risk: 'destructive',
};

const OT_STATUS_BADGE_VARIANT: Record<
  HrTeamManagerOtWatchStatus,
  'warning' | 'destructive'
> = {
  warning: 'warning',
  exceeded: 'destructive',
};

function aiModeBadgeVariant(mode: HrTeamManagerAiMode): 'proposal' | 'warning' | 'secondary' {
  if (mode === 'used') return 'proposal';
  if (mode === 'over_budget') return 'warning';
  return 'secondary';
}

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

function queueItemKey(item: Pick<HrTeamManagerQueueItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function doesItemOverlapDate(item: HrTeamManagerQueueItem, isoDate: string): boolean {
  return item.dateRange.startOn <= isoDate && item.dateRange.endOn >= isoDate;
}

export function filterTeamQueueItems(
  items: readonly HrTeamManagerQueueItem[],
  filters: {
    category: TeamQueueCategoryFilter;
    readiness: TeamQueueReadinessFilter;
    coverageDate: string | null;
  },
): HrTeamManagerQueueItem[] {
  return items.filter((item) => {
    if (filters.category !== 'all' && item.kind !== filters.category) return false;
    if (filters.readiness === 'clean' && !item.cleanBatchEligible) return false;
    if (filters.readiness === 'review' && item.cleanBatchEligible) return false;
    if (filters.coverageDate !== null && !doesItemOverlapDate(item, filters.coverageDate)) {
      return false;
    }
    return true;
  });
}

export interface CleanBatchSummary {
  cleanItems: HrTeamManagerQueueItem[];
  cleanCount: number;
  selfBlockedCount: number;
  overlapCount: number;
  otCapRiskCount: number;
  excludedCount: number;
}

export function isCleanBatchItem(item: HrTeamManagerQueueItem): boolean {
  return (
    item.cleanBatchEligible &&
    !item.isSelfBlocked &&
    !item.hasCoverageOverlap &&
    !item.exceedsOtCap
  );
}

export function buildCleanBatchSummary(
  items: readonly HrTeamManagerQueueItem[],
): CleanBatchSummary {
  const cleanItems = items.filter(isCleanBatchItem);
  const excludedItems = items.filter((item) => !isCleanBatchItem(item));
  return {
    cleanItems,
    cleanCount: cleanItems.length,
    selfBlockedCount: excludedItems.filter((item) => item.isSelfBlocked).length,
    overlapCount: excludedItems.filter((item) => item.hasCoverageOverlap).length,
    otCapRiskCount: excludedItems.filter((item) => item.exceedsOtCap).length,
    excludedCount: excludedItems.length,
  };
}

function coverageDaySurfaceClass(
  riskLevel: HrTeamManagerCoverageRiskLevel,
  selected: boolean,
): string {
  // Keep every day tile on solid bg-card with semantic left border accents so warning/destructive
  // badges and secondary metrics never stack translucent tints below WCAG 2.2 AA contrast (#9078).
  const riskAccent =
    riskLevel === 'risk'
      ? 'border-l-4 border-l-destructive dark:border-l-destructive'
      : riskLevel === 'watch'
        ? 'border-l-4 border-l-warning dark:border-l-warning'
        : '';
  if (selected) {
    return `border-primary bg-card ring-2 ring-primary/40 hover:bg-muted/30 dark:border-primary dark:bg-card dark:hover:bg-muted/40 ${riskAccent}`.trim();
  }
  if (riskLevel === 'risk') {
    return `border-destructive/50 bg-card hover:bg-muted/30 dark:border-destructive/50 dark:bg-card dark:hover:bg-muted/40 ${riskAccent}`;
  }
  if (riskLevel === 'watch') {
    return `border-warning/50 bg-card hover:bg-muted/30 dark:border-warning/50 dark:bg-card dark:hover:bg-muted/40 ${riskAccent}`;
  }
  return 'border-border bg-card hover:bg-muted/40 dark:border-border dark:bg-card dark:hover:bg-muted/40';
}

function attentionFlagBadgeVariant(flag: string): 'destructive' | 'warning' | 'outline' {
  if (
    flag === 'exceeds_annual_ot_cap' ||
    flag === 'exceeds_monthly_ot_cap' ||
    flag === 'exceeds_daily_ot_cap'
  ) {
    return 'destructive';
  }
  if (flag === 'team_overlap' || flag === 'near_annual_ot_cap' || flag === 'correction_unmatched') {
    return 'warning';
  }
  return 'outline';
}

export function applyOptimisticTeamConsoleDecision(
  current: HrTeamManagerConsoleResult,
  decidedKeys: ReadonlySet<string>,
): HrTeamManagerConsoleResult {
  if (decidedKeys.size === 0 || current.pendingQueue.length === 0) return current;
  const removedItems = current.pendingQueue.filter((item) => decidedKeys.has(queueItemKey(item)));
  if (removedItems.length === 0) return current;

  const nextQueue = current.pendingQueue.filter((item) => !decidedKeys.has(queueItemKey(item)));
  const removedCleanCount = removedItems.filter(isCleanBatchItem).length;
  const removedByDept = new Map<string, number>();
  for (const item of removedItems) {
    removedByDept.set(item.departmentId, (removedByDept.get(item.departmentId) ?? 0) + 1);
  }

  return {
    ...current,
    kpis: {
      ...current.kpis,
      pendingCount: Math.max(0, current.kpis.pendingCount - removedItems.length),
      cleanBatchEligibleCount: Math.max(
        0,
        current.kpis.cleanBatchEligibleCount - removedCleanCount,
      ),
    },
    departments: current.departments.map((dept) => {
      const dec = removedByDept.get(dept.id) ?? 0;
      return dec > 0 ? { ...dept, pendingCount: Math.max(0, dept.pendingCount - dec) } : dept;
    }),
    pendingQueue: nextQueue,
  };
}

export interface CoverageScrollFade {
  start: boolean;
  end: boolean;
}

export function computeCoverageScrollFade(metrics: {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}): CoverageScrollFade {
  const maxScroll = metrics.scrollWidth - metrics.clientWidth;
  if (maxScroll <= 4) {
    return { start: false, end: false };
  }
  return {
    start: metrics.scrollLeft > 4,
    end: metrics.scrollLeft < maxScroll - 4,
  };
}

export function buildCoverageScrollMask(fade: CoverageScrollFade): CSSProperties | undefined {
  if (!fade.start && !fade.end) return undefined;
  const startStop = fade.start ? 'transparent 0, var(--foreground) 24px' : 'var(--foreground) 0';
  const endStop = fade.end
    ? 'var(--foreground) calc(100% - 24px), transparent 100%'
    : 'var(--foreground) 100%';
  const mask = `linear-gradient(to right, ${startStop}, ${endStop})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

function HrTeamManagerConsoleSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <Card
      className="block min-w-0 space-y-5 p-4 print:hidden"
      aria-busy="true"
      data-testid="hr-team-manager-console-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-2">
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-3.5 w-72 max-w-full" />
        </div>
        <Skeleton className="h-11 w-24 rounded-md" />
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <Skeleton key={idx} className="h-20 w-full rounded-md" />
        ))}
      </div>
      <div className="flex min-w-0 gap-2 overflow-hidden">
        {[0, 1, 2, 3, 4, 5].map((idx) => (
          <Skeleton key={idx} className="h-24 w-36 shrink-0 rounded-lg" />
        ))}
      </div>
      <Skeleton className="h-44 w-full rounded-md" />
    </Card>
  );
}

type DecisionFeedback = {
  mode: 'single_approve' | 'single_reject' | 'clean_batch';
  count: number;
};

export interface HrTeamManagerConsolePanelProps {
  dataOverride?: HrTeamManagerConsoleResult | undefined;
  aiStatusOverride?: HrTeamManagerConsoleAiStatusResult | undefined;
  errorOverride?: unknown;
  initialAdviseOverride?: HrTeamManagerCoverageAdviseResult | null | undefined;
  enabled?: boolean | undefined;
  expectManagerConsole?: boolean | undefined;
}

export function HrTeamManagerConsolePanel({
  dataOverride,
  aiStatusOverride,
  errorOverride,
  initialAdviseOverride,
  enabled = true,
  expectManagerConsole = false,
}: HrTeamManagerConsolePanelProps) {
  const uid = useId();
  const t = useTranslations('hrMy.teamManagerConsole');
  const f = useFormat();
  const lang = useLocale() === 'en' ? 'en' : 'vi';

  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>(
    dataOverride?.selectedDepartmentId ?? '',
  );
  const [categoryFilter, setCategoryFilter] = useState<TeamQueueCategoryFilter>('all');
  const [readinessFilter, setReadinessFilter] = useState<TeamQueueReadinessFilter>('all');
  const [selectedCoverageDate, setSelectedCoverageDate] = useState<string | null>(null);
  const [cleanConfirmOpen, setCleanConfirmOpen] = useState(false);
  const [batchNote, setBatchNote] = useState('');
  const [rejectingItemKey, setRejectingItemKey] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [decisionFeedback, setDecisionFeedback] = useState<DecisionFeedback | null>(null);
  const [knownDepartments, setKnownDepartments] = useState<HrTeamManagerDepartmentMeta[]>(
    () => dataOverride?.departments ?? [],
  );

  const scopeKey = `${selectedDepartmentId}:${lang}`;
  const scopeKeyRef = useRef(scopeKey);
  const scopeEpochRef = useRef(0);
  const adviseReqRef = useRef(0);
  const mountedRef = useRef(true);
  const coverageStripRef = useRef<HTMLDivElement | null>(null);
  const [coverageFade, setCoverageFade] = useState<CoverageScrollFade>({
    start: false,
    end: false,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateCoverageScrollFade = useCallback(() => {
    const el = coverageStripRef.current;
    if (!el) return;
    const next = computeCoverageScrollFade(el);
    setCoverageFade((cur) =>
      cur.start === next.start && cur.end === next.end ? cur : next,
    );
  }, []);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
    adviseReqRef.current += 1;
  }, [scopeKey]);

  const [adviseState, setAdviseState] = useState<{
    scopeKey: string;
    data: HrTeamManagerCoverageAdviseResult;
  } | null>(initialAdviseOverride ? { scopeKey, data: initialAdviseOverride } : null);

  const consoleInput = selectedDepartmentId ? { departmentId: selectedDepartmentId } : {};
  const consoleQueryKey = orpc.hr.team.managerConsole.read.queryOptions({
    input: consoleInput,
  }).queryKey;

  const formatFeedbackMessage = (mode: DecisionFeedback['mode'], processedCount: number): string => {
    const count = f.number(processedCount);
    if (mode === 'clean_batch') {
      return t('batch.cleanBatchApprovedNotice', { count });
    }
    if (mode === 'single_reject') {
      return t('batch.singleRejectedNotice', { count });
    }
    return t('batch.singleApprovedNotice', { count });
  };

  const consoleQ = useQuery({
    ...orpc.hr.team.managerConsole.read.queryOptions({ input: consoleInput }),
    ...ONCE,
    gcTime: 0,
    placeholderData: keepPreviousData,
    enabled: enabled && dataOverride === undefined && errorOverride === undefined,
  });

  const data = dataOverride ?? consoleQ.data;
  const queryError = errorOverride ?? consoleQ.error;
  const isSwitchingScope = dataOverride === undefined && consoleQ.isPlaceholderData;
  const managesTeam = data?.managesTeam === true;

  useEffect(() => {
    if (!data) return;
    if (!data.managesTeam) {
      setKnownDepartments([]);
      return;
    }
    if (data.departments.length > 0) {
      setKnownDepartments(data.departments);
    }
  }, [data]);

  const aiStatusQ = useQuery({
    ...orpc.hr.team.managerConsole.aiStatus.queryOptions({ input: consoleInput }),
    ...ONCE,
    gcTime: 0,
    enabled:
      enabled &&
      managesTeam &&
      aiStatusOverride === undefined &&
      dataOverride === undefined &&
      errorOverride === undefined,
  });

  const aiStatus = aiStatusOverride ?? aiStatusQ.data;

  const invalidateRelatedQueries = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.managerConsole.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.approvals.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.leaveRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.shifts.key() }),
    ]);

  const batchDecideMut = useMutation({
    mutationFn: async (vars: {
      items: Array<{ kind: HrApprovalHubKind; id: string }>;
      decision: 'approve' | 'reject';
      note?: string;
      mode: DecisionFeedback['mode'];
      itemKey?: string;
    }) =>
      client.hr.approvals.batchDecide({
        items: vars.items,
        decision: vars.decision,
        ...(vars.note ? { note: vars.note } : {}),
      }),
    onMutate: async (vars) => {
      const scopeEpoch = scopeEpochRef.current;
      const startedOrg = getCurrentOrg();
      const wasCleanConfirmOpen = cleanConfirmOpen;
      const previousRejectingItemKey = rejectingItemKey;
      setCleanConfirmOpen(false);
      setRejectingItemKey(null);

      if (isSwitchingScope || dataOverride !== undefined) {
        return {
          previousConsole: undefined as HrTeamManagerConsoleResult | undefined,
          targetQueryKey: null as typeof consoleQueryKey | null,
          scopeEpoch,
          startedOrg,
          wasCleanConfirmOpen,
          previousRejectingItemKey,
        };
      }

      await queryClient.cancelQueries({ queryKey: orpc.hr.team.managerConsole.read.key() });
      // Never write into shared query cache if an org switch cleared & moved tenants mid-flight.
      if (getCurrentOrg() !== startedOrg) {
        return {
          previousConsole: undefined as HrTeamManagerConsoleResult | undefined,
          targetQueryKey: null as typeof consoleQueryKey | null,
          scopeEpoch,
          startedOrg,
          wasCleanConfirmOpen,
          previousRejectingItemKey,
        };
      }
      const previousConsole =
        queryClient.getQueryData<HrTeamManagerConsoleResult>(consoleQueryKey);
      if (previousConsole) {
        const decidedKeys = new Set(vars.items.map((item) => `${item.kind}:${item.id}`));
        queryClient.setQueryData(
          consoleQueryKey,
          applyOptimisticTeamConsoleDecision(previousConsole, decidedKeys),
        );
      }

      return {
        previousConsole,
        targetQueryKey: consoleQueryKey,
        scopeEpoch,
        startedOrg,
        wasCleanConfirmOpen,
        previousRejectingItemKey,
      };
    },
    onError: (err, _vars, context) => {
      const sameOrg = !context || context.startedOrg === getCurrentOrg();
      if (
        mountedRef.current &&
        context &&
        context.startedOrg === getCurrentOrg() &&
        context.previousConsole !== undefined &&
        context.targetQueryKey
      ) {
        queryClient.setQueryData(context.targetQueryKey, context.previousConsole);
      }
      if (sameOrg && context && context.scopeEpoch === scopeEpochRef.current) {
        if (context.wasCleanConfirmOpen) {
          setCleanConfirmOpen(true);
        }
        if (context.previousRejectingItemKey) {
          setRejectingItemKey(context.previousRejectingItemKey);
        }
      }
      if (sameOrg) {
        toast(t('batch.actionFailedToast', { message: errorMessage(err) }), 'error');
      }
    },
    onSuccess: (res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (context && context.scopeEpoch === scopeEpochRef.current) {
        setCleanConfirmOpen(false);
        setBatchNote('');
        setRejectingItemKey(null);
        setRejectReason('');
        adviseReqRef.current += 1;
        setAdviseState(null);
        setDecisionFeedback({ mode: vars.mode, count: res.processedCount });
      }
      toast(formatFeedbackMessage(vars.mode, res.processedCount), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await invalidateRelatedQueries();
    },
  });

  const adviseMut = useMutation({
    mutationFn: async (vars: {
      departmentId: string;
      asOfDate: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
      orgSlug: string | null;
    }) =>
      client.hr.team.managerConsole.adviseCoverage({
        ...(vars.departmentId ? { departmentId: vars.departmentId } : {}),
        asOfDate: vars.asOfDate,
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (
        vars.orgSlug !== getCurrentOrg() ||
        vars.requestId !== adviseReqRef.current ||
        vars.scopeKey !== scopeKeyRef.current
      ) {
        return;
      }
      setAdviseState({ scopeKey: vars.scopeKey, data: res });
    },
  });

  const adviseResult =
    adviseState && adviseState.scopeKey === scopeKey ? adviseState.data : null;
  const adviseError =
    adviseMut.error && adviseMut.variables?.scopeKey === scopeKey ? adviseMut.error : undefined;
  const advisingThisScope =
    adviseMut.isPending && adviseMut.variables?.scopeKey === scopeKey;

  const filteredQueue = useMemo(() => {
    if (!data) return [];
    return filterTeamQueueItems(data.pendingQueue, {
      category: categoryFilter,
      readiness: readinessFilter,
      coverageDate: selectedCoverageDate,
    });
  }, [categoryFilter, data, readinessFilter, selectedCoverageDate]);

  const cleanBatch = useMemo(
    () => buildCleanBatchSummary(data?.pendingQueue ?? []),
    [data?.pendingQueue],
  );

  const categoryCounts = useMemo(() => {
    const items = data?.pendingQueue ?? [];
    const counts: Record<TeamQueueCategoryFilter, number> = {
      all: items.length,
      leave_request: 0,
      overtime_request: 0,
      attendance_correction: 0,
      shift_swap: 0,
    };
    for (const item of items) {
      counts[item.kind] += 1;
    }
    return counts;
  }, [data?.pendingQueue]);

  const coverageMaskStyle = useMemo(() => buildCoverageScrollMask(coverageFade), [coverageFade]);

  useEffect(() => {
    const el = coverageStripRef.current;
    if (!el || !managesTeam) return;
    updateCoverageScrollFade();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateCoverageScrollFade);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data?.coverageStrip, managesTeam, updateCoverageScrollFade]);

  const mutationsDisabled = batchDecideMut.isPending || isSwitchingScope;

  const handleDepartmentChange = (nextDeptId: string) => {
    adviseReqRef.current += 1;
    setAdviseState(null);
    adviseMut.reset();
    setSelectedCoverageDate(null);
    setCleanConfirmOpen(false);
    setBatchNote('');
    setRejectingItemKey(null);
    setRejectReason('');
    setDecisionFeedback(null);
    batchDecideMut.reset();
    setSelectedDepartmentId(nextDeptId);
  };

  // If data failed to load (non-403) and no cached data exists, surface LoadError with retry
  // while keeping department recovery controls accessible so users are never trapped on a dept error.
  if (Boolean(queryError) && !data) {
    if (isForbiddenError(queryError) && errorOverride === undefined) {
      return null;
    }
    return (
      <Card
        className="block min-w-0 space-y-4 p-4 print:hidden"
        data-testid="hr-team-manager-console-panel"
      >
        {(knownDepartments.length > 1 || selectedDepartmentId !== '') && (
          <div className="flex flex-wrap items-end justify-between gap-2.5">
            {knownDepartments.length > 1 && (
              <div className="min-w-0 max-w-full space-y-1">
                <Label htmlFor={`${uid}-dept`}>{t('departmentLabel')}</Label>
                <NativeSelect
                  id={`${uid}-dept`}
                  value={selectedDepartmentId}
                  disabled={batchDecideMut.isPending}
                  className={`max-w-full ${PHONE_SELECT}`}
                  onChange={(ev) => handleDepartmentChange(ev.target.value)}
                  data-testid="hr-team-manager-console-dept-select"
                >
                  <NativeSelectOption value="">
                    {t('allDepartmentsOption', { count: f.number(knownDepartments.length) })}
                  </NativeSelectOption>
                  {knownDepartments.map((dept) => (
                    <NativeSelectOption key={dept.id} value={dept.id}>
                      {dept.viaDelegation
                        ? t('departmentOptionDelegated', {
                            name: dept.name,
                            pending: f.number(dept.pendingCount),
                          })
                        : t('departmentOption', {
                            name: dept.name,
                            pending: f.number(dept.pendingCount),
                          })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            {selectedDepartmentId !== '' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={batchDecideMut.isPending}
                className={`${PHONE_TARGET} min-h-11 min-w-11`}
                onClick={() => handleDepartmentChange('')}
                data-testid="hr-team-manager-console-reset-dept"
              >
                {t('allDepartmentsOption', { count: f.number(knownDepartments.length || 1) })}
              </Button>
            )}
          </div>
        )}
        <div data-testid="hr-team-manager-console-error">
          <LoadError
            error={queryError}
            refetch={consoleQ.refetch}
            isFetching={consoleQ.isFetching}
          />
        </div>
      </Card>
    );
  }

  // Managers expecting the console get a zero-CLS skeleton while the initial read settles;
  // ordinary non-managers still receive zero manager console markup or placeholder.
  if (!data && !queryError && expectManagerConsole && enabled && dataOverride === undefined && consoleQ.isPending) {
    return <HrTeamManagerConsoleSkeleton />;
  }

  // Ordinary non-managers and initial loading see zero manager console markup or noise.
  if (!data || !data.managesTeam) {
    return null;
  }

  const activeDept =
    data.selectedDepartmentId !== null
      ? (data.departments.find((d) => d.id === data.selectedDepartmentId) ?? null)
      : null;
  const delegatedDepts = data.departments.filter((d) => d.viaDelegation);
  const exceededOtCount = data.otCapWatch.filter((w) => w.status === 'exceeded').length;
  const cleanBatchPayloadItems = cleanBatch.cleanItems
    .slice(0, MAX_BATCH_DECIDE_ITEMS)
    .map((item) => item.approvalPayload);

  const handleRefresh = () => {
    adviseReqRef.current += 1;
    setAdviseState(null);
    adviseMut.reset();
    setDecisionFeedback(null);
    batchDecideMut.reset();
    void consoleQ.refetch();
    void aiStatusQ.refetch();
  };

  const flagLabel = (flag: string): string => {
    if (flag === 'team_overlap') return t('flags.team_overlap');
    if (flag === 'near_annual_ot_cap') return t('flags.near_annual_ot_cap');
    if (flag === 'exceeds_annual_ot_cap') return t('flags.exceeds_annual_ot_cap');
    if (flag === 'exceeds_monthly_ot_cap') return t('flags.exceeds_monthly_ot_cap');
    if (flag === 'exceeds_daily_ot_cap') return t('flags.exceeds_daily_ot_cap');
    if (flag === 'correction_unmatched') return t('flags.correction_unmatched');
    return flag;
  };

  const feedbackMessage = decisionFeedback
    ? formatFeedbackMessage(decisionFeedback.mode, decisionFeedback.count)
    : null;

  const focusSectionByTestId = (testId: string) => {
    if (typeof document === 'undefined') return;
    const el = document.querySelector(`[data-testid="${testId}"]`);
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    if (el && typeof (el as HTMLElement).focus === 'function') {
      (el as HTMLElement).focus({ preventScroll: true });
    }
  };

  const isPendingKpiActive =
    categoryFilter === 'all' && readinessFilter === 'all' && selectedCoverageDate === null;
  const isCleanKpiActive = readinessFilter === 'clean';

  return (
    <Card
      className="block min-w-0 space-y-5 p-4 print:hidden"
      aria-labelledby={`${uid}-title`}
      data-testid="hr-team-manager-console-panel"
    >
      {/* Header, Department Switcher & Delegation Badges */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={`${uid}-title`} className="text-base font-semibold text-balance text-foreground">
              {t('title')}
            </h2>
            {activeDept ? (
              <>
                <Badge
                  variant="outline"
                  className="h-auto max-w-full whitespace-normal text-left"
                  data-testid="hr-team-manager-console-active-dept"
                >
                  {activeDept.name}
                </Badge>
                <Badge variant="secondary" className="tabular-nums">
                  {t('headcountBadge', { count: f.number(activeDept.activeHeadcount) })}
                </Badge>
              </>
            ) : (
              <Badge
                variant="outline"
                className="h-auto max-w-full whitespace-normal text-left"
                data-testid="hr-team-manager-console-active-dept"
              >
                {t('allDepartmentsBadge', { count: f.number(data.departments.length) })}
              </Badge>
            )}

            {activeDept?.viaDelegation && (
              <Badge
                variant="brand"
                className="h-auto max-w-full whitespace-normal text-left"
                data-testid="hr-team-manager-console-delegation-badge"
              >
                {activeDept.delegatorName
                  ? t('delegatedFromBadge', { name: activeDept.delegatorName })
                  : t('delegatedActiveBadge')}
              </Badge>
            )}
            {!activeDept && delegatedDepts.length > 0 && (
              <Badge
                variant="brand"
                className="h-auto max-w-full whitespace-normal text-left"
                data-testid="hr-team-manager-console-delegation-badge"
              >
                {delegatedDepts.length === 1 && delegatedDepts[0]?.delegatorName
                  ? t('delegatedFromBadge', { name: delegatedDepts[0].delegatorName })
                  : t('delegatedMultiBadge', { count: f.number(delegatedDepts.length) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2.5">
          {data.departments.length > 1 && (
            <div className="min-w-0 max-w-full space-y-1">
              <Label htmlFor={`${uid}-dept`}>{t('departmentLabel')}</Label>
              <NativeSelect
                id={`${uid}-dept`}
                value={selectedDepartmentId}
                disabled={batchDecideMut.isPending}
                className={`max-w-full ${PHONE_SELECT}`}
                onChange={(ev) => handleDepartmentChange(ev.target.value)}
                data-testid="hr-team-manager-console-dept-select"
              >
                <NativeSelectOption value="">
                  {t('allDepartmentsOption', { count: f.number(data.departments.length) })}
                </NativeSelectOption>
                {data.departments.map((dept) => (
                  <NativeSelectOption key={dept.id} value={dept.id}>
                    {dept.viaDelegation
                      ? t('departmentOptionDelegated', {
                          name: dept.name,
                          pending: f.number(dept.pendingCount),
                        })
                      : t('departmentOption', {
                          name: dept.name,
                          pending: f.number(dept.pendingCount),
                        })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`${PHONE_TARGET} min-h-11 min-w-11 shrink-0`}
            loading={consoleQ.isFetching}
            onClick={handleRefresh}
            data-testid="hr-team-manager-console-refresh"
          >
            {t('refreshBtn')}
          </Button>
        </div>
      </div>

      {Boolean(queryError) && (
        <div data-testid="hr-team-manager-console-error">
          <LoadError
            error={queryError}
            refetch={consoleQ.refetch}
            isFetching={consoleQ.isFetching}
          />
        </div>
      )}

      {/* 4 KPI Summary Cards (flattened surface tiles with tactile press, <p> semantics preserved, & quick-filter actions) */}
      <div
        className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        data-testid="hr-team-manager-console-kpis"
      >
        <div
          className={cn(
            'relative min-w-0 rounded-md p-3.5 motion-safe:transition-[transform,background-color] motion-safe:duration-150 motion-safe:has-[>button:active]:scale-[0.98] has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring',
            isPendingKpiActive
              ? 'bg-muted/40 hover:bg-muted/55'
              : 'bg-muted/25 hover:bg-muted/45',
          )}
          data-testid="hr-team-manager-console-kpi-pending"
        >
          <button
            type="button"
            aria-pressed={isPendingKpiActive}
            aria-labelledby={`${uid}-kpi-pending-label ${uid}-kpi-pending-val`}
            onClick={() => {
              startTransition(() => {
                setCategoryFilter('all');
                setReadinessFilter('all');
                setSelectedCoverageDate(null);
              });
              focusSectionByTestId('hr-team-manager-console-queue-section');
            }}
            className="absolute inset-0 z-10 min-h-11 min-w-11 cursor-pointer rounded-md outline-none"
          />
          <p id={`${uid}-kpi-pending-label`} className="pointer-events-none text-xs text-muted-foreground">
            {t('kpis.pending')}
          </p>
          <p
            id={`${uid}-kpi-pending-val`}
            className="pointer-events-none mt-1 text-lg font-semibold text-foreground tabular-nums"
          >
            {f.number(data.kpis.pendingCount)}
          </p>
          <p className="pointer-events-none mt-1 text-xs text-muted-foreground tabular-nums">
            {t('kpis.pendingMeta', { count: f.number(activeDept ? 1 : data.departments.length) })}
          </p>
        </div>

        <div
          className={cn(
            'relative min-w-0 rounded-md p-3.5 motion-safe:transition-[transform,background-color,box-shadow] motion-safe:duration-150 motion-safe:has-[>button:active]:scale-[0.98] has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring',
            isCleanKpiActive
              ? 'bg-primary/5 ring-2 ring-primary/40'
              : 'bg-muted/25 hover:bg-muted/45',
          )}
          data-testid="hr-team-manager-console-kpi-clean"
        >
          <button
            type="button"
            aria-pressed={isCleanKpiActive}
            aria-labelledby={`${uid}-kpi-clean-label ${uid}-kpi-clean-val`}
            onClick={() =>
              startTransition(() =>
                setReadinessFilter((cur) => (cur === 'clean' ? 'all' : 'clean')),
              )
            }
            className="absolute inset-0 z-10 min-h-11 min-w-11 cursor-pointer rounded-md outline-none"
          />
          <p id={`${uid}-kpi-clean-label`} className="pointer-events-none text-xs text-muted-foreground">
            {t('kpis.cleanBatch')}
          </p>
          <p
            id={`${uid}-kpi-clean-val`}
            className={`pointer-events-none mt-1 text-lg font-semibold tabular-nums ${
              data.kpis.cleanBatchEligibleCount > 0 ? 'text-success' : 'text-foreground'
            }`}
          >
            {f.number(data.kpis.cleanBatchEligibleCount)}
          </p>
          <p className="pointer-events-none mt-1 text-xs text-muted-foreground">
            {t('kpis.cleanBatchMeta')}
          </p>
        </div>

        <div
          className="relative min-w-0 rounded-md bg-muted/25 p-3.5 hover:bg-muted/45 motion-safe:transition-[transform,background-color] motion-safe:duration-150 motion-safe:has-[>button:active]:scale-[0.98] has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring"
          data-testid="hr-team-manager-console-kpi-risk-days"
        >
          <button
            type="button"
            aria-labelledby={`${uid}-kpi-risk-label ${uid}-kpi-risk-val`}
            onClick={() => focusSectionByTestId('hr-team-manager-console-coverage-strip')}
            className="absolute inset-0 z-10 min-h-11 min-w-11 cursor-pointer rounded-md outline-none"
          />
          <p id={`${uid}-kpi-risk-label`} className="pointer-events-none text-xs text-muted-foreground">
            {t('kpis.riskDays')}
          </p>
          <p
            id={`${uid}-kpi-risk-val`}
            className={`pointer-events-none mt-1 text-lg font-semibold tabular-nums ${
              data.kpis.highRiskDaysCount > 0
                ? 'text-destructive'
                : data.kpis.watchDaysCount > 0
                  ? 'text-warning'
                  : 'text-foreground'
            }`}
          >
            {f.number(data.kpis.highRiskDaysCount)}
          </p>
          <p className="pointer-events-none mt-1 text-xs text-muted-foreground tabular-nums">
            {t('kpis.watchDaysMeta', { count: f.number(data.kpis.watchDaysCount) })}
          </p>
        </div>

        <div
          className="relative min-w-0 rounded-md bg-muted/25 p-3.5 hover:bg-muted/45 motion-safe:transition-[transform,background-color] motion-safe:duration-150 motion-safe:has-[>button:active]:scale-[0.98] has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring"
          data-testid="hr-team-manager-console-kpi-ot-watch"
        >
          <button
            type="button"
            aria-labelledby={`${uid}-kpi-ot-label ${uid}-kpi-ot-val`}
            onClick={() => focusSectionByTestId('hr-team-manager-console-ot-watch')}
            className="absolute inset-0 z-10 min-h-11 min-w-11 cursor-pointer rounded-md outline-none"
          />
          <p id={`${uid}-kpi-ot-label`} className="pointer-events-none text-xs text-muted-foreground">
            {t('kpis.otWatch')}
          </p>
          <p
            id={`${uid}-kpi-ot-val`}
            className={`pointer-events-none mt-1 text-lg font-semibold tabular-nums ${
              exceededOtCount > 0
                ? 'text-destructive'
                : data.kpis.otCapWatchCount > 0
                  ? 'text-warning'
                  : 'text-foreground'
            }`}
          >
            {f.number(data.kpis.otCapWatchCount)}
          </p>
          <p className="pointer-events-none mt-1 text-xs text-muted-foreground tabular-nums">
            {t('kpis.otWatchMeta', { exceeded: f.number(exceededOtCount) })}
          </p>
        </div>
      </div>

      {/* 14-Day Coverage Risk Strip */}
      <section
        className="min-w-0 space-y-2.5"
        aria-labelledby={`${uid}-coverage-heading`}
        data-testid="hr-team-manager-console-coverage-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${uid}-coverage-heading`} className="text-sm font-semibold text-balance text-foreground">
            {t('coverage.title')}
          </h3>
          {selectedCoverageDate !== null && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`${PHONE_TARGET} min-h-11`}
              onClick={() => startTransition(() => setSelectedCoverageDate(null))}
              data-testid="hr-team-manager-console-coverage-clear"
            >
              {t('coverage.clearDateFilter', { date: f.date(selectedCoverageDate) })}
            </Button>
          )}
        </div>

        {/* Parent draws keyboard focus ring cleanly so horizontal scroll-edge mask never clips focus edges */}
        <div className="rounded-md has-[>[data-testid='hr-team-manager-console-coverage-strip']:focus-visible]:ring-2 has-[>[data-testid='hr-team-manager-console-coverage-strip']:focus-visible]:ring-ring">
          <div
            ref={coverageStripRef}
            role="group"
            tabIndex={0}
            aria-label={t('coverage.regionAria')}
            onScroll={updateCoverageScrollFade}
            style={coverageMaskStyle}
            className="snap-x snap-proximity scroll-px-4 flex min-w-0 gap-2 overflow-x-auto rounded-sm pb-2 focus-visible:outline-none"
            data-testid="hr-team-manager-console-coverage-strip"
          >
            {data.coverageStrip.map((day) => {
              const isSelected = selectedCoverageDate === day.date;
              return (
                <Button
                  key={day.date}
                  type="button"
                  variant="outline"
                  aria-pressed={isSelected}
                  onClick={() =>
                    startTransition(() =>
                      setSelectedCoverageDate((cur) => (cur === day.date ? null : day.date)),
                    )
                  }
                  className={`snap-start h-auto min-h-11 min-w-[9rem] shrink-0 flex-col items-start justify-between gap-1.5 rounded-lg p-2.5 text-left whitespace-normal motion-safe:transition-[transform,background-color,border-color] motion-safe:duration-150 motion-safe:active:scale-[0.98] motion-reduce:transition-none ${coverageDaySurfaceClass(
                    day.riskLevel,
                    isSelected,
                  )}`}
                  data-testid={`hr-team-manager-console-day-${day.date}`}
                  data-day-alias={day.dayAlias}
                  data-risk-level={day.riskLevel}
                >
                <div className="flex w-full items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold text-foreground tabular-nums">
                    {day.dayAlias} · {f.date(day.date)}
                  </span>
                  <Badge variant={RISK_BADGE_VARIANT[day.riskLevel]}>
                    {t(`coverage.levels.${day.riskLevel}`)}
                  </Badge>
                </div>
                <div className="text-sm font-semibold text-foreground tabular-nums">
                  {t('coverage.ratioLabel', { pct: f.number(day.coveragePct) })}
                  {day.projectedCoveragePct < day.coveragePct && (
                    <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                      ({t('coverage.projectedLabel', { pct: f.number(day.projectedCoveragePct) })})
                    </span>
                  )}
                </div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  {t('coverage.countsLabel', {
                    approved: f.number(day.approvedAbsenceCount),
                    pending: f.number(day.pendingLeaveCount),
                  })}
                </div>
              </Button>
            );
          })}
          </div>
        </div>
      </section>

      {/* Filterable Unified L1 Approval Queue + Clean-Group Batch Approve */}
      <section
        tabIndex={-1}
        className="min-w-0 space-y-3 outline-none"
        aria-labelledby={`${uid}-queue-heading`}
        data-testid="hr-team-manager-console-queue-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id={`${uid}-queue-heading`} className="text-sm font-semibold text-balance text-foreground">
            {t('queue.title')}
          </h3>

          <Button
            type="button"
            variant="default"
            size="sm"
            className={`${PHONE_TARGET} h-auto min-h-11 whitespace-normal`}
            disabled={cleanBatch.cleanCount === 0 || mutationsDisabled}
            aria-expanded={cleanConfirmOpen}
            onClick={() => {
              setDecisionFeedback(null);
              batchDecideMut.reset();
              setCleanConfirmOpen((cur) => !cur);
            }}
            data-testid="hr-team-manager-console-approve-clean-btn"
          >
            {t('batch.approveCleanBtn', { count: f.number(cleanBatch.cleanCount) })}
          </Button>
        </div>

        {/* Filters */}
        <div className="space-y-2" data-testid="hr-team-manager-console-filters">
          <div
            role="group"
            aria-label={t('filters.categoryAria')}
            className="flex min-w-0 flex-wrap gap-2"
          >
            {CATEGORY_FILTER_OPTIONS.map((cat) => {
              const selected = categoryFilter === cat;
              return (
                <Button
                  key={cat}
                  type="button"
                  size="sm"
                  variant={selected ? 'default' : 'outline'}
                  aria-pressed={selected}
                  className={`${PHONE_TARGET} h-auto min-h-11 whitespace-normal`}
                  onClick={() => startTransition(() => setCategoryFilter(cat))}
                  data-testid={`hr-team-manager-console-filter-kind-${cat}`}
                >
                  {t(`filters.${cat}`, { count: f.number(categoryCounts[cat]) })}
                </Button>
              );
            })}
          </div>

          <SegmentedControl
            value={readinessFilter}
            onValueChange={(next) => startTransition(() => setReadinessFilter(next))}
            aria-label={t('filters.readinessAria')}
            className="flex h-auto max-w-full flex-wrap"
            data-testid="hr-team-manager-console-readiness-segmented"
          >
            {READINESS_FILTER_OPTIONS.map((opt) => {
              const count =
                opt === 'all'
                  ? data.pendingQueue.length
                  : opt === 'clean'
                    ? cleanBatch.cleanCount
                    : cleanBatch.excludedCount;
              const labelKey =
                opt === 'all'
                  ? 'filters.readinessAll'
                  : opt === 'clean'
                    ? 'filters.readinessClean'
                    : 'filters.readinessReview';
              return (
                <SegmentedControlItem
                  key={opt}
                  value={opt}
                  className="h-auto min-h-8 max-md:min-h-11 whitespace-normal py-1 text-left sm:text-center"
                  data-testid={`hr-team-manager-console-filter-readiness-${opt}`}
                >
                  {t(labelKey, { count: f.number(count) })}
                </SegmentedControlItem>
              );
            })}
          </SegmentedControl>
        </div>

        {selectedCoverageDate !== null && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-foreground"
            data-testid="hr-team-manager-console-date-filter-banner"
          >
            <span>
              {t('filters.dateBanner', {
                date: f.date(selectedCoverageDate),
                count: f.number(filteredQueue.length),
              })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`${PHONE_TARGET} min-h-11`}
              onClick={() => startTransition(() => setSelectedCoverageDate(null))}
              data-testid="hr-team-manager-console-show-all-dates"
            >
              {t('filters.showAllDatesBtn')}
            </Button>
          </div>
        )}

        {/* Explicit Human Confirmation Bar for Clean-Group Batch Approve */}
        {cleanConfirmOpen && cleanBatch.cleanCount > 0 && (
          <div
            role="group"
            aria-label={t('batch.confirmTitle')}
            className="space-y-3 rounded-lg border border-primary/40 bg-muted/30 p-3.5"
            data-testid="hr-team-manager-console-clean-confirm"
          >
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">{t('batch.confirmTitle')}</p>
              <p className="text-xs text-foreground">
                {t('batch.confirmSummary', {
                  clean: f.number(cleanBatchPayloadItems.length),
                  selfBlocked: f.number(cleanBatch.selfBlockedCount),
                  overlap: f.number(cleanBatch.overlapCount),
                  otRisk: f.number(cleanBatch.otCapRiskCount),
                })}
              </p>
              {cleanBatch.excludedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('batch.confirmExclusions', { excluded: f.number(cleanBatch.excludedCount) })}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${uid}-batch-note`} className="text-xs">
                {t('batch.noteLabel')}
              </Label>
              <Input
                id={`${uid}-batch-note`}
                type="text"
                value={batchNote}
                maxLength={500}
                placeholder={t('batch.notePlaceholder')}
                className="min-h-11 w-full"
                onChange={(ev) => setBatchNote(ev.target.value)}
                data-testid="hr-team-manager-console-batch-note"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                className={`${PHONE_TARGET} h-auto min-h-11 whitespace-normal`}
                loading={batchDecideMut.isPending && batchDecideMut.variables?.mode === 'clean_batch'}
                disabled={mutationsDisabled}
                onClick={() => {
                  const trimmed = batchNote.trim();
                  batchDecideMut.mutate({
                    items: cleanBatchPayloadItems,
                    decision: 'approve',
                    ...(trimmed ? { note: trimmed } : {}),
                    mode: 'clean_batch',
                  });
                }}
                data-testid="hr-team-manager-console-clean-confirm-submit"
              >
                {t('batch.confirmSubmitBtn', { count: f.number(cleanBatchPayloadItems.length) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`${PHONE_TARGET} min-h-11 min-w-11`}
                disabled={mutationsDisabled}
                onClick={() => {
                  setCleanConfirmOpen(false);
                  setBatchNote('');
                  batchDecideMut.reset();
                }}
                data-testid="hr-team-manager-console-clean-confirm-cancel"
              >
                {t('batch.cancelBtn')}
              </Button>
            </div>
          </div>
        )}

        {feedbackMessage && (
          <Notice>
            <span data-testid="hr-team-manager-console-decision-feedback">{feedbackMessage}</span>
          </Notice>
        )}

        {batchDecideMut.error && (
          <div data-testid="hr-team-manager-console-decision-error">
            <ErrorText>{errorMessage(batchDecideMut.error)}</ErrorText>
          </div>
        )}

        {filteredQueue.length === 0 ? (
          <p
            className="rounded-md border border-border bg-muted/20 p-3 text-sm text-muted-foreground"
            data-testid="hr-team-manager-console-queue-empty"
          >
            {t('queue.empty')}
          </p>
        ) : (
          <Table
            container={{
              role: 'group',
              tabIndex: 0,
              'aria-label': t('queue.tableAria'),
              className:
                'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            }}
            className={STACKED_TABLE_CLASS}
            data-testid="hr-team-manager-console-queue-table"
          >
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('queue.cols.employee')}</TableHead>
                <TableHead scope="col">{t('queue.cols.request')}</TableHead>
                <TableHead scope="col">{t('queue.cols.flags')}</TableHead>
                <TableHead scope="col">{t('queue.cols.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredQueue.map((item) => {
                const key = queueItemKey(item);
                const isRejecting = rejectingItemKey === key;
                const isCoverageMatch =
                  selectedCoverageDate !== null &&
                  doesItemOverlapDate(item, selectedCoverageDate);
                const extraFlags = item.attentionFlags.filter(
                  (flag) => !(flag === 'team_overlap' && item.hasCoverageOverlap),
                );
                const dateDisplay =
                  item.dateRange.startOn === item.dateRange.endOn
                    ? f.date(item.dateRange.startOn)
                    : t('queue.dateRange', {
                        start: f.date(item.dateRange.startOn),
                        end: f.date(item.dateRange.endOn),
                      });

                return (
                  <TableRow
                    key={key}
                    className={isCoverageMatch ? 'bg-primary/5' : undefined}
                    data-coverage-match={isCoverageMatch ? 'true' : undefined}
                    data-testid={`hr-team-manager-console-row-${item.id}`}
                  >
                    <TableCell data-label={t('queue.cols.employee')}>
                      <div className="space-y-1">
                        <div className="font-medium text-foreground">{item.employeeName}</div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          {item.employeeCode} · {item.departmentName}
                        </div>
                        {item.viaDelegation && (
                          <Badge variant="secondary" className="h-auto max-w-full whitespace-normal text-left">
                            {item.delegatorName
                              ? t('queue.delegatedBadge', { name: item.delegatorName })
                              : t('queue.delegatedGenericBadge')}
                          </Badge>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('queue.cols.request')}>
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{t(`kinds.${item.kind}`)}</Badge>
                          <span className="text-xs font-medium text-foreground tabular-nums">
                            {dateDisplay}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground">{item.summary}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {f.dateTime(item.submittedAt)}
                        </p>
                      </div>
                    </TableCell>

                    <TableCell data-label={t('queue.cols.flags')}>
                      <div className="flex flex-wrap gap-1.5">
                        {item.isSelfBlocked && (
                          <Badge
                            variant="destructive"
                            className="h-auto max-w-full whitespace-normal text-left"
                            data-testid={`hr-team-manager-console-self-blocked-${item.id}`}
                          >
                            {t('queue.selfBlockedBadge')}
                          </Badge>
                        )}
                        {!item.isSelfBlocked && item.cleanBatchEligible && (
                          <Badge
                            variant="success"
                            data-testid={`hr-team-manager-console-clean-badge-${item.id}`}
                          >
                            {t('queue.cleanBadge')}
                          </Badge>
                        )}
                        {item.hasCoverageOverlap && (
                          <Badge variant="warning">{t('flags.team_overlap')}</Badge>
                        )}
                        {extraFlags.map((flag) => (
                          <Badge key={flag} variant={attentionFlagBadgeVariant(flag)}>
                            {flagLabel(flag)}
                          </Badge>
                        ))}
                        {isCoverageMatch && (
                          <Badge variant="brand">{t('queue.coverageMatchBadge')}</Badge>
                        )}
                      </div>
                    </TableCell>

                    <TableCell data-label={t('queue.cols.actions')}>
                      {item.isSelfBlocked ? (
                        <span
                          className="text-xs text-muted-foreground"
                          data-testid={`hr-team-manager-console-no-action-${item.id}`}
                        >
                          {t('queue.selfBlockedHint')}
                        </span>
                      ) : (
                        <div className="min-w-0 space-y-2">
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={`${PHONE_TARGET} min-h-11 min-w-11`}
                              loading={
                                batchDecideMut.isPending &&
                                batchDecideMut.variables?.mode === 'single_approve' &&
                                batchDecideMut.variables?.itemKey === key
                              }
                              disabled={mutationsDisabled}
                              onClick={() => {
                                setDecisionFeedback(null);
                                setRejectingItemKey(null);
                                batchDecideMut.mutate({
                                  items: [item.approvalPayload],
                                  decision: 'approve',
                                  mode: 'single_approve',
                                  itemKey: key,
                                });
                              }}
                              data-testid={`hr-team-manager-console-approve-${item.id}`}
                            >
                              {t('queue.approveBtn')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={`${PHONE_TARGET} min-h-11 min-w-11`}
                              disabled={mutationsDisabled}
                              aria-expanded={isRejecting}
                              onClick={() => {
                                setDecisionFeedback(null);
                                batchDecideMut.reset();
                                setRejectReason('');
                                setRejectingItemKey((cur) => (cur === key ? null : key));
                              }}
                              data-testid={`hr-team-manager-console-reject-${item.id}`}
                            >
                              {t('queue.rejectBtn')}
                            </Button>
                          </div>

                          {isRejecting && (
                            <div
                              className="min-w-0 space-y-2 rounded-md border border-border bg-muted/30 p-2.5"
                              data-testid={`hr-team-manager-console-reject-box-${item.id}`}
                            >
                              <Label htmlFor={`${uid}-reject-${item.id}`} className="text-xs">
                                {t('queue.rejectReasonLabel')}
                              </Label>
                              <Input
                                id={`${uid}-reject-${item.id}`}
                                type="text"
                                value={rejectReason}
                                maxLength={500}
                                placeholder={t('queue.rejectReasonPlaceholder')}
                                className="min-h-11 w-full"
                                onChange={(ev) => setRejectReason(ev.target.value)}
                                data-testid={`hr-team-manager-console-reject-reason-${item.id}`}
                              />
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  className={`${PHONE_TARGET} min-h-11 min-w-11`}
                                  loading={
                                    batchDecideMut.isPending &&
                                    batchDecideMut.variables?.mode === 'single_reject' &&
                                    batchDecideMut.variables?.itemKey === key
                                  }
                                  disabled={mutationsDisabled}
                                  onClick={() => {
                                    const trimmed = rejectReason.trim();
                                    batchDecideMut.mutate({
                                      items: [item.approvalPayload],
                                      decision: 'reject',
                                      ...(trimmed ? { note: trimmed } : {}),
                                      mode: 'single_reject',
                                      itemKey: key,
                                    });
                                  }}
                                  data-testid={`hr-team-manager-console-reject-confirm-${item.id}`}
                                >
                                  {t('queue.rejectConfirmBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={`${PHONE_TARGET} min-h-11 min-w-11`}
                                  disabled={mutationsDisabled}
                                  onClick={() => {
                                    setRejectingItemKey(null);
                                    setRejectReason('');
                                  }}
                                  data-testid={`hr-team-manager-console-reject-cancel-${item.id}`}
                                >
                                  {t('queue.rejectCancelBtn')}
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </section>

      {/* OT Cap Watch List (>= 80% Annual OT Cap) */}
      <section
        tabIndex={-1}
        className="min-w-0 space-y-2.5 border-t border-border pt-4 outline-none"
        aria-labelledby={`${uid}-ot-heading`}
        data-testid="hr-team-manager-console-ot-watch"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${uid}-ot-heading`} className="text-sm font-semibold text-balance text-foreground">
            {t('otWatch.title')}
          </h3>
          <Badge variant={data.otCapWatch.length > 0 ? 'warning' : 'outline'} className="tabular-nums">
            {f.number(data.otCapWatch.length)}
          </Badge>
        </div>

        {data.otCapWatch.length === 0 ? (
          <p
            className="rounded-md bg-muted/30 p-3 text-sm text-muted-foreground"
            data-testid="hr-team-manager-console-ot-watch-empty"
          >
            {t('otWatch.empty')}
          </p>
        ) : (
          <Table
            container={{
              role: 'group',
              tabIndex: 0,
              'aria-label': t('otWatch.tableAria'),
              className:
                'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            }}
            className={STACKED_TABLE_CLASS}
            data-testid="hr-team-manager-console-ot-table"
          >
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('otWatch.cols.employee')}</TableHead>
                <TableHead scope="col" className="text-right">
                  {t('otWatch.cols.hours')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('otWatch.cols.utilization')}
                </TableHead>
                <TableHead scope="col">{t('otWatch.cols.status')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.otCapWatch.map((watch) => (
                <TableRow
                  key={watch.employeeId}
                  data-testid={`hr-team-manager-console-ot-row-${watch.employeeId}`}
                >
                  <TableCell data-label={t('otWatch.cols.employee')}>
                    <div className="font-medium text-foreground">{watch.employeeName}</div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {watch.employeeCode} · {watch.departmentName}
                    </div>
                  </TableCell>
                  <TableCell
                    data-label={t('otWatch.cols.hours')}
                    className="text-right tabular-nums"
                  >
                    {t('otWatch.hoursRatio', {
                      ytd: watch.ytdHours,
                      cap: f.number(watch.annualCapHours),
                    })}
                  </TableCell>
                  <TableCell
                    data-label={t('otWatch.cols.utilization')}
                    className="text-right font-semibold tabular-nums"
                  >
                    {t('otWatch.utilizationPct', { pct: f.number(watch.utilizationPct) })}
                  </TableCell>
                  <TableCell data-label={t('otWatch.cols.status')}>
                    <Badge
                      variant={OT_STATUS_BADGE_VARIANT[watch.status]}
                      data-testid={`hr-team-manager-console-ot-status-${watch.employeeId}`}
                    >
                      {t(`otWatch.statuses.${watch.status}`)}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {/* Inline Zero-PII Ly Coverage Advisor */}
      <section
        className="min-w-0 space-y-3 border-t border-border pt-4"
        aria-labelledby={`${uid}-ly-heading`}
        data-testid="hr-team-manager-console-ly"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-md bg-muted/30 p-3.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <h3 id={`${uid}-ly-heading`} className="text-sm font-semibold text-balance text-foreground">
              {t('ly.title')}
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="outline"
                className="h-auto max-w-full whitespace-normal py-1 text-left"
                data-testid="hr-team-manager-console-privacy-badge"
              >
                {t('ly.privacyBadge')}
              </Badge>
            </div>
            <p
              className="text-xs text-muted-foreground"
              data-testid="hr-team-manager-console-human-notice"
            >
              {t('ly.humanNotice')}
            </p>
          </div>

          <Button
            type="button"
            size="sm"
            className={`${PHONE_TARGET} h-auto min-h-11 max-w-full shrink-0 whitespace-normal text-left`}
            loading={advisingThisScope}
            disabled={advisingThisScope || isSwitchingScope}
            onClick={() => {
              const requestId = ++adviseReqRef.current;
              adviseMut.mutate({
                departmentId: selectedDepartmentId,
                asOfDate: data.asOfDate,
                lang,
                scopeKey,
                requestId,
                orgSlug: getCurrentOrg(),
              });
            }}
            data-testid="hr-team-manager-console-ly-advise"
          >
            {advisingThisScope ? t('ly.advisingBtn') : t('ly.adviseBtn')}
          </Button>
        </div>

        {aiStatus && (aiStatus.aiStopped || aiStatus.aiBudgetSpent) && (
          <p
            className="rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-foreground"
            data-testid="hr-team-manager-console-ai-status-notice"
          >
            {aiStatus.aiStopped ? t('ly.aiStoppedHint') : t('ly.aiBudgetHint')}
          </p>
        )}

        {adviseError && (
          <div data-testid="hr-team-manager-console-ly-error">
            <ErrorText>{errorMessage(adviseError)}</ErrorText>
          </div>
        )}

        {adviseResult && (
          <div
            className="space-y-2.5 rounded-md bg-muted/30 p-3.5 text-sm"
            data-testid="hr-team-manager-console-ly-result"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                {t('ly.resultHeading')}
              </span>
              <Badge
                variant={aiModeBadgeVariant(adviseResult.ai)}
                data-testid="hr-team-manager-console-ly-mode"
              >
                {t(`ly.aiModes.${adviseResult.ai}`)}
              </Badge>
            </div>

            {adviseResult.ai !== 'used' ? (
              <Alert data-testid="hr-team-manager-console-ly-fallback-banner">
                <AlertTitle>{t('ly.fallbackTitle')}</AlertTitle>
                <AlertDescription>
                  {adviseResult.deterministicSummary || adviseResult.summary}
                </AlertDescription>
              </Alert>
            ) : (
              <p className="text-sm text-foreground">{adviseResult.summary}</p>
            )}

            {adviseResult.highlights.length > 0 && (
              <div>
                <p className="text-xs font-medium text-foreground">{t('ly.highlightsTitle')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {adviseResult.highlights.map((item, idx) => (
                    <li key={`${idx}-${item}`}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {adviseResult.nextActions.length > 0 && (
              <div>
                <p className="text-xs font-medium text-foreground">{t('ly.nextActionsTitle')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {adviseResult.nextActions.map((step, idx) => (
                    <li key={`${idx}-${step}`}>{step}</li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-xs text-muted-foreground">{t('ly.lyDisclaimer')}</p>
          </div>
        )}
      </section>
    </Card>
  );
}
