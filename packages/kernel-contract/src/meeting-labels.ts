// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting (#4955, plan docs/plan/meetings.md L28): the recorder puts up to five short plain-text labels on a meeting ("Khách Hoa Sen", "Dự án website", "Họp tuần"), and the meetings list
// filters by them. A label is not a place for a person's address, phone number or ID: the text is checked by code on both sides, and the page says to keep names of people out. A reader of the meeting
// sees the labels; an owner or admin who is not a reader sees none (ADR-0047).
//
// This file holds the shapes, the limits and the text rule both sides use. No database or network access here.
import { z } from 'zod';
import { INVISIBLE_PATTERN } from './invisible-chars.ts';
import { zId } from './schemas.ts';

// How many labels one meeting may have, and how long a label may be.
export const MEETING_LABELS_MAX = 5;
export const MEETING_LABEL_LENGTH_MAX = 40;

// Spaces that sit on a line: the ASCII space and tab, the no-break space and the Unicode space separators. Line breaks are not here on purpose.
const LINE_SPACES = /[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;

/** Collapses every run of spaces and tabs to one space and trims the ends; a line break inside the text is kept so the check below can refuse it. Anything that is not a string is the empty text. */
export function cleanLabelText(text: string): string {
  if (typeof text !== 'string') return '';
  return text.normalize('NFC').replace(LINE_SPACES, ' ').trim();
}

// The first and last code point of every run of Unicode decimal digits (general category Nd, Unicode 17). A table, because the mobile app's engine (Hermes) cannot compile a Unicode property escape (#11611).
const DECIMAL_DIGITS: readonly (readonly [number, number])[] = [
  [0x0030, 0x0039], [0x0660, 0x0669], [0x06f0, 0x06f9], [0x07c0, 0x07c9], [0x0966, 0x096f], [0x09e6, 0x09ef],
  [0x0a66, 0x0a6f], [0x0ae6, 0x0aef], [0x0b66, 0x0b6f], [0x0be6, 0x0bef], [0x0c66, 0x0c6f], [0x0ce6, 0x0cef],
  [0x0d66, 0x0d6f], [0x0de6, 0x0def], [0x0e50, 0x0e59], [0x0ed0, 0x0ed9], [0x0f20, 0x0f29], [0x1040, 0x1049],
  [0x1090, 0x1099], [0x17e0, 0x17e9], [0x1810, 0x1819], [0x1946, 0x194f], [0x19d0, 0x19d9], [0x1a80, 0x1a89],
  [0x1a90, 0x1a99], [0x1b50, 0x1b59], [0x1bb0, 0x1bb9], [0x1c40, 0x1c49], [0x1c50, 0x1c59], [0xa620, 0xa629],
  [0xa8d0, 0xa8d9], [0xa900, 0xa909], [0xa9d0, 0xa9d9], [0xa9f0, 0xa9f9], [0xaa50, 0xaa59], [0xabf0, 0xabf9],
  [0xff10, 0xff19], [0x104a0, 0x104a9], [0x10d30, 0x10d39], [0x10d40, 0x10d49], [0x11066, 0x1106f], [0x110f0, 0x110f9],
  [0x11136, 0x1113f], [0x111d0, 0x111d9], [0x112f0, 0x112f9], [0x11450, 0x11459], [0x114d0, 0x114d9], [0x11650, 0x11659],
  [0x116c0, 0x116c9], [0x116d0, 0x116e3], [0x11730, 0x11739], [0x118e0, 0x118e9], [0x11950, 0x11959], [0x11bf0, 0x11bf9],
  [0x11c50, 0x11c59], [0x11d50, 0x11d59], [0x11da0, 0x11da9], [0x11de0, 0x11de9], [0x11f50, 0x11f59], [0x16130, 0x16139],
  [0x16a60, 0x16a69], [0x16ac0, 0x16ac9], [0x16b50, 0x16b59], [0x16d70, 0x16d79], [0x1ccf0, 0x1ccf9], [0x1d7ce, 0x1d7ff],
  [0x1e140, 0x1e149], [0x1e2f0, 0x1e2f9], [0x1e4f0, 0x1e4f9], [0x1e5f1, 0x1e5fa], [0x1e950, 0x1e959], [0x1fbf0, 0x1fbf9],
];

// The first code point of the run of decimal digits that holds `code`, or -1. A binary search over the sorted table (the runs do not overlap).
function digitRunStart(code: number): number {
  let low = 0;
  let high = DECIMAL_DIGITS.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [first, last] = DECIMAL_DIGITS[mid] as readonly [number, number];
    if (code < first) high = mid - 1;
    else if (code > last) low = mid + 1;
    else return first;
  }
  return -1;
}

function isDecimalDigit(code: number): boolean {
  if (code < 0x80) return code >= 0x30 && code <= 0x39;
  return digitRunStart(code) >= 0;
}

/**
 * The text with every Unicode decimal digit (general category Nd) written as its ASCII digit (#12257): the Arabic-Indic digits U+0660 U+0669 U+0661 U+0662 become "0912". A reader that looks for figures with `\d` (which is ASCII only
 * without a property escape) sees the same number a person reads. Only a digit is replaced; no other character changes, so a text with no character above U+007F is returned as it is. The value of a digit is its place in its run
 * of ten (a run of twenty or fifty holds two or five sets of ten, in order). The table is shared with the label rule above; a test holds it equal to the Unicode Nd class of the Node that runs the suite.
 */
export function foldDecimalDigits(text: string): string {
  let ascii = true;
  for (let at = 0; at < text.length; at += 1) {
    if (text.charCodeAt(at) > 0x7f) {
      ascii = false;
      break;
    }
  }
  if (ascii) return text;
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const first = code < 0x80 ? -1 : digitRunStart(code);
    out += first < 0 ? ch : String((code - first) % 10);
  }
  return out;
}

// What may stand between the digits of one number, in any amount: whitespace, a dot, a dash, a slash, brackets and a plus.
const DIGIT_SEPARATOR = /[\s.\-/()+]/;
const LABEL_DIGITS_REFUSED = 7;

function hasLongDigitRun(text: string): boolean {
  let digits = 0;
  for (const ch of text) {
    if (isDecimalDigit(ch.codePointAt(0) ?? 0)) {
      digits += 1;
      if (digits >= LABEL_DIGITS_REFUSED) return true;
    } else if (!DIGIT_SEPARATOR.test(ch)) {
      digits = 0;
    }
  }
  return false;
}

// One character a label never holds: the contract's one invisible-character class (controls, line and paragraph separators, zero-width, soft-hyphen and bidi marks, fillers, tag characters). A label made of
// them would be invisible, or would flip or hide the text around it.
const INVISIBLE = new RegExp(INVISIBLE_PATTERN, 'u');

export type LabelProblem = 'empty' | 'too_long' | 'control' | 'address' | 'digits';

/**
 * Why a label cannot be used, or null when it can. A label is plain text for grouping meetings, so a line break or other control character, an "@" (an e-mail address) and a run of seven digits or more
 * (a phone number, an ID, a tax code) are refused, which keeps most personal data out of a label. It is a first line only: a label is personal data like a meeting title (#4964), so the finder lists it and the
 * erasure redacts it whatever these checks let through (a name, for one).
 */
export function labelProblem(text: string): LabelProblem | null {
  const clean = cleanLabelText(text);
  if (clean === '') return 'empty';
  if ([...clean].length > MEETING_LABEL_LENGTH_MAX) return 'too_long';
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    // The loop reads whole code points, so a surrogate seen here has no partner (PostgreSQL refuses it as text).
    if ((code >= 0xd800 && code <= 0xdfff) || INVISIBLE.test(ch)) return 'control';
  }
  // The two checks below read the text after NFKC, so a fullwidth or small "@" and fullwidth digits count as what they look like.
  const folded = clean.normalize('NFKC');
  if (folded.includes('@')) return 'address';
  // Seven digits, with any run of separators between them (a phone number is written "+84 (912) 345 678" as well as "0912 345 678"): everything the personal-data scan reports needs eight digits, so none of it fits in a label (#6039).
  // Every decimal digit counts, so Arabic-Indic digits are the digits they are (#7386; the title check reads them the same way).
  if (hasLongDigitRun(folded)) return 'digits';
  return null;
}

/** The key two labels are the same by: the text lower-cased (the database's unique index is on lower(label)). */
export function labelKey(text: string): string {
  return cleanLabelText(text).toLowerCase();
}

export const zLabelText = z.string().max(400);

export const zLabelAdd = z.strictObject({ meetingId: zId, label: zLabelText });
export type LabelAdd = z.infer<typeof zLabelAdd>;

// `created` is false when the meeting already had the label (one label, not two).
export const zLabelAdded = z.strictObject({ meetingId: zId, labelId: zId, label: z.string(), created: z.boolean() });
export type LabelAdded = z.infer<typeof zLabelAdded>;

export const zLabelRemove = z.strictObject({ meetingId: zId, labelId: zId });
export type LabelRemove = z.infer<typeof zLabelRemove>;

export const zLabelRemoved = z.strictObject({ meetingId: zId, labelId: zId });
export type LabelRemoved = z.infer<typeof zLabelRemoved>;

export const zMeetingLabel = z.strictObject({ id: zId, label: z.string() });
export type MeetingLabel = z.infer<typeof zMeetingLabel>;

// The labels of one meeting the caller may read, in the order they were added.
export const zMeetingLabels = z.strictObject({ meetingId: zId, labels: z.array(zMeetingLabel) });
export type MeetingLabels = z.infer<typeof zMeetingLabels>;

// Vy's label suggestions (#5010): the recorder's own Vy offers up to three short labels, shown as plain text and stored nowhere (the run's result row holds counts only); the recorder's click on one runs `label.add`.
export const LABEL_SUGGEST_MAX = 3;
// The most dropped suggestions an answer reports (a count; the model may write more entries than that, and the count is clamped).
export const LABEL_SUGGEST_DROPPED_MAX = 100;
export const LABEL_SUGGEST_STATES = ['suggested', 'none', 'failed'] as const;
// A label's length is counted in code points (labelProblem, the database's char_length), so an astral character is one: the schema bounds the UTF-16 length loosely (two units a character at most) and counts code points.
export const zLabelValue = z
  .string()
  .min(1)
  .max(MEETING_LABEL_LENGTH_MAX * 2)
  .refine((text) => [...text].length <= MEETING_LABEL_LENGTH_MAX);
export const zLabelSuggestAnswer = z.strictObject({
  state: z.enum(LABEL_SUGGEST_STATES),
  // The fixed code of a failure, a name and never the model's or the provider's words.
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  labels: z.array(zLabelValue).max(LABEL_SUGGEST_MAX),
  // How many suggestions code removed (a count, never the text).
  dropped: z.number().int().min(0).max(LABEL_SUGGEST_DROPPED_MAX),
});
export type LabelSuggestAnswer = z.infer<typeof zLabelSuggestAnswer>;

// Distinct labels currently in use across the non-expired meetings the caller can read, most used first (#5039).
export const MEETING_LABELS_IN_USE_MAX = 50;
export const zMeetingLabelsInUseInput = z.strictObject({
  limit: z.number().int().min(1).max(MEETING_LABELS_IN_USE_MAX).default(30),
});
const zMeetingLabelUse = z.strictObject({
  label: zLabelValue,
  count: z.number().int().min(1),
});
export const zMeetingLabelsInUse = z.strictObject({
  labels: z.array(zMeetingLabelUse).max(MEETING_LABELS_IN_USE_MAX),
});
export type MeetingLabelsInUse = z.infer<typeof zMeetingLabelsInUse>;
