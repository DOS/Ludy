// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  NOTES_MINUTES_DECISIONS_MAX,
  NOTES_MINUTES_ESTIMATE,
  NOTES_MINUTES_ITEMS_MAX,
  NOTES_MINUTES_LINES_MAX,
  NOTES_MINUTES_SUMMARY_MAX,
  contract,
  zNotesMinutesAnswer,
  zNotesMinutesApplied,
  zNotesMinutesApply,
  zNotesMinutesFacts,
  zNotesMinutesResult,
  zNotesMinutesStarted,
  zNotesMinutesStatus,
} from '../src/index.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';

describe('meeting notes minutes contract (#5129)', () => {
  it('exposes the meetings.notesMinutes status and write procedures', () => {
    expect(contract.meetings.notesMinutes.status).toBeDefined();
    expect(contract.meetings.notesMinutes.write).toBeDefined();
    expect(contract.meetings.notesMinutes.apply).toBeDefined();
    expect(NOTES_MINUTES_SUMMARY_MAX).toBe(1200);
    expect(NOTES_MINUTES_DECISIONS_MAX).toBe(20);
    expect(NOTES_MINUTES_ITEMS_MAX).toBe(20);
    expect(NOTES_MINUTES_LINES_MAX).toBe(6000);
    expect(NOTES_MINUTES_ESTIMATE).toEqual({ inputTokens: 1800, outputTokens: 600 });
  });

  it('validates status with every reason code and strict extra-key rejection', () => {
    for (const reason of [null, 'not_recorder', 'has_transcript', 'no_notes', 'redacted', 'off', 'forbidden', 'paused', 'budget', 'published'] as const) {
      expect(
        zNotesMinutesStatus.parse({
          meetingId: MEETING_ID,
          available: reason === null,
          reason,
          estimate: reason === null ? { inputTokens: 1800, outputTokens: 600, cost: '0.000630' } : null,
        }),
      ).toMatchObject({ reason, available: reason === null });
    }
    expect(() =>
      zNotesMinutesStatus.parse({
        meetingId: MEETING_ID,
        available: true,
        reason: null,
        estimate: { inputTokens: 1800, outputTokens: 600, cost: null },
        extra: 'rejected',
      }),
    ).toThrow();
  });

  it('validates drafted, none, and failed answer states and enforces 1-based noteLine citations', () => {
    const drafted = zNotesMinutesAnswer.parse({
      state: 'drafted',
      runId: RUN_ID,
      errorCode: null,
      summary: 'Chot ke hoach ban hang quy 4.',
      decisions: [{ text: 'Tang ngan sach 10%.', noteLine: 2 }],
      items: [{ title: 'Gui bao gia', who: 'Lan', when: 'thu Sau', noteLine: 3 }],
      dropped: 1,
    });
    expect(drafted.runId).toBe(RUN_ID);
    // The run is named, or null when it stored nothing to copy; a missing field or a made-up id is refused.
    expect(() => zNotesMinutesAnswer.parse({ ...drafted, runId: undefined })).toThrow();
    expect(() => zNotesMinutesAnswer.parse({ ...drafted, runId: 'not-an-id' })).toThrow();
    expect(zNotesMinutesAnswer.parse({ ...drafted, runId: null }).runId).toBeNull();
    expect(drafted.decisions[0]?.noteLine).toBe(2);
    expect(drafted.items[0]?.noteLine).toBe(3);

    expect(
      zNotesMinutesAnswer.parse({
        state: 'failed',
        runId: null,
        errorCode: 'NOTES_MINUTES_FAILED',
        summary: '',
        decisions: [],
        items: [],
        dropped: 0,
      }).state,
    ).toBe('failed');

    expect(() =>
      zNotesMinutesAnswer.parse({
        state: 'drafted',
        runId: RUN_ID,
        errorCode: null,
        summary: 'Tom tat.',
        decisions: [{ text: 'Quyet dinh', noteLine: 0 }],
        items: [],
        dropped: 0,
      }),
    ).toThrow();
  });

  it('validates facts and started payloads strictly', () => {
    const facts = zNotesMinutesFacts.parse({
      meetingId: MEETING_ID,
      language: 'vi',
      noteLines: ['Hop chot gia Q4', 'Lan gui bao gia truoc thu Sau'],
      attendees: ['Lan', 'Minh'],
      glossary: ['Ludy'],
      notesHash: 'a'.repeat(64),
    });
    expect(facts.noteLines).toHaveLength(2);
    // The fingerprint of the notes is a sha256 hex, and it is not optional.
    expect(() => zNotesMinutesFacts.parse({ ...facts, notesHash: 'abc' })).toThrow();
    expect(() => zNotesMinutesFacts.parse({ ...facts, notesHash: undefined })).toThrow();
    expect(() => zNotesMinutesFacts.parse({ ...facts, noteLines: [] })).toThrow();
    expect(zNotesMinutesStarted.parse({ meetingId: MEETING_ID, runId: RUN_ID })).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
  });

  it('validates the apply input strictly: the run id, the replace confirmation and its draft version, and no text at all (#5787, #5789, #5884)', () => {
    const base = { meetingId: MEETING_ID, runId: RUN_ID };
    const parsed = zNotesMinutesApply.parse(base);
    // Not confirmed unless the recorder said so.
    expect(parsed.replace).toBe(false);
    expect(zNotesMinutesApply.parse({ ...base, replace: true }).replace).toBe(true);
    // The version a DRAFT_EXISTS handed out goes back with a replace (#5802 review): optional, a string, bounded.
    expect(zNotesMinutesApply.parse(base)).not.toHaveProperty('draftVersion');
    expect(zNotesMinutesApply.parse({ ...base, replace: true, draftVersion: 'a'.repeat(32) }).draftVersion).toBe('a'.repeat(32));
    expect(() => zNotesMinutesApply.parse({ ...base, draftVersion: 'a'.repeat(65) })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, draftVersion: 7 })).toThrow();
    // The run is named, and the proposal is the one the server stored for it: text sent with the request is refused, not ignored (#5884).
    expect(() => zNotesMinutesApply.parse({ meetingId: MEETING_ID })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, runId: 'not-an-id' })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, summary: 'Chot gia Q4' })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, decisions: ['Chot gia Q4'] })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, items: [{ title: 'Gui bao gia', who: '', when: '' }] })).toThrow();
    expect(() => zNotesMinutesApply.parse({ ...base, extra: 1 })).toThrow();
    expect(zNotesMinutesApplied.parse({ meetingId: MEETING_ID, decisions: 1, items: 1, replaced: false, alreadyApplied: true }).alreadyApplied).toBe(true);
  });

  it('validates what a run stores for the apply: the checked proposal and the fingerprint of its notes (#5884)', () => {
    const stored = {
      v: 2,
      summary: 'Chot gia Q4.',
      decisions: [{ text: 'Chot gia Q4', noteLine: 1 }],
      items: [{ title: 'Gui bao gia', who: 'Lan', when: 'thu Sau', noteLine: 2 }],
      dropped: 0,
      noteLines: 2,
      notesHash: 'b'.repeat(64),
    };
    expect(zNotesMinutesResult.parse(stored)).toEqual(stored);
    // The earlier counts-only body (v 1) is not a proposal, and neither is a body with an unknown key, a bad citation or no fingerprint.
    expect(() => zNotesMinutesResult.parse({ ...stored, v: 1 })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, extra: 1 })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, decisions: [{ text: 'x', noteLine: 0 }] })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, notesHash: 'short' })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, notesHash: undefined })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, summary: 'x'.repeat(NOTES_MINUTES_SUMMARY_MAX + 1) })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, decisions: Array.from({ length: NOTES_MINUTES_DECISIONS_MAX + 1 }, () => ({ text: 'a', noteLine: 1 })) })).toThrow();
    expect(() => zNotesMinutesResult.parse({ ...stored, items: Array.from({ length: NOTES_MINUTES_ITEMS_MAX + 1 }, () => ({ title: 'a', who: '', when: '', noteLine: 1 })) })).toThrow();
  });
});
