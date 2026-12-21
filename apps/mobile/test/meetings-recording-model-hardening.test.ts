// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for apps/mobile/src/screens/meetings/recording-model.ts (issue #10702):
// fail-closed RBAC & consentPolicy, prototype-safe MIME/lock lookups, bidi/surrogate/NFC
// filename and quick-note sanitization, fractional-byte/duration guards, and O(N) note caps.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import type { OrgRole } from '../src/screens/conversations/model.ts';
import type { MeetingVisibility } from '../src/screens/meetings/model.ts';
import {
  acquireQueueItemLock,
  allowedConsentMethodsForPolicy,
  appendPendingRecordingNote,
  collectNewConsentRejectionIds,
  CONSENT_NOTICE_VERSION,
  consentMethodAllowedForPolicy,
  countNotesBodyPoints,
  flushDraftIntoPendingNotes,
  formatHeldRecordingMetaLine,
  formatQuickNoteLine,
  formatRecordingClock,
  isMeetingLanguage,
  isMeetingVisibility,
  MAX_AUDIO_FILENAME_LENGTH,
  MAX_MEETING_AUDIO_BYTES,
  MAX_RECORDING_DURATION_SECONDS,
  MEETING_TITLE_MAX,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  normalizeMeetingAudioMimeType,
  normalizeMeetingTitle,
  normalizePrefillTitle,
  releaseQueueItemLock,
  requiresPreRecordingConsentBox,
  resolveEffectiveConsentPolicy,
  resolveRecordPrefillDraft,
  sanitizeAudioFilename,
  sanitizePendingRecordingNotes,
  sanitizeQuickNoteText,
  selectRetryableFailedIds,
  shouldShowRetryAllFailed,
  validatePreRecordingConsent,
  validateRecordedAudioAsset,
  type MeetingConsentPolicy,
  type MeetingLanguage,
  type PendingRecordingNote,
  type QueueItemBusyAction,
} from '../src/screens/meetings/recording-model.ts';

describe('Requirement 1: fail-closed RBAC, consentPolicy, and field validation (#10702)', () => {
  it('allowlists only owner, admin, and member roles and fails closed on viewer/unknown/malformed roles', () => {
    for (const allowedRole of ['owner', 'admin', 'member'] as const) {
      const res = validatePreRecordingConsent({
        title: 'Họp giao ban',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: allowedRole,
      });
      expect(res.ok, `role=${allowedRole}`).toBe(true);
    }

    const blockedRoles: unknown[] = ['viewer', '', '   ', 'guest', 'superadmin', 'ADMIN', null, undefined, 42, {}];
    for (const badRole of blockedRoles) {
      expect(
        validatePreRecordingConsent({
          title: 'Họp giao ban',
          language: 'vi',
          visibility: 'attendees',
          consentMethod: 'in_writing',
          consentConfirmed: true,
          consentPolicy: 'standard',
          role: badRole as OrgRole,
        }),
        `role=${String(badRole)}`,
      ).toEqual({ ok: false, reason: 'viewer_forbidden' });
    }

    expect(validatePreRecordingConsent(null as unknown as Parameters<typeof validatePreRecordingConsent>[0])).toEqual({
      ok: false,
      reason: 'viewer_forbidden',
    });
  });

  it('fails closed to strict consent whenever consentPolicy is anything other than explicit standard', () => {
    const unknownPolicies: unknown[] = ['strict', '', 'relaxed', 'STANDARD', 'none', null, undefined, 1, {}];
    for (const badPolicy of unknownPolicies) {
      expect(allowedConsentMethodsForPolicy(badPolicy as MeetingConsentPolicy)).toEqual([
        'in_invite',
        'in_writing',
        'in_call_chat',
      ]);
      expect(requiresPreRecordingConsentBox(badPolicy as MeetingConsentPolicy)).toBe(true);
      expect(consentMethodAllowedForPolicy(badPolicy as MeetingConsentPolicy, 'told_at_start')).toBe(false);
      expect(consentMethodAllowedForPolicy(badPolicy as MeetingConsentPolicy, 'in_writing')).toBe(true);

      // Must reject told_at_start and unconfirmed consent under non-standard policies.
      expect(
        validatePreRecordingConsent({
          title: 'Họp tuần',
          language: 'vi',
          visibility: 'attendees',
          consentMethod: 'told_at_start',
          consentConfirmed: true,
          consentPolicy: badPolicy as MeetingConsentPolicy,
          role: 'member',
        }),
      ).toEqual({ ok: false, reason: 'strict_policy_requires_written' });

      expect(
        validatePreRecordingConsent({
          title: 'Họp tuần',
          language: 'vi',
          visibility: 'attendees',
          consentMethod: 'in_writing',
          consentConfirmed: false,
          consentPolicy: badPolicy as MeetingConsentPolicy,
          role: 'member',
        }),
      ).toEqual({ ok: false, reason: 'consent_not_confirmed' });

      // Explicit written consent + confirmation still succeeds under fail-closed strict mode.
      expect(
        validatePreRecordingConsent({
          title: 'Họp tuần',
          language: 'vi',
          visibility: 'org',
          consentMethod: 'in_writing',
          consentConfirmed: true,
          consentPolicy: badPolicy as MeetingConsentPolicy,
          role: 'member',
        }),
      ).toEqual({
        ok: true,
        value: {
          title: 'Họp tuần',
          language: 'vi',
          visibility: 'org',
          consentMethod: 'in_writing',
          consentNoticeVersion: CONSENT_NOTICE_VERSION,
          consentConfirmed: true,
        },
      });
    }
  });

  it('resolves effective consent policy fail-closed on unknown/corrupted policy values or online missing policy', () => {
    expect(
      resolveEffectiveConsentPolicy({
        policy: 'relaxed' as unknown as MeetingConsentPolicy,
        isReadOnly: false,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('strict');

    expect(
      resolveEffectiveConsentPolicy({
        policy: '' as unknown as MeetingConsentPolicy,
        isReadOnly: true,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('strict');

    expect(
      resolveEffectiveConsentPolicy({
        policy: undefined,
        isReadOnly: false,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('strict');

    expect(
      resolveEffectiveConsentPolicy(null as unknown as Parameters<typeof resolveEffectiveConsentPolicy>[0]),
    ).toBe('strict');

    // Explicit offline read-only without error or prior rejection remains standard.
    expect(
      resolveEffectiveConsentPolicy({
        policy: null,
        isReadOnly: true,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('standard');
  });

  it('enforces runtime allowlists for language and visibility', () => {
    expect(isMeetingLanguage('vi')).toBe(true);
    expect(isMeetingLanguage('en')).toBe(true);
    expect(isMeetingLanguage('fr')).toBe(false);
    expect(isMeetingLanguage(null)).toBe(false);

    expect(isMeetingVisibility('attendees')).toBe(true);
    expect(isMeetingVisibility('org')).toBe(true);
    expect(isMeetingVisibility('public')).toBe(false);
    expect(isMeetingVisibility(undefined)).toBe(false);

    expect(
      validatePreRecordingConsent({
        title: 'Họp tuần',
        language: 'ja' as unknown as MeetingLanguage,
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'invalid_language' });

    expect(
      validatePreRecordingConsent({
        title: 'Họp tuần',
        language: 'vi',
        visibility: 'public' as unknown as MeetingVisibility,
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'invalid_visibility' });
  });

  it('hardens normalizeMeetingTitle (non-string, NFC, controls/bidi/separators/lone surrogates) and enforces server-aligned title length limit', () => {
    expect(normalizeMeetingTitle(null as unknown as string)).toBe('');
    expect(normalizeMeetingTitle(123 as unknown as string)).toBe('');

    // NFD Vietnamese normalizes to NFC; bidi RLO, C0/C1 controls, zero-width, Unicode tags, and lone surrogates are stripped.
    const nfdTitle = `Ho\u0323p\u202E\u200B\u0085cuo\u0323\u0302c\u2028ho\u0323p\u2029\uD83D\uDE00\uD83D\u{E0061}\u009F`;
    expect(normalizeMeetingTitle(nfdTitle)).toBe('Họp cuộc họp 😀');

    // Invisible-only title collapses to empty and is rejected.
    expect(
      validatePreRecordingConsent({
        title: '\u200B\u202E\uFEFF\uD83D\u2028',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'empty_title' });

    // 100 emoji (200 UTF-16 code units, matching server zMeetingCreate.title max(200)) passes; 101 fails pre-capture.
    const exact100Emoji = '🎉'.repeat(MEETING_TITLE_MAX / 2);
    expect(exact100Emoji.length).toBe(MEETING_TITLE_MAX);
    expect(
      validatePreRecordingConsent({
        title: exact100Emoji,
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toMatchObject({ ok: true, value: { title: exact100Emoji } });

    expect(
      validatePreRecordingConsent({
        title: '🎉'.repeat(MEETING_TITLE_MAX / 2 + 1),
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'title_too_long' });

    expect(normalizePrefillTitle(123 as unknown as string)).toBe('');
  });
});

describe('Requirement 2: prototype-safe MIME alias lookup and queue item locks (#10702)', () => {
  it('returns null for Object.prototype property names in normalizeMeetingAudioMimeType', () => {
    for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'toString; codecs=aac']) {
      expect(normalizeMeetingAudioMimeType(protoKey), `mime=${protoKey}`).toBeNull();
    }
    expect(normalizeMeetingAudioMimeType('audio/mp3; charset=utf-8')).toBe('audio/mpeg');
  });

  it('handles Object.prototype keys in acquireQueueItemLock and releaseQueueItemLock without collision', () => {
    const empty: Record<string, QueueItemBusyAction> = {};
    for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      const acquired = acquireQueueItemLock(empty, protoKey, 'retry');
      expect(acquired.acquired, `acquire ${protoKey}`).toBe(true);
      expect(Object.hasOwn(acquired.next, protoKey), `hasOwn ${protoKey}`).toBe(true);
      expect(Object.getOwnPropertyDescriptor(acquired.next, protoKey)?.value).toBe('retry');
      expect(Object.getPrototypeOf(acquired.next)).toBe(Object.prototype);

      // Second acquire on the same key is rejected.
      const dup = acquireQueueItemLock(acquired.next, protoKey, 'discard');
      expect(dup.acquired, `dup ${protoKey}`).toBe(false);

      // Release removes only the own property cleanly.
      const released = releaseQueueItemLock(acquired.next, protoKey);
      expect(Object.hasOwn(released, protoKey), `released ${protoKey}`).toBe(false);

      // Releasing an unlocked prototype key is a safe no-op.
      const noop = releaseQueueItemLock(empty, protoKey);
      expect(Object.hasOwn(noop, protoKey)).toBe(false);
    }
  });

  it('rejects blank, whitespace-only, and non-string itemIds or malformed actions/locks', () => {
    const base: Record<string, QueueItemBusyAction> = { 'rec-1': 'retry' };
    for (const badId of ['', '   ', '\t\n', null, undefined, 42, {}]) {
      const res = acquireQueueItemLock(base, badId as unknown as string, 'retry');
      expect(res).toEqual({ acquired: false, next: { 'rec-1': 'retry' } });
      expect(releaseQueueItemLock(base, badId as unknown as string)).toEqual({ 'rec-1': 'retry' });
    }
    expect(acquireQueueItemLock(base, 'rec-2', 'invalid' as unknown as QueueItemBusyAction)).toEqual({
      acquired: false,
      next: { 'rec-1': 'retry' },
    });
    expect(
      acquireQueueItemLock(null as unknown as Record<string, QueueItemBusyAction>, 'rec-1', 'retry'),
    ).toEqual({ acquired: true, next: { 'rec-1': 'retry' } });
  });
});

describe('Requirement 3: bidi/RLO spoofing, lone surrogates, and Vietnamese NFC in filenames & quick notes (#10702)', () => {
  it('strips bidi RLO, C1 controls, zero-width, Unicode tags, LS/PS, and lone surrogates in sanitizeAudioFilename with NFC and surrogate-safe truncation', () => {
    // RLO filename extension spoofing is stripped completely.
    expect(sanitizeAudioFilename('bao-cao\u202Egpj.exe', 'audio/mp4')).toBe('bao-caogpj.m4a');

    // C1 controls, zero-width, LS/PS, Unicode tags, lone surrogates stripped; NFD Vietnamese normalized to NFC.
    const dirty = `cuo\u0323\u0302c\u0085\u009F\u200B\u2028\u2029\uD83D\u{E0061} ho\u0323p\uDE00.wav`;
    expect(sanitizeAudioFilename(dirty, 'audio/mpeg')).toBe('cuộc họp.mp3');

    // Invisible/control-only filename falls back safely.
    expect(sanitizeAudioFilename('\u202E\u200B\uD83D\u009F', 'audio/wav')).toBe('ghi-am-cuoc-hop.wav');

    // Truncating at MAX_AUDIO_FILENAME_LENGTH never bisects a trailing emoji surrogate pair.
    const boundaryName = `${'a'.repeat(MAX_AUDIO_FILENAME_LENGTH - 1)}😀.m4a`;
    const sanitized = sanitizeAudioFilename(boundaryName, 'audio/mp4');
    const stem = sanitized.slice(0, -4);
    expect(stem).toBe('a'.repeat(MAX_AUDIO_FILENAME_LENGTH - 1));
    expect(stem.length).toBeLessThanOrEqual(MAX_AUDIO_FILENAME_LENGTH);
    // Verify no lone surrogate code units exist in output.
    expect(/[\uD800-\uDFFF]/.test(stem)).toBe(false);

    // Prototype key mimeType passed at runtime falls back safely without leaking Object.prototype.
    expect(sanitizeAudioFilename('meeting', 'toString' as unknown as 'audio/mp4')).toBe('meeting.m4a');
  });

  it('strips bidi/invisible/separators/lone surrogates, normalizes NFC, guards non-strings, and rejects invisible-only quick notes', () => {
    expect(sanitizeQuickNoteText(null as unknown as string)).toBe('');
    expect(sanitizeQuickNoteText(undefined as unknown as string)).toBe('');
    expect(sanitizeQuickNoteText(999 as unknown as string)).toBe('');

    const dirtyNote = `Cho\u0302\u0301t\u202E\u200B gia\u0301\u2028vo\u031B\u0301i\u2029kha\u0301ch\uD83D\u{E0061} 😀\uDE00`;
    expect(sanitizeQuickNoteText(dirtyNote)).toBe('Chốt giá với khách 😀');

    // Invisible-only strings collapse to empty and are rejected by appendPendingRecordingNote.
    for (const invisible of ['\u200B', '\u202E\uFEFF', '\u2028\u2029', '\uD83D', '\uDE00', '\u{E0001}\u{E007F}', '\u3164']) {
      expect(sanitizeQuickNoteText(invisible)).toBe('');
      expect(appendPendingRecordingNote([], { durationMs: 5_000, text: invisible })).toEqual({
        ok: false,
        reason: 'empty_text',
      });
    }

    // Surrogate pair right at NOTES_APPEND_TEXT_MAX boundary is not bisected.
    const emojiBoundary = `${'a'.repeat(NOTES_APPEND_TEXT_MAX - 1)}😀`;
    const truncated = sanitizeQuickNoteText(emojiBoundary);
    expect(truncated).toBe('a'.repeat(NOTES_APPEND_TEXT_MAX - 1));
    expect(truncated.length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);

    // Non-string note text in formatQuickNoteLine falls back to bookmark star safely.
    expect(formatQuickNoteLine(65, 123 as unknown as string)).toBe('[01:05] ★');
  });
});

describe('Requirement 4: fractional 0-byte audio guard, Uint8Array check, duration caps, and held meta sanitization (#10702)', () => {
  it('rejects fractional sub-1-byte sizes instead of emitting sizeBytes: 0, and enforces Uint8Array check', () => {
    for (const tinySize of [0.1, 0.5, 0.999999, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        validateRecordedAudioAsset({
          uri: 'file:///var/mobile/tiny.m4a',
          filename: 'tiny.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: tinySize,
          durationMs: 2_000,
        }),
        `sizeBytes=${String(tinySize)}`,
      ).toEqual({ ok: false, reason: 'empty' });
    }

    // Fractional above max is rejected as too_large.
    expect(
      validateRecordedAudioAsset({
        uri: 'file:///var/mobile/over.m4a',
        filename: 'over.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: MAX_MEETING_AUDIO_BYTES + 0.5,
        durationMs: 2_000,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    // Non-Uint8Array bytes object is rejected as invalid_source.
    expect(
      validateRecordedAudioAsset({
        uri: null,
        bytes: { byteLength: 2048 } as unknown as Uint8Array,
        filename: 'spoof.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 2048,
        durationMs: 2_000,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    // Valid Uint8Array succeeds cleanly.
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    expect(
      validateRecordedAudioAsset({
        uri: null,
        bytes: validBytes,
        filename: 'mem.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 0,
        durationMs: 1_500,
      }),
    ).toEqual({
      ok: true,
      value: {
        uri: null,
        bytes: validBytes,
        filename: 'mem.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 4,
        lengthSeconds: 2,
      },
    });

    expect(validateRecordedAudioAsset(null as unknown as RecordedMeetingAudio)).toEqual({
      ok: false,
      reason: 'invalid_source',
    });
  });

  it('caps extreme finite durations cleanly in validateRecordedAudioAsset and formatRecordingClock', () => {
    const validated = validateRecordedAudioAsset({
      uri: 'file:///var/mobile/long.m4a',
      filename: 'long.m4a',
      mimeType: 'audio/mp4',
      sizeBytes: 4096,
      durationMs: 1e15,
    });
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.value.lengthSeconds).toBe(MAX_RECORDING_DURATION_SECONDS);
    }

    expect(formatRecordingClock(1e15)).toBe('24:00:00');
    expect(formatRecordingClock(Number.MAX_SAFE_INTEGER)).toBe('24:00:00');
    expect(formatRecordingClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatRecordingClock('65000' as unknown as number)).toBe('00:00');
  });

  it('sanitizes title and sizeLabel and guards non-strings/non-boolean scope in formatHeldRecordingMetaLine', () => {
    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: true,
        title: `Ho\u0323p\u202E\u200B\u0007\u2028tuần\uD83D`,
        sizeLabel: `2.4\u202E MB\u0007`,
      }),
    ).toBe('Họp tuần · 2.4 MB');

    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: 'yes' as unknown as boolean,
        title: 'Bí mật công ty',
        sizeLabel: '2.4 MB',
      }),
    ).toBe('2.4 MB');

    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: true,
        title: null as unknown as string,
        sizeLabel: undefined as unknown as string,
      }),
    ).toBe('');

    expect(
      formatHeldRecordingMetaLine(null as unknown as Parameters<typeof formatHeldRecordingMetaLine>[0]),
    ).toBe('');
  });
});

describe('Requirement 5: O(N) note caps, deduplicated queue IDs, and guarded flushDraftIntoPendingNotes (#10702)', () => {
  it('enforces NOTES_BODY_MAX in linear O(N) time inside sanitizePendingRecordingNotes', () => {
    // Feed a large array of bookmarks; each "[00:01] ★" is 9 code points + 1 newline = 10 per item after the first.
    const largeInput: PendingRecordingNote[] = Array.from({ length: 5000 }, (_, idx) => ({
      elapsedSeconds: idx % 3600,
    }));
    const startMs = Date.now();
    const sanitized = sanitizePendingRecordingNotes(largeInput);
    const elapsedMs = Date.now() - startMs;

    expect(sanitized.length).toBeGreaterThan(500);
    expect(countNotesBodyPoints(sanitized)).toBeLessThanOrEqual(NOTES_BODY_MAX);
    // Adding one more bookmark would exceed NOTES_BODY_MAX.
    expect(countNotesBodyPoints([...sanitized, { elapsedSeconds: 0 }])).toBeGreaterThan(NOTES_BODY_MAX);
    // Linear loop completes far faster than O(N^2).
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('deduplicates IDs and skips blank/non-string IDs in selectRetryableFailedIds and collectNewConsentRejectionIds', () => {
    const retryItems = [
      { id: 'f-1', status: 'failed' as const, retryable: true },
      { id: 'f-1', status: 'failed' as const, retryable: true },
      { id: '  ', status: 'failed' as const, retryable: true },
      { id: '', status: 'failed' as const, retryable: true },
      { id: null as unknown as string, status: 'failed' as const, retryable: true },
      { id: 'f-2', status: 'failed' as const, retryable: true },
    ];
    expect(selectRetryableFailedIds(retryItems)).toEqual(['f-1', 'f-2']);
    expect(shouldShowRetryAllFailed(retryItems)).toBe(true);

    // Duplicate of a single item must not falsely trigger Retry All (>= 2 unique items).
    expect(
      shouldShowRetryAllFailed([
        { id: 'only-one', status: 'failed', retryable: true },
        { id: 'only-one', status: 'failed', retryable: true },
      ]),
    ).toBe(false);

    expect(selectRetryableFailedIds(null as unknown as typeof retryItems)).toEqual([]);

    const seen = new Set<string>(['already-seen']);
    const rejectionItems = [
      { id: 'already-seen', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'dup-1', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'dup-1', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: '   ', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 123 as unknown as string, status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'new-2', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
    ];
    expect(collectNewConsentRejectionIds(rejectionItems, seen)).toEqual(['dup-1', 'new-2']);
    expect(collectNewConsentRejectionIds(null as unknown as typeof rejectionItems, seen)).toEqual([]);
  });

  it('handles non-string noteDraft and non-array pendingNotes safely in flushDraftIntoPendingNotes', () => {
    const existing: PendingRecordingNote[] = [{ elapsedSeconds: 10, text: 'Ghi chú sẵn' }];
    expect(flushDraftIntoPendingNotes(existing, null as unknown as string, 15_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(existing, undefined as unknown as string, 15_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(existing, 42 as unknown as string, 15_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(existing, '\u200B\u202E\uD83D', 15_000)).toEqual(existing);

    expect(
      flushDraftIntoPendingNotes('not-an-array' as unknown as PendingRecordingNote[], 'Ghi chú mới', 12_000),
    ).toEqual([{ elapsedSeconds: 12, text: 'Ghi chú mới' }]);
    expect(
      flushDraftIntoPendingNotes(123 as unknown as PendingRecordingNote[], null as unknown as string, 12_000),
    ).toEqual([]);
  });
});

describe('Requirement 6: Hermes regex safety, extended Unicode scrubbing, and invisible-title prefill (#11191)', () => {
  it('contains zero ES2018 Unicode property escapes, zero regex lookbehinds, and zero em dashes in recording-model.ts', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'recording-model.ts'),
      'utf8',
    );
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    for (const token of forbiddenTokens) {
      expect(src, `recording-model.ts must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toContain('\u2014');
  });

  it('applies 1-tap prefill in resolveRecordPrefillDraft when currentTitle contains only invisible or control characters', () => {
    const agendaId = '00000000-0000-4000-8000-000000000a01';
    for (const invisibleTitle of [
      '\u200B\u202E\uFEFF',
      '\u3164\u2800\uFFA0\u034F',
      '\u0007\u0085\u2028\u2029\uD83D',
      '\u0600\u06DD\u070F\u{110BD}\u{13430}\u{1BCA0}\u{1D173}\u{E0041}\u{E0100}',
    ]) {
      expect(
        resolveRecordPrefillDraft({
          hasActiveRecording: false,
          isRecorderBusy: false,
          currentTitle: invisibleTitle,
          currentAgendaId: null,
          prefill: { title: 'Họp chốt kế hoạch'.normalize('NFD'), agendaId },
        }),
        JSON.stringify(invisibleTitle),
      ).toEqual({
        applied: true,
        title: 'Họp chốt kế hoạch',
        agendaId,
      });
    }

    // Real visible title still blocks overwrite.
    expect(
      resolveRecordPrefillDraft({
        hasActiveRecording: false,
        isRecorderBusy: false,
        currentTitle: '\u200BTiêu đề người dùng gõ',
        currentAgendaId: null,
        prefill: { title: 'Họp khác', agendaId },
      }),
    ).toEqual({
      applied: false,
      title: '\u200BTiêu đề người dùng gõ',
      agendaId: null,
    });
  });

  it('strips extended BMP/supplementary Cf controls, variation selectors, and invisible fillers across title, note, and filename helpers', () => {
    const noise =
      '\u00AD\u034F\u0600\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u115F\u1160\u180B\u180E' +
      '\u200B\u200F\u202A\u202E\u2060\u206F\u2800\u3164\uFE00\uFE0F\uFEFF\uFFA0\uFFF9\uFFFB' +
      '\u{110BD}\u{110CD}\u{13430}\u{1343F}\u{1BCA0}\u{1BCA3}\u{1D173}\u{1D17A}\u{E0000}\u{E007F}\u{E0100}\u{E01EF}';

    const cleanTitle = normalizeMeetingTitle(`${noise}${'Họp giao ban'.normalize('NFD')}😀`);
    expect(cleanTitle).toBe('Họp giao ban😀');
    expect(cleanTitle).toBe(cleanTitle.normalize('NFC'));

    const cleanNote = sanitizeQuickNoteText(`${noise}${'Chốt giá mới'.normalize('NFD')}`);
    expect(cleanNote).toBe('Chốt giá mới');
    expect(cleanNote).toBe(cleanNote.normalize('NFC'));

    const cleanFile = sanitizeAudioFilename(`${noise}${'Cuộc họp'.normalize('NFD')}.wav`, 'audio/mp4');
    expect(cleanFile).toBe('Cuộc họp.m4a');
    expect(cleanFile).toBe(cleanFile.normalize('NFC'));
    expect(sanitizeAudioFilename(noise, 'audio/mp4')).toBe('ghi-am-cuoc-hop.m4a');
  });
});
