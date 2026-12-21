// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 3 (#10201): Deterministic SOP Playbook Bottleneck Telemetry & Metered @Vy SOP Advisor Dialog.
// Renders 100% deterministic bottleneck telemetry cards on open (works with AI off), triggers @Vy proposal-only
// optimization on explicit click, shows a side-by-side before/after diff when linked Wiki SOP Markdown is readable,
// and requires explicit human click ("Áp dụng vào Wiki SOP") calling notes.update (or copy-to-clipboard when read-only).
// Strictly Vy only (zero coworker chat drawers), lazy-mounted, cross-org & cache-epoch guarded, >= 44px touch targets.
import { useMutation } from '@tanstack/react-query';
import type {
  SopPlaybookAdvisorAction,
  SopPlaybookAdvisorState,
  SopPlaybookBottleneckSeverity,
  SopPlaybookBottlenecksResult,
  SopPlaybookStepBottleneck,
  SopPlaybookVyAdviseResult,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface SopPlaybookAdvisorDialogProps {
  slug: string;
  playbookId: string;
  playbookName?: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  maxRuns?: number | undefined;
  initialBottlenecks?: SopPlaybookBottlenecksResult | null | undefined;
  initialAdvisor?: SopPlaybookVyAdviseResult | null | undefined;
  onApplied?: ((revision: number) => void | Promise<void>) | undefined;
}

type AdvisorStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty';

function advisorStateNoticeKey(state: SopPlaybookAdvisorState): AdvisorStateNoticeKey | null {
  switch (state) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'unavailable':
      return 'stateUnavailable';
    case 'empty':
      return 'stateEmpty';
    default:
      return null;
  }
}

function severityBadgeMeta(severity: SopPlaybookBottleneckSeverity): {
  variant: 'destructive' | 'warning' | 'brand' | 'outline';
  key: 'severityHigh' | 'severityMedium' | 'severityLow' | 'severityHealthy';
} {
  switch (severity) {
    case 'high':
      return { variant: 'destructive', key: 'severityHigh' };
    case 'medium':
      return { variant: 'warning', key: 'severityMedium' };
    case 'low':
      return { variant: 'brand', key: 'severityLow' };
    case 'healthy':
      return { variant: 'outline', key: 'severityHealthy' };
  }
}

function actionLabelKey(
  action: SopPlaybookAdvisorAction,
):
  | 'actionExtendOffset'
  | 'actionSplitStep'
  | 'actionClarifyChecklist'
  | 'actionRemoveBlocker'
  | 'actionKeep' {
  switch (action) {
    case 'extend_offset':
      return 'actionExtendOffset';
    case 'split_step':
      return 'actionSplitStep';
    case 'clarify_checklist':
      return 'actionClarifyChecklist';
    case 'remove_blocker':
      return 'actionRemoveBlocker';
    case 'keep':
      return 'actionKeep';
  }
}

function formatMetricNumber(value: number, locale: 'vi' | 'en'): string {
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return locale === 'vi' ? formatted.replace('.', ',') : formatted;
}

interface DiffLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly kind: 'same' | 'removed' | 'added';
}

function computeSideBySideLines(beforeText: string, afterText: string): {
  beforeLines: DiffLine[];
  afterLines: DiffLine[];
} {
  const beforeRaw = beforeText.split(/\r?\n/);
  const afterRaw = afterText.split(/\r?\n/);
  const beforeSet = new Set(beforeRaw.map((l) => l.trim()));
  const afterSet = new Set(afterRaw.map((l) => l.trim()));

  const beforeLines: DiffLine[] = beforeRaw.map((text, idx) => ({
    lineNumber: idx + 1,
    text,
    kind: text.trim().length > 0 && !afterSet.has(text.trim()) ? 'removed' : 'same',
  }));
  const afterLines: DiffLine[] = afterRaw.map((text, idx) => ({
    lineNumber: idx + 1,
    text,
    kind: text.trim().length > 0 && !beforeSet.has(text.trim()) ? 'added' : 'same',
  }));
  return { beforeLines, afterLines };
}

interface RequestGuard {
  readonly slug: string;
  readonly playbookId: string;
  readonly epoch: number;
  readonly seq: number;
}

function StepBottleneckRow({
  step,
  locale,
  tr,
}: {
  step: SopPlaybookStepBottleneck;
  locale: 'vi' | 'en';
  tr: ReturnType<typeof useTranslations<'projects.sopAdvisor'>>;
}) {
  const badge = severityBadgeMeta(step.severity);
  return (
    <Card className="p-3 space-y-2 border border-border/80">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-foreground break-words">
            {step.stepIndex + 1}. {step.stepTitle}
          </div>
          <div className="text-xs text-muted-foreground mt-0.5">
            {tr('stepTargetOffset', { days: String(step.relativeWorkingDays) })}
          </div>
        </div>
        <Badge variant={badge.variant} className="shrink-0">
          {tr(badge.key)}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          {tr('stepCompletion', {
            pct: formatMetricNumber(step.completionRatePct, locale),
            done: String(step.doneCount),
            total: String(step.observedTaskCount),
          })}
        </span>
        <span>
          {step.avgCycleDays !== null
            ? tr('stepAvgCycleDays', { days: formatMetricNumber(step.avgCycleDays, locale) })
            : tr('stepAvgCycleNone')}
        </span>
        <span className={cn(step.lateCompletionCount > 0 && 'text-warning font-medium')}>
          {tr('stepLateCount', { count: String(step.lateCompletionCount) })}
        </span>
        <span className={cn(step.overdueOpenCount > 0 && 'text-destructive font-medium')}>
          {tr('stepOverdueCount', { count: String(step.overdueOpenCount) })}
        </span>
        <span className={cn(step.blockedCount > 0 && 'text-warning font-medium')}>
          {tr('stepBlockedCount', { count: String(step.blockedCount) })}
        </span>
      </div>
    </Card>
  );
}

function SopPlaybookAdvisorDialogContent({
  slug,
  playbookId,
  playbookName,
  open,
  onOpenChange,
  maxRuns,
  initialBottlenecks = null,
  initialAdvisor = null,
  onApplied,
}: SopPlaybookAdvisorDialogProps) {
  const tr = useTranslations('projects.sopAdvisor');
  const tc = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeRef = useRef({ slug, playbookId });
  activeRef.current = { slug, playbookId };
  const prevContextRef = useRef<{ slug: string; playbookId: string } | null>(null);
  const telemetrySeqRef = useRef(0);
  const advisorSeqRef = useRef(0);

  const [bottlenecks, setBottlenecks] = useState<SopPlaybookBottlenecksResult | null>(
    initialBottlenecks ?? initialAdvisor?.bottlenecks ?? null,
  );
  const [advisor, setAdvisor] = useState<SopPlaybookVyAdviseResult | null>(initialAdvisor);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const [adviseError, setAdviseError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [appliedRevision, setAppliedRevision] = useState<number | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'unsupported'>('idle');

  const isCurrentGuard = (guard: RequestGuard, currentSeq: number): boolean =>
    guard.seq === currentSeq &&
    guard.epoch === getCacheEpoch(queryClient) &&
    guard.slug === activeRef.current.slug &&
    guard.playbookId === activeRef.current.playbookId;

  const telemetryMutation = useMutation({
    mutationFn: async (guard: RequestGuard) =>
      clientForOrg(guard.slug).projects.sopPlaybooks.bottlenecks({
        playbookId: guard.playbookId,
        ...(maxRuns !== undefined ? { maxRuns } : {}),
      }),
    onSuccess: (data, guard) => {
      if (!isCurrentGuard(guard, telemetrySeqRef.current)) return;
      setTelemetryError(null);
      setBottlenecks(data);
    },
    onError: (err, guard) => {
      if (!isCurrentGuard(guard, telemetrySeqRef.current)) return;
      setTelemetryError(errorMessage(err));
    },
  });

  const adviseMutation = useMutation({
    mutationFn: async (guard: RequestGuard) =>
      clientForOrg(guard.slug).projects.sopPlaybooks.vyAdviseImprovements({
        playbookId: guard.playbookId,
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        language: locale,
      }),
    onSuccess: (data, guard) => {
      if (!isCurrentGuard(guard, advisorSeqRef.current)) return;
      setAdviseError(null);
      setAdvisor(data);
      setBottlenecks(data.bottlenecks);
      setAppliedRevision(null);
      setCopyStatus('idle');
    },
    onError: (err, guard) => {
      if (!isCurrentGuard(guard, advisorSeqRef.current)) return;
      setAdviseError(errorMessage(err));
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (vars: {
      slug: string;
      playbookId: string;
      epoch: number;
      noteId: string;
      revision: number;
      body: string;
    }) =>
      clientForOrg(vars.slug).notes.update({
        noteId: vars.noteId,
        revision: vars.revision,
        body: vars.body,
      }),
    onSuccess: async (updated, vars) => {
      if (
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.slug !== activeRef.current.slug ||
        vars.playbookId !== activeRef.current.playbookId
      ) {
        return;
      }
      setApplyError(null);
      setAppliedRevision(updated.revision);
      setAdvisor((prev) =>
        prev && prev.sourceNote
          ? {
              ...prev,
              sourceNote: {
                ...prev.sourceNote,
                revision: updated.revision,
                currentMarkdown: vars.body,
              },
            }
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.sopPlaybooks.key() });
      await onApplied?.(updated.revision);
    },
    onError: (err, vars) => {
      if (
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.slug !== activeRef.current.slug ||
        vars.playbookId !== activeRef.current.playbookId
      ) {
        return;
      }
      setApplyError(errorMessage(err));
    },
  });

  const triggerTelemetry = telemetryMutation.mutate;
  const resetTelemetry = telemetryMutation.reset;
  const resetAdvise = adviseMutation.reset;
  const resetApply = applyMutation.reset;

  useEffect(() => {
    const prev = prevContextRef.current;
    prevContextRef.current = { slug, playbookId };
    const contextChanged = prev !== null && (prev.slug !== slug || prev.playbookId !== playbookId);

    if (contextChanged) {
      telemetrySeqRef.current += 1;
      advisorSeqRef.current += 1;
      resetTelemetry();
      resetAdvise();
      resetApply();
      setBottlenecks(null);
      setAdvisor(null);
      setTelemetryError(null);
      setAdviseError(null);
      setApplyError(null);
      setAppliedRevision(null);
      setCopyStatus('idle');
    }

    if (open && (contextChanged || (prev === null && initialBottlenecks === null && initialAdvisor === null))) {
      const nextSeq = telemetrySeqRef.current + 1;
      telemetrySeqRef.current = nextSeq;
      setTelemetryError(null);
      triggerTelemetry({
        slug,
        playbookId,
        epoch: getCacheEpoch(queryClient),
        seq: nextSeq,
      });
    }
  }, [
    open,
    slug,
    playbookId,
    initialBottlenecks,
    initialAdvisor,
    triggerTelemetry,
    resetTelemetry,
    resetAdvise,
    resetApply,
  ]);

  const handleRequestVyAdvice = () => {
    const nextSeq = advisorSeqRef.current + 1;
    advisorSeqRef.current = nextSeq;
    setCopyStatus('idle');
    setAdviseError(null);
    setApplyError(null);
    setAppliedRevision(null);
    resetApply();
    adviseMutation.mutate({
      slug,
      playbookId,
      epoch: getCacheEpoch(queryClient),
      seq: nextSeq,
    });
  };

  const handleApplyToWiki = () => {
    if (!advisor?.sourceNote?.canEdit || !advisor.proposedSopMarkdown) return;
    setApplyError(null);
    applyMutation.mutate({
      slug,
      playbookId,
      epoch: getCacheEpoch(queryClient),
      noteId: advisor.sourceNote.noteId,
      revision: advisor.sourceNote.revision,
      body: advisor.proposedSopMarkdown,
    });
  };

  const handleCopyProposed = async () => {
    const textToCopy =
      advisor?.proposedSopMarkdown ??
      (advisor
        ? [advisor.summary, ...advisor.findings.map((f) => `- ${f}`)].join('\n')
        : null);
    if (!textToCopy) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopyStatus('unsupported');
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('unsupported');
    }
  };

  const diffPreview = useMemo(() => {
    if (!advisor?.sourceNote || !advisor.proposedSopMarkdown) return null;
    return computeSideBySideLines(advisor.sourceNote.currentMarkdown, advisor.proposedSopMarkdown);
  }, [advisor]);

  const stateNoticeKey = advisor ? advisorStateNoticeKey(advisor.aiState) : null;
  const resolvedName = bottlenecks?.playbookName ?? advisor?.playbookName ?? playbookName ?? '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-w-4xl max-h-[90vh] flex flex-col gap-4"
        data-testid="sop-playbook-advisor-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="target" className="h-4 w-4 text-primary shrink-0" />
            <span>{tr('title')}</span>
            {resolvedName ? (
              <Badge variant="outline" className="max-w-xs truncate font-normal">
                {resolvedName}
              </Badge>
            ) : null}
            {advisor ? (
              <Badge variant={advisor.source === 'ai' ? 'brand' : 'outline'}>
                {advisor.source === 'ai' ? tr('badgeAi') : tr('badgeDeterministic')}
              </Badge>
            ) : null}
          </DialogTitle>
          <DialogDescription>{tr('subtitle')}</DialogDescription>
        </DialogHeader>

        <div
          tabIndex={0}
          role="region"
          aria-label={tr('scrollRegionLabel')}
          className="flex-1 overflow-y-auto pr-1 space-y-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
        >
          {telemetryMutation.isPending && !bottlenecks ? <ListSkeleton rows={4} /> : null}
          {telemetryError ? <ErrorText>{telemetryError}</ErrorText> : null}

          {bottlenecks ? (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <Card className="p-3">
                  <div className="text-xs text-muted-foreground">{tr('kpiAnalyzedRuns')}</div>
                  <div className="text-lg font-semibold mt-0.5">
                    {bottlenecks.analyzedRunCount}
                    {bottlenecks.totalRunCount > bottlenecks.analyzedRunCount ? (
                      <span className="text-xs font-normal text-muted-foreground">
                        /{bottlenecks.totalRunCount}
                      </span>
                    ) : null}
                  </div>
                </Card>
                <Card className="p-3">
                  <div className="text-xs text-muted-foreground">{tr('kpiCompletionRate')}</div>
                  <div className="text-lg font-semibold mt-0.5">
                    {formatMetricNumber(bottlenecks.overallCompletionRatePct, locale)}%
                  </div>
                </Card>
                <Card className="p-3">
                  <div className="text-xs text-muted-foreground">{tr('kpiLateAndOverdue')}</div>
                  <div
                    className={cn(
                      'text-lg font-semibold mt-0.5',
                      bottlenecks.lateCompletedTasks + bottlenecks.overdueOpenTasks > 0 &&
                        'text-destructive',
                    )}
                  >
                    {bottlenecks.lateCompletedTasks + bottlenecks.overdueOpenTasks}
                  </div>
                </Card>
                <Card className="p-3">
                  <div className="text-xs text-muted-foreground">{tr('kpiBlocked')}</div>
                  <div
                    className={cn(
                      'text-lg font-semibold mt-0.5',
                      bottlenecks.blockedTasks > 0 && 'text-warning',
                    )}
                  >
                    {bottlenecks.blockedTasks}
                  </div>
                </Card>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">{tr('stepsHeading')}</h3>
                  <Button
                    type="button"
                    variant="default"
                    className="min-h-11"
                    data-testid="sop-advisor-trigger-vy"
                    disabled={adviseMutation.isPending}
                    onClick={handleRequestVyAdvice}
                  >
                    {adviseMutation.isPending ? tr('adviseLoading') : tr('adviseBtn')}
                  </Button>
                </div>

                {bottlenecks.analyzedRunCount === 0 ? (
                  <Card className="p-3 text-sm text-muted-foreground">
                    {tr('emptyNoRuns')}
                  </Card>
                ) : bottlenecks.topBottlenecks.length === 0 ? (
                  <Card className="p-3 text-sm text-muted-foreground">
                    {tr('emptyHealthy')}
                  </Card>
                ) : null}

                <div className="space-y-2">
                  {bottlenecks.steps.map((step) => (
                    <StepBottleneckRow
                      key={`${step.stepIndex}-${step.stepTitle}`}
                      step={step}
                      locale={locale}
                      tr={tr}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : null}

          {adviseError ? <ErrorText>{adviseError}</ErrorText> : null}

          {advisor ? (
            <div className="space-y-3 border-t border-border pt-4">
              {advisor.tainted ? (
                <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
                  {tr('taintedNotice')}
                </div>
              ) : null}

              {stateNoticeKey ? (
                <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  {tr(stateNoticeKey)}
                </div>
              ) : null}

              <Card className="p-3 space-y-2">
                <h3 className="text-sm font-semibold">{tr('advisorSummaryHeading')}</h3>
                <p className="text-sm text-foreground">{advisor.summary}</p>
                {advisor.findings.length > 0 ? (
                  <ul className="list-disc pl-5 space-y-1 text-sm text-muted-foreground">
                    {advisor.findings.map((finding, idx) => (
                      <li key={idx}>{finding}</li>
                    ))}
                  </ul>
                ) : null}
              </Card>

              {advisor.stepAdjustments.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">{tr('adjustmentsHeading')}</h3>
                  {advisor.stepAdjustments.map((adj, idx) => (
                    <Card key={`${idx}-${adj.stepTitle}`} className="p-3 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium">{adj.stepTitle}</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{tr(actionLabelKey(adj.action))}</Badge>
                          {adj.suggestedRelativeWorkingDays !== adj.currentRelativeWorkingDays ? (
                            <Badge variant="brand">
                              T+{adj.currentRelativeWorkingDays} -&gt; T+{adj.suggestedRelativeWorkingDays}
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">{adj.rationale}</p>
                      {adj.checklistSuggestions.length > 0 ? (
                        <ul className="list-disc pl-5 space-y-0.5 text-xs text-foreground">
                          {adj.checklistSuggestions.map((item, itemIdx) => (
                            <li key={itemIdx}>{item}</li>
                          ))}
                        </ul>
                      ) : null}
                    </Card>
                  ))}
                </div>
              ) : null}

              {diffPreview && advisor.sourceNote ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{tr('diffHeading')}</h3>
                    <span className="text-xs text-muted-foreground">
                      {tr('diffSourceNote', { title: advisor.sourceNote.title })}
                    </span>
                  </div>

                  {!advisor.sourceNote.canEdit ? (
                    <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                      {tr('readOnlyNoteNotice')}
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <div className="rounded-md border border-border overflow-hidden">
                      <div className="bg-muted/60 px-3 py-1.5 text-xs font-medium border-b border-border">
                        {tr('diffBeforeTitle')}
                      </div>
                      <pre className="p-2 text-xs font-mono overflow-x-auto max-h-72 overflow-y-auto space-y-0.5">
                        {diffPreview.beforeLines.map((line) => (
                          <div
                            key={line.lineNumber}
                            className={cn(
                              'px-1.5 py-0.5 rounded-sm whitespace-pre-wrap break-words',
                              line.kind === 'removed' && 'bg-destructive/10 text-destructive',
                            )}
                          >
                            <span className="inline-block w-7 select-none text-muted-foreground">
                              {line.lineNumber}
                            </span>
                            <span>{line.kind === 'removed' ? '- ' : '  '}</span>
                            <span>{line.text}</span>
                          </div>
                        ))}
                      </pre>
                    </div>
                    <div className="rounded-md border border-border overflow-hidden">
                      <div className="bg-muted/60 px-3 py-1.5 text-xs font-medium border-b border-border">
                        {tr('diffAfterTitle')}
                      </div>
                      <pre className="p-2 text-xs font-mono overflow-x-auto max-h-72 overflow-y-auto space-y-0.5">
                        {diffPreview.afterLines.map((line) => (
                          <div
                            key={line.lineNumber}
                            className={cn(
                              'px-1.5 py-0.5 rounded-sm whitespace-pre-wrap break-words',
                              line.kind === 'added' && 'bg-primary/10 text-foreground',
                            )}
                          >
                            <span className="inline-block w-7 select-none text-muted-foreground">
                              {line.lineNumber}
                            </span>
                            <span>{line.kind === 'added' ? '+ ' : '  '}</span>
                            <span>{line.text}</span>
                          </div>
                        ))}
                      </pre>
                    </div>
                  </div>
                </div>
              ) : advisor.sourceNote === null && bottlenecks?.sourceNoteId === null ? (
                <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  {tr('noLinkedWikiNotice')}
                </div>
              ) : null}

              {applyError ? <ErrorText>{applyError}</ErrorText> : null}
              {appliedRevision !== null ? (
                <div className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-xs text-foreground">
                  {tr('appliedSuccess')}
                </div>
              ) : null}
              {copyStatus === 'copied' ? (
                <div className="text-xs text-muted-foreground">{tr('copiedStatus')}</div>
              ) : copyStatus === 'unsupported' ? (
                <div className="text-xs text-destructive">{tr('copyUnsupported')}</div>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
          {advisor ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              data-testid="sop-advisor-copy-btn"
              onClick={() => void handleCopyProposed()}
            >
              {advisor.proposedSopMarkdown ? tr('copyProposedBtn') : tr('copySummaryBtn')}
            </Button>
          ) : null}
          {advisor?.sourceNote?.canEdit && advisor.proposedSopMarkdown ? (
            <Button
              type="button"
              variant="default"
              className="min-h-11"
              data-testid="sop-advisor-apply-btn"
              disabled={applyMutation.isPending || appliedRevision !== null}
              onClick={handleApplyToWiki}
            >
              {applyMutation.isPending ? tr('applyingBtn') : tr('applyToWikiBtn')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SopPlaybookAdvisorDialog(props: SopPlaybookAdvisorDialogProps) {
  if (!props.open) return null;
  return <SopPlaybookAdvisorDialogContent {...props} />;
}
