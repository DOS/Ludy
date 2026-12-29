// SPDX-License-Identifier: AGPL-3.0-only
// The built-in implementation of Vy's memory port (ADR-0049 decision 9, issue #2783): a deployment on `docker compose up` has no outside
// service, so memory is the member's own rows of ludy_kernel.member_vy_memory, read and written only through the member's own commands, in the
// member's own user context. Asking about anyone else is refused before a command is run, and the database would refuse it anyway (the
// restrictive policy shows a member their own rows only). Knowledge has no declared queries yet: a feature that asks gets no passages.
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  DecisionConflictModelError, DECISION_CONFLICT_TIMEOUT_MS, generateMeetingDecisionConflictText,
  PayPromiseModelError, PAY_PROMISE_TIMEOUT_MS, generateMeetingPayPromiseText,
  generateMeetingLabelSuggestText, LABEL_SUGGEST_TIMEOUT_MS, LabelSuggestModelError,
  generateMeetingWordLookalikesText, WORD_LOOKALIKES_TIMEOUT_MS, WordLookalikesModelError,
  generateMeetingSpeakerGuessText, SPEAKER_GUESS_TIMEOUT_MS, SpeakerGuessModelError,
  generateMeetingDealUpdateText, DEAL_UPDATE_TIMEOUT_MS, DealUpdateModelError,
  ADHERENCE_TIMEOUT_MS, AdherenceModelError, generateMeetingAdherenceText,
  ASK_TIMEOUT_MS, DIGEST_TIMEOUT_MS, DigestModelError, generateMeetingDigestText,
  OPEN_FOCUS_TIMEOUT_MS, OpenFocusModelError, generateMeetingOpenFocusText,
  CUSTOMER_VOICE_TIMEOUT_MS, CustomerVoiceModelError, generateMeetingCustomerVoiceText,
  PROJECT_STATUS_TIMEOUT_MS, ProjectStatusModelError, generateMeetingProjectStatusText,
  ASSIGNEE_TIMEOUT_MS, AssigneeModelError, generateMeetingAssigneeText,
  AiBudgetExhaustedError, AiMeterMissingError, AskModelError,
  BRIEF_TIMEOUT_MS, BriefModelError, CHAPTERS_TIMEOUT_MS, ChaptersModelError,
  generateMeetingBriefText, generateMeetingChaptersText,
  SUMMARY_TIMEOUT_MS, SummaryModelError, TASKS_FROM_NOTE_TIMEOUT_MS, TasksFromNoteModelError,
  KICKOFF_FROM_NOTE_TIMEOUT_MS, KickoffFromNoteModelError, generateKickoffFromNoteText,
  TranslationModelError, aiCost, generateMeetingAskText, generateMeetingSummaryText,
  generateMeetingTranslationText, generateNoteOrganizeText, generateNoteSummaryText,
  generateTasksFromNoteText, generateTasksFromSourceText, generateTodoPlanText,
  generateTodoSuggestText, withAiScope, type AiConfig, type AiMeter,
  generateMeetingTitleText, TITLE_TIMEOUT_MS, TitleModelError,
  generateMeetingCommitmentsText, COMMITMENTS_TIMEOUT_MS, CommitmentsModelError,
  generateMeetingFollowupNoteText, FOLLOWUP_NOTE_TIMEOUT_MS, FollowupNoteModelError,
  generateMeetingFollowupReplyText, FOLLOWUP_REPLY_TIMEOUT_MS, FollowupReplyModelError,
  OPEN_POINTS_TIMEOUT_MS, PROCEDURE_TIMEOUT_MS, ProcedureModelError, generateMeetingProcedureText,
  OpenPointsModelError, generateMeetingOpenPointsText,
  CATCH_UP_TIMEOUT_MS, CatchUpModelError, generateMeetingCatchUpText,
  CHAT_RECAP_TIMEOUT_MS, ChatRecapModelError, generateMeetingChatRecapText,
  SHARE_CHECK_TIMEOUT_MS, ShareCheckModelError, generateMeetingShareCheckText,
  NOTES_MINUTES_TIMEOUT_MS, NotesMinutesModelError, generateMeetingNotesMinutesText,
  SALES_INSIGHT_TIMEOUT_MS, SalesInsightModelError, generateMeetingSalesInsightText,
  TEMPLATE_SUGGEST_TIMEOUT_MS, TemplateSuggestModelError, generateMeetingTemplateSuggestText,
  QUOTE_CHECK_TIMEOUT_MS, QuoteCheckModelError, generateMeetingQuoteCheckText,
} from '@ludy/agent';
import {
  DecisionConflictError, findDecisionConflicts, PayPromiseError, proposeMeetingPayPromise,
  serializePayPromiseSubject, LABEL_SUGGEST_LIMITS, LabelSuggestError, suggestMeetingLabels, type LabelRules,
  WordLookalikesError, suggestWordLookalikes, SpeakerGuessError, guessSpeakers, serializeSpeakerGuessSubject,
  DealUpdateError, proposeDealUpdate, AdherenceError, checkAgenda, NOTE_AI_LIMITS, NOTE_AI_TIMEOUT_MS,
  NOTE_SOP_LIMITS, NoteSopStandardizeError, NOTE_WIKI_AUDIT_LIMITS, NoteWikiAuditError,
  auditWikiDeterministic, buildWikiAuditSummaryDeterministic, normalizeWikiTitleForAudit, runNoteWikiAudit,
  type NoteWikiAuditDoc,
  TASKS_FROM_NOTE_LIMITS, AskError, DigestError, writeDigest, AssigneeError, pickAssignee,
  NOTE_TRANSCRIPT_LIMITS, NoteTranscriptError, parseTranscriptLinear, parseTranscriptToNoteDeterministic,
  proposeNoteFromTranscript, sanitizeTranscriptProposalForFallback,
  OpenFocusError, pickOpenFocus, CustomerVoiceError, rollUpCustomerVoice, hasBareLink, inventsLink,
  ProjectStatusError, writeProjectStatus,
  BriefError, writeBrief, ChaptersError, chapterMeeting, NoteAiError, NoteAiModelError,
  NoteOrganizeError, NoteKnowledgeQaError, NoteSelectionAiError, TodoPlanError, WeeklyFocusPlanError, SummaryError, TasksFromNoteError, TasksFromSourceError, KickoffFromNoteError,
  KICKOFF_FROM_NOTE_LIMITS, parseNoteToProjectKickoffDeterministic, proposeKickoffFromNote, sanitizeKickoffDraftForFallback,
  TranslationError, askAcrossDecisions, askAcrossMeetings, bindPorts, buildDeterministicDailyReview, buildDeterministicWeeklyFocusPlan, deterministicKnowledgeQaAnswer, deterministicNoteSelectionTransform, noKnowledge,
  organizeUnfiledNotes, planTodosForToday, planWeeklyFocusWithVy, privateText, proposeTasksFromNote, proposeTasksFromSource,
  revealPrivateText, reviewDayWithVy, runNoteKnowledgeQa, runNoteSelectionTransform, runNoteSopStandardize, standardizeNoteToSopDeterministic, enhanceNotes, suggestTodosFromNote, summarizeMeeting, summarizeNote, markPreviousNotes,
  translateSummary, translateTranscriptChunk, planTranscriptChunks, chunkExpectedUsage, lineHash,
  type BoundPorts, type CheckedAnswer, type CheckedWeeklyFocusPlan, type DailyReviewAiInput, type DailyReviewCompletedInput, type DailyReviewUnfinishedInput,
  type DailyReviewUpcomingInput, type MemberRef, type MemoryEntry, type MemoryPort,
  type ModelPort, type NoteOrganizeInputNote, type NoteOrganizeInputNotebook, type NoteSopCandidateNote, type NoteSopSuggestedLink, type Ports,
  type TaskSourceKind, type TodoPlanInputItem, type WeeklyFocusPlanAgentInput, type WeeklyFocusPlanTaskInput, type WeeklyFocusPlanTodoInput, TitleError, suggestMeetingTitles,
  CommitmentsError, listCommitments, FollowupNoteError, draftFollowupPersonalNote,
  FollowupReplyError, checkMeetingFollowupReplies, serializeFollowupReplySubject,
  OpenPointsError, ProcedureError, draftProcedure, type MeetingProcedureAnswer, listOpenPoints,
  titleTranscriptFits, commitmentsTranscriptFits, openPointsTranscriptFits, procedureTranscriptFits,
  CatchUpError, writeCatchUp, ChatRecapError, writeChatRecap, ShareCheckError, writeShareCheck, NotesMinutesError, draftMinutesFromNotes,
  SalesInsightError, analyzeSalesInsight, computeCustomerTalkShare,
  TemplateSuggestError, suggestMeetingTemplate, QuoteCheckError, checkQuoteAgainstMinutes, serializeQuoteCheckSubject,
} from '@ludy/agent/member-vy';
import {
  MEETING_LABELS_MAX, hasDisallowedTranscriptWordChars, zTranscriptWordLookalikesAnswer,
  type TranscriptWordLookalike, type TranscriptWordLookalikesAnswer, type TranscriptWordLookalikesStatus,
  type TranscriptWordMatchesBatch, zSpeakerGuessAnswer, type SpeakerGuessAnswer, type SpeakerGuessFacts,
  type SpeakerGuessStatus, type DecisionAskAnswer, type DecisionAskInput, type DecisionAskLines,
  type DecisionRegisterRow, type DecisionConflictAnswer, type DecisionConflictFacts,
  type PayPromiseFacts, type PayPromiseVyAnswer, transcriptSourceText, withLiveSource, withSourceKey,
  cleanLabelText, labelKey, labelProblem, type LabelSuggestAnswer, type MeetingLabels, type MeetingLabelsInUse,
  type DealUpdateAnswer, type DealUpdateAsk, type DealUpdateStatus, ADHERENCE_ESTIMATE,
  type AdherenceAnswer, type AdherenceAsk, type AdherenceFacts, type AdherenceStatus,
  OPEN_FOCUS_ROWS_MAX, openFocusFallback, openFocusLines, openFocusPickOf, type OpenActionItemsResponse, type OpenFocusAnswer,
  type OpenFocusAsk, type OpenFocusStatus, type OpenFocusWhy,
  CUSTOMER_VOICE_ESTIMATE, customerVoiceEligibleCount, customerVoiceLines, customerVoiceTerms, customerVoiceThemeOf, type CustomerVoiceAnswer, type CustomerVoiceFacts, type CustomerVoiceStatus, type CustomerVoiceWhy,
  PROJECT_STATUS_ESTIMATE, projectStatusEligibleCount, projectStatusLines, projectStatusOpen, projectStatusPointOf, projectStatusTimeline, type ProjectStatusAnswer, type ProjectStatusFacts, type ProjectStatusStatus, type ProjectStatusWhy,
  ASK_ESTIMATE, ASK_HITS_MAX, DIGEST_ESTIMATE, digestLines, factsKeyOf, type DigestAnswer, type DigestAsk,
  type DigestFacts, type DigestStatus, type AssigneeAnswer, type AssigneeAsk, type AssigneeFacts,
  type AssigneeStatus, BRIEF_ESTIMATE, briefLines, briefTypedPieces, type BriefAnswer, type BriefFacts, type BriefStatus,
  type BriefTarget, DEFAULT_TIME_ZONE, todoLocalTime, zNoteTodoSuggestion, zTranscriptTranslationResult, zonedDate,
  templateSections, type AskAnswer, type AskInput, type AskLines, type AskTarget, type AskStatus, type AskWindow,
  type FollowupDraft, type FollowupNoteAnswer, type FollowupNoteAsk, type FollowupNoteStatus,
  type FollowupReplyCheckAnswer, type FollowupReplyFacts, type FollowupReplyStatus,
  type LiveNotesDone, type LiveNotesInput, type MeetingSummaryTemplate, type MinutesTemplateCopy,
  NOTE_KNOWLEDGE_QA_LIMIT_DEFAULT,
  type Note, type NoteKnowledgeCitation, type NoteKnowledgeQaInput, type NoteKnowledgeQaResult,
  type NoteOrganizeInput, type NoteOrganizeResult, type NoteOrganizeSuggestion,
  type NoteSelectionTransformInput, type NoteSelectionTransformResult,
  type NoteStandardizeSopInput, type NoteStandardizeSopResult, type NoteSummary, type NoteVisibility,
  type NoteWikiAuditFinding, type NoteWikiAuditInput, type NoteWikiAuditResult,
  type DailyReviewInput, type DailyReviewResult, type DailyReviewTopPriority, type DailyReviewUnfinishedItem,
  type MyWorkWeekCapacityResult,
  type WeeklyFocusPlanAiState, type WeeklyFocusPlanBlock, type WeeklyFocusPlanInput, type WeeklyFocusPlanReschedule, type WeeklyFocusPlanResult,
  type NoteSuggestTodosInput, type NoteSuggestTodosResult, type NoteSummarizeInput, type NoteSummarizeResult,
  NOTE_TRANSCRIPT_MAX_BYTES, type NoteTranscriptProposeInput, type NoteTranscriptProposeResult,
  type NoteVyResults, type NoteVyStatus, type ProjectSeat, type ProjectTaskSourceType,
  type ProjectKickoffFromNoteStatus, type ProjectKickoffProposeInput, type ProjectKickoffProposeResult,
  type ProjectTasksFromNoteInput, type ProjectTasksFromNoteResult, type ProjectTasksFromNoteStatus,
  type ProjectTasksFromSourceInput, type ProjectTasksFromSourceResult, type ProjectTasksFromSourceStatus,
  type Summarized, type SummaryMailPreview, type SummaryStatus, extractSummaryMailPreview, type TodoPlanFocusItem, type TodoPlanFreeWindow, type TodoPlanInput,
  type TodoPlanRescheduleItem, type TodoPlanResult, type Transcript, type TranscriptSource,
  type TranscriptStarted, type TranscriptTranslated, type TranscriptTranslationStatus, type Translated,
  type TranslationSource, type TranslationTarget, type TranslationStatus, type TitleAnswer,
  type CommitmentsAnswer, type OpenPointsAnswer, type ProcedureAnswer, type ProcedureFacts,
  CATCH_UP_ESTIMATE, type CatchUpAnswer, type CatchUpFacts, type CatchUpStatus,
  CHAT_RECAP_ESTIMATE, chatRecapLines, holdsContactDetail, type ChatRecapAnswer, type ChatRecapFacts, type ChatRecapStatus,
  SHARE_CHECK_ESTIMATE, type ShareCheckAnswer, type ShareCheckFacts, type ShareCheckStatus,
  NOTES_MINUTES_ESTIMATE, type NotesMinutesAnswer, type NotesMinutesFacts, type NotesMinutesStatus,
  type SalesInsightAnswer, type SalesInsightStatus, type TemplateVyAnswer,
  zQuoteCheckAnswer, type QuoteCheckAnswer, type QuoteCheckFacts, type QuoteCheckStatus,
} from '@ludy/kernel-contract';
import { readTasksFromSourceData, type SourceQueryFn } from '@ludy/mod-projects';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { isPositivePrice } from './price.ts';

// The key of the text a summary or chapters run was made from (#5922): the hash of the contract's one canonical text; the copy of the result computes the same hash from what the recorder reads then.
function sourceKeyOf(segments: ReadonlyArray<{ startSeconds: number; endSeconds: number; speakerLabel: string; text: string }>, notes: string | null = null): string {
  return createHash('sha256').update(transcriptSourceText(segments, notes), 'utf8').digest('hex');
}

// The only file of the API that imports the member-Vy entry of the agent package (member-vy-import-allowlist.test.ts): the rest of the kernel gets what it needs from here.
export type { ModelPort } from '@ludy/agent/member-vy';

export function builtInMemory(runtime: Runtime, actor: UserActor, orgId: string): MemoryPort {
  const mine = (who: MemberRef) => {
    if (who.orgId !== orgId || who.memberUserId !== actor.userId) throw new Error('built-in memory answers only about the member it was made for');
  };
  return {
    async read(who) {
      mine(who);
      const { entries } = await runtime.query<{ entries: Array<{ id: string; body: string }> }>('kernel.member_vy.memory.list', {}, { actor, orgId });
      return entries.map((e): MemoryEntry => ({ id: e.id, text: privateText(e.body) }));
    },
    async write(who, text) {
      mine(who);
      return runtime.execute<{ id: string }>('kernel.member_vy.memory.save', { body: text }, { actor, orgId });
    },
    async forget(target) {
      // A source has nothing in the member's own memory (entries are typed by the member, never derived from a note or a meeting).
      if (!('member' in target)) return;
      mine(target.member);
      const { entries } = await runtime.query<{ entries: Array<{ id: string }> }>('kernel.member_vy.memory.list', {}, { actor, orgId });
      for (const entry of entries) await runtime.execute('kernel.member_vy.memory.delete', { id: entry.id }, { actor, orgId });
    },
  };
}

// The recorder's Vy summarizing a meeting, on the API side (#2580, M6 part B2, ADR-0049 stage A, the first interactive caller of the member-Vy kernel pieces). The member waits
// for it, so it is one short request:
//   1. meetings.summary.start, as the recorder: the recorder only, the deployment's switch, a transcript to read; then the kernel's run.start (vy.use, the kill switches, the budget)
//      makes the member's Vy and the run, whose subject is bound to this meeting. Nothing is read or sent before it succeeds.
//   2. the transcript, through the recorder's own read (meetings.transcript.get: the normal user-context query, no new door, audited like any read of it);
//   3. the one model call, outside any transaction, through the member's own meter (the scope carries the run), with a hard timeout and a cap on the transcript (a longer one is
//      refused before any call, never cut). The model has no tools and no schema; its answer is text that the checks in code (packages/agent member-vy/meeting-summary.ts) parse and prune;
//   4. the checked body, or a fixed error code, stored with kernel.member_vy.result.store in the recorder's own session: the row is sealed to the member, nothing is shared.
// Neither the transcript nor the answer is ever logged: a failure is named by a fixed code. The recorder then copies the result into their draft with their own click
// (meetings.summary.copy_result), reads it, and shares it.
export interface MeetingSummaryDeps {
  runtime: Runtime;
  // The deployment's model (AI_BASE_URL and friends) behind the member-Vy model port, or null when there is none: the summary is then off.
  model: ModelPort | null;
  // The meter that asks the database in this member's own authority (AI budget, kill switches, per-member caps).
  meter: (actor: UserActor) => AiMeter | null;
  // The per-member and per-org rate of AI drafts, shared with the other coworkers.
  budget: DraftBudget;
  timeoutMs?: number;
}

const NOTE_AI_MAX_SYSTEM_CHARS = 16_000;
// Worst-case JSON.stringify expansion (\uXXXX 6x on 40_000 note chars) plus title and subject envelope.
const NOTE_AI_MAX_PROMPT_CHARS = NOTE_AI_LIMITS.maxNoteChars * 6 + 4_000;

async function invokeNoteAiModel(
  prompt: { readonly system: string; readonly user: string },
  call: (safePrompt: { system: string; user: string }, abortSignal: AbortSignal) => Promise<{
    text: string;
    usage: { inputTokens?: number | undefined; outputTokens?: number | undefined };
  }>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  if (
    prompt === null ||
    typeof prompt !== 'object' ||
    Array.isArray(prompt) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new NoteAiModelError('failed');
  }
  // Single-read destructure before validation so getter-backed prompt objects cannot mutate between checks and the call.
  let system: unknown;
  let user: unknown;
  try {
    ({ system, user } = prompt);
  } catch {
    throw new NoteAiModelError('failed');
  }
  if (
    typeof system !== 'string' ||
    system.length === 0 ||
    system.length > NOTE_AI_MAX_SYSTEM_CHARS ||
    typeof user !== 'string' ||
    user.length === 0 ||
    user.length > NOTE_AI_MAX_PROMPT_CHARS
  ) {
    throw new NoteAiModelError('failed');
  }
  const safePrompt = { system, user };
  const timeoutSignal = AbortSignal.timeout(Math.min(timeoutMs, NOTE_AI_TIMEOUT_MS));
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
  try {
    const result = await call(safePrompt, signal);
    return {
      text: result.text,
      usage: { inputTokens: result.usage.inputTokens ?? 0, outputTokens: result.usage.outputTokens ?? 0 },
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    console.error('[note-ai-model] model call failed', error instanceof Error ? error.name : typeof error);
    const isTimeout =
      (error instanceof DOMException && error.name === 'TimeoutError') ||
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
    throw new NoteAiModelError(isTimeout ? 'timeout' : 'failed');
  }
}

// The built-in model port for the summary: the deployment's OpenAI-compatible endpoint, through the member's own meter (the call is metered inside it).
export function summaryModelPort(config: AiConfig, timeoutMs: number = SUMMARY_TIMEOUT_MS): ModelPort {
  // A prompt names its own meter key when it is not the summary's: a translation counts under meetings.translate (#3184) and so never cuts off a summary, a transcription or live notes.
  // A question about meetings counts under meetings.ask (#3161) for the same reason.
  return {
    generate: async (_who, prompt, options) => {
      if (prompt === null || typeof prompt !== 'object' || Array.isArray(prompt)) {
        throw new NoteAiModelError('failed');
      }
      // Single-read destructure inside try/catch so hostile or mutating prompt.feature getters fail closed as 'failed'.
      let feature: unknown;
      try {
        ({ feature } = prompt);
      } catch {
        throw new NoteAiModelError('failed');
      }
      switch (feature) {
        case 'meetings.adherence':
          return generateMeetingAdherenceText(config, prompt, Math.min(timeoutMs, ADHERENCE_TIMEOUT_MS));
        case 'meetings.digest':
          return generateMeetingDigestText(config, prompt, Math.min(timeoutMs, DIGEST_TIMEOUT_MS));
        case 'meetings.open_focus':
          return generateMeetingOpenFocusText(config, prompt, Math.min(timeoutMs, OPEN_FOCUS_TIMEOUT_MS));
        case 'meetings.customer_voice':
          return generateMeetingCustomerVoiceText(config, prompt, Math.min(timeoutMs, CUSTOMER_VOICE_TIMEOUT_MS));
        case 'meetings.project_status':
          return generateMeetingProjectStatusText(config, prompt, Math.min(timeoutMs, PROJECT_STATUS_TIMEOUT_MS));
        case 'meetings.assignee':
          return generateMeetingAssigneeText(config, prompt, Math.min(timeoutMs, ASSIGNEE_TIMEOUT_MS));
        case 'meetings.brief':
          return generateMeetingBriefText(config, prompt, Math.min(timeoutMs, BRIEF_TIMEOUT_MS));
        case 'meetings.brief_daily':
          return generateMeetingBriefText(config, prompt, Math.min(timeoutMs, BRIEF_TIMEOUT_MS), 'meetings.brief_daily');
        case 'meetings.chapters':
          return generateMeetingChaptersText(config, prompt, Math.min(timeoutMs, CHAPTERS_TIMEOUT_MS));
        case 'meetings.title':
          return generateMeetingTitleText(config, prompt, Math.min(timeoutMs, TITLE_TIMEOUT_MS));
        case 'meetings.commitments':
          return generateMeetingCommitmentsText(config, prompt, Math.min(timeoutMs, COMMITMENTS_TIMEOUT_MS));
        case 'meetings.template_suggest':
          return generateMeetingTemplateSuggestText(config, prompt, Math.min(timeoutMs, TEMPLATE_SUGGEST_TIMEOUT_MS));
        case 'meetings.decision_conflict':
          return generateMeetingDecisionConflictText(config, prompt, Math.min(timeoutMs, DECISION_CONFLICT_TIMEOUT_MS));
        case 'meetings.pay_promise':
          return generateMeetingPayPromiseText(config, prompt, Math.min(timeoutMs, PAY_PROMISE_TIMEOUT_MS));
        case 'meetings.open_points':
          return generateMeetingOpenPointsText(config, prompt, Math.min(timeoutMs, OPEN_POINTS_TIMEOUT_MS));
        case 'meetings.procedure':
          return generateMeetingProcedureText(config, prompt, Math.min(timeoutMs, PROCEDURE_TIMEOUT_MS));
        case 'meetings.catch_up':
          return generateMeetingCatchUpText(config, prompt, Math.min(timeoutMs, CATCH_UP_TIMEOUT_MS));
        case 'meetings.chat_recap':
          return generateMeetingChatRecapText(config, prompt, Math.min(timeoutMs, CHAT_RECAP_TIMEOUT_MS));
        case 'meetings.share_check':
          return generateMeetingShareCheckText(config, prompt, Math.min(timeoutMs, SHARE_CHECK_TIMEOUT_MS));
        case 'meetings.notes_minutes':
          return generateMeetingNotesMinutesText(config, prompt, Math.min(timeoutMs, NOTES_MINUTES_TIMEOUT_MS));
        case 'meetings.sales_insight':
          return generateMeetingSalesInsightText(config, prompt, Math.min(timeoutMs, SALES_INSIGHT_TIMEOUT_MS));
        case 'meetings.label_suggest':
          return generateMeetingLabelSuggestText(config, prompt, Math.min(timeoutMs, LABEL_SUGGEST_TIMEOUT_MS));
        case 'meetings.word_lookalikes':
          return generateMeetingWordLookalikesText(config, prompt, Math.min(timeoutMs, WORD_LOOKALIKES_TIMEOUT_MS));
        case 'meetings.speaker_guess':
          return generateMeetingSpeakerGuessText(config, prompt, Math.min(timeoutMs, SPEAKER_GUESS_TIMEOUT_MS), options?.signal);
        case 'meetings.followup_note':
          return generateMeetingFollowupNoteText(config, prompt, Math.min(timeoutMs, FOLLOWUP_NOTE_TIMEOUT_MS));
        case 'meetings.followup_reply':
          return generateMeetingFollowupReplyText(config, prompt, Math.min(timeoutMs, FOLLOWUP_REPLY_TIMEOUT_MS));
        case 'meetings.quote_check':
          return generateMeetingQuoteCheckText(config, prompt, Math.min(timeoutMs, QUOTE_CHECK_TIMEOUT_MS));
        case 'meetings.deal_update':
          return generateMeetingDealUpdateText(config, prompt, Math.min(timeoutMs, DEAL_UPDATE_TIMEOUT_MS));
        case 'meetings.translate':
          return generateMeetingTranslationText(config, prompt, timeoutMs);
        case 'meetings.ask':
          return generateMeetingAskText(config, prompt, Math.min(timeoutMs, ASK_TIMEOUT_MS));
        case 'projects.tasks_from_note':
          return generateTasksFromNoteText(config, prompt, Math.min(timeoutMs, TASKS_FROM_NOTE_TIMEOUT_MS));
        case 'projects.tasks_from_source':
          return generateTasksFromSourceText(config, prompt, Math.min(timeoutMs, TASKS_FROM_NOTE_TIMEOUT_MS));
        case 'projects.kickoff_from_note':
          return generateKickoffFromNoteText(config, prompt, Math.min(timeoutMs, KICKOFF_FROM_NOTE_TIMEOUT_MS), options?.signal);
        case 'notes.summary':
          return invokeNoteAiModel(prompt, (safePrompt, signal) => generateNoteSummaryText(config, safePrompt, signal), timeoutMs);
        case 'notes.todo_suggest':
          return invokeNoteAiModel(prompt, (safePrompt, signal) => generateTodoSuggestText(config, safePrompt, signal), timeoutMs);
        case 'notes.todo_plan':
          return invokeNoteAiModel(prompt, (safePrompt, signal) => generateTodoPlanText(config, safePrompt, signal), timeoutMs);
        case 'notes.organize':
          return invokeNoteAiModel(prompt, (safePrompt, signal) => generateNoteOrganizeText(config, safePrompt, signal), timeoutMs, options?.signal);
        case 'meetings.live_summary':
          return generateMeetingSummaryText(config, prompt, timeoutMs, options?.signal, 'meetings.live_summary');
        // The summary and the notes enhance name no feature: they are the port's own, metered as meetings.summary (the enhance is a meetings.summary run).
        case undefined:
        case 'meetings.summary':
          return generateMeetingSummaryText(config, prompt, timeoutMs, options?.signal);
        // A feature with no case of its own is a wiring mistake: it fails with a fixed word instead of being billed as a summary (#7140). The test summary-model-port-features.test.ts keeps every feature of MODEL_FEATURES out of here.
        default:
          throw new NoteAiModelError('failed');
      }
    },
  };
}

const nothingToRemember: Ports['memory'] = { read: async () => [], write: async () => ({ id: 'none' }), forget: async () => undefined };

function codeOf(error: unknown): string {
  if (error instanceof AiBudgetExhaustedError) return 'AI_BUDGET_EXHAUSTED';
  if (error instanceof SummaryError) return error.code;
  if (error instanceof SummaryModelError) return error.kind === 'timeout' ? 'SUMMARY_TIMEOUT' : 'SUMMARY_FAILED';
  if (error instanceof TranslationError) return error.code;
  if (error instanceof TranslationModelError) return error.kind === 'timeout' ? 'TRANSLATE_TIMEOUT' : 'TRANSLATE_FAILED';
  if (error instanceof AskError) return error.code;
  if (error instanceof AskModelError) return error.kind === 'timeout' ? 'ASK_TIMEOUT' : 'ASK_FAILED';
  if (error instanceof ChaptersError) return error.code;
  if (error instanceof ChaptersModelError) return error.kind === 'timeout' ? 'CHAPTERS_TIMEOUT' : 'CHAPTERS_FAILED';
  if (error instanceof TitleError) return error.code;
  if (error instanceof TitleModelError) return error.kind === 'timeout' ? 'TITLE_TIMEOUT' : 'TITLE_FAILED';
  if (error instanceof CommitmentsError) return error.code;
  if (error instanceof CommitmentsModelError) return error.kind === 'timeout' ? 'COMMITMENTS_TIMEOUT' : 'COMMITMENTS_FAILED';
  if (error instanceof TemplateSuggestError) return error.code;
  if (error instanceof TemplateSuggestModelError) return error.kind === 'timeout' ? 'TEMPLATE_SUGGEST_TIMEOUT' : 'TEMPLATE_SUGGEST_FAILED';
  if (error instanceof DecisionConflictError) return error.code;
  if (error instanceof DecisionConflictModelError) return error.kind === 'timeout' ? 'DECISION_CONFLICT_TIMEOUT' : 'DECISION_CONFLICT_FAILED';
  if (error instanceof PayPromiseError) return error.code;
  if (error instanceof PayPromiseModelError) return error.kind === 'timeout' ? 'PAY_PROMISE_TIMEOUT' : 'PAY_PROMISE_FAILED';
  if (error instanceof OpenPointsError) return error.code;
  if (error instanceof OpenPointsModelError) return error.kind === 'timeout' ? 'OPEN_POINTS_TIMEOUT' : 'OPEN_POINTS_FAILED';
  if (error instanceof ProcedureError) return error.code;
  if (error instanceof ProcedureModelError) return error.kind === 'timeout' ? 'PROCEDURE_TIMEOUT' : 'PROCEDURE_FAILED';
  if (error instanceof CatchUpError) return error.code;
  if (error instanceof CatchUpModelError) return error.kind === 'timeout' ? 'CATCH_UP_TIMEOUT' : 'CATCH_UP_FAILED';
  if (error instanceof ChatRecapError) return error.code;
  if (error instanceof ChatRecapModelError) return error.kind === 'timeout' ? 'CHAT_RECAP_TIMEOUT' : 'CHAT_RECAP_FAILED';
  if (error instanceof ShareCheckError) return error.code;
  if (error instanceof ShareCheckModelError) return error.kind === 'timeout' ? 'SHARE_CHECK_TIMEOUT' : 'SHARE_CHECK_FAILED';
  if (error instanceof NotesMinutesError) return error.code;
  if (error instanceof NotesMinutesModelError) return error.kind === 'timeout' ? 'NOTES_MINUTES_TIMEOUT' : 'NOTES_MINUTES_FAILED';
  if (error instanceof SalesInsightError) return error.code;
  if (error instanceof SalesInsightModelError) return error.kind === 'timeout' ? 'SALES_INSIGHT_TIMEOUT' : 'SALES_INSIGHT_FAILED';
  if (error instanceof LabelSuggestError) return error.code;
  if (error instanceof LabelSuggestModelError) return error.kind === 'timeout' ? 'LABEL_SUGGEST_TIMEOUT' : 'LABEL_SUGGEST_FAILED';
  if (error instanceof FollowupNoteError) return error.code;
  if (error instanceof FollowupNoteModelError) return error.kind === 'timeout' ? 'FOLLOWUP_NOTE_TIMEOUT' : 'FOLLOWUP_NOTE_FAILED';
  if (error instanceof FollowupReplyError) return error.code;
  if (error instanceof FollowupReplyModelError) return error.kind === 'timeout' ? 'FOLLOWUP_REPLY_TIMEOUT' : 'FOLLOWUP_REPLY_FAILED';
  if (error instanceof QuoteCheckError) return error.code;
  if (error instanceof QuoteCheckModelError) return error.kind === 'timeout' ? 'QUOTE_CHECK_TIMEOUT' : 'QUOTE_CHECK_FAILED';
  if (error instanceof DealUpdateError) return error.code;
  if (error instanceof DealUpdateModelError) return error.kind === 'timeout' ? 'DEAL_UPDATE_TIMEOUT' : 'DEAL_UPDATE_FAILED';
  if (error instanceof TasksFromNoteError) return error.code;
  if (error instanceof TasksFromSourceError) return error.code;
  if (error instanceof TasksFromNoteModelError) return error.kind === 'timeout' ? 'PROPOSAL_TIMEOUT' : 'PROPOSAL_FAILED';
  if (error instanceof KickoffFromNoteError) return error.code;
  if (error instanceof KickoffFromNoteModelError) return error.kind === 'timeout' ? 'PROPOSAL_TIMEOUT' : 'PROPOSAL_FAILED';
  if (error instanceof NoteAiError) return error.code;
  if (error instanceof TodoPlanError) return error.code;
  if (error instanceof WeeklyFocusPlanError) return error.code;
  if (error instanceof NoteOrganizeError) return error.code;
  if (error instanceof NoteSelectionAiError) return error.code;
  if (error instanceof NoteKnowledgeQaError) return error.code;
  if (error instanceof NoteSopStandardizeError) return error.code;
  if (error instanceof NoteWikiAuditError) return error.code;
  if (error instanceof NoteAiModelError) return error.kind === 'timeout' ? 'NOTE_AI_TIMEOUT' : 'NOTE_AI_FAILED';
  return 'SUMMARY_FAILED';
}

// The fixed code of a failure of a question: the codes of the question's own checks, and a general one (never the summary's) for anything unexpected.
function askCodeOf(error: unknown): string {
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' ? 'ASK_FAILED' : code;
}

function briefCodeOf(error: unknown): string {
  if (error instanceof BriefError) return error.code;
  if (error instanceof BriefModelError) return error.kind === 'timeout' ? 'BRIEF_TIMEOUT' : 'BRIEF_FAILED';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'BRIEF_FAILED' : code;
}

// A title run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function titleCodeOf(error: unknown): string {
  if (error instanceof TitleError || error instanceof TitleModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'TITLE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'TITLE_FAILED' : code;
}

// A label-suggestion run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function labelSuggestCodeOf(error: unknown): string {
  if (error instanceof LabelSuggestError || error instanceof LabelSuggestModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'LABEL_SUGGEST_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'LABEL_SUGGEST_FAILED' : code;
}

// A commitments run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function commitmentsCodeOf(error: unknown): string {
  if (error instanceof CommitmentsError || error instanceof CommitmentsModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'COMMITMENTS_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'COMMITMENTS_FAILED' : code;
}

// A template-suggestion run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function templateSuggestCodeOf(error: unknown): string {
  if (error instanceof TemplateSuggestError || error instanceof TemplateSuggestModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'TEMPLATE_SUGGEST_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'TEMPLATE_SUGGEST_FAILED' : code;
}

// A decision-conflict run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function decisionConflictCodeOf(error: unknown): string {
  if (error instanceof DecisionConflictError || error instanceof DecisionConflictModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'DECISION_CONFLICT_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'DECISION_CONFLICT_FAILED' : code;
}

// A pay-promise run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function payPromiseCodeOf(error: unknown): string {
  if (error instanceof PayPromiseError || error instanceof PayPromiseModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PAY_PROMISE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'PAY_PROMISE_FAILED' : code;
}

// A follow-up reply inspection run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else.
function followupReplyCodeOf(error: unknown): string {
  if (error instanceof FollowupReplyError || error instanceof FollowupReplyModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'FOLLOWUP_REPLY_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'FOLLOWUP_REPLY_FAILED' : code;
}

// An open-points run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function openPointsCodeOf(error: unknown): string {
  if (error instanceof OpenPointsError || error instanceof OpenPointsModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'OPEN_POINTS_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'OPEN_POINTS_FAILED' : code;
}

// A procedure run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" (never the summary's words) for anything else, the deadline's included.
function procedureCodeOf(error: unknown): string {
  if (error instanceof ProcedureError || error instanceof ProcedureModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PROCEDURE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'PROCEDURE_FAILED' : code;
}

function chatRecapCodeOf(error: unknown): string {
  if (error instanceof ChatRecapError || error instanceof ChatRecapModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'CHAT_RECAP_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'CHAT_RECAP_FAILED' : code;
}

function shareCheckCodeOf(error: unknown): string {
  if (error instanceof ShareCheckError || error instanceof ShareCheckModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'SHARE_CHECK_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'SHARE_CHECK_FAILED' : code;
}

function catchUpCodeOf(error: unknown): string {
  if (error instanceof CatchUpError || error instanceof CatchUpModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'CATCH_UP_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'CATCH_UP_FAILED' : code;
}

function notesMinutesCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof NotesMinutesError || error instanceof NotesMinutesModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'NOTES_MINUTES_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'NOTES_MINUTES_FAILED' : code;
}

function wordLookalikesCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof WordLookalikesError) return error.code;
  if (error instanceof WordLookalikesModelError) return error.kind === 'timeout' ? 'WORD_LOOKALIKES_TIMEOUT' : 'WORD_LOOKALIKES_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'WORD_LOOKALIKES_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'WORD_LOOKALIKES_FAILED' : code;
}

function speakerGuessCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof SpeakerGuessError) return error.code;
  if (error instanceof SpeakerGuessModelError) return error.kind === 'timeout' ? 'SPEAKER_GUESS_TIMEOUT' : 'SPEAKER_GUESS_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'SPEAKER_GUESS_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'SPEAKER_GUESS_FAILED' : code;
}

function salesInsightCodeOf(error: unknown): string {
  if (error instanceof SalesInsightError || error instanceof SalesInsightModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'SALES_INSIGHT_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'SALES_INSIGHT_FAILED' : code;
}

// A personal-note follow-up run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" for anything else.
function followupNoteCodeOf(error: unknown): string {
  if (error instanceof FollowupNoteError || error instanceof FollowupNoteModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'FOLLOWUP_NOTE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'FOLLOWUP_NOTE_FAILED' : code;
}

// A deal-update run's failure: its own checks and model errors, the meter's codes, and "failed" or "timeout" for anything else.
function dealUpdateCodeOf(error: unknown): string {
  if (error instanceof DealUpdateError || error instanceof DealUpdateModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'DEAL_UPDATE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'DEAL_UPDATE_FAILED' : code;
}

function tasksFromNoteCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PROPOSAL_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' ? 'PROPOSAL_FAILED' : code;
}

// A hard wall clock over the whole work, whatever the model port does: the member never waits longer.
function withDeadline<T>(work: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (typeof work !== 'function') {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new SummaryModelError('timeout')), ms);
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }
  const controller = new AbortController();
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new SummaryModelError('timeout'));
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    }, ms);
  });
  const pending = Promise.resolve().then(() => work(controller.signal));
  return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

export function runMeetingSummary(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<Summarized> {
  return runRecorderVy(deps, orgId, actor, meetingId, 'summary');
}

// "Viết lại đầy đủ" (Meetings A5, #3163): the same run as the summary, in the same family, with the same feature key, meter, budget line, checks of the recorder and the switch, and private
// result, over the recorder's own rough notes and the transcript. The notes are read as the recorder before anything is spent (none: NOTES_EMPTY); the answer's checks are the agent's
// (the recorder's own lines verbatim, every added line on a real second of the transcript). The recorder then reads the result (meetings.notes.preview) and copies it into their draft
// with meetings.summary.copy_result, as for a summary.
export function runNotesEnhance(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<Summarized> {
  return runRecorderVy(deps, orgId, actor, meetingId, 'notes');
}

async function runRecorderVy(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string, kind: 'summary' | 'notes'): Promise<Summarized> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Summaries by Vy are not turned on here; type the summary by hand');
  // Only the recorder with the switch on spends the member's and the org's rate: anyone else is refused here with the precise answer, before a ticket is taken
  // (so a member cannot use up the org's few summaries a minute by asking about meetings they did not record).
  const allowed = await deps.runtime.query<{ enabled: boolean; reason: 'off' | 'not_recorder' | null }>('meetings.summary.status', { meetingId }, as);
  if (!allowed.enabled) {
    // The refusal is the status's own answer: no command runs, so a refused member can never leave a run behind.
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to summarize it');
    throw new DomainError('SUMMARY_OFF', 422, 'Summaries by Vy are not turned on here; type the summary by hand');
  }
  // The notes are the recorder's own, read as the recorder: an empty box is refused here, before a ticket is taken or a run made.
  let notes = '';
  if (kind === 'notes') {
    notes = (await deps.runtime.query<{ body: string }>('meetings.notes.get', { meetingId }, as)).body;
    if (notes.trim() === '') throw new DomainError('NOTES_EMPTY', 422, 'Write some notes first');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SUMMARY_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // 1. The checks come first: the recorder, the switch, a transcript, vy.use, the kill switches and the budget. A refusal here has made no run.
    const started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.summary.start', { meetingId }, as);
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<Summarized> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-summary] failed result not stored: ${codeOf(storeError)}`);
      }
      console.error(`[meetings-summary] run failed: ${errorCode}`);
      return { meetingId, runId, state: 'failed', errorCode };
    };
    let body: string;
    try {
      // 2. The recorder's own read of the transcript, and of the meeting's language.
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en'; summaryTemplate: MeetingSummaryTemplate; minutesTemplate: MinutesTemplateCopy | null }>('meetings.meeting.get', { meetingId }, as);
      // The minutes template the recorder picked (A4, #3162): the same run fills its sections; the templates are code, the model only writes the text. On a template the org wrote (#3578) the
      // sections are the meeting's own copy, and the run carries the copy's hash so the save can tell it from a run made for another layout.
      const copy = meeting.minutesTemplate;
      // A custom meeting without its copy cannot be (the database refuses it), and a run for it must never go as a general one labelled custom: it fails closed.
      if (meeting.summaryTemplate === 'custom' && !copy) throw new Error('MINUTES_TEMPLATE_COPY_MISSING');
      const template = copy
        ? { code: meeting.summaryTemplate, sections: templateSections(meeting.summaryTemplate, copy.sections), hash: copy.hash }
        : { code: meeting.summaryTemplate, sections: templateSections(meeting.summaryTemplate) };
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      // The people of the meeting, by display name, as the recorder reads them: the summary may suggest which of them a speaker is (#3502). Only the summary asks; the notes run does not.
      const attendees = kind === 'summary' ? (await deps.runtime.query<{ names: string[] }>('meetings.summary.attendees', { meetingId }, as)).names : [];
      // The organization's glossary (#4043, #8321): recorder-only read for summary and notes-enhance runs (own note lines stay verbatim; only Vy's added lines use glossary spelling).
      const glossary = (await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as)).terms;
      // 3. The one call, outside any transaction, in the scope of this run.
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, ports);
      const result = await withDeadline(
        // Both kinds answer one checked body (as private text); the rest of each result is not used here.
        (signal) =>
          withAiScope({ orgId, memberRunId: runId, meter }, async () => ({
            body: (
              kind === 'notes'
                ? await enhanceNotes({ segments, language: meeting.language, template, notes, glossary }, bound, { signal })
                : await summarizeMeeting({ segments, language: meeting.language, template, attendees, glossary }, bound, { signal })
            ).body,
          })),
        timeoutMs,
      );
      // The key of the text this run was made from goes in the stored result: the copy refuses it once that text has changed (an erase, a redaction, a correction; #5922).
      body = withSourceKey(revealPrivateText(result.body), sourceKeyOf(segments, kind === 'notes' ? notes : null));
    } catch (error: unknown) {
      // Any failure before the answer is named by a fixed code and stored as the run's failed result (a refusal of a read included: the run must not stay open).
      return await fail(codeOf(error));
    }
    // 4. Stored in the recorder's own Vy result, bound to this run. The kernel re-checks the kill switches here and may keep the text out: its answer is the state.
    // A run that is no longer live is the caller's to see (VY_RUN_NOT_LIVE); another refusal of the store is named and stored like any failure.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') throw error;
      return await fail(codeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-summary] run failed: AI_STOPPED');
      return { meetingId, runId, state: 'failed', errorCode: 'AI_STOPPED' };
    }
    // The recorder's notice that the draft is waiting (#3730, #13619): only for a summary (not the notes run), only once the result is stored as ready, and best effort: a notice that could not be
    // queued never fails the run, and a failed run (every path above) sends nothing. The outbox event holds ids and the language; the optional bounded preview goes only to the 36h sealed preview table.
    if (kind === 'summary') {
      const preview = extractSummaryMailPreview(body);
      await notifySummaryReady(deps.runtime, as, { meetingId, runId, ...(preview ? { preview } : {}) });
    }
    return { meetingId, runId, state: 'ready', errorCode: null };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy writing the table of contents of one meeting (#3844, ADR-0049 stage A): the summary's run in a smaller form. The checks come first (meetings.chapters.status: the deployment's switch,
// the recorder; then a draft-budget ticket; then meetings.chapters.start, which makes the member's Vy run under the kernel's vy.use, kill-switch and budget checks), the transcript is read as the
// recorder, the one model call runs outside any transaction through the member's own meter under meetings.chapters, and the checked chapters are stored as the recorder's private, tainted result.
// The recorder then copies the result into their draft (meetings.chapters.copy_result). A failure at any step is a fixed code stored as the run's failed result.
export function runMeetingChapters(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<Summarized> {
  return runChapters(deps, orgId, actor, meetingId);
}

// The fixed code of a failure of a chapters run: the codes of its own checks, and its own words (never the summary's) for a timeout and for anything unexpected.
function chaptersCodeOf(error: unknown): string {
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' ? 'CHAPTERS_FAILED' : code === 'SUMMARY_TIMEOUT' ? 'CHAPTERS_TIMEOUT' : code;
}

async function runChapters(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<Summarized> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the chapters by hand');
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.chapters.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for its chapters');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    // No run exists yet, so there is no run id to answer with: the refusal is the one the kernel gives for a paused or spent AI.
    if (allowed.reason === 'paused' || allowed.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the chapters by hand');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SUMMARY_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.chapters.start', { meetingId }, as);
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<Summarized> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-chapters] failed result not stored: ${chaptersCodeOf(storeError)}`);
      }
      console.error(`[meetings-chapters] run failed: ${errorCode}`);
      return { meetingId, runId, state: 'failed', errorCode };
    };
    let body: string;
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const { terms: glossary } = await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as);
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      const result = await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, async () => ({ body: (await chapterMeeting({ segments, language: meeting.language, glossary }, bound)).body })), timeoutMs);
      body = withSourceKey(revealPrivateText(result.body), sourceKeyOf(segments));
    } catch (error: unknown) {
      return await fail(chaptersCodeOf(error));
    }
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') throw error;
      return await fail(chaptersCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-chapters] run failed: AI_STOPPED');
      return { meetingId, runId, state: 'failed', errorCode: 'AI_STOPPED' };
    }
    return { meetingId, runId, state: 'ready', errorCode: null };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy suggesting a title for one meeting from its transcript (#3947, ADR-0049 stage A): the chapters' run for one meeting with the brief's answer, which goes to the browser and nowhere else:
//   1. meetings.title.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.title.start, whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made);
//   3. the transcript, read as the recorder, and the one model call outside any transaction under the member's own meter (meetings.title), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meeting-title.ts) decide what shows, and an empty or unusable answer is "no suggestion";
//   4. the run's result row is stored with COUNTS ONLY (candidates, dropped), never a title, with kernel.member_vy.result.store in the member's own session.
// The candidates go back to the browser and nowhere else: no result row, task, mail, search hit or export holds one, and neither the transcript nor a candidate is ever logged (a failure is named by a
// fixed code). The recorder's pick is the rename command, a click of its own.
// The status of a Vy box of Meetings as the box reads it (#7669, as #7380 did for the title, label and procedure boxes): the module's own answer (the recorder, the deployment's switch, vy.use, the kill switches, the
// budget), and `off` when this server has no model or the member has no meter, so the button never shows for a run that would refuse at the click. `name` is the status query of the box.
export type MeetingVyStatusQuery =
  | 'meetings.chapters.status'
  | 'meetings.commitments.status'
  | 'meetings.open_points.status'
  | 'meetings.template_suggest.status'
  | 'meetings.decision_conflict.status'
  | 'meetings.pay_promise.status';
export async function meetingVyStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  name: MeetingVyStatusQuery,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SummaryStatus> {
  const status = await deps.runtime.query<SummaryStatus>(name, { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

export async function titleStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SummaryStatus> {
  const status = await deps.runtime.query<SummaryStatus>('meetings.title.status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

export async function runMeetingTitle(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<TitleAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the title by hand');
  const none = (dropped = 0): TitleAnswer => ({ state: 'none', errorCode: null, titles: [], dropped });
  const failed = (errorCode: string): TitleAnswer => ({ state: 'failed', errorCode, titles: [], dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.title.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for a title');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-title] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the title by hand');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('TITLE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // Too long to send is refused before a run exists, by the measure the agent refuses by, so the click leaves no failed run row and does not lock the audio (#7382); the ticket goes back, no call was made.
    let fits = true;
    try {
      const early = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const earlySegments = early.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      fits = titleTranscriptFits(earlySegments);
    } catch (error: unknown) {
      // No lines yet (a recording still being transcribed, or none): the start command says which, and gives the ticket back itself. Any other failure here made no run and no call, so the ticket goes back.
      if (!(error instanceof DomainError && error.code === 'TRANSCRIPT_EMPTY')) {
        ticket.refund?.();
        throw error;
      }
    }
    if (!fits) {
      ticket.refund?.();
      console.error('[meetings-title] run not started: TITLE_TOO_LONG');
      return failed('TITLE_TOO_LONG');
    }
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.title.start', { meetingId }, as);
    } catch (error: unknown) {
      // The run was not started: no run, no model call, so the rate ticket is given back (#7382).
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'TITLE_BUSY' : error.code;
        console.error(`[meetings-title] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<TitleAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-title] failed result not stored: ${titleCodeOf(storeError)}`);
      }
      console.error(`[meetings-title] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let answer: { titles: string[]; dropped: number };
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const { terms: glossary } = await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as);
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => suggestMeetingTitles({ segments, language: meeting.language, glossary }, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // Refused before the model was asked (no transcript, or one too long to send): no call was made, so the rate ticket is given back (#7382).
      if (error instanceof TitleError && (error.code === 'TITLE_TOO_LONG' || error.code === 'TITLE_NO_TRANSCRIPT')) ticket.refund?.();
      // An answer with no candidate left, or none that could be read, is "no suggestion", not a failure of the service; the run's result still says which.
      if (error instanceof TitleError && error.code === 'TITLE_UNPARSABLE') {
        await fail('TITLE_UNPARSABLE');
        return none();
      }
      if (error instanceof TitleError && error.code === 'TITLE_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, titles: 0, dropped: 0 }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-title] result not stored: ${titleCodeOf(storeError)}`);
        }
        return none();
      }
      return await fail(titleCodeOf(error));
    }
    // Counts only: never a candidate.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, titles: answer.titles.length, dropped: answer.dropped }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(titleCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-title] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'suggested', errorCode: null, titles: answer.titles, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The label rules a suggestion is held to: the contract's own, the ones a label the recorder types meets (the agent package does not import the contract, so the rules go in as functions).
const LABEL_RULES: LabelRules = { clean: (text) => (labelProblem(text) === null ? cleanLabelText(text) : null), key: labelKey, maxLabels: MEETING_LABELS_MAX };

// The recorder's Vy suggesting labels for one meeting (#5010, ADR-0049 stage A): the title's run for one meeting, without a transcript, with an answer that goes to the browser and nowhere else:
//   1. meetings.label.suggest_status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.label.suggest_start, whose run.start checks vy.use, the kill switches and the budget before any call (it also refuses a meeting that has five labels already, LABELS_FULL);
//   3. what the model is given, each read as the recorder through the commands they already have: the meeting's title (meetings.meeting.get), the labels this meeting has (meetings.label.list) and the labels on the meetings the
//      recorder reaches (meetings.label.in_use, one grouped read under the recorder's own row security, most used first). No transcript, summary, attendee or party is read. Then the one model call outside any transaction under
//      the member's own meter (meetings.label_suggest), with a hard timeout. The model has no tools: the checks in code (packages/agent member-vy/meeting-label-suggest.ts, with the label rules a typed label meets) decide
//      what shows, and an empty or unusable answer is "no suggestion";
//   4. the run's result row is stored with COUNTS ONLY (labels, dropped), never a label or the title, with kernel.member_vy.result.store in the member's own session.
// The labels go back to the browser and nowhere else: no result row, audit row, log, mail, search hit or export holds one, and neither the title nor a label is ever logged (a failure is named by a fixed code).
// The recorder's pick is the label add command, a click of its own.
export async function labelSuggestStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SummaryStatus> {
  const status = await deps.runtime.query<SummaryStatus>('meetings.label.suggest_status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

export async function runMeetingLabelSuggest(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<LabelSuggestAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the label by hand');
  const none = (dropped = 0): LabelSuggestAnswer => ({ state: 'none', errorCode: null, labels: [], dropped });
  const failed = (errorCode: string): LabelSuggestAnswer => ({ state: 'failed', errorCode, labels: [], dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.label.suggest_status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for labels');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-label-suggest] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here; type the label by hand');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('LABEL_SUGGEST_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // The checks come first: the switch, the recorder, the room for a label, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.label.suggest_start', { meetingId }, as);
    } catch (error: unknown) {
      // The run was not started: no run, no model call, so the rate ticket is given back (#7382).
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'LABEL_SUGGEST_BUSY' : error.code;
        console.error(`[meetings-label-suggest] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<LabelSuggestAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-label-suggest] failed result not stored: ${labelSuggestCodeOf(storeError)}`);
      }
      console.error(`[meetings-label-suggest] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let answer: { labels: string[]; dropped: number };
    try {
      const meeting = await deps.runtime.query<{ title: string; language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const own = await deps.runtime.query<MeetingLabels>('meetings.label.list', { meetingId }, as);
      // Most-used labels on the non-expired meetings the recorder reaches (meetings.label.in_use, under the recorder's own row security; #5039).
      const inUse = await deps.runtime.query<MeetingLabelsInUse>('meetings.label.in_use', { limit: LABEL_SUGGEST_LIMITS.inUse }, as);
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      const input = { title: meeting.title, language: meeting.language, existing: own.labels.map((l) => l.label), readable: inUse.labels.map((l) => l.label), rules: LABEL_RULES };
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => suggestMeetingLabels(input, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // An answer with no suggestion left, or none that could be read, is "no suggestion", not a failure of the service; the run's result still says which.
      if (error instanceof LabelSuggestError && error.code === 'LABEL_SUGGEST_UNPARSABLE') {
        await fail('LABEL_SUGGEST_UNPARSABLE');
        return none();
      }
      if (error instanceof LabelSuggestError && error.code === 'LABEL_SUGGEST_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, labels: 0, dropped: 0 }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-label-suggest] result not stored: ${labelSuggestCodeOf(storeError)}`);
        }
        return none();
      }
      return await fail(labelSuggestCodeOf(error));
    }
    // Counts only: never a label.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, labels: answer.labels.length, dropped: answer.dropped }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(labelSuggestCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-label-suggest] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'suggested', errorCode: null, labels: answer.labels, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy listing what each speaker of one meeting committed to or decided (#3954, ADR-0049 stage A): the title's run, with an answer that goes to the browser and nowhere else:
//   1. meetings.commitments.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.commitments.start, whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made);
//   3. the transcript, read as the recorder, and the one model call outside any transaction under the member's own meter (meetings.commitments), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meeting-commitments.ts) decide what shows, and an empty or unusable answer is "no suggestion";
//   4. the run's result row is stored with COUNTS ONLY (speakers, lines, dropped), never a line, with kernel.member_vy.result.store in the member's own session.
// The lines go back to the browser and nowhere else: no result row, task, mail, search hit or export holds one, and neither the transcript nor a line is ever logged (a failure is named by a
// fixed code). Nothing is published and no task is made from here.
export async function runMeetingCommitments(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<CommitmentsAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const none = (dropped = 0): CommitmentsAnswer => ({ state: 'none', errorCode: null, speakers: [], dropped });
  const failed = (errorCode: string): CommitmentsAnswer => ({ state: 'failed', errorCode, speakers: [], dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.commitments.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy what each speaker committed to');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-commitments] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('COMMITMENTS_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // Too long to send is refused before a run exists, by the measure the agent refuses by, so the click leaves no failed run row and does not lock the audio (#7382); the ticket goes back, no call was made.
    let fits = true;
    try {
      const early = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const earlySegments = early.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      fits = commitmentsTranscriptFits(earlySegments);
    } catch (error: unknown) {
      // No lines yet (a recording still being transcribed, or none): the start command says which, and gives the ticket back itself. Any other failure here made no run and no call, so the ticket goes back.
      if (!(error instanceof DomainError && error.code === 'TRANSCRIPT_EMPTY')) {
        ticket.refund?.();
        throw error;
      }
    }
    if (!fits) {
      ticket.refund?.();
      console.error('[meetings-commitments] run not started: COMMITMENTS_TOO_LONG');
      return failed('COMMITMENTS_TOO_LONG');
    }
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.commitments.start', { meetingId }, as);
    } catch (error: unknown) {
      // The run was not started: no run, no model call, so the rate ticket is given back (#7382).
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'COMMITMENTS_BUSY' : error.code;
        console.error(`[meetings-commitments] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<CommitmentsAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-commitments] failed result not stored: ${commitmentsCodeOf(storeError)}`);
      }
      console.error(`[meetings-commitments] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let answer: { speakers: CommitmentsAnswer['speakers']; dropped: number };
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => listCommitments({ segments, language: meeting.language }, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // Refused before the model was asked (no transcript, or one too long to send): no call was made, so the rate ticket is given back (#7382).
      if (error instanceof CommitmentsError && (error.code === 'COMMITMENTS_TOO_LONG' || error.code === 'COMMITMENTS_NO_TRANSCRIPT')) ticket.refund?.();
      // An answer with no line left, or none that could be read, is "no suggestion", not a failure of the service; the run's result still says which.
      if (error instanceof CommitmentsError && error.code === 'COMMITMENTS_UNPARSABLE') {
        await fail('COMMITMENTS_UNPARSABLE');
        return none();
      }
      if (error instanceof CommitmentsError && error.code === 'COMMITMENTS_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, speakers: 0, lines: 0, dropped: 0 }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-commitments] result not stored: ${commitmentsCodeOf(storeError)}`);
        }
        return none();
      }
      return await fail(commitmentsCodeOf(error));
    }
    // Counts only: never a speaker or a line.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, speakers: answer.speakers.length, lines: answer.speakers.reduce((n, s) => n + s.lines.length, 0), dropped: answer.dropped }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(commitmentsCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-commitments] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'listed', errorCode: null, speakers: answer.speakers, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy suggesting the minutes template of one meeting when code could not tell (#4772, ADR-0049 stage A): the title's run, with an answer that goes to the browser and nowhere else:
//   1. meetings.template_suggest.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.template_suggest.start, whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made);
//   3. the transcript, read as the recorder, and the one model call outside any transaction under the member's own meter (meetings.template_suggest), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meeting-template-suggest.ts) decide what shows, and an empty or unusable answer is "no suggestion";
//   4. the run's result row is stored with COUNTS ONLY (suggested, dropped), never a line, with kernel.member_vy.result.store in the member's own session.
// The lines go back to the browser and nowhere else: no result row, task, mail, search hit or export holds one, and neither the transcript nor a line is ever logged (a failure is named by a
// fixed code). Nothing is published and no task is made from here.
export async function runMeetingTemplateSuggest(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<TemplateVyAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const none = (dropped = 0): TemplateVyAnswer => ({ state: 'none', errorCode: null, template: null, reason: null, seconds: null, dropped });
  const failed = (errorCode: string): TemplateVyAnswer => ({ state: 'failed', errorCode, template: null, reason: null, seconds: null, dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.template_suggest.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy which minutes template fits');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-template-suggest] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('TEMPLATE_SUGGEST_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.template_suggest.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'TEMPLATE_SUGGEST_BUSY' : error.code;
        console.error(`[meetings-template-suggest] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<TemplateVyAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-template-suggest] failed result not stored: ${templateSuggestCodeOf(storeError)}`);
      }
      console.error(`[meetings-template-suggest] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let suggestion: { template: NonNullable<TemplateVyAnswer['template']>; reason: string; seconds: number };
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      suggestion = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => suggestMeetingTemplate({ segments, language: meeting.language }, bound)), timeoutMs)).suggestion;
    } catch (error: unknown) {
      // An answer with no line left, or none that could be read, is "no suggestion", not a failure of the service; the run's result still says which.
      if (error instanceof TemplateSuggestError && error.code === 'TEMPLATE_SUGGEST_UNPARSABLE') {
        await fail('TEMPLATE_SUGGEST_UNPARSABLE');
        return none();
      }
      if (error instanceof TemplateSuggestError && error.code === 'TEMPLATE_SUGGEST_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, suggested: 0, dropped: 1 }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-template-suggest] result not stored: ${templateSuggestCodeOf(storeError)}`);
        }
        return none();
      }
      return await fail(templateSuggestCodeOf(error));
    }
    // Counts only: never a reason.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, suggested: 1, dropped: 0 }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(templateSuggestCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-template-suggest] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'suggested', errorCode: null, template: suggestion.template, reason: suggestion.reason, seconds: suggestion.seconds, dropped: 0 };
  } finally {
    ticket.release();
  }
}

interface SalesInsightFacts {
  meetingId: string;
  language: 'vi' | 'en';
  deal: { id: string; title: string; stage: string };
  segments: Array<{ id: string; startSeconds: number; endSeconds: number; speakerLabel: string; text: string }>;
  speakerMapping: { internalNames: string[]; customerNames: string[] };
}

export async function salesInsightStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SalesInsightStatus> {
  const status = await deps.runtime.query<SalesInsightStatus>('meetings.sales_insight.status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) return { ...status, enabled: false, reason: 'off' };
  return status;
}

// Sales call insights for a meeting linked to an open deal (#4920, L26, ADR-0049 stage A):
//   1. meetings.sales_insight.status as the recorder (non-recorders receive 404);
//   2. returns a clear non-executing state when AI is off, paused by kill switch, or over budget (zero model calls);
//   3. otherwise runs the recorder's own Vy once under meetings.sales_insight (projected-cost admitted), verifies citations + #4789 contact leaks + talk share in code,
//      stores COUNTS ONLY on member_vy_result, and returns the tainted insights exclusively to the recorder. Never touches the deal.
export async function runMeetingSalesInsight(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<SalesInsightAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SALES_INSIGHT_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await salesInsightStatusOf(deps, orgId, actor, meetingId);
  const empty = (state: SalesInsightAnswer['state'], errorCode: string | null = null, dropped = 0): SalesInsightAnswer => ({
    state,
    errorCode,
    deal: status.deal,
    customerTalkShare: null,
    needs: [],
    concerns: [],
    buyingSignals: [],
    nextSteps: [],
    dropped,
  });

  if (!status.available) {
    if (status.reason === 'deal_closed') throw new DomainError('DEAL_CLOSED', 409, 'Cơ hội này đã đóng');
    if (status.reason === 'transcribe_running') throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    if (status.reason === 'no_transcript') throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    throw new DomainError('MEETING_NO_DEAL', 409, 'Cuộc họp này chưa liên kết với cơ hội nào');
  }
  if (!model || !meter || status.reason === 'off') return empty('off', 'SUMMARY_OFF');
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  if (status.reason === 'paused') return empty('paused', 'AI_STOPPED');
  if (status.reason === 'budget') return empty('budget', 'AI_BUDGET_EXHAUSTED');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('SALES_INSIGHT_BUSY', 429, 'Vy đang bận phân tích cuộc gọi; thử lại sau ít phút', { retryAfterSeconds: ticket.retryAfterSeconds });
  }
  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.sales_insight.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'SALES_INSIGHT_BUSY' : error.code;
        console.error(`[meetings-sales-insight] run not started: ${errorCode}`);
        return empty(error.code === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed', errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<SalesInsightAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-sales-insight] failed result not stored: ${salesInsightCodeOf(storeError)}`);
      }
      console.error(`[meetings-sales-insight] run failed: ${errorCode}`);
      return empty(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed', errorCode);
    };

    let result: Awaited<ReturnType<typeof analyzeSalesInsight>>;
    let dealMeta = status.deal;
    let talkShareFallback: SalesInsightAnswer['customerTalkShare'] = null;
    try {
      const facts = await deps.runtime.query<SalesInsightFacts>('meetings.sales_insight.facts', { meetingId }, as);
      dealMeta = facts.deal;
      talkShareFallback = computeCustomerTalkShare(facts.segments, facts.speakerMapping);
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          analyzeSalesInsight(
            {
              segments: facts.segments,
              language: facts.language,
              deal: { title: facts.deal.title, stage: facts.deal.stage },
              speakerMapping: facts.speakerMapping,
            },
            bound,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      if (error instanceof SalesInsightError && error.code === 'SALES_INSIGHT_UNPARSABLE') {
        await fail('SALES_INSIGHT_UNPARSABLE');
        return { ...empty('none', null, 0), deal: dealMeta, customerTalkShare: talkShareFallback };
      }
      return await fail(salesInsightCodeOf(error));
    }

    const { answer, customerTalkShare } = result;
    const needs = answer.needs ?? [];
    const totalItems = needs.length + answer.concerns.length + answer.buyingSignals.length + answer.nextSteps.length;
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({
              v: 1,
              concerns: answer.concerns.length,
              buyingSignals: answer.buyingSignals.length,
              nextSteps: answer.nextSteps.length,
              // The count of the needs only when the model answered that list (#9278): a reply without it keeps the counts row exactly as before.
              ...(answer.needs ? { needs: answer.needs.length } : {}),
              dropped: answer.dropped,
            }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return empty('paused', 'AI_STOPPED');
      return await fail(salesInsightCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-sales-insight] run failed: AI_STOPPED');
      return empty('paused', 'AI_STOPPED');
    }
    return {
      state: totalItems > 0 ? 'ready' : 'none',
      errorCode: null,
      deal: dealMeta,
      customerTalkShare,
      needs,
      concerns: answer.concerns,
      buyingSignals: answer.buyingSignals,
      nextSteps: answer.nextSteps,
      dropped: answer.dropped,
    };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy listing what one meeting left open, the questions asked and not answered and the decisions raised and not taken (#4768, ADR-0049 stage A): the title's run, with an answer that goes to the browser and nowhere else:
//   1. meetings.open_points.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.open_points.start, whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made);
//   3. the transcript, read as the recorder, and the one model call outside any transaction under the member's own meter (meetings.open_points), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meeting-open-points.ts) decide what shows, and an empty or unusable answer is "no suggestion";
//   4. the run's result row is stored with COUNTS ONLY (questions, decisions, dropped), never a line, with kernel.member_vy.result.store in the member's own session.
// The lines go back to the browser and nowhere else: no result row, task, mail, search hit or export holds one, and neither the transcript nor a line is ever logged (a failure is named by a
// fixed code). Nothing is published and no task is made from here.
export async function runMeetingOpenPoints(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<OpenPointsAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const none = (dropped = 0): OpenPointsAnswer => ({ state: 'none', errorCode: null, questions: [], decisions: [], dropped });
  const failed = (errorCode: string): OpenPointsAnswer => ({ state: 'failed', errorCode, questions: [], decisions: [], dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.open_points.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy what the meeting left open');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-open-points] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('OPEN_POINTS_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // Too long to send is refused before a run exists, by the measure the agent refuses by, so the click leaves no failed run row and does not lock the audio (#7382); the ticket goes back, no call was made.
    let fits = true;
    try {
      const early = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const earlySegments = early.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      fits = openPointsTranscriptFits(earlySegments);
    } catch (error: unknown) {
      // No lines yet (a recording still being transcribed, or none): the start command says which, and gives the ticket back itself. Any other failure here made no run and no call, so the ticket goes back.
      if (!(error instanceof DomainError && error.code === 'TRANSCRIPT_EMPTY')) {
        ticket.refund?.();
        throw error;
      }
    }
    if (!fits) {
      ticket.refund?.();
      console.error('[meetings-open-points] run not started: OPEN_POINTS_TOO_LONG');
      return failed('OPEN_POINTS_TOO_LONG');
    }
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.open_points.start', { meetingId }, as);
    } catch (error: unknown) {
      // The run was not started: no run, no model call, so the rate ticket is given back (#7382).
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'OPEN_POINTS_BUSY' : error.code;
        console.error(`[meetings-open-points] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<OpenPointsAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-open-points] failed result not stored: ${openPointsCodeOf(storeError)}`);
      }
      console.error(`[meetings-open-points] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let answer: { questions: OpenPointsAnswer['questions']; decisions: OpenPointsAnswer['decisions']; dropped: number };
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const segments = transcript.segments.map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => listOpenPoints({ segments, language: meeting.language }, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // Refused before the model was asked (no transcript, or one too long to send): no call was made, so the rate ticket is given back (#7382).
      if (error instanceof OpenPointsError && (error.code === 'OPEN_POINTS_TOO_LONG' || error.code === 'OPEN_POINTS_NO_TRANSCRIPT')) ticket.refund?.();
      // An answer with no line left, or none that could be read, is "no suggestion", not a failure of the service; the run's result still says which.
      if (error instanceof OpenPointsError && error.code === 'OPEN_POINTS_UNPARSABLE') {
        await fail('OPEN_POINTS_UNPARSABLE');
        return none();
      }
      if (error instanceof OpenPointsError && error.code === 'OPEN_POINTS_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, questions: 0, decisions: 0, dropped: 0 }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-open-points] result not stored: ${openPointsCodeOf(storeError)}`);
        }
        return none();
      }
      return await fail(openPointsCodeOf(error));
    }
    // Counts only: never a line.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, questions: answer.questions.length, decisions: answer.decisions.length, dropped: answer.dropped }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(openPointsCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-open-points] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'listed', errorCode: null, questions: answer.questions, decisions: answer.decisions, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy warning that a decision of the draft contradicts an earlier one of the same series (#6097, ADR-0049 stage A), before the recorder publishes: the open points' run, over decisions and not a transcript:
//   1. meetings.decision_conflict.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then the facts, read as the recorder (the draft's decisions and the published decisions of the series' earlier meetings that the recorder reads, at most 40 lines): with nothing
//      to compare (no series, no earlier decision, no draft decision) no model is called and the ticket is given back, as the other runners give it back (#6031, #6033);
//   3. meetings.decision_conflict.start, whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made, and the ticket is given back), and
//      the one model call outside any transaction under the member's own meter (meetings.decision_conflict), with a hard timeout. The model has no tools: the checks in code (packages/agent
//      member-vy/meeting-decision-conflict.ts) decide what shows, and an empty or unusable answer is "no conflict shown";
//   4. the run's result row is stored with COUNTS ONLY (conflicts, dropped), never a line, with kernel.member_vy.result.store in the member's own session.
// The two lines of a conflict go back to the browser and nowhere else: nothing is stored, sent, published or made a task, and neither a decision nor an explanation is ever logged (a failure is named by a fixed
// code). The release of the ticket always happens; the refund only when no model call was made. It never blocks the publish: any failure is "no warning".
export async function runMeetingDecisionConflict(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<DecisionConflictAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const none = (dropped = 0): DecisionConflictAnswer => ({ state: 'none', errorCode: null, conflicts: [], dropped });
  const failed = (errorCode: string): DecisionConflictAnswer => ({ state: 'failed', errorCode, conflicts: [], dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.decision_conflict.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to compare the decisions');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-decision-conflict] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('DECISION_CONFLICT_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const facts = await deps.runtime.query<DecisionConflictFacts>('meetings.decision_conflict.facts', { meetingId }, as);
    if (facts.draft.length === 0 || facts.earlier.length === 0) {
      // No model call is made: the member's slot of the rate limit and the org's are given back.
      ticket.refund?.();
      return none();
    }
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.decision_conflict.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'DECISION_CONFLICT_BUSY' : error.code;
        console.error(`[meetings-decision-conflict] run not started: ${errorCode}`);
        ticket.refund?.();
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<DecisionConflictAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-decision-conflict] failed result not stored: ${decisionConflictCodeOf(storeError)}`);
      }
      console.error(`[meetings-decision-conflict] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let answer: { conflicts: DecisionConflictAnswer['conflicts']; dropped: number };
    try {
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId }, as);
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => findDecisionConflicts({ draft: facts.draft, earlier: facts.earlier, language: meeting.language }, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // Refused before any call (nothing to compare, too long): no model call was made, so the slot is given back.
      if (error instanceof DecisionConflictError && (error.code === 'DECISION_CONFLICT_NOTHING' || error.code === 'DECISION_CONFLICT_TOO_LONG')) ticket.refund?.();
      // An answer that could not be read is "could not check" (a failed state with its code), never "no conflict": the recorder must not read a reassurance Vy did not give.
      // An answer with no conflict left says how many the checks removed: 0 is the model's own "none", more is "could not check" for the card (the counts are stored, never a line).
      if (error instanceof DecisionConflictError && error.code === 'DECISION_CONFLICT_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, conflicts: 0, dropped: error.dropped }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-decision-conflict] result not stored: ${decisionConflictCodeOf(storeError)}`);
        }
        return none(error.dropped);
      }
      return await fail(decisionConflictCodeOf(error));
    }
    // Counts only: never a line.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, conflicts: answer.conflicts.length, dropped: answer.dropped }) } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(decisionConflictCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-decision-conflict] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { state: 'listed', errorCode: null, conflicts: answer.conflicts, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy checking published decisions and action items of a meeting linked to overdue invoices for a
// promise-to-pay date (#6098 step 2, ADR-0049 stage A): counts only stored in result/audit, zero amounts to the model.
export async function runMeetingPayPromise(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<PayPromiseVyAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const none = (parties: PayPromiseVyAnswer['parties'], dropped = 0): PayPromiseVyAnswer => ({
    state: 'none',
    errorCode: null,
    proposal: null,
    parties,
    dropped,
  });
  const failed = (errorCode: string, parties: PayPromiseVyAnswer['parties']): PayPromiseVyAnswer => ({
    state: 'failed',
    errorCode,
    proposal: null,
    parties,
    dropped: 0,
  });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.pay_promise.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check payment promises for this meeting');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-pay-promise] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED', []);
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('PAY_PROMISE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const facts = await deps.runtime.query<PayPromiseFacts>('meetings.pay_promise.facts', { meetingId }, as);
    if (facts.lines.length === 0 || facts.overdueInvoiceCount <= 0 || facts.parties.length === 0) {
      ticket.refund?.();
      return none(facts.parties);
    }
    const payPromiseInput = {
      lines: facts.lines,
      overdueInvoiceCount: facts.overdueInvoiceCount,
      meetingDay: facts.meetingDay,
      today: facts.today,
      maxDay: facts.maxDay,
      language: facts.language,
    };
    if (serializePayPromiseSubject(payPromiseInput).tooLong) {
      ticket.refund?.();
      return failed('PAY_PROMISE_TOO_LONG', facts.parties);
    }
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.pay_promise.start', { meetingId }, as);
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'PAY_PROMISE_BUSY' : error.code;
        console.error(`[meetings-pay-promise] run not started: ${errorCode}`);
        return failed(errorCode, facts.parties);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<PayPromiseVyAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-pay-promise] failed result not stored: ${payPromiseCodeOf(storeError)}`);
      }
      console.error(`[meetings-pay-promise] run failed: ${errorCode}`);
      return failed(errorCode, facts.parties);
    };
    let answer: { proposal: NonNullable<PayPromiseVyAnswer['proposal']>; dropped: number };
    try {
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (
        await withDeadline(
          withAiScope({ orgId, memberRunId: runId, meter }, () => proposeMeetingPayPromise(payPromiseInput, bound)),
          timeoutMs,
        )
      ).answer;
    } catch (error: unknown) {
      if (error instanceof PayPromiseError && error.code === 'PAY_PROMISE_EMPTY') {
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, found: 0, dropped: error.dropped }) } }, as);
        } catch (storeError: unknown) {
          console.error(`[meetings-pay-promise] result not stored: ${payPromiseCodeOf(storeError)}`);
        }
        return none(facts.parties, error.dropped);
      }
      return await fail(payPromiseCodeOf(error));
    }
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, found: 1, dropped: 0 }) } },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED', facts.parties);
      return await fail(payPromiseCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-pay-promise] run failed: AI_STOPPED');
      return failed('AI_STOPPED', facts.parties);
    }
    return { state: 'found', errorCode: null, proposal: answer.proposal, parties: facts.parties, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

// The recorder's Vy drafting a written procedure from one meeting, a title and numbered steps that each cite the transcript lines they rest on (#5888, ADR-0049 stage A), the notes-minutes run's pattern (#5884):
//   1. meetings.procedure.status, as the recorder: the deployment's switch and the recorder; a refusal here has made no run and spent nothing;
//   2. a draft-budget ticket, then meetings.procedure.start (subject: the meeting), whose run.start checks vy.use, the kill switches and the budget before any call (a spent budget is refused here, with no call made);
//   3. the transcript lines and their fingerprint, read as the recorder (meetings.procedure.facts, the one source of both the model's input and the hash), and the one model call outside any transaction under the
//      member's own meter (meetings.procedure), with a hard timeout. The model has no tools: the checks in code (packages/agent member-vy/meeting-procedure.ts) decide what shows;
//   4. the checked proposal is stored in the run's PRIVATE result (sealed to the member) with the fingerprint of the lines it was written from, with kernel.member_vy.result.store in the member's own session. The
//      recorder's save (meetings.procedure.save) copies THAT, takes the run's id and nothing from the screen, and refuses it when the transcript changed since. An empty, refused, unusable or failed answer stores no proposal.
// The audit rows and the logs hold ids and counts, never a word of the transcript or the proposal (a failure is named by a fixed code). Nothing is saved, published or made a task from here.
export async function procedureStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SummaryStatus> {
  const status = await deps.runtime.query<SummaryStatus>('meetings.procedure.status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

export async function runMeetingProcedure(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<ProcedureAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  const empty = (): ProcedureAnswer => ({ runId: null, proposal: null, reason: 'empty', errorCode: null, dropped: 0 });
  const refused = (dropped: number): ProcedureAnswer => ({ runId: null, proposal: null, reason: 'refused', errorCode: null, dropped });
  const failed = (errorCode: string): ProcedureAnswer => ({ runId: null, proposal: null, reason: 'failed', errorCode, dropped: 0 });
  const allowed = await deps.runtime.query<SummaryStatus>('meetings.procedure.status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to write a procedure from the meeting');
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused' || allowed.reason === 'budget') {
      console.error('[meetings-procedure] run not started: AI_BUDGET_EXHAUSTED');
      return failed('AI_BUDGET_EXHAUSTED');
    }
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('PROCEDURE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // Too long to send is refused before a run exists, by the measure the agent refuses by, so the click leaves no failed run row and does not lock the audio (#7382); the ticket goes back, no call was made.
    let fits = true;
    try {
      const early = await deps.runtime.query<ProcedureFacts>('meetings.procedure.facts', { meetingId }, as);
      const earlySegments = early.lines.map((l) => ({ startSeconds: l.second, endSeconds: l.second, speakerLabel: l.speaker, text: l.text }));
      fits = procedureTranscriptFits(earlySegments);
    } catch (error: unknown) {
      // No lines yet (a recording still being transcribed, or none): the start command says which, and gives the ticket back itself. Any other failure here made no run and no call, so the ticket goes back.
      if (!(error instanceof DomainError && error.code === 'TRANSCRIPT_EMPTY')) {
        ticket.refund?.();
        throw error;
      }
    }
    if (!fits) {
      ticket.refund?.();
      console.error('[meetings-procedure] run not started: PROCEDURE_TOO_LONG');
      return failed('PROCEDURE_TOO_LONG');
    }
    // The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run and no call.
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.procedure.start', { meetingId }, as);
    } catch (error: unknown) {
      // The run was not started: no run, no model call, so the rate ticket is given back (#7382).
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'PROCEDURE_BUSY' : error.code;
        console.error(`[meetings-procedure] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<ProcedureAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-procedure] failed result not stored: ${procedureCodeOf(storeError)}`);
      }
      console.error(`[meetings-procedure] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    // A run that holds no proposal ends as a finished run with nothing to copy: its result is a count of what was dropped, no title and no step, so the save finds nothing to read (and the screen gets no run id).
    const storeNothing = async (dropped: number): Promise<void> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, steps: 0, dropped }) } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-procedure] result not stored: ${procedureCodeOf(storeError)}`);
      }
    };
    let answer: MeetingProcedureAnswer;
    let transcriptHash = '';
    try {
      const facts = await deps.runtime.query<ProcedureFacts>('meetings.procedure.facts', { meetingId }, as);
      transcriptHash = facts.transcriptHash;
      // The lines the proposal is written from and checked against: the whole second of each line is its start, as the transcript page and the fingerprint have it.
      const segments = facts.lines.map((l) => ({ startSeconds: l.second, endSeconds: l.second, speakerLabel: l.speaker, text: l.text }));
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (await withDeadline(withAiScope({ orgId, memberRunId: runId, meter }, () => draftProcedure({ segments, language: facts.language }, bound)), timeoutMs)).answer;
    } catch (error: unknown) {
      // Refused before the model was asked (no transcript, or one too long to send): no call was made, so the rate ticket is given back (#7382).
      if (error instanceof ProcedureError && (error.code === 'PROCEDURE_TOO_LONG' || error.code === 'PROCEDURE_NO_TRANSCRIPT')) ticket.refund?.();
      // An answer that holds no procedure, or none that passed the checks, is "no proposal", not a failure of the service; nothing is kept for the save. An answer that could not be read at all is a failure of the run (its
      // code is stored and shown in its own words, #7383): saying "no procedure in this meeting" about a malformed answer would tell the recorder something the model never judged.
      if (error instanceof ProcedureError && error.code === 'PROCEDURE_UNPARSABLE') {
        return await fail('PROCEDURE_UNPARSABLE');
      }
      if (error instanceof ProcedureError && error.code === 'PROCEDURE_EMPTY') {
        await storeNothing(0);
        return empty();
      }
      if (error instanceof ProcedureError && error.code === 'PROCEDURE_REFUSED') {
        await storeNothing(error.dropped);
        return refused(error.dropped);
      }
      return await fail(procedureCodeOf(error));
    }
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      // The checked proposal itself, in the run's private result (sealed to the recorder): the save copies THIS, never text the browser sends, and refuses it when the lines it was written from changed since.
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, title: answer.title, steps: answer.steps, dropped: answer.dropped, transcriptHash }) } },
        as,
      );
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(procedureCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-procedure] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return { runId, proposal: { title: answer.title, steps: answer.steps }, reason: null, errorCode: null, dropped: answer.dropped };
  } finally {
    ticket.release();
  }
}

export async function followupNoteStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<FollowupNoteStatus> {
  const status = await deps.runtime.query<FollowupNoteStatus>('meetings.followup.note_status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

// The recorder's Vy drafting a personal-note follow-up email from the meeting's summary, decisions and action items (#4292, ADR-0049 stage A):
//   1. meetings.followup.note_status, as the recorder: checks recorder, deployment switch, vy.use, kill switches and budget;
//   2. a draft-budget ticket, then meetings.followup.note_start, whose run.start re-checks vy.use, kill switches and budget before any call;
//   3. the meeting's facts read as the recorder via meetings.followup.draft (audited), and one model call under meetings.followup_note with deterministic grounding/contact checks;
//   4. the run's result row stores COUNTS ONLY ({ v: 1, style: 'personal_note', paragraphs, bullets, dropped }), never prose, facts or hint.
export async function runMeetingFollowupNote(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: FollowupNoteAsk,
): Promise<FollowupNoteAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const out = (
    ai: FollowupNoteAnswer['ai'],
    errorCode: string | null = null,
    note: string | null = null,
    dropped = 0,
  ): FollowupNoteAnswer => ({ ai, errorCode, note, dropped });

  const allowed = await deps.runtime.query<FollowupNoteStatus>('meetings.followup.note_status', { meetingId: input.meetingId }, as);
  if (allowed.reason === 'not_recorder') {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for a follow-up note');
  }
  if (!model || !meter || allowed.reason === 'off') {
    return out('off', 'SUMMARY_OFF');
  }
  if (allowed.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }
  if (allowed.reason === 'paused' || allowed.reason === 'budget') {
    return out('budget', 'AI_BUDGET_EXHAUSTED');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return out('busy', 'FOLLOWUP_NOTE_BUSY');
  }
  try {
    let started: { meetingId: string; runId: string; stage: 'published' | 'draft' };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string; stage: 'published' | 'draft' }>(
        'meetings.followup.note_start',
        {
          meetingId: input.meetingId,
          ...(input.stage ? { stage: input.stage } : {}),
          ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}),
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'FOLLOWUP_NOTE_BUSY' : error.code;
        console.error(`[meetings-followup-note] run not started: ${errorCode}`);
        return out(error.code === 'VY_RUN_BUSY' ? 'busy' : 'budget', errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<FollowupNoteAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-followup-note] failed result not stored: ${followupNoteCodeOf(storeError)}`);
      }
      console.error(`[meetings-followup-note] run failed: ${errorCode}`);
      return out(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed', errorCode);
    };

    let answer: { body: string; paragraphs: number; bullets: number; dropped: number };
    try {
      const draft = await deps.runtime.query<FollowupDraft>(
        'meetings.followup.draft',
        {
          meetingId: input.meetingId,
          stage: started.stage,
          ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}),
        },
        as,
      );
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (
        await withDeadline(
          withAiScope({ orgId, memberRunId: runId, meter }, () =>
            draftFollowupPersonalNote(
              { language: draft.lang, orgName: draft.org, facts: draft.facts, ...(input.hint ? { hint: input.hint } : {}) },
              bound,
            ),
          ),
          timeoutMs,
        )
      ).answer;
    } catch (error: unknown) {
      if (error instanceof FollowupNoteError && error.code === 'FOLLOWUP_NOTE_UNPARSABLE') {
        await fail('FOLLOWUP_NOTE_UNPARSABLE');
        return out('none', null, null, 1);
      }
      if (error instanceof FollowupNoteError && (error.code === 'FOLLOWUP_NOTE_EMPTY' || error.code === 'FOLLOWUP_NOTE_REFUSED')) {
        try {
          await deps.runtime.execute(
            'kernel.member_vy.result.store',
            { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, style: 'personal_note', paragraphs: 0, bullets: 0, dropped: 1 }) } },
            as,
          );
        } catch (storeError: unknown) {
          console.error(`[meetings-followup-note] result not stored: ${followupNoteCodeOf(storeError)}`);
        }
        return out('none', null, null, 1);
      }
      return await fail(followupNoteCodeOf(error));
    }

    // Counts only: never the prose or any meeting text.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({ v: 1, style: 'personal_note', paragraphs: answer.paragraphs, bullets: answer.bullets, dropped: answer.dropped }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return out('failed', 'AI_STOPPED');
      return await fail(followupNoteCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-followup-note] run failed: AI_STOPPED');
      return out('failed', 'AI_STOPPED');
    }
    return out('used', null, answer.body, answer.dropped);
  } finally {
    ticket.release();
  }
}

// Whether the recorder's Vy can inspect verified customer email replies to the sent follow-up (#6299, #6102 step 2):
// module status (recorder, summary switch, email inbox access, org auto_draft) plus model & meter availability.
export async function followupReplyStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<FollowupReplyStatus> {
  const status = await deps.runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) {
    return { meetingId, enabled: false, reason: 'off' };
  }
  return status;
}

// The recorder's Vy reading verified inbound replies to the sent follow-up mail per published action item (#6299, ADR-0049 stage A):
//   1. meetings.followup.reply_status as the recorder: enforces recorder, AI switch, Inbox access, and conversation_setting.auto_draft;
//   2. draft budget ticket + meetings.followup.reply_facts under caller RLS (stripped quoted history, bounded items/replies, verified senders only);
//   3. meetings.followup.reply_start (vy.use, kill switches, AI budget meter);
//   4. one foreground model call under meetings.followup_reply with exact substring quote verification against the single cited verified reply;
//   5. counts-only result stored in member_vy_result ({ v: 1, items, matched, dropped }), never quotes or reply text.
export async function runMeetingFollowupReply(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<FollowupReplyCheckAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? FOLLOWUP_REPLY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  // How many replies of the facts were cut at the read length (#7634): a count only, never their text.
  const clippedOf = (replies: FollowupReplyFacts['replies'] | undefined): { repliesClipped?: number } => {
    const n = replies === undefined ? 0 : replies.filter((r) => r.clipped === true).length;
    return n > 0 ? { repliesClipped: n } : {};
  };
  // What the caps left out stays on a "nothing to check" answer (#7511): the panel says items past the cap were not looked at, also then.
  const none = (dropped = 0, cuts: Partial<Pick<FollowupReplyFacts, 'itemsCut' | 'repliesCut' | 'mailsCut' | 'replies'>> = {}): FollowupReplyCheckAnswer => ({
    state: 'none',
    errorCode: null,
    items: [],
    dropped,
    ...(cuts.itemsCut !== undefined ? { itemsCut: cuts.itemsCut } : {}),
    ...(cuts.repliesCut !== undefined ? { repliesCut: cuts.repliesCut } : {}),
    ...(cuts.mailsCut !== undefined ? { mailsCut: cuts.mailsCut } : {}),
    ...clippedOf(cuts.replies),
  });
  const failed = (errorCode: string): FollowupReplyCheckAnswer => ({ state: 'failed', errorCode, items: [], dropped: 0 });

  const allowed = await deps.runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'not_recorder') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi âm cuộc họp mới kiểm tra được thư phản hồi theo dõi');
    }
    if (allowed.reason === 'no_inbox_access') {
      throw new DomainError('FOLLOWUP_REPLY_NO_INBOX', 403, 'Bạn chưa có quyền đọc luồng email khách hàng');
    }
    if (allowed.reason === 'auto_draft_off') {
      throw new DomainError('FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc tin nhắn khách hàng');
    }
    // The same answers as the other runners give for a right withdrawn, a kill switch or a spent budget between the status read and the click (#7197).
    if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (allowed.reason === 'paused') return failed('AI_STOPPED');
    if (allowed.reason === 'budget') return failed('AI_BUDGET_EXHAUSTED');
    throw new DomainError('SUMMARY_OFF', 422, 'Tính năng Vy chưa được bật ở đây');
  }
  if (!model || !meter) {
    throw new DomainError('SUMMARY_OFF', 422, 'Tính năng Vy chưa được bật ở đây');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('FOLLOWUP_REPLY_BUSY', 429, 'Vy đang bận xử lý; hãy thử lại sau ít phút', { retryAfterSeconds: ticket.retryAfterSeconds });
  }
  try {
    const facts = await deps.runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId }, as);
    if (!facts.inboxAccess || facts.items.length === 0 || facts.replies.length === 0) {
      ticket.refund?.();
      return none(0, facts);
    }
    const itemNumberById = new Map(facts.items.map((item, idx) => [item.id, idx + 1]));
    const modelInput = {
      language: facts.language,
      items: facts.items.map((item) => ({ title: item.title, who: item.who, when: item.when })),
      replies: facts.replies.map((reply) => ({
        address: reply.address,
        receivedAt: reply.receivedAt,
        text: reply.text,
        ...(reply.clipped === true ? { clipped: true as const } : {}),
        itemNumbers:
          reply.itemIds === undefined
            ? undefined
            : reply.itemIds.flatMap((id) => {
                const n = itemNumberById.get(id);
                return n === undefined ? [] : [n];
              }),
      })),
    };
    if (serializeFollowupReplySubject(modelInput).tooLong) {
      ticket.refund?.();
      return failed('FOLLOWUP_REPLY_TOO_LONG');
    }

    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.followup.reply_start', { meetingId }, as);
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'FOLLOWUP_REPLY_BUSY' : error.code;
        console.error(`[meetings-followup-reply] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<FollowupReplyCheckAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-followup-reply] failed result not stored: ${followupReplyCodeOf(storeError)}`);
      }
      console.error(`[meetings-followup-reply] run failed: ${errorCode}`);
      return failed(errorCode);
    };

    let answer: { items: Array<{ n: number; status: 'confirmed' | 'disputed' | 'no_word'; r: number | null; quote: string | null }>; dropped: number };
    try {
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      answer = (
        await withDeadline(
          withAiScope({ orgId, memberRunId: runId, meter }, () => checkMeetingFollowupReplies(modelInput, bound)),
          timeoutMs,
        )
      ).answer;
    } catch (error: unknown) {
      if (error instanceof FollowupReplyError && error.code === 'FOLLOWUP_REPLY_NOTHING') {
        try {
          await deps.runtime.execute(
            'kernel.member_vy.result.store',
            { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, items: 0, matched: 0, dropped: 0 }) } },
            as,
          );
        } catch (storeError: unknown) {
          console.error(`[meetings-followup-reply] result not stored: ${followupReplyCodeOf(storeError)}`);
        }
        return none(0, facts);
      }
      return await fail(followupReplyCodeOf(error));
    }

    const mapped = answer.items.map((entry) => {
      const item = facts.items[entry.n - 1]!;
      const reply = entry.r === null ? null : (facts.replies[entry.r - 1] ?? null);
      const hasMatch = reply !== null && (entry.status === 'confirmed' || entry.status === 'disputed') && entry.quote !== null;
      return {
        itemId: item.id,
        title: item.title,
        status: hasMatch ? entry.status : ('no_word' as const),
        quote: hasMatch ? entry.quote : null,
        address: hasMatch ? reply.address : null,
        conversationId: hasMatch ? reply.conversationId : null,
        repliedAt: hasMatch ? reply.receivedAt : null,
      };
    });
    const matchedCount = mapped.filter((m) => m.status !== 'no_word').length;

    // Counts only: never the reply text, quotes, or email addresses.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, items: mapped.length, matched: matchedCount, dropped: answer.dropped }) } },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(followupReplyCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-followup-reply] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return {
      state: 'checked',
      errorCode: null,
      items: mapped,
      dropped: answer.dropped,
      ...(facts.itemsCut !== undefined ? { itemsCut: facts.itemsCut } : {}),
      ...(facts.repliesCut !== undefined ? { repliesCut: facts.repliesCut } : {}),
      ...(facts.mailsCut !== undefined ? { mailsCut: facts.mailsCut } : {}),
      ...clippedOf(facts.replies),
    };
  } finally {
    ticket.release();
  }
}

// Whether the card of "update the deal" shows and Vy may be asked now (#4766): the module's own status, plus whether this deployment has a model and a meter.
export async function dealUpdateStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<DealUpdateStatus> {
  const status = await deps.runtime.query<DealUpdateStatus>('meetings.deal_update.status', { meetingId }, { actor, orgId });
  if (status.enabled && (!deps.model || !deps.meter(actor))) return { ...status, enabled: false, reason: 'off' };
  return status;
}

// What the module's facts query answers (modules/meetings/src/deal-update.ts); the route reads it as the recorder.
interface DealUpdateFactsRead {
  language: 'vi' | 'en';
  deal: { id: string; title: string; stage: string };
  minutesKey: string;
  facts: { summary: string; decisions: string[]; items: Array<{ title: string; who: string; when: string; whenDate: string | null }> };
}

// The recorder's Vy proposing the next step and a note for the deal their meeting is linked to (#4766, ADR-0049 stage A):
//   1. meetings.deal_update.status, as the recorder: recorder, a linked open deal, published minutes, deployment switch, vy.use, kill switches and budget;
//   2. a draft-budget ticket, then meetings.deal_update.start, whose run.start re-checks vy.use, kill switches and budget before any call;
//   3. the published minutes read as the recorder (audited), and one model call under meetings.deal_update; code checks the answer (the day is the action item's, never the model's);
//   4. the run's result row stores COUNTS ONLY ({ v: 1, nextStep, note, dropped }), never the proposal. Nothing is written to the deal: the recorder's confirm does that.
export async function runMeetingDealUpdate(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: DealUpdateAsk,
): Promise<DealUpdateAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const out = (
    ai: DealUpdateAnswer['ai'],
    errorCode: string | null = null,
    extra: Partial<Pick<DealUpdateAnswer, 'dealId' | 'minutesKey' | 'nextStep' | 'note' | 'dropped'>> = {},
  ): DealUpdateAnswer => ({ ai, errorCode, dealId: null, minutesKey: null, nextStep: null, note: null, dropped: 0, ...extra });

  const allowed = await deps.runtime.query<DealUpdateStatus>('meetings.deal_update.status', { meetingId: input.meetingId }, as);
  if (allowed.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to update the deal');
  if (!allowed.available) return out('none', 'DEAL_UPDATE_UNAVAILABLE');
  if (!model || !meter || allowed.reason === 'off') return out('off', 'SUMMARY_OFF');
  if (allowed.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  if (allowed.reason === 'paused' || allowed.reason === 'budget') return out('budget', 'AI_BUDGET_EXHAUSTED');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return out('busy', 'DEAL_UPDATE_BUSY');
  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.deal_update.start', { meetingId: input.meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'DEAL_UPDATE_BUSY' : error.code;
        console.error(`[meetings-deal-update] run not started: ${errorCode}`);
        return out(error.code === 'VY_RUN_BUSY' ? 'busy' : 'budget', errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<DealUpdateAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-deal-update] failed result not stored: ${dealUpdateCodeOf(storeError)}`);
      }
      console.error(`[meetings-deal-update] run failed: ${errorCode}`);
      return out(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed', errorCode);
    };
    const storeCounts = async (counts: { nextStep: boolean; note: boolean; dropped: number }): Promise<{ stored: boolean; status: 'ready' | 'failed' }> =>
      deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, ...counts }) } },
        as,
      );

    let read: DealUpdateFactsRead & { dealId: string };
    let proposal: Awaited<ReturnType<typeof proposeDealUpdate>>['answer'];
    try {
      const facts = await deps.runtime.query<DealUpdateFactsRead>('meetings.deal_update.facts', { meetingId: input.meetingId }, as);
      read = { ...facts, dealId: facts.deal.id };
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      proposal = (
        await withDeadline(
          withAiScope({ orgId, memberRunId: runId, meter }, () =>
            proposeDealUpdate({ language: facts.language, dealTitle: facts.deal.title, stageName: facts.deal.stage, facts: facts.facts }, bound),
          ),
          timeoutMs,
        )
      ).answer;
    } catch (error: unknown) {
      if (error instanceof DealUpdateError && error.code === 'DEAL_UPDATE_UNPARSABLE') {
        await fail('DEAL_UPDATE_UNPARSABLE');
        return out('none', null, { dropped: 1 });
      }
      if (error instanceof DealUpdateError && error.code === 'DEAL_UPDATE_NO_FACTS') {
        try {
          await storeCounts({ nextStep: false, note: false, dropped: 0 });
        } catch (storeError: unknown) {
          console.error(`[meetings-deal-update] result not stored: ${dealUpdateCodeOf(storeError)}`);
        }
        return out('none');
      }
      return await fail(dealUpdateCodeOf(error));
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await storeCounts({ nextStep: proposal.nextStep !== null, note: proposal.note !== null, dropped: proposal.dropped });
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return out('failed', 'AI_STOPPED');
      return await fail(dealUpdateCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-deal-update] run failed: AI_STOPPED');
      return out('failed', 'AI_STOPPED');
    }
    if (proposal.nextStep === null && proposal.note === null) return out('none', null, { dropped: proposal.dropped });
    return out('used', null, {
      dealId: read.dealId,
      minutesKey: read.minutesKey,
      nextStep: proposal.nextStep === null ? null : { text: proposal.nextStep.text, dueOn: proposal.nextStep.dueOn, dueItemTitle: proposal.nextStep.dueItemTitle },
      note: proposal.note,
      dropped: proposal.dropped,
    });
  } finally {
    ticket.release();
  }
}

// One outbox event for a finished run, written by the recorder's own command; the worker turns it into the notice (the API's role cannot write a notification). Only the code of a failure is logged.
async function notifySummaryReady(
  runtime: Runtime,
  as: { actor: UserActor; orgId: string },
  input: { meetingId: string; runId: string; preview?: SummaryMailPreview | undefined },
): Promise<void> {
  try {
    await runtime.execute('meetings.summary.ready', input, as);
  } catch (error: unknown) {
    console.error(`[meetings-summary] ready notice not written: ${codeOf(error)}`);
  }
}


// The running notes of a meeting being recorded (#3110, L4a-2, ADR-0052): the same stage A shape as the summary above, over the NEW preview lines and the previous notes only,
// so the model call does not grow with the meeting. As the recorder, in their own session:
//   1. meetings.live.notes_start: the checks (the recorder, the opt-in, the deployment's switch), nothing new to read means no run and no spend, then the kernel's run.start
//      (vy.use, the kill switches, the budget) for the feature meetings.live_summary;
//   2. meetings.live.notes_input: the previous notes and the lines written since, read as the recorder;
//   3. the one model call, outside any transaction, in the scope of this run, with the checks of plan section 5.3 in code: the previous notes go in as the first lines of
//      the text it may quote, so a figure they hold passes and a figure nothing holds is removed;
//   4. kernel.member_vy.result.store, then meetings.live.notes_copy, the recorder's own command, copies the checked notes into the live draft (tainted, "Đề xuất").
// Neither the lines nor the answer are logged: a failure is named by a fixed code. A spent budget or a kill switch comes back as the failed state with its code, and the
// recording is not touched.
export async function runLiveNotes(deps: MeetingSummaryDeps, orgId: string, actor: UserActor, meetingId: string): Promise<LiveNotesDone> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Notes by Vy are not turned on here');
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SUMMARY_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const started = await deps.runtime.execute<{ meetingId: string; runId: string | null }>('meetings.live.notes_start', { meetingId }, as);
    const runId = started.runId;
    // Nothing new since the notes were last made: nothing was started and nothing is spent.
    if (runId === null) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return { meetingId, state: 'nothing', runId: null, errorCode: null, decisions: 0, items: 0 };
    }
    const fail = async (errorCode: string): Promise<LiveNotesDone> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-live-notes] failed result not stored: ${codeOf(storeError)}`);
      }
      console.error(`[meetings-live-notes] notes run failed: ${errorCode}`);
      return { meetingId, state: 'failed', runId, errorCode, decisions: 0, items: 0 };
    };
    let body: string;
    try {
      const input = await deps.runtime.query<LiveNotesInput>('meetings.live.notes_input', { meetingId }, as);
      const previous = input.previous;
      const earlier = previous ? [previous.summary, ...previous.decisions, ...previous.items].filter((t) => t.trim() !== '').join(' ') : '';
      const reach = input.lines.reduce((n, l) => Math.max(n, l.endSeconds), 0);
      // The previous notes are the first "line" the model may quote and the checks may match a figure against; the new lines follow. They are our own earlier output: marked, so the restatement check (#12013) never reads them as a transcript line (by the mark, not the label).
      const segments = [
        ...(earlier === '' ? [] : [markPreviousNotes({ startSeconds: 0, endSeconds: reach, speakerLabel: 'Ghi chú trước', text: earlier })]),
        ...input.lines.map((l) => ({ startSeconds: l.startSeconds, endSeconds: l.endSeconds, speakerLabel: 'Người nói', text: l.text })),
      ];
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        (signal) => withAiScope({ orgId, memberRunId: runId, meter }, () => summarizeMeeting({ segments, language: input.language, feature: 'meetings.live_summary' }, bindPorts({ orgId, memberUserId: actor.userId }, ports), { signal })),
        timeoutMs,
      );
      // The key of what the model was given and the last live line it read go in the stored result: the copy refuses the notes once those lines or the previous notes have changed (an erase; #5932).
      const revealed = revealPrivateText(result.body);
      body = input.sourceKey !== undefined && input.sourceThrough !== undefined ? withLiveSource(revealed, input.sourceKey, input.sourceThrough) : revealed;
    } catch (error: unknown) {
      return await fail(codeOf(error));
    }
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') throw error;
      return await fail(codeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-live-notes] notes run failed: AI_STOPPED');
      return { meetingId, state: 'failed', runId, errorCode: 'AI_STOPPED', decisions: 0, items: 0 };
    }
    // The recorder's own copy into the live draft: the checked notes, tainted, the model's words for the recorder to read.
    return await deps.runtime.execute<LiveNotesDone>('meetings.live.notes_copy', { meetingId, runId }, as);
  } finally {
    ticket.release();
  }
}


// The member's Vy translating the summary they read (meetings integrations E1, #3184, ADR-0049 stage A): the same interactive shape as the summary above, for any member who reads
// the stage (the recorder for their draft), and the answer stays theirs alone. The member waits for it, so it is one short request:
//   1. meetings.translate.start, as the member: the deployment's switch, a stage they read with text to translate; then the kernel's run.start (vy.use, the kill switches, the budget)
//      makes the member's Vy and the run, whose subject is bound to this meeting. Nothing is read or sent before it succeeds;
//   2. meetings.translation.source: the text the member reads, in their own context (a sensitive read, audited), with the hash that names it;
//   3. the one model call, outside any transaction, through the member's own meter under meetings.translate (the scope carries the run), with a hard timeout; a text over its cap is refused
//      before any call, never cut. The model has no tools: the checks in code (packages/agent member-vy/meeting-translation.ts) decide per segment what shows;
//   4. the checked body, or a fixed error code, stored with kernel.member_vy.result.store in the member's own session, then meetings.translation.copy_result, the member's own command,
//      keeps it in their private translation row (tainted, named after the run), held to the same hash.
// Neither the text nor the answer is ever logged: a failure is named by a fixed code. A translation creates no task, mail, post, webhook, search hit or export.
export interface MeetingTranslationDeps extends MeetingSummaryDeps {
  // The deployment's prices (AI_PRICE_*), for the cost shown before the click; unset or zero prices show no figure.
  price?: { inputPerMTok: string; outputPerMTok: string } | undefined;
}

// What a translation is expected to use, before the click: the text sent (UTF-8 bytes over a rough 2.5 per token, Vietnamese text weighs more than English) plus the fixed instruction, and
// an answer about as long as the text (the JSON around it adds a little). An estimate, not a promise: the meter records what the provider reports.
export function translationEstimate(bytes: number, price: MeetingTranslationDeps['price'], to?: TranslationTarget): NonNullable<TranslationStatus['estimate']> {
  const inputTokens = Math.ceil(bytes / 2.5) + 250;
  // Chinese, Japanese and Korean weigh about half as much again in tokens for the same meaning (#3186).
  const outputTokens = Math.ceil((bytes / 2.5) * (to === 'zh' || to === 'ja' || to === 'ko' ? 1.5 : 1)) + 50;
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { inputTokens, outputTokens, cost: priced ? aiCost([{ inputTokens, outputTokens }], price) : null };
}

// The button of a stage: the module's status (switch, text to translate, language pair, the size of the text) plus the expected cost. The text itself is not read here: the module says its size.
export async function translationStatusOf(deps: Pick<MeetingTranslationDeps, 'runtime' | 'price'>, orgId: string, actor: UserActor, meetingId: string, stage: 'draft' | 'published', to?: TranslationTarget): Promise<TranslationStatus> {
  const { bytes, ...status } = await deps.runtime.query<TranslationStatus & { bytes: number }>('meetings.translation.status', { meetingId, stage, ...(to ? { to } : {}) }, { actor, orgId });
  return status.enabled ? { ...status, estimate: translationEstimate(bytes, deps.price, status.to) } : status;
}

export async function runMeetingTranslation(deps: MeetingTranslationDeps, orgId: string, actor: UserActor, meetingId: string, stage: 'draft' | 'published', to?: TranslationTarget): Promise<Translated> {
  // The language asked for goes with every step below; absent, the module takes the other language of the pair (a target the deployment has not switched on is refused by the module's own status read).
  const target = to ? { to } : {};
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('TRANSLATE_OFF', 422, 'Translation by Vy is not turned on here');
  // A member who cannot translate this (the switch is off, no text, a stage they do not read) is refused here with the precise answer, before a ticket is taken (so a member cannot use up the org's
  // few translations a minute by asking about meetings they do not read).
  const allowed = await deps.runtime.query<TranslationStatus>('meetings.translation.status', { meetingId, stage, ...target }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'nothing') throw new DomainError('TRANSLATION_NOTHING', 422, 'There is no summary to translate');
    throw new DomainError('TRANSLATE_OFF', 422, 'Translation by Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SUMMARY_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // 1. The checks come first: the switch, a stage the member reads, vy.use, the kill switches and the budget. A refusal here has made no run.
    const started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.translate.start', { meetingId, stage, ...target }, as);
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<Translated> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-translate] failed result not stored: ${codeOf(storeError)}`);
      }
      console.error(`[meetings-translate] run failed: ${errorCode}`);
      return { meetingId, stage, runId, state: 'failed', errorCode };
    };
    let body: string;
    try {
      // 2. The text the member reads, in their own context. Only the meeting's recorder receives the organization's glossary; non-recorder attendees stay strictly free of glossary terms.
      const source = await deps.runtime.query<TranslationSource>('meetings.translation.source', { meetingId, stage, ...target }, as);
      const meeting = await deps.runtime.query<{ isRecorder: boolean }>('meetings.meeting.get', { meetingId }, as);
      const glossary = meeting.isRecorder ? (await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as)).terms : undefined;
      // 3. The one call, outside any transaction, in the scope of this run.
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          translateSummary({ segments: source.segments, from: source.from, to: source.to, stage: source.stage, hash: source.hash, ...(glossary ? { glossary } : {}) }, bindPorts({ orgId, memberUserId: actor.userId }, ports)),
        ),
        timeoutMs,
      );
      body = revealPrivateText(result.body);
    } catch (error: unknown) {
      // Any failure before the answer is named by a fixed code and stored as the run's failed result (a refusal of a read included: the run must not stay open).
      return await fail(error instanceof SummaryModelError ? 'TRANSLATE_TIMEOUT' : codeOf(error));
    }
    // 4. Stored in the member's own Vy result, bound to this run. The kernel re-checks the kill switches here and may keep the text out: its answer is the state.
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') throw error;
      return await fail(codeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-translate] run failed: AI_STOPPED');
      return { meetingId, stage, runId, state: 'failed', errorCode: 'AI_STOPPED' };
    }
    // The member's own copy into their private translation row: held to the text they read now, tainted. A summary that changed meanwhile is a stale answer, said in fixed words.
    try {
      await deps.runtime.execute('meetings.translation.copy_result', { meetingId, runId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'TRANSLATION_STALE') return { meetingId, stage, runId, state: 'failed', errorCode: 'TRANSLATION_STALE' };
      throw error;
    }
    return { meetingId, stage, runId, state: 'ready', errorCode: null };
  } finally {
    ticket.release();
  }
}


// The member's Vy answering a question across the meetings they read (Meetings A3, #3161, ADR-0049 stage A). The member waits for it, so it is one short request, in the member's own session and context:
//   1. meetings.ask.status, as the member: the deployment's switch, the right to work with Vy, a kill switch, a spent budget; a refusal here has made no run and spent nothing;
//   2. meetings.ask.lines: the lines the member's own search finds (at most 40 from at most 8 meetings, row security on every one), a sensitive read whose audit row hashes the question. No line: the
//      answer is "none" with no run and no model call, so a question about nothing costs nothing;
//   3. meetings.ask.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   4. the one model call, outside any transaction, through the member's own meter under meetings.ask (the scope carries the run), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meeting-ask.ts) decide per sentence what shows;
//   5. the run's result row is stored with COUNTS ONLY (lines, sentences, sources, dropped), never the question or the answer, with kernel.member_vy.result.store in the member's own session.
// The answer goes back to the browser and nowhere else: no result row holds it, no task, mail, post, webhook, search hit or export is made from it. Neither the question, the lines nor the answer is
// ever logged: a failure is named by a fixed code.
export interface MeetingAskDeps extends MeetingSummaryDeps {
  // The deployment's prices (AI_PRICE_*), for the cost shown before the question; unset or zero prices show no figure.
  price?: { inputPerMTok: string; outputPerMTok: string } | undefined;
}

// What one question is expected to use, before the click: a fixed figure (the lines are not read until the member asks). An estimate, not a promise.
export function askEstimate(price: MeetingAskDeps['price']): NonNullable<AskStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...ASK_ESTIMATE, cost: priced ? aiCost([ASK_ESTIMATE], price) : null };
}

// The box: the module's status plus the expected cost; "off" when the deployment has no model or no meter for this member.
export async function askStatusOf(deps: Pick<MeetingAskDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<AskStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<AskStatus>('meetings.ask.status', {}, { actor, orgId });
  return status.enabled ? { ...status, estimate: askEstimate(deps.price) } : status;
}

/**
 * The plain list of lines of a question (no model): a read of one meeting (up to 4000 lines and an audit row) or of the meetings linked to one customer (up to 8, #5980). It takes a ticket of the same budget as
 * the question, whichever it reads, so a member cannot read a meeting or the meetings of a customer in a loop through this route, which has no model call and so no AI meter to stop it (#6030). The
 * ticket only counts the call: it gives nothing back, as a read has no model call to save.
 */
export async function plainAskLines(deps: Pick<MeetingAskDeps, 'runtime' | 'budget'>, orgId: string, actor: UserActor, input: AskInput): Promise<AskLines> {
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('ASK_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    return await deps.runtime.query<AskLines>('meetings.ask.lines', input, { actor, orgId });
  } finally {
    ticket.release();
  }
}

interface GroundedAskShape<TLine> {
  state: 'answered' | 'none' | 'failed';
  errorCode: string | null;
  sentences: Array<{ text: string; sources: number[] }>;
  sources: TLine[];
  hits: TLine[];
  dropped: number;
}

async function runGroundedAsk<TLine>(
  deps: MeetingAskDeps,
  orgId: string,
  actor: UserActor,
  logTag: string,
  readLines: () => Promise<TLine[]>,
  askModel: (lines: TLine[], ports: BoundPorts) => Promise<{ answer: CheckedAnswer }>,
): Promise<GroundedAskShape<TLine>> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('ASK_OFF', 422, 'Asking Vy about meetings is not turned on here');
  // 1. The box's answer first, so a member who may not ask is refused with the precise reason, before a ticket is taken or a line is read.
  const status = await deps.runtime.query<AskStatus>('meetings.ask.status', {}, as);
  if (!status.enabled) {
    if (status.reason === 'off') throw new DomainError('ASK_OFF', 422, 'Asking Vy about meetings is not turned on here');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('ASK_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // 2. The lines or decisions the member's own read finds.
    const lines = await readLines();
    if (lines.length === 0) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return { state: 'none', errorCode: null, sentences: [], sources: [], hits: [], dropped: 0 };
    }
    const hits = lines.slice(0, ASK_HITS_MAX);
    // 3. The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run, and the member still has the lines their
    //    search found: the answer is the plain list with the fixed code.
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.ask.start', {}, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'ASK_BUSY' : error.code;
        console.error(`[${logTag}] run not started: ${errorCode}`);
        return { state: 'failed', errorCode, sentences: [], sources: [], hits, dropped: 0 };
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<GroundedAskShape<TLine>> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[${logTag}] failed result not stored: ${askCodeOf(storeError)}`);
      }
      console.error(`[${logTag}] run failed: ${errorCode}`);
      return { state: 'failed', errorCode, sentences: [], sources: [], hits, dropped: 0 };
    };
    // 4. The one call, outside any transaction, in the scope of this run.
    let checked: CheckedAnswer;
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => askModel(lines, bindPorts({ orgId, memberUserId: actor.userId }, ports))),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return { state: 'failed', errorCode: 'AI_STOPPED', sentences: [], sources: [], hits, dropped: 0 };
      // Any failure before the answer is named by a fixed code and stored as the run's failed result: the run must not stay open.
      return await fail(error instanceof SummaryModelError ? 'ASK_TIMEOUT' : askCodeOf(error));
    }
    // The sentences name the lines they cite by their place among the sources, in the order they are first cited.
    const order: number[] = [];
    const sentences = checked.sentences.map((s) => ({
      text: s.text,
      sources: s.cites.map((n) => {
        let place = order.indexOf(n);
        if (place < 0) {
          order.push(n);
          place = order.length - 1;
        }
        return place;
      }),
    }));
    const sources = order.map((n) => lines[n - 1]).filter((l): l is TLine => l !== undefined);
    // 5. Counts only: never the question, a line or a sentence.
    const body = JSON.stringify({ v: 1, lines: lines.length, sentences: sentences.length, sources: sources.length, dropped: checked.dropped });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown, and the member keeps the plain list.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return { state: 'failed', errorCode: 'AI_STOPPED', sentences: [], sources: [], hits, dropped: 0 };
      return await fail(askCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error(`[${logTag}] run failed: AI_STOPPED`);
      return { state: 'failed', errorCode: 'AI_STOPPED', sentences: [], sources: [], hits, dropped: 0 };
    }
    if (sentences.length === 0) return { state: 'none', errorCode: null, sentences: [], sources: [], hits, dropped: checked.dropped };
    return { state: 'answered', errorCode: null, sentences, sources, hits: [], dropped: checked.dropped };
  } finally {
    ticket.release();
  }
}

export async function runMeetingAsk(deps: MeetingAskDeps, orgId: string, actor: UserActor, question: string, meetingId?: string, target?: AskTarget, window?: AskWindow, live?: true): Promise<AskAnswer> {
  // Whether older meetings may have been left out of the window (#9189 a customer's meetings over the cap, #9236 the search's reach used up): the lines read says so, and the answer carries it as a note for the member, whatever the state.
  const note = { meetingsCut: false };
  const answer = await runGroundedAsk(
    deps,
    orgId,
    actor,
    'meetings-ask',
    async () => {
      const read = await deps.runtime.query<AskLines>(
        'meetings.ask.lines',
        { question, ...(meetingId ? { meetingId } : {}), ...(target ? { target } : {}), ...(window && !meetingId ? { window } : {}), ...(live ? { live } : {}) },
        { actor, orgId },
      );
      note.meetingsCut = read.cut === true;
      return read.lines;
    },
    (lines, bound) =>
      askAcrossMeetings(
        { question, lines: lines.map((l) => ({ meetingTitle: l.meetingTitle, heldAt: l.heldAt, startSeconds: l.startSeconds, speakerLabel: l.speakerLabel, text: l.text })) },
        bound,
      ),
  );
  return note.meetingsCut ? { ...answer, meetingsCut: true } : answer;
}

/** The member's Vy answering a question across published decisions from the register (#6257 slice 2), reusing the `meetings.ask` feature and counts-only result. */
export async function runMeetingDecisionsAsk(deps: MeetingAskDeps, orgId: string, actor: UserActor, input: DecisionAskInput): Promise<DecisionAskAnswer> {
  return runGroundedAsk<DecisionRegisterRow>(
    deps,
    orgId,
    actor,
    'meetings-decisions-ask',
    async () => (await deps.runtime.query<DecisionAskLines>('meetings.decisions.ask_lines', input, { actor, orgId })).lines,
    (lines, bound) =>
      askAcrossDecisions(
        { question: input.question, lines: lines.map((l) => ({ meetingTitle: l.meetingTitle, heldOn: l.heldOn, position: l.position, text: l.text })) },
        bound,
      ),
  );
}

// The member's Vy writing the two or three sentences of the brief before a meeting (#3543, ADR-0049 stage A). The facts do not need Vy and work with AI off (meetings.brief.facts); this is the click on top of
// them, in the member's own session and context, and nothing of it is stored:
//   1. meetings.brief.status, as the member: the deployment's switch, the right to work with Vy, a kill switch, a spent budget; a refusal here has made no run and spent nothing;
//   2. meetings.brief.facts: the decisions of the previous meeting (only if the member read it), the series' open items and the linked customer's open deals, all read as the member. No fact: the answer is
//      "none" with no run and no model call, so a meeting with nothing to say costs nothing;
//   3. meetings.brief.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   4. the one model call, outside any transaction, through the member's own meter under meetings.brief (the scope carries the run), with a hard timeout. The model has no tools: the checks in code
//      (packages/agent member-vy/meetings-brief.ts) decide per sentence what shows, and a sentence whose figure no cited fact writes is refused;
//   5. the run's result row is stored with COUNTS ONLY (facts, sentences, dropped), never a fact or a sentence, with kernel.member_vy.result.store in the member's own session.
// The answer goes back to the browser and nowhere else. Neither the facts nor the sentences are ever logged: a failure is named by a fixed code.
export interface MeetingBriefDeps extends MeetingSummaryDeps {
  // The deployment's prices (AI_PRICE_*), for the cost shown before the click; unset or zero prices show no figure.
  price?: { inputPerMTok: string; outputPerMTok: string } | undefined;
}

// What one brief is expected to use, before the click: a fixed figure (the facts are not read until the member asks). An estimate, not a promise.
export function briefEstimate(price: MeetingBriefDeps['price']): NonNullable<BriefStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...BRIEF_ESTIMATE, cost: priced ? aiCost([BRIEF_ESTIMATE], price) : null };
}

// The button: the module's status plus the expected cost; "off" when the deployment has no model or no meter for this member.
export async function briefStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<BriefStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<BriefStatus>('meetings.brief.status', {}, { actor, orgId });
  return status.enabled ? { ...status, estimate: briefEstimate(deps.price) } : status;
}

export async function runMeetingBrief(deps: MeetingBriefDeps, orgId: string, actor: UserActor, target: BriefTarget): Promise<BriefAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('BRIEF_OFF', 422, 'Vy writing a brief is not turned on here');
  const none = (): BriefAnswer => ({ state: 'none', errorCode: null, sentences: [], dropped: 0 });
  const failed = (errorCode: string): BriefAnswer => ({ state: 'failed', errorCode, sentences: [], dropped: 0 });
  // 1. The button's answer first, so a member who may not ask is refused with the precise reason, before a ticket is taken or a fact is read.
  const status = await deps.runtime.query<BriefStatus>('meetings.brief.status', {}, as);
  if (!status.enabled) {
    if (status.reason === 'off') throw new DomainError('BRIEF_OFF', 422, 'Vy writing a brief is not turned on here');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('BRIEF_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // 2. The facts, as the member reads them. Nothing to say: no run and no call.
    const facts = await deps.runtime.query<BriefFacts>('meetings.brief.facts', target, as);
    const lines = briefLines(facts);
    const typedPieces = briefTypedPieces(facts);
    if (facts.empty || lines.length === 0) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return none();
    }
    // The key of the numbered facts the answer is written from, so the page can tell when its own list is no longer the one the numbers cite (#7311).
    const factsKey = factsKeyOf(lines.map((l) => l.text));
    // 3. The checks come first: the switch, vy.use, the kill switches (the member's own Vy's included) and the budget. A refusal here has made no run, and the member still has the facts list.
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.brief.start', {}, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'BRIEF_BUSY' : error.code;
        console.error(`[meetings-brief] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<BriefAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-brief] failed result not stored: ${briefCodeOf(storeError)}`);
      }
      console.error(`[meetings-brief] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    // 4. The one call, outside any transaction, in the scope of this run.
    let checked: Awaited<ReturnType<typeof writeBrief>>['answer'];
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => writeBrief({ facts: lines.map((l, i) => ({ kind: l.kind, text: l.text, ...(l.title !== undefined ? { title: l.title } : {}), ...(typedPieces[i] !== undefined ? { typed: typedPieces[i] } : {}) })) }, bindPorts({ orgId, memberUserId: actor.userId }, ports))),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      // Any failure before the answer is named by a fixed code and stored as the run's failed result: the run must not stay open.
      return await fail(error instanceof SummaryModelError ? 'BRIEF_TIMEOUT' : briefCodeOf(error));
    }
    const sentences = checked.sentences.map((s) => ({ text: s.text, facts: s.cites }));
    // 5. Counts only: never a fact or a sentence.
    const body = JSON.stringify({ v: 1, facts: lines.length, sentences: sentences.length, dropped: checked.dropped });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown, and the member keeps the facts list.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(briefCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: its answer is the state, and nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-brief] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    if (sentences.length === 0) return { state: 'none', errorCode: null, sentences: [], dropped: checked.dropped, factsKey };
    return { state: 'written', errorCode: null, sentences, dropped: checked.dropped, factsKey };
  } finally {
    ticket.release();
  }
}

export type MeetingsBriefWriteResult =
  | { sentences: readonly string[]; dropped: number; errorCode?: undefined }
  | { errorCode: string };

export interface MeetingsSummaryWriteInput {
  orgId: string;
  memberUserId: string;
  agentId: string;
  memberRunId: string;
  meter: AiMeter;
  segments: ReadonlyArray<{ startSeconds: number; endSeconds: number; speakerLabel: string; text: string }>;
  language: 'vi' | 'en';
  template: { code: MeetingSummaryTemplate; sections: readonly { key: string; title: string; hint: string }[]; hash?: string | null };
  glossary: readonly string[];
}

export interface MeetingsSummaryWriter {
  writePostCallSummary(input: MeetingsSummaryWriteInput): Promise<{ body: string } | { errorCode: string }>;
}

/** Member-Vy port wrapper for post-call private Vy summary (#13450): keeps @ludy/agent/member-vy isolated to member-vy-ports.ts. */
export function createMeetingsSummaryWriter(model: ModelPort): MeetingsSummaryWriter {
  return {
    async writePostCallSummary(input) {
      try {
        const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
        const bound = bindPorts({ orgId: input.orgId, memberUserId: input.memberUserId }, ports);
        const result = await withDeadline(
          (signal) =>
            withAiScope({ orgId: input.orgId, agentId: input.agentId, memberRunId: input.memberRunId, meter: input.meter }, async () => ({
              body: (
                await summarizeMeeting(
                  {
                    segments: input.segments,
                    language: input.language,
                    template: {
                      code: input.template.code,
                      sections: [...input.template.sections],
                      ...(input.template.hash ? { hash: input.template.hash } : {}),
                    },
                    attendees: [],
                    glossary: input.glossary,
                  },
                  bound,
                  { signal },
                )
              ).body,
            })),
          SUMMARY_TIMEOUT_MS,
        );
        return { body: withSourceKey(revealPrivateText(result.body), sourceKeyOf(input.segments, null)) };
      } catch (error: unknown) {
        return { errorCode: codeOf(error) };
      }
    },
  };
}

export interface MeetingsBriefWriter {
  writeDailyBrief(
    member: MemberRef,
    facts: readonly { kind: 'decision' | 'item' | 'deal'; text: string; title?: string }[],
  ): Promise<MeetingsBriefWriteResult>;
}

/** Member-Vy port wrapper for daily prep lines (#5073): keeps @ludy/agent/member-vy isolated to member-vy-ports.ts. */
export function createMeetingsBriefWriter(model: ModelPort): MeetingsBriefWriter {
  return {
    async writeDailyBrief(member, facts) {
      try {
        const result = await withDeadline(
          writeBrief({ facts, feature: 'meetings.brief_daily' }, bindPorts(member, { model, memory: nothingToRemember, knowledge: noKnowledge })),
          BRIEF_TIMEOUT_MS,
        );
        return {
          sentences: result.answer.sentences.map((s) => s.text),
          dropped: result.answer.dropped,
        };
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError || error instanceof DomainError) {
          throw error;
        }
        return { errorCode: error instanceof SummaryModelError && error.kind === 'timeout' ? 'BRIEF_TIMEOUT' : briefCodeOf(error) };
      }
    },
  };
}


// The member's Vy naming who an action item belongs to, when code found nobody (#3921, step 2, ADR-0049 stage A). Step 1 works with AI off; this is the member's click on one item. In order:
//   1. meetings.assignee.status, as the member: the deployment's switch, the right to work with Vy, a kill switch, a spent budget; a refusal here has made no run and spent nothing;
//   2. meetings.assignee.facts: the said name and the people the member may give the work to, read as the member (row security), with their seats. Not eligible (the item has a person or a task, code finds a
//      person, the text is not a name, nobody to pick): no run and no call;
//   3. meetings.assignee.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   4. the one model call, outside any transaction, through the member's own meter under meetings.assignee (the scope carries the run), with a hard timeout. The model is given the said name and the numbered
//      names, no id, no title and no address, and has no tools; the answer is {"n": number} or {"n": null}, checked by code (a number off the list or a pick the said text does not support is dropped);
//   5. the result row holds counts only; the answer is the person the number named, with the seats they hold now. Nothing is stored: a person picks the seat and makes the task.
// The answer goes back to the browser and nowhere else. A name is never logged: a failure is named by a fixed code.
export async function assigneeStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<AssigneeStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  return deps.runtime.query<AssigneeStatus>('meetings.assignee.status', {}, { actor, orgId });
}

function assigneeCodeOf(error: unknown): string {
  if (error instanceof AssigneeError) return error.code;
  if (error instanceof AssigneeModelError) return error.kind === 'timeout' ? 'ASSIGNEE_TIMEOUT' : 'ASSIGNEE_FAILED';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'ASSIGNEE_FAILED' : code;
}

export async function runMeetingAssignee(deps: MeetingBriefDeps, orgId: string, actor: UserActor, ask: AssigneeAsk): Promise<AssigneeAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('ASSIGNEE_OFF', 422, 'Vy naming who an action item belongs to is not turned on here');
  const none = (): AssigneeAnswer => ({ state: 'none', errorCode: null, suggestion: null });
  const failed = (errorCode: string): AssigneeAnswer => ({ state: 'failed', errorCode, suggestion: null });
  const status = await deps.runtime.query<AssigneeStatus>('meetings.assignee.status', {}, as);
  if (!status.enabled) {
    if (status.reason === 'off') throw new DomainError('ASSIGNEE_OFF', 422, 'Vy naming who an action item belongs to is not turned on here');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('ASSIGNEE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const facts = await deps.runtime.query<AssigneeFacts>('meetings.assignee.facts', ask, as);
    if (!facts.eligible || facts.people.length === 0) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return none();
    }
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.assignee.start', {}, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'ASSIGNEE_BUSY' : error.code;
        console.error(`[meetings-assignee] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<AssigneeAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-assignee] failed result not stored: ${assigneeCodeOf(storeError)}`);
      }
      console.error(`[meetings-assignee] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let checked: Awaited<ReturnType<typeof pickAssignee>>['answer'];
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => pickAssignee({ said: facts.said, people: facts.people.map((p) => p.name) }, bindPorts({ orgId, memberUserId: actor.userId }, ports))),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      return await fail(error instanceof SummaryModelError ? 'ASSIGNEE_TIMEOUT' : assigneeCodeOf(error));
    }
    // Counts only: never a name.
    const body = JSON.stringify({ v: 1, people: facts.people.length, picked: checked.pick === null ? 0 : 1, dropped: checked.dropped ? 1 : 0 });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(assigneeCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's answer is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-assignee] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    const person = checked.pick === null ? undefined : facts.people[checked.pick - 1];
    return person ? { state: 'suggested', errorCode: null, suggestion: person } : none();
  } finally {
    ticket.release();
  }
}

// The member's Vy writing the few sentences of the weekly digest across meetings (#3949, ADR-0049 stage A). The facts do not need Vy and work with AI off (meetings.digest.facts); this is the member's click. In order:
//   1. meetings.digest.status, as the member: the deployment's switch, the right to work with Vy, a kill switch, a spent budget; a refusal here has made no run and spent nothing;
//   2. meetings.digest.facts: the published decisions and open action items of the meetings the member reads in the window, all read as the member (row security). Nothing to say: no run and no call;
//   3. meetings.digest.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   4. the one model call, outside any transaction, through the member's own meter under meetings.digest (the scope carries the run), with a hard timeout. The model is given only the numbered facts and has no
//      tools; the answer is checked by code (cited facts, quotes, figures and dates written in a cited fact, no link or address);
//   5. the result row holds counts only; the answer goes back to the browser and nowhere else.
// Neither the facts nor the sentences are ever logged: a failure is named by a fixed code.
export function digestEstimate(price: MeetingBriefDeps['price']): NonNullable<DigestStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...DIGEST_ESTIMATE, cost: priced ? aiCost([DIGEST_ESTIMATE], price) : null };
}

export async function digestStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<DigestStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<DigestStatus>('meetings.digest.status', {}, { actor, orgId });
  return status.enabled ? { ...status, estimate: digestEstimate(deps.price) } : status;
}

function digestCodeOf(error: unknown): string {
  if (error instanceof DigestError) return error.code;
  if (error instanceof DigestModelError) return error.kind === 'timeout' ? 'DIGEST_TIMEOUT' : 'DIGEST_FAILED';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'DIGEST_FAILED' : code;
}

export async function runMeetingDigest(deps: MeetingBriefDeps, orgId: string, actor: UserActor, ask: DigestAsk): Promise<DigestAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('DIGEST_OFF', 422, 'Vy writing the weekly recap is not turned on here');
  // `count` is how many numbered facts the answer rests on, so the card can tell when its own numbering has gone stale.
  let count = 0;
  // The key of those facts' texts (#7311), set with the count once they are read.
  let factsKey: string | undefined;
  const none = (dropped = 0): DigestAnswer => ({ state: 'none', errorCode: null, sentences: [], dropped, lines: count, ...(factsKey !== undefined ? { factsKey } : {}) });
  const failed = (errorCode: string): DigestAnswer => ({ state: 'failed', errorCode, sentences: [], dropped: 0, lines: count });
  const status = await deps.runtime.query<DigestStatus>('meetings.digest.status', {}, as);
  if (!status.enabled) {
    if (status.reason === 'off') throw new DomainError('DIGEST_OFF', 422, 'Vy writing the weekly recap is not turned on here');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('DIGEST_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const facts = await deps.runtime.query<DigestFacts>('meetings.digest.facts', ask, as);
    const lines = digestLines(facts);
    count = lines.length;
    if (facts.empty || lines.length === 0) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return none();
    }
    // The meeting and the day are part of what the card shows beside a fact, so they are part of its key.
    factsKey = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.digest.start', {}, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'DIGEST_BUSY' : error.code;
        console.error(`[meetings-digest] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<DigestAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-digest] failed result not stored: ${digestCodeOf(storeError)}`);
      }
      console.error(`[meetings-digest] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let checked: Awaited<ReturnType<typeof writeDigest>>['answer'];
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => writeDigest({ facts: lines.map((l) => ({ kind: l.kind, text: l.text, ...(l.title !== undefined ? { title: l.title } : {}), meeting: l.meeting, date: l.date })), days: facts.days }, bindPorts({ orgId, memberUserId: actor.userId }, ports))),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      return await fail(error instanceof SummaryModelError ? 'DIGEST_TIMEOUT' : digestCodeOf(error));
    }
    const sentences = checked.sentences.map((s) => ({ text: s.text, facts: s.cites }));
    // Counts only: never a fact or a sentence.
    const body = JSON.stringify({ v: 1, facts: lines.length, sentences: sentences.length, dropped: checked.dropped });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): the text is not shown, and the member keeps the facts lists.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(digestCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-digest] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return sentences.length === 0 ? none(checked.dropped) : { state: 'written', errorCode: null, sentences, dropped: checked.dropped, lines: count, factsKey };
  } finally {
    ticket.release();
  }
}

// The member's Vy picking which open action items to do first (#8899, ADR-0049 stage A), on the Open actions tab. The code order needs no Vy and is the core: with AI off, a spent budget or no pick that holds up, the
// answer is the code-built top five (kernel-contract openFocusFallback). The click, in order:
//   1. meetings.action_item.open_list, as the member: the tab's own read, with the tab's filters (row security, the list's own order), the first 50 rows. Nothing open: no run and no call;
//   2. the switches: this server has a model and the member a meter, and meetings.open_focus.status as the member (the deployment's switch, the right to work with Vy, a kill switch, a spent budget). Any refusal
//      here has made no run and spent nothing, and the answer is the code order with the reason;
//   3. the rows that hold a contact detail are left out by code (openFocusLines: a flag on the title, or a link, an address or a phone number in its title, owner or due text); none left: no run and no call;
//   4. meetings.open_focus.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   5. the one model call, outside any transaction, through the member's own meter under meetings.open_focus (the scope carries the run), with a hard timeout and a cap on the answer. The model is given only the
//      numbered title, day, state and held-or-not of each row and has no tools; the answer is checked by code (a row that was sent, no repeat, a reason the row's facts hold);
//   6. the result row holds counts only (rows, offered, picks, dropped), never a title or a reason.
// The answer goes back to the browser and nowhere else. Neither the rows nor the reasons are ever logged: a failure is named by a fixed code.
function openFocusCodeOf(error: unknown): string {
  if (error instanceof OpenFocusError) return error.code;
  if (error instanceof OpenFocusModelError) return error.kind === 'timeout' ? 'OPEN_FOCUS_TIMEOUT' : 'OPEN_FOCUS_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'OPEN_FOCUS_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'OPEN_FOCUS_FAILED' : code;
}

export async function runMeetingOpenFocus(deps: MeetingBriefDeps, orgId: string, actor: UserActor, ask: OpenFocusAsk): Promise<OpenFocusAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  // The tab's own read, as the member: the first rows in the list's own order, with the same filters. The Vietnam day is taken once, for the list's overdue mark and the code's own ranking.
  const list = await deps.runtime.query<OpenActionItemsResponse>('meetings.action_item.open_list', { ...ask, limit: OPEN_FOCUS_ROWS_MAX }, as);
  const today = zonedDate(DEFAULT_TIME_ZONE, Date.now());
  const rows = list.rows.slice(0, OPEN_FOCUS_ROWS_MAX);
  const lines = openFocusLines(rows, today);
  const counts = { rows: rows.length, offered: lines.length, more: list.hasMore };
  const rules = (why: OpenFocusWhy | null, dropped = 0): OpenFocusAnswer => ({ by: 'rules', why, picks: openFocusFallback(rows, today), ...counts, dropped });
  if (rows.length === 0) return rules(null);
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) return rules('off');
  const status = await deps.runtime.query<OpenFocusStatus>('meetings.open_focus.status', {}, as);
  if (!status.enabled) return rules(status.reason ?? 'off');
  // Every row holds a contact detail: nothing may be given to the model, so there is nothing to ask.
  if (lines.length === 0) return rules(null);
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return rules('busy');
  try {
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.open_focus.start', {}, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY' || error.code === 'VY_NOT_ALLOWED')) {
        console.error(`[meetings-open-focus] run not started: ${error.code}`);
        return rules(error.code === 'AI_BUDGET_EXHAUSTED' ? 'budget' : error.code === 'VY_RUN_BUSY' ? 'busy' : 'forbidden');
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<OpenFocusAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the code order, and only the codes are logged.
        console.error(`[meetings-open-focus] failed result not stored: ${openFocusCodeOf(storeError)}`);
      }
      console.error(`[meetings-open-focus] run failed: ${errorCode}`);
      return rules(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed');
    };
    let checked: Awaited<ReturnType<typeof pickOpenFocus>>['answer'];
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          pickOpenFocus({ rows: lines.map((l) => ({ title: l.title, due: l.due, state: l.state, assigned: l.assigned })) }, bindPorts({ orgId, memberUserId: actor.userId }, ports)),
        ),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      return await fail(openFocusCodeOf(error));
    }
    // A pick names a number; the number maps back to the row it numbered, which is a row the member's own read returned.
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const picks = checked.picks.flatMap((pick) => {
      const line = lines[pick.n - 1];
      const row = line === undefined ? undefined : byId.get(line.id);
      return row === undefined ? [] : [openFocusPickOf(row, pick.reason)];
    });
    // Counts only: never a title or a reason.
    const body = JSON.stringify({ v: 1, rows: rows.length, offered: lines.length, picks: picks.length, dropped: checked.dropped });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      // The run ended while the model was answering (the member cancelled it, a switch stopped it): its picks are not shown.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return rules('failed', checked.dropped);
      return await fail(openFocusCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's text is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-open-focus] run failed: AI_STOPPED');
      return rules('failed', checked.dropped);
    }
    return picks.length === 0 ? rules('unusable', checked.dropped) : { by: 'vy', why: null, picks, ...counts, dropped: checked.dropped };
  } finally {
    ticket.release();
  }
}

// The member's Vy rolling up what customers keep raising across customer meetings (#9050, ADR-0049 stage A), on the meetings page. The code-only list needs no Vy and is the core: with AI off, a spent budget or no theme
// that holds up, the answer is the list of tracked words per customer meeting (kernel-contract customerVoiceTerms). The click, in order:
//   1. meetings.customer_voice.facts, as the member: the published decisions, summary lines and action item titles of the customer meetings the member reads in the last 30 days (row security), with the tracked words
//      they hold. No customer meeting: no run and no call;
//   2. the switches: this server has a model and the member a meter, and meetings.customer_voice.status as the member (the deployment's switch, the right to work with Vy, a kill switch, a spent budget). Any refusal
//      here has made no run and spent nothing, and the answer is the code-only list with the reason;
//   3. the facts that hold a contact detail are left out by code (customerVoiceLines); none left: no run and no call;
//   4. meetings.customer_voice.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   5. the one model call, outside any transaction, through the member's own meter under meetings.customer_voice (the scope carries the run), with a hard timeout and a cap on the answer. The model is given only the
//      numbered facts with their meeting's title and day and has no tools; the answer is checked by code (a citation, a quotation, a figure, a link, a name the facts hold);
//   6. the meetings behind a theme are the distinct meetings of its citations, counted by code (customerVoiceThemeOf), and the result row holds counts only (meetings, offered, themes, dropped), never a fact or a theme.
// The answer goes back to the browser and nowhere else. Neither the facts nor the themes are ever logged: a failure is named by a fixed code.
function customerVoiceCodeOf(error: unknown): string {
  if (error instanceof CustomerVoiceError) return error.code;
  if (error instanceof CustomerVoiceModelError) return error.kind === 'timeout' ? 'CUSTOMER_VOICE_TIMEOUT' : 'CUSTOMER_VOICE_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'CUSTOMER_VOICE_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'CUSTOMER_VOICE_FAILED' : code;
}

async function customerVoiceAnswer(deps: MeetingBriefDeps, orgId: string, actor: UserActor): Promise<CustomerVoiceAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const facts = await deps.runtime.query<CustomerVoiceFacts>('meetings.customer_voice.facts', {}, as);
  const lines = customerVoiceLines(facts, CUSTOMER_VOICE_HOLD);
  // The read says when a cap cut it; the answer says so too when the 60 facts Vy is given left out facts that were fine to give (the ones with a contact detail are counted apart: `facts` less `offered`).
  const counts = { meetings: facts.meetings.length, facts: facts.meetings.reduce((sum, meeting) => sum + meeting.facts.length, 0), offered: lines.length, cut: facts.cut || customerVoiceEligibleCount(facts, CUSTOMER_VOICE_HOLD) > lines.length };
  const rules = (why: CustomerVoiceWhy | null, dropped = 0): CustomerVoiceAnswer => ({ by: 'rules', why, themes: [], terms: customerVoiceTerms(facts), ...counts, dropped });
  if (facts.empty) return rules(null);
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) return rules('off');
  const status = await deps.runtime.query<CustomerVoiceStatus>('meetings.customer_voice.status', {}, as);
  if (!status.enabled) return rules(status.reason ?? 'off');
  // Every fact holds a contact detail: nothing may be given to the model, so there is nothing to ask.
  if (lines.length === 0) return rules(null);
  let started: { runId: string };
  try {
    started = await deps.runtime.execute<{ runId: string }>('meetings.customer_voice.start', {}, as);
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY' || error.code === 'VY_NOT_ALLOWED')) {
      console.error(`[meetings-customer-voice] run not started: ${error.code}`);
      return rules(error.code === 'AI_BUDGET_EXHAUSTED' ? 'budget' : error.code === 'VY_RUN_BUSY' ? 'busy' : 'forbidden');
    }
    throw error;
  }
  const runId = started.runId;
  const fail = async (errorCode: string): Promise<CustomerVoiceAnswer> => {
    try {
      await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
    } catch (storeError: unknown) {
      // The run stays open until it expires; the caller still gets the code-only list, and only the codes are logged.
      console.error(`[meetings-customer-voice] failed result not stored: ${customerVoiceCodeOf(storeError)}`);
    }
    console.error(`[meetings-customer-voice] run failed: ${errorCode}`);
    return rules(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed');
  };
  let checked: Awaited<ReturnType<typeof rollUpCustomerVoice>>['answer'];
  try {
    const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
    const result = await withDeadline(
      withAiScope({ orgId, memberRunId: runId, meter }, () =>
        rollUpCustomerVoice({ facts: lines.map((l) => ({ text: l.text, meeting: l.meeting, date: l.date })) }, bindPorts({ orgId, memberUserId: actor.userId }, ports)),
      ),
      timeoutMs,
    );
    checked = result.answer;
  } catch (error: unknown) {
    return await fail(customerVoiceCodeOf(error));
  }
  // A theme cites numbers; the numbers map back to the facts they numbered, and so to the meetings the member's own read returned. The count of meetings is code's.
  const themes = checked.themes.flatMap((theme) => {
    const mapped = customerVoiceThemeOf(theme.text, theme.cites, lines, facts);
    return mapped === null ? [] : [mapped];
  });
  // Counts only: never a fact or a theme.
  const body = JSON.stringify({ v: 1, meetings: facts.meetings.length, offered: lines.length, themes: themes.length, dropped: checked.dropped });
  let stored: { stored: boolean; status: 'ready' | 'failed' };
  try {
    stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
  } catch (error: unknown) {
    // The run ended while the model was answering (the member cancelled it, a switch stopped it): its themes are not shown.
    if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return rules('failed', checked.dropped);
    return await fail(customerVoiceCodeOf(error));
  }
  // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's text is shown for a stopped run.
  if (stored.status === 'failed') {
    console.error('[meetings-customer-voice] run failed: AI_STOPPED');
    return rules('failed', checked.dropped);
  }
  return themes.length === 0 ? rules('unusable', checked.dropped) : { by: 'vy', why: null, themes, terms: [], ...counts, dropped: checked.dropped };
}

// A fact that holds a bare link ("congty.vn/gia", "bit.ly/abc") is held back like one with a contact detail. The check is the member-Vy checks' own (`inventsLink` with nothing cited, and `hasBareLink`); the contract
// package's numbering takes it from here, as the contract imports no agent code.
const CUSTOMER_VOICE_HOLD = { holdsLink: (text: string): boolean => inventsLink(text, '') || hasBareLink(text) } as const;

/**
 * The rate-limit ticket comes first, before the facts read: that read is audited (`sensitive`), so a burst of clicks must not make a burst of audited reads, and the click that is over the limit reads nothing and
 * answers CUSTOMER_VOICE_BUSY (429, with the seconds to wait). The ticket is held for the whole run and released after it, whatever the way out.
 */
export async function runMeetingCustomerVoice(deps: MeetingBriefDeps, orgId: string, actor: UserActor): Promise<CustomerVoiceAnswer> {
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('CUSTOMER_VOICE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    return await customerVoiceAnswer(deps, orgId, actor);
  } finally {
    ticket.release();
  }
}

/** The card's button: whether the caller's own Vy may be asked now and what one roll-up is expected to cost (the code-only list works with AI off). */
export async function customerVoiceStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<CustomerVoiceStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<CustomerVoiceStatus>('meetings.customer_voice.status', {}, { actor, orgId });
  if (!status.enabled) return status;
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  return { ...status, estimate: { ...CUSTOMER_VOICE_ESTIMATE, cost: priced ? aiCost([CUSTOMER_VOICE_ESTIMATE], deps.price) : null } };
}

// The member's Vy writing the status of one project from its meetings (#9051, ADR-0049 stage A), on the project's meetings card. The code-only blocks need no Vy and are the core: with AI off, a spent budget or no
// point that holds up, the answer is the timeline of the published decisions per meeting (kernel-contract projectStatusTimeline), and what is still open is code's in every answer (projectStatusOpen). The click, in order:
//   1. meetings.project_status.facts, as the member, for the project: the published decisions, summary lines and action item titles of the project's meetings the member reads in the last 30 days (row security), and
//      their still-open items. A project the member cannot open, or with no meeting in the window: no run and no call;
//   2. the switches: this server has a model and the member a meter, and meetings.project_status.status as the member (the deployment's switch, the right to work with Vy, a kill switch, a spent budget). Any refusal
//      here has made no run and spent nothing, and the answer is the code-only blocks with the reason;
//   3. the facts that hold a contact detail (alone or across neighbours) or a bare link are left out by code (projectStatusLines), spread over the meetings so that a month is read and not only its newest few; none left: no run and no call;
//   4. meetings.project_status.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   5. the one model call, outside any transaction, through the member's own meter under meetings.project_status (the scope carries the run), with a hard timeout and a cap on the answer. The model is given only the
//      numbered facts with their kind, the number of their meeting and its day (no title, no project name) and has no tools; the answer is checked by code (a citation, a quotation, a figure, a link, a count, a name the facts hold, a decision for "decided");
//   6. the meetings behind a point are the distinct meetings of its citations, counted by code (projectStatusPointOf), and the result row holds counts only (meetings, offered, points, dropped), never a fact or a point.
// The answer goes back to the browser and nowhere else. Neither the facts nor the points are ever logged: a failure is named by a fixed code.
function projectStatusCodeOf(error: unknown): string {
  if (error instanceof ProjectStatusError) return error.code;
  if (error instanceof ProjectStatusModelError) return error.kind === 'timeout' ? 'PROJECT_STATUS_TIMEOUT' : 'PROJECT_STATUS_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PROJECT_STATUS_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'PROJECT_STATUS_FAILED' : code;
}

async function projectStatusAnswerOf(deps: MeetingBriefDeps, orgId: string, actor: UserActor, input: { projectId: string }): Promise<ProjectStatusAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const facts = await deps.runtime.query<ProjectStatusFacts>('meetings.project_status.facts', { projectId: input.projectId }, as);
  const lines = projectStatusLines(facts, PROJECT_STATUS_HOLD);
  // The read says when a cap cut it; the answer says so too when the 60 facts Vy is given left out facts that were fine to give (the ones with a contact detail are counted apart: `facts` less `offered`).
  const counts = {
    meetings: facts.meetings.length,
    facts: facts.meetings.reduce((sum, meeting) => sum + meeting.facts.length, 0),
    offered: lines.length,
    cut: facts.cut || projectStatusEligibleCount(facts, PROJECT_STATUS_HOLD) > lines.length,
  };
  const open = projectStatusOpen(facts, PROJECT_STATUS_HOLD);
  const rules = (why: ProjectStatusWhy | null, dropped = 0): ProjectStatusAnswer => ({ by: 'rules', why, decided: [], risks: [], open, timeline: projectStatusTimeline(facts, PROJECT_STATUS_HOLD), ...counts, dropped });
  if (facts.empty) return rules(null);
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) return rules('off');
  const status = await deps.runtime.query<ProjectStatusStatus>('meetings.project_status.status', {}, as);
  if (!status.enabled) return rules(status.reason ?? 'off');
  // Every fact holds a contact detail: nothing may be given to the model, so there is nothing to ask.
  if (lines.length === 0) return rules(null);
  let started: { runId: string };
  try {
    started = await deps.runtime.execute<{ runId: string }>('meetings.project_status.start', {}, as);
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY' || error.code === 'VY_NOT_ALLOWED')) {
      console.error(`[meetings-project-status] run not started: ${error.code}`);
      return rules(error.code === 'AI_BUDGET_EXHAUSTED' ? 'budget' : error.code === 'VY_RUN_BUSY' ? 'busy' : 'forbidden');
    }
    throw error;
  }
  const runId = started.runId;
  const fail = async (errorCode: string): Promise<ProjectStatusAnswer> => {
    try {
      await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
    } catch (storeError: unknown) {
      // The run stays open until it expires; the caller still gets the code-only blocks, and only the codes are logged.
      console.error(`[meetings-project-status] failed result not stored: ${projectStatusCodeOf(storeError)}`);
    }
    console.error(`[meetings-project-status] run failed: ${errorCode}`);
    return rules(errorCode === 'AI_BUDGET_EXHAUSTED' ? 'budget' : 'failed');
  };
  let checked: Awaited<ReturnType<typeof writeProjectStatus>>['answer'];
  try {
    const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
    const result = await withDeadline(
      withAiScope({ orgId, memberRunId: runId, meter }, () =>
        writeProjectStatus({ facts: lines.map((l) => ({ kind: l.kind, text: l.text, meeting: l.meeting, date: l.date })) }, bindPorts({ orgId, memberUserId: actor.userId }, ports)),
      ),
      timeoutMs,
    );
    checked = result.answer;
  } catch (error: unknown) {
    return await fail(projectStatusCodeOf(error));
  }
  // A point cites numbers; the numbers map back to the facts they numbered, and so to the meetings the member's own read returned. The count of meetings is code's.
  const pointsOf = (list: typeof checked.decided) =>
    list.flatMap((point) => {
      const mapped = projectStatusPointOf(point.text, point.cites, lines, facts);
      return mapped === null ? [] : [mapped];
    });
  const decided = pointsOf(checked.decided);
  const risks = pointsOf(checked.risks);
  // Counts only: never a fact or a point.
  const body = JSON.stringify({ v: 1, meetings: facts.meetings.length, offered: lines.length, decided: decided.length, risks: risks.length, dropped: checked.dropped });
  let stored: { stored: boolean; status: 'ready' | 'failed' };
  try {
    stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
  } catch (error: unknown) {
    // The run ended while the model was answering (the member cancelled it, a switch stopped it): its points are not shown.
    if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return rules('failed', checked.dropped);
    return await fail(projectStatusCodeOf(error));
  }
  // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's text is shown for a stopped run.
  if (stored.status === 'failed') {
    console.error('[meetings-project-status] run failed: AI_STOPPED');
    return rules('failed', checked.dropped);
  }
  return decided.length + risks.length === 0 ? rules('unusable', checked.dropped) : { by: 'vy', why: null, decided, risks, open, timeline: [], ...counts, dropped: checked.dropped };
}

// A fact that holds a bare link ("congty.vn/gia", "bit.ly/abc") is held back like one with a contact detail. The check is the member-Vy checks' own (`inventsLink` with nothing cited, and `hasBareLink`); the contract
// package's numbering takes it from here, as the contract imports no agent code.
const PROJECT_STATUS_HOLD = { holdsLink: (text: string): boolean => inventsLink(text, '') || hasBareLink(text) } as const;

/**
 * The rate-limit ticket comes first, before the facts read: that read is audited (`sensitive`), so a burst of clicks must not make a burst of audited reads, and the click that is over the limit reads nothing and
 * answers PROJECT_STATUS_BUSY (429, with the seconds to wait). The ticket is held for the whole run and released after it, whatever the way out.
 */
export async function runMeetingProjectStatus(deps: MeetingBriefDeps, orgId: string, actor: UserActor, input: { projectId: string }): Promise<ProjectStatusAnswer> {
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('PROJECT_STATUS_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    return await projectStatusAnswerOf(deps, orgId, actor, input);
  } finally {
    ticket.release();
  }
}

/** The card's button: whether the caller's own Vy may be asked now and what one status is expected to cost (the code-only blocks work with AI off). */
export async function projectStatusStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor): Promise<ProjectStatusStatus> {
  if (!deps.model || !deps.meter(actor)) return { enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<ProjectStatusStatus>('meetings.project_status.status', {}, { actor, orgId });
  if (!status.enabled) return status;
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  return { ...status, estimate: { ...PROJECT_STATUS_ESTIMATE, cost: priced ? aiCost([PROJECT_STATUS_ESTIMATE], deps.price) : null } };
}

// The recorder's Vy checking whether a meeting covered its agenda (#3959, ADR-0049 stage A). The agenda is the series' open items plus up to eight lines the recorder typed; the transcript is the one the recorder
// reads. In order:
//   1. meetings.adherence.status, as the recorder: the deployment's switch, the right to work with Vy, a kill switch, a spent budget; a refusal here has made no run and spent nothing;
//   2. meetings.adherence.facts: the agenda lines and the numbered transcript lines, read as the recorder (row security). Nothing to ask (no agenda line, no transcript, a transcript longer than the model is
//      given): no run and no call, and the answer says why;
//   3. meetings.adherence.start, then the kernel's run.start (vy.use, the kill switches, the budget) makes the member's Vy and the run;
//   4. the one model call, outside any transaction, through the member's own meter under meetings.adherence (the scope carries the run), with a hard timeout. The model has no tools and answers numbers only;
//      code keeps a "covered" claim only when it cites one to three transcript lines that were given (see member-vy/meetings-adherence.ts);
//   5. the result row holds counts only; the answer is the agenda lines as given and, for a covered one, the transcript lines it cites, as the recorder reads them. Nothing is stored and nothing of the model's words
//      is shown.
// The answer goes back to the browser and nowhere else. An agenda or transcript line is never logged: a failure is named by a fixed code.
function adherenceEstimate(price: MeetingBriefDeps['price']): NonNullable<AdherenceStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...ADHERENCE_ESTIMATE, cost: priced ? aiCost([ADHERENCE_ESTIMATE], price) : null };
}

export async function adherenceStatusOf(deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>, orgId: string, actor: UserActor, meetingId: string): Promise<AdherenceStatus> {
  if (!deps.model || !deps.meter(actor)) return { meetingId, enabled: false, reason: 'off', estimate: null };
  const status = await deps.runtime.query<AdherenceStatus>('meetings.adherence.status', { meetingId }, { actor, orgId });
  return status.enabled ? { ...status, estimate: adherenceEstimate(deps.price) } : status;
}

function adherenceCodeOf(error: unknown): string {
  if (error instanceof AdherenceError) return error.code;
  if (error instanceof AdherenceModelError) return error.kind === 'timeout' ? 'ADHERENCE_TIMEOUT' : 'ADHERENCE_FAILED';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'ADHERENCE_FAILED' : code;
}

export async function runMeetingAdherence(deps: MeetingBriefDeps, orgId: string, actor: UserActor, ask: AdherenceAsk): Promise<AdherenceAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('ADHERENCE_OFF', 422, 'Vy checking an agenda is not turned on here');
  const failed = (errorCode: string): AdherenceAnswer => ({ state: 'failed', errorCode, reason: null, items: [], dropped: 0 });
  const status = await deps.runtime.query<AdherenceStatus>('meetings.adherence.status', { meetingId: ask.meetingId }, as);
  if (!status.enabled) {
    if (status.reason === 'off') throw new DomainError('ADHERENCE_OFF', 422, 'Vy checking an agenda is not turned on here');
    if (status.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to check its agenda');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('ADHERENCE_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    const facts = await deps.runtime.query<AdherenceFacts>('meetings.adherence.facts', ask, as);
    if (!facts.eligible) {
      // No model call is made: the member's slot of the rate limit and the org's are given back, as the other modules' runners do (#6031).
      ticket.refund?.();
      return { state: 'none', errorCode: null, reason: facts.reason, items: [], dropped: 0 };
    }
    let started: { runId: string };
    try {
      started = await deps.runtime.execute<{ runId: string }>('meetings.adherence.start', { meetingId: ask.meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'ADHERENCE_BUSY' : error.code;
        console.error(`[meetings-adherence] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<AdherenceAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-adherence] failed result not stored: ${adherenceCodeOf(storeError)}`);
      }
      console.error(`[meetings-adherence] run failed: ${errorCode}`);
      return failed(errorCode);
    };
    let checked: Awaited<ReturnType<typeof checkAgenda>>['answer'];
    try {
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          checkAgenda({ agenda: facts.agenda.map((a) => a.text), transcript: facts.transcript.map((l) => ({ startSeconds: l.startSeconds, text: l.text })) }, bindPorts({ orgId, memberUserId: actor.userId }, ports)),
        ),
        timeoutMs,
      );
      checked = result.answer;
    } catch (error: unknown) {
      return await fail(error instanceof SummaryModelError ? 'ADHERENCE_TIMEOUT' : adherenceCodeOf(error));
    }
    // Counts only: never an agenda line or a transcript line.
    const body = JSON.stringify({ v: 1, agenda: facts.agenda.length, transcript: facts.transcript.length, covered: checked.items.filter((i) => i.covered).length, dropped: checked.dropped });
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(adherenceCodeOf(error));
    }
    // The kernel re-checked the kill switches at the store and may have stopped the run: nothing of the model's answer is shown for a stopped run.
    if (stored.status === 'failed') {
      console.error('[meetings-adherence] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    const items: AdherenceAnswer['items'] = facts.agenda.map((line) => {
      const found = checked.items[line.n - 1];
      const cites = (found?.covered ? found.lines : []).flatMap((n) => {
        const cited = facts.transcript[n - 1];
        return cited ? [{ n, startSeconds: cited.startSeconds, text: cited.text }] : [];
      });
      return { n: line.n, text: line.text, source: line.source, covered: cites.length > 0, cites };
    });
    return { state: 'checked', errorCode: null, reason: null, items, dropped: checked.dropped, ...(facts.omitted ? { omitted: facts.omitted } : {}) };
  } finally {
    ticket.release();
  }
}

// The button and the progress of the transcript translation (E2, #3185): the module's status plus the cost expected for the lines still to translate (their size, priced; one call a
// chunk, each with the fixed instruction around it). The text itself is not read here. With no model in the deployment the button says why (as when the module's own switch is off).
export async function transcriptTranslationStatusOf(
  deps: Pick<MeetingTranslationDeps, 'runtime' | 'price'> & { hasModel: boolean },
  orgId: string,
  actor: UserActor,
  meetingId: string,
  to?: TranslationTarget,
): Promise<TranscriptTranslationStatus> {
  const { bytes, ...status } = await deps.runtime.query<TranscriptTranslationStatus & { bytes: number }>('meetings.translation.transcript_status', { meetingId, ...(to ? { to } : {}) }, { actor, orgId });
  if (!deps.hasModel && status.enabled) return { ...status, enabled: false, reason: 'off', estimate: null };
  if (!status.enabled || status.remaining === 0) return status;
  const calls = Math.max(1, status.chunksTotal - status.chunksDone);
  // The same figure a chunk is admitted on before its call, for as many chunks as are left (each is a call of its own, with the fixed instruction around it).
  const perChunk = chunkExpectedUsage(Math.ceil(bytes / calls), status.to);
  const inputTokens = perChunk.inputTokens * calls;
  const outputTokens = perChunk.outputTokens * calls;
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  return { ...status, estimate: { calls, inputTokens, outputTokens, cost: priced ? aiCost([{ inputTokens, outputTokens }], deps.price) : null } };
}

// The member's Vy translating the next batch of the transcript they read, in the member's own request (E2, #3185, ADR-0049 stage A: the same interactive shape as the summary, a few
// chunks at a time, and the page asks again while it is open):
//   1. meetings.translation.transcript_start, as the member: the deployment's switch, a transcript they read with lines left, one run at a time; then the kernel's run.start (vy.use, the
//      kill switches, the budget) makes the member's Vy and this run. Nothing is read or sent before it succeeds;
//   2. meetings.translation.transcript_source: the text of the batch's lines in the member's own context (a sensitive read, audited), so only what the member reads;
//   3. the chunk (a request takes one) to the model, outside any transaction, through the member's own meter under meetings.translate, which admits it on its projected cost before the call (a chunk that would
//      reach a hard-stop budget is refused before the call, and the parts earlier requests kept stay); the answer is checked line by line in code (packages/agent member-vy/meeting-translation.ts);
//   4. the checked parts stored with kernel.member_vy.result.store in the member's own session, then meetings.translation.copy_result, the member's own command, merges them into their
//      private row (tainted, named after the run), held to the lines and their text as they are now.
// Neither the text nor the answer is ever logged: a failure is named by a fixed code. A translation creates no task, mail, post, webhook, search hit or export.
export type TranscriptTranslationDeps = MeetingTranslationDeps;

export async function runTranscriptTranslation(deps: TranscriptTranslationDeps, orgId: string, actor: UserActor, meetingId: string, to?: TranslationTarget): Promise<TranscriptTranslated> {
  const target = to ? { to } : {};
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter) throw new DomainError('TRANSLATE_OFF', 422, 'Translation by Vy is not turned on here');
  // A member who cannot translate this (the switch is off, no transcript they read) is refused with the precise answer before a ticket is taken (so a member cannot use up the org's few
  // requests a minute by asking about meetings they do not read).
  const allowed = await deps.runtime.query<TranscriptTranslationStatus & { bytes: number }>('meetings.translation.transcript_status', { meetingId, ...target }, as);
  if (!allowed.enabled) {
    if (allowed.reason === 'nothing') throw new DomainError('TRANSLATION_NOTHING', 422, 'There is no transcript to translate');
    throw new DomainError('TRANSLATE_OFF', 422, 'Translation by Vy is not turned on here');
  }
  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SUMMARY_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  try {
    // 1. The checks come first. A refusal here has made no run.
    const started = await deps.runtime.execute<TranscriptStarted>('meetings.translation.transcript_start', { meetingId, ...target }, as);
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<TranscriptTranslated> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        // The run stays open until it expires; the caller still gets the failure, and only the codes are logged.
        console.error(`[meetings-translate-transcript] failed result not stored: ${codeOf(storeError)}`);
      }
      console.error(`[meetings-translate-transcript] run failed: ${errorCode}`);
      return { meetingId, runId, state: 'failed', errorCode, translated: 0, remaining: started.remaining };
    };
    const parts: Array<{ k: string; h: string; t: string; s: 'ok' | 'warn' | 'refused'; c: Array<'MISSING' | 'EMPTY' | 'TOO_LONG' | 'UNCHANGED' | 'INVENTED_NUMBER' | 'CONTACT_ADDED' | 'NUMBER_DROPPED' | 'NAME_ADDED' | 'NEGATION_CHANGED' | 'DATE_CHANGED'> }> = [];
    try {
      // 2. The text the member reads, in their own context. Only the meeting's recorder receives the organization's glossary; non-recorder attendees stay strictly free of glossary terms.
      const source = await deps.runtime.query<TranscriptSource>('meetings.translation.transcript_source', { meetingId, lineIds: started.lineIds }, as);
      if (source.lines.length === 0) return await fail('TRANSLATION_STALE');
      const meeting = await deps.runtime.query<{ isRecorder: boolean }>('meetings.meeting.get', { meetingId }, as);
      const glossary = meeting.isRecorder ? (await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as)).terms : undefined;
      // 3. Each chunk behind the meter, in the scope of this run; a refused or failed chunk after the first keeps the ones finished.
      const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, ports);
      for (const lines of planTranscriptChunks(source.lines)) {
        const ask = () =>
          withDeadline(
            withAiScope({ orgId, memberRunId: runId, meter }, () => translateTranscriptChunk({ lines, from: started.from, to: started.to, ...(glossary ? { glossary } : {}) }, bound)),
            timeoutMs,
          );
        try {
          // One transient bad answer (not the JSON asked for, or cut short) is asked again once before the chunk is refused (#7159): the second call is a second metered call, behind the same meter and budget
          // as the first, so a spent budget stops it as it stops any call.
          const done = await ask().catch((error: unknown) => (error instanceof TranslationError ? ask() : Promise.reject(error)));
          parts.push(...done.parts);
        } catch (error: unknown) {
          // An answer that cannot be used at all, twice running (not the JSON asked for, no line that survived the checks, a line too long) is final for these lines, as a line the checks refused is: they are
          // kept as lines that could not be translated, so one odd line cannot hold the rest of the transcript back by being asked again for ever. A failure of the call itself (a timeout,
          // the provider, the budget) keeps nothing and is retried by the next click.
          if (error instanceof TranslationError) {
            parts.push(...lines.map((l) => ({ k: l.id, h: lineHash(l.text), t: '', s: 'refused' as const, c: ['EMPTY' as const] })));
            break;
          }
          if (parts.length === 0) throw error;
          console.log(`[meetings-translate-transcript] stopped after ${parts.length} lines: ${codeOf(error)}`);
          break;
        }
      }
    } catch (error: unknown) {
      // Any failure before a part exists is named by a fixed code and stored as the run's failed result (a refusal of a read included: the run must not stay open).
      return await fail(error instanceof SummaryModelError ? 'TRANSLATE_TIMEOUT' : codeOf(error));
    }
    // 4. Stored in the member's own Vy result, bound to this run. The kernel re-checks the kill switches here and may keep the text out: its answer is the state.
    const body = JSON.stringify({ v: 1, kind: 'transcript', from: started.from, to: started.to, stage: started.stage, parts });
    zTranscriptTranslationResult.parse(JSON.parse(body));
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    } catch (error: unknown) {
      // The member stopped the run while the model worked: the batch is lost, nothing else.
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return { meetingId, runId, state: 'failed', errorCode: 'RUN_CANCELLED', translated: 0, remaining: started.remaining };
      return await fail(codeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-translate-transcript] run failed: AI_STOPPED');
      return { meetingId, runId, state: 'failed', errorCode: 'AI_STOPPED', translated: 0, remaining: started.remaining };
    }
    // The member's own copy into their private row: held to the lines as they are now, tainted. A line corrected meanwhile is a stale part, said in fixed words.
    let kept = 0;
    try {
      kept = (await deps.runtime.execute<{ segments: number }>('meetings.translation.copy_result', { meetingId, runId }, as)).segments;
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'TRANSLATION_STALE') return { meetingId, runId, state: 'failed', errorCode: 'TRANSLATION_STALE', translated: 0, remaining: started.remaining };
      throw error;
    }
    const after = await deps.runtime.query<TranscriptTranslationStatus & { bytes: number }>('meetings.translation.transcript_status', { meetingId, ...target }, as);
    return { meetingId, runId, state: 'ready', errorCode: null, translated: kept, remaining: after.remaining };
  } finally {
    ticket.release();
  }
}

async function proposalStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  queryName: string,
  orgId: string,
  actor: UserActor,
): Promise<ProjectTasksFromNoteStatus> {
  const status = await deps.runtime.query<ProjectTasksFromNoteStatus>(queryName, {}, { actor, orgId });
  if (status.available && (!deps.model || !deps.meter(actor))) {
    return { available: false, reason: 'off', resetOn: null };
  }
  return status;
}

export function tasksFromNoteStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
): Promise<ProjectTasksFromNoteStatus> {
  return proposalStatusOf(deps, 'projects.tasks_from_note.status', orgId, actor);
}

export function kickoffFromNoteStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
): Promise<ProjectKickoffFromNoteStatus> {
  return proposalStatusOf(deps, 'projects.kickoff_from_note.status', orgId, actor);
}

export function tasksFromSourceStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
): Promise<ProjectTasksFromSourceStatus> {
  return proposalStatusOf(deps, 'projects.tasks_from_source.status', orgId, actor);
}

async function assertProposalReady(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  statusQuery: string,
) {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? TASKS_FROM_NOTE_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);

  const status = await deps.runtime.query<ProjectTasksFromNoteStatus>(statusQuery, {}, as);
  if (!model || !meter || !status.available) {
    if (!model || !meter || status.reason === 'off') {
      throw new DomainError('AI_OFF', 422, 'Tính năng Vy đề xuất việc chưa được bật');
    }
    if (status.reason === 'forbidden') {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    if (status.reason === 'paused') {
      throw new DomainError('AI_PAUSED', 422, 'Vy đang tạm dừng theo lệnh dừng AI; bạn vẫn tạo việc thủ công bình thường');
    }
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Ngân sách AI của dự án tháng này đã hết; bạn vẫn tạo việc thủ công bình thường');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('AI_BUSY', 429, 'Vy đang xử lý yêu cầu khác; vui lòng thử lại sau ít phút', {
      retryAfterSeconds: ticket.retryAfterSeconds,
    });
  }

  return { as, timeoutMs, model, meter, ticket };
}

type ProposalRunOutcome = {
  state: 'ready' | 'failed';
  runId: string;
  proposals: Awaited<ReturnType<typeof proposeTasksFromNote>>['proposals'];
  dropped: number;
  errorCode: string | null;
};

async function executeAndStoreProposalRun(params: {
  runtime: Runtime;
  as: { actor: UserActor; orgId: string };
  runId: string;
  timeoutMs: number;
  meter: AiMeter;
  logPrefix: string;
  auditMeta: Record<string, unknown>;
  sourceRevision: number;
  runModel: () => Promise<Awaited<ReturnType<typeof proposeTasksFromNote>>>;
  verifyBeforeReturn?: () => Promise<void>;
}): Promise<ProposalRunOutcome> {
  const fail = async (errorCode: string): Promise<ProposalRunOutcome> => {
    try {
      await params.runtime.execute(
        'kernel.member_vy.result.store',
        { runId: params.runId, outcome: { status: 'failed', errorCode } },
        params.as,
      );
    } catch (storeError: unknown) {
      console.error(`${params.logPrefix} failed result not stored: ${tasksFromNoteCodeOf(storeError)}`);
    }
    console.error(`${params.logPrefix} run failed: ${errorCode}`);
    return { state: 'failed', runId: params.runId, proposals: [], dropped: 0, errorCode };
  };

  let result: Awaited<ReturnType<typeof proposeTasksFromNote>>;
  try {
    result = await withDeadline(
      withAiScope({ orgId: params.as.orgId, memberRunId: params.runId, meter: params.meter }, params.runModel),
      params.timeoutMs,
    );
    // Re-verify caller access and source liveness before storing/returning any proposal in case the source was deleted or revoked mid-run.
    if (params.verifyBeforeReturn) {
      await params.verifyBeforeReturn();
    }
  } catch (error: unknown) {
    return await fail(tasksFromNoteCodeOf(error));
  }

  // Store counts and identifiers only (never source text or proposed titles) in member_vy_result.
  const body = JSON.stringify({
    v: 1,
    ...params.auditMeta,
    proposals: result.proposals.length,
    dropped: result.dropped,
  });
  let stored: { stored: boolean; status: 'ready' | 'failed' };
  try {
    stored = await params.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
      'kernel.member_vy.result.store',
      { runId: params.runId, outcome: { status: 'ready', body, sourceRevision: params.sourceRevision } },
      params.as,
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') {
      return { state: 'failed', runId: params.runId, proposals: [], dropped: 0, errorCode: 'AI_STOPPED' };
    }
    return await fail(tasksFromNoteCodeOf(error));
  }

  if (stored.status === 'failed') {
    console.error(`${params.logPrefix} run failed: AI_STOPPED`);
    return { state: 'failed', runId: params.runId, proposals: [], dropped: 0, errorCode: 'AI_STOPPED' };
  }

  return { state: 'ready', runId: params.runId, proposals: result.proposals, dropped: result.dropped, errorCode: null };
}

function runtimeQueryFn(runtime: Runtime, as: { actor: UserActor; orgId: string }): SourceQueryFn {
  return async <T>(name: string, input: Record<string, unknown>) => {
    // Check deployment-level module registration (LUDY_MODULES) before Runtime.query to avoid QUERY_NOT_FOUND.
    if (name.startsWith('notes.') && !runtime.installed('notes')) return { status: 'not_installed' as const };
    if (name.startsWith('meetings.') && !runtime.installed('meetings')) return { status: 'not_installed' as const };
    try {
      return { status: 'ok' as const, value: await runtime.query<T>(name, input, as) };
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MODULE_OFF') {
        return { status: 'not_installed' as const };
      }
      throw error;
    }
  };
}

function seatOptionsOf(seats: readonly ProjectSeat[]) {
  return seats.map((s) => ({
    positionId: s.id,
    positionTitle: s.title,
    holderName: s.holder?.type === 'user' ? (s.holder.displayName ?? s.holder.email) : null,
  }));
}

const SOURCE_KIND_MAP: Record<ProjectTaskSourceType, TaskSourceKind> = {
  'notes.note': 'note',
  'meetings.meeting': 'meeting',
  'kernel.conversation': 'conversation',
};

// Member-scoped Vy task proposal from a readable note into a writable project (#2598, ADR-0048, ADR-0049):
// checks status (vy.use, kill switches, budget), starts a run via projects.tasks_from_note.start, calls model once
// outside any transaction with nonce-tagged subject and allowed project-member seats only, stores sealed result in
// member_vy_result (private_read = true), and returns sanitized proposals to the asking member only.
export async function runProjectsTasksFromNote(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: ProjectTasksFromNoteInput,
): Promise<ProjectTasksFromNoteResult> {
  const { as, timeoutMs, model, meter, ticket } = await assertProposalReady(
    deps,
    orgId,
    actor,
    'projects.tasks_from_note.status',
  );

  try {
    // Pre-read project seats and readable note before starting a run so missing/in-trash/oversized inputs fail cleanly
    // without stranding a 'running' ai_run or member_vy_result row.
    const seatInfo = await deps.runtime.query<{ projectId: string; projectName: string; seats: ProjectSeat[] }>(
      'projects.tasks_from_note.seats',
      { projectId: input.projectId },
      as,
    );
    const note = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
    if (note.deletedAt !== null) {
      throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
    }
    if (`${note.title}\n${note.body}`.trim().length === 0) {
      throw new DomainError('NOTE_EMPTY', 422, 'Ghi chú chưa có nội dung để đề xuất việc');
    }
    const sourceBytes = Buffer.byteLength(note.title, 'utf8') + Buffer.byteLength(note.body, 'utf8');
    if (sourceBytes > TASKS_FROM_NOTE_LIMITS.sourceBytes) {
      return {
        state: 'failed',
        runId: null,
        projectId: input.projectId,
        projectName: seatInfo.projectName,
        seats: seatInfo.seats,
        proposals: [],
        dropped: 0,
        errorCode: 'NOTE_TOO_LONG',
        noteCanLink: note.mine && note.deletedAt === null,
      };
    }

    let started: { runId: string; noteRevision: number; noteCanLink: boolean };
    try {
      started = await deps.runtime.execute<{ runId: string; noteRevision: number; noteCanLink: boolean }>(
        'projects.tasks_from_note.start',
        { noteId: input.noteId, projectId: input.projectId },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'AI_BUSY' : error.code;
        console.error(`[projects-tasks-from-note] run not started: ${errorCode}`);
        return {
          state: 'failed',
          runId: null,
          projectId: input.projectId,
          projectName: seatInfo.projectName,
          seats: seatInfo.seats,
          proposals: [],
          dropped: 0,
          errorCode,
          noteCanLink: note.mine && note.deletedAt === null,
        };
      }
      throw error;
    }

    const today = input.today ?? zonedDate(input.timeZone ?? DEFAULT_TIME_ZONE, Date.now());
    const language = input.language ?? 'vi';
    const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };

    const outcome = await executeAndStoreProposalRun({
      runtime: deps.runtime,
      as,
      runId: started.runId,
      timeoutMs,
      meter,
      logPrefix: '[projects-tasks-from-note]',
      auditMeta: { projectId: input.projectId },
      sourceRevision: note.revision,
      runModel: () =>
        proposeTasksFromNote(
          {
            projectName: seatInfo.projectName,
            noteTitle: note.title,
            noteBody: note.body,
            today,
            language,
            seats: seatOptionsOf(seatInfo.seats),
          },
          bindPorts({ orgId, memberUserId: actor.userId }, ports),
        ),
      verifyBeforeReturn: async () => {
        await deps.runtime.query('projects.tasks_from_note.seats', { projectId: input.projectId }, as);
        const currentNote = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
        if (currentNote.deletedAt !== null) {
          throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
        }
      },
    });

    return {
      ...outcome,
      projectId: input.projectId,
      projectName: seatInfo.projectName,
      seats: seatInfo.seats,
      noteCanLink: started.noteCanLink,
    };
  } finally {
    ticket.release();
  }
}

function kickoffFromNoteCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PROPOSAL_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' ? 'PROPOSAL_FAILED' : code;
}

function clipUtf8Bytes(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
  let end = Math.min(raw.length, maxBytes);
  while (end > 0 && Buffer.byteLength(raw.slice(0, end), 'utf8') > maxBytes) {
    const excess = Buffer.byteLength(raw.slice(0, end), 'utf8') - maxBytes;
    end = Math.max(0, end - Math.max(1, Math.ceil(excess / 3)));
  }
  if (end > 0 && raw.charCodeAt(end - 1) >= 0xd800 && raw.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

// Member-scoped Vy project kickoff proposal from one caller-readable note (#9089, Refs #9087, ADR-0049):
// checks status (vy.use, kill switches, budget), gracefully returns a deterministic outline parse when AI is
// off/paused/budget-exhausted/unavailable, and when AI succeeds stores counts-only metadata in member_vy_result.
export async function runProjectsKickoffFromNote(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: ProjectKickoffProposeInput,
): Promise<ProjectKickoffProposeResult> {
  const timeoutMs = deps.timeoutMs ?? KICKOFF_FROM_NOTE_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';

  const status = await kickoffFromNoteStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }

  if (!deps.runtime.installed('notes')) {
    throw new DomainError('MODULE_OFF', 404, 'Ứng dụng notes chưa được bật cho công ty này', { module: 'notes' });
  }
  const note = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
  if (note.deletedAt !== null) {
    throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
  }

  const reverifySource = async (runIdForFailure?: string): Promise<Note> => {
    try {
      const latest = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
      if (latest.deletedAt !== null) {
        throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
      }
      return latest;
    } catch (error: unknown) {
      if (runIdForFailure) {
        const errorCode = kickoffFromNoteCodeOf(error);
        try {
          await deps.runtime.execute(
            'kernel.member_vy.result.store',
            { runId: runIdForFailure, outcome: { status: 'failed', errorCode } },
            as,
          );
        } catch (storeError: unknown) {
          console.error(`[projects-kickoff-from-note] failed result not stored: ${kickoffFromNoteCodeOf(storeError)}`);
        }
      }
      throw error;
    }
  };

  const deterministicFallback = async (
    fallbackReason: string,
    preverifiedSource?: Note,
    sanitizeFallback = false,
  ): Promise<ProjectKickoffProposeResult> => {
    const liveNote = preverifiedSource ?? (await reverifySource());
    const boundedBody = clipUtf8Bytes(liveNote.body, KICKOFF_FROM_NOTE_LIMITS.sourceBytes);
    const rawDraft = parseNoteToProjectKickoffDeterministic(liveNote.title, boundedBody, { language });
    return {
      source: 'deterministic',
      fallbackReason,
      proposal: sanitizeFallback
        ? sanitizeKickoffDraftForFallback(rawDraft, liveNote.title, boundedBody, language)
        : rawDraft,
    };
  };

  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    return deterministicFallback(status.reason ?? 'off', note);
  }

  if (`${note.title}\n${note.body}`.trim().length === 0) {
    return deterministicFallback('empty', note);
  }
  const sourceBytes = Buffer.byteLength(note.title, 'utf8') + Buffer.byteLength(note.body, 'utf8');
  if (sourceBytes > KICKOFF_FROM_NOTE_LIMITS.sourceBytes) {
    return deterministicFallback('note_too_long', note);
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy', note);
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'projects.kickoff_from_note', subjectType: 'notes.note', subjectId: input.noteId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return await deterministicFallback(error.code === 'VY_RUN_BUSY' ? 'busy' : 'budget', note);
      }
      throw error;
    }

    const ports = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
    let result: Awaited<ReturnType<typeof proposeKickoffFromNote>>;
    try {
      result = await withDeadline(
        (signal) =>
          withAiScope({ orgId, memberRunId: runId, meter }, () =>
            proposeKickoffFromNote({ noteTitle: note.title, noteBody: note.body, language }, ports, { signal }),
          ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = kickoffFromNoteCodeOf(error);
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[projects-kickoff-from-note] failed result not stored: ${kickoffFromNoteCodeOf(storeError)}`);
      }
      console.error(`[projects-kickoff-from-note] run failed: ${errorCode}`);
      if (error instanceof AiBudgetExhaustedError || errorCode === 'AI_BUDGET_EXHAUSTED') {
        return await deterministicFallback('budget');
      }
      const isUnsafe = error instanceof KickoffFromNoteError && error.code === 'PROPOSAL_UNSAFE';
      return await deterministicFallback('unavailable', undefined, isUnsafe);
    }

    const latestSource = await reverifySource(runId);
    const sourceChanged =
      latestSource.revision !== note.revision ||
      latestSource.visibility !== note.visibility ||
      latestSource.title !== note.title ||
      latestSource.body !== note.body;

    if (sourceChanged) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'NOTE_REVISION_CONFLICT' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[projects-kickoff-from-note] stale result not stored: ${kickoffFromNoteCodeOf(storeError)}`);
      }
      return await deterministicFallback('stale', latestSource);
    }

    if (result.usedFallback) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'PROPOSAL_UNPARSABLE' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[projects-kickoff-from-note] malformed result not stored: ${kickoffFromNoteCodeOf(storeError)}`);
      }
      return {
        source: 'deterministic',
        fallbackReason: result.fallbackReason ?? 'malformed',
        proposal: result.proposal,
      };
    }

    // Store counts ONLY in member_vy_result (ADR-0049: zero note titles, zero body text, zero task titles).
    const body = JSON.stringify({
      v: 1,
      kind: 'kickoff_from_note',
      milestones: result.proposal.milestones.length,
      tasks: result.proposal.tasks.length,
      droppedMilestones: result.droppedMilestones,
      droppedTasks: result.droppedTasks,
    });

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body, sourceRevision: latestSource.revision } },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') {
        return await deterministicFallback('paused', latestSource);
      }
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: kickoffFromNoteCodeOf(error) } },
          as,
        );
      } catch {
        // Ignore cleanup store failure.
      }
      return await deterministicFallback('unavailable', latestSource);
    }

    if (stored.status === 'failed') {
      return await deterministicFallback('paused', latestSource);
    }

    return {
      source: 'ai',
      fallbackReason: null,
      proposal: result.proposal,
    };
  } finally {
    ticket.release();
  }
}

// Member-scoped Vy task proposal from a readable note, meeting, or conversation (#2608, ADR-0048, ADR-0049).
export async function runProjectsTasksFromSource(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: ProjectTasksFromSourceInput,
): Promise<ProjectTasksFromSourceResult> {
  const { as, timeoutMs, model, meter, ticket } = await assertProposalReady(
    deps,
    orgId,
    actor,
    'projects.tasks_from_source.status',
  );

  try {
    const seatInfo = await deps.runtime.query<{ projectId: string; projectName: string; seats: ProjectSeat[] }>(
      'projects.tasks_from_source.seats',
      { projectId: input.projectId },
      as,
    );
    const source = await readTasksFromSourceData(runtimeQueryFn(deps.runtime, as), {
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      includeContent: true,
    });

    const sourceBytes = Buffer.byteLength(source.sourceTitle, 'utf8') + Buffer.byteLength(source.sourceBody, 'utf8');
    if (sourceBytes > TASKS_FROM_NOTE_LIMITS.sourceBytes) {
      return {
        state: 'failed',
        runId: null,
        projectId: input.projectId,
        projectName: seatInfo.projectName,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceTitle: source.sourceTitle,
        seats: seatInfo.seats,
        proposals: [],
        dropped: 0,
        errorCode: 'SOURCE_TOO_LONG',
        sourceCanLink: source.sourceCanLink,
      };
    }

    let started: { runId: string; sourceRevision: number; sourceCanLink: boolean };
    try {
      started = await deps.runtime.execute<{ runId: string; sourceRevision: number; sourceCanLink: boolean }>(
        'projects.tasks_from_source.start',
        { projectId: input.projectId, sourceType: input.sourceType, sourceId: input.sourceId },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'AI_BUSY' : error.code;
        console.error(`[projects-tasks-from-source] run not started: ${errorCode}`);
        return {
          state: 'failed',
          runId: null,
          projectId: input.projectId,
          projectName: seatInfo.projectName,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceTitle: source.sourceTitle,
          seats: seatInfo.seats,
          proposals: [],
          dropped: 0,
          errorCode,
          sourceCanLink: source.sourceCanLink,
        };
      }
      throw error;
    }

    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const anchorMs = source.anchorAt ? Date.parse(source.anchorAt) : Number.NaN;
    const today = input.today ?? zonedDate(timeZone, Number.isNaN(anchorMs) ? Date.now() : anchorMs);
    const segments = source.segments.map((seg) => {
      if (input.today !== undefined) {
        return { text: seg.text, today: input.today };
      }
      const segMs = seg.anchorAt ? Date.parse(seg.anchorAt) : Number.NaN;
      return {
        text: seg.text,
        today: Number.isNaN(segMs) ? today : zonedDate(timeZone, segMs),
      };
    });
    const language = input.language ?? 'vi';
    const ports: Ports = { model, memory: nothingToRemember, knowledge: noKnowledge };

    const outcome = await executeAndStoreProposalRun({
      runtime: deps.runtime,
      as,
      runId: started.runId,
      timeoutMs,
      meter,
      logPrefix: '[projects-tasks-from-source]',
      auditMeta: { projectId: input.projectId, sourceType: input.sourceType, sourceId: input.sourceId },
      sourceRevision: started.sourceRevision,
      runModel: () =>
        proposeTasksFromSource(
          {
            sourceKind: SOURCE_KIND_MAP[input.sourceType],
            projectName: seatInfo.projectName,
            sourceTitle: source.sourceTitle,
            sourceBody: source.sourceBody,
            today,
            segments,
            language,
            seats: seatOptionsOf(seatInfo.seats),
          },
          bindPorts({ orgId, memberUserId: actor.userId }, ports),
        ),
      verifyBeforeReturn: async () => {
        await deps.runtime.query('projects.tasks_from_source.seats', { projectId: input.projectId }, as);
        await readTasksFromSourceData(runtimeQueryFn(deps.runtime, as), {
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          includeContent: false,
        });
      },
    });

    return {
      ...outcome,
      projectId: input.projectId,
      projectName: seatInfo.projectName,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceTitle: source.sourceTitle,
      seats: seatInfo.seats,
      sourceCanLink: started.sourceCanLink,
    };
  } finally {
    ticket.release();
  }
}

const zStoredNoteSummary = z.object({
  summary: z.string(),
  bullets: z.array(z.string()),
  dropped: z.number().int(),
});

const zStoredTodoSuggest = z.object({
  suggestions: z.array(zNoteTodoSuggestion),
  dropped: z.number().int(),
});

function notesAiCodeOf(error: unknown): string {
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'NOTE_AI_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' ? 'NOTE_AI_FAILED' : code;
}

export async function notesVyStatusOf(
  deps: Pick<MeetingSummaryDeps, 'runtime' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
): Promise<NoteVyStatus> {
  const status = await deps.runtime.query<NoteVyStatus>('notes.vy.status', {}, { actor, orgId });
  if (status.available && (!deps.model || !deps.meter(actor))) {
    return { available: false, reason: 'off', resetOn: null };
  }
  return status;
}

async function preflightNotesVyGate(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
): Promise<{
  as: { actor: UserActor; orgId: string };
  model: ModelPort;
  meter: AiMeter;
  release: () => void;
}> {
  const as = { actor, orgId };
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await notesVyStatusOf(deps, orgId, actor);
  if (!model || !meter || !status.available) {
    if (!model || !meter || status.reason === 'off') {
      throw new DomainError('AI_OFF', 422, 'Tính năng Vy hỗ trợ ghi chú chưa được bật');
    }
    if (status.reason === 'forbidden') {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    if (status.reason === 'paused') {
      throw new DomainError('AI_PAUSED', 422, 'Vy đang tạm dừng theo lệnh dừng AI; ghi chú và việc vẫn dùng bình thường');
    }
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Ngân sách AI của Ghi chú tháng này đã hết');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('AI_BUSY', 429, 'Vy đang xử lý yêu cầu khác; vui lòng thử lại sau ít phút', {
      retryAfterSeconds: ticket.retryAfterSeconds,
    });
  }

  return { as, model, meter, release: ticket.release };
}

async function preflightNotesVy(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  noteId: string,
): Promise<{
  as: { actor: UserActor; orgId: string };
  model: ModelPort;
  meter: AiMeter;
  note: Note;
  release: () => void;
}> {
  const gate = await preflightNotesVyGate(deps, orgId, actor);
  try {
    const note = await deps.runtime.query<Note>('notes.note.get', { noteId }, gate.as);
    if (note.deletedAt !== null) {
      throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
    }
    const text = `${note.title}\n${note.body}`;
    if (text.trim().length === 0) {
      throw new DomainError('NOTE_EMPTY', 422, 'Ghi chú chưa có nội dung để Vy đọc');
    }
    if (text.length > NOTE_AI_LIMITS.maxNoteChars) {
      throw new DomainError('NOTE_TOO_LONG', 422, 'Ghi chú quá dài cho một lượt chạy của Vy');
    }
    return { ...gate, note };
  } catch (error) {
    gate.release();
    throw error;
  }
}

async function verifyNoteReadableForRun(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
  logPrefix: string,
  runId: string,
  noteId: string,
): Promise<void> {
  try {
    const current = await deps.runtime.query<Note>('notes.note.get', { noteId }, as);
    if (current.deletedAt !== null) {
      throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
    }
  } catch (error: unknown) {
    const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
    try {
      await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
    } catch (storeError: unknown) {
      console.error(`[${logPrefix}] failed result not stored: ${notesAiCodeOf(storeError)}`);
    }
    throw error;
  }
}

async function storeNotesVyReady(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
  logPrefix: string,
  runId: string,
  bodyJson: string,
  sourceRevision: number,
): Promise<string | null> {
  let stored: { stored: boolean; status: 'ready' | 'failed' };
  try {
    stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
      'kernel.member_vy.result.store',
      { runId, outcome: { status: 'ready', body: bodyJson, sourceRevision } },
      as,
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') {
      return 'AI_STOPPED';
    }
    throw error;
  }
  if (!stored.stored || stored.status === 'failed') {
    console.error(`[${logPrefix}] run failed: AI_STOPPED`);
    return 'AI_STOPPED';
  }
  return null;
}

// Member-scoped Vy daily focus planner & overdue reschedule proposals for My Work (Notes v2 T4b, #3563, ADR-0049):
// reads only caller's own open to-dos via notes.vy.plan_inputs, runs pure model outside transaction, stores counts
// only in member_vy_result, re-verifies items before returning, and never mutates personal to-do rows during generation.
export async function runNotesTodoPlan(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: TodoPlanInput,
): Promise<TodoPlanResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const ctx = await preflightNotesVyGate(deps, orgId, actor);
  try {
    const planQuery = input.timeZone ? { timeZone: input.timeZone } : {};
    const initial = await deps.runtime.query<{ today: string; todos: TodoPlanInputItem[]; freeWindows?: TodoPlanFreeWindow[] }>('notes.vy.plan_inputs', planQuery, ctx.as);
    const failed = (runId: string | null, errorCode: string): TodoPlanResult => ({
      state: 'failed',
      runId,
      today: initial.today,
      focus: [],
      reschedules: [],
      freeWindows: initial.freeWindows ?? [],
      dropped: 0,
      errorCode,
    });
    if (initial.todos.length === 0) {
      return {
        state: 'ready',
        runId: null,
        today: initial.today,
        focus: [],
        reschedules: [],
        freeWindows: initial.freeWindows ?? [],
        dropped: 0,
        errorCode: null,
      };
    }

    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.todo_plan', subjectType: 'member', subjectId: actor.userId },
        ctx.as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'AI_BUSY' : error.code;
        console.error(`[notes-todo-plan] run not started: ${errorCode}`);
        return failed(null, errorCode);
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model: ctx.model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let plan: Awaited<ReturnType<typeof planTodosForToday>>;
    try {
      plan = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter: ctx.meter }, () =>
          planTodosForToday(
            { todos: initial.todos, today: initial.today, language: input.language ?? 'vi', freeWindows: initial.freeWindows ?? [] },
            ports,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-todo-plan] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-todo-plan] run failed: ${errorCode}`);
      return failed(runId, errorCode);
    }

    // Re-verify caller's open to-dos, revisions, and free windows before returning (guards TOCTOU deletes/completions/events mid-run).
    let latest: { today: string; todos: TodoPlanInputItem[]; freeWindows?: TodoPlanFreeWindow[] };
    try {
      latest = await deps.runtime.query<{ today: string; todos: TodoPlanInputItem[]; freeWindows?: TodoPlanFreeWindow[] }>('notes.vy.plan_inputs', planQuery, ctx.as);
    } catch (error: unknown) {
      const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-todo-plan] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      throw error;
    }
    const latestById = new Map(latest.todos.map((t) => [t.id, t]));
    const latestWindows = latest.freeWindows ?? [];
    const acceptedLiveSlots: Array<readonly [number, number]> = [];
    let extraDropped = 0;

    const focus: TodoPlanFocusItem[] = [];
    for (const item of plan.focus) {
      const live = latestById.get(item.todoId);
      if (!live) {
        extraDropped += 1;
        continue;
      }
      let slotValid = false;
      if (item.proposedTime !== undefined && item.proposedDurationMinutes !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(item.proposedTime)) {
          extraDropped += 1;
        } else {
          const [hh, mm] = item.proposedTime.split(':').map(Number);
          const startMin = (hh ?? 0) * 60 + (mm ?? 0);
          const endMin = startMin + item.proposedDurationMinutes;
          const fits = latestWindows.some((w) => w.startMinute <= startMin && endMin <= w.endMinute);
          const overlaps = acceptedLiveSlots.some(([s, e]) => s < endMin && startMin < e);
          if (fits && !overlaps) {
            acceptedLiveSlots.push([startMin, endMin]);
            slotValid = true;
          } else {
            extraDropped += 1;
          }
        }
      }
      focus.push({
        todoId: live.id,
        title: live.title,
        priority: live.priority,
        dueOn: live.dueOn,
        dueTime: live.dueTime,
        durationMinutes: live.durationMinutes ?? null,
        overdue: live.overdue,
        reason: item.reason,
        revision: live.revision,
        ...(slotValid ? { proposedTime: item.proposedTime!, proposedDurationMinutes: item.proposedDurationMinutes! } : {}),
      });
    }

    const reschedules: TodoPlanRescheduleItem[] = [];
    for (const item of plan.reschedules) {
      const live = latestById.get(item.todoId);
      if (!live || (!live.overdue && live.group !== 'overdue' && (live.dueOn === null || live.dueOn >= latest.today)) || item.dueOn < latest.today || item.dueOn === live.dueOn) {
        extraDropped += 1;
        continue;
      }
      reschedules.push({
        todoId: live.id,
        title: live.title,
        currentDueOn: live.dueOn,
        dueOn: item.dueOn,
        reason: item.reason,
        revision: live.revision,
      });
    }

    const totalDropped = plan.dropped + extraDropped;
    // Store counts only in member_vy_result (never plaintext titles or details).
    const bodyJson = JSON.stringify({
      v: 1,
      inputTodos: initial.todos.length,
      focus: focus.length,
      reschedules: reschedules.length,
      dropped: totalDropped,
    });
    const stoppedCode = await storeNotesVyReady(deps, ctx.as, 'notes-todo-plan', runId, bodyJson, 1);
    if (stoppedCode !== null) return failed(runId, stoppedCode);

    return {
      state: 'ready',
      runId,
      today: latest.today,
      focus,
      reschedules,
      freeWindows: latestWindows,
      dropped: totalDropped,
      errorCode: null,
    };
  } finally {
    ctx.release();
  }
}

// Member-scoped Vy inbox organizer proposing notebooks & #tags for unfiled notes (Notes v2 E5b, #3563, ADR-0049):
// reads only caller-editable unfiled notes & readable notebooks, checks org-note/private-notebook constraint,
// stores counts only in member_vy_result, re-verifies items before returning, and never mutates notes during generation.
export async function runNotesOrganize(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteOrganizeInput,
): Promise<NoteOrganizeResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const ctx = await preflightNotesVyGate(deps, orgId, actor);
  try {
    const initial = await deps.runtime.query<{
      notes: NoteOrganizeInputNote[];
      notebooks: NoteOrganizeInputNotebook[];
    }>('notes.vy.organize_inputs', {}, ctx.as);
    const failed = (runId: string | null, errorCode: string): NoteOrganizeResult => ({
      state: 'failed',
      runId,
      suggestions: [],
      dropped: 0,
      errorCode,
    });
    if (initial.notes.length === 0) {
      return { state: 'ready', runId: null, suggestions: [], dropped: 0, errorCode: null };
    }

    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'member', subjectId: actor.userId },
        ctx.as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'AI_BUSY' : error.code;
        console.error(`[notes-organize] run not started: ${errorCode}`);
        return failed(null, errorCode);
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model: ctx.model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let organized: Awaited<ReturnType<typeof organizeUnfiledNotes>>;
    try {
      organized = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter: ctx.meter }, () =>
          organizeUnfiledNotes(
            { notes: initial.notes, notebooks: initial.notebooks, language: input.language ?? 'vi' },
            ports,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-organize] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-organize] run failed: ${errorCode}`);
      return failed(runId, errorCode);
    }

    let latest: { notes: NoteOrganizeInputNote[]; notebooks: NoteOrganizeInputNotebook[] };
    try {
      latest = await deps.runtime.query<{
        notes: NoteOrganizeInputNote[];
        notebooks: NoteOrganizeInputNotebook[];
      }>('notes.vy.organize_inputs', {}, ctx.as);
    } catch (error: unknown) {
      const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-organize] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      throw error;
    }

    const noteById = new Map(latest.notes.map((n) => [n.id, n]));
    const notebookById = new Map(latest.notebooks.map((b) => [b.id, b]));
    let extraDropped = 0;

    const suggestions: NoteOrganizeSuggestion[] = [];
    for (const item of organized.suggestions) {
      const liveNote = noteById.get(item.noteId);
      if (!liveNote) {
        extraDropped += 1;
        continue;
      }
      const liveNb = item.notebookId ? notebookById.get(item.notebookId) : undefined;
      const validNotebook =
        liveNb && !(liveNote.visibility === 'org' && liveNb.visibility !== 'org') ? liveNb : null;
      if (item.notebookId && !validNotebook) extraDropped += 1;

      const existingSet = new Set(liveNote.tags.map((t) => t.trim().toLowerCase()));
      const tags = liveNote.canEditTags
        ? item.tags.filter((tag) => !existingSet.has(tag.trim().toLowerCase())).slice(0, Math.max(0, 20 - existingSet.size))
        : [];
      if (item.tags.length > tags.length) extraDropped += item.tags.length - tags.length;

      if (!validNotebook && tags.length === 0) {
        extraDropped += 1;
        continue;
      }

      suggestions.push({
        noteId: liveNote.id,
        title: liveNote.title,
        visibility: liveNote.visibility,
        revision: liveNote.revision,
        existingTags: [...liveNote.tags],
        notebookId: validNotebook?.id ?? null,
        notebookName: validNotebook?.name ?? null,
        tags,
        reason: item.reason,
        canEditTags: liveNote.canEditTags,
      });
    }

    const totalDropped = organized.dropped + extraDropped;
    // Store counts only in member_vy_result (never note titles, bodies, or tags).
    const bodyJson = JSON.stringify({
      v: 1,
      inputNotes: initial.notes.length,
      suggestions: suggestions.length,
      dropped: totalDropped,
    });
    const stoppedCode = await storeNotesVyReady(deps, ctx.as, 'notes-organize', runId, bodyJson, 1);
    if (stoppedCode !== null) return failed(runId, stoppedCode);

    return {
      state: 'ready',
      runId,
      suggestions,
      dropped: totalDropped,
      errorCode: null,
    };
  } finally {
    ctx.release();
  }
}

// Member-scoped Vy inline selection transform for Notes (Wave 16A Slice 2, #7873, ADR-0049):
// verifies note readability and non-trashed status, enforces vy.use, reuses notes.organize metering with
// subjectType='notes.note' (never clobbering notes.summary), persists counts-only JSON in member_vy_result,
// and falls back cleanly to deterministic output when AI is off, over budget, or fails validation.
export async function runNotesTransformSelection(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteSelectionTransformInput,
): Promise<NoteSelectionTransformResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';

  const note = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
  if (note.deletedAt !== null) {
    throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
  }

  const fallback = (ai: 'off' | 'budget' | 'unavailable'): NoteSelectionTransformResult => {
    const det = deterministicNoteSelectionTransform(input.selection, input.mode, language);
    return {
      ai,
      mode: input.mode,
      outputText: det.outputText,
      actionItems: det.actionItems,
      tainted: false,
    };
  };

  const status = await notesVyStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return fallback('budget');
    return fallback('off');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return fallback('budget');
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'notes.note', subjectId: input.noteId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return fallback('budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof runNoteSelectionTransform>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          runNoteSelectionTransform(
            { selection: input.selection, mode: input.mode, language },
            ports,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-selection-vy] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-selection-vy] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return fallback('budget');
      }
      return fallback('unavailable');
    }

    await verifyNoteReadableForRun(deps, as, 'notes-selection-vy', runId, input.noteId);

    // Store counts only in member_vy_result (ADR-0049: zero private selection or output text persisted).
    const countsJson = JSON.stringify(result.counts);
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-selection-vy', runId, countsJson, note.revision);
    if (stoppedCode !== null) {
      return fallback('off');
    }

    return {
      ai: 'used',
      mode: input.mode,
      outputText: result.parsed.outputText,
      actionItems: result.parsed.actionItems,
      tainted: true,
    };
  } finally {
    ticket.release();
  }
}

// Member-scoped @Vy Knowledge Base Q&A for Notes (Wave 17A Slice 3, #8345, ADR-0037, ADR-0049 stage A):
// queries ONLY caller-readable private + shared org notes via notes.vy.knowledge_search under caller RLS,
// enforces vy.use, runs pure model outside any DB transaction, strictly validates every returned citation
// against the caller-retrieved note set, stores counts-only JSON in member_vy_result (zero question text
// or note content), and always falls back to deterministic keyword-snippet answers when AI is off or over budget.
export async function runNotesKnowledgeQa(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteKnowledgeQaInput,
): Promise<NoteKnowledgeQaResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';
  const limit = input.limit ?? NOTE_KNOWLEDGE_QA_LIMIT_DEFAULT;

  const status = await notesVyStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }

  const searchInput = {
    question: input.question,
    limit,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.notebookId !== undefined ? { notebookId: input.notebookId } : {}),
    ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
  };

  const sources = await deps.runtime.query<NoteKnowledgeCitation[]>(
    'notes.vy.knowledge_search',
    searchInput,
    as,
  );

  const fallback = (
    ai: 'off' | 'budget' | 'unavailable',
    currentSources: readonly NoteKnowledgeCitation[] = sources,
  ): NoteKnowledgeQaResult => {
    const det = deterministicKnowledgeQaAnswer(input.question, currentSources, language);
    return {
      ai,
      answer: det.answer,
      citations: det.citations,
      matchedCount: currentSources.length,
      tainted: det.citations.some((c) => c.tainted === true),
    };
  };

  // Re-run caller-scoped knowledge_search before emitting deterministic excerpts after any async work
  // (model call, run.start, or result.store) so a note unshared, archived, or trashed mid-flight never leaks (#8459, #9589).
  const recheckedFallback = async (
    ai: 'off' | 'budget' | 'unavailable',
  ): Promise<NoteKnowledgeQaResult> => {
    let freshSources: NoteKnowledgeCitation[] = [];
    try {
      freshSources = await deps.runtime.query<NoteKnowledgeCitation[]>(
        'notes.vy.knowledge_search',
        searchInput,
        as,
      );
    } catch (recheckError: unknown) {
      console.error(`[notes-knowledge-qa] fallback source recheck failed: ${notesAiCodeOf(recheckError)}`);
      freshSources = [];
    }
    return fallback(ai, freshSources);
  };

  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return fallback('budget');
    return fallback('off');
  }

  if (sources.length === 0) {
    const det = deterministicKnowledgeQaAnswer(input.question, [], language);
    return {
      ai: 'no_matches',
      answer: det.answer,
      citations: [],
      matchedCount: 0,
      tainted: false,
    };
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return fallback('budget');
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'member', subjectId: actor.userId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return await recheckedFallback('budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof runNoteKnowledgeQa>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          runNoteKnowledgeQa({ question: input.question, sources, language }, ports),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-knowledge-qa] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-knowledge-qa] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return await recheckedFallback('budget');
      }
      return await recheckedFallback('unavailable');
    }

    // Re-verify caller readability and SOP governance state under RLS after model generation
    // (guards TOCTOU privacy/trash/archive/SOP-status/edit changes mid-run; #8459, #8538, #9589).
    let latestSources: NoteKnowledgeCitation[];
    try {
      latestSources = await deps.runtime.query<NoteKnowledgeCitation[]>(
        'notes.vy.knowledge_search',
        searchInput,
        as,
      );
    } catch (error: unknown) {
      const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-knowledge-qa] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      throw error;
    }

    // Fail closed if any source fed to the model was revoked, unshared, trashed, archived,
    // had its SOP governance state changed, or was modified in place (including PDPL redaction) mid-run (#8459, #9589).
    const latestById = new Map(latestSources.map((s) => [s.noteId, s]));
    const sourceChanged = (prev: NoteKnowledgeCitation, next: NoteKnowledgeCitation | undefined): boolean =>
      !next ||
      next.revision !== prev.revision ||
      next.title !== prev.title ||
      next.excerpt !== prev.excerpt ||
      next.visibility !== prev.visibility ||
      (next.notebookName ?? null) !== (prev.notebookName ?? null) ||
      Boolean(next.tainted) !== Boolean(prev.tainted) ||
      (next.docKind ?? 'note') !== (prev.docKind ?? 'note') ||
      (next.sopStatus ?? null) !== (prev.sopStatus ?? null) ||
      (next.verifiedAt ?? null) !== (prev.verifiedAt ?? null) ||
      (next.archivedAt ?? null) !== (prev.archivedAt ?? null) ||
      (next.reviewDueOn ?? null) !== (prev.reviewDueOn ?? null) ||
      Boolean(next.reviewOverdue) !== Boolean(prev.reviewOverdue);
    const anySourceInvalidated = sources.some((s) => sourceChanged(s, latestById.get(s.noteId)));

    // Strict deterministic allowlist: map cited noteIds ONLY against unchanged caller-retrieved notes still readable now.
    const initialById = new Map(sources.map((s) => [s.noteId, s]));
    const liveById = new Map<string, NoteKnowledgeCitation>();
    for (const latest of latestSources) {
      const prev = initialById.get(latest.noteId);
      if (prev && !sourceChanged(prev, latest)) {
        liveById.set(latest.noteId, latest);
      }
    }
    const validatedCitations: NoteKnowledgeCitation[] = [];
    for (const citedId of result.parsed.citedNoteIds) {
      const matched = liveById.get(citedId);
      if (matched) validatedCitations.push(matched);
    }

    // Store counts only in member_vy_result (ADR-0049: zero question text, zero note titles or excerpts).
    const countsJson = JSON.stringify({
      ...result.counts,
      citationCount: anySourceInvalidated ? 0 : validatedCitations.length,
      droppedCitations:
        result.counts.droppedCitations +
        (anySourceInvalidated
          ? result.parsed.citedNoteIds.length
          : result.parsed.citedNoteIds.length - validatedCitations.length),
    });
    // Note: 3rd argument is `logPrefix` only; `kernel.member_vy.result.store` keys by `runId` (feature 'notes.organize').
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-knowledge-qa', runId, countsJson, 1);
    if (stoppedCode !== null) {
      return await recheckedFallback('off');
    }
    if (anySourceInvalidated) {
      return fallback('unavailable', latestSources);
    }

    return {
      ai: 'used',
      answer: result.parsed.answer,
      citations: validatedCitations,
      matchedCount: latestSources.length,
      tainted: true,
    };
  } finally {
    ticket.release();
  }
}

async function loadCallerReadableSopCandidates(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
  sourceNote: Note,
): Promise<NoteSopCandidateNote[]> {
  // ADR-0037: when standardizing an org-visible note/SOP, never feed private notes into candidates so
  // private note titles cannot leak into shared wikilinks.
  const orgOnly = sourceNote.visibility === 'org';
  const searchSeed = `${sourceNote.title} ${sourceNote.body.slice(0, 200)}`.replace(/\s+/g, ' ').trim().slice(0, 200);
  const [knowledgeHits, mineNotes, sharedNotes] = await Promise.all([
    searchSeed.length >= 2
      ? deps.runtime
          .query<NoteKnowledgeCitation[]>('notes.vy.knowledge_search', { question: searchSeed, limit: 12 }, as)
          .catch(() => [] as NoteKnowledgeCitation[])
      : Promise.resolve([] as NoteKnowledgeCitation[]),
    orgOnly
      ? Promise.resolve([] as NoteSummary[])
      : deps.runtime.query<NoteSummary[]>('notes.note.list', { view: 'mine', limit: NOTE_SOP_LIMITS.maxCandidates }, as),
    deps.runtime.query<NoteSummary[]>('notes.note.list', { view: 'shared', limit: NOTE_SOP_LIMITS.maxCandidates }, as),
  ]);

  const candidates: NoteSopCandidateNote[] = [];
  const seen = new Set<string>([sourceNote.id]);

  for (const hit of knowledgeHits) {
    if (orgOnly && hit.visibility !== 'org') continue;
    if (seen.has(hit.noteId) || candidates.length >= NOTE_SOP_LIMITS.maxCandidates) continue;
    seen.add(hit.noteId);
    candidates.push({ noteId: hit.noteId, title: hit.title, excerpt: hit.excerpt });
  }

  for (const list of [mineNotes, sharedNotes]) {
    for (const item of list) {
      if (orgOnly && item.visibility !== 'org') continue;
      if (item.deletedAt !== null || seen.has(item.id) || candidates.length >= NOTE_SOP_LIMITS.maxCandidates) continue;
      seen.add(item.id);
      candidates.push({
        noteId: item.id,
        title: item.title,
        excerpt: item.tags.join(' '),
      });
    }
  }

  return candidates;
}

async function reverifySopSuggestedLinks(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
  sourceNoteId: string,
  sourceVisibility: NoteVisibility,
  links: readonly NoteSopSuggestedLink[],
): Promise<{ verifiedLinks: NoteSopSuggestedLink[]; droppedByToctou: number }> {
  const bounded = links.slice(0, NOTE_SOP_LIMITS.maxSuggestedLinks);
  const checks = await Promise.all(
    bounded.map(async (link) => {
      if (link.noteId === sourceNoteId) return null;
      try {
        const live = await deps.runtime.query<Note>('notes.note.get', { noteId: link.noteId }, as);
        if (live.deletedAt !== null || live.id === sourceNoteId) return null;
        if (sourceVisibility === 'org' && live.visibility !== 'org') return null;
        return {
          noteId: live.id,
          title: live.title,
          reason: link.reason,
        };
      } catch {
        return null;
      }
    }),
  );

  const verifiedLinks: NoteSopSuggestedLink[] = [];
  const seen = new Set<string>();
  let droppedByToctou = 0;
  for (const entry of checks) {
    if (!entry || seen.has(entry.noteId)) {
      droppedByToctou += 1;
      continue;
    }
    seen.add(entry.noteId);
    verifiedLinks.push(entry);
  }
  return { verifiedLinks, droppedByToctou };
}

// Member-scoped @Vy SOP Standardizer & Verified Internal Link Suggester (Wave 18A Slice 3, #8534, Epic #8531, ADR-0037, ADR-0049):
// read-only proposal that restructures a readable rough note into SOP Markdown sections + up to 5 verified internal [[Note Title]]
// suggestions, reuses member_vy_run feature 'notes.organize' storing counts only (zero note titles/bodies/PII), never mutates the note,
// and re-verifies both source note and every suggestedLink under caller RLS on EVERY return path.
export async function runNotesStandardizeSop(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteStandardizeSopInput,
): Promise<NoteStandardizeSopResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';

  const status = await notesVyStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }

  const note = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
  if (note.deletedAt !== null) {
    throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
  }

  const candidates = await loadCallerReadableSopCandidates(deps, as, note);

  const reverifySource = async (runIdForFailure?: string): Promise<Note> => {
    try {
      const latest = await deps.runtime.query<Note>('notes.note.get', { noteId: input.noteId }, as);
      if (latest.deletedAt !== null) {
        throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
      }
      return latest;
    } catch (error: unknown) {
      if (runIdForFailure) {
        const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
        try {
          await deps.runtime.execute('kernel.member_vy.result.store', { runId: runIdForFailure, outcome: { status: 'failed', errorCode } }, as);
        } catch (storeError: unknown) {
          console.error(`[notes-sop-standardize] failed result not stored: ${notesAiCodeOf(storeError)}`);
        }
      }
      throw error;
    }
  };

  const deterministicFallback = async (
    ai: 'off' | 'budget' | 'unavailable',
    preverifiedSource?: Note,
  ): Promise<NoteStandardizeSopResult> => {
    const liveSource = preverifiedSource ?? (await reverifySource());
    const fallbackCandidates =
      liveSource.visibility === 'org' && note.visibility !== 'org'
        ? await loadCallerReadableSopCandidates(deps, as, liveSource)
        : candidates;
    const det = standardizeNoteToSopDeterministic({
      sourceNoteId: liveSource.id,
      noteTitle: liveSource.title,
      noteBody: liveSource.body,
      candidates: fallbackCandidates,
      language,
    });
    const { verifiedLinks } = await reverifySopSuggestedLinks(
      deps,
      as,
      liveSource.id,
      liveSource.visibility,
      det.suggestedLinks,
    );
    return {
      ai,
      draftTitle: det.draftTitle,
      draftBody: det.draftBody,
      suggestedReviewDays: det.suggestedReviewDays,
      suggestedLinks: verifiedLinks,
      tainted: true,
    };
  };

  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return deterministicFallback('budget');
    return deterministicFallback('off');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return deterministicFallback('budget');
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'notes.note', subjectId: input.noteId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return await deterministicFallback('budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof runNoteSopStandardize>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          runNoteSopStandardize(
            {
              sourceNoteId: note.id,
              noteTitle: note.title,
              noteBody: note.body,
              candidates,
              language,
            },
            ports,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-sop-standardize] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-sop-standardize] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return await deterministicFallback('budget');
      }
      return await deterministicFallback('unavailable');
    }

    // Re-verify source note readability & revision/content/visibility stability under caller RLS after generation.
    const latestSource = await reverifySource(runId);
    const sourceChanged =
      latestSource.revision !== note.revision ||
      latestSource.visibility !== note.visibility ||
      latestSource.title !== note.title ||
      latestSource.body !== note.body;

    if (sourceChanged) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'NOTE_REVISION_CONFLICT' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-sop-standardize] stale source result not stored: ${notesAiCodeOf(storeError)}`);
      }
      return await deterministicFallback('unavailable', latestSource);
    }

    // Re-verify EVERY suggestedLink.noteId under caller RLS (dropping any note unshared/trashed/made private mid-flight).
    const { verifiedLinks, droppedByToctou } = await reverifySopSuggestedLinks(
      deps,
      as,
      latestSource.id,
      latestSource.visibility,
      result.parsed.suggestedLinks,
    );

    // Store counts ONLY in member_vy_result (ADR-0049: zero note titles, zero body text, zero PII).
    const countsJson = JSON.stringify({
      ...result.counts,
      suggestedLinkCount: verifiedLinks.length,
      droppedLinks: result.counts.droppedLinks + droppedByToctou,
    });
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-sop-standardize', runId, countsJson, note.revision);
    if (stoppedCode !== null) {
      return await deterministicFallback('off', latestSource);
    }

    return {
      ai: 'used',
      draftTitle: result.parsed.draftTitle,
      draftBody: result.parsed.draftBody,
      suggestedReviewDays: result.parsed.suggestedReviewDays,
      suggestedLinks: verifiedLinks,
      tainted: true,
    };
  } finally {
    ticket.release();
  }
}

interface LoadedSharedWikiSnapshot {
  docs: NoteWikiAuditDoc[];
  knownOrgNoteIds: ReadonlySet<string>;
  knownOrgNormalizedTitles: ReadonlySet<string>;
}

function wikiAuditPriorityRank(item: NoteSummary): number {
  const isSop = (item.docKind ?? 'note') === 'sop';
  if (isSop && item.sopStatus !== 'archived' && item.reviewOverdue) return 0;
  if (isSop && item.sopStatus === 'active') return 1;
  if (isSop && item.sopStatus !== 'archived') return 2;
  if (!isSop) return 3;
  return 4;
}

async function loadCallerReadableSharedWikiDocs(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
): Promise<LoadedSharedWikiSnapshot> {
  // CRITICAL PRIVACY RULE (ADR-0037): query ONLY shared org non-deleted, non-archived notes.
  // Private notes are NEVER read, listed, passed to the model, or referenced.
  const listed = await deps.runtime.query<NoteSummary[]>(
    'notes.note.list',
    { view: 'shared', limit: 200 },
    as,
  );
  const sharedLive = listed.filter(
    (item) => item.visibility === 'org' && item.deletedAt === null && item.archivedAt === null,
  );

  const knownOrgNoteIds = new Set<string>();
  const knownOrgNormalizedTitles = new Set<string>();
  for (const item of sharedLive) {
    knownOrgNoteIds.add(item.id.toLowerCase());
    const norm = normalizeWikiTitleForAudit(item.title);
    if (norm.length > 0) knownOrgNormalizedTitles.add(norm);
  }

  const prioritized = sharedLive
    .map((item, idx) => ({ item, idx, rank: wikiAuditPriorityRank(item) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .slice(0, NOTE_WIKI_AUDIT_LIMITS.maxDocs)
    .map((entry) => entry.item);

  if (prioritized.length === 0) {
    return { docs: [], knownOrgNoteIds, knownOrgNormalizedTitles };
  }

  const bodyRows = await deps.runtime.query<Array<{ id: string; body: string }>>(
    'notes.note.shared_bodies',
    { noteIds: prioritized.map((item) => item.id) },
    as,
  );
  const bodyById = new Map(bodyRows.map((row) => [row.id, row.body]));

  const docs: NoteWikiAuditDoc[] = [];
  for (const item of prioritized) {
    const body = bodyById.get(item.id);
    if (body === undefined) continue;
    docs.push({
      id: item.id,
      title: item.title,
      body,
      tags: item.tags,
      docKind: item.docKind ?? 'note',
      sopStatus: item.sopStatus ?? null,
      reviewDueOn: item.reviewDueOn ?? null,
      reviewOverdue: Boolean(item.reviewOverdue),
      verifiedAt: item.verifiedAt ?? null,
      updatedAt: item.updatedAt,
    });
  }

  return { docs, knownOrgNoteIds, knownOrgNormalizedTitles };
}

async function reverifyWikiAuditFindings(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  as: { actor: UserActor; orgId: string },
  findings: readonly NoteWikiAuditFinding[],
  language: 'vi' | 'en',
  preverifiedLiveList?: readonly NoteSummary[],
): Promise<{
  verifiedFindings: NoteWikiAuditFinding[];
  droppedByToctou: number;
  strippedAny: boolean;
}> {
  const uniqueIds = new Set<string>();
  for (const finding of findings.slice(0, NOTE_WIKI_AUDIT_LIMITS.maxFindings)) {
    for (const id of finding.noteIds.slice(0, NOTE_WIKI_AUDIT_LIMITS.maxNoteIdsPerFinding)) {
      uniqueIds.add(id);
    }
  }
  if (uniqueIds.size === 0) {
    return { verifiedFindings: [], droppedByToctou: 0, strippedAny: false };
  }

  // Batch-verify live shared-org status & titles in 1 query (avoiding N+1 notes.note.get fan-out).
  // Fall back to notes.note.get ONLY for any overflow ID present in shared_bodies outside the 200-row list window.
  const liveList =
    preverifiedLiveList ??
    (await deps.runtime.query<NoteSummary[]>('notes.note.list', { view: 'shared', limit: 200 }, as));
  const liveById = new Map<string, { id: string; title: string }>();
  for (const item of liveList) {
    if (item.visibility !== 'org' || item.deletedAt !== null || item.archivedAt !== null) continue;
    if (uniqueIds.has(item.id)) {
      liveById.set(item.id, { id: item.id, title: item.title });
    }
  }

  const missingIds = [...uniqueIds].filter((id) => !liveById.has(id));
  if (missingIds.length > 0 && liveList.length >= 200) {
    const overflowBodies = await deps.runtime.query<Array<{ id: string; body: string }>>(
      'notes.note.shared_bodies',
      { noteIds: missingIds },
      as,
    );
    await Promise.all(
      overflowBodies.map(async ({ id }) => {
        try {
          const live = await deps.runtime.query<Note>('notes.note.get', { noteId: id }, as);
          if (live.visibility !== 'org' || live.deletedAt !== null || live.archivedAt !== null) {
            return;
          }
          liveById.set(live.id, { id: live.id, title: live.title });
        } catch {
          // Missing, revoked, private to another member, or inaccessible under caller RLS.
        }
      }),
    );
  }

  const untitledFallback = language === 'en' ? 'Untitled document' : 'Tài liệu chưa đặt tên';
  const verifiedFindings: NoteWikiAuditFinding[] = [];
  let droppedByToctou = 0;
  let strippedAny = false;

  for (const finding of findings.slice(0, NOTE_WIKI_AUDIT_LIMITS.maxFindings)) {
    const uniqueFindingIds = [...new Set(finding.noteIds.slice(0, NOTE_WIKI_AUDIT_LIMITS.maxNoteIdsPerFinding))];
    const verifiedIds = uniqueFindingIds.filter((id) => liveById.has(id));

    // Fail closed if ANY cited noteId failed live shared-org re-verification so model-authored prose
    // (title/detail/suggestedTodoTitle) can never quote or describe a mid-flight revoked/private note.
    if (
      verifiedIds.length === 0 ||
      verifiedIds.length < uniqueFindingIds.length ||
      (finding.kind === 'potential_conflict' && verifiedIds.length < 2)
    ) {
      droppedByToctou += 1;
      strippedAny = true;
      continue;
    }

    const verifiedTitles = verifiedIds.map((id) => {
      const title = liveById.get(id)!.title.trim();
      return title.length > 0 ? title : untitledFallback;
    });

    verifiedFindings.push({
      id: finding.id,
      kind: finding.kind,
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      noteIds: verifiedIds,
      noteTitles: verifiedTitles,
      suggestedAction: finding.suggestedAction,
      ...(finding.suggestedTodoTitle !== undefined
        ? { suggestedTodoTitle: finding.suggestedTodoTitle }
        : {}),
    });
  }

  return { verifiedFindings, droppedByToctou, strippedAny };
}

// Member-scoped @Vy Stale & Conflicting SOP/Wiki Auditor (Wave 19B Slice 5, #8782, Epic #8774, ADR-0037, ADR-0049):
// strictly scans caller-readable shared org (visibility = 'org') non-deleted, non-archived SOPs & Wiki pages (<= 40),
// NEVER reads or leaks private notes, re-verifies EVERY cited noteId under caller RLS right before returning,
// stores counts-only metadata under member_vy_run feature 'notes.organize' (zero titles/bodies/PII),
// and falls back cleanly to 100% deterministic audit when AI is off, over budget, or unavailable.
export async function runNotesAuditWiki(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteWikiAuditInput,
): Promise<NoteWikiAuditResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';

  const status = await notesVyStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }

  const deterministicFallback = async (
    ai: 'off' | 'budget' | 'unavailable',
    preloaded?: LoadedSharedWikiSnapshot,
  ): Promise<NoteWikiAuditResult> => {
    const fresh = preloaded ?? (await loadCallerReadableSharedWikiDocs(deps, as));
    const det = auditWikiDeterministic({
      docs: fresh.docs,
      knownOrgNoteIds: fresh.knownOrgNoteIds,
      knownOrgNormalizedTitles: fresh.knownOrgNormalizedTitles,
      language,
    });
    const { verifiedFindings, strippedAny } = await reverifyWikiAuditFindings(
      deps,
      as,
      det.findings,
      language,
    );
    const summary = strippedAny
      ? buildWikiAuditSummaryDeterministic(fresh.docs.length, verifiedFindings, language)
      : det.summary;
    return {
      ai,
      scannedCount: fresh.docs.length,
      summary,
      findings: verifiedFindings,
      tainted: true,
    };
  };

  const initialSnapshot = await loadCallerReadableSharedWikiDocs(deps, as);

  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return deterministicFallback('budget', initialSnapshot);
    return deterministicFallback('off', initialSnapshot);
  }

  if (initialSnapshot.docs.length === 0) {
    return deterministicFallback('off', initialSnapshot);
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return deterministicFallback('budget', initialSnapshot);
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'member', subjectId: actor.userId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return await deterministicFallback('budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );

    let result: Awaited<ReturnType<typeof runNoteWikiAudit>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          runNoteWikiAudit(
            {
              docs: initialSnapshot.docs,
              knownOrgNoteIds: initialSnapshot.knownOrgNoteIds,
              knownOrgNormalizedTitles: initialSnapshot.knownOrgNormalizedTitles,
              language,
            },
            ports,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-wiki-audit] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-wiki-audit] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return await deterministicFallback('budget');
      }
      return await deterministicFallback('unavailable');
    }

    // Post-generation TOCTOU re-verification: check BOTH membership AND body/title stability of every scanned doc
    // under caller RLS. If ANY scanned doc was revoked, converted to private, trashed, archived, or edited/redacted
    // mid-flight, fail closed on ALL AI-authored prose (discarding AI summary & AI findings) and return a fresh
    // deterministic audit over only the currently live shared docs (#8459, #8534).
    const [liveListAfter, liveBodiesAfter] = await Promise.all([
      deps.runtime.query<NoteSummary[]>('notes.note.list', { view: 'shared', limit: 200 }, as),
      deps.runtime.query<Array<{ id: string; body: string }>>(
        'notes.note.shared_bodies',
        { noteIds: initialSnapshot.docs.map((doc) => doc.id) },
        as,
      ),
    ]);
    const liveBodyById = new Map(liveBodiesAfter.map((row) => [row.id, row.body]));
    const liveTitleById = new Map(
      liveListAfter
        .filter((item) => item.visibility === 'org' && item.deletedAt === null && item.archivedAt === null)
        .map((item) => [item.id, item.title]),
    );
    const anyScannedDocInvalidated = initialSnapshot.docs.some((doc) => {
      const liveBody = liveBodyById.get(doc.id);
      if (liveBody === undefined || liveBody !== doc.body) return true;
      const liveTitle = liveTitleById.get(doc.id);
      if (liveTitle !== undefined && liveTitle !== doc.title) return true;
      return false;
    });

    if (anyScannedDocInvalidated) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'NOTE_REVISION_CONFLICT' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-wiki-audit] stale snapshot result not stored: ${notesAiCodeOf(storeError)}`);
      }
      return await deterministicFallback('unavailable');
    }

    const { verifiedFindings, droppedByToctou, strippedAny } = await reverifyWikiAuditFindings(
      deps,
      as,
      result.parsed.findings,
      language,
      liveListAfter,
    );
    if (strippedAny) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'NOTE_REVISION_CONFLICT' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-wiki-audit] partial revocation result not stored: ${notesAiCodeOf(storeError)}`);
      }
      return await deterministicFallback('unavailable');
    }

    const scannedCount = liveBodiesAfter.length;

    // Store counts ONLY in member_vy_result (ADR-0049: zero note titles, zero bodies, zero PII).
    const countsJson = JSON.stringify({
      v: 1,
      kind: 'wiki_audit',
      scannedCount,
      findingsCount: verifiedFindings.length,
      deterministicCount: result.counts.deterministicCount,
      aiFindingCount: result.counts.aiFindingCount,
      droppedFindings: result.counts.droppedFindings + droppedByToctou,
    });
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-wiki-audit', runId, countsJson, 1);
    if (stoppedCode !== null) {
      return await deterministicFallback('off');
    }

    return {
      ai: 'used',
      scannedCount,
      summary: result.parsed.summary,
      findings: verifiedFindings,
      tainted: true,
    };
  } finally {
    ticket.release();
  }
}

interface DailyReviewQuerySnapshot {
  today: string;
  tomorrow: string;
  completedToday: DailyReviewCompletedInput[];
  unfinishedTodayAndOverdue: DailyReviewUnfinishedInput[];
  upcomingCandidates: DailyReviewUpcomingInput[];
  counts: {
    completedToday: number;
    completedTodosToday: number;
    completedTasksToday: number;
    unfinishedToday: number;
    overdue: number;
  };
}

function hydrateDailyReviewResult(
  snapshot: DailyReviewQuerySnapshot,
  parsed: ReturnType<typeof buildDeterministicDailyReview>,
  meta: { ai: DailyReviewResult['ai']; tainted: boolean; runId: string | null },
): DailyReviewResult {
  const rolloverById = new Map(parsed.rollovers.map((r) => [r.id, r]));
  const unfinished: DailyReviewUnfinishedItem[] = snapshot.unfinishedTodayAndOverdue.map((item) => {
    const r = rolloverById.get(item.id);
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      priority: item.priority,
      dueOn: item.dueOn,
      overdue: item.overdue,
      tags: [...item.tags],
      revision: item.revision,
      projectName: item.projectName,
      suggestedDueOn: r ? r.suggestedDueOn : snapshot.tomorrow,
      reason: r ? r.reason : '',
    };
  });

  const candidateById = new Map<
    string,
    { id: string; kind: 'todo' | 'task'; title: string; priority: 1 | 2 | 3 | 4 | null; dueOn: string | null }
  >();
  for (const item of snapshot.unfinishedTodayAndOverdue) {
    candidateById.set(item.id, item);
  }
  for (const item of snapshot.upcomingCandidates) {
    if (!candidateById.has(item.id)) candidateById.set(item.id, item);
  }

  const tomorrowTop3: DailyReviewTopPriority[] = [];
  for (const top of parsed.tomorrowTop3) {
    const live = candidateById.get(top.id);
    if (!live) continue;
    tomorrowTop3.push({
      id: live.id,
      kind: live.kind,
      title: live.title,
      priority: live.priority,
      dueOn: live.dueOn,
      reason: top.reason,
    });
  }

  return {
    ai: meta.ai,
    tainted: meta.tainted,
    runId: meta.runId,
    today: snapshot.today,
    tomorrow: snapshot.tomorrow,
    counts: snapshot.counts,
    summary: parsed.summary,
    completedToday: snapshot.completedToday.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      priority: item.priority,
      tags: [...item.tags],
      projectName: item.projectName,
      completedAt: item.completedAt,
    })),
    unfinished,
    tomorrowTop3,
    standupDraft: parsed.standupDraft,
  };
}

// Member-scoped Vy End-of-Day Shutdown Ritual & Daily Review (Wave 17C Slice 3, #8351, ADR-0037, ADR-0049):
// reads ONLY caller's own personal to-dos and assigned team tasks via notes.vy.daily_review_inputs, always builds
// deterministic counts/rollover/Top-3/standup fallback so the ritual works 100% with AI off, meters Vy calls
// under notes.todo_plan outside any transaction, stores counts-only JSON in member_vy_result, and never mutates data.
export async function runNotesDailyReview(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: DailyReviewInput,
): Promise<DailyReviewResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';
  const reviewQuery = {
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.date !== undefined ? { date: input.date } : {}),
  };

  const initial = await deps.runtime.query<DailyReviewQuerySnapshot>('notes.vy.daily_review_inputs', reviewQuery, as);

  const toAiInput = (snapshot: DailyReviewQuerySnapshot): DailyReviewAiInput => ({
    today: snapshot.today,
    tomorrow: snapshot.tomorrow,
    language,
    completedToday: snapshot.completedToday,
    unfinishedTodayAndOverdue: snapshot.unfinishedTodayAndOverdue,
    upcomingCandidates: snapshot.upcomingCandidates,
    counts: snapshot.counts,
  });

  const fallback = (
    snapshot: DailyReviewQuerySnapshot,
    ai: 'off' | 'budget' | 'unavailable',
  ): DailyReviewResult => {
    const det = buildDeterministicDailyReview(toAiInput(snapshot));
    return hydrateDailyReviewResult(snapshot, det, { ai, tainted: false, runId: null });
  };

  const status = await notesVyStatusOf(deps, orgId, actor);
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return fallback(initial, 'budget');
    return fallback(initial, 'off');
  }

  const hasItems =
    initial.completedToday.length > 0 ||
    initial.unfinishedTodayAndOverdue.length > 0 ||
    initial.upcomingCandidates.length > 0;
  if (!hasItems) {
    return fallback(initial, 'off');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return fallback(initial, 'budget');
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.todo_plan', subjectType: 'member', subjectId: actor.userId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return fallback(initial, 'budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof reviewDayWithVy>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => reviewDayWithVy(toAiInput(initial), ports)),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-daily-review] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-daily-review] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return fallback(initial, 'budget');
      }
      return fallback(initial, 'unavailable');
    }

    // Re-read caller's items after model call so revisions and list membership stay fresh (guards TOCTOU).
    let latest: DailyReviewQuerySnapshot;
    try {
      latest = await deps.runtime.query<DailyReviewQuerySnapshot>('notes.vy.daily_review_inputs', reviewQuery, as);
    } catch (error: unknown) {
      const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-daily-review] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      throw error;
    }

    // Store counts only in member_vy_result (ADR-0049: zero private titles or standup copy persisted).
    const countsJson = JSON.stringify(result.counts);
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-daily-review', runId, countsJson, 1);
    if (stoppedCode !== null) {
      return fallback(latest, 'off');
    }

    return hydrateDailyReviewResult(latest, result.parsed, { ai: 'used', tainted: true, runId });
  } finally {
    ticket.release();
  }
}

interface WeekPlanQuerySnapshot {
  today: string;
  fromDay: string;
  toDay: string;
  timeZone: string;
  projectsAvailable: boolean;
  capacity: MyWorkWeekCapacityResult;
  todos: WeeklyFocusPlanTodoInput[];
  tasks: WeeklyFocusPlanTaskInput[];
}

function parseSlotMinute(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function currentLocalMinuteInTz(timeZone: string, now: Date = new Date()): number {
  return parseSlotMinute(todoLocalTime(now, timeZone)) ?? 0;
}

function isTodoBlockedInWindow(
  todo: WeeklyFocusPlanTodoInput,
  firstPlanDay: string,
  lastPlanDay: string,
): boolean {
  return (
    todo.calendarEventId !== null &&
    todo.calendarEventId !== undefined &&
    todo.dueOn !== null &&
    todo.dueOn >= firstPlanDay &&
    todo.dueOn <= lastPlanDay
  );
}

function hydrateWeeklyFocusPlan(
  snapshot: WeekPlanQuerySnapshot,
  checked: CheckedWeeklyFocusPlan,
  meta: { ai: WeeklyFocusPlanAiState; tainted: boolean; runId: string | null },
  nowMinute: number,
): WeeklyFocusPlanResult {
  const todoById = new Map(snapshot.todos.map((t) => [t.id, t]));
  const taskById = new Map(snapshot.tasks.filter((t) => !t.hasFocusBlock).map((t) => [t.id, t]));
  const dayByIso = new Map(snapshot.capacity.days.map((d) => [d.day, d]));
  const firstPlanDay = snapshot.fromDay;
  const lastPlanDay = snapshot.toDay;

  const blocks: WeeklyFocusPlanBlock[] = [];
  const seenKeys = new Set<string>();
  const scheduledTodoIds = new Set<string>();
  const occupiedByDay = new Map<string, Array<readonly [number, number]>>();
  const addedMinutesByDay = new Map<string, number>();
  let extraDropped = 0;

  for (const item of checked.blocks) {
    const key = `${item.kind}:${item.id}`;
    if (seenKeys.has(key)) {
      extraDropped += 1;
      continue;
    }
    const dayInfo = dayByIso.get(item.day);
    const startMin = parseSlotMinute(item.startTime);
    if (
      !dayInfo ||
      item.day < snapshot.today ||
      dayInfo.workingMinutes <= 0 ||
      dayInfo.status === 'off_day' ||
      startMin === null ||
      (item.day === snapshot.today && startMin < nowMinute)
    ) {
      extraDropped += 1;
      continue;
    }
    const endMin = startMin + item.durationMinutes;
    if (endMin > 1440) {
      extraDropped += 1;
      continue;
    }
    const fitsLiveWindow = dayInfo.freeWindows.some((w) => w.startMinute <= startMin && endMin <= w.endMinute);
    if (!fitsLiveWindow) {
      extraDropped += 1;
      continue;
    }
    const occupied = occupiedByDay.get(item.day) ?? [];
    if (occupied.some(([s, e]) => s < endMin && startMin < e)) {
      extraDropped += 1;
      continue;
    }
    const currentAdded = addedMinutesByDay.get(item.day) ?? 0;
    if (dayInfo.externalBusyMinutes + dayInfo.plannedTodoMinutes + currentAdded + item.durationMinutes > dayInfo.workingMinutes) {
      extraDropped += 1;
      continue;
    }

    if (item.kind === 'todo') {
      const liveTodo = todoById.get(item.id);
      if (!liveTodo || isTodoBlockedInWindow(liveTodo, firstPlanDay, lastPlanDay)) {
        extraDropped += 1;
        continue;
      }
      occupied.push([startMin, endMin]);
      occupiedByDay.set(item.day, occupied);
      addedMinutesByDay.set(item.day, currentAdded + item.durationMinutes);
      seenKeys.add(key);
      scheduledTodoIds.add(liveTodo.id);
      blocks.push({
        kind: 'todo',
        id: liveTodo.id,
        title: liveTodo.title,
        day: item.day,
        startTime: item.startTime,
        durationMinutes: item.durationMinutes,
        reason: item.reason,
        priority: liveTodo.priority,
        dueOn: liveTodo.dueOn,
        overdue: liveTodo.overdue,
        revision: liveTodo.revision,
        projectId: null,
        projectName: null,
      });
    } else {
      const liveTask = taskById.get(item.id);
      if (!liveTask) {
        extraDropped += 1;
        continue;
      }
      occupied.push([startMin, endMin]);
      occupiedByDay.set(item.day, occupied);
      addedMinutesByDay.set(item.day, currentAdded + item.durationMinutes);
      seenKeys.add(key);
      blocks.push({
        kind: 'task',
        id: liveTask.id,
        title: liveTask.title,
        day: item.day,
        startTime: item.startTime,
        durationMinutes: item.durationMinutes,
        reason: item.reason,
        priority: null,
        dueOn: liveTask.dueOn,
        overdue: liveTask.overdue,
        revision: null,
        projectId: liveTask.projectId,
        projectName: liveTask.projectName,
      });
    }
  }

  const reschedules: WeeklyFocusPlanReschedule[] = [];
  const seenRescheduleIds = new Set<string>();
  for (const item of checked.reschedules) {
    if (scheduledTodoIds.has(item.todoId)) continue;
    const liveTodo = todoById.get(item.todoId);
    if (
      !liveTodo ||
      seenRescheduleIds.has(item.todoId) ||
      (!liveTodo.overdue && (liveTodo.dueOn === null || liveTodo.dueOn >= snapshot.today)) ||
      item.dueOn < snapshot.today ||
      item.dueOn === liveTodo.dueOn
    ) {
      extraDropped += 1;
      continue;
    }
    seenRescheduleIds.add(item.todoId);
    reschedules.push({
      todoId: liveTodo.id,
      title: liveTodo.title,
      currentDueOn: liveTodo.dueOn,
      dueOn: item.dueOn,
      reason: item.reason,
      revision: liveTodo.revision,
    });
  }

  return {
    ai: meta.ai,
    tainted: meta.tainted,
    runId: meta.runId,
    today: snapshot.today,
    startDay: snapshot.fromDay,
    toDay: snapshot.toDay,
    timeZone: snapshot.timeZone,
    days: snapshot.capacity.days,
    summary: checked.summary,
    blocks,
    reschedules,
    dropped: checked.dropped + extraDropped,
  };
}

// Member-scoped @Vy Weekly Focus Planner (Wave 29A Slice 3, #9784, Epic #9780, ADR-0037, ADR-0049):
// reads ONLY caller-scoped notes.vy.week_plan_inputs, falls back deterministically whenever AI is off/paused/budgeted/unavailable
// (never dead-ends), meters Vy calls under existing notes.todo_plan outside any transaction, persists counts-only JSON in
// member_vy_result (zero PII/titles), and re-verifies live items & free windows (TOCTOU) before returning.
export async function runNotesWeeklyFocusPlan(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: WeeklyFocusPlanInput,
): Promise<WeeklyFocusPlanResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';
  const weekQuery = {
    ...(input.startDay !== undefined ? { fromDay: input.startDay } : {}),
    ...(input.days !== undefined ? { days: input.days } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.skipVietnamHolidays !== undefined ? { skipVietnamHolidays: input.skipVietnamHolidays } : {}),
  };

  const initial = await deps.runtime.query<WeekPlanQuerySnapshot>('notes.vy.week_plan_inputs', weekQuery, as);

  const toAiInput = (snapshot: WeekPlanQuerySnapshot, nowMinute: number): WeeklyFocusPlanAgentInput => ({
    today: snapshot.today,
    startDay: snapshot.fromDay,
    nowMinute,
    language,
    days: snapshot.capacity.days,
    todos: snapshot.todos,
    tasks: snapshot.tasks,
  });

  const fallback = (
    snapshot: WeekPlanQuerySnapshot,
    ai: 'off' | 'budget' | 'unavailable',
  ): WeeklyFocusPlanResult => {
    const nowMinute = currentLocalMinuteInTz(snapshot.timeZone);
    const det = buildDeterministicWeeklyFocusPlan(toAiInput(snapshot, nowMinute));
    return hydrateWeeklyFocusPlan(snapshot, det, { ai, tainted: false, runId: null }, nowMinute);
  };

  const status = await notesVyStatusOf(deps, orgId, actor);
  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    if (status.reason === 'budget') return fallback(initial, 'budget');
    return fallback(initial, 'off');
  }

  const initialNowMinute = currentLocalMinuteInTz(initial.timeZone);
  const hasCandidates =
    initial.todos.some((t) => !isTodoBlockedInWindow(t, initial.fromDay, initial.toDay)) ||
    initial.tasks.some((t) => !t.hasFocusBlock);
  const hasOpenWindows = initial.capacity.days.some(
    (d) =>
      d.day >= initial.today &&
      d.workingMinutes > 0 &&
      d.freeWindows.some((w) => (d.day === initial.today ? w.endMinute - Math.max(w.startMinute, initialNowMinute) >= 15 : true)),
  );
  if (!hasCandidates || !hasOpenWindows) {
    return fallback(initial, 'off');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return fallback(initial, 'budget');
  }

  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.todo_plan', subjectType: 'member', subjectId: actor.userId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'AI_BUDGET_EXHAUSTED') {
        return fallback(initial, 'budget');
      }
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        return fallback(initial, 'unavailable');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof planWeeklyFocusWithVy>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          planWeeklyFocusWithVy(toAiInput(initial, initialNowMinute), ports),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-weekly-focus-plan] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-weekly-focus-plan] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return fallback(initial, 'budget');
      }
      return fallback(initial, 'unavailable');
    }

    if (result.usedFallback) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'WEEKLY_FOCUS_PLAN_UNPARSABLE' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-weekly-focus-plan] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      return fallback(initial, 'unavailable');
    }

    // Re-read caller's items and live free windows after model call (TOCTOU re-verification).
    let latest: WeekPlanQuerySnapshot;
    try {
      latest = await deps.runtime.query<WeekPlanQuerySnapshot>('notes.vy.week_plan_inputs', weekQuery, as);
    } catch (error: unknown) {
      const errorCode = error instanceof DomainError ? error.code : notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[notes-weekly-focus-plan] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      throw error;
    }

    const latestNowMinute = currentLocalMinuteInTz(latest.timeZone);
    const hydrated = hydrateWeeklyFocusPlan(latest, result.parsed, { ai: 'vy', tainted: true, runId }, latestNowMinute);

    // Store counts only in member_vy_result (ADR-0049: zero private todo/task titles or reasons persisted).
    const countsJson = JSON.stringify({
      v: 1,
      days: hydrated.days.length,
      blocks: hydrated.blocks.length,
      taskBlocks: hydrated.blocks.filter((b) => b.kind === 'task').length,
      reschedules: hydrated.reschedules.length,
      dropped: hydrated.dropped,
    });
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-weekly-focus-plan', runId, countsJson, 1);
    if (stoppedCode !== null) {
      return fallback(latest, 'off');
    }

    return hydrated;
  } finally {
    ticket.release();
  }
}

export async function runNotesSummarize(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteSummarizeInput,
): Promise<NoteSummarizeResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const ctx = await preflightNotesVy(deps, orgId, actor, input.noteId);
  try {
    const started = await deps.runtime.execute<{ runId: string }>(
      'kernel.member_vy.run.start',
      { feature: 'notes.summary', subjectType: 'notes.note', subjectId: input.noteId },
      ctx.as,
    );
    const runId = started.runId;
    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model: ctx.model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let bodyJson = '';
    let parsed: { summary: string; bullets: string[]; dropped: number };
    try {
      const out = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter: ctx.meter }, () =>
          summarizeNote(
            {
              noteTitle: ctx.note.title,
              noteBody: ctx.note.body,
              language: input.language ?? 'vi',
            },
            ports,
          ),
        ),
        timeoutMs,
      );
      bodyJson = revealPrivateText(out.body);
      parsed = out.parsed;
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-summary] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-summary] run failed: ${errorCode}`);
      return {
        state: 'failed',
        runId,
        noteId: input.noteId,
        noteRevision: ctx.note.revision,
        stale: false,
        summary: '',
        bullets: [],
        dropped: 0,
        errorCode,
      };
    }

    await verifyNoteReadableForRun(deps, ctx.as, 'notes-summary', runId, input.noteId);

    const stoppedCode = await storeNotesVyReady(deps, ctx.as, 'notes-summary', runId, bodyJson, ctx.note.revision);
    if (stoppedCode !== null) {
      return {
        state: 'failed',
        runId,
        noteId: input.noteId,
        noteRevision: ctx.note.revision,
        stale: false,
        summary: '',
        bullets: [],
        dropped: 0,
        errorCode: stoppedCode,
      };
    }

    return {
      state: 'ready',
      runId,
      noteId: input.noteId,
      noteRevision: ctx.note.revision,
      stale: false,
      summary: parsed.summary,
      bullets: parsed.bullets,
      dropped: parsed.dropped,
      errorCode: null,
    };
  } finally {
    ctx.release();
  }
}

export async function runNotesSuggestTodos(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteSuggestTodosInput,
): Promise<NoteSuggestTodosResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const ctx = await preflightNotesVy(deps, orgId, actor, input.noteId);
  try {
    const started = await deps.runtime.execute<{ runId: string }>(
      'kernel.member_vy.run.start',
      { feature: 'notes.todo_suggest', subjectType: 'notes.note', subjectId: input.noteId },
      ctx.as,
    );
    const runId = started.runId;
    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model: ctx.model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    const today = zonedDate(input.timeZone ?? DEFAULT_TIME_ZONE, Date.now());
    let bodyJson = '';
    let parsed: { suggestions: Array<{ title: string; details: string; dueOn: string | null }>; dropped: number };
    try {
      const out = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter: ctx.meter }, () =>
          suggestTodosFromNote(
            {
              noteTitle: ctx.note.title,
              noteBody: ctx.note.body,
              today,
              language: input.language ?? 'vi',
            },
            ports,
          ),
        ),
        timeoutMs,
      );
      bodyJson = revealPrivateText(out.body);
      parsed = out.parsed;
    } catch (error: unknown) {
      const errorCode = notesAiCodeOf(error);
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, ctx.as);
      } catch (storeError: unknown) {
        console.error(`[notes-todo-suggest] failed result not stored: ${notesAiCodeOf(storeError)}`);
      }
      console.error(`[notes-todo-suggest] run failed: ${errorCode}`);
      return {
        state: 'failed',
        runId,
        noteId: input.noteId,
        noteRevision: ctx.note.revision,
        stale: false,
        suggestions: [],
        dropped: 0,
        errorCode,
      };
    }

    await verifyNoteReadableForRun(deps, ctx.as, 'notes-todo-suggest', runId, input.noteId);

    const stoppedCode = await storeNotesVyReady(deps, ctx.as, 'notes-todo-suggest', runId, bodyJson, ctx.note.revision);
    if (stoppedCode !== null) {
      return {
        state: 'failed',
        runId,
        noteId: input.noteId,
        noteRevision: ctx.note.revision,
        stale: false,
        suggestions: [],
        dropped: 0,
        errorCode: stoppedCode,
      };
    }

    return {
      state: 'ready',
      runId,
      noteId: input.noteId,
      noteRevision: ctx.note.revision,
      stale: false,
      suggestions: parsed.suggestions,
      dropped: parsed.dropped,
      errorCode: null,
    };
  } finally {
    ctx.release();
  }
}

export async function readNotesVyResults(
  deps: Pick<MeetingSummaryDeps, 'runtime'>,
  orgId: string,
  actor: UserActor,
  noteId: string,
): Promise<NoteVyResults> {
  const as = { actor, orgId };
  // Enforce caller readability via RLS BEFORE reading any stored member_vy_result (ADR-0049):
  // if visibility/share was revoked or role demoted, notes.note.get throws NOTE_NOT_FOUND immediately.
  const note = await deps.runtime.query<Note>('notes.note.get', { noteId }, as);
  if (note.deletedAt !== null) {
    return { noteId, summary: null, todoSuggest: null };
  }

  const readLatestReady = async (feature: 'notes.summary' | 'notes.todo_suggest') => {
    const latest = await deps.runtime.query<{
      runId: string;
      state: 'running' | 'ready' | 'failed';
      errorCode: string | null;
      expiresAt: string;
    } | null>('kernel.member_vy.run.latest', { feature, subjectType: 'notes.note', subjectId: noteId }, as);
    if (!latest || latest.state !== 'ready' || Date.parse(latest.expiresAt) <= Date.now()) {
      return null;
    }
    const stored = await deps.runtime.query<{
      runId: string;
      status: string;
      sourceRevision: number | null;
      body: string | null;
      expiresAt: string;
    }>('kernel.member_vy.result.get', { runId: latest.runId }, as);
    if (stored.status !== 'ready' || stored.body === null || Date.parse(stored.expiresAt) <= Date.now()) {
      return null;
    }
    return stored;
  };

  const summaryRow = await readLatestReady('notes.summary');
  const todoRow = await readLatestReady('notes.todo_suggest');
  let accepted = { summaryAccepted: false, todosAccepted: false };
  if (summaryRow || todoRow) {
    accepted = await deps.runtime.query<{ summaryAccepted: boolean; todosAccepted: boolean }>(
      'notes.vy.accepted',
      {
        noteId,
        ...(summaryRow ? { summaryRunId: summaryRow.runId } : {}),
        ...(todoRow ? { todoRunId: todoRow.runId } : {}),
      },
      as,
    );
  }

  let summary: NoteSummarizeResult | null = null;
  if (summaryRow?.body && !accepted.summaryAccepted) {
    try {
      const parsed = zStoredNoteSummary.safeParse(JSON.parse(summaryRow.body) as unknown);
      if (parsed.success) {
        summary = {
          state: 'ready',
          runId: summaryRow.runId,
          noteId,
          noteRevision: summaryRow.sourceRevision ?? note.revision,
          stale: summaryRow.sourceRevision !== null && summaryRow.sourceRevision !== note.revision,
          summary: parsed.data.summary,
          bullets: parsed.data.bullets,
          dropped: parsed.data.dropped,
          errorCode: null,
        };
      }
    } catch {
      summary = null;
    }
  }

  let todoSuggest: NoteSuggestTodosResult | null = null;
  if (todoRow?.body && !accepted.todosAccepted) {
    try {
      const parsed = zStoredTodoSuggest.safeParse(JSON.parse(todoRow.body) as unknown);
      if (parsed.success) {
        todoSuggest = {
          state: 'ready',
          runId: todoRow.runId,
          noteId,
          noteRevision: todoRow.sourceRevision ?? note.revision,
          stale: todoRow.sourceRevision !== null && todoRow.sourceRevision !== note.revision,
          suggestions: parsed.data.suggestions,
          dropped: parsed.data.dropped,
          errorCode: null,
        };
      }
    } catch {
      todoSuggest = null;
    }
  }

  return { noteId, summary, todoSuggest };
}

/** Expected token and price estimate shown on the catch-up button before the reader clicks. */
function catchUpEstimate(price: MeetingBriefDeps['price']): NonNullable<CatchUpStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...CATCH_UP_ESTIMATE, cost: priced ? aiCost([CATCH_UP_ESTIMATE], price) : null };
}

/** Reader-only catch-up readiness and deterministic "Việc của bạn" list (works with AI off). */
export async function catchUpStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<CatchUpStatus> {
  const status = await deps.runtime.query<CatchUpStatus>('meetings.catch_up.status', { meetingId }, { actor, orgId });
  if (!status.available) return status;
  if (!deps.model || !deps.meter(actor)) {
    return { ...status, available: false, reason: 'off', estimate: null };
  }
  return { ...status, estimate: catchUpEstimate(deps.price) };
}

/** Runs the reader's own Vy once under meetings.catch_up over published minutes and stores counts only. */
export async function runMeetingCatchUp(deps: MeetingBriefDeps, orgId: string, actor: UserActor, meetingId: string): Promise<CatchUpAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? CATCH_UP_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<CatchUpStatus>('meetings.catch_up.status', { meetingId }, as);
  if (status.reason === 'is_recorder') throw new DomainError('FORBIDDEN', 403, 'The meeting recorder does not need a catch-up; this card is for readers');
  if (status.reason === 'not_published') throw new DomainError('CATCH_UP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
  if (status.reason === 'redacted') throw new DomainError('CATCH_UP_REDACTED', 422, 'Meeting minutes contain redacted content');
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  if (status.reason === 'off' || !model || !meter) throw new DomainError('CATCH_UP_OFF', 422, 'Catch-up by Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('CATCH_UP_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });

  const failed = (errorCode: string): CatchUpAnswer => ({ state: 'failed', errorCode, lines: [], dropped: 0 });

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.catch_up.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        console.error('[meetings-catch-up] run not started: CATCH_UP_BUSY');
        return failed('CATCH_UP_BUSY');
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<CatchUpAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-catch-up] failed result not stored: ${catchUpCodeOf(storeError)}`);
      }
      console.error(`[meetings-catch-up] run failed: ${errorCode}`);
      return failed(errorCode);
    };

    // The run is open from the start above: a refusal here (the minutes redacted or the reader's access gone since the status check) closes it as failed before it is thrown, so no run stays `running` (#5795).
    let facts: CatchUpFacts;
    try {
      facts = await deps.runtime.query<CatchUpFacts>('meetings.catch_up.facts', { meetingId }, as);
    } catch (error: unknown) {
      // A refusal of the query is a DomainError with its own fixed code (CATCH_UP_REDACTED, MEETING_NOT_FOUND); the run keeps that code, not the generic one.
      await fail(error instanceof DomainError ? error.code : catchUpCodeOf(error));
      throw error;
    }
    if (facts.summary.trim() === '' && facts.decisions.length === 0 && facts.items.length === 0) {
      await deps.runtime.execute(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, lines: 0, dropped: 0, decisions: 0, items: 0 }) } },
        as,
      );
      // No model call is made: the slots of the rate limit are given back (#6031).
      ticket.refund?.();
      return { state: 'none', errorCode: null, lines: [], dropped: 0 };
    }

    let result: { lines: CatchUpAnswer['lines']; dropped: number };
    try {
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          writeCatchUp(
            {
              summary: facts.summary,
              decisions: facts.decisions,
              items: facts.items,
              askerName: facts.askerName,
              language: facts.language,
            },
            bound,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      return await fail(catchUpCodeOf(error));
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({
              v: 1,
              lines: result.lines.length,
              dropped: result.dropped,
              decisions: facts.decisions.length,
              items: facts.items.length,
            }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(catchUpCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-catch-up] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }
    return {
      state: result.lines.length > 0 ? 'written' : 'none',
      errorCode: null,
      lines: result.lines,
      dropped: result.dropped,
    };
  } finally {
    ticket.release();
  }
}

/** Expected token and price estimate shown on the chat-recap button before the click. */
function chatRecapEstimate(price: MeetingBriefDeps['price']): NonNullable<ChatRecapStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...CHAT_RECAP_ESTIMATE, cost: priced ? aiCost([CHAT_RECAP_ESTIMATE], price) : null };
}

/** The recap button: the code-built recap (works with AI off) and whether the caller's own Vy may be asked now (#8896). */
export async function chatRecapStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<ChatRecapStatus> {
  const status = await deps.runtime.query<ChatRecapStatus>('meetings.chat_recap.status', { meetingId }, { actor, orgId });
  if (!status.available) return status;
  if (!deps.model || !deps.meter(actor)) return { ...status, available: false, reason: 'off', estimate: null };
  return { ...status, estimate: chatRecapEstimate(deps.price) };
}

/**
 * Runs the caller's own Vy once under meetings.chat_recap over the published decisions and action items and stores counts only (#8896). The answer is the checked recap ('written'), or the code-built
 * list ('fallback') when a line failed a check, the model failed or timed out, or Vy was asked for nothing it could keep: a recap goes to a chat group, so it is never a partial one.
 */
export async function runMeetingChatRecap(
  deps: MeetingBriefDeps,
  orgId: string,
  actor: UserActor,
  input: { meetingId: string; shorter?: boolean | undefined },
): Promise<ChatRecapAnswer> {
  const as = { actor, orgId };
  const meetingId = input.meetingId;
  const shorter = input.shorter === true;
  const timeoutMs = deps.timeoutMs ?? CHAT_RECAP_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<ChatRecapStatus>('meetings.chat_recap.status', { meetingId }, as);
  if (status.notReadyReason === 'not_published') throw new DomainError('CHAT_RECAP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
  if (status.notReadyReason === 'redacted') throw new DomainError('CHAT_RECAP_REDACTED', 422, 'Meeting minutes contain redacted content');
  if (!status.ready) return { state: 'none', errorCode: null, lines: [], total: 0, dropped: 0 };
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  if (status.reason === 'off' || !model || !meter) throw new DomainError('CHAT_RECAP_OFF', 422, 'The chat recap by Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('CHAT_RECAP_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });

  // The code-built list the answer falls back to, with the code that says why Vy's own wording was not used.
  const fallback = (errorCode: string | null, dropped: number, lines: readonly string[] = shorter ? status.shortLines : status.lines): ChatRecapAnswer => ({
    state: 'fallback',
    errorCode,
    lines: [...lines],
    total: status.total,
    dropped,
  });

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.chat_recap.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        console.error('[meetings-chat-recap] run not started: CHAT_RECAP_BUSY');
        return fallback('CHAT_RECAP_BUSY', 0);
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<ChatRecapAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-chat-recap] failed result not stored: ${chatRecapCodeOf(storeError)}`);
      }
      console.error(`[meetings-chat-recap] run failed: ${errorCode}`);
      return fallback(errorCode, 0);
    };

    // The run is open from the start above: a refusal here (the minutes redacted or the caller's access gone since the status check) closes it as failed before it is thrown, so no run stays `running`.
    let facts: ChatRecapFacts;
    try {
      facts = await deps.runtime.query<ChatRecapFacts>('meetings.chat_recap.facts', { meetingId }, as);
    } catch (error: unknown) {
      await fail(error instanceof DomainError ? error.code : chatRecapCodeOf(error));
      throw error;
    }
    const built = chatRecapLines(facts, shorter);
    if (facts.decisions.length === 0 && facts.items.length === 0) {
      await deps.runtime.execute(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, lines: 0, dropped: 0, decisions: 0, items: 0, shorter }) } },
        as,
      );
      // No model call is made: the slots of the rate limit are given back.
      ticket.refund?.();
      return { state: 'none', errorCode: null, lines: [], total: 0, dropped: 0 };
    }

    let result: { lines: string[]; dropped: number };
    try {
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          writeChatRecap({ decisions: facts.decisions, items: facts.items, language: facts.language, shorter }, bound),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      return await fail(chatRecapCodeOf(error));
    }
    // The shared contact rule of the contract package, applied to what Vy wrote as it is to the published rows: a line that holds a link, an address or a phone number is a failed check, and the recap is all or nothing.
    if (result.lines.some((line) => holdsContactDetail(line))) result = { lines: [], dropped: result.dropped + 1 };

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({ v: 1, lines: result.lines.length, dropped: result.dropped, decisions: facts.decisions.length, items: facts.items.length, shorter }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return fallback('AI_STOPPED', 0, built.lines);
      return await fail(chatRecapCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-chat-recap] run failed: AI_STOPPED');
      return fallback('AI_STOPPED', 0, built.lines);
    }
    if (result.lines.length === 0) return fallback(null, result.dropped, built.lines);
    return { state: 'written', errorCode: null, lines: result.lines, total: built.total, dropped: 0 };
  } finally {
    ticket.release();
  }
}

/** Expected token and price estimate shown on the share-check button before the click. */
function shareCheckEstimate(price: MeetingBriefDeps['price']): NonNullable<ShareCheckStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...SHARE_CHECK_ESTIMATE, cost: priced ? aiCost([SHARE_CHECK_ESTIMATE], price) : null };
}

/** The share-check button: ready only for the recorder of a meeting with published minutes, and whether their own Vy may be asked now (#9049). */
export async function shareCheckStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<ShareCheckStatus> {
  const status = await deps.runtime.query<ShareCheckStatus>('meetings.share_check.status', { meetingId }, { actor, orgId });
  if (!status.ready || !status.available) return status;
  if (!deps.model || !deps.meter(actor)) return { ...status, available: false, reason: 'off', estimate: null };
  return { ...status, estimate: shareCheckEstimate(deps.price) };
}

/**
 * Runs the recorder's own Vy once under meetings.share_check over the numbered published lines and stores counts only (#9049). The model's answer is only numbers and fixed categories, parsed by a strict schema:
 * a checked answer ('checked') holds the flagged lines with the published rows' own text, and anything that breaks a rule (the model failed or timed out, the answer did not follow the schema, the run stopped) is
 * 'failed' with the code that says why, never an empty "nothing found".
 */
export async function runMeetingShareCheck(deps: MeetingBriefDeps, orgId: string, actor: UserActor, input: { meetingId: string }): Promise<ShareCheckAnswer> {
  const as = { actor, orgId };
  const meetingId = input.meetingId;
  const timeoutMs = deps.timeoutMs ?? SHARE_CHECK_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<ShareCheckStatus>('meetings.share_check.status', { meetingId }, as);
  if (status.notReadyReason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check the minutes before sharing them');
  if (status.notReadyReason === 'not_published') throw new DomainError('SHARE_CHECK_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
  if (!status.ready) throw new DomainError('SHARE_CHECK_EMPTY', 422, 'There is nothing to check in these minutes');
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  if (status.reason === 'off' || !model || !meter) throw new DomainError('SHARE_CHECK_OFF', 422, 'The check before sharing by Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('SHARE_CHECK_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });

  const failedAnswer = (errorCode: string, checked = status.lines): ShareCheckAnswer => ({ state: 'failed', errorCode, flags: [], checked, skipped: status.skipped, more: status.more });

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.share_check.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        console.error('[meetings-share-check] run not started: SHARE_CHECK_BUSY');
        return failedAnswer('SHARE_CHECK_BUSY');
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<ShareCheckAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-share-check] failed result not stored: ${shareCheckCodeOf(storeError)}`);
      }
      console.error(`[meetings-share-check] run failed: ${errorCode}`);
      return failedAnswer(errorCode);
    };

    // The run is open from the start above: a refusal here (the caller's access gone since the status check) closes it as failed before it is thrown, so no run stays `running`.
    let facts: ShareCheckFacts;
    try {
      facts = await deps.runtime.query<ShareCheckFacts>('meetings.share_check.facts', { meetingId }, as);
    } catch (error: unknown) {
      await fail(error instanceof DomainError ? error.code : shareCheckCodeOf(error));
      throw error;
    }
    if (facts.lines.length === 0) {
      ticket.refund?.();
      return await fail('SHARE_CHECK_EMPTY');
    }

    let flags: Array<{ n: number; kind: 'summary' | 'decision' | 'item'; text: string; category: ShareCheckAnswer['flags'][number]['category'] }>;
    // How many of the lines Vy was really given: the subject is capped after escaping, so a line that did not fit was not read, and the answer says so (never `checked` of lines that were not shown).
    let read = facts.lines.length;
    try {
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      const result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => writeShareCheck({ lines: facts.lines, language: facts.language }, bound)),
        timeoutMs,
      );
      flags = result.flags;
      read = result.read;
    } catch (error: unknown) {
      return await fail(shareCheckCodeOf(error));
    }

    // Counts only: how many lines were read, how many the contact rule kept out, how many were flagged and how many in each category. Never a line, a number of a line or a flag.
    const byCategory: Record<string, number> = {};
    for (const flag of flags) byCategory[flag.category] = (byCategory[flag.category] ?? 0) + 1;
    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, lines: read, skipped: facts.skipped, flags: flags.length, byCategory }) } },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failedAnswer('AI_STOPPED', read);
      return await fail(shareCheckCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-share-check] run failed: AI_STOPPED');
      return failedAnswer('AI_STOPPED', read);
    }
    return { state: 'checked', errorCode: null, flags, checked: read, skipped: facts.skipped, more: facts.more || read < facts.lines.length };
  } finally {
    ticket.release();
  }
}

function notesMinutesEstimate(price: MeetingBriefDeps['price']): NonNullable<NotesMinutesStatus['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return { ...NOTES_MINUTES_ESTIMATE, cost: priced ? aiCost([NOTES_MINUTES_ESTIMATE], price) : null };
}

/** Recorder-only readiness check for drafting minutes from typed notes when a meeting has no audio transcript (#5129, L32). */
export async function notesMinutesStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<NotesMinutesStatus> {
  const status = await deps.runtime.query<NotesMinutesStatus>('meetings.notes_minutes.status', { meetingId }, { actor, orgId });
  if (!status.available) return { ...status, estimate: null };
  if (!deps.model || !deps.meter(actor)) {
    return { ...status, available: false, reason: 'off', estimate: null };
  }
  return { ...status, estimate: notesMinutesEstimate(deps.price) };
}

/** Runs the recorder's own Vy once under meetings.notes_minutes over typed notes and stores the checked proposal in the run's private result (#5129, L32, #5884). */
export async function runMeetingNotesMinutes(deps: MeetingBriefDeps, orgId: string, actor: UserActor, meetingId: string): Promise<NotesMinutesAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? NOTES_MINUTES_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<NotesMinutesStatus>('meetings.notes_minutes.status', { meetingId }, as);
  if (status.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can draft minutes from notes');
  if (status.reason === 'has_transcript') throw new DomainError('NOTES_MINUTES_HAS_TRANSCRIPT', 422, 'Meeting already has a transcript');
  if (status.reason === 'no_notes') throw new DomainError('NOTES_MINUTES_NO_NOTES', 422, 'Add typed notes before drafting minutes');
  if (status.reason === 'redacted') throw new DomainError('NOTES_MINUTES_REDACTED', 422, 'Meeting notes contain redacted details');
  if (status.reason === 'published') throw new DomainError('NOTES_MINUTES_PUBLISHED', 409, 'The minutes of this meeting are already published');
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  if (status.reason === 'off' || !model || !meter) throw new DomainError('NOTES_MINUTES_OFF', 422, 'Drafting minutes from notes by Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) throw new DomainError('NOTES_MINUTES_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });

  const failed = (errorCode: string): NotesMinutesAnswer => ({
    state: 'failed',
    runId: null,
    errorCode,
    summary: '',
    decisions: [],
    items: [],
    dropped: 0,
  });

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.notes_minutes.start', { meetingId }, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'VY_RUN_BUSY' || error.code === 'NOTES_MINUTES_BUSY')) {
        console.error('[meetings-notes-minutes] run not started: NOTES_MINUTES_BUSY');
        return failed('NOTES_MINUTES_BUSY');
      }
      throw error;
    }
    const runId = started.runId;
    const fail = async (errorCode: string): Promise<NotesMinutesAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-notes-minutes] failed result not stored: ${notesMinutesCodeOf(storeError)}`);
      }
      console.error(`[meetings-notes-minutes] run failed: ${errorCode}`);
      return failed(errorCode);
    };

    let noteLineCount = 0;
    let notesHash = '';
    let result: { summary: string; decisions: NotesMinutesAnswer['decisions']; items: NotesMinutesAnswer['items']; dropped: number };
    try {
      const facts = await deps.runtime.query<NotesMinutesFacts>('meetings.notes_minutes.facts', { meetingId }, as);
      const { terms: glossary } = await deps.runtime.query<{ terms: string[] }>('meetings.glossary.for_meeting', { meetingId }, as);
      noteLineCount = facts.noteLines.length;
      notesHash = facts.notesHash;
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () =>
          draftMinutesFromNotes(
            {
              language: facts.language,
              noteLines: facts.noteLines,
              attendees: facts.attendees,
              glossary,
            },
            bound,
          ),
        ),
        timeoutMs,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(notesMinutesCodeOf(error));
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            // The checked proposal itself (#5884), in the run's private result (sealed to the recorder): the apply copies THIS, never text the browser sends, and refuses it when the
            // notes it was written from (their fingerprint) changed since. The audit and the logs still hold counts only.
            body: JSON.stringify({
              v: 2,
              summary: result.summary,
              decisions: result.decisions,
              items: result.items,
              dropped: result.dropped,
              noteLines: noteLineCount,
              notesHash,
            }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(notesMinutesCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-notes-minutes] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }

    const hasDraftContent = result.summary !== '' || result.decisions.length > 0 || result.items.length > 0;
    return {
      state: hasDraftContent ? 'drafted' : 'none',
      runId: hasDraftContent ? runId : null,
      errorCode: null,
      summary: result.summary,
      decisions: result.decisions,
      items: result.items,
      dropped: result.dropped,
    };
  } finally {
    ticket.release();
  }
}

/** Recorder-only readiness and pre-click budget estimate for Vy look-alike mishearing suggestions (#6190, slice 2). */
export async function wordLookalikesStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<TranscriptWordLookalikesStatus> {
  const status = await deps.runtime.query<TranscriptWordLookalikesStatus>('meetings.transcript.word_lookalikes_status', { meetingId }, { actor, orgId });
  if (!status.available) return status;
  if (!deps.model || !deps.meter(actor)) {
    return { ...status, available: false, reason: 'off', estimate: null };
  }
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  const estimate = status.estimate
    ? { ...status.estimate, cost: priced ? aiCost([status.estimate], deps.price) : null }
    : null;
  return { ...status, estimate };
}

/** Runs the recorder's own Vy once under `meetings.word_lookalikes` to suggest up to 5 real look-alike tokens from the draft transcript. */
export async function runMeetingWordLookalikes(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: { meetingId: string; from: string; to: string },
): Promise<TranscriptWordLookalikesAnswer> {
  const as = { actor, orgId };
  const fromClean = input.from.trim().normalize('NFC');
  const toClean = input.to.trim().normalize('NFC');
  if (hasDisallowedTranscriptWordChars(fromClean) || hasDisallowedTranscriptWordChars(toClean)) {
    throw new DomainError('TRANSCRIPT_WORD_INVALID', 422, 'The word holds a character a transcript line may not');
  }
  if (fromClean === toClean) {
    throw new DomainError('TRANSCRIPT_WORD_UNCHANGED', 422, 'The new word is the old word');
  }

  const timeoutMs = deps.timeoutMs ?? WORD_LOOKALIKES_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<TranscriptWordLookalikesStatus>('meetings.transcript.word_lookalikes_status', { meetingId: input.meetingId }, as);
  if (!status.available) {
    if (status.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for look-alike suggestions');
    if (status.reason === 'not_draft') throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy for look-alike suggestions');
    if (status.reason === 'transcribing') throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    if (status.reason === 'too_long') throw new DomainError('WORD_LOOKALIKES_TOO_LONG', 422, 'The draft transcript is too long for Vy to read at once');
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('WORD_LOOKALIKES_BUSY', 429, 'Vy is busy; try again in a few minutes', { retryAfterSeconds: ticket.retryAfterSeconds });
  }

  const none = (dropped = 0): TranscriptWordLookalikesAnswer => ({ state: 'none', errorCode: null, suggestions: [], dropped });
  const failed = (errorCode: string): TranscriptWordLookalikesAnswer => ({ state: 'failed', errorCode, suggestions: [], dropped: 0 });

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.transcript.word_lookalikes_start', { meetingId: input.meetingId }, as);
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'WORD_LOOKALIKES_BUSY' : error.code;
        console.error(`[meetings-word-lookalikes] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }

    const runId = started.runId;
    const fail = async (errorCode: string): Promise<TranscriptWordLookalikesAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-word-lookalikes] failed result not stored: ${wordLookalikesCodeOf(storeError)}`);
      }
      console.error(`[meetings-word-lookalikes] run failed: ${errorCode}`);
      return failed(errorCode);
    };

    let answer: { tokens: string[]; dropped: number };
    let calledModel = false;
    try {
      const transcript = await deps.runtime.query<Transcript>('meetings.transcript.get', { meetingId: input.meetingId }, as);
      const meeting = await deps.runtime.query<{ language: 'vi' | 'en' }>('meetings.meeting.get', { meetingId: input.meetingId }, as);
      const draftSegments = transcript.segments
        .filter((s) => s.stage === 'draft')
        .map((s) => ({ startSeconds: s.startSeconds, endSeconds: s.endSeconds, speakerLabel: s.speakerLabel, text: s.text }));
      if (draftSegments.length === 0) {
        ticket.refund?.();
        await fail('TRANSCRIPT_NOT_DRAFT');
        throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy for look-alike suggestions');
      }
      const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
      calledModel = true;
      answer = (
        await withDeadline(
          withAiScope({ orgId, memberRunId: runId, meter }, () => suggestWordLookalikes({ segments: draftSegments, from: fromClean, to: toClean, language: meeting.language }, bound)),
          timeoutMs,
        )
      ).answer;
    } catch (error: unknown) {
      if (!calledModel) ticket.refund?.();
      else if (error instanceof WordLookalikesError && (error.code === 'WORD_LOOKALIKES_NO_TRANSCRIPT' || error.code === 'WORD_LOOKALIKES_TOO_LONG')) ticket.refund?.();
      if (error instanceof DomainError && error.code === 'TRANSCRIPT_NOT_DRAFT') throw error;
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      if (error instanceof WordLookalikesError && error.code === 'WORD_LOOKALIKES_UNPARSABLE') {
        await fail('WORD_LOOKALIKES_UNPARSABLE');
        return none();
      }
      return await fail(wordLookalikesCodeOf(error));
    }

    const suggestions: TranscriptWordLookalike[] = [];
    let dropped = answer.dropped;
    if (answer.tokens.length > 0) {
      try {
        const batch = await deps.runtime.query<TranscriptWordMatchesBatch>('meetings.transcript.word_matches_batch', { meetingId: input.meetingId, tokens: answer.tokens }, as);
        for (const res of batch.results) {
          if (res.matches.length === 0) {
            dropped += 1;
            continue;
          }
          suggestions.push({ token: res.token, matches: res.matches, capped: res.capped });
        }
      } catch (error: unknown) {
        return await fail(wordLookalikesCodeOf(error));
      }
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, suggestions: suggestions.length, dropped }) } },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(wordLookalikesCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-word-lookalikes] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }

    return zTranscriptWordLookalikesAnswer.parse({
      state: suggestions.length > 0 ? 'ready' : 'none',
      errorCode: null,
      suggestions,
      dropped,
    });
  } finally {
    ticket.release();
  }
}

function quoteCheckCodeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof QuoteCheckError || error instanceof QuoteCheckModelError) return codeOf(error);
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'QUOTE_CHECK_TIMEOUT';
  const code = codeOf(error);
  return code === 'SUMMARY_FAILED' || code === 'SUMMARY_TIMEOUT' ? 'QUOTE_CHECK_FAILED' : code;
}

/** Whether Vy can check this draft quote against published deal minutes and the dynamic cost estimate (#6337). */
export async function quoteCheckStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  quoteId: string,
  options?: { quoteVersion?: number },
): Promise<QuoteCheckStatus> {
  const input = options?.quoteVersion !== undefined ? { quoteId, quoteVersion: options.quoteVersion } : { quoteId };
  const status = await deps.runtime.query<QuoteCheckStatus>('meetings.quote_check.status', input, { actor, orgId });
  if (!status.available) return { ...status, enabled: false, estimate: null };
  if ((!deps.model || !deps.meter(actor)) && status.reason === null) {
    return { ...status, enabled: false, reason: 'off', estimate: null };
  }
  if (!status.enabled || status.estimate === null) return { ...status, estimate: null };
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  return {
    ...status,
    estimate: {
      ...status.estimate,
      cost: priced ? aiCost([status.estimate], deps.price) : null,
    },
  };
}

/** Runs Vy once over a saved draft quote and up to 3 readable published meetings linked to the deal (#6337). */
export async function runMeetingQuoteCheck(
  deps: MeetingBriefDeps,
  orgId: string,
  actor: UserActor,
  quoteId: string,
  options?: { quoteVersion?: number },
): Promise<QuoteCheckAnswer> {
  const as = { actor, orgId };
  const input = options?.quoteVersion !== undefined ? { quoteId, quoteVersion: options.quoteVersion } : { quoteId };
  const timeoutMs = deps.timeoutMs ?? QUOTE_CHECK_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const failed = (errorCode: string, dropped = 0): QuoteCheckAnswer => ({ state: 'failed', errorCode, discrepancies: [], dropped });

  const status = await deps.runtime.query<QuoteCheckStatus>('meetings.quote_check.status', input, as);
  if (!status.enabled) {
    if (status.reason === 'no_crm') throw new DomainError('MODULE_OFF', 404, 'Chưa bật phân hệ CRM', { module: 'crm' });
    if (status.reason === 'not_draft') throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Báo giá đã gửi không kiểm tra được như bản nháp');
    if (status.reason === 'no_meetings' || status.reason === 'no_minutes') {
      throw new DomainError('QUOTE_CHECK_NO_MINUTES', 422, 'Cơ hội này chưa có biên bản họp đã công bố để đối chiếu');
    }
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    if (status.reason === 'paused' || status.reason === 'budget') {
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách AI tháng này');
    }
    throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
  }
  if (!model || !meter) {
    throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('QUOTE_CHECK_BUSY', 429, 'Vy đang bận xử lý; hãy thử lại sau ít phút', {
      retryAfterSeconds: ticket.retryAfterSeconds,
    });
  }

  try {
    let started: { quoteId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ quoteId: string; runId: string }>('meetings.quote_check.start', input, as);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        ticket.refund?.();
        console.error('[meetings-quote-check] run not started: QUOTE_CHECK_BUSY');
        return failed('QUOTE_CHECK_BUSY');
      }
      ticket.refund?.();
      throw error;
    }

    const runId = started.runId;
    const fail = async (errorCode: string, dropped = 0): Promise<QuoteCheckAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-quote-check] failed result not stored: ${quoteCheckCodeOf(storeError)}`);
      }
      console.error(`[meetings-quote-check] run failed: ${errorCode}`);
      return failed(errorCode, dropped);
    };

    const nonce = randomBytes(8).toString('hex');
    let facts: QuoteCheckFacts;
    try {
      facts = await deps.runtime.query<QuoteCheckFacts>('meetings.quote_check.facts', input, as);
      // Pre-flight serialization with the run's nonce before calling the model so oversized or vanished minutes refund the ticket and never bill a run.
      serializeQuoteCheckSubject(facts, nonce);
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof QuoteCheckError && error.code === 'QUOTE_CHECK_NO_FACTS') {
        return await fail('QUOTE_CHECK_NO_MINUTES');
      }
      return await fail(quoteCheckCodeOf(error));
    }

    const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
    let result: Awaited<ReturnType<typeof checkQuoteAgainstMinutes>>;
    try {
      result = await withDeadline(
        withAiScope({ orgId, memberRunId: runId, meter }, () => checkQuoteAgainstMinutes({ facts, nonce }, bound)),
        timeoutMs,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      if (error instanceof QuoteCheckError && error.code === 'QUOTE_CHECK_UNPARSABLE') {
        return await fail('QUOTE_CHECK_UNPARSABLE');
      }
      return await fail(quoteCheckCodeOf(error));
    }

    const allDropped = result.answer.discrepancies.length === 0 && result.answer.dropped > 0;
    let parsedAnswer: QuoteCheckAnswer;
    try {
      parsedAnswer = zQuoteCheckAnswer.parse({
        state: result.answer.discrepancies.length > 0 ? 'checked' : allDropped ? 'failed' : 'none',
        errorCode: allDropped ? 'QUOTE_CHECK_UNGROUNDED' : null,
        discrepancies: result.answer.discrepancies,
        dropped: result.answer.dropped,
        // What the per-meeting caps left unread (#7623): the card says that "no discrepancy" does not cover it.
        ...(facts.cut !== undefined ? { cut: facts.cut } : {}),
      });
    } catch {
      return await fail('QUOTE_CHECK_UNPARSABLE');
    }

    if (allDropped) {
      return await fail('QUOTE_CHECK_UNGROUNDED', parsedAnswer.dropped);
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({
              meetingCount: facts.meetings.length,
              lineCount: facts.quote.lines.length,
              discrepanciesCount: parsedAnswer.discrepancies.length,
              dropped: parsedAnswer.dropped,
            }),
          },
        },
        as,
      );
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(quoteCheckCodeOf(error));
    }
    if (stored.status === 'failed') {
      console.error('[meetings-quote-check] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }

    return parsedAnswer;
  } finally {
    ticket.release();
  }
}

/** Recorder-only readiness and pre-click budget estimate for Vy speaker guessing (#6565 Slice 2). */
export async function speakerGuessStatusOf(
  deps: Pick<MeetingBriefDeps, 'runtime' | 'price' | 'model' | 'meter'>,
  orgId: string,
  actor: UserActor,
  meetingId: string,
): Promise<SpeakerGuessStatus> {
  const status = await deps.runtime.query<SpeakerGuessStatus>('meetings.speaker.guess_status', { meetingId }, { actor, orgId });
  if (!status.available) return status;
  if (!deps.model || !deps.meter(actor)) {
    return { ...status, available: false, reason: 'off', estimate: null };
  }
  const priced = deps.price !== undefined && (isPositivePrice(deps.price.inputPerMTok) || isPositivePrice(deps.price.outputPerMTok));
  const estimate = status.estimate
    ? { ...status.estimate, cost: priced ? aiCost([status.estimate], deps.price) : null }
    : null;
  return { ...status, estimate };
}

/** Runs the recorder's own Vy once under `meetings.speaker_guess` to propose guest/contact speaker names (#6565 Slice 2). */
export async function runMeetingSpeakerGuess(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: { meetingId: string },
  options?: { signal?: AbortSignal | undefined },
): Promise<SpeakerGuessAnswer> {
  const as = { actor, orgId };
  const timeoutMs = deps.timeoutMs ?? SPEAKER_GUESS_TIMEOUT_MS;
  const model = deps.model;
  const meter = deps.meter(actor);
  const status = await deps.runtime.query<SpeakerGuessStatus>('meetings.speaker.guess_status', { meetingId: input.meetingId }, as);
  if (!status.available) {
    if (status.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to guess speaker names');
    if (status.reason === 'not_draft') throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
    if (status.reason === 'no_targets') throw new DomainError('SPEAKER_GUESS_NO_TARGETS', 409, 'All speakers in this draft already have custom names');
    if (status.reason === 'transcribing') throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    if (status.reason === 'paused' || status.reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
  if (!model || !meter) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    throw new DomainError('SPEAKER_GUESS_BUSY', 429, 'Vy is busy; try again in a few minutes', {
      retryAfterSeconds: ticket.retryAfterSeconds,
    });
  }

  const none = (dropped = 0): SpeakerGuessAnswer => ({ state: 'none', errorCode: null, guesses: [], dropped });
  const failed = (errorCode: string, dropped = 0): SpeakerGuessAnswer => ({ state: 'failed', errorCode, guesses: [], dropped });
  let keepTicket = false;

  try {
    let started: { meetingId: string; runId: string };
    try {
      started = await deps.runtime.execute<{ meetingId: string; runId: string }>('meetings.speaker.guess_start', { meetingId: input.meetingId }, as);
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        const errorCode = error.code === 'VY_RUN_BUSY' ? 'SPEAKER_GUESS_BUSY' : error.code;
        console.error(`[meetings-speaker-guess] run not started: ${errorCode}`);
        return failed(errorCode);
      }
      throw error;
    }

    const runId = started.runId;
    const fail = async (errorCode: string, dropped = 0): Promise<SpeakerGuessAnswer> => {
      try {
        await deps.runtime.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode } }, as);
      } catch (storeError: unknown) {
        console.error(`[meetings-speaker-guess] failed result not stored: ${speakerGuessCodeOf(storeError)}`);
      }
      console.error(`[meetings-speaker-guess] run failed: ${errorCode}`);
      return failed(errorCode, dropped);
    };

    let facts: SpeakerGuessFacts;
    try {
      facts = await deps.runtime.query<SpeakerGuessFacts>('meetings.speaker.guess_facts', { meetingId: input.meetingId }, as);
      serializeSpeakerGuessSubject({
        segments: facts.segments,
        participants: facts.participants,
        ...(facts.meetingTitle !== undefined ? { meetingTitle: facts.meetingTitle } : {}),
        ...(facts.calendarContext !== undefined ? { calendarContext: facts.calendarContext } : {}),
        language: facts.language,
      });
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof SpeakerGuessError && error.code === 'SPEAKER_GUESS_NO_TRANSCRIPT') {
        await fail('TRANSCRIPT_NOT_DRAFT');
        throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy to guess speaker names');
      }
      if (error instanceof SpeakerGuessError && error.code === 'SPEAKER_GUESS_NO_TARGETS') {
        await fail('SPEAKER_GUESS_NO_TARGETS');
        throw new DomainError('SPEAKER_GUESS_NO_TARGETS', 409, 'All speakers in this draft already have custom names');
      }
      return await fail(speakerGuessCodeOf(error));
    }

    const bound = bindPorts({ orgId, memberUserId: actor.userId }, { model, memory: nothingToRemember, knowledge: noKnowledge });
    let answer: { guesses: Array<{ label: string; suggestedName: string; contactId: string | null; kind: 'attendee' | 'contact' | 'guest'; confidence: 'high' | 'medium' | 'low'; seconds: number; reason: string }>; dropped: number };
    try {
      const result = await withDeadline((deadlineSignal) => {
        const signal = options?.signal ? AbortSignal.any([deadlineSignal, options.signal]) : deadlineSignal;
        return withAiScope({ orgId, memberRunId: runId, meter }, () =>
          guessSpeakers(
            {
              segments: facts.segments,
              participants: facts.participants,
              ...(facts.meetingTitle !== undefined ? { meetingTitle: facts.meetingTitle } : {}),
              ...(facts.calendarContext !== undefined ? { calendarContext: facts.calendarContext } : {}),
              language: facts.language,
            },
            bound,
            { signal },
          ),
        );
      }, timeoutMs);
      answer = result.answer;
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      if (error instanceof SpeakerGuessError && error.code === 'SPEAKER_GUESS_UNPARSABLE') {
        return await fail('SPEAKER_GUESS_UNPARSABLE');
      }
      return await fail(speakerGuessCodeOf(error));
    }

    const draftLabels = new Set(facts.segments.map((s) => s.speakerLabel));
    const verifiedGuesses = answer.guesses.filter((g) => draftLabels.has(g.label) && g.suggestedName !== g.label);
    const dropped = answer.dropped + (answer.guesses.length - verifiedGuesses.length);

    if (verifiedGuesses.length === 0) {
      ticket.refund?.();
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, guesses: 0, dropped }) } },
          as,
        );
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
        return await fail(speakerGuessCodeOf(error));
      }
      return zSpeakerGuessAnswer.parse(none(dropped));
    }

    let stored: { stored: boolean; status: 'ready' | 'failed' };
    try {
      stored = await deps.runtime.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        { runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, guesses: verifiedGuesses.length, dropped }) } },
        as,
      );
    } catch (error: unknown) {
      ticket.refund?.();
      if (error instanceof DomainError && error.code === 'VY_RUN_NOT_LIVE') return failed('AI_STOPPED');
      return await fail(speakerGuessCodeOf(error));
    }
    if (stored.status === 'failed') {
      ticket.refund?.();
      console.error('[meetings-speaker-guess] run failed: AI_STOPPED');
      return failed('AI_STOPPED');
    }

    keepTicket = true;
    return zSpeakerGuessAnswer.parse({
      state: 'ready',
      errorCode: null,
      guesses: verifiedGuesses,
      dropped,
    });
  } finally {
    if (!keepTicket) ticket.refund?.();
    ticket.release();
  }
}

function notesTranscriptCodeOf(error: unknown): string {
  if (error instanceof NoteTranscriptError) return error.code;
  if (error instanceof NoteAiModelError) return error.kind === 'timeout' ? 'PROPOSAL_TIMEOUT' : 'PROPOSAL_FAILED';
  if (error instanceof SummaryModelError && error.kind === 'timeout') return 'PROPOSAL_TIMEOUT';
  return notesAiCodeOf(error);
}

// Member-scoped @Vy meeting transcript refinement into a structured Note & action items (Wave 23 Slice 3, #9410, Refs #9407):
// checks status (vy.use, kill switches, budget), returns a 0ms deterministic extract when empty, too long, or AI is off/busy/exhausted,
// runs metered AI under feature 'notes.organize' storing COUNTS ONLY in member_vy_result (ADR-0049: zero transcript/speaker text),
// and preserves deterministic fallback when malformed or stopped mid-flight.
export async function runNotesProposeFromTranscript(
  deps: MeetingSummaryDeps,
  orgId: string,
  actor: UserActor,
  input: NoteTranscriptProposeInput,
): Promise<NoteTranscriptProposeResult> {
  const timeoutMs = deps.timeoutMs ?? NOTE_AI_TIMEOUT_MS;
  const as = { actor, orgId };
  const language = input.language ?? 'vi';
  const today = zonedDate(input.timeZone ?? DEFAULT_TIME_ZONE, Date.now());

  const status = await notesVyStatusOf(deps, orgId, actor);
  if (status.reason === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }

  const boundedTranscript = clipUtf8Bytes(input.transcript, NOTE_TRANSCRIPT_LIMITS.maxBytes);
  const parsedBounded = parseTranscriptLinear(boundedTranscript, input.format ?? 'auto');
  const buildDeterministicFallback = (
    fallbackReason: string,
    sanitizeFallback = false,
  ): NoteTranscriptProposeResult => {
    const raw = parseTranscriptToNoteDeterministic({
      transcript: boundedTranscript,
      titleHint: input.titleHint,
      format: input.format,
      today,
      language,
    });
    return {
      source: 'deterministic',
      fallbackReason,
      proposal: sanitizeFallback
        ? sanitizeTranscriptProposalForFallback(raw, parsedBounded.plainText || boundedTranscript, language)
        : raw,
    };
  };

  if (parsedBounded.utterances.length === 0 || parsedBounded.plainText.trim().length === 0) {
    return buildDeterministicFallback('empty');
  }

  const sourceBytes = Buffer.byteLength(input.transcript, 'utf8');
  if (sourceBytes > NOTE_TRANSCRIPT_MAX_BYTES) {
    return buildDeterministicFallback('transcript_too_long');
  }

  const model = deps.model;
  const meter = deps.meter(actor);
  if (!model || !meter || !status.available) {
    return buildDeterministicFallback(status.reason ?? 'off');
  }

  const ticket = deps.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return buildDeterministicFallback('busy');
  }

  let keepTicket = false;
  try {
    let runId: string;
    try {
      const started = await deps.runtime.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.organize', subjectType: 'member', subjectId: actor.userId },
        as,
      );
      runId = started.runId;
    } catch (error: unknown) {
      if (error instanceof DomainError && (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'VY_RUN_BUSY')) {
        return buildDeterministicFallback(error.code === 'VY_RUN_BUSY' ? 'busy' : 'budget');
      }
      throw error;
    }

    const ports = bindPorts(
      { orgId, memberUserId: actor.userId },
      { model, memory: nothingToRemember, knowledge: noKnowledge },
    );
    let result: Awaited<ReturnType<typeof proposeNoteFromTranscript>>;
    try {
      result = await withDeadline(
        (signal) =>
          withAiScope({ orgId, memberRunId: runId, meter }, () =>
            proposeNoteFromTranscript(
              {
                transcript: input.transcript,
                titleHint: input.titleHint,
                format: input.format,
                today,
                language,
              },
              ports,
              { signal },
            ),
          ),
        timeoutMs,
      );
    } catch (error: unknown) {
      const errorCode = notesTranscriptCodeOf(error);
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-transcript-propose] failed result not stored: ${notesTranscriptCodeOf(storeError)}`);
      }
      console.error(`[notes-transcript-propose] run failed: ${errorCode}`);
      if (
        error instanceof AiBudgetExhaustedError ||
        errorCode === 'AI_BUDGET_EXHAUSTED' ||
        errorCode === 'AI_BUDGET_EXCEEDED'
      ) {
        return buildDeterministicFallback('budget');
      }
      const isUnsafe = error instanceof NoteTranscriptError && error.code === 'PROPOSAL_UNSAFE';
      return buildDeterministicFallback('unavailable', isUnsafe);
    }

    if (result.usedFallback) {
      try {
        await deps.runtime.execute(
          'kernel.member_vy.result.store',
          { runId, outcome: { status: 'failed', errorCode: 'PROPOSAL_UNPARSABLE' } },
          as,
        );
      } catch (storeError: unknown) {
        console.error(`[notes-transcript-propose] malformed result not stored: ${notesTranscriptCodeOf(storeError)}`);
      }
      return {
        source: 'deterministic',
        fallbackReason: result.fallbackReason ?? 'malformed',
        proposal: result.proposal,
      };
    }

    // Store counts ONLY in member_vy_result (ADR-0049: zero transcript/note/speaker/action text).
    const bodyJson = JSON.stringify({
      v: 1,
      kind: 'transcript_propose',
      detectedFormat: result.proposal.detectedFormat,
      bullets: result.proposal.bullets.length,
      decisions: result.proposal.decisions.length,
      actionItems: result.proposal.actionItems.length,
      speakers: result.proposal.speakers.length,
      droppedItems: result.droppedItems,
    });
    const stoppedCode = await storeNotesVyReady(deps, as, 'notes-transcript-propose', runId, bodyJson, 1);
    if (stoppedCode !== null) {
      return buildDeterministicFallback('paused');
    }

    keepTicket = true;
    return {
      source: 'ai',
      fallbackReason: null,
      proposal: result.proposal,
    };
  } finally {
    if (!keepTicket) ticket.refund?.();
    ticket.release();
  }
}
