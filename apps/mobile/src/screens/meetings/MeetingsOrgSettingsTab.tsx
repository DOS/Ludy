// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { MeetingSettings, MeetingConsentPolicyState, MeetingMinutesEsignState } from './slice3z-model.ts';
import {
  MEETING_AUDIO_RETENTION_CHOICES,
  MEETING_TEXT_RETENTION_CHOICES,
  MEETING_VIDEO_RETENTION_CHOICES,
  meetingSettingsProblem,
  type MeetingConsentPolicyValue,
} from './slice3z-model.ts';
import type { UseQueryResult } from '@tanstack/react-query';

export function parseRetentionDays(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

export function MeetingsOrgSettingsTab({
  query,
  isReadOnly,
  onSaveSettings,
  onSaveConsent,
  onSaveEsign,
  feedback,
}: {
  query: UseQueryResult<{ settings: MeetingSettings; consentPolicy: MeetingConsentPolicyState; minutesEsign: MeetingMinutesEsignState }, any>;
  isReadOnly: boolean;
  feedback?: { tone: 'info' | 'danger'; text: string } | null;
  onSaveSettings: (settings: { audioRetentionDays: number; videoRetentionDays: number; textRetentionDays: number }) => Promise<boolean>;
  onSaveConsent: (policy: MeetingConsentPolicyValue) => Promise<boolean>;
  onSaveEsign: (enabled: boolean) => Promise<boolean>;
}) {
  const palette = usePalette();
  const hasQueryData = query.data !== undefined && query.data !== null;
  const rawServerSettings = query.data?.settings ?? null;
  const serverAudio = parseRetentionDays(rawServerSettings?.audioRetentionDays);
  const serverVideo = parseRetentionDays(rawServerSettings?.videoRetentionDays);
  const serverText = parseRetentionDays(rawServerSettings?.textRetentionDays);
  const serverSettings: MeetingSettings | null =
    serverAudio !== null && serverVideo !== null && serverText !== null
      ? {
          audioRetentionDays: serverAudio,
          videoRetentionDays: serverVideo,
          textRetentionDays: serverText,
        }
      : null;

  const rawConsentPolicy = query.data?.consentPolicy?.policy;
  const consentPolicy: MeetingConsentPolicyValue | null =
    rawConsentPolicy === 'standard' || rawConsentPolicy === 'strict' ? rawConsentPolicy : null;

  const rawMinutesEsignEnabled = query.data?.minutesEsign?.enabled;
  const minutesEsignEnabled: boolean | null =
    typeof rawMinutesEsignEnabled === 'boolean' ? rawMinutesEsignEnabled : null;

  const [audio, setAudio] = useState<number | null>(() => serverSettings?.audioRetentionDays ?? null);
  const [video, setVideo] = useState<number | null>(() => serverSettings?.videoRetentionDays ?? null);
  const [text, setText] = useState<number | null>(() => serverSettings?.textRetentionDays ?? null);
  const [hasLocalEdits, setHasLocalEdits] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingConsent, setSavingConsent] = useState(false);
  const [savingEsign, setSavingEsign] = useState(false);
  const mountedRef = useRef(true);
  const hasLocalEditsRef = useRef(false);
  const lastServerRef = useRef<MeetingSettings | null>(serverSettings);
  const savingRef = useRef(false);
  const retryingRef = useRef(false);
  const syncEpochRef = useRef(0);
  const saveTokenRef = useRef(0);
  const prevReadOnlyRef = useRef(isReadOnly);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const readOnlyActivated = isReadOnly && !prevReadOnlyRef.current;
    prevReadOnlyRef.current = isReadOnly;

    if (!hasQueryData || readOnlyActivated) {
      saveTokenRef.current += 1;
      savingRef.current = false;
      setSavingSettings(false);
      setSavingConsent(false);
      setSavingEsign(false);
    }

    if (serverAudio === null || serverVideo === null || serverText === null) {
      syncEpochRef.current += 1;
      lastServerRef.current = null;
      hasLocalEditsRef.current = false;
      setHasLocalEdits(false);
      setAudio(null);
      setVideo(null);
      setText(null);
      return;
    }

    if (readOnlyActivated) {
      syncEpochRef.current += 1;
      hasLocalEditsRef.current = false;
      setHasLocalEdits(false);
    }

    const prevServer = lastServerRef.current;
    lastServerRef.current = {
      audioRetentionDays: serverAudio,
      videoRetentionDays: serverVideo,
      textRetentionDays: serverText,
    };
    if (prevServer === null || !hasLocalEditsRef.current) {
      setAudio(serverAudio);
      setVideo(serverVideo);
      setText(serverText);
    }
  }, [hasQueryData, isReadOnly, serverAudio, serverVideo, serverText, query.dataUpdatedAt]);

  const anySaving = savingSettings || savingConsent || savingEsign;
  const isFetching = query.isFetching === true;
  const retentionProblem =
    audio !== null && video !== null
      ? meetingSettingsProblem({ audioRetentionDays: audio, videoRetentionDays: video })
      : null;

  // Keep retentionProblem === null gated here so invalid combinations disable Save cleanly.
  const settingsDirty =
    hasLocalEdits &&
    retentionProblem === null &&
    serverSettings !== null &&
    (audio !== serverSettings.audioRetentionDays ||
      video !== serverSettings.videoRetentionDays ||
      text !== serverSettings.textRetentionDays);

  function applyLocalRetention(nextAudio: number, nextVideo: number, nextText: number) {
    const matchesServer =
      serverSettings !== null &&
      nextAudio === serverSettings.audioRetentionDays &&
      nextVideo === serverSettings.videoRetentionDays &&
      nextText === serverSettings.textRetentionDays;
    hasLocalEditsRef.current = !matchesServer;
    setHasLocalEdits(!matchesServer);
    setAudio(nextAudio);
    setVideo(nextVideo);
    setText(nextText);
  }

  function handleAudioSelect(val: number) {
    if (savingRef.current || isReadOnly || anySaving) return;
    const nextAudio = parseRetentionDays(val);
    if (nextAudio === null) return;
    if (audio === null || video === null || text === null) return;
    const nextVideo = video > Math.max(nextAudio, 7) ? Math.max(nextAudio, 7) : video;
    applyLocalRetention(nextAudio, nextVideo, text);
  }

  function handleVideoSelect(val: number) {
    if (savingRef.current || isReadOnly || anySaving) return;
    const nextVideo = parseRetentionDays(val);
    if (nextVideo === null) return;
    if (audio === null || video === null || text === null) return;
    if (nextVideo > Math.max(audio, 7)) return;
    applyLocalRetention(audio, nextVideo, text);
  }

  function handleTextSelect(val: number) {
    if (savingRef.current || isReadOnly || anySaving) return;
    const nextText = parseRetentionDays(val);
    if (nextText === null) return;
    if (audio === null || video === null || text === null) return;
    applyLocalRetention(audio, video, nextText);
  }

  async function handleSaveSettings() {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (
      audio === null ||
      video === null ||
      text === null ||
      parseRetentionDays(audio) === null ||
      parseRetentionDays(video) === null ||
      parseRetentionDays(text) === null
    ) {
      return;
    }
    if (!settingsDirty || retentionProblem !== null) return;
    const saveEpoch = syncEpochRef.current;
    const saveToken = ++saveTokenRef.current;
    savingRef.current = true;
    setSavingSettings(true);
    try {
      const ok = await onSaveSettings({
        audioRetentionDays: audio,
        videoRetentionDays: video,
        textRetentionDays: text,
      });
      if (ok && mountedRef.current && syncEpochRef.current === saveEpoch) {
        hasLocalEditsRef.current = false;
        setHasLocalEdits(false);
        lastServerRef.current = {
          audioRetentionDays: audio,
          videoRetentionDays: video,
          textRetentionDays: text,
        };
      }
    } catch {
      /* handled by modal */
    } finally {
      if (saveTokenRef.current === saveToken) {
        savingRef.current = false;
        if (mountedRef.current) setSavingSettings(false);
      }
    }
  }

  async function handleConsentSelect(pol: MeetingConsentPolicyValue) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (consentPolicy === null || consentPolicy === pol) return;
    if (pol !== 'standard' && pol !== 'strict') return;
    const saveToken = ++saveTokenRef.current;
    savingRef.current = true;
    setSavingConsent(true);
    try {
      await onSaveConsent(pol);
    } catch {
      /* handled by modal */
    } finally {
      if (saveTokenRef.current === saveToken) {
        savingRef.current = false;
        if (mountedRef.current) setSavingConsent(false);
      }
    }
  }

  async function handleEsignSelect(enabled: boolean) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (minutesEsignEnabled === null || minutesEsignEnabled === enabled) return;
    if (typeof enabled !== 'boolean') return;
    const saveToken = ++saveTokenRef.current;
    savingRef.current = true;
    setSavingEsign(true);
    try {
      await onSaveEsign(enabled);
    } catch {
      /* handled by modal */
    } finally {
      if (saveTokenRef.current === saveToken) {
        savingRef.current = false;
        if (mountedRef.current) setSavingEsign(false);
      }
    }
  }

  async function handleRetry() {
    if (retryingRef.current || isReadOnly || isFetching || anySaving || savingRef.current) return;
    if (typeof query.refetch !== 'function') return;
    retryingRef.current = true;
    try {
      await query.refetch();
    } catch {
      /* handled by query */
    } finally {
      retryingRef.current = false;
    }
  }

  const hasRetentionSection =
    serverSettings !== null && audio !== null && video !== null && text !== null;
  const hasConsentSection = consentPolicy !== null;
  const hasEsignSection = minutesEsignEnabled !== null;
  const hasAnySection = hasRetentionSection || hasConsentSection || hasEsignSection;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}>
      <SectionHeading>{t('meetings.admin.settings.title')}</SectionHeading>
      <Body tone="muted">{t('meetings.admin.settings.subtitle')}</Body>
      <Body tone="muted">{t('meetings.admin.settings.retentionNote')}</Body>
      <Body tone="muted">{t('meetings.admin.settings.esignNote')}</Body>

      {query.isLoading ? (
        <ActivityIndicator
          color={palette.primary}
          accessibilityLabel={t('meetings.detail.audio.loading')}
        />
      ) : null}
      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}
      {query.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">{t('meetings.admin.links.error')}</Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              disabled={isReadOnly || isFetching || anySaving}
              busy={isFetching}
              onPress={() => void handleRetry()}
            />
          </View>
        </View>
      ) : null}

      {hasQueryData && hasAnySection ? (
        <View style={{ gap: 24, marginTop: 8 }}>
          {hasRetentionSection ? (
            <>
              <View style={{ gap: 8 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
                  {t('meetings.admin.settings.audioRetention')}
                </Text>
                <View
                  style={styles.actionsRow}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t('meetings.admin.settings.audioRetention')}
                >
                  {MEETING_AUDIO_RETENTION_CHOICES.map((opt) => (
                    <ChoiceChip
                      key={opt}
                      label={String(opt)}
                      accessibilityLabel={`${t('meetings.admin.settings.audioRetention')}: ${opt}`}
                      selected={audio === opt}
                      onPress={() => handleAudioSelect(opt)}
                      disabled={isReadOnly || anySaving}
                    />
                  ))}
                </View>
              </View>
              <View style={{ gap: 8 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
                  {t('meetings.admin.settings.videoRetention')}
                </Text>
                <View
                  style={styles.actionsRow}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t('meetings.admin.settings.videoRetention')}
                >
                  {MEETING_VIDEO_RETENTION_CHOICES.map((opt) => (
                    <ChoiceChip
                      key={opt}
                      label={String(opt)}
                      accessibilityLabel={`${t('meetings.admin.settings.videoRetention')}: ${opt}`}
                      selected={video === opt}
                      onPress={() => handleVideoSelect(opt)}
                      disabled={isReadOnly || anySaving || opt > Math.max(audio, 7)}
                    />
                  ))}
                </View>
              </View>
              <View style={{ gap: 8 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
                  {t('meetings.admin.settings.textRetention')}
                </Text>
                <View
                  style={styles.actionsRow}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t('meetings.admin.settings.textRetention')}
                >
                  {MEETING_TEXT_RETENTION_CHOICES.map((opt) => (
                    <ChoiceChip
                      key={opt}
                      label={String(opt)}
                      accessibilityLabel={`${t('meetings.admin.settings.textRetention')}: ${opt}`}
                      selected={text === opt}
                      onPress={() => handleTextSelect(opt)}
                      disabled={isReadOnly || anySaving}
                    />
                  ))}
                </View>
              </View>
              {retentionProblem !== null ? (
                <Banner tone="danger">
                  <Body tone="danger">{t('meetings.admin.settings.errorInvalid')}</Body>
                </Banner>
              ) : null}
              <View style={{ alignItems: 'flex-start' }}>
                <PrimaryButton
                  label={
                    savingSettings
                      ? t('meetings.admin.settings.saving')
                      : t('meetings.admin.settings.save')
                  }
                  onPress={() => void handleSaveSettings()}
                  disabled={!settingsDirty || isReadOnly || anySaving}
                  busy={savingSettings}
                />
              </View>
            </>
          ) : null}

          {hasRetentionSection && (hasConsentSection || hasEsignSection) ? (
            <View style={{ height: 1, backgroundColor: palette.border, marginVertical: 8 }} />
          ) : null}

          {hasConsentSection ? (
            <View style={{ gap: 8 }}>
              <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
                {t('meetings.admin.settings.consentPolicy')}
              </Text>
              <View
                style={styles.actionsRow}
                accessibilityRole="radiogroup"
                accessibilityLabel={t('meetings.admin.settings.consentPolicy')}
              >
                {(['standard', 'strict'] as MeetingConsentPolicyValue[]).map((pol) => {
                  const label = t(
                    pol === 'strict'
                      ? 'meetings.admin.settings.consentPolicy.strict'
                      : 'meetings.admin.settings.consentPolicy.standard',
                  );
                  return (
                    <ChoiceChip
                      key={pol}
                      label={label}
                      accessibilityLabel={`${t('meetings.admin.settings.consentPolicy')}: ${label}`}
                      selected={consentPolicy === pol}
                      onPress={() => void handleConsentSelect(pol)}
                      disabled={isReadOnly || anySaving}
                    />
                  );
                })}
              </View>
              <Body tone="muted">{t('meetings.admin.settings.standardNote')}</Body>
              <Body tone="muted">{t('meetings.admin.settings.strictNote')}</Body>
            </View>
          ) : null}

          {hasEsignSection ? (
            <View style={{ gap: 8 }}>
              <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
                {t('meetings.admin.settings.minutesEsign')}
              </Text>
              <View
                style={styles.actionsRow}
                accessibilityRole="radiogroup"
                accessibilityLabel={t('meetings.admin.settings.minutesEsign')}
              >
                <ChoiceChip
                  label={t('meetings.admin.settings.minutesEsign.on')}
                  accessibilityLabel={`${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.on')}`}
                  selected={minutesEsignEnabled}
                  onPress={() => void handleEsignSelect(true)}
                  disabled={isReadOnly || anySaving}
                />
                <ChoiceChip
                  label={t('meetings.admin.settings.minutesEsign.off')}
                  accessibilityLabel={`${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.off')}`}
                  selected={!minutesEsignEnabled}
                  onPress={() => void handleEsignSelect(false)}
                  disabled={isReadOnly || anySaving}
                />
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
