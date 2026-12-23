// SPDX-License-Identifier: AGPL-3.0-only
// The previous notes of a live notes run (#11876) carry the bounds of the stored draft they are read from: a summary of at most RESULT_SUMMARY_MAX characters, at most RESULT_DECISIONS_MAX decisions of at most
// RESULT_DECISION_MAX, at most ITEMS_PER_MEETING_MAX item titles of at most ITEM_TITLE_MAX. The instruction check's length cap (READS_LIKE_INSTRUCTION_MAX_CHARS, 65,536) is sized from these: the joined previous notes are at most
// about 63,150 characters, so the contract and the cap stay in step.
import { describe, expect, it } from 'vitest';
import { ITEM_TITLE_MAX, ITEMS_PER_MEETING_MAX, RESULT_DECISION_MAX, RESULT_DECISIONS_MAX, RESULT_SUMMARY_MAX, zLiveNotesInput } from '../src/meetings.ts';

const MEETING = '11111111-1111-4111-8111-111111111111';
const withPrevious = (previous: unknown): unknown => ({ meetingId: MEETING, language: 'vi', previous, lines: [] });
const notes = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ summary: 'Chốt báo giá.', decisions: ['Gửi báo giá'], items: ['Gửi báo giá cho khách'], ...over });

describe('the previous notes of a live notes run', () => {
  it('accepts none, empty notes and notes at every bound', () => {
    expect(zLiveNotesInput.safeParse(withPrevious(null)).success).toBe(true);
    expect(zLiveNotesInput.safeParse(withPrevious(notes({ summary: '', decisions: [], items: [] }))).success).toBe(true);
    const atBounds = notes({
      summary: 'a'.repeat(RESULT_SUMMARY_MAX),
      decisions: Array.from({ length: RESULT_DECISIONS_MAX }, () => 'd'.repeat(RESULT_DECISION_MAX)),
      items: Array.from({ length: ITEMS_PER_MEETING_MAX }, () => 't'.repeat(ITEM_TITLE_MAX)),
    });
    expect(zLiveNotesInput.safeParse(withPrevious(atBounds)).success).toBe(true);
  });

  it('refuses a summary, a decision or an item title over its bound, and more decisions or items than the stored draft holds', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['summary', { summary: 'a'.repeat(RESULT_SUMMARY_MAX + 1) }],
      ['decision', { decisions: ['d'.repeat(RESULT_DECISION_MAX + 1)] }],
      ['decisions', { decisions: Array.from({ length: RESULT_DECISIONS_MAX + 1 }, () => 'd') }],
      ['item title', { items: ['t'.repeat(ITEM_TITLE_MAX + 1)] }],
      ['items', { items: Array.from({ length: ITEMS_PER_MEETING_MAX + 1 }, () => 't') }],
    ];
    for (const [name, over] of cases) expect(zLiveNotesInput.safeParse(withPrevious(notes(over))).success, name).toBe(false);
  });

  it('counts characters, not UTF-16 units: a stored text of pictographs that holds its database bound parses, one more character is refused', () => {
    const face = '\u{1F600}';
    expect(face.length).toBe(2);
    const atBounds = notes({
      summary: face.repeat(RESULT_SUMMARY_MAX),
      decisions: [face.repeat(RESULT_DECISION_MAX)],
      items: [face.repeat(ITEM_TITLE_MAX)],
    });
    expect(zLiveNotesInput.safeParse(withPrevious(atBounds)).success).toBe(true);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['summary', { summary: face.repeat(RESULT_SUMMARY_MAX + 1) }],
      ['decision', { decisions: [face.repeat(RESULT_DECISION_MAX + 1)] }],
      ['item title', { items: [face.repeat(ITEM_TITLE_MAX + 1)] }],
    ];
    for (const [name, over] of cases) expect(zLiveNotesInput.safeParse(withPrevious(notes(over))).success, name).toBe(false);
  });

  it('keeps the joined previous notes under the length cap of the instruction check at the largest the contract allows', () => {
    // summary, then the decisions and the item titles, one space between the pieces: how runLiveNotes joins them into one segment. Counted in characters of the Basic Multilingual Plane (Vietnamese is): a text of pictographs is up to
    // twice as long in UTF-16 units, and the cap of the instruction check counts units, so such notes read as an instruction (fail closed), which is the safe side.
    const largest = RESULT_SUMMARY_MAX + RESULT_DECISIONS_MAX * RESULT_DECISION_MAX + ITEMS_PER_MEETING_MAX * ITEM_TITLE_MAX + 1 + RESULT_DECISIONS_MAX + ITEMS_PER_MEETING_MAX;
    expect(largest).toBeLessThanOrEqual(65_536);
  });
});
