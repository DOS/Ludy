// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (Meetings #6257, slice 1). A read of the decisions of the PUBLISHED minutes the caller can read, newest meeting first, as a page of the Meetings app. Nothing is stored or
// copied: every row is read at the time of the question from `ludy_meetings.meeting_result` (stage published) under the caller's own row security, so an attendees-only meeting the caller does not read is not a row, a
// redacted line shows its redaction mark, and an erased or deleted meeting is simply gone. No model is used, so the page works with AI off.
//
//   meetings.decisions.list   one page of decisions with the filters (series, linked deal, linked project, date range, text), and the series the caller can filter by.
//
// The text filter is folded the way search folds (case and Vietnamese marks). The read is a sensitive one (like meetings.result.get and meetings.ask.lines): its audit row holds a hash of the input, never the words typed.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const DECISIONS_PAGE_DEFAULT = 30;
export const DECISIONS_PAGE_MAX = 50;
// How far a page can be moved: the register is a page to read, not an export.
export const DECISIONS_OFFSET_MAX = 1000;
export const DECISIONS_SERIES_MAX = 30;
// How many linked deals and projects are offered as filters (the newest meetings' first).
export const DECISIONS_LINKS_MAX = 10;
export const DECISION_TEXT_MAX = 500;

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
// A day that is on the calendar (2026-02-31 matches the form and is not a day): the database would refuse it with an error, so it is refused here.
const onCalendar = (v: string): boolean => {
  const at = Date.parse(`${v}T00:00:00Z`);
  // A check runs even when the form check before it failed, so a form that is no date at all ("2026-13-01") must not throw here.
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === v;
};
const zDay = z.string().regex(DAY_RE).refine(onCalendar, 'a day on the calendar');

export const zDecisionRegisterInput = z
  .strictObject({
    // Words of the decision, folded as search folds. Empty or only spaces behaves as unset.
    q: z
      .string()
      .trim()
      .max(200)
      .refine((v) => !v.includes('\u0000'), 'Control character NUL is not allowed')
      .optional(),
    seriesId: zId.optional(),
    dealId: zId.optional(),
    projectId: zId.optional(),
    // The day the meeting was held, in Vietnam, both ends included.
    from: zDay.optional(),
    to: zDay.optional(),
    limit: z.number().int().min(1).max(DECISIONS_PAGE_MAX).optional(),
    offset: z.number().int().min(0).max(DECISIONS_OFFSET_MAX).optional(),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, { message: 'from is not after to', path: ['to'] });
export type DecisionRegisterInput = z.infer<typeof zDecisionRegisterInput>;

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

export const zDecisionRegister = z.strictObject({
  rows: z.array(zDecisionRegisterRow).max(DECISIONS_PAGE_MAX),
  hasMore: z.boolean(),
  // The series the caller can filter by: the ones of the meetings they read that have published decisions (the same for every filter, so a chosen series stays in the list).
  series: z.array(zDecisionRegisterSeries).max(DECISIONS_SERIES_MAX),
  // The deals and projects linked to those meetings, as ids (the app names them through CRM and Projects): the ones the caller can filter by, newest meeting first.
  deals: z.array(zId).max(DECISIONS_LINKS_MAX),
  projects: z.array(zId).max(DECISIONS_LINKS_MAX),
});
export type DecisionRegister = z.infer<typeof zDecisionRegister>;
