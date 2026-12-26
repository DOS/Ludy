// SPDX-License-Identifier: AGPL-3.0-only
// Ties mobile meetings constants, consent notice copy, and the meetings.create payload to @ludy/kernel-contract and @ludy/meeting-recorder (issue #5991).
import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { clearCaptureConfigCache } from '../src/screens/capture/uploader.ts';
import {
  buildHighlightAddPayload,
  buildHighlightRemovePayload,
  HIGHLIGHT_SECOND_MAX,
  HIGHLIGHTS_PER_MEMBER_MAX,
} from '../src/screens/meetings/highlights.ts';
import {
  buildGlossaryAddPayload,
  buildGlossaryRemovePayload,
  buildGlossaryUpdatePayload,
  buildMeetingReminderDraft,
  buildMinutesLinkSwitchSetPayload,
  buildReminderWordsInput,
  cleanGlossaryTermText,
  GLOSSARY_TERM_DIGITS_MAX,
  GLOSSARY_TERM_MAX,
  GLOSSARY_TERMS_MAX,
  glossaryTermProblem,
  ORG_MINUTES_LINKS_MAX,
  REMINDER_CLOSING_MAX,
  REMINDER_GREETING_MAX,
  REMINDER_ITEMS_MAX,
  REMINDER_MAX_CHARS,
  REMINDER_WORDS_AI_STATES,
  reminderLateOf,
  sanitizeGlossaryDone,
  sanitizeGlossaryTerms,
  sanitizeOrgMinutesLinks,
  sanitizeOverdueItems,
  sanitizeReminderWording,
  sanitizeSpeakingStyle,
  SPEAKING_STYLE_SPEAKERS_MAX,
  SPEAKING_STYLE_TOP,
} from '../src/screens/meetings/slice3y-model.ts';
import {
  ACTION_ITEM_TEXT_MAX,
  ACTION_ITEM_TITLE_MAX,
  AGENDA_LIST_MAX,
  AGENDA_PREP_ACTIONS_MAX,
  AGENDA_PREP_DECISIONS_MAX,
  AGENDA_PREP_LINE_MAX,
  AGENDA_PREP_MAX_ITEMS,
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  BRIEF_BILLS_MAX,
  BRIEF_CONTRACTS_MAX,
  BRIEF_DEALS_MAX,
  BRIEF_DECISIONS_MAX,
  BRIEF_INVOICES_MAX,
  BRIEF_ITEMS_MAX,
  BRIEF_LINES_MAX,
  BRIEF_OBLIGATIONS_MAX,
  BRIEF_PAYABLE_CURRENCIES_MAX,
  BRIEF_SENTENCE_CHARS_MAX,
  BRIEF_SENTENCES_MAX,
  BRIEF_SIGN_OBLIGATION_ITEMS_MAX,
  BRIEF_STATES,
  buildActionItemCreatePayload,
  buildActionItemEditPayload,
  buildAgendaSetReadEventsPayload,
  buildChatRecapWriteInput,
  buildFollowupDraftInput,
  buildFollowupNoteInput,
  buildFollowupSendPayload,
  buildFollowupWordingInput,
  buildLoadWeekInput,
  buildMeetingBriefLines,
  buildMeetingBriefTargetInput,
  buildMeetingSetPlacePayload,
  buildMinutesShareUrl,
  buildMinutesVersionPublishPayload,
  buildMinutesVersionUnpublishPayload,
  buildMorningSetPayload,
  buildNextMeetingConfirmPayload,
  buildRecordPrefillFromAgendaEvent,
  buildOpenActionsInput,
  buildOpenFocusAskInput,
  buildRedactionPayload,
  buildSaveSummaryPayload,
  buildSeriesSetPayload,
  buildTrackerAddInput,
  buildTrackerAlertSetInput,
  buildTranslationRefInput,
  buildVoiceCueDraftInput,
  CATCH_UP_LINE_MAX,
  CATCH_UP_LINE_MIN,
  CATCH_UP_LINES_MAX,
  CATCH_UP_YOUR_ITEMS_MAX,
  MEETING_PLACE_MAX,
  sanitizeCatchUpAnswer,
  sanitizeCatchUpStatus,
  sanitizeMeetingPlaceSet,
  sanitizeMinutesVersionPublished,
  sanitizeMinutesVersions,
  sanitizeMinutesVersionUnpublished,
  sanitizeTranslatedResult,
  sanitizeTranslations,
  sanitizeTranslationSource,
  sanitizeTranslationStatus,
  sanitizeVoiceCueDrafted,
  TRANSLATION_CODES,
  TRANSLATION_FLAGGED_TARGETS,
  TRANSLATION_SEGMENT_TEXT_MAX,
  TRANSLATION_SEGMENTS_MAX,
  TRANSLATION_STAGES,
  TRANSLATION_STATES,
  TRANSLATION_TARGETS,
  VOICE_CUES_MAX,
  buildTrackerHitsInput,
  buildTrackerRemoveInput,
  buildTrackerWeekInput,
  buildTranscriptCorrectPayload,
  buildTranscriptReplaceWordPayload,
  buildTranscriptSearchInput,
  buildTranscriptWordLookalikesInput,
  buildTranscriptWordMatchesInput,
  buildWeeklySetPayload,
  CHAT_RECAP_DECISIONS_MAX,
  CHAT_RECAP_ITEMS_MAX,
  CHAT_RECAP_LINE_MAX,
  CHAT_RECAP_LINES_MAX,
  CHAT_RECAP_SHORT_LINES_MAX,
  cleanMeetingTitleText,
  cleanSpeakerDisplayName,
  DIGEST_DAYS,
  DIGEST_DECISIONS_MAX,
  DIGEST_ITEMS_MAX,
  DIGEST_LINES_MAX,
  DIGEST_MEETINGS_MAX,
  digestFactsKeyOf,
  digestPageFactsKey,
  FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY,
  FOLLOWUP_CLOSING_MAX,
  FOLLOWUP_GREETING_MAX,
  FOLLOWUP_HINT_MAX,
  FOLLOWUP_LEAD_MAX,
  FOLLOWUP_NOTE_MAX,
  FOLLOWUP_RECIPIENTS_MAX,
  FOLLOWUP_REPLIES_MAX,
  FOLLOWUP_REPLY_ITEMS_MAX,
  FOLLOWUP_REPLY_MESSAGE_CHARS_MAX,
  FOLLOWUP_REPLY_MESSAGES_MAX,
  FOLLOWUP_REPLY_QUOTE_CHARS_MAX,
  FOLLOWUP_SENDS_PER_MEETING_PER_DAY,
  FOLLOWUP_STAGES,
  FOLLOWUP_STYLES,
  FOLLOWUP_SUBJECT_MAX,
  foldSpeakerName,
  groupedMoneyAmount,
  hasDisallowedTranscriptWordChars,
  ITEMS_PER_MEETING_MAX,
  LOAD_ITEMS_PILING,
  LOAD_SERIES_MAX,
  LOAD_SERIES_MIN_MEETINGS,
  LOAD_SERIES_WEEKS,
  LOAD_SIGNALS,
  LOAD_WEEKS_BACK_MAX,
  meetingBriefPageFactsKey,
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_PAGE_MAX,
  MEETING_TITLE_MAX as MODEL_MEETING_TITLE_MAX,
  MINUTES_LINK_DAYS,
  MINUTES_LINK_STATES,
  MINUTES_LINKS_MAX,
  MINUTES_PAGE_PATH,
  MINUTES_TOKEN_PATTERN,
  MORNING_CONTENT_MODES,
  MORNING_DEFAULT_MINUTE,
  NEXT_MEETING_AGENDA_MAX,
  NEXT_MEETING_CANDIDATES_MAX,
  NEXT_MEETING_FREE_DAYS_MAX,
  NEXT_MEETING_LENGTH_MAX,
  NEXT_MEETING_LENGTH_MIN,
  NEXT_MEETING_STEP,
  normalizeFollowupEmail,
  OPEN_ACTION_OWNER_SCOPES,
  OPEN_ACTIONS_OFFSET_MAX,
  OPEN_ACTIONS_SEARCH_MAX,
  OPEN_ACTIONS_WORDS_MAX,
  OPEN_FOCUS_PICKS_MAX,
  OPEN_FOCUS_ROWS_MAX,
  OPEN_FOCUS_WHY,
  REDACTION_CANDIDATES_MAX,
  REDACTION_KINDS,
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  REDACTION_SURFACES,
  REDACTION_TASK_LINKS_MAX,
  redactionCandidateKey,
  RESULT_DECISION_MAX,
  RESULT_DECISIONS_MAX,
  RESULT_SUMMARY_MAX,
  sanitizeAgendaReadEventsSet,
  sanitizeCalendarConnections,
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
  sanitizeMeetingsTodayFacts,
  sanitizeMeetingTrackerAlertState,
  sanitizeMeetingTrackerDone,
  sanitizeMeetingTrackerHits,
  sanitizeMeetingTrackerTerms,
  sanitizeMeetingTrackerWeek,
  sanitizeMorningNoticeState,
  sanitizeNextMeetingConfirmed,
  sanitizeNextMeetingStatus,
  sanitizeWeeklyNoticeState,
  SECTION_TEXT_MAX,
  SECTIONS_MAX,
  SERIES_ITEMS_MAX,
  SERIES_PICKER_LIST_LIMIT,
  SUMMARY_TEMPLATE_SECTIONS,
  TRACKER_SECONDS_MAX,
  TRACKER_TERM_DIGITS_MAX,
  TRACKER_TERM_MAX_LENGTH,
  TRACKER_TERMS_MAX,
  TRACKER_WEEK_LISTED_MAX,
  TRACKER_WEEK_MEETINGS_MAX,
  TRACKER_WEEKS_BACK_MAX,
  TRANSCRIPT_LOOKALIKES_MAX,
  TRANSCRIPT_REPLACE_MAX,
  TRANSCRIPT_SPEAKER_MAX,
  TRANSCRIPT_TEXT_MAX,
  TRANSCRIPT_WORD_MAX,
  validateMeetingAskQuestion,
  validateMeetingRenameTitle,
  validateSpeakerRenameInput,
  vnDateOfInstant,
  WEEKLY_DEFAULT_MINUTE,
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX,
} from '../src/screens/meetings/model.ts';
import {
  ACCEPTED_MEETING_AUDIO_MIME_TYPES,
  CONSENT_NOTICE_VERSION,
  DIRECT_MEETING_UPLOAD_MAX_BYTES,
  LIVE_CONSENT_METHODS,
  MAX_MEETING_AUDIO_BYTES,
  MEETING_SUMMARY_TEMPLATES,
  MEETING_TITLE_MAX,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  RECORDING_NOTICE_TEXT,
  WRITTEN_CONSENT_METHODS,
} from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import {
  createMeetingRecordingController,
  uploadMeetingRecordingToServer,
} from '../src/screens/meetings/recording-uploader.ts';
import { SERVER, jsonResponse, memoryStore, nodeCrypto, scriptedFetch } from './helpers.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface ContractExports {
  AGENDA_LIST_MAX: number;
  AGENDA_NEXT_MAX: number;
  AGENDA_PREP_ACTIONS_MAX: number;
  AGENDA_PREP_DECISIONS_MAX: number;
  AGENDA_PREP_LINE_MAX: number;
  ASK_QUESTION_MAX: number;
  ASK_QUESTION_MIN: number;
  BRIEF_BILLS_MAX: number;
  BRIEF_CONTRACTS_MAX: number;
  BRIEF_DEALS_MAX: number;
  BRIEF_DECISIONS_MAX: number;
  BRIEF_INVOICES_MAX: number;
  BRIEF_ITEMS_MAX: number;
  BRIEF_LINES_MAX: number;
  BRIEF_OBLIGATIONS_MAX: number;
  BRIEF_PAYABLE_CURRENCIES_MAX: number;
  BRIEF_SENTENCE_CHARS_MAX: number;
  BRIEF_SENTENCES_MAX: number;
  BRIEF_SIGN_OBLIGATION_ITEMS_MAX: number;
  BRIEF_STATES: readonly string[];
  briefLines: (facts: unknown) => Array<{ n: number; kind: string; text: string; source: { type: string; id: string } }>;
  CHAT_RECAP_DECISIONS_MAX: number;
  CHAT_RECAP_ITEMS_MAX: number;
  CHAT_RECAP_LINE_MAX: number;
  CHAT_RECAP_LINES_MAX: number;
  CHAT_RECAP_SHORT_LINES_MAX: number;
  cleanSpeakerName: (raw: string | null | undefined) => string;
  cleanTemplateText: (raw: string) => string;
  CONSENT_NOTICE_VERSION: string;
  DIGEST_DAYS: readonly number[];
  DIGEST_DECISIONS_MAX: number;
  DIGEST_ITEMS_MAX: number;
  DIGEST_LINES_MAX: number;
  DIGEST_MEETINGS_MAX: number;
  digestLines: (facts: unknown) => Array<{ date: string; meeting: string; text: string }>;
  DIRECT_UPLOAD_MAX_BYTES: number;
  factsKeyOf: (texts: readonly string[]) => string;
  FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY: number;
  FOLLOWUP_CLOSING_MAX: number;
  FOLLOWUP_GREETING_MAX: number;
  FOLLOWUP_HINT_MAX: number;
  FOLLOWUP_LEAD_MAX: number;
  FOLLOWUP_NOTE_MAX: number;
  FOLLOWUP_RECIPIENTS_MAX: number;
  FOLLOWUP_REPLIES_MAX: number;
  FOLLOWUP_REPLY_ITEMS_MAX: number;
  FOLLOWUP_REPLY_MESSAGE_CHARS_MAX: number;
  FOLLOWUP_REPLY_MESSAGES_MAX: number;
  FOLLOWUP_REPLY_QUOTE_CHARS_MAX: number;
  FOLLOWUP_SENDS_PER_MEETING_PER_DAY: number;
  FOLLOWUP_STAGES: readonly string[];
  FOLLOWUP_STYLES: readonly string[];
  FOLLOWUP_SUBJECT_MAX: number;
  followupAddress: (value: string) => string | null;
  GLOSSARY_TERM_DIGITS_MAX: number;
  GLOSSARY_TERM_MAX: number;
  groupedAmount: (amount: string) => string;
  hasDisallowedTranscriptWordChars: (word: string) => boolean;
  HIGHLIGHT_SECOND_MAX: number;
  HIGHLIGHTS_PER_MEMBER_MAX: number;
  IMPORT_CONSENT_NOTICE_VERSIONS: readonly string[];
  ITEM_TEXT_MAX: number;
  ITEM_TITLE_MAX: number;
  ITEMS_PER_MEETING_MAX: number;
  KNOWN_CONSENT_NOTICE_VERSIONS: readonly string[];
  LIVE_CONSENT_METHODS: readonly string[];
  LOAD_ITEMS_PILING: number;
  LOAD_SERIES_MAX: number;
  LOAD_SERIES_MIN_MEETINGS: number;
  LOAD_SERIES_WEEKS: number;
  LOAD_SIGNALS: readonly string[];
  LOAD_WEEKS_BACK_MAX: number;
  MAX_MEETING_AUDIO_BYTES: number;
  MEETING_AUDIO_TYPES: readonly string[];
  MEETING_SEARCH_HITS_MAX: number;
  MEETING_SEARCH_PAGE_MAX: number;
  MEETING_SEARCH_QUERY_MAX: number;
  MEETING_SUMMARY_TEMPLATES: readonly string[];
  MEETING_TITLE_MAX: number;
  MINUTES_LINK_DAYS: number;
  MINUTES_LINK_STATES: readonly string[];
  MINUTES_LINKS_MAX: number;
  MINUTES_PAGE_PATH: string;
  MINUTES_TOKEN_PATTERN: RegExp;
  MORNING_CONTENT_MODES: readonly string[];
  MORNING_DEFAULT_MINUTE: number;
  NEXT_MEETING_AGENDA_MAX: number;
  NEXT_MEETING_CANDIDATES_MAX: number;
  NEXT_MEETING_FREE_DAYS_MAX: number;
  NEXT_MEETING_LENGTH_MAX: number;
  NEXT_MEETING_LENGTH_MIN: number;
  NEXT_MEETING_STEP: number;
  NOTES_APPEND_TEXT_MAX: number;
  NOTES_BODY_MAX: number;
  OPEN_ACTION_OWNER_SCOPES: readonly string[];
  OPEN_ACTIONS_OFFSET_MAX: number;
  OPEN_ACTIONS_WORDS_MAX: number;
  OPEN_FOCUS_PICKS_MAX: number;
  OPEN_FOCUS_ROWS_MAX: number;
  OPEN_FOCUS_WHY: readonly string[];
  plainSpeakerName: (text: string) => string;
  REDACTION_CANDIDATES_MAX: number;
  REDACTION_KINDS: readonly string[];
  REDACTION_MARK_BY_KIND: Record<string, string>;
  REDACTION_SELECTIONS_MAX: number;
  REDACTION_SURFACES: readonly string[];
  REDACTION_TASK_LINKS_MAX: number;
  RESULT_DECISION_MAX: number;
  RESULT_DECISIONS_MAX: number;
  RESULT_SUMMARY_MAX: number;
  SECTION_TEXT_MAX: number;
  SECTIONS_MAX: number;
  SERIES_ITEMS_MAX: number;
  SUMMARY_TEMPLATE_SECTIONS: Record<string, ReadonlyArray<{ key: string; title: string; hint: string }>>;
  TRACKER_SECONDS_MAX: number;
  TRACKER_TERMS_MAX: number;
  TRACKER_WEEK_LISTED_MAX: number;
  TRACKER_WEEK_MEETINGS_MAX: number;
  TRACKER_WEEKS_BACK_MAX: number;
  TRANSCRIPT_LOOKALIKES_MAX: number;
  TRANSCRIPT_REPLACE_MAX: number;
  TRANSCRIPT_SPEAKER_MAX: number;
  TRANSCRIPT_TEXT_MAX: number;
  TRANSCRIPT_WORD_MAX: number;
  vnDateOf: (iso: string) => string;
  WEEKLY_DEFAULT_MINUTE: number;
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX: number;
  WRITTEN_CONSENT_METHODS: readonly string[];
  zActionItemAccept: ContractSchema;
  zActionItemAcceptClean: ContractSchema;
  zActionItemCreate: ContractSchema;
  zActionItemDismiss: ContractSchema;
  zActionItemEdit: ContractSchema;
  zActionItemRef: ContractSchema;
  zAgendaLink: ContractSchema;
  zAgendaList: ContractSchema;
  zAgendaListInput: ContractSchema;
  zAgendaPrep: ContractSchema;
  zAgendaReadEventsSet: ContractSchema;
  zAgendaSetReadEvents: ContractSchema;
  zAskInput: ContractSchema;
  zAskMeetingLinesInput: ContractSchema;
  zBriefAnswer: ContractSchema;
  zBriefEmpty: ContractSchema;
  zBriefFacts: ContractSchema;
  zBriefStatus: ContractSchema;
  zBriefTarget: ContractSchema;
  zCalendarConnectionView: ContractSchema;
  zChatRecapAnswer: ContractSchema;
  zChatRecapInput: ContractSchema;
  zChatRecapStatus: ContractSchema;
  zDigestAnswer: ContractSchema;
  zDigestAsk: ContractSchema;
  zDigestFacts: ContractSchema;
  zDigestStatus: ContractSchema;
  zDraftReview: ContractSchema;
  zFollowupDraft: ContractSchema;
  zFollowupDraftAsk: ContractSchema;
  zFollowupNoteAnswer: ContractSchema;
  zFollowupNoteAsk: ContractSchema;
  zFollowupNoteStatus: ContractSchema;
  zFollowupReplies: ContractSchema;
  zFollowupReplyCheckAnswer: ContractSchema;
  zFollowupReplyStatus: ContractSchema;
  zFollowupSendCall: ContractSchema;
  zFollowupSent: ContractSchema;
  zFollowupWording: ContractSchema;
  zFollowupWordingAsk: ContractSchema;
  zHighlightAdd: ContractSchema;
  zHighlightRemove: ContractSchema;
  zHighlights: ContractSchema;
  zLoadWeek: ContractSchema;
  zLoadWeekInput: ContractSchema;
  zMeetingCreate: ContractSchema;
  zMeetingCreateCall: ContractSchema;
  zMeetingListInput: ContractSchema;
  zMeetingRef: ContractSchema;
  zMeetingRename: ContractSchema;
  zMeetingResultSave: ContractSchema;
  zMeetingSearchInput: ContractSchema;
  zMeetingsTodayFacts: ContractSchema;
  zMinutesLinkCreate: ContractSchema;
  zMinutesLinkCreated: ContractSchema;
  zMinutesLinkList: ContractSchema;
  zMinutesLinkRevoke: ContractSchema;
  zMinutesLinkSwitchGet: ContractSchema;
  zMorningEmpty: ContractSchema;
  zMorningSet: ContractSchema;
  zMorningState: ContractSchema;
  zNextMeetingConfirm: ContractSchema;
  zNextMeetingConfirmed: ContractSchema;
  zNextMeetingStatus: ContractSchema;
  zNextMeetingStatusInput: ContractSchema;
  zNotesAppend: ContractSchema;
  zOpenActionItemsInput: ContractSchema;
  zOpenFocusAnswer: ContractSchema;
  zOpenFocusAsk: ContractSchema;
  zResultPublish: ContractSchema;
  zSeriesOpenItems: ContractSchema;
  zSeriesOpenItemsInput: ContractSchema;
  zSeriesSet: ContractSchema;
  zSeriesSetResult: ContractSchema;
  zSpeakerName: ContractSchema;
  zSpeakerSuggestionsInput: ContractSchema;
  zSummarized: ContractSchema;
  zSummaryCopy: ContractSchema;
  zSummaryRef: ContractSchema;
  zSummaryStatus: ContractSchema;
  zTrackerAdd: ContractSchema;
  zTrackerAlertGet: ContractSchema;
  zTrackerAlertSet: ContractSchema;
  zTrackerAlertState: ContractSchema;
  zTrackerDone: ContractSchema;
  zTrackerHits: ContractSchema;
  zTrackerList: ContractSchema;
  zTrackerMeetingInput: ContractSchema;
  zTrackerRemove: ContractSchema;
  zTrackerTerms: ContractSchema;
  zTrackerWeek: ContractSchema;
  zTrackerWeekInput: ContractSchema;
  zTranscriptCorrect: ContractSchema;
  zTranscriptCorrected: ContractSchema;
  zTranscriptRedact: ContractSchema;
  zTranscriptRedactCandidates: ContractSchema;
  zTranscriptRedacted: ContractSchema;
  zTranscriptReplaceWordCall: ContractSchema;
  zTranscriptWordLookalikesAnswer: ContractSchema;
  zTranscriptWordLookalikesInput: ContractSchema;
  zTranscriptWordLookalikesStatus: ContractSchema;
  zTranscriptWordLookalikesStatusInput: ContractSchema;
  zTranscriptWordMatches: ContractSchema;
  zTranscriptWordMatchesInput: ContractSchema;
  zTranscriptWordReplaced: ContractSchema;
  zWeeklyEmpty: ContractSchema;
  zWeeklySet: ContractSchema;
  zWeeklyState: ContractSchema;
  MEETING_PLACE_MAX: number;
  VOICE_CUES_MAX: number;
  CATCH_UP_LINES_MAX: number;
  CATCH_UP_LINE_MIN: number;
  CATCH_UP_LINE_MAX: number;
  CATCH_UP_YOUR_ITEMS_MAX: number;
  TRANSLATION_STAGES: readonly string[];
  TRANSLATION_TARGETS: readonly string[];
  TRANSLATION_FLAGGED_TARGETS: readonly string[];
  TRANSLATION_STATES: readonly string[];
  TRANSLATION_CODES: readonly string[];
  TRANSLATION_SEGMENTS_MAX: number;
  TRANSLATION_SEGMENT_TEXT_MAX: number;
  zMeetingSetPlace: ContractSchema;
  zMeetingPlaceSet: ContractSchema;
  zVoiceCueDraft: ContractSchema;
  zVoiceCueDrafted: ContractSchema;
  zCatchUpStatus: ContractSchema;
  zCatchUpAnswer: ContractSchema;
  zTranslationRef: ContractSchema;
  zTranslationStatus: ContractSchema;
  zTranslated: ContractSchema;
  zTranslations: ContractSchema;
  zTranslationSource: ContractSchema;
  zMinutesVersions: ContractSchema;
  zMinutesVersionPublish: ContractSchema;
  zMinutesVersionPublished: ContractSchema;
  zMinutesVersionUnpublish: ContractSchema;
  zMinutesVersionUnpublished: ContractSchema;
}

interface RecorderExports {
  RECORDING_NOTICE: {
    version: string;
    text: {
      vi: string;
      en: string;
    };
  };
}

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

// @ludy/mobile declares only @ludy/client in package.json (enforced by depcruise, tsc, and tests-only scope for #5991),
// so resolve the public "." entry from each package.json and import it by file URL in Vitest.
async function loadContract(): Promise<ContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as ContractExports;
}

async function loadRecorder(): Promise<RecorderExports> {
  const url = resolvePackageEntry('packages/meeting-recorder');
  return (await import(/* @vite-ignore */ url)) as RecorderExports;
}

const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};

const MEETING_ID = '00000000-0000-4000-8000-000000000701';
const FILE_ID = '00000000-0000-4000-8000-000000000801';
const POSITION_ID = '00000000-0000-4000-8000-000000000901';
const AUDIO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

function fakeBlobPort(files: Record<string, Uint8Array>): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = files[uri];
      if (!data) throw new Error('missing');
      return data;
    },
  };
}

function makeQueuedItem(overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: 'rec-contract-1',
    idempotencyKey: '22222222-2222-4222-8222-222222222222',
    createKey: null,
    title: 'Hop giao ban tuan',
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: CONSENT_NOTICE_VERSION,
    consentConfirmed: true,
    filename: 'meeting-1.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: AUDIO_BYTES.byteLength,
    lengthSeconds: 65,
    uri: 'file:///var/mobile/meeting-1.m4a',
    status: 'queued',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    serverMeetingId: null,
    serverFileId: null,
    createdAt: 1_764_700_000_000,
    updatedAt: 1_764_700_000_000,
    ...overrides,
  };
}

afterEach(() => {
  clearCaptureConfigCache();
});

describe('mobile meetings constants and notice sync with contract', () => {
  it('matches CONSENT_NOTICE_VERSION and RECORDING_NOTICE text in vi and en', async () => {
    const [contract, recorder] = await Promise.all([loadContract(), loadRecorder()]);

    expect(CONSENT_NOTICE_VERSION).toBe(contract.CONSENT_NOTICE_VERSION);
    expect(CONSENT_NOTICE_VERSION).toBe(recorder.RECORDING_NOTICE.version);
    expect(contract.KNOWN_CONSENT_NOTICE_VERSIONS).toContain(CONSENT_NOTICE_VERSION);
    expect(contract.IMPORT_CONSENT_NOTICE_VERSIONS).not.toContain(CONSENT_NOTICE_VERSION);

    expect(RECORDING_NOTICE_TEXT.vi).toBe(recorder.RECORDING_NOTICE.text.vi);
    expect(RECORDING_NOTICE_TEXT.en).toBe(recorder.RECORDING_NOTICE.text.en);
  });

  it('matches audio byte limits, title and search limits on the called schemas, consent methods, and audio MIME set', async () => {
    const contract = await loadContract();

    expect(MAX_MEETING_AUDIO_BYTES).toBe(contract.MAX_MEETING_AUDIO_BYTES);
    expect(DIRECT_MEETING_UPLOAD_MAX_BYTES).toBe(contract.DIRECT_UPLOAD_MAX_BYTES);
    expect(MEETING_TITLE_MAX).toBe(contract.MEETING_TITLE_MAX);
    expect(ACTION_ITEM_TITLE_MAX).toBe(contract.ITEM_TITLE_MAX);
    expect(NOTES_BODY_MAX).toBe(contract.NOTES_BODY_MAX);
    expect(NOTES_APPEND_TEXT_MAX).toBe(contract.NOTES_APPEND_TEXT_MAX);

    expect(
      contract.zNotesAppend.safeParse({
        meetingId: MEETING_ID,
        elapsedSeconds: 42,
      }).success,
    ).toBe(true);
    expect(
      contract.zNotesAppend.safeParse({
        meetingId: MEETING_ID,
        elapsedSeconds: 42,
        text: 'x'.repeat(NOTES_APPEND_TEXT_MAX),
      }).success,
    ).toBe(true);
    expect(
      contract.zNotesAppend.safeParse({
        meetingId: MEETING_ID,
        elapsedSeconds: 42,
        text: 'x'.repeat(NOTES_APPEND_TEXT_MAX + 1),
      }).success,
    ).toBe(false);
    expect(
      contract.zActionItemAcceptClean.safeParse({
        meetingId: MEETING_ID,
        confirmed: true,
      }).success,
    ).toBe(true);

    expect(
      contract.zMeetingCreate.safeParse({
        title: 'x'.repeat(MEETING_TITLE_MAX),
        consentMethod: 'told_at_start',
      }).success,
    ).toBe(true);
    expect(
      contract.zMeetingCreate.safeParse({
        title: 'x'.repeat(MEETING_TITLE_MAX + 1),
        consentMethod: 'told_at_start',
      }).success,
    ).toBe(false);

    expect(contract.zMeetingListInput.safeParse({ search: 'x'.repeat(MEETING_SEARCH_MAX) }).success).toBe(true);
    expect(contract.zMeetingListInput.safeParse({ search: 'x'.repeat(MEETING_SEARCH_MAX + 1) }).success).toBe(false);

    expect(
      contract.zActionItemAccept.safeParse({
        itemId: FILE_ID,
        confirmed: true,
        title: 'x'.repeat(ACTION_ITEM_TITLE_MAX),
        due: null,
        positionId: POSITION_ID,
      }).success,
    ).toBe(true);
    expect(
      contract.zActionItemAccept.safeParse({
        itemId: FILE_ID,
        confirmed: true,
        title: 'x'.repeat(ACTION_ITEM_TITLE_MAX + 1),
        due: null,
        positionId: POSITION_ID,
      }).success,
    ).toBe(false);

    expect([...LIVE_CONSENT_METHODS].sort()).toEqual([...contract.LIVE_CONSENT_METHODS].sort());
    expect([...WRITTEN_CONSENT_METHODS].sort()).toEqual([...contract.WRITTEN_CONSENT_METHODS].sort());
    expect([...ACCEPTED_MEETING_AUDIO_MIME_TYPES].sort()).toEqual([...contract.MEETING_AUDIO_TYPES].sort());
    expect([...MEETING_SUMMARY_TEMPLATES]).toEqual([...contract.MEETING_SUMMARY_TEMPLATES]);

    expect(AGENDA_PREP_MAX_ITEMS).toBe(contract.AGENDA_NEXT_MAX);
    expect(AGENDA_PREP_DECISIONS_MAX).toBe(contract.AGENDA_PREP_DECISIONS_MAX);
    expect(AGENDA_PREP_ACTIONS_MAX).toBe(contract.AGENDA_PREP_ACTIONS_MAX);
    expect(AGENDA_PREP_LINE_MAX).toBe(contract.AGENDA_PREP_LINE_MAX);
    expect(OPEN_ACTIONS_OFFSET_MAX).toBe(contract.OPEN_ACTIONS_OFFSET_MAX);

    expect(
      contract.zAgendaPrep.safeParse({
        enabled: true,
        items: [
          {
            agendaId: POSITION_ID,
            previousMeetingId: MEETING_ID,
            previousMeetingTitle: 'Hop giao ban tuan',
            previousMeetingDate: '2026-12-01T08:00:00.000Z',
            decisions: ['Chot gia'],
            openActions: [{ title: 'Gui bao gia', dueDate: '2026-12-05' }],
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      contract.zOpenActionItemsInput.safeParse({
        ownerScope: 'mine',
        limit: 30,
        offset: 0,
      }).success,
    ).toBe(true);

    expect(
      contract.zActionItemDismiss.safeParse({
        itemId: FILE_ID,
        confirmed: true,
      }).success,
    ).toBe(true);

    expect(MEETING_SEARCH_MAX).toBe(contract.MEETING_SEARCH_QUERY_MAX);
    expect(MEETING_SEARCH_HITS_MAX).toBe(contract.MEETING_SEARCH_HITS_MAX);
    expect(MEETING_SEARCH_PAGE_MAX).toBe(contract.MEETING_SEARCH_PAGE_MAX);
    expect(MINUTES_PAGE_PATH).toBe(contract.MINUTES_PAGE_PATH);
    expect(MINUTES_LINK_DAYS).toBe(contract.MINUTES_LINK_DAYS);
    expect(MINUTES_LINKS_MAX).toBe(contract.MINUTES_LINKS_MAX);
    expect([...MINUTES_LINK_STATES]).toEqual([...contract.MINUTES_LINK_STATES]);
    expect(MINUTES_TOKEN_PATTERN.source).toBe(contract.MINUTES_TOKEN_PATTERN.source);

    const searchPayload = buildTranscriptSearchInput({ q: '  chiết khấu ', limit: 20, offset: 0 });
    expect(searchPayload).not.toBeNull();
    expect(contract.zMeetingSearchInput.safeParse(searchPayload).success).toBe(true);
    expect(contract.zMeetingSearchInput.safeParse({ q: 'a' }).success).toBe(false);

    expect(contract.zMinutesLinkSwitchGet.safeParse({}).success).toBe(true);
    expect(contract.zMinutesLinkList.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(contract.zMinutesLinkCreate.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(
      contract.zMinutesLinkRevoke.safeParse({ meetingId: MEETING_ID, linkId: FILE_ID }).success,
    ).toBe(true);

    const token = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
    const createdSample = {
      linkId: FILE_ID,
      token,
      expiresAt: '2027-01-09T08:00:00.000Z',
      path: `${MINUTES_PAGE_PATH}#${token}`,
    };
    expect(contract.zMinutesLinkCreated.safeParse(createdSample).success).toBe(true);
    expect(buildMinutesShareUrl(SERVER, { path: createdSample.path, token: createdSample.token })).toBe(
      `${SERVER}${MINUTES_PAGE_PATH}#${token}`,
    );

    expect(RESULT_SUMMARY_MAX).toBe(contract.RESULT_SUMMARY_MAX);
    expect(RESULT_DECISION_MAX).toBe(contract.RESULT_DECISION_MAX);
    expect(RESULT_DECISIONS_MAX).toBe(contract.RESULT_DECISIONS_MAX);
    expect(SECTION_TEXT_MAX).toBe(contract.SECTION_TEXT_MAX);
    expect(SECTIONS_MAX).toBe(contract.SECTIONS_MAX);
    expect(SUMMARY_TEMPLATE_SECTIONS).toEqual(contract.SUMMARY_TEMPLATE_SECTIONS);

    const generalSave = buildSaveSummaryPayload({
      meetingId: MEETING_ID,
      template: 'general',
      summaryText: '  Tóm tắt ngắn gọn  ',
      sectionValues: {},
      decisions: ['  Chốt ngân sách  ', '   '],
      basedOn: '2026-12-10T08:00:00.000Z',
    });
    expect(generalSave.ok).toBe(true);
    if (generalSave.ok) {
      expect(contract.zMeetingResultSave.safeParse(generalSave.payload).success).toBe(true);
    }

    const briefingSave = buildSaveSummaryPayload({
      meetingId: MEETING_ID,
      template: 'briefing',
      summaryText: '',
      sectionValues: { progress: 'Xong giai đoạn 1', issues: '' },
      decisions: ['Duyệt kế hoạch tuần tới'],
      basedOn: null,
    });
    expect(briefingSave.ok).toBe(true);
    if (briefingSave.ok) {
      expect(contract.zMeetingResultSave.safeParse(briefingSave.payload).success).toBe(true);
    }

    expect(contract.zSummaryRef.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(
      contract.zSummaryStatus.safeParse({
        meetingId: MEETING_ID,
        enabled: false,
        reason: 'budget',
      }).success,
    ).toBe(true);
    expect(
      contract.zSummarized.safeParse({
        meetingId: MEETING_ID,
        runId: FILE_ID,
        state: 'ready',
        errorCode: null,
      }).success,
    ).toBe(true);
    expect(contract.zSummaryCopy.safeParse({ meetingId: MEETING_ID, runId: FILE_ID }).success).toBe(true);
    expect(
      contract.zDraftReview.safeParse({
        meetingId: MEETING_ID,
        confirmed: true,
        ids: [FILE_ID],
        transcript: 'abc123',
      }).success,
    ).toBe(true);
    expect(contract.zResultPublish.safeParse({ meetingId: MEETING_ID, confirmed: true }).success).toBe(true);
  });
});

describe('mobile meetings.create request body matches contract schema', () => {
  it('validates uploadMeetingRecordingToServer payload without createKey against zMeetingCreate and zMeetingCreateCall', async () => {
    clearCaptureConfigCache();
    const contract = await loadContract();
    let capturedBody: Record<string, unknown> | null = null;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const outcome = await uploadMeetingRecordingToServer(
      {
        createClient: () =>
          ({
            meetings: {
              create: async (input: Record<string, unknown>) => {
                capturedBody = input;
                return { meetingId: MEETING_ID };
              },
            },
          }) as unknown as LudyClient,
        fetchFn,
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
      },
      {
        scope: SCOPE,
        item: makeQueuedItem({ createKey: null, lengthSeconds: null }),
        memoryBytes: null,
      },
    );

    expect(outcome).toEqual({ ok: true, meetingId: MEETING_ID, fileId: FILE_ID });
    expect(capturedBody).not.toBeNull();
    const body = capturedBody as unknown as Record<string, unknown>;
    expect('idempotencyKey' in body).toBe(false);
    expect('lengthSeconds' in body).toBe(false);
    expect(body).toEqual({
      title: 'Hop giao ban tuan',
      language: 'vi',
      visibility: 'attendees',
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'general',
      consentMethod: 'told_at_start',
      consentNoticeVersion: CONSENT_NOTICE_VERSION,
    });
    expect(contract.zMeetingCreate.safeParse(body).success).toBe(true);
    expect(contract.zMeetingCreateCall.safeParse(body).success).toBe(true);
  });

  it('validates uploadMeetingRecordingToServer payload with createKey against zMeetingCreateCall and zMeetingCreate', async () => {
    clearCaptureConfigCache();
    const contract = await loadContract();
    const createKey = '33333333-3333-4333-8333-333333333333';
    let capturedBody: Record<string, unknown> | null = null;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const outcome = await uploadMeetingRecordingToServer(
      {
        createClient: () =>
          ({
            meetings: {
              create: async (input: Record<string, unknown>) => {
                capturedBody = input;
                return { meetingId: MEETING_ID };
              },
            },
          }) as unknown as LudyClient,
        fetchFn,
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
      },
      {
        scope: SCOPE,
        item: makeQueuedItem({
          createKey,
          language: 'en',
          visibility: 'org',
          consentMethod: 'in_writing',
          lengthSeconds: 90,
        }),
        memoryBytes: null,
      },
    );

    expect(outcome).toEqual({ ok: true, meetingId: MEETING_ID, fileId: FILE_ID });
    expect(capturedBody).not.toBeNull();
    const body = capturedBody as unknown as Record<string, unknown>;
    expect(body).toEqual({
      idempotencyKey: createKey,
      title: 'Hop giao ban tuan',
      language: 'en',
      visibility: 'org',
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'general',
      consentMethod: 'in_writing',
      consentNoticeVersion: CONSENT_NOTICE_VERSION,
      lengthSeconds: 90,
    });
    expect(contract.zMeetingCreateCall.safeParse(body).success).toBe(true);

    // zMeetingCreate is the strict command input schema without runtime idempotencyKey.
    const { idempotencyKey, ...commandBody } = body;
    expect(idempotencyKey).toBe(createKey);
    expect(contract.zMeetingCreate.safeParse(commandBody).success).toBe(true);
  });

  it('validates the full enqueue and drain flow payload against zMeetingCreateCall', async () => {
    clearCaptureConfigCache();
    const contract = await loadContract();
    const store = createMeetingRecordingQueueStore(memoryStore());
    let capturedBody: Record<string, unknown> | null = null;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async (input: Record<string, unknown>) => {
              capturedBody = input;
              return { meetingId: MEETING_ID };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const enqueued = await controller.enqueue(
      SCOPE,
      {
        title: '  Hop tong ket quy 4  ',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'in_call_chat',
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/meeting-1.m4a',
          filename: 'meeting-1.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 65_000,
        },
      },
      { autoDrain: false },
    );
    expect(enqueued.ok).toBe(true);

    const drained = await controller.drain(SCOPE);
    expect(drained.uploadedCount).toBe(1);
    expect(capturedBody).not.toBeNull();
    const body = capturedBody as unknown as Record<string, unknown>;
    expect(body).toMatchObject({
      title: 'Hop tong ket quy 4',
      language: 'vi',
      visibility: 'attendees',
      keepVideo: false,
      liveNotes: false,
      summaryTemplate: 'general',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: contract.CONSENT_NOTICE_VERSION,
      lengthSeconds: 65,
    });
    expect(contract.zMeetingCreateCall.safeParse(body).success).toBe(true);

    const { idempotencyKey, ...commandBody } = body;
    expect(typeof idempotencyKey).toBe('string');
    expect(contract.zMeetingCreate.safeParse(commandBody).success).toBe(true);
  });

  it('validates uploadMeetingRecordingToServer payload with projectId, partyId, and pendingNotes against contract schemas', async () => {
    clearCaptureConfigCache();
    const contract = await loadContract();
    const projectId = '44444444-4444-4444-8444-444444444444';
    const partyId = '55555555-5555-4555-8555-555555555555';
    let capturedCreate: Record<string, unknown> | null = null;
    const capturedNotes: Record<string, unknown>[] = [];

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const outcome = await uploadMeetingRecordingToServer(
      {
        createClient: () =>
          ({
            meetings: {
              create: async (input: Record<string, unknown>) => {
                capturedCreate = input;
                return { meetingId: MEETING_ID };
              },
              notesAppend: async (input: Record<string, unknown>) => {
                capturedNotes.push(input);
                return { meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-01T08:05:00.000Z' };
              },
            },
          }) as unknown as LudyClient,
        fetchFn,
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
      },
      {
        scope: SCOPE,
        item: makeQueuedItem({
          projectId,
          partyId,
          pendingNotes: [{ elapsedSeconds: 15 }, { elapsedSeconds: 90, text: 'Chốt giá' }],
        }),
        memoryBytes: null,
      },
    );

    expect(outcome).toEqual({ ok: true, meetingId: MEETING_ID, fileId: FILE_ID });
    expect(contract.zMeetingCreateCall.safeParse(capturedCreate).success).toBe(true);
    expect(capturedCreate).toMatchObject({ projectId, partyId });
    expect(capturedNotes).toHaveLength(2);
    for (const notePayload of capturedNotes) {
      expect(contract.zNotesAppend.safeParse(notePayload).success).toBe(true);
    }
  });

  it('validates uploadMeetingRecordingToServer payload for non-default Vietnamese summary templates', async () => {
    clearCaptureConfigCache();
    const contract = await loadContract();

    for (const template of ['briefing', 'customer', 'supplier', 'one_on_one'] as const) {
      const captured: { create: Record<string, unknown> | null } = { create: null };
      const { fn: fetchFn } = scriptedFetch({
        [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
        [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
      });

      const outcome = await uploadMeetingRecordingToServer(
        {
          createClient: () =>
            ({
              meetings: {
                create: async (input: Record<string, unknown>) => {
                  captured.create = input;
                  return { meetingId: MEETING_ID };
                },
              },
            }) as unknown as LudyClient,
          fetchFn,
          getAccessToken: async () => 'token-valid',
          blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
          now: () => 1_764_700_000_000,
        },
        {
          scope: SCOPE,
          item: makeQueuedItem({ summaryTemplate: template }),
          memoryBytes: null,
        },
      );

      expect(outcome).toEqual({ ok: true, meetingId: MEETING_ID, fileId: FILE_ID });
      expect(captured.create).not.toBeNull();
      const body = captured.create;
      if (!body) throw new Error('expected meetings.create payload');
      expect(body).toMatchObject({ summaryTemplate: template });
      expect(contract.zMeetingCreateCall.safeParse(body).success).toBe(true);
      const { idempotencyKey, ...cmd } = body;
      expect(idempotencyKey).toBeUndefined();
      expect(contract.zMeetingCreate.safeParse(cmd).success).toBe(true);
    }
  });

  it('keeps Ask Vy and Speaker Rename validation, cleaning, and payload schemas synchronized with @ludy/kernel-contract (Slice 3h)', async () => {
    const contract = await loadContract();
    const RUN_ID = '00000000-0000-4000-8000-000000000601';

    expect(ASK_QUESTION_MIN).toBe(contract.ASK_QUESTION_MIN);
    expect(ASK_QUESTION_MAX).toBe(contract.ASK_QUESTION_MAX);
    expect(TRANSCRIPT_SPEAKER_MAX).toBe(contract.TRANSCRIPT_SPEAKER_MAX);

    const validQuestion = validateMeetingAskQuestion('  Khách hàng chốt giá bao nhiêu?  ');
    expect(validQuestion.ok).toBe(true);
    if (!validQuestion.ok) return;
    expect(
      contract.zAskInput.safeParse({ meetingId: MEETING_ID, question: validQuestion.question }).success,
    ).toBe(true);
    expect(
      contract.zAskMeetingLinesInput.safeParse({ meetingId: MEETING_ID, question: validQuestion.question }).success,
    ).toBe(true);
    expect(contract.zAskInput.safeParse({ meetingId: MEETING_ID, question: 'ngắn' }).success).toBe(false);

    expect(contract.zSpeakerSuggestionsInput.safeParse({ meetingId: MEETING_ID, runId: RUN_ID }).success).toBe(true);

    const speakerSamples = [
      '  Trần   Thị  Lan  ',
      'Anh\u200b Minh\u202e (Khách)',
      '   \u0000\u200b   ',
      'Nguyễn Văn Đạt',
      '😀'.repeat(80),
      '😀'.repeat(81),
    ];
    for (const sample of speakerSamples) {
      expect(cleanSpeakerDisplayName(sample)).toBe(contract.cleanSpeakerName(sample));
      expect(foldSpeakerName(sample)).toBe(contract.plainSpeakerName(sample));
    }

    const validatedSpeaker = validateSpeakerRenameInput({
      oldLabel: 'Người nói 1',
      rawName: '  Anh\u200b  Minh (Khách) ',
      existingLabels: ['Người nói 1', 'Trần Thị Lan'],
    });
    expect(validatedSpeaker).toEqual({
      ok: true,
      newName: 'Anh Minh (Khách)',
      requiresMergeConfirm: false,
    });
    if (!validatedSpeaker.ok) return;

    expect(
      contract.zSpeakerName.safeParse({
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: validatedSpeaker.newName,
      }).success,
    ).toBe(true);
    expect(
      contract.zSpeakerName.safeParse({
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: 'Trần Thị Lan',
        confirmMerge: true,
      }).success,
    ).toBe(true);
  });

  it('keeps manual action-item create/edit/delete and meeting title rename synced with @ludy/kernel-contract (Slice 3i)', async () => {
    const contract = await loadContract();
    const ITEM_ID = '00000000-0000-4000-8000-000000000b01';
    const ATTENDEE_ID = '00000000-0000-4000-8000-000000000c01';

    expect(ACTION_ITEM_TITLE_MAX).toBe(contract.ITEM_TITLE_MAX);
    expect(ACTION_ITEM_TEXT_MAX).toBe(contract.ITEM_TEXT_MAX);
    expect(ITEMS_PER_MEETING_MAX).toBe(contract.ITEMS_PER_MEETING_MAX);
    expect(MODEL_MEETING_TITLE_MAX).toBe(contract.MEETING_TITLE_MAX);
    expect(MEETING_TITLE_MAX).toBe(contract.MEETING_TITLE_MAX);

    const titleSamples = [
      '  Họp   tuần   nhóm bán hàng ',
      'Báo\u200b giá\u202e Q4  ',
      '   \u0000\u200b   ',
      'H\ud800ọp đồng bộ',
      'Cuộc họp dài '.repeat(25),
    ];
    for (const sample of titleSamples) {
      expect(cleanMeetingTitleText(sample)).toBe(contract.cleanTemplateText(sample));
    }

    const validRename = validateMeetingRenameTitle('  Họp\u200b  tổng kết   Q4  ', 'Họp tuần');
    expect(validRename).toEqual({
      ok: true,
      title: 'Họp tổng kết Q4',
      unchanged: false,
    });
    if (validRename.ok) {
      expect(
        contract.zMeetingRename.safeParse({
          meetingId: MEETING_ID,
          title: validRename.title,
        }).success,
      ).toBe(true);
    }
    expect(contract.zMeetingRename.safeParse({ meetingId: MEETING_ID, title: '' }).success).toBe(false);
    expect(
      contract.zMeetingRename.safeParse({
        meetingId: MEETING_ID,
        title: 'A'.repeat(contract.MEETING_TITLE_MAX + 1),
      }).success,
    ).toBe(false);

    const fullCreate = buildActionItemCreatePayload({
      meetingId: MEETING_ID,
      title: '  Gửi hợp đồng cho khách  ',
      who: '  Chị Lan  ',
      whoUserId: ATTENDEE_ID,
      when: '  Thứ Sáu  ',
      whenDate: ' 2026-12-18 ',
    });
    expect(fullCreate.ok).toBe(true);
    if (fullCreate.ok) {
      expect(contract.zActionItemCreate.safeParse(fullCreate.payload).success).toBe(true);
    }

    const minimalCreate = buildActionItemCreatePayload({
      meetingId: MEETING_ID,
      title: 'Gọi lại khách hàng',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: '',
    });
    expect(minimalCreate.ok).toBe(true);
    if (minimalCreate.ok) {
      expect(contract.zActionItemCreate.safeParse(minimalCreate.payload).success).toBe(true);
    }

    const partialEdit = buildActionItemEditPayload({
      itemId: ITEM_ID,
      baseline: {
        title: 'Gửi hợp đồng cũ',
        who: 'Lan',
        whoUserId: ATTENDEE_ID,
        when: 'Thứ Năm',
        whenDate: '2026-12-17',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
      draft: {
        title: '  Gửi hợp đồng bản mới  ',
        who: 'Lan',
        whoUserId: ATTENDEE_ID,
        when: '',
        whenDate: '',
      },
    });
    expect(partialEdit.ok).toBe(true);
    if (partialEdit.ok) {
      expect(partialEdit.payload).toEqual({
        itemId: ITEM_ID,
        title: 'Gửi hợp đồng bản mới',
        when: '',
        whenDate: null,
        basedOn: '2026-12-16T08:00:00.000Z',
      });
      expect(partialEdit.payload).not.toHaveProperty('whoUserId');
      expect(contract.zActionItemEdit.safeParse(partialEdit.payload).success).toBe(true);
    }

    expect(contract.zActionItemRef.safeParse({ itemId: ITEM_ID }).success).toBe(true);
  });

  it('keeps upcoming calendar agenda list, agenda link, and record prefill synced with @ludy/kernel-contract (Slice 3j)', async () => {
    const contract = await loadContract();
    const AGENDA_ID = '00000000-0000-4000-8000-000000000d01';

    expect(AGENDA_LIST_MAX).toBe(contract.AGENDA_LIST_MAX);
    expect(contract.zAgendaListInput.safeParse({ range: 'upcoming' }).success).toBe(true);
    expect(
      contract.zAgendaList.safeParse({
        enabled: true,
        events: [
          {
            id: AGENDA_ID,
            title: 'Họp giao ban tuần',
            startsAt: '2026-12-18T09:00:00+07:00',
            endsAt: '2026-12-18T10:00:00+07:00',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/abc-defg-hij',
            invitees: 4,
            meetingId: null,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      contract.zAgendaLink.safeParse({
        agendaId: AGENDA_ID,
        meetingId: MEETING_ID,
      }).success,
    ).toBe(true);

    const longPrefill = buildRecordPrefillFromAgendaEvent({
      id: AGENDA_ID.toUpperCase(),
      title: `  ${'A'.repeat(230)}  `,
    });
    expect(longPrefill.agendaId).toBe(AGENDA_ID);
    expect(longPrefill.title.length).toBe(MEETING_TITLE_MAX);
    expect(
      contract.zMeetingCreate.safeParse({
        title: longPrefill.title,
        consentMethod: 'told_at_start',
      }).success,
    ).toBe(true);
  });

  it('keeps highlight constants and payloads synced with @ludy/kernel-contract (Slice 3o)', async () => {
    const contract = await loadContract();
    const HIGHLIGHT_ID = '00000000-0000-4000-8000-000000000e01';

    expect(HIGHLIGHTS_PER_MEMBER_MAX).toBe(contract.HIGHLIGHTS_PER_MEMBER_MAX);
    expect(HIGHLIGHT_SECOND_MAX).toBe(contract.HIGHLIGHT_SECOND_MAX);

    const addBuilt = buildHighlightAddPayload({
      meetingId: MEETING_ID,
      startSeconds: 15,
      endSeconds: 45,
    });
    expect(addBuilt.ok).toBe(true);
    if (addBuilt.ok) {
      expect(contract.zHighlightAdd.safeParse(addBuilt.payload).success).toBe(true);
    }

    const removeBuilt = buildHighlightRemovePayload({
      meetingId: MEETING_ID,
      highlightId: HIGHLIGHT_ID,
    });
    expect(removeBuilt.ok).toBe(true);
    if (removeBuilt.ok) {
      expect(contract.zHighlightRemove.safeParse(removeBuilt.payload).success).toBe(true);
    }

    expect(
      contract.zHighlights.safeParse({
        meetingId: MEETING_ID,
        highlights: [
          {
            id: HIGHLIGHT_ID,
            startSeconds: 15,
            endSeconds: 45,
            mine: true,
            markedBy: null,
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('keeps draft transcript correction and PII redaction constants and payloads synced with @ludy/kernel-contract (Slice 3p)', async () => {
    const contract = await loadContract();
    const SEGMENT_ID = '00000000-0000-4000-8000-000000000f01';

    expect(TRANSCRIPT_TEXT_MAX).toBe(contract.TRANSCRIPT_TEXT_MAX);
    expect(TRANSCRIPT_SPEAKER_MAX).toBe(contract.TRANSCRIPT_SPEAKER_MAX);
    expect([...REDACTION_KINDS]).toEqual([...contract.REDACTION_KINDS]);
    expect(REDACTION_MARK_BY_KIND).toEqual(contract.REDACTION_MARK_BY_KIND);
    expect([...REDACTION_SURFACES].sort()).toEqual([...contract.REDACTION_SURFACES].sort());
    expect(REDACTION_CANDIDATES_MAX).toBe(contract.REDACTION_CANDIDATES_MAX);
    expect(REDACTION_SELECTIONS_MAX).toBe(contract.REDACTION_SELECTIONS_MAX);
    expect(REDACTION_TASK_LINKS_MAX).toBe(contract.REDACTION_TASK_LINKS_MAX);

    const correctedPayload = buildTranscriptCorrectPayload({
      segmentId: SEGMENT_ID,
      originalText: 'Cũ',
      originalSpeakerLabel: 'Người nói 1',
      rawText: 'Mới',
      rawSpeakerLabel: 'Anh Nam',
    });
    expect(correctedPayload.ok).toBe(true);
    if (correctedPayload.ok) {
      expect(contract.zTranscriptCorrect.safeParse(correctedPayload.payload).success).toBe(true);
    }
    expect(
      contract.zTranscriptCorrected.safeParse({ segmentId: SEGMENT_ID, corrected: true }).success,
    ).toBe(true);

    const candidate = {
      surface: 'transcript_segment.text' as const,
      targetId: SEGMENT_ID,
      decisionIndex: null,
      kind: 'phone' as const,
      startPos: 1,
      endPos: 11,
      matchText: '0901234567',
      mark: REDACTION_MARK_BY_KIND.phone,
      version: '2026-12-17T10:00:00.000000Z',
      startSeconds: 12,
    };
    expect(
      contract.zTranscriptRedactCandidates.safeParse({
        meetingId: MEETING_ID,
        titleEditable: true,
        candidates: [candidate],
        truncated: false,
      }).success,
    ).toBe(true);

    const redactPayload = buildRedactionPayload({
      meetingId: MEETING_ID,
      confirmed: true,
      candidates: [candidate],
      selectedKeys: new Set([redactionCandidateKey(candidate)]),
    });
    expect(redactPayload.ok).toBe(true);
    if (redactPayload.ok) {
      expect(contract.zTranscriptRedact.safeParse(redactPayload.payload).success).toBe(true);
    }

    expect(
      contract.zTranscriptRedacted.safeParse({
        meetingId: MEETING_ID,
        redactedCount: 1,
        countsByKind: {
          email: 0,
          phone: 1,
          national_id: 0,
          tax_code: 0,
          bank_account: 0,
        },
        droppedVyResults: 0,
        cancelledVyRuns: 0,
        droppedTranslations: 0,
        droppedQueuedMails: 0,
        droppedOwnNotes: 0,
        tasksKeepTitle: 0,
        taskIds: [],
        tasksOpenable: 0,
      }).success,
    ).toBe(true);
  });

  it('keeps Open Actions filters, What to Do First, and Weekly Digest constants, payloads, and factsKey synced with @ludy/kernel-contract (Slice 3q)', async () => {
    const contract = await loadContract();

    expect([...OPEN_ACTION_OWNER_SCOPES]).toEqual([...contract.OPEN_ACTION_OWNER_SCOPES]);
    expect(OPEN_ACTIONS_WORDS_MAX).toBe(contract.OPEN_ACTIONS_WORDS_MAX);
    expect(OPEN_FOCUS_ROWS_MAX).toBe(contract.OPEN_FOCUS_ROWS_MAX);
    expect(OPEN_FOCUS_PICKS_MAX).toBe(contract.OPEN_FOCUS_PICKS_MAX);
    expect([...OPEN_FOCUS_WHY]).toEqual([...contract.OPEN_FOCUS_WHY]);
    expect([...DIGEST_DAYS]).toEqual([...contract.DIGEST_DAYS]);
    expect(DIGEST_MEETINGS_MAX).toBe(contract.DIGEST_MEETINGS_MAX);
    expect(DIGEST_DECISIONS_MAX).toBe(contract.DIGEST_DECISIONS_MAX);
    expect(DIGEST_ITEMS_MAX).toBe(contract.DIGEST_ITEMS_MAX);
    expect(DIGEST_LINES_MAX).toBe(contract.DIGEST_LINES_MAX);

    const openInput = buildOpenActionsInput({
      ownerScope: 'unassigned',
      overdueOnly: true,
      partyId: FILE_ID,
      dealId: POSITION_ID,
      projectId: MEETING_ID,
      q: '  báo giá  ',
      limit: 30,
      offset: 0,
    });
    expect(contract.zOpenActionItemsInput.safeParse(openInput).success).toBe(true);
    expect(
      contract.zOpenActionItemsInput.safeParse({
        q: 'x'.repeat(OPEN_ACTIONS_SEARCH_MAX),
      }).success,
    ).toBe(true);
    expect(
      contract.zOpenActionItemsInput.safeParse({
        q: 'x'.repeat(OPEN_ACTIONS_SEARCH_MAX + 1),
      }).success,
    ).toBe(false);

    const focusInput = buildOpenFocusAskInput({
      ownerScope: 'mine',
      overdueOnly: true,
      partyId: FILE_ID,
      q: 'hợp đồng',
    });
    expect(contract.zOpenFocusAsk.safeParse(focusInput).success).toBe(true);

    expect(
      contract.zOpenFocusAnswer.safeParse({
        by: 'rules',
        why: 'off',
        picks: [
          {
            id: FILE_ID,
            meetingId: MEETING_ID,
            meetingTitle: 'Họp giao ban',
            heldAt: '2026-12-17T08:00:00.000Z',
            title: 'Gửi báo giá khách hàng',
            whenDate: '2026-12-15',
            overdue: true,
            assigned: false,
            reason: null,
          },
        ],
        rows: 1,
        offered: 1,
        more: false,
        dropped: 0,
      }).success,
    ).toBe(true);

    for (const days of DIGEST_DAYS) {
      expect(contract.zDigestAsk.safeParse({ days }).success).toBe(true);
    }
    expect(contract.zDigestAsk.safeParse({ days: 21 }).success).toBe(false);

    expect(
      contract.zDigestStatus.safeParse({
        enabled: true,
        reason: null,
        estimate: { inputTokens: 3500, outputTokens: 300, cost: '120.5' },
      }).success,
    ).toBe(true);

    const sampleFacts = {
      days: 7 as const,
      meetings: [
        {
          meetingId: MEETING_ID,
          title: 'Họp chốt kế hoạch quý 1',
          startedAt: '2026-12-17T18:30:00.000Z',
          decisions: ['Chốt giá gói SME 499.000 đ/tháng'],
          items: [
            {
              id: FILE_ID,
              title: 'Gửi đề xuất đối tác',
              who: 'Minh',
              whoUserId: POSITION_ID,
              assigneeSeat: 'Trưởng nhóm kinh doanh',
              when: 'Thứ 6',
              whenDate: '2026-12-19',
              due: '2026-12-18T17:00:00.000Z',
              assigned: true,
              taskStatus: 'in_progress' as const,
            },
          ],
        },
      ],
      cut: false,
      empty: false,
    };
    expect(contract.zDigestFacts.safeParse(sampleFacts).success).toBe(true);

    expect(vnDateOfInstant('2026-12-17T18:30:00.000Z')).toBe(
      contract.vnDateOf('2026-12-17T18:30:00.000Z'),
    );
    expect(vnDateOfInstant('2026-12-18T17:00:00.000Z')).toBe(
      contract.vnDateOf('2026-12-18T17:00:00.000Z'),
    );

    const contractLines = contract.digestLines(sampleFacts);
    const expectedKey = contract.factsKeyOf(
      contractLines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`),
    );
    expect(digestFactsKeyOf(['a', 'b'])).toBe(contract.factsKeyOf(['a', 'b']));
    expect(digestPageFactsKey(sampleFacts)).toBe(expectedKey);

    expect(
      contract.zDigestAnswer.safeParse({
        state: 'written',
        errorCode: null,
        sentences: [
          {
            text: 'Đã chốt giá gói SME và đang gửi đề xuất đối tác.',
            facts: [1, 2],
          },
        ],
        dropped: 0,
        lines: contractLines.length,
        factsKey: expectedKey,
      }).success,
    ).toBe(true);
  });

  it('keeps Recurring Series Follow-Through and Draft Bulk Word Replace + Vy Look-Alikes synced with @ludy/kernel-contract (Slice 3r)', async () => {
    const contract = await loadContract();

    expect(SERIES_ITEMS_MAX).toBe(contract.SERIES_ITEMS_MAX);
    expect(TRANSCRIPT_WORD_MAX).toBe(contract.TRANSCRIPT_WORD_MAX);
    expect(TRANSCRIPT_REPLACE_MAX).toBe(contract.TRANSCRIPT_REPLACE_MAX);
    expect(TRANSCRIPT_LOOKALIKES_MAX).toBe(contract.TRANSCRIPT_LOOKALIKES_MAX);
    expect(WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX).toBe(contract.WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX);

    // Picker relies on meetings.list({ limit: 100 }) (meetings.series.list does not exist).
    expect(contract.zMeetingListInput.safeParse({ limit: SERIES_PICKER_LIST_LIMIT }).success).toBe(
      true,
    );

    // Series openItems & set contracts
    expect(contract.zSeriesOpenItemsInput.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(
      contract.zSeriesOpenItems.safeParse({
        meetingId: MEETING_ID,
        inSeries: true,
        previous: {
          meetingId: FILE_ID,
          title: 'Họp giao ban tuần 49',
          startedAt: '2026-12-10T02:00:00.000Z',
        },
        items: [
          {
            id: POSITION_ID,
            title: 'Chốt báo giá với khách hàng',
            who: 'Minh',
            whoUserId: POSITION_ID,
            assigneeSeat: 'Trưởng nhóm kinh doanh',
            when: 'Thứ 6',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-12-18T10:00:00.000Z',
          },
        ],
        cut: false,
      }).success,
    ).toBe(true);

    const seriesLink = buildSeriesSetPayload({
      meetingId: MEETING_ID,
      previousMeetingId: FILE_ID,
    });
    expect(seriesLink.ok).toBe(true);
    if (seriesLink.ok) {
      expect(contract.zSeriesSet.safeParse(seriesLink.payload).success).toBe(true);
    }

    const seriesUnlink = buildSeriesSetPayload({
      meetingId: MEETING_ID,
      previousMeetingId: null,
    });
    expect(seriesUnlink.ok).toBe(true);
    if (seriesUnlink.ok) {
      expect(contract.zSeriesSet.safeParse(seriesUnlink.payload).success).toBe(true);
    }

    expect(
      contract.zSeriesSetResult.safeParse({
        meetingId: MEETING_ID,
        inSeries: true,
      }).success,
    ).toBe(true);

    // Disallowed transcript word characters parity
    for (const sample of [
      'Crove',
      'Crôp',
      'Hợp đồng',
      '[đã ẩn: email]',
      'Crove[1]',
      '【Crove】',
      'Crove\u200b',
      'Crove\ufe0f',
      'Crove\u034f',
      '<script>',
    ]) {
      expect(hasDisallowedTranscriptWordChars(sample), sample).toBe(
        contract.hasDisallowedTranscriptWordChars(sample),
      );
    }

    // Draft exact-word matches & replaceWord contracts
    const wordMatchesIn = buildTranscriptWordMatchesInput({
      meetingId: MEETING_ID,
      rawFrom: '  Crôp  ',
    });
    expect(wordMatchesIn.ok).toBe(true);
    if (wordMatchesIn.ok) {
      expect(contract.zTranscriptWordMatchesInput.safeParse(wordMatchesIn.payload).success).toBe(
        true,
      );
    }

    const sampleMatch = {
      segmentId: FILE_ID,
      version: '2026-12-17T08:00:00.000000Z',
      occurrences: 2,
    };
    expect(
      contract.zTranscriptWordMatches.safeParse({
        matches: [sampleMatch],
        capped: false,
      }).success,
    ).toBe(true);

    const replaceBuilt = buildTranscriptReplaceWordPayload({
      meetingId: MEETING_ID,
      rawFrom: 'Crôp',
      rawTo: 'Crove',
      matches: [sampleMatch],
      selectedVersions: new Map([[sampleMatch.segmentId, sampleMatch.version]]),
      idempotencyKey: POSITION_ID,
    });
    expect(replaceBuilt.ok).toBe(true);
    if (replaceBuilt.ok) {
      expect(contract.zTranscriptReplaceWordCall.safeParse(replaceBuilt.payload).success).toBe(
        true,
      );
    }

    expect(
      contract.zTranscriptWordReplaced.safeParse({
        meetingId: MEETING_ID,
        segments: 1,
        occurrences: 2,
      }).success,
    ).toBe(true);

    // Optional Vy look-alikes status & answer contracts
    expect(
      contract.zTranscriptWordLookalikesStatusInput.safeParse({ meetingId: MEETING_ID }).success,
    ).toBe(true);
    expect(
      contract.zTranscriptWordLookalikesStatus.safeParse({
        meetingId: MEETING_ID,
        available: true,
        reason: null,
        estimate: { inputTokens: 1200, outputTokens: 200, cost: '15.25' },
      }).success,
    ).toBe(true);

    const lookalikesIn = buildTranscriptWordLookalikesInput({
      meetingId: MEETING_ID,
      rawFrom: 'Crôp',
      rawTo: 'Crove',
    });
    expect(lookalikesIn.ok).toBe(true);
    if (lookalikesIn.ok) {
      expect(
        contract.zTranscriptWordLookalikesInput.safeParse(lookalikesIn.payload).success,
      ).toBe(true);
    }

    expect(
      contract.zTranscriptWordLookalikesAnswer.safeParse({
        state: 'ready',
        errorCode: null,
        suggestions: [
          {
            token: 'Crốp',
            matches: [sampleMatch],
            capped: false,
          },
        ],
        dropped: 0,
      }).success,
    ).toBe(true);

    // Lock contract source to guarantee meetings.series.list does not exist
    const contractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const seriesBlock = contractSource.slice(
      contractSource.indexOf('series: {'),
      contractSource.indexOf('transcript: {'),
    );
    expect(seriesBlock).toContain('openItems:');
    expect(seriesBlock).toContain('set:');
    expect(seriesBlock).not.toMatch(/\blist\s*:/);
  });

  it('keeps Slice 3s chatRecap.status and chatRecap.write constants, inputs, and outputs aligned with @ludy/kernel-contract (#9718)', async () => {
    const contract = await loadContract();

    expect(CHAT_RECAP_LINES_MAX).toBe(contract.CHAT_RECAP_LINES_MAX);
    expect(CHAT_RECAP_SHORT_LINES_MAX).toBe(contract.CHAT_RECAP_SHORT_LINES_MAX);
    expect(CHAT_RECAP_LINE_MAX).toBe(contract.CHAT_RECAP_LINE_MAX);
    expect(CHAT_RECAP_DECISIONS_MAX).toBe(contract.CHAT_RECAP_DECISIONS_MAX);
    expect(CHAT_RECAP_ITEMS_MAX).toBe(contract.CHAT_RECAP_ITEMS_MAX);

    // meetings.chatRecap.status input & output
    expect(contract.zMeetingRef.safeParse({ meetingId: MEETING_ID }).success).toBe(true);

    const readyStatus = sanitizeChatRecapStatus(
      {
        meetingId: MEETING_ID,
        ready: true,
        notReadyReason: null,
        lines: ['• Chốt báo giá mới', '• Gửi hợp đồng cho khách (Minh An, 25/12/2026)'],
        shortLines: ['• Chốt báo giá mới'],
        total: 2,
        available: true,
        reason: null,
        estimate: { inputTokens: 1500, outputTokens: 300, cost: '12.50' },
      },
      MEETING_ID,
    );
    expect(contract.zChatRecapStatus.safeParse(readyStatus).success).toBe(true);

    const redactedStatus = sanitizeChatRecapStatus(
      {
        meetingId: MEETING_ID,
        ready: false,
        notReadyReason: 'redacted',
        lines: [],
        shortLines: [],
        total: 0,
        available: false,
        reason: null,
        estimate: null,
      },
      MEETING_ID,
    );
    expect(contract.zChatRecapStatus.safeParse(redactedStatus).success).toBe(true);

    // meetings.chatRecap.write inputs (default, full, shorter)
    for (const shorter of [undefined, false, true] as const) {
      const built = buildChatRecapWriteInput({ meetingId: MEETING_ID, shorter });
      expect(built.ok).toBe(true);
      if (built.ok) {
        expect(contract.zChatRecapInput.safeParse(built.payload).success).toBe(true);
      }
    }

    // meetings.chatRecap.write outputs (written, fallback, none)
    const writtenAnswer = sanitizeChatRecapAnswer({
      state: 'written',
      errorCode: null,
      lines: ['• Đã chốt báo giá tháng 12', '• Minh An gửi hợp đồng trước 25/12'],
      total: 2,
      dropped: 0,
    });
    expect(contract.zChatRecapAnswer.safeParse(writtenAnswer).success).toBe(true);

    const fallbackAnswer = sanitizeChatRecapAnswer({
      state: 'fallback',
      errorCode: 'CHAT_RECAP_TIMEOUT',
      lines: ['• Chốt báo giá mới'],
      total: 2,
      dropped: 1,
    });
    expect(contract.zChatRecapAnswer.safeParse(fallbackAnswer).success).toBe(true);

    const noneAnswer = sanitizeChatRecapAnswer({
      state: 'none',
      errorCode: null,
      lines: [],
      total: 0,
      dropped: 0,
    });
    expect(contract.zChatRecapAnswer.safeParse(noneAnswer).success).toBe(true);

    // Lock contract source to confirm meetings.chatRecap.status & meetings.chatRecap.write RPC wiring
    const contractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const chatRecapStart = contractSource.indexOf('chatRecap: {');
    expect(chatRecapStart).toBeGreaterThan(-1);
    const chatRecapBlock = contractSource.slice(chatRecapStart, chatRecapStart + 260);
    expect(chatRecapBlock).toContain('status: oc.input(zMeetingRef).output(zChatRecapStatus)');
    expect(chatRecapBlock).toContain('write: oc.input(zChatRecapInput).output(zChatRecapAnswer)');
  });

  it('keeps Slice 3t meetings.followup.* constants, inputs, outputs, and all 8 RPC bindings aligned with @ludy/kernel-contract (#9741)', async () => {
    const contract = await loadContract();

    expect(FOLLOWUP_RECIPIENTS_MAX).toBe(contract.FOLLOWUP_RECIPIENTS_MAX);
    expect(FOLLOWUP_SENDS_PER_MEETING_PER_DAY).toBe(contract.FOLLOWUP_SENDS_PER_MEETING_PER_DAY);
    expect(FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY).toBe(contract.FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY);
    expect(FOLLOWUP_SUBJECT_MAX).toBe(contract.FOLLOWUP_SUBJECT_MAX);
    expect(FOLLOWUP_GREETING_MAX).toBe(contract.FOLLOWUP_GREETING_MAX);
    expect(FOLLOWUP_LEAD_MAX).toBe(contract.FOLLOWUP_LEAD_MAX);
    expect(FOLLOWUP_CLOSING_MAX).toBe(contract.FOLLOWUP_CLOSING_MAX);
    expect(FOLLOWUP_HINT_MAX).toBe(contract.FOLLOWUP_HINT_MAX);
    expect(FOLLOWUP_NOTE_MAX).toBe(contract.FOLLOWUP_NOTE_MAX);
    expect(FOLLOWUP_STYLES).toEqual(contract.FOLLOWUP_STYLES);
    expect(FOLLOWUP_STAGES).toEqual(contract.FOLLOWUP_STAGES);
    expect(FOLLOWUP_REPLIES_MAX).toBe(contract.FOLLOWUP_REPLIES_MAX);
    expect(FOLLOWUP_REPLY_ITEMS_MAX).toBe(contract.FOLLOWUP_REPLY_ITEMS_MAX);
    expect(FOLLOWUP_REPLY_MESSAGES_MAX).toBe(contract.FOLLOWUP_REPLY_MESSAGES_MAX);
    expect(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX).toBe(contract.FOLLOWUP_REPLY_MESSAGE_CHARS_MAX);
    expect(FOLLOWUP_REPLY_QUOTE_CHARS_MAX).toBe(contract.FOLLOWUP_REPLY_QUOTE_CHARS_MAX);

    for (const sample of [
      'Minh.An+sales@Example.COM',
      '  a@b.example.test  ',
      'a@x.test,b@y.test',
      'not-an-email',
      'user@localhost',
      'bad@-domain.test',
      '',
    ]) {
      expect(normalizeFollowupEmail(sample)).toBe(contract.followupAddress(sample));
    }

    const USER_ID = '00000000-0000-4000-8000-000000000011';
    const IDEMPOTENCY_KEY = '00000000-0000-4000-8000-000000000022';
    const BATCH_ID = '00000000-0000-4000-8000-000000000033';
    const ITEM_ID = '00000000-0000-4000-8000-000000000044';
    const CONV_ID = '00000000-0000-4000-8000-000000000055';

    // 1. meetings.followup.draft input & output
    for (const draftCase of [
      { meetingId: MEETING_ID },
      { meetingId: MEETING_ID, stage: 'published' as const, versionLanguage: 'en' as const },
      { meetingId: MEETING_ID, stage: 'published' as const, bilingual: true },
      { meetingId: MEETING_ID, stage: 'draft' as const },
    ]) {
      const built = buildFollowupDraftInput(draftCase);
      expect(built.ok).toBe(true);
      if (built.ok) {
        expect(contract.zFollowupDraftAsk.safeParse(built.payload).success).toBe(true);
      }
    }

    const sanitizedDraft = sanitizeFollowupDraft(
      {
        meetingId: MEETING_ID,
        lang: 'vi',
        org: 'Cong ty Minh An',
        stage: 'published',
        hasPublished: true,
        hasDraft: false,
        availableVersions: ['en'],
        bilingual: true,
        secondary: {
          lang: 'en',
          facts: {
            summary: 'Agreed Q4 timeline.',
            decisions: ['Ship in December'],
            items: [{ title: 'Send contract', who: 'Minh An', when: '2026-12-25' }],
          },
        },
        factsKey: 'facts-key-1',
        facts: {
          summary: 'Thống nhất tiến độ quý 4.',
          decisions: ['Giao hàng trong tháng 12'],
          items: [{ title: 'Gửi hợp đồng', who: 'Minh An', when: '25/12/2026' }],
        },
        words: {
          subject: 'Tóm tắt cuộc họp 18/12/2026',
          greeting: 'Xin chào,',
          lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp.',
          closing: 'Nếu có điều gì chưa đúng, bạn hãy báo lại.',
        },
        recipients: [
          {
            kind: 'party',
            id: USER_ID,
            name: 'Anh Nam',
            email: 'nam@example.com',
            alreadySent: false,
          },
        ],
        sendsLeft: 3,
      },
      MEETING_ID,
    );
    expect(contract.zFollowupDraft.safeParse(sanitizedDraft).success).toBe(true);

    // 2. meetings.followup.wording input & output
    const wordingInput = buildFollowupWordingInput({
      meetingId: MEETING_ID,
      stage: 'published',
      versionLanguage: 'en',
      hint: 'Concise and warm',
    });
    expect(wordingInput.ok).toBe(true);
    if (wordingInput.ok) {
      expect(contract.zFollowupWordingAsk.safeParse(wordingInput.payload).success).toBe(true);
    }
    expect(
      contract.zFollowupWording.safeParse(
        sanitizeFollowupWording({
          ai: 'used',
          words: {
            lead: 'Cảm ơn anh chị đã tham gia buổi trao đổi hôm nay.',
            closing: 'Rất mong nhận phản hồi từ anh chị.',
          },
        }),
      ).success,
    ).toBe(true);

    // 3. meetings.followup.noteStatus input & output
    expect(contract.zMeetingRef.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(
      contract.zFollowupNoteStatus.safeParse(
        sanitizeFollowupNoteStatus(
          { meetingId: MEETING_ID, enabled: true, reason: null },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 4. meetings.followup.note input & output
    const noteInput = buildFollowupNoteInput({
      meetingId: MEETING_ID,
      stage: 'published',
      hint: 'Ngắn gọn',
    });
    expect(noteInput.ok).toBe(true);
    if (noteInput.ok) {
      expect(contract.zFollowupNoteAsk.safeParse(noteInput.payload).success).toBe(true);
    }
    expect(
      contract.zFollowupNoteAnswer.safeParse(
        sanitizeFollowupNoteAnswer({
          ai: 'used',
          errorCode: null,
          note: 'Xin chào anh Nam, cảm ơn anh đã họp hôm nay.',
          dropped: 0,
        }),
      ).success,
    ).toBe(true);

    // 5. meetings.followup.send input (structured & personal_note) & output
    const structuredSend = buildFollowupSendPayload({
      meetingId: MEETING_ID,
      style: 'structured',
      stage: 'published',
      bilingual: true,
      factsKey: sanitizedDraft.factsKey,
      subject: sanitizedDraft.words.subject,
      greeting: sanitizedDraft.words.greeting,
      lead: sanitizedDraft.words.lead,
      closing: sanitizedDraft.words.closing,
      fromVy: false,
      reviewed: false,
      confirmUnpublished: false,
      suggestedRecipients: sanitizedDraft.recipients,
      recipients: ['nam@example.com', 'ngoai@example.org'],
      confirmedOutsiders: ['ngoai@example.org'],
      confirmRepeat: false,
      sendsLeft: 3,
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(structuredSend.ok).toBe(true);
    if (structuredSend.ok) {
      expect(contract.zFollowupSendCall.safeParse(structuredSend.payload).success).toBe(true);
    }

    const personalSend = buildFollowupSendPayload({
      meetingId: MEETING_ID,
      style: 'personal_note',
      stage: 'draft',
      factsKey: sanitizedDraft.factsKey,
      subject: 'Cảm ơn cuộc họp hôm nay',
      body: 'Xin chào anh Nam, mình gửi lại các nội dung đã trao đổi.',
      fromVy: true,
      reviewed: true,
      confirmUnpublished: true,
      suggestedRecipients: sanitizedDraft.recipients,
      recipients: ['nam@example.com'],
      confirmedOutsiders: [],
      confirmRepeat: false,
      sendsLeft: 2,
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(personalSend.ok).toBe(true);
    if (personalSend.ok) {
      expect(contract.zFollowupSendCall.safeParse(personalSend.payload).success).toBe(true);
    }

    expect(
      contract.zFollowupSent.safeParse(
        sanitizeFollowupSent(
          { meetingId: MEETING_ID, batchId: BATCH_ID, queued: 2, suppressed: 0 },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 6. meetings.followup.replies output
    expect(
      contract.zFollowupReplies.safeParse(
        sanitizeFollowupReplies(
          {
            meetingId: MEETING_ID,
            inboxAccess: true,
            unverified: 1,
            recipients: [
              {
                address: 'nam@example.com',
                repliedAt: '2026-12-18T08:00:00.000Z',
                conversationId: CONV_ID,
              },
              {
                address: 'lan@example.com',
                repliedAt: null,
                conversationId: null,
              },
            ],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 7. meetings.followup.replyStatus output
    expect(
      contract.zFollowupReplyStatus.safeParse(
        sanitizeFollowupReplyStatus(
          { meetingId: MEETING_ID, enabled: true, reason: null },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 8. meetings.followup.replyCheck output
    expect(
      contract.zFollowupReplyCheckAnswer.safeParse(
        sanitizeFollowupReplyCheckAnswer({
          state: 'checked',
          errorCode: null,
          dropped: 1,
          itemsCut: 3,
          repliesCut: 2,
          mailsCut: 4,
          repliesClipped: 1,
          items: [
            {
              itemId: ITEM_ID,
              title: 'Gửi hợp đồng',
              status: 'confirmed',
              quote: 'Bên mình đồng ý với tiến độ gửi hợp đồng trước thứ Sáu.',
              address: 'nam@example.com',
              conversationId: CONV_ID,
              repliedAt: '2026-12-18T08:00:00.000Z',
            },
          ],
        }),
      ).success,
    ).toBe(true);

    // Lock contract source to confirm all 8 meetings.followup.* RPC bindings
    const contractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const followupStart = contractSource.indexOf('followup: {');
    expect(followupStart).toBeGreaterThan(-1);
    const followupBlock = contractSource.slice(followupStart, followupStart + 900);
    expect(followupBlock).toContain('draft: oc.input(zFollowupDraftAsk).output(zFollowupDraft)');
    expect(followupBlock).toContain('replies: oc.input(zMeetingRef).output(zFollowupReplies)');
    expect(followupBlock).toContain('replyStatus: oc.input(zMeetingRef).output(zFollowupReplyStatus)');
    expect(followupBlock).toContain('replyCheck: oc.input(zMeetingRef).output(zFollowupReplyCheckAnswer)');
    expect(followupBlock).toContain('wording: oc.input(zFollowupWordingAsk).output(zFollowupWording)');
    expect(followupBlock).toContain('noteStatus: oc.input(zMeetingRef).output(zFollowupNoteStatus)');
    expect(followupBlock).toContain('note: oc.input(zFollowupNoteAsk).output(zFollowupNoteAnswer)');
    expect(followupBlock).toContain('send: oc.input(zFollowupSendCall).output(zFollowupSent)');
  });

  it('locks Slice 3u next-meeting, pre-meeting brief, and keyword tracker hits constants, payloads, briefLines/factsKey parity, and RPC bindings', async () => {
    const contract = await loadContract();

    // Constants parity
    expect(NEXT_MEETING_CANDIDATES_MAX).toBe(contract.NEXT_MEETING_CANDIDATES_MAX);
    expect(NEXT_MEETING_FREE_DAYS_MAX).toBe(contract.NEXT_MEETING_FREE_DAYS_MAX);
    expect(NEXT_MEETING_AGENDA_MAX).toBe(contract.NEXT_MEETING_AGENDA_MAX);
    expect(NEXT_MEETING_LENGTH_MIN).toBe(contract.NEXT_MEETING_LENGTH_MIN);
    expect(NEXT_MEETING_LENGTH_MAX).toBe(contract.NEXT_MEETING_LENGTH_MAX);
    expect(NEXT_MEETING_STEP).toBe(contract.NEXT_MEETING_STEP);

    expect(BRIEF_DECISIONS_MAX).toBe(contract.BRIEF_DECISIONS_MAX);
    expect(BRIEF_ITEMS_MAX).toBe(contract.BRIEF_ITEMS_MAX);
    expect(BRIEF_DEALS_MAX).toBe(contract.BRIEF_DEALS_MAX);
    expect(BRIEF_BILLS_MAX).toBe(contract.BRIEF_BILLS_MAX);
    expect(BRIEF_PAYABLE_CURRENCIES_MAX).toBe(contract.BRIEF_PAYABLE_CURRENCIES_MAX);
    expect(BRIEF_INVOICES_MAX).toBe(contract.BRIEF_INVOICES_MAX);
    expect(BRIEF_CONTRACTS_MAX).toBe(contract.BRIEF_CONTRACTS_MAX);
    expect(BRIEF_OBLIGATIONS_MAX).toBe(contract.BRIEF_OBLIGATIONS_MAX);
    expect(BRIEF_SIGN_OBLIGATION_ITEMS_MAX).toBe(contract.BRIEF_SIGN_OBLIGATION_ITEMS_MAX);
    expect(BRIEF_LINES_MAX).toBe(contract.BRIEF_LINES_MAX);
    expect(BRIEF_SENTENCES_MAX).toBe(contract.BRIEF_SENTENCES_MAX);
    expect(BRIEF_SENTENCE_CHARS_MAX).toBe(contract.BRIEF_SENTENCE_CHARS_MAX);
    expect([...BRIEF_STATES]).toEqual([...contract.BRIEF_STATES]);

    expect(TRACKER_TERMS_MAX).toBe(contract.TRACKER_TERMS_MAX);
    expect(TRACKER_SECONDS_MAX).toBe(contract.TRACKER_SECONDS_MAX);

    // 1. meetings.next.status & meetings.next.confirm
    expect(contract.zNextMeetingStatusInput.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    const nextStatusSample = sanitizeNextMeetingStatus(
      {
        meetingId: MEETING_ID,
        candidates: [{ day: '2026-12-22', itemTitle: 'Họp lại với khách vào thứ Ba', added: false }],
        suggestions: [{ day: '2026-12-23', startMinute: 540, added: true }],
        startMinute: 540,
        lengthMinutes: 60,
        title: 'Họp tiếp: Họp giao ban tuần',
        agenda: ['Gửi báo giá cuối', 'Chốt tiến độ bàn giao'],
      },
      MEETING_ID,
    );
    expect(contract.zNextMeetingStatus.safeParse(nextStatusSample).success).toBe(true);

    const nextConfirmBuilt = buildNextMeetingConfirmPayload({
      meetingId: MEETING_ID,
      day: '2026-12-22',
      startMinute: 570,
      lengthMinutes: 45,
      confirmed: true,
    });
    expect(nextConfirmBuilt.ok).toBe(true);
    if (nextConfirmBuilt.ok) {
      expect(contract.zNextMeetingConfirm.safeParse(nextConfirmBuilt.payload).success).toBe(true);
    }

    const nextConfirmedSample = sanitizeNextMeetingConfirmed({
      eventId: FILE_ID,
      day: '2026-12-22',
      startsAt: '2026-12-22T02:30:00.000Z',
      endsAt: '2026-12-22T03:15:00.000Z',
      alreadyAdded: false,
    });
    expect(nextConfirmedSample).not.toBeNull();
    expect(contract.zNextMeetingConfirmed.safeParse(nextConfirmedSample).success).toBe(true);

    // 2. meetings.brief.facts, meetings.brief.status, meetings.brief.write & briefLines/factsKey byte-for-byte parity
    const briefTarget = buildMeetingBriefTargetInput(MEETING_ID);
    expect(briefTarget.ok).toBe(true);
    if (briefTarget.ok) {
      expect(contract.zBriefTarget.safeParse(briefTarget.payload).success).toBe(true);
    }
    expect(contract.zBriefEmpty.safeParse({}).success).toBe(true);

    const PARTY_ID = '00000000-0000-4000-8000-000000000a01';
    const DEAL_ID = '00000000-0000-4000-8000-000000000a02';
    const BILL_ID = '00000000-0000-4000-8000-000000000a03';
    const INV_ID = '00000000-0000-4000-8000-000000000a04';
    const ENV_ID = '00000000-0000-4000-8000-000000000a05';
    const PREV_ID = '00000000-0000-4000-8000-000000000a06';
    const ITEM_ID = '00000000-0000-4000-8000-000000000a07';

    const briefFactsSample = sanitizeMeetingBriefFacts({
      previous: { meetingId: PREV_ID, title: 'Họp tuần 49', startedAt: '2026-12-10T02:00:00.000Z' },
      decisions: ['Chốt giá gói tiêu chuẩn', 'Giao hàng đợt 1 ngày 20/12'],
      items: [
        {
          id: ITEM_ID,
          title: 'Gửi hợp đồng bản cuối',
          who: 'Minh An',
          whoUserId: POSITION_ID,
          when: 'thứ Sáu',
          whenDate: '2026-12-18',
          taskStatus: 'in_progress',
          due: '2026-12-18T17:00:00.000Z',
          assigneeSeat: 'Kinh doanh',
          assigned: true,
        },
      ],
      customer: { partyId: PARTY_ID, name: 'Công ty Minh An' },
      deals: [
        {
          id: DEAL_ID,
          title: 'Gói triển khai Q4',
          stage: 'Thương thảo',
          amount: '15000000.00',
          expectedClose: '2026-12-30',
        },
      ],
      supplier: {
        partyId: PARTY_ID,
        payableCount: 2,
        payableTotals: [{ currency: 'VND', amount: '4500000' }],
        omittedCurrencyCount: 1,
        oldestPayableDate: '2026-11-15',
        recentBills: [
          {
            id: BILL_ID,
            number: 'HD-001',
            date: '2026-12-01',
            total: '2500000.50',
            currency: 'VND',
            paid: false,
          },
        ],
      },
      receivable: {
        partyId: PARTY_ID,
        openCount: 1,
        overdueCount: 1,
        openTotals: [{ currency: 'VND', amount: '12000000' }],
        overdueTotals: [{ currency: 'VND', amount: '12000000' }],
        omittedCurrencyCount: 0,
        oldestOverdueDate: '2026-11-20',
        lastPaidDate: '2026-11-05',
        recentInvoices: [
          {
            id: INV_ID,
            number: 'INV-102',
            issuedOn: '2026-11-01',
            dueOn: '2026-11-20',
            total: '12000000',
            currency: 'VND',
            status: 'overdue',
          },
        ],
      },
      sign: {
        partyId: PARTY_ID,
        contracts: [
          {
            id: ENV_ID,
            title: 'Hợp đồng dịch vụ 2026',
            status: 'in_progress',
            signedCount: 1,
            signerCount: 2,
            expiresAt: '2026-12-28T10:00:00.000Z',
            completedAt: null,
          },
        ],
        obligations: [
          {
            envelopeId: ENV_ID,
            title: 'Nghiệm thu giai đoạn 1',
            expiryDate: '2027-06-30',
            renewalNoticeDate: '2027-05-30',
            autoRenew: true,
            contractValue: '150000000',
            currency: 'VND',
            pendingCount: 1,
            overdueCount: 0,
            pendingItems: [
              { id: 'obl-1', title: 'Bàn giao biên bản', dueDate: '2026-12-25', overdue: false },
            ],
          },
        ],
      },
      empty: false,
      omitted: { decisions: 1, items: 2, moreDeals: true },
    });
    expect(contract.zBriefFacts.safeParse(briefFactsSample).success).toBe(true);

    // Byte-for-byte parity of groupedAmount, briefLines, and factsKeyOf across all 9 fact kinds!
    for (const amt of ['0', '15000000', '15000000.00', '1250.50', '999999999999.05']) {
      expect(groupedMoneyAmount(amt)).toBe(contract.groupedAmount(amt));
    }
    const mobileLines = buildMeetingBriefLines(briefFactsSample);
    const serverLines = contract.briefLines(briefFactsSample);
    expect(mobileLines).toEqual(serverLines);
    const mobileKey = meetingBriefPageFactsKey(briefFactsSample);
    const serverKey = contract.factsKeyOf(serverLines.map((l) => l.text));
    expect(mobileKey).toBe(serverKey);

    // Byte-for-byte parity on U+FE0F, ZWSP, ZWJ, NFD Vietnamese, and lone-surrogate inputs (#11712).
    const dirtyBriefSample = {
      ...briefFactsSample,
      decisions: [
        'Quye\u0302\u0301t\u200B đi\u0323nh ⚠️ cho\u0302\u0301t\u200D gia\u0301',
        'Ba\u0300n giao ❤️ đu\u0301ng ha\u0323n\udc00\ud800',
      ],
      customer: { partyId: PARTY_ID, name: 'Co\u0302ng\u200B ty Minh\u200D An ⚠️' },
      items: [
        {
          ...briefFactsSample.items[0]!,
          title: 'Gu\u031B\u0309i ho\u031B\u0323p đo\u0302\u0300ng ❤️ ba\u0309n cuo\u0302\u0301i\u200B',
          who: 'Minh\u200B An\u200D',
        },
      ],
      deals: [
        {
          ...briefFactsSample.deals[0]!,
          title: 'Go\u0301i ⚠️ Q4\u200B',
          stage: 'Thu\u031Bo\u031Bng\u200D tha\u0309o',
        },
      ],
      sign: {
        ...briefFactsSample.sign!,
        contracts: [
          {
            ...briefFactsSample.sign!.contracts[0]!,
            title: 'Ho\u031B\u0323p đo\u0302\u0300ng ❤️ 2026\u200B',
          },
        ],
      },
    };
    const dirtyMobileLines = buildMeetingBriefLines(dirtyBriefSample);
    const dirtyServerLines = contract.briefLines(dirtyBriefSample);
    expect(dirtyMobileLines).toEqual(dirtyServerLines);
    expect(meetingBriefPageFactsKey(dirtyBriefSample)).toBe(
      contract.factsKeyOf(dirtyServerLines.map((l) => l.text)),
    );

    expect(
      contract.zBriefStatus.safeParse(
        sanitizeMeetingBriefStatus({
          enabled: true,
          reason: null,
          estimate: { inputTokens: 1800, outputTokens: 300, cost: '250.00' },
        }),
      ).success,
    ).toBe(true);

    expect(
      contract.zBriefAnswer.safeParse(
        sanitizeMeetingBriefAnswer({
          state: 'written',
          errorCode: null,
          sentences: [{ text: 'Buổi trước đã chốt giá gói tiêu chuẩn.', facts: [1, 4] }],
          dropped: 0,
          factsKey: mobileKey,
        }),
      ).success,
    ).toBe(true);

    // 3. meetings.tracker.hits
    const trackerInput = buildTrackerHitsInput(MEETING_ID);
    expect(trackerInput.ok).toBe(true);
    if (trackerInput.ok) {
      expect(contract.zTrackerMeetingInput.safeParse(trackerInput.payload).success).toBe(true);
    }
    expect(
      contract.zTrackerHits.safeParse(
        sanitizeMeetingTrackerHits(
          {
            meetingId: MEETING_ID,
            tracked: 3,
            hits: [
              { id: FILE_ID, term: 'hợp đồng', count: 4, seconds: [12, 95, 240], more: false },
              { id: POSITION_ID, term: 'chiết khấu', count: 25, seconds: [5, 10, 15], more: true },
            ],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // Lock contract source to confirm all 6 Slice 3u RPC bindings
    const contractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const nextStart = contractSource.indexOf('next: {');
    expect(nextStart).toBeGreaterThan(-1);
    const nextBlock = contractSource.slice(nextStart, nextStart + 300);
    expect(nextBlock).toContain('status: oc.input(zNextMeetingStatusInput).output(zNextMeetingStatus)');
    expect(nextBlock).toContain('confirm: oc.input(zNextMeetingConfirm).output(zNextMeetingConfirmed)');

    const briefStart = contractSource.indexOf('brief: {');
    expect(briefStart).toBeGreaterThan(-1);
    const briefBlock = contractSource.slice(briefStart, briefStart + 300);
    expect(briefBlock).toContain('facts: oc.input(zBriefTarget).output(zBriefFacts)');
    expect(briefBlock).toContain('status: oc.input(zBriefEmpty).output(zBriefStatus)');
    expect(briefBlock).toContain('write: oc.input(zBriefTarget).output(zBriefAnswer)');

    const trackerStart = contractSource.indexOf('tracker: {');
    expect(trackerStart).toBeGreaterThan(-1);
    const trackerBlock = contractSource.slice(trackerStart, trackerStart + 500);
    expect(trackerBlock).toContain('hits: oc.input(zTrackerMeetingInput).output(zTrackerHits)');
  });

  it('keeps Slice 3v Weekly Keyword Trackers, Personal Alerts, and Weekly Meeting Load schemas & constants aligned with kernel contract (#9764)', async () => {
    const contract = await loadContract();

    // Constants parity
    expect(TRACKER_TERMS_MAX).toBe(contract.TRACKER_TERMS_MAX);
    expect(TRACKER_TERM_MAX_LENGTH).toBe(contract.GLOSSARY_TERM_MAX);
    expect(TRACKER_TERM_DIGITS_MAX).toBe(contract.GLOSSARY_TERM_DIGITS_MAX);
    expect(TRACKER_WEEK_MEETINGS_MAX).toBe(contract.TRACKER_WEEK_MEETINGS_MAX);
    expect(TRACKER_WEEK_LISTED_MAX).toBe(contract.TRACKER_WEEK_LISTED_MAX);
    expect(TRACKER_WEEKS_BACK_MAX).toBe(contract.TRACKER_WEEKS_BACK_MAX);

    expect(LOAD_WEEKS_BACK_MAX).toBe(contract.LOAD_WEEKS_BACK_MAX);
    expect(LOAD_SERIES_WEEKS).toBe(contract.LOAD_SERIES_WEEKS);
    expect(LOAD_SERIES_MIN_MEETINGS).toBe(contract.LOAD_SERIES_MIN_MEETINGS);
    expect(LOAD_SERIES_MAX).toBe(contract.LOAD_SERIES_MAX);
    expect(LOAD_ITEMS_PILING).toBe(contract.LOAD_ITEMS_PILING);
    expect([...LOAD_SIGNALS]).toEqual([...contract.LOAD_SIGNALS]);

    const MEETING_ID = '00000000-0000-4000-8000-000000000971';
    const TERM_ID = '00000000-0000-4000-8000-000000000972';
    const USER_ID = '00000000-0000-4000-8000-000000000973';
    const SERIES_ID = '00000000-0000-4000-8000-000000000974';

    // 1. meetings.tracker.list
    expect(contract.zTrackerList.safeParse({}).success).toBe(true);
    expect(
      contract.zTrackerTerms.safeParse(
        sanitizeMeetingTrackerTerms({
          terms: [{ id: TERM_ID, term: 'giá cạnh tranh' }],
        }),
      ).success,
    ).toBe(true);

    // 2. meetings.tracker.add
    const addBuilt = buildTrackerAddInput('  hợp đồng  ');
    expect(addBuilt.ok).toBe(true);
    if (addBuilt.ok) {
      expect(contract.zTrackerAdd.safeParse(addBuilt.payload).success).toBe(true);
    }
    const doneParsed = sanitizeMeetingTrackerDone({ termId: TERM_ID });
    expect(doneParsed).not.toBeNull();
    expect(contract.zTrackerDone.safeParse(doneParsed).success).toBe(true);

    // 3. meetings.tracker.remove
    const removeBuilt = buildTrackerRemoveInput(TERM_ID);
    expect(removeBuilt.ok).toBe(true);
    if (removeBuilt.ok) {
      expect(contract.zTrackerRemove.safeParse(removeBuilt.payload).success).toBe(true);
    }

    // 4. meetings.tracker.week
    expect(contract.zTrackerWeekInput.safeParse(buildTrackerWeekInput(0)).success).toBe(true);
    expect(contract.zTrackerWeekInput.safeParse(buildTrackerWeekInput(12)).success).toBe(true);
    expect(contract.zTrackerWeekInput.safeParse(buildTrackerWeekInput(99)).success).toBe(true);
    expect(
      contract.zTrackerWeek.safeParse(
        sanitizeMeetingTrackerWeek({
          weekStart: '2026-12-14',
          weekEnd: '2026-12-20',
          tracked: 2,
          meetings: 4,
          cut: false,
          terms: [
            {
              id: TERM_ID,
              term: 'chiết khấu',
              count: 5,
              meetings: [{ meetingId: MEETING_ID, title: 'Họp báo giá Q4', count: 5 }],
              moreMeetings: 0,
            },
          ],
        }),
      ).success,
    ).toBe(true);

    // 5. meetings.tracker.alertGet & alertSet
    expect(contract.zTrackerAlertGet.safeParse({}).success).toBe(true);
    expect(
      contract.zTrackerAlertSet.safeParse(
        buildTrackerAlertSetInput({ on: true, language: 'vi' }),
      ).success,
    ).toBe(true);
    expect(
      contract.zTrackerAlertSet.safeParse(
        buildTrackerAlertSetInput({ on: false, language: 'en' }),
      ).success,
    ).toBe(true);
    expect(
      contract.zTrackerAlertState.safeParse(sanitizeMeetingTrackerAlertState({ on: true }))
        .success,
    ).toBe(true);

    // 6. meetings.load.week
    expect(contract.zLoadWeekInput.safeParse(buildLoadWeekInput(0)).success).toBe(true);
    expect(contract.zLoadWeekInput.safeParse(buildLoadWeekInput(12)).success).toBe(true);
    expect(contract.zLoadWeekInput.safeParse(buildLoadWeekInput(99)).success).toBe(true);
    expect(
      contract.zLoadWeek.safeParse(
        sanitizeMeetingLoadWeek(
          {
            weeksBack: 1,
            weekStart: '2026-12-07',
            weekEnd: '2026-12-13',
            meetings: 6,
            personMinutes: 270,
            members: [{ userId: USER_ID, meetings: 4, minutes: 180 }],
            series: [
              {
                seriesId: SERIES_ID,
                latestMeetingId: MEETING_ID,
                title: 'Giao ban đầu tuần',
                meetings: 4,
                averageMinutes: 45,
                soloMeetings: 2,
                withMinutes: 1,
                openItems: [4, 3],
                signals: ['few_people', 'no_minutes', 'items_piling'],
              },
            ],
            seriesCut: false,
            readCut: true,
          },
          1,
        ),
      ).success,
    ).toBe(true);

    // Lock contract source to confirm all 7 newly wired Slice 3v RPC bindings
    const contractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const loadStart = contractSource.indexOf('load: {');
    expect(loadStart).toBeGreaterThan(-1);
    const loadBlock = contractSource.slice(loadStart, loadStart + 250);
    expect(loadBlock).toContain('week: oc.input(zLoadWeekInput).output(zLoadWeek)');

    const trackerStart = contractSource.indexOf('tracker: {');
    expect(trackerStart).toBeGreaterThan(-1);
    const trackerBlock = contractSource.slice(trackerStart, trackerStart + 700);
    expect(trackerBlock).toContain('list: oc.input(zTrackerList).output(zTrackerTerms)');
    expect(trackerBlock).toContain('add: oc.input(zTrackerAdd).output(zTrackerDone)');
    expect(trackerBlock).toContain('remove: oc.input(zTrackerRemove).output(zTrackerDone)');
    expect(trackerBlock).toContain('week: oc.input(zTrackerWeekInput).output(zTrackerWeek)');
    expect(trackerBlock).toContain('alertGet: oc.input(zTrackerAlertGet).output(zTrackerAlertState)');
    expect(trackerBlock).toContain('alertSet: oc.input(zTrackerAlertSet).output(zTrackerAlertState)');
  });
});

describe('Slice 3w: Today Hub, Morning/Weekly Digest Schedules & Calendar Read-Events contract sync (#9769)', () => {
  it('locks constants, request builders, and response sanitizers against kernel-contract schemas', async () => {
    const contract = await loadContract();

    expect(MORNING_DEFAULT_MINUTE).toBe(contract.MORNING_DEFAULT_MINUTE);
    expect(WEEKLY_DEFAULT_MINUTE).toBe(contract.WEEKLY_DEFAULT_MINUTE);
    expect([...MORNING_CONTENT_MODES]).toEqual([...contract.MORNING_CONTENT_MODES]);

    const EVENT_ID = '00000000-0000-4000-8000-000000000981';
    const CONN_ID = '00000000-0000-4000-8000-000000000982';
    const PREV_MEETING_ID = '00000000-0000-4000-8000-000000000983';

    // 1. meetings.today.facts
    expect(contract.zBriefEmpty.safeParse({}).success).toBe(true);
    const todayRaw = {
      enabled: true,
      totalMinutes: 90,
      items: [
        {
          event: {
            id: EVENT_ID,
            title: 'Hop giao ban sang',
            startsAt: '2026-12-18T02:00:00.000Z',
            endsAt: '2026-12-18T03:30:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/abc-defg-hij',
            invitees: 4,
            meetingId: null,
          },
          brief: {
            previous: {
              meetingId: PREV_MEETING_ID,
              title: 'Hop tuan truoc',
              startedAt: '2026-12-11T02:00:00.000Z',
            },
            decisions: ['Chot ke hoach quy 1'],
            items: [],
            customer: null,
            deals: [],
            supplier: null,
            receivable: null,
            sign: null,
            empty: false,
          },
        },
      ],
      moreEvents: true,
      briefsFor: 20,
    };
    expect(contract.zMeetingsTodayFacts.safeParse(todayRaw).success).toBe(true);
    const todaySanitized = sanitizeMeetingsTodayFacts(todayRaw);
    expect(todaySanitized).not.toBeNull();
    expect(todaySanitized?.enabled).toBe(true);
    expect(todaySanitized?.totalMinutes).toBe(90);
    expect(todaySanitized?.items).toHaveLength(1);
    expect(todaySanitized?.moreEvents).toBe(true);
    expect(todaySanitized?.briefsFor).toBe(20);

    // 2. meetings.morning.get & meetings.morning.set
    expect(contract.zMorningEmpty.safeParse({}).success).toBe(true);
    const morningDefaultPayload = buildMorningSetPayload({
      enabled: true,
      minute: 420,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'vi',
      content: 'count',
      vyLines: true,
    });
    expect(morningDefaultPayload.vyLines).toBe(false);
    expect(contract.zMorningSet.safeParse(morningDefaultPayload).success).toBe(true);

    const morningFullVyPayload = buildMorningSetPayload({
      enabled: true,
      minute: 450,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'en',
      content: 'full',
      vyLines: true,
    });
    expect(morningFullVyPayload.vyLines).toBe(true);
    expect(contract.zMorningSet.safeParse(morningFullVyPayload).success).toBe(true);

    // Server Zod refine rejects vyLines=true with content=count when enabled
    expect(
      contract.zMorningSet.safeParse({
        enabled: true,
        minute: 420,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        content: 'count',
        vyLines: true,
      }).success,
    ).toBe(false);

    expect(
      contract.zMorningState.safeParse(
        sanitizeMorningNoticeState({
          enabled: true,
          minute: 450,
          timeZone: 'Asia/Ho_Chi_Minh',
          language: 'vi',
          content: 'full',
          vyLines: true,
        }),
      ).success,
    ).toBe(true);

    // 3. meetings.weekly.get & meetings.weekly.set
    expect(contract.zWeeklyEmpty.safeParse({}).success).toBe(true);
    expect(
      contract.zWeeklySet.safeParse(
        buildWeeklySetPayload({
          enabled: true,
          minute: 480,
          timeZone: 'Asia/Ho_Chi_Minh',
          language: 'vi',
        }),
      ).success,
    ).toBe(true);
    expect(
      contract.zWeeklyState.safeParse(
        sanitizeWeeklyNoticeState({
          enabled: true,
          minute: 480,
          timeZone: 'Asia/Ho_Chi_Minh',
          language: 'en',
        }),
      ).success,
    ).toBe(true);

    // 4. calendar.connections
    const connectionsRaw = [
      {
        id: CONN_ID,
        provider: 'google',
        displayName: 'owner@example.com',
        status: 'active',
        statusReason: null,
        lastSyncedAt: '2026-12-18T01:00:00.000Z',
        writeBack: false,
        canWriteBack: true,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const sanitizedConnections = sanitizeCalendarConnections(connectionsRaw);
    expect(sanitizedConnections).toHaveLength(1);
    expect(contract.zCalendarConnectionView.safeParse(sanitizedConnections[0]).success).toBe(true);

    // 5. meetings.agenda.setReadEvents
    const readEventsBuilt = buildAgendaSetReadEventsPayload({
      connectionId: CONN_ID,
      enabled: true,
    });
    expect(readEventsBuilt.ok).toBe(true);
    if (readEventsBuilt.ok) {
      expect(contract.zAgendaSetReadEvents.safeParse(readEventsBuilt.payload).success).toBe(true);
    }
    const readEventsSet = sanitizeAgendaReadEventsSet({
      connectionId: CONN_ID,
      readEvents: true,
    });
    expect(readEventsSet).not.toBeNull();
    expect(contract.zAgendaReadEventsSet.safeParse(readEventsSet).success).toBe(true);

    // Lock contract source to confirm all 7 wired Slice 3w RPC bindings
    const meetingsContractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    const coreContractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-core.ts'),
      'utf8',
    );
    expect(meetingsContractSource).toContain('facts: oc.input(zBriefEmpty).output(zMeetingsTodayFacts)');
    expect(meetingsContractSource).toContain('get: oc.input(zMorningEmpty).output(zMorningState)');
    expect(meetingsContractSource).toContain('set: oc.input(zMorningSet).output(zMorningState)');
    expect(meetingsContractSource).toContain('get: oc.input(zWeeklyEmpty).output(zWeeklyState)');
    expect(meetingsContractSource).toContain('set: oc.input(zWeeklySet).output(zWeeklyState)');
    expect(meetingsContractSource).toContain('setReadEvents: oc.input(zAgendaSetReadEvents).output(zAgendaReadEventsSet)');
    expect(coreContractSource).toContain('connections: oc.output(z.array(zCalendarConnectionView))');
  });
});

describe('Slice 3x: Bilingual Minutes, Reader Catch-Up & Recorder Polish contract sync (#9775)', () => {
  it('locks all 11 RPC schemas, constants, payload builders, sanitizers, and contract bindings', async () => {
    const contract = await loadContract();

    // Constants parity
    expect(MEETING_PLACE_MAX).toBe(contract.MEETING_PLACE_MAX);
    expect(VOICE_CUES_MAX).toBe(contract.VOICE_CUES_MAX);
    expect(CATCH_UP_LINES_MAX).toBe(contract.CATCH_UP_LINES_MAX);
    expect(CATCH_UP_LINE_MIN).toBe(contract.CATCH_UP_LINE_MIN);
    expect(CATCH_UP_LINE_MAX).toBe(contract.CATCH_UP_LINE_MAX);
    expect(CATCH_UP_YOUR_ITEMS_MAX).toBe(contract.CATCH_UP_YOUR_ITEMS_MAX);
    expect([...TRANSLATION_STAGES]).toEqual([...contract.TRANSLATION_STAGES]);
    expect([...TRANSLATION_TARGETS]).toEqual([...contract.TRANSLATION_TARGETS]);
    expect([...TRANSLATION_FLAGGED_TARGETS]).toEqual([...contract.TRANSLATION_FLAGGED_TARGETS]);
    expect([...TRANSLATION_STATES]).toEqual([...contract.TRANSLATION_STATES]);
    expect([...TRANSLATION_CODES]).toEqual([...contract.TRANSLATION_CODES]);
    expect(TRANSLATION_SEGMENTS_MAX).toBe(contract.TRANSLATION_SEGMENTS_MAX);
    expect(TRANSLATION_SEGMENT_TEXT_MAX).toBe(contract.TRANSLATION_SEGMENT_TEXT_MAX);

    const ITEM_ID = '00000000-0000-4000-8000-000000000991';
    const TASK_ID = '00000000-0000-4000-8000-000000000992';
    const RUN_ID = '00000000-0000-4000-8000-000000000993';
    const HASH_64 = 'a'.repeat(64);

    // 1. meetings.setPlace
    const setPlaceBuilt = buildMeetingSetPlacePayload({
      meetingId: MEETING_ID,
      place: 'Phòng họp A, tầng 3',
      basedOn: '2026-12-18T05:00:00.123456Z',
    });
    expect(setPlaceBuilt.ok).toBe(true);
    if (setPlaceBuilt.ok) {
      expect(contract.zMeetingSetPlace.safeParse(setPlaceBuilt.payload).success).toBe(true);
    }
    const clearPlaceBuilt = buildMeetingSetPlacePayload({
      meetingId: MEETING_ID,
      place: '   ',
    });
    expect(clearPlaceBuilt.ok).toBe(true);
    if (clearPlaceBuilt.ok) {
      expect(clearPlaceBuilt.payload.place).toBeNull();
      expect(contract.zMeetingSetPlace.safeParse(clearPlaceBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zMeetingPlaceSet.safeParse(
        sanitizeMeetingPlaceSet({ meetingId: MEETING_ID, place: 'Phòng họp A' }),
      ).success,
    ).toBe(true);
    expect(
      contract.zMeetingPlaceSet.safeParse(
        sanitizeMeetingPlaceSet({ meetingId: MEETING_ID, place: null }),
      ).success,
    ).toBe(true);

    // 2. meetings.voiceCue.draft
    const voiceCueBuilt = buildVoiceCueDraftInput(MEETING_ID);
    expect(voiceCueBuilt.ok).toBe(true);
    if (voiceCueBuilt.ok) {
      expect(contract.zVoiceCueDraft.safeParse(voiceCueBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zVoiceCueDrafted.safeParse(
        sanitizeVoiceCueDrafted(
          { meetingId: MEETING_ID, found: 3, created: 2, duplicate: 1, empty: 0, full: 0 },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 3. meetings.catchUp.status & meetings.catchUp.write
    expect(
      contract.zCatchUpStatus.safeParse(
        sanitizeCatchUpStatus(
          {
            meetingId: MEETING_ID,
            available: true,
            reason: null,
            yourItems: [
              {
                itemId: ITEM_ID,
                title: 'Gửi báo giá cuối',
                who: 'Minh An',
                when: 'thứ Sáu',
                whenDate: '2026-12-20',
                status: 'suggested',
                taskId: TASK_ID,
                matchedBy: 'user_id',
              },
            ],
            estimate: { inputTokens: 1800, outputTokens: 350, cost: '0.0042' },
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);
    expect(
      contract.zCatchUpAnswer.safeParse(
        sanitizeCatchUpAnswer({
          state: 'written',
          errorCode: null,
          lines: [
            { text: 'Nhóm đã chốt giá gói tiêu chuẩn.', cite: { kind: 'decision', index: 1 } },
            { text: 'Bạn cần gửi báo giá cuối trước thứ Sáu.', cite: { kind: 'item', itemId: ITEM_ID } },
          ],
          dropped: 1,
        }),
      ).success,
    ).toBe(true);

    // 4. meetings.translation.{status,translate,get,source}
    const transRefBuilt = buildTranslationRefInput({
      meetingId: MEETING_ID,
      stage: 'published',
      to: 'en',
    });
    expect(transRefBuilt.ok).toBe(true);
    if (transRefBuilt.ok) {
      expect(contract.zTranslationRef.safeParse(transRefBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zTranslationStatus.safeParse(
        sanitizeTranslationStatus(
          {
            meetingId: MEETING_ID,
            stage: 'published',
            enabled: true,
            reason: null,
            from: 'vi',
            to: 'en',
            targets: ['en', 'ja'],
            estimate: { inputTokens: 1200, outputTokens: 900, cost: '0.0031' },
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);
    expect(
      contract.zTranslated.safeParse(
        sanitizeTranslatedResult(
          { meetingId: MEETING_ID, stage: 'published', runId: RUN_ID, state: 'ready', errorCode: null },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);
    expect(
      contract.zTranslations.safeParse(
        sanitizeTranslations(
          {
            meetingId: MEETING_ID,
            translations: [
              {
                stage: 'published',
                from: 'vi',
                to: 'en',
                stale: false,
                createdAt: '2026-12-18T05:00:00.000Z',
                segments: [
                  { key: 'summary', text: 'Quarterly planning recap.', state: 'ok', codes: [] },
                  { key: 'decision:0', text: 'Approve standard plan.', state: 'warn', codes: ['NUMBER_DROPPED'] },
                  { key: `item:${ITEM_ID}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
                ],
              },
            ],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);
    const sourceSample = sanitizeTranslationSource({
      meetingId: MEETING_ID,
      stage: 'published',
      from: 'vi',
      to: 'en',
      hash: HASH_64,
      segments: [
        { key: 'summary', text: 'Tóm tắt kế hoạch quý.' },
        { key: 'decision:0', text: 'Chốt gói tiêu chuẩn.' },
        { key: `item:${ITEM_ID}`, text: 'Gửi báo giá cuối.' },
      ],
    });
    expect(sourceSample).not.toBeNull();
    expect(contract.zTranslationSource.safeParse(sourceSample).success).toBe(true);

    // 5. meetings.minutesVersion.{get,publish,unpublish}
    expect(
      contract.zMinutesVersions.safeParse(
        sanitizeMinutesVersions(
          {
            meetingId: MEETING_ID,
            from: 'vi',
            versions: [
              {
                language: 'en',
                publishedAt: '2026-12-18T05:10:00.000Z',
                segments: [
                  { key: 'summary', text: 'Quarterly planning recap.' },
                  { key: 'decision:0', text: 'Approve standard plan.' },
                  { key: `item:${ITEM_ID}`, text: 'Send final quote.' },
                ],
              },
            ],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    const publishBuilt = buildMinutesVersionPublishPayload({
      meetingId: MEETING_ID,
      language: 'en',
      hash: HASH_64,
      runId: RUN_ID,
      sourceSegments: sourceSample!.segments,
      draft: {
        summary: 'Quarterly planning recap.',
        'decision:0': 'Approve standard plan.',
        [`item:${ITEM_ID}`]: 'Send final quote.',
      },
    });
    expect(publishBuilt.ok).toBe(true);
    if (publishBuilt.ok) {
      expect(contract.zMinutesVersionPublish.safeParse(publishBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zMinutesVersionPublished.safeParse(
        sanitizeMinutesVersionPublished({ meetingId: MEETING_ID, language: 'en', segments: 3 }),
      ).success,
    ).toBe(true);

    const unpublishBuilt = buildMinutesVersionUnpublishPayload({
      meetingId: MEETING_ID,
      language: 'en',
    });
    expect(unpublishBuilt.ok).toBe(true);
    if (unpublishBuilt.ok) {
      expect(contract.zMinutesVersionUnpublish.safeParse(unpublishBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zMinutesVersionUnpublished.safeParse(
        sanitizeMinutesVersionUnpublished({ meetingId: MEETING_ID, language: 'en', removed: true }),
      ).success,
    ).toBe(true);

    // Lock contract source to confirm all 11 Slice 3x RPC bindings
    const meetingsContractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    expect(meetingsContractSource).toContain('setPlace: oc.input(zMeetingSetPlace).output(zMeetingPlaceSet)');
    expect(meetingsContractSource).toContain('draft: oc.input(zVoiceCueDraft).output(zVoiceCueDrafted)');
    expect(meetingsContractSource).toContain('status: oc.input(zMeetingRef).output(zCatchUpStatus)');
    expect(meetingsContractSource).toContain('write: oc.input(zMeetingRef).output(zCatchUpAnswer)');
    expect(meetingsContractSource).toContain('status: oc.input(zTranslationRef).output(zTranslationStatus)');
    expect(meetingsContractSource).toContain('translate: oc.input(zTranslationRef).output(zTranslated)');
    expect(meetingsContractSource).toContain('get: oc.input(zMeetingRef).output(zTranslations)');
    expect(meetingsContractSource).toContain('source: oc.input(zTranslationRef).output(zTranslationSource)');
    expect(meetingsContractSource).toContain('get: oc.input(zMeetingRef).output(zMinutesVersions)');
    expect(meetingsContractSource).toContain('publish: oc.input(zMinutesVersionPublish).output(zMinutesVersionPublished)');
    expect(meetingsContractSource).toContain('unpublish: oc.input(zMinutesVersionUnpublish).output(zMinutesVersionUnpublished)');
  });

  it('keeps Slice 3y Overdue Reminder, Speaking Style, Org Glossary & Org Minutes Links synced with @ludy/kernel-contract (#9817)', async () => {
    const contract = await import(
      pathToFileURL(join(REPO_ROOT, 'packages/kernel-contract/src/index.ts')).href
    );

    // Constants parity
    expect(REMINDER_ITEMS_MAX).toBe(contract.REMINDER_ITEMS_MAX);
    expect(REMINDER_MAX_CHARS).toBe(contract.MEETING_REMINDER_DRAFT_MAX);
    expect(REMINDER_GREETING_MAX).toBe(contract.REMINDER_GREETING_MAX);
    expect(REMINDER_CLOSING_MAX).toBe(contract.REMINDER_CLOSING_MAX);
    expect(REMINDER_WORDS_AI_STATES).toEqual(contract.REMINDER_WORDS_AI_STATES);
    expect(SPEAKING_STYLE_SPEAKERS_MAX).toBe(contract.SPEAKING_STYLE_SPEAKERS_MAX);
    expect(SPEAKING_STYLE_TOP).toBe(contract.SPEAKING_STYLE_TOP);
    expect(GLOSSARY_TERM_MAX).toBe(contract.GLOSSARY_TERM_MAX);
    expect(GLOSSARY_TERMS_MAX).toBe(contract.GLOSSARY_TERMS_MAX);
    expect(GLOSSARY_TERM_DIGITS_MAX).toBe(contract.GLOSSARY_TERM_DIGITS_MAX);
    expect(ORG_MINUTES_LINKS_MAX).toBe(contract.ORG_MINUTES_LINKS_MAX);

    const MEETING_ID = '00000000-0000-4000-8000-000000000971';
    const ITEM_ID = '00000000-0000-4000-8000-000000000972';
    const TERM_ID = '00000000-0000-4000-8000-000000000973';
    const LINK_ID = '00000000-0000-4000-8000-000000000974';

    // 1. meetings.reminder.overdueItems & meetings.reminder.words + pure draft/lateness parity
    for (const days of [0, 1, 3, 4, 10, 11, 45]) {
      expect(reminderLateOf(days)).toBe(contract.reminderLateOf(days));
    }

    const labels = {
      greeting: 'Chào anh/chị,',
      line: (title: string, due: string) => `Em xin nhắc việc "${title}" (hạn ${due}).`,
      closing: 'Anh/chị xem giúp em khi tiện nhé.',
    };
    expect(
      buildMeetingReminderDraft({ title: 'Gửi hợp đồng Q4', dueOn: '2026-12-01', labels }),
    ).toEqual(
      contract.buildMeetingReminderDraft({ title: 'Gửi hợp đồng Q4', dueOn: '2026-12-01', labels }),
    );
    expect(
      buildMeetingReminderDraft({ title: 'Invalid day', dueOn: '2026-02-30', labels }),
    ).toEqual(
      contract.buildMeetingReminderDraft({ title: 'Invalid day', dueOn: '2026-02-30', labels }),
    );

    expect(
      contract.zReminderOverdueItems.safeParse(
        sanitizeOverdueItems(
          {
            meetingId: MEETING_ID,
            items: [{ itemId: ITEM_ID, title: 'Gửi hợp đồng Q4', dueOn: '2026-12-01' }],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    const wordsInput = buildReminderWordsInput({ late: 'week', language: 'vi' });
    expect(wordsInput.ok).toBe(true);
    if (wordsInput.ok) {
      expect(contract.zReminderWordsAsk.safeParse(wordsInput.payload).success).toBe(true);
    }
    expect(
      contract.zReminderWording.safeParse(
        sanitizeReminderWording({
          ai: 'used',
          words: { greeting: 'Chào anh/chị,', closing: 'Cảm ơn anh/chị rất nhiều.' },
        }),
      ).success,
    ).toBe(true);
    expect(
      contract.zReminderWording.safeParse(sanitizeReminderWording({ ai: 'off', words: null }))
        .success,
    ).toBe(true);

    // 2. meetings.speakingStyle.get
    expect(contract.zSpeakingStyleInput.safeParse({ meetingId: MEETING_ID }).success).toBe(true);
    expect(
      contract.zSpeakingStyle.safeParse(
        sanitizeSpeakingStyle(
          {
            meetingId: MEETING_ID,
            stage: 'published',
            speakers: [
              {
                speaker: 'Minh An',
                seconds: 142.5,
                words: 310,
                wordsPerMinute: 131,
                fillerWords: 6,
                fillerShare: 6 / 310,
                fillerTop: [
                  { word: 'ờm', count: 4 },
                  { word: 'à', count: 2 },
                ],
                longestStretchSeconds: 38.2,
              },
              {
                speaker: 'Lan Chi',
                seconds: 6.4,
                words: 12,
                wordsPerMinute: null,
                fillerWords: 0,
                fillerShare: 0,
                fillerTop: [],
                longestStretchSeconds: 6.4,
              },
            ],
          },
          MEETING_ID,
        ),
      ).success,
    ).toBe(true);

    // 3. meetings.glossary.{list,add,update,remove} + glossaryTermProblem parity
    const termSamples = [
      '',
      'a'.repeat(GLOSSARY_TERM_MAX + 1),
      '1234',
      'user@example.com',
      'user\uFF20example.com',
      'https://example.test',
      'www.example.org',
      'Order 12345',
      'SKU 2026',
      'Ludy OS',
      'VAT 8%',
    ];
    for (const sample of termSamples) {
      const cleaned = cleanGlossaryTermText(sample);
      expect(glossaryTermProblem(cleaned) === null, `term=${sample}`).toBe(
        contract.glossaryTermProblem(cleaned) === null,
      );
    }

    expect(contract.zGlossaryList.safeParse({}).success).toBe(true);
    const addBuilt = buildGlossaryAddPayload('  Ludy\u200B  OS  ');
    expect(addBuilt.ok).toBe(true);
    if (addBuilt.ok) {
      expect(contract.zGlossaryAdd.safeParse(addBuilt.payload).success).toBe(true);
    }
    const updateBuilt = buildGlossaryUpdatePayload({ termId: TERM_ID, term: 'VAT 8%' });
    expect(updateBuilt.ok).toBe(true);
    if (updateBuilt.ok) {
      expect(contract.zGlossaryUpdate.safeParse(updateBuilt.payload).success).toBe(true);
    }
    const removeBuilt = buildGlossaryRemovePayload(TERM_ID);
    expect(removeBuilt.ok).toBe(true);
    if (removeBuilt.ok) {
      expect(contract.zGlossaryRemove.safeParse(removeBuilt.payload).success).toBe(true);
    }
    expect(
      contract.zGlossaryTerms.safeParse(
        sanitizeGlossaryTerms({
          terms: [
            {
              id: TERM_ID,
              term: 'Ludy OS',
              createdAt: '2026-12-18T05:00:00.000Z',
              updatedAt: '2026-12-18T05:00:00.000Z',
            },
          ],
        }),
      ).success,
    ).toBe(true);
    expect(contract.zGlossaryDone.safeParse(sanitizeGlossaryDone({ termId: TERM_ID })).success).toBe(
      true,
    );

    // 4. meetings.minutesLink.switch.set & meetings.minutesLink.orgList
    expect(
      contract.zMinutesLinkSwitch.safeParse(buildMinutesLinkSwitchSetPayload(true)).success,
    ).toBe(true);
    expect(contract.zOrgMinutesLinkListInput.safeParse({}).success).toBe(true);
    expect(
      contract.zOrgMinutesLinkList.safeParse(
        sanitizeOrgMinutesLinks({
          items: [
            {
              id: LINK_ID,
              meetingId: MEETING_ID,
              meetingTitle: 'Họp giao ban tuần',
              canOpenMeeting: true,
              createdByName: 'Minh An',
              createdAt: '2026-12-18T05:00:00.000Z',
              expiresAt: '2027-01-17T05:00:00.000Z',
              views: 3,
              firstViewedAt: '2026-12-18T06:00:00.000Z',
            },
            {
              id: '00000000-0000-4000-8000-000000000975',
              meetingId: '00000000-0000-4000-8000-000000000976',
              meetingTitle: null,
              canOpenMeeting: false,
              createdByName: 'Lan Chi',
              createdAt: '2026-12-18T05:10:00.000Z',
              expiresAt: '2027-01-17T05:10:00.000Z',
              views: null,
              firstViewedAt: null,
            },
          ],
        }),
      ).success,
    ).toBe(true);

    // Lock contract source to confirm all 9 Slice 3y RPC bindings
    const meetingsContractSource = readFileSync(
      join(REPO_ROOT, 'packages/kernel-contract/src/contract-meetings-notes.ts'),
      'utf8',
    );
    expect(meetingsContractSource).toContain('overdueItems: oc.input(zMeetingRef).output(zReminderOverdueItems)');
    expect(meetingsContractSource).toContain('words: oc.input(zReminderWordsAsk).output(zReminderWording)');
    expect(meetingsContractSource).toContain('speakingStyle: { get: oc.input(zSpeakingStyleInput).output(zSpeakingStyle) }');
    expect(meetingsContractSource).toContain('list: oc.input(zGlossaryList).output(zGlossaryTerms)');
    expect(meetingsContractSource).toContain('add: oc.input(zGlossaryAdd).output(zGlossaryDone)');
    expect(meetingsContractSource).toContain('update: oc.input(zGlossaryUpdate).output(zGlossaryDone)');
    expect(meetingsContractSource).toContain('remove: oc.input(zGlossaryRemove).output(zGlossaryDone)');
    expect(meetingsContractSource).toContain('set: oc.input(zMinutesLinkSwitch).output(zMinutesLinkSwitch)');
    expect(meetingsContractSource).toContain('orgList: oc.input(zOrgMinutesLinkListInput).output(zOrgMinutesLinkList)');
  });
});


describe('Slice 3z: Org Settings & Templates Governance contract sync (#9822)', () => {
  it('locks retention choices and settings constants', async () => {
    const modelPath = pathToFileURL(join(REPO_ROOT, 'packages/kernel-contract/src/meetings.ts'));
    const { MEETING_AUDIO_RETENTION_CHOICES, MEETING_VIDEO_RETENTION_CHOICES, MEETING_TEXT_RETENTION_CHOICES, } = await import(modelPath.href);
    const m = await import('../src/screens/meetings/slice3z-model.ts');
    
    expect([...m.MEETING_AUDIO_RETENTION_CHOICES].sort((a, b) => a - b)).toEqual([...MEETING_AUDIO_RETENTION_CHOICES].sort((a, b) => a - b));
    expect([...m.MEETING_VIDEO_RETENTION_CHOICES].sort((a, b) => a - b)).toEqual([...MEETING_VIDEO_RETENTION_CHOICES].sort((a, b) => a - b));
    expect([...m.MEETING_TEXT_RETENTION_CHOICES].sort((a, b) => a - b)).toEqual([...MEETING_TEXT_RETENTION_CHOICES].sort((a, b) => a - b));
    expect(m.meetingSettingsProblem({ audioRetentionDays: 30, videoRetentionDays: 7 })).toBeNull();
    expect(m.meetingSettingsProblem({ audioRetentionDays: 0, videoRetentionDays: 30 })).toBe('video_longer_than_audio');
  });

  it('locks template limits', async () => {
    const modelPath = pathToFileURL(join(REPO_ROOT, 'packages/kernel-contract/src/meeting-minutes-templates.ts'));
    const { TEMPLATE_NAME_MAX, SECTION_TITLE_MAX, SECTION_HINT_MAX, TEMPLATES_ACTIVE_MAX } = await import(modelPath.href);
    const modelPath2 = pathToFileURL(join(REPO_ROOT, 'packages/kernel-contract/src/meeting-templates.ts'));
    const { SECTIONS_MAX } = await import(modelPath2.href);
    const m = await import('../src/screens/meetings/slice3z-model.ts');
    
    expect(m.TEMPLATE_NAME_MAX).toBe(TEMPLATE_NAME_MAX);
    expect(m.SECTION_TITLE_MAX).toBe(SECTION_TITLE_MAX);
    expect(m.SECTION_HINT_MAX).toBe(SECTION_HINT_MAX);
    expect(m.TEMPLATES_ACTIVE_MAX).toBe(TEMPLATES_ACTIVE_MAX);
    expect(m.SECTIONS_MAX).toBe(SECTIONS_MAX);
    
    expect(m.cleanTemplateText(' a\n\r b ')).toBe('a b');
  });
});
