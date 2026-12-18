// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit and hygiene tests for Mobile Meetings Slice 3x (#9775, Refs #4889):
// (1) Inline Place Editor validation (200 code points, astral chars, null/whitespace clear, basedOn, cache updates),
// (2) Spoken Voice-Cue Draft deterministic scan gating and result sanitization,
// (3) Reader Catch-Up deterministic `yourItems` (AI-off), Vy citations, urgency classification, and plain-text sanitization,
// (4) Private Machine Translation & Published Bilingual Minutes (prefill, validation, hidden chars, 300 KB limit, copy/share without raw UUIDs),
// (5) Strict viewer / non-recorder / offline / AI-off / revocation / 401 escalation / 403 & domain error mappings across all 11 wrappers,
// (6) React Query prefix eviction (`catch-up`, `translations`, `translation-status`, `minutes-versions`),
//     source hygiene (zero em dashes, zero contract-package mentions in src/**, independent seq refs, Vy-only AI rule), and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  draftVoiceCues,
  loadMeetingCatchUpStatus,
  loadMeetingMinutesVersions,
  loadMeetingTranslations,
  loadMeetingTranslationSource,
  loadMeetingTranslationStatus,
  publishMeetingMinutesVersion,
  runMeetingTranslation,
  setMeetingPlace,
  unpublishMeetingMinutesVersion,
  writeMeetingCatchUp,
} from '../src/screens/meetings/actions.ts';
import {
  buildMeetingSetPlacePayload,
  buildMinutesVersionPublishPayload,
  canDraftVoiceCues,
  canEditMeetingPlace,
  canManageMinutesVersions,
  canTranslateStage,
  canViewCatchUpCard,
  canViewMinutesVersions,
  catchUpRunErrorCodeKey,
  classifyCatchUpItemUrgency,
  cleanMeetingPlaceText,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  formatCatchUpPlainText,
  formatPublishedMinutesVersionForShare,
  hasMinutesVersionHiddenChars,
  invalidateMeetingQueriesAfterRedaction,
  MEETING_PLACE_MAX,
  prefillMinutesVersionDraft,
  safeMeetingErrorKey,
  sanitizeCatchUpAnswer,
  sanitizeCatchUpStatus,
  sanitizeMinutesVersions,
  sanitizeTranslations,
  sanitizeTranslationSource,
  sanitizeTranslationStatus,
  sanitizeVoiceCueDrafted,
  translationCodeLabelKey,
  translationLanguageNameKey,
  translationRunErrorCodeKey,
  updateMeetingPlaceInCaches,
  validateMeetingPlace,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const TASK_1 = '00000000-0000-4000-8000-000000000401';
const RUN_1 = '00000000-0000-4000-8000-000000000501';
const HASH_64 = 'b'.repeat(64);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function makeDomainError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    ...(retryAfterSeconds !== undefined ? { data: { retryAfterSeconds } } : {}),
  });
}

describe('Slice 3x: Inline Place Editor & Spoken Voice-Cue helpers (#9775)', () => {
  it('validates meeting place by Unicode code points, strips invisible chars, and allows clearing via null/whitespace', () => {
    expect(cleanMeetingPlaceText('  Phòng\u200B  A\n tầng 3  ')).toBe('Phòng A tầng 3');
    expect(validateMeetingPlace('   ')).toEqual({ ok: true, place: null, unchanged: false });
    expect(validateMeetingPlace(null, null)).toEqual({ ok: true, place: null, unchanged: true });
    expect(validateMeetingPlace('Phòng A', 'Phòng A')).toEqual({
      ok: true,
      place: 'Phòng A',
      unchanged: true,
    });

    // 200 astral emoji characters = 200 code points (400 UTF-16 code units) -> valid!
    const exact200Emoji = '🏢'.repeat(MEETING_PLACE_MAX);
    expect(exact200Emoji.length).toBe(400);
    expect(validateMeetingPlace(exact200Emoji)).toEqual({
      ok: true,
      place: exact200Emoji,
      unchanged: false,
    });

    const tooLong201 = 'a'.repeat(MEETING_PLACE_MAX + 1);
    expect(validateMeetingPlace(tooLong201)).toEqual({ ok: false, reason: 'too-long' });
    expect(buildMeetingSetPlacePayload({ meetingId: MEETING_1, place: tooLong201 })).toEqual({
      ok: false,
      reason: 'meeting-place-too-long',
    });
    expect(buildMeetingSetPlacePayload({ meetingId: 'not-uuid', place: 'Room B' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('updates detail and list caches in place when meeting place changes', () => {
    const qc = new QueryClient();
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const listKey = ['meetings', 'list', SERVER, ORG_A, USER_1, ''] as const;

    qc.setQueryData(detailKey, {
      meeting: { id: MEETING_1, title: 'Họp tuần', place: null },
    });
    qc.setQueryData(listKey, {
      pages: [[{ id: MEETING_1, title: 'Họp tuần', place: null }, { id: MEETING_2, title: 'Khác', place: 'Old' }]],
      pageParams: [undefined],
    });

    updateMeetingPlaceInCaches(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      place: 'Phòng họp B',
    });

    const detail = qc.getQueryData<{ meeting: { place: string | null } }>(detailKey);
    const list = qc.getQueryData<{ pages: Array<Array<{ id: string; place: string | null }>> }>(listKey);
    expect(detail?.meeting.place).toBe('Phòng họp B');
    expect(list?.pages[0]?.[0]?.place).toBe('Phòng họp B');
    expect(list?.pages[0]?.[1]?.place).toBe('Old');
  });

  it('gates place edit and voice-cue draft strictly to online non-viewer recorders', () => {
    expect(canEditMeetingPlace({ isRecorder: true, role: 'member', isReadOnly: false })).toBe(true);
    expect(canEditMeetingPlace({ isRecorder: false, role: 'owner', isReadOnly: false })).toBe(false);
    expect(canEditMeetingPlace({ isRecorder: true, role: 'viewer', isReadOnly: false })).toBe(false);
    expect(canEditMeetingPlace({ isRecorder: true, role: 'owner', isReadOnly: true })).toBe(false);

    expect(canDraftVoiceCues({ isRecorder: true, role: 'member', hasTranscript: true })).toBe(true);
    expect(canDraftVoiceCues({ isRecorder: true, role: 'member', hasTranscript: false })).toBe(false);
    expect(canDraftVoiceCues({ isRecorder: false, role: 'owner', hasTranscript: true })).toBe(false);
    expect(canDraftVoiceCues({ isRecorder: true, role: 'viewer', hasTranscript: true })).toBe(false);
    expect(canDraftVoiceCues({ isRecorder: true, role: 'owner', hasTranscript: true, isReadOnly: true })).toBe(false);

    expect(sanitizeVoiceCueDrafted(null, MEETING_1)).toBeNull();
    expect(
      sanitizeVoiceCueDrafted(
        { meetingId: MEETING_1.toUpperCase(), found: 4, created: 2, duplicate: 1, empty: 1, full: -3 },
        MEETING_1,
      ),
    ).toEqual({
      meetingId: MEETING_1,
      found: 4,
      created: 2,
      duplicate: 1,
      empty: 1,
      full: 0,
    });
  });
});

describe('Slice 3x: Reader Catch-Up helpers & sanitization (#9775)', () => {
  it('gates Catch-Up strictly to non-recorder non-viewer readers on published minutes', () => {
    expect(canViewCatchUpCard({ isRecorder: false, role: 'member', hasPublishedMinutes: true })).toBe(true);
    expect(canViewCatchUpCard({ isRecorder: true, role: 'owner', hasPublishedMinutes: true })).toBe(false);
    expect(canViewCatchUpCard({ isRecorder: false, role: 'viewer', hasPublishedMinutes: true })).toBe(false);
    expect(canViewCatchUpCard({ isRecorder: false, role: 'member', hasPublishedMinutes: false })).toBe(false);
    expect(
      canViewCatchUpCard({
        isRecorder: false,
        role: 'member',
        hasPublishedMinutes: true,
        resultsRestricted: true,
      }),
    ).toBe(false);
  });

  it('sanitizes Catch-Up status and answer, classifies urgency, and formats plain text with zero raw UUIDs', () => {
    const status = sanitizeCatchUpStatus(
      {
        meetingId: MEETING_1.toUpperCase(),
        available: false,
        reason: 'off',
        yourItems: [
          {
            itemId: ITEM_1.toUpperCase(),
            title: 'Gửi báo giá Q1\u0007',
            who: 'Minh An',
            when: 'hôm qua',
            whenDate: '2026-12-17',
            status: 'suggested',
            taskId: TASK_1.toUpperCase(),
            matchedBy: 'user_id',
          },
          // Duplicate itemId dropped
          {
            itemId: ITEM_1,
            title: 'Duplicate',
            who: 'Minh An',
            when: '',
            whenDate: null,
            status: 'accepted',
            taskId: null,
            matchedBy: 'name',
          },
        ],
        estimate: null,
      },
      MEETING_1,
    );
    expect(status?.meetingId).toBe(MEETING_1);
    expect(status?.available).toBe(false);
    expect(status?.reason).toBe('off');
    expect(status?.yourItems).toHaveLength(1);
    expect(status?.yourItems[0]?.title).toBe('Gửi báo giá Q1');
    expect(classifyCatchUpItemUrgency(status!.yourItems[0]!, '2026-12-18')).toBe('overdue');
    expect(classifyCatchUpItemUrgency({ whenDate: '2026-12-18' }, '2026-12-18')).toBe('today');
    expect(classifyCatchUpItemUrgency({ whenDate: '2026-12-20' }, '2026-12-18')).toBe('normal');

    const answer = sanitizeCatchUpAnswer({
      state: 'written',
      errorCode: null,
      lines: [
        { text: 'Đã chốt kế hoạch giao hàng đợt 1.', cite: { kind: 'decision', index: 1 } },
        { text: 'Bạn cần gửi báo giá Q1.', cite: { kind: 'item', itemId: ITEM_1.toUpperCase() } },
        // Invalid short text dropped
        { text: 'ok', cite: { kind: 'decision', index: 2 } },
      ],
      dropped: 2,
    });
    expect(answer?.lines).toHaveLength(2);
    expect(answer?.dropped).toBe(2);

    const plainVi = formatCatchUpPlainText({
      meetingTitle: `Họp giao ban \u2014 ${MEETING_1}`,
      yourItems: status!.yourItems,
      vyAnswer: {
        ...answer!,
        lines: [
          { text: `Đã chốt kế hoạch \u2014 ref ${ITEM_1}.`, cite: { kind: 'decision', index: 1 } },
          { text: 'Bạn cần gửi báo giá Q1.', cite: { kind: 'item', itemId: ITEM_1 } },
        ],
      },
      locale: 'vi',
    });
    expect(plainVi).toContain('Gửi báo giá Q1');
    expect(plainVi).toContain('[Quyết định #1]');
    expect(plainVi).toContain('[Việc cần làm]');
    expect(plainVi).not.toMatch(UUID_RE);
    expect(plainVi).not.toContain('\u2014');

    expect(catchUpRunErrorCodeKey('CATCH_UP_REDACTED')).toBe('meetings.detail.catchUp.codes.CATCH_UP_REDACTED');
    expect(catchUpRunErrorCodeKey('UNKNOWN_XYZ')).toBe('meetings.detail.catchUp.codes.default');
  });
});

describe('Slice 3x: Translation & Published Bilingual Minutes helpers (#9775)', () => {
  it('prefills recorder bilingual draft from fresh translation, published version, or blank and validates publish payloads', () => {
    const source = sanitizeTranslationSource({
      meetingId: MEETING_1,
      stage: 'published',
      from: 'vi',
      to: 'en',
      hash: HASH_64,
      segments: [
        { key: 'summary', text: 'Tóm tắt họp tuần.' },
        { key: 'decision:0', text: 'Chốt giá 15.000.000 đ.' },
        { key: `item:${ITEM_1}`, text: 'Gửi hợp đồng.' },
      ],
    });
    expect(source).not.toBeNull();

    const translations = sanitizeTranslations(
      {
        meetingId: MEETING_1,
        translations: [
          {
            stage: 'published',
            from: 'vi',
            to: 'en',
            stale: false,
            createdAt: '2026-12-18T05:00:00.000Z',
            segments: [
              { key: 'summary', text: 'Weekly meeting summary.', state: 'ok', codes: [] },
              { key: 'decision:0', text: 'Approve price 15,000,000 VND.', state: 'warn', codes: ['NUMBER_DROPPED'] },
              { key: `item:${ITEM_1}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
            ],
          },
        ],
      },
      MEETING_1,
    );
    const fresh = translations?.translations[0] ?? null;

    // Refused segment becomes blank so recorder must manually review/type it
    const prefilledFromAi = prefillMinutesVersionDraft({
      sourceSegments: source!.segments,
      freshTranslation: fresh,
    });
    expect(prefilledFromAi).toEqual({
      summary: 'Weekly meeting summary.',
      'decision:0': 'Approve price 15,000,000 VND.',
      [`item:${ITEM_1}`]: '',
    });

    // Incomplete draft rejected cleanly
    expect(
      buildMinutesVersionPublishPayload({
        meetingId: MEETING_1,
        language: 'en',
        hash: HASH_64,
        sourceSegments: source!.segments,
        draft: prefilledFromAi,
      }),
    ).toEqual({ ok: false, reason: 'incomplete', missingCount: 1 });

    // Hidden bidi/zero-width character rejected, while normal newline/tab allowed
    expect(hasMinutesVersionHiddenChars('Line 1\n\tLine 2')).toBe(false);
    expect(hasMinutesVersionHiddenChars('Hidden\u202Eoverride')).toBe(true);
    expect(
      buildMinutesVersionPublishPayload({
        meetingId: MEETING_1,
        language: 'en',
        hash: HASH_64,
        sourceSegments: source!.segments,
        draft: {
          summary: 'Summary\u200Bhidden',
          'decision:0': 'Approve price 15,000,000 VND.',
          [`item:${ITEM_1}`]: 'Send contract.',
        },
      }),
    ).toEqual({ ok: false, reason: 'hidden-chars' });

    // Complete clean manual draft builds in strict source segment order
    const built = buildMinutesVersionPublishPayload({
      meetingId: MEETING_1,
      language: 'en',
      hash: HASH_64,
      runId: RUN_1,
      sourceSegments: source!.segments,
      draft: {
        summary: 'Weekly meeting summary.',
        'decision:0': 'Approve price 15,000,000 VND.',
        [`item:${ITEM_1}`]: 'Send contract.',
      },
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.segments.map((s) => s.key)).toEqual([
        'summary',
        'decision:0',
        `item:${ITEM_1}`,
      ]);
      expect(built.payload.runId).toBe(RUN_1);
    }

    // Blank prefill when AI is off and no published version exists
    expect(
      prefillMinutesVersionDraft({
        sourceSegments: source!.segments,
        freshTranslation: null,
        existingVersion: null,
      }),
    ).toEqual({
      summary: '',
      'decision:0': '',
      [`item:${ITEM_1}`]: '',
    });
  });

  it('sanitizes published versions and formats Copy/Share plain text with zero raw UUIDs', () => {
    const versions = sanitizeMinutesVersions(
      {
        meetingId: MEETING_1,
        from: 'vi',
        versions: [
          {
            language: 'en',
            publishedAt: '2026-12-18T05:15:00.000Z',
            segments: [
              { key: 'summary', text: 'Reviewed Q1 delivery milestones.' },
              { key: 'decision:0', text: 'Ship phase 1 on Dec 25.' },
              { key: `item:${ITEM_1}`, text: 'Send signed contract to partner@example.com' },
            ],
          },
        ],
      },
      MEETING_1,
    );
    expect(versions?.versions).toHaveLength(1);

    const shareText = formatPublishedMinutesVersionForShare({
      title: `Họp triển khai Q1 \u2014 ${MEETING_1}`,
      heldAtLabel: '18/12/2026 09:00',
      place: `Room A \u2014 ${TASK_1}`,
      version: {
        ...versions!.versions[0]!,
        segments: [
          { key: 'summary', text: `Reviewed Q1 milestones \u2014 ${MEETING_1}.` },
          { key: 'decision:0', text: 'Ship phase 1 on Dec 25.' },
          { key: `item:${ITEM_1}`, text: 'Send signed contract to partner@example.com' },
        ],
      },
      publishedItems: [
        { id: ITEM_1, who: 'Minh An', when: 'thứ Sáu', whenDate: '2026-12-20' },
      ],
      locale: 'vi',
    });
    expect(shareText).toContain('Reviewed Q1 milestones - .');
    expect(shareText).toContain('Ship phase 1 on Dec 25.');
    expect(shareText).toContain('Send signed contract to partner@example.com (Minh An, 2026-12-20)');
    expect(shareText).not.toMatch(UUID_RE);
    expect(shareText).not.toContain('\u2014');

    expect(translationRunErrorCodeKey('TRANSLATE_TIMEOUT')).toBe(
      'meetings.detail.translation.codes.TRANSLATE_TIMEOUT',
    );
    expect(translationRunErrorCodeKey('UNKNOWN')).toBe('meetings.detail.translation.codes.default');
    expect(translationCodeLabelKey('DATE_CHANGED')).toBe(
      'meetings.detail.translation.marks.DATE_CHANGED',
    );
    expect(translationLanguageNameKey('ja')).toBe('meetings.detail.translation.lang.ja');
    expect(canViewMinutesVersions({ role: 'member', hasPublishedMinutes: true })).toBe(true);
    expect(canViewMinutesVersions({ role: 'viewer', hasPublishedMinutes: true })).toBe(false);
    expect(canManageMinutesVersions({ isRecorder: true, role: 'member', hasPublishedMinutes: true })).toBe(true);
    expect(canManageMinutesVersions({ isRecorder: false, role: 'owner', hasPublishedMinutes: true })).toBe(false);
    expect(canTranslateStage({ stage: 'draft', isRecorder: false, role: 'owner' })).toBe(false);
    expect(canTranslateStage({ stage: 'draft', isRecorder: true, role: 'member' })).toBe(true);
    expect(canTranslateStage({ stage: 'published', isRecorder: false, role: 'viewer' })).toBe(false);
    expect(sanitizeTranslationStatus({ meetingId: MEETING_1, stage: 'published', enabled: true, reason: null, from: 'vi', to: 'en', targets: ['en', 'ja'], estimate: null }, MEETING_1)?.targets).toEqual(['en', 'ja']);
  });
});

describe('Slice 3x: Strict role, offline, AI-off, 401/403 & domain-error guards across all 11 RPC wrappers (#9775)', () => {
  it('fires zero RPCs for viewer, non-recorder restricted actions, offline mode, and AI-off AI calls', async () => {
    const spy = vi.fn(async () => {
      throw new Error('RPC must never be called');
    });
    const client = {
      meetings: {
        setPlace: spy,
        voiceCue: { draft: spy },
        catchUp: { status: spy, write: spy },
        translation: { get: spy, status: spy, translate: spy, source: spy },
        minutesVersion: { get: spy, publish: spy, unpublish: spy },
      },
    } as unknown as LudyClient;

    // Viewer: zero RPCs across all 11 wrappers
    expect(await setMeetingPlace({ client }, { meetingId: MEETING_1, place: 'Room A', role: 'viewer', isRecorder: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await draftVoiceCues({ client }, { meetingId: MEETING_1, role: 'viewer', isRecorder: true, hasTranscript: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadMeetingCatchUpStatus({ client }, { meetingId: MEETING_1, role: 'viewer', isRecorder: false, hasPublishedMinutes: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await writeMeetingCatchUp({ client }, { meetingId: MEETING_1, role: 'viewer', isRecorder: false, hasPublishedMinutes: true, aiEnabled: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadMeetingMinutesVersions({ client }, { meetingId: MEETING_1, role: 'viewer', hasPublishedMinutes: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadMeetingTranslations({ client }, { meetingId: MEETING_1, role: 'viewer' })).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadMeetingTranslationStatus({ client }, { meetingId: MEETING_1, stage: 'published', role: 'viewer', isRecorder: false, aiEnabled: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await runMeetingTranslation({ client }, { meetingId: MEETING_1, stage: 'published', role: 'viewer', isRecorder: false, aiEnabled: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadMeetingTranslationSource({ client }, { meetingId: MEETING_1, stage: 'published', role: 'viewer', isRecorder: true })).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await publishMeetingMinutesVersion(
        { client },
        {
          meetingId: MEETING_1,
          language: 'en',
          hash: HASH_64,
          sourceSegments: [{ key: 'summary', text: 'A' }],
          draft: { summary: 'B' },
          role: 'viewer',
          isRecorder: true,
          hasPublishedMinutes: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await unpublishMeetingMinutesVersion(
        { client },
        { meetingId: MEETING_1, language: 'en', confirmed: true, role: 'viewer', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Non-recorder: zero RPCs for recorder-only actions & draft translation
    expect(await setMeetingPlace({ client }, { meetingId: MEETING_1, place: 'Room A', role: 'owner', isRecorder: false })).toEqual({ ok: false, reason: 'auth' });
    expect(await draftVoiceCues({ client }, { meetingId: MEETING_1, role: 'owner', isRecorder: false, hasTranscript: true })).toEqual({ ok: false, reason: 'auth' });
    expect(await loadMeetingTranslationSource({ client }, { meetingId: MEETING_1, stage: 'published', role: 'owner', isRecorder: false })).toEqual({ ok: false, reason: 'auth' });
    expect(await loadMeetingTranslationStatus({ client }, { meetingId: MEETING_1, stage: 'draft', role: 'owner', isRecorder: false, aiEnabled: true })).toEqual({ ok: false, reason: 'auth' });
    expect(await runMeetingTranslation({ client }, { meetingId: MEETING_1, stage: 'draft', role: 'owner', isRecorder: false, aiEnabled: true })).toEqual({ ok: false, reason: 'auth' });
    expect(
      await unpublishMeetingMinutesVersion(
        { client },
        { meetingId: MEETING_1, language: 'en', confirmed: true, role: 'owner', isRecorder: false },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    // Unconfirmed unpublish refused before RPC
    expect(
      await unpublishMeetingMinutesVersion(
        { client },
        { meetingId: MEETING_1, language: 'en', confirmed: false, role: 'owner', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // Recorder never calls reader Catch-Up
    expect(await loadMeetingCatchUpStatus({ client }, { meetingId: MEETING_1, role: 'owner', isRecorder: true, hasPublishedMinutes: true })).toEqual({ ok: false, reason: 'auth' });

    // AI-off: writeMeetingCatchUp, runMeetingTranslation, and translation.status skip RPCs cleanly
    expect(await writeMeetingCatchUp({ client }, { meetingId: MEETING_1, role: 'member', isRecorder: false, hasPublishedMinutes: true, aiEnabled: false })).toEqual({ ok: false, reason: 'catch-up-off' });
    expect(await runMeetingTranslation({ client }, { meetingId: MEETING_1, stage: 'published', role: 'member', isRecorder: false, aiEnabled: false })).toEqual({ ok: false, reason: 'translate-off' });
    const aiOffStatus = await loadMeetingTranslationStatus(
      { client },
      { meetingId: MEETING_1, stage: 'published', meetingLanguage: 'vi', role: 'member', isRecorder: false, aiEnabled: false },
    );
    expect(aiOffStatus).toEqual({
      ok: true,
      value: {
        meetingId: MEETING_1,
        stage: 'published',
        enabled: false,
        reason: 'off',
        from: 'vi',
        to: 'en',
        targets: ['en'],
        estimate: null,
      },
    });

    // Offline mode: zero RPCs
    expect(await setMeetingPlace({ client, isOffline: true }, { meetingId: MEETING_1, place: 'Room A', role: 'owner', isRecorder: true })).toEqual({ ok: false, reason: 'offline' });
    expect(await draftVoiceCues({ client, isOffline: true }, { meetingId: MEETING_1, role: 'owner', isRecorder: true, hasTranscript: true })).toEqual({ ok: false, reason: 'offline' });

    expect(spy).not.toHaveBeenCalled();
  });

  it('maps Slice 3x domain errors accurately and distinguishes 401 session revocation from 403 FORBIDDEN', async () => {
    const onKernelError = vi.fn();
    const cases: Array<[string, number, string, string]> = [
      ['PLACE_STALE', 409, 'place-stale', 'meetings.detail.place.error.stale'],
      ['MEETING_PLACE_TOO_LONG', 422, 'meeting-place-too-long', 'meetings.detail.place.error.tooLong'],
      ['CATCH_UP_BUSY', 429, 'catch-up-busy', 'meetings.detail.catchUp.error.busy'],
      ['CATCH_UP_REDACTED', 422, 'catch-up-redacted', 'meetings.detail.catchUp.error.redacted'],
      ['CATCH_UP_OFF', 422, 'catch-up-off', 'meetings.detail.catchUp.error.off'],
      ['TRANSLATE_OFF', 422, 'translate-off', 'meetings.detail.translation.error.off'],
      ['TRANSLATION_NOTHING', 422, 'translation-nothing', 'meetings.detail.translation.error.nothing'],
      ['TRANSLATION_NOT_FOUND', 404, 'translation-nothing', 'meetings.detail.translation.error.nothing'],
      ['TRANSLATION_LANGUAGE_OFF', 422, 'translation-language-off', 'meetings.detail.translation.error.languageOff'],
      ['TRANSLATE_RUNNING', 409, 'translate-running', 'meetings.detail.translation.error.running'],
      ['MINUTES_VERSION_STALE', 409, 'minutes-version-stale', 'meetings.detail.minutesVersion.modal.error.stale'],
      ['MINUTES_VERSION_TEXT_REJECTED', 422, 'minutes-version-text-rejected', 'meetings.detail.minutesVersion.modal.error.textRejected'],
      ['MINUTES_VERSION_TOO_LARGE', 422, 'minutes-version-too-large', 'meetings.detail.minutesVersion.modal.error.tooLarge'],
      ['MINUTES_VERSION_SEGMENTS_INVALID', 422, 'minutes-version-segments-invalid', 'meetings.detail.minutesVersion.modal.error.segmentsInvalid'],
      ['AI_BUDGET_EXHAUSTED', 422, 'ai-budget', 'meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED'],
      ['VY_NOT_ALLOWED', 403, 'vy-not-allowed', 'meetings.detail.vy.error.notAllowed'],
    ];

    for (const [code, status, expectedReason, expectedKey] of cases) {
      const client = {
        meetings: {
          setPlace: async () => {
            throw makeDomainError(code, status, status === 429 ? 45 : undefined);
          },
        },
      } as unknown as LudyClient;
      const outcome = await setMeetingPlace(
        { client, onKernelError },
        { meetingId: MEETING_1, place: 'Room A', role: 'owner', isRecorder: true },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toBe(expectedReason);
        expect(safeMeetingErrorKey(outcome.reason)).toBe(expectedKey);
      }
    }
    expect(onKernelError).not.toHaveBeenCalled();

    // 403 FORBIDDEN maps cleanly without invoking 401 session revocation
    const forbiddenClient = {
      meetings: {
        minutesVersion: {
          get: async () => {
            throw makeDomainError('FORBIDDEN', 403);
          },
        },
      },
    } as unknown as LudyClient;
    const forbidden = await loadMeetingMinutesVersions(
      { client: forbiddenClient, onKernelError },
      { meetingId: MEETING_1, role: 'member', hasPublishedMinutes: true },
    );
    expect(forbidden).toEqual({ ok: false, reason: 'auth', code: 'FORBIDDEN' });
    expect(onKernelError).not.toHaveBeenCalled();

    // 401 UNAUTHENTICATED escalates via onKernelError
    const unauthErr = makeDomainError('UNAUTHENTICATED', 401);
    const unauthClient = {
      meetings: {
        catchUp: {
          status: async () => {
            throw unauthErr;
          },
        },
      },
    } as unknown as LudyClient;
    const unauth = await loadMeetingCatchUpStatus(
      { client: unauthClient, onKernelError },
      { meetingId: MEETING_1, role: 'member', isRecorder: false, hasPublishedMinutes: true },
    );
    expect(unauth).toEqual({ ok: false, reason: 'auth' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
    expect(onKernelError).toHaveBeenCalledWith(unauthErr);
  });
});

describe('Slice 3x: Cache eviction, source hygiene & VI/EN i18n parity (#9775)', () => {
  it('evicts catch-up, translations, translation-status, and minutes-versions on not-found, redaction, and scope revocation without touching other tenants', async () => {
    const qc = new QueryClient();
    const kCatchUp = ['meetings', 'catch-up', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kTranslations = ['meetings', 'translations', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kTransStatus = ['meetings', 'translation-status', SERVER, ORG_A, USER_1, MEETING_1, 'published', 'en'] as const;
    const kVersions = ['meetings', 'minutes-versions', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kSiblingCatchUp = ['meetings', 'catch-up', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kSiblingVersions = ['meetings', 'minutes-versions', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kOtherOrg = ['meetings', 'catch-up', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const kOtherServer = ['meetings', 'minutes-versions', OTHER_SERVER, ORG_A, USER_1, MEETING_1] as const;

    const seed = () => {
      for (const key of [
        kCatchUp,
        kTranslations,
        kTransStatus,
        kVersions,
        kSiblingCatchUp,
        kSiblingVersions,
        kOtherOrg,
        kOtherServer,
      ]) {
        qc.setQueryData(key, { seeded: true });
      }
    };

    seed();
    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kCatchUp)).toBeUndefined();
    expect(qc.getQueryData(kTranslations)).toBeUndefined();
    expect(qc.getQueryData(kTransStatus)).toBeUndefined();
    expect(qc.getQueryData(kVersions)).toBeUndefined();
    // Sibling meeting in same org and other tenants remain intact on single-meeting not-found
    expect(qc.getQueryData(kSiblingCatchUp)).toBeDefined();
    expect(qc.getQueryData(kSiblingVersions)).toBeDefined();
    expect(qc.getQueryData(kOtherOrg)).toBeDefined();
    expect(qc.getQueryData(kOtherServer)).toBeDefined();

    seed();
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(kCatchUp)).toBeUndefined();
    expect(qc.getQueryData(kTranslations)).toBeUndefined();
    expect(qc.getQueryData(kTransStatus)).toBeUndefined();
    expect(qc.getQueryData(kVersions)).toBeUndefined();
    expect(qc.getQueryData(kSiblingCatchUp)).toBeDefined();
    expect(qc.getQueryData(kOtherOrg)).toBeDefined();
    expect(qc.getQueryData(kOtherServer)).toBeDefined();

    seed();
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: kCatchUp,
    });
    expect(qc.getQueryData(kCatchUp)).toBeDefined();
    expect(qc.getQueryData(kTranslations)).toBeUndefined();
    expect(qc.getQueryData(kTransStatus)).toBeUndefined();
    expect(qc.getQueryData(kVersions)).toBeUndefined();
    expect(qc.getQueryData(kSiblingCatchUp)).toBeUndefined();
    expect(qc.getQueryData(kSiblingVersions)).toBeUndefined();
    expect(qc.getQueryData(kOtherOrg)).toBeDefined();
    expect(qc.getQueryData(kOtherServer)).toBeDefined();
  });

  it('enforces source hygiene (zero em dashes, zero kernel-contract mentions in src/**, independent seq refs, Vy-only rule) and VI/EN i18n parity', () => {
    const catchUpSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/CatchUpCard.tsx'), 'utf8');
    const translationSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MinutesTranslationCard.tsx'),
      'utf8',
    );
    const modalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MinutesVersionPublishModal.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    const modelSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/model.ts'), 'utf8');
    const actionsSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/actions.ts'), 'utf8');

    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    const forbiddenTranslationCmd = /['"`]meetings\.translat(?:e|ion)\./;
    for (const src of [catchUpSrc, translationSrc, modalSrc, detailSrc, modelSrc, actionsSrc]) {
      expect(src).not.toContain(forbiddenContractRef);
      expect(src).not.toMatch(forbiddenTranslationCmd);
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }

    // Independent action sequence refs & sensitive-read focus guards
    expect(detailSrc).toContain('placeSeqRef');
    expect(detailSrc).toContain('voiceCueSeqRef');
    expect(catchUpSrc).toContain('catchUpSeqRef');
    expect(catchUpSrc).toContain('staleTime: Infinity');
    expect(catchUpSrc).toContain('refetchOnWindowFocus: false');
    expect(translationSrc).toContain('translateSeqRef');
    expect(translationSrc).toContain('unpublishSeqRef');
    expect(modalSrc).toContain('sourceLoadSeqRef');
    expect(modalSrc).toContain('publishSeqRef');

    // VI/EN i18n parity for Slice 3x keys (and zero em/en dashes)
    const slice3xKeys = Object.keys(MESSAGES.vi).filter(
      (k) =>
        k.startsWith('meetings.detail.place.') ||
        k.startsWith('meetings.detail.voiceCues.') ||
        k.startsWith('meetings.detail.catchUp.') ||
        k.startsWith('meetings.detail.minutesVersion.') ||
        k.startsWith('meetings.detail.translation.'),
    );
    expect(slice3xKeys.length).toBeGreaterThan(80);
    for (const key of slice3xKeys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viVal.trim().length, `vi.${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en.${key}`).toBeGreaterThan(0);
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
