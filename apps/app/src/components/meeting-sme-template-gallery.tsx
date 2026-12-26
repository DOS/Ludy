// SPDX-License-Identifier: AGPL-3.0-only
// Vietnam SME Industry Minutes Template Gallery UI (Initiative 4L-1, #13007):
// - MeetingSmeTemplateBar: compact AI-off Smart Context Recommendation bar + Gallery/Preview modal
//   mounted inside MeetingPlaybookStudio (zero extra RPCs on mount; viewer fail-closed).
// - MinutesTemplatesSmeInstaller: compact Settings -> Apps org installer trigger + closed-by-default modal
//   mounted inside MinutesTemplatesCard (Owner/Admin 1-click deduped install, TEMPLATES_ACTIVE_MAX aware).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import {
  NOTES_BODY_MAX,
  TEMPLATES_ACTIVE_MAX,
  type BuiltInSummaryTemplate,
  type MeetingLabel,
  type MeetingLink,
  type MeetingSummaryTemplate,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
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
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  SME_TEMPLATE_CATEGORIES,
  appendSmeScaffoldToNotes,
  buildOrgTemplateCreatePayload,
  buildSmeTemplateNoteScaffold,
  canInstallMoreOrgTemplates,
  countActiveOrgTemplates,
  filterSmeMinutesTemplates,
  findMatchingActiveOrgTemplate,
  getSmeMinutesTemplateById,
  getSmeMinutesTemplates,
  getSmeTemplateGalleryCopy,
  isNotesConflictError,
  isTemplateNameTakenError,
  recommendSmeTemplate,
  resolveSmeTemplateLocale,
  type SmeMinutesTemplate,
  type SmeTemplateCategory,
  type SmeTemplateId,
} from '../lib/meeting-sme-templates.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

const COPY_RESET_MS = 2_000;
const EMPTY_LINKS: readonly MeetingLink[] = [];
const EMPTY_LABELS: readonly MeetingLabel[] = [];
const EMPTY_ORG_TEMPLATES: readonly MinutesTemplateView[] = [];

type InlineFeedback =
  | { readonly kind: 'status'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string };

function isOrgAdminRole(orgRole: string | null | undefined): boolean {
  return orgRole === 'owner' || orgRole === 'admin';
}

function hasDirtyDetailNotesEditor(serverBody?: string): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  const notesCard = document.querySelector('[data-testid="meeting-notes"]');
  if (!notesCard) return false;
  if (notesCard.querySelector('[data-testid="meeting-notes-discard"]') !== null) return true;
  if (typeof serverBody === 'string') {
    const textarea = notesCard.querySelector('textarea') as { value?: unknown } | null;
    if (textarea && typeof textarea.value === 'string' && textarea.value.trim() !== serverBody.trim()) {
      return true;
    }
  }
  return false;
}

function useCopyScaffoldFeedback(resetKey: string) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopyState('idle');
  }, [resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copyScaffold = (text: string) => {
    if (text.trim() === '') return;
    const seq = ++seqRef.current;
    void (async () => {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      const ok = await copyPlainText(text, clipboard);
      if (!mountedRef.current || seqRef.current !== seq) return;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (ok) {
        setCopyState('copied');
        timerRef.current = setTimeout(() => {
          if (!mountedRef.current || seqRef.current !== seq) return;
          setCopyState('idle');
          timerRef.current = null;
        }, COPY_RESET_MS);
      } else {
        setCopyState('failed');
      }
    })();
  };

  return { copyState, copyScaffold };
}

function invalidateMeetingTemplateQueries(meetingId: string): void {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId } }) });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.templateSuggest.suggest.key({ input: { meetingId } }),
  });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.templateSuggest.status.key({ input: { meetingId } }),
  });
}

export interface MeetingSmeTemplateBarProps {
  readonly slug: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly summaryTemplate: MeetingSummaryTemplate;
  readonly isRecorder: boolean;
  readonly orgRole: string | null | undefined;
}

/**
 * Compact Smart Context Recommendation bar + 8-template SME Gallery & Preview Dialog
 * rendered inside MeetingPlaybookStudio on Meeting Detail Summary tab.
 * Preserves 0 mount RPCs: links/labels are cache-only (`enabled: false`), and `meetings.template.list`
 * loads only when the Gallery modal is explicitly opened.
 */
export function MeetingSmeTemplateBar({
  slug,
  meetingId,
  meetingTitle,
  summaryTemplate,
  isRecorder,
  orgRole,
}: MeetingSmeTemplateBarProps) {
  const locale = resolveSmeTemplateLocale(useLocale());
  const copy = getSmeTemplateGalleryCopy(locale);
  const scopeKey = `${slug}:${meetingId}`;
  const isViewerOrUnknown = !orgRole || orgRole === 'viewer';
  const canManageOrgTemplates = isOrgAdminRole(orgRole);

  const [galleryOpen, setGalleryOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<SmeTemplateCategory>('all');
  const [previewTemplateId, setPreviewTemplateId] = useState<SmeTemplateId | null>(null);
  const [feedback, setFeedback] = useState<InlineFeedback | null>(null);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const epochRef = useRef(0);
  const applyInFlightRef = useRef(false);
  const notesInFlightRef = useRef(false);

  // Cache-only reads of links and labels populated by sibling cards (ZERO extra RPCs on mount).
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const labelsQuery = useQuery({
    ...orpc.meetings.label.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });

  // Load org templates ONLY when the Gallery modal is explicitly opened (and never for viewers).
  const orgTemplatesQuery = useQuery({
    ...orpc.meetings.template.list.queryOptions({ input: {} }),
    enabled: !isViewerOrUnknown && galleryOpen,
  });

  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      applyInFlightRef.current = false;
      notesInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    epochRef.current += 1;
    applyInFlightRef.current = false;
    notesInFlightRef.current = false;
    setGalleryOpen(false);
    setSelectedCategory('all');
    setPreviewTemplateId(null);
    setFeedback(null);
  }, [scopeKey]);

  const templates = useMemo(() => getSmeMinutesTemplates(locale), [locale]);
  const cachedLinks = Array.isArray(linksQuery.data) ? linksQuery.data : EMPTY_LINKS;
  const cachedLabels = Array.isArray(labelsQuery.data?.labels) ? labelsQuery.data.labels : EMPTY_LABELS;
  const orgTemplates = Array.isArray(orgTemplatesQuery.data?.templates)
    ? orgTemplatesQuery.data.templates
    : EMPTY_ORG_TEMPLATES;
  const activeOrgCount = useMemo(() => countActiveOrgTemplates(orgTemplates), [orgTemplates]);

  const recommendation = useMemo(
    () =>
      recommendSmeTemplate({
        meetingTitle,
        links: cachedLinks,
        labels: cachedLabels,
        summaryTemplate,
        locale,
      }),
    [meetingTitle, cachedLinks, cachedLabels, summaryTemplate, locale],
  );
  const recommendedTemplate = useMemo(
    () => getSmeMinutesTemplateById(recommendation.templateId, locale),
    [recommendation.templateId, locale],
  );

  const visibleTemplates = useMemo(
    () => filterSmeMinutesTemplates(templates, selectedCategory),
    [templates, selectedCategory],
  );

  const previewTemplate: SmeMinutesTemplate | null = useMemo(
    () => (previewTemplateId !== null ? getSmeMinutesTemplateById(previewTemplateId, locale) : null),
    [previewTemplateId, locale],
  );
  const previewScaffold = useMemo(
    () => (previewTemplate ? buildSmeTemplateNoteScaffold(previewTemplate) : ''),
    [previewTemplate],
  );
  const matchedOrgForPreview = useMemo(
    () => (previewTemplate ? findMatchingActiveOrgTemplate(previewTemplate, orgTemplates) : null),
    [previewTemplate, orgTemplates],
  );

  const { copyState, copyScaffold } = useCopyScaffoldFeedback(`${scopeKey}:${previewTemplateId ?? ''}`);

  const applyMutation = useMutation({
    mutationFn: async (vars: {
      mode: 'org' | 'install_and_apply' | 'base';
      targetMeetingId: string;
      template: SmeMinutesTemplate;
      existingTemplateId?: string | undefined;
      scopeKey: string;
      epoch: number;
      cacheEpoch: number;
    }): Promise<
      | { mode: 'org' | 'install_and_apply' | 'base'; name: string; baseTemplate: BuiltInSummaryTemplate }
      | { mode: 'cancelled' }
    > => {
      if (vars.mode === 'org' && vars.existingTemplateId) {
        await orpc.meetings.setTemplate.call({
          meetingId: vars.targetMeetingId,
          summaryTemplate: 'custom',
          templateId: vars.existingTemplateId,
        });
        return { mode: 'org', name: vars.template.name, baseTemplate: vars.template.baseTemplate };
      }
      if (vars.mode === 'install_and_apply') {
        const payload = buildOrgTemplateCreatePayload(vars.template);
        const created = await orpc.meetings.template.create.call(payload);
        if (
          !mountedRef.current ||
          activeScopeRef.current !== vars.scopeKey ||
          epochRef.current !== vars.epoch ||
          getCacheEpoch(queryClient) !== vars.cacheEpoch
        ) {
          if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
            void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
          }
          return { mode: 'cancelled' };
        }
        try {
          await orpc.meetings.setTemplate.call({
            meetingId: vars.targetMeetingId,
            summaryTemplate: 'custom',
            templateId: created.templateId,
          });
        } catch (err) {
          if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
            void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
          }
          throw err;
        }
        return { mode: 'install_and_apply', name: payload.name, baseTemplate: vars.template.baseTemplate };
      }
      await orpc.meetings.setTemplate.call({
        meetingId: vars.targetMeetingId,
        summaryTemplate: vars.template.baseTemplate,
      });
      return { mode: 'base', name: vars.template.name, baseTemplate: vars.template.baseTemplate };
    },
    onSuccess: (res, vars) => {
      if (res.mode === 'cancelled') return;
      const sameCache = getCacheEpoch(queryClient) === vars.cacheEpoch;
      if (sameCache) {
        if (res.mode === 'install_and_apply') {
          void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
        }
        invalidateMeetingTemplateQueries(vars.targetMeetingId);
      }
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      const message =
        res.mode === 'org'
          ? copy.appliedOrgToast(res.name)
          : res.mode === 'install_and_apply'
            ? copy.installedAndAppliedToast(res.name)
            : copy.appliedBaseToast(copy.baseTemplateNames[res.baseTemplate]);
      setFeedback({ kind: 'status', text: message });
      toast(message, 'success');
    },
    onError: (err, vars) => {
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      if (isTemplateNameTakenError(err)) {
        if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
          void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
        }
        setFeedback({ kind: 'error', text: copy.templateNameTakenError });
        return;
      }
      setFeedback({ kind: 'error', text: errorMessage(err) });
    },
    onSettled: (_data, _err, vars) => {
      if (activeScopeRef.current === vars.scopeKey && epochRef.current === vars.epoch) {
        applyInFlightRef.current = false;
      }
    },
  });

  const insertNotesMutation = useMutation({
    mutationFn: async (vars: {
      targetMeetingId: string;
      scaffold: string;
      scopeKey: string;
      epoch: number;
      cacheEpoch: number;
    }): Promise<
      | { kind: 'saved'; mode: 'initialized' | 'appended' }
      | { kind: 'already' }
      | { kind: 'full'; max: number }
      | { kind: 'dirty' }
      | { kind: 'cancelled' }
    > => {
      if (hasDirtyDetailNotesEditor()) {
        return { kind: 'dirty' };
      }
      const latest = await orpc.meetings.results.notesGet.call({ meetingId: vars.targetMeetingId });
      if (
        !mountedRef.current ||
        activeScopeRef.current !== vars.scopeKey ||
        epochRef.current !== vars.epoch ||
        getCacheEpoch(queryClient) !== vars.cacheEpoch
      ) {
        return { kind: 'cancelled' };
      }
      const currentBody = typeof latest?.body === 'string' ? latest.body : '';
      if (hasDirtyDetailNotesEditor(currentBody)) {
        return { kind: 'dirty' };
      }
      const merged = appendSmeScaffoldToNotes(currentBody, vars.scaffold, NOTES_BODY_MAX);
      if (merged.kind === 'already') return { kind: 'already' };
      if (merged.kind === 'full') return { kind: 'full', max: merged.max };
      await orpc.meetings.results.notesSave.call({
        meetingId: vars.targetMeetingId,
        body: merged.nextBody,
        basedOn: latest?.updatedAt ?? null,
      });
      return { kind: 'saved', mode: merged.mode };
    },
    onSuccess: (res, vars) => {
      if (res.kind === 'cancelled') return;
      const sameCache = getCacheEpoch(queryClient) === vars.cacheEpoch;
      if (res.kind === 'saved' && sameCache) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.notesGet.key({ input: { meetingId: vars.targetMeetingId } }),
        });
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.notesMinutes.status.key({ input: { meetingId: vars.targetMeetingId } }),
        });
      }
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      if (res.kind === 'saved') {
        const msg = copy.notesInsertedToast(res.mode);
        setFeedback({ kind: 'status', text: msg });
        toast(msg, 'success');
      } else if (res.kind === 'already') {
        setFeedback({ kind: 'status', text: copy.notesAlreadyPresent });
      } else if (res.kind === 'full') {
        setFeedback({ kind: 'error', text: copy.notesFullError(res.max) });
      } else if (res.kind === 'dirty') {
        setFeedback({ kind: 'error', text: copy.notesDirtyError });
      }
    },
    onError: (err, vars) => {
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      if (isNotesConflictError(err)) {
        setFeedback({ kind: 'error', text: copy.notesConflictError });
        return;
      }
      setFeedback({ kind: 'error', text: errorMessage(err) });
    },
    onSettled: (_data, _err, vars) => {
      if (activeScopeRef.current === vars.scopeKey && epochRef.current === vars.epoch) {
        notesInFlightRef.current = false;
      }
    },
  });

  // Fail-closed viewer gate.
  if (isViewerOrUnknown) {
    return null;
  }

  const applyPending =
    applyMutation.isPending &&
    applyMutation.variables?.scopeKey === scopeKey &&
    applyMutation.variables?.epoch === epochRef.current;
  const notesPending =
    insertNotesMutation.isPending &&
    insertNotesMutation.variables?.scopeKey === scopeKey &&
    insertNotesMutation.variables?.epoch === epochRef.current;

  const openGalleryList = () => {
    setPreviewTemplateId(null);
    setFeedback(null);
    setGalleryOpen(true);
  };

  const openPreview = (id: SmeTemplateId) => {
    setPreviewTemplateId(id);
    setFeedback(null);
    setGalleryOpen(true);
  };

  const handleOpenChange = (next: boolean) => {
    setGalleryOpen(next);
    if (!next) {
      setPreviewTemplateId(null);
      setFeedback(null);
    }
  };

  const handleApply = (mode: 'org' | 'install_and_apply' | 'base') => {
    if (!previewTemplate || !isRecorder || applyPending || applyInFlightRef.current) return;
    if (mode !== 'base' && orgTemplatesQuery.isLoading && !orgTemplatesQuery.isError) return;
    if (mode === 'org' && !matchedOrgForPreview) return;
    if (mode === 'install_and_apply' && (!canManageOrgTemplates || !canInstallMoreOrgTemplates(activeOrgCount))) {
      return;
    }
    applyInFlightRef.current = true;
    setFeedback(null);
    applyMutation.mutate({
      mode,
      targetMeetingId: meetingId,
      template: previewTemplate,
      existingTemplateId: matchedOrgForPreview?.id,
      scopeKey,
      epoch: epochRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const handleInsertNotes = () => {
    if (!previewTemplate || !isRecorder || notesPending || notesInFlightRef.current) return;
    notesInFlightRef.current = true;
    setFeedback(null);
    insertNotesMutation.mutate({
      targetMeetingId: meetingId,
      scaffold: previewScaffold,
      scopeKey,
      epoch: epochRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const copyAnnouncement =
    copyState === 'copied'
      ? copy.copiedScaffoldButton
      : copyState === 'failed'
        ? copy.copyScaffoldFailed
        : '';

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="meeting-sme-recommendation-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{copy.recBarLabel}</span>
            <Badge variant="secondary" className="text-xs" data-testid="sme-rec-reason">
              {recommendation.reason}
            </Badge>
          </div>
          <p className="text-sm font-medium text-foreground" data-testid="sme-rec-title">
            {recommendedTemplate.name}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => openPreview(recommendedTemplate.id)}
            data-testid="sme-rec-preview-btn"
          >
            {copy.recPreviewButton}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className={PHONE_TARGET}
            onClick={openGalleryList}
            data-testid="sme-gallery-trigger"
          >
            {copy.galleryTriggerButton(templates.length)}
          </Button>
        </div>
      </div>

      {galleryOpen && (
        <Dialog open={galleryOpen} onOpenChange={handleOpenChange}>
          <DialogContent
            className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto"
            closeLabel={copy.galleryCloseLabel}
            data-testid="sme-template-gallery-dialog"
          >
            <DialogHeader>
              <DialogTitle>
                {previewTemplate ? previewTemplate.name : copy.galleryDialogTitle}
              </DialogTitle>
              <DialogDescription>
                {previewTemplate ? previewTemplate.description : copy.galleryDialogDesc}
              </DialogDescription>
            </DialogHeader>

            {orgTemplatesQuery.isLoading && (
              <p className="text-xs text-muted-foreground" data-testid="sme-gallery-org-loading">
                {copy.loadingOrgTemplates}
              </p>
            )}
            {orgTemplatesQuery.isError && (
              <p className="text-xs text-muted-foreground" role="status" data-testid="sme-gallery-org-error">
                {copy.orgTemplatesLoadError}
              </p>
            )}

            {previewTemplate === null ? (
              <div className="space-y-3">
                <div
                  role="group"
                  aria-label={copy.categoryGroupLabel}
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="sme-gallery-categories"
                >
                  {SME_TEMPLATE_CATEGORIES.map((category) => {
                    const count = filterSmeMinutesTemplates(templates, category).length;
                    const active = selectedCategory === category;
                    return (
                      <Button
                        key={category}
                        type="button"
                        size="sm"
                        variant={active ? 'secondary' : 'outline'}
                        aria-pressed={active}
                        className={PHONE_TARGET}
                        onClick={() => setSelectedCategory(category)}
                        data-testid={`sme-category-${category}`}
                      >
                        {`${copy.categories[category]} (${count})`}
                      </Button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" data-testid="sme-gallery-grid">
                  {visibleTemplates.map((tpl) => {
                    const isRecommended = tpl.id === recommendation.templateId;
                    const matchedOrg = findMatchingActiveOrgTemplate(tpl, orgTemplates);
                    return (
                      <div
                        key={tpl.id}
                        className="flex flex-col justify-between gap-2.5 rounded-lg border border-border bg-card p-3"
                        data-testid={`sme-gallery-card-${tpl.id}`}
                      >
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline" className="text-xs">
                              {copy.categories[tpl.category]}
                            </Badge>
                            <Badge variant="outline" className="text-xs tabular-nums">
                              {copy.sectionCountBadge(tpl.sections.length)}
                            </Badge>
                            {isRecommended && (
                              <Badge variant="secondary" className="text-xs">
                                {copy.recommendedBadge}
                              </Badge>
                            )}
                            {matchedOrg && (
                              <Badge variant="secondary" className="text-xs">
                                {copy.installedOrgBadge}
                              </Badge>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground">{tpl.description}</p>
                        </div>

                        <div className="flex items-center justify-end pt-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => openPreview(tpl.id)}
                            data-testid={`sme-card-preview-${tpl.id}`}
                          >
                            {copy.previewButton}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-4" data-testid="sme-template-preview">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setPreviewTemplateId(null);
                      setFeedback(null);
                    }}
                    data-testid="sme-preview-back"
                  >
                    {copy.backToListButton}
                  </Button>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className="text-xs">
                      {copy.categories[previewTemplate.category]}
                    </Badge>
                    <Badge variant="outline" className="text-xs">
                      {copy.baseTemplateNames[previewTemplate.baseTemplate]}
                    </Badge>
                    {matchedOrgForPreview && (
                      <Badge variant="secondary" className="text-xs" data-testid="sme-preview-installed-badge">
                        {copy.installedOrgBadge}
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <h3 className="text-xs font-medium text-foreground">{copy.previewSectionsHeading}</h3>
                  <ol className="space-y-2" data-testid="sme-preview-sections">
                    {previewTemplate.sections.map((section, idx) => (
                      <li
                        key={section.key}
                        className="rounded-md border border-border/70 bg-muted/20 p-2.5 text-xs"
                      >
                        <div className="font-medium text-foreground">{`${idx + 1}. ${section.title}`}</div>
                        <p className="mt-0.5 text-muted-foreground">
                          {`${copy.previewVyHintPrefix} ${section.hint}`}
                        </p>
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="space-y-1.5">
                  <h3 className="text-xs font-medium text-foreground">{copy.previewScaffoldHeading}</h3>
                  <p className="text-xs text-muted-foreground">{copy.previewScaffoldDesc}</p>
                  <pre
                    className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 p-3 font-mono text-xs text-foreground"
                    data-testid="sme-preview-scaffold"
                  >
                    {previewScaffold}
                  </pre>
                </div>

                {!isRecorder && (
                  <p className="text-xs text-muted-foreground" data-testid="sme-preview-non-recorder-hint">
                    {copy.nonRecorderHint}
                  </p>
                )}

                {isRecorder &&
                  matchedOrgForPreview === null &&
                  canManageOrgTemplates &&
                  !orgTemplatesQuery.isLoading &&
                  !canInstallMoreOrgTemplates(activeOrgCount) && (
                    <p className="text-xs text-destructive" data-testid="sme-preview-cap-warning">
                      {copy.orgCapReachedHint(TEMPLATES_ACTIVE_MAX)}
                    </p>
                  )}

                {feedback && (
                  <p
                    role={feedback.kind === 'error' ? 'alert' : 'status'}
                    aria-live="polite"
                    className={feedback.kind === 'error' ? 'text-xs text-destructive' : 'text-xs text-foreground'}
                    data-testid="sme-preview-feedback"
                  >
                    {feedback.text}
                  </p>
                )}

                <DialogFooter className="flex-wrap gap-2 sm:justify-between">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => copyScaffold(previewScaffold)}
                      data-testid="sme-preview-copy-scaffold"
                    >
                      {copyState === 'copied' ? copy.copiedScaffoldButton : copy.copyScaffoldButton}
                    </Button>
                    <span
                      role="status"
                      aria-live="polite"
                      className={copyState === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
                      data-testid="sme-preview-copy-status"
                    >
                      {copyAnnouncement}
                    </span>

                    {isRecorder && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={notesPending}
                        disabled={notesPending}
                        onClick={handleInsertNotes}
                        data-testid="sme-preview-insert-notes"
                      >
                        {copy.insertIntoNotesButton}
                      </Button>
                    )}
                  </div>

                  {isRecorder && (
                    <div className="flex flex-wrap items-center gap-2">
                      {matchedOrgForPreview !== null ? (
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={applyPending}
                          disabled={applyPending}
                          onClick={() => handleApply('org')}
                          data-testid="sme-preview-apply-org"
                        >
                          {copy.applyOrgTemplateButton}
                        </Button>
                      ) : canManageOrgTemplates &&
                        !orgTemplatesQuery.isError &&
                        canInstallMoreOrgTemplates(activeOrgCount) ? (
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={applyPending}
                          disabled={applyPending || orgTemplatesQuery.isLoading}
                          onClick={() => handleApply('install_and_apply')}
                          data-testid="sme-preview-install-apply"
                        >
                          {copy.installAndApplyButton}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={applyPending}
                          disabled={applyPending}
                          onClick={() => handleApply('base')}
                          data-testid="sme-preview-apply-base"
                        >
                          {copy.applyBaseTemplateButton(copy.baseTemplateNames[previewTemplate.baseTemplate])}
                        </Button>
                      )}
                    </div>
                  )}
                </DialogFooter>

                {isRecorder && canManageOrgTemplates && matchedOrgForPreview === null && (
                  <p className="text-xs text-muted-foreground">{copy.orgPrivacyHint}</p>
                )}
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

// ---------- Settings -> Apps Org Installer (mounted in MinutesTemplatesCard) ----------

export interface MinutesTemplatesSmeInstallerProps {
  readonly existingTemplates: readonly MinutesTemplateView[];
  readonly activeCount: number;
  readonly orgGeneration: number;
}

/**
 * Compact "Cài từ Kho mẫu SME" trigger + closed-by-default gallery modal inside MinutesTemplatesCard
 * for Owner/Admin 1-click org installation (deduped by normalized name, capacity-checked).
 */
export function MinutesTemplatesSmeInstaller({
  existingTemplates,
  activeCount,
  orgGeneration,
}: MinutesTemplatesSmeInstallerProps) {
  const locale = resolveSmeTemplateLocale(useLocale());
  const copy = getSmeTemplateGalleryCopy(locale);
  const triggerId = useId();

  const [open, setOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<SmeTemplateCategory>('all');
  const [expandedPreviewId, setExpandedPreviewId] = useState<SmeTemplateId | null>(null);
  const [installingId, setInstallingId] = useState<SmeTemplateId | null>(null);
  const [installedIds, setInstalledIds] = useState<ReadonlySet<SmeTemplateId>>(() => new Set());
  const [installError, setInstallError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const generationRef = useRef(orgGeneration);
  generationRef.current = orgGeneration;
  const installInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      installInFlightRef.current = false;
    };
  }, []);

  const prevGenerationRef = useRef(orgGeneration);
  useEffect(() => {
    if (prevGenerationRef.current === orgGeneration) return;
    prevGenerationRef.current = orgGeneration;
    installInFlightRef.current = false;
    setOpen(false);
    setSelectedCategory('all');
    setExpandedPreviewId(null);
    setInstallingId(null);
    setInstalledIds(new Set());
    setInstallError(null);
  }, [orgGeneration]);

  const templates = useMemo(() => getSmeMinutesTemplates(locale), [locale]);
  const visibleTemplates = useMemo(
    () => filterSmeMinutesTemplates(templates, selectedCategory),
    [templates, selectedCategory],
  );
  const pendingRefetchInstalledCount = useMemo(() => {
    let extra = 0;
    for (const id of installedIds) {
      const tpl = templates.find((item) => item.id === id);
      if (tpl && findMatchingActiveOrgTemplate(tpl, existingTemplates) === null) {
        extra += 1;
      }
    }
    return extra;
  }, [installedIds, templates, existingTemplates]);
  const effectiveActiveCount = activeCount + pendingRefetchInstalledCount;
  const hasCapacity = canInstallMoreOrgTemplates(effectiveActiveCount);

  const installMutation = useMutation({
    mutationFn: (vars: {
      template: SmeMinutesTemplate;
      orgSlug: string;
      cacheEpoch: number;
      orgGen: number;
    }) => orpc.meetings.template.create.call(buildOrgTemplateCreatePayload(vars.template)),
    onSuccess: (_data, vars) => {
      const currentOrg = (getCurrentOrg() ?? '').trim();
      const sameOrg =
        getCacheEpoch(queryClient) === vars.cacheEpoch &&
        currentOrg === vars.orgSlug &&
        generationRef.current === vars.orgGen;
      if (sameOrg) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
      }
      if (!mountedRef.current || !sameOrg) return;
      setInstalledIds((prev) => {
        if (prev.has(vars.template.id)) return prev;
        const next = new Set(prev);
        next.add(vars.template.id);
        return next;
      });
      setInstallError(null);
      toast(copy.installedOrgToast(vars.template.name), 'success');
    },
    onError: (err, vars) => {
      const currentOrg = (getCurrentOrg() ?? '').trim();
      const sameOrg =
        getCacheEpoch(queryClient) === vars.cacheEpoch &&
        currentOrg === vars.orgSlug &&
        generationRef.current === vars.orgGen;
      if (!mountedRef.current || !sameOrg) return;
      if (isTemplateNameTakenError(err)) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
        setInstallError(copy.templateNameTakenError);
        return;
      }
      setInstallError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (generationRef.current === vars.orgGen) {
        installInFlightRef.current = false;
        if (mountedRef.current) setInstallingId(null);
      }
    },
  });

  const installPending =
    installMutation.isPending && installMutation.variables?.orgGen === orgGeneration;

  const isTemplateInstalled = (tpl: SmeMinutesTemplate): boolean =>
    installedIds.has(tpl.id) || findMatchingActiveOrgTemplate(tpl, existingTemplates) !== null;

  const handleInstall = (tpl: SmeMinutesTemplate) => {
    if (!hasCapacity || installInFlightRef.current || installPending) return;
    if (isTemplateInstalled(tpl)) return;
    installInFlightRef.current = true;
    setInstallingId(tpl.id);
    setInstallError(null);
    installMutation.mutate({
      template: tpl,
      orgSlug: (getCurrentOrg() ?? '').trim(),
      cacheEpoch: getCacheEpoch(queryClient),
      orgGen: generationRef.current,
    });
  };

  return (
    <>
      <Button
        id={triggerId}
        type="button"
        size="sm"
        variant="outline"
        className={PHONE_TARGET}
        onClick={() => {
          setInstallError(null);
          setOpen(true);
        }}
        data-testid="minutes-templates-sme-trigger"
      >
        {copy.settingsTriggerButton}
      </Button>

      {open && (
        <Dialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) {
              setExpandedPreviewId(null);
              setInstallError(null);
            }
          }}
        >
          <DialogContent
            className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto"
            closeLabel={copy.galleryCloseLabel}
            data-testid="minutes-templates-sme-dialog"
          >
            <DialogHeader>
              <DialogTitle>{copy.settingsDialogTitle}</DialogTitle>
              <DialogDescription>{copy.settingsDialogDesc}</DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="tabular-nums" data-testid="sme-settings-capacity">
                  {copy.capacityCounter(effectiveActiveCount, TEMPLATES_ACTIVE_MAX)}
                </span>
                <span>{copy.orgPrivacyHint}</span>
              </div>

              <div
                role="group"
                aria-label={copy.categoryGroupLabel}
                className="flex flex-wrap items-center gap-1.5"
                data-testid="sme-settings-categories"
              >
                {SME_TEMPLATE_CATEGORIES.map((category) => {
                  const count = filterSmeMinutesTemplates(templates, category).length;
                  const active = selectedCategory === category;
                  return (
                    <Button
                      key={category}
                      type="button"
                      size="sm"
                      variant={active ? 'secondary' : 'outline'}
                      aria-pressed={active}
                      className={PHONE_TARGET}
                      onClick={() => setSelectedCategory(category)}
                      data-testid={`sme-settings-category-${category}`}
                    >
                      {`${copy.categories[category]} (${count})`}
                    </Button>
                  );
                })}
              </div>

              {installError && (
                <div role="alert" aria-live="assertive" data-testid="sme-settings-install-error">
                  <ErrorText>{installError}</ErrorText>
                </div>
              )}

              <ul className="space-y-2.5" data-testid="sme-settings-list">
                {visibleTemplates.map((tpl) => {
                  const installed = isTemplateInstalled(tpl);
                  const isExpanded = expandedPreviewId === tpl.id;
                  const isInstalling = installingId === tpl.id && installPending;
                  return (
                    <li
                      key={tpl.id}
                      className="space-y-2 rounded-lg border border-border p-3"
                      data-testid={`sme-settings-item-${tpl.id}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                            <Badge variant="outline" className="text-xs">
                              {copy.categories[tpl.category]}
                            </Badge>
                            <Badge variant="outline" className="text-xs tabular-nums">
                              {copy.sectionCountBadge(tpl.sections.length)}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground">{tpl.description}</p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-expanded={isExpanded}
                            className={PHONE_TARGET}
                            onClick={() => setExpandedPreviewId((cur) => (cur === tpl.id ? null : tpl.id))}
                            data-testid={`sme-settings-preview-${tpl.id}`}
                          >
                            {copy.previewButton}
                          </Button>

                          {installed ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              disabled
                              className={PHONE_TARGET}
                              data-testid={`sme-org-installed-${tpl.id}`}
                            >
                              {copy.alreadyInstalledButton}
                            </Button>
                          ) : !hasCapacity ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled
                              className={PHONE_TARGET}
                              data-testid={`sme-org-cap-${tpl.id}`}
                            >
                              {copy.orgCapFullButton(TEMPLATES_ACTIVE_MAX)}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              className={PHONE_TARGET}
                              loading={isInstalling}
                              disabled={installPending}
                              onClick={() => handleInstall(tpl)}
                              data-testid={`sme-org-install-${tpl.id}`}
                            >
                              {copy.installForOrgButton}
                            </Button>
                          )}
                        </div>
                      </div>

                      {isExpanded && (
                        <ol
                          className="space-y-1.5 border-t border-border/60 pt-2 text-xs"
                          data-testid={`sme-settings-sections-${tpl.id}`}
                        >
                          {tpl.sections.map((section, idx) => (
                            <li key={section.key} className="rounded bg-muted/30 p-2">
                              <div className="font-medium text-foreground">{`${idx + 1}. ${section.title}`}</div>
                              <p className="mt-0.5 text-muted-foreground">
                                {`${copy.previewVyHintPrefix} ${section.hint}`}
                              </p>
                            </li>
                          ))}
                        </ol>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
