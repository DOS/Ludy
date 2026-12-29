// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import {
  zNoteFromMessengerThreadCall,
  zNoteFromMessengerThreadResult,
} from './projects-messenger.ts';
import {
  zMeetingBriefDraftListInput,
  zMeetingBriefDraftListOutput,
  zMeetingBriefDraftPutToNotesInput,
  zMeetingBriefDraftPutToNotesOutput,
  zMeetingBriefDraftRemovedOutput,
  zMeetingBriefDraftRemoveInput,
  zMeetingBriefDraftSaveInput,
  zMeetingBriefDraftSaveOutput,
} from './crm-meeting-facts.ts';
import {
  zMinutesLinkCreate,
  zMinutesLinkCreated,
  zMinutesLinkItems,
  zMinutesLinkList,
  zMinutesLinkRevoke,
  zMinutesLinkRevoked,
  zMinutesLinkSwitch,
  zMinutesLinkSwitchGet,
  zOrgMinutesLinkList,
  zOrgMinutesLinkListInput,
} from './meeting-minutes-link.ts';
import {
  zMeetingsAttachHrInput,
  zMeetingsAttachHrResult,
  zMeetingsDetachHrInput,
  zMeetingsDetachHrResult,
  zMeetingsHrLinksInput,
  zMeetingsHrLinksResult,
} from './hr-minutes-copy.ts';
import {
  zNoteWikiSopAuditInput,
  zNoteWikiSopAuditResult,
} from './notes-wiki-sop-audit.ts';
import { z } from 'zod';
import { zBotConfirmNotice, zBotNoticeConfirmed, zBotStatus, zBotStop, zBotStopped } from './meeting-bot.ts';
import {
  zMeetingHubJoinByLinkInput,
  zMeetingHubJoinByLinkResult,
  zMeetingHubScheduleInput,
  zMeetingHubScheduleResult,
  zMeetingHubStartInstantInput,
  zMeetingHubStartInstantResult,
} from './meeting-hub.ts';
import { zFollowupReplies, zFollowupReplyCheckAnswer, zFollowupReplyStatus } from './meeting-followup-replies.ts';
import { zSpeakingStyle, zSpeakingStyleInput } from './meeting-speaking-style.ts';
import { zNextMeetingConfirm, zNextMeetingConfirmed, zNextMeetingStatus, zNextMeetingStatusInput } from './meeting-next.ts';
import { zTranscriptExport, zTranscriptExportInput } from './meeting-transcript-export.ts';
import { zMeetingTranscriptAttach, zMeetingTranscriptFileImportCall, zMeetingTranscriptFileImported } from './meeting-transcript-file.ts';
import { zSalesInsightAnswer, zSalesInsightStatus } from './meeting-sales-insight.ts';
import { zCatchUpAnswer, zCatchUpStatus } from './meeting-catch-up.ts';
import { zChatRecapAnswer, zChatRecapInput, zChatRecapStatus } from './meeting-chat-recap.ts';
import { zShareCheckAnswer, zShareCheckStatus } from './meeting-share-check.ts';
import { zReminderOverdueItems, zReminderWordsAsk, zReminderWording } from './meeting-reminder.ts';
import { zPayPromiseCheckOutput, zPayPromiseVyAnswer } from './meeting-pay-promise.ts';
import { zNotesMinutesAnswer, zNotesMinutesApplied, zNotesMinutesApply, zNotesMinutesStatus } from './meeting-notes-minutes.ts';
import {
  zChapters,
  zChaptersCopied,
  zChaptersCopy,
  zChaptersSave,
  zChaptersSaved,
} from './meeting-chapters.ts';
import {
  zDailyReviewInput,
  zDailyReviewResult,
  zNote,
  zNoteAcceptSummary,
  zNoteAttachment,
  zNoteAttachmentDeleted,
  zNoteAttachmentRef,
  zNoteBacklinksInput,
  zNoteClip,
  zNoteCommentCreate,
  zNoteCommentCreated,
  zNoteCommentDelete,
  zNoteCommentDeleted,
  zNoteCommentItem,
  zNoteCommentListInput,
  zNoteCommentResolve,
  zNoteCommentResolved,
  zNoteCommentUpdate,
  zNoteCommentUpdated,
  zNoteCreateCall,
  zNoteEmbedsResolveInput,
  zNoteEmbedsResolveOutput,
  zNoteFromMeetingSummary,
  zNoteLinkAdd,
  zNoteLinkRemove,
  zNoteLinkTarget,
  zNoteLinkWritten,
  zNoteList,
  zNoteMeetingHandoffState,
  zNoteMeetingHandoffStateInput,
  zNoteOutgoingLinksInput,
  zNotePrivateCount,
  zNoteRecordPanelView,
  zNoteRef,
  zNoteRefreshFromMeetingSummary,
  zNoteRestoreVersion,
  zNoteSearch,
  zNoteSetSopStatus,
  zNoteSetVisibility,
  zNoteSopAckSummary,
  zNoteSopAckSummaryInput,
  zNoteSopAcknowledged,
  zNoteSopAcknowledgeInput,
  zNoteSopGovernanceItem,
  zNoteSopGovernanceListInput,
  zNoteOrganizeInput,
  zNoteOrganizeResult,
  zNoteKnowledgeQaInput,
  zNoteKnowledgeQaResult,
  zNoteSelectionTransformInput,
  zNoteSelectionTransformResult,
  zNoteSuggestTodosInput,
  zNoteSuggestTodosResult,
  zNoteSummarizeInput,
  zNoteSummarizeResult,
  zTodoPlanInput,
  zTodoPlanResult,
  zWeeklyFocusPlanInput,
  zWeeklyFocusPlanResult,
  zNoteSummary,
  zNoteInstallSopPack,
  zNoteInstallSopPackResult,
  zNoteStarterTemplatesInput,
  zNoteStarterTemplatesResult,
  zNoteTemplate,
  zNoteTemplateCreate,
  zNoteTemplateDeleted,
  zNoteTemplateRef,
  zNoteTemplateUpdate,
  zNoteTemplateWritten,
  zNoteUpdate,
  zNoteVersion,
  zNoteVyResults,
  zNoteVyStatus,
  zNoteWritten,
  zNotebookCreate,
  zNotebookDeleted,
  zNotebookRef,
  zNotebookUpdate,
  zNotebookWritten,
  zNotebooksResponse,
  zNotesExport,
  zMyWork,
  zMyWorkInput,
  zMyWorkWeekCapacityInput,
  zMyWorkWeekCapacityResult,
  zTodo,
  zTodoAcceptSuggestionsCall,
  zTodoAcceptSuggestionsResult,
  zTodoComplete,
  zTodoCompleteResult,
  zTodoCount,
  zTodoCreateCall,
  zTodoFeedCreate,
  zTodoFeedCreated,
  zNoteStandardizeSopInput,
  zNoteStandardizeSopResult,
  zNoteTranscriptProposeInput,
  zNoteTranscriptProposeResult,
  zNoteWikiAuditInput,
  zNoteWikiAuditResult,
  zTodoFeedIncludeTitlesUpdated,
  zTodoFeedRevoked,
  zTodoFeedSetIncludeTitles,
  zTodoFeedView,
  zTodoFilterCreate,
  zTodoFilterDeleted,
  zTodoFilterRef,
  zTodoFilterUpdate,
  zTodoFilterWritten,
  zTodoFiltersResponse,
  zTodoFromMeetingActionItems,
  zTodoFromMeetingActionItemsResult,
  zTodoQuickCapture,
  zTodoHandOver,
  zTodoHandedOver,
  zTodoLinkAdd,
  zTodoLinkRemove,
  zTodoLinkWritten,
  zTodoList,
  zTodoListCreate,
  zTodoListRef,
  zTodoListUpdate,
  zTodoListWritten,
  zTodoListsResponse,
  zTodoRef,
  zTodoReopen,
  zTodoReorder,
  zTodoReschedule,
  zTodoRescheduled,
  zTodoSummary,
  zTodoTimeblock,
  zTodoTimeblockBatch,
  zTodoTimeblockBatchResult,
  zTodoTimeblocked,
  zTodoUntimeblock,
  zTodoUntimeblocked,
  zTodoUpdate,
  zTodoWritten,
} from './notes.ts';
import {
  zMeetingCreateCall,
  zMeetingCreated,
  zMeetingImportDiscarded,
  zMeetingImportDiscardEmpty,
  zMeetingImportStart,
  zMeetingDeleted,
  zMeetingOwnerList,
  zMeetingLink,
  zMeetingLinkAdd,
  zProjectMeeting,
  zProjectMeetingsInput,
  zMeetingLinkRemove,
  zMeetingLinkRemoved,
  zMeetingOfTarget,
  zMeetingOwnerListInput,
  zMeetingsOfTargetInput,
  zMeetingLinkSuggested,
  zMeetingDetail,
  zMeetingListInput,
  zMeetingReaderAdd,
  zMeetingReaderRemove,
  zMeetingReaderResult,
  zMeetingRef,
  zMeetingSettings,
  zLiveNotesAsk,
  zLiveNotesDone,
  zLiveRef,
  zLiveStart,
  zLiveStarted,
  zLiveStatus,
  zLiveStatusInput,
  zLiveStopped,
  zLiveTick,
  zLiveTicked,
  zMeetingConsentPolicy,
  zMeetingConsentPolicyGet,
  zMeetingExtensionStatus,
  zMeetingLinkTargets,
  zMeetingLinkTargetsInput,
  zMeetingMinutesEsign,
  zMeetingMinutesEsignGet,
  zMeetingRecordingStopped,
  zMeetingRecordingStoppedDone,
  zMeetingRecordingNow,
  zMeetingRecordingNowInput,
  zMeetingSettingsGet,
  zMeetingSearchInput,
  zMeetingSearchResult,
  zMeetingSettingsSet,
  zMeetingListItem,
  zTranscript,
  zTranscriptCorrect,
  zTranscriptCorrected,
  zTranscriptMergeLines,
  zTranscriptMergedLines,
  zTranscriptReplaceWordCall,
  zTranscriptWordLookalikesAnswer,
  zTranscriptWordLookalikesInput,
  zTranscriptWordLookalikesStatus,
  zTranscriptWordLookalikesStatusInput,
  zTranscriptWordMatches,
  zTranscriptWordMatchesInput,
  zTranscriptWordReplaced,
  zTranscriptDraftStore,
  zTranscriptDraftStored,
  zTranscriptRedact,
  zTranscriptRedacted,
  zTranscriptRedactCandidates,
  zTranscribeRunRef,
  zTranscribeCancel,
  zTranscribeCancelled,
  zTranscribeStart,
  zTranscribeStarted,
  zTranscribeStatus,
  zTranscriptCopy,
  zActionItemAccept,
  zActionItemAccepted,
  zActionItemAcceptClean,
  zActionItemCreate,
  zActionItemCreated,
  zActionItemDeleted,
  zActionItemDismiss,
  zActionItemDismissed,
  zActionItemEdit,
  zActionItemRef,
  zActionItemSource,
  zActionItemsAccepted,
  zOpenActionItemsInput,
  zOpenActionItemsResponse,
  zMeetingResultSave,
  zMeetingTemplateSet,
  zMeetingTemplateSetDone,
  zNotes,
  zNotesPreview,
  zNotesPreviewInput,
  zMeetingContextHistory,
  zMeetingContextHistoryInput,
  zSeriesOpenItems,
  zSeriesOpenItemsInput,
  zSummaryMailSettingEmpty,
  zSummaryMailSettingSet,
  zSummaryMailSettingState,
  zSeriesSet,
  zSeriesSetResult,
  zSpeakerGuessAnswer,
  zSpeakerGuessInput,
  zSpeakerGuessStatus,
  zSpeakerGuessStatusInput,
  zSpeakerName,
  zSpeakerNamed,
  zSpeakerSuggestions,
  zSpeakerSuggestionsInput,
  zNotesAppend,
  zNotesAppended,
  zNotesSave,
  zNotesSaved,
  zMeetingResultSaved,
  zMeetingResults,
  zResultPublish,
  zResultPublished,
  zDraftReview,
  zDraftReviewed,
  zSummarized,
  zTranslated,
  zTranscriptTranslated,
  zTranscriptTranslateStopped,
  zTranscriptTranslationStatus,
  zTranscriptTranslationView,
  zTranslationRef,
  zTranslationSource,
  zTranscriptTranslationRef,
  zTranslationStatus,
  zTranslations,
  zSummaryRef,
  zSummaryStatus,
  zSummaryCopied,
  zSummaryCopy,
} from './meetings.ts';
import {
  zGlossaryAdd,
  zGlossaryDone,
  zGlossaryList,
  zGlossaryRemove,
  zGlossaryTerms,
  zGlossaryUpdate,
} from './meeting-glossary.ts';
import {
  zMinutesTemplateArchive,
  zMinutesTemplateCreate,
  zMinutesTemplateDone,
  zMinutesTemplateList,
  zMinutesTemplateUpdate,
  zMinutesTemplates,
} from './meeting-minutes-templates.ts';
import {
  zMinutesVersionPublish,
  zMinutesVersionPublished,
  zMinutesVersionUnpublish,
  zMinutesVersionUnpublished,
  zMinutesVersions,
} from './meeting-minutes-version.ts';
import { zMinutesDocx, zMinutesDocxInput } from './meeting-minutes-docx.ts';
import {
  zAskAnswer,
  zAskEmpty,
  zAskInput,
  zAskLines,
  zAskMeetingLinesInput,
  zAskStatus,
} from './meeting-ask.ts';
import { zDecisionAskAnswer, zDecisionAskInput, zDecisionRegister, zDecisionRegisterInput } from './meeting-decisions.ts';
import {
  zBriefAnswer,
  zBriefEmpty,
  zBriefFacts,
  zBriefStatus,
  zBriefTarget,
} from './meeting-brief.ts';
import { zMeetingRename, zMeetingRenamed, zTitleAnswer } from './meeting-title.ts';
import { zMeetingPlaceSet, zMeetingSetPlace } from './meeting-place.ts';
import { zCommitmentsAnswer } from './meeting-commitments.ts';
import { zTemplateSuggestion, zTemplateVyAnswer } from './meeting-template-suggest.ts';
import { zVoiceCueDraft, zVoiceCueDrafted } from './meeting-voice-cue.ts';
import { zDecisionConflictAnswer } from './meeting-decision-conflict.ts';
import { zOpenPointsAnswer } from './meeting-open-points.ts';
import { zOpenFocusAnswer, zOpenFocusAsk } from './meeting-open-focus.ts';
import { zCustomerVoiceAnswer, zCustomerVoiceStatus } from './meeting-customer-voice.ts';
import { zProjectStatusAnswer, zProjectStatusInput, zProjectStatusStatus } from './meeting-project-status.ts';
import { zProcedureAnswer, zProcedureSave, zProcedureSaved } from './meeting-procedure.ts';
import {
  zDigestAnswer,
  zDigestAsk,
  zDigestFacts,
  zDigestStatus,
} from './meeting-digest.ts';
import { zLoadWeek, zLoadWeekInput } from './meeting-load.ts';
import { zTrackerAlertGet, zTrackerAlertSet, zTrackerAlertState } from './meeting-tracker-alerts.ts';
import {
  zTrackerAdd,
  zTrackerDone,
  zTrackerHits,
  zTrackerList,
  zTrackerMeetingInput,
  zTrackerRemove,
  zTrackerTerms,
  zTrackerWeek,
  zTrackerWeekInput,
} from './meeting-trackers.ts';
import {
  zHighlightAdd,
  zHighlightAdded,
  zHighlightReel,
  zHighlightReelInput,
  zHighlightRemove,
  zHighlightRemoved,
  zHighlights,
} from './meeting-highlights.ts';
import {
  zLabelAdd,
  zLabelAdded,
  zLabelRemove,
  zLabelRemoved,
  zLabelSuggestAnswer,
  zMeetingLabels,
} from './meeting-labels.ts';
import { zMeetingsTodayFacts } from './meeting-today.ts';
import { zMorningEmpty, zMorningSet, zMorningState } from './meeting-morning.ts';
import { zWeeklyEmpty, zWeeklySet, zWeeklyState } from './meeting-weekly.ts';
import {
  zMeetingSampleDismissInput,
  zMeetingSampleDismissResult,
  zMeetingSampleStatus,
  zMeetingSampleStatusInput,
} from './meeting-sample.ts';
import { zAssigneeAnswer, zAssigneeAsk, zAssigneeStatus } from './meeting-assignee.ts';
import {
  zAdherenceAgenda,
  zAdherenceAnswer,
  zAdherenceAsk,
  zAdherenceRef,
  zAdherenceStatus,
} from './meeting-adherence.ts';
import { zCaptureDetachEvent, zCaptureDetached, zCaptureHeartbeat, zCaptureHeartbeatDone, zCaptureSuggest, zCaptureSuggestInput } from './meeting-capture.ts';
import {
  zAgendaLink,
  zAgendaLinked,
  zAgendaList,
  zAgendaListInput,
  zAgendaNext,
  zAgendaNextInput,
  zAgendaPrep,
  zAgendaPrepInput,
  zAgendaReadEventsSet,
  zAgendaSetReadEvents,
  zAgendaSuggestInput,
  zAgendaSuggestion,
} from './meeting-agenda.ts';
import {
  zMeetingHookCleared,
  zMeetingHookNone,
  zMeetingHookSet,
  zMeetingHookState,
  zMeetingHookTested,
  zMeetingHookWithSecret,
  zMeetingHooksSwitch,
} from './meeting-hook.ts';
import {
  zDealUpdateAnswer,
  zDealUpdateAsk,
  zDealUpdateConfirmCall,
  zDealUpdateConfirmed,
  zDealUpdateStatus,
} from './meeting-deal-update.ts';
import {
  zQuoteCheckAnswer,
  zQuoteCheckInput,
  zQuoteCheckStatus,
} from './meeting-quote-check.ts';
import {
  zMeetingPortalUpdateDraftWithVyInput,
  zMeetingPortalUpdateDraftWithVyResult,
  zMeetingPortalUpdateSource,
  zMeetingPortalUpdateSourceInput,
} from './meeting-portal-update.ts';
import {
  zFollowupDraft,
  zFollowupDraftAsk,
  zFollowupNoteAnswer,
  zFollowupNoteAsk,
  zFollowupNoteStatus,
  zFollowupSendCall,
  zFollowupSent,
  zFollowupWording,
  zFollowupWordingAsk,
} from './meeting-followup.ts';
import {
  zChatChannelList,
  zChatChannelRemove,
  zChatChannelRemoved,
  zChatChannelSaveCall,
  zChatChannelSaved,
  zChatEmpty,
  zChatPostCall,
  zChatPosted,
  zChatPreview,
  zChatStatus,
  zChatStatusInput,
} from './meeting-chat.ts';
import {
  zNoteShareLinkCreate,
  zNoteShareLinkCreated,
  zNoteShareLinkItem,
  zNoteShareLinkListInput,
  zNoteShareLinkRevokeInput,
  zNoteShareLinkRevoked,
} from './notes-share.ts';
import {
  zNotebookShareLinkCreate,
  zNotebookShareLinkCreated,
  zNotebookShareLinkItem,
  zNotebookShareLinkListInput,
  zNotebookShareLinkRevokeInput,
  zNotebookShareLinkRevoked,
} from './notes-wiki.ts';
import {
  zSopOnboardingMyPendingResult,
  zSopOnboardingPackAssign,
  zSopOnboardingPackAssigned,
  zSopOnboardingPackCreate,
  zSopOnboardingPackDeleted,
  zSopOnboardingPackListInput,
  zSopOnboardingPackProgress,
  zSopOnboardingPackRef,
  zSopOnboardingPackSummary,
  zSopOnboardingPackUnassign,
  zSopOnboardingPackUnassigned,
  zSopOnboardingPackUpdate,
  zSopOnboardingPackWritten,
} from './notes-onboarding-packs.ts';
import {
  zMarkdownImportCall,
  zMarkdownImportResult,
} from './notes-import.ts';

  // Members' notes (#1671, ADR-0037), when the deployment runs the notes module: private to their author or shared with
  // the org; the database's row policies decide what each caller reads. Viewers read none.
export const notesContract = {
  list: oc.input(zNoteList).output(z.array(zNoteSummary)),
  get: oc.input(zNoteRef).output(zNote),
  resolveEmbeds: oc.input(zNoteEmbedsResolveInput).output(zNoteEmbedsResolveOutput),
  backlinks: oc.input(zNoteBacklinksInput).output(z.array(zNoteSummary)),
  outgoingLinks: oc.input(zNoteOutgoingLinksInput).output(z.array(zNoteSummary)),
  search: oc.input(zNoteSearch).output(z.array(zNoteSummary)),
  panel: oc.input(zNoteLinkTarget).output(zNoteRecordPanelView),
  create: oc.input(zNoteCreateCall).output(zNoteWritten),
  clip: oc.input(zNoteClip).output(zNoteWritten),
  // Wave 37D Slice 1 (#11750): client-unpacked Notion ZIP, Markdown, and DOCX notes importer.
  importMarkdown: oc.input(zMarkdownImportCall).output(zMarkdownImportResult),
  fromMessengerThread: oc.input(zNoteFromMessengerThreadCall).output(zNoteFromMessengerThreadResult),
  fromMeetingSummary: oc.input(zNoteFromMeetingSummary).output(zNoteWritten),
  refreshFromMeetingSummary: oc.input(zNoteRefreshFromMeetingSummary).output(zNoteWritten),
  meetingHandoffState: oc.input(zNoteMeetingHandoffStateInput).output(zNoteMeetingHandoffState),
  update: oc.input(zNoteUpdate).output(zNoteWritten),
  setSopStatus: oc.input(zNoteSetSopStatus).output(zNoteWritten),
  setVisibility: oc.input(zNoteSetVisibility).output(zNoteWritten),
  pin: oc.input(zNoteRef).output(zNoteWritten),
  unpin: oc.input(zNoteRef).output(zNoteWritten),
  archive: oc.input(zNoteRef).output(zNoteWritten),
  restore: oc.input(zNoteRef).output(zNoteWritten),
  delete: oc.input(zNoteRef).output(zNoteWritten),
  linkAdd: oc.input(zNoteLinkAdd).output(zNoteLinkWritten),
  linkRemove: oc.input(zNoteLinkRemove).output(zNoteLinkWritten),
  attachments: {
    list: oc.input(zNoteRef).output(z.array(zNoteAttachment)),
    delete: oc.input(zNoteAttachmentRef).output(zNoteAttachmentDeleted),
  },
  // Public read-only share-to-web links for shared org notes (#8344, Wave 17A Slice 2).
  shareLinks: {
    list: oc.input(zNoteShareLinkListInput).output(z.array(zNoteShareLinkItem)),
    create: oc.input(zNoteShareLinkCreate).output(zNoteShareLinkCreated),
    revoke: oc.input(zNoteShareLinkRevokeInput).output(zNoteShareLinkRevoked),
  },
  // Public read-only multi-page Wiki capability links for shared org notebooks (#10619, Wave 34D Slice 1).
  wikiLinks: {
    list: oc.input(zNotebookShareLinkListInput).output(z.array(zNotebookShareLinkItem)),
    create: oc.input(zNotebookShareLinkCreate).output(zNotebookShareLinkCreated),
    revoke: oc.input(zNotebookShareLinkRevokeInput).output(zNotebookShareLinkRevoked),
  },
  // Role-based Onboarding SOP Packs with live read-receipt progress (#10619, Wave 34D Slice 1).
  onboardingPacks: {
    list: oc.input(zSopOnboardingPackListInput).output(z.array(zSopOnboardingPackSummary)),
    progress: oc.input(zSopOnboardingPackRef).output(zSopOnboardingPackProgress),
    myPending: oc.input(z.strictObject({})).output(zSopOnboardingMyPendingResult),
    create: oc.input(zSopOnboardingPackCreate).output(zSopOnboardingPackWritten),
    update: oc.input(zSopOnboardingPackUpdate).output(zSopOnboardingPackWritten),
    delete: oc.input(zSopOnboardingPackRef).output(zSopOnboardingPackDeleted),
    assign: oc.input(zSopOnboardingPackAssign).output(zSopOnboardingPackAssigned),
    unassign: oc.input(zSopOnboardingPackUnassign).output(zSopOnboardingPackUnassigned),
  },
  // Document review comments with @mentions on shared org notes (#8778, Wave 19B Slice 2).
  comments: {
    list: oc.input(zNoteCommentListInput).output(z.array(zNoteCommentItem)),
    create: oc.input(zNoteCommentCreate).output(zNoteCommentCreated),
    update: oc.input(zNoteCommentUpdate).output(zNoteCommentUpdated),
    resolve: oc.input(zNoteCommentResolve).output(zNoteCommentResolved),
    delete: oc.input(zNoteCommentDelete).output(zNoteCommentDeleted),
  },
  // SOP read-receipts and governance summary (#8778, Wave 19B Slice 2).
  sop: {
    acknowledge: oc.input(zNoteSopAcknowledgeInput).output(zNoteSopAcknowledged),
    ackSummary: oc.input(zNoteSopAckSummaryInput).output(zNoteSopAckSummary),
    governanceList: oc.input(zNoteSopGovernanceListInput).output(z.array(zNoteSopGovernanceItem)),
  },
  // Notebooks and 2-level stacks (#3559): private to their author or shared with the org.
  notebooks: {
    list: oc.input(z.strictObject({})).output(zNotebooksResponse),
    create: oc.input(zNotebookCreate).output(zNotebookWritten),
    update: oc.input(zNotebookUpdate).output(zNotebookWritten),
    delete: oc.input(zNotebookRef).output(zNotebookDeleted),
  },
  // Rolling 20-snapshot version history and custom templates (#3562, Notes v2 E3).
  versions: oc.input(zNoteRef).output(z.array(zNoteVersion)),
  restoreVersion: oc.input(zNoteRestoreVersion).output(zNoteWritten),
  // Built-in read-only SME SOP starter templates (#8533, Wave 18A Slice 2) and 1-click SME SOP Hub pack installer (#9587, Wave 26 Slice 1).
  starterTemplates: oc.input(zNoteStarterTemplatesInput).output(zNoteStarterTemplatesResult),
  installSopPack: oc.input(zNoteInstallSopPack).output(zNoteInstallSopPackResult),
  templates: {
    list: oc.input(z.strictObject({})).output(z.array(zNoteTemplate)),
    create: oc.input(zNoteTemplateCreate).output(zNoteTemplateWritten),
    update: oc.input(zNoteTemplateUpdate).output(zNoteTemplateWritten),
    delete: oc.input(zNoteTemplateRef).output(zNoteTemplateDeleted),
  },
  // How many private notes each member has, for an owner or admin before removing one; no text.
  privateCounts: oc.input(z.strictObject({})).output(z.array(zNotePrivateCount)),
  // The caller's own notes and to-dos, whole, for their download (#1678): never anyone else's.
  exportMine: oc.input(z.strictObject({})).output(zNotesExport),
  // Member-scoped Vy for Notes (N8, #1677, ADR-0049): status, interactive summary & to-do suggestion, latest private results, author summary acceptance.
  vyStatus: oc.input(z.strictObject({})).output(zNoteVyStatus),
  proposeFromTranscriptStatus: oc.input(z.strictObject({})).output(zNoteVyStatus),
  proposeFromTranscript: oc.input(zNoteTranscriptProposeInput).output(zNoteTranscriptProposeResult),
  summarize: oc.input(zNoteSummarizeInput).output(zNoteSummarizeResult),
  suggestTodos: oc.input(zNoteSuggestTodosInput).output(zNoteSuggestTodosResult),
  // Notes v2 (T4b & E5b, #3563, ADR-0049): member-scoped Vy daily focus planner and unfiled inbox organizer.
  todoPlan: oc.input(zTodoPlanInput).output(zTodoPlanResult),
  organize: oc.input(zNoteOrganizeInput).output(zNoteOrganizeResult),
  // Wave 16A Slice 2 (#7873, ADR-0049): inline selection Vy transform with deterministic AI-off fallback.
  transformSelection: oc.input(zNoteSelectionTransformInput).output(zNoteSelectionTransformResult),
  // Wave 17A Slice 3 (#8345, ADR-0037, ADR-0049): member-scoped @Vy Knowledge Base Q&A with clickable citations.
  knowledgeQa: oc.input(zNoteKnowledgeQaInput).output(zNoteKnowledgeQaResult),
  // Wave 18A Slice 3 (#8534, Epic #8531, ADR-0037, ADR-0049): member-scoped @Vy SOP Standardizer & Verified Internal Link Suggester.
  standardizeSop: oc.input(zNoteStandardizeSopInput).output(zNoteStandardizeSopResult),
  // Wave 19B Slice 5 (#8782, Epic #8774, ADR-0037, ADR-0049): member-scoped @Vy Stale & Conflicting SOP/Wiki Auditor.
  auditWiki: oc.input(zNoteWikiAuditInput).output(zNoteWikiAuditResult),
  // Wave 34D Slice 3 (Refs #10721, ADR-0037): metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter over shared ('org') pages & Onboarding SOP Packs.
  wikiSopAudit: oc.input(zNoteWikiSopAuditInput).output(zNoteWikiSopAuditResult),
  // Wave 17C Slice 3 (#8351, ADR-0037, ADR-0049): member-scoped End-of-Day Shutdown Ritual & Vy daily review.
  dailyReview: oc.input(zDailyReviewInput).output(zDailyReviewResult),
  // Wave 29A Slice 3 (#9784, Epic #9780, ADR-0037, ADR-0049): metered @Vy weekly focus planner with deterministic AI-off fallback.
  weeklyFocusPlan: oc.input(zWeeklyFocusPlanInput).output(zWeeklyFocusPlanResult),
  vyResults: oc.input(zNoteRef).output(zNoteVyResults),
  acceptSummary: oc.input(zNoteAcceptSummary).output(zNoteWritten),
  // The caller's own to-dos (#1673), which nobody else reads: not another member, an owner or an admin.
  todos: {
    list: oc.input(zTodoList).output(z.array(zTodoSummary)),
    get: oc.input(zTodoRef).output(zTodo),
    create: oc.input(zTodoCreateCall).output(zTodoWritten),
    quickCapture: oc.input(zTodoQuickCapture).output(zTodoWritten),
    acceptSuggestions: oc.input(zTodoAcceptSuggestionsCall).output(zTodoAcceptSuggestionsResult),
    fromMeetingActionItem: oc.input(zTodoFromMeetingActionItems).output(zTodoFromMeetingActionItemsResult),
    update: oc.input(zTodoUpdate).output(zTodoWritten),
    complete: oc.input(zTodoComplete).output(zTodoCompleteResult),
    reopen: oc.input(zTodoReopen).output(zTodoWritten),
    reorder: oc.input(zTodoReorder).output(zTodoWritten),
    reschedule: oc.input(zTodoReschedule).output(zTodoRescheduled),
    timeblock: oc.input(zTodoTimeblock).output(zTodoTimeblocked),
    timeblockBatch: oc.input(zTodoTimeblockBatch).output(zTodoTimeblockBatchResult),
    untimeblock: oc.input(zTodoUntimeblock).output(zTodoUntimeblocked),
    weekCapacity: oc.input(zMyWorkWeekCapacityInput).output(zMyWorkWeekCapacityResult),
    delete: oc.input(zTodoRef).output(zTodoWritten),
    restore: oc.input(zTodoRef).output(zTodoWritten),
    linkAdd: oc.input(zTodoLinkAdd).output(zTodoLinkWritten),
    linkRemove: oc.input(zTodoLinkRemove).output(zTodoLinkWritten),
    // Hands an open to-do over to a position as a team task (#1674), with the text the member confirmed.
    handOver: oc.input(zTodoHandOver).output(zTodoHandedOver),
    // My work: my open to-dos and the open tasks of the positions I hold (#1674).
    myWork: oc.input(zMyWorkInput).output(zMyWork),
    // How many to-dos each member has, for an owner or admin before removing one; no text.
    counts: oc.input(z.strictObject({})).output(z.array(zTodoCount)),
    // Personal to-do .ics / webcal:// subscription feed (#6752, ADR-0067 D-3).
    feed: {
      get: oc.input(z.strictObject({})).output(zTodoFeedView.nullable()),
      create: oc.input(zTodoFeedCreate).output(zTodoFeedCreated),
      setIncludeTitles: oc.input(zTodoFeedSetIncludeTitles).output(zTodoFeedIncludeTitlesUpdated),
      revoke: oc.input(z.strictObject({})).output(zTodoFeedRevoked),
    },
    // Personal to-do lists and inline sections (#3558).
    lists: {
      list: oc.input(z.strictObject({})).output(zTodoListsResponse),
      create: oc.input(zTodoListCreate).output(zTodoListWritten),
      update: oc.input(zTodoListUpdate).output(zTodoListWritten),
      delete: oc.input(zTodoListRef).output(zTodoListWritten),
    },
    // Author-only saved smart filters on My Work (#8350, ADR-0037).
    filters: {
      list: oc.input(z.strictObject({})).output(zTodoFiltersResponse),
      create: oc.input(zTodoFilterCreate).output(zTodoFilterWritten),
      update: oc.input(zTodoFilterUpdate).output(zTodoFilterWritten),
      delete: oc.input(zTodoFilterRef).output(zTodoFilterDeleted),
    },
  },
};

  // AI Meeting Notes (issue #2576, ADR-0047, meetings plan M2).
export const meetingsContract = {
  list: oc.input(zMeetingListInput).output(z.array(zMeetingListItem)),
  get: oc.input(zMeetingRef).output(zMeetingDetail),
  create: oc.input(zMeetingCreateCall).output(zMeetingCreated),
  // The click on "Nhập" for a recording a meeting platform finished (C1, #3173): makes the meeting with its consent record and starts the download. The app then claims the staged bytes through the media route.
  importStart: oc.input(zMeetingImportStart).output(zMeetingCreated),
  // A transcript file the recorder already has (.vtt, .srt, .txt): one command makes the meeting with its consent record and stores the parsed lines, tainted (#6177).
  importTranscriptFile: oc.input(zMeetingTranscriptFileImportCall).output(zMeetingTranscriptFileImported),
  // The app calls it after a failed import is dismissed and before its platform connection is disconnected: the empty meeting of the failed try goes (#3587).
  importDiscardEmpty: oc.input(zMeetingImportDiscardEmpty).output(zMeetingImportDiscarded),
  // The recorder picks the minutes template of their meeting (A4, #3162).
  setTemplate: oc.input(zMeetingTemplateSet).output(zMeetingTemplateSetDone),
  // The status of a meeting the calling extension token created, and nothing of its content (issue #2582).
  extensionStatus: oc.input(zMeetingRef).output(zMeetingExtensionStatus),
  // Up to 20 active readable project names and up to 20 customer names previously linked on the calling member's own meetings, for pre-tagging a recording (#8723).
  linkTargets: oc.input(zMeetingLinkTargetsInput).output(zMeetingLinkTargets),
  // The extension reports that a recording of its own token ended with no media reaching the server, so the app's recording chip lets go (#3196).
  recordingStopped: oc.input(zMeetingRecordingStopped).output(zMeetingRecordingStoppedDone),
  // Write-only timestamped quick note or bookmark append during recording from Ludy Desktop or Chrome Extension (#8827).
  notesAppend: oc.input(zNotesAppend).output(zNotesAppended),
  // The heartbeat of a running capture, from the extension and the app's recorder every 30 seconds, and its end when the person stops (ADR-0055 slice 1, #4123).
  captureHeartbeat: oc.input(zCaptureHeartbeat).output(zCaptureHeartbeatDone),
  captureSuggest: oc.input(zCaptureSuggestInput).output(zCaptureSuggest),
  captureDetachEvent: oc.input(zCaptureDetachEvent).output(zCaptureDetached),
  // The calling member's meeting the extension is recording right now, for the app's recording chip (A1, #3159).
  recordingNow: oc.input(zMeetingRecordingNowInput).output(zMeetingRecordingNow),
  // The recorder's own new title for a meeting (#3947): a pick from Vy's suggestions or a title they typed; audited, ids only.
  rename: oc.input(zMeetingRename).output(zMeetingRenamed),
  // The recorder's place for the meeting, printed on the biên bản (#5013): one line, or null to clear; the recorder only; audited, ids only.
  setPlace: oc.input(zMeetingSetPlace).output(zMeetingPlaceSet),
  delete: oc.input(zMeetingRef).output(zMeetingDeleted),
  ownerDelete: oc.input(zMeetingRef).output(zMeetingDeleted),
  // The owner's compliance list (#2703): every meeting of the org as metadata only, no title or text, a page at a time; audited per call.
  ownerList: oc.input(zMeetingOwnerListInput).output(zMeetingOwnerList),
  // Live notes of a meeting being recorded (L4a-2, #3110, ADR-0052): the recorder's own pane. `liveStatus` is the poll, `liveTick` copies a finished window
  // and starts the next one, and the pair of buttons starts and stops them. Only the recorder of a meeting that opted in at its consent step sees anything.
  liveStatus: oc.input(zLiveStatusInput).output(zLiveStatus),
  liveStart: oc.input(zLiveStart).output(zLiveStarted),
  liveTick: oc.input(zLiveTick).output(zLiveTicked),
  liveStop: oc.input(zLiveRef).output(zLiveStopped),
  // The running notes, made by the recorder's Vy from the new preview lines and the previous notes only; the answer says how it went in fixed words.
  liveNotes: oc.input(zLiveNotesAsk).output(zLiveNotesDone),
  // Meeting bot consent, status, and one-click stop and delete (ADR-0052 L4b-5, #6083).
  bot: {
    status: oc.input(zMeetingRef).output(zBotStatus),
    confirmNotice: oc.input(zBotConfirmNotice).output(zBotNoticeConfirmed),
    stop: oc.input(zBotStop).output(zBotStopped),
  },
  // Meetings Hub: schedule, start instant, and join-by-link across Meet/Zoom/Teams/Sandbox/Manual with AI Minutes auto-attach (Epic #13354, Slice 1 #13369).
  hub: {
    schedule: oc.input(zMeetingHubScheduleInput).output(zMeetingHubScheduleResult),
    startInstant: oc.input(zMeetingHubStartInstantInput).output(zMeetingHubStartInstantResult),
    joinByLink: oc.input(zMeetingHubJoinByLinkInput).output(zMeetingHubJoinByLinkResult),
  },
  // Links to parties, a deal and the calendar event (L1, #2587): the recorder sets and removes them; a page reads only the meetings its viewer reads.
  links: {
    add: oc.input(zMeetingLinkAdd).output(zMeetingLink),
    remove: oc.input(zMeetingLinkRemove).output(zMeetingLinkRemoved),
    list: oc.input(zMeetingRef).output(z.array(zMeetingLink)),
    byTarget: oc.input(zMeetingsOfTargetInput).output(z.array(zMeetingOfTarget)),
    // The meetings of a project, with the counts of its published decisions and still-open action items (#5887): only the meetings the viewer reads.
    projectCard: oc.input(zProjectMeetingsInput).output(z.array(zProjectMeeting)),
    // Vy's tainted suggestion for the recorder (L1, #2587): contacts and deals the transcript names. Nothing is linked by it.
    suggest: oc.input(zMeetingRef).output(zMeetingLinkSuggested),
  },
  // A reminder for an overdue action item (#6055): the published items of a meeting that are still open and past their due day, for the callers who read the meeting. Nothing is stored or sent;
  // the text is built on the screen by code from one item's title and due day and handed to the customer's reply box in Hộp thư.
  reminder: {
    overdueItems: oc.input(zMeetingRef).output(zReminderOverdueItems),
    // The meetings coworker words the greeting and the closing (#6055 step 2): asked outside any transaction from the language and a coarse bucket of lateness, nothing else. Every state but `used` has no
    // words and the screen keeps its fixed ones; nothing is stored or sent.
    words: oc.input(zReminderWordsAsk).output(zReminderWording),
  },
  // Promise-to-pay pause proposal (#6098): `check` runs the deterministic pass (AI-off compatible),
  // `status` checks whether Vy is available for relative phrases, and `vy` runs meetings.pay_promise once.
  payPromise: {
    check: oc.input(zMeetingRef).output(zPayPromiseCheckOutput),
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    vy: oc.input(zSummaryRef).output(zPayPromiseVyAnswer),
  },
  // The follow-up email after a meeting (L3, #2590, #4292): the recorder drafts it from the published summary (or, for the recorder alone, an unpublished draft), picks either structured
  // minutes or a personal note (optionally drafted by their own member-scoped Vy), edits it and sends it, one mail per address, checked recipients. Nothing is sent without `send`.
  followup: {
    draft: oc.input(zFollowupDraftAsk).output(zFollowupDraft),
    // Which recipients of the sent follow-up answered it (#6102): the recorder's, a verified reply and its Inbox thread, no text of the reply.
    replies: oc.input(zMeetingRef).output(zFollowupReplies),
    // Recorder-only status and Vy check for verified customer replies per action item (#6299, #6102 step 2).
    replyStatus: oc.input(zMeetingRef).output(zFollowupReplyStatus),
    replyCheck: oc.input(zMeetingRef).output(zFollowupReplyCheckAnswer),
    wording: oc.input(zFollowupWordingAsk).output(zFollowupWording),
    noteStatus: oc.input(zMeetingRef).output(zFollowupNoteStatus),
    note: oc.input(zFollowupNoteAsk).output(zFollowupNoteAnswer),
    send: oc.input(zFollowupSendCall).output(zFollowupSent),
  },
  // Vy proposing the update of the deal a meeting is linked to (#4766): the recorder of a meeting with published minutes asks their own Vy for the deal's next step and a short note, reads and
  // edits them, and confirms; nothing is written before `confirm` (R1: a task, a line of the contact's timeline, the stale-deal reminder closed).
  dealUpdate: {
    status: oc.input(zMeetingRef).output(zDealUpdateStatus),
    propose: oc.input(zDealUpdateAsk).output(zDealUpdateAnswer),
    confirm: oc.input(zDealUpdateConfirmCall).output(zDealUpdateConfirmed),
  },
  // The next meeting proposed from the published minutes (#6186): `status` is code's answer for the recorder (the days an item of the minutes gives for a meeting, the default time and length, the agenda; no model),
  // `confirm` the recorder's click that adds one block to their own calendar (R1, the existing kernel.calendar.event.add); nothing is written before it.
  next: {
    status: oc.input(zNextMeetingStatusInput).output(zNextMeetingStatus),
    confirm: oc.input(zNextMeetingConfirm).output(zNextMeetingConfirmed),
  },
  // Approved minutes posted to a Slack or Microsoft Teams channel (B4, #3168): an owner or admin pastes a webhook address (sealed, never shown again); the recorder of a meeting with a published result reads the
  // exact message (`preview`), picks a channel and presses "Gửi" (`post`, R2: queues the post, which the worker's job sends through the egress guard; no model).
  chat: {
    channels: oc.input(zChatEmpty).output(zChatChannelList),
    saveChannel: oc.input(zChatChannelSaveCall).output(zChatChannelSaved),
    removeChannel: oc.input(zChatChannelRemove).output(zChatChannelRemoved),
    preview: oc.input(zMeetingRef).output(zChatPreview),
    post: oc.input(zChatPostCall).output(zChatPosted),
    // How the recorder's newest post of the meeting to a channel stands (the dialog polls it after the click: the post is sent by the worker's job).
    status: oc.input(zChatStatusInput).output(zChatStatus),
  },
  // Minutes templates the org writes (#3578): every member reads the active ones, an owner or admin writes them (an archived one is read only, and only they see it). The meeting keeps
  // its own copy of the sections when the recorder picks one (setTemplate). MINUTES_TEMPLATE_NOT_FOUND (404), MINUTES_TEMPLATE_ARCHIVED and MINUTES_TEMPLATE_NAME_TAKEN (409), MINUTES_TEMPLATE_SECTIONS_INVALID and
  // MINUTES_TEMPLATES_MAX (422).
  template: {
    list: oc.input(zMinutesTemplateList).output(zMinutesTemplates),
    create: oc.input(zMinutesTemplateCreate).output(zMinutesTemplateDone),
    update: oc.input(zMinutesTemplateUpdate).output(zMinutesTemplateDone),
    archive: oc.input(zMinutesTemplateArchive).output(zMinutesTemplateDone),
  },
  // The org's glossary (#4043): terms Vy spells the way the org does. Owner and admin only, for the list too. GLOSSARY_TERM_TAKEN (409), GLOSSARY_TERM_NOT_FOUND (404), GLOSSARY_MAX (422).
  glossary: {
    list: oc.input(zGlossaryList).output(zGlossaryTerms),
    add: oc.input(zGlossaryAdd).output(zGlossaryDone),
    update: oc.input(zGlossaryUpdate).output(zGlossaryDone),
    remove: oc.input(zGlossaryRemove).output(zGlossaryDone),
  },
  // The org's three retention settings (#2579): anyone who reads meetings sees them, an owner or admin changes them.
  settings: {
    get: oc.input(zMeetingSettingsGet).output(zMeetingSettings),
    set: oc.input(zMeetingSettingsSet).output(zMeetingSettings),
  },
  // "Cần xác nhận trước khi ghi" (A2, #3160): standard or strict; every member reads it, an owner or admin changes it.
  consentPolicy: {
    get: oc.input(zMeetingConsentPolicyGet).output(zMeetingConsentPolicy),
    set: oc.input(zMeetingConsentPolicy).output(zMeetingConsentPolicy),
  },
  // "Ký biên bản họp" (#4703): whether minutes may be sent for eSign; off by default, every member reads it, an owner or admin changes it.
  minutesEsign: {
    get: oc.input(zMeetingMinutesEsignGet).output(zMeetingMinutesEsign),
    set: oc.input(zMeetingMinutesEsign).output(zMeetingMinutesEsign),
  },
  // The published biên bản as a Word file (#4774): built on the server from the published rows only, under the caller's own row security (the minutes page's reader rule); the file comes back in the answer.
  // MINUTES_NOT_PUBLISHED (409) when nothing is shared yet.
  minutesDocx: {
    download: oc.input(zMinutesDocxInput).output(zMinutesDocx),
  },
  // The link to the published minutes for people outside the org (#4822): the recorder makes it (the token comes back once), lists and revokes; an owner or admin switches the feature (off by default).
  minutesLink: {
    switch: {
      get: oc.input(zMinutesLinkSwitchGet).output(zMinutesLinkSwitch),
      set: oc.input(zMinutesLinkSwitch).output(zMinutesLinkSwitch),
    },
    create: oc.input(zMinutesLinkCreate).output(zMinutesLinkCreated),
    revoke: oc.input(zMinutesLinkRevoke).output(zMinutesLinkRevoked),
    list: oc.input(zMinutesLinkList).output(zMinutesLinkItems),
    orgList: oc.input(zOrgMinutesLinkListInput).output(zOrgMinutesLinkList),
  },
  // ADR-0063 (#5914): attach or detach published interview/1:1 minutes to an HR record (recorder + owner/admin, id-only markers).
  minutesHr: {
    list: oc.input(zMeetingsHrLinksInput).output(zMeetingsHrLinksResult),
    attach: oc.input(zMeetingsAttachHrInput).output(zMeetingsAttachHrResult),
    detach: oc.input(zMeetingsDetachHrInput).output(zMeetingsDetachHrResult),
  },
  // A member's own webhook for the minutes they publish (A6, #3164): the card reads `get`, `set` makes or changes it (the secret comes back once, when it is made), `rotateSecret`, `clear` and
  // `test` (a `ping` with no meeting data). The owner's `switch` (off by default) gates all of it; nothing is sent while it is off.
  hook: {
    get: oc.input(zMeetingHookNone).output(zMeetingHookState),
    set: oc.input(zMeetingHookSet).output(zMeetingHookWithSecret),
    rotateSecret: oc.input(zMeetingHookNone).output(zMeetingHookWithSecret),
    clear: oc.input(zMeetingHookNone).output(zMeetingHookCleared),
    test: oc.input(zMeetingHookNone).output(zMeetingHookTested),
    switch: oc.input(zMeetingHooksSwitch).output(zMeetingHooksSwitch),
  },
  // Search across the transcript lines the caller reads (L2, #2589): plain folded text search, no model call.
  search: oc.input(zMeetingSearchInput).output(zMeetingSearchResult),
  // Sổ quyết định (#6257): the decisions of the published minutes the caller reads, as a read with filters (list) and Vy's grounded answer across them (ask, reusing meetings.ask status).
  decisions: {
    list: oc.input(zDecisionRegisterInput).output(zDecisionRegister),
    ask: oc.input(zDecisionAskInput).output(zDecisionAskAnswer),
  },
  // How each speaker spoke (#4919): pace, filler words and the longest stretch without a pause, counted by code from the lines the caller reads. Counts and words of a fixed list only.
  speakingStyle: { get: oc.input(zSpeakingStyleInput).output(zSpeakingStyle) },
  // Ask across meetings (A3, #3161): the member's own Vy answers a question from the lines the member's own search finds, each sentence with a citation to a transcript line; nothing is stored or sent.
  // `status` is the box (may Vy be asked now, the cost of one question), `ask` is the click.
  ask: {
    status: oc.input(zAskEmpty).output(zAskStatus),
    ask: oc.input(zAskInput).output(zAskAnswer),
    // The lines a question's search finds (with `meetingId`, in that meeting only): the plain list the box shows when Vy cannot be asked. No model.
    lines: oc.input(zAskMeetingLinesInput).output(zAskLines),
  },
  // Vy's brief before a meeting (#3543): `facts` are read by code as the member (the decisions of the previous meeting of the series if they read it, the open items, the linked customer's open deals) and work with AI
  // off; `status` is the button (may Vy be used now, the cost of one brief), `write` the click that has the member's own Vy write two or three sentences from those facts. Nothing is stored or sent.
  brief: {
    facts: oc.input(zBriefTarget).output(zBriefFacts),
    status: oc.input(zBriefEmpty).output(zBriefStatus),
    write: oc.input(zBriefTarget).output(zBriefAnswer),
  },
  // Private per-member pre-meeting facts draft (#4991 PM1): readable/writable only by that member until explicitly put into meeting notes.
  briefDraft: {
    list: oc.input(zMeetingBriefDraftListInput).output(zMeetingBriefDraftListOutput),
    save: oc.input(zMeetingBriefDraftSaveInput).output(zMeetingBriefDraftSaveOutput),
    remove: oc.input(zMeetingBriefDraftRemoveInput).output(zMeetingBriefDraftRemovedOutput),
    putToNotes: oc.input(zMeetingBriefDraftPutToNotesInput).output(zMeetingBriefDraftPutToNotesOutput),
  },
  // The recorder's Vy suggesting a title from the transcript (#3947): `status` is the button (the same answer as the chapters'), `suggest` the click that has the recorder's own Vy write up to three candidates.
  // The candidates go back to the browser and are stored nowhere; the recorder's pick is `meetings.rename`.
  title: {
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    suggest: oc.input(zSummaryRef).output(zTitleAnswer),
  },
  // Spoken cues to Vy (#4807): the recorder's click finds "Vy ơi, ghi lại ..." in the transcript by code and drafts one marked action item for each, citing its line; nothing is published or made a task.
  voiceCue: {
    draft: oc.input(zVoiceCueDraft).output(zVoiceCueDrafted),
  },
  // What each speaker committed to or decided (#3954): `status` is the button (the same answer as the chapters'), `list` the click that has the recorder's own Vy list, from the transcript, each speaker's commitments
  // and decisions with the second of the line each rests on. The lines go back to the browser and are stored nowhere; nothing is published or made a task from here.
  commitments: {
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    list: oc.input(zSummaryRef).output(zCommitmentsAnswer),
  },
  // Suggesting the minutes template from the meeting itself (#4772): `suggest` is code's answer (the series, a linked deal, words in the title, the number of people; no model), `status` is the button of Vy's fallback (the
  // same answer as the chapters') and `vy` the click that has the recorder's own Vy read the transcript when code cannot tell. Nothing is stored; the recorder accepts with the existing `setTemplate`.
  templateSuggest: {
    suggest: oc.input(zSummaryRef).output(zTemplateSuggestion),
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    vy: oc.input(zSummaryRef).output(zTemplateVyAnswer),
  },
  // What a meeting left open (#4768): `status` is the button (the same answer as the chapters'), `list` the click that has the recorder's own Vy list, from the transcript, the questions asked and not answered and the
  // topics where a decision was raised and not taken, each with the second of the line it rests on. The lines go back to the browser and are stored nowhere; nothing is published or made a task from here.
  openPoints: {
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    list: oc.input(zSummaryRef).output(zOpenPointsAnswer),
  },
  // A decision of the draft that contradicts an earlier one of the same series (#6097): `status` is the button, `check` the click (or the card's own run before publishing) that has the recorder's own Vy
  // compare the draft's decisions with the published decisions of the series that the recorder reads. The answer goes to the browser and is stored nowhere; it never blocks the publish.
  decisionConflict: {
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    check: oc.input(zSummaryRef).output(zDecisionConflictAnswer),
  },
  // "Viết thành quy trình" (#5888): `status` is the button (the same answer as the chapters'), `propose` the click that has the recorder's own Vy draft, from the transcript, a title and numbered steps that each
  // cite the line they rest on (the run keeps the checked proposal in its private result and the answer names the run), and `save` the recorder's explicit second click, which names the run only: the server copies
  // the stored proposal into one PRIVATE note linked to the meeting, and refuses it when the transcript changed since.
  procedure: {
    status: oc.input(zSummaryRef).output(zSummaryStatus),
    propose: oc.input(zSummaryRef).output(zProcedureAnswer),
    save: oc.input(zProcedureSave).output(zProcedureSaved),
  },
  // Catch-up summary for a member who missed a meeting (#5130, L33): `status` returns whether Vy is available plus code-built `yourItems` (works with AI off),
  // and `write` has the member's own Vy write up to five concise lines grounded in published minutes only (never transcript/draft/notes). Returned only to the caller; counts only stored.
  catchUp: {
    status: oc.input(zMeetingRef).output(zCatchUpStatus),
    write: oc.input(zMeetingRef).output(zCatchUpAnswer),
  },
  // "Tóm tắt cho nhóm chat" (#8896): a short recap of the published decisions and action items to copy into a chat group; Ludy sends nothing. `status` is the button (the code-built list, which works with AI off,
  // and whether the caller's own Vy may be asked), `write` the click that has the caller's own Vy word it, or the shorter one; an answer that fails a code check falls back to the code-built list. Nothing is stored.
  chatRecap: {
    status: oc.input(zMeetingRef).output(zChatRecapStatus),
    write: oc.input(zChatRecapInput).output(zChatRecapAnswer),
  },
  // "Kiểm tra trước khi chia sẻ ra ngoài" (#9049): the recorder's own Vy points at the lines of the published minutes an outsider should probably not read, as numbers and fixed categories only (the model writes no text).
  // `status` is the button (recorder only, with AI on), `write` the click; nothing is stored or sent, and an answer that breaks a rule is a failure, never "nothing found".
  shareCheck: {
    status: oc.input(zMeetingRef).output(zShareCheckStatus),
    write: oc.input(zMeetingRef).output(zShareCheckAnswer),
  },
  // Draft minutes from typed notes for an unrecorded meeting (#5129, L32): only the recorder, only when zero transcript segments exist, and only returns a cited draft proposal without applying or publishing automatically.
  notesMinutes: {
    status: oc.input(zMeetingRef).output(zNotesMinutesStatus),
    write: oc.input(zMeetingRef).output(zNotesMinutesAnswer),
    // The recorder's click that puts the proposal into the draft: one transaction, written tainted (the model's text until the recorder reads it) (#5787, #5789).
    apply: oc.input(zNotesMinutesApply).output(zNotesMinutesApplied),
  },
  // Sales call insights for a meeting linked to an open deal (#4920, L26): `status` feeds the button (recorder + linked open deal + transcript), `analyze` runs the recorder's own Vy once to extract
  // customer concerns, buying signals and agreed next steps citing existing transcript line IDs, plus code-computed customer talk-time share from mapped speakers. Results stay tainted and ephemeral.
  salesInsight: {
    status: oc.input(zSummaryRef).output(zSalesInsightStatus),
    analyze: oc.input(zSummaryRef).output(zSalesInsightAnswer),
  },
  // This week's decisions and what is still open, across the meetings the member reads (#3949): `facts` are read by code as the member (published decisions and open action items of the meetings that started in the
  // last 7, 14 or 30 days) and work with AI off; `status` is the button (may Vy be used now, the cost of one recap), `recap` the click that has the member's own Vy write two or three sentences from those facts. Nothing
  // is stored or sent.
  digest: {
    facts: oc.input(zDigestAsk).output(zDigestFacts),
    status: oc.input(zBriefEmpty).output(zDigestStatus),
    recap: oc.input(zDigestAsk).output(zDigestAnswer),
  },
  // "What to do first" on the Open actions tab (#8899): `pick` is the click (the button shows with AI off too) that has the caller's own Vy pick at most five of the open rows the caller
  // reads, each with a one-line reason built from the row's own facts, or, with AI off, the budget spent or no pick holding up, the code-built top five. Nothing is stored or sent.
  openFocus: {
    pick: oc.input(zOpenFocusAsk).output(zOpenFocusAnswer),
  },
  // "Khách nói gì tháng này" (#9050): `gather` is the click (the card shows with AI off too) that has the caller's own Vy roll up what customers keep raising across the customer meetings of the last 30 days, at most six
  // themes citing the published minutes, or, with AI off, the budget spent or no theme holding up, the code-only list of tracked words per customer meeting. Nothing is stored or sent.
  customerVoice: {
    // The card's button: whether Vy may be asked now and what one roll-up is expected to cost.
    status: oc.input(zBriefEmpty).output(zCustomerVoiceStatus),
    gather: oc.input(zBriefEmpty).output(zCustomerVoiceAnswer),
  },
  // "Tiến độ dự án qua các cuộc họp" (#9051): `write` is the click (the button shows with AI off too) that has the caller's own Vy write the status of one project from the published minutes of its meetings of the last
  // 30 days: at most four points of what was decided and four of what may be at risk, each citing the minutes; what is still open is code's, and with AI off, the budget spent or no point holding up the answer is the
  // code-only timeline of decisions. Nothing is stored or sent.
  projectStatus: {
    // The card's button: whether Vy may be asked now and what one status is expected to cost.
    status: oc.input(zBriefEmpty).output(zProjectStatusStatus),
    write: oc.input(zProjectStatusInput).output(zProjectStatusAnswer),
  },
  // The week's meeting load (#4770), for an owner or an admin: per member the meetings and minutes of a week, and the recurring series that may be worth trimming, read by code from the meetings the caller reads (no
  // extra right to read, no text, no model call, nothing stored).
  load: {
    week: oc.input(zLoadWeekInput).output(zLoadWeek),
  },
  // Keyword trackers (#4818): `list` the org's tracked words for every member, `add` and `remove` for an owner or an admin, `hits` what one meeting says (counts and seconds, from the lines the caller reads)
  // and `week` the hits across the meetings the caller reads in a week. Counted by code, nothing stored, no model call.
  tracker: {
    list: oc.input(zTrackerList).output(zTrackerTerms),
    add: oc.input(zTrackerAdd).output(zTrackerDone),
    remove: oc.input(zTrackerRemove).output(zTrackerDone),
    hits: oc.input(zTrackerMeetingInput).output(zTrackerHits),
    week: oc.input(zTrackerWeekInput).output(zTrackerWeek),
    // The member's own switch for the alert when a tracked word comes up in the minutes of a new meeting (#4873): `alertGet` reads it (off by default), `alertSet` turns it on or off.
    alertGet: oc.input(zTrackerAlertGet).output(zTrackerAlertState),
    alertSet: oc.input(zTrackerAlertSet).output(zTrackerAlertState),
  },
  // Highlights on a transcript line or range (#4819, #12393): `list` the marks of a meeting the caller may read,
  // `listReel` a bounded audited multi-meeting Highlight Reel across a Customer, Deal, Project, selected meetings, or all accessible meetings,
  // and `add` / `remove` the caller's own (the recorder removes any mark of their meeting).
  highlight: {
    list: oc.input(zMeetingRef).output(zHighlights),
    listReel: oc.input(zHighlightReelInput).output(zHighlightReel),
    add: oc.input(zHighlightAdd).output(zHighlightAdded),
    remove: oc.input(zHighlightRemove).output(zHighlightRemoved),
  },
  // Labels on a meeting (#4955): `list` the labels of one meeting the caller may read, and the recorder's `add` and `remove`. The labels of the meetings on the list come with the list itself (#4966).
  // `suggestStatus` is the button of Vy's suggestions (#5010, the same answer as the title's) and `suggest` the click that has the recorder's own Vy offer up to three labels from the title and the labels the recorder already reads; the
  // answer goes back to the browser and is stored nowhere, and the recorder's pick is the existing `add`.
  label: {
    list: oc.input(zMeetingRef).output(zMeetingLabels),
    add: oc.input(zLabelAdd).output(zLabelAdded),
    remove: oc.input(zLabelRemove).output(zLabelRemoved),
    suggestStatus: oc.input(zSummaryRef).output(zSummaryStatus),
    suggest: oc.input(zSummaryRef).output(zLabelSuggestAnswer),
  },
  // The Today view (#3955): the member's own agenda for today with the facts of each event's brief, read by code as the member in one call and working with AI off. Vy's sentences stay the brief's own click.
  today: {
    facts: oc.input(zBriefEmpty).output(zMeetingsTodayFacts),
  },
  // The opt-in morning notice of the day's meetings (#3955, part B): the member's own setting (off until they turn it on, a time of day in their own zone); the worker sends one in-app notice and one mail a day with
  // the count of the day's meetings and a link, never a title.
  morning: {
    get: oc.input(zMorningEmpty).output(zMorningState),
    set: oc.input(zMorningSet).output(zMorningState),
  },
  // Per-recorder opt-in to auto-email post-meeting summaries to internal org attendees (#13619): defaults OFF for privacy.
  summaryMail: {
    get: oc.input(zSummaryMailSettingEmpty).output(zSummaryMailSettingState),
    set: oc.input(zSummaryMailSettingSet).output(zSummaryMailSettingState),
  },
  // The opt-in weekly notice of the week's meetings (#4967): the member's own setting (off until they turn it on, a Monday time in their own zone); the worker sends one in-app notice and one mail a week with the
  // counts of the "this week" card and a link to it, never a title.
  weekly: {
    get: oc.input(zWeeklyEmpty).output(zWeeklyState),
    set: oc.input(zWeeklySet).output(zWeeklyState),
  },
  // Read-only sample meeting shown on first use (#6178): per-member permanent dismissal state.
  sample: {
    status: oc.input(zMeetingSampleStatusInput).output(zMeetingSampleStatus),
    dismiss: oc.input(zMeetingSampleDismissInput).output(zMeetingSampleDismissResult),
  },
  // Who an action item belongs to, by Vy, when code found nobody (#3921, step 2): `status` is the button (may Vy be used now), `suggest` the click that has the member's own Vy pick one of the people they may give
  // the work to from the name said in the meeting, or nobody. The model sees names only; the answer is a number the route maps to a person; nothing is stored, and a person still picks the seat and makes the task.
  assignee: {
    status: oc.input(zBriefEmpty).output(zAssigneeStatus),
    suggest: oc.input(zAssigneeAsk).output(zAssigneeAnswer),
  },
  // Agenda adherence (#3959): after a meeting with a transcript the recorder may click once and have their own Vy compare the agenda (the series' open items and up to eight typed lines) with the transcript. `agenda` is the
  // list the recorder sees before clicking (with AI off too), `status` the button (may Vy be used now), `check` the click. Per agenda line: covered with the transcript lines it cites, or not heard; no score, nothing per
  // person, nothing stored.
  adherence: {
    agenda: oc.input(zAdherenceRef).output(zAdherenceAgenda),
    status: oc.input(zAdherenceRef).output(zAdherenceStatus),
    check: oc.input(zAdherenceAsk).output(zAdherenceAnswer),
  },
  // A member's own Google Calendar meetings, read to suggest "record this meeting" (B1, #3165): no model; code matches by time and a person confirms. `list` is today's meetings, `suggest` the event
  // a recording overlaps, `setReadEvents` the member's switch (the cache is deleted when it goes off), `link` the click that attaches a recorded meeting to its event.
  agenda: {
    list: oc.input(zAgendaListInput).output(zAgendaList),
    // The extension's "Sắp họp" card (B2, #3166, the `agenda` token scope): the next few events, title, time and join host only.
    next: oc.input(zAgendaNextInput).output(zAgendaNext),
    // Pre-meeting prep card (#8914, ADR-0047 point 10, `agenda` scope): up to 3 published prior decisions and 3 open action items per upcoming event in the calling member's 30-minute window.
    prep: oc.input(zAgendaPrepInput).output(zAgendaPrep),
    suggest: oc.input(zAgendaSuggestInput).output(zAgendaSuggestion),
    setReadEvents: oc.input(zAgendaSetReadEvents).output(zAgendaReadEventsSet),
    link: oc.input(zAgendaLink).output(zAgendaLinked),
  },
  // A series of meetings (#3542): `openItems` the previous meeting's items that are still open, for the "Việc còn dở từ buổi trước" block; `set` the recorder's click that says this meeting follows an earlier one; `contextHistory` (#8698) prior published decisions and open items from earlier readable meetings sharing a project, customer or deal link.
  series: {
    openItems: oc.input(zSeriesOpenItemsInput).output(zSeriesOpenItems),
    set: oc.input(zSeriesSet).output(zSeriesSetResult),
    contextHistory: oc.input(zMeetingContextHistoryInput).output(zMeetingContextHistory),
  },
  // The transcript (#2578): the recorder's draft, read, replaced by a transcription run and corrected by hand.
  transcript: {
    get: oc.input(zMeetingRef).output(zTranscript),
    // The transcript the caller reads as a plain text or SRT file (#4817): built on the server under the transcript page's reader rule; the file comes back in the answer. TRANSCRIPT_EXPORT_EMPTY (409) with no line.
    download: oc.input(zTranscriptExportInput).output(zTranscriptExport),
    draftStore: oc.input(zTranscriptDraftStore).output(zTranscriptDraftStored),
    // A transcript file (.vtt, .srt, .txt) the recorder already has, attached to a meeting that already exists and has no lines yet (#7678): the lines are the recorder's tainted draft, `source` `file`.
    attachFile: oc.input(zMeetingTranscriptAttach).output(zMeetingTranscriptFileImported),
    correct: oc.input(zTranscriptCorrect).output(zTranscriptCorrected),
    mergeLines: oc.input(zTranscriptMergeLines).output(zTranscriptMergedLines),
    wordMatches: oc.input(zTranscriptWordMatchesInput).output(zTranscriptWordMatches),
    replaceWord: oc.input(zTranscriptReplaceWordCall).output(zTranscriptWordReplaced),
    wordLookalikesStatus: oc.input(zTranscriptWordLookalikesStatusInput).output(zTranscriptWordLookalikesStatus),
    wordLookalikes: oc.input(zTranscriptWordLookalikesInput).output(zTranscriptWordLookalikesAnswer),
    // The recorder's own Vy transcribes in the background; the recorder starts it, sees its state and copies the finished result into the draft (#2578, M4b).
    start: oc.input(zTranscribeStart).output(zTranscribeStarted),
    // The recorder stops their own run (#3033), so a lost job does not hold their slot until it expires.
    cancel: oc.input(zTranscribeCancel).output(zTranscribeCancelled),
    status: oc.input(zTranscribeRunRef).output(zTranscribeStatus),
    copyResult: oc.input(zTranscriptCopy).output(zTranscriptDraftStored),
    // Code-assisted draft redaction (#4001): proposes sensitive values across draft publish surfaces and hides only confirmed selections.
    redactCandidates: oc.input(zMeetingRef).output(zTranscriptRedactCandidates),
    redact: oc.input(zTranscriptRedact).output(zTranscriptRedacted),
  },
  // The summary, the decisions and the action items (#2580): the recorder's drafts, published by one click to the meeting's readers, and the tasks made from items.
  results: {
    get: oc.input(zMeetingRef).output(zMeetingResults),
    saveSummary: oc.input(zMeetingResultSave).output(zMeetingResultSaved),
    publish: oc.input(zResultPublish).output(zResultPublished),
    copySummary: oc.input(zSummaryCopy).output(zSummaryCopied),
    review: oc.input(zDraftReview).output(zDraftReviewed),
    summaryStatus: oc.input(zSummaryRef).output(zSummaryStatus),
    summarize: oc.input(zSummaryRef).output(zSummarized),
    // "Ghi chú của tôi" (A5, #3163): the recorder's own rough notes, theirs alone; `enhance` is the recorder's Vy expanding them with the transcript (the same run family and budget
    // as the summary), `enhancePreview` the finished expansion with their own lines and Vy's told apart, copied into the draft by `copySummary`.
    notesGet: oc.input(zMeetingRef).output(zNotes),
    notesSave: oc.input(zNotesSave).output(zNotesSaved),
    // The table of contents (#3844): `chaptersGet` the recorder's draft and published chapters, or a reader's published ones; `chaptersSave` the recorder's own set, replacing their draft.
    chaptersGet: oc.input(zMeetingRef).output(zChapters),
    chaptersSave: oc.input(zChaptersSave).output(zChaptersSaved),
    // The recorder's Vy writing the chapters (#3844, the same run family and budget lines as the summary but its own meter key): `chaptersStatus` feeds the button, `chaptersRun` makes the run,
    // `chaptersCopy` copies a finished run into the recorder's draft as the model's text, not yet read.
    chaptersStatus: oc.input(zSummaryRef).output(zSummaryStatus),
    chaptersRun: oc.input(zSummaryRef).output(zSummarized),
    chaptersCopy: oc.input(zChaptersCopy).output(zChaptersCopied),
    enhance: oc.input(zSummaryRef).output(zSummarized),
    enhancePreview: oc.input(zNotesPreviewInput).output(zNotesPreview),
    // Speaker names (#3502): the recorder's Vy may suggest which attendee a speaker label is; `speakerSuggestions` is what a finished summary run suggested and still applies,
    // `nameSpeaker` is the recorder's click that gives the draft lines of one label that attendee's name. Nothing is renamed without the click.
    speakerSuggestions: oc.input(zSpeakerSuggestionsInput).output(zSpeakerSuggestions),
    nameSpeaker: oc.input(zSpeakerName).output(zSpeakerNamed),
    speakerGuessStatus: oc.input(zSpeakerGuessStatusInput).output(zSpeakerGuessStatus),
    speakerGuess: oc.input(zSpeakerGuessInput).output(zSpeakerGuessAnswer),
  },
  // The machine translation of the summary (meetings integrations E1, #3184): the member's own Vy translates what they read; the result is theirs alone, beside the original.
  // `status` is the button (enabled or why not, the target language, the expected cost), `translate` is the click, `get` the member's own translations.
  translation: {
    status: oc.input(zTranslationRef).output(zTranslationStatus),
    translate: oc.input(zTranslationRef).output(zTranslated),
    get: oc.input(zMeetingRef).output(zTranslations),
    // The original the recorder reviews a version against: the published segments and the hash that names them (what `minutesVersion.publish` is held to).
    source: oc.input(zTranslationRef).output(zTranslationSource),
    // The same for the transcript (E2, #3185): the member's own Vy translates the lines they read a few chunks at a time, in the request. `transcriptTranslate` is the click (the page asks
    // again while it is open), `transcriptStop` ends the member's own run, `transcriptStatus` is the button and the progress, and `transcriptGet` is the member's parts beside the lines.
    transcriptStatus: oc.input(zTranscriptTranslationRef).output(zTranscriptTranslationStatus),
    transcriptTranslate: oc.input(zTranscriptTranslationRef).output(zTranscriptTranslated),
    transcriptStop: oc.input(zMeetingRef).output(zTranscriptTranslateStopped),
    transcriptGet: oc.input(zTranscriptTranslationRef).output(zTranscriptTranslationView),
  },
  // The second-language version of the published minutes (#4777): the recorder's reviewed text, published beside the original by their click; every reader of the meeting reads it.
  // MINUTES_NOT_PUBLISHED and MINUTES_VERSION_STALE (409), MINUTES_VERSION_SEGMENTS_INVALID and MINUTES_VERSION_TEXT_REJECTED (422), TRANSLATION_LANGUAGE_OFF (422), FORBIDDEN (403, not the recorder).
  minutesVersion: {
    get: oc.input(zMeetingRef).output(zMinutesVersions),
    publish: oc.input(zMinutesVersionPublish).output(zMinutesVersionPublished),
    unpublish: oc.input(zMinutesVersionUnpublish).output(zMinutesVersionUnpublished),
  },
  actionItems: {
    create: oc.input(zActionItemCreate).output(zActionItemCreated),
    edit: oc.input(zActionItemEdit).output(zActionItemCreated),
    delete: oc.input(zActionItemRef).output(zActionItemDeleted),
    accept: oc.input(zActionItemAccept).output(zActionItemAccepted),
    dismiss: oc.input(zActionItemDismiss).output(zActionItemDismissed),
    acceptClean: oc.input(zActionItemAcceptClean).output(zActionItemsAccepted),
    source: oc.input(zActionItemRef).output(zActionItemSource),
    openList: oc.input(zOpenActionItemsInput).output(zOpenActionItemsResponse),
  },
  readers: {
    add: oc.input(zMeetingReaderAdd).output(zMeetingReaderResult),
    remove: oc.input(zMeetingReaderRemove).output(zMeetingReaderResult),
  },
  // Vy checking a draft quote against the published minutes of the deal's meetings before sending (#6337, Proposal 3 on #932).
  quoteCheck: {
    status: oc.input(zQuoteCheckInput).output(zQuoteCheckStatus),
    check: oc.input(zQuoteCheckInput).output(zQuoteCheckAnswer),
  },
  // Client Portal status update draft from linked published project meetings with optional Vy rewrite (#6674, Round 4 #932).
  portalUpdate: {
    source: oc.input(zMeetingPortalUpdateSourceInput).output(zMeetingPortalUpdateSource),
    draftWithVy: oc.input(zMeetingPortalUpdateDraftWithVyInput).output(zMeetingPortalUpdateDraftWithVyResult),
  },
};
