// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AGENDA_OVERLAP_MINUTES,
  MEETING_PLATFORM_LIST_LENGTH_MAX_SECONDS,
  MEETING_PLATFORM_LIST_SIZE_MAX_BYTES,
  meetingOverlapWindow,
  validateMeetingPlatformListedPage,
  zMeetingPlatformListed,
  zMeetingPlatformRecordingView,
} from '../src/index.ts';

describe('meetingOverlapWindow', () => {
  it('pads startedAt and endedAt by 15 minutes (using lengthSeconds when endedAt is missing)', () => {
    const startedAt = new Date('2026-11-20T09:00:00.000Z');
    const endedAt = new Date('2026-11-20T09:45:00.000Z');
    expect(AGENDA_OVERLAP_MINUTES).toBe(15);

    const withEnd = meetingOverlapWindow({ startedAt, endedAt, lengthSeconds: 60 });
    expect(withEnd.startedAt.toISOString()).toBe('2026-11-20T09:00:00.000Z');
    expect(withEnd.endedAt.toISOString()).toBe('2026-11-20T09:45:00.000Z');
    expect(withEnd.windowStart.toISOString()).toBe('2026-11-20T08:45:00.000Z');
    expect(withEnd.windowEnd.toISOString()).toBe('2026-11-20T10:00:00.000Z');

    const withLength = meetingOverlapWindow({ startedAt, lengthSeconds: 1800 });
    expect(withLength.endedAt.toISOString()).toBe('2026-11-20T09:30:00.000Z');
    expect(withLength.windowStart.toISOString()).toBe('2026-11-20T08:45:00.000Z');
    expect(withLength.windowEnd.toISOString()).toBe('2026-11-20T09:45:00.000Z');

    const point = meetingOverlapWindow({ startedAt, lengthSeconds: null });
    expect(point.endedAt.toISOString()).toBe('2026-11-20T09:00:00.000Z');
    expect(point.windowStart.toISOString()).toBe('2026-11-20T08:45:00.000Z');
    expect(point.windowEnd.toISOString()).toBe('2026-11-20T09:15:00.000Z');
  });

  it('clamps inverted endedAt to startedAt so the window never inverts', () => {
    const startedAt = new Date('2026-11-20T09:00:00.000Z');
    const earlierEnd = new Date('2026-11-20T08:30:00.000Z');
    const clamped = meetingOverlapWindow({ startedAt, endedAt: earlierEnd });
    expect(clamped.endedAt.toISOString()).toBe('2026-11-20T09:00:00.000Z');
    expect(clamped.windowStart.toISOString()).toBe('2026-11-20T08:45:00.000Z');
    expect(clamped.windowEnd.toISOString()).toBe('2026-11-20T09:15:00.000Z');
  });
});

describe('zMeetingPlatformRecordingView', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    connectionId: '22222222-2222-4222-8222-222222222222',
    provider: 'zoom' as const,
    title: 'Weekly sync',
    startedAt: '2026-11-20T09:00:00.000Z',
    lengthSeconds: 1800,
    sizeBytes: 1024,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    videoImportMaxBytes: null,
  picked: false,
    status: 'suggested' as const,
    meetingId: null,
    errorCode: null,
  };

  it('allows null or a strict minimal { meetingId } match reference without extra fields', () => {
    expect(zMeetingPlatformRecordingView.parse({ ...base, matchedMeeting: null }).matchedMeeting).toBeNull();
    const meetingId = '33333333-3333-4333-8333-333333333333';
    expect(zMeetingPlatformRecordingView.parse({ ...base, matchedMeeting: { meetingId } }).matchedMeeting).toEqual({ meetingId });
    expect(() => zMeetingPlatformRecordingView.parse({ ...base, matchedMeeting: { meetingId, title: 'Secret' } })).toThrow();
  });
});

describe('validateMeetingPlatformListedPage', () => {
  const validRow = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    title: `Meeting ${id}`,
    startedAt: '2026-11-20T09:00:00.000Z',
    lengthSeconds: 1800,
    sizeBytes: 1024,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    meetingKey: null,
    ...over,
  });

  it('keeps valid rows and skips oversize or malformed rows individually with code and count only', () => {
    const page = validateMeetingPlatformListedPage([
      validRow('ok-1'),
      validRow('bad-title', { title: 'SECRET_OVERSIZE_'.padEnd(205, 'x') }),
      validRow('bad-neg-size', { sizeBytes: -1 }),
      validRow('bad-huge-size', { sizeBytes: MEETING_PLATFORM_LIST_SIZE_MAX_BYTES + 1 }),
      validRow('bad-huge-len', { lengthSeconds: MEETING_PLATFORM_LIST_LENGTH_MAX_SECONDS + 1 }),
      validRow('bad-date', { startedAt: 'not-a-date' }),
      validRow('bad-year-zero', { startedAt: '0000-01-01T00:00:00Z' }),
      validRow('bad-nul', { title: 'has\0nul' }),
      validRow('bad-high-surrogate-title', { title: 'bad\uD800title' }),
      validRow('bad-low-surrogate-id\uDC00'),
      validRow('bad-proto-hasOwn', { toString: 'not-valid-extra' }),
      null,
      { ...validRow('bad-extra'), unexpectedField: 'https://secret.example.com/private' },
      validRow('ok-2', { lengthSeconds: null, sizeBytes: null }),
    ]);

    expect(page.rows.map((r) => r.id)).toEqual(['ok-1', 'ok-2']);
    expect(page.skipped).toBe(12);
    expect(page.skippedCodes).toEqual({
      invalid_id: 1,
      invalid_title: 3,
      invalid_size: 2,
      invalid_length: 1,
      invalid_started_at: 2,
      malformed_row: 3,
    });
    expect(JSON.stringify(page.skippedCodes)).not.toContain('SECRET_OVERSIZE');
    expect(JSON.stringify(page.skippedCodes)).not.toContain('secret.example.com');
  });

  it('rejects lone UTF-16 surrogates, year 0000, and SQL-range violations in zMeetingPlatformListed', () => {
    expect(zMeetingPlatformListed.safeParse(validRow('at-limit', {
      lengthSeconds: MEETING_PLATFORM_LIST_LENGTH_MAX_SECONDS,
      sizeBytes: MEETING_PLATFORM_LIST_SIZE_MAX_BYTES,
    })).success).toBe(true);
    expect(zMeetingPlatformListed.safeParse(validRow('over-size', {
      sizeBytes: MEETING_PLATFORM_LIST_SIZE_MAX_BYTES + 1,
    })).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('over-len', {
      lengthSeconds: MEETING_PLATFORM_LIST_LENGTH_MAX_SECONDS + 1,
    })).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('lone-high', { title: 'hi\uD800' })).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('lone-low', { title: 'lo\uDC00' })).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('id-\uD800')).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('id-\uDC00')).success).toBe(false);
    expect(zMeetingPlatformListed.safeParse(validRow('year-zero', { startedAt: '0000-01-01T00:00:00Z' })).success).toBe(false);
    // Valid surrogate pairs (emoji) remain accepted.
    expect(zMeetingPlatformListed.safeParse(validRow('valid-emoji', { title: 'Sync \uD83D\uDE00' })).success).toBe(true);
  });
});
