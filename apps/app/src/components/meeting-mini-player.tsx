// SPDX-License-Identifier: AGPL-3.0-only
// Sticky synced mini-player for Meeting Detail (#9221): transports, 10s step seek, accessible range scrub, speed selector, and Follow Transcript toggle.
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import type { PlaybackRate } from '../lib/playback.ts';
import { FollowTranscriptIcon, Forward10Icon, PauseIcon, PlayIcon, Rewind10Icon } from './meeting-ux-icons.tsx';
import { PlaybackSpeed } from './playback-speed.tsx';
import { clock } from './meeting-transcript.tsx';
import '../styles/meetings-detail-ux.css';

export const SEEK_STEP_SECONDS = 10;
export const TIME_UPDATE_THROTTLE_MS = 250;

/** Clamps a target seek timestamp safely to `[0, duration]` when duration is known and positive. */
export function clampSeekSeconds(targetSeconds: number, durationSeconds?: number | null): number {
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) return 0;
  if (durationSeconds !== undefined && durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    return Math.min(targetSeconds, durationSeconds);
  }
  return targetSeconds;
}

/** Computes `[0, 100]` progress percentage for the mini-player scrub bar CSS fill. */
export function sliderProgressPercent(currentSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  if (!Number.isFinite(currentSeconds) || currentSeconds <= 0) return 0;
  return Math.min(100, Math.max(0, (currentSeconds / durationSeconds) * 100));
}

/** Formats playback seconds cleanly using `m:ss` / `h:mm:ss`, falling back for missing values. */
export function formatMiniPlayerTime(seconds: number | null | undefined, fallback = '0:00'): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return fallback;
  }
  return clock(seconds);
}

export interface TimeUpdateThrottler {
  push: (seconds: number) => void;
  flush: (seconds: number) => void;
  cancel: () => void;
}

/**
 * Throttles high-frequency `timeupdate` emissions to `intervalMs` (~4Hz default) while letting
 * discrete events (`seeked`, `play`, `pause`) flush immediately.
 */
export function createTimeUpdateThrottler(
  onEmit: (seconds: number) => void,
  intervalMs = TIME_UPDATE_THROTTLE_MS,
): TimeUpdateThrottler {
  let lastEmitAt = -Infinity;
  let pendingSeconds: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const emitNow = (seconds: number) => {
    clearTimer();
    pendingSeconds = null;
    lastEmitAt = Date.now();
    onEmit(seconds);
  };

  return {
    push(seconds: number) {
      if (!Number.isFinite(seconds) || seconds < 0) return;
      const now = Date.now();
      const elapsed = now - lastEmitAt;
      if (elapsed >= intervalMs) {
        emitNow(seconds);
        return;
      }
      pendingSeconds = seconds;
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          if (pendingSeconds !== null) {
            emitNow(pendingSeconds);
          }
        }, Math.max(0, intervalMs - elapsed));
      }
    },
    flush(seconds: number) {
      if (!Number.isFinite(seconds) || seconds < 0) return;
      emitNow(seconds);
    },
    cancel() {
      clearTimer();
      pendingSeconds = null;
    },
  };
}

export interface MeetingMiniPlayerProps {
  audioRef: RefObject<HTMLAudioElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  containerRef?: RefObject<HTMLElement | null>;
  hasAudioSource: boolean;
  hasVideoSource: boolean;
  isMediaLoading?: boolean;
  currentTimeSeconds: number | null;
  autoFollow: boolean;
  isPlaying: boolean;
  rate: PlaybackRate;
  stickyClassName?: string;
  onTimeChange: (seconds: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSeekSeconds: (seconds: number) => void;
  onAutoFollowChange: (follow: boolean) => void;
  onRateChange: (rate: PlaybackRate) => void;
}

export function MeetingMiniPlayer({
  audioRef,
  videoRef,
  containerRef,
  hasAudioSource,
  hasVideoSource,
  isMediaLoading = false,
  currentTimeSeconds,
  autoFollow,
  isPlaying,
  rate,
  stickyClassName,
  onTimeChange,
  onPlayingChange,
  onSeekSeconds,
  onAutoFollowChange,
  onRateChange,
}: MeetingMiniPlayerProps) {
  const t = useTranslations('meetings.detail.miniPlayer');
  const [durationSeconds, setDurationSeconds] = useState<number>(0);
  const activeElementRef = useRef<HTMLMediaElement | null>(null);
  const onTimeChangeRef = useRef(onTimeChange);
  onTimeChangeRef.current = onTimeChange;
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  useEffect(() => {
    if (!hasAudioSource && !hasVideoSource) {
      setDurationSeconds(0);
      activeElementRef.current = null;
      return;
    }

    const audioEl = audioRef.current;
    const videoEl = videoRef.current;
    const elements = [audioEl, videoEl].filter((el): el is HTMLMediaElement => el !== null);
    if (elements.length === 0) return;

    const throttler = createTimeUpdateThrottler((seconds) => {
      onTimeChangeRef.current(seconds);
    }, TIME_UPDATE_THROTTLE_MS);

    const pickDriver = (preferred?: HTMLMediaElement | null): HTMLMediaElement | undefined => {
      const playing = elements.find((el) => el.paused === false);
      if (playing) return playing;
      if (activeElementRef.current && elements.includes(activeElementRef.current)) {
        return activeElementRef.current;
      }
      return preferred ?? audioEl ?? videoEl ?? undefined;
    };

    const syncDuration = (el: HTMLMediaElement | undefined) => {
      if (!el) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setDurationSeconds(el.duration);
      }
    };

    const handlePlay = (el: HTMLMediaElement) => {
      activeElementRef.current = el;
      syncDuration(el);
      onPlayingChangeRef.current(true);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        throttler.flush(el.currentTime);
      }
    };

    const handlePauseOrEnded = (el: HTMLMediaElement) => {
      const anyPlaying = elements.some((item) => item.paused === false && item.ended !== true);
      onPlayingChangeRef.current(anyPlaying);
      const driver = pickDriver(el);
      if (driver && Number.isFinite(driver.currentTime) && driver.currentTime >= 0) {
        throttler.flush(driver.currentTime);
      }
    };

    const handleTimeUpdate = (el: HTMLMediaElement) => {
      if (pickDriver(el) !== el) return;
      syncDuration(el);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        throttler.push(el.currentTime);
      }
    };

    const handleSeeked = (el: HTMLMediaElement) => {
      if (pickDriver(el) !== el) return;
      syncDuration(el);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        throttler.flush(el.currentTime);
      }
    };

    const handleMetadata = (el: HTMLMediaElement) => {
      if (pickDriver(el) !== el) return;
      syncDuration(el);
      if (Number.isFinite(el.currentTime) && el.currentTime > 0) {
        throttler.flush(el.currentTime);
      }
    };

    const cleanups = elements.map((el) => {
      const onPlay = () => handlePlay(el);
      const onPause = () => handlePauseOrEnded(el);
      const onEnded = () => handlePauseOrEnded(el);
      const onTimeUpdate = () => handleTimeUpdate(el);
      const onSeeked = () => handleSeeked(el);
      const onLoadedMetadata = () => handleMetadata(el);
      const onDurationChange = () => handleMetadata(el);

      el.addEventListener('play', onPlay);
      el.addEventListener('pause', onPause);
      el.addEventListener('ended', onEnded);
      el.addEventListener('timeupdate', onTimeUpdate);
      el.addEventListener('seeked', onSeeked);
      el.addEventListener('loadedmetadata', onLoadedMetadata);
      el.addEventListener('durationchange', onDurationChange);

      handleMetadata(el);

      return () => {
        el.removeEventListener('play', onPlay);
        el.removeEventListener('pause', onPause);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('timeupdate', onTimeUpdate);
        el.removeEventListener('seeked', onSeeked);
        el.removeEventListener('loadedmetadata', onLoadedMetadata);
        el.removeEventListener('durationchange', onDurationChange);
      };
    });

    return () => {
      throttler.cancel();
      for (const cleanup of cleanups) cleanup();
    };
  }, [audioRef, videoRef, hasAudioSource, hasVideoSource]);

  if (!hasAudioSource && !hasVideoSource) {
    if (!isMediaLoading) return null;
    return (
      <section
        ref={containerRef}
        aria-label={t('regionLabel')}
        aria-busy="true"
        className={cn(
          'sticky top-14 z-20 rounded-xl border border-border bg-card p-3 shadow-sm',
          stickyClassName,
        )}
        data-testid="meeting-mini-player-loading"
      >
        <div className="space-y-2.5">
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
      </section>
    );
  }

  const displayCurrent = clampSeekSeconds(currentTimeSeconds ?? 0, durationSeconds > 0 ? durationSeconds : undefined);
  const hasDuration = Number.isFinite(durationSeconds) && durationSeconds > 0;
  const progress = sliderProgressPercent(displayCurrent, durationSeconds);
  const formattedCurrent = formatMiniPlayerTime(displayCurrent, '0:00');
  const formattedDuration = hasDuration ? formatMiniPlayerTime(durationSeconds, t('durationUnknown')) : t('durationUnknown');

  const togglePlayback = () => {
    const elements = [audioRef.current, videoRef.current].filter((el): el is HTMLMediaElement => el !== null);
    const playing = elements.find((el) => el.paused === false);
    if (playing) {
      playing.pause();
      return;
    }
    const preferred =
      (activeElementRef.current && elements.includes(activeElementRef.current) ? activeElementRef.current : null) ??
      audioRef.current ??
      videoRef.current;
    if (!preferred) return;
    activeElementRef.current = preferred;
    void Promise.resolve(preferred.play?.()).catch(() => undefined);
  };

  const stepBy = (delta: number) => {
    const active = activeElementRef.current ?? audioRef.current ?? videoRef.current;
    const base =
      currentTimeSeconds !== null
        ? currentTimeSeconds
        : active && Number.isFinite(active.currentTime)
          ? active.currentTime
          : 0;
    const next = clampSeekSeconds(base + delta, hasDuration ? durationSeconds : undefined);
    onSeekSeconds(next);
  };

  const sliderStyle = { '--slider-progress': `${progress}%` } as CSSProperties;

  return (
    <section
      ref={containerRef}
      aria-label={t('regionLabel')}
      className={cn(
        'sticky top-14 z-20 rounded-xl border border-border bg-card p-3 shadow-sm',
        stickyClassName,
      )}
      data-testid="meeting-mini-player"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            className="min-w-9 max-md:min-h-11 max-md:min-w-11"
            aria-label={isPlaying ? t('pause') : t('play')}
            aria-pressed={isPlaying}
            onClick={togglePlayback}
            data-testid="mini-player-play-toggle"
          >
            {isPlaying ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4" />}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-label={t('rewind10Label')}
            onClick={() => stepBy(-SEEK_STEP_SECONDS)}
            data-testid="mini-player-rewind"
          >
            <Rewind10Icon className="size-3.5" />
            <span>{t('rewind10')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-label={t('forward10Label')}
            onClick={() => stepBy(SEEK_STEP_SECONDS)}
            data-testid="mini-player-forward"
          >
            <Forward10Icon className="size-3.5" />
            <span>{t('forward10')}</span>
          </Button>
          <span
            className="ml-auto font-mono text-xs text-muted-foreground tabular-nums"
            data-testid="mini-player-time"
          >
            {formattedCurrent} / {formattedDuration}
          </span>
        </div>

        <input
          type="range"
          min={0}
          max={hasDuration ? durationSeconds : 0}
          step={0.1}
          value={displayCurrent}
          disabled={!hasDuration}
          aria-label={t('seekLabel')}
          aria-valuetext={t('seekValueText', { current: formattedCurrent, duration: formattedDuration })}
          style={sliderStyle}
          className="meetings-mini-player-slider"
          onChange={(e) => {
            const next = clampSeekSeconds(Number(e.target.value), hasDuration ? durationSeconds : undefined);
            onSeekSeconds(next);
          }}
          data-testid="mini-player-seek"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <PlaybackSpeed rate={rate} onChange={onRateChange} />
          <Button
            type="button"
            size="sm"
            variant={autoFollow ? 'secondary' : 'outline'}
            aria-pressed={autoFollow}
            aria-label={autoFollow ? t('followTranscriptOn') : t('followTranscriptOff')}
            className="max-md:min-h-11"
            onClick={() => onAutoFollowChange(!autoFollow)}
            data-testid="mini-player-follow-toggle"
          >
            <FollowTranscriptIcon className="size-3.5" />
            <span>{t('followTranscript')}</span>
          </Button>
        </div>
      </div>
    </section>
  );
}
