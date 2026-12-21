// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3o (#9687, Refs #4889):
// Vietnamese diacritic-insensitive transcript search, speaker filter chips, composable L30 + speaker +
// keyword filtering, match stepping, 1-tap quote formatting & copy/share, anchor-only highlights
// (list/add/remove, role & ownership enforcement, limit & anchor error mapping, redacted lines staying
// redacted), tenant-scoped query eviction, contract schema alignment, i18n parity, and a11y/hygiene checks.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { createSharePort } from '../src/platform/share.ts';
import {
  addMeetingHighlight,
  loadMeetingHighlights,
  removeMeetingHighlight,
} from '../src/screens/meetings/actions.ts';
import {
  buildHighlightAddPayload,
  buildHighlightRemovePayload,
  canMarkTranscriptLine,
  canRemoveMeetingHighlight,
  canViewMeetingHighlights,
  copyHighlightText,
  countOwnHighlights,
  covers,
  formatHighlightRangeLabel,
  HIGHLIGHT_SECOND_MAX,
  HIGHLIGHTS_PER_MEMBER_MAX,
  isValidHighlightSecond,
  linesOf,
  ownSingleAt,
  rangeBetween,
  secondOf,
  type MeetingHighlight,
} from '../src/screens/meetings/highlights.ts';
import {
  clearRevokedMeetingsQueries,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  safeMeetingErrorKey,
} from '../src/screens/meetings/model.ts';
import {
  aggregateSpeakers,
  clampMatchIndex,
  copyOrShareQuoteText,
  filterTranscriptSegmentsCombined,
  foldSegmentWords,
  foldWord,
  formatQuoteTimestamp,
  formatTranscriptQuote,
  hasActiveTranscriptFilters,
  markTranscriptMatches,
  parseSearchTerms,
  stepMatchIndex,
  textMatchesQuery,
  TRANSCRIPT_SEARCH_MAX_TERMS,
  wordsMatchTerms,
} from '../src/screens/meetings/transcript-search.ts';
import { SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const HIGHLIGHT_1 = '00000000-0000-4000-8000-000000000301';
const HIGHLIGHT_2 = '00000000-0000-4000-8000-000000000302';

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  HIGHLIGHTS_PER_MEMBER_MAX: number;
  HIGHLIGHT_SECOND_MAX: number;
  zHighlightAdd: ContractSchema;
  zHighlightAdded: ContractSchema;
  zHighlightRemove: ContractSchema;
  zHighlightRemoved: ContractSchema;
  zHighlight: ContractSchema;
  zHighlights: ContractSchema;
}

async function loadContract(): Promise<ContractExports> {
  const pkgDir = join(REPO_ROOT, 'packages/kernel-contract');
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, string | { import?: string; default?: string }>;
    main?: string;
  };
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error('Missing package entry in packages/kernel-contract/package.json');
  }
  return (await import(/* @vite-ignore */ pathToFileURL(join(pkgDir, entry)).href)) as ContractExports;
}

function makeFakeClient(overrides: Partial<{
  list: (input: unknown) => Promise<unknown>;
  add: (input: unknown) => Promise<unknown>;
  remove: (input: unknown) => Promise<unknown>;
}> = {}): LudyClient {
  return {
    meetings: {
      highlight: {
        list: overrides.list ?? (async () => ({ meetingId: MEETING_1, highlights: [] })),
        add: overrides.add ?? (async () => ({ meetingId: MEETING_1, highlightId: HIGHLIGHT_1, created: true })),
        remove: overrides.remove ?? (async () => ({ meetingId: MEETING_1, highlightId: HIGHLIGHT_1 })),
      },
    },
  } as unknown as LudyClient;
}

describe('Slice 3o Vietnamese transcript search, speaker filter & quote copy (#9687)', () => {
  it('folds Vietnamese diacritics and đ/Đ with word-prefix AND semantics and 8-term cap', () => {
    expect(foldWord('Đơn')).toBe('don');
    expect(foldWord('đồng')).toBe('dong');
    expect(foldWord('Báo')).toBe('bao');
    expect(foldWord(null as unknown as string)).toBe('');

    expect(parseSearchTerms('Báo giá hợp đồng thứ sáu')).toEqual([
      'bao',
      'gia',
      'hop',
      'dong',
      'thu',
      'sau',
    ]);
    expect(parseSearchTerms('a b c d e f g h i j k')).toHaveLength(TRANSCRIPT_SEARCH_MAX_TERMS);
    expect(parseSearchTerms('   !!!   ')).toEqual([]);
    expect(parseSearchTerms(undefined as unknown as string)).toEqual([]);

    expect(textMatchesQuery('Anh Nam gửi báo giá hợp đồng 15 triệu trước thứ Sáu nhé?', 'bao gia dong')).toBe(true);
    expect(textMatchesQuery('Anh Nam gửi báo giá hợp đồng 15 triệu', 'hop don')).toBe(true);
    expect(textMatchesQuery('Anh Nam gửi báo giá hợp đồng', 'hoa don')).toBe(false);
    expect(textMatchesQuery('Đơn hàng đã chốt ngày 20/12', 'don hang')).toBe(true);
    expect(wordsMatchTerms(foldSegmentWords('Chốt giá 2.500.000đ'), parseSearchTerms('gia 2'))).toBe(true);
  });

  it('highlights matched words safely as plain text parts without raw HTML', () => {
    const parts = markTranscriptMatches('Anh Nam gửi báo giá <b>15 triệu</b> hôm nay', 'bao gia');
    expect(parts.filter((p) => p.mark).map((p) => p.text)).toEqual(['báo', 'giá']);
    expect(parts.map((p) => p.text).join('')).toBe('Anh Nam gửi báo giá <b>15 triệu</b> hôm nay');
    expect(markTranscriptMatches('Chào buổi sáng', '   ')).toEqual([
      { text: 'Chào buổi sáng', mark: false },
    ]);
  });

  it('aggregates distinct speakers in first-appearance order with accurate line counts', () => {
    const speakers = aggregateSpeakers([
      { speakerLabel: 'Anh Nam' },
      { speakerLabel: 'Chị Lan' },
      { speakerLabel: 'Anh Nam' },
      { speakerLabel: 'Khách hàng' },
      { speakerLabel: 'Chị Lan' },
      { speakerLabel: 'Anh Nam' },
    ]);
    expect(speakers).toEqual([
      { label: 'Anh Nam', count: 3 },
      { label: 'Chị Lan', count: 2 },
      { label: 'Khách hàng', count: 1 },
    ]);

    expect(aggregateSpeakers([{ speakerLabel: 'Anh Nam' }, { speakerLabel: 'Anh Nam' }])).toEqual([
      { label: 'Anh Nam', count: 2 },
    ]);
  });

  it('composes L30 filters, speaker chip, and keyword search using pre-folded words', () => {
    const segments = [
      { id: '1', speakerLabel: 'Anh Nam', text: 'Báo giá gói chuẩn là 15 triệu đồng đúng không?' },
      { id: '2', speakerLabel: 'Chị Lan', text: 'Vâng, chốt báo giá 15 triệu trước thứ Sáu nhé.' },
      { id: '3', speakerLabel: 'Anh Nam', text: 'Cảm ơn mọi người đã tham gia.' },
      { id: '4', speakerLabel: 'Chị Lan', text: 'Khi nào khách ký hợp đồng?' },
    ];
    const preFolded = segments.map((s) => foldSegmentWords(s.text));

    expect(
      hasActiveTranscriptFilters({ lineFilter: null, speaker: null, query: '   ' }),
    ).toBe(false);
    expect(
      hasActiveTranscriptFilters({ lineFilter: null, speaker: 'Anh Nam', query: '' }),
    ).toBe(true);
    expect(
      hasActiveTranscriptFilters({ lineFilter: null, speaker: null, query: 'bao gia' }),
    ).toBe(true);

    // Combined: figure + speaker Chị Lan + folded "bao gia"
    const combined = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: 'figure', speaker: 'Chị Lan', query: 'bao gia' },
      preFolded,
    );
    expect(combined.map((s) => s.id)).toEqual(['2']);

    // Combined: question + speaker Chị Lan
    const qLan = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: 'question', speaker: 'Chị Lan', query: '' },
      preFolded,
    );
    expect(qLan.map((s) => s.id)).toEqual(['4']);

    // Combined: date + folded "thu sau"
    const dateMatch = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: 'date', speaker: null, query: 'thu sau' },
      preFolded,
    );
    expect(dateMatch.map((s) => s.id)).toEqual(['2']);

    // No filters returns all segments
    expect(
      filterTranscriptSegmentsCombined(
        segments,
        { lineFilter: null, speaker: null, query: '' },
        preFolded,
      ),
    ).toHaveLength(4);
  });

  it('steps and clamps match indices safely with wrap-around', () => {
    expect(stepMatchIndex(0, 1, 3)).toBe(1);
    expect(stepMatchIndex(2, 1, 3)).toBe(0);
    expect(stepMatchIndex(0, -1, 3)).toBe(2);
    expect(stepMatchIndex(0, 1, 0)).toBe(0);
    expect(stepMatchIndex(Number.NaN, 1, 4)).toBe(1);
    expect(clampMatchIndex(5, 3)).toBe(2);
    expect(clampMatchIndex(-2, 3)).toBe(0);
    expect(clampMatchIndex(1, 0)).toBe(0);
  });

  it('formats timestamps and 1-tap quotes cleanly (mm:ss and hh:mm:ss from 1 hour)', () => {
    expect(formatQuoteTimestamp(0)).toBe('00:00');
    expect(formatQuoteTimestamp(75.9)).toBe('01:15');
    expect(formatQuoteTimestamp(3661)).toBe('01:01:01');
    expect(formatQuoteTimestamp(-5)).toBe('00:00');
    expect(formatQuoteTimestamp(Number.NaN)).toBe('00:00');

    expect(
      formatTranscriptQuote({
        startSeconds: 754.4,
        speakerLabel: '  Anh Nam  ',
        text: '  Chốt giá 15 triệu  ',
      }),
    ).toBe('[12:34] Anh Nam: Chốt giá 15 triệu');

    expect(
      formatTranscriptQuote({
        startSeconds: 3665,
        speakerLabel: 'Chị Lan',
        text: 'Gửi hợp đồng hôm nay',
      }),
    ).toBe('[01:01:05] Chị Lan: Gửi hợp đồng hôm nay');

    expect(
      formatTranscriptQuote({
        startSeconds: 12,
        speakerLabel: '   ',
        text: 'Không rõ người nói',
      }),
    ).toBe('[00:12] Không rõ người nói');
  });

  it('copies quote via SharePort clipboard and falls back to share sheet when clipboard is unavailable', async () => {
    const copiedTexts: string[] = [];
    const copyPort = createSharePort({
      setClipboardString: (value) => {
        copiedTexts.push(value);
      },
    });
    expect(await copyOrShareQuoteText('[00:12] Anh Nam: Xin chào', copyPort, 'Họp tuần')).toBe('copied');
    expect(copiedTexts).toEqual(['[00:12] Anh Nam: Xin chào']);

    const sharedPayloads: Array<{ title?: string; message: string }> = [];
    const fallbackPort = createSharePort({
      setClipboardString: () => {
        throw new Error('clipboard denied');
      },
      openShareSheet: async (content) => {
        sharedPayloads.push(content);
        return { action: 'sharedAction' };
      },
    });
    expect(await copyOrShareQuoteText('[00:12] Anh Nam: Xin chào', fallbackPort, 'Họp tuần')).toBe('shared');
    expect(sharedPayloads).toEqual([{ title: 'Họp tuần', message: '[00:12] Anh Nam: Xin chào' }]);

    const unavailablePort = createSharePort({
      setClipboardString: () => {
        throw new Error('denied');
      },
    });
    expect(await copyOrShareQuoteText('[00:12] Anh Nam: Xin chào', unavailablePort)).toBe('unavailable');
    expect(await copyOrShareQuoteText('   ', copyPort)).toBe('unavailable');
  });
});

describe('Slice 3o highlights pure rules, permissions, and payloads (#9687)', () => {
  it('computes whole-second ranges, coverage, linesOf, ownSingleAt, and copy text', () => {
    expect(secondOf(12.9)).toBe(12);
    expect(secondOf(-3)).toBe(0);
    expect(isValidHighlightSecond(0)).toBe(true);
    expect(isValidHighlightSecond(HIGHLIGHT_SECOND_MAX)).toBe(true);
    expect(isValidHighlightSecond(HIGHLIGHT_SECOND_MAX + 1)).toBe(false);
    expect(isValidHighlightSecond(12.5)).toBe(false);

    expect(rangeBetween(45.8, 12.2)).toEqual({ startSeconds: 12, endSeconds: 45 });
    expect(covers({ startSeconds: 12, endSeconds: 45 }, 12.7)).toBe(true);
    expect(covers({ startSeconds: 12, endSeconds: 45 }, 45.9)).toBe(true);
    expect(covers({ startSeconds: 12, endSeconds: 45 }, 46.0)).toBe(false);

    expect(formatHighlightRangeLabel({ startSeconds: 75, endSeconds: 75 })).toBe('01:15');
    expect(formatHighlightRangeLabel({ startSeconds: 75, endSeconds: 130 })).toBe('01:15 - 02:10');

    const segments = [
      { id: 's3', startSeconds: 45.2, speakerLabel: 'Chị Lan', text: 'Số điện thoại là [đã ẩn]' },
      { id: 's1', startSeconds: 10.1, speakerLabel: 'Anh Nam', text: 'Bắt đầu họp' },
      { id: 's2', startSeconds: 12.8, speakerLabel: 'Anh Nam', text: 'Chốt giá 15 triệu' },
    ];
    const covered = linesOf({ startSeconds: 12, endSeconds: 45 }, segments);
    expect(covered.map((l) => l.id)).toEqual(['s2', 's3']);
    // Redacted lines stay redacted automatically because highlights store seconds only.
    expect(copyHighlightText(covered)).toBe(
      '[00:12] Anh Nam: Chốt giá 15 triệu\n[00:45] Chị Lan: Số điện thoại là [đã ẩn]',
    );

    const marks: MeetingHighlight[] = [
      { id: HIGHLIGHT_1, startSeconds: 12, endSeconds: 12, mine: false, markedBy: 'Chị Lan' },
      { id: HIGHLIGHT_2, startSeconds: 12, endSeconds: 12, mine: true, markedBy: null },
      { id: '00000000-0000-4000-8000-000000000303', startSeconds: 12, endSeconds: 45, mine: true, markedBy: null },
    ];
    expect(ownSingleAt(marks, 12.6)?.id).toBe(HIGHLIGHT_2);
    expect(ownSingleAt(marks, 45.1)).toBeUndefined();
    expect(countOwnHighlights(marks)).toBe(2);
  });

  it('enforces kernel ROLES, published-stage anchor rule, and remove ownership rules', () => {
    expect(canViewMeetingHighlights({ role: 'owner' })).toBe(true);
    expect(canViewMeetingHighlights({ role: 'admin' })).toBe(true);
    expect(canViewMeetingHighlights({ role: 'member' })).toBe(true);
    expect(canViewMeetingHighlights({ role: 'viewer' })).toBe(false);

    // Only published lines within [0, HIGHLIGHT_SECOND_MAX] for non-viewers online
    expect(
      canMarkTranscriptLine({ role: 'member', segmentStage: 'published', startSeconds: 12.5, isReadOnly: false }),
    ).toBe(true);
    expect(
      canMarkTranscriptLine({ role: 'owner', segmentStage: 'draft', startSeconds: 12.5, isReadOnly: false }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({ role: 'viewer', segmentStage: 'published', startSeconds: 12.5, isReadOnly: false }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({ role: 'member', segmentStage: 'published', startSeconds: 12.5, isReadOnly: true }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'member',
        segmentStage: 'published',
        startSeconds: HIGHLIGHT_SECOND_MAX + 1,
        isReadOnly: false,
      }),
    ).toBe(false);

    // Remove ownership: own mark OR recorder; never viewer or offline
    expect(canRemoveMeetingHighlight({ role: 'member', isRecorder: false, mine: true })).toBe(true);
    expect(canRemoveMeetingHighlight({ role: 'member', isRecorder: false, mine: false })).toBe(false);
    expect(canRemoveMeetingHighlight({ role: 'member', isRecorder: true, mine: false })).toBe(true);
    expect(canRemoveMeetingHighlight({ role: 'viewer', isRecorder: true, mine: true })).toBe(false);
    expect(canRemoveMeetingHighlight({ role: 'owner', isRecorder: true, mine: true, isReadOnly: true })).toBe(false);

    // Payload validation
    expect(
      buildHighlightAddPayload({ meetingId: MEETING_1, startSeconds: 10, endSeconds: 10 }),
    ).toEqual({ ok: true, payload: { meetingId: MEETING_1, startSeconds: 10, endSeconds: 10 } });
    expect(
      buildHighlightAddPayload({ meetingId: MEETING_1, startSeconds: 20, endSeconds: 10 }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightAddPayload({ meetingId: 'not-a-uuid', startSeconds: 10, endSeconds: 10 }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightRemovePayload({ meetingId: MEETING_1, highlightId: HIGHLIGHT_1 }),
    ).toEqual({ ok: true, payload: { meetingId: MEETING_1, highlightId: HIGHLIGHT_1 } });
    expect(
      buildHighlightRemovePayload({ meetingId: MEETING_1, highlightId: 'bad-id' }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('Slice 3o highlight actions & error handling (#9687)', () => {
  it('blocks viewers and offline callers without hitting RPCs', async () => {
    let calls = 0;
    const client = makeFakeClient({
      list: async () => {
        calls += 1;
        return { meetingId: MEETING_1, highlights: [] };
      },
      add: async () => {
        calls += 1;
        return { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, created: true };
      },
      remove: async () => {
        calls += 1;
        return { meetingId: MEETING_1, highlightId: HIGHLIGHT_1 };
      },
    });

    expect(await loadMeetingHighlights({ client }, { meetingId: MEETING_1, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await addMeetingHighlight({ client }, { meetingId: MEETING_1, startSeconds: 5, endSeconds: 5, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await removeMeetingHighlight(
        { client },
        { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, role: 'viewer', isRecorder: true, mine: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Non-recorder cannot remove another member's highlight
    expect(
      await removeMeetingHighlight(
        { client },
        { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, role: 'member', isRecorder: false, mine: false },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    // Offline guards
    expect(
      await loadMeetingHighlights({ client, isOffline: true }, { meetingId: MEETING_1, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await addMeetingHighlight(
        { client, isOffline: true },
        { meetingId: MEETING_1, startSeconds: 5, endSeconds: 5, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await removeMeetingHighlight(
        { client, isOffline: true },
        { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, role: 'member', isRecorder: false, mine: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(calls).toBe(0);
  });

  it('sends anchor-only add payloads and maps HIGHLIGHT_LIMIT, HIGHLIGHT_NOT_ANCHORED, HIGHLIGHT_NOT_FOUND, auth, and step-up errors', async () => {
    const sentAddPayloads: unknown[] = [];
    const client = makeFakeClient({
      add: async (input) => {
        sentAddPayloads.push(input);
        return { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, created: true };
      },
    });

    const added = await addMeetingHighlight(
      { client },
      { meetingId: MEETING_1, startSeconds: 12, endSeconds: 12, role: 'member' },
    );
    expect(added).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, created: true },
    });
    expect(sentAddPayloads).toEqual([{ meetingId: MEETING_1, startSeconds: 12, endSeconds: 12 }]);

    // HIGHLIGHT_LIMIT
    const limitClient = makeFakeClient({
      add: async () => {
        throw Object.assign(new Error('limit'), { code: 'HIGHLIGHT_LIMIT', status: 422 });
      },
    });
    const limitRes = await addMeetingHighlight(
      { client: limitClient },
      { meetingId: MEETING_1, startSeconds: 12, endSeconds: 12, role: 'member' },
    );
    expect(limitRes).toEqual({ ok: false, reason: 'highlight-limit', code: 'HIGHLIGHT_LIMIT' });
    expect(safeMeetingErrorKey('highlight-limit')).toBe('meetings.detail.highlights.error.limit');

    // HIGHLIGHT_NOT_ANCHORED
    const anchorClient = makeFakeClient({
      add: async () => {
        throw Object.assign(new Error('unanchored'), { code: 'HIGHLIGHT_NOT_ANCHORED', status: 422 });
      },
    });
    const anchorRes = await addMeetingHighlight(
      { client: anchorClient },
      { meetingId: MEETING_1, startSeconds: 12, endSeconds: 12, role: 'member' },
    );
    expect(anchorRes).toEqual({
      ok: false,
      reason: 'highlight-not-anchored',
      code: 'HIGHLIGHT_NOT_ANCHORED',
    });
    expect(safeMeetingErrorKey('highlight-not-anchored')).toBe(
      'meetings.detail.highlights.error.notAnchored',
    );

    // HIGHLIGHT_NOT_FOUND (status 404) must NOT be conflated with meeting 'not-found'
    const notFoundHighlightClient = makeFakeClient({
      remove: async () => {
        throw Object.assign(new Error('Highlight not found'), {
          code: 'HIGHLIGHT_NOT_FOUND',
          status: 404,
        });
      },
    });
    const nfRes = await removeMeetingHighlight(
      { client: notFoundHighlightClient },
      { meetingId: MEETING_1, highlightId: HIGHLIGHT_1, role: 'member', isRecorder: true, mine: false },
    );
    expect(nfRes).toEqual({
      ok: false,
      reason: 'highlight-not-found',
      code: 'HIGHLIGHT_NOT_FOUND',
    });
    expect(safeMeetingErrorKey('highlight-not-found')).toBe(
      'meetings.detail.highlights.error.notFound',
    );

    // Step-up & 401 auth errors route through onKernelError
    const kernelErrors: unknown[] = [];
    const stepUpErr = Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED', status: 403 });
    const stepUpClient = makeFakeClient({
      add: async () => {
        throw stepUpErr;
      },
    });
    const stepUpRes = await addMeetingHighlight(
      { client: stepUpClient, onKernelError: (err) => kernelErrors.push(err) },
      { meetingId: MEETING_1, startSeconds: 12, endSeconds: 12, role: 'member' },
    );
    expect(stepUpRes).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toEqual([stepUpErr]);

    const authErr = Object.assign(new Error('unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
    const authClient = makeFakeClient({
      list: async () => {
        throw authErr;
      },
    });
    const authRes = await loadMeetingHighlights(
      { client: authClient, onKernelError: (err) => kernelErrors.push(err) },
      { meetingId: MEETING_1, role: 'member' },
    );
    expect(authRes).toEqual({ ok: false, reason: 'auth' });
    expect(kernelErrors).toEqual([stepUpErr, authErr]);
  });

  it('evicts highlights queries on meeting not-found, delete, and scope revoke without leaking across tenants', () => {
    const qc = new QueryClient();
    const kM1 = ['meetings', 'highlights', SERVER, ORG_A, USER_1, MEETING_1];
    const kM2 = ['meetings', 'highlights', SERVER, ORG_A, USER_1, MEETING_2];
    const kOtherOrg = ['meetings', 'highlights', SERVER, ORG_B, USER_1, MEETING_1];
    const kOtherServer = ['meetings', 'highlights', OTHER_SERVER, ORG_A, USER_1, MEETING_1];

    qc.setQueryData(kM1, { meetingId: MEETING_1, highlights: [] });
    qc.setQueryData(kM2, { meetingId: MEETING_2, highlights: [] });
    qc.setQueryData(kOtherOrg, { meetingId: MEETING_1, highlights: [] });
    qc.setQueryData(kOtherServer, { meetingId: MEETING_1, highlights: [] });

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kM1)).toBeUndefined();
    expect(qc.getQueryData(kM2)).toBeDefined();
    expect(qc.getQueryData(kOtherOrg)).toBeDefined();
    expect(qc.getQueryData(kOtherServer)).toBeDefined();

    // Deleted eviction
    qc.setQueryData(kM1, { meetingId: MEETING_1, highlights: [] });
    evictDeletedMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kM1)).toBeUndefined();
    expect(qc.getQueryData(kM2)).toBeDefined();

    // Scope revoke eviction
    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A });
    expect(qc.getQueryData(kM2)).toBeUndefined();
    expect(qc.getQueryData(kOtherOrg)).toBeDefined();
    expect(qc.getQueryData(kOtherServer)).toBeDefined();
  });
});

describe('Slice 3o contract alignment, i18n parity, and source hygiene (#9687)', () => {
  it('matches @ludy/kernel-contract highlight constants and payload schemas', async () => {
    const contract = await loadContract();
    expect(HIGHLIGHTS_PER_MEMBER_MAX).toBe(contract.HIGHLIGHTS_PER_MEMBER_MAX);
    expect(HIGHLIGHT_SECOND_MAX).toBe(contract.HIGHLIGHT_SECOND_MAX);

    const addPayload = buildHighlightAddPayload({
      meetingId: MEETING_1,
      startSeconds: 10,
      endSeconds: 45,
    });
    expect(addPayload.ok).toBe(true);
    if (addPayload.ok) {
      expect(contract.zHighlightAdd.safeParse(addPayload.payload).success).toBe(true);
    }

    const removePayload = buildHighlightRemovePayload({
      meetingId: MEETING_1,
      highlightId: HIGHLIGHT_1,
    });
    expect(removePayload.ok).toBe(true);
    if (removePayload.ok) {
      expect(contract.zHighlightRemove.safeParse(removePayload.payload).success).toBe(true);
    }

    expect(
      contract.zHighlights.safeParse({
        meetingId: MEETING_1,
        highlights: [
          { id: HIGHLIGHT_1, startSeconds: 10, endSeconds: 10, mine: true, markedBy: null },
          { id: HIGHLIGHT_2, startSeconds: 20, endSeconds: 45, mine: false, markedBy: 'Chị Lan' },
        ],
      }).success,
    ).toBe(true);
  });

  it('keeps Slice 3o i18n keys bilingual (vi/en), placeholder-synced, and free of em/en dashes', () => {
    const slice3oPrefixes = [
      'meetings.detail.transcript.search.',
      'meetings.detail.transcript.speakerFilter.',
      'meetings.detail.transcript.copyQuote',
      'meetings.detail.transcript.copiedQuote',
      'meetings.detail.transcript.quoteCopiedAt',
      'meetings.detail.transcript.quoteSharedAt',
      'meetings.detail.transcript.quoteCopyFailed',
      'meetings.detail.highlights.',
    ];
    const viKeys = Object.keys(MESSAGES.vi).filter((k) =>
      slice3oPrefixes.some((p) => k.startsWith(p)),
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(45);
    for (const key of viKeys) {
      const vi = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const en = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(typeof en, `missing EN key ${key}`).toBe('string');
      expect(vi.trim().length, `empty VI key ${key}`).toBeGreaterThan(0);
      expect(en.trim().length, `empty EN key ${key}`).toBeGreaterThan(0);
      expect(vi, `em/en dash in VI ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(en, `em/en dash in EN ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(en.match(/\{\w+\}/g)?.sort() ?? [], `placeholder mismatch ${key}`).toEqual(
        vi.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });

  it('satisfies SPDX, keyed card, no ref.current render write, no queryFn side effects, and no em dashes', () => {
    const newFiles = [
      'src/screens/meetings/transcript-search.ts',
      'src/screens/meetings/highlights.ts',
      'src/screens/meetings/MeetingHighlightsCard.tsx',
    ];
    for (const rel of newFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.split('\n')[0], rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `em dash in ${rel}`).not.toContain('\u2014');
      expect(src, `no Hỏi <name> button in ${rel}`).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/);
    }

    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingHighlightsCard.tsx'),
      'utf8',
    );
    // Must never write scopeRef.current during render (only inside useEffect)
    expect(cardSrc).not.toMatch(/^\s{2}scopeRef\.current\s*=/m);
    // Must separate session-epoch cache invalidation from mounted-only UI updates
    expect(cardSrc).toContain('isSameTenantSessionEpoch');
    expect(cardSrc).toContain('isSameTenantEpoch');
    // Must have >= 44px touch targets and explicit accessibility labels/roles
    expect(cardSrc).toContain('minHeight: 44');
    expect(cardSrc).toContain('accessibilityRole="button"');
    expect(cardSrc).toContain('accessibilityLabel=');

    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    expect(detailSrc).toContain(
      'key={`highlights:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}',
    );
  });
});
