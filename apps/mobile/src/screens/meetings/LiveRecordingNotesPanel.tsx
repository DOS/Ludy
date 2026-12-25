// SPDX-License-Identifier: AGPL-3.0-only
// Offline-first live recording companion panel: 5+1 live moment markers, offline sync status pill,
// quick scratchpad helpers (Bullet / Todo / Timestamp), filterable live marker timeline with
// category counts, and 44px+ Undo/Remove controls (issue #12747, Initiative 4H-3).

import type { ReactElement } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette, type Palette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import {
  buildLiveTimelineEntries,
  countLiveTimelineCategories,
  EXTRA_LIVE_MOMENT_TAGS,
  filterLiveTimelineEntries,
  LIVE_NOTE_CATEGORIES,
  liveMomentTagLabel,
  liveNoteCategoryLabel,
  liveNotesText,
  type ExtraLiveMomentTag,
  type LiveNoteFilterKey,
  type RemovedPendingNoteRecord,
  type ScratchpadHelperKind,
} from './live-notes-model.ts';
import {
  formatNoteTimestamp,
  MOBILE_MOMENT_TAGS,
  NOTES_APPEND_TEXT_MAX,
  type MobileMomentTag,
  type PendingRecordingNote,
} from './recording-model.ts';

export interface LiveRecordingNotesPanelProps {
  locale: Locale;
  notesHeading: string;
  currentTimestamp: string;
  pendingNotes: readonly PendingRecordingNote[];
  noteDraft: string;
  sanitizedDraftLength: number;
  momentTags?: readonly MobileMomentTag[];
  momentTagLabel: (tag: MobileMomentTag) => string;
  momentTagA11y: (tagLabel: string, time: string) => string;
  bookmarkButtonLabel: string;
  bookmarkButtonA11y: string;
  quickNoteLabel: string;
  quickNotePlaceholder: string;
  addNoteButtonLabel: string;
  notesCounterText: string;
  momentFeedback: string | null;
  noteError: string | null;
  rehydratedFromOffline: boolean;
  offlineSaveError?: boolean;
  activeFilter: LiveNoteFilterKey;
  lastRemovedNote: RemovedPendingNoteRecord | null;
  controlsDisabled: boolean;
  bookmarkDisabled: boolean;
  onAddMomentBookmark: (tag: MobileMomentTag) => void;
  onAddExtraMomentBookmark: (tag: ExtraLiveMomentTag) => void;
  onAddBookmark: () => void;
  onApplyDraftHelper: (kind: ScratchpadHelperKind) => void;
  onChangeNoteDraft: (next: string) => void;
  onAddQuickNote: () => void;
  onChangeFilter: (next: LiveNoteFilterKey) => void;
  onRemoveNoteAt: (index: number) => void;
  onUndoRemoveNote: () => void;
}

export interface LiveRecordingNotesPanelRenderProps extends LiveRecordingNotesPanelProps {
  palette: Palette;
}

/**
 * Pure zero-hook renderer shared by `LiveRecordingNotesPanel` and `RecordMeetingScreen` so
 * active-recording controls stay unified in one view hierarchy with full a11y/touch-target parity.
 */
export function renderLiveRecordingNotesPanel(
  props: LiveRecordingNotesPanelRenderProps,
): ReactElement {
  const {
    palette,
    locale,
    notesHeading,
    currentTimestamp,
    pendingNotes,
    noteDraft,
    sanitizedDraftLength,
    momentTags = MOBILE_MOMENT_TAGS,
    momentTagLabel,
    momentTagA11y,
    bookmarkButtonLabel,
    bookmarkButtonA11y,
    quickNoteLabel,
    quickNotePlaceholder,
    addNoteButtonLabel,
    notesCounterText,
    momentFeedback,
    noteError,
    rehydratedFromOffline,
    offlineSaveError = false,
    activeFilter,
    lastRemovedNote,
    controlsDisabled,
    bookmarkDisabled,
    onAddMomentBookmark,
    onAddExtraMomentBookmark,
    onAddBookmark,
    onApplyDraftHelper,
    onChangeNoteDraft,
    onAddQuickNote,
    onChangeFilter,
    onRemoveNoteAt,
    onUndoRemoveNote,
  } = props;

  const allEntries = buildLiveTimelineEntries(pendingNotes, locale);
  const categoryCounts = countLiveTimelineCategories(pendingNotes);
  const visibleEntries = filterLiveTimelineEntries(allEntries, activeFilter);

  const offlinePillText = liveNotesText(
    locale,
    offlineSaveError ? 'offlineStatusError' : 'offlineStatusPill',
  );
  const helperButtons: readonly {
    kind: ScratchpadHelperKind;
    label: string;
    a11y: string;
  }[] = [
    {
      kind: 'bullet',
      label: liveNotesText(locale, 'helper.bullet'),
      a11y: liveNotesText(locale, 'helper.bulletA11y'),
    },
    {
      kind: 'todo',
      label: liveNotesText(locale, 'helper.todo'),
      a11y: liveNotesText(locale, 'helper.todoA11y'),
    },
    {
      kind: 'timestamp',
      label: liveNotesText(locale, 'helper.timestamp', { time: currentTimestamp }),
      a11y: liveNotesText(locale, 'helper.timestampA11y', { time: currentTimestamp }),
    },
  ];

  return (
    <View style={{ gap: 8, paddingTop: 4 }}>
      <View
        accessibilityLiveRegion={offlineSaveError ? 'assertive' : 'polite'}
        {...(offlineSaveError ? { accessibilityRole: 'alert' as const } : {})}
        style={{
          borderRadius: 8,
          backgroundColor: offlineSaveError ? palette.warningBg : palette.badgeBg,
          paddingHorizontal: 10,
          paddingVertical: 6,
          alignSelf: 'flex-start',
        }}
      >
        <Text
          style={[
            styles.badgeText,
            { color: offlineSaveError ? palette.warning : palette.badgeText },
          ]}
        >
          {offlinePillText}
        </Text>
      </View>

      {rehydratedFromOffline ? (
        <View accessibilityLiveRegion="polite">
          <Text style={[styles.meta, { color: palette.success, fontWeight: '600' }]}>
            {liveNotesText(locale, 'rehydratedNotice')}
          </Text>
        </View>
      ) : null}

      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>{notesHeading}</Text>

      <View style={styles.actionsRow}>
        {momentTags.map((tag) => {
          const tagLabel = momentTagLabel(tag);
          return (
            <Pressable
              key={tag}
              accessibilityRole="button"
              accessibilityLabel={momentTagA11y(tagLabel, currentTimestamp)}
              accessibilityState={{ disabled: controlsDisabled }}
              disabled={controlsDisabled}
              onPress={() => onAddMomentBookmark(tag)}
              style={{
                minHeight: 48,
                minWidth: 48,
                flexGrow: 1,
                flexBasis: '45%',
                borderRadius: 10,
                borderWidth: 1,
                borderColor: palette.primary,
                backgroundColor: palette.background,
                paddingHorizontal: 12,
                paddingVertical: 10,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: controlsDisabled ? 0.55 : 1,
              }}
            >
              <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                {tagLabel}
              </Text>
            </Pressable>
          );
        })}

        {EXTRA_LIVE_MOMENT_TAGS.map((tag) => {
          const tagLabel = liveMomentTagLabel(tag, locale);
          return (
            <Pressable
              key={tag}
              accessibilityRole="button"
              accessibilityLabel={liveNotesText(locale, 'tagA11y', {
                tag: tagLabel,
                time: currentTimestamp,
              })}
              accessibilityState={{ disabled: controlsDisabled }}
              disabled={controlsDisabled}
              onPress={() => onAddExtraMomentBookmark(tag)}
              style={{
                minHeight: 48,
                minWidth: 48,
                flexGrow: 1,
                flexBasis: '45%',
                borderRadius: 10,
                borderWidth: 1,
                borderColor: tag === 'risk' ? palette.warning : palette.primary,
                backgroundColor: palette.background,
                paddingHorizontal: 12,
                paddingVertical: 10,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: controlsDisabled ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '600',
                  color: tag === 'risk' ? palette.warning : palette.primary,
                }}
              >
                {tagLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {momentFeedback ? (
        <View accessibilityLiveRegion="polite">
          <Text style={[styles.meta, { color: palette.success, fontWeight: '600' }]}>
            {momentFeedback}
          </Text>
        </View>
      ) : null}

      <SecondaryButton
        label={bookmarkButtonLabel}
        accessibilityLabel={bookmarkButtonA11y}
        disabled={bookmarkDisabled}
        onPress={onAddBookmark}
      />

      <View style={styles.actionsRow}>
        {helperButtons.map((helper) => (
          <Pressable
            key={helper.kind}
            accessibilityRole="button"
            accessibilityLabel={helper.a11y}
            accessibilityState={{ disabled: controlsDisabled }}
            disabled={controlsDisabled}
            onPress={() => onApplyDraftHelper(helper.kind)}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.background,
              paddingHorizontal: 12,
              paddingVertical: 10,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
              {helper.label}
            </Text>
          </Pressable>
        ))}
      </View>

      <TextInput
        accessibilityLabel={quickNoteLabel}
        value={noteDraft}
        onChangeText={onChangeNoteDraft}
        maxLength={NOTES_APPEND_TEXT_MAX}
        placeholder={quickNotePlaceholder}
        placeholderTextColor={palette.muted}
        returnKeyType="done"
        onSubmitEditing={onAddQuickNote}
        style={[
          styles.input,
          { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
        ]}
      />

      <SecondaryButton
        label={addNoteButtonLabel}
        disabled={bookmarkDisabled || sanitizedDraftLength === 0}
        onPress={onAddQuickNote}
      />

      {noteError ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="warn">
            <Body tone="warning">{noteError}</Body>
          </Banner>
        </View>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>{notesCounterText}</Text>

      {lastRemovedNote ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.row,
            {
              borderWidth: 1,
              borderColor: palette.border,
              borderRadius: 10,
              backgroundColor: palette.background,
              paddingHorizontal: 12,
              paddingVertical: 8,
            },
          ]}
        >
          <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
            {liveNotesText(locale, 'undoNotice', {
              time: formatNoteTimestamp(lastRemovedNote.note.elapsedSeconds),
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={liveNotesText(locale, 'undoButtonA11y', {
              time: formatNoteTimestamp(lastRemovedNote.note.elapsedSeconds),
            })}
            accessibilityState={{ disabled: controlsDisabled }}
            disabled={controlsDisabled}
            onPress={onUndoRemoveNote}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.primary,
              backgroundColor: palette.primary,
              paddingHorizontal: 14,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: controlsDisabled ? 0.55 : 1,
            }}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primaryText }}>
              {liveNotesText(locale, 'undoButton')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {allEntries.length > 0 ? (
        <View style={{ gap: 8, paddingTop: 4 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {liveNotesText(locale, 'timelineHeading')}
          </Text>

          <View style={styles.actionsRow}>
            {(['all', ...LIVE_NOTE_CATEGORIES] as const).map((filterKey) => {
              const count = categoryCounts[filterKey];
              const selected = activeFilter === filterKey;
              const baseLabel =
                filterKey === 'all'
                  ? liveNotesText(locale, 'filter.all', { count: String(count) })
                  : liveNotesText(locale, 'filter.category', {
                      label: liveNoteCategoryLabel(filterKey, locale),
                      count: String(count),
                    });
              const a11yCategory =
                filterKey === 'all'
                  ? locale === 'en'
                    ? 'All'
                    : 'Tất cả'
                  : liveNoteCategoryLabel(filterKey, locale);
              return (
                <Pressable
                  key={filterKey}
                  accessibilityRole="button"
                  accessibilityLabel={liveNotesText(locale, 'filter.a11y', {
                    label: a11yCategory,
                    count: String(count),
                  })}
                  accessibilityState={{ selected }}
                  onPress={() => onChangeFilter(filterKey)}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: selected ? palette.primary : palette.border,
                    backgroundColor: selected ? palette.primary : palette.background,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: selected ? palette.primaryText : palette.text,
                    }}
                  >
                    {baseLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {visibleEntries.length === 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {liveNotesText(locale, 'timelineEmptyFilter')}
            </Text>
          ) : (
            <View style={{ gap: 6 }}>
              {visibleEntries.map((entry) => (
                <View
                  key={`live-note-${entry.index}-${entry.elapsedSeconds}`}
                  style={{
                    borderWidth: 1,
                    borderColor: palette.border,
                    borderRadius: 10,
                    backgroundColor: palette.background,
                    padding: 10,
                    gap: 6,
                  }}
                >
                  <View style={styles.row}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1 }}>
                      <View
                        style={[
                          styles.badge,
                          { backgroundColor: palette.badgeBg },
                        ]}
                      >
                        <Text style={[styles.badgeText, { color: palette.badgeText }]}>
                          {entry.timestampLabel}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.badge,
                          {
                            backgroundColor:
                              entry.category === 'risk' ? palette.warningBg : palette.surface,
                            borderWidth: 1,
                            borderColor:
                              entry.category === 'risk' ? palette.warning : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.badgeText,
                            {
                              color:
                                entry.category === 'risk' ? palette.warning : palette.text,
                            },
                          ]}
                        >
                          {entry.categoryLabel}
                        </Text>
                      </View>
                    </View>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={liveNotesText(locale, 'removeButtonA11y', {
                        time: entry.timestampLabel,
                        summary: entry.cleanText || entry.categoryLabel,
                      })}
                      accessibilityState={{ disabled: controlsDisabled }}
                      disabled={controlsDisabled}
                      onPress={() => onRemoveNoteAt(entry.index)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        paddingHorizontal: 12,
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: controlsDisabled ? 0.55 : 1,
                      }}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: palette.danger }}>
                        {liveNotesText(locale, 'removeButton')}
                      </Text>
                    </Pressable>
                  </View>

                  <Text style={[styles.meta, { color: palette.text }]}>{entry.canonicalLine}</Text>
                </View>
              ))}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function LiveRecordingNotesPanel(props: LiveRecordingNotesPanelProps): ReactElement {
  const palette = usePalette();
  return renderLiveRecordingNotesPanel({ ...props, palette });
}
