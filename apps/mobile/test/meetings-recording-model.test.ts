// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createActiveRecordingStore } from '../src/screens/meetings/active-recording.ts';
import {
  allowedConsentMethodsForPolicy,
  CONSENT_NOTICE_VERSION,
  consentMethodAllowedForPolicy,
  consentMethodLabelKey,
  formatRecordingClock,
  MAX_MEETING_AUDIO_BYTES,
  MEETING_TITLE_MAX,
  normalizeMeetingAudioMimeType,
  RECORDING_NOTICE_TEXT,
  sanitizeAudioFilename,
  validatePreRecordingConsent,
  validateRecordedAudioAsset,
} from '../src/screens/meetings/recording-model.ts';

describe('pre-audio consent gate validation', () => {
  it('blocks viewer role, empty/overlong titles, unconfirmed consent, and platform_notice', () => {
    expect(
      validatePreRecordingConsent({
        title: 'Họp tuần',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'viewer',
      }),
    ).toEqual({ ok: false, reason: 'viewer_forbidden' });

    expect(
      validatePreRecordingConsent({
        title: '   \u0000  ',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'empty_title' });

    expect(
      validatePreRecordingConsent({
        title: 'a'.repeat(MEETING_TITLE_MAX + 1),
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'title_too_long' });

    expect(
      validatePreRecordingConsent({
        title: 'Họp tuần',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'platform_notice',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'invalid_consent_method' });

    expect(
      validatePreRecordingConsent({
        title: 'Họp tuần',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: false,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'consent_not_confirmed' });
  });

  it('enforces strict org consent policy (forbids told_at_start, allows written methods only)', () => {
    expect(allowedConsentMethodsForPolicy('standard')).toEqual([
      'told_at_start',
      'in_invite',
      'in_writing',
      'in_call_chat',
    ]);
    expect(allowedConsentMethodsForPolicy('strict')).toEqual([
      'in_invite',
      'in_writing',
      'in_call_chat',
    ]);
    expect(consentMethodAllowedForPolicy('strict', 'told_at_start')).toBe(false);
    expect(consentMethodAllowedForPolicy('strict', 'in_writing')).toBe(true);

    expect(
      validatePreRecordingConsent({
        title: 'Họp hội đồng',
        language: 'vi',
        visibility: 'org',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'admin',
      }),
    ).toEqual({ ok: false, reason: 'strict_policy_requires_written' });

    expect(
      validatePreRecordingConsent({
        title: '  Họp hội đồng\nquý 4  ',
        language: 'en',
        visibility: 'org',
        consentMethod: 'in_writing',
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'owner',
      }),
    ).toEqual({
      ok: true,
      value: {
        title: 'Họp hội đồng quý 4',
        language: 'en',
        visibility: 'org',
        consentMethod: 'in_writing',
        consentNoticeVersion: CONSENT_NOTICE_VERSION,
        consentConfirmed: true,
      },
    });
  });

  it('exposes standard recording notice text in vi and en and maps all consent method labels', () => {
    expect(RECORDING_NOTICE_TEXT.vi.length).toBeGreaterThan(20);
    expect(RECORDING_NOTICE_TEXT.en.length).toBeGreaterThan(20);
    for (const method of allowedConsentMethodsForPolicy('standard')) {
      expect(consentMethodLabelKey(method)).toMatch(/^meetings\.record\.consentMethod\./);
    }
  });
});

describe('recorded audio validation and formatting', () => {
  it('validates local URI, size bounds, MIME aliases, filename sanitization, and duration', () => {
    expect(normalizeMeetingAudioMimeType('audio/m4a; codecs=aac')).toBe('audio/mp4');
    expect(normalizeMeetingAudioMimeType('audio/x-wav')).toBe('audio/wav');
    expect(normalizeMeetingAudioMimeType('video/mp4')).toBeNull();

    expect(sanitizeAudioFilename('../../secret/cuộc họp.wav', 'audio/mp4')).toBe('secret_cuộc họp.m4a');

    expect(
      validateRecordedAudioAsset({
        uri: 'https://evil.example/a.m4a',
        filename: 'a.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 1024,
        durationMs: 10_000,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    expect(
      validateRecordedAudioAsset({
        uri: 'file:///tmp/empty.m4a',
        filename: 'empty.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 0,
        durationMs: 1000,
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    expect(
      validateRecordedAudioAsset({
        uri: 'file:///tmp/huge.m4a',
        filename: 'huge.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: MAX_MEETING_AUDIO_BYTES + 1,
        durationMs: 1000,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    expect(
      validateRecordedAudioAsset({
        uri: 'file:///var/mobile/rec-1.m4a',
        filename: 'rec-1.m4a',
        mimeType: 'audio/m4a',
        sizeBytes: 4096,
        durationMs: 65_400,
      }),
    ).toEqual({
      ok: true,
      value: {
        uri: 'file:///var/mobile/rec-1.m4a',
        bytes: null,
        filename: 'rec-1.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 4096,
        lengthSeconds: 65,
      },
    });
  });

  it('formats recording elapsed clocks deterministically', () => {
    expect(formatRecordingClock(-5)).toBe('00:00');
    expect(formatRecordingClock(0)).toBe('00:00');
    expect(formatRecordingClock(65_000)).toBe('01:05');
    expect(formatRecordingClock(3_723_000)).toBe('1:02:03');
  });
});

describe('Slice 3b wiring and safety guards', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const recordScreenSource = readFileSync(
    join(mobileRoot, 'src', 'screens', 'meetings', 'RecordMeetingScreen.tsx'),
    'utf8',
  );
  const listScreenSource = readFileSync(
    join(mobileRoot, 'src', 'screens', 'meetings', 'MeetingsListScreen.tsx'),
    'utf8',
  );
  const appSource = readFileSync(join(mobileRoot, 'src', 'App.tsx'), 'utf8');
  const screensSource = readFileSync(join(mobileRoot, 'src', 'ui', 'screens.tsx'), 'utf8');
  const accountPrivacySource = readFileSync(
    join(mobileRoot, 'src', 'screens', 'account', 'AccountPrivacyScreen.tsx'),
    'utf8',
  );

  it('enforces pre-recording consent gate, preserves active recording across lock unmounts, and disposes on org-switch/sign-out', () => {
    expect(recordScreenSource).toContain('validatePreRecordingConsent');
    expect(recordScreenSource).toContain('!consentCheck.ok');
    expect(recordScreenSource).toContain('recorderAvailable !== true');
    expect(recordScreenSource).toContain('!scope');
    expect(recordScreenSource).toContain('policyQuery.isPending');
    expect(recordScreenSource).toContain('meetings.record.scopeSyncing');
    expect(recordScreenSource).toContain('meetings.record.policyLoading');
    expect(recordScreenSource).toContain('meetings.record.retryItemA11y');
    expect(recordScreenSource).toContain('meetings.record.discardItemA11y');
    expect(recordScreenSource).toContain('enableBackgroundRecording: true');
    expect(recordScreenSource).toContain('activeRecordingStore');
    expect(recordScreenSource).not.toContain('recorder.dispose()');
    expect(recordScreenSource).not.toContain('accessibilityLiveRegion');
    expect(listScreenSource).toContain("role !== 'viewer'");
    expect(listScreenSource).toContain('RecordMeetingScreen');
    expect(listScreenSource).toContain('activeRecordingStore');
    expect(screensSource).toContain('activeRecordingStore');
    expect(appSource).toContain('deviceAudioRecorder.dispose()');
    expect(appSource).toContain('activeRecordingStore.clear()');
    expect(appSource).toContain('clearMeetingRecordingQueue');
    expect(accountPrivacySource).toContain('activeRecordingStore.clear()');
  });

  it('tracks active recording session metadata across scope checks and sign-out clear', () => {
    const store = createActiveRecordingStore();
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications += 1;
    });

    expect(store.get()).toBeNull();
    expect(store.matchesScope({ serverUrl: 'https://ludy.test', orgSlug: 'acme', userId: 'user-1' })).toBe(false);

    store.set({
      serverUrl: 'https://ludy.test',
      orgId: '11111111-1111-4111-8111-111111111111',
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp giao ban',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'in_writing',
      consentPolicy: 'strict',
    });

    expect(notifications).toBe(1);
    expect(store.matchesScope({ serverUrl: 'https://ludy.test', orgSlug: 'acme', userId: 'user-1' })).toBe(true);
    expect(store.matchesScope({ serverUrl: 'https://ludy.test', orgSlug: 'other', userId: 'user-1' })).toBe(false);
    expect(store.matchesScope({ serverUrl: 'https://ludy.test', orgSlug: 'acme', userId: null })).toBe(false);

    store.clear();
    expect(notifications).toBe(2);
    expect(store.get()).toBeNull();
    unsub();
  });
});
