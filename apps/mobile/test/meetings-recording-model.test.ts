// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createActiveRecordingStore } from '../src/screens/meetings/active-recording.ts';
import {
  allowedConsentMethodsForPolicy,
  appendPendingMomentNote,
  appendPendingRecordingNote,
  collectNewConsentRejectionIds,
  CONSENT_NOTICE_VERSION,
  consentMethodAllowedForPolicy,
  consentMethodLabelKey,
  countNotesBodyPoints,
  DEFAULT_STANDARD_CONSENT_METHOD,
  DEFAULT_SUMMARY_TEMPLATE,
  elapsedSecondsFromDurationMs,
  formatMomentTagPrefix,
  formatNoteTimestamp,
  formatQuickNoteLine,
  formatRecordingClock,
  isBuiltInSummaryTemplate,
  isMobileMomentTag,
  MAX_MEETING_AUDIO_BYTES,
  MEETING_SUMMARY_TEMPLATES,
  MEETING_TITLE_MAX,
  MOBILE_MOMENT_TAGS,
  momentTagLabelKey,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  normalizeMeetingAudioMimeType,
  normalizeSummaryTemplate,
  RECORDING_NOTICE_TEXT,
  requiresPreRecordingConsentBox,
  resolveEffectiveConsentPolicy,
  sanitizeAudioFilename,
  sanitizePendingRecordingNotes,
  sanitizeQuickNoteText,
  summaryTemplateLabelKey,
  validatePreRecordingConsent,
  validateRecordedAudioAsset,
} from '../src/screens/meetings/recording-model.ts';

describe('pre-audio consent gate validation', () => {
  it('allows 1-click standard recording without consent UI interaction while blocking viewer, bad title, and platform_notice', () => {
    expect(DEFAULT_STANDARD_CONSENT_METHOD).toBe('told_at_start');
    expect(requiresPreRecordingConsentBox('standard')).toBe(false);
    expect(requiresPreRecordingConsentBox('strict')).toBe(true);

    expect(
      validatePreRecordingConsent({
        title: 'Họp giao ban sáng',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: null,
        consentConfirmed: false,
        consentPolicy: 'standard',
        role: 'member',
      }),
    ).toEqual({
      ok: true,
      value: {
        title: 'Họp giao ban sáng',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentNoticeVersion: CONSENT_NOTICE_VERSION,
        consentConfirmed: true,
      },
    });

    expect(
      validatePreRecordingConsent({
        title: 'Weekly sync',
        language: 'en',
        visibility: 'org',
        consentMethod: undefined,
        consentConfirmed: false,
        consentPolicy: 'standard',
        role: 'owner',
      }),
    ).toEqual({
      ok: true,
      value: {
        title: 'Weekly sync',
        language: 'en',
        visibility: 'org',
        consentMethod: 'told_at_start',
        consentNoticeVersion: CONSENT_NOTICE_VERSION,
        consentConfirmed: true,
      },
    });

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
  });

  it('enforces strict org consent policy (requires written method and explicit confirmation)', () => {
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
        consentMethod: null,
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'admin',
      }),
    ).toEqual({ ok: false, reason: 'invalid_consent_method' });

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
        title: 'Họp hội đồng',
        language: 'vi',
        visibility: 'org',
        consentMethod: 'in_writing',
        consentConfirmed: false,
        consentPolicy: 'strict',
        role: 'admin',
      }),
    ).toEqual({ ok: false, reason: 'consent_not_confirmed' });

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

  it('resolves effective consent policy fail-closed on strict fallback or online query error', () => {
    expect(
      resolveEffectiveConsentPolicy({
        policy: 'standard',
        isReadOnly: false,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('standard');
    expect(
      resolveEffectiveConsentPolicy({
        policy: undefined,
        isReadOnly: true,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('standard');
    expect(
      resolveEffectiveConsentPolicy({
        policy: 'strict',
        isReadOnly: false,
        policyQueryError: false,
        strictFallbackAfterReject: false,
      }),
    ).toBe('strict');
    expect(
      resolveEffectiveConsentPolicy({
        policy: 'standard',
        isReadOnly: false,
        policyQueryError: true,
        strictFallbackAfterReject: true,
      }),
    ).toBe('strict');
    expect(
      resolveEffectiveConsentPolicy({
        policy: undefined,
        isReadOnly: false,
        policyQueryError: true,
        strictFallbackAfterReject: false,
      }),
    ).toBe('strict');
  });

  it('detects unseen CONSENT_METHOD_NOT_ALLOWED queue failures for immediate policy invalidation', () => {
    const seen = new Set<string>(['already-seen']);
    const items = [
      { id: 'already-seen', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'new-reject', status: 'failed' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'other-err', status: 'failed' as const, lastErrorCode: 'NETWORK_ERROR' },
      { id: 'queued-item', status: 'queued' as const, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' },
      { id: 'uploaded-item', status: 'uploaded' as const, lastErrorCode: null },
    ];
    expect(collectNewConsentRejectionIds(items, seen)).toEqual(['new-reject']);
    seen.add('new-reject');
    expect(collectNewConsentRejectionIds(items, seen)).toEqual([]);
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
    expect(recordScreenSource).toContain('requiresPreRecordingConsentBox');
    expect(recordScreenSource).toContain('resolveEffectiveConsentPolicy');
    expect(recordScreenSource).toContain('showConsentBox');
    expect(recordScreenSource).toContain('strictFallbackAfterReject');
    expect(recordScreenSource).toContain('DEFAULT_STANDARD_CONSENT_METHOD');
    expect(recordScreenSource).toContain('collectNewConsentRejectionIds');
    expect(recordScreenSource).toContain("queryKey: ['meetings', 'consent-policy', serverUrl, orgSlug, normalizedUserId, queueEpoch]");
    expect(recordScreenSource).toContain('invalidateQueries');
    expect(recordScreenSource).toContain('meetings.record.setupHeading');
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
    expect(recordScreenSource).toContain('accessibilityLiveRegion');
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

  it('stamps live quick notes and [mm:ss] bookmarks, enforces NOTES_BODY_MAX, and updates activeRecordingStore across unmounts', () => {
    expect(elapsedSecondsFromDurationMs(-100)).toBe(0);
    expect(elapsedSecondsFromDurationMs(65_900)).toBe(65);
    expect(elapsedSecondsFromDurationMs(99_000_000)).toBe(86_400);

    expect(formatNoteTimestamp(65)).toBe('[01:05]');
    expect(formatNoteTimestamp(3723)).toBe('[1:02:03]');
    expect(formatQuickNoteLine(65)).toBe('[01:05] ★');
    expect(formatQuickNoteLine(65, '  Chốt\ngiá\u0007 với khách  ')).toBe('[01:05] Chốt giá với khách');
    expect(sanitizeQuickNoteText('a'.repeat(NOTES_APPEND_TEXT_MAX + 50)).length).toBe(NOTES_APPEND_TEXT_MAX);

    const b1 = appendPendingRecordingNote([], { durationMs: 12_900 });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;
    expect(b1.note).toEqual({ elapsedSeconds: 12 });

    const emptyText = appendPendingRecordingNote(b1.notes, { durationMs: 15_000, text: '   \n\t  ' });
    expect(emptyText).toEqual({ ok: false, reason: 'empty_text' });

    const q1 = appendPendingRecordingNote(b1.notes, { durationMs: 75_000, text: 'Chốt tiến độ quý 4' });
    expect(q1.ok).toBe(true);
    if (!q1.ok) return;
    expect(countNotesBodyPoints(q1.notes)).toBe('[00:12] ★\n[01:15] Chốt tiến độ quý 4'.length);

    // Fill right near NOTES_BODY_MAX and reject overflow without mutating existing notes.
    const bigLine = 'x'.repeat(NOTES_APPEND_TEXT_MAX);
    let list = q1.notes;
    while (countNotesBodyPoints(list) + 1 + `[01:15] ${bigLine}`.length <= NOTES_BODY_MAX) {
      const added = appendPendingRecordingNote(list, { durationMs: 75_000, text: bigLine });
      expect(added.ok).toBe(true);
      if (!added.ok) break;
      list = added.notes;
    }
    const overflow = appendPendingRecordingNote(list, { durationMs: 80_000, text: bigLine });
    expect(overflow).toEqual({ ok: false, reason: 'too_long' });

    expect(
      sanitizePendingRecordingNotes([
        { elapsedSeconds: -1, text: 'bad' },
        { elapsedSeconds: 12, text: '  ok  ' },
        { elapsedSeconds: 30 },
      ]),
    ).toEqual([{ elapsedSeconds: 12, text: 'ok' }, { elapsedSeconds: 30 }]);

    // Active recording store preserves pre-tag IDs and pendingNotes through update().
    const store = createActiveRecordingStore();
    store.set({
      serverUrl: 'https://ludy.test',
      orgId: '11111111-1111-4111-8111-111111111111',
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp khách hàng',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'told_at_start',
      consentPolicy: 'standard',
      projectId: '22222222-2222-4222-8222-222222222222',
      partyId: '33333333-3333-4333-8333-333333333333',
      pendingNotes: [],
    });
    store.update((cur) => ({ ...cur, pendingNotes: q1.notes }));
    expect(store.get()?.projectId).toBe('22222222-2222-4222-8222-222222222222');
    expect(store.get()?.partyId).toBe('33333333-3333-4333-8333-333333333333');
    expect(store.get()?.pendingNotes).toEqual(q1.notes);

    // Source wiring guards for Slice 3c HUD and pre-tagging pickers.
    expect(recordScreenSource).toContain('loadMeetingLinkTargets');
    expect(recordScreenSource).toContain('appendPendingRecordingNote');
    expect(recordScreenSource).toContain('recorderStatus.durationMs');
    expect(recordScreenSource).toContain('minHeight: 48');
    expect(recordScreenSource).toContain('accessibilityLiveRegion');
  });

  it('normalizes the 5 Vietnamese summary templates, maps i18n keys, persists selection in activeRecordingStore, and wires Slice 3d picker', () => {
    expect(MEETING_SUMMARY_TEMPLATES).toEqual(['general', 'briefing', 'customer', 'supplier', 'one_on_one']);
    expect(DEFAULT_SUMMARY_TEMPLATE).toBe('general');

    for (const tpl of MEETING_SUMMARY_TEMPLATES) {
      expect(isBuiltInSummaryTemplate(tpl)).toBe(true);
      expect(normalizeSummaryTemplate(tpl)).toBe(tpl);
      expect(summaryTemplateLabelKey(tpl)).toBe(`meetings.record.template.${tpl}`);
    }

    expect(isBuiltInSummaryTemplate('custom')).toBe(false);
    expect(isBuiltInSummaryTemplate('unknown')).toBe(false);
    expect(normalizeSummaryTemplate(undefined)).toBe('general');
    expect(normalizeSummaryTemplate(null)).toBe('general');
    expect(normalizeSummaryTemplate('custom')).toBe('general');

    const store = createActiveRecordingStore();
    store.set({
      serverUrl: 'https://ludy.test',
      orgId: '11111111-1111-4111-8111-111111111111',
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp nhà cung cấp',
      language: 'vi',
      visibility: 'attendees',
      summaryTemplate: 'supplier',
      consentMethod: 'in_writing',
      consentPolicy: 'strict',
    });
    expect(store.get()?.summaryTemplate).toBe('supplier');

    expect(recordScreenSource).toContain('MEETING_SUMMARY_TEMPLATES');
    expect(recordScreenSource).toContain('summaryTemplateLabelKey');
    expect(recordScreenSource).toContain('summaryTemplate: meta.summaryTemplate ?? DEFAULT_SUMMARY_TEMPLATE');
  });

  it('formats canonical moment tags, appends 1-tap and tagged inline notes without duplicates, and wires RecordMeetingScreen strip (#12366)', () => {
    expect(MOBILE_MOMENT_TAGS).toEqual(['important', 'action', 'decision', 'pricing']);
    expect(isMobileMomentTag('important')).toBe(true);
    expect(isMobileMomentTag('pricing')).toBe(true);
    expect(isMobileMomentTag('unknown')).toBe(false);
    expect(isMobileMomentTag('__proto__')).toBe(false);

    for (const tag of MOBILE_MOMENT_TAGS) {
      expect(momentTagLabelKey(tag)).toBe(`meetings.record.momentTag.${tag}`);
    }

    expect(formatMomentTagPrefix('important', 'vi')).toBe('[Quan trọng]');
    expect(formatMomentTagPrefix('action', 'vi')).toBe('[Việc cần làm]');
    expect(formatMomentTagPrefix('decision', 'vi')).toBe('[Quyết định]');
    expect(formatMomentTagPrefix('pricing', 'vi')).toBe('[Giá/Chốt]');
    expect(formatMomentTagPrefix('important', 'en')).toBe('[Important]');
    expect(formatMomentTagPrefix('action', 'en')).toBe('[Action]');
    expect(formatMomentTagPrefix('decision', 'en')).toBe('[Decision]');
    expect(formatMomentTagPrefix('pricing', 'en')).toBe('[Pricing/Deal]');

    // 1-tap empty draft appends canonical tag only.
    const tap1 = appendPendingMomentNote([], {
      durationMs: 65_400,
      tag: 'important',
      locale: 'vi',
      draftText: '   \u200B  ',
    });
    expect(tap1.ok).toBe(true);
    if (!tap1.ok) return;
    expect(tap1.note).toEqual({ elapsedSeconds: 65, text: '[Quan trọng]' });
    expect(tap1.includedDraft).toBe(false);

    // Inline tagged note strips duplicate leading canonical or legacy tags.
    const tap2 = appendPendingMomentNote(tap1.notes, {
      durationMs: 90_000,
      tag: 'pricing',
      locale: 'vi',
      draftText: '[Quyết định]  [Câu hỏi] Giảm 10% nếu ký trong tuần  ',
    });
    expect(tap2.ok).toBe(true);
    if (!tap2.ok) return;
    expect(tap2.note).toEqual({
      elapsedSeconds: 90,
      text: '[Giá/Chốt] Giảm 10% nếu ký trong tuần',
    });
    expect(tap2.includedDraft).toBe(true);

    // Non-tag bracket prefixes stay intact.
    const tap3 = appendPendingMomentNote(tap2.notes, {
      durationMs: 120_000,
      tag: 'decision',
      locale: 'en',
      draftText: '[Q4] Approve launch date',
    });
    expect(tap3.ok).toBe(true);
    if (!tap3.ok) return;
    expect(tap3.note).toEqual({
      elapsedSeconds: 120,
      text: '[Decision] [Q4] Approve launch date',
    });

    // Source wiring guards for Moment Bookmark strip.
    expect(recordScreenSource).toContain('MOBILE_MOMENT_TAGS');
    expect(recordScreenSource).toContain('momentTagLabelKey');
    expect(recordScreenSource).toContain('appendPendingMomentNote');
    expect(recordScreenSource).toContain('meetings.record.momentTagA11y');
    expect(recordScreenSource).toContain('meetings.record.momentSaved');
  });
});
