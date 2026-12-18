// SPDX-License-Identifier: AGPL-3.0-only
// Compact mobile audio mini-player card: Play/Pause, -15s/+15s skip, 1x/1.25x/1.5x/2x speed cycle, tap scrubber, Follow toggle, and safe error states (issue #4889, Slice 3g).

import { useRef } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import {
  AUDIO_SKIP_SECONDS,
  formatPlaybackRateLabel,
  type MeetingAudioSnapshot,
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
import { scopeAudioSnapshotForMeeting } from './playback-sync.ts';

const SEEK_TRACK_ACCESSIBILITY_ACTIONS: ReadonlyArray<{ readonly name: 'increment' | 'decrement' }> = [
  { name: 'increment' },
  { name: 'decrement' },
];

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
  } = props;
  const palette = usePalette();
  const trackWidthRef = useRef(0);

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
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.audio.offline')}</Body>
        </Banner>
      </View>
    );
  }

  const effectiveSnapshot =
    typeof meetingId === 'string' && meetingId.length > 0
      ? scopeAudioSnapshotForMeeting(snapshot, meetingId)
      : snapshot;

  const hintDuration =
    typeof durationHintSeconds === 'number' && Number.isFinite(durationHintSeconds) && durationHintSeconds > 0
      ? durationHintSeconds
      : 0;
  const effectiveDuration =
    effectiveSnapshot.durationSeconds > 0 ? effectiveSnapshot.durationSeconds : hintDuration;
  const clampedCurrent =
    effectiveDuration > 0
      ? Math.min(Math.max(0, effectiveSnapshot.currentSeconds), effectiveDuration)
      : Math.max(0, effectiveSnapshot.currentSeconds);

  const currentLabel = formatPlaybackClock(clampedCurrent);
  const durationLabel = effectiveDuration > 0 ? formatPlaybackClock(effectiveDuration) : '--:--';
  const progressRatio = computeAudioProgressRatio(clampedCurrent, effectiveDuration);
  const progressPercent = `${Math.round(progressRatio * 100)}%` as `${number}%`;

  const isPlaying = effectiveSnapshot.status === 'playing';
  const isLoading = effectiveSnapshot.status === 'loading';
  const errorReason = effectiveSnapshot.status === 'error' ? effectiveSnapshot.errorReason : null;
  const isPermanentError =
    errorReason === 'audio-expired' ||
    errorReason === 'meeting-not-found' ||
    errorReason === 'module-disabled' ||
    errorReason === 'unavailable' ||
    errorReason === 'auth';
  const isRetryableError =
    errorReason === 'offline' ||
    errorReason === 'rate-limited' ||
    errorReason === 'kernel-step-up' ||
    errorReason === 'playback-error';
  const controlsDisabled = isLoading || isPermanentError;
  const rateLabel = formatPlaybackRateLabel(effectiveSnapshot.rate);

  const errorMessage = errorReason
    ? errorReason === 'rate-limited' && effectiveSnapshot.retryAfterSeconds
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(effectiveSnapshot.retryAfterSeconds) })
      : t(audioErrorMessageKey(errorReason))
    : null;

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
          <Banner tone="danger">
            <Body tone="danger">{errorMessage}</Body>
          </Banner>
          {isRetryableError ? (
            <SecondaryButton label={t('meetings.detail.audio.retry')} onPress={onRetry} />
          ) : null}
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
            accessibilityState={{ disabled: controlsDisabled, busy: isLoading, selected: isPlaying }}
            disabled={controlsDisabled}
            onPress={onTogglePlayPause}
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
            {isLoading || (isPlaying && effectiveSnapshot.isBuffering) ? (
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
            onPress={onSkipBackward}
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
            onPress={onSkipForward}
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
            accessibilityState={{ disabled: isPermanentError }}
            disabled={isPermanentError}
            onPress={onCycleRate}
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
              opacity: isPermanentError ? 0.55 : 1,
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
              accessibilityState={{ selected: autoFollow, disabled: isPermanentError }}
              disabled={isPermanentError}
              onPress={onToggleAutoFollow}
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
                opacity: isPermanentError ? 0.55 : 1,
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
            min: 0,
            max: effectiveDuration > 0 ? Math.round(effectiveDuration) : 0,
            now: Math.round(clampedCurrent),
            text: `${currentLabel} / ${durationLabel}`,
          }}
          accessibilityState={{ disabled: effectiveDuration <= 0 || controlsDisabled }}
          accessibilityActions={
            effectiveDuration <= 0 || controlsDisabled ? undefined : SEEK_TRACK_ACCESSIBILITY_ACTIONS
          }
          disabled={effectiveDuration <= 0 || controlsDisabled}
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
            trackWidthRef.current = event.nativeEvent.layout.width;
          }}
          onPress={(event) => {
            const target = seekSecondsFromTrackTap(
              event.nativeEvent.locationX,
              trackWidthRef.current,
              effectiveDuration,
            );
            if (target !== null) {
              onSeekTo(target);
            }
          }}
          style={{
            flex: 1,
            minHeight: 48,
            justifyContent: 'center',
            opacity: effectiveDuration <= 0 || controlsDisabled ? 0.55 : 1,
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
