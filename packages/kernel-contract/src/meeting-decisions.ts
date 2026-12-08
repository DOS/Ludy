// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (Meetings #6257). Slice 1 reads the decisions of the PUBLISHED minutes the caller can read, newest meeting first, as a page of the Meetings app.
// Slice 2 ("Hỏi Vy về các quyết định") reuses the grounded ask (`meetings.ask` feature) over the published decisions the caller reads, with optional register scope filters. Nothing is stored or
// copied: every row is read at the time of the question from `ludy_meetings.meeting_result` (stage published) under the caller's own row security, so an attendees-only meeting the caller does not read is not a row, a
// redacted line shows its redaction mark, and an erased or deleted meeting is simply gone. No model is used for the register list, so the page works with AI off.
//
//   meetings.decisions.list       one page of decisions with the filters (series, linked deal, linked project, date range, text), and the series the caller can filter by.
//   meetings.decisions.ask_lines  the matching or recent published decisions for a question, read under caller RLS (sensitive read, input hashed in audit).
//   meetings.decisions.ask        the member's own Vy answering a question across those decisions, citing each sentence back to its decision's meeting.
//
// The text filter is folded the way search folds (case and Vietnamese marks). The read is a sensitive one (like meetings.result.get and meetings.ask.lines): its audit row holds a hash of the input, never the words typed.
import { z } from 'zod';
import { ASK_HITS_MAX, ASK_LINES_MAX, ASK_QUESTION_MAX, ASK_QUESTION_MIN, ASK_SENTENCES_MAX, ASK_STATES, zAskSentence } from './meeting-ask.ts';
import { zId } from './schemas.ts';

export const DECISIONS_PAGE_DEFAULT = 30;
export const DECISIONS_PAGE_MAX = 50;
// How far a page can be moved: the register is a page to read, not an export.
export const DECISIONS_OFFSET_MAX = 1000;
export const DECISIONS_SERIES_MAX = 30;
// How many linked deals and projects are offered as filters (the newest meetings' first).
export const DECISIONS_LINKS_MAX = 10;
// The words of a typed search that are used (a ninth is ignored: the screen says so).
export const DECISIONS_WORDS_MAX = 8;
export const DECISION_TEXT_MAX = 500;

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
// A day that is on the calendar (2026-02-31 matches the form and is not a day): the database would refuse it with an error, so it is refused here.
const onCalendar = (v: string): boolean => {
  const at = Date.parse(`${v}T00:00:00Z`);
  // A check runs even when the form check before it failed, so a form that is no date at all ("2026-13-01") must not throw here.
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === v;
};
const zDay = z.string().regex(DAY_RE).refine(onCalendar, 'a day on the calendar');

const scopeFields = {
  seriesId: zId.optional(),
  dealId: zId.optional(),
  projectId: zId.optional(),
  // The day the meeting was held, in Vietnam, both ends included.
  from: zDay.optional(),
  to: zDay.optional(),
};
const validDateOrder = (v: { from?: string | undefined; to?: string | undefined }): boolean =>
  v.from === undefined || v.to === undefined || v.from <= v.to;
const dateOrderIssue = { message: 'from is not after to', path: ['to'] };

export const zDecisionRegisterInput = z
  .strictObject({
    // Words of the decision, folded as search folds. Empty or only spaces behaves as unset.
    q: z
      .string()
      .trim()
      .max(200)
      .refine((v) => !v.includes('\u0000'), 'Control character NUL is not allowed')
      .optional(),
    ...scopeFields,
    limit: z.number().int().min(1).max(DECISIONS_PAGE_MAX).optional(),
    offset: z.number().int().min(0).max(DECISIONS_OFFSET_MAX).optional(),
  })
  .refine(validDateOrder, dateOrderIssue);
export type DecisionRegisterInput = z.infer<typeof zDecisionRegisterInput>;

export const zDecisionAskInput = z
  .strictObject({
    question: z
      .string()
      .trim()
      .min(ASK_QUESTION_MIN)
      .max(ASK_QUESTION_MAX)
      .refine((v) => !v.includes('\u0000'), 'Control character NUL is not allowed'),
    ...scopeFields,
  })
  .refine(validDateOrder, dateOrderIssue);
export type DecisionAskInput = z.infer<typeof zDecisionAskInput>;

export const zDecisionRegisterRow = z.strictObject({
  meetingId: zId,
  meetingTitle: z.string(),
  // The moment the meeting was held (started, or created for one with no start), and its day in Vietnam.
  heldAt: z.string(),
  heldOn: zDay,
  seriesId: zId.nullable(),
  // The place of the decision in the minutes (1 is the first), so a row has a stable key and the reader can find it.
  position: z.number().int().min(1).max(50),
  text: z.string().max(DECISION_TEXT_MAX),
});
export type DecisionRegisterRow = z.infer<typeof zDecisionRegisterRow>;

export const zDecisionRegisterSeries = z.strictObject({
  seriesId: zId,
  // The title of the newest meeting of the series that the caller reads, which names it (no series has a name of its own), and how many such meetings have decisions.
  title: z.string(),
  meetings: z.number().int().min(1),
});

export const zDecisionRegisterOption = z.strictObject({
  id: zId,
  name: z.string(),
});
export type DecisionRegisterOption = z.infer<typeof zDecisionRegisterOption>;

export const zDecisionRegister = z.strictObject({
  rows: z.array(zDecisionRegisterRow).max(DECISIONS_PAGE_MAX),
  hasMore: z.boolean(),
  // The series the caller can filter by: the ones of the meetings they read that have published decisions (the same for every filter, so a chosen series stays in the list).
  series: z.array(zDecisionRegisterSeries).max(DECISIONS_SERIES_MAX),
  // The deals and projects linked to those meetings, as ids (the app names them through CRM and Projects): the ones the caller can filter by, newest meeting first.
  deals: z.array(zId).max(DECISIONS_LINKS_MAX),
  projects: z.array(zId).max(DECISIONS_LINKS_MAX),
  // Resolved display options for the linked deals and projects the caller can read (empty when the module is off or none are accessible).
  dealOptions: z.array(zDecisionRegisterOption).max(DECISIONS_LINKS_MAX).default([]),
  projectOptions: z.array(zDecisionRegisterOption).max(DECISIONS_LINKS_MAX).default([]),
  // The series of the rows of this page that the list above (the newest DECISIONS_SERIES_MAX) does not hold, named the same way, present only when there are some: a card always shows its series (#7571).
  rowSeries: z.array(zDecisionRegisterSeries).max(DECISIONS_PAGE_MAX).optional(),
  // Present (true) only when more decisions match than the pages reach (the offset cap): the screen says to narrow the filters (#7574).
  capped: z.literal(true).optional(),
});
export type DecisionRegister = z.infer<typeof zDecisionRegister>;

export const zDecisionAskAnswer = z.strictObject({
  state: z.enum(ASK_STATES),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  sentences: z.array(zAskSentence).max(ASK_SENTENCES_MAX),
  sources: z.array(zDecisionRegisterRow).max(ASK_LINES_MAX),
  hits: z.array(zDecisionRegisterRow).max(ASK_HITS_MAX),
  dropped: z.number().int().min(0).max(100),
});
export type DecisionAskAnswer = z.infer<typeof zDecisionAskAnswer>;

export const zDecisionAskLines = z.strictObject({
  lines: z.array(zDecisionRegisterRow).max(ASK_LINES_MAX),
});
export type DecisionAskLines = z.infer<typeof zDecisionAskLines>;
