// SPDX-License-Identifier: AGPL-3.0-only
// The window of a question about one customer's meetings (A3d, #9189): the pure start day of each window, and the shapes of the input and the answer. No model call, database or network access here.
import { describe, expect, it } from 'vitest';
import { ASK_WINDOWS, askWindowStartDay, zAskAnswer, zAskInput, zAskLines, zAskMeetingLinesInput } from '../src/index.ts';

const ID = '0198a0b4-3c5d-7e6f-8a9b-000000000001';
const TARGET = { kind: 'party', targetId: ID } as const;
const QUESTION = 'Khách này đã hỏi gì về giá?';

describe('askWindowStartDay', () => {
  it('has no start for "all" and for no window', () => {
    expect(askWindowStartDay('all', '2026-12-15')).toBeNull();
    expect(askWindowStartDay(undefined, '2026-12-15')).toBeNull();
  });

  it('counts the last 30 and 90 Vietnam calendar days, today included', () => {
    expect(askWindowStartDay('days30', '2026-12-15')).toBe('2026-11-16');
    expect(askWindowStartDay('days90', '2026-12-15')).toBe('2026-09-17');
    // Today alone is day one: 30 days from the 16th of November to the 15th of December make 30.
    expect(askWindowStartDay('days30', '2026-11-30')).toBe('2026-11-01');
  });

  it('crosses a month and a year, and a leap day', () => {
    expect(askWindowStartDay('days30', '2026-03-05')).toBe('2026-02-04');
    expect(askWindowStartDay('days30', '2027-01-10')).toBe('2026-12-12');
    expect(askWindowStartDay('days30', '2028-03-01')).toBe('2028-02-01');
    expect(askWindowStartDay('days90', '2026-02-01')).toBe('2025-11-04');
  });

  it('starts this quarter on its first day, whatever the day of the quarter', () => {
    expect(askWindowStartDay('quarter', '2026-01-01')).toBe('2026-01-01');
    expect(askWindowStartDay('quarter', '2026-03-31')).toBe('2026-01-01');
    expect(askWindowStartDay('quarter', '2026-04-01')).toBe('2026-04-01');
    expect(askWindowStartDay('quarter', '2026-08-17')).toBe('2026-07-01');
    expect(askWindowStartDay('quarter', '2026-12-15')).toBe('2026-10-01');
  });

  it('gives a day that is a valid date for every window', () => {
    for (const window of ASK_WINDOWS) {
      const day = askWindowStartDay(window, '2026-12-15');
      if (day !== null) expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe('the window in the input', () => {
  it('is accepted with a customer, in every window', () => {
    for (const window of ASK_WINDOWS) {
      expect(zAskInput.safeParse({ question: QUESTION, target: TARGET, window }).success, window).toBe(true);
      expect(zAskMeetingLinesInput.safeParse({ question: QUESTION, target: TARGET, window }).success, window).toBe(true);
    }
  });

  it('is optional, so the box as it was keeps working', () => {
    expect(zAskInput.safeParse({ question: QUESTION, target: TARGET }).success).toBe(true);
    expect(zAskInput.safeParse({ question: QUESTION }).success).toBe(true);
    expect(zAskInput.safeParse({ question: QUESTION, meetingId: ID }).success).toBe(true);
  });

  it('is accepted on the question across all meetings too, in every window (A3e, #9236)', () => {
    for (const window of ASK_WINDOWS) expect(zAskInput.safeParse({ question: QUESTION, window }).success, window).toBe(true);
  });

  it('is refused with one meeting, on the plain lines without a customer, and with a window that does not exist', () => {
    expect(zAskMeetingLinesInput.safeParse({ question: QUESTION, window: 'days30' }).success).toBe(false);
    expect(zAskInput.safeParse({ question: QUESTION, meetingId: ID, window: 'days30' }).success).toBe(false);
    expect(zAskMeetingLinesInput.safeParse({ question: QUESTION, meetingId: ID, window: 'days30' }).success).toBe(false);
    expect(zAskInput.safeParse({ question: QUESTION, target: TARGET, window: 'days365' }).success).toBe(false);
    expect(zAskInput.safeParse({ question: QUESTION, target: TARGET, window: 30 }).success).toBe(false);
  });

  it('still refuses a meeting and a customer together, window or not', () => {
    expect(zAskInput.safeParse({ question: QUESTION, meetingId: ID, target: TARGET }).success).toBe(false);
    expect(zAskInput.safeParse({ question: QUESTION, meetingId: ID, target: TARGET, window: 'days30' }).success).toBe(false);
  });
});

describe('the cap note in the answer and in the lines', () => {
  const answer = { state: 'none', errorCode: null, sentences: [], sources: [], hits: [], dropped: 0 } as const;

  it('is an optional boolean on both, and nothing else new', () => {
    expect(zAskAnswer.safeParse(answer).success).toBe(true);
    expect(zAskAnswer.safeParse({ ...answer, meetingsCut: true }).success).toBe(true);
    expect(zAskAnswer.safeParse({ ...answer, meetingsCut: 8 }).success).toBe(false);
    expect(zAskAnswer.safeParse({ ...answer, extra: true }).success).toBe(false);
    expect(zAskLines.safeParse({ lines: [] }).success).toBe(true);
    expect(zAskLines.safeParse({ lines: [], cut: true }).success).toBe(true);
    expect(zAskLines.safeParse({ lines: [], cut: 'yes' }).success).toBe(false);
  });
});
