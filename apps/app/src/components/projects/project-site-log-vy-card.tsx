// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 3 (#12367): On-demand metered @Vy (gm) Weekly Field Progress Report &
// Blocker Escalation Advisor card.
// Mounted in ProjectSiteLogsPanel's advisorSlot (visible to writers and managers).
// Zero auto-spend on mount: executes orpc.projects.siteLogs.advisor strictly on explicit click.
// Client-safe update draft is copy-only (never auto-published or auto-sent) and explicitly badged
// as excluding internal-only blockers and safety notes.
// Every escalation task creation requires explicit human click on an individual proposal, calling
// atomic projects.siteLogs.applyProposal (tainted=true, never mutates or publishes site logs).
// Strictly Vy (gm) only, fenced against org/project/window/cache-epoch staleness, semantic theme
// tokens, >= 44px (min-h-11) mobile targets, accessible labels, zero uppercase Vietnamese headings.
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_SITE_LOG_ADVISOR_WINDOW_DAYS,
  type ProjectSiteLogAdvisorAiState,
  type ProjectSiteLogAdvisorFlagCode,
  type ProjectSiteLogAdvisorPriority,
  type ProjectSiteLogAdvisorProposalKind,
  type ProjectSiteLogAdvisorResult,
  type ProjectSiteLogAdvisorTaskProposal,
  type ProjectSiteLogAdvisorWindowDays,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectSiteLogVyCardProps {
  projectId: string;
  canUse?: boolean | undefined;
  canApply?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectSiteLogAdvisorResult | null | undefined;
  onReload?: (() => void) | undefined;
}

function priorityBadgeVariant(
  priority: ProjectSiteLogAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function proposalKindBadgeVariant(
  kind: ProjectSiteLogAdvisorProposalKind,
): 'destructive' | 'warning' | 'secondary' | 'outline' {
  if (kind === 'safety' || kind === 'blocker') return 'destructive';
  if (kind === 'weather_delay') return 'warning';
  return 'secondary';
}

function flagBadgeVariant(
  code: ProjectSiteLogAdvisorFlagCode,
): 'success' | 'secondary' | 'destructive' | 'warning' {
  if (code === 'SAFETY_NOTES_REPORTED' || code === 'BLOCKERS_REPORTED') return 'destructive';
  if (
    code === 'SEVERE_WEATHER_IMPACT' ||
    code === 'UNPUBLISHED_DRAFTS' ||
    code === 'MISSING_PHOTO_EVIDENCE'
  ) {
    return 'warning';
  }
  return 'secondary';
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `01900000-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(0, 12)}`;
}

function proposalSignature(proposal: ProjectSiteLogAdvisorTaskProposal): string {
  const sortedIds = [...proposal.siteLogIds].sort().join(',');
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${sortedIds}:${normTitle}:${normDesc}`;
}

export function ProjectSiteLogVyCard({
  projectId,
  canUse = true,
  canApply = true,
  isArchived = false,
  initialResult = null,
  onReload,
}: ProjectSiteLogVyCardProps) {
  const t = useTranslations('projects.siteLogVyAdvisor');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const windowSelectId = useId();
  const clientDraftTextareaId = useId();

  const [windowDays, setWindowDays] = useState<ProjectSiteLogAdvisorWindowDays>(
    () => initialResult?.windowDays ?? 7,
  );
  const [result, setResult] = useState<ProjectSiteLogAdvisorResult | null>(initialResult);
  const [clientDraftText, setClientDraftText] = useState(
    () => initialResult?.clientUpdateDraft ?? '',
  );
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [appliedProposalKeys, setAppliedProposalKeys] = useState<string[]>([]);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const isApplyDisabled = isArchived || !canApply;
  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposal: ProjectSiteLogAdvisorTaskProposal): string => {
    const key = `${projectId}:${proposalSignature(proposal)}`;
    const existing = proposalIdempotencyKeysRef.current.get(key);
    if (existing) return existing;
    const created = newIdempotencyKey();
    proposalIdempotencyKeysRef.current.set(key, created);
    return created;
  };

  const requestContextRef = useRef<{
    orgId: string | null;
    projectId: string;
    windowDays: ProjectSiteLogAdvisorWindowDays;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    windowDays,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.siteLogs.advisor.mutationOptions({
      onMutate: (vars) => {
        const activeWindow = (vars.windowDays ?? windowDays) as ProjectSiteLogAdvisorWindowDays;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          windowDays: activeWindow,
          epoch: getCacheEpoch(queryClient),
          seq: nextSeq,
        };
        setCopiedDraft(false);
        setAdvisorError(null);
        setActionNotice(null);
        setActionError(null);
        return {
          orgId: requestContextRef.current.orgId,
          projectId,
          windowDays: activeWindow,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.windowDays !== requestContextRef.current.windowDays ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        setAdvisorError(null);
        setClientDraftText(data.clientUpdateDraft);
        setApplyingProposalId(null);
        setCopiedDraft(false);
      },
      onError: (err, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.windowDays !== requestContextRef.current.windowDays ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setAdvisorError(errorMessage(err));
      },
    }),
  );

  const applyProposalMutation = useMutation({
    mutationFn: async (proposal: ProjectSiteLogAdvisorTaskProposal) => {
      const res = await client.projects.siteLogs.applyProposal({
        projectId,
        title: proposal.title,
        description: proposal.description,
        kind: proposal.kind,
        priority: proposal.priority,
        siteLogIds: proposal.siteLogIds,
        idempotencyKey: getProposalIdempotencyKey(proposal),
      });
      return {
        proposalId: proposal.id,
        proposalKey: proposalSignature(proposal),
        taskId: res.taskId,
      };
    },
    onMutate: (proposal) => {
      setApplyingProposalId(proposal.id);
      setActionNotice(null);
      setActionError(null);
      return {
        orgId: captureCurrentOrg(),
        projectId,
        epoch: getCacheEpoch(queryClient),
        seq: requestContextRef.current.seq,
      };
    },
    onSuccess: async (data, _vars, ctx) => {
      if (ctx && ctx.epoch === getCacheEpoch(queryClient) && isSameOrgContext(ctx.orgId)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (
        !ctx ||
        ctx.seq !== requestContextRef.current.seq ||
        ctx.projectId !== projectId ||
        ctx.epoch !== getCacheEpoch(queryClient) ||
        !isSameOrgContext(ctx.orgId)
      ) {
        return;
      }
      setApplyingProposalId(null);
      setAppliedProposalKeys((prev) =>
        prev.includes(data.proposalKey) ? prev : [...prev, data.proposalKey],
      );
      setActionError(null);
      setActionNotice(t('proposalAppliedToast'));
      onReload?.();
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        ctx.seq !== requestContextRef.current.seq ||
        ctx.projectId !== projectId ||
        ctx.epoch !== getCacheEpoch(queryClient) ||
        !isSameOrgContext(ctx.orgId)
      ) {
        return;
      }
      setApplyingProposalId(null);
      setActionError(errorMessage(err));
    },
  });

  const resetMutationsRef = useRef(() => {});
  resetMutationsRef.current = () => {
    advisorMutation.reset();
    applyProposalMutation.reset();
  };

  // Reset all advisor state cleanly whenever projectId or initialResult changes.
  useEffect(() => {
    const nextWindow = initialResult?.windowDays ?? 7;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      windowDays: nextWindow,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    proposalIdempotencyKeysRef.current.clear();
    setWindowDays(nextWindow);
    setResult(initialResult ?? null);
    setClientDraftText(initialResult?.clientUpdateDraft ?? '');
    setAppliedProposalKeys([]);
    setApplyingProposalId(null);
    setCopiedDraft(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, initialResult]);

  if (!canUse) {
    return null;
  }

  const appliedKeySet = new Set(appliedProposalKeys);

  const handleWindowChange = (nextDays: ProjectSiteLogAdvisorWindowDays) => {
    if (nextDays === windowDays || applyProposalMutation.isPending) return;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      windowDays: nextDays,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    setWindowDays(nextDays);
    setResult(null);
    setClientDraftText('');
    setApplyingProposalId(null);
    setCopiedDraft(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  };

  const handleAdviseClick = () => {
    if (advisorMutation.isPending || applyProposalMutation.isPending) return;
    advisorMutation.mutate({ projectId, windowDays, locale });
  };

  const handleApplyProposal = (proposal: ProjectSiteLogAdvisorTaskProposal) => {
    if (
      isApplyDisabled ||
      appliedKeySet.has(proposalSignature(proposal)) ||
      applyProposalMutation.isPending
    ) {
      return;
    }
    applyProposalMutation.mutate(proposal);
  };

  const handleCopyClientDraft = async () => {
    const textToCopy = clientDraftText.trim();
    if (!textToCopy) return;
    setActionError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setActionError(t('copyDraftFailed'));
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedDraft(true);
      setActionNotice(t('copiedDraftToast'));
    } catch {
      setActionError(t('copyDraftFailed'));
    }
  };

  const aiStateLabel = (state: ProjectSiteLogAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const proposalKindLabel = (kind: ProjectSiteLogAdvisorProposalKind): string => {
    switch (kind) {
      case 'blocker':
        return t('kinds.blocker');
      case 'safety':
        return t('kinds.safety');
      case 'weather_delay':
        return t('kinds.weather_delay');
      case 'follow_up':
        return t('kinds.follow_up');
    }
  };

  const priorityLabel = (priority: ProjectSiteLogAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const flagLabel = (code: ProjectSiteLogAdvisorFlagCode): string => {
    switch (code) {
      case 'NO_LOGS_IN_WINDOW':
        return t('flags.NO_LOGS_IN_WINDOW');
      case 'BLOCKERS_REPORTED':
        return t('flags.BLOCKERS_REPORTED');
      case 'SAFETY_NOTES_REPORTED':
        return t('flags.SAFETY_NOTES_REPORTED');
      case 'SEVERE_WEATHER_IMPACT':
        return t('flags.SEVERE_WEATHER_IMPACT');
      case 'UNPUBLISHED_DRAFTS':
        return t('flags.UNPUBLISHED_DRAFTS');
      case 'NO_PORTAL_VISIBLE_LOGS':
        return t('flags.NO_PORTAL_VISIBLE_LOGS');
      case 'MISSING_PHOTO_EVIDENCE':
        return t('flags.MISSING_PHOTO_EVIDENCE');
    }
  };

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-site-log-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="site-log-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor={windowSelectId} className="text-xs text-muted-foreground">
              {t('windowLabel')}
            </Label>
            <NativeSelect
              id={windowSelectId}
              value={String(windowDays)}
              disabled={advisorMutation.isPending || applyProposalMutation.isPending}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (parsed === 7 || parsed === 14 || parsed === 30) {
                  handleWindowChange(parsed);
                }
              }}
              className="w-36 [&>select]:min-h-11"
              data-testid="site-log-vy-window-select"
            >
              {PROJECT_SITE_LOG_ADVISOR_WINDOW_DAYS.map((days) => (
                <NativeSelectOption key={days} value={String(days)}>
                  {t('windowOption', { days: String(days) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <Button
            type="button"
            size="sm"
            variant={result ? 'outline' : 'default'}
            className="min-h-11 shrink-0 gap-1.5"
            disabled={advisorMutation.isPending || applyProposalMutation.isPending}
            onClick={handleAdviseClick}
            data-testid="site-log-vy-advise-btn"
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
        <p className="text-xs text-muted-foreground" data-testid="site-log-vy-idle-hint">
          {t('idleHint')}
        </p>
      )}

      {advisorMutation.isPending && <RowsSkeleton rows={3} />}

      {advisorError && <ErrorText>{advisorError}</ErrorText>}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {actionNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="site-log-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="site-log-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle', { days: String(result.windowDays) })}
            titleAs="h3"
            badgeLabel={aiStateLabel(result.aiState)}
            badgeVariant={result.mode === 'ai' ? 'proposal' : 'secondary'}
          />

          <div className="space-y-4">
            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="site-log-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            {/* Verified flags, summary, and highlights */}
            <div className="space-y-2">
              {result.verifiedFlagCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="site-log-vy-flags">
                  {result.verifiedFlagCodes.map((code) => (
                    <Badge key={code} variant={flagBadgeVariant(code)}>
                      {flagLabel(code)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="site-log-vy-summary">
                {result.summary}
              </p>

              {/* Stats strip */}
              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="site-log-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.logs')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.logsValue', {
                      total: String(result.stats.logCount),
                      published: String(result.stats.publishedCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.crew')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.crewValue', {
                      total: String(result.stats.totalCrewManDays),
                      avg: String(result.stats.avgCrewCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.issues')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.issuesValue', {
                      blockers: String(result.stats.blockerLogCount),
                      safety: String(result.stats.safetyLogCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.photos')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.photosValue', {
                      total: String(result.stats.photoCount),
                      portal: String(result.stats.portalVisiblePhotoCount),
                    })}
                  </div>
                </div>
              </div>

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="site-log-vy-highlights"
                >
                  {result.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Structured Weekly Progress Breakdown */}
            <div className="grid gap-3 md:grid-cols-3">
              <div
                className="space-y-1 rounded-md border border-border bg-background p-3"
                data-testid="site-log-vy-work-completed"
              >
                <h4 className="text-xs font-semibold text-foreground">
                  {t('workCompletedHeading')}
                </h4>
                <p className="text-xs text-muted-foreground">{result.workCompletedSummary}</p>
              </div>
              <div
                className="space-y-1 rounded-md border border-border bg-background p-3"
                data-testid="site-log-vy-weather-crew"
              >
                <h4 className="text-xs font-semibold text-foreground">
                  {t('weatherCrewHeading')}
                </h4>
                <p className="text-xs text-muted-foreground">{result.weatherCrewImpact}</p>
              </div>
              <div
                className="space-y-1 rounded-md border border-border bg-background p-3"
                data-testid="site-log-vy-photo-evidence"
              >
                <h4 className="text-xs font-semibold text-foreground">
                  {t('photoEvidenceHeading')}
                </h4>
                <p className="text-xs text-muted-foreground">{result.photoEvidenceSummary}</p>
              </div>
            </div>

            {/* Copyable Client-Safe Update Draft (excludes internal blockers & safety notes) */}
            <section
              aria-label={t('clientDraftHeading')}
              className="space-y-2 rounded-md border border-border bg-background p-3"
              data-testid="site-log-vy-client-draft"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Label
                    htmlFor={clientDraftTextareaId}
                    className="text-xs font-semibold text-foreground"
                  >
                    {t('clientDraftHeading')}
                  </Label>
                  <Badge variant="success" data-testid="site-log-vy-client-safe-badge">
                    {t('clientSafeBadge')}
                  </Badge>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={handleCopyClientDraft}
                  data-testid="site-log-vy-copy-draft-btn"
                >
                  {copiedDraft ? t('copiedDraftBtn') : t('copyDraftBtn')}
                </Button>
              </div>
              <Textarea
                id={clientDraftTextareaId}
                rows={4}
                value={clientDraftText}
                onChange={(e) => {
                  setClientDraftText(e.target.value);
                  setCopiedDraft(false);
                }}
                data-testid="site-log-vy-client-draft-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('clientDraftNoAutoPublishNote')}</p>
            </section>

            {/* Escalation & Follow-Up Task Proposals (per-proposal human approval) */}
            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="site-log-vy-proposals"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('proposalsHeading', { count: String(result.taskProposals.length) })}
              </h4>

              {isApplyDisabled && result.taskProposals.length > 0 && (
                <p className="text-xs text-muted-foreground" data-testid="site-log-vy-archived-hint">
                  {t('archivedReadOnlyHint')}
                </p>
              )}

              {result.taskProposals.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="site-log-vy-proposals-empty">
                  {t('proposalsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.taskProposals.map((proposal) => {
                    const isApplied = appliedKeySet.has(proposalSignature(proposal));
                    const isThisBusy = applyingProposalId === proposal.id;
                    return (
                      <div
                        key={proposal.id}
                        className="space-y-2 rounded-md border border-border bg-background p-3"
                        data-testid={`site-log-vy-proposal-${proposal.id}`}
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-foreground">
                                {proposal.title}
                              </span>
                              <Badge variant={proposalKindBadgeVariant(proposal.kind)}>
                                {proposalKindLabel(proposal.kind)}
                              </Badge>
                              <Badge variant={priorityBadgeVariant(proposal.priority)}>
                                {priorityLabel(proposal.priority)}
                              </Badge>
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`site-log-vy-applied-badge-${proposal.id}`}
                                >
                                  {t('proposalAppliedBadge')}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{proposal.rationale}</p>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {proposal.logDates.map((dateStr) => (
                                <Badge key={dateStr} variant="outline">
                                  {dateStr}
                                </Badge>
                              ))}
                            </div>
                          </div>

                          <Button
                            type="button"
                            size="sm"
                            variant={isApplied ? 'outline' : 'default'}
                            className="min-h-11 shrink-0"
                            disabled={
                              isApplyDisabled ||
                              isApplied ||
                              applyProposalMutation.isPending
                            }
                            onClick={() => handleApplyProposal(proposal)}
                            data-testid={`site-log-vy-apply-btn-${proposal.id}`}
                          >
                            {isApplied
                              ? t('proposalAppliedBadge')
                              : isThisBusy
                                ? t('creatingTaskBtn')
                                : t('approveCreateTaskBtn')}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
