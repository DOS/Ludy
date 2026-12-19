// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 3 (#10315): Metered @Vy Scope-to-Plan Kickoff Advisor card for CRM-quote-linked projects.
// Lazy-mounted inside ProjectDetailView Inspector Sheet ONLY when Boolean(project.crmQuoteId).
// Zero queries on mount; fires orpc.projects.crmKickoffPlan.call only on explicit user click.
// Uses ProposalSurface + CoworkerAttribution (coworker="gm"), {gm} i18n placeholders, OKLCH semantic tokens,
// >= 44px touch targets (min-h-11), org/cache-epoch/request-seq stale-response guards, graceful MODULE_OFF hint,
// and 1-click human approval apply via existing milestones.create (409-safe) & createTask (assigneePositionId: null).
// Advisory recommendedPlaybook never auto-runs.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ProjectCrmKickoffPlanAiState,
  ProjectCrmKickoffPlanResult,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isModuleOff } from '../../lib/errors.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface ProjectCrmKickoffVyCardProps {
  projectId: string;
  crmQuoteId: string;
  slug?: string | undefined;
  canWrite: boolean;
}

type KickoffFallbackNoticeKey =
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackEmpty'
  | 'fallbackForbidden'
  | 'fallbackFailed';

function resolveFallbackNoticeKey(
  aiState: ProjectCrmKickoffPlanAiState,
): KickoffFallbackNoticeKey | null {
  switch (aiState) {
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'refused':
      return 'fallbackRefused';
    case 'empty':
      return 'fallbackEmpty';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'failed':
      return 'fallbackFailed';
    case 'used':
      return null;
  }
}

function addLocalDaysUtc(baseDate: string, offsetDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseDate);
  if (!m) return baseDate;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day + Math.max(0, Math.trunc(offsetDays))));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function dueIsoFromOffset(baseDate: string, offsetDays: number): string {
  const localDay = addLocalDaysUtc(baseDate, offsetDays);
  // 17:00 Asia/Ho_Chi_Minh = 10:00:00.000Z (strict UTC ISO datetime for z.iso.datetime()).
  return `${localDay}T10:00:00.000Z`;
}

function isDuplicateMilestoneError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  if (e.status === 409) return true;
  const codes = [e.code, e.data?.code];
  for (const raw of codes) {
    if (typeof raw === 'string') {
      const upper = raw.toUpperCase();
      if (upper === 'CONFLICT' || upper.includes('CONFLICT') || upper.includes('DUPLICATE')) {
        return true;
      }
    }
  }
  return false;
}

function normalizeNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

function taskKey(milestoneIdx: number, taskIdx: number): string {
  return `${milestoneIdx}:${taskIdx}`;
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface ApplySummary {
  createdMilestones: number;
  skippedMilestones: number;
  createdTasks: number;
}

export function ProjectCrmKickoffVyCard({
  projectId,
  crmQuoteId,
  slug,
  canWrite,
}: ProjectCrmKickoffVyCardProps) {
  const t = useTranslations('projects.crmKickoffVy');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const [result, setResult] = useState<ProjectCrmKickoffPlanResult | null>(null);
  const [moduleOff, setModuleOff] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applySummary, setApplySummary] = useState<ApplySummary | null>(null);
  const [selectedMilestones, setSelectedMilestones] = useState<Record<number, boolean>>({});
  const [selectedTasks, setSelectedTasks] = useState<Record<string, boolean>>({});

  const activeSlugRef = useRef(slug ?? '');
  activeSlugRef.current = slug ?? '';
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const requestSeqRef = useRef(0);
  // Stable per-plan idempotency keys & applied-item tracker so retrying after a partial failure never duplicates writes.
  const stableKeysRef = useRef<Map<string, string>>(new Map());
  const appliedMilestoneIdsRef = useRef<Map<number, string>>(new Map());
  const appliedTaskKeysRef = useRef<Set<string>>(new Set());

  const resetApplyTracking = () => {
    stableKeysRef.current = new Map();
    appliedMilestoneIdsRef.current = new Map();
    appliedTaskKeysRef.current = new Set();
  };

  const getStableKey = (slot: string): string => {
    const existing = stableKeysRef.current.get(slot);
    if (existing) return existing;
    const created = newIdempotencyKey();
    stableKeysRef.current.set(slot, created);
    return created;
  };

  useEffect(() => {
    requestSeqRef.current += 1;
    resetApplyTracking();
    setResult(null);
    setModuleOff(false);
    setActionError(null);
    setApplyError(null);
    setApplySummary(null);
    setSelectedMilestones({});
    setSelectedTasks({});
  }, [slug, projectId, crmQuoteId]);

  const existingMilestoneSet = useMemo(
    () => new Set((result?.existingMilestoneNames ?? []).map(normalizeNameKey)),
    [result],
  );

  const generateMutation = useMutation({
    mutationFn: () =>
      orpc.projects.crmKickoffPlan.call({
        projectId,
        quoteId: crmQuoteId,
        language: locale,
      }),
    onMutate: () => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setApplyError(null);
      setApplySummary(null);
      return {
        originOrg: captureCurrentOrg(),
        originSlug: activeSlugRef.current,
        originProjectId: activeProjectIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
        seq,
      };
    },
    onSuccess: (res, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activeProjectIdRef.current !== (context?.originProjectId ?? projectId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      const existingSet = new Set(res.existingMilestoneNames.map(normalizeNameKey));
      const nextMilestones: Record<number, boolean> = {};
      const nextTasks: Record<string, boolean> = {};
      res.milestones.forEach((ms, msIdx) => {
        const isDup = existingSet.has(normalizeNameKey(ms.name));
        nextMilestones[msIdx] = !isDup;
        ms.tasks.forEach((_task, tIdx) => {
          nextTasks[taskKey(msIdx, tIdx)] = !isDup;
        });
      });
      resetApplyTracking();
      setSelectedMilestones(nextMilestones);
      setSelectedTasks(nextTasks);
      setResult(res);
      setModuleOff(false);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activeProjectIdRef.current !== (context?.originProjectId ?? projectId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      if (isModuleOff(err, 'crm') || isModuleOff(err)) {
        setModuleOff(true);
        setResult(null);
        setApplySummary(null);
        setActionError(null);
        return;
      }
      setModuleOff(false);
      setActionError(errorMessage(err));
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (plan: ProjectCrmKickoffPlanResult): Promise<ApplySummary> => {
      const originOrg = captureCurrentOrg();
      const originSlug = activeSlugRef.current;
      const originProjectId = activeProjectIdRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      const isContextStillActive = () =>
        activeProjectIdRef.current === originProjectId &&
        isSameOrgContext(originOrg) &&
        (originSlug === '' || activeSlugRef.current === originSlug) &&
        getCacheEpoch(queryClient) === originEpoch;

      let createdMilestones = 0;
      let skippedMilestones = 0;
      let createdTasks = 0;
      let existingMilestonesByName: Map<string, string> | null = null;

      const lookupExistingMilestoneId = async (name: string): Promise<string | null> => {
        if (!existingMilestonesByName) {
          existingMilestonesByName = new Map<string, string>();
          try {
            const listed = await orpc.projects.milestones.list.call({ projectId });
            const items = (listed as { milestones?: Array<{ id: string; name: string }> } | null)
              ?.milestones;
            if (Array.isArray(items)) {
              for (const item of items) {
                existingMilestonesByName.set(normalizeNameKey(item.name), item.id);
              }
            }
          } catch {
            // If listing fails, leave map empty so tasks under an unresolved 409 milestone are skipped safely.
          }
        }
        return existingMilestonesByName.get(normalizeNameKey(name)) ?? null;
      };

      for (let msIdx = 0; msIdx < plan.milestones.length; msIdx++) {
        if (!isContextStillActive()) break;
        const ms = plan.milestones[msIdx]!;
        const createMs = selectedMilestones[msIdx] === true;
        let resolvedMilestoneId: string | null = appliedMilestoneIdsRef.current.get(msIdx) ?? null;
        let skipTasksForUnresolvedDuplicate = false;

        if (createMs && resolvedMilestoneId === null) {
          try {
            const res = await orpc.projects.milestones.create.call({
              projectId,
              name: ms.name,
              description: ms.description,
              targetOn: addLocalDaysUtc(plan.asOfDate, ms.targetOffsetDays),
              billableAmount: ms.billableAmount,
              billingCurrency: ms.billingCurrency,
              idempotencyKey: getStableKey(`ms:${msIdx}`),
            });
            resolvedMilestoneId = res.milestone.id;
            appliedMilestoneIdsRef.current.set(msIdx, resolvedMilestoneId);
            createdMilestones += 1;
          } catch (err) {
            if (isDuplicateMilestoneError(err)) {
              skippedMilestones += 1;
              const existingId = await lookupExistingMilestoneId(ms.name);
              if (existingId) {
                resolvedMilestoneId = existingId;
                appliedMilestoneIdsRef.current.set(msIdx, existingId);
              } else {
                skipTasksForUnresolvedDuplicate = true;
              }
            } else {
              throw err;
            }
          }
        } else if (!createMs && resolvedMilestoneId === null) {
          const hasSelectedTask = ms.tasks.some(
            (_task, tIdx) => selectedTasks[taskKey(msIdx, tIdx)] === true,
          );
          if (hasSelectedTask) {
            const existingId = await lookupExistingMilestoneId(ms.name);
            if (existingId) {
              resolvedMilestoneId = existingId;
              appliedMilestoneIdsRef.current.set(msIdx, existingId);
            } else if (existingMilestoneSet.has(normalizeNameKey(ms.name))) {
              skipTasksForUnresolvedDuplicate = true;
            }
          }
        }

        if (skipTasksForUnresolvedDuplicate) continue;

        for (let tIdx = 0; tIdx < ms.tasks.length; tIdx++) {
          if (!isContextStillActive()) break;
          const tKey = taskKey(msIdx, tIdx);
          if (selectedTasks[tKey] !== true) continue;
          if (appliedTaskKeysRef.current.has(tKey)) continue;
          const task = ms.tasks[tIdx]!;
          await orpc.projects.createTask.call({
            projectId,
            title: task.title,
            ...(task.description ? { description: task.description } : {}),
            assigneePositionId: null,
            priority: task.priority,
            milestoneId: resolvedMilestoneId,
            due: dueIsoFromOffset(plan.asOfDate, task.dueOffsetDays),
            idempotencyKey: getStableKey(`task:${tKey}`),
          });
          appliedTaskKeysRef.current.add(tKey);
          createdTasks += 1;
        }
      }

      return { createdMilestones, skippedMilestones, createdTasks };
    },
    onMutate: () => ({
      originOrg: captureCurrentOrg(),
      originSlug: activeSlugRef.current,
      originProjectId: activeProjectIdRef.current,
      originEpoch: getCacheEpoch(queryClient),
    }),
    onSuccess: async (summary, _vars, context) => {
      if (
        activeProjectIdRef.current !== (context?.originProjectId ?? projectId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setApplySummary(summary);
      setApplyError(null);
      toast(
        summary.skippedMilestones > 0
          ? t('applySuccessWithSkipToast', {
              milestones: String(summary.createdMilestones),
              tasks: String(summary.createdTasks),
              skipped: String(summary.skippedMilestones),
            })
          : t('applySuccessToast', {
              milestones: String(summary.createdMilestones),
              tasks: String(summary.createdTasks),
            }),
        'success',
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.projects.milestones.list.key() }),
      ]);
    },
    onError: (err, _vars, context) => {
      if (
        activeProjectIdRef.current !== (context?.originProjectId ?? projectId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setApplyError(errorMessage(err));
    },
  });

  const totalSelectedCount = useMemo(() => {
    if (!result) return 0;
    let count = 0;
    result.milestones.forEach((ms, msIdx) => {
      if (selectedMilestones[msIdx] === true) count += 1;
      ms.tasks.forEach((_task, tIdx) => {
        if (selectedTasks[taskKey(msIdx, tIdx)] === true) count += 1;
      });
    });
    return count;
  }, [result, selectedMilestones, selectedTasks]);

  const totalProposedTasks = useMemo(
    () => (result ? result.milestones.reduce((acc, m) => acc + m.tasks.length, 0) : 0),
    [result],
  );

  const fallbackKey = result ? resolveFallbackNoticeKey(result.aiState) : null;

  const handleApplyClick = () => {
    if (!result || !canWrite) return;
    if (totalSelectedCount === 0) {
      setApplyError(t('applyEmptySelection'));
      return;
    }
    setApplyError(null);
    applyMutation.mutate(result);
  };

  return (
    <section
      className="space-y-2.5"
      aria-labelledby="project-crm-kickoff-vy-heading"
      data-testid="project-crm-kickoff-vy-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3
            id="project-crm-kickoff-vy-heading"
            className="text-xs font-semibold text-muted-foreground"
          >
            {t('heading')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          variant={result ? 'outline' : 'secondary'}
          size="sm"
          className="min-h-11 gap-1.5 text-xs"
          data-testid="project-crm-kickoff-vy-trigger"
          disabled={generateMutation.isPending || applyMutation.isPending}
          onClick={() => generateMutation.mutate()}
        >
          <ProjectIcon name="sparkles" className="size-3.5" />
          <span>
            {generateMutation.isPending
              ? t('loadingBtn')
              : result
                ? t('regenerateBtn')
                : t('triggerBtn')}
          </span>
        </Button>
      </div>

      {moduleOff && (
        <div
          className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
          role="status"
          data-testid="project-crm-kickoff-vy-module-off"
        >
          {t('moduleOffHint')}
        </div>
      )}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          className="space-y-3"
          data-testid="project-crm-kickoff-vy-proposal"
        >
          <CoworkerAttribution
            coworker="gm"
            badgeLabel={result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-crm-kickoff-vy-source-badge"
            source={t('quoteMeta', { quoteNumber: result.quoteNumber })}
          />

          <p className="text-xs leading-relaxed text-foreground" data-testid="project-crm-kickoff-vy-summary">
            {result.summary}
          </p>

          <p className="text-xs text-muted-foreground" data-testid="project-crm-kickoff-vy-approval-note">
            {t('approvalNote')}
          </p>

          {fallbackKey && (
            <div
              className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
              role="status"
              data-testid="project-crm-kickoff-vy-fallback-notice"
            >
              {t(fallbackKey)}
            </div>
          )}

          {result.truncatedLinesCount > 0 && (
            <div
              className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
              role="status"
              data-testid="project-crm-kickoff-vy-truncated"
            >
              {t('truncatedNotice', { count: String(result.truncatedLinesCount) })}
            </div>
          )}

          {result.milestones.length > 0 && (
            <div className="space-y-2" data-testid="project-crm-kickoff-vy-milestones">
              <h4 className="text-xs font-semibold text-foreground">
                {t('milestonesHeading', {
                  milestones: String(result.milestones.length),
                  tasks: String(totalProposedTasks),
                })}
              </h4>
              <ul className="space-y-2">
                {result.milestones.map((ms, msIdx) => {
                  const isDup = existingMilestoneSet.has(normalizeNameKey(ms.name));
                  const msChecked = selectedMilestones[msIdx] === true;
                  return (
                    <li
                      key={`${ms.name}-${msIdx}`}
                      className="space-y-2 rounded-lg border border-border bg-card p-2.5"
                      data-testid={`project-crm-kickoff-vy-milestone-${msIdx}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        {canWrite ? (
                          <label className="flex min-h-11 flex-1 cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                            <Checkbox
                              checked={msChecked}
                              data-testid={`project-crm-kickoff-vy-milestone-check-${msIdx}`}
                              onCheckedChange={(nextChecked) => {
                                const checked = nextChecked === true;
                                setSelectedMilestones((prev) => ({ ...prev, [msIdx]: checked }));
                                if (!checked) {
                                  setSelectedTasks((prev) => {
                                    const updated = { ...prev };
                                    ms.tasks.forEach((_task, tIdx) => {
                                      updated[taskKey(msIdx, tIdx)] = false;
                                    });
                                    return updated;
                                  });
                                }
                              }}
                            />
                            <span className="min-w-0 flex-1">{ms.name}</span>
                          </label>
                        ) : (
                          <span className="text-xs font-medium text-foreground">{ms.name}</span>
                        )}
                        <div className="flex flex-wrap items-center gap-1">
                          {isDup && (
                            <Badge
                              variant="outline"
                              className="text-xs"
                              data-testid={`project-crm-kickoff-vy-dup-badge-${msIdx}`}
                            >
                              {t('duplicateBadge')}
                            </Badge>
                          )}
                          <Badge variant="secondary" className="text-xs tabular-nums">
                            {t('targetOffset', { days: String(ms.targetOffsetDays) })}
                          </Badge>
                        </div>
                      </div>

                      {ms.description && (
                        <p className="text-xs text-muted-foreground">{ms.description}</p>
                      )}

                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>{t('sourceLines', { lines: ms.sourceLineNos.map((n) => `#${n}`).join(', ') })}</span>
                        {ms.billableAmount && (
                          <span>
                            {t('billableTag', {
                              amount: ms.billableAmount,
                              currency: ms.billingCurrency,
                            })}
                          </span>
                        )}
                      </div>

                      <ul className="space-y-1 border-t border-border pt-2">
                        {ms.tasks.map((task, tIdx) => {
                          const key = taskKey(msIdx, tIdx);
                          const tChecked = selectedTasks[key] === true;
                          return (
                            <li
                              key={key}
                              className="flex items-center justify-between gap-2 text-xs"
                              data-testid={`project-crm-kickoff-vy-task-${msIdx}-${tIdx}`}
                            >
                              {canWrite ? (
                                <label className="flex min-h-11 flex-1 cursor-pointer items-center gap-2 text-foreground">
                                  <Checkbox
                                    checked={tChecked}
                                    data-testid={`project-crm-kickoff-vy-task-check-${msIdx}-${tIdx}`}
                                    onCheckedChange={(nextChecked) => {
                                      const checked = nextChecked === true;
                                      setSelectedTasks((prev) => ({ ...prev, [key]: checked }));
                                    }}
                                  />
                                  <span className="min-w-0 flex-1">{task.title}</span>
                                </label>
                              ) : (
                                <span className="min-w-0 flex-1 text-foreground">{task.title}</span>
                              )}
                              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                {t(`priority.${task.priority}`)} ·{' '}
                                {t('dueOffset', { days: String(task.dueOffsetDays) })}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {result.kickoffRisks.length > 0 && (
            <div className="space-y-1.5" data-testid="project-crm-kickoff-vy-risks">
              <h4 className="text-xs font-semibold text-foreground">{t('risksHeading')}</h4>
              <ul className="space-y-1.5">
                {result.kickoffRisks.map((risk, idx) => (
                  <li
                    key={`${risk.title}-${idx}`}
                    className="rounded-md border border-border bg-card p-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{risk.title}</span>
                      <Badge
                        variant={risk.severity === 'high' ? 'destructive' : 'outline'}
                        className="text-xs"
                      >
                        {t(`riskSeverity.${risk.severity}`)}
                      </Badge>
                    </div>
                    <p className="mt-1 text-muted-foreground">{risk.mitigation}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.onboardingChecklist.length > 0 && (
            <div className="space-y-1.5" data-testid="project-crm-kickoff-vy-checklist">
              <h4 className="text-xs font-semibold text-foreground">{t('checklistHeading')}</h4>
              <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                {result.onboardingChecklist.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {result.recommendedPlaybook && (
            <div
              className="rounded-lg border border-border bg-muted/30 p-2.5 text-xs"
              data-testid="project-crm-kickoff-vy-playbook"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold text-foreground">{t('playbookHeading')}</span>
                <Badge variant="outline" className="text-xs">
                  {result.recommendedPlaybook.name}
                </Badge>
              </div>
              <p className="mt-1 text-muted-foreground">{result.recommendedPlaybook.reason}</p>
              <p className="mt-1 text-muted-foreground">
                {t('playbookMeta', { steps: String(result.recommendedPlaybook.stepCount) })}
              </p>
            </div>
          )}

          {applyError && <ErrorText>{applyError}</ErrorText>}

          {applySummary && (
            <div
              className="rounded-md border border-success/40 bg-success/10 px-2.5 py-2 text-xs text-foreground"
              role="status"
              data-testid="project-crm-kickoff-vy-applied-summary"
            >
              {applySummary.skippedMilestones > 0
                ? t('applySuccessWithSkipToast', {
                    milestones: String(applySummary.createdMilestones),
                    tasks: String(applySummary.createdTasks),
                    skipped: String(applySummary.skippedMilestones),
                  })
                : t('applySuccessToast', {
                    milestones: String(applySummary.createdMilestones),
                    tasks: String(applySummary.createdTasks),
                  })}
            </div>
          )}

          {canWrite ? (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                data-testid="project-crm-kickoff-vy-dismiss"
                disabled={applyMutation.isPending}
                onClick={() => {
                  setResult(null);
                  setApplyError(null);
                  setApplySummary(null);
                }}
              >
                {t('dismissBtn')}
              </Button>
              {result.milestones.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 text-xs"
                  data-testid="project-crm-kickoff-vy-apply"
                  disabled={applyMutation.isPending}
                  onClick={handleApplyClick}
                >
                  {applyMutation.isPending ? t('applyingBtn') : t('applyBtn')}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="project-crm-kickoff-vy-viewer-hint">
              {t('viewerReadOnlyHint')}
            </p>
          )}
        </ProposalSurface>
      )}
    </section>
  );
}
