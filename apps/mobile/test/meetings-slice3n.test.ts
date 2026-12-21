// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3n (#9658, Refs #4889):
// chapters with published-vs-draft visibility, audio/transcript jump, manual edit/reorder with
// optimistic locking, Vy auto-chapters tainted preview & explicit copy guards, Decision Register
// tab with surrogate-safe search & filters, Prior Context History with safe 1-tap append into
// recorder rough notes, query eviction, contract schema parity, i18n parity, and hygiene/a11y checks.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  appendContextHistoryItemToNotes,
  copyMeetingVyChaptersToDraft,
  loadDecisionRegister,
  loadMeetingChapters,
  loadMeetingChaptersStatus,
  loadMeetingContextHistory,
  runMeetingChaptersWithVy,
  saveMeetingChapters,
} from '../src/screens/meetings/actions.ts';
import {
  activeContextHistoryScopes,
  appendNoteLineToBody,
  buildChapterAnchorOptions,
  buildChaptersSavePayload,
  buildDecisionRegisterInput,
  buildDecisionSeriesTitleMap,
  canAppendContextHistoryToNotes,
  canEditMeetingChapters,
  canRunVyChapters,
  canShowDecisionsSubTabView,
  canViewContextHistory,
  canViewDecisionRegister,
  canViewMeetingChapters,
  CHAPTER_SECOND_MAX,
  CHAPTER_TITLE_MAX,
  CHAPTERS_MAX,
  chaptersToDraftRows,
  clearRevokedMeetingsQueries,
  CONTEXT_HISTORY_DECISIONS_MAX,
  CONTEXT_HISTORY_MEETINGS_MAX,
  contextHistoryTaskStatusLabelKey,
  contextScopeFilterKey,
  countDecisionSearchWords,
  DECISION_SEARCH_MAX,
  DECISIONS_OFFSET_MAX,
  DECISIONS_PAGE_DEFAULT,
  DECISIONS_PAGE_MAX,
  DECISIONS_WORDS_MAX,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  filterContextHistoryMeetings,
  findChapterTranscriptSegmentIndex,
  formatContextHistoryNoteLine,
  formatContextScopeChipLabel,
  mapVyChaptersErrorCode,
  mergeDecisionPages,
  nextDecisionsOffset,
  normalizeDecisionSearchQuery,
  NOTES_BODY_MAX,
  reorderChapterDraftRows,
  resolveContextHistoryAssignee,
  safeMeetingErrorKey,
  selectVisibleMeetingChapters,
  SERIES_ITEMS_MAX,
  sliceSurrogateSafe,
  summarizeContextHistoryMeetings,
  truncateCodePoints,
  validateChapterTitle,
  type DecisionRegister,
  type MeetingChapters,
  type MeetingContextHistory,
  type MeetingContextHistoryMeeting,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const USER_MEMBER = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SERIES_1 = '00000000-0000-4000-8000-000000000301';
const SERIES_2 = '00000000-0000-4000-8000-000000000302';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const PROJECT_1 = '00000000-0000-4000-8000-000000000501';
const PARTY_1 = '00000000-0000-4000-8000-000000000601';
const CHAPTER_1 = '00000000-0000-4000-8000-000000000701';
const CHAPTER_2 = '00000000-0000-4000-8000-000000000702';
const RUN_1 = '00000000-0000-4000-8000-000000000801';
const ITEM_1 = '00000000-0000-4000-8000-000000000901';
const ITEM_2 = '00000000-0000-4000-8000-000000000902';

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  CHAPTERS_MAX: number;
  CHAPTER_TITLE_MAX: number;
  CHAPTER_SECOND_MAX: number;
  chapterTitleProblem: (title: string) => string | null;
  DECISIONS_PAGE_DEFAULT: number;
  DECISIONS_PAGE_MAX: number;
  DECISIONS_OFFSET_MAX: number;
  DECISIONS_WORDS_MAX: number;
  CONTEXT_HISTORY_MEETINGS_MAX: number;
  CONTEXT_HISTORY_DECISIONS_MAX: number;
  SERIES_ITEMS_MAX: number;
  zChapters: ContractSchema;
  zChaptersSave: ContractSchema;
  zChaptersSaved: ContractSchema;
  zChaptersCopy: ContractSchema;
  zChaptersCopied: ContractSchema;
  zDecisionRegisterInput: ContractSchema;
  zDecisionRegister: ContractSchema;
  zMeetingContextHistoryInput: ContractSchema;
  zMeetingContextHistory: ContractSchema;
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
  chaptersGet: (input: unknown) => Promise<unknown>;
  chaptersSave: (input: unknown) => Promise<unknown>;
  chaptersStatus: (input: unknown) => Promise<unknown>;
  chaptersRun: (input: unknown) => Promise<unknown>;
  chaptersCopy: (input: unknown) => Promise<unknown>;
  decisionsList: (input: unknown) => Promise<unknown>;
  contextHistory: (input: unknown) => Promise<unknown>;
  notesGet: (input: unknown) => Promise<unknown>;
  notesSave: (input: unknown) => Promise<unknown>;
}> = {}): LudyClient {
  return {
    meetings: {
      results: {
        chaptersGet: overrides.chaptersGet ?? (async () => ({ meetingId: MEETING_1, draft: [], published: [], draftVersion: '' })),
        chaptersSave: overrides.chaptersSave ?? (async () => ({ meetingId: MEETING_1, chapters: 1 })),
        chaptersStatus: overrides.chaptersStatus ?? (async () => ({ meetingId: MEETING_1, enabled: true, reason: null })),
        chaptersRun: overrides.chaptersRun ?? (async () => ({ meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null })),
        chaptersCopy: overrides.chaptersCopy ?? (async () => ({ meetingId: MEETING_1, chapters: 2, dropped: 0 })),
        notesGet: overrides.notesGet ?? (async () => ({ meetingId: MEETING_1, body: '', updatedAt: null })),
        notesSave: overrides.notesSave ?? (async () => ({ meetingId: MEETING_1, saved: true, updatedAt: '2026-12-17T10:00:00.000Z' })),
      },
      decisions: {
        list: overrides.decisionsList ?? (async () => ({
          rows: [],
          hasMore: false,
          series: [],
          deals: [],
          projects: [],
          dealOptions: [],
          projectOptions: [],
        })),
      },
      series: {
        contextHistory: overrides.contextHistory ?? (async () => ({
          meetingId: MEETING_1,
          scopes: [],
          meetings: [],
          hasMore: false,
          totalDecisions: 0,
          totalOpenItems: 0,
        })),
      },
    },
  } as unknown as LudyClient;
}

describe('Slice 3n contract schema & constant alignment (#9658)', () => {
  it('matches @ludy/kernel-contract constants, chapterTitleProblem, and payload schemas', async () => {
    const contract = await loadContract();

    expect(CHAPTERS_MAX).toBe(contract.CHAPTERS_MAX);
    expect(CHAPTER_TITLE_MAX).toBe(contract.CHAPTER_TITLE_MAX);
    expect(CHAPTER_SECOND_MAX).toBe(contract.CHAPTER_SECOND_MAX);
    expect(DECISIONS_PAGE_DEFAULT).toBe(contract.DECISIONS_PAGE_DEFAULT);
    expect(DECISIONS_PAGE_MAX).toBe(contract.DECISIONS_PAGE_MAX);
    expect(DECISIONS_OFFSET_MAX).toBe(contract.DECISIONS_OFFSET_MAX);
    expect(DECISIONS_WORDS_MAX).toBe(contract.DECISIONS_WORDS_MAX);
    expect(CONTEXT_HISTORY_MEETINGS_MAX).toBe(contract.CONTEXT_HISTORY_MEETINGS_MAX);
    expect(CONTEXT_HISTORY_DECISIONS_MAX).toBe(contract.CONTEXT_HISTORY_DECISIONS_MAX);
    expect(SERIES_ITEMS_MAX).toBe(contract.SERIES_ITEMS_MAX);

    const sampleTitles = [
      '',
      '   ',
      'Thống nhất giá Q4',
      'a'.repeat(80),
      'a'.repeat(81),
      'Line 1\nLine 2',
      'Line\u2028Break',
      'Hidden\u200bChar',
      'Bidi\u202eOverride',
      'Combining\u034fJoiner',
      'Email an@example.com',
      'Phone 0901-234-567',
      'Code 1234 5678',
      'Sprint 2026 review',
      'Kickoff 🚀 mục tiêu',
    ];
    for (const raw of sampleTitles) {
      expect(validateChapterTitle(raw), `title=${JSON.stringify(raw)}`).toBe(
        contract.chapterTitleProblem(raw.trim()),
      );
    }

    const builtChapters = buildChaptersSavePayload({
      meetingId: MEETING_1,
      rows: [
        { title: 'Chốt giá', startSeconds: 120 },
        { title: 'Mở đầu', startSeconds: 0 },
      ],
      basedOn: '2:2026-12-17T08:00:00.000Z',
    });
    expect(builtChapters.ok).toBe(true);
    if (builtChapters.ok) {
      expect(contract.zChaptersSave.safeParse(builtChapters.payload).success).toBe(true);
    }

    const builtDecisions = buildDecisionRegisterInput({
      q: 'chốt giá Q4',
      seriesId: SERIES_1,
      dealId: DEAL_1,
      projectId: PROJECT_1,
      limit: 20,
      offset: 40,
    });
    expect(contract.zDecisionRegisterInput.safeParse(builtDecisions).success).toBe(true);
    expect(contract.zMeetingContextHistoryInput.safeParse({ meetingId: MEETING_1 }).success).toBe(true);
  });
});

describe('Slice 3n chapters visibility, manual editing, optimistic lock, and Vy auto-chapters', () => {
  it('enforces published-vs-draft visibility strictly for non-recorders and viewers', async () => {
    const serverPayload: MeetingChapters = {
      meetingId: MEETING_1,
      published: [{ id: CHAPTER_1, position: 1, title: 'Mở đầu', startSeconds: 0, tainted: false }],
      draft: [{ id: CHAPTER_2, position: 1, title: 'Bản nháp bí mật', startSeconds: 30, tainted: true }],
      draftVersion: '1:2026-12-17T09:00:00.000Z',
    };

    const readerVisible = selectVisibleMeetingChapters(serverPayload, { isRecorder: false, role: 'member' });
    expect(readerVisible.published).toHaveLength(1);
    expect(readerVisible.draft).toEqual([]);
    expect(readerVisible.draftVersion).toBeUndefined();
    expect(readerVisible.unreadDraftIds).toEqual([]);
    expect(readerVisible.hasModelDraft).toBe(false);

    const viewerVisible = selectVisibleMeetingChapters(serverPayload, { isRecorder: true, role: 'viewer' });
    expect(viewerVisible.published).toEqual([]);
    expect(viewerVisible.draft).toEqual([]);

    const recorderVisible = selectVisibleMeetingChapters(serverPayload, { isRecorder: true, role: 'member' });
    expect(recorderVisible.draft).toHaveLength(1);
    expect(recorderVisible.draftVersion).toBe('1:2026-12-17T09:00:00.000Z');
    expect(recorderVisible.unreadDraftIds).toEqual([CHAPTER_2]);
    expect(recorderVisible.hasModelDraft).toBe(true);

    // loadMeetingChapters also strips draft/draftVersion defensively for non-recorders
    const client = makeFakeClient({ chaptersGet: async () => serverPayload });
    const readerOut = await loadMeetingChapters(
      { client },
      { meetingId: MEETING_1, isRecorder: false, role: 'member' },
    );
    expect(readerOut.ok).toBe(true);
    if (readerOut.ok) {
      expect(readerOut.value.published).toHaveLength(1);
      expect(readerOut.value.draft).toEqual([]);
      expect(readerOut.value.draftVersion).toBeUndefined();
    }

    // Viewers never hit the network (kernel ROLES excludes viewer)
    let called = false;
    const viewerClient = makeFakeClient({
      chaptersGet: async () => {
        called = true;
        return serverPayload;
      },
    });
    const viewerOut = await loadMeetingChapters(
      { client: viewerClient },
      { meetingId: MEETING_1, isRecorder: false, role: 'viewer' },
    );
    expect(viewerOut).toEqual({ ok: false, reason: 'viewer' });
    expect(called).toBe(false);

    expect(canViewMeetingChapters({ role: 'member' })).toBe(true);
    expect(canViewMeetingChapters({ role: 'viewer' })).toBe(false);
    expect(canEditMeetingChapters({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canEditMeetingChapters({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canEditMeetingChapters({ isRecorder: true, role: 'member', isReadOnly: true })).toBe(false);
    expect(canEditMeetingChapters({ isRecorder: true, role: 'member' })).toBe(true);
  });

  it('extracts surrogate-safe anchor options and reorders rows preserving persistent timestamp order', () => {
    const emojiSnippet = `${'🎉'.repeat(58)}🔥🚀✨`;
    const anchors = buildChapterAnchorOptions([
      { startSeconds: 65.8, text: 'Phần hai bàn về giá' },
      { startSeconds: 0.4, text: emojiSnippet },
      { startSeconds: 0.9, text: 'Dòng trùng giây 0' },
      { startSeconds: -5, text: 'Invalid negative' },
    ]);
    expect(anchors.map((a) => a.second)).toEqual([0, 65]);
    expect(anchors[0]?.clock).toBe('00:00');
    expect(anchors[1]?.clock).toBe('01:05');
    // Must never leave a lone UTF-16 surrogate
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(anchors[0]?.snippet ?? '')).toBe(false);

    const rows = chaptersToDraftRows([
      { id: CHAPTER_1, position: 1, title: 'Mở đầu', startSeconds: 0, tainted: false },
      { id: CHAPTER_2, position: 2, title: 'Báo giá', startSeconds: 120, tainted: true },
    ]);
    const movedUp = reorderChapterDraftRows(rows, 1, 'up');
    expect(movedUp.map((r) => [r.title, r.startSeconds, r.tainted])).toEqual([
      ['Báo giá', 0, true],
      ['Mở đầu', 120, false],
    ]);

    const movedBack = reorderChapterDraftRows(movedUp, 0, 'down');
    expect(movedBack.map((r) => [r.title, r.startSeconds])).toEqual([
      ['Mở đầu', 0],
      ['Báo giá', 120],
    ]);

    // Out-of-order rows also persist cleanly in chronological timestamp order after reorder
    const outOfOrder = [
      { key: 'a', title: 'Báo giá', startSeconds: 120, tainted: false },
      { key: 'b', title: 'Mở đầu', startSeconds: 0, tainted: false },
    ];
    expect(reorderChapterDraftRows(outOfOrder, 1, 'up').map((r) => [r.title, r.startSeconds])).toEqual([
      ['Mở đầu', 0],
      ['Báo giá', 120],
    ]);
    expect(reorderChapterDraftRows(outOfOrder, 0, 'down').map((r) => [r.title, r.startSeconds])).toEqual([
      ['Mở đầu', 0],
      ['Báo giá', 120],
    ]);

    // Unset anchor swaps array order without fabricating timestamps
    const withUnset = [
      { key: 'a', title: 'A', startSeconds: 10, tainted: false },
      { key: 'b', title: 'B', startSeconds: null, tainted: false },
    ];
    expect(reorderChapterDraftRows(withUnset, 1, 'up').map((r) => [r.key, r.startSeconds])).toEqual([
      ['b', null],
      ['a', 10],
    ]);

    // Fractional-second anchor matching: chapter at 10s matches segment starting at 10.6s,
    // NOT preceding segment spanning [0.0..10.4]
    const fractionalSegments = [
      { startSeconds: 0.0, endSeconds: 10.4 },
      { startSeconds: 10.6, endSeconds: 20.0 },
      { startSeconds: 25.2, endSeconds: 30.0 },
    ];
    expect(findChapterTranscriptSegmentIndex(fractionalSegments, 10)).toBe(1);
    expect(findChapterTranscriptSegmentIndex(fractionalSegments, 25)).toBe(2);
    expect(findChapterTranscriptSegmentIndex(fractionalSegments, 15)).toBe(1);
    expect(findChapterTranscriptSegmentIndex(fractionalSegments, 22)).toBe(2);
  });

  it('validates chapter save payloads, enforces basedOn optimistic lock, and handles DRAFT_STALE', async () => {
    const anchors = new Set([0, 60, 120]);

    expect(
      buildChaptersSavePayload({
        meetingId: MEETING_1,
        rows: [{ title: '   ', startSeconds: 0 }],
        validAnchors: anchors,
      }),
    ).toEqual({ ok: false, reason: 'chapter-title-empty' });

    expect(
      buildChaptersSavePayload({
        meetingId: MEETING_1,
        rows: [{ title: 'Gọi 0901234567', startSeconds: 0 }],
        validAnchors: anchors,
      }),
    ).toEqual({ ok: false, reason: 'chapter-title-contact' });

    expect(
      buildChaptersSavePayload({
        meetingId: MEETING_1,
        rows: [{ title: 'Mục 1', startSeconds: 45 }],
        validAnchors: anchors,
      }),
    ).toEqual({ ok: false, reason: 'chapter-not-anchored' });

    expect(
      buildChaptersSavePayload({
        meetingId: MEETING_1,
        rows: [
          { title: 'Mục 1', startSeconds: 60 },
          { title: 'Mục 2', startSeconds: 60 },
        ],
        validAnchors: anchors,
      }),
    ).toEqual({ ok: false, reason: 'chapter-duplicate-second' });

    // Empty rows clears draft cleanly
    const clearBuilt = buildChaptersSavePayload({
      meetingId: MEETING_1,
      rows: [],
      basedOn: '1:2026-12-17T09:00:00.000Z',
    });
    expect(clearBuilt).toEqual({
      ok: true,
      payload: {
        meetingId: MEETING_1,
        chapters: [],
        basedOn: '1:2026-12-17T09:00:00.000Z',
      },
    });

    // Non-recorder cannot save
    const nonRecOut = await saveMeetingChapters(
      { client: makeFakeClient() },
      { meetingId: MEETING_1, rows: [], isRecorder: false, role: 'owner' },
    );
    expect(nonRecOut).toEqual({ ok: false, reason: 'auth' });

    // DRAFT_STALE (409) maps to 'stale'
    const staleClient = makeFakeClient({
      chaptersSave: async () => {
        throw { code: 'DRAFT_STALE', status: 409 };
      },
    });
    const staleOut = await saveMeetingChapters(
      { client: staleClient },
      {
        meetingId: MEETING_1,
        rows: [{ title: 'Mở đầu', startSeconds: 0 }],
        basedOn: '1:2026-12-17T09:00:00.000Z',
        isRecorder: true,
        role: 'member',
        validAnchors: anchors,
      },
    );
    expect(staleOut).toEqual({ ok: false, reason: 'stale', code: 'DRAFT_STALE' });
  });

  it('guards Vy auto-chapters tainted preview & explicit copy and maps all refusal/error codes', async () => {
    expect(
      canRunVyChapters({
        isRecorder: true,
        role: 'member',
        aiEnabled: false,
        statusEnabled: true,
        hasTranscript: true,
      }),
    ).toBe(false);
    expect(
      canRunVyChapters({
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
        statusEnabled: true,
        hasTranscript: false,
      }),
    ).toBe(false);
    expect(
      canRunVyChapters({
        isRecorder: false,
        role: 'owner',
        aiEnabled: true,
        statusEnabled: true,
        hasTranscript: true,
      }),
    ).toBe(false);
    expect(
      canRunVyChapters({
        isRecorder: true,
        role: 'member',
        aiEnabled: true,
        statusEnabled: true,
        hasTranscript: true,
      }),
    ).toBe(true);

    // AI off short-circuits status without hitting network
    let statusCalled = false;
    const statusClient = makeFakeClient({
      chaptersStatus: async () => {
        statusCalled = true;
        return { meetingId: MEETING_1, enabled: true, reason: null };
      },
    });
    const aiOffStatus = await loadMeetingChaptersStatus(
      { client: statusClient },
      { meetingId: MEETING_1, isRecorder: true, role: 'member', aiEnabled: false },
    );
    expect(aiOffStatus).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, enabled: false, reason: 'off' },
    });
    expect(statusCalled).toBe(false);

    // Running Vy chapters NEVER calls chaptersCopy automatically
    let copyCalled = false;
    const runClient = makeFakeClient({
      chaptersRun: async () => ({ meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null }),
      chaptersCopy: async () => {
        copyCalled = true;
        return { meetingId: MEETING_1, chapters: 3, dropped: 1 };
      },
    });
    const runOut = await runMeetingChaptersWithVy(
      { client: runClient },
      { meetingId: MEETING_1, isRecorder: true, role: 'member', aiEnabled: true, hasTranscript: true },
    );
    expect(runOut).toEqual({
      ok: true,
      value: { meetingId: MEETING_1, runId: RUN_1, state: 'ready', errorCode: null },
    });
    expect(copyCalled).toBe(false);

    // Explicit copy calls chaptersCopy and surfaces conflicts cleanly
    const copyOut = await copyMeetingVyChaptersToDraft(
      { client: runClient },
      { meetingId: MEETING_1, runId: RUN_1, isRecorder: true, role: 'member', aiEnabled: true },
    );
    expect(copyOut).toEqual({ ok: true, value: { meetingId: MEETING_1, chapters: 3, dropped: 1 } });
    expect(copyCalled).toBe(true);

    for (const [code, reason] of [
      ['CHAPTERS_STALE', 'chapters-stale'],
      ['CHAPTERS_ALREADY_COPIED', 'chapters-already-copied'],
      ['DRAFT_CHAPTERS_EXIST', 'draft-chapters-exist'],
      ['CHAPTER_NOT_ANCHORED', 'chapter-not-anchored'],
      ['CHAPTER_DUPLICATE_SECOND', 'chapter-duplicate-second'],
    ] as const) {
      const errClient = makeFakeClient({
        chaptersCopy: async () => {
          throw { code, status: 409 };
        },
      });
      const out = await copyMeetingVyChaptersToDraft(
        { client: errClient },
        { meetingId: MEETING_1, runId: RUN_1, isRecorder: true, role: 'member', aiEnabled: true },
      );
      expect(out).toEqual({ ok: false, reason, code });
      expect(safeMeetingErrorKey(reason)).toContain('meetings.detail.chapters.error.');
    }

    expect(mapVyChaptersErrorCode('CHAPTERS_TIMEOUT')).toBe('meetings.detail.chapters.vy.codes.CHAPTERS_TIMEOUT');
    expect(mapVyChaptersErrorCode('AI_BUDGET_EXHAUSTED')).toBe('meetings.detail.chapters.vy.codes.AI_BUDGET_EXHAUSTED');
    expect(mapVyChaptersErrorCode('UNKNOWN_CODE')).toBe('meetings.detail.chapters.vy.codes.default');
  });
});

describe('Slice 3n Decision Register search, filters, pagination, and guards', () => {
  it('normalizes search safely without splitting UTF-16 surrogates and enforces bounds', () => {
    expect(normalizeDecisionSearchQuery(null)).toBe('');
    expect(normalizeDecisionSearchQuery(123)).toBe('');
    expect(normalizeDecisionSearchQuery('  chốt\u0000 giá  ')).toBe('chốt giá');

    // Place a 2-code-unit emoji right across the 200-code-unit boundary (index 199..200)
    const atBoundary = `${'a'.repeat(199)}🚀tail`;
    const sliced = normalizeDecisionSearchQuery(atBoundary);
    expect(sliced.length).toBe(199);
    expect(sliced).toBe('a'.repeat(199));
    expect(sliceSurrogateSafe(atBoundary, DECISION_SEARCH_MAX)).toBe('a'.repeat(199));
    expect(truncateCodePoints('Hello 🚀🔥✨', 7)).toBe('Hello 🚀...');

    expect(countDecisionSearchWords('một hai ba bốn năm sáu bảy tám chín')).toBe(9);
    expect(countDecisionSearchWords('giá giá tiến độ')).toBe(3);

    const payload = buildDecisionRegisterInput({
      q: '  chốt giá  ',
      seriesId: SERIES_1,
      dealId: 'not-a-uuid',
      projectId: PROJECT_1,
      limit: 999,
      offset: 2000,
    });
    expect(payload).toEqual({
      q: 'chốt giá',
      seriesId: SERIES_1,
      projectId: PROJECT_1,
      limit: DECISIONS_PAGE_MAX,
      offset: DECISIONS_OFFSET_MAX,
    });
  });

  it('merges decision pages, resolves series + rowSeries titles, caps offset, and guards viewer/offline/auth', async () => {
    const page1: DecisionRegister = {
      rows: [
        {
          meetingId: MEETING_1,
          meetingTitle: 'Họp chốt giá Q4',
          heldAt: '2026-12-16T09:00:00.000Z',
          heldOn: '2026-12-16',
          seriesId: SERIES_1,
          position: 1,
          text: 'Chốt chiết khấu 10% cho gói năm.',
        },
        {
          meetingId: MEETING_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-10T09:00:00.000Z',
          heldOn: '2026-12-10',
          seriesId: SERIES_2,
          position: 1,
          text: 'Chuyển lịch golive sang thứ Hai.',
        },
      ],
      hasMore: true,
      series: [{ seriesId: SERIES_1, title: 'Chuỗi kinh doanh Q4', meetings: 3 }],
      rowSeries: [{ seriesId: SERIES_2, title: 'Chuỗi dự án cũ', meetings: 1 }],
      deals: [DEAL_1],
      projects: [PROJECT_1],
      dealOptions: [{ id: DEAL_1, name: 'Gói Enterprise (ACME)' }],
      projectOptions: [{ id: PROJECT_1, name: 'Triển khai ERP' }],
    };

    const page2: DecisionRegister = {
      ...page1,
      rows: [
        page1.rows[1]!,
        {
          meetingId: MEETING_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-10T09:00:00.000Z',
          heldOn: '2026-12-10',
          seriesId: null,
          position: 2,
          text: 'Bàn giao tài liệu hướng dẫn trước thứ Sáu.',
        },
      ],
      hasMore: false,
    };

    const merged = mergeDecisionPages([page1, page2]);
    expect(merged.map((r) => `${r.meetingId}:${r.position}`)).toEqual([
      `${MEETING_1}:1`,
      `${MEETING_2}:1`,
      `${MEETING_2}:2`,
    ]);

    const seriesMap = buildDecisionSeriesTitleMap([page1, page2]);
    expect(seriesMap.get(SERIES_1)).toBe('Chuỗi kinh doanh Q4');
    expect(seriesMap.get(SERIES_2)).toBe('Chuỗi dự án cũ');

    expect(nextDecisionsOffset(0, page1)).toBe(2);
    expect(nextDecisionsOffset(DECISIONS_OFFSET_MAX, page1)).toBeUndefined();
    expect(nextDecisionsOffset(2, page2)).toBeUndefined();

    expect(canViewDecisionRegister({ role: 'member' })).toBe(true);
    expect(canViewDecisionRegister({ role: 'viewer' })).toBe(false);
    expect(canShowDecisionsSubTabView({ subTab: 'decisions', isBlocked: false })).toBe(true);
    expect(canShowDecisionsSubTabView({ subTab: 'decisions', isBlocked: true })).toBe(false);
    expect(canShowDecisionsSubTabView({ subTab: 'meetings', isBlocked: false })).toBe(false);

    // Viewer & offline blocked before network call
    let called = false;
    const client = makeFakeClient({
      decisionsList: async () => {
        called = true;
        return page1;
      },
    });
    expect(await loadDecisionRegister({ client }, { role: 'viewer', q: 'giá' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await loadDecisionRegister({ client, isOffline: true }, { role: 'member', q: 'giá' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(called).toBe(false);

    // Step-up / auth errors route to onKernelError
    const kernelErrors: unknown[] = [];
    const stepUpClient = makeFakeClient({
      decisionsList: async () => {
        throw { code: 'STEP_UP_REQUIRED', status: 403 };
      },
    });
    const stepUpOut = await loadDecisionRegister(
      { client: stepUpClient, onKernelError: (err) => kernelErrors.push(err) },
      { role: 'member' },
    );
    expect(stepUpOut).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(kernelErrors).toHaveLength(1);
  });
});

describe('Slice 3n Prior Context History & safe rough-notes append', () => {
  it('filters scopes, summarizes visible counts excluding taskHidden, and resolves assignees', () => {
    const scopeProject = { kind: 'project' as const, targetId: PROJECT_1, label: 'ERP Phase 1' };
    const scopeParty = { kind: 'party' as const, targetId: PARTY_1, label: 'Công ty ACME' };
    const scopeUnused = { kind: 'deal' as const, targetId: DEAL_1, label: 'Deal chưa có họp trước' };

    const meetings: MeetingContextHistoryMeeting[] = [
      {
        meetingId: MEETING_2,
        title: 'Khởi động dự án ERP',
        startedAt: '2026-12-10T08:00:00.000Z',
        matchedScopes: [scopeProject, scopeParty],
        decisions: ['Chốt phạm vi module kho trước 20/12.'],
        openItems: [
          {
            id: ITEM_1,
            title: 'Gửi danh sách tài khoản test',
            who: 'An',
            whoUserId: USER_MEMBER,
            when: '2026-12-18',
            whenDate: '2026-12-18',
            due: '2026-12-18',
            assigned: true,
            taskStatus: 'in_progress',
            assigneeSeat: 'PM',
            taskHidden: false,
          },
          {
            id: ITEM_2,
            title: 'Việc riêng bị ẩn theo quyền',
            who: 'Bình',
            whoUserId: null,
            when: '',
            whenDate: null,
            due: null,
            assigned: true,
            taskStatus: null,
            assigneeSeat: null,
            taskHidden: true,
          },
        ],
      },
    ];

    const activeScopes = activeContextHistoryScopes([scopeProject, scopeParty, scopeUnused], meetings);
    expect(activeScopes.map(contextScopeFilterKey)).toEqual([
      `project:${PROJECT_1}`,
      `party:${PARTY_1}`,
    ]);
    expect(filterContextHistoryMeetings(meetings, `project:${PROJECT_1}`)).toHaveLength(1);
    expect(filterContextHistoryMeetings(meetings, `deal:${DEAL_1}`)).toHaveLength(0);

    // taskHidden item is excluded from visible openItems count (parity with Web)
    expect(summarizeContextHistoryMeetings(meetings)).toEqual({
      meetings: 1,
      decisions: 1,
      openItems: 1,
    });

    expect(formatContextScopeChipLabel(scopeProject, 'Dự án')).toBe('Dự án: ERP Phase 1');
    expect(formatContextScopeChipLabel({ kind: 'party', label: null }, 'Khách hàng')).toBe('Khách hàng');

    const orgMembers: OrgMemberSummary[] = [
      {
        userId: USER_MEMBER,
        displayName: 'Nguyễn An',
        email: 'an@example.test',
        role: 'member',
      },
    ];
    expect(resolveContextHistoryAssignee(meetings[0]!.openItems[0]!, orgMembers)).toBe('Nguyễn An');
    expect(
      resolveContextHistoryAssignee(meetings[0]!.openItems[0]!, [
        { userId: USER_MEMBER, displayName: null, email: 'an@example.test', role: 'member' },
      ]),
    ).toBe('an@example.test');
    expect(resolveContextHistoryAssignee(meetings[0]!.openItems[1]!, orgMembers)).toBe('Bình');
    expect(contextHistoryTaskStatusLabelKey('todo')).toBe('meetings.detail.contextHistory.status.todo');
    expect(contextHistoryTaskStatusLabelKey('in_progress')).toBe('meetings.detail.contextHistory.status.in_progress');
    expect(contextHistoryTaskStatusLabelKey('waiting')).toBe('meetings.detail.contextHistory.status.waiting');
    expect(contextHistoryTaskStatusLabelKey('in_review')).toBe('meetings.detail.contextHistory.status.in_review');
    expect(contextHistoryTaskStatusLabelKey('unknown')).toBeNull();
  });

  it('formats note lines and safely appends to rough notes with basedOn lock, idempotency, and limit guard', async () => {
    expect(formatContextHistoryNoteLine('  Gửi báo giá\n  bản mới  ', '  An  ')).toBe('- Gửi báo giá bản mới (An)');
    expect(formatContextHistoryNoteLine('Chốt lịch giao hàng', null)).toBe('- Chốt lịch giao hàng');
    expect(formatContextHistoryNoteLine(undefined)).toBe('');

    expect(appendNoteLineToBody('', '- Chốt giá')).toEqual({ status: 'appended', body: '- Chốt giá' });
    expect(appendNoteLineToBody('- Ý 1\n', '- Chốt giá')).toEqual({
      status: 'appended',
      body: '- Ý 1\n- Chốt giá',
    });
    // Duplicate line is idempotent
    expect(appendNoteLineToBody('- Ý 1\n- Chốt giá', '- Chốt giá')).toEqual({
      status: 'duplicate',
      body: '- Ý 1\n- Chốt giá',
    });
    // Over NOTES_BODY_MAX returns too-long without truncating
    expect(appendNoteLineToBody('a'.repeat(NOTES_BODY_MAX), '- Quá giới hạn')).toEqual({
      status: 'too-long',
    });

    // End-to-end append action: calls notesGet then notesSave with basedOn
    let savedPayload: unknown = null;
    const appendClient = makeFakeClient({
      notesGet: async () => ({
        meetingId: MEETING_1,
        body: '- Ghi chú cũ',
        updatedAt: '2026-12-17T08:30:00.000Z',
      }),
      notesSave: async (input) => {
        savedPayload = input;
        return { meetingId: MEETING_1, saved: true, updatedAt: '2026-12-17T08:31:00.000Z' };
      },
    });

    const okOut = await appendContextHistoryItemToNotes(
      { client: appendClient },
      { meetingId: MEETING_1, line: '- Chốt giá (An)', isRecorder: true, role: 'member' },
    );
    expect(okOut).toEqual({
      ok: true,
      value: {
        meetingId: MEETING_1,
        body: '- Ghi chú cũ\n- Chốt giá (An)',
        updatedAt: '2026-12-17T08:31:00.000Z',
        alreadyPresent: false,
      },
    });
    expect(savedPayload).toEqual({
      meetingId: MEETING_1,
      body: '- Ghi chú cũ\n- Chốt giá (An)',
      basedOn: '2026-12-17T08:30:00.000Z',
    });

    // Duplicate line skips notesSave cleanly
    let duplicateSaveCalled = false;
    const dupClient = makeFakeClient({
      notesGet: async () => ({
        meetingId: MEETING_1,
        body: '- Chốt giá (An)',
        updatedAt: '2026-12-17T08:31:00.000Z',
      }),
      notesSave: async () => {
        duplicateSaveCalled = true;
        return { meetingId: MEETING_1, saved: true, updatedAt: '2026-12-17T08:32:00.000Z' };
      },
    });
    const dupOut = await appendContextHistoryItemToNotes(
      { client: dupClient },
      { meetingId: MEETING_1, line: '- Chốt giá (An)', isRecorder: true, role: 'member' },
    );
    expect(dupOut).toEqual({
      ok: true,
      value: {
        meetingId: MEETING_1,
        body: '- Chốt giá (An)',
        updatedAt: '2026-12-17T08:31:00.000Z',
        alreadyPresent: true,
      },
    });
    expect(duplicateSaveCalled).toBe(false);

    // Non-recorder, viewer, and offline guards
    expect(canViewContextHistory({ role: 'viewer' })).toBe(false);
    expect(canViewContextHistory({ role: 'member' })).toBe(true);
    expect(canAppendContextHistoryToNotes({ isRecorder: false, role: 'owner' })).toBe(false);
    expect(canAppendContextHistoryToNotes({ isRecorder: true, role: 'viewer' })).toBe(false);
    expect(canAppendContextHistoryToNotes({ isRecorder: true, role: 'member', isReadOnly: true })).toBe(false);
    expect(
      await appendContextHistoryItemToNotes(
        { client: appendClient },
        { meetingId: MEETING_1, line: '- Line', isRecorder: false, role: 'owner' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(await loadMeetingContextHistory({ client: appendClient }, { meetingId: MEETING_1, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });

    // Concurrent edit returns notes-stale
    const staleNotesClient = makeFakeClient({
      notesGet: async () => ({ meetingId: MEETING_1, body: '', updatedAt: null }),
      notesSave: async () => {
        throw { code: 'NOTES_STALE', status: 409 };
      },
    });
    expect(
      await appendContextHistoryItemToNotes(
        { client: staleNotesClient },
        { meetingId: MEETING_1, line: '- Mới', isRecorder: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'notes-stale', code: 'NOTES_STALE' });
  });
});

describe('Slice 3n tenant query eviction, i18n parity, and source hygiene/a11y', () => {
  it('evicts chapters, chapters-status, decisions, and context-history on not-found/delete/revoke with cross-tenant isolation', () => {
    const qc = new QueryClient();
    const keys = {
      m1Chapters: ['meetings', 'chapters', SERVER, ORG_A, USER_RECORDER, MEETING_1],
      m1ChaptersStatus: ['meetings', 'chapters-status', SERVER, ORG_A, USER_RECORDER, MEETING_1],
      m1ContextHistory: ['meetings', 'context-history', SERVER, ORG_A, USER_RECORDER, MEETING_1],
      m2Chapters: ['meetings', 'chapters', SERVER, ORG_A, USER_RECORDER, MEETING_2],
      m2ChaptersStatus: ['meetings', 'chapters-status', SERVER, ORG_A, USER_RECORDER, MEETING_2],
      m2ContextHistory: ['meetings', 'context-history', SERVER, ORG_A, USER_RECORDER, MEETING_2],
      orgADecisions: ['meetings', 'decisions', SERVER, ORG_A, USER_RECORDER, 'giá', '', '', ''],
      orgBChapters: ['meetings', 'chapters', SERVER, ORG_B, USER_RECORDER, MEETING_1],
      orgBDecisions: ['meetings', 'decisions', SERVER, ORG_B, USER_RECORDER, '', '', '', ''],
      orgBContextHistory: ['meetings', 'context-history', SERVER, ORG_B, USER_RECORDER, MEETING_1],
      otherServerChapters: ['meetings', 'chapters', OTHER_SERVER, ORG_A, USER_RECORDER, MEETING_1],
    } as const;

    for (const key of Object.values(keys)) {
      qc.setQueryData(key, { ok: true } as unknown as MeetingContextHistory);
    }

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });

    expect(qc.getQueryData(keys.m1Chapters)).toBeUndefined();
    expect(qc.getQueryData(keys.m1ChaptersStatus)).toBeUndefined();
    expect(qc.getQueryData(keys.m1ContextHistory)).toBeUndefined();
    expect(qc.getQueryData(keys.m2ContextHistory)).toBeUndefined();
    expect(qc.getQueryData(keys.orgADecisions)).toBeUndefined();

    // Unrelated meeting chapters in same org and all queries in other orgs/servers stay intact
    expect(qc.getQueryData(keys.m2Chapters)).toBeDefined();
    expect(qc.getQueryData(keys.m2ChaptersStatus)).toBeDefined();
    expect(qc.getQueryData(keys.orgBChapters)).toBeDefined();
    expect(qc.getQueryData(keys.orgBDecisions)).toBeDefined();
    expect(qc.getQueryData(keys.orgBContextHistory)).toBeDefined();
    expect(qc.getQueryData(keys.otherServerChapters)).toBeDefined();

    // Delete evicts MEETING_2 chapters as well
    evictDeletedMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    expect(qc.getQueryData(keys.m2Chapters)).toBeUndefined();
    expect(qc.getQueryData(keys.m2ChaptersStatus)).toBeUndefined();

    // Revoke clears entire org B while preserving otherServer
    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_B });
    expect(qc.getQueryData(keys.orgBChapters)).toBeUndefined();
    expect(qc.getQueryData(keys.orgBDecisions)).toBeUndefined();
    expect(qc.getQueryData(keys.orgBContextHistory)).toBeUndefined();
    expect(qc.getQueryData(keys.otherServerChapters)).toBeDefined();
  });

  it('maintains bilingual VI/EN parity and mobile hygiene/a11y invariants across new Slice 3n files', () => {
    const sliceKeys = Object.keys(MESSAGES.vi).filter(
      (k) =>
        k === 'meetings.tabs.decisions' ||
        k.startsWith('meetings.decisions.') ||
        k.startsWith('meetings.detail.chapters.') ||
        k.startsWith('meetings.detail.contextHistory.'),
    );
    expect(sliceKeys.length).toBeGreaterThan(80);
    for (const key of sliceKeys) {
      const viVal = (MESSAGES.vi as Record<string, string>)[key] ?? '';
      const enVal = (MESSAGES.en as Record<string, string>)[key] ?? '';
      expect(viVal.trim().length, `vi.${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en.${key}`).toBeGreaterThan(0);
      expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
      expect(viVal, `vi.${key}`).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }

    const newFiles = [
      'src/screens/meetings/MeetingChaptersCard.tsx',
      'src/screens/meetings/MeetingContextHistoryCard.tsx',
      'src/screens/meetings/DecisionsView.tsx',
    ];
    for (const rel of newFiles) {
      const text = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(text, rel).not.toMatch(/[—–]/);
      expect(text, rel).not.toMatch(/@ludy\/kernel-contract/);
      expect(text, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(text, rel).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
      expect(text, rel).toMatch(/accessibilityRole/);
      expect(text, rel).toMatch(/accessibilityLabel/);
      expect(text, rel).toMatch(/isSameTenantSessionEpoch/);
      expect(text, rel).toMatch(/minHeight:\s*48/);
    }

    // MeetingDetailScreen keys both new cards by (serverUrl, orgSlug, userId, meetingId)
    const detailText = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'), 'utf8');
    expect(detailText).toContain('key={`chapters:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');
    expect(detailText).toContain('key={`context-history:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');

    // MeetingsListScreen wires Decisions tab and DecisionsView
    const listText = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'), 'utf8');
    expect(listText).toContain("t('meetings.tabs.decisions')");
    expect(listText).toContain('key={`decisions:${serverUrl}:${orgSlug}:${userId ?? \'\'}`}');
  });
});
