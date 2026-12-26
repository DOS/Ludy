// SPDX-License-Identifier: AGPL-3.0-only
// Meetings list, detail/minutes loader, and explicit one-tap action-item accept executors with offline, viewer, and auth guards (issue #4889, Slice 3a).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus, isAuthBlockingError } from '../approvals/model.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  buildOrgConsentPolicyPayload,
  buildOrgMinutesEsignPayload,
  buildOrgSettingsPayload,
  buildOrgTemplateArchivePayload,
  buildOrgTemplateCreatePayload,
  buildOrgTemplateUpdatePayload,
  sanitizeMeetingConsentPolicy,
  sanitizeMeetingMinutesEsign,
  sanitizeMeetingSettings,
  sanitizeOrgAdminTemplates,
  sanitizeOrgTemplateCreated,
  sanitizeOrgTemplateMutationDone,
  type MeetingConsentPolicyState,
  type MeetingConsentPolicyValue,
  type MeetingMinutesEsignState,
  type MeetingSettings,
  type TemplateSectionInput,
} from './slice3z-model.ts';
import {
  buildCrmCareActivityPayload,
  buildDealUpdateConfirmPayload,
  buildProjectTaskAddPayload,
  sanitizeCrmActivityCreated,
  sanitizeDealUpdateAnswer,
  sanitizeDealUpdateConfirmed,
  sanitizeDealUpdateStatus,
  sanitizeProjectTaskAdded,
  type CrmActivityChannel,
  type CrmActivityOutcome,
  type MeetingDealUpdateAnswer,
  type MeetingDealUpdateConfirmed,
  type MeetingDealUpdateStatus,
  type MeetingProjectTaskAdded,
  type SanitizedCrmActivityCreated,
} from './ecosystem-sync-model.ts';
import {
  buildHighlightAddPayload,
  buildHighlightRemovePayload,
  canRemoveMeetingHighlight,
  isValidHighlightSecond,
  type MeetingHighlight,
  type MeetingHighlightAdded,
  type MeetingHighlightRemoved,
  type MeetingHighlights,
} from './highlights.ts';
import {
  buildGlossaryAddPayload,
  buildGlossaryRemovePayload,
  buildGlossaryUpdatePayload,
  buildMinutesLinkSwitchSetPayload,
  buildReminderWordsInput,
  canManageOrgMeetingsAdmin,
  canViewOverdueReminderCard,
  canViewSpeakingStyleCard,
  sanitizeGlossaryDone,
  sanitizeGlossaryTerms,
  sanitizeOrgMinutesLinks,
  sanitizeOverdueItems,
  sanitizeReminderWording,
  sanitizeSpeakingStyle,
  type GlossaryDone,
  type GlossaryTerms,
  type OrgMinutesLinksGovernanceState,
  type ReminderLanguage,
  type ReminderLate,
  type ReminderOverdueItems,
  type ReminderWording,
  type SpeakingStyle,
} from './slice3y-model.ts';
import {
  ACTION_ITEM_TITLE_MAX,
  appendNoteLineToBody,
  buildActionItemCreatePayload,
  buildActionItemEditPayload,
  buildAgendaSetReadEventsPayload,
  buildChaptersSavePayload,
  buildChatRecapWriteInput,
  buildDecisionRegisterInput,
  buildFollowupDraftInput,
  buildFollowupNoteInput,
  buildFollowupSendPayload,
  buildFollowupWordingInput,
  buildLoadWeekInput,
  buildMeetingBriefTargetInput,
  buildMeetingLinkAddPayload,
  buildMeetingLinkRemovePayload,
  buildMeetingListInput,
  buildMeetingSetPlacePayload,
  buildMinutesVersionPublishPayload,
  buildMinutesVersionUnpublishPayload,
  buildMorningSetPayload,
  buildNextMeetingConfirmPayload,
  buildNotesSavePayload,
  buildOpenActionsInput,
  buildOpenFocusAskInput,
  normalizeDigestDays,
  buildRedactionPayload,
  buildSaveSummaryPayload,
  buildSeriesSetPayload,
  buildSetTemplatePayload,
  buildTrackerAddInput,
  buildTrackerAlertSetInput,
  buildTrackerHitsInput,
  buildTrackerRemoveInput,
  buildTrackerWeekInput,
  buildTranscriptCorrectPayload,
  buildTranscriptReplaceWordPayload,
  buildTranscriptSearchInput,
  buildTranscriptWordLookalikesInput,
  buildTranscriptWordMatchesInput,
  buildTranslationRefInput,
  buildUpcomingPrepCards,
  buildVoiceCueDraftInput,
  buildWeeklySetPayload,
  canBulkReplaceDraftTranscript,
  canCorrectDraftTranscriptSegment,
  canDraftVoiceCues,
  canEditActionItem,
  canEditMeetingPlace,
  canManageMeetingMinutesLinks,
  canManageMeetingSeries,
  canManageMeetingTrackers,
  canManageMinutesVersions,
  canTranslateStage,
  canUsePersonalMeetingSettings,
  canViewCatchUpCard,
  canViewMeetingLoad,
  canViewMeetingSeries,
  canViewMinutesVersions,
  cleanMeetingLabelText,
  cleanSpeakerDisplayName,
  decodeTranscriptExportPayload,
  defaultTranslationTargetFor,
  extractOptionalFollowupEstimate,
  filterActiveOrgTemplates,
  filterEligibleSeriesPreviousMeetings,
  hasDuplicateMeetingLabel,
  isLikelyNetworkError,
  isMeetingForbiddenError,
  isMeetingNotFoundError,
  isMeetingsModuleUnavailableError,
  isMobileTranscriptExportFormat,
  isOptionalModuleForbiddenError,
  isOptionalModuleUnavailableError,
  isRecorderUserId,
  MAX_BULK_ACCEPT_ITEMS,
  MAX_DEAL_LOOKUP_PARTIES,
  MAX_LINKABLE_PROJECTS,
  MEETING_LINK_SUGGEST_MAX,
  MEETING_LABELS_MAX,
  meetingLabelKey,
  normalizeResolvedMeetingLinks,
  offeredPositionsForItem,
  PARTY_SEARCH_LIMIT,
  PARTY_SEARCH_MIN_CHARS,
  PARTY_SEARCH_QUERY_MAX,
  resolveMeetingVisibilityMode,
  sanitizeAgendaNext,
  sanitizeAgendaPrep,
  sanitizeAgendaReadEventsSet,
  sanitizeCalendarConnections,
  sanitizeCatchUpAnswer,
  sanitizeCatchUpStatus,
  sanitizeChatRecapAnswer,
  sanitizeChatRecapStatus,
  sanitizeFollowupDraft,
  sanitizeFollowupNoteAnswer,
  sanitizeFollowupNoteStatus,
  sanitizeFollowupReplies,
  sanitizeFollowupReplyCheckAnswer,
  sanitizeFollowupReplyStatus,
  sanitizeFollowupSent,
  sanitizeFollowupWording,
  sanitizeMeetingBriefAnswer,
  sanitizeMeetingBriefFacts,
  sanitizeMeetingBriefStatus,
  sanitizeMeetingLoadWeek,
  sanitizeMeetingPlaceSet,
  sanitizeMeetingsTodayFacts,
  sanitizeMeetingTrackerAlertState,
  sanitizeMeetingTrackerDone,
  sanitizeMeetingTrackerHits,
  sanitizeMeetingTrackerTerms,
  sanitizeMeetingTrackerWeek,
  sanitizeMinutesVersionPublished,
  sanitizeMinutesVersions,
  sanitizeMinutesVersionUnpublished,
  sanitizeMorningNoticeState,
  sanitizeNextMeetingConfirmed,
  sanitizeNextMeetingStatus,
  sanitizeRedactedResult,
  sanitizeRedactionCandidatesResponse,
  sanitizeSeriesOpenItemsResponse,
  sanitizeTranscriptWordLookalikesAnswer,
  sanitizeTranscriptWordLookalikesStatus,
  sanitizeTranscriptWordMatches,
  sanitizeTranslatedResult,
  sanitizeTranslations,
  sanitizeTranslationSource,
  sanitizeTranslationStatus,
  sanitizeUpcomingAgendaList,
  sanitizeVoiceCueDrafted,
  sanitizeWeeklyNoticeState,
  selectCleanActionItems,
  SERIES_PICKER_LIST_LIMIT,
  validateMeetingAskQuestion,
  validateMeetingLabel,
  validateMeetingRenameTitle,
  validateSpeakerRenameInput,
  type ActionItemCreated,
  type ActionItemDeleted,
  type ActionItemEditBaseline,
  type ActionItemEditDraft,
  type ActionItemEdited,
  type CalendarConnectionItem,
  type CalendarReadEventsSetResult,
  type CatchUpAnswer,
  type CatchUpStatus,
  type ChapterDraftRow,
  type ChartPosition,
  type DecisionRegister,
  type DigestAnswer,
  type DigestDays,
  type DigestFacts,
  type DigestStatus,
  type DecodedTranscriptExport,
  type FollowupAiCostEstimate,
  type MeetingActionItem,
  type MeetingActionItemAccepted,
  type MeetingAddableLinkKind,
  type MeetingAskAnswer,
  type MeetingAskLines,
  type MeetingAskStatus,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingBriefStatus,
  type MeetingChapters,
  type MeetingChaptersCopied,
  type MeetingChaptersRunResult,
  type MeetingChaptersSaved,
  type MeetingChaptersStatus,
  type MeetingChatRecapAnswer,
  type MeetingChatRecapStatus,
  type MeetingContextHistory,
  type MeetingDealPickerItem,
  type MeetingDeleted,
  type MeetingDetail,
  type MeetingDraftReviewed,
  type MeetingFailureReasonKey,
  type MeetingFollowupDraft,
  type MeetingFollowupLanguage,
  type MeetingFollowupNoteAnswer,
  type MeetingFollowupNoteStatus,
  type MeetingFollowupRecipient,
  type MeetingFollowupReplies,
  type MeetingFollowupReplyCheckAnswer,
  type MeetingFollowupReplyStatus,
  type MeetingFollowupSent,
  type MeetingFollowupStage,
  type MeetingFollowupStyle,
  type MeetingFollowupWording,
  type MeetingLabelAdded,
  type MeetingLabelItem,
  type MeetingLabelRemoved,
  type MeetingLink,
  type MeetingLinkRemoved,
  type MeetingLinksSnapshot,
  type MeetingLinkSuggested,
  type MeetingLinkTargetOption,
  type MeetingLinkTargets,
  type MeetingListItem,
  type MeetingLoadWeek,
  type MeetingsTodayFacts,
  type MeetingNotes,
  type MeetingNotesEnhanced,
  type MeetingNotesPreview,
  type MeetingNotesSaved,
  type MeetingPartyChoice,
  type MeetingPlaceSetResult,
  type MeetingProjectPickerItem,
  type MeetingReaderResult,
  type MeetingRedactionCandidate,
  type MeetingRedactionCandidates,
  type MeetingRenamed,
  type MeetingResultPublished,
  type MeetingResults,
  type MeetingResultSaved,
  type MeetingSearchResult,
  type MeetingSeatOption,
  type MeetingSeriesOpenItems,
  type MeetingSeriesSetResult,
  type MeetingSpeakerNamed,
  type MeetingSpeakerSuggestions,
  type MeetingSummarized,
  type MeetingSummaryCopied,
  type MeetingSummaryStatus,
  type MeetingSummaryTemplate,
  type MeetingTemplateSetDone,
  type MeetingTrackerAlertState,
  type MeetingTrackerDone,
  type MeetingTrackerHits,
  type MeetingTrackerTermsResult,
  type MeetingTrackerWeek,
  type MeetingTranscript,
  type MeetingTranscriptCorrected,
  type MeetingTranscriptRedacted,
  type MeetingTranscriptWordLookalikesAnswer,
  type MeetingTranscriptWordLookalikesStatus,
  type MeetingTranscriptWordMatch,
  type MeetingTranscriptWordMatches,
  type MeetingTranscriptWordReplaced,
  type MeetingMinutesVersions,
  type MeetingTranslations,
  type MinutesLinkCreated,
  type MinutesLinkItems,
  type MinutesLinkRevoked,
  type MinutesLinkSwitch,
  type MinutesTemplateCopy,
  type MinutesTemplateView,
  type MinutesVersionPublishedResult,
  type MinutesVersionUnpublishedResult,
  type MobileTranscriptExportFormat,
  type MorningContentMode,
  type MorningNoticeState,
  type NextMeetingConfirmed,
  type NextMeetingStatus,
  type OpenActionItemDismissed,
  type OpenActionItemRow,
  type OpenActionItemsResult,
  type OpenActionOwnerScope,
  type OpenFocusAnswer,
  type OrgMemberSummary,
  type ResolvedMeetingLink,
  type TranslatedResult,
  type TranslationSource,
  type TranslationSourceSegment,
  type TranslationStage,
  type TranslationStatus,
  type TranslationTarget,
  type UpcomingAgendaEvent,
  type UpcomingPrepCard,
  type VoiceCueDraftedResult,
  type WeeklyNoticeState,
} from './model.ts';

export type MeetingActionFailureReason = MeetingFailureReasonKey;

export type MeetingActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: MeetingActionFailureReason;
      code?: string | null;
      retryAfterSeconds?: number | null;
    };

export interface MeetingActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

function mapMeetingError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): MeetingActionOutcome<T> {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  if (isMeetingsModuleUnavailableError(error)) {
    const { code } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'module-disabled', code };
  }
  const { code } = readErrorCodeAndStatus(error);
  if (code === 'ACTION_ITEM_ACCEPTED') {
    return { ok: false, reason: 'already-accepted', code };
  }
  if (code === 'ACTION_ITEM_DISMISSED') {
    return { ok: false, reason: 'already-dismissed', code };
  }
  if (code === 'NO_CLEAN_ITEMS') {
    return { ok: false, reason: 'no-clean-items', code };
  }
  // The item changed on the server since this phone loaded it (a redaction took a name out of its title, an edit, or unpublished): nothing was made, and the list is read again (#5941).
  if (code === 'DRAFT_STALE' || code === 'ACTION_ITEM_NOT_PUBLISHED') {
    return { ok: false, reason: 'stale', code };
  }
  if (code === 'MINUTES_LINK_OFF') {
    return { ok: false, reason: 'minutes-link-off', code };
  }
  if (code === 'MINUTES_NOT_PUBLISHED') {
    return { ok: false, reason: 'minutes-not-published', code };
  }
  if (code === 'MINUTES_LINK_LIMIT') {
    return { ok: false, reason: 'minutes-link-limit', code };
  }
  if (code === 'MINUTES_LINK_NOT_FOUND') {
    return { ok: false, reason: 'minutes-link-not-found', code };
  }
  if (code === 'VY_NOT_ALLOWED') {
    return { ok: false, reason: 'vy-not-allowed', code };
  }
  if (code === 'AI_BUDGET_EXHAUSTED' || code === 'BUDGET_EXHAUSTED') {
    return { ok: false, reason: 'ai-budget', code };
  }
  if (code === 'AI_STOPPED' || code === 'KILL_SWITCH_ON' || code === 'KILL_SWITCH') {
    return { ok: false, reason: 'ai-stopped', code };
  }
  if (code === 'SUMMARY_OFF') {
    return { ok: false, reason: 'summary-off', code };
  }
  if (code === 'ASK_OFF') {
    return { ok: false, reason: 'ask-off', code };
  }
  if (code === 'ASK_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'ask-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'DIGEST_OFF') {
    return { ok: false, reason: 'digest-off', code };
  }
  if (code === 'DIGEST_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'digest-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'OPEN_FOCUS_OFF') {
    return { ok: false, reason: 'open-focus-off', code };
  }
  if (code === 'SPEAKER_LABEL_GONE') {
    return { ok: false, reason: 'speaker-label-gone', code };
  }
  if (code === 'SPEAKER_NAME_INVALID') {
    return { ok: false, reason: 'speaker-name-invalid', code };
  }
  if (code === 'SPEAKER_NAME_TAKEN') {
    return { ok: false, reason: 'speaker-name-taken', code };
  }
  if (code === 'SPEAKER_NAME_UNCHANGED') {
    return { ok: false, reason: 'speaker-name-unchanged', code };
  }
  if (code === 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA') {
    return { ok: false, reason: 'speaker-personal-data', code };
  }
  if (code === 'TRANSCRIPT_REDACTION_MARK_FORGED') {
    return { ok: false, reason: 'speaker-redaction-forged', code };
  }
  if (code === 'SUMMARY_BUSY' || code === 'VY_RUN_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'summary-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'TRANSCRIBE_RUNNING') {
    return { ok: false, reason: 'transcribe-running', code };
  }
  if (code === 'TRANSCRIPT_EMPTY') {
    return { ok: false, reason: 'transcript-empty', code };
  }
  if (code === 'DRAFT_SUMMARY_EXISTS') {
    return { ok: false, reason: 'draft-exists', code };
  }
  if (code === 'SUMMARY_ALREADY_COPIED') {
    return { ok: false, reason: 'already-copied', code };
  }
  if (code === 'SUMMARY_SOURCE_CHANGED') {
    return { ok: false, reason: 'summary-source-changed', code };
  }
  if (code === 'SUMMARY_TEMPLATE_CHANGED') {
    return { ok: false, reason: 'summary-template-changed', code };
  }
  if (
    code === 'SUMMARY_RESULT_NOT_FOUND' ||
    code === 'SUMMARY_RESULT_NOT_READY' ||
    code === 'SUMMARY_RESULT_INVALID' ||
    code === 'VY_RUN_NOT_LIVE'
  ) {
    return { ok: false, reason: 'summary-result-unavailable', code };
  }
  if (code === 'DRAFT_NOT_REVIEWED') {
    return { ok: false, reason: 'draft-not-reviewed', code };
  }
  if (code === 'STALE_TRANSCRIPT_REVIEW') {
    return { ok: false, reason: 'stale-transcript-review', code };
  }
  if (code === 'NOTHING_TO_PUBLISH') {
    return { ok: false, reason: 'nothing-to-publish', code };
  }
  if (code === 'CHAPTER_ANCHOR_LOST') {
    return { ok: false, reason: 'chapter-anchor-lost', code };
  }
  if (code === 'TEMPLATE_MISMATCH') {
    return { ok: false, reason: 'template-mismatch', code };
  }
  if (code === 'MINUTES_TEMPLATE_NOT_FOUND') {
    return { ok: false, reason: 'minutes-template-not-found', code };
  }
  if (code === 'MINUTES_TEMPLATE_ARCHIVED') {
    return { ok: false, reason: 'minutes-template-archived', code };
  }
  if (code === 'MINUTES_TEMPLATE_NAME_TAKEN') {
    return { ok: false, reason: 'minutes-template-name-taken', code };
  }
  if (code === 'MINUTES_TEMPLATE_SECTIONS_INVALID') {
    return { ok: false, reason: 'minutes-template-sections-invalid', code };
  }
  if (code === 'MINUTES_TEMPLATES_MAX') {
    return { ok: false, reason: 'minutes-templates-max', code };
  }
  if (code === 'MEETING_SETTINGS_INVALID') {
    return { ok: false, reason: 'meeting-settings-invalid', code };
  }

  if (code === 'MINUTES_PUBLISHED' || code === 'TEMPLATE_LOCKED') {
    return { ok: false, reason: 'template-locked', code };
  }
  if (code === 'SUMMARY_REQUIRED') {
    return { ok: false, reason: 'invalid-input', code };
  }
  if (code === 'TOO_MANY_ITEMS') {
    return { ok: false, reason: 'too-many-items', code };
  }
  if (code === 'INVALID_READER') {
    return { ok: false, reason: 'invalid-reader', code };
  }
  if (code === 'MEETING_TITLE_EMPTY') {
    return { ok: false, reason: 'meeting-title-empty', code };
  }
  if (code === 'MEETING_TITLE_TOO_LONG') {
    return { ok: false, reason: 'meeting-title-too-long', code };
  }
  if (code === 'LINK_TARGET_NOT_FOUND') {
    return { ok: false, reason: 'link-target-not-found', code };
  }
  if (code === 'LINK_NOT_FOUND') {
    return { ok: false, reason: 'link-not-found', code };
  }
  if (code === 'MEETING_HAS_DEAL') {
    return { ok: false, reason: 'meeting-has-deal', code };
  }
  if (code === 'MEETING_HAS_PROJECT') {
    return { ok: false, reason: 'meeting-has-project', code };
  }
  if (code === 'DEAL_LINK_UNAVAILABLE') {
    return { ok: false, reason: 'deal-link-unavailable', code };
  }
  if (code === 'PROJECT_LINK_UNAVAILABLE') {
    return { ok: false, reason: 'project-link-unavailable', code };
  }
  if (code === 'MEETING_LABEL_INVALID') {
    return { ok: false, reason: 'label-invalid', code };
  }
  if (code === 'MEETING_LABEL_LIMIT') {
    return { ok: false, reason: 'label-limit', code };
  }
  if (code === 'MEETING_LABEL_NOT_FOUND') {
    return { ok: false, reason: 'label-not-found', code };
  }
  if (code === 'NOTES_STALE') {
    return { ok: false, reason: 'notes-stale', code };
  }
  if (code === 'NOTES_TOO_LONG') {
    return { ok: false, reason: 'notes-too-long', code };
  }
  if (code === 'NOTES_EMPTY') {
    return { ok: false, reason: 'notes-empty', code };
  }
  if (code === 'TRANSCRIPT_EXPORT_EMPTY') {
    return { ok: false, reason: 'transcript-export-empty', code };
  }
  if (code === 'CHAPTER_NOT_ANCHORED') {
    return { ok: false, reason: 'chapter-not-anchored', code };
  }
  if (code === 'CHAPTER_DUPLICATE_SECOND') {
    return { ok: false, reason: 'chapter-duplicate-second', code };
  }
  if (code === 'CHAPTER_TITLE_EMPTY') {
    return { ok: false, reason: 'chapter-title-empty', code };
  }
  if (code === 'CHAPTER_TITLE_TOO_LONG') {
    return { ok: false, reason: 'chapter-title-too-long', code };
  }
  if (code === 'CHAPTER_TITLE_MULTILINE') {
    return { ok: false, reason: 'chapter-title-multiline', code };
  }
  if (code === 'CHAPTER_TITLE_CONTROL') {
    return { ok: false, reason: 'chapter-title-control', code };
  }
  if (code === 'CHAPTER_TITLE_CONTACT') {
    return { ok: false, reason: 'chapter-title-contact', code };
  }
  if (code === 'CHAPTERS_ALREADY_COPIED') {
    return { ok: false, reason: 'chapters-already-copied', code };
  }
  if (code === 'CHAPTERS_STALE') {
    return { ok: false, reason: 'chapters-stale', code };
  }
  if (code === 'DRAFT_CHAPTERS_EXIST') {
    return { ok: false, reason: 'draft-chapters-exist', code };
  }
  if (code === 'HIGHLIGHT_LIMIT') {
    return { ok: false, reason: 'highlight-limit', code };
  }
  if (code === 'HIGHLIGHT_NOT_ANCHORED') {
    return { ok: false, reason: 'highlight-not-anchored', code };
  }
  if (code === 'HIGHLIGHT_NOT_FOUND') {
    return { ok: false, reason: 'highlight-not-found', code };
  }
  if (code === 'TRANSCRIPT_SEGMENT_NOT_FOUND') {
    return { ok: false, reason: 'transcript-segment-not-found', code };
  }
  if (code === 'REDACTION_STALE') {
    return { ok: false, reason: 'redaction-stale', code };
  }
  if (code === 'REDACTION_SPAN_MISMATCH') {
    return { ok: false, reason: 'redaction-span-mismatch', code };
  }
  if (code === 'REDACTION_DUPLICATE_SELECTION') {
    return { ok: false, reason: 'redaction-duplicate-selection', code };
  }
  if (code === 'REDACTION_PUBLISHED_IMMUTABLE') {
    return { ok: false, reason: 'redaction-published-immutable', code };
  }
  if (code === 'REDACTION_TOO_LONG') {
    return { ok: false, reason: 'redaction-too-long', code };
  }
  if (code === 'SERIES_SELF') {
    return { ok: false, reason: 'series-self', code };
  }
  if (code === 'SERIES_ORDER') {
    return { ok: false, reason: 'series-order', code };
  }
  if (code === 'SERIES_CONFLICT') {
    return { ok: false, reason: 'series-conflict', code };
  }
  if (code === 'TRANSCRIPT_WORD_INVALID') {
    return { ok: false, reason: 'transcript-word-invalid', code };
  }
  if (code === 'TRANSCRIPT_WORD_UNCHANGED') {
    return { ok: false, reason: 'transcript-word-unchanged', code };
  }
  if (code === 'TRANSCRIPT_NOT_DRAFT') {
    return { ok: false, reason: 'transcript-not-draft', code };
  }
  if (code === 'TRANSCRIPT_SEGMENT_STALE') {
    return { ok: false, reason: 'transcript-segment-stale', code };
  }
  if (code === 'TRANSCRIPT_WORD_NOT_FOUND') {
    return { ok: false, reason: 'transcript-word-not-found', code };
  }
  if (code === 'TRANSCRIPT_TEXT_TOO_LONG') {
    return { ok: false, reason: 'transcript-text-too-long', code };
  }
  if (code === 'TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA') {
    return { ok: false, reason: 'transcript-replacement-personal-data', code };
  }
  if (code === 'WORD_LOOKALIKES_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'word-lookalikes-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'WORD_LOOKALIKES_TOO_LONG') {
    return { ok: false, reason: 'word-lookalikes-too-long', code };
  }
  if (code === 'WORD_LOOKALIKES_TIMEOUT') {
    return { ok: false, reason: 'word-lookalikes-timeout', code };
  }
  if (code === 'WORD_LOOKALIKES_FAILED') {
    return { ok: false, reason: 'word-lookalikes-failed', code };
  }
  if (code === 'CHAT_RECAP_NOT_PUBLISHED') {
    return { ok: false, reason: 'chat-recap-not-published', code };
  }
  if (code === 'CHAT_RECAP_REDACTED') {
    return { ok: false, reason: 'chat-recap-redacted', code };
  }
  if (code === 'CHAT_RECAP_EMPTY') {
    return { ok: false, reason: 'chat-recap-empty', code };
  }
  if (code === 'CHAT_RECAP_OFF') {
    return { ok: false, reason: 'chat-recap-off', code };
  }
  if (code === 'CHAT_RECAP_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'chat-recap-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'NO_PUBLISHED_SUMMARY') {
    return { ok: false, reason: 'followup-no-published', code };
  }
  if (code === 'NO_DRAFT_SUMMARY') {
    return { ok: false, reason: 'followup-no-draft', code };
  }
  if (code === 'STALE_FOLLOWUP') {
    return { ok: false, reason: 'followup-stale', code };
  }
  if (code === 'UNPUBLISHED_NOT_CONFIRMED') {
    return { ok: false, reason: 'followup-unpublished-unconfirmed', code };
  }
  if (code === 'FOLLOWUP_NOT_REVIEWED') {
    return { ok: false, reason: 'followup-not-reviewed', code };
  }
  if (code === 'FOLLOWUP_TEXT_INVALID') {
    return { ok: false, reason: 'followup-text-invalid', code };
  }
  if (code === 'FOLLOWUP_BILINGUAL_STYLE') {
    return { ok: false, reason: 'followup-bilingual-style', code };
  }
  if (code === 'RECIPIENT_INVALID') {
    return { ok: false, reason: 'followup-recipient-invalid', code };
  }
  if (code === 'TOO_MANY_RECIPIENTS') {
    return { ok: false, reason: 'followup-too-many-recipients', code };
  }
  if (code === 'RECIPIENT_NOT_CONFIRMED') {
    return { ok: false, reason: 'followup-outsider-unconfirmed', code };
  }
  if (code === 'FOLLOWUP_LIMIT') {
    return { ok: false, reason: 'followup-limit', code };
  }
  if (code === 'ALREADY_SENT') {
    return { ok: false, reason: 'followup-already-sent', code };
  }
  if (code === 'FOLLOWUP_TOO_LARGE') {
    return { ok: false, reason: 'followup-too-large', code };
  }
  if (code === 'MINUTES_VERSION_NOT_FOUND') {
    return { ok: false, reason: 'followup-version-not-found', code };
  }
  if (code === 'MINUTES_VERSION_STAGE') {
    return { ok: false, reason: 'followup-version-stage', code };
  }
  if (code === 'MINUTES_VERSION_INCOMPLETE') {
    return { ok: false, reason: 'followup-version-incomplete', code };
  }
  if (code === 'FOLLOWUP_REPLY_NO_INBOX') {
    return { ok: false, reason: 'followup-reply-no-inbox', code };
  }
  if (code === 'FOLLOWUP_REPLY_AUTO_DRAFT_OFF') {
    return { ok: false, reason: 'followup-reply-auto-draft-off', code };
  }
  if (code === 'FOLLOWUP_REPLY_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'followup-reply-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'NEXT_MEETING_NO_MINUTES') {
    return { ok: false, reason: 'next-meeting-no-minutes', code };
  }
  if (code === 'NEXT_MEETING_DATE_INVALID') {
    return { ok: false, reason: 'next-meeting-date-invalid', code };
  }
  if (code === 'NEXT_MEETING_PAST') {
    return { ok: false, reason: 'next-meeting-past', code };
  }
  if (code === 'NEXT_MEETING_SLOT_BUSY') {
    return { ok: false, reason: 'next-meeting-slot-busy', code };
  }
  if (code === 'BRIEF_OFF') {
    return { ok: false, reason: 'brief-off', code };
  }
  if (code === 'BRIEF_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'brief-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'TRACKER_TERM_TAKEN') {
    return { ok: false, reason: 'tracker-term-taken', code };
  }
  if (code === 'TRACKER_MAX') {
    return { ok: false, reason: 'tracker-max', code };
  }
  if (code === 'TRACKER_TERM_NOT_FOUND') {
    return { ok: false, reason: 'tracker-term-not-found', code };
  }
  if (code === 'TIME_ZONE_NOT_SERVED') {
    return { ok: false, reason: 'time-zone-not-served', code };
  }
  if (code === 'CALENDAR_NOT_FOUND') {
    return { ok: false, reason: 'calendar-not-found', code };
  }
  if (code === 'CALENDAR_NOT_ACTIVE') {
    return { ok: false, reason: 'calendar-not-active', code };
  }
  if (code === 'CALENDAR_READ_SCOPE_MISSING') {
    return { ok: false, reason: 'calendar-read-scope-missing', code };
  }
  if (code === 'PLACE_STALE') {
    return { ok: false, reason: 'place-stale', code };
  }
  if (code === 'MEETING_PLACE_TOO_LONG') {
    return { ok: false, reason: 'meeting-place-too-long', code };
  }
  if (code === 'CATCH_UP_OFF') {
    return { ok: false, reason: 'catch-up-off', code };
  }
  if (code === 'CATCH_UP_BUSY') {
    const rate = isRateLimitedError(error);
    return {
      ok: false,
      reason: 'catch-up-busy',
      code,
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (code === 'CATCH_UP_REDACTED') {
    return { ok: false, reason: 'catch-up-redacted', code };
  }
  if (code === 'CATCH_UP_NOT_PUBLISHED') {
    return { ok: false, reason: 'catch-up-not-published', code };
  }
  if (code === 'TRANSLATE_OFF') {
    return { ok: false, reason: 'translate-off', code };
  }
  if (code === 'TRANSLATION_NOTHING' || code === 'TRANSLATION_NOT_FOUND') {
    return { ok: false, reason: 'translation-nothing', code };
  }
  if (code === 'TRANSLATION_LANGUAGE_OFF') {
    return { ok: false, reason: 'translation-language-off', code };
  }
  if (code === 'TRANSLATE_RUNNING') {
    return { ok: false, reason: 'translate-running', code };
  }
  if (code === 'TRANSLATION_STALE') {
    return { ok: false, reason: 'translation-stale', code };
  }
  if (code === 'MINUTES_VERSION_STALE') {
    return { ok: false, reason: 'minutes-version-stale', code };
  }
  if (code === 'MINUTES_VERSION_TEXT_REJECTED') {
    return { ok: false, reason: 'minutes-version-text-rejected', code };
  }
  if (code === 'MINUTES_VERSION_TOO_LARGE') {
    return { ok: false, reason: 'minutes-version-too-large', code };
  }
  if (code === 'MINUTES_VERSION_SEGMENTS_INVALID') {
    return { ok: false, reason: 'minutes-version-segments-invalid', code };
  }
  if (code === 'GLOSSARY_TERM_TAKEN') {
    return { ok: false, reason: 'glossary-term-taken', code };
  }
  if (code === 'GLOSSARY_TERM_NOT_FOUND') {
    return { ok: false, reason: 'glossary-term-not-found', code };
  }
  if (code === 'GLOSSARY_MAX') {
    return { ok: false, reason: 'glossary-max', code };
  }
  if (isMeetingNotFoundError(error)) {
    return { ok: false, reason: 'not-found', code };
  }
  if (isMeetingForbiddenError(error)) {
    return { ok: false, reason: 'auth', code };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    return {
      ok: false,
      reason: 'rate-limited',
      code: 'RATE_LIMITED',
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  return { ok: false, reason: 'refused', code };
}

export async function listMeetings(
  deps: MeetingActionDeps,
  input?: {
    search?: string;
    afterStartedAt?: string;
    afterId?: string;
    limit?: number;
  },
): Promise<MeetingActionOutcome<MeetingListItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const items = await deps.client.meetings.list(buildMeetingListInput(input));
    return { ok: true, value: items };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

async function readChartPositions(client: LudyClient): Promise<ChartPosition[]> {
  const chartHolder = client as { chart?: { get?: () => Promise<{ positions: ChartPosition[] }> } };
  if (typeof chartHolder.chart?.get !== 'function') return [];
  try {
    const chart = await chartHolder.chart.get();
    return Array.isArray(chart.positions) ? chart.positions : [];
  } catch {
    return [];
  }
}

export interface LoadedMeetingDetail {
  meeting: MeetingDetail;
  results: MeetingResults | null;
  resultsRestricted: boolean;
  chartPositions: ChartPosition[];
}

export async function loadMeetingDetail(
  deps: MeetingActionDeps,
  input: { meetingId: string },
): Promise<MeetingActionOutcome<LoadedMeetingDetail>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  let meeting: MeetingDetail;
  try {
    meeting = await deps.client.meetings.get({ meetingId: input.meetingId });
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  let results: MeetingResults | null = null;
  let resultsRestricted = false;
  try {
    results = await deps.client.meetings.results.get({ meetingId: input.meetingId });
  } catch (error) {
    if (isMeetingForbiddenError(error)) {
      resultsRestricted = true;
    } else {
      return mapMeetingError(error, deps.onKernelError);
    }
  }

  const chartPositions = await readChartPositions(deps.client);

  return {
    ok: true,
    value: {
      meeting,
      results,
      resultsRestricted,
      chartPositions,
    },
  };
}

export interface AcceptActionItemInput {
  item: MeetingActionItem;
  role: OrgRole;
  confirmed: boolean;
  positionId?: string | null;
  title?: string;
  due?: string | null;
}

export interface AcceptOpenActionItemInput {
  row: OpenActionItemRow;
  role: OrgRole;
  confirmed: boolean;
  positionId?: string | null;
  title?: string;
  due?: string | null;
}

async function executeActionItemAccept(
  deps: MeetingActionDeps,
  params: {
    itemId: string;
    isAccepted: boolean;
    offeredSeats: readonly MeetingSeatOption[];
    rawTitle: string;
    due: string | null;
    updatedAt?: string;
    role: OrgRole;
    confirmed: boolean;
    positionId?: string | null;
  },
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (params.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!params.confirmed) return { ok: false, reason: 'invalid-input' };
  if (params.isAccepted) return { ok: false, reason: 'already-accepted' };
  if (!isValidUuid(params.itemId)) return { ok: false, reason: 'invalid-input' };

  if (params.rawTitle.includes('\u0000')) return { ok: false, reason: 'invalid-input' };
  const title = params.rawTitle.trim();
  if (title.length === 0 || title.length > ACTION_ITEM_TITLE_MAX) {
    return { ok: false, reason: 'invalid-input' };
  }

  const explicitSeat = params.positionId?.trim() ?? '';
  const resolvedSeat =
    explicitSeat.length > 0
      ? explicitSeat
      : params.offeredSeats.length === 1 && params.offeredSeats[0]
        ? params.offeredSeats[0].id
        : '';

  if (!isValidUuid(resolvedSeat)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const accepted = await deps.client.meetings.actionItems.accept({
      itemId: params.itemId,
      confirmed: true,
      title,
      due: params.due ?? null,
      positionId: resolvedSeat,
      // The `updatedAt` of the item as this phone loaded it: the task is made only while the item is still that one, else DRAFT_STALE, so a title a redaction has since taken out never reaches a task (#5941).
      ...(params.updatedAt === undefined ? {} : { basedOn: params.updatedAt }),
    });
    return { ok: true, value: accepted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Accepts a single action item into a team task via `meetings.actionItems.accept`.
 * Requires explicit human confirmation (`confirmed === true`) and an unambiguous seat ID.
 */
export async function acceptMeetingActionItem(
  deps: MeetingActionDeps,
  input: AcceptActionItemInput,
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  return executeActionItemAccept(deps, {
    itemId: input.item.id,
    isAccepted: input.item.status === 'accepted',
    offeredSeats: offeredPositionsForItem(input.item),
    rawTitle: input.title ?? input.item.title,
    due: input.due !== undefined ? input.due : input.item.whenDate,
    updatedAt: input.item.updatedAt,
    role: input.role,
    confirmed: input.confirmed,
    positionId: input.positionId,
  });
}

/**
 * Accepts a single unassigned row from Open Actions into a team task via `meetings.actionItems.accept`.
 * Requires explicit human confirmation (`confirmed === true`) and an unambiguous seat ID.
 */
export async function acceptOpenActionItem(
  deps: MeetingActionDeps,
  input: AcceptOpenActionItemInput,
): Promise<MeetingActionOutcome<MeetingActionItemAccepted>> {
  return executeActionItemAccept(deps, {
    itemId: input.row.id,
    isAccepted: input.row.assigned,
    offeredSeats: input.row.positions ? [...input.row.positions] : [],
    rawTitle: input.title ?? input.row.title,
    due: input.due !== undefined ? input.due : input.row.whenDate,
    updatedAt: input.row.updatedAt,
    role: input.role,
    confirmed: input.confirmed,
    positionId: input.positionId,
  });
}

export interface LoadedAgendaPrep {
  enabled: boolean;
  cards: UpcomingPrepCard[];
}

/**
 * Loads Pre-Meeting Prep cards for upcoming series meetings within 30 minutes via `meetings.agenda.prep`,
 * optionally paired with `meetings.agenda.next` for upcoming title, time, and call platform.
 * Works with AI turned off; skips RPC for viewers or offline mode.
 */
export async function loadAgendaPrep(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<LoadedAgendaPrep>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const agenda = deps.client.meetings?.agenda;
  if (typeof agenda?.prep !== 'function') {
    return { ok: true, value: { enabled: false, cards: [] } };
  }

  let rawPrep: unknown;
  try {
    rawPrep = await deps.client.meetings.agenda.prep({});
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  const prep = sanitizeAgendaPrep(rawPrep);
  if (!prep) {
    return { ok: false, reason: 'refused' };
  }

  if (!prep.enabled || prep.items.length === 0) {
    return { ok: true, value: { enabled: prep.enabled, cards: [] } };
  }

  let nextResult = null;
  if (typeof agenda.next === 'function') {
    try {
      const rawNext = await deps.client.meetings.agenda.next({});
      nextResult = sanitizeAgendaNext(rawNext);
    } catch (error) {
      if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
        deps.onKernelError?.(error);
      }
      nextResult = null;
    }
  }

  return {
    ok: true,
    value: {
      enabled: true,
      cards: buildUpcomingPrepCards(prep, nextResult),
    },
  };
}

export interface LoadedUpcomingAgenda {
  enabled: boolean;
  events: UpcomingAgendaEvent[];
  more: boolean;
}

/**
 * Loads upcoming calendar meetings (next 7 days) via `meetings.agenda.list({ range: 'upcoming' })`.
 * Deterministic, works with AI off, and avoids triggering tenant revocation on viewer 403 refusals.
 */
export async function loadUpcomingAgenda(
  deps: MeetingActionDeps,
  input?: { role?: OrgRole },
): Promise<MeetingActionOutcome<LoadedUpcomingAgenda>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };

  const agenda = deps.client.meetings?.agenda;
  if (typeof agenda?.list !== 'function') {
    return { ok: true, value: { enabled: false, events: [], more: false } };
  }

  let raw: unknown;
  try {
    raw = await agenda.list({ range: 'upcoming' });
  } catch (error) {
    if (
      input?.role === 'viewer' &&
      !isMeetingsModuleUnavailableError(error) &&
      isMeetingForbiddenError(error)
    ) {
      const { code } = readErrorCodeAndStatus(error);
      return { ok: false, reason: 'viewer', code };
    }
    return mapMeetingError(error, deps.onKernelError);
  }

  const parsed = sanitizeUpcomingAgendaList(raw);
  if (!parsed) {
    return { ok: false, reason: 'refused' };
  }

  return {
    ok: true,
    value: parsed,
  };
}

export interface LoadedOpenActionItems {
  result: OpenActionItemsResult;
  chartPositions: ChartPosition[];
}

/**
 * Loads cross-meeting open action items via `meetings.actionItems.openList`, optionally loading
 * org chart seats on initial fetch so unassigned rows can be assigned in 1 tap.
 */
export async function loadOpenActionItems(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    ownerScope?: OpenActionOwnerScope;
    overdueOnly?: boolean;
    partyId?: string | null;
    dealId?: string | null;
    projectId?: string | null;
    q?: string | null;
    limit?: number;
    offset?: number;
    includeChart?: boolean;
  },
): Promise<MeetingActionOutcome<LoadedOpenActionItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const requestInput = buildOpenActionsInput({
    ...(input.ownerScope !== undefined ? { ownerScope: input.ownerScope } : {}),
    ...(input.overdueOnly !== undefined ? { overdueOnly: input.overdueOnly } : {}),
    ...(input.partyId !== undefined ? { partyId: input.partyId } : {}),
    ...(input.dealId !== undefined ? { dealId: input.dealId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.q !== undefined ? { q: input.q } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });

  let result: OpenActionItemsResult;
  try {
    result = await deps.client.meetings.actionItems.openList(requestInput);
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  const chartPositions = input.includeChart ? await readChartPositions(deps.client) : [];
  return {
    ok: true,
    value: {
      result,
      chartPositions,
    },
  };
}

/**
 * On-demand "What to do first?" prioritization (`meetings.openFocus.pick`) over the current
 * Open Actions filters. Never auto-invoked on mount; returns either Vy picks (`by: 'vy'`) or
 * deterministic rule-ranked top 5 (`by: 'rules'`) when AI is off, budget is spent, or checks fail.
 */
export async function pickOpenActionsFocus(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    ownerScope?: OpenActionOwnerScope;
    overdueOnly?: boolean;
    partyId?: string | null;
    dealId?: string | null;
    projectId?: string | null;
    q?: string | null;
  },
): Promise<MeetingActionOutcome<OpenFocusAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const payload = buildOpenFocusAskInput({
    ...(input.ownerScope !== undefined ? { ownerScope: input.ownerScope } : {}),
    ...(input.overdueOnly !== undefined ? { overdueOnly: input.overdueOnly } : {}),
    ...(input.partyId !== undefined ? { partyId: input.partyId } : {}),
    ...(input.dealId !== undefined ? { dealId: input.dealId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.q !== undefined ? { q: input.q } : {}),
  });

  try {
    const answer = await deps.client.meetings.openFocus.pick(payload);
    return { ok: true, value: answer };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic Weekly Digest facts (`meetings.digest.facts`) for the last 7, 14, or 30
 * Vietnam calendar days across readable meetings under caller RLS. Audited sensitive read; zero AI.
 */
export async function loadWeeklyDigestFacts(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    days?: DigestDays;
  },
): Promise<MeetingActionOutcome<DigestFacts>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const days = normalizeDigestDays(input.days);
  try {
    const facts = await deps.client.meetings.digest.facts({ days });
    return { ok: true, value: facts };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Checks whether Vy may generate an optional Weekly Digest recap (`meetings.digest.status`).
 * Skips the network call cleanly when deployment AI is off.
 */
export async function loadWeeklyDigestStatus(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<DigestStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) {
    return { ok: true, value: { enabled: false, reason: 'off', estimate: null } };
  }

  try {
    const status = await deps.client.meetings.digest.status({});
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Explicit, opt-in Vy Weekly Digest recap (`meetings.digest.recap`) over numbered facts for the
 * selected window. Never auto-run on mount; ephemeral and budget-metered on the server.
 */
export async function runWeeklyDigestRecap(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    days?: DigestDays;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<DigestAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'digest-off' };

  const days = normalizeDigestDays(input.days);
  try {
    const answer = await deps.client.meetings.digest.recap({ days });
    return { ok: true, value: answer };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface DismissActionItemInput {
  row: Pick<OpenActionItemRow, 'id' | 'assigned' | 'isRecorder'>;
  role: OrgRole;
  confirmed: boolean;
}

/**
 * Non-destructively dismisses an unassigned published action item from Open actions (recorder-only).
 * Preserves published minutes and any existing tasks on the server.
 */
export async function dismissMeetingActionItem(
  deps: MeetingActionDeps,
  input: DismissActionItemInput,
): Promise<MeetingActionOutcome<OpenActionItemDismissed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.row.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (input.row.assigned) return { ok: false, reason: 'already-accepted' };
  if (!isValidUuid(input.row.id)) return { ok: false, reason: 'invalid-input' };

  try {
    const dismissed = await deps.client.meetings.actionItems.dismiss({
      itemId: input.row.id,
      confirmed: true,
    });
    return { ok: true, value: dismissed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

const EMPTY_LINK_TARGETS: MeetingLinkTargets = { projects: [], parties: [] };

function sanitizeLinkTargetOptions(raw: unknown): MeetingLinkTargetOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MeetingLinkTargetOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as { id?: unknown; name?: unknown };
    if (typeof obj.id !== 'string' || !isValidUuid(obj.id)) continue;
    const id = obj.id.toLowerCase();
    if (seen.has(id)) continue;
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 200) : '';
    if (!name) continue;
    seen.add(id);
    out.push({ id, name });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Fetches optional pre-tagging Project and Customer choices via `meetings.linkTargets`.
 * Degrades silently to empty lists when offline, forbidden, or unavailable on older servers.
 */
export async function loadMeetingLinkTargets(deps: MeetingActionDeps): Promise<MeetingLinkTargets> {
  if (deps.isOffline) return EMPTY_LINK_TARGETS;
  const fn = (deps.client as { meetings?: { linkTargets?: (input: Record<string, never>) => Promise<unknown> } }).meetings
    ?.linkTargets;
  if (typeof fn !== 'function') return EMPTY_LINK_TARGETS;
  try {
    const raw = (await fn({})) as { projects?: unknown; parties?: unknown } | null;
    return {
      projects: sanitizeLinkTargetOptions(raw?.projects),
      parties: sanitizeLinkTargetOptions(raw?.parties),
    };
  } catch (error) {
    if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
      deps.onKernelError?.(error);
    }
    return EMPTY_LINK_TARGETS;
  }
}

export interface BulkAcceptItemFailure {
  itemId: string;
  title: string;
  reason: MeetingActionFailureReason;
}

export interface BulkAcceptCleanResult {
  accepted: number;
  taskIds: string[];
  skippedCount: number;
  failed: BulkAcceptItemFailure[];
  usedFallback: boolean;
}

export interface BulkAcceptCleanInput {
  meetingId: string;
  items: readonly MeetingActionItem[];
  role: OrgRole;
  confirmed: boolean;
}

const FATAL_BULK_REASONS: ReadonlySet<MeetingActionFailureReason> = new Set([
  'offline',
  'viewer',
  'module-disabled',
  'rate-limited',
  'kernel-step-up',
  'auth',
]);

/**
 * Bulk-accepts clean action items after explicit confirmation.
 * Uses `meetings.actionItems.acceptClean` when permitted/available on the server, falling back to bounded sequential
 * `meetings.actionItems.accept` calls with per-item failure tracking if `acceptClean` is absent.
 */
export async function acceptCleanMeetingActionItems(
  deps: MeetingActionDeps,
  input: BulkAcceptCleanInput,
): Promise<MeetingActionOutcome<BulkAcceptCleanResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const cleanItems = selectCleanActionItems(input.items).slice(0, MAX_BULK_ACCEPT_ITEMS);
  if (cleanItems.length === 0) {
    return { ok: false, reason: 'no-clean-items', code: 'NO_CLEAN_ITEMS' };
  }

  const acceptCleanFn = (
    deps.client.meetings.actionItems as {
      acceptClean?: (args: { meetingId: string; confirmed: true }) => Promise<{
        meetingId: string;
        accepted: number;
        taskIds: string[];
      }>;
    }
  ).acceptClean;

  if (typeof acceptCleanFn === 'function') {
    try {
      const res = await acceptCleanFn({ meetingId: input.meetingId, confirmed: true });
      const taskIds = Array.isArray(res.taskIds) ? res.taskIds : [];
      const accepted = typeof res.accepted === 'number' && Number.isFinite(res.accepted) ? res.accepted : taskIds.length;
      const skippedCount = Math.max(0, cleanItems.length - accepted);
      return {
        ok: true,
        value: {
          accepted,
          taskIds,
          skippedCount,
          failed: [],
          usedFallback: false,
        },
      };
    } catch (error) {
      const { code, message } = readErrorCodeAndStatus(error);
      const commandAbsent =
        code === 'COMMAND_NOT_FOUND' ||
        (code === 'NOT_FOUND' && !isMeetingsModuleUnavailableError(error) && !/meeting/i.test(message));
      if (!commandAbsent) {
        return mapMeetingError(error, deps.onKernelError);
      }
    }
  }

  const taskIds: string[] = [];
  const failed: BulkAcceptItemFailure[] = [];

  for (const item of cleanItems) {
    const outcome = await acceptMeetingActionItem(deps, {
      item,
      role: input.role,
      confirmed: true,
    });
    if (outcome.ok) {
      taskIds.push(outcome.value.taskId);
      continue;
    }
    const isMeetingGone = outcome.reason === 'not-found' && outcome.code !== 'ACTION_ITEM_NOT_FOUND';
    if (FATAL_BULK_REASONS.has(outcome.reason) || isMeetingGone) {
      if (taskIds.length === 0 && failed.length === 0) {
        return outcome;
      }
      failed.push({ itemId: item.id, title: item.title, reason: outcome.reason });
      break;
    }
    failed.push({ itemId: item.id, title: item.title, reason: outcome.reason });
  }

  return {
    ok: true,
    value: {
      accepted: taskIds.length,
      taskIds,
      skippedCount: 0,
      failed,
      usedFallback: true,
    },
  };
}

/**
 * Searches across readable meeting transcript lines via `meetings.search` (no AI call, works with AI off).
 */
export async function searchMeetingTranscripts(
  deps: MeetingActionDeps,
  input: {
    q: string;
    role: OrgRole;
    limit?: number;
    offset?: number;
  },
): Promise<MeetingActionOutcome<MeetingSearchResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const requestInput = buildTranscriptSearchInput({
    q: input.q,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });
  if (!requestInput) return { ok: false, reason: 'invalid-input' };

  try {
    const result = await deps.client.meetings.search(requestInput);
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the caller's readable transcript segments for a meeting via `meetings.transcript.get`.
 */
export async function loadMeetingTranscript(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingTranscript>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const transcript = await deps.client.meetings.transcript.get({ meetingId: input.meetingId });
    return { ok: true, value: transcript };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the org-wide public minutes-link switch and this meeting's existing links via
 * `meetings.minutesLink.switch.get` and `meetings.minutesLink.list`.
 */
export async function loadMeetingMinutesLinks(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesLinkItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingMinutesLinks({ isRecorder: input.isRecorder, role: input.role })) {
    return { ok: false, reason: 'auth' };
  }
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const switchGetFn = (
    deps.client.meetings.minutesLink as {
      switch?: { get?: (arg: Record<string, never>) => Promise<MinutesLinkSwitch> };
    }
  ).switch?.get;

  try {
    const [switchState, listResult] = await Promise.all([
      typeof switchGetFn === 'function' ? switchGetFn({}) : Promise.resolve(null),
      deps.client.meetings.minutesLink.list({ meetingId: input.meetingId }),
    ]);
    return {
      ok: true,
      value: {
        // Fail closed when switch.get is unavailable so external link creation is never advertised unconfirmed.
        enabled: Boolean(switchState?.enabled) && listResult.enabled,
        items: Array.isArray(listResult.items) ? listResult.items : [],
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Creates a one-time shareable read-only published minutes link (recorder-only).
 */
export async function createMeetingMinutesLink(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesLinkCreated>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const created = await deps.client.meetings.minutesLink.create({ meetingId: input.meetingId });
    return { ok: true, value: created };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Revokes an active published minutes link after explicit human confirmation.
 */
export async function revokeMeetingMinutesLink(
  deps: MeetingActionDeps,
  input: { meetingId: string; linkId: string; isRecorder: boolean; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<MinutesLinkRevoked>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingMinutesLinks({ isRecorder: input.isRecorder, role: input.role })) {
    return { ok: false, reason: 'auth' };
  }
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.linkId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const revoked = await deps.client.meetings.minutesLink.revoke({
      meetingId: input.meetingId,
      linkId: input.linkId,
    });
    return { ok: true, value: revoked };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface SaveMeetingDraftSummaryInput {
  meetingId: string;
  isRecorder: boolean;
  role: OrgRole;
  template: MeetingSummaryTemplate;
  copy?: MinutesTemplateCopy | null;
  summaryText: string;
  sectionValues: Readonly<Record<string, string>>;
  decisions: readonly string[];
  basedOn?: string | null;
}

/**
 * Saves the recorder's inline-edited draft summary (or template sections) and decisions via
 * `meetings.results.saveSummary`, carrying the `basedOn` optimistic concurrency lock.
 */
export async function saveMeetingDraftSummary(
  deps: MeetingActionDeps,
  input: SaveMeetingDraftSummaryInput,
): Promise<MeetingActionOutcome<MeetingResultSaved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildSaveSummaryPayload({
    meetingId: input.meetingId,
    template: input.template,
    copy: input.copy ?? null,
    summaryText: input.summaryText,
    sectionValues: input.sectionValues,
    decisions: input.decisions,
    basedOn: input.basedOn,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const saved = await deps.client.meetings.results.saveSummary(built.payload);
    return { ok: true, value: saved };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Reads Vy summary availability for the meeting recorder (`meetings.results.summaryStatus`).
 * Fails closed to `enabled: false, reason: 'off'` when AI is disabled on the deployment.
 */
export async function loadMeetingSummaryStatus(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummaryStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return { ok: true, value: { meetingId: input.meetingId, enabled: false, reason: 'off' } };
  }

  try {
    const status = await deps.client.meetings.results.summaryStatus({ meetingId: input.meetingId });
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Triggers the recorder's Vy summary run (`meetings.results.summarize`).
 * Works only for the recorder when AI is enabled; manual draft editing never depends on this.
 */
export async function summarizeMeetingWithVy(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummarized>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const summarized = await deps.client.meetings.results.summarize({ meetingId: input.meetingId });
    return { ok: true, value: summarized };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Copies a finished Vy summary run into the recorder's private tainted draft (`meetings.results.copySummary`).
 */
export async function copyMeetingVySummaryToDraft(
  deps: MeetingActionDeps,
  input: { meetingId: string; runId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingSummaryCopied>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const copied = await deps.client.meetings.results.copySummary({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: copied };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Marks AI-tainted draft rows and/or unread machine transcript lines as reviewed by the recorder (`meetings.results.review`).
 */
export async function reviewMeetingDraft(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
    ids: readonly string[];
    transcriptKey?: string;
  },
): Promise<MeetingActionOutcome<MeetingDraftReviewed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  const ids = [...new Set(input.ids.filter((id) => isValidUuid(id)))];
  const transcript = input.transcriptKey?.trim();
  if (ids.length === 0 && !transcript) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const reviewed = await deps.client.meetings.results.review({
      meetingId: input.meetingId,
      confirmed: true,
      ids,
      ...(transcript ? { transcript } : {}),
    });
    return { ok: true, value: reviewed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Publishes the recorder's draft minutes, action items, and draft transcript to meeting readers (`meetings.results.publish`).
 * Always requires explicit human confirmation (`confirmed === true`).
 */
export async function publishMeetingMinutes(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<MeetingResultPublished>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const published = await deps.client.meetings.results.publish({
      meetingId: input.meetingId,
      confirmed: true,
    });
    return { ok: true, value: published };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Checks whether the current member can ask Vy across readable meeting transcripts (`meetings.ask.status`).
 * Fails closed to `enabled: false, reason: 'off'` when AI is disabled on the deployment.
 */
export async function loadMeetingAskStatus(
  deps: MeetingActionDeps,
  input: { role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingAskStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) {
    return { ok: true, value: { enabled: false, reason: 'off', estimate: null } };
  }

  try {
    const status = await deps.client.meetings.ask.status({});
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Asks Vy a grounded question scoped strictly to one meeting's readable transcript (`meetings.ask.ask`).
 * Nothing is stored or shared; citations point back to transcript segments the member can already read.
 */
export async function askVyOverMeetingTranscript(
  deps: MeetingActionDeps,
  input: { meetingId: string; question: string; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingAskAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'ask-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingAskQuestion(input.question);
  if (!validated.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const answer = await deps.client.meetings.ask.ask({
      meetingId: input.meetingId,
      question: validated.question,
    });
    return { ok: true, value: answer };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Deterministic keyword fallback over one meeting's readable transcript (`meetings.ask.lines`)
 * when AI is off, paused, forbidden, or out of budget. Uses zero AI calls.
 */
export async function searchMeetingAskLines(
  deps: MeetingActionDeps,
  input: { meetingId: string; question: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingAskLines>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingAskQuestion(input.question);
  if (!validated.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const result = await deps.client.meetings.ask.lines({
      meetingId: input.meetingId,
      question: validated.question,
    });
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads recorder-only speaker-name suggestions produced by a finished Vy summary run (`meetings.results.speakerSuggestions`).
 */
export async function loadMeetingSpeakerSuggestions(
  deps: MeetingActionDeps,
  input: { meetingId: string; runId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingSpeakerSuggestions>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const result = await deps.client.meetings.results.speakerSuggestions({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface DeterministicSpeakerQuickPicks {
  attendeeNames: string[];
  contactNames: string[];
}

/**
 * Loads deterministic attendee display names and linked CRM contact labels for 1-tap speaker naming
 * when AI is off or no Vy summary run is present. Never reads emails or fails on optional endpoints.
 */
export async function loadDeterministicSpeakerQuickPicks(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    recorderUserId?: string | null;
    readers?: readonly string[];
  },
): Promise<DeterministicSpeakerQuickPicks> {
  if (deps.isOffline || input.role === 'viewer' || !input.isRecorder || !isValidUuid(input.meetingId)) {
    return { attendeeNames: [], contactNames: [] };
  }

  const orgGetFn = (deps.client as { org?: { get?: () => Promise<{ members?: OrgMemberSummary[] }> } }).org?.get;
  const linksListFn = (
    deps.client as {
      meetings?: { links?: { list?: (args: { meetingId: string }) => Promise<MeetingLink[]> } };
    }
  ).meetings?.links?.list;

  const [orgRes, linksRes] = await Promise.allSettled([
    typeof orgGetFn === 'function' ? orgGetFn() : Promise.resolve(null),
    typeof linksListFn === 'function' ? linksListFn({ meetingId: input.meetingId }) : Promise.resolve(null),
  ]);

  if (orgRes.status === 'rejected') {
    const err = orgRes.reason;
    if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
    }
  }
  if (linksRes.status === 'rejected') {
    const err = linksRes.reason;
    if (isAuthBlockingError(err) || isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
    }
  }

  const attendeeNames: string[] = [];
  if (orgRes.status === 'fulfilled' && orgRes.value && Array.isArray(orgRes.value.members)) {
    const namesById = new Map<string, string>();
    for (const member of orgRes.value.members) {
      const cleaned = cleanSpeakerDisplayName(member.displayName);
      if (cleaned && typeof member.userId === 'string') {
        namesById.set(member.userId.toLowerCase(), cleaned);
      }
    }
    const orderedIds = [
      ...(input.recorderUserId ? [input.recorderUserId] : []),
      ...(input.readers ?? []),
    ];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const id of orderedIds) {
      const normalizedId = id.toLowerCase();
      if (seenIds.has(normalizedId)) continue;
      seenIds.add(normalizedId);
      const name = namesById.get(normalizedId);
      if (name && !seenNames.has(name)) {
        seenNames.add(name);
        attendeeNames.push(name);
      }
    }
  }

  const contactNames: string[] = [];
  if (linksRes.status === 'fulfilled' && Array.isArray(linksRes.value)) {
    const seenContacts = new Set<string>();
    for (const link of linksRes.value) {
      if (link.kind !== 'party') continue;
      const cleaned = cleanSpeakerDisplayName(link.label);
      if (cleaned && !seenContacts.has(cleaned)) {
        seenContacts.add(cleaned);
        contactNames.push(cleaned);
      }
    }
  }

  return { attendeeNames, contactNames };
}

/**
 * Batch-renames a speaker label across all draft lines of one meeting (`meetings.results.nameSpeaker`).
 * Works 100% deterministically with AI off; published lines are untouched.
 */
export async function renameMeetingSpeaker(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    oldLabel: string;
    newName: string;
    role: OrgRole;
    isRecorder: boolean;
    confirmMerge?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingSpeakerNamed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateSpeakerRenameInput({
    oldLabel: input.oldLabel,
    rawName: input.newName,
  });
  if (!validated.ok) {
    return {
      ok: false,
      reason: validated.reason === 'unchanged' ? 'speaker-name-unchanged' : 'invalid-input',
    };
  }

  try {
    const named = await deps.client.meetings.results.nameSpeaker({
      meetingId: input.meetingId,
      label: input.oldLabel,
      name: validated.newName,
      ...(input.confirmMerge ? { confirmMerge: true } : {}),
    });
    return { ok: true, value: named };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads org member display labels for attendee linking in draft action-item forms.
 * Degrades cleanly to `[]` if unavailable without exposing auth/step-up errors.
 */
export async function loadMeetingOrgMembers(
  deps: MeetingActionDeps,
  input: { role: OrgRole; isRecorder: boolean; includeNonRecorder?: boolean },
): Promise<OrgMemberSummary[]> {
  if (deps.isOffline || input.role === 'viewer' || (!input.isRecorder && !input.includeNonRecorder)) {
    return [];
  }
  const orgGetFn = (deps.client as { org?: { get?: () => Promise<{ members?: OrgMemberSummary[] }> } }).org?.get;
  if (typeof orgGetFn !== 'function') {
    return [];
  }
  try {
    const res = await orgGetFn();
    return Array.isArray(res?.members) ? res.members : [];
  } catch (error) {
    if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) {
      deps.onKernelError?.(error);
    }
    return [];
  }
}

export interface CreateMeetingActionItemInput {
  meetingId: string;
  isRecorder: boolean;
  role: OrgRole;
  title: string;
  who?: string;
  whoUserId?: string | null;
  when?: string;
  whenDate?: string | null;
}

/**
 * Creates a manual draft action item via `meetings.actionItems.create`.
 * Works deterministically with AI off; recorder and non-viewer only.
 */
export async function createMeetingActionItem(
  deps: MeetingActionDeps,
  input: CreateMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemCreated>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildActionItemCreatePayload({
    meetingId: input.meetingId,
    title: input.title,
    who: input.who ?? '',
    whoUserId: input.whoUserId ?? null,
    when: input.when ?? '',
    whenDate: input.whenDate ?? '',
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const created = await deps.client.meetings.actionItems.create(built.payload);
    return { ok: true, value: created };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface EditMeetingActionItemInput {
  item: Pick<
    MeetingActionItem,
    'id' | 'stage' | 'status' | 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate' | 'updatedAt'
  >;
  isRecorder: boolean;
  role: OrgRole;
  draft: ActionItemEditDraft;
  baseline?: ActionItemEditBaseline;
}

/**
 * Edits a draft action item via `meetings.actionItems.edit` carrying the `basedOn` optimistic lock.
 * Omits unchanged `whoUserId` so removed attendees do not block editing other fields.
 */
export async function editMeetingActionItem(
  deps: MeetingActionDeps,
  input: EditMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemEdited & { unchanged?: boolean }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (input.item.status === 'accepted') return { ok: false, reason: 'already-accepted' };
  if (input.item.status === 'dismissed') return { ok: false, reason: 'already-dismissed' };
  if (!canEditActionItem({ isRecorder: input.isRecorder, role: input.role, stage: input.item.stage, status: input.item.status })) {
    return { ok: false, reason: 'item-locked' };
  }

  const baseline: ActionItemEditBaseline = input.baseline ?? {
    title: input.item.title,
    who: input.item.who,
    whoUserId: input.item.whoUserId,
    when: input.item.when,
    whenDate: input.item.whenDate,
    basedOn: input.item.updatedAt,
  };

  const built = buildActionItemEditPayload({
    itemId: input.item.id,
    baseline,
    draft: input.draft,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!built.payload) {
    return { ok: true, value: { itemId: input.item.id, unchanged: true } };
  }

  try {
    const edited = await deps.client.meetings.actionItems.edit(built.payload);
    return { ok: true, value: edited };
  } catch (error) {
    const mapped = mapMeetingError<ActionItemEdited & { unchanged?: boolean }>(error, deps.onKernelError);
    if (!mapped.ok && mapped.reason === 'refused') {
      const { code, status } = readErrorCodeAndStatus(error);
      if (
        code === 'STALE' ||
        code === 'STALE_REVISION' ||
        code === 'CONFLICT' ||
        (!code && status === 409)
      ) {
        return { ok: false, reason: 'stale', code };
      }
    }
    return mapped;
  }
}

export interface DeleteMeetingActionItemInput {
  item: Pick<MeetingActionItem, 'id' | 'stage' | 'status'>;
  isRecorder: boolean;
  role: OrgRole;
  confirmed: boolean;
}

/**
 * Deletes an unaccepted draft action item via `meetings.actionItems.delete` after explicit human confirmation.
 */
export async function deleteMeetingActionItem(
  deps: MeetingActionDeps,
  input: DeleteMeetingActionItemInput,
): Promise<MeetingActionOutcome<ActionItemDeleted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.item.id)) return { ok: false, reason: 'invalid-input' };
  if (input.item.status === 'accepted') return { ok: false, reason: 'already-accepted' };
  if (input.item.status === 'dismissed') return { ok: false, reason: 'already-dismissed' };
  if (input.item.stage !== 'draft') return { ok: false, reason: 'item-locked' };

  try {
    const deleted = await deps.client.meetings.actionItems.delete({ itemId: input.item.id });
    return { ok: true, value: deleted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Manually renames a meeting title via `meetings.rename` (trimmed, cleaned, length-bounded to 1..200).
 * Works 100% deterministically with AI off and without transcript.
 */
export async function renameMeetingTitle(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    title: string;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingRenamed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const validated = validateMeetingRenameTitle(input.title);
  if (!validated.ok) {
    return {
      ok: false,
      reason: validated.reason === 'empty' ? 'meeting-title-empty' : 'meeting-title-too-long',
    };
  }

  try {
    const renamed = await deps.client.meetings.rename({
      meetingId: input.meetingId,
      title: validated.title,
    });
    return { ok: true, value: renamed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads active (non-archived) custom minutes templates for the current org (`meetings.template.list`).
 * Recorder and non-viewer only; works deterministically with AI off.
 */
export async function loadMeetingOrgTemplates(
  deps: MeetingActionDeps,
  input: { isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MinutesTemplateView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  try {
    const res = await deps.client.meetings.template.list({});
    return { ok: true, value: filterActiveOrgTemplates(res.templates) };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Switches a meeting's minutes template post-recording (`meetings.setTemplate`).
 * Passes `templateId` if and only if `summaryTemplate === 'custom'`.
 * Works deterministically with AI off; recorder and non-viewer only.
 */
export async function setMeetingSummaryTemplate(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    summaryTemplate: MeetingSummaryTemplate;
    templateId?: string | null;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingTemplateSetDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildSetTemplatePayload({
    meetingId: input.meetingId,
    summaryTemplate: input.summaryTemplate,
    templateId: input.templateId,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const updated = await deps.client.meetings.setTemplate(built.payload);
    return { ok: true, value: updated };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Grants an eligible active non-viewer org member read access to an `'attendees'` meeting (`meetings.readers.add`).
 * Recorder and non-viewer only; works deterministically with AI off.
 */
export async function addMeetingReader(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    userId: string;
    visibility: string | null | undefined;
    recorderUserId?: string | null;
    existingReaders?: readonly string[];
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingReaderResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (resolveMeetingVisibilityMode(input.visibility) !== 'attendees') {
    return { ok: false, reason: 'not-attendees-visibility' };
  }
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.userId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (
    isRecorderUserId(input.userId, input.recorderUserId) ||
    input.existingReaders?.some((id) => id.toLowerCase() === input.userId.toLowerCase())
  ) {
    return { ok: false, reason: 'reader-already-added' };
  }

  try {
    const added = await deps.client.meetings.readers.add({
      meetingId: input.meetingId,
      userId: input.userId,
    });
    return { ok: true, value: added };
  } catch (error) {
    const mapped = mapMeetingError<MeetingReaderResult>(error, deps.onKernelError);
    if (!mapped.ok && mapped.reason === 'invalid-reader') {
      return { ok: false, reason: 'reader-ineligible', code: mapped.code };
    }
    return mapped;
  }
}

/**
 * Removes a non-recorder reader from an `'attendees'` meeting (`meetings.readers.remove`) after explicit human confirmation.
 * Never allows removing the meeting recorder.
 */
export async function removeMeetingReader(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    userId: string;
    visibility: string | null | undefined;
    recorderUserId: string | null | undefined;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingReaderResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (resolveMeetingVisibilityMode(input.visibility) !== 'attendees') {
    return { ok: false, reason: 'not-attendees-visibility' };
  }
  if (!input.confirmed || !isValidUuid(input.meetingId) || !isValidUuid(input.userId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (isRecorderUserId(input.userId, input.recorderUserId)) {
    return { ok: false, reason: 'cannot-remove-recorder' };
  }

  try {
    const removed = await deps.client.meetings.readers.remove({
      meetingId: input.meetingId,
      userId: input.userId,
    });
    return { ok: true, value: removed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Permanently deletes a meeting recorded by the current user (`meetings.delete`) after explicit human confirmation.
 * Never calls `ownerDelete`; recorder and non-viewer only.
 */
export async function deleteMeeting(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingDeleted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const deleted = await deps.client.meetings.delete({
      meetingId: input.meetingId,
    });
    return { ok: true, value: deleted };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3l: Post-meeting entity linking, Vy link suggestions, and meeting labels (#9610) ---

function mapOptionalModuleError<T>(
  error: unknown,
  moduleKind: 'crm' | 'projects',
  entityNotFoundCodes: readonly string[],
  onKernelError?: (error: unknown) => void,
): MeetingActionOutcome<T> {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  const { code } = readErrorCodeAndStatus(error);
  if (
    isOptionalModuleUnavailableError(error, entityNotFoundCodes) ||
    isOptionalModuleForbiddenError(error)
  ) {
    return {
      ok: false,
      reason: moduleKind === 'crm' ? 'crm-module-disabled' : 'projects-module-disabled',
      code,
    };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    return {
      ok: false,
      reason: 'rate-limited',
      code: 'RATE_LIMITED',
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  return { ok: false, reason: 'refused', code };
}

/**
 * Loads links for one meeting (`meetings.links.list`) and resolves display names for at most one
 * linked Deal (`crm.deals.get`) and at most one linked Project (`projects.get`).
 * Gracefully handles disabled/forbidden CRM or Projects modules without failing the links list.
 */
export async function loadMeetingLinks(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingLinksSnapshot>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  let rawLinks: MeetingLink[];
  try {
    rawLinks = await deps.client.meetings.links.list({ meetingId: input.meetingId });
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  let crmUnavailable = false;
  let projectsUnavailable = false;

  const dealLink = rawLinks.find(
    (link) => link.kind === 'deal' && (!link.label || link.label.trim().length === 0) && isValidUuid(link.targetId),
  );
  const projectLink = rawLinks.find(
    (link) => link.kind === 'project' && (!link.label || link.label.trim().length === 0) && isValidUuid(link.targetId),
  );

  const dealGetFn = (
    deps.client as {
      crm?: { deals?: { get?: (args: { dealId: string }) => Promise<{ title: string; partyName: string }> } };
    }
  ).crm?.deals?.get;
  const projectGetFn = (
    deps.client as {
      projects?: { get?: (args: { id: string }) => Promise<{ name: string }> };
    }
  ).projects?.get;

  const [dealRes, projectRes] = await Promise.allSettled([
    dealLink && typeof dealGetFn === 'function'
      ? dealGetFn({ dealId: dealLink.targetId })
      : Promise.resolve(null),
    projectLink && typeof projectGetFn === 'function'
      ? projectGetFn({ id: projectLink.targetId })
      : Promise.resolve(null),
  ]);

  let resolvedDealName: string | null = null;
  if (dealRes.status === 'fulfilled' && dealRes.value) {
    const title = typeof dealRes.value.title === 'string' ? dealRes.value.title.trim() : '';
    const partyName = typeof dealRes.value.partyName === 'string' ? dealRes.value.partyName.trim() : '';
    if (title.length > 0) {
      resolvedDealName = partyName.length > 0 ? `${title} (${partyName})` : title;
    }
  } else if (dealRes.status === 'rejected') {
    const err = dealRes.reason;
    if (isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
      return { ok: false, reason: 'kernel-step-up' };
    }
    if (isAuthBlockingError(err)) {
      deps.onKernelError?.(err);
      return { ok: false, reason: 'auth' };
    }
    if (
      isOptionalModuleUnavailableError(err, ['DEAL_NOT_FOUND']) ||
      isOptionalModuleForbiddenError(err)
    ) {
      crmUnavailable = true;
    }
  }

  let resolvedProjectName: string | null = null;
  if (projectRes.status === 'fulfilled' && projectRes.value) {
    const name = typeof projectRes.value.name === 'string' ? projectRes.value.name.trim() : '';
    if (name.length > 0) {
      resolvedProjectName = name;
    }
  } else if (projectRes.status === 'rejected') {
    const err = projectRes.reason;
    if (isStepUpRequired(err) || isMfaRequired(err)) {
      deps.onKernelError?.(err);
      return { ok: false, reason: 'kernel-step-up' };
    }
    if (isAuthBlockingError(err)) {
      deps.onKernelError?.(err);
      return { ok: false, reason: 'auth' };
    }
    if (
      isOptionalModuleUnavailableError(err, ['PROJECT_NOT_FOUND']) ||
      isOptionalModuleForbiddenError(err)
    ) {
      projectsUnavailable = true;
    }
  }

  const resolved: ResolvedMeetingLink[] = rawLinks.map((link) => {
    let displayName: string | null =
      typeof link.label === 'string' && link.label.trim().length > 0 ? link.label.trim() : null;
    if (!displayName && dealLink && link.id === dealLink.id) {
      displayName = resolvedDealName;
    }
    if (!displayName && projectLink && link.id === projectLink.id) {
      displayName = resolvedProjectName;
    }
    return {
      id: link.id,
      meetingId: link.meetingId,
      kind: link.kind,
      targetId: link.targetId,
      displayName,
      createdBy: link.createdBy,
      createdAt: link.createdAt,
    };
  });

  return {
    ok: true,
    value: {
      links: normalizeResolvedMeetingLinks(resolved),
      crmUnavailable,
      projectsUnavailable,
    },
  };
}

/**
 * Links a Customer (`party`), Deal (`deal`), or Project (`project`) to a meeting (`meetings.links.add`).
 * Recorder and non-viewer only; works 100% deterministically with AI off.
 */
export async function addMeetingLink(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    kind: MeetingAddableLinkKind;
    targetId: string;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingLink>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildMeetingLinkAddPayload({
    meetingId: input.meetingId,
    kind: input.kind,
    targetId: input.targetId,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const added = await deps.client.meetings.links.add(built.payload);
    return { ok: true, value: added };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Removes an entity link from a meeting (`meetings.links.remove`) after explicit human confirmation.
 * Recorder and non-viewer only; works 100% deterministically with AI off.
 */
export async function removeMeetingLink(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    linkId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingLinkRemoved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };

  const built = buildMeetingLinkRemovePayload({
    meetingId: input.meetingId,
    linkId: input.linkId,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const removed = await deps.client.meetings.links.remove(built.payload);
    return { ok: true, value: removed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads Vy's tainted contact and deal link proposals (`meetings.links.suggest`) for the meeting recorder.
 * Works deterministically with AI off and from calendar invitees even without a transcript; never auto-links.
 */
export async function loadMeetingLinkSuggestions(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    hasTranscript?: boolean;
    aiEnabled?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingLinkSuggested>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.links.suggest({ meetingId: input.meetingId });
    return {
      ok: true,
      value: {
        tainted: true,
        ai: raw.ai,
        parties: Array.isArray(raw.parties) ? raw.parties.slice(0, MEETING_LINK_SUGGEST_MAX) : [],
        deals: Array.isArray(raw.deals) ? raw.deals.slice(0, MEETING_LINK_SUGGEST_MAX) : [],
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Searches org customers/parties via `crm.parties.search` for post-meeting entity linking.
 * Bounded by query length (2..100) and `PARTY_SEARCH_LIMIT`; degrades cleanly when CRM is disabled.
 */
export async function searchMeetingParties(
  deps: MeetingActionDeps,
  input: {
    query: string;
    isRecorder: boolean;
    role: OrgRole;
    limit?: number;
  },
): Promise<MeetingActionOutcome<MeetingPartyChoice[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const rawTrimmed = input.query.replaceAll('\u0000', '').trim();
  let trimmed = rawTrimmed.slice(0, PARTY_SEARCH_QUERY_MAX);
  if (trimmed.length > 0 && rawTrimmed.length > PARTY_SEARCH_QUERY_MAX) {
    const lastCode = trimmed.charCodeAt(trimmed.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      trimmed = trimmed.slice(0, -1);
    }
  }
  if (trimmed.length < PARTY_SEARCH_MIN_CHARS) {
    return { ok: true, value: [] };
  }
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 10), PARTY_SEARCH_LIMIT));

  try {
    const found = await deps.client.crm.parties.search({ q: trimmed, limit });
    return { ok: true, value: Array.isArray(found) ? found.slice(0, limit) : [] };
  } catch (error) {
    return mapOptionalModuleError(error, 'crm', ['PARTY_NOT_FOUND'], deps.onKernelError);
  }
}

/**
 * Loads CRM deals for linked customer parties via `crm.deals.byParty` (bounded to first 5 unique parties).
 * Degrades cleanly when CRM is disabled or forbidden without revoking the Meetings session.
 */
export async function loadMeetingPartyDeals(
  deps: MeetingActionDeps,
  input: {
    partyIds: readonly string[];
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingDealPickerItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const uniquePartyIds: string[] = [];
  const seenParty = new Set<string>();
  for (const rawId of input.partyIds) {
    if (!isValidUuid(rawId)) continue;
    const key = rawId.toLowerCase();
    if (seenParty.has(key)) continue;
    seenParty.add(key);
    uniquePartyIds.push(rawId);
    if (uniquePartyIds.length >= MAX_DEAL_LOOKUP_PARTIES) break;
  }
  if (uniquePartyIds.length === 0) {
    return { ok: true, value: [] };
  }

  const results = await Promise.allSettled(
    uniquePartyIds.map((partyId) => deps.client.crm.deals.byParty({ partyId })),
  );

  const seenDeals = new Set<string>();
  const deals: MeetingDealPickerItem[] = [];
  let firstError: unknown = null;
  let crmDisabledError: unknown = null;
  let fulfilledCount = 0;

  for (const res of results) {
    if (res.status === 'fulfilled') {
      fulfilledCount += 1;
      for (const deal of res.value ?? []) {
        if (!deal || !isValidUuid(deal.id)) continue;
        const key = deal.id.toLowerCase();
        if (seenDeals.has(key)) continue;
        seenDeals.add(key);
        const title = typeof deal.title === 'string' ? deal.title.trim() : '';
        const partyName = typeof deal.partyName === 'string' ? deal.partyName.trim() : '';
        if (title.length === 0) continue;
        deals.push({
          id: deal.id,
          title,
          partyId: deal.partyId,
          partyName,
          stageKind: deal.stageKind,
        });
      }
    } else {
      const err = res.reason;
      if (isStepUpRequired(err) || isMfaRequired(err)) {
        deps.onKernelError?.(err);
        return { ok: false, reason: 'kernel-step-up' };
      }
      if (isAuthBlockingError(err)) {
        deps.onKernelError?.(err);
        return { ok: false, reason: 'auth' };
      }
      if (
        isOptionalModuleUnavailableError(err, ['DEAL_NOT_FOUND', 'PARTY_NOT_FOUND']) ||
        isOptionalModuleForbiddenError(err)
      ) {
        crmDisabledError = crmDisabledError ?? err;
      } else {
        firstError = firstError ?? err;
      }
    }
  }

  if (fulfilledCount === 0) {
    if (crmDisabledError) {
      return mapOptionalModuleError(
        crmDisabledError,
        'crm',
        ['DEAL_NOT_FOUND', 'PARTY_NOT_FOUND'],
        deps.onKernelError,
      );
    }
    if (firstError) {
      return mapOptionalModuleError(
        firstError,
        'crm',
        ['DEAL_NOT_FOUND', 'PARTY_NOT_FOUND'],
        deps.onKernelError,
      );
    }
  }

  return { ok: true, value: deals };
}

/**
 * Loads active/on-hold Projects (`projects.list`) that the recorder can link to a meeting.
 * Degrades cleanly when the Projects module is disabled or forbidden without revoking Meetings.
 */
export async function loadMeetingLinkableProjects(
  deps: MeetingActionDeps,
  input: { isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingProjectPickerItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  try {
    const res = await deps.client.projects.list({
      status: ['active', 'on_hold'],
      limit: MAX_LINKABLE_PROJECTS,
    });
    const seen = new Set<string>();
    const out: MeetingProjectPickerItem[] = [];
    for (const proj of res.projects ?? []) {
      if (!proj || !isValidUuid(proj.id)) continue;
      const key = proj.id.toLowerCase();
      const name = typeof proj.name === 'string' ? proj.name.trim() : '';
      if (name.length === 0 || seen.has(key)) continue;
      seen.add(key);
      out.push({ id: proj.id, name, status: proj.status });
      if (out.length >= MAX_LINKABLE_PROJECTS) break;
    }
    return { ok: true, value: out };
  } catch (error) {
    return mapOptionalModuleError(error, 'projects', ['PROJECT_NOT_FOUND'], deps.onKernelError);
  }
}

/**
 * Loads plain-text labels attached to a meeting (`meetings.label.list`).
 * Non-viewer members who can read the meeting see its labels.
 */
export async function loadMeetingLabels(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingLabelItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const res = await deps.client.meetings.label.list({ meetingId: input.meetingId });
    const seen = new Set<string>();
    const out: MeetingLabelItem[] = [];
    for (const item of res.labels ?? []) {
      if (!item || !isValidUuid(item.id)) continue;
      const idKey = item.id.toLowerCase();
      const label = cleanMeetingLabelText(item.label);
      if (label.length === 0 || seen.has(idKey)) continue;
      seen.add(idKey);
      out.push({ id: item.id, label });
      if (out.length >= MEETING_LABELS_MAX) break;
    }
    return { ok: true, value: out };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Adds a plain-text label to a meeting (`meetings.label.add`).
 * Validates against the exact contract rules (max 40 code points, no control chars, no `@`, no 7+ digit runs),
 * enforces the 5-label cap, and handles case-insensitive duplicates idempotently.
 */
export async function addMeetingLabel(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    label: string;
    existingLabels?: readonly MeetingLabelItem[];
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingLabelAdded>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  const problem = validateMeetingLabel(input.label);
  if (problem !== null) {
    return { ok: false, reason: 'label-invalid' };
  }
  const cleaned = cleanMeetingLabelText(input.label);
  const existing = input.existingLabels ?? [];
  if (hasDuplicateMeetingLabel(existing, cleaned)) {
    const matched = existing.find((item) => meetingLabelKey(item.label) === meetingLabelKey(cleaned));
    if (matched) {
      return {
        ok: true,
        value: {
          meetingId: input.meetingId,
          labelId: matched.id,
          label: matched.label,
          created: false,
        },
      };
    }
  }
  if (existing.length >= MEETING_LABELS_MAX) {
    return { ok: false, reason: 'label-limit' };
  }

  try {
    const added = await deps.client.meetings.label.add({
      meetingId: input.meetingId,
      label: cleaned,
    });
    return { ok: true, value: added };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Removes a plain-text label from a meeting (`meetings.label.remove`) after explicit confirmation.
 * Recorder and non-viewer only; works 100% deterministically with AI off.
 */
export async function removeMeetingLabel(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    labelId: string;
    isRecorder: boolean;
    role: OrgRole;
    confirmed: boolean;
  },
): Promise<MeetingActionOutcome<MeetingLabelRemoved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.confirmed || !isValidUuid(input.meetingId) || !isValidUuid(input.labelId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const removed = await deps.client.meetings.label.remove({
      meetingId: input.meetingId,
      labelId: input.labelId,
    });
    return { ok: true, value: removed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3m: Recorder rough notes, Vy expansion preview, and transcript export/share (#9632) ---

/**
 * Loads the recorder's private rough notes (`meetings.results.notesGet`).
 * Strictly recorder-only and non-viewer; audited sensitive read on the kernel.
 */
export async function loadMeetingNotes(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingNotes>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.results.notesGet({ meetingId: input.meetingId });
    return {
      ok: true,
      value: {
        meetingId: raw.meetingId,
        body: typeof raw.body === 'string' ? raw.body : '',
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Saves or clears (when empty) the recorder's private rough notes (`meetings.results.notesSave`)
 * with optimistic locking (`basedOn`). Works 100% deterministically with AI off.
 */
export async function saveMeetingNotes(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    body: string;
    basedOn: string | null;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingNotesSaved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildNotesSavePayload({
    meetingId: input.meetingId,
    body: input.body,
    basedOn: input.basedOn,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  try {
    const saved = await deps.client.meetings.results.notesSave(built.payload);
    return {
      ok: true,
      value: {
        meetingId: saved.meetingId,
        saved: Boolean(saved.saved),
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : null,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Runs Vy's "Viết lại đầy đủ" expansion over the recorder's saved rough notes and transcript
 * (`meetings.results.enhance`). Strictly recorder-only and requires AI on, saved non-empty notes,
 * and a transcript; never modifies draft minutes directly.
 */
export async function enhanceMeetingNotesWithVy(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    aiEnabled: boolean;
    hasTranscript: boolean;
    savedBody: string;
  },
): Promise<MeetingActionOutcome<MeetingNotesEnhanced>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.hasTranscript) return { ok: false, reason: 'transcript-empty' };
  if (typeof input.savedBody !== 'string' || input.savedBody.trim().length === 0) {
    return { ok: false, reason: 'notes-empty' };
  }

  try {
    const enhanced = await deps.client.meetings.results.enhance({ meetingId: input.meetingId });
    return { ok: true, value: enhanced };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the tainted preview of a finished Vy rough-notes expansion (`meetings.results.enhancePreview`),
 * keeping the recorder's own verbatim lines distinct from lines Vy added from the transcript.
 */
export async function loadMeetingNotesEnhancePreview(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    runId: string;
    isRecorder: boolean;
    role: OrgRole;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<MeetingNotesPreview>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const preview = await deps.client.meetings.results.enhancePreview({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: preview };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Exports a reader-scoped, redaction-safe `.txt` or `.srt` transcript via `meetings.transcript.download`
 * and safely decodes its base64 payload to UTF-8 text ready for React Native `Share.share(...)`.
 */
export async function downloadMeetingTranscriptExport(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    format: MobileTranscriptExportFormat;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<DecodedTranscriptExport>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId) || !isMobileTranscriptExportFormat(input.format)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const raw = await deps.client.meetings.transcript.download({
      meetingId: input.meetingId,
      format: input.format,
    });
    const decoded = decodeTranscriptExportPayload(raw);
    if (!decoded.ok) {
      return { ok: false, reason: decoded.reason };
    }
    return { ok: true, value: decoded.value };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3n: Chapters, Decision Register, and Prior Context History (#9658) ---

/**
 * Loads meeting chapters (`meetings.results.chaptersGet`).
 * Audited sensitive read; kernel `ROLES` excludes viewers. Defensively strips any draft
 * chapters or `draftVersion` when caller is not the recorder.
 */
export async function loadMeetingChapters(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingChapters>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.results.chaptersGet({ meetingId: input.meetingId });
    const published = Array.isArray(raw.published) ? raw.published : [];
    const draft = input.isRecorder && Array.isArray(raw.draft) ? raw.draft : [];
    return {
      ok: true,
      value: {
        meetingId: raw.meetingId,
        published,
        draft,
        ...(input.isRecorder && typeof raw.draftVersion === 'string'
          ? { draftVersion: raw.draftVersion }
          : {}),
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Saves or clears (when empty) the recorder's draft chapters (`meetings.results.chaptersSave`)
 * with optimistic locking (`basedOn`). Works 100% deterministically with AI off.
 */
export async function saveMeetingChapters(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    rows: readonly Pick<ChapterDraftRow, 'title' | 'startSeconds'>[];
    basedOn?: string | undefined;
    isRecorder: boolean;
    role: OrgRole;
    validAnchors?: ReadonlySet<number> | null;
  },
): Promise<MeetingActionOutcome<MeetingChaptersSaved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildChaptersSavePayload({
    meetingId: input.meetingId,
    rows: input.rows,
    basedOn: input.basedOn,
    validAnchors: input.validAnchors,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  try {
    const saved = await deps.client.meetings.results.chaptersSave(built.payload);
    return { ok: true, value: saved };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Checks whether the deployment and org allow the recorder's Vy to suggest chapters
 * (`meetings.results.chaptersStatus`).
 */
export async function loadMeetingChaptersStatus(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole; aiEnabled: boolean },
): Promise<MeetingActionOutcome<MeetingChaptersStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: { meetingId: input.meetingId, enabled: false, reason: 'off' },
    };
  }
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const status = await deps.client.meetings.results.chaptersStatus({ meetingId: input.meetingId });
    return { ok: true, value: status };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Triggers a private Vy auto-chapters run (`meetings.results.chaptersRun`).
 * Strictly recorder-only, requires AI on and a transcript; produces a tainted preview run
 * that is never copied into draft chapters without an explicit tap.
 */
export async function runMeetingChaptersWithVy(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    isRecorder: boolean;
    role: OrgRole;
    aiEnabled: boolean;
    hasTranscript: boolean;
  },
): Promise<MeetingActionOutcome<MeetingChaptersRunResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.hasTranscript) return { ok: false, reason: 'transcript-empty' };

  try {
    const result = await deps.client.meetings.results.chaptersRun({ meetingId: input.meetingId });
    return { ok: true, value: result };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Copies a finished Vy auto-chapters run into the recorder's draft chapters
 * (`meetings.results.chaptersCopy`) only on explicit human tap.
 */
export async function copyMeetingVyChaptersToDraft(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    runId: string;
    isRecorder: boolean;
    role: OrgRole;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<MeetingChaptersCopied>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.runId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const copied = await deps.client.meetings.results.chaptersCopy({
      meetingId: input.meetingId,
      runId: input.runId,
    });
    return { ok: true, value: copied };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads one page of published decisions across readable meetings (`meetings.decisions.list`).
 * Audited sensitive read; kernel `ROLES` excludes viewers; works 100% deterministically with AI off.
 */
export async function loadDecisionRegister(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    q?: string | null;
    seriesId?: string | null;
    dealId?: string | null;
    projectId?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<MeetingActionOutcome<DecisionRegister>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const payload = buildDecisionRegisterInput({
    q: input.q,
    seriesId: input.seriesId,
    dealId: input.dealId,
    projectId: input.projectId,
    limit: input.limit,
    offset: input.offset,
  });

  try {
    const page = await deps.client.meetings.decisions.list(payload);
    return { ok: true, value: page };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads Prior Context History from up to 5 earlier readable meetings sharing a linked
 * project, customer, or deal (`meetings.series.contextHistory`).
 * Audited sensitive read; kernel `ROLES` excludes viewers; deterministic (zero AI).
 */
export async function loadMeetingContextHistory(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingContextHistory>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const history = await deps.client.meetings.series.contextHistory({ meetingId: input.meetingId });
    return { ok: true, value: history };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export interface AppendedContextHistoryNoteResult {
  meetingId: string;
  body: string;
  updatedAt: string | null;
  alreadyPresent: boolean;
}

/**
 * Safely appends one prior context line into the recorder's private rough notes via
 * `meetings.results.notesGet` + `meetings.results.notesSave` with `basedOn` optimistic lock.
 * Idempotent when the exact line is already present; refuses without truncation if over limit.
 */
export async function appendContextHistoryItemToNotes(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    line: string;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<AppendedContextHistoryNoteResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (typeof input.line !== 'string' || input.line.trim().length === 0) {
    return { ok: false, reason: 'invalid-input' };
  }

  let current: MeetingNotes;
  try {
    const raw = await deps.client.meetings.results.notesGet({ meetingId: input.meetingId });
    current = {
      meetingId: raw.meetingId,
      body: typeof raw.body === 'string' ? raw.body : '',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }

  const appended = appendNoteLineToBody(current.body, input.line);
  if (appended.status === 'invalid') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (appended.status === 'too-long') {
    return { ok: false, reason: 'notes-too-long' };
  }
  if (appended.status === 'duplicate') {
    return {
      ok: true,
      value: {
        meetingId: input.meetingId,
        body: current.body,
        updatedAt: current.updatedAt,
        alreadyPresent: true,
      },
    };
  }

  const built = buildNotesSavePayload({
    meetingId: input.meetingId,
    body: appended.body,
    basedOn: current.updatedAt,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  try {
    const saved = await deps.client.meetings.results.notesSave(built.payload);
    return {
      ok: true,
      value: {
        meetingId: saved.meetingId,
        body: built.payload.body,
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : null,
        alreadyPresent: false,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads transcript highlights/bookmarks for a meeting (`meetings.highlight.list`).
 * Kernel `ROLES` excludes viewers; returns only second anchors and author metadata (zero line text).
 */
export async function loadMeetingHighlights(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingHighlights>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.highlight.list({ meetingId: input.meetingId });
    const highlights = Array.isArray(raw.highlights)
      ? raw.highlights.filter(
          (h): h is MeetingHighlight =>
            Boolean(h) &&
            typeof h.id === 'string' &&
            isValidHighlightSecond(h.startSeconds) &&
            isValidHighlightSecond(h.endSeconds) &&
            h.endSeconds >= h.startSeconds &&
            typeof h.mine === 'boolean' &&
            (h.markedBy === null || typeof h.markedBy === 'string'),
        )
      : [];
    return {
      ok: true,
      value: {
        meetingId: typeof raw.meetingId === 'string' ? raw.meetingId : input.meetingId,
        highlights,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Adds an anchor-only transcript highlight (`meetings.highlight.add`).
 * Kernel `ROLES` excludes viewers and requires published line anchors (max 50/member).
 */
export async function addMeetingHighlight(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    startSeconds: number;
    endSeconds: number;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingHighlightAdded>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const built = buildHighlightAddPayload({
    meetingId: input.meetingId,
    startSeconds: input.startSeconds,
    endSeconds: input.endSeconds,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  try {
    const added = await deps.client.meetings.highlight.add(built.payload);
    return { ok: true, value: added };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Removes a highlight (`meetings.highlight.remove`).
 * Enforces kernel ownership rule: caller may remove their own mark, or recorder may remove any mark; viewers never.
 */
export async function removeMeetingHighlight(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    highlightId: string;
    role: OrgRole;
    isRecorder: boolean;
    mine: boolean;
  },
): Promise<MeetingActionOutcome<MeetingHighlightRemoved>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canRemoveMeetingHighlight({ role: input.role, isRecorder: input.isRecorder, mine: input.mine })) {
    return { ok: false, reason: 'auth' };
  }

  const built = buildHighlightRemovePayload({
    meetingId: input.meetingId,
    highlightId: input.highlightId,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  try {
    const removed = await deps.client.meetings.highlight.remove(built.payload);
    return { ok: true, value: removed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3p: Draft transcript line correction & pre-publish PII redaction review (#9695, Refs #4889) ---

/**
 * Corrects a single draft transcript segment's text and/or speaker label (`meetings.transcript.correct`).
 * Strictly recorder-only, non-viewer, online, and draft-stage only; sends only changed fields.
 */
export async function correctDraftTranscriptSegment(
  deps: MeetingActionDeps,
  input: {
    segmentId: string;
    originalText: string;
    originalSpeakerLabel: string;
    rawText: string;
    rawSpeakerLabel: string;
    role: OrgRole;
    isRecorder: boolean;
    transcriptStage?: string | null;
    segmentStage?: string | null;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptCorrected>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canCorrectDraftTranscriptSegment({
      role: input.role,
      isRecorder: input.isRecorder,
      transcriptStage: input.transcriptStage,
      segmentStage: input.segmentStage,
      isReadOnly: false,
    })
  ) {
    return { ok: false, reason: 'refused' };
  }

  const built = buildTranscriptCorrectPayload({
    segmentId: input.segmentId,
    originalText: input.originalText,
    originalSpeakerLabel: input.originalSpeakerLabel,
    rawText: input.rawText,
    rawSpeakerLabel: input.rawSpeakerLabel,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const corrected = await deps.client.meetings.transcript.correct(built.payload);
    return { ok: true, value: corrected };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lazily loads deterministic PII redaction candidates for a draft meeting (`meetings.transcript.redactCandidates`).
 * Audited sensitive read: strictly recorder-only, non-viewer, online, never called on already-published meetings.
 */
export async function loadMeetingRedactionCandidates(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    hasPublishedOnly?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingRedactionCandidates>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (input.hasPublishedOnly === true) {
    return { ok: false, reason: 'redaction-published-immutable' };
  }
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.transcript.redactCandidates({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeRedactionCandidatesResponse(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Applies irreversible deterministic redaction to confirmed draft PII candidates (`meetings.transcript.redact`).
 * Strictly recorder-only, non-viewer, online, draft-stage, and requires explicit `confirmed: true`.
 */
export async function redactMeetingDraft(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    confirmed: boolean;
    candidates: readonly MeetingRedactionCandidate[];
    selectedKeys: ReadonlySet<string>;
    role: OrgRole;
    isRecorder: boolean;
    hasPublishedOnly?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptRedacted>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (input.hasPublishedOnly === true) {
    return { ok: false, reason: 'redaction-published-immutable' };
  }

  const built = buildRedactionPayload({
    meetingId: input.meetingId,
    confirmed: input.confirmed,
    candidates: input.candidates,
    selectedKeys: input.selectedKeys,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const raw = await deps.client.meetings.transcript.redact(built.payload);
    return {
      ok: true,
      value: sanitizeRedactedResult(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3r: Recurring Series Follow-Through & Draft Bulk Exact-Word Replace with Vy Look-Alikes (#9709, Refs #4889) ---

/**
 * Loads recurring series status and carried-over open items from the previous meeting in the
 * series (`meetings.series.openItems`). Audited sensitive read; excludes viewers; zero AI.
 */
export async function loadMeetingSeriesOpenItems(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingSeriesOpenItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (!canViewMeetingSeries({ role: input.role })) return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.series.openItems({ meetingId: input.meetingId });
    return {
      ok: true,
      value: sanitizeSeriesOpenItemsResponse(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads eligible earlier meetings for the Series Picker using `meetings.list({ limit: 100 })`
 * (never calling a non-existent `meetings.series.list` RPC) and filters client-side to earlier
 * meetings recorded by the same recorder.
 */
export async function loadEligibleSeriesPreviousMeetings(
  deps: MeetingActionDeps,
  input: {
    currentMeetingId: string;
    currentStartedAt: string | null | undefined;
    currentCreatedAt?: string | null | undefined;
    recorderUserId: string | null | undefined;
    role: OrgRole;
    isRecorder: boolean;
  },
): Promise<MeetingActionOutcome<{ items: MeetingListItem[]; truncated: boolean }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingSeries({ role: input.role, isRecorder: input.isRecorder, isReadOnly: false })) {
    return { ok: false, reason: 'auth' };
  }
  if (!isValidUuid(input.currentMeetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const rawList = await deps.client.meetings.list({ limit: SERIES_PICKER_LIST_LIMIT });
    const list = Array.isArray(rawList) ? rawList : [];
    const eligible = filterEligibleSeriesPreviousMeetings({
      meetings: list,
      currentMeetingId: input.currentMeetingId,
      currentStartedAt: input.currentStartedAt,
      currentCreatedAt: input.currentCreatedAt,
      recorderUserId: input.recorderUserId,
    });
    return {
      ok: true,
      value: {
        items: eligible,
        truncated: list.length >= SERIES_PICKER_LIST_LIMIT,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Links, switches, or unlinks the meeting's recurring series via `meetings.series.set`.
 * Recorder-only, non-viewer, online. When switching from an existing series to a different
 * earlier meeting, unlinks first (`previousMeetingId: null`) before linking the new prior meeting
 * so two separate series are never merged inadvertently or rejected with `SERIES_CONFLICT`.
 */
export async function setMeetingSeries(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    previousMeetingId: string | null;
    currentInSeries?: boolean;
    currentPreviousMeetingId?: string | null;
    role: OrgRole;
    isRecorder: boolean;
  },
): Promise<MeetingActionOutcome<MeetingSeriesSetResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingSeries({ role: input.role, isRecorder: input.isRecorder, isReadOnly: false })) {
    return { ok: false, reason: 'auth' };
  }

  const built = buildSeriesSetPayload({
    meetingId: input.meetingId,
    previousMeetingId: input.previousMeetingId,
  });
  if (!built.ok) {
    return { ok: false, reason: built.reason };
  }

  if (
    built.payload.previousMeetingId !== null &&
    input.currentInSeries === true &&
    typeof input.currentPreviousMeetingId === 'string' &&
    input.currentPreviousMeetingId.toLowerCase() === built.payload.previousMeetingId.toLowerCase()
  ) {
    return {
      ok: true,
      value: { meetingId: built.payload.meetingId, inSeries: true },
    };
  }

  let didUnlink = false;
  try {
    if (built.payload.previousMeetingId !== null && input.currentInSeries === true) {
      await deps.client.meetings.series.set({
        meetingId: built.payload.meetingId,
        previousMeetingId: null,
      });
      didUnlink = true;
    }
    const result = await deps.client.meetings.series.set(built.payload);
    return { ok: true, value: result };
  } catch (error) {
    if (
      didUnlink &&
      typeof input.currentPreviousMeetingId === 'string' &&
      isValidUuid(input.currentPreviousMeetingId)
    ) {
      await deps.client.meetings.series
        .set({
          meetingId: built.payload.meetingId,
          previousMeetingId: input.currentPreviousMeetingId,
        })
        .catch(() => undefined);
    }
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Deterministic exact-word match preview across draft transcript lines (`meetings.transcript.wordMatches`).
 * Works 100% with AI off; strictly recorder-only, non-viewer, online, draft stage.
 */
export async function previewDraftWordMatches(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    rawFrom: string;
    role: OrgRole;
    isRecorder: boolean;
    transcriptStage?: string | null;
    hasDraftSegments?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptWordMatches>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canBulkReplaceDraftTranscript({
      role: input.role,
      isRecorder: input.isRecorder,
      transcriptStage: input.transcriptStage,
      isReadOnly: false,
      hasDraftSegments: input.hasDraftSegments,
    })
  ) {
    return { ok: false, reason: 'transcript-not-draft' };
  }

  const built = buildTranscriptWordMatchesInput({
    meetingId: input.meetingId,
    rawFrom: input.rawFrom,
  });
  if (!built.ok) {
    return {
      ok: false,
      reason: built.reason === 'word-invalid' ? 'transcript-word-invalid' : 'invalid-input',
    };
  }

  try {
    const raw = await deps.client.meetings.transcript.wordMatches(built.payload);
    return {
      ok: true,
      value: sanitizeTranscriptWordMatches(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Applies deterministic bulk exact-word replacement to human-selected draft lines
 * (`meetings.transcript.replaceWord`). Works 100% with AI off; requires explicit
 * `confirmed: true`, recorder-only, non-viewer, online, and draft stage.
 */
export async function replaceDraftTranscriptWord(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    rawFrom: string;
    rawTo: string;
    matches: readonly MeetingTranscriptWordMatch[];
    selectedVersions: ReadonlyMap<string, string>;
    confirmed: boolean;
    idempotencyKey?: string;
    role: OrgRole;
    isRecorder: boolean;
    transcriptStage?: string | null;
    hasDraftSegments?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptWordReplaced>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canBulkReplaceDraftTranscript({
      role: input.role,
      isRecorder: input.isRecorder,
      transcriptStage: input.transcriptStage,
      isReadOnly: false,
      hasDraftSegments: input.hasDraftSegments,
    })
  ) {
    return { ok: false, reason: 'transcript-not-draft' };
  }
  if (input.confirmed !== true) {
    return { ok: false, reason: 'invalid-input' };
  }

  const built = buildTranscriptReplaceWordPayload({
    meetingId: input.meetingId,
    rawFrom: input.rawFrom,
    rawTo: input.rawTo,
    matches: input.matches,
    selectedVersions: input.selectedVersions,
    idempotencyKey: input.idempotencyKey,
  });
  if (!built.ok) {
    if (built.reason === 'word-invalid') {
      return { ok: false, reason: 'transcript-word-invalid' };
    }
    if (built.reason === 'unchanged') {
      return { ok: false, reason: 'transcript-word-unchanged' };
    }
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const replaced = await deps.client.meetings.transcript.replaceWord(built.payload);
    return { ok: true, value: replaced };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Checks whether optional Vy look-alike mishearing suggestions are available for this draft
 * (`meetings.transcript.wordLookalikesStatus`). Returns `available: false, reason: 'off'`
 * locally without an RPC call when `aiEnabled === false`.
 */
export async function loadWordLookalikesStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    transcriptStage?: string | null;
    hasDraftSegments?: boolean;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptWordLookalikesStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canBulkReplaceDraftTranscript({
      role: input.role,
      isRecorder: input.isRecorder,
      transcriptStage: input.transcriptStage,
      isReadOnly: false,
      hasDraftSegments: input.hasDraftSegments,
    })
  ) {
    return { ok: false, reason: 'transcript-not-draft' };
  }
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: {
        meetingId: input.meetingId,
        available: false,
        reason: 'off',
        estimate: null,
      },
    };
  }

  try {
    const raw = await deps.client.meetings.transcript.wordLookalikesStatus({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeTranscriptWordLookalikesStatus(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in on-demand Vy look-alike suggestion call (`meetings.transcript.wordLookalikes`).
 * Results are tainted candidates only and MUST NEVER auto-apply without human preview + confirmation.
 */
export async function fetchWordLookalikeSuggestions(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    rawFrom: string;
    rawTo: string;
    role: OrgRole;
    isRecorder: boolean;
    transcriptStage?: string | null;
    hasDraftSegments?: boolean;
    aiEnabled: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranscriptWordLookalikesAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canBulkReplaceDraftTranscript({
      role: input.role,
      isRecorder: input.isRecorder,
      transcriptStage: input.transcriptStage,
      isReadOnly: false,
      hasDraftSegments: input.hasDraftSegments,
    })
  ) {
    return { ok: false, reason: 'transcript-not-draft' };
  }
  if (!input.aiEnabled) {
    return { ok: false, reason: 'summary-off' };
  }

  const built = buildTranscriptWordLookalikesInput({
    meetingId: input.meetingId,
    rawFrom: input.rawFrom,
    rawTo: input.rawTo,
  });
  if (!built.ok) {
    if (built.reason === 'word-invalid') {
      return { ok: false, reason: 'transcript-word-invalid' };
    }
    if (built.reason === 'unchanged') {
      return { ok: false, reason: 'transcript-word-unchanged' };
    }
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const raw = await deps.client.meetings.transcript.wordLookalikes(built.payload);
    return {
      ok: true,
      value: sanitizeTranscriptWordLookalikesAnswer(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lazily checks optional Vy group chat recap availability (`meetings.chatRecap.status`) when the
 * recap modal opens. Skips the RPC completely and returns `available: false, reason: 'off'` when
 * `aiEnabled === false`; enforces offline, revoked-session, viewer, and UUID guards.
 */
export async function loadMeetingChatRecapStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingChatRecapStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: {
        meetingId: input.meetingId,
        ready: false,
        notReadyReason: null,
        lines: [],
        shortLines: [],
        total: 0,
        available: false,
        reason: 'off',
        estimate: null,
      },
    };
  }

  try {
    const raw = await deps.client.meetings.chatRecap.status({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeChatRecapStatus(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in Vy group chat recap writer (`meetings.chatRecap.write`). Never auto-sends; output is a
 * tainted Vy suggestion for human review and editing before manual copy or native Share.
 */
export async function writeMeetingChatRecap(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    shorter?: boolean;
    role: OrgRole;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingChatRecapAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'chat-recap-off' };

  const built = buildChatRecapWriteInput({
    meetingId: input.meetingId,
    shorter: input.shorter,
  });
  if (!built.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.chatRecap.write(built.payload);
    return {
      ok: true,
      value: sanitizeChatRecapAnswer(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3t: Post-Meeting Follow-up Email Composer & Reply Tracking (#9741, Refs #4889) ---

export interface LoadedFollowupNoteStatus {
  status: MeetingFollowupNoteStatus;
  estimate: FollowupAiCostEstimate | null;
}

export interface LoadedFollowupReplyStatus {
  status: MeetingFollowupReplyStatus;
  estimate: FollowupAiCostEstimate | null;
}

/**
 * Lazily loads the recorder's follow-up email draft (`meetings.followup.draft`) ONLY when the composer modal opens.
 * Deterministic and works 100% with AI turned off; enforces recorder-only, offline, and revoked-session guards.
 */
export async function loadMeetingFollowupDraft(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage?: MeetingFollowupStage;
    versionLanguage?: MeetingFollowupLanguage;
    bilingual?: boolean;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupDraft>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildFollowupDraftInput({
    meetingId: input.meetingId,
    stage: input.stage,
    versionLanguage: input.versionLanguage,
    bilingual: input.bilingual,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.followup.draft(built.payload);
    return {
      ok: true,
      value: sanitizeFollowupDraft(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in Vy polish for structured follow-up lead and closing (`meetings.followup.wording`).
 * Skips the RPC completely when `aiEnabled === false`; output is tainted and requires human review before Send.
 */
export async function requestMeetingFollowupWording(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage?: MeetingFollowupStage;
    versionLanguage?: MeetingFollowupLanguage;
    hint?: string;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupWording>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) {
    return { ok: true, value: { ai: 'off', words: null } };
  }

  const built = buildFollowupWordingInput({
    meetingId: input.meetingId,
    stage: input.stage,
    versionLanguage: input.versionLanguage,
    hint: input.hint,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.followup.wording(built.payload);
    return {
      ok: true,
      value: sanitizeFollowupWording(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lazily checks whether the recorder's Vy can draft a personal-note follow-up email (`meetings.followup.noteStatus`).
 * Skips the RPC completely when `aiEnabled === false`.
 */
export async function loadMeetingFollowupNoteStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<LoadedFollowupNoteStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: {
        status: { meetingId: input.meetingId, enabled: false, reason: 'off' },
        estimate: null,
      },
    };
  }

  try {
    const raw = await deps.client.meetings.followup.noteStatus({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: {
        status: sanitizeFollowupNoteStatus(raw, input.meetingId),
        estimate: extractOptionalFollowupEstimate(raw),
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in member-scoped Vy personal-note follow-up drafter (`meetings.followup.note`).
 * Skips the RPC completely when `aiEnabled === false`; output is tainted and requires human review before Send.
 */
export async function generateMeetingFollowupNote(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage?: MeetingFollowupStage;
    versionLanguage?: MeetingFollowupLanguage;
    hint?: string;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupNoteAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: { ai: 'off', errorCode: null, note: null, dropped: 0 },
    };
  }

  const built = buildFollowupNoteInput({
    meetingId: input.meetingId,
    stage: input.stage,
    versionLanguage: input.versionLanguage,
    hint: input.hint,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.followup.note(built.payload);
    return {
      ok: true,
      value: sanitizeFollowupNoteAnswer(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Queues post-meeting follow-up emails (`meetings.followup.send`, R2 external side effect) strictly on
 * explicit human Send tap after enforcing all safety gates (`confirmUnpublished`, `confirmedOutsiders`,
 * `confirmRepeat`, `reviewed` taint gate, `factsKey`, and stable `idempotencyKey`).
 */
export async function sendMeetingFollowup(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    style: MeetingFollowupStyle;
    stage: MeetingFollowupStage;
    versionLanguage?: MeetingFollowupLanguage;
    bilingual?: boolean;
    factsKey: string;
    subject: string;
    greeting?: string;
    lead?: string;
    closing?: string;
    body?: string;
    fromVy: boolean;
    reviewed: boolean;
    confirmUnpublished: boolean;
    suggestedRecipients: readonly MeetingFollowupRecipient[];
    recipients: readonly string[];
    confirmedOutsiders: readonly string[];
    confirmRepeat: boolean;
    requireRepeatConfirm?: boolean;
    recorderEmail?: string | null;
    sendsLeft?: number;
    idempotencyKey: string;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupSent>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildFollowupSendPayload({
    meetingId: input.meetingId,
    style: input.style,
    stage: input.stage,
    versionLanguage: input.versionLanguage,
    bilingual: input.bilingual,
    factsKey: input.factsKey,
    subject: input.subject,
    greeting: input.greeting,
    lead: input.lead,
    closing: input.closing,
    body: input.body,
    fromVy: input.fromVy,
    reviewed: input.reviewed,
    confirmUnpublished: input.confirmUnpublished,
    suggestedRecipients: input.suggestedRecipients,
    recipients: input.recipients,
    confirmedOutsiders: input.confirmedOutsiders,
    confirmRepeat: input.confirmRepeat,
    requireRepeatConfirm: input.requireRepeatConfirm,
    recorderEmail: input.recorderEmail,
    sendsLeft: input.sendsLeft,
    idempotencyKey: input.idempotencyKey,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.followup.send(built.payload);
    return {
      ok: true,
      value: sanitizeFollowupSent(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic follow-up reply status per sent recipient (`meetings.followup.replies`).
 * Zero AI, zero reply body reads; enforces recorder-only, offline, and revoked-session guards.
 */
export async function loadMeetingFollowupReplies(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupReplies>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.followup.replies({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeFollowupReplies(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lazily checks whether the recorder's Vy can check verified customer replies per action item
 * (`meetings.followup.replyStatus`). Skips the RPC completely when `aiEnabled === false`.
 */
export async function loadMeetingFollowupReplyStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<LoadedFollowupReplyStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: {
        status: { meetingId: input.meetingId, enabled: false, reason: 'off' },
        estimate: null,
      },
    };
  }

  try {
    const raw = await deps.client.meetings.followup.replyStatus({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: {
        status: sanitizeFollowupReplyStatus(raw, input.meetingId),
        estimate: extractOptionalFollowupEstimate(raw),
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in Vy verification of verified customer follow-up replies per published action item
 * (`meetings.followup.replyCheck`). Read-only (never auto-updates action items); skips RPC when AI is off.
 */
export async function runMeetingFollowupReplyCheck(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingFollowupReplyCheckAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  if (!input.aiEnabled) return { ok: false, reason: 'summary-off' };

  try {
    const raw = await deps.client.meetings.followup.replyCheck({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeFollowupReplyCheckAnswer(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3u: Next-Meeting Calendar Block, Meeting-Level Pre-Meeting Brief & Keyword Tracker Hits (#9756) ---

/**
 * Loads deterministic next-meeting candidate days (from published action items) or up to 3 free
 * calendar days for the recorder (`meetings.next.status`, zero AI).
 */
export async function loadNextMeetingStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<NextMeetingStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.next.status({
      meetingId: input.meetingId,
    });
    return {
      ok: true,
      value: sanitizeNextMeetingStatus(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Explicitly confirms adding ONE manual block for the next meeting to the recorder's own calendar
 * (`meetings.next.confirm`, R1 internal side effect, zero AI). Requires `confirmed === true`.
 */
export async function confirmNextMeeting(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    day: string;
    startMinute: number | null;
    lengthMinutes: number;
    confirmed: boolean;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<NextMeetingConfirmed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildNextMeetingConfirmPayload({
    meetingId: input.meetingId,
    day: input.day,
    startMinute: input.startMinute,
    lengthMinutes: input.lengthMinutes,
    confirmed: input.confirmed,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.next.confirm(built.payload);
    const parsed = sanitizeNextMeetingConfirmed(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic pre-meeting context facts (`meetings.brief.facts`, zero AI, row-secured per member).
 */
export async function loadMeetingBriefFacts(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingBriefFacts>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const built = buildMeetingBriefTargetInput(input.meetingId);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.brief.facts(built.payload);
    return {
      ok: true,
      value: sanitizeMeetingBriefFacts(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic pre-meeting context facts for an upcoming calendar event
 * (`meetings.brief.facts` with `{ meetingId: null, agendaId }`, zero AI, row-secured per member).
 */
export async function loadAgendaBriefFacts(
  deps: MeetingActionDeps,
  input: {
    agendaId: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingBriefFacts>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const normalizedAgendaId = typeof input.agendaId === 'string' ? input.agendaId.trim() : '';
  if (!isValidUuid(normalizedAgendaId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.brief.facts({
      meetingId: null,
      agendaId: normalizedAgendaId,
    });
    return {
      ok: true,
      value: sanitizeMeetingBriefFacts(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lazily checks whether the member's Vy can write a 2-3 sentence brief recap (`meetings.brief.status`).
 * Skips the RPC completely when `aiEnabled === false`.
 */
export async function loadMeetingBriefStatus(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingBriefStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) {
    return {
      ok: true,
      value: { enabled: false, reason: 'off', estimate: null },
    };
  }

  try {
    const raw = await deps.client.meetings.brief.status({});
    return {
      ok: true,
      value: sanitizeMeetingBriefStatus(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in member-scoped Vy 2-3 sentence pre-meeting brief recap (`meetings.brief.write`).
 * Skips the RPC completely when `aiEnabled === false`; output is ephemeral, private, and tainted.
 */
export async function writeMeetingBrief(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingBriefAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'brief-off' };

  const built = buildMeetingBriefTargetInput(input.meetingId);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.brief.write(built.payload);
    return {
      ok: true,
      value: sanitizeMeetingBriefAnswer(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic keyword tracker hits and seek timestamps for one meeting (`meetings.tracker.hits`, zero AI).
 */
export async function loadMeetingTrackerHits(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerHits>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const built = buildTrackerHitsInput(input.meetingId);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.tracker.hits(built.payload);
    return {
      ok: true,
      value: sanitizeMeetingTrackerHits(raw, input.meetingId),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3v: Insights & Search Triage Hub (#9764) ---

/**
 * Loads deterministic weekly keyword tracker hits across readable meetings (`meetings.tracker.week`, zero AI).
 */
export async function loadMeetingTrackerWeek(
  deps: MeetingActionDeps,
  input: {
    weeksBack: number;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerWeek>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.tracker.week(buildTrackerWeekInput(input.weeksBack));
    return {
      ok: true,
      value: sanitizeMeetingTrackerWeek(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the organization's tracked keyword list (`meetings.tracker.list`, zero AI).
 */
export async function loadMeetingTrackerTerms(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerTermsResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.tracker.list({});
    return {
      ok: true,
      value: sanitizeMeetingTrackerTerms(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Adds a tracked keyword or phrase (`meetings.tracker.add`, owner/admin only, zero AI).
 */
export async function addMeetingTrackerTerm(
  deps: MeetingActionDeps,
  input: {
    term: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingTrackers({ role: input.role })) return { ok: false, reason: 'auth' };

  const built = buildTrackerAddInput(input.term);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.tracker.add(built.payload);
    const parsed = sanitizeMeetingTrackerDone(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Removes a tracked keyword (`meetings.tracker.remove`, owner/admin only, zero AI).
 */
export async function removeMeetingTrackerTerm(
  deps: MeetingActionDeps,
  input: {
    termId: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageMeetingTrackers({ role: input.role })) return { ok: false, reason: 'auth' };

  const built = buildTrackerRemoveInput(input.termId);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.tracker.remove(built.payload);
    const parsed = sanitizeMeetingTrackerDone(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the calling member's personal keyword alert toggle (`meetings.tracker.alertGet`, zero AI).
 */
export async function loadMeetingTrackerAlert(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerAlertState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.tracker.alertGet({});
    return {
      ok: true,
      value: sanitizeMeetingTrackerAlertState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Updates the calling member's personal keyword alert toggle (`meetings.tracker.alertSet`, zero AI).
 */
export async function setMeetingTrackerAlert(
  deps: MeetingActionDeps,
  input: {
    on: boolean;
    language: Locale;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTrackerAlertState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.tracker.alertSet(
      buildTrackerAlertSetInput({ on: input.on, language: input.language }),
    );
    return {
      ok: true,
      value: sanitizeMeetingTrackerAlertState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads deterministic Weekly Meeting Load & recurring-series trim candidates (`meetings.load.week`, zero AI).
 * Strictly owner/admin only: never issues the RPC for member or viewer roles.
 */
export async function loadMeetingLoadWeek(
  deps: MeetingActionDeps,
  input: {
    weeksBack: number;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingLoadWeek>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canViewMeetingLoad({ role: input.role })) return { ok: false, reason: 'auth' };

  const built = buildLoadWeekInput(input.weeksBack);
  try {
    const raw = await deps.client.meetings.load.week(built);
    return {
      ok: true,
      value: sanitizeMeetingLoadWeek(raw, built.weeksBack),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3w: Today Hub, Personal Morning/Weekly Digest Schedules & Calendar Read-Events Toggle (#9769) ---

/**
 * Loads today's scheduled calendar meetings and their deterministic pre-meeting brief facts
 * (`meetings.today.facts`, zero AI, row-secured per member). Strictly skipped for viewer role.
 */
export async function loadMeetingsTodayFacts(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingsTodayFacts>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.today.facts({});
    const parsed = sanitizeMeetingsTodayFacts(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the calling member's personal Morning Briefing schedule (`meetings.morning.get`, zero AI).
 */
export async function loadMorningNotice(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MorningNoticeState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.morning.get({});
    return {
      ok: true,
      value: sanitizeMorningNoticeState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Saves the calling member's personal Morning Briefing schedule (`meetings.morning.set`).
 * Enforces `vyLines: false` whenever disabled or count-only mode is selected.
 */
export async function setMorningNotice(
  deps: MeetingActionDeps,
  input: {
    enabled: boolean;
    minute?: number;
    timeZone?: string;
    language: Locale;
    content?: MorningContentMode;
    vyLines?: boolean;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MorningNoticeState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  const payload = buildMorningSetPayload({
    enabled: input.enabled,
    ...(input.minute !== undefined ? { minute: input.minute } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    language: input.language,
    ...(input.content !== undefined ? { content: input.content } : {}),
    ...(input.vyLines !== undefined ? { vyLines: input.vyLines } : {}),
  });

  try {
    const raw = await deps.client.meetings.morning.set(payload);
    return {
      ok: true,
      value: sanitizeMorningNoticeState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the calling member's personal Monday Weekly Digest schedule (`meetings.weekly.get`, zero AI).
 */
export async function loadWeeklyNotice(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<WeeklyNoticeState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.meetings.weekly.get({});
    return {
      ok: true,
      value: sanitizeWeeklyNoticeState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Saves the calling member's personal Monday Weekly Digest schedule (`meetings.weekly.set`, zero AI).
 */
export async function setWeeklyNotice(
  deps: MeetingActionDeps,
  input: {
    enabled: boolean;
    minute?: number;
    timeZone?: string;
    language: Locale;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<WeeklyNoticeState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  const payload = buildWeeklySetPayload({
    enabled: input.enabled,
    ...(input.minute !== undefined ? { minute: input.minute } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    language: input.language,
  });

  try {
    const raw = await deps.client.meetings.weekly.set(payload);
    return {
      ok: true,
      value: sanitizeWeeklyNoticeState(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the calling member's connected external calendars (`calendar.connections`).
 * Strictly skipped for viewer role to keep personal settings read-only without unnecessary calls.
 */
export async function loadCalendarConnections(
  deps: MeetingActionDeps,
  input: {
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<CalendarConnectionItem[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  try {
    const raw = await deps.client.calendar.connections();
    return {
      ok: true,
      value: sanitizeCalendarConnections(raw),
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Toggles calendar event-reading on an active Google/Microsoft connection (`meetings.agenda.setReadEvents`).
 * Turning off immediately clears the caller's cached calendar events on the server.
 */
export async function setCalendarReadEvents(
  deps: MeetingActionDeps,
  input: {
    connectionId: string;
    enabled: boolean;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<CalendarReadEventsSetResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (!canUsePersonalMeetingSettings({ role: input.role })) return { ok: false, reason: 'viewer' };

  const built = buildAgendaSetReadEventsPayload({
    connectionId: input.connectionId,
    enabled: input.enabled,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.agenda.setReadEvents(built.payload);
    const parsed = sanitizeAgendaReadEventsSet(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Slice 3x: Bilingual Minutes, Reader Catch-Up & Recorder Polish (#9775, Refs #4889) ---

/**
 * Sets or clears a meeting's place (`meetings.setPlace`) with optional `basedOn` optimistic
 * concurrency stamp (`meeting.updatedAt`). Recorder-only, 100% AI-off.
 */
export async function setMeetingPlace(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    place: string | null;
    basedOn?: string | null;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingPlaceSetResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canEditMeetingPlace({ isRecorder: input.isRecorder, role: input.role })) {
    return { ok: false, reason: 'auth' };
  }

  const built = buildMeetingSetPlacePayload({
    meetingId: input.meetingId,
    place: input.place,
    basedOn: input.basedOn,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.setPlace(built.payload);
    const parsed = sanitizeMeetingPlaceSet(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Deterministically scans the meeting transcript for spoken cues to Vy ("Vy ơi, ghi lại..." /
 * "Vy, note...") and creates draft `asked_aloud` action items (`meetings.voiceCue.draft`).
 * Recorder-only, 100% AI-off.
 */
export async function draftVoiceCues(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    hasTranscript: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<VoiceCueDraftedResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canDraftVoiceCues({
      isRecorder: input.isRecorder,
      role: input.role,
      hasTranscript: input.hasTranscript,
    })
  ) {
    return { ok: false, reason: 'transcript-empty' };
  }

  const built = buildVoiceCueDraftInput(input.meetingId);
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.voiceCue.draft(built.payload);
    const parsed = sanitizeVoiceCueDrafted(raw, built.payload.meetingId);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads reader Catch-Up status and deterministic "Việc của bạn" (`meetings.catchUp.status`).
 * Always fires for eligible non-recorder readers even when AI is off so `yourItems` renders.
 */
export async function loadMeetingCatchUpStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    hasPublishedMinutes: boolean;
    resultsRestricted?: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<CatchUpStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canViewCatchUpCard({
      isRecorder: input.isRecorder,
      role: input.role,
      hasPublishedMinutes: input.hasPublishedMinutes,
      resultsRestricted: input.resultsRestricted,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: input.isRecorder ? 'auth' : 'catch-up-not-published' };
  }
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.catchUp.status({ meetingId: trimmed });
    const parsed = sanitizeCatchUpStatus(raw, trimmed);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Opt-in reader Vy Catch-Up writer (`meetings.catchUp.write`). Skips the RPC when AI is off.
 */
export async function writeMeetingCatchUp(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    isRecorder: boolean;
    hasPublishedMinutes: boolean;
    aiEnabled: boolean;
    resultsRestricted?: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<CatchUpAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canViewCatchUpCard({
      isRecorder: input.isRecorder,
      role: input.role,
      hasPublishedMinutes: input.hasPublishedMinutes,
      resultsRestricted: input.resultsRestricted,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: input.isRecorder ? 'auth' : 'catch-up-not-published' };
  }
  if (!input.aiEnabled) return { ok: false, reason: 'catch-up-off' };
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.catchUp.write({ meetingId: trimmed });
    const parsed = sanitizeCatchUpAnswer(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads published bilingual minutes versions (`meetings.minutesVersion.get`). Works 100% with AI off.
 */
export async function loadMeetingMinutesVersions(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    hasPublishedMinutes: boolean;
    resultsRestricted?: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingMinutesVersions>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canViewMinutesVersions({
      role: input.role,
      hasPublishedMinutes: input.hasPublishedMinutes,
      resultsRestricted: input.resultsRestricted,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'minutes-not-published' };
  }
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.minutesVersion.get({ meetingId: trimmed });
    const parsed = sanitizeMinutesVersions(raw, trimmed);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the caller's previously saved private machine translations (translation.get RPC).
 * Read-only and works even when AI is turned off.
 */
export async function loadMeetingTranslations(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MeetingTranslations>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.translation.get({ meetingId: trimmed });
    const parsed = sanitizeTranslations(raw, trimmed);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads machine translation status, offered targets, and cost estimate (translation.status RPC).
 * Skips the RPC when `aiEnabled === false` and returns a safe local disabled status.
 */
export async function loadMeetingTranslationStatus(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage: TranslationStage;
    to?: TranslationTarget;
    meetingLanguage?: 'vi' | 'en';
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<TranslationStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canTranslateStage({
      stage: input.stage,
      isRecorder: input.isRecorder,
      role: input.role,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'auth' };
  }

  const built = buildTranslationRefInput({
    meetingId: input.meetingId,
    stage: input.stage,
    to: input.to,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  if (!input.aiEnabled) {
    const from: 'vi' | 'en' = input.meetingLanguage === 'en' ? 'en' : 'vi';
    const other = defaultTranslationTargetFor(from);
    const to = built.payload.to && built.payload.to !== from ? built.payload.to : other;
    return {
      ok: true,
      value: {
        meetingId: built.payload.meetingId.toLowerCase(),
        stage: built.payload.stage,
        enabled: false,
        reason: 'off',
        from,
        to,
        targets: to === other ? [other] : [other, to],
        estimate: null,
      },
    };
  }

  try {
    const raw = await deps.client.meetings.translation.status(built.payload);
    const parsed = sanitizeTranslationStatus(raw, built.payload.meetingId);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Triggers a private machine translation run (translation.translate RPC).
 * Skips the RPC completely when `aiEnabled === false`.
 */
export async function runMeetingTranslation(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage: TranslationStage;
    to?: TranslationTarget;
    role: OrgRole;
    isRecorder: boolean;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<TranslatedResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canTranslateStage({
      stage: input.stage,
      isRecorder: input.isRecorder,
      role: input.role,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'auth' };
  }
  if (!input.aiEnabled) return { ok: false, reason: 'translate-off' };

  const built = buildTranslationRefInput({
    meetingId: input.meetingId,
    stage: input.stage,
    to: input.to,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.translation.translate(built.payload);
    const parsed = sanitizeTranslatedResult(raw, built.payload.meetingId);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the published original segments and hash (translation.source RPC) for recorder
 * bilingual review & publishing. Works 100% with AI off.
 */
export async function loadMeetingTranslationSource(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    stage: TranslationStage;
    to?: TranslationTarget;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<TranslationSource>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildTranslationRefInput({
    meetingId: input.meetingId,
    stage: input.stage,
    to: input.to,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.translation.source(built.payload);
    const parsed = sanitizeTranslationSource(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Publishes a human-reviewed bilingual minutes version (`meetings.minutesVersion.publish`).
 * Recorder-only, works 100% with AI off.
 */
export async function publishMeetingMinutesVersion(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    language: TranslationTarget;
    hash: string;
    runId?: string | null;
    sourceSegments: readonly TranslationSourceSegment[];
    draft: Readonly<Record<string, string>>;
    role: OrgRole;
    isRecorder: boolean;
    hasPublishedMinutes: boolean;
    resultsRestricted?: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MinutesVersionPublishedResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (
    !canManageMinutesVersions({
      isRecorder: input.isRecorder,
      role: input.role,
      hasPublishedMinutes: input.hasPublishedMinutes,
      resultsRestricted: input.resultsRestricted,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'minutes-not-published' };
  }

  const built = buildMinutesVersionPublishPayload({
    meetingId: input.meetingId,
    language: input.language,
    hash: input.hash,
    runId: input.runId,
    sourceSegments: input.sourceSegments,
    draft: input.draft,
  });
  if (!built.ok) {
    if (built.reason === 'incomplete') {
      return { ok: false, reason: 'followup-version-incomplete', code: 'MINUTES_VERSION_INCOMPLETE' };
    }
    if (built.reason === 'too-large') {
      return { ok: false, reason: 'minutes-version-too-large', code: 'MINUTES_VERSION_TOO_LARGE' };
    }
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const raw = await deps.client.meetings.minutesVersion.publish(built.payload);
    const parsed = sanitizeMinutesVersionPublished(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Unpublishes a previously published bilingual minutes version (`meetings.minutesVersion.unpublish`).
 * Recorder-only, requires explicit `confirmed: true`, works 100% with AI off.
 */
export async function unpublishMeetingMinutesVersion(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    language: TranslationTarget;
    confirmed: boolean;
    role: OrgRole;
    isRecorder: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<MinutesVersionUnpublishedResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (input.confirmed !== true) return { ok: false, reason: 'invalid-input' };

  const built = buildMinutesVersionUnpublishPayload({
    meetingId: input.meetingId,
    language: input.language,
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  try {
    const raw = await deps.client.meetings.minutesVersion.unpublish(built.payload);
    const parsed = sanitizeMinutesVersionUnpublished(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads published open overdue action items for a meeting (`meetings.reminder.overdueItems`).
 * Non-viewer readers on published minutes only; works 100% with AI off.
 */
export async function loadMeetingOverdueItems(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    hasPublishedMinutes: boolean;
    resultsRestricted?: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<ReminderOverdueItems>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canViewOverdueReminderCard({
      role: input.role,
      hasPublishedMinutes: input.hasPublishedMinutes,
      resultsRestricted: input.resultsRestricted,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'minutes-not-published' };
  }
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.reminder.overdueItems({ meetingId: trimmed });
    const parsed = sanitizeOverdueItems(raw, trimmed);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Requests optional Vy wording (greeting + closing only) for an overdue reminder
 * (`meetings.reminder.words`). Skips the RPC cleanly when `aiEnabled === false`.
 */
export async function loadMeetingReminderWords(
  deps: MeetingActionDeps,
  input: {
    late: ReminderLate;
    language: ReminderLanguage;
    role: OrgRole;
    aiEnabled: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<ReminderWording>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  const built = buildReminderWordsInput({ late: input.late, language: input.language });
  if (!built.ok) return { ok: false, reason: built.reason };
  if (!input.aiEnabled) {
    return { ok: true, value: { ai: 'off', words: null } };
  }

  try {
    const raw = await deps.client.meetings.reminder.words(built.payload);
    const parsed = sanitizeReminderWording(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads factual per-speaker talk-time and speaking-style counts (`meetings.speakingStyle.get`).
 * Non-viewer readers when transcript exists; works 100% with AI off.
 */
export async function loadMeetingSpeakingStyle(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    role: OrgRole;
    hasTranscript: boolean;
    accessRevoked?: boolean;
  },
): Promise<MeetingActionOutcome<SpeakingStyle>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.accessRevoked) return { ok: false, reason: 'auth' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (
    !canViewSpeakingStyleCard({
      role: input.role,
      hasTranscript: input.hasTranscript,
      accessRevoked: input.accessRevoked,
    })
  ) {
    return { ok: false, reason: 'transcript-empty' };
  }
  const trimmed = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.speakingStyle.get({ meetingId: trimmed });
    const parsed = sanitizeSpeakingStyle(raw, trimmed);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Lists the organization's Meetings glossary (`meetings.glossary.list`).
 * Owner/admin only: fires zero RPCs for `member` and `viewer`. Works 100% with AI off.
 */
export async function loadOrgGlossaryTerms(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<GlossaryTerms>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };

  try {
    const raw = await deps.client.meetings.glossary.list({});
    const parsed = sanitizeGlossaryTerms(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Adds a term to the organization's Meetings glossary (`meetings.glossary.add`).
 * Owner/admin only; validates term client-side before sending.
 */
export async function addOrgGlossaryTerm(
  deps: MeetingActionDeps,
  input: { term: string; role: OrgRole },
): Promise<MeetingActionOutcome<GlossaryDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildGlossaryAddPayload(input.term);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.glossary.add(built.payload);
    const parsed = sanitizeGlossaryDone(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Updates an existing term in the organization's Meetings glossary (`meetings.glossary.update`).
 * Owner/admin only; validates term client-side before sending.
 */
export async function updateOrgGlossaryTerm(
  deps: MeetingActionDeps,
  input: { termId: string; term: string; role: OrgRole },
): Promise<MeetingActionOutcome<GlossaryDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildGlossaryUpdatePayload({ termId: input.termId, term: input.term });
  if (!built.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.glossary.update(built.payload);
    const parsed = sanitizeGlossaryDone(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Removes a term from the organization's Meetings glossary (`meetings.glossary.remove`).
 * Owner/admin only; requires explicit `confirmed: true`.
 */
export async function removeOrgGlossaryTerm(
  deps: MeetingActionDeps,
  input: { termId: string; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<GlossaryDone>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  if (input.confirmed !== true) return { ok: false, reason: 'invalid-input' };
  const built = buildGlossaryRemovePayload(input.termId);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.glossary.remove(built.payload);
    const parsed = sanitizeGlossaryDone(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Loads the org-wide external minutes-link switch and live links audit list
 * (`meetings.minutesLink.switch.get` + `meetings.minutesLink.orgList`).
 * Owner/admin only: fires zero RPCs for `member` and `viewer`.
 */
export async function loadOrgMinutesLinksGovernance(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<OrgMinutesLinksGovernanceState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };

  try {
    const [switchState, orgListRaw] = await Promise.all([
      deps.client.meetings.minutesLink.switch.get({}),
      deps.client.meetings.minutesLink.orgList({}),
    ]);
    if (!switchState || typeof switchState.enabled !== 'boolean') {
      return { ok: false, reason: 'refused' };
    }
    const parsed = sanitizeOrgMinutesLinks(orgListRaw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return {
      ok: true,
      value: {
        enabled: switchState.enabled,
        items: parsed.items,
      },
    };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Toggles the org-wide external minutes-link kill switch (`meetings.minutesLink.switch.set`).
 * Owner/admin only; requires explicit `confirmed: true`.
 */
export async function setOrgMinutesLinkSwitch(
  deps: MeetingActionDeps,
  input: { enabled: boolean; role: OrgRole; confirmed: boolean },
): Promise<MeetingActionOutcome<MinutesLinkSwitch>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  if (input.confirmed !== true) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.minutesLink.switch.set(
      buildMinutesLinkSwitchSetPayload(input.enabled),
    );
    if (!raw || typeof raw.enabled !== 'boolean') {
      return { ok: false, reason: 'refused' };
    }
    return { ok: true, value: { enabled: raw.enabled } };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}






export async function loadOrgSettingsGovernance(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<{ settings: MeetingSettings; consentPolicy: MeetingConsentPolicyState; minutesEsign: MeetingMinutesEsignState }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  try {
    const [settingsRaw, consentPolicyRaw, minutesEsignRaw] = await Promise.all([
      deps.client.meetings.settings.get({}),
      deps.client.meetings.consentPolicy.get({}),
      deps.client.meetings.minutesEsign.get({}),
    ]);
    const settings = sanitizeMeetingSettings(settingsRaw);
    const consentPolicy = sanitizeMeetingConsentPolicy(consentPolicyRaw);
    const minutesEsign = sanitizeMeetingMinutesEsign(minutesEsignRaw);
    if (!settings || !consentPolicy || !minutesEsign) {
      return { ok: false, reason: 'refused' };
    }
    return { ok: true, value: { settings, consentPolicy, minutesEsign } };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function loadOrgAdminTemplates(
  deps: MeetingActionDeps,
  input: { role: OrgRole },
): Promise<MeetingActionOutcome<{ templates: MinutesTemplateView[] }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  try {
    const raw = await deps.client.meetings.template.list({});
    const parsed = sanitizeOrgAdminTemplates(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function setOrgSettings(
  deps: MeetingActionDeps,
  input: { role: OrgRole; settings: MeetingSettings },
): Promise<MeetingActionOutcome<MeetingSettings>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgSettingsPayload(input.settings);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.settings.set(built.payload);
    const settings = sanitizeMeetingSettings(raw);
    if (!settings) return { ok: false, reason: 'refused' };
    return { ok: true, value: settings };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function setOrgConsentPolicy(
  deps: MeetingActionDeps,
  input: { role: OrgRole; policy: MeetingConsentPolicyValue },
): Promise<MeetingActionOutcome<MeetingConsentPolicyState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgConsentPolicyPayload(input.policy);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.consentPolicy.set(built.payload);
    const parsed = sanitizeMeetingConsentPolicy(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function setOrgMinutesEsign(
  deps: MeetingActionDeps,
  input: { role: OrgRole; enabled: boolean },
): Promise<MeetingActionOutcome<MeetingMinutesEsignState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgMinutesEsignPayload(input.enabled);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.minutesEsign.set(built.payload);
    const parsed = sanitizeMeetingMinutesEsign(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function createOrgTemplate(
  deps: MeetingActionDeps,
  input: { role: OrgRole; name: string; sections: TemplateSectionInput[] },
): Promise<MeetingActionOutcome<{ templateId: string }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgTemplateCreatePayload({ name: input.name, sections: input.sections });
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.template.create(built.payload);
    const parsed = sanitizeOrgTemplateCreated(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function updateOrgTemplate(
  deps: MeetingActionDeps,
  input: { role: OrgRole; templateId: string; name: string; sections: TemplateSectionInput[] },
): Promise<MeetingActionOutcome<{ ok: true }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgTemplateUpdatePayload({
    templateId: input.templateId,
    name: input.name,
    sections: input.sections,
  });
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.template.update(built.payload);
    const parsed = sanitizeOrgTemplateMutationDone(raw, built.payload.templateId, false);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

export async function archiveOrgTemplate(
  deps: MeetingActionDeps,
  input: { role: OrgRole; templateId: string },
): Promise<MeetingActionOutcome<{ ok: true }>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!canManageOrgMeetingsAdmin({ role: input.role })) return { ok: false, reason: 'auth' };
  const built = buildOrgTemplateArchivePayload(input.templateId);
  if (!built.ok) return { ok: false, reason: 'invalid-input' };
  try {
    const raw = await deps.client.meetings.template.archive(built.payload);
    const parsed = sanitizeOrgTemplateMutationDone(raw, built.payload.templateId, true);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

// --- Post-meeting Ecosystem Sync: CRM Deal Update, CRM Care Log, Project Task Sync (#12117) ---

/**
 * Loads CRM Deal Update eligibility and current status (`meetings.dealUpdate.status`).
 * Works 100% deterministically with AI off.
 */
export async function loadMeetingDealUpdateStatus(
  deps: MeetingActionDeps,
  input: { meetingId: string; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingDealUpdateStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.dealUpdate.status({ meetingId: input.meetingId });
    const parsed = sanitizeDealUpdateStatus(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Requests an optional Vy proposal for updating the linked CRM Deal (`meetings.dealUpdate.propose`).
 * Recorder and non-viewer only; result is tainted and requires explicit human review before confirm.
 */
export async function proposeMeetingDealUpdate(
  deps: MeetingActionDeps,
  input: { meetingId: string; isRecorder: boolean; role: OrgRole },
): Promise<MeetingActionOutcome<MeetingDealUpdateAnswer>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };

  try {
    const raw = await deps.client.meetings.dealUpdate.propose({ meetingId: input.meetingId });
    const parsed = sanitizeDealUpdateAnswer(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Commits a human-confirmed CRM Deal Update (`meetings.dealUpdate.confirm`) with stable idempotency key.
 * Enforces `reviewed` when `fromVy` is true and `orgVisibleAck` when `!orgVisible`.
 */
export async function confirmMeetingDealUpdate(
  deps: MeetingActionDeps,
  input: {
    meetingId: string;
    dealId: string;
    minutesKey: string;
    step: string;
    note: string;
    dueOn: string | null;
    orgVisible: boolean;
    orgVisibleAck: boolean;
    fromVy: boolean;
    reviewed: boolean;
    idempotencyKey: string;
    isRecorder: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingDealUpdateConfirmed>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.isRecorder) return { ok: false, reason: 'auth' };

  const built = buildDealUpdateConfirmPayload({
    meetingId: input.meetingId,
    dealId: input.dealId,
    minutesKey: input.minutesKey,
    step: input.step,
    note: input.note,
    dueOn: input.dueOn,
    orgVisible: input.orgVisible,
    orgVisibleAck: input.orgVisibleAck,
    fromVy: input.fromVy,
    reviewed: input.reviewed,
    idempotencyKey: input.idempotencyKey,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input', code: built.reason };
  }

  try {
    const raw = await deps.client.meetings.dealUpdate.confirm(built.payload);
    const parsed = sanitizeDealUpdateConfirmed(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapMeetingError(error, deps.onKernelError);
  }
}

/**
 * Logs a post-meeting CRM Care Activity (`crm.activities.create`, `kind: 'meeting'`).
 * - Enforces explicit `orgVisibleAck` when the meeting is not org-visible (attendees-only).
 * - When an explicit `partyId` and `dealId` are both provided, submits WITH `dealId` first so
 *   server-side canonical `duplicate_of` merge resolution in `lockDealForParty` preserves the deal
 *   link; retries once without `dealId` (`dealOmitted: true`) ONLY when the server rejects pre-write
 *   with `ACTIVITY_DEAL_PARTY_MISMATCH` or `DEAL_NOT_FOUND`.
 * - When no explicit `partyId` is chosen and a linked Deal is present, resolves `crm.deals.get`
 *   first (preferring a linked party in `candidatePartyIds` matching `deal.partyId`, or falling back
 *   to `deal.partyId`). Omits `dealId` on error ONLY for a definitive `DEAL_NOT_FOUND`; all
 *   transient/rate-limit/5xx/network failures abort BEFORE calling `crm.activities.create`.
 * - Flags network/5xx or malformed-response failures on `crm.activities.create` with
 *   `code: 'OUTCOME_UNKNOWN'` because the contracted endpoint does not accept an idempotency key.
 */
export async function createMeetingCrmActivity(
  deps: MeetingActionDeps,
  input: {
    partyId?: string | null;
    candidatePartyIds?: readonly string[];
    dealId?: string | null;
    channel?: CrmActivityChannel | null;
    outcome?: CrmActivityOutcome | null;
    title: string;
    summary: string;
    nextStepText: string;
    nextStepDueOn: string;
    createNextStepTask: boolean;
    occurredAt?: string | null;
    durationMin?: number | null;
    orgVisible: boolean;
    orgVisibleAck?: boolean;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<SanitizedCrmActivityCreated>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.orgVisible && !input.orgVisibleAck) {
    return { ok: false, reason: 'invalid-input', code: 'need-audience' };
  }

  const validCandidates = Array.isArray(input.candidatePartyIds)
    ? input.candidatePartyIds.filter((id): id is string => isValidUuid(id))
    : [];
  const explicitPartyId = isValidUuid(input.partyId) ? input.partyId : null;
  let resolvedPartyId: string | null = explicitPartyId;
  let effectiveDealId: string | null = isValidUuid(input.dealId) ? input.dealId : null;
  let dealOmitted = false;

  if (!explicitPartyId && effectiveDealId) {
    try {
      const deal = await deps.client.crm.deals.get({ dealId: effectiveDealId });
      const dealPartyId = deal && isValidUuid(deal.partyId) ? deal.partyId : null;
      if (dealPartyId) {
        const matchedCandidate = validCandidates.find(
          (id) => id.toLowerCase() === dealPartyId.toLowerCase(),
        );
        resolvedPartyId = matchedCandidate ?? dealPartyId;
      } else {
        resolvedPartyId = validCandidates[0] ?? null;
        effectiveDealId = null;
        dealOmitted = true;
      }
    } catch (error) {
      const { code } = readErrorCodeAndStatus(error);
      const fallbackParty = validCandidates[0] ?? null;
      if (code === 'DEAL_NOT_FOUND' && fallbackParty) {
        resolvedPartyId = fallbackParty;
        effectiveDealId = null;
        dealOmitted = true;
      } else {
        return mapOptionalModuleError(error, 'crm', ['DEAL_NOT_FOUND'], deps.onKernelError);
      }
    }
  } else if (!resolvedPartyId) {
    resolvedPartyId = validCandidates[0] ?? null;
  }

  if (!resolvedPartyId) {
    return { ok: false, reason: 'invalid-input', code: 'invalid-party' };
  }
  const confirmedPartyId: string = resolvedPartyId;

  const submitActivity = async (
    dealIdForSubmit: string | null,
    wasDealOmitted: boolean,
  ): Promise<MeetingActionOutcome<SanitizedCrmActivityCreated>> => {
    const built = buildCrmCareActivityPayload({
      partyId: confirmedPartyId,
      dealId: dealIdForSubmit,
      channel: input.channel,
      outcome: input.outcome,
      title: input.title,
      summary: input.summary,
      nextStepText: input.nextStepText,
      nextStepDueOn: input.nextStepDueOn,
      createNextStepTask: input.createNextStepTask,
      occurredAt: input.occurredAt,
      durationMin: input.durationMin,
      orgVisible: input.orgVisible,
      orgVisibleAck: input.orgVisibleAck,
    });
    if (!built.ok) {
      return { ok: false, reason: 'invalid-input', code: built.reason };
    }

    try {
      const raw = await deps.client.crm.activities.create(built.payload);
      const parsed = sanitizeCrmActivityCreated(raw);
      if (!parsed) return { ok: false, reason: 'refused', code: 'OUTCOME_UNKNOWN' };
      return {
        ok: true,
        value: wasDealOmitted ? { ...parsed, dealOmitted: true } : parsed,
      };
    } catch (error) {
      const { code } = readErrorCodeAndStatus(error);
      // Both errors are deterministic pre-write rejections in lockDealForParty; retry once without dealId.
      if (
        dealIdForSubmit !== null &&
        (code === 'ACTIVITY_DEAL_PARTY_MISMATCH' || code === 'DEAL_NOT_FOUND')
      ) {
        return submitActivity(null, true);
      }
      const mapped = mapOptionalModuleError<SanitizedCrmActivityCreated>(
        error,
        'crm',
        ['PARTY_NOT_FOUND', 'DEAL_NOT_FOUND', 'ACTIVITY_NOT_FOUND', 'ACTIVITY_DEAL_PARTY_MISMATCH'],
        deps.onKernelError,
      );
      if (!mapped.ok) {
        const { status } = readErrorCodeAndStatus(error);
        const isAmbiguousCommit =
          mapped.reason === 'offline' ||
          (mapped.reason === 'refused' && typeof status === 'number' && status >= 500);
        if (isAmbiguousCommit) {
          return { ...mapped, code: 'OUTCOME_UNKNOWN' };
        }
      }
      return mapped;
    }
  };

  return submitActivity(effectiveDealId, dealOmitted);
}

/**
 * Attaches an accepted meeting action item's task to the linked Project (`projects.addTask`).
 * Preserves domain conflict codes (`TASK_ALREADY_IN_PROJECT`, `PROJECT_ARCHIVED`) for UX feedback.
 */
export async function attachMeetingTaskToProject(
  deps: MeetingActionDeps,
  input: {
    projectId: string;
    taskId: string;
    idempotencyKey: string;
    role: OrgRole;
  },
): Promise<MeetingActionOutcome<MeetingProjectTaskAdded>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const built = buildProjectTaskAddPayload({
    projectId: input.projectId,
    taskId: input.taskId,
    idempotencyKey: input.idempotencyKey,
  });
  if (!built.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  try {
    const raw = await deps.client.projects.addTask(built.payload);
    const parsed = sanitizeProjectTaskAdded(raw);
    if (!parsed) return { ok: false, reason: 'refused' };
    return { ok: true, value: parsed };
  } catch (error) {
    return mapOptionalModuleError(
      error,
      'projects',
      ['PROJECT_NOT_FOUND', 'TASK_NOT_FOUND', 'TASK_ALREADY_IN_PROJECT', 'PROJECT_ARCHIVED'],
      deps.onKernelError,
    );
  }
}
