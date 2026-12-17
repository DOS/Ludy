// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3p (#9695, Refs #4889):
// draft transcript line correction (`meetings.transcript.correct`), lazy deterministic pre-publish
// PII redaction review (`meetings.transcript.redactCandidates` & `meetings.transcript.redact`),
// selection & grouping helpers within REDACTION_SELECTIONS_MAX, error recovery, offline cache
// eviction + React Query invalidation, contract alignment, i18n parity, and security/a11y hygiene.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  correctDraftTranscriptSegment,
  loadMeetingRedactionCandidates,
  redactMeetingDraft,
} from '../src/screens/meetings/actions.ts';
import { createMeetingsCache } from '../src/screens/meetings/cache.ts';
import {
  buildPreparedRedactionGroups,
  buildRedactionCandidateExcerpt,
  buildRedactionPayload,
  buildTranscriptCorrectPayload,
  canCorrectDraftTranscriptSegment,
  canReviewMeetingRedaction,
  clearRevokedMeetingsQueries,
  defaultRedactionSelectedKeys,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  groupRedactionCandidatesBySurface,
  invalidateMeetingQueriesAfterRedaction,
  invalidateMeetingQueriesAfterTranscriptCorrect,
  isRedactionReloadableReason,
  REDACTION_CANDIDATES_MAX,
  REDACTION_KINDS,
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  REDACTION_SURFACE_ORDER,
  REDACTION_SURFACES,
  REDACTION_TASK_LINKS_MAX,
  redactionCandidateKey,
  redactionKindLabelKey,
  redactionSurfaceLabelKey,
  resolveRedactionCandidateSource,
  safeMeetingErrorKey,
  sanitizeRedactedResult,
  sanitizeRedactionCandidatesResponse,
  syncRedactionSelectedKeys,
  toggleRedactionCandidateKey,
  toggleRedactionSurfaceGroup,
  TRANSCRIPT_SPEAKER_MAX,
  TRANSCRIPT_TEXT_MAX,
  type MeetingDetail,
  type MeetingRedactionCandidate,
  type MeetingResults,
} from '../src/screens/meetings/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SEGMENT_1 = '00000000-0000-4000-8000-000000000301';
const RESULT_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_1 = '00000000-0000-4000-8000-000000000501';
const CHAPTER_1 = '00000000-0000-4000-8000-000000000601';
const TASK_1 = '00000000-0000-4000-8000-000000000701';

interface SafeParseResult {
  success: boolean;
}
interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}
interface ContractExports {
  TRANSCRIPT_TEXT_MAX: number;
  TRANSCRIPT_SPEAKER_MAX: number;
  REDACTION_KINDS: readonly string[];
  REDACTION_MARK_BY_KIND: Record<string, string>;
  REDACTION_SURFACES: readonly string[];
  REDACTION_CANDIDATES_MAX: number;
  REDACTION_SELECTIONS_MAX: number;
  REDACTION_TASK_LINKS_MAX: number;
  zTranscriptCorrect: ContractSchema;
  zTranscriptCorrected: ContractSchema;
  zTranscriptRedactCandidates: ContractSchema;
  zTranscriptRedact: ContractSchema;
  zTranscriptRedacted: ContractSchema;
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

function makeCandidate(
  overrides: Partial<MeetingRedactionCandidate> = {},
): MeetingRedactionCandidate {
  return {
    surface: 'transcript_segment.text',
    targetId: SEGMENT_1,
    decisionIndex: null,
    kind: 'phone',
    startPos: 10,
    endPos: 20,
    matchText: '0901234567',
    mark: REDACTION_MARK_BY_KIND.phone,
    version: '2026-12-17T10:00:00.000000Z',
    startSeconds: 42,
    ...overrides,
  };
}

function makeFakeClient(
  overrides: Partial<{
    correct: (input: unknown) => Promise<unknown>;
    redactCandidates: (input: unknown) => Promise<unknown>;
    redact: (input: unknown) => Promise<unknown>;
  }> = {},
): LudyClient {
  return {
    meetings: {
      transcript: {
        correct:
          overrides.correct ??
          (async () => ({ segmentId: SEGMENT_1, corrected: true as const })),
        redactCandidates:
          overrides.redactCandidates ??
          (async () => ({
            meetingId: MEETING_1,
            titleEditable: true,
            candidates: [],
            truncated: false,
          })),
        redact:
          overrides.redact ??
          (async () => ({
            meetingId: MEETING_1,
            redactedCount: 1,
            countsByKind: {
              email: 0,
              phone: 1,
              national_id: 0,
              tax_code: 0,
              bank_account: 0,
            },
            droppedVyResults: 1,
            cancelledVyRuns: 0,
            droppedTranslations: 0,
            droppedQueuedMails: 0,
            droppedOwnNotes: 0,
            tasksKeepTitle: 0,
            taskIds: [],
            tasksOpenable: 0,
          })),
      },
    },
  } as unknown as LudyClient;
}

function makeSampleDetail(meetingId: string, title = 'Họp khách hàng 0901234567'): MeetingDetail {
  return {
    id: meetingId,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: USER_1,
    startedAt: '2026-12-17T08:00:00.000Z',
    endedAt: '2026-12-17T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    minutesTemplate: null,
    place: 'Phòng họp 1',
    audioRetentionDate: null,
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    readers: [USER_1],
    createdAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-17T08:30:00.000Z',
  } as unknown as MeetingDetail;
}

describe('Slice 3p draft transcript line correction (#9695)', () => {
  it('enforces strict recorder-only, non-viewer, online, draft-stage guards', () => {
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(true);

    // Blocked on published segment or published transcript
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'owner',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'published',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'owner',
        isRecorder: true,
        transcriptStage: 'published',
        segmentStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(false);

    // Blocked for viewer, non-recorder, offline, or revoked
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'viewer',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'member',
        isRecorder: false,
        transcriptStage: 'draft',
        segmentStage: 'draft',
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'draft',
        isReadOnly: true,
      }),
    ).toBe(false);
    expect(
      canCorrectDraftTranscriptSegment({
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'draft',
        isReadOnly: false,
        accessRevoked: true,
      }),
    ).toBe(false);
  });

  it('validates bounds and builds minimal payloads sending only changed fields', async () => {
    const contract = await loadContract();

    const textOnly = buildTranscriptCorrectPayload({
      segmentId: SEGMENT_1,
      originalText: 'Hợp đồng với công ty Crôp',
      originalSpeakerLabel: 'Anh Nam',
      rawText: '  Hợp đồng với công ty Crove  ',
      rawSpeakerLabel: 'Anh Nam',
    });
    expect(textOnly).toEqual({
      ok: true,
      payload: { segmentId: SEGMENT_1, text: 'Hợp đồng với công ty Crove' },
    });
    if (textOnly.ok) {
      expect(contract.zTranscriptCorrect.safeParse(textOnly.payload).success).toBe(true);
    }

    const speakerOnly = buildTranscriptCorrectPayload({
      segmentId: SEGMENT_1,
      originalText: 'Chốt giá 15 triệu',
      originalSpeakerLabel: 'Người nói 1',
      rawText: 'Chốt giá 15 triệu',
      rawSpeakerLabel: '  Chị Lan  ',
    });
    expect(speakerOnly).toEqual({
      ok: true,
      payload: { segmentId: SEGMENT_1, speakerLabel: 'Chị Lan' },
    });
    if (speakerOnly.ok) {
      expect(contract.zTranscriptCorrect.safeParse(speakerOnly.payload).success).toBe(true);
    }

    const bothChanged = buildTranscriptCorrectPayload({
      segmentId: SEGMENT_1,
      originalText: 'Báo giá cũ',
      originalSpeakerLabel: 'Người nói 1',
      rawText: 'Báo giá mới',
      rawSpeakerLabel: 'Anh Minh',
    });
    expect(bothChanged).toEqual({
      ok: true,
      payload: { segmentId: SEGMENT_1, text: 'Báo giá mới', speakerLabel: 'Anh Minh' },
    });
    if (bothChanged.ok) {
      expect(contract.zTranscriptCorrect.safeParse(bothChanged.payload).success).toBe(true);
    }

    expect(
      buildTranscriptCorrectPayload({
        segmentId: SEGMENT_1,
        originalText: 'Giữ nguyên',
        originalSpeakerLabel: 'Anh Nam',
        rawText: '  Giữ nguyên  ',
        rawSpeakerLabel: '  Anh Nam  ',
      }),
    ).toEqual({ ok: false, reason: 'unchanged' });

    expect(
      buildTranscriptCorrectPayload({
        segmentId: SEGMENT_1,
        originalText: 'Cũ',
        originalSpeakerLabel: 'Anh Nam',
        rawText: '   ',
        rawSpeakerLabel: 'Anh Nam',
      }),
    ).toEqual({ ok: false, reason: 'text-empty' });

    expect(
      buildTranscriptCorrectPayload({
        segmentId: SEGMENT_1,
        originalText: 'Cũ',
        originalSpeakerLabel: 'Anh Nam',
        rawText: 'x'.repeat(TRANSCRIPT_TEXT_MAX + 1),
        rawSpeakerLabel: 'Anh Nam',
      }),
    ).toEqual({ ok: false, reason: 'text-too-long' });

    expect(
      buildTranscriptCorrectPayload({
        segmentId: SEGMENT_1,
        originalText: 'Cũ',
        originalSpeakerLabel: 'Anh Nam',
        rawText: 'Mới',
        rawSpeakerLabel: '   ',
      }),
    ).toEqual({ ok: false, reason: 'speaker-empty' });

    expect(
      buildTranscriptCorrectPayload({
        segmentId: SEGMENT_1,
        originalText: 'Cũ',
        originalSpeakerLabel: 'Anh Nam',
        rawText: 'Mới',
        rawSpeakerLabel: 's'.repeat(TRANSCRIPT_SPEAKER_MAX + 1),
      }),
    ).toEqual({ ok: false, reason: 'speaker-too-long' });

    expect(
      buildTranscriptCorrectPayload({
        segmentId: 'not-a-uuid',
        originalText: 'Cũ',
        originalSpeakerLabel: 'Anh Nam',
        rawText: 'Mới',
        rawSpeakerLabel: 'Anh Nam',
      }),
    ).toEqual({ ok: false, reason: 'invalid-segment' });
  });

  it('executes correctDraftTranscriptSegment with guards and distinct segment-not-found mapping', async () => {
    let calls = 0;
    let lastInput: unknown = null;
    const client = makeFakeClient({
      correct: async (input) => {
        calls += 1;
        lastInput = input;
        return { segmentId: SEGMENT_1, corrected: true as const };
      },
    });

    // Offline, viewer, non-recorder, and published segment never invoke RPC
    expect(
      await correctDraftTranscriptSegment(
        { client, isOffline: true },
        {
          segmentId: SEGMENT_1,
          originalText: 'A',
          originalSpeakerLabel: 'S1',
          rawText: 'B',
          rawSpeakerLabel: 'S1',
          role: 'member',
          isRecorder: true,
          transcriptStage: 'draft',
          segmentStage: 'draft',
        },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await correctDraftTranscriptSegment(
        { client },
        {
          segmentId: SEGMENT_1,
          originalText: 'A',
          originalSpeakerLabel: 'S1',
          rawText: 'B',
          rawSpeakerLabel: 'S1',
          role: 'viewer',
          isRecorder: true,
          transcriptStage: 'draft',
          segmentStage: 'draft',
        },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await correctDraftTranscriptSegment(
        { client },
        {
          segmentId: SEGMENT_1,
          originalText: 'A',
          originalSpeakerLabel: 'S1',
          rawText: 'B',
          rawSpeakerLabel: 'S1',
          role: 'member',
          isRecorder: false,
          transcriptStage: 'draft',
          segmentStage: 'draft',
        },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(
      await correctDraftTranscriptSegment(
        { client },
        {
          segmentId: SEGMENT_1,
          originalText: 'A',
          originalSpeakerLabel: 'S1',
          rawText: 'B',
          rawSpeakerLabel: 'S1',
          role: 'owner',
          isRecorder: true,
          transcriptStage: 'draft',
          segmentStage: 'published',
        },
      ),
    ).toEqual({ ok: false, reason: 'refused' });

    expect(calls).toBe(0);

    // Valid draft correction sends only changed field
    const ok = await correctDraftTranscriptSegment(
      { client },
      {
        segmentId: SEGMENT_1,
        originalText: 'Crôp',
        originalSpeakerLabel: 'Anh Nam',
        rawText: 'Crove',
        rawSpeakerLabel: 'Anh Nam',
        role: 'member',
        isRecorder: true,
        transcriptStage: 'draft',
        segmentStage: 'draft',
      },
    );
    expect(ok).toEqual({ ok: true, value: { segmentId: SEGMENT_1, corrected: true } });
    expect(lastInput).toEqual({ segmentId: SEGMENT_1, text: 'Crove' });

    // TRANSCRIPT_SEGMENT_NOT_FOUND (404) maps to transcript-segment-not-found, NOT meeting not-found
    const goneClient = makeFakeClient({
      correct: async () => {
        throw Object.assign(new Error('Transcript segment not found'), {
          code: 'TRANSCRIPT_SEGMENT_NOT_FOUND',
          status: 404,
        });
      },
    });
    expect(
      await correctDraftTranscriptSegment(
        { client: goneClient },
        {
          segmentId: SEGMENT_1,
          originalText: 'A',
          originalSpeakerLabel: 'S1',
          rawText: 'B',
          rawSpeakerLabel: 'S1',
          role: 'member',
          isRecorder: true,
          transcriptStage: 'draft',
          segmentStage: 'draft',
        },
      ),
    ).toEqual({
      ok: false,
      reason: 'transcript-segment-not-found',
      code: 'TRANSCRIPT_SEGMENT_NOT_FOUND',
    });
  });
});

describe('Slice 3p pre-publish PII redaction review (#9695)', () => {
  it('gates redaction review strictly to recorder, non-viewer, online, live draft meetings', () => {
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: true,
        isReadOnly: false,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(true);

    // Draft meeting with no transcript/summary yet (title/notes/place/labels still scannable)
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: true,
        isReadOnly: false,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: false,
      }),
    ).toBe(true);

    // Already-published meeting without any draft surfaces is blocked
    expect(
      canReviewMeetingRedaction({
        role: 'owner',
        isRecorder: true,
        isReadOnly: false,
        hasLiveDetail: true,
        hasAnyPublished: true,
        hasAnyDraftSurface: false,
      }),
    ).toBe(false);

    // Viewer, non-recorder, offline, revoked, or no live detail are blocked
    expect(
      canReviewMeetingRedaction({
        role: 'viewer',
        isRecorder: true,
        isReadOnly: false,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(false);
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: false,
        isReadOnly: false,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(false);
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: true,
        isReadOnly: true,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(false);
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: true,
        isReadOnly: false,
        accessRevoked: true,
        hasLiveDetail: true,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(false);
    expect(
      canReviewMeetingRedaction({
        role: 'member',
        isRecorder: true,
        isReadOnly: false,
        hasLiveDetail: false,
        hasAnyPublished: false,
        hasAnyDraftSurface: true,
      }),
    ).toBe(false);
  });

  it('groups candidates in surface order, syncs selections, and enforces REDACTION_SELECTIONS_MAX', async () => {
    const contract = await loadContract();
    const cTitle = makeCandidate({
      surface: 'meeting.title',
      targetId: MEETING_1,
      kind: 'email',
      startPos: 1,
      endPos: 13,
      matchText: 'a@example.vn',
      mark: REDACTION_MARK_BY_KIND.email,
      startSeconds: null,
    });
    const cSeg1 = makeCandidate({
      surface: 'transcript_segment.text',
      targetId: SEGMENT_1,
      kind: 'phone',
      startPos: 5,
      endPos: 15,
      matchText: '0901234567',
    });
    const cDecision = makeCandidate({
      surface: 'meeting_result.decision',
      targetId: RESULT_1,
      decisionIndex: 0,
      kind: 'tax_code',
      startPos: 5,
      endPos: 15,
      matchText: '0123456789',
      mark: REDACTION_MARK_BY_KIND.tax_code,
      startSeconds: null,
    });

    const grouped = groupRedactionCandidatesBySurface([cDecision, cSeg1, cTitle]);
    expect(grouped.map((g) => g.surface)).toEqual([
      'meeting.title',
      'transcript_segment.text',
      'meeting_result.decision',
    ]);

    // Default selection & individual/group toggle
    const initial = defaultRedactionSelectedKeys([cTitle, cSeg1, cDecision]);
    expect(initial.size).toBe(3);

    const afterUncheck = toggleRedactionCandidateKey(initial, redactionCandidateKey(cSeg1), false);
    expect(afterUncheck.has(redactionCandidateKey(cSeg1))).toBe(false);
    expect(afterUncheck.size).toBe(2);

    // Sync preserves user's unchecked choice when version token is unchanged, and selects new items
    const synced1 = syncRedactionSelectedKeys([cTitle, cSeg1], afterUncheck, new Map([
      [redactionCandidateKey(cTitle), `${redactionCandidateKey(cTitle)}@${cTitle.version}`],
      [redactionCandidateKey(cSeg1), `${redactionCandidateKey(cSeg1)}@${cSeg1.version}`],
    ]));
    expect(synced1.selected.has(redactionCandidateKey(cTitle))).toBe(true);
    expect(synced1.selected.has(redactionCandidateKey(cSeg1))).toBe(false);

    const syncedWithNew = syncRedactionSelectedKeys(
      [cTitle, cSeg1, cDecision],
      synced1.selected,
      synced1.tokens,
    );
    expect(syncedWithNew.selected.has(redactionCandidateKey(cSeg1))).toBe(false);
    expect(syncedWithNew.selected.has(redactionCandidateKey(cDecision))).toBe(true);

    // Group toggle deselects and reselects all items in a surface
    const clearedGroup = toggleRedactionSurfaceGroup(
      [cTitle, cSeg1, cDecision],
      initial,
      'transcript_segment.text',
      false,
    );
    expect(clearedGroup.has(redactionCandidateKey(cSeg1))).toBe(false);
    expect(clearedGroup.size).toBe(2);
    const reselectedGroup = toggleRedactionSurfaceGroup(
      [cTitle, cSeg1, cDecision],
      clearedGroup,
      'transcript_segment.text',
      true,
    );
    expect(reselectedGroup.has(redactionCandidateKey(cSeg1))).toBe(true);
    expect(reselectedGroup.size).toBe(3);

    // Payload requires confirmed: true and validates against zTranscriptRedact
    expect(
      buildRedactionPayload({
        meetingId: MEETING_1,
        confirmed: false,
        candidates: [cTitle, cSeg1, cDecision],
        selectedKeys: initial,
      }),
    ).toEqual({ ok: false, reason: 'not-confirmed' });

    const built = buildRedactionPayload({
      meetingId: MEETING_1,
      confirmed: true,
      candidates: [cTitle, cSeg1, cSeg1, cDecision], // duplicate cSeg1 deduplicated
      selectedKeys: initial,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.items).toHaveLength(3);
      expect(built.payload.confirmed).toBe(true);
      expect(contract.zTranscriptRedact.safeParse(built.payload).success).toBe(true);
    }

    // Cap enforcement at REDACTION_SELECTIONS_MAX (500)
    const manyCandidates: MeetingRedactionCandidate[] = Array.from(
      { length: REDACTION_SELECTIONS_MAX + 15 },
      (_, idx) =>
        makeCandidate({
          surface: 'transcript_segment.text',
          targetId: SEGMENT_1,
          startPos: idx * 20 + 1,
          endPos: idx * 20 + 11,
          matchText: '0901234567',
        }),
    );
    const capped = defaultRedactionSelectedKeys(manyCandidates);
    expect(capped.size).toBe(REDACTION_SELECTIONS_MAX);
    const extraKey = redactionCandidateKey(manyCandidates[REDACTION_SELECTIONS_MAX]!);
    expect(toggleRedactionCandidateKey(capped, extraKey, true).size).toBe(REDACTION_SELECTIONS_MAX);
  });

  it('builds accurate Unicode code-point context excerpts and resolves all draft sources', () => {
    const sourceText = 'Khách hàng ☎️ gọi số 0901234567 lúc sáng';
    const chars = Array.from(sourceText);
    const match = '0901234567';
    const startIdx = chars.join('').indexOf(match);
    // Compute 1-based Unicode code point position matching Postgres text_detect
    const startCodePoint = Array.from(sourceText.slice(0, startIdx)).length + 1;
    const endCodePoint = startCodePoint + Array.from(match).length;

    const excerpt = buildRedactionCandidateExcerpt(
      sourceText,
      startCodePoint,
      endCodePoint,
      match,
      10,
    );
    expect(excerpt.match).toBe(match);
    expect(excerpt.before).toContain('gọi số ');
    expect(excerpt.after).toBe(' lúc sáng');

    // Mismatched span falls back safely without throwing
    expect(buildRedactionCandidateExcerpt(sourceText, 1, 5, match)).toEqual({
      before: '',
      match,
      after: '',
    });

    const draftResult = {
      id: RESULT_1,
      summary: 'Email khách an@ludy.vn',
      decisions: ['Dùng MST 0123456789'],
    } as unknown as MeetingResults['draft'];

    expect(
      resolveRedactionCandidateSource(
        makeCandidate({
          surface: 'meeting_result.decision',
          targetId: RESULT_1,
          decisionIndex: 0,
        }),
        { draftResult },
      ),
    ).toEqual({ text: 'Dùng MST 0123456789' });

    expect(
      resolveRedactionCandidateSource(
        makeCandidate({
          surface: 'action_item.title',
          targetId: ITEM_1,
        }),
        {
          items: [
            {
              id: ITEM_1,
              title: 'Gọi 0901234567',
              who: 'Anh Nam',
              when: 'Thứ Sáu',
            } as unknown as MeetingResults['items'][number],
          ],
        },
      ),
    ).toEqual({ text: 'Gọi 0901234567', speaker: 'Anh Nam' });

    expect(
      resolveRedactionCandidateSource(
        makeCandidate({
          surface: 'meeting_chapter.title',
          targetId: CHAPTER_1,
        }),
        {
          draftChapters: [
            { id: CHAPTER_1, title: 'Tài khoản 123456789012' } as unknown as {
              id: string;
              title: string;
              startSeconds: number;
              tainted: boolean;
              stage: 'draft';
            },
          ],
        },
      ),
    ).toEqual({ text: 'Tài khoản 123456789012' });
  });

  it('maps redaction errors cleanly, supports reloadable error detection, and enforces action guards', async () => {
    const candidate = makeCandidate();
    const selectedKeys = defaultRedactionSelectedKeys([candidate]);
    let scanCalls = 0;
    let redactCalls = 0;
    const kernelErrors: unknown[] = [];

    const client = makeFakeClient({
      redactCandidates: async () => {
        scanCalls += 1;
        return {
          meetingId: MEETING_1,
          titleEditable: false,
          candidates: [candidate],
          truncated: true,
        };
      },
      redact: async () => {
        redactCalls += 1;
        return {
          meetingId: MEETING_1,
          redactedCount: 2,
          countsByKind: {
            email: 1,
            phone: 1,
            national_id: 0,
            tax_code: 0,
            bank_account: 0,
          },
          droppedVyResults: 2,
          cancelledVyRuns: 1,
          droppedTranslations: 1,
          droppedQueuedMails: 1,
          droppedOwnNotes: 1,
          tasksKeepTitle: 1,
          taskIds: [TASK_1],
          tasksOpenable: 1,
        };
      },
    });

    // Guards refuse before calling RPC
    expect(
      await loadMeetingRedactionCandidates(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'member', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingRedactionCandidates(
        { client },
        { meetingId: MEETING_1, role: 'viewer', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingRedactionCandidates(
        { client },
        { meetingId: MEETING_1, role: 'member', isRecorder: false },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await loadMeetingRedactionCandidates(
        { client },
        { meetingId: MEETING_1, role: 'member', isRecorder: true, hasPublishedOnly: true },
      ),
    ).toEqual({ ok: false, reason: 'redaction-published-immutable' });

    expect(
      await redactMeetingDraft(
        { client },
        {
          meetingId: MEETING_1,
          confirmed: false,
          candidates: [candidate],
          selectedKeys,
          role: 'member',
          isRecorder: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(scanCalls).toBe(0);
    expect(redactCalls).toBe(0);

    // Valid lazy scan preserves titleEditable and truncated flags
    const scanned = await loadMeetingRedactionCandidates(
      { client },
      { meetingId: MEETING_1, role: 'member', isRecorder: true },
    );
    expect(scanned.ok).toBe(true);
    if (scanned.ok) {
      expect(scanned.value.titleEditable).toBe(false);
      expect(scanned.value.truncated).toBe(true);
      expect(scanned.value.candidates).toHaveLength(1);
    }

    // Valid confirmed redaction returns exact sanitized counts
    const redacted = await redactMeetingDraft(
      { client },
      {
        meetingId: MEETING_1,
        confirmed: true,
        candidates: [candidate],
        selectedKeys,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(redacted.ok).toBe(true);
    if (redacted.ok) {
      expect(redacted.value.redactedCount).toBe(2);
      expect(redacted.value.droppedVyResults).toBe(2);
      expect(redacted.value.cancelledVyRuns).toBe(1);
      expect(redacted.value.droppedTranslations).toBe(1);
      expect(redacted.value.droppedQueuedMails).toBe(1);
      expect(redacted.value.droppedOwnNotes).toBe(1);
      expect(redacted.value.tasksKeepTitle).toBe(1);
      expect(redacted.value.taskIds).toEqual([TASK_1]);
      expect(redacted.value.tasksOpenable).toBe(1);
    }

    // Kernel error code mapping & reloadability
    const cases: Array<{ code: string; status: number; reason: string; reloadable: boolean }> = [
      { code: 'REDACTION_STALE', status: 409, reason: 'redaction-stale', reloadable: true },
      { code: 'REDACTION_SPAN_MISMATCH', status: 422, reason: 'redaction-span-mismatch', reloadable: true },
      { code: 'REDACTION_DUPLICATE_SELECTION', status: 422, reason: 'redaction-duplicate-selection', reloadable: true },
      { code: 'REDACTION_PUBLISHED_IMMUTABLE', status: 409, reason: 'redaction-published-immutable', reloadable: true },
      { code: 'REDACTION_TOO_LONG', status: 422, reason: 'redaction-too-long', reloadable: false },
    ];
    for (const c of cases) {
      const errClient = makeFakeClient({
        redact: async () => {
          throw Object.assign(new Error(c.code), { code: c.code, status: c.status });
        },
      });
      const res = await redactMeetingDraft(
        { client: errClient },
        {
          meetingId: MEETING_1,
          confirmed: true,
          candidates: [candidate],
          selectedKeys,
          role: 'member',
          isRecorder: true,
        },
      );
      expect(res).toEqual({ ok: false, reason: c.reason, code: c.code });
      expect(isRedactionReloadableReason(res.ok ? null : res.reason)).toBe(c.reloadable);
    }

    // Step-up / auth errors route to onKernelError
    const authClient = makeFakeClient({
      redact: async () => {
        throw Object.assign(new Error('Unauthorized'), { code: 'UNAUTHORIZED', status: 401 });
      },
    });
    const authRes = await redactMeetingDraft(
      { client: authClient, onKernelError: (err) => kernelErrors.push(err) },
      {
        meetingId: MEETING_1,
        confirmed: true,
        candidates: [candidate],
        selectedKeys,
        role: 'member',
        isRecorder: true,
      },
    );
    expect(authRes).toEqual({ ok: false, reason: 'auth' });
    expect(kernelErrors).toHaveLength(1);

    // Defensive response sanitizers handle malformed and out-of-bounds payloads cleanly
    expect(sanitizeRedactionCandidatesResponse(null, MEETING_1)).toEqual({
      meetingId: MEETING_1,
      titleEditable: true,
      candidates: [],
      truncated: false,
    });
    expect(
      sanitizeRedactionCandidatesResponse(
        {
          meetingId: MEETING_1,
          titleEditable: true,
          truncated: false,
          candidates: [
            makeCandidate({ startPos: 1_000_001, endPos: 1_000_010 }),
            makeCandidate({
              surface: 'meeting_result.decision',
              targetId: RESULT_1,
              decisionIndex: 50,
            }),
          ],
        },
        MEETING_1,
      ).candidates,
    ).toEqual([]);
    expect(sanitizeRedactedResult(null, MEETING_1).redactedCount).toBe(0);

    // Pre-indexed group builder computes excerpts and timestamps in O(N + M)
    const prepared = buildPreparedRedactionGroups(
      [
        makeCandidate({
          surface: 'transcript_segment.text',
          targetId: SEGMENT_1,
          startPos: 8,
          endPos: 18,
          matchText: '0901234567',
          startSeconds: 65,
        }),
      ],
      {
        segments: [
          {
            id: SEGMENT_1,
            startSeconds: 65,
            endSeconds: 70,
            speakerLabel: 'Anh Nam',
            text: 'Gọi số 0901234567 ngay nhé',
            stage: 'draft',
            corrected: false,
            source: 'ludy',
          },
        ],
      },
    );
    expect(prepared).toHaveLength(1);
    expect(prepared[0]?.items[0]?.speaker).toBe('Anh Nam');
    expect(prepared[0]?.items[0]?.timeText).toBe('01:05');
    expect(prepared[0]?.items[0]?.excerpt).toEqual({
      before: 'Gọi số ',
      match: '0901234567',
      after: ' ngay nhé',
    });
  });
});

describe('Slice 3p tenant-scoped cache eviction & post-redaction cleanup (#9695)', () => {
  it('evicts redact-candidates on not-found, delete, and scope revocation without touching other tenants', () => {
    const qc = new QueryClient();
    const keyM1OrgA = ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const keyM2OrgA = ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const keyM1OrgB = ['meetings', 'redact-candidates', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const keyM1OtherServer = ['meetings', 'redact-candidates', OTHER_SERVER, ORG_A, USER_1, MEETING_1] as const;

    qc.setQueryData(keyM1OrgA, { meetingId: MEETING_1, candidates: [] });
    qc.setQueryData(keyM2OrgA, { meetingId: MEETING_2, candidates: [] });
    qc.setQueryData(keyM1OrgB, { meetingId: MEETING_1, candidates: [] });
    qc.setQueryData(keyM1OtherServer, { meetingId: MEETING_1, candidates: [] });

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(keyM1OrgA)).toBeUndefined();
    expect(qc.getQueryData(keyM2OrgA)).toBeDefined();
    expect(qc.getQueryData(keyM1OrgB)).toBeDefined();
    expect(qc.getQueryData(keyM1OtherServer)).toBeDefined();

    evictDeletedMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    expect(qc.getQueryData(keyM2OrgA)).toBeUndefined();

    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_B });
    expect(qc.getQueryData(keyM1OrgB)).toBeUndefined();
    expect(qc.getQueryData(keyM1OtherServer)).toBeDefined();
  });

  it('invalidates all affected React Query caches and removes raw redact-candidates + offline cache snapshot on redaction', async () => {
    const qc = new QueryClient();
    const cache = createMeetingsCache(memoryStore(), { now: () => 1_765_000_000_000 });

    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: 1_765_000_000_000,
      meeting: makeSampleDetail(MEETING_1, 'Họp 0901234567'),
      results: null,
    });
    expect((await cache.load(SERVER, ORG_A, USER_1))?.details[MEETING_1]).toBeDefined();

    const affectedKeys = [
      ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'summary-status', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'chapters', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'chapters-status', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'notes', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'labels', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'speaker-suggestions', SERVER, ORG_A, USER_1, MEETING_1, 'run-1'],
      ['meetings', 'ask-status', SERVER, ORG_A, USER_1, 'ai1'],
      ['meetings', 'open-actions', SERVER, ORG_A, USER_1],
      ['meetings', 'list', SERVER, ORG_A, USER_1],
      ['meetings', 'transcript-search', SERVER, ORG_A, USER_1],
      ['meetings', 'highlights', SERVER, ORG_A, USER_1, MEETING_1],
    ] as const;

    const removedKeys = [
      ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'notes-enhance-preview', SERVER, ORG_A, USER_1, MEETING_1, 'run-1'],
    ] as const;

    const otherOrgKey = ['meetings', 'detail', SERVER, ORG_B, USER_1, MEETING_1] as const;

    for (const key of affectedKeys) qc.setQueryData(key, { ok: true });
    for (const key of removedKeys) qc.setQueryData(key, { pii: '0901234567' });
    qc.setQueryData(otherOrgKey, { ok: true });

    await cache.evictMeeting({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      expectedEpoch: cache.epoch(),
    });
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });

    // Pre-redaction offline snapshot is immediately gone
    expect((await cache.load(SERVER, ORG_A, USER_1))?.details[MEETING_1]).toBeUndefined();

    // Sensitive raw candidates & Vy notes preview are removed completely
    for (const key of removedKeys) {
      expect(qc.getQueryData(key)).toBeUndefined();
    }

    // All affected caches are invalidated (marked stale)
    for (const key of affectedKeys) {
      expect(qc.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
    }

    // Other org cache is untouched
    expect(qc.getQueryState(otherOrgKey)?.isInvalidated).toBe(false);

    // Offline-flip mode removes readable meeting queries completely so pre-redaction PII cannot stay rendered offline
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      removeCachedMeetingData: true,
    });
    expect(qc.getQueryData(['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(['meetings', 'notes', SERVER, ORG_A, USER_1, MEETING_1])).toBeUndefined();
    expect(qc.getQueryData(otherOrgKey)).toBeDefined();
  });

  it('refreshes transcript/detail and removes redact-candidates after draft line correction', async () => {
    const qc = new QueryClient();
    const detailKey = ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const transcriptKey = ['meetings', 'transcript', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const redactKey = ['meetings', 'redact-candidates', SERVER, ORG_A, USER_1, MEETING_1] as const;
    qc.setQueryData(detailKey, { ok: true });
    qc.setQueryData(transcriptKey, { ok: true });
    qc.setQueryData(redactKey, { candidates: [makeCandidate()] });

    await invalidateMeetingQueriesAfterTranscriptCorrect(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });

    expect(qc.getQueryState(detailKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(transcriptKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryData(redactKey)).toBeUndefined();
  });
});

describe('Slice 3p contract, i18n, security, and hygiene invariants (#9695)', () => {
  it('stays synchronized with @ludy/kernel-contract redaction and transcript correction constants', async () => {
    const contract = await loadContract();

    expect(TRANSCRIPT_TEXT_MAX).toBe(contract.TRANSCRIPT_TEXT_MAX);
    expect(TRANSCRIPT_SPEAKER_MAX).toBe(contract.TRANSCRIPT_SPEAKER_MAX);
    expect([...REDACTION_KINDS]).toEqual([...contract.REDACTION_KINDS]);
    expect(REDACTION_MARK_BY_KIND).toEqual(contract.REDACTION_MARK_BY_KIND);
    expect([...REDACTION_SURFACES].sort()).toEqual([...contract.REDACTION_SURFACES].sort());
    expect([...REDACTION_SURFACE_ORDER].sort()).toEqual([...contract.REDACTION_SURFACES].sort());
    expect(REDACTION_CANDIDATES_MAX).toBe(contract.REDACTION_CANDIDATES_MAX);
    expect(REDACTION_SELECTIONS_MAX).toBe(contract.REDACTION_SELECTIONS_MAX);
    expect(REDACTION_TASK_LINKS_MAX).toBe(contract.REDACTION_TASK_LINKS_MAX);
  });

  it('has complete bilingual VI/EN i18n parity for all kinds, surfaces, and error keys with zero em dashes', () => {
    for (const kind of REDACTION_KINDS) {
      const key = redactionKindLabelKey(kind);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(MESSAGES.vi[key]).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key]).not.toMatch(/[—–]/);
    }
    for (const surface of REDACTION_SURFACES) {
      const key = redactionSurfaceLabelKey(surface);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(MESSAGES.vi[key]).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key]).not.toMatch(/[—–]/);
    }
    const newReasons = [
      'transcript-segment-not-found',
      'redaction-stale',
      'redaction-span-mismatch',
      'redaction-duplicate-selection',
      'redaction-published-immutable',
      'redaction-too-long',
    ] as const;
    for (const reason of newReasons) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(MESSAGES.vi[key]).not.toMatch(/[—–]/);
      expect(MESSAGES.en[key]).not.toMatch(/[—–]/);
    }
  });

  it('enforces lazy audited read, explicit confirmation, offline eviction, tenant-keyed modals, and SPDX/no-em-dash hygiene', () => {
    const editModalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingTranscriptEditModal.tsx'),
      'utf8',
    );
    const redactModalSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingRedactionModal.tsx'),
      'utf8',
    );
    const detailScreenSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    // SPDX headers & zero em dashes
    expect(editModalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(redactModalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(editModalSrc).not.toMatch(/[—–]/);
    expect(redactModalSrc).not.toMatch(/[—–]/);

    // Audited read is strictly lazy (enabled: isOpen, refetchOnWindowFocus: false, refetchOnReconnect: false) and never prefetched in MeetingDetailScreen
    expect(redactModalSrc).toContain('enabled: isOpen');
    expect(redactModalSrc).toContain('refetchOnWindowFocus: false');
    expect(redactModalSrc).toContain('refetchOnReconnect: false');
    expect(redactModalSrc).toContain('buildPreparedRedactionGroups');
    expect(redactModalSrc).toContain('isSameReadableTenantSessionEpoch');
    expect(redactModalSrc).toContain('Alert.alert(');
    expect(redactModalSrc).toContain('confirmed: true');
    expect(redactModalSrc).toContain('meetingsCache');
    expect(redactModalSrc).toContain('.evictMeeting(');
    expect(detailScreenSrc).not.toContain('loadMeetingRedactionCandidates');
    expect(detailScreenSrc).not.toContain('redactCandidates(');

    // Modals are keyed by (serverUrl, orgSlug, userId, meetingId)
    expect(detailScreenSrc).toContain(
      'key={`transcript-edit:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}',
    );
    expect(detailScreenSrc).toContain(
      'key={`redaction:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}',
    );

    // No side effects inside queryFn in MeetingRedactionModal
    const queryFnMatch = /queryFn:\s*async[\s\S]*?enabled:\s*isOpen/.exec(redactModalSrc);
    expect(queryFnMatch).not.toBeNull();
    expect(queryFnMatch?.[0]).not.toContain('onScopeRevoked');
    expect(queryFnMatch?.[0]).not.toContain('onMeetingNotFound');
    expect(queryFnMatch?.[0]).not.toContain('onClose');

    // No coworker chat buttons ("Hỏi Ly/Uy/Dy/My/Ty")
    expect(editModalSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    expect(redactModalSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
  });
});
