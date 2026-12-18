// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useState } from 'react';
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
  const [audio, setAudio] = useState<number | null>(null);
  const [video, setVideo] = useState<number | null>(null);
  const [text, setText] = useState<number | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingConsent, setSavingConsent] = useState(false);
  const [savingEsign, setSavingEsign] = useState(false);
  const mountedRef = React.useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const settingsDirty = !!query.data && (audio !== query.data.settings.audioRetentionDays || video !== query.data.settings.videoRetentionDays || text !== query.data.settings.textRetentionDays);

  useEffect(() => {
    if (query.data) {
      if (audio === null || video === null || text === null || !settingsDirty) {
        setAudio(query.data.settings.audioRetentionDays);
        setVideo(query.data.settings.videoRetentionDays);
        setText(query.data.settings.textRetentionDays);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.dataUpdatedAt]);

  function handleAudioSelect(val: number) {
    setAudio(val);
    if (video !== null && video > Math.max(val, 7)) {
      setVideo(Math.max(val, 7));
    }
  }

  function handleVideoSelect(val: number) {
    if (audio !== null && val > Math.max(audio, 7)) return;
    setVideo(val);
  }

  async function handleSaveSettings() {
    if (audio === null || video === null || text === null) return;
    if (meetingSettingsProblem({ audioRetentionDays: audio, videoRetentionDays: video })) return;
    setSavingSettings(true);
    try {
      const ok = await onSaveSettings({ audioRetentionDays: audio, videoRetentionDays: video, textRetentionDays: text });
      if (ok) {
        setAudio(audio);
        setVideo(video);
        setText(text);
      }
    } finally {
      if (mountedRef.current) setSavingSettings(false);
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
                <ChoiceChip key={opt} label={String(opt)} selected={audio === opt} onPress={() => handleAudioSelect(opt)} disabled={isReadOnly || savingSettings} />
              ))}
            </View>
          </View>
          <View style={{ gap: 8 }}>
            <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
              {t('meetings.admin.settings.videoRetention')}
            </Text>
            <View style={styles.actionsRow}>
              {MEETING_VIDEO_RETENTION_CHOICES.map((opt) => (
                <ChoiceChip key={opt} label={String(opt)} selected={video === opt} onPress={() => handleVideoSelect(opt)} disabled={isReadOnly || savingSettings || opt > Math.max(audio, 7)} />
              ))}
            </View>
          </View>
          <View style={{ gap: 8 }}>
            <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>
              {t('meetings.admin.settings.textRetention')}
            </Text>
            <View style={styles.actionsRow}>
              {MEETING_TEXT_RETENTION_CHOICES.map((opt) => (
                <ChoiceChip key={opt} label={String(opt)} selected={text === opt} onPress={() => setText(opt)} disabled={isReadOnly || savingSettings} />
              ))}
            </View>
          </View>
          <View style={{ alignItems: 'flex-start' }}>
            <PrimaryButton label={t('meetings.admin.settings.save')} onPress={() => void handleSaveSettings()} disabled={!settingsDirty || isReadOnly || savingSettings} busy={savingSettings} />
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
                    onPress={async () => {
                      if (query.data.consentPolicy.policy === pol) return;
                      setSavingConsent(true);
                      try {
                        await onSaveConsent(pol);
                      } finally {
                        if (mountedRef.current) setSavingConsent(false);
                      }
                    }}
                    disabled={isReadOnly || savingSettings || savingConsent || savingEsign}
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
              <ChoiceChip label={t('meetings.admin.settings.minutesEsign.on')} selected={query.data.minutesEsign.enabled} onPress={async () => { if (query.data.minutesEsign.enabled) return; setSavingEsign(true); try { await onSaveEsign(true); } finally { if (mountedRef.current) setSavingEsign(false); } }} disabled={isReadOnly || savingSettings || savingConsent || savingEsign} />
              <ChoiceChip label={t('meetings.admin.settings.minutesEsign.off')} selected={!query.data.minutesEsign.enabled} onPress={async () => { if (!query.data.minutesEsign.enabled) return; setSavingEsign(true); try { await onSaveEsign(false); } finally { if (mountedRef.current) setSavingEsign(false); } }} disabled={isReadOnly || savingSettings || savingConsent || savingEsign} />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
