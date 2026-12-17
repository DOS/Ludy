// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3m (#9632, Refs #4889):
// recorder private rough notes with optimistic locking, [mm:ss] / [h:mm:ss] live bookmark parsing,
// Vy "Viết lại đầy đủ" tainted expansion preview & explicit copy guards, deterministic VN/EN L30
// smart transcript filters (parity with Web, zero JS money arithmetic), redaction-safe .txt/.srt
// base64 UTF-8 decoding & Share payload guards, query eviction, contract schema alignment,
// bilingual i18n parity, and UI hygiene/accessibility checks.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  copyMeetingVySummaryToDraft,
  downloadMeetingTranscriptExport,
  enhanceMeetingNotesWithVy,
  loadMeetingNotes,
  loadMeetingNotesEnhancePreview,
  saveMeetingNotes,
} from '../src/screens/meetings/actions.ts';
import {
  buildNotesSavePayload,
  buildTranscriptSharePayload,
  canEditMeetingNotes,
  canEnhanceMeetingNotes,
  canExportMeetingTranscript,
  canViewMeetingNotes,
  countNoteCodePoints,
  decodeBase64ToBytes,
  decodeTranscriptExportPayload,
  decodeUtf8Bytes,
  draftAfterNotesSave,
  editMeetingNotes,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  extractNoteBookmarks,
  isMobileTranscriptExportFormat,
  MAX_TRANSCRIPT_SHARE_BYTES,
  MOBILE_TRANSCRIPT_EXPORT_FORMATS,
  NOTES_BODY_MAX,
  parseNoteTimestamps,
  resolveEnhancedSectionHeading,
  safeMeetingErrorKey,
  withinNotesLimit,
  type MeetingNotes,
  type MeetingNotesPreview,
  type MeetingTranscriptDownloadResult,
  type MinutesTemplateCopy,
} from '../src/screens/meetings/model.ts';
import {
  filterCounts,
  filterTranscriptSegments,
  hasDate,
  hasFigure,
  LINE_FILTERS,
  lineMatches,
  looksLikeQuestion,
} from '../src/screens/meetings/transcript-filters.ts';
import { SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RUN_1 = '00000000-0000-4000-8000-000000000301';

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  NOTES_BODY_MAX: number;
  TRANSCRIPT_EXPORT_FORMATS: readonly string[];
  zNotes: ContractSchema;
  zNotesSave: ContractSchema;
  zNotesSaved: ContractSchema;
  zNotesPreviewInput: ContractSchema;
  zTranscriptExportInput: ContractSchema;
  zTranscriptExport: ContractSchema;
}

interface WebTranscriptFilters {
  LINE_FILTERS: readonly ('question' | 'figure' | 'date')[];
  looksLikeQuestion: (text: string) => boolean;
  hasFigure: (text: string) => boolean;
  hasDate: (text: string) => boolean;
  lineMatches: (filter: 'question' | 'figure' | 'date', text: string) => boolean;
  filterCounts: (lines: readonly { text: string }[]) => Record<'question' | 'figure' | 'date', number>;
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

async function loadWebTranscriptFilters(): Promise<WebTranscriptFilters> {
  const webPath = join(REPO_ROOT, 'apps/app/src/lib/transcript-filters.ts');
  return (await import(/* @vite-ignore */ pathToFileURL(webPath).href)) as WebTranscriptFilters;
}

function domainError(code: string, status: number, message = code): Error {
  return Object.assign(new Error(message), { code, status });
}

function utf8ToBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('Mobile Meetings Slice 3m: deterministic L30 smart transcript filters', () => {
  it('detects VN and EN questions while rejecting indefinite and bare-answer false positives', () => {
    expect(looksLikeQuestion('Bên anh cần giao hàng khi nào?')).toBe(true);
    expect(looksLikeQuestion('Chi phí triển khai bao nhiêu')).toBe(true);
    expect(looksLikeQuestion('Anh gửi báo giá chưa')).toBe(true);
    expect(looksLikeQuestion('Chị chốt phương án này đúng không')).toBe(true);
    expect(looksLikeQuestion('When will the vendor ship the samples')).toBe(true);
    expect(looksLikeQuestion('Can you send the revised quote today')).toBe(true);
    expect(looksLikeQuestion('Is there a discount for annual billing')).toBe(true);

    // False-positive guards
    expect(looksLikeQuestion('AI hỗ trợ tóm tắt nhanh lắm.')).toBe(false);
    expect(looksLikeQuestion('Ai cũng biết kế hoạch này rồi.')).toBe(false);
    expect(looksLikeQuestion('Không ai phản đối đề xuất này.')).toBe(false);
    expect(looksLikeQuestion('Dù thế nào cũng phải giao đúng hẹn.')).toBe(false);
    expect(looksLikeQuestion('Dạ không.')).toBe(false);
    expect(looksLikeQuestion('Em chưa.')).toBe(false);
    expect(looksLikeQuestion('')).toBe(false);
  });

  it('detects VN and EN figures (money, percentages, quantities) without JS money arithmetic', () => {
    expect(hasFigure('Báo giá đợt 1 là 2.500.000đ chưa VAT.')).toBe(true);
    expect(hasFigure('Giảm thêm 15% cho đơn trên 50 người.')).toBe(true);
    expect(hasFigure('Ngân sách dự kiến hai triệu rưỡi.')).toBe(true);
    expect(hasFigure('Phí thiết kế khoảng 500k hoặc 2tr5.')).toBe(true);
    expect(hasFigure('Total contract value is $1,250 USD.')).toBe(true);
    expect(hasFigure('Chiết khấu mười phần trăm nếu ký sớm.')).toBe(true);
    expect(hasFigure('Cần đặt 120 bộ cho chi nhánh mới.')).toBe(true);

    // Non-figure guards (dates, clock times, years)
    expect(hasFigure('Cuộc họp vào 9:30 ngày 15/12/2026.')).toBe(false);
    expect(hasFigure('Kế hoạch mở rộng trong năm 2026.')).toBe(false);
    expect(hasFigure('Hẹn gặp lúc 14h30 tại văn phòng.')).toBe(false);
    expect(hasFigure('Chào cả nhà, bắt đầu buổi họp nhé.')).toBe(false);
  });

  it('detects VN and EN dates and deadlines while rejecting 24/7 and ratios', () => {
    expect(hasDate('Chốt hợp đồng vào thứ sáu này.')).toBe(true);
    expect(hasDate('Họp lại thứ 5 lúc 9h.')).toBe(true);
    expect(hasDate('Hạn chót gửi hồ sơ là ngày 15/12.')).toBe(true);
    expect(hasDate('Giao hàng trước 20/10 nhé.')).toBe(true);
    expect(hasDate('Kỳ thanh toán kết thúc vào 15/12/2026.')).toBe(true);
    expect(hasDate('Due by December 15th for sign-off.')).toBe(true);
    expect(hasDate('We will review next week before end of the month.')).toBe(true);
    expect(hasDate('Sáng mai gửi lại bản mềm cho khách.')).toBe(true);

    // False-positive guards
    expect(hasDate('Đội hỗ trợ trực 24/7 cho khách VIP.')).toBe(false);
    expect(hasDate('Đạt điểm 10/10 người dùng hài lòng.')).toBe(false);
    expect(hasDate('Tốn khoảng 1/2 ngày để kiểm thử.')).toBe(false);
    expect(hasDate('Cảm ơn anh chị đã tham gia.')).toBe(false);
  });

  it('matches Web apps/app/src/lib/transcript-filters.ts 1:1 across a VN/EN corpus and performs zero numeric coercion', async () => {
    const web = await loadWebTranscriptFilters();
    expect([...LINE_FILTERS]).toEqual([...web.LINE_FILTERS]);

    const corpus = [
      'Bên anh chốt báo giá 15.000.000đ trước thứ sáu được không?',
      'AI của mình chạy ổn trên điện thoại rồi.',
      'Ai cũng đồng ý với phương án 2tr5 vào ngày 20/10.',
      'Không ai muốn trễ hạn chót 15/12/2026.',
      'Dạ không.',
      'Can you confirm the $500 deposit due by Dec 15th?',
      'Hỗ trợ khách hàng 24/7, tỉ lệ phản hồi 98%.',
      'Kế hoạch mở rộng trong năm 2026 gồm 3 tháng thử nghiệm.',
      'Cuối quý này mình tổng kết lại nhé.',
      'What is the timeline for 20 seats?',
    ].map((text, idx) => ({ id: `seg-${idx}`, text }));

    expect(filterCounts(corpus)).toEqual(web.filterCounts(corpus));
    for (const row of corpus) {
      for (const filter of LINE_FILTERS) {
        expect(lineMatches(filter, row.text), `${filter}:${row.text}`).toBe(
          web.lineMatches(filter, row.text),
        );
      }
    }

    const filteredQuestions = filterTranscriptSegments(corpus, 'question');
    expect(filteredQuestions.every((seg) => looksLikeQuestion(seg.text))).toBe(true);
    expect(filterTranscriptSegments(corpus, null)).toHaveLength(corpus.length);

    const filterSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/transcript-filters.ts'),
      'utf8',
    );
    expect(filterSrc).not.toMatch(/\bNumber\s*\(/);
    expect(filterSrc).not.toMatch(/\bparseFloat\s*\(/);
    expect(filterSrc).not.toMatch(/\bparseInt\s*\(/);
  });
});

describe('Mobile Meetings Slice 3m: recorder rough notes, [mm:ss] bookmarks, and optimistic locking', () => {
  it('parses [mm:ss] and [h:mm:ss] live timestamps and builds UTF-16-safe bookmark items', () => {
    const parts = parseNoteTimestamps('[00:45] Chốt giá [1:02:05] Giao hàng');
    expect(parts).toEqual([
      { kind: 'timestamp', label: '[00:45]', seconds: 45 },
      { kind: 'text', text: ' Chốt giá ' },
      { kind: 'timestamp', label: '[1:02:05]', seconds: 3725 },
      { kind: 'text', text: ' Giao hàng' },
    ]);

    // Invalid seconds (>= 60) are kept as plain text
    expect(parseNoteTimestamps('Không hợp lệ [10:60] và [1:60:00]')).toEqual([
      { kind: 'text', text: 'Không hợp lệ [10:60] và [1:60:00]' },
    ]);

    const longEmojiNote = `[02:15] ${'🎉'.repeat(80)} kết thúc`;
    const bookmarks = extractNoteBookmarks(`[00:05] Mở đầu\nKhông có mốc\n${longEmojiNote}`);
    expect(bookmarks).toHaveLength(2);
    expect(bookmarks[0]).toMatchObject({ label: '[00:05]', seconds: 5, snippet: 'Mở đầu' });
    expect(bookmarks[1]?.label).toBe('[02:15]');
    expect(bookmarks[1]?.seconds).toBe(135);
    // Ensure UTF-16-safe truncation never ends with a lone high surrogate before ellipsis
    const snippet = bookmarks[1]?.snippet ?? '';
    expect(snippet.endsWith('…')).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(snippet)).toBe(false);
  });

  it('tracks Unicode code points, draft basedOn pinning, and post-save draft reconciliation', () => {
    const astral = '🚀'.repeat(NOTES_BODY_MAX);
    expect(astral.length).toBe(NOTES_BODY_MAX * 2);
    expect(countNoteCodePoints(astral)).toBe(NOTES_BODY_MAX);
    expect(withinNotesLimit(astral)).toBe(true);
    expect(withinNotesLimit(`${astral}a`)).toBe(false);

    const d1 = editMeetingNotes(null, 'Ý 1', '2026-12-16T08:00:00.000Z');
    const d2 = editMeetingNotes(d1, 'Ý 1 và Ý 2', '2026-12-16T09:00:00.000Z');
    // Pin original basedOn so background refetches never overwrite optimistic lock baseline
    expect(d2.basedOn).toBe('2026-12-16T08:00:00.000Z');

    // No keystrokes during save -> draft clears
    expect(draftAfterNotesSave(d2, 'Ý 1 và Ý 2', '2026-12-16T09:05:00.000Z')).toBeNull();
    // Newer keystrokes typed while save was in flight -> kept and re-anchored to savedAt
    const dInFlight = editMeetingNotes(d2, 'Ý 1 và Ý 2 + Ý 3', '2026-12-16T08:00:00.000Z');
    expect(draftAfterNotesSave(dInFlight, 'Ý 1 và Ý 2', '2026-12-16T09:05:00.000Z')).toEqual({
      text: 'Ý 1 và Ý 2 + Ý 3',
      basedOn: '2026-12-16T09:05:00.000Z',
    });

    // Empty body is valid (clears notes on kernel); NUL and >6000 code points are rejected
    expect(
      buildNotesSavePayload({ meetingId: MEETING_1, body: '   ', basedOn: '2026-12-16T08:00:00.000Z' }),
    ).toEqual({
      ok: true,
      payload: { meetingId: MEETING_1, body: '', basedOn: '2026-12-16T08:00:00.000Z' },
    });
    expect(buildNotesSavePayload({ meetingId: MEETING_1, body: 'bad\u0000note', basedOn: null })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildNotesSavePayload({ meetingId: MEETING_1, body: `${astral}x`, basedOn: null })).toEqual({
      ok: false,
      reason: 'notes-too-long',
    });
  });

  it('enforces recorder-only, non-viewer, offline, AI-off, conflict, and step-up guards on notes actions', async () => {
    let notesGetCalls = 0;
    let notesSaveCalls = 0;
    let enhanceCalls = 0;
    let previewCalls = 0;
    let copyCalls = 0;
    let kernelErrorCalls = 0;

    let saveBehavior: 'ok' | 'clear' | 'stale' | 'step-up' = 'ok';
    let enhanceBehavior: 'ready' | 'failed' | 'notes-empty' = 'ready';
    let copyBehavior: 'ok' | 'draft-exists' = 'ok';

    const mockClient = {
      meetings: {
        results: {
          notesGet: async ({ meetingId }: { meetingId: string }): Promise<MeetingNotes> => {
            notesGetCalls += 1;
            return { meetingId, body: '[00:30] Báo giá khách A', updatedAt: '2026-12-16T08:00:00.000Z' };
          },
          notesSave: async ({ meetingId, body }: { meetingId: string; body: string }) => {
            notesSaveCalls += 1;
            if (saveBehavior === 'stale') throw domainError('NOTES_STALE', 409);
            if (saveBehavior === 'step-up') throw domainError('STEP_UP_REQUIRED', 403);
            if (saveBehavior === 'clear' || body === '') {
              return { meetingId, saved: false, updatedAt: null };
            }
            return { meetingId, saved: true, updatedAt: '2026-12-16T08:05:00.000Z' };
          },
          enhance: async ({ meetingId }: { meetingId: string }) => {
            enhanceCalls += 1;
            if (enhanceBehavior === 'notes-empty') throw domainError('NOTES_EMPTY', 422);
            if (enhanceBehavior === 'failed') {
              return { meetingId, runId: RUN_1, state: 'failed' as const, errorCode: 'SUMMARY_TIMEOUT' };
            }
            return { meetingId, runId: RUN_1, state: 'ready' as const, errorCode: null };
          },
          enhancePreview: async ({ meetingId, runId }: { meetingId: string; runId: string }): Promise<MeetingNotesPreview> => {
            previewCalls += 1;
            return {
              meetingId,
              runId,
              template: 'customer',
              dropped: 1,
              enhanced: {
                sections: [
                  {
                    key: 'needs',
                    lines: [
                      { own: true, text: '[00:30] Báo giá khách A', seconds: null },
                      { own: false, text: 'Khách cần giao trước thứ sáu.', seconds: 42 },
                    ],
                  },
                ],
              },
            };
          },
          copySummary: async ({ meetingId }: { meetingId: string }) => {
            copyCalls += 1;
            if (copyBehavior === 'draft-exists') throw domainError('DRAFT_SUMMARY_EXISTS', 409);
            return { meetingId, decisions: 0, items: 0, dropped: 0 };
          },
        },
      },
    } as unknown as LudyClient;

    const deps = {
      client: mockClient,
      onKernelError: () => {
        kernelErrorCalls += 1;
      },
    };

    // Viewer & non-recorder blocked without hitting server
    expect(canViewMeetingNotes({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canViewMeetingNotes({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canEditMeetingNotes({ isRecorder: true, role: 'member', isReadOnly: true })).toBe(false);

    expect(
      await loadMeetingNotes(deps, { meetingId: MEETING_1, isRecorder: false, role: 'admin' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await loadMeetingNotes(deps, { meetingId: MEETING_1, isRecorder: true, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingNotes({ ...deps, isOffline: true }, { meetingId: MEETING_1, isRecorder: true, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(notesGetCalls).toBe(0);

    // Recorder loads notes successfully
    const loaded = await loadMeetingNotes(deps, { meetingId: MEETING_1, isRecorder: true, role: 'member' });
    expect(loaded).toEqual({
      ok: true,
      value: {
        meetingId: MEETING_1,
        body: '[00:30] Báo giá khách A',
        updatedAt: '2026-12-16T08:00:00.000Z',
      },
    });
    expect(notesGetCalls).toBe(1);

    // Save conflict (NOTES_STALE) and empty-text deletion
    saveBehavior = 'stale';
    expect(
      await saveMeetingNotes(deps, {
        meetingId: MEETING_1,
        body: 'Bản cũ',
        basedOn: '2026-12-16T07:00:00.000Z',
        isRecorder: true,
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'notes-stale', code: 'NOTES_STALE' });

    saveBehavior = 'step-up';
    expect(
      await saveMeetingNotes(deps, {
        meetingId: MEETING_1,
        body: 'Bản mới',
        basedOn: '2026-12-16T08:00:00.000Z',
        isRecorder: true,
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrorCalls).toBe(1);

    saveBehavior = 'clear';
    expect(
      await saveMeetingNotes(deps, {
        meetingId: MEETING_1,
        body: '   ',
        basedOn: '2026-12-16T08:00:00.000Z',
        isRecorder: true,
        role: 'member',
      }),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, saved: false, updatedAt: null } });
    expect(notesSaveCalls).toBe(3);

    // Vy enhance guards (AI off, no transcript, empty saved notes)
    expect(
      canEnhanceMeetingNotes({
        isRecorder: true,
        role: 'member',
        aiEnabled: false,
        summaryEnabled: true,
        hasTranscript: true,
        savedBody: 'abc',
        dirty: false,
      }),
    ).toBe(false);
    expect(
      canEnhanceMeetingNotes({
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
        summaryEnabled: true,
        hasTranscript: true,
        savedBody: 'abc',
        dirty: true,
      }),
    ).toBe(false);
    expect(
      await enhanceMeetingNotesWithVy(deps, {
        meetingId: MEETING_1,
        isRecorder: true,
        role: 'member',
        aiEnabled: false,
        hasTranscript: true,
        savedBody: 'abc',
      }),
    ).toEqual({ ok: false, reason: 'summary-off' });
    expect(
      await enhanceMeetingNotesWithVy(deps, {
        meetingId: MEETING_1,
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
        hasTranscript: false,
        savedBody: 'abc',
      }),
    ).toEqual({ ok: false, reason: 'transcript-empty' });
    expect(
      await enhanceMeetingNotesWithVy(deps, {
        meetingId: MEETING_1,
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
        hasTranscript: true,
        savedBody: '   ',
      }),
    ).toEqual({ ok: false, reason: 'notes-empty' });
    expect(enhanceCalls).toBe(0);

    // Vy enhance ready -> preview loaded -> explicit copy (never auto-copied, handles DRAFT_SUMMARY_EXISTS)
    enhanceBehavior = 'ready';
    const enhanced = await enhanceMeetingNotesWithVy(deps, {
      meetingId: MEETING_1,
      isRecorder: true,
      role: 'member',
      aiEnabled: true,
      hasTranscript: true,
      savedBody: '[00:30] Báo giá khách A',
    });
    expect(enhanced).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    expect(copyCalls).toBe(0);

    const preview = await loadMeetingNotesEnhancePreview(deps, {
      meetingId: MEETING_1,
      runId: RUN_1,
      isRecorder: true,
      role: 'member',
      aiEnabled: true,
    });
    expect(preview.ok).toBe(true);
    expect(previewCalls).toBe(1);
    expect(resolveEnhancedSectionHeading('needs', 'customer', null)).toBe('Nhu cầu của khách hàng');

    const customCopy: MinutesTemplateCopy = {
      name: 'Mẫu riêng',
      hash: '0123456789abcdef0123456789abcdef',
      sections: [{ key: 's1', title: 'Đầu mục riêng', hint: '' }],
    };
    expect(resolveEnhancedSectionHeading('s1', 'custom', customCopy)).toBe('Đầu mục riêng');
    expect(resolveEnhancedSectionHeading(null, 'general', null)).toBeNull();

    copyBehavior = 'draft-exists';
    expect(
      await copyMeetingVySummaryToDraft(deps, {
        meetingId: MEETING_1,
        runId: RUN_1,
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
      }),
    ).toEqual({ ok: false, reason: 'draft-exists', code: 'DRAFT_SUMMARY_EXISTS' });

    copyBehavior = 'ok';
    expect(
      await copyMeetingVySummaryToDraft(deps, {
        meetingId: MEETING_1,
        runId: RUN_1,
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
      }),
    ).toEqual({ ok: true, value: { meetingId: MEETING_1, decisions: 0, items: 0, dropped: 0 } });
    expect(copyCalls).toBe(2);
  });

  it('evicts notes and notes-enhance-preview queries for deleted or not-found meetings without touching other tenants', () => {
    const qc = new QueryClient();
    const targetNotesKey = ['meetings', 'notes', SERVER, ORG_A, USER_RECORDER, MEETING_1];
    const targetPreviewKey = ['meetings', 'notes-enhance-preview', SERVER, ORG_A, USER_RECORDER, MEETING_1, RUN_1];
    const otherMeetingNotesKey = ['meetings', 'notes', SERVER, ORG_A, USER_RECORDER, MEETING_2];
    const otherOrgNotesKey = ['meetings', 'notes', SERVER, ORG_B, USER_RECORDER, MEETING_1];
    const otherServerNotesKey = ['meetings', 'notes', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1];

    qc.setQueryData(targetNotesKey, { meetingId: MEETING_1, body: 'a', updatedAt: null });
    qc.setQueryData(targetPreviewKey, { runId: RUN_1 });
    qc.setQueryData(otherMeetingNotesKey, { meetingId: MEETING_2, body: 'b', updatedAt: null });
    qc.setQueryData(otherOrgNotesKey, { meetingId: MEETING_1, body: 'c', updatedAt: null });
    qc.setQueryData(otherServerNotesKey, { meetingId: MEETING_1, body: 'd', updatedAt: null });

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(targetNotesKey)).toBeUndefined();
    expect(qc.getQueryData(targetPreviewKey)).toBeUndefined();
    expect(qc.getQueryData(otherMeetingNotesKey)).toBeDefined();
    expect(qc.getQueryData(otherOrgNotesKey)).toBeDefined();
    expect(qc.getQueryData(otherServerNotesKey)).toBeDefined();

    qc.setQueryData(targetNotesKey, { meetingId: MEETING_1, body: 'a', updatedAt: null });
    qc.setQueryData(targetPreviewKey, { runId: RUN_1 });
    evictDeletedMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(targetNotesKey)).toBeUndefined();
    expect(qc.getQueryData(targetPreviewKey)).toBeUndefined();
    expect(qc.getQueryData(otherMeetingNotesKey)).toBeDefined();
  });
});

describe('Mobile Meetings Slice 3m: reader-scoped redaction-safe transcript export/share', () => {
  it('safely decodes UTF-8 base64 .txt and .srt payloads and rejects malformed, docx, or oversized inputs', () => {
    const txtBody = '[00:00:05] Lan: Xin chào [Đã che] 🚀\n[00:00:12] Minh: Chốt thứ sáu.\n';
    const txtBytes = Buffer.from(txtBody, 'utf8');
    const txtRes: MeetingTranscriptDownloadResult = {
      format: 'txt',
      filename: 'Bản ghi - Họp tuần - 2026-12-16.txt',
      mimeType: 'text/plain; charset=utf-8',
      bytes: txtBytes.length,
      lines: 2,
      contentBase64: `${txtBytes.toString('base64').slice(0, 12)}\n${txtBytes.toString('base64').slice(12)}`,
    };

    const decodedTxt = decodeTranscriptExportPayload(txtRes);
    expect(decodedTxt).toEqual({
      ok: true,
      value: {
        format: 'txt',
        filename: 'Bản ghi - Họp tuần - 2026-12-16.txt',
        text: txtBody,
        lines: 2,
        bytes: txtBytes.length,
      },
    });

    const sharePayload = buildTranscriptSharePayload({
      text: txtBody,
      filename: 'Bản ghi - Họp tuần - 2026-12-16.txt',
      meetingTitle: 'Họp tuần',
    });
    expect(sharePayload).toEqual({
      title: 'Bản ghi - Họp tuần - 2026-12-16.txt',
      message: txtBody,
    });

    // Rejects docx on mobile text-share, malformed base64, invalid UTF-8 bytes, and oversize payloads
    expect(isMobileTranscriptExportFormat('txt')).toBe(true);
    expect(isMobileTranscriptExportFormat('srt')).toBe(true);
    expect(isMobileTranscriptExportFormat('docx')).toBe(false);
    expect(decodeTranscriptExportPayload({ ...txtRes, format: 'docx' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(decodeBase64ToBytes('not-valid-base64!!!')).toBeNull();
    expect(decodeUtf8Bytes(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(decodeTranscriptExportPayload({ ...txtRes, contentBase64: '!!!' })).toEqual({
      ok: false,
      reason: 'transcript-export-decode',
    });
    expect(
      decodeTranscriptExportPayload({ ...txtRes, bytes: MAX_TRANSCRIPT_SHARE_BYTES + 1 }),
    ).toEqual({
      ok: false,
      reason: 'transcript-export-decode',
    });
  });

  it('enforces viewer, offline, empty-transcript, and step-up guards on downloadMeetingTranscriptExport', async () => {
    let downloadCalls = 0;
    let kernelErrors = 0;
    let mode: 'srt' | 'empty' | 'step-up' = 'srt';
    const srtBody = '1\n00:00:05,000 --> 00:00:09,000\nLan: Đã ẩn [Đã che]\n\n';

    const mockClient = {
      meetings: {
        transcript: {
          download: async ({ format }: { meetingId: string; format: 'txt' | 'srt' | 'docx' }) => {
            downloadCalls += 1;
            if (mode === 'empty') throw domainError('TRANSCRIPT_EXPORT_EMPTY', 409);
            if (mode === 'step-up') throw domainError('MFA_REQUIRED', 403);
            const raw = utf8ToBase64(srtBody);
            return {
              format,
              filename: `Bản ghi - Họp khách - 2026-12-16.${format}`,
              mimeType: 'application/x-subrip; charset=utf-8',
              bytes: Buffer.byteLength(srtBody, 'utf8'),
              lines: 1,
              contentBase64: raw,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const deps = {
      client: mockClient,
      onKernelError: () => {
        kernelErrors += 1;
      },
    };

    expect(
      canExportMeetingTranscript({ role: 'viewer', hasTranscript: true, segmentCount: 5 }),
    ).toBe(false);
    expect(
      canExportMeetingTranscript({
        role: 'member',
        hasTranscript: true,
        segmentCount: 5,
        isReadOnly: true,
      }),
    ).toBe(false);
    expect(
      canExportMeetingTranscript({ role: 'member', hasTranscript: false, segmentCount: 0 }),
    ).toBe(false);
    expect(
      canExportMeetingTranscript({ role: 'member', hasTranscript: true, segmentCount: 2 }),
    ).toBe(true);

    // Viewer & offline blocked without RPC
    expect(
      await downloadMeetingTranscriptExport(deps, {
        meetingId: MEETING_1,
        format: 'txt',
        role: 'viewer',
      }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await downloadMeetingTranscriptExport(
        { ...deps, isOffline: true },
        { meetingId: MEETING_1, format: 'txt', role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(downloadCalls).toBe(0);

    // Reader (non-recorder member) exports redaction-safe .srt successfully
    mode = 'srt';
    const exported = await downloadMeetingTranscriptExport(deps, {
      meetingId: MEETING_1,
      format: 'srt',
      role: 'member',
    });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.value.format).toBe('srt');
      expect(exported.value.text).toContain('[Đã che]');
    }

    mode = 'empty';
    expect(
      await downloadMeetingTranscriptExport(deps, {
        meetingId: MEETING_1,
        format: 'txt',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'transcript-export-empty', code: 'TRANSCRIPT_EXPORT_EMPTY' });

    mode = 'step-up';
    expect(
      await downloadMeetingTranscriptExport(deps, {
        meetingId: MEETING_1,
        format: 'txt',
        role: 'member',
      }),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toBe(1);
    expect(downloadCalls).toBe(3);
  });
});

describe('Mobile Meetings Slice 3m: contract alignment, i18n parity, and UI hygiene/a11y', () => {
  it('matches @ludy/kernel-contract schemas and limits for rough notes and transcript export', async () => {
    const contract = await loadContract();

    expect(NOTES_BODY_MAX).toBe(contract.NOTES_BODY_MAX);
    for (const fmt of MOBILE_TRANSCRIPT_EXPORT_FORMATS) {
      expect(contract.TRANSCRIPT_EXPORT_FORMATS).toContain(fmt);
      expect(contract.zTranscriptExportInput.safeParse({ meetingId: MEETING_1, format: fmt }).success).toBe(
        true,
      );
    }

    const builtSave = buildNotesSavePayload({
      meetingId: MEETING_1,
      body: '[01:20] Ghi chú thử nghiệm',
      basedOn: '2026-12-16T08:00:00.000Z',
    });
    expect(builtSave.ok).toBe(true);
    if (builtSave.ok) {
      expect(contract.zNotesSave.safeParse(builtSave.payload).success).toBe(true);
    }
    expect(contract.zNotesPreviewInput.safeParse({ meetingId: MEETING_1, runId: RUN_1 }).success).toBe(
      true,
    );
  });

  it('maps every new failure reason and i18n key to non-empty VI and EN copy without em/en dashes', () => {
    const newReasons = [
      'notes-stale',
      'notes-too-long',
      'notes-empty',
      'transcript-export-empty',
      'transcript-export-decode',
    ] as const;

    for (const reason of newReasons) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[\u2014\u2013]/);
    }

    const slice3mKeys = (Object.keys(MESSAGES.vi) as Array<keyof typeof MESSAGES.vi>).filter(
      (key) =>
        key.startsWith('meetings.detail.notes.') ||
        key.startsWith('meetings.detail.transcript.filter.') ||
        key.startsWith('meetings.detail.transcript.export.'),
    );
    expect(slice3mKeys.length).toBeGreaterThan(55);
    for (const key of slice3mKeys) {
      expect(MESSAGES.vi[key].trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.en[key].trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(MESSAGES.vi[key], `vi:${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(MESSAGES.en[key], `en:${key}`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('verifies MeetingNotesCard, transcript-filters, and MeetingDetailScreen hygiene, SPDX headers, a11y, and tenant keying', () => {
    const notesSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingNotesCard.tsx'),
      'utf8',
    );
    const filtersSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/transcript-filters.ts'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    for (const [name, src] of [
      ['MeetingNotesCard.tsx', notesSrc],
      ['transcript-filters.ts', filtersSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, name).not.toMatch(/[\u2014\u2013]/);
      expect(src, name).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, name).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
    }

    expect(notesSrc).toContain('minHeight: 48');
    expect(notesSrc).toContain('accessibilityRole="button"');
    expect(notesSrc).toContain('accessibilityLabel={');
    expect(notesSrc).toContain('accessibilityState={{');
    expect(notesSrc).toContain('isSameTenantSessionEpoch(');
    expect(notesSrc).toContain('isSameTenantEpoch(');
    expect(notesSrc).not.toContain('scopeRef.current = `${');

    expect(detailSrc).toContain('<MeetingNotesCard');
    expect(detailSrc).toContain('key={`notes:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');
    expect(detailSrc).toContain('filterCounts(transcriptSegments)');
    expect(detailSrc).toContain('handleViewSegmentInContext(');
    expect(detailSrc).toContain('handleExportTranscript(');
  });
});
