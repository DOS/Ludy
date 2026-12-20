// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34D Slice 3 (Refs #10721): On-demand metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter.
// Strictly Vy (gm) only, zero auto-spend on mount, lazy-mounted dialog (#9293), cross-org & cache-epoch
// guarded (#9331/#9364), wraps proposals in ProposalSurface + CoworkerAttribution, and requires explicit
// human confirmation to create a new draft note via notes.create (sopStatus: 'draft', tainted: true) without
// ever overwriting or auto-publishing active SOPs/Wiki pages.
import { useMutation } from '@tanstack/react-query';
import type {
  NoteWikiSopAuditDraft,
  NoteWikiSopAuditDraftKind,
  NoteWikiSopAuditFinding,
  NoteWikiSopAuditFindingKind,
  NoteWikiSopAuditResult,
  NoteWikiSopAuditSeverity,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface NoteWikiSopAdvisorDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  notebookId?: string | undefined;
  notebookName?: string | undefined;
  initialAudit?: NoteWikiSopAuditResult | null | undefined;
  onOpenNote?: ((noteId: string) => void) | undefined;
  onDraftCreated?: ((noteId: string, docKind: 'note' | 'sop') => void) | undefined;
}

export interface NoteWikiSopAdvisorTriggerProps {
  slug: string;
  notebookId?: string | undefined;
  notebookName?: string | undefined;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
  onOpenNote?: ((noteId: string) => void) | undefined;
  onDraftCreated?: ((noteId: string, docKind: 'note' | 'sop') => void) | undefined;
}

type StateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty';

function stateNoticeKey(state: NoteWikiSopAuditResult['aiState']): StateNoticeKey | null {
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

function severityBadgeVariant(severity: NoteWikiSopAuditSeverity): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'high') return 'destructive';
  if (severity === 'medium') return 'warning';
  return 'secondary';
}

function freshnessBadgeVariant(score: number): 'success' | 'warning' | 'destructive' {
  if (score >= 80) return 'success';
  if (score >= 55) return 'warning';
  return 'destructive';
}

function findingKindKey(kind: NoteWikiSopAuditFindingKind):
  | 'findingKindStalePage'
  | 'findingKindOverdueSop'
  | 'findingKindUnverifiedSop'
  | 'findingKindOnboardingGap'
  | 'findingKindOrphanPage'
  | 'findingKindMissingFaq' {
  switch (kind) {
    case 'stale_page':
      return 'findingKindStalePage';
    case 'overdue_sop_review':
      return 'findingKindOverdueSop';
    case 'unverified_sop':
      return 'findingKindUnverifiedSop';
    case 'onboarding_ack_gap':
      return 'findingKindOnboardingGap';
    case 'orphan_page':
      return 'findingKindOrphanPage';
    case 'missing_client_faq':
      return 'findingKindMissingFaq';
  }
}

function draftKindKey(kind: NoteWikiSopAuditDraftKind):
  | 'draftKindClientFaq'
  | 'draftKindSopRefresh'
  | 'draftKindOnboardingSop' {
  switch (kind) {
    case 'client_faq':
      return 'draftKindClientFaq';
    case 'sop_refresh':
      return 'draftKindSopRefresh';
    case 'onboarding_sop':
      return 'draftKindOnboardingSop';
  }
}

function severityLabelKey(severity: NoteWikiSopAuditSeverity): 'severityHigh' | 'severityMedium' | 'severityLow' {
  if (severity === 'high') return 'severityHigh';
  if (severity === 'medium') return 'severityMedium';
  return 'severityLow';
}

function draftKey(draft: NoteWikiSopAuditDraft): string {
  return `${draft.kind}:${draft.sourceNoteId ?? ''}:${draft.title}:${draft.markdown}`;
}

interface AuditRequestContext {
  originOrg: string;
  originEpoch: number;
  seq: number;
  scopeKey: string;
  notebookId?: string | undefined;
}

interface CreateDraftContext {
  originOrg: string;
  originEpoch: number;
  auditSeq: number;
  scopeKey: string;
  draftKey: string;
  docKind: 'note' | 'sop';
  notebookId?: string | undefined;
}

function NoteWikiSopAdvisorDialogContent({
  slug,
  open,
  onOpenChange,
  notebookId,
  notebookName,
  initialAudit = null,
  onOpenNote,
  onDraftCreated,
}: NoteWikiSopAdvisorDialogProps) {
  const t = useTranslations('notes.wikiSopAdvisor');
  const tc = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const scopeKey = notebookId ?? '__all__';

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const prevSlugRef = useRef(slug);
  const requestSeqRef = useRef(0);
  const hasFetchedOnOpenRef = useRef(false);

  const [audit, setAudit] = useState<NoteWikiSopAuditResult | null>(initialAudit);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [createdDraftIds, setCreatedDraftIds] = useState<Record<string, string>>({});
  const [creatingDraftKey, setCreatingDraftKey] = useState<string | null>(null);

  const runAudit = useMutation({
    mutationFn: async (ctx: AuditRequestContext) => {
      const client = clientForOrg(ctx.originOrg);
      return client.notes.wikiSopAudit({
        ...(ctx.notebookId ? { notebookId: ctx.notebookId } : {}),
        language: locale,
      });
    },
    onSuccess: (data, ctx) => {
      if (
        !isSameOrgContext(ctx.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== ctx.originEpoch ||
        requestSeqRef.current !== ctx.seq ||
        activeScopeKeyRef.current !== ctx.scopeKey
      ) {
        return;
      }
      setAudit(data);
      setAuditError(null);
      setDraftError(null);
    },
    onError: (err, ctx) => {
      if (
        !isSameOrgContext(ctx.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== ctx.originEpoch ||
        requestSeqRef.current !== ctx.seq ||
        activeScopeKeyRef.current !== ctx.scopeKey
      ) {
        return;
      }
      setAuditError(errorMessage(err));
    },
  });

  const triggerAudit = () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setAuditError(null);
    runAudit.mutate({
      originOrg: activeSlugRef.current,
      originEpoch: getCacheEpoch(queryClient),
      seq,
      scopeKey: activeScopeKeyRef.current,
      notebookId,
    });
  };

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      requestSeqRef.current += 1;
      setAudit(null);
      setAuditError(null);
      setDraftError(null);
      setCreatedDraftIds({});
      onOpenChange(false);
    }
  }, [slug, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    if (hasFetchedOnOpenRef.current) return;
    hasFetchedOnOpenRef.current = true;
    if (initialAudit !== null) {
      setAudit(initialAudit);
      return;
    }
    triggerAudit();
    // Intentionally triggers once per dialog mount when initialAudit is absent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const createDraft = useMutation({
    mutationFn: async ({ draft, ctx }: { draft: NoteWikiSopAuditDraft; ctx: CreateDraftContext }) => {
      const client = clientForOrg(ctx.originOrg);
      return client.notes.create({
        title: draft.title,
        body: draft.markdown,
        tags: draft.tags,
        visibility: 'org',
        ...(ctx.notebookId ? { notebookId: ctx.notebookId } : {}),
        docKind: draft.targetDocKind,
        ...(draft.targetDocKind === 'sop' ? { sopStatus: 'draft' as const } : {}),
        tainted: true,
      });
    },
    onMutate: ({ ctx }) => {
      setCreatingDraftKey(ctx.draftKey);
      setDraftError(null);
    },
    onSuccess: (created, { ctx }) => {
      setCreatingDraftKey(null);
      if (
        !isSameOrgContext(ctx.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== ctx.originEpoch
      ) {
        return;
      }
      if (activeScopeKeyRef.current === ctx.scopeKey) {
        setCreatedDraftIds((prev) => ({ ...prev, [ctx.draftKey]: created.noteId }));
      }
      void queryClient.invalidateQueries({ queryKey: orpc.notes.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.notebooks.list.key() });
      onDraftCreated?.(created.noteId, ctx.docKind);
    },
    onError: (err, { ctx }) => {
      setCreatingDraftKey(null);
      if (
        !isSameOrgContext(ctx.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== ctx.originEpoch ||
        requestSeqRef.current !== ctx.auditSeq ||
        activeScopeKeyRef.current !== ctx.scopeKey
      ) {
        return;
      }
      setDraftError(errorMessage(err));
    },
  });

  const handleCreateDraft = (draft: NoteWikiSopAuditDraft) => {
    const key = draftKey(draft);
    if (createDraft.isPending || createdDraftIds[key]) return;
    createDraft.mutate({
      draft,
      ctx: {
        originOrg: activeSlugRef.current,
        originEpoch: getCacheEpoch(queryClient),
        auditSeq: requestSeqRef.current,
        scopeKey: activeScopeKeyRef.current,
        draftKey: key,
        docKind: draft.targetDocKind,
        notebookId,
      },
    });
  };

  const handleOpenFindingNote = (finding: NoteWikiSopAuditFinding) => {
    if (!finding.noteId || !onOpenNote) return;
    onOpenChange(false);
    onOpenNote(finding.noteId);
  };

  const handleOpenCreatedDraft = (noteId: string) => {
    if (!onOpenNote) return;
    onOpenChange(false);
    onOpenNote(noteId);
  };

  const noticeKey = audit ? stateNoticeKey(audit.aiState) : null;
  const scopeTitle = audit?.notebookName ?? notebookName ?? t('scopeAllShared');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[88dvh] max-w-2xl flex-col gap-4 overflow-hidden"
        closeLabel={tc('close')}
        data-testid="wiki-sop-advisor-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" size={18} className="shrink-0 text-primary" />
            <span>{t('dialogTitle')}</span>
          </DialogTitle>
          <DialogDescription>
            {t('dialogDescription', { scope: scopeTitle })}
          </DialogDescription>
        </DialogHeader>

        <div
          tabIndex={0}
          role="region"
          aria-label={t('resultsRegionLabel')}
          className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="wiki-sop-advisor-results"
        >
          {runAudit.isPending && !audit && (
            <div className="space-y-3" data-testid="wiki-sop-advisor-loading">
              <p className="text-xs text-muted-foreground">{t('loading')}</p>
              <ListSkeleton rows={4} />
            </div>
          )}

          {auditError && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3" data-testid="wiki-sop-advisor-error">
              <ErrorText>{auditError}</ErrorText>
            </div>
          )}

          {audit && (
            <>
              <ProposalSurface
                as="section"
                proposed={true}
                data-testid="wiki-sop-advisor-summary-card"
                className="space-y-3"
              >
                <CoworkerAttribution
                  coworker="gm"
                  title={t('summaryHeading')}
                  titleAs="h3"
                  badgeLabel={audit.source === 'ai' ? t('modeAi') : t('modeDeterministic')}
                  badgeVariant={audit.source === 'ai' ? 'proposal' : 'secondary'}
                  tag={audit.source === 'ai' ? 'ai' : null}
                  source={t('readOnlyNote')}
                  aside={
                    <Badge
                      variant={freshnessBadgeVariant(audit.freshnessScore)}
                      data-testid="wiki-sop-advisor-score"
                    >
                      {t('freshnessScoreBadge', { score: audit.freshnessScore })}
                    </Badge>
                  }
                />

                <p className="text-sm leading-relaxed text-foreground" data-testid="wiki-sop-advisor-summary">
                  {audit.summary}
                </p>

                {noticeKey && (
                  <p
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                    data-testid={`wiki-sop-advisor-state-${audit.aiState}`}
                  >
                    {t(noticeKey)}
                  </p>
                )}

                {audit.truncated && (
                  <p className="text-xs text-muted-foreground" data-testid="wiki-sop-advisor-truncated">
                    {t('truncatedNotice')}
                  </p>
                )}

                <div
                  className="grid grid-cols-2 gap-2 sm:grid-cols-3"
                  data-testid="wiki-sop-advisor-counts"
                >
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countScannedPages')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.scannedPages}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countOverdueSops')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.overdueSopReviews}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countStalePages')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.stalePages}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countUnverifiedSops')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.unverifiedSops}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countOrphanPages')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.orphanPages}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-background/80 p-2">
                    <div className="text-xs text-muted-foreground">{t('countOnboardingGaps')}</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {audit.counts.onboardingPendingAcks + audit.counts.onboardingOutdatedAcks}
                    </div>
                  </div>
                </div>
              </ProposalSurface>

              <section className="space-y-2" data-testid="wiki-sop-advisor-findings">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('findingsHeading', { count: audit.findings.length })}
                  </h3>
                </div>
                {audit.findings.length === 0 ? (
                  <p className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                    {t('noFindings')}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {audit.findings.map((finding, idx) => (
                      <li
                        key={`${idx}-${finding.kind}-${finding.packId ?? ''}-${finding.noteId ?? ''}`}
                        className="rounded-lg border border-border bg-card p-3"
                        data-testid={`wiki-sop-advisor-finding-${idx}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={severityBadgeVariant(finding.severity)}>
                                {t(severityLabelKey(finding.severity))}
                              </Badge>
                              <Badge variant="outline">{t(findingKindKey(finding.kind))}</Badge>
                              <span className="truncate text-sm font-medium text-foreground">
                                {finding.title}
                              </span>
                            </div>
                            <p className="text-xs text-muted-foreground">{finding.reason}</p>
                            <p className="text-xs text-foreground">{finding.actionHint}</p>
                          </div>
                          {finding.noteId && onOpenNote && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 shrink-0"
                              onClick={() => handleOpenFindingNote(finding)}
                              data-testid={`wiki-sop-advisor-open-finding-${idx}`}
                            >
                              {t('openDocument')}
                            </Button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="space-y-2" data-testid="wiki-sop-advisor-drafts">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('draftsHeading', { count: audit.drafts.length })}
                </h3>

                {draftError && (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                    <ErrorText>{draftError}</ErrorText>
                  </div>
                )}

                {audit.drafts.length === 0 ? (
                  <p className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                    {t('noDrafts')}
                  </p>
                ) : (
                  <div className="space-y-3">
                    {audit.drafts.map((draft, idx) => {
                      const key = draftKey(draft);
                      const createdNoteId = createdDraftIds[key] ?? null;
                      const isCreating = creatingDraftKey === key && createDraft.isPending;
                      return (
                        <ProposalSurface
                          key={`${idx}-${draft.kind}-${draft.sourceNoteId ?? ''}`}
                          as="article"
                          proposed={createdNoteId === null}
                          className="space-y-2.5"
                          data-testid={`wiki-sop-advisor-draft-${idx}`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="proposal">{t(draftKindKey(draft.kind))}</Badge>
                                <Badge variant="outline">
                                  {draft.targetDocKind === 'sop' ? t('targetKindSop') : t('targetKindNote')}
                                </Badge>
                                <Badge variant="secondary">{t('draftHumanReviewBadge')}</Badge>
                              </div>
                              <h4 className="text-sm font-semibold text-foreground">{draft.title}</h4>
                              <p className="text-xs text-muted-foreground">{draft.rationale}</p>
                            </div>
                          </div>

                          <pre
                            tabIndex={0}
                            aria-label={draft.title}
                            className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background/80 p-2.5 font-sans text-xs leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {draft.markdown}
                          </pre>

                          {draft.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {draft.tags.map((tag) => (
                                <Badge key={tag} variant="outline" className="text-xs">
                                  #{tag}
                                </Badge>
                              ))}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <span className="text-xs text-muted-foreground">
                              {t('draftNeverOverwriteHint')}
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                              {createdNoteId ? (
                                <>
                                  <Badge
                                    variant="success"
                                    data-testid={`wiki-sop-advisor-draft-created-${idx}`}
                                  >
                                    {t('draftCreatedBadge')}
                                  </Badge>
                                  {onOpenNote && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="min-h-11"
                                      onClick={() => handleOpenCreatedDraft(createdNoteId)}
                                      data-testid={`wiki-sop-advisor-open-draft-${idx}`}
                                    >
                                      {t('openDraft')}
                                    </Button>
                                  )}
                                </>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="default"
                                  className="min-h-11"
                                  disabled={createDraft.isPending}
                                  onClick={() => handleCreateDraft(draft)}
                                  data-testid={`wiki-sop-advisor-create-draft-${idx}`}
                                >
                                  {isCreating ? t('creatingDraft') : t('createDraftButton')}
                                </Button>
                              )}
                            </div>
                          </div>
                        </ProposalSurface>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={runAudit.isPending}
            onClick={triggerAudit}
            data-testid="wiki-sop-advisor-refresh"
          >
            {runAudit.isPending ? t('refreshing') : t('refreshButton')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="wiki-sop-advisor-close"
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NoteWikiSopAdvisorDialog(props: NoteWikiSopAdvisorDialogProps) {
  if (!props.open) return null;
  return (
    <NoteWikiSopAdvisorDialogContent
      key={props.notebookId ?? '__all__'}
      {...props}
    />
  );
}

export function NoteWikiSopAdvisorTrigger({
  slug,
  notebookId,
  notebookName,
  disabled = false,
  compact = false,
  onOpenNote,
  onDraftCreated,
}: NoteWikiSopAdvisorTriggerProps) {
  const t = useTranslations('notes.wikiSopAdvisor');
  const [open, setOpen] = useState(false);
  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setOpen(false);
    }
  }, [slug]);
  const ai = useAiAvailability('notes', { enabled: !disabled });

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className={cn('min-h-11 gap-1.5', compact && 'px-2.5 text-xs')}
        data-testid="wiki-sop-advisor-trigger"
        data-ai-status={ai.status}
      >
        <ProjectIcon name="sparkles" size={14} className="shrink-0 text-primary" />
        <span>{compact ? t('triggerCompact') : t('triggerButton')}</span>
      </Button>
      <NoteWikiSopAdvisorDialog
        slug={slug}
        open={open}
        onOpenChange={setOpen}
        notebookId={notebookId}
        notebookName={notebookName}
        onOpenNote={onOpenNote}
        onDraftCreated={onDraftCreated}
      />
    </>
  );
}
