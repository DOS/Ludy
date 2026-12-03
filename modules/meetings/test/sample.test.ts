// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the static read-only first-use sample meeting (#6178).
import { describe, expect, it } from 'vitest';
import { getSampleMeetingData, SAMPLE_MEETING_ROUTE_ID } from '@ludy/kernel-contract';

describe('getSampleMeetingData (#6178)', () => {
  it('returns the fixed Vietnamese transcript and canned output with fictional speakers and zero contacts for vi and en', () => {
    expect(SAMPLE_MEETING_ROUTE_ID).toBe('sample');
    const vi = getSampleMeetingData('vi');
    const en = getSampleMeetingData('en');

    expect(vi.id).toBe('sample');
    expect(en.id).toBe('sample');
    expect(vi.summary.length).toBeGreaterThan(20);
    expect(en.summary.length).toBeGreaterThan(20);
    expect(vi.decisions.length).toBeGreaterThanOrEqual(2);
    expect(en.decisions.length).toBeGreaterThanOrEqual(2);
    expect(vi.actionItems.length).toBeGreaterThanOrEqual(2);
    expect(en.actionItems.length).toBeGreaterThanOrEqual(2);
    expect(vi.transcript).toEqual(en.transcript);
    expect(vi.transcript.length).toBeGreaterThanOrEqual(4);

    // No email addresses or phone numbers in any sample field (fictional names only).
    const serialized = JSON.stringify({ vi, en });
    expect(serialized).not.toMatch(/@/);
    expect(serialized).not.toMatch(/\d{9,}/);
    // Vietnamese sample uses fictional names Minh, Lan, Hùng.
    expect(serialized).toContain('Minh');
    expect(serialized).toContain('Lan');
    expect(serialized).toContain('Hùng');
  });
});
