// SPDX-License-Identifier: AGPL-3.0-only
// Schemas for drafting structured minutes from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
import { z } from 'zod';
import { zBriefStatus } from './meeting-brief.ts';
import {
  ITEM_TEXT_MAX,
  ITEM_TITLE_MAX,
  NOTES_BODY_MAX,
  RESULT_DECISION_MAX,
  zMeetingLanguage,
} from './meetings.ts';
import { zId } from './schemas.ts';

export const NOTES_MINUTES_LINES_MAX = NOTES_BODY_MAX;
export const NOTES_MINUTES_SUMMARY_MAX = 1200;
export const NOTES_MINUTES_DECISIONS_MAX = 20;
export const NOTES_MINUTES_ITEMS_MAX = 20;

// Rough projected cost of one draft-minutes-from-notes call (used to show cost to the recorder before they click and for budget admission).
export const NOTES_MINUTES_ESTIMATE = { inputTokens: 1_800, outputTokens: 600 } as const;

export const zNotesMinutesReason = z.enum([
  'not_recorder',
  'has_transcript',
  'no_notes',
  'redacted',
  'off',
  'forbidden',
  'paused',
  'budget',
  // The minutes are already published: a proposal would have nothing to land in (#5884).
  'published',
]);
export type NotesMinutesReason = z.infer<typeof zNotesMinutesReason>;

export const zNotesMinutesStatus = z.strictObject({
  meetingId: zId,
  available: z.boolean(),
  reason: zNotesMinutesReason.nullable(),
  estimate: zBriefStatus.shape.estimate,
});
export type NotesMinutesStatus = z.infer<typeof zNotesMinutesStatus>;

export const zNotesMinutesDecision = z.strictObject({
  text: z.string().min(1).max(RESULT_DECISION_MAX),
  noteLine: z.number().int().min(1).max(NOTES_MINUTES_LINES_MAX),
});
export type NotesMinutesDecision = z.infer<typeof zNotesMinutesDecision>;

export const zNotesMinutesItem = z.strictObject({
  title: z.string().min(1).max(ITEM_TITLE_MAX),
  who: z.string().max(ITEM_TEXT_MAX),
  when: z.string().max(ITEM_TEXT_MAX),
  noteLine: z.number().int().min(1).max(NOTES_MINUTES_LINES_MAX),
});
export type NotesMinutesItem = z.infer<typeof zNotesMinutesItem>;

export const zNotesMinutesAnswer = z.strictObject({
  state: z.enum(['drafted', 'none', 'failed']),
  // The run whose stored proposal the apply copies (#5884); null when the run stored nothing to copy (nothing drafted, or it failed).
  runId: zId.nullable(),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  summary: z.string().max(NOTES_MINUTES_SUMMARY_MAX),
  decisions: z.array(zNotesMinutesDecision).max(NOTES_MINUTES_DECISIONS_MAX),
  items: z.array(zNotesMinutesItem).max(NOTES_MINUTES_ITEMS_MAX),
  dropped: z.number().int().min(0).max(1000),
});
export type NotesMinutesAnswer = z.infer<typeof zNotesMinutesAnswer>;

export const zNotesMinutesFacts = z.strictObject({
  meetingId: zId,
  language: zMeetingLanguage,
  // A line of the notes is capped in code points, like the notes themselves (#5785): max(2x) bounds the UTF-16 length cheaply, the refine counts the characters.
  noteLines: z.array(z.string().min(1).max(NOTES_BODY_MAX * 2).refine((line) => [...line].length <= NOTES_BODY_MAX)).min(1).max(NOTES_MINUTES_LINES_MAX),
  attendees: z.array(z.string().min(1).max(ITEM_TEXT_MAX)).max(100),
  glossary: z.array(z.string().min(1).max(120)).max(200),
  // A fingerprint of the numbered lines the model is shown (#5884): the run stores it with its proposal and the apply refuses a proposal whose notes changed since.
  notesHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type NotesMinutesFacts = z.infer<typeof zNotesMinutesFacts>;

export const zNotesMinutesStarted = z.strictObject({
  meetingId: zId,
  runId: zId,
});
export type NotesMinutesStarted = z.infer<typeof zNotesMinutesStarted>;

// What a finished run keeps for the recorder's click (#5884): the checked proposal itself, in the run's private result (the row is sealed to its member), and the fingerprint of the
// notes it was written from. The apply copies THIS, never text the browser sends; the screen shows the same proposal from the run's answer.
export const zNotesMinutesResult = z.strictObject({
  v: z.literal(2),
  summary: z.string().max(NOTES_MINUTES_SUMMARY_MAX),
  decisions: z.array(zNotesMinutesDecision).max(NOTES_MINUTES_DECISIONS_MAX),
  items: z.array(zNotesMinutesItem).max(NOTES_MINUTES_ITEMS_MAX),
  dropped: z.number().int().min(0).max(1000),
  noteLines: z.number().int().min(0).max(NOTES_MINUTES_LINES_MAX),
  notesHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type NotesMinutesResult = z.infer<typeof zNotesMinutesResult>;

// The recorder's click on a finished run's proposal (#5787, #5789, #5884): the run's id only, one command, one transaction. `replace` is the recorder's confirmation that a draft of
// their own may be replaced; without it such a draft blocks the apply (DRAFT_EXISTS, whose details carry `draftVersion`). A replace sends that `draftVersion` back, and a draft that
// changed since (DRAFT_CHANGED, with the new version) is not overwritten.
export const zNotesMinutesApply = z.strictObject({
  meetingId: zId,
  runId: zId,
  replace: z.boolean().default(false),
  draftVersion: z.string().max(64).optional(),
});
export type NotesMinutesApply = z.infer<typeof zNotesMinutesApply>;

export const zNotesMinutesApplied = z.strictObject({
  meetingId: zId,
  decisions: z.number().int().min(0),
  items: z.number().int().min(0),
  // True when a draft of the recorder's own was replaced (they confirmed it).
  replaced: z.boolean(),
  // True when this exact proposal was already in the draft (a retry): nothing was written again.
  alreadyApplied: z.boolean(),
});
export type NotesMinutesApplied = z.infer<typeof zNotesMinutesApplied>;
