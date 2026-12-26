// SPDX-License-Identifier: AGPL-3.0-only
// Compact mobile audio mini-player card: Play/Pause, -15s/+15s skip, 1x/1.25x/1.5x/2x speed cycle, tap scrubber, Follow toggle, and safe error states (issue #4889, Slice 3g).

import { useEffect, useRef } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import {
  AUDIO_SKIP_SECONDS,
  DEFAULT_PLAYBACK_RATE,
  formatPlaybackRateLabel,
  MEETING_PLAYBACK_RATES,
  type MeetingAudioErrorReason,
  type MeetingAudioSnapshot,
  type MeetingAudioStatus,
  type MeetingPlaybackRate,
} from '../../platform/audio-player.ts';
import { t } from '../../runtime.ts';
import { Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  audioErrorMessageKey,
  computeAudioProgressRatio,
  formatPlaybackClock,
  seekSecondsFromAccessibilityAction,
  seekSecondsFromTrackTap,
} from './model.ts';
import { formatMobileClipRangeLabel, type ActiveMobileAudioClip } from './clips.ts';
import { scopeAudioSnapshotForMeeting } from './playback-sync.ts';

const SEEK_TRACK_ACCESSIBILITY_ACTIONS: ReadonlyArray<{ readonly name: 'increment' | 'decrement' }> = [
  { name: 'increment' },
  { name: 'decrement' },
];

const PERMANENT_AUDIO_ERROR_REASONS: ReadonlySet<string> = new Set<MeetingAudioErrorReason>([
  'audio-expired',
  'meeting-not-found',
  'module-disabled',
  'unavailable',
  'auth',
]);

const RETRYABLE_AUDIO_ERROR_REASONS: ReadonlySet<string> = new Set<MeetingAudioErrorReason>([
  'offline',
  'rate-limited',
  'kernel-step-up',
  'playback-error',
]);

export interface AudioMiniPlayerMetrics {
  readonly effectiveDuration: number;
  readonly clampedCurrent: number;
  readonly currentLabel: string;
  readonly durationLabel: string;
  readonly progressRatio: number;
  readonly progressPercent: `${number}%`;
  readonly rate: MeetingPlaybackRate;
  readonly rateLabel: string;
  readonly accessibilityValueMin: 0;
  readonly accessibilityValueMax: number;
  readonly accessibilityValueNow: number;
}

export type AudioMiniPlayerErrorMessageKey =
  | ReturnType<typeof audioErrorMessageKey>
  | 'meetings.detail.error.rateLimitedWait';

export interface AudioMiniPlayerErrorState {
  readonly hasError: boolean;
  readonly isPermanentError: boolean;
  readonly isRetryableError: boolean;
  readonly isUnknownError: boolean;
  readonly retryAfterSeconds: number | null;
  readonly messageKey: AudioMiniPlayerErrorMessageKey | null;
}

export function normalizeAudioMeetingId(meetingId: string | null | undefined): string | null {
  if (typeof meetingId !== 'string') return null;
  const trimmed = meetingId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function scopeMiniPlayerSnapshot(
  snapshot: MeetingAudioSnapshot,
  rawMeetingId?: string,
): MeetingAudioSnapshot {
  const meetingId = normalizeAudioMeetingId(rawMeetingId);
  if (!meetingId) {
    return snapshot;
  }
  const snapshotMeetingId = normalizeAudioMeetingId(snapshot.meetingId);
  if (snapshotMeetingId && snapshotMeetingId.toLowerCase() === meetingId.toLowerCase()) {
    return snapshot;
  }
  return scopeAudioSnapshotForMeeting(snapshot, meetingId);
}

export function sanitizeAudioNonNegativeSeconds(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function sanitizePlaybackRate(rate: number | null | undefined): MeetingPlaybackRate {
  if (typeof rate === 'number' && Number.isFinite(rate)) {
    for (const allowed of MEETING_PLAYBACK_RATES) {
      if (allowed === rate) return allowed;
    }
  }
  return DEFAULT_PLAYBACK_RATE;
}

export function computeAudioMiniPlayerMetrics(
  snapshot: Pick<MeetingAudioSnapshot, 'currentSeconds' | 'durationSeconds' | 'rate'>,
  durationHintSeconds: number | null,
): AudioMiniPlayerMetrics {
  const snapshotDuration = sanitizeAudioNonNegativeSeconds(snapshot.durationSeconds);
  const hintDuration = sanitizeAudioNonNegativeSeconds(durationHintSeconds);
  const effectiveDuration = snapshotDuration > 0 ? snapshotDuration : hintDuration;

  const rawCurrent = sanitizeAudioNonNegativeSeconds(snapshot.currentSeconds);
  const clampedCurrent = effectiveDuration > 0 ? Math.min(rawCurrent, effectiveDuration) : rawCurrent;

  const currentLabel = formatPlaybackClock(clampedCurrent);
  const durationLabel = effectiveDuration > 0 ? formatPlaybackClock(effectiveDuration) : '--:--';

  const rawProgressRatio = computeAudioProgressRatio(clampedCurrent, effectiveDuration);
  const progressRatio = Number.isFinite(rawProgressRatio)
    ? Math.min(1, Math.max(0, rawProgressRatio))
    : 0;
  const progressPercentValue = Math.min(100, Math.max(0, Math.round(progressRatio * 100)));
  const progressPercent = `${progressPercentValue}%` as `${number}%`;

  const rate = sanitizePlaybackRate(snapshot.rate);
  const rateLabel = formatPlaybackRateLabel(rate);

  const rawMax = effectiveDuration > 0 ? Math.round(effectiveDuration) : 0;
  const accessibilityValueMax = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 0;
  const rawNow = Math.round(clampedCurrent);
  const accessibilityValueNow =
    accessibilityValueMax > 0 && Number.isFinite(rawNow)
      ? Math.min(accessibilityValueMax, Math.max(0, rawNow))
      : 0;

  return {
    effectiveDuration,
    clampedCurrent,
    currentLabel,
    durationLabel,
    progressRatio,
    progressPercent,
    rate,
    rateLabel,
    accessibilityValueMin: 0,
    accessibilityValueMax,
    accessibilityValueNow,
  };
}

export function normalizeRetryAfterSeconds(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.ceil(value);
}

export function classifyAudioMiniPlayerError(
  status: MeetingAudioStatus | string,
  errorReason: MeetingAudioErrorReason | string | null | undefined,
  retryAfterSeconds: number | null | undefined,
): AudioMiniPlayerErrorState {
  if (status !== 'error') {
    return {
      hasError: false,
      isPermanentError: false,
      isRetryableError: false,
      isUnknownError: false,
      retryAfterSeconds: null,
      messageKey: null,
    };
  }

  if (typeof errorReason === 'string' && PERMANENT_AUDIO_ERROR_REASONS.has(errorReason)) {
    const knownReason = errorReason as MeetingAudioErrorReason;
    return {
      hasError: true,
      isPermanentError: true,
      isRetryableError: false,
      isUnknownError: false,
      retryAfterSeconds: null,
      messageKey: audioErrorMessageKey(knownReason),
    };
  }

  if (typeof errorReason === 'string' && RETRYABLE_AUDIO_ERROR_REASONS.has(errorReason)) {
    const knownReason = errorReason as MeetingAudioErrorReason;
    const normalizedRetryAfter =
      knownReason === 'rate-limited' ? normalizeRetryAfterSeconds(retryAfterSeconds) : null;
    const messageKey: AudioMiniPlayerErrorMessageKey =
      knownReason === 'rate-limited' && normalizedRetryAfter !== null
        ? 'meetings.detail.error.rateLimitedWait'
        : audioErrorMessageKey(knownReason);
    return {
      hasError: true,
      isPermanentError: false,
      isRetryableError: true,
      isUnknownError: false,
      retryAfterSeconds: normalizedRetryAfter,
      messageKey,
    };
  }

  return {
    hasError: true,
    isPermanentError: false,
    isRetryableError: true,
    isUnknownError: true,
    retryAfterSeconds: null,
    messageKey: audioErrorMessageKey('playback-error'),
  };
}

export function sanitizeTrackWidth(width: number | null | undefined): number {
  return typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : 0;
}

export function resolveTrackTapSeekSeconds(input: {
  readonly locationX: number | null | undefined;
  readonly trackWidth: number | null | undefined;
  readonly effectiveDuration: number;
  readonly controlsDisabled: boolean;
}): number | null {
  if (input.controlsDisabled) return null;
  if (!Number.isFinite(input.effectiveDuration) || input.effectiveDuration <= 0) return null;
  if (typeof input.locationX !== 'number' || !Number.isFinite(input.locationX)) return null;
  const safeTrackWidth = sanitizeTrackWidth(input.trackWidth);
  if (safeTrackWidth <= 0) return null;
  return seekSecondsFromTrackTap(input.locationX, safeTrackWidth, input.effectiveDuration);
}

export function canTriggerAudioRetry(isLoading: boolean, isRetryableError: boolean): boolean {
  return !isLoading && isRetryableError;
}

export interface AudioMiniPlayerCardProps {
  snapshot: MeetingAudioSnapshot;
  meetingId?: string;
  durationHintSeconds: number | null;
  hasTranscript: boolean;
  autoFollow: boolean;
  isOffline: boolean;
  onTogglePlayPause: () => void;
  onSkipBackward: () => void;
  onSkipForward: () => void;
  onSeekTo: (seconds: number) => void;
  onCycleRate: () => void;
  onToggleAutoFollow: () => void;
  onRetry: () => void;
  activeClip?: ActiveMobileAudioClip | null;
  onToggleClipLoop?: () => void;
  onClearClip?: () => void;
}

export function AudioMiniPlayerCard(props: AudioMiniPlayerCardProps) {
  const {
    snapshot,
    meetingId,
    durationHintSeconds,
    hasTranscript,
    autoFollow,
    isOffline,
    onTogglePlayPause,
    onSkipBackward,
    onSkipForward,
    onSeekTo,
    onCycleRate,
    onToggleAutoFollow,
    onRetry,
    activeClip = null,
    onToggleClipLoop,
    onClearClip,
  } = props;
  const palette = usePalette();
  const trackWidthRef = useRef(0);

  useEffect(() => {
    if (isOffline) {
      trackWidthRef.current = 0;
    }
  }, [isOffline]);

  useEffect(() => {
    return () => {
      trackWidthRef.current = 0;
    };
  }, []);

  if (isOffline) {
    return (
      <View
        accessibilityLabel={t('meetings.detail.audio.regionA11y')}
        style={{
          borderTopWidth: 1,
          borderColor: palette.border,
          backgroundColor: palette.surface,
          paddingHorizontal: 14,
          paddingVertical: 10,
        }}
      >
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.audio.offline')}</Body>
          </Banner>
        </View>
      </View>
    );
  }

  const effectiveSnapshot = scopeMiniPlayerSnapshot(snapshot, meetingId);
  const normalizedCurrentMeeting = normalizeAudioMeetingId(meetingId);
  const normalizedClipMeeting = normalizeAudioMeetingId(activeClip?.meetingId);
  const scopedActiveClip =
    activeClip &&
    (!normalizedCurrentMeeting ||
      (normalizedClipMeeting !== null &&
        normalizedClipMeeting.toLowerCase() === normalizedCurrentMeeting.toLowerCase())) &&
    Number.isFinite(activeClip.startSeconds) &&
    Number.isFinite(activeClip.endSeconds) &&
    activeClip.endSeconds > activeClip.startSeconds
      ? activeClip
      : null;
  const metrics = computeAudioMiniPlayerMetrics(effectiveSnapshot, durationHintSeconds);
  const {
    effectiveDuration,
    clampedCurrent,
    currentLabel,
    durationLabel,
    progressPercent,
    rateLabel,
    accessibilityValueMin,
    accessibilityValueMax,
    accessibilityValueNow,
  } = metrics;

  const isPlaying = effectiveSnapshot.status === 'playing';
  const isLoading = effectiveSnapshot.status === 'loading';
  const isBusy = isLoading || (isPlaying && Boolean(effectiveSnapshot.isBuffering));
  const errorState = classifyAudioMiniPlayerError(
    effectiveSnapshot.status,
    effectiveSnapshot.errorReason,
    effectiveSnapshot.retryAfterSeconds,
  );
  const controlsDisabled = isLoading || errorState.isPermanentError || errorState.isUnknownError;
  const retryDisabled = !canTriggerAudioRetry(isLoading, errorState.isRetryableError);
  const seekDisabled = effectiveDuration <= 0 || controlsDisabled;

  const errorMessage =
    errorState.messageKey === null
      ? null
      : errorState.messageKey === 'meetings.detail.error.rateLimitedWait' &&
          errorState.retryAfterSeconds !== null
        ? t('meetings.detail.error.rateLimitedWait', {
            seconds: String(errorState.retryAfterSeconds),
          })
        : t(errorState.messageKey);

  return (
    <View
      accessibilityLabel={t('meetings.detail.audio.regionA11y')}
      style={{
        borderTopWidth: 1,
        borderColor: palette.border,
        backgroundColor: palette.surface,
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 4,
      }}
    >
      {errorMessage ? (
        <View style={{ gap: 6 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">{errorMessage}</Body>
            </Banner>
          </View>
          {errorState.isRetryableError ? (
            <SecondaryButton
              label={t('meetings.detail.audio.retry')}
              disabled={retryDisabled}
              onPress={() => {
                if (retryDisabled) return;
                onRetry();
              }}
            />
          ) : null}
        </View>
      ) : null}

      {scopedActiveClip ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.row,
            {
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.primary,
              backgroundColor: palette.badgeBg,
              gap: 8,
            },
          ]}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: '700',
              fontVariant: ['tabular-nums'],
              color: palette.badgeText,
              flex: 1,
            }}
          >
            {effectiveSnapshot.status === 'playing'
              ? t('meetings.detail.audio.clipActiveLabel', {
                  range: formatMobileClipRangeLabel(scopedActiveClip),
                })
              : t('meetings.detail.audio.clipPausedLabel', {
                  range: formatMobileClipRangeLabel(scopedActiveClip),
                })}
          </Text>
          <View style={[styles.actionsRow, { gap: 6, alignItems: 'center' }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                scopedActiveClip.loop
                  ? t('meetings.detail.audio.clipLoopOnA11y')
                  : t('meetings.detail.audio.clipLoopOffA11y')
              }
              accessibilityState={{ selected: scopedActiveClip.loop, disabled: controlsDisabled }}
              disabled={controlsDisabled}
              onPress={() => {
                if (controlsDisabled) return;
                onToggleClipLoop?.();
              }}
              style={{
                minHeight: 48,
                minWidth: 48,
                paddingHorizontal: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: scopedActiveClip.loop ? palette.primary : palette.border,
                backgroundColor: scopedActiveClip.loop ? palette.primary : palette.background,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: controlsDisabled ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '700',
                  color: scopedActiveClip.loop ? palette.primaryText : palette.text,
                }}
              >
                {t('meetings.detail.audio.clipLoop')}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('meetings.detail.audio.clipClearA11y')}
              onPress={() => onClearClip?.()}
              style={{
                minHeight: 48,
                minWidth: 48,
                paddingHorizontal: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.background,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Text style={{ fontSize: 13, fontWeight: '600', color: palette.text }}>
                {t('meetings.detail.audio.clipClear')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={[styles.row, { gap: 6 }]}>
        <View style={[styles.actionsRow, { gap: 6, alignItems: 'center' }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              isLoading
                ? t('meetings.detail.audio.loading')
                : isPlaying
                  ? t('meetings.detail.audio.pause')
                  : t('meetings.detail.audio.play')
            }
            accessibilityState={{ disabled: controlsDisabled, busy: isBusy, selected: isPlaying }}
            disabled={controlsDisabled}
            onPress={() => {
              if (controlsDisabled) return;
              onTogglePlayPause();
            }}
            style={{
              minHeight: 48,
              minWidth: 48,
              paddingHorizontal: 12,
              borderRadius: 10,
              backgroundColor: palette.primary,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            {isBusy ? (
              <ActivityIndicator color={palette.primaryText} />
            ) : (
              <Text style={{ fontSize: 15, fontWeight: '700', color: palette.primaryText }}>
                {isPlaying ? t('meetings.detail.audio.pause') : t('meetings.detail.audio.play')}
              </Text>
            )}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('meetings.detail.audio.rewind15A11y')}
            accessibilityState={{ disabled: controlsDisabled }}
            disabled={controlsDisabled}
            onPress={() => {
              if (controlsDisabled) return;
              onSkipBackward();
            }}
            style={{
              minHeight: 48,
              minWidth: 48,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
              {t('meetings.detail.audio.rewind15')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('meetings.detail.audio.forward15A11y')}
            accessibilityState={{ disabled: controlsDisabled }}
            disabled={controlsDisabled}
            onPress={() => {
              if (controlsDisabled) return;
              onSkipForward();
            }}
            style={{
              minHeight: 48,
              minWidth: 48,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
              {t('meetings.detail.audio.forward15')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('meetings.detail.audio.speedA11y', { rate: rateLabel })}
            accessibilityState={{ disabled: controlsDisabled }}
            disabled={controlsDisabled}
            onPress={() => {
              if (controlsDisabled) return;
              onCycleRate();
            }}
            style={{
              minHeight: 48,
              minWidth: 48,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text
              style={{
                fontSize: 14,
                fontWeight: '700',
                fontVariant: ['tabular-nums'],
                color: palette.text,
              }}
            >
              {rateLabel}
            </Text>
          </Pressable>

          {hasTranscript ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                autoFollow
                  ? t('meetings.detail.audio.followOnA11y')
                  : t('meetings.detail.audio.followOffA11y')
              }
              accessibilityState={{ selected: autoFollow, disabled: controlsDisabled }}
              disabled={controlsDisabled}
              onPress={() => {
                if (controlsDisabled) return;
                onToggleAutoFollow();
              }}
              style={{
                minHeight: 48,
                minWidth: 48,
                paddingHorizontal: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: autoFollow ? palette.primary : palette.border,
                backgroundColor: autoFollow ? palette.badgeBg : palette.background,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: controlsDisabled ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: autoFollow ? palette.badgeText : palette.text,
                }}
              >
                {t('meetings.detail.audio.follow')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Pressable
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={t('meetings.detail.audio.seekTrackA11y', {
            current: currentLabel,
            duration: durationLabel,
          })}
          accessibilityValue={{
            min: accessibilityValueMin,
            max: accessibilityValueMax,
            now: accessibilityValueNow,
            text: `${currentLabel} / ${durationLabel}`,
          }}
          accessibilityState={{ disabled: seekDisabled }}
          accessibilityActions={seekDisabled ? undefined : SEEK_TRACK_ACCESSIBILITY_ACTIONS}
          disabled={seekDisabled}
          onAccessibilityAction={(event) => {
            if (effectiveDuration <= 0 || controlsDisabled) return;
            const target = seekSecondsFromAccessibilityAction(
              event.nativeEvent.actionName,
              clampedCurrent,
              effectiveDuration,
              AUDIO_SKIP_SECONDS,
            );
            if (target !== null) {
              onSeekTo(target);
            }
          }}
          onLayout={(event) => {
            trackWidthRef.current = sanitizeTrackWidth(event.nativeEvent.layout.width);
          }}
          onPress={(event) => {
            if (effectiveDuration <= 0 || controlsDisabled) return;
            const locationX = event.nativeEvent.locationX;
            if (typeof locationX !== 'number' || !Number.isFinite(locationX)) return;
            const target = resolveTrackTapSeekSeconds({
              locationX,
              trackWidth: trackWidthRef.current,
              effectiveDuration,
              controlsDisabled,
            });
            if (target !== null) {
              onSeekTo(target);
            }
          }}
          style={{
            flex: 1,
            minHeight: 48,
            justifyContent: 'center',
            opacity: seekDisabled ? 0.55 : 1,
          }}
        >
          <View
            style={{
              height: 6,
              borderRadius: 3,
              backgroundColor: palette.border,
              overflow: 'hidden',
            }}
          >
            <View
              style={{
                width: progressPercent,
                height: 6,
                backgroundColor: palette.primary,
              }}
            />
          </View>
        </Pressable>

        <Text
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={{
            fontSize: 13,
            fontWeight: '600',
            fontVariant: ['tabular-nums'],
            color: palette.muted,
          }}
        >
          {`${currentLabel} / ${durationLabel}`}
        </Text>
      </View>
    </View>
  );
}
