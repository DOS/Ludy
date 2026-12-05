// SPDX-License-Identifier: AGPL-3.0-only
// Contract schema and generic speaker label helper tests for #6565 Slice 2 (meetings.speaker_guess).
import { describe, expect, it } from 'vitest';
import {
  isGenericSpeakerLabel,
  zSpeakerGuessAnswer,
  zSpeakerGuessInput,
  zSpeakerGuessStatus,
} from '../src/meetings.ts';

describe('meetings.speaker_guess contract (#6565 Slice 2)', () => {
  it('validates status, input, and answer schemas strictly', () => {
    expect(
      zSpeakerGuessStatus.parse({
        meetingId: '11111111-1111-4111-8111-111111111111',
        available: true,
        reason: null,
        estimate: { inputTokens: 800, outputTokens: 500, cost: '0.0012' },
      }),
    ).toMatchObject({ available: true });

    expect(
      zSpeakerGuessStatus.parse({
        meetingId: '11111111-1111-4111-8111-111111111111',
        available: false,
        reason: 'no_targets',
        estimate: null,
      }),
    ).toMatchObject({ available: false, reason: 'no_targets' });

    expect(() =>
      zSpeakerGuessInput.parse({
        meetingId: '11111111-1111-4111-8111-111111111111',
        extra: true,
      }),
    ).toThrow();

    expect(
      zSpeakerGuessAnswer.parse({
        state: 'ready',
        errorCode: null,
        guesses: [
          {
            label: 'Người nói 2',
            suggestedName: 'Anh Minh',
            contactId: '22222222-2222-4222-8222-222222222201',
            kind: 'contact',
            confidence: 'high',
            seconds: 12,
            reason: 'Tự giới thiệu là Minh bên đối tác.',
          },
        ],
        dropped: 0,
      }),
    ).toMatchObject({ state: 'ready' });
  });

  it('classifies generic diarization labels cleanly', () => {
    expect(isGenericSpeakerLabel('Người nói 2')).toBe(true);
    expect(isGenericSpeakerLabel('Speaker 1')).toBe(true);
    expect(isGenericSpeakerLabel('Guest')).toBe(true);
    expect(isGenericSpeakerLabel('Chị Hương')).toBe(false);
  });
});
