// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { resolveTranscribeApiKey } from '../src/kernel.ts';

describe('resolveTranscribeApiKey (#7037)', () => {
  it('prefers explicit TRANSCRIBE_API_KEY over AI_API_KEY regardless of origin', () => {
    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: 'transcribe-secret',
        TRANSCRIBE_BASE_URL: 'https://other.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBe('transcribe-secret');

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: 'transcribe-secret',
        TRANSCRIBE_BASE_URL: 'https://ai.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBe('transcribe-secret');
  });

  it('reuses AI_API_KEY when TRANSCRIBE_API_KEY is unset and both URLs share the exact same origin', () => {
    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://ai.example.test/v1/',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBe('ai-secret');

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: '',
        TRANSCRIBE_BASE_URL: 'https://ai.example.test:443/v2/audio',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBe('ai-secret');
  });

  it('never sends AI_API_KEY to a different host, scheme, or port', () => {
    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://other.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'http://ai.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://ai.example.test:8443/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();
  });

  it('returns null when AI_API_KEY, AI_BASE_URL, or TRANSCRIBE_BASE_URL is missing', () => {
    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://ai.example.test/v1',
        AI_API_KEY: undefined,
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://ai.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: undefined,
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: undefined,
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();
  });

  it('returns null on invalid or opaque URLs', () => {
    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'not-a-url',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'https://ai.example.test/v1',
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'https://ai.example.test/v1',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'not-a-url',
      }),
    ).toBeNull();

    expect(
      resolveTranscribeApiKey({
        TRANSCRIBE_API_KEY: undefined,
        TRANSCRIBE_BASE_URL: 'data:text/plain,a',
        AI_API_KEY: 'ai-secret',
        AI_BASE_URL: 'data:text/plain,b',
      }),
    ).toBeNull();
  });
});
