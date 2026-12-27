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

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const DAY_MS = 86_400_000;
const MAX_FLAGS_SCAN = 256;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function readProp(target: unknown, key: string): { ok: true; value: unknown } | { ok: false } {
  if (!isRecord(target)) return { ok: false };
  try {
    return { ok: true, value: target[key] };
  } catch {
    return { ok: false };
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Hermes-safe whitespace classifier (ASCII whitespace, C1 NEL, Unicode Zs/Zl/Zp).
function isWhitespaceCode(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0x80) return false;
  return (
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

function isNonWhitespaceControl(code: number): boolean {
  return (code < 0x20 && (code < 0x09 || code > 0x0d)) || (code >= 0x7f && code <= 0x9f && code !== 0x85);
}

// Hermes-safe classifier for zero-width, BiDi, invisible filler, and tag format characters.
// Stripped instead of turned into spaces so invisible chars inside an email/URL/phone cannot bypass `holdsContact`.
function isStrippedInvisibleCode(code: number): boolean {
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x0591 && code <= 0x05bd) ||
    code === 0x05bf ||
    code === 0x05c1 ||
    code === 0x05c2 ||
    code === 0x05c4 ||
    code === 0x05c5 ||
    code === 0x05c7 ||
    (code >= 0x0610 && code <= 0x061a) ||
    (code >= 0x064b && code <= 0x065f) ||
    code === 0x0670 ||
    (code >= 0x06d6 && code <= 0x06dc) ||
    (code >= 0x06df && code <= 0x06e4) ||
    code === 0x06e7 ||
    code === 0x06e8 ||
    (code >= 0x06ea && code <= 0x06ed) ||
    code === 0x0e31 ||
    (code >= 0x0e34 && code <= 0x0e3a) ||
    (code >= 0x0e47 && code <= 0x0e4e) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

// Untruncated Hermes-safe flattening: strips invisible fillers/BiDi/non-whitespace controls/lone surrogates,
// collapses Unicode whitespace/line/paragraph separators to single ASCII spaces, trims, and normalizes NFC.
function sanitizeOpenFocusText(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  let needSpace = false;
  let hasOutput = false;
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (isHighSurrogate(unit)) {
      if (i + 1 < value.length) {
        const low = value.charCodeAt(i + 1);
        if (isLowSurrogate(low)) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          i += 1;
          if (isStrippedInvisibleCode(cp)) continue;
          if (needSpace) {
            out += ' ';
            needSpace = false;
          }
          out += value.slice(i - 1, i + 1);
          hasOutput = true;
        }
      }
      continue;
    }
    if (isLowSurrogate(unit)) continue;
    if (isWhitespaceCode(unit)) {
      if (hasOutput) needSpace = true;
      continue;
    }
    if (isNonWhitespaceControl(unit) || isStrippedInvisibleCode(unit)) continue;
    if (needSpace) {
      out += ' ';
      needSpace = false;
    }
    out += value[i] as string;
    hasOutput = true;
  }
  return out.normalize('NFC');
}

function sliceCodePointsSafe(nfcText: string, maxChars: number): string {
  if (maxChars <= 0 || nfcText.length === 0) return '';
  const chars = Array.from(nfcText);
  if (chars.length <= maxChars) return nfcText;
  let end = maxChars;
  const nextCp = chars[end]?.codePointAt(0) ?? -1;
  if (isCombiningMarkCode(nextCp)) {
    while (end > 0) {
      const prevCp = chars[end - 1]?.codePointAt(0) ?? -1;
      end -= 1;
      if (!isCombiningMarkCode(prevCp)) break;
    }
  }
  while (end > 0 && chars[end - 1] === ' ') end -= 1;
  return chars.slice(0, end).join('');
}

// Check raw text, untruncated stripped/collapsed NFC form, untruncated NFKC form, and the sliced sent form (when truncated)
// so invisible fillers, full-width characters, or contacts past TITLE_CHARS can never slip past `openFocusEligible`.
const holdsContact = (value: string): boolean => {
  if (typeof value !== 'string') return true;
  if (holdsContactDetail(value)) return true;
  const clean = sanitizeOpenFocusText(value);
  if (clean !== value && holdsContactDetail(clean)) return true;
  const nfkc = clean.normalize('NFKC');
  if (nfkc !== clean && holdsContactDetail(nfkc)) return true;
  const flat = sliceCodePointsSafe(clean, TITLE_CHARS);
  if (flat !== clean) {
    if (holdsContactDetail(flat)) return true;
    const flatNfkc = flat.normalize('NFKC');
    if (flatNfkc !== flat && flatNfkc !== nfkc && holdsContactDetail(flatNfkc)) return true;
  }
  return false;
};

// Reads and validates eligibility fields once so a stateful getter cannot return clean text on the check and PII on the emit.
// Also returns the title (when readable as a string) even on an ineligible row so the neighbour guard can still see digit boundaries beside a held row (#9110).
function inspectEligibleTitle(row: unknown): { ok: true; title: string } | { ok: false; rawTitle: string } {
  const titleProp = readProp(row, 'title');
  const rawTitle = titleProp.ok && typeof titleProp.value === 'string' ? titleProp.value : '';

  const flagsProp = readProp(row, 'flags');
  if (!flagsProp.ok || !safeIsArray(flagsProp.value)) return { ok: false, rawTitle };
  let flagsLen: number;
  try {
    flagsLen = flagsProp.value.length;
  } catch {
    return { ok: false, rawTitle };
  }
  if (typeof flagsLen !== 'number' || !Number.isFinite(flagsLen) || flagsLen < 0 || flagsLen > MAX_FLAGS_SCAN) return { ok: false, rawTitle };
  const limit = Math.floor(flagsLen);
  for (let i = 0; i < limit; i += 1) {
    let flag: unknown;
    try {
      flag = flagsProp.value[i];
    } catch {
      return { ok: false, rawTitle };
    }
    if (flag === 'contact_in_title') return { ok: false, rawTitle };
  }

  const whoProp = readProp(row, 'who');
  const whenProp = readProp(row, 'when');
  if (
    !titleProp.ok ||
    !whoProp.ok ||
    !whenProp.ok ||
    typeof titleProp.value !== 'string' ||
    typeof whoProp.value !== 'string' ||
    typeof whenProp.value !== 'string'
  ) {
    return { ok: false, rawTitle };
  }
  if (holdsContact(titleProp.value) || holdsContact(whoProp.value) || holdsContact(whenProp.value)) return { ok: false, rawTitle };
  return { ok: true, title: titleProp.value };
}

/**
 * Whether a row may be given to the model: no flag on its title, and no link, email address or phone number in its title, owner or due text, read as stored and read as it would be sent (stripped, flattened, NFKC, untruncated),
 * so a no-break, zero-width or BiDi character inside a contact detail cannot hide it. Fails closed on malformed rows or throwing getters.
 */
export function openFocusEligible(row: Pick<OpenActionItemRow, 'flags' | 'title' | 'who' | 'when'>): boolean {
  return inspectEligibleTitle(row).ok;
}

export type OpenFocusDue = 'overdue' | 'this_week' | 'later' | 'none';

function parseGregorianDayNumber(date: unknown): number | null {
  if (typeof date !== 'string' || !DAY_RE.test(date)) return null;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  const at = probe.getTime();
  if (!Number.isFinite(at)) return null;
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return Math.floor(at / DAY_MS);
}

/**
 * Where a row stands against `today` (a Vietnam calendar day, YYYY-MM-DD): `overdue` (the list says so, or its valid day is before today), `this_week` (today or one of the next six days), `later`, or `none` (no valid day).
 */
export function openFocusDue(row: Pick<OpenActionItemRow, 'overdue' | 'whenDate'>, today: string): OpenFocusDue {
  const overdueProp = readProp(row, 'overdue');
  const overdue = overdueProp.ok && overdueProp.value === true;
  if (overdue) return 'overdue';
  const whenDateProp = readProp(row, 'whenDate');
  if (!whenDateProp.ok || typeof whenDateProp.value !== 'string') return 'none';
  const whenDay = parseGregorianDayNumber(whenDateProp.value);
  const todayDay = parseGregorianDayNumber(today);
  if (whenDay === null || todayDay === null) return 'none';
  const days = whenDay - todayDay;
  if (days < 0) return 'overdue';
  return days <= 6 ? 'this_week' : 'later';
}

/** A row's text on one line, invisible fillers/controls/lone surrogates stripped, normalized NFC, at most TITLE_CHARS characters. */
export const openFocusFlat = (value: string): string => sliceCodePointsSafe(sanitizeOpenFocusText(value), TITLE_CHARS);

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
 * The rows Vy is given, numbered from 1 in the list's own order: of the first OPEN_FOCUS_ROWS_MAX rows, those that pass `openFocusEligible` and hold no contact detail across neighbouring titles
 * (via `factsHeldBack`, with ineligible rows marked `alsoHeld` so dropped rows make their sides neighbours; #9110). A pick names a number, and the route maps it back to the row it numbered, so a
 * pick can only be a row the caller reads. Only the title, the day, where the row stands and whether anyone holds it are given: no owner or due text, no meeting, no link, no person.
 */
export function openFocusLines(rows: readonly OpenActionItemRow[], today: string): OpenFocusLine[] {
  if (!safeIsArray(rows)) return [];
  let len: number;
  try {
    len = rows.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return [];

  const limit = Math.min(Math.floor(len), OPEN_FOCUS_ROWS_MAX);
  const inspected: Array<
    | { eligible: true; rawTitle: string; id: string; title: string; due: string | null; state: OpenFocusDue; assigned: boolean }
    | { eligible: false; rawTitle: string }
  > = [];
  for (let i = 0; i < limit; i += 1) {
    let row: unknown;
    try {
      row = rows[i];
    } catch {
      inspected.push({ eligible: false, rawTitle: '' });
      continue;
    }
    const check = inspectEligibleTitle(row);
    if (!check.ok) {
      inspected.push({ eligible: false, rawTitle: check.rawTitle });
      continue;
    }

    const idProp = readProp(row, 'id');
    const whenDateProp = readProp(row, 'whenDate');
    const overdueProp = readProp(row, 'overdue');
    const assignedProp = readProp(row, 'assigned');
    if (
      !idProp.ok ||
      !whenDateProp.ok ||
      !overdueProp.ok ||
      !assignedProp.ok ||
      typeof idProp.value !== 'string' ||
      (whenDateProp.value !== null && typeof whenDateProp.value !== 'string') ||
      typeof overdueProp.value !== 'boolean' ||
      typeof assignedProp.value !== 'boolean'
    ) {
      inspected.push({ eligible: false, rawTitle: check.title });
      continue;
    }

    const validDue = typeof whenDateProp.value === 'string' && parseGregorianDayNumber(whenDateProp.value) !== null ? whenDateProp.value : null;
    const state = openFocusDue({ overdue: overdueProp.value, whenDate: validDue }, today);
    inspected.push({
      eligible: true,
      rawTitle: check.title,
      id: idProp.value,
      title: openFocusFlat(check.title),
      due: validDue,
      state,
      assigned: assignedProp.value,
    });
  }

  // Prefix a leading space on non-empty raw titles so the pre-#9138 glued floor never turns ordinary sentence boundaries
  // ("Đã chốt xong." + "Ai phụ trách?") into false domains, while trimmed/spaced/sequence passes still catch every split contact (#9110).
  const held = factsHeldBack(
    inspected.map((entry) => (entry.rawTitle === '' ? '' : ` ${entry.rawTitle}`)),
    {},
    {
      alsoHeld: inspected.map((entry) => !entry.eligible),
      shown: (_text, index) => {
        const entry = inspected[index];
        if (!entry) return '';
        return entry.eligible ? entry.title : openFocusFlat(entry.rawTitle);
      },
    },
  );

  const lines: OpenFocusLine[] = [];
  for (let i = 0; i < inspected.length; i += 1) {
    const entry = inspected[i];
    if (!entry || !entry.eligible || held[i] === true) continue;
    lines.push({
      n: lines.length + 1,
      id: entry.id,
      title: entry.title,
      due: entry.due,
      state: entry.state,
      assigned: entry.assigned,
    });
  }
  return lines;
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

function safePickOf(row: unknown, reason: string | null): OpenFocusPick | null {
  const idProp = readProp(row, 'id');
  const meetingIdProp = readProp(row, 'meetingId');
  const meetingTitleProp = readProp(row, 'meetingTitle');
  const heldAtProp = readProp(row, 'heldAt');
  const titleProp = readProp(row, 'title');
  const whenDateProp = readProp(row, 'whenDate');
  const overdueProp = readProp(row, 'overdue');
  const assignedProp = readProp(row, 'assigned');
  if (
    !idProp.ok ||
    !meetingIdProp.ok ||
    !meetingTitleProp.ok ||
    !heldAtProp.ok ||
    !titleProp.ok ||
    !whenDateProp.ok ||
    !overdueProp.ok ||
    !assignedProp.ok ||
    typeof idProp.value !== 'string' ||
    typeof meetingIdProp.value !== 'string' ||
    typeof meetingTitleProp.value !== 'string' ||
    typeof heldAtProp.value !== 'string' ||
    typeof titleProp.value !== 'string' ||
    (whenDateProp.value !== null && typeof whenDateProp.value !== 'string') ||
    typeof overdueProp.value !== 'boolean' ||
    typeof assignedProp.value !== 'boolean'
  ) {
    return null;
  }
  return {
    id: idProp.value,
    meetingId: meetingIdProp.value,
    meetingTitle: meetingTitleProp.value,
    heldAt: heldAtProp.value,
    title: titleProp.value,
    whenDate: whenDateProp.value,
    overdue: overdueProp.value,
    assigned: assignedProp.value,
    reason,
  };
}

/**
 * The code order of the first OPEN_FOCUS_ROWS_MAX rows: overdue first (the longest overdue first), then the nearest due date, then the rows with no date; at every step a row nobody holds comes before one somebody
 * holds, and rows that still tie keep the list's order. The first OPEN_FOCUS_PICKS_MAX are the fallback the button shows with AI off. Pure; the rows are not changed.
 */
export function openFocusRanked(rows: readonly OpenActionItemRow[], today: string): OpenActionItemRow[] {
  if (!safeIsArray(rows)) return [];
  let len: number;
  try {
    len = rows.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return [];

  const limit = Math.min(Math.floor(len), OPEN_FOCUS_ROWS_MAX);
  const entries: Array<{ row: OpenActionItemRow; index: number; group: number; dueKey: string; assigned: boolean }> = [];
  for (let i = 0; i < limit; i += 1) {
    let row: unknown;
    try {
      row = rows[i];
    } catch {
      continue;
    }
    const overdueProp = readProp(row, 'overdue');
    const whenDateProp = readProp(row, 'whenDate');
    const assignedProp = readProp(row, 'assigned');
    if (
      !overdueProp.ok ||
      !whenDateProp.ok ||
      !assignedProp.ok ||
      typeof overdueProp.value !== 'boolean' ||
      (whenDateProp.value !== null && typeof whenDateProp.value !== 'string') ||
      typeof assignedProp.value !== 'boolean'
    ) {
      continue;
    }
    const validDue = typeof whenDateProp.value === 'string' && parseGregorianDayNumber(whenDateProp.value) !== null ? whenDateProp.value : null;
    const due = openFocusDue({ overdue: overdueProp.value, whenDate: validDue }, today);
    const group = due === 'overdue' ? 0 : due === 'none' ? 2 : 1;
    const dueKey = due !== 'none' && validDue !== null ? validDue : '';
    entries.push({ row: row as OpenActionItemRow, index: i, group, dueKey, assigned: assignedProp.value });
  }

  entries.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    if (a.dueKey !== b.dueKey) return a.dueKey < b.dueKey ? -1 : 1;
    if (a.assigned !== b.assigned) return a.assigned ? 1 : -1;
    return a.index - b.index;
  });
  return entries.map((entry) => entry.row);
}

/** The code-built top five: the first OPEN_FOCUS_PICKS_MAX of `openFocusRanked`, with no reason. */
export function openFocusFallback(rows: readonly OpenActionItemRow[], today: string): OpenFocusPick[] {
  const ranked = openFocusRanked(rows, today);
  const picks: OpenFocusPick[] = [];
  for (const row of ranked) {
    const pick = safePickOf(row, null);
    if (pick === null) continue;
    picks.push(pick);
    if (picks.length >= OPEN_FOCUS_PICKS_MAX) break;
  }
  return picks;
}
