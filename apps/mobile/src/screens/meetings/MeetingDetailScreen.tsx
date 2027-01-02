// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting detail screen: published minutes (summary, decisions, action items), AI-off and tainted-draft notices, and explicit one-tap action-item acceptance (issue #4889, Slice 3a).

import { type QueryKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Alert,
  Clipboard,
  Pressable,
  RefreshControl,
  ScrollView,
  type ScrollViewInstance,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { KeyValue } from '../../auth/vault.ts';
import { normalizeServerUrl } from '../../config.ts';
import {
  buildMobilePostStripModel,
  MEETING_DETAIL_MOBILE_TABS,
  meetingDetailMobileTabLabelKey,
  resolveInitialMobileMeetingTab,
  resolveMobilePostStripJumpFlags,
  type MeetingDetailMobileTab,
  type MobilePostStripActionKind,
} from '../../lib/meeting-detail-sections.ts';
import {
  AUDIO_SKIP_SECONDS,
  clampAudioSeconds,
  type MeetingAudioActionResult,
  type MeetingAudioLoadTarget,
  type MeetingAudioPlayerPort,
} from '../../platform/audio-player.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, deviceAudioPlayer, meetingsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  acceptCleanMeetingActionItems,
  acceptMeetingActionItem,
  addMeetingHighlight,
  createMeetingActionItem,
  deleteMeetingActionItem,
  downloadMeetingTranscriptExport,
  draftVoiceCues,
  editMeetingActionItem,
  loadMeetingDetail,
  loadMeetingHighlights,
  loadMeetingOrgMembers,
  loadMeetingTranscript,
  removeMeetingHighlight,
  renameMeetingTitle,
  setMeetingPlace,
  type LoadedMeetingDetail,
  type MeetingActionFailureReason,
} from './actions.ts';
import type { CachedMeetingDetail } from './cache.ts';
import {
  evaluateMobileClipBound,
  type ActiveMobileAudioClip,
  type MobileAudioClipRange,
} from './clips.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { ActionItemForm, actionItemFormErrorText } from './ActionItemForm.tsx';
import { AskVyMeetingCard, type AskVyCitationTarget } from './AskVyMeetingCard.tsx';
import { AudioMiniPlayerCard } from './AudioMiniPlayerCard.tsx';
import { CatchUpCard } from './CatchUpCard.tsx';
import { ChatRecapModal } from './ChatRecapModal.tsx';
import { DraftMinutesCard, type RefreshedMeetingDraftState } from './DraftMinutesCard.tsx';
import { DraftWordReplaceModal } from './DraftWordReplaceModal.tsx';
import { FollowupEmailModal } from './FollowupEmailModal.tsx';
import { FollowupRepliesCard } from './FollowupRepliesCard.tsx';
import {
  canMarkTranscriptLine,
  covers,
  ownSingleAt,
  secondOf,
  type MeetingHighlights,
} from './highlights.ts';
import {
  buildCachedMomentItemsFromHighlights,
  buildCachedMomentItemsFromNotes,
  resolveInitialSeekJumpTarget,
} from './instant-search-model.ts';
import { getRegisteredMomentsSearchCache } from './moments-search-cache.ts';
import { MeetingBriefCard } from './MeetingBriefCard.tsx';
import { MeetingChaptersCard } from './MeetingChaptersCard.tsx';
import { MeetingContextHistoryCard } from './MeetingContextHistoryCard.tsx';
import { MeetingEcosystemSyncCard } from './MeetingEcosystemSyncCard.tsx';
import { MeetingHighlightsCard } from './MeetingHighlightsCard.tsx';
import { MeetingLabelsCard } from './MeetingLabelsCard.tsx';
import { MeetingLinksCard } from './MeetingLinksCard.tsx';
import { MeetingDetailActionTriageStrip } from './MeetingDetailActionTriageStrip.tsx';
import { MeetingDetailContextBridgeStrip } from './MeetingDetailContextBridgeStrip.tsx';
import {
  buildContextBridgeEntityWebPath,
  getDetailBridgeTriageCopy,
  selectVisibleActionItemsForTriage,
  shouldSurfaceActionSectionNotice,
  type ActionTriageFilter,
  type CachedMeetingLink,
  type ContextBridgeEntityKind,
} from './detail-bridge-triage-model.ts';
import { MeetingNotesCard } from './MeetingNotesCard.tsx';
import { MeetingRedactionModal } from './MeetingRedactionModal.tsx';
import { MeetingSettingsCard } from './MeetingSettingsCard.tsx';
import { MeetingTrackerHitsCard } from './MeetingTrackerHitsCard.tsx';
import { MeetingTranscriptEditModal } from './MeetingTranscriptEditModal.tsx';
import { MinutesExportShareModal } from './MinutesExportShareModal.tsx';
import { canOpenMinutesExport } from './minutes-export-sheet.ts';
import { reelText } from './i18n-reel-export.ts';
import { MinutesLinkCard } from './MinutesLinkCard.tsx';
import { MinutesTranslationCard } from './MinutesTranslationCard.tsx';
import { NextMeetingCard } from './NextMeetingCard.tsx';
import { OverdueReminderCard } from './OverdueReminderCard.tsx';
import { PostMeetingQuickFollowupBar } from './PostMeetingQuickFollowupBar.tsx';
import {
  planAutoFollowScroll,
  resetFocusedSegmentYForJump,
  resetSegmentYMapForJump,
  resolveManualSeekScrollTarget,
  resolveSkipBaseSeconds,
  scopeAudioSnapshotForMeeting,
  willFocusedSegmentLayoutChange,
  type AutoFollowScrollPlan,
} from './playback-sync.ts';
import { SeriesFollowThroughCard } from './SeriesFollowThroughCard.tsx';
import { SmartShareAudienceCard } from './SmartShareAudienceCard.tsx';
import { SpeakerRenameModal } from './SpeakerRenameModal.tsx';
import { SpeakingStyleCard } from './SpeakingStyleCard.tsx';
import { MobileCallScorecardCard } from './MobileCallScorecardCard.tsx';
import {
  buildScorecardTranscriptSignature,
  readScorecardLinksFromQueryClient,
  subscribeScorecardLinksCache,
} from './sme-templates-scorecard-model.ts';
import { filterCounts, LINE_FILTERS, type LineFilter } from './transcript-filters.ts';
import {
  aggregateSpeakers,
  clampMatchIndex,
  copyOrShareQuoteText,
  filterTranscriptSegmentsCombined,
  foldSegmentWords,
  formatTranscriptQuote,
  hasActiveTranscriptFilters,
  markTranscriptMatches,
  parseSearchTerms,
  stepMatchIndex,
} from './transcript-search.ts';
import {
  actionItemAssigneeSignature,
  attendeeOptionIds,
  buildActionItemCreatePayload,
  buildActionItemEditPayload,
  buildMeetingWebPath,
  buildTranscriptContentSignature,
  buildTranscriptSharePayload,
  buildTranscriptWindow,
  canBulkReplaceDraftTranscript,
  canCorrectDraftTranscriptSegment,
  canCreateActionItem,
  canDeleteActionItem,
  canDraftVoiceCues,
  canEditActionItem,
  canEditMeetingPlace,
  canExportMeetingTranscript,
  canManageMeetingMinutesLinks,
  canOpenMeetingChatRecap,
  canOpenMeetingFollowup,
  canRenameMeeting,
  canRenameMeetingSpeaker,
  canReviewMeetingRedaction,
  canShowFollowupReplies,
  canShowMeetingAskVy,
  canShowMeetingAudioPlayer,
  clearRevokedMeetingsQueries,
  collectDistinctSpeakerLabels,
  countSpeakerLines,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  findActiveSegmentIndex,
  findChapterTranscriptSegmentIndex,
  findNearestTranscriptSegmentIndex,
  formatActionItemDue,
  formatMeetingDateTime,
  formatMeetingDuration,
  formatPublishedMinutesForShare,
  formatTranscriptClock,
  invalidateMeetingQueriesAfterTranscriptCorrect,
  ITEMS_PER_MEETING_MAX,
  MEETING_PLACE_MAX,
  MEETING_TITLE_MAX,
  meetingStatusLabelKey,
  meetingVisibilityLabelKey,
  MOBILE_TRANSCRIPT_EXPORT_FORMATS,
  resolveActionItemAcceptState,
  resolveActionItemEditReload,
  resolveCitationJumpAction,
  resolveFocusedSegmentId,
  resolveMeetingMinutesView,
  resolveNextSelectedSeatId,
  safeMeetingErrorKey,
  selectCleanActionItems,
  shouldCloseMeetingEditors,
  TRANSCRIPT_WINDOW_STEP,
  updateMeetingPlaceInCaches,
  updateMeetingTitleInCaches,
  updateTranscriptSearchSpeakerCache,
  validateMeetingPlace,
  validateMeetingRenameTitle,
  type ActionItemEditBaseline,
  type ActionItemEditDraft,
  type ChartPosition,
  type MeetingActionItem,
  type MeetingChapters,
  type MeetingDetail,
  type MeetingFollowupSent,
  type MeetingListItem,
  type MeetingResults,
  type MeetingTranscript,
  type MeetingTranscriptRedacted,
  type MeetingTranscriptSegment,
  type MobileTranscriptExportFormat,
  type OrgMemberSummary,
  type VoiceCueDraftedResult,
} from './model.ts';

export function sanitizeMeetingShareTitle(raw: unknown): string {
  return sanitizeHermesDisplayLine(raw);
}

interface MeetingDetailScreenProps {
  meetingId: string;
  initialMeeting?: MeetingListItem | null;
  initialSegmentId?: string | null;
  initialSearchQuery?: string | null;
  initialSeekSeconds?: number | null;
  initialSummaryRunId?: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly?: boolean;
  onBack: () => void;
  onOpenMeeting?: (meetingId: string) => void;
  onOpenApprovals?: () => void;
  onMeetingNotFound?: (meetingId: string) => void;
  onMeetingRenamed?: (meetingId: string, title: string) => void;
  sharePort?: SharePort;
  audioPlayerPort?: MeetingAudioPlayerPort;
  recipeStorage?: KeyValue;
}

type ActionItemEditSubmitOutcome =
  | { ok: true }
  | { ok: false; conflict: boolean; lockedOut: boolean; message: string };

function ActionItemCard(props: {
  item: MeetingActionItem;
  isRecorder: boolean;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  isSessionReadOnly: boolean;
  chartPositions: readonly ChartPosition[];
  readers: readonly string[];
  recorderUserId: string | null;
  orgMembers: readonly OrgMemberSummary[];
  busy: boolean;
  deleting: boolean;
  bulkLocked: boolean;
  forceCloseSignal: number;
  feedback: { tone: 'info' | 'danger'; text: string } | null;
  onAccept: (item: MeetingActionItem, positionId: string | null) => void;
  onEditSubmit: (
    item: MeetingActionItem,
    baseline: ActionItemEditBaseline,
    draft: ActionItemEditDraft,
  ) => Promise<ActionItemEditSubmitOutcome>;
  onReloadLatest: () => Promise<MeetingResults | null>;
  onDeletePress: (item: MeetingActionItem) => void;
  onEditingStateChange: (itemId: string, active: boolean) => void;
  onEditorOpenChange?: (itemId: string, open: boolean) => void;
  onSeekTo?: (seconds: number) => void;
}) {
  const {
    item,
    isRecorder,
    role,
    locale,
    isReadOnly,
    isSessionReadOnly,
    chartPositions,
    readers,
    recorderUserId,
    orgMembers,
    busy,
    deleting,
    bulkLocked,
    forceCloseSignal,
    feedback,
    onAccept,
    onEditSubmit,
    onReloadLatest,
    onDeletePress,
    onEditingStateChange,
    onEditorOpenChange,
    onSeekTo,
  } = props;
  const palette = usePalette();
  const state = useMemo(
    () => resolveActionItemAcceptState(item, { role, chartPositions }),
    [item, role, chartPositions],
  );
  const assigneeSig = useMemo(() => actionItemAssigneeSignature(item), [item]);
  const prevAssigneeSigRef = useRef(assigneeSig);
  const [selectedSeatId, setSelectedSeatId] = useState<string | null>(state.preselectedSeatId);

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(item.title);
  const [editWho, setEditWho] = useState(item.who);
  const [editWhoUserId, setEditWhoUserId] = useState<string | null>(item.whoUserId);
  const [editWhen, setEditWhen] = useState(item.when);
  const [editWhenDate, setEditWhenDate] = useState(item.whenDate ?? '');
  const [editBaseline, setEditBaseline] = useState<ActionItemEditBaseline>(() => ({
    title: item.title,
    who: item.who,
    whoUserId: item.whoUserId,
    when: item.when,
    whenDate: item.whenDate,
    basedOn: item.updatedAt,
  }));
  const [editConflict, setEditConflict] = useState(false);
  const [editLockedOut, setEditLockedOut] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [reloadingEdit, setReloadingEdit] = useState(false);
  const [editErrorText, setEditErrorText] = useState<string | null>(null);
  const editSeqRef = useRef(0);
  const prevForceCloseRef = useRef(forceCloseSignal);

  useEffect(() => {
    const assigneeChanged = prevAssigneeSigRef.current !== assigneeSig;
    prevAssigneeSigRef.current = assigneeSig;
    setSelectedSeatId((prev) =>
      resolveNextSelectedSeatId({
        previousSeatId: prev,
        assigneeChanged,
        acceptState: state,
      }),
    );
  }, [assigneeSig, state]);

  useEffect(() => {
    if (prevForceCloseRef.current === forceCloseSignal) return;
    prevForceCloseRef.current = forceCloseSignal;
    editSeqRef.current += 1;
    setEditing(false);
    setEditConflict(false);
    setEditLockedOut(false);
    setSavingEdit(false);
    setReloadingEdit(false);
    setEditErrorText(null);
  }, [forceCloseSignal]);

  const editable = canEditActionItem({
    isRecorder,
    role,
    stage: item.stage,
    status: item.status,
    isReadOnly: isSessionReadOnly,
  });
  const canStartEdit = editable && !isReadOnly;
  const deletable = canDeleteActionItem({
    isRecorder,
    role,
    stage: item.stage,
    status: item.status,
    isReadOnly,
  });
  const effectiveLockedOut = editLockedOut || (editing && !editable);

  const isInlineEditActive = (editing && !effectiveLockedOut) || savingEdit || reloadingEdit;
  const isEditorMounted = editing || savingEdit || reloadingEdit;
  useEffect(() => {
    onEditingStateChange(item.id, isInlineEditActive);
  }, [item.id, isInlineEditActive, onEditingStateChange]);

  useEffect(() => () => onEditingStateChange(item.id, false), [item.id, onEditingStateChange]);

  useEffect(() => {
    onEditorOpenChange?.(item.id, isEditorMounted);
  }, [item.id, isEditorMounted, onEditorOpenChange]);

  useEffect(() => () => onEditorOpenChange?.(item.id, false), [item.id, onEditorOpenChange]);

  const editAttendeeOptions = useMemo(
    () =>
      attendeeOptionIds(
        readers,
        recorderUserId,
        editing ? editBaseline.whoUserId : item.whoUserId,
      ),
    [readers, recorderUserId, editing, editBaseline.whoUserId, item.whoUserId],
  );

  function handleStartEdit() {
    if (!canStartEdit || busy || deleting || bulkLocked) return;
    editSeqRef.current += 1;
    setEditTitle(item.title);
    setEditWho(item.who);
    setEditWhoUserId(item.whoUserId);
    setEditWhen(item.when);
    setEditWhenDate(item.whenDate ?? '');
    setEditBaseline({
      title: item.title,
      who: item.who,
      whoUserId: item.whoUserId,
      when: item.when,
      whenDate: item.whenDate,
      basedOn: item.updatedAt,
    });
    setEditConflict(false);
    setEditLockedOut(false);
    setSavingEdit(false);
    setReloadingEdit(false);
    setEditErrorText(null);
    setEditing(true);
  }

  function handleCancelEdit() {
    if (savingEdit || reloadingEdit) return;
    editSeqRef.current += 1;
    setEditing(false);
    setEditConflict(false);
    setEditLockedOut(false);
    setEditErrorText(null);
  }

  async function handleSubmitEdit() {
    if (savingEdit || reloadingEdit || isSessionReadOnly || !editable || editConflict || editLockedOut) {
      return;
    }
    const draft: ActionItemEditDraft = {
      title: editTitle,
      who: editWho,
      whoUserId: editWhoUserId,
      when: editWhen,
      whenDate: editWhenDate,
    };
    const built = buildActionItemEditPayload({
      itemId: item.id,
      baseline: editBaseline,
      draft,
    });
    if (!built.ok) {
      setEditErrorText(actionItemFormErrorText(built.reason));
      return;
    }
    if (!built.payload) {
      setEditing(false);
      setEditErrorText(null);
      return;
    }

    const seq = ++editSeqRef.current;
    setSavingEdit(true);
    setEditErrorText(null);
    try {
      const outcome = await onEditSubmit(item, editBaseline, draft);
      if (editSeqRef.current !== seq) return;
      if (!outcome.ok) {
        setEditConflict(outcome.conflict);
        setEditLockedOut(outcome.lockedOut);
        setEditErrorText(outcome.message);
        return;
      }
      setEditConflict(false);
      setEditLockedOut(false);
      setEditErrorText(null);
      setEditing(false);
    } finally {
      if (editSeqRef.current === seq) {
        setSavingEdit(false);
      }
    }
  }

  async function handleReloadLatest() {
    if (savingEdit || reloadingEdit || isSessionReadOnly) return;
    const seq = ++editSeqRef.current;
    setReloadingEdit(true);
    try {
      const refreshedResults = await onReloadLatest();
      if (editSeqRef.current !== seq) return;
      const resolved = resolveActionItemEditReload({
        refreshedResults,
        itemId: item.id,
        isRecorder,
        role,
        isReadOnly: isSessionReadOnly,
      });
      if (resolved.kind === 'preserve-transient-error') {
        setEditErrorText(t('meetings.detail.actionItem.reloadError'));
        return;
      }
      if (resolved.kind === 'missing-on-server') {
        setEditConflict(false);
        setEditLockedOut(true);
        setEditErrorText(t('meetings.detail.actionItem.error.deletedOnServer'));
        return;
      }
      if (resolved.kind === 'locked') {
        setEditConflict(false);
        setEditLockedOut(true);
        setEditErrorText(t('meetings.detail.actionItem.error.locked'));
        return;
      }
      setEditTitle(resolved.draft.title);
      setEditWho(resolved.draft.who);
      setEditWhoUserId(resolved.draft.whoUserId);
      setEditWhen(resolved.draft.when);
      setEditWhenDate(resolved.draft.whenDate);
      setEditBaseline(resolved.baseline);
      setEditConflict(false);
      setEditLockedOut(false);
      setEditErrorText(null);
    } finally {
      if (editSeqRef.current === seq) {
        setReloadingEdit(false);
      }
    }
  }

  const clockLabel = formatTranscriptClock(item.transcriptSeconds);
  const seekTargetSeconds =
    typeof item.transcriptSeconds === 'number' && Number.isFinite(item.transcriptSeconds)
      ? item.transcriptSeconds
      : null;
  const dueLabel = formatActionItemDue(item, locale);
  const preselectedSeat =
    state.preselectedSeatId
      ? state.offeredSeats.find((s) => s.id === state.preselectedSeatId) ?? null
      : null;
  const effectiveEditError =
    editLockedOut
      ? (editErrorText ?? t('meetings.detail.actionItem.error.locked'))
      : editing && !editable
        ? t('meetings.detail.actionItem.error.locked')
        : editErrorText;

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
        },
      ]}
    >
      <View style={styles.row}>
        <View style={styles.actionsRow}>
          {item.stage === 'draft' ? <Badge label={t('meetings.detail.draftBadge')} tone="warn" /> : null}
          {item.tainted ? <Badge label={t('meetings.detail.taintedBadge')} tone="warn" /> : null}
          {state.isAccepted ? <Badge label={t('meetings.detail.acceptedBadge')} tone="success" /> : null}
          {clockLabel ? (
            onSeekTo && seekTargetSeconds !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('meetings.detail.audio.seekToA11y', { time: clockLabel })}
                onPress={() => onSeekTo(seekTargetSeconds)}
                style={{
                  minHeight: 48,
                  minWidth: 48,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.badgeBg,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: '700',
                    fontVariant: ['tabular-nums'],
                    color: palette.badgeText,
                  }}
                >
                  {`[${clockLabel}]`}
                </Text>
              </Pressable>
            ) : (
              <Badge label={clockLabel} tone="info" />
            )
          ) : null}
        </View>
      </View>

      {editing ? (
        <ActionItemForm
          mode="edit"
          title={editTitle}
          who={editWho}
          whoUserId={editWhoUserId}
          when={editWhen}
          whenDate={editWhenDate}
          attendeeOptions={editAttendeeOptions}
          orgMembers={orgMembers}
          busy={savingEdit}
          reloading={reloadingEdit}
          isReadOnly={isSessionReadOnly}
          showReload={editConflict && editable && !effectiveLockedOut}
          lockedOut={effectiveLockedOut}
          errorText={effectiveEditError}
          onChangeTitle={(val) => {
            setEditTitle(val);
            if (!editConflict) setEditErrorText(null);
          }}
          onChangeWho={(val) => {
            setEditWho(val);
            if (!editConflict) setEditErrorText(null);
          }}
          onChangeWhoUserId={(val) => {
            setEditWhoUserId(val);
            if (!editConflict) setEditErrorText(null);
          }}
          onChangeWhen={(val) => {
            setEditWhen(val);
            if (!editConflict) setEditErrorText(null);
          }}
          onChangeWhenDate={(val) => {
            setEditWhenDate(val);
            if (!editConflict) setEditErrorText(null);
          }}
          onSubmit={() => void handleSubmitEdit()}
          onCancel={handleCancelEdit}
          onReloadLatest={() => void handleReloadLatest()}
        />
      ) : (
        <>
          <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

          {item.who.trim() ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('meetings.detail.whoLabel', { who: item.who.trim() })}
            </Text>
          ) : null}

          {dueLabel ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('meetings.detail.whenLabel', { when: dueLabel })}
            </Text>
          ) : null}

          {item.flags.includes('contact_in_title') || item.flags.includes('asked_aloud') ? (
            <View style={styles.actionsRow}>
              {item.flags.includes('contact_in_title') ? (
                <Badge label={t('meetings.detail.flagContact')} tone="warn" />
              ) : null}
              {item.flags.includes('asked_aloud') ? (
                <Badge label={t('meetings.detail.flagAskedAloud')} tone="info" />
              ) : null}
            </View>
          ) : null}

          {!state.isAccepted ? (
            !state.canAcceptRole ? (
              <Body tone="muted">{t('meetings.detail.viewerReadOnly')}</Body>
            ) : isReadOnly ? (
              <Body tone="muted">{t('meetings.detail.offlineReadOnly')}</Body>
            ) : (
              <View style={{ gap: 8, marginTop: 4 }}>
                {preselectedSeat ? (
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('meetings.detail.seatLabel', { seat: preselectedSeat.title })}
                  </Text>
                ) : state.selectableSeats.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.detail.pickSeatHint')}</Text>
                    <View style={styles.actionsRow}>
                      {state.selectableSeats.map((seat) => {
                        const selected = selectedSeatId === seat.id;
                        return (
                          <Pressable
                            key={seat.id}
                            accessibilityRole="button"
                            accessibilityLabel={seat.title}
                            accessibilityState={{ selected }}
                            disabled={busy || deleting || bulkLocked}
                            onPress={() => setSelectedSeatId(seat.id)}
                            style={{
                              minHeight: 48,
                              minWidth: 48,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: selected ? palette.primary : palette.border,
                              backgroundColor: selected ? palette.primary : palette.background,
                              paddingHorizontal: 12,
                              alignItems: 'center',
                              justifyContent: 'center',
                              opacity: busy || deleting || bulkLocked ? 0.55 : 1,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 14,
                                fontWeight: '600',
                                color: selected ? palette.primaryText : palette.text,
                              }}
                            >
                              {seat.title}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : (
                  <Body tone="muted">{t('meetings.detail.noSeatAvailable')}</Body>
                )}

                <PrimaryButton
                  label={busy ? t('meetings.detail.accepting') : t('meetings.detail.acceptButton')}
                  accessibilityLabel={t('meetings.detail.acceptA11y', { title: item.title })}
                  busy={busy}
                  disabled={busy || deleting || bulkLocked || !selectedSeatId || item.title.trim().length === 0}
                  onPress={() => onAccept(item, selectedSeatId)}
                />
              </View>
            )
          ) : null}

          {canStartEdit || deletable ? (
            <View style={styles.actionsRow}>
              {canStartEdit ? (
                <SecondaryButton
                  label={t('meetings.detail.actionItem.editButton')}
                  accessibilityLabel={t('meetings.detail.actionItem.editA11y', { title: item.title })}
                  disabled={busy || deleting || bulkLocked}
                  onPress={handleStartEdit}
                />
              ) : null}
              {deletable ? (
                <SecondaryButton
                  label={
                    deleting
                      ? t('meetings.detail.actionItem.deleting')
                      : t('meetings.detail.actionItem.deleteButton')
                  }
                  accessibilityLabel={t('meetings.detail.actionItem.deleteA11y', { title: item.title })}
                  busy={deleting}
                  disabled={busy || deleting || bulkLocked}
                  onPress={() => onDeletePress(item)}
                />
              ) : null}
            </View>
          ) : null}
        </>
      )}

      {feedback ? (
        <View
          accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
          {...(feedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
        >
          <Banner tone={feedback.tone === 'danger' ? 'danger' : 'info'}>
            <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
          </Banner>
        </View>
      ) : null}
    </View>
  );
}

export function MeetingDetailScreen(props: MeetingDetailScreenProps) {
  const {
    meetingId,
    initialMeeting,
    initialSegmentId = null,
    initialSearchQuery = null,
    initialSeekSeconds = null,
    initialSummaryRunId = null,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly = false,
    onBack,
    onOpenMeeting,
    onOpenApprovals,
    onMeetingNotFound,
    onMeetingRenamed,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const momentsCache = getRegisteredMomentsSearchCache();
  const hasUserId = Boolean(userId && userId.trim().length > 0);
  const targetSeekSeconds =
    typeof initialSeekSeconds === 'number' &&
    Number.isFinite(initialSeekSeconds) &&
    initialSeekSeconds >= 0
      ? initialSeekSeconds
      : null;

  const [activeTab, setActiveTab] = useState<MeetingDetailMobileTab>(() =>
    targetSeekSeconds !== null
      ? 'transcript'
      : resolveInitialMobileMeetingTab(isValidUuid(initialSegmentId) ? initialSegmentId : null),
  );
  const [cachedDetail, setCachedDetail] = useState<CachedMeetingDetail | null>(null);
  const [cachedListLinks, setCachedListLinks] = useState<readonly CachedMeetingLink[] | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [actionTriageFilter, setActionTriageFilter] = useState<ActionTriageFilter>('all');
  const actionTriageFilterRef = useRef<ActionTriageFilter>(actionTriageFilter);
  actionTriageFilterRef.current = actionTriageFilter;
  const [acceptingItemId, setAcceptingItemId] = useState<string | null>(null);
  const [bulkAccepting, setBulkAccepting] = useState(false);
  const [itemFeedback, setItemFeedback] = useState<Record<string, { tone: 'info' | 'danger'; text: string }>>({});
  const [bulkFeedback, setBulkFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);
  const [extraBefore, setExtraBefore] = useState(0);
  const [extraAfter, setExtraAfter] = useState(0);
  const [jumpToken, setJumpToken] = useState(0);
  const [autoFollow, setAutoFollow] = useState(true);
  const [activeClip, setActiveClip] = useState<ActiveMobileAudioClip | null>(null);
  const [windowAnchorSegmentId, setWindowAnchorSegmentId] = useState<string | null>(null);
  const [summaryRunId, setSummaryRunId] = useState<string | null>(
    isValidUuid(initialSummaryRunId) ? initialSummaryRunId : null,
  );
  const [citedSegmentId, setCitedSegmentId] = useState<string | null>(null);
  const [pendingCitation, setPendingCitation] = useState<AskVyCitationTarget | null>(null);
  const [citationNotice, setCitationNotice] = useState<{ kind: 'loading' | 'offline' | 'error' | 'empty' } | null>(null);
  const [retryingTranscript, setRetryingTranscript] = useState(false);
  const [renameTargetLabel, setRenameTargetLabel] = useState<string | null>(null);
  const [speakerFeedback, setSpeakerFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [renamingPending, setRenamingPending] = useState(false);
  const [renameErrorText, setRenameErrorText] = useState<string | null>(null);
  const clipBoundGuardRef = useRef<string | null>(null);
  const clipSeekSeqRef = useRef(0);
  const clipSeekPendingSeqRef = useRef(0);
  const [renameSuccessNotice, setRenameSuccessNotice] = useState<string | null>(null);
  const [editingPlace, setEditingPlace] = useState(false);
  const [placeDraft, setPlaceDraft] = useState('');
  const [placePending, setPlacePending] = useState(false);
  const [placeErrorText, setPlaceErrorText] = useState<string | null>(null);
  const [placeStaleError, setPlaceStaleError] = useState(false);
  const [placeSuccessNotice, setPlaceSuccessNotice] = useState<string | null>(null);
  const [voiceCuePending, setVoiceCuePending] = useState(false);
  const [voiceCueFeedback, setVoiceCueFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [createItemOpen, setCreateItemOpen] = useState(false);
  const [creatingItem, setCreatingItem] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createWho, setCreateWho] = useState('');
  const [createWhoUserId, setCreateWhoUserId] = useState<string | null>(null);
  const [createWhen, setCreateWhen] = useState('');
  const [createWhenDate, setCreateWhenDate] = useState('');
  const [createErrorText, setCreateErrorText] = useState<string | null>(null);
  const [activeEditItemIds, setActiveEditItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mountedEditItemIds, setMountedEditItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const triagePinnedItemIds = useMemo(() => {
    if (mountedEditItemIds.size === 0) return activeEditItemIds;
    const merged = new Set(activeEditItemIds);
    for (const id of mountedEditItemIds) merged.add(id);
    return merged;
  }, [activeEditItemIds, mountedEditItemIds]);
  const triagePinnedItemIdsRef = useRef<ReadonlySet<string>>(triagePinnedItemIds);
  triagePinnedItemIdsRef.current = triagePinnedItemIds;
  const [deletingItemId, setDeletingItemId] = useState<string | null>(null);
  const [actionSectionNotice, setActionSectionNotice] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [editorForceCloseSeq, setEditorForceCloseSeq] = useState(0);
  const [activeTranscriptFilter, setActiveTranscriptFilter] = useState<LineFilter | null>(null);
  const [selectedSpeaker, setSelectedSpeaker] = useState<string | null>(null);
  const [transcriptSearchQuery, setTranscriptSearchQuery] = useState('');
  const [activeSearchMatchIndex, setActiveSearchMatchIndex] = useState(0);
  const [searchNavToken, setSearchNavToken] = useState(0);
  const [copiedSegmentId, setCopiedSegmentId] = useState<string | null>(null);
  const [transcriptQuoteFeedback, setTranscriptQuoteFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [togglingHighlightSecond, setTogglingHighlightSecond] = useState<number | null>(null);
  const [highlightFeedback, setHighlightFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [contextJumpSegmentId, setContextJumpSegmentId] = useState<string | null>(null);
  const [exportingTranscriptFormat, setExportingTranscriptFormat] =
    useState<MobileTranscriptExportFormat | null>(null);
  const [transcriptExportFeedback, setTranscriptExportFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [editingSegment, setEditingSegment] = useState<MeetingTranscriptSegment | null>(null);
  const [lineEditFeedback, setLineEditFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [wordReplaceModalOpen, setWordReplaceModalOpen] = useState(false);
  const [transcriptEditRevision, setTranscriptEditRevision] = useState(0);
  const [redactionRevision, setRedactionRevision] = useState(0);
  const [wordReplaceFeedback, setWordReplaceFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [redactionModalOpen, setRedactionModalOpen] = useState(false);
  const [chatRecapModalOpen, setChatRecapModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [followupModalOpen, setFollowupModalOpen] = useState(false);
  const [followupSentNotice, setFollowupSentNotice] = useState<string | null>(null);
  const [lastRedactedSummary, setLastRedactedSummary] =
    useState<MeetingTranscriptRedacted | null>(null);
  const lastUnavailableCitationRef = useRef<AskVyCitationTarget | null>(null);
  const transcriptExportActingRef = useRef(false);
  const highlightActingRef = useRef(false);
  const copiedQuoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeAudioPort = props.audioPlayerPort ?? deviceAudioPlayer;
  const rawAudioSnapshot = useSyncExternalStore(activeAudioPort.subscribe, activeAudioPort.snapshot);
  const audioSnapshot = useMemo(
    () => scopeAudioSnapshotForMeeting(rawAudioSnapshot, meetingId),
    [rawAudioSnapshot, meetingId],
  );

  const activeSharePort = useMemo(
    () =>
      props.sharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [props.sharePort],
  );

  const mountedRef = useRef(true);
  const acceptingItemRef = useRef<string | null>(null);
  const acceptingSeqRef = useRef(0);
  const deletingItemRef = useRef<string | null>(null);
  const openWebActingRef = useRef(false);
  const openWebSeqRef = useRef(0);
  const shareMinutesActingRef = useRef(false);
  const shareMinutesSeqRef = useRef(0);
  const confirmAlertOpenRef = useRef(false);
  const confirmAlertSeqRef = useRef(0);
  const latestActionCallbacksRef = useRef<{
    executeBulkAccept: () => Promise<void>;
    executeDeleteActionItem: (item: MeetingActionItem) => Promise<void>;
  }>({
    executeBulkAccept: async () => undefined,
    executeDeleteActionItem: async () => undefined,
  });
  const renameActingRef = useRef(false);
  const renameSeqRef = useRef(0);
  const placeActingRef = useRef(false);
  const placeSeqRef = useRef(0);
  const voiceCueActingRef = useRef(false);
  const voiceCueSeqRef = useRef(0);
  const createActingRef = useRef(false);
  const createSeqRef = useRef(0);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scrollViewRef = useRef<ScrollViewInstance | null>(null);
  const transcriptPanelYRef = useRef<number | null>(null);
  const transcriptCardYRef = useRef<number | null>(null);
  const segmentListYRef = useRef<number | null>(null);
  const focusedSegmentYRef = useRef<number | null>(null);
  const segmentYMapRef = useRef<Record<string, number>>({});
  const followupPanelYRef = useRef<number | null>(null);
  const nextMeetingCardYRef = useRef<number | null>(null);
  const minutesLinkCardYRef = useRef<number | null>(null);
  const linksCardYRef = useRef<number | null>(null);
  const summaryPanelYRef = useRef<number | null>(null);
  const publishedCardYRef = useRef<number | null>(null);
  const publishedBodyYRef = useRef<number | null>(null);
  const decisionsSectionYRef = useRef<number | null>(null);
  const pendingFollowupJumpRef = useRef<'next-meeting' | 'minutes-link' | 'links' | null>(null);
  const lastAutoScrolledIdRef = useRef<string | null>(null);
  const pendingScrollSegmentIdRef = useRef<string | null>(null);
  const lastScrolledYRef = useRef<number | null>(null);
  const userScrolledRef = useRef(false);
  const primedInitialSeekKeyRef = useRef<string | null>(null);
  const scrolledInitialSeekKeyRef = useRef<string | null>(null);

  const resetRenameEditor = useCallback(() => {
    renameActingRef.current = false;
    renameSeqRef.current += 1;
    setRenamingTitle(false);
    setTitleDraft('');
    setRenamingPending(false);
    setRenameErrorText(null);
  }, []);

  const resetPlaceEditor = useCallback(() => {
    placeActingRef.current = false;
    placeSeqRef.current += 1;
    setEditingPlace(false);
    setPlaceDraft('');
    setPlacePending(false);
    setPlaceErrorText(null);
    setPlaceStaleError(false);
  }, []);

  const resetVoiceCueState = useCallback(() => {
    voiceCueActingRef.current = false;
    voiceCueSeqRef.current += 1;
    setVoiceCuePending(false);
    setVoiceCueFeedback(null);
  }, []);

  const resetActionEditors = useCallback(() => {
    createActingRef.current = false;
    createSeqRef.current += 1;
    deletingItemRef.current = null;
    setCreateItemOpen(false);
    setCreatingItem(false);
    setCreateTitle('');
    setCreateWho('');
    setCreateWhoUserId(null);
    setCreateWhen('');
    setCreateWhenDate('');
    setCreateErrorText(null);
    setDeletingItemId(null);
    setActiveEditItemIds(new Set());
    setMountedEditItemIds(new Set());
    setEditorForceCloseSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    openWebActingRef.current = false;
    shareMinutesActingRef.current = false;
    confirmAlertOpenRef.current = false;
    return () => {
      mountedRef.current = false;
      acceptingSeqRef.current += 1;
      openWebActingRef.current = false;
      openWebSeqRef.current += 1;
      shareMinutesActingRef.current = false;
      shareMinutesSeqRef.current += 1;
      confirmAlertOpenRef.current = false;
      confirmAlertSeqRef.current += 1;
      if (copiedQuoteTimerRef.current !== null) {
        clearTimeout(copiedQuoteTimerRef.current);
        copiedQuoteTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const effectScope = { serverUrl, orgSlug, meetingId };
    return () => {
      void activeAudioPort.dispose(effectScope);
    };
  }, [serverUrl, orgSlug, meetingId, activeAudioPort]);

  useEffect(() => {
    let cancelled = false;
    acceptingItemRef.current = null;
    acceptingSeqRef.current += 1;
    openWebActingRef.current = false;
    openWebSeqRef.current += 1;
    shareMinutesActingRef.current = false;
    shareMinutesSeqRef.current += 1;
    confirmAlertOpenRef.current = false;
    confirmAlertSeqRef.current += 1;
    transcriptPanelYRef.current = null;
    transcriptCardYRef.current = null;
    segmentListYRef.current = null;
    focusedSegmentYRef.current = null;
    segmentYMapRef.current = {};
    followupPanelYRef.current = null;
    nextMeetingCardYRef.current = null;
    minutesLinkCardYRef.current = null;
    linksCardYRef.current = null;
    summaryPanelYRef.current = null;
    publishedCardYRef.current = null;
    publishedBodyYRef.current = null;
    decisionsSectionYRef.current = null;
    pendingFollowupJumpRef.current = null;
    lastAutoScrolledIdRef.current = null;
    pendingScrollSegmentIdRef.current = null;
    lastScrolledYRef.current = null;
    userScrolledRef.current = false;
    primedInitialSeekKeyRef.current = null;
    scrolledInitialSeekKeyRef.current = null;
    // initialSegmentId and initialSeekSeconds are synced via the dedicated effect below.
    setActiveTab(
      targetSeekSeconds !== null
        ? 'transcript'
        : resolveInitialMobileMeetingTab(isValidUuid(initialSegmentId) ? initialSegmentId : null),
    );
    setCachedDetail(null);
    setCachedListLinks(null);
    setCacheLoaded(false);
    setActionTriageFilter('all');
    setAcceptingItemId(null);
    setBulkAccepting(false);
    setItemFeedback({});
    setBulkFeedback(null);
    setShareFeedback(null);
    setWebFeedback(null);
    setExtraBefore(0);
    setExtraAfter(0);
    setJumpToken(0);
    setAutoFollow(true);
    setWindowAnchorSegmentId(null);
    setSummaryRunId(isValidUuid(initialSummaryRunId) ? initialSummaryRunId : null);
    setCitedSegmentId(null);
    setPendingCitation(null);
    setCitationNotice(null);
    setRetryingTranscript(false);
    lastUnavailableCitationRef.current = null;
    setRenameTargetLabel(null);
    setSpeakerFeedback(null);
    setEditingSegment(null);
    setLineEditFeedback(null);
    setWordReplaceModalOpen(false);
    setTranscriptEditRevision(0);
    setRedactionRevision(0);
    setWordReplaceFeedback(null);
    setRedactionModalOpen(false);
    setChatRecapModalOpen(false);
    setFollowupModalOpen(false);
    setFollowupSentNotice(null);
    setLastRedactedSummary(null);
    setRenameSuccessNotice(null);
    setPlaceSuccessNotice(null);
    setActionSectionNotice(null);
    transcriptExportActingRef.current = false;
    highlightActingRef.current = false;
    if (copiedQuoteTimerRef.current !== null) {
      clearTimeout(copiedQuoteTimerRef.current);
      copiedQuoteTimerRef.current = null;
    }
    setActiveTranscriptFilter(null);
    setSelectedSpeaker(null);
    setTranscriptSearchQuery('');
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
    setCopiedSegmentId(null);
    setTranscriptQuoteFeedback(null);
    setTogglingHighlightSecond(null);
    setHighlightFeedback(null);
    setContextJumpSegmentId(null);
    setExportingTranscriptFormat(null);
    setTranscriptExportFeedback(null);
    setActiveClip(null);
    clipBoundGuardRef.current = null;
    clipSeekPendingSeqRef.current = 0;
    resetRenameEditor();
    resetPlaceEditor();
    resetVoiceCueState();
    resetActionEditors();

    if (!hasUserId || !userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void meetingsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled) {
          setCachedDetail(snap?.details[meetingId] ?? null);
          const normalizedId = meetingId.toLowerCase();
          const listEntry = Array.isArray(snap?.meetings)
            ? (snap.meetings.find((m) => m.id.toLowerCase() === normalizedId) ?? null)
            : null;
          setCachedListLinks(listEntry?.links ?? null);
          setCacheLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCachedDetail(null);
          setCachedListLinks(null);
          setCacheLoaded(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [serverUrl, orgSlug, userId, meetingId, activeAudioPort, initialSummaryRunId, resetRenameEditor, resetActionEditors]);

  const detailQueryKey = useMemo(
    () => ['meetings', 'detail', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.result.get` is an audited read; keep staleTime long and avoid refetching on window focus.
  const detailQuery = useQuery<LoadedMeetingDetail, Error & { reason?: MeetingActionFailureReason }>({
    queryKey: detailQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingDetail(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, { signal }),
        },
        { meetingId },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        hasUserId &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound === userId &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromQuery(detailQueryKey, startEpoch, activeScope);
        } else if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
            preserveQueryKey: detailQueryKey,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedDetail(null);
            setCachedListLinks(null);
            setActionTriageFilter('all');
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      if (hasUserId && userId) {
        void meetingsCache
          .upsertDetail({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meeting: outcome.value.meeting,
            results: outcome.value.results,
            expectedEpoch: startEpoch,
            signal,
            isSessionStillActive: () => {
              const s = session.state();
              const currentBound = session.boundUserId();
              return (
                hasUserId &&
                s.status === 'active' &&
                !s.readOnly &&
                s.serverUrl === serverUrl &&
                s.orgSlug === orgSlug &&
                currentBound === userId
              );
            },
          })
          .then((saved) => {
            const nextDetail = saved?.details[meetingId] ?? null;
            if (nextDetail && isSameTenantEpoch(activeScope, startEpoch)) {
              setCachedDetail(nextDetail);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    enabled: !isReadOnly && cacheLoaded && hasUserId,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  async function handleOpenWebEntity(kind: ContextBridgeEntityKind, targetId: string) {
    if (!mountedRef.current || openWebActingRef.current || effectiveReadOnly || accessRevoked) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++openWebSeqRef.current;
    openWebActingRef.current = true;
    setWebFeedback(null);
    try {
      const path = buildContextBridgeEntityWebPath(kind, targetId);
      const url = path ? buildWebUrl(serverUrl, orgSlug, path, SERVER_POLICY) : null;
      const allowedOrigin = normalizeServerUrl(serverUrl);
      if (!url || !allowedOrigin) {
        setWebFeedback(t('approvals.outcome.webError'));
        return;
      }
      const ok = await externalBrowser.openWeb(url, allowedOrigin);
      if (!isSameReadableTenantEpoch(activeScope, startEpoch) || openWebSeqRef.current !== seq) {
        return;
      }
      if (!ok) setWebFeedback(t('approvals.outcome.webError'));
    } catch {
      if (isSameReadableTenantEpoch(activeScope, startEpoch) && openWebSeqRef.current === seq) {
        setWebFeedback(t('approvals.outcome.webError'));
      }
    } finally {
      if (scopeRef.current === activeScope && openWebSeqRef.current === seq) {
        openWebActingRef.current = false;
      }
    }
  }

  async function handleOpenWeb() {
    if (!mountedRef.current || openWebActingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++openWebSeqRef.current;
    openWebActingRef.current = true;
    setWebFeedback(null);
    try {
      const path = buildMeetingWebPath(meetingId);
      const url = path ? buildWebUrl(serverUrl, orgSlug, path, SERVER_POLICY) : null;
      const allowedOrigin = normalizeServerUrl(serverUrl);
      if (!url || !allowedOrigin) {
        setWebFeedback(t('approvals.outcome.webError'));
        return;
      }
      const ok = await externalBrowser.openWeb(url, allowedOrigin);
      if (!isSameReadableTenantEpoch(activeScope, startEpoch) || openWebSeqRef.current !== seq) {
        return;
      }
      if (!ok) setWebFeedback(t('approvals.outcome.webError'));
    } catch {
      if (isSameReadableTenantEpoch(activeScope, startEpoch) && openWebSeqRef.current === seq) {
        setWebFeedback(t('approvals.outcome.webError'));
      }
    } finally {
      if (scopeRef.current === activeScope && openWebSeqRef.current === seq) {
        openWebActingRef.current = false;
      }
    }
  }

  async function handleAcceptItem(item: MeetingActionItem, positionId: string | null) {
    if (acceptingItemRef.current !== null) return;
    if (!mountedRef.current || accessRevoked || deletingItemRef.current !== null) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++acceptingSeqRef.current;
    acceptingItemRef.current = item.id;
    setAcceptingItemId(item.id);
    setActionSectionNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    try {
      const outcome = await acceptMeetingActionItem(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => acceptingSeqRef.current === seq,
          }),
        },
        {
          item,
          role,
          confirmed: true,
          positionId,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || acceptingSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found' && outcome.code !== 'ACTION_ITEM_NOT_FOUND') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        const message =
          outcome.code === 'ACTION_ITEM_NOT_FOUND'
            ? t('meetings.detail.actionItem.error.deletedOnServer')
            : outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
              ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
              : t(safeMeetingErrorKey(outcome.reason));
        setItemFeedback((prev) => ({
          ...prev,
          [item.id]: { tone: 'danger', text: message },
        }));
        if (
          shouldSurfaceActionSectionNotice({
            filter: actionTriageFilterRef.current,
            outcomeKind: 'error',
          })
        ) {
          setActionSectionNotice({ tone: 'danger', text: message });
        }
        if (
          outcome.code === 'ACTION_ITEM_NOT_FOUND' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'stale'
        ) {
          await qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        }
        return;
      }

      setItemFeedback((prev) => ({
        ...prev,
        [item.id]: { tone: 'info', text: t('meetings.detail.acceptedSuccess') },
      }));
      if (
        shouldSurfaceActionSectionNotice({
          filter: actionTriageFilterRef.current,
          outcomeKind: 'success',
          itemAfterMutation: { ...item, status: 'accepted' },
          pinnedItemIds: triagePinnedItemIdsRef.current,
        })
      ) {
        setActionSectionNotice({ tone: 'info', text: t('meetings.detail.acceptedSuccess') });
      }

      if (hasUserId && userId) {
        void meetingsCache
          .markActionItemAccepted({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId,
            itemId: item.id,
            taskId: outcome.value.taskId,
            expectedEpoch: startEpoch,
          })
          .then((saved) => {
            const updated = saved?.details[meetingId] ?? null;
            if (updated && isSameTenantEpoch(activeScope, startEpoch)) {
              setCachedDetail(updated);
            }
          })
          .catch(() => undefined);
      }

      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
          exact: true,
        }),
      ]);
    } finally {
      if (acceptingItemRef.current === item.id && acceptingSeqRef.current === seq) {
        acceptingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setAcceptingItemId(null);
        }
      }
    }
  }

  const targetSegmentId = isValidUuid(initialSegmentId) ? initialSegmentId : null;

  useEffect(() => {
    if (targetSegmentId || targetSeekSeconds !== null) {
      setActiveTab('transcript');
    }
    focusedSegmentYRef.current = null;
    lastScrolledYRef.current = null;
    userScrolledRef.current = false;
    primedInitialSeekKeyRef.current = null;
    scrolledInitialSeekKeyRef.current = null;
    setWindowAnchorSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
    setJumpToken((n) => n + 1);
  }, [targetSegmentId, targetSeekSeconds, meetingId]);

  useEffect(() => {
    if (activeTab !== 'transcript') {
      transcriptPanelYRef.current = null;
      lastScrolledYRef.current = null;
    }
    if (activeTab !== 'followup') {
      followupPanelYRef.current = null;
      pendingFollowupJumpRef.current = null;
    } else if (
      pendingFollowupJumpRef.current &&
      maybeScrollToFollowupTarget(pendingFollowupJumpRef.current)
    ) {
      pendingFollowupJumpRef.current = null;
    }
  }, [activeTab]);

  const liveData = detailQuery.data ?? null;
  const detailErrorReason = detailQuery.isError ? (detailQuery.error.reason ?? null) : null;
  const detailModuleDisabled = detailErrorReason === 'module-disabled';
  const detailNotFound = detailErrorReason === 'not-found';
  const detailAuthError = detailErrorReason === 'auth';
  const detailOffline = isReadOnly || detailErrorReason === 'offline';

  const cachedOrInitialMeeting: MeetingDetail | MeetingListItem | null = detailAuthError
    ? null
    : (liveData?.meeting ?? cachedDetail?.meeting ?? initialMeeting ?? null);
  const results: MeetingResults | null = liveData ? liveData.results : (cachedDetail?.results ?? null);
  const resultsRestricted = liveData?.resultsRestricted ?? false;
  const chartPositions = liveData?.chartPositions ?? [];

  const isRecorder =
    (cachedOrInitialMeeting && 'isRecorder' in cachedOrInitialMeeting ? cachedOrInitialMeeting.isRecorder : undefined) ??
    results?.isRecorder ??
    Boolean(userId && cachedOrInitialMeeting?.recorderUserId === userId);
  const hasPublishedMinutes = Boolean(results?.published);

  const transcriptQueryKey = useMemo(
    () => ['meetings', 'transcript', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const shouldLoadTranscript =
    !isReadOnly &&
    cacheLoaded &&
    hasUserId &&
    role !== 'viewer' &&
    !detailModuleDisabled &&
    !detailNotFound &&
    !detailAuthError &&
    Boolean(cachedOrInitialMeeting?.hasTranscript || targetSegmentId || targetSeekSeconds !== null);

  // `meetings.transcript.get` is an audited read; keep staleTime long and refetchOnWindowFocus disabled.
  const transcriptQuery = useQuery<
    MeetingTranscript,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }
  >({
    queryKey: transcriptQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingTranscript(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, { signal }),
        },
        { meetingId, role },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        hasUserId &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound === userId &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromQuery(transcriptQueryKey, startEpoch, activeScope);
        } else if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
          handleScopeRevokedFromChild();
        }
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: shouldLoadTranscript,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const transcript = transcriptQuery.data ?? null;
  const transcriptErrorReason = transcriptQuery.isError ? (transcriptQuery.error.reason ?? null) : null;
  const isModuleDisabled = detailModuleDisabled || transcriptErrorReason === 'module-disabled';
  const isNotFound = detailNotFound || transcriptErrorReason === 'not-found';
  const isAuthError = detailAuthError || transcriptErrorReason === 'auth';
  const isOffline = detailOffline || transcriptErrorReason === 'offline';
  const errorReason = detailErrorReason ?? transcriptErrorReason;
  const meeting: MeetingDetail | MeetingListItem | null = isAuthError ? null : cachedOrInitialMeeting;
  const effectiveReadOnly = isReadOnly || isOffline;
  const accessRevoked = isModuleDisabled || isNotFound || isAuthError;

  const transcriptSegments = useMemo(() => transcript?.segments ?? [], [transcript]);
  const highlightsQueryKey = useMemo(
    () => ['meetings', 'highlights', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const shouldLoadHighlights =
    role !== 'viewer' &&
    !effectiveReadOnly &&
    !accessRevoked &&
    hasUserId &&
    Boolean(liveData?.meeting) &&
    Boolean(meeting?.hasTranscript || transcriptSegments.length > 0);
  const highlightsQuery = useQuery<
    MeetingHighlights,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }
  >({
    queryKey: highlightsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingHighlights(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, { signal }),
        },
        { meetingId, role },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: shouldLoadHighlights,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const meetingHighlights = useMemo(
    () => highlightsQuery.data?.highlights ?? [],
    [highlightsQuery.data],
  );

  const preFoldedSegmentWords = useMemo(
    () => transcriptSegments.map((seg) => foldSegmentWords(seg.text)),
    [transcriptSegments],
  );
  const transcriptFilterCounts = useMemo(
    () => filterCounts(transcriptSegments),
    [transcriptSegments],
  );
  const transcriptSpeakers = useMemo(
    () => aggregateSpeakers(transcriptSegments),
    [transcriptSegments],
  );
  const effectiveSpeaker = useMemo(
    () =>
      selectedSpeaker !== null && transcriptSpeakers.some((s) => s.label === selectedSpeaker)
        ? selectedSpeaker
        : null,
    [selectedSpeaker, transcriptSpeakers],
  );
  const searchTerms = useMemo(
    () => parseSearchTerms(transcriptSearchQuery),
    [transcriptSearchQuery],
  );
  const hasSearchQuery = searchTerms.length > 0;
  const isAnyTranscriptFilterActive = hasActiveTranscriptFilters({
    lineFilter: activeTranscriptFilter,
    speaker: effectiveSpeaker,
    query: transcriptSearchQuery,
  });
  const filteredTranscriptSegments = useMemo(
    () =>
      filterTranscriptSegmentsCombined(
        transcriptSegments,
        {
          lineFilter: activeTranscriptFilter,
          speaker: effectiveSpeaker,
          query: transcriptSearchQuery,
        },
        preFoldedSegmentWords,
      ),
    [
      transcriptSegments,
      activeTranscriptFilter,
      effectiveSpeaker,
      transcriptSearchQuery,
      preFoldedSegmentWords,
    ],
  );
  const clampedMatchIndex = clampMatchIndex(
    activeSearchMatchIndex,
    filteredTranscriptSegments.length,
  );
  const activeSearchMatchSegmentId =
    hasSearchQuery && filteredTranscriptSegments.length > 0
      ? (filteredTranscriptSegments[clampedMatchIndex]?.id ?? null)
      : null;
  const transcriptSignature = useMemo(
    () => buildTranscriptContentSignature(transcript),
    [transcript],
  );
  const scorecardTranscriptSignature = useMemo(
    () => buildScorecardTranscriptSignature(transcript),
    [transcript],
  );
  const [scorecardLinksTick, setScorecardLinksTick] = useState(0);
  useEffect(
    () =>
      subscribeScorecardLinksCache(
        qc,
        { serverUrl, orgSlug, userId, meetingId },
        () => setScorecardLinksTick((n) => n + 1),
      ),
    [qc, serverUrl, orgSlug, userId, meetingId],
  );
  const scorecardLinks = useMemo(
    () =>
      readScorecardLinksFromQueryClient(
        qc,
        { serverUrl, orgSlug, userId, meetingId },
        initialMeeting?.links ?? cachedListLinks ?? null,
      ),
    [qc, serverUrl, orgSlug, userId, meetingId, initialMeeting?.links, cachedListLinks, scorecardLinksTick],
  );
  const effectiveIsRecorder = transcript?.isRecorder ?? isRecorder;
  const distinctSpeakerLabels = useMemo(
    () => collectDistinctSpeakerLabels(transcriptSegments, { stage: 'draft' }),
    [transcriptSegments],
  );
  const initialJumpTarget = useMemo(
    () =>
      resolveInitialSeekJumpTarget({
        initialSegmentId: targetSegmentId,
        initialSeekSeconds: targetSeekSeconds,
        segments: transcriptSegments,
      }),
    [targetSegmentId, targetSeekSeconds, transcriptSegments],
  );
  const resolvedExplicitSegmentId = useMemo(
    () => resolveFocusedSegmentId(transcriptSegments, targetSegmentId),
    [transcriptSegments, targetSegmentId],
  );
  const resolvedFocusedSegmentId = initialJumpTarget.segmentId ?? resolvedExplicitSegmentId;
  const resolvedContextJumpSegmentId = useMemo(
    () => resolveFocusedSegmentId(transcriptSegments, contextJumpSegmentId),
    [transcriptSegments, contextJumpSegmentId],
  );
  const canExportTranscript = canExportMeetingTranscript({
    role,
    hasTranscript: Boolean(meeting?.hasTranscript),
    segmentCount: transcriptSegments.length,
    isReadOnly: effectiveReadOnly,
    accessRevoked,
  });
  const transcriptJumpMissing = Boolean(targetSegmentId && transcript && !resolvedExplicitSegmentId);
  const showAskVyCard = canShowMeetingAskVy({
    meeting,
    hasTranscriptSegments: transcriptSegments.length > 0,
    role,
    isModuleDisabled,
    isNotFound,
    isAuthError,
  });
  const canRenameDraftSpeakers = canRenameMeetingSpeaker({
    role,
    isRecorder: effectiveIsRecorder,
    transcriptStage: transcript?.stage,
    isReadOnly: effectiveReadOnly,
  });

  const hasAnyPublished =
    Boolean(results?.published) ||
    transcript?.stage === 'published' ||
    transcriptSegments.some((seg) => seg.stage === 'published') ||
    (results?.items ?? []).some((item) => item.stage === 'published');
  const hasAnyDraftSurface =
    Boolean(results?.draft) ||
    (results?.transcriptDraft ?? 0) > 0 ||
    transcript?.stage === 'draft' ||
    transcriptSegments.some((seg) => seg.stage === 'draft') ||
    (results?.items ?? []).some((item) => item.stage === 'draft');
  const canEditDraftLines = canCorrectDraftTranscriptSegment({
    role,
    isRecorder: effectiveIsRecorder,
    transcriptStage: transcript?.stage,
    segmentStage: 'draft',
    isReadOnly: effectiveReadOnly,
    accessRevoked,
  });
  const hasDraftTranscriptSegments = useMemo(
    () => transcriptSegments.some((seg) => seg.stage === 'draft'),
    [transcriptSegments],
  );
  const canBulkReplaceDraftWords = canBulkReplaceDraftTranscript({
    role,
    isRecorder: effectiveIsRecorder,
    transcriptStage: transcript?.stage,
    isReadOnly: effectiveReadOnly,
    accessRevoked,
    hasDraftSegments: hasDraftTranscriptSegments,
  });
  const canReviewRedaction = canReviewMeetingRedaction({
    role,
    isRecorder: effectiveIsRecorder,
    isReadOnly: effectiveReadOnly,
    accessRevoked,
    hasLiveDetail: Boolean(liveData?.meeting),
    hasAnyPublished,
    hasAnyDraftSurface,
  });

  useEffect(() => {
    if (effectiveReadOnly || accessRevoked || !canRenameDraftSpeakers) {
      setRenameTargetLabel(null);
    }
  }, [effectiveReadOnly, accessRevoked, canRenameDraftSpeakers]);

  useEffect(() => {
    if (!canEditDraftLines) {
      setEditingSegment(null);
    }
  }, [canEditDraftLines]);

  useEffect(() => {
    if (!canBulkReplaceDraftWords) {
      setWordReplaceModalOpen(false);
    }
  }, [canBulkReplaceDraftWords]);

  useEffect(() => {
    if (!canReviewRedaction) {
      setRedactionModalOpen(false);
    }
  }, [canReviewRedaction]);

  const canRenameTitle =
    canRenameMeeting({
      isRecorder: effectiveIsRecorder,
      role,
      isReadOnly: effectiveReadOnly,
    }) && !accessRevoked;
  const canEditPlace =
    canEditMeetingPlace({
      isRecorder: effectiveIsRecorder,
      role,
      isReadOnly: effectiveReadOnly,
    }) && !accessRevoked;
  const canScanVoiceCues =
    canDraftVoiceCues({
      isRecorder: effectiveIsRecorder,
      role,
      hasTranscript: Boolean(meeting?.hasTranscript || transcriptSegments.length > 0),
      isReadOnly: effectiveReadOnly,
    }) && !accessRevoked;
  const canCreateItem =
    canCreateActionItem({
      isRecorder: effectiveIsRecorder,
      role,
      isReadOnly: effectiveReadOnly,
      resultsRestricted,
      results,
    }) && !accessRevoked;

  const shouldCloseRename = shouldCloseMeetingEditors({
    accessRevoked,
    isReadOnly,
    isRecorder: effectiveIsRecorder,
    role,
  });
  const shouldCloseActionEditors = shouldCloseMeetingEditors({
    accessRevoked,
    isReadOnly,
    isRecorder: effectiveIsRecorder,
    role,
    resultsRestricted,
  });

  useEffect(() => {
    if (!shouldCloseRename) return;
    resetRenameEditor();
    resetPlaceEditor();
    resetVoiceCueState();
  }, [shouldCloseRename, resetRenameEditor, resetPlaceEditor, resetVoiceCueState]);

  useEffect(() => {
    if (!shouldCloseActionEditors) return;
    resetActionEditors();
  }, [shouldCloseActionEditors, resetActionEditors]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const nextEpoch = meetingsCache.epoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        hasUserId &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound === userId;
      const scopeInvalid =
        epochChanged ||
        !hasUserId ||
        cur.status !== 'active' ||
        cur.serverUrl !== serverUrl ||
        cur.orgSlug !== orgSlug ||
        bound !== userId;
      if (scopeInvalid && mountedRef.current) {
        setActionTriageFilter('all');
        setCachedListLinks(null);
      }
      if (!stillValid && mountedRef.current) {
        confirmAlertOpenRef.current = false;
        confirmAlertSeqRef.current += 1;
        setActiveClip(null);
        clipBoundGuardRef.current = null;
        clipSeekPendingSeqRef.current = 0;
        resetRenameEditor();
        resetPlaceEditor();
        resetVoiceCueState();
        resetActionEditors();
      }
    });
  }, [serverUrl, orgSlug, userId, hasUserId, resetRenameEditor, resetPlaceEditor, resetVoiceCueState, resetActionEditors]);

  const orgMembersQueryKey = useMemo(
    () => ['meetings', 'org-members', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const shouldLoadOrgMembers =
    !effectiveReadOnly &&
    !accessRevoked &&
    role !== 'viewer' &&
    cacheLoaded &&
    hasUserId &&
    (effectiveIsRecorder || meeting?.visibility === 'attendees');
  const orgMembersQuery = useQuery<OrgMemberSummary[]>({
    queryKey: orgMembersQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const members = await loadMeetingOrgMembers(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, { signal }),
        },
        {
          role,
          isRecorder: effectiveIsRecorder,
          includeNonRecorder: meeting?.visibility === 'attendees',
        },
      );
      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        hasUserId &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound === userId &&
        meetingsCache.epoch() === startEpoch;
      if (!stillActive) {
        throw new Error('stale-session');
      }
      return members;
    },
    enabled: shouldLoadOrgMembers,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const orgMembers = orgMembersQuery.data ?? [];
  const showAudioPlayer = canShowMeetingAudioPlayer({
    meeting,
    role,
    isModuleDisabled,
    isNotFound,
    isAuthError,
  });
  const canPlayAudio = showAudioPlayer && !effectiveReadOnly;
  const audioTarget: MeetingAudioLoadTarget | null = useMemo(
    () =>
      canPlayAudio && meeting
        ? {
            serverUrl,
            orgSlug,
            meetingId,
            durationHintSeconds: meeting.lengthSeconds,
          }
        : null,
    [canPlayAudio, meeting, serverUrl, orgSlug, meetingId],
  );
  const hasPlaybackPosition =
    canPlayAudio &&
    audioSnapshot.meetingId === meetingId &&
    (audioSnapshot.status === 'playing' ||
      audioSnapshot.status === 'paused' ||
      audioSnapshot.status === 'ready' ||
      audioSnapshot.currentSeconds > 0);
  const activeSegmentIndex = useMemo(
    () => (hasPlaybackPosition ? findActiveSegmentIndex(transcriptSegments, audioSnapshot.currentSeconds) : -1),
    [hasPlaybackPosition, transcriptSegments, audioSnapshot.currentSeconds],
  );
  const activeSegmentId =
    activeSegmentIndex >= 0 ? (transcriptSegments[activeSegmentIndex]?.id ?? null) : null;

  const transcriptWindow = useMemo(
    () =>
      buildTranscriptWindow(filteredTranscriptSegments, {
        focusedSegmentId: !isAnyTranscriptFilterActive
          ? (resolvedContextJumpSegmentId ?? resolvedFocusedSegmentId)
          : null,
        activeSegmentId: windowAnchorSegmentId,
        extraBefore,
        extraAfter,
      }),
    [
      filteredTranscriptSegments,
      isAnyTranscriptFilterActive,
      resolvedContextJumpSegmentId,
      resolvedFocusedSegmentId,
      windowAnchorSegmentId,
      extraBefore,
      extraAfter,
    ],
  );

  useEffect(() => {
    const visibleIds = new Set(transcriptWindow.items.map((seg) => seg.id));
    const current = segmentYMapRef.current;
    for (const id of Object.keys(current)) {
      if (!visibleIds.has(id)) {
        delete current[id];
      }
    }
  }, [transcriptWindow.items]);

  const mustStopAudio =
    isNotFound ||
    isAuthError ||
    isModuleDisabled ||
    effectiveReadOnly ||
    (meeting !== null && (!meeting.hasAudio || role === 'viewer'));

  useEffect(() => {
    if (mustStopAudio) {
      setActiveClip(null);
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      void activeAudioPort.dispose({ serverUrl, orgSlug, meetingId });
    }
  }, [mustStopAudio, serverUrl, orgSlug, meetingId, activeAudioPort]);

  useEffect(() => {
    if (!activeClip) {
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      return;
    }
    const normalizedMeeting = meetingId.trim().toLowerCase();
    const snapshotSameMeeting =
      typeof audioSnapshot.meetingId === 'string' &&
      audioSnapshot.meetingId.trim().toLowerCase() === normalizedMeeting;
    const resetMargin = Math.min(0.5, Math.max(0.05, (activeClip.endSeconds - activeClip.startSeconds) / 4));
    const insideClipBounds =
      snapshotSameMeeting &&
      Number.isFinite(audioSnapshot.currentSeconds) &&
      audioSnapshot.currentSeconds < activeClip.endSeconds - resetMargin &&
      !audioSnapshot.didJustFinish;
    if (insideClipBounds) {
      clipBoundGuardRef.current = null;
    }
    if (clipSeekPendingSeqRef.current !== 0) {
      return;
    }
    const decision = evaluateMobileClipBound({
      clip: activeClip,
      snapshot: audioSnapshot,
      meetingId,
    });
    if (decision.action === 'noop') return;
    const guardKey = `${activeClip.meetingId}:${activeClip.startSeconds}:${activeClip.endSeconds}:${activeClip.loop ? 'loop' : 'stop'}`;
    if (clipBoundGuardRef.current === guardKey) return;
    clipBoundGuardRef.current = guardKey;

    if (decision.action === 'loop') {
      if (!audioTarget) return;
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const seekSeq = ++clipSeekSeqRef.current;
      clipSeekPendingSeqRef.current = seekSeq;
      void activeAudioPort
        .seekAndPlay(decision.seekToSeconds, audioTarget)
        .then((outcome) => {
          if (clipSeekPendingSeqRef.current === seekSeq) {
            clipSeekPendingSeqRef.current = 0;
          }
          handleAudioActionOutcome(outcome, activeScope, startEpoch);
        })
        .catch(() => {
          if (clipSeekPendingSeqRef.current === seekSeq) {
            clipSeekPendingSeqRef.current = 0;
          }
        });
      return;
    }

    activeAudioPort.pause();
    if (audioTarget) {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      void activeAudioPort.seekTo(decision.seekToSeconds, audioTarget).then((outcome) => {
        handleAudioActionOutcome(outcome, activeScope, startEpoch);
      });
    }
  }, [
    activeClip,
    audioSnapshot.status,
    audioSnapshot.meetingId,
    audioSnapshot.currentSeconds,
    audioSnapshot.didJustFinish,
    meetingId,
    audioTarget,
    activeAudioPort,
    serverUrl,
    orgSlug,
    userId,
  ]);

  function clearAllTranscriptFilters() {
    setActiveTranscriptFilter(null);
    setSelectedSpeaker(null);
    setTranscriptSearchQuery('');
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
  }

  function maybeScrollToSegmentId(segmentId: string) {
    if (activeTab !== 'transcript') return false;
    const panelY = transcriptPanelYRef.current;
    const cardY = transcriptCardYRef.current;
    const listY = segmentListYRef.current;
    const segY = segmentYMapRef.current[segmentId];
    if (panelY === null || cardY === null || listY === null || segY === undefined) return false;
    const targetY = Math.max(0, panelY + cardY + listY + segY - 24);
    lastAutoScrolledIdRef.current = segmentId;
    scrollViewRef.current?.scrollTo({ y: targetY, animated: true });
    return true;
  }

  function maybeScrollToFollowupTarget(target: 'next-meeting' | 'minutes-link' | 'links') {
    if (activeTab !== 'followup') return false;
    const panelY = followupPanelYRef.current;
    const cardY =
      target === 'next-meeting'
        ? nextMeetingCardYRef.current
        : target === 'minutes-link'
          ? minutesLinkCardYRef.current
          : linksCardYRef.current;
    if (panelY === null || cardY === null) return false;
    const targetY = Math.max(0, panelY + cardY - 16);
    scrollViewRef.current?.scrollTo({ y: targetY, animated: true });
    return true;
  }

  function handleOpenLinksTab() {
    if (activeTab === 'followup') {
      if (maybeScrollToFollowupTarget('links')) {
        pendingFollowupJumpRef.current = null;
      } else {
        pendingFollowupJumpRef.current = 'links';
      }
      return;
    }
    pendingFollowupJumpRef.current = 'links';
    setActiveTab('followup');
  }

  function handleJumpDecisions() {
    if (activeTab !== 'summary') return;
    const panelY = summaryPanelYRef.current;
    const cardY = publishedCardYRef.current;
    if (panelY === null || cardY === null) return;
    const bodyY = publishedBodyYRef.current ?? 0;
    const offsetY = decisionsSectionYRef.current ?? 0;
    const targetY = Math.max(0, panelY + cardY + bodyY + offsetY - 16);
    scrollViewRef.current?.scrollTo({ y: targetY, animated: true });
  }

  function scrollOrQueueSegment(segmentId: string) {
    if (maybeScrollToSegmentId(segmentId)) {
      pendingScrollSegmentIdRef.current = null;
    } else {
      pendingScrollSegmentIdRef.current = segmentId;
    }
  }

  function applyAutoFollowPlan(plan: AutoFollowScrollPlan) {
    if (plan.kind === 'noop') return;
    if (plan.kind === 'shift-window') {
      if (plan.clearFilters) {
        clearAllTranscriptFilters();
      }
      if (plan.resetExtraWindow) {
        setExtraBefore(0);
        setExtraAfter(0);
      }
      segmentYMapRef.current = resetSegmentYMapForJump(
        segmentYMapRef.current,
        plan.segmentId,
        plan.targetIndex,
      );
      lastAutoScrolledIdRef.current = null;
      pendingScrollSegmentIdRef.current = plan.segmentId;
      setWindowAnchorSegmentId(plan.segmentId);
      return;
    }
    scrollOrQueueSegment(plan.segmentId);
  }

  useEffect(() => {
    const pendingId = pendingScrollSegmentIdRef.current;
    if (!pendingId) return;
    if (!transcriptWindow.items.some((seg) => seg.id === pendingId)) return;
    if (maybeScrollToSegmentId(pendingId)) {
      pendingScrollSegmentIdRef.current = null;
    }
  }, [
    activeTab,
    transcriptWindow.items,
    isAnyTranscriptFilterActive,
    windowAnchorSegmentId,
    activeSegmentId,
    citedSegmentId,
    resolvedContextJumpSegmentId,
    searchNavToken,
    activeSearchMatchSegmentId,
  ]);

  useEffect(() => {
    if (activeTab !== 'transcript') return;
    const plan = planAutoFollowScroll({
      trigger: 'playback',
      autoFollow,
      audioStatus: audioSnapshot.status,
      activeSegmentId,
      activeSegmentIndex,
      isAnyTranscriptFilterActive,
      filteredSegments: filteredTranscriptSegments,
      windowItems: transcriptWindow.items,
      lastAutoScrolledSegmentId: lastAutoScrolledIdRef.current,
      pendingJumpSegmentId: pendingScrollSegmentIdRef.current,
      windowAnchorSegmentId,
    });
    applyAutoFollowPlan(plan);
  }, [
    activeTab,
    isAnyTranscriptFilterActive,
    autoFollow,
    audioSnapshot.status,
    activeSegmentIndex,
    activeSegmentId,
    filteredTranscriptSegments,
    transcriptWindow.items,
    windowAnchorSegmentId,
  ]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    if (!hasUserId) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      bound === userId
    );
  }

  function isSameReadableTenantEpoch(activeScope: string, startEpoch: number): boolean {
    if (!hasUserId) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      bound === userId
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function createFencedKernelErrorReporter(
    activeScope: string,
    startEpoch: number,
    options?: { signal?: AbortSignal; isFresh?: () => boolean },
  ): (err: unknown) => void {
    return (err) => {
      if (options?.signal?.aborted) return;
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      if (options?.isFresh && !options.isFresh()) return;
      void session.reportKernelError(err);
    };
  }

  function handleAudioActionOutcome(
    outcome: MeetingAudioActionResult,
    activeScope: string,
    startEpoch: number,
  ) {
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      if (mountedRef.current && scopeRef.current === activeScope) {
        void activeAudioPort.dispose({ serverUrl, orgSlug, meetingId });
      }
      return;
    }
    if (!outcome.ok) {
      if (outcome.reason === 'meeting-not-found') {
        handleMeetingNotFoundFromDraft();
      } else if (outcome.reason === 'module-disabled') {
        handleScopeRevokedFromDraft();
      } else if (outcome.reason === 'auth') {
        void detailQuery.refetch();
      }
    }
  }

  async function handleToggleAudioPlayPause() {
    if (!audioTarget) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const latestSnapshot = scopeAudioSnapshotForMeeting(activeAudioPort.snapshot(), meetingId);
    let outcome: MeetingAudioActionResult;
    if (latestSnapshot.status === 'playing') {
      outcome = await activeAudioPort.togglePlayPause(audioTarget);
    } else if (
      activeClip &&
      activeClip.meetingId.trim().toLowerCase() === meetingId.trim().toLowerCase() &&
      (latestSnapshot.currentSeconds < activeClip.startSeconds ||
        latestSnapshot.currentSeconds >= activeClip.endSeconds ||
        latestSnapshot.didJustFinish)
    ) {
      clipBoundGuardRef.current = null;
      const seekSeq = ++clipSeekSeqRef.current;
      clipSeekPendingSeqRef.current = seekSeq;
      try {
        outcome = await activeAudioPort.seekAndPlay(activeClip.startSeconds, audioTarget);
      } finally {
        if (clipSeekPendingSeqRef.current === seekSeq) {
          clipSeekPendingSeqRef.current = 0;
        }
      }
    } else {
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      outcome = await activeAudioPort.play({ target: audioTarget, autoplay: true });
    }
    handleAudioActionOutcome(outcome, activeScope, startEpoch);
  }

  function handlePlayHighlightClip(clip: MobileAudioClipRange) {
    if (!canPlayAudio || !audioTarget) return;
    clipBoundGuardRef.current = null;
    const seekSeq = ++clipSeekSeqRef.current;
    clipSeekPendingSeqRef.current = seekSeq;
    setActiveClip({
      meetingId,
      startSeconds: clip.startSeconds,
      endSeconds: clip.endSeconds,
      highlightId: clip.highlightId ?? null,
      loop: false,
    });
    void handleSeekAndPlay(clip.startSeconds, true, true, seekSeq);
  }

  function handleToggleClipLoop() {
    clipBoundGuardRef.current = null;
    setActiveClip((prev) => (prev ? { ...prev, loop: !prev.loop } : prev));
  }

  function handleClearClip() {
    clipBoundGuardRef.current = null;
    clipSeekPendingSeqRef.current = 0;
    setActiveClip(null);
  }

  async function handleSeekAndPlay(
    seconds: number,
    scrollToTranscriptSegment: boolean,
    preserveActiveClip = false,
    clipSeekSeq?: number,
  ) {
    if (!audioTarget || !Number.isFinite(seconds) || seconds < 0) {
      if (
        preserveActiveClip &&
        clipSeekSeq !== undefined &&
        clipSeekPendingSeqRef.current === clipSeekSeq
      ) {
        clipSeekPendingSeqRef.current = 0;
      }
      return;
    }
    if (!preserveActiveClip) {
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      setActiveClip(null);
    }
    const latestSnapshot = scopeAudioSnapshotForMeeting(activeAudioPort.snapshot(), meetingId);
    const effectiveDuration =
      latestSnapshot.durationSeconds > 0 ? latestSnapshot.durationSeconds : (meeting?.lengthSeconds ?? 0);
    const clamped = clampAudioSeconds(seconds, effectiveDuration);

    if (scrollToTranscriptSegment && transcriptSegments.length > 0) {
      setActiveTab('transcript');
      const targetIdx = findNearestTranscriptSegmentIndex(transcriptSegments, clamped);
      const targetSeg = targetIdx >= 0 ? transcriptSegments[targetIdx] : undefined;
      if (targetSeg) {
        setContextJumpSegmentId(null);
        const needsWindowShift =
          isAnyTranscriptFilterActive ||
          !transcriptWindow.items.some((seg) => seg.id === targetSeg.id);
        if (isAnyTranscriptFilterActive) {
          clearAllTranscriptFilters();
        }
        setAutoFollow(true);
        lastAutoScrolledIdRef.current = null;
        if (needsWindowShift) {
          segmentYMapRef.current = resetSegmentYMapForJump(
            segmentYMapRef.current,
            targetSeg.id,
            targetIdx,
          );
          setExtraBefore(0);
          setExtraAfter(0);
          pendingScrollSegmentIdRef.current = targetSeg.id;
          setWindowAnchorSegmentId(targetSeg.id);
        } else {
          scrollOrQueueSegment(targetSeg.id);
        }
      }
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    let outcome: MeetingAudioActionResult;
    try {
      outcome = await activeAudioPort.seekAndPlay(clamped, audioTarget);
    } finally {
      if (
        preserveActiveClip &&
        clipSeekSeq !== undefined &&
        clipSeekPendingSeqRef.current === clipSeekSeq
      ) {
        clipSeekPendingSeqRef.current = 0;
      }
    }
    handleAudioActionOutcome(outcome, activeScope, startEpoch);
  }

  function handleJumpToChapter(startSeconds: number) {
    if (!Number.isFinite(startSeconds) || startSeconds < 0) return;
    clipBoundGuardRef.current = null;
    clipSeekPendingSeqRef.current = 0;
    setActiveClip(null);
    setActiveTab('transcript');
    if (transcriptSegments.length > 0) {
      const targetIdx = findChapterTranscriptSegmentIndex(transcriptSegments, startSeconds);
      const targetSeg = targetIdx >= 0 ? transcriptSegments[targetIdx] : undefined;
      if (targetSeg) {
        setCitedSegmentId(targetSeg.id);
        setContextJumpSegmentId(null);
        const needsWindowShift =
          isAnyTranscriptFilterActive ||
          !transcriptWindow.items.some((seg) => seg.id === targetSeg.id);
        if (isAnyTranscriptFilterActive) {
          clearAllTranscriptFilters();
        }
        userScrolledRef.current = false;
        if (canPlayAudio) {
          setAutoFollow(true);
          lastAutoScrolledIdRef.current = null;
        } else {
          setAutoFollow(false);
        }
        if (needsWindowShift) {
          segmentYMapRef.current = resetSegmentYMapForJump(
            segmentYMapRef.current,
            targetSeg.id,
            targetIdx,
          );
          setExtraBefore(0);
          setExtraAfter(0);
          pendingScrollSegmentIdRef.current = targetSeg.id;
          setWindowAnchorSegmentId(targetSeg.id);
        } else {
          scrollOrQueueSegment(targetSeg.id);
        }
      } else {
        setCitedSegmentId(null);
        pendingScrollSegmentIdRef.current = null;
      }
    } else {
      setCitedSegmentId(null);
      pendingScrollSegmentIdRef.current = null;
    }
    if (canPlayAudio && audioTarget) {
      void handleSeekAndPlay(startSeconds, false);
    }
  }

  function applyManualSeekScroll(targetSeconds: number, effectiveDuration: number) {
    const plan = resolveManualSeekScrollTarget({
      autoFollow,
      isAnyTranscriptFilterActive,
      targetSeconds,
      durationSeconds: effectiveDuration,
      segments: transcriptSegments,
      windowItems: transcriptWindow.items,
    });
    if (plan.kind === 'noop') return;
    lastAutoScrolledIdRef.current = null;
    if (plan.kind === 'shift-window') {
      segmentYMapRef.current = resetSegmentYMapForJump(
        segmentYMapRef.current,
        plan.segmentId,
        plan.targetIndex,
      );
      if (plan.resetExtraWindow) {
        setExtraBefore(0);
        setExtraAfter(0);
      }
      pendingScrollSegmentIdRef.current = plan.segmentId;
      setWindowAnchorSegmentId(plan.segmentId);
      return;
    }
    scrollOrQueueSegment(plan.segmentId);
  }

  function handleSeekOnly(seconds: number) {
    if (!audioTarget || !Number.isFinite(seconds)) return;
    if (
      activeClip &&
      (seconds < activeClip.startSeconds || seconds >= activeClip.endSeconds)
    ) {
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      setActiveClip(null);
    }
    const latestSnapshot = scopeAudioSnapshotForMeeting(activeAudioPort.snapshot(), meetingId);
    const effectiveDuration =
      latestSnapshot.durationSeconds > 0 ? latestSnapshot.durationSeconds : (meeting?.lengthSeconds ?? 0);
    applyManualSeekScroll(seconds, effectiveDuration);
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void activeAudioPort.seekTo(seconds, audioTarget).then((outcome) => {
      handleAudioActionOutcome(outcome, activeScope, startEpoch);
    });
  }

  function handleSkipAudioBy(deltaSeconds: number) {
    if (!audioTarget || !Number.isFinite(deltaSeconds)) return;
    const latestSnapshot = scopeAudioSnapshotForMeeting(activeAudioPort.snapshot(), meetingId);
    const effectiveDuration =
      latestSnapshot.durationSeconds > 0 ? latestSnapshot.durationSeconds : (meeting?.lengthSeconds ?? 0);
    const clampedNext = clampAudioSeconds(
      resolveSkipBaseSeconds(latestSnapshot) + deltaSeconds,
      effectiveDuration,
    );
    if (
      activeClip &&
      (clampedNext < activeClip.startSeconds || clampedNext >= activeClip.endSeconds)
    ) {
      clipBoundGuardRef.current = null;
      clipSeekPendingSeqRef.current = 0;
      setActiveClip(null);
    }
    applyManualSeekScroll(resolveSkipBaseSeconds(latestSnapshot) + deltaSeconds, effectiveDuration);
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void activeAudioPort.skipBy(deltaSeconds, audioTarget).then((outcome) => {
      handleAudioActionOutcome(outcome, activeScope, startEpoch);
    });
  }

  function handleToggleAutoFollow() {
    const next = !autoFollow;
    setAutoFollow(next);
    if (!next) {
      if (pendingScrollSegmentIdRef.current === activeSegmentId) {
        pendingScrollSegmentIdRef.current = null;
      }
      return;
    }
    lastAutoScrolledIdRef.current = null;
    const plan = planAutoFollowScroll({
      trigger: 'toggle-on',
      autoFollow: true,
      audioStatus: audioSnapshot.status,
      activeSegmentId,
      activeSegmentIndex,
      isAnyTranscriptFilterActive,
      filteredSegments: filteredTranscriptSegments,
      windowItems: transcriptWindow.items,
      lastAutoScrolledSegmentId: null,
    });
    applyAutoFollowPlan(plan);
  }

  function handleRetryAudio() {
    if (!audioTarget) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const latestSnapshot = scopeAudioSnapshotForMeeting(activeAudioPort.snapshot(), meetingId);
    const shouldSeekClip =
      activeClip !== null &&
      activeClip.meetingId.trim().toLowerCase() === meetingId.trim().toLowerCase() &&
      (latestSnapshot.currentSeconds < activeClip.startSeconds ||
        latestSnapshot.currentSeconds >= activeClip.endSeconds ||
        latestSnapshot.didJustFinish);
    if (shouldSeekClip && activeClip) {
      clipBoundGuardRef.current = null;
      const seekSeq = ++clipSeekSeqRef.current;
      clipSeekPendingSeqRef.current = seekSeq;
      void activeAudioPort
        .seekAndPlay(activeClip.startSeconds, audioTarget)
        .then((outcome) => {
          if (clipSeekPendingSeqRef.current === seekSeq) {
            clipSeekPendingSeqRef.current = 0;
          }
          handleAudioActionOutcome(outcome, activeScope, startEpoch);
        })
        .catch(() => {
          if (clipSeekPendingSeqRef.current === seekSeq) {
            clipSeekPendingSeqRef.current = 0;
          }
        });
      return;
    }
    void activeAudioPort.play({ target: audioTarget, autoplay: true }).then((outcome) => {
      handleAudioActionOutcome(outcome, activeScope, startEpoch);
    });
  }

  function maybeScrollToFocusedSegment() {
    if (activeTab !== 'transcript' || !resolvedFocusedSegmentId || userScrolledRef.current) return;
    const panelY = transcriptPanelYRef.current;
    const cardY = transcriptCardYRef.current;
    const listY = segmentListYRef.current;
    const segY = focusedSegmentYRef.current;
    if (panelY === null || cardY === null || listY === null || segY === null) return;
    const targetY = Math.max(0, panelY + cardY + listY + segY - 24);
    if (lastScrolledYRef.current !== null && Math.abs(targetY - lastScrolledYRef.current) <= 8) {
      return;
    }
    lastScrolledYRef.current = targetY;
    scrollViewRef.current?.scrollTo({ y: targetY, animated: true });
  }

  useEffect(() => {
    if (!resolvedFocusedSegmentId || jumpToken === 0) return;
    maybeScrollToFocusedSegment();
  }, [activeTab, resolvedFocusedSegmentId, jumpToken]);

  useEffect(() => {
    if (targetSeekSeconds === null) return;
    if (!initialJumpTarget.segmentId) return;
    const scrollKey = `${meetingId}:${targetSegmentId ?? ''}:${targetSeekSeconds}:${initialJumpTarget.segmentId}`;
    if (scrolledInitialSeekKeyRef.current === scrollKey) return;
    scrolledInitialSeekKeyRef.current = scrollKey;
    const segIdx = transcriptSegments.findIndex((seg) => seg.id === initialJumpTarget.segmentId);
    if (segIdx < 0) return;
    if (isAnyTranscriptFilterActive) {
      clearAllTranscriptFilters();
    }
    userScrolledRef.current = false;
    if (!transcriptWindow.items.some((seg) => seg.id === initialJumpTarget.segmentId)) {
      segmentYMapRef.current = resetSegmentYMapForJump(
        segmentYMapRef.current,
        initialJumpTarget.segmentId,
        segIdx,
      );
      setExtraBefore(0);
      setExtraAfter(0);
      pendingScrollSegmentIdRef.current = initialJumpTarget.segmentId;
      setWindowAnchorSegmentId(initialJumpTarget.segmentId);
    } else {
      scrollOrQueueSegment(initialJumpTarget.segmentId);
    }
  }, [
    meetingId,
    targetSegmentId,
    targetSeekSeconds,
    initialJumpTarget.segmentId,
    transcriptSegments,
    transcriptWindow.items,
    isAnyTranscriptFilterActive,
  ]);

  useEffect(() => {
    if (targetSeekSeconds === null || !canPlayAudio || !audioTarget) return;
    const targetSeconds = initialJumpTarget.targetSeconds ?? targetSeekSeconds;
    const seekKey = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}:${targetSeconds}`;
    if (primedInitialSeekKeyRef.current === seekKey) return;
    primedInitialSeekKeyRef.current = seekKey;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void activeAudioPort
      .seekTo(targetSeconds, audioTarget)
      .then((outcome) => {
        handleAudioActionOutcome(outcome, activeScope, startEpoch);
      })
      .catch(() => undefined);
  }, [
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    targetSeekSeconds,
    initialJumpTarget.targetSeconds,
    canPlayAudio,
    audioTarget,
    activeAudioPort,
  ]);

  useEffect(() => {
    if (
      !momentsCache ||
      role === 'viewer' ||
      effectiveReadOnly ||
      accessRevoked ||
      !hasUserId ||
      !userId ||
      !meeting ||
      !highlightsQuery.data ||
      !transcript
    ) {
      return;
    }
    const startMeetingsEpoch = meetingsCache.epoch();
    const startMomentsEpoch = momentsCache.epoch();
    const nowMs = Date.now();
    const items = buildCachedMomentItemsFromHighlights({
      meetingId,
      meetingTitle: meeting.title,
      heldAt: meeting.startedAt ?? meeting.createdAt ?? '',
      highlights: highlightsQuery.data.highlights,
      segments: transcriptSegments,
      cachedAt: nowMs,
    });
    void momentsCache
      .upsertMeetingHighlights({
        serverUrl,
        orgSlug,
        userId,
        savedAt: nowMs,
        meetingId,
        meetingTitle: meeting.title,
        heldAt: meeting.startedAt ?? meeting.createdAt ?? '',
        items,
        expectedEpoch: startMomentsEpoch,
        isSessionStillActive: () => {
          const s = session.state();
          const currentBound = session.boundUserId();
          return (
            s.status === 'active' &&
            !s.readOnly &&
            s.serverUrl === serverUrl &&
            s.orgSlug === orgSlug &&
            currentBound === userId &&
            meetingsCache.epoch() === startMeetingsEpoch
          );
        },
      })
      .catch(() => undefined);
  }, [
    momentsCache,
    role,
    effectiveReadOnly,
    accessRevoked,
    hasUserId,
    userId,
    serverUrl,
    orgSlug,
    meetingId,
    meeting,
    highlightsQuery.data,
    transcript,
    transcriptSegments,
  ]);

  useEffect(() => {
    if (
      !momentsCache ||
      role === 'viewer' ||
      !effectiveIsRecorder ||
      effectiveReadOnly ||
      accessRevoked ||
      !hasUserId ||
      !userId ||
      !meeting
    ) {
      return;
    }
    const notesKey = ['meetings', 'notes', serverUrl, orgSlug, userId, meetingId] as const;
    const syncNotesBody = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const body = (raw as { body?: unknown }).body;
      if (typeof body !== 'string') return;
      const startMeetingsEpoch = meetingsCache.epoch();
      const startMomentsEpoch = momentsCache.epoch();
      const nowMs = Date.now();
      const items = buildCachedMomentItemsFromNotes({
        meetingId,
        meetingTitle: meeting.title,
        heldAt: meeting.startedAt ?? meeting.createdAt ?? '',
        notesBody: body,
        cachedAt: nowMs,
      });
      void momentsCache
        .upsertMeetingMarkers({
          serverUrl,
          orgSlug,
          userId,
          savedAt: nowMs,
          meetingId,
          meetingTitle: meeting.title,
          heldAt: meeting.startedAt ?? meeting.createdAt ?? '',
          items,
          expectedEpoch: startMomentsEpoch,
          isSessionStillActive: () => {
            const s = session.state();
            const currentBound = session.boundUserId();
            return (
              s.status === 'active' &&
              !s.readOnly &&
              s.serverUrl === serverUrl &&
              s.orgSlug === orgSlug &&
              currentBound === userId &&
              meetingsCache.epoch() === startMeetingsEpoch
            );
          },
        })
        .catch(() => undefined);
    };

    const existing = qc.getQueryData(notesKey);
    if (existing) syncNotesBody(existing);

    const queryCache = typeof qc.getQueryCache === 'function' ? qc.getQueryCache() : null;
    if (!queryCache || typeof queryCache.subscribe !== 'function') return;
    return queryCache.subscribe((event) => {
      if (event.type !== 'updated') return;
      const key = event.query.queryKey;
      if (
        Array.isArray(key) &&
        key.length === notesKey.length &&
        key.every((part, idx) => part === notesKey[idx])
      ) {
        syncNotesBody(event.query.state.data);
      }
    });
  }, [
    momentsCache,
    qc,
    role,
    effectiveIsRecorder,
    effectiveReadOnly,
    accessRevoked,
    hasUserId,
    userId,
    serverUrl,
    orgSlug,
    meetingId,
    meeting,
  ]);

  function handleJumpToFocusedSegment() {
    if (!resolvedFocusedSegmentId) return;
    setActiveTab('transcript');
    const focusedIndex = transcriptSegments.findIndex((seg) => seg.id === resolvedFocusedSegmentId);
    const nextWindow = buildTranscriptWindow(transcriptSegments, {
      focusedSegmentId: resolvedFocusedSegmentId,
      activeSegmentId: null,
      extraBefore: 0,
      extraAfter: 0,
    });
    const willLayoutChange = willFocusedSegmentLayoutChange({
      isAnyTranscriptFilterActive,
      currentStartIndex: transcriptWindow.startIndex,
      nextStartIndex: nextWindow.startIndex,
      focusedSegmentId: resolvedFocusedSegmentId,
      currentWindowItems: transcriptWindow.items,
    });
    focusedSegmentYRef.current = resetFocusedSegmentYForJump(
      focusedSegmentYRef.current,
      focusedIndex,
      willLayoutChange,
    );
    if (willLayoutChange) {
      segmentYMapRef.current = resetSegmentYMapForJump(
        segmentYMapRef.current,
        resolvedFocusedSegmentId,
        focusedIndex,
      );
    }
    setExtraBefore(0);
    setExtraAfter(0);
    pendingScrollSegmentIdRef.current = null;
    clearAllTranscriptFilters();
    setContextJumpSegmentId(null);
    setAutoFollow(false);
    setWindowAnchorSegmentId(null);
    userScrolledRef.current = false;
    lastScrolledYRef.current = null;
    setJumpToken((n) => n + 1);
  }

  function handleToggleTranscriptFilter(filter: LineFilter) {
    pendingScrollSegmentIdRef.current = null;
    setContextJumpSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
    setWindowAnchorSegmentId(null);
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
    setActiveTranscriptFilter((prev) => (prev === filter ? null : filter));
  }

  function handleSelectTranscriptSpeaker(speakerLabel: string | null) {
    if (speakerLabel === null && selectedSpeaker === null) return;
    pendingScrollSegmentIdRef.current = null;
    setContextJumpSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
    setWindowAnchorSegmentId(null);
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
    setSelectedSpeaker((prev) => (prev === speakerLabel ? null : speakerLabel));
  }

  function handleChangeTranscriptSearch(nextQuery: string) {
    pendingScrollSegmentIdRef.current = null;
    setContextJumpSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
    setWindowAnchorSegmentId(null);
    setTranscriptSearchQuery(nextQuery);
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
  }

  function handleClearTranscriptSearch() {
    pendingScrollSegmentIdRef.current = null;
    setTranscriptSearchQuery('');
    setActiveSearchMatchIndex(0);
    setSearchNavToken(0);
    setWindowAnchorSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
  }

  function handleStepTranscriptSearchMatch(delta: -1 | 1) {
    if (!hasSearchQuery || filteredTranscriptSegments.length === 0) return;
    const nextIdx = stepMatchIndex(clampedMatchIndex, delta, filteredTranscriptSegments.length);
    const targetSeg = filteredTranscriptSegments[nextIdx];
    setActiveSearchMatchIndex(nextIdx);
    setSearchNavToken((n) => n + 1);
    setAutoFollow(false);
    userScrolledRef.current = false;
    if (targetSeg) {
      if (nextIdx < transcriptWindow.startIndex || nextIdx >= transcriptWindow.endIndex) {
        segmentYMapRef.current = resetSegmentYMapForJump(segmentYMapRef.current, targetSeg.id, nextIdx);
        setExtraBefore(0);
        setExtraAfter(0);
        pendingScrollSegmentIdRef.current = targetSeg.id;
        setWindowAnchorSegmentId(targetSeg.id);
      } else {
        scrollOrQueueSegment(targetSeg.id);
      }
    }
  }

  function handleClearTranscriptFilter() {
    pendingScrollSegmentIdRef.current = null;
    clearAllTranscriptFilters();
    setWindowAnchorSegmentId(null);
    setExtraBefore(0);
    setExtraAfter(0);
  }

  function handleViewSegmentInContext(segmentId: string) {
    setActiveTab('transcript');
    const targetIdx = transcriptSegments.findIndex((seg) => seg.id === segmentId);
    segmentYMapRef.current = resetSegmentYMapForJump(segmentYMapRef.current, segmentId, targetIdx);
    clearAllTranscriptFilters();
    setContextJumpSegmentId(segmentId);
    setAutoFollow(false);
    setExtraBefore(0);
    setExtraAfter(0);
    userScrolledRef.current = false;
    lastAutoScrolledIdRef.current = null;
    pendingScrollSegmentIdRef.current = segmentId;
    setWindowAnchorSegmentId(segmentId);
  }

  async function handleCopyTranscriptQuote(segment: MeetingTranscriptSegment) {
    if (!mountedRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const quote = formatTranscriptQuote(segment);
    const timeLabel = formatTranscriptClock(segment.startSeconds) ?? '00:00';
    const sanitizedTitle = sanitizeMeetingShareTitle(meeting?.title);
    const outcome = await copyOrShareQuoteText(quote, activeSharePort, sanitizedTitle || undefined);
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    if (outcome === 'copied') {
      setCopiedSegmentId(segment.id);
      setTranscriptQuoteFeedback({
        tone: 'info',
        text: t('meetings.detail.transcript.quoteCopiedAt', { time: timeLabel }),
      });
      if (copiedQuoteTimerRef.current !== null) {
        clearTimeout(copiedQuoteTimerRef.current);
      }
      copiedQuoteTimerRef.current = setTimeout(() => {
        copiedQuoteTimerRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setCopiedSegmentId((prev) => (prev === segment.id ? null : prev));
        }
      }, 2000);
    } else if (outcome === 'shared') {
      setTranscriptQuoteFeedback({
        tone: 'info',
        text: t('meetings.detail.transcript.quoteSharedAt', { time: timeLabel }),
      });
    } else if (outcome === 'dismissed') {
      setTranscriptQuoteFeedback(null);
    } else {
      setTranscriptQuoteFeedback({
        tone: 'danger',
        text: t('meetings.detail.transcript.quoteCopyFailed'),
      });
    }
  }

  async function handleToggleLineHighlight(segment: MeetingTranscriptSegment) {
    if (!mountedRef.current || highlightActingRef.current || effectiveReadOnly || accessRevoked) {
      return;
    }
    if (
      !canMarkTranscriptLine({
        role,
        segmentStage: segment.stage,
        startSeconds: segment.startSeconds,
        isReadOnly: effectiveReadOnly,
        accessRevoked,
      })
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const targetSecond = secondOf(segment.startSeconds);
    const timeLabel = formatTranscriptClock(segment.startSeconds) ?? '00:00';
    const existing = ownSingleAt(meetingHighlights, segment.startSeconds);
    highlightActingRef.current = true;
    setTogglingHighlightSecond(targetSecond);
    setHighlightFeedback(null);

    try {
      const outcome = existing
        ? await removeMeetingHighlight(
            {
              client,
              isOffline: effectiveReadOnly,
              onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch),
            },
            {
              meetingId,
              highlightId: existing.id,
              role,
              isRecorder: effectiveIsRecorder,
              mine: true,
            },
          )
        : await addMeetingHighlight(
            {
              client,
              isOffline: effectiveReadOnly,
              onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch),
            },
            {
              meetingId,
              startSeconds: targetSecond,
              endSeconds: targetSecond,
              role,
            },
          );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'highlight-not-found') {
          if (existing) {
            qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
              prev
                ? {
                    ...prev,
                    highlights: prev.highlights.filter((h) => h.id !== existing.id),
                  }
                : prev,
            );
          }
          await qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true });
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) {
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        setHighlightFeedback({
          tone: 'danger',
          text: formatMeetingOutcomeMessage(outcome),
        });
        return;
      }

      if (existing) {
        qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
          prev
            ? {
                ...prev,
                highlights: prev.highlights.filter((h) => h.id !== existing.id),
              }
            : prev,
        );
      } else {
        const addedId = outcome.value.highlightId;
        qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) => {
          const list = prev?.highlights ?? [];
          if (list.some((h) => h.id === addedId)) {
            return prev ?? { meetingId, highlights: list };
          }
          const next = [
            ...list,
            {
              id: addedId,
              startSeconds: targetSecond,
              endSeconds: targetSecond,
              mine: true,
              markedBy: null,
            },
          ].sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
          return { meetingId, highlights: next };
        });
      }
      await qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true });
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (existing) {
        setHighlightFeedback({
          tone: 'info',
          text: t('meetings.detail.highlights.removedSuccess'),
        });
      } else {
        const created = 'created' in outcome.value ? outcome.value.created : true;
        setHighlightFeedback({
          tone: 'info',
          text: created
            ? t('meetings.detail.highlights.markedSuccess', { time: timeLabel })
            : t('meetings.detail.highlights.alreadyMarked', { time: timeLabel }),
        });
      }
    } finally {
      if (scopeRef.current === activeScope) {
        highlightActingRef.current = false;
        if (mountedRef.current) {
          setTogglingHighlightSecond(null);
        }
      }
    }
  }

  async function handleExportTranscript(format: MobileTranscriptExportFormat) {
    if (!mountedRef.current || transcriptExportActingRef.current || !canExportTranscript) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    transcriptExportActingRef.current = true;
    setExportingTranscriptFormat(format);
    setTranscriptExportFeedback(null);

    try {
      const outcome = await downloadMeetingTranscriptExport(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch),
        },
        {
          meetingId,
          format,
          role,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        setTranscriptExportFeedback({
          tone: 'danger',
          text: formatMeetingOutcomeMessage(outcome),
        });
        return;
      }

      const sharePayload = buildTranscriptSharePayload({
        text: outcome.value.text,
        filename: outcome.value.filename,
        meetingTitle: sanitizeMeetingShareTitle(meeting?.title) || null,
      });
      const shared = await activeSharePort.shareText(sharePayload);
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (shared === 'shared') {
        setTranscriptExportFeedback({
          tone: 'info',
          text: t('meetings.detail.transcript.export.sharedSuccess', {
            format: `.${format}`,
          }),
        });
      } else if (shared === 'dismissed') {
        setTranscriptExportFeedback(null);
      } else {
        setTranscriptExportFeedback({
          tone: 'danger',
          text: t('meetings.detail.shareUnavailable'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope) {
        transcriptExportActingRef.current = false;
        if (mountedRef.current) {
          setExportingTranscriptFormat(null);
        }
      }
    }
  }

  const isTranscriptLoading =
    (transcriptQuery.isPending || transcriptQuery.isFetching || retryingTranscript) && shouldLoadTranscript;
  const isTranscriptError = transcriptQuery.isError && !transcriptQuery.isFetching && !retryingTranscript;

  function applyResolvedCitationJump(
    resolved: { segmentId: string | null; isExactSegment: boolean; seekSeconds: number },
    seekAudio: boolean,
  ) {
    setActiveTab('transcript');
    setCitedSegmentId(resolved.isExactSegment ? resolved.segmentId : null);
    setContextJumpSegmentId(null);
    if (resolved.segmentId) {
      const targetIdx = transcriptSegments.findIndex((seg) => seg.id === resolved.segmentId);
      const needsWindowShift =
        isAnyTranscriptFilterActive ||
        !transcriptWindow.items.some((seg) => seg.id === resolved.segmentId);
      if (isAnyTranscriptFilterActive) {
        segmentYMapRef.current = resetSegmentYMapForJump(
          segmentYMapRef.current,
          resolved.segmentId,
          targetIdx,
        );
        clearAllTranscriptFilters();
        setExtraBefore(0);
        setExtraAfter(0);
      }
      userScrolledRef.current = false;
      if (!canPlayAudio) {
        setAutoFollow(false);
      }
      if (targetIdx >= 0) {
        if (needsWindowShift) {
          if (!isAnyTranscriptFilterActive) {
            segmentYMapRef.current = resetSegmentYMapForJump(
              segmentYMapRef.current,
              resolved.segmentId,
              targetIdx,
            );
            setExtraBefore(0);
            setExtraAfter(0);
          }
          pendingScrollSegmentIdRef.current = resolved.segmentId;
          setWindowAnchorSegmentId(resolved.segmentId);
        } else {
          scrollOrQueueSegment(resolved.segmentId);
        }
      }
    }
    if (seekAudio && canPlayAudio) {
      void handleSeekAndPlay(resolved.seekSeconds, !resolved.segmentId);
    }
  }

  useEffect(() => {
    if (!pendingCitation) return;
    const action = resolveCitationJumpAction({
      segments: transcriptSegments,
      citation: pendingCitation,
      isTranscriptLoading,
      isTranscriptError,
      isOffline: effectiveReadOnly,
    });
    if (action.kind === 'jump') {
      lastUnavailableCitationRef.current = null;
      setPendingCitation(null);
      setCitationNotice(null);
      applyResolvedCitationJump(action.target, false);
    } else if (action.kind === 'unavailable') {
      lastUnavailableCitationRef.current = pendingCitation;
      setPendingCitation(null);
      setCitationNotice({ kind: action.reason });
    }
  }, [pendingCitation, transcriptSegments, isTranscriptLoading, isTranscriptError, effectiveReadOnly]);

  function handleJumpToCitation(citation: AskVyCitationTarget) {
    const action = resolveCitationJumpAction({
      segments: transcriptSegments,
      citation,
      isTranscriptLoading,
      isTranscriptError,
      isOffline: effectiveReadOnly,
    });
    if (action.kind === 'jump') {
      lastUnavailableCitationRef.current = null;
      setPendingCitation(null);
      setCitationNotice(null);
      applyResolvedCitationJump(action.target, true);
      return;
    }
    if (action.kind === 'defer') {
      lastUnavailableCitationRef.current = null;
      setPendingCitation(citation);
      setCitationNotice({ kind: 'loading' });
      if (canPlayAudio) {
        void handleSeekAndPlay(action.seekSeconds, false);
      }
      return;
    }
    lastUnavailableCitationRef.current = citation;
    setPendingCitation(null);
    setCitationNotice({ kind: action.reason });
    if (canPlayAudio) {
      void handleSeekAndPlay(action.seekSeconds, false);
    }
  }

  async function handleSpeakerRenamed(result: { oldLabel: string; newName: string; lines: number }) {
    setSpeakerFeedback({
      tone: 'info',
      text: t('meetings.detail.speaker.renamedSuccess', {
        count: String(result.lines),
        from: result.oldLabel,
        to: result.newName,
      }),
    });
    qc.setQueryData<MeetingTranscript>(transcriptQueryKey, (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.map((seg) =>
          seg.stage === 'draft' && seg.speakerLabel === result.oldLabel
            ? { ...seg, speakerLabel: result.newName, corrected: true }
            : seg,
        ),
      };
    });
    updateTranscriptSearchSpeakerCache(qc, {
      serverUrl,
      orgSlug,
      userId,
      meetingId,
      oldLabel: result.oldLabel,
      newName: result.newName,
    });
    await Promise.all([
      qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
      qc.invalidateQueries({ queryKey: transcriptQueryKey, exact: true }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'speaker-suggestions', serverUrl, orgSlug, userId ?? '', meetingId],
      }),
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'transcript-search', serverUrl, orgSlug, userId ?? ''] }),
    ]);
  }

  async function handleSpeakerLabelGone() {
    await Promise.all([
      qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
      qc.invalidateQueries({ queryKey: transcriptQueryKey, exact: true }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'speaker-suggestions', serverUrl, orgSlug, userId ?? '', meetingId],
      }),
      qc.invalidateQueries({ queryKey: ['meetings', 'transcript-search', serverUrl, orgSlug, userId ?? ''] }),
    ]);
  }

  async function handleTranscriptSegmentCorrected(result: {
    segmentId: string;
    startSeconds: number;
    text?: string;
    speakerLabel?: string;
  }) {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (result.text !== undefined) {
      setTranscriptEditRevision((n) => n + 1);
    }
    qc.setQueryData<MeetingTranscript>(transcriptQueryKey, (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        segments: prev.segments.map((seg) =>
          seg.id === result.segmentId && seg.stage === 'draft'
            ? {
                ...seg,
                ...(result.text !== undefined ? { text: result.text } : {}),
                ...(result.speakerLabel !== undefined ? { speakerLabel: result.speakerLabel } : {}),
                corrected: true,
              }
            : seg,
        ),
      };
    });
    await invalidateMeetingQueriesAfterTranscriptCorrect(qc, {
      serverUrl,
      orgSlug,
      userId,
      meetingId,
    });
    if (isSameTenantEpoch(activeScope, startEpoch)) {
      setLineEditFeedback({
        tone: 'info',
        text: t('meetings.detail.transcriptEdit.savedSuccess', {
          time: formatTranscriptClock(result.startSeconds) ?? '00:00',
        }),
      });
    }
  }

  async function handleTranscriptSegmentGone() {
    await invalidateMeetingQueriesAfterTranscriptCorrect(qc, {
      serverUrl,
      orgSlug,
      userId,
      meetingId,
    });
  }

  function handleTranscriptWordReplaced(result: { segments: number; occurrences: number }) {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    setCachedDetail(null);
    setEditingSegment(null);
    setTranscriptEditRevision((n) => n + 1);
    setWordReplaceFeedback({
      tone: 'info',
      text: t('meetings.detail.wordReplace.bannerSuccess', {
        occurrences: String(result.occurrences),
        segments: String(result.segments),
      }),
    });
  }

  const cachedDraftChapters = redactionModalOpen
    ? qc.getQueryData<MeetingChapters>([
        'meetings',
        'chapters',
        serverUrl,
        orgSlug,
        userId ?? '',
        meetingId,
      ])?.draft
    : undefined;
  const redactionSources = useMemo(
    () => ({
      meetingTitle: meeting?.title,
      place: meeting?.place ?? null,
      segments: transcriptSegments,
      draftResult: results?.draft ?? null,
      items: results?.items ?? [],
      draftChapters: cachedDraftChapters,
    }),
    [
      meeting?.title,
      meeting?.place,
      transcriptSegments,
      results?.draft,
      results?.items,
      cachedDraftChapters,
    ],
  );

  function handleMeetingRedacted(result: MeetingTranscriptRedacted) {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    setCachedDetail(null);
    setLastRedactedSummary(result);
    setRedactionRevision((n) => n + 1);
    setEditingSegment(null);
    setWordReplaceModalOpen(false);
    setChatRecapModalOpen(false);
    setFollowupModalOpen(false);
    setFollowupSentNotice(null);
    setRenameTargetLabel(null);
  }

  async function handleReloadDraftSourcesForRedaction() {
    await detailQuery.refetch();
    if (shouldLoadTranscript) {
      void transcriptQuery.refetch();
    }
  }

  function handleMeetingNotFoundFromQuery(
    preserveQueryKey: QueryKey,
    startEpoch: number,
    activeScope: string,
  ) {
    void meetingsCache.evictMeeting({
      serverUrl,
      orgSlug,
      userId,
      meetingId,
      expectedEpoch: startEpoch,
    });
    const registeredMomentsCache = getRegisteredMomentsSearchCache();
    if (registeredMomentsCache) {
      void registeredMomentsCache.evictMeeting({
        serverUrl,
        orgSlug,
        userId,
        meetingId,
      });
    }
    evictNotFoundMeetingQueries(qc, {
      serverUrl,
      orgSlug,
      meetingId,
      preserveQueryKey,
    });
    if (mountedRef.current && scopeRef.current === activeScope) {
      resetRenameEditor();
      resetActionEditors();
      setRenameTargetLabel(null);
      setEditingSegment(null);
      setWordReplaceModalOpen(false);
      setWordReplaceFeedback(null);
      setRedactionModalOpen(false);
      setChatRecapModalOpen(false);
      setFollowupModalOpen(false);
      setFollowupSentNotice(null);
      setLastRedactedSummary(null);
      setPendingCitation(null);
      setCitationNotice(null);
      setCachedDetail(null);
      setCachedListLinks(null);
      setActionTriageFilter('all');
      onMeetingNotFound?.(meetingId);
    }
  }

  function handleScopeRevokedFromChild() {
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
    clearRevokedMeetingsQueries(qc, {
      serverUrl,
      orgSlug,
      preserveQueryKey: transcriptQueryKey,
    });
    if (mountedRef.current && scopeRef.current === activeScope) {
      resetRenameEditor();
      resetPlaceEditor();
      resetVoiceCueState();
      resetActionEditors();
      setRenameTargetLabel(null);
      setEditingSegment(null);
      setWordReplaceModalOpen(false);
      setWordReplaceFeedback(null);
      setRedactionModalOpen(false);
      setChatRecapModalOpen(false);
      setFollowupModalOpen(false);
      setFollowupSentNotice(null);
      setLastRedactedSummary(null);
      setPendingCitation(null);
      setCitationNotice(null);
      setCachedDetail(null);
      setCachedListLinks(null);
      setActionTriageFilter('all');
    }
  }

  function handleScopeRevokedFromDraft() {
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
    clearRevokedMeetingsQueries(qc, {
      serverUrl,
      orgSlug,
      preserveQueryKey: detailQueryKey,
    });
    if (mountedRef.current && scopeRef.current === activeScope) {
      resetRenameEditor();
      resetPlaceEditor();
      resetVoiceCueState();
      resetActionEditors();
      setRenameTargetLabel(null);
      setEditingSegment(null);
      setWordReplaceModalOpen(false);
      setWordReplaceFeedback(null);
      setRedactionModalOpen(false);
      setChatRecapModalOpen(false);
      setFollowupModalOpen(false);
      setFollowupSentNotice(null);
      setLastRedactedSummary(null);
      setPendingCitation(null);
      setCitationNotice(null);
      setCachedDetail(null);
      setCachedListLinks(null);
      setActionTriageFilter('all');
    }
    if (!isReadOnly && hasUserId) {
      void detailQuery.refetch();
    }
  }

  function handleMeetingNotFoundFromDraft() {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    handleMeetingNotFoundFromQuery(detailQueryKey, startEpoch, activeScope);
    if (!isReadOnly && hasUserId) {
      void detailQuery.refetch();
    }
  }

  async function handleRefreshMeetingResults(): Promise<RefreshedMeetingDraftState | null> {
    const refreshed = await detailQuery.refetch();
    if (refreshed.isError || !refreshed.data?.results) return null;
    return {
      results: refreshed.data.results,
      summaryTemplate: refreshed.data.meeting.summaryTemplate,
      minutesTemplate: refreshed.data.meeting.minutesTemplate,
    };
  }

  async function handleRefreshMeetingSettings(): Promise<boolean> {
    const refreshed = await detailQuery.refetch();
    return !refreshed.isError && Boolean(refreshed.data?.meeting);
  }

  async function handleMeetingDeleted(deletedId: string): Promise<void> {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    void activeAudioPort.dispose({ serverUrl, orgSlug, meetingId: deletedId });
    await meetingsCache
      .evictMeeting({
        serverUrl,
        orgSlug,
        userId,
        meetingId: deletedId,
        expectedEpoch: startEpoch,
      })
      .catch(() => undefined);
    const registeredMomentsCache = getRegisteredMomentsSearchCache();
    if (registeredMomentsCache) {
      await registeredMomentsCache
        .evictMeeting({
          serverUrl,
          orgSlug,
          userId,
          meetingId: deletedId,
        })
        .catch(() => undefined);
    }
    evictDeletedMeetingQueries(qc, {
      serverUrl,
      orgSlug,
      meetingId: deletedId,
    });
    // Always notify the parent list even if the user navigated Back mid-delete so its offline cachedSnapshot drops the deleted meeting.
    onMeetingNotFound?.(deletedId);
    if (mountedRef.current && scopeRef.current === activeScope) {
      resetRenameEditor();
      resetPlaceEditor();
      resetVoiceCueState();
      resetActionEditors();
      setRenameTargetLabel(null);
      setEditingSegment(null);
      setWordReplaceModalOpen(false);
      setWordReplaceFeedback(null);
      setRedactionModalOpen(false);
      setChatRecapModalOpen(false);
      setFollowupModalOpen(false);
      setFollowupSentNotice(null);
      setLastRedactedSummary(null);
      setPendingCitation(null);
      setCitationNotice(null);
      setCachedDetail(null);
      onBack();
    }
  }

  async function handleAfterPublish() {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    qc.removeQueries({
      queryKey: ['meetings', 'redact-candidates', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'followup-draft', serverUrl, orgSlug, userId ?? '', meetingId],
    });
    qc.removeQueries({
      queryKey: ['meetings', 'followup-note-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'brief-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      // Same normalized key CatchUpCard reads with (#11357).
      queryKey: [
        'meetings',
        'catch-up',
        serverUrl,
        orgSlug,
        (userId ?? '').trim().toLowerCase(),
        meetingId.trim().toLowerCase(),
      ],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'translations', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'translation-status', serverUrl, orgSlug, userId ?? '', meetingId],
    });
    qc.removeQueries({
      queryKey: ['meetings', 'minutes-versions', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'speaking-style', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    setEditingSegment(null);
    setRedactionModalOpen(false);
    setChatRecapModalOpen(false);
    setFollowupModalOpen(false);
    const refreshed = await detailQuery.refetch();
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const refreshedReason = refreshed?.isError ? (refreshed.error?.reason ?? null) : null;
    if (
      refreshedReason === 'auth' ||
      refreshedReason === 'module-disabled' ||
      refreshedReason === 'not-found'
    ) {
      return;
    }
    if (shouldLoadTranscript) {
      void transcriptQuery.refetch();
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'decisions', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'brief-facts', serverUrl, orgSlug] }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'next-status', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'chapters', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'chapters-status', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true }),
    ]);
  }

  function handleRefreshAll() {
    if (isReadOnly || !hasUserId) return;
    qc.removeQueries({
      queryKey: ['meetings', 'redact-candidates', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void detailQuery.refetch();
    if (shouldLoadTranscript) {
      void transcriptQuery.refetch();
    }
    void qc.invalidateQueries({
      queryKey: ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      // Same normalized key CatchUpCard reads with (#11357).
      queryKey: [
        'meetings',
        'catch-up',
        serverUrl,
        orgSlug,
        (userId ?? '').trim().toLowerCase(),
        meetingId.trim().toLowerCase(),
      ],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'translations', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'translation-status', serverUrl, orgSlug, userId ?? '', meetingId],
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'minutes-versions', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'speaking-style', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'ask-status', serverUrl, orgSlug, userId ?? ''],
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'speaker-links', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'speaker-suggestions', serverUrl, orgSlug, userId ?? '', meetingId],
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'smart-share-links', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'link-suggestions', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'labels', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'chapters', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'chapters-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'context-history', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'next-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'brief-facts', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'brief-status', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({
      queryKey: ['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId],
      exact: true,
    });
    void qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true });
  }

  const minutesView = useMemo(
    () => resolveMeetingMinutesView(results, { aiEnabled }),
    [results, aiEnabled],
  );

  const cachedTimeLabel = cachedDetail ? formatDateTimeShort(cachedDetail.cachedAt, locale) : '';
  const durationLabel = meeting ? formatMeetingDuration(meeting.lengthSeconds, locale) : null;
  const dateLabel = meeting ? formatMeetingDateTime(meeting, locale) : '';

  const allActionItems = useMemo(
    () => [...minutesView.publishedItems, ...minutesView.draftItems],
    [minutesView.publishedItems, minutesView.draftItems],
  );
  const visibleActionItems = useMemo(
    () => selectVisibleActionItemsForTriage(allActionItems, actionTriageFilter, triagePinnedItemIds),
    [allActionItems, actionTriageFilter, triagePinnedItemIds],
  );
  const triageCopy = getDetailBridgeTriageCopy(locale);
  const cleanItems = useMemo(() => selectCleanActionItems(allActionItems), [allActionItems]);
  const meetingReaders = useMemo(
    () => (meeting && 'readers' in meeting ? meeting.readers : []),
    [meeting],
  );
  const createAttendeeOptions = useMemo(
    () => attendeeOptionIds(meetingReaders, meeting?.recorderUserId ?? null, createWhoUserId),
    [meetingReaders, meeting?.recorderUserId, createWhoUserId],
  );
  const hasActiveItemEdit = useMemo(
    () => allActionItems.some((item) => activeEditItemIds.has(item.id)),
    [allActionItems, activeEditItemIds],
  );
  const hasActionItemMutationLock =
    createItemOpen || creatingItem || hasActiveItemEdit || deletingItemId !== null;
  const atActionItemsLimit = allActionItems.length >= ITEMS_PER_MEETING_MAX;

  const handleItemEditingStateChange = useCallback((itemId: string, active: boolean) => {
    setActiveEditItemIds((prev) => {
      const has = prev.has(itemId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const handleItemEditorOpenChange = useCallback((itemId: string, open: boolean) => {
    setMountedEditItemIds((prev) => {
      const has = prev.has(itemId);
      if (open === has) return prev;
      const next = new Set(prev);
      if (open) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  function formatMeetingOutcomeMessage(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  function handleStartRenameTitle() {
    if (!meeting || !canRenameTitle || renamingPending) return;
    setTitleDraft(meeting.title);
    setRenameErrorText(null);
    setRenameSuccessNotice(null);
    setRenamingTitle(true);
  }

  function handleCancelRenameTitle() {
    if (renamingPending) return;
    setRenamingTitle(false);
    setTitleDraft(meeting?.title ?? '');
    setRenameErrorText(null);
  }

  async function handleSubmitRenameTitle() {
    if (!meeting || !canRenameTitle || renamingPending || renameActingRef.current) return;
    const validated = validateMeetingRenameTitle(titleDraft, meeting.title);
    if (!validated.ok) {
      setRenameErrorText(
        validated.reason === 'empty'
          ? t('meetings.detail.rename.validation.empty')
          : t('meetings.detail.rename.validation.tooLong', { max: String(MEETING_TITLE_MAX) }),
      );
      return;
    }
    if (validated.unchanged) {
      setRenamingTitle(false);
      setRenameErrorText(null);
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const seq = ++renameSeqRef.current;
    renameActingRef.current = true;
    setRenamingPending(true);
    setRenameErrorText(null);
    setRenameSuccessNotice(null);

    try {
      const outcome = await renameMeetingTitle(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => renameSeqRef.current === seq,
          }),
        },
        {
          meetingId,
          title: validated.title,
          isRecorder: effectiveIsRecorder,
          role,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || renameSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        setRenameErrorText(formatMeetingOutcomeMessage(outcome));
        return;
      }

      const savedTitle = outcome.value.title;
      setRenamingTitle(false);
      setTitleDraft(savedTitle);
      setRenameErrorText(null);
      setRenameSuccessNotice(t('meetings.detail.rename.saved'));

      updateMeetingTitleInCaches(qc, {
        serverUrl,
        orgSlug,
        userId,
        meetingId,
        title: savedTitle,
      });

      setCachedDetail((prev) =>
        prev
          ? {
              ...prev,
              meeting: {
                ...prev.meeting,
                title: savedTitle,
              },
            }
          : prev,
      );
      onMeetingRenamed?.(meetingId, savedTitle);

      if (userId) {
        void meetingsCache
          .renameMeeting({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId,
            title: savedTitle,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
      }

      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'transcript-search', serverUrl, orgSlug, userId ?? ''],
        }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'decisions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && renameSeqRef.current === seq) {
        renameActingRef.current = false;
        if (mountedRef.current) {
          setRenamingPending(false);
        }
      }
    }
  }

  function handleStartEditPlace() {
    if (!meeting || !canEditPlace || placePending) return;
    setPlaceDraft(meeting.place ?? '');
    setPlaceErrorText(null);
    setPlaceStaleError(false);
    setPlaceSuccessNotice(null);
    setEditingPlace(true);
  }

  function handleCancelEditPlace() {
    if (placePending) return;
    setEditingPlace(false);
    setPlaceDraft(meeting?.place ?? '');
    setPlaceErrorText(null);
    setPlaceStaleError(false);
  }

  async function handleReloadForStalePlace() {
    if (placePending) return;
    setPlaceErrorText(null);
    setPlaceStaleError(false);
    const refreshed = await detailQuery.refetch();
    if (!mountedRef.current) return;
    if (!refreshed.isError && refreshed.data?.meeting) {
      setPlaceDraft(refreshed.data.meeting.place ?? '');
    }
  }

  async function handleSubmitPlace(explicitPlace?: string | null) {
    if (!meeting || !canEditPlace || placePending || placeActingRef.current) return;
    const rawTarget = explicitPlace !== undefined ? explicitPlace : placeDraft;
    const validated = validateMeetingPlace(rawTarget, meeting.place);
    if (!validated.ok) {
      setPlaceErrorText(
        t('meetings.detail.place.validation.tooLong', { max: String(MEETING_PLACE_MAX) }),
      );
      return;
    }
    if (validated.unchanged) {
      setEditingPlace(false);
      setPlaceErrorText(null);
      setPlaceStaleError(false);
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const seq = ++placeSeqRef.current;
    placeActingRef.current = true;
    setPlacePending(true);
    setPlaceErrorText(null);
    setPlaceStaleError(false);
    setPlaceSuccessNotice(null);

    try {
      const outcome = await setMeetingPlace(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => placeSeqRef.current === seq,
          }),
        },
        {
          meetingId,
          place: validated.place,
          basedOn: meeting.updatedAt,
          isRecorder: effectiveIsRecorder,
          role,
          accessRevoked,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || placeSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        if (outcome.reason === 'place-stale') {
          setPlaceStaleError(true);
        }
        setPlaceErrorText(formatMeetingOutcomeMessage(outcome));
        return;
      }

      const savedPlace = outcome.value.place;
      setEditingPlace(false);
      setPlaceDraft(savedPlace ?? '');
      setPlaceErrorText(null);
      setPlaceStaleError(false);
      setPlaceSuccessNotice(
        savedPlace ? t('meetings.detail.place.saved') : t('meetings.detail.place.cleared'),
      );

      updateMeetingPlaceInCaches(qc, {
        serverUrl,
        orgSlug,
        userId,
        meetingId,
        place: savedPlace,
      });

      setCachedDetail((prev) =>
        prev
          ? {
              ...prev,
              meeting: {
                ...prev.meeting,
                place: savedPlace,
              },
            }
          : prev,
      );

      if (userId && 'consentMethod' in meeting) {
        void meetingsCache
          .upsertDetail({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meeting: { ...meeting, place: savedPlace },
            results: results ?? null,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
      }

      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug] }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && placeSeqRef.current === seq) {
        placeActingRef.current = false;
        if (mountedRef.current) {
          setPlacePending(false);
        }
      }
    }
  }

  function formatVoiceCueResultText(result: VoiceCueDraftedResult): string {
    if (result.found === 0) return t('meetings.detail.voiceCues.none');
    const parts = [
      result.created > 0
        ? t('meetings.detail.voiceCues.created', { count: String(result.created) })
        : t('meetings.detail.voiceCues.nothingNew'),
    ];
    const skipped = [
      result.duplicate > 0
        ? t('meetings.detail.voiceCues.duplicate', { count: String(result.duplicate) })
        : '',
      result.empty > 0
        ? t('meetings.detail.voiceCues.empty', { count: String(result.empty) })
        : '',
      result.full > 0
        ? t('meetings.detail.voiceCues.full', { count: String(result.full) })
        : '',
    ].filter((entry) => entry !== '');
    if (skipped.length > 0) {
      parts.push(t('meetings.detail.voiceCues.left', { list: skipped.join(', ') }));
    }
    return parts.join(' ');
  }

  async function handleDraftVoiceCues() {
    if (!canScanVoiceCues || voiceCuePending || voiceCueActingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const seq = ++voiceCueSeqRef.current;
    voiceCueActingRef.current = true;
    setVoiceCuePending(true);
    setVoiceCueFeedback(null);

    try {
      const outcome = await draftVoiceCues(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => voiceCueSeqRef.current === seq,
          }),
        },
        {
          meetingId,
          role,
          isRecorder: effectiveIsRecorder,
          hasTranscript: Boolean(meeting?.hasTranscript || transcriptSegments.length > 0),
          accessRevoked,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || voiceCueSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        setVoiceCueFeedback({ tone: 'danger', text: formatMeetingOutcomeMessage(outcome) });
        return;
      }

      setVoiceCueFeedback({
        tone: 'info',
        text: formatVoiceCueResultText(outcome.value),
      });

      if (outcome.value.created > 0) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
          qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        ]);
      }
    } finally {
      if (scopeRef.current === activeScope && voiceCueSeqRef.current === seq) {
        voiceCueActingRef.current = false;
        if (mountedRef.current) {
          setVoiceCuePending(false);
        }
      }
    }
  }

  function handleOpenCreateActionItem() {
    if (!canCreateItem || creatingItem || bulkAccepting || atActionItemsLimit) return;
    setCreateTitle('');
    setCreateWho('');
    setCreateWhoUserId(null);
    setCreateWhen('');
    setCreateWhenDate('');
    setCreateErrorText(null);
    setActionSectionNotice(null);
    setCreateItemOpen(true);
  }

  function handleCancelCreateActionItem() {
    if (creatingItem) return;
    createSeqRef.current += 1;
    setCreateItemOpen(false);
    setCreateErrorText(null);
  }

  async function handleSubmitCreateActionItem() {
    if (!canCreateItem || creatingItem || createActingRef.current) return;
    const built = buildActionItemCreatePayload({
      meetingId,
      title: createTitle,
      who: createWho,
      whoUserId: createWhoUserId,
      when: createWhen,
      whenDate: createWhenDate,
    });
    if (!built.ok) {
      setCreateErrorText(actionItemFormErrorText(built.reason));
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const seq = ++createSeqRef.current;
    createActingRef.current = true;
    setCreatingItem(true);
    setCreateErrorText(null);
    setActionSectionNotice(null);

    try {
      const outcome = await createMeetingActionItem(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => createSeqRef.current === seq,
          }),
        },
        {
          meetingId,
          isRecorder: effectiveIsRecorder,
          role,
          title: built.payload.title,
          who: built.payload.who,
          whoUserId: built.payload.whoUserId,
          when: built.payload.when,
          whenDate: built.payload.whenDate,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || createSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        setCreateErrorText(formatMeetingOutcomeMessage(outcome));
        return;
      }

      setCreateItemOpen(false);
      setCreateTitle('');
      setCreateWho('');
      setCreateWhoUserId(null);
      setCreateWhen('');
      setCreateWhenDate('');
      setCreateErrorText(null);
      setActionSectionNotice({
        tone: 'info',
        text: t('meetings.detail.actionItem.createdSuccess'),
      });

      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && createSeqRef.current === seq) {
        createActingRef.current = false;
        if (mountedRef.current) {
          setCreatingItem(false);
        }
      }
    }
  }

  async function handleEditActionItemSubmit(
    item: MeetingActionItem,
    baseline: ActionItemEditBaseline,
    draft: ActionItemEditDraft,
  ): Promise<ActionItemEditSubmitOutcome> {
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    setActionSectionNotice(null);
    const outcome = await editMeetingActionItem(
      {
        client,
        isOffline: isReadOnly,
        onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch),
      },
      {
        item,
        isRecorder: effectiveIsRecorder,
        role,
        draft,
        baseline,
      },
    );

    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return { ok: false, conflict: false, lockedOut: true, message: t('meetings.detail.error.forbidden') };
    }

    if (!outcome.ok) {
      if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
        handleScopeRevokedFromDraft();
        return { ok: false, conflict: false, lockedOut: true, message: formatMeetingOutcomeMessage(outcome) };
      }
      if (outcome.reason === 'not-found' && outcome.code !== 'ACTION_ITEM_NOT_FOUND') {
        handleMeetingNotFoundFromDraft();
        return { ok: false, conflict: false, lockedOut: true, message: formatMeetingOutcomeMessage(outcome) };
      }
      if (outcome.reason === 'stale') {
        void qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        void qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] });
        return {
          ok: false,
          conflict: true,
          lockedOut: false,
          message: t('meetings.detail.actionItem.error.conflict'),
        };
      }
      if (
        (outcome.reason === 'not-found' && outcome.code === 'ACTION_ITEM_NOT_FOUND') ||
        outcome.reason === 'already-accepted' ||
        outcome.reason === 'already-dismissed' ||
        outcome.reason === 'item-locked'
      ) {
        const lockedMessage =
          outcome.code === 'ACTION_ITEM_NOT_FOUND'
            ? t('meetings.detail.actionItem.error.deletedOnServer')
            : formatMeetingOutcomeMessage(outcome);
        if (
          shouldSurfaceActionSectionNotice({
            filter: actionTriageFilterRef.current,
            outcomeKind: 'error',
          })
        ) {
          setActionSectionNotice({ tone: 'danger', text: lockedMessage });
        }
        void qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        void qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] });
        return {
          ok: false,
          conflict: false,
          lockedOut: true,
          message: lockedMessage,
        };
      }
      return {
        ok: false,
        conflict: false,
        lockedOut: false,
        message: formatMeetingOutcomeMessage(outcome),
      };
    }

    if (!outcome.value.unchanged) {
      const savedText = t('meetings.detail.actionItem.savedSuccess');
      setItemFeedback((prev) => ({
        ...prev,
        [item.id]: { tone: 'info', text: savedText },
      }));
      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
          exact: true,
        }),
      ]);
      if (isSameTenantEpoch(activeScope, startEpoch)) {
        const refreshedDetail = qc.getQueryData<LoadedMeetingDetail>(detailQueryKey);
        const updatedItem = refreshedDetail?.results?.items.find((row) => row.id === item.id) ?? null;
        if (
          shouldSurfaceActionSectionNotice({
            filter: actionTriageFilterRef.current,
            outcomeKind: 'success',
            itemAfterMutation: updatedItem,
          })
        ) {
          setActionSectionNotice({ tone: 'info', text: savedText });
        }
      }
    }

    return { ok: true };
  }

  async function handleReloadLatestActionItems(): Promise<MeetingResults | null> {
    const refreshed = await detailQuery.refetch();
    if (refreshed.isError || !refreshed.data?.results) return null;
    return refreshed.data.results;
  }

  async function handleExecuteDeleteActionItem(item: MeetingActionItem) {
    if (
      !mountedRef.current ||
      effectiveReadOnly ||
      role === 'viewer' ||
      !effectiveIsRecorder ||
      deletingItemRef.current !== null ||
      acceptingItemRef.current !== null
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    deletingItemRef.current = item.id;
    setDeletingItemId(item.id);
    setActionSectionNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    try {
      const outcome = await deleteMeetingActionItem(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch),
        },
        {
          item,
          isRecorder: effectiveIsRecorder,
          role,
          confirmed: true,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found' && outcome.code !== 'ACTION_ITEM_NOT_FOUND') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        const message =
          outcome.code === 'ACTION_ITEM_NOT_FOUND'
            ? t('meetings.detail.actionItem.error.deletedOnServer')
            : formatMeetingOutcomeMessage(outcome);
        setItemFeedback((prev) => ({
          ...prev,
          [item.id]: { tone: 'danger', text: message },
        }));
        if (
          shouldSurfaceActionSectionNotice({
            filter: actionTriageFilterRef.current,
            outcomeKind: 'error',
          })
        ) {
          setActionSectionNotice({ tone: 'danger', text: message });
        }
        if (
          outcome.code === 'ACTION_ITEM_NOT_FOUND' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'item-locked'
        ) {
          await Promise.all([
            qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
            qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
          ]);
        }
        return;
      }

      setActiveEditItemIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      setMountedEditItemIds((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
      setActionSectionNotice({
        tone: 'info',
        text: t('meetings.detail.actionItem.deletedSuccess'),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
          exact: true,
        }),
      ]);
    } finally {
      if (deletingItemRef.current === item.id) {
        deletingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setDeletingItemId(null);
        }
      }
    }
  }

  function handleConfirmDeleteActionItem(item: MeetingActionItem) {
    if (
      !mountedRef.current ||
      effectiveReadOnly ||
      accessRevoked ||
      !canDeleteActionItem({
        isRecorder: effectiveIsRecorder,
        role,
        stage: item.stage,
        status: item.status,
        isReadOnly: effectiveReadOnly,
      }) ||
      deletingItemRef.current !== null ||
      acceptingItemRef.current !== null ||
      bulkAccepting ||
      confirmAlertOpenRef.current
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
    const alertSeq = ++confirmAlertSeqRef.current;
    confirmAlertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (confirmAlertSeqRef.current === alertSeq) {
        confirmAlertOpenRef.current = false;
      }
    };
    try {
      Alert.alert(
        t('meetings.detail.actionItem.deleteConfirmTitle'),
        t('meetings.detail.actionItem.deleteConfirmBody', { title: item.title }),
        [
          {
            text: t('meetings.detail.actionItem.deleteCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.actionItem.deleteConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = confirmAlertSeqRef.current === alertSeq;
              releaseAlertGuard();
              if (!stillCurrentAlert || !isSameTenantEpoch(targetScope, startEpoch)) {
                return;
              }
              void latestActionCallbacksRef.current.executeDeleteActionItem(item);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }
  const shareText = useMemo(
    () =>
      !isModuleDisabled && !isNotFound && !isAuthError && !resultsRestricted && meeting
        ? formatPublishedMinutesForShare({
            title: meeting.title,
            heldAtLabel: dateLabel || null,
            results,
            locale,
          })
        : null,
    [isModuleDisabled, isNotFound, isAuthError, resultsRestricted, meeting, dateLabel, results, locale],
  );

  const canShowChatRecap = useMemo(
    () =>
      Boolean(meeting) &&
      canOpenMeetingChatRecap({
        isModuleDisabled,
        isNotFound,
        isAuthError,
        resultsRestricted,
        accessRevoked,
        results,
        title: meeting?.title ?? '',
        locale,
        orgMembers,
      }),
    [
      meeting,
      isModuleDisabled,
      isNotFound,
      isAuthError,
      resultsRestricted,
      accessRevoked,
      results,
      locale,
      orgMembers,
    ],
  );

  useEffect(() => {
    if (!canShowChatRecap) {
      setChatRecapModalOpen(false);
    }
  }, [canShowChatRecap]);

  const canShowFollowupEmail = useMemo(
    () =>
      Boolean(meeting) &&
      canOpenMeetingFollowup({
        isRecorder: effectiveIsRecorder,
        role,
        isModuleDisabled,
        isNotFound,
        isAuthError,
        resultsRestricted,
        accessRevoked,
        results,
      }),
    [
      meeting,
      effectiveIsRecorder,
      role,
      isModuleDisabled,
      isNotFound,
      isAuthError,
      resultsRestricted,
      accessRevoked,
      results,
    ],
  );

  const canShowFollowupRepliesCard = useMemo(
    () =>
      Boolean(meeting) &&
      canShowFollowupReplies({
        isRecorder: effectiveIsRecorder,
        role,
        isModuleDisabled,
        isNotFound,
        isAuthError,
        accessRevoked,
      }),
    [
      meeting,
      effectiveIsRecorder,
      role,
      isModuleDisabled,
      isNotFound,
      isAuthError,
      accessRevoked,
    ],
  );

  useEffect(() => {
    if (!canShowFollowupEmail) {
      setFollowupModalOpen(false);
    }
  }, [canShowFollowupEmail]);

  function handleFollowupSent(sent: MeetingFollowupSent) {
    setFollowupSentNotice(
      sent.suppressed > 0
        ? t('meetings.detail.followup.sentWithSuppressedNotice', {
            queued: String(sent.queued),
            suppressed: String(sent.suppressed),
          })
        : t('meetings.detail.followup.sentNotice', {
            count: String(sent.queued),
          }),
    );
  }

  async function handleCopyPublishedMinutes() {
    if (!shareText || !mountedRef.current || shareMinutesActingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++shareMinutesSeqRef.current;
    shareMinutesActingRef.current = true;
    try {
      const copied = await activeSharePort.copyText(shareText);
      if (!isSameReadableTenantEpoch(activeScope, startEpoch) || shareMinutesSeqRef.current !== seq) {
        return;
      }
      setShareFeedback(
        copied
          ? { tone: 'info', text: t('meetings.detail.copiedSuccess') }
          : { tone: 'danger', text: t('meetings.detail.shareUnavailable') },
      );
    } catch {
      if (isSameReadableTenantEpoch(activeScope, startEpoch) && shareMinutesSeqRef.current === seq) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareMinutesSeqRef.current === seq) {
        shareMinutesActingRef.current = false;
      }
    }
  }

  async function handleSharePublishedMinutes() {
    if (!shareText || !meeting || !mountedRef.current || shareMinutesActingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameReadableTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++shareMinutesSeqRef.current;
    shareMinutesActingRef.current = true;
    try {
      const sanitizedTitle = sanitizeMeetingShareTitle(meeting.title);
      const result = await activeSharePort.shareText({
        title: sanitizedTitle || undefined,
        message: shareText,
      });
      if (!isSameReadableTenantEpoch(activeScope, startEpoch) || shareMinutesSeqRef.current !== seq) {
        return;
      }
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.sharedSuccess') });
      } else if (result === 'dismissed') {
        setShareFeedback(null);
      } else {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
      }
    } catch {
      if (isSameReadableTenantEpoch(activeScope, startEpoch) && shareMinutesSeqRef.current === seq) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareMinutesSeqRef.current === seq) {
        shareMinutesActingRef.current = false;
      }
    }
  }

  async function handleExecuteBulkAccept() {
    if (
      !mountedRef.current ||
      effectiveReadOnly ||
      accessRevoked ||
      role === 'viewer' ||
      acceptingItemRef.current !== null ||
      deletingItemRef.current !== null ||
      hasActionItemMutationLock ||
      cleanItems.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++acceptingSeqRef.current;
    acceptingItemRef.current = '__bulk__';
    setBulkAccepting(true);
    setBulkFeedback(null);

    try {
      const outcome = await acceptCleanMeetingActionItems(
        {
          client,
          isOffline: effectiveReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, {
            isFresh: () => acceptingSeqRef.current === seq,
          }),
        },
        {
          meetingId,
          items: allActionItems,
          role,
          confirmed: true,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || acceptingSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevokedFromDraft();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundFromDraft();
          return;
        }
        const message =
          outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
            : t(safeMeetingErrorKey(outcome.reason));
        setBulkFeedback({ tone: 'danger', text: message });
        if (
          outcome.reason === 'no-clean-items' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'stale'
        ) {
          await qc.invalidateQueries({ queryKey: detailQueryKey, exact: true });
        }
        return;
      }

      const { accepted, skippedCount, failed } = outcome.value;
      if (failed.some((entry) => entry.reason === 'module-disabled' || entry.reason === 'auth')) {
        handleScopeRevokedFromDraft();
        return;
      }
      if (failed.length > 0) {
        const details = failed
          .map((entry) => `${entry.title}: ${t(safeMeetingErrorKey(entry.reason))}`)
          .join('; ');
        setBulkFeedback({
          tone: accepted > 0 ? 'warn' : 'danger',
          text: t('meetings.detail.bulkAcceptPartialFailed', {
            accepted: String(accepted),
            failedCount: String(failed.length),
            details,
          }),
        });
      } else if (skippedCount > 0) {
        setBulkFeedback({
          tone: 'info',
          text: t('meetings.detail.bulkAcceptPartialSkipped', {
            accepted: String(accepted),
            skipped: String(skippedCount),
          }),
        });
      } else {
        setBulkFeedback({
          tone: 'info',
          text: t('meetings.detail.bulkAcceptSuccess', { count: String(accepted) }),
        });
      }

      if (accepted > 0) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }),
          qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug] }),
          qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
          qc.invalidateQueries({ queryKey: ['meetings', 'context-history', serverUrl, orgSlug] }),
          qc.invalidateQueries({
            queryKey: ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId],
            exact: true,
          }),
        ]);
      }
    } finally {
      if (acceptingItemRef.current === '__bulk__' && acceptingSeqRef.current === seq) {
        acceptingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setBulkAccepting(false);
        }
      }
    }
  }

  latestActionCallbacksRef.current = {
    executeBulkAccept: handleExecuteBulkAccept,
    executeDeleteActionItem: handleExecuteDeleteActionItem,
  };

  function handleConfirmBulkAccept() {
    if (
      !mountedRef.current ||
      effectiveReadOnly ||
      accessRevoked ||
      role === 'viewer' ||
      cleanItems.length === 0 ||
      acceptingItemRef.current !== null ||
      deletingItemRef.current !== null ||
      hasActionItemMutationLock ||
      confirmAlertOpenRef.current
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
    const alertSeq = ++confirmAlertSeqRef.current;
    confirmAlertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (confirmAlertSeqRef.current === alertSeq) {
        confirmAlertOpenRef.current = false;
      }
    };
    const countText = String(cleanItems.length);
    try {
      Alert.alert(
        t('meetings.detail.bulkAcceptConfirmTitle', { count: countText }),
        t('meetings.detail.bulkAcceptConfirmBody', { count: countText }),
        [
          {
            text: t('meetings.detail.bulkAcceptCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.bulkAcceptConfirmAction'),
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = confirmAlertSeqRef.current === alertSeq;
              releaseAlertGuard();
              if (!stillCurrentAlert || !isSameTenantEpoch(targetScope, startEpoch)) {
                return;
              }
              void latestActionCallbacksRef.current.executeBulkAccept();
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  const openActionCount = useMemo(
    () => allActionItems.filter((item) => item.status === 'suggested').length,
    [allActionItems],
  );
  const { canJumpNextMeeting, canJumpMinutesLink: canJumpMinutesLinkBase } =
    resolveMobilePostStripJumpFlags({
      hasResults: Boolean(results),
      hasPublishedMinutes,
      resultsRestricted,
      accessRevoked,
      isModuleDisabled,
      isNotFound,
      isAuthError,
      isRecorder,
      effectiveIsRecorder,
      role,
    });
  const canJumpMinutesLink =
    canJumpMinutesLinkBase && canManageMeetingMinutesLinks({ isRecorder, role });
  const postStripModel = useMemo(
    () =>
      buildMobilePostStripModel({
        isPublished: hasPublishedMinutes,
        openActionCount,
        cleanActionCount: cleanItems.length,
        canFollowupEmail: canShowFollowupEmail,
        canChatRecap: canShowChatRecap,
        canCopyMinutes: shareText !== null,
        canJumpNextMeeting,
        canJumpMinutesLink,
      }),
    [
      hasPublishedMinutes,
      openActionCount,
      cleanItems.length,
      canShowFollowupEmail,
      canShowChatRecap,
      shareText,
      canJumpNextMeeting,
      canJumpMinutesLink,
    ],
  );

  function handlePostStripAction(kind: MobilePostStripActionKind) {
    switch (kind) {
      case 'followup-email':
        setFollowupSentNotice(null);
        setFollowupModalOpen(true);
        return;
      case 'chat-recap':
        setChatRecapModalOpen(true);
        return;
      case 'copy-minutes':
        void handleCopyPublishedMinutes();
        return;
      case 'next-meeting':
      case 'minutes-link':
        pendingFollowupJumpRef.current = kind;
        setActiveTab('followup');
        return;
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        ref={scrollViewRef}
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        onScrollBeginDrag={() => {
          userScrolledRef.current = true;
          pendingScrollSegmentIdRef.current = null;
          pendingFollowupJumpRef.current = null;
          if (audioSnapshot.status === 'playing' && autoFollow) {
            setAutoFollow(false);
          }
        }}
        refreshControl={
          <RefreshControl
            refreshing={
              (detailQuery.isFetching && !detailQuery.isPending) ||
              (transcriptQuery.isFetching && !transcriptQuery.isPending)
            }
            onRefresh={handleRefreshAll}
          />
        }
      >
      <View style={styles.row}>
        <SecondaryButton
          label={t('meetings.back')}
          accessibilityLabel={t('meetings.back')}
          onPress={onBack}
        />
        <View style={styles.actionsRow}>
          {!isReadOnly ? (
            <SecondaryButton
              label={t('meetings.refresh')}
              busy={
                (detailQuery.isFetching && !detailQuery.isPending) ||
                (transcriptQuery.isFetching && !transcriptQuery.isPending)
              }
              onPress={handleRefreshAll}
            />
          ) : null}
          <SecondaryButton
            label={t('meetings.openWeb')}
            onPress={() => void handleOpenWeb()}
          />
        </View>
      </View>

      {webFeedback ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="danger">
            <Body tone="danger">{webFeedback}</Body>
          </Banner>
        </View>
      ) : null}

      {isModuleDisabled ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
        </Banner>
      ) : isNotFound ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="danger">
            <Body tone="danger">{t('meetings.detail.notFound')}</Body>
          </Banner>
        </View>
      ) : detailQuery.isError && !isOffline ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="danger">
            <Body tone="danger">
              {errorReason === 'auth' ||
              errorReason === 'kernel-step-up' ||
              errorReason === 'rate-limited' ||
              errorReason === 'refused'
                ? t(safeMeetingErrorKey(errorReason))
                : t('meetings.detail.loadError')}
            </Body>
          </Banner>
        </View>
      ) : null}

      {isOffline && cachedDetail ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.offlineBanner', { time: cachedTimeLabel })}</Body>
        </Banner>
      ) : isOffline && !cachedDetail ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.offlineError')}</Body>
        </Banner>
      ) : null}

      {detailQuery.isPending && !isReadOnly && hasUserId && !meeting ? (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.loading')} />
          <Body tone="muted">{t('meetings.detail.loading')}</Body>
        </View>
      ) : null}

      {!isModuleDisabled && !isNotFound && !isAuthError && meeting ? (
        <>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            {renamingTitle ? (
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.rename.inputLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('meetings.detail.rename.inputLabel')}
                  value={titleDraft}
                  onChangeText={(next) => {
                    setTitleDraft(next);
                    if (renameErrorText) setRenameErrorText(null);
                  }}
                  maxLength={MEETING_TITLE_MAX + 50}
                  editable={!renamingPending && !isReadOnly}
                  returnKeyType="done"
                  onSubmitEditing={() => void handleSubmitRenameTitle()}
                  placeholder={t('meetings.detail.rename.placeholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                {renameErrorText ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Banner tone="danger">
                      <Body tone="danger">{renameErrorText}</Body>
                    </Banner>
                  </View>
                ) : null}
                <View style={styles.actionsRow}>
                  <PrimaryButton
                    label={
                      renamingPending
                        ? t('meetings.detail.rename.saving')
                        : t('meetings.detail.rename.save')
                    }
                    busy={renamingPending}
                    disabled={renamingPending || isReadOnly || titleDraft.trim().length === 0}
                    onPress={() => void handleSubmitRenameTitle()}
                  />
                  <SecondaryButton
                    label={t('meetings.detail.rename.cancel')}
                    disabled={renamingPending}
                    onPress={handleCancelRenameTitle}
                  />
                </View>
              </View>
            ) : (
              <View style={styles.row}>
                <View style={{ flex: 1, minWidth: 160 }}>
                  <Title>{meeting.title}</Title>
                </View>
                {canRenameTitle ? (
                  <SecondaryButton
                    label={t('meetings.detail.rename.button')}
                    accessibilityLabel={t('meetings.detail.rename.buttonA11y', { title: meeting.title })}
                    expanded={renamingTitle}
                    onPress={handleStartRenameTitle}
                  />
                ) : null}
              </View>
            )}
            {renameSuccessNotice && !renamingTitle ? (
              <View accessibilityLiveRegion="polite">
                <Banner tone="info">
                  <Body>{renameSuccessNotice}</Body>
                </Banner>
              </View>
            ) : null}
            <View style={styles.actionsRow}>
              <Badge label={t(meetingVisibilityLabelKey(meeting.visibility))} tone="info" />
              <Badge
                label={t(meetingStatusLabelKey(meeting.status))}
                tone={meeting.status === 'error' ? 'danger' : meeting.status === 'completed' ? 'success' : 'info'}
              />
            </View>
            {dateLabel ? <Body tone="muted">{dateLabel}</Body> : null}
            {durationLabel ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {`${t('meetings.detail.duration')}: ${durationLabel}`}
              </Text>
            ) : null}
            {editingPlace ? (
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.place.inputLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('meetings.detail.place.inputLabel')}
                  value={placeDraft}
                  onChangeText={(next) => {
                    setPlaceDraft(next);
                    if (placeErrorText) setPlaceErrorText(null);
                    if (placeStaleError) setPlaceStaleError(false);
                  }}
                  maxLength={MEETING_PLACE_MAX * 2}
                  editable={!placePending && !effectiveReadOnly}
                  returnKeyType="done"
                  onSubmitEditing={() => void handleSubmitPlace()}
                  placeholder={t('meetings.detail.place.placeholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                {placeErrorText ? (
                  <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Banner tone="danger">
                      <View style={{ gap: 8 }}>
                        <Body tone="danger">{placeErrorText}</Body>
                        {placeStaleError ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={t('meetings.detail.place.reloadButton')}
                              disabled={placePending}
                              onPress={() => void handleReloadForStalePlace()}
                            />
                          </View>
                        ) : null}
                      </View>
                    </Banner>
                  </View>
                ) : null}
                <View style={styles.actionsRow}>
                  <PrimaryButton
                    label={
                      placePending
                        ? t('meetings.detail.place.saving')
                        : t('meetings.detail.place.save')
                    }
                    busy={placePending}
                    disabled={placePending || effectiveReadOnly}
                    onPress={() => void handleSubmitPlace()}
                  />
                  {meeting.place ? (
                    <SecondaryButton
                      label={t('meetings.detail.place.clear')}
                      disabled={placePending || effectiveReadOnly}
                      onPress={() => void handleSubmitPlace(null)}
                    />
                  ) : null}
                  <SecondaryButton
                    label={t('meetings.detail.place.cancel')}
                    disabled={placePending}
                    onPress={handleCancelEditPlace}
                  />
                </View>
              </View>
            ) : (
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  {meeting.place ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.place')}: ${meeting.place}`}
                    </Text>
                  ) : null}
                </View>
                {canEditPlace ? (
                  <SecondaryButton
                    label={
                      meeting.place
                        ? t('meetings.detail.place.editButton')
                        : t('meetings.detail.place.addButton')
                    }
                    accessibilityLabel={t('meetings.detail.place.editButtonA11y')}
                    expanded={editingPlace}
                    onPress={handleStartEditPlace}
                  />
                ) : null}
              </View>
            )}
            {placeSuccessNotice && !editingPlace ? (
              <View accessibilityLiveRegion="polite">
                <Banner tone="info">
                  <Body>{placeSuccessNotice}</Body>
                </Banner>
              </View>
            ) : null}
          </View>

          {minutesView.aiOffNotice ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.aiOffNotice')}</Body>
            </Banner>
          ) : null}

          <View
            testID="meeting-detail-tablist"
            accessibilityRole="tablist"
            accessibilityLabel={t('meetings.detail.tabs.groupLabel')}
            style={styles.actionsRow}
          >
            {MEETING_DETAIL_MOBILE_TABS.map((tab) => {
              const selected = activeTab === tab;
              const label = t(meetingDetailMobileTabLabelKey(tab));
              return (
                <Pressable
                  key={tab}
                  testID={`meeting-detail-tab-${tab}`}
                  accessibilityRole="tab"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  onPress={() => setActiveTab(tab)}
                  style={{
                    minHeight: 44,
                    minWidth: 44,
                    flexGrow: 1,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: selected ? palette.primary : palette.border,
                    backgroundColor: selected ? palette.primary : palette.surface,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '600',
                      color: selected ? palette.primaryText : palette.text,
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View
            testID="meeting-detail-panel-summary"
            accessibilityElementsHidden={activeTab !== 'summary'}
            importantForAccessibility={activeTab === 'summary' ? 'auto' : 'no-hide-descendants'}
            onLayout={(event) => {
              if (activeTab !== 'summary' || event.nativeEvent.layout.height <= 0) return;
              summaryPanelYRef.current = event.nativeEvent.layout.y;
            }}
            style={activeTab === 'summary' ? { gap: 12 } : { display: 'none' }}
          >
            <MeetingDetailContextBridgeStrip
              key={`context-bridge:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              cachedLinks={initialMeeting?.links ?? cachedListLinks}
              openActionCount={openActionCount}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              locale={locale}
              isReadOnly={effectiveReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              resultsRestricted={resultsRestricted}
              accessRevoked={accessRevoked}
              onOpenWebEntity={(kind, targetId) => void handleOpenWebEntity(kind, targetId)}
              onOpenLinksTab={handleOpenLinksTab}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />

            {!resultsRestricted && postStripModel.visible ? (
              <View
                testID="meeting-detail-post-strip"
                style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}
              >
                <View style={styles.row}>
                  <SectionHeading>{t('meetings.detail.postStrip.title')}</SectionHeading>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(
                        postStripModel.statusKind === 'published'
                          ? 'meetings.detail.postStrip.statusPublished'
                          : 'meetings.detail.postStrip.statusDraft',
                      )}
                      tone={postStripModel.statusKind === 'published' ? 'success' : 'warn'}
                    />
                    {postStripModel.openActionCount > 0 ? (
                      <Badge
                        label={t('meetings.detail.postStrip.openActions', {
                          count: String(postStripModel.openActionCount),
                        })}
                        tone="info"
                      />
                    ) : null}
                    {postStripModel.cleanActionCount > 0 ? (
                      <Badge
                        label={t('meetings.detail.postStrip.cleanActions', {
                          count: String(postStripModel.cleanActionCount),
                        })}
                        tone="success"
                      />
                    ) : null}
                  </View>
                </View>
                {postStripModel.actions.length > 0 ? (
                  <View style={styles.actionsRow}>
                    {postStripModel.actions.map((action) => (
                      <Pressable
                        key={action.kind}
                        testID={`meeting-detail-post-action-${action.kind}`}
                        accessibilityRole="button"
                        accessibilityLabel={t(action.a11yKey)}
                        onPress={() => handlePostStripAction(action.kind)}
                        style={{
                          minHeight: 44,
                          minWidth: 44,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: '600',
                            color: palette.text,
                          }}
                        >
                          {t(action.labelKey)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            {resultsRestricted ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.resultsRestricted')}</Body>
            </Banner>
          ) : results ? (
            <>
              <View
                onLayout={(event) => {
                  if (activeTab !== 'summary' || event.nativeEvent.layout.height <= 0) return;
                  publishedCardYRef.current = event.nativeEvent.layout.y;
                }}
                style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
              >
                <View style={styles.row}>
                  <SectionHeading>{t('meetings.detail.publishedTitle')}</SectionHeading>
                  {minutesView.publishedTainted ? (
                    <Badge label={t('meetings.detail.taintedBadge')} tone="warn" />
                  ) : null}
                </View>

                {minutesView.hasPublished ? (
                  <View
                    onLayout={(event) => {
                      if (activeTab !== 'summary' || event.nativeEvent.layout.height <= 0) return;
                      publishedBodyYRef.current = event.nativeEvent.layout.y;
                    }}
                    style={{ gap: 10 }}
                  >
                    {minutesView.publishedTainted ? (
                      <Banner tone="warn">
                        <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
                      </Banner>
                    ) : null}
                    {minutesView.publishedSummary ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                          {t('meetings.detail.summaryTitle')}
                        </Text>
                        <Body>{minutesView.publishedSummary}</Body>
                      </View>
                    ) : null}
                    {minutesView.publishedDecisions.length > 0 ? (
                      <View
                        onLayout={(event) => {
                          if (activeTab !== 'summary' || event.nativeEvent.layout.height <= 0) return;
                          decisionsSectionYRef.current = event.nativeEvent.layout.y;
                        }}
                        style={{ gap: 6 }}
                      >
                        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                          {t('meetings.detail.decisionsTitle')}
                        </Text>
                        {minutesView.publishedDecisions.map((decision, idx) => (
                          <Body key={`decision-${idx}`}>{`- ${decision}`}</Body>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : (
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.unpublishedNotice')}</Body>
                  </Banner>
                )}

                {canOpenMinutesExport(results, minutesView.hasPublished) && !accessRevoked && !resultsRestricted ? (
                  <SecondaryButton label={reelText(locale, 'exportOpen')} onPress={() => setExportModalOpen(true)} />
                ) : null}

                {shareText !== null || canShowChatRecap || canShowFollowupEmail ? (
                  <View style={{ gap: 8, paddingTop: 4 }}>
                    <View style={styles.actionsRow}>
                      {canShowFollowupEmail ? (
                        <SecondaryButton
                          label={t('meetings.detail.followup.openButton')}
                          accessibilityLabel={t('meetings.detail.followup.openButtonA11y')}
                          onPress={() => {
                            setFollowupSentNotice(null);
                            setFollowupModalOpen(true);
                          }}
                        />
                      ) : null}
                      {canShowChatRecap ? (
                        <SecondaryButton
                          label={t('meetings.detail.chatRecap.openButton')}
                          accessibilityLabel={t('meetings.detail.chatRecap.openButtonA11y')}
                          onPress={() => setChatRecapModalOpen(true)}
                        />
                      ) : null}
                      {shareText !== null ? (
                        <>
                          <SecondaryButton
                            label={t('meetings.detail.copyMinutesButton')}
                            onPress={() => void handleCopyPublishedMinutes()}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.shareMinutesButton')}
                            onPress={() => void handleSharePublishedMinutes()}
                          />
                        </>
                      ) : null}
                    </View>
                    {shareText !== null || canShowChatRecap ? (
                      <Body tone="muted">{t('meetings.detail.shareExternalNotice')}</Body>
                    ) : null}
                    {followupSentNotice ? (
                      <View accessibilityLiveRegion="polite">
                        <Banner tone="info">
                          <Body>{followupSentNotice}</Body>
                        </Banner>
                      </View>
                    ) : null}
                    {shareFeedback ? (
                      <View
                        accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                        {...(shareFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                      >
                        <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                          <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                            {shareFeedback.text}
                          </Body>
                        </Banner>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>

              {!resultsRestricted ? (
                <PostMeetingQuickFollowupBar
                  key={`quick-followup:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  meetingTitle={meeting.title}
                  heldAtLabel={dateLabel || null}
                  results={results}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  locale={locale}
                  isReadOnly={effectiveReadOnly}
                  accessRevoked={accessRevoked}
                  sharePort={activeSharePort}
                  onOpenApprovals={onOpenApprovals}
                />
              ) : null}

              {!effectiveIsRecorder && role !== 'viewer' && hasPublishedMinutes && !resultsRestricted ? (
                <CatchUpCard
                  key={`catch-up:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  meetingTitle={meeting.title}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  isRecorder={effectiveIsRecorder}
                  hasPublishedMinutes={hasPublishedMinutes}
                  resultsRestricted={resultsRestricted}
                  locale={locale}
                  aiEnabled={aiEnabled}
                  isReadOnly={effectiveReadOnly}
                  hasLiveDetail={Boolean(liveData?.meeting)}
                  accessRevoked={accessRevoked}
                  sharePort={activeSharePort}
                  onScopeRevoked={handleScopeRevokedFromDraft}
                  onMeetingNotFound={handleMeetingNotFoundFromDraft}
                />
              ) : null}

              {role !== 'viewer' && hasPublishedMinutes && !resultsRestricted ? (
                <OverdueReminderCard
                  key={`overdue-reminder:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  hasPublishedMinutes={hasPublishedMinutes}
                  resultsRestricted={resultsRestricted}
                  locale={locale}
                  aiEnabled={aiEnabled}
                  isReadOnly={effectiveReadOnly}
                  hasLiveDetail={Boolean(liveData?.meeting)}
                  accessRevoked={accessRevoked}
                  sharePort={activeSharePort}
                  onScopeRevoked={handleScopeRevokedFromDraft}
                  onMeetingNotFound={handleMeetingNotFoundFromDraft}
                />
              ) : null}

              {role !== 'viewer' &&
              !resultsRestricted &&
              (hasPublishedMinutes || (effectiveIsRecorder && minutesView.hasDraft)) ? (
                <MinutesTranslationCard
                  key={`translation:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  meetingTitle={meeting.title}
                  meetingLanguage={meeting.language === 'en' ? 'en' : 'vi'}
                  meetingPlace={meeting.place ?? null}
                  heldAtLabel={dateLabel || null}
                  results={results}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  isRecorder={effectiveIsRecorder}
                  hasPublishedMinutes={hasPublishedMinutes}
                  hasDraftMinutes={minutesView.hasDraft}
                  resultsRestricted={resultsRestricted}
                  locale={locale}
                  aiEnabled={aiEnabled}
                  isReadOnly={effectiveReadOnly}
                  hasLiveDetail={Boolean(liveData?.meeting)}
                  accessRevoked={accessRevoked}
                  sharePort={activeSharePort}
                  onOpenWeb={() => void handleOpenWeb()}
                  onScopeRevoked={handleScopeRevokedFromDraft}
                  onMeetingNotFound={handleMeetingNotFoundFromDraft}
                />
              ) : null}

              {isRecorder && role !== 'viewer' ? (
                <DraftMinutesCard
                  meetingId={meetingId}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  visibility={meeting.visibility}
                  summaryTemplate={meeting.summaryTemplate}
                  minutesTemplate={
                    liveData?.meeting.minutesTemplate ??
                    (cachedOrInitialMeeting && 'minutesTemplate' in cachedOrInitialMeeting
                      ? cachedOrInitialMeeting.minutesTemplate
                      : null)
                  }
                  hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
                  results={results}
                  isRecorder={isRecorder}
                  role={role}
                  aiEnabled={aiEnabled}
                  isReadOnly={effectiveReadOnly}
                  isDetailPending={detailQuery.isPending && !isReadOnly}
                  hasLiveResults={Boolean(liveData?.results)}
                  hasActiveActionItemEdit={hasActionItemMutationLock}
                  onRefreshMeeting={handleRefreshMeetingResults}
                  onAfterPublish={handleAfterPublish}
                  onSummaryRunReady={(runId) => setSummaryRunId(runId)}
                  onScopeRevoked={handleScopeRevokedFromDraft}
                  onMeetingNotFound={handleMeetingNotFoundFromDraft}
                />
              ) : minutesView.hasDraft ? (
                <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
                  <View style={styles.row}>
                    <SectionHeading>{t('meetings.detail.draftTitle')}</SectionHeading>
                    {minutesView.draftTainted ? (
                      <Badge label={t('meetings.detail.taintedBadge')} tone="warn" />
                    ) : null}
                  </View>
                  {minutesView.draftTainted ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
                    </Banner>
                  ) : null}
                  {minutesView.draftSummary ? <Body>{minutesView.draftSummary}</Body> : null}
                  {minutesView.draftDecisions.map((decision, idx) => (
                    <Body key={`draft-decision-${idx}`}>{`- ${decision}`}</Body>
                  ))}
                </View>
              ) : null}

              <MeetingDetailActionTriageStrip
                key={`action-triage:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                meetingTitle={meeting.title}
                heldAtLabel={dateLabel || null}
                results={results}
                actionItems={allActionItems}
                activeFilter={actionTriageFilter}
                onSelectFilter={setActionTriageFilter}
                decisionsCount={minutesView.publishedDecisions.length}
                onJumpDecisions={
                  minutesView.publishedDecisions.length > 0 ? handleJumpDecisions : undefined
                }
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                locale={locale}
                isReadOnly={effectiveReadOnly}
                resultsRestricted={resultsRestricted}
                accessRevoked={accessRevoked}
                sharePort={activeSharePort}
              />

              <View style={{ gap: 10 }}>
                <View style={styles.row}>
                  <SectionHeading>
                    {t('meetings.detail.actionItemsTitle', {
                      count: String(allActionItems.length),
                    })}
                  </SectionHeading>
                  <View style={styles.actionsRow}>
                    {canCreateItem && !createItemOpen ? (
                      <SecondaryButton
                        label={t('meetings.detail.actionItem.addButton')}
                        accessibilityLabel={t('meetings.detail.actionItem.addA11y')}
                        disabled={
                          effectiveReadOnly ||
                          creatingItem ||
                          bulkAccepting ||
                          deletingItemId !== null ||
                          atActionItemsLimit
                        }
                        onPress={handleOpenCreateActionItem}
                      />
                    ) : null}
                    {cleanItems.length > 0 && role !== 'viewer' ? (
                      <SecondaryButton
                        label={
                          bulkAccepting
                            ? t('meetings.detail.bulkAccepting')
                            : t('meetings.detail.bulkAcceptButton', { count: String(cleanItems.length) })
                        }
                        accessibilityLabel={t('meetings.detail.bulkAcceptA11y', {
                          count: String(cleanItems.length),
                        })}
                        busy={bulkAccepting}
                        disabled={
                          effectiveReadOnly ||
                          acceptingItemId !== null ||
                          bulkAccepting ||
                          hasActionItemMutationLock
                        }
                        onPress={handleConfirmBulkAccept}
                      />
                    ) : null}
                  </View>
                </View>

                {hasActionItemMutationLock ? (
                  <Banner tone="warn">
                    <Body tone="warning">{t('meetings.detail.actionItem.editPendingBulkGuard')}</Body>
                  </Banner>
                ) : null}

                {canCreateItem && atActionItemsLimit ? (
                  <Body tone="muted">
                    {t('meetings.detail.actionItem.limitReached', {
                      max: String(ITEMS_PER_MEETING_MAX),
                    })}
                  </Body>
                ) : null}

                {actionSectionNotice ? (
                  <View
                    accessibilityLiveRegion={actionSectionNotice.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(actionSectionNotice.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={actionSectionNotice.tone}>
                      <Body tone={actionSectionNotice.tone === 'danger' ? 'danger' : 'normal'}>
                        {actionSectionNotice.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {!shouldCloseActionEditors && createItemOpen ? (
                  <ActionItemForm
                    mode="create"
                    title={createTitle}
                    who={createWho}
                    whoUserId={createWhoUserId}
                    when={createWhen}
                    whenDate={createWhenDate}
                    attendeeOptions={createAttendeeOptions}
                    orgMembers={orgMembers}
                    busy={creatingItem}
                    isReadOnly={isReadOnly}
                    errorText={createErrorText}
                    onChangeTitle={(val) => {
                      setCreateTitle(val);
                      if (createErrorText) setCreateErrorText(null);
                    }}
                    onChangeWho={(val) => {
                      setCreateWho(val);
                      if (createErrorText) setCreateErrorText(null);
                    }}
                    onChangeWhoUserId={(val) => {
                      setCreateWhoUserId(val);
                      if (createErrorText) setCreateErrorText(null);
                    }}
                    onChangeWhen={(val) => {
                      setCreateWhen(val);
                      if (createErrorText) setCreateErrorText(null);
                    }}
                    onChangeWhenDate={(val) => {
                      setCreateWhenDate(val);
                      if (createErrorText) setCreateErrorText(null);
                    }}
                    onSubmit={() => void handleSubmitCreateActionItem()}
                    onCancel={handleCancelCreateActionItem}
                  />
                ) : null}

                {bulkFeedback ? (
                  <View
                    accessibilityLiveRegion={bulkFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(bulkFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={bulkFeedback.tone}>
                      <Body
                        tone={
                          bulkFeedback.tone === 'danger'
                            ? 'danger'
                            : bulkFeedback.tone === 'warn'
                              ? 'warning'
                              : 'normal'
                        }
                      >
                        {bulkFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {allActionItems.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.actionItemsEmpty')}</Body>
                ) : visibleActionItems.length === 0 ? (
                  <View style={{ gap: 8 }}>
                    <Body tone="muted">{triageCopy.triageFilteredEmpty}</Body>
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={triageCopy.triageResetFilter}
                        accessibilityLabel={triageCopy.triageResetFilterA11y}
                        onPress={() => setActionTriageFilter('all')}
                      />
                    </View>
                  </View>
                ) : (
                  visibleActionItems.map((item) => (
                    <ActionItemCard
                      key={item.id}
                      item={item}
                      isRecorder={effectiveIsRecorder}
                      role={role}
                      locale={locale}
                      isReadOnly={effectiveReadOnly}
                      isSessionReadOnly={isReadOnly}
                      chartPositions={chartPositions}
                      readers={meetingReaders}
                      recorderUserId={meeting?.recorderUserId ?? null}
                      orgMembers={orgMembers}
                      busy={acceptingItemId === item.id || bulkAccepting}
                      deleting={deletingItemId === item.id}
                      bulkLocked={bulkAccepting || (deletingItemId !== null && deletingItemId !== item.id)}
                      forceCloseSignal={editorForceCloseSeq}
                      feedback={itemFeedback[item.id] ?? null}
                      onAccept={(target, positionId) => void handleAcceptItem(target, positionId)}
                      onEditSubmit={handleEditActionItemSubmit}
                      onReloadLatest={handleReloadLatestActionItems}
                      onDeletePress={handleConfirmDeleteActionItem}
                      onEditingStateChange={handleItemEditingStateChange}
                      onEditorOpenChange={handleItemEditorOpenChange}
                      onSeekTo={
                        canPlayAudio
                          ? (seconds) => void handleSeekAndPlay(seconds, true)
                          : undefined
                      }
                    />
                  ))
                )}
              </View>
            </>
          ) : !detailQuery.isPending && !detailQuery.isError && !isOffline ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.unpublishedNotice')}</Body>
            </Banner>
          ) : null}

          {effectiveIsRecorder && role !== 'viewer' ? (
            <MeetingNotesCard
              key={`notes:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              aiEnabled={aiEnabled}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              minutesTemplate={
                liveData?.meeting.minutesTemplate ??
                (cachedOrInitialMeeting && 'minutesTemplate' in cachedOrInitialMeeting
                  ? cachedOrInitialMeeting.minutesTemplate
                  : null)
              }
              canSeekAudio={canPlayAudio}
              isReadOnly={effectiveReadOnly}
              isDetailPending={detailQuery.isPending && !isReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              onSeekTo={
                canPlayAudio
                  ? (seconds) => void handleSeekAndPlay(seconds, true)
                  : undefined
              }
              onCopiedToDraft={handleRefreshMeetingResults}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          ) : null}

          {role !== 'viewer' ? (
            <MeetingBriefCard
              key={`brief:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              meetingTitle={meeting.title}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              locale={locale}
              aiEnabled={aiEnabled}
              orgMembers={orgMembers}
              isReadOnly={effectiveReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              accessRevoked={accessRevoked}
              sharePort={activeSharePort}
              onOpenMeeting={onOpenMeeting}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          ) : null}
          </View>

          <View
            testID="meeting-detail-panel-transcript"
            accessibilityElementsHidden={activeTab !== 'transcript'}
            importantForAccessibility={activeTab === 'transcript' ? 'auto' : 'no-hide-descendants'}
            onLayout={(event) => {
              if (activeTab !== 'transcript' || event.nativeEvent.layout.height <= 0) return;
              transcriptPanelYRef.current = event.nativeEvent.layout.y;
              maybeScrollToFocusedSegment();
              if (pendingScrollSegmentIdRef.current && maybeScrollToSegmentId(pendingScrollSegmentIdRef.current)) {
                pendingScrollSegmentIdRef.current = null;
              }
            }}
            style={activeTab === 'transcript' ? { gap: 12 } : { display: 'none' }}
          >
          {role !== 'viewer' ? (
            <MeetingChaptersCard
              key={`chapters:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              aiEnabled={aiEnabled}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              transcriptSegments={transcriptSegments}
              isReadOnly={effectiveReadOnly}
              isDetailPending={detailQuery.isPending && !isReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              onJumpToChapter={handleJumpToChapter}
              onChaptersMutated={handleRefreshMeetingResults}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          ) : null}

          {showAskVyCard ? (
            <AskVyMeetingCard
              meetingId={meetingId}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              locale={locale}
              aiEnabled={aiEnabled}
              isReadOnly={effectiveReadOnly}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              canPlayAudio={canPlayAudio}
              transcriptSignature={transcriptSignature}
              citationNotice={citationNotice}
              onDismissCitationNotice={() => {
                lastUnavailableCitationRef.current = null;
                setPendingCitation(null);
                setCitationNotice(null);
              }}
              onRetryTranscript={() => {
                if (isReadOnly || !hasUserId) return;
                if (lastUnavailableCitationRef.current) {
                  setPendingCitation(lastUnavailableCitationRef.current);
                }
                setRetryingTranscript(true);
                setCitationNotice({ kind: 'loading' });
                void transcriptQuery.refetch().finally(() => {
                  if (mountedRef.current) {
                    setRetryingTranscript(false);
                  }
                });
              }}
              onJumpToCitation={handleJumpToCitation}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
              recipeStorage={props.recipeStorage}
              recipeChipsContainer={ScrollView}
            />
          ) : null}

          {role !== 'viewer' ? (
            <MeetingHighlightsCard
              key={`highlights:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              meetingTitle={meeting.title}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              transcriptSegments={transcriptSegments}
              transcriptHasError={transcriptQuery.isError}
              isReadOnly={effectiveReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              sharePort={activeSharePort}
              onJumpToHighlight={handleJumpToChapter}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
              canPlayAudio={canPlayAudio}
              durationSeconds={
                audioSnapshot.durationSeconds > 0
                  ? audioSnapshot.durationSeconds
                  : (meeting.lengthSeconds ?? null)
              }
              activeClipHighlightId={
                activeClip &&
                audioSnapshot.status === 'playing' &&
                activeClip.meetingId.trim().toLowerCase() === meetingId.trim().toLowerCase()
                  ? (activeClip.highlightId ?? null)
                  : null
              }
              onPlayClip={canPlayAudio ? handlePlayHighlightClip : undefined}
              serverPolicy={SERVER_POLICY}
            />
          ) : null}

          {role !== 'viewer' ? (
            <MeetingTrackerHitsCard
              key={`tracker-hits:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              transcriptSignature={transcriptSignature}
              isReadOnly={effectiveReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              accessRevoked={accessRevoked}
              onJumpToSecond={handleJumpToChapter}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          ) : null}

          {role !== 'viewer' && Boolean(meeting.hasTranscript || transcriptSegments.length > 0) ? (
            <SpeakingStyleCard
              key={`speaking-style:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              meetingTitle={meeting.title}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
              transcriptSignature={transcriptSignature}
              locale={locale}
              isReadOnly={effectiveReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              accessRevoked={accessRevoked}
              sharePort={activeSharePort}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          ) : null}

          {role !== 'viewer' && !accessRevoked && !resultsRestricted ? (
            <MobileCallScorecardCard
              key={`call-scorecard:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              meetingTitle={meeting.title}
              summaryTemplate={meeting.summaryTemplate}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              locale={locale}
              transcriptSegments={transcriptSegments}
              results={results}
              links={scorecardLinks}
              transcriptSignature={scorecardTranscriptSignature}
              transcriptLoading={shouldLoadTranscript && transcriptQuery.isPending}
              preserveOnTranscriptEdit={wordReplaceModalOpen || editingSegment !== null}
              transcriptEditRevision={transcriptEditRevision}
              redactionRevision={redactionRevision}
              isReadOnly={effectiveReadOnly}
              resultsRestricted={resultsRestricted}
              accessRevoked={accessRevoked}
              sharePort={activeSharePort}
              onJumpToSecond={handleJumpToChapter}
            />
          ) : null}

          <View
            onLayout={(event) => {
              if (activeTab !== 'transcript') return;
              transcriptCardYRef.current = event.nativeEvent.layout.y;
              maybeScrollToFocusedSegment();
              if (pendingScrollSegmentIdRef.current && maybeScrollToSegmentId(pendingScrollSegmentIdRef.current)) {
                pendingScrollSegmentIdRef.current = null;
              }
            }}
            style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
          >
            <View style={styles.row}>
              <SectionHeading>{t('meetings.detail.transcriptTitle')}</SectionHeading>
              <View style={styles.actionsRow}>
                {transcript?.stage === 'draft' ? (
                  <Badge label={t('meetings.detail.transcriptDraftBadge')} tone="warn" />
                ) : null}
                {transcriptSegments.length > 0 ? (
                  <Badge
                    label={t('meetings.detail.transcriptLineCount', {
                      count: String(transcriptSegments.length),
                    })}
                    tone="info"
                  />
                ) : null}
              </View>
            </View>

            {resolvedFocusedSegmentId ? (
              <View style={styles.row}>
                <Body tone="muted">{t('meetings.detail.transcriptJumpBanner')}</Body>
                <SecondaryButton
                  label={t('meetings.detail.transcriptJumpAction')}
                  onPress={handleJumpToFocusedSegment}
                />
              </View>
            ) : null}

            {role === 'viewer' ? (
              <Body tone="muted">{t('meetings.detail.transcriptViewerReadOnly')}</Body>
            ) : isReadOnly || transcriptErrorReason === 'offline' ? (
              <Body tone="muted">{t('meetings.detail.transcriptOffline')}</Body>
            ) : transcriptQuery.isPending && shouldLoadTranscript ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.detail.transcriptLoading')} />
                <Body tone="muted">{t('meetings.detail.transcriptLoading')}</Body>
              </View>
            ) : transcriptQuery.isError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {transcriptErrorReason === 'rate-limited' && transcriptQuery.error.retryAfterSeconds
                        ? t('meetings.detail.error.rateLimitedWait', {
                            seconds: String(transcriptQuery.error.retryAfterSeconds),
                          })
                        : transcriptErrorReason === 'rate-limited' || transcriptErrorReason === 'kernel-step-up'
                          ? t(safeMeetingErrorKey(transcriptErrorReason))
                          : t('meetings.detail.transcriptError')}
                    </Body>
                  </Banner>
                </View>
                <SecondaryButton
                  label={t('meetings.prep.retry')}
                  onPress={() => {
                    if (isReadOnly || !hasUserId) return;
                    void transcriptQuery.refetch();
                  }}
                />
              </View>
            ) : transcriptSegments.length === 0 ? (
              <Body tone="muted">{t('meetings.detail.transcriptEmpty')}</Body>
            ) : (
              <View
                onLayout={(event) => {
                  if (activeTab !== 'transcript') return;
                  segmentListYRef.current = event.nativeEvent.layout.y;
                  maybeScrollToFocusedSegment();
                  if (pendingScrollSegmentIdRef.current && maybeScrollToSegmentId(pendingScrollSegmentIdRef.current)) {
                    pendingScrollSegmentIdRef.current = null;
                  }
                }}
                style={{ gap: 8 }}
              >
                {transcriptJumpMissing ? (
                  <Banner tone="info">
                    <Body tone="muted">{t('meetings.detail.transcriptJumpNotFound')}</Body>
                  </Banner>
                ) : null}

                {canRenameDraftSpeakers ? (
                  <Body tone="muted">{t('meetings.detail.speaker.tapHint')}</Body>
                ) : null}

                {canBulkReplaceDraftWords ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.detail.wordReplace.openButton')}
                      accessibilityLabel={t('meetings.detail.wordReplace.openButtonA11y')}
                      onPress={() => {
                        setWordReplaceFeedback(null);
                        setWordReplaceModalOpen(true);
                      }}
                    />
                  </View>
                ) : null}

                {canScanVoiceCues ? (
                  <View
                    style={{
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 10,
                      padding: 10,
                      backgroundColor: palette.background,
                      gap: 8,
                    }}
                  >
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                      {t('meetings.detail.voiceCues.title')}
                    </Text>
                    <Body tone="muted">{t('meetings.detail.voiceCues.desc')}</Body>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={
                          voiceCuePending
                            ? t('meetings.detail.voiceCues.running')
                            : t('meetings.detail.voiceCues.button')
                        }
                        busy={voiceCuePending}
                        disabled={voiceCuePending || effectiveReadOnly}
                        onPress={() => void handleDraftVoiceCues()}
                      />
                    </View>
                    {voiceCueFeedback ? (
                      <View
                        accessibilityLiveRegion={voiceCueFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                        {...(voiceCueFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                      >
                        <Banner tone={voiceCueFeedback.tone === 'danger' ? 'danger' : 'info'}>
                          <Body tone={voiceCueFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                            {voiceCueFeedback.text}
                          </Body>
                        </Banner>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                <View style={{ gap: 8 }}>
                  <TextInput
                    accessibilityLabel={t('meetings.detail.transcript.search.label')}
                    placeholder={t('meetings.detail.transcript.search.placeholder')}
                    placeholderTextColor={palette.muted}
                    value={transcriptSearchQuery}
                    onChangeText={handleChangeTranscriptSearch}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="search"
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                  {transcriptSearchQuery !== '' ? (
                    <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                      <Text
                        accessibilityLiveRegion="polite"
                        style={[styles.meta, { color: palette.text, fontWeight: '600' }]}
                      >
                        {hasSearchQuery
                          ? filteredTranscriptSegments.length > 0
                            ? t('meetings.detail.transcript.search.matchCount', {
                                current: String(clampedMatchIndex + 1),
                                total: String(filteredTranscriptSegments.length),
                              })
                            : t('meetings.detail.transcript.search.noMatches')
                          : t('meetings.detail.transcript.filter.matchCount', {
                              count: String(filteredTranscriptSegments.length),
                            })}
                      </Text>
                      {hasSearchQuery ? (
                        <>
                          <SecondaryButton
                            label={t('meetings.detail.transcript.search.prev')}
                            accessibilityLabel={t('meetings.detail.transcript.search.prevA11y')}
                            disabled={filteredTranscriptSegments.length === 0}
                            onPress={() => handleStepTranscriptSearchMatch(-1)}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.transcript.search.next')}
                            accessibilityLabel={t('meetings.detail.transcript.search.nextA11y')}
                            disabled={filteredTranscriptSegments.length === 0}
                            onPress={() => handleStepTranscriptSearchMatch(1)}
                          />
                        </>
                      ) : null}
                      <SecondaryButton
                        label={t('meetings.detail.transcript.search.clear')}
                        accessibilityLabel={t('meetings.detail.transcript.search.clearA11y')}
                        onPress={handleClearTranscriptSearch}
                      />
                    </View>
                  ) : null}
                </View>

                <View
                  accessibilityLabel={t('meetings.detail.transcript.filter.groupLabel')}
                  style={{ gap: 6 }}
                >
                  <View style={styles.actionsRow}>
                    {LINE_FILTERS.map((filter) => {
                      const count = String(transcriptFilterCounts[filter]);
                      const labelKey =
                        filter === 'question'
                          ? 'meetings.detail.transcript.filter.question'
                          : filter === 'figure'
                            ? 'meetings.detail.transcript.filter.figure'
                            : 'meetings.detail.transcript.filter.date';
                      const a11yKey =
                        filter === 'question'
                          ? 'meetings.detail.transcript.filter.questionA11y'
                          : filter === 'figure'
                            ? 'meetings.detail.transcript.filter.figureA11y'
                            : 'meetings.detail.transcript.filter.dateA11y';
                      return (
                        <ChoiceChip
                          key={filter}
                          label={t(labelKey, { count })}
                          accessibilityLabel={t(a11yKey, { count })}
                          selected={activeTranscriptFilter === filter}
                          onPress={() => handleToggleTranscriptFilter(filter)}
                        />
                      );
                    })}
                  </View>

                  {transcriptSpeakers.length >= 2 ? (
                    <View
                      accessibilityLabel={t('meetings.detail.transcript.speakerFilter.groupLabel')}
                      style={styles.actionsRow}
                    >
                      <ChoiceChip
                        label={t('meetings.detail.transcript.speakerFilter.all', {
                          count: String(transcriptSegments.length),
                        })}
                        accessibilityLabel={t('meetings.detail.transcript.speakerFilter.allA11y', {
                          count: String(transcriptSegments.length),
                        })}
                        selected={effectiveSpeaker === null}
                        onPress={() => handleSelectTranscriptSpeaker(null)}
                      />
                      {transcriptSpeakers.map((speaker) => (
                        <ChoiceChip
                          key={speaker.label}
                          label={t('meetings.detail.transcript.speakerFilter.chip', {
                            label: speaker.label,
                            count: String(speaker.count),
                          })}
                          accessibilityLabel={t('meetings.detail.transcript.speakerFilter.chipA11y', {
                            label: speaker.label,
                            count: String(speaker.count),
                          })}
                          selected={effectiveSpeaker === speaker.label}
                          onPress={() => handleSelectTranscriptSpeaker(speaker.label)}
                        />
                      ))}
                    </View>
                  ) : null}

                  <Text
                    accessibilityLiveRegion="polite"
                    style={[styles.meta, { color: palette.muted }]}
                  >
                    {isAnyTranscriptFilterActive
                      ? filteredTranscriptSegments.length === 0
                        ? t('meetings.detail.transcript.filter.noMatches')
                        : effectiveSpeaker !== null && activeTranscriptFilter === null && !hasSearchQuery
                          ? t('meetings.detail.transcript.speakerFilter.showing', {
                              speaker: effectiveSpeaker,
                              count: String(filteredTranscriptSegments.length),
                            })
                          : t('meetings.detail.transcript.filter.matchCount', {
                              count: String(filteredTranscriptSegments.length),
                            })
                      : t('meetings.detail.transcript.filter.localNote')}
                  </Text>
                  {isAnyTranscriptFilterActive ? (
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.detail.transcript.filter.clearFilter')}
                        onPress={handleClearTranscriptFilter}
                      />
                    </View>
                  ) : null}
                </View>

                {transcriptQuoteFeedback ? (
                  <View
                    accessibilityLiveRegion={transcriptQuoteFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(transcriptQuoteFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={transcriptQuoteFeedback.tone}>
                      <Body tone={transcriptQuoteFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {transcriptQuoteFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {highlightFeedback ? (
                  <View
                    accessibilityLiveRegion={highlightFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(highlightFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={highlightFeedback.tone}>
                      <Body tone={highlightFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {highlightFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {canExportTranscript ? (
                  <View
                    style={[
                      styles.card,
                      {
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        padding: 12,
                        gap: 8,
                      },
                    ]}
                  >
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('meetings.detail.transcript.export.heading')}
                    </Text>
                    <View style={styles.actionsRow}>
                      {MOBILE_TRANSCRIPT_EXPORT_FORMATS.map((format) => {
                        const isBusyFormat = exportingTranscriptFormat === format;
                        return (
                          <SecondaryButton
                            key={format}
                            label={
                              isBusyFormat
                                ? t('meetings.detail.transcript.export.exporting')
                                : t(
                                    format === 'txt'
                                      ? 'meetings.detail.transcript.export.txt'
                                      : 'meetings.detail.transcript.export.srt',
                                  )
                            }
                            accessibilityLabel={t(
                              format === 'txt'
                                ? 'meetings.detail.transcript.export.txtA11y'
                                : 'meetings.detail.transcript.export.srtA11y',
                            )}
                            busy={isBusyFormat}
                            disabled={exportingTranscriptFormat !== null || effectiveReadOnly}
                            onPress={() => void handleExportTranscript(format)}
                          />
                        );
                      })}
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.transcript.export.note')}
                    </Text>
                    {transcriptExportFeedback ? (
                      <View
                        accessibilityLiveRegion={transcriptExportFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                        {...(transcriptExportFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                      >
                        <Banner tone={transcriptExportFeedback.tone}>
                          <Body
                            tone={transcriptExportFeedback.tone === 'danger' ? 'danger' : 'normal'}
                          >
                            {transcriptExportFeedback.text}
                          </Body>
                        </Banner>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {speakerFeedback ? (
                  <View
                    accessibilityLiveRegion={speakerFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(speakerFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={speakerFeedback.tone}>
                      <Body tone={speakerFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {speakerFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {lineEditFeedback ? (
                  <View
                    accessibilityLiveRegion={lineEditFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(lineEditFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={lineEditFeedback.tone}>
                      <Body tone={lineEditFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {lineEditFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {wordReplaceFeedback ? (
                  <View
                    accessibilityLiveRegion={wordReplaceFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                    {...(wordReplaceFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={wordReplaceFeedback.tone}>
                      <Body tone={wordReplaceFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {wordReplaceFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}

                {transcriptWindow.hiddenBefore > 0 ? (
                  <SecondaryButton
                    label={t('meetings.detail.transcriptShowEarlier', {
                      count: String(Math.min(TRANSCRIPT_WINDOW_STEP, transcriptWindow.hiddenBefore)),
                    })}
                    onPress={() => setExtraBefore((prev) => prev + TRANSCRIPT_WINDOW_STEP)}
                  />
                ) : null}

                {transcriptWindow.items.map((segment) => {
                  const isFocused = resolvedFocusedSegmentId === segment.id;
                  const isContextJump =
                    !isAnyTranscriptFilterActive && resolvedContextJumpSegmentId === segment.id;
                  const isActiveSegment = activeSegmentId === segment.id;
                  const isCitedSegment = citedSegmentId !== null && citedSegmentId === segment.id;
                  const isActiveSearchMatch =
                    activeSearchMatchSegmentId !== null && activeSearchMatchSegmentId === segment.id;
                  const isHighlightedLine =
                    segment.stage === 'published' &&
                    meetingHighlights.some((h) => covers(h, segment.startSeconds));
                  const ownSingleMark =
                    segment.stage === 'published'
                      ? ownSingleAt(meetingHighlights, segment.startSeconds)
                      : undefined;
                  const canBookmarkLine = canMarkTranscriptLine({
                    role,
                    segmentStage: segment.stage,
                    startSeconds: segment.startSeconds,
                    isReadOnly: effectiveReadOnly,
                    accessRevoked,
                  });
                  const lineSecond = secondOf(segment.startSeconds);
                  const isTogglingThisLine = togglingHighlightSecond === lineSecond;
                  const isCopiedLine = copiedSegmentId === segment.id;
                  const highlighted =
                    isFocused ||
                    isContextJump ||
                    isActiveSegment ||
                    isCitedSegment ||
                    isActiveSearchMatch;
                  const canRenameRowSpeaker = canRenameMeetingSpeaker({
                    role,
                    isRecorder: effectiveIsRecorder,
                    transcriptStage: transcript?.stage,
                    segmentStage: segment.stage,
                    isReadOnly: effectiveReadOnly,
                  });
                  const canEditRowLine = canCorrectDraftTranscriptSegment({
                    role,
                    isRecorder: effectiveIsRecorder,
                    transcriptStage: transcript?.stage,
                    segmentStage: segment.stage,
                    isReadOnly: effectiveReadOnly,
                    accessRevoked,
                  });
                  const timeLabel = formatTranscriptClock(segment.startSeconds) ?? '00:00';
                  const activeHighlightQuery = hasSearchQuery
                    ? transcriptSearchQuery
                    : isFocused && initialSearchQuery
                      ? initialSearchQuery
                      : null;
                  const textParts = activeHighlightQuery
                    ? markTranscriptMatches(segment.text, activeHighlightQuery)
                    : null;

                  return (
                    <View
                      key={segment.id}
                      onLayout={(event) => {
                        if (activeTab !== 'transcript') return;
                        segmentYMapRef.current[segment.id] = event.nativeEvent.layout.y;
                        if (isFocused) {
                          focusedSegmentYRef.current = event.nativeEvent.layout.y;
                          maybeScrollToFocusedSegment();
                        }
                        if (pendingScrollSegmentIdRef.current === segment.id && maybeScrollToSegmentId(segment.id)) {
                          pendingScrollSegmentIdRef.current = null;
                        } else if (
                          isActiveSegment &&
                          autoFollow &&
                          !isAnyTranscriptFilterActive &&
                          audioSnapshot.status === 'playing' &&
                          lastAutoScrolledIdRef.current !== segment.id
                        ) {
                          maybeScrollToSegmentId(segment.id);
                        }
                      }}
                      style={[
                        styles.card,
                        {
                          padding: 12,
                          borderWidth: highlighted ? 2 : 1,
                          borderColor: highlighted ? palette.primary : palette.border,
                          backgroundColor: highlighted ? palette.badgeBg : palette.background,
                        },
                      ]}
                    >
                      <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                        {canPlayAudio ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.audio.seekToA11y', { time: timeLabel })}
                            onPress={() => void handleSeekAndPlay(segment.startSeconds, false)}
                            style={{
                              minHeight: 48,
                              minWidth: 48,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: highlighted ? palette.primary : palette.border,
                              backgroundColor: highlighted ? palette.surface : palette.badgeBg,
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 13,
                                fontWeight: '700',
                                fontVariant: ['tabular-nums'],
                                color: highlighted ? palette.text : palette.badgeText,
                              }}
                            >
                              {timeLabel}
                            </Text>
                          </Pressable>
                        ) : (
                          <Badge label={timeLabel} tone="info" />
                        )}
                        {isActiveSegment ? (
                          <Badge label={t('meetings.detail.audio.playingSegmentBadge')} tone="info" />
                        ) : null}
                        {isFocused ? (
                          <Badge label={t('meetings.detail.transcriptMatchBadge')} tone="info" />
                        ) : null}
                        {isContextJump && !isFocused ? (
                          <Badge
                            label={t('meetings.detail.transcript.filter.inContextBadge')}
                            tone="info"
                          />
                        ) : null}
                        {isCitedSegment && !isFocused && !isContextJump ? (
                          <Badge label={t('meetings.detail.ask.citedBadge')} tone="info" />
                        ) : null}
                        {isActiveSearchMatch && !isFocused ? (
                          <Badge
                            label={t('meetings.detail.transcript.search.activeMatchBadge')}
                            tone="warn"
                          />
                        ) : null}
                        {isHighlightedLine ? (
                          <Badge label={t('meetings.detail.highlights.badge')} tone="warn" />
                        ) : null}
                        {segment.corrected ? (
                          <Badge label={t('meetings.detail.transcriptCorrectedBadge')} tone="info" />
                        ) : null}
                      </View>
                      {canRenameRowSpeaker ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('meetings.detail.speaker.tapToRenameA11y', {
                            label: segment.speakerLabel,
                          })}
                          onPress={() => {
                            setSpeakerFeedback(null);
                            setRenameTargetLabel(segment.speakerLabel);
                          }}
                          style={{
                            alignSelf: 'flex-start',
                            minHeight: 48,
                            minWidth: 48,
                            paddingHorizontal: 10,
                            paddingVertical: 8,
                            borderRadius: 8,
                            borderWidth: 1,
                            borderColor: palette.border,
                            backgroundColor: palette.surface,
                            justifyContent: 'center',
                          }}
                        >
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {segment.speakerLabel}
                          </Text>
                        </Pressable>
                      ) : (
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {segment.speakerLabel}
                        </Text>
                      )}
                      <View
                        accessible={isFocused}
                        accessibilityLabel={
                          isFocused
                            ? `${t('meetings.detail.transcriptMatchBadge')}: ${timeLabel} ${segment.speakerLabel}: ${segment.text}`
                            : undefined
                        }
                      >
                        <Text style={[styles.body, { color: palette.text }]}>
                          {textParts
                            ? textParts.map((part, idx) =>
                                part.mark ? (
                                  <Text
                                    key={`${segment.id}-part-${idx}`}
                                    style={{
                                      backgroundColor: palette.warningBg,
                                      color: palette.warning,
                                      fontWeight: '700',
                                    }}
                                  >
                                    {part.text}
                                  </Text>
                                ) : (
                                  <Text key={`${segment.id}-part-${idx}`}>{part.text}</Text>
                                ),
                              )
                            : segment.text}
                        </Text>
                      </View>
                      <View style={[styles.actionsRow, { marginTop: 4 }]}>
                        <SecondaryButton
                          label={
                            isCopiedLine
                              ? t('meetings.detail.transcript.copiedQuote')
                              : t('meetings.detail.transcript.copyQuote')
                          }
                          accessibilityLabel={
                            isCopiedLine
                              ? t('meetings.detail.transcript.copiedQuoteLineA11y', {
                                  time: timeLabel,
                                })
                              : t('meetings.detail.transcript.copyQuoteLineA11y', {
                                  time: timeLabel,
                                })
                          }
                          onPress={() => void handleCopyTranscriptQuote(segment)}
                        />
                        {canEditRowLine ? (
                          <SecondaryButton
                            label={t('meetings.detail.transcriptEdit.editButton')}
                            accessibilityLabel={t(
                              'meetings.detail.transcriptEdit.editLineA11y',
                              { time: timeLabel },
                            )}
                            onPress={() => {
                              setLineEditFeedback(null);
                              setEditingSegment(segment);
                            }}
                          />
                        ) : null}
                        {canBookmarkLine ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={
                              ownSingleMark
                                ? t('meetings.detail.highlights.unmarkLineA11y', {
                                    time: timeLabel,
                                  })
                                : t('meetings.detail.highlights.markLineA11y', {
                                    time: timeLabel,
                                  })
                            }
                            accessibilityState={{
                              selected: Boolean(ownSingleMark),
                              disabled: togglingHighlightSecond !== null,
                              busy: isTogglingThisLine,
                            }}
                            disabled={togglingHighlightSecond !== null}
                            onPress={() => void handleToggleLineHighlight(segment)}
                            style={[
                              styles.secondaryButton,
                              {
                                backgroundColor: ownSingleMark
                                  ? palette.primary
                                  : palette.surface,
                                borderColor: ownSingleMark ? palette.primary : palette.border,
                                opacity: togglingHighlightSecond !== null ? 0.55 : 1,
                              },
                            ]}
                          >
                            {isTogglingThisLine ? (
                              <ActivityIndicator
                                accessibilityLabel={t('meetings.detail.highlights.marking')}
                                color={ownSingleMark ? palette.primaryText : palette.text}
                              />
                            ) : (
                              <Text
                                style={[
                                  styles.buttonText,
                                  {
                                    color: ownSingleMark ? palette.primaryText : palette.text,
                                  },
                                ]}
                              >
                                {ownSingleMark
                                  ? t('meetings.detail.highlights.marked')
                                  : t('meetings.detail.highlights.mark')}
                              </Text>
                            )}
                          </Pressable>
                        ) : null}
                        {isAnyTranscriptFilterActive ? (
                          <SecondaryButton
                            label={t('meetings.detail.transcript.filter.viewInContext')}
                            accessibilityLabel={t(
                              'meetings.detail.transcript.filter.viewInContextA11y',
                              { time: timeLabel },
                            )}
                            onPress={() => handleViewSegmentInContext(segment.id)}
                          />
                        ) : null}
                      </View>
                    </View>
                  );
                })}

                {transcriptWindow.hiddenAfter > 0 ? (
                  <SecondaryButton
                    label={t('meetings.detail.transcriptShowLater', {
                      count: String(Math.min(TRANSCRIPT_WINDOW_STEP, transcriptWindow.hiddenAfter)),
                    })}
                    onPress={() => setExtraAfter((prev) => prev + TRANSCRIPT_WINDOW_STEP)}
                  />
                ) : null}
              </View>
            )}
          </View>
          </View>

          <View
            testID="meeting-detail-panel-followup"
            accessibilityElementsHidden={activeTab !== 'followup'}
            importantForAccessibility={activeTab === 'followup' ? 'auto' : 'no-hide-descendants'}
            onLayout={(event) => {
              if (activeTab !== 'followup' || event.nativeEvent.layout.height <= 0) return;
              followupPanelYRef.current = event.nativeEvent.layout.y;
              const pending = pendingFollowupJumpRef.current;
              if (pending && maybeScrollToFollowupTarget(pending)) {
                pendingFollowupJumpRef.current = null;
              }
            }}
            style={activeTab === 'followup' ? { gap: 12 } : { display: 'none' }}
          >
            {!resultsRestricted && results && canShowFollowupRepliesCard ? (
              <FollowupRepliesCard
                key={`followup-replies:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                isRecorder={effectiveIsRecorder}
                locale={locale}
                aiEnabled={aiEnabled}
                isReadOnly={effectiveReadOnly}
                accessRevoked={accessRevoked}
                onScopeRevoked={handleScopeRevokedFromDraft}
                onMeetingNotFound={handleMeetingNotFoundFromDraft}
              />
            ) : null}

            {!resultsRestricted && results && effectiveIsRecorder && role !== 'viewer' && hasPublishedMinutes ? (
              <View
                onLayout={(event) => {
                  if (activeTab !== 'followup' || event.nativeEvent.layout.height <= 0) return;
                  nextMeetingCardYRef.current = event.nativeEvent.layout.y;
                  if (
                    pendingFollowupJumpRef.current === 'next-meeting' &&
                    maybeScrollToFollowupTarget('next-meeting')
                  ) {
                    pendingFollowupJumpRef.current = null;
                  }
                }}
              >
                <NextMeetingCard
                  key={`next-meeting:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  meetingTitle={meeting.title}
                  results={results}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  isRecorder={effectiveIsRecorder}
                  locale={locale}
                  isReadOnly={effectiveReadOnly}
                  resultsRestricted={resultsRestricted}
                  accessRevoked={accessRevoked}
                  sharePort={activeSharePort}
                  onScopeRevoked={handleScopeRevokedFromDraft}
                  onMeetingNotFound={handleMeetingNotFoundFromDraft}
                />
              </View>
            ) : null}

            {!resultsRestricted && results && hasPublishedMinutes ? (
              <View
                onLayout={(event) => {
                  if (activeTab !== 'followup' || event.nativeEvent.layout.height <= 0) return;
                  minutesLinkCardYRef.current = event.nativeEvent.layout.y;
                  if (
                    pendingFollowupJumpRef.current === 'minutes-link' &&
                    maybeScrollToFollowupTarget('minutes-link')
                  ) {
                    pendingFollowupJumpRef.current = null;
                  }
                }}
              >
                <MinutesLinkCard
                  meetingId={meetingId}
                  meetingTitle={meeting.title}
                  serverUrl={serverUrl}
                  orgSlug={orgSlug}
                  userId={userId}
                  role={role}
                  isRecorder={isRecorder}
                  hasPublishedMinutes={hasPublishedMinutes}
                  locale={locale}
                  isReadOnly={effectiveReadOnly}
                  sharePort={activeSharePort}
                  onScopeRevoked={handleScopeRevokedFromChild}
                />
              </View>
            ) : null}

            {role !== 'viewer' ? (
              <SeriesFollowThroughCard
                key={`series-follow:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                startedAt={meeting.startedAt}
                createdAt={meeting.createdAt}
                recorderUserId={meeting.recorderUserId}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                locale={locale}
                isRecorder={effectiveIsRecorder}
                orgMembers={orgMembers}
                isReadOnly={effectiveReadOnly}
                accessRevoked={accessRevoked}
                hasLiveDetail={Boolean(liveData?.meeting)}
                onOpenMeeting={onOpenMeeting}
                onScopeRevoked={handleScopeRevokedFromDraft}
                onMeetingNotFound={handleMeetingNotFoundFromDraft}
              />
            ) : null}

            {role !== 'viewer' ? (
              <MeetingContextHistoryCard
                key={`context-history:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                locale={locale}
                isRecorder={effectiveIsRecorder}
                orgMembers={orgMembers}
                isReadOnly={effectiveReadOnly}
                hasLiveDetail={Boolean(liveData?.meeting)}
                onOpenMeeting={onOpenMeeting}
                onScopeRevoked={handleScopeRevokedFromDraft}
                onMeetingNotFound={handleMeetingNotFoundFromDraft}
              />
            ) : null}

            <View
              onLayout={(event) => {
                if (activeTab !== 'followup' || event.nativeEvent.layout.height <= 0) return;
                linksCardYRef.current = event.nativeEvent.layout.y;
                if (
                  pendingFollowupJumpRef.current === 'links' &&
                  maybeScrollToFollowupTarget('links')
                ) {
                  pendingFollowupJumpRef.current = null;
                }
              }}
            >
              <MeetingLinksCard
                key={`links:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                hasTranscript={Boolean(meeting.hasTranscript || transcriptSegments.length > 0)}
                aiEnabled={aiEnabled}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                isRecorder={effectiveIsRecorder}
                isReadOnly={effectiveReadOnly}
                isDetailPending={detailQuery.isPending && !isReadOnly}
                hasLiveDetail={Boolean(liveData?.meeting)}
                onScopeRevoked={handleScopeRevokedFromDraft}
                onMeetingNotFound={handleMeetingNotFoundFromDraft}
              />
            </View>

            {role !== 'viewer' && !resultsRestricted && Boolean(results?.published) && results?.published?.tainted !== true ? (
              <SmartShareAudienceCard
                key={`smart-share:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                meetingTitle={meeting.title}
                meetingVisibility={meeting.visibility}
                heldAtLabel={dateLabel || null}
                results={results}
                readers={meetingReaders}
                orgMembers={orgMembers}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                locale={locale}
                isReadOnly={effectiveReadOnly}
                hasLiveDetail={Boolean(liveData?.meeting)}
                sharePort={activeSharePort}
              />
            ) : null}

            {role !== 'viewer' ? (
              <MeetingEcosystemSyncCard
                key={`ecosystem-sync:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
                meetingId={meetingId}
                meetingTitle={meeting.title}
                meetingVisibility={meeting.visibility}
                meetingStartedAt={meeting.startedAt ?? meeting.createdAt}
                meetingDurationSeconds={
                  audioSnapshot.durationSeconds > 0
                    ? audioSnapshot.durationSeconds
                    : (meeting.lengthSeconds ?? null)
                }
                publishedSummary={resultsRestricted ? null : minutesView.publishedSummary}
                publishedDecisions={resultsRestricted ? null : minutesView.publishedDecisions}
                actionItems={resultsRestricted ? [] : minutesView.publishedItems}
                hasPublishedMinutes={
                  (hasPublishedMinutes || minutesView.publishedItems.length > 0) &&
                  !resultsRestricted
                }
                aiEnabled={aiEnabled}
                serverUrl={serverUrl}
                orgSlug={orgSlug}
                userId={userId}
                role={role}
                isRecorder={effectiveIsRecorder}
                isReadOnly={effectiveReadOnly}
                isDetailPending={detailQuery.isPending && !isReadOnly}
                hasLiveDetail={Boolean(liveData?.meeting)}
                onScopeRevoked={handleScopeRevokedFromDraft}
                onMeetingNotFound={handleMeetingNotFoundFromDraft}
              />
            ) : null}
          </View>

          <View
            testID="meeting-detail-panel-settings"
            accessibilityElementsHidden={activeTab !== 'settings'}
            importantForAccessibility={activeTab === 'settings' ? 'auto' : 'no-hide-descendants'}
            style={activeTab === 'settings' ? { gap: 12 } : { display: 'none' }}
          >
            <MeetingLabelsCard
              key={`labels:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              initialLabels={
                cachedOrInitialMeeting && 'labels' in cachedOrInitialMeeting
                  ? cachedOrInitialMeeting.labels
                  : (initialMeeting?.labels ?? [])
              }
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              isReadOnly={effectiveReadOnly}
              isDetailPending={detailQuery.isPending && !isReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              onRefreshMeeting={handleRefreshMeetingSettings}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />

            {!resultsRestricted && results && (canReviewRedaction || lastRedactedSummary) ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                ]}
              >
                {lastRedactedSummary ? (
                  <Banner tone="info">
                    <View style={{ gap: 6 }}>
                      <Body>
                        {t('meetings.detail.redaction.doneSummary', {
                          count: String(lastRedactedSummary.redactedCount),
                        })}
                      </Body>
                      {lastRedactedSummary.droppedVyResults > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.redaction.doneVy', {
                            count: String(lastRedactedSummary.droppedVyResults),
                          })}
                        </Body>
                      ) : null}
                      {lastRedactedSummary.cancelledVyRuns > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.redaction.doneVyCancelled', {
                            count: String(lastRedactedSummary.cancelledVyRuns),
                          })}
                        </Body>
                      ) : null}
                      {lastRedactedSummary.droppedTranslations > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.redaction.doneTranslations', {
                            count: String(lastRedactedSummary.droppedTranslations),
                          })}
                        </Body>
                      ) : null}
                      {lastRedactedSummary.droppedQueuedMails > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.redaction.doneMails', {
                            count: String(lastRedactedSummary.droppedQueuedMails),
                          })}
                        </Body>
                      ) : null}
                      {lastRedactedSummary.droppedOwnNotes > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.redaction.doneNotes', {
                            count: String(lastRedactedSummary.droppedOwnNotes),
                          })}
                        </Body>
                      ) : null}
                      {lastRedactedSummary.tasksKeepTitle > 0 ? (
                        <Body tone="warning">
                          {t('meetings.detail.redaction.doneTasks', {
                            count: String(lastRedactedSummary.tasksKeepTitle),
                          })}
                        </Body>
                      ) : null}
                      <Body tone="muted">{t('meetings.detail.redaction.doneExport')}</Body>
                      <View style={{ alignSelf: 'flex-start' }}>
                        <SecondaryButton
                          label={t('meetings.detail.redaction.dismissSummary')}
                          onPress={() => setLastRedactedSummary(null)}
                        />
                      </View>
                    </View>
                  </Banner>
                ) : null}
                {canReviewRedaction ? (
                  <View style={{ gap: 8 }}>
                    <SectionHeading>{t('meetings.detail.redaction.cardTitle')}</SectionHeading>
                    <Body tone="muted">{t('meetings.detail.redaction.cardHint')}</Body>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.detail.redaction.openButton')}
                        accessibilityLabel={t('meetings.detail.redaction.openButtonA11y')}
                        onPress={() => setRedactionModalOpen(true)}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}

            <MeetingSettingsCard
              key={`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
              meetingId={meetingId}
              meetingTitle={meeting.title}
              visibility={meeting.visibility}
              summaryTemplate={meeting.summaryTemplate}
              minutesTemplate={
                liveData?.meeting.minutesTemplate ??
                (cachedOrInitialMeeting && 'minutesTemplate' in cachedOrInitialMeeting
                  ? cachedOrInitialMeeting.minutesTemplate
                  : null)
              }
              recorderUserId={meeting.recorderUserId}
              readers={meetingReaders}
              orgMembers={orgMembers}
              orgMembersLoading={orgMembersQuery.isPending && shouldLoadOrgMembers}
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              role={role}
              isRecorder={effectiveIsRecorder}
              isReadOnly={effectiveReadOnly}
              isDetailPending={detailQuery.isPending && !isReadOnly}
              hasLiveDetail={Boolean(liveData?.meeting)}
              onRefreshMeeting={handleRefreshMeetingSettings}
              onMeetingDeleted={handleMeetingDeleted}
              onScopeRevoked={handleScopeRevokedFromDraft}
              onMeetingNotFound={handleMeetingNotFoundFromDraft}
            />
          </View>
        </>
      ) : null}
      </ScrollView>

      {showAudioPlayer ? (
        <AudioMiniPlayerCard
          snapshot={audioSnapshot}
          meetingId={meetingId}
          durationHintSeconds={meeting?.lengthSeconds ?? null}
          hasTranscript={transcriptSegments.length > 0}
          autoFollow={autoFollow}
          isOffline={effectiveReadOnly}
          onTogglePlayPause={() => void handleToggleAudioPlayPause()}
          onSkipBackward={() => handleSkipAudioBy(-AUDIO_SKIP_SECONDS)}
          onSkipForward={() => handleSkipAudioBy(AUDIO_SKIP_SECONDS)}
          onSeekTo={handleSeekOnly}
          onCycleRate={() => activeAudioPort.cycleRate()}
          onToggleAutoFollow={handleToggleAutoFollow}
          onRetry={handleRetryAudio}
          activeClip={activeClip}
          onToggleClipLoop={handleToggleClipLoop}
          onClearClip={handleClearClip}
        />
      ) : null}

      <SpeakerRenameModal
        key={`speaker-rename:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={renameTargetLabel !== null && canRenameDraftSpeakers && !accessRevoked}
        meetingId={meetingId}
        targetLabel={renameTargetLabel}
        affectedLineCount={countSpeakerLines(transcriptSegments, renameTargetLabel, { stage: 'draft' })}
        existingLabels={distinctSpeakerLabels}
        recorderUserId={meeting?.recorderUserId ?? null}
        readers={meeting && 'readers' in meeting ? meeting.readers : []}
        summaryRunId={summaryRunId}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        isRecorder={effectiveIsRecorder}
        aiEnabled={aiEnabled}
        isReadOnly={effectiveReadOnly}
        onClose={() => setRenameTargetLabel(null)}
        onRenamed={handleSpeakerRenamed}
        onLabelGone={handleSpeakerLabelGone}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />

      <MeetingTranscriptEditModal
        key={`transcript-edit:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={editingSegment !== null && canEditDraftLines && !accessRevoked}
        meetingId={meetingId}
        segment={editingSegment}
        existingLabels={distinctSpeakerLabels}
        transcriptStage={transcript?.stage}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        isRecorder={effectiveIsRecorder}
        isReadOnly={effectiveReadOnly}
        onClose={() => setEditingSegment(null)}
        onCorrected={handleTranscriptSegmentCorrected}
        onSegmentGone={handleTranscriptSegmentGone}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />

      <DraftWordReplaceModal
        key={`word-replace:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={wordReplaceModalOpen && canBulkReplaceDraftWords && !accessRevoked}
        meetingId={meetingId}
        segments={transcriptSegments}
        transcriptStage={transcript?.stage}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isRecorder={effectiveIsRecorder}
        aiEnabled={aiEnabled}
        isReadOnly={effectiveReadOnly}
        accessRevoked={accessRevoked}
        onClose={() => setWordReplaceModalOpen(false)}
        onReplaced={handleTranscriptWordReplaced}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />

      <MeetingRedactionModal
        key={`redaction:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={redactionModalOpen && canReviewRedaction}
        meetingId={meetingId}
        canRedact={canReviewRedaction}
        hasPublishedOnly={hasAnyPublished && !hasAnyDraftSurface}
        sources={redactionSources}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        isRecorder={effectiveIsRecorder}
        isReadOnly={effectiveReadOnly}
        onClose={() => setRedactionModalOpen(false)}
        onRedacted={handleMeetingRedacted}
        onReloadDraftSources={handleReloadDraftSourcesForRedaction}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />

      <ChatRecapModal
        key={`chat-recap:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={chatRecapModalOpen && canShowChatRecap && !accessRevoked}
        meetingId={meetingId}
        meetingTitle={meeting?.title ?? ''}
        heldAtLabel={dateLabel || null}
        results={results}
        orgMembers={orgMembers}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        aiEnabled={aiEnabled}
        isReadOnly={effectiveReadOnly}
        accessRevoked={accessRevoked}
        resultsRestricted={resultsRestricted}
        sharePort={activeSharePort}
        onClose={() => setChatRecapModalOpen(false)}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />

      <MinutesExportShareModal
        key={`minutes-export:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={exportModalOpen && !accessRevoked && !resultsRestricted}
        meetingId={meetingId}
        meetingTitle={meeting?.title ?? ''}
        heldAtLabel={dateLabel || null}
        results={results}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={effectiveReadOnly}
        sharePort={activeSharePort}
        onClose={() => setExportModalOpen(false)}
      />

      <FollowupEmailModal
        key={`followup-email:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}
        visible={followupModalOpen && canShowFollowupEmail && !accessRevoked}
        meetingId={meetingId}
        meetingTitle={meeting?.title ?? ''}
        heldAtLabel={dateLabel || null}
        results={results}
        orgMembers={orgMembers}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        isRecorder={effectiveIsRecorder}
        locale={locale}
        aiEnabled={aiEnabled}
        isReadOnly={effectiveReadOnly}
        accessRevoked={accessRevoked}
        sharePort={activeSharePort}
        onClose={() => setFollowupModalOpen(false)}
        onSent={handleFollowupSent}
        onScopeRevoked={handleScopeRevokedFromDraft}
        onMeetingNotFound={handleMeetingNotFoundFromDraft}
      />
    </View>
  );
}
