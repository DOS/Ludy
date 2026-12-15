// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's rough notes (A5, #3163): the limit is counted in code points (#5785) and a save may carry the `updatedAt` it was loaded from (#5786).
import { describe, expect, it } from 'vitest';
import { NOTES_APPEND_TEXT_MAX, NOTES_BODY_MAX, zNotesAppend, zNotesAppended, zNotesMinutesFacts, zNotesSave, zNotesSaved } from '../src/index.ts';

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const EMOJI = '\u{1F600}';

describe('the limit of the notes counts code points (#5785)', () => {
  it('accepts a text of exactly the limit in plain letters and in characters outside the BMP, and refuses one more of either', () => {
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: 'a'.repeat(NOTES_BODY_MAX) }).success).toBe(true);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: 'a'.repeat(NOTES_BODY_MAX + 1) }).success).toBe(false);
    // 6000 emoji are 12000 UTF-16 units and 6000 code points: the database's char_length and put_to_notes count 6000, so the save must too.
    const full = EMOJI.repeat(NOTES_BODY_MAX);
    expect(full.length).toBe(NOTES_BODY_MAX * 2);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: full }).success).toBe(true);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: `${full}${EMOJI}` }).success).toBe(false);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: `${full}a` }).success).toBe(false);
  });

  it('accepts a note that a put wrote past 6000 UTF-16 units (a mix of letters and emoji within 6000 code points)', () => {
    const mixed = `${'a'.repeat(3000)}${EMOJI.repeat(2999)}`;
    expect(mixed.length).toBeGreaterThan(NOTES_BODY_MAX);
    expect([...mixed].length).toBeLessThan(NOTES_BODY_MAX);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: mixed }).success).toBe(true);
  });
});

describe('a save and its answer (#5786)', () => {
  it('carries the updatedAt the note was loaded from, null for none, or nothing at all', () => {
    expect(zNotesSave.parse({ meetingId: MEETING, body: 'ghi chú' })).toEqual({ meetingId: MEETING, body: 'ghi chú' });
    expect(zNotesSave.parse({ meetingId: MEETING, body: 'ghi chú', basedOn: null })).toMatchObject({ basedOn: null });
    expect(zNotesSave.parse({ meetingId: MEETING, body: 'ghi chú', basedOn: '2026-12-02T03:00:00.123Z' })).toMatchObject({ basedOn: '2026-12-02T03:00:00.123Z' });
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: 'x', basedOn: 'x'.repeat(65) }).success).toBe(false);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: 'x', basedOn: 5 }).success).toBe(false);
    expect(zNotesSave.safeParse({ meetingId: MEETING, body: 'x', extra: true }).success).toBe(false);
  });

  it('answers with the saved note\'s updatedAt, null once the notes are cleared', () => {
    expect(zNotesSaved.parse({ meetingId: MEETING, saved: true, updatedAt: '2026-12-02T03:00:00.123Z' })).toMatchObject({ saved: true, updatedAt: '2026-12-02T03:00:00.123Z' });
    expect(zNotesSaved.parse({ meetingId: MEETING, saved: false, updatedAt: null })).toMatchObject({ saved: false, updatedAt: null });
    expect(zNotesSaved.safeParse({ meetingId: MEETING, saved: true }).success).toBe(false);
  });
});

describe('a line of the notes handed to the minutes run counts code points too (#5881)', () => {
  const facts = (line: string) => ({ meetingId: MEETING, language: 'vi', noteLines: [line], attendees: [], glossary: [], notesHash: 'a'.repeat(64) });
  it('accepts one line of 6000 emoji, which a save accepts, and refuses one more character', () => {
    const full = EMOJI.repeat(NOTES_BODY_MAX);
    expect(zNotesMinutesFacts.safeParse(facts(full)).success).toBe(true);
    expect(zNotesMinutesFacts.safeParse(facts(`${full}${EMOJI}`)).success).toBe(false);
    expect(zNotesMinutesFacts.safeParse(facts('a'.repeat(NOTES_BODY_MAX + 1))).success).toBe(false);
  });
});

describe('live quick notes and timestamp bookmark append (#8827)', () => {
  it('validates zNotesAppend bounds and rejects extra fields', () => {
    expect(zNotesAppend.parse({ meetingId: MEETING, elapsedSeconds: 0 })).toEqual({ meetingId: MEETING, elapsedSeconds: 0 });
    expect(zNotesAppend.parse({ meetingId: MEETING, elapsedSeconds: 86_400, text: 'a'.repeat(NOTES_APPEND_TEXT_MAX) })).toMatchObject({
      meetingId: MEETING,
      elapsedSeconds: 86_400,
    });
    expect(zNotesAppend.safeParse({ meetingId: MEETING, elapsedSeconds: -1 }).success).toBe(false);
    expect(zNotesAppend.safeParse({ meetingId: MEETING, elapsedSeconds: 86_401 }).success).toBe(false);
    expect(zNotesAppend.safeParse({ meetingId: MEETING, elapsedSeconds: 1.5 }).success).toBe(false);
    expect(zNotesAppend.safeParse({ meetingId: MEETING, elapsedSeconds: 5, text: 'a'.repeat(NOTES_APPEND_TEXT_MAX + 1) }).success).toBe(false);
    expect(zNotesAppend.safeParse({ meetingId: MEETING, elapsedSeconds: 5, extra: true }).success).toBe(false);
  });

  it('validates zNotesAppended strictly without body or note length', () => {
    expect(zNotesAppended.parse({ meetingId: MEETING, saved: true, updatedAt: '2026-12-14T16:00:00.000Z' })).toEqual({
      meetingId: MEETING,
      saved: true,
      updatedAt: '2026-12-14T16:00:00.000Z',
    });
    expect(zNotesAppended.safeParse({ meetingId: MEETING, saved: false, updatedAt: '2026-12-14T16:00:00.000Z' }).success).toBe(false);
    expect(zNotesAppended.safeParse({ meetingId: MEETING, saved: true, updatedAt: '2026-12-14T16:00:00.000Z', body: 'leak' }).success).toBe(false);
    expect(zNotesAppended.safeParse({ meetingId: MEETING, saved: true, updatedAt: '2026-12-14T16:00:00.000Z', length: 10 }).success).toBe(false);
  });
});
