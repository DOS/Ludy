// SPDX-License-Identifier: AGPL-3.0-only
// Post-meeting Client Portal status update draft panel (#6674, Round 4 #932).
// Shown ONLY when published minutes exist and at least one linked open project has a live, manageable portal link.
// Prefills a deterministic draft (AI-off parity), offers an optional metered Vy client-safe rewrite,
// requires explicit human review & save via existing projects.portal.update.save_draft (status = 'draft', never auto-publishes).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  type MeetingPortalUpdateDraftWithVyResult,
  type MeetingPortalUpdateSource,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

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

  return <PortalUpdateCard key={meetingId} meetingId={meetingId} slug={slug} source={source} />;
}

function PortalUpdateCard({
  meetingId,
  slug,
  source,
}: {
  meetingId: string;
  slug?: string | undefined;
  source: MeetingPortalUpdateSource;
}) {
  const t = useTranslations('meetings.portalUpdate');
  const f = useFormat();
  const locale = useLocale();
  const ai = useAiAvailability('meetings');
  const params = useParams({ strict: false }) as { slug?: string };
  const effectiveSlug = slug ?? params.slug;

  const projects = source.projects.filter((p) => p.links.length > 0);
  const [pickedProjectId, setPickedProjectId] = useState(() => projects[0]?.projectId ?? '');
  const selectedProject = projects.find((p) => p.projectId === pickedProjectId) ?? projects[0]!;
  const [pickedLinkId, setPickedLinkId] = useState(() => selectedProject.links[0]?.portalLinkId ?? '');
  const selectedLink =
    selectedProject.links.find((l) => l.portalLinkId === pickedLinkId) ?? selectedProject.links[0]!;

  const defaultDraft = source.defaultDraft!;
  const [title, setTitle] = useState(defaultDraft.title);
  const [bodyMd, setBodyMd] = useState(defaultDraft.bodyMd);
  const [dirty, setDirty] = useState(false);
  const [aiAssisted, setAiAssisted] = useState(false);
  const [vyState, setVyState] = useState<MeetingPortalUpdateDraftWithVyResult['ai'] | null>(null);
  const [savedUpdateId, setSavedUpdateId] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const prevMeetingIdRef = useRef<string>(meetingId);

  const touch = () => {
    idempotencyKeyRef.current = crypto.randomUUID();
    setSavedUpdateId(null);
  };

  const resetDraftState = () => {
    setTitle(defaultDraft.title);
    setBodyMd(defaultDraft.bodyMd);
    setDirty(false);
    setAiAssisted(false);
    setVyState(null);
    touch();
  };

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    const firstProject = projects[0];
    setPickedProjectId(firstProject?.projectId ?? '');
    setPickedLinkId(firstProject?.links[0]?.portalLinkId ?? '');
    setTitle(defaultDraft.title);
    setBodyMd(defaultDraft.bodyMd);
    setDirty(false);
    setAiAssisted(false);
    setVyState(null);
    touch();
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
  const bodyFieldId = useId();
  const blockedReasonId = useId();

  const rewriteWithVy = useMutation({
    mutationFn: () =>
      orpc.meetings.portalUpdate.draftWithVy.call({
        meetingId,
        portalLinkId: selectedLink.portalLinkId,
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res: MeetingPortalUpdateDraftWithVyResult) => {
      setVyState(res.ai);
      setSavedUpdateId(null);
      if (res.ai === 'used' && res.title && res.bodyMd) {
        setTitle(res.title);
        setBodyMd(res.bodyMd);
        setAiAssisted(true);
        setDirty(true);
        touch();
      }
    },
  });

  const saveDraft = useMutation({
    mutationFn: () =>
      orpc.projects.portal.updateSaveDraft.call({
        portalLinkId: selectedLink.portalLinkId,
        title: title.trim(),
        bodyMd: bodyMd.trim(),
        aiAssisted,
        idempotencyKey: idempotencyKeyRef.current,
      }),
    onSuccess: (res) => {
      setSavedUpdateId(res.update.id);
      idempotencyKeyRef.current = crypto.randomUUID();
      void queryClient.invalidateQueries({ queryKey: orpc.projects.portal.key() });
    },
  });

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

  const canSave = title.trim().length > 0 && bodyMd.trim().length > 0 && !saveDraft.isPending && savedUpdateId === null;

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
        {effectiveSlug && (
          <Link
            to="/o/$slug/projects/$id"
            params={{ slug: effectiveSlug, id: selectedProject.projectId }}
            className="inline-flex min-h-11 items-center text-xs font-medium text-link underline"
            data-testid="portal-update-project-link"
          >
            {t('openProject')}
          </Link>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={projectFieldId} className="text-xs font-medium text-muted-foreground">
            {t('projectLabel')}
          </label>
          <NativeSelect
            id={projectFieldId}
            value={selectedProject.projectId}
            className="w-full min-h-11"
            data-testid="portal-update-project-select"
            onChange={(e) => {
              const nextProject = projects.find((p) => p.projectId === e.target.value) ?? projects[0]!;
              setPickedProjectId(nextProject.projectId);
              setPickedLinkId(nextProject.links[0]?.portalLinkId ?? '');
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
            className="w-full min-h-11"
            data-testid="portal-update-link-select"
            onChange={(e) => {
              setPickedLinkId(e.target.value);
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
            disabled={rewriteWithVy.isPending}
            blockedReason={blockedReason}
            {...(blockedReason ? { blockedReasonId } : {})}
            data-testid="portal-update-vy-btn"
            onClick={() => {
              if (!blockedReason && !rewriteWithVy.isPending) {
                rewriteWithVy.mutate();
              }
            }}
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
          {aiAssisted && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11"
              data-testid="portal-update-reset-btn"
              onClick={resetDraftState}
            >
              {t('resetDraftBtn')}
            </Button>
          )}
        </div>
      )}

      {vyState && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="portal-update-vy-state">
          {t(`state.${vyState}`)}
        </p>
      )}
      {rewriteWithVy.error && <ErrorText>{errorMessage(rewriteWithVy.error)}</ErrorText>}

      {aiAssisted && (
        <div className="flex items-center gap-2" data-testid="portal-update-vy-badge">
          <Badge variant="proposal">{t('vyBadge')}</Badge>
        </div>
      )}

      <div className="space-y-1">
        <label htmlFor={titleFieldId} className="text-xs font-medium text-muted-foreground">
          {t('draftTitleLabel')}
        </label>
        <Input
          id={titleFieldId}
          value={title}
          maxLength={MEETING_PORTAL_UPDATE_TITLE_MAX}
          className="min-h-11"
          data-testid="portal-update-title-input"
          onChange={(e) => {
            setTitle(e.target.value);
            setDirty(true);
            touch();
          }}
        />
      </div>

      <div className="space-y-1">
        <label htmlFor={bodyFieldId} className="text-xs font-medium text-muted-foreground">
          {t('draftBodyLabel')}
        </label>
        <Textarea
          id={bodyFieldId}
          rows={5}
          value={bodyMd}
          maxLength={MEETING_PORTAL_UPDATE_BODY_MAX}
          data-testid="portal-update-body-input"
          onChange={(e) => {
            setBodyMd(e.target.value);
            setDirty(true);
            touch();
          }}
        />
      </div>

      {saveDraft.error && <ErrorText>{errorMessage(saveDraft.error)}</ErrorText>}

      {savedUpdateId && (
        <p className="text-xs font-medium text-foreground" role="status" aria-live="polite" data-testid="portal-update-saved">
          {t('saved')}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11"
          loading={saveDraft.isPending}
          disabled={!canSave}
          data-testid="portal-update-save-btn"
          onClick={() => saveDraft.mutate()}
        >
          {saveDraft.isPending ? t('saving') : t('saveDraftBtn')}
        </Button>
      </div>
    </section>
  );
}
