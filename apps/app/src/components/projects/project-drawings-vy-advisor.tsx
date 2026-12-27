// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 3 (#13100): Metered click-only @Vy (gm) Drawing Revision
// Checklist & Outdated/Unapproved IFC Advisor.
// Mounted in ProjectDrawingsPanel's advisorSlot (`drawings-advisor-slot`).
// Zero auto-spend on mount, tab switch, selection change, or scope switch: executes
// orpc.projects.drawingAdvisor.analyze strictly on explicit user click.
// Strictly read-only & human-in-the-loop: Vy only surfaces IFC readiness findings,
// checklist drafts, and click-to-focus recommendations; clicking a recommendation focuses
// that drawing in the Drawings Studio so the human reviews and approves/supersedes/toggles
// portal visibility explicitly. Zero automatic mutations.
// Strictly Vy (gm) only, fenced against org/project/selection/scope/cache-epoch staleness,
// semantic theme tokens, >= 44px (min-h-11) mobile touch targets, accessible labels.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectDrawingAdvisorAiState,
  ProjectDrawingAdvisorIssueCategory,
  ProjectDrawingAdvisorPriority,
  ProjectDrawingAdvisorResult,
  ProjectDrawingAdvisorSeverity,
  ProjectDrawingAdvisorVerdict,
  ProjectDrawingDisciplineContract,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export type ProjectDrawingsVyAdvisorScope = 'all' | 'selectedDrawing';

export interface ProjectDrawingsVyAdvisorProps {
  projectId: string;
  selectedDrawingId?: string | null | undefined;
  canUse?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectDrawingAdvisorResult | null | undefined;
  onSelectDrawing?: ((drawingId: string) => void) | undefined;
}

function verdictBadgeVariant(
  verdict: ProjectDrawingAdvisorVerdict,
): 'success' | 'warning' | 'destructive' {
  if (verdict === 'ready') return 'success';
  if (verdict === 'attention') return 'warning';
  return 'destructive';
}

function severityBadgeVariant(
  severity: ProjectDrawingAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function priorityBadgeVariant(
  priority: ProjectDrawingAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function categoryBadgeVariant(
  category: ProjectDrawingAdvisorIssueCategory,
): 'destructive' | 'warning' | 'secondary' {
  if (category === 'portal_visible_missing_ifc') {
    return 'destructive';
  }
  if (
    category === 'missing_ifc' ||
    category === 'pending_review_revision' ||
    category === 'high_revision_churn'
  ) {
    return 'warning';
  }
  return 'secondary';
}

function isBudgetExhaustedHttpError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as {
    status?: unknown;
    code?: unknown;
    data?: { code?: unknown; status?: unknown } | null;
    message?: unknown;
  };
  if (rec.status === 402 || rec.data?.status === 402) return true;
  if (rec.code === 'AI_BUDGET_EXHAUSTED' || rec.data?.code === 'AI_BUDGET_EXHAUSTED') return true;
  if (typeof rec.message === 'string' && /402|AI_BUDGET_EXHAUSTED|PAYMENT_REQUIRED/i.test(rec.message)) {
    return true;
  }
  return false;
}

export function ProjectDrawingsVyAdvisor({
  projectId,
  selectedDrawingId = null,
  canUse = true,
  isArchived = false,
  initialResult = null,
  onSelectDrawing,
}: ProjectDrawingsVyAdvisorProps) {
  const t = useTranslations('projects.drawingVyAdvisor');
  const tDrawings = useTranslations('projects.drawings');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const scopeSelectId = useId();
  const checklistTextareaId = useId();

  const [scope, setScope] = useState<ProjectDrawingsVyAdvisorScope>(() =>
    initialResult?.drawingId ? 'selectedDrawing' : 'all',
  );
  const [result, setResult] = useState<ProjectDrawingAdvisorResult | null>(initialResult);
  const [checklistText, setChecklistText] = useState(() => initialResult?.checklistDraft ?? '');
  const [copiedChecklist, setCopiedChecklist] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [budgetExhaustedError, setBudgetExhaustedError] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveDrawingId = scope === 'selectedDrawing' ? selectedDrawingId : null;

  const requestContextRef = useRef<{
    orgId: string | null;
    projectId: string;
    drawingId: string | null;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    drawingId: effectiveDrawingId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.drawingAdvisor.analyze.mutationOptions({
      onMutate: (vars) => {
        const targetDrawingId = vars.drawingId ?? null;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          drawingId: targetDrawingId,
          epoch: getCacheEpoch(queryClient),
          seq: nextSeq,
        };
        setCopiedChecklist(false);
        setAdvisorError(null);
        setBudgetExhaustedError(false);
        setActionNotice(null);
        setActionError(null);
        return {
          orgId: requestContextRef.current.orgId,
          projectId,
          drawingId: targetDrawingId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.drawingId !== requestContextRef.current.drawingId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        setAdvisorError(null);
        setBudgetExhaustedError(false);
        setChecklistText(data.checklistDraft);
        setCopiedChecklist(false);
      },
      onError: (err, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.drawingId !== requestContextRef.current.drawingId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        if (isBudgetExhaustedHttpError(err)) {
          setBudgetExhaustedError(true);
          setAdvisorError(t('budgetExhaustedError'));
          return;
        }
        setBudgetExhaustedError(false);
        setAdvisorError(errorMessage(err) || t('analyzeFailed'));
      },
    }),
  );

  const resetMutationRef = useRef(() => {});
  resetMutationRef.current = () => {
    advisorMutation.reset();
  };

  const selectedDrawingIdRef = useRef<string | null>(selectedDrawingId);
  useEffect(() => {
    selectedDrawingIdRef.current = selectedDrawingId;
  }, [selectedDrawingId]);

  // Reset advisor state cleanly whenever projectId or initialResult changes (zero auto-run).
  useEffect(() => {
    const nextScope: ProjectDrawingsVyAdvisorScope = initialResult?.drawingId
      ? 'selectedDrawing'
      : 'all';
    const nextDrawingId = nextScope === 'selectedDrawing' ? selectedDrawingIdRef.current : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      drawingId: nextDrawingId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationRef.current();
    setScope(nextScope);
    setResult(initialResult ?? null);
    setChecklistText(initialResult?.checklistDraft ?? '');
    setCopiedChecklist(false);
    setAdvisorError(null);
    setBudgetExhaustedError(false);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, initialResult]);

  // Fence and clear stale results when the selected drawing changes under selectedDrawing scope (never auto-runs).
  const prevDrawingRef = useRef<string | null>(selectedDrawingId);
  useEffect(() => {
    const drawingChanged = prevDrawingRef.current !== selectedDrawingId;
    prevDrawingRef.current = selectedDrawingId;

    if (scope === 'selectedDrawing' && drawingChanged) {
      if (!selectedDrawingId) setScope('all');
      requestContextRef.current = {
        orgId: captureCurrentOrg(),
        projectId,
        drawingId: selectedDrawingId,
        epoch: getCacheEpoch(queryClient),
        seq: requestContextRef.current.seq + 1,
      };
      resetMutationRef.current();
      setResult(null);
      setChecklistText('');
      setCopiedChecklist(false);
      setAdvisorError(null);
      setBudgetExhaustedError(false);
      setActionNotice(null);
      setActionError(null);
    }
  }, [selectedDrawingId, scope, projectId]);

  if (!canUse) {
    return null;
  }

  const showScopeSelect = Boolean(selectedDrawingId);

  const handleScopeChange = (nextScope: ProjectDrawingsVyAdvisorScope) => {
    if (nextScope === scope || advisorMutation.isPending) return;
    const nextDrawingId = nextScope === 'selectedDrawing' ? selectedDrawingId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      drawingId: nextDrawingId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationRef.current();
    setScope(nextScope);
    setResult(null);
    setChecklistText('');
    setCopiedChecklist(false);
    setAdvisorError(null);
    setBudgetExhaustedError(false);
    setActionNotice(null);
    setActionError(null);
  };

  const handleAdviseClick = () => {
    if (advisorMutation.isPending) return;
    advisorMutation.mutate({
      projectId,
      ...(effectiveDrawingId ? { drawingId: effectiveDrawingId } : {}),
      locale,
    });
  };

  const handleFocusDrawing = (drawingId: string, drawingNumber?: string | null) => {
    if (!onSelectDrawing || !drawingId) return;
    onSelectDrawing(drawingId);
    setActionError(null);
    setActionNotice(
      drawingNumber
        ? t('focusedDrawingToast', { number: drawingNumber })
        : t('focusedDrawingGenericToast'),
    );
  };

  const handleCopyChecklist = async () => {
    const textToCopy = checklistText.trim();
    if (!textToCopy) return;
    setActionError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setActionError(t('copyChecklistFailed'));
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedChecklist(true);
      setActionNotice(t('copiedChecklistToast'));
    } catch {
      setActionError(t('copyChecklistFailed'));
    }
  };

  const aiStateLabel = (state: ProjectDrawingAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const verdictLabel = (verdict: ProjectDrawingAdvisorVerdict): string => {
    switch (verdict) {
      case 'ready':
        return t('verdicts.ready');
      case 'attention':
        return t('verdicts.attention');
      case 'critical':
        return t('verdicts.critical');
    }
  };

  const severityLabel = (severity: ProjectDrawingAdvisorSeverity): string => {
    switch (severity) {
      case 'critical':
        return t('severities.critical');
      case 'warn':
        return t('severities.warn');
      case 'info':
        return t('severities.info');
    }
  };

  const priorityLabel = (priority: ProjectDrawingAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const categoryLabel = (category: ProjectDrawingAdvisorIssueCategory): string => {
    switch (category) {
      case 'portal_visible_missing_ifc':
        return t('categories.portal_visible_missing_ifc');
      case 'missing_ifc':
        return t('categories.missing_ifc');
      case 'pending_review_revision':
        return t('categories.pending_review_revision');
      case 'stale_draft_revision':
        return t('categories.stale_draft_revision');
      case 'high_revision_churn':
        return t('categories.high_revision_churn');
      case 'discipline_incomplete_ifc':
        return t('categories.discipline_incomplete_ifc');
    }
  };

  const disciplineLabel = (discipline: ProjectDrawingDisciplineContract): string =>
    tDrawings(`disciplines.${discipline}`);

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-drawings-vy-advisor"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'proposal' : 'secondary'}
                data-testid="drawings-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
            {result && (
              <Badge
                variant={verdictBadgeVariant(result.verdict)}
                data-testid="drawings-vy-verdict-badge"
              >
                {verdictLabel(result.verdict)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {showScopeSelect && (
            <div className="space-y-1">
              <Label htmlFor={scopeSelectId} className="text-xs text-muted-foreground">
                {t('scopeLabel')}
              </Label>
              <NativeSelect
                id={scopeSelectId}
                value={scope}
                disabled={advisorMutation.isPending}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'all' || val === 'selectedDrawing') {
                    handleScopeChange(val);
                  }
                }}
                className="w-52 [&>select]:min-h-11"
                data-testid="drawings-vy-scope-select"
              >
                <NativeSelectOption value="all">{t('scopeAll')}</NativeSelectOption>
                {selectedDrawingId && (
                  <NativeSelectOption value="selectedDrawing">
                    {t('scopeSelectedDrawing')}
                  </NativeSelectOption>
                )}
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            size="sm"
            variant={result ? 'outline' : 'default'}
            className="min-h-11 shrink-0 gap-1.5"
            disabled={advisorMutation.isPending}
            onClick={handleAdviseClick}
            data-testid="drawings-vy-advise-btn"
          >
            <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
            <span>
              {advisorMutation.isPending
                ? t('loadingBtn')
                : result
                  ? t('refreshBtn')
                  : t('adviseBtn')}
            </span>
          </Button>
        </div>
      </div>

      {!result && !advisorMutation.isPending && !advisorError && (
        <p className="text-xs text-muted-foreground" data-testid="drawings-vy-idle-hint">
          {t('idleHint')}
        </p>
      )}

      {advisorMutation.isPending && (
        <div role="status" aria-live="polite" data-testid="drawings-vy-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {advisorError &&
        (budgetExhaustedError ? (
          <Alert data-testid="drawings-vy-budget-error">
            <AlertDescription role="status" aria-live="polite">
              {advisorError}
            </AlertDescription>
          </Alert>
        ) : (
          <div data-testid="drawings-vy-error">
            <ErrorText>{advisorError}</ErrorText>
          </div>
        ))}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {actionNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="drawings-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="drawings-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
          data-advisor-verdict={result.verdict}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="h3"
            badgeLabel={aiStateLabel(result.aiState)}
            badgeVariant={result.mode === 'ai' ? 'proposal' : 'secondary'}
          />

          <div className="space-y-4">
            <p
              className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="drawings-vy-human-approval-notice"
            >
              {t('humanApprovalNotice')}
            </p>

            {isArchived && (
              <p
                className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                data-testid="drawings-vy-archived-notice"
              >
                {t('archivedReadOnlyHint')}
              </p>
            )}

            {result.notice && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="drawings-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            <div className="space-y-2.5">
              {result.verifiedCategories.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="drawings-vy-categories">
                  {result.verifiedCategories.map((cat) => (
                    <Badge key={cat} variant={categoryBadgeVariant(cat)}>
                      {categoryLabel(cat)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="drawings-vy-summary">
                {result.summary}
              </p>

              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="drawings-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.ifcCoverage')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.ratioValue', {
                      ready: String(result.stats.withCurrentIfc),
                      total: String(result.stats.activeDrawings),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">
                    {result.stats.portalVisibleMissingIfc > 0
                      ? t('stats.portalMissingIfc')
                      : t('stats.missingIfc')}
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.countValue', {
                      count: String(
                        result.stats.portalVisibleMissingIfc > 0
                          ? result.stats.portalVisibleMissingIfc
                          : result.stats.missingIfc,
                      ),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.pendingRevisions')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.pendingSplitValue', {
                      inReview: String(result.stats.pendingInReviewRevisions),
                      draft: String(result.stats.pendingDraftRevisions),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">
                    {t('stats.disciplinesReady')}
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.ratioValue', {
                      ready: String(result.stats.disciplinesFullyReady),
                      total: String(result.stats.disciplinesTotal),
                    })}
                  </div>
                </div>
              </div>

              {result.disciplineCoverage.length > 0 && (
                <div
                  className="flex flex-wrap gap-1.5"
                  data-testid="drawings-vy-discipline-coverage"
                >
                  {result.disciplineCoverage.map((cov) => (
                    <Badge
                      key={cov.discipline}
                      variant={
                        cov.portalVisibleMissingIfc > 0
                          ? 'destructive'
                          : cov.missingIfc > 0
                            ? 'warning'
                            : 'success'
                      }
                      className="tabular-nums"
                    >
                      {t('disciplineChip', {
                        discipline: disciplineLabel(cov.discipline),
                        ready: String(cov.withCurrentIfc),
                        total: String(cov.activeDrawings),
                      })}
                    </Badge>
                  ))}
                </div>
              )}

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="drawings-vy-highlights"
                >
                  {result.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            <section
              aria-label={t('findingsRegionLabel')}
              className="space-y-2"
              data-testid="drawings-vy-findings"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('findingsHeading', { count: String(result.findings.length) })}
              </h4>

              {result.findings.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="drawings-vy-findings-empty"
                >
                  {result.stats.activeDrawings === 0
                    ? t('findingsEmptyNoActive')
                    : t('findingsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-2 rounded-md border border-border bg-background p-3"
                      data-testid={`drawings-vy-finding-${finding.id}`}
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={severityBadgeVariant(finding.severity)}>
                              {severityLabel(finding.severity)}
                            </Badge>
                            {finding.drawingNumber && (
                              <Badge variant="outline" className="font-mono text-xs">
                                {finding.drawingNumber}
                              </Badge>
                            )}
                            {finding.revisionCode && (
                              <Badge variant="outline" className="font-mono text-xs">
                                {finding.revisionCode}
                              </Badge>
                            )}
                            <Badge variant={categoryBadgeVariant(finding.category)}>
                              {categoryLabel(finding.category)}
                            </Badge>
                          </div>
                          <p className="break-words text-sm font-medium text-foreground">
                            {finding.title}
                          </p>
                          <p className="break-words text-xs text-muted-foreground">
                            {finding.detail}
                          </p>
                        </div>
                        {finding.drawingId && onSelectDrawing && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 shrink-0"
                            onClick={() =>
                              handleFocusDrawing(finding.drawingId!, finding.drawingNumber)
                            }
                            data-testid={`drawings-vy-focus-finding-${finding.id}`}
                          >
                            {t('openDrawingBtn')}
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section
              aria-label={t('recommendationsRegionLabel')}
              className="space-y-2"
              data-testid="drawings-vy-recommendations"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('recommendationsHeading', { count: String(result.recommendations.length) })}
              </h4>

              {result.recommendations.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="drawings-vy-recommendations-empty"
                >
                  {t('recommendationsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.recommendations.map((rec) => (
                    <div
                      key={rec.id}
                      className="space-y-2 rounded-md border border-border bg-background p-3"
                      data-testid={`drawings-vy-rec-${rec.id}`}
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="break-words text-sm font-medium text-foreground">
                              {rec.title}
                            </span>
                            <Badge variant={priorityBadgeVariant(rec.priority)}>
                              {priorityLabel(rec.priority)}
                            </Badge>
                            {rec.drawingNumber && (
                              <Badge variant="outline" className="font-mono text-xs">
                                {rec.drawingNumber}
                              </Badge>
                            )}
                            {rec.discipline && (
                              <Badge variant="secondary">
                                {disciplineLabel(rec.discipline)}
                              </Badge>
                            )}
                          </div>
                          <p className="break-words text-xs text-muted-foreground">
                            {rec.rationale}
                          </p>
                          <p
                            className="break-words rounded border border-border bg-muted/30 px-2.5 py-2 text-xs text-foreground"
                            data-testid={`drawings-vy-rec-hint-${rec.id}`}
                          >
                            <span className="font-medium">{t('nextStepLabel')}:</span>{' '}
                            {rec.actionHint}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {rec.categories.map((cat) => (
                              <Badge key={cat} variant={categoryBadgeVariant(cat)}>
                                {categoryLabel(cat)}
                              </Badge>
                            ))}
                          </div>
                        </div>

                        {rec.drawingId && onSelectDrawing && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="min-h-11 shrink-0"
                            onClick={() => handleFocusDrawing(rec.drawingId!, rec.drawingNumber)}
                            data-testid={`drawings-vy-focus-rec-${rec.id}`}
                          >
                            {t('openDrawingBtn')}
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section
              aria-label={t('checklistHeading')}
              className="space-y-2 rounded-md border border-border bg-background p-3"
              data-testid="drawings-vy-checklist-draft"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label
                  htmlFor={checklistTextareaId}
                  className="text-xs font-semibold text-foreground"
                >
                  {t('checklistHeading')}
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={handleCopyChecklist}
                  data-testid="drawings-vy-copy-checklist-btn"
                >
                  {copiedChecklist ? t('copiedChecklistBtn') : t('copyChecklistBtn')}
                </Button>
              </div>
              <Textarea
                id={checklistTextareaId}
                rows={4}
                value={checklistText}
                onChange={(e) => {
                  setChecklistText(e.target.value);
                  setCopiedChecklist(false);
                }}
                data-testid="drawings-vy-checklist-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('checklistNoAutoMutateNote')}</p>
            </section>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
