// SPDX-License-Identifier: AGPL-3.0-only
// Multi-meeting Highlight Reel (issue #12394): sequential bounded audio clips with a synced caption, auto-advance,
// Prev / Next, speed, "Open meeting" and an internal-only link. Works with AI off.

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Clipboard, Modal, Platform, SafeAreaView, ScrollView, Share, StatusBar, View } from 'react-native';
import type { MeetingAudioPlayerPort } from '../../platform/audio-player.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, deviceAudioPlayer, meetingsCache, SERVER_POLICY, session } from '../../runtime.ts';
import { Banner, Body, ChoiceChip, LinkButton, PrimaryButton, SecondaryButton, SectionHeading, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import { buildMobileClipDeepLinkUrl, evaluateMobileClipBound, formatMobileClipRangeLabel } from './clips.ts';
import {
  captionAt,
  isExternalClipPause,
  nextPlayableIndex,
  reelTargetsOf,
  shouldDisarmForReload,
  shouldPauseUnexpectedPlay,
  stepReelSelection,
  type ReelClip,
  type ReelScope,
  type ReelTarget,
} from './highlight-reel.ts';
import { loadHighlightReel, type LoadedReel } from './highlight-reel-loader.ts';
import { reelText, type ReelExportKey } from './i18n-reel-export.ts';

interface HighlightReelModalProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  meetings: readonly { links?: readonly { kind: string; id: string; name: string }[] }[];
  onClose: () => void;
  onOpenMeeting: (meetingId: string) => void;
  sharePort?: SharePort;
  audioPlayerPort?: MeetingAudioPlayerPort;
}

/** Mounted only while open; the parent keys it by org and user, so a scope switch remounts it. */
export function HighlightReelModal(props: HighlightReelModalProps) {
  const { serverUrl, orgSlug, userId, locale } = props;
  const palette = usePalette();
  const androidTopInset = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
  const say = (key: ReelExportKey, values?: Record<string, string>) => reelText(locale, key, values);
  const audio = props.audioPlayerPort ?? deviceAudioPlayer;
  const snapshot = useSyncExternalStore(audio.subscribe, audio.snapshot);
  const [sharePort] = useState<SharePort>(
    () =>
      props.sharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
  );
  const [scope, setScope] = useState<ReelScope>({ type: 'all' });
  const [targets] = useState<ReelTarget[]>(() => reelTargetsOf(props.meetings));
  const [reel, setReel] = useState<LoadedReel | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [index, setIndex] = useState(0);
  const [wantsPlay, setWantsPlay] = useState(false);
  const [feedback, setFeedback] = useState<ReelExportKey | null>(null);
  const armedKeyRef = useRef<string | null>(null);
  const waitingRef = useRef(false);
  const pausedRef = useRef<{ key: string; seconds: number } | null>(null);

  const clips: ReelClip[] = reel?.clips ?? [];
  const clip = clips[index] ?? null;

  useEffect(() => {
    let cancelled = false;
    const epoch = meetingsCache.epoch();
    const isStale = () => cancelled || meetingsCache.epoch() !== epoch;
    setReel(null);
    setIndex(0);
    setWantsPlay(false);
    setFailed(false);
    setLoading(true);
    loadHighlightReel({
      client: clientFor(serverUrl),
      scope,
      isStale,
      onProgress: (next) => {
        if (!isStale()) setReel({ clips: next, source: 'composed', partial: false });
      },
    })
      .then((loaded) => {
        if (!loaded || isStale()) return;
        setReel(loaded);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (isStale()) return;
        void session.reportKernelError(error);
        audio.pause();
        setWantsPlay(false);
        setReel(null);
        setFailed(true);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [serverUrl, orgSlug, userId, scope, attempt]);

  // Start (or restart) the current clip whenever playback is wanted and the clip changes.
  const playKey = wantsPlay && clip?.hasAudio ? `${clip.meetingId}:${clip.highlightId}` : null;
  useEffect(() => {
    armedKeyRef.current = null;
    waitingRef.current = false;
    if (playKey === null || !clip) return;
    // Resume where this same clip was paused; any other clip starts from its beginning.
    const paused = pausedRef.current;
    pausedRef.current = null;
    void audio.play({
      target: { serverUrl, orgSlug, meetingId: clip.meetingId },
      startAtSeconds: paused?.key === playKey ? paused.seconds : clip.startSeconds,
      autoplay: true,
    });
  }, [playKey]);

  useEffect(() => () => void audio.dispose(), [audio, scope]);

  useEffect(() => {
    // expo-audio can auto-resume natively after an interruption or foreground return: keep playback paused while UI is paused.
    if (shouldPauseUnexpectedPlay({ wantsPlay, clip, snapshot })) {
      audio.pause();
      return;
    }
    if (!wantsPlay || !clip || snapshot.meetingId !== clip.meetingId) return;
    if (snapshot.status === 'error') {
      // The button goes back to Play, so one tap retries.
      armedKeyRef.current = null;
      setWantsPlay(false);
      setFeedback('audioError');
      return;
    }
    // A mid-clip reload (for example token expiry recovery) emits loading/ready/paused before play resumes:
    // disarm while reloading so recovery re-arms cleanly instead of looking like an OS pause.
    if (shouldDisarmForReload(snapshot.status)) {
      armedKeyRef.current = null;
      return;
    }
    // Arm only once the player is inside this clip, so the previous clip's position never ends it.
    if (armedKeyRef.current !== playKey) {
      if (
        playKey !== null &&
        snapshot.status === 'playing' &&
        snapshot.currentSeconds >= clip.startSeconds - 1 &&
        snapshot.currentSeconds < clip.clipEndSeconds
      ) {
        armedKeyRef.current = playKey;
      }
      return;
    }
    const decision = evaluateMobileClipBound({
      clip: {
        meetingId: clip.meetingId,
        startSeconds: clip.startSeconds,
        endSeconds: clip.clipEndSeconds,
        loop: false,
      },
      snapshot,
      meetingId: clip.meetingId,
    });
    if (
      isExternalClipPause({
        wantsPlay,
        armedForKey: armedKeyRef.current,
        playKey,
        snapshot,
        clip,
        decisionAction: decision.action,
      })
    ) {
      const atSeconds = snapshot.currentSeconds;
      if (playKey && atSeconds > clip.startSeconds && atSeconds < clip.clipEndSeconds) {
        pausedRef.current = { key: playKey, seconds: atSeconds };
      }
      armedKeyRef.current = null;
      waitingRef.current = false;
      setWantsPlay(false);
      return;
    }
    const atClipEnd =
      decision.action === 'stop' ||
      (snapshot.status === 'paused' && snapshot.currentSeconds >= clip.clipEndSeconds);
    if (!atClipEnd) return;
    armedKeyRef.current = null;
    audio.pause();
    const next = nextPlayableIndex(clips, index, 1);
    if (next !== null) setIndex(next);
    else if (loading) waitingRef.current = true;
    else setWantsPlay(false);
  }, [snapshot]);

  // The last loaded clip ended while later meetings were still loading: carry on when they arrive.
  useEffect(() => {
    if (!waitingRef.current) return;
    const next = nextPlayableIndex(clips, index, 1);
    if (next !== null) {
      waitingRef.current = false;
      setIndex(next);
    } else if (!loading) {
      waitingRef.current = false;
      setWantsPlay(false);
    }
  }, [reel, loading]);

  const move = (direction: 1 | -1) => {
    const stepped = stepReelSelection({ clips, index, direction, wantsPlay });
    if (!stepped) return;
    armedKeyRef.current = null;
    waitingRef.current = false;
    pausedRef.current = null;
    audio.pause();
    setFeedback(null);
    setWantsPlay(stepped.wantsPlay);
    setIndex(stepped.index);
  };
  const togglePlay = () => {
    if (wantsPlay) {
      const at = snapshot.currentSeconds;
      if (clip && snapshot.meetingId === clip.meetingId && at > clip.startSeconds && at < clip.clipEndSeconds) {
        pausedRef.current = { key: `${clip.meetingId}:${clip.highlightId}`, seconds: at };
      }
      armedKeyRef.current = null;
      waitingRef.current = false;
      audio.pause();
      setWantsPlay(false);
    } else {
      setFeedback(null);
      setWantsPlay(true);
    }
  };

  const link = clip
    ? buildMobileClipDeepLinkUrl({
        serverUrl,
        orgSlug,
        meetingId: clip.meetingId,
        startSeconds: clip.startSeconds,
        endSeconds: clip.clipEndSeconds,
        highlightId: clip.highlightId,
        policy: SERVER_POLICY,
      })
    : null;
  const copyLink = async () => {
    if (!link) return;
    setFeedback((await sharePort.copyText(link)) ? 'copied' : 'copyFailed');
  };
  const shareLink = async () => {
    if (!link) return;
    setFeedback((await sharePort.shareText({ message: link })) === 'unavailable' ? 'shareFailed' : null);
  };

  // The player may still sit at another clip of this meeting (Prev / Next while paused).
  const at = clip && snapshot.meetingId === clip.meetingId ? snapshot.currentSeconds : null;
  const inClip = clip !== null && at !== null && at >= clip.startSeconds && at < clip.clipEndSeconds;
  const caption = clip ? captionAt(clip, inClip ? at : clip.startSeconds) : null;

  return (
    <Modal visible animationType="slide" onRequestClose={props.onClose}>
      <SafeAreaView style={{ flex: 1, backgroundColor: palette.background, paddingTop: androidTopInset }}>
        <ScrollView
          style={{ flex: 1, backgroundColor: palette.background }}
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 12 }}
        >
          <Title>{say('reelTitle')}</Title>
          <View style={styles.actionsRow}>
            <ChoiceChip label={say('scopeAll')} selected={scope.type === 'all'} onPress={() => scope.type !== 'all' && setScope({ type: 'all' })} />
            <ChoiceChip label={say('scopeMine')} selected={scope.type === 'mine'} onPress={() => scope.type !== 'mine' && setScope({ type: 'mine' })} />
            {targets.map((target) => (
              <ChoiceChip
                key={`${target.kind}:${target.id}`}
                label={target.name}
                selected={scope.type === 'linked' && scope.target.id === target.id}
                onPress={() => {
                  if (scope.type !== 'linked' || scope.target.id !== target.id) setScope({ type: 'linked', target });
                }}
              />
            ))}
          </View>
          {loading ? <Body tone="muted">{say('loading')}</Body> : null}
          {failed ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{say('loadError')}</Body>
              <LinkButton label={say('retry')} onPress={() => setAttempt((n) => n + 1)} />
            </Banner>
          ) : null}
          {reel?.partial ? (
            <View accessibilityLiveRegion="polite">
              <Body tone="muted">{say('partial')}</Body>
            </View>
          ) : null}
          {!loading && !failed && clips.length === 0 ? <Body tone="muted">{say('empty')}</Body> : null}
          {clip ? (
            <View style={{ gap: 10 }}>
              <Body tone="muted">{say('counter', { current: String(index + 1), total: String(clips.length) })}</Body>
              <SectionHeading>{clip.meetingTitle || say('untitled')}</SectionHeading>
              <Body tone="muted">
                {formatMobileClipRangeLabel({ startSeconds: clip.startSeconds, endSeconds: Math.ceil(clip.clipEndSeconds) })}
              </Body>
              {caption ? (
                <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                  <Body>{caption.speakerLabel ? `${caption.speakerLabel}: ${caption.text}` : caption.text}</Body>
                </View>
              ) : null}
              {clip.captions.length === 0 ? <Body tone="muted">{say('noCaptions')}</Body> : null}
              {!clip.hasAudio ? <Body tone="muted">{say('noAudio')}</Body> : null}
              <PrimaryButton label={say(wantsPlay ? 'pause' : 'play')} disabled={!clip.hasAudio} onPress={togglePlay} />
              <SecondaryButton label={say('previous')} disabled={index === 0} onPress={() => move(-1)} />
              <SecondaryButton label={say('next')} disabled={index >= clips.length - 1} onPress={() => move(1)} />
              <SecondaryButton label={say('speed', { rate: String(snapshot.rate) })} onPress={() => void audio.cycleRate()} />
              <SecondaryButton
                label={say('openMeeting')}
                onPress={() => {
                  props.onClose();
                  props.onOpenMeeting(clip.meetingId);
                }}
              />
              <SecondaryButton label={say('copyClipLink')} disabled={!link} onPress={() => void copyLink()} />
              <SecondaryButton label={say('shareClipLink')} disabled={!link} onPress={() => void shareLink()} />
              {feedback ? (
                <View
                  accessibilityRole={feedback === 'audioError' || feedback === 'copyFailed' || feedback === 'shareFailed' ? 'alert' : undefined}
                  accessibilityLiveRegion={feedback === 'audioError' || feedback === 'copyFailed' || feedback === 'shareFailed' ? 'assertive' : 'polite'}
                >
                  <Body tone={feedback === 'audioError' || feedback === 'copyFailed' || feedback === 'shareFailed' ? 'danger' : 'muted'}>
                    {say(feedback)}
                  </Body>
                </View>
              ) : null}
            </View>
          ) : null}
          <SecondaryButton label={say('close')} onPress={props.onClose} />
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
