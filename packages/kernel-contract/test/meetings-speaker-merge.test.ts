// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  TRANSCRIPT_SPEAKER_MAX,
  cleanSpeakerName,
  plainSpeakerName,
  zSpeakerName,
  zTranscriptMergeLines,
} from '../src/index.ts';

describe('cleanSpeakerName and plainSpeakerName (#6565)', () => {
  it('cleans invisible characters, lone surrogates, controls, and collapses whitespace', () => {
    expect(cleanSpeakerName('  Anh\u200b  Minh\u202e  ')).toBe('Anh Minh');
    expect(cleanSpeakerName('Khách\u3164VIP\nMới')).toBe('Khách VIP Mới');
    expect(cleanSpeakerName(`Lan\ud800Minh`)).toBe('Lan Minh');
    expect(cleanSpeakerName('   \u200b\u202e\ufeff   ')).toBe('');
    expect(cleanSpeakerName(null)).toBe('');
  });

  it('enforces TRANSCRIPT_SPEAKER_MAX by Unicode code points', () => {
    const exact80 = 'A'.repeat(TRANSCRIPT_SPEAKER_MAX);
    const over80 = 'A'.repeat(TRANSCRIPT_SPEAKER_MAX + 1);
    const astral80 = '😀'.repeat(TRANSCRIPT_SPEAKER_MAX);
    expect(cleanSpeakerName(exact80)).toBe(exact80);
    expect(cleanSpeakerName(astral80)).toBe(astral80);
    expect(cleanSpeakerName(over80)).toBe('');
  });

  it('folds diacritics, đ/Đ, case, and whitespace in plainSpeakerName', () => {
    expect(plainSpeakerName('  Nguyễn  Đức  Nam ')).toBe('nguyen duc nam');
    expect(plainSpeakerName('NGUYỄN đỨC nam')).toBe('nguyen duc nam');
  });
});

describe('zSpeakerName and zTranscriptMergeLines schemas (#6565)', () => {
  const idA = randomUUID();
  const idB = randomUUID();
  const meetingId = randomUUID();

  it('accepts optional confirmMerge on zSpeakerName', () => {
    expect(zSpeakerName.parse({ meetingId, label: 'Người nói 2', name: 'Anh Minh' })).toEqual({
      meetingId,
      label: 'Người nói 2',
      name: 'Anh Minh',
    });
    expect(zSpeakerName.parse({ meetingId, label: 'Người nói 2', name: 'Lan', confirmMerge: true })).toEqual({
      meetingId,
      label: 'Người nói 2',
      name: 'Lan',
      confirmMerge: true,
    });
  });

  it('rejects identical segment IDs in zTranscriptMergeLines and accepts optional confirmDifferentSpeaker', () => {
    expect(() =>
      zTranscriptMergeLines.parse({ meetingId, firstSegmentId: idA, secondSegmentId: idA }),
    ).toThrow();
    expect(
      zTranscriptMergeLines.parse({
        meetingId,
        firstSegmentId: idA,
        secondSegmentId: idB,
        confirmDifferentSpeaker: true,
      }),
    ).toEqual({
      meetingId,
      firstSegmentId: idA,
      secondSegmentId: idB,
      confirmDifferentSpeaker: true,
    });
  });
});
