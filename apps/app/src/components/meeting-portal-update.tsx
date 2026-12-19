// SPDX-License-Identifier: AGPL-3.0-only
// Post-meeting Client Portal status update draft panel (#6674, Round 4 #932).
// Shown ONLY when published minutes exist and at least one linked open project has a live, manageable portal link.
// Prefills a deterministic draft (AI-off parity), offers an optional metered Vy client-safe rewrite,
// requires explicit human review & save via existing projects.portal.update.save_draft (status = 'draft', never auto-publishes).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  type MeetingPortalUpdateDraftWithVyResult,
  type MeetingPortalUpdateSource,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  copyHandoffText,
  countPortalDraftStats,
  formatPortalUpdatePlainText,
  getCharLimitStatus,
  type CharLimitStatus,
} from '../lib/meeting-handoffs-workbench.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

function charCounterClass(limit: CharLimitStatus): string {
  if (limit.atLimit) return 'text-xs font-medium text-destructive tabular-nums';
  if (limit.nearLimit) return 'text-xs font-medium text-warning tabular-nums';
  return 'text-xs text-muted-foreground tabular-nums';
}

// Sensitive read that writes an audit row: avoid refetching on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// Guard against SSR unit renders (e.g. meeting-redaction.test.tsx) where runtime config is not loaded yet.
function projectsInstalled(): boolean {
  try {
    return installedModules().includes('projects');
  } catch {
    return false;
  }
}

const SAFE_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i;

/** Validates an org slug before interpolating it into a router Link param. */
export function isSafeOrgSlug(slug: string | undefined): slug is string {
  return typeof slug === 'string' && SAFE_ORG_SLUG_RE.test(slug);
}

interface VyRewriteVars {
  meetingId: string;
  portalLinkId: string;
  language: 'en' | 'vi';
  targetEpoch: number;
  draftEpoch: number;
}

interface SaveDraftSnapshot {
  projectId: string;
  portalLinkId: string;
  title: string;
  bodyMd: string;
  aiAssisted: boolean;
  sourceMeetingId: string;
  idempotencyKey: string;
  epoch: number;
}

/**
 * What to do with a Vy rewrite that has come back (#7197): put it in the editor when the text there is the default or the last Vy text, hold it for the person's choice when they typed in the editor since,
 * so a rewrite never replaces their own words without a click. Pure, so the rule is pinned without a render.
 */
export function vyRewriteAction(res: Pick<MeetingPortalUpdateDraftWithVyResult, 'ai' | 'title' | 'bodyMd'>, handEdited: boolean): 'apply' | 'ask' | 'none' {
  if (res.ai !== 'used' || !res.title || !res.bodyMd) return 'none';
  return handEdited ? 'ask' : 'apply';
}

export function MeetingPortalUpdate({
  meetingId,
  slug,
}: {
  meetingId: string;
  slug?: string | undefined;
}) {
  useModulesVersion();
  const projectsOn = projectsInstalled();
  const sourceQuery = useQuery({
    ...orpc.meetings.portalUpdate.source.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
    enabled: projectsOn,
  });

  const source = sourceQuery.data;
  if (!projectsOn || !source || !source.hasPublishedMinutes || !source.defaultDraft) {
    return null;
  }
  const projectsWithLinks = source.projects.filter((p) => p.links.length > 0);
  if (projectsWithLinks.length === 0) return null;

  return <PortalUpdateCardHost meetingId={meetingId} slug={slug} source={source} />;
}

function PortalUpdateCardHost({
  meetingId,
  slug,
  source,
}: {
  meetingId: string;
  slug: string | undefined;
  source: MeetingPortalUpdateSource;
}) {
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const effectiveSlug = slug ?? params?.slug;
  return (
    <PortalUpdateCard
      key={`${effectiveSlug ?? ''}:${meetingId}`}
      meetingId={meetingId}
      effectiveSlug={effectiveSlug}
      source={source}
    />
  );
}

function PortalUpdateCard({
  meetingId,
  effectiveSlug,
  source,
}: {
  meetingId: string;
  effectiveSlug: string | undefined;
  source: MeetingPortalUpdateSource;
}) {
  const t = useTranslations('meetings.portalUpdate');
  const f = useFormat();
  const locale = useLocale();
  const ai = useAiAvailability('meetings');

  const projects = useMemo(() => source.projects.filter((p) => p.links.length > 0), [source.projects]);
  const [pickedProjectId, setPickedProjectId] = useState(() => projects[0]?.projectId ?? '');
  const selectedProject = projects.find((p) => p.projectId === pickedProjectId) ?? projects[0]!;
  const [pickedLinkId, setPickedLinkId] = useState(() => selectedProject.links[0]?.portalLinkId ?? '');
  const selectedLink =
    selectedProject.links.find((l) => l.portalLinkId === pickedLinkId) ?? selectedProject.links[0]!;

  const defaultDraft = source.defaultDraft!;
  const [title, setTitle] = useState(defaultDraft.title);
  const [bodyMd, setBodyMd] = useState(defaultDraft.bodyMd);
  const [dirty, setDirty] = useState(false);
  // The person typed in the title or the body since the text was last set by the default draft, a reset or an accepted Vy rewrite. A ref, not state: the mutation's callbacks are the ones of the render
  // that clicked, so a word typed while Vy is writing must still be seen when the answer comes back.
  const handEditedRef = useRef(false);
  // A Vy rewrite that came back while the person's own words were in the editor: shown for a choice, never applied by itself.
  const [vyProposal, setVyProposal] = useState<{ title: string; bodyMd: string } | null>(null);
  const [aiAssisted, setAiAssisted] = useState(false);
  const [vyState, setVyState] = useState<MeetingPortalUpdateDraftWithVyResult['ai'] | null>(null);
  const [vyError, setVyError] = useState<unknown>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [savedUpdateId, setSavedUpdateId] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const prevMeetingIdRef = useRef<string>(meetingId);
  const mountedRef = useRef(true);
  // targetEpochRef increments on target/lifecycle resets (reset, project/link switch, proposal accept, meeting switch, unmount)
  // to discard stale Vy responses; draftEpochRef additionally increments on every manual edit to fence Save callbacks and
  // prevent late Vy responses from auto-applying over mid-flight typing.
  const targetEpochRef = useRef(0);
  const draftEpochRef = useRef(0);
  // Synchronous in-flight locks prevent rapid double-clicks before React commits isPending.
  const vyInFlightRef = useRef(false);
  const saveInFlightRef = useRef(false);
  // Synchronized in useEffect and select change handlers (never mutated during render).
  const shownLinkRef = useRef(selectedLink.portalLinkId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      targetEpochRef.current += 1;
      draftEpochRef.current += 1;
      vyInFlightRef.current = false;
      saveInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (shownLinkRef.current !== selectedLink.portalLinkId) {
      shownLinkRef.current = selectedLink.portalLinkId;
      targetEpochRef.current += 1;
      draftEpochRef.current += 1;
    }
  }, [selectedLink.portalLinkId]);

  const rewriteWithVy = useMutation({
    mutationFn: ({ meetingId: targetMeetingId, portalLinkId, language }: VyRewriteVars) =>
      orpc.meetings.portalUpdate.draftWithVy.call({
        meetingId: targetMeetingId,
        portalLinkId,
        language,
      }),
    onSuccess: (res: MeetingPortalUpdateDraftWithVyResult, vars: VyRewriteVars) => {
      if (
        !mountedRef.current ||
        vars.targetEpoch !== targetEpochRef.current ||
        vars.portalLinkId !== shownLinkRef.current
      ) {
        return;
      }
      setVyError(null);
      const editedSinceRequest = handEditedRef.current || vars.draftEpoch !== draftEpochRef.current;
      const action = vyRewriteAction(res, editedSinceRequest);
      // While a rewrite waits for the person's choice, their own text is still in the editor: no "Vy rewrote this" line.
      setVyState(action === 'ask' ? null : res.ai);
      if (action === 'ask') setVyProposal({ title: res.title as string, bodyMd: res.bodyMd as string });
      if (action === 'apply') {
        setTitle(res.title as string);
        setBodyMd(res.bodyMd as string);
        setAiAssisted(true);
        setDirty(true);
        draftEpochRef.current += 1;
        idempotencyKeyRef.current = null;
        setSavedUpdateId(null);
        setSaveError(null);
        if (!saveInFlightRef.current) saveDraft.reset();
      }
    },
    onError: (error: unknown, vars: VyRewriteVars) => {
      if (
        !mountedRef.current ||
        vars.targetEpoch !== targetEpochRef.current ||
        vars.portalLinkId !== shownLinkRef.current
      ) {
        return;
      }
      setVyError(error);
    },
    onSettled: () => {
      vyInFlightRef.current = false;
    },
  });

  const saveDraft = useMutation({
    mutationFn: (snapshot: SaveDraftSnapshot) =>
      orpc.projects.portal.updateSaveDraft.call({
        portalLinkId: snapshot.portalLinkId,
        title: snapshot.title,
        bodyMd: snapshot.bodyMd,
        aiAssisted: snapshot.aiAssisted,
        sourceMeetingId: snapshot.sourceMeetingId,
        idempotencyKey: snapshot.idempotencyKey,
      }),
    onSuccess: (res, snapshot: SaveDraftSnapshot) => {
      void queryClient.invalidateQueries({
        queryKey: orpc.projects.portal.linkList.queryOptions({ input: { projectId: snapshot.projectId } }).queryKey,
      });
      if (
        !mountedRef.current ||
        snapshot.epoch !== draftEpochRef.current ||
        snapshot.portalLinkId !== shownLinkRef.current
      ) {
        return;
      }
      setSaveError(null);
      setSavedUpdateId(res.update.id);
      idempotencyKeyRef.current = null;
    },
    onError: (error: unknown, snapshot: SaveDraftSnapshot) => {
      if (
        !mountedRef.current ||
        snapshot.epoch !== draftEpochRef.current ||
        snapshot.portalLinkId !== shownLinkRef.current
      ) {
        return;
      }
      setSaveError(error);
    },
    onSettled: () => {
      saveInFlightRef.current = false;
    },
  });

  const clearMutationErrors = () => {
    setVyError(null);
    setSaveError(null);
    if (!vyInFlightRef.current) rewriteWithVy.reset();
    if (!saveInFlightRef.current) saveDraft.reset();
  };

  const touch = () => {
    draftEpochRef.current += 1;
    idempotencyKeyRef.current = null;
    setSavedUpdateId(null);
    clearMutationErrors();
  };

  const resetDraftState = () => {
    targetEpochRef.current += 1;
    setTitle(defaultDraft.title);
    setBodyMd(defaultDraft.bodyMd);
    setDirty(false);
    handEditedRef.current = false;
    setVyProposal(null);
    setAiAssisted(false);
    setVyState(null);
    touch();
  };

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    const firstProject = projects[0];
    const firstLinkId = firstProject?.links[0]?.portalLinkId ?? '';
    shownLinkRef.current = firstLinkId;
    setPickedProjectId(firstProject?.projectId ?? '');
    setPickedLinkId(firstLinkId);
    setTitle(defaultDraft.title);
    setBodyMd(defaultDraft.bodyMd);
    setDirty(false);
    handEditedRef.current = false;
    setVyProposal(null);
    setAiAssisted(false);
    setVyState(null);
    targetEpochRef.current += 1;
    draftEpochRef.current += 1;
    idempotencyKeyRef.current = null;
    setSavedUpdateId(null);
    setVyError(null);
    setSaveError(null);
  }, [meetingId, projects, defaultDraft.title, defaultDraft.bodyMd]);

  useEffect(() => {
    if (!dirty) {
      setTitle(defaultDraft.title);
      setBodyMd(defaultDraft.bodyMd);
      setAiAssisted(false);
    }
  }, [defaultDraft.title, defaultDraft.bodyMd, dirty]);

  const projectFieldId = useId();
  const linkFieldId = useId();
  const titleFieldId = useId();
  const titleCountId = useId();
  const bodyFieldId = useId();
  const bodyCountId = useId();
  const blockedReasonId = useId();
  const saveDisabledReasonId = useId();
  const copy = useCopyFeedback(copyHandoffText);

  const showVyButton = ai.status !== 'off' && source.ai.reason !== 'off';
  const blockedKey =
    ai.status === 'budgetStop' || source.ai.reason === 'budget'
      ? 'budget'
      : source.ai.reason === 'paused'
        ? 'paused'
        : null;
  const blockedReason = blockedKey ? t(`blocked.${blockedKey}`) : null;
  const estimate = source.ai.estimate;
  const estimateTokens = estimate ? estimate.inputTokens + estimate.outputTokens : null;

  const trimmedTitleLength = title.trim().length;
  const trimmedBodyLength = bodyMd.trim().length;
  const titleBlank = trimmedTitleLength === 0;
  const bodyBlank = trimmedBodyLength === 0;
  const titleOverLimit = trimmedTitleLength > MEETING_PORTAL_UPDATE_TITLE_MAX;
  const bodyOverLimit = trimmedBodyLength > MEETING_PORTAL_UPDATE_BODY_MAX;
  const titleInvalid = titleBlank || titleOverLimit;
  const bodyInvalid = bodyBlank || bodyOverLimit;
  const blankFields = titleBlank || bodyBlank;
  const overLimitFields = titleOverLimit || bodyOverLimit;
  const isMutating = saveDraft.isPending || rewriteWithVy.isPending;
  const canSave = !blankFields && !overLimitFields && !isMutating && savedUpdateId === null;
  const canCopy = trimmedTitleLength > 0 || trimmedBodyLength > 0;
  const canReset = dirty || aiAssisted;
  const titleLimit = getCharLimitStatus(title, MEETING_PORTAL_UPDATE_TITLE_MAX);
  const bodyLimit = getCharLimitStatus(bodyMd, MEETING_PORTAL_UPDATE_BODY_MAX);
  const bodyStats = countPortalDraftStats(bodyMd);

  const titleDescribedBy = [titleCountId, titleBlank ? saveDisabledReasonId : null]
    .filter((id): id is string => id !== null)
    .join(' ');
  const bodyDescribedBy = [bodyCountId, bodyBlank ? saveDisabledReasonId : null]
    .filter((id): id is string => id !== null)
    .join(' ');
  const saveDescribedByIds = [
    blankFields ? saveDisabledReasonId : null,
    titleOverLimit ? titleCountId : null,
    bodyOverLimit ? bodyCountId : null,
  ].filter((id): id is string => id !== null);
  const saveDescribedBy = saveDescribedByIds.length > 0 ? saveDescribedByIds.join(' ') : undefined;

  const copyDraft = () => {
    const plainText = formatPortalUpdatePlainText({ title, bodyMd });
    copy.run(plainText);
  };

  const handleRewriteWithVy = () => {
    if (
      blockedReason ||
      vyInFlightRef.current ||
      saveInFlightRef.current ||
      rewriteWithVy.isPending ||
      saveDraft.isPending
    ) {
      return;
    }
    vyInFlightRef.current = true;
    targetEpochRef.current += 1;
    const targetEpoch = targetEpochRef.current;
    const draftEpoch = draftEpochRef.current;
    setVyError(null);
    setVyProposal(null);
    rewriteWithVy.mutate({
      meetingId,
      portalLinkId: selectedLink.portalLinkId,
      language: locale === 'en' ? 'en' : 'vi',
      targetEpoch,
      draftEpoch,
    });
  };

  const handleSaveDraft = () => {
    if (
      !canSave ||
      saveInFlightRef.current ||
      vyInFlightRef.current ||
      saveDraft.isPending ||
      rewriteWithVy.isPending
    ) {
      return;
    }
    const trimmedTitle = title.trim();
    const trimmedBody = bodyMd.trim();
    if (
      trimmedTitle.length === 0 ||
      trimmedBody.length === 0 ||
      trimmedTitle.length > MEETING_PORTAL_UPDATE_TITLE_MAX ||
      trimmedBody.length > MEETING_PORTAL_UPDATE_BODY_MAX
    ) {
      return;
    }
    idempotencyKeyRef.current ??= crypto.randomUUID();
    const idempotencyKey = idempotencyKeyRef.current;
    saveInFlightRef.current = true;
    setSaveError(null);
    const snapshot: SaveDraftSnapshot = {
      projectId: selectedProject.projectId,
      portalLinkId: selectedLink.portalLinkId,
      title: trimmedTitle,
      bodyMd: trimmedBody,
      aiAssisted,
      sourceMeetingId: meetingId,
      idempotencyKey,
      epoch: draftEpochRef.current,
    };
    saveDraft.mutate(snapshot);
  };

  return (
    <section
      className="space-y-3 rounded-lg border p-3"
      data-testid="meeting-portal-update"
      aria-label={t('title')}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('desc')}</p>
        </div>
        {isSafeOrgSlug(effectiveSlug) ? (
          <Link
            to="/$slug/projects/$id"
            params={{ slug: effectiveSlug, id: selectedProject.projectId }}
            className="inline-flex min-h-11 items-center text-xs font-medium text-link underline"
            data-testid="portal-update-project-link"
          >
            {t('openProject')}
          </Link>
        ) : effectiveSlug ? (
          <span
            className="inline-flex min-h-11 items-center text-xs font-medium text-muted-foreground"
            data-testid="portal-update-project-label"
          >
            {selectedProject.projectName}
          </span>
        ) : null}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={projectFieldId} className="text-xs font-medium text-muted-foreground">
            {t('projectLabel')}
          </label>
          <NativeSelect
            id={projectFieldId}
            value={selectedProject.projectId}
            disabled={isMutating}
            className="w-full min-h-11"
            data-testid="portal-update-project-select"
            onChange={(e) => {
              const nextProject = projects.find((p) => p.projectId === e.target.value) ?? projects[0]!;
              const nextLinkId = nextProject.links[0]?.portalLinkId ?? '';
              shownLinkRef.current = nextLinkId;
              setPickedProjectId(nextProject.projectId);
              setPickedLinkId(nextLinkId);
              resetDraftState();
            }}
          >
            {projects.map((p) => (
              <NativeSelectOption key={p.projectId} value={p.projectId}>
                {p.projectName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <label htmlFor={linkFieldId} className="text-xs font-medium text-muted-foreground">
            {t('linkLabel')}
          </label>
          <NativeSelect
            id={linkFieldId}
            value={selectedLink.portalLinkId}
            disabled={isMutating}
            className="w-full min-h-11"
            data-testid="portal-update-link-select"
            onChange={(e) => {
              const nextLink =
                selectedProject.links.find((l) => l.portalLinkId === e.target.value) ?? selectedProject.links[0]!;
              shownLinkRef.current = nextLink.portalLinkId;
              setPickedLinkId(nextLink.portalLinkId);
              resetDraftState();
            }}
          >
            {selectedProject.links.map((l) => (
              <NativeSelectOption key={l.portalLinkId} value={l.portalLinkId}>
                {l.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div
        role="note"
        className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
        data-testid="portal-update-warning"
      >
        {t('warning')}
      </div>
      {(defaultDraft.leftOut?.summary || defaultDraft.leftOut?.title || (defaultDraft.leftOut?.lines ?? 0) > 0) && (
        <p className="text-xs text-muted-foreground" data-testid="portal-update-left-out">
          {[defaultDraft.leftOut?.summary ? t('leftOutSummary') : null, defaultDraft.leftOut?.title ? t('leftOutTitle') : null, (defaultDraft.leftOut?.lines ?? 0) > 0 ? t('leftOutLines', { count: String(defaultDraft.leftOut?.lines ?? 0) }) : null]
            .filter((part) => part !== null)
            .join(' ')}
        </p>
      )}

      {showVyButton && (
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            aiModule="meetings"
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            loading={rewriteWithVy.isPending}
            disabled={isMutating}
            blockedReason={blockedReason}
            {...(blockedReason ? { blockedReasonId } : {})}
            data-testid="portal-update-vy-btn"
            onClick={handleRewriteWithVy}
          >
            {rewriteWithVy.isPending ? t('vyRewriting') : t('vyRewriteBtn')}
          </AiActionButton>
          {blockedReason && (
            <span id={blockedReasonId} className="text-xs text-muted-foreground" role="status">
              {blockedReason}
            </span>
          )}
          {!blockedReason && estimate !== null && estimate.cost !== null && (
            <span className="text-xs text-muted-foreground" data-testid="portal-update-vy-estimate">
              {t('estimate', { cost: f.aiAmount(estimate.cost) })}
            </span>
          )}
          {!blockedReason && (estimate === null || estimate.cost === null) && estimateTokens !== null && (
            <span className="text-xs text-muted-foreground" data-testid="portal-update-vy-estimate">
              {t('estimateTokens', { tokens: f.number(estimateTokens) })}
            </span>
          )}
        </div>
      )}

      {vyState && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="portal-update-vy-state">
          {t(`state.${vyState}`)}
        </p>
      )}
      {vyError !== null && (
        <Alert
          variant="destructive"
          role="alert"
          aria-live="assertive"
          className="border-destructive/30 bg-destructive/10"
          data-testid="portal-update-vy-error"
        >
          {errorMessage(vyError)}
        </Alert>
      )}

      {vyProposal && (
        <VyProposalNotice
          disabled={isMutating}
          onUse={() => {
            if (saveInFlightRef.current || saveDraft.isPending || vyInFlightRef.current || rewriteWithVy.isPending) {
              return;
            }
            targetEpochRef.current += 1;
            setTitle(vyProposal.title);
            setBodyMd(vyProposal.bodyMd);
            setAiAssisted(true);
            setDirty(true);
            handEditedRef.current = false;
            setVyProposal(null);
            touch();
          }}
          onKeep={() => {
            if (saveInFlightRef.current || saveDraft.isPending || vyInFlightRef.current || rewriteWithVy.isPending) {
              return;
            }
            setVyProposal(null);
          }}
        />
      )}

      {aiAssisted && (
        <div className="flex items-center gap-2" data-testid="portal-update-vy-badge">
          <Badge variant="proposal">{t('vyBadge')}</Badge>
        </div>
      )}

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={titleFieldId} className="text-xs font-medium text-muted-foreground">
            {t('draftTitleLabel')}
          </label>
          <span id={titleCountId} className={charCounterClass(titleLimit)} data-testid="portal-update-title-count">
            {t('charCount', { used: String(titleLimit.used), max: String(titleLimit.max) })}
          </span>
        </div>
        <Input
          id={titleFieldId}
          value={title}
          maxLength={MEETING_PORTAL_UPDATE_TITLE_MAX}
          aria-invalid={titleInvalid || undefined}
          aria-describedby={titleDescribedBy}
          className="min-h-11"
          data-testid="portal-update-title-input"
          onChange={(e) => {
            setTitle(e.target.value);
            setDirty(true);
            handEditedRef.current = true;
            touch();
          }}
        />
      </div>

      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={bodyFieldId} className="text-xs font-medium text-muted-foreground">
            {t('draftBodyLabel')}
          </label>
          <div className="flex items-center gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground" data-testid="portal-update-body-stats">
              {t('bodyStats', { lines: bodyStats.lines, words: bodyStats.words })}
            </span>
            <span id={bodyCountId} className={charCounterClass(bodyLimit)} data-testid="portal-update-body-count">
              {t('charCount', { used: String(bodyLimit.used), max: String(bodyLimit.max) })}
            </span>
          </div>
        </div>
        <Textarea
          id={bodyFieldId}
          rows={5}
          value={bodyMd}
          maxLength={MEETING_PORTAL_UPDATE_BODY_MAX}
          aria-invalid={bodyInvalid || undefined}
          aria-describedby={bodyDescribedBy}
          data-testid="portal-update-body-input"
          onChange={(e) => {
            setBodyMd(e.target.value);
            setDirty(true);
            handEditedRef.current = true;
            touch();
          }}
        />
      </div>

      {saveError !== null && (
        <Alert
          variant="destructive"
          role="alert"
          aria-live="assertive"
          className="border-destructive/30 bg-destructive/10"
          data-testid="portal-update-save-error"
        >
          {errorMessage(saveError)}
        </Alert>
      )}

      {savedUpdateId && (
        <p className="text-xs font-medium text-foreground" role="status" aria-live="polite" data-testid="portal-update-saved">
          {t('saved')}
        </p>
      )}

      {blankFields && (
        <p id={saveDisabledReasonId} className="text-xs text-muted-foreground" data-testid="portal-update-save-why">
          {t('needTitleAndBody')}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11"
          loading={saveDraft.isPending}
          disabled={!canSave}
          aria-describedby={saveDescribedBy}
          data-testid="portal-update-save-btn"
          onClick={handleSaveDraft}
        >
          {saveDraft.isPending ? t('saving') : t('saveDraftBtn')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={!canCopy}
          data-testid="portal-update-copy-btn"
          onClick={copyDraft}
        >
          {t('copyBtn')}
        </Button>
        {canReset && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11"
            disabled={isMutating}
            data-testid="portal-update-reset-btn"
            onClick={resetDraftState}
          >
            {t('resetDraftBtn')}
          </Button>
        )}
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="portal-update-copy-status">
        {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}

/** The question shown when Vy's rewrite came back over the person's own edits (#7197): use it or keep the text. Nothing is replaced until a click. */
export function VyProposalNotice({
  onUse,
  onKeep,
  disabled = false,
}: {
  onUse: () => void;
  onKeep: () => void;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('meetings.portalUpdate');
  // The question appears while the person may be typing in the editor: focus goes to its first choice, which also makes a screen reader read the group and its label.
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    firstChoiceRef.current?.focus();
  }, []);
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs" role="group" aria-label={t('vyProposalAsk')} data-testid="portal-update-vy-proposal">
      <p>{t('vyProposalAsk')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={firstChoiceRef}
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={disabled}
          onClick={() => {
            if (!disabled) onUse();
          }}
          data-testid="portal-update-vy-use"
        >
          {t('vyProposalUse')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11"
          disabled={disabled}
          onClick={() => {
            if (!disabled) onKeep();
          }}
          data-testid="portal-update-vy-keep"
        >
          {t('vyProposalKeep')}
        </Button>
      </div>
    </div>
  );
}
