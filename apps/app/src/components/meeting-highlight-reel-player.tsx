// SPDX-License-Identifier: AGPL-3.0-only
// Sequential multi-meeting Highlight Reel player (#12393): plays bounded highlight clips across multiple
// meetings with fresh per-meeting video tickets / audio blobs (strictly disposed on switch or unmount),
// instant raw timeupdate bound enforcement, auto-advance, synced captions, speed control, playlist drawer,
// graceful text-only fallback on expired media, and internal-only shareable reel links.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import type { HighlightReelItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, errorMessage, fetchVideoTicket } from '../lib/api.ts';
import { formatSafeDate } from '../lib/linked-meetings-utils.ts';
import {
  computeClipProgressPercent,
  evaluateClipPlaybackBound,
  formatClipParam,
  formatClipTimestamp,
  sanitizeClipText,
} from '../lib/meeting-clips.ts';
import {
  buildInternalReelUrl,
  findReelCaptionLine,
  formatReelTimeRange,
  getMeetingReelCopy,
  resolveInitialReelIndex,
  resolveNextReelIndex,
  resolveReelLocale,
  resolveReelMediaKind,
  type MeetingReelSearch,
} from '../lib/meeting-reel.ts';
import {
  PLAYBACK_RATES,
  applyRate,
  rateLabel,
  readStoredRate,
  storeRate,
  type PlaybackRate,
} from '../lib/playback.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { copyTranscriptQuote } from '../lib/transcript-search.ts';
import { createVideoTicketPlayer, videoStreamUrl, type VideoTicketPlayer } from '../lib/video-ticket.ts';
import { NextChapterIcon, PauseIcon, PlayIcon, PrevChapterIcon } from './meeting-ux-icons.tsx';

export interface MeetingHighlightReelPlayerProps {
  slug: string;
  items: readonly HighlightReelItem[];
  truncated?: boolean | undefined;
  initialClipId?: string | null | undefined;
  search?: MeetingReelSearch | undefined;
  origin?: string | undefined;
  onActiveClipChange?: ((highlightId: string) => void) | undefined;
}

export function MeetingHighlightReelPlayer({
  slug,
  items,
  truncated = false,
  initialClipId,
  search,
  origin,
  onActiveClipChange,
}: MeetingHighlightReelPlayerProps) {
  const locale = resolveReelLocale(useLocale());
  const copy = getMeetingReelCopy(locale);
  const f = useFormat();
  const playlistId = useId();

  const [selectedHighlightId, setSelectedHighlightId] = useState<string | null>(() => {
    const idx = resolveInitialReelIndex(items, initialClipId);
    return idx >= 0 ? (items[idx]?.highlightId ?? null) : null;
  });
  const [autoAdvance, setAutoAdvance] = useState<boolean>(true);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(() => {
    const idx = resolveInitialReelIndex(items, initialClipId);
    return idx >= 0 ? (items[idx]?.startSeconds ?? 0) : 0;
  });
  const [rate, setRate] = useState<PlaybackRate>(() => readStoredRate());
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [loadedMeetingId, setLoadedMeetingId] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState<boolean>(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaReloadNonce, setMediaReloadNonce] = useState<number>(0);
  const [playlistOpen, setPlaylistOpen] = useState<boolean>(false);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [requestedClipMissing, setRequestedClipMissing] = useState<boolean>(() => {
    if (!initialClipId || items.length === 0) return false;
    const normalized = initialClipId.trim().toLowerCase();
    return !items.some((item) => item.highlightId.trim().toLowerCase() === normalized);
  });

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoPlayerRef = useRef<VideoTicketPlayer | null>(null);
  const pendingAutoPlayRef = useRef<boolean>(false);
  const seekedHighlightIdRef = useRef<string | null>(null);
  const prevInitialClipIdRef = useRef<string | null | undefined>(initialClipId);
  const lastEmittedClipIdRef = useRef<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef<number>(0);

  // Derive active clip index directly from selectedHighlightId so list refetches/insertions never jump clips.
  const safeIndex = useMemo(() => {
    if (items.length === 0) return -1;
    if (selectedHighlightId) {
      const target = selectedHighlightId.trim().toLowerCase();
      const found = items.findIndex((item) => item.highlightId.trim().toLowerCase() === target);
      if (found >= 0) return found;
    }
    return 0;
  }, [items, selectedHighlightId]);
  const activeItem = safeIndex >= 0 ? (items[safeIndex] ?? null) : null;
  const activeMediaKind = activeItem ? resolveReelMediaKind(activeItem) : 'text';

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeIndexRef = useRef(safeIndex);
  activeIndexRef.current = safeIndex;
  const activeItemRef = useRef<HighlightReelItem | null>(activeItem);
  activeItemRef.current = activeItem;
  const autoAdvanceRef = useRef(autoAdvance);
  autoAdvanceRef.current = autoAdvance;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const onActiveClipChangeRef = useRef(onActiveClipChange);
  onActiveClipChangeRef.current = onActiveClipChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (items.length === 0) {
      setSelectedHighlightId(null);
      prevInitialClipIdRef.current = initialClipId;
      return;
    }
    const clipIdChanged = prevInitialClipIdRef.current !== initialClipId;
    prevInitialClipIdRef.current = initialClipId;
    const normalizedInitial = initialClipId ? initialClipId.trim().toLowerCase() : null;
    const isEchoedEmit =
      normalizedInitial !== null &&
      lastEmittedClipIdRef.current !== null &&
      normalizedInitial === lastEmittedClipIdRef.current.trim().toLowerCase();

    if (clipIdChanged && normalizedInitial !== null && !isEchoedEmit) {
      const found = items.find((item) => item.highlightId.trim().toLowerCase() === normalizedInitial);
      setRequestedClipMissing(!found);
      setSelectedHighlightId(found ? found.highlightId : (items[0]?.highlightId ?? null));
      return;
    }
    if (clipIdChanged && normalizedInitial === null) {
      setRequestedClipMissing(false);
    }
  }, [items, initialClipId]);

  const activeMeetingId = activeItem?.meetingId ?? null;
  const activeHighlightId = activeItem?.highlightId ?? null;
  const activeStartSeconds = activeItem?.startSeconds ?? 0;

  // Reset clip playback position and seek gate only when the active clip identity or start anchor changes
  // (never on a background refetch that only refreshes quote/caption/title fields).
  useEffect(() => {
    seekedHighlightIdRef.current = null;
    if (!activeHighlightId) return;
    setCurrentTime(activeStartSeconds);
    lastEmittedClipIdRef.current = activeHighlightId;
    onActiveClipChangeRef.current?.(activeHighlightId);
  }, [activeHighlightId, activeMeetingId, activeStartSeconds]);

  // Acquire per-meeting video ticket OR audio blob URL, strictly disposing previous ticket/blob/playback on meeting switch or unmount.
  useEffect(() => {
    let active = true;
    seekedHighlightIdRef.current = null;
    setMediaUrl(null);
    setLoadedMeetingId(null);
    setMediaError(null);
    setMediaLoading(false);
    setIsPlaying(false);

    let createdAudioUrl: string | null = null;
    let localVideoPlayer: VideoTicketPlayer | null = null;
    const audioController = new AbortController();

    if (!activeMeetingId || activeMediaKind === 'text') {
      pendingAutoPlayRef.current = false;
      return () => {
        active = false;
        audioController.abort();
      };
    }

    if (activeMediaKind === 'video') {
      setMediaLoading(true);
      const player = createVideoTicketPlayer({
        fetchTicket: () => fetchVideoTicket(activeMeetingId),
        urlFor: (ticket) => videoStreamUrl(activeMeetingId, ticket),
        element: () => videoRef.current,
        onFailure: (err) => {
          if (active) setMediaError(errorMessage(err));
        },
      });
      localVideoPlayer = player;
      videoPlayerRef.current = player;
      player
        .start()
        .then((url) => {
          if (active && url) {
            setMediaUrl(url);
            setLoadedMeetingId(activeMeetingId);
          }
        })
        .catch((err: unknown) => {
          if (active) setMediaError(errorMessage(err));
        })
        .finally(() => {
          if (active) setMediaLoading(false);
        });
    } else if (activeMediaKind === 'audio') {
      setMediaLoading(true);
      const fetchAudioWithRetry = async (): Promise<Blob | null> => {
        const audioPath = `/api/meetings/${encodeURIComponent(activeMeetingId)}/audio`;
        const maxAttempts = 3;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (!active || audioController.signal.aborted) return null;
          try {
            const res = await apiFetch(audioPath, { signal: audioController.signal });
            return active ? await res.blob() : null;
          } catch (err: unknown) {
            if (!active || audioController.signal.aborted) return null;
            const status =
              typeof err === 'object' && err !== null && 'status' in err
                ? Number((err as { status?: unknown }).status)
                : null;
            const retryable = (status === 429 || status === 503) && attempt < maxAttempts - 1;
            if (!retryable) throw err;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 250 * (attempt + 1));
              audioController.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
          }
        }
        return null;
      };
      fetchAudioWithRetry()
        .then((blob) => {
          if (active && blob) {
            createdAudioUrl = URL.createObjectURL(blob);
            setMediaUrl(createdAudioUrl);
            setLoadedMeetingId(activeMeetingId);
          }
        })
        .catch((err: unknown) => {
          if (active) setMediaError(errorMessage(err));
        })
        .finally(() => {
          if (active) setMediaLoading(false);
        });
    }

    const activeEl = activeMediaKind === 'video' ? videoRef.current : audioRef.current;

    return () => {
      active = false;
      audioController.abort();
      localVideoPlayer?.stop();
      if (videoPlayerRef.current === localVideoPlayer) {
        videoPlayerRef.current = null;
      }
      if (createdAudioUrl) {
        URL.revokeObjectURL(createdAudioUrl);
      }
      const outgoing =
        activeEl ?? (activeMediaKind === 'video' ? videoRef.current : audioRef.current);
      if (outgoing) {
        try {
          if (typeof outgoing.pause === 'function') outgoing.pause();
        } catch {
          // Ignore teardown errors on unmounted media elements.
        }
        try {
          if (typeof outgoing.removeAttribute === 'function') outgoing.removeAttribute('src');
        } catch {
          // Ignore teardown errors on unmounted media elements.
        }
        try {
          if (typeof outgoing.load === 'function') outgoing.load();
        } catch {
          // Ignore teardown errors on unmounted media elements.
        }
      }
    };
  }, [activeMeetingId, activeMediaKind, mediaReloadNonce]);

  // When switching between two highlights in the SAME meeting (media metadata already ready), seek immediately.
  // For a brand-new meeting source (readyState === 0), defer seek + auto-play to onLoadedMetadata.
  useEffect(() => {
    if (!activeHighlightId || !activeMeetingId || !mediaUrl || loadedMeetingId !== activeMeetingId) return;
    const el: HTMLMediaElement | null =
      activeMediaKind === 'video' ? videoRef.current : activeMediaKind === 'audio' ? audioRef.current : null;
    if (!el) return;
    if (typeof el.readyState === 'number' && el.readyState < 1) return;
    try {
      el.currentTime = activeStartSeconds;
    } catch {
      return;
    }
    seekedHighlightIdRef.current = activeHighlightId;
    applyRate(rateRef.current, [el]);
    if (pendingAutoPlayRef.current) {
      pendingAutoPlayRef.current = false;
      try {
        void Promise.resolve(el.play()).catch(() => {
          if (mountedRef.current) setIsPlaying(false);
        });
      } catch {
        setIsPlaying(false);
      }
    }
  }, [activeHighlightId, activeMeetingId, activeStartSeconds, activeMediaKind, mediaUrl, loadedMeetingId]);

  // Apply playback rate changes to active media element.
  useEffect(() => {
    applyRate(rate, [videoRef.current, audioRef.current]);
  }, [rate, mediaUrl, activeMediaKind]);

  // Wire raw timeupdate bound evaluation + auto-advance + loadedmetadata/play/pause/ended/error listeners.
  useEffect(() => {
    const el: HTMLMediaElement | null =
      activeMediaKind === 'video' ? videoRef.current : activeMediaKind === 'audio' ? audioRef.current : null;
    if (!el || !mediaUrl) return;

    const advanceOrStop = () => {
      const nextIdx = resolveNextReelIndex(activeIndexRef.current, itemsRef.current.length, 'next');
      if (autoAdvanceRef.current && nextIdx !== null) {
        pendingAutoPlayRef.current = true;
        setSelectedHighlightId(itemsRef.current[nextIdx]?.highlightId ?? null);
      } else {
        pendingAutoPlayRef.current = false;
        setIsPlaying(false);
      }
    };

    let alignTimer: ReturnType<typeof setTimeout> | null = null;

    const onLoadedMetadata = () => {
      if (activeMediaKind === 'video') {
        videoPlayerRef.current?.mediaLoaded();
      }
      const clip = activeItemRef.current;
      if (clip) {
        const alignToClip = () => {
          const latest = activeItemRef.current;
          if (!latest) return;
          const pos = Number.isFinite(el.currentTime) ? el.currentTime : -1;
          let resolvedTime = pos;
          if (pos < latest.startSeconds - 0.5 || pos >= latest.clipEndSeconds) {
            try {
              el.currentTime = latest.startSeconds;
            } catch {
              // Ignore unready media elements.
            }
            resolvedTime = latest.startSeconds;
          }
          seekedHighlightIdRef.current = latest.highlightId;
          setCurrentTime(resolvedTime);
        };
        alignToClip();
        // Run after all synchronous loadedmetadata listeners (including video-ticket.ts restore) finish.
        if (activeMediaKind === 'video') {
          if (alignTimer !== null) clearTimeout(alignTimer);
          alignTimer = setTimeout(() => {
            alignTimer = null;
            alignToClip();
          }, 0);
        }
      }
      applyRate(rateRef.current, [el]);
      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        try {
          void Promise.resolve(el.play()).catch(() => {
            if (mountedRef.current) setIsPlaying(false);
          });
        } catch {
          setIsPlaying(false);
        }
      }
    };

    const onTimeUpdate = () => {
      const clip = activeItemRef.current;
      if (!clip || seekedHighlightIdRef.current !== clip.highlightId) return;
      const nowSeconds = Number.isFinite(el.currentTime) && el.currentTime >= 0 ? el.currentTime : 0;
      const bound = evaluateClipPlaybackBound(nowSeconds, {
        startSeconds: clip.startSeconds,
        endSeconds: clip.clipEndSeconds,
        loop: false,
      });
      if (bound.action === 'stop') {
        seekedHighlightIdRef.current = null;
        el.pause();
        try {
          el.currentTime = bound.targetSeconds;
        } catch {
          // Ignore unready media elements.
        }
        setCurrentTime(bound.targetSeconds);
        advanceOrStop();
        return;
      }
      setCurrentTime(nowSeconds);
    };

    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const onEnded = () => advanceOrStop();
    const onError = () => {
      if (activeMediaKind === 'video') {
        videoPlayerRef.current?.mediaError();
      } else {
        setMediaError(copy.mediaErrorDesc);
      }
      setIsPlaying(false);
    };

    el.addEventListener('loadedmetadata', onLoadedMetadata);
    el.addEventListener('timeupdate', onTimeUpdate);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);

    return () => {
      if (alignTimer !== null) {
        clearTimeout(alignTimer);
        alignTimer = null;
      }
      el.removeEventListener('loadedmetadata', onLoadedMetadata);
      el.removeEventListener('timeupdate', onTimeUpdate);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
    };
  }, [activeMediaKind, mediaUrl, copy.mediaErrorDesc]);

  const handleSelectIndex = useCallback((nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= itemsRef.current.length) return;
    const targetItem = itemsRef.current[nextIndex];
    if (!targetItem) return;
    if (
      activeItemRef.current &&
      targetItem.highlightId.trim().toLowerCase() === activeItemRef.current.highlightId.trim().toLowerCase()
    ) {
      return;
    }
    const shouldContinue = isPlayingRef.current && resolveReelMediaKind(targetItem) !== 'text';
    pendingAutoPlayRef.current = shouldContinue;
    setRequestedClipMissing(false);
    setSelectedHighlightId(targetItem.highlightId);
  }, []);

  const handleStep = useCallback(
    (direction: 'prev' | 'next') => {
      const next = resolveNextReelIndex(activeIndexRef.current, itemsRef.current.length, direction);
      if (next !== null) {
        handleSelectIndex(next);
      }
    },
    [handleSelectIndex],
  );

  const handleTogglePlay = useCallback(() => {
    const clip = activeItemRef.current;
    if (!clip) return;
    const kind = resolveReelMediaKind(clip);
    const el: HTMLMediaElement | null =
      kind === 'video' ? videoRef.current : kind === 'audio' ? audioRef.current : null;
    if (!el || !mediaUrl) return;
    if (!el.paused && !el.ended) {
      el.pause();
      return;
    }
    const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    if (el.ended || cur < clip.startSeconds || cur >= clip.clipEndSeconds - 0.05) {
      try {
        el.currentTime = clip.startSeconds;
      } catch {
        // Ignore unready media elements.
      }
      setCurrentTime(clip.startSeconds);
    }
    seekedHighlightIdRef.current = clip.highlightId;
    applyRate(rateRef.current, [el]);
    try {
      void Promise.resolve(el.play()).catch(() => {
        if (mountedRef.current) setIsPlaying(false);
      });
    } catch {
      setIsPlaying(false);
    }
  }, [mediaUrl]);

  const handleRateChange = useCallback((nextRate: PlaybackRate) => {
    setRate(nextRate);
    storeRate(nextRate);
  }, []);

  // Omit caller-specific `mine` filter from shared internal reel links; when sharing from a `mine=1` view,
  // scope directly to the active clip's source meeting so teammates always see that clip even if it is older
  // than the wider org/target scope's 30-item limit.
  const internalReelUrl = useMemo(() => {
    if (!activeItem) return '';
    const sharedSearch: MeetingReelSearch = search?.mine
      ? {
          meetingIds: activeItem.meetingId,
          clip: activeItem.highlightId,
        }
      : {
          ...search,
          mine: undefined,
          clip: activeItem.highlightId,
        };
    return buildInternalReelUrl({
      origin,
      orgSlug: slug,
      search: sharedSearch,
    });
  }, [origin, slug, search, activeItem]);

  useEffect(() => {
    setCopyStatus('idle');
  }, [internalReelUrl]);

  const handleCopyInternalLink = useCallback(() => {
    if (!internalReelUrl) return;
    const seq = ++copySeqRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyTranscriptQuote(internalReelUrl, clipboard);
      } catch {
        ok = false;
      }
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      if (ok) {
        setCopyStatus('copied');
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyStatus('idle');
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopyStatus('failed');
      }
    })();
  }, [internalReelUrl]);

  const activeCaption = useMemo(
    () => findReelCaptionLine(activeItem, currentTime),
    [activeItem, currentTime],
  );

  if (!activeItem) return null;

  const prevIdx = resolveNextReelIndex(safeIndex, items.length, 'prev');
  const nextIdx = resolveNextReelIndex(safeIndex, items.length, 'next');
  const progressPercent = computeClipProgressPercent(currentTime, {
    startSeconds: activeItem.startSeconds,
    endSeconds: Math.max(activeItem.clipEndSeconds, activeItem.startSeconds + 1),
  });
  const rangeLabel = formatReelTimeRange(activeItem.startSeconds, activeItem.clipEndSeconds);
  const clipParam = formatClipParam(activeItem.startSeconds, activeItem.clipEndSeconds);
  const dateLabel = formatSafeDate(activeItem.meetingStartedAt, f.date);
  const who = activeItem.mine
    ? copy.you
    : sanitizeClipText(activeItem.markedBy) !== ''
      ? sanitizeClipText(activeItem.markedBy)
      : copy.aMember;
  const cleanQuote = sanitizeClipText(activeItem.quote);
  const cleanSpeaker = sanitizeClipText(activeItem.speakerLabel);
  const canPlayMedia = activeMediaKind !== 'text' && mediaUrl !== null && !mediaLoading && mediaError === null;
  const copyLiveText =
    copyStatus === 'copied'
      ? copy.copiedLinkStatus
      : copyStatus === 'failed'
        ? copy.copyLinkFailed
        : '';

  return (
    <section
      aria-label={copy.playerRegionLabel}
      className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]"
      data-testid="highlight-reel-player"
    >
      <Card className="min-w-0">
        <CardHeader className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className="tabular-nums" data-testid="reel-clip-counter">
                {copy.clipCounter(safeIndex + 1, items.length)}
              </Badge>
              <Badge variant="outline">
                {activeMediaKind === 'video'
                  ? copy.mediaBadgeVideo
                  : activeMediaKind === 'audio'
                    ? copy.mediaBadgeAudio
                    : copy.mediaBadgeText}
              </Badge>
              <span className="font-mono text-xs text-muted-foreground tabular-nums" data-testid="reel-clip-range">
                {rangeLabel}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={handleCopyInternalLink}
                disabled={internalReelUrl === ''}
                data-testid="reel-copy-link"
              >
                {copyStatus === 'copied' ? copy.copiedLink : copy.copyLink}
              </Button>
              <span className="sr-only" role="status" aria-live="polite" data-testid="reel-copy-status">
                {copyLiveText}
              </span>
              <Link
                to="/$slug/meetings/$id"
                params={{ slug, id: activeItem.meetingId }}
                search={{
                  tab: 'transcript',
                  ...(clipParam ? { clip: clipParam } : {}),
                  hl: activeItem.highlightId,
                }}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                data-testid="reel-open-meeting"
              >
                {copy.openMeeting}
              </Link>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`lg:hidden ${PHONE_TARGET}`}
                aria-expanded={playlistOpen}
                aria-controls={playlistId}
                onClick={() => setPlaylistOpen((prev) => !prev)}
                data-testid="reel-playlist-toggle"
              >
                {copy.playlistToggle} ({items.length})
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <CardTitle role="heading" aria-level={2} className="text-lg font-semibold" data-testid="reel-meeting-title">
              {activeItem.meetingTitle}
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              {dateLabel !== null ? `${dateLabel} · ` : ''}
              {copy.markedBy(who)}
            </p>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {activeMediaKind === 'video' ? (
            <div className="relative overflow-hidden rounded-lg border border-border bg-muted" data-testid="reel-video-stage">
              <video
                key={activeItem.meetingId}
                ref={videoRef}
                src={mediaUrl ?? undefined}
                aria-label={activeItem.meetingTitle}
                playsInline
                preload="metadata"
                className="aspect-video w-full object-contain"
                data-testid="reel-video-el"
              />
              {mediaLoading && (
                <div
                  role="status"
                  aria-live="polite"
                  className="absolute inset-0 flex items-center justify-center bg-background/80 text-sm text-foreground"
                  data-testid="reel-media-loading"
                >
                  {copy.loadingMedia}
                </div>
              )}
              {mediaError !== null && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/90 p-3 text-xs text-foreground"
                  data-testid="reel-media-error"
                >
                  <span>{copy.mediaErrorDesc}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => setMediaReloadNonce((n) => n + 1)}
                    data-testid="reel-media-retry"
                  >
                    {copy.retryMedia}
                  </Button>
                </div>
              )}
            </div>
          ) : activeMediaKind === 'audio' ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4" data-testid="reel-audio-stage">
              <audio
                key={activeItem.meetingId}
                ref={audioRef}
                src={mediaUrl ?? undefined}
                preload="metadata"
                className="sr-only"
                data-testid="reel-audio-el"
              />
              {mediaLoading && (
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="reel-media-loading">
                  {copy.loadingMedia}
                </p>
              )}
              {mediaError !== null && (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive" data-testid="reel-media-error">
                  <span>{copy.mediaErrorDesc}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => setMediaReloadNonce((n) => n + 1)}
                    data-testid="reel-media-retry"
                  >
                    {copy.retryMedia}
                  </Button>
                </div>
              )}
              <blockquote className="space-y-1 text-sm leading-relaxed">
                {cleanSpeaker !== '' && <p className="text-xs font-semibold text-muted-foreground">{cleanSpeaker}</p>}
                <p>{cleanQuote || copy.noCaption}</p>
              </blockquote>
            </div>
          ) : (
            <div
              className="space-y-2 rounded-lg border border-dashed border-border bg-muted/30 p-4"
              data-testid="reel-text-fallback"
            >
              <p className="text-xs font-medium text-muted-foreground">{copy.expiredMediaTitle}</p>
              <p className="text-xs text-muted-foreground">{copy.expiredMediaDesc}</p>
              <blockquote className="pt-1 text-sm leading-relaxed">
                {cleanSpeaker !== '' && <p className="text-xs font-semibold text-foreground">{cleanSpeaker}</p>}
                <p>{cleanQuote || copy.noCaption}</p>
              </blockquote>
            </div>
          )}

          {/* Synced live caption strip */}
          <div
            className="rounded-md border border-border/80 bg-muted/40 px-3 py-2.5"
            aria-label={copy.captionsLabel}
            aria-live="polite"
            data-testid="reel-caption-strip"
          >
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {copy.captionsLabel}
            </p>
            {activeCaption ? (
              <p className="mt-1 text-sm leading-snug">
                {activeCaption.speakerLabel !== '' && (
                  <span className="font-semibold">{activeCaption.speakerLabel}: </span>
                )}
                <span>{activeCaption.text}</span>
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">{copy.noCaption}</p>
            )}
          </div>

          {/* Bounded clip progress bar */}
          <div className="space-y-1">
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuemin={activeItem.startSeconds}
              aria-valuemax={activeItem.clipEndSeconds}
              aria-valuenow={Math.min(activeItem.clipEndSeconds, Math.max(activeItem.startSeconds, Math.round(currentTime)))}
              aria-label={rangeLabel}
            >
              <div
                className="h-full bg-primary transition-all duration-150"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
              <span>{formatClipTimestamp(currentTime)}</span>
              <span>{formatClipTimestamp(activeItem.clipEndSeconds)}</span>
            </div>
          </div>

          {/* Transport, auto-advance, and speed controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={prevIdx === null}
                aria-label={copy.prevClip}
                onClick={() => handleStep('prev')}
                data-testid="reel-prev"
              >
                <PrevChapterIcon className="size-4" />
                <span>{copy.prevClip}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                disabled={!canPlayMedia}
                aria-label={isPlaying ? copy.pause : copy.play}
                onClick={handleTogglePlay}
                data-testid="reel-play-pause"
              >
                {isPlaying ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4" />}
                <span>{isPlaying ? copy.pause : copy.play}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={nextIdx === null}
                aria-label={copy.nextClip}
                onClick={() => handleStep('next')}
                data-testid="reel-next"
              >
                <span>{copy.nextClip}</span>
                <NextChapterIcon className="size-4" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant={autoAdvance ? 'secondary' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={autoAdvance}
                onClick={() => setAutoAdvance((prev) => !prev)}
                data-testid="reel-auto-advance"
              >
                {copy.autoAdvance}
              </Button>
            </div>

            <div
              role="group"
              aria-label={copy.speedLabel}
              className="flex flex-wrap items-center gap-1"
              data-testid="reel-speed-group"
            >
              <span className="text-xs text-muted-foreground" aria-hidden="true">
                {copy.speedLabel}
              </span>
              {PLAYBACK_RATES.map((r) => (
                <Button
                  key={r}
                  type="button"
                  size="sm"
                  variant={r === rate ? 'secondary' : 'outline'}
                  aria-pressed={r === rate}
                  className={PHONE_TARGET}
                  onClick={() => handleRateChange(r)}
                  data-testid={`reel-speed-${r}`}
                >
                  {rateLabel(r)}
                </Button>
              ))}
            </div>
          </div>

          {requestedClipMissing && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="reel-clip-missing-notice">
              {copy.clipNotFoundNotice}
            </p>
          )}

          {truncated && (
            <p className="text-xs text-muted-foreground" data-testid="reel-truncated-notice">
              {copy.truncatedNotice(items.length)}
            </p>
          )}
        </CardContent>
      </Card>

      {/* Playlist panel (always visible on lg+, toggleable drawer on mobile) */}
      <Card
        id={playlistId}
        className={playlistOpen ? 'block' : 'hidden lg:block'}
        data-testid="reel-playlist"
      >
        <CardHeader className="pb-2">
          <CardTitle role="heading" aria-level={2} className="text-sm font-medium">
            {copy.playlistTitle} ({items.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="max-h-[34rem] space-y-1.5 overflow-y-auto">
          <ol className="space-y-1.5">
            {items.map((item, idx) => {
              const isCurrent = idx === safeIndex;
              const itemKind = resolveReelMediaKind(item);
              const itemQuote = sanitizeClipText(item.quote);
              const itemRange = formatReelTimeRange(item.startSeconds, item.clipEndSeconds);
              return (
                <li key={item.highlightId}>
                  <button
                    type="button"
                    aria-current={isCurrent ? 'true' : undefined}
                    onClick={() => {
                      handleSelectIndex(idx);
                      setPlaylistOpen(false);
                    }}
                    className={`block w-full rounded-md border p-2.5 text-left transition-colors max-md:min-h-11 ${
                      isCurrent
                        ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                        : 'border-border/70 hover:bg-muted/50'
                    }`}
                    data-testid={`reel-playlist-item-${idx}`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="font-mono tabular-nums">
                        #{idx + 1} · {itemRange}
                      </span>
                      <Badge variant="outline" className="text-[10px]">
                        {itemKind === 'video'
                          ? copy.mediaBadgeVideo
                          : itemKind === 'audio'
                            ? copy.mediaBadgeAudio
                            : copy.mediaBadgeText}
                      </Badge>
                    </div>
                    <p className="mt-1 truncate text-xs font-medium text-foreground">{item.meetingTitle}</p>
                    {itemQuote !== '' && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{itemQuote}</p>
                    )}
                  </button>
                </li>
              );
            })}
          </ol>
        </CardContent>
      </Card>
    </section>
  );
}
