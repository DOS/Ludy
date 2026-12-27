// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_TITLE_MAX, cleanTemplateText, type MeetingDetail, type TranscriptRedacted } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { EntityHeaderBar } from '../components/entity-header-bar.tsx';
import { AgendaAttach } from '../components/meeting-agenda.tsx';
import { ImportAutoClaim } from '../components/meeting-import-claim.tsx';
import { MeetingLinks } from '../components/meeting-links.tsx';
import { MeetingContextBridge } from '../components/meeting-context-bridge.tsx';
import { MeetingPostCockpit } from '../components/meeting-post-cockpit.tsx';
import { MeetingHandoffDrafts } from '../components/meeting-handoff-drafts.tsx';
import { MeetingEcosystemHub } from '../components/meeting-ecosystem-hub.tsx';
import { MeetingSmartShareCard } from '../components/meeting-smart-share-card.tsx';
import { SendToTriageDialog } from '../components/send-to-triage-dialog.tsx';
import { canCreateMeetingMinutesEnvelope } from '../components/meeting-minutes-sign-handoff.tsx';
import { MeetingMinutesPdfExport } from '../components/meeting-minutes-pdf-export.tsx';
import { PostMeetingHubTrigger } from '../components/meeting-post-hub.tsx';
import {
  MeetingResults,
  isMeetingResultsAccessRevokedError,
  isZaloActionTarget,
  markPostHubZaloHandled,
  memberLabel,
  usePostMeetingHubBatchCallbacks,
  usePostMeetingHubData,
  type MeetingResultsJumpRequest,
} from '../components/meeting-results.tsx';
import {
  MeetingQuickShareSheet,
  MeetingQuickShareTrigger,
  canQuickShareMinutes,
  type QuickShareTab,
} from '../components/meeting-quick-share.tsx';
import { useMinutesEsign } from '../components/minutes-esign.tsx';
import { MeetingBotCard } from '../components/meeting-bot.tsx';
import { MeetingLive } from '../components/meeting-live.tsx';
import { MeetingAdherence } from '../components/meeting-adherence.tsx';
import { MeetingBrief } from '../components/meeting-brief.tsx';
import { PreMeetingBriefSection } from '../components/pre-meeting-brief-card.tsx';
import { MeetingSeries } from '../components/meeting-series.tsx';
import { MeetingContextHistory } from '../components/meeting-context-history.tsx';
import { MeetingTitleSuggest } from '../components/meeting-title.tsx';
import { MeetingChapters } from '../components/meeting-chapters.tsx';
import { MeetingCommitments } from '../components/meeting-commitments.tsx';
import { MeetingTemplateSuggest } from '../components/meeting-template-suggest.tsx';
import { MeetingAskThis } from '../components/meeting-ask-this.tsx';
import { MeetingOpenPoints } from '../components/meeting-open-points.tsx';
import { MeetingProcedure } from '../components/meeting-procedure.tsx';
import { MeetingCoachingScorecard } from '../components/meeting-coaching-scorecard.tsx';
import { MeetingPlaybookStudio } from '../components/meeting-playbook-studio.tsx';
import { MeetingSalesInsight } from '../components/meeting-sales-insight.tsx';
import { MeetingNotes } from '../components/meeting-notes.tsx';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import {
  DraftRedactionDialog,
  RedactionNudge,
  canQueryRedactCandidates,
  hasDraftActionItem,
  hasRedactableOwnText,
  useRedactCandidatesQuery,
} from '../components/meeting-redaction.tsx';
import { MeetingHighlights } from '../components/meeting-highlights.tsx';
import { ContactMeetingFacts } from '../components/contact-meeting-facts.tsx';
import { MeetingLabels } from '../components/meeting-labels.tsx';
import { MeetingLabelSuggest } from '../components/meeting-label-suggest.tsx';
import { MeetingSpeakingStyle } from '../components/meeting-speaking-style.tsx';
import { MeetingTalkTime } from '../components/meeting-talk-time.tsx';
import { MeetingTrackerHits } from '../components/meeting-trackers.tsx';
import { MeetingTranscript, clock } from '../components/meeting-transcript.tsx';
import {
  MeetingMiniPlayer,
  selectVisibleMiniPlayerChapters,
  type MiniPlayerChapter,
} from '../components/meeting-mini-player.tsx';
import { SmoothDisclosure } from '../components/smooth-disclosure.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { RoadmapSignalModal } from '../components/roadmap-signal-modal.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { RecordingStoppedNote } from '../components/recording-stopped.tsx';
import { Empty, ErrorText, PageCanvas, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, fetchVideoTicket, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  clearMeetingDetailClipUrl,
  isMeetingDetailTab,
  parseMeetingDetailTab,
  syncMeetingDetailTabUrl,
  type MeetingDetailTab,
} from '../lib/meeting-detail-tab.ts';
import { parseDeepLinkSeconds } from '../lib/meeting-instant-search-highlight.ts';
import {
  findClipCaptionLine,
  formatClipTimestamp,
  parseClipParam,
  parseHighlightIdParam,
  type ActiveMeetingClip,
  type ClipSegmentLike,
} from '../lib/meeting-clips.ts';
import { buildPostMeetingHubModel, type PostMeetingHubAnchor } from '../lib/meeting-post-hub.ts';
import { useMediaQuery } from '../lib/media.ts';
import { installedModules } from '../lib/org-modules.ts';
import { applyRate, readStoredRate, seekPlayers, storeRate, type PlaybackRate } from '../lib/playback.ts';
import { toast } from '../lib/toast.ts';
import type { TranscriptFocus } from '../lib/transcript-focus.ts';
import { createVideoTicketPlayer, videoStreamUrl, type VideoTicketPlayer } from '../lib/video-ticket.ts';
import { startSafeViewTransition } from '../lib/view-transition.ts';
import '../styles/meetings-detail-ux.css';

function resolveDeepLinkTranscriptSegment(
  segments: readonly ClipSegmentLike[],
  targetSeconds: number,
): ClipSegmentLike | undefined {
  if (!Number.isFinite(targetSeconds) || targetSeconds < 0 || segments.length === 0) return undefined;
  const targetWhole = Math.floor(targetSeconds);
  let containing: ClipSegmentLike | undefined;
  let preceding: ClipSegmentLike | undefined;
  for (const segment of segments) {
    if (
      !segment ||
      typeof segment.startSeconds !== 'number' ||
      !Number.isFinite(segment.startSeconds) ||
      segment.startSeconds < 0
    ) {
      continue;
    }
    if (Math.floor(segment.startSeconds) === targetWhole) return segment;
    if (segment.startSeconds <= targetSeconds) {
      if (
        typeof segment.endSeconds === 'number' &&
        Number.isFinite(segment.endSeconds) &&
        segment.endSeconds >= segment.startSeconds &&
        targetSeconds <= segment.endSeconds &&
        (!containing || segment.startSeconds >= containing.startSeconds)
      ) {
        containing = segment;
      }
      if (!preceding || segment.startSeconds >= preceding.startSeconds) {
        preceding = segment;
      }
    }
  }
  return containing ?? preceding;
}

const LG_DESKTOP_QUERY = '(min-width: 64rem)';

const CONSENT_KEYS = {
  told_at_start: 'toldAtStart',
  in_invite: 'inInvite',
  in_writing: 'inWriting',
  in_call_chat: 'inCallChat',
  platform_notice: 'platformNotice',
} as const;

export type KnownConsentMethodKey = (typeof CONSENT_KEYS)[keyof typeof CONSENT_KEYS];

const STATUS_KEYS = {
  ready: 'ready',
  processing: 'processing',
  completed: 'completed',
  error: 'error',
} as const;

export type KnownMeetingStatus = keyof typeof STATUS_KEYS;

const STATUS_VARIANTS: Record<KnownMeetingStatus, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  ready: 'default',
  completed: 'default',
  processing: 'secondary',
  error: 'destructive',
};

export const ROADMAP_QUOTE_EXCERPT_MAX = 1000;
const EXCERPT_FORMAT_CHARS_RE = /\p{Cf}/gu;
const EXCERPT_WHITESPACE_RE = /\s+/gu;

export function resolveMeetingStatus(status: unknown): {
  key: KnownMeetingStatus | null;
  variant: 'default' | 'secondary' | 'outline' | 'destructive';
} {
  if (typeof status === 'string' && Object.hasOwn(STATUS_KEYS, status)) {
    const key = status as KnownMeetingStatus;
    return { key, variant: STATUS_VARIANTS[key] };
  }
  return { key: null, variant: 'outline' };
}

export function resolveConsentMethodKey(method: unknown): KnownConsentMethodKey | null {
  if (typeof method === 'string' && Object.hasOwn(CONSENT_KEYS, method)) {
    return CONSENT_KEYS[method as keyof typeof CONSENT_KEYS];
  }
  return null;
}

/** Formats a meeting date string only when it parses as a real, finite calendar date/timestamp. */
export function formatSafeMeetingDate(
  value: unknown,
  formatter: (iso: string) => string,
): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '') return '';
  const isoDatePrefix = /^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/.exec(trimmed);
  if (isoDatePrefix) {
    const y = Number(isoDatePrefix[1]);
    const m = Number(isoDatePrefix[2]);
    const d = Number(isoDatePrefix[3]);
    if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      return '';
    }
    if (trimmed.length > 10 && !Number.isFinite(Date.parse(trimmed))) {
      return '';
    }
  } else if (!Number.isFinite(Date.parse(trimmed))) {
    return '';
  }
  try {
    const formatted = formatter(trimmed);
    return typeof formatted === 'string' ? formatted : '';
  } catch {
    return '';
  }
}

function isExcerptWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isExcerptStrippedBmpChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

function stripExcerptSurrogatesAndControls(text: string): string {
  if (text.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Strip Unicode Tag characters (U+E0000..U+E007F).
        if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isExcerptWhitespaceControl(code)) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isExcerptStrippedBmpChar(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/**
 * Sanitizes RoadmapSignalModal quoteExcerpt by stripping C0/C1 controls, BiDi/format and invisible chars,
 * normalizing NFC, and slicing at Unicode code-point boundaries without splitting UTF-16 surrogate pairs.
 */
export function sanitizeRoadmapQuoteExcerpt(
  raw: unknown,
  maxChars: number = ROADMAP_QUOTE_EXCERPT_MAX,
): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const cleaned = stripExcerptSurrogatesAndControls(raw)
    .replace(EXCERPT_FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(EXCERPT_WHITESPACE_RE, ' ')
    .trim();
  if (cleaned === '') return null;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : ROADMAP_QUOTE_EXCERPT_MAX;
  let out = '';
  let codePoints = 0;
  for (const cp of cleaned) {
    if (codePoints >= limit || out.length + cp.length > limit) break;
    out += cp;
    codePoints += 1;
  }
  const trimmed = out.trimEnd();
  return trimmed === '' ? null : trimmed;
}

/** Filters org members eligible for Add Reader: excludes viewers, existing readers, and the recorder (case-insensitive UUID). */
export function eligibleMeetingReaderMembers<T extends { userId: string; role?: string | null | undefined }>(
  orgMembers: readonly T[],
  existingReaderIds: readonly string[],
  recorderUserId: string | null | undefined,
): T[] {
  const excludedIds = new Set<string>();
  for (const readerId of existingReaderIds) {
    if (typeof readerId === 'string' && readerId.trim() !== '') {
      excludedIds.add(readerId.trim().toLowerCase());
    }
  }
  if (typeof recorderUserId === 'string' && recorderUserId.trim() !== '') {
    excludedIds.add(recorderUserId.trim().toLowerCase());
  }
  return orgMembers.filter((m) => {
    if (typeof m.userId !== 'string' || m.userId.trim() === '') return false;
    if (m.role === 'viewer') return false;
    return !excludedIds.has(m.userId.trim().toLowerCase());
  });
}

export function canRenameMeeting(isRecorder: boolean, orgRole: string | undefined): boolean {
  return isRecorder && Boolean(orgRole && orgRole !== 'viewer');
}

type RenameMutationVars = {
  targetMeetingId: string;
  title: string;
  scopeKey: string;
  epoch: number;
  seq: number;
  cacheEpoch: number;
};

export function MeetingTitleRename({
  meetingId,
  orgSlug,
  title,
  canRename,
}: {
  meetingId: string;
  orgSlug?: string;
  title: string;
  canRename: boolean;
}) {
  const t = useTranslations('meetings.detail');
  const scopeKey = orgSlug ? `${orgSlug}:${meetingId}` : `${meetingId}`;
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  const [validationError, setValidationError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const scopeEpochRef = useRef(0);
  const renameSeqRef = useRef(0);
  const wasRenamingRef = useRef(false);
  const wasRenamePendingRef = useRef(false);
  const renameInFlightRef = useRef(false);
  const prevRef = useRef({ scopeKey, meetingId, title });
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      renameInFlightRef.current = false;
    };
  }, []);

  const renameMutation = useMutation({
    mutationFn: ({ targetMeetingId, title: nextTitle }: RenameMutationVars) =>
      orpc.meetings.rename.call({ meetingId: targetMeetingId, title: nextTitle }),
    onSettled: (_data, _err, vars) => {
      if (
        renameSeqRef.current === vars.seq &&
        activeScopeRef.current === vars.scopeKey &&
        scopeEpochRef.current === vars.epoch
      ) {
        renameInFlightRef.current = false;
      }
    },
    onSuccess: (res, vars) => {
      const savedTitle = typeof res?.title === 'string' ? res.title : vars.title;
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        queryClient.setQueryData<MeetingDetail>(
          orpc.meetings.get.queryOptions({ input: { meetingId: vars.targetMeetingId } }).queryKey,
          (old) => (old ? { ...old, title: savedTitle } : old),
        );
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input: { meetingId: vars.targetMeetingId } }) });
      }
      if (
        !mountedRef.current ||
        activeScopeRef.current !== vars.scopeKey ||
        scopeEpochRef.current !== vars.epoch ||
        getCacheEpoch(queryClient) !== vars.cacheEpoch
      ) {
        return;
      }
      prevRef.current = { scopeKey: vars.scopeKey, meetingId: vars.targetMeetingId, title: savedTitle };
      setTitleDraft(savedTitle);
      setValidationError(null);
      setRenaming(false);
      toast(t('renamed'), 'success');
    },
  });
  const renameResetRef = useRef(renameMutation.reset);
  renameResetRef.current = renameMutation.reset;

  useEffect(() => {
    const prev = prevRef.current;
    const scopeChanged = prev.scopeKey !== scopeKey || prev.meetingId !== meetingId;
    if (scopeChanged || prev.title !== title) {
      if (scopeChanged) {
        scopeEpochRef.current += 1;
        renameInFlightRef.current = false;
        wasRenamePendingRef.current = false;
      }
      wasRenamingRef.current = false;
      prevRef.current = { scopeKey, meetingId, title };
      setTitleDraft(title);
      setValidationError(null);
      setRenaming(false);
      renameResetRef.current();
    }
  }, [scopeKey, meetingId, title]);

  const isRenameScopeMatch =
    renameMutation.variables?.scopeKey === scopeKey &&
    renameMutation.variables?.epoch === scopeEpochRef.current;
  const activeRenamePending = renameMutation.isPending && isRenameScopeMatch;
  const activeRenameError = renameMutation.error && isRenameScopeMatch ? renameMutation.error : null;

  useEffect(() => {
    if (renaming) {
      wasRenamingRef.current = true;
      inputRef.current?.focus();
    } else if (wasRenamingRef.current) {
      wasRenamingRef.current = false;
      triggerRef.current?.focus();
    }
  }, [renaming]);

  useEffect(() => {
    if (activeRenamePending) {
      wasRenamePendingRef.current = true;
    } else if (wasRenamePendingRef.current) {
      wasRenamePendingRef.current = false;
      if (activeRenameError && renaming) {
        inputRef.current?.focus();
      }
    }
  }, [activeRenamePending, activeRenameError, renaming]);

  if (!canRename) return null;

  const cleaned = cleanTemplateText(titleDraft);
  const isEmpty = cleaned === '';
  const isTooLong = cleaned.length > MEETING_TITLE_MAX;
  const errorText =
    validationError ??
    (isTooLong
      ? t('renameTooLong', { max: String(MEETING_TITLE_MAX) })
      : activeRenameError
        ? errorMessage(activeRenameError)
        : null);

  const openRename = () => {
    setTitleDraft(title);
    setValidationError(null);
    renameMutation.reset();
    setRenaming(true);
  };

  const cancelRename = () => {
    if (activeRenamePending || renameInFlightRef.current) return;
    setTitleDraft(title);
    setValidationError(null);
    renameMutation.reset();
    setRenaming(false);
  };

  const submitRename = () => {
    if (activeRenamePending || renameInFlightRef.current) return;
    if (isEmpty) {
      setValidationError(t('renameEmpty'));
      inputRef.current?.focus();
      return;
    }
    if (isTooLong) {
      setValidationError(t('renameTooLong', { max: String(MEETING_TITLE_MAX) }));
      inputRef.current?.focus();
      return;
    }
    setValidationError(null);
    if (cleaned === cleanTemplateText(title)) {
      setRenaming(false);
      return;
    }
    renameInFlightRef.current = true;
    const seq = ++renameSeqRef.current;
    renameMutation.mutate({
      targetMeetingId: meetingId,
      title: cleaned,
      scopeKey,
      epoch: scopeEpochRef.current,
      seq,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  if (!renaming) {
    return (
      <Button
        ref={triggerRef}
        type="button"
        size="sm"
        variant="ghost"
        aria-expanded={false}
        aria-label={t('renameAria', { title })}
        onClick={openRename}
        className="max-md:min-h-11"
        data-testid="meeting-rename-button"
      >
        {t('renameButton')}
      </Button>
    );
  }

  return (
    <form
      className="flex min-w-0 max-w-full flex-wrap items-center gap-2"
      data-testid="meeting-rename-form"
      onSubmit={(e) => {
        e.preventDefault();
        submitRename();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isImeComposing(e) && !activeRenamePending && !renameInFlightRef.current) {
          e.preventDefault();
          e.stopPropagation();
          cancelRename();
        }
      }}
    >
      <Input
        ref={inputRef}
        aria-label={t('renameInputLabel')}
        value={titleDraft}
        maxLength={MEETING_TITLE_MAX + 50}
        disabled={activeRenamePending}
        aria-invalid={Boolean(errorText) || undefined}
        {...(errorText ? { 'aria-describedby': errorId } : {})}
        onChange={(e) => {
          setTitleDraft(e.target.value);
          if (validationError) setValidationError(null);
          if (activeRenameError) renameMutation.reset();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && !isImeComposing(e)) {
            e.preventDefault();
            submitRename();
          }
        }}
        className="min-w-44 max-w-full flex-1 sm:w-64 max-md:min-h-11"
        data-testid="meeting-rename-input"
      />
      <Button
        type="submit"
        size="sm"
        loading={activeRenamePending}
        disabled={isEmpty || isTooLong || activeRenamePending}
        className="max-md:min-h-11"
        data-testid="meeting-rename-save"
      >
        {t('renameSave')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={activeRenamePending}
        onClick={cancelRename}
        className="max-md:min-h-11"
        data-testid="meeting-rename-cancel"
      >
        {t('renameCancel')}
      </Button>
      {errorText && (
        <div className="basis-full">
          <ErrorText id={errorId}>{errorText}</ErrorText>
        </div>
      )}
    </form>
  );
}

export function MeetingDetailSkeleton({ label }: { label: string }) {
  return (
    <PageCanvas variant="wide" className="min-w-0 space-y-0">
      <div data-testid="meeting-detail-skeleton" aria-busy="true" className="meetings-detail-root meetings-shimmer min-w-0 space-y-6">
        <span className="sr-only">{label}</span>
        <div className="mb-3">
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5 md:px-6">
          <Skeleton className="h-5 w-48 max-w-full" />
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-7 w-24" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-24" />
            <Skeleton className="h-8 w-24" />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-5 w-20 rounded-full" />
          <Skeleton className="h-5 w-24 rounded-full" />
          <Skeleton className="h-4 w-44" />
        </div>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:items-start">
          <div className="min-w-0 space-y-6">
            <div className="space-y-3 rounded-xl border border-border bg-card p-4">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-3.5 w-64 max-w-full" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-11/12" />
              <Skeleton className="h-3.5 w-4/5" />
            </div>
            <div className="space-y-2.5 rounded-xl border border-border bg-card p-4">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-3/4" />
            </div>
          </div>
          <div className="min-w-0 space-y-6">
            <div className="space-y-2.5 rounded-xl border border-border bg-card p-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-8 w-9" />
                <Skeleton className="h-8 w-14" />
                <Skeleton className="h-8 w-14" />
                <Skeleton className="ml-auto h-4 w-20" />
              </div>
              <Skeleton className="h-2.5 w-full rounded-full" />
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-7 w-44" />
                <Skeleton className="h-7 w-28" />
              </div>
            </div>
            <div className="space-y-3 rounded-xl border border-border bg-card p-4">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-3.5 w-56 max-w-full" />
              <div className="space-y-2 pt-1">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </PageCanvas>
  );
}

interface MeetingSyncedMediaColumnProps {
  slug: string;
  id: string;
  meeting: MeetingDetail;
  seg: string | undefined;
  jump: TranscriptFocus | undefined;
  externalSeek: { second: number; token: number } | undefined;
  showMediaAndTranscript: boolean;
  isTwoColumnDesktop: boolean;
  audioRef: RefObject<HTMLAudioElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  videoPlayer: RefObject<VideoTicketPlayer | null>;
  audioUrl: string | null;
  videoUrl: string | null;
  audioLoading: boolean;
  videoLoading: boolean;
  audioError: string | null;
  videoError: string | null;
  onVideoLoaded: () => void;
  rate: PlaybackRate;
  chapters: readonly MiniPlayerChapter[];
  onRateChange: (rate: PlaybackRate) => void;
  onTranscriptSeek: (second: number) => void;
  canHaveDraftRedactions: boolean;
  onOpenRedaction: () => void;
  lastRedacted: TranscriptRedacted | null;
  showDone: boolean;
  doneRef: RefObject<HTMLDivElement | null>;
  redactedEpoch: number;
  activeClip: ActiveMeetingClip | null;
  transcriptSegments: readonly ClipSegmentLike[];
  onClearClip: () => void;
  onToggleClipLoop: () => void;
  onPlayClip: (clip: ActiveMeetingClip) => void;
  onClipPlaybackStarted: () => void;
  onMediaPlayKind: (kind: 'audio' | 'video') => void;
  onDeepLinkMediaLoaded?: ((kind: 'audio' | 'video') => void) | undefined;
  onDeepLinkMediaPlay?: ((kind: 'audio' | 'video') => void) | undefined;
  onNativeMediaSeeking?: ((kind: 'audio' | 'video') => void) | undefined;
  onUserMediaScrub?: (() => void) | undefined;
}

// Localizes 4Hz playback state updates inside the synced media column so primary summary/follow-up tabs do not re-render on timeupdate ticks (#9221).
function MeetingSyncedMediaColumn({
  slug,
  id,
  meeting,
  seg,
  jump,
  externalSeek,
  showMediaAndTranscript,
  isTwoColumnDesktop,
  audioRef,
  videoRef,
  videoPlayer,
  audioUrl,
  videoUrl,
  audioLoading,
  videoLoading,
  audioError,
  videoError,
  onVideoLoaded,
  rate,
  chapters,
  onRateChange,
  onTranscriptSeek,
  canHaveDraftRedactions,
  onOpenRedaction,
  lastRedacted,
  showDone,
  doneRef,
  redactedEpoch,
  activeClip,
  transcriptSegments,
  onClearClip,
  onToggleClipLoop,
  onPlayClip,
  onClipPlaybackStarted,
  onMediaPlayKind,
  onDeepLinkMediaLoaded,
  onDeepLinkMediaPlay,
  onNativeMediaSeeking,
  onUserMediaScrub,
}: MeetingSyncedMediaColumnProps) {
  const t = useTranslations('meetings');
  const [currentTimeSeconds, setCurrentTimeSeconds] = useState<number | null>(null);
  const [isMediaPlaying, setIsMediaPlaying] = useState(false);
  const [autoFollowEnabled, setAutoFollowEnabled] = useState(true);
  const sidePaneRef = useRef<HTMLDivElement | null>(null);
  const miniPlayerRef = useRef<HTMLElement | null>(null);
  const isLgDesktop = useMediaQuery(LG_DESKTOP_QUERY);
  const usesSplitScrollContainer = isTwoColumnDesktop && isLgDesktop;

  useEffect(() => {
    setCurrentTimeSeconds(null);
    setIsMediaPlaying(false);
  }, [slug, id]);

  useEffect(() => {
    if (externalSeek) {
      setCurrentTimeSeconds(externalSeek.second);
    }
  }, [externalSeek]);

  const isMediaLoading = audioLoading || videoLoading;
  const hasMiniPlayerVisible = Boolean(audioUrl || videoUrl || isMediaLoading);
  const activeClipCaption = useMemo(
    () => (activeClip ? findClipCaptionLine(transcriptSegments, currentTimeSeconds, activeClip) : null),
    [activeClip, transcriptSegments, currentTimeSeconds],
  );
  const handlePlayingChange = useCallback(
    (playing: boolean) => {
      setIsMediaPlaying(playing);
      if (playing) {
        onClipPlaybackStarted();
      }
    },
    [onClipPlaybackStarted],
  );

  const hasActiveClip = Boolean(activeClip);

  useLayoutEffect(() => {
    const sidePane = sidePaneRef.current;
    if (!sidePane) return;
    if (!showMediaAndTranscript || !hasMiniPlayerVisible) {
      sidePane.style.removeProperty('scroll-padding-top');
      sidePane.style.removeProperty('--meetings-mini-player-scroll-margin');
      return;
    }

    const measure = () => {
      const player = miniPlayerRef.current;
      const height = player ? Math.ceil(player.getBoundingClientRect().height) : 0;
      if (usesSplitScrollContainer) {
        sidePane.style.setProperty('scroll-padding-top', `${Math.max(height, 1) + 8}px`);
        sidePane.style.setProperty('--meetings-mini-player-scroll-margin', '0px');
      } else {
        sidePane.style.removeProperty('scroll-padding-top');
        // Clear org-layout's 48px root scroll-padding-top plus top-14 (56px) sticky offset (+16px beyond player height).
        sidePane.style.setProperty('--meetings-mini-player-scroll-margin', height > 0 ? `${height + 16}px` : '8.5rem');
      }
    };

    measure();
    const player = miniPlayerRef.current;
    const observer = typeof ResizeObserver !== 'undefined' && player ? new ResizeObserver(measure) : null;
    if (observer && player) observer.observe(player);
    return () => {
      observer?.disconnect();
      sidePane.style.removeProperty('scroll-padding-top');
      sidePane.style.removeProperty('--meetings-mini-player-scroll-margin');
    };
  }, [hasMiniPlayerVisible, usesSplitScrollContainer, showMediaAndTranscript, audioUrl, videoUrl, audioLoading, videoLoading, hasActiveClip]);

  const seekFromMiniPlayer = (second: number) => {
    onUserMediaScrub?.();
    if (seekPlayers([audioRef.current, videoRef.current], second)) {
      setCurrentTimeSeconds(second);
    }
  };

  return (
    <div
      ref={sidePaneRef}
      tabIndex={-1}
      className={cn(
        'meetings-detail-side-pane min-w-0 space-y-6 focus:outline-none',
        isTwoColumnDesktop && 'lg:sticky lg:top-16 lg:max-h-[calc(100dvh-5rem)] lg:overflow-y-auto lg:pr-1',
      )}
      data-has-mini-player={hasMiniPlayerVisible ? 'true' : undefined}
      hidden={!showMediaAndTranscript}
      data-testid="meeting-detail-media-pane"
    >
      <MeetingMiniPlayer
        key={`mini-player-${id}`}
        containerRef={miniPlayerRef}
        shortcutScopeRef={sidePaneRef}
        shortcutsEnabled={showMediaAndTranscript}
        chapters={chapters}
        audioRef={audioRef}
        videoRef={videoRef}
        hasAudioSource={Boolean(audioUrl)}
        hasVideoSource={Boolean(videoUrl)}
        isMediaLoading={isMediaLoading}
        currentTimeSeconds={currentTimeSeconds}
        autoFollow={autoFollowEnabled}
        isPlaying={isMediaPlaying}
        rate={rate}
        {...(isTwoColumnDesktop ? { stickyClassName: 'lg:top-0' } : {})}
        onTimeChange={setCurrentTimeSeconds}
        onPlayingChange={handlePlayingChange}
        onSeekSeconds={seekFromMiniPlayer}
        onAutoFollowChange={setAutoFollowEnabled}
        onRateChange={onRateChange}
        activeClip={activeClip}
        activeClipCaption={activeClipCaption}
        onClearClip={onClearClip}
        onToggleClipLoop={onToggleClipLoop}
        onPlayClip={onPlayClip}
      />

      {activeClip && !audioUrl && !videoUrl && (
        <div
          className="meetings-mini-player-clip-bar"
          data-testid="meeting-clip-no-media-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold text-primary">
                {t('detail.miniPlayer.clipBadge')}
              </span>
              <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                {`${formatClipTimestamp(activeClip.startSeconds)} - ${formatClipTimestamp(activeClip.endSeconds)}`}
              </span>
              <span role="status" className="text-xs text-muted-foreground">
                {!meeting.hasAudio && !meeting.hasVideo
                  ? t('detail.miniPlayer.clipNoMedia')
                  : audioError || videoError
                    ? (audioError ?? videoError)
                    : t('detail.miniPlayer.clipLoadingMedia')}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs max-md:min-h-11"
              onClick={() => {
                sidePaneRef.current?.focus({ preventScroll: true });
                onClearClip();
              }}
              data-testid="meeting-clip-no-media-exit"
            >
              {t('detail.miniPlayer.clipExit')}
            </Button>
          </div>
        </div>
      )}

      {/* Persistent media player: stays mounted across tabs so playback position and seekPlayers() never reset */}
      {(meeting.hasAudio || meeting.hasVideo) && (
        <SmoothDisclosure
          defaultOpen
          openLabel={t('detail.mediaPlayerToggleHide')}
          closedLabel={t('detail.mediaPlayerToggleShow')}
          toggleTestId="meeting-media-disclosure-toggle"
          contentTestId="meeting-media-disclosure-panel"
        >
          <div className="space-y-6 px-1 pt-2 pb-1">
            {meeting.hasAudio && (
              <Card>
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('detail.audioPlayerTitle')}</CardTitle>
                </CardHeader>
                <CardContent>
                  {audioLoading && <div role="status" className="text-xs text-muted-foreground">{t('detail.loadingMedia')}</div>}
                  {audioError && <ErrorText>{audioError}</ErrorText>}
                  {audioUrl && (
                    <audio
                      ref={audioRef}
                      controls
                      aria-label={t('detail.audioPlayerTitle')}
                      className="w-full"
                      src={audioUrl}
                      onLoadedMetadata={() => {
                        applyRate(rate, [audioRef.current]);
                        if (activeClip?.primedFromDeepLink && audioRef.current) {
                          seekPlayers([audioRef.current], activeClip.startSeconds);
                        } else {
                          onDeepLinkMediaLoaded?.('audio');
                        }
                      }}
                      onPlay={() => {
                        onDeepLinkMediaPlay?.('audio');
                        onMediaPlayKind('audio');
                      }}
                      onSeeking={() => {
                        onNativeMediaSeeking?.('audio');
                      }}
                    />
                  )}
                </CardContent>
              </Card>
            )}

            {meeting.hasVideo && (
              <Card>
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('detail.videoPlayerTitle')}</CardTitle>
                </CardHeader>
                <CardContent>
                  {videoLoading && <div role="status" className="text-xs text-muted-foreground">{t('detail.loadingMedia')}</div>}
                  {videoError && <ErrorText>{videoError}</ErrorText>}
                  {videoUrl && (
                    <video
                      ref={videoRef}
                      controls
                      aria-label={t('detail.videoPlayerTitle')}
                      preload="metadata"
                      className="w-full max-h-96 rounded-lg bg-muted"
                      src={videoUrl}
                      onLoadedMetadata={() => {
                        applyRate(rate, [videoRef.current]);
                        if (activeClip?.primedFromDeepLink && videoRef.current) {
                          seekPlayers([videoRef.current], activeClip.startSeconds);
                        } else {
                          onDeepLinkMediaLoaded?.('video');
                        }
                        videoPlayer.current?.mediaLoaded();
                        onVideoLoaded();
                      }}
                      onPlay={() => {
                        onDeepLinkMediaPlay?.('video');
                        onMediaPlayKind('video');
                      }}
                      onSeeking={() => {
                        onNativeMediaSeeking?.('video');
                      }}
                      onError={() => videoPlayer.current?.mediaError()}
                    />
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        </SmoothDisclosure>
      )}

      {/* The transcript: the recorder's draft, or what was shared with the meeting */}
      <MeetingTranscript
        key={`transcript-${id}`}
        meetingId={id}
        {...(seg ? { focusSegmentId: seg } : {})}
        focusSecond={jump}
        currentTimeSeconds={currentTimeSeconds}
        autoFollow={showMediaAndTranscript && autoFollowEnabled && isMediaPlaying}
        {...(audioUrl || videoUrl ? { onSeek: onTranscriptSeek } : {})}
        platformCut={meeting.platformTranscriptCut}
        redaction={{
          queryEnabled: canHaveDraftRedactions,
          onOpen: onOpenRedaction,
          lastRedacted,
          showDone,
          doneRef,
          redactedEpoch,
        }}
      />

      {/* Who did the talking (#4765): talk time, turns and longest stretch per speaker, worked out in code from the lines above, no AI */}
      <MeetingTalkTime key={`talk-time-${id}`} meetingId={id} />
    </div>
  );
}

export function MeetingDetailPage() {
  const locale = useLocale();
  const t = useTranslations('meetings');
  const tc = useTranslations('common');
  const tn = useTranslations('notes');
  const f = useFormat();
  const navigate = useNavigate();
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  // A search hit names the transcript line to open at (L2, #2589).
  const { seg } = useSearch({ strict: false }) as { seg?: string };
  const { clip: routeClip, hl: routeHl, t: routeTime } = useSearch({ strict: false }) as {
    clip?: string;
    hl?: string;
    t?: number | string;
  };
  const readDeepLinkTime = useCallback((searchTime?: number | string): number | null => {
    const direct = parseDeepLinkSeconds(searchTime);
    if (direct !== null) return direct;
    if (typeof window !== 'undefined' && window.location && typeof window.location.search === 'string') {
      try {
        const params = new URLSearchParams(window.location.search);
        return parseDeepLinkSeconds(params.get('t'));
      } catch {
        return null;
      }
    }
    return null;
  }, []);
  const readDeepLinkClip = useCallback(
    (searchClip?: string, searchHl?: string): ActiveMeetingClip | null => {
      let rawClip: string | null = typeof searchClip === 'string' ? searchClip : null;
      let rawHl: string | null = typeof searchHl === 'string' ? searchHl : null;
      if (typeof window !== 'undefined' && window.location && typeof window.location.search === 'string') {
        try {
          const params = new URLSearchParams(window.location.search);
          if (!rawClip) rawClip = params.get('clip');
          if (!rawHl) rawHl = params.get('hl');
        } catch {
          // Ignore location search restrictions in sandboxed environments.
        }
      }
      const parsedRange = parseClipParam(rawClip);
      if (!parsedRange) return null;
      const parsedHl = parseHighlightIdParam(rawHl);
      return {
        startSeconds: parsedRange.startSeconds,
        endSeconds: parsedRange.endSeconds,
        ...(parsedHl ? { highlightId: parsedHl } : {}),
        primedFromDeepLink: true,
      };
    },
    [],
  );
  const scopeKey = `${slug}:${id}`;
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const scopeEpochRef = useRef(0);
  const deleteInFlightRef = useRef(false);
  const addReaderInFlightRef = useRef(false);
  const removeReaderInFlightRef = useRef(false);
  const deleteSeqRef = useRef(0);
  const addReaderSeqRef = useRef(0);
  const removeReaderSeqRef = useRef(0);
  const readerSelectId = useId();
  const readerNameIdPrefix = useId();
  const followupAnalysisHeadingId = useId();
  const followupHistoryHeadingId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      deleteInFlightRef.current = false;
      addReaderInFlightRef.current = false;
      removeReaderInFlightRef.current = false;
      if (cockpitTabFocusTimerRef.current !== null) {
        clearTimeout(cockpitTabFocusTimerRef.current);
        cockpitTabFocusTimerRef.current = null;
      }
    };
  }, []);

  const [activeTab, setActiveTab] = useState<MeetingDetailTab>(() => {
    try {
      return parseMeetingDetailTab(
        typeof window !== 'undefined' && window.location ? window.location.search : '',
        seg,
        routeClip,
        routeTime,
      );
    } catch {
      return seg || (routeClip && parseClipParam(routeClip) !== null) || parseDeepLinkSeconds(routeTime) !== null
        ? 'transcript'
        : 'summary';
    }
  });
  const [activeClip, setActiveClip] = useState<ActiveMeetingClip | null>(() => readDeepLinkClip(routeClip, routeHl));
  const [deepLinkTime, setDeepLinkTime] = useState<{ scopeKey: string; second: number } | null>(() => {
    if (readDeepLinkClip(routeClip, routeHl)) return null;
    const second = readDeepLinkTime(routeTime);
    return second !== null ? { scopeKey, second } : null;
  });
  const primedClipKeyRef = useRef<string | null>(null);
  const primedDeepLinkSecondKeyRef = useRef<{
    audio: string | null;
    video: string | null;
    announced: string | null;
    transcriptJump: string | null;
    audioTookOver: boolean;
    videoTookOver: boolean;
    userTookOver: boolean;
  }>({
    audio: null,
    video: null,
    announced: null,
    transcriptJump: null,
    audioTookOver: false,
    videoTookOver: false,
    userTookOver: false,
  });
  const programmaticSeekTargetRef = useRef<{
    audio: { second: number; at: number } | null;
    video: { second: number; at: number } | null;
  }>({ audio: null, video: null });
  const selectTab = (next: string) => {
    if (!isMeetingDetailTab(next)) return;
    syncMeetingDetailTabUrl(next);
    if (next === activeTab) return;
    startSafeViewTransition(() => {
      setActiveTab(next);
    });
  };
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onPopState = () => {
      const search = window.location ? window.location.search : '';
      setActiveTab(parseMeetingDetailTab(search));
      const deepClip = readDeepLinkClip();
      const deepTime = deepClip ? null : readDeepLinkTime();
      primedClipKeyRef.current = null;
      primedDeepLinkSecondKeyRef.current = {
        audio: null,
        video: null,
        announced: null,
        transcriptJump: null,
        audioTookOver: false,
        videoTookOver: false,
        userTookOver: false,
      };
      setActiveClip(deepClip);
      setDeepLinkTime(deepTime !== null ? { scopeKey: activeScopeRef.current, second: deepTime } : null);
      if (deepClip) {
        setJump((j) => ({ second: deepClip.startSeconds, token: (j?.token ?? 0) + 1 }));
        setExternalSeek((s) => ({ second: deepClip.startSeconds, token: (s?.token ?? 0) + 1 }));
      } else if (deepTime !== null) {
        const params = new URLSearchParams(search);
        const popSeg = params.get('seg')?.trim() ?? '';
        if (popSeg === '') {
          setJump((j) => ({ second: deepTime, token: (j?.token ?? 0) + 1 }));
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [readDeepLinkClip, readDeepLinkTime]);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [redactionOpen, setRedactionOpen] = useState(false);
  const [nudgeOrigin, setNudgeOrigin] = useState<'transcript' | 'results' | 'detail'>('results');
  const [doneOrigin, setDoneOrigin] = useState<'transcript' | 'results' | 'detail' | null>(null);
  const [lastRedacted, setLastRedacted] = useState<TranscriptRedacted | null>(null);
  const [redactedEpoch, setRedactedEpoch] = useState(0);
  const doneRef = useRef<HTMLDivElement | null>(null);
  const [newReaderUserId, setNewReaderUserId] = useState('');
  const [readerError, setReaderError] = useState<string | null>(null);
  // The meeting the owner confirmed deleting: a step-up retry deletes that one and no other.
  const [pendingOwnerDeleteId, setPendingOwnerDeleteId] = useState<string | null>(null);

  const [audioSource, setAudioSource] = useState<{ scopeKey: string; url: string } | null>(null);
  const [videoSource, setVideoSource] = useState<{ scopeKey: string; url: string } | null>(null);
  const audioUrl = audioSource?.scopeKey === scopeKey ? audioSource.url : null;
  const videoUrl = videoSource?.scopeKey === scopeKey ? videoSource.url : null;
  const [audioLoading, setAudioLoading] = useState(false);
  const [videoLoading, setVideoLoading] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  // The player streams the video by a short-lived ticket (#2703); the element and the ticket player are kept for its error events.
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // A chapter was clicked (#3844): the transcript goes to its line, and a recording that is already loaded is set to that second (it is never started by the click).
  const [jump, setJump] = useState<TranscriptFocus | undefined>(undefined);
  const [externalSeek, setExternalSeek] = useState<{ second: number; token: number } | undefined>(undefined);
  const [roadmapSignalOpen, setRoadmapSignalOpen] = useState(false);
  const [contextSuggestDismissed, setContextSuggestDismissed] = useState(false);
  const [cockpitCollapsed, setCockpitCollapsed] = useState(false);
  const [linksSectionOpen, setLinksSectionOpen] = useState(true);
  const [cockpitLiveAnnouncement, setCockpitLiveAnnouncement] = useState<{ message: string; seq: number }>({
    message: '',
    seq: 0,
  });
  const handleCockpitAnnounce = useCallback((message: string) => {
    setCockpitLiveAnnouncement((prev) => ({ message, seq: prev.seq + 1 }));
  }, []);
  const cockpitTabFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [followupGroup, setFollowupGroup] = useState<'all' | 'analysis' | 'history'>('all');
  const hubJumpTokenRef = useRef(0);
  const [hubJumpRequest, setHubJumpRequest] = useState<MeetingResultsJumpRequest | undefined>(undefined);
  const [quickShareOpenTab, setQuickShareOpenTab] = useState<QuickShareTab | null>(null);
  const [quickShareOpenSeq, setQuickShareOpenSeq] = useState(0);
  const handleOpenQuickShare = useCallback((tab: QuickShareTab) => {
    setQuickShareOpenSeq((seq) => seq + 1);
    setQuickShareOpenTab(tab);
  }, []);
  const handleOpenLinksSection = useCallback(() => {
    setLinksSectionOpen(true);
  }, []);
  const handleCockpitSelectTab = (tab: MeetingDetailTab) => {
    selectTab(tab);
    if (cockpitTabFocusTimerRef.current !== null) {
      clearTimeout(cockpitTabFocusTimerRef.current);
      cockpitTabFocusTimerRef.current = null;
    }
    cockpitTabFocusTimerRef.current = setTimeout(() => {
      cockpitTabFocusTimerRef.current = null;
      if (!mountedRef.current || typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
      const trigger = document.querySelector(`[data-testid="meeting-detail-tab-${tab}"]`) as HTMLElement | null;
      trigger?.focus?.({ preventScroll: false });
    }, 0);
  };
  const [hasActiveItemEdit, setHasActiveItemEdit] = useState(false);
  const [hasUnsavedDraftForNote, setHasUnsavedDraftForNote] = useState(false);
  const [selectedNotebookId, setSelectedNotebookId] = useState('');
  const tRoadmap = useTranslations('projects.roadmap.admin');
  // The page links to another meeting in place: reset meeting-scoped state only when slug or id changes,
  // preserving mounted child form/draft flags when only the transcript segment (?seg=) changes.
  const lastMediaKindRef = useRef<'audio' | 'video' | null>(null);
  const clipClearedRef = useRef(false);
  const suppressClipClearRef = useRef(false);
  const lastTabSyncScopeRef = useRef({ slug, id, seg, routeTime });
  const handleMediaPlayKind = useCallback((kind: 'audio' | 'video') => {
    lastMediaKindRef.current = kind;
  }, []);
  useEffect(() => {
    lastMediaKindRef.current = null;
    clipClearedRef.current = false;
    primedDeepLinkSecondKeyRef.current = {
      audio: null,
      video: null,
      announced: null,
      transcriptJump: null,
      audioTookOver: false,
      videoTookOver: false,
      userTookOver: false,
    };
    setJump(undefined);
    setExternalSeek(undefined);
    setCockpitLiveAnnouncement({ message: '', seq: 0 });
    programmaticSeekTargetRef.current = { audio: null, video: null };
    setRoadmapSignalOpen(false);
    setContextSuggestDismissed(false);
    setCockpitCollapsed(false);
    setLinksSectionOpen(true);
    setCockpitLiveAnnouncement((prev) => (prev.message === '' ? prev : { message: '', seq: prev.seq + 1 }));
    if (cockpitTabFocusTimerRef.current !== null) {
      clearTimeout(cockpitTabFocusTimerRef.current);
      cockpitTabFocusTimerRef.current = null;
    }
    setFollowupGroup('all');
    setHubJumpRequest(undefined);
    setQuickShareOpenTab(null);
    setHasActiveItemEdit(false);
    setHasUnsavedDraftForNote(false);
    setSelectedNotebookId('');
  }, [slug, id]);
  useEffect(() => {
    const prevScope = lastTabSyncScopeRef.current;
    const sameNavScope =
      prevScope.slug === slug &&
      prevScope.id === id &&
      prevScope.seg === seg;
    lastTabSyncScopeRef.current = { slug, id, seg, routeTime };
    // Keep the user on their current tab when exiting Clip Mode removes ?clip=/?hl=/?t= via history.replaceState.
    if (clipClearedRef.current && sameNavScope) return;
    const search = typeof window !== 'undefined' && window.location ? window.location.search : '';
    setActiveTab(parseMeetingDetailTab(search, seg, routeClip, routeTime));
  }, [slug, id, seg, routeClip, routeTime]);
  useEffect(() => {
    const deepClip = readDeepLinkClip(routeClip, routeHl);
    const deepTime = deepClip ? null : readDeepLinkTime(routeTime);
    // Exiting Clip Mode clears ?clip=/?hl=/?t= via history.replaceState; never reset user takeover on that same-scope cleanup.
    if (clipClearedRef.current && deepClip === null && deepTime === null) {
      setActiveClip(null);
      setDeepLinkTime(null);
      return;
    }
    clipClearedRef.current = false;
    primedClipKeyRef.current = null;
    primedDeepLinkSecondKeyRef.current = {
      audio: null,
      video: null,
      announced: null,
      transcriptJump: null,
      audioTookOver: false,
      videoTookOver: false,
      userTookOver: false,
    };
    setActiveClip(deepClip);
    setDeepLinkTime(deepTime !== null ? { scopeKey, second: deepTime } : null);
    if (deepClip) {
      setJump((j) => ({ second: deepClip.startSeconds, token: (j?.token ?? 0) + 1 }));
      setExternalSeek((s) => ({ second: deepClip.startSeconds, token: (s?.token ?? 0) + 1 }));
    } else if (deepTime !== null && !seg) {
      setJump((j) => ({ second: deepTime, token: (j?.token ?? 0) + 1 }));
    }
  }, [slug, id, seg, routeClip, routeHl, routeTime, readDeepLinkClip, readDeepLinkTime]);
  useEffect(() => {
    if (!activeClip?.primedFromDeepLink) return;
    if (!audioUrl && !videoUrl) return;
    const primeKey = `${slug}:${id}:${activeClip.startSeconds}-${activeClip.endSeconds}:${audioUrl ?? ''}:${videoUrl ?? ''}`;
    if (primedClipKeyRef.current === primeKey) return;
    primedClipKeyRef.current = primeKey;
    if (seekPlayers([audioRef.current, videoRef.current], activeClip.startSeconds)) {
      setExternalSeek((s) => ({ second: activeClip.startSeconds, token: (s?.token ?? 0) + 1 }));
    }
  }, [slug, id, activeClip, audioUrl, videoUrl]);
  // The speed of the recording player (#4816), remembered in this browser; a browser resets it when a source loads, so it is applied again then.
  const [rate, setRate] = useState<PlaybackRate>(() => readStoredRate());
  const pickRate = (next: PlaybackRate) => {
    setRate(next);
    storeRate(next);
  };
  useEffect(() => {
    applyRate(rate, [audioRef.current, videoRef.current]);
  }, [rate, audioUrl, videoUrl]);
  const handleClearClip = useCallback(() => {
    if (suppressClipClearRef.current) return;
    clipClearedRef.current = true;
    primedClipKeyRef.current = null;
    primedDeepLinkSecondKeyRef.current.userTookOver = true;
    setActiveClip(null);
    setDeepLinkTime(null);
    clearMeetingDetailClipUrl();
  }, []);
  const handleToggleClipLoop = useCallback(() => {
    setActiveClip((prev) => (prev ? { ...prev, loop: !prev.loop } : null));
  }, []);
  const handleClipPlaybackStarted = useCallback(() => {
    setActiveClip((prev) => (prev?.primedFromDeepLink ? { ...prev, primedFromDeepLink: false } : prev));
  }, []);
  const handlePlayClip = useCallback(
    (clip: ActiveMeetingClip) => {
      clipClearedRef.current = false;
      primedDeepLinkSecondKeyRef.current.userTookOver = true;
      const activeVideo =
        videoRef.current && videoRef.current.paused === false && videoRef.current.ended !== true
          ? videoRef.current
          : null;
      const preferred =
        activeVideo ??
        (lastMediaKindRef.current === 'video' ? videoRef.current : null) ??
        audioRef.current ??
        videoRef.current;
      // Pause playing elements before seeking to clip.startSeconds so no synchronous timeupdate
      // evaluates against a previous clip's bounds while switching clips.
      for (const el of [audioRef.current, videoRef.current]) {
        if (el && el.paused === false) {
          el.pause();
        }
      }
      setActiveClip((prev) => {
        const sameClip =
          prev !== null &&
          prev.startSeconds === clip.startSeconds &&
          prev.endSeconds === clip.endSeconds &&
          prev.highlightId === clip.highlightId;
        return {
          ...clip,
          loop: sameClip ? prev.loop : Boolean(clip.loop),
          primedFromDeepLink: false,
        };
      });
      setJump((j) => ({ second: clip.startSeconds, token: (j?.token ?? 0) + 1 }));
      suppressClipClearRef.current = true;
      try {
        if (seekPlayers([audioRef.current, videoRef.current], clip.startSeconds)) {
          setExternalSeek((s) => ({ second: clip.startSeconds, token: (s?.token ?? 0) + 1 }));
        }
      } finally {
        suppressClipClearRef.current = false;
      }
      if (preferred) {
        void Promise.resolve(preferred.play?.()).catch(() => undefined);
      }
    },
    [],
  );
  const jumpTo = (second: number, speaker?: string) => {
    primedDeepLinkSecondKeyRef.current.userTookOver = true;
    if (activeClip && (second < activeClip.startSeconds || second >= activeClip.endSeconds)) {
      handleClearClip();
    }
    selectTab('transcript');
    setJump((j) => ({ second, speaker, token: (j?.token ?? 0) + 1 }));
    if (seekPlayers([audioRef.current, videoRef.current], second)) {
      setExternalSeek((s) => ({ second, token: (s?.token ?? 0) + 1 }));
    }
  };
  // A click on the time of a transcript line (#4816): the players that are loaded go to its start; nothing is marked or started.
  // The players sit above the transcript, so a short notice says that the click did something.
  const seekTo = (second: number) => {
    primedDeepLinkSecondKeyRef.current.userTookOver = true;
    if (activeClip && (second < activeClip.startSeconds || second >= activeClip.endSeconds)) {
      handleClearClip();
    }
    if (seekPlayers([audioRef.current, videoRef.current], second)) {
      setExternalSeek((s) => ({ second, token: (s?.token ?? 0) + 1 }));
      toast(t('detail.seekedTo', { time: clock(second) }), 'success');
    }
  };
  const videoPlayer = useRef<VideoTicketPlayer | null>(null);

  const meetingQuery = useQuery(
    orpc.meetings.get.queryOptions({
      input: { meetingId: id },
    }),
  );

  // The same query the transcript panel runs (one request): the AI-off notice gives way once there is a transcript.
  const transcriptQuery = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId: id } }), staleTime: 5 * 60_000, refetchOnWindowFocus: false });
  const hasTranscript = (transcriptQuery.data?.segments.length ?? 0) > 0;

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const isOwner = orgQuery.data?.role === 'owner';
  const orgMembers = orgQuery.data?.members ?? [];
  const meQuery = useQuery({ ...orpc.me.get.queryOptions(), enabled: false });
  const notesOn = notesInstalled();
  const minutesEsignOn = useMinutesEsign();
  const handoffQuery = useQuery({
    ...orpc.notes.meetingHandoffState.queryOptions({ input: { meetingId: id } }),
    enabled: false,
  });

  const meeting = meetingQuery.data;

  // Shared cache entries with MeetingResults and MeetingChapters (same queryOptions, no extra audit reads).
  const resultsQuery = useQuery({
    ...orpc.meetings.results.get.queryOptions({ input: { meetingId: id } }),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    enabled: Boolean(meeting),
  });
  const chaptersQuery = useQuery({
    ...orpc.meetings.results.chaptersGet.queryOptions({ input: { meetingId: id } }),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    enabled: Boolean(meeting),
  });

  const isRecorder = meeting?.isRecorder === true;
  // The labels and the rough notes the recorder keeps on the meeting (#6039): the same queries, with the same options, as the label chips and the notes box, so they are one request each. They keep the
  // review open on a meeting that is fully published, where an old label or a note can still hold a number.
  const labelsQuery = useQuery({ ...orpc.meetings.label.list.queryOptions({ input: { meetingId: id } }), enabled: isRecorder });
  const ownNotesQuery = useQuery({ ...orpc.meetings.results.notesGet.queryOptions({ input: { meetingId: id } }), staleTime: 5 * 60_000, refetchOnWindowFocus: false, enabled: isRecorder });
  const transcriptData = transcriptQuery.data;
  const visibleTranscriptSegments = useMemo<readonly ClipSegmentLike[]>(() => {
    if (transcriptQuery.error || !transcriptData) return [];
    if (typeof transcriptData.meetingId === 'string' && transcriptData.meetingId !== id) return [];
    return Array.isArray(transcriptData.segments) ? transcriptData.segments : [];
  }, [transcriptQuery.error, transcriptData, id]);
  // One-shot audio/video seek target for ?t=<sec> or ?seg=<uuid> arrival (#12968): never auto-plays or locks clip-loop mode.
  const deepLinkSeekTarget = useMemo<{ second: number; key: string } | null>(() => {
    if (activeClip) return null;
    if (deepLinkTime !== null && deepLinkTime.scopeKey === scopeKey) {
      return {
        second: deepLinkTime.second,
        key: `${scopeKey}:t=${deepLinkTime.second}:seg=${seg ?? ''}`,
      };
    }
    if (seg) {
      const normalizedSeg = seg.toLowerCase();
      const matched = visibleTranscriptSegments.find(
        (segment) => typeof segment.id === 'string' && segment.id.toLowerCase() === normalizedSeg,
      );
      if (
        matched &&
        typeof matched.startSeconds === 'number' &&
        Number.isFinite(matched.startSeconds) &&
        matched.startSeconds >= 0
      ) {
        const targetSec = Math.floor(matched.startSeconds);
        return {
          second: targetSec,
          key: `${scopeKey}:seg=${normalizedSeg}:t=${targetSec}`,
        };
      }
    }
    return null;
  }, [scopeKey, seg, deepLinkTime, activeClip, visibleTranscriptSegments]);
  const primeDeepLinkSeek = useCallback(
    (targetKind: 'audio' | 'video' | 'both', fromLoadedMetadata: boolean) => {
      if (!deepLinkSeekTarget) return;
      const state = primedDeepLinkSecondKeyRef.current;
      if (state.userTookOver) return;
      const trySeekOne = (kind: 'audio' | 'video') => {
        const kindTookOver = kind === 'audio' ? state.audioTookOver : state.videoTookOver;
        if (kindTookOver) return;
        const el = kind === 'audio' ? audioRef.current : videoRef.current;
        const url = kind === 'audio' ? audioUrl : videoUrl;
        if (!el || !url) return;
        if (!fromLoadedMetadata && !(el.readyState >= 1)) return;
        const sourceKey = `${deepLinkSeekTarget.key}:${kind}:${url}`;
        if (state[kind] === sourceKey) return;
        programmaticSeekTargetRef.current[kind] = { second: deepLinkSeekTarget.second, at: Date.now() };
        if (seekPlayers([el], deepLinkSeekTarget.second)) {
          state[kind] = sourceKey;
          if (state.announced !== deepLinkSeekTarget.key) {
            state.announced = deepLinkSeekTarget.key;
            setExternalSeek((s) => ({ second: deepLinkSeekTarget.second, token: (s?.token ?? 0) + 1 }));
            const timeLabel = clock(deepLinkSeekTarget.second);
            const announcement = /^en(?:-|$)/i.test(locale)
              ? `Seeked to ${timeLabel}`
              : `Đã tua đến ${timeLabel}`;
            handleCockpitAnnounce(announcement);
            toast(announcement, 'success');
          }
        } else {
          programmaticSeekTargetRef.current[kind] = null;
        }
      };
      if (targetKind === 'audio' || targetKind === 'both') trySeekOne('audio');
      if (targetKind === 'video' || targetKind === 'both') trySeekOne('video');
    },
    [deepLinkSeekTarget, audioUrl, videoUrl, locale, handleCockpitAnnounce],
  );
  useEffect(() => {
    primeDeepLinkSeek('both', false);
  }, [primeDeepLinkSeek]);
  // Resolve mid-line ?t=<sec> deep links (e.g. a marked moment inside a 90..115s line) to the containing
  // transcript segment start second so MeetingTranscript highlights and scrolls to it even when media is expired.
  useEffect(() => {
    if (activeClip || seg) return;
    if (!deepLinkTime || deepLinkTime.scopeKey !== scopeKey) return;
    if (visibleTranscriptSegments.length === 0) return;
    const state = primedDeepLinkSecondKeyRef.current;
    if (state.userTookOver) return;
    const jumpKey = `${scopeKey}:t=${deepLinkTime.second}`;
    if (state.transcriptJump === jumpKey) return;
    state.transcriptJump = jumpKey;
    const matched = resolveDeepLinkTranscriptSegment(visibleTranscriptSegments, deepLinkTime.second);
    if (!matched) return;
    const resolvedSecond = Math.floor(matched.startSeconds);
    if (resolvedSecond !== deepLinkTime.second) {
      setJump((j) => ({
        second: resolvedSecond,
        ...(typeof matched.speakerLabel === 'string' && matched.speakerLabel !== ''
          ? { speaker: matched.speakerLabel }
          : {}),
        token: (j?.token ?? 0) + 1,
      }));
    }
  }, [activeClip, seg, deepLinkTime, scopeKey, visibleTranscriptSegments]);
  const handleDeepLinkMediaLoaded = useCallback(
    (kind: 'audio' | 'video') => {
      primeDeepLinkSeek(kind, true);
    },
    [primeDeepLinkSeek],
  );
  const handleDeepLinkMediaPlay = useCallback(
    (kind: 'audio' | 'video') => {
      const state = primedDeepLinkSecondKeyRef.current;
      const tookOverKey = kind === 'audio' ? 'audioTookOver' : 'videoTookOver';
      if (state.userTookOver || state[tookOverKey]) return;
      if (!deepLinkSeekTarget) {
        state[tookOverKey] = true;
        return;
      }
      const el = kind === 'audio' ? audioRef.current : videoRef.current;
      const url = kind === 'audio' ? audioUrl : videoUrl;
      const sourceKey = url ? `${deepLinkSeekTarget.key}:${kind}:${url}` : null;
      if (sourceKey && state[kind] !== sourceKey) {
        if (el && el.readyState >= 1) {
          primeDeepLinkSeek(kind, false);
          state[tookOverKey] = true;
        }
        return;
      }
      state[tookOverKey] = true;
    },
    [deepLinkSeekTarget, audioUrl, videoUrl, primeDeepLinkSeek],
  );
  const handleNativeMediaSeeking = useCallback((kind: 'audio' | 'video') => {
    const pending = programmaticSeekTargetRef.current[kind];
    programmaticSeekTargetRef.current[kind] = null;
    const el = kind === 'audio' ? audioRef.current : videoRef.current;
    if (
      pending &&
      el &&
      Number.isFinite(el.currentTime) &&
      Math.abs(el.currentTime - pending.second) <= 1.5 &&
      Date.now() - pending.at < 2000
    ) {
      return;
    }
    primedDeepLinkSecondKeyRef.current.userTookOver = true;
  }, []);
  const handleUserMediaScrub = useCallback(() => {
    primedDeepLinkSecondKeyRef.current.userTookOver = true;
  }, []);
  const clipBaseUrl = useMemo(() => {
    const meetingPath = `/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`;
    if (typeof window !== 'undefined' && window.location) {
      try {
        const origin = window.location.origin;
        if (typeof origin === 'string' && /^https?:\/\//i.test(origin)) {
          return `${origin}${meetingPath}`;
        }
      } catch {
        // Fall back to relative authenticated path when window.location.origin is restricted.
      }
    }
    return meetingPath;
  }, [slug, id]);
  const resultsData =
    resultsQuery.error && isMeetingResultsAccessRevokedError(resultsQuery.error) ? undefined : resultsQuery.data;
  const { input: postHubInput, unsavedEligibleTodoItems } = usePostMeetingHubData({
    meetingId: id,
    title: meeting?.title ?? '',
    visibility: meeting?.visibility,
    results: resultsData,
    currentUserId: meQuery.data?.userId ?? null,
    orgRole: orgQuery.data?.role,
    notesOn,
    minutesEsignOn,
    hasSignInfo: Boolean(orgQuery.data),
    canEditEsign: canCreateMeetingMinutesEnvelope(orgQuery.data?.role, isRecorder),
    savedSummaryNoteId: handoffQuery.data?.summaryNoteId ?? null,
    actionItemTodos: handoffQuery.data?.actionItemTodos,
  });
  const postHubModel = useMemo(() => buildPostMeetingHubModel(postHubInput), [postHubInput]);
  const {
    handleAcceptCleanTasks: handleHubAcceptCleanTasks,
    handleSaveMinutesNote: handleHubSaveMinutesNote,
    handleSavePersonalTodos: handleHubSavePersonalTodos,
  } = usePostMeetingHubBatchCallbacks({
    meetingId: id,
    notesOn,
    notebookId: selectedNotebookId,
    unsavedEligibleTodoItems,
    hasActiveItemEdit,
    hasUnsavedDraftForNote,
    editGuardMessage: t('results.editPendingBulkGuard'),
    unsavedDraftMessage: t('results.saveAsNoteUnsavedDraft'),
  });
  const handleHubJumpToAnchor = (anchorId: PostMeetingHubAnchor) => {
    if (activeTab !== 'summary') {
      selectTab('summary');
    }
    hubJumpTokenRef.current += 1;
    setHubJumpRequest({ meetingId: id, anchorId, token: hubJumpTokenRef.current });
  };
  const canQuickShare = Boolean(
    meeting &&
      resultsData &&
      canQuickShareMinutes({
        isRecorder: meeting.isRecorder,
        published: resultsData.published,
        draft: resultsData.draft,
        items: resultsData.items,
        transcriptUnread: resultsData.transcriptUnread,
      }),
  );
  const chaptersData = chaptersQuery.data;
  const visibleChaptersData = chaptersQuery.error ? undefined : chaptersData;
  const miniPlayerChapters = useMemo(
    () => selectVisibleMiniPlayerChapters(visibleChaptersData, isRecorder, id),
    [visibleChaptersData, isRecorder, id],
  );
  const hasAnyPublished = Boolean(
    transcriptData?.segments.some((s) => s.stage === 'published') ||
      (resultsData?.published !== null && resultsData?.published !== undefined) ||
      resultsData?.items.some((i) => i.stage === 'published') ||
      (chaptersData?.published.length ?? 0) > 0,
  );
  const hasTranscriptDraft = transcriptData?.stage === 'draft';
  const hasResultsDraft = Boolean(resultsData && (resultsData.draft !== null || resultsData.items.some((i) => i.stage === 'draft')));
  const hasAnyDraftSurface = Boolean(
    hasTranscriptDraft ||
      (resultsData?.draft !== null && resultsData?.draft !== undefined) ||
      hasDraftActionItem(resultsData?.items) ||
      (chaptersData?.draft.length ?? 0) > 0 ||
      // The place, the rough notes and the labels are not published rows, so the review stays open for them after everything is shared (#6039); the review lists all three in the same pass.
      hasRedactableOwnText({ place: meeting?.place, labels: labelsQuery.data?.labels, notesBody: ownNotesQuery.data?.body }),
  );
  const canHaveDraftRedactions =
    isRecorder &&
    Boolean(transcriptData && resultsData && chaptersData) &&
    canQueryRedactCandidates({ isRecorder, hasAnyPublished, hasAnyDraftSurface });
  const redactCandidatesQuery = useRedactCandidatesQuery(id, canHaveDraftRedactions);

  const hasMeetingError = Boolean(meetingQuery.error);
  const normalizedRouteId = typeof id === 'string' ? id.toLowerCase() : '';
  const mediaMeetingId = !hasMeetingError && meeting && meeting.id.toLowerCase() === normalizedRouteId ? meeting.id : null;
  const mediaHasAudio = Boolean(mediaMeetingId && meeting?.hasAudio);
  const mediaHasVideo = Boolean(mediaMeetingId && meeting?.hasVideo);

  useEffect(() => {
    let active = true;
    // A new org, meeting, or access revocation starts clean: no player on a revoked URL, no error of the last one.
    setAudioSource(null);
    setVideoSource(null);
    setAudioError(null);
    setVideoError(null);
    setAudioLoading(false);
    setVideoLoading(false);
    let createdAudioUrl: string | null = null;
    let localVideoPlayer: VideoTicketPlayer | null = null;
    const audioController = new AbortController();

    if (!mediaMeetingId || hasMeetingError) {
      return () => {
        active = false;
        audioController.abort();
      };
    }

    // Video is fetched after the audio finishes: the server allows one large transfer per member at a time.
    const loadVideo = () => {
      if (!active) return;
      if (!mediaHasVideo) return;
      setVideoLoading(true);
      setVideoError(null);
      // No download into memory: a ticket, then the <video> streams ranges from the kernel by itself.
      const player = createVideoTicketPlayer({
        fetchTicket: () => fetchVideoTicket(mediaMeetingId),
        urlFor: (ticket) => videoStreamUrl(mediaMeetingId, ticket),
        element: () => videoRef.current,
        onFailure: (err) => {
          if (active) setVideoError(err instanceof Error && err.message === 'VIDEO_TICKET_INVALID' ? t('detail.videoPlayFailed') : errorMessage(err));
        },
      });
      localVideoPlayer = player;
      videoPlayer.current = player;
      player
        .start()
        .then((url) => {
          if (active && url) setVideoSource({ scopeKey, url });
        })
        .catch((err: unknown) => {
          if (active) setVideoError(errorMessage(err));
        })
        .finally(() => {
          if (active) setVideoLoading(false);
        });
    };

    if (mediaHasAudio) {
      setAudioLoading(true);
      setAudioError(null);
      apiFetch(`/api/meetings/${mediaMeetingId}/audio`, { signal: audioController.signal })
        .then((res) => (active ? res.blob() : null))
        .then((blob) => {
          if (active && blob) {
            createdAudioUrl = URL.createObjectURL(blob);
            setAudioSource({ scopeKey, url: createdAudioUrl });
          }
        })
        .catch((err: unknown) => {
          if (active) setAudioError(errorMessage(err));
        })
        .finally(() => {
          if (!active) return;
          setAudioLoading(false);
          loadVideo();
        });
    }

    if (!mediaHasAudio) loadVideo();

    return () => {
      active = false;
      audioController.abort();
      localVideoPlayer?.stop();
      if (videoPlayer.current === localVideoPlayer) {
        videoPlayer.current = null;
      }
      if (createdAudioUrl) URL.revokeObjectURL(createdAudioUrl);
    };
  }, [scopeKey, mediaMeetingId, mediaHasAudio, mediaHasVideo, hasMeetingError]);

  type DetailMutationScope = {
    targetMeetingId: string;
    slug: string;
    scopeKey: string;
    epoch: number;
    seq: number;
    cacheEpoch: number;
  };

  const isCurrentDetailScope = (vars: DetailMutationScope): boolean =>
    mountedRef.current &&
    activeScopeRef.current === vars.scopeKey &&
    scopeEpochRef.current === vars.epoch &&
    getCacheEpoch(queryClient) === vars.cacheEpoch;

  const deleteMutation = useMutation({
    mutationFn: (vars: DetailMutationScope) =>
      orpc.meetings.delete.call({ meetingId: vars.targetMeetingId }),
    onSettled: (_data, _err, vars) => {
      if (
        deleteSeqRef.current === vars.seq &&
        activeScopeRef.current === vars.scopeKey &&
        scopeEpochRef.current === vars.epoch
      ) {
        deleteInFlightRef.current = false;
      }
    },
    onSuccess: (_res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      }
      if (!isCurrentDetailScope(vars)) return;
      toast(t('detail.deleted'), 'success');
      void navigate({ to: '/$slug/meetings', params: { slug: vars.slug } });
    },
    onError: (err, vars) => {
      if (!isCurrentDetailScope(vars)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const ownerDeleteMutation = useMutation({
    mutationFn: (vars: DetailMutationScope) =>
      orpc.meetings.ownerDelete.call({ meetingId: vars.targetMeetingId }),
    onSettled: (_data, _err, vars) => {
      if (
        deleteSeqRef.current === vars.seq &&
        activeScopeRef.current === vars.scopeKey &&
        scopeEpochRef.current === vars.epoch
      ) {
        deleteInFlightRef.current = false;
      }
    },
    onSuccess: (_res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      }
      if (!isCurrentDetailScope(vars)) return;
      setPendingOwnerDeleteId(null);
      toast(t('detail.ownerDeleted'), 'success');
      void navigate({ to: '/$slug/meetings', params: { slug: vars.slug } });
    },
    onError: (err, vars) => {
      if (!isCurrentDetailScope(vars)) return;
      // A fresh second factor is asked for below, and the same request is repeated once it is verified.
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  const addReaderMutation = useMutation({
    mutationFn: (vars: DetailMutationScope & { userId: string }) =>
      orpc.meetings.readers.add.call({ meetingId: vars.targetMeetingId, userId: vars.userId }),
    onSettled: (_data, _err, vars) => {
      if (
        addReaderSeqRef.current === vars.seq &&
        activeScopeRef.current === vars.scopeKey &&
        scopeEpochRef.current === vars.epoch
      ) {
        addReaderInFlightRef.current = false;
      }
    },
    onSuccess: (_res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      }
      if (!isCurrentDetailScope(vars)) return;
      setNewReaderUserId('');
      setReaderError(null);
      toast(t('detail.readerAdded'), 'success');
    },
    onError: (err, vars) => {
      if (!isCurrentDetailScope(vars)) return;
      setReaderError(errorMessage(err));
    },
  });

  const removeReaderMutation = useMutation({
    mutationFn: (vars: DetailMutationScope & { userId: string }) =>
      orpc.meetings.readers.remove.call({ meetingId: vars.targetMeetingId, userId: vars.userId }),
    onSettled: (_data, _err, vars) => {
      if (
        removeReaderSeqRef.current === vars.seq &&
        activeScopeRef.current === vars.scopeKey &&
        scopeEpochRef.current === vars.epoch
      ) {
        removeReaderInFlightRef.current = false;
      }
    },
    onSuccess: (_res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      }
      if (!isCurrentDetailScope(vars)) return;
      toast(t('detail.readerRemoved'), 'success');
    },
    onError: (err, vars) => {
      if (!isCurrentDetailScope(vars)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const deleteResetRef = useRef(deleteMutation.reset);
  deleteResetRef.current = deleteMutation.reset;
  const ownerDeleteResetRef = useRef(ownerDeleteMutation.reset);
  ownerDeleteResetRef.current = ownerDeleteMutation.reset;
  const addReaderResetRef = useRef(addReaderMutation.reset);
  addReaderResetRef.current = addReaderMutation.reset;
  const removeReaderResetRef = useRef(removeReaderMutation.reset);
  removeReaderResetRef.current = removeReaderMutation.reset;

  // Leaving a meeting or switching orgs drops reader draft/errors, pending owner deletion, step-up prompt, redaction state, and active mutation state.
  const lastScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    scopeEpochRef.current += 1;
    deleteInFlightRef.current = false;
    addReaderInFlightRef.current = false;
    removeReaderInFlightRef.current = false;
    setNewReaderUserId('');
    setReaderError(null);
    setPendingOwnerDeleteId(null);
    setDeleteOpen(false);
    setRedactionOpen(false);
    setLastRedacted(null);
    setDoneOrigin(null);
    setRedactedEpoch(0);
    deleteResetRef.current();
    ownerDeleteResetRef.current();
    addReaderResetRef.current();
    removeReaderResetRef.current();
  }, [scopeKey]);

  const isDeletePending =
    deleteMutation.isPending &&
    deleteMutation.variables?.scopeKey === scopeKey &&
    deleteMutation.variables?.epoch === scopeEpochRef.current;
  const isOwnerDeletePending =
    ownerDeleteMutation.isPending &&
    ownerDeleteMutation.variables?.scopeKey === scopeKey &&
    ownerDeleteMutation.variables?.epoch === scopeEpochRef.current;
  const activeOwnerDeleteError =
    ownerDeleteMutation.error &&
    ownerDeleteMutation.variables?.scopeKey === scopeKey &&
    ownerDeleteMutation.variables?.epoch === scopeEpochRef.current
      ? ownerDeleteMutation.error
      : null;
  const isAddReaderPending =
    addReaderMutation.isPending &&
    addReaderMutation.variables?.scopeKey === scopeKey &&
    addReaderMutation.variables?.epoch === scopeEpochRef.current;
  const isRemoveReaderPending =
    removeReaderMutation.isPending &&
    removeReaderMutation.variables?.scopeKey === scopeKey &&
    removeReaderMutation.variables?.epoch === scopeEpochRef.current;
  const removingReaderUserId = isRemoveReaderPending ? removeReaderMutation.variables?.userId : undefined;

  if (meetingQuery.isPending && !meetingQuery.error) {
    return <MeetingDetailSkeleton label={tc('loading')} />;
  }

  if (meetingQuery.error || !meeting) {
    return (
      <div className="space-y-4">
        <Link to="/$slug/meetings" params={{ slug }} className={`text-sm text-link underline ${PHONE_TARGET}`}>
          {t('detail.back')}
        </Link>
        <ErrorText>{errorMessage(meetingQuery.error ?? new Error(t('detail.notFound')))}</ErrorText>
      </div>
    );
  }

  const handleAddReader = (e: FormEvent) => {
    e.preventDefault();
    const trimmedUserId = newReaderUserId.trim();
    if (!trimmedUserId || addReaderInFlightRef.current || isAddReaderPending) return;
    addReaderInFlightRef.current = true;
    const seq = ++addReaderSeqRef.current;
    addReaderMutation.mutate({
      targetMeetingId: meeting.id,
      userId: trimmedUserId,
      slug,
      scopeKey,
      epoch: scopeEpochRef.current,
      seq,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const handleRemoveReader = (readerUserId: string) => {
    if (removeReaderInFlightRef.current || isRemoveReaderPending) return;
    removeReaderInFlightRef.current = true;
    const seq = ++removeReaderSeqRef.current;
    removeReaderMutation.mutate({
      targetMeetingId: meeting.id,
      userId: readerUserId,
      slug,
      scopeKey,
      epoch: scopeEpochRef.current,
      seq,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const eligibleReaderMembers = eligibleMeetingReaderMembers(orgMembers, meeting.readers, meeting.recorderUserId);
  const statusInfo = resolveMeetingStatus(meeting.status);
  const consentMethodKey = resolveConsentMethodKey(meeting.consentMethod);
  const createdAtLabel = formatSafeMeetingDate(meeting.createdAt, f.date);
  const consentConfirmedAtLabel = formatSafeMeetingDate(meeting.consentConfirmedAt, f.date);
  const roadmapQuoteExcerpt = sanitizeRoadmapQuoteExcerpt(
    resultsData?.published?.summary || (meeting.isRecorder ? resultsData?.draft?.summary : '') || '',
  );

  const showMediaAndTranscript = activeTab === 'summary' || activeTab === 'transcript';
  const showLinks = activeTab === 'summary' || activeTab === 'settings';
  const hasSideWorkspace = Boolean(meeting.hasAudio || meeting.hasVideo || hasTranscript || meeting.isRecorder);
  const isTwoColumnDesktop = activeTab === 'summary' && hasSideWorkspace;
  const allowManualRename = canRenameMeeting(meeting.isRecorder, orgQuery.data?.role);

  return (
    <PageCanvas variant="wide" className="min-w-0 space-y-0">
      <ScreenTitle name={meeting.title} />
      <div className="mb-3">
        <Link to="/$slug/meetings" params={{ slug }} className={`inline-flex items-center gap-1 text-sm text-link underline ${PHONE_TARGET}`}>
          <span aria-hidden="true">&larr;</span> {t('detail.back')}
        </Link>
      </div>
      <Tabs value={activeTab} onValueChange={selectTab} className="meetings-detail-root meetings-detail-loaded min-w-0 gap-0">
        <EntityHeaderBar
          className="static z-auto mb-6 max-w-full rounded-xl border border-border px-4 py-2.5 md:px-6 [&>div:first-child]:max-w-full [&>div:first-child]:flex-wrap [&>div:first-child>div]:min-w-0 [&>div:first-child>div]:max-w-full [&>div:first-child>div]:shrink"
          title={meeting.title}
          {...(allowManualRename ? { badge: <MeetingTitleRename key={`title-rename-${slug}-${id}`} meetingId={meeting.id} orgSlug={slug} title={meeting.title} canRename={allowManualRename} /> } : {})}
          tabs={
            <TabsList variant="line" className="h-auto w-full max-w-full flex-wrap justify-start" aria-label={t('detail.tabs.label')}>
              <TabsTrigger value="summary" data-testid="meeting-detail-tab-summary" className="flex-none max-sm:whitespace-normal">
                {t('detail.tabs.summary')}
              </TabsTrigger>
              <TabsTrigger value="transcript" data-testid="meeting-detail-tab-transcript" className="flex-none max-sm:whitespace-normal">
                {t('detail.tabs.transcript')}
              </TabsTrigger>
              <TabsTrigger value="followup" data-testid="meeting-detail-tab-followup" className="flex-none max-sm:whitespace-normal">
                {t('detail.tabs.followup')}
              </TabsTrigger>
              <TabsTrigger value="settings" data-testid="meeting-detail-tab-settings" className="flex-none max-sm:whitespace-normal">
                {t('detail.tabs.settings')}
              </TabsTrigger>
            </TabsList>
          }
          actions={
            <>
              {resultsData && !postHubModel.isEmpty && (
                <PostMeetingHubTrigger
                  key={`${slug}:${id}`}
                  input={postHubInput}
                  model={postHubModel}
                  onAcceptCleanTasks={handleHubAcceptCleanTasks}
                  onSaveMinutesNote={notesOn ? handleHubSaveMinutesNote : undefined}
                  onSavePersonalTodos={notesOn ? handleHubSavePersonalTodos : undefined}
                  onJumpToAnchor={handleHubJumpToAnchor}
                  {...(canQuickShare ? { onOpenQuickShare: handleOpenQuickShare } : {})}
                  triggerClassName="max-md:min-h-11"
                />
              )}
              <div
                className="contents"
                onClick={(e) => {
                  if (isZaloActionTarget(e.target)) markPostHubZaloHandled(id);
                }}
              >
                <MeetingQuickShareTrigger
                  meetingId={id}
                  slug={slug}
                  title={meeting.title}
                  language={meeting.language}
                  isRecorder={meeting.isRecorder}
                  results={resultsData}
                  className="max-md:min-h-11"
                />
                {resultsData && orgQuery.data && (
                  <MeetingMinutesPdfExport
                    key={`pdf-export-${slug}-${id}`}
                    meeting={meeting}
                    results={resultsData}
                    orgName={orgQuery.data.name}
                    members={orgMembers}
                    {...(meQuery.data
                      ? { viewerUserId: meQuery.data.userId, viewerDisplayName: meQuery.data.displayName }
                      : {})}
                    {...(!transcriptQuery.isPending && !transcriptQuery.error && transcriptData?.meetingId === id
                      ? { transcriptSegments: visibleTranscriptSegments }
                      : {})}
                    sectionTitleOf={(key) => t(`templates.sections.${meeting.summaryTemplate}.${key}` as never)}
                    buttonSize="sm"
                    buttonVariant="outline"
                  />
                )}
                {canQuickShare && resultsData && (
                  <MeetingQuickShareSheet
                    key={`${id}:${quickShareOpenSeq}`}
                    open={quickShareOpenTab !== null}
                    onOpenChange={(next) => {
                      if (!next) setQuickShareOpenTab(null);
                    }}
                    meetingId={id}
                    slug={slug}
                    title={meeting.title}
                    language={meeting.language}
                    results={resultsData}
                    initialTab={quickShareOpenTab ?? 'email'}
                  />
                )}
              </div>
              {orgQuery.data?.role && orgQuery.data.role !== 'viewer' && installedModules().includes('projects') && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-11"
                  onClick={() => setRoadmapSignalOpen(true)}
                  data-testid="meeting-link-roadmap"
                >
                  {tRoadmap('linkToRoadmapBtn')}
                </Button>
              )}
              {meeting.isRecorder ? (
                <Button type="button" variant="destructive" size="sm" className="max-md:min-h-11" onClick={() => setDeleteOpen(true)}>
                  {t('detail.delete')}
                </Button>
              ) : isOwner ? (
                <Button type="button" variant="destructive" size="sm" className="max-md:min-h-11" onClick={() => setDeleteOpen(true)}>
                  {t('detail.ownerDelete')}
                </Button>
              ) : null}
            </>
          }
        />

        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={statusInfo.variant}>{statusInfo.key ? t(`status.${statusInfo.key}`) : '-'}</Badge>
            <Badge variant="outline">
              {meeting.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')}
            </Badge>
            {orgQuery.data && (
              <p className="text-xs text-muted-foreground">
                {t('detail.recordedBy', { user: memberLabel(orgMembers, meeting.recorderUserId, t('results.unknownMember')), date: createdAtLabel })}
              </p>
            )}
          </div>

          <div role="status" aria-live="polite" className="sr-only" data-testid="meeting-detail-cockpit-live">
            {cockpitLiveAnnouncement.message ? (
              <span key={cockpitLiveAnnouncement.seq}>{cockpitLiveAnnouncement.message}</span>
            ) : null}
          </div>

          {activeTab === 'summary' && (
            <>
              <MeetingContextBridge
                key={`context-bridge-${slug}-${id}`}
                slug={slug}
                meetingId={meeting.id}
                meetingTitle={meeting.title}
                isRecorder={meeting.isRecorder}
                orgRole={orgQuery.data?.role}
                orgId={orgQuery.data?.orgId ?? ''}
                results={resultsData}
                suggestDismissed={contextSuggestDismissed}
                onDismissSuggest={() => setContextSuggestDismissed(true)}
              />
              {resultsData && (
                <MeetingPostCockpit
                  key={`post-cockpit-${slug}-${id}`}
                  slug={slug}
                  meetingId={meeting.id}
                  isRecorder={meeting.isRecorder}
                  orgRole={orgQuery.data?.role}
                  orgId={orgQuery.data?.orgId ?? ''}
                  results={resultsData}
                  postHubInput={postHubInput}
                  minutesEsignOn={minutesEsignOn}
                  canCreateMinutesEnvelope={canCreateMeetingMinutesEnvelope(orgQuery.data?.role, meeting.isRecorder)}
                  canQuickShare={canQuickShare}
                  onJumpToAnchor={handleHubJumpToAnchor}
                  onSelectTab={handleCockpitSelectTab}
                  onOpenLinksSection={handleOpenLinksSection}
                  onAnnounce={handleCockpitAnnounce}
                  collapsed={cockpitCollapsed}
                  onCollapsedChange={setCockpitCollapsed}
                  {...(canQuickShare ? { onOpenQuickShare: handleOpenQuickShare } : {})}
                />
              )}
              <MeetingHandoffDrafts
                key={`handoff-drafts-${slug}-${id}`}
                slug={slug}
                meetingId={meeting.id}
                meetingTitle={meeting.title}
                visibility={meeting.visibility}
                isRecorder={meeting.isRecorder}
                orgRole={orgQuery.data?.role}
                orgId={orgQuery.data?.orgId ?? ''}
                orgName={orgQuery.data?.name ?? ''}
                results={resultsData}
              />
            </>
          )}

          {/* Next to the header, so the owner sees it right after the confirm dialog closes; its code field takes the focus. */}
          {activeOwnerDeleteError && isStepUpRequired(activeOwnerDeleteError) && pendingOwnerDeleteId?.toLowerCase() === normalizedRouteId && (
            <div className="mb-4">
              <StepUpPrompt
                action={t('detail.ownerDeleteVerify')}
                onVerified={() => {
                  if (!pendingOwnerDeleteId || deleteInFlightRef.current || isOwnerDeletePending) return;
                  deleteInFlightRef.current = true;
                  const seq = ++deleteSeqRef.current;
                  ownerDeleteMutation.mutate({
                    targetMeetingId: pendingOwnerDeleteId,
                    slug,
                    scopeKey,
                    epoch: scopeEpochRef.current,
                    seq,
                    cacheEpoch: getCacheEpoch(queryClient),
                  });
                }}
                onCancel={() => {
                  ownerDeleteMutation.reset();
                  setPendingOwnerDeleteId(null);
                }}
              />
            </div>
          )}

          {orgQuery.data?.role && orgQuery.data.role !== 'viewer' && installedModules().includes('projects') && (
            <RoadmapSignalModal
              open={roadmapSignalOpen}
              onOpenChange={setRoadmapSignalOpen}
              prefillSource={{
                sourceType: 'meetings.meeting',
                sourceId: meeting.id,
                sourceLabel: meeting.title,
                quoteExcerpt: roadmapQuoteExcerpt,
              }}
            />
          )}

          {/* An import the member started (C1, #3173): its copied audio is claimed here too */}
          <ImportAutoClaim />

          <div
            className={cn(
              'min-w-0',
              isTwoColumnDesktop
                ? 'grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:items-start'
                : 'space-y-6',
            )}
            data-testid="meeting-detail-workspace"
            data-layout={isTwoColumnDesktop ? 'split' : 'single'}
          >
            {/* Primary column: tab panels and linked records */}
            <div className="min-w-0 space-y-6">
              {/* Summary & Notes tab */}
              <TabsContent value="summary" keepMounted className="min-w-0 space-y-6" data-testid="meeting-detail-panel-summary">
            {/* A recording that ended without the recorder's click leaves a visible line (A1, #3159): when it stopped and why, in plain words. */}
            <RecordingStoppedNote meeting={meeting} />
            {/* The minutes template suggested from the meeting itself (#4772): code first, Vy on a click only when code cannot tell; one click takes it, nothing changes before it */}
            <MeetingTemplateSuggest key={`template-suggest-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} template={meeting.summaryTemplate} onJump={jumpTo} />
            {meeting.isRecorder && ((!hasTranscriptDraft && !hasResultsDraft) || doneOrigin === 'detail') && (
              <RedactionNudge
                count={!hasTranscriptDraft && !hasResultsDraft ? (redactCandidatesQuery.data?.candidates.length ?? 0) : 0}
                truncated={redactCandidatesQuery.data?.truncated ?? false}
                candidates={!hasTranscriptDraft && !hasResultsDraft ? redactCandidatesQuery.data?.candidates : undefined}
                onOpen={() => {
                  setNudgeOrigin('detail');
                  setRedactionOpen(true);
                }}
                testId="redaction-detail-nudge"
                lastRedacted={lastRedacted}
                showDone={doneOrigin === 'detail'}
                doneRef={doneRef}
              />
            )}
            {/* AI Off Status Card: gone once the meeting has a transcript */}
            {!hasTranscript && (
              <Card className="border-primary/20 bg-primary/5">
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-sm font-semibold text-primary">
                    {t('detail.aiOffCardTitle')}
                  </CardTitle>
                  <CardDescription className="text-xs text-muted-foreground">
                    {t('detail.aiOffCardDesc')}
                  </CardDescription>
                </CardHeader>
              </Card>
            )}
            <MeetingBotCard key={`bot-${id}`} meetingId={id} isRecorder={meeting.isRecorder} meetingLanguage={meeting.language} />
            <MeetingLive meetingId={id} liveNotes={meeting.liveNotes} isRecorder={meeting.isRecorder} />
            {/* What to bring to the next meeting of a series (#3543): the previous meeting's decisions, the open items, the linked customer's open deals, and Vy's few sentences on a click */}
            <MeetingBrief slug={slug} meetingId={id} />
            {installedModules().includes('crm') && (
              <PreMeetingBriefSection slug={slug} meetingId={id} canEdit={Boolean(orgQuery.data && orgQuery.data.role !== 'viewer')} />
            )}
            <MeetingResults
              key={`results-${id}`}
              meetingId={id}
              slug={slug}
              visibility={meeting.visibility}
              language={meeting.language}
              readers={meeting.readers}
              template={meeting.summaryTemplate}
              minutesTemplate={meeting.minutesTemplate}
              title={meeting.title}
              {...(orgQuery.data
                ? {
                    signInfo: {
                      startedAt: meeting.startedAt,
                      createdAt: meeting.createdAt,
                      endedAt: meeting.endedAt,
                      recorderUserId: meeting.recorderUserId,
                      companyName: orgQuery.data.name,
                      orgMembers,
                      canEdit: canCreateMeetingMinutesEnvelope(orgQuery.data.role, meeting.isRecorder),
                    },
                  }
                : {})}
              minutesLink={
                <Link to="/$slug/print/meeting-minutes/$id" params={{ slug, id }} className="inline-flex min-h-6 items-center text-sm text-link underline max-md:min-h-11">
                  {t('minutes.open')}
                </Link>
              }
              redaction={{
                queryEnabled: canHaveDraftRedactions,
                onOpen: () => {
                  setNudgeOrigin('results');
                  setRedactionOpen(true);
                },
                lastRedacted,
                showDone: doneOrigin === 'results',
                doneRef,
                redactedEpoch,
              }}
              onJump={jumpTo}
              {...(canQuickShare ? { onOpenQuickShare: handleOpenQuickShare } : {})}
              jumpRequest={hubJumpRequest}
              isSummaryTabActive={activeTab === 'summary'}
              onActiveItemEditChange={setHasActiveItemEdit}
              onUnsavedDraftForNoteChange={setHasUnsavedDraftForNote}
              onSelectedNotebookChange={setSelectedNotebookId}
            />
            {meeting.isRecorder && (
              <MeetingNotes
                meetingId={id}
                minutesTemplate={meeting.minutesTemplate}
                redactedEpoch={redactedEpoch}
                {...(audioUrl || videoUrl ? { onSeek: seekTo } : {})}
              />
            )}
            {orgQuery.data?.role && orgQuery.data.role !== 'viewer' && (
              <MeetingPlaybookStudio
                key={`playbook-studio-${slug}-${id}`}
                slug={slug}
                userId={meQuery.data?.userId ?? null}
                meetingId={id}
                meetingTitle={meeting.title}
                summaryTemplate={meeting.summaryTemplate}
                isRecorder={meeting.isRecorder}
                orgRole={orgQuery.data.role}
                publishedSummary={resultsData?.published?.summary ?? null}
                draftSummary={meeting.isRecorder ? (resultsData?.draft?.summary ?? null) : null}
                installedModules={installedModules()}
              />
            )}
          </TabsContent>

          {/* Minutes & Transcript tab */}
          <TabsContent value="transcript" keepMounted className="min-w-0 space-y-6" data-testid="meeting-detail-panel-transcript">
            {/* The recorder's own Vy offers up to three titles on a click (#3947); a pick renames the meeting, nothing changes before it */}
            <MeetingTitleSuggest key={`title-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} />
            {/* The chapters (#3844): the published table of contents for every reader, the recorder's own draft editor; a click takes the transcript below to the line */}
            <MeetingChapters key={`chapters-${id}`} meetingId={id} isRecorder={meeting.isRecorder} onJump={jumpTo} redactedEpoch={redactedEpoch} />
            {/* Ask Vy about this meeting (#4815): any reader, over the lines they read; nothing is stored. */}
            <MeetingAskThis key={`ask-this-${id}-${redactedEpoch}`} meetingId={id} hasTranscript={hasTranscript} onJump={jumpTo} />
            {!meeting.hasAudio && !meeting.hasVideo && (
              <Empty title={t('detail.noMedia')} />
            )}
            {/* The tracked words that came up in this meeting (#4818): counted by code from the lines above the reader may read, each time opens the transcript and the player there; no AI */}
            <MeetingTrackerHits key={`trackers-${id}`} meetingId={id} onJump={jumpTo} redactedEpoch={redactedEpoch} />
            {/* The highlights readers marked on the transcript (#4819, clips in #12057): each opens the transcript and the player at its time or plays a bounded clip; no AI */}
            <MeetingHighlights
              key={`highlights-${id}`}
              meetingId={id}
              isRecorder={meeting.isRecorder}
              onJump={jumpTo}
              {...(audioUrl || videoUrl ? { onPlayClip: handlePlayClip } : {})}
              mediaDurationSeconds={meeting.lengthSeconds ?? null}
              baseUrl={clipBaseUrl}
              activeHighlightId={activeClip?.highlightId ?? null}
            />
            {/* How each speaker spoke (#4919): pace, filler words and longest stretch without a pause, counted by code on the server from the lines the caller reads, no AI */}
            <MeetingSpeakingStyle key={`speaking-style-${id}`} meetingId={id} />
          </TabsContent>

          {/* Action Items & Follow-up tab */}
          <TabsContent value="followup" keepMounted className="min-w-0 space-y-6" data-testid="meeting-detail-panel-followup">
            <MeetingSmartShareCard
              key={`smart-share-${slug}-${id}-${redactedEpoch}`}
              slug={slug}
              meetingId={id}
              meetingTitle={meeting.title}
              meetingOccurredAtLabel={formatSafeMeetingDate(meeting.startedAt ?? meeting.createdAt, f.date) || createdAtLabel}
              meetingLanguage={meeting.language}
              meetingVisibility={meeting.visibility}
              isRecorder={meeting.isRecorder}
              orgRole={orgQuery.data?.role}
              readers={meeting.readers}
              orgMembers={orgMembers}
              results={resultsData}
              isActive={activeTab === 'followup'}
              {...(canQuickShare ? { onOpenQuickShare: handleOpenQuickShare } : {})}
            />
            <MeetingEcosystemHub
              key={`ecosystem-hub-${id}-${redactedEpoch}`}
              slug={slug}
              meetingId={id}
              meetingTitle={meeting.title}
              meetingOccurredAt={meeting.startedAt ?? meeting.createdAt}
              isRecorder={meeting.isRecorder}
              orgRole={orgQuery.data?.role}
              orgName={orgQuery.data?.name}
              results={resultsData}
              onOpenActionItems={() => selectTab('summary')}
            />
            <div
              role="group"
              aria-label={t('detail.tabs.followup')}
              className="meetings-handoff-filter-strip flex flex-wrap items-center gap-1.5"
              data-testid="meeting-followup-group-filters"
            >
              {(['all', 'analysis', 'history'] as const).map((group) => (
                <Button
                  key={group}
                  type="button"
                  size="sm"
                  variant={followupGroup === group ? 'default' : 'outline'}
                  aria-pressed={followupGroup === group}
                  className="max-md:min-h-11"
                  onClick={() => setFollowupGroup(group)}
                  data-testid={`meeting-followup-filter-${group}`}
                >
                  {group === 'all'
                    ? t('results.groups.all')
                    : group === 'analysis'
                      ? t('followup.groups.aiAnalysis')
                      : t('followup.groups.historySeries')}
                </Button>
              ))}
            </div>

            <section
              aria-labelledby={followupAnalysisHeadingId}
              hidden={followupGroup !== 'all' && followupGroup !== 'analysis'}
              data-has-visible="true"
              className="meetings-handoff-group space-y-6"
              data-testid="meeting-followup-group-analysis"
            >
              <h2 id={followupAnalysisHeadingId} className="text-xs font-medium text-muted-foreground">
                {t('followup.groups.aiAnalysis')}
              </h2>
              {/* The recorder's own calendar (B1, #3165): link this recording to the one event it overlaps, after a click */}
              {meeting.isRecorder && <AgendaAttach meetingId={id} />}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <SendToTriageDialog
                  slug={slug}
                  sourceType="meetings.meeting"
                  sourceId={id}
                  defaultTitle={meeting.title}
                  canWrite={Boolean(orgQuery.data && orgQuery.data.role !== 'viewer')}
                  buttonTestId="meeting-send-to-triage-btn"
                />
              </div>
              {/* What each speaker said they would do or decided (#3954): the recorder's own Vy on a click, each line opens the transcript where it was said, nothing is saved */}
              <MeetingCommitments key={`commitments-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} onJump={jumpTo} />
              {/* What the meeting left open (#4768): the recorder's own Vy on a click, questions not heard answered and decisions raised and not taken, each opens the transcript where it was said; kept in state only, so a redaction (the epoch) clears it */}
              <MeetingOpenPoints key={`open-points-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} onJump={jumpTo} />
              {/* A written procedure from the transcript (#5888): the recorder's own Vy on a click, shown first as Vy's proposal with the times of the lines each step rests on; only the recorder's save (which names the run) makes a private note; a redaction (the epoch) clears the card and drops the run's stored proposal */}
              <MeetingProcedure key={`procedure-${id}-${redactedEpoch}`} slug={slug} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} onJump={jumpTo} />
              {/* Did the meeting cover its agenda (#3959): the recorder's own click, Vy compares the agenda with the transcript above and cites the lines */}
              <MeetingAdherence key={`adherence-${id}`} meetingId={id} isRecorder={meeting.isRecorder} onJump={jumpTo} redactedEpoch={redactedEpoch} />
              {/* Unified deterministic meeting coaching & sales scorecard (#12444): works 100% with AI off, zero extra RPCs */}
              <MeetingCoachingScorecard
                key={`coaching-scorecard:${slug}:${id}:${redactedEpoch}`}
                slug={slug}
                orgId={orgQuery.data?.orgId ?? slug}
                meetingId={id}
                meetingTitle={meeting.title}
                isRecorder={meeting.isRecorder}
                resultsData={resultsData}
                redactedEpoch={redactedEpoch}
                onJump={jumpTo}
              />
              {/* Sales call insights for a meeting linked to an open deal (#4920, L26): recorder-only, ephemeral and clears on redaction */}
              <MeetingSalesInsight key={`sales-insight-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} onJump={jumpTo} />
            </section>

            <section
              aria-labelledby={followupHistoryHeadingId}
              hidden={followupGroup !== 'all' && followupGroup !== 'history'}
              data-has-visible="true"
              className="meetings-handoff-group space-y-6"
              data-testid="meeting-followup-group-history"
            >
              <h2 id={followupHistoryHeadingId} className="text-xs font-medium text-muted-foreground">
                {t('followup.groups.historySeries')}
              </h2>
              <ContactMeetingFacts
                key={`brief-facts-${id}`}
                slug={slug}
                targetKind="meeting"
                targetId={id}
                linkedMeetingId={id}
                isRecorder={meeting.isRecorder}
                canRead={Boolean(orgQuery.data && orgQuery.data.role !== 'viewer')}
              />
              {/* The open items of the previous meeting of its series (#3542), and the recorder's way to put a meeting in a series */}
              <MeetingSeries meetingId={id} isRecorder={meeting.isRecorder} startedAt={meeting.startedAt} />
              {/* Prior published decisions and still-open action items from earlier readable meetings sharing a project, customer or deal link (#8698) */}
              <MeetingContextHistory key={`context-history-${id}`} slug={slug} meetingId={id} isRecorder={meeting.isRecorder} />
              {notesInstalled() && (
                <RecordNotesPanel
                  slug={slug}
                  target={{ targetType: 'meetings.meeting', targetId: meeting.id }}
                  headingId={`notes-meeting-${meeting.id}`}
                  label={tn('panel.toggleOf', { name: meeting.title })}
                  empty={tn('panel.emptyRecord')}
                />
              )}
            </section>
          </TabsContent>

          {/* Sharing & Settings tab */}
          <TabsContent value="settings" keepMounted className="min-w-0 space-y-6" data-testid="meeting-detail-panel-settings">
            {/* The labels the recorder put on the meeting (#4955): up to five short plain texts, shown to every reader, added and removed by the recorder; no AI */}
            <MeetingLabels key={`labels-${id}`} meetingId={id} isRecorder={meeting.isRecorder} />
            {/* The recorder's own Vy offers up to three labels on a click (#5010), from the title and the labels already in use, no transcript; a click on one adds it, nothing changes before it */}
            <MeetingLabelSuggest key={`label-suggest-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} />

            <div className="grid gap-6 md:grid-cols-2">
              {/* Consent Record Card */}
              <Card>
                <CardHeader>
                  <CardTitle role="heading" aria-level={2} className="text-sm font-medium">{t('detail.consentRecord')}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 text-xs">
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.consentMethodLabel')}: </span>
                    <span>{consentMethodKey ? t(`form.${consentMethodKey}`) : '-'}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.consentNoticeVersion')}: </span>
                    <span>{meeting.consentNoticeVersion}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.consentConfirmedAt')}: </span>
                    <span>{consentConfirmedAtLabel}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.audioRetention')}: </span>
                    <span>{meeting.audioRetentionDate}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.textRetention')}: </span>
                    <span>{meeting.textRetentionDate ?? t('detail.untilDeleted')}</span>
                  </div>
                </CardContent>
              </Card>

              {/* Readers List Card */}
              {meeting.visibility === 'attendees' && (
                <Card>
                  <CardHeader>
                    <CardTitle role="heading" aria-level={2} className="text-sm font-medium">
                      {t('detail.readersTitle', { count: String(meeting.readers.length) })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {meeting.isRecorder && (
                      <form onSubmit={handleAddReader} className="space-y-1">
                        <Label htmlFor={readerSelectId}>{t('detail.readerUserId')}</Label>
                        <div className="flex gap-2">
                          <NativeSelect
                            id={readerSelectId}
                            value={newReaderUserId}
                            onChange={(e) => setNewReaderUserId(e.target.value)}
                            className="text-xs max-md:min-h-11"
                          >
                            <option value="">{t('detail.readerUserIdPlaceholder')}</option>
                            {eligibleReaderMembers.map((m) => (
                              <option key={m.userId} value={m.userId}>
                                {memberLabel(orgMembers, m.userId, t('results.unknownMember'))}
                              </option>
                            ))}
                          </NativeSelect>
                          <Button
                            type="submit"
                            size="sm"
                            className="max-md:min-h-11"
                            disabled={!newReaderUserId.trim() || isAddReaderPending}
                            loading={isAddReaderPending}
                          >
                            {t('detail.addReader')}
                          </Button>
                        </div>
                      </form>
                    )}
                    {readerError && <ErrorText>{readerError}</ErrorText>}

                    <ul className="divide-y text-xs">
                      {meeting.readers.map((readerUserId, readerIndex) => {
                        const readerNameId = `${readerNameIdPrefix}-${readerIndex}`;
                        return (
                          <li key={readerUserId} className="flex items-center justify-between py-2">
                            <span id={readerNameId}>{memberLabel(orgMembers, readerUserId, t('results.unknownMember'))}</span>
                            {meeting.isRecorder && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="text-destructive hover:bg-destructive/10 max-md:min-h-11"
                                aria-describedby={readerNameId}
                                loading={isRemoveReaderPending && removingReaderUserId === readerUserId}
                                disabled={isRemoveReaderPending}
                                onClick={() => handleRemoveReader(readerUserId)}
                              >
                                {t('detail.removeReader')}
                              </Button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </CardContent>
                </Card>
              )}
            </div>
          </TabsContent>

          {/* Linked projects/records: mounted once and visible on Summary and Settings tabs */}
          <div id="meeting-links-section" hidden={!showLinks}>
            <SmoothDisclosure
              open={linksSectionOpen}
              onOpenChange={setLinksSectionOpen}
              openLabel={t('detail.linksToggleHide')}
              closedLabel={t('detail.linksToggleShow')}
              toggleTestId="meeting-links-disclosure-toggle"
              contentTestId="meeting-links-disclosure-panel"
            >
              <div className="px-1 pt-2 pb-1">
                <MeetingLinks meetingId={meeting.id} isRecorder={meeting.isRecorder} />
              </div>
            </SmoothDisclosure>
          </div>
          </div>

          {/* Secondary column: sticky synced mini-player, native media players, transcript, and talk time */}
          <MeetingSyncedMediaColumn
            slug={slug}
            id={id}
            meeting={meeting}
            seg={seg}
            jump={jump}
            externalSeek={externalSeek}
            showMediaAndTranscript={showMediaAndTranscript}
            isTwoColumnDesktop={isTwoColumnDesktop}
            audioRef={audioRef}
            videoRef={videoRef}
            videoPlayer={videoPlayer}
            audioUrl={audioUrl}
            videoUrl={videoUrl}
            audioLoading={audioLoading}
            videoLoading={videoLoading}
            audioError={audioError}
            videoError={videoError}
            onVideoLoaded={() => setVideoError(null)}
            rate={rate}
            chapters={miniPlayerChapters}
            onRateChange={pickRate}
            onTranscriptSeek={seekTo}
            canHaveDraftRedactions={canHaveDraftRedactions}
            onOpenRedaction={() => {
              setNudgeOrigin('transcript');
              setRedactionOpen(true);
            }}
            lastRedacted={lastRedacted}
            showDone={doneOrigin === 'transcript'}
            doneRef={doneRef}
            redactedEpoch={redactedEpoch}
            activeClip={activeClip}
            transcriptSegments={visibleTranscriptSegments}
            onClearClip={handleClearClip}
            onToggleClipLoop={handleToggleClipLoop}
            onPlayClip={handlePlayClip}
            onClipPlaybackStarted={handleClipPlaybackStarted}
            onMediaPlayKind={handleMediaPlayKind}
            onDeepLinkMediaLoaded={handleDeepLinkMediaLoaded}
            onDeepLinkMediaPlay={handleDeepLinkMediaPlay}
            onNativeMediaSeeking={handleNativeMediaSeeking}
            onUserMediaScrub={handleUserMediaScrub}
          />
          </div>

          {meeting.isRecorder && (
            <DraftRedactionDialog
              key={`draft-redaction-${slug}-${id}`}
              meetingId={id}
              open={redactionOpen}
              onOpenChange={setRedactionOpen}
              enabled={canHaveDraftRedactions}
              sources={{
                meetingTitle: meeting.title,
                place: meeting.place,
                segments: transcriptData?.segments,
                draftResult: resultsData?.draft,
                items: resultsData?.items,
                draftChapters: chaptersData?.draft,
              }}
              doneRef={doneRef}
              onRedacted={(result) => {
                if (!mountedRef.current || activeScopeRef.current !== scopeKey) return;
                setLastRedacted(result);
                setDoneOrigin(nudgeOrigin);
                setRedactedEpoch((n) => n + 1);
                setActiveClip((prev) =>
                  prev
                    ? {
                        startSeconds: prev.startSeconds,
                        endSeconds: prev.endSeconds,
                        ...(prev.highlightId ? { highlightId: prev.highlightId } : {}),
                        ...(prev.loop !== undefined ? { loop: prev.loop } : {}),
                        ...(prev.primedFromDeepLink !== undefined ? { primedFromDeepLink: prev.primedFromDeepLink } : {}),
                      }
                    : null,
                );
                toast(t('redaction.doneSummary', { count: result.redactedCount }), 'success');
              }}
            />
          )}

          {/* Delete Confirmation Dialog */}
          <ConfirmDialog
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            title={meeting.isRecorder ? t('detail.deleteConfirmTitle') : t('detail.ownerDeleteTitle')}
            description={
              `${meeting.isRecorder ? t('detail.deleteConfirmBody') : t('detail.ownerDeleteBody')} ${t('detail.exportCopyNote')}`
            }
            confirm={meeting.isRecorder ? t('detail.deleteButton') : t('detail.ownerDeleteConfirm')}
            destructive
            onConfirm={() => {
              if (deleteInFlightRef.current || isDeletePending || isOwnerDeletePending) return;
              const seq = ++deleteSeqRef.current;
              const vars: DetailMutationScope = {
                targetMeetingId: meeting.id,
                slug,
                scopeKey,
                epoch: scopeEpochRef.current,
                seq,
                cacheEpoch: getCacheEpoch(queryClient),
              };
              if (meeting.isRecorder) {
                deleteInFlightRef.current = true;
                deleteMutation.mutate(vars);
              } else if (isOwner) {
                deleteInFlightRef.current = true;
                setPendingOwnerDeleteId(meeting.id);
                ownerDeleteMutation.mutate(vars);
              }
            }}
          />
        </div>
      </Tabs>
    </PageCanvas>
  );
}
