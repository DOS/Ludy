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
  const [savedUpdateId, setSavedUpdateId] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const prevMeetingIdRef = useRef<string>(meetingId);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const touch = () => {
    idempotencyKeyRef.current = null;
    setSavedUpdateId(null);
  };

  const resetDraftState = () => {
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
    setPickedProjectId(firstProject?.projectId ?? '');
    setPickedLinkId(firstProject?.links[0]?.portalLinkId ?? '');
    setTitle(defaultDraft.title);
    setBodyMd(defaultDraft.bodyMd);
    setDirty(false);
    handEditedRef.current = false;
    setVyProposal(null);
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
  const saveDisabledReasonId = useId();
  const copy = useCopyFeedback(copyHandoffText);

  // The link the card shows now, read when an answer comes back: an answer written for another link (the person changed project or link while Vy was writing) belongs to a draft that is gone.
  const shownLinkRef = useRef(selectedLink.portalLinkId);
  shownLinkRef.current = selectedLink.portalLinkId;

  const rewriteWithVy = useMutation({
    mutationFn: (portalLinkId: string) =>
      orpc.meetings.portalUpdate.draftWithVy.call({
        meetingId,
        portalLinkId,
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onMutate: () => setVyProposal(null),
    onSuccess: (res: MeetingPortalUpdateDraftWithVyResult, askedLinkId: string) => {
      if (!mountedRef.current || askedLinkId !== shownLinkRef.current) return;
      const action = vyRewriteAction(res, handEditedRef.current);
      // While a rewrite waits for the person's choice, their own text is still in the editor: no "Vy rewrote this" line.
      setVyState(action === 'ask' ? null : res.ai);
      setSavedUpdateId(null);
      if (action === 'ask') setVyProposal({ title: res.title as string, bodyMd: res.bodyMd as string });
      if (action === 'apply') {
        setTitle(res.title as string);
        setBodyMd(res.bodyMd as string);
        setAiAssisted(true);
        setDirty(true);
        touch();
      }
    },
  });

  const saveDraft = useMutation({
    mutationFn: () => {
      idempotencyKeyRef.current ??= crypto.randomUUID();
      return orpc.projects.portal.updateSaveDraft.call({
        portalLinkId: selectedLink.portalLinkId,
        title: title.trim(),
        bodyMd: bodyMd.trim(),
        aiAssisted,
        sourceMeetingId: meetingId,
        idempotencyKey: idempotencyKeyRef.current,
      });
    },
    onSuccess: (res) => {
      if (mountedRef.current) {
        setSavedUpdateId(res.update.id);
        idempotencyKeyRef.current = null;
      }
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

  const blankFields = title.trim().length === 0 || bodyMd.trim().length === 0;
  const canSave = !blankFields && !saveDraft.isPending && savedUpdateId === null;
  const canCopy = title.trim().length > 0 || bodyMd.trim().length > 0;
  const canReset = dirty || aiAssisted;
  const titleLimit = getCharLimitStatus(title, MEETING_PORTAL_UPDATE_TITLE_MAX);
  const bodyLimit = getCharLimitStatus(bodyMd, MEETING_PORTAL_UPDATE_BODY_MAX);
  const bodyStats = countPortalDraftStats(bodyMd);

  const copyDraft = () => {
    const plainText = formatPortalUpdatePlainText({ title, bodyMd });
    copy.run(plainText);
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
        {effectiveSlug && (
          <Link
            to="/$slug/projects/$id"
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
                rewriteWithVy.mutate(selectedLink.portalLinkId);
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
        </div>
      )}

      {vyState && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="portal-update-vy-state">
          {t(`state.${vyState}`)}
        </p>
      )}
      {rewriteWithVy.error && <ErrorText>{errorMessage(rewriteWithVy.error)}</ErrorText>}

      {vyProposal && (
        <VyProposalNotice
          onUse={() => {
            setTitle(vyProposal.title);
            setBodyMd(vyProposal.bodyMd);
            setAiAssisted(true);
            setDirty(true);
            handEditedRef.current = false;
            setVyProposal(null);
            touch();
          }}
          onKeep={() => setVyProposal(null)}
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
          <span className={charCounterClass(titleLimit)} data-testid="portal-update-title-count">
            {t('charCount', { used: String(titleLimit.used), max: String(titleLimit.max) })}
          </span>
        </div>
        <Input
          id={titleFieldId}
          value={title}
          maxLength={MEETING_PORTAL_UPDATE_TITLE_MAX}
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
            <span className={charCounterClass(bodyLimit)} data-testid="portal-update-body-count">
              {t('charCount', { used: String(bodyLimit.used), max: String(bodyLimit.max) })}
            </span>
          </div>
        </div>
        <Textarea
          id={bodyFieldId}
          rows={5}
          value={bodyMd}
          maxLength={MEETING_PORTAL_UPDATE_BODY_MAX}
          data-testid="portal-update-body-input"
          onChange={(e) => {
            setBodyMd(e.target.value);
            setDirty(true);
            handEditedRef.current = true;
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
          aria-describedby={blankFields ? saveDisabledReasonId : undefined}
          data-testid="portal-update-save-btn"
          onClick={() => saveDraft.mutate()}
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
export function VyProposalNotice({ onUse, onKeep }: { onUse: () => void; onKeep: () => void }) {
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
        <Button ref={firstChoiceRef} type="button" size="sm" variant="outline" className="min-h-11" onClick={onUse} data-testid="portal-update-vy-use">
          {t('vyProposalUse')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className="min-h-11" onClick={onKeep} data-testid="portal-update-vy-keep">
          {t('vyProposalKeep')}
        </Button>
      </div>
    </div>
  );
}
