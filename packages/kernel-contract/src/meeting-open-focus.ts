// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab of the meetings page (#8899, plan docs/plan/meetings.md). One click has the caller's own Vy pick at most five of the open action items the caller already reads
// (`meetings.action_item.open_list`: the first 50 rows in its own order, under the caller's row security, with the filters the tab shows), each with a one-line reason built from the row's own facts: overdue, due
// this week, not given to anyone yet. Nothing is stored or sent: the answer goes back to the caller's browser and the run's result row holds counts only.
//
// The core needs no model. Code puts the rows in an order (overdue first, then the nearest due date, then the ones nobody holds) and shows the first five; that order is what the button shows with AI off or the budget
// spent, and when no pick of Vy's survives the checks (packages/agent member-vy/meeting-open-focus.ts). A row that holds a contact detail (a flag on the title, or a link, an address or a phone number in its title,
// owner or due text: the one rule `holdsContactDetail`) is never given to the model, though the code order may show it to the person who reads it anyway.
//
// This file holds the shapes and the pure code both sides use (the model call is in packages/agent, the panel in apps/app). No model call, database or network access here.
import { z } from 'zod';
import { holdsContactDetail } from './contact-detail.ts';
import { zAskStatus } from './meeting-ask.ts';
import { factsHeldBack } from './meeting-fact-guard.ts';
import { zOpenActionItemsInput, type OpenActionItemRow } from './meetings.ts';
import { zId } from './schemas.ts';

// The rows read, in the list's own order: the same first 50 the model may see and the code order ranks.
export const OPEN_FOCUS_ROWS_MAX = 50;
export const OPEN_FOCUS_PICKS_MAX = 5;
export const OPEN_FOCUS_REASON_CHARS_MAX = 160;
const TITLE_CHARS = 300;

// The tab's own filters (owner, entity, overdue only, search words) without the paging: the picks are made among the rows the person is looking at the top of.
export const zOpenFocusAsk = zOpenActionItemsInput.omit({ limit: true, offset: true });
export type OpenFocusAsk = z.infer<typeof zOpenFocusAsk>;

// Whether Vy may be used now and why not (the same answer as for asking across meetings). The button shows with AI off too: the code order works without it.
export const zOpenFocusStatus = zAskStatus;
export type OpenFocusStatus = z.infer<typeof zOpenFocusStatus>;

// One pick as the panel shows it: the row's own facts (never a person's contact detail Vy was not given), and Vy's reason when Vy made the pick; null in the code order.
export const zOpenFocusPick = z.strictObject({
  id: zId,
  meetingId: zId,
  meetingTitle: z.string(),
  heldAt: z.string(),
  title: z.string(),
  whenDate: z.string().nullable(),
  overdue: z.boolean(),
  assigned: z.boolean(),
  reason: z.string().min(1).max(OPEN_FOCUS_REASON_CHARS_MAX).nullable(),
});
export type OpenFocusPick = z.infer<typeof zOpenFocusPick>;

export const OPEN_FOCUS_BY = ['vy', 'rules'] as const;
// Why the order is code's and not Vy's: the deployment's switch (`off`), the member may not work with Vy (`forbidden`), a kill switch holds AI (`paused`), the budget is spent (`budget`), Vy is busy (`busy`), the call
// failed or was refused (`failed`), or no pick of Vy's held up (`unusable`). Null for Vy's own picks, and for an empty list.
export const OPEN_FOCUS_WHY = ['off', 'forbidden', 'paused', 'budget', 'busy', 'failed', 'unusable'] as const;
export type OpenFocusWhy = (typeof OPEN_FOCUS_WHY)[number];

export const zOpenFocusAnswer = z.strictObject({
  by: z.enum(OPEN_FOCUS_BY),
  why: z.enum(OPEN_FOCUS_WHY).nullable(),
  picks: z.array(zOpenFocusPick).max(OPEN_FOCUS_PICKS_MAX),
  // How many open rows were read (at most OPEN_FOCUS_ROWS_MAX) and how many of them Vy was given (the ones with no contact detail).
  rows: z.number().int().min(0).max(OPEN_FOCUS_ROWS_MAX),
  offered: z.number().int().min(0).max(OPEN_FOCUS_ROWS_MAX),
  // True when the tab holds more open rows than were read: the picks come from the first rows only.
  more: z.boolean(),
  // How many of Vy's picks code removed (a count, never a pick).
  dropped: z.number().int().min(0).max(100),
});
export type OpenFocusAnswer = z.infer<typeof zOpenFocusAnswer>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The pure code both sides use
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// The text as the model would be given it: on one line (a no-break space, a zero-width space and the like become a plain space), in NFKC (a full-width digit becomes the digit). A contact detail that only shows once
// the text is flattened ("0901" and a no-break space and "234 567") must be found before it is sent, so the contact rule reads this form as well as the text as stored.
const sentForm = (value: string): string => openFocusFlat(value).normalize('NFKC');
const holdsContact = (value: string): boolean => holdsContactDetail(value) || holdsContactDetail(sentForm(value));

/**
 * Whether a row may be given to the model: no flag on its title, and no link, email address or phone number in its title, owner or due text, read as stored and read as it would be sent (flattened, NFKC), so a no-break
 * or zero-width space inside a number cannot hide it.
 */
export function openFocusEligible(row: Pick<OpenActionItemRow, 'flags' | 'title' | 'who' | 'when'>): boolean {
  return !row.flags.includes('contact_in_title') && !holdsContact(row.title) && !holdsContact(row.who) && !holdsContact(row.when);
}

export type OpenFocusDue = 'overdue' | 'this_week' | 'later' | 'none';

const dayNumber = (date: string): number => {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
};

/**
 * Where a row stands against `today` (a Vietnam calendar day, YYYY-MM-DD): `overdue` (the list says so, or its day is before today), `this_week` (today or one of the next six days), `later`, or `none` (no day).
 */
export function openFocusDue(row: Pick<OpenActionItemRow, 'overdue' | 'whenDate'>, today: string): OpenFocusDue {
  if (row.whenDate === null) return row.overdue ? 'overdue' : 'none';
  const days = dayNumber(row.whenDate) - dayNumber(today);
  if (row.overdue || days < 0) return 'overdue';
  return days <= 6 ? 'this_week' : 'later';
}

/** A row's text on one line, no control character, at most TITLE_CHARS characters. */
export const openFocusFlat = (value: string): string => Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()).slice(0, TITLE_CHARS).join('');

export interface OpenFocusLine {
  // Counting from 1: the number a pick names.
  n: number;
  id: string;
  title: string;
  due: string | null;
  state: OpenFocusDue;
  assigned: boolean;
}

/**
 * The rows Vy is given, numbered from 1 in the list's own order: of the first OPEN_FOCUS_ROWS_MAX rows, those that pass `openFocusEligible` and whose title makes no contact detail with its neighbours. A pick names a number, and the route maps it back to the row it numbered, so a
 * pick can only be a row the caller reads. Only the title, the day, where the row stands and whether anyone holds it are given: no owner or due text, no meeting, no link, no person.
 */
export function openFocusLines(rows: readonly OpenActionItemRow[], today: string): OpenFocusLine[] {
  const first = rows.slice(0, OPEN_FOCUS_ROWS_MAX);
  // A number or an address broken over two or three neighbouring titles reads whole once the model puts them together (#9110): the shared guard reads the titles in the list's order, a row kept out for another
  // reason (a flag, an owner or a due text that holds a contact detail) counting as held back, so the two sides of it are neighbours too.
  // The guard reads the exact form that is sent (`openFocusFlat`, the title cut at TITLE_CHARS).
  const held = factsHeldBack(first.map((row) => row.title), {}, { alsoHeld: first.map((row) => !openFocusEligible(row)), shown: openFocusFlat });
  const eligible = first.filter((_row, index) => held[index] !== true);
  return eligible
    .map((row, index) => ({ n: index + 1, id: row.id, title: openFocusFlat(row.title), due: row.whenDate, state: openFocusDue(row, today), assigned: row.assigned }));
}

/** One row as a pick, with Vy's reason (or none for the code order). */
export function openFocusPickOf(row: OpenActionItemRow, reason: string | null): OpenFocusPick {
  return {
    id: row.id,
    meetingId: row.meetingId,
    meetingTitle: row.meetingTitle,
    heldAt: row.heldAt,
    title: row.title,
    whenDate: row.whenDate,
    overdue: row.overdue,
    assigned: row.assigned,
    reason,
  };
}

/**
 * The code order of the first OPEN_FOCUS_ROWS_MAX rows: overdue first (the longest overdue first), then the nearest due date, then the rows with no date; at every step a row nobody holds comes before one somebody
 * holds, and rows that still tie keep the list's order. The first OPEN_FOCUS_PICKS_MAX are the fallback the button shows with AI off. Pure; the rows are not changed.
 */
export function openFocusRanked(rows: readonly OpenActionItemRow[], today: string): OpenActionItemRow[] {
  const group = (row: OpenActionItemRow): number => {
    const due = openFocusDue(row, today);
    return due === 'overdue' ? 0 : due === 'none' ? 2 : 1;
  };
  return rows
    .slice(0, OPEN_FOCUS_ROWS_MAX)
    .map((row, index) => ({ row, index, group: group(row) }))
    .sort((a, b) => {
      if (a.group !== b.group) return a.group - b.group;
      const aDue = a.row.whenDate ?? '';
      const bDue = b.row.whenDate ?? '';
      if (aDue !== bDue) return aDue < bDue ? -1 : 1;
      if (a.row.assigned !== b.row.assigned) return a.row.assigned ? 1 : -1;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

/** The code-built top five: the first OPEN_FOCUS_PICKS_MAX of `openFocusRanked`, with no reason. */
export function openFocusFallback(rows: readonly OpenActionItemRow[], today: string): OpenFocusPick[] {
  return openFocusRanked(rows, today)
    .slice(0, OPEN_FOCUS_PICKS_MAX)
    .map((row) => openFocusPickOf(row, null));
}
