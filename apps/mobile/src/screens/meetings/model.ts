// SPDX-License-Identifier: AGPL-3.0-only
// Pure data model, minutes formatting, action-item acceptance state, and safe error classification for mobile Meetings (issue #4889, Slice 3a).

import { hashKey, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import {
  normalizeServerUrl,
  resolveWebAppOrigin,
  serverAllowed,
  type ServerPolicy,
} from '../../config.ts';
import {
  AUDIO_SKIP_SECONDS,
  clampAudioSeconds,
  type MeetingAudioErrorReason,
} from '../../platform/audio-player.ts';
import { formatDateShort, formatDateTimeShort, formatMoney, type Locale } from '../approvals/format.ts';
import {
  isAuthBlockingError,
  isLikelyNetworkError,
  readErrorCodeAndStatus,
} from '../approvals/model.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';

export type MeetingListItem = Awaited<ReturnType<LudyClient['meetings']['list']>>[number];
export type MeetingDetail = Awaited<ReturnType<LudyClient['meetings']['get']>>;
export type MeetingResults = Awaited<ReturnType<LudyClient['meetings']['results']['get']>>;
export type MeetingResultView = NonNullable<MeetingResults['published']>;
export type MeetingActionItem = MeetingResults['items'][number];
export type MeetingActionItemAccepted = Awaited<ReturnType<LudyClient['meetings']['actionItems']['accept']>>;
export type MeetingLinkTargets = Awaited<ReturnType<LudyClient['meetings']['linkTargets']>>;
export type MeetingLinkTargetOption = MeetingLinkTargets['projects'][number];
export type AgendaPrepResult = Awaited<ReturnType<LudyClient['meetings']['agenda']['prep']>>;
export type AgendaPrepItem = AgendaPrepResult['items'][number];
export type AgendaPrepActionItem = AgendaPrepItem['openActions'][number];
export type AgendaNextResult = Awaited<ReturnType<LudyClient['meetings']['agenda']['next']>>;
export type AgendaNextEvent = AgendaNextResult['events'][number];
export type AgendaListResult = Awaited<ReturnType<LudyClient['meetings']['agenda']['list']>>;
export type UpcomingAgendaEvent = AgendaListResult['events'][number];
export type OpenActionItemsInput = Parameters<LudyClient['meetings']['actionItems']['openList']>[0];
export type OpenActionItemsResult = Awaited<ReturnType<LudyClient['meetings']['actionItems']['openList']>>;
export type OpenActionItemRow = OpenActionItemsResult['rows'][number];
export type OpenActionOwnerScope = NonNullable<OpenActionItemsInput['ownerScope']>;
export type OpenActionItemDismissed = Awaited<ReturnType<LudyClient['meetings']['actionItems']['dismiss']>>;
export type OpenFocusAsk = Parameters<LudyClient['meetings']['openFocus']['pick']>[0];
export type OpenFocusAnswer = Awaited<ReturnType<LudyClient['meetings']['openFocus']['pick']>>;
export type OpenFocusWhy = NonNullable<OpenFocusAnswer['why']>;
export type DigestAsk = Parameters<LudyClient['meetings']['digest']['facts']>[0];
export type DigestDays = NonNullable<DigestAsk['days']>;
export type DigestFacts = Awaited<ReturnType<LudyClient['meetings']['digest']['facts']>>;
export type DigestMeeting = DigestFacts['meetings'][number];
export type DigestStatus = Awaited<ReturnType<LudyClient['meetings']['digest']['status']>>;
export type DigestAnswer = Awaited<ReturnType<LudyClient['meetings']['digest']['recap']>>;
export type MeetingSearchInput = Parameters<LudyClient['meetings']['search']>[0];
export type MeetingSearchResult = Awaited<ReturnType<LudyClient['meetings']['search']>>;
export type MeetingSearchHit = MeetingSearchResult['hits'][number];
export type MeetingTranscript = Awaited<ReturnType<LudyClient['meetings']['transcript']['get']>>;
export type MeetingTranscriptSegment = MeetingTranscript['segments'][number];
export type MeetingTranscriptCorrectInput = Parameters<LudyClient['meetings']['transcript']['correct']>[0];
export type MeetingTranscriptCorrected = Awaited<ReturnType<LudyClient['meetings']['transcript']['correct']>>;
type MeetingTranscriptWordMatchesInput = Parameters<LudyClient['meetings']['transcript']['wordMatches']>[0];
export type MeetingTranscriptWordMatches = Awaited<ReturnType<LudyClient['meetings']['transcript']['wordMatches']>>;
export type MeetingTranscriptWordMatch = MeetingTranscriptWordMatches['matches'][number];
type MeetingTranscriptReplaceWordInput = Parameters<LudyClient['meetings']['transcript']['replaceWord']>[0];
export type MeetingTranscriptWordReplaced = Awaited<ReturnType<LudyClient['meetings']['transcript']['replaceWord']>>;
export type MeetingTranscriptWordLookalikesStatus = Awaited<
  ReturnType<LudyClient['meetings']['transcript']['wordLookalikesStatus']>
>;
type MeetingTranscriptWordLookalikesInput = Parameters<
  LudyClient['meetings']['transcript']['wordLookalikes']
>[0];
export type MeetingTranscriptWordLookalikesAnswer = Awaited<
  ReturnType<LudyClient['meetings']['transcript']['wordLookalikes']>
>;
export type MeetingTranscriptWordLookalike = MeetingTranscriptWordLookalikesAnswer['suggestions'][number];
export type MeetingRedactionCandidates = Awaited<ReturnType<LudyClient['meetings']['transcript']['redactCandidates']>>;
export type MeetingRedactionCandidate = MeetingRedactionCandidates['candidates'][number];
export type MeetingRedactionSurface = MeetingRedactionCandidate['surface'];
export type MeetingRedactionKind = MeetingRedactionCandidate['kind'];
export type MeetingRedactionInput = Parameters<LudyClient['meetings']['transcript']['redact']>[0];
export type MeetingRedactionSelection = MeetingRedactionInput['items'][number];
export type MeetingTranscriptRedacted = Awaited<ReturnType<LudyClient['meetings']['transcript']['redact']>>;
export type MinutesLinkItems = Awaited<ReturnType<LudyClient['meetings']['minutesLink']['list']>>;
export type MinutesLinkItem = MinutesLinkItems['items'][number];
export type MinutesLinkCreated = Awaited<ReturnType<LudyClient['meetings']['minutesLink']['create']>>;
export type MinutesLinkRevoked = Awaited<ReturnType<LudyClient['meetings']['minutesLink']['revoke']>>;
export type MinutesLinkSwitch = Awaited<ReturnType<LudyClient['meetings']['minutesLink']['switch']['get']>>;
export type MeetingResultSaveInput = Parameters<LudyClient['meetings']['results']['saveSummary']>[0];
export type MeetingResultSaved = Awaited<ReturnType<LudyClient['meetings']['results']['saveSummary']>>;
export type MeetingSummaryStatus = Awaited<ReturnType<LudyClient['meetings']['results']['summaryStatus']>>;
export type MeetingSummarized = Awaited<ReturnType<LudyClient['meetings']['results']['summarize']>>;
export type MeetingSummaryCopied = Awaited<ReturnType<LudyClient['meetings']['results']['copySummary']>>;
export type MeetingNotes = Awaited<ReturnType<LudyClient['meetings']['results']['notesGet']>>;
export type MeetingNotesSaveInput = Parameters<LudyClient['meetings']['results']['notesSave']>[0];
export type MeetingNotesSaved = Awaited<ReturnType<LudyClient['meetings']['results']['notesSave']>>;
export type MeetingNotesEnhanced = Awaited<ReturnType<LudyClient['meetings']['results']['enhance']>>;
export type MeetingNotesPreview = Awaited<ReturnType<LudyClient['meetings']['results']['enhancePreview']>>;
export type MeetingChapters = Awaited<ReturnType<LudyClient['meetings']['results']['chaptersGet']>>;
export type MeetingChapter = MeetingChapters['published'][number];
export type MeetingChaptersSaveInput = Parameters<LudyClient['meetings']['results']['chaptersSave']>[0];
export type MeetingChaptersSaved = Awaited<ReturnType<LudyClient['meetings']['results']['chaptersSave']>>;
export type MeetingChaptersStatus = Awaited<ReturnType<LudyClient['meetings']['results']['chaptersStatus']>>;
export type MeetingChaptersRunResult = Awaited<ReturnType<LudyClient['meetings']['results']['chaptersRun']>>;
export type MeetingChaptersCopied = Awaited<ReturnType<LudyClient['meetings']['results']['chaptersCopy']>>;
export type DecisionRegisterInput = Parameters<LudyClient['meetings']['decisions']['list']>[0];
export type DecisionRegister = Awaited<ReturnType<LudyClient['meetings']['decisions']['list']>>;
export type DecisionRegisterRow = DecisionRegister['rows'][number];
export type MeetingContextHistory = Awaited<ReturnType<LudyClient['meetings']['series']['contextHistory']>>;
export type MeetingSeriesOpenItems = Awaited<ReturnType<LudyClient['meetings']['series']['openItems']>>;
type MeetingSeriesSetInput = Parameters<LudyClient['meetings']['series']['set']>[0];
export type MeetingSeriesSetResult = Awaited<ReturnType<LudyClient['meetings']['series']['set']>>;
export type MeetingContextHistoryScope = MeetingContextHistory['scopes'][number];
export type MeetingContextHistoryMeeting = MeetingContextHistory['meetings'][number];
export type ContextHistoryScopeKind = MeetingContextHistoryScope['kind'];
export type SeriesOpenItem = MeetingContextHistoryMeeting['openItems'][number];
export type MeetingTranscriptDownloadResult = Awaited<ReturnType<LudyClient['meetings']['transcript']['download']>>;
export type MeetingDraftReviewed = Awaited<ReturnType<LudyClient['meetings']['results']['review']>>;
export type MeetingResultPublished = Awaited<ReturnType<LudyClient['meetings']['results']['publish']>>;
export type MeetingAskStatus = Awaited<ReturnType<LudyClient['meetings']['ask']['status']>>;
export type MeetingAskAnswer = Awaited<ReturnType<LudyClient['meetings']['ask']['ask']>>;
export type MeetingAskLines = Awaited<ReturnType<LudyClient['meetings']['ask']['lines']>>;
type MeetingChatRecapWriteInput = Parameters<LudyClient['meetings']['chatRecap']['write']>[0];
export type MeetingChatRecapStatus = Awaited<ReturnType<LudyClient['meetings']['chatRecap']['status']>>;
export type MeetingChatRecapAnswer = Awaited<ReturnType<LudyClient['meetings']['chatRecap']['write']>>;
export type MeetingFollowupDraftAsk = Parameters<LudyClient['meetings']['followup']['draft']>[0];
export type MeetingFollowupDraft = Awaited<ReturnType<LudyClient['meetings']['followup']['draft']>>;
export type MeetingFollowupRecipient = MeetingFollowupDraft['recipients'][number];
export type MeetingFollowupFacts = MeetingFollowupDraft['facts'];
export type MeetingFollowupStage = NonNullable<MeetingFollowupDraftAsk['stage']>;
export type MeetingFollowupLanguage = MeetingFollowupDraft['lang'];
export type MeetingFollowupWordingAsk = Parameters<LudyClient['meetings']['followup']['wording']>[0];
export type MeetingFollowupWording = Awaited<ReturnType<LudyClient['meetings']['followup']['wording']>>;
export type MeetingFollowupNoteStatus = Awaited<ReturnType<LudyClient['meetings']['followup']['noteStatus']>>;
export type MeetingFollowupNoteAsk = Parameters<LudyClient['meetings']['followup']['note']>[0];
export type MeetingFollowupNoteAnswer = Awaited<ReturnType<LudyClient['meetings']['followup']['note']>>;
export type MeetingFollowupSendCall = Parameters<LudyClient['meetings']['followup']['send']>[0];
export type MeetingFollowupStyle = NonNullable<MeetingFollowupSendCall['style']>;
export type MeetingFollowupSent = Awaited<ReturnType<LudyClient['meetings']['followup']['send']>>;
export type MeetingFollowupReplies = Awaited<ReturnType<LudyClient['meetings']['followup']['replies']>>;
export type MeetingFollowupReplyStatus = Awaited<ReturnType<LudyClient['meetings']['followup']['replyStatus']>>;
export type MeetingFollowupReplyCheckAnswer = Awaited<ReturnType<LudyClient['meetings']['followup']['replyCheck']>>;
export type MeetingSpeakerSuggestions = Awaited<ReturnType<LudyClient['meetings']['results']['speakerSuggestions']>>;
export type MeetingSpeakerSuggestion = MeetingSpeakerSuggestions['suggestions'][number];
export type MeetingSpeakerNamed = Awaited<ReturnType<LudyClient['meetings']['results']['nameSpeaker']>>;
export type ActionItemCreateInput = Parameters<LudyClient['meetings']['actionItems']['create']>[0];
export type ActionItemCreated = Awaited<ReturnType<LudyClient['meetings']['actionItems']['create']>>;
export type ActionItemEditInput = Parameters<LudyClient['meetings']['actionItems']['edit']>[0];
export type ActionItemEdited = Awaited<ReturnType<LudyClient['meetings']['actionItems']['edit']>>;
export type ActionItemDeleted = Awaited<ReturnType<LudyClient['meetings']['actionItems']['delete']>>;
export type MeetingRenamed = Awaited<ReturnType<LudyClient['meetings']['rename']>>;
export type MinutesTemplatesResult = Awaited<ReturnType<LudyClient['meetings']['template']['list']>>;
export type MinutesTemplateView = MinutesTemplatesResult['templates'][number];
export type MeetingTemplateSetInput = Parameters<LudyClient['meetings']['setTemplate']>[0];
export type MeetingTemplateSetDone = Awaited<ReturnType<LudyClient['meetings']['setTemplate']>>;
export type MeetingReaderResult = Awaited<ReturnType<LudyClient['meetings']['readers']['add']>>;
export type MeetingDeleted = Awaited<ReturnType<LudyClient['meetings']['delete']>>;
export type MeetingLink = Awaited<ReturnType<LudyClient['meetings']['links']['list']>>[number];
export type MeetingLinkKind = MeetingLink['kind'];
export type MeetingAddableLinkKind = 'party' | 'deal' | 'project';
export type MeetingLinkAddInput = Parameters<LudyClient['meetings']['links']['add']>[0];
export type MeetingLinkRemoveInput = Parameters<LudyClient['meetings']['links']['remove']>[0];
export type MeetingLinkRemoved = Awaited<ReturnType<LudyClient['meetings']['links']['remove']>>;
export type MeetingLinkSuggested = Awaited<ReturnType<LudyClient['meetings']['links']['suggest']>>;
export type MeetingSuggestedParty = MeetingLinkSuggested['parties'][number];
export type MeetingSuggestedDeal = MeetingLinkSuggested['deals'][number];
export type MeetingPartyChoice = Awaited<ReturnType<LudyClient['crm']['parties']['search']>>[number];
export type MeetingLabelsResult = Awaited<ReturnType<LudyClient['meetings']['label']['list']>>;
export type MeetingLabelItem = MeetingLabelsResult['labels'][number];
export type MeetingLabelAdded = Awaited<ReturnType<LudyClient['meetings']['label']['add']>>;
export type MeetingLabelRemoved = Awaited<ReturnType<LudyClient['meetings']['label']['remove']>>;
export type OrgSummary = Awaited<ReturnType<LudyClient['org']['get']>>;
export type OrgMemberSummary = OrgSummary['members'][number];
export type MeetingSummaryTemplate = MeetingDetail['summaryTemplate'];
export type MinutesTemplateCopy = NonNullable<MeetingDetail['minutesTemplate']>;
export type TemplateSectionDef = MinutesTemplateCopy['sections'][number];
export type ChartResult = Awaited<ReturnType<LudyClient['chart']['get']>>;
export type ChartPosition = ChartResult['positions'][number];
export type MeetingVisibility = MeetingListItem['visibility'];
export type MeetingStatus = MeetingListItem['status'];
export type MeetingSeatOption = { id: string; title: string };

export const MEETINGS_PAGE_LIMIT = 20;
export const MEETING_SEARCH_MIN = 2;
export const MEETING_SEARCH_MAX = 200;
export const MEETING_SEARCH_HITS_MAX = 200;
export const MEETING_SEARCH_PAGE_MAX = 50;
export const MEETING_SEARCH_PAGE_LIMIT = 20;
export const TRANSCRIPT_WINDOW_DEFAULT = 80;
export const TRANSCRIPT_WINDOW_STEP = 60;
export const MINUTES_PAGE_PATH = '/-/minutes';
export const MINUTES_LINK_DAYS = 30;
export const MINUTES_LINKS_MAX = 10;
export const MINUTES_LINK_STATES = ['live', 'expired', 'revoked'] as const;
export const MINUTES_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const MEETING_TITLE_MAX = 200;
export const ACTION_ITEM_TITLE_MAX = 300;
export const ACTION_ITEM_TEXT_MAX = 200;
export const ITEMS_PER_MEETING_MAX = 100;
export const MAX_BULK_ACCEPT_ITEMS = 100;
export const AGENDA_PREP_MAX_ITEMS = 5;
export const AGENDA_LIST_MAX = 50;
export const UPCOMING_AGENDA_PREVIEW_LIMIT = 3;
export const AGENDA_PREP_DECISIONS_MAX = 3;
export const AGENDA_PREP_ACTIONS_MAX = 3;
export const AGENDA_PREP_LINE_MAX = 140;
export const MEETING_LINK_KINDS = ['party', 'deal', 'calendar_event', 'project'] as const;
export const MEETING_ADDABLE_LINK_KINDS = ['party', 'deal', 'project'] as const;
export const MEETING_LINK_SUGGEST_MAX = 5;
export const MEETING_LINK_TARGETS_MAX = 20;
export const PARTY_SEARCH_LIMIT = 20;
export const PARTY_SEARCH_QUERY_MAX = 100;
export const PARTY_SEARCH_MIN_CHARS = 2;
export const MAX_DEAL_LOOKUP_PARTIES = 5;
export const MAX_LINKABLE_PROJECTS = 50;
export const MEETING_LABELS_MAX = 5;
export const MEETING_LABEL_LENGTH_MAX = 40;
export const MAX_ORG_LABEL_SUGGESTIONS = 12;
export const OPEN_ACTIONS_PAGE_LIMIT = 30;
export const OPEN_ACTIONS_OFFSET_MAX = 1000;
export const OPEN_ACTIONS_SEARCH_MAX = 200;
export const OPEN_ACTIONS_WORDS_MAX = 8;
export const OPEN_ACTION_OWNER_SCOPES: readonly OpenActionOwnerScope[] = ['all', 'mine', 'unassigned'] as const;
export const OPEN_FOCUS_ROWS_MAX = 50;
export const OPEN_FOCUS_PICKS_MAX = 5;
export const OPEN_FOCUS_WHY: readonly OpenFocusWhy[] = [
  'off',
  'forbidden',
  'paused',
  'budget',
  'busy',
  'failed',
  'unusable',
] as const;
export const DIGEST_DAYS: readonly DigestDays[] = [7, 14, 30] as const;
export const DIGEST_MEETINGS_MAX = 50;
export const DIGEST_DECISIONS_MAX = 30;
export const DIGEST_ITEMS_MAX = 30;
export const DIGEST_LINES_MAX = DIGEST_DECISIONS_MAX + DIGEST_ITEMS_MAX;
export const RESULT_SUMMARY_MAX = 8000;
export const RESULT_DECISION_MAX = 500;
export const RESULT_DECISIONS_MAX = 50;
export const SECTION_TEXT_MAX = 1200;
export const SECTIONS_MAX = 8;
export const ASK_QUESTION_MIN = 6;
export const ASK_QUESTION_MAX = 300;
export const TRANSCRIPT_SPEAKER_MAX = 80;
export const TRANSCRIPT_TEXT_MAX = 4000;
export const REDACTION_KINDS = ['email', 'phone', 'national_id', 'tax_code', 'bank_account'] as const;
export const REDACTION_MARK_BY_KIND: Readonly<Record<MeetingRedactionKind, string>> = Object.freeze({
  email: '[đã ẩn: email]',
  phone: '[đã ẩn: số điện thoại]',
  national_id: '[đã ẩn: CCCD]',
  tax_code: '[đã ẩn: mã số thuế]',
  bank_account: '[đã ẩn: số tài khoản]',
});
export const REDACTION_SURFACES = [
  'transcript_segment.text',
  'transcript_segment.speaker_label',
  'meeting_result.summary',
  'meeting_result.decision',
  'action_item.title',
  'action_item.who_drafted',
  'action_item.when_drafted',
  'meeting_chapter.title',
  'meeting.title',
  'meeting.place',
  'meeting_note.body',
  'meeting_label.label',
] as const;
export const REDACTION_SURFACE_ORDER: readonly MeetingRedactionSurface[] = [
  'meeting.title',
  'transcript_segment.text',
  'transcript_segment.speaker_label',
  'meeting_result.summary',
  'meeting_result.decision',
  'action_item.title',
  'action_item.who_drafted',
  'action_item.when_drafted',
  'meeting_chapter.title',
  'meeting.place',
  'meeting_note.body',
  'meeting_label.label',
];
export const REDACTION_CANDIDATES_MAX = 2000;
export const REDACTION_SELECTIONS_MAX = 500;
export const REDACTION_TASK_LINKS_MAX = 20;
export const SPEAKER_QUICK_PICKS_MAX = 30;
export const TEMPLATES_ACTIVE_MAX = 50;
export const NOTES_BODY_MAX = 6000;
export const NOTE_BOOKMARK_SNIPPET_MAX = 96;
export const MOBILE_TRANSCRIPT_EXPORT_FORMATS = ['txt', 'srt'] as const;
export type MobileTranscriptExportFormat = (typeof MOBILE_TRANSCRIPT_EXPORT_FORMATS)[number];
export const MAX_TRANSCRIPT_SHARE_BYTES = 2 * 1024 * 1024;

export type BuiltInSummaryTemplate = Exclude<MeetingSummaryTemplate, 'custom'>;
export const BUILT_IN_SUMMARY_TEMPLATES: readonly BuiltInSummaryTemplate[] = [
  'general',
  'briefing',
  'customer',
  'supplier',
  'one_on_one',
] as const;

export const SUMMARY_TEMPLATE_SECTIONS: Readonly<Record<BuiltInSummaryTemplate, readonly TemplateSectionDef[]>> = {
  general: [],
  briefing: [
    { key: 'progress', title: 'Kết quả công việc kỳ trước', hint: 'What was reported as done or moved forward since the last meeting.' },
    { key: 'issues', title: 'Vướng mắc, tồn tại', hint: 'Problems, delays and blockers that were raised.' },
    { key: 'plan', title: 'Kế hoạch kỳ tới', hint: 'What each person or team said they plan to do next.' },
    { key: 'requests', title: 'Đề xuất, kiến nghị', hint: 'Requests and proposals made to the manager or to other teams.' },
  ],
  customer: [
    { key: 'needs', title: 'Nhu cầu của khách hàng', hint: 'What the customer said they need or want.' },
    { key: 'discussed', title: 'Nội dung trao đổi', hint: 'What was offered, explained or shown to the customer. Prices, quantities and dates only as said.' },
    { key: 'feedback', title: 'Ý kiến, băn khoăn của khách hàng', hint: 'Concerns, objections and feedback the customer gave.' },
    { key: 'next_steps', title: 'Bước tiếp theo đã thống nhất', hint: 'What both sides agreed to do next, without inventing owners or dates.' },
  ],
  supplier: [
    { key: 'supply', title: 'Tình hình cung ứng', hint: 'Goods or services, quantities, delivery progress and dates, only as said.' },
    { key: 'terms', title: 'Giá và điều khoản', hint: 'Prices, payment terms and conditions that were discussed, only as said.' },
    { key: 'issues', title: 'Vấn đề, khiếu nại', hint: 'Quality problems, delays and complaints that were raised.' },
    { key: 'commitments', title: 'Cam kết của nhà cung cấp', hint: 'What the supplier promised to do or to change.' },
  ],
  one_on_one: [
    { key: 'updates', title: 'Cập nhật công việc', hint: 'What the person reported about their work.' },
    { key: 'feedback', title: 'Trao đổi, góp ý', hint: 'Feedback given in either direction.' },
    { key: 'support', title: 'Khó khăn và hỗ trợ cần thiết', hint: 'Difficulties and the help the person asked for.' },
    { key: 'goals', title: 'Mục tiêu tiếp theo', hint: 'Goals or priorities agreed for the coming period.' },
  ],
};

// Hermes-safe Unicode classification and scrubbing helpers (#11131):
// React Native Hermes rejects ES2018 Unicode property escapes and regex lookbehinds.
// All helpers below use explicit UTF-16 code-unit loops and sorted code-point tables instead.

const UNICODE_DECIMAL_DIGIT_RANGES: readonly (readonly [number, number])[] = [
  [0x0030, 0x0039],
  [0x0660, 0x0669],
  [0x06f0, 0x06f9],
  [0x07c0, 0x07c9],
  [0x0966, 0x096f],
  [0x09e6, 0x09ef],
  [0x0a66, 0x0a6f],
  [0x0ae6, 0x0aef],
  [0x0b66, 0x0b6f],
  [0x0be6, 0x0bef],
  [0x0c66, 0x0c6f],
  [0x0ce6, 0x0cef],
  [0x0d66, 0x0d6f],
  [0x0de6, 0x0def],
  [0x0e50, 0x0e59],
  [0x0ed0, 0x0ed9],
  [0x0f20, 0x0f29],
  [0x1040, 0x1049],
  [0x1090, 0x1099],
  [0x17e0, 0x17e9],
  [0x1810, 0x1819],
  [0x1946, 0x194f],
  [0x19d0, 0x19d9],
  [0x1a80, 0x1a89],
  [0x1a90, 0x1a99],
  [0x1b50, 0x1b59],
  [0x1bb0, 0x1bb9],
  [0x1c40, 0x1c49],
  [0x1c50, 0x1c59],
  [0xa620, 0xa629],
  [0xa8d0, 0xa8d9],
  [0xa900, 0xa909],
  [0xa9d0, 0xa9d9],
  [0xa9f0, 0xa9f9],
  [0xaa50, 0xaa59],
  [0xabf0, 0xabf9],
  [0xff10, 0xff19],
  [0x104a0, 0x104a9],
  [0x10d30, 0x10d39],
  [0x10d40, 0x10d49],
  [0x11066, 0x1106f],
  [0x110f0, 0x110f9],
  [0x11136, 0x1113f],
  [0x111d0, 0x111d9],
  [0x112f0, 0x112f9],
  [0x11450, 0x11459],
  [0x114d0, 0x114d9],
  [0x11650, 0x11659],
  [0x116c0, 0x116c9],
  [0x116d0, 0x116e3],
  [0x11730, 0x11739],
  [0x118e0, 0x118e9],
  [0x11950, 0x11959],
  [0x11bf0, 0x11bf9],
  [0x11c50, 0x11c59],
  [0x11d50, 0x11d59],
  [0x11da0, 0x11da9],
  [0x11de0, 0x11de9],
  [0x11f50, 0x11f59],
  [0x16130, 0x16139],
  [0x16a60, 0x16a69],
  [0x16ac0, 0x16ac9],
  [0x16b50, 0x16b59],
  [0x16d70, 0x16d79],
  [0x1ccf0, 0x1ccf9],
  [0x1d7ce, 0x1d7ff],
  [0x1e140, 0x1e149],
  [0x1e2f0, 0x1e2f9],
  [0x1e4f0, 0x1e4f9],
  [0x1e5f1, 0x1e5fa],
  [0x1e950, 0x1e959],
  [0x1fbf0, 0x1fbf9],
];

const UNICODE_LETTER_RANGES: readonly (readonly [number, number])[] = [
  [0x0041, 0x005a],
  [0x0061, 0x007a],
  [0x00aa, 0x00aa],
  [0x00b5, 0x00b5],
  [0x00ba, 0x00ba],
  [0x00c0, 0x00d6],
  [0x00d8, 0x00f6],
  [0x00f8, 0x02c1],
  [0x02c6, 0x02d1],
  [0x02e0, 0x02e4],
  [0x02ec, 0x02ec],
  [0x02ee, 0x02ee],
  [0x0370, 0x0374],
  [0x0376, 0x0377],
  [0x037a, 0x037d],
  [0x037f, 0x037f],
  [0x0386, 0x0386],
  [0x0388, 0x038a],
  [0x038c, 0x038c],
  [0x038e, 0x03a1],
  [0x03a3, 0x0481],
  [0x048a, 0x052f],
  [0x05d0, 0x05ea],
  [0x05ef, 0x05f2],
  [0x0620, 0x064a],
  [0x066e, 0x066f],
  [0x0671, 0x06d3],
  [0x06d5, 0x06d5],
  [0x06e5, 0x06e6],
  [0x06ee, 0x06ef],
  [0x06fa, 0x06fc],
  [0x06ff, 0x06ff],
  [0x0904, 0x0939],
  [0x093d, 0x093d],
  [0x0950, 0x0950],
  [0x0958, 0x0961],
  [0x0971, 0x0980],
  [0x0e01, 0x0e30],
  [0x0e32, 0x0e33],
  [0x0e40, 0x0e46],
  [0x0e81, 0x0eb0],
  [0x0eb2, 0x0eb3],
  [0x0ebd, 0x0ebd],
  [0x0ec0, 0x0ec6],
  [0x1100, 0x115e],
  [0x1161, 0x11ff],
  [0x1780, 0x17b3],
  [0x17d7, 0x17d7],
  [0x17dc, 0x17dc],
  [0x1e00, 0x1eff],
  [0x2c60, 0x2c7f],
  [0x3041, 0x3096],
  [0x309d, 0x309f],
  [0x30a1, 0x30fa],
  [0x30fc, 0x30ff],
  [0x3131, 0x3163],
  [0x3165, 0x318e],
  [0x31f0, 0x31ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa720, 0xa7ff],
  [0xab30, 0xab6b],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xff21, 0xff3a],
  [0xff41, 0xff5a],
  [0xff66, 0xff9d],
  [0x20000, 0x2ebe0],
];

const UNICODE_COMBINING_MARK_RANGES: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x05bf, 0x05bf],
  [0x05c1, 0x05c2],
  [0x05c4, 0x05c5],
  [0x05c7, 0x05c7],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e4],
  [0x06e7, 0x06e8],
  [0x06ea, 0x06ed],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0x302a, 0x302f],
  [0x3099, 0x309a],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
  [0xe0100, 0xe01ef],
];

function inCodePointRanges(
  cp: number,
  ranges: readonly (readonly [number, number])[],
): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (!range) return false;
    if (cp < range[0]) {
      hi = mid - 1;
    } else if (cp > range[1]) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

function isFormatCodePoint(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    cp === 0x0890 ||
    cp === 0x0891 ||
    cp === 0x08e2 ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

function isPrivateUseCodePoint(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  );
}

function isWhitespaceCodePoint(cp: number): boolean {
  return (
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x20 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

function isInvisibleNonFormatCodePoint(cp: number): boolean {
  return (
    cp === 0x034f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180d) ||
    cp === 0x2065 ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0xe0000 ||
    (cp >= 0xe0002 && cp <= 0xe001f)
  );
}

// Exact code-point predicate matching `packages/kernel-contract/src/invisible-chars.ts` `INVISIBLE_PATTERN`.
function isSpeakerInvisibleCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

function isUnicodeDecimalDigitCodePoint(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x0660) return false;
  return inCodePointRanges(cp, UNICODE_DECIMAL_DIGIT_RANGES);
}

function isUnicodeNumberCodePoint(cp: number): boolean {
  if (isUnicodeDecimalDigitCodePoint(cp)) return true;
  return (
    cp === 0x00b2 ||
    cp === 0x00b3 ||
    cp === 0x00b9 ||
    (cp >= 0x00bc && cp <= 0x00be) ||
    cp === 0x2070 ||
    (cp >= 0x2074 && cp <= 0x2079) ||
    (cp >= 0x2080 && cp <= 0x2089) ||
    (cp >= 0x2150 && cp <= 0x2189)
  );
}

function isUnicodeLetterCodePoint(cp: number): boolean {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return true;
  if (cp < 0xaa) return false;
  return inCodePointRanges(cp, UNICODE_LETTER_RANGES);
}

function isCombiningMarkCodePoint(cp: number): boolean {
  if (cp < 0x0300) return false;
  if (cp <= 0x036f) return true;
  return inCodePointRanges(cp, UNICODE_COMBINING_MARK_RANGES);
}

function stripCombiningMarks(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (!isCombiningMarkCodePoint(cp)) {
      out += step === 2 ? value.slice(i, i + 2) : value.charAt(i);
    }
    i += step;
  }
  return out;
}

function stripFormatChars(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (!isFormatCodePoint(cp)) {
      out += step === 2 ? value.slice(i, i + 2) : value.charAt(i);
    }
    i += step;
  }
  return out;
}

function replaceControlChars(value: string, replacement: string): string {
  if (value.length === 0) return '';
  let out = '';
  let inRun = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (isControlCodePoint(code)) {
      if (!inRun) {
        out += replacement;
        inRun = true;
      }
    } else {
      inRun = false;
      out += value.charAt(i);
    }
  }
  return out;
}

function stripControlsAndFormatExceptNewline(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (cp === 0x0a || (!isControlCodePoint(cp) && !isFormatCodePoint(cp))) {
      out += step === 2 ? value.slice(i, i + 2) : value.charAt(i);
    }
    i += step;
  }
  return out;
}

function stripControlsAndInvisible(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isFormatCodePoint(cp) && !isInvisibleNonFormatCodePoint(cp)) {
            out += value.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (
      isControlCodePoint(code) ||
      isFormatCodePoint(code) ||
      isInvisibleNonFormatCodePoint(code) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      continue;
    }
    out += value.charAt(i);
  }
  return out;
}

function collapseControlsAndWhitespace(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (
      isControlCodePoint(cp) ||
      isFormatCodePoint(cp) ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      isWhitespaceCodePoint(cp)
    ) {
      if (out.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
      }
      out += step === 2 ? value.slice(i, i + 2) : value.charAt(i);
    }
    i += step;
  }
  return out;
}

function replaceLoneSurrogatesAndInvisible(
  value: string,
  includeExtraControlAndFormat: boolean,
): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (
            isSpeakerInvisibleCodePoint(cp) ||
            (includeExtraControlAndFormat && isFormatCodePoint(cp))
          ) {
            out += ' ';
          } else {
            out += value.slice(i, i + 2);
          }
          i += 1;
          continue;
        }
      }
      out += ' ';
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += ' ';
      continue;
    }
    if (
      isSpeakerInvisibleCodePoint(code) ||
      (includeExtraControlAndFormat && (isControlCodePoint(code) || isFormatCodePoint(code)))
    ) {
      out += ' ';
      continue;
    }
    out += value.charAt(i);
  }
  return out.replace(/\s+/g, ' ').trim();
}

function hasChapterControlOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      if (isSpeakerInvisibleCodePoint(cp)) return true;
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (isSpeakerInvisibleCodePoint(code)) return true;
  }
  return false;
}

function isMinutesVersionHiddenCodePoint(cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return isSpeakerInvisibleCodePoint(cp);
}

function hasMinutesVersionHiddenCodePoint(value: string): boolean {
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (isMinutesVersionHiddenCodePoint(cp)) return true;
    i += step;
  }
  return false;
}

/** Drops only what publishing refuses (hidden characters) and lone surrogates; keeps tabs, spaces and line breaks. */
export function stripMinutesVersionHiddenAndLoneSurrogates(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isMinutesVersionHiddenCodePoint(cp)) {
            out += value.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (!isMinutesVersionHiddenCodePoint(code)) {
      out += value.charAt(i);
    }
  }
  return out;
}

function extractSearchWordRuns(
  value: string,
): Array<{ start: number; end: number; text: string }> {
  const runs: Array<{ start: number; end: number; text: string }> = [];
  let runStart = -1;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    let loneSurrogate = false;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          step = 2;
        } else {
          loneSurrogate = true;
        }
      } else {
        loneSurrogate = true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      loneSurrogate = true;
    }
    const isWordStart =
      !loneSurrogate && (isUnicodeLetterCodePoint(cp) || isUnicodeNumberCodePoint(cp));
    const isWordPart = isWordStart || (!loneSurrogate && runStart >= 0 && isCombiningMarkCodePoint(cp));
    if (isWordPart) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      runs.push({ start: runStart, end: i, text: value.slice(runStart, i) });
      runStart = -1;
    }
    i += step;
  }
  if (runStart >= 0) {
    runs.push({ start: runStart, end: value.length, text: value.slice(runStart) });
  }
  return runs;
}

function isLabelDigitSeparator(cp: number): boolean {
  return (
    isWhitespaceCodePoint(cp) ||
    cp === 0x2e ||
    cp === 0x2d ||
    cp === 0x2f ||
    cp === 0x28 ||
    cp === 0x29 ||
    cp === 0x2b
  );
}

function hasLabelDigitRun(value: string, minDigits: number): boolean {
  let count = 0;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (isUnicodeDecimalDigitCodePoint(cp)) {
      count += 1;
      if (count >= minDigits) return true;
    } else if (count > 0 && isLabelDigitSeparator(cp)) {
      // Keep counting digits across separator characters.
    } else {
      count = 0;
    }
    i += step;
  }
  return false;
}

function containsUnicodeLetter(value: string): boolean {
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (isUnicodeLetterCodePoint(cp)) return true;
    i += step;
  }
  return false;
}

function countUnicodeDecimalDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        step = 2;
      }
    }
    if (isUnicodeDecimalDigitCodePoint(cp)) count += 1;
    i += step;
  }
  return count;
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  let end = maxLength;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

export function normalizeMeetingSearchQuery(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let scrubbed = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isFormatCodePoint(cp) && !isInvisibleNonFormatCodePoint(cp)) {
            scrubbed += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (
      isFormatCodePoint(code) ||
      isInvisibleNonFormatCodePoint(code)
    ) {
      continue;
    }
    if (isWhitespaceCodePoint(code) || code === 0x85) {
      scrubbed += ' ';
      continue;
    }
    if (isControlCodePoint(code)) {
      continue;
    }
    scrubbed += raw.charAt(i);
  }
  const normalized = scrubbed.normalize('NFC').replace(/ +/g, ' ').trim();
  return sliceUtf16Safe(normalized, MEETING_SEARCH_MAX).trim();
}

export interface MeetingDebounceTimerPort {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface MeetingSearchDebouncer {
  schedule(rawQuery: string, onFire: (normalizedQuery: string) => void): void;
  flush(): void;
  cancel(): void;
  pending(): boolean;
}

export const MEETING_SEARCH_DEBOUNCE_MS = 300;
const MEETING_SEARCH_DEBOUNCE_MAX_MS = 60_000;

/**
 * Debouncer for meeting title and transcript search preserving the full 200-char server limit.
 */
export function createMeetingSearchDebouncer(
  delayMs: number = MEETING_SEARCH_DEBOUNCE_MS,
  timers?: MeetingDebounceTimerPort,
): MeetingSearchDebouncer {
  const safeDelayMs =
    typeof delayMs === 'number' && Number.isFinite(delayMs)
      ? Math.min(Math.max(0, Math.trunc(delayMs)), MEETING_SEARCH_DEBOUNCE_MAX_MS)
      : MEETING_SEARCH_DEBOUNCE_MS;
  const setTimer = timers?.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer = timers?.clearTimeout ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let latestCallback: (() => void) | null = null;

  return {
    schedule(rawQuery, onFire) {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      const normalized = normalizeMeetingSearchQuery(rawQuery);
      const run = () => {
        timerId = null;
        latestCallback = null;
        onFire(normalized);
      };
      latestCallback = run;
      if (safeDelayMs <= 0) {
        run();
        return;
      }
      timerId = setTimer(run, safeDelayMs);
    },
    flush() {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      const fn = latestCallback;
      latestCallback = null;
      fn?.();
    },
    cancel() {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      latestCallback = null;
    },
    pending() {
      return timerId !== null;
    },
  };
}

export function canRunTranscriptSearch(raw: string): boolean {
  return normalizeMeetingSearchQuery(raw).length >= MEETING_SEARCH_MIN;
}

export function buildTranscriptSearchInput(options: {
  q: string;
  limit?: number;
  offset?: number;
}): MeetingSearchInput | null {
  const q = normalizeMeetingSearchQuery(options.q);
  if (q.length < MEETING_SEARCH_MIN) return null;
  const rawLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.trunc(options.limit)
      : MEETING_SEARCH_PAGE_LIMIT;
  const limit = Math.min(Math.max(1, rawLimit), MEETING_SEARCH_PAGE_MAX);
  const rawOffset =
    typeof options.offset === 'number' && Number.isFinite(options.offset)
      ? Math.trunc(options.offset)
      : 0;
  const offset = Math.min(Math.max(0, rawOffset), MEETING_SEARCH_HITS_MAX);
  return { q, limit, offset };
}

export function nextTranscriptSearchOffset(
  currentOffset: number,
  lastPage: Pick<MeetingSearchResult, 'hits' | 'hasMore' | 'capped'>,
): number | undefined {
  if (!lastPage.hasMore || lastPage.capped || lastPage.hits.length === 0) return undefined;
  if (typeof currentOffset !== 'number' || !Number.isFinite(currentOffset)) return undefined;
  const safeOffset = Math.max(0, Math.trunc(currentOffset));
  const next = safeOffset + lastPage.hits.length;
  if (next >= MEETING_SEARCH_HITS_MAX) return undefined;
  return next;
}

export function mergeSearchHitPages(pages: readonly (readonly MeetingSearchHit[])[]): MeetingSearchHit[] {
  const seen = new Set<string>();
  const merged: MeetingSearchHit[] = [];
  for (const page of pages) {
    for (const hit of page) {
      if (seen.has(hit.segmentId)) continue;
      seen.add(hit.segmentId);
      merged.push(hit);
    }
  }
  return merged;
}

export interface HighlightedTextPart {
  text: string;
  mark: boolean;
}

export function foldSearchWord(word: string): string {
  if (typeof word !== 'string' || word.length === 0) return '';
  return stripCombiningMarks(word.normalize('NFD'))
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

/**
 * Splits a transcript hit or line into plain and matched word runs using the same Vietnamese
 * diacritic folding as server search (`ludy_kernel.search_fold`). Display-only helper.
 */
export function splitMatchedSnippetParts(line: string, typed: string): HighlightedTextPart[] {
  const safeLine = typeof line === 'string' ? line : '';
  const safeTyped = typeof typed === 'string' ? typed : '';
  const wanted = extractSearchWordRuns(safeTyped)
    .slice(0, 8)
    .map((run) => foldSearchWord(run.text))
    .filter((w) => w !== '');
  if (wanted.length === 0 || safeLine.length === 0) return [{ text: safeLine, mark: false }];
  const parts: HighlightedTextPart[] = [];
  let at = 0;
  for (const run of extractSearchWordRuns(safeLine)) {
    const folded = foldSearchWord(run.text);
    if (!wanted.some((w) => folded.startsWith(w))) continue;
    if (run.start > at) parts.push({ text: safeLine.slice(at, run.start), mark: false });
    parts.push({ text: run.text, mark: true });
    at = run.end;
  }
  if (at < safeLine.length) parts.push({ text: safeLine.slice(at), mark: false });
  return parts;
}

export function resolveFocusedSegmentId(
  segments: readonly Pick<MeetingTranscriptSegment, 'id'>[],
  targetSegmentId: string | null | undefined,
): string | null {
  if (!isValidUuid(targetSegmentId)) return null;
  const target = targetSegmentId.toLowerCase();
  const matched = segments.find((segment) => segment.id.toLowerCase() === target);
  return matched ? matched.id : null;
}

export interface TranscriptWindowResult {
  items: MeetingTranscriptSegment[];
  startIndex: number;
  endIndex: number;
  hiddenBefore: number;
  hiddenAfter: number;
  total: number;
  focusedIndex: number;
}

/**
 * Keeps large transcripts fast inside mobile ScrollView while guaranteeing any jumped segment
 * is immediately inside the initial rendered window.
 */
export function buildTranscriptWindow(
  segments: readonly MeetingTranscriptSegment[],
  options?: {
    focusedSegmentId?: string | null;
    activeSegmentId?: string | null;
    windowSize?: number;
    extraBefore?: number;
    extraAfter?: number;
  },
): TranscriptWindowResult {
  const total = segments.length;
  const windowSize = Math.max(20, Math.trunc(options?.windowSize ?? TRANSCRIPT_WINDOW_DEFAULT));
  const extraBefore = Math.max(0, Math.trunc(options?.extraBefore ?? 0));
  const extraAfter = Math.max(0, Math.trunc(options?.extraAfter ?? 0));
  const focusedId = resolveFocusedSegmentId(segments, options?.focusedSegmentId);
  const focusedIndex = focusedId ? segments.findIndex((s) => s.id === focusedId) : -1;
  const activeId = resolveFocusedSegmentId(segments, options?.activeSegmentId);
  const activeIndex = activeId ? segments.findIndex((s) => s.id === activeId) : -1;
  const centerIndex = activeIndex >= 0 ? activeIndex : focusedIndex;

  if (total <= windowSize) {
    return {
      items: [...segments],
      startIndex: 0,
      endIndex: total,
      hiddenBefore: 0,
      hiddenAfter: 0,
      total,
      focusedIndex,
    };
  }

  let baseStart = 0;
  let baseEnd = windowSize;
  if (centerIndex >= 0) {
    const beforeLead = Math.floor(windowSize * 0.35);
    baseStart = Math.max(0, centerIndex - beforeLead);
    baseEnd = Math.min(total, baseStart + windowSize);
    if (baseEnd - baseStart < windowSize) {
      baseStart = Math.max(0, baseEnd - windowSize);
    }
  }

  const startIndex = Math.max(0, baseStart - extraBefore);
  const endIndex = Math.min(total, baseEnd + extraAfter);
  return {
    items: segments.slice(startIndex, endIndex),
    startIndex,
    endIndex,
    hiddenBefore: startIndex,
    hiddenAfter: total - endIndex,
    total,
    focusedIndex,
  };
}

export function buildMeetingListInput(options?: {
  search?: string;
  afterStartedAt?: string;
  afterId?: string;
  limit?: number;
}): Parameters<LudyClient['meetings']['list']>[0] {
  const search = options?.search ? normalizeMeetingSearchQuery(options.search) : '';
  const rawLimit =
    typeof options?.limit === 'number' && Number.isFinite(options.limit)
      ? Math.trunc(options.limit)
      : MEETINGS_PAGE_LIMIT;
  const limit = Math.min(Math.max(1, rawLimit), 200);
  const hasCursor = Boolean(options?.afterStartedAt && options?.afterId);
  return {
    limit,
    ...(search.length > 0 ? { search } : {}),
    ...(hasCursor
      ? {
          afterStartedAt: options?.afterStartedAt,
          afterId: options?.afterId,
        }
      : {}),
  };
}

export function nextMeetingCursor(
  items: readonly MeetingListItem[],
): { afterStartedAt: string; afterId: string } | null {
  if (items.length === 0) return null;
  const last = items[items.length - 1];
  if (!last) return null;
  const afterStartedAt = last.startedAt ?? last.createdAt;
  if (!afterStartedAt || !isValidUuid(last.id)) return null;
  return { afterStartedAt, afterId: last.id };
}

export function mergeMeetingPages(pages: readonly (readonly MeetingListItem[])[]): MeetingListItem[] {
  const seen = new Set<string>();
  const merged: MeetingListItem[] = [];
  for (const page of pages) {
    for (const item of page) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export function formatMeetingDateTime(
  meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>,
  locale: Locale,
): string {
  return formatDateTimeShort(meeting.startedAt ?? meeting.createdAt, locale);
}

export function formatMeetingDuration(
  lengthSeconds: number | null | undefined,
  locale: Locale,
): string | null {
  if (typeof lengthSeconds !== 'number' || !Number.isFinite(lengthSeconds) || lengthSeconds <= 0) {
    return null;
  }
  const totalSeconds = Math.floor(lengthSeconds);
  if (totalSeconds < 60) {
    return locale === 'vi' ? `${totalSeconds} giây` : `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    if (locale === 'vi') return minutes > 0 ? `${hours} giờ ${minutes} phút` : `${hours} giờ`;
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return locale === 'vi' ? `${totalMinutes} phút` : `${totalMinutes}m`;
}

export function formatTranscriptClock(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatActionItemDue(
  item: Pick<MeetingActionItem, 'when' | 'whenDate'>,
  locale: Locale,
): string | null {
  if (item.whenDate) return formatDateShort(item.whenDate, locale);
  const raw = item.when.trim();
  return raw ? raw : null;
}

export function meetingVisibilityLabelKey(
  visibility: MeetingVisibility,
): 'meetings.visibility.attendees' | 'meetings.visibility.org' {
  return visibility === 'org' ? 'meetings.visibility.org' : 'meetings.visibility.attendees';
}

export function meetingStatusLabelKey(
  status: MeetingStatus,
): 'meetings.status.ready' | 'meetings.status.processing' | 'meetings.status.completed' | 'meetings.status.error' {
  if (status === 'completed') return 'meetings.status.completed';
  if (status === 'processing') return 'meetings.status.processing';
  if (status === 'error') return 'meetings.status.error';
  return 'meetings.status.ready';
}

export function buildMeetingsListWebPath(): string {
  return '/meetings';
}

export function buildMeetingWebPath(meetingId: string | null | undefined): string | null {
  if (!isValidUuid(meetingId)) return null;
  return `/meetings/${encodeURIComponent(meetingId)}`;
}

/**
 * Builds and strictly validates the public read-only published-minutes link (`/-/minutes#<token>`)
 * against the resolved web SPA origin (`https://app.ludy.vn` on Cloud, or the self-hosted origin).
 * Keeps the secret token in the URL fragment only and rejects malformed paths, tokens, or origins.
 */
export function buildMinutesShareUrl(
  serverUrl: string,
  target: { path?: string | null; token?: string | null },
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  const apiOrigin = normalizeServerUrl(serverUrl);
  if (!apiOrigin) return null;
  if (options?.policy && !serverAllowed(options.policy, apiOrigin)) return null;

  const webOrigin = resolveWebAppOrigin(apiOrigin, options?.explicitAppUrl);
  if (!webOrigin) return null;

  let pathToken: string | null = null;
  if (typeof target.path === 'string') {
    const trimmedPath = target.path.trim();
    const expectedPrefix = `${MINUTES_PAGE_PATH}#`;
    if (!trimmedPath.startsWith(expectedPrefix)) return null;
    const candidate = trimmedPath.slice(expectedPrefix.length);
    if (!MINUTES_TOKEN_PATTERN.test(candidate)) return null;
    pathToken = candidate;
  }

  let explicitToken: string | null = null;
  if (typeof target.token === 'string') {
    const candidate = target.token.trim();
    if (!MINUTES_TOKEN_PATTERN.test(candidate)) return null;
    explicitToken = candidate;
  }

  if (pathToken && explicitToken && pathToken !== explicitToken) return null;
  const resolvedToken = pathToken ?? explicitToken;
  if (!resolvedToken) return null;

  const candidateUrl = `${webOrigin}${MINUTES_PAGE_PATH}#${resolvedToken}`;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== webOrigin) return null;
  if (parsed.pathname !== MINUTES_PAGE_PATH) return null;
  if (parsed.search !== '' || parsed.hash !== `#${resolvedToken}`) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.toString();
}

export function canManageMeetingMinutesLinks(options: { isRecorder: boolean; role: OrgRole }): boolean {
  return options.role !== 'viewer' && (options.isRecorder || options.role === 'owner' || options.role === 'admin');
}

export interface MinutesLinkPermissions {
  canManage: boolean;
  canViewCard: boolean;
  canCreate: boolean;
  canRevoke: boolean;
  liveCount: number;
  limitReached: boolean;
  disabledByOrg: boolean;
}

export function resolveMinutesLinkPermissions(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasPublishedMinutes: boolean;
  orgSwitchEnabled: boolean;
  items: readonly Pick<MinutesLinkItem, 'state'>[];
}): MinutesLinkPermissions {
  const canManage = canManageMeetingMinutesLinks({ isRecorder: options.isRecorder, role: options.role });
  const liveCount = options.items.filter((item) => item.state === 'live').length;
  const limitReached = liveCount >= MINUTES_LINKS_MAX;
  const disabledByOrg = !options.orgSwitchEnabled;
  const canViewCard = options.hasPublishedMinutes && canManage && (options.isRecorder || options.items.length > 0);
  const canCreate = options.hasPublishedMinutes && options.isRecorder && options.role !== 'viewer' && options.orgSwitchEnabled && !limitReached;
  const canRevoke = options.hasPublishedMinutes && canManage;
  return {
    canManage,
    canViewCard,
    canCreate,
    canRevoke,
    liveCount,
    limitReached,
    disabledByOrg,
  };
}

export function minutesLinkStateLabelKey(
  state: MinutesLinkItem['state'],
): 'meetings.minutesLink.state.live' | 'meetings.minutesLink.state.expired' | 'meetings.minutesLink.state.revoked' {
  if (state === 'revoked') return 'meetings.minutesLink.state.revoked';
  if (state === 'expired') return 'meetings.minutesLink.state.expired';
  return 'meetings.minutesLink.state.live';
}

export function isMeetingsModuleUnavailableError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_DISABLED' || code === 'MODULE_OFF' || code === 'APP_DISABLED') return true;
  if (status === 404 && /mô-đun|module|chưa được bật|chưa bật|disabled/i.test(message)) return true;
  return false;
}

export function isMeetingNotFoundError(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) return false;
  if (isMeetingsModuleUnavailableError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'MEETING_NOT_FOUND' || code === 'ACTION_ITEM_NOT_FOUND' || code === 'NOT_FOUND' || status === 404;
}

export function isMeetingForbiddenError(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'FORBIDDEN' || status === 403;
}

export interface MeetingMinutesView {
  hasPublished: boolean;
  publishedSummary: string;
  publishedDecisions: string[];
  publishedTainted: boolean;
  hasDraft: boolean;
  draftSummary: string;
  draftDecisions: string[];
  draftTainted: boolean;
  unpublishedNotice: boolean;
  aiOffNotice: boolean;
  publishedItems: MeetingActionItem[];
  draftItems: MeetingActionItem[];
}

function cleanDecisions(list: readonly string[] | null | undefined): string[] {
  if (!list) return [];
  return list.map((d) => d.trim()).filter(Boolean);
}

/**
 * Derives the display model for a meeting's minutes and action items.
 * Works fully with AI turned off, marks tainted AI content explicitly, and shows an unpublished notice when no published minutes exist yet.
 */
export function resolveMeetingMinutesView(
  results: MeetingResults | null | undefined,
  options: { aiEnabled: boolean },
): MeetingMinutesView {
  const publishedSummary = results?.published?.summary.trim() ?? '';
  const publishedDecisions = cleanDecisions(results?.published?.decisions);
  const hasPublished = Boolean(results?.published) && (publishedSummary.length > 0 || publishedDecisions.length > 0);
  const publishedTainted = Boolean(results?.published?.tainted);

  const canSeeDraft = Boolean(results?.isRecorder && results.draft);
  const draftSummary = canSeeDraft ? (results?.draft?.summary.trim() ?? '') : '';
  const draftDecisions = canSeeDraft ? cleanDecisions(results?.draft?.decisions) : [];
  const hasDraft = canSeeDraft && (draftSummary.length > 0 || draftDecisions.length > 0);
  const draftTainted = Boolean(canSeeDraft && results?.draft?.tainted);

  const items = results?.items ?? [];
  const publishedItems = items.filter((item) => item.stage === 'published');
  const draftItems = results?.isRecorder ? items.filter((item) => item.stage === 'draft') : [];

  return {
    hasPublished,
    publishedSummary,
    publishedDecisions,
    publishedTainted,
    hasDraft,
    draftSummary,
    draftDecisions,
    draftTainted,
    unpublishedNotice: !hasPublished,
    aiOffNotice: !options.aiEnabled,
    publishedItems,
    draftItems,
  };
}

/**
 * Resolves the pre-matched assignee positions for an action item without inventing or guessing seats.
 */
export function offeredPositionsForItem(item: Pick<MeetingActionItem, 'whoUserId' | 'positions' | 'suggestion'>): MeetingSeatOption[] {
  if (item.whoUserId === null) {
    return item.suggestion?.positions ? [...item.suggestion.positions] : [];
  }
  return [...item.positions];
}

export function activeChartSeats(positions: readonly ChartPosition[]): MeetingSeatOption[] {
  return positions
    .filter((pos) => pos.status !== 'archived')
    .map((pos) => ({ id: pos.id, title: pos.title }));
}

export interface ActionItemAcceptState {
  canAcceptRole: boolean;
  isAccepted: boolean;
  offeredSeats: MeetingSeatOption[];
  selectableSeats: MeetingSeatOption[];
  preselectedSeatId: string | null;
  requiresSeatChoice: boolean;
  needsTaintReview: boolean;
}

function buildActionAcceptState(input: {
  isAccepted: boolean;
  offeredSeats: MeetingSeatOption[];
  needsTaintReview: boolean;
  role: OrgRole;
  chartPositions?: readonly ChartPosition[];
}): ActionItemAcceptState {
  const canAcceptRole = input.role !== 'viewer';
  const offeredSeats = input.offeredSeats;
  const preselectedSeatId = offeredSeats.length === 1 && offeredSeats[0] ? offeredSeats[0].id : null;
  const chartSeats = input.chartPositions ? activeChartSeats(input.chartPositions) : [];

  const ownIds = new Set(offeredSeats.map((s) => s.id));
  const selectableSeats: MeetingSeatOption[] =
    offeredSeats.length > 1
      ? offeredSeats
      : offeredSeats.length === 1
        ? offeredSeats
        : chartSeats;

  // Keep any offered seats first when combining with org chart seats.
  const mergedSeats =
    offeredSeats.length > 0 && chartSeats.length > 0 && offeredSeats.length !== 1
      ? [
          ...offeredSeats,
          ...chartSeats.filter((seat) => !ownIds.has(seat.id)),
        ]
      : selectableSeats;

  return {
    canAcceptRole,
    isAccepted: input.isAccepted,
    offeredSeats,
    selectableSeats: mergedSeats,
    preselectedSeatId,
    requiresSeatChoice: preselectedSeatId === null,
    needsTaintReview: input.needsTaintReview,
  };
}

/**
 * Computes safe acceptance state for a single action item.
 * Pre-selects a seat ONLY when the matched person holds exactly one active seat; otherwise requires explicit human seat selection.
 */
export function resolveActionItemAcceptState(
  item: MeetingActionItem,
  options: { role: OrgRole; chartPositions?: readonly ChartPosition[] },
): ActionItemAcceptState {
  return buildActionAcceptState({
    isAccepted: item.status === 'accepted',
    offeredSeats: offeredPositionsForItem(item),
    needsTaintReview: item.tainted || item.flags.length > 0,
    role: options.role,
    chartPositions: options.chartPositions,
  });
}

/**
 * Computes safe acceptance state for a row in the Open Actions tab.
 * Pre-selects a seat ONLY when the matched person holds exactly one active seat; otherwise requires explicit seat choice.
 */
export function resolveOpenActionAcceptState(
  row: Pick<OpenActionItemRow, 'assigned' | 'positions' | 'flags'>,
  options: { role: OrgRole; chartPositions?: readonly ChartPosition[] },
): ActionItemAcceptState {
  return buildActionAcceptState({
    isAccepted: row.assigned,
    offeredSeats: row.positions ? [...row.positions] : [],
    needsTaintReview: row.flags.length > 0,
    role: options.role,
    chartPositions: options.chartPositions,
  });
}

// oxlint-disable-next-line no-control-regex
const PREP_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/g;

function cleanPrepText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replace(PREP_CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!stripped) return '';
  return Array.from(stripped).slice(0, maxCodePoints).join('').trim();
}

export function agendaJoinHostLabel(joinHost: string | null | undefined): string | null {
  if (typeof joinHost !== 'string') return null;
  const host = joinHost.trim().toLowerCase();
  if (host === 'meet.google.com') return 'Google Meet';
  if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'Zoom';
  if (host === 'teams.microsoft.com' || host === 'teams.live.com') return 'Microsoft Teams';
  return null;
}

function parseSafeAgendaJoinUrl(joinUrl: string | null | undefined): {
  platformLabel: string;
  href: string;
} | null {
  if (typeof joinUrl !== 'string') return null;
  const trimmed = joinUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) {
    return null;
  }
  const platformLabel = agendaJoinHostLabel(host);
  if (!platformLabel) return null;
  return { platformLabel, href: parsed.href };
}

/**
 * Extracts a safe display platform label from a calendar event's `https:` join URL
 * without exposing raw URLs, credentials, or ports.
 */
export function agendaJoinUrlPlatformLabel(joinUrl: string | null | undefined): string | null {
  return parseSafeAgendaJoinUrl(joinUrl)?.platformLabel ?? null;
}

/**
 * Returns the canonical `https:` Meet, Zoom, or Teams join URL when strictly valid,
 * refusing non-https schemes, ports, embedded credentials, empty DNS labels, or unknown hosts.
 */
export function safeAgendaJoinUrl(joinUrl: string | null | undefined): string | null {
  return parseSafeAgendaJoinUrl(joinUrl)?.href ?? null;
}

function sanitizeAgendaEventEntry(entry: unknown): UpcomingAgendaEvent | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec['id'] !== 'string' || !isValidUuid(rec['id'])) return null;
  if (typeof rec['title'] !== 'string') return null;
  if (typeof rec['startsAt'] !== 'string' || typeof rec['endsAt'] !== 'string') return null;
  const startMs = Date.parse(rec['startsAt']);
  const endMs = Date.parse(rec['endsAt']);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return null;

  const id = rec['id'].toLowerCase();
  const title = sliceUtf16Safe(cleanMeetingTitleText(rec['title']), MEETING_TITLE_MAX).trim();
  const rawTz =
    typeof rec['timeZone'] === 'string'
      ? rec['timeZone'].replace(PREP_CONTROL_CHAR_RE, '').trim()
      : '';
  const timeZone = rawTz ? rawTz.slice(0, 64) : 'Asia/Ho_Chi_Minh';
  const rawJoinUrl =
    typeof rec['joinUrl'] === 'string'
      ? rec['joinUrl'].replace(PREP_CONTROL_CHAR_RE, '').trim()
      : '';
  const joinUrl = rawJoinUrl ? rawJoinUrl.slice(0, 500) : null;
  const invitees =
    typeof rec['invitees'] === 'number' &&
    Number.isInteger(rec['invitees']) &&
    rec['invitees'] >= 0
      ? Math.min(rec['invitees'], 1000)
      : 0;
  const meetingId =
    typeof rec['meetingId'] === 'string' && isValidUuid(rec['meetingId'])
      ? rec['meetingId'].toLowerCase()
      : null;

  return {
    id,
    title,
    startsAt: rec['startsAt'],
    endsAt: rec['endsAt'],
    timeZone,
    joinUrl,
    invitees,
    meetingId,
  };
}

export interface SanitizedUpcomingAgendaList {
  enabled: boolean;
  events: UpcomingAgendaEvent[];
  more: boolean;
}

/**
 * Strictly parses, sanitizes, deduplicates, and chronologically sorts `meetings.agenda.list`
 * (`range: 'upcoming'`) payloads, returning null when the root payload shape is invalid.
 */
export function sanitizeUpcomingAgendaList(raw: unknown): SanitizedUpcomingAgendaList | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['enabled'] !== 'boolean' || !Array.isArray(obj['events'])) return null;
  if (!obj['enabled']) {
    return { enabled: false, events: [], more: false };
  }

  const events: UpcomingAgendaEvent[] = [];
  const seenIds = new Set<string>();
  let truncated = false;

  for (const entry of obj['events']) {
    const parsed = sanitizeAgendaEventEntry(entry);
    if (!parsed) continue;
    if (seenIds.has(parsed.id)) continue;

    if (events.length >= AGENDA_LIST_MAX) {
      truncated = true;
      break;
    }

    seenIds.add(parsed.id);
    events.push(parsed);
  }

  events.sort((a, b) => {
    const diff = Date.parse(a.startsAt) - Date.parse(b.startsAt);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return {
    enabled: true,
    events,
    more: obj['more'] === true || truncated,
  };
}

/**
 * Filters out upcoming calendar events that have already ended relative to `nowMs`.
 * When `nowMs` is omitted, returns all sanitized events untouched.
 */
export function filterActiveUpcomingAgendaEvents(
  events: readonly UpcomingAgendaEvent[],
  nowMs?: number,
): UpcomingAgendaEvent[] {
  if (nowMs === undefined || !Number.isFinite(nowMs)) {
    return [...events];
  }
  return events.filter((event) => {
    const endMs = Date.parse(event.endsAt);
    return !Number.isNaN(endMs) && endMs > nowMs;
  });
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Returns milliseconds until the earliest upcoming or ongoing event ends (clamped for 32-bit timers),
 * or null when no event has a future end timestamp.
 */
export function nextUpcomingExpiryDelayMs(
  events: readonly UpcomingAgendaEvent[],
  nowMs: number,
): number | null {
  if (!Number.isFinite(nowMs)) return null;
  let earliestEndMs = Number.POSITIVE_INFINITY;
  for (const event of events) {
    const endMs = Date.parse(event.endsAt);
    if (!Number.isNaN(endMs) && endMs > nowMs && endMs < earliestEndMs) {
      earliestEndMs = endMs;
    }
  }
  if (!Number.isFinite(earliestEndMs)) return null;
  return Math.min(Math.max(1, earliestEndMs - nowMs + 250), MAX_TIMER_DELAY_MS);
}

/**
 * Formats an upcoming calendar event's localized start/end window without em or en dashes.
 */
export function formatUpcomingEventTimeWindow(
  startsAt: string,
  endsAt: string | null | undefined,
  locale: Locale,
): string {
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) return '';
  if (!endsAt) return formatDateTimeShort(startsAt, locale);
  const end = new Date(endsAt);
  if (Number.isNaN(end.getTime()) || end.getTime() <= start.getTime()) {
    return formatDateTimeShort(startsAt, locale);
  }
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();
  if (!sameDay) {
    return formatDateTimeShort(startsAt, locale);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const startTime = `${pad(start.getHours())}:${pad(start.getMinutes())}`;
  const endTime = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  const day = pad(start.getDate());
  const month = pad(start.getMonth() + 1);
  const year = start.getFullYear();
  return locale === 'vi'
    ? `${startTime} - ${endTime} ${day}/${month}/${year}`
    : `${year}-${month}-${day} ${startTime} - ${endTime}`;
}

export interface RecordMeetingPrefill {
  title?: string | null;
  agendaId?: string | null;
}

/**
 * Extracts sanitized `{ title, agendaId }` prefill parameters from an upcoming calendar event
 * for one-tap opening of RecordMeetingScreen.
 */
export function buildRecordPrefillFromAgendaEvent(
  event: Pick<UpcomingAgendaEvent, 'id' | 'title'>,
): { title: string; agendaId: string | null } {
  const title = sliceUtf16Safe(cleanMeetingTitleText(event.title), MEETING_TITLE_MAX).trim();
  const agendaId = isValidUuid(event.id) ? event.id.toLowerCase() : null;
  return { title, agendaId };
}

export interface UpcomingMeetingsCardState {
  activeEvents: UpcomingAgendaEvent[];
  visibleEvents: UpcomingAgendaEvent[];
  hasMorePreview: boolean;
  hiddenCount: number;
  countLabel: string;
  showRecordingActiveHint: boolean;
}

/**
 * Computes normalized preview, count, and hint state for UpcomingMeetingsCard,
 * filtering out events that have already ended relative to `nowMs`.
 */
export function resolveUpcomingMeetingsCardState(input: {
  events: readonly UpcomingAgendaEvent[];
  more?: boolean;
  role: OrgRole;
  isRecordingActive: boolean;
  expanded: boolean;
  pendingAgendaIds?: ReadonlySet<string>;
  nowMs?: number;
}): UpcomingMeetingsCardState {
  const activeEvents = filterActiveUpcomingAgendaEvents(input.events, input.nowMs);
  const hasMorePreview = activeEvents.length > UPCOMING_AGENDA_PREVIEW_LIMIT;
  const visibleEvents =
    input.expanded || !hasMorePreview
      ? activeEvents
      : activeEvents.slice(0, UPCOMING_AGENDA_PREVIEW_LIMIT);
  const hiddenCount = activeEvents.length - visibleEvents.length;
  const countLabel = input.more ? `${activeEvents.length}+` : String(activeEvents.length);
  const hasUnrecordedEvent = activeEvents.some(
    (event) => !event.meetingId && !input.pendingAgendaIds?.has(event.id.toLowerCase()),
  );
  const showRecordingActiveHint =
    input.isRecordingActive && input.role !== 'viewer' && hasUnrecordedEvent;

  return {
    activeEvents,
    visibleEvents,
    hasMorePreview,
    hiddenCount,
    countLabel,
    showRecordingActiveHint,
  };
}

/**
 * Strictly parses and bounds `meetings.agenda.prep` payloads, stripping control characters
 * and omitting malformed or empty items.
 */
export function sanitizeAgendaPrep(raw: unknown): AgendaPrepResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['enabled'] !== 'boolean' || !Array.isArray(obj['items'])) return null;
  const items: AgendaPrepItem[] = [];
  const seenAgendaIds = new Set<string>();
  for (const entry of obj['items']) {
    if (items.length >= AGENDA_PREP_MAX_ITEMS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec['agendaId'] !== 'string' || !isValidUuid(rec['agendaId'])) continue;
    if (typeof rec['previousMeetingId'] !== 'string' || !isValidUuid(rec['previousMeetingId'])) continue;
    const agendaId = rec['agendaId'].toLowerCase();
    if (seenAgendaIds.has(agendaId)) continue;
    const previousMeetingId = rec['previousMeetingId'].toLowerCase();
    const previousMeetingTitle = cleanPrepText(rec['previousMeetingTitle'], AGENDA_PREP_LINE_MAX);
    if (!previousMeetingTitle) continue;
    if (typeof rec['previousMeetingDate'] !== 'string' || Number.isNaN(Date.parse(rec['previousMeetingDate']))) {
      continue;
    }
    if (!Array.isArray(rec['decisions']) || !Array.isArray(rec['openActions'])) continue;

    const decisions: string[] = [];
    for (const d of rec['decisions']) {
      if (decisions.length >= AGENDA_PREP_DECISIONS_MAX) break;
      const clean = cleanPrepText(d, AGENDA_PREP_LINE_MAX);
      if (clean) decisions.push(clean);
    }

    const openActions: AgendaPrepActionItem[] = [];
    for (const a of rec['openActions']) {
      if (openActions.length >= AGENDA_PREP_ACTIONS_MAX) break;
      if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
      const aRec = a as Record<string, unknown>;
      const title = cleanPrepText(aRec['title'], AGENDA_PREP_LINE_MAX);
      if (!title) continue;
      const dueDate =
        typeof aRec['dueDate'] === 'string' && aRec['dueDate'].trim().length > 0
          ? aRec['dueDate'].replace(PREP_CONTROL_CHAR_RE, '').trim().slice(0, 10)
          : null;
      openActions.push({ title, dueDate });
    }

    if (decisions.length === 0 && openActions.length === 0) continue;
    seenAgendaIds.add(agendaId);
    items.push({
      agendaId,
      previousMeetingId,
      previousMeetingTitle,
      previousMeetingDate: rec['previousMeetingDate'],
      decisions,
      openActions,
    });
  }
  return { enabled: obj['enabled'], items };
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function parseStrictIsoTimestamp(raw: unknown): { ms: number; subMsNanos: number } | null {
  if (typeof raw !== 'string') return null;
  const match = STRICT_ISO_TIMESTAMP_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInGregorianMonth(year, month)
  ) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  const sign = match[8];
  const tzHourStr = match[9];
  const tzMinuteStr = match[10];
  let offsetMinutes = 0;
  if (sign && tzHourStr && tzMinuteStr) {
    const tzHour = Number(tzHourStr);
    const tzMinute = Number(tzMinuteStr);
    if (tzHour > 23 || tzMinute > 59) return null;
    offsetMinutes = (sign === '+' ? -1 : 1) * (tzHour * 60 + tzMinute);
  }
  const frac = match[7] ?? '';
  const millis = frac.length > 0 ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;
  const subMsNanos = frac.length > 3 ? Number(frac.slice(3, 9).padEnd(6, '0')) : 0;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, millis);
  const ms = utc.getTime() + offsetMinutes * 60_000;
  return Number.isFinite(ms) ? { ms, subMsNanos } : null;
}

export function sanitizeAgendaNext(raw: unknown): AgendaNextResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['enabled'] !== 'boolean' || !Array.isArray(obj['events'])) return null;
  const events: AgendaNextEvent[] = [];
  for (const entry of obj['events']) {
    if (events.length >= AGENDA_PREP_MAX_ITEMS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' && isValidUuid(rec['id']) ? rec['id'].toLowerCase() : undefined;
    if (typeof rec['title'] !== 'string') continue;
    const startsAt = rec['startsAt'];
    const endsAt = rec['endsAt'];
    const startParsed = parseStrictIsoTimestamp(startsAt);
    const endParsed = parseStrictIsoTimestamp(endsAt);
    if (
      typeof startsAt !== 'string' ||
      typeof endsAt !== 'string' ||
      startParsed === null ||
      endParsed === null ||
      endParsed.ms < startParsed.ms ||
      (endParsed.ms === startParsed.ms && endParsed.subMsNanos < startParsed.subMsNanos)
    ) {
      continue;
    }
    const title = cleanPrepText(rec['title'], MEETING_SEARCH_MAX);
    const cleanedJoinHost =
      typeof rec['joinHost'] === 'string'
        ? stripControlsAndInvisible(rec['joinHost']).trim()
        : '';
    const joinHost =
      cleanedJoinHost.length > 0 ? sliceUtf16Safe(cleanedJoinHost, 100).trim() || null : null;
    events.push({
      ...(id ? { id } : {}),
      title,
      startsAt,
      endsAt,
      joinHost,
    });
  }
  return { enabled: obj['enabled'], events };
}

export interface UpcomingPrepCard {
  agendaId: string;
  upcomingTitle: string | null;
  upcomingStartsAt: string | null;
  upcomingEndsAt: string | null;
  upcomingPlatform: string | null;
  previousMeetingId: string;
  previousMeetingTitle: string;
  previousMeetingDate: string;
  decisions: string[];
  openActions: AgendaPrepActionItem[];
}

export function buildUpcomingPrepCards(
  prep: AgendaPrepResult,
  next?: AgendaNextResult | null,
): UpcomingPrepCard[] {
  if (!prep.enabled) return [];
  const eventsById = new Map<string, AgendaNextEvent>();
  if (next?.enabled) {
    for (const ev of next.events) {
      if (ev.id && !eventsById.has(ev.id.toLowerCase())) {
        eventsById.set(ev.id.toLowerCase(), ev);
      }
    }
  }
  return prep.items.map((item) => {
    const matched = eventsById.get(item.agendaId.toLowerCase());
    return {
      agendaId: item.agendaId,
      upcomingTitle: matched?.title ? matched.title : null,
      upcomingStartsAt: matched?.startsAt ?? null,
      upcomingEndsAt: matched?.endsAt ?? null,
      upcomingPlatform: agendaJoinHostLabel(matched?.joinHost),
      previousMeetingId: item.previousMeetingId,
      previousMeetingTitle: item.previousMeetingTitle,
      previousMeetingDate: item.previousMeetingDate,
      decisions: item.decisions,
      openActions: item.openActions,
    };
  });
}

export function normalizeOpenActionsSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replaceAll('\u0000', '').trim();
  return sliceSurrogateSafe(cleaned, OPEN_ACTIONS_SEARCH_MAX).trim();
}

export function buildOpenFocusAskInput(options?: {
  ownerScope?: OpenActionOwnerScope;
  overdueOnly?: boolean;
  partyId?: string | null;
  dealId?: string | null;
  projectId?: string | null;
  q?: string | null;
}): OpenFocusAsk {
  const ownerScope =
    options?.ownerScope === 'mine' || options?.ownerScope === 'unassigned'
      ? options.ownerScope
      : 'all';
  const q = normalizeOpenActionsSearchQuery(options?.q);
  return {
    ...(ownerScope !== 'all' ? { ownerScope } : {}),
    ...(options?.overdueOnly === true ? { overdueOnly: true } : {}),
    ...(typeof options?.partyId === 'string' && isValidUuid(options.partyId)
      ? { partyId: options.partyId }
      : {}),
    ...(typeof options?.dealId === 'string' && isValidUuid(options.dealId)
      ? { dealId: options.dealId }
      : {}),
    ...(typeof options?.projectId === 'string' && isValidUuid(options.projectId)
      ? { projectId: options.projectId }
      : {}),
    ...(q.length > 0 ? { q } : {}),
  };
}

export function buildOpenActionsInput(options?: {
  ownerScope?: OpenActionOwnerScope;
  overdueOnly?: boolean;
  partyId?: string | null;
  dealId?: string | null;
  projectId?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
}): OpenActionItemsInput {
  const filterPart = buildOpenFocusAskInput(options);
  const limit = Math.min(Math.max(1, Math.trunc(options?.limit ?? OPEN_ACTIONS_PAGE_LIMIT)), 100);
  const rawOffset = Math.trunc(options?.offset ?? 0);
  const offset = Math.min(Math.max(0, rawOffset), OPEN_ACTIONS_OFFSET_MAX);
  return {
    ...filterPart,
    limit,
    ...(offset > 0 ? { offset } : {}),
  };
}

export function mergeOpenActionPages(
  pages: readonly (readonly OpenActionItemRow[])[],
): OpenActionItemRow[] {
  const seen = new Set<string>();
  const merged: OpenActionItemRow[] = [];
  for (const page of pages) {
    for (const row of page) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      merged.push(row);
    }
  }
  return merged;
}

export function nextOpenActionsOffset(
  currentOffset: number,
  lastPage: Pick<OpenActionItemsResult, 'rows' | 'hasMore'>,
): number | undefined {
  if (!lastPage.hasMore || lastPage.rows.length === 0) return undefined;
  const next = currentOffset + lastPage.rows.length;
  if (next > OPEN_ACTIONS_OFFSET_MAX) return undefined;
  return next;
}

export function canDismissOpenAction(
  row: Pick<OpenActionItemRow, 'assigned' | 'isRecorder'>,
  role: OrgRole,
): boolean {
  return role !== 'viewer' && row.isRecorder && !row.assigned;
}

export function openActionTaskStatusLabelKey(
  status: NonNullable<OpenActionItemRow['taskStatus']>,
): `meetings.openActions.taskStatus.${NonNullable<OpenActionItemRow['taskStatus']>}` {
  return `meetings.openActions.taskStatus.${status}`;
}

const CONTACT_VALUE_RE = /(?:\S+@\S+\.\S+|\+?\d[\d\s().-]{6,}\d)/;

function cleanShareOwner(who: string): string | null {
  const trimmed = who.trim();
  if (!trimmed || CONTACT_VALUE_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Formats ONLY published minutes (title, held time, published summary, published decisions, and published action items)
 * for 1-tap copy or native share. Never reads drafts, transcripts, audio metadata, or attendee lists/contacts.
 */
export function formatPublishedMinutesForShare(input: {
  title: string;
  heldAtLabel?: string | null;
  results: MeetingResults | null | undefined;
  locale: Locale;
}): string | null {
  const results = input.results;
  if (!results) return null;

  const summary = results.published?.summary.trim() ?? '';
  const decisions = cleanDecisions(results.published?.decisions);
  const publishedItems = results.items.filter((item) => item.stage === 'published' && item.title.trim().length > 0);

  if (summary.length === 0 && decisions.length === 0 && publishedItems.length === 0) {
    return null;
  }

  const sections: string[] = [];
  const cleanTitle = input.title.trim();
  const heldAt = input.heldAtLabel?.trim() ?? '';
  if (cleanTitle) {
    sections.push(heldAt ? `${cleanTitle}\n${heldAt}` : cleanTitle);
  } else if (heldAt) {
    sections.push(heldAt);
  }

  if (summary) {
    const label = input.locale === 'vi' ? 'Tóm tắt' : 'Summary';
    sections.push(`${label}:\n${summary}`);
  }

  if (decisions.length > 0) {
    const label = input.locale === 'vi' ? 'Quyết định' : 'Decisions';
    sections.push(`${label}:\n${decisions.map((decision) => `- ${decision}`).join('\n')}`);
  }

  if (publishedItems.length > 0) {
    const label = input.locale === 'vi' ? 'Việc cần làm' : 'Action items';
    const itemLines = publishedItems.map((item) => {
      const meta: string[] = [];
      const owner = cleanShareOwner(item.who);
      if (owner) meta.push(owner);
      const due = formatActionItemDue(item, input.locale);
      if (due) meta.push(due);
      const itemTitle = item.title.trim();
      return meta.length > 0 ? `- ${itemTitle} (${meta.join(', ')})` : `- ${itemTitle}`;
    });
    sections.push(`${label}:\n${itemLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

export function selectCleanActionItems(items: readonly MeetingActionItem[]): MeetingActionItem[] {
  return items.filter((item) => item.status === 'suggested' && item.clean === true && isValidUuid(item.id));
}

export type MeetingFailureReasonKey =
  | 'offline'
  | 'viewer'
  | 'module-disabled'
  | 'not-found'
  | 'already-accepted'
  | 'already-dismissed'
  | 'no-clean-items'
  | 'minutes-link-off'
  | 'minutes-not-published'
  | 'minutes-link-limit'
  | 'minutes-link-not-found'
  | 'vy-not-allowed'
  | 'ai-budget'
  | 'ai-stopped'
  | 'summary-off'
  | 'summary-busy'
  | 'ask-off'
  | 'ask-busy'
  | 'digest-off'
  | 'digest-busy'
  | 'open-focus-off'
  | 'speaker-label-gone'
  | 'speaker-name-invalid'
  | 'speaker-name-taken'
  | 'speaker-name-unchanged'
  | 'speaker-personal-data'
  | 'speaker-redaction-forged'
  | 'transcribe-running'
  | 'transcript-empty'
  | 'draft-exists'
  | 'already-copied'
  | 'summary-source-changed'
  | 'summary-template-changed'
  | 'summary-result-unavailable'
  | 'draft-not-reviewed'
  | 'stale-transcript-review'
  | 'nothing-to-publish'
  | 'chapter-anchor-lost'
  | 'template-mismatch'
  | 'minutes-template-not-found'
  | 'minutes-template-archived'
  | 'minutes-template-name-taken'
  | 'minutes-template-sections-invalid'
  | 'minutes-templates-max'
  | 'meeting-settings-invalid'
  | 'template-locked'
  | 'too-many-items'
  | 'invalid-reader'
  | 'reader-ineligible'
  | 'reader-already-added'
  | 'cannot-remove-recorder'
  | 'not-attendees-visibility'
  | 'meeting-title-empty'
  | 'meeting-title-too-long'
  | 'link-target-not-found'
  | 'link-not-found'
  | 'meeting-has-deal'
  | 'meeting-has-project'
  | 'deal-link-unavailable'
  | 'project-link-unavailable'
  | 'crm-module-disabled'
  | 'projects-module-disabled'
  | 'label-invalid'
  | 'label-limit'
  | 'label-not-found'
  | 'notes-stale'
  | 'notes-too-long'
  | 'notes-empty'
  | 'transcript-export-empty'
  | 'transcript-export-decode'
  | 'chapter-not-anchored'
  | 'chapter-duplicate-second'
  | 'chapter-title-empty'
  | 'chapter-title-too-long'
  | 'chapter-title-multiline'
  | 'chapter-title-control'
  | 'chapter-title-contact'
  | 'chapters-already-copied'
  | 'chapters-stale'
  | 'draft-chapters-exist'
  | 'highlight-limit'
  | 'highlight-not-anchored'
  | 'highlight-not-found'
  | 'transcript-segment-not-found'
  | 'redaction-stale'
  | 'redaction-span-mismatch'
  | 'redaction-duplicate-selection'
  | 'redaction-published-immutable'
  | 'redaction-too-long'
  | 'series-self'
  | 'series-order'
  | 'series-conflict'
  | 'transcript-word-invalid'
  | 'transcript-word-unchanged'
  | 'transcript-not-draft'
  | 'transcript-segment-stale'
  | 'transcript-word-not-found'
  | 'transcript-text-too-long'
  | 'transcript-replacement-personal-data'
  | 'word-lookalikes-busy'
  | 'word-lookalikes-too-long'
  | 'word-lookalikes-timeout'
  | 'word-lookalikes-failed'
  | 'chat-recap-not-published'
  | 'chat-recap-redacted'
  | 'chat-recap-empty'
  | 'chat-recap-off'
  | 'chat-recap-busy'
  | 'followup-no-published'
  | 'followup-no-draft'
  | 'followup-stale'
  | 'followup-unpublished-unconfirmed'
  | 'followup-not-reviewed'
  | 'followup-text-invalid'
  | 'followup-bilingual-style'
  | 'followup-recipient-invalid'
  | 'followup-too-many-recipients'
  | 'followup-outsider-unconfirmed'
  | 'followup-limit'
  | 'followup-already-sent'
  | 'followup-too-large'
  | 'followup-version-not-found'
  | 'followup-version-stage'
  | 'followup-version-incomplete'
  | 'followup-reply-no-inbox'
  | 'followup-reply-auto-draft-off'
  | 'followup-reply-busy'
  | 'next-meeting-no-minutes'
  | 'next-meeting-date-invalid'
  | 'next-meeting-past'
  | 'next-meeting-slot-busy'
  | 'brief-off'
  | 'brief-busy'
  | 'tracker-term-taken'
  | 'tracker-max'
  | 'tracker-term-not-found'
  | 'time-zone-not-served'
  | 'calendar-not-found'
  | 'calendar-not-active'
  | 'calendar-read-scope-missing'
  | 'place-stale'
  | 'meeting-place-too-long'
  | 'catch-up-off'
  | 'catch-up-busy'
  | 'catch-up-redacted'
  | 'catch-up-not-published'
  | 'translate-off'
  | 'translation-nothing'
  | 'translation-language-off'
  | 'translate-running'
  | 'translation-stale'
  | 'minutes-version-stale'
  | 'minutes-version-text-rejected'
  | 'minutes-version-too-large'
  | 'minutes-version-segments-invalid'
  | 'glossary-term-taken'
  | 'glossary-term-not-found'
  | 'glossary-max'
  | 'item-locked'
  | 'invalid-input'
  | 'stale'
  | 'rate-limited'
  | 'kernel-step-up'
  | 'auth'
  | 'refused';

/**
 * Maps unknown errors to safe localized user feedback without echoing raw server text, tokens, or PII.
 */
export function safeMeetingErrorKey(
  reason: MeetingFailureReasonKey,
):
  | 'meetings.detail.offlineReadOnly'
  | 'meetings.detail.viewerReadOnly'
  | 'meetings.moduleDisabled'
  | 'meetings.detail.error.notFound'
  | 'meetings.detail.alreadyAccepted'
  | 'meetings.openActions.alreadyDismissed'
  | 'meetings.detail.bulkAcceptNoneLeft'
  | 'meetings.minutesLink.error.disabledByOrg'
  | 'meetings.minutesLink.error.notPublished'
  | 'meetings.minutesLink.error.limitReached'
  | 'meetings.minutesLink.error.notFound'
  | 'meetings.detail.vy.error.notAllowed'
  | 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.vy.codes.AI_STOPPED'
  | 'meetings.detail.vy.error.off'
  | 'meetings.detail.vy.error.busy'
  | 'meetings.detail.ask.error.off'
  | 'meetings.detail.ask.error.busy'
  | 'meetings.digest.error.off'
  | 'meetings.digest.error.busy'
  | 'meetings.openActions.focus.why.off'
  | 'meetings.detail.speaker.error.labelGone'
  | 'meetings.detail.speaker.error.invalidName'
  | 'meetings.detail.speaker.error.nameTaken'
  | 'meetings.detail.speaker.error.unchanged'
  | 'meetings.detail.speaker.error.personalData'
  | 'meetings.detail.speaker.error.redactionForged'
  | 'meetings.detail.vy.error.transcribeRunning'
  | 'meetings.detail.vy.codes.SUMMARY_NO_TRANSCRIPT'
  | 'meetings.detail.vy.error.draftExists'
  | 'meetings.detail.vy.error.alreadyCopied'
  | 'meetings.detail.vy.error.sourceChanged'
  | 'meetings.detail.vy.error.templateChanged'
  | 'meetings.detail.vy.error.resultUnavailable'
  | 'meetings.detail.publish.error.notReviewed'
  | 'meetings.detail.publish.error.staleTranscriptReview'
  | 'meetings.detail.publish.error.nothingToPublish'
  | 'meetings.detail.publish.error.chapterAnchorLost'
  | 'meetings.detail.draft.error.templateMismatch'

  | 'meetings.admin.templates.errorNameTaken'
  | 'meetings.admin.templates.errorSectionsInvalid'
  | 'meetings.admin.templates.errorMax'
  | 'meetings.admin.settings.errorInvalid'
  | 'meetings.detail.settings.template.error.notFound'
  | 'meetings.detail.settings.template.error.archived'
  | 'meetings.detail.settings.template.error.locked'
  | 'meetings.detail.actionItem.error.tooManyItems'
  | 'meetings.detail.actionItem.error.invalidReader'
  | 'meetings.detail.settings.readers.error.ineligible'
  | 'meetings.detail.settings.readers.error.alreadyAdded'
  | 'meetings.detail.settings.readers.error.cannotRemoveRecorder'
  | 'meetings.detail.settings.readers.error.notAttendeesVisibility'
  | 'meetings.detail.rename.validation.empty'
  | 'meetings.detail.rename.error.tooLong'
  | 'meetings.detail.links.error.targetNotFound'
  | 'meetings.detail.links.error.linkNotFound'
  | 'meetings.detail.links.error.meetingHasDeal'
  | 'meetings.detail.links.error.meetingHasProject'
  | 'meetings.detail.links.error.dealUnavailable'
  | 'meetings.detail.links.error.projectUnavailable'
  | 'meetings.detail.links.error.crmDisabled'
  | 'meetings.detail.links.error.projectsDisabled'
  | 'meetings.detail.labels.error.invalid'
  | 'meetings.detail.labels.error.limit'
  | 'meetings.detail.labels.error.notFound'
  | 'meetings.detail.notes.error.stale'
  | 'meetings.detail.notes.error.tooLong'
  | 'meetings.detail.notes.error.empty'
  | 'meetings.detail.transcript.export.empty'
  | 'meetings.detail.transcript.export.decodeError'
  | 'meetings.detail.chapters.error.notAnchored'
  | 'meetings.detail.chapters.error.duplicateSecond'
  | 'meetings.detail.chapters.error.titleEmpty'
  | 'meetings.detail.chapters.error.titleTooLong'
  | 'meetings.detail.chapters.error.titleMultiline'
  | 'meetings.detail.chapters.error.titleControl'
  | 'meetings.detail.chapters.error.titleContact'
  | 'meetings.detail.chapters.error.alreadyCopied'
  | 'meetings.detail.chapters.error.stale'
  | 'meetings.detail.chapters.error.draftExists'
  | 'meetings.detail.highlights.error.limit'
  | 'meetings.detail.highlights.error.notAnchored'
  | 'meetings.detail.highlights.error.notFound'
  | 'meetings.detail.transcriptEdit.error.segmentNotFound'
  | 'meetings.detail.redaction.error.stale'
  | 'meetings.detail.redaction.error.spanMismatch'
  | 'meetings.detail.redaction.error.duplicateSelection'
  | 'meetings.detail.redaction.error.publishedImmutable'
  | 'meetings.detail.redaction.error.tooLong'
  | 'meetings.detail.series.error.self'
  | 'meetings.detail.series.error.order'
  | 'meetings.detail.series.error.conflict'
  | 'meetings.detail.wordReplace.error.wordInvalid'
  | 'meetings.detail.wordReplace.error.unchanged'
  | 'meetings.detail.wordReplace.error.notDraft'
  | 'meetings.detail.wordReplace.error.segmentStale'
  | 'meetings.detail.wordReplace.error.wordNotFound'
  | 'meetings.detail.wordReplace.error.textTooLong'
  | 'meetings.detail.wordReplace.error.personalData'
  | 'meetings.detail.wordReplace.error.lookalikesBusy'
  | 'meetings.detail.wordReplace.error.lookalikesTooLong'
  | 'meetings.detail.wordReplace.error.lookalikesTimeout'
  | 'meetings.detail.wordReplace.error.lookalikesFailed'
  | 'meetings.detail.chatRecap.error.notPublished'
  | 'meetings.detail.chatRecap.error.redacted'
  | 'meetings.detail.chatRecap.error.empty'
  | 'meetings.detail.chatRecap.error.off'
  | 'meetings.detail.chatRecap.error.busy'
  | 'meetings.detail.followup.error.noPublished'
  | 'meetings.detail.followup.error.noDraft'
  | 'meetings.detail.followup.error.stale'
  | 'meetings.detail.followup.error.unpublishedUnconfirmed'
  | 'meetings.detail.followup.error.notReviewed'
  | 'meetings.detail.followup.error.textInvalid'
  | 'meetings.detail.followup.error.bilingualStyle'
  | 'meetings.detail.followup.error.recipientInvalid'
  | 'meetings.detail.followup.error.tooManyRecipients'
  | 'meetings.detail.followup.error.outsiderUnconfirmed'
  | 'meetings.detail.followup.error.limit'
  | 'meetings.detail.followup.error.alreadySent'
  | 'meetings.detail.followup.error.tooLarge'
  | 'meetings.detail.followup.error.versionNotFound'
  | 'meetings.detail.followup.error.versionStage'
  | 'meetings.detail.followup.error.versionIncomplete'
  | 'meetings.detail.followupReplies.error.noInbox'
  | 'meetings.detail.followupReplies.error.autoDraftOff'
  | 'meetings.detail.followupReplies.error.busy'
  | 'meetings.detail.next.error.noMinutes'
  | 'meetings.detail.next.error.dateInvalid'
  | 'meetings.detail.next.error.past'
  | 'meetings.detail.next.error.slotBusy'
  | 'meetings.detail.brief.error.off'
  | 'meetings.detail.brief.error.busy'
  | 'meetings.insights.trackers.error.taken'
  | 'meetings.insights.trackers.error.max'
  | 'meetings.insights.trackers.error.notFound'
  | 'meetings.settings.error.timeZoneNotServed'
  | 'meetings.settings.error.calendarNotFound'
  | 'meetings.settings.error.calendarNotActive'
  | 'meetings.settings.error.calendarReadScopeMissing'
  | 'meetings.detail.place.error.stale'
  | 'meetings.detail.place.error.tooLong'
  | 'meetings.detail.catchUp.error.off'
  | 'meetings.detail.catchUp.error.busy'
  | 'meetings.detail.catchUp.error.redacted'
  | 'meetings.detail.catchUp.error.notPublished'
  | 'meetings.detail.translation.error.off'
  | 'meetings.detail.translation.error.nothing'
  | 'meetings.detail.translation.error.languageOff'
  | 'meetings.detail.translation.error.running'
  | 'meetings.detail.translation.error.stale'
  | 'meetings.detail.minutesVersion.modal.error.stale'
  | 'meetings.detail.minutesVersion.modal.error.textRejected'
  | 'meetings.detail.minutesVersion.modal.error.tooLarge'
  | 'meetings.detail.minutesVersion.modal.error.segmentsInvalid'
  | 'meetings.admin.glossary.error.taken'
  | 'meetings.admin.glossary.error.notFound'
  | 'meetings.admin.glossary.error.max'
  | 'meetings.detail.actionItem.error.locked'
  | 'meetings.detail.error.invalidInput'
  | 'meetings.detail.error.stale'
  | 'meetings.detail.error.rateLimited'
  | 'stepUp.kernel'
  | 'meetings.detail.error.forbidden'
  | 'meetings.detail.error.refused' {
  switch (reason) {
    case 'offline':
      return 'meetings.detail.offlineReadOnly';
    case 'viewer':
      return 'meetings.detail.viewerReadOnly';
    case 'module-disabled':
      return 'meetings.moduleDisabled';
    case 'not-found':
      return 'meetings.detail.error.notFound';
    case 'already-accepted':
      return 'meetings.detail.alreadyAccepted';
    case 'already-dismissed':
      return 'meetings.openActions.alreadyDismissed';
    case 'no-clean-items':
      return 'meetings.detail.bulkAcceptNoneLeft';
    case 'minutes-link-off':
      return 'meetings.minutesLink.error.disabledByOrg';
    case 'minutes-not-published':
      return 'meetings.minutesLink.error.notPublished';
    case 'minutes-link-limit':
      return 'meetings.minutesLink.error.limitReached';
    case 'minutes-link-not-found':
      return 'meetings.minutesLink.error.notFound';
    case 'vy-not-allowed':
      return 'meetings.detail.vy.error.notAllowed';
    case 'ai-budget':
      return 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED';
    case 'ai-stopped':
      return 'meetings.detail.vy.codes.AI_STOPPED';
    case 'summary-off':
      return 'meetings.detail.vy.error.off';
    case 'summary-busy':
      return 'meetings.detail.vy.error.busy';
    case 'ask-off':
      return 'meetings.detail.ask.error.off';
    case 'ask-busy':
      return 'meetings.detail.ask.error.busy';
    case 'digest-off':
      return 'meetings.digest.error.off';
    case 'digest-busy':
      return 'meetings.digest.error.busy';
    case 'open-focus-off':
      return 'meetings.openActions.focus.why.off';
    case 'speaker-label-gone':
      return 'meetings.detail.speaker.error.labelGone';
    case 'speaker-name-invalid':
      return 'meetings.detail.speaker.error.invalidName';
    case 'speaker-name-taken':
      return 'meetings.detail.speaker.error.nameTaken';
    case 'speaker-name-unchanged':
      return 'meetings.detail.speaker.error.unchanged';
    case 'speaker-personal-data':
      return 'meetings.detail.speaker.error.personalData';
    case 'speaker-redaction-forged':
      return 'meetings.detail.speaker.error.redactionForged';
    case 'transcribe-running':
      return 'meetings.detail.vy.error.transcribeRunning';
    case 'transcript-empty':
      return 'meetings.detail.vy.codes.SUMMARY_NO_TRANSCRIPT';
    case 'draft-exists':
      return 'meetings.detail.vy.error.draftExists';
    case 'already-copied':
      return 'meetings.detail.vy.error.alreadyCopied';
    case 'summary-source-changed':
      return 'meetings.detail.vy.error.sourceChanged';
    case 'summary-template-changed':
      return 'meetings.detail.vy.error.templateChanged';
    case 'summary-result-unavailable':
      return 'meetings.detail.vy.error.resultUnavailable';
    case 'draft-not-reviewed':
      return 'meetings.detail.publish.error.notReviewed';
    case 'stale-transcript-review':
      return 'meetings.detail.publish.error.staleTranscriptReview';
    case 'nothing-to-publish':
      return 'meetings.detail.publish.error.nothingToPublish';
    case 'chapter-anchor-lost':
      return 'meetings.detail.publish.error.chapterAnchorLost';
    case 'template-mismatch':
      return 'meetings.detail.draft.error.templateMismatch';

    case 'minutes-template-name-taken':
      return 'meetings.admin.templates.errorNameTaken';
    case 'minutes-template-sections-invalid':
      return 'meetings.admin.templates.errorSectionsInvalid';
    case 'minutes-templates-max':
      return 'meetings.admin.templates.errorMax';
    case 'meeting-settings-invalid':
      return 'meetings.admin.settings.errorInvalid';
    case 'minutes-template-not-found':
      return 'meetings.detail.settings.template.error.notFound';
    case 'minutes-template-archived':
      return 'meetings.detail.settings.template.error.archived';
    case 'template-locked':
      return 'meetings.detail.settings.template.error.locked';
    case 'too-many-items':
      return 'meetings.detail.actionItem.error.tooManyItems';
    case 'invalid-reader':
      return 'meetings.detail.actionItem.error.invalidReader';
    case 'reader-ineligible':
      return 'meetings.detail.settings.readers.error.ineligible';
    case 'reader-already-added':
      return 'meetings.detail.settings.readers.error.alreadyAdded';
    case 'cannot-remove-recorder':
      return 'meetings.detail.settings.readers.error.cannotRemoveRecorder';
    case 'not-attendees-visibility':
      return 'meetings.detail.settings.readers.error.notAttendeesVisibility';
    case 'meeting-title-empty':
      return 'meetings.detail.rename.validation.empty';
    case 'meeting-title-too-long':
      return 'meetings.detail.rename.error.tooLong';
    case 'link-target-not-found':
      return 'meetings.detail.links.error.targetNotFound';
    case 'link-not-found':
      return 'meetings.detail.links.error.linkNotFound';
    case 'meeting-has-deal':
      return 'meetings.detail.links.error.meetingHasDeal';
    case 'meeting-has-project':
      return 'meetings.detail.links.error.meetingHasProject';
    case 'deal-link-unavailable':
      return 'meetings.detail.links.error.dealUnavailable';
    case 'project-link-unavailable':
      return 'meetings.detail.links.error.projectUnavailable';
    case 'crm-module-disabled':
      return 'meetings.detail.links.error.crmDisabled';
    case 'projects-module-disabled':
      return 'meetings.detail.links.error.projectsDisabled';
    case 'label-invalid':
      return 'meetings.detail.labels.error.invalid';
    case 'label-limit':
      return 'meetings.detail.labels.error.limit';
    case 'label-not-found':
      return 'meetings.detail.labels.error.notFound';
    case 'notes-stale':
      return 'meetings.detail.notes.error.stale';
    case 'notes-too-long':
      return 'meetings.detail.notes.error.tooLong';
    case 'notes-empty':
      return 'meetings.detail.notes.error.empty';
    case 'transcript-export-empty':
      return 'meetings.detail.transcript.export.empty';
    case 'transcript-export-decode':
      return 'meetings.detail.transcript.export.decodeError';
    case 'chapter-not-anchored':
      return 'meetings.detail.chapters.error.notAnchored';
    case 'chapter-duplicate-second':
      return 'meetings.detail.chapters.error.duplicateSecond';
    case 'chapter-title-empty':
      return 'meetings.detail.chapters.error.titleEmpty';
    case 'chapter-title-too-long':
      return 'meetings.detail.chapters.error.titleTooLong';
    case 'chapter-title-multiline':
      return 'meetings.detail.chapters.error.titleMultiline';
    case 'chapter-title-control':
      return 'meetings.detail.chapters.error.titleControl';
    case 'chapter-title-contact':
      return 'meetings.detail.chapters.error.titleContact';
    case 'chapters-already-copied':
      return 'meetings.detail.chapters.error.alreadyCopied';
    case 'chapters-stale':
      return 'meetings.detail.chapters.error.stale';
    case 'draft-chapters-exist':
      return 'meetings.detail.chapters.error.draftExists';
    case 'highlight-limit':
      return 'meetings.detail.highlights.error.limit';
    case 'highlight-not-anchored':
      return 'meetings.detail.highlights.error.notAnchored';
    case 'highlight-not-found':
      return 'meetings.detail.highlights.error.notFound';
    case 'transcript-segment-not-found':
      return 'meetings.detail.transcriptEdit.error.segmentNotFound';
    case 'redaction-stale':
      return 'meetings.detail.redaction.error.stale';
    case 'redaction-span-mismatch':
      return 'meetings.detail.redaction.error.spanMismatch';
    case 'redaction-duplicate-selection':
      return 'meetings.detail.redaction.error.duplicateSelection';
    case 'redaction-published-immutable':
      return 'meetings.detail.redaction.error.publishedImmutable';
    case 'redaction-too-long':
      return 'meetings.detail.redaction.error.tooLong';
    case 'series-self':
      return 'meetings.detail.series.error.self';
    case 'series-order':
      return 'meetings.detail.series.error.order';
    case 'series-conflict':
      return 'meetings.detail.series.error.conflict';
    case 'transcript-word-invalid':
      return 'meetings.detail.wordReplace.error.wordInvalid';
    case 'transcript-word-unchanged':
      return 'meetings.detail.wordReplace.error.unchanged';
    case 'transcript-not-draft':
      return 'meetings.detail.wordReplace.error.notDraft';
    case 'transcript-segment-stale':
      return 'meetings.detail.wordReplace.error.segmentStale';
    case 'transcript-word-not-found':
      return 'meetings.detail.wordReplace.error.wordNotFound';
    case 'transcript-text-too-long':
      return 'meetings.detail.wordReplace.error.textTooLong';
    case 'transcript-replacement-personal-data':
      return 'meetings.detail.wordReplace.error.personalData';
    case 'word-lookalikes-busy':
      return 'meetings.detail.wordReplace.error.lookalikesBusy';
    case 'word-lookalikes-too-long':
      return 'meetings.detail.wordReplace.error.lookalikesTooLong';
    case 'word-lookalikes-timeout':
      return 'meetings.detail.wordReplace.error.lookalikesTimeout';
    case 'word-lookalikes-failed':
      return 'meetings.detail.wordReplace.error.lookalikesFailed';
    case 'chat-recap-not-published':
      return 'meetings.detail.chatRecap.error.notPublished';
    case 'chat-recap-redacted':
      return 'meetings.detail.chatRecap.error.redacted';
    case 'chat-recap-empty':
      return 'meetings.detail.chatRecap.error.empty';
    case 'chat-recap-off':
      return 'meetings.detail.chatRecap.error.off';
    case 'chat-recap-busy':
      return 'meetings.detail.chatRecap.error.busy';
    case 'followup-no-published':
      return 'meetings.detail.followup.error.noPublished';
    case 'followup-no-draft':
      return 'meetings.detail.followup.error.noDraft';
    case 'followup-stale':
      return 'meetings.detail.followup.error.stale';
    case 'followup-unpublished-unconfirmed':
      return 'meetings.detail.followup.error.unpublishedUnconfirmed';
    case 'followup-not-reviewed':
      return 'meetings.detail.followup.error.notReviewed';
    case 'followup-text-invalid':
      return 'meetings.detail.followup.error.textInvalid';
    case 'followup-bilingual-style':
      return 'meetings.detail.followup.error.bilingualStyle';
    case 'followup-recipient-invalid':
      return 'meetings.detail.followup.error.recipientInvalid';
    case 'followup-too-many-recipients':
      return 'meetings.detail.followup.error.tooManyRecipients';
    case 'followup-outsider-unconfirmed':
      return 'meetings.detail.followup.error.outsiderUnconfirmed';
    case 'followup-limit':
      return 'meetings.detail.followup.error.limit';
    case 'followup-already-sent':
      return 'meetings.detail.followup.error.alreadySent';
    case 'followup-too-large':
      return 'meetings.detail.followup.error.tooLarge';
    case 'followup-version-not-found':
      return 'meetings.detail.followup.error.versionNotFound';
    case 'followup-version-stage':
      return 'meetings.detail.followup.error.versionStage';
    case 'followup-version-incomplete':
      return 'meetings.detail.followup.error.versionIncomplete';
    case 'followup-reply-no-inbox':
      return 'meetings.detail.followupReplies.error.noInbox';
    case 'followup-reply-auto-draft-off':
      return 'meetings.detail.followupReplies.error.autoDraftOff';
    case 'followup-reply-busy':
      return 'meetings.detail.followupReplies.error.busy';
    case 'next-meeting-no-minutes':
      return 'meetings.detail.next.error.noMinutes';
    case 'next-meeting-date-invalid':
      return 'meetings.detail.next.error.dateInvalid';
    case 'next-meeting-past':
      return 'meetings.detail.next.error.past';
    case 'next-meeting-slot-busy':
      return 'meetings.detail.next.error.slotBusy';
    case 'brief-off':
      return 'meetings.detail.brief.error.off';
    case 'brief-busy':
      return 'meetings.detail.brief.error.busy';
    case 'tracker-term-taken':
      return 'meetings.insights.trackers.error.taken';
    case 'tracker-max':
      return 'meetings.insights.trackers.error.max';
    case 'tracker-term-not-found':
      return 'meetings.insights.trackers.error.notFound';
    case 'time-zone-not-served':
      return 'meetings.settings.error.timeZoneNotServed';
    case 'calendar-not-found':
      return 'meetings.settings.error.calendarNotFound';
    case 'calendar-not-active':
      return 'meetings.settings.error.calendarNotActive';
    case 'calendar-read-scope-missing':
      return 'meetings.settings.error.calendarReadScopeMissing';
    case 'place-stale':
      return 'meetings.detail.place.error.stale';
    case 'meeting-place-too-long':
      return 'meetings.detail.place.error.tooLong';
    case 'catch-up-off':
      return 'meetings.detail.catchUp.error.off';
    case 'catch-up-busy':
      return 'meetings.detail.catchUp.error.busy';
    case 'catch-up-redacted':
      return 'meetings.detail.catchUp.error.redacted';
    case 'catch-up-not-published':
      return 'meetings.detail.catchUp.error.notPublished';
    case 'translate-off':
      return 'meetings.detail.translation.error.off';
    case 'translation-nothing':
      return 'meetings.detail.translation.error.nothing';
    case 'translation-language-off':
      return 'meetings.detail.translation.error.languageOff';
    case 'translate-running':
      return 'meetings.detail.translation.error.running';
    case 'translation-stale':
      return 'meetings.detail.translation.error.stale';
    case 'minutes-version-stale':
      return 'meetings.detail.minutesVersion.modal.error.stale';
    case 'minutes-version-text-rejected':
      return 'meetings.detail.minutesVersion.modal.error.textRejected';
    case 'minutes-version-too-large':
      return 'meetings.detail.minutesVersion.modal.error.tooLarge';
    case 'minutes-version-segments-invalid':
      return 'meetings.detail.minutesVersion.modal.error.segmentsInvalid';
    case 'glossary-term-taken':
      return 'meetings.admin.glossary.error.taken';
    case 'glossary-term-not-found':
      return 'meetings.admin.glossary.error.notFound';
    case 'glossary-max':
      return 'meetings.admin.glossary.error.max';
    case 'item-locked':
      return 'meetings.detail.actionItem.error.locked';
    case 'invalid-input':
      return 'meetings.detail.error.invalidInput';
    case 'stale':
      return 'meetings.detail.error.stale';
    case 'rate-limited':
      return 'meetings.detail.error.rateLimited';
    case 'kernel-step-up':
      return 'stepUp.kernel';
    case 'auth':
      return 'meetings.detail.error.forbidden';
    case 'refused':
      return 'meetings.detail.error.refused';
  }
}

export interface MeetingsListAccessState {
  isModuleDisabled: boolean;
  isForbidden: boolean;
  isBlocked: boolean;
  isOffline: boolean;
  searchIsOffline: boolean;
  showSubTabs: boolean;
  showOpenActionsView: boolean;
  showSearchControls: boolean;
  showRecordButton: boolean;
  showPrepCard: boolean;
}

export type MeetingsListSubTab = 'meetings' | 'actions' | 'decisions' | 'digest' | 'insights';

/**
 * Computes visibility and access gates for MeetingsListScreen so revoked or disabled
 * tenants never expose Open Actions, Decision Register, search controls, or cached list data (#9217, #9290, #9658).
 */
export function resolveMeetingsListAccessState(input: {
  meetingsErrorReason: string | null;
  searchErrorReason: string | null;
  childRevocationReason?: 'module-disabled' | 'auth' | null;
  isReadOnly: boolean;
  role: OrgRole;
  subTab: MeetingsListSubTab;
}): MeetingsListAccessState {
  const isModuleDisabled =
    input.meetingsErrorReason === 'module-disabled' ||
    input.searchErrorReason === 'module-disabled' ||
    input.childRevocationReason === 'module-disabled';
  const isForbidden =
    input.meetingsErrorReason === 'auth' ||
    input.searchErrorReason === 'auth' ||
    input.childRevocationReason === 'auth';
  const isBlocked = isModuleDisabled || isForbidden;
  const isOffline = input.isReadOnly || input.meetingsErrorReason === 'offline';
  const searchIsOffline = isOffline || input.searchErrorReason === 'offline';
  return {
    isModuleDisabled,
    isForbidden,
    isBlocked,
    isOffline,
    searchIsOffline,
    showSubTabs: !isBlocked,
    showOpenActionsView: input.subTab === 'actions' && !isBlocked,
    showSearchControls: !isBlocked,
    showRecordButton: input.role !== 'viewer' && !isBlocked,
    showPrepCard: input.role !== 'viewer' && !isBlocked,
  };
}

export interface CreatedMinutesLinkState {
  linkId: string;
  url: string;
  expiresAt: string;
}

/**
 * Reconciles locally kept one-time `createdLink` state against refreshed server link data:
 * clears it when org sharing is disabled (`enabled === false`) or when the link is missing,
 * expired, or remotely revoked (`state !== 'live'`) (#9329).
 */
export function reconcileCreatedMinutesLink(
  current: CreatedMinutesLinkState | null,
  refreshed: Pick<MinutesLinkItems, 'enabled' | 'items'> | null | undefined,
): CreatedMinutesLinkState | null {
  if (!current || !refreshed) return current;
  if (!refreshed.enabled) return null;
  const matched = refreshed.items.find((item) => item.id === current.linkId);
  return matched && matched.state === 'live' ? current : null;
}

// Cross-meeting tenant queries that may reference a deleted or visibility-revoked meeting
// (including 'decisions' and 'context-history', which surface prior meetings' decisions/open items).
const NOT_FOUND_SCOPE_QUERY_PREFIXES: ReadonlySet<string> = new Set([
  'list',
  'search',
  'transcript-search',
  'open-actions',
  'prep',
  'agenda',
  'today',
  'morning-notice',
  'weekly-notice',
  'calendar-connections',
  'decisions',
  'digest',
  'digest-status',
  'context-history',
  'series-open-items',
  'brief-facts',
  'tracker-week',
  'load-week',
  'glossary',
  'org-minutes-links',
]);

const NOT_FOUND_MEETING_QUERY_PREFIXES: ReadonlySet<string> = new Set([
  'detail',
  'transcript',
  'minutes-link',
  'summary-status',
  'speaker-suggestions',
  'speaker-links',
  'links',
  'link-suggestions',
  'labels',
  'notes',
  'notes-enhance-preview',
  'chapters',
  'chapters-status',
  'highlights',
  'context-history',
  'series-open-items',
  'word-lookalikes-status',
  'chat-recap-status',
  'followup-draft',
  'followup-note-status',
  'followup-replies',
  'followup-reply-status',
  'next-status',
  'brief-facts',
  'brief-status',
  'tracker-hits',
  'redact-candidates',
  'catch-up',
  'translations',
  'translation-status',
  'minutes-versions',
  'overdue-items',
  'speaking-style',
]);

/**
 * Removes React Query entries affected when a single meeting returns `not-found`
 * (revoked visibility or expired retention): clears `(serverUrl, orgSlug)` search,
 * transcript-search, list, open-actions, and prep queries, plus `meetingId`-scoped
 * detail, transcript, and minutes-link queries, without touching other meetings,
 * other orgs/servers, or an optional `preserveQueryKey` (#9329).
 */
export function evictNotFoundMeetingQueries(
  qc: Pick<QueryClient, 'removeQueries'>,
  scope: { serverUrl: string; orgSlug: string; meetingId: string; preserveQueryKey?: QueryKey },
): void {
  if (!scope.meetingId) return;
  const targetMeetingId = scope.meetingId.toLowerCase();
  const preserveHash = scope.preserveQueryKey ? hashKey(scope.preserveQueryKey) : null;
  qc.removeQueries({
    queryKey: ['meetings'],
    predicate: (query) => {
      const key = query.queryKey;
      if (key[0] !== 'meetings' || key[2] !== scope.serverUrl || key[3] !== scope.orgSlug) {
        return false;
      }
      if (preserveHash !== null && hashKey(key) === preserveHash) {
        return false;
      }
      const kind = key[1];
      if (typeof kind !== 'string') return false;
      if (NOT_FOUND_SCOPE_QUERY_PREFIXES.has(kind)) {
        return true;
      }
      if (NOT_FOUND_MEETING_QUERY_PREFIXES.has(kind)) {
        const keyMeetingId = key.length === 5 ? key[4] : key[5];
        return typeof keyMeetingId === 'string' && keyMeetingId.toLowerCase() === targetMeetingId;
      }
      return false;
    },
  });
}

/**
 * Removes all React Query caches for a revoked or disabled `(serverUrl, orgSlug)` Meetings scope
 * (detail, open-actions, transcript-search, prep, list, transcript, minutes-link, recording targets),
 * optionally preserving the currently failing query key so its error state remains observable (#9217, #9290).
 */
export function clearRevokedMeetingsQueries(
  qc: Pick<QueryClient, 'removeQueries'>,
  scope: { serverUrl: string; orgSlug: string; preserveQueryKey?: QueryKey },
): void {
  const preserveHash = scope.preserveQueryKey ? hashKey(scope.preserveQueryKey) : null;
  qc.removeQueries({
    queryKey: ['meetings'],
    predicate: (query) => {
      const key = query.queryKey;
      if (key[0] !== 'meetings' || key[2] !== scope.serverUrl || key[3] !== scope.orgSlug) {
        return false;
      }
      return preserveHash === null || hashKey(key) !== preserveHash;
    },
  });
}

export function resolveMeetingTemplateSections(
  template: MeetingSummaryTemplate,
  copy?: MinutesTemplateCopy | null,
): readonly TemplateSectionDef[] {
  if (template === 'custom') {
    return copy?.sections ?? [];
  }
  return SUMMARY_TEMPLATE_SECTIONS[template] ?? [];
}

const SECTION_HEADING_ESCAPE = '· ';

/**
 * Parses a saved template summary back into ordered sections matching `packages/kernel-contract` (`textToSections`).
 * Returns null when the text does not match the template's headings (for example after changing templates).
 */
export function parseSummaryTextToSections(
  template: MeetingSummaryTemplate,
  text: string,
  copy?: MinutesTemplateCopy | null,
): Array<{ key: string; text: string }> | null {
  const defs = resolveMeetingTemplateSections(template, copy);
  if (defs.length === 0) return null;
  const lines = text.split('\n');
  const found = new Map<string, string[]>();
  let current: string[] | null = null;
  let next = 0;
  for (const line of lines) {
    const at = defs.findIndex((d, i) => i >= next && d.title === line.trim());
    const after = current === null || current.length === 0 || current[current.length - 1] === '';
    if (at >= 0 && after) {
      current = [];
      const matched = defs[at];
      if (matched) found.set(matched.key, current);
      next = at + 1;
      continue;
    }
    if (current === null) {
      if (line.trim() !== '') return null;
      continue;
    }
    const unescaped =
      line.startsWith(SECTION_HEADING_ESCAPE) &&
      defs.some((d) => d.title === line.slice(SECTION_HEADING_ESCAPE.length).trim())
        ? line.slice(SECTION_HEADING_ESCAPE.length)
        : line;
    current.push(unescaped);
  }
  if (found.size === 0) return null;
  return defs.map((d) => ({ key: d.key, text: (found.get(d.key) ?? []).join('\n').trim() }));
}

export function buildSectionDraftValues(
  defs: readonly Pick<TemplateSectionDef, 'key'>[],
  summary: string,
  template: MeetingSummaryTemplate,
  copy?: MinutesTemplateCopy | null,
): { values: Record<string, string>; reflowed: boolean } {
  if (defs.length === 0) {
    return { values: {}, reflowed: false };
  }
  const parsed = parseSummaryTextToSections(template, summary, copy);
  const values: Record<string, string> = {};
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    if (!def) continue;
    values[def.key] = parsed ? (parsed.find((p) => p.key === def.key)?.text ?? '') : i === 0 ? summary : '';
  }
  return {
    values,
    reflowed: parsed === null && summary.trim().length > 0,
  };
}

export function normalizeDraftDecisions(
  decisions: readonly string[],
):
  | { ok: true; decisions: string[] }
  | { ok: false; reason: 'decisions-too-many' | 'decision-too-long' } {
  const cleaned: string[] = [];
  for (const raw of decisions) {
    const item = raw.replaceAll('\u0000', '').trim();
    if (!item) continue;
    if (item.length > RESULT_DECISION_MAX) {
      return { ok: false, reason: 'decision-too-long' };
    }
    cleaned.push(item);
    if (cleaned.length > RESULT_DECISIONS_MAX) {
      return { ok: false, reason: 'decisions-too-many' };
    }
  }
  return { ok: true, decisions: cleaned };
}

export type DraftSaveBuildError =
  | 'invalid-meeting'
  | 'summary-required'
  | 'summary-too-long'
  | 'section-too-long'
  | 'decisions-too-many'
  | 'decision-too-long';

/**
 * Validates and builds the `meetings.results.saveSummary` payload for both general and templated meetings,
 * preserving the optimistic concurrency lock stamp (`basedOn`).
 */
export function buildSaveSummaryPayload(input: {
  meetingId: string;
  template: MeetingSummaryTemplate;
  copy?: MinutesTemplateCopy | null;
  summaryText: string;
  sectionValues: Readonly<Record<string, string>>;
  decisions: readonly string[];
  basedOn?: string | null;
}): { ok: true; payload: MeetingResultSaveInput } | { ok: false; reason: DraftSaveBuildError } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  const normalizedDecisions = normalizeDraftDecisions(input.decisions);
  if (!normalizedDecisions.ok) {
    return normalizedDecisions;
  }

  const defs = resolveMeetingTemplateSections(input.template, input.copy);
  const lockPart = input.basedOn === undefined ? {} : { basedOn: input.basedOn };

  if (defs.length === 0) {
    const trimmed = input.summaryText.replaceAll('\u0000', '').trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'summary-required' };
    }
    if (trimmed.length > RESULT_SUMMARY_MAX) {
      return { ok: false, reason: 'summary-too-long' };
    }
    return {
      ok: true,
      payload: {
        meetingId: input.meetingId,
        summary: trimmed,
        decisions: normalizedDecisions.decisions,
        ...lockPart,
      },
    };
  }

  const sections: Array<{ key: string; text: string }> = [];
  for (const def of defs) {
    const text = (input.sectionValues[def.key] ?? '').replaceAll('\u0000', '').trim();
    if (text.length > SECTION_TEXT_MAX) {
      return { ok: false, reason: 'section-too-long' };
    }
    if (text.length > 0) {
      sections.push({ key: def.key, text });
    }
  }
  if (sections.length === 0) {
    return { ok: false, reason: 'summary-required' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      sections,
      decisions: normalizedDecisions.decisions,
      ...lockPart,
    },
  };
}

export interface UnreadDraftReviewTargets {
  unreadIds: string[];
  unreadTranscriptCount: number;
  transcriptUnreadKey: string;
  needsReview: boolean;
}

/**
 * Collects all AI-tainted draft rows (summary result, draft action items, and unread machine transcript lines)
 * that the recorder must mark as reviewed before `meetings.results.publish` is allowed.
 */
export function collectUnreadDraftReviewTargets(
  results: MeetingResults | null | undefined,
): UnreadDraftReviewTargets {
  if (!results || !results.isRecorder) {
    return {
      unreadIds: [],
      unreadTranscriptCount: 0,
      transcriptUnreadKey: '',
      needsReview: false,
    };
  }
  const unreadIds: string[] = [];
  if (results.draft?.tainted && isValidUuid(results.draft.id)) {
    unreadIds.push(results.draft.id);
  }
  for (const item of results.items) {
    if (item.stage === 'draft' && item.tainted && isValidUuid(item.id)) {
      unreadIds.push(item.id);
    }
  }
  const unreadTranscriptCount = Math.max(0, results.transcriptUnread);
  const transcriptUnreadKey = unreadTranscriptCount > 0 ? results.transcriptUnreadKey.trim() : '';
  return {
    unreadIds,
    unreadTranscriptCount,
    transcriptUnreadKey,
    needsReview: unreadIds.length > 0 || (unreadTranscriptCount > 0 && transcriptUnreadKey.length > 0),
  };
}

export function canPublishMeetingDraft(
  results: MeetingResults | null | undefined,
  options: { isRecorder: boolean; role: OrgRole },
): boolean {
  if (!options.isRecorder || options.role === 'viewer' || !results) {
    return false;
  }
  const hasDraftResult = results.draft !== null;
  const hasDraftItems = results.items.some((item) => item.stage === 'draft');
  const hasDraftTranscript = results.transcriptDraft > 0;
  return hasDraftResult || hasDraftItems || hasDraftTranscript;
}

export function canEditMeetingDraft(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly: boolean;
  resultsRestricted: boolean;
  results: MeetingResults | null | undefined;
}): boolean {
  return Boolean(
    !options.isReadOnly &&
      !options.resultsRestricted &&
      options.results &&
      options.isRecorder &&
      options.role !== 'viewer',
  );
}

/**
 * Auto-copies a finished Vy summary run into the recorder's draft only when the recorder has no
 * manual (non-tainted) saved draft and is not actively editing inline.
 */
export function shouldAutoCopyVySummary(
  results: MeetingResults | null | undefined,
  options: { isEditingDraft: boolean },
): boolean {
  if (options.isEditingDraft || !results || !results.isRecorder) {
    return false;
  }
  return results.draft === null || results.draft.tainted === true;
}

export type VySummaryCodeKey =
  | 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.vy.codes.AI_STOPPED'
  | 'meetings.detail.vy.codes.SUMMARY_TIMEOUT'
  | 'meetings.detail.vy.codes.SUMMARY_FAILED'
  | 'meetings.detail.vy.codes.SUMMARY_UNPARSABLE'
  | 'meetings.detail.vy.codes.SUMMARY_EMPTY'
  | 'meetings.detail.vy.codes.SUMMARY_TOO_LONG'
  | 'meetings.detail.vy.codes.SUMMARY_NO_TRANSCRIPT'
  | 'meetings.detail.vy.codes.NOTES_TOO_LONG'
  | 'meetings.detail.vy.codes.default';

export function mapVySummaryErrorCode(errorCode: string | null | undefined): VySummaryCodeKey {
  switch (errorCode) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.vy.codes.AI_STOPPED';
    case 'SUMMARY_TIMEOUT':
      return 'meetings.detail.vy.codes.SUMMARY_TIMEOUT';
    case 'SUMMARY_FAILED':
      return 'meetings.detail.vy.codes.SUMMARY_FAILED';
    case 'SUMMARY_UNPARSABLE':
      return 'meetings.detail.vy.codes.SUMMARY_UNPARSABLE';
    case 'SUMMARY_EMPTY':
      return 'meetings.detail.vy.codes.SUMMARY_EMPTY';
    case 'SUMMARY_TOO_LONG':
      return 'meetings.detail.vy.codes.SUMMARY_TOO_LONG';
    case 'SUMMARY_NO_TRANSCRIPT':
      return 'meetings.detail.vy.codes.SUMMARY_NO_TRANSCRIPT';
    case 'NOTES_TOO_LONG':
      return 'meetings.detail.vy.codes.NOTES_TOO_LONG';
    default:
      return 'meetings.detail.vy.codes.default';
  }
}

export function mapVySummaryStatusReasonKey(
  reason: MeetingSummaryStatus['reason'],
):
  | 'meetings.detail.vy.status.budget'
  | 'meetings.detail.vy.status.paused'
  | 'meetings.detail.vy.status.forbidden'
  | 'meetings.detail.vy.status.off' {
  switch (reason) {
    case 'budget':
      return 'meetings.detail.vy.status.budget';
    case 'paused':
      return 'meetings.detail.vy.status.paused';
    case 'forbidden':
      return 'meetings.detail.vy.status.forbidden';
    case 'off':
    case 'not_recorder':
    case null:
    default:
      return 'meetings.detail.vy.status.off';
  }
}

export interface PinnedMeetingTemplate {
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
}

/**
 * Compares two meeting template snapshots so an active mobile edit session detects any template swap
 * (built-in code change or custom copy change) even when `draft.updatedAt` stays unchanged on the server.
 */
export function areMeetingTemplatesEqual(
  left: PinnedMeetingTemplate,
  right: PinnedMeetingTemplate,
): boolean {
  if (left.summaryTemplate !== right.summaryTemplate) {
    return false;
  }
  if (left.summaryTemplate !== 'custom') {
    return true;
  }
  const leftCopy = left.minutesTemplate;
  const rightCopy = right.minutesTemplate;
  if (!leftCopy || !rightCopy) {
    return !leftCopy && !rightCopy;
  }
  return (
    leftCopy.hash === rightCopy.hash &&
    leftCopy.sections.length === rightCopy.sections.length &&
    leftCopy.sections.every((section, index) => {
      const other = rightCopy.sections[index];
      return (
        other !== undefined &&
        section.key === other.key &&
        section.title === other.title
      );
    })
  );
}

export function formatPlaybackClock(seconds: number | null | undefined, fallback = '00:00'): string {
  return formatTranscriptClock(seconds) ?? fallback;
}

/**
 * Finds the active transcript segment index for playback time `currentSeconds`, matching web
 * (`activeTranscriptSegment`): the latest-starting segment whose `[startSeconds, endSeconds]`
 * window contains `currentSeconds` (or `-1` when outside every segment or before start).
 */
export function findActiveSegmentIndex(
  segments: readonly Pick<MeetingTranscriptSegment, 'startSeconds' | 'endSeconds'>[],
  currentSeconds: number | null | undefined,
): number {
  if (currentSeconds === null || currentSeconds === undefined || !Number.isFinite(currentSeconds) || currentSeconds < 0) {
    return -1;
  }
  let maxStarted = -Infinity;
  for (const seg of segments) {
    if (Number.isFinite(seg.startSeconds) && seg.startSeconds <= currentSeconds && seg.startSeconds > maxStarted) {
      maxStarted = seg.startSeconds;
    }
  }
  if (maxStarted === -Infinity) return -1;

  let matchedIndex = -1;
  let matchedStart = -Infinity;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || !Number.isFinite(seg.startSeconds) || seg.startSeconds > currentSeconds) continue;
    const hasWindow = Number.isFinite(seg.endSeconds) && seg.endSeconds > seg.startSeconds;
    if (hasWindow) {
      if (currentSeconds > seg.endSeconds) continue;
    } else if (seg.startSeconds < maxStarted) {
      continue;
    }
    if (matchedIndex === -1 || seg.startSeconds >= matchedStart) {
      matchedIndex = i;
      matchedStart = seg.startSeconds;
    }
  }
  return matchedIndex;
}

/**
 * Resolves a transcript segment index to scroll to when seeking via an action-item timestamp:
 * uses `findActiveSegmentIndex` first, then falls back to the first segment at or after
 * `targetSeconds`, or the latest preceding segment.
 */
export function findNearestTranscriptSegmentIndex(
  segments: readonly Pick<MeetingTranscriptSegment, 'startSeconds' | 'endSeconds'>[],
  targetSeconds: number | null | undefined,
): number {
  if (segments.length === 0 || targetSeconds === null || targetSeconds === undefined || !Number.isFinite(targetSeconds) || targetSeconds < 0) {
    return -1;
  }
  const active = findActiveSegmentIndex(segments, targetSeconds);
  if (active >= 0) return active;

  let firstAtOrAfter = -1;
  let lastBefore = -1;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || !Number.isFinite(seg.startSeconds)) continue;
    if (seg.startSeconds >= targetSeconds) {
      if (firstAtOrAfter === -1 || seg.startSeconds < (segments[firstAtOrAfter]?.startSeconds ?? Infinity)) {
        firstAtOrAfter = i;
      }
    } else if (lastBefore === -1 || seg.startSeconds >= (segments[lastBefore]?.startSeconds ?? -Infinity)) {
      lastBefore = i;
    }
  }
  return firstAtOrAfter >= 0 ? firstAtOrAfter : lastBefore;
}

export function computeAudioProgressRatio(currentSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  if (!Number.isFinite(currentSeconds) || currentSeconds <= 0) return 0;
  return Math.min(1, Math.max(0, currentSeconds / durationSeconds));
}

export function seekSecondsFromTrackTap(
  locationX: number,
  trackWidth: number,
  durationSeconds: number,
): number | null {
  if (!Number.isFinite(locationX) || !Number.isFinite(trackWidth) || trackWidth <= 0) return null;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const ratio = Math.min(1, Math.max(0, locationX / trackWidth));
  return Math.round(ratio * durationSeconds * 10) / 10;
}

/**
 * Computes the clamped target position (in seconds) when VoiceOver or TalkBack
 * invokes `increment` or `decrement` on the adjustable playback scrubber.
 */
export function seekSecondsFromAccessibilityAction(
  actionName: string,
  currentSeconds: number,
  durationSeconds: number,
  stepSeconds = AUDIO_SKIP_SECONDS,
): number | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  if (!Number.isFinite(stepSeconds) || stepSeconds <= 0) return null;
  const safeCurrent = Number.isFinite(currentSeconds) && currentSeconds >= 0 ? currentSeconds : 0;
  if (actionName === 'increment') {
    return clampAudioSeconds(safeCurrent + stepSeconds, durationSeconds);
  }
  if (actionName === 'decrement') {
    return clampAudioSeconds(safeCurrent - stepSeconds, durationSeconds);
  }
  return null;
}

export function canShowMeetingAudioPlayer(options: {
  meeting: Pick<MeetingListItem, 'hasAudio'> | null | undefined;
  role: OrgRole;
  isModuleDisabled: boolean;
  isNotFound: boolean;
  isAuthError: boolean;
}): boolean {
  return Boolean(
    options.meeting?.hasAudio &&
      options.role !== 'viewer' &&
      !options.isModuleDisabled &&
      !options.isNotFound &&
      !options.isAuthError,
  );
}

export function audioErrorMessageKey(
  reason: MeetingAudioErrorReason,
):
  | 'meetings.detail.audio.offline'
  | 'meetings.detail.audio.expired'
  | 'meetings.detail.audio.unavailable'
  | 'meetings.detail.audio.forbidden'
  | 'meetings.detail.error.rateLimited'
  | 'stepUp.kernel'
  | 'meetings.detail.audio.playbackError' {
  switch (reason) {
    case 'offline':
      return 'meetings.detail.audio.offline';
    case 'audio-expired':
    case 'meeting-not-found':
      return 'meetings.detail.audio.expired';
    case 'unavailable':
    case 'module-disabled':
      return 'meetings.detail.audio.unavailable';
    case 'auth':
      return 'meetings.detail.audio.forbidden';
    case 'rate-limited':
      return 'meetings.detail.error.rateLimited';
    case 'kernel-step-up':
      return 'stepUp.kernel';
    case 'playback-error':
      return 'meetings.detail.audio.playbackError';
  }
}

export function canShowMeetingAskVy(options: {
  meeting: Pick<MeetingListItem, 'hasTranscript'> | null | undefined;
  hasTranscriptSegments?: boolean;
  role: OrgRole;
  isModuleDisabled: boolean;
  isNotFound: boolean;
  isAuthError: boolean;
}): boolean {
  return Boolean(
    options.role !== 'viewer' &&
      !options.isModuleDisabled &&
      !options.isNotFound &&
      !options.isAuthError &&
      (options.meeting?.hasTranscript || options.hasTranscriptSegments),
  );
}

export function normalizeMeetingAskQuestion(raw: string): string {
  return raw.replaceAll('\u0000', '').trim();
}

export type AskQuestionValidationError = 'empty' | 'too-short' | 'too-long';

export function validateMeetingAskQuestion(
  raw: string,
): { ok: true; question: string } | { ok: false; reason: AskQuestionValidationError } {
  const question = normalizeMeetingAskQuestion(raw);
  if (question.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (question.length < ASK_QUESTION_MIN) {
    return { ok: false, reason: 'too-short' };
  }
  if (question.length > ASK_QUESTION_MAX) {
    return { ok: false, reason: 'too-long' };
  }
  return { ok: true, question };
}

export type AskVyBlockedReason = 'off' | 'forbidden' | 'paused' | 'budget' | 'offline';

export function resolveAskVyAvailability(options: {
  aiEnabled: boolean;
  isReadOnly: boolean;
  status: Pick<MeetingAskStatus, 'enabled' | 'reason'> | null | undefined;
}): { mode: 'vy' | 'plain' | 'offline'; blockedReason: AskVyBlockedReason | null } {
  if (options.isReadOnly) {
    return { mode: 'offline', blockedReason: 'offline' };
  }
  if (!options.aiEnabled) {
    return { mode: 'plain', blockedReason: 'off' };
  }
  if (!options.status) {
    return { mode: 'plain', blockedReason: 'off' };
  }
  if (!options.status.enabled) {
    return { mode: 'plain', blockedReason: options.status.reason ?? 'off' };
  }
  return { mode: 'vy', blockedReason: null };
}

export function mapAskBlockedReasonKey(
  reason: AskVyBlockedReason,
):
  | 'meetings.detail.ask.status.off'
  | 'meetings.detail.ask.status.forbidden'
  | 'meetings.detail.ask.status.paused'
  | 'meetings.detail.ask.status.budget'
  | 'meetings.detail.ask.status.offline' {
  switch (reason) {
    case 'offline':
      return 'meetings.detail.ask.status.offline';
    case 'forbidden':
      return 'meetings.detail.ask.status.forbidden';
    case 'paused':
      return 'meetings.detail.ask.status.paused';
    case 'budget':
      return 'meetings.detail.ask.status.budget';
    case 'off':
      return 'meetings.detail.ask.status.off';
  }
}

export type AskErrorCodeKey =
  | 'meetings.detail.ask.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.ask.codes.AI_STOPPED'
  | 'meetings.detail.ask.codes.ASK_TIMEOUT'
  | 'meetings.detail.ask.codes.ASK_FAILED'
  | 'meetings.detail.ask.codes.ASK_UNPARSABLE'
  | 'meetings.detail.ask.codes.ASK_TOO_LONG'
  | 'meetings.detail.ask.codes.ASK_NOTHING'
  | 'meetings.detail.ask.codes.ASK_BUSY'
  | 'meetings.detail.ask.codes.default';

export function mapAskErrorCodeKey(code: string | null | undefined): AskErrorCodeKey {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.ask.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.ask.codes.AI_STOPPED';
    case 'ASK_TIMEOUT':
      return 'meetings.detail.ask.codes.ASK_TIMEOUT';
    case 'ASK_FAILED':
      return 'meetings.detail.ask.codes.ASK_FAILED';
    case 'ASK_UNPARSABLE':
      return 'meetings.detail.ask.codes.ASK_UNPARSABLE';
    case 'ASK_TOO_LONG':
      return 'meetings.detail.ask.codes.ASK_TOO_LONG';
    case 'ASK_NOTHING':
      return 'meetings.detail.ask.codes.ASK_NOTHING';
    case 'ASK_BUSY':
      return 'meetings.detail.ask.codes.ASK_BUSY';
    default:
      return 'meetings.detail.ask.codes.default';
  }
}

export function formatAskEstimateCost(
  cost: string | null | undefined,
  locale: Locale,
): string | null {
  if (typeof cost !== 'string') return null;
  const trimmed = cost.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const [wholePart = '0', rawFrac = ''] = trimmed.split('.');
  const clampedFrac = rawFrac.slice(0, 6).replace(/0+$/, '');
  const normalized = clampedFrac.length > 0 ? `${wholePart}.${clampedFrac}` : wholePart;
  return formatMoney(normalized, null, locale);
}

/**
 * Resolves a cited Ask Vy transcript hit to a rendered segment ID (preferring exact segmentId,
 * falling back to nearest segment by startSeconds) and a clamped non-negative seek time.
 */
export function resolveCitedSegmentTarget(
  segments: readonly Pick<MeetingTranscriptSegment, 'id' | 'startSeconds' | 'endSeconds'>[],
  citation: { segmentId?: string | null; startSeconds: number },
): { segmentId: string | null; isExactSegment: boolean; seekSeconds: number } {
  const seekSeconds =
    typeof citation.startSeconds === 'number' && Number.isFinite(citation.startSeconds) && citation.startSeconds >= 0
      ? citation.startSeconds
      : 0;
  const exactId = resolveFocusedSegmentId(segments, citation.segmentId);
  if (exactId) {
    return { segmentId: exactId, isExactSegment: true, seekSeconds };
  }
  const nearestIdx = findNearestTranscriptSegmentIndex(segments, seekSeconds);
  const nearestSeg = nearestIdx >= 0 ? segments[nearestIdx] : undefined;
  return {
    segmentId: nearestSeg?.id ?? null,
    isExactSegment: false,
    seekSeconds,
  };
}

/**
 * Deterministic fingerprint of loaded transcript content (stage, count, line IDs, speakers, and text)
 * so AskVyMeetingCard clears cached answers and ignores stale in-flight requests on redaction or speaker rename.
 */
export function buildTranscriptContentSignature(
  transcript: Pick<MeetingTranscript, 'stage' | 'segments'> | null | undefined,
): string {
  if (!transcript) return 'none';
  let hash = 2166136261;
  const push = (str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  push(transcript.stage);
  push(`:${transcript.segments.length}:`);
  for (const seg of transcript.segments) {
    push(`${seg.id}:${seg.stage}:${seg.startSeconds}:${seg.endSeconds}:${seg.speakerLabel}:${seg.text}\0`);
  }
  return `${transcript.stage}:${transcript.segments.length}:${(hash >>> 0).toString(16)}`;
}

export function shouldResetAskVyForTranscriptChange(
  prevSignature: string | undefined,
  nextSignature: string | undefined,
): boolean {
  return Boolean(prevSignature && prevSignature !== 'none' && nextSignature !== prevSignature);
}

export type CitationJumpAction =
  | {
      kind: 'jump';
      target: { segmentId: string | null; isExactSegment: boolean; seekSeconds: number };
    }
  | { kind: 'defer'; seekSeconds: number }
  | { kind: 'unavailable'; reason: 'offline' | 'error' | 'empty'; seekSeconds: number };

/**
 * Decides whether tapping an Ask Vy citation chip can jump immediately, should defer while
 * transcript segments finish loading, or should guide the user to reload.
 */
export function resolveCitationJumpAction(input: {
  segments: readonly Pick<MeetingTranscriptSegment, 'id' | 'startSeconds' | 'endSeconds'>[];
  citation: { segmentId?: string | null; startSeconds: number };
  isTranscriptLoading: boolean;
  isTranscriptError: boolean;
  isOffline: boolean;
}): CitationJumpAction {
  const seekSeconds =
    typeof input.citation.startSeconds === 'number' &&
    Number.isFinite(input.citation.startSeconds) &&
    input.citation.startSeconds >= 0
      ? input.citation.startSeconds
      : 0;
  if (input.segments.length > 0) {
    return {
      kind: 'jump',
      target: resolveCitedSegmentTarget(input.segments, input.citation),
    };
  }
  if (input.isOffline) {
    return { kind: 'unavailable', reason: 'offline', seekSeconds };
  }
  if (input.isTranscriptLoading) {
    return { kind: 'defer', seekSeconds };
  }
  if (input.isTranscriptError) {
    return { kind: 'unavailable', reason: 'error', seekSeconds };
  }
  return { kind: 'unavailable', reason: 'empty', seekSeconds };
}

/**
 * Updates cached `transcript-search` hit pages for the active `(serverUrl, orgSlug, userId)` scope
 * when a draft speaker label is renamed so search results never show stale speaker names.
 */
export function updateTranscriptSearchSpeakerCache(
  qc: Pick<QueryClient, 'setQueriesData'>,
  input: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    oldLabel: string;
    newName: string;
  },
): void {
  qc.setQueriesData<InfiniteData<MeetingSearchResult>>(
    { queryKey: ['meetings', 'transcript-search', input.serverUrl, input.orgSlug, input.userId ?? ''] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!page || !Array.isArray(page.hits)) return page;
        let pageChanged = false;
        const hits = page.hits.map((hit) => {
          if (
            hit.meetingId === input.meetingId &&
            hit.stage === 'draft' &&
            hit.speakerLabel === input.oldLabel
          ) {
            pageChanged = true;
            changed = true;
            return { ...hit, speakerLabel: input.newName };
          }
          return hit;
        });
        return pageChanged ? { ...page, hits } : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );
}

export function canRenameMeetingSpeaker(options: {
  role: OrgRole;
  isRecorder: boolean;
  transcriptStage: 'none' | 'draft' | 'published' | null | undefined;
  segmentStage?: 'draft' | 'published' | null;
  isReadOnly: boolean;
}): boolean {
  if (options.role === 'viewer' || !options.isRecorder || options.isReadOnly) {
    return false;
  }
  const stage = options.segmentStage ?? options.transcriptStage;
  return stage === 'draft';
}

export function normalizeSpeakerDisplayText(raw: string | null | undefined): string {
  return replaceLoneSurrogatesAndInvisible(raw ?? '', true);
}

export function cleanSpeakerDisplayName(raw: string | null | undefined): string {
  const cleaned = normalizeSpeakerDisplayText(raw);
  return Array.from(cleaned).length > TRANSCRIPT_SPEAKER_MAX ? '' : cleaned;
}

export function foldSpeakerName(text: string): string {
  return stripCombiningMarks(text.normalize('NFD'))
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export type SpeakerRenameValidationError = 'empty' | 'too-long' | 'unchanged' | 'invalid-label';

export function validateSpeakerRenameInput(input: {
  oldLabel: string;
  rawName: string;
  existingLabels?: readonly string[];
}):
  | { ok: true; newName: string; requiresMergeConfirm: boolean }
  | { ok: false; reason: SpeakerRenameValidationError } {
  if (!input.oldLabel || input.oldLabel.trim().length === 0) {
    return { ok: false, reason: 'invalid-label' };
  }
  const normalized = normalizeSpeakerDisplayText(input.rawName);
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (Array.from(normalized).length > TRANSCRIPT_SPEAKER_MAX) {
    return { ok: false, reason: 'too-long' };
  }
  if (normalized === input.oldLabel) {
    return { ok: false, reason: 'unchanged' };
  }
  const foldedNew = foldSpeakerName(normalized);
  const requiresMergeConfirm = Boolean(
    input.existingLabels?.some((label) => label !== input.oldLabel && foldSpeakerName(label) === foldedNew),
  );
  return { ok: true, newName: normalized, requiresMergeConfirm };
}

export interface SpeakerSuggestionOption {
  name: string;
  source: 'vy' | 'attendee' | 'contact' | 'existing';
  seconds?: number;
  isMerge: boolean;
}

export function collectDistinctSpeakerLabels(
  segments: readonly (Pick<MeetingTranscriptSegment, 'speakerLabel'> &
    Partial<Pick<MeetingTranscriptSegment, 'stage'>>)[],
  options?: { stage?: MeetingTranscriptSegment['stage'] },
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const seg of segments) {
    if (options?.stage && seg.stage !== options.stage) continue;
    if (!seg.speakerLabel || seen.has(seg.speakerLabel)) continue;
    seen.add(seg.speakerLabel);
    labels.push(seg.speakerLabel);
  }
  return labels;
}

export function countSpeakerLines(
  segments: readonly (Pick<MeetingTranscriptSegment, 'speakerLabel'> &
    Partial<Pick<MeetingTranscriptSegment, 'stage'>>)[],
  label: string | null | undefined,
  options?: { stage?: MeetingTranscriptSegment['stage'] },
): number {
  if (!label) return 0;
  let count = 0;
  for (const seg of segments) {
    if (options?.stage && seg.stage !== options.stage) continue;
    if (seg.speakerLabel === label) count += 1;
  }
  return count;
}

/**
 * Combines optional Vy summary speaker suggestions with deterministic meeting attendees,
 * linked CRM contacts, and existing transcript speaker labels for 1-tap selection.
 */
export function buildSpeakerSuggestionOptions(input: {
  targetLabel: string;
  vySuggestions?: readonly MeetingSpeakerSuggestion[];
  attendeeNames?: readonly string[];
  contactNames?: readonly string[];
  existingLabels?: readonly string[];
}): SpeakerSuggestionOption[] {
  const existingLabels = input.existingLabels ?? [];
  const options: SpeakerSuggestionOption[] = [];
  const seen = new Set<string>();

  const isMergeFor = (cleanedName: string): boolean => {
    const folded = foldSpeakerName(cleanedName);
    return existingLabels.some((label) => label !== input.targetLabel && foldSpeakerName(label) === folded);
  };

  const pushOption = (
    rawName: string | null | undefined,
    source: SpeakerSuggestionOption['source'],
    seconds?: number,
  ) => {
    if (options.length >= SPEAKER_QUICK_PICKS_MAX) return;
    const cleaned = cleanSpeakerDisplayName(rawName);
    if (!cleaned || cleaned === input.targetLabel) return;
    const dedupeKey = cleaned.normalize('NFC').toLocaleLowerCase('vi');
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    options.push({
      name: cleaned,
      source,
      ...(seconds !== undefined ? { seconds } : {}),
      isMerge: source === 'existing' ? true : isMergeFor(cleaned),
    });
  };

  for (const s of input.vySuggestions ?? []) {
    if (s.label === input.targetLabel) {
      pushOption(s.name, 'vy', s.seconds);
    }
  }
  for (const name of input.attendeeNames ?? []) {
    pushOption(name, 'attendee');
  }
  for (const name of input.contactNames ?? []) {
    pushOption(name, 'contact');
  }
  for (const label of existingLabels) {
    if (label !== input.targetLabel) {
      pushOption(label, 'existing');
    }
  }

  return options;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Cleans a meeting title identically to server `cleanTemplateText`:
 * strips lone surrogates and invisible/control/bidi characters, collapses whitespace, and trims.
 */
export function cleanMeetingTitleText(raw: string | null | undefined): string {
  return replaceLoneSurrogatesAndInvisible(raw ?? '', false);
}

export type MeetingRenameValidationError = 'empty' | 'too-long';

export function validateMeetingRenameTitle(
  rawTitle: string,
  currentTitle?: string | null,
):
  | { ok: true; title: string; unchanged: boolean }
  | { ok: false; reason: MeetingRenameValidationError } {
  const title = cleanMeetingTitleText(rawTitle);
  if (title.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (title.length > MEETING_TITLE_MAX) {
    return { ok: false, reason: 'too-long' };
  }
  const unchanged =
    currentTitle !== undefined && currentTitle !== null
      ? title === cleanMeetingTitleText(currentTitle)
      : false;
  return { ok: true, title, unchanged };
}

/**
 * Matches kernel `meetings.meeting.rename` and Web `canRenameMeeting`:
 * non-viewer recorder only, regardless of AI toggle or transcript availability.
 */
export function canRenameMeeting(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
}): boolean {
  return Boolean(!options.isReadOnly && options.isRecorder && options.role !== 'viewer');
}

export function canCreateActionItem(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly: boolean;
  resultsRestricted: boolean;
  results: MeetingResults | null | undefined;
}): boolean {
  return Boolean(
    !options.isReadOnly &&
      !options.resultsRestricted &&
      options.results &&
      options.isRecorder &&
      options.role !== 'viewer',
  );
}

/**
 * Matches kernel `meetings.action_item.edit` and Web `canEditActionItem`:
 * non-viewer recorder only on unaccepted/undismissed draft items.
 */
export function canEditActionItem(options: {
  isRecorder: boolean;
  role: OrgRole;
  stage: MeetingActionItem['stage'];
  status: MeetingActionItem['status'];
  isReadOnly?: boolean;
}): boolean {
  return Boolean(
    !options.isReadOnly &&
      options.isRecorder &&
      options.role !== 'viewer' &&
      options.stage === 'draft' &&
      options.status === 'suggested',
  );
}

export function canDeleteActionItem(options: {
  isRecorder: boolean;
  role: OrgRole;
  stage: MeetingActionItem['stage'];
  status: MeetingActionItem['status'];
  isReadOnly?: boolean;
}): boolean {
  return canEditActionItem(options);
}

export function validateActionItemDateInput(
  raw: string,
): { ok: true; value: string | null } | { ok: false; reason: 'invalid-date' } {
  const trimmed = raw.replaceAll('\u0000', '').trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    return { ok: false, reason: 'invalid-date' };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return { ok: false, reason: 'invalid-date' };
  }
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: 'invalid-date' };
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false, reason: 'invalid-date' };
  }
  return { ok: true, value: trimmed };
}

export type ActionItemFormBuildError =
  | 'invalid-meeting'
  | 'invalid-item'
  | 'title-empty'
  | 'title-too-long'
  | 'who-too-long'
  | 'when-too-long'
  | 'invalid-date'
  | 'invalid-assignee';

export interface ActionItemEditBaseline {
  title: string;
  who: string;
  whoUserId: string | null;
  when: string;
  whenDate: string | null;
  basedOn: string | undefined;
}

export interface ActionItemEditDraft {
  title: string;
  who: string;
  whoUserId: string | null;
  when: string;
  whenDate: string;
}

export function buildActionItemCreatePayload(input: {
  meetingId: string;
  title: string;
  who: string;
  whoUserId: string | null;
  when: string;
  whenDate: string;
}): { ok: true; payload: ActionItemCreateInput } | { ok: false; reason: ActionItemFormBuildError } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  const title = input.title.replaceAll('\u0000', '').trim();
  if (title.length === 0) {
    return { ok: false, reason: 'title-empty' };
  }
  if (title.length > ACTION_ITEM_TITLE_MAX) {
    return { ok: false, reason: 'title-too-long' };
  }
  const who = input.who.replaceAll('\u0000', '').trim();
  if (who.length > ACTION_ITEM_TEXT_MAX) {
    return { ok: false, reason: 'who-too-long' };
  }
  const when = input.when.replaceAll('\u0000', '').trim();
  if (when.length > ACTION_ITEM_TEXT_MAX) {
    return { ok: false, reason: 'when-too-long' };
  }
  const whoUserId = input.whoUserId ? input.whoUserId.trim() : null;
  if (whoUserId !== null && !isValidUuid(whoUserId)) {
    return { ok: false, reason: 'invalid-assignee' };
  }
  const dateResult = validateActionItemDateInput(input.whenDate);
  if (!dateResult.ok) {
    return dateResult;
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      title,
      who,
      whoUserId,
      when,
      whenDate: dateResult.value,
      transcriptSeconds: null,
    },
  };
}

/**
 * Builds partial `meetings.actionItems.edit` payloads matching Web:
 * trims text, includes `basedOn` when present, omits unchanged `whoUserId`, and returns `null` when nothing changed.
 */
export function buildActionItemEditPayload(input: {
  itemId: string;
  baseline: ActionItemEditBaseline;
  draft: ActionItemEditDraft;
}): { ok: true; payload: ActionItemEditInput | null } | { ok: false; reason: ActionItemFormBuildError } {
  if (!isValidUuid(input.itemId)) {
    return { ok: false, reason: 'invalid-item' };
  }
  const nextTitle = input.draft.title.replaceAll('\u0000', '').trim();
  if (nextTitle.length === 0) {
    return { ok: false, reason: 'title-empty' };
  }
  if (nextTitle.length > ACTION_ITEM_TITLE_MAX) {
    return { ok: false, reason: 'title-too-long' };
  }
  const nextWho = input.draft.who.replaceAll('\u0000', '').trim();
  if (nextWho.length > ACTION_ITEM_TEXT_MAX) {
    return { ok: false, reason: 'who-too-long' };
  }
  const nextWhen = input.draft.when.replaceAll('\u0000', '').trim();
  if (nextWhen.length > ACTION_ITEM_TEXT_MAX) {
    return { ok: false, reason: 'when-too-long' };
  }
  const nextWhoUserId = input.draft.whoUserId ? input.draft.whoUserId.trim() : null;
  if (nextWhoUserId !== null && !isValidUuid(nextWhoUserId)) {
    return { ok: false, reason: 'invalid-assignee' };
  }
  const dateResult = validateActionItemDateInput(input.draft.whenDate);
  if (!dateResult.ok) {
    return dateResult;
  }
  const nextWhenDate = dateResult.value;

  const baseWhoUserId = input.baseline.whoUserId ?? null;
  const baseWhenDate = input.baseline.whenDate ?? null;
  const whoUserIdChanged = (nextWhoUserId?.toLowerCase() ?? null) !== (baseWhoUserId?.toLowerCase() ?? null);

  const changed =
    nextTitle !== input.baseline.title ||
    nextWho !== input.baseline.who ||
    whoUserIdChanged ||
    nextWhen !== input.baseline.when ||
    nextWhenDate !== baseWhenDate;

  if (!changed) {
    return { ok: true, payload: null };
  }

  return {
    ok: true,
    payload: {
      itemId: input.itemId,
      ...(nextTitle !== input.baseline.title ? { title: nextTitle } : {}),
      ...(nextWho !== input.baseline.who ? { who: nextWho } : {}),
      ...(whoUserIdChanged ? { whoUserId: nextWhoUserId } : {}),
      ...(nextWhen !== input.baseline.when ? { when: nextWhen } : {}),
      ...(nextWhenDate !== baseWhenDate ? { whenDate: nextWhenDate } : {}),
      ...(input.baseline.basedOn === undefined ? {} : { basedOn: input.baseline.basedOn }),
    },
  };
}

export function attendeeOptionIds(
  readers: readonly string[],
  recorderUserId: string | null | undefined,
  currentWhoUserId?: string | null,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined) => {
    if (!id || !isValidUuid(id)) return;
    const normalized = id.toLowerCase();
    if (seen.has(normalized)) return;
    seen.add(normalized);
    ids.push(id);
  };
  push(recorderUserId);
  for (const r of readers) push(r);
  push(currentWhoUserId);
  return ids;
}

export function formatMemberDisplayLabel(
  members: readonly Pick<OrgMemberSummary, 'userId' | 'displayName' | 'email'>[],
  userId: string,
  fallback: string,
): string {
  const normalized = userId.toLowerCase();
  const matched = members.find((m) => m.userId.toLowerCase() === normalized);
  if (!matched) return fallback;
  return matched.displayName?.trim() || matched.email?.trim() || fallback;
}

/**
 * Fingerprint of an item's assignee fields and resolved positions/suggestions so ActionItemCard
 * resets stale seat selections whenever `who`, `whoUserId`, `suggestion`, or `positions` changes.
 */
export function actionItemAssigneeSignature(
  item: Pick<MeetingActionItem, 'id' | 'who' | 'whoUserId' | 'positions' | 'suggestion'>,
): string {
  const posIds = item.positions.map((p) => p.id).join(',');
  const sugSig = item.suggestion
    ? `${item.suggestion.userId}:${item.suggestion.source}:${item.suggestion.name}:${item.suggestion.positions.map((p) => p.id).join(',')}`
    : '';
  return `${item.id}|${item.who}|${item.whoUserId ?? ''}|${posIds}|${sugSig}`;
}

export function resolveNextSelectedSeatId(options: {
  previousSeatId: string | null;
  assigneeChanged: boolean;
  acceptState: Pick<ActionItemAcceptState, 'preselectedSeatId' | 'selectableSeats'>;
}): string | null {
  if (options.acceptState.preselectedSeatId) {
    return options.acceptState.preselectedSeatId;
  }
  if (options.assigneeChanged) {
    return null;
  }
  if (
    options.previousSeatId &&
    options.acceptState.selectableSeats.some((seat) => seat.id === options.previousSeatId)
  ) {
    return options.previousSeatId;
  }
  return null;
}

export type ActionItemEditReloadResult =
  | { kind: 'preserve-transient-error' }
  | { kind: 'missing-on-server' }
  | { kind: 'locked'; item: MeetingActionItem }
  | {
      kind: 'reloaded';
      item: MeetingActionItem;
      draft: ActionItemEditDraft;
      baseline: ActionItemEditBaseline;
    };

/**
 * Resolves a manual "Reload latest" attempt after `DRAFT_STALE` without losing unsaved edits on
 * transient network/5xx failures, while surfacing server locks or deletions cleanly.
 */
export function resolveActionItemEditReload(input: {
  refreshedResults: MeetingResults | null;
  itemId: string;
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly: boolean;
}): ActionItemEditReloadResult {
  if (!input.refreshedResults) {
    return { kind: 'preserve-transient-error' };
  }
  const latestItem = input.refreshedResults.items.find((entry) => entry.id === input.itemId);
  if (!latestItem) {
    return { kind: 'missing-on-server' };
  }
  if (
    !canEditActionItem({
      isRecorder: input.isRecorder,
      role: input.role,
      stage: latestItem.stage,
      status: latestItem.status,
      isReadOnly: input.isReadOnly,
    })
  ) {
    return { kind: 'locked', item: latestItem };
  }
  return {
    kind: 'reloaded',
    item: latestItem,
    draft: {
      title: latestItem.title,
      who: latestItem.who,
      whoUserId: latestItem.whoUserId,
      when: latestItem.when,
      whenDate: latestItem.whenDate ?? '',
    },
    baseline: {
      title: latestItem.title,
      who: latestItem.who,
      whoUserId: latestItem.whoUserId,
      when: latestItem.when,
      whenDate: latestItem.whenDate,
      basedOn: latestItem.updatedAt,
    },
  };
}

export function shouldCloseMeetingEditors(options: {
  accessRevoked: boolean;
  isReadOnly: boolean;
  isRecorder: boolean;
  role: OrgRole;
  resultsRestricted?: boolean;
}): boolean {
  return Boolean(
    options.accessRevoked ||
      options.isReadOnly ||
      !options.isRecorder ||
      options.role === 'viewer' ||
      options.resultsRestricted,
  );
}

/**
 * Updates cached meeting detail, list, open-actions, and transcript-search queries for the active
 * `(serverUrl, orgSlug, userId)` scope when the meeting title is renamed manually.
 */
export function updateMeetingTitleInCaches(
  qc: Pick<QueryClient, 'setQueryData' | 'setQueriesData'>,
  input: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    title: string;
  },
): void {
  const userKey = input.userId ?? '';

  qc.setQueryData<{ meeting: MeetingDetail } & Record<string, unknown>>(
    ['meetings', 'detail', input.serverUrl, input.orgSlug, userKey, input.meetingId],
    (prev) => {
      if (!prev || !prev.meeting || prev.meeting.id !== input.meetingId) return prev;
      return {
        ...prev,
        meeting: {
          ...prev.meeting,
          title: input.title,
        },
      };
    },
  );

  qc.setQueriesData<InfiniteData<MeetingListItem[]>>(
    { queryKey: ['meetings', 'list', input.serverUrl, input.orgSlug, userKey] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!Array.isArray(page)) return page;
        let pageChanged = false;
        const nextPage = page.map((item) => {
          if (item.id === input.meetingId && item.title !== input.title) {
            pageChanged = true;
            changed = true;
            return { ...item, title: input.title };
          }
          return item;
        });
        return pageChanged ? nextPage : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );

  qc.setQueriesData<InfiniteData<{ result: OpenActionItemsResult } & Record<string, unknown>>>(
    { queryKey: ['meetings', 'open-actions', input.serverUrl, input.orgSlug, userKey] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!page || !page.result || !Array.isArray(page.result.rows)) return page;
        let pageChanged = false;
        const rows = page.result.rows.map((row) => {
          if (row.meetingId === input.meetingId && row.meetingTitle !== input.title) {
            pageChanged = true;
            changed = true;
            return { ...row, meetingTitle: input.title };
          }
          return row;
        });
        return pageChanged ? { ...page, result: { ...page.result, rows } } : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );

  qc.setQueriesData<InfiniteData<MeetingSearchResult>>(
    { queryKey: ['meetings', 'transcript-search', input.serverUrl, input.orgSlug, userKey] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!page || !Array.isArray(page.hits)) return page;
        let pageChanged = false;
        const hits = page.hits.map((hit) => {
          if (hit.meetingId === input.meetingId && hit.meetingTitle !== input.title) {
            pageChanged = true;
            changed = true;
            return { ...hit, meetingTitle: input.title };
          }
          return hit;
        });
        return pageChanged ? { ...page, hits } : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );
}

/**
 * Removes every React Query entry affected when a meeting is permanently deleted:
 * evicts the meeting's own detail/transcript/minutes-link/summary-status/speaker queries
 * as well as the org-scoped list/search/transcript-search/open-actions/prep/agenda caches,
 * without touching other meetings or other org/server scopes (#9593).
 */
export function evictDeletedMeetingQueries(
  qc: Pick<QueryClient, 'removeQueries'>,
  scope: { serverUrl: string; orgSlug: string; meetingId: string },
): void {
  evictNotFoundMeetingQueries(qc, {
    serverUrl: scope.serverUrl,
    orgSlug: scope.orgSlug,
    meetingId: scope.meetingId,
  });
}

const BUILT_IN_SUMMARY_TEMPLATE_SET: ReadonlySet<string> = new Set(BUILT_IN_SUMMARY_TEMPLATES);

export function isBuiltInSummaryTemplateCode(value: unknown): value is BuiltInSummaryTemplate {
  return typeof value === 'string' && BUILT_IN_SUMMARY_TEMPLATE_SET.has(value);
}

export function builtInSummaryTemplateLabelKey(
  template: BuiltInSummaryTemplate,
):
  | 'meetings.record.template.general'
  | 'meetings.record.template.briefing'
  | 'meetings.record.template.customer'
  | 'meetings.record.template.supplier'
  | 'meetings.record.template.one_on_one' {
  switch (template) {
    case 'briefing':
      return 'meetings.record.template.briefing';
    case 'customer':
      return 'meetings.record.template.customer';
    case 'supplier':
      return 'meetings.record.template.supplier';
    case 'one_on_one':
      return 'meetings.record.template.one_on_one';
    case 'general':
    default:
      return 'meetings.record.template.general';
  }
}

export interface ActiveMeetingTemplateInfo {
  label: string;
  isCustom: boolean;
  sectionCount: number;
}

/**
 * Resolves the human-readable label and section count of the meeting's active minutes template.
 * Matches contract fallback: a `'custom'` meeting without a stored `minutesTemplate` copy behaves as `'general'`.
 */
export function resolveActiveMeetingTemplateLabel(input: {
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
  translateBuiltIn: (template: BuiltInSummaryTemplate) => string;
}): ActiveMeetingTemplateInfo {
  if (input.summaryTemplate === 'custom') {
    const customName = input.minutesTemplate?.name.trim() ?? '';
    if (customName.length > 0 && input.minutesTemplate) {
      return {
        label: customName,
        isCustom: true,
        sectionCount: input.minutesTemplate.sections.length,
      };
    }
    return {
      label: input.translateBuiltIn('general'),
      isCustom: false,
      sectionCount: 0,
    };
  }
  const safeCode: BuiltInSummaryTemplate = isBuiltInSummaryTemplateCode(input.summaryTemplate)
    ? input.summaryTemplate
    : 'general';
  return {
    label: input.translateBuiltIn(safeCode),
    isCustom: false,
    sectionCount: SUMMARY_TEMPLATE_SECTIONS[safeCode].length,
  };
}

export function isBuiltInTemplateActive(input: {
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
  candidate: BuiltInSummaryTemplate;
}): boolean {
  if (input.summaryTemplate === 'custom') {
    const hasCustomCopy = Boolean(input.minutesTemplate && input.minutesTemplate.name.trim().length > 0);
    return !hasCustomCopy && input.candidate === 'general';
  }
  return input.summaryTemplate === input.candidate;
}

/**
 * Keeps only active (non-archived) org templates with valid UUIDs and non-empty names,
 * deduplicated and bounded to `TEMPLATES_ACTIVE_MAX`.
 */
export function filterActiveOrgTemplates(
  templates: readonly MinutesTemplateView[] | null | undefined,
): MinutesTemplateView[] {
  if (!Array.isArray(templates) || templates.length === 0) return [];
  const seen = new Set<string>();
  const out: MinutesTemplateView[] = [];
  for (const tpl of templates) {
    if (!tpl || tpl.archived) continue;
    if (!isValidUuid(tpl.id)) continue;
    const name = tpl.name.trim();
    if (name.length === 0) continue;
    const normalizedId = tpl.id.toLowerCase();
    if (seen.has(normalizedId)) continue;
    seen.add(normalizedId);
    out.push({
      ...tpl,
      name,
      sections: Array.isArray(tpl.sections) ? tpl.sections.slice(0, SECTIONS_MAX) : [],
    });
    if (out.length >= TEMPLATES_ACTIVE_MAX) break;
  }
  return out;
}

export type SetTemplatePayloadResult =
  | { ok: true; payload: MeetingTemplateSetInput }
  | { ok: false; reason: 'invalid-input' };

/**
 * Builds and validates the `meetings.setTemplate` payload enforcing the exact contract invariant:
 * `templateId` is included if and only if `summaryTemplate === 'custom'`.
 */
export function buildSetTemplatePayload(input: {
  meetingId: string;
  summaryTemplate: MeetingSummaryTemplate;
  templateId?: string | null;
}): SetTemplatePayloadResult {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const rawTemplateId = typeof input.templateId === 'string' ? input.templateId.trim() : '';
  if (input.summaryTemplate === 'custom') {
    if (!isValidUuid(rawTemplateId)) {
      return { ok: false, reason: 'invalid-input' };
    }
    return {
      ok: true,
      payload: {
        meetingId: input.meetingId,
        summaryTemplate: 'custom',
        templateId: rawTemplateId,
      },
    };
  }
  if (!isBuiltInSummaryTemplateCode(input.summaryTemplate) || rawTemplateId.length > 0) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      summaryTemplate: input.summaryTemplate,
    },
  };
}

export function canSwitchMeetingTemplate(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

export type MeetingVisibilityMode = 'org' | 'private' | 'attendees';

export function resolveMeetingVisibilityMode(
  visibility: string | null | undefined,
): MeetingVisibilityMode {
  if (visibility === 'org') return 'org';
  if (visibility === 'private') return 'private';
  return 'attendees';
}

export function isRecorderUserId(
  userId: string | null | undefined,
  recorderUserId: string | null | undefined,
): boolean {
  const a = userId?.trim().toLowerCase() ?? '';
  const b = recorderUserId?.trim().toLowerCase() ?? '';
  return a.length > 0 && b.length > 0 && a === b;
}

export function canManageMeetingReaders(options: {
  visibility: string | null | undefined;
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    resolveMeetingVisibilityMode(options.visibility) === 'attendees' &&
      options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

export interface MeetingReaderEntry {
  userId: string;
  displayName: string;
  isRecorder: boolean;
  canRemove: boolean;
}

/**
 * Builds the deduplicated readers list for an `'attendees'` meeting:
 * the recorder is always shown first with `isRecorder: true` and `canRemove: false`,
 * followed by non-recorder readers resolved to org member display names.
 */
export function buildMeetingReaderEntries(input: {
  recorderUserId: string | null | undefined;
  readers: readonly string[];
  members: readonly Pick<OrgMemberSummary, 'userId' | 'displayName' | 'email'>[];
  unknownMemberLabel: string;
  canRemoveNonRecorder: boolean;
}): MeetingReaderEntry[] {
  const entries: MeetingReaderEntry[] = [];
  const seen = new Set<string>();

  if (input.recorderUserId && isValidUuid(input.recorderUserId)) {
    const normalized = input.recorderUserId.toLowerCase();
    seen.add(normalized);
    entries.push({
      userId: input.recorderUserId,
      displayName: formatMemberDisplayLabel(
        input.members,
        input.recorderUserId,
        input.unknownMemberLabel,
      ),
      isRecorder: true,
      canRemove: false,
    });
  }

  for (const readerId of input.readers) {
    if (!isValidUuid(readerId)) continue;
    const normalized = readerId.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push({
      userId: readerId,
      displayName: formatMemberDisplayLabel(input.members, readerId, input.unknownMemberLabel),
      isRecorder: false,
      canRemove: input.canRemoveNonRecorder,
    });
  }

  return entries;
}

export interface AddableReaderCandidate {
  userId: string;
  displayName: string;
  role: OrgRole;
}

/**
 * Lists active non-viewer org members who are neither the recorder nor already a reader.
 */
export function listAddableReaderCandidates(input: {
  recorderUserId: string | null | undefined;
  readers: readonly string[];
  members: readonly OrgMemberSummary[];
  unknownMemberLabel: string;
}): AddableReaderCandidate[] {
  const excluded = new Set<string>();
  if (input.recorderUserId && isValidUuid(input.recorderUserId)) {
    excluded.add(input.recorderUserId.toLowerCase());
  }
  for (const readerId of input.readers) {
    if (isValidUuid(readerId)) {
      excluded.add(readerId.toLowerCase());
    }
  }

  const seen = new Set<string>();
  const out: AddableReaderCandidate[] = [];
  for (const member of input.members) {
    if (!member || member.role === 'viewer' || !isValidUuid(member.userId)) continue;
    const normalized = member.userId.toLowerCase();
    if (excluded.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push({
      userId: member.userId,
      displayName: member.displayName?.trim() || member.email?.trim() || input.unknownMemberLabel,
      role: member.role,
    });
  }

  return out.sort((a, b) => {
    const cmp = a.displayName.localeCompare(b.displayName, 'vi');
    return cmp !== 0 ? cmp : a.userId.localeCompare(b.userId);
  });
}

export function canDeleteMeeting(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

// --- Slice 3l: Post-meeting entity linking, Vy link suggestions, and meeting labels (#9610) ---

export interface ResolvedMeetingLink {
  id: string;
  meetingId: string;
  kind: MeetingLinkKind;
  targetId: string;
  displayName: string | null;
  createdBy: string;
  createdAt: string;
}

export interface MeetingLinksSnapshot {
  links: ResolvedMeetingLink[];
  crmUnavailable: boolean;
  projectsUnavailable: boolean;
}

export interface MeetingProjectPickerItem {
  id: string;
  name: string;
  status: string;
}

export interface MeetingDealPickerItem {
  id: string;
  title: string;
  partyId: string;
  partyName: string;
  stageKind: string;
}

const ADDABLE_LINK_KIND_SET: ReadonlySet<string> = new Set(MEETING_ADDABLE_LINK_KINDS);

export function isAddableMeetingLinkKind(value: unknown): value is MeetingAddableLinkKind {
  return typeof value === 'string' && ADDABLE_LINK_KIND_SET.has(value);
}

export function canViewMeetingLinks(options: { role: OrgRole }): boolean {
  return options.role !== 'viewer';
}

export function canManageMeetingLinks(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

export type VyLinkSuggestionsAvailability = 'available' | 'offline' | 'hidden';

/**
 * `meetings.links.suggest` runs deterministically on the kernel (`ai: 'off'`), matching both
 * calendar invitees (even without a transcript) and transcript mentions (even with AI off).
 * Any online non-viewer recorder can request proposals; nothing is ever auto-linked.
 */
export function resolveVyLinkSuggestionsAvailability(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasTranscript?: boolean;
  aiEnabled?: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): VyLinkSuggestionsAvailability {
  if (!options.isRecorder || options.role === 'viewer' || options.accessRevoked) {
    return 'hidden';
  }
  if (options.isReadOnly) {
    return 'offline';
  }
  return 'available';
}

export function canRequestVyLinkSuggestions(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasTranscript?: boolean;
  aiEnabled?: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return resolveVyLinkSuggestionsAvailability(options) === 'available';
}

export function canViewMeetingLabels(options: { role: OrgRole }): boolean {
  return options.role !== 'viewer';
}

export function canManageMeetingLabels(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

export function isOptionalModuleUnavailableError(
  error: unknown,
  entityNotFoundCodes: readonly string[] = [],
): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) {
    return false;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED' || code === 'APP_DISABLED') {
    return true;
  }
  if (code && entityNotFoundCodes.includes(code)) {
    return false;
  }
  if (status === 404 && (code === 'NOT_FOUND' || /mô-đun|module|chưa được bật|chưa bật|disabled/i.test(message))) {
    return true;
  }
  return false;
}

export function isOptionalModuleForbiddenError(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) {
    return false;
  }
  const { code, status } = readErrorCodeAndStatus(error);
  return code === 'FORBIDDEN' || status === 403;
}

export function meetingLinkKindLabelKey(
  kind: MeetingLinkKind,
):
  | 'meetings.detail.links.kind.party'
  | 'meetings.detail.links.kind.deal'
  | 'meetings.detail.links.kind.project'
  | 'meetings.detail.links.kind.calendarEvent' {
  switch (kind) {
    case 'party':
      return 'meetings.detail.links.kind.party';
    case 'deal':
      return 'meetings.detail.links.kind.deal';
    case 'project':
      return 'meetings.detail.links.kind.project';
    case 'calendar_event':
      return 'meetings.detail.links.kind.calendarEvent';
  }
}

export type MeetingLinkAddPayloadResult =
  | { ok: true; payload: MeetingLinkAddInput }
  | { ok: false; reason: 'invalid-input' };

export function buildMeetingLinkAddPayload(input: {
  meetingId: string;
  kind: unknown;
  targetId: string;
}): MeetingLinkAddPayloadResult {
  if (
    !isValidUuid(input.meetingId) ||
    !isValidUuid(input.targetId) ||
    !isAddableMeetingLinkKind(input.kind)
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      kind: input.kind,
      targetId: input.targetId,
    },
  };
}

export type MeetingLinkRemovePayloadResult =
  | { ok: true; payload: MeetingLinkRemoveInput }
  | { ok: false; reason: 'invalid-input' };

export function buildMeetingLinkRemovePayload(input: {
  meetingId: string;
  linkId: string;
}): MeetingLinkRemovePayloadResult {
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.linkId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      linkId: input.linkId,
    },
  };
}

const LINK_KIND_SORT_ORDER: Record<MeetingLinkKind, number> = {
  party: 0,
  deal: 1,
  project: 2,
  calendar_event: 3,
};

export function normalizeResolvedMeetingLinks(
  links: readonly ResolvedMeetingLink[] | null | undefined,
): ResolvedMeetingLink[] {
  if (!Array.isArray(links) || links.length === 0) return [];
  const seen = new Set<string>();
  const out: ResolvedMeetingLink[] = [];
  for (const link of links) {
    if (!link || !isValidUuid(link.id) || !isValidUuid(link.targetId)) continue;
    const key = link.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cleanedName = typeof link.displayName === 'string' ? link.displayName.trim() : '';
    out.push({
      ...link,
      displayName: cleanedName.length > 0 ? cleanedName : null,
    });
  }
  return out.sort((a, b) => {
    const kindDiff = LINK_KIND_SORT_ORDER[a.kind] - LINK_KIND_SORT_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    const createdDiff = a.createdAt.localeCompare(b.createdAt);
    return createdDiff !== 0 ? createdDiff : a.id.localeCompare(b.id);
  });
}

export function suggestionDismissKey(kind: 'party' | 'deal', targetId: string): string {
  return `${kind}:${targetId.trim().toLowerCase()}`;
}

export interface VisibleLinkSuggestions {
  tainted: true;
  ai: MeetingLinkSuggested['ai'];
  parties: MeetingSuggestedParty[];
  deals: MeetingSuggestedDeal[];
}

/**
 * Filters Vy's tainted contact and deal link proposals against existing links and locally dismissed entries.
 * Never mutates state or auto-links; every remaining item still requires explicit human confirmation.
 */
export function filterVisibleLinkSuggestions(input: {
  suggested: MeetingLinkSuggested | null | undefined;
  existingLinks: readonly Pick<ResolvedMeetingLink, 'kind' | 'targetId'>[];
  dismissedKeys?: ReadonlySet<string>;
}): VisibleLinkSuggestions | null {
  if (!input.suggested) return null;
  const linkedPartyIds = new Set<string>();
  let hasDeal = false;
  for (const link of input.existingLinks) {
    if (link.kind === 'party') {
      linkedPartyIds.add(link.targetId.toLowerCase());
    } else if (link.kind === 'deal') {
      hasDeal = true;
    }
  }
  const dismissed = input.dismissedKeys ?? new Set<string>();

  const seenParties = new Set<string>();
  const parties: MeetingSuggestedParty[] = [];
  for (const party of input.suggested.parties) {
    if (!party || !isValidUuid(party.partyId)) continue;
    const id = party.partyId.toLowerCase();
    const name = party.name.trim();
    if (name.length === 0 || linkedPartyIds.has(id) || seenParties.has(id)) continue;
    if (dismissed.has(suggestionDismissKey('party', id))) continue;
    seenParties.add(id);
    parties.push({
      partyId: party.partyId,
      name,
      mentions: Math.max(0, Math.trunc(party.mentions)),
      invited: Boolean(party.invited),
    });
    if (parties.length >= MEETING_LINK_SUGGEST_MAX) break;
  }

  const seenDeals = new Set<string>();
  const deals: MeetingSuggestedDeal[] = [];
  if (!hasDeal) {
    for (const deal of input.suggested.deals) {
      if (!deal || !isValidUuid(deal.dealId) || !isValidUuid(deal.partyId)) continue;
      const id = deal.dealId.toLowerCase();
      const title = deal.title.trim();
      const partyName = deal.partyName.trim();
      if (title.length === 0 || seenDeals.has(id)) continue;
      if (dismissed.has(suggestionDismissKey('deal', id))) continue;
      seenDeals.add(id);
      deals.push({
        dealId: deal.dealId,
        title,
        partyId: deal.partyId,
        partyName,
        invited: Boolean(deal.invited),
      });
      if (deals.length >= MEETING_LINK_SUGGEST_MAX) break;
    }
  }

  return {
    tainted: true,
    ai: input.suggested.ai,
    parties,
    deals,
  };
}

export function filterAddablePartyChoices<T extends { id: string; name: string }>(input: {
  candidates: readonly T[] | null | undefined;
  existingLinks: readonly Pick<ResolvedMeetingLink, 'kind' | 'targetId'>[];
}): T[] {
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) return [];
  const linked = new Set<string>();
  for (const link of input.existingLinks) {
    if (link.kind === 'party') linked.add(link.targetId.toLowerCase());
  }
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of input.candidates) {
    if (!item || !isValidUuid(item.id)) continue;
    const key = item.id.toLowerCase();
    const name = item.name.trim();
    if (name.length === 0 || linked.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, name });
  }
  return out;
}

export function filterAddableProjectChoices(input: {
  projects: readonly MeetingProjectPickerItem[] | null | undefined;
  query?: string;
  existingProjectId?: string | null;
}): MeetingProjectPickerItem[] {
  if (!Array.isArray(input.projects) || input.projects.length === 0) return [];
  const normalizedExisting = input.existingProjectId?.trim().toLowerCase() ?? '';
  const needle = (input.query ?? '').trim().toLowerCase();
  const seen = new Set<string>();
  const out: MeetingProjectPickerItem[] = [];
  for (const project of input.projects) {
    if (!project || !isValidUuid(project.id)) continue;
    const key = project.id.toLowerCase();
    const name = project.name.trim();
    if (name.length === 0 || key === normalizedExisting || seen.has(key)) continue;
    if (needle.length > 0 && !name.toLowerCase().includes(needle)) continue;
    seen.add(key);
    out.push({ ...project, name });
  }
  return out;
}

// Spaces that sit on a line, as in the contract's `LINE_SPACES` (line breaks are not here on purpose: `validateMeetingLabel` refuses them).
const MEETING_LABEL_LINE_SPACES = /[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;

export type MeetingLabelProblem = 'empty' | 'too_long' | 'control' | 'address' | 'digits';

/**
 * Matches `cleanLabelText` in `packages/kernel-contract/src/meeting-labels.ts`:
 * normalizes NFC, collapses every run of horizontal spaces, tabs, the no-break space and the Unicode space separators (U+1680, U+2000 to U+200A, U+202F, U+205F, U+3000) to one space, and trims ends (#11635).
 * Preserves line breaks so `validateMeetingLabel` can reject them as `'control'`.
 */
export function cleanMeetingLabelText(text: string): string {
  return text.normalize('NFC').replace(MEETING_LABEL_LINE_SPACES, ' ').trim();
}

/**
 * Case-folded deduplication key matching `labelKey` in `packages/kernel-contract/src/meeting-labels.ts`.
 */
export function meetingLabelKey(text: string): string {
  return cleanMeetingLabelText(text).toLowerCase();
}

/**
 * Exact client-side mirror of `labelProblem` in `packages/kernel-contract/src/meeting-labels.ts`:
 * rejects empty text, > 40 code points, control/bidi/invisible characters, `@`, and 7+ digit sequences (after NFKC).
 */
export function validateMeetingLabel(text: string): MeetingLabelProblem | null {
  const clean = cleanMeetingLabelText(text);
  if (clean === '') return 'empty';
  if ([...clean].length > MEETING_LABEL_LENGTH_MAX) return 'too_long';
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    // The loop reads whole code points, so a surrogate seen here has no partner (the server refuses it: PostgreSQL does not store it as text).
    if ((code >= 0xd800 && code <= 0xdfff) || isSpeakerInvisibleCodePoint(code)) return 'control';
  }
  // The checks below read the text after NFKC, so a fullwidth or small "@" and fullwidth digits count as what they look like (as on the server).
  const folded = clean.normalize('NFKC');
  if (folded.includes('@')) return 'address';
  if (hasLabelDigitRun(folded, 7)) return 'digits';
  return null;
}

export function meetingLabelProblemKey(
  problem: MeetingLabelProblem,
):
  | 'meetings.detail.labels.problem.empty'
  | 'meetings.detail.labels.problem.tooLong'
  | 'meetings.detail.labels.problem.control'
  | 'meetings.detail.labels.problem.address'
  | 'meetings.detail.labels.problem.digits' {
  switch (problem) {
    case 'empty':
      return 'meetings.detail.labels.problem.empty';
    case 'too_long':
      return 'meetings.detail.labels.problem.tooLong';
    case 'control':
      return 'meetings.detail.labels.problem.control';
    case 'address':
      return 'meetings.detail.labels.problem.address';
    case 'digits':
      return 'meetings.detail.labels.problem.digits';
  }
}

export function hasDuplicateMeetingLabel(
  labels: readonly Pick<MeetingLabelItem, 'label'>[],
  candidate: string,
): boolean {
  const key = meetingLabelKey(candidate);
  if (key.length === 0) return false;
  return labels.some((entry) => meetingLabelKey(entry.label) === key);
}

/**
 * Collects distinct valid labels already used across the org's cached meetings list,
 * sorted by usage frequency (then Vietnamese locale), excluding labels already on this meeting.
 */
export function collectKnownOrgLabels(input: {
  meetings: readonly Pick<MeetingListItem, 'labels'>[];
  currentLabels: readonly Pick<MeetingLabelItem, 'label'>[];
  limit?: number;
}): string[] {
  const max = Math.max(0, Math.min(input.limit ?? MAX_ORG_LABEL_SUGGESTIONS, 50));
  if (max === 0) return [];
  const excluded = new Set<string>();
  for (const current of input.currentLabels) {
    const key = meetingLabelKey(current.label);
    if (key.length > 0) excluded.add(key);
  }
  const counts = new Map<string, { label: string; count: number }>();
  for (const meeting of input.meetings) {
    if (!meeting || !Array.isArray(meeting.labels)) continue;
    for (const raw of meeting.labels) {
      if (typeof raw !== 'string') continue;
      if (validateMeetingLabel(raw) !== null) continue;
      const clean = cleanMeetingLabelText(raw);
      const key = meetingLabelKey(clean);
      if (excluded.has(key)) continue;
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { label: clean, count: 1 });
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'))
    .slice(0, max)
    .map((entry) => entry.label);
}

/**
 * Updates cached `meetings.list` pages in React Query immediately after a label add/remove
 * so `MeetingsListScreen` badges stay in sync without waiting for background refetch.
 */
export function updateMeetingLabelsInCaches(
  qc: Pick<QueryClient, 'setQueriesData'>,
  input: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    labels: readonly string[];
  },
): void {
  const userKey = input.userId ?? '';
  const nextLabels = input.labels.slice(0, MEETING_LABELS_MAX);

  qc.setQueriesData<InfiniteData<MeetingListItem[]>>(
    { queryKey: ['meetings', 'list', input.serverUrl, input.orgSlug, userKey] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!Array.isArray(page)) return page;
        let pageChanged = false;
        const nextPage = page.map((item) => {
          if (item.id !== input.meetingId) return item;
          const same =
            item.labels.length === nextLabels.length &&
            item.labels.every((val, idx) => val === nextLabels[idx]);
          if (same) return item;
          pageChanged = true;
          changed = true;
          return { ...item, labels: [...nextLabels] };
        });
        return pageChanged ? nextPage : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );
}

// --- Slice 3m: Recorder rough notes, [mm:ss] seek, Vy expansion preview, and transcript export/share (#9632) ---

export type NoteTimestampPart =
  | { kind: 'text'; text: string }
  | { kind: 'timestamp'; label: string; seconds: number };

export interface NoteBookmarkItem {
  key: string;
  label: string;
  seconds: number;
  snippet: string;
  lineIndex: number;
}

export interface MeetingNotesDraft {
  text: string;
  basedOn: string | null;
}

// Linear-time matcher for [mm:ss] or [h:mm:ss] live timestamps captured during recording (matches Web `meeting-notes.tsx`).
const NOTE_TIMESTAMP_RE = /\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]/g;

/** Splits a note line into plain text and `[mm:ss]` / `[h:mm:ss]` timestamp segments. */
export function parseNoteTimestamps(text: string): NoteTimestampPart[] {
  if (typeof text !== 'string' || text === '') return [];
  const parts: NoteTimestampPart[] = [];
  let lastIndex = 0;
  NOTE_TIMESTAMP_RE.lastIndex = 0;
  for (const match of text.matchAll(NOTE_TIMESTAMP_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      parts.push({ kind: 'text', text: text.slice(lastIndex, index) });
    }
    const first = Number.parseInt(match[1] ?? '0', 10);
    const second = Number.parseInt(match[2] ?? '0', 10);
    const third = match[3] !== undefined ? Number.parseInt(match[3], 10) : null;
    const seconds = third !== null ? first * 3600 + second * 60 + third : first * 60 + second;
    parts.push({ kind: 'timestamp', label: match[0], seconds });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return parts;
}

/**
 * Extracts tappable `[mm:ss]` / `[h:mm:ss]` live bookmarks from recorder rough notes in order,
 * preserving a clean UTF-16-safe snippet from each line for compact mobile rendering.
 */
export function extractNoteBookmarks(text: string): NoteBookmarkItem[] {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const lines = text.split(/\r?\n/);
  const out: NoteBookmarkItem[] = [];
  let seq = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    if (line.trim() === '') continue;
    const parts = parseNoteTimestamps(line);
    const timestamps = parts.filter(
      (part): part is Extract<NoteTimestampPart, { kind: 'timestamp' }> => part.kind === 'timestamp',
    );
    if (timestamps.length === 0) continue;
    const rawSnippet = parts
      .filter((part): part is Extract<NoteTimestampPart, { kind: 'text' }> => part.kind === 'text')
      .map((part) => part.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const snippet =
      rawSnippet.length > NOTE_BOOKMARK_SNIPPET_MAX
        ? `${sliceUtf16Safe(rawSnippet, NOTE_BOOKMARK_SNIPPET_MAX - 1).trimEnd()}…`
        : rawSnippet;
    for (const stamp of timestamps) {
      out.push({
        key: `bm-${lineIndex}-${seq++}-${stamp.seconds}`,
        label: stamp.label,
        seconds: stamp.seconds,
        snippet,
        lineIndex,
      });
    }
  }
  return out;
}

/** Counts Unicode code points (matching `packages/kernel-contract` `zNotesSave` and DB `char_length`). */
export function countNoteCodePoints(text: string): number {
  return typeof text === 'string' ? Array.from(text).length : 0;
}

/** True when rough note text fits within `NOTES_BODY_MAX` Unicode code points. */
export function withinNotesLimit(text: string): boolean {
  return countNoteCodePoints(text) <= NOTES_BODY_MAX;
}

/** Updates local draft text while keeping the original loaded `basedOn` concurrency stamp pinned. */
export function editMeetingNotes(
  draft: MeetingNotesDraft | null,
  text: string,
  loadedAt: string | null,
): MeetingNotesDraft {
  return {
    text,
    basedOn: draft ? draft.basedOn : loadedAt,
  };
}

/**
 * Reconciles local draft after a save completes: clears draft when unchanged during flight,
 * otherwise preserves newer keystrokes anchored to the returned `savedAt` stamp.
 */
export function draftAfterNotesSave(
  draft: MeetingNotesDraft | null,
  sentText: string,
  savedAt: string | null,
): MeetingNotesDraft | null {
  if (draft === null || draft.text === sentText) return null;
  return { text: draft.text, basedOn: savedAt };
}

export type NotesSavePayloadResult =
  | { ok: true; payload: MeetingNotesSaveInput }
  | { ok: false; reason: 'invalid-input' | 'notes-too-long' };

/**
 * Validates and builds the `meetings.results.notesSave` payload.
 * Empty trimmed text is permitted and instructs the kernel to delete the recorder's notes.
 */
export function buildNotesSavePayload(input: {
  meetingId: string;
  body: string;
  basedOn: string | null;
}): NotesSavePayloadResult {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (typeof input.body !== 'string' || input.body.includes('\u0000')) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.basedOn !== null) {
    if (typeof input.basedOn !== 'string' || input.basedOn.length > 64 || input.basedOn.includes('\u0000')) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  const trimmed = input.body.trim();
  if (!withinNotesLimit(trimmed)) {
    return { ok: false, reason: 'notes-too-long' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      body: trimmed,
      basedOn: input.basedOn,
    },
  };
}

/** Recorder rough notes are strictly private to the meeting recorder (never shown to viewers or other members). */
export function canViewMeetingNotes(options: {
  isRecorder: boolean;
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(options.isRecorder && options.role !== 'viewer' && !options.accessRevoked);
}

export function canEditMeetingNotes(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return canViewMeetingNotes(options) && !options.isReadOnly;
}

export function canEnhanceMeetingNotes(options: {
  isRecorder: boolean;
  role: OrgRole;
  aiEnabled: boolean;
  summaryEnabled: boolean;
  hasTranscript: boolean;
  savedBody: string;
  dirty: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    canEditMeetingNotes(options) &&
      options.aiEnabled &&
      options.summaryEnabled &&
      options.hasTranscript &&
      typeof options.savedBody === 'string' &&
      options.savedBody.trim().length > 0 &&
      !options.dirty,
  );
}

/** Resolves a section heading for Vy's enhanced notes preview using the meeting's active template copy. */
export function resolveEnhancedSectionHeading(
  sectionKey: string | null,
  template: MeetingSummaryTemplate,
  minutesTemplate: MinutesTemplateCopy | null,
): string | null {
  if (sectionKey === null) return null;
  const defs = resolveMeetingTemplateSections(template, minutesTemplate);
  const found = defs.find((def) => def.key === sectionKey);
  return found ? found.title : sectionKey;
}

const MOBILE_EXPORT_FORMAT_SET: ReadonlySet<string> = new Set(MOBILE_TRANSCRIPT_EXPORT_FORMATS);

export function isMobileTranscriptExportFormat(
  value: unknown,
): value is MobileTranscriptExportFormat {
  return typeof value === 'string' && MOBILE_EXPORT_FORMAT_SET.has(value);
}

export function canExportMeetingTranscript(options: {
  role: OrgRole;
  hasTranscript: boolean;
  segmentCount: number;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked &&
      (options.hasTranscript || options.segmentCount > 0),
  );
}

const BASE64_STD_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_DECODE_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64_STD_ALPHABET.length; i += 1) {
    table[BASE64_STD_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function decodeBase64Char(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 128) return -1;
  return BASE64_DECODE_TABLE[code] ?? -1;
}

/**
 * Pure RFC 4648 standard base64 decoder returning `Uint8Array` with zero reliance on Node `Buffer`
 * or browser `atob` (safe across React Native Hermes and Vitest).
 */
export function decodeBase64ToBytes(raw: string): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\t ]+/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;

  const padLen = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const byteLength = (cleaned.length / 4) * 3 - padLen;
  if (byteLength <= 0) return null;

  const out = new Uint8Array(byteLength);
  let outIdx = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = decodeBase64Char(cleaned[i] ?? '');
    const c1 = decodeBase64Char(cleaned[i + 1] ?? '');
    const ch2 = cleaned[i + 2] ?? '=';
    const ch3 = cleaned[i + 3] ?? '=';
    const c2 = ch2 === '=' ? 0 : decodeBase64Char(ch2);
    const c3 = ch3 === '=' ? 0 : decodeBase64Char(ch3);
    if (c0 < 0 || c1 < 0 || (ch2 !== '=' && c2 < 0) || (ch3 !== '=' && c3 < 0)) {
      return null;
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < byteLength) out[outIdx++] = (triple >> 16) & 0xff;
    if (ch2 !== '=' && outIdx < byteLength) out[outIdx++] = (triple >> 8) & 0xff;
    if (ch3 !== '=' && outIdx < byteLength) out[outIdx++] = triple & 0xff;
  }
  return out;
}

/** Decodes UTF-8 bytes to string using `TextDecoder` when available, with a pure JS fallback. */
export function decodeUtf8Bytes(bytes: Uint8Array): string | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  const chunks: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) {
      chunks.push(String.fromCharCode(b0));
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= bytes.length) return null;
      const b1 = bytes[i++] ?? 0;
      if ((b1 & 0xc0) !== 0x80) return null;
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) return null;
      chunks.push(String.fromCodePoint(cp));
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) return null;
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null;
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      chunks.push(String.fromCodePoint(cp));
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= bytes.length) return null;
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      const b3 = bytes[i++] ?? 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) return null;
      chunks.push(String.fromCodePoint(cp));
    } else {
      return null;
    }
  }
  return chunks.join('');
}

export interface DecodedTranscriptExport {
  format: MobileTranscriptExportFormat;
  filename: string;
  text: string;
  lines: number;
  bytes: number;
}

export type DecodeTranscriptExportResult =
  | { ok: true; value: DecodedTranscriptExport }
  | { ok: false; reason: 'invalid-input' | 'transcript-export-decode' };

/**
 * Validates and safely decodes a `meetings.transcript.download` `.txt` or `.srt` base64 payload
 * into shareable UTF-8 text bounded by `MAX_TRANSCRIPT_SHARE_BYTES`.
 */
export function decodeTranscriptExportPayload(
  result: MeetingTranscriptDownloadResult | null | undefined,
  options?: { maxBytes?: number },
): DecodeTranscriptExportResult {
  if (!result || typeof result !== 'object') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!isMobileTranscriptExportFormat(result.format)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (typeof result.filename !== 'string' || result.filename.trim().length === 0) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  if (typeof result.contentBase64 !== 'string' || result.contentBase64.trim().length === 0) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  const maxBytes = Math.max(1024, Math.trunc(options?.maxBytes ?? MAX_TRANSCRIPT_SHARE_BYTES));
  if (
    typeof result.bytes !== 'number' ||
    !Number.isFinite(result.bytes) ||
    result.bytes <= 0 ||
    result.bytes > maxBytes
  ) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  // Quick upper bound on base64 length before decoding (~4/3 expansion + line wraps).
  if (result.contentBase64.length > Math.ceil((maxBytes / 3) * 4) + 1024) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  const bytes = decodeBase64ToBytes(result.contentBase64);
  if (!bytes || bytes.length === 0 || bytes.length > maxBytes) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  const decoded = decodeUtf8Bytes(bytes);
  if (decoded === null || decoded.trim().length === 0) {
    return { ok: false, reason: 'transcript-export-decode' };
  }
  return {
    ok: true,
    value: {
      format: result.format,
      filename: result.filename.trim(),
      text: decoded,
      lines: typeof result.lines === 'number' && Number.isFinite(result.lines) ? Math.max(0, Math.trunc(result.lines)) : 0,
      bytes: bytes.length,
    },
  };
}

/** Builds the native `Share.share(...)` payload for a decoded `.txt` or `.srt` transcript export. */
export function buildTranscriptSharePayload(input: {
  text: string;
  filename: string;
  meetingTitle?: string | null;
}): { title: string; message: string } {
  const filename = typeof input.filename === 'string' ? input.filename.trim() : '';
  const fallbackTitle = typeof input.meetingTitle === 'string' ? input.meetingTitle.trim() : '';
  const title = filename || fallbackTitle || 'Transcript';
  return {
    title,
    message: input.text,
  };
}

// --- Slice 3n: Chapters with audio jump, Decision Register tab, and Prior Context History (#9658) ---

export const CHAPTERS_MAX = 20;
export const CHAPTER_TITLE_MAX = 80;
export const CHAPTER_SECOND_MAX = 86_400;
export const CHAPTER_DRAFT_VERSION_MAX = 80;

export const DECISIONS_PAGE_DEFAULT = 30;
export const DECISIONS_PAGE_LIMIT = 20;
export const DECISIONS_PAGE_MAX = 50;
export const DECISIONS_OFFSET_MAX = 1000;
export const DECISIONS_WORDS_MAX = 8;
export const DECISION_SEARCH_MAX = 200;

export const CONTEXT_HISTORY_MEETINGS_MAX = 5;
export const CONTEXT_HISTORY_DECISIONS_MAX = 5;
export const SERIES_ITEMS_MAX = 100;

export type ChapterTitleProblem = 'empty' | 'too_long' | 'multiline' | 'control' | 'contact';

/**
 * Slices a string to at most `maxCodeUnits` UTF-16 code units without splitting a UTF-16 surrogate pair.
 */
export function sliceSurrogateSafe(value: string, maxCodeUnits: number): string {
  if (typeof value !== 'string' || maxCodeUnits <= 0) return '';
  if (value.length <= maxCodeUnits) return value;
  let end = maxCodeUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, Math.max(0, end));
}

/**
 * Truncates text to at most `maxCodePoints` Unicode code points with an ASCII `...` suffix
 * without ever splitting a UTF-16 surrogate pair.
 */
export function truncateCodePoints(value: string, maxCodePoints: number): string {
  if (typeof value !== 'string' || maxCodePoints <= 0) return '';
  const chars = Array.from(value);
  if (chars.length <= maxCodePoints) return value;
  return `${chars.slice(0, maxCodePoints).join('')}...`;
}

/**
 * Validates a chapter title matching `chapterTitleProblem` in `packages/kernel-contract/src/meeting-chapters.ts`.
 */
export function validateChapterTitle(rawTitle: unknown): ChapterTitleProblem | null {
  if (typeof rawTitle !== 'string') return 'empty';
  const title = rawTitle.trim();
  if (title.length === 0) return 'empty';
  if (title.length > CHAPTER_TITLE_MAX) return 'too_long';
  if (/[\r\n\u2028\u2029]/.test(title)) return 'multiline';
  if (hasChapterControlOrLoneSurrogate(title)) return 'control';
  if (title.includes('@') || /(?:\d[\s.()+-]*){8,}/.test(title)) return 'contact';
  return null;
}

export function mapChapterTitleProblemToReason(
  problem: ChapterTitleProblem,
):
  | 'chapter-title-empty'
  | 'chapter-title-too-long'
  | 'chapter-title-multiline'
  | 'chapter-title-control'
  | 'chapter-title-contact' {
  switch (problem) {
    case 'empty':
      return 'chapter-title-empty';
    case 'too_long':
      return 'chapter-title-too-long';
    case 'multiline':
      return 'chapter-title-multiline';
    case 'control':
      return 'chapter-title-control';
    case 'contact':
      return 'chapter-title-contact';
  }
}

/** Chapters queries require non-viewer org role (kernel `ROLES` excludes viewer). */
export function canViewMeetingChapters(options: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(options.role !== 'viewer' && !options.accessRevoked);
}

/** Editing, saving, or confirming draft chapters is strictly recorder-only and online. */
export function canEditMeetingChapters(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

/** Running Vy auto-chapters is strictly recorder-only, online, with AI enabled and a transcript. */
export function canRunVyChapters(options: {
  isRecorder: boolean;
  role: OrgRole;
  aiEnabled: boolean;
  statusEnabled: boolean;
  hasTranscript: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    canEditMeetingChapters(options) &&
      options.aiEnabled &&
      options.statusEnabled &&
      options.hasTranscript,
  );
}

export interface VisibleMeetingChapters {
  published: MeetingChapter[];
  draft: MeetingChapter[];
  draftVersion: string | undefined;
  unreadDraftIds: string[];
  hasModelDraft: boolean;
}

/**
 * Enforces published-vs-draft visibility on the client: non-recorders and viewers NEVER see
 * draft chapters, `draftVersion`, or unread AI markers even if stale cache data exists.
 */
export function selectVisibleMeetingChapters(
  data: MeetingChapters | null | undefined,
  options: { isRecorder: boolean; role: OrgRole },
): VisibleMeetingChapters {
  if (!data || options.role === 'viewer') {
    return {
      published: [],
      draft: [],
      draftVersion: undefined,
      unreadDraftIds: [],
      hasModelDraft: false,
    };
  }
  const published = Array.isArray(data.published) ? data.published : [];
  if (!options.isRecorder) {
    return {
      published,
      draft: [],
      draftVersion: undefined,
      unreadDraftIds: [],
      hasModelDraft: false,
    };
  }
  const draft = Array.isArray(data.draft) ? data.draft : [];
  const unreadDraftIds = draft.filter((c) => c.tainted).map((c) => c.id);
  return {
    published,
    draft,
    draftVersion: typeof data.draftVersion === 'string' ? data.draftVersion : undefined,
    unreadDraftIds,
    hasModelDraft: unreadDraftIds.length > 0,
  };
}

export interface ChapterAnchorOption {
  second: number;
  clock: string;
  snippet: string;
  label: string;
}

/**
 * Extracts deduplicated whole-second anchor options from transcript segments (ascending order),
 * using surrogate-safe truncation for display labels.
 */
export function buildChapterAnchorOptions(
  segments: readonly Pick<MeetingTranscriptSegment, 'startSeconds' | 'text'>[],
): ChapterAnchorOption[] {
  const seen = new Set<number>();
  const anchors: ChapterAnchorOption[] = [];
  for (const segment of segments) {
    if (typeof segment.startSeconds !== 'number' || !Number.isFinite(segment.startSeconds) || segment.startSeconds < 0) {
      continue;
    }
    const second = Math.floor(segment.startSeconds);
    if (second > CHAPTER_SECOND_MAX || seen.has(second)) continue;
    seen.add(second);
    const clock = formatTranscriptClock(second) ?? '00:00';
    const rawText = typeof segment.text === 'string' ? segment.text.replace(/\s+/g, ' ').trim() : '';
    const snippet = truncateCodePoints(rawText, 60);
    anchors.push({
      second,
      clock,
      snippet,
      label: snippet ? `${clock} · ${snippet}` : clock,
    });
  }
  anchors.sort((a, b) => a.second - b.second);
  return anchors;
}

/**
 * Finds the transcript segment index anchored to a chapter's whole `startSeconds`:
 * prefers the first segment whose `Math.floor(startSeconds)` matches `Math.floor(chapterSeconds)`
 * (so a fractional line like `10.6s` anchored at `10` is never overshadowed by a preceding line
 * ending at `10.4s`), falling back to `findNearestTranscriptSegmentIndex` when none matches.
 */
export function findChapterTranscriptSegmentIndex(
  segments: readonly Pick<MeetingTranscriptSegment, 'startSeconds' | 'endSeconds'>[],
  chapterStartSeconds: number,
): number {
  if (segments.length === 0 || !Number.isFinite(chapterStartSeconds) || chapterStartSeconds < 0) {
    return -1;
  }
  const targetSecond = Math.floor(chapterStartSeconds);
  const exactIndex = segments.findIndex(
    (seg) =>
      typeof seg.startSeconds === 'number' &&
      Number.isFinite(seg.startSeconds) &&
      seg.startSeconds >= 0 &&
      Math.floor(seg.startSeconds) === targetSecond,
  );
  if (exactIndex >= 0) return exactIndex;
  return findNearestTranscriptSegmentIndex(segments, chapterStartSeconds);
}

export interface ChapterDraftRow {
  key: string;
  title: string;
  startSeconds: number | null;
  tainted: boolean;
}

export function chaptersToDraftRows(chapters: readonly MeetingChapter[]): ChapterDraftRow[] {
  return chapters.map((c, idx) => ({
    key: c.id || `chapter-${idx}-${c.startSeconds}`,
    title: typeof c.title === 'string' ? c.title : '',
    startSeconds: Number.isInteger(c.startSeconds) && c.startSeconds >= 0 ? c.startSeconds : null,
    tainted: Boolean(c.tainted),
  }));
}

/**
 * Reorders a chapter draft row up or down. When both swapped rows have valid distinct `startSeconds`,
 * assigns the earlier timestamp to the upper slot and the later timestamp to the lower slot so the
 * requested visual order always persists after the kernel sorts saved chapters by `startSeconds` ascending.
 */
export function reorderChapterDraftRows(
  rows: readonly ChapterDraftRow[],
  index: number,
  direction: 'up' | 'down',
): ChapterDraftRow[] {
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= rows.length || target < 0 || target >= rows.length) {
    return [...rows];
  }
  const next = [...rows];
  const currentRow = next[index];
  const neighborRow = next[target];
  if (!currentRow || !neighborRow) return next;

  if (
    currentRow.startSeconds !== null &&
    neighborRow.startSeconds !== null &&
    currentRow.startSeconds !== neighborRow.startSeconds
  ) {
    const earlierSec = Math.min(currentRow.startSeconds, neighborRow.startSeconds);
    const laterSec = Math.max(currentRow.startSeconds, neighborRow.startSeconds);
    if (direction === 'up') {
      next[target] = { ...currentRow, startSeconds: earlierSec };
      next[index] = { ...neighborRow, startSeconds: laterSec };
    } else {
      next[index] = { ...neighborRow, startSeconds: earlierSec };
      next[target] = { ...currentRow, startSeconds: laterSec };
    }
  } else {
    next[target] = currentRow;
    next[index] = neighborRow;
  }
  return next;
}

export type ChaptersSavePayloadResult =
  | { ok: true; payload: MeetingChaptersSaveInput }
  | {
      ok: false;
      reason:
        | 'invalid-input'
        | 'chapter-not-anchored'
        | 'chapter-duplicate-second'
        | 'chapter-title-empty'
        | 'chapter-title-too-long'
        | 'chapter-title-multiline'
        | 'chapter-title-control'
        | 'chapter-title-contact';
    };

/**
 * Validates and builds the `meetings.results.chaptersSave` payload with `basedOn` optimistic lock.
 * Empty `rows` is permitted and clears the recorder's draft chapters.
 */
export function buildChaptersSavePayload(input: {
  meetingId: string;
  rows: readonly Pick<ChapterDraftRow, 'title' | 'startSeconds'>[];
  basedOn?: string | undefined;
  validAnchors?: ReadonlySet<number> | null;
}): ChaptersSavePayloadResult {
  if (!isValidUuid(input.meetingId) || !Array.isArray(input.rows)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.rows.length > CHAPTERS_MAX) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.basedOn !== undefined) {
    if (
      typeof input.basedOn !== 'string' ||
      input.basedOn.length > CHAPTER_DRAFT_VERSION_MAX ||
      input.basedOn.includes('\u0000')
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
  }

  const seenSeconds = new Set<number>();
  const chapters: Array<{ title: string; startSeconds: number }> = [];
  for (const row of input.rows) {
    if (typeof row.title !== 'string') {
      return { ok: false, reason: 'chapter-title-empty' };
    }
    const trimmed = row.title.trim();
    const problem = validateChapterTitle(trimmed);
    if (problem) {
      return { ok: false, reason: mapChapterTitleProblemToReason(problem) };
    }
    if (
      typeof row.startSeconds !== 'number' ||
      !Number.isInteger(row.startSeconds) ||
      row.startSeconds < 0 ||
      row.startSeconds > CHAPTER_SECOND_MAX
    ) {
      return { ok: false, reason: 'chapter-not-anchored' };
    }
    if (input.validAnchors && !input.validAnchors.has(row.startSeconds)) {
      return { ok: false, reason: 'chapter-not-anchored' };
    }
    if (seenSeconds.has(row.startSeconds)) {
      return { ok: false, reason: 'chapter-duplicate-second' };
    }
    seenSeconds.add(row.startSeconds);
    chapters.push({ title: trimmed, startSeconds: row.startSeconds });
  }

  chapters.sort((a, b) => a.startSeconds - b.startSeconds);

  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      chapters,
      ...(input.basedOn !== undefined ? { basedOn: input.basedOn } : {}),
    },
  };
}

export function mapVyChaptersErrorCode(
  code: string | null | undefined,
):
  | 'meetings.detail.chapters.vy.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.chapters.vy.codes.AI_STOPPED'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_TIMEOUT'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_FAILED'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_UNPARSABLE'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_EMPTY'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_TOO_LONG'
  | 'meetings.detail.chapters.vy.codes.CHAPTERS_NO_TRANSCRIPT'
  | 'meetings.detail.chapters.vy.codes.default' {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.chapters.vy.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.chapters.vy.codes.AI_STOPPED';
    case 'CHAPTERS_TIMEOUT':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_TIMEOUT';
    case 'CHAPTERS_FAILED':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_FAILED';
    case 'CHAPTERS_UNPARSABLE':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_UNPARSABLE';
    case 'CHAPTERS_EMPTY':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_EMPTY';
    case 'CHAPTERS_TOO_LONG':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_TOO_LONG';
    case 'CHAPTERS_NO_TRANSCRIPT':
      return 'meetings.detail.chapters.vy.codes.CHAPTERS_NO_TRANSCRIPT';
    default:
      return 'meetings.detail.chapters.vy.codes.default';
  }
}

/** Shows the Decision Register sub-tab view only when selected and tenant access is not blocked. */
export function canShowDecisionsSubTabView(input: {
  subTab: MeetingsListSubTab;
  isBlocked: boolean;
}): boolean {
  return input.subTab === 'decisions' && !input.isBlocked;
}

/** Decision Register requires non-viewer org role (kernel `ROLES` excludes viewer). */
export function canViewDecisionRegister(options: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(options.role !== 'viewer' && !options.accessRevoked);
}

/**
 * Normalizes a Decision Register search query safely: checks string type, strips NULs,
 * trims whitespace, and slices to `DECISION_SEARCH_MAX` without splitting surrogate pairs.
 */
export function normalizeDecisionSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replaceAll('\u0000', '').trim();
  return sliceSurrogateSafe(cleaned, DECISION_SEARCH_MAX).trim();
}

export function countDecisionSearchWords(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const words = raw
    .replaceAll('\u0000', '')
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length > 0);
  return new Set(words).size;
}

export function buildDecisionRegisterInput(input?: {
  q?: string | null;
  seriesId?: string | null;
  dealId?: string | null;
  projectId?: string | null;
  limit?: number;
  offset?: number;
}): DecisionRegisterInput {
  const payload: DecisionRegisterInput = {};
  const q = normalizeDecisionSearchQuery(input?.q);
  if (q.length > 0) {
    payload.q = q;
  }
  if (typeof input?.seriesId === 'string' && isValidUuid(input.seriesId)) {
    payload.seriesId = input.seriesId;
  }
  if (typeof input?.dealId === 'string' && isValidUuid(input.dealId)) {
    payload.dealId = input.dealId;
  }
  if (typeof input?.projectId === 'string' && isValidUuid(input.projectId)) {
    payload.projectId = input.projectId;
  }
  if (typeof input?.limit === 'number' && Number.isFinite(input.limit)) {
    payload.limit = Math.max(1, Math.min(DECISIONS_PAGE_MAX, Math.trunc(input.limit)));
  } else {
    payload.limit = DECISIONS_PAGE_LIMIT;
  }
  if (typeof input?.offset === 'number' && Number.isFinite(input.offset)) {
    payload.offset = Math.max(0, Math.min(DECISIONS_OFFSET_MAX, Math.trunc(input.offset)));
  } else {
    payload.offset = 0;
  }
  return payload;
}

export function nextDecisionsOffset(
  currentOffset: number,
  page: Pick<DecisionRegister, 'rows' | 'hasMore'>,
): number | undefined {
  if (!page.hasMore || page.rows.length === 0) return undefined;
  const next = currentOffset + page.rows.length;
  if (next > DECISIONS_OFFSET_MAX) return undefined;
  return next;
}

export function mergeDecisionPages(
  pages: readonly Pick<DecisionRegister, 'rows'>[],
): DecisionRegisterRow[] {
  const seen = new Set<string>();
  const merged: DecisionRegisterRow[] = [];
  for (const page of pages) {
    for (const row of page.rows) {
      const key = `${row.meetingId}:${row.position}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

export function buildDecisionSeriesTitleMap(
  pages: readonly Pick<DecisionRegister, 'series' | 'rowSeries'>[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const page of pages) {
    for (const entry of page.series ?? []) {
      if (!map.has(entry.seriesId)) {
        map.set(entry.seriesId, entry.title);
      }
    }
    for (const entry of page.rowSeries ?? []) {
      if (!map.has(entry.seriesId)) {
        map.set(entry.seriesId, entry.title);
      }
    }
  }
  return map;
}

/** Prior Context History requires non-viewer org role (kernel `ROLES` excludes viewer). */
export function canViewContextHistory(options: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(options.role !== 'viewer' && !options.accessRevoked);
}

/** Appending prior context items into recorder rough notes is strictly recorder-only and online. */
export function canAppendContextHistoryToNotes(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isReadOnly &&
      !options.accessRevoked,
  );
}

export function contextScopeFilterKey(
  scope: Pick<MeetingContextHistoryScope, 'kind' | 'targetId'>,
): string {
  return `${scope.kind}:${scope.targetId}`;
}

export function activeContextHistoryScopes(
  scopes: readonly MeetingContextHistoryScope[],
  meetings: readonly MeetingContextHistoryMeeting[],
): MeetingContextHistoryScope[] {
  const present = new Set<string>();
  for (const meeting of meetings) {
    for (const scope of meeting.matchedScopes) {
      present.add(contextScopeFilterKey(scope));
    }
  }
  return scopes.filter((scope) => present.has(contextScopeFilterKey(scope)));
}

export function filterContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[],
  activeScopeKey: string | null,
): MeetingContextHistoryMeeting[] {
  if (activeScopeKey === null) return [...meetings];
  return meetings.filter((meeting) =>
    meeting.matchedScopes.some((scope) => contextScopeFilterKey(scope) === activeScopeKey),
  );
}

export function summarizeContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[],
): { meetings: number; decisions: number; openItems: number } {
  let decisions = 0;
  let openItems = 0;
  for (const meeting of meetings) {
    decisions += meeting.decisions.length;
    for (const item of meeting.openItems) {
      if (item.taskHidden !== true) openItems += 1;
    }
  }
  return { meetings: meetings.length, decisions, openItems };
}

export function formatContextScopeChipLabel(
  scope: Pick<MeetingContextHistoryScope, 'kind' | 'label'>,
  kindLabel: string,
): string {
  const trimmed = typeof scope.label === 'string' ? scope.label.trim() : '';
  return trimmed.length > 0 ? `${kindLabel}: ${trimmed}` : kindLabel;
}

export function resolveContextHistoryAssignee(
  item: Pick<SeriesOpenItem, 'whoUserId' | 'assigneeSeat' | 'who'>,
  orgMembers: readonly OrgMemberSummary[],
): string {
  if (typeof item.whoUserId === 'string' && item.whoUserId.length > 0) {
    const targetId = item.whoUserId.toLowerCase();
    const member = orgMembers.find(
      (m) => typeof m.userId === 'string' && m.userId.toLowerCase() === targetId,
    );
    const displayName = typeof member?.displayName === 'string' ? member.displayName.trim() : '';
    if (displayName.length > 0) return displayName;
    const email = typeof member?.email === 'string' ? member.email.trim() : '';
    if (email.length > 0) return email;
  }
  const seat = typeof item.assigneeSeat === 'string' ? item.assigneeSeat.trim() : '';
  if (seat.length > 0) return seat;
  return typeof item.who === 'string' ? item.who.trim() : '';
}

export function contextHistoryTaskStatusLabelKey(
  status: string,
):
  | 'meetings.detail.contextHistory.status.todo'
  | 'meetings.detail.contextHistory.status.in_progress'
  | 'meetings.detail.contextHistory.status.waiting'
  | 'meetings.detail.contextHistory.status.in_review'
  | null {
  switch (status) {
    case 'todo':
      return 'meetings.detail.contextHistory.status.todo';
    case 'in_progress':
      return 'meetings.detail.contextHistory.status.in_progress';
    case 'waiting':
      return 'meetings.detail.contextHistory.status.waiting';
    case 'in_review':
      return 'meetings.detail.contextHistory.status.in_review';
    default:
      return null;
  }
}

/**
 * Formats one plain bullet line for appending a prior decision or open item into recorder rough notes,
 * matching `noteLineFor` in `apps/app/src/lib/series-notes.ts`.
 */
export function formatContextHistoryNoteLine(text: unknown, who?: unknown): string {
  const collapse = (raw: unknown): string =>
    typeof raw === 'string' ? raw.replaceAll('\u0000', '').replace(/\s+/g, ' ').trim() : '';
  const body = collapse(text);
  if (body.length === 0) return '';
  const owner = collapse(who);
  return owner.length > 0 ? `- ${body} (${owner})` : `- ${body}`;
}

export type AppendNoteLineResult =
  | { status: 'appended'; body: string }
  | { status: 'duplicate'; body: string }
  | { status: 'too-long' }
  | { status: 'invalid' };

/**
 * Safely appends one line to the recorder's private rough notes without truncating existing text
 * or duplicating an identical line already present, enforcing `NOTES_BODY_MAX` by Unicode code points.
 */
export function appendNoteLineToBody(
  body: unknown,
  line: unknown,
  max: number = NOTES_BODY_MAX,
): AppendNoteLineResult {
  const safeBody = typeof body === 'string' ? body.replaceAll('\u0000', '') : '';
  const safeLine = typeof line === 'string' ? line.replaceAll('\u0000', '').replace(/[\r\n]+/g, ' ').trim() : '';
  if (safeLine.length === 0) {
    return { status: 'invalid' };
  }
  if (safeBody.split('\n').some((existing) => existing.trim() === safeLine)) {
    return { status: 'duplicate', body: safeBody };
  }
  const next = safeBody.trim().length === 0 ? safeLine : `${safeBody.trimEnd()}\n${safeLine}`;
  if (countNoteCodePoints(next) > max) {
    return { status: 'too-long' };
  }
  return { status: 'appended', body: next };
}

// --- Slice 3p: Draft transcript line correction & pre-publish PII redaction review (#9695, Refs #4889) ---

const REDACTION_KIND_SET: ReadonlySet<string> = new Set(REDACTION_KINDS);
const REDACTION_SURFACE_SET: ReadonlySet<string> = new Set(REDACTION_SURFACES);
const REDACTION_RELOADABLE_REASONS: ReadonlySet<MeetingFailureReasonKey> = new Set([
  'redaction-stale',
  'redaction-span-mismatch',
  'redaction-duplicate-selection',
  'redaction-published-immutable',
]);

/**
 * Strictly gates inline draft transcript line correction: recorder-only, non-viewer, online,
 * non-revoked, and strictly draft stage on both the transcript and the target segment.
 */
export function canCorrectDraftTranscriptSegment(input: {
  role: OrgRole;
  isRecorder: boolean;
  transcriptStage?: string | null;
  segmentStage?: string | null;
  isReadOnly: boolean;
  accessRevoked?: boolean;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.isRecorder &&
    !input.isReadOnly &&
    input.accessRevoked !== true &&
    input.transcriptStage === 'draft' &&
    input.segmentStage === 'draft'
  );
}

export type TranscriptCorrectValidationError =
  | 'invalid-segment'
  | 'text-empty'
  | 'text-too-long'
  | 'speaker-empty'
  | 'speaker-too-long'
  | 'unchanged';

export type TranscriptCorrectPayloadResult =
  | { ok: true; payload: MeetingTranscriptCorrectInput }
  | { ok: false; reason: TranscriptCorrectValidationError };

/**
 * Validates and builds the minimal `meetings.transcript.correct` payload, sending only changed fields
 * and enforcing `TRANSCRIPT_TEXT_MAX` (4000) and `TRANSCRIPT_SPEAKER_MAX` (80) bounds.
 */
export function buildTranscriptCorrectPayload(input: {
  segmentId: string;
  originalText: string;
  originalSpeakerLabel: string;
  rawText: string;
  rawSpeakerLabel: string;
}): TranscriptCorrectPayloadResult {
  if (!isValidUuid(input.segmentId)) {
    return { ok: false, reason: 'invalid-segment' };
  }
  const nextText = input.rawText.trim();
  const nextSpeaker = input.rawSpeakerLabel.trim();
  if (nextText.length === 0) {
    return { ok: false, reason: 'text-empty' };
  }
  if (nextText.length > TRANSCRIPT_TEXT_MAX) {
    return { ok: false, reason: 'text-too-long' };
  }
  if (nextSpeaker.length === 0) {
    return { ok: false, reason: 'speaker-empty' };
  }
  if (nextSpeaker.length > TRANSCRIPT_SPEAKER_MAX) {
    return { ok: false, reason: 'speaker-too-long' };
  }
  const origText = input.originalText.trim();
  const origSpeaker = input.originalSpeakerLabel.trim();
  const textChanged = nextText !== origText;
  const speakerChanged = nextSpeaker !== origSpeaker;
  if (!textChanged && !speakerChanged) {
    return { ok: false, reason: 'unchanged' };
  }
  const payload: MeetingTranscriptCorrectInput = {
    segmentId: input.segmentId,
    ...(textChanged ? { text: nextText } : {}),
    ...(speakerChanged ? { speakerLabel: nextSpeaker } : {}),
  };
  return { ok: true, payload };
}

/**
 * Strictly gates pre-publish PII redaction review: recorder-only, non-viewer, online, non-revoked,
 * live meeting detail loaded, and not an already-published meeting without draft surfaces.
 */
export function canReviewMeetingRedaction(input: {
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  accessRevoked?: boolean;
  hasLiveDetail?: boolean;
  hasAnyPublished: boolean;
  hasAnyDraftSurface: boolean;
}): boolean {
  if (input.role === 'viewer' || !input.isRecorder || input.isReadOnly || input.accessRevoked === true) {
    return false;
  }
  if (input.hasLiveDetail === false) {
    return false;
  }
  return !input.hasAnyPublished || input.hasAnyDraftSurface;
}

export function isRedactionReloadableReason(reason: MeetingFailureReasonKey | null | undefined): boolean {
  return Boolean(reason && REDACTION_RELOADABLE_REASONS.has(reason));
}

export function redactionCandidateKey(
  candidate: Pick<MeetingRedactionCandidate, 'surface' | 'targetId' | 'decisionIndex' | 'startPos'>,
): string {
  return `${candidate.surface}:${candidate.targetId}:${candidate.decisionIndex ?? ''}:${candidate.startPos}`;
}

export function redactionCandidateToken(
  candidate: Pick<MeetingRedactionCandidate, 'surface' | 'targetId' | 'decisionIndex' | 'startPos' | 'version'>,
): string {
  return `${redactionCandidateKey(candidate)}@${candidate.version}`;
}

export function defaultRedactionSelectedKeys(
  candidates: readonly MeetingRedactionCandidate[],
): Set<string> {
  const selected = new Set<string>();
  for (const candidate of candidates) {
    if (selected.size >= REDACTION_SELECTIONS_MAX) break;
    selected.add(redactionCandidateKey(candidate));
  }
  return selected;
}

export function syncRedactionSelectedKeys(
  candidates: readonly MeetingRedactionCandidate[],
  previousSelected: ReadonlySet<string>,
  previousTokens: ReadonlyMap<string, string>,
): { selected: Set<string>; tokens: Map<string, string> } {
  const selected = new Set<string>();
  const tokens = new Map<string, string>();
  const pendingNewKeys: string[] = [];

  for (const candidate of candidates) {
    const key = redactionCandidateKey(candidate);
    const token = redactionCandidateToken(candidate);
    tokens.set(key, token);
    if (previousTokens.get(key) === token) {
      if (previousSelected.has(key) && selected.size < REDACTION_SELECTIONS_MAX) {
        selected.add(key);
      }
    } else {
      pendingNewKeys.push(key);
    }
  }

  for (const key of pendingNewKeys) {
    if (selected.size >= REDACTION_SELECTIONS_MAX) break;
    selected.add(key);
  }

  return { selected, tokens };
}

export function toggleRedactionCandidateKey(
  selected: ReadonlySet<string>,
  key: string,
  checked: boolean,
): Set<string> {
  const next = new Set(selected);
  if (checked) {
    if (next.size < REDACTION_SELECTIONS_MAX) {
      next.add(key);
    }
  } else {
    next.delete(key);
  }
  return next;
}

export function toggleRedactionSurfaceGroup(
  candidates: readonly MeetingRedactionCandidate[],
  selected: ReadonlySet<string>,
  surface: MeetingRedactionSurface,
  selectGroup: boolean,
): Set<string> {
  const next = new Set(selected);
  for (const candidate of candidates) {
    if (candidate.surface !== surface) continue;
    const key = redactionCandidateKey(candidate);
    if (selectGroup) {
      if (next.size >= REDACTION_SELECTIONS_MAX) break;
      next.add(key);
    } else {
      next.delete(key);
    }
  }
  return next;
}

export interface RedactionCandidateGroup {
  surface: MeetingRedactionSurface;
  items: MeetingRedactionCandidate[];
}

export function groupRedactionCandidatesBySurface(
  candidates: readonly MeetingRedactionCandidate[],
): RedactionCandidateGroup[] {
  const bySurface = new Map<MeetingRedactionSurface, MeetingRedactionCandidate[]>();
  for (const candidate of candidates) {
    const list = bySurface.get(candidate.surface);
    if (list) list.push(candidate);
    else bySurface.set(candidate.surface, [candidate]);
  }
  const groups: RedactionCandidateGroup[] = [];
  for (const surface of REDACTION_SURFACE_ORDER) {
    const items = bySurface.get(surface);
    if (items && items.length > 0) {
      groups.push({ surface, items });
    }
  }
  return groups;
}

export type RedactionBuildError = 'invalid-meeting' | 'not-confirmed' | 'empty-selection';

export type RedactionPayloadResult =
  | { ok: true; payload: MeetingRedactionInput }
  | { ok: false; reason: RedactionBuildError };

/**
 * Builds a strict, deduplicated `meetings.transcript.redact` payload requiring `confirmed: true`
 * and enforcing `1..REDACTION_SELECTIONS_MAX` valid selections.
 */
export function buildRedactionPayload(input: {
  meetingId: string;
  confirmed: boolean;
  candidates: readonly MeetingRedactionCandidate[];
  selectedKeys: ReadonlySet<string>;
}): RedactionPayloadResult {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  if (input.confirmed !== true) {
    return { ok: false, reason: 'not-confirmed' };
  }
  const seen = new Set<string>();
  const items: MeetingRedactionSelection[] = [];
  for (const candidate of input.candidates) {
    if (items.length >= REDACTION_SELECTIONS_MAX) break;
    const key = redactionCandidateKey(candidate);
    if (!input.selectedKeys.has(key) || seen.has(key)) continue;
    if (!isValidUuid(candidate.targetId)) continue;
    const decisionIndex = candidate.surface === 'meeting_result.decision' ? candidate.decisionIndex : null;
    if (candidate.surface === 'meeting_result.decision' && decisionIndex === null) continue;
    const version = candidate.version.trim();
    if (version.length === 0 || version.length > 64) continue;
    seen.add(key);
    items.push({
      surface: candidate.surface,
      targetId: candidate.targetId,
      decisionIndex,
      kind: candidate.kind,
      startPos: candidate.startPos,
      version,
    });
  }
  if (items.length === 0) {
    return { ok: false, reason: 'empty-selection' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      confirmed: true,
      items,
    },
  };
}

export interface MeetingRedactionSurfaceSources {
  meetingTitle?: string | undefined;
  place?: string | null | undefined;
  segments?: readonly MeetingTranscriptSegment[] | undefined;
  draftResult?: MeetingResults['draft'] | undefined;
  items?: readonly MeetingActionItem[] | undefined;
  draftChapters?: readonly MeetingChapter[] | undefined;
}

export interface MeetingRedactionExcerpt {
  before: string;
  match: string;
  after: string;
}

export function resolveRedactionCandidateSource(
  candidate: MeetingRedactionCandidate,
  sources: MeetingRedactionSurfaceSources,
): { text?: string; speaker?: string } {
  switch (candidate.surface) {
    case 'meeting.title':
      return sources.meetingTitle !== undefined ? { text: sources.meetingTitle } : {};
    case 'meeting.place':
      return sources.place ? { text: sources.place } : {};
    case 'meeting_note.body':
    case 'meeting_label.label':
      return {};
    case 'transcript_segment.text': {
      const seg = sources.segments?.find((s) => s.id === candidate.targetId);
      return seg ? { text: seg.text, speaker: seg.speakerLabel } : {};
    }
    case 'transcript_segment.speaker_label': {
      const seg = sources.segments?.find((s) => s.id === candidate.targetId);
      return seg ? { text: seg.speakerLabel } : {};
    }
    case 'meeting_result.summary':
      return sources.draftResult && sources.draftResult.id === candidate.targetId
        ? { text: sources.draftResult.summary }
        : {};
    case 'meeting_result.decision': {
      if (
        !sources.draftResult ||
        sources.draftResult.id !== candidate.targetId ||
        candidate.decisionIndex === null
      ) {
        return {};
      }
      const decision = sources.draftResult.decisions[candidate.decisionIndex];
      return decision !== undefined ? { text: decision } : {};
    }
    case 'action_item.title': {
      const item = sources.items?.find((i) => i.id === candidate.targetId);
      if (!item) return {};
      return item.who ? { text: item.title, speaker: item.who } : { text: item.title };
    }
    case 'action_item.who_drafted': {
      const item = sources.items?.find((i) => i.id === candidate.targetId);
      return item ? { text: item.who } : {};
    }
    case 'action_item.when_drafted': {
      const item = sources.items?.find((i) => i.id === candidate.targetId);
      if (!item) return {};
      return item.who ? { text: item.when, speaker: item.who } : { text: item.when };
    }
    case 'meeting_chapter.title': {
      const chap = sources.draftChapters?.find((c) => c.id === candidate.targetId);
      return chap ? { text: chap.title } : {};
    }
  }
}

export interface PreparedRedactionCandidate {
  key: string;
  candidate: MeetingRedactionCandidate;
  speaker: string | undefined;
  timeText: string | null;
  excerpt: MeetingRedactionExcerpt;
}

export interface PreparedRedactionGroup {
  surface: MeetingRedactionSurface;
  items: PreparedRedactionCandidate[];
}

function buildExcerptFromChars(
  sourceText: string | undefined,
  startPos: number,
  endPos: number,
  matchText: string,
  radius: number,
  chars: readonly string[] | undefined,
): MeetingRedactionExcerpt {
  if (!sourceText || !chars) return { before: '', match: matchText, after: '' };
  const startIdx = startPos - 1;
  const endIdx = endPos - 1;
  if (
    startIdx >= 0 &&
    endIdx <= chars.length &&
    startIdx < endIdx &&
    chars.slice(startIdx, endIdx).join('') === matchText
  ) {
    const beforeStart = Math.max(0, startIdx - radius);
    const afterEnd = Math.min(chars.length, endIdx + radius);
    const before = `${beforeStart > 0 ? '...' : ''}${chars.slice(beforeStart, startIdx).join('')}`;
    const after = `${chars.slice(endIdx, afterEnd).join('')}${afterEnd < chars.length ? '...' : ''}`;
    return { before, match: matchText, after };
  }
  return { before: '', match: matchText, after: '' };
}

/**
 * Builds a bounded context excerpt around a 1-based Unicode code point span returned by `ludy_kernel.text_detect`.
 */
export function buildRedactionCandidateExcerpt(
  sourceText: string | undefined,
  startPos: number,
  endPos: number,
  matchText: string,
  radius = 32,
): MeetingRedactionExcerpt {
  return buildExcerptFromChars(
    sourceText,
    startPos,
    endPos,
    matchText,
    radius,
    sourceText ? Array.from(sourceText) : undefined,
  );
}

/**
 * Pre-indexes draft surface sources into O(1) lookup Maps and caches Unicode code-point arrays once
 * so candidate grouping and excerpt rendering stay O(N + M) rather than O(N * M) on checkbox toggles.
 */
export function buildPreparedRedactionGroups(
  candidates: readonly MeetingRedactionCandidate[],
  sources: MeetingRedactionSurfaceSources,
  radius = 32,
): PreparedRedactionGroup[] {
  const segmentsById = new Map((sources.segments ?? []).map((s) => [s.id, s]));
  const itemsById = new Map((sources.items ?? []).map((i) => [i.id, i]));
  const chaptersById = new Map((sources.draftChapters ?? []).map((c) => [c.id, c]));
  const charsCache = new Map<string, readonly string[]>();
  const bySurface = new Map<MeetingRedactionSurface, PreparedRedactionCandidate[]>();

  const resolveIndexed = (
    candidate: MeetingRedactionCandidate,
  ): { text?: string; speaker?: string } => {
    switch (candidate.surface) {
      case 'meeting.title':
        return sources.meetingTitle !== undefined ? { text: sources.meetingTitle } : {};
      case 'meeting.place':
        return sources.place ? { text: sources.place } : {};
      case 'meeting_note.body':
      case 'meeting_label.label':
        return {};
      case 'transcript_segment.text': {
        const seg = segmentsById.get(candidate.targetId);
        return seg ? { text: seg.text, speaker: seg.speakerLabel } : {};
      }
      case 'transcript_segment.speaker_label': {
        const seg = segmentsById.get(candidate.targetId);
        return seg ? { text: seg.speakerLabel } : {};
      }
      case 'meeting_result.summary':
        return sources.draftResult && sources.draftResult.id === candidate.targetId
          ? { text: sources.draftResult.summary }
          : {};
      case 'meeting_result.decision': {
        if (
          !sources.draftResult ||
          sources.draftResult.id !== candidate.targetId ||
          candidate.decisionIndex === null
        ) {
          return {};
        }
        const decision = sources.draftResult.decisions[candidate.decisionIndex];
        return decision !== undefined ? { text: decision } : {};
      }
      case 'action_item.title': {
        const item = itemsById.get(candidate.targetId);
        if (!item) return {};
        return item.who ? { text: item.title, speaker: item.who } : { text: item.title };
      }
      case 'action_item.who_drafted': {
        const item = itemsById.get(candidate.targetId);
        return item ? { text: item.who } : {};
      }
      case 'action_item.when_drafted': {
        const item = itemsById.get(candidate.targetId);
        if (!item) return {};
        return item.who ? { text: item.when, speaker: item.who } : { text: item.when };
      }
      case 'meeting_chapter.title': {
        const chap = chaptersById.get(candidate.targetId);
        return chap ? { text: chap.title } : {};
      }
    }
  };

  for (const candidate of candidates) {
    const key = redactionCandidateKey(candidate);
    const source = resolveIndexed(candidate);
    let chars: readonly string[] | undefined;
    if (source.text) {
      chars = charsCache.get(source.text);
      if (!chars) {
        chars = Array.from(source.text);
        charsCache.set(source.text, chars);
      }
    }
    const entry: PreparedRedactionCandidate = {
      key,
      candidate,
      speaker: source.speaker,
      timeText:
        candidate.startSeconds !== null ? formatTranscriptClock(candidate.startSeconds) : null,
      excerpt: buildExcerptFromChars(
        source.text,
        candidate.startPos,
        candidate.endPos,
        candidate.matchText,
        radius,
        chars,
      ),
    };
    const list = bySurface.get(candidate.surface);
    if (list) list.push(entry);
    else bySurface.set(candidate.surface, [entry]);
  }

  const groups: PreparedRedactionGroup[] = [];
  for (const surface of REDACTION_SURFACE_ORDER) {
    const items = bySurface.get(surface);
    if (items && items.length > 0) {
      groups.push({ surface, items });
    }
  }
  return groups;
}

export function redactionKindLabelKey(
  kind: MeetingRedactionKind,
):
  | 'meetings.detail.redaction.kinds.email'
  | 'meetings.detail.redaction.kinds.phone'
  | 'meetings.detail.redaction.kinds.national_id'
  | 'meetings.detail.redaction.kinds.tax_code'
  | 'meetings.detail.redaction.kinds.bank_account' {
  switch (kind) {
    case 'email':
      return 'meetings.detail.redaction.kinds.email';
    case 'phone':
      return 'meetings.detail.redaction.kinds.phone';
    case 'national_id':
      return 'meetings.detail.redaction.kinds.national_id';
    case 'tax_code':
      return 'meetings.detail.redaction.kinds.tax_code';
    case 'bank_account':
      return 'meetings.detail.redaction.kinds.bank_account';
  }
}

export function redactionSurfaceLabelKey(
  surface: MeetingRedactionSurface,
):
  | 'meetings.detail.redaction.surfaces.meetingTitle'
  | 'meetings.detail.redaction.surfaces.transcriptText'
  | 'meetings.detail.redaction.surfaces.transcriptSpeaker'
  | 'meetings.detail.redaction.surfaces.resultSummary'
  | 'meetings.detail.redaction.surfaces.resultDecision'
  | 'meetings.detail.redaction.surfaces.actionTitle'
  | 'meetings.detail.redaction.surfaces.actionWho'
  | 'meetings.detail.redaction.surfaces.actionWhen'
  | 'meetings.detail.redaction.surfaces.chapterTitle'
  | 'meetings.detail.redaction.surfaces.meetingPlace'
  | 'meetings.detail.redaction.surfaces.roughNotes'
  | 'meetings.detail.redaction.surfaces.meetingLabel' {
  switch (surface) {
    case 'meeting.title':
      return 'meetings.detail.redaction.surfaces.meetingTitle';
    case 'transcript_segment.text':
      return 'meetings.detail.redaction.surfaces.transcriptText';
    case 'transcript_segment.speaker_label':
      return 'meetings.detail.redaction.surfaces.transcriptSpeaker';
    case 'meeting_result.summary':
      return 'meetings.detail.redaction.surfaces.resultSummary';
    case 'meeting_result.decision':
      return 'meetings.detail.redaction.surfaces.resultDecision';
    case 'action_item.title':
      return 'meetings.detail.redaction.surfaces.actionTitle';
    case 'action_item.who_drafted':
      return 'meetings.detail.redaction.surfaces.actionWho';
    case 'action_item.when_drafted':
      return 'meetings.detail.redaction.surfaces.actionWhen';
    case 'meeting_chapter.title':
      return 'meetings.detail.redaction.surfaces.chapterTitle';
    case 'meeting.place':
      return 'meetings.detail.redaction.surfaces.meetingPlace';
    case 'meeting_note.body':
      return 'meetings.detail.redaction.surfaces.roughNotes';
    case 'meeting_label.label':
      return 'meetings.detail.redaction.surfaces.meetingLabel';
  }
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function sanitizeRedactionCandidatesResponse(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingRedactionCandidates {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId = typeof obj.meetingId === 'string' && obj.meetingId.length > 0 ? obj.meetingId : fallbackMeetingId;
  const titleEditable = obj.titleEditable !== false;
  const truncated = obj.truncated === true;
  const rawList = Array.isArray(obj.candidates) ? obj.candidates : [];
  const candidates: MeetingRedactionCandidate[] = [];

  for (const item of rawList) {
    if (candidates.length >= REDACTION_CANDIDATES_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.surface !== 'string' || !REDACTION_SURFACE_SET.has(c.surface)) continue;
    if (typeof c.kind !== 'string' || !REDACTION_KIND_SET.has(c.kind)) continue;
    if (typeof c.targetId !== 'string' || !isValidUuid(c.targetId)) continue;
    const startPos =
      typeof c.startPos === 'number' &&
      Number.isInteger(c.startPos) &&
      c.startPos >= 1 &&
      c.startPos <= 1_000_000
        ? c.startPos
        : null;
    const endPos =
      typeof c.endPos === 'number' && Number.isInteger(c.endPos) && c.endPos >= 2
        ? c.endPos
        : null;
    if (startPos === null || endPos === null || endPos <= startPos) continue;
    if (typeof c.matchText !== 'string' || c.matchText.length === 0) continue;
    if (typeof c.version !== 'string' || c.version.trim().length === 0) continue;
    const surface = c.surface as MeetingRedactionSurface;
    const kind = c.kind as MeetingRedactionKind;
    const decisionIndex =
      typeof c.decisionIndex === 'number' &&
      Number.isInteger(c.decisionIndex) &&
      c.decisionIndex >= 0 &&
      c.decisionIndex < RESULT_DECISIONS_MAX
        ? c.decisionIndex
        : null;
    if (surface === 'meeting_result.decision' && decisionIndex === null) continue;
    const mark = typeof c.mark === 'string' && c.mark.length > 0 ? c.mark : REDACTION_MARK_BY_KIND[kind];
    const startSeconds =
      typeof c.startSeconds === 'number' && Number.isFinite(c.startSeconds) && c.startSeconds >= 0
        ? c.startSeconds
        : null;
    candidates.push({
      surface,
      targetId: c.targetId,
      decisionIndex: surface === 'meeting_result.decision' ? decisionIndex : null,
      kind,
      startPos,
      endPos,
      matchText: c.matchText,
      mark,
      version: c.version,
      startSeconds,
    });
  }

  return { meetingId, titleEditable, candidates, truncated };
}

export function sanitizeRedactedResult(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingTranscriptRedacted {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const counts = obj.countsByKind && typeof obj.countsByKind === 'object' ? (obj.countsByKind as Record<string, unknown>) : {};
  const taskIds = Array.isArray(obj.taskIds)
    ? obj.taskIds
        .filter((id): id is string => typeof id === 'string' && isValidUuid(id))
        .slice(0, REDACTION_TASK_LINKS_MAX)
    : [];
  return {
    meetingId: typeof obj.meetingId === 'string' && obj.meetingId.length > 0 ? obj.meetingId : fallbackMeetingId,
    redactedCount: asNonNegativeInt(obj.redactedCount),
    countsByKind: {
      email: asNonNegativeInt(counts.email),
      phone: asNonNegativeInt(counts.phone),
      national_id: asNonNegativeInt(counts.national_id),
      tax_code: asNonNegativeInt(counts.tax_code),
      bank_account: asNonNegativeInt(counts.bank_account),
    },
    droppedVyResults: asNonNegativeInt(obj.droppedVyResults),
    cancelledVyRuns: asNonNegativeInt(obj.cancelledVyRuns),
    droppedTranslations: asNonNegativeInt(obj.droppedTranslations),
    droppedQueuedMails: asNonNegativeInt(obj.droppedQueuedMails),
    droppedOwnNotes: asNonNegativeInt(obj.droppedOwnNotes),
    tasksKeepTitle: asNonNegativeInt(obj.tasksKeepTitle),
    taskIds,
    tasksOpenable: asNonNegativeInt(obj.tasksOpenable),
  };
}

/**
 * Refreshes transcript and detail caches after a draft line correction and drops any cached
 * `redact-candidates` entry without triggering an unrequested audited background refetch.
 */
export async function invalidateMeetingQueriesAfterTranscriptCorrect(
  qc: Pick<QueryClient, 'invalidateQueries' | 'removeQueries'>,
  scope: { serverUrl: string; orgSlug: string; userId: string | null; meetingId: string },
): Promise<void> {
  const userKey = scope.userId ?? '';
  qc.removeQueries({
    queryKey: ['meetings', 'redact-candidates', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  await Promise.all([
    qc.invalidateQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'speaker-suggestions', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript-search', scope.serverUrl, scope.orgSlug, userKey],
    }),
  ]);
}

/**
 * Invalidates every React Query cache affected by irreversible draft PII redaction and removes
 * cached `redact-candidates` (containing raw matched PII) without firing an audited background refetch.
 * When `removeCachedMeetingData` is true (for example if the device flipped offline right as redaction
 * completed), also removes cached readable meeting queries so pre-redaction PII cannot stay rendered offline.
 */
export async function invalidateMeetingQueriesAfterRedaction(
  qc: Pick<QueryClient, 'invalidateQueries' | 'removeQueries'>,
  scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    removeCachedMeetingData?: boolean;
  },
): Promise<void> {
  const userKey = scope.userId ?? '';
  qc.removeQueries({
    queryKey: ['meetings', 'redact-candidates', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'chat-recap-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'followup-draft', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
  });
  qc.removeQueries({
    queryKey: ['meetings', 'followup-note-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'followup-replies', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'followup-reply-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'next-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'brief-facts', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'brief-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'tracker-hits', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'notes-enhance-preview', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
  });
  qc.removeQueries({
    // Same normalized key CatchUpCard reads with (#11357).
    queryKey: [
      'meetings',
      'catch-up',
      scope.serverUrl,
      scope.orgSlug,
      userKey.trim().toLowerCase(),
      scope.meetingId.trim().toLowerCase(),
    ],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'translations', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'translation-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
  });
  qc.removeQueries({
    queryKey: ['meetings', 'minutes-versions', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'overdue-items', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  qc.removeQueries({
    queryKey: ['meetings', 'speaking-style', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  if (scope.removeCachedMeetingData) {
    qc.removeQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'transcript', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'chapters', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'notes', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'labels', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'highlights', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'speaker-suggestions', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    });
    qc.removeQueries({
      queryKey: ['meetings', 'transcript-search', scope.serverUrl, scope.orgSlug],
    });
    qc.removeQueries({
      queryKey: ['meetings', 'list', scope.serverUrl, scope.orgSlug],
    });
    qc.removeQueries({
      queryKey: ['meetings', 'open-actions', scope.serverUrl, scope.orgSlug],
    });
    return;
  }
  await Promise.all([
    qc.invalidateQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'summary-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'chapters', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'chapters-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'notes', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'labels', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'speaker-suggestions', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'ask-status', scope.serverUrl, scope.orgSlug, userKey],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'open-actions', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'list', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'search', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript-search', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'prep', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'decisions', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'digest', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'context-history', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'brief-facts', scope.serverUrl, scope.orgSlug],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'highlights', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
  ]);
}

/** Shows the Weekly Digest sub-tab view only when selected and tenant access is not blocked. */
export function canShowDigestSubTabView(input: {
  subTab: MeetingsListSubTab;
  isBlocked: boolean;
}): boolean {
  return input.subTab === 'digest' && !input.isBlocked;
}

/** Weekly Digest requires non-viewer org role (kernel `ROLES` excludes viewer). */
export function canViewWeeklyDigest(options: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(options.role !== 'viewer' && !options.accessRevoked);
}

/** Validates a Weekly Digest window size, defaulting safely to 7 days. */
export function normalizeDigestDays(raw: unknown): DigestDays {
  if (raw === 7 || raw === 14 || raw === 30) return raw;
  return 7;
}

const VN_UTC_OFFSET_MS = 7 * 3_600_000;
const DIGEST_LINE_TEXT_MAX = 300;
const DIGEST_MEETING_TITLE_MAX = 120;
const DIGEST_OWNER_MAX = 100;
const DIGEST_STATUS_TEXT: Readonly<Record<string, string>> = Object.freeze({
  todo: 'to do',
  in_progress: 'in progress',
  waiting: 'waiting',
  in_review: 'in review',
});

/**
 * Converts an ISO timestamp to the Vietnam calendar day (`YYYY-MM-DD`, Asia/Ho_Chi_Minh UTC+7),
 * matching `packages/kernel-contract` `vnDateOf` deterministically across Node and Hermes.
 */
export function vnDateOfInstant(iso: unknown): string {
  if (typeof iso !== 'string') return '';
  const trimmed = iso.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + VN_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

function flattenDigestText(value: unknown, maxCodePoints: number): string {
  if (typeof value !== 'string') return '';
  const collapsed = collapseControlsAndWhitespace(value);
  return Array.from(collapsed).slice(0, maxCodePoints).join('');
}

/**
 * Resolves the displayed owner for a Weekly Digest open item, mirroring `briefItemOwner` in
 * `packages/kernel-contract` so numbered fact keys match server `factsKey` byte-for-byte.
 */
export function digestItemOwner(item: {
  who: string;
  whoUserId: string | null;
  assigneeSeat: string | null;
  whoMoved?: boolean | undefined;
}): string {
  if (item.whoMoved === true) return '';
  if (item.whoUserId === null && item.assigneeSeat !== null) {
    return typeof item.assigneeSeat === 'string' ? item.assigneeSeat : '';
  }
  return typeof item.who === 'string' ? item.who : '';
}

/** Resolves the effective due date (`YYYY-MM-DD`) of a Weekly Digest open item (`briefItemDue` parity). */
export function digestItemDueDate(item: {
  due: string | null;
  whenDate: string | null;
}): string | null {
  if (typeof item.due === 'string' && item.due.trim() !== '') {
    const vn = vnDateOfInstant(item.due);
    if (vn !== '') return vn;
  }
  return typeof item.whenDate === 'string' && item.whenDate.trim() !== '' ? item.whenDate.trim() : null;
}

/**
 * Two-lane FNV-1a 16-hex digest key matching `factsKeyOf` in `packages/kernel-contract/src/meeting-brief.ts`.
 * Pure, deterministic, zero clock/crypto.
 */
export function digestFactsKeyOf(texts: readonly string[]): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < texts.length; i += 1) {
    const text = `${i + 1}\u0000${texts[i] ?? ''}\u0001`;
    for (let j = 0; j < text.length; j += 1) {
      const code = text.charCodeAt(j);
      a = Math.imul(a ^ code, 0x01000193) >>> 0;
      b = Math.imul(b ^ ((code << 1) | 1), 0x85ebca6b) >>> 0;
      b = (b ^ (b >>> 13)) >>> 0;
    }
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

export interface DigestNumberedLine {
  n: number;
  kind: 'decision' | 'item';
  text: string;
  meeting: string;
  date: string;
  meetingId: string;
  item?: DigestMeeting['items'][number];
  rawDecision?: string;
}

/**
 * Builds the numbered fact lines of a Weekly Digest in the exact server order (`digestLines` parity):
 * meeting by meeting (newest first), published decisions then open action items, capped at `DIGEST_LINES_MAX`.
 */
export function buildDigestNumberedLines(
  facts: DigestFacts | null | undefined,
): DigestNumberedLine[] {
  if (!facts || !Array.isArray(facts.meetings)) return [];
  const raw: Array<Omit<DigestNumberedLine, 'n'>> = [];
  for (const meeting of facts.meetings) {
    const where = {
      meeting: flattenDigestText(meeting.title, DIGEST_MEETING_TITLE_MAX),
      date: vnDateOfInstant(meeting.startedAt),
      meetingId: meeting.meetingId,
    };
    for (const decision of meeting.decisions) {
      raw.push({
        kind: 'decision',
        text: flattenDigestText(decision, DIGEST_LINE_TEXT_MAX),
        rawDecision: typeof decision === 'string' ? decision.trim() : '',
        ...where,
      });
    }
    for (const item of meeting.items) {
      const owner = flattenDigestText(digestItemOwner(item), DIGEST_OWNER_MAX);
      const due = digestItemDueDate(item);
      const parts = [
        item.assigned ? 'accepted as a task' : 'not given to anyone yet',
        ...(owner !== '' ? [`owner: ${owner}`] : []),
        ...(due !== null ? [`due: ${due}`] : []),
        ...(item.taskStatus !== null
          ? [`status: ${DIGEST_STATUS_TEXT[item.taskStatus] ?? item.taskStatus}`]
          : []),
      ];
      raw.push({
        kind: 'item',
        text: `${flattenDigestText(item.title, DIGEST_LINE_TEXT_MAX)} (${parts.join('; ')})`,
        item,
        ...where,
      });
    }
  }
  return raw.slice(0, DIGEST_LINES_MAX).map((line, index) => ({ ...line, n: index + 1 }));
}

/** Computes the exact `factsKey` for a loaded `DigestFacts` snapshot, matching server `runMeetingDigest`. */
export function digestPageFactsKey(facts: DigestFacts | null | undefined): string {
  const lines = buildDigestNumberedLines(facts);
  return digestFactsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
}

/**
 * True when a generated Vy recap no longer matches the currently displayed numbered facts
 * (line count or `factsKey` drifted after refresh or concurrent updates).
 */
export function isDigestRecapStale(
  answer: DigestAnswer | null | undefined,
  facts: DigestFacts | null | undefined,
): boolean {
  if (!answer || answer.state !== 'written' || !facts) return false;
  const lines = buildDigestNumberedLines(facts);
  if (answer.lines !== lines.length) return true;
  if (typeof answer.factsKey === 'string') {
    return answer.factsKey !== digestPageFactsKey(facts);
  }
  return false;
}

/**
 * Strict gate for including Vy recap sentences in 1-tap share text: ONLY true when
 * `answer.state === 'written'`, has at least one sentence, matches the current numbered line count,
 * and carries a non-empty `factsKey` strictly equal to the current `digestPageFactsKey(facts)`.
 */
export function canIncludeDigestRecapInShare(
  answer: DigestAnswer | null | undefined,
  facts: DigestFacts | null | undefined,
): answer is DigestAnswer {
  if (!answer || !facts || facts.empty) return false;
  if (answer.state !== 'written' || answer.sentences.length === 0) return false;
  const lines = buildDigestNumberedLines(facts);
  if (lines.length === 0 || answer.lines !== lines.length) return false;
  if (typeof answer.factsKey !== 'string' || answer.factsKey.trim() === '') return false;
  return answer.factsKey === digestPageFactsKey(facts);
}

export interface DigestVyAvailability {
  showSection: boolean;
  canSubmit: boolean;
  blockedReason: AskVyBlockedReason | null;
}

/**
 * Resolves whether the optional Vy Weekly Digest recap controls should render and be clickable.
 * When AI is off (`aiEnabled === false` or `status.reason === 'off'`), hides the Vy section cleanly
 * so deterministic numbered facts stand alone without clutter.
 */
export function resolveDigestVyAvailability(options: {
  aiEnabled: boolean;
  isReadOnly: boolean;
  status: DigestStatus | null | undefined;
}): DigestVyAvailability {
  if (!options.aiEnabled) {
    return { showSection: false, canSubmit: false, blockedReason: 'off' };
  }
  if (options.isReadOnly) {
    return { showSection: true, canSubmit: false, blockedReason: 'offline' };
  }
  if (!options.status) {
    return { showSection: true, canSubmit: false, blockedReason: null };
  }
  if (!options.status.enabled) {
    const reason = options.status.reason ?? 'off';
    if (reason === 'off') {
      return { showSection: false, canSubmit: false, blockedReason: 'off' };
    }
    return { showSection: true, canSubmit: false, blockedReason: reason };
  }
  return { showSection: true, canSubmit: true, blockedReason: null };
}

export type DigestBlockedReasonKey =
  | 'meetings.digest.status.off'
  | 'meetings.digest.status.forbidden'
  | 'meetings.digest.status.paused'
  | 'meetings.digest.status.budget'
  | 'meetings.digest.status.offline';

export function mapDigestBlockedReasonKey(reason: AskVyBlockedReason): DigestBlockedReasonKey {
  switch (reason) {
    case 'offline':
      return 'meetings.digest.status.offline';
    case 'forbidden':
      return 'meetings.digest.status.forbidden';
    case 'paused':
      return 'meetings.digest.status.paused';
    case 'budget':
      return 'meetings.digest.status.budget';
    case 'off':
      return 'meetings.digest.status.off';
  }
}

export type DigestErrorCodeKey =
  | 'meetings.digest.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.digest.codes.AI_STOPPED'
  | 'meetings.digest.codes.DIGEST_TIMEOUT'
  | 'meetings.digest.codes.DIGEST_FAILED'
  | 'meetings.digest.codes.DIGEST_UNPARSABLE'
  | 'meetings.digest.codes.DIGEST_TOO_LONG'
  | 'meetings.digest.codes.DIGEST_NOTHING'
  | 'meetings.digest.codes.DIGEST_BUSY'
  | 'meetings.digest.codes.default';

export function mapDigestErrorCodeKey(code: string | null | undefined): DigestErrorCodeKey {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.digest.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.digest.codes.AI_STOPPED';
    case 'DIGEST_TIMEOUT':
      return 'meetings.digest.codes.DIGEST_TIMEOUT';
    case 'DIGEST_FAILED':
      return 'meetings.digest.codes.DIGEST_FAILED';
    case 'DIGEST_UNPARSABLE':
      return 'meetings.digest.codes.DIGEST_UNPARSABLE';
    case 'DIGEST_TOO_LONG':
      return 'meetings.digest.codes.DIGEST_TOO_LONG';
    case 'DIGEST_NOTHING':
      return 'meetings.digest.codes.DIGEST_NOTHING';
    case 'DIGEST_BUSY':
      return 'meetings.digest.codes.DIGEST_BUSY';
    default:
      return 'meetings.digest.codes.default';
  }
}

export type OpenFocusWhyKey =
  | 'meetings.openActions.focus.why.off'
  | 'meetings.openActions.focus.why.forbidden'
  | 'meetings.openActions.focus.why.paused'
  | 'meetings.openActions.focus.why.budget'
  | 'meetings.openActions.focus.why.busy'
  | 'meetings.openActions.focus.why.failed'
  | 'meetings.openActions.focus.why.unusable';

export function mapOpenFocusWhyKey(why: OpenFocusWhy): OpenFocusWhyKey {
  return `meetings.openActions.focus.why.${why}`;
}

/**
 * Formats visible Weekly Digest facts into plain text for 1-tap Zalo/team chat share.
 * Includes Vy's recap sentences STRICTLY when freshly generated for the current `factsKey` and non-stale.
 */
export function formatWeeklyDigestForShare(input: {
  facts: DigestFacts | null | undefined;
  recap?: DigestAnswer | null;
  locale: Locale;
}): string | null {
  const facts = input.facts;
  if (!facts || facts.empty) return null;
  const numbered = buildDigestNumberedLines(facts);
  if (numbered.length === 0) return null;

  const isVi = input.locale === 'vi';
  const out: string[] = [];
  out.push(
    isVi
      ? `Tóm tắt cuộc họp (${facts.days} ngày gần đây)`
      : `Meeting digest (last ${facts.days} days)`,
  );

  if (canIncludeDigestRecapInShare(input.recap, facts)) {
    out.push('');
    out.push(isVi ? 'Vy tóm tắt (AI, bản nháp):' : 'Vy recap (AI, draft):');
    for (const sentence of input.recap.sentences) {
      const text = flattenDigestText(sentence.text, 400);
      if (!text) continue;
      const cites = sentence.facts.join(', ');
      out.push(isVi ? `- ${text} [Căn cứ: ${cites}]` : `- ${text} [Based on: ${cites}]`);
    }
  }

  const byMeeting = new Map<
    string,
    { title: string; date: string; lines: DigestNumberedLine[] }
  >();
  for (const line of numbered) {
    const existing = byMeeting.get(line.meetingId);
    if (existing) {
      existing.lines.push(line);
    } else {
      byMeeting.set(line.meetingId, {
        title: line.meeting,
        date: line.date,
        lines: [line],
      });
    }
  }

  const decisionTag = isVi ? 'Đã chốt' : 'Decided';
  const openTag = isVi ? 'Việc mở' : 'Open';
  const unassignedTag = isVi ? 'Chưa giao' : 'Unassigned';

  for (const group of byMeeting.values()) {
    const formattedDate = group.date ? formatDateShort(group.date, input.locale) : '';
    out.push('');
    out.push(formattedDate ? `${group.title} (${formattedDate})` : group.title);
    for (const line of group.lines) {
      if (line.kind === 'decision') {
        const text = flattenDigestText(line.rawDecision ?? line.text, DIGEST_LINE_TEXT_MAX);
        if (text) {
          out.push(`[${line.n}] [${decisionTag}] ${text}`);
        }
      } else if (line.item) {
        const title = flattenDigestText(line.item.title, DIGEST_LINE_TEXT_MAX);
        const ownerRaw = digestItemOwner(line.item);
        const owner = cleanShareOwner(ownerRaw);
        const due = digestItemDueDate(line.item);
        const dueLabel = due ? formatDateShort(due, input.locale) : '';
        const metaParts: string[] = [];
        if (owner) {
          metaParts.push(owner);
        } else if (!line.item.assigned) {
          metaParts.push(unassignedTag);
        }
        if (dueLabel) {
          metaParts.push(isVi ? `Hạn: ${dueLabel}` : `Due: ${dueLabel}`);
        }
        const suffix = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
        out.push(`[${line.n}] [${openTag}] ${title}${suffix}`);
      }
    }
  }

  return out.join('\n').trim() || null;
}

// --- Slice 3r: Recurring Series Follow-Through & Draft Bulk Exact-Word Replace with Vy Look-Alikes (#9709, Refs #4889) ---

export const SERIES_PICKER_LIST_LIMIT = 100;
export const TRANSCRIPT_WORD_MAX = 80;
export const TRANSCRIPT_REPLACE_MAX = 500;
export const TRANSCRIPT_LOOKALIKES_MAX = 5;
export const WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX = 60_000;

const SERIES_TASK_STATUS_SET: ReadonlySet<string> = new Set([
  'todo',
  'in_progress',
  'waiting',
  'in_review',
]);

const LOOKALIKE_STATUS_REASON_SET: ReadonlySet<string> = new Set([
  'off',
  'not_recorder',
  'not_draft',
  'transcribing',
  'forbidden',
  'paused',
  'budget',
  'too_long',
]);

const REDACTION_BRACKET_LOOKALIKE_CODEPOINTS: ReadonlySet<number> = new Set([
  0xff3b, 0x3010, 0x3014, 0x3016, 0x3018, 0x301a, 0x2045, 0x27e6, 0x27ec, 0x2772, 0x2e22, 0x2e24,
  0x298b, 0x298d, 0x298f, 0xfe47, 0xfe5d, 0xff62, 0x300c, 0xff3d, 0x3011, 0x3015, 0x3017, 0x3019,
  0x301b, 0x2046, 0x27e7, 0x27ed, 0x2773, 0x2e23, 0x2e25, 0x298c, 0x298e, 0x2990, 0xfe48, 0xfe5e,
  0xff63, 0x300d,
]);

function hasDisallowedTranscriptWordCharInForm(form: string): boolean {
  for (let i = 0; i < form.length; i += 1) {
    const code = form.charCodeAt(i);
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= form.length) return true;
      const next = form.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
    if (
      isControlCodePoint(cp) ||
      isFormatCodePoint(cp) ||
      isPrivateUseCodePoint(cp) ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      cp === 0x115f ||
      cp === 0x1160 ||
      cp === 0x3164 ||
      cp === 0xffa0 ||
      cp === 0x2800 ||
      cp === 0x3c ||
      cp === 0x3e ||
      cp === 0x5b ||
      cp === 0x5d ||
      cp === 0x034f ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      REDACTION_BRACKET_LOOKALIKE_CODEPOINTS.has(cp)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Mirrors kernel contract `hasDisallowedTranscriptWordChars` so invalid bracket/control
 * characters are rejected before calling `wordMatches`, `replaceWord`, or `wordLookalikes`.
 */
export function hasDisallowedTranscriptWordChars(word: string): boolean {
  return (
    hasDisallowedTranscriptWordCharInForm(word) ||
    hasDisallowedTranscriptWordCharInForm(word.normalize('NFKC'))
  );
}

/**
 * Readers (non-viewers) may view carried-over series items; kernel RLS hides unread prior meetings.
 */
export function canViewMeetingSeries(input: { role: OrgRole }): boolean {
  return input.role !== 'viewer';
}

/**
 * Only the meeting's recorder (non-viewer, online, non-revoked) may link, switch, or unlink a series.
 */
export function canManageMeetingSeries(input: {
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.isRecorder === true &&
    input.isReadOnly !== true &&
    input.accessRevoked !== true
  );
}

/**
 * Builds and validates a `meetings.series.set` payload against contract and self-link rules.
 */
export function buildSeriesSetPayload(input: {
  meetingId: string;
  previousMeetingId: string | null;
}):
  | { ok: true; payload: MeetingSeriesSetInput }
  | { ok: false; reason: 'invalid-input' | 'series-self' } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.previousMeetingId === null) {
    return {
      ok: true,
      payload: { meetingId: input.meetingId, previousMeetingId: null },
    };
  }
  if (!isValidUuid(input.previousMeetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.previousMeetingId.toLowerCase() === input.meetingId.toLowerCase()) {
    return { ok: false, reason: 'series-self' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      previousMeetingId: input.previousMeetingId,
    },
  };
}

function effectiveMeetingTimeMs(startedAt: string | null | undefined, createdAt?: string | null): number | null {
  const raw =
    typeof startedAt === 'string' && startedAt.trim().length > 0
      ? startedAt.trim()
      : typeof createdAt === 'string' && createdAt.trim().length > 0
        ? createdAt.trim()
        : '';
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Filters `meetings.list({ limit: 100 })` client-side to meetings eligible as `previousMeetingId`
 * for `meetings.series.set`: excluding self, recorded by the same recorder, strictly earlier in
 * effective time (`startedAt ?? createdAt`), optionally matched by Vietnamese-folded title search,
 * and sorted newest-first.
 */
export function filterEligibleSeriesPreviousMeetings(input: {
  meetings: readonly MeetingListItem[];
  currentMeetingId: string;
  currentStartedAt: string | null | undefined;
  currentCreatedAt?: string | null | undefined;
  recorderUserId: string | null | undefined;
  searchQuery?: string;
}): MeetingListItem[] {
  const recorder =
    typeof input.recorderUserId === 'string' ? input.recorderUserId.trim().toLowerCase() : '';
  if (!recorder) return [];

  const currentId = input.currentMeetingId.trim().toLowerCase();
  const currentTime = effectiveMeetingTimeMs(input.currentStartedAt, input.currentCreatedAt);
  const queryFolded =
    typeof input.searchQuery === 'string' && input.searchQuery.trim().length > 0
      ? foldSearchWord(input.searchQuery.trim())
      : '';

  const eligible: Array<{ item: MeetingListItem; timeMs: number }> = [];
  const seen = new Set<string>();

  for (const item of input.meetings) {
    if (!item || typeof item.id !== 'string') continue;
    const itemId = item.id.toLowerCase();
    if (itemId === currentId || seen.has(itemId)) continue;
    if (typeof item.recorderUserId !== 'string' || item.recorderUserId.toLowerCase() !== recorder) {
      continue;
    }
    const itemTime = effectiveMeetingTimeMs(item.startedAt, item.createdAt);
    if (itemTime === null) continue;
    if (currentTime !== null && itemTime >= currentTime) continue;
    if (queryFolded.length > 0 && !foldSearchWord(item.title ?? '').includes(queryFolded)) {
      continue;
    }
    seen.add(itemId);
    eligible.push({ item, timeMs: itemTime });
  }

  eligible.sort((a, b) => {
    if (b.timeMs !== a.timeMs) return b.timeMs - a.timeMs;
    return b.item.id.localeCompare(a.item.id);
  });

  return eligible.map((entry) => entry.item);
}

/**
 * Formats the display due date for a carried-over series open item: prefers the linked task's
 * live `due`, falls back to spoken `whenDate`, then plain `when` text.
 */
export function formatSeriesOpenItemDueLabel(
  item: Pick<SeriesOpenItem, 'due' | 'whenDate' | 'when'>,
  locale: Locale,
): string {
  if (typeof item.due === 'string' && item.due.trim().length > 0) {
    return formatDateShort(item.due, locale);
  }
  if (typeof item.whenDate === 'string' && item.whenDate.trim().length > 0) {
    return formatDateShort(item.whenDate, locale);
  }
  return typeof item.when === 'string' ? item.when.trim() : '';
}

/**
 * Sanitizes an untrusted `meetings.series.openItems` response, clamping items to `SERIES_ITEMS_MAX`.
 */
export function sanitizeSeriesOpenItemsResponse(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingSeriesOpenItems {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && obj.meetingId.length > 0 ? obj.meetingId : fallbackMeetingId;
  const inSeries = obj.inSeries === true;

  let previous: MeetingSeriesOpenItems['previous'] = null;
  if (obj.previous && typeof obj.previous === 'object') {
    const p = obj.previous as Record<string, unknown>;
    if (
      typeof p.meetingId === 'string' &&
      isValidUuid(p.meetingId) &&
      typeof p.title === 'string' &&
      typeof p.startedAt === 'string'
    ) {
      previous = {
        meetingId: p.meetingId,
        title: p.title,
        startedAt: p.startedAt,
      };
    }
  }

  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: SeriesOpenItem[] = [];
  for (const entry of rawItems) {
    if (items.length >= SERIES_ITEMS_MAX) break;
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || !isValidUuid(item.id)) continue;
    if (typeof item.title !== 'string') continue;
    const taskStatus =
      typeof item.taskStatus === 'string' && SERIES_TASK_STATUS_SET.has(item.taskStatus)
        ? (item.taskStatus as SeriesOpenItem['taskStatus'])
        : null;
    items.push({
      id: item.id,
      title: item.title,
      who: typeof item.who === 'string' ? item.who : '',
      whoUserId: typeof item.whoUserId === 'string' && isValidUuid(item.whoUserId) ? item.whoUserId : null,
      assigneeSeat: typeof item.assigneeSeat === 'string' ? item.assigneeSeat : null,
      ...(item.whoMoved === true ? { whoMoved: true } : {}),
      when: typeof item.when === 'string' ? item.when : '',
      whenDate: typeof item.whenDate === 'string' ? item.whenDate : null,
      assigned: item.assigned === true,
      taskStatus,
      due: typeof item.due === 'string' ? item.due : null,
      ...(item.taskHidden === true ? { taskHidden: true } : {}),
    });
  }

  return {
    meetingId,
    inSeries,
    previous,
    items,
    ...(obj.cut === true ? { cut: true } : {}),
  };
}

/**
 * Invalidates React Query caches affected when a meeting joins, switches, or leaves a recurring series.
 */
export async function invalidateMeetingQueriesAfterSeriesSet(
  qc: Pick<QueryClient, 'invalidateQueries'>,
  scope: { serverUrl: string; orgSlug: string; userId: string | null; meetingId: string },
): Promise<void> {
  const userKey = scope.userId ?? '';
  await Promise.all([
    qc.invalidateQueries({
      queryKey: ['meetings', 'series-open-items', scope.serverUrl, scope.orgSlug, userKey],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'brief-facts', scope.serverUrl, scope.orgSlug, userKey],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'prep', scope.serverUrl, scope.orgSlug, userKey],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'decisions', scope.serverUrl, scope.orgSlug, userKey],
    }),
  ]);
}

/**
 * Strictly gates draft bulk exact-word replace and optional Vy look-alikes:
 * recorder-only, non-viewer, online, non-revoked, draft transcript stage, and at least one draft line.
 */
export function canBulkReplaceDraftTranscript(input: {
  role: OrgRole;
  isRecorder: boolean;
  transcriptStage?: string | null;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
  hasDraftSegments?: boolean;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.isRecorder === true &&
    input.isReadOnly !== true &&
    input.accessRevoked !== true &&
    input.transcriptStage === 'draft' &&
    input.hasDraftSegments !== false
  );
}

export type WordReplaceValidationError =
  | 'from-empty'
  | 'to-empty'
  | 'word-too-long'
  | 'word-invalid'
  | 'unchanged'
  | 'no-selection'
  | 'invalid-meeting';

function validateWordTerm(
  raw: string,
  emptyReason: 'from-empty' | 'to-empty',
): { ok: true; value: string } | { ok: false; reason: WordReplaceValidationError } {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, reason: emptyReason };
  }
  if (trimmed.length > TRANSCRIPT_WORD_MAX) {
    return { ok: false, reason: 'word-too-long' };
  }
  if (hasDisallowedTranscriptWordChars(trimmed)) {
    return { ok: false, reason: 'word-invalid' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates and builds the `meetings.transcript.wordMatches` input payload.
 */
export function buildTranscriptWordMatchesInput(input: {
  meetingId: string;
  rawFrom: string;
}):
  | { ok: true; payload: MeetingTranscriptWordMatchesInput }
  | { ok: false; reason: WordReplaceValidationError } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  const from = validateWordTerm(input.rawFrom, 'from-empty');
  if (!from.ok) return from;
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      from: from.value,
    },
  };
}

/**
 * Validates and builds the `meetings.transcript.replaceWord` payload, binding every selected line
 * to the exact `version` inspected by the recorder and bounding selections to `TRANSCRIPT_REPLACE_MAX`.
 */
export function buildTranscriptReplaceWordPayload(input: {
  meetingId: string;
  rawFrom: string;
  rawTo: string;
  matches: readonly MeetingTranscriptWordMatch[];
  selectedVersions: ReadonlyMap<string, string>;
  idempotencyKey?: string;
}):
  | { ok: true; payload: MeetingTranscriptReplaceWordInput; totalOccurrences: number }
  | { ok: false; reason: WordReplaceValidationError } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  const from = validateWordTerm(input.rawFrom, 'from-empty');
  if (!from.ok) return from;
  const to = validateWordTerm(input.rawTo, 'to-empty');
  if (!to.ok) return to;
  if (from.value.normalize('NFC') === to.value.normalize('NFC')) {
    return { ok: false, reason: 'unchanged' };
  }

  const segments: Array<{ segmentId: string; version: string }> = [];
  const seen = new Set<string>();
  let totalOccurrences = 0;

  for (const match of input.matches) {
    if (segments.length >= TRANSCRIPT_REPLACE_MAX) break;
    if (!isValidUuid(match.segmentId) || seen.has(match.segmentId)) continue;
    const selectedVersion = input.selectedVersions.get(match.segmentId);
    if (selectedVersion === undefined || selectedVersion !== match.version) continue;
    if (match.version.length === 0 || match.version.length > 40) continue;
    seen.add(match.segmentId);
    segments.push({ segmentId: match.segmentId, version: match.version });
    totalOccurrences += match.occurrences;
  }

  if (segments.length === 0) {
    return { ok: false, reason: 'no-selection' };
  }

  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      from: from.value,
      to: to.value,
      segments,
      ...(typeof input.idempotencyKey === 'string' && isValidUuid(input.idempotencyKey)
        ? { idempotencyKey: input.idempotencyKey }
        : {}),
    },
    totalOccurrences,
  };
}

/**
 * Validates and builds the `meetings.transcript.wordLookalikes` input payload.
 */
export function buildTranscriptWordLookalikesInput(input: {
  meetingId: string;
  rawFrom: string;
  rawTo: string;
}):
  | { ok: true; payload: MeetingTranscriptWordLookalikesInput }
  | { ok: false; reason: WordReplaceValidationError } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-meeting' };
  }
  const from = validateWordTerm(input.rawFrom, 'from-empty');
  if (!from.ok) return from;
  const to = validateWordTerm(input.rawTo, 'to-empty');
  if (!to.ok) return to;
  if (from.value.normalize('NFC') === to.value.normalize('NFC')) {
    return { ok: false, reason: 'unchanged' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      from: from.value,
      to: to.value,
    },
  };
}

/**
 * Keeps only selected draft lines whose version still equals the latest previewed version,
 * unticking any line that drifted or disappeared since the recorder inspected it.
 */
export function selectedMatchesAtSameVersion(
  selected: ReadonlyMap<string, string>,
  matches: readonly MeetingTranscriptWordMatch[],
): Map<string, string> {
  const byId = new Map(matches.map((m) => [m.segmentId, m.version]));
  const next = new Map<string, string>();
  for (const [segmentId, version] of selected) {
    if (byId.get(segmentId) === version) {
      next.set(segmentId, version);
    }
  }
  return next;
}

/**
 * Summarizes total and currently selected line/occurrence counts for exact-word preview rows.
 */
export function summarizeWordMatches(
  matches: readonly MeetingTranscriptWordMatch[],
  selectedVersions?: ReadonlyMap<string, string>,
): {
  totalLines: number;
  totalOccurrences: number;
  selectedLines: number;
  selectedOccurrences: number;
} {
  let totalOccurrences = 0;
  let selectedLines = 0;
  let selectedOccurrences = 0;
  for (const match of matches) {
    totalOccurrences += match.occurrences;
    if (selectedVersions && selectedVersions.get(match.segmentId) === match.version) {
      selectedLines += 1;
      selectedOccurrences += match.occurrences;
    }
  }
  return {
    totalLines: matches.length,
    totalOccurrences,
    selectedLines,
    selectedOccurrences,
  };
}

function sanitizeWordMatchList(raw: unknown): MeetingTranscriptWordMatch[] {
  const rawList = Array.isArray(raw) ? raw : [];
  const matches: MeetingTranscriptWordMatch[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (matches.length >= TRANSCRIPT_REPLACE_MAX) break;
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.segmentId !== 'string' || !isValidUuid(item.segmentId)) continue;
    if (seen.has(item.segmentId)) continue;
    if (typeof item.version !== 'string' || item.version.length === 0 || item.version.length > 40) {
      continue;
    }
    if (
      typeof item.occurrences !== 'number' ||
      !Number.isInteger(item.occurrences) ||
      item.occurrences < 1
    ) {
      continue;
    }
    seen.add(item.segmentId);
    matches.push({
      segmentId: item.segmentId,
      version: item.version,
      occurrences: item.occurrences,
    });
  }
  return matches;
}

export function sanitizeTranscriptWordMatches(raw: unknown): MeetingTranscriptWordMatches {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    matches: sanitizeWordMatchList(obj.matches),
    capped: obj.capped === true,
  };
}

export function sanitizeTranscriptWordLookalikesStatus(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingTranscriptWordLookalikesStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && obj.meetingId.length > 0 ? obj.meetingId : fallbackMeetingId;
  const available = obj.available === true;
  const reason =
    typeof obj.reason === 'string' && LOOKALIKE_STATUS_REASON_SET.has(obj.reason)
      ? (obj.reason as MeetingTranscriptWordLookalikesStatus['reason'])
      : null;

  let estimate: MeetingTranscriptWordLookalikesStatus['estimate'] = null;
  if (obj.estimate && typeof obj.estimate === 'object') {
    const est = obj.estimate as Record<string, unknown>;
    const inputTokens = asNonNegativeInt(est.inputTokens);
    const outputTokens = asNonNegativeInt(est.outputTokens);
    const cost =
      typeof est.cost === 'string' && /^\d+(?:\.\d+)?$/.test(est.cost) ? est.cost : null;
    estimate = { inputTokens, outputTokens, cost };
  }

  return { meetingId, available, reason, estimate };
}

export function sanitizeTranscriptWordLookalikesAnswer(
  raw: unknown,
): MeetingTranscriptWordLookalikesAnswer {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawState = obj.state;
  const state: MeetingTranscriptWordLookalikesAnswer['state'] =
    rawState === 'ready' || rawState === 'none' || rawState === 'failed' ? rawState : 'failed';
  const errorCode =
    typeof obj.errorCode === 'string' && obj.errorCode.trim().length > 0
      ? obj.errorCode.trim().slice(0, 64)
      : null;

  const rawSuggestions = Array.isArray(obj.suggestions) ? obj.suggestions : [];
  const suggestions: MeetingTranscriptWordLookalike[] = [];
  const seenTokens = new Set<string>();

  for (const entry of rawSuggestions) {
    if (suggestions.length >= TRANSCRIPT_LOOKALIKES_MAX) break;
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const token = typeof item.token === 'string' ? item.token.trim() : '';
    if (
      token.length === 0 ||
      token.length > TRANSCRIPT_WORD_MAX ||
      hasDisallowedTranscriptWordChars(token) ||
      seenTokens.has(token)
    ) {
      continue;
    }
    const matches = sanitizeWordMatchList(item.matches);
    if (matches.length === 0) continue;
    seenTokens.add(token);
    suggestions.push({
      token,
      matches,
      capped: item.capped === true,
    });
  }

  const normalizedState: MeetingTranscriptWordLookalikesAnswer['state'] =
    state === 'ready' && suggestions.length === 0 ? 'none' : state;

  return {
    state: normalizedState,
    errorCode,
    suggestions,
    dropped: asNonNegativeInt(obj.dropped),
  };
}

export function lookalikeErrorCodeMessageKey(
  code: string | null | undefined,
):
  | 'meetings.detail.wordReplace.error.lookalikesBusy'
  | 'meetings.detail.wordReplace.error.lookalikesTimeout'
  | 'meetings.detail.wordReplace.error.lookalikesTooLong'
  | 'meetings.detail.wordReplace.error.lookalikesFailed'
  | 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.vy.codes.AI_STOPPED' {
  switch (code) {
    case 'WORD_LOOKALIKES_BUSY':
      return 'meetings.detail.wordReplace.error.lookalikesBusy';
    case 'WORD_LOOKALIKES_TIMEOUT':
      return 'meetings.detail.wordReplace.error.lookalikesTimeout';
    case 'WORD_LOOKALIKES_TOO_LONG':
      return 'meetings.detail.wordReplace.error.lookalikesTooLong';
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.vy.codes.AI_STOPPED';
    default:
      return 'meetings.detail.wordReplace.error.lookalikesFailed';
  }
}

/**
 * Refreshes draft transcript and dependent React Query caches after `meetings.transcript.replaceWord`.
 * Drops `redact-candidates` without firing an audited refetch; when `removeCachedMeetingData` is true
 * (for example if the device flipped offline mid-replace), removes readable draft caches immediately
 * so stale pre-edit draft lines never stay rendered offline.
 */
export async function invalidateMeetingQueriesAfterWordReplace(
  qc: Pick<QueryClient, 'invalidateQueries' | 'removeQueries'>,
  scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    removeCachedMeetingData?: boolean;
  },
): Promise<void> {
  const userKey = scope.userId ?? '';
  qc.removeQueries({
    queryKey: ['meetings', 'redact-candidates', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    exact: true,
  });
  if (scope.removeCachedMeetingData) {
    qc.removeQueries({
      queryKey: ['meetings', 'transcript', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    });
    qc.removeQueries({
      queryKey: ['meetings', 'transcript-search', scope.serverUrl, scope.orgSlug],
    });
    return;
  }
  await Promise.all([
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'detail', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'summary-status', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'chapters', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
      exact: true,
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'speaker-suggestions', scope.serverUrl, scope.orgSlug, userKey, scope.meetingId],
    }),
    qc.invalidateQueries({
      queryKey: ['meetings', 'transcript-search', scope.serverUrl, scope.orgSlug, userKey],
    }),
  ]);
}

export { isLikelyNetworkError };

// ---------------------------------------------------------------------------
// Slice 3s (#9718): 1-Tap Zalo / Group Chat Recap & Deterministic AI-Off Share
// ---------------------------------------------------------------------------

/** Contract limits mirrored from kernel-contract (`meeting-chat-recap.ts`) and locked by `meetings-contract-sync.test.ts`. */
export const CHAT_RECAP_LINES_MAX = 6;
export const CHAT_RECAP_SHORT_LINES_MAX = 3;
export const CHAT_RECAP_LINE_MAX = 250;
export const CHAT_RECAP_DECISIONS_MAX = 40;
export const CHAT_RECAP_ITEMS_MAX = 60;

const CHAT_RECAP_TOTAL_MAX = 1000;
const CHAT_RECAP_SHORT_SUMMARY_MAX = 140;
const CHAT_RECAP_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const CHAT_RECAP_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const CHAT_RECAP_SINGLE_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const CHAT_RECAP_REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND);
const CHAT_RECAP_NOT_READY_REASONS: ReadonlySet<string> = new Set(['not_published', 'redacted', 'empty']);
const CHAT_RECAP_BLOCKED_REASONS: ReadonlySet<string> = new Set(['off', 'forbidden', 'paused', 'budget']);

export type MeetingChatRecapNotReadyReason =
  | 'not_published'
  | 'unreviewed_tainted'
  | 'redacted'
  | 'empty';

export interface DeterministicChatRecapInput {
  title: string;
  heldAtLabel?: string | null;
  results: MeetingResults | null | undefined;
  orgMembers?: readonly OrgMemberSummary[];
  locale: Locale;
  shorter?: boolean;
}

export interface DeterministicChatRecapResult {
  ready: boolean;
  notReadyReason: MeetingChatRecapNotReadyReason | null;
  text: string;
  lines: string[];
  totalBulletCount: number;
  shownBulletCount: number;
  omittedContactCount: number;
  omittedTaintedItemCount: number;
}

function collapseRecapLine(text: string): string {
  return replaceControlChars(stripFormatChars(text), ' ')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

function stripRecapUuids(text: string): string {
  return collapseRecapLine(text.replace(CHAT_RECAP_UUID_RE, ' '));
}

function truncateRecapLine(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`;
}

function hasRecapEmail(text: string): boolean {
  for (const token of text.split(/\s+/u)) {
    const parts = token.split('@');
    for (let i = 1; i < parts.length; i += 1) {
      const before = parts[i - 1] ?? '';
      const after = parts[i] ?? '';
      const dot = after.indexOf('.', 1);
      if (before.length > 0 && dot > 0 && dot < after.length - 1) return true;
    }
  }
  return false;
}

function isRecapDateOrYearRange(run: string): boolean {
  const ymd = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(run);
  if (ymd) {
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31;
  }
  const dmy = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/.exec(run);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31;
  }
  const years = /^((?:19|20)\d{2}) ?- ?((?:19|20)\d{2})$/.exec(run);
  if (years) {
    const first = Number(years[1]);
    const second = Number(years[2]);
    return second > first && second - first <= 10;
  }
  return false;
}

function isRecapCurrencyAmount(text: string, start: number, last: number): boolean {
  const run = text.slice(start, last + 1);
  if (run.startsWith('0') || (run.includes('.') && run.includes(' '))) return false;
  if (!/^(?:[1-9]\d*|[1-9]\d{0,2}(?:\.\d{3})+)$/.test(run)) return false;
  const before = text.slice(Math.max(0, start - 12), start).toLowerCase();
  if (before.includes('+') || /\b(?:tel|sđt|sdt|hotline|zalo|phone)\b/.test(before)) return false;
  const digits = run.replace(/\D/g, '');
  if (
    digits.startsWith('0') ||
    digits.startsWith('84') ||
    digits.startsWith('1900') ||
    digits.startsWith('1800')
  ) {
    return false;
  }
  const after = text.slice(last + 1, last + 10);
  const currencyMatch = /^ {0,2}(?:đồng|dong|vnđ|vnd|usd|eur|đ|₫|\$|€)/i.exec(after);
  let hasCurrency = false;
  if (currencyMatch) {
    const nextIndex = currencyMatch[0].length;
    if (nextIndex >= after.length) {
      hasCurrency = true;
    } else {
      const nextCp = after.codePointAt(nextIndex) ?? 0;
      hasCurrency = !isUnicodeLetterCodePoint(nextCp) && !isUnicodeNumberCodePoint(nextCp);
    }
  }
  if (digits.length > 12) return false;
  if (digits.length >= 9) return run.includes('.') && (digits.endsWith('000000') || hasCurrency);
  if (digits.length >= 7) return run.includes('.') && (hasCurrency || digits.endsWith('000'));
  return run.includes('.') || hasCurrency;
}

function hasRecapPhone(text: string): boolean {
  const normalized = stripFormatChars(text)
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[()[\]]/g, ' ');
  let start = -1;
  let last = -1;
  let digits = 0;
  for (let i = 0; i <= normalized.length; i += 1) {
    const c = i < normalized.length ? (normalized[i] ?? '') : '';
    const isDigit = c >= '0' && c <= '9';
    if (isDigit) {
      if (start < 0) start = i;
      last = i;
      digits += 1;
    } else if (!(c === ' ' || c === '\t' || c === '\n' || c === '.' || c === '-')) {
      if (
        start >= 0 &&
        last - start + 1 >= 9 &&
        digits >= 7 &&
        !isRecapDateOrYearRange(normalized.slice(start, last + 1)) &&
        !isRecapCurrencyAmount(normalized, start, last)
      ) {
        return true;
      }
      start = -1;
      last = -1;
      digits = 0;
    }
  }
  // Catch slash/comma/underscore-separated Vietnamese mobile/country-code phone chains (e.g. 0912/345/678, 0912,345,678, 84_912_345_678) while preserving dates.
  for (const match of normalized.matchAll(/\b(?:0\d{1,3}|84)(?:[ /,_.-]+\d{2,4}){2,4}\b/g)) {
    const run = match[0];
    if (isRecapDateOrYearRange(run)) continue;
    const digitCount = run.replace(/\D/g, '').length;
    if (digitCount >= 9 && digitCount <= 12) return true;
  }
  return false;
}

function looksLikeChatRecapContact(text: string): boolean {
  const lower = text.normalize('NFKC').toLowerCase();
  if (lower.includes('http://') || lower.includes('https://') || lower.includes('www.')) {
    return true;
  }
  if (hasRecapEmail(text)) return true;
  if (hasRecapPhone(text)) return true;
  return false;
}

function containsRedactionMark(text: string): boolean {
  return CHAT_RECAP_REDACTION_MARKS.some((mark) => text.includes(mark));
}

/**
 * Checks whether any published recap surface (summary, decisions, or published non-contact items)
 * contains a redaction mark (`REDACTION_MARK_BY_KIND`), matching backend `recapRedacted`.
 */
export function hasRedactedPublishedRecapText(results: MeetingResults | null | undefined): boolean {
  if (!results?.published) return false;
  if (containsRedactionMark(results.published.summary)) return true;
  for (const decision of results.published.decisions) {
    if (typeof decision === 'string' && containsRedactionMark(decision)) return true;
  }
  for (const item of results.items) {
    if (item.stage !== 'published') continue;
    if (item.flags.includes('contact_in_title')) continue;
    if (
      containsRedactionMark(item.title) ||
      containsRedactionMark(item.who) ||
      containsRedactionMark(item.when)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves a human-readable assignee name for a Zalo / group chat recap line without ever leaking
 * raw UUIDs, email addresses, phone numbers, or links.
 */
export function resolveChatRecapAssignee(
  item: Pick<MeetingActionItem, 'who' | 'whoUserId'>,
  orgMembers?: readonly OrgMemberSummary[],
): string | null {
  if (typeof item.whoUserId === 'string' && isValidUuid(item.whoUserId) && orgMembers) {
    const targetId = item.whoUserId.toLowerCase();
    const member = orgMembers.find(
      (m) => typeof m.userId === 'string' && m.userId.toLowerCase() === targetId,
    );
    const displayName = typeof member?.displayName === 'string' ? collapseRecapLine(member.displayName) : '';
    if (
      displayName.length > 0 &&
      !isValidUuid(displayName) &&
      !CHAT_RECAP_SINGLE_UUID_RE.test(displayName) &&
      !looksLikeChatRecapContact(displayName) &&
      !containsRedactionMark(displayName)
    ) {
      return displayName;
    }
  }

  const rawWho = typeof item.who === 'string' ? collapseRecapLine(item.who) : '';
  if (
    rawWho.length === 0 ||
    isValidUuid(rawWho) ||
    CHAT_RECAP_SINGLE_UUID_RE.test(rawWho) ||
    looksLikeChatRecapContact(rawWho) ||
    containsRedactionMark(rawWho)
  ) {
    return null;
  }
  return rawWho;
}

/**
 * Builds a deterministic, AI-off Zalo / group chat plain-text recap strictly from already-loaded
 * published meeting results:
 * - Never reads drafts, transcripts, notes, or unreviewed AI-tainted content.
 * - Blocks redacted minutes (`REDACTION_MARK_BY_KIND`).
 * - Resolves assignee names from `orgMembers` without leaking raw UUIDs or contact details.
 * - Keeps bullet lists compact (`CHAT_RECAP_LINES_MAX` full, `CHAT_RECAP_SHORT_LINES_MAX` shorter).
 */
export function buildDeterministicChatRecap(
  input: DeterministicChatRecapInput,
): DeterministicChatRecapResult {
  const emptyResult = (
    notReadyReason: MeetingChatRecapNotReadyReason,
    omittedContactCount = 0,
    omittedTaintedItemCount = 0,
  ): DeterministicChatRecapResult => ({
    ready: false,
    notReadyReason,
    text: '',
    lines: [],
    totalBulletCount: 0,
    shownBulletCount: 0,
    omittedContactCount,
    omittedTaintedItemCount,
  });

  const results = input.results;
  if (!results || !results.published) {
    const hasUnreviewedDraft = Boolean(
      results?.isRecorder &&
        (results.draft?.tainted === true ||
          results.items.some((item) => item.stage === 'draft' && item.tainted === true)),
    );
    return emptyResult(hasUnreviewedDraft ? 'unreviewed_tainted' : 'not_published');
  }

  if (results.published.tainted === true) {
    return emptyResult('unreviewed_tainted');
  }

  if (hasRedactedPublishedRecapText(results)) {
    return emptyResult('redacted');
  }

  const shorter = input.shorter === true;
  let omittedContactCount = 0;
  let omittedTaintedItemCount = 0;

  const bullets: string[] = [];

  const rawDecisions = results.published.decisions.slice(0, CHAT_RECAP_DECISIONS_MAX);
  for (const decision of rawDecisions) {
    if (typeof decision !== 'string') continue;
    const cleaned = stripRecapUuids(decision);
    if (cleaned.length === 0) continue;
    if (looksLikeChatRecapContact(cleaned)) {
      omittedContactCount += 1;
      continue;
    }
    const line = truncateRecapLine(`• ${cleaned}`, CHAT_RECAP_LINE_MAX);
    if (!looksLikeChatRecapContact(line)) {
      bullets.push(line);
    } else {
      omittedContactCount += 1;
    }
  }

  const publishedOpenItems = results.items
    .filter((item) => item.stage === 'published' && item.status !== 'dismissed')
    .slice(0, CHAT_RECAP_ITEMS_MAX);

  for (const item of publishedOpenItems) {
    if (item.tainted === true) {
      omittedTaintedItemCount += 1;
      continue;
    }
    if (item.flags.includes('contact_in_title')) {
      omittedContactCount += 1;
      continue;
    }
    const cleanTitle = stripRecapUuids(item.title);
    if (cleanTitle.length === 0) continue;
    if (looksLikeChatRecapContact(cleanTitle)) {
      omittedContactCount += 1;
      continue;
    }

    const owner = resolveChatRecapAssignee(item, input.orgMembers);
    const rawDue = formatActionItemDue(item, input.locale);
    const cleanDue =
      rawDue && !CHAT_RECAP_SINGLE_UUID_RE.test(rawDue) && !looksLikeChatRecapContact(rawDue)
        ? collapseRecapLine(rawDue)
        : null;
    const meta = [owner, cleanDue].filter((part): part is string => Boolean(part && part.length > 0));
    const line = truncateRecapLine(
      meta.length > 0 ? `• ${cleanTitle} (${meta.join(', ')})` : `• ${cleanTitle}`,
      CHAT_RECAP_LINE_MAX,
    );
    if (!looksLikeChatRecapContact(line)) {
      bullets.push(line);
    } else {
      omittedContactCount += 1;
    }
  }

  const maxBullets = shorter ? CHAT_RECAP_SHORT_LINES_MAX : CHAT_RECAP_LINES_MAX;
  const shownBullets = bullets.slice(0, maxBullets);

  const rawSummary = stripRecapUuids(results.published.summary);
  let summaryLine: string | null = null;
  if (rawSummary.length > 0) {
    if (looksLikeChatRecapContact(rawSummary)) {
      omittedContactCount += 1;
    } else {
      const summaryLabel = input.locale === 'vi' ? 'Tóm tắt' : 'Summary';
      const maxSummary = shorter ? CHAT_RECAP_SHORT_SUMMARY_MAX : CHAT_RECAP_LINE_MAX;
      summaryLine = truncateRecapLine(`${summaryLabel}: ${rawSummary}`, maxSummary);
    }
  }

  if (summaryLine === null && shownBullets.length === 0) {
    return emptyResult(
      omittedTaintedItemCount > 0 && omittedContactCount === 0 ? 'unreviewed_tainted' : 'empty',
      omittedContactCount,
      omittedTaintedItemCount,
    );
  }

  const lines: string[] = [];
  const cleanMeetingTitle = stripRecapUuids(input.title);
  const cleanHeldAt = input.heldAtLabel ? stripRecapUuids(input.heldAtLabel) : '';
  if (
    cleanMeetingTitle.length > 0 &&
    !looksLikeChatRecapContact(cleanMeetingTitle) &&
    !containsRedactionMark(cleanMeetingTitle)
  ) {
    const header =
      cleanHeldAt.length > 0 && !looksLikeChatRecapContact(cleanHeldAt)
        ? `${cleanMeetingTitle} (${cleanHeldAt})`
        : cleanMeetingTitle;
    lines.push(truncateRecapLine(header, CHAT_RECAP_LINE_MAX));
  }

  if (summaryLine !== null) {
    lines.push(summaryLine);
  }
  lines.push(...shownBullets);

  return {
    ready: true,
    notReadyReason: null,
    text: lines.join('\n'),
    lines,
    totalBulletCount: bullets.length,
    shownBulletCount: shownBullets.length,
    omittedContactCount,
    omittedTaintedItemCount,
  };
}

/**
 * Determines whether the 1-tap Zalo / Group Chat Recap action is eligible on Meeting Detail
 * (published, untainted, unredacted content available; works 100% with AI off and offline).
 */
export function canOpenMeetingChatRecap(options: {
  isModuleDisabled: boolean;
  isNotFound: boolean;
  isAuthError: boolean;
  resultsRestricted: boolean;
  accessRevoked?: boolean;
  results: MeetingResults | null | undefined;
  title?: string;
  locale?: Locale;
  orgMembers?: readonly OrgMemberSummary[];
}): boolean {
  if (
    options.isModuleDisabled ||
    options.isNotFound ||
    options.isAuthError ||
    options.resultsRestricted ||
    options.accessRevoked
  ) {
    return false;
  }
  const built = buildDeterministicChatRecap({
    title: options.title ?? '',
    results: options.results,
    orgMembers: options.orgMembers,
    locale: options.locale ?? 'vi',
  });
  return built.ready;
}

/**
 * Determines whether the modal may lazily check `meetings.chatRecap.status` and offer optional Vy
 * rewrite (`meetings.chatRecap.write`). Strictly skipped when AI is off, offline, viewer, revoked,
 * unpublished, unreviewed/tainted, redacted, or when no published decisions/action items exist.
 */
export function canRequestVyChatRecap(options: {
  role: OrgRole;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked?: boolean;
  resultsRestricted: boolean;
  results: MeetingResults | null | undefined;
}): boolean {
  if (
    !options.aiEnabled ||
    options.isReadOnly ||
    options.accessRevoked ||
    options.resultsRestricted ||
    options.role === 'viewer'
  ) {
    return false;
  }
  const results = options.results;
  if (!results?.published || results.published.tainted === true) {
    return false;
  }
  if (hasRedactedPublishedRecapText(results)) {
    return false;
  }
  const hasEligibleDecision = results.published.decisions.some(
    (d) => typeof d === 'string' && collapseRecapLine(d).length > 0 && !looksLikeChatRecapContact(d),
  );
  const hasEligibleItem = results.items.some(
    (item) =>
      item.stage === 'published' &&
      !item.tainted &&
      !item.flags.includes('contact_in_title') &&
      collapseRecapLine(item.title).length > 0 &&
      !looksLikeChatRecapContact(item.title) &&
      !looksLikeChatRecapContact(item.who) &&
      !looksLikeChatRecapContact(item.when),
  );
  return hasEligibleDecision || hasEligibleItem;
}

/**
 * Validates and builds the `meetings.chatRecap.write` payload aligned with `zChatRecapInput`.
 */
export function buildChatRecapWriteInput(input: {
  meetingId: string;
  shorter?: boolean;
}): { ok: true; payload: MeetingChatRecapWriteInput } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      ...(input.shorter !== undefined ? { shorter: input.shorter === true } : {}),
    },
  };
}

function sanitizeChatRecapLines(raw: unknown, maxLines: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= maxLines) break;
    if (typeof entry !== 'string') continue;
    const cleaned = collapseRecapLine(entry);
    if (cleaned.length === 0) continue;
    out.push(truncateRecapLine(cleaned, CHAT_RECAP_LINE_MAX));
  }
  return out;
}

export function sanitizeChatRecapStatus(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingChatRecapStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const lines = sanitizeChatRecapLines(obj.lines, CHAT_RECAP_LINES_MAX);
  const shortLines = sanitizeChatRecapLines(obj.shortLines, CHAT_RECAP_SHORT_LINES_MAX);
  const rawNotReady =
    typeof obj.notReadyReason === 'string' && CHAT_RECAP_NOT_READY_REASONS.has(obj.notReadyReason)
      ? (obj.notReadyReason as MeetingChatRecapStatus['notReadyReason'])
      : null;
  const ready = obj.ready === true && lines.length > 0;
  const notReadyReason: MeetingChatRecapStatus['notReadyReason'] = ready
    ? null
    : (rawNotReady ?? (obj.ready === true ? 'empty' : null));
  const total = Math.min(CHAT_RECAP_TOTAL_MAX, asNonNegativeInt(obj.total));
  const available = ready && obj.available === true;
  const reason =
    typeof obj.reason === 'string' && CHAT_RECAP_BLOCKED_REASONS.has(obj.reason)
      ? (obj.reason as MeetingChatRecapStatus['reason'])
      : null;

  let estimate: MeetingChatRecapStatus['estimate'] = null;
  if (obj.estimate && typeof obj.estimate === 'object') {
    const est = obj.estimate as Record<string, unknown>;
    const inputTokens = asNonNegativeInt(est.inputTokens);
    const outputTokens = asNonNegativeInt(est.outputTokens);
    const cost =
      typeof est.cost === 'string' && /^\d+(?:\.\d+)?$/.test(est.cost) ? est.cost : null;
    estimate = { inputTokens, outputTokens, cost };
  }

  return {
    meetingId,
    ready,
    notReadyReason,
    lines,
    shortLines,
    total,
    available,
    reason,
    estimate,
  };
}

export function sanitizeChatRecapAnswer(raw: unknown): MeetingChatRecapAnswer {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const lines = sanitizeChatRecapLines(obj.lines, CHAT_RECAP_LINES_MAX);
  const rawState = obj.state;
  let state: MeetingChatRecapAnswer['state'] =
    rawState === 'written' || rawState === 'fallback' || rawState === 'none'
      ? rawState
      : 'fallback';
  if (state === 'written' && lines.length === 0) {
    state = 'fallback';
  }
  const errorCode =
    typeof obj.errorCode === 'string' && CHAT_RECAP_ERROR_CODE_RE.test(obj.errorCode.trim())
      ? obj.errorCode.trim()
      : null;
  return {
    state,
    errorCode,
    lines,
    total: Math.min(CHAT_RECAP_TOTAL_MAX, asNonNegativeInt(obj.total)),
    dropped: Math.min(CHAT_RECAP_TOTAL_MAX, asNonNegativeInt(obj.dropped)),
  };
}

export function chatRecapRunErrorCodeKey(
  code: string | null | undefined,
):
  | 'meetings.detail.chatRecap.codes.CHAT_RECAP_UNPARSABLE'
  | 'meetings.detail.chatRecap.codes.CHAT_RECAP_TIMEOUT'
  | 'meetings.detail.chatRecap.codes.CHAT_RECAP_FAILED'
  | 'meetings.detail.chatRecap.codes.CHAT_RECAP_BUSY'
  | 'meetings.detail.chatRecap.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.chatRecap.codes.AI_STOPPED'
  | 'meetings.detail.chatRecap.codes.VY_RUN_BUSY'
  | 'meetings.detail.chatRecap.codes.default' {
  switch (code) {
    case 'CHAT_RECAP_UNPARSABLE':
      return 'meetings.detail.chatRecap.codes.CHAT_RECAP_UNPARSABLE';
    case 'CHAT_RECAP_TIMEOUT':
      return 'meetings.detail.chatRecap.codes.CHAT_RECAP_TIMEOUT';
    case 'CHAT_RECAP_FAILED':
      return 'meetings.detail.chatRecap.codes.CHAT_RECAP_FAILED';
    case 'CHAT_RECAP_BUSY':
      return 'meetings.detail.chatRecap.codes.CHAT_RECAP_BUSY';
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.chatRecap.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.chatRecap.codes.AI_STOPPED';
    case 'VY_RUN_BUSY':
      return 'meetings.detail.chatRecap.codes.VY_RUN_BUSY';
    default:
      return 'meetings.detail.chatRecap.codes.default';
  }
}

export function chatRecapBlockedReasonKey(
  reason: MeetingChatRecapStatus['reason'],
):
  | 'meetings.detail.chatRecap.blockedForbidden'
  | 'meetings.detail.chatRecap.blockedPaused'
  | 'meetings.detail.chatRecap.blockedBudget'
  | null {
  switch (reason) {
    case 'forbidden':
      return 'meetings.detail.chatRecap.blockedForbidden';
    case 'paused':
      return 'meetings.detail.chatRecap.blockedPaused';
    case 'budget':
      return 'meetings.detail.chatRecap.blockedBudget';
    default:
      return null;
  }
}

// --- Slice 3t: Post-Meeting Follow-up Email Composer & Reply Tracking (#9741, Refs #4889) ---

/** Contract limits mirrored from kernel-contract (`meeting-followup.ts` & `meeting-followup-replies.ts`) and locked by `meetings-contract-sync.test.ts`. */
export const FOLLOWUP_RECIPIENTS_MAX = 20;
export const FOLLOWUP_SENDS_PER_MEETING_PER_DAY = 3;
export const FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY = 50;
export const FOLLOWUP_SUBJECT_MAX = 200;
export const FOLLOWUP_GREETING_MAX = 200;
export const FOLLOWUP_LEAD_MAX = 600;
export const FOLLOWUP_CLOSING_MAX = 300;
export const FOLLOWUP_HINT_MAX = 200;
export const FOLLOWUP_NOTE_MAX = 4000;
export const FOLLOWUP_STYLES: readonly MeetingFollowupStyle[] = ['structured', 'personal_note'] as const;
export const FOLLOWUP_STAGES: readonly MeetingFollowupStage[] = ['published', 'draft'] as const;
export const FOLLOWUP_REPLIES_MAX = 100;
export const FOLLOWUP_REPLY_ITEMS_MAX = 20;
export const FOLLOWUP_REPLY_MESSAGES_MAX = 10;
export const FOLLOWUP_REPLY_MESSAGE_CHARS_MAX = 1500;
export const FOLLOWUP_REPLY_QUOTE_CHARS_MAX = 240;

const FOLLOWUP_MAIL_LOCAL_ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const FOLLOWUP_MAIL_LOCAL_RE = new RegExp(`^${FOLLOWUP_MAIL_LOCAL_ATOM}(?:\\.${FOLLOWUP_MAIL_LOCAL_ATOM})*$`);
const FOLLOWUP_MAIL_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const FOLLOWUP_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const FOLLOWUP_AI_STATES_SET: ReadonlySet<string> = new Set(['used', 'off', 'busy', 'budget', 'failed']);
const FOLLOWUP_NOTE_STATES_SET: ReadonlySet<string> = new Set(['used', 'none', 'off', 'busy', 'budget', 'failed']);
const FOLLOWUP_NOTE_REASONS_SET: ReadonlySet<string> = new Set(['off', 'forbidden', 'paused', 'budget', 'not_recorder']);
const FOLLOWUP_REPLY_REASONS_SET: ReadonlySet<string> = new Set([
  'off',
  'not_recorder',
  'auto_draft_off',
  'no_inbox_access',
  'forbidden',
  'paused',
  'budget',
]);
const FOLLOWUP_REPLY_STATUSES_SET: ReadonlySet<string> = new Set(['confirmed', 'disputed', 'no_word']);
const FOLLOWUP_REPLY_CHECK_STATES_SET: ReadonlySet<string> = new Set(['checked', 'none', 'failed']);

export interface FollowupAiCostEstimate {
  inputTokens: number;
  outputTokens: number;
  cost: string | null;
}

/**
 * Normalizes and validates one single mailbox address matching `followupAddress` / `isMailAddress`
 * in `kernel-contract` (RFC 5322 dot-atom local part, ASCII domain labels, max 254 chars).
 */
export function normalizeFollowupEmail(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || value.length > 254) return null;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || domain.length > 253 || !FOLLOWUP_MAIL_LOCAL_RE.test(local)) return null;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every((label) => FOLLOWUP_MAIL_LABEL_RE.test(label)) ? value : null;
}

/**
 * Determines whether the meeting recorder may open the Follow-up Email Composer modal on Meeting Detail,
 * mirroring web `meeting-results.tsx` eligibility and taint rules:
 * - Recorder only (never viewer, never another member).
 * - Requires either published minutes/items OR a reviewed/manual unpublished draft (blocks unreviewed AI-tainted drafts).
 */
export function canOpenMeetingFollowup(options: {
  isRecorder: boolean;
  role: OrgRole;
  isModuleDisabled: boolean;
  isNotFound: boolean;
  isAuthError: boolean;
  resultsRestricted: boolean;
  accessRevoked?: boolean;
  results: MeetingResults | null | undefined;
}): boolean {
  if (
    !options.isRecorder ||
    options.role === 'viewer' ||
    options.isModuleDisabled ||
    options.isNotFound ||
    options.isAuthError ||
    options.resultsRestricted ||
    options.accessRevoked ||
    !options.results
  ) {
    return false;
  }
  const { published, draft, items } = options.results;
  const hasPublished = published !== null || items.some((item) => item.stage === 'published');
  if (hasPublished) return true;
  const hasDraft = draft !== null || items.some((item) => item.stage === 'draft');
  if (!hasDraft) return false;
  const hasUnreviewedDraft =
    draft?.tainted === true || items.some((item) => item.stage === 'draft' && item.tainted === true);
  return !hasUnreviewedDraft;
}

/**
 * Determines whether the recorder-only Follow-up Reply Tracking card may load and display on Meeting Detail.
 */
export function canShowFollowupReplies(options: {
  isRecorder: boolean;
  role: OrgRole;
  isModuleDisabled: boolean;
  isNotFound: boolean;
  isAuthError: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.isRecorder &&
      options.role !== 'viewer' &&
      !options.isModuleDisabled &&
      !options.isNotFound &&
      !options.isAuthError &&
      !options.accessRevoked,
  );
}

/**
 * Builds the deterministic personal-note starter text from a loaded follow-up draft
 * (matching web `buildPersonalNoteStarter`, works 100% with AI off).
 */
export function buildPersonalNoteStarter(draft: Pick<MeetingFollowupDraft, 'words' | 'facts'>): string {
  const parts: string[] = [draft.words.greeting, '', draft.words.lead];
  const summary = draft.facts.summary.trim();
  if (summary !== '') {
    parts.push('', summary);
  }
  const bullets = [
    ...draft.facts.decisions.filter((d) => d.trim() !== '').map((d) => `- ${d.trim()}`),
    ...draft.facts.items.map((item) => `- ${item.title.trim()}`).filter((line) => line !== '- '),
  ];
  if (bullets.length > 0) {
    parts.push('', ...bullets);
  }
  parts.push('', draft.words.closing);
  return Array.from(parts.join('\n')).slice(0, FOLLOWUP_NOTE_MAX).join('');
}

export interface FollowupRecipientClassification {
  picked: string[];
  overLimit: boolean;
  outsiders: string[];
  confirmedOutsiders: string[];
  unconfirmedOutsiders: string[];
  repeats: MeetingFollowupRecipient[];
}

/**
 * Classifies selected follow-up recipients into deduplicated valid emails, recipient-cap status,
 * outsider addresses requiring per-address confirmation, and already-sent repeat recipients.
 */
export function classifyFollowupRecipients(input: {
  suggested: readonly MeetingFollowupRecipient[];
  chosenEmails: readonly string[];
  confirmedOutsiderEmails: readonly string[];
  recorderEmail?: string | null;
}): FollowupRecipientClassification {
  const suggestedMap = new Map<string, MeetingFollowupRecipient>();
  for (const recipient of input.suggested) {
    const normalized = normalizeFollowupEmail(recipient.email);
    if (normalized && !suggestedMap.has(normalized)) {
      suggestedMap.set(normalized, { ...recipient, email: normalized });
    }
  }
  const ownEmail = input.recorderEmail ? normalizeFollowupEmail(input.recorderEmail) : null;
  const confirmedSet = new Set<string>();
  for (const raw of input.confirmedOutsiderEmails) {
    const normalized = normalizeFollowupEmail(raw);
    if (normalized) confirmedSet.add(normalized);
  }

  const picked: string[] = [];
  const seenPicked = new Set<string>();
  for (const raw of input.chosenEmails) {
    const normalized = normalizeFollowupEmail(raw);
    if (!normalized || seenPicked.has(normalized)) continue;
    seenPicked.add(normalized);
    picked.push(normalized);
  }

  // (#12169) A suggested reader on a domain outside the org (or on free mail), flagged by the server, needs the tick like a typed outsider; the recorder's own address and a contact linked to the meeting need none.
  const outsiders = picked.filter((email) => {
    if (email === ownEmail) return false;
    const suggestion = suggestedMap.get(email);
    return suggestion === undefined || (suggestion.external === true && suggestion.kind === 'attendee');
  });
  const confirmedOutsiders = outsiders.filter((email) => confirmedSet.has(email));
  const unconfirmedOutsiders = outsiders.filter((email) => !confirmedSet.has(email));
  const repeats: MeetingFollowupRecipient[] = [];
  for (const recipient of suggestedMap.values()) {
    if (recipient.alreadySent && seenPicked.has(recipient.email)) {
      repeats.push(recipient);
    }
  }

  return {
    picked,
    overLimit: picked.length > FOLLOWUP_RECIPIENTS_MAX,
    outsiders,
    confirmedOutsiders,
    unconfirmedOutsiders,
    repeats,
  };
}

export type AddFollowupRecipientResult =
  | {
      ok: true;
      address: string;
      extra: string[];
      chosen: string[];
      wasSuggested: boolean;
    }
  | { ok: false; reason: 'invalid-email' | 'limit-reached' };

/**
 * Validates, deduplicates, and adds a manually typed recipient email while enforcing `FOLLOWUP_RECIPIENTS_MAX`.
 */
export function addFollowupExtraRecipient(input: {
  rawEmail: string;
  suggested: readonly Pick<MeetingFollowupRecipient, 'email'>[];
  extra: readonly string[];
  chosen: readonly string[];
}): AddFollowupRecipientResult {
  const address = normalizeFollowupEmail(input.rawEmail);
  if (address === null) {
    return { ok: false, reason: 'invalid-email' };
  }
  const suggestedSet = new Set(
    input.suggested
      .map((r) => normalizeFollowupEmail(r.email))
      .filter((e): e is string => e !== null),
  );
  const chosenClean: string[] = [];
  const chosenSet = new Set<string>();
  for (const raw of input.chosen) {
    const email = normalizeFollowupEmail(raw);
    if (email && !chosenSet.has(email)) {
      chosenSet.add(email);
      chosenClean.push(email);
    }
  }
  const extraClean: string[] = [];
  const extraSet = new Set<string>();
  for (const raw of input.extra) {
    const email = normalizeFollowupEmail(raw);
    if (email && !suggestedSet.has(email) && !extraSet.has(email)) {
      extraSet.add(email);
      extraClean.push(email);
    }
  }

  const alreadyChosen = chosenSet.has(address);
  if (!alreadyChosen && chosenClean.length >= FOLLOWUP_RECIPIENTS_MAX) {
    return { ok: false, reason: 'limit-reached' };
  }

  const nextChosen = alreadyChosen ? chosenClean : [...chosenClean, address];
  const wasSuggested = suggestedSet.has(address);
  const nextExtra = wasSuggested || extraSet.has(address) ? extraClean : [...extraClean, address];
  return {
    ok: true,
    address,
    extra: nextExtra,
    chosen: nextChosen,
    wasSuggested,
  };
}

function isFollowupLanguage(value: unknown): value is MeetingFollowupLanguage {
  return value === 'vi' || value === 'en';
}

function isFollowupStage(value: unknown): value is MeetingFollowupStage {
  return value === 'published' || value === 'draft';
}

function isFollowupStyle(value: unknown): value is MeetingFollowupStyle {
  return value === 'structured' || value === 'personal_note';
}

export function buildFollowupDraftInput(input: {
  meetingId: string;
  stage?: MeetingFollowupStage;
  versionLanguage?: MeetingFollowupLanguage;
  bilingual?: boolean;
}): { ok: true; payload: MeetingFollowupDraftAsk } | { ok: false; reason: 'invalid-input' | 'followup-version-stage' } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.stage !== undefined && !isFollowupStage(input.stage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.versionLanguage !== undefined && !isFollowupLanguage(input.versionLanguage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const isDraft = input.stage === 'draft';
  if (isDraft && (input.versionLanguage !== undefined || input.bilingual === true)) {
    return { ok: false, reason: 'followup-version-stage' };
  }
  const bilingual = !isDraft && input.bilingual === true;
  const versionLanguage = !isDraft && !bilingual ? input.versionLanguage : undefined;
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(bilingual ? { bilingual: true } : versionLanguage ? { versionLanguage } : {}),
    },
  };
}

export function buildFollowupWordingInput(input: {
  meetingId: string;
  stage?: MeetingFollowupStage;
  versionLanguage?: MeetingFollowupLanguage;
  hint?: string;
}): { ok: true; payload: MeetingFollowupWordingAsk } | { ok: false; reason: 'invalid-input' | 'followup-version-stage' } {
  if (!isValidUuid(input.meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.stage !== undefined && !isFollowupStage(input.stage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.versionLanguage !== undefined && !isFollowupLanguage(input.versionLanguage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.stage === 'draft' && input.versionLanguage !== undefined) {
    return { ok: false, reason: 'followup-version-stage' };
  }
  if (typeof input.hint === 'string' && input.hint.includes('\u0000')) {
    return { ok: false, reason: 'invalid-input' };
  }
  const trimmedHint = typeof input.hint === 'string' ? input.hint.trim() : '';
  if (Array.from(trimmedHint).length > FOLLOWUP_HINT_MAX) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}),
      ...(trimmedHint.length > 0 ? { hint: trimmedHint } : {}),
    },
  };
}

export function buildFollowupNoteInput(input: {
  meetingId: string;
  stage?: MeetingFollowupStage;
  versionLanguage?: MeetingFollowupLanguage;
  hint?: string;
}): { ok: true; payload: MeetingFollowupNoteAsk } | { ok: false; reason: 'invalid-input' | 'followup-version-stage' } {
  return buildFollowupWordingInput(input);
}

export type BuildFollowupSendPayloadResult =
  | { ok: true; payload: MeetingFollowupSendCall }
  | {
      ok: false;
      reason:
        | 'invalid-input'
        | 'followup-bilingual-style'
        | 'followup-version-stage'
        | 'followup-unpublished-unconfirmed'
        | 'followup-not-reviewed'
        | 'followup-text-invalid'
        | 'followup-recipient-invalid'
        | 'followup-too-many-recipients'
        | 'followup-outsider-unconfirmed'
        | 'followup-already-sent'
        | 'followup-limit';
    };

/**
 * Validates all human safety gates and constructs the strict `meetings.followup.send` payload:
 * - `confirmUnpublished` required when `stage === 'draft'`
 * - `reviewed: true` required when `fromVy === true`
 * - per-outsider `confirmedOutsiders` required for every non-suggested external recipient
 * - `confirmRepeat: true` required when sending again to any already-sent address
 * - `factsKey` and `idempotencyKey` (RFC 4122 UUID) required
 * - recipient count bounded by `1..FOLLOWUP_RECIPIENTS_MAX`
 */
export function buildFollowupSendPayload(input: {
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
}): BuildFollowupSendPayloadResult {
  if (!isValidUuid(input.meetingId) || !isValidUuid(input.idempotencyKey)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!isFollowupStyle(input.style) || !isFollowupStage(input.stage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.versionLanguage !== undefined && !isFollowupLanguage(input.versionLanguage)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const factsKey = typeof input.factsKey === 'string' ? input.factsKey.trim() : '';
  if (factsKey.length === 0 || factsKey.length > 100 || factsKey.includes('\u0000')) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (typeof input.sendsLeft === 'number' && input.sendsLeft <= 0) {
    return { ok: false, reason: 'followup-limit' };
  }
  if ((input.versionLanguage !== undefined || input.bilingual === true) && input.stage !== 'published') {
    return { ok: false, reason: 'followup-version-stage' };
  }
  if (input.bilingual === true && input.style === 'personal_note') {
    return { ok: false, reason: 'followup-bilingual-style' };
  }
  if (input.stage === 'draft' && !input.confirmUnpublished) {
    return { ok: false, reason: 'followup-unpublished-unconfirmed' };
  }
  if (input.fromVy && !input.reviewed) {
    return { ok: false, reason: 'followup-not-reviewed' };
  }

  if (typeof input.subject !== 'string' || input.subject.includes('\u0000')) {
    return { ok: false, reason: 'followup-text-invalid' };
  }
  const subjectTrimmed = input.subject.trim();
  if (subjectTrimmed.length === 0 || Array.from(subjectTrimmed).length > FOLLOWUP_SUBJECT_MAX) {
    return { ok: false, reason: 'followup-text-invalid' };
  }

  let greeting = '';
  let lead = '';
  let closing = '';
  let body: string | undefined;

  if (input.style === 'personal_note') {
    const rawBody = input.body ?? '';
    if (typeof rawBody !== 'string' || rawBody.includes('\u0000')) {
      return { ok: false, reason: 'followup-text-invalid' };
    }
    const trimmedBody = rawBody.trim();
    if (trimmedBody.length === 0 || Array.from(trimmedBody).length > FOLLOWUP_NOTE_MAX) {
      return { ok: false, reason: 'followup-text-invalid' };
    }
    body = rawBody;
  } else {
    const rawGreeting = input.greeting ?? '';
    const rawLead = input.lead ?? '';
    const rawClosing = input.closing ?? '';
    if (
      typeof rawGreeting !== 'string' ||
      typeof rawLead !== 'string' ||
      typeof rawClosing !== 'string' ||
      rawGreeting.includes('\u0000') ||
      rawLead.includes('\u0000') ||
      rawClosing.includes('\u0000')
    ) {
      return { ok: false, reason: 'followup-text-invalid' };
    }
    if (
      rawGreeting.trim().length === 0 ||
      rawLead.trim().length === 0 ||
      rawClosing.trim().length === 0 ||
      Array.from(rawGreeting.trim()).length > FOLLOWUP_GREETING_MAX ||
      Array.from(rawLead.trim()).length > FOLLOWUP_LEAD_MAX ||
      Array.from(rawClosing.trim()).length > FOLLOWUP_CLOSING_MAX
    ) {
      return { ok: false, reason: 'followup-text-invalid' };
    }
    greeting = rawGreeting;
    lead = rawLead;
    closing = rawClosing;
  }

  if (!Array.isArray(input.recipients) || input.recipients.length === 0) {
    return { ok: false, reason: 'followup-recipient-invalid' };
  }
  const dedupedRecipients: string[] = [];
  const seenRecipients = new Set<string>();
  for (const raw of input.recipients) {
    const normalized = normalizeFollowupEmail(raw);
    if (normalized === null) {
      return { ok: false, reason: 'followup-recipient-invalid' };
    }
    if (!seenRecipients.has(normalized)) {
      seenRecipients.add(normalized);
      dedupedRecipients.push(normalized);
    }
  }
  if (dedupedRecipients.length > FOLLOWUP_RECIPIENTS_MAX) {
    return { ok: false, reason: 'followup-too-many-recipients' };
  }

  const classified = classifyFollowupRecipients({
    suggested: input.suggestedRecipients,
    chosenEmails: dedupedRecipients,
    confirmedOutsiderEmails: input.confirmedOutsiders,
    recorderEmail: input.recorderEmail,
  });
  if (classified.unconfirmedOutsiders.length > 0) {
    return { ok: false, reason: 'followup-outsider-unconfirmed' };
  }
  const needsRepeatConfirm = classified.repeats.length > 0 || input.requireRepeatConfirm === true;
  if (needsRepeatConfirm && !input.confirmRepeat) {
    return { ok: false, reason: 'followup-already-sent' };
  }

  const bilingual = input.bilingual === true && input.stage === 'published' && input.style === 'structured';
  const versionLanguage =
    !bilingual && input.stage === 'published' && input.versionLanguage ? input.versionLanguage : undefined;

  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      style: input.style,
      stage: input.stage,
      ...(bilingual ? { bilingual: true } : versionLanguage ? { versionLanguage } : {}),
      factsKey,
      subject: input.subject,
      ...(input.style === 'personal_note'
        ? {
            greeting: '',
            lead: '',
            closing: '',
            body,
          }
        : {
            greeting,
            lead,
            closing,
          }),
      confirmUnpublished: input.stage === 'draft' ? input.confirmUnpublished : false,
      recipients: dedupedRecipients,
      confirmedOutsiders: classified.confirmedOutsiders,
      confirmRepeat: input.confirmRepeat,
      fromVy: input.fromVy,
      reviewed: input.reviewed,
      idempotencyKey: input.idempotencyKey,
    },
  };
}

function sanitizeEmailBlockText(text: string): string {
  return stripFormatChars(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2014]/gu, '-')
    .replace(CHAT_RECAP_UUID_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function formatFactsBlockForPlainText(facts: MeetingFollowupFacts, lang: MeetingFollowupLanguage): string[] {
  const lines: string[] = [];
  const summary = sanitizeEmailBlockText(facts.summary);
  if (summary.length > 0) {
    lines.push(lang === 'vi' ? 'Tóm tắt:' : 'Summary:');
    lines.push(summary);
  }
  const decisions = facts.decisions
    .map((d) => sanitizeEmailBlockText(d))
    .filter((d) => d.length > 0);
  if (decisions.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(lang === 'vi' ? 'Quyết định:' : 'Decisions:');
    for (const decision of decisions) {
      lines.push(`- ${decision}`);
    }
  }
  const items = facts.items
    .map((item) => ({
      title: sanitizeEmailBlockText(item.title),
      who: sanitizeEmailBlockText(item.who),
      when: sanitizeEmailBlockText(item.when),
    }))
    .filter((item) => item.title.length > 0);
  if (items.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(lang === 'vi' ? 'Việc cần làm:' : 'Action items:');
    for (const item of items) {
      const ownerLabel = lang === 'vi' ? 'Phụ trách' : 'Owner';
      const dueLabel = lang === 'vi' ? 'Hạn' : 'Due';
      const meta: string[] = [];
      if (item.who.length > 0) meta.push(`${ownerLabel}: ${item.who}`);
      if (item.when.length > 0) meta.push(`${dueLabel}: ${item.when}`);
      lines.push(meta.length > 0 ? `- ${item.title} (${meta.join(', ')})` : `- ${item.title}`);
    }
  }
  return lines;
}

/**
 * Formats a clean, zero-UUID, zero-em-dash plain-text email fallback for 1-tap Copy/Share
 * when outbound SMTP is not configured or the device is offline.
 */
export function formatFollowupPlainTextEmail(input: {
  style: MeetingFollowupStyle;
  lang: MeetingFollowupLanguage;
  subject: string;
  greeting?: string;
  lead?: string;
  closing?: string;
  noteBody?: string;
  facts?: MeetingFollowupFacts | null;
  secondary?: { lang: MeetingFollowupLanguage; facts: MeetingFollowupFacts } | null;
}): string {
  const subject = sanitizeEmailBlockText(input.subject);
  const subjectPrefix = input.lang === 'vi' ? 'Tiêu đề' : 'Subject';
  const sections: string[] = [];
  if (subject.length > 0) {
    sections.push(`${subjectPrefix}: ${subject}`);
  }

  if (input.style === 'personal_note') {
    const body = sanitizeEmailBlockText(input.noteBody ?? '');
    if (body.length > 0) {
      sections.push(body);
    }
    const footer =
      input.lang === 'vi'
        ? 'Thư này tóm tắt trao đổi từ cuộc họp gần đây. Nếu có điểm nào cần chỉnh, bạn vui lòng phản hồi lại.'
        : 'This note summarizes our recent meeting. Please reply if anything needs adjustment.';
    sections.push(footer);
    return sections.join('\n\n').trim();
  }

  const greeting = sanitizeEmailBlockText(input.greeting ?? '');
  const lead = sanitizeEmailBlockText(input.lead ?? '');
  const closing = sanitizeEmailBlockText(input.closing ?? '');
  if (greeting.length > 0) sections.push(greeting);
  if (lead.length > 0) sections.push(lead);
  if (input.facts) {
    const primaryLines = formatFactsBlockForPlainText(input.facts, input.lang);
    if (primaryLines.length > 0) {
      sections.push(primaryLines.join('\n'));
    }
  }
  if (input.secondary) {
    const secondaryHeader = input.secondary.lang === 'en' ? '--- English ---' : '--- Tiếng Việt ---';
    const secondaryLines = formatFactsBlockForPlainText(input.secondary.facts, input.secondary.lang);
    if (secondaryLines.length > 0) {
      sections.push(`${secondaryHeader}\n${secondaryLines.join('\n')}`);
    }
  }
  if (closing.length > 0) sections.push(closing);
  return sections.join('\n\n').trim();
}

/**
 * Builds an offline plain-text email fallback directly from already-loaded `MeetingResults`
 * without leaking raw UUIDs or unreviewed AI-tainted drafts.
 */
export function buildOfflineFollowupFallbackText(input: {
  title: string;
  heldAtLabel?: string | null;
  results: MeetingResults | null | undefined;
  orgMembers?: readonly OrgMemberSummary[];
  locale: Locale;
}): string | null {
  const results = input.results;
  if (!results) return null;
  const hasPublished =
    results.published !== null || results.items.some((item) => item.stage === 'published');
  const stage: MeetingFollowupStage = hasPublished ? 'published' : 'draft';
  if (stage === 'draft') {
    const hasDraft = results.draft !== null || results.items.some((item) => item.stage === 'draft');
    const unreviewed =
      results.draft?.tainted === true ||
      results.items.some((item) => item.stage === 'draft' && item.tainted === true);
    if (!hasDraft || unreviewed) return null;
  }
  const sourceResult = stage === 'published' ? results.published : results.draft;
  const sourceItems = results.items.filter(
    (item) => item.stage === stage && item.status !== 'dismissed',
  );
  const facts: MeetingFollowupFacts = {
    summary: sourceResult?.summary ?? '',
    decisions: sourceResult?.decisions ?? [],
    items: sourceItems.map((item) => ({
      title: item.title,
      who: resolveChatRecapAssignee(item, input.orgMembers) ?? '',
      when: formatActionItemDue(item, input.locale) ?? '',
    })),
  };
  const lang: MeetingFollowupLanguage = input.locale === 'en' ? 'en' : 'vi';
  const cleanTitle = stripRecapUuids(input.title);
  const cleanHeldAt = input.heldAtLabel ? stripRecapUuids(input.heldAtLabel) : '';
  const subject =
    lang === 'vi'
      ? cleanTitle
        ? `Tóm tắt cuộc họp: ${cleanTitle}${cleanHeldAt ? ` (${cleanHeldAt})` : ''}`
        : `Tóm tắt cuộc họp${cleanHeldAt ? ` ${cleanHeldAt}` : ''}`
      : cleanTitle
        ? `Meeting summary: ${cleanTitle}${cleanHeldAt ? ` (${cleanHeldAt})` : ''}`
        : `Meeting summary${cleanHeldAt ? `, ${cleanHeldAt}` : ''}`;
  const greeting = lang === 'vi' ? 'Xin chào,' : 'Hello,';
  const lead =
    lang === 'vi'
      ? 'Cảm ơn bạn đã dành thời gian cho cuộc họp. Dưới đây là tóm tắt, các quyết định và việc cần làm sau cuộc họp.'
      : 'Thank you for your time in the meeting. Below are the summary, decisions and action items.';
  const closing =
    lang === 'vi'
      ? 'Nếu có điều gì chưa đúng, bạn hãy báo lại để mình chỉnh. Cảm ơn bạn.'
      : 'If anything looks wrong, please let me know. Thank you.';
  return formatFollowupPlainTextEmail({
    style: 'structured',
    lang,
    subject,
    greeting,
    lead,
    closing,
    facts,
  });
}

/**
 * Mirrors web `stageAfterLoadError`: if the recorder's chosen `draft` stage was published or removed,
 * fall back to default stage instead of sticking on `NO_DRAFT_SUMMARY`.
 */
export function stageAfterFollowupLoadError(
  choice: MeetingFollowupStage | undefined,
  code: string | null | undefined,
): MeetingFollowupStage | undefined {
  return choice === 'draft' && code === 'NO_DRAFT_SUMMARY' ? undefined : choice;
}

/**
 * Mirrors web `versionAfterLoadError`: resets to the original language if the chosen published version
 * was removed, incomplete, or no longer valid for the stage.
 */
export function versionAfterFollowupLoadError(
  choice: MeetingFollowupLanguage | undefined,
  code: string | null | undefined,
): MeetingFollowupLanguage | undefined {
  return choice !== undefined &&
    (code === 'MINUTES_VERSION_NOT_FOUND' ||
      code === 'MINUTES_VERSION_STAGE' ||
      code === 'MINUTES_VERSION_INCOMPLETE' ||
      code === 'NO_PUBLISHED_SUMMARY')
    ? undefined
    : choice;
}

/**
 * Mirrors web `bilingualAfterLoadError`: resets bilingual mode if the published second-language version
 * is missing, incomplete, or stage fell back to draft.
 */
export function bilingualAfterFollowupLoadError(
  choice: boolean,
  code: string | null | undefined,
): boolean {
  return choice &&
    (code === 'MINUTES_VERSION_NOT_FOUND' ||
      code === 'MINUTES_VERSION_STAGE' ||
      code === 'MINUTES_VERSION_INCOMPLETE' ||
      code === 'NO_PUBLISHED_SUMMARY')
    ? false
    : choice;
}

function sanitizeFollowupFacts(raw: unknown): MeetingFollowupFacts {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const summary = typeof obj.summary === 'string' ? obj.summary : '';
  const decisions = Array.isArray(obj.decisions)
    ? obj.decisions.filter((d): d is string => typeof d === 'string')
    : [];
  const items = Array.isArray(obj.items)
    ? obj.items.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const rec = entry as Record<string, unknown>;
        if (typeof rec.title !== 'string') return [];
        return [
          {
            title: rec.title,
            who: typeof rec.who === 'string' ? rec.who : '',
            when: typeof rec.when === 'string' ? rec.when : '',
          },
        ];
      })
    : [];
  return { summary, decisions, items };
}

export function extractOptionalFollowupEstimate(raw: unknown): FollowupAiCostEstimate | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.estimate || typeof obj.estimate !== 'object') return null;
  const est = obj.estimate as Record<string, unknown>;
  const inputTokens = asNonNegativeInt(est.inputTokens);
  const outputTokens = asNonNegativeInt(est.outputTokens);
  const cost = typeof est.cost === 'string' && /^\d+(?:\.\d+)?$/.test(est.cost.trim()) ? est.cost.trim() : null;
  if (inputTokens === 0 && outputTokens === 0 && cost === null) return null;
  return { inputTokens, outputTokens, cost };
}

export function sanitizeFollowupDraft(raw: unknown, fallbackMeetingId: string): MeetingFollowupDraft {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const lang: MeetingFollowupLanguage = obj.lang === 'en' ? 'en' : 'vi';
  const org = typeof obj.org === 'string' ? obj.org : '';
  const stage = isFollowupStage(obj.stage) ? obj.stage : undefined;
  const hasPublished = typeof obj.hasPublished === 'boolean' ? obj.hasPublished : undefined;
  const hasDraft = typeof obj.hasDraft === 'boolean' ? obj.hasDraft : undefined;
  const availableVersions = Array.isArray(obj.availableVersions)
    ? Array.from(
        new Set(
          obj.availableVersions.filter((v): v is MeetingFollowupLanguage => isFollowupLanguage(v)),
        ),
      )
    : undefined;
  const bilingual = typeof obj.bilingual === 'boolean' ? obj.bilingual : undefined;
  let secondary: MeetingFollowupDraft['secondary'];
  if (obj.secondary && typeof obj.secondary === 'object') {
    const sec = obj.secondary as Record<string, unknown>;
    if (isFollowupLanguage(sec.lang)) {
      secondary = { lang: sec.lang, facts: sanitizeFollowupFacts(sec.facts) };
    }
  }
  const factsKey = typeof obj.factsKey === 'string' ? obj.factsKey : '';
  const facts = sanitizeFollowupFacts(obj.facts);
  const rawWords = obj.words && typeof obj.words === 'object' ? (obj.words as Record<string, unknown>) : {};
  const words = {
    subject: typeof rawWords.subject === 'string' ? rawWords.subject : '',
    greeting: typeof rawWords.greeting === 'string' ? rawWords.greeting : '',
    lead: typeof rawWords.lead === 'string' ? rawWords.lead : '',
    closing: typeof rawWords.closing === 'string' ? rawWords.closing : '',
  };
  const recipients: MeetingFollowupRecipient[] = [];
  if (Array.isArray(obj.recipients)) {
    const seen = new Set<string>();
    for (const entry of obj.recipients) {
      if (recipients.length >= FOLLOWUP_RECIPIENTS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const kind = rec.kind === 'attendee' || rec.kind === 'party' ? rec.kind : null;
      const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
      const email = typeof rec.email === 'string' ? normalizeFollowupEmail(rec.email) : null;
      if (!kind || !id || !email || seen.has(email)) continue;
      seen.add(email);
      recipients.push({
        kind,
        id,
        name: typeof rec.name === 'string' ? rec.name : email,
        email,
        alreadySent: rec.alreadySent === true,
        ...(rec.external === true ? { external: true } : {}),
      });
    }
  }
  const sendsLeft = asNonNegativeInt(obj.sendsLeft);
  return {
    meetingId,
    lang,
    org,
    ...(stage !== undefined ? { stage } : {}),
    ...(hasPublished !== undefined ? { hasPublished } : {}),
    ...(hasDraft !== undefined ? { hasDraft } : {}),
    ...(availableVersions !== undefined ? { availableVersions } : {}),
    ...(bilingual !== undefined ? { bilingual } : {}),
    ...(secondary !== undefined ? { secondary } : {}),
    factsKey,
    facts,
    words,
    recipients,
    sendsLeft,
  };
}

export function sanitizeFollowupWording(raw: unknown): MeetingFollowupWording {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const ai =
    typeof obj.ai === 'string' && FOLLOWUP_AI_STATES_SET.has(obj.ai)
      ? (obj.ai as MeetingFollowupWording['ai'])
      : 'failed';
  let words: MeetingFollowupWording['words'] = null;
  if (ai === 'used' && obj.words && typeof obj.words === 'object') {
    const rec = obj.words as Record<string, unknown>;
    if (typeof rec.lead === 'string' && typeof rec.closing === 'string') {
      words = { lead: rec.lead, closing: rec.closing };
    }
  }
  return {
    ai: ai === 'used' && words === null ? 'failed' : ai,
    words,
  };
}

export function sanitizeFollowupNoteStatus(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingFollowupNoteStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const reason =
    typeof obj.reason === 'string' && FOLLOWUP_NOTE_REASONS_SET.has(obj.reason)
      ? (obj.reason as MeetingFollowupNoteStatus['reason'])
      : null;
  const enabled = obj.enabled === true && reason === null;
  return { meetingId, enabled, reason: enabled ? null : reason };
}

export function sanitizeFollowupNoteAnswer(raw: unknown): MeetingFollowupNoteAnswer {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const ai =
    typeof obj.ai === 'string' && FOLLOWUP_NOTE_STATES_SET.has(obj.ai)
      ? (obj.ai as MeetingFollowupNoteAnswer['ai'])
      : 'failed';
  const note = ai === 'used' && typeof obj.note === 'string' && obj.note.trim().length > 0 ? obj.note : null;
  const errorCode =
    typeof obj.errorCode === 'string' && FOLLOWUP_ERROR_CODE_RE.test(obj.errorCode.trim())
      ? obj.errorCode.trim()
      : null;
  const dropped = Math.min(100, asNonNegativeInt(obj.dropped));
  return {
    ai: ai === 'used' && note === null ? 'failed' : ai,
    errorCode,
    note,
    dropped,
  };
}

export function sanitizeFollowupSent(raw: unknown, fallbackMeetingId: string): MeetingFollowupSent {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const batchId =
    typeof obj.batchId === 'string' && isValidUuid(obj.batchId)
      ? obj.batchId
      : fallbackMeetingId;
  return {
    meetingId,
    batchId,
    queued: asNonNegativeInt(obj.queued),
    suppressed: asNonNegativeInt(obj.suppressed),
  };
}

export function sanitizeFollowupReplies(raw: unknown, fallbackMeetingId: string): MeetingFollowupReplies {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const inboxAccess = obj.inboxAccess === true;
  const unverified = asNonNegativeInt(obj.unverified);
  const recipients: MeetingFollowupReplies['recipients'] = [];
  if (Array.isArray(obj.recipients)) {
    for (const entry of obj.recipients) {
      if (recipients.length >= FOLLOWUP_REPLIES_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const address = typeof rec.address === 'string' ? rec.address.trim() : '';
      if (address.length < 3 || address.length > 320) continue;
      const repliedAt =
        typeof rec.repliedAt === 'string' && rec.repliedAt.trim().length > 0 ? rec.repliedAt.trim() : null;
      const conversationId =
        typeof rec.conversationId === 'string' && isValidUuid(rec.conversationId)
          ? rec.conversationId
          : null;
      recipients.push({ address, repliedAt, conversationId });
    }
  }
  return {
    meetingId,
    recipients,
    inboxAccess,
    unverified,
  };
}

export function sanitizeFollowupReplyStatus(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingFollowupReplyStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const reason =
    typeof obj.reason === 'string' && FOLLOWUP_REPLY_REASONS_SET.has(obj.reason)
      ? (obj.reason as MeetingFollowupReplyStatus['reason'])
      : null;
  const enabled = obj.enabled === true && reason === null;
  return { meetingId, enabled, reason: enabled ? null : reason };
}

export function sanitizeFollowupReplyCheckAnswer(raw: unknown): MeetingFollowupReplyCheckAnswer {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const state =
    typeof obj.state === 'string' && FOLLOWUP_REPLY_CHECK_STATES_SET.has(obj.state)
      ? (obj.state as MeetingFollowupReplyCheckAnswer['state'])
      : 'failed';
  const errorCode =
    typeof obj.errorCode === 'string' && obj.errorCode.trim().length > 0 ? obj.errorCode.trim() : null;
  const dropped = asNonNegativeInt(obj.dropped);
  const items: MeetingFollowupReplyCheckAnswer['items'] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (items.length >= FOLLOWUP_REPLY_ITEMS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const itemId = typeof rec.itemId === 'string' && isValidUuid(rec.itemId) ? rec.itemId : null;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      const status =
        typeof rec.status === 'string' && FOLLOWUP_REPLY_STATUSES_SET.has(rec.status)
          ? (rec.status as MeetingFollowupReplyCheckAnswer['items'][number]['status'])
          : null;
      if (!itemId || title.length === 0 || !status) continue;
      const rawQuote = typeof rec.quote === 'string' ? rec.quote.trim() : '';
      const quote =
        rawQuote.length > 0
          ? Array.from(rawQuote).slice(0, FOLLOWUP_REPLY_QUOTE_CHARS_MAX).join('')
          : null;
      const rawAddress = typeof rec.address === 'string' ? rec.address.trim() : '';
      const address = rawAddress.length >= 3 && rawAddress.length <= 320 ? rawAddress : null;
      const conversationId =
        typeof rec.conversationId === 'string' && isValidUuid(rec.conversationId)
          ? rec.conversationId
          : null;
      const repliedAt =
        typeof rec.repliedAt === 'string' && rec.repliedAt.trim().length > 0
          ? rec.repliedAt.trim()
          : null;
      items.push({
        itemId,
        title: title.slice(0, 300),
        status,
        quote,
        address,
        conversationId,
        repliedAt,
      });
    }
  }
  const positiveInt = (value: unknown, max?: number): number | undefined => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    const n = Math.trunc(value);
    if (n < 1) return undefined;
    return max !== undefined ? Math.min(max, n) : n;
  };
  const itemsCut = positiveInt(obj.itemsCut);
  const repliesCut = positiveInt(obj.repliesCut);
  const mailsCut = positiveInt(obj.mailsCut);
  const repliesClipped = positiveInt(obj.repliesClipped, FOLLOWUP_REPLY_MESSAGES_MAX);
  return {
    state,
    errorCode,
    items,
    dropped,
    ...(itemsCut !== undefined ? { itemsCut } : {}),
    ...(repliesCut !== undefined ? { repliesCut } : {}),
    ...(mailsCut !== undefined ? { mailsCut } : {}),
    ...(repliesClipped !== undefined ? { repliesClipped } : {}),
  };
}

export interface FollowupRepliesSummary {
  total: number;
  repliedCount: number;
  pendingCount: number;
  unverifiedCount: number;
  hasInboxAccess: boolean;
}

export function summarizeFollowupReplies(replies: MeetingFollowupReplies): FollowupRepliesSummary {
  const total = replies.recipients.length;
  const repliedCount = replies.recipients.filter((r) => r.repliedAt !== null).length;
  return {
    total,
    repliedCount,
    pendingCount: Math.max(0, total - repliedCount),
    unverifiedCount: Math.max(0, replies.unverified),
    hasInboxAccess: replies.inboxAccess,
  };
}

export interface FollowupReplyCutNotice {
  kind: 'itemsCut' | 'repliesCut' | 'mailsCut' | 'repliesClipped';
  count: number;
}

/**
 * Extracts active truncation/cap notices from a Vy reply-check answer so neither `checked` nor `none`
 * results silently hide capped items, replies, sent mails, or clipped message bodies.
 */
export function followupReplyCutNotices(
  answer: Pick<MeetingFollowupReplyCheckAnswer, 'itemsCut' | 'repliesCut' | 'mailsCut' | 'repliesClipped'>,
): FollowupReplyCutNotice[] {
  const notices: FollowupReplyCutNotice[] = [];
  if (typeof answer.itemsCut === 'number' && answer.itemsCut > 0) {
    notices.push({ kind: 'itemsCut', count: answer.itemsCut });
  }
  if (typeof answer.repliesCut === 'number' && answer.repliesCut > 0) {
    notices.push({ kind: 'repliesCut', count: answer.repliesCut });
  }
  if (typeof answer.mailsCut === 'number' && answer.mailsCut > 0) {
    notices.push({ kind: 'mailsCut', count: answer.mailsCut });
  }
  if (typeof answer.repliesClipped === 'number' && answer.repliesClipped > 0) {
    notices.push({ kind: 'repliesClipped', count: answer.repliesClipped });
  }
  return notices;
}

export function followupWordingStateKey(
  state: MeetingFollowupWording['ai'],
):
  | 'meetings.detail.followup.wordingState.used'
  | 'meetings.detail.followup.wordingState.off'
  | 'meetings.detail.followup.wordingState.busy'
  | 'meetings.detail.followup.wordingState.budget'
  | 'meetings.detail.followup.wordingState.failed' {
  switch (state) {
    case 'used':
      return 'meetings.detail.followup.wordingState.used';
    case 'off':
      return 'meetings.detail.followup.wordingState.off';
    case 'busy':
      return 'meetings.detail.followup.wordingState.busy';
    case 'budget':
      return 'meetings.detail.followup.wordingState.budget';
    case 'failed':
      return 'meetings.detail.followup.wordingState.failed';
  }
}

export function followupNoteStateKey(
  state: MeetingFollowupNoteAnswer['ai'],
):
  | 'meetings.detail.followup.noteState.used'
  | 'meetings.detail.followup.noteState.none'
  | 'meetings.detail.followup.noteState.off'
  | 'meetings.detail.followup.noteState.busy'
  | 'meetings.detail.followup.noteState.budget'
  | 'meetings.detail.followup.noteState.failed' {
  switch (state) {
    case 'used':
      return 'meetings.detail.followup.noteState.used';
    case 'none':
      return 'meetings.detail.followup.noteState.none';
    case 'off':
      return 'meetings.detail.followup.noteState.off';
    case 'busy':
      return 'meetings.detail.followup.noteState.busy';
    case 'budget':
      return 'meetings.detail.followup.noteState.budget';
    case 'failed':
      return 'meetings.detail.followup.noteState.failed';
  }
}

export function followupReplyRunErrorCodeKey(
  code: string | null | undefined,
):
  | 'meetings.detail.followupReplies.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.followupReplies.codes.AI_STOPPED'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_TIMEOUT'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_FAILED'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_TOO_LONG'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_BUSY'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_UNPARSABLE'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_AUTO_DRAFT_OFF'
  | 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_NO_INBOX'
  | 'meetings.detail.followupReplies.codes.default' {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.followupReplies.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.followupReplies.codes.AI_STOPPED';
    case 'FOLLOWUP_REPLY_TIMEOUT':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_TIMEOUT';
    case 'FOLLOWUP_REPLY_FAILED':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_FAILED';
    case 'FOLLOWUP_REPLY_TOO_LONG':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_TOO_LONG';
    case 'FOLLOWUP_REPLY_BUSY':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_BUSY';
    case 'FOLLOWUP_REPLY_UNPARSABLE':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_UNPARSABLE';
    case 'FOLLOWUP_REPLY_AUTO_DRAFT_OFF':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_AUTO_DRAFT_OFF';
    case 'FOLLOWUP_REPLY_NO_INBOX':
      return 'meetings.detail.followupReplies.codes.FOLLOWUP_REPLY_NO_INBOX';
    default:
      return 'meetings.detail.followupReplies.codes.default';
  }
}

// --- Slice 3u: Next-Meeting Calendar Block, Meeting-Level Pre-Meeting Brief & Keyword Tracker Hits (#9756) ---

export const NEXT_MEETING_CANDIDATES_MAX = 5;
export const NEXT_MEETING_FREE_DAYS_MAX = 3;
export const NEXT_MEETING_AGENDA_MAX = 8;
export const NEXT_MEETING_LENGTH_MIN = 15;
export const NEXT_MEETING_LENGTH_MAX = 240;
export const NEXT_MEETING_STEP = 5;
export const NEXT_MEETING_TITLE_MAX = 200;
export const NEXT_MEETING_LENGTH_PRESETS = [30, 45, 60, 90, 120] as const;

export const BRIEF_DECISIONS_MAX = 8;
export const BRIEF_ITEMS_MAX = 10;
export const BRIEF_DEALS_MAX = 5;
export const BRIEF_BILLS_MAX = 3;
export const BRIEF_PAYABLE_CURRENCIES_MAX = 5;
export const BRIEF_INVOICES_MAX = 3;
export const BRIEF_CONTRACTS_MAX = 3;
export const BRIEF_OBLIGATIONS_MAX = 3;
export const BRIEF_SIGN_OBLIGATION_ITEMS_MAX = 3;
export const BRIEF_LINES_MAX =
  BRIEF_DECISIONS_MAX +
  BRIEF_ITEMS_MAX +
  BRIEF_DEALS_MAX +
  (1 + BRIEF_BILLS_MAX) +
  (1 + BRIEF_INVOICES_MAX) +
  (BRIEF_CONTRACTS_MAX + BRIEF_OBLIGATIONS_MAX);
export const BRIEF_SENTENCES_MAX = 3;
export const BRIEF_SENTENCE_CHARS_MAX = 400;
export const BRIEF_STATES = ['written', 'none', 'failed'] as const;

export const TRACKER_TERMS_MAX = 20;
export const TRACKER_SECONDS_MAX = 20;

const SLICE3U_DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const SLICE3U_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const SLICE3U_DECIMAL_RE = /^\d+(?:\.\d+)?$/u;
const SLICE3U_FACTS_KEY_RE = /^[0-9a-f]{16}$/u;
const BRIEF_SIGN_STATUSES_SET: ReadonlySet<string> = new Set(['sent', 'in_progress', 'completed']);
const BRIEF_INVOICE_STATUSES_SET: ReadonlySet<string> = new Set(['paid', 'open', 'overdue']);
const BRIEF_STATES_SET: ReadonlySet<string> = new Set(BRIEF_STATES);
const BRIEF_STATUS_REASONS_SET: ReadonlySet<string> = new Set([
  'off',
  'forbidden',
  'paused',
  'budget',
]);

function isRealIsoCalendarDay(day: string): boolean {
  if (!SLICE3U_DAY_RE.test(day)) return false;
  const parsed = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === day;
}

function cleanSlice3uInline(value: string): string {
  return collapseControlsAndWhitespace(
    value.replace(CHAT_RECAP_UUID_RE, '').replaceAll('\u2014', '-'),
  );
}

function cleanSlice3uMultiline(value: string): string {
  return stripControlsAndFormatExceptNewline(
    value
      .replace(CHAT_RECAP_UUID_RE, '')
      .replaceAll('\u2014', '-')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u2028\u2029]/g, '\n'),
  )
    .trim()
    .replaceAll('\n', '\n  ');
}

export function formatIsoDayForLocale(day: string, locale: 'vi' | 'en'): string {
  const trimmed = day.trim();
  if (isRealIsoCalendarDay(trimmed)) {
    const [yyyy, mm, dd] = trimmed.split('-');
    return locale === 'vi' ? `${dd}/${mm}/${yyyy}` : trimmed;
  }
  const vn = vnDateOfInstant(trimmed);
  if (!isRealIsoCalendarDay(vn)) return '';
  const [yyyy, mm, dd] = vn.split('-');
  return locale === 'vi' ? `${dd}/${mm}/${yyyy}` : vn;
}

// --- Next Follow-up Meeting Calendar Block ---

export interface NextMeetingCandidate {
  day: string;
  itemTitle: string;
  added: boolean;
}

export interface NextMeetingSuggestion {
  day: string;
  startMinute: number;
  added: boolean;
}

export interface NextMeetingStatus {
  meetingId: string;
  candidates: NextMeetingCandidate[];
  suggestions: NextMeetingSuggestion[];
  startMinute: number;
  lengthMinutes: number;
  title: string;
  agenda: string[];
}

export interface NextMeetingConfirmInput {
  meetingId: string;
  day: string;
  startMinute: number;
  lengthMinutes: number;
  confirmed: true;
}

export interface NextMeetingConfirmed {
  eventId: string;
  day: string;
  startsAt: string;
  endsAt: string;
  alreadyAdded: boolean;
}

export interface NextMeetingDayOption {
  day: string;
  added: boolean;
  itemTitle: string | null;
  startMinute: number | null;
}

/**
 * Strictly gates Next-Meeting Calendar Block card:
 * recorder-only, non-viewer, published minutes present, and session/module healthy.
 */
export function canShowNextMeetingCard(input: {
  isRecorder: boolean;
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  isModuleDisabled?: boolean;
  isNotFound?: boolean;
  isAuthError?: boolean;
}): boolean {
  if (!input.isRecorder) return false;
  if (input.role === 'viewer') return false;
  if (!input.hasPublishedMinutes) return false;
  if (input.resultsRestricted) return false;
  if (input.accessRevoked) return false;
  if (input.isModuleDisabled || input.isNotFound || input.isAuthError) return false;
  return true;
}

/** Formats minutes after midnight (`0..1435`) as zero-padded `HH:MM`. */
export function formatNextMeetingClock(minute: number): string {
  const safe = Number.isFinite(minute)
    ? Math.max(0, Math.min(24 * 60 - NEXT_MEETING_STEP, Math.trunc(minute)))
    : 9 * 60;
  const hh = String(Math.floor(safe / 60)).padStart(2, '0');
  const mm = String(safe % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Parses `HH:MM` (24-hour clock, `00:00`..`23:59`) into minutes after midnight snapped to
 * `NEXT_MEETING_STEP` (5 minutes), clamped to `23:55`. Returns `null` on invalid input.
 */
export function parseNextMeetingClockToMinute(value: string): number | null {
  const match = SLICE3U_TIME_RE.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  const snapped = Math.round((hours * 60 + mins) / NEXT_MEETING_STEP) * NEXT_MEETING_STEP;
  return Math.max(0, Math.min(24 * 60 - NEXT_MEETING_STEP, snapped));
}

/** Shifts a start minute by `deltaMinutes`, snapped to 5-minute steps and clamped to `[0, 1435]`. */
export function shiftNextMeetingMinute(minute: number, deltaMinutes: number): number {
  const base = Number.isFinite(minute) ? minute : 9 * 60;
  const snapped = Math.round((base + deltaMinutes) / NEXT_MEETING_STEP) * NEXT_MEETING_STEP;
  return Math.max(0, Math.min(24 * 60 - NEXT_MEETING_STEP, snapped));
}

/** Resolves the displayed day options: published-minutes candidates take precedence over calendar free-day suggestions. */
export function resolveNextMeetingOptions(status: NextMeetingStatus): {
  suggested: boolean;
  options: NextMeetingDayOption[];
} {
  if (status.candidates.length > 0) {
    return {
      suggested: false,
      options: status.candidates.map((c) => ({
        day: c.day,
        added: c.added,
        itemTitle: c.itemTitle,
        startMinute: null,
      })),
    };
  }
  return {
    suggested: true,
    options: status.suggestions.map((s) => ({
      day: s.day,
      added: s.added,
      itemTitle: null,
      startMinute: s.startMinute,
    })),
  };
}

/**
 * Extracts clean, deduplicated open published action-item titles for the calendar-disconnected /
 * offline plain-text agenda fallback (capped at `NEXT_MEETING_AGENDA_MAX`, zero raw UUIDs).
 */
export function extractPublishedOpenAgendaItems(
  results: MeetingResults | null | undefined,
): string[] {
  if (!results || !Array.isArray(results.items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of results.items) {
    if (out.length >= NEXT_MEETING_AGENDA_MAX) break;
    if (item.stage !== 'published' || item.status === 'dismissed') continue;
    const clean = cleanSlice3uInline(item.title);
    if (clean === '' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Validates and builds the strict `meetings.next.confirm` payload.
 * Requires explicit human confirmation (`confirmed === true`), valid meeting UUID,
 * real ISO day, and 5-minute aligned startMinute & lengthMinutes within contract bounds.
 */
export function buildNextMeetingConfirmPayload(input: {
  meetingId: string;
  day: string;
  startMinute: number | null;
  lengthMinutes: number;
  confirmed: boolean;
}): { ok: true; payload: NextMeetingConfirmInput } | { ok: false; reason: 'invalid-input' } {
  if (!input.confirmed) return { ok: false, reason: 'invalid-input' };
  if (!isValidUuid(input.meetingId)) return { ok: false, reason: 'invalid-input' };
  const day = input.day.trim();
  if (!isRealIsoCalendarDay(day)) return { ok: false, reason: 'invalid-input' };
  if (
    input.startMinute === null ||
    !Number.isInteger(input.startMinute) ||
    input.startMinute < 0 ||
    input.startMinute > 24 * 60 - NEXT_MEETING_STEP ||
    input.startMinute % NEXT_MEETING_STEP !== 0
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (
    !Number.isInteger(input.lengthMinutes) ||
    input.lengthMinutes < NEXT_MEETING_LENGTH_MIN ||
    input.lengthMinutes > NEXT_MEETING_LENGTH_MAX ||
    input.lengthMinutes % NEXT_MEETING_STEP !== 0
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId: input.meetingId,
      day,
      startMinute: input.startMinute,
      lengthMinutes: input.lengthMinutes,
      confirmed: true,
    },
  };
}

export function sanitizeNextMeetingStatus(
  raw: unknown,
  fallbackMeetingId: string,
): NextMeetingStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;

  const candidates: NextMeetingCandidate[] = [];
  if (Array.isArray(obj.candidates)) {
    for (const entry of obj.candidates) {
      if (candidates.length >= NEXT_MEETING_CANDIDATES_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const day = typeof rec.day === 'string' ? rec.day.trim() : '';
      if (!isRealIsoCalendarDay(day)) continue;
      const itemTitle = typeof rec.itemTitle === 'string' ? rec.itemTitle.trim() : '';
      candidates.push({ day, itemTitle, added: rec.added === true });
    }
  }

  const suggestions: NextMeetingSuggestion[] = [];
  if (Array.isArray(obj.suggestions)) {
    for (const entry of obj.suggestions) {
      if (suggestions.length >= NEXT_MEETING_FREE_DAYS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const day = typeof rec.day === 'string' ? rec.day.trim() : '';
      if (!isRealIsoCalendarDay(day)) continue;
      const rawStart =
        typeof rec.startMinute === 'number' && Number.isFinite(rec.startMinute)
          ? Math.trunc(rec.startMinute)
          : 9 * 60;
      const startMinute = Math.max(0, Math.min(24 * 60 - NEXT_MEETING_STEP, rawStart));
      suggestions.push({ day, startMinute, added: rec.added === true });
    }
  }

  const rawStart =
    typeof obj.startMinute === 'number' && Number.isFinite(obj.startMinute)
      ? Math.trunc(obj.startMinute)
      : 9 * 60;
  const startMinute = Math.max(0, Math.min(24 * 60 - NEXT_MEETING_STEP, rawStart));

  const rawLength =
    typeof obj.lengthMinutes === 'number' && Number.isFinite(obj.lengthMinutes)
      ? Math.trunc(obj.lengthMinutes)
      : 60;
  const lengthMinutes = Math.max(
    NEXT_MEETING_LENGTH_MIN,
    Math.min(NEXT_MEETING_LENGTH_MAX, rawLength),
  );

  const title =
    typeof obj.title === 'string' ? obj.title.trim().slice(0, NEXT_MEETING_TITLE_MAX) : '';

  const agenda: string[] = [];
  if (Array.isArray(obj.agenda)) {
    for (const entry of obj.agenda) {
      if (agenda.length >= NEXT_MEETING_AGENDA_MAX) break;
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (trimmed !== '') agenda.push(trimmed);
    }
  }

  return {
    meetingId,
    candidates,
    suggestions,
    startMinute,
    lengthMinutes,
    title,
    agenda,
  };
}

export function sanitizeNextMeetingConfirmed(raw: unknown): NextMeetingConfirmed | null {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!obj) return null;
  const eventId = typeof obj.eventId === 'string' && isValidUuid(obj.eventId) ? obj.eventId : null;
  const day = typeof obj.day === 'string' && isRealIsoCalendarDay(obj.day.trim()) ? obj.day.trim() : null;
  const startsAt = typeof obj.startsAt === 'string' && obj.startsAt.trim() !== '' ? obj.startsAt.trim() : null;
  const endsAt = typeof obj.endsAt === 'string' && obj.endsAt.trim() !== '' ? obj.endsAt.trim() : null;
  if (!eventId || !day || !startsAt || !endsAt) return null;
  return {
    eventId,
    day,
    startsAt,
    endsAt,
    alreadyAdded: obj.alreadyAdded === true,
  };
}

/**
 * Formats a plain-text next-meeting invite (title, day + time, and open items agenda) for manual
 * copy/share. Strips raw UUIDs and em dashes.
 */
export function formatNextMeetingInviteText(input: {
  title: string;
  dayLabel: string;
  minute: number;
  agendaTitle: string;
  agenda: readonly string[];
}): string {
  const cleanTitle = cleanSlice3uInline(input.title);
  const cleanDay = cleanSlice3uInline(input.dayLabel);
  const timeStr = formatNextMeetingClock(input.minute);
  const bullets = input.agenda
    .map((item) => cleanSlice3uInline(item))
    .filter((item) => item !== '')
    .slice(0, NEXT_MEETING_AGENDA_MAX)
    .map((item) => `- ${item}`);
  const header = [cleanTitle, cleanDay !== '' ? `${cleanDay} ${timeStr}` : timeStr]
    .filter((line) => line !== '')
    .join('\n');
  if (bullets.length === 0) return header;
  return [header, '', cleanSlice3uInline(input.agendaTitle), ...bullets].join('\n');
}

/**
 * Plain-text open-items agenda fallback when calendar is disconnected or no slot is available.
 * Strips raw UUIDs and em dashes.
 */
export function formatNextMeetingOpenItemsFallbackText(input: {
  title: string;
  agendaTitle: string;
  agenda: readonly string[];
}): string {
  const cleanTitle = cleanSlice3uInline(input.title);
  const bullets = input.agenda
    .map((item) => cleanSlice3uInline(item))
    .filter((item) => item !== '')
    .slice(0, NEXT_MEETING_AGENDA_MAX)
    .map((item) => `- ${item}`);
  if (cleanTitle === '' && bullets.length === 0) return '';
  if (cleanTitle === '') return [cleanSlice3uInline(input.agendaTitle), ...bullets].join('\n');
  if (bullets.length === 0) return cleanTitle;
  return [cleanTitle, '', cleanSlice3uInline(input.agendaTitle), ...bullets].join('\n');
}

// --- Meeting-Level Pre-Meeting Context Brief ---

export interface MeetingBriefDeal {
  id: string;
  title: string;
  stage: string;
  amount: string | null;
  expectedClose: string | null;
}

export interface MeetingBriefMoneyTotal {
  currency: string;
  amount: string;
}

export interface MeetingBriefSupplierBill {
  id: string;
  number: string;
  date: string;
  total: string;
  currency: string;
  paid: boolean;
}

export interface MeetingBriefSupplier {
  partyId: string;
  payableCount: number;
  payableTotals: MeetingBriefMoneyTotal[];
  omittedCurrencyCount: number;
  oldestPayableDate: string | null;
  recentBills: MeetingBriefSupplierBill[];
}

export interface MeetingBriefReceivableInvoice {
  id: string;
  number: string;
  issuedOn: string;
  dueOn: string;
  total: string;
  currency: string;
  status: 'paid' | 'open' | 'overdue';
}

export interface MeetingBriefReceivable {
  partyId: string;
  openCount: number;
  overdueCount: number;
  openTotals: MeetingBriefMoneyTotal[];
  overdueTotals: MeetingBriefMoneyTotal[];
  omittedCurrencyCount: number;
  oldestOverdueDate: string | null;
  lastPaidDate: string | null;
  recentInvoices: MeetingBriefReceivableInvoice[];
}

export interface MeetingBriefSignContract {
  id: string;
  title: string;
  status: 'sent' | 'in_progress' | 'completed';
  signedCount: number;
  signerCount: number;
  expiresAt: string | null;
  completedAt: string | null;
}

export interface MeetingBriefSignObligationItem {
  id: string;
  title: string;
  dueDate: string | null;
  overdue: boolean;
}

export interface MeetingBriefSignObligation {
  envelopeId: string;
  title: string;
  expiryDate: string | null;
  renewalNoticeDate: string | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  pendingCount: number;
  overdueCount: number;
  pendingItems: MeetingBriefSignObligationItem[];
}

export interface MeetingBriefSign {
  partyId: string;
  contracts: MeetingBriefSignContract[];
  obligations: MeetingBriefSignObligation[];
}

export interface MeetingBriefFacts {
  previous: { meetingId: string; title: string; startedAt: string } | null;
  decisions: string[];
  items: SeriesOpenItem[];
  customer: { partyId: string; name: string } | null;
  deals: MeetingBriefDeal[];
  supplier: MeetingBriefSupplier | null;
  receivable: MeetingBriefReceivable | null;
  sign: MeetingBriefSign | null;
  empty: boolean;
  omitted?: { decisions: number; items: number; moreDeals: boolean };
}

export type MeetingBriefStatus = MeetingAskStatus;

export interface MeetingBriefSentence {
  text: string;
  facts: number[];
}

export interface MeetingBriefAnswer {
  state: (typeof BRIEF_STATES)[number];
  errorCode: string | null;
  sentences: MeetingBriefSentence[];
  dropped: number;
  factsKey?: string;
}

export type MeetingBriefLineKind =
  | 'decision'
  | 'item'
  | 'deal'
  | 'supplier_payable'
  | 'supplier_bill'
  | 'customer_receivable'
  | 'customer_invoice'
  | 'sign_contract'
  | 'sign_obligation';

export interface MeetingBriefLine {
  n: number;
  kind: MeetingBriefLineKind;
  text: string;
  // The title a person typed, as it sits in `text` (an open item, a deal, an eSign contract, a confirmed obligation): the mirror of the contract's `BriefLine.title`.
  title?: string;
  source:
    | { type: 'meeting'; id: string }
    | { type: 'deal'; id: string }
    | { type: 'supplier'; id: string }
    | { type: 'receivable'; id: string }
    | { type: 'envelope'; id: string };
}

/** Pre-Meeting Context Brief requires a non-viewer member and healthy session/module access. */
export function canViewMeetingBrief(input: {
  role: OrgRole;
  accessRevoked: boolean;
  isModuleDisabled?: boolean;
  isNotFound?: boolean;
  isAuthError?: boolean;
}): boolean {
  if (input.role === 'viewer') return false;
  if (input.accessRevoked) return false;
  if (input.isModuleDisabled || input.isNotFound || input.isAuthError) return false;
  return true;
}

/**
 * Pure string-only decimal grouping matching server `groupedAmount` (zero JS float arithmetic):
 * groups integer digits with `.`, strips all-zero fractional parts, and formats non-zero fractions with `,`.
 */
export function groupedMoneyAmount(amount: string): string {
  const trimmed = amount.trim();
  const [whole = '0', fraction = ''] = trimmed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return /^0*$/.test(fraction) ? grouped : `${grouped},${fraction}`;
}

/** Formats a decimal-string money amount and currency code safely with zero float arithmetic. */
export function formatBriefMoneyDisplay(amount: string, currency = 'VND'): string {
  const cleanCurrency = cleanSlice3uInline(currency).slice(0, 10) || 'VND';
  return `${groupedMoneyAmount(amount)} ${cleanCurrency}`;
}

function isBriefWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

// Hermes-safe classifier mirroring `packages/kernel-contract/src/meeting-brief.ts` `oneLine`
// (brief-only; `flattenDigestText` stays untouched for `meeting-digest.ts` parity).
function isBriefStrippedCodePoint(code: number): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code >= 0xe0100 && code <= 0xe01ef) return true;
  if (code >= 0xfe00 && code <= 0xfe0f) return true;
  return (
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

function flattenBriefText(value: unknown, maxCodePoints: number): string {
  if (typeof value !== 'string' || typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) {
    return '';
  }
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0 || value.length === 0) return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (isBriefWhitespace(code)) {
      out += ' ';
      continue;
    }
    if (!isBriefStrippedCodePoint(code)) {
      out += ch;
    }
  }
  const normalized = out.normalize('NFC').replace(/ +/g, ' ').trim();
  if (normalized.length === 0) return '';
  return Array.from(normalized).slice(0, limit).join('');
}

/**
 * Builds the numbered fact lines of `MeetingBriefFacts` in the exact server order and wording
 * so `meetingBriefPageFactsKey` matches server `factsKey` byte-for-byte.
 */
export function buildMeetingBriefLines(facts: MeetingBriefFacts | null | undefined): MeetingBriefLine[] {
  if (!facts) return [];
  const lines: Array<Omit<MeetingBriefLine, 'n'>> = [];

  if (facts.previous) {
    const source: MeetingBriefLine['source'] = { type: 'meeting', id: facts.previous.meetingId };
    for (const decision of facts.decisions) {
      lines.push({
        kind: 'decision',
        text: `Decision of the last meeting: ${flattenBriefText(decision, DIGEST_LINE_TEXT_MAX)}`,
        source,
      });
    }
    for (const item of facts.items) {
      const owner = flattenBriefText(digestItemOwner(item), DIGEST_OWNER_MAX);
      const rawDue = digestItemDueDate(item);
      const due = rawDue !== null ? flattenBriefText(rawDue, 60) : '';
      const rawStatus = typeof item.taskStatus === 'string' ? item.taskStatus : null;
      const mappedStatus =
        rawStatus !== null && Object.hasOwn(DIGEST_STATUS_TEXT, rawStatus)
          ? DIGEST_STATUS_TEXT[rawStatus]
          : undefined;
      const statusText = mappedStatus ?? (rawStatus !== null ? flattenBriefText(rawStatus, 40) : '');
      const parts = [
        item.assigned ? 'accepted as a task' : 'not given to anyone yet',
        ...(owner !== '' ? [`owner: ${owner}`] : []),
        ...(due !== '' ? [`due: ${due}`] : []),
        ...(statusText !== '' ? [`status: ${statusText}`] : []),
      ];
      const title = flattenBriefText(item.title, DIGEST_LINE_TEXT_MAX);
      lines.push({
        kind: 'item',
        text: `Open item: ${title} (${parts.join('; ')})`,
        title,
        source,
      });
    }
  }

  const customerName = facts.customer ? flattenBriefText(facts.customer.name, DIGEST_OWNER_MAX) : '';
  const customerSuffix = customerName !== '' ? ` for ${customerName}` : '';

  for (const deal of facts.deals) {
    const expectedClose = deal.expectedClose !== null ? flattenBriefText(deal.expectedClose, 60) : '';
    const parts = [
      `stage: ${flattenBriefText(deal.stage, DIGEST_OWNER_MAX)}`,
      ...(deal.amount !== null ? [`amount: ${groupedMoneyAmount(deal.amount)} VND`] : []),
      ...(expectedClose !== '' ? [`expected close: ${expectedClose}`] : []),
    ];
    const title = flattenBriefText(deal.title, DIGEST_LINE_TEXT_MAX);
    lines.push({
      kind: 'deal',
      text: `Open deal${customerSuffix}: ${title} (${parts.join('; ')})`,
      title,
      source: { type: 'deal', id: deal.id },
    });
  }

  if (facts.supplier !== null) {
    const supplierSource: MeetingBriefLine['source'] = {
      type: 'supplier',
      id: facts.supplier.partyId,
    };
    const rawPayableCount = typeof facts.supplier.payableCount === 'number' ? facts.supplier.payableCount : 0;
    const payableCount = Number.isFinite(rawPayableCount) ? rawPayableCount : 0;
    if (rawPayableCount > 0 && facts.supplier.payableTotals.length > 0) {
      const totals = facts.supplier.payableTotals
        .map((total) => `${groupedMoneyAmount(total.amount)} ${flattenBriefText(total.currency, 10)}`)
        .join(', ');
      const omitted = Number.isFinite(facts.supplier.omittedCurrencyCount)
        ? facts.supplier.omittedCurrencyCount
        : 0;
      const oldestPayableDate =
        facts.supplier.oldestPayableDate !== null
          ? flattenBriefText(facts.supplier.oldestPayableDate, 30)
          : '';
      const parts = [
        totals,
        ...(omitted > 0
          ? [`+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`]
          : []),
        `${payableCount} unpaid ${payableCount === 1 ? 'bill' : 'bills'}`,
        ...(oldestPayableDate !== '' ? [`since ${oldestPayableDate}`] : []),
      ];
      lines.push({
        kind: 'supplier_payable',
        text: `Supplier payable${customerSuffix}: ${parts.join('; ')}`,
        source: supplierSource,
      });
    }
    for (const bill of facts.supplier.recentBills.slice(0, BRIEF_BILLS_MAX)) {
      const num = flattenBriefText(bill.number, 60);
      const date = flattenBriefText(bill.date, 30);
      const parts = [
        ...(num !== '' ? [`number: ${num}`] : []),
        ...(date !== '' ? [`date: ${date}`] : []),
        `total: ${groupedMoneyAmount(bill.total)} ${flattenBriefText(bill.currency, 10)}`,
        bill.paid ? 'paid' : 'unpaid',
      ];
      lines.push({
        kind: 'supplier_bill',
        text: `Recent supplier bill${customerSuffix}: ${parts.join('; ')}`,
        source: supplierSource,
      });
    }
  }

  if (facts.receivable !== null) {
    const receivableSource: MeetingBriefLine['source'] = {
      type: 'receivable',
      id: facts.receivable.partyId,
    };
    const rawOpenCount = typeof facts.receivable.openCount === 'number' ? facts.receivable.openCount : 0;
    const openCount = Number.isFinite(rawOpenCount) ? rawOpenCount : 0;
    const overdueCount = Number.isFinite(facts.receivable.overdueCount)
      ? facts.receivable.overdueCount
      : 0;
    if (rawOpenCount > 0 && facts.receivable.openTotals.length > 0) {
      const totals = facts.receivable.openTotals
        .map((total) => `${groupedMoneyAmount(total.amount)} ${flattenBriefText(total.currency, 10)}`)
        .join(', ');
      const omitted = Number.isFinite(facts.receivable.omittedCurrencyCount)
        ? facts.receivable.omittedCurrencyCount
        : 0;
      const overdueTotals =
        overdueCount > 0 && facts.receivable.overdueTotals.length > 0
          ? `overdue: ${facts.receivable.overdueTotals
              .map((total) => `${groupedMoneyAmount(total.amount)} ${flattenBriefText(total.currency, 10)}`)
              .join(', ')}`
          : null;
      const oldestOverdueDate =
        facts.receivable.oldestOverdueDate !== null
          ? flattenBriefText(facts.receivable.oldestOverdueDate, 30)
          : '';
      const lastPaidDate =
        facts.receivable.lastPaidDate !== null
          ? flattenBriefText(facts.receivable.lastPaidDate, 30)
          : '';
      const parts = [
        totals,
        ...(omitted > 0
          ? [`+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`]
          : []),
        `${openCount} open ${openCount === 1 ? 'invoice' : 'invoices'}`,
        ...(overdueCount > 0 ? [`${overdueCount} overdue`] : []),
        ...(overdueTotals !== null ? [overdueTotals] : []),
        ...(oldestOverdueDate !== '' ? [`oldest overdue due: ${oldestOverdueDate}`] : []),
        ...(lastPaidDate !== '' ? [`last paid: ${lastPaidDate}`] : []),
      ];
      lines.push({
        kind: 'customer_receivable',
        text: `Customer receivable${customerSuffix}: ${parts.join('; ')}`,
        source: receivableSource,
      });
    }
    for (const inv of facts.receivable.recentInvoices.slice(0, BRIEF_INVOICES_MAX)) {
      const num = flattenBriefText(inv.number, 60);
      const issuedOn = flattenBriefText(inv.issuedOn, 30);
      const dueOn = flattenBriefText(inv.dueOn, 30);
      const status = flattenBriefText(inv.status, 30);
      const parts = [
        ...(num !== '' ? [`number: ${num}`] : []),
        ...(issuedOn !== '' ? [`issued: ${issuedOn}`] : []),
        ...(dueOn !== '' ? [`due: ${dueOn}`] : []),
        `total: ${groupedMoneyAmount(inv.total)} ${flattenBriefText(inv.currency, 10)}`,
        ...(status !== '' ? [status] : []),
      ];
      lines.push({
        kind: 'customer_invoice',
        text: `Recent sales invoice${customerSuffix}: ${parts.join('; ')}`,
        source: receivableSource,
      });
    }
  }

  if (facts.sign !== null) {
    for (const contract of facts.sign.contracts.slice(0, BRIEF_CONTRACTS_MAX)) {
      const statusText =
        contract.status === 'in_progress' ? 'in progress' : flattenBriefText(contract.status, 30);
      const expiresDate =
        contract.expiresAt !== null && contract.status !== 'completed'
          ? vnDateOfInstant(contract.expiresAt)
          : '';
      const completedDate =
        contract.completedAt !== null && contract.status === 'completed'
          ? vnDateOfInstant(contract.completedAt)
          : '';
      const parts = [
        ...(statusText !== '' ? [statusText] : []),
        `signed: ${contract.signedCount} of ${contract.signerCount}`,
        ...(expiresDate !== '' ? [`expires: ${expiresDate}`] : []),
        ...(completedDate !== '' ? [`completed: ${completedDate}`] : []),
      ];
      const title = flattenBriefText(contract.title, DIGEST_LINE_TEXT_MAX);
      lines.push({
        kind: 'sign_contract',
        text: `eSign contract${customerSuffix}: ${title} (${parts.join('; ')})`,
        title,
        source: { type: 'envelope', id: contract.id },
      });
    }
    for (const obl of facts.sign.obligations.slice(0, BRIEF_OBLIGATIONS_MAX)) {
      const parts: string[] = [];
      if (obl.contractValue !== null) {
        parts.push(`value: ${groupedMoneyAmount(obl.contractValue)} ${flattenBriefText(obl.currency, 10)}`);
      }
      const expiryDate = obl.expiryDate !== null ? flattenBriefText(obl.expiryDate, 30) : '';
      if (expiryDate !== '') {
        parts.push(`expires: ${expiryDate}`);
      }
      const renewalNoticeDate =
        obl.renewalNoticeDate !== null ? flattenBriefText(obl.renewalNoticeDate, 30) : '';
      if (renewalNoticeDate !== '') {
        parts.push(`renewal notice: ${renewalNoticeDate}`);
      }
      if (obl.autoRenew) {
        parts.push('auto-renew');
      }
      if (obl.pendingCount > 0) {
        parts.push(
          `${obl.pendingCount} pending ${obl.pendingCount === 1 ? 'obligation' : 'obligations'}${obl.overdueCount > 0 ? ` (${obl.overdueCount} overdue)` : ''}`,
        );
      }
      for (const item of obl.pendingItems.slice(0, BRIEF_SIGN_OBLIGATION_ITEMS_MAX)) {
        const itemDue = item.dueDate !== null ? flattenBriefText(item.dueDate, 30) : '';
        const due = itemDue !== '' ? ` due ${itemDue}${item.overdue ? ' overdue' : ''}` : '';
        parts.push(`${flattenBriefText(item.title, DIGEST_OWNER_MAX)}${due}`);
      }
      const title = flattenBriefText(obl.title, DIGEST_LINE_TEXT_MAX);
      lines.push({
        kind: 'sign_obligation',
        text: `Confirmed obligation${customerSuffix}: ${title} (${parts.length > 0 ? parts.join('; ') : 'confirmed'})`,
        title,
        source: { type: 'envelope', id: obl.envelopeId },
      });
    }
  }

  return lines.slice(0, BRIEF_LINES_MAX).map((line, index) => ({ ...line, n: index + 1 }));
}

/** Computes the exact 16-hex `factsKey` for a loaded `MeetingBriefFacts` snapshot. */
export function meetingBriefPageFactsKey(facts: MeetingBriefFacts | null | undefined): string {
  const lines = buildMeetingBriefLines(facts);
  return digestFactsKeyOf(lines.map((line) => line.text));
}

/**
 * True ONLY when Vy's recap is `written`, has at least one sentence, carries a `factsKey`,
 * and matches the currently displayed `pageKey` (strictly rejecting stale or unkeyed recaps).
 */
export function isMeetingBriefAnswerFresh(
  answer: MeetingBriefAnswer | null | undefined,
  pageKey: string,
): answer is MeetingBriefAnswer {
  return (
    answer !== null &&
    answer !== undefined &&
    answer.state === 'written' &&
    answer.sentences.length > 0 &&
    typeof answer.factsKey === 'string' &&
    answer.factsKey === pageKey
  );
}

/** Resolves whether the optional Vy recap button is hidden (`off`), blocked, or ready (`null`). */
export function meetingBriefBlockedReason(
  status: MeetingBriefStatus | null | undefined,
  aiEnabled: boolean,
): 'off' | 'forbidden' | 'paused' | 'budget' | null {
  if (!aiEnabled) return 'off';
  if (!status) return 'off';
  if (status.enabled) return null;
  if (status.reason === 'off') return 'off';
  if (status.reason === 'forbidden') return 'forbidden';
  if (status.reason === 'paused') return 'paused';
  if (status.reason === 'budget') return 'budget';
  return 'off';
}

export function briefRunErrorCodeKey(
  code: string | null | undefined,
):
  | 'meetings.detail.brief.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.brief.codes.AI_STOPPED'
  | 'meetings.detail.brief.codes.BRIEF_TIMEOUT'
  | 'meetings.detail.brief.codes.BRIEF_FAILED'
  | 'meetings.detail.brief.codes.BRIEF_UNPARSABLE'
  | 'meetings.detail.brief.codes.BRIEF_TOO_LONG'
  | 'meetings.detail.brief.codes.BRIEF_NOTHING'
  | 'meetings.detail.brief.codes.BRIEF_BUSY'
  | 'meetings.detail.brief.codes.default' {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.brief.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.brief.codes.AI_STOPPED';
    case 'BRIEF_TIMEOUT':
      return 'meetings.detail.brief.codes.BRIEF_TIMEOUT';
    case 'BRIEF_FAILED':
      return 'meetings.detail.brief.codes.BRIEF_FAILED';
    case 'BRIEF_UNPARSABLE':
      return 'meetings.detail.brief.codes.BRIEF_UNPARSABLE';
    case 'BRIEF_TOO_LONG':
      return 'meetings.detail.brief.codes.BRIEF_TOO_LONG';
    case 'BRIEF_NOTHING':
      return 'meetings.detail.brief.codes.BRIEF_NOTHING';
    case 'BRIEF_BUSY':
      return 'meetings.detail.brief.codes.BRIEF_BUSY';
    default:
      return 'meetings.detail.brief.codes.default';
  }
}

export function buildMeetingBriefTargetInput(
  meetingId: string,
): { ok: true; payload: { meetingId: string; agendaId: null } } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(meetingId)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { meetingId, agendaId: null } };
}

function sanitizeBriefMoneyTotals(raw: unknown): MeetingBriefMoneyTotal[] {
  if (!Array.isArray(raw)) return [];
  const out: MeetingBriefMoneyTotal[] = [];
  for (const entry of raw) {
    if (out.length >= BRIEF_PAYABLE_CURRENCIES_MAX) break;
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const currency = typeof rec.currency === 'string' ? rec.currency.trim().slice(0, 10) : '';
    const amount = typeof rec.amount === 'string' ? rec.amount.trim() : '';
    if (currency === '' || !SLICE3U_DECIMAL_RE.test(amount)) continue;
    out.push({ currency, amount });
  }
  return out;
}

function sanitizeBriefSeriesItem(raw: unknown): SeriesOpenItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  if (!id || title === '') return null;
  const who = typeof rec.who === 'string' ? rec.who : '';
  const whoUserId =
    typeof rec.whoUserId === 'string' && isValidUuid(rec.whoUserId) ? rec.whoUserId : null;
  const when = typeof rec.when === 'string' ? rec.when : '';
  const whenDate =
    typeof rec.whenDate === 'string' && isRealIsoCalendarDay(rec.whenDate.trim())
      ? rec.whenDate.trim()
      : null;
  const taskStatus =
    typeof rec.taskStatus === 'string' && rec.taskStatus in DIGEST_STATUS_TEXT
      ? (rec.taskStatus as SeriesOpenItem['taskStatus'])
      : null;
  const due = typeof rec.due === 'string' && rec.due.trim() !== '' ? rec.due.trim() : null;
  const assigneeSeat = typeof rec.assigneeSeat === 'string' ? rec.assigneeSeat : null;
  return {
    id,
    title,
    who,
    whoUserId,
    assigneeSeat,
    when,
    whenDate,
    assigned: rec.assigned === true,
    taskStatus,
    due,
    ...(rec.whoMoved === true ? { whoMoved: true } : {}),
    ...(rec.taskHidden === true ? { taskHidden: true } : {}),
  };
}

export function sanitizeMeetingBriefFacts(raw: unknown): MeetingBriefFacts {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  let previous: MeetingBriefFacts['previous'] = null;
  if (obj.previous && typeof obj.previous === 'object') {
    const prev = obj.previous as Record<string, unknown>;
    if (
      typeof prev.meetingId === 'string' &&
      isValidUuid(prev.meetingId) &&
      typeof prev.title === 'string' &&
      typeof prev.startedAt === 'string'
    ) {
      previous = {
        meetingId: prev.meetingId,
        title: prev.title.trim(),
        startedAt: prev.startedAt.trim(),
      };
    }
  }

  const decisions: string[] = [];
  if (Array.isArray(obj.decisions)) {
    for (const d of obj.decisions) {
      if (decisions.length >= BRIEF_DECISIONS_MAX) break;
      if (typeof d === 'string' && d.trim() !== '') decisions.push(d.trim());
    }
  }

  const items: SeriesOpenItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (items.length >= BRIEF_ITEMS_MAX) break;
      const sanitized = sanitizeBriefSeriesItem(entry);
      if (sanitized) items.push(sanitized);
    }
  }

  let customer: MeetingBriefFacts['customer'] = null;
  if (obj.customer && typeof obj.customer === 'object') {
    const cust = obj.customer as Record<string, unknown>;
    if (
      typeof cust.partyId === 'string' &&
      isValidUuid(cust.partyId) &&
      typeof cust.name === 'string'
    ) {
      customer = { partyId: cust.partyId, name: cust.name.trim() };
    }
  }

  const deals: MeetingBriefDeal[] = [];
  if (Array.isArray(obj.deals)) {
    for (const entry of obj.deals) {
      if (deals.length >= BRIEF_DEALS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      if (!id || title === '') continue;
      const stage = typeof rec.stage === 'string' ? rec.stage.trim() : '';
      const amount =
        typeof rec.amount === 'string' && SLICE3U_DECIMAL_RE.test(rec.amount.trim())
          ? rec.amount.trim()
          : null;
      const expectedClose =
        typeof rec.expectedClose === 'string' && rec.expectedClose.trim() !== ''
          ? rec.expectedClose.trim()
          : null;
      deals.push({ id, title, stage, amount, expectedClose });
    }
  }

  let supplier: MeetingBriefSupplier | null = null;
  if (obj.supplier && typeof obj.supplier === 'object') {
    const sup = obj.supplier as Record<string, unknown>;
    if (typeof sup.partyId === 'string' && isValidUuid(sup.partyId)) {
      const recentBills: MeetingBriefSupplierBill[] = [];
      if (Array.isArray(sup.recentBills)) {
        for (const entry of sup.recentBills) {
          if (recentBills.length >= BRIEF_BILLS_MAX) break;
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
          const date = typeof rec.date === 'string' && isRealIsoCalendarDay(rec.date.trim()) ? rec.date.trim() : null;
          const total =
            typeof rec.total === 'string' && SLICE3U_DECIMAL_RE.test(rec.total.trim())
              ? rec.total.trim()
              : null;
          const currency = typeof rec.currency === 'string' ? rec.currency.trim().slice(0, 10) : '';
          if (!id || !date || !total || currency === '') continue;
          recentBills.push({
            id,
            number: typeof rec.number === 'string' ? rec.number.trim().slice(0, 100) : '',
            date,
            total,
            currency,
            paid: rec.paid === true,
          });
        }
      }
      supplier = {
        partyId: sup.partyId,
        payableCount: asNonNegativeInt(sup.payableCount),
        payableTotals: sanitizeBriefMoneyTotals(sup.payableTotals),
        omittedCurrencyCount: asNonNegativeInt(sup.omittedCurrencyCount),
        oldestPayableDate:
          typeof sup.oldestPayableDate === 'string' && isRealIsoCalendarDay(sup.oldestPayableDate.trim())
            ? sup.oldestPayableDate.trim()
            : null,
        recentBills,
      };
    }
  }

  let receivable: MeetingBriefReceivable | null = null;
  if (obj.receivable && typeof obj.receivable === 'object') {
    const recv = obj.receivable as Record<string, unknown>;
    if (typeof recv.partyId === 'string' && isValidUuid(recv.partyId)) {
      const recentInvoices: MeetingBriefReceivableInvoice[] = [];
      if (Array.isArray(recv.recentInvoices)) {
        for (const entry of recv.recentInvoices) {
          if (recentInvoices.length >= BRIEF_INVOICES_MAX) break;
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
          const issuedOn =
            typeof rec.issuedOn === 'string' && isRealIsoCalendarDay(rec.issuedOn.trim())
              ? rec.issuedOn.trim()
              : null;
          const dueOn =
            typeof rec.dueOn === 'string' && isRealIsoCalendarDay(rec.dueOn.trim())
              ? rec.dueOn.trim()
              : null;
          const total =
            typeof rec.total === 'string' && SLICE3U_DECIMAL_RE.test(rec.total.trim())
              ? rec.total.trim()
              : null;
          const currency = typeof rec.currency === 'string' ? rec.currency.trim().slice(0, 10) : '';
          const status =
            typeof rec.status === 'string' && BRIEF_INVOICE_STATUSES_SET.has(rec.status)
              ? (rec.status as MeetingBriefReceivableInvoice['status'])
              : null;
          if (!id || !issuedOn || !dueOn || !total || currency === '' || !status) continue;
          recentInvoices.push({
            id,
            number: typeof rec.number === 'string' ? rec.number.trim().slice(0, 100) : '',
            issuedOn,
            dueOn,
            total,
            currency,
            status,
          });
        }
      }
      receivable = {
        partyId: recv.partyId,
        openCount: asNonNegativeInt(recv.openCount),
        overdueCount: asNonNegativeInt(recv.overdueCount),
        openTotals: sanitizeBriefMoneyTotals(recv.openTotals),
        overdueTotals: sanitizeBriefMoneyTotals(recv.overdueTotals),
        omittedCurrencyCount: asNonNegativeInt(recv.omittedCurrencyCount),
        oldestOverdueDate:
          typeof recv.oldestOverdueDate === 'string' && isRealIsoCalendarDay(recv.oldestOverdueDate.trim())
            ? recv.oldestOverdueDate.trim()
            : null,
        lastPaidDate:
          typeof recv.lastPaidDate === 'string' && isRealIsoCalendarDay(recv.lastPaidDate.trim())
            ? recv.lastPaidDate.trim()
            : null,
        recentInvoices,
      };
    }
  }

  let sign: MeetingBriefSign | null = null;
  if (obj.sign && typeof obj.sign === 'object') {
    const sgn = obj.sign as Record<string, unknown>;
    if (typeof sgn.partyId === 'string' && isValidUuid(sgn.partyId)) {
      const contracts: MeetingBriefSignContract[] = [];
      if (Array.isArray(sgn.contracts)) {
        for (const entry of sgn.contracts) {
          if (contracts.length >= BRIEF_CONTRACTS_MAX) break;
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
          const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 300) : '';
          const status =
            typeof rec.status === 'string' && BRIEF_SIGN_STATUSES_SET.has(rec.status)
              ? (rec.status as MeetingBriefSignContract['status'])
              : null;
          if (!id || title === '' || !status) continue;
          contracts.push({
            id,
            title,
            status,
            signedCount: asNonNegativeInt(rec.signedCount),
            signerCount: asNonNegativeInt(rec.signerCount),
            expiresAt: typeof rec.expiresAt === 'string' && rec.expiresAt.trim() !== '' ? rec.expiresAt.trim() : null,
            completedAt:
              typeof rec.completedAt === 'string' && rec.completedAt.trim() !== ''
                ? rec.completedAt.trim()
                : null,
          });
        }
      }

      const obligations: MeetingBriefSignObligation[] = [];
      if (Array.isArray(sgn.obligations)) {
        for (const entry of sgn.obligations) {
          if (obligations.length >= BRIEF_OBLIGATIONS_MAX) break;
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const envelopeId =
            typeof rec.envelopeId === 'string' && isValidUuid(rec.envelopeId) ? rec.envelopeId : null;
          const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 300) : '';
          const currency = typeof rec.currency === 'string' ? rec.currency.trim().slice(0, 10) : '';
          if (!envelopeId || title === '' || currency === '') continue;
          const pendingItems: MeetingBriefSignObligationItem[] = [];
          if (Array.isArray(rec.pendingItems)) {
            for (const pEntry of rec.pendingItems) {
              if (pendingItems.length >= BRIEF_SIGN_OBLIGATION_ITEMS_MAX) break;
              if (!pEntry || typeof pEntry !== 'object') continue;
              const pRec = pEntry as Record<string, unknown>;
              const id = typeof pRec.id === 'string' ? pRec.id.trim().slice(0, 80) : '';
              const pTitle = typeof pRec.title === 'string' ? pRec.title.trim().slice(0, 300) : '';
              if (id === '' || pTitle === '') continue;
              pendingItems.push({
                id,
                title: pTitle,
                dueDate:
                  typeof pRec.dueDate === 'string' && isRealIsoCalendarDay(pRec.dueDate.trim())
                    ? pRec.dueDate.trim()
                    : null,
                overdue: pRec.overdue === true,
              });
            }
          }
          obligations.push({
            envelopeId,
            title,
            expiryDate:
              typeof rec.expiryDate === 'string' && isRealIsoCalendarDay(rec.expiryDate.trim())
                ? rec.expiryDate.trim()
                : null,
            renewalNoticeDate:
              typeof rec.renewalNoticeDate === 'string' &&
              isRealIsoCalendarDay(rec.renewalNoticeDate.trim())
                ? rec.renewalNoticeDate.trim()
                : null,
            autoRenew: rec.autoRenew === true,
            contractValue:
              typeof rec.contractValue === 'string' && SLICE3U_DECIMAL_RE.test(rec.contractValue.trim())
                ? rec.contractValue.trim()
                : null,
            currency,
            pendingCount: asNonNegativeInt(rec.pendingCount),
            overdueCount: asNonNegativeInt(rec.overdueCount),
            pendingItems,
          });
        }
      }

      sign = { partyId: sgn.partyId, contracts, obligations };
    }
  }

  let omitted: MeetingBriefFacts['omitted'];
  if (obj.omitted && typeof obj.omitted === 'object') {
    const om = obj.omitted as Record<string, unknown>;
    const omittedDecisions = asNonNegativeInt(om.decisions);
    const omittedItems = asNonNegativeInt(om.items);
    const moreDeals = om.moreDeals === true;
    if (omittedDecisions > 0 || omittedItems > 0 || moreDeals) {
      omitted = { decisions: omittedDecisions, items: omittedItems, moreDeals };
    }
  }

  const computedEmpty =
    decisions.length === 0 &&
    items.length === 0 &&
    deals.length === 0 &&
    supplier === null &&
    receivable === null &&
    sign === null;

  return {
    previous,
    decisions,
    items,
    customer,
    deals,
    supplier,
    receivable,
    sign,
    empty: obj.empty === true || computedEmpty,
    ...(omitted ? { omitted } : {}),
  };
}

export function sanitizeMeetingBriefStatus(raw: unknown): MeetingBriefStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawReason = typeof obj.reason === 'string' ? obj.reason : null;
  const reason: MeetingBriefStatus['reason'] =
    rawReason === 'no_model'
      ? 'off'
      : rawReason !== null && BRIEF_STATUS_REASONS_SET.has(rawReason)
        ? (rawReason as MeetingBriefStatus['reason'])
        : null;
  const enabled = obj.enabled === true && reason === null;
  const estimate = extractOptionalFollowupEstimate(obj);
  return {
    enabled,
    reason: enabled ? null : reason,
    estimate,
  };
}

export function sanitizeMeetingBriefAnswer(raw: unknown): MeetingBriefAnswer {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const state =
    typeof obj.state === 'string' && BRIEF_STATES_SET.has(obj.state)
      ? (obj.state as MeetingBriefAnswer['state'])
      : 'failed';
  const errorCode =
    typeof obj.errorCode === 'string' && obj.errorCode.trim() !== '' ? obj.errorCode.trim() : null;
  const dropped = Math.min(100, asNonNegativeInt(obj.dropped));
  const sentences: MeetingBriefSentence[] = [];
  if (Array.isArray(obj.sentences)) {
    for (const entry of obj.sentences) {
      if (sentences.length >= BRIEF_SENTENCES_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const rawText = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (rawText === '') continue;
      const text = Array.from(rawText).slice(0, BRIEF_SENTENCE_CHARS_MAX).join('');
      const facts: number[] = [];
      if (Array.isArray(rec.facts)) {
        for (const n of rec.facts) {
          if (facts.length >= 6) break;
          if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= BRIEF_LINES_MAX) {
            facts.push(n);
          }
        }
      }
      if (facts.length === 0) continue;
      sentences.push({ text, facts });
    }
  }
  const factsKey =
    typeof obj.factsKey === 'string' && SLICE3U_FACTS_KEY_RE.test(obj.factsKey.trim())
      ? obj.factsKey.trim()
      : undefined;
  return {
    state,
    errorCode,
    sentences,
    dropped,
    ...(factsKey !== undefined ? { factsKey } : {}),
  };
}

const BRIEF_TASK_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: {
    todo: 'Chưa làm',
    in_progress: 'Đang làm',
    waiting: 'Đang chờ',
    in_review: 'Chờ duyệt',
  },
  en: {
    todo: 'To do',
    in_progress: 'In progress',
    waiting: 'Waiting',
    in_review: 'In review',
  },
};

const BRIEF_INVOICE_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: { paid: 'Đã thu', open: 'Chưa thu', overdue: 'Quá hạn' },
  en: { paid: 'Paid', open: 'Open', overdue: 'Overdue' },
};

const BRIEF_SIGN_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: { sent: 'Đã gửi', in_progress: 'Đang ký', completed: 'Đã hoàn tất' },
  en: { sent: 'Sent', in_progress: 'In progress', completed: 'Completed' },
};

export function resolveMeetingBriefItemOwnerLabel(
  item: SeriesOpenItem,
  orgMembers: readonly OrgMemberSummary[] = [],
): string {
  if (item.whoMoved === true) return '';
  if (item.whoUserId) {
    const found = orgMembers.find((m) => m.userId === item.whoUserId);
    if (found) {
      const label = cleanSlice3uInline(found.displayName?.trim() || found.email.trim());
      if (label !== '') return label;
    }
    return cleanSlice3uInline(item.who);
  }
  return cleanSlice3uInline(digestItemOwner(item));
}

/**
 * Formats deterministic `MeetingBriefFacts` into clean plain text for 1-tap Copy/Share.
 * Appends Vy's draft recap ONLY when fresh (`answer.factsKey === pageKey`), strips all raw UUIDs
 * and em dashes, and formats money decimal strings with zero float arithmetic.
 */
export function formatMeetingBriefPrepPlainText(
  facts: MeetingBriefFacts,
  options: {
    locale?: 'vi' | 'en';
    orgMembers?: readonly OrgMemberSummary[];
    vyAnswer?: MeetingBriefAnswer | null;
    meetingTitle?: string;
  } = {},
): string {
  if (facts.empty) return '';
  const lines = buildMeetingBriefLines(facts);
  if (lines.length === 0) return '';

  const locale = options.locale ?? 'vi';
  const orgMembers = options.orgMembers ?? [];
  const pageKey = digestFactsKeyOf(lines.map((line) => line.text));
  const ofKind = (kind: MeetingBriefLineKind) => lines.filter((line) => line.kind === kind);

  const headingBase = locale === 'en' ? 'Prepare for the meeting' : 'Chuẩn bị cho buổi họp';
  const cleanTitle = options.meetingTitle ? cleanSlice3uInline(options.meetingTitle) : '';
  const headerLines = [cleanTitle !== '' ? `${headingBase}: ${cleanTitle}` : headingBase];

  if (facts.previous) {
    const prevTitle = cleanSlice3uInline(facts.previous.title);
    const prevDate = formatIsoDayForLocale(facts.previous.startedAt, locale);
    if (prevTitle !== '' && prevDate !== '') {
      headerLines.push(
        locale === 'en'
          ? `From the previous meeting "${prevTitle}" on ${prevDate}`
          : `Từ buổi họp trước "${prevTitle}" ngày ${prevDate}`,
      );
    } else if (prevTitle !== '') {
      headerLines.push(prevTitle);
    }
  }

  const sections: string[] = [headerLines.join('\n')];

  if (isMeetingBriefAnswerFresh(options.vyAnswer, pageKey)) {
    const vyHeading = locale === 'en' ? 'Vy summary (draft):' : 'Vy tóm tắt (bản nháp):';
    const citePrefix = locale === 'en' ? 'Based on' : 'Căn cứ';
    const vyLines = options.vyAnswer.sentences
      .map((s) => {
        const cleanText = cleanSlice3uMultiline(s.text);
        return cleanText !== '' ? `- ${cleanText} (${citePrefix}: ${s.facts.join(', ')})` : '';
      })
      .filter((line) => line !== '');
    if (vyLines.length > 0) sections.push([vyHeading, ...vyLines].join('\n'));
  }

  const decisionLines = ofKind('decision');
  if (decisionLines.length > 0) {
    const heading =
      locale === 'en' ? 'Decided at the previous meeting:' : 'Đã chốt ở buổi trước:';
    const formatted = decisionLines.flatMap((line, idx) => {
      const rawText = facts.decisions[idx];
      if (!rawText) return [];
      const clean = cleanSlice3uMultiline(rawText);
      return clean !== '' ? [`- [${line.n}] ${clean}`] : [];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const itemLines = ofKind('item');
  if (itemLines.length > 0) {
    const heading = locale === 'en' ? 'Still open:' : 'Việc còn dở:';
    const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
    const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
    const formatted = itemLines.flatMap((line, idx) => {
      const item = facts.items[idx];
      if (!item) return [];
      const title = cleanSlice3uMultiline(item.title);
      if (title === '') return [];
      const meta: string[] = [];
      const owner = resolveMeetingBriefItemOwnerLabel(item, orgMembers);
      if (owner !== '') meta.push(owner);
      if (item.assigned) {
        if (item.taskStatus !== null) {
          meta.push(BRIEF_TASK_LABELS[locale][item.taskStatus] ?? item.taskStatus);
        }
      } else {
        meta.push(unassignedLabel);
      }
      const due = digestItemDueDate(item);
      if (due !== null) {
        const formattedDue = formatIsoDayForLocale(due, locale);
        if (formattedDue !== '') meta.push(`${duePrefix}: ${formattedDue}`);
      }
      return [meta.length > 0 ? `- [${line.n}] ${title} (${meta.join(' | ')})` : `- [${line.n}] ${title}`];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const customerName = facts.customer ? cleanSlice3uInline(facts.customer.name) : '';

  const dealLines = ofKind('deal');
  if (dealLines.length > 0) {
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Open deals (${customerName}):`
          : 'Open deals:'
        : customerName !== ''
          ? `Cơ hội đang mở (${customerName}):`
          : 'Cơ hội đang mở:';
    const closePrefix = locale === 'en' ? 'Expected close' : 'Dự kiến chốt';
    const formatted = dealLines.flatMap((line, idx) => {
      const deal = facts.deals[idx];
      if (!deal) return [];
      const title = cleanSlice3uInline(deal.title);
      if (title === '') return [];
      const meta: string[] = [];
      const stage = cleanSlice3uInline(deal.stage);
      if (stage !== '') meta.push(stage);
      if (deal.amount !== null) meta.push(formatBriefMoneyDisplay(deal.amount, 'VND'));
      if (deal.expectedClose !== null) {
        const closeDate = formatIsoDayForLocale(deal.expectedClose, locale);
        if (closeDate !== '') meta.push(`${closePrefix}: ${closeDate}`);
      }
      return [meta.length > 0 ? `- [${line.n}] ${title} (${meta.join(' | ')})` : `- [${line.n}] ${title}`];
    });
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const supplierPayable = ofKind('supplier_payable');
  const supplierBills = ofKind('supplier_bill');
  if (facts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0)) {
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Payables and recent bills (${customerName}):`
          : 'Payables and recent bills:'
        : customerName !== ''
          ? `Công nợ và hóa đơn gần nhất (${customerName}):`
          : 'Công nợ và hóa đơn gần nhất:';
    const formatted: string[] = [];
    if (supplierPayable[0]) {
      const totals = facts.supplier.payableTotals
        .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
        .join(', ');
      const omitted = facts.supplier.omittedCurrencyCount;
      const meta: string[] = [
        ...(omitted > 0
          ? [
              locale === 'en'
                ? `+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`
                : `+${omitted} loại tiền khác`,
            ]
          : []),
        locale === 'en'
          ? `${facts.supplier.payableCount} unpaid ${facts.supplier.payableCount === 1 ? 'bill' : 'bills'}`
          : `${facts.supplier.payableCount} hóa đơn chưa trả`,
      ];
      if (facts.supplier.oldestPayableDate !== null) {
        const sinceDate = formatIsoDayForLocale(facts.supplier.oldestPayableDate, locale);
        if (sinceDate !== '') meta.push(locale === 'en' ? `since ${sinceDate}` : `từ ${sinceDate}`);
      }
      const label = locale === 'en' ? 'Payable' : 'Cần trả';
      formatted.push(`- [${supplierPayable[0].n}] ${label}: ${totals} (${meta.join(' | ')})`);
    }
    for (let idx = 0; idx < supplierBills.length; idx += 1) {
      const line = supplierBills[idx];
      const bill = facts.supplier.recentBills[idx];
      if (!line || !bill) continue;
      const num =
        cleanSlice3uInline(bill.number) ||
        (locale === 'en' ? 'Bill without number' : 'Hóa đơn không số');
      const billDate = formatIsoDayForLocale(bill.date, locale);
      const statusText = bill.paid
        ? locale === 'en'
          ? 'Paid'
          : 'Đã trả'
        : locale === 'en'
          ? 'Unpaid'
          : 'Chưa trả';
      const meta = [
        ...(billDate !== '' ? [billDate] : []),
        formatBriefMoneyDisplay(bill.total, bill.currency),
        statusText,
      ];
      formatted.push(`- [${line.n}] ${num} (${meta.join(' | ')})`);
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const receivableOpen = ofKind('customer_receivable');
  const receivableInvoices = ofKind('customer_invoice');
  if (facts.receivable !== null && (receivableOpen.length > 0 || receivableInvoices.length > 0)) {
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `Receivables and recent invoices (${customerName}):`
          : 'Receivables and recent invoices:'
        : customerName !== ''
          ? `Công nợ phải thu và hóa đơn gần nhất (${customerName}):`
          : 'Công nợ phải thu và hóa đơn gần nhất:';
    const formatted: string[] = [];
    if (receivableOpen[0]) {
      const totals = facts.receivable.openTotals
        .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
        .join(', ');
      const omitted = facts.receivable.omittedCurrencyCount;
      const meta: string[] = [
        ...(omitted > 0
          ? [
              locale === 'en'
                ? `+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`
                : `+${omitted} loại tiền khác`,
            ]
          : []),
        locale === 'en'
          ? `${facts.receivable.openCount} open ${facts.receivable.openCount === 1 ? 'invoice' : 'invoices'}`
          : `${facts.receivable.openCount} hóa đơn chưa thu`,
      ];
      if (facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0) {
        const overdueTotals = facts.receivable.overdueTotals
          .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
          .join(', ');
        meta.push(
          locale === 'en'
            ? `${facts.receivable.overdueCount} overdue: ${overdueTotals}`
            : `${facts.receivable.overdueCount} quá hạn: ${overdueTotals}`,
        );
      }
      const label = locale === 'en' ? 'Receivable' : 'Phải thu';
      formatted.push(`- [${receivableOpen[0].n}] ${label}: ${totals} (${meta.join(' | ')})`);
    }
    for (let idx = 0; idx < receivableInvoices.length; idx += 1) {
      const line = receivableInvoices[idx];
      const inv = facts.receivable.recentInvoices[idx];
      if (!line || !inv) continue;
      const num =
        cleanSlice3uInline(inv.number) ||
        (locale === 'en' ? 'Invoice without number' : 'Hóa đơn không số');
      const dueDate = formatIsoDayForLocale(inv.dueOn, locale);
      const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
      const statusText = BRIEF_INVOICE_LABELS[locale][inv.status] ?? inv.status;
      const meta = [
        formatBriefMoneyDisplay(inv.total, inv.currency),
        ...(dueDate !== '' ? [`${duePrefix}: ${dueDate}`] : []),
        statusText,
      ];
      formatted.push(`- [${line.n}] ${num} (${meta.join(' | ')})`);
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  const signContracts = ofKind('sign_contract');
  const signObligations = ofKind('sign_obligation');
  if (facts.sign !== null && (signContracts.length > 0 || signObligations.length > 0)) {
    const heading =
      locale === 'en'
        ? customerName !== ''
          ? `eSign contracts and obligations (${customerName}):`
          : 'eSign contracts and obligations:'
        : customerName !== ''
          ? `Hợp đồng ký kết và nghĩa vụ (${customerName}):`
          : 'Hợp đồng ký kết và nghĩa vụ:';
    const formatted: string[] = [];
    for (let idx = 0; idx < signContracts.length; idx += 1) {
      const line = signContracts[idx];
      const contract = facts.sign.contracts[idx];
      if (!line || !contract) continue;
      const statusText = BRIEF_SIGN_LABELS[locale][contract.status] ?? contract.status;
      const progress =
        locale === 'en'
          ? `${contract.signedCount}/${contract.signerCount} signed`
          : `Đã ký ${contract.signedCount}/${contract.signerCount}`;
      formatted.push(
        `- [${line.n}] ${cleanSlice3uInline(contract.title)} (${statusText} | ${progress})`,
      );
    }
    for (let idx = 0; idx < signObligations.length; idx += 1) {
      const line = signObligations[idx];
      const obl = facts.sign.obligations[idx];
      if (!line || !obl) continue;
      const meta: string[] = [];
      if (obl.contractValue !== null) {
        meta.push(formatBriefMoneyDisplay(obl.contractValue, obl.currency));
      }
      if (obl.expiryDate !== null) {
        const exp = formatIsoDayForLocale(obl.expiryDate, locale);
        if (exp !== '') meta.push(locale === 'en' ? `Expires: ${exp}` : `Hết hạn: ${exp}`);
      }
      if (obl.pendingCount > 0) {
        meta.push(
          locale === 'en'
            ? `${obl.pendingCount} pending`
            : `${obl.pendingCount} nghĩa vụ chờ xử lý`,
        );
      }
      const title = cleanSlice3uInline(obl.title);
      formatted.push(
        meta.length > 0 ? `- [${line.n}] ${title} (${meta.join(' | ')})` : `- [${line.n}] ${title}`,
      );
    }
    if (formatted.length > 0) sections.push([heading, ...formatted].join('\n'));
  }

  return sections.length > 1 ? sections.join('\n\n') : '';
}

// --- Keyword Tracker Hits ---

export interface MeetingTrackerHit {
  id: string;
  term: string;
  count: number;
  seconds: number[];
  more: boolean;
}

export interface MeetingTrackerHits {
  meetingId: string;
  tracked: number;
  hits: MeetingTrackerHit[];
}

/** Keyword Tracker Hits requires a non-viewer reader and healthy session/module access. */
export function canViewMeetingTrackerHits(input: {
  role: OrgRole;
  accessRevoked: boolean;
  isModuleDisabled?: boolean;
  isNotFound?: boolean;
  isAuthError?: boolean;
}): boolean {
  if (input.role === 'viewer') return false;
  if (input.accessRevoked) return false;
  if (input.isModuleDisabled || input.isNotFound || input.isAuthError) return false;
  return true;
}

export function buildTrackerHitsInput(
  meetingId: string,
): { ok: true; payload: { meetingId: string } } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(meetingId)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { meetingId } };
}

export function sanitizeMeetingTrackerHits(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingTrackerHits {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const meetingId =
    typeof obj.meetingId === 'string' && isValidUuid(obj.meetingId)
      ? obj.meetingId
      : fallbackMeetingId;
  const tracked = Math.min(TRACKER_TERMS_MAX, asNonNegativeInt(obj.tracked));
  const hits: MeetingTrackerHit[] = [];
  if (Array.isArray(obj.hits)) {
    for (const entry of obj.hits) {
      if (hits.length >= TRACKER_TERMS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
      const term = typeof rec.term === 'string' ? rec.term.trim() : '';
      const count = asNonNegativeInt(rec.count);
      if (!id || term === '' || count < 1) continue;
      const seconds: number[] = [];
      if (Array.isArray(rec.seconds)) {
        for (const sec of rec.seconds) {
          if (seconds.length >= TRACKER_SECONDS_MAX) break;
          if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
            seconds.push(Math.floor(sec));
          }
        }
      }
      hits.push({
        id,
        term,
        count,
        seconds,
        more: rec.more === true,
      });
    }
  }
  return { meetingId, tracked, hits };
}

/** Formats a keyword hit timestamp (whole seconds) safely as `mm:ss` or `h:mm:ss` for seek chips. */
export function formatTrackerHitTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
  return formatTranscriptClock(safe) ?? '00:00';
}

// --- Slice 3v: Insights & Search Triage Hub (#9764) ---

export const TRACKER_TERM_MAX_LENGTH = 40;
export const TRACKER_TERM_DIGITS_MAX = 4;
export const TRACKER_WEEK_MEETINGS_MAX = 60;
export const TRACKER_WEEK_LISTED_MAX = 10;
export const TRACKER_WEEKS_BACK_MAX = 12;

export const LOAD_WEEKS_BACK_MAX = 12;
export const LOAD_SERIES_WEEKS = 8;
export const LOAD_SERIES_MIN_MEETINGS = 3;
export const LOAD_SERIES_MAX = 20;
export const LOAD_ITEMS_PILING = 3;
export const LOAD_SIGNALS = ['few_people', 'no_minutes', 'items_piling'] as const;
export type MeetingLoadSignal = (typeof LOAD_SIGNALS)[number];

const LOAD_SIGNALS_SET: ReadonlySet<string> = new Set(LOAD_SIGNALS);

export type MeetingTrackerTermItem = Awaited<
  ReturnType<LudyClient['meetings']['tracker']['list']>
>['terms'][number];
export type MeetingTrackerTermsResult = Awaited<ReturnType<LudyClient['meetings']['tracker']['list']>>;
export type MeetingTrackerDone = Awaited<ReturnType<LudyClient['meetings']['tracker']['add']>>;
export type MeetingTrackerWeekMeeting = Awaited<
  ReturnType<LudyClient['meetings']['tracker']['week']>
>['terms'][number]['meetings'][number];
export type MeetingTrackerWeekTerm = Awaited<
  ReturnType<LudyClient['meetings']['tracker']['week']>
>['terms'][number];
export type MeetingTrackerWeek = Awaited<ReturnType<LudyClient['meetings']['tracker']['week']>>;
export type MeetingTrackerAlertState = Awaited<
  ReturnType<LudyClient['meetings']['tracker']['alertGet']>
>;
export type MeetingLoadMember = Awaited<
  ReturnType<LudyClient['meetings']['load']['week']>
>['members'][number];
export type MeetingLoadSeries = Awaited<
  ReturnType<LudyClient['meetings']['load']['week']>
>['series'][number];
export type MeetingLoadWeek = Awaited<ReturnType<LudyClient['meetings']['load']['week']>>;

export type MeetingLoadSortBy = 'minutes' | 'meetings';

export type TrackerTermValidationError =
  | 'empty'
  | 'too-long'
  | 'no-letter'
  | 'contact-or-url'
  | 'too-many-digits'
  | 'duplicate'
  | 'limit-reached';

/** Shows the Insights sub-tab view only when selected and tenant access is not blocked. */
export function canShowInsightsSubTabView(input: {
  subTab: MeetingsListSubTab;
  isBlocked: boolean;
}): boolean {
  return input.subTab === 'insights' && !input.isBlocked;
}

/** Weekly Keyword Trackers, tracked terms list, and personal alert switch require non-viewer role. */
export function canViewMeetingsInsights(input: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return input.role !== 'viewer' && !input.accessRevoked;
}

/** Adding or removing org tracked keywords is restricted strictly to owner/admin. */
export function canManageMeetingTrackers(input: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return (input.role === 'owner' || input.role === 'admin') && !input.accessRevoked;
}

/** Weekly Meeting Load (`meetings.load.week`) is restricted strictly to owner/admin. */
export function canViewMeetingLoad(input: {
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  return (input.role === 'owner' || input.role === 'admin') && !input.accessRevoked;
}

/** Cleans a tracker keyword identically to server `cleanTemplateText` + NFC normalization. */
export function cleanTrackerTermText(raw: string | null | undefined): string {
  return cleanMeetingTitleText(raw).normalize('NFC');
}

/**
 * Validates a candidate keyword tracker term matching server rules:
 * non-empty, <= 40 code points, >= 1 letter, no email/URL after NFKC folding, <= 4 digits,
 * case-insensitive duplicate check, and org cap of 20 terms.
 */
export function validateTrackerTermInput(
  raw: string,
  existingTerms?: readonly Pick<MeetingTrackerTermItem, 'term'>[],
): { ok: true; term: string } | { ok: false; reason: TrackerTermValidationError } {
  const term = cleanTrackerTermText(raw);
  if (term === '') return { ok: false, reason: 'empty' };
  if (Array.from(term).length > TRACKER_TERM_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  if (!containsUnicodeLetter(term)) return { ok: false, reason: 'no-letter' };
  const folded = term.normalize('NFKC');
  if (folded.includes('@') || /:\/\/|www\./i.test(folded)) {
    return { ok: false, reason: 'contact-or-url' };
  }
  if (countUnicodeDecimalDigits(term) > TRACKER_TERM_DIGITS_MAX) {
    return { ok: false, reason: 'too-many-digits' };
  }
  if (existingTerms) {
    const lower = term.toLowerCase();
    if (existingTerms.some((existing) => cleanTrackerTermText(existing.term).toLowerCase() === lower)) {
      return { ok: false, reason: 'duplicate' };
    }
    if (existingTerms.length >= TRACKER_TERMS_MAX) {
      return { ok: false, reason: 'limit-reached' };
    }
  }
  return { ok: true, term };
}

export function clampTrackerWeeksBack(weeksBack: number): number {
  if (!Number.isFinite(weeksBack)) return 0;
  return Math.min(Math.max(0, Math.trunc(weeksBack)), TRACKER_WEEKS_BACK_MAX);
}

export function buildTrackerWeekInput(weeksBack: number): { weeksBack: number } {
  return { weeksBack: clampTrackerWeeksBack(weeksBack) };
}

export function buildTrackerAddInput(
  rawTerm: string,
): { ok: true; payload: { term: string } } | { ok: false; reason: 'invalid-input' } {
  const checked = validateTrackerTermInput(rawTerm);
  if (!checked.ok) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { term: checked.term } };
}

export function buildTrackerRemoveInput(
  termId: string,
): { ok: true; payload: { termId: string } } | { ok: false; reason: 'invalid-input' } {
  if (!isValidUuid(termId)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { termId } };
}

export function buildTrackerAlertSetInput(input: {
  on: boolean;
  language: Locale;
}): { on: boolean; language: 'vi' | 'en' } {
  return {
    on: input.on === true,
    language: input.language === 'en' ? 'en' : 'vi',
  };
}

export function sanitizeMeetingTrackerTerms(raw: unknown): MeetingTrackerTermsResult {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const terms: MeetingTrackerTermItem[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(obj.terms)) {
    for (const entry of obj.terms) {
      if (terms.length >= TRACKER_TERMS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
      const term = typeof rec.term === 'string' ? cleanTrackerTermText(rec.term) : '';
      if (!id || term === '' || seenIds.has(id.toLowerCase())) continue;
      seenIds.add(id.toLowerCase());
      terms.push({ id, term });
    }
  }
  return { terms };
}

export function sanitizeMeetingTrackerDone(raw: unknown): MeetingTrackerDone | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.termId !== 'string' || !isValidUuid(obj.termId)) return null;
  return { termId: obj.termId };
}

export function sanitizeMeetingTrackerAlertState(raw: unknown): MeetingTrackerAlertState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return { on: obj.on === true };
}

export function sanitizeMeetingTrackerWeek(raw: unknown): MeetingTrackerWeek {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const weekStart =
    typeof obj.weekStart === 'string' && isRealIsoCalendarDay(obj.weekStart.trim())
      ? obj.weekStart.trim()
      : '';
  const weekEnd =
    typeof obj.weekEnd === 'string' && isRealIsoCalendarDay(obj.weekEnd.trim())
      ? obj.weekEnd.trim()
      : '';
  const tracked = Math.min(TRACKER_TERMS_MAX, asNonNegativeInt(obj.tracked));
  const meetings = asNonNegativeInt(obj.meetings);
  const cut = obj.cut === true;
  const terms: MeetingTrackerWeekTerm[] = [];
  const seenTermIds = new Set<string>();
  if (Array.isArray(obj.terms)) {
    for (const entry of obj.terms) {
      if (terms.length >= TRACKER_TERMS_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === 'string' && isValidUuid(rec.id) ? rec.id : null;
      const term = typeof rec.term === 'string' ? cleanTrackerTermText(rec.term) : '';
      const count = asNonNegativeInt(rec.count);
      if (!id || term === '' || count < 1 || seenTermIds.has(id.toLowerCase())) continue;
      const listedMeetings: MeetingTrackerWeekMeeting[] = [];
      const seenMeetingIds = new Set<string>();
      if (Array.isArray(rec.meetings)) {
        for (const mEntry of rec.meetings) {
          if (listedMeetings.length >= TRACKER_WEEK_LISTED_MAX) break;
          if (!mEntry || typeof mEntry !== 'object') continue;
          const mRec = mEntry as Record<string, unknown>;
          const meetingId =
            typeof mRec.meetingId === 'string' && isValidUuid(mRec.meetingId)
              ? mRec.meetingId
              : null;
          const title =
            typeof mRec.title === 'string' ? cleanMeetingTitleText(mRec.title) : '';
          const mCount = asNonNegativeInt(mRec.count);
          if (!meetingId || title === '' || mCount < 1 || seenMeetingIds.has(meetingId.toLowerCase())) {
            continue;
          }
          seenMeetingIds.add(meetingId.toLowerCase());
          listedMeetings.push({ meetingId, title, count: mCount });
        }
      }
      seenTermIds.add(id.toLowerCase());
      terms.push({
        id,
        term,
        count,
        meetings: listedMeetings,
        moreMeetings: asNonNegativeInt(rec.moreMeetings),
      });
    }
  }
  return { weekStart, weekEnd, tracked, meetings, cut, terms };
}

/**
 * Vietnamese diacritic-insensitive client-side quick-filter for weekly tracker terms.
 * Matches when every folded token in `rawQuery` appears in the folded term string.
 */
export function filterWeeklyTrackerTerms(
  terms: readonly MeetingTrackerWeekTerm[],
  rawQuery: string,
): MeetingTrackerWeekTerm[] {
  const cleaned = cleanTrackerTermText(rawQuery);
  if (cleaned === '') return [...terms];
  const tokens = foldSearchWord(cleaned)
    .split(/\s+/u)
    .filter((tok) => tok.length > 0);
  if (tokens.length === 0) return [...terms];
  return terms.filter((item) => {
    const foldedTerm = foldSearchWord(item.term);
    return tokens.every((tok) => foldedTerm.includes(tok));
  });
}

/**
 * Formats weekly keyword tracker hits into sanitized plain text for 1-tap Copy/Share.
 * Omits all raw UUIDs and replaces em dashes.
 */
export function formatWeeklyTrackerReportPlainText(
  week: MeetingTrackerWeek,
  options: {
    locale?: Locale;
    filteredTerms?: readonly MeetingTrackerWeekTerm[];
    filterQuery?: string;
  } = {},
): string {
  const locale = options.locale ?? 'vi';
  const terms = options.filteredTerms ?? week.terms;
  if (terms.length === 0) return '';

  const heading = locale === 'en' ? 'Weekly keyword trackers' : 'Báo cáo từ khóa theo dõi tuần';
  const from = formatIsoDayForLocale(week.weekStart, locale) || week.weekStart;
  const to = formatIsoDayForLocale(week.weekEnd, locale) || week.weekEnd;
  const rangeLine =
    from && to
      ? locale === 'en'
        ? `${from} to ${to} (${week.meetings} meeting(s) counted)`
        : `${from} đến ${to} (${week.meetings} cuộc họp được đếm)`
      : locale === 'en'
        ? `${week.meetings} meeting(s) counted`
        : `${week.meetings} cuộc họp được đếm`;

  const lines: string[] = [heading, rangeLine];
  const filterNote = options.filterQuery ? cleanSlice3uInline(options.filterQuery) : '';
  if (filterNote !== '') {
    lines.push(locale === 'en' ? `Filter: ${filterNote}` : `Đang lọc: ${filterNote}`);
  }
  lines.push('');

  for (const item of terms) {
    const cleanTerm = cleanSlice3uInline(item.term);
    if (cleanTerm === '') continue;
    const countLabel =
      locale === 'en' ? `${item.count} time(s)` : `${item.count} lần`;
    lines.push(`- ${cleanTerm}: ${countLabel}`);
    for (const m of item.meetings) {
      const cleanTitle = cleanSlice3uInline(m.title);
      if (cleanTitle === '') continue;
      const mCountLabel =
        locale === 'en' ? `${m.count} time(s)` : `${m.count} lần`;
      lines.push(`  * ${cleanTitle} (${mCountLabel})`);
    }
    if (item.moreMeetings > 0) {
      lines.push(
        locale === 'en'
          ? `  * +${item.moreMeetings} more meeting(s)`
          : `  * và ${item.moreMeetings} cuộc họp nữa`,
      );
    }
  }

  return lines.join('\n').trim();
}

// --- Weekly Meeting Load & Series Trim Signals ---

export function clampLoadWeeksBack(weeksBack: number): number {
  if (!Number.isFinite(weeksBack)) return 0;
  return Math.min(Math.max(0, Math.trunc(weeksBack)), LOAD_WEEKS_BACK_MAX);
}

export function buildLoadWeekInput(weeksBack: number): { weeksBack: number } {
  return { weeksBack: clampLoadWeeksBack(weeksBack) };
}

export function sanitizeMeetingLoadWeek(
  raw: unknown,
  fallbackWeeksBack = 0,
): MeetingLoadWeek {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const weeksBack =
    typeof obj.weeksBack === 'number' && Number.isFinite(obj.weeksBack)
      ? clampLoadWeeksBack(obj.weeksBack)
      : clampLoadWeeksBack(fallbackWeeksBack);
  const weekStart =
    typeof obj.weekStart === 'string' && isRealIsoCalendarDay(obj.weekStart.trim())
      ? obj.weekStart.trim()
      : '';
  const weekEnd =
    typeof obj.weekEnd === 'string' && isRealIsoCalendarDay(obj.weekEnd.trim())
      ? obj.weekEnd.trim()
      : '';
  const meetings = asNonNegativeInt(obj.meetings);
  const personMinutes = asNonNegativeInt(obj.personMinutes);

  const members: MeetingLoadMember[] = [];
  const seenUsers = new Set<string>();
  if (Array.isArray(obj.members)) {
    for (const entry of obj.members) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const userId =
        typeof rec.userId === 'string' && isValidUuid(rec.userId) ? rec.userId : null;
      const mCount = asNonNegativeInt(rec.meetings);
      const mins = asNonNegativeInt(rec.minutes);
      if (!userId || mCount < 1 || seenUsers.has(userId.toLowerCase())) continue;
      seenUsers.add(userId.toLowerCase());
      members.push({ userId, meetings: mCount, minutes: mins });
    }
  }

  const series: MeetingLoadSeries[] = [];
  const seenSeries = new Set<string>();
  if (Array.isArray(obj.series)) {
    for (const entry of obj.series) {
      if (series.length >= LOAD_SERIES_MAX) break;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const seriesId =
        typeof rec.seriesId === 'string' && isValidUuid(rec.seriesId) ? rec.seriesId : null;
      const latestMeetingId =
        typeof rec.latestMeetingId === 'string' && isValidUuid(rec.latestMeetingId)
          ? rec.latestMeetingId
          : null;
      const title =
        typeof rec.title === 'string' ? cleanMeetingTitleText(rec.title) : '';
      const sMeetings = asNonNegativeInt(rec.meetings);
      if (
        !seriesId ||
        !latestMeetingId ||
        title === '' ||
        sMeetings < LOAD_SERIES_MIN_MEETINGS ||
        seenSeries.has(seriesId.toLowerCase())
      ) {
        continue;
      }
      const signals: MeetingLoadSignal[] = [];
      if (Array.isArray(rec.signals)) {
        for (const sig of rec.signals) {
          if (
            typeof sig === 'string' &&
            LOAD_SIGNALS_SET.has(sig) &&
            !signals.includes(sig as MeetingLoadSignal)
          ) {
            signals.push(sig as MeetingLoadSignal);
          }
        }
      }
      if (signals.length === 0) continue;
      const rawOpen = Array.isArray(rec.openItems) ? rec.openItems : [];
      const openItems: number[] = [
        asNonNegativeInt(rawOpen[0]),
        asNonNegativeInt(rawOpen[1]),
      ];
      seenSeries.add(seriesId.toLowerCase());
      series.push({
        seriesId,
        latestMeetingId,
        title,
        meetings: sMeetings,
        averageMinutes: asNonNegativeInt(rec.averageMinutes),
        soloMeetings: asNonNegativeInt(rec.soloMeetings),
        withMinutes: asNonNegativeInt(rec.withMinutes),
        openItems,
        signals,
      });
    }
  }

  const seriesCut = obj.seriesCut === true;
  const readCut = obj.readCut === true ? true : undefined;

  return {
    weeksBack,
    weekStart,
    weekEnd,
    meetings,
    personMinutes,
    members,
    series,
    seriesCut,
    ...(readCut ? { readCut } : {}),
  };
}

/**
 * Resolves a member's human-readable label for Meeting Load without ever leaking a raw UUID.
 */
export function resolveLoadMemberDisplayName(
  userId: string,
  orgMembers: readonly OrgMemberSummary[] = [],
  fallbackLabel = 'Một thành viên',
): string {
  const target = userId.toLowerCase();
  const found = orgMembers.find((m) => m.userId.toLowerCase() === target);
  if (found) {
    const cleanName = cleanSlice3uInline(found.displayName ?? '');
    if (cleanName !== '') return cleanName;
    const cleanEmail = cleanSlice3uInline(found.email ?? '');
    if (cleanEmail !== '') return cleanEmail;
  }
  const cleanFallback = cleanSlice3uInline(fallbackLabel);
  return cleanFallback !== '' ? cleanFallback : 'Một thành viên';
}

/**
 * Pure deterministic comparator sorting weekly meeting load members by total minutes or
 * meeting count descending, with stable name + userId tie-breaking.
 */
export function sortLoadMembers(
  members: readonly MeetingLoadMember[],
  sortBy: MeetingLoadSortBy,
  orgMembers: readonly OrgMemberSummary[] = [],
  fallbackLabel = 'Một thành viên',
): MeetingLoadMember[] {
  const nameCache = new Map<string, string>();
  const labelOf = (userId: string): string => {
    const cached = nameCache.get(userId);
    if (cached !== undefined) return cached;
    const resolved = resolveLoadMemberDisplayName(userId, orgMembers, fallbackLabel);
    nameCache.set(userId, resolved);
    return resolved;
  };
  return [...members].sort((a, b) => {
    if (sortBy === 'meetings') {
      if (b.meetings !== a.meetings) return b.meetings - a.meetings;
      if (b.minutes !== a.minutes) return b.minutes - a.minutes;
    } else {
      if (b.minutes !== a.minutes) return b.minutes - a.minutes;
      if (b.meetings !== a.meetings) return b.meetings - a.meetings;
    }
    const nameCmp = labelOf(a.userId).localeCompare(labelOf(b.userId), 'vi');
    if (nameCmp !== 0) return nameCmp;
    return a.userId.localeCompare(b.userId);
  });
}

/** Formats minutes as natural duration ("45 phút", "2 giờ", "1 giờ 30 phút" / "45m", "2h", "1h 30m"). */
export function formatLoadDuration(minutes: number, locale: Locale): string {
  const safe = Number.isFinite(minutes) && minutes >= 0 ? Math.floor(minutes) : 0;
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  if (locale === 'en') {
    if (hours === 0) return `${rest}m`;
    return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  }
  if (hours === 0) return `${rest} phút`;
  return rest === 0 ? `${hours} giờ` : `${hours} giờ ${rest} phút`;
}

/** Formats one recurring-series trim signal in plain Vietnamese or English. */
export function formatLoadSeriesSignalText(
  series: Pick<MeetingLoadSeries, 'meetings' | 'soloMeetings' | 'withMinutes' | 'openItems'>,
  signal: MeetingLoadSignal,
  locale: Locale,
): string {
  switch (signal) {
    case 'few_people':
      return locale === 'en'
        ? `${series.soloMeetings} of ${series.meetings} private meetings had only the recorder with no readers added.`
        : `${series.soloMeetings}/${series.meetings} cuộc họp riêng chỉ có người ghi, chưa thêm người đọc.`;
    case 'no_minutes':
      return locale === 'en'
        ? `Only ${series.withMinutes} of ${series.meetings} meetings have published minutes.`
        : `Mới có ${series.withMinutes}/${series.meetings} cuộc họp đã xuất bản biên bản.`;
    case 'items_piling': {
      const latest = series.openItems[0] ?? 0;
      const previous = series.openItems[1] ?? 0;
      return locale === 'en'
        ? `Open items piling up: ${latest} in the latest meeting and ${previous} in the previous one.`
        : `Việc mở tồn đọng: ${latest} ở buổi gần nhất và ${previous} ở buổi trước đó.`;
    }
  }
}

/**
 * Formats Weekly Meeting Load & trim candidates into sanitized plain text for 1-tap Copy/Share.
 * Resolves all member names cleanly with zero raw UUIDs and zero em dashes.
 */
export function formatWeeklyLoadSummaryPlainText(
  load: MeetingLoadWeek,
  options: {
    locale?: Locale;
    orgMembers?: readonly OrgMemberSummary[];
    sortBy?: MeetingLoadSortBy;
  } = {},
): string {
  const locale = options.locale ?? 'vi';
  const orgMembers = options.orgMembers ?? [];
  const sortBy = options.sortBy ?? 'minutes';
  const fallbackName = locale === 'en' ? 'Team member' : 'Một thành viên';

  if (load.meetings === 0 && load.members.length === 0 && load.series.length === 0) {
    return '';
  }

  const heading = locale === 'en' ? 'Weekly meeting load' : 'Tóm tắt thời gian họp tuần';
  const from = formatIsoDayForLocale(load.weekStart, locale) || load.weekStart;
  const to = formatIsoDayForLocale(load.weekEnd, locale) || load.weekEnd;
  const rangeLine =
    from && to
      ? locale === 'en'
        ? `${from} to ${to}`
        : `${from} đến ${to}`
      : '';
  const totalLine =
    locale === 'en'
      ? `Total: ${load.meetings} meeting(s) | ${formatLoadDuration(load.personMinutes, locale)}`
      : `Tổng cộng: ${load.meetings} cuộc họp | ${formatLoadDuration(load.personMinutes, locale)}`;

  const sections: string[] = [
    [heading, ...(rangeLine !== '' ? [rangeLine] : []), totalLine].join('\n'),
  ];

  const sortedMembers = sortLoadMembers(load.members, sortBy, orgMembers, fallbackName);
  if (sortedMembers.length > 0) {
    const memberHeading = locale === 'en' ? 'By member:' : 'Theo thành viên:';
    const memberLines = sortedMembers.map((m) => {
      const name = resolveLoadMemberDisplayName(m.userId, orgMembers, fallbackName);
      const countText = locale === 'en' ? `${m.meetings} meeting(s)` : `${m.meetings} cuộc họp`;
      return `- ${name}: ${countText}, ${formatLoadDuration(m.minutes, locale)}`;
    });
    sections.push([memberHeading, ...memberLines].join('\n'));
  }

  if (load.series.length > 0) {
    const trimHeading =
      locale === 'en' ? 'Recurring series worth reviewing:' : 'Chuỗi họp lặp lại đáng xem lại:';
    const trimLines: string[] = [];
    for (const s of load.series) {
      const cleanTitle = cleanSlice3uInline(s.title);
      if (cleanTitle === '') continue;
      const avg = formatLoadDuration(s.averageMinutes, locale);
      trimLines.push(
        locale === 'en'
          ? `- ${cleanTitle} (${s.meetings} meetings, avg ${avg})`
          : `- ${cleanTitle} (${s.meetings} buổi, TB ${avg})`,
      );
      for (const sig of s.signals) {
        trimLines.push(`  * ${formatLoadSeriesSignalText(s, sig, locale)}`);
      }
    }
    if (trimLines.length > 0) {
      sections.push([trimHeading, ...trimLines].join('\n'));
    }
  }

  return sections.join('\n\n').trim();
}

// --- Cross-Meeting Search Triage Helpers (0 extra RPCs over `meetings.search`) ---

export type MeetingSearchStageFilter = 'all' | 'published' | 'draft';

export interface MeetingSearchStageCounts {
  all: number;
  published: number;
  draft: number;
}

export interface GroupedMeetingSearchHits {
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  hits: MeetingSearchHit[];
}

export function countSearchHitsByStage(
  hits: readonly Pick<MeetingSearchHit, 'stage'>[],
): MeetingSearchStageCounts {
  let published = 0;
  let draft = 0;
  for (const hit of hits) {
    if (hit.stage === 'draft') {
      draft += 1;
    } else {
      published += 1;
    }
  }
  return { all: hits.length, published, draft };
}

export function filterSearchHitsByStage<T extends Pick<MeetingSearchHit, 'stage'>>(
  hits: readonly T[],
  stage: MeetingSearchStageFilter,
): T[] {
  if (stage === 'all') return [...hits];
  if (stage === 'draft') return hits.filter((hit) => hit.stage === 'draft');
  return hits.filter((hit) => hit.stage !== 'draft');
}

export function countDistinctSearchMeetings(
  hits: readonly Pick<MeetingSearchHit, 'meetingId'>[],
): number {
  const ids = new Set<string>();
  for (const hit of hits) {
    if (typeof hit.meetingId === 'string' && hit.meetingId.length > 0) {
      ids.add(hit.meetingId.toLowerCase());
    }
  }
  return ids.size;
}

/** Groups search hits by `meetingId` preserving first-appearance order and per-meeting hit order. */
export function groupSearchHitsByMeeting(
  hits: readonly MeetingSearchHit[],
): GroupedMeetingSearchHits[] {
  const groups = new Map<string, GroupedMeetingSearchHits>();
  for (const hit of hits) {
    const key = hit.meetingId.toLowerCase();
    const existing = groups.get(key);
    if (existing) {
      existing.hits.push(hit);
    } else {
      groups.set(key, {
        meetingId: hit.meetingId,
        meetingTitle: hit.meetingTitle,
        heldAt: hit.heldAt,
        hits: [hit],
      });
    }
  }
  return [...groups.values()];
}

/**
 * Formats one cross-meeting transcript search hit as safe plain text:
 * `<Title> [mm:ss] <Speaker>: <line>` with all raw UUIDs and em dashes stripped.
 */
export function formatSearchHitQuotePlainText(
  hit: Pick<MeetingSearchHit, 'meetingTitle' | 'startSeconds' | 'speakerLabel' | 'text'>,
): string {
  const title = cleanSlice3uInline(hit.meetingTitle);
  const time = formatTranscriptClock(hit.startSeconds) ?? '00:00';
  const speaker = cleanSlice3uInline(hit.speakerLabel);
  const line = cleanSlice3uInline(hit.text);
  if (line === '') return '';
  const body = speaker !== '' ? `[${time}] ${speaker}: ${line}` : `[${time}] ${line}`;
  return title !== '' ? `${title} ${body}` : body;
}

// --- Slice 3w: Today Hub, Personal Morning/Weekly Digest Schedules & Calendar Read-Events Toggle (#9769) ---

export const MORNING_DEFAULT_MINUTE = 7 * 60;
export const WEEKLY_DEFAULT_MINUTE = 8 * 60;
export const MORNING_CONTENT_MODES = ['count', 'full'] as const;
export type MorningContentMode = (typeof MORNING_CONTENT_MODES)[number];
export const DEFAULT_NOTICE_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const DIGEST_MINUTE_MIN = 0;
export const DIGEST_MINUTE_MAX = 1439;
export const DIGEST_MINUTE_STEP = 15;
export const DIGEST_TIME_PRESETS = [390, 420, 450, 480, 510, 540] as const;

export interface MeetingsTodayItem {
  event: UpcomingAgendaEvent;
  brief: MeetingBriefFacts;
}

export interface MeetingsTodayFacts {
  enabled: boolean;
  totalMinutes: number;
  items: MeetingsTodayItem[];
  moreEvents: boolean;
  briefsFor: number | null;
}

export interface MorningNoticeState {
  enabled: boolean;
  minute: number;
  timeZone: string;
  language: Locale;
  content: MorningContentMode;
  vyLines: boolean;
}

export interface MorningNoticeSetInput {
  enabled: boolean;
  minute: number;
  timeZone: string;
  language: Locale;
  content: MorningContentMode;
  vyLines: boolean;
}

export interface WeeklyNoticeState {
  enabled: boolean;
  minute: number;
  timeZone: string;
  language: Locale;
}

export interface WeeklyNoticeSetInput {
  enabled: boolean;
  minute: number;
  timeZone: string;
  language: Locale;
}

export type CalendarConnectionProvider = 'google' | 'microsoft' | 'caldav';

export interface CalendarConnectionItem {
  id: string;
  provider: CalendarConnectionProvider;
  displayName: string;
  status: 'active' | 'expired';
  statusReason: string | null;
  lastSyncedAt: string | null;
  writeBack: boolean;
  canWriteBack: boolean;
  writeBackTodos: boolean;
  todoWriteBackTitles: boolean;
  readEvents: boolean;
  canReadEvents: boolean;
  connectedAt: string;
}

export interface CalendarReadEventsSetResult {
  connectionId: string;
  readEvents: boolean;
}

/** Returns true when the member role is allowed to access Today Hub and personal digest/calendar settings. */
export function canUsePersonalMeetingSettings(options: { role: OrgRole }): boolean {
  return options.role !== 'viewer';
}

/** Returns true when a calendar connection supports toggling read-events on mobile. */
export function canToggleCalendarReadEvents(
  connection: Pick<CalendarConnectionItem, 'provider' | 'status' | 'canReadEvents'>,
): boolean {
  return (
    (connection.provider === 'google' || connection.provider === 'microsoft') &&
    connection.status === 'active' &&
    connection.canReadEvents === true
  );
}

/** Relative web path for connecting or re-granting calendar read-events scope. */
export function buildCalendarSettingsWebPath(): string {
  return '/settings/sales#booking-settings';
}

function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

/** Resolves the device's IANA time zone with safe fallback to Asia/Ho_Chi_Minh. */
export function resolveDeviceTimeZone(fallback: string = DEFAULT_NOTICE_TIME_ZONE): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidIanaTimeZone(resolved)) {
      return resolved.trim();
    }
  } catch {
    // Fall through to default zone when Intl runtime has no zone metadata.
  }
  return isValidIanaTimeZone(fallback) ? fallback.trim() : DEFAULT_NOTICE_TIME_ZONE;
}

function clampDigestMinute(minute: unknown, fallback: number): number {
  if (typeof minute !== 'number' || !Number.isFinite(minute)) return fallback;
  const rounded = Math.round(minute);
  if (rounded < DIGEST_MINUTE_MIN) return DIGEST_MINUTE_MIN;
  if (rounded > DIGEST_MINUTE_MAX) return DIGEST_MINUTE_MAX;
  return rounded;
}

/** Steps a minute-of-day value by delta minutes, strictly clamped to 0..1439. */
export function stepDigestMinute(minute: number, delta: number): number {
  return clampDigestMinute(clampDigestMinute(minute, 0) + delta, 0);
}

/** Formats a minute-of-day integer (0..1439) as HH:MM (e.g. 420 -> "07:00"). */
export function formatMinuteOfDay(minute: number): string {
  const safe = clampDigestMinute(minute, 0);
  const hh = String(Math.floor(safe / 60)).padStart(2, '0');
  const mm = String(safe % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Formats Today Hub total duration concisely: "1g 30p" / "2g" / "45p" (vi) or "1h 30m" / "2h" / "45m" (en). */
export function formatTodayDuration(totalMinutes: number, locale: Locale): string {
  const safe = Number.isFinite(totalMinutes) && totalMinutes >= 0 ? Math.floor(totalMinutes) : 0;
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  if (locale === 'en') {
    if (hours === 0) return `${rest}m`;
    return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  }
  if (hours === 0) return `${rest}p`;
  return rest === 0 ? `${hours}g` : `${hours}g ${rest}p`;
}

/** Formats an event's start-end time range in local device time as "HH:MM - HH:MM". */
export function formatTodayEventTimeRange(startsAt: string, endsAt: string): string {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return '';
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${pad2(start.getHours())}:${pad2(start.getMinutes())} - ${pad2(end.getHours())}:${pad2(end.getMinutes())}`;
}

/**
 * Builds a validated `meetings.morning.set` payload.
 * Enforces the server invariant `!enabled || !vyLines || content === 'full'`
 * by forcing `vyLines: false` whenever `!enabled` or `content === 'count'`.
 */
export function buildMorningSetPayload(input: {
  enabled: boolean;
  minute?: number;
  timeZone?: string;
  language?: Locale;
  content?: MorningContentMode;
  vyLines?: boolean;
}): MorningNoticeSetInput {
  const enabled = input.enabled === true;
  const minute = clampDigestMinute(input.minute, MORNING_DEFAULT_MINUTE);
  const timeZone = isValidIanaTimeZone(input.timeZone)
    ? input.timeZone.trim()
    : DEFAULT_NOTICE_TIME_ZONE;
  const language: Locale = input.language === 'en' ? 'en' : 'vi';
  const content: MorningContentMode = input.content === 'full' ? 'full' : 'count';
  const vyLines = enabled && content === 'full' && input.vyLines === true;
  return {
    enabled,
    minute,
    timeZone,
    language,
    content,
    vyLines,
  };
}

/** Builds a validated `meetings.weekly.set` payload with minute clamped to 0..1439. */
export function buildWeeklySetPayload(input: {
  enabled: boolean;
  minute?: number;
  timeZone?: string;
  language?: Locale;
}): WeeklyNoticeSetInput {
  return {
    enabled: input.enabled === true,
    minute: clampDigestMinute(input.minute, WEEKLY_DEFAULT_MINUTE),
    timeZone: isValidIanaTimeZone(input.timeZone)
      ? input.timeZone.trim()
      : DEFAULT_NOTICE_TIME_ZONE,
    language: input.language === 'en' ? 'en' : 'vi',
  };
}

/** Validates and builds a `meetings.agenda.setReadEvents` payload. */
export function buildAgendaSetReadEventsPayload(input: {
  connectionId: string;
  enabled: boolean;
}):
  | { ok: true; payload: { connectionId: string; enabled: boolean } }
  | { ok: false; reason: 'invalid-input' } {
  const id = typeof input.connectionId === 'string' ? input.connectionId.trim() : '';
  if (!isValidUuid(id)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      connectionId: id,
      enabled: input.enabled === true,
    },
  };
}

/**
 * Strictly parses and sanitizes `meetings.today.facts` responses.
 * Returns null only when the root payload shape is invalid.
 */
export function sanitizeMeetingsTodayFacts(raw: unknown): MeetingsTodayFacts | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['enabled'] !== 'boolean' || !Array.isArray(obj['items'])) return null;
  if (!obj['enabled']) {
    return {
      enabled: false,
      totalMinutes: 0,
      items: [],
      moreEvents: false,
      briefsFor: null,
    };
  }

  const items: MeetingsTodayItem[] = [];
  const seenIds = new Set<string>();

  for (const entry of obj['items']) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const event = sanitizeAgendaEventEntry(rec['event']);
    if (!event || seenIds.has(event.id)) continue;

    seenIds.add(event.id);
    items.push({
      event,
      brief: sanitizeMeetingBriefFacts(rec['brief']),
    });
  }

  items.sort((a, b) => {
    const diff = Date.parse(a.event.startsAt) - Date.parse(b.event.startsAt);
    return diff !== 0 ? diff : a.event.id.localeCompare(b.event.id);
  });

  const truncated = items.length > AGENDA_LIST_MAX;
  const boundedItems = truncated ? items.slice(0, AGENDA_LIST_MAX) : items;

  const totalMinutes =
    typeof obj['totalMinutes'] === 'number' &&
    Number.isInteger(obj['totalMinutes']) &&
    obj['totalMinutes'] >= 0
      ? obj['totalMinutes']
      : 0;
  const briefsFor =
    typeof obj['briefsFor'] === 'number' &&
    Number.isInteger(obj['briefsFor']) &&
    obj['briefsFor'] >= 1
      ? obj['briefsFor']
      : null;

  return {
    enabled: true,
    totalMinutes,
    items: boundedItems,
    moreEvents: obj['moreEvents'] === true || truncated,
    briefsFor,
  };
}

/** Sanitizes `meetings.morning.get` / `meetings.morning.set` responses into safe defaults. */
export function sanitizeMorningNoticeState(raw: unknown): MorningNoticeState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: false,
      minute: MORNING_DEFAULT_MINUTE,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'vi',
      content: 'count',
      vyLines: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj['enabled'] === true;
  const content: MorningContentMode = obj['content'] === 'full' ? 'full' : 'count';
  return {
    enabled,
    minute: clampDigestMinute(obj['minute'], MORNING_DEFAULT_MINUTE),
    timeZone: isValidIanaTimeZone(obj['timeZone'])
      ? obj['timeZone'].trim()
      : DEFAULT_NOTICE_TIME_ZONE,
    language: obj['language'] === 'en' ? 'en' : 'vi',
    content,
    vyLines: enabled && content === 'full' && obj['vyLines'] === true,
  };
}

/** Sanitizes `meetings.weekly.get` / `meetings.weekly.set` responses into safe defaults. */
export function sanitizeWeeklyNoticeState(raw: unknown): WeeklyNoticeState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: false,
      minute: WEEKLY_DEFAULT_MINUTE,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'vi',
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: obj['enabled'] === true,
    minute: clampDigestMinute(obj['minute'], WEEKLY_DEFAULT_MINUTE),
    timeZone: isValidIanaTimeZone(obj['timeZone'])
      ? obj['timeZone'].trim()
      : DEFAULT_NOTICE_TIME_ZONE,
    language: obj['language'] === 'en' ? 'en' : 'vi',
  };
}

/** Sanitizes `calendar.connections` responses strictly, dropping malformed entries. */
export function sanitizeCalendarConnections(raw: unknown): CalendarConnectionItem[] {
  if (!Array.isArray(raw)) return [];
  const items: CalendarConnectionItem[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || !isValidUuid(rec['id'])) continue;
    const id = rec['id'].toLowerCase();
    if (seenIds.has(id)) continue;

    const rawProvider = rec['provider'];
    if (rawProvider !== 'google' && rawProvider !== 'microsoft' && rawProvider !== 'caldav') {
      continue;
    }

    const displayName = cleanPrepText(rec['displayName'], 160);
    const status = rec['status'] === 'expired' ? 'expired' : 'active';
    const rawReason = cleanPrepText(rec['statusReason'], 200);
    const statusReason = rawReason !== '' ? rawReason : null;
    const lastSyncedAt =
      typeof rec['lastSyncedAt'] === 'string' && !Number.isNaN(Date.parse(rec['lastSyncedAt']))
        ? rec['lastSyncedAt']
        : null;
    const connectedAt =
      typeof rec['connectedAt'] === 'string' && !Number.isNaN(Date.parse(rec['connectedAt']))
        ? rec['connectedAt']
        : '';

    seenIds.add(id);
    items.push({
      id,
      provider: rawProvider,
      displayName,
      status,
      statusReason,
      lastSyncedAt,
      writeBack: rec['writeBack'] === true,
      canWriteBack: rec['canWriteBack'] === true,
      writeBackTodos: rec['writeBackTodos'] === true,
      todoWriteBackTitles: rec['todoWriteBackTitles'] === true,
      readEvents: rec['readEvents'] === true,
      canReadEvents: rec['canReadEvents'] === true,
      connectedAt,
    });
  }
  return items;
}

/** Sanitizes `meetings.agenda.setReadEvents` responses, returning null on invalid shape. */
export function sanitizeAgendaReadEventsSet(raw: unknown): CalendarReadEventsSetResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['connectionId'] !== 'string' || !isValidUuid(obj['connectionId'])) return null;
  if (typeof obj['readEvents'] !== 'boolean') return null;
  return {
    connectionId: obj['connectionId'].toLowerCase(),
    readEvents: obj['readEvents'],
  };
}

// --- Slice 3x: Bilingual Minutes, Reader Catch-Up & Recorder Polish (#9775, Refs #4889) ---

export const MEETING_PLACE_MAX = 200;
export const VOICE_CUES_MAX = 50;
export const CATCH_UP_LINES_MAX = 5;
export const CATCH_UP_LINE_MIN = 3;
export const CATCH_UP_LINE_MAX = 240;
export const CATCH_UP_YOUR_ITEMS_MAX = 25;
export const TRANSLATION_STAGES = ['draft', 'published'] as const;
export type TranslationStage = (typeof TRANSLATION_STAGES)[number];
export const TRANSLATION_TARGETS = ['vi', 'en', 'zh', 'ja', 'ko'] as const;
export type TranslationTarget = (typeof TRANSLATION_TARGETS)[number];
export const TRANSLATION_FLAGGED_TARGETS = ['zh', 'ja', 'ko'] as const;
export const TRANSLATION_STATES = ['ok', 'warn', 'refused'] as const;
export type TranslationState = (typeof TRANSLATION_STATES)[number];
export const TRANSLATION_CODES = [
  'MISSING',
  'EMPTY',
  'TOO_LONG',
  'UNCHANGED',
  'INVENTED_NUMBER',
  'CONTACT_ADDED',
  'NUMBER_DROPPED',
  'NAME_ADDED',
  'NEGATION_CHANGED',
  'DATE_CHANGED',
] as const;
export type TranslationCode = (typeof TRANSLATION_CODES)[number];
export const TRANSLATION_SEGMENTS_MAX = 1 + RESULT_DECISIONS_MAX + ITEMS_PER_MEETING_MAX;
export const TRANSLATION_SEGMENT_TEXT_MAX = 12_000;
export const MINUTES_VERSION_BYTES_MAX = 300_000;

const TRANSLATION_KEY_RE =
  /^(?:summary|decision:\d{1,3}|item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const TRANSLATION_HASH_RE = /^[0-9a-f]{64}$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const COST_STR_RE = /^\d+(?:\.\d+)?$/;

export interface MeetingPlaceSetResult {
  meetingId: string;
  place: string | null;
}

export interface VoiceCueDraftedResult {
  meetingId: string;
  found: number;
  created: number;
  duplicate: number;
  empty: number;
  full: number;
}

export type CatchUpCitation =
  | { kind: 'decision'; index: number }
  | { kind: 'item'; itemId: string };

export interface CatchUpLine {
  text: string;
  cite: CatchUpCitation;
}

export interface CatchUpYourItem {
  itemId: string;
  title: string;
  who: string;
  when: string;
  whenDate: string | null;
  status: 'suggested' | 'accepted';
  taskId: string | null;
  matchedBy: 'user_id' | 'name';
}

export type CatchUpBlockedReason =
  | 'off'
  | 'is_recorder'
  | 'not_published'
  | 'redacted'
  | 'forbidden'
  | 'paused'
  | 'budget';

export interface CatchUpAiEstimate {
  inputTokens: number;
  outputTokens: number;
  cost: string | null;
}

export interface CatchUpStatus {
  meetingId: string;
  available: boolean;
  reason: CatchUpBlockedReason | null;
  yourItems: CatchUpYourItem[];
  estimate: CatchUpAiEstimate | null;
}

export interface CatchUpAnswer {
  state: 'written' | 'none' | 'failed';
  errorCode: string | null;
  lines: CatchUpLine[];
  dropped: number;
}

export interface TranslationSegment {
  key: string;
  text: string;
  state: TranslationState;
  codes: TranslationCode[];
}

export interface TranslationView {
  stage: TranslationStage;
  from: 'vi' | 'en';
  to: TranslationTarget;
  stale: boolean;
  createdAt: string;
  segments: TranslationSegment[];
}

export interface MeetingTranslations {
  meetingId: string;
  translations: TranslationView[];
}

export interface TranslationStatus {
  meetingId: string;
  stage: TranslationStage;
  enabled: boolean;
  reason: 'off' | 'nothing' | null;
  from: 'vi' | 'en';
  to: TranslationTarget;
  targets: TranslationTarget[];
  estimate: CatchUpAiEstimate | null;
}

export interface TranslatedResult {
  meetingId: string;
  stage: TranslationStage;
  runId: string | null;
  state: 'ready' | 'failed';
  errorCode: string | null;
}

export interface TranslationSourceSegment {
  key: string;
  text: string;
}

export interface TranslationSource {
  meetingId: string;
  stage: TranslationStage;
  from: 'vi' | 'en';
  to: TranslationTarget;
  hash: string;
  segments: TranslationSourceSegment[];
}

export interface MinutesVersionSegment {
  key: string;
  text: string;
}

export interface MinutesVersion {
  language: TranslationTarget;
  publishedAt: string;
  segments: MinutesVersionSegment[];
}

export interface MeetingMinutesVersions {
  meetingId: string;
  from: 'vi' | 'en';
  versions: MinutesVersion[];
}

export interface MinutesVersionPublishedResult {
  meetingId: string;
  language: TranslationTarget;
  segments: number;
}

export interface MinutesVersionUnpublishedResult {
  meetingId: string;
  language: TranslationTarget;
  removed: boolean;
}

/** Cleans a meeting place identically to server cleanTemplateText (one line, no invisible/control chars). */
export function cleanMeetingPlaceText(raw: string | null | undefined): string {
  return replaceLoneSurrogatesAndInvisible(raw ?? '', false);
}

/** Validates a meeting place string by Unicode code points (null / whitespace clears the place). */
export function validateMeetingPlace(
  rawPlace: string | null,
  currentPlace?: string | null,
):
  | { ok: true; place: string | null; unchanged: boolean }
  | { ok: false; reason: 'too-long' } {
  const cleaned = rawPlace === null ? '' : cleanMeetingPlaceText(rawPlace);
  if ([...cleaned].length > MEETING_PLACE_MAX) {
    return { ok: false, reason: 'too-long' };
  }
  const place = cleaned === '' ? null : cleaned;
  const currentCleaned = currentPlace ? cleanMeetingPlaceText(currentPlace) || null : null;
  return {
    ok: true,
    place,
    unchanged: currentPlace !== undefined ? place === currentCleaned : false,
  };
}

/** Builds a validated payload for `meetings.setPlace`. */
export function buildMeetingSetPlacePayload(input: {
  meetingId: string;
  place: string | null;
  basedOn?: string | null;
}):
  | { ok: true; payload: { meetingId: string; place: string | null; basedOn?: string } }
  | { ok: false; reason: 'invalid-input' | 'meeting-place-too-long' } {
  const meetingId = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(meetingId)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const validated = validateMeetingPlace(input.place);
  if (!validated.ok) {
    return { ok: false, reason: 'meeting-place-too-long' };
  }
  const basedOn =
    typeof input.basedOn === 'string' && input.basedOn.trim().length > 0 && input.basedOn.trim().length <= 64
      ? input.basedOn.trim()
      : undefined;
  return {
    ok: true,
    payload: {
      meetingId,
      place: validated.place,
      ...(basedOn !== undefined ? { basedOn } : {}),
    },
  };
}

/** Sanitizes `meetings.setPlace` response, returning null if shape is invalid. */
export function sanitizeMeetingPlaceSet(raw: unknown): MeetingPlaceSetResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['meetingId'] !== 'string' || !isValidUuid(obj['meetingId'])) return null;
  const rawPlace = obj['place'];
  if (rawPlace !== null && typeof rawPlace !== 'string') return null;
  const place = rawPlace === null ? null : cleanMeetingPlaceText(rawPlace) || null;
  if (place !== null && [...place].length > MEETING_PLACE_MAX) return null;
  return {
    meetingId: obj['meetingId'].toLowerCase(),
    place,
  };
}

/** Recorder-only inline place edit gate (100% AI-off). */
export function canEditMeetingPlace(options: {
  isRecorder: boolean;
  role: OrgRole;
  isReadOnly?: boolean;
}): boolean {
  return Boolean(!options.isReadOnly && options.isRecorder && options.role !== 'viewer');
}

/** Updates cached meeting detail and list entries when the recorder changes or clears the place. */
export function updateMeetingPlaceInCaches(
  qc: Pick<QueryClient, 'setQueryData' | 'setQueriesData'>,
  input: {
    serverUrl: string;
    orgSlug: string;
    userId: string | null;
    meetingId: string;
    place: string | null;
  },
): void {
  const userKey = input.userId ?? '';

  qc.setQueryData<{ meeting: MeetingDetail } & Record<string, unknown>>(
    ['meetings', 'detail', input.serverUrl, input.orgSlug, userKey, input.meetingId],
    (prev) => {
      if (!prev || !prev.meeting || prev.meeting.id !== input.meetingId) return prev;
      return {
        ...prev,
        meeting: {
          ...prev.meeting,
          place: input.place,
        },
      };
    },
  );

  qc.setQueriesData<InfiniteData<MeetingListItem[]>>(
    { queryKey: ['meetings', 'list', input.serverUrl, input.orgSlug, userKey] },
    (prev) => {
      if (!prev || !Array.isArray(prev.pages)) return prev;
      let changed = false;
      const pages = prev.pages.map((page) => {
        if (!Array.isArray(page)) return page;
        let pageChanged = false;
        const nextPage = page.map((item) => {
          if (item.id === input.meetingId && item.place !== input.place) {
            pageChanged = true;
            changed = true;
            return { ...item, place: input.place };
          }
          return item;
        });
        return pageChanged ? nextPage : page;
      });
      return changed ? { ...prev, pages } : prev;
    },
  );
}

/** Recorder-only deterministic spoken voice-cue scan gate (100% AI-off). */
export function canDraftVoiceCues(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasTranscript: boolean;
  isReadOnly?: boolean;
}): boolean {
  return Boolean(
    !options.isReadOnly && options.isRecorder && options.role !== 'viewer' && options.hasTranscript,
  );
}

/** Builds a validated input payload for `meetings.voiceCue.draft`. */
export function buildVoiceCueDraftInput(meetingId: string):
  | { ok: true; payload: { meetingId: string } }
  | { ok: false; reason: 'invalid-input' } {
  const trimmed = typeof meetingId === 'string' ? meetingId.trim() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { meetingId: trimmed } };
}

function clampNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Sanitizes `meetings.voiceCue.draft` responses into safe non-negative counts. */
export function sanitizeVoiceCueDrafted(
  raw: unknown,
  fallbackMeetingId: string,
): VoiceCueDraftedResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  if (!id) return null;
  return {
    meetingId: id,
    found: clampNonNegInt(obj['found']),
    created: clampNonNegInt(obj['created']),
    duplicate: clampNonNegInt(obj['duplicate']),
    empty: clampNonNegInt(obj['empty']),
    full: clampNonNegInt(obj['full']),
  };
}

/** Non-recorder, non-viewer reader gate for Catch-Up card on published minutes. */
export function canViewCatchUpCard(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    !options.isRecorder &&
      options.role !== 'viewer' &&
      options.hasPublishedMinutes &&
      !options.resultsRestricted &&
      !options.accessRevoked,
  );
}

function sanitizeAiEstimate(raw: unknown): CatchUpAiEstimate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj['inputTokens'] !== 'number' ||
    !Number.isInteger(obj['inputTokens']) ||
    obj['inputTokens'] < 0 ||
    typeof obj['outputTokens'] !== 'number' ||
    !Number.isInteger(obj['outputTokens']) ||
    obj['outputTokens'] < 0
  ) {
    return null;
  }
  const rawCost = obj['cost'];
  const cost = typeof rawCost === 'string' && COST_STR_RE.test(rawCost) ? rawCost : null;
  return {
    inputTokens: obj['inputTokens'],
    outputTokens: obj['outputTokens'],
    cost,
  };
}

const CATCH_UP_REASONS: ReadonlySet<CatchUpBlockedReason> = new Set([
  'off',
  'is_recorder',
  'not_published',
  'redacted',
  'forbidden',
  'paused',
  'budget',
]);

/** Sanitizes `meetings.catchUp.status` responses strictly, capping `yourItems` at 25. */
export function sanitizeCatchUpStatus(
  raw: unknown,
  fallbackMeetingId: string,
): CatchUpStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  if (!id || typeof obj['available'] !== 'boolean') return null;

  const rawReason = obj['reason'];
  const reason: CatchUpBlockedReason | null =
    typeof rawReason === 'string' && CATCH_UP_REASONS.has(rawReason as CatchUpBlockedReason)
      ? (rawReason as CatchUpBlockedReason)
      : null;

  const yourItems: CatchUpYourItem[] = [];
  const seenItemIds = new Set<string>();
  if (Array.isArray(obj['yourItems'])) {
    for (const entry of obj['yourItems']) {
      if (yourItems.length >= CATCH_UP_YOUR_ITEMS_MAX) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec['itemId'] !== 'string' || !isValidUuid(rec['itemId'])) continue;
      const itemId = rec['itemId'].toLowerCase();
      if (seenItemIds.has(itemId)) continue;
      const status = rec['status'] === 'accepted' ? 'accepted' : rec['status'] === 'suggested' ? 'suggested' : null;
      const matchedBy =
        rec['matchedBy'] === 'user_id' ? 'user_id' : rec['matchedBy'] === 'name' ? 'name' : null;
      if (!status || !matchedBy) continue;
      const taskId =
        typeof rec['taskId'] === 'string' && isValidUuid(rec['taskId'])
          ? rec['taskId'].toLowerCase()
          : null;
      const rawWhenDate = rec['whenDate'];
      const whenDate =
        typeof rawWhenDate === 'string' && ISO_DATE_RE.test(rawWhenDate.trim())
          ? rawWhenDate.trim()
          : null;
      seenItemIds.add(itemId);
      yourItems.push({
        itemId,
        title: cleanPrepText(rec['title'], 240),
        who: cleanPrepText(rec['who'], 120),
        when: cleanPrepText(rec['when'], 120),
        whenDate,
        status,
        taskId,
        matchedBy,
      });
    }
  }

  return {
    meetingId: id,
    available: obj['available'],
    reason,
    yourItems,
    estimate: sanitizeAiEstimate(obj['estimate']),
  };
}

/** Sanitizes `meetings.catchUp.write` answers strictly, capping lines at 5 and validating citations. */
export function sanitizeCatchUpAnswer(raw: unknown): CatchUpAnswer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const state =
    obj['state'] === 'written' || obj['state'] === 'none' || obj['state'] === 'failed'
      ? obj['state']
      : null;
  if (!state) return null;

  const rawCode = obj['errorCode'];
  const errorCode =
    typeof rawCode === 'string' && ERROR_CODE_RE.test(rawCode) ? rawCode : null;

  const lines: CatchUpLine[] = [];
  if (Array.isArray(obj['lines'])) {
    for (const entry of obj['lines']) {
      if (lines.length >= CATCH_UP_LINES_MAX) break;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const text = cleanPrepText(rec['text'], CATCH_UP_LINE_MAX);
      if (text.length < CATCH_UP_LINE_MIN) continue;
      const rawCite = rec['cite'];
      if (!rawCite || typeof rawCite !== 'object' || Array.isArray(rawCite)) continue;
      const citeObj = rawCite as Record<string, unknown>;
      if (
        citeObj['kind'] === 'decision' &&
        typeof citeObj['index'] === 'number' &&
        Number.isInteger(citeObj['index']) &&
        citeObj['index'] >= 1 &&
        citeObj['index'] <= 200
      ) {
        lines.push({ text, cite: { kind: 'decision', index: citeObj['index'] } });
      } else if (
        citeObj['kind'] === 'item' &&
        typeof citeObj['itemId'] === 'string' &&
        isValidUuid(citeObj['itemId'])
      ) {
        lines.push({ text, cite: { kind: 'item', itemId: citeObj['itemId'].toLowerCase() } });
      }
    }
  }

  const dropped = Math.min(1000, clampNonNegInt(obj['dropped']));
  return {
    state: state === 'written' && lines.length === 0 ? 'none' : state,
    errorCode,
    lines,
    dropped,
  };
}

/** Maps a Catch-Up run failure errorCode to a safe localized i18n key. */
export function catchUpRunErrorCodeKey(
  errorCode: string | null | undefined,
):
  | 'meetings.detail.catchUp.codes.CATCH_UP_UNPARSABLE'
  | 'meetings.detail.catchUp.codes.CATCH_UP_TIMEOUT'
  | 'meetings.detail.catchUp.codes.CATCH_UP_FAILED'
  | 'meetings.detail.catchUp.codes.CATCH_UP_OFF'
  | 'meetings.detail.catchUp.codes.CATCH_UP_BUSY'
  | 'meetings.detail.catchUp.codes.CATCH_UP_NOT_PUBLISHED'
  | 'meetings.detail.catchUp.codes.CATCH_UP_REDACTED'
  | 'meetings.detail.catchUp.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.catchUp.codes.AI_STOPPED'
  | 'meetings.detail.catchUp.codes.VY_NOT_ALLOWED'
  | 'meetings.detail.catchUp.codes.VY_RUN_BUSY'
  | 'meetings.detail.catchUp.codes.default' {
  switch (errorCode) {
    case 'CATCH_UP_UNPARSABLE':
      return 'meetings.detail.catchUp.codes.CATCH_UP_UNPARSABLE';
    case 'CATCH_UP_TIMEOUT':
      return 'meetings.detail.catchUp.codes.CATCH_UP_TIMEOUT';
    case 'CATCH_UP_FAILED':
      return 'meetings.detail.catchUp.codes.CATCH_UP_FAILED';
    case 'CATCH_UP_OFF':
      return 'meetings.detail.catchUp.codes.CATCH_UP_OFF';
    case 'CATCH_UP_BUSY':
      return 'meetings.detail.catchUp.codes.CATCH_UP_BUSY';
    case 'CATCH_UP_NOT_PUBLISHED':
      return 'meetings.detail.catchUp.codes.CATCH_UP_NOT_PUBLISHED';
    case 'CATCH_UP_REDACTED':
      return 'meetings.detail.catchUp.codes.CATCH_UP_REDACTED';
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.catchUp.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.catchUp.codes.AI_STOPPED';
    case 'VY_NOT_ALLOWED':
      return 'meetings.detail.catchUp.codes.VY_NOT_ALLOWED';
    case 'VY_RUN_BUSY':
      return 'meetings.detail.catchUp.codes.VY_RUN_BUSY';
    default:
      return 'meetings.detail.catchUp.codes.default';
  }
}

/** Classifies a Catch-Up item's due date against a YYYY-MM-DD today ISO string. */
export function classifyCatchUpItemUrgency(
  item: Pick<CatchUpYourItem, 'whenDate'>,
  todayIso: string,
): 'overdue' | 'today' | 'normal' {
  if (!item.whenDate || !ISO_DATE_RE.test(item.whenDate) || !ISO_DATE_RE.test(todayIso)) {
    return 'normal';
  }
  if (item.whenDate < todayIso) return 'overdue';
  if (item.whenDate === todayIso) return 'today';
  return 'normal';
}

/** Sanitizes single-line share text by removing invisible chars, raw UUIDs, and em dashes. */
function sanitizeShareSingleLine(raw: string | null | undefined): string {
  return stripRecapUuids(cleanMeetingPlaceText(raw).replace(/\u2014/gu, '-'));
}

/** Formats Catch-Up items (plus optional Vy lines) as sanitized plain text with zero raw UUIDs. */
export function formatCatchUpPlainText(input: {
  meetingTitle: string;
  yourItems: readonly CatchUpYourItem[];
  vyAnswer?: CatchUpAnswer | null;
  locale: Locale;
}): string | null {
  const hasItems = input.yourItems.length > 0;
  const vyLines = input.vyAnswer?.state === 'written' ? input.vyAnswer.lines : [];
  if (!hasItems && vyLines.length === 0) return null;

  const sections: string[] = [];
  const title = sanitizeShareSingleLine(input.meetingTitle);
  const heading = input.locale === 'vi' ? 'Cập nhật nhanh cuộc họp' : 'Meeting catch-up';
  sections.push(title ? `${heading}: ${title}` : heading);

  if (hasItems) {
    const label = input.locale === 'vi' ? 'Việc của bạn' : 'Your items';
    const lines = input.yourItems.map((item) => {
      const meta: string[] = [];
      const due = item.whenDate ?? sanitizeShareSingleLine(item.when);
      if (due) meta.push(due);
      meta.push(
        item.status === 'accepted'
          ? input.locale === 'vi'
            ? 'Đã tạo việc'
            : 'Task created'
          : input.locale === 'vi'
            ? 'Chờ xác nhận'
            : 'Pending confirmation',
      );
      return `- ${sanitizeShareSingleLine(item.title)} (${meta.join(', ')})`;
    });
    sections.push(`${label}:\n${lines.join('\n')}`);
  }

  if (vyLines.length > 0) {
    const label = input.locale === 'vi' ? 'Tóm tắt nhanh (Do Vy viết)' : 'Quick catch-up (Written by Vy)';
    const lines = vyLines.map((line) => {
      const citeLabel =
        line.cite.kind === 'decision'
          ? input.locale === 'vi'
            ? `[Quyết định #${line.cite.index}]`
            : `[Decision #${line.cite.index}]`
          : input.locale === 'vi'
            ? '[Việc cần làm]'
            : '[Action item]';
      return `- ${sanitizeShareSingleLine(line.text)} ${citeLabel}`;
    });
    sections.push(`${label}:\n${lines.join('\n')}`);
  }

  return sections.join('\n\n');
}

const TRANSLATION_TARGET_SET: ReadonlySet<string> = new Set(TRANSLATION_TARGETS);
const TRANSLATION_STATE_SET: ReadonlySet<string> = new Set(TRANSLATION_STATES);
const TRANSLATION_CODE_SET: ReadonlySet<string> = new Set(TRANSLATION_CODES);

export function isTranslationTarget(value: unknown): value is TranslationTarget {
  return typeof value === 'string' && TRANSLATION_TARGET_SET.has(value);
}

export function isTranslationKey(value: unknown): value is string {
  return typeof value === 'string' && TRANSLATION_KEY_RE.test(value);
}

export function isTranslationHash(value: unknown): value is string {
  return typeof value === 'string' && TRANSLATION_HASH_RE.test(value);
}

/** Matches server zMinutesVersionSegment hidden character check (allows tab/CR/LF). */
export function hasMinutesVersionHiddenChars(text: string): boolean {
  return hasMinutesVersionHiddenCodePoint(text);
}

export function defaultTranslationTargetFor(from: 'vi' | 'en'): TranslationTarget {
  return from === 'vi' ? 'en' : 'vi';
}

export function canViewMinutesVersions(options: {
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    options.role !== 'viewer' &&
      options.hasPublishedMinutes &&
      !options.resultsRestricted &&
      !options.accessRevoked,
  );
}

export function canManageMinutesVersions(options: {
  isRecorder: boolean;
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted?: boolean;
  isReadOnly?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return Boolean(
    !options.isReadOnly &&
      options.isRecorder &&
      options.role !== 'viewer' &&
      options.hasPublishedMinutes &&
      !options.resultsRestricted &&
      !options.accessRevoked,
  );
}

export function canTranslateStage(options: {
  stage: TranslationStage;
  isRecorder: boolean;
  role: OrgRole;
  accessRevoked?: boolean;
}): boolean {
  if (options.accessRevoked || options.role === 'viewer') return false;
  if (options.stage === 'draft' && !options.isRecorder) return false;
  return true;
}

/** Builds a validated payload for translation status, translate, and source RPCs. */
export function buildTranslationRefInput(input: {
  meetingId: string;
  stage: TranslationStage;
  to?: TranslationTarget;
}):
  | { ok: true; payload: { meetingId: string; stage: TranslationStage; to?: TranslationTarget } }
  | { ok: false; reason: 'invalid-input' } {
  const meetingId = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(meetingId)) return { ok: false, reason: 'invalid-input' };
  if (input.stage !== 'draft' && input.stage !== 'published') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.to !== undefined && !isTranslationTarget(input.to)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      meetingId,
      stage: input.stage,
      ...(input.to !== undefined ? { to: input.to } : {}),
    },
  };
}

/** Sanitizes translation status RPC responses strictly. */
export function sanitizeTranslationStatus(
  raw: unknown,
  fallbackMeetingId: string,
): TranslationStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  if (!id || typeof obj['enabled'] !== 'boolean') return null;
  const stage: TranslationStage | null =
    obj['stage'] === 'draft' ? 'draft' : obj['stage'] === 'published' ? 'published' : null;
  const from: 'vi' | 'en' | null =
    obj['from'] === 'vi' ? 'vi' : obj['from'] === 'en' ? 'en' : null;
  if (!stage || !from || !isTranslationTarget(obj['to'])) return null;
  const reason: 'off' | 'nothing' | null =
    obj['reason'] === 'off' ? 'off' : obj['reason'] === 'nothing' ? 'nothing' : null;
  const targets: TranslationTarget[] = [];
  if (Array.isArray(obj['targets'])) {
    for (const item of obj['targets']) {
      if (isTranslationTarget(item) && !targets.includes(item) && targets.length < TRANSLATION_TARGETS.length) {
        targets.push(item);
      }
    }
  }
  if (targets.length === 0) {
    targets.push(obj['to']);
  }
  return {
    meetingId: id,
    stage,
    enabled: obj['enabled'],
    reason,
    from,
    to: obj['to'],
    targets,
    estimate: sanitizeAiEstimate(obj['estimate']),
  };
}

function sanitizeMultilineSegmentText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sliceUtf16Safe(
    stripMinutesVersionHiddenAndLoneSurrogates(raw),
    TRANSLATION_SEGMENT_TEXT_MAX,
  );
}

/** Sanitizes private translation list RPC responses strictly. */
export function sanitizeTranslations(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingTranslations | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  if (!id || !Array.isArray(obj['translations'])) return null;

  const maxTranslations = TRANSLATION_STAGES.length * TRANSLATION_TARGETS.length;
  const translations: TranslationView[] = [];
  for (const entry of obj['translations']) {
    if (translations.length >= maxTranslations) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const stage: TranslationStage | null =
      rec['stage'] === 'draft' ? 'draft' : rec['stage'] === 'published' ? 'published' : null;
    const from: 'vi' | 'en' | null =
      rec['from'] === 'vi' ? 'vi' : rec['from'] === 'en' ? 'en' : null;
    if (!stage || !from || !isTranslationTarget(rec['to'])) continue;
    if (typeof rec['stale'] !== 'boolean' || typeof rec['createdAt'] !== 'string') continue;

    const segments: TranslationSegment[] = [];
    if (Array.isArray(rec['segments'])) {
      for (const seg of rec['segments']) {
        if (segments.length >= TRANSLATION_SEGMENTS_MAX) break;
        if (!seg || typeof seg !== 'object' || Array.isArray(seg)) continue;
        const s = seg as Record<string, unknown>;
        if (!isTranslationKey(s['key']) || typeof s['text'] !== 'string') continue;
        if (typeof s['state'] !== 'string' || !TRANSLATION_STATE_SET.has(s['state'])) continue;
        const codes: TranslationCode[] = [];
        if (Array.isArray(s['codes'])) {
          for (const c of s['codes']) {
            if (
              typeof c === 'string' &&
              TRANSLATION_CODE_SET.has(c) &&
              !codes.includes(c as TranslationCode)
            ) {
              codes.push(c as TranslationCode);
            }
          }
        }
        segments.push({
          key: s['key'],
          text: sanitizeMultilineSegmentText(s['text']),
          state: s['state'] as TranslationState,
          codes,
        });
      }
    }

    translations.push({
      stage,
      from,
      to: rec['to'],
      stale: rec['stale'],
      createdAt: rec['createdAt'],
      segments,
    });
  }

  return { meetingId: id, translations };
}

/** Sanitizes translation run RPC responses strictly. */
export function sanitizeTranslatedResult(
  raw: unknown,
  fallbackMeetingId: string,
): TranslatedResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  const stage: TranslationStage | null =
    obj['stage'] === 'draft' ? 'draft' : obj['stage'] === 'published' ? 'published' : null;
  const state = obj['state'] === 'ready' ? 'ready' : obj['state'] === 'failed' ? 'failed' : null;
  if (!id || !stage || !state) return null;
  const runId =
    typeof obj['runId'] === 'string' && isValidUuid(obj['runId'])
      ? obj['runId'].toLowerCase()
      : null;
  const errorCode =
    typeof obj['errorCode'] === 'string' && ERROR_CODE_RE.test(obj['errorCode'])
      ? obj['errorCode']
      : null;
  return { meetingId: id, stage, runId, state, errorCode };
}

/** Sanitizes translation source RPC responses strictly. */
export function sanitizeTranslationSource(raw: unknown): TranslationSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['meetingId'] !== 'string' || !isValidUuid(obj['meetingId'])) return null;
  const stage: TranslationStage | null =
    obj['stage'] === 'draft' ? 'draft' : obj['stage'] === 'published' ? 'published' : null;
  const from: 'vi' | 'en' | null =
    obj['from'] === 'vi' ? 'vi' : obj['from'] === 'en' ? 'en' : null;
  if (!stage || !from || !isTranslationTarget(obj['to']) || !isTranslationHash(obj['hash'])) {
    return null;
  }
  if (!Array.isArray(obj['segments'])) return null;
  const segments: TranslationSourceSegment[] = [];
  const seenKeys = new Set<string>();
  for (const entry of obj['segments']) {
    if (segments.length >= TRANSLATION_SEGMENTS_MAX) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (!isTranslationKey(rec['key']) || typeof rec['text'] !== 'string') continue;
    if (seenKeys.has(rec['key'])) continue;
    seenKeys.add(rec['key']);
    segments.push({ key: rec['key'], text: rec['text'] });
  }
  if (segments.length === 0) return null;
  return {
    meetingId: obj['meetingId'].toLowerCase(),
    stage,
    from,
    to: obj['to'],
    hash: obj['hash'],
    segments,
  };
}

/** Sanitizes `meetings.minutesVersion.get` responses strictly. */
export function sanitizeMinutesVersions(
  raw: unknown,
  fallbackMeetingId: string,
): MeetingMinutesVersions | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj['meetingId'] === 'string' && isValidUuid(obj['meetingId'])
      ? obj['meetingId'].toLowerCase()
      : isValidUuid(fallbackMeetingId)
        ? fallbackMeetingId.toLowerCase()
        : null;
  const from: 'vi' | 'en' | null =
    obj['from'] === 'vi' ? 'vi' : obj['from'] === 'en' ? 'en' : null;
  if (!id || !from || !Array.isArray(obj['versions'])) return null;

  const versions: MinutesVersion[] = [];
  const seenLangs = new Set<TranslationTarget>();
  for (const entry of obj['versions']) {
    if (versions.length >= TRANSLATION_TARGETS.length) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (!isTranslationTarget(rec['language']) || seenLangs.has(rec['language'])) continue;
    if (typeof rec['publishedAt'] !== 'string' || !Array.isArray(rec['segments'])) continue;
    const segments: MinutesVersionSegment[] = [];
    const seenKeys = new Set<string>();
    for (const seg of rec['segments']) {
      if (segments.length >= TRANSLATION_SEGMENTS_MAX) break;
      if (!seg || typeof seg !== 'object' || Array.isArray(seg)) continue;
      const s = seg as Record<string, unknown>;
      if (!isTranslationKey(s['key']) || typeof s['text'] !== 'string') continue;
      const text = sanitizeMultilineSegmentText(s['text']).trim();
      if (text === '' || seenKeys.has(s['key'])) continue;
      seenKeys.add(s['key']);
      segments.push({ key: s['key'], text });
    }
    if (segments.length === 0) continue;
    seenLangs.add(rec['language']);
    versions.push({
      language: rec['language'],
      publishedAt: rec['publishedAt'],
      segments,
    });
  }

  return { meetingId: id, from, versions };
}

/** Prefills recorder editable bilingual draft from fresh private translation, existing published version, or blank. */
export function prefillMinutesVersionDraft(input: {
  sourceSegments: readonly TranslationSourceSegment[];
  freshTranslation?: TranslationView | null;
  existingVersion?: MinutesVersion | null;
}): Record<string, string> {
  const out: Record<string, string> = {};
  if (input.freshTranslation && !input.freshTranslation.stale) {
    const byKey = new Map(input.freshTranslation.segments.map((s) => [s.key, s]));
    for (const seg of input.sourceSegments) {
      const hit = byKey.get(seg.key);
      out[seg.key] = hit && hit.state !== 'refused' ? hit.text : '';
    }
    return out;
  }
  if (input.existingVersion) {
    const byKey = new Map(input.existingVersion.segments.map((s) => [s.key, s.text]));
    for (const seg of input.sourceSegments) {
      out[seg.key] = byKey.get(seg.key) ?? '';
    }
    return out;
  }
  for (const seg of input.sourceSegments) {
    out[seg.key] = '';
  }
  return out;
}

export type MinutesVersionPublishBuildFailure =
  | 'invalid-input'
  | 'incomplete'
  | 'hidden-chars'
  | 'segment-too-long'
  | 'too-large';

/** Validates and builds `meetings.minutesVersion.publish` payload strictly in source segment order. */
export function buildMinutesVersionPublishPayload(input: {
  meetingId: string;
  language: TranslationTarget;
  hash: string;
  runId?: string | null;
  sourceSegments: readonly TranslationSourceSegment[];
  draft: Readonly<Record<string, string>>;
}):
  | {
      ok: true;
      payload: {
        meetingId: string;
        language: TranslationTarget;
        hash: string;
        runId?: string;
        segments: MinutesVersionSegment[];
      };
    }
  | { ok: false; reason: MinutesVersionPublishBuildFailure; missingCount?: number } {
  const meetingId = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (
    !isValidUuid(meetingId) ||
    !isTranslationTarget(input.language) ||
    !isTranslationHash(input.hash) ||
    input.sourceSegments.length === 0 ||
    input.sourceSegments.length > TRANSLATION_SEGMENTS_MAX
  ) {
    return { ok: false, reason: 'invalid-input' };
  }

  let missingCount = 0;
  const segments: MinutesVersionSegment[] = [];
  for (const seg of input.sourceSegments) {
    if (!isTranslationKey(seg.key)) return { ok: false, reason: 'invalid-input' };
    const raw = input.draft[seg.key] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '') {
      missingCount += 1;
      continue;
    }
    if (trimmed.length > TRANSLATION_SEGMENT_TEXT_MAX) {
      return { ok: false, reason: 'segment-too-long' };
    }
    if (hasMinutesVersionHiddenChars(trimmed)) {
      return { ok: false, reason: 'hidden-chars' };
    }
    segments.push({ key: seg.key, text: trimmed });
  }

  if (missingCount > 0) {
    return { ok: false, reason: 'incomplete', missingCount };
  }

  const encodedBytes = new TextEncoder().encode(JSON.stringify(segments)).length;
  if (encodedBytes > MINUTES_VERSION_BYTES_MAX) {
    return { ok: false, reason: 'too-large' };
  }

  const runId =
    typeof input.runId === 'string' && isValidUuid(input.runId.trim())
      ? input.runId.trim().toLowerCase()
      : undefined;

  return {
    ok: true,
    payload: {
      meetingId,
      language: input.language,
      hash: input.hash,
      ...(runId !== undefined ? { runId } : {}),
      segments,
    },
  };
}

/** Sanitizes `meetings.minutesVersion.publish` response. */
export function sanitizeMinutesVersionPublished(raw: unknown): MinutesVersionPublishedResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['meetingId'] !== 'string' || !isValidUuid(obj['meetingId'])) return null;
  if (!isTranslationTarget(obj['language'])) return null;
  if (typeof obj['segments'] !== 'number' || !Number.isInteger(obj['segments']) || obj['segments'] < 1) {
    return null;
  }
  return {
    meetingId: obj['meetingId'].toLowerCase(),
    language: obj['language'],
    segments: obj['segments'],
  };
}

/** Builds a validated payload for `meetings.minutesVersion.unpublish`. */
export function buildMinutesVersionUnpublishPayload(input: {
  meetingId: string;
  language: TranslationTarget;
}):
  | { ok: true; payload: { meetingId: string; language: TranslationTarget } }
  | { ok: false; reason: 'invalid-input' } {
  const meetingId = typeof input.meetingId === 'string' ? input.meetingId.trim() : '';
  if (!isValidUuid(meetingId) || !isTranslationTarget(input.language)) {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { meetingId, language: input.language } };
}

/** Sanitizes `meetings.minutesVersion.unpublish` response. */
export function sanitizeMinutesVersionUnpublished(
  raw: unknown,
): MinutesVersionUnpublishedResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['meetingId'] !== 'string' || !isValidUuid(obj['meetingId'])) return null;
  if (!isTranslationTarget(obj['language']) || typeof obj['removed'] !== 'boolean') return null;
  return {
    meetingId: obj['meetingId'].toLowerCase(),
    language: obj['language'],
    removed: obj['removed'],
  };
}

/** Maps a translation run failure errorCode to a safe localized i18n key. */
export function translationRunErrorCodeKey(
  errorCode: string | null | undefined,
):
  | 'meetings.detail.translation.codes.AI_BUDGET_EXHAUSTED'
  | 'meetings.detail.translation.codes.AI_STOPPED'
  | 'meetings.detail.translation.codes.TRANSLATE_TIMEOUT'
  | 'meetings.detail.translation.codes.TRANSLATE_FAILED'
  | 'meetings.detail.translation.codes.TRANSLATE_UNPARSABLE'
  | 'meetings.detail.translation.codes.TRANSLATE_EMPTY'
  | 'meetings.detail.translation.codes.TRANSLATE_TOO_LONG'
  | 'meetings.detail.translation.codes.TRANSLATE_NOTHING'
  | 'meetings.detail.translation.codes.TRANSLATION_STALE'
  | 'meetings.detail.translation.codes.default' {
  switch (errorCode) {
    case 'AI_BUDGET_EXHAUSTED':
      return 'meetings.detail.translation.codes.AI_BUDGET_EXHAUSTED';
    case 'AI_STOPPED':
      return 'meetings.detail.translation.codes.AI_STOPPED';
    case 'TRANSLATE_TIMEOUT':
      return 'meetings.detail.translation.codes.TRANSLATE_TIMEOUT';
    case 'TRANSLATE_FAILED':
      return 'meetings.detail.translation.codes.TRANSLATE_FAILED';
    case 'TRANSLATE_UNPARSABLE':
      return 'meetings.detail.translation.codes.TRANSLATE_UNPARSABLE';
    case 'TRANSLATE_EMPTY':
      return 'meetings.detail.translation.codes.TRANSLATE_EMPTY';
    case 'TRANSLATE_TOO_LONG':
      return 'meetings.detail.translation.codes.TRANSLATE_TOO_LONG';
    case 'TRANSLATE_NOTHING':
      return 'meetings.detail.translation.codes.TRANSLATE_NOTHING';
    case 'TRANSLATION_STALE':
      return 'meetings.detail.translation.codes.TRANSLATION_STALE';
    default:
      return 'meetings.detail.translation.codes.default';
  }
}

/** Maps a segment translation warning/refusal code to a localized badge key. */
export function translationCodeLabelKey(
  code: TranslationCode,
):
  | 'meetings.detail.translation.marks.NUMBER_DROPPED'
  | 'meetings.detail.translation.marks.NAME_ADDED'
  | 'meetings.detail.translation.marks.DATE_CHANGED'
  | 'meetings.detail.translation.marks.MISSING'
  | 'meetings.detail.translation.marks.EMPTY'
  | 'meetings.detail.translation.marks.TOO_LONG'
  | 'meetings.detail.translation.marks.UNCHANGED'
  | 'meetings.detail.translation.marks.INVENTED_NUMBER'
  | 'meetings.detail.translation.marks.CONTACT_ADDED'
  | 'meetings.detail.translation.marks.NEGATION_CHANGED' {
  switch (code) {
    case 'NUMBER_DROPPED':
      return 'meetings.detail.translation.marks.NUMBER_DROPPED';
    case 'NAME_ADDED':
      return 'meetings.detail.translation.marks.NAME_ADDED';
    case 'DATE_CHANGED':
      return 'meetings.detail.translation.marks.DATE_CHANGED';
    case 'MISSING':
      return 'meetings.detail.translation.marks.MISSING';
    case 'EMPTY':
      return 'meetings.detail.translation.marks.EMPTY';
    case 'TOO_LONG':
      return 'meetings.detail.translation.marks.TOO_LONG';
    case 'UNCHANGED':
      return 'meetings.detail.translation.marks.UNCHANGED';
    case 'INVENTED_NUMBER':
      return 'meetings.detail.translation.marks.INVENTED_NUMBER';
    case 'CONTACT_ADDED':
      return 'meetings.detail.translation.marks.CONTACT_ADDED';
    case 'NEGATION_CHANGED':
      return 'meetings.detail.translation.marks.NEGATION_CHANGED';
  }
}

/** Returns the localized display name key for a translation target language. */
export function translationLanguageNameKey(
  lang: TranslationTarget,
):
  | 'meetings.detail.translation.lang.vi'
  | 'meetings.detail.translation.lang.en'
  | 'meetings.detail.translation.lang.zh'
  | 'meetings.detail.translation.lang.ja'
  | 'meetings.detail.translation.lang.ko' {
  switch (lang) {
    case 'vi':
      return 'meetings.detail.translation.lang.vi';
    case 'en':
      return 'meetings.detail.translation.lang.en';
    case 'zh':
      return 'meetings.detail.translation.lang.zh';
    case 'ja':
      return 'meetings.detail.translation.lang.ja';
    case 'ko':
      return 'meetings.detail.translation.lang.ko';
  }
}

/**
 * Formats an active published bilingual minutes version into sanitized plain text for 1-tap
 * Copy / Share with zero raw UUIDs and zero unreviewed private machine translation text.
 */
export function formatPublishedMinutesVersionForShare(input: {
  title: string;
  heldAtLabel?: string | null;
  place?: string | null;
  version: MinutesVersion;
  publishedItems?: readonly Pick<MeetingActionItem, 'id' | 'who' | 'when' | 'whenDate'>[];
  locale: Locale;
}): string | null {
  const byKey = new Map(input.version.segments.map((s) => [s.key, s.text]));
  const summary = sanitizeEmailBlockText(byKey.get('summary') ?? '');
  const decisions: string[] = [];
  const items: Array<{ id: string; text: string }> = [];

  for (const seg of input.version.segments) {
    if (seg.key.startsWith('decision:')) {
      const cleaned = sanitizeEmailBlockText(seg.text);
      if (cleaned) decisions.push(cleaned);
    } else if (seg.key.startsWith('item:')) {
      const cleaned = sanitizeEmailBlockText(seg.text);
      if (cleaned) items.push({ id: seg.key.slice('item:'.length), text: cleaned });
    }
  }

  if (!summary && decisions.length === 0 && items.length === 0) return null;

  const isVi = input.version.language === 'vi' || (input.version.language !== 'en' && input.locale === 'vi');
  const sections: string[] = [];
  const headerLines: string[] = [];
  const cleanTitle = sanitizeShareSingleLine(input.title);
  if (cleanTitle) headerLines.push(cleanTitle);
  const heldAt = sanitizeShareSingleLine(input.heldAtLabel);
  if (heldAt) headerLines.push(heldAt);
  const cleanPlace = sanitizeShareSingleLine(input.place);
  if (cleanPlace) headerLines.push(isVi ? `Địa điểm: ${cleanPlace}` : `Place: ${cleanPlace}`);
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));

  if (summary) {
    sections.push(`${isVi ? 'Tóm tắt' : 'Summary'}:\n${summary}`);
  }
  if (decisions.length > 0) {
    sections.push(
      `${isVi ? 'Quyết định' : 'Decisions'}:\n${decisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }
  if (items.length > 0) {
    const itemMetaById = new Map((input.publishedItems ?? []).map((it) => [it.id.toLowerCase(), it]));
    const formattedItems = items.map((entry) => {
      const metaRow = itemMetaById.get(entry.id.toLowerCase());
      const meta: string[] = [];
      if (metaRow) {
        const owner = sanitizeShareSingleLine(cleanShareOwner(metaRow.who));
        if (owner) meta.push(owner);
        const due = metaRow.whenDate ?? sanitizeShareSingleLine(metaRow.when);
        if (due) meta.push(due);
      }
      return meta.length > 0 ? `- ${entry.text} (${meta.join(', ')})` : `- ${entry.text}`;
    });
    sections.push(`${isVi ? 'Việc cần làm' : 'Action items'}:\n${formattedItems.join('\n')}`);
  }

  return sections.join('\n\n');
}
