// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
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
import { SendToTriageDialog } from '../components/send-to-triage-dialog.tsx';
import { canCreateMeetingMinutesEnvelope } from '../components/meeting-minutes-sign-handoff.tsx';
import { MeetingResults, isMeetingResultsAccessRevokedError, memberLabel } from '../components/meeting-results.tsx';
import { MeetingQuickShareTrigger } from '../components/meeting-quick-share.tsx';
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
import { isImeComposing } from '../lib/ime.ts';
import { isMeetingDetailTab, parseMeetingDetailTab, syncMeetingDetailTabUrl, type MeetingDetailTab } from '../lib/meeting-detail-tab.ts';
import { useMediaQuery } from '../lib/media.ts';
import { installedModules } from '../lib/org-modules.ts';
import { applyRate, readStoredRate, seekPlayers, storeRate, type PlaybackRate } from '../lib/playback.ts';
import { toast } from '../lib/toast.ts';
import type { TranscriptFocus } from '../lib/transcript-focus.ts';
import { createVideoTicketPlayer, videoStreamUrl, type VideoTicketPlayer } from '../lib/video-ticket.ts';
import { startSafeViewTransition } from '../lib/view-transition.ts';
import '../styles/meetings-detail-ux.css';

const LG_DESKTOP_QUERY = '(min-width: 64rem)';

const CONSENT_KEYS = { told_at_start: 'toldAtStart', in_invite: 'inInvite', in_writing: 'inWriting', in_call_chat: 'inCallChat', platform_notice: 'platformNotice' } as const;

const STATUS_VARIANTS: Record<string, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  ready: 'default',
  completed: 'default',
  processing: 'secondary',
  error: 'destructive',
};

export function canRenameMeeting(isRecorder: boolean, orgRole: string | undefined): boolean {
  return isRecorder && Boolean(orgRole && orgRole !== 'viewer');
}

export function MeetingTitleRename({
  meetingId,
  title,
  canRename,
}: {
  meetingId: string;
  title: string;
  canRename: boolean;
}) {
  const t = useTranslations('meetings.detail');
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  const [validationError, setValidationError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wasRenamingRef = useRef(false);
  const wasRenamePendingRef = useRef(false);
  const renameInFlightRef = useRef(false);
  const prevRef = useRef({ meetingId, title });
  const errorId = useId();

  const renameMutation = useMutation({
    mutationFn: (nextTitle: string) => orpc.meetings.rename.call({ meetingId, title: nextTitle }),
    onSettled: () => {
      renameInFlightRef.current = false;
    },
    onSuccess: (res) => {
      const savedTitle = typeof res?.title === 'string' ? res.title : cleanTemplateText(titleDraft);
      prevRef.current = { meetingId, title: savedTitle };
      setTitleDraft(savedTitle);
      setValidationError(null);
      setRenaming(false);
      queryClient.setQueryData<MeetingDetail>(
        orpc.meetings.get.queryOptions({ input: { meetingId } }).queryKey,
        (old) => (old ? { ...old, title: savedTitle } : old),
      );
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input: { meetingId } }) });
      toast(t('renamed'), 'success');
    },
  });

  useEffect(() => {
    const prev = prevRef.current;
    if (prev.meetingId !== meetingId || prev.title !== title) {
      wasRenamingRef.current = false;
      prevRef.current = { meetingId, title };
      setTitleDraft(title);
      setValidationError(null);
      setRenaming(false);
      renameMutation.reset();
    }
  }, [meetingId, title, renameMutation.reset]);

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
    if (renameMutation.isPending) {
      wasRenamePendingRef.current = true;
    } else if (wasRenamePendingRef.current) {
      wasRenamePendingRef.current = false;
      if (renameMutation.error && renaming) {
        inputRef.current?.focus();
      }
    }
  }, [renameMutation.isPending, renameMutation.error, renaming]);

  if (!canRename) return null;

  const cleaned = cleanTemplateText(titleDraft);
  const isEmpty = cleaned === '';
  const isTooLong = cleaned.length > MEETING_TITLE_MAX;
  const errorText =
    validationError ??
    (isTooLong
      ? t('renameTooLong', { max: String(MEETING_TITLE_MAX) })
      : renameMutation.error
        ? errorMessage(renameMutation.error)
        : null);

  const openRename = () => {
    setTitleDraft(title);
    setValidationError(null);
    renameMutation.reset();
    setRenaming(true);
  };

  const cancelRename = () => {
    if (renameMutation.isPending) return;
    setTitleDraft(title);
    setValidationError(null);
    renameMutation.reset();
    setRenaming(false);
  };

  const submitRename = () => {
    if (renameMutation.isPending || renameInFlightRef.current) return;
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
    renameMutation.mutate(cleaned);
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
        if (e.key === 'Escape' && !isImeComposing(e) && !renameMutation.isPending) {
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
        disabled={renameMutation.isPending}
        aria-invalid={Boolean(errorText) || undefined}
        {...(errorText ? { 'aria-describedby': errorId } : {})}
        onChange={(e) => {
          setTitleDraft(e.target.value);
          if (validationError) setValidationError(null);
          if (renameMutation.error) renameMutation.reset();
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
        loading={renameMutation.isPending}
        disabled={isEmpty || isTooLong || renameMutation.isPending}
        className="max-md:min-h-11"
        data-testid="meeting-rename-save"
      >
        {t('renameSave')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={renameMutation.isPending}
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
}

// Localizes 4Hz playback state updates inside the synced media column so primary summary/follow-up tabs do not re-render on timeupdate ticks (#9221).
function MeetingSyncedMediaColumn({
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
  }, [id]);

  useEffect(() => {
    if (externalSeek) {
      setCurrentTimeSeconds(externalSeek.second);
    }
  }, [externalSeek]);

  const isMediaLoading = audioLoading || videoLoading;
  const hasMiniPlayerVisible = Boolean(audioUrl || videoUrl || isMediaLoading);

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
  }, [hasMiniPlayerVisible, usesSplitScrollContainer, showMediaAndTranscript, audioUrl, videoUrl, audioLoading, videoLoading]);

  const seekFromMiniPlayer = (second: number) => {
    if (seekPlayers([audioRef.current, videoRef.current], second)) {
      setCurrentTimeSeconds(second);
    }
  };

  return (
    <div
      ref={sidePaneRef}
      className={cn(
        'meetings-detail-side-pane min-w-0 space-y-6',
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
        onPlayingChange={setIsMediaPlaying}
        onSeekSeconds={seekFromMiniPlayer}
        onAutoFollowChange={setAutoFollowEnabled}
        onRateChange={onRateChange}
      />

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
                    <audio ref={audioRef} controls aria-label={t('detail.audioPlayerTitle')} className="w-full" src={audioUrl} onLoadedMetadata={() => applyRate(rate, [audioRef.current])} />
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
                        videoPlayer.current?.mediaLoaded();
                        onVideoLoaded();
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
  const t = useTranslations('meetings');
  const tc = useTranslations('common');
  const tn = useTranslations('notes');
  const f = useFormat();
  const navigate = useNavigate();
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  // A search hit names the transcript line to open at (L2, #2589).
  const { seg } = useSearch({ strict: false }) as { seg?: string };

  const [activeTab, setActiveTab] = useState<MeetingDetailTab>(() => {
    try {
      return parseMeetingDetailTab(typeof window !== 'undefined' ? window.location.search : '', seg);
    } catch {
      return seg ? 'transcript' : 'summary';
    }
  });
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
      setActiveTab(parseMeetingDetailTab(window.location.search));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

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

  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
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
  const tRoadmap = useTranslations('projects.roadmap.admin');
  // The page links to another meeting in place: a jump to a line of one meeting never carries over to the next.
  useEffect(() => {
    setJump(undefined);
    setExternalSeek(undefined);
    setRoadmapSignalOpen(false);
    const search = typeof window !== 'undefined' ? window.location.search : '';
    setActiveTab(parseMeetingDetailTab(search, seg));
  }, [id, seg]);
  // The speed of the recording player (#4816), remembered in this browser; a browser resets it when a source loads, so it is applied again then.
  const [rate, setRate] = useState<PlaybackRate>(() => readStoredRate());
  const pickRate = (next: PlaybackRate) => {
    setRate(next);
    storeRate(next);
  };
  useEffect(() => {
    applyRate(rate, [audioRef.current, videoRef.current]);
  }, [rate, audioUrl, videoUrl]);
  const jumpTo = (second: number, speaker?: string) => {
    selectTab('transcript');
    setJump((j) => ({ second, speaker, token: (j?.token ?? 0) + 1 }));
    if (seekPlayers([audioRef.current, videoRef.current], second)) {
      setExternalSeek((s) => ({ second, token: (s?.token ?? 0) + 1 }));
    }
  };
  // A click on the time of a transcript line (#4816): the players that are loaded go to its start; nothing is marked or started.
  // The players sit above the transcript, so a short notice says that the click did something.
  const seekTo = (second: number) => {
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
  const resultsData =
    resultsQuery.error && isMeetingResultsAccessRevokedError(resultsQuery.error) ? undefined : resultsQuery.data;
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

  useEffect(() => {
    let active = true;
    // A new meeting starts clean: no player on a revoked URL, no error of the last one.
    setAudioUrl(null);
    setVideoUrl(null);
    setAudioError(null);
    setVideoError(null);
    setAudioLoading(false);
    setVideoLoading(false);
    let createdAudioUrl: string | null = null;
    let localVideoPlayer: VideoTicketPlayer | null = null;
    const audioController = new AbortController();

    // Video is fetched after the audio finishes: the server allows one large transfer per member at a time.
    const loadVideo = () => {
      if (!active) return;
      if (!meeting?.hasVideo) return;
      setVideoLoading(true);
      setVideoError(null);
      // No download into memory: a ticket, then the <video> streams ranges from the kernel by itself.
      const player = createVideoTicketPlayer({
        fetchTicket: () => fetchVideoTicket(meeting.id),
        urlFor: (ticket) => videoStreamUrl(meeting.id, ticket),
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
          if (active && url) setVideoUrl(url);
        })
        .catch((err: unknown) => {
          if (active) setVideoError(errorMessage(err));
        })
        .finally(() => {
          if (active) setVideoLoading(false);
        });
    };

    if (meeting?.hasAudio) {
      setAudioLoading(true);
      setAudioError(null);
      apiFetch(`/api/meetings/${meeting.id}/audio`, { signal: audioController.signal })
        .then((res) => (active ? res.blob() : null))
        .then((blob) => {
          if (active && blob) {
            createdAudioUrl = URL.createObjectURL(blob);
            setAudioUrl(createdAudioUrl);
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

    if (!meeting?.hasAudio) loadVideo();

    return () => {
      active = false;
      audioController.abort();
      localVideoPlayer?.stop();
      if (videoPlayer.current === localVideoPlayer) {
        videoPlayer.current = null;
      }
      if (createdAudioUrl) URL.revokeObjectURL(createdAudioUrl);
    };
  }, [meeting?.id, meeting?.hasAudio, meeting?.hasVideo]);

  // Leaving a meeting drops a pending owner deletion, its step-up prompt, and transient redaction state.
  useEffect(() => {
    setPendingOwnerDeleteId(null);
    setDeleteOpen(false);
    setRedactionOpen(false);
    setLastRedacted(null);
    setDoneOrigin(null);
    setRedactedEpoch(0);
  }, [id]);

  const deleteMutation = useMutation({
    mutationFn: () => orpc.meetings.delete.call({ meetingId: id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      toast(t('detail.deleted'), 'success');
      void navigate({ to: '/$slug/meetings', params: { slug } });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const ownerDeleteMutation = useMutation({
    mutationFn: (meetingId: string) => orpc.meetings.ownerDelete.call({ meetingId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      toast(t('detail.ownerDeleted'), 'success');
      void navigate({ to: '/$slug/meetings', params: { slug } });
    },
    onError: (err) => {
      // A fresh second factor is asked for below, and the same request is repeated once it is verified.
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  const addReaderMutation = useMutation({
    mutationFn: (userId: string) =>
      orpc.meetings.readers.add.call({ meetingId: id, userId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      setNewReaderUserId('');
      setReaderError(null);
      toast(t('detail.readerAdded'), 'success');
    },
    onError: (err) => {
      setReaderError(errorMessage(err));
    },
  });

  const removeReaderMutation = useMutation({
    mutationFn: (userId: string) =>
      orpc.meetings.readers.remove.call({ meetingId: id, userId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      toast(t('detail.readerRemoved'), 'success');
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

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
    if (!newReaderUserId.trim()) return;
    addReaderMutation.mutate(newReaderUserId.trim());
  };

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
          {...(allowManualRename ? { badge: <MeetingTitleRename key={`title-rename-${id}`} meetingId={meeting.id} title={meeting.title} canRename={allowManualRename} /> } : {})}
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
              <MeetingQuickShareTrigger
                meetingId={id}
                slug={slug}
                title={meeting.title}
                language={meeting.language}
                isRecorder={meeting.isRecorder}
                results={resultsData}
                className="max-md:min-h-11"
              />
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
                <Button variant="destructive" size="sm" onClick={() => setDeleteOpen(true)}>
                  {t('detail.delete')}
                </Button>
              ) : isOwner ? (
                <Button variant="destructive" size="sm" onClick={() => setDeleteOpen(true)}>
                  {t('detail.ownerDelete')}
                </Button>
              ) : null}
            </>
          }
        />

        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={STATUS_VARIANTS[meeting.status] ?? 'outline'}>{t(`status.${meeting.status}`)}</Badge>
            <Badge variant="outline">
              {meeting.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')}
            </Badge>
            {orgQuery.data && (
              <p className="text-xs text-muted-foreground">
                {t('detail.recordedBy', { user: memberLabel(orgMembers, meeting.recorderUserId, t('results.unknownMember')), date: f.date(meeting.createdAt) })}
              </p>
            )}
          </div>

          {/* Next to the header, so the owner sees it right after the confirm dialog closes; its code field takes the focus. */}
          {ownerDeleteMutation.error && isStepUpRequired(ownerDeleteMutation.error) && pendingOwnerDeleteId === id && (
            <div className="mb-4">
              <StepUpPrompt
                action={t('detail.ownerDeleteVerify')}
                onVerified={() => ownerDeleteMutation.mutate(pendingOwnerDeleteId)}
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
                quoteExcerpt:
                  (
                    resultsData?.published?.summary ||
                    (meeting.isRecorder ? resultsData?.draft?.summary : '') ||
                    ''
                  ).slice(0, 1000) || null,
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
            />
            {meeting.isRecorder && (
              <MeetingNotes
                meetingId={id}
                minutesTemplate={meeting.minutesTemplate}
                redactedEpoch={redactedEpoch}
                {...(audioUrl || videoUrl ? { onSeek: seekTo } : {})}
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
            {/* The highlights readers marked on the transcript (#4819): each opens the transcript and the player at its time; no AI */}
            <MeetingHighlights key={`highlights-${id}`} meetingId={id} isRecorder={meeting.isRecorder} onJump={jumpTo} />
            {/* How each speaker spoke (#4919): pace, filler words and longest stretch without a pause, counted by code on the server from the lines the caller reads, no AI */}
            <MeetingSpeakingStyle key={`speaking-style-${id}`} meetingId={id} />
          </TabsContent>

          {/* Action Items & Follow-up tab */}
          <TabsContent value="followup" keepMounted className="min-w-0 space-y-6" data-testid="meeting-detail-panel-followup">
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
            {/* Sales call insights for a meeting linked to an open deal (#4920, L26): recorder-only, ephemeral and clears on redaction */}
            <MeetingSalesInsight key={`sales-insight-${id}-${redactedEpoch}`} meetingId={id} isRecorder={meeting.isRecorder} hasTranscript={hasTranscript} onJump={jumpTo} />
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
                    <span>{t(`form.${CONSENT_KEYS[meeting.consentMethod]}`)}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.consentNoticeVersion')}: </span>
                    <span>{meeting.consentNoticeVersion}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-muted-foreground">{t('detail.consentConfirmedAt')}: </span>
                    <span>{f.date(meeting.consentConfirmedAt)}</span>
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
                        <Label htmlFor="reader-user-id">{t('detail.readerUserId')}</Label>
                        <div className="flex gap-2">
                          <NativeSelect id="reader-user-id" value={newReaderUserId} onChange={(e) => setNewReaderUserId(e.target.value)} className="text-xs">
                            <option value="">{t('detail.readerUserIdPlaceholder')}</option>
                            {orgMembers
                              .filter((m) => !meeting.readers.includes(m.userId))
                              .map((m) => (
                                <option key={m.userId} value={m.userId}>
                                  {memberLabel(orgMembers, m.userId, t('results.unknownMember'))}
                                </option>
                              ))}
                          </NativeSelect>
                          <Button type="submit" size="sm" disabled={!newReaderUserId.trim()} loading={addReaderMutation.isPending}>
                            {t('detail.addReader')}
                          </Button>
                        </div>
                      </form>
                    )}
                    {readerError && <ErrorText>{readerError}</ErrorText>}

                    <ul className="divide-y text-xs">
                      {meeting.readers.map((readerUserId) => (
                        <li key={readerUserId} className="flex items-center justify-between py-2">
                          <span id={`reader-name-${readerUserId}`}>{memberLabel(orgMembers, readerUserId, t('results.unknownMember'))}</span>
                          {meeting.isRecorder && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:bg-destructive/10"
                              aria-describedby={`reader-name-${readerUserId}`}
                              loading={removeReaderMutation.isPending && removeReaderMutation.variables === readerUserId}
                              disabled={removeReaderMutation.isPending}
                              onClick={() => removeReaderMutation.mutate(readerUserId)}
                            >
                              {t('detail.removeReader')}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
              )}
            </div>
          </TabsContent>

          {/* Linked projects/records: mounted once and visible on Summary and Settings tabs */}
          <div hidden={!showLinks}>
            <SmoothDisclosure
              defaultOpen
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
          />
          </div>

          {meeting.isRecorder && (
            <DraftRedactionDialog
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
                setLastRedacted(result);
                setDoneOrigin(nudgeOrigin);
                setRedactedEpoch((n) => n + 1);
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
              if (meeting.isRecorder) {
                deleteMutation.mutate();
              } else if (isOwner) {
                setPendingOwnerDeleteId(meeting.id);
                ownerDeleteMutation.mutate(meeting.id);
              }
            }}
          />
        </div>
      </Tabs>
    </PageCanvas>
  );
}
