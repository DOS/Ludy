// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Banner, Body, ChoiceChip, PrimaryButton, SectionHeading } from '../../ui/parts.tsx';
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
  const serverSettings = query.data?.settings ?? null;
  const serverAudio = serverSettings?.audioRetentionDays ?? null;
  const serverVideo = serverSettings?.videoRetentionDays ?? null;
  const serverText = serverSettings?.textRetentionDays ?? null;

  const [audio, setAudio] = useState<number | null>(() => serverAudio);
  const [video, setVideo] = useState<number | null>(() => serverVideo);
  const [text, setText] = useState<number | null>(() => serverText);
  const [hasLocalEdits, setHasLocalEdits] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingConsent, setSavingConsent] = useState(false);
  const [savingEsign, setSavingEsign] = useState(false);
  const mountedRef = useRef(true);
  const hasLocalEditsRef = useRef(false);
  const lastServerRef = useRef<MeetingSettings | null>(serverSettings);
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (serverAudio === null || serverVideo === null || serverText === null) {
      lastServerRef.current = null;
      hasLocalEditsRef.current = false;
      setHasLocalEdits(false);
      setAudio(null);
      setVideo(null);
      setText(null);
      return;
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
  }, [serverAudio, serverVideo, serverText, query.dataUpdatedAt]);

  const anySaving = savingSettings || savingConsent || savingEsign;
  const settingsDirty =
    hasLocalEdits &&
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
    if (audio === null || video === null || text === null) return;
    const nextVideo = video > Math.max(val, 7) ? Math.max(val, 7) : video;
    applyLocalRetention(val, nextVideo, text);
  }

  function handleVideoSelect(val: number) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (audio === null || video === null || text === null) return;
    if (val > Math.max(audio, 7)) return;
    applyLocalRetention(audio, val, text);
  }

  function handleTextSelect(val: number) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (audio === null || video === null || text === null) return;
    applyLocalRetention(audio, video, val);
  }

  async function handleSaveSettings() {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (audio === null || video === null || text === null) return;
    if (!settingsDirty) return;
    if (meetingSettingsProblem({ audioRetentionDays: audio, videoRetentionDays: video })) return;
    savingRef.current = true;
    setSavingSettings(true);
    try {
      const ok = await onSaveSettings({
        audioRetentionDays: audio,
        videoRetentionDays: video,
        textRetentionDays: text,
      });
      if (ok && mountedRef.current) {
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
      savingRef.current = false;
      if (mountedRef.current) setSavingSettings(false);
    }
  }

  async function handleConsentSelect(pol: MeetingConsentPolicyValue) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (!query.data || query.data.consentPolicy.policy === pol) return;
    savingRef.current = true;
    setSavingConsent(true);
    try {
      await onSaveConsent(pol);
    } catch {
      /* handled by modal */
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSavingConsent(false);
    }
  }

  async function handleEsignSelect(enabled: boolean) {
    if (savingRef.current || isReadOnly || anySaving) return;
    if (!query.data || query.data.minutesEsign.enabled === enabled) return;
    savingRef.current = true;
    setSavingEsign(true);
    try {
      await onSaveEsign(enabled);
    } catch {
      /* handled by modal */
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSavingEsign(false);
    }
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}>
      <SectionHeading>{t('meetings.admin.settings.title')}</SectionHeading>
      <Body tone="muted">{t('meetings.admin.settings.subtitle')}</Body>
      <Body tone="muted">{t('meetings.admin.settings.retentionNote')}</Body>
      <Body tone="muted">{t('meetings.admin.settings.esignNote')}</Body>

      {query.isLoading ? <ActivityIndicator color={palette.primary} /> : null}
      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}
      {query.isError ? (
        <Banner tone="danger">
          <Body tone="danger">{t('meetings.admin.links.error')}</Body>
        </Banner>
      ) : null}

      {query.data && audio !== null && video !== null && text !== null ? (
        <View style={{ gap: 24, marginTop: 8 }}>
          <View style={{ gap: 8 }}>
            <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
              {t('meetings.admin.settings.audioRetention')}
            </Text>
            <View style={styles.actionsRow}>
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
            <View style={styles.actionsRow}>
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
            <View style={styles.actionsRow}>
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
          <View style={{ alignItems: 'flex-start' }}>
            <PrimaryButton
              label={t('meetings.admin.settings.save')}
              onPress={() => void handleSaveSettings()}
              disabled={!settingsDirty || isReadOnly || anySaving}
              busy={savingSettings}
            />
          </View>

          <View style={{ height: 1, backgroundColor: palette.border, marginVertical: 8 }} />

          <View style={{ gap: 8 }}>
            <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
              {t('meetings.admin.settings.consentPolicy')}
            </Text>
            <View style={styles.actionsRow}>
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
                    selected={query.data.consentPolicy.policy === pol}
                    onPress={() => void handleConsentSelect(pol)}
                    disabled={isReadOnly || anySaving}
                  />
                );
              })}
            </View>
            <Body tone="muted">{t('meetings.admin.settings.standardNote')}</Body>
            <Body tone="muted">{t('meetings.admin.settings.strictNote')}</Body>
          </View>
          <View style={{ gap: 8 }}>
            <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
              {t('meetings.admin.settings.minutesEsign')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('meetings.admin.settings.minutesEsign.on')}
                accessibilityLabel={`${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.on')}`}
                selected={query.data.minutesEsign.enabled}
                onPress={() => void handleEsignSelect(true)}
                disabled={isReadOnly || anySaving}
              />
              <ChoiceChip
                label={t('meetings.admin.settings.minutesEsign.off')}
                accessibilityLabel={`${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.off')}`}
                selected={!query.data.minutesEsign.enabled}
                onPress={() => void handleEsignSelect(false)}
                disabled={isReadOnly || anySaving}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
