// SPDX-License-Identifier: AGPL-3.0-only
// The facts the Meetings screens read from a platform recording (C1, #3173): what blocks an import, how often to look again, the words of a failure, what is claimed and when the dialog may submit.
import { describe, expect, it } from 'vitest';
import { IMPORT_CONSENT_NOTICE_VERSION, MEETING_PLATFORM_ERROR_CODES, MEETING_PLATFORM_IMPORT_MAX_BYTES, MEETING_PLATFORM_VIDEO_MAX_BYTES, TRANSCRIPT_SEGMENTS_MAX, type MeetingPlatformRecordingView } from '@ludy/kernel-contract';
import { IMPORT_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  IMPORT_MAX_SECONDS,
  POLL_BUSY_MS,
  POLL_IDLE_MS,
  canRetry,
  canSubmitImport,
  errorKey,
  filterPlatformRecordings,
  importBlock,
  isBenignClaimRefusal,
  isInFlight,
  isTranscriptImport,
  lengthParts,
  matchedSuggestion,
  pairTaken,
  platformTranscript,
  pollMs,
  recordingBucket,
  recordingBucketCounts,
  recordingProviders,
  rowsToClaim,
} from '../src/lib/meeting-platform.ts';

const row = (over: Partial<MeetingPlatformRecordingView> = {}): MeetingPlatformRecordingView => ({
  id: 'r1',
  connectionId: 'c1',
  provider: 'sandbox',
  title: 'Họp khách A',
  startedAt: '2026-11-14T02:00:00.000Z',
  lengthSeconds: 1800,
  sizeBytes: 4096,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: false,
  videoImportMaxBytes: null,
  picked: false,
  status: 'suggested',
  meetingId: null,
  errorCode: null,
  matchedMeeting: null,
  ...over,
});

describe('importBlock', () => {
  it('lets an audio recording within 90 minutes and 300 MB through, and blocks the rest in words', () => {
    expect(importBlock(row())).toBeNull();
    expect(importBlock(row({ lengthSeconds: IMPORT_MAX_SECONDS, sizeBytes: MEETING_PLATFORM_IMPORT_MAX_BYTES }))).toBeNull();
    expect(importBlock(row({ lengthSeconds: null, sizeBytes: null }))).toBeNull();
    expect(importBlock(row({ hasAudio: false, hasVideo: true }))).toBe('video_only');
    // Where the deployment can take the audio out of a video file (C2a), a video-only recording is importable, under the video's own size cap; with nothing at all it still is not.
    expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES }))).toBeNull();
    expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES, sizeBytes: MEETING_PLATFORM_IMPORT_MAX_BYTES + 1 }))).toBeNull();
    expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES, sizeBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES + 1 }))).toBe('too_large');
    // A deployment whose media sandbox takes less than the product cap lowers it: 1 GiB here.
    expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: 1024 ** 3, sizeBytes: 1024 ** 3 + 1 }))).toBe('too_large');
    expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: 1024 ** 3, sizeBytes: 1024 ** 3 }))).toBeNull();
    expect(importBlock(row({ hasAudio: false, hasVideo: false, videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES }))).toBe('video_only');
    expect(importBlock(row({ hasAudio: true, hasVideo: true, videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES, sizeBytes: MEETING_PLATFORM_IMPORT_MAX_BYTES + 1 }))).toBe('too_large');
    expect(importBlock(row({ lengthSeconds: IMPORT_MAX_SECONDS + 1 }))).toBe('too_long');
    expect(importBlock(row({ sizeBytes: MEETING_PLATFORM_IMPORT_MAX_BYTES + 1 }))).toBe('too_large');
  });

  it('is 90 minutes', () => expect(IMPORT_MAX_SECONDS).toBe(5400));

  it('imports a recording that has only the platform\'s transcript when its provider has a transcript path (C2, #3174), with no length or size limit of Ludy\'s own', () => {
    const only = { hasAudio: false, hasVideo: false, hasTranscript: true } as const;
    for (const provider of ['sandbox', 'google_meet', 'microsoft_teams', 'zoom'] as const) {
      expect(isTranscriptImport(row({ ...only, provider }))).toBe(true);
      expect(importBlock(row({ ...only, provider, lengthSeconds: IMPORT_MAX_SECONDS * 4, sizeBytes: MEETING_PLATFORM_IMPORT_MAX_BYTES * 2 }))).toBeNull();
    }
    // A provider with no transcript path (none today: Zoom has one since #3175) is shown as such, not as "video only".
    expect(isTranscriptImport(row({ ...only, provider: 'another_platform' as never }))).toBe(false);
    expect(importBlock(row({ ...only, provider: 'another_platform' as never }))).toBe('transcript_only');
    // Any audio or video file wins over the transcript, and a row with no transcript is not one.
    expect(isTranscriptImport(row({ ...only, hasAudio: true }))).toBe(false);
    expect(isTranscriptImport(row({ ...only, hasVideo: true }))).toBe(false);
    expect(importBlock(row({ ...only, hasVideo: true }))).toBe('video_only');
    expect(isTranscriptImport(row({ hasAudio: false, hasVideo: false, hasTranscript: false }))).toBe(false);
    expect(importBlock(row({ hasAudio: false, hasVideo: false, hasTranscript: false }))).toBe('video_only');
  });

  it('rejects non-positive and non-finite videoImportMaxBytes, and fails closed on non-finite lengthSeconds or sizeBytes', () => {
    for (const badCap of [0, -1, -1024, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1024' as never]) {
      expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: badCap, sizeBytes: 1024 }))).toBe('video_only');
    }
    // Deployment cap above product cap still clamps to MEETING_PLATFORM_VIDEO_MAX_BYTES.
    expect(
      importBlock(
        row({
          hasAudio: false,
          hasVideo: true,
          videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES * 2,
          sizeBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES + 1,
        }),
      ),
    ).toBe('too_large');
    // Non-finite or non-numeric lengthSeconds cannot bypass too_long.
    for (const badLen of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '9999' as never]) {
      expect(importBlock(row({ lengthSeconds: badLen }))).toBe('too_long');
    }
    expect(importBlock(row({ lengthSeconds: 0 }))).toBeNull();
    // Non-finite or non-numeric sizeBytes cannot bypass too_large for either audio or video-only rows.
    for (const badSize of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '9999' as never]) {
      expect(importBlock(row({ sizeBytes: badSize }))).toBe('too_large');
      expect(importBlock(row({ hasAudio: false, hasVideo: true, videoImportMaxBytes: 1024 ** 3, sizeBytes: badSize }))).toBe('too_large');
    }
    expect(importBlock(row({ sizeBytes: 0 }))).toBeNull();
    expect(importBlock(null as never)).toBe('video_only');
  });
});

describe('polling', () => {
  it('reads every 5 seconds while a row is importing, staged or claimed, and every minute otherwise', () => {
    expect(pollMs(undefined)).toBe(POLL_IDLE_MS);
    expect(pollMs(null as never)).toBe(POLL_IDLE_MS);
    expect(pollMs([])).toBe(POLL_IDLE_MS);
    expect(pollMs([null as never, row({ status: 'suggested' })])).toBe(POLL_IDLE_MS);
    for (const status of ['suggested', 'imported', 'failed', 'dismissed'] as const) expect(pollMs([row({ status })])).toBe(POLL_IDLE_MS);
    for (const status of ['importing', 'staged', 'claimed'] as const) {
      expect(isInFlight(status)).toBe(true);
      expect(pollMs([row({ status: 'imported' }), row({ id: 'r2', status })])).toBe(POLL_BUSY_MS);
    }
    expect(POLL_BUSY_MS).toBe(5_000);
    expect(POLL_IDLE_MS).toBe(60_000);
  });
});

describe('errorKey and canRetry', () => {
  it('knows every code of the server and falls back for a code it does not know', () => {
    for (const code of MEETING_PLATFORM_ERROR_CODES) expect(errorKey(code)).toBe(code);
    expect(errorKey('something_new')).toBe('unknown');
    expect(errorKey(null)).toBe('unknown');
  });

  it('offers a retry unless the same failure would come back', () => {
    expect(canRetry(row({ errorCode: 'download_failed' }))).toBe(true);
    expect(canRetry(row({ errorCode: 'not_claimed' }))).toBe(true);
    expect(canRetry(row({ errorCode: 'connection_expired' }))).toBe(true);
    for (const code of ['recording_gone', 'no_audio', 'no_transcript', 'too_large', 'too_long']) expect(canRetry(row({ errorCode: code }))).toBe(false);
    // A tenant administrator can fix these, so trying again can work.
    for (const code of ['transcripts_disabled', 'speakers_disabled']) expect(canRetry(row({ errorCode: code, hasAudio: false, hasTranscript: true }))).toBe(true);
    expect(canRetry(row({ errorCode: 'download_failed', hasAudio: false }))).toBe(false);
  });
});

describe('rowsToClaim', () => {
  it('picks the staged rows linked to a meeting that this page has not tried, and nothing else', () => {
    const rows = [
      row({ id: 'a', status: 'staged', meetingId: 'm1' }),
      row({ id: 'b', status: 'staged', meetingId: 'm2' }),
      row({ id: 'c', status: 'staged', meetingId: null }),
      row({ id: 'd', status: 'importing', meetingId: 'm4' }),
      row({ id: 'e', status: 'claimed', meetingId: 'm5' }),
      row({ id: 'f', status: 'imported', meetingId: 'm6' }),
    ];
    expect(rowsToClaim(rows, new Set())).toEqual([
      { id: 'a', meetingId: 'm1', transcript: false },
      { id: 'b', meetingId: 'm2', transcript: false },
    ]);
    expect(rowsToClaim(rows, new Set(['a']))).toEqual([{ id: 'b', meetingId: 'm2', transcript: false }]);
    // A transcript-only row is claimed through its own route (C2, #3174).
    expect(rowsToClaim([row({ id: 't', status: 'staged', meetingId: 'm7', hasAudio: false, hasTranscript: true })], new Set())).toEqual([{ id: 't', meetingId: 'm7', transcript: true }]);
    expect(rowsToClaim(undefined, new Set())).toEqual([]);
    expect(rowsToClaim(null as never, new Set())).toEqual([]);
  });

  it('deduplicates repeated staged row ids and ignores blank meetingId or id values', () => {
    const rows = [
      row({ id: 'dup', status: 'staged', meetingId: 'm1' }),
      row({ id: 'dup', status: 'staged', meetingId: 'm1-second' }),
      row({ id: 'blank-meeting', status: 'staged', meetingId: '   \t\n ' }),
      row({ id: 'empty-meeting', status: 'staged', meetingId: '' }),
      row({ id: '   ', status: 'staged', meetingId: 'm2' }),
      row({ id: 'ok', status: 'staged', meetingId: 'm3' }),
    ];
    expect(rowsToClaim(rows, new Set())).toEqual([
      { id: 'dup', meetingId: 'm1', transcript: false },
      { id: 'ok', meetingId: 'm3', transcript: false },
    ]);
  });
});

describe('canSubmitImport and lengthParts', () => {
  it('allows 1-click import under standard policy and requires written consent + tick under strict policy (#9908)', () => {
    const ok = { consentMethod: 'platform_notice' as const, consentTicked: true, title: 'Họp', policy: 'standard' as const, pending: false };
    expect(canSubmitImport(ok)).toBe(true);
    expect(canSubmitImport({ ...ok, consentMethod: 'in_writing' })).toBe(true);
    expect(canSubmitImport({ ...ok, consentMethod: 'in_invite' })).toBe(true);
    // Standard policy hides the consent box and submits platform_notice in 1 click.
    expect(canSubmitImport({ ...ok, consentMethod: '', consentTicked: false })).toBe(true);
    expect(canSubmitImport({ ...ok, title: '   ' })).toBe(false);
    expect(canSubmitImport({ ...ok, pending: true })).toBe(false);
    // Strict policy requires an explicit written consent method and checkbox confirmation.
    expect(canSubmitImport({ ...ok, policy: 'strict' })).toBe(false);
    expect(canSubmitImport({ ...ok, policy: 'strict', consentMethod: '' })).toBe(false);
    expect(canSubmitImport({ ...ok, policy: 'strict', consentMethod: 'in_writing', consentTicked: false })).toBe(false);
    expect(canSubmitImport({ ...ok, policy: 'strict', consentMethod: 'in_writing' })).toBe(true);
    expect(canSubmitImport({ ...ok, policy: 'strict', consentMethod: 'in_invite' })).toBe(true);
    expect(canSubmitImport({ ...ok, policy: 'strict', consentMethod: 'in_invite', pending: true })).toBe(false);
  });

  it('fails closed on unknown policies, invisible-only titles, non-string titles, and non-boolean flags', () => {
    const base = { consentMethod: 'in_writing' as const, consentTicked: true, title: 'Họp', policy: 'standard' as const, pending: false };
    for (const badPolicy of [undefined, null, '', 'lenient', 'STANDARD', 'strict ', 123, {}]) {
      expect(canSubmitImport({ ...base, policy: badPolicy as never })).toBe(false);
    }
    for (const badTitle of ['', '   ', '\u200B', '\uFEFF', '\u202E', '\u00AD\u200B\uFEFF\u202E \t\n', '\u2800\u3164', null, undefined, 123, {}]) {
      expect(canSubmitImport({ ...base, title: badTitle as never })).toBe(false);
    }
    expect(canSubmitImport({ ...base, title: '  \u200BHọp khách\uFEFF  ' })).toBe(true);
    for (const badPending of [undefined, null, 0, '', 'false']) {
      expect(canSubmitImport({ ...base, pending: badPending as never })).toBe(false);
    }
    for (const badTicked of [false, undefined, null, 1, 'true']) {
      expect(canSubmitImport({ ...base, policy: 'strict', consentTicked: badTicked as never })).toBe(false);
    }
    for (const badMethod of ['', 'platform_notice', 'told_at_start', 'in_call_chat', 'unknown', null, undefined]) {
      expect(canSubmitImport({ ...base, policy: 'strict', consentMethod: badMethod as never })).toBe(false);
    }
    expect(canSubmitImport(null as never)).toBe(false);
    expect(canSubmitImport([] as never)).toBe(false);
    const inherited = Object.create(base) as typeof base;
    expect(canSubmitImport(inherited)).toBe(false);
  });

  it('splits seconds into hours and minutes and guards non-finite or non-positive values', () => {
    expect(lengthParts(30)).toEqual({ hours: 0, minutes: 1 });
    expect(lengthParts(10)).toEqual({ hours: 0, minutes: 0 });
    expect(lengthParts(3900)).toEqual({ hours: 1, minutes: 5 });
    for (const bad of [0, -0, -5, -3600, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '60' as never, null as never]) {
      const res = lengthParts(bad);
      expect(res).toEqual({ hours: 0, minutes: 0 });
      expect(Object.is(res.hours, -0)).toBe(false);
      expect(Object.is(res.minutes, -0)).toBe(false);
    }
  });
});

describe('the words', () => {
  const flat = (tree: Record<string, unknown>, prefix = ''): string[] =>
    Object.entries(tree).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? flat(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]));
  const text = (tree: Record<string, unknown>): string[] => Object.values(tree).flatMap((v) => (typeof v === 'object' && v !== null ? text(v as Record<string, unknown>) : [String(v)]));

  it('has the same keys in Vietnamese and English, and a sentence for every error code', () => {
    expect(flat(viMessages.meetings.platform).sort()).toEqual(flat(en.meetings.platform).sort());
    for (const code of MEETING_PLATFORM_ERROR_CODES) {
      expect(viMessages.meetings.platform.errors[code].length).toBeGreaterThan(10);
      expect(en.meetings.platform.errors[code].length).toBeGreaterThan(10);
    }
    expect(viMessages.meetings.platform.errors.unknown.length).toBeGreaterThan(10);
  });

  it('uses no em dash and keeps the Vietnamese consent line the product owner wrote', () => {
    for (const s of [...text(viMessages.meetings.platform), ...text(en.meetings.platform)]) expect(s).not.toContain('—');
    expect(viMessages.meetings.platform.dialog.consent).toBe('Nền tảng đã hiện thông báo ghi hình của chính họ cho mọi người trong cuộc họp, và tôi xác nhận điều đó.');
    expect(viMessages.meetings.platform.errors.not_claimed).toBe('Bản ghi tải xong nhưng chưa được nhận trong 55 phút, hãy nhập lại.');
    expect(viMessages.meetings.platform.recordings.videoOnly).toBe('Chỉ có bản hình, chưa nhập được');
  });

  it('shows the notice version the server accepts', () => {
    expect(IMPORT_NOTICE.version).toBe(IMPORT_CONSENT_NOTICE_VERSION);
  });
});

describe('isBenignClaimRefusal', () => {
  it('treats a row that moved on (another tab claimed it, no longer staged, not theirs) as no error, and anything else as one', () => {
    expect(isBenignClaimRefusal({ code: 'MEETING_PLATFORM_STATE', status: 409 })).toBe(true);
    expect(isBenignClaimRefusal({ code: 'MEETING_PLATFORM_NOT_FOUND', status: 404 })).toBe(true);
    // Nested oRPC/kernel error shapes (`data.code`, `cause.code`, `cause.data.code`).
    expect(isBenignClaimRefusal({ code: 'CONFLICT', data: { code: 'MEETING_PLATFORM_STATE' } })).toBe(true);
    expect(isBenignClaimRefusal({ data: { code: 'MEETING_PLATFORM_NOT_FOUND' } })).toBe(true);
    expect(isBenignClaimRefusal(new Error('conflict', { cause: { code: 'MEETING_PLATFORM_STATE' } }))).toBe(true);
    expect(isBenignClaimRefusal(new Error('wrapped', { cause: { data: { code: 'MEETING_PLATFORM_NOT_FOUND' } } }))).toBe(true);
    expect(isBenignClaimRefusal({ data: { code: 'IMPORT_ONLY' }, cause: { code: 'MEDIA_PROBE_UNAVAILABLE' } })).toBe(false);
    for (const error of [{ code: 'MEDIA_PROBE_UNAVAILABLE', status: 503 }, { code: 'IMPORT_ONLY', status: 403 }, new TypeError('Failed to fetch'), new Error('x'), null, undefined, 'x']) expect(isBenignClaimRefusal(error)).toBe(false);
  });

  it('never throws on hostile getters or circular causes', () => {
    const hostileAll = {};
    Object.defineProperty(hostileAll, 'code', { get: () => { throw new Error('boom code'); } });
    Object.defineProperty(hostileAll, 'data', { get: () => { throw new Error('boom data'); } });
    Object.defineProperty(hostileAll, 'cause', { get: () => { throw new Error('boom cause'); } });
    expect(isBenignClaimRefusal(hostileAll)).toBe(false);

    const hostileTopCodeWithValidData = { data: { code: 'MEETING_PLATFORM_STATE' } };
    Object.defineProperty(hostileTopCodeWithValidData, 'code', { get: () => { throw new Error('boom top code'); } });
    expect(isBenignClaimRefusal(hostileTopCodeWithValidData)).toBe(true);

    const circular: Record<string, unknown> = { code: 'OTHER' };
    circular.cause = circular;
    expect(isBenignClaimRefusal(circular)).toBe(false);
  });
});

describe('platformTranscript', () => {
  it('names the platform whose lines they are and says when the count is the draft\'s limit (#3922); null for Ludy\'s own', () => {
    const lines = (n: number, source: 'ludy' | 'google_meet' | 'microsoft_teams' | 'zoom' | 'file') => Array.from({ length: n }, () => ({ source }));
    expect(platformTranscript([])).toBeNull();
    expect(platformTranscript(lines(3, 'ludy'))).toBeNull();
    expect(platformTranscript(lines(5000, 'ludy'))).toBeNull();
    expect(platformTranscript(lines(3, 'google_meet'))).toEqual({ platform: 'google_meet', cut: false });
    expect(platformTranscript(lines(4999, 'microsoft_teams'))).toEqual({ platform: 'microsoft_teams', cut: false });
    expect(platformTranscript(lines(2, 'zoom'))).toEqual({ platform: 'zoom', cut: false });
    expect(platformTranscript(lines(2, 'file'))).toEqual({ platform: 'file', cut: false });
    expect(platformTranscript(lines(TRANSCRIPT_SEGMENTS_MAX, 'google_meet'))).toEqual({ platform: 'google_meet', cut: true });
  });

  it('rejects empty, unknown, or malformed transcript sources', () => {
    expect(platformTranscript(null as never)).toBeNull();
    expect(platformTranscript([{ source: '' as never }, { source: '   ' as never }, { source: 'unknown_bot' as never }, { source: 'sandbox' as never }])).toBeNull();
    expect(platformTranscript([null as never, { source: undefined as never }])).toBeNull();
    expect(platformTranscript([{ source: 'unknown' as never }, { source: 'google_meet' }])).toEqual({ platform: 'google_meet', cut: false });
  });
});

describe('matchedSuggestion', () => {
  it('returns the matched meeting only for a suggested recording with a non-blank meetingId', () => {
    const match = { meetingId: 'm-existing' };
    expect(matchedSuggestion(row({ matchedMeeting: match }))).toEqual(match);
    expect(matchedSuggestion(row({ matchedMeeting: null }))).toBeNull();
    expect(matchedSuggestion(row({ matchedMeeting: { meetingId: '   ' } }))).toBeNull();
    expect(matchedSuggestion(row({ status: 'imported', meetingId: 'm1', matchedMeeting: match }))).toBeNull();
    expect(matchedSuggestion(row({ status: 'failed', meetingId: 'm1', matchedMeeting: match }))).toBeNull();
  });
});

describe('pairTaken, recordingBucketCounts, recordingProviders, and filterPlatformRecordings', () => {
  it('matches equivalent ISO timestamps and NFD/NFC Vietnamese titles while keeping connectionId and provider isolated', () => {
    const titleNfc = 'Đánh giá quý 4'.normalize('NFC');
    const titleNfd = 'Đánh giá quý 4'.normalize('NFD');
    const videoActive = row({
      id: 'v1',
      connectionId: 'conn-1',
      provider: 'microsoft_teams',
      title: titleNfc,
      startedAt: '2026-11-14T02:00:00Z',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES,
      status: 'importing',
      meetingId: 'm1',
    });
    const transcriptZMs = row({
      id: 't1',
      connectionId: 'conn-1',
      provider: 'microsoft_teams',
      title: titleNfd,
      startedAt: '2026-11-14T02:00:00.000Z',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    const transcriptOffset = row({
      id: 't2',
      connectionId: 'conn-1',
      provider: 'microsoft_teams',
      title: titleNfd,
      startedAt: '2026-11-14T09:00:00+07:00',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    const transcriptUtcOffset = row({
      id: 't3',
      connectionId: 'conn-1',
      provider: 'microsoft_teams',
      title: titleNfc,
      startedAt: ' 2026-11-14T02:00:00+00:00 ',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    const otherConnection = row({
      id: 't-other-conn',
      connectionId: 'conn-2',
      provider: 'microsoft_teams',
      title: titleNfc,
      startedAt: '2026-11-14T02:00:00Z',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    const otherProvider = row({
      id: 't-other-prov',
      connectionId: 'conn-1',
      provider: 'zoom',
      title: titleNfc,
      startedAt: '2026-11-14T02:00:00Z',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });

    const rows = [videoActive, transcriptZMs, transcriptOffset, transcriptUtcOffset, otherConnection, otherProvider];
    expect(pairTaken(rows, transcriptZMs)).toBe(true);
    expect(pairTaken(rows, transcriptOffset)).toBe(true);
    expect(pairTaken(rows, transcriptUtcOffset)).toBe(true);
    expect(pairTaken(rows, otherConnection)).toBe(false);
    expect(pairTaken(rows, otherProvider)).toBe(false);

    expect(recordingBucketCounts(rows)).toEqual({
      ready: 2,
      in_progress: 1,
      imported: 0,
      failed: 0,
      blocked: 3,
    });
    expect(filterPlatformRecordings(rows, { bucket: 'blocked', provider: 'all', query: '' }).map((r) => r.id)).toEqual(['t1', 't2', 't3']);
    expect(filterPlatformRecordings(rows, { bucket: 'ready', provider: 'all', query: '' }).map((r) => r.id)).toEqual(['t-other-conn', 't-other-prov']);

    // Reverse direction: active transcript blocks suggested video.
    const activeTranscript = row({ ...transcriptOffset, status: 'imported', meetingId: 'm2' });
    const suggestedVideo = row({ ...videoActive, id: 'v2', status: 'suggested', meetingId: null });
    expect(pairTaken([activeTranscript, suggestedVideo], suggestedVideo)).toBe(true);
    expect(recordingBucket(suggestedVideo, [activeTranscript, suggestedVideo])).toBe('blocked');
  });

  it('falls back to trimmed string for non-ISO or invalid calendar dates without rollover', () => {
    const feb30Video = row({
      id: 'v-feb30',
      provider: 'microsoft_teams',
      startedAt: '2026-02-30T00:00:00Z',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      status: 'imported',
    });
    const mar02Transcript = row({
      id: 't-mar02',
      provider: 'microsoft_teams',
      startedAt: '2026-03-02T00:00:00Z',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    expect(pairTaken([feb30Video, mar02Transcript], mar02Transcript)).toBe(false);

    const customVideo = row({
      id: 'v-custom',
      provider: 'microsoft_teams',
      startedAt: '  custom-slot-1  ',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      status: 'staged',
    });
    const customTranscript = row({
      id: 't-custom',
      provider: 'microsoft_teams',
      startedAt: 'custom-slot-1',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    expect(pairTaken([customVideo, customTranscript], customTranscript)).toBe(true);
  });

  it('handles large paired lists in O(N), splits whitespace queries on /\\s+/, and guards malformed inputs', () => {
    const large: MeetingPlatformRecordingView[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const startedAt = `2026-11-14T02:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`;
      large.push(
        row({
          id: `v-${i}`,
          provider: 'microsoft_teams',
          title: `Họp dự án ${i}`,
          startedAt,
          hasAudio: false,
          hasVideo: true,
          hasTranscript: false,
          videoImportMaxBytes: MEETING_PLATFORM_VIDEO_MAX_BYTES,
          status: 'imported',
          meetingId: `m-${i}`,
        }),
        row({
          id: `t-${i}`,
          provider: 'microsoft_teams',
          title: `Họp dự án ${i}`.normalize('NFD'),
          startedAt: startedAt.replace('Z', '.000Z'),
          hasAudio: false,
          hasVideo: false,
          hasTranscript: true,
          status: 'suggested',
        }),
      );
    }
    expect(recordingBucketCounts(large)).toEqual({
      ready: 0,
      in_progress: 0,
      imported: 1000,
      failed: 0,
      blocked: 1000,
    });
    expect(filterPlatformRecordings(large, { bucket: 'blocked', provider: 'microsoft_teams', query: '  hop\t\ndu   an\t999  ' }).map((r) => r.id)).toEqual(['t-999']);
    expect(filterPlatformRecordings([row({ id: 'dismissed', status: 'dismissed' })], { bucket: null as never, provider: 'all', query: '' })).toEqual([]);
    expect(filterPlatformRecordings([row({ id: 'ok', provider: 'zoom' })], { bucket: 'all', provider: 'unknown_provider' as never, query: '' })).toEqual([]);
    expect(filterPlatformRecordings(null as never, { bucket: 'all', provider: 'all', query: '' })).toEqual([]);
    expect(filterPlatformRecordings([], { bucket: 'all', provider: 'all', query: '\t\n ' })).toEqual([]);
    expect(recordingBucketCounts(null as never)).toEqual({ ready: 0, in_progress: 0, imported: 0, failed: 0, blocked: 0 });
    expect(recordingProviders(null as never)).toEqual([]);
    expect(
      recordingProviders([
        row({ id: 'p1', provider: 'zoom' }),
        row({ id: 'p2', provider: 'unknown_provider' as never }),
        row({ id: 'p3', provider: 'google_meet' }),
        row({ id: 'p4', provider: 'zoom' }),
      ]),
    ).toEqual(['zoom', 'google_meet']);
  });
});
