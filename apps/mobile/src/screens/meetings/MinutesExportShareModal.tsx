// SPDX-License-Identifier: AGPL-3.0-only
// Minutes export and share sheet (issue #12394): three presets, an optional highlights index, a live preview,
// and native Share / Copy of published content only. Works with AI off.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Modal, ScrollView, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session } from '../../runtime.ts';
import { Banner, Body, CheckboxRow, ChoiceChip, LinkButton, PrimaryButton, SecondaryButton, SectionHeading, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import { reelText, type ReelExportKey } from './i18n-reel-export.ts';
import {
  buildMinutesExport,
  formatHighlightsIndex,
  MINUTES_EXPORT_PRESETS,
  type MinutesExportPreset,
} from './minutes-export-sheet.ts';
import type { MeetingResults } from './model.ts';

const PRESET_LABEL: Record<MinutesExportPreset, ReelExportKey> = {
  executive: 'presetExecutive',
  formal: 'presetFormal',
  checklist: 'presetChecklist',
};

export function MinutesExportShareModal(props: {
  visible: boolean;
  meetingId: string;
  meetingTitle: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  isReadOnly: boolean;
  sharePort: SharePort;
  onClose: () => void;
}) {
  const { visible, locale, meetingId, serverUrl, orgSlug, userId } = props;
  const palette = usePalette();
  const [preset, setPreset] = useState<MinutesExportPreset>('executive');
  const [withHighlights, setWithHighlights] = useState(false);
  const [feedback, setFeedback] = useState<ReelExportKey | null>(null);
  const say = (key: ReelExportKey) => reelText(locale, key);
  const wantsIndex = visible && withHighlights && !props.isReadOnly;

  const index = useQuery({
    queryKey: ['meetings', 'export-highlights', serverUrl, orgSlug, userId ?? '', meetingId, meetingsCache.epoch()],
    enabled: wantsIndex,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async () => {
      const client = clientFor(serverUrl);
      const epoch = meetingsCache.epoch();
      try {
        const marks = await client.meetings.highlight.list({ meetingId });
        if (marks.highlights.length === 0) return '';
        const transcript = await client.meetings.transcript.get({ meetingId });
        // A recorder with a draft open reads draft lines only: say so instead of dropping the index silently.
        if (transcript.stage === 'draft') return null;
        return formatHighlightsIndex(marks.highlights, transcript.segments);
      } catch (error) {
        if (meetingsCache.epoch() === epoch) void session.reportKernelError(error);
        throw error;
      }
    },
  });

  if (!visible) return null;

  // With the index asked for but not yet loaded, nothing is shared: the text would differ from the preview.
  const indexPending = wantsIndex && (index.data === undefined || index.isFetching || index.isError);
  const outcome = buildMinutesExport({
    preset,
    title: props.meetingTitle,
    heldAtLabel: props.heldAtLabel,
    results: props.results,
    locale,
    highlightsIndex: wantsIndex ? (index.data ?? undefined) : undefined,
  });
  const text = outcome.ok && !indexPending ? outcome.text : null;

  const share = async () => {
    if (text === null) return;
    const result = await props.sharePort.shareText({ message: text });
    setFeedback(result === 'unavailable' ? 'shareFailed' : null);
  };
  const copy = async () => {
    if (text === null) return;
    setFeedback((await props.sharePort.copyText(text)) ? 'copied' : 'copyFailed');
  };

  return (
    <Modal visible animationType="slide" onRequestClose={props.onClose}>
      <ScrollView style={{ backgroundColor: palette.background }} contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Title>{say('exportTitle')}</Title>
        <Banner tone="info">
          <Body tone="muted">{say('privacy')}</Body>
        </Banner>
        <View style={styles.actionsRow}>
          {MINUTES_EXPORT_PRESETS.map((value) => (
            <ChoiceChip
              key={value}
              label={say(PRESET_LABEL[value])}
              selected={preset === value}
              onPress={() => {
                setPreset(value);
                setFeedback(null);
              }}
            />
          ))}
        </View>
        <CheckboxRow
          label={say('includeHighlights')}
          checked={withHighlights}
          disabled={props.isReadOnly}
          onToggle={() => {
            setWithHighlights((on) => !on);
            setFeedback(null);
          }}
        />
        {wantsIndex && index.isError ? (
          <Banner tone="danger">
            <Body tone="danger">{say('highlightsError')}</Body>
            <LinkButton label={say('retry')} onPress={() => void index.refetch()} />
          </Banner>
        ) : null}
        {wantsIndex && index.data === null ? (
          <Banner tone="warn">
            <Body tone="warning">{say('draftIndex')}</Body>
          </Banner>
        ) : null}
        {outcome.ok ? (
          <View style={{ gap: 8 }}>
            {outcome.redacted ? (
              <Banner tone="warn">
                <Body tone="warning">{say('redacted')}</Body>
              </Banner>
            ) : null}
            <SectionHeading>{say('preview')}</SectionHeading>
            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <Body>{indexPending && !index.isError ? say('loading') : outcome.text}</Body>
            </View>
          </View>
        ) : (
          <Banner tone="warn">
            <Body tone="warning">
              {say(outcome.reason === 'tainted' ? 'blockedTainted' : outcome.reason === 'empty' ? 'blockedEmpty' : 'blockedUnpublished')}
            </Body>
          </Banner>
        )}
        <PrimaryButton label={say('share')} disabled={text === null} onPress={() => void share()} />
        <SecondaryButton label={say('copy')} disabled={text === null} onPress={() => void copy()} />
        {feedback ? <Body tone="muted">{say(feedback)}</Body> : null}
        <SecondaryButton label={say('close')} onPress={props.onClose} />
      </ScrollView>
    </Modal>
  );
}
